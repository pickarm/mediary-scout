import { describe, expect, it } from "vitest";
import {
  DoubanBlockedOrAuthError,
  PostgresDoubanSyncStore,
  createDefaultDoubanWishConfig,
  maskDoubanConfig,
  mergeDoubanConfigInput,
  syncDoubanWishForAccount,
  type DoubanSyncServicePorts,
  type DoubanSyncStore,
  type DoubanTmdbMapRecord,
  type DoubanWishItem,
  type DoubanWishSyncItemRecord,
  type LibraryPresenceCheckInput,
  type LibraryPresenceResult,
  type QueryablePool,
} from "../src/douban/index.js";

function createInMemoryDoubanStore(options: {
  existingSyncedIds?: string[];
  presentKeys?: Set<string>;
} = {}): {
  store: DoubanSyncStore;
  syncItems: Map<string, DoubanWishSyncItemRecord>;
  tmdbMaps: Map<string, DoubanTmdbMapRecord>;
} {
  const syncItems = new Map<string, DoubanWishSyncItemRecord>();
  const tmdbMaps = new Map<string, DoubanTmdbMapRecord>();
  for (const id of options.existingSyncedIds ?? []) {
    syncItems.set(`acct_1:${id}`, {
      accountId: "acct_1",
      doubanId: id,
      title: `已同步-${id}`,
      year: 2024,
      mediaType: "movie",
      tmdbId: Number(id),
      seasonNumber: null,
      status: "already_in_library",
      workflowRunId: null,
      note: "已同步",
      wishedAt: "2026-09-01",
      syncedAt: "2026-10-01T00:00:00.000Z",
    });
  }

  let locked = false;
  const store: DoubanSyncStore = {
    ensureSchema: async () => {},
    tryAcquireAccountSyncLock: async () => {
      if (locked) return false;
      locked = true;
      return true;
    },
    releaseAccountSyncLock: async () => {
      locked = false;
    },
    getTmdbMap: async (doubanId) => tmdbMaps.get(doubanId) ?? null,
    upsertTmdbMap: async (entry) => {
      tmdbMaps.set(entry.doubanId, entry);
    },
    getSyncItem: async (accountId, doubanId) => syncItems.get(`${accountId}:${doubanId}`) ?? null,
    upsertSyncItem: async (item) => {
      syncItems.set(`${item.accountId}:${item.doubanId}`, item);
    },
    listSyncItems: async (accountId, opts) =>
      Array.from(syncItems.values())
        .filter((i) => i.accountId === accountId && (!opts?.status || i.status === opts.status))
        .slice(0, opts?.limit ?? 100),
    resetSyncItem: async (accountId, doubanId) => syncItems.delete(`${accountId}:${doubanId}`),
    hasRecentSyncedDoubanIds: async (accountId, ids) => {
      const hit = new Set<string>();
      for (const id of ids) {
        if (syncItems.has(`${accountId}:${id}`)) hit.add(id);
      }
      return hit;
    },
    checkLibraryPresence: async (input: LibraryPresenceCheckInput): Promise<LibraryPresenceResult> => {
      const key = `${input.mediaType}:${input.tmdbId}:${input.seasonNumber ?? ""}`;
      if (options.presentKeys?.has(key)) {
        return { exists: true, matchedBy: ["tracked_seasons"] };
      }
      return { exists: false, matchedBy: [] };
    },
  };

  return { store, syncItems, tmdbMaps };
}

describe("Douban config masking & merging", () => {
  it("never exposes cookie plaintext in masked view, preserves existing cookie on empty input, and rejects masked placeholders", () => {
    const base = mergeDoubanConfigInput(createDefaultDoubanWishConfig(), {
      enabled: true,
      cookie: 'dbcl2="8888:secret_cookie_val"; ck=xyz',
      targetStorageId: "cs_1",
    });
    expect(base.uid).toBe("8888");

    const view = maskDoubanConfig(base);
    expect(view.hasCookie).toBe(true);
    expect(JSON.stringify(view)).not.toContain("secret_cookie_val");
    expect(JSON.stringify(view)).not.toContain("xyz");

    const afterBlank = mergeDoubanConfigInput(base, { cookie: "" });
    expect(afterBlank.cookie).toBe(base.cookie);

    for (const placeholder of ["***", "***1234", "******", "•••", "•••1234"]) {
      expect(() => mergeDoubanConfigInput(base, { cookie: placeholder })).toThrow(/脱敏占位符/);
    }
  });
});

