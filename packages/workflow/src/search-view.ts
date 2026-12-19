import { isMovieUnreleased } from "./domain.js";
import type { EpisodeState, MediaType, TrackedSeason } from "./domain.js";
import type {
  PersistedWorkflowRunSnapshot,
  TrackedSeasonState,
  WorkflowRepository,
} from "./repository.js";
import { normalizeScope, type ScopeArg } from "./workflow-scope.js";

export type SearchPageState = "empty" | "ready" | "provider_error";
export type SearchCacheStatus = "none" | "hit" | "miss";
export type SearchActionState =
  | "can_request"
  | "already_tracked"
  | "active_workflow"
  /** An unreleased movie: offer 预定 (reserve) instead of 获取 (acquire). */
  | "can_reserve"
  /** A reserved unreleased movie already tracked, waiting for its release. */
  | "reserved";

export interface MediaSearchSeason {
  seasonNumber: number;
  episodeCount: number;
  latestAiredEpisode: number;
}

export interface SearchMatchedPerson {
  id: number;
  name: string;
  originalName: string;
  knownForDepartment: string;
  profilePath: string | null;
}

export type SearchSortMode =
  | "composite"
  | "douban"
  | "imdb"
  | "tmdb"
  | "bangumi"
  | "year"
  | "relevance";

export interface PlatformRating {
  score: number;
  votes?: number | null;
  id?: string | null;
  url?: string | null;
}

export interface MediaPlatformRatings {
  tmdb?: PlatformRating | null;
  douban?: PlatformRating | null;
  imdb?: PlatformRating | null;
  bangumi?: PlatformRating | null;
}

export interface MediaSearchCandidate {
  tmdbId: number;
  mediaType: Extract<MediaType, "movie" | "tv">;
  title: string;
  originalTitle: string;
  year: number;
  /** Movie release date (YYYY-MM-DD) — gates 预定 (reserve) vs 获取 (acquire). */
  releaseDate?: string | null;
  overview: string;
  posterPath: string | null;
  backdropPath: string | null;
  seasons: MediaSearchSeason[];
  voteAverage?: number | null;
  voteCount?: number | null;
  ratings?: MediaPlatformRatings | null;
  doubanSubtitle?: string | null;
  relevanceRank?: number;
  matchedPerson?: SearchMatchedPerson | null;
  characterName?: string | null;
  creditRole?: "cast" | "director" | null;
}

export interface MediaSearchProvider {
  searchMedia(input: { query: string }): Promise<MediaSearchCandidate[]>;
  searchMediaWithPeople?(input: { query: string }): Promise<MediaSearchCandidate[]>;
}

export interface MediaSearchCache {
  get(query: string): Promise<MediaSearchCandidate[] | null>;
  set(query: string, candidates: MediaSearchCandidate[]): Promise<void>;
}

/**
 * Remembers which real title a DESCRIBED query resolved to, so a re-render does
 * not pay for the resolution again. This matters concretely: the search page
 * mounts the acquisition poller, which re-renders the results server-side every
 * five seconds — without this, one typed description would bill a web search and
 * a model call every five seconds for the whole run.
 *
 * A cached EMPTY result is meaningful too ("this description resolves to
 * nothing"), so it records a miss instead of re-asking.
 */
export interface SearchQueryInterpretation {
  /** The title that was eventually searched, or null when nothing resolved. */
  title: string | null;
}

export interface SearchInterpretationCache {
  get(query: string): Promise<SearchQueryInterpretation | null>;
  set(query: string, value: SearchQueryInterpretation): Promise<void>;
}

export interface SearchCandidateAction {
  state: SearchActionState;
  label: string;
  disabled: boolean;
  workflowRunId: string | null;
}

export interface SearchCandidateCard {
  id: string;
  tmdbId: number;
  mediaType: MediaSearchCandidate["mediaType"];
  title: string;
  originalTitle: string;
  year: number;
  overview: string;
  posterPath: string | null;
  backdropPath: string | null;
  selectedSeasonNumber: number | null;
  totalEpisodes: number | null;
  latestAiredEpisode: number | null;
  /** All known seasons of the title (tv), for per-season request entries. */
  seasonNumbers: number[];
  voteAverage?: number | null;
  voteCount?: number | null;
  ratings?: MediaPlatformRatings | null;
  doubanSubtitle?: string | null;
  relevanceRank?: number;
  matchedPerson?: SearchMatchedPerson | null;
  characterName?: string | null;
  creditRole?: "cast" | "director" | null;
  action: SearchCandidateAction;
}

