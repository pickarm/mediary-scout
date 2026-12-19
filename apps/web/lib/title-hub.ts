import {
  createTmdbMetadataProvider,
  episodeNumberFromCode,
  fetchMultiPlatformRatingsForTitle,
  getStorageBrand,
  getTrackedSeasonStatusView,
  isMovieUnreleased,
  isRegisteredStorageProvider,
  isUserVisibleWorkflowKind,
  prepareMovieTarget,
  prepareSeriesTarget,
  queueSeriesInitialization,
  queueTrackingInitialization,
  type EpisodeStatusCell,
  type MediaPlatformRatings,
  type MediaTitle,
  type PreparedMovieTarget,
  type PreparedSeriesTarget,
  type TmdbCastMember,
  type TrackedSeasonState,
} from "@media-track/workflow";
import { findDemoCandidateByTmdbId } from "./demo-candidates";
import {
  aggregateAiring,
  aggregateStateFromSeasons,
  libraryWallAiring,
  libraryWallState,
  type LibraryWallStateValue,
  type TitleAggregateState,
} from "./title-aggregate";
import { createTtlMemo } from "./series-target-memo";
import { InMemoryJsonCache, PostgresMediaSearchCache, type DurableJsonCache } from "./tmdb-cache";
import {
  ensureDemoSeeded,
  frozenDriveMessage,
  getAccountScopedSettings,
  getActiveWorkspaceScope,
  getCurrentAccountId,
  getTmdbAccesses,
  getWorkflowRepository,
  movieTargetFromTmdbId,
  postgresConnectionString,
  queueCandidateTracking,
  resolveQueueStorage,
  type CandidateTrackingRequestResult,
} from "./workflow-runtime";

export interface EpisodeDriveBadge {
  storageId: string;
  label: string;
  sizeBytes: number | null;
  quality: string | null;
}

export interface TitleHubEpisode extends EpisodeStatusCell {
  driveBadges?: EpisodeDriveBadge[];
  name?: string | null;
  airDate?: string | null;
}

export interface TitleHubSeason {
  seasonNumber: number;
  totalEpisodes: number;
  latestAiredEpisode: number;
  tracked: boolean;
  /** TrackedSeason status when tracked. */
  status: "active" | "completed" | null;
  obtainedCount: number;
  missingAiredCount: number;
  trackedSeasonId: string | null;
  episodes: TitleHubEpisode[];
}

export type { TitleAggregateState };

export interface TitleHubView {
  kind: "tv";
  tmdbId: number;
  title: string;
  originalTitle: string;
  year: number;
  overview: string;
  posterPath: string | null;
  backdropPath: string | null;
  voteAverage?: number | null;
  ratings?: MediaPlatformRatings | null;
  genreNames?: string[];
  runtime?: number | null;
  cast?: TmdbCastMember[];
  creators?: string[];
  aggregate: TitleAggregateState;
  /** Orthogonal to `aggregate`: any tracked season still airing. A partial title
   *  that is also airing shows BOTH 部分入库 and 追更中. */
  airing: boolean;
  seasons: TitleHubSeason[];
  untrackedSeasonNumbers: number[];
  /** A queued/running acquisition for this title — disables all acquire buttons. */
  acquiring: boolean;
}

/** A movie has no seasons — its detail page is a single status, not a season grid. */
export interface MovieHubView {
  kind: "movie";
  tmdbId: number;
  title: string;
  originalTitle: string;
  year: number;
  overview: string;
  posterPath: string | null;
  backdropPath: string | null;
  releaseDate: string | null;
  voteAverage?: number | null;
  ratings?: MediaPlatformRatings | null;
  genreNames?: string[];
  runtime?: number | null;
  cast?: TmdbCastMember[];
  directors?: string[];
  /** acquired=已入库, reserved=未上映已预定, acquiring=获取中, missing=已上映未获取, untracked=未追踪. */
  state: "acquired" | "reserved" | "acquiring" | "missing" | "untracked";
  acquiring: boolean;
  /** The film's file is in the library. Not the same as state "acquired": while a run
   *  of the film is queued or running (a user's replace request keeps the old file)
   *  the state reads 获取中. */
  obtained: boolean;
  /** Connected drives holding a copy of this movie (populated when obtained). */
  driveBadges?: EpisodeDriveBadge[];
}

