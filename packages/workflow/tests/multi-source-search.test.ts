import { describe, expect, it, vi } from "vitest";
import {
  computeCompositeRating,
  fetchImdbRatingsByIds,
  MultiSourceSearchProvider,
  parseSearchQuery,
  searchBangumiSubjects,
  searchDoubanFrodoMedia,
  searchImdbRatingsByTerms,
  sortSearchCandidates,
  type MediaSearchCandidate,
} from "../src/index.js";

function makeCandidate(
  over: Partial<MediaSearchCandidate> & { tmdbId: number; mediaType: "movie" | "tv"; title: string },
): MediaSearchCandidate {
  return {
    originalTitle: over.title,
    year: 2020,
    overview: "",
    posterPath: "/poster.jpg",
    backdropPath: null,
    seasons: [],
    ...over,
  };
}

describe("parseSearchQuery", () => {
  it("识别常规片名、年份、季号、类型修饰与 IMDb 编号", () => {
    expect(parseSearchQuery("狂飙 2023")).toMatchObject({
      coreQuery: "狂飙",
      yearHint: 2023,
      seasonHint: null,
      mediaTypeHint: null,
      imdbId: null,
    });

    // 纯数字片名不得被年份解析掏空
    expect(parseSearchQuery("2012")).toMatchObject({
      coreQuery: "2012",
      yearHint: null,
      imdbId: null,
    });
    expect(parseSearchQuery("1917")).toMatchObject({
      coreQuery: "1917",
      yearHint: null,
      imdbId: null,
    });

    expect(parseSearchQuery("庆余年 第二季")).toMatchObject({
      coreQuery: "庆余年",
      seasonHint: 2,
    });

    expect(parseSearchQuery("狂飙 电视剧")).toMatchObject({
      coreQuery: "狂飙",
      mediaTypeHint: "tv",
    });

    expect(parseSearchQuery("TT0903747")).toMatchObject({
      imdbId: "tt0903747",
    });
  });
});

