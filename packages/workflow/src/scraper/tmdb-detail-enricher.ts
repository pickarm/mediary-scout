/**
 * TMDB 深度详情与图片补齐客户端。
 * 复用仓库既有 `TMDB_DIRECT_BASE_URL` / `TmdbAccess` 代理链与 5 分钟死路熔断模式，
 * 吸收 MoviePilot 补图机制（按语言优先级 + 评分投票降序补齐主海报、无字背景与透明标题）。
 */
import {
  TMDB_DIRECT_BASE_URL,
  TmdbHttpError,
  TmdbNotFoundError,
  type TmdbAccess,
} from "../tmdb-provider.js";
import type {
  ScraperActor,
  ScraperCollection,
  ScraperCrewMember,
  TmdbEnrichedEpisode,
  TmdbEnrichedMedia,
  TmdbEnrichedSeason,
  TmdbImageItem,
  TmdbSeasonSummary,
} from "./types.js";

export const DEFAULT_TMDB_PROXY_URL = "https://tmdb-proxy.mediaryscout.app";
export const DEFAULT_TMDB_IMAGE_BASE_URL = "https://image.tmdb.org/t/p";

const TMDB_V3_API_KEY_RE = /^[a-f0-9]{32}$/i;
const TMDB_DIRECT_TIMEOUT_MS = 4500;
const TMDB_PROXY_TIMEOUT_MS = 9000;
const TMDB_DEAD_ACCESS_TTL_MS = 5 * 60 * 1000;
const MAX_ACTORS = 25;
const MAX_GUEST_STARS = 12;
const MAX_EXTRA_BACKDROPS = 10;
const CERT_COUNTRY_PRIORITY = ["US", "CN", "HK", "TW", "GB"] as const;
const WRITER_JOBS = new Set([
  "Writer",
  "Screenplay",
  "Story",
  "Novel",
  "Teleplay",
  "Characters",
]);

const sharedDeadAccesses = new Map<string, number>();

export function resetTmdbEnricherDeadAccessesForTests(): void {
  sharedDeadAccesses.clear();
}