export type DetailView = TitleHubView | MovieHubView;

const SERIES_TARGET_TTL_MS = 6 * 60 * 60 * 1000;
const RATINGS_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天
const RATINGS_MISS_CACHE_TTL_MS = 5 * 60 * 1000; // 无外部评分时 5 分钟后再试
/** A miss (unknown id, or TMDB timed out) must not be retried on the refresh
 *  that follows the load which just learned it. Short on purpose: a real
 *  outage should not hide season metadata for the success TTL. */
const SERIES_TARGET_MISS_TTL_MS = 60_000;
// L2: durable Postgres cache, so the season list + artwork survive restarts and
// the page renders from the DB instead of re-hitting TMDB on every cold load.
let durableTargetCache: DurableJsonCache | null = null;
function getDurableTargetCache(): DurableJsonCache {
  if (durableTargetCache) {
    return durableTargetCache;
  }
  // Desktop (SQLite) build has no Postgres — calling postgresConnectionString()
  // would throw, so the durable L2 degrades to an in-memory JSON cache (a lost
  // cache on restart is fine; L1 already resets per process).
  durableTargetCache = process.env.MEDIA_TRACK_SQLITE_PATH?.trim()
    ? new InMemoryJsonCache()
    : new PostgresMediaSearchCache({ connectionString: postgresConnectionString() });
  return durableTargetCache;
}

async function loadMultiPlatformRatingsWithCache(input: {
  mediaType: "movie" | "tv";
  tmdbId: number;
  title: string;
  originalTitle?: string | null;
  year?: number | null;
  imdbId?: string | null;
  tmdbVoteAverage?: number | null;
  genreNames?: readonly string[];
}): Promise<MediaPlatformRatings | null> {
  if (process.env.MEDIA_TRACK_SEARCH_PROVIDER !== "tmdb") {
    return null;
  }
  const cacheKey = `ratings-v1:${input.mediaType}:${input.tmdbId}`;
  let durable: DurableJsonCache | null = null;
  try {
    durable = getDurableTargetCache();
    const cached = await durable.getJson<MediaPlatformRatings>(cacheKey);
    if (cached) {
      return cached;
    }
  } catch {
    // 缓存不可用时直接降级尝试实时拉取评分
  }
  try {
    const ratings = await fetchMultiPlatformRatingsForTitle({
      title: input.title,
      originalTitle: input.originalTitle ?? null,
      year: input.year ?? null,
      mediaType: input.mediaType,
      imdbId: input.imdbId ?? null,
      tmdbVoteAverage: input.tmdbVoteAverage ?? null,
      ...(input.genreNames ? { genreNames: input.genreNames } : {}),
    });
    const hasExternal = Boolean(ratings.douban || ratings.imdb || ratings.bangumi);
    if (durable) {
      await durable
        .setJson(cacheKey, ratings, hasExternal ? RATINGS_CACHE_TTL_MS : RATINGS_MISS_CACHE_TTL_MS)
        .catch(() => {});
    }
    return ratings;
  } catch {
    return null;
  }
}

