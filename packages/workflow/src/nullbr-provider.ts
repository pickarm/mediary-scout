import { createHash } from "node:crypto";
import type {
  ResourceCandidate,
  ResourceSnapshot,
  ResourceType,
} from "./domain.js";
import type {
  ResourceProvider,
  ResourceSearchInput,
  SearchMediaContext,
} from "./ports.js";
import {
  classifySourceFailure,
  mergeSourceHealth,
  type MergedSourceHealth,
  type SourceHealth,
} from "./resource-source-health.js";
import { parsePan115ShareUrl } from "./storage-115-executor.js";

const DEFAULT_NULLBR_BASE_URL = "https://api.nullbr.eu.org";
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_RATE_LIMIT_RETRY_MS = 1_000;
const MAX_RATE_LIMIT_RETRY_MS = 2_000;
const MAX_SEASON_FOLLOWUPS = 5;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const BTIH_RE = /urn:btih:([a-f0-9]{40}|[a-z2-7]{32})/i;
const HEX_HASH_RE = /^[a-f0-9]{40}$/i;
const BASE32_HASH_RE = /^[a-z2-7]{32}$/i;

export interface NullbrConfig {
  appId: string;
  apiKey: string;
  baseUrl?: string;
}

export interface NullbrResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  text?: () => Promise<string>;
}

export type NullbrFetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    redirect: RequestRedirect;
    signal?: AbortSignal;
  },
) => Promise<NullbrResponseLike>;

export interface NullbrResourceProviderOptions extends NullbrConfig {
  allowedTypes?: ReadonlySet<ResourceType> | readonly ResourceType[];
  fetchFn?: NullbrFetchFn;
  wait?: (ms: number) => Promise<void>;
  now?: () => string;
  requestTimeoutMs?: number;
}

class NullbrProtocolError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "NullbrProtocolError";
  }
}

class NullbrRequestError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "NullbrRequestError";
  }
}

interface NullbrCandidateFact {
  title: string;
  type: "115" | "magnet";
  url: string;
  password: string;
  infoHash: string;
  sizeBytes: number | null;
  resolution: string;
  dedupeKey: string;
}

interface FetchJsonResult {
  status: number;
  notFound: boolean;
  data: unknown;
}

export class NullbrResourceProvider implements ResourceProvider {
  private readonly appId: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly allowedTypes: ReadonlySet<ResourceType> | null;
  private readonly fetchFn: NullbrFetchFn;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly now: () => string;
  private readonly requestTimeoutMs: number;

  constructor(options: NullbrResourceProviderOptions) {
    this.appId = options.appId.trim();
    this.apiKey = options.apiKey.trim();
    this.baseUrl = validateHttpBaseUrl(options.baseUrl, DEFAULT_NULLBR_BASE_URL);
    this.allowedTypes = normalizeAllowedTypes(options.allowedTypes);
    this.fetchFn =
      options.fetchFn ??
      ((url, init) => fetch(url, init));
    this.wait =
      options.wait ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? (() => new Date().toISOString());
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private allows(type: "115" | "magnet"): boolean {
    if (!this.allowedTypes) return true;
    return this.allowedTypes.has(type);
  }

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    const keyword = input.keyword.trim();
    const createdAt = this.now();

    // 演练模式禁用任何外网请求，且不污染健康态。
    if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
      return buildSnapshot({
        keyword,
        workflowRunId: input.workflowRunId,
        facts: [],
        createdAt,
        health: { status: "healthy", unhealthySources: [] },
      });
    }

    // 缺少凭证或允许类型与 Nullbr 能力无交集时直接跳过。
    const canSearch115 = this.allows("115");
    const canSearchMagnet = this.allows("magnet");
    if (!this.appId || !this.apiKey || (!canSearch115 && !canSearchMagnet)) {
      return buildSnapshot({
        keyword,
        workflowRunId: input.workflowRunId,
        facts: [],
        createdAt,
        health: { status: "healthy", unhealthySources: [] },
      });
    }

