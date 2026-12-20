/**
 * TMM 级多源元数据聚合引擎。
 * 并发整合：TMDB 深度详情 + 豆瓣 Frodo 详情 + IMDb 免 Key GraphQL + Bangumi 番组计划 + OMDb + Fanart.tv。
 * 规则精华：
 * 1. 中文简介优中选优：TMDB 简介为空、无中文或不足 30 字时自动启用豆瓣高质量中文简介；
 * 2. 融合豆瓣高价值标签（去重上限 12 个）；
 * 3. 动漫自动聚合 Bangumi 评分与编号；
 * 4. 多源评分按 ratingPriority 确定主评分（default="true"）并同步烂番茄红番茄评分（criticRating）；
 * 5. 资产择优：主海报/无字背景以 TMDB 为基、Fanart 兜底；clearlogo 与 thumb 优先 Fanart 高清图、TMDB 兜底；
 * 6. 任何辅助源失败均脱敏记录 warnings 静默降级，绝不阻断主流程且绝不泄露密钥。
 */
import { searchBangumiSubjects, type BangumiSearchItem } from "../bangumi-provider.js";
import { fetchImdbRatingsByIds, type ImdbRatedTitle } from "../imdb-provider.js";
import { normalizeMediaMatchTitle } from "../search-query-parser.js";
import { fetchDoubanDetail, type DoubanDetailLookupInput } from "./douban-detail-client.js";
import {
  buildOutlineFromPlot,
  FINISHED_STATUS_RE,
  ISO_DATE_RE,
} from "./emby-nfo-builder.js";
import { fetchFanartImages, type FanartLookupInput } from "./fanart-client.js";
import { fetchOmdbRatings, type FetchOmdbRatingsInput } from "./omdb-client.js";
import { createTmdbDetailEnricher, type TmdbDetailEnricherOptions } from "./tmdb-detail-enricher.js";
import {
  DEFAULT_RATING_PRIORITY,
  type AggregatedMediaMetadata,
  type DoubanDetailResult,
  type FanartImagesResult,
  type OmdbRatingsResult,
  type ScrapedSeasonMetadata,
  type ScraperEngineConfig,
  type ScraperMediaType,
  type ScraperRatingEntry,
  type ScraperRatingSource,
  type TmdbEnrichedMedia,
  type TmdbEnrichedSeason,
} from "./types.js";

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;
const MIN_GOOD_CHINESE_PLOT_LEN = 30;
const MAX_TAGS = 12;
const TMDB_ANIMATION_GENRE_ID = 16;
const SEASON_FETCH_CONCURRENCY = 4;

export interface MetadataAggregatorDeps {
  fetchTmdbMovieDetail?: (tmdbId: number) => Promise<TmdbEnrichedMedia>;
  fetchTmdbTvDetail?: (tmdbId: number) => Promise<TmdbEnrichedMedia>;
  fetchTmdbSeasonDetail?: (tmdbId: number, seasonNumber: number) => Promise<TmdbEnrichedSeason>;
  fetchDoubanDetail?: (input: DoubanDetailLookupInput) => Promise<DoubanDetailResult | null>;
  fetchImdbByIds?: (ids: readonly string[]) => Promise<ImdbRatedTitle[]>;
  searchBangumi?: (query: string) => Promise<BangumiSearchItem[]>;
  fetchOmdbRatings?: (input: FetchOmdbRatingsInput) => Promise<OmdbRatingsResult | null>;
  fetchFanartImages?: (input: FanartLookupInput) => Promise<FanartImagesResult | null>;
  tmdbOptions?: TmdbDetailEnricherOptions;
}

export interface AggregateMediaMetadataInput {
  mediaType: ScraperMediaType;
  tmdbId: number;
  /** 剧集场景需要加载单集详情的季号列表；若传空且 fetchAllSeasons 为 true 则拉取全部季。 */
  seasonNumbers?: readonly number[];
  fetchAllSeasons?: boolean;
  config?: ScraperEngineConfig;
  deps?: MetadataAggregatorDeps;
}

