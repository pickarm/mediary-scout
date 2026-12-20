import { describe, expect, it, vi } from "vitest";
import {
  aggregateMediaMetadata,
  isAnimationWork,
  type TmdbEnrichedMedia,
  type TmdbEnrichedSeason,
} from "../src/scraper/index.js";

function createTmdbBase(overrides: Partial<TmdbEnrichedMedia> = {}): TmdbEnrichedMedia {
  return {
    mediaType: "tv",
    tmdbId: 1429,
    title: "进击的巨人",
    originalTitle: "進撃の巨人",
    year: 2013,
    premiered: "2013-04-07",
    lastAirDate: "2023-11-05",
    status: "Ended",
    tagline: "献出心脏",
    overview: "Short English overview.",
    runtimeMinutes: 24,
    mpaa: "TV-MA",
    voteAverage: 8.66,
    voteCount: 6200,
    genreIds: [16, 10759, 18],
    genres: ["动画", "动作冒险", "剧情"],
    studios: ["MBS", "WIT STUDIO"],
    countries: ["Japan"],
    originCountries: ["JP"],
    collection: null,
    imdbId: "tt2560140",
    tvdbId: 267440,
    posterPath: "/aot-poster.jpg",
    posterUrl: "https://image.tmdb.org/t/p/original/aot-poster.jpg",
    backdropPath: "/aot-bg.jpg",
    backdropUrl: "https://image.tmdb.org/t/p/original/aot-bg.jpg",
    clearlogoPath: "/aot-tmdb-logo.png",
    clearlogoUrl: "https://image.tmdb.org/t/p/original/aot-tmdb-logo.png",
    thumbUrl: "https://image.tmdb.org/t/p/original/aot-thumb.jpg",
    extraBackdropUrls: ["https://image.tmdb.org/t/p/original/aot-bg2.jpg"],
    actors: [
      {
        id: 1,
        name: "梶裕贵",
        role: "艾伦·耶格尔",
        order: 0,
        profilePath: "/kaji.jpg",
        thumbUrl: "https://image.tmdb.org/t/p/w185/kaji.jpg",
        profileUrl: "https://www.themoviedb.org/person/1",
      },
    ],
    directors: [{ id: 10, name: "荒木哲郎", job: "Director" }],
    writers: [{ id: 11, name: "小林靖子", job: "Writer" }],
    seasons: [
      {
        id: 5001,
        seasonNumber: 1,
        name: "第 1 季",
        overview: "第一季简介",
        airDate: "2013-04-07",
        episodeCount: 25,
        posterPath: "/s1.jpg",
        posterUrl: "https://image.tmdb.org/t/p/original/s1.jpg",
      },
    ],
    ...overrides,
  };
}