    const mediaContext = input.mediaContext;
    const tmdbId =
      mediaContext?.tmdbId !== undefined &&
      Number.isFinite(mediaContext.tmdbId) &&
      mediaContext.tmdbId > 0
        ? Math.trunc(mediaContext.tmdbId)
        : null;

    if (!tmdbId && !keyword) {
      return buildSnapshot({
        keyword,
        workflowRunId: input.workflowRunId,
        facts: [],
        createdAt,
        health: { status: "healthy", unhealthySources: [] },
      });
    }

    const facts: NullbrCandidateFact[] = [];
    const seenKeys = new Set<string>();
    const failures: unknown[] = [];
    let hasHealthyResponse = false;
    let sawAuthFailure = false;

    const recordError = (err: unknown): void => {
      failures.push(err);
      if (err instanceof NullbrProtocolError) {
        sawAuthFailure = true;
      }
    };

    const appendFacts = (items: NullbrCandidateFact[]): void => {
      for (const item of items) {
        if (item.type === "115" && !canSearch115) continue;
        if (item.type === "magnet" && !canSearchMagnet) continue;
        if (seenKeys.has(item.dedupeKey)) continue;
        seenKeys.add(item.dedupeKey);
        facts.push(item);
      }
    };

    if (tmdbId !== null) {
      const mediaType = resolveMediaType(mediaContext);
      if (mediaType === "movie") {
        const movieRequests: Array<Promise<void>> = [];
        if (canSearch115) {
          movieRequests.push(
            this.requestJson(`/movie/${tmdbId}/115`)
              .then((res) => {
                if (!res.notFound) hasHealthyResponse = true;
                appendFacts(extract115Facts(res.data));
              })
              .catch(recordError),
          );
        }
        if (canSearchMagnet) {
          movieRequests.push(
            this.requestJson(`/movie/${tmdbId}/magnet`)
              .then((res) => {
                if (!res.notFound) hasHealthyResponse = true;
                appendFacts(extractMagnetFacts(res.data));
              })
              .catch(recordError),
          );
        }
        await Promise.all(movieRequests);
      } else if (canSearch115) {
        await this.queryTv115({
          tmdbId,
          mediaContext,
          onHealthy: () => {
            hasHealthyResponse = true;
          },
          onFacts: appendFacts,
          onError: recordError,
        });
      }
    }

    // TMDB 未命中有效候选（或未传 tmdbId）且未遭遇鉴权阻断时，回退关键词 /search。
    if (facts.length === 0 && keyword && !sawAuthFailure) {
      try {
        const searchRes = await this.requestJson(
          `/search?query=${encodeURIComponent(keyword)}`,
        );
        if (!searchRes.notFound) {
          hasHealthyResponse = true;
        }
        const directFacts = extractMixedFacts(searchRes.data);
        if (directFacts.length > 0) {
          appendFacts(directFacts);
        } else if (tmdbId === null) {
          const matched = extractFirstSearchMediaMatch(searchRes.data, mediaContext);
          if (matched) {
            await this.followUpMatchedMedia({
              tmdbId: matched.tmdbId,
              mediaType: matched.mediaType,
              mediaContext,
              canSearch115,
              canSearchMagnet,
              onHealthy: () => {
                hasHealthyResponse = true;
              },
              onFacts: appendFacts,
              onError: recordError,
            });
          }
        }
      } catch (err) {
        recordError(err);
      }
    }

    const health = resolveNullbrHealth({
      factCount: facts.length,
      hasHealthyResponse,
      failures,
    });