async function loadTargetWithCache<T>(
  cacheKey: string,
  logLabel: string,
  durable: DurableJsonCache,
  fetchTarget: () => Promise<T | null>,
): Promise<T | null> {
  const fromDb = await durable.getJson<T>(cacheKey);
  if (fromDb) return fromDb;
  let value: T | null;
  try {
    value = await fetchTarget();
  } catch {
    return null;
  }
  try {
    await durable.setJson(cacheKey, value, SERIES_TARGET_TTL_MS);
  } catch (error) {
    console.error(
      `[media-track] ${logLabel} cache write failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return value;
}

/** Live TMDB read, then a best-effort durable write. A write failure is logged
 *  and the prepared target is still returned, so the in-process memo can keep it. */
export async function loadSeriesTargetWithCache(
  tmdbId: number,
  durable: DurableJsonCache,
  fetchTarget: (tmdbId: number) => Promise<PreparedSeriesTarget | null>,
): Promise<PreparedSeriesTarget | null> {
  return loadTargetWithCache(
    `series-target:${tmdbId}`,
    `series-target(${tmdbId})`,
    durable,
    () => fetchTarget(tmdbId),
  );
}

async function loadSeriesTarget(tmdbId: number): Promise<PreparedSeriesTarget | null> {
  return loadSeriesTargetWithCache(tmdbId, getDurableTargetCache(), async (id) =>
    prepareSeriesTarget({
      tmdbId: id,
      qualityPreference: "4K",
      metadataProvider: createTmdbMetadataProvider(await getTmdbAccesses(getAccountScopedSettings(await getCurrentAccountId()))),
      includeEpisodes: true,
    }),
  );
}

async function loadMovieTarget(tmdbId: number): Promise<PreparedMovieTarget | null> {
  return loadTargetWithCache(
    `movie-target:${tmdbId}`,
    `movie-target(${tmdbId})`,
    getDurableTargetCache(),
    async () =>
      prepareMovieTarget({
        tmdbId,
        qualityPreference: "4K",
        metadataProvider: createTmdbMetadataProvider(await getTmdbAccesses(getAccountScopedSettings(await getCurrentAccountId()))),
      }),
  );
}

const seriesTargetMemo = createTtlMemo<PreparedSeriesTarget>({
  successTtlMs: SERIES_TARGET_TTL_MS,
  failureTtlMs: SERIES_TARGET_MISS_TTL_MS,
  load: loadSeriesTarget,
});

const movieTargetMemo = createTtlMemo<PreparedMovieTarget>({
  successTtlMs: SERIES_TARGET_TTL_MS,
  failureTtlMs: SERIES_TARGET_MISS_TTL_MS,
  load: loadMovieTarget,
});

async function movieTargetFor(tmdbId: number): Promise<PreparedMovieTarget | null> {
  if (process.env.MEDIA_TRACK_SEARCH_PROVIDER === "tmdb") {
    return movieTargetMemo(tmdbId);
  }
  return movieTargetFromTmdbId(tmdbId);
}

/**
 * Season metadata + artwork for a title, independent of tracking state.
 * Live TMDB when configured (cached 6h per title). A miss is remembered for a
 * minute so refresh does not wait on it again. A refetch that fails keeps the
 * last successful payload instead of blanking the season list. A durable-cache
 * write failure does not discard a live result. Demo candidates otherwise;
 * null when the title was never known.
 */
async function seriesTargetFor(tmdbId: number): Promise<PreparedSeriesTarget | null> {
  if (process.env.MEDIA_TRACK_SEARCH_PROVIDER === "tmdb") {
    return seriesTargetMemo(tmdbId);
  }

  const candidate = findDemoCandidateByTmdbId(tmdbId);
  if (!candidate || candidate.mediaType !== "tv") {
    return null;
  }
  const title: MediaTitle = {
    id: `tmdb_tv_${candidate.tmdbId}`,
    tmdbId: candidate.tmdbId,
    type: "tv",
    title: candidate.title,
    originalTitle: candidate.originalTitle,
    year: candidate.year,
    aliases:
      candidate.originalTitle && candidate.originalTitle !== candidate.title
        ? [candidate.originalTitle]
        : [],
    posterPath: candidate.posterPath,
    backdropPath: candidate.backdropPath,
    overview: candidate.overview,
  };
  return {
    title,
    seasons: candidate.seasons.map((season) => ({
      seasonNumber: season.seasonNumber,
      totalEpisodes: season.episodeCount,
      latestAiredEpisode: season.latestAiredEpisode,
    })),
    keyword: candidate.title.trim(),
  };
}

function driveBadgeLabel(provider: string | undefined, fallbackLabel?: string | null): string {
  if (fallbackLabel && fallbackLabel.trim().length > 0) {
    return fallbackLabel.trim();
  }
  if (provider && isRegisteredStorageProvider(provider)) {
    return getStorageBrand(provider).label.replace(/\s*网盘$/, "");
  }
  return provider ?? "网盘";
}

export async function getTitleHubView(tmdbId: number, storageId?: string): Promise<TitleHubView | null> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  await ensureDemoSeeded(repository);
  const target = await seriesTargetFor(tmdbId);
  // 有已知分季列表且处于单盘作用域时，按分季主键定向查库，避免无关作品全表扫描。
  const trackedStates =
    target !== null && target.seasons.length > 0 && scope.connectedStorageId !== null
      ? (
          await Promise.all(
            target.seasons.map((season) =>
              repository.getTrackedSeasonState(`tmdb_tv_${tmdbId}_s${season.seasonNumber}`, scope),
            ),
          )
        ).filter(
          (state): state is TrackedSeasonState =>
            state !== null && state.title.tmdbId === tmdbId && state.title.type !== "movie",
        )
      : (await repository.listTrackedSeasonStates(scope)).filter(
          // tv AND anime are season-shaped detail pages; only movies are excluded.
          (state) => state.title.tmdbId === tmdbId && state.title.type !== "movie",
        );
  if (trackedStates.length === 0 && target === null) {
    return null;
  }

  const storages = await repository.listConnectedStorages(scope.accountId);
  const storageMetaById = new Map(
    storages.map((s) => [s.id, { provider: s.provider, label: s.label }]),
  );

  const dbTitle = trackedStates[0]?.title;
  const meta = {
    title: dbTitle?.title ?? target?.title.title ?? `TMDB ${tmdbId}`,
    originalTitle: dbTitle?.originalTitle ?? target?.title.originalTitle ?? "",
    year: dbTitle?.year ?? target?.title.year ?? 0,
    overview: dbTitle?.overview ?? target?.title.overview ?? "",
    posterPath: dbTitle?.posterPath ?? target?.title.posterPath ?? null,
    backdropPath: dbTitle?.backdropPath ?? target?.title.backdropPath ?? null,
    voteAverage: target?.voteAverage ?? null,
    genreNames: target?.genreNames ?? [],
    runtime: target?.runtime ?? null,
    cast: target?.cast ?? [],
    creators: target?.creators ?? [],
  };

  // Deduplicate tracked states by seasonNumber: when multiple drives track the same
  // season, getTrackedSeasonStatusView with scope.connectedStorageId === null merges
  // their obtained episodes across drives via obtainedEpisodesForSeason.
  const trackedBySeason = new Map<number, (typeof trackedStates)[number]>();
  const statesBySeason = new Map<number, typeof trackedStates>();
  for (const state of trackedStates) {
    const list = statesBySeason.get(state.season.seasonNumber) ?? [];
    list.push(state);
    statesBySeason.set(state.season.seasonNumber, list);
    const prev = trackedBySeason.get(state.season.seasonNumber);
    if (!prev || state.season.latestAiredEpisode > prev.season.latestAiredEpisode) {
      trackedBySeason.set(state.season.seasonNumber, state);
    }
  }
  const seasonNumbers = [
    ...new Set([
      ...(target?.seasons.map((season) => season.seasonNumber) ?? []),
      ...trackedStates.map((state) => state.season.seasonNumber),
    ]),
  ].sort((a, b) => a - b);

  const seasons: TitleHubSeason[] = [];
  for (const seasonNumber of seasonNumbers) {
    const tracked = trackedBySeason.get(seasonNumber);
    const targetSeason = target?.seasons.find((season) => season.seasonNumber === seasonNumber);
    const episodeMetaByNumber = new Map(
      (targetSeason?.episodes ?? []).map((ep) => [ep.episodeNumber, ep]),
    );
    if (tracked) {
      const seasonGroup = statesBySeason.get(seasonNumber) ?? [tracked];
      const view = await getTrackedSeasonStatusView({
        repository,
        trackedSeasonId: tracked.season.id,
        scope,
      });
      const episodesWithBadges: TitleHubEpisode[] = (view?.episodes ?? []).map((ep) => {
        const driveBadges: EpisodeDriveBadge[] = (ep.drives ?? []).map((d) => {
          const metaInfo = storageMetaById.get(d.storageId);
          return {
            storageId: d.storageId,
            label: driveBadgeLabel(metaInfo?.provider, metaInfo?.label),
            sizeBytes: d.sizeBytes,
            quality: d.quality,
          };
        });
        const epNum = episodeNumberFromCode(ep.episodeCode);
        const epMeta = epNum !== null ? episodeMetaByNumber.get(epNum) : undefined;
        return {
          ...ep,
          ...(driveBadges.length > 0 ? { driveBadges } : {}),
          ...(epMeta ? { name: epMeta.name, airDate: epMeta.airDate } : {}),
        };
      });
      const totalEpisodes = tracked.season.totalEpisodes;
      const latestAiredEpisode = tracked.season.latestAiredEpisode;
      const airedCount = Math.min(latestAiredEpisode, totalEpisodes);
      const obtainedCount = view?.obtainedCount ?? 0;
      const allAiredObtained = totalEpisodes > 0 && latestAiredEpisode >= totalEpisodes && obtainedCount >= airedCount;
      const allCompleted = seasonGroup.every((s) => s.season.status === "completed");
      seasons.push({
        seasonNumber,
        totalEpisodes,
        latestAiredEpisode,
        tracked: true,
        status: allCompleted || allAiredObtained ? "completed" : "active",
        obtainedCount,
        missingAiredCount: view?.missingAiredCount ?? 0,
        trackedSeasonId: tracked.season.id,
        episodes: episodesWithBadges,
      });
    } else if (targetSeason) {
      seasons.push({
        seasonNumber,
        totalEpisodes: targetSeason.totalEpisodes,
        latestAiredEpisode: targetSeason.latestAiredEpisode,
        tracked: false,
        status: null,
        obtainedCount: 0,
        missingAiredCount: 0,
        trackedSeasonId: null,
        episodes: [],
      });
    }
  }

  const untrackedSeasonNumbers = seasons
    .filter((season) => !season.tracked)
    .map((season) => season.seasonNumber);
  const aggregate = aggregateStateFromSeasons(seasons);
  const airing = aggregateAiring(seasons);

  const acquiring = (await repository.listActiveWorkflowRuns(scope)).some(
    (snapshot) => snapshot.title.tmdbId === tmdbId && isUserVisibleWorkflowKind(snapshot.workflowRun.kind),
  );
  const ratings = await loadMultiPlatformRatingsWithCache({
    mediaType: "tv",
    tmdbId,
    title: meta.title,
    originalTitle: meta.originalTitle,
    year: meta.year,
    tmdbVoteAverage: meta.voteAverage,
    genreNames: meta.genreNames,
  });

  return {
    kind: "tv",
    tmdbId,
    ...meta,
    ...(ratings ? { ratings } : {}),
    aggregate,
    airing,
    seasons,
    untrackedSeasonNumbers,
    acquiring,
  };
}

/**
 * The detail entry the title page calls: a movie returns a single-status
 * MovieHubView (fixing the "没有找到这部剧" dead end for films), everything else
 * the season-shaped TitleHubView. Tracked movies resolve from the DB with no
 * TMDB round-trip; an untracked title falls through to the TV hub, then to a
 * TMDB movie lookup.
 */
export async function getDetailView(
  tmdbId: number,
  storageId?: string,
  typeHint?: "movie" | "tv" | "anime",
): Promise<DetailView | null> {
  // 明确传入 tv/anime 时直接走剧集视图，避免先做一次无关的电影查询或全表扫描。
  if (typeHint === "tv" || typeHint === "anime") {
    return getTitleHubView(tmdbId, storageId);
  }

  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  await ensureDemoSeeded(repository);
  const now = new Date().toISOString();

  const movieTrackedSeasonId = `tmdb_movie_${tmdbId}_movie`;
  const canTargetedMovieLookup =
    scope.connectedStorageId !== null || typeof repository.obtainedEpisodesForSeason === "function";
  const movieStates = canTargetedMovieLookup
    ? await repository
        .getTrackedSeasonState(movieTrackedSeasonId, scope)
        .then((state) => (state && state.title.type === "movie" ? [state] : []))
    : (await repository.listTrackedSeasonStates(scope)).filter(
        (state) => state.title.tmdbId === tmdbId && state.title.type === "movie",
      );

  if (movieStates.length > 0) {
    const movieState = movieStates[0]!;
    const [acquiring, movieTarget] = await Promise.all([
      repository
        .listActiveWorkflowRuns(scope)
        .then((runs) =>
          runs.some(
            (snapshot) =>
              snapshot.title.tmdbId === tmdbId && isUserVisibleWorkflowKind(snapshot.workflowRun.kind),
          ),
        ),
      movieTargetFor(tmdbId),
    ]);
    let obtained = movieStates.some((s) => s.episodes.some((episode) => episode.obtained));
    const driveBadges: EpisodeDriveBadge[] = [];
    if (repository.obtainedEpisodesForSeason) {
      const storages = await repository.listConnectedStorages(scope.accountId);
      const storageMetaById = new Map(
        storages.map((s) => [s.id, { provider: s.provider, label: s.label }]),
      );
      const union = await repository.obtainedEpisodesForSeason(movieState.season.id, scope.accountId);
      if (scope.connectedStorageId === null && union.some((c) => c.obtained)) {
        obtained = true;
      }
      for (const row of union) {
        if (!row.obtained) continue;
        for (const d of row.drives) {
          if (scope.connectedStorageId !== null && d.storageId !== scope.connectedStorageId) continue;
          if (driveBadges.some((b) => b.storageId === d.storageId)) continue;
          const metaInfo = storageMetaById.get(d.storageId);
          driveBadges.push({
            storageId: d.storageId,
            label: driveBadgeLabel(metaInfo?.provider, metaInfo?.label),
            sizeBytes: d.sizeBytes,
            quality: d.quality,
          });
        }
      }
    }
    const reserved = isMovieUnreleased(movieState.title.releaseDate, now);
    const state = acquiring ? "acquiring" : reserved ? "reserved" : obtained ? "acquired" : "missing";
    const ratings = await loadMultiPlatformRatingsWithCache({
      mediaType: "movie",
      tmdbId,
      title: movieState.title.title,
      originalTitle: movieState.title.originalTitle,
      year: movieState.title.year,
      imdbId: movieTarget?.imdbId ?? null,
      tmdbVoteAverage: movieTarget?.voteAverage ?? null,
      genreNames: movieTarget?.genreNames ?? [],
    });
    return movieHubViewFromTitle(
      movieState.title,
      state,
      acquiring,
      obtained,
      driveBadges,
      movieTarget,
      ratings,
    );
  }

  // Untracked title: TMDB's movie/tv id namespaces collide (movie 278 ≠ tv 278).
  // The detail page can't guess which; the card carries `typeHint`. When it says
  // movie, resolve the MOVIE namespace FIRST — otherwise the season-shaped hub's
  // TMDB tv lookup spuriously matches an unrelated show with the same numeric id.
  const untrackedMovie = async (): Promise<DetailView | null> => {
    const movieTarget = await movieTargetFor(tmdbId);
    if (!movieTarget) {
      return null;
    }
    const ratings = await loadMultiPlatformRatingsWithCache({
      mediaType: "movie",
      tmdbId,
      title: movieTarget.title.title,
      originalTitle: movieTarget.title.originalTitle,
      year: movieTarget.title.year,
      imdbId: movieTarget.imdbId ?? null,
      tmdbVoteAverage: movieTarget.voteAverage ?? null,
      genreNames: movieTarget.genreNames ?? [],
    });
    // Untracked stays untracked even if unreleased — `reserved` means tracked + waiting.
    return movieHubViewFromTitle(movieTarget.title, "untracked", false, false, undefined, movieTarget, ratings);
  };

  if (typeHint === "movie") {
    return untrackedMovie();
  }

  // Season-shaped (tv/anime) hub — same drive scope. Covers tracked tv + TMDB tv target.
  const tv = await getTitleHubView(tmdbId, storageId);
  if (tv) {
    return tv;
  }

  // Last resort: a movie known to TMDB (e.g. no typeHint).
  return untrackedMovie();
}

function movieHubViewFromTitle(
  title: MediaTitle,
  state: MovieHubView["state"],
  acquiring: boolean,
  obtained: boolean,
  driveBadges?: EpisodeDriveBadge[],
  movieTarget?: PreparedMovieTarget | null,
  ratings?: MediaPlatformRatings | null,
): MovieHubView {
  return {
    kind: "movie",
    tmdbId: title.tmdbId,
    title: title.title,
    originalTitle: title.originalTitle,
    year: title.year,
    overview: title.overview ?? "",
    posterPath: title.posterPath ?? null,
    backdropPath: title.backdropPath ?? null,
    releaseDate: title.releaseDate ?? null,
    voteAverage: movieTarget?.voteAverage ?? null,
    ...(ratings ? { ratings } : {}),
    genreNames: movieTarget?.genreNames ?? [],
    runtime: movieTarget?.runtime ?? null,
    cast: movieTarget?.cast ?? [],
    directors: movieTarget?.directors ?? [],
    state,
    acquiring,
    obtained,
    ...(driveBadges && driveBadges.length > 0 ? { driveBadges } : {}),
  };
}

export async function queueSeasonTracking(
  tmdbId: number,
  seasonNumber: number,
  storageId?: string,
): Promise<CandidateTrackingRequestResult> {
  const scope = await getActiveWorkspaceScope(storageId);
  return queueCandidateTracking(`tmdb_tv_${tmdbId}_s${seasonNumber}`, scope.connectedStorageId);
}

/**
 * "获取剩余": series initialization scoped to the seasons that have no
 * tracking state yet. Already-tracked seasons stay owned by their own
 * lifecycle (Type 3 for active ones); the reconcile step makes any
 * resource overlap harmless.
 */
export async function queueRemainingSeasons(
  tmdbId: number,
  storageId?: string,
): Promise<CandidateTrackingRequestResult> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  await ensureDemoSeeded(repository);
  const target = await seriesTargetFor(tmdbId);
  if (!target) {
    return { status: "unsupported", message: "无法获取该剧的季信息。" };
  }
  const trackedSeasonNumbers = new Set(
    (await repository.listTrackedSeasonStates(scope))
      .filter((state) => state.title.tmdbId === tmdbId && state.title.type !== "movie")
      .map((state) => state.season.seasonNumber),
  );
  const remaining = target.seasons.filter(
    (season) => !trackedSeasonNumbers.has(season.seasonNumber),
  );
  if (remaining.length === 0) {
    return {
      status: "already_tracked",
      workflowRunId: null,
      trackedSeasonId: `tmdb_tv_${tmdbId}_s${target.seasons[0]?.seasonNumber ?? 1}`,
    };
  }
  const queueWorkspace = await resolveQueueStorage(scope.accountId, scope.connectedStorageId);
  if (queueWorkspace.unknown) {
    return { status: "unsupported", message: "网盘工作区不可用（未找到或暂时无法访问），请刷新后重试。" };
  }
  if (queueWorkspace.frozen) {
    return { status: "unsupported", message: frozenDriveMessage(queueWorkspace.provider, "获取") };
  }
  const request = await queueSeriesInitialization({
    title: target.title,
    seasons: remaining,
    keyword: target.keyword,
    repository,
    accountId: scope.accountId,
    connectedStorageId: queueWorkspace.id,
  });
  return {
    status: request.status === "queued" ? "queued" : request.status,
    workflowRunId: request.workflowRunId,
    trackedSeasonId: `tmdb_tv_${tmdbId}_s${remaining[0]?.seasonNumber ?? 1}`,
  };
}

export interface LibraryWallEntry {
  tmdbId: number;
  title: string;
  year: number;
  type: "movie" | "tv" | "anime";
  posterPath: string | null;
  seasonCount: number;
  obtainedEpisodes: number;
  totalAiredEpisodes: number;
  /** Full season episode count (sum across seasons) — the "9" in 已获取/已播/共 6/6/9. */
  totalEpisodes: number;
  /** Set for an unreleased (reserved) movie; drives the 预定 badge + air date. */
  releaseDate: string | null;
  state: LibraryWallStateValue;
  /** Orthogonal to `state`: still releasing. A `partial` + `airing` card shows
   *  both ⚠️有缺集 and 追更中. */
  airing: boolean;
}

export interface LibraryTypeCounts {
  movie: number;
  tv: number;
  anime: number;
}

/** Poster-wall view of every tracked title. */
export async function getLibraryWall(storageId?: string): Promise<LibraryWallEntry[]> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  await ensureDemoSeeded(repository);
  const now = new Date().toISOString();
  const states = await repository.listTrackedSeasonStates(scope);
  const byTitle = new Map<number, typeof states>();
  for (const state of states) {
    const list = byTitle.get(state.title.tmdbId) ?? [];
    list.push(state);
    byTitle.set(state.title.tmdbId, list);
  }

  const entries: LibraryWallEntry[] = [];
  for (const [tmdbId, titleStates] of byTitle) {
    const title = titleStates[0]!.title;
    let posterPath = title.posterPath ?? null;
    if (posterPath === null) {
      // Titles tracked before artwork persistence landed: enrich lazily
      // (cached 6h); future runs persist the poster with the title itself.
      // Movies and series resolve through different TMDB endpoints — routing a
      // movie id through the series resolver 404s, leaving the card blank.
      posterPath =
        title.type === "movie"
          ? (await movieTargetFromTmdbId(tmdbId))?.title.posterPath ?? null
          : (await seriesTargetFor(tmdbId))?.title.posterPath ?? null;
    }
    let obtained = 0;
    let aired = 0;
    let total = 0;
    let anyActive = false;
    // Group by seasonNumber so a season split across multiple drives is counted once,
    // with its obtained episodes unioned across drives.
    const bySeasonNum = new Map<number, typeof titleStates>();
    for (const state of titleStates) {
      const list = bySeasonNum.get(state.season.seasonNumber) ?? [];
      list.push(state);
      bySeasonNum.set(state.season.seasonNumber, list);
    }
    for (const seasonStates of bySeasonNum.values()) {
      const primary = seasonStates.reduce((best, cur) =>
        cur.season.latestAiredEpisode > best.season.latestAiredEpisode ? cur : best,
      );
      const seasonAired = Math.min(primary.season.latestAiredEpisode, primary.season.totalEpisodes);
      aired += seasonAired;
      total += primary.season.totalEpisodes;
      const obtainedCodes = new Set<string>();
      for (const s of seasonStates) {
        for (const ep of s.episodes) {
          if (ep.obtained) obtainedCodes.add(ep.episodeCode);
        }
      }
      const seasonObtained = obtainedCodes.size;
      obtained += seasonObtained;
      const allAiredObtained =
        primary.season.totalEpisodes > 0 &&
        primary.season.latestAiredEpisode >= primary.season.totalEpisodes &&
        seasonObtained >= seasonAired;
      if (!allAiredObtained && seasonStates.some((s) => s.season.status === "active")) {
        anyActive = true;
      }
    }
    // An unreleased movie is 预定 (reserved), not 有缺集 — its anchor reads aired=1
    // but it simply hasn't come out yet.
    const unreleased = title.type === "movie" && isMovieUnreleased(title.releaseDate, now);
    entries.push({
      tmdbId,
      title: title.title,
      year: title.year,
      type: title.type,
      posterPath,
      seasonCount: bySeasonNum.size,
      obtainedEpisodes: obtained,
      totalAiredEpisodes: aired,
      totalEpisodes: total,
      releaseDate: title.releaseDate ?? null,
      state: libraryWallState({ obtained, aired, anyActive, unreleased }),
      airing: libraryWallAiring({ anyActive, unreleased }),
    });
  }
  return entries.sort((a, b) => a.title.localeCompare(b.title, "zh-Hans-CN"));
}

export interface InProgressTitle {
  tmdbId: number;
  title: string;
  year: number;
  type: "movie" | "tv" | "anime";
  posterPath: string | null;
}

/**
 * Titles with an acquisition run still queued/running — they surface in the
 * library as non-clickable "获取中" poster placeholders until the run finishes
 * and the title materializes as a real card. A replace_request run is not one:
 * its title is already in the library, and those runs queue last and pile up
 * after each sweep — the card must still open the page, where the user edits or
 * withdraws the message (design §1 G2).
 */
export async function getInProgressTitles(storageId?: string): Promise<InProgressTitle[]> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  const active = (await repository.listActiveWorkflowRuns(scope)).filter(
    (snapshot) => snapshot.workflowRun.kind !== "replace_request" && isUserVisibleWorkflowKind(snapshot.workflowRun.kind),
  );
  const byTmdb = new Map<number, InProgressTitle>();
  for (const snapshot of active) {
    const title = snapshot.title;
    if (byTmdb.has(title.tmdbId)) {
      continue;
    }
    let posterPath = title.posterPath ?? null;
    if (posterPath === null) {
      posterPath =
        title.type === "movie"
          ? (await movieTargetFromTmdbId(title.tmdbId))?.title.posterPath ?? null
          : (await seriesTargetFor(title.tmdbId))?.title.posterPath ?? null;
    }
    byTmdb.set(title.tmdbId, {
      tmdbId: title.tmdbId,
      title: title.title,
      year: title.year,
      type: title.type,
      posterPath,
    });
  }
  return [...byTmdb.values()];
}

/** Get count of each media type in the library. */
export function getLibraryTypeCounts(entries: LibraryWallEntry[]): LibraryTypeCounts {
  return {
    movie: entries.filter((entry) => entry.type === "movie").length,
    tv: entries.filter((entry) => entry.type === "tv").length,
    anime: entries.filter((entry) => entry.type === "anime").length,
  };
}
