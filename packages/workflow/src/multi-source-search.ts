/**
 * 极速多源聚合搜索引擎：
 * - 融合 TMDB（主来源，支持演员/导演双层通道与 IMDb ID 直达）
 *   + 豆瓣 Frodo 免登录影视搜索（国产片/港片/剧集评分与中文译名补漏）
 *   + Bangumi 公开番剧搜索（动画评分补充）
 *   + IMDb 免 Key 批量 GraphQL 评分
 * - 阶段 1 三路/四路全并发，阶段 2 豆瓣独有高分补漏 + IMDb 批量补分限时并发；
 * - 任何辅助源超时/风控/报错均静默降级，绝不阻塞主搜索。
 */
import { searchBangumiSubjects, type BangumiSearchItem } from "./bangumi-provider.js";
import { searchDoubanFrodoMedia, type DoubanFrodoSearchItem } from "./douban/douban-frodo-search.js";
import {
  fetchImdbRatingsByIds,
  searchImdbRatingsByTerms,
  type ImdbRatedTitle,
} from "./imdb-provider.js";
import { normalizeMediaMatchTitle, parseSearchQuery } from "./search-query-parser.js";
import {
  effectiveTmdbRating,
  normalizePlatformRatings,
  type MediaPlatformRatings,
  type MediaSearchCandidate,
  type MediaSearchProvider,
} from "./search-view.js";

const DEFAULT_MAX_RESULTS = 60;
const DEFAULT_DOUBAN_BACKFILL_LIMIT = 5;
const STAGE2_BUDGET_MS = 2200;
const DETAIL_RATINGS_BUDGET_MS = 2400;

export interface MultiSourceSearchDeps {
  tmdbProvider: MediaSearchProvider & {
    findByImdbId?: (imdbId: string) => Promise<MediaSearchCandidate[]>;
  };
  maxResults?: number;
  doubanBackfillLimit?: number;
  searchDouban?: (query: string) => Promise<DoubanFrodoSearchItem[]>;
  searchBangumi?: (query: string) => Promise<BangumiSearchItem[]>;
  searchImdb?: (terms: readonly string[]) => Promise<ImdbRatedTitle[]>;
  fetchImdbByIds?: (ids: readonly string[]) => Promise<ImdbRatedTitle[]>;
}

function hasLatinLetters(text: string): boolean {
  return /[A-Za-z]{2,}/.test(text);
}

function isYearCompatible(
  tmdbYear: number,
  otherYear: number | null,
  mediaType: "movie" | "tv",
): boolean {
  if (!tmdbYear || !otherYear) return true;
  if (mediaType === "movie") {
    return Math.abs(tmdbYear - otherYear) <= 1;
  }
  // 剧集支持豆瓣分季条目（如《绝命毒师 第五季 2012》对应 TMDB 首播年份 2008）
  return otherYear >= tmdbYear - 1 && otherYear <= tmdbYear + 15;
}

function candidateTitleKeys(candidate: { title: string; originalTitle: string }): string[] {
  const keys = new Set<string>();
  const a = normalizeMediaMatchTitle(candidate.title);
  const b = normalizeMediaMatchTitle(candidate.originalTitle);
  if (a) keys.add(a);
  if (b) keys.add(b);
  return [...keys];
}

