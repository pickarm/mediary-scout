/**
 * 豆瓣 Frodo 详情补全客户端（参考 `douban-frodo-search.ts` 签名算法与风控熔断）。
 * 支持先按 IMDb ID 或「片名 + 年份」精准检索，再拉取 `/movie/{id}` 或 `/tv/{id}`
 * 获取豆瓣评分、投票数、高质量中文长简介（intro）与豆瓣标签（tags）。
 * 内置 10 分钟缓存与 5 分钟 403/418/429 风控熔断器；任何异常静默返回 null 绝不阻断主流程。
 */
import { createHmac } from "node:crypto";
import { parseDoubanSeasonTitle } from "../douban/douban-resolver.js";
import { normalizeMediaMatchTitle } from "../search-query-parser.js";
import type { DoubanDetailResult, ScraperMediaType } from "./types.js";

const FRODO_BASE_URL = "https://frodo.douban.com/api/v2";
const FRODO_API_KEY = "0dad551ec0f84ed02907ff5c42e8ec70";
const FRODO_SECRET_KEY = "bf7dddc7c9cfe6f7";
const FRODO_USER_AGENTS = [
  "api-client/1 com.douban.frodo/7.22.0.beta9(231) Android/23 product/Mate 40 vendor/HUAWEI model/Mate 40 brand/HUAWEI  rom/android  network/wifi  platform/AndroidPad",
  "api-client/1 com.douban.frodo/7.18.0(230) Android/22 product/MI 9 vendor/Xiaomi model/MI 9 brand/Android  rom/miui6  network/wifi  platform/mobile nd/1",
  "api-client/1 com.douban.frodo/7.3.0(207) Android/22 product/MI 9 vendor/Xiaomi model/MI 9 brand/Android  rom/miui6  network/wifi platform/mobile nd/1",
] as const;

const DEFAULT_TIMEOUT_MS = 3500;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 300;
const CIRCUIT_OPEN_MS = 5 * 60 * 1000;
const IMDB_ID_RE = /^tt\d+$/i;

interface FrodoSearchCandidate {
  id: string;
  mediaType: ScraperMediaType;
  title: string;
  cleanTitle: string;
  seasonNumber: number | null;
  year: number | null;
  rating: number | null;
  votes: number | null;
  url: string;
}

export interface DoubanDetailLookupInput {
  mediaType: ScraperMediaType;
  title: string;
  originalTitle?: string | null;
  year?: number | null;
  imdbId?: string | null;
  doubanId?: string | null;
  seasonNumber?: number | null;
}

export interface DoubanDetailClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

export function buildSignedDoubanFrodoUrl(
  path: string,
  params: Record<string, string>,
  nowMs: number = Date.now(),
): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const ts = new Date(nowMs).toISOString().slice(0, 10).replace(/-/g, "");
  const rawSign = ["GET", encodeURIComponent(`/api/v2${normalizedPath}`), ts].join("&");
  const sig = createHmac("sha1", FRODO_SECRET_KEY).update(rawSign).digest("base64");
  const qs = new URLSearchParams({
    ...params,
    os_rom: "android",
    apiKey: FRODO_API_KEY,
    _ts: ts,
    _sig: sig,
  });
  return `${FRODO_BASE_URL}${normalizedPath}?${qs.toString()}`;
}

function pickUserAgent(): string {
  return FRODO_USER_AGENTS[Math.floor(Math.random() * FRODO_USER_AGENTS.length)] ?? FRODO_USER_AGENTS[0];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseYear(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1880 && raw <= 2100) {
    return Math.trunc(raw);
  }
  if (typeof raw === "string") {
    const match = /\b(18\d{2}|19\d{2}|20\d{2}|2100)\b/.exec(raw);
    if (match) return Number(match[1]);
  }
  return null;
}

