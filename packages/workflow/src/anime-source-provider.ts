import { createHash } from "node:crypto";
import type {
  ResourceCandidate,
  ResourceSnapshot,
  ResourceType,
} from "./domain.js";
import type { ResourceProvider, ResourceSearchInput } from "./ports.js";
import {
  classifySourceFailure,
  mergeSourceHealth,
  type MergedSourceHealth,
  type SourceHealth,
} from "./resource-source-health.js";

const DEFAULT_ANIME_GARDEN_BASE_URL = "https://api.animes.garden/resources";
const DEFAULT_MIKAN_BASE_URL = "https://mikanani.me";
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_MIKAN_BANGUMI_FOLLOWUPS = 2;

const BTIH_RE = /urn:btih:([a-f0-9]{40}|[a-z2-7]{32})/i;
const HEX_40_RE = /(?:^|[^a-f0-9])([a-f0-9]{40})(?:$|[^a-f0-9])/i;
const BASE32_32_EXACT_RE = /^[a-z2-7]{32}$/i;
const BASE32_32_PATH_RE = /(?:^|[/:=])([a-z2-7]{32})(?=\.torrent\b|$|[?&#/])/i;
const BANGUMI_ID_RE = /\/Home\/Bangumi\/(\d+)/gi;

export interface AnimeSourceConfig {
  enabled: boolean;
  animeGardenBaseUrl: string;
  mikanBaseUrl: string;
}

export interface AnimeSourceResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type AnimeSourceFetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    signal?: AbortSignal;
  },
) => Promise<AnimeSourceResponseLike>;

export interface AnimeSourceProviderOptions {
  config?: Partial<AnimeSourceConfig>;
  enabled?: boolean;
  animeGardenBaseUrl?: string;
  mikanBaseUrl?: string;
  /** 未传时视为允许；明确传入时必须包含 "magnet" 才生效。 */
  allowedTypes?: ReadonlySet<ResourceType> | readonly ResourceType[];
  fetchFn?: AnimeSourceFetchFn;
  now?: () => string;
  requestTimeoutMs?: number;
}

class AnimeSourceProtocolError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "AnimeSourceProtocolError";
  }
}

class AnimeSourceRequestError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "AnimeSourceRequestError";
  }
}

interface AnimeMagnetFact {
  title: string;
  infoHash: string;
  magnetUrl: string;
  sizeBytes: number | null;
  datetime: string;
  fansub: string;
  source: "animegarden" | "mikan";
}

export class AnimeSourceProvider implements ResourceProvider {
  private readonly config: AnimeSourceConfig;
  private readonly allowsMagnet: boolean;
  private readonly fetchFn: AnimeSourceFetchFn;
  private readonly now: () => string;
  private readonly requestTimeoutMs: number;

  constructor(options: AnimeSourceProviderOptions = {}) {
    const enabled = options.config?.enabled ?? options.enabled ?? false;
    const animeGardenBaseUrl = validateHttpBaseUrl(
      options.config?.animeGardenBaseUrl ?? options.animeGardenBaseUrl,
      DEFAULT_ANIME_GARDEN_BASE_URL,
      "ANIME_GARDEN_INVALID_BASE_URL",
    );
    const mikanBaseUrl = validateHttpBaseUrl(
      options.config?.mikanBaseUrl ?? options.mikanBaseUrl,
      DEFAULT_MIKAN_BASE_URL,
      "MIKAN_INVALID_BASE_URL",
    );
    this.config = {
      enabled,
      animeGardenBaseUrl,
      mikanBaseUrl,
    };
    this.allowsMagnet = checkMagnetAllowed(options.allowedTypes);
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? (() => new Date().toISOString());
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    const keyword = input.keyword.trim();
    const createdAt = this.now();

    // 严格门禁：演练模式、未启用、非 anime 类型、明确不允许 magnet、空关键词均零请求放行。
    if (
      process.env.MEDIA_TRACK_REHEARSAL === "1" ||
      !this.config.enabled ||
      input.mediaContext?.mediaType !== "anime" ||
      !this.allowsMagnet ||
      !keyword
    ) {
      return buildSnapshot({
        keyword,
        workflowRunId: input.workflowRunId,
        facts: [],
        createdAt,
        health: { status: "healthy", unhealthySources: [] },
      });
    }

    const [gardenOutcome, mikanOutcome] = await Promise.allSettled([
      this.fetchAnimeGarden(keyword),
      this.fetchMikan(keyword),
    ]);

    const merged: AnimeMagnetFact[] = [];
    const seenHashes = new Set<string>();
    const failures: unknown[] = [];
    let succeededSources = 0;

    for (const outcome of [gardenOutcome, mikanOutcome]) {
      if (outcome.status === "fulfilled") {
        succeededSources += 1;
        for (const fact of outcome.value) {
          const key = fact.infoHash.toLowerCase();
          if (seenHashes.has(key)) continue;
          seenHashes.add(key);
          merged.push(fact);
        }
      } else {
        failures.push(outcome.reason);
      }
    }

    // 只要至少一个子源正常响应，即不污染整体 sourceHealth。
    const mergedHealth =
      succeededSources > 0 || failures.length === 0
        ? { status: "healthy" as const, unhealthySources: [] }
        : mergeSourceHealth(
            failures.map<SourceHealth>((err) => ({
              status:
                err instanceof AnimeSourceProtocolError
                  ? "protocol_error"
                  : classifySourceFailure(err),
              source: "anime-sources",
            })),
          );
    const health: MergedSourceHealth = {
      status: mergedHealth.status,
      unhealthySources: Array.from(new Set(mergedHealth.unhealthySources)),
    };

    return buildSnapshot({
      keyword,
      workflowRunId: input.workflowRunId,
      facts: merged,
      createdAt,
      health,
    });
  }