export interface SearchPageView {
  query: string;
  state: SearchPageState;
  cacheStatus: SearchCacheStatus;
  candidates: SearchCandidateCard[];
  matchedPeople?: SearchMatchedPerson[];
  activeSources?: string[];
  parsedQuery?: {
    coreQuery: string;
    yearHint: number | null;
    seasonHint: number | null;
    imdbId: string | null;
  };
  /** Set when the typed query was a description (or carried an unofficial
   *  season/arc name) and a real title was found instead — the UI says which. */
  interpretedQuery?: string;
  /** Only when state === "provider_error": the underlying provider failure, for
   *  a diagnostic line in the UI and the reporter's issue. */
  providerError?: string;
}

export class InMemoryMediaSearchCache implements MediaSearchCache {
  private readonly values = new Map<string, MediaSearchCandidate[]>();

  async get(query: string): Promise<MediaSearchCandidate[] | null> {
    const value = this.values.get(normalizeSearchQuery(query));
    return value ? structuredClone(value) : null;
  }

  async set(query: string, candidates: MediaSearchCandidate[]): Promise<void> {
    this.values.set(normalizeSearchQuery(query), structuredClone(candidates));
  }
}

/** In-memory twin of SearchInterpretationCache (demo / tests). */
export class InMemorySearchInterpretationCache implements SearchInterpretationCache {
  private readonly values = new Map<string, SearchQueryInterpretation>();

  async get(query: string): Promise<SearchQueryInterpretation | null> {
    return this.values.get(normalizeSearchQuery(query)) ?? null;
  }

  async set(query: string, value: SearchQueryInterpretation): Promise<void> {
    this.values.set(normalizeSearchQuery(query), value);
  }
}

/**
 * Serialise resolution per query inside one process. Two renders racing on the
 * same description must not each pay for a web search + model call; the second
 * one waits for the first and reuses its answer.
 */
const inflightInterpretations = new Map<string, Promise<SearchQueryInterpretation>>();

async function resolveOnce(
  query: string,
  input: Parameters<typeof getSearchPageView>[0],
): Promise<SearchQueryInterpretation> {
  const key = normalizeSearchQuery(query);
  const pending = inflightInterpretations.get(key);
  if (pending) return pending;

  const run = (async (): Promise<SearchQueryInterpretation> => {
    const cached = await input.interpretations?.get(key).catch(() => null);
    if (cached) return cached;
    let resolverFailed = false;
    const titles = await input.resolveTitles!(key).catch(() => {
      resolverFailed = true;
      return [];
    });
    let hadLookupError = false;
    for (const candidateTitle of titles) {
      const normalized = normalizeSearchQuery(candidateTitle);
      if (!normalized || normalized === key) continue;
      const found = await safeSearch(input, normalized);
      if (found === null) {
        hadLookupError = true;
        continue;
      }
      if (found.length > 0) {
        const hit: SearchQueryInterpretation = { title: candidateTitle };
        await input.interpretations?.set(key, hit).catch(() => {});
        return hit;
      }
    }
    const miss: SearchQueryInterpretation = { title: null };
    if (!resolverFailed && !hadLookupError) {
      await input.interpretations?.set(key, miss).catch(() => {});
    }
    return miss;
  })();

  inflightInterpretations.set(key, run);
  try {
    return await run;
  } finally {
    inflightInterpretations.delete(key);
  }
}

interface MovieActionLookup {
  activeMovieRunsBySeasonId: Map<string, PersistedWorkflowRunSnapshot>;
  trackedStatesBySeasonId: Map<string, TrackedSeasonState[]>;
  now: string;
  scope: ScopeArg;
}