describe("PostgresDoubanSyncStore 6-table account-scoped deduplication SQL", () => {
  it("queries all 6 tables with account_id joins/filters and guards library_file_bindings via to_regclass", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const fakePool: QueryablePool = {
      connect: async () =>
        ({
          query: async () => ({ rows: [], rowCount: 0 }),
          release: () => {},
        }) as never,
      query: (async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes("AS in_tracked_seasons")) {
          return {
            rows: [
              {
                in_tracked_seasons: false,
                in_episode_states: true,
                in_episode_copies: false,
                in_workflow_runs: true,
                in_douban_items: false,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("to_regclass('public.library_file_bindings')")) {
          return { rows: [{ present: true }], rowCount: 1 };
        }
        if (sql.includes("FROM library_file_bindings")) {
          return { rows: [{ matched: true }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }) as never,
    };

    const store = new PostgresDoubanSyncStore(fakePool);
    const result = await store.checkLibraryPresence({
      accountId: "acct_alpha",
      mediaType: "tv",
      tmdbId: 66732,
      seasonNumber: 4,
      doubanId: "35490167",
    });

    expect(result.exists).toBe(true);
    expect(result.matchedBy).toEqual([
      "episode_states",
      "workflow_runs",
      "library_file_bindings",
    ]);

    const coreSql = queries.find((q) => q.sql.includes("AS in_tracked_seasons"));
    expect(coreSql).toBeDefined();
    expect(coreSql!.sql).toContain("JOIN tracked_seasons ts");
    expect(coreSql!.sql).toContain("ts.account_id = $1");
    expect(coreSql!.sql).toContain("cs.account_id = $1");
    expect(coreSql!.sql).toContain("<> 'staging_recovery'");
    expect(coreSql!.sql).toContain("('queued', 'running', 'reserved', 'succeeded')");
    expect(coreSql!.params[0]).toBe("acct_alpha");
    expect(coreSql!.params[1]).toBe("tmdb_tv_66732_s4");

    const bindingSql = queries.find((q) => q.sql.includes("FROM library_file_bindings"));
    expect(bindingSql?.params).toEqual([
      "acct_alpha",
      66732,
      ["tv", "anime"],
      "tmdb_tv_66732_s4",
    ]);
  });
});

describe("syncDoubanWishForAccount", () => {
  it("routes released movie -> queueMovie, unreleased movie -> reserveMovie, tv season -> queueTvSeason, and skips existing", async () => {
    const { store, syncItems } = createInMemoryDoubanStore({
      presentKeys: new Set(["movie:555:"]),
    });

    const queuedMovies: string[] = [];
    const reservedMovies: string[] = [];
    const queuedSeasons: Array<{ tmdbId: number; seasonNumber: number }> = [];

    const items: DoubanWishItem[] = [
      {
        doubanId: "101",
        title: "已上映电影",
        year: 2024,
        mediaTypeHint: "movie",
        wishedAt: "2026-10-05",
        url: "https://movie.douban.com/subject/101/",
        source: "h5",
      },
      {
        doubanId: "102",
        title: "未上映电影",
        year: 2027,
        mediaTypeHint: "movie",
        wishedAt: "2026-10-04",
        url: "https://movie.douban.com/subject/102/",
        source: "h5",
      },
      {
        doubanId: "103",
        title: "怪奇物语 第四季",
        year: 2022,
        mediaTypeHint: "tv",
        wishedAt: "2026-10-03",
        url: "https://movie.douban.com/subject/103/",
        source: "h5",
      },
      {
        doubanId: "104",
        title: "库内已有电影",
        year: 2020,
        mediaTypeHint: "movie",
        wishedAt: "2026-10-02",
        url: "https://movie.douban.com/subject/104/",
        source: "h5",
      },
      {
        doubanId: "105",
        title: "无匹配冷门片",
        year: 2019,
        mediaTypeHint: "unknown",
        wishedAt: "2026-10-01",
        url: "https://movie.douban.com/subject/105/",
        source: "h5",
      },
    ];

    const imdbMap: Record<string, { tmdbId: number; mediaType: "movie" | "tv"; title: string; year: number }> = {
      "101": { tmdbId: 111, mediaType: "movie", title: "已上映电影", year: 2024 },
      "102": { tmdbId: 222, mediaType: "movie", title: "未上映电影", year: 2027 },
      "103": { tmdbId: 333, mediaType: "tv", title: "怪奇物语", year: 2016 },
      "104": { tmdbId: 555, mediaType: "movie", title: "库内已有电影", year: 2020 },
    };

    const ports: DoubanSyncServicePorts = {
      client: {
        fetchWishPage: async () => ({
          items,
          total: items.length,
          hasMore: false,
          nextStart: items.length,
          source: "h5",
        }),
        fetchSubjectDetail: async (id) => ({
          doubanId: id,
          title: items.find((i) => i.doubanId === id)?.title ?? "未知",
          originalTitle: null,
          aliases: [],
          imdbId: imdbMap[id] ? `tt0000${id}` : null,
          year: imdbMap[id]?.year ?? null,
          mediaTypeHint: imdbMap[id]?.mediaType ?? "unknown",
          episodeCount: null,
          directors: [],
          actors: [],
        }),
      },
      store,
      metadataProvider: {
        findByImdbId: async (imdbId) => {
          const id = imdbId.replace("tt0000", "");
          const target = imdbMap[id];
          if (!target) return { movieResults: [], tvResults: [] };
          const cand = {
            tmdbId: target.tmdbId,
            mediaType: target.mediaType,
            title: target.title,
            originalTitle: target.title,
            year: target.year,
            overview: "",
            posterPath: null,
            backdropPath: null,
            seasons: [],
          };
          return target.mediaType === "movie"
            ? { movieResults: [cand], tvResults: [] }
            : { movieResults: [], tvResults: [cand] };
        },
      },
      searchProvider: {
        searchMedia: async () => [],
      },
      prepareMovie: async (tmdbId) => ({
        title: {
          id: `tmdb_movie_${tmdbId}`,
          tmdbId,
          type: "movie",
          title: tmdbId === 111 ? "已上映电影" : "未上映电影",
          originalTitle: "Test",
          year: tmdbId === 111 ? 2024 : 2027,
          releaseDate: tmdbId === 111 ? "2024-05-01" : "2027-08-01",
          aliases: [],
        },
        keyword: tmdbId === 111 ? "已上映电影" : "未上映电影",
      }),
      prepareTvSeason: async (tmdbId, seasonNumber) => ({
        title: {
          id: `tmdb_tv_${tmdbId}`,
          tmdbId,
          type: "tv",
          title: "怪奇物语",
          originalTitle: "Stranger Things",
          year: 2016,
          aliases: [],
        },
        season: {
          id: `tmdb_tv_${tmdbId}_s${seasonNumber}`,
          mediaTitleId: `tmdb_tv_${tmdbId}`,
          seasonNumber,
          status: "active",
          qualityPreference: "4K",
          storageDirectoryId: "",
          totalEpisodes: 9,
          latestAiredEpisode: 9,
          latestAiredSource: "metadata",
        },
        keyword: "怪奇物语",
      }),
      queueMovie: async ({ title }) => {
        queuedMovies.push(title.id);
        return { status: "queued", titleId: title.id, workflowRunId: "run_m_1" };
      },
      reserveMovie: async ({ title }) => {
        reservedMovies.push(title.id);
        return { status: "reserved", titleId: title.id, workflowRunId: "run_r_1" };
      },
      queueTvSeason: async ({ title, season }) => {
        queuedSeasons.push({ tmdbId: title.tmdbId, seasonNumber: season.seasonNumber });
        return {
          status: "queued",
          titleId: title.id,
          trackedSeasonId: season.id,
          workflowRunId: "run_tv_1",
          workflowStatus: "queued",
          notification: null,
          progress: {
            totalEpisodes: 9,
            latestAiredEpisode: 9,
            obtainedEpisodes: [],
            providerAheadEpisodes: [],
            missingAiredEpisodes: [],
          },
        };
      },
      now: () => new Date("2026-12-02T12:00:00.000Z"),
    };

    const config = mergeDoubanConfigInput(createDefaultDoubanWishConfig(), {
      enabled: true,
      authMode: "public_uid",
      uid: "u_test",
    });

    const report = await syncDoubanWishForAccount({
      accountId: "acct_1",
      config,
      ports,
    });

    expect(report.status).toBe("ok");
    expect(report.summary).toEqual({
      scanned: 5,
      queued: 2,
      reserved: 1,
      alreadyInLibrary: 1,
      unmatched: 1,
      failed: 0,
      stoppedByConsecutiveHits: false,
    });
    expect(queuedMovies).toEqual(["tmdb_movie_111"]);
    expect(reservedMovies).toEqual(["tmdb_movie_222"]);
    expect(queuedSeasons).toEqual([{ tmdbId: 333, seasonNumber: 4 }]);
    expect(syncItems.get("acct_1:105")?.status).toBe("unmatched");
  });

  it("stops pagination early after 10 consecutive existing items and enters 6h cooldown on 403/418", async () => {
    const existingIds = Array.from({ length: 10 }, (_, idx) => String(2000 + idx));
    const { store } = createInMemoryDoubanStore({ existingSyncedIds: existingIds });

    const pageStarts: number[] = [];
    const ports: DoubanSyncServicePorts = {
      client: {
        fetchWishPage: async ({ start = 0 }) => {
          pageStarts.push(start);
          if (start === 0) {
            return {
              items: existingIds.map((id) => ({
                doubanId: id,
                title: `片-${id}`,
                year: 2024,
                mediaTypeHint: "movie",
                wishedAt: "2026-09-01",
                url: `https://movie.douban.com/subject/${id}/`,
                source: "h5",
              })),
              total: 100,
              hasMore: true,
              nextStart: 10,
              source: "h5",
            };
          }
          throw new Error("should not request page 2");
        },
        fetchSubjectDetail: async () => {
          throw new Error("should not fetch detail");
        },
      },
      store,
      metadataProvider: { findByImdbId: async () => ({ movieResults: [], tvResults: [] }) },
      searchProvider: { searchMedia: async () => [] },
      prepareMovie: async () => {
        throw new Error("unused");
      },
      prepareTvSeason: async () => {
        throw new Error("unused");
      },
      queueMovie: async () => {
        throw new Error("unused");
      },
      reserveMovie: async () => {
        throw new Error("unused");
      },
      queueTvSeason: async () => {
        throw new Error("unused");
      },
      now: () => new Date("2026-12-02T12:00:00.000Z"),
    };

    const config = mergeDoubanConfigInput(createDefaultDoubanWishConfig(), {
      enabled: true,
      uid: "u_test",
    });

    const stopReport = await syncDoubanWishForAccount({
      accountId: "acct_1",
      config,
      ports,
    });
    expect(pageStarts).toEqual([0]);
    expect(stopReport.summary.stoppedByConsecutiveHits).toBe(true);

    // 测试 418 冷却与告警回调
    let alertCount = 0;
    const blockedReport = await syncDoubanWishForAccount({
      accountId: "acct_1",
      config,
      ports: {
        ...ports,
        client: {
          fetchWishPage: async () => {
            throw new DoubanBlockedOrAuthError({
              statusCode: 418,
              endpoint: "h5_wish",
              reason: "反爬拦截",
            });
          },
          fetchSubjectDetail: ports.client.fetchSubjectDetail,
        },
        onAuthOrBlocked: async (evt) => {
          alertCount += 1;
          expect(evt.statusCode).toBe(418);
          expect(evt.cooldownUntil).toBe("2026-12-02T18:00:00.000Z");
        },
      },
    });

    expect(blockedReport.status).toBe("blocked");
    expect(blockedReport.cooldownUntil).toBe("2026-12-02T18:00:00.000Z");
    expect(alertCount).toBe(1);

    const cooldownSkip = await syncDoubanWishForAccount({
      accountId: "acct_1",
      config: { ...config, cooldownUntil: blockedReport.cooldownUntil },
      ports,
    });
    expect(cooldownSkip.status).toBe("cooldown");
  });
});