  private async fetchAnimeGarden(keyword: string): Promise<AnimeMagnetFact[]> {
    const url = new URL(this.config.animeGardenBaseUrl);
    url.searchParams.set("search", keyword);
    url.searchParams.set("pageSize", "50");

    const response = await this.performFetch(url.toString(), {
      Accept: "application/json",
      "User-Agent": "mediary-scout/1.0",
    });

    if (!response.ok) {
      throw new AnimeSourceRequestError(`AnimeGarden 请求失败（HTTP ${response.status}）`);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new AnimeSourceProtocolError("AnimeGarden 返回非 JSON 响应");
    }

    return parseAnimeGardenPayload(payload);
  }

  private async fetchMikan(keyword: string): Promise<AnimeMagnetFact[]> {
    const rssSearchUrl = `${this.config.mikanBaseUrl}/RSS/Search?searchstr=${encodeURIComponent(keyword)}`;
    const response = await this.performFetch(rssSearchUrl, {
      Accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
      "User-Agent": "mediary-scout/1.0",
    });

    if (!response.ok) {
      throw new AnimeSourceRequestError(`Mikan RSS 请求失败（HTTP ${response.status}）`);
    }

    const xml = await response.text();
    if (!looksLikeRssXml(xml)) {
      throw new AnimeSourceProtocolError("Mikan RSS 返回非有效 XML 响应");
    }

    const directFacts = parseMikanRssXml(xml);
    if (directFacts.length > 0) {
      return directFacts;
    }

    // /RSS/Search 无有效条目时，按需通过 /Home/Search 提取 bangumiId 再拉 /RSS/Bangumi。
    try {
      const homeSearchUrl = `${this.config.mikanBaseUrl}/Home/Search?searchstr=${encodeURIComponent(keyword)}`;
      const homeRes = await this.performFetch(homeSearchUrl, {
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "User-Agent": "mediary-scout/1.0",
      });
      if (!homeRes.ok) {
        return [];
      }
      const html = await homeRes.text();
      const bangumiIds = extractBangumiIds(html).slice(0, MAX_MIKAN_BANGUMI_FOLLOWUPS);
      if (bangumiIds.length === 0) {
        return [];
      }

      const bangumiResults = await Promise.allSettled(
        bangumiIds.map(async (bangumiId) => {
          const bangumiRssUrl = `${this.config.mikanBaseUrl}/RSS/Bangumi?bangumiId=${encodeURIComponent(bangumiId)}`;
          const rssRes = await this.performFetch(bangumiRssUrl, {
            Accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
            "User-Agent": "mediary-scout/1.0",
          });
          if (!rssRes.ok) return [];
          const bangumiXml = await rssRes.text();
          return looksLikeRssXml(bangumiXml) ? parseMikanRssXml(bangumiXml) : [];
        }),
      );

      const collected: AnimeMagnetFact[] = [];
      for (const item of bangumiResults) {
        if (item.status === "fulfilled") {
          collected.push(...item.value);
        }
      }
      return collected;
    } catch {
      // 补充番剧 RSS 失败时保留主搜索正常空结果，不推翻 Mikan 健康态。
      return [];
    }
  }