    return buildSnapshot({
      keyword,
      workflowRunId: input.workflowRunId,
      facts,
      createdAt,
      health,
    });
  }

  private async queryTv115(input: {
    tmdbId: number;
    mediaContext: SearchMediaContext | undefined;
    onHealthy: () => void;
    onFacts: (facts: NullbrCandidateFact[]) => void;
    onError: (err: unknown) => void;
  }): Promise<void> {
    const targetSeasons = collectTargetSeasons(input.mediaContext);
    let tvRes: FetchJsonResult;
    try {
      tvRes = await this.requestJson(`/tv/${input.tmdbId}/115`);
      if (!tvRes.notFound) {
        input.onHealthy();
      }
    } catch (err) {
      input.onError(err);
      return;
    }

    const parsedTv = extractTv115Payload(tvRes.data, targetSeasons);
    if (parsedTv.facts.length > 0) {
      input.onFacts(parsedTv.facts);
      return;
    }

    // 形态二：/tv/{id}/115 仅返回 season_list 元信息，需按目标季再请求 /tv/{id}/season/{n}/115。
    const seasonsToFetch = resolveSeasonFollowups(
      parsedTv.availableSeasons,
      targetSeasons,
    );
    if (seasonsToFetch.length === 0) {
      return;
    }

    await Promise.all(
      seasonsToFetch.map(async (seasonNumber) => {
        try {
          const seasonRes = await this.requestJson(
            `/tv/${input.tmdbId}/season/${seasonNumber}/115`,
          );
          if (!seasonRes.notFound) {
            input.onHealthy();
          }
          input.onFacts(extract115Facts(seasonRes.data));
        } catch (err) {
          input.onError(err);
        }
      }),
    );
  }

  private async followUpMatchedMedia(input: {
    tmdbId: number;
    mediaType: "movie" | "tv";
    mediaContext: SearchMediaContext | undefined;
    canSearch115: boolean;
    canSearchMagnet: boolean;
    onHealthy: () => void;
    onFacts: (facts: NullbrCandidateFact[]) => void;
    onError: (err: unknown) => void;
  }): Promise<void> {
    if (input.mediaType === "movie") {
      const jobs: Array<Promise<void>> = [];
      if (input.canSearch115) {
        jobs.push(
          this.requestJson(`/movie/${input.tmdbId}/115`)
            .then((res) => {
              if (!res.notFound) input.onHealthy();
              input.onFacts(extract115Facts(res.data));
            })
            .catch(input.onError),
        );
      }
      if (input.canSearchMagnet) {
        jobs.push(
          this.requestJson(`/movie/${input.tmdbId}/magnet`)
            .then((res) => {
              if (!res.notFound) input.onHealthy();
              input.onFacts(extractMagnetFacts(res.data));
            })
            .catch(input.onError),
        );
      }
      await Promise.all(jobs);
      return;
    }

    if (input.canSearch115) {
      await this.queryTv115({
        tmdbId: input.tmdbId,
        mediaContext: input.mediaContext,
        onHealthy: input.onHealthy,
        onFacts: input.onFacts,
        onError: input.onError,
      });
    }
  }

  private async requestJson(pathWithQuery: string): Promise<FetchJsonResult> {
    const url = `${this.baseUrl}${pathWithQuery}`;
    const headers: Record<string, string> = {
      "X-APP-ID": this.appId,
      "X-API-KEY": this.apiKey,
      Accept: "application/json",
      "User-Agent": "mediary-scout/1.0",
    };

    let response = await this.performFetch(url, headers);
    if (response.status === 429) {
      const retryDelayMs = parseRetryAfterMs(response.headers?.get("Retry-After") ?? null);
      await this.wait(retryDelayMs);
      response = await this.performFetch(url, headers);
    }

    if (response.status === 404) {
      return { status: 404, notFound: true, data: null };
    }

    if (response.status === 401 || response.status === 403) {
      throw new NullbrProtocolError(`Nullbr 鉴权失败（HTTP ${response.status}）`);
    }

    if (!response.ok) {
      throw new NullbrRequestError(`Nullbr 请求失败（HTTP ${response.status}）`);
    }

    try {
      const data = await response.json();
      return { status: response.status, notFound: false, data };
    } catch (error) {
      const detail = this.redactSecrets(
        error instanceof Error ? error.message : String(error),
      );
      throw new NullbrProtocolError(`Nullbr 返回非 JSON 响应：${detail}`);
    }
  }

  private async performFetch(
    url: string,
    headers: Record<string, string>,
  ): Promise<NullbrResponseLike> {
    let currentUrl = url;
    for (let hop = 0; ; hop += 1) {
      let response: NullbrResponseLike;
      try {
        response = await this.fetchFn(currentUrl, {
          method: "GET",
          headers,
          redirect: "manual",
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
      } catch (error) {
        const rawMsg = error instanceof Error ? error.message : String(error);
        const safeMsg = this.redactSecrets(rawMsg);
        const wrapped = new NullbrRequestError(`Nullbr 网络请求异常：${safeMsg}`);
        if (typeof error === "object" && error !== null && "code" in error) {
          (wrapped as Error & { code?: unknown }).code = (error as { code?: unknown }).code;
        }
        if (typeof error === "object" && error !== null && "cause" in error) {
          (wrapped as Error & { cause?: unknown }).cause = (error as { cause?: unknown }).cause;
        }
        throw wrapped;
      }

      if (!REDIRECT_STATUS_CODES.has(response.status)) {
        return response;
      }

      if (hop >= MAX_REDIRECTS) {
        throw new NullbrRequestError("Nullbr 重定向次数超过上限");
      }

      const location = response.headers?.get("location")?.trim() ?? "";
      if (!location) {
        throw new NullbrProtocolError("Nullbr 重定向响应缺少 Location 头");
      }

      let nextUrl: URL;
      const currentOrigin = new URL(currentUrl).origin;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new NullbrProtocolError("Nullbr 重定向目标 URL 无效");
      }

      if (
        (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") ||
        nextUrl.origin !== currentOrigin
      ) {
        throw new NullbrProtocolError("Nullbr 拒绝跨源重定向，防止凭证泄露");
      }

      currentUrl = nextUrl.toString();
    }
  }

  private redactSecrets(text: string): string {
    let out = text;
    if (this.appId) {
      out = out.split(this.appId).join("[REDACTED]");
    }
    if (this.apiKey) {
      out = out.split(this.apiKey).join("[REDACTED]");
    }
    return out;
  }
}

function validateHttpBaseUrl(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim() ?? "";
  const candidate = trimmed || fallback;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("NULLBR_INVALID_BASE_URL: baseUrl 必须为合法的 http(s):// 地址");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("NULLBR_INVALID_BASE_URL: baseUrl 必须使用 http:// 或 https:// 协议");
  }
  return candidate.replace(/\/+$/, "");
}