export interface TmdbDetailEnricherOptions {
  accesses?: readonly TmdbAccess[];
  readToken?: string;
  baseURL?: string;
  language?: string;
  imageBaseUrl?: string;
  imageSize?: string;
  profileSize?: string;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export type TmdbImageSelectionKind = "poster" | "backdrop" | "logo" | "thumb";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asNullableString(value: unknown): string | null {
  const s = asString(value);
  return s ? s : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asPositiveInt(value: unknown): number | null {
  const n = asNumber(value);
  return n !== null && n > 0 ? Math.trunc(n) : null;
}

function asNonNegativeInt(value: unknown): number | null {
  const n = asNumber(value);
  return n !== null && n >= 0 ? Math.trunc(n) : null;
}

function parseYear(dateStr: string | null): number | null {
  if (!dateStr) return null;
  const match = /^(\d{4})/.exec(dateStr);
  return match ? Number(match[1]) : null;
}

function sanitizeErrorText(text: string): string {
  return text.replace(/(?:api_key|apikey|client_key|token)=[^&\s]+/gi, (m) => `${m.split("=")[0]}=***`);
}

function normalizeImageBaseUrl(baseUrl: string | undefined, env: NodeJS.ProcessEnv): string {
  const raw = (baseUrl ?? env.TMDB_IMAGE_BASE_URL ?? DEFAULT_TMDB_IMAGE_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  if (!raw) return DEFAULT_TMDB_IMAGE_BASE_URL;
  return raw.endsWith("/t/p") ? raw : `${raw}/t/p`;
}

export function buildTmdbImageUrl(
  filePath: string | null | undefined,
  options?: { baseUrl?: string; size?: string; env?: NodeJS.ProcessEnv },
): string | null {
  if (!filePath || typeof filePath !== "string") return null;
  const trimmed = filePath.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const normalizedPath = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const size = options?.size ?? "original";
  const base = normalizeImageBaseUrl(options?.baseUrl, options?.env ?? process.env);
  return `${base}/${size}${normalizedPath}`;
}

/**
 * 按项目现有环境变量惯例构建 TMDB 访问链：显式 accesses -> readToken -> TMDB_READ_TOKEN -> 代理 Worker。
 */
export function resolveTmdbEnricherAccesses(options: {
  accesses?: readonly TmdbAccess[];
  readToken?: string;
  baseURL?: string;
  env?: NodeJS.ProcessEnv;
}): TmdbAccess[] {
  const normalize = (access: TmdbAccess): TmdbAccess => {
    const baseURL = access.baseURL.trim().replace(/\/+$/, "");
    return access.readToken !== undefined && access.readToken.trim() !== ""
      ? { baseURL, readToken: access.readToken.trim() }
      : { baseURL };
  };

  if (options.accesses && options.accesses.length > 0) {
    return options.accesses.map(normalize);
  }
  const accesses: TmdbAccess[] = [];
  if (options.readToken?.trim()) {
    accesses.push(
      normalize({
        baseURL: options.baseURL ?? TMDB_DIRECT_BASE_URL,
        readToken: options.readToken,
      }),
    );
  } else if (options.baseURL?.trim()) {
    accesses.push(normalize({ baseURL: options.baseURL }));
  }

  const env = options.env ?? process.env;
  const envToken = env.TMDB_READ_TOKEN?.trim() || env.TMDB_API_KEY?.trim();
  if (envToken && !accesses.some((a) => a.readToken === envToken)) {
    accesses.push(normalize({ baseURL: TMDB_DIRECT_BASE_URL, readToken: envToken }));
  }

  const proxyBase = env.TMDB_PROXY_BASE_URL?.trim() || DEFAULT_TMDB_PROXY_URL;
  if (proxyBase && !accesses.some((a) => a.baseURL === proxyBase.replace(/\/+$/, ""))) {
    accesses.push(normalize({ baseURL: proxyBase }));
  }

  return accesses;
}

function languageRank(iso6391: string | null, kind: TmdbImageSelectionKind): number {
  const lang = iso6391 ? iso6391.trim().toLowerCase() : "";
  if (kind === "backdrop") {
    // 主背景图：无字（null/空）最优先 -> zh -> zh-CN -> en -> 其他
    if (!lang || lang === "xx") return 0;
    if (lang === "zh") return 1;
    if (lang === "zh-cn" || lang === "cn") return 2;
    if (lang === "en") return 3;
    return 4;
  }
  // 主海报、透明标题与横版缩略图：zh -> zh-CN -> en -> null -> 其他
  if (lang === "zh") return 0;
  if (lang === "zh-cn" || lang === "cn") return 1;
  if (lang === "en") return 2;
  if (!lang || lang === "xx") return 3;
  return 4;
}

/**
 * MoviePilot 补图排序算法：按目标图种的语言优先级，再按评分、投票数、像素面积降序择优。
 */
export function sortTmdbImagesForKind(
  images: readonly TmdbImageItem[],
  kind: TmdbImageSelectionKind,
): TmdbImageItem[] {
  return [...images].sort((a, b) => {
    const langDiff = languageRank(a.iso6391, kind) - languageRank(b.iso6391, kind);
    if (langDiff !== 0) return langDiff;
    if (b.voteAverage !== a.voteAverage) return b.voteAverage - a.voteAverage;
    if (b.voteCount !== a.voteCount) return b.voteCount - a.voteCount;
    return b.width * b.height - a.width * a.height;
  });
}

export function selectBestTmdbImage(
  images: readonly TmdbImageItem[],
  kind: TmdbImageSelectionKind,
): TmdbImageItem | null {
  return sortTmdbImagesForKind(images, kind)[0] ?? null;
}

function parseImageItems(rawList: unknown): TmdbImageItem[] {
  if (!Array.isArray(rawList)) return [];
  const items: TmdbImageItem[] = [];
  for (const entry of rawList) {
    if (!isRecord(entry)) continue;
    const filePath = asString(entry["file_path"]);
    if (!filePath) continue;
    items.push({
      filePath,
      iso6391: asNullableString(entry["iso_639_1"]),
      voteAverage: asNumber(entry["vote_average"]) ?? 0,
      voteCount: asNonNegativeInt(entry["vote_count"]) ?? 0,
      width: asNonNegativeInt(entry["width"]) ?? 0,
      height: asNonNegativeInt(entry["height"]) ?? 0,
      aspectRatio: asNumber(entry["aspect_ratio"]) ?? 0,
    });
  }
  return items;
}

function parseMovieMpaa(releaseDates: unknown): string | null {
  if (!isRecord(releaseDates) || !Array.isArray(releaseDates["results"])) return null;
  const byCountry = new Map<string, string>();
  for (const entry of releaseDates["results"]) {
    if (!isRecord(entry)) continue;
    const country = asString(entry["iso_3166_1"]).toUpperCase();
    const list = entry["release_dates"];
    if (!country || !Array.isArray(list)) continue;
    let theatricalCert: string | null = null;
    let fallbackCert: string | null = null;
    for (const item of list) {
      if (!isRecord(item)) continue;
      const cert = asString(item["certification"]);
      if (!cert) continue;
      if (item["type"] === 3 && !theatricalCert) {
        theatricalCert = cert;
      }
      if (!fallbackCert) {
        fallbackCert = cert;
      }
    }
    const chosen = theatricalCert ?? fallbackCert;
    if (chosen) {
      byCountry.set(country, chosen);
    }
  }
  for (const country of CERT_COUNTRY_PRIORITY) {
    const hit = byCountry.get(country);
    if (hit) return hit;
  }
  for (const value of byCountry.values()) {
    if (value) return value;
  }
  return null;
}

function parseTvMpaa(contentRatings: unknown): string | null {
  if (!isRecord(contentRatings) || !Array.isArray(contentRatings["results"])) return null;
  const byCountry = new Map<string, string>();
  for (const entry of contentRatings["results"]) {
    if (!isRecord(entry)) continue;
    const country = asString(entry["iso_3166_1"]).toUpperCase();
    const rating = asString(entry["rating"]);
    if (country && rating) {
      byCountry.set(country, rating);
    }
  }
  for (const country of CERT_COUNTRY_PRIORITY) {
    const hit = byCountry.get(country);
    if (hit) return hit;
  }
  for (const value of byCountry.values()) {
    if (value) return value;
  }
  return null;
}

function parseActors(
  rawList: unknown,
  limit: number,
  imageOptions: { baseUrl: string; profileSize: string; env: NodeJS.ProcessEnv },
): ScraperActor[] {
  if (!Array.isArray(rawList)) return [];
  const parsed: ScraperActor[] = [];
  const seen = new Set<string>();
  const sorted = rawList
    .filter(isRecord)
    .map((entry, idx) => ({ entry, order: asNonNegativeInt(entry["order"]) ?? idx }))
    .sort((a, b) => a.order - b.order);

  for (const { entry, order } of sorted) {
    const name = asString(entry["name"]);
    if (!name) continue;
    const id = asPositiveInt(entry["id"]);
    const dedupeKey = id !== null ? `id:${id}` : `name:${name.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const profilePath = asNullableString(entry["profile_path"]);
    parsed.push({
      id,
      name,
      role: asString(entry["character"]),
      order,
      profilePath,
      thumbUrl: buildTmdbImageUrl(profilePath, {
        baseUrl: imageOptions.baseUrl,
        size: imageOptions.profileSize,
        env: imageOptions.env,
      }),
      profileUrl: id !== null ? `https://www.themoviedb.org/person/${id}` : null,
    });
    if (parsed.length >= limit) break;
  }
  return parsed;
}

function parseCrewByRole(
  crewRaw: unknown,
  createdByRaw?: unknown,
): { directors: ScraperCrewMember[]; writers: ScraperCrewMember[] } {
  const directors: ScraperCrewMember[] = [];
  const writers: ScraperCrewMember[] = [];
  const seenDirectors = new Set<string>();
  const seenWriters = new Set<string>();

  const pushUnique = (
    list: ScraperCrewMember[],
    seen: Set<string>,
    id: number | null,
    name: string,
    job: string,
  ): void => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const key = id !== null ? `id:${id}` : `name:${trimmed.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ id, name: trimmed, job });
  };

  if (Array.isArray(crewRaw)) {
    for (const entry of crewRaw) {
      if (!isRecord(entry)) continue;
      const name = asString(entry["name"]);
      if (!name) continue;
      const id = asPositiveInt(entry["id"]);
      const job = asString(entry["job"]);
      const department = asString(entry["department"]);
      if (job === "Director") {
        pushUnique(directors, seenDirectors, id, name, "Director");
      } else if (WRITER_JOBS.has(job) || department === "Writing") {
        pushUnique(writers, seenWriters, id, name, job || "Writer");
      }
    }
  }

  // 剧集主创（created_by）仅在编剧列表为空时作为编剧兜底，绝不混入导演列表造成张冠李戴
  if (writers.length === 0 && Array.isArray(createdByRaw)) {
    for (const entry of createdByRaw) {
      if (!isRecord(entry)) continue;
      pushUnique(writers, seenWriters, asPositiveInt(entry["id"]), asString(entry["name"]), "Creator");
    }
  }

  return { directors, writers };
}

function parseNamedList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let name = "";
    if (typeof item === "string") {
      name = item.trim();
    } else if (isRecord(item)) {
      name = asString(item["name"]) || asString(item["iso_3166_1"]);
    }
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

function parseCollection(raw: unknown): ScraperCollection | null {
  if (!isRecord(raw)) return null;
  const name = asString(raw["name"]);
  if (!name) return null;
  return {
    id: asPositiveInt(raw["id"]),
    name,
    overview: asNullableString(raw["overview"]),
  };
}

function parseRuntime(record: Record<string, unknown>, mediaType: "movie" | "tv"): number | null {
  const direct = asPositiveInt(record["runtime"]);
  if (direct !== null) return direct;
  if (mediaType === "tv") {
    if (Array.isArray(record["episode_run_time"])) {
      for (const item of record["episode_run_time"]) {
        const val = asPositiveInt(item);
        if (val !== null) return val;
      }
    }
    if (isRecord(record["last_episode_to_air"])) {
      const epRuntime = asPositiveInt(record["last_episode_to_air"]["runtime"]);
      if (epRuntime !== null) return epRuntime;
    }
  }
  return null;
}

function parseExternalIds(record: Record<string, unknown>): { imdbId: string | null; tvdbId: number | null } {
  const ext = isRecord(record["external_ids"]) ? record["external_ids"] : null;
  const rawImdb = asNullableString(ext?.["imdb_id"]) ?? asNullableString(record["imdb_id"]);
  const imdbId = rawImdb && /^tt\d+$/i.test(rawImdb) ? rawImdb.toLowerCase() : null;
  const tvdbId = asPositiveInt(ext?.["tvdb_id"]);
  return { imdbId, tvdbId };
}

export class TmdbDetailEnricher {
  private readonly accesses: TmdbAccess[];
  private readonly language: string;
  private readonly imageBaseUrl: string;
  private readonly imageSize: string;
  private readonly profileSize: string;
  private readonly fetchImpl: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly deadAccesses: Map<string, number>;

  constructor(options: TmdbDetailEnricherOptions = {}) {
    this.env = options.env ?? process.env;
    this.accesses = resolveTmdbEnricherAccesses({
      ...(options.accesses ? { accesses: options.accesses } : {}),
      ...(options.readToken !== undefined ? { readToken: options.readToken } : {}),
      ...(options.baseURL !== undefined ? { baseURL: options.baseURL } : {}),
      env: this.env,
    });
    this.language = options.language ?? "zh-CN";
    this.imageBaseUrl = normalizeImageBaseUrl(options.imageBaseUrl, this.env);
    this.imageSize = options.imageSize ?? "original";
    this.profileSize = options.profileSize ?? "w185";
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.deadAccesses = options.fetchImpl ? new Map<string, number>() : sharedDeadAccesses;
  }

  private async getJson(path: string, query: Record<string, string>): Promise<Record<string, unknown>> {
    if (this.accesses.length === 0) {
      throw new Error("未配置可用的 TMDB 访问通道");
    }

    const accessKey = (a: TmdbAccess) =>
      `${a.baseURL}\n${a.readToken === undefined ? "\u0000" : a.readToken}`;
    const now = Date.now();
    const live = this.accesses.filter((a) => {
      const expiresAt = this.deadAccesses.get(accessKey(a));
      if (expiresAt === undefined) return true;
      if (expiresAt <= now) {
        this.deadAccesses.delete(accessKey(a));
        return true;
      }
      return false;
    });
    const candidates = live.length > 0 ? live : this.accesses;

    let lastError: unknown = new Error("TMDB 请求失败");
    let sawNotFound = false;

    for (const access of candidates) {
      const params = new URLSearchParams(query);
      const headers: Record<string, string> = {
        Accept: "application/json",
        "Content-Type": "application/json;charset=utf-8",
      };
      if (access.readToken !== undefined) {
        if (TMDB_V3_API_KEY_RE.test(access.readToken)) {
          params.set("api_key", access.readToken);
        } else {
          headers["Authorization"] = `Bearer ${access.readToken}`;
        }
      }
      const url = `${access.baseURL}/${path}?${params.toString()}`;
      const timeoutMs = access.baseURL.includes("api.themoviedb.org")
        ? TMDB_DIRECT_TIMEOUT_MS
        : TMDB_PROXY_TIMEOUT_MS;

      try {
        const response = await this.fetchImpl(url, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status === 404) {
          // 404 表示该通道存活且上游明确确认资源不存在
          this.deadAccesses.delete(accessKey(access));
          sawNotFound = true;
          lastError = new TmdbNotFoundError(`TMDB 资源不存在: ${path}`);
          continue;
        }
        if (!response.ok) {
          this.deadAccesses.set(accessKey(access), Date.now() + TMDB_DEAD_ACCESS_TTL_MS);
          lastError = new TmdbHttpError(`TMDB HTTP ${response.status}: ${path}`, response.status);
          continue;
        }
        const json: unknown = await response.json();
        if (!isRecord(json)) {
          lastError = new Error(`TMDB 返回非对象 JSON: ${path}`);
          continue;
        }
        this.deadAccesses.delete(accessKey(access));
        return json;
      } catch (error) {
        this.deadAccesses.set(accessKey(access), Date.now() + TMDB_DEAD_ACCESS_TTL_MS);
        lastError = error;
      }
    }

    if (sawNotFound) {
      throw new TmdbNotFoundError(`TMDB 资源不存在: ${path}`);
    }
    throw new Error(`TMDB 请求全部通道失败（${path}）：${sanitizeErrorText(String(lastError))}`);
  }

  private toImageUrl(filePath: string | null, size = this.imageSize): string | null {
    return buildTmdbImageUrl(filePath, {
      baseUrl: this.imageBaseUrl,
      size,
      env: this.env,
    });
  }

  /** MoviePilot 补图机制公共提取：主详情缺图时从 images 中按语言+评分投票降序补齐。 */
  private extractArtwork(raw: Record<string, unknown>): {
    posterPath: string | null;
    posterUrl: string | null;
    backdropPath: string | null;
    backdropUrl: string | null;
    clearlogoPath: string | null;
    clearlogoUrl: string | null;
    thumbUrl: string | null;
    extraBackdropUrls: string[];
  } {
    const imagesObj = isRecord(raw["images"]) ? raw["images"] : null;
    const posters = parseImageItems(imagesObj?.["posters"]);
    const backdrops = parseImageItems(imagesObj?.["backdrops"]);
    const logos = parseImageItems(imagesObj?.["logos"]);

    const posterPath =
      asNullableString(raw["poster_path"]) ?? selectBestTmdbImage(posters, "poster")?.filePath ?? null;
    const backdropPath =
      asNullableString(raw["backdrop_path"]) ?? selectBestTmdbImage(backdrops, "backdrop")?.filePath ?? null;
    const clearlogoPath = selectBestTmdbImage(logos, "logo")?.filePath ?? null;
    const thumbPath = selectBestTmdbImage(backdrops, "thumb")?.filePath ?? backdropPath;

    const extraBackdropUrls = sortTmdbImagesForKind(backdrops, "backdrop")
      .filter((item) => item.filePath !== backdropPath)
      .slice(0, MAX_EXTRA_BACKDROPS)
      .map((item) => this.toImageUrl(item.filePath))
      .filter((url): url is string => url !== null);

    return {
      posterPath,
      posterUrl: this.toImageUrl(posterPath),
      backdropPath,
      backdropUrl: this.toImageUrl(backdropPath),
      clearlogoPath,
      clearlogoUrl: this.toImageUrl(clearlogoPath),
      thumbUrl: this.toImageUrl(thumbPath),
      extraBackdropUrls,
    };
  }

  async fetchMovieDetail(tmdbId: number): Promise<TmdbEnrichedMedia> {
    const raw = await this.getJson(`movie/${tmdbId}`, {
      language: this.language,
      append_to_response: "credits,external_ids,images,release_dates",
      include_image_language: "zh,zh-CN,en,null",
    });

    const artwork = this.extractArtwork(raw);
    const credits = isRecord(raw["credits"]) ? raw["credits"] : null;
    const { directors, writers } = parseCrewByRole(credits?.["crew"]);
    const actors = parseActors(credits?.["cast"], MAX_ACTORS, {
      baseUrl: this.imageBaseUrl,
      profileSize: this.profileSize,
      env: this.env,
    });

    const genresRaw = Array.isArray(raw["genres"]) ? raw["genres"].filter(isRecord) : [];
    const genreIds = genresRaw
      .map((g) => asPositiveInt(g["id"]))
      .filter((id): id is number => id !== null);
    const genres = parseNamedList(genresRaw);
    const studios = parseNamedList(raw["production_companies"]);
    const countries = parseNamedList(raw["production_countries"]);
    const parsedOriginCountries = parseNamedList(raw["origin_country"]).map((c) => c.toUpperCase());
    const originCountries =
      parsedOriginCountries.length > 0
        ? parsedOriginCountries
        : Array.isArray(raw["production_countries"])
          ? raw["production_countries"]
              .filter(isRecord)
              .map((c) => asString(c["iso_3166_1"]).toUpperCase())
              .filter(Boolean)
          : [];

    const premiered = asNullableString(raw["release_date"]);
    const { imdbId, tvdbId } = parseExternalIds(raw);
    const voteAverageRaw = asNumber(raw["vote_average"]);
    const voteCount = asNonNegativeInt(raw["vote_count"]);
    const voteAverage =
      voteAverageRaw !== null && voteAverageRaw > 0 && (voteCount === null || voteCount > 0)
        ? voteAverageRaw
        : null;

    const title = asString(raw["title"]) || asString(raw["original_title"]);
    const originalTitle = asString(raw["original_title"]) || title;

    return {
      mediaType: "movie",
      tmdbId: asPositiveInt(raw["id"]) ?? tmdbId,
      title,
      originalTitle,
      year: parseYear(premiered),
      premiered,
      lastAirDate: null,
      status: asNullableString(raw["status"]),
      tagline: asNullableString(raw["tagline"]),
      overview: asString(raw["overview"]),
      runtimeMinutes: parseRuntime(raw, "movie"),
      mpaa: parseMovieMpaa(raw["release_dates"]),
      voteAverage,
      voteCount,
      genreIds,
      genres,
      studios,
      countries,
      originCountries,
      collection: parseCollection(raw["belongs_to_collection"]),
      imdbId,
      tvdbId,
      ...artwork,
      actors,
      directors,
      writers,
      seasons: [],
    };
  }

  async fetchTvDetail(tmdbId: number): Promise<TmdbEnrichedMedia> {
    const raw = await this.getJson(`tv/${tmdbId}`, {
      language: this.language,
      append_to_response: "credits,external_ids,images,content_ratings",
      include_image_language: "zh,zh-CN,en,null",
    });

    const artwork = this.extractArtwork(raw);
    const credits = isRecord(raw["credits"]) ? raw["credits"] : null;
    const { directors, writers } = parseCrewByRole(credits?.["crew"], raw["created_by"]);
    const actors = parseActors(credits?.["cast"], MAX_ACTORS, {
      baseUrl: this.imageBaseUrl,
      profileSize: this.profileSize,
      env: this.env,
    });

    const genresRaw = Array.isArray(raw["genres"]) ? raw["genres"].filter(isRecord) : [];
    const genreIds = genresRaw
      .map((g) => asPositiveInt(g["id"]))
      .filter((id): id is number => id !== null);
    const genres = parseNamedList(genresRaw);

    const networks = parseNamedList(raw["networks"]);
    const companies = parseNamedList(raw["production_companies"]);
    const studios = [...new Set([...networks, ...companies])];

    const originCountries = parseNamedList(raw["origin_country"]).map((c) => c.toUpperCase());
    const prodCountries = parseNamedList(raw["production_countries"]);
    const countries = prodCountries.length > 0 ? prodCountries : originCountries;

    const premiered = asNullableString(raw["first_air_date"]);
    const lastAirDate = asNullableString(raw["last_air_date"]);
    const { imdbId, tvdbId } = parseExternalIds(raw);
    const voteAverageRaw = asNumber(raw["vote_average"]);
    const voteCount = asNonNegativeInt(raw["vote_count"]);
    const voteAverage =
      voteAverageRaw !== null && voteAverageRaw > 0 && (voteCount === null || voteCount > 0)
        ? voteAverageRaw
        : null;

    const seasons: TmdbSeasonSummary[] = [];
    if (Array.isArray(raw["seasons"])) {
      for (const entry of raw["seasons"]) {
        if (!isRecord(entry)) continue;
        const seasonNumber = asNonNegativeInt(entry["season_number"]);
        if (seasonNumber === null) continue;
        const sPosterPath = asNullableString(entry["poster_path"]);
        seasons.push({
          id: asPositiveInt(entry["id"]),
          seasonNumber,
          name: asString(entry["name"]) || (seasonNumber === 0 ? "特别篇" : `第 ${seasonNumber} 季`),
          overview: asString(entry["overview"]),
          airDate: asNullableString(entry["air_date"]),
          episodeCount: asNonNegativeInt(entry["episode_count"]) ?? 0,
          posterPath: sPosterPath,
          posterUrl: this.toImageUrl(sPosterPath),
        });
      }
      seasons.sort((a, b) => a.seasonNumber - b.seasonNumber);
    }

    const title = asString(raw["name"]) || asString(raw["original_name"]);
    const originalTitle = asString(raw["original_name"]) || title;

    return {
      mediaType: "tv",
      tmdbId: asPositiveInt(raw["id"]) ?? tmdbId,
      title,
      originalTitle,
      year: parseYear(premiered),
      premiered,
      lastAirDate,
      status: asNullableString(raw["status"]),
      tagline: asNullableString(raw["tagline"]),
      overview: asString(raw["overview"]),
      runtimeMinutes: parseRuntime(raw, "tv"),
      mpaa: parseTvMpaa(raw["content_ratings"]),
      voteAverage,
      voteCount,
      genreIds,
      genres,
      studios,
      countries,
      originCountries,
      collection: null,
      imdbId,
      tvdbId,
      ...artwork,
      actors,
      directors,
      writers,
      seasons,
    };
  }

  async fetchSeasonDetail(tmdbId: number, seasonNumber: number): Promise<TmdbEnrichedSeason> {
    const raw = await this.getJson(`tv/${tmdbId}/season/${seasonNumber}`, {
      language: this.language,
    });

    const sPosterPath = asNullableString(raw["poster_path"]);
    const episodes: TmdbEnrichedEpisode[] = [];
    if (Array.isArray(raw["episodes"])) {
      for (const entry of raw["episodes"]) {
        if (!isRecord(entry)) continue;
        const epNum = asNonNegativeInt(entry["episode_number"]);
        if (epNum === null) continue;
        const stillPath = asNullableString(entry["still_path"]);
        const { directors, writers } = parseCrewByRole(entry["crew"]);
        const guestStars = parseActors(entry["guest_stars"], MAX_GUEST_STARS, {
          baseUrl: this.imageBaseUrl,
          profileSize: this.profileSize,
          env: this.env,
        });
        const epVote = asNumber(entry["vote_average"]);
        const epVotes = asNonNegativeInt(entry["vote_count"]);
        episodes.push({
          episodeTmdbId: asPositiveInt(entry["id"]),
          seasonNumber: asNonNegativeInt(entry["season_number"]) ?? seasonNumber,
          episodeNumber: epNum,
          name: asString(entry["name"]) || `第 ${epNum} 集`,
          overview: asString(entry["overview"]),
          airDate: asNullableString(entry["air_date"]),
          runtimeMinutes: asPositiveInt(entry["runtime"]),
          voteAverage: epVote !== null && epVote > 0 && (epVotes === null || epVotes > 0) ? epVote : null,
          voteCount: epVotes,
          stillPath,
          stillUrl: this.toImageUrl(stillPath),
          directors,
          writers,
          guestStars,
        });
      }
      episodes.sort((a, b) => a.episodeNumber - b.episodeNumber);
    }

    const resolvedSeasonNum = asNonNegativeInt(raw["season_number"]) ?? seasonNumber;
    return {
      id: asPositiveInt(raw["id"]),
      seasonNumber: resolvedSeasonNum,
      name: asString(raw["name"]) || (resolvedSeasonNum === 0 ? "特别篇" : `第 ${resolvedSeasonNum} 季`),
      overview: asString(raw["overview"]),
      airDate: asNullableString(raw["air_date"]),
      posterPath: sPosterPath,
      posterUrl: this.toImageUrl(sPosterPath),
      episodes,
    };
  }
}

export function createTmdbDetailEnricher(options: TmdbDetailEnricherOptions = {}): TmdbDetailEnricher {
  return new TmdbDetailEnricher(options);
}