  private async performFetch(
    url: string,
    headers: Record<string, string>,
  ): Promise<AnimeSourceResponseLike> {
    try {
      return await this.fetchFn(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const wrapped = new AnimeSourceRequestError(`动漫资源源网络异常：${msg}`);
      if (typeof error === "object" && error !== null && "code" in error) {
        (wrapped as Error & { code?: unknown }).code = (error as { code?: unknown }).code;
      }
      if (typeof error === "object" && error !== null && "cause" in error) {
        (wrapped as Error & { cause?: unknown }).cause = (error as { cause?: unknown }).cause;
      }
      throw wrapped;
    }
  }
}

function validateHttpBaseUrl(
  raw: string | undefined,
  fallback: string,
  errorCode: string,
): string {
  const trimmed = raw?.trim() ?? "";
  const candidate = trimmed || fallback;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`${errorCode}: 地址必须为合法的 http(s):// URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${errorCode}: 仅支持 http:// 或 https:// 协议`);
  }
  return candidate.replace(/\/+$/, "");
}

function checkMagnetAllowed(
  allowedTypes: ReadonlySet<ResourceType> | readonly ResourceType[] | undefined,
): boolean {
  if (allowedTypes === undefined) {
    return true;
  }
  if (allowedTypes instanceof Set) {
    return allowedTypes.has("magnet");
  }
  return (allowedTypes as readonly ResourceType[]).includes("magnet");
}

function parseAnimeGardenPayload(payload: unknown): AnimeMagnetFact[] {
  let rows: unknown[];
  if (Array.isArray(payload)) {
    rows = payload;
  } else if (isRecord(payload)) {
    if (Array.isArray(payload["resources"])) {
      rows = payload["resources"];
    } else if (Array.isArray(payload["items"])) {
      rows = payload["items"];
    } else if (Array.isArray(payload["data"])) {
      rows = payload["data"];
    } else {
      throw new AnimeSourceProtocolError("AnimeGarden 响应结构不符合预期");
    }
  } else {
    throw new AnimeSourceProtocolError("AnimeGarden 响应格式无效");
  }

  const facts: AnimeMagnetFact[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const title = stringValue(row["title"] || row["name"]).trim();
    const rawMagnet = stringValue(
      row["magnet"] || row["magnetUri"] || row["magnet_uri"] || row["url"],
    ).trim();
    const rawHash = stringValue(row["hash"] || row["infoHash"] || row["info_hash"]).trim();

    const infoHash = extractInfoHash(rawMagnet) || extractInfoHash(rawHash);
    if (!infoHash) continue;

    const magnetUrl = rawMagnet.startsWith("magnet:")
      ? rawMagnet
      : `magnet:?xt=urn:btih:${infoHash}`;

    facts.push({
      title: title || `AnimeGarden (${infoHash.slice(0, 8)})`,
      infoHash,
      magnetUrl,
      sizeBytes: parseSizeBytes(row["size"] ?? row["sizeBytes"] ?? row["fileSize"]),
      datetime: stringValue(
        row["publishedAt"] || row["publishAt"] || row["createdAt"] || row["datetime"],
      ).trim(),
      fansub: extractFansubName(row),
      source: "animegarden",
    });
  }
  return facts;
}

function extractFansubName(row: Record<string, unknown>): string {
  const direct = row["fansubName"] ?? row["team"] ?? row["fansub"];
  if (typeof direct === "string") return direct.trim();
  if (isRecord(direct)) {
    return stringValue(direct["name"] || direct["title"]).trim();
  }
  const publisher = row["publisher"];
  if (isRecord(publisher)) {
    return stringValue(publisher["name"]).trim();
  }
  return "";
}

function looksLikeRssXml(xml: string): boolean {
  const lower = xml.toLowerCase();
  return lower.includes("<rss") || lower.includes("<channel") || lower.includes("<item");
}