function normalizeAllowedTypes(
  input: ReadonlySet<ResourceType> | readonly ResourceType[] | undefined,
): ReadonlySet<ResourceType> | null {
  if (!input) return null;
  const set = input instanceof Set ? new Set(input) : new Set(input as readonly ResourceType[]);
  return set.size > 0 ? set : null;
}

function resolveMediaType(
  mediaContext: SearchMediaContext | undefined,
): "movie" | "tv" {
  if (mediaContext?.mediaType === "movie") return "movie";
  if (mediaContext?.mediaType === "tv" || mediaContext?.mediaType === "anime") {
    return "tv";
  }
  if (
    (mediaContext?.seasons && mediaContext.seasons.length > 0) ||
    mediaContext?.seasonNumber !== undefined
  ) {
    return "tv";
  }
  return "movie";
}

function collectTargetSeasons(
  mediaContext: SearchMediaContext | undefined,
): Set<number> {
  const seasons = new Set<number>();
  if (mediaContext?.seasonNumber !== undefined && Number.isFinite(mediaContext.seasonNumber)) {
    const n = Math.trunc(mediaContext.seasonNumber);
    if (n >= 0) seasons.add(n);
  }
  if (Array.isArray(mediaContext?.seasons)) {
    for (const value of mediaContext.seasons) {
      if (typeof value === "number" && Number.isFinite(value)) {
        const n = Math.trunc(value);
        if (n >= 0) seasons.add(n);
      }
    }
  }
  return seasons;
}

function parseRetryAfterMs(headerValue: string | null): number {
  if (!headerValue) return DEFAULT_RATE_LIMIT_RETRY_MS;
  const seconds = Number(headerValue.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return DEFAULT_RATE_LIMIT_RETRY_MS;
  }
  return Math.min(Math.max(50, Math.round(seconds * 1000)), MAX_RATE_LIMIT_RETRY_MS);
}

