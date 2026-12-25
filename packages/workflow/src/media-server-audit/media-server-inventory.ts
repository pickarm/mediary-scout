/**
 * Emby / Jellyfin 真实库存拉取器。
 *
 * 严格约束：
 * - 严禁调用 `/Shows/Missing`（TMDB 抓取器下该接口恒为空）；
 * - 必须分页拉取真实 `Series` / `Episode`（`IsVirtualItem=false` 并过滤 `LocationType === "Virtual"` 与 `IsMissing === true`）及 `Movie`；
 * - 演练模式（MEDIA_TRACK_REHEARSAL=1）严禁向外部发送请求；
 * - 不跟随重定向，防止携带 `X-Emby-Token` 跳转到未授信地址；报错文案严格脱敏。
 */

import { fetchWithTimeout } from "../fetch-with-timeout.js";
import {
  evaluateMediaProtection,
  parseMediaResolution,
} from "../library/media-quality-policy.js";
import {
  validateMediaServerUrl,
  type MediaServerFetch,
} from "../media-server-refresh.js";
import {
  sanitizeMediaServerAuditError,
  type MediaServerAuditKind,
  type MediaServerEpisodeEntry,
  type MediaServerInventorySnapshot,
  type MediaServerLibraryOption,
  type MediaServerMediaQuality,
  type MediaServerMovieInventory,
  type MediaServerSeriesInventory,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_PAGE_DELAY_MS = 100;
const MAX_PAGINATION_PAGES = 200;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const defaultAuditFetch: MediaServerFetch = async (url, init) => {
  const res = await fetchWithTimeout(
    url,
    { ...init, redirect: "error" },
    DEFAULT_TIMEOUT_MS,
  );
  return {
    ok: res.ok,
    status: res.status,
    text: () => res.text(),
  };
};

function assertNotRehearsal(action: string): void {
  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    throw new Error(`演练模式（MEDIA_TRACK_REHEARSAL=1）禁止${action}。`);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readOptionalInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function readOptionalBytes(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/** 从 Emby / Jellyfin ProviderIds 中大小写不敏感地提取正整数 TMDB ID。 */
export function extractTmdbIdFromProviderIds(raw: unknown): number | null {
  const record = asRecord(raw);
  if (!record) return null;
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() !== "tmdb") continue;
    const id = readOptionalInt(value);
    if (id !== null && id > 0) return id;
  }
  return null;
}

function rankFromDimensions(
  width: number | null,
  height: number | null,
): { label: string; rank: number } | null {
  const w = width ?? 0;
  const h = height ?? 0;
  if (w <= 0 && h <= 0) return null;
  if (w >= 7000 || h >= 3800) return { label: "4320p", rank: 5 };
  if (w >= 3200 || h >= 1800) return { label: "2160p", rank: 4 };
  if (w >= 1600 || h >= 900) return { label: "1080p", rank: 3 };
  if (w >= 1000 || h >= 600) return { label: "720p", rank: 2 };
  return { label: "480p", rank: 1 };
}

/**
 * 将 media-quality-policy 的分辨率档位（0=480p..5=4320p）显式映射到审计档位（1=480p..5=4320p）。
 */
function mapPolicyResolutionToAuditRank(parsed: { label: string; rank: number }): {
  label: string;
  rank: number;
} {
  switch (parsed.rank) {
    case 0:
      return { label: "480p", rank: 1 };
    case 1:
      return { label: "720p", rank: 2 };
    case 2:
      return { label: "1080p", rank: 3 };
    case 3:
      return { label: parsed.label || "1440p", rank: 3 };
    case 4:
      return { label: "2160p", rank: 4 };
    case 5:
      return { label: "4320p", rank: 5 };
    default:
      return { label: parsed.label || "未知", rank: 0 };
  }
}

/**
 * 从 Emby / Jellyfin 条目中综合提取分辨率、HDR/编码、体积以及 PT/特效字幕保护标记。
 */
export function extractQualityFromMediaItem(item: Record<string, unknown>): MediaServerMediaQuality {
  const itemPath = readString(item["Path"]) || null;
  const mediaSources = Array.isArray(item["MediaSources"]) ? item["MediaSources"] : [];
  let sizeBytes = readOptionalBytes(item["Size"]);

  let width: number | null = null;
  let height: number | null = null;
  let codec: string | null = null;
  let videoRange: string | null = null;
  let bestFromDims: { label: string; rank: number } | null = null;
  const embeddedSpecialSubNames: string[] = [];
  const nameHints: string[] = [];
  if (itemPath) nameHints.push(itemPath);
  const itemName = readString(item["Name"]);
  if (itemName) nameHints.push(itemName);

  for (const rawSource of mediaSources) {
    const src = asRecord(rawSource);
    if (!src) continue;
    const sourcePath = readString(src["Path"]) || null;
    const sourceName = readString(src["Name"]) || null;
    if (sourcePath) nameHints.push(sourcePath);
    if (sourceName) nameHints.push(sourceName);
    const sourceSize = readOptionalBytes(src["Size"]);
    if (sourceSize !== null && (sizeBytes === null || sourceSize > sizeBytes)) {
      sizeBytes = sourceSize;
    }

    const streams = Array.isArray(src["MediaStreams"]) ? src["MediaStreams"] : [];
    for (const rawStream of streams) {
      const stream = asRecord(rawStream);
      if (!stream) continue;
      const streamType = readString(stream["Type"]).toLowerCase();
      if (streamType === "video") {
        const sw = readOptionalInt(stream["Width"]);
        const sh = readOptionalInt(stream["Height"]);
        const res = rankFromDimensions(sw, sh);
        if (res && (!bestFromDims || res.rank > bestFromDims.rank)) {
          bestFromDims = res;
          width = sw;
          height = sh;
          codec = readString(stream["Codec"]) || null;
          videoRange =
            readString(stream["VideoRangeType"]) ||
            readString(stream["VideoRange"]) ||
            null;
        } else if (width === null && height === null && (sw !== null || sh !== null)) {
          width = sw;
          height = sh;
          codec = readString(stream["Codec"]) || null;
          videoRange =
            readString(stream["VideoRangeType"]) ||
            readString(stream["VideoRange"]) ||
            null;
        }
      } else if (streamType === "subtitle") {
        const subCodec = readString(stream["Codec"]).toLowerCase();
        const subTitle = readString(stream["DisplayTitle"] ?? stream["Title"]);
        if (subCodec === "ass" || subCodec === "ssa") {
          embeddedSpecialSubNames.push(subTitle ? `${subTitle}.${subCodec}` : `embedded.${subCodec}`);
        } else if (subTitle && /特效/u.test(subTitle)) {
          // 非 ass/ssa 但标题包含“特效”时写入 nameHints，确保被 evaluateMediaProtection 拦截
          nameHints.push(subTitle);
        }
      }
    }
  }

  let fromName: { label: string; rank: number } | null = null;
  for (const hint of nameHints) {
    const parsed = parseMediaResolution(hint);
    if (parsed) {
      const mapped = mapPolicyResolutionToAuditRank(parsed);
      if (!fromName || mapped.rank > fromName.rank) {
        fromName = mapped;
      }
    }
  }
  const bestRes = bestFromDims ?? fromName;

  const protection = evaluateMediaProtection({
    names: nameHints,
    companionSubtitleNames: embeddedSpecialSubNames,
  });

  return {
    resolutionLabel: bestRes?.label ?? "未知",
    resolutionRank: bestRes?.rank ?? 0,
    width,
    height,
    codec,
    videoRange,
    sizeBytes,
    protected: protection.protected,
    isPt: protection.isPt,
    hasSpecialSubtitle: protection.hasSpecialSubtitle,
    protectionReasons: protection.reasons,
  };
}

function assertValidServerCredentials(input: {
  kind: MediaServerAuditKind;
  baseUrl: string;
  apiKey: string;
}): string {
  const valid = validateMediaServerUrl(input.baseUrl);
  if (!valid.ok) {
    throw new Error(`${input.kind === "emby" ? "Emby" : "Jellyfin"} 地址无效：${valid.message}`);
  }
  if (!input.apiKey.trim()) {
    throw new Error(`${input.kind === "emby" ? "Emby" : "Jellyfin"} 未配置 API Key。`);
  }
  return valid.url;
}

async function requestJson(input: {
  kind: MediaServerAuditKind;
  baseUrl: string;
  apiKey: string;
  pathWithQuery: string;
  fetchImpl: MediaServerFetch;
}): Promise<unknown> {
  assertNotRehearsal(`请求 ${input.kind === "emby" ? "Emby" : "Jellyfin"} 媒体库接口`);
  // 安全底线：物理拦截 /Shows/Missing
  if (/\/shows\/missing\b/i.test(input.pathWithQuery)) {
    throw new Error("安全拦截：严禁调用 /Shows/Missing（TMDB 抓取器下该接口恒为空）。");
  }
  const url = `${input.baseUrl}${input.pathWithQuery}`;
  const label = input.kind === "emby" ? "Emby" : "Jellyfin";
  let response;
  try {
    response = await input.fetchImpl(url, {
      method: "GET",
      headers: {
        "X-Emby-Token": input.apiKey.trim(),
        Accept: "application/json",
      },
      redirect: "error",
    });
  } catch (error) {
    throw new Error(
      `${label} 请求失败：${sanitizeMediaServerAuditError(error instanceof Error ? error.message : String(error), [input.apiKey])}`,
    );
  }
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `${label} 接口返回 HTTP ${response.status}：${sanitizeMediaServerAuditError(text, [input.apiKey], 180)}`,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${label} 接口响应不是合法 JSON（${input.pathWithQuery}）。`);
  }
}

export async function listEmbyOrJellyfinLibraries(input: {
  kind: MediaServerAuditKind;
  baseUrl: string;
  apiKey: string;
  fetchImpl?: MediaServerFetch;
}): Promise<MediaServerLibraryOption[]> {
  const baseUrl = assertValidServerCredentials(input);
  const fetchImpl = input.fetchImpl ?? defaultAuditFetch;
  const raw = await requestJson({
    kind: input.kind,
    baseUrl,
    apiKey: input.apiKey,
    pathWithQuery: "/Library/VirtualFolders",
    fetchImpl,
  });
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: MediaServerLibraryOption[] = [];
  for (const entry of raw) {
    const obj = asRecord(entry);
    if (!obj) continue;
    const libraryId = readString(obj["ItemId"] ?? obj["Id"] ?? obj["Guid"]);
    const name = readString(obj["Name"]);
    if (!libraryId || !name) continue;
    const collectionType = readString(obj["CollectionType"]).toLowerCase();
    // 仅保留影视库或未标类型（混合库）
    if (
      collectionType &&
      collectionType !== "tvshows" &&
      collectionType !== "movies" &&
      collectionType !== "mixed"
    ) {
      continue;
    }
    const locations = Array.isArray(obj["Locations"])
      ? obj["Locations"].map((loc) => readString(loc)).filter(Boolean)
      : [];
    out.push({
      serverKind: input.kind,
      libraryId,
      name,
      collectionType: collectionType || "mixed",
      locations,
    });
  }
  return out;
}

async function fetchPagedItems(input: {
  kind: MediaServerAuditKind;
  baseUrl: string;
  apiKey: string;
  query: URLSearchParams;
  pageSize: number;
  pageDelayMs: number;
  fetchImpl: MediaServerFetch;
  sleep: (ms: number) => Promise<void>;
}): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let startIndex = 0;
  for (let page = 0; page < MAX_PAGINATION_PAGES; page += 1) {
    const params = new URLSearchParams(input.query);
    params.set("StartIndex", String(startIndex));
    params.set("Limit", String(input.pageSize));
    const payload = await requestJson({
      kind: input.kind,
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      pathWithQuery: `/Items?${params.toString()}`,
      fetchImpl: input.fetchImpl,
    });
    const record = asRecord(payload);
    const items = Array.isArray(record?.["Items"])
      ? record["Items"]
      : Array.isArray(payload)
        ? payload
        : [];
    const total = readOptionalInt(record?.["TotalRecordCount"]);
    let fetchedThisPage = 0;
    for (const rawItem of items) {
      const obj = asRecord(rawItem);
      if (obj) {
        out.push(obj);
        fetchedThisPage += 1;
      }
    }
    startIndex += items.length;
    if (items.length === 0 || fetchedThisPage === 0) break;
    if (total !== null && startIndex >= total) break;
    if (total === null && items.length < input.pageSize) break;
    if (input.pageDelayMs > 0) {
      await input.sleep(input.pageDelayMs);
    }
  }
  return out;
}

/**
 * 扫描 Emby 或 Jellyfin 的真实剧集（含非 Virtual 单集）与电影库存，
 * 并同步提取 TMDB ID、分辨率、体积与 PT / 特效字幕保护标记。
 */
export async function scanEmbyOrJellyfinInventory(input: {
  kind: MediaServerAuditKind;
  baseUrl: string;
  apiKey: string;
  libraryIds?: readonly string[];
  includeMovies?: boolean;
  pageSize?: number;
  pageDelayMs?: number;
  fetchImpl?: MediaServerFetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}): Promise<MediaServerInventorySnapshot> {
  const baseUrl = assertValidServerCredentials(input);
  const fetchImpl = input.fetchImpl ?? defaultAuditFetch;
  const sleep = input.sleep ?? defaultSleep;
  const now = input.now ?? (() => new Date());
  const pageSize = Math.max(10, Math.min(500, Math.trunc(input.pageSize ?? DEFAULT_PAGE_SIZE)));
  const pageDelayMs =
    typeof input.pageDelayMs === "number" && Number.isFinite(input.pageDelayMs) && input.pageDelayMs >= 0
      ? Math.trunc(input.pageDelayMs)
      : DEFAULT_PAGE_DELAY_MS;
  const parentIds = (input.libraryIds ?? []).map((id) => id.trim()).filter(Boolean);
  const scopes: Array<string | null> = parentIds.length > 0 ? parentIds : [null];

  const seriesMap = new Map<string, Record<string, unknown>>();
  for (const parentId of scopes) {
    const query = new URLSearchParams({
      Recursive: "true",
      IncludeItemTypes: "Series",
      Fields: "ProviderIds,ProductionYear,Path",
    });
    if (parentId) query.set("ParentId", parentId);
    const items = await fetchPagedItems({
      kind: input.kind,
      baseUrl,
      apiKey: input.apiKey,
      query,
      pageSize,
      pageDelayMs,
      fetchImpl,
      sleep,
    });
    for (const item of items) {
      const id = readString(item["Id"]);
      if (id && !seriesMap.has(id)) {
        seriesMap.set(id, item);
      }
    }
  }

  const series: MediaServerSeriesInventory[] = [];
  let episodeCount = 0;

  for (const [seriesId, item] of seriesMap.entries()) {
    const tmdbId = extractTmdbIdFromProviderIds(item["ProviderIds"]);
    if (!tmdbId) continue;
    const epQuery = new URLSearchParams({
      ParentId: seriesId,
      Recursive: "true",
      IncludeItemTypes: "Episode",
      IsVirtualItem: "false",
      Fields: "ParentIndexNumber,IndexNumber,LocationType,IsMissing,ProviderIds,MediaSources,Path",
    });
    const rawEpisodes = await fetchPagedItems({
      kind: input.kind,
      baseUrl,
      apiKey: input.apiKey,
      query: epQuery,
      pageSize,
      pageDelayMs,
      fetchImpl,
      sleep,
    });

    const episodes: MediaServerEpisodeEntry[] = [];
    for (const rawEp of rawEpisodes) {
      // 硬过滤 Virtual 占位或服务端标记 IsMissing 的伪集数
      const locationType = readString(rawEp["LocationType"]).toLowerCase();
      if (locationType === "virtual" || rawEp["IsMissing"] === true) {
        continue;
      }
      const seasonNumber = readOptionalInt(rawEp["ParentIndexNumber"]);
      const episodeNumber = readOptionalInt(rawEp["IndexNumber"]);
      if (seasonNumber === null || seasonNumber < 0 || episodeNumber === null || episodeNumber <= 0) {
        continue;
      }
      episodes.push({
        itemId: readString(rawEp["Id"]),
        seasonNumber,
        episodeNumber,
        path: readString(rawEp["Path"]) || null,
        quality: extractQualityFromMediaItem(rawEp),
      });
    }
    episodeCount += episodes.length;
    series.push({
      serverKind: input.kind,
      itemId: seriesId,
      title: readString(item["Name"]) || `TMDB ${tmdbId}`,
      year: readOptionalInt(item["ProductionYear"]),
      tmdbId,
      path: readString(item["Path"]) || null,
      episodes,
    });
  }

  const movies: MediaServerMovieInventory[] = [];
  if (input.includeMovies !== false) {
    const movieMap = new Map<string, Record<string, unknown>>();
    for (const parentId of scopes) {
      const query = new URLSearchParams({
        Recursive: "true",
        IncludeItemTypes: "Movie",
        IsVirtualItem: "false",
        Fields: "ProviderIds,ProductionYear,MediaSources,Path",
      });
      if (parentId) query.set("ParentId", parentId);
      const items = await fetchPagedItems({
        kind: input.kind,
        baseUrl,
        apiKey: input.apiKey,
        query,
        pageSize,
        pageDelayMs,
        fetchImpl,
        sleep,
      });
      for (const item of items) {
        const locationType = readString(item["LocationType"]).toLowerCase();
        if (locationType === "virtual" || item["IsMissing"] === true) continue;
        const id = readString(item["Id"]);
        if (id && !movieMap.has(id)) {
          movieMap.set(id, item);
        }
      }
    }
    for (const [movieId, item] of movieMap.entries()) {
      const tmdbId = extractTmdbIdFromProviderIds(item["ProviderIds"]);
      if (!tmdbId) continue;
      movies.push({
        serverKind: input.kind,
        itemId: movieId,
        title: readString(item["Name"]) || `TMDB ${tmdbId}`,
        year: readOptionalInt(item["ProductionYear"]),
        tmdbId,
        path: readString(item["Path"]) || null,
        quality: extractQualityFromMediaItem(item),
      });
    }
  }

  return {
    serverKind: input.kind,
    scannedAt: now().toISOString(),
    seriesCount: series.length,
    episodeCount,
    movieCount: movies.length,
    series,
    movies,
  };
}
