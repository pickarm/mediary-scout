import { describe, expect, it } from "vitest";
import {
  DoubanBlockedOrAuthError,
  parseDoubanSeasonTitle,
  resolveDoubanItemToTmdb,
  type DoubanResolverPorts,
  type DoubanTmdbMapRecord,
  type DoubanWishItem,
} from "../src/douban/index.js";

function createTestPorts(overrides: Partial<DoubanResolverPorts> = {}): {
  ports: DoubanResolverPorts;
  savedMaps: DoubanTmdbMapRecord[];
} {
  const savedMaps: DoubanTmdbMapRecord[] = [];
  const cache = new Map<string, DoubanTmdbMapRecord>();

  const ports: DoubanResolverPorts = {
    getCachedMap: async (doubanId) => cache.get(doubanId) ?? null,
    saveCachedMap: async (record) => {
      savedMaps.push(record);
      cache.set(record.doubanId, record);
    },
    fetchSubjectDetail: async (doubanId) => ({
      doubanId,
      title: "未知条目",
      originalTitle: null,
      aliases: [],
      imdbId: null,
      year: null,
      mediaTypeHint: "unknown",
      episodeCount: null,
      directors: [],
      actors: [],
    }),
    metadataProvider: {
      findByImdbId: async () => ({ movieResults: [], tvResults: [] }),
    },
    searchProvider: {
      searchMedia: async () => [],
    },
    now: () => "2026-12-02T00:00:00.000Z",
    ...overrides,
  };

  return { ports, savedMaps };
}

describe("parseDoubanSeasonTitle", () => {
  it("extracts Chinese and Arabic season numbers accurately without harming normal titles", () => {
    expect(parseDoubanSeasonTitle("《怪奇物语 第四季》")).toEqual({
      cleanTitle: "怪奇物语",
      seasonNumber: 4,
      hasExplicitSeason: true,
    });
    expect(parseDoubanSeasonTitle("黑袍纠察队 第4季")).toEqual({
      cleanTitle: "黑袍纠察队",
      seasonNumber: 4,
      hasExplicitSeason: true,
    });
    expect(parseDoubanSeasonTitle("庆余年 第二部")).toEqual({
      cleanTitle: "庆余年",
      seasonNumber: 2,
      hasExplicitSeason: true,
    });
    expect(parseDoubanSeasonTitle("The Bear Season 3")).toEqual({
      cleanTitle: "The Bear",
      seasonNumber: 3,
      hasExplicitSeason: true,
    });
    expect(parseDoubanSeasonTitle("某剧 S12")).toEqual({
      cleanTitle: "某剧",
      seasonNumber: 12,
      hasExplicitSeason: true,
    });
    expect(parseDoubanSeasonTitle("某剧 S03")).toEqual({
      cleanTitle: "某剧",
      seasonNumber: 3,
      hasExplicitSeason: true,
    });
    expect(parseDoubanSeasonTitle("某剧S03")).toEqual({
      cleanTitle: "某剧",
      seasonNumber: 3,
      hasExplicitSeason: true,
    });
    expect(parseDoubanSeasonTitle("某剧s03")).toEqual({
      cleanTitle: "某剧",
      seasonNumber: 3,
      hasExplicitSeason: true,
    });
    expect(parseDoubanSeasonTitle("PS4")).toEqual({
      cleanTitle: "PS4",
      seasonNumber: null,
      hasExplicitSeason: false,
    });
    expect(parseDoubanSeasonTitle("PS5")).toEqual({
      cleanTitle: "PS5",
      seasonNumber: null,
      hasExplicitSeason: false,
    });
    expect(parseDoubanSeasonTitle("MS08")).toEqual({
      cleanTitle: "MS08",
      seasonNumber: null,
      hasExplicitSeason: false,
    });
    expect(parseDoubanSeasonTitle("IOS18")).toEqual({
      cleanTitle: "IOS18",
      seasonNumber: null,
      hasExplicitSeason: false,
    });
    expect(parseDoubanSeasonTitle("进击的巨人 最终季 Part 2")).toEqual({
      cleanTitle: "进击的巨人",
      seasonNumber: null,
      hasExplicitSeason: false,
    });
    expect(parseDoubanSeasonTitle("进击的巨人 最终季 Part II")).toEqual({
      cleanTitle: "进击的巨人",
      seasonNumber: null,
      hasExplicitSeason: false,
    });
    expect(parseDoubanSeasonTitle("某剧 第二季 Part II")).toEqual({
      cleanTitle: "某剧",
      seasonNumber: 2,
      hasExplicitSeason: true,
    });
    expect(parseDoubanSeasonTitle("某剧 Season 2 Part II")).toEqual({
      cleanTitle: "某剧",
      seasonNumber: 2,
      hasExplicitSeason: true,
    });
    expect(parseDoubanSeasonTitle("沙丘2")).toEqual({
      cleanTitle: "沙丘2",
      seasonNumber: null,
      hasExplicitSeason: false,
    });
    expect(parseDoubanSeasonTitle("进击的巨人 最终季")).toEqual({
      cleanTitle: "进击的巨人",
      seasonNumber: null,
      hasExplicitSeason: false,
    });
    expect(parseDoubanSeasonTitle("第11号房间")).toEqual({
      cleanTitle: "第11号房间",
      seasonNumber: null,
      hasExplicitSeason: false,
    });
    expect(parseDoubanSeasonTitle("第1季")).toEqual({
      cleanTitle: "第1季",
      seasonNumber: null,
      hasExplicitSeason: false,
    });
    expect(parseDoubanSeasonTitle("十二怒汉")).toEqual({
      cleanTitle: "十二怒汉",
      seasonNumber: null,
      hasExplicitSeason: false,
    });
    expect(parseDoubanSeasonTitle("星际穿越")).toEqual({
      cleanTitle: "星际穿越",
      seasonNumber: null,
      hasExplicitSeason: false,
    });
  });
});