describe("免 Key 辅助数据源客户端", () => {
  it("豆瓣 Frodo 携带签名参数、过滤非影视条目并在 418 风控时静默降级", async () => {
    let seenUrl = "";
    const okFetch = vi.fn(async (input: string | URL | Request) => {
      seenUrl = String(input);
      return new Response(
        JSON.stringify({
          items: [
            {
              type_name: "电视剧",
              target: {
                id: "35465232",
                type: "tv",
                title: "狂飙",
                year: "2023",
                rating: { value: 8.5, count: 1079000 },
                card_subtitle: "2023 / 中国大陆 / 剧情 犯罪",
              },
            },
            {
              type_name: "图书",
              target: {
                id: "123",
                type: "book",
                title: "狂飙图书",
                rating: { value: 9.0, count: 500 },
              },
            },
            {
              type_name: "豆列",
              target: {
                id: "456",
                type: "doulist",
                title: "高分神剧",
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const items = await searchDoubanFrodoMedia({
      query: "狂飙",
      fetchImpl: okFetch,
      now: new Date("2026-12-20T00:00:00Z"),
    });

    expect(seenUrl).toContain("frodo.douban.com/api/v2/search/movie");
    expect(seenUrl).toContain("apiKey=0dad551ec0f84ed02907ff5c42e8ec70");
    expect(seenUrl).toContain("os_rom=android");
    expect(seenUrl).toContain("_ts=20261220");
    expect(seenUrl).toContain("_sig=");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "35465232",
      mediaType: "tv",
      title: "狂飙",
      rating: 8.5,
      ratingCount: 1079000,
    });

    const blockedFetch = vi.fn(async () => new Response("rate limited", { status: 418 })) as unknown as typeof fetch;
    await expect(searchDoubanFrodoMedia({ query: "狂飙", fetchImpl: blockedFetch })).resolves.toEqual([]);
  });

  it("Bangumi 正常解析动画评分并在故障时静默返回空数组", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: 55770,
              name: "進撃の巨人",
              name_cn: "进击的巨人",
              date: "2013-04-07",
              rating: { score: 8.2, total: 32454 },
            },
          ],
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const list = await searchBangumiSubjects({ query: "进击的巨人", fetchImpl });
    expect(list).toEqual([
      {
        id: 55770,
        title: "进击的巨人",
        originalTitle: "進撃の巨人",
        year: 2013,
        rating: 8.2,
        ratingCount: 32454,
        url: "https://bgm.tv/subject/55770",
      },
    ]);

    const errFetch = vi.fn(async () => {
      throw new Error("timeout");
    }) as unknown as typeof fetch;
    await expect(searchBangumiSubjects({ query: "进击的巨人", fetchImpl: errFetch })).resolves.toEqual([]);
  });

  it("IMDb 通过 suggestion + 批量 GraphQL 解析评分并在报错时降级", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("sg.media-imdb.com/suggestion")) {
        return new Response(JSON.stringify({ d: [{ id: "tt0903747" }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          data: {
            titles: [
              {
                id: "tt0903747",
                titleText: { text: "Breaking Bad" },
                originalTitleText: { text: "Breaking Bad" },
                releaseYear: { year: 2008 },
                titleType: { id: "tvSeries" },
                ratingsSummary: { aggregateRating: 9.5, voteCount: 2716889 },
              },
            ],
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const fromIds = await fetchImdbRatingsByIds({ ids: ["tt0903747"], fetchImpl });
    expect(fromIds[0]).toMatchObject({
      id: "tt0903747",
      mediaType: "tv",
      rating: 9.5,
      ratingCount: 2716889,
    });

    const fromTerms = await searchImdbRatingsByTerms({ terms: ["Breaking Bad"], fetchImpl });
    expect(fromTerms).toHaveLength(1);
    expect(fromTerms[0]?.id).toBe("tt0903747");

    const badFetch = vi.fn(async () => new Response("err", { status: 500 })) as unknown as typeof fetch;
    await expect(fetchImdbRatingsByIds({ ids: ["tt0903747"], fetchImpl: badFetch })).resolves.toEqual([]);
  });
});

describe("MultiSourceSearchProvider", () => {
  it("跨四源融合同一动画评分、剧集分季年份容差并优先主季高票代表分", async () => {
    const provider = new MultiSourceSearchProvider({
      tmdbProvider: {
        searchMedia: async () => [],
        searchMediaWithPeople: async () => [
          makeCandidate({
            tmdbId: 1429,
            mediaType: "tv",
            title: "进击的巨人",
            originalTitle: "進撃の巨人",
            year: 2013,
            voteAverage: 8.7,
            voteCount: 6500,
          }),
        ],
      },
      searchDouban: async () => [
        {
          id: "26323794",
          mediaType: "tv",
          title: "进击的巨人 最终季",
          cleanTitle: "进击的巨人",
          seasonNumber: 4,
          year: 2020,
          rating: 9.2,
          ratingCount: 30000,
          subtitle: "2020 / 日本 / 动画",
          url: "https://movie.douban.com/subject/26323794/",
        },
        {
          id: "10777687",
          mediaType: "tv",
          title: "进击的巨人 第一季",
          cleanTitle: "进击的巨人",
          seasonNumber: 1,
          year: 2013,
          rating: 9.4,
          ratingCount: 198000,
          subtitle: "2013 / 日本 / 动画",
          url: "https://movie.douban.com/subject/10777687/",
        },
      ],
      searchBangumi: async () => [
        {
          id: 55770,
          title: "进击的巨人",
          originalTitle: "進撃の巨人",
          year: 2013,
          rating: 8.2,
          ratingCount: 32454,
          url: "https://bgm.tv/subject/55770",
        },
      ],
      searchImdb: async () => [
        {
          id: "tt2560140",
          title: "Attack on Titan",
          originalTitle: "Shingeki no kyojin",
          year: 2013,
          mediaType: "tv",
          rating: 9.1,
          ratingCount: 540000,
          url: "https://www.imdb.com/title/tt2560140/",
        },
      ],
    });

    const results = await provider.searchMediaWithPeople({ query: "进击的巨人" });
    expect(results).toHaveLength(1);
    expect(results[0]?.ratings?.douban).toMatchObject({ score: 9.4, votes: 198000 });
    expect(results[0]?.ratings?.bangumi).toMatchObject({ score: 8.2, votes: 32454 });
    expect(results[0]?.ratings?.tmdb).toMatchObject({ score: 8.7, votes: 6500 });
    // 此处 IMDb 标题 Shingeki no kyojin 与 進撃の巨人 不同，不误匹配
    expect(results[0]?.doubanSubtitle).toBe("2013 / 日本 / 动画");
  });

  it("豆瓣独家高分条目自动反查 TMDB 补漏并贴上豆瓣评分", async () => {
    const provider = new MultiSourceSearchProvider({
      tmdbProvider: {
        searchMedia: async ({ query }) =>
          query === "狂飙"
            ? [
                makeCandidate({
                  tmdbId: 210733,
                  mediaType: "tv",
                  title: "狂飙",
                  year: 2023,
                  voteAverage: 8.2,
                  voteCount: 400,
                }),
              ]
            : [],
        searchMediaWithPeople: async () => [
          makeCandidate({
            tmdbId: 999,
            mediaType: "movie",
            title: "其他影片",
            year: 2022,
            voteAverage: 6.1,
            voteCount: 50,
          }),
        ],
      },
      searchDouban: async () => [
        {
          id: "35465232",
          mediaType: "tv",
          title: "狂飙",
          cleanTitle: "狂飙",
          seasonNumber: null,
          year: 2023,
          rating: 8.5,
          ratingCount: 1079000,
          subtitle: "2023 / 中国大陆 / 犯罪",
          url: "https://movie.douban.com/subject/35465232/",
        },
      ],
      searchBangumi: async () => [],
      searchImdb: async () => [],
    });

    const results = await provider.searchMediaWithPeople({ query: "狂飙" });
    expect(results.map((r) => r.tmdbId)).toEqual([999, 210733]);
    expect(results.find((r) => r.tmdbId === 210733)?.ratings?.douban).toMatchObject({
      score: 8.5,
      votes: 1079000,
    });
  });

  it("IMDb 编号直达返回融合 IMDb + TMDB + 豆瓣评分的精确条目", async () => {
    const provider = new MultiSourceSearchProvider({
      tmdbProvider: {
        searchMedia: async () => [],
        findByImdbId: async (id) =>
          id === "tt0903747"
            ? [
                makeCandidate({
                  tmdbId: 1396,
                  mediaType: "tv",
                  title: "绝命毒师",
                  originalTitle: "Breaking Bad",
                  year: 2008,
                  voteAverage: 8.9,
                  voteCount: 14500,
                }),
              ]
            : [],
      },
      fetchImdbByIds: async () => [
        {
          id: "tt0903747",
          title: "Breaking Bad",
          originalTitle: "Breaking Bad",
          year: 2008,
          mediaType: "tv",
          rating: 9.5,
          ratingCount: 2716889,
          url: "https://www.imdb.com/title/tt0903747/",
        },
      ],
      searchDouban: async () => [
        {
          id: "2373195",
          mediaType: "tv",
          title: "绝命毒师 第一季",
          cleanTitle: "绝命毒师",
          seasonNumber: 1,
          year: 2008,
          rating: 9.1,
          ratingCount: 280000,
          subtitle: "2008 / 美国 / 犯罪",
          url: "https://movie.douban.com/subject/2373195/",
        },
      ],
      searchBangumi: async () => [],
    });

    const results = await provider.searchMediaWithPeople({ query: "tt0903747" });
    expect(results).toHaveLength(1);
    expect(results[0]?.ratings).toMatchObject({
      tmdb: { score: 8.9, votes: 14500 },
      imdb: { score: 9.5, votes: 2716889 },
      douban: { score: 9.1, votes: 280000 },
    });

    // 中日原名与 IMDb 英文名不一致时，直达分支仍须直接绑定 IMDb 评分
    const jpProvider = new MultiSourceSearchProvider({
      tmdbProvider: {
        searchMedia: async () => [],
        findByImdbId: async () => [
          makeCandidate({
            tmdbId: 1429,
            mediaType: "tv",
            title: "进击的巨人",
            originalTitle: "進撃の巨人",
            year: 2013,
            voteAverage: 8.7,
            voteCount: 6500,
          }),
        ],
      },
      fetchImdbByIds: async () => [
        {
          id: "tt2560140",
          title: "Attack on Titan",
          originalTitle: "Shingeki no kyojin",
          year: 2013,
          mediaType: "tv",
          rating: 9.1,
          ratingCount: 540000,
          url: "https://www.imdb.com/title/tt2560140/",
        },
      ],
      searchDouban: async () => [],
      searchBangumi: async () => [],
    });
    const jpResults = await jpProvider.searchMediaWithPeople({ query: "tt2560140" });
    expect(jpResults[0]?.ratings?.imdb).toMatchObject({ score: 9.1, votes: 540000 });
  });

  it("全部辅助源异常时仍正常返回 TMDB 主结果不抛错", async () => {
    const provider = new MultiSourceSearchProvider({
      tmdbProvider: {
        searchMedia: async () => [],
        searchMediaWithPeople: async () => [
          makeCandidate({
            tmdbId: 872585,
            mediaType: "movie",
            title: "奥本海默",
            originalTitle: "Oppenheimer",
            year: 2023,
            voteAverage: 8.1,
            voteCount: 9500,
          }),
        ],
      },
      searchDouban: async () => {
        throw new Error("douban down");
      },
      searchBangumi: async () => {
        throw new Error("bgm down");
      },
      searchImdb: async () => {
        throw new Error("imdb down");
      },
    });

    const results = await provider.searchMediaWithPeople({ query: "奥本海默" });
    expect(results).toHaveLength(1);
    expect(results[0]?.tmdbId).toBe(872585);
    expect(results[0]?.ratings?.tmdb?.score).toBe(8.1);
  });
});

describe("computeCompositeRating 与 sortSearchCandidates", () => {
  it("小样本贝叶斯收缩防刷榜，并支持全部 7 种排序模式", () => {
    const lowVotePerfect = makeCandidate({
      tmdbId: 10,
      mediaType: "movie",
      title: "刷分短片",
      year: 2026,
      voteAverage: 10,
      voteCount: 1,
      relevanceRank: 2,
    });
    const highVoteClassic = makeCandidate({
      tmdbId: 20,
      mediaType: "movie",
      title: "影史经典",
      year: 1994,
      voteAverage: 8.7,
      voteCount: 25000,
      relevanceRank: 0,
      ratings: {
        tmdb: { score: 8.7, votes: 25000 },
        douban: { score: 9.7, votes: 3000000 },
        imdb: { score: 9.3, votes: 2900000 },
      },
    });
    const animeItem = makeCandidate({
      tmdbId: 30,
      mediaType: "tv",
      title: "神作动画",
      year: 2013,
      voteAverage: 8.5,
      voteCount: 6000,
      relevanceRank: 1,
      ratings: {
        tmdb: { score: 8.5, votes: 6000 },
        douban: { score: 9.2, votes: 200000 },
        imdb: { score: 9.0, votes: 500000 },
        bangumi: { score: 8.8, votes: 40000 },
      },
    });

    expect(computeCompositeRating(lowVotePerfect)!).toBeLessThan(7.0);
    expect(computeCompositeRating(highVoteClassic)!).toBeGreaterThan(9.0);

    const items = [lowVotePerfect, highVoteClassic, animeItem];
    expect(sortSearchCandidates(items, "composite").map((x) => x.tmdbId)).toEqual([20, 30, 10]);
    expect(sortSearchCandidates(items, "douban").map((x) => x.tmdbId)).toEqual([20, 30, 10]);
    expect(sortSearchCandidates(items, "imdb").map((x) => x.tmdbId)).toEqual([20, 30, 10]);
    expect(sortSearchCandidates(items, "tmdb").map((x) => x.tmdbId)).toEqual([10, 20, 30]);
    expect(sortSearchCandidates(items, "bangumi").map((x) => x.tmdbId)).toEqual([30, 20, 10]);
    expect(sortSearchCandidates(items, "year").map((x) => x.tmdbId)).toEqual([10, 30, 20]);
    expect(sortSearchCandidates(items, "relevance").map((x) => x.tmdbId)).toEqual([20, 30, 10]);
  });
});