describe("多源元数据聚合引擎（metadata-aggregator）", () => {
  it("TMDB 简介非中文或不足 30 字时自动采用豆瓣优质中文长简介，融合标签上限 12 个并聚合全部评分源", async () => {
    const bangumiSpy = vi.fn(async () => [
      {
        id: 55770,
        title: "进击的巨人",
        originalTitle: "進撃の巨人",
        year: 2013,
        rating: 8.4,
        ratingCount: 28000,
        url: "https://bgm.tv/subject/55770",
      },
    ]);

    const season1: TmdbEnrichedSeason = {
      id: 5001,
      seasonNumber: 1,
      name: "第 1 季",
      overview: "人类与巨人的惨烈初战。",
      airDate: "2013-04-07",
      posterPath: "/s1.jpg",
      posterUrl: "https://image.tmdb.org/t/p/original/s1.jpg",
      episodes: [
        {
          episodeTmdbId: 77701,
          seasonNumber: 1,
          episodeNumber: 1,
          name: "致二千年后的你",
          overview: "超大型巨人突然出现在玛利亚之墙外。",
          airDate: "2013-04-07",
          runtimeMinutes: 24,
          voteAverage: 8.5,
          voteCount: 310,
          stillPath: "/ep1.jpg",
          stillUrl: "https://image.tmdb.org/t/p/original/ep1.jpg",
          directors: [],
          writers: [],
          guestStars: [],
        },
      ],
    };

    const metadata = await aggregateMediaMetadata({
      mediaType: "tv",
      tmdbId: 1429,
      seasonNumbers: [1],
      config: {
        omdbApiKey: "omdb-key",
        fanartApiKey: "fanart-key",
        ratingPriority: ["imdb", "douban", "bangumi", "themoviedb"],
      },
      deps: {
        fetchTmdbTvDetail: async () => createTmdbBase(),
        fetchTmdbSeasonDetail: async () => season1,
        fetchDoubanDetail: async () => ({
          id: "19951115",
          mediaType: "tv",
          title: "进击的巨人",
          year: 2013,
          rating: 9.4,
          votes: 420000,
          intro:
            "曾几何时，世界上突然出现无数身形庞大的巨人，人类被迫筑起三道高耸城墙苟延残喘。百年平静后，超大型巨人踢破城门，少年艾伦立誓驱逐所有巨人。",
          tags: [
            "热血", "神作", "巨人", "暗黑", "悬疑", "日本动画",
            "自由", "史诗", "燃", "致郁", "反转", "必看", "多余第十三个", "第十四个",
          ],
          imdbId: "tt2560140",
          url: "https://movie.douban.com/subject/19951115/",
        }),
        fetchImdbByIds: async () => [
          {
            id: "tt2560140",
            title: "Attack on Titan",
            originalTitle: "Shingeki no Kyojin",
            year: 2013,
            mediaType: "tv",
            rating: 9.1,
            ratingCount: 510000,
            url: "https://www.imdb.com/title/tt2560140/",
          },
        ],
        searchBangumi: bangumiSpy,
        fetchOmdbRatings: async () => ({
          imdbId: "tt2560140",
          imdbRating: 9.0,
          imdbVotes: 500000,
          rottenTomatoes: 96,
          metacritic: 85,
        }),
        fetchFanartImages: async () => ({
          posterUrl: "https://assets.fanart.tv/poster.jpg",
          fanartUrl: "https://assets.fanart.tv/bg.jpg",
          extraFanartUrls: ["https://assets.fanart.tv/bg2.jpg"],
          clearlogoUrl: "https://assets.fanart.tv/clearlogo.png",
          thumbUrl: "https://assets.fanart.tv/thumb.jpg",
          bannerUrl: "https://assets.fanart.tv/banner.jpg",
          discUrl: null,
          seasonPosters: { 0: "https://assets.fanart.tv/s0.jpg" },
        }),
      },
    });

    expect(isAnimationWork(createTmdbBase())).toBe(true);
    expect(bangumiSpy).toHaveBeenCalledTimes(1);
    expect(metadata.plotSource).toBe("douban");
    expect(metadata.plot).toContain("超大型巨人踢破城门");
    expect(metadata.tags.length).toBe(12);
    expect(metadata.endDate).toBe("2023-11-05");

    // 评分排序按 ratingPriority，imdb 第一且唯一 default=true
    expect(metadata.ratings.map((r) => r.source)).toEqual([
      "imdb",
      "douban",
      "bangumi",
      "themoviedb",
      "rottentomatoes",
      "metacritic",
    ]);
    expect(metadata.ratings.filter((r) => r.isDefault).map((r) => r.source)).toEqual(["imdb"]);
    expect(metadata.criticRating).toBe(96);
    expect(metadata.externalIds.bangumiId).toBe("55770");
    expect(metadata.externalIds.doubanId).toBe("19951115");

    // clearlogo / thumb 优先 Fanart.tv；特别篇季海报 0 由 Fanart 补齐
    expect(metadata.artwork.clearlogoUrl).toBe("https://assets.fanart.tv/clearlogo.png");
    expect(metadata.artwork.thumbUrl).toBe("https://assets.fanart.tv/thumb.jpg");
    expect(metadata.artwork.seasonPosters[0]).toBe("https://assets.fanart.tv/s0.jpg");
    expect(metadata.artwork.seasonPosters[1]).toBe("https://image.tmdb.org/t/p/original/s1.jpg");
    expect(metadata.seasons[0]?.episodes[0]?.episodeTmdbId).toBe(77701);
  });

  it("TMDB 已有 >=30 字优质中文简介时保留 TMDB；非动画不调用 Bangumi；辅助源异常静默降级不阻断", async () => {
    const bangumiSpy = vi.fn(async () => []);
    const longChineseOverview =
      "这是一段来自 TMDB 的完整且流畅的简体中文剧情简介，字数远超三十个汉字，用于验证不会被豆瓣覆盖。";

    const metadata = await aggregateMediaMetadata({
      mediaType: "movie",
      tmdbId: 27205,
      config: {
        omdbApiKey: "k",
        fanartApiKey: "k",
      },
      deps: {
        fetchTmdbMovieDetail: async () =>
          createTmdbBase({
            mediaType: "movie",
            tmdbId: 27205,
            title: "盗梦空间",
            originalTitle: "Inception",
            overview: longChineseOverview,
            genreIds: [878, 28],
            genres: ["科幻", "动作"],
            originCountries: ["US"],
            seasons: [],
          }),
        fetchDoubanDetail: async () => {
          throw new Error("豆瓣超时");
        },
        fetchImdbByIds: async () => {
          throw new Error("IMDb 网络中断");
        },
        searchBangumi: bangumiSpy,
        fetchOmdbRatings: async () => {
          throw new Error("OMDb 限流");
        },
        fetchFanartImages: async () => {
          throw new Error("Fanart 503");
        },
      },
    });

    expect(bangumiSpy).not.toHaveBeenCalled();
    expect(metadata.plotSource).toBe("tmdb");
    expect(metadata.plot).toBe(longChineseOverview);
    expect(metadata.ratings).toHaveLength(1);
    expect(metadata.ratings[0]?.source).toBe("themoviedb");
    expect(metadata.ratings[0]?.isDefault).toBe(true);
    expect(metadata.warnings.length).toBe(4);
    expect(metadata.artwork.clearlogoUrl).toBe("https://image.tmdb.org/t/p/original/aot-tmdb-logo.png");
  });

  it("warnings 彻底脱敏请求密钥，绝不串用不匹配的 IMDb 评分，准确维护 sourcesUsed", async () => {
    const metadata = await aggregateMediaMetadata({
      mediaType: "movie",
      tmdbId: 27205,
      config: {
        omdbApiKey: "secret-omdb-999",
        fanartApiKey: "secret-fanart-888",
      },
      deps: {
        fetchTmdbMovieDetail: async () =>
          createTmdbBase({
            mediaType: "movie",
            tmdbId: 27205,
            imdbId: "tt1375666",
            genreIds: [878],
            genres: ["科幻"],
            seasons: [],
          }),
        fetchDoubanDetail: async () => null,
        // 返回不匹配的 IMDb ID，绝不可串用其评分
        fetchImdbByIds: async () => [
          {
            id: "tt9999999",
            title: "Other Movie",
            originalTitle: "Other Movie",
            year: 2020,
            mediaType: "movie",
            rating: 1.2,
            ratingCount: 5,
            url: "https://www.imdb.com/title/tt9999999/",
          },
        ],
        fetchOmdbRatings: async () => ({
          imdbId: "tt1375666",
          imdbRating: 8.8,
          imdbVotes: 2500000,
          rottenTomatoes: 87,
          metacritic: 74,
        }),
        // 抛错携带密钥 URL，验证 warnings 中不出现明文
        fetchFanartImages: async () => {
          throw new Error("GET https://webservice.fanart.tv/v3/movies/27205?api_key=secret-fanart-888&client_key=ck999 failed");
        },
      },
    });

    const imdbEntry = metadata.ratings.find((r) => r.source === "imdb");
    expect(imdbEntry?.value).toBe(8.8);
    expect(metadata.sourcesUsed).toContain("imdb");
    expect(metadata.sourcesUsed).toContain("omdb");
    expect(metadata.sourcesUsed).not.toContain("fanart");
    expect(metadata.warnings.join("\n")).not.toContain("secret-fanart-888");
    expect(metadata.warnings.join("\n")).not.toContain("ck999");
    expect(metadata.warnings.join("\n")).toContain("api_key=***");
  });
});