describe("resolveDoubanItemToTmdb 3-tier funnel", () => {
  const wishBase: DoubanWishItem = {
    doubanId: "35490167",
    title: "怪奇物语 第四季",
    year: 2022,
    mediaTypeHint: "tv",
    wishedAt: "2026-10-01",
    url: "https://movie.douban.com/subject/35490167/",
    source: "h5",
  };

  it("hits tier 1 local douban_tmdb_map cache first without calling detail or TMDB", async () => {
    let detailCalled = false;
    const { ports } = createTestPorts({
      getCachedMap: async () => ({
        doubanId: "35490167",
        imdbId: "tt4574334",
        mediaType: "tv",
        tmdbId: 66732,
        seasonNumber: 4,
        title: "怪奇物语",
        year: 2016,
        confidence: "imdb",
        updatedAt: "2026-11-01T00:00:00.000Z",
      }),
      fetchSubjectDetail: async () => {
        detailCalled = true;
        throw new Error("should not fetch detail");
      },
    });

    const result = await resolveDoubanItemToTmdb(wishBase, ports);
    expect(detailCalled).toBe(false);
    expect(result).toMatchObject({
      status: "matched",
      tmdbId: 66732,
      mediaType: "tv",
      seasonNumber: 4,
      confidence: "cache",
      fromCache: true,
    });
  });

  it("hits tier 2 IMDb lookup when cache misses and persists to douban_tmdb_map", async () => {
    const { ports, savedMaps } = createTestPorts({
      fetchSubjectDetail: async (id) => ({
        doubanId: id,
        title: "怪奇物语 第四季",
        originalTitle: "Stranger Things",
        aliases: [],
        imdbId: "tt4574334",
        year: 2022,
        mediaTypeHint: "tv",
        episodeCount: 9,
        directors: [],
        actors: [],
      }),
      metadataProvider: {
        findByImdbId: async (imdbId) => {
          expect(imdbId).toBe("tt4574334");
          return {
            movieResults: [],
            tvResults: [
              {
                tmdbId: 66732,
                mediaType: "tv",
                title: "怪奇物语",
                originalTitle: "Stranger Things",
                year: 2016,
                overview: "",
                posterPath: null,
                backdropPath: null,
                seasons: [],
              },
            ],
          };
        },
      },
    });

    const result = await resolveDoubanItemToTmdb(wishBase, ports);
    expect(result).toMatchObject({
      status: "matched",
      tmdbId: 66732,
      mediaType: "tv",
      seasonNumber: 4,
      confidence: "imdb",
      fromCache: false,
    });
    expect(savedMaps).toHaveLength(1);
    expect(savedMaps[0]).toMatchObject({
      doubanId: "35490167",
      tmdbId: 66732,
      seasonNumber: 4,
      confidence: "imdb",
    });
  });

  it("falls back to tier 3 weighted search scoring and AI disambiguation, or returns unmatched", async () => {
    const searchedQueries: string[] = [];
    const { ports, savedMaps } = createTestPorts({
      fetchSubjectDetail: async (id) => ({
        doubanId: id,
        title: "沙丘2",
        originalTitle: "Dune: Part Two",
        aliases: ["沙丘II"],
        imdbId: null,
        year: 2024,
        mediaTypeHint: "movie",
        episodeCount: null,
        directors: [],
        actors: [],
      }),
      searchProvider: {
        searchMedia: async ({ query }) => {
          searchedQueries.push(query);
          return [
            {
              tmdbId: 693134,
              mediaType: "movie",
              title: "沙丘2",
              originalTitle: "Dune: Part Two",
              year: 2024,
              releaseDate: "2024-03-01",
              overview: "",
              posterPath: null,
              backdropPath: null,
              seasons: [],
            },
            {
              tmdbId: 438631,
              mediaType: "movie",
              title: "沙丘",
              originalTitle: "Dune",
              year: 2021,
              releaseDate: "2021-10-22",
              overview: "",
              posterPath: null,
              backdropPath: null,
              seasons: [],
            },
          ];
        },
      },
    });

    const dune2: DoubanWishItem = {
      doubanId: "30181230",
      title: "沙丘2",
      year: 2024,
      mediaTypeHint: "movie",
      wishedAt: "2026-10-02",
      url: "https://movie.douban.com/subject/30181230/",
      source: "h5",
    };

    const exactRes = await resolveDoubanItemToTmdb(dune2, ports);
    expect(searchedQueries).toContain("沙丘2");
    expect(exactRes).toMatchObject({
      status: "matched",
      tmdbId: 693134,
      mediaType: "movie",
      confidence: "exact",
    });

    // 同名同年份多候选歧义 → 调 AI 消歧；若 AI 返回 null 则标 unmatched 绝不盲目入队
    const ambiguousItem: DoubanWishItem = {
      doubanId: "9990001",
      title: "神秘同名作品",
      year: 2025,
      mediaTypeHint: "unknown",
      wishedAt: "2026-10-03",
      url: "https://movie.douban.com/subject/9990001/",
      source: "h5",
    };

    const { ports: aiPorts, savedMaps: aiSaved } = createTestPorts({
      searchProvider: {
        searchMedia: async () => [
          {
            tmdbId: 111,
            mediaType: "movie",
            title: "神秘同名作品",
            originalTitle: "Mystery A",
            year: 2025,
            overview: "版本A",
            posterPath: null,
            backdropPath: null,
            seasons: [],
          },
          {
            tmdbId: 222,
            mediaType: "tv",
            title: "神秘同名作品",
            originalTitle: "Mystery B",
            year: 2025,
            overview: "版本B",
            posterPath: null,
            backdropPath: null,
            seasons: [],
          },
        ],
      },
      disambiguateWithAi: async () => ({ tmdbId: 222, mediaType: "tv" }),
    });

    const aiRes = await resolveDoubanItemToTmdb(ambiguousItem, aiPorts);
    expect(aiRes).toMatchObject({
      status: "matched",
      tmdbId: 222,
      mediaType: "tv",
      confidence: "ai",
    });
    expect(aiSaved).toHaveLength(1);

    const { ports: unmatchedPorts, savedMaps: unmatchedSaved } = createTestPorts({
      searchProvider: {
        searchMedia: async () => [
          {
            tmdbId: 111,
            mediaType: "movie",
            title: "神秘同名作品",
            originalTitle: "Mystery A",
            year: 2025,
            overview: "",
            posterPath: null,
            backdropPath: null,
            seasons: [],
          },
          {
            tmdbId: 222,
            mediaType: "tv",
            title: "神秘同名作品",
            originalTitle: "Mystery B",
            year: 2025,
            overview: "",
            posterPath: null,
            backdropPath: null,
            seasons: [],
          },
        ],
      },
      disambiguateWithAi: async () => null,
    });

    const unmatchedRes = await resolveDoubanItemToTmdb(ambiguousItem, unmatchedPorts);
    expect(unmatchedRes.status).toBe("unmatched");
    expect(unmatchedSaved).toHaveLength(0);
    expect(savedMaps).toHaveLength(1);
  });

  it("propagates DoubanBlockedOrAuthError instead of swallowing it", async () => {
    const { ports } = createTestPorts({
      fetchSubjectDetail: async () => {
        throw new DoubanBlockedOrAuthError({
          statusCode: 418,
          endpoint: "subject/123",
          reason: "触发反爬",
        });
      },
    });

    await expect(resolveDoubanItemToTmdb(wishBase, ports)).rejects.toBeInstanceOf(
      DoubanBlockedOrAuthError,
    );
  });

  it("blocks high-confidence auto-match when year differs by >= 3 years even for single exact-title candidate", async () => {
    const { ports, savedMaps } = createTestPorts({
      fetchSubjectDetail: async (id) => ({
        doubanId: id,
        title: "同名翻拍电影",
        originalTitle: "Remake Film",
        aliases: [],
        imdbId: null,
        year: 2024,
        mediaTypeHint: "movie",
        episodeCount: null,
        directors: [],
        actors: [],
      }),
      searchProvider: {
        searchMedia: async () => [
          {
            tmdbId: 88001,
            mediaType: "movie",
            title: "同名翻拍电影",
            originalTitle: "Remake Film",
            year: 2021,
            overview: "",
            posterPath: null,
            backdropPath: null,
            seasons: [],
          },
        ],
      },
    });

    const res3YearsApart = await resolveDoubanItemToTmdb(
      {
        doubanId: "880010",
        title: "同名翻拍电影",
        year: 2024,
        mediaTypeHint: "movie",
        wishedAt: "2026-10-01",
        url: "https://movie.douban.com/subject/880010/",
        source: "h5",
      },
      ports,
    );

    expect(res3YearsApart.status).toBe("unmatched");
    if (res3YearsApart.status === "unmatched") {
      expect(res3YearsApart.reason).toContain("年份");
    }
    expect(savedMaps).toHaveLength(0);

    // 对照：年份仅相差 2 年（2024 vs 2022）同名同类型单一候选仍允许高置信匹配
    const { ports: twoYearsPorts } = createTestPorts({
      fetchSubjectDetail: async (id) => ({
        doubanId: id,
        title: "同名作品",
        originalTitle: "Same Film",
        aliases: [],
        imdbId: null,
        year: 2024,
        mediaTypeHint: "movie",
        episodeCount: null,
        directors: [],
        actors: [],
      }),
      searchProvider: {
        searchMedia: async () => [
          {
            tmdbId: 88002,
            mediaType: "movie",
            title: "同名作品",
            originalTitle: "Same Film",
            year: 2022,
            overview: "",
            posterPath: null,
            backdropPath: null,
            seasons: [],
          },
        ],
      },
    });
    const res2YearsApart = await resolveDoubanItemToTmdb(
      {
        doubanId: "880011",
        title: "同名作品",
        year: 2024,
        mediaTypeHint: "movie",
        wishedAt: "2026-10-01",
        url: "https://movie.douban.com/subject/880011/",
        source: "h5",
      },
      twoYearsPorts,
    );
    expect(res2YearsApart).toMatchObject({
      status: "matched",
      tmdbId: 88002,
      confidence: "exact",
    });
  });

  it("preserves clean item title and stripped originalTitle in tier 3 queries when detail title is mixed", async () => {
    const queriedTerms: string[] = [];
    const { ports } = createTestPorts({
      fetchSubjectDetail: async (id) => ({
        doubanId: id,
        title: "怪奇物语 第四季 Stranger Things Season 4",
        originalTitle: null,
        aliases: [],
        imdbId: null,
        year: 2022,
        mediaTypeHint: "tv",
        episodeCount: 9,
        directors: [],
        actors: [],
      }),
      searchProvider: {
        searchMedia: async ({ query }) => {
          queriedTerms.push(query);
          if (query === "怪奇物语") {
            return [
              {
                tmdbId: 66732,
                mediaType: "tv",
                title: "怪奇物语",
                originalTitle: "Stranger Things",
                year: 2022,
                overview: "",
                posterPath: null,
                backdropPath: null,
                seasons: [],
              },
            ];
          }
          return [];
        },
      },
    });

    const result = await resolveDoubanItemToTmdb(wishBase, ports);
    expect(queriedTerms).toContain("怪奇物语");
    expect(result).toMatchObject({
      status: "matched",
      tmdbId: 66732,
      mediaType: "tv",
      seasonNumber: 4,
    });

    // 同时验证存在 originalTitle 时会把剥离季号后的英文原名加入 queries 并在中文搜空时命中
    const queriedWithOriginal: string[] = [];
    const { ports: originalPorts } = createTestPorts({
      fetchSubjectDetail: async (id) => ({
        doubanId: id,
        title: "怪奇物语 第四季",
        originalTitle: "Stranger Things Season 4",
        aliases: [],
        imdbId: null,
        year: 2022,
        mediaTypeHint: "tv",
        episodeCount: 9,
        directors: [],
        actors: [],
      }),
      searchProvider: {
        searchMedia: async ({ query }) => {
          queriedWithOriginal.push(query);
          if (query === "Stranger Things") {
            return [
              {
                tmdbId: 66732,
                mediaType: "tv",
                title: "怪奇物语",
                originalTitle: "Stranger Things",
                year: 2022,
                overview: "",
                posterPath: null,
                backdropPath: null,
                seasons: [],
              },
            ];
          }
          return [];
        },
      },
    });

    const resViaOriginal = await resolveDoubanItemToTmdb(wishBase, originalPorts);
    expect(queriedWithOriginal).toEqual(["怪奇物语", "Stranger Things"]);
    expect(resViaOriginal).toMatchObject({
      status: "matched",
      tmdbId: 66732,
      mediaType: "tv",
      seasonNumber: 4,
    });
  });

  it("falls back safely to unmatched when injected disambiguateWithAi throws an error", async () => {
    const { ports, savedMaps } = createTestPorts({
      searchProvider: {
        searchMedia: async () => [
          {
            tmdbId: 111,
            mediaType: "movie",
            title: "神秘同名作品",
            originalTitle: "Mystery A",
            year: 2025,
            overview: "",
            posterPath: null,
            backdropPath: null,
            seasons: [],
          },
          {
            tmdbId: 222,
            mediaType: "tv",
            title: "神秘同名作品",
            originalTitle: "Mystery B",
            year: 2025,
            overview: "",
            posterPath: null,
            backdropPath: null,
            seasons: [],
          },
        ],
      },
      disambiguateWithAi: async () => {
        throw new Error("AI service timeout");
      },
    });

    const result = await resolveDoubanItemToTmdb(
      {
        doubanId: "9990009",
        title: "神秘同名作品",
        year: 2025,
        mediaTypeHint: "unknown",
        wishedAt: "2026-10-03",
        url: "https://movie.douban.com/subject/9990009/",
        source: "h5",
      },
      ports,
    );

    expect(result.status).toBe("unmatched");
    expect(savedMaps).toHaveLength(0);
  });
});