async function buildMovieActionLookup(
  candidates: readonly MediaSearchCandidate[],
  repository: WorkflowRepository,
  now: string,
  scope: ScopeArg,
): Promise<MovieActionLookup | null> {
  if (!candidates.some((candidate) => candidate.mediaType === "movie")) {
    return null;
  }
  const [activeRuns, trackedStates] = await Promise.all([
    repository.listActiveWorkflowRuns(scope),
    repository.listTrackedSeasonStates(scope),
  ]);
  const activeMovieRunsBySeasonId = new Map<string, PersistedWorkflowRunSnapshot>();
  for (const run of activeRuns) {
    if (run.workflowRun.kind === "movie_init" && !activeMovieRunsBySeasonId.has(run.workflowRun.trackedSeasonId)) {
      activeMovieRunsBySeasonId.set(run.workflowRun.trackedSeasonId, run);
    }
  }
  const trackedStatesBySeasonId = new Map<string, TrackedSeasonState[]>();
  for (const state of trackedStates) {
    const existing = trackedStatesBySeasonId.get(state.season.id);
    if (existing) {
      existing.push(state);
    } else {
      trackedStatesBySeasonId.set(state.season.id, [state]);
    }
  }
  return {
    activeMovieRunsBySeasonId,
    trackedStatesBySeasonId,
    now,
    scope,
  };
}

export function effectiveTmdbRating(candidate: {
  voteAverage?: number | null;
  voteCount?: number | null;
}): number | null {
  if (
    typeof candidate.voteAverage !== "number" ||
    !Number.isFinite(candidate.voteAverage) ||
    candidate.voteAverage <= 0
  ) {
    return null;
  }
  if (
    typeof candidate.voteCount === "number" &&
    Number.isFinite(candidate.voteCount) &&
    candidate.voteCount <= 0
  ) {
    return null;
  }
  return candidate.voteAverage;
}