function parseRating(ratingRaw: unknown): { rating: number | null; votes: number | null } {
  if (!isRecord(ratingRaw)) return { rating: null, votes: null };
  const rawValue = typeof ratingRaw["value"] === "number" && Number.isFinite(ratingRaw["value"])
    ? ratingRaw["value"]
    : null;
  const rawCount = typeof ratingRaw["count"] === "number" && Number.isFinite(ratingRaw["count"])
    ? Math.trunc(ratingRaw["count"])
    : null;
  const rating = rawValue !== null && rawValue > 0 && (rawCount === null || rawCount > 0)
    ? rawValue
    : null;
  return {
    rating,
    votes: rawCount !== null && rawCount >= 0 ? rawCount : null,
  };
}

function parseSearchCandidates(payload: unknown): FrodoSearchCandidate[] {
  if (!isRecord(payload) || !Array.isArray(payload["items"])) return [];
  const items: FrodoSearchCandidate[] = [];
  for (const entry of payload["items"]) {
    if (!isRecord(entry) || !isRecord(entry["target"])) continue;
    const target = entry["target"];
    const typeName = typeof entry["type_name"] === "string" ? entry["type_name"].trim() : "";
    const targetType = typeof target["type"] === "string" ? target["type"].trim().toLowerCase() : "";

    let mediaType: ScraperMediaType | null = null;
    if (typeName === "电影" || targetType === "movie") {
      mediaType = "movie";
    } else if (typeName === "电视剧" || targetType === "tv") {
      mediaType = "tv";
    }
    if (!mediaType) continue;

    const id =
      typeof target["id"] === "string" || typeof target["id"] === "number"
        ? String(target["id"]).trim()
        : "";
    const title = typeof target["title"] === "string" ? target["title"].trim() : "";
    if (!id || !title) continue;

    const seasonParsed = parseDoubanSeasonTitle(title);
    const { rating, votes } = parseRating(target["rating"]);
    const year = parseYear(target["year"] ?? target["card_subtitle"]);
    const url =
      typeof target["url"] === "string" && /^https:\/\/(?:movie|m)\.douban\.com\//i.test(target["url"])
        ? target["url"]
        : `https://movie.douban.com/subject/${encodeURIComponent(id)}/`;

    items.push({
      id,
      mediaType,
      title,
      cleanTitle: seasonParsed.cleanTitle || title,
      seasonNumber: seasonParsed.seasonNumber,
      year,
      rating,
      votes,
      url,
    });
  }
  return items;
}

function cleanDoubanIntro(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^[\s\u3000]+|[\s\u3000]+$/g, ""))
    .filter((line) => line.length > 0)
    .join("\n")
    .trim();
  return cleaned || null;
}

