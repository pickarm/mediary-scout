/**
 * Fanart.tv 高清透明标题、横版缩略图、季海报与背景图客户端。
 * 严格吸收 MoviePilot `app/modules/fanart/__init__.py` 防串剧铁律：
 * - 电影：使用 tmdbId 请求 `movies/{tmdbId}`；
 * - 剧集：优先使用 tvdbId 请求 `tv/{tvdbId}`，缺 tvdbId 时才用 tmdbId 并显式带 `?source=tmdb`！
 * - 语言优选 `zh -> en -> 全部`，同语言内按 `likes` 降序；
 * - 后缀 `.jpeg` 归一化为 `.jpg`（仅放行 http/https 链接）；特别篇 `season=0` 命名 `season-specials-poster.jpg`；
 * - 缺图或任意请求异常静默返回空结果，绝不抛错阻断主流程。
 */
import { createHash } from "node:crypto";
import type { FanartImagesResult, ScraperMediaType } from "./types.js";

const FANART_API_BASE = "https://webservice.fanart.tv/v3";
const DEFAULT_TIMEOUT_MS = 4500;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 300;
const MAX_EXTRA_FANART = 10;

interface FanartImageEntry {
  url: string;
  lang: string;
  likes: number;
  season?: string;
}

export interface FanartLookupInput {
  mediaType: ScraperMediaType;
  tmdbId: number | null | undefined;
  tvdbId?: number | null | undefined;
  apiKey: string | null | undefined;
  clientKey?: string | null | undefined;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface FanartClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

function hashOptionalKey(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return "";
  return createHash("sha256").update(trimmed).digest("hex").slice(0, 12);
}

function isHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** 将 `.jpeg` 后缀统一归一化为 `.jpg`（保留原有查询串与哈希）。 */
export function normalizeFanartImageUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  return trimmed.replace(/\.jpeg(?=($|[?#]))/i, ".jpg");
}

/** Emby 标准季海报文件名：第 0 季特别篇强制 `season-specials-poster.jpg`，其余 `seasonXX-poster.jpg`。 */
export function getSeasonPosterFilename(seasonNumber: number): string {
  const normalized = Number.isFinite(seasonNumber) ? Math.max(0, Math.trunc(seasonNumber)) : 0;
  if (normalized === 0) {
    return "season-specials-poster.jpg";
  }
  return `season${String(normalized).padStart(2, "0")}-poster.jpg`;
}

function normalizePositiveId(id: number | null | undefined): number | null {
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * 构造 Fanart.tv v3 请求 URL（严格落地防串剧铁律）。
 * 若必要 ID 或 API Key 缺失，返回 null。
 */
export function buildFanartRequestUrl(input: {
  mediaType: ScraperMediaType;
  tmdbId: number | null | undefined;
  tvdbId?: number | null | undefined;
  apiKey: string | null | undefined;
  clientKey?: string | null | undefined;
}): string | null {
  const apiKey = input.apiKey?.trim() ?? "";
  if (!apiKey) return null;

  const tmdbId = normalizePositiveId(input.tmdbId);
  const tvdbId = normalizePositiveId(input.tvdbId);

  const params = new URLSearchParams({ api_key: apiKey });
  const clientKey = input.clientKey?.trim();
  if (clientKey) {
    params.set("client_key", clientKey);
  }

  if (input.mediaType === "movie") {
    if (tmdbId === null) return null;
    return `${FANART_API_BASE}/movies/${tmdbId}?${params.toString()}`;
  }

  // 剧集防串剧铁律：优先使用 tvdbId；缺 tvdbId 时必须显式附加 ?source=tmdb
  if (tvdbId !== null) {
    return `${FANART_API_BASE}/tv/${tvdbId}?${params.toString()}`;
  }
  if (tmdbId !== null) {
    params.set("source", "tmdb");
    return `${FANART_API_BASE}/tv/${tmdbId}?${params.toString()}`;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseFanartEntries(rawList: unknown): FanartImageEntry[] {
  if (!Array.isArray(rawList)) return [];
  const entries: FanartImageEntry[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) continue;
    const rawUrl = typeof item["url"] === "string" ? item["url"].trim() : "";
    if (!rawUrl || !isHttpUrl(rawUrl)) continue;
    const url = normalizeFanartImageUrl(rawUrl);
    const lang = typeof item["lang"] === "string" ? item["lang"].trim().toLowerCase() : "";
    const likesRaw = item["likes"];
    const likes =
      typeof likesRaw === "number" && Number.isFinite(likesRaw)
        ? likesRaw
        : typeof likesRaw === "string" && /^\d+$/.test(likesRaw.trim())
          ? Number(likesRaw.trim())
          : 0;
    const season =
      typeof item["season"] === "string"
        ? item["season"].trim().toLowerCase()
        : typeof item["season"] === "number" && Number.isInteger(item["season"])
          ? String(item["season"])
          : undefined;
    entries.push({
      url,
      lang,
      likes,
      ...(season !== undefined ? { season } : {}),
    });
  }
  return entries;
}

function fanartLanguageRank(lang: string): number {
  const normalized = lang.trim().toLowerCase();
  if (normalized === "zh" || normalized === "zh-cn" || normalized === "zh-tw" || normalized === "cn") {
    return 0;
  }
  if (normalized === "en") {
    return 1;
  }
  return 2;
}

/** 按 `zh -> en -> 全部` 优先级，再按 `likes` 降序排序。 */
export function sortFanartEntries(entries: readonly FanartImageEntry[]): FanartImageEntry[] {
  return [...entries].sort((a, b) => {
    const langDiff = fanartLanguageRank(a.lang) - fanartLanguageRank(b.lang);
    if (langDiff !== 0) return langDiff;
    return b.likes - a.likes;
  });
}

function pickBestUrl(...lists: ReadonlyArray<readonly FanartImageEntry[]>): string | null {
  for (const list of lists) {
    const best = sortFanartEntries(list)[0];
    if (best?.url) return best.url;
  }
  return null;
}

export function parseFanartPayload(
  payload: unknown,
  mediaType: ScraperMediaType,
): FanartImagesResult {
  const empty: FanartImagesResult = {
    posterUrl: null,
    fanartUrl: null,
    extraFanartUrls: [],
    clearlogoUrl: null,
    thumbUrl: null,
    bannerUrl: null,
    discUrl: null,
    seasonPosters: {},
  };
  if (!isRecord(payload)) return empty;

  if (mediaType === "movie") {
    const posters = parseFanartEntries(payload["movieposter"]);
    const backgrounds = sortFanartEntries(parseFanartEntries(payload["moviebackground"]));
    const hdLogos = parseFanartEntries(payload["hdmovielogo"]);
    const sdLogos = parseFanartEntries(payload["movielogo"]);
    const thumbs = parseFanartEntries(payload["moviethumb"]);
    const banners = parseFanartEntries(payload["moviebanner"]);
    const discs = parseFanartEntries(payload["moviedisc"]);

    const fanartUrl = backgrounds[0]?.url ?? null;
    const extraFanartUrls = backgrounds.slice(1, 1 + MAX_EXTRA_FANART).map((item) => item.url);

    return {
      posterUrl: pickBestUrl(posters),
      fanartUrl,
      extraFanartUrls,
      clearlogoUrl: pickBestUrl(hdLogos, sdLogos),
      thumbUrl: pickBestUrl(thumbs),
      bannerUrl: pickBestUrl(banners),
      discUrl: pickBestUrl(discs),
      seasonPosters: {},
    };
  }

  const posters = parseFanartEntries(payload["tvposter"]);
  const backgrounds = sortFanartEntries(parseFanartEntries(payload["showbackground"]));
  const hdLogos = parseFanartEntries(payload["hdtvlogo"]);
  const sdLogos = parseFanartEntries(payload["clearlogo"]);
  const thumbs = parseFanartEntries(payload["tvthumb"]);
  const banners = parseFanartEntries(payload["tvbanner"]);
  const rawSeasonPosters = parseFanartEntries(payload["seasonposter"]);

  const groupedSeasons = new Map<number, FanartImageEntry[]>();
  for (const entry of rawSeasonPosters) {
    if (!entry.season || !/^\d+$/.test(entry.season)) continue;
    const seasonNum = Number(entry.season);
    if (!Number.isInteger(seasonNum) || seasonNum < 0) continue;
    const bucket = groupedSeasons.get(seasonNum) ?? [];
    bucket.push(entry);
    groupedSeasons.set(seasonNum, bucket);
  }

  const seasonPosters: Record<number, string> = {};
  for (const [seasonNum, bucket] of groupedSeasons.entries()) {
    const best = sortFanartEntries(bucket)[0];
    if (best?.url) {
      seasonPosters[seasonNum] = best.url;
    }
  }

  const fanartUrl = backgrounds[0]?.url ?? null;
  const extraFanartUrls = backgrounds.slice(1, 1 + MAX_EXTRA_FANART).map((item) => item.url);

  return {
    posterUrl: pickBestUrl(posters),
    fanartUrl,
    extraFanartUrls,
    clearlogoUrl: pickBestUrl(hdLogos, sdLogos),
    thumbUrl: pickBestUrl(thumbs),
    bannerUrl: pickBestUrl(banners),
    discUrl: null,
    seasonPosters,
  };
}

export class FanartClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { value: FanartImagesResult | null; expiresAt: number }>();

  constructor(options: FanartClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  resetStateForTests(): void {
    this.cache.clear();
  }

  private writeCache(key: string, value: FanartImagesResult | null): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { value, expiresAt: this.now() + CACHE_TTL_MS });
  }

  async fetchImages(
    input: Omit<FanartLookupInput, "fetchImpl" | "timeoutMs">,
  ): Promise<FanartImagesResult | null> {
    const url = buildFanartRequestUrl(input);
    if (!url) return null;

    const normTvdb = normalizePositiveId(input.tvdbId);
    const normTmdb = normalizePositiveId(input.tmdbId);
    const cacheKey = [
      input.mediaType,
      String(normTvdb ?? ""),
      String(normTmdb ?? ""),
      hashOptionalKey(input.clientKey),
    ].join("|");

    const hit = this.cache.get(cacheKey);
    if (hit && hit.expiresAt > this.now()) {
      return hit.value;
    }

    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        if (response.status === 404) {
          this.writeCache(cacheKey, null);
        }
        return null;
      }
      const data: unknown = await response.json();
      const parsed = parseFanartPayload(data, input.mediaType);
      this.writeCache(cacheKey, parsed);
      return parsed;
    } catch {
      return null;
    }
  }
}

const defaultFanartClient = new FanartClient();

export function createFanartClient(options: FanartClientOptions = {}): FanartClient {
  return new FanartClient(options);
}

export function resetFanartClientStateForTests(): void {
  defaultFanartClient.resetStateForTests();
}

export async function fetchFanartImages(
  input: FanartLookupInput,
): Promise<FanartImagesResult | null> {
  if (input.fetchImpl !== undefined) {
    const isolated = new FanartClient({
      fetchImpl: input.fetchImpl,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
    return isolated.fetchImages(input);
  }
  return defaultFanartClient.fetchImages(input);
}