function resolveNullbrHealth(input: {
  factCount: number;
  hasHealthyResponse: boolean;
  failures: unknown[];
}): MergedSourceHealth {
  if (input.factCount > 0 || input.failures.length === 0 || input.hasHealthyResponse) {
    return { status: "healthy", unhealthySources: [] };
  }

  const mapped: SourceHealth[] = input.failures.map((err) => ({
    status: err instanceof NullbrProtocolError ? "protocol_error" : classifySourceFailure(err),
    source: "nullbr",
  }));
  const merged = mergeSourceHealth(mapped);
  return {
    status: merged.status,
    unhealthySources: Array.from(new Set(merged.unhealthySources)),
  };
}

function extract115Facts(payload: unknown): NullbrCandidateFact[] {
  const items = collectArrayCandidates(payload, ["115", "shares", "items", "data", "results"]);
  const facts: NullbrCandidateFact[] = [];
  for (const item of items) {
    const fact = parse115Fact(item);
    if (fact) facts.push(fact);
  }
  return facts;
}

function extractMagnetFacts(payload: unknown): NullbrCandidateFact[] {
  const items = collectArrayCandidates(payload, ["magnet", "magnets", "items", "data", "results"]);
  const facts: NullbrCandidateFact[] = [];
  for (const item of items) {
    const fact = parseMagnetFact(item);
    if (fact) facts.push(fact);
  }
  return facts;
}

function extractMixedFacts(payload: unknown): NullbrCandidateFact[] {
  const facts: NullbrCandidateFact[] = [];
  facts.push(...extract115Facts(payload));
  facts.push(...extractMagnetFacts(payload));
  const generic = collectArrayCandidates(payload, ["items", "data", "results", "list"]);
  for (const item of generic) {
    const as115 = parse115Fact(item);
    if (as115) facts.push(as115);
    const asMagnet = parseMagnetFact(item);
    if (asMagnet) facts.push(asMagnet);
  }
  return facts;
}

function extractTv115Payload(
  payload: unknown,
  targetSeasons: ReadonlySet<number>,
): { facts: NullbrCandidateFact[]; availableSeasons: number[] } {
  const facts: NullbrCandidateFact[] = [];
  const availableSeasons: number[] = [];
  const seenSeasons = new Set<number>();

  if (!isRecord(payload)) {
    return { facts: extract115Facts(payload), availableSeasons };
  }

  const seasonList = Array.isArray(payload["season_list"])
    ? payload["season_list"]
    : Array.isArray(payload["seasons"])
      ? payload["seasons"]
      : null;

  if (seasonList) {
    for (const entry of seasonList) {
      if (typeof entry === "number" && Number.isFinite(entry)) {
        const s = Math.trunc(entry);
        if (s >= 0 && !seenSeasons.has(s)) {
          seenSeasons.add(s);
          availableSeasons.push(s);
        }
        continue;
      }
      if (!isRecord(entry)) continue;
      const seasonNum = parseOptionalSeasonNumber(entry);
      if (seasonNum !== null && !seenSeasons.has(seasonNum)) {
        seenSeasons.add(seasonNum);
        availableSeasons.push(seasonNum);
      }
      const seasonMatches =
        targetSeasons.size === 0 || seasonNum === null || targetSeasons.has(seasonNum);
      if (!seasonMatches) continue;

      // 形态一：season_list 条目直接携带 115 分享列表或分享链接
      const directItems = collectArrayCandidates(entry, ["115", "shares", "items", "data"]);
      for (const item of directItems) {
        const fact = parse115Fact(item);
        if (fact) facts.push(fact);
      }
      const selfFact = parse115Fact(entry);
      if (selfFact) facts.push(selfFact);
    }
  }

  // 顶层直接给出 115 / items / data 列表时，按条目携带季号过滤
  const topItems = collectArrayCandidates(payload, ["115", "shares", "items", "data", "results"]);
  for (const item of topItems) {
    if (!isRecord(item)) continue;
    const itemSeason = parseOptionalSeasonNumber(item);
    if (targetSeasons.size > 0 && itemSeason !== null && !targetSeasons.has(itemSeason)) {
      continue;
    }
    const fact = parse115Fact(item);
    if (fact) facts.push(fact);
  }

  return { facts, availableSeasons };
}