function parseDoubanTags(rawTags: unknown): string[] {
  if (!Array.isArray(rawTags)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawTags) {
    let name = "";
    if (typeof entry === "string") {
      name = entry.trim();
    } else if (isRecord(entry) && typeof entry["name"] === "string") {
      name = entry["name"].trim();
    }
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

function isYearCompatible(
  targetYear: number | null | undefined,
  candidateYear: number | null,
  mediaType: ScraperMediaType,
): boolean {
  if (!targetYear || !candidateYear) return true;
  if (mediaType === "movie") {
    return Math.abs(targetYear - candidateYear) <= 1;
  }
  return candidateYear >= targetYear - 1 && candidateYear <= targetYear + 15;
}

function selectBestSearchCandidate(
  candidates: readonly FrodoSearchCandidate[],
  input: DoubanDetailLookupInput,
  fromImdbQuery: boolean,
): FrodoSearchCandidate | null {
  const sameType = candidates.filter((item) => item.mediaType === input.mediaType);
  if (sameType.length === 0) return null;

  if (fromImdbQuery && sameType.length === 1) {
    const only = sameType[0]!;
    if (isYearCompatible(input.year, only.year, input.mediaType)) {
      return only;
    }
  }

  const targetKeys = new Set<string>();
  const titleKey = normalizeMediaMatchTitle(input.title);
  if (titleKey) targetKeys.add(titleKey);
  if (input.originalTitle) {
    const origKey = normalizeMediaMatchTitle(input.originalTitle);
    if (origKey) targetKeys.add(origKey);
  }

  let best: FrodoSearchCandidate | null = null;
  let bestScore = -1;

  for (const item of sameType) {
    if (!isYearCompatible(input.year, item.year, input.mediaType)) continue;
    const cleanKey = normalizeMediaMatchTitle(item.cleanTitle || item.title);
    const rawKey = normalizeMediaMatchTitle(item.title);
    const titleMatched = targetKeys.has(cleanKey) || targetKeys.has(rawKey);
    if (!fromImdbQuery && !titleMatched) continue;

    let score = 0;
    if (titleMatched) score += 2000;
    if (input.year && item.year === input.year) score += 1000;
    if (input.seasonNumber !== null && input.seasonNumber !== undefined) {
      if (item.seasonNumber === input.seasonNumber) score += 400;
      else if (input.seasonNumber === 1 && item.seasonNumber === null) score += 300;
    } else if (item.seasonNumber === null || item.seasonNumber === 1) {
      score += 200;
    }
    if (item.rating !== null) score += 100;
    score += Math.log10((item.votes ?? 0) + 1) * 10;

    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }

  return best;
}

function parseDetailResponse(
  payload: unknown,
  fallback: {
    id: string;
    mediaType: ScraperMediaType;
    title: string;
    year: number | null;
    rating: number | null;
    votes: number | null;
    url: string;
  },
): DoubanDetailResult | null {
  if (!isRecord(payload)) return null;
  const id =
    typeof payload["id"] === "string" || typeof payload["id"] === "number"
      ? String(payload["id"]).trim()
      : fallback.id;
  if (!id) return null;

  const title =
    typeof payload["title"] === "string" && payload["title"].trim()
      ? payload["title"].trim()
      : fallback.title;
  const year = parseYear(payload["year"] ?? payload["pubdate"]) ?? fallback.year;
  const { rating, votes } = parseRating(payload["rating"]);
  const intro = cleanDoubanIntro(payload["intro"]);
  const tags = parseDoubanTags(payload["tags"]);

  const rawImdb =
    typeof payload["imdb"] === "string"
      ? payload["imdb"].trim()
      : typeof payload["imdb_id"] === "string"
        ? payload["imdb_id"].trim()
        : "";
  const imdbId = IMDB_ID_RE.test(rawImdb) ? rawImdb.toLowerCase() : null;
  const url =
    typeof payload["url"] === "string" && /^https:\/\/(?:movie|m)\.douban\.com\//i.test(payload["url"])
      ? payload["url"]
      : fallback.url || `https://movie.douban.com/subject/${encodeURIComponent(id)}/`;

  return {
    id,
    mediaType: fallback.mediaType,
    title,
    year,
    rating: rating ?? fallback.rating,
    votes: votes ?? fallback.votes,
    intro,
    tags,
    imdbId,
    url,
  };
}

export class DoubanDetailClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { value: DoubanDetailResult | null; expiresAt: number }>();
  private circuitOpenUntil = 0;

  constructor(options: DoubanDetailClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  resetStateForTests(): void {
    this.cache.clear();
    this.circuitOpenUntil = 0;
  }

  isCircuitOpen(): boolean {
    return this.now() < this.circuitOpenUntil;
  }

  private writeCache(key: string, value: DoubanDetailResult | null): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { value, expiresAt: this.now() + CACHE_TTL_MS });
  }

  private async requestFrodoJson(
    path: string,
    params: Record<string, string>,
  ): Promise<{ ok: true; data: unknown } | { ok: false; tripped: boolean }> {
    if (this.now() < this.circuitOpenUntil) {
      return { ok: false, tripped: true };
    }
    try {
      const url = buildSignedDoubanFrodoUrl(path, params, this.now());
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          "User-Agent": pickUserAgent(),
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (response.status === 403 || response.status === 418 || response.status === 429) {
        this.circuitOpenUntil = this.now() + CIRCUIT_OPEN_MS;
        return { ok: false, tripped: true };
      }
      if (!response.ok) {
        return { ok: false, tripped: false };
      }
      const data: unknown = await response.json();
      return { ok: true, data };
    } catch {
      // 偶发网络抖动或解析异常不直接锁死全域 5 分钟，仅静默降级当前请求
      return { ok: false, tripped: false };
    }
  }

  private async searchByQuery(query: string): Promise<FrodoSearchCandidate[] | null> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const res = await this.requestFrodoJson("/search/movie", {
      q: trimmed,
      start: "0",
      count: "15",
    });
    if (!res.ok) return null;
    return parseSearchCandidates(res.data);
  }

  async fetchDetail(input: DoubanDetailLookupInput): Promise<DoubanDetailResult | null> {
    const cacheKey = [
      input.mediaType,
      input.doubanId?.trim() ?? "",
      input.imdbId?.trim().toLowerCase() ?? "",
      normalizeMediaMatchTitle(input.title),
      normalizeMediaMatchTitle(input.originalTitle ?? ""),
      String(input.year ?? ""),
      String(input.seasonNumber ?? ""),
    ].join("|");

    const hit = this.cache.get(cacheKey);
    if (hit && hit.expiresAt > this.now()) {
      return hit.value;
    }

    if (this.now() < this.circuitOpenUntil) {
      return null;
    }

    try {
      let matched: FrodoSearchCandidate | null = null;
      const directId = input.doubanId?.trim() ?? "";

      if (directId) {
        matched = {
          id: directId,
          mediaType: input.mediaType,
          title: input.title,
          cleanTitle: input.title,
          seasonNumber: input.seasonNumber ?? null,
          year: input.year ?? null,
          rating: null,
          votes: null,
          url: `https://movie.douban.com/subject/${encodeURIComponent(directId)}/`,
        };
      } else {
        const imdb = input.imdbId?.trim().toLowerCase() ?? "";
        if (IMDB_ID_RE.test(imdb)) {
          const imdbCandidates = await this.searchByQuery(imdb);
          if (imdbCandidates === null) {
            return null;
          }
          matched = selectBestSearchCandidate(imdbCandidates, input, true);
        }

        if (!matched) {
          const titleQuery = input.title.trim();
          if (titleQuery) {
            const queryText = input.year ? `${titleQuery} ${input.year}` : titleQuery;
            const titleCandidates = await this.searchByQuery(queryText);
            if (titleCandidates === null) {
              return null;
            }
            matched = selectBestSearchCandidate(titleCandidates, input, false);
            if (!matched && input.year) {
              const bareCandidates = await this.searchByQuery(titleQuery);
              if (bareCandidates === null) {
                return null;
              }
              matched = selectBestSearchCandidate(bareCandidates, input, false);
            }
          }
        }
      }

      if (!matched) {
        this.writeCache(cacheKey, null);
        return null;
      }

      const detailPath = `/${input.mediaType}/${encodeURIComponent(matched.id)}`;
      const detailRes = await this.requestFrodoJson(detailPath, {});
      if (!detailRes.ok) {
        if (detailRes.tripped) return null;
        const fallbackResult: DoubanDetailResult | null =
          matched.rating !== null
            ? {
                id: matched.id,
                mediaType: input.mediaType,
                title: matched.title,
                year: matched.year,
                rating: matched.rating,
                votes: matched.votes,
                intro: null,
                tags: [],
                imdbId: null,
                url: matched.url,
              }
            : null;
        this.writeCache(cacheKey, fallbackResult);
        return fallbackResult;
      }

      const detail = parseDetailResponse(detailRes.data, {
        id: matched.id,
        mediaType: input.mediaType,
        title: matched.title,
        year: matched.year,
        rating: matched.rating,
        votes: matched.votes,
        url: matched.url,
      });
      this.writeCache(cacheKey, detail);
      return detail;
    } catch {
      return null;
    }
  }
}

const defaultDoubanDetailClient = new DoubanDetailClient();

export function createDoubanDetailClient(
  options: DoubanDetailClientOptions = {},
): DoubanDetailClient {
  return new DoubanDetailClient(options);
}

export function resetDoubanDetailClientStateForTests(): void {
  defaultDoubanDetailClient.resetStateForTests();
}

export async function fetchDoubanDetail(
  input: DoubanDetailLookupInput & { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<DoubanDetailResult | null> {
  if (input.fetchImpl !== undefined) {
    const isolated = new DoubanDetailClient({
      fetchImpl: input.fetchImpl,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
    return isolated.fetchDetail(input);
  }
  return defaultDoubanDetailClient.fetchDetail(input);
}
