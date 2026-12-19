import { describe, expect, it, vi } from "vitest";
import {
  createEpisodeStates,
  getSearchPageView,
  InMemoryMediaSearchCache,
  InMemoryWorkflowRepository,
  reserveMovie,
  sortSearchCandidatesByRating,
  type MediaSearchCandidate,
  type MediaSearchProvider,
  type MediaTitle,
  type TrackedSeason,
} from "../src/index.js";

const NOW = "2026-06-15T00:00:00.000Z";

function movieCandidate(releaseDate: string | null): MediaSearchCandidate {
  return {
    tmdbId: 1000,
    mediaType: "movie",
    title: "未上映大片",
    originalTitle: "Future Blockbuster",
    year: 2026,
    releaseDate,
    overview: "",
    posterPath: null,
    backdropPath: null,
    seasons: [],
  };
}

describe("getSearchPageView", () => {
  it("returns an empty search state without calling the provider when query is blank", async () => {
    const provider = countingSearchProvider([]);

    const view = await getSearchPageView({
      query: "   ",
      provider,
      cache: new InMemoryMediaSearchCache(),
      repository: new InMemoryWorkflowRepository(),
    });

    expect(provider.calls).toBe(0);
    expect(view).toMatchObject({
      query: "",
      state: "empty",
      cacheStatus: "none",
      candidates: [],
    });
  });

  it("degrades to provider_error instead of crashing when every TMDB access is unreachable (issue #134)", async () => {
    // A GFW-blocked deployment (direct TMDB AND the workers.dev proxy both
    // unreachable) makes the provider throw — the page must degrade, not 500.
    const provider: MediaSearchProvider = {
      async searchMedia() {
        throw new Error("All 1 TMDB access(es) failed: TypeError: fetch failed");
      },
    };

    const view = await getSearchPageView({
      query: "星际牛仔",
      provider,
      cache: new InMemoryMediaSearchCache(),
      repository: new InMemoryWorkflowRepository(),
    });

    expect(view).toMatchObject({
      query: "星际牛仔",
      state: "provider_error",
      cacheStatus: "miss",
      candidates: [],
    });
    expect(view.providerError).toContain("TMDB access(es) failed");
  });

  it("formats a non-Error provider throw into a readable diagnostic (not [object Object])", async () => {
    const provider: MediaSearchProvider = {
      async searchMedia() {
        throw { code: "ECONNRESET" };
      },
    };

    const view = await getSearchPageView({
      query: "翘楚",
      provider,
      cache: new InMemoryMediaSearchCache(),
      repository: new InMemoryWorkflowRepository(),
    });

    expect(view.state).toBe("provider_error");
    expect(view.providerError).toBe('{"code":"ECONNRESET"}');
  });

  it("does NOT cache a provider failure — the next search retries the provider", async () => {
    const cache = new InMemoryMediaSearchCache();
    const repository = new InMemoryWorkflowRepository();
    let fail = true;
    const provider: MediaSearchProvider = {
      async searchMedia() {
        if (fail) throw new Error("fetch failed");
        return [qiaochuCandidate()];
      },
    };

    const failed = await getSearchPageView({ query: "翘楚", provider, cache, repository });
    expect(failed.state).toBe("provider_error");

    fail = false;
    const recovered = await getSearchPageView({ query: "翘楚", provider, cache, repository });
    expect(recovered.state).toBe("ready");
    // cacheStatus "miss" proves the earlier failure was not cached as a result.
    expect(recovered.cacheStatus).toBe("miss");
    expect(recovered.candidates).toHaveLength(1);
  });

  it("still serves a warm cache when the provider is down", async () => {
    const cache = new InMemoryMediaSearchCache();
    await cache.set("翘楚", [qiaochuCandidate()]);
    const provider: MediaSearchProvider = {
      async searchMedia() {
        throw new Error("fetch failed");
      },
    };

    const view = await getSearchPageView({
      query: "翘楚",
      provider,
      cache,
      repository: new InMemoryWorkflowRepository(),
    });

    expect(view.state).toBe("ready");
    expect(view.cacheStatus).toBe("hit");
    expect(view.candidates).toHaveLength(1);
  });

  it("maps provider candidates into UI cards with requestable action state", async () => {
    const provider = countingSearchProvider([qiaochuCandidate()]);

    const view = await getSearchPageView({
      query: "翘楚",
      provider,
      cache: new InMemoryMediaSearchCache(),
      repository: new InMemoryWorkflowRepository(),
    });

    expect(provider.calls).toBe(1);
    expect(view.state).toBe("ready");
    expect(view.cacheStatus).toBe("miss");
    expect(view.candidates).toMatchObject([
      {
        // The search card is season-agnostic for TV — it does NOT pre-pick a
        // season (the user chooses via SeasonRequestMenu), so the id is the
        // show-level title id and no season is selected.
        id: "tmdb_tv_289271",
        tmdbId: 289271,
        mediaType: "tv",
        title: "翘楚",
        year: 2026,
        selectedSeasonNumber: null,
        action: {
          state: "can_request",
          label: "获取",
          disabled: false,
        },
      },
    ]);
  });

  it("keeps the TV card season-agnostic even when a season is already tracked", async () => {
    // Per-season tracked state for a TV show is surfaced by the UI's
    // SeasonRequestMenu / trackedLabel (built from listTrackedSeasonStates),
    // NOT by a card-level action. So the card must NOT collapse a multi-season
    // show into season 1's tracked state — it stays requestable & seasonless.
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await repository.saveWorkflowRunSnapshot({
      title,
      season,
      workflowRun: workflowRun(season, "succeeded"),
      episodes: createEpisodeStates({
        trackedSeasonId: season.id,
        seasonNumber: season.seasonNumber,
        totalEpisodes: season.totalEpisodes,
        latestAiredEpisode: season.latestAiredEpisode,
      }),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const view = await getSearchPageView({
      query: "翘楚",
      provider: countingSearchProvider([qiaochuCandidate()]),
      cache: new InMemoryMediaSearchCache(),
      repository,
    });

    expect(view.candidates[0]?.mediaType).toBe("tv");
    expect(view.candidates[0]?.selectedSeasonNumber).toBeNull();
    expect(view.candidates[0]?.action).toMatchObject({
      state: "can_request",
      disabled: false,
    });
  });

  it("marks an already-acquired movie as tracked so it cannot be re-requested in search", async () => {
    const repository = new InMemoryWorkflowRepository();
    const title: MediaTitle = {
      id: "tmdb_movie_872585",
      tmdbId: 872585,
      type: "movie",
      title: "奥本海默",
      originalTitle: "Oppenheimer",
      year: 2023,
      aliases: [],
    };
    const season: TrackedSeason = {
      id: "tmdb_movie_872585_movie",
      mediaTitleId: title.id,
      seasonNumber: 1,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "115_dir_movie",
      totalEpisodes: 1,
      latestAiredEpisode: 1,
      latestAiredSource: "metadata",
    };
    await repository.saveWorkflowRunSnapshot({
      title,
      season,
      workflowRun: {
        id: "run_movie",
        kind: "movie_init",
        status: "succeeded",
        trackedSeasonId: season.id,
        startedAt: "2026-06-12T00:00:00.000Z",
        finishedAt: "2026-06-12T00:02:00.000Z",
        auditEvents: [],
      },
      // An acquired movie: its single anchor episode is obtained.
      episodes: createEpisodeStates({
        trackedSeasonId: season.id,
        seasonNumber: 1,
        totalEpisodes: 1,
        latestAiredEpisode: 1,
      }).map((episode) => ({ ...episode, obtained: true })),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const view = await getSearchPageView({
      query: "奥本海默",
      provider: countingSearchProvider([oppenheimerCandidate()]),
      cache: new InMemoryMediaSearchCache(),
      repository,
    });

    // A finished, fully-obtained film reads as 已获取 (not 已追踪) — and is still
    // disabled so it can't be re-requested.
    expect(view.candidates[0]).toMatchObject({
      id: "tmdb_movie_872585",
      mediaType: "movie",
      action: { state: "already_tracked", label: "已获取", disabled: true },
    });
  });

  it("a movie obtained on one drive is still 获取-able on ANOTHER drive's workspace (tree-model scope)", async () => {
    const repository = new InMemoryWorkflowRepository();
    const title: MediaTitle = {
      id: "tmdb_movie_872585",
      tmdbId: 872585,
      type: "movie",
      title: "奥本海默",
      originalTitle: "Oppenheimer",
      year: 2023,
      aliases: [],
    };
    const season: TrackedSeason = {
      id: "tmdb_movie_872585_movie",
      mediaTitleId: title.id,
      seasonNumber: 1,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "dir_movie",
      totalEpisodes: 1,
      latestAiredEpisode: 1,
      latestAiredSource: "metadata",
    };
    // Acquired on drive A only.
    await repository.saveWorkflowRunSnapshot({
      accountId: "acct_1",
      connectedStorageId: "driveA",
      title,
      season,
      workflowRun: {
        id: "run_movie_A",
        kind: "movie_init",
        status: "succeeded",
        trackedSeasonId: season.id,
        startedAt: "2026-06-12T00:00:00.000Z",
        finishedAt: "2026-06-12T00:02:00.000Z",
        auditEvents: [],
      },
      episodes: createEpisodeStates({
        trackedSeasonId: season.id,
        seasonNumber: 1,
        totalEpisodes: 1,
        latestAiredEpisode: 1,
      }).map((episode) => ({ ...episode, obtained: true })),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    // Drive A's workspace → already obtained.
    const onA = await getSearchPageView({
      query: "奥本海默",
      provider: countingSearchProvider([oppenheimerCandidate()]),
      cache: new InMemoryMediaSearchCache(),
      repository,
      scope: { accountId: "acct_1", connectedStorageId: "driveA" },
    });
    expect(onA.candidates[0]?.action).toMatchObject({ label: "已获取", disabled: true });

    // Drive B's workspace (same account, different drive) → still acquirable.
    const onB = await getSearchPageView({
      query: "奥本海默",
      provider: countingSearchProvider([oppenheimerCandidate()]),
      cache: new InMemoryMediaSearchCache(),
      repository,
      scope: { accountId: "acct_1", connectedStorageId: "driveB" },
    });
    expect(onB.candidates[0]?.action).toMatchObject({ state: "can_request", label: "获取", disabled: false });
  });

  it("keeps the TV card season-agnostic even while a season's workflow is running", async () => {
    // A TV season mid-acquisition is already tracked, so the UI drops it from
    // untrackedSeasons and surfaces it via trackedLabel — the duplicate-request
    // guard for TV does not live in a card-level action.
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await repository.saveWorkflowRunSnapshot({
      title,
      season,
      workflowRun: workflowRun(season, "running"),
      episodes: [],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const view = await getSearchPageView({
      query: "翘楚",
      provider: countingSearchProvider([qiaochuCandidate()]),
      cache: new InMemoryMediaSearchCache(),
      repository,
    });

    expect(view.candidates[0]?.action).toMatchObject({ state: "can_request", disabled: false });
  });

  it("gates a MOVIE card on its active workflow (card-level action is the movie's button)", async () => {
    // Movies are the single-anchor case whose card-level action actually drives
    // the one acquire button — so an in-flight movie must read as 获取中.
    const repository = new InMemoryWorkflowRepository();
    const title: MediaTitle = {
      id: "tmdb_movie_872585",
      tmdbId: 872585,
      type: "movie",
      title: "奥本海默",
      originalTitle: "Oppenheimer",
      year: 2023,
      aliases: [],
    };
    const season: TrackedSeason = {
      id: "tmdb_movie_872585_movie",
      mediaTitleId: title.id,
      seasonNumber: 1,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "",
      totalEpisodes: 1,
      latestAiredEpisode: 1,
      latestAiredSource: "metadata",
    };
    await repository.saveWorkflowRunSnapshot({
      title,
      season,
      workflowRun: {
        id: "run_movie_active",
        kind: "movie_init",
        status: "running",
        trackedSeasonId: season.id,
        startedAt: "2026-06-12T00:00:00.000Z",
        finishedAt: null,
        auditEvents: [],
      },
      episodes: [],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const view = await getSearchPageView({
      query: "奥本海默",
      provider: countingSearchProvider([
        {
          tmdbId: 872585,
          mediaType: "movie",
          title: "奥本海默",
          originalTitle: "Oppenheimer",
          year: 2023,
          overview: "",
          posterPath: null,
          backdropPath: null,
          seasons: [],
        },
      ]),
      cache: new InMemoryMediaSearchCache(),
      repository,
    });

    expect(view.candidates[0]?.action).toMatchObject({
      state: "active_workflow",
      disabled: true,
      workflowRunId: "run_movie_active",
    });
  });

  it("offers 预定 (reserve), not 获取, for an UNRELEASED untracked movie", async () => {
    const view = await getSearchPageView({
      query: "未上映",
      provider: countingSearchProvider([movieCandidate("2026-12-25")]), // future
      cache: new InMemoryMediaSearchCache(),
      repository: new InMemoryWorkflowRepository(),
      now: () => NOW,
    });

    expect(view.candidates[0]?.action).toMatchObject({ state: "can_reserve", label: "预定", disabled: false });
  });

  it("still offers 获取 (acquire) for a RELEASED untracked movie", async () => {
    const view = await getSearchPageView({
      query: "已上映",
      provider: countingSearchProvider([movieCandidate("2024-01-01")]), // past
      cache: new InMemoryMediaSearchCache(),
      repository: new InMemoryWorkflowRepository(),
      now: () => NOW,
    });

    expect(view.candidates[0]?.action).toMatchObject({ state: "can_request", label: "获取", disabled: false });
  });

  it("reads as 已预定 (reserved) once an unreleased movie has been reserved", async () => {
    const repository = new InMemoryWorkflowRepository();
    await reserveMovie({
      title: {
        id: "tmdb_movie_1000",
        tmdbId: 1000,
        type: "movie",
        title: "未上映大片",
        originalTitle: "Future Blockbuster",
        year: 2026,
        releaseDate: "2026-12-25",
        aliases: [],
      },
      repository,
      createWorkflowRunId: () => "run_reserved",
      now: () => NOW,
    });

    const view = await getSearchPageView({
      query: "未上映",
      provider: countingSearchProvider([movieCandidate("2026-12-25")]),
      cache: new InMemoryMediaSearchCache(),
      repository,
      now: () => NOW,
    });

    expect(view.candidates[0]?.action).toMatchObject({ state: "reserved", label: "已预定", disabled: true });
  });

  it("serves repeated searches from cache instead of calling the provider again", async () => {
    const cache = new InMemoryMediaSearchCache();
    const provider = countingSearchProvider([qiaochuCandidate()]);
    const repository = new InMemoryWorkflowRepository();

    const first = await getSearchPageView({
      query: " 翘楚 ",
      provider,
      cache,
      repository,
    });
    const second = await getSearchPageView({
      query: "翘楚",
      provider,
      cache,
      repository,
    });

    expect(provider.calls).toBe(1);
    expect(first.cacheStatus).toBe("miss");
    expect(second.cacheStatus).toBe("hit");
    expect(second.candidates[0]?.title).toBe("翘楚");
  });

  it("batches movie action lookups without N+1 queries and preserves all 40 candidates", async () => {
    const repository = new InMemoryWorkflowRepository();
    const findActiveSpy = vi.spyOn(repository, "findActiveWorkflowRun");
    const getSeasonSpy = vi.spyOn(repository, "getTrackedSeasonState");
    const listActiveSpy = vi.spyOn(repository, "listActiveWorkflowRuns");
    const listTrackedSpy = vi.spyOn(repository, "listTrackedSeasonStates");

    // Seed 1 active movie (tmdbId 2001) and 1 acquired movie (tmdbId 2002)
    await repository.saveWorkflowRunSnapshot({
      title: {
        id: "tmdb_movie_2001",
        tmdbId: 2001,
        type: "movie",
        title: "Movie 2001",
        originalTitle: "Movie 2001",
        year: 2025,
        aliases: [],
      },
      season: {
        id: "tmdb_movie_2001_movie",
        mediaTitleId: "tmdb_movie_2001",
        seasonNumber: 1,
        status: "active",
        qualityPreference: "4K",
        storageDirectoryId: "",
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "metadata",
      },
      workflowRun: {
        id: "run_2001",
        kind: "movie_init",
        status: "running",
        trackedSeasonId: "tmdb_movie_2001_movie",
        startedAt: "2026-06-12T00:00:00.000Z",
        finishedAt: null,
        auditEvents: [],
      },
      episodes: [],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    await repository.saveWorkflowRunSnapshot({
      title: {
        id: "tmdb_movie_2002",
        tmdbId: 2002,
        type: "movie",
        title: "Movie 2002",
        originalTitle: "Movie 2002",
        year: 2024,
        aliases: [],
      },
      season: {
        id: "tmdb_movie_2002_movie",
        mediaTitleId: "tmdb_movie_2002",
        seasonNumber: 1,
        status: "completed",
        qualityPreference: "4K",
        storageDirectoryId: "dir_2002",
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "metadata",
      },
      workflowRun: {
        id: "run_2002",
        kind: "movie_init",
        status: "succeeded",
        trackedSeasonId: "tmdb_movie_2002_movie",
        startedAt: "2026-06-12T00:00:00.000Z",
        finishedAt: "2026-06-12T00:05:00.000Z",
        auditEvents: [],
      },
      episodes: createEpisodeStates({
        trackedSeasonId: "tmdb_movie_2002_movie",
        seasonNumber: 1,
        totalEpisodes: 1,
        latestAiredEpisode: 1,
      }).map((ep) => ({ ...ep, obtained: true })),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const candidates: MediaSearchCandidate[] = [
      ...Array.from({ length: 25 }, (_, idx) => ({
        tmdbId: 2001 + idx,
        mediaType: "movie" as const,
        title: `Movie ${2001 + idx}`,
        originalTitle: `Movie ${2001 + idx}`,
        year: 2025,
        releaseDate: idx === 2 ? "2026-12-25" : "2024-01-01",
        overview: "",
        posterPath: null,
        backdropPath: null,
        seasons: [],
      })),
      ...Array.from({ length: 15 }, (_, idx) => ({
        tmdbId: 3001 + idx,
        mediaType: "tv" as const,
        title: `Show ${3001 + idx}`,
        originalTitle: `Show ${3001 + idx}`,
        year: 2025,
        overview: "",
        posterPath: null,
        backdropPath: null,
        seasons: [{ seasonNumber: 1, episodeCount: 10, latestAiredEpisode: 10 }],
      })),
    ];

    const view = await getSearchPageView({
      query: "batch",
      provider: countingSearchProvider(candidates),
      cache: new InMemoryMediaSearchCache(),
      repository,
      now: () => NOW,
    });

    expect(view.candidates).toHaveLength(40);
    expect(view.candidates[0]?.action).toMatchObject({ state: "active_workflow", workflowRunId: "run_2001" });
    expect(view.candidates[1]?.action).toMatchObject({ state: "already_tracked", label: "已获取" });
    expect(view.candidates[2]?.action).toMatchObject({ state: "can_reserve", label: "预定" });
    expect(view.candidates[3]?.action).toMatchObject({ state: "can_request", label: "获取" });

    expect(findActiveSpy).not.toHaveBeenCalled();
    expect(getSeasonSpy).not.toHaveBeenCalled();
    expect(listActiveSpy).toHaveBeenCalledTimes(1);
    expect(listTrackedSpy).toHaveBeenCalledTimes(1);
  });

  it("skips repository movie queries completely when search candidates contain only TV shows", async () => {
    const repository = new InMemoryWorkflowRepository();
    const listActiveSpy = vi.spyOn(repository, "listActiveWorkflowRuns");
    const listTrackedSpy = vi.spyOn(repository, "listTrackedSeasonStates");

    const view = await getSearchPageView({
      query: "翘楚",
      provider: countingSearchProvider([qiaochuCandidate()]),
      cache: new InMemoryMediaSearchCache(),
      repository,
    });

    expect(view.candidates).toHaveLength(1);
    expect(listActiveSpy).not.toHaveBeenCalled();
    expect(listTrackedSpy).not.toHaveBeenCalled();
  });

  it("sorts search candidates by TMDB rating descending, with tie-breaking by voteCount and unrated items last", async () => {
    const raw: MediaSearchCandidate[] = [
      { tmdbId: 1, mediaType: "movie", title: "无评分甲", originalTitle: "U1", year: 2025, overview: "", posterPath: null, backdropPath: null, seasons: [], voteAverage: null },
      { tmdbId: 2, mediaType: "movie", title: "零分电影", originalTitle: "Z", year: 2025, overview: "", posterPath: null, backdropPath: null, seasons: [], voteAverage: 0, voteCount: 10 },
      { tmdbId: 3, mediaType: "tv", title: "零票剧集", originalTitle: "ZV", year: 2025, overview: "", posterPath: null, backdropPath: null, seasons: [], voteAverage: 9.8, voteCount: 0 },
      { tmdbId: 4, mediaType: "movie", title: "低分电影", originalTitle: "L", year: 2024, overview: "", posterPath: null, backdropPath: null, seasons: [], voteAverage: 6.5, voteCount: 200 },
      { tmdbId: 5, mediaType: "tv", title: "同分少票", originalTitle: "T1", year: 2023, overview: "", posterPath: null, backdropPath: null, seasons: [], voteAverage: 8.5, voteCount: 100 },
      { tmdbId: 6, mediaType: "movie", title: "同分多票", originalTitle: "T2", year: 2023, overview: "", posterPath: null, backdropPath: null, seasons: [], voteAverage: 8.5, voteCount: 500 },
      { tmdbId: 7, mediaType: "tv", title: "同分同票先", originalTitle: "T3", year: 2022, overview: "", posterPath: null, backdropPath: null, seasons: [], voteAverage: 9.0, voteCount: 300 },
      { tmdbId: 8, mediaType: "movie", title: "同分同票后", originalTitle: "T4", year: 2022, overview: "", posterPath: null, backdropPath: null, seasons: [], voteAverage: 9.0, voteCount: 300 },
      { tmdbId: 9, mediaType: "tv", title: "未设评分乙", originalTitle: "U2", year: 2021, overview: "", posterPath: null, backdropPath: null, seasons: [] },
    ];
    const originalIds = raw.map((c) => c.tmdbId);
    const sorted = sortSearchCandidatesByRating(raw);

    expect(raw.map((c) => c.tmdbId)).toEqual(originalIds);
    expect(sorted.map((c) => c.tmdbId)).toEqual([7, 8, 6, 5, 4, 1, 2, 3, 9]);

    const cache = new InMemoryMediaSearchCache();
    await cache.set("排序测试", raw);
    const view = await getSearchPageView({
      query: "排序测试",
      provider: countingSearchProvider([]),
      cache,
      repository: new InMemoryWorkflowRepository(),
    });
    expect(view.cacheStatus).toBe("hit");
    expect(view.candidates.map((c) => ({ id: c.tmdbId, voteAverage: c.voteAverage }))).toEqual([
      { id: 7, voteAverage: 9.0 },
      { id: 8, voteAverage: 9.0 },
      { id: 6, voteAverage: 8.5 },
      { id: 5, voteAverage: 8.5 },
      { id: 4, voteAverage: 6.5 },
      { id: 1, voteAverage: null },
      { id: 2, voteAverage: null },
      { id: 3, voteAverage: null },
      { id: 9, voteAverage: null },
    ]);
  });

  it("prefers searchMediaWithPeople, surfaces deduplicated matchedPeople and characterName, and preserves them on cache hits", async () => {
    const zxc = {
      id: 57607,
      name: "周星驰",
      originalName: "周星馳",
      knownForDepartment: "Acting",
      profilePath: "/zxc.jpg",
    };
    const searchMediaSpy = vi.fn(async () => []);
    const searchMediaWithPeopleSpy = vi.fn(async (): Promise<MediaSearchCandidate[]> => [
      {
        tmdbId: 11770,
        mediaType: "movie",
        title: "少林足球",
        originalTitle: "少林足球",
        year: 2001,
        overview: "",
        posterPath: null,
        backdropPath: null,
        seasons: [],
        voteAverage: 7.2,
        voteCount: 2700,
        matchedPerson: zxc,
        characterName: "星",
        creditRole: "cast",
      },
      {
        tmdbId: 21835,
        mediaType: "movie",
        title: "大话西游之大圣娶亲",
        originalTitle: "大話西遊之仙履奇緣",
        year: 1995,
        overview: "",
        posterPath: null,
        backdropPath: null,
        seasons: [],
        voteAverage: 7.8,
        voteCount: 280,
        matchedPerson: zxc,
        characterName: "至尊宝",
        creditRole: "cast",
      },
    ]);
    const cache = new InMemoryMediaSearchCache();
    const repository = new InMemoryWorkflowRepository();
    const provider: MediaSearchProvider = {
      searchMedia: searchMediaSpy,
      searchMediaWithPeople: searchMediaWithPeopleSpy,
    };

    const first = await getSearchPageView({ query: "周星驰", provider, cache, repository });
    expect(searchMediaSpy).not.toHaveBeenCalled();
    expect(searchMediaWithPeopleSpy).toHaveBeenCalledTimes(1);
    expect(first.matchedPeople).toEqual([zxc]);
    expect(first.candidates.map((c) => ({ id: c.tmdbId, characterName: c.characterName, creditRole: c.creditRole }))).toEqual([
      { id: 21835, characterName: "至尊宝", creditRole: "cast" },
      { id: 11770, characterName: "星", creditRole: "cast" },
    ]);

    const second = await getSearchPageView({ query: "周星驰", provider, cache, repository });
    expect(second.cacheStatus).toBe("hit");
    expect(second.matchedPeople).toEqual([zxc]);
    expect(second.candidates.map((c) => c.tmdbId)).toEqual([21835, 11770]);
    expect(searchMediaWithPeopleSpy).toHaveBeenCalledTimes(1);
  });
});

function countingSearchProvider(results: MediaSearchCandidate[]): MediaSearchProvider & { calls: number } {
  return {
    calls: 0,
    async searchMedia() {
      this.calls += 1;
      return results;
    },
  };
}

function qiaochuCandidate(): MediaSearchCandidate {
  return {
    tmdbId: 289271,
    mediaType: "tv",
    title: "翘楚",
    originalTitle: "翘楚",
    year: 2026,
    overview: "国产剧更新中。",
    posterPath: "/qiaochu.jpg",
    backdropPath: "/qiaochu-backdrop.jpg",
    seasons: [
      {
        seasonNumber: 1,
        episodeCount: 24,
        latestAiredEpisode: 14,
      },
    ],
  };
}

function oppenheimerCandidate(): MediaSearchCandidate {
  return {
    tmdbId: 872585,
    mediaType: "movie",
    title: "奥本海默",
    originalTitle: "Oppenheimer",
    year: 2023,
    overview: "原子弹之父的传记片。",
    posterPath: "/oppenheimer.jpg",
    backdropPath: "/oppenheimer-backdrop.jpg",
    seasons: [],
  };
}

function trackedFixture(): { title: MediaTitle; season: TrackedSeason } {
  const title: MediaTitle = {
    id: "tmdb_tv_289271",
    tmdbId: 289271,
    type: "tv",
    title: "翘楚",
    originalTitle: "翘楚",
    year: 2026,
    aliases: [],
  };
  return {
    title,
    season: {
      id: "tmdb_tv_289271_s1",
      mediaTitleId: title.id,
      seasonNumber: 1,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "115_dir_qiaochu_s1",
      totalEpisodes: 24,
      latestAiredEpisode: 14,
      latestAiredSource: "metadata",
    },
  };
}

function workflowRun(season: TrackedSeason, status: "running" | "succeeded") {
  return {
    id: "run_qiaochu",
    kind: "type2_init" as const,
    status,
    trackedSeasonId: season.id,
    startedAt: "2026-06-12T00:00:00.000Z",
    finishedAt: status === "succeeded" ? "2026-06-12T00:02:00.000Z" : null,
    auditEvents: [],
  };
}