function resolveSeasonFollowups(
  availableSeasons: readonly number[],
  targetSeasons: ReadonlySet<number>,
): number[] {
  if (availableSeasons.length > 0) {
    if (targetSeasons.size > 0) {
      return availableSeasons.filter((s) => targetSeasons.has(s)).slice(0, MAX_SEASON_FOLLOWUPS);
    }
    return availableSeasons.slice(0, MAX_SEASON_FOLLOWUPS);
  }
  if (targetSeasons.size > 0) {
    return [...targetSeasons].slice(0, MAX_SEASON_FOLLOWUPS);
  }
  return [];
}

function extractFirstSearchMediaMatch(
  payload: unknown,
  mediaContext: SearchMediaContext | undefined,
): { tmdbId: number; mediaType: "movie" | "tv" } | null {
  const items = collectArrayCandidates(payload, ["items", "data", "results", "list"]);
  const desiredType =
    mediaContext?.mediaType === "movie"
      ? "movie"
      : mediaContext?.mediaType === "tv" || mediaContext?.mediaType === "anime"
        ? "tv"
        : null;

  let fallbackMatch: { tmdbId: number; mediaType: "movie" | "tv" } | null = null;
  for (const item of items) {
    if (!isRecord(item)) continue;
    const rawId = item["tmdbid"] ?? item["tmdb_id"] ?? item["tmdbId"];
    const tmdbId = parsePositiveInt(rawId);
    if (tmdbId === null) continue;
    const rawMediaType = stringValue(item["media_type"] || item["mediaType"] || item["type"]).toLowerCase();
    const mediaType: "movie" | "tv" =
      rawMediaType === "tv" || rawMediaType === "anime" || rawMediaType === "series"
        ? "tv"
        : "movie";
    const match = { tmdbId, mediaType };
    if (!desiredType || desiredType === mediaType) {
      return match;
    }
    if (!fallbackMatch) fallbackMatch = match;
  }
  return fallbackMatch;
}

function parse115Fact(item: unknown): NullbrCandidateFact | null {
  if (!isRecord(item)) return null;
  const rawUrl = stringValue(
    item["share_link"] ||
      item["shareLink"] ||
      item["share_url"] ||
      item["shareUrl"] ||
      item["url"] ||
      item["link"],
  ).trim();

  if (!rawUrl || rawUrl.startsWith("magnet:")) return null;
  const parsed = parsePan115ShareUrl(rawUrl);
  if (!parsed) return null;

  const explicitPwd = stringValue(
    item["password"] ||
      item["pwd"] ||
      item["receive_code"] ||
      item["receiveCode"] ||
      item["access_code"] ||
      item["accessCode"],
  ).trim();
  const fallbackShareCode = stringValue(item["share_code"] || item["shareCode"]).trim();
  const usableFallbackPwd =
    fallbackShareCode && fallbackShareCode !== parsed.shareCode ? fallbackShareCode : "";
  const password = explicitPwd || parsed.receiveCode || usableFallbackPwd;
  const title =
    stringValue(item["title"] || item["name"] || item["resource_name"]).trim() ||
    `115 分享 (${parsed.shareCode})`;

  return {
    title,
    type: "115",
    url: rawUrl,
    password,
    infoHash: "",
    sizeBytes: parseSizeBytes(item["size_bytes"] ?? item["sizeBytes"] ?? item["size"]),
    resolution: stringValue(item["resolution"] || item["quality"]).trim(),
    dedupeKey: `115:${parsed.shareCode}:${password}`,
  };
}