/** 脱敏可能包含查询密钥或令牌的错误文本，严禁将任何密钥明文写入 warnings。 */
export function sanitizeScraperWarning(text: string): string {
  return text
    .replace(/([?&](?:apikey|api_key|client_key|token|access_token)=)[^&\s]+/gi, "$1***")
    .replace(/\b((?:apikey|api_key|client_key|token|authorization)\s*[:=]\s*)(?:Bearer\s+)?[^\s,;]+/gi, "$1***");
}

function isGoodChinesePlot(text: string | null | undefined): boolean {
  if (!text) return false;
  const compact = text.replace(/\s+/g, "").trim();
  return CJK_CHAR_RE.test(compact) && compact.length >= MIN_GOOD_CHINESE_PLOT_LEN;
}

function hasChineseText(text: string | null | undefined): boolean {
  return Boolean(text && CJK_CHAR_RE.test(text));
}

/** 判定作品是否为动画/动漫，用于自动触发 Bangumi 番组计划评分聚合。 */
export function isAnimationWork(tmdb: Pick<TmdbEnrichedMedia, "genreIds" | "genres" | "originCountries">): boolean {
  if (tmdb.genreIds.includes(TMDB_ANIMATION_GENRE_ID)) {
    return true;
  }
  return tmdb.genres.some((g) => /动画|動畫|动漫|動漫|animation|anime/i.test(g));
}

function isYearCompatible(
  targetYear: number | null,
  candidateYear: number | null,
  mediaType: ScraperMediaType,
): boolean {
  if (!targetYear || !candidateYear) return true;
  if (mediaType === "movie") return Math.abs(targetYear - candidateYear) <= 1;
  return candidateYear >= targetYear - 1 && candidateYear <= targetYear + 15;
}

function matchBestBangumi(
  tmdb: TmdbEnrichedMedia,
  items: readonly BangumiSearchItem[],
): BangumiSearchItem | null {
  if (items.length === 0) return null;
  const targetKeys = new Set<string>();
  const k1 = normalizeMediaMatchTitle(tmdb.title);
  const k2 = normalizeMediaMatchTitle(tmdb.originalTitle);
  if (k1) targetKeys.add(k1);
  if (k2) targetKeys.add(k2);

  let best: BangumiSearchItem | null = null;
  let bestScore = -1;

  for (const item of items) {
    if (!isYearCompatible(tmdb.year, item.year, tmdb.mediaType)) continue;
    const ik1 = normalizeMediaMatchTitle(item.title);
    const ik2 = normalizeMediaMatchTitle(item.originalTitle);
    if (!targetKeys.has(ik1) && !targetKeys.has(ik2)) continue;

    let score = 0;
    if (tmdb.year && item.year === tmdb.year) score += 1000;
    if (item.rating !== null) score += 100;
    score += Math.log10((item.ratingCount ?? 0) + 1) * 10;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

function normalizePriorityList(raw?: readonly string[]): ScraperRatingSource[] {
  const validSources = new Set<ScraperRatingSource>([
    "themoviedb",
    "imdb",
    "douban",
    "bangumi",
    "rottentomatoes",
    "metacritic",
  ]);
  const result: ScraperRatingSource[] = [];
  const seen = new Set<ScraperRatingSource>();

  const pushIfValid = (item: string): void => {
    const normalized = item.trim().toLowerCase();
    const mapped = normalized === "tmdb" ? "themoviedb" : normalized;
    if (!validSources.has(mapped as ScraperRatingSource)) return;
    const source = mapped as ScraperRatingSource;
    if (seen.has(source)) return;
    seen.add(source);
    result.push(source);
  };

  if (raw && raw.length > 0) {
    for (const item of raw) pushIfValid(item);
  }
  for (const fallback of DEFAULT_RATING_PRIORITY) pushIfValid(fallback);
  return result;
}

function mergeTags(doubanTags: readonly string[], existingTags: readonly string[] = []): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...existingTags, ...doubanTags]) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