function matchDoubanForCandidate(
  candidate: MediaSearchCandidate,
  doubanItems: readonly DoubanFrodoSearchItem[],
): DoubanFrodoSearchItem | null {
  const keys = candidateTitleKeys(candidate);
  if (keys.length === 0) return null;
  const keySet = new Set(keys);
  let best: DoubanFrodoSearchItem | null = null;
  let bestScore = -1;

  for (const item of doubanItems) {
    if (item.mediaType !== candidate.mediaType) continue;
    if (!isYearCompatible(candidate.year, item.year, candidate.mediaType)) continue;
    const itemKey = normalizeMediaMatchTitle(item.cleanTitle || item.title);
    const rawKey = normalizeMediaMatchTitle(item.title);
    if (!keySet.has(itemKey) && !keySet.has(rawKey)) continue;

    // 优先年份精确一致、主季/无季号、以及评价人数最多的豆瓣条目
    const exactYearBonus = candidate.year && item.year === candidate.year ? 1000 : 0;
    const mainSeasonBonus = item.seasonNumber === null || item.seasonNumber === 1 ? 200 : 0;
    const hasRatingBonus = item.rating !== null ? 100 : 0;
    const score =
      exactYearBonus + mainSeasonBonus + hasRatingBonus + Math.log10((item.ratingCount ?? 0) + 1) * 10;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

function matchBangumiForCandidate(
  candidate: MediaSearchCandidate,
  bgmItems: readonly BangumiSearchItem[],
): BangumiSearchItem | null {
  const keys = candidateTitleKeys(candidate);
  if (keys.length === 0) return null;
  const keySet = new Set(keys);
  let best: BangumiSearchItem | null = null;
  let bestScore = -1;

  for (const item of bgmItems) {
    if (!isYearCompatible(candidate.year, item.year, candidate.mediaType)) continue;
    const k1 = normalizeMediaMatchTitle(item.title);
    const k2 = normalizeMediaMatchTitle(item.originalTitle);
    if (!keySet.has(k1) && !keySet.has(k2)) continue;
    const exactYearBonus = candidate.year && item.year === candidate.year ? 1000 : 0;
    const hasRatingBonus = item.rating !== null ? 100 : 0;
    const score = exactYearBonus + hasRatingBonus + Math.log10((item.ratingCount ?? 0) + 1) * 10;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

function matchImdbForCandidate(
  candidate: MediaSearchCandidate,
  imdbItems: readonly ImdbRatedTitle[],
): ImdbRatedTitle | null {
  const keys = candidateTitleKeys(candidate);
  if (keys.length === 0) return null;
  const keySet = new Set(keys);
  let best: ImdbRatedTitle | null = null;
  let bestScore = -1;

  for (const item of imdbItems) {
    if (item.mediaType !== "unknown" && item.mediaType !== candidate.mediaType) continue;
    if (!isYearCompatible(candidate.year, item.year, candidate.mediaType)) continue;
    const k1 = normalizeMediaMatchTitle(item.title);
    const k2 = normalizeMediaMatchTitle(item.originalTitle);
    if (!keySet.has(k1) && !keySet.has(k2)) continue;
    const exactYearBonus = candidate.year && item.year === candidate.year ? 1000 : 0;
    const hasRatingBonus = item.rating !== null ? 100 : 0;
    const score = exactYearBonus + hasRatingBonus + Math.log10((item.ratingCount ?? 0) + 1) * 10;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

function isSameDoubanCandidate(
  item: DoubanFrodoSearchItem,
  candidates: readonly MediaSearchCandidate[],
): boolean {
  const itemKey = normalizeMediaMatchTitle(item.cleanTitle || item.title);
  if (!itemKey) return false;
  return candidates.some((c) => {
    if (c.mediaType !== item.mediaType) return false;
    if (!isYearCompatible(c.year, item.year, c.mediaType)) return false;
    return candidateTitleKeys(c).includes(itemKey);
  });
}

function fuseMultiSourceRatings(
  candidates: readonly MediaSearchCandidate[],
  doubanItems: readonly DoubanFrodoSearchItem[],
  bgmItems: readonly BangumiSearchItem[],
  imdbItems: readonly ImdbRatedTitle[],
  hints?: { yearHint: number | null; mediaTypeHint: "movie" | "tv" | null },
): MediaSearchCandidate[] {
  const fused = candidates.map((candidate, index) => {
    const base = normalizePlatformRatings(candidate);
    const douban = matchDoubanForCandidate(candidate, doubanItems);
    const bgm = matchBangumiForCandidate(candidate, bgmItems);
    const imdb = matchImdbForCandidate(candidate, imdbItems);

    const ratings: MediaPlatformRatings = {
      ...(base.tmdb ? { tmdb: base.tmdb } : {}),
      ...(douban?.rating
        ? {
            douban: {
              score: douban.rating,
              ...(douban.ratingCount !== null ? { votes: douban.ratingCount } : {}),
              id: douban.id,
              url: douban.url,
            },
          }
        : base.douban
          ? { douban: base.douban }
          : {}),
      ...(imdb?.rating
        ? {
            imdb: {
              score: imdb.rating,
              ...(imdb.ratingCount !== null ? { votes: imdb.ratingCount } : {}),
              id: imdb.id,
              url: imdb.url,
            },
          }
        : base.imdb
          ? { imdb: base.imdb }
          : {}),
      ...(bgm?.rating
        ? {
            bangumi: {
              score: bgm.rating,
              ...(bgm.ratingCount !== null ? { votes: bgm.ratingCount } : {}),
              id: String(bgm.id),
              url: bgm.url,
            },
          }
        : base.bangumi
          ? { bangumi: base.bangumi }
          : {}),
    };

    const hasAnyRating = Boolean(ratings.tmdb || ratings.douban || ratings.imdb || ratings.bangumi);
    let hintBoost = 0;
    if (hints?.mediaTypeHint && candidate.mediaType === hints.mediaTypeHint) hintBoost += 1000;
    if (hints?.yearHint && candidate.year === hints.yearHint) hintBoost += 2000;

    return {
      ...candidate,
      ...(hasAnyRating ? { ratings } : {}),
      ...(douban?.subtitle && !candidate.doubanSubtitle ? { doubanSubtitle: douban.subtitle } : {}),
      relevanceRank: candidate.relevanceRank ?? index - hintBoost,
    };
  });
  return fused;
}

async function runWithBudget<T>(promise: Promise<T>, budgetMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), budgetMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class MultiSourceSearchProvider implements MediaSearchProvider {
  private readonly tmdbProvider: MultiSourceSearchDeps["tmdbProvider"];
  private readonly maxResults: number;
  private readonly doubanBackfillLimit: number;
  private readonly searchDouban: (query: string) => Promise<DoubanFrodoSearchItem[]>;
  private readonly searchBangumi: (query: string) => Promise<BangumiSearchItem[]>;
  private readonly searchImdb: (terms: readonly string[]) => Promise<ImdbRatedTitle[]>;
  private readonly fetchImdbByIds: (ids: readonly string[]) => Promise<ImdbRatedTitle[]>;

  constructor(deps: MultiSourceSearchDeps) {
    this.tmdbProvider = deps.tmdbProvider;
    this.maxResults = deps.maxResults ?? DEFAULT_MAX_RESULTS;
    this.doubanBackfillLimit = deps.doubanBackfillLimit ?? DEFAULT_DOUBAN_BACKFILL_LIMIT;
    this.searchDouban = deps.searchDouban ?? ((query) => searchDoubanFrodoMedia({ query, count: 25 }));
    this.searchBangumi = deps.searchBangumi ?? ((query) => searchBangumiSubjects({ query, limit: 12 }));
    this.searchImdb = deps.searchImdb ?? ((terms) => searchImdbRatingsByTerms({ terms }));
    this.fetchImdbByIds = deps.fetchImdbByIds ?? ((ids) => fetchImdbRatingsByIds({ ids }));
  }

  /** 保持纯 TMDB 语义，不影响豆瓣匹配、库识别与机器人。 */
  async searchMedia(input: { query: string }): Promise<MediaSearchCandidate[]> {
    return this.tmdbProvider.searchMedia(input);
  }

  async searchMediaWithPeople(input: { query: string }): Promise<MediaSearchCandidate[]> {
    const parsed = parseSearchQuery(input.query);
    if (!parsed.rawQuery) return [];

    // 1. 精确 IMDb ID 直达分支（如 "tt0903747"）
    if (parsed.imdbId && this.tmdbProvider.findByImdbId) {
      const [tmdbFound, imdbFound] = await Promise.all([
        this.tmdbProvider.findByImdbId(parsed.imdbId),
        this.fetchImdbByIds([parsed.imdbId]).catch(() => [] as ImdbRatedTitle[]),
      ]);
      if (tmdbFound.length === 0) return [];
      const doubanQuery = tmdbFound[0]?.title || "";
      const [doubanItems, bgmItems] = await Promise.all([
        doubanQuery ? this.searchDouban(doubanQuery).catch(() => [] as DoubanFrodoSearchItem[]) : Promise.resolve([]),
        doubanQuery ? this.searchBangumi(doubanQuery).catch(() => [] as BangumiSearchItem[]) : Promise.resolve([]),
      ]);
      const fused = fuseMultiSourceRatings(tmdbFound, doubanItems, bgmItems, imdbFound).slice(0, this.maxResults);
      const exactImdb =
        imdbFound.find((item) => item.id.toLowerCase() === parsed.imdbId && item.rating !== null) ??
        imdbFound.find((item) => item.rating !== null);
      if (exactImdb && exactImdb.rating !== null) {
        const directImdbRating = {
          score: exactImdb.rating,
          ...(exactImdb.ratingCount !== null ? { votes: exactImdb.ratingCount } : {}),
          id: exactImdb.id,
          url: exactImdb.url,
        };
        return fused.map((candidate) =>
          candidate.ratings?.imdb
            ? candidate
            : {
                ...candidate,
                ratings: {
                  ...normalizePlatformRatings(candidate),
                  imdb: directImdbRating,
                },
              },
        );
      }
      return fused;
    }

    const coreQuery = parsed.coreQuery || parsed.rawQuery;
    const tmdbSearch = this.tmdbProvider.searchMediaWithPeople
      ? () => this.tmdbProvider.searchMediaWithPeople!({ query: coreQuery })
      : () => this.tmdbProvider.searchMedia({ query: coreQuery });

    // 2. 阶段 1：三路/四路全并发
    const [tmdbOutcome, doubanOutcome, bgmOutcome, earlyImdbOutcome] = await Promise.allSettled([
      tmdbSearch(),
      this.searchDouban(coreQuery),
      this.searchBangumi(coreQuery),
      hasLatinLetters(coreQuery) ? this.searchImdb([coreQuery]) : Promise.resolve([] as ImdbRatedTitle[]),
    ]);

    if (tmdbOutcome.status === "rejected") {
      throw tmdbOutcome.reason;
    }

    let tmdbCandidates = [...tmdbOutcome.value];
    if (tmdbCandidates.length === 0 && coreQuery !== parsed.rawQuery) {
      const fallback = this.tmdbProvider.searchMediaWithPeople
        ? await this.tmdbProvider.searchMediaWithPeople({ query: parsed.rawQuery })
        : await this.tmdbProvider.searchMedia({ query: parsed.rawQuery });
      tmdbCandidates = [...fallback];
    }

    const doubanItems = doubanOutcome.status === "fulfilled" ? doubanOutcome.value : [];
    const bgmItems = bgmOutcome.status === "fulfilled" ? bgmOutcome.value : [];
    let imdbItems = earlyImdbOutcome.status === "fulfilled" ? [...earlyImdbOutcome.value] : [];

    // 3. 阶段 2：豆瓣独有高分补漏 + IMDb 原名批量补分（限时并发）
    const existingKeys = new Set(tmdbCandidates.map((c) => `${c.mediaType}:${c.tmdbId}`));
    const coreKey = normalizeMediaMatchTitle(coreQuery);
    const missingDouban = doubanItems
      .filter((item) => !isSameDoubanCandidate(item, tmdbCandidates))
      .filter((item) => {
        if (item.rating !== null) return true;
        const itemKey = normalizeMediaMatchTitle(item.cleanTitle);
        return Boolean(coreKey && itemKey.includes(coreKey));
      })
      .sort((a, b) => (b.ratingCount ?? 0) - (a.ratingCount ?? 0));

    const backfillTitles: DoubanFrodoSearchItem[] = [];
    const seenBackfillTitles = new Set<string>();
    for (const item of missingDouban) {
      const k = normalizeMediaMatchTitle(item.cleanTitle);
      if (!k || seenBackfillTitles.has(k)) continue;
      seenBackfillTitles.add(k);
      backfillTitles.push(item);
      if (backfillTitles.length >= this.doubanBackfillLimit) break;
    }

    const isPersonSearch = tmdbCandidates.some((c) => Boolean(c.matchedPerson));
    const imdbTerms: string[] = [];
    if (!hasLatinLetters(coreQuery) || imdbItems.length === 0) {
      const rankedForImdb = [...tmdbCandidates]
        .sort((a, b) => (effectiveTmdbRating(b) ?? 0) - (effectiveTmdbRating(a) ?? 0))
        .slice(0, isPersonSearch ? 10 : 12);
      for (const candidate of rankedForImdb) {
        if (candidate.originalTitle && hasLatinLetters(candidate.originalTitle)) {
          imdbTerms.push(candidate.originalTitle);
        } else if (candidate.title && hasLatinLetters(candidate.title)) {
          imdbTerms.push(candidate.title);
        }
        if (imdbTerms.length >= 5) break;
      }
      if (imdbTerms.length === 0 && !isPersonSearch && coreQuery) {
        imdbTerms.push(coreQuery);
      }
    }

    const stage2Promise = Promise.all([
      Promise.allSettled(
        backfillTitles.map(async (item) => {
          const found = await this.tmdbProvider.searchMedia({ query: item.cleanTitle });
          const matched = found.find(
            (c) =>
              c.mediaType === item.mediaType &&
              isYearCompatible(c.year, item.year, c.mediaType) &&
              normalizeMediaMatchTitle(c.title) === normalizeMediaMatchTitle(item.cleanTitle),
          ) ?? found.find(
            (c) => c.mediaType === item.mediaType && isYearCompatible(c.year, item.year, c.mediaType),
          );
          return matched ?? null;
        }),
      ),
      imdbTerms.length > 0
        ? this.searchImdb(imdbTerms).catch(() => [] as ImdbRatedTitle[])
        : Promise.resolve([] as ImdbRatedTitle[]),
    ]);

    const [backfillOutcomes, extraImdb] = await runWithBudget(
      stage2Promise,
      STAGE2_BUDGET_MS,
      [[], [] as ImdbRatedTitle[]] as [PromiseSettledResult<MediaSearchCandidate | null>[], ImdbRatedTitle[]],
    );

    for (const outcome of backfillOutcomes) {
      if (outcome.status !== "fulfilled" || !outcome.value) continue;
      const cand = outcome.value;
      const key = `${cand.mediaType}:${cand.tmdbId}`;
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      tmdbCandidates.push(cand);
    }

    if (extraImdb.length > 0) {
      const imdbById = new Map<string, ImdbRatedTitle>();
      for (const item of [...imdbItems, ...extraImdb]) {
        if (!imdbById.has(item.id)) imdbById.set(item.id, item);
      }
      imdbItems = [...imdbById.values()];
    }

    // 4. 跨源精准融合（去重零重复卡片）
    const fused = fuseMultiSourceRatings(tmdbCandidates, doubanItems, bgmItems, imdbItems, {
      yearHint: parsed.yearHint,
      mediaTypeHint: parsed.mediaTypeHint,
    });
    return fused.slice(0, this.maxResults);
  }
}

/** 供作品详情页 `/show/[tmdbId]` 并发补齐豆瓣 / IMDb / Bangumi 多平台评分（限时 2.4s，异常静默降级）。 */
export async function fetchMultiPlatformRatingsForTitle(input: {
  title: string;
  originalTitle?: string | null;
  year?: number | null;
  mediaType: "movie" | "tv";
  imdbId?: string | null;
  tmdbVoteAverage?: number | null;
  tmdbVoteCount?: number | null;
  genreNames?: readonly string[];
  fetchImpl?: typeof fetch;
}): Promise<MediaPlatformRatings> {
  const baseTmdb = effectiveTmdbRating({
    voteAverage: input.tmdbVoteAverage ?? null,
    voteCount: input.tmdbVoteCount ?? null,
  });
  const baseRatings: MediaPlatformRatings = baseTmdb !== null
    ? {
        tmdb: {
          score: baseTmdb,
          ...(typeof input.tmdbVoteCount === "number" && input.tmdbVoteCount > 0
            ? { votes: Math.trunc(input.tmdbVoteCount) }
            : {}),
        },
      }
    : {};

  const pseudoCandidate: MediaSearchCandidate = {
    tmdbId: 0,
    mediaType: input.mediaType,
    title: input.title,
    originalTitle: input.originalTitle || input.title,
    year: input.year ?? 0,
    overview: "",
    posterPath: null,
    backdropPath: null,
    seasons: [],
  };

  const fetchOpts = input.fetchImpl ? { fetchImpl: input.fetchImpl } : {};
  const isAnimeLikely = Boolean(
    input.genreNames?.some((g) => /动画|animation|anime/i.test(g)),
  );
  const imdbTerm =
    input.originalTitle && hasLatinLetters(input.originalTitle)
      ? input.originalTitle
      : input.title;

  const task = Promise.allSettled([
    searchDoubanFrodoMedia({ query: input.title, count: 10, ...fetchOpts }),
    input.imdbId
      ? fetchImdbRatingsByIds({ ids: [input.imdbId], ...fetchOpts })
      : searchImdbRatingsByTerms({ terms: [imdbTerm, input.title], maxTerms: 2, maxIds: 10, ...fetchOpts }),
    isAnimeLikely
      ? searchBangumiSubjects({ query: input.title, limit: 8, ...fetchOpts })
      : Promise.resolve([] as BangumiSearchItem[]),
  ]);

  const outcomes = await runWithBudget(
    task,
    DETAIL_RATINGS_BUDGET_MS,
    [] as PromiseSettledResult<unknown>[],
  );
  const doubanList =
    outcomes[0]?.status === "fulfilled" ? (outcomes[0].value as DoubanFrodoSearchItem[]) : [];
  const imdbList =
    outcomes[1]?.status === "fulfilled" ? (outcomes[1].value as ImdbRatedTitle[]) : [];
  const bgmList =
    outcomes[2]?.status === "fulfilled" ? (outcomes[2].value as BangumiSearchItem[]) : [];

  const douban = matchDoubanForCandidate(pseudoCandidate, doubanList);
  const imdb = input.imdbId
    ? imdbList.find((x) => x.id === input.imdbId?.toLowerCase()) ?? matchImdbForCandidate(pseudoCandidate, imdbList)
    : matchImdbForCandidate(pseudoCandidate, imdbList);
  const bgm = matchBangumiForCandidate(pseudoCandidate, bgmList);

  return {
    ...baseRatings,
    ...(douban?.rating
      ? {
          douban: {
            score: douban.rating,
            ...(douban.ratingCount !== null ? { votes: douban.ratingCount } : {}),
            id: douban.id,
            url: douban.url,
          },
        }
      : {}),
    ...(imdb?.rating
      ? {
          imdb: {
            score: imdb.rating,
            ...(imdb.ratingCount !== null ? { votes: imdb.ratingCount } : {}),
            id: imdb.id,
            url: imdb.url,
          },
        }
      : {}),
    ...(bgm?.rating
      ? {
          bangumi: {
            score: bgm.rating,
            ...(bgm.ratingCount !== null ? { votes: bgm.ratingCount } : {}),
            id: String(bgm.id),
            url: bgm.url,
          },
        }
      : {}),
  };
}