function parseMagnetFact(item: unknown): NullbrCandidateFact | null {
  if (!isRecord(item)) return null;
  const rawUrl = stringValue(
    item["magnet"] || item["magnet_uri"] || item["magnetUri"] || item["url"] || item["link"],
  ).trim();
  const rawHash = stringValue(
    item["info_hash"] || item["infoHash"] || item["hash"],
  ).trim();

  let infoHash = "";
  let magnetUrl = "";
  if (rawUrl.startsWith("magnet:")) {
    const match = BTIH_RE.exec(rawUrl);
    if (!match?.[1]) return null;
    infoHash = match[1].toLowerCase();
    magnetUrl = rawUrl;
  } else if (HEX_HASH_RE.test(rawHash) || BASE32_HASH_RE.test(rawHash)) {
    infoHash = rawHash.toLowerCase();
    magnetUrl = `magnet:?xt=urn:btih:${infoHash}`;
  } else {
    return null;
  }

  const title =
    stringValue(item["name"] || item["title"] || item["resource_name"]).trim() ||
    `Magnet (${infoHash.slice(0, 8)})`;

  return {
    title,
    type: "magnet",
    url: magnetUrl,
    password: "",
    infoHash,
    sizeBytes: parseSizeBytes(item["size_bytes"] ?? item["sizeBytes"] ?? item["size"]),
    resolution: stringValue(item["resolution"] || item["quality"]).trim(),
    dedupeKey: `magnet:${infoHash}`,
  };
}

function collectArrayCandidates(payload: unknown, keys: readonly string[]): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!isRecord(payload)) return [];

  for (const key of keys) {
    const val = payload[key];
    if (Array.isArray(val)) return val;
  }
  const nestedData = payload["data"];
  if (isRecord(nestedData)) {
    for (const key of keys) {
      const val = nestedData[key];
      if (Array.isArray(val)) return val;
    }
  }
  return [];
}

function parseOptionalSeasonNumber(record: Record<string, unknown>): number | null {
  const raw =
    record["season_number"] ??
    record["seasonNumber"] ??
    record["season"] ??
    record["number"];
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const n = Math.trunc(raw);
    return n >= 0 ? n : null;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    return Number.parseInt(raw.trim(), 10);
  }
  return null;
}

function parsePositiveInt(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.trunc(raw);
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number.parseInt(raw.trim(), 10);
    return n > 0 ? n : null;
  }
  return null;
}

function parseSizeBytes(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(B|KB|K|MB|M|GB|G|TB|T)(?:i?B)?$/i.exec(trimmed);
  if (!match?.[1] || !match[2]) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = match[2].toUpperCase();
  const multiplier =
    unit.startsWith("T")
      ? 1024 ** 4
      : unit.startsWith("G")
        ? 1024 ** 3
        : unit.startsWith("M")
          ? 1024 ** 2
          : unit.startsWith("K")
            ? 1024
            : 1;
  return Math.round(num * multiplier);
}

function buildSnapshot(input: {
  keyword: string;
  workflowRunId: string | undefined;
  facts: NullbrCandidateFact[];
  createdAt: string;
  health: MergedSourceHealth;
}): ResourceSnapshot {
  const material = JSON.stringify({
    workflowRunId: input.workflowRunId ?? null,
    keyword: input.keyword,
    facts: input.facts.map((f) => ({
      title: f.title,
      type: f.type,
      url: f.url,
      password: f.password,
      infoHash: f.infoHash,
    })),
  });
  const hash = createHash("sha1").update(material).digest("hex").slice(0, 12);
  const snapshotId = input.workflowRunId
    ? `nullbr_${input.workflowRunId}_${hash}`
    : `nullbr_${hash}`;

  const candidates: ResourceCandidate[] = input.facts.map((fact, index) => ({
    id: `${snapshotId}_candidate_${index + 1}`,
    snapshotId,
    index,
    title: fact.title,
    type: fact.type,
    source: "nullbr",
    providerPayload:
      fact.type === "115"
        ? {
            url: fact.url,
            password: fact.password,
            sizeBytes: fact.sizeBytes,
            resolution: fact.resolution,
            source: "nullbr",
            rawType: "115",
          }
        : {
            url: fact.url,
            infoHash: fact.infoHash,
            sizeBytes: fact.sizeBytes,
            resolution: fact.resolution,
            source: "nullbr",
            rawType: "magnet",
          },
  }));

  return {
    id: snapshotId,
    provider: "nullbr",
    keyword: input.keyword,
    candidates,
    createdAt: input.createdAt,
    sourceHealth: input.health,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}