function resolvePlotSelection(
  tmdbOverview: string,
  doubanIntro: string | null,
): { plot: string; plotSource: "tmdb" | "douban" | "none" } {
  const tmdbClean = tmdbOverview.trim();
  const doubanClean = doubanIntro?.trim() ?? "";

  if (!isGoodChinesePlot(tmdbClean) && doubanClean && hasChineseText(doubanClean)) {
    return { plot: doubanClean, plotSource: "douban" };
  }
  if (tmdbClean) {
    return { plot: tmdbClean, plotSource: "tmdb" };
  }
  if (doubanClean) {
    return { plot: doubanClean, plotSource: "douban" };
  }
  return { plot: "", plotSource: "none" };
}

function dedupeUrls(urls: readonly (string | null | undefined)[], exclude?: string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  if (exclude) seen.add(exclude);
  for (const url of urls) {
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

function hasAnyFanartImage(fanart: FanartImagesResult | null): boolean {
  if (!fanart) return false;
  return Boolean(
    fanart.posterUrl ||
      fanart.fanartUrl ||
      fanart.clearlogoUrl ||
      fanart.thumbUrl ||
      fanart.bannerUrl ||
      fanart.discUrl ||
      fanart.extraFanartUrls.length > 0 ||
      Object.keys(fanart.seasonPosters).length > 0,
  );
}

async function fetchSeasonsBounded(
  seasonNumbers: readonly number[],
  fetcher: (seasonNumber: number) => Promise<TmdbEnrichedSeason>,
): Promise<Array<{ seasonNumber: number; outcome: PromiseSettledResult<TmdbEnrichedSeason> }>> {
  if (seasonNumbers.length === 0) return [];
  const limit = Math.min(SEASON_FETCH_CONCURRENCY, seasonNumbers.length);
  const results = new Array<{ seasonNumber: number; outcome: PromiseSettledResult<TmdbEnrichedSeason> }>(
    seasonNumbers.length,
  );
  let cursor = 0;

  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= seasonNumbers.length) return;
        const seasonNumber = seasonNumbers[index]!;
        try {
          const value = await fetcher(seasonNumber);
          results[index] = { seasonNumber, outcome: { status: "fulfilled", value } };
        } catch (reason) {
          results[index] = { seasonNumber, outcome: { status: "rejected", reason } };
        }
      }
    }),
  );

  return results;
}