function normalizedVoteCount(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

function normalizeSingleRating(value: PlatformRating | null | undefined): PlatformRating | null {
  if (!value || typeof value.score !== "number" || !Number.isFinite(value.score) || value.score <= 0) {
    return null;
  }
  const votes = normalizedVoteCount(value.votes);
  if (votes !== null && votes <= 0) {
    return null;
  }
  return {
    score: value.score,
    ...(votes !== null ? { votes } : {}),
    ...(value.id ? { id: value.id } : {}),
    ...(value.url ? { url: value.url } : {}),
  };
}

export function normalizePlatformRatings(candidate: {
  voteAverage?: number | null;
  voteCount?: number | null;
  ratings?: MediaPlatformRatings | null;
}): MediaPlatformRatings {
  const existing = candidate.ratings ?? {};
  const fallbackTmdb = effectiveTmdbRating(candidate);
  const tmdb =
    normalizeSingleRating(existing.tmdb) ??
    (fallbackTmdb !== null
      ? {
          score: fallbackTmdb,
          ...(normalizedVoteCount(candidate.voteCount) !== null
            ? { votes: normalizedVoteCount(candidate.voteCount) }
            : {}),
        }
      : null);
  const douban = normalizeSingleRating(existing.douban);
  const imdb = normalizeSingleRating(existing.imdb);
  const bangumi = normalizeSingleRating(existing.bangumi);
  return {
    ...(tmdb ? { tmdb } : {}),
    ...(douban ? { douban } : {}),
    ...(imdb ? { imdb } : {}),
    ...(bangumi ? { bangumi } : {}),
  };
}

const RATING_WEIGHTS: Record<keyof MediaPlatformRatings, number> = {
  douban: 1.25,
  imdb: 1.15,
  bangumi: 1.1,
  tmdb: 1.0,
};

function bayesianAdjustedScore(rating: PlatformRating): number {
  const votes = normalizedVoteCount(rating.votes);
  if (votes === null || votes >= 20) {
    return rating.score;
  }
  // 小样本防刷榜：极少评价人数时适度向 6.5 基准分收缩
  return (votes * rating.score + 10 * 6.5) / (votes + 10);
}

export function computeCompositeRating(candidate: {
  voteAverage?: number | null;
  voteCount?: number | null;
  ratings?: MediaPlatformRatings | null;
}): number | null {
  const ratings = normalizePlatformRatings(candidate);
  let weightedSum = 0;
  let weightTotal = 0;
  for (const key of ["douban", "imdb", "bangumi", "tmdb"] as const) {
    const r = ratings[key];
    if (!r) continue;
    const w = RATING_WEIGHTS[key];
    weightedSum += bayesianAdjustedScore(r) * w;
    weightTotal += w;
  }
  if (weightTotal <= 0) return null;
  return weightedSum / weightTotal;
}

function totalVotesForCandidate(candidate: {
  voteCount?: number | null;
  ratings?: MediaPlatformRatings | null;
}): number {
  const r = normalizePlatformRatings(candidate);
  return (
    (r.douban?.votes ?? 0) +
    (r.imdb?.votes ?? 0) +
    (r.bangumi?.votes ?? 0) +
    (r.tmdb?.votes ?? 0)
  );
}

export function sortSearchCandidates<
  T extends {
    year?: number;
    voteAverage?: number | null;
    voteCount?: number | null;
    ratings?: MediaPlatformRatings | null;
    relevanceRank?: number;
  },
>(candidates: readonly T[], mode: SearchSortMode = "composite"): T[] {
  return candidates
    .map((item, index) => {
      const ratings = normalizePlatformRatings(item);
      const rank = typeof item.relevanceRank === "number" && Number.isFinite(item.relevanceRank)
        ? item.relevanceRank
        : index;
      let score: number | null = null;
      let votes = 0;
      if (mode === "composite") {
        score = computeCompositeRating(item);
        votes = totalVotesForCandidate(item);
      } else if (mode === "douban") {
        score = ratings.douban?.score ?? null;
        votes = ratings.douban?.votes ?? 0;
      } else if (mode === "imdb") {
        score = ratings.imdb?.score ?? null;
        votes = ratings.imdb?.votes ?? 0;
      } else if (mode === "tmdb") {
        score = ratings.tmdb?.score ?? null;
        votes = ratings.tmdb?.votes ?? 0;
      } else if (mode === "bangumi") {
        score = ratings.bangumi?.score ?? null;
        votes = ratings.bangumi?.votes ?? 0;
      } else if (mode === "year") {
        score = typeof item.year === "number" && item.year > 0 ? item.year : null;
        votes = totalVotesForCandidate(item);
      }
      return { item, index, rank, score, votes };
    })
    .sort((left, right) => {
      if (mode === "relevance") {
        if (left.rank !== right.rank) return left.rank - right.rank;
        return left.index - right.index;
      }
      if (left.score !== null && right.score === null) return -1;
      if (left.score === null && right.score !== null) return 1;
      if (left.score !== null && right.score !== null) {
        if (left.score !== right.score) return right.score - left.score;
        if (left.votes !== right.votes) return right.votes - left.votes;
      }
      if (left.rank !== right.rank) return left.rank - right.rank;
      return left.index - right.index;
    })
    .map((entry) => entry.item);
}

export function sortSearchCandidatesByRating<
  T extends { voteAverage?: number | null; voteCount?: number | null },
>(candidates: readonly T[]): T[] {
  return candidates
    .map((item, index) => ({
      item,
      index,
      rating: effectiveTmdbRating(item),
      votes: normalizedVoteCount(item.voteCount) ?? 0,
    }))
    .sort((left, right) => {
      if (left.rating !== null && right.rating === null) return -1;
      if (left.rating === null && right.rating !== null) return 1;
      if (left.rating !== null && right.rating !== null) {
        if (left.rating !== right.rating) return right.rating - left.rating;
        if (left.votes !== right.votes) return right.votes - left.votes;
      }
      return left.index - right.index;
    })
    .map((entry) => entry.item);
}

export async function getSearchPageView(input: {
  query: string;
  provider: MediaSearchProvider;
  cache: MediaSearchCache;
  repository: WorkflowRepository;
  /** Clock for the movie reserve air-time gate (预定 vs 获取). */
  now?: () => string;
  /** Tree model: the active workspace (account, drive). A movie's 已获取/获取
   *  state is per-drive — obtained on drive A must still be 获取-able on drive B.
   *  Undefined = account-wide (legacy / single-drive). */
  scope?: ScopeArg;
  /** "I don't remember the name" fallback: when the keyword search finds nothing,
   *  turn the description into real titles and search again. Best-effort — an
   *  absent resolver or a failure simply leaves the empty result. */
  resolveTitles?: (query: string) => Promise<string[]>;
  /** Remembers description → title (including "resolved to nothing") so a
   *  re-render does not pay for the resolution again. */
  interpretations?: SearchInterpretationCache;
}): Promise<SearchPageView> {
  const now = input.now ?? (() => new Date().toISOString());
  const query = normalizeSearchQuery(input.query);
  if (!query) {
    return {
      query,
      state: "empty",
      cacheStatus: "none",
      candidates: [],
    };
  }

  const cached = await input.cache.get(query);
  let candidates = cached;
  let interpretedQuery: string | undefined;
  if (!candidates) {
    // A deployment that cannot reach ANY TMDB access (GFW-blocked network: direct
    // API and the workers.dev proxy both dead — issue #134) makes the provider
    // throw. Degrade to a dedicated view state instead of crashing the page, and
    // do NOT cache the failure so the next search retries.
    try {
      candidates = input.provider.searchMediaWithPeople
        ? await input.provider.searchMediaWithPeople({ query })
        : await input.provider.searchMedia({ query });
    } catch (error) {
      return {
        query,
        state: "provider_error",
        cacheStatus: "miss",
        candidates: [],
        providerError: describeError(error),
      };
    }
    await input.cache.set(query, candidates);
  }

  // Nothing found for what the user typed. Two common causes are NOT "the work
  // does not exist": (a) they appended an unofficial season/arc name
  // ("咒术回战 第三季" / "死灭回游"), or (b) they described the plot instead of
  // the title. The suffix strip is free and deterministic; the description
  // resolution costs one web search plus one model call, so it runs only after —
  // and its ANSWER is cached, because this page re-renders every five seconds
  // while an acquisition runs.
  if (candidates.length === 0) {
    const interpreted = await interpretUnfoundQuery(query, input);
    if (interpreted) {
      interpretedQuery = interpreted;
      candidates = (await safeSearch(input, interpreted)) ?? [];
    }
  }

  const withRank = candidates.map((candidate, index) => ({
    ...candidate,
    ...(typeof candidate.relevanceRank === "number" ? {} : { relevanceRank: index }),
  }));
  const sortedCandidates = sortSearchCandidates(withRank, "composite");
  const matchedPeople = collectMatchedPeople(sortedCandidates);
  const activeSources = collectActiveSources(sortedCandidates);
  const movieLookup = await buildMovieActionLookup(sortedCandidates, input.repository, now(), input.scope);

  return {
    query,
    state: "ready",
    cacheStatus: cached ? "hit" : "miss",
    ...(matchedPeople.length > 0 ? { matchedPeople } : {}),
    ...(activeSources.length > 0 ? { activeSources } : {}),
    ...(interpretedQuery === undefined ? {} : { interpretedQuery }),
    candidates: await Promise.all(
      sortedCandidates.map((candidate) => toCandidateCard(candidate, input.repository, movieLookup)),
    ),
  };
}

function collectActiveSources(candidates: readonly MediaSearchCandidate[]): string[] {
  if (candidates.length === 0) return [];
  const present = new Set<string>(["tmdb"]);
  for (const candidate of candidates) {
    const r = normalizePlatformRatings(candidate);
    if (r.douban) present.add("douban");
    if (r.imdb) present.add("imdb");
    if (r.bangumi) present.add("bangumi");
  }
  return ["douban", "imdb", "tmdb", "bangumi"].filter((s) => present.has(s));
}

function collectMatchedPeople(candidates: readonly MediaSearchCandidate[]): SearchMatchedPerson[] {
  const seen = new Set<number>();
  const people: SearchMatchedPerson[] = [];
  for (const candidate of candidates) {
    const person = candidate.matchedPerson;
    if (!person || seen.has(person.id)) continue;
    seen.add(person.id);
    people.push(person);
  }
  return people;
}

/** Keyword search through the provider + cache; null when the provider throws. */
async function safeSearch(
  input: Parameters<typeof getSearchPageView>[0],
  query: string,
): Promise<MediaSearchCandidate[] | null> {
  const normalized = normalizeSearchQuery(query);
  try {
    const cached = await input.cache.get(normalized);
    if (cached) return cached;
    const found = await input.provider.searchMedia({ query: normalized });
    await input.cache.set(normalized, found);
    return found;
  } catch {
    return null;
  }
}

/**
 * Turn an unfound query into a real, searchable title — or null.
 *
 * Order: the free deterministic suffix strip first (covers most cases), then the
 * paid description resolution. Either way the conclusion is remembered, so a
 * repeated render re-uses it instead of paying again.
 */
async function interpretUnfoundQuery(
  query: string,
  input: Parameters<typeof getSearchPageView>[0],
): Promise<string | null> {
  const cached = await input.interpretations?.get(query).catch(() => null);
  if (cached) return cached.title;

  const stripped = stripSeasonMarkers(query);
  if (stripped) {
    const found = await safeSearch(input, stripped);
    if (found && found.length > 0) {
      await input.interpretations?.set(query, { title: stripped }).catch(() => {});
      return stripped;
    }
  }

  if (!input.resolveTitles) {
    // Do not write { title: null } when no model was configured: if the user
    // later configures a BYO model in Settings, the query must be allowed to
    // resolve instead of being stuck on a cached false negative.
    return null;
  }

  const interpretation = await resolveOnce(query, input);
  return interpretation.title;
}

function normalizeSearchQuery(query: string): string {
  return query.trim().replace(/\s+/g, " ");
}

/**
 * Drop a trailing season / part marker so "咒术回战 第三季" and "庆余年 第二季"
 * still reach their series. Deterministic and free — it runs before any model
 * call, because these suffixes are the single most common way a title search
 * returns nothing. Returns null when there is nothing to strip.
 */
export function stripSeasonMarkers(query: string): string | null {
  const stripped = query
    .replace(/\s*(?:第\s*[0-9一二三四五六七八九十百]+\s*[季部篇]|season\s*\d+|s\d{1,2})\s*$/iu, "")
    .replace(/\s*(?:上|下|中)\s*篇\s*$/u, "")
    .replace(/\s*(?:final\s*season|完结篇|剧场版)\s*$/iu, "")
    .trim();
  return stripped.length > 0 && stripped !== query.trim() ? stripped : null;
}

/** The diagnostic line must stay readable for ANY throw shape: bare String()
 *  renders non-Error objects as "[object Object]". */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  if (typeof error === "object" && error !== null) {
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

async function toCandidateCard(
  candidate: MediaSearchCandidate,
  repository: WorkflowRepository,
  movieLookup: MovieActionLookup | null,
): Promise<SearchCandidateCard> {
  // The search card is SEASON-AGNOSTIC for a TV show: it never pre-picks a
  // season. The user chooses one (or all remaining) via SeasonRequestMenu, and
  // that choice — not a card default — flows to the agent and the canonical
  // `Season N` landing dir. Per-season tracked state is surfaced by the UI from
  // listTrackedSeasonStates, so the card carries no season-specific identity,
  // counts, or action (those were vestigial and misleading for multi-season
  // shows). A movie is the only single-anchor case whose card-level action
  // gates its one button.
  const normalizedRatings = normalizePlatformRatings(candidate);
  const hasAnyRating = Boolean(
    normalizedRatings.tmdb ||
      normalizedRatings.douban ||
      normalizedRatings.imdb ||
      normalizedRatings.bangumi,
  );
  return {
    id: mediaTitleId(candidate.mediaType, candidate.tmdbId),
    tmdbId: candidate.tmdbId,
    mediaType: candidate.mediaType,
    title: candidate.title,
    originalTitle: candidate.originalTitle,
    year: candidate.year,
    overview: candidate.overview,
    posterPath: candidate.posterPath,
    backdropPath: candidate.backdropPath,
    selectedSeasonNumber: null,
    totalEpisodes: null,
    latestAiredEpisode: null,
    seasonNumbers:
      candidate.mediaType === "tv"
        ? candidate.seasons.map((season) => season.seasonNumber).sort((a, b) => a - b)
        : [],
    voteAverage: effectiveTmdbRating(candidate),
    voteCount: normalizedVoteCount(candidate.voteCount),
    ...(hasAnyRating ? { ratings: normalizedRatings } : {}),
    ...(candidate.doubanSubtitle ? { doubanSubtitle: candidate.doubanSubtitle } : {}),
    ...(typeof candidate.relevanceRank === "number" ? { relevanceRank: candidate.relevanceRank } : {}),
    ...(candidate.matchedPerson ? { matchedPerson: candidate.matchedPerson } : {}),
    ...(candidate.characterName ? { characterName: candidate.characterName } : {}),
    ...(candidate.creditRole ? { creditRole: candidate.creditRole } : {}),
    action:
      candidate.mediaType === "movie" && movieLookup
        ? // A movie tracks as a degenerate one-"episode" anchor season; once it
          // is acquired (or acquiring) it must NOT be re-requestable in search.
          // An UNRELEASED film offers 预定 (reserve) instead of 获取 (acquire).
          await actionForMovieCandidate(candidate, repository, movieLookup)
        : canRequestAction(),
  };
}

async function actionForMovieCandidate(
  candidate: MediaSearchCandidate,
  repository: WorkflowRepository,
  lookup: MovieActionLookup,
): Promise<SearchCandidateAction> {
  const trackedSeasonIdValue = movieTrackedSeasonId(candidate.tmdbId);
  const activeRun = lookup.activeMovieRunsBySeasonId.get(trackedSeasonIdValue);
  if (activeRun) {
    return {
      state: "active_workflow",
      label: "获取中",
      disabled: true,
      workflowRunId: activeRun.workflowRun.id,
    };
  }

  const unreleased = isMovieUnreleased(candidate.releaseDate, lookup.now);
  const matchingStates = (lookup.trackedStatesBySeasonId.get(trackedSeasonIdValue) ?? []).filter(
    (state) => state.episodes.length > 0,
  );
  if (matchingStates.length === 0) {
    // Not tracked yet: an unreleased film is reservable (预定), not acquirable.
    return unreleased ? reserveAction() : canRequestAction();
  }

  const primaryState = matchingStates[0]!;
  const scoped = lookup.scope === undefined ? undefined : normalizeScope(lookup.scope);
  // Merge episode ownership across all matching drive states already loaded in
  // one batch, avoiding N+1 per-candidate queries.
  let effectiveEpisodes = primaryState.episodes.map((ep) => ({
    ...ep,
    obtained: matchingStates.some((state) =>
      state.episodes.some((other) => other.episodeCode === ep.episodeCode && other.obtained),
    ),
  }));
  if (
    !effectiveEpisodes.some((episode) => episode.obtained) &&
    (scoped === undefined || scoped.connectedStorageId === null) &&
    repository.obtainedEpisodesForSeason
  ) {
    const union = await repository.obtainedEpisodesForSeason(
      trackedSeasonIdValue,
      scoped?.accountId ?? primaryState.accountId,
    );
    if (union.length > 0) {
      const obtainedCodes = new Set(union.filter((c) => c.obtained).map((c) => c.episodeCode));
      effectiveEpisodes = effectiveEpisodes.map((ep) => ({
        ...ep,
        obtained: ep.obtained || obtainedCodes.has(ep.episodeCode),
      }));
    }
  }
  const obtained = effectiveEpisodes.some((episode) => episode.obtained);
  if (unreleased && !obtained) {
    return reservedAction();
  }
  return {
    state: "already_tracked",
    label: isFullyAcquired({ season: primaryState.season, episodes: effectiveEpisodes }) ? "已获取" : "已追踪",
    disabled: true,
    workflowRunId: null,
  };
}

function isFullyAcquired(state: { season: TrackedSeason; episodes: EpisodeState[] }): boolean {
  const finished = state.season.latestAiredEpisode >= state.season.totalEpisodes;
  const airedMissing = state.episodes.some(
    (episode) => episode.airStatus === "aired" && !episode.obtained,
  );
  return finished && !airedMissing;
}

function canRequestAction(): SearchCandidateAction {
  return {
    state: "can_request",
    label: "获取",
    disabled: false,
    workflowRunId: null,
  };
}

/** Untracked unreleased movie → a 预定 (reserve) button. */
function reserveAction(): SearchCandidateAction {
  return {
    state: "can_reserve",
    label: "预定",
    disabled: false,
    workflowRunId: null,
  };
}

/** Reserved unreleased movie (tracked, awaiting release) → 已预定. */
function reservedAction(): SearchCandidateAction {
  return {
    state: "reserved",
    label: "已预定",
    disabled: true,
    workflowRunId: null,
  };
}

function mediaTitleId(mediaType: MediaSearchCandidate["mediaType"], tmdbId: number): string {
  return `tmdb_${mediaType}_${tmdbId}`;
}

function trackedSeasonId(tmdbId: number, seasonNumber: number): string {
  return `${mediaTitleId("tv", tmdbId)}_s${seasonNumber}`;
}

function movieTrackedSeasonId(tmdbId: number): string {
  return `${mediaTitleId("movie", tmdbId)}_movie`;
}