function parseMikanRssXml(xml: string): AnimeMagnetFact[] {
  const facts: AnimeMagnetFact[] = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;

  while ((match = itemRe.exec(xml)) !== null) {
    const block = match[1] ?? "";
    const title = extractTagText(block, "title");
    const guid = extractTagText(block, "guid");
    const link = extractTagText(block, "link");
    const torrentBlock = extractTagRaw(block, "torrent");
    const torrentLink = torrentBlock ? extractTagText(torrentBlock, "link") : "";
    const torrentContentLength = torrentBlock
      ? extractTagText(torrentBlock, "contentLength")
      : "";
    const torrentPubDate = torrentBlock ? extractTagText(torrentBlock, "pubDate") : "";
    const itemPubDate = extractTagText(block.replace(/<torrent\b[\s\S]*?<\/torrent>/gi, ""), "pubDate");
    const enclosure = extractEnclosureAttributes(block);

    // 按优先级提取 infoHash：<torrent> -> <guid> -> <enclosure url> -> <link>
    const infoHash =
      extractInfoHash(torrentLink) ||
      extractInfoHash(unwrapXmlValue(torrentBlock ?? "")) ||
      extractInfoHash(guid) ||
      extractInfoHash(enclosure.url) ||
      extractInfoHash(link);

    if (!infoHash) continue;

    const sizeBytes =
      parseSizeBytes(enclosure.length) ??
      parseSizeBytes(torrentContentLength) ??
      null;
    const datetime = itemPubDate || torrentPubDate || "";

    facts.push({
      title: title || `Mikan (${infoHash.slice(0, 8)})`,
      infoHash,
      magnetUrl: `magnet:?xt=urn:btih:${infoHash}`,
      sizeBytes,
      datetime,
      fansub: "",
      source: "mikan",
    });
  }

  return facts;
}

function extractBangumiIds(html: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  BANGUMI_ID_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BANGUMI_ID_RE.exec(html)) !== null) {
    const id = match[1];
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function extractTagRaw(xml: string, tagName: string): string | null {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const match = re.exec(xml);
  return match?.[1] ?? null;
}

function extractTagText(xml: string, tagName: string): string {
  const raw = extractTagRaw(xml, tagName);
  if (raw === null) return "";
  return unwrapXmlValue(raw);
}

function unwrapXmlValue(raw: string): string {
  // 兼容多个或带空白的 <![CDATA[...]]> 段
  const withoutCdata = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return decodeXmlEntities(withoutCdata).trim();
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (raw, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : raw;
    })
    .replace(/&#x([0-9a-f]+);/gi, (raw, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : raw;
    })
    .replace(/&amp;/g, "&");
}

function extractEnclosureAttributes(xml: string): { url: string; length: string } {
  const tagMatch = /<enclosure\b([^>]*?)\/?>/i.exec(xml);
  if (!tagMatch?.[1]) {
    return { url: "", length: "" };
  }
  const attrs = tagMatch[1];
  const urlMatch = /\burl\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  const lenMatch = /\blength\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  return {
    url: decodeXmlEntities((urlMatch?.[1] ?? urlMatch?.[2] ?? "").trim()),
    length: (lenMatch?.[1] ?? lenMatch?.[2] ?? "").trim(),
  };
}

function extractInfoHash(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";

  const btihMatch = BTIH_RE.exec(trimmed);
  if (btihMatch?.[1]) {
    return btihMatch[1].toLowerCase();
  }

  const hexMatch = HEX_40_RE.exec(trimmed);
  if (hexMatch?.[1]) {
    return hexMatch[1].toLowerCase();
  }

  if (BASE32_32_EXACT_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }

  const base32Match = BASE32_32_PATH_RE.exec(trimmed);
  if (base32Match?.[1]) {
    return base32Match[1].toLowerCase();
  }

  return "";
}

function parseSizeBytes(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isFinite(num) && num > 0 ? num : null;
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
  facts: AnimeMagnetFact[];
  createdAt: string;
  health: MergedSourceHealth;
}): ResourceSnapshot {
  const material = JSON.stringify({
    workflowRunId: input.workflowRunId ?? null,
    keyword: input.keyword,
    facts: input.facts.map((f) => ({
      title: f.title,
      infoHash: f.infoHash,
      source: f.source,
    })),
  });
  const hash = createHash("sha1").update(material).digest("hex").slice(0, 12);
  const snapshotId = input.workflowRunId
    ? `anime_sources_${input.workflowRunId}_${hash}`
    : `anime_sources_${hash}`;

  const candidates: ResourceCandidate[] = input.facts.map((fact, index) => ({
    id: `${snapshotId}_candidate_${index + 1}`,
    snapshotId,
    index,
    title: fact.title,
    type: "magnet",
    source: fact.source,
    providerPayload: {
      url: fact.magnetUrl,
      infoHash: fact.infoHash,
      sizeBytes: fact.sizeBytes,
      datetime: fact.datetime,
      fansub: fact.fansub,
      rawType: "magnet",
    },
  }));

  return {
    id: snapshotId,
    provider: "anime-sources",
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