export async function aggregateMediaMetadata(
  input: AggregateMediaMetadataInput,
): Promise<AggregatedMediaMetadata> {
  const config = input.config ?? {};
  const deps = input.deps ?? {};
  const warnings: string[] = [];
  const sourcesUsed = new Set<string>();

  if (config.enableTmdb === false) {
    throw new Error("TMDB 主元数据来源未启用，无法执行聚合刮削");
  }

  const needsDefaultTmdb =
    !deps.fetchTmdbMovieDetail || !deps.fetchTmdbTvDetail || !deps.fetchTmdbSeasonDetail;
  const defaultEnricher = needsDefaultTmdb ? createTmdbDetailEnricher(deps.tmdbOptions) : null;

  const fetchTmdbMovie =
    deps.fetchTmdbMovieDetail ?? ((id: number) => defaultEnricher!.fetchMovieDetail(id));
  const fetchTmdbTv =
    deps.fetchTmdbTvDetail ?? ((id: number) => defaultEnricher!.fetchTvDetail(id));
  const fetchTmdbSeason =
    deps.fetchTmdbSeasonDetail ??
    ((id: number, seasonNum: number) => defaultEnricher!.fetchSeasonDetail(id, seasonNum));

  // 第一阶段：获取 TMDB 深度详情
  const tmdb =
    input.mediaType === "movie"
      ? await fetchTmdbMovie(input.tmdbId)
      : await fetchTmdbTv(input.tmdbId);
  sourcesUsed.add("themoviedb");

  const enableDouban = config.enableDouban ?? true;
  const enableImdb = config.enableImdb ?? true;
  const enableBangumi = config.enableBangumi ?? true;
  const enableOmdb = config.enableOmdb ?? Boolean(config.omdbApiKey?.trim());
  const enableFanart = config.enableFanart ?? Boolean(config.fanartApiKey?.trim());
  const shouldQueryBangumi = enableBangumi && isAnimationWork(tmdb);

  const doubanFn = deps.fetchDoubanDetail ?? ((q) => fetchDoubanDetail(q));
  const imdbFn = deps.fetchImdbByIds ?? ((ids) => fetchImdbRatingsByIds({ ids }));
  const bangumiFn = deps.searchBangumi ?? ((query) => searchBangumiSubjects({ query, limit: 10 }));
  const omdbFn = deps.fetchOmdbRatings ?? ((q) => fetchOmdbRatings(q));
  const fanartFn = deps.fetchFanartImages ?? ((q) => fetchFanartImages(q));

  const targetSeasons: number[] = [];
  if (input.mediaType === "tv") {
    if (input.seasonNumbers && input.seasonNumbers.length > 0) {
      targetSeasons.push(
        ...[...new Set(input.seasonNumbers.filter((n) => Number.isInteger(n) && n >= 0))].sort(
          (a, b) => a - b,
        ),
      );
    } else if (input.fetchAllSeasons) {
      targetSeasons.push(...tmdb.seasons.map((s) => s.seasonNumber));
    }
  }

  // 第二阶段：全并发拉取各辅助数据源与有界并发拉取剧集季详情（单个失败脱敏降级，绝不阻断主流程）
  const [doubanOutcome, imdbOutcome, bangumiOutcome, omdbOutcome, fanartOutcome, seasonOutcomes] =
    await Promise.all([
      enableDouban
        ? Promise.resolve()
            .then(() =>
              doubanFn({
                mediaType: input.mediaType,
                title: tmdb.title,
                originalTitle: tmdb.originalTitle,
                year: tmdb.year,
                imdbId: tmdb.imdbId,
              }),
            )
            .catch((err): null => {
              warnings.push(sanitizeScraperWarning(`豆瓣补全失败已降级：${String(err)}`));
              return null;
            })
        : Promise.resolve(null),
      enableImdb && tmdb.imdbId
        ? Promise.resolve()
            .then(() => imdbFn([tmdb.imdbId!]))
            .catch((err): ImdbRatedTitle[] => {
              warnings.push(sanitizeScraperWarning(`IMDb 评分获取失败已降级：${String(err)}`));
              return [];
            })
        : Promise.resolve<ImdbRatedTitle[]>([]),
      shouldQueryBangumi
        ? Promise.resolve()
            .then(async () => {
              const primary = await bangumiFn(tmdb.title);
              const matched = matchBestBangumi(tmdb, primary);
              if (matched || !tmdb.originalTitle || tmdb.originalTitle === tmdb.title) {
                return matched;
              }
              const secondary = await bangumiFn(tmdb.originalTitle);
              return matchBestBangumi(tmdb, secondary);
            })
            .catch((err): null => {
              warnings.push(sanitizeScraperWarning(`Bangumi 评分获取失败已降级：${String(err)}`));
              return null;
            })
        : Promise.resolve(null),
      enableOmdb && config.omdbApiKey?.trim() && tmdb.imdbId
        ? Promise.resolve()
            .then(() =>
              omdbFn({
                imdbId: tmdb.imdbId!,
                apiKey: config.omdbApiKey!,
              }),
            )
            .catch((err): null => {
              warnings.push(sanitizeScraperWarning(`OMDb 评分获取失败已降级：${String(err)}`));
              return null;
            })
        : Promise.resolve(null),
      enableFanart && config.fanartApiKey?.trim()
        ? Promise.resolve()
            .then(() =>
              fanartFn({
                mediaType: input.mediaType,
                tmdbId: tmdb.tmdbId,
                tvdbId: tmdb.tvdbId,
                apiKey: config.fanartApiKey!,
              }),
            )
            .catch((err): null => {
              warnings.push(sanitizeScraperWarning(`Fanart.tv 拉图失败已降级：${String(err)}`));
              return null;
            })
        : Promise.resolve(null),
      fetchSeasonsBounded(targetSeasons, (seasonNumber) => fetchTmdbSeason(tmdb.tmdbId, seasonNumber)),
    ]);

  const douban = doubanOutcome;
  // 严格按 IMDb ID 精确匹配，绝不误用不匹配条目的评分
  const imdbHit =
    tmdb.imdbId
      ? imdbOutcome.find((item) => item.id.toLowerCase() === tmdb.imdbId!.toLowerCase()) ?? null
      : null;
  const bangumi = bangumiOutcome;
  const omdb = omdbOutcome;
  const fanart = fanartOutcome;

  if (douban) sourcesUsed.add("douban");
  if (bangumi) sourcesUsed.add("bangumi");
  if (omdb) sourcesUsed.add("omdb");
  if (hasAnyFanartImage(fanart)) sourcesUsed.add("fanart");

  const imdbId = tmdb.imdbId ?? douban?.imdbId ?? null;

  // 第三阶段：中文简介优中选优 & 标签融合（去重上限 12 个）
  const { plot, plotSource } = resolvePlotSelection(tmdb.overview, douban?.intro ?? null);
  const outline = buildOutlineFromPlot(plot);
  const tags = mergeTags(douban?.tags ?? []);

  // 第四阶段：聚合多源评分并按优先级选定 default
  const rawRatings: Array<Omit<ScraperRatingEntry, "isDefault">> = [];

  if (tmdb.voteAverage !== null && tmdb.voteAverage > 0) {
    rawRatings.push({
      source: "themoviedb",
      value: tmdb.voteAverage,
      max: 10,
      votes: tmdb.voteCount,
    });
  }

  if (douban?.rating !== null && douban?.rating !== undefined && douban.rating > 0) {
    rawRatings.push({
      source: "douban",
      value: douban.rating,
      max: 10,
      votes: douban.votes,
    });
  }

  const imdbScore = imdbHit?.rating ?? omdb?.imdbRating ?? null;
  const imdbVotes = imdbHit?.ratingCount ?? omdb?.imdbVotes ?? null;
  if (imdbScore !== null && imdbScore > 0) {
    sourcesUsed.add("imdb");
    rawRatings.push({
      source: "imdb",
      value: imdbScore,
      max: 10,
      votes: imdbVotes,
    });
  }

  if (bangumi?.rating !== null && bangumi?.rating !== undefined && bangumi.rating > 0) {
    rawRatings.push({
      source: "bangumi",
      value: bangumi.rating,
      max: 10,
      votes: bangumi.ratingCount,
    });
  }

  if (omdb?.rottenTomatoes !== null && omdb?.rottenTomatoes !== undefined) {
    rawRatings.push({
      source: "rottentomatoes",
      value: omdb.rottenTomatoes,
      max: 100,
      votes: null,
    });
  }

  if (omdb?.metacritic !== null && omdb?.metacritic !== undefined) {
    rawRatings.push({
      source: "metacritic",
      value: omdb.metacritic,
      max: 100,
      votes: null,
    });
  }

  const priority = normalizePriorityList(config.ratingPriority);
  const rankOf = (source: ScraperRatingSource): number => {
    const idx = priority.indexOf(source);
    return idx === -1 ? priority.length + 100 : idx;
  };
  const sortedRatings = [...rawRatings]
    .sort((a, b) => rankOf(a.source) - rankOf(b.source))
    .map((entry, idx): ScraperRatingEntry => ({
      ...entry,
      isDefault: idx === 0,
    }));

  // 第五阶段：合并实用 6 图及高级图种候选
  const posterUrl = tmdb.posterUrl ?? fanart?.posterUrl ?? null;
  const fanartUrl = tmdb.backdropUrl ?? fanart?.fanartUrl ?? null;
  const clearlogoUrl = fanart?.clearlogoUrl ?? tmdb.clearlogoUrl ?? null;
  const thumbUrl = fanart?.thumbUrl ?? tmdb.thumbUrl ?? fanartUrl ?? null;
  const bannerUrl = fanart?.bannerUrl ?? null;
  const discUrl = input.mediaType === "movie" ? (fanart?.discUrl ?? null) : null;
  const extraFanartUrls = dedupeUrls(
    [...(fanart?.extraFanartUrls ?? []), ...tmdb.extraBackdropUrls],
    fanartUrl,
  );

  const seasonDetailMap = new Map<number, TmdbEnrichedSeason>();
  for (const { seasonNumber, outcome } of seasonOutcomes) {
    if (outcome.status === "fulfilled") {
      seasonDetailMap.set(outcome.value.seasonNumber, outcome.value);
    } else {
      warnings.push(
        sanitizeScraperWarning(`TMDB 第 ${seasonNumber} 季详情获取失败已跳过：${String(outcome.reason)}`),
      );
    }
  }

  const seasonPosters: Record<number, string> = {};
  const seasons: ScrapedSeasonMetadata[] = [];
  const knownSeasonNumbers = new Set<number>([
    ...tmdb.seasons.map((s) => s.seasonNumber),
    ...seasonDetailMap.keys(),
  ]);

  for (const seasonNumber of [...knownSeasonNumbers].sort((a, b) => a - b)) {
    const summary = tmdb.seasons.find((s) => s.seasonNumber === seasonNumber);
    const detail = seasonDetailMap.get(seasonNumber);
    const fanartSeasonUrl = fanart?.seasonPosters[seasonNumber] ?? null;
    const resolvedPosterUrl = detail?.posterUrl ?? summary?.posterUrl ?? fanartSeasonUrl ?? null;
    if (resolvedPosterUrl) {
      seasonPosters[seasonNumber] = resolvedPosterUrl;
    }

    seasons.push({
      id: detail?.id ?? summary?.id ?? null,
      seasonNumber,
      name: detail?.name ?? summary?.name ?? (seasonNumber === 0 ? "特别篇" : `第 ${seasonNumber} 季`),
      overview: detail?.overview || summary?.overview || "",
      airDate: detail?.airDate ?? summary?.airDate ?? null,
      posterPath: detail?.posterPath ?? summary?.posterPath ?? null,
      posterUrl: resolvedPosterUrl,
      episodes: (detail?.episodes ?? []).map((ep) => ({
        episodeTmdbId: ep.episodeTmdbId,
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        title: ep.name,
        overview: ep.overview,
        airDate: ep.airDate,
        runtimeMinutes: ep.runtimeMinutes,
        rating: ep.voteAverage,
        votes: ep.voteCount,
        stillPath: ep.stillPath,
        stillUrl: ep.stillUrl,
        directors: ep.directors,
        writers: ep.writers,
        guestStars: ep.guestStars,
      })),
    });
  }

  if (fanart) {
    for (const [seasonKey, url] of Object.entries(fanart.seasonPosters)) {
      const seasonNum = Number(seasonKey);
      if (Number.isInteger(seasonNum) && seasonNum >= 0 && !seasonPosters[seasonNum]) {
        seasonPosters[seasonNum] = url;
      }
    }
  }

  const endDate =
    input.mediaType === "tv" &&
    tmdb.status &&
    FINISHED_STATUS_RE.test(tmdb.status.trim()) &&
    tmdb.lastAirDate &&
    ISO_DATE_RE.test(tmdb.lastAirDate.trim())
      ? tmdb.lastAirDate.trim()
      : null;

  return {
    mediaType: input.mediaType,
    tmdbId: tmdb.tmdbId,
    title: tmdb.title,
    originalTitle: tmdb.originalTitle,
    sortTitle: tmdb.title,
    year: tmdb.year,
    premiered: tmdb.premiered,
    endDate,
    status: tmdb.status,
    tagline: tmdb.tagline,
    outline: outline || null,
    plot,
    plotSource,
    runtimeMinutes: tmdb.runtimeMinutes,
    mpaa: tmdb.mpaa,
    genres: tmdb.genres,
    tags,
    studios: tmdb.studios,
    countries: tmdb.countries,
    collection: tmdb.collection,
    externalIds: {
      tmdbId: tmdb.tmdbId,
      imdbId,
      tvdbId: tmdb.tvdbId,
      doubanId: douban?.id ?? null,
      bangumiId: bangumi ? String(bangumi.id) : null,
    },
    ratings: sortedRatings,
    criticRating: omdb?.rottenTomatoes ?? null,
    actors: tmdb.actors,
    directors: tmdb.directors,
    writers: tmdb.writers,
    artwork: {
      posterUrl,
      fanartUrl,
      clearlogoUrl,
      thumbUrl,
      bannerUrl,
      discUrl,
      extraFanartUrls,
      seasonPosters,
    },
    seasons,
    sourcesUsed: [...sourcesUsed],
    warnings,
  };
}
