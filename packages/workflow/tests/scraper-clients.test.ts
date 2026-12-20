import { describe, expect, it } from "vitest";
import {
  buildFanartRequestUrl,
  createDoubanDetailClient,
  createFanartClient,
  createOmdbClient,
  createTmdbDetailEnricher,
  getSeasonPosterFilename,
  normalizeFanartImageUrl,
  selectBestTmdbImage,
  type TmdbImageItem,
} from "../src/scraper/index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("TMDB 深度详情补全与 MoviePilot 补图机制", () => {
  it("按图种优先级择优补图：海报 zh>zh-CN>en>null，背景无字 null 最优先，同语按评分和投票降序", () => {
    const posters: TmdbImageItem[] = [
      { filePath: "/en-high.jpg", iso6391: "en", voteAverage: 9.5, voteCount: 100, width: 2000, height: 3000, aspectRatio: 0.66 },
      { filePath: "/zh-cn.jpg", iso6391: "zh-CN", voteAverage: 9.0, voteCount: 50, width: 2000, height: 3000, aspectRatio: 0.66 },
      { filePath: "/zh-low.jpg", iso6391: "zh", voteAverage: 7.0, voteCount: 10, width: 2000, height: 3000, aspectRatio: 0.66 },
      { filePath: "/zh-best.jpg", iso6391: "zh", voteAverage: 8.5, voteCount: 30, width: 2000, height: 3000, aspectRatio: 0.66 },
    ];
    expect(selectBestTmdbImage(posters, "poster")?.filePath).toBe("/zh-best.jpg");

    const backdrops: TmdbImageItem[] = [
      { filePath: "/zh-bg.jpg", iso6391: "zh", voteAverage: 9.9, voteCount: 200, width: 3840, height: 2160, aspectRatio: 1.77 },
      { filePath: "/textless-low.jpg", iso6391: null, voteAverage: 8.0, voteCount: 20, width: 1920, height: 1080, aspectRatio: 1.77 },
      { filePath: "/textless-best.jpg", iso6391: null, voteAverage: 8.0, voteCount: 95, width: 3840, height: 2160, aspectRatio: 1.77 },
    ];
    expect(selectBestTmdbImage(backdrops, "backdrop")?.filePath).toBe("/textless-best.jpg");

    const logos: TmdbImageItem[] = [
      { filePath: "/null-logo.png", iso6391: null, voteAverage: 9.0, voteCount: 40, width: 800, height: 300, aspectRatio: 2.6 },
      { filePath: "/en-logo.png", iso6391: "en", voteAverage: 8.0, voteCount: 20, width: 800, height: 300, aspectRatio: 2.6 },
      { filePath: "/zh-logo.png", iso6391: "zh", voteAverage: 6.0, voteCount: 5, width: 800, height: 300, aspectRatio: 2.6 },
    ];
    expect(selectBestTmdbImage(logos, "logo")?.filePath).toBe("/zh-logo.png");
  });

  it("电影主详情缺 poster_path/backdrop_path 时自动补图，并完整提取合集、分级与演职员", async () => {
    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("api.themoviedb.org")) {
        // 模拟直连 502 触发自动回退代理通道
        return new Response("bad gateway", { status: 502 });
      }
      return jsonResponse({
        id: 27205,
        title: "盗梦空间",
        original_title: "Inception",
        release_date: "2010-07-16",
        runtime: 148,
        tagline: "你的大脑就是犯罪现场",
        overview: "一名潜入梦境窃取机密的高手接受了一次史无前例的反向植入任务。",
        status: "Released",
        vote_average: 8.4,
        vote_count: 35000,
        poster_path: null,
        backdrop_path: null,
        belongs_to_collection: { id: 888, name: "盗梦合集", overview: "官方合集简介" },
        genres: [{ id: 878, name: "科幻" }, { id: 28, name: "动作" }],
        production_companies: [{ id: 1, name: "Syncopy" }],
        production_countries: [{ iso_3166_1: "US", name: "美国" }],
        external_ids: { imdb_id: "tt1375666", tvdb_id: null },
        release_dates: {
          results: [
            { iso_3166_1: "HK", release_dates: [{ certification: "IIB", type: 3 }] },
            { iso_3166_1: "US", release_dates: [{ certification: "PG-13", type: 3 }] },
          ],
        },
        images: {
          posters: [
            { file_path: "/en_p.jpg", iso_639_1: "en", vote_average: 9.0, vote_count: 50, width: 1000, height: 1500 },
            { file_path: "/zh_p.jpg", iso_639_1: "zh", vote_average: 7.5, vote_count: 10, width: 1000, height: 1500 },
          ],
          backdrops: [
            { file_path: "/zh_b.jpg", iso_639_1: "zh", vote_average: 9.2, vote_count: 60, width: 1920, height: 1080 },
            { file_path: "/clean_b.jpg", iso_639_1: null, vote_average: 8.1, vote_count: 12, width: 3840, height: 2160 },
          ],
          logos: [
            { file_path: "/zh_logo.png", iso_639_1: "zh", vote_average: 8.0, vote_count: 8, width: 800, height: 300 },
          ],
        },
        credits: {
          cast: [
            { id: 6193, name: "莱昂纳多", character: "Cobb", order: 0, profile_path: "/leo.jpg" },
          ],
          crew: [
            { id: 525, name: "诺兰", job: "Director", department: "Directing" },
            { id: 525, name: "诺兰", job: "Screenplay", department: "Writing" },
          ],
        },
      });
    };

    const enricher = createTmdbDetailEnricher({
      accesses: [
        { baseURL: "https://api.themoviedb.org/3", readToken: "0123456789abcdef0123456789abcdef" },
        { baseURL: "https://tmdb-proxy.example.com" },
      ],
      fetchImpl,
    });

    const movie = await enricher.fetchMovieDetail(27205);
    expect(requestedUrls.length).toBe(2);
    expect(requestedUrls[1]).toContain("append_to_response=credits%2Cexternal_ids%2Cimages%2Crelease_dates");
    expect(requestedUrls[1]).toContain("include_image_language=zh%2Czh-CN%2Cen%2Cnull");
    expect(movie.posterPath).toBe("/zh_p.jpg");
    expect(movie.backdropPath).toBe("/clean_b.jpg");
    expect(movie.clearlogoPath).toBe("/zh_logo.png");
    expect(movie.mpaa).toBe("PG-13");
    expect(movie.collection).toEqual({ id: 888, name: "盗梦合集", overview: "官方合集简介" });
    expect(movie.imdbId).toBe("tt1375666");
    expect(movie.directors[0]?.name).toBe("诺兰");
    expect(movie.writers[0]?.name).toBe("诺兰");
    expect(movie.actors[0]?.id).toBe(6193);
  });

  it("剧集与季详情正确提取 tvdb_id、完结日及单集自身 episodeTmdbId", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/tv/1396/season/1")) {
        return jsonResponse({
          id: 3572,
          season_number: 1,
          name: "第 1 季",
          overview: "第一季剧情",
          air_date: "2008-01-20",
          poster_path: "/s1.jpg",
          episodes: [
            {
              id: 62085,
              season_number: 1,
              episode_number: 1,
              name: "试播集",
              overview: "化学老师得知噩耗",
              air_date: "2008-01-20",
              runtime: 58,
              vote_average: 8.3,
              vote_count: 500,
              still_path: "/ep1.jpg",
              crew: [{ id: 66633, name: "Vince Gilligan", job: "Director", department: "Directing" }],
              guest_stars: [{ id: 1001, name: "客串角色", character: "Krazy-8", order: 0, profile_path: null }],
            },
          ],
        });
      }
      return jsonResponse({
        id: 1396,
        name: "绝命毒师",
        original_name: "Breaking Bad",
        first_air_date: "2008-01-20",
        last_air_date: "2013-09-29",
        status: "Ended",
        overview: "化学老师制毒传奇",
        vote_average: 8.9,
        vote_count: 14000,
        episode_run_time: [47],
        genres: [{ id: 18, name: "剧情" }],
        networks: [{ name: "AMC" }],
        origin_country: ["US"],
        external_ids: { imdb_id: "tt0903747", tvdb_id: 81189 },
        content_ratings: { results: [{ iso_3166_1: "US", rating: "TV-MA" }] },
        poster_path: "/bb.jpg",
        backdrop_path: "/bb_bg.jpg",
        seasons: [{ id: 3572, season_number: 1, name: "第 1 季", episode_count: 7, poster_path: "/s1.jpg" }],
      });
    };

    const enricher = createTmdbDetailEnricher({
      accesses: [{ baseURL: "https://tmdb-proxy.example.com" }],
      fetchImpl,
    });
    const tv = await enricher.fetchTvDetail(1396);
    expect(tv.tvdbId).toBe(81189);
    expect(tv.status).toBe("Ended");
    expect(tv.lastAirDate).toBe("2013-09-29");
    expect(tv.mpaa).toBe("TV-MA");

    const season = await enricher.fetchSeasonDetail(1396, 1);
    expect(season.episodes[0]?.episodeTmdbId).toBe(62085);
    expect(season.episodes[0]?.guestStars[0]?.name).toBe("客串角色");
  });

  it("直连故障后代理明确返回 404 时准确抛出 TmdbNotFoundError，且剧集 created_by 不混入导演列表", async () => {
    const notFoundEnricher = createTmdbDetailEnricher({
      accesses: [
        { baseURL: "https://api.themoviedb.org/3", readToken: "0123456789abcdef0123456789abcdef" },
        { baseURL: "https://tmdb-proxy.example.com" },
      ],
      fetchImpl: async (input) => {
        if (String(input).includes("api.themoviedb.org")) {
          throw new Error("timeout");
        }
        return new Response("not found", { status: 404 });
      },
    });
    await expect(notFoundEnricher.fetchMovieDetail(99999999)).rejects.toMatchObject({
      name: "TmdbNotFoundError",
      status: 404,
    });

    const creatorOnlyTv = createTmdbDetailEnricher({
      accesses: [{ baseURL: "https://tmdb-proxy.example.com" }],
      fetchImpl: async () =>
        jsonResponse({
          id: 555,
          name: "测试剧",
          original_name: "Test Show",
          created_by: [{ id: 101, name: "主创甲" }],
          credits: { cast: [], crew: [] },
        }),
    });
    const tv = await creatorOnlyTv.fetchTvDetail(555);
    expect(tv.directors).toEqual([]);
    expect(tv.writers).toEqual([{ id: 101, name: "主创甲", job: "Creator" }]);
  });
});

describe("豆瓣 Frodo 详情客户端", () => {
  it("支持按 IMDb ID 检索并拉取 Frodo 详情（含评分、中文长简介与标签），且带签名与缓存", async () => {
    const calls: string[] = [];
    let nowMs = 1_700_000_000_000;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/search/movie")) {
        return jsonResponse({
          items: [
            {
              type_name: "电影",
              target: {
                id: "3541415",
                type: "movie",
                title: "盗梦空间",
                year: "2010",
                rating: { value: 9.4, count: 2100000 },
                url: "https://movie.douban.com/subject/3541415/",
              },
            },
          ],
        });
      }
      return jsonResponse({
        id: "3541415",
        title: "盗梦空间",
        year: "2010",
        rating: { value: 9.4, count: 2100000 },
        intro: "　　道姆·柯布是一名经验老道的窃贼，在人们精神最为脆弱的时候潜入梦境窃取潜意识机密。",
        tags: [{ name: "科幻" }, { name: "悬疑" }, "烧脑"],
        imdb: "tt1375666",
      });
    };

    const client = createDoubanDetailClient({ fetchImpl, now: () => nowMs });
    const first = await client.fetchDetail({
      mediaType: "movie",
      title: "盗梦空间",
      year: 2010,
      imdbId: "tt1375666",
    });

    expect(first).not.toBeNull();
    expect(first?.id).toBe("3541415");
    expect(first?.rating).toBe(9.4);
    expect(first?.votes).toBe(2100000);
    expect(first?.intro).toContain("道姆·柯布");
    expect(first?.tags).toEqual(["科幻", "悬疑", "烧脑"]);
    expect(calls[0]).toContain("_sig=");
    expect(calls[0]).toContain("apiKey=");

    // 10 分钟内二次查询命中内存缓存，不发起新网络请求
    nowMs += 60_000;
    const cached = await client.fetchDetail({
      mediaType: "movie",
      title: "盗梦空间",
      year: 2010,
      imdbId: "tt1375666",
    });
    expect(cached?.id).toBe("3541415");
    expect(calls.length).toBe(2);
  });

  it("遇到 403/418/429 风控立即触发 5 分钟熔断器并静默降级返回 null，超时后自动恢复", async () => {
    let nowMs = 1_700_000_000_000;
    let callCount = 0;
    const fetchImpl: typeof fetch = async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response("blocked", { status: 418 });
      }
      return jsonResponse({
        id: "1292052",
        title: "肖申克的救赎",
        rating: { value: 9.7, count: 3000000 },
        intro: "一部关于希望与自由的不朽经典。",
        tags: ["励志"],
      });
    };

    const client = createDoubanDetailClient({ fetchImpl, now: () => nowMs });
    const blocked = await client.fetchDetail({ mediaType: "movie", title: "肖申克的救赎", doubanId: "1292052" });
    expect(blocked).toBeNull();
    expect(client.isCircuitOpen()).toBe(true);

    // 熔断期间不触发任何请求
    nowMs += 60_000;
    const skipped = await client.fetchDetail({ mediaType: "movie", title: "肖申克的救赎", doubanId: "1292052" });
    expect(skipped).toBeNull();
    expect(callCount).toBe(1);

    // 5 分钟后自动解除熔断恢复查询
    nowMs += 5 * 60 * 1000;
    expect(client.isCircuitOpen()).toBe(false);
    const recovered = await client.fetchDetail({ mediaType: "movie", title: "肖申克的救赎", doubanId: "1292052" });
    expect(recovered?.rating).toBe(9.7);
    expect(callCount).toBe(2);
  });
});

describe("OMDb 客户端", () => {
  it("解析烂番茄、Metacritic 与 IMDb 兜底评分，缺失 Key 或失败时静默返回 null", async () => {
    const client = createOmdbClient({
      fetchImpl: async () =>
        jsonResponse({
          Response: "True",
          imdbID: "tt1375666",
          imdbRating: "8.8",
          imdbVotes: "2,543,210",
          Metascore: "74",
          Ratings: [
            { Source: "Internet Movie Database", Value: "8.8/10" },
            { Source: "Rotten Tomatoes", Value: "87%" },
            { Source: "Metacritic", Value: "74/100" },
          ],
        }),
    });

    const res = await client.fetchRatings("tt1375666", "demo-key");
    expect(res).toEqual({
      imdbId: "tt1375666",
      imdbRating: 8.8,
      imdbVotes: 2543210,
      rottenTomatoes: 87,
      metacritic: 74,
    });

    expect(await client.fetchRatings("tt1375666", "")).toBeNull();
    expect(await client.fetchRatings("invalid", "demo-key")).toBeNull();
  });

  it("OMDb 401 鉴权失败按 API Key 哈希隔离熔断，绝不连坐其他账号的合法 Key", async () => {
    let calls = 0;
    const client = createOmdbClient({
      fetchImpl: async (input) => {
        calls += 1;
        const url = String(input);
        if (url.includes("apikey=bad-key")) {
          return new Response("Unauthorized", { status: 401 });
        }
        return jsonResponse({
          Response: "True",
          imdbID: "tt1375666",
          Ratings: [{ Source: "Rotten Tomatoes", Value: "91%" }],
        });
      },
    });

    expect(await client.fetchRatings("tt1375666", "bad-key")).toBeNull();
    // 同一个 bad-key 触发隔离熔断不再发请求
    expect(await client.fetchRatings("tt1375666", "bad-key")).toBeNull();
    expect(calls).toBe(1);

    // 另一账号的合法 Key 正常通过，不受连坐
    const goodRes = await client.fetchRatings("tt1375666", "good-key");
    expect(goodRes?.rottenTomatoes).toBe(91);
    expect(calls).toBe(2);
  });
});

describe("Fanart.tv 客户端（MoviePilot 防串剧铁律）", () => {
  it("严格遵循防串剧铁律：电影查 movies/{tmdbId}；剧集优先 tv/{tvdbId}，缺 tvdbId 必带 ?source=tmdb", () => {
    expect(
      buildFanartRequestUrl({ mediaType: "movie", tmdbId: 27205, apiKey: "k1" }),
    ).toBe("https://webservice.fanart.tv/v3/movies/27205?api_key=k1");

    // 剧集有 tvdbId：走 tv/{tvdbId}，绝不带 source=tmdb
    const tvWithTvdb = buildFanartRequestUrl({
      mediaType: "tv",
      tmdbId: 1396,
      tvdbId: 81189,
      apiKey: "k1",
    });
    expect(tvWithTvdb).toBe("https://webservice.fanart.tv/v3/tv/81189?api_key=k1");

    // 剧集缺 tvdbId：走 tv/{tmdbId} 且必须显式带 source=tmdb 防止串剧
    const tvWithoutTvdb = buildFanartRequestUrl({
      mediaType: "tv",
      tmdbId: 1396,
      tvdbId: null,
      apiKey: "k1",
    });
    expect(tvWithoutTvdb).toBe("https://webservice.fanart.tv/v3/tv/1396?api_key=k1&source=tmdb");
  });

  it("按语言 zh>en>全部 与 likes 降序择优，归一化 .jpeg -> .jpg，特别篇季海报命名 season-specials-poster.jpg", async () => {
    expect(normalizeFanartImageUrl("https://assets.fanart.tv/a/poster.JPEG?x=1")).toBe(
      "https://assets.fanart.tv/a/poster.jpg?x=1",
    );
    expect(getSeasonPosterFilename(0)).toBe("season-specials-poster.jpg");
    expect(getSeasonPosterFilename(1)).toBe("season01-poster.jpg");
    expect(getSeasonPosterFilename(12)).toBe("season12-poster.jpg");

    const client = createFanartClient({
      fetchImpl: async () =>
        jsonResponse({
          hdtvlogo: [
            { url: "https://assets.fanart.tv/logo-en-high.png", lang: "en", likes: "99" },
            { url: "https://assets.fanart.tv/logo-zh-low.png", lang: "zh", likes: "3" },
            { url: "https://assets.fanart.tv/logo-zh-best.png", lang: "zh", likes: "12" },
          ],
          tvthumb: [
            { url: "https://assets.fanart.tv/thumb-en.jpeg", lang: "en", likes: "15" },
          ],
          showbackground: [
            { url: "https://assets.fanart.tv/bg-1.jpeg", lang: "", likes: "8" },
            { url: "https://assets.fanart.tv/bg-2.jpeg", lang: "", likes: "20" },
          ],
          seasonposter: [
            { url: "https://assets.fanart.tv/s0.jpeg", lang: "zh", likes: "5", season: "0" },
            { url: "https://assets.fanart.tv/s1-en.jpeg", lang: "en", likes: "10", season: "1" },
            { url: "https://assets.fanart.tv/s1-zh.jpeg", lang: "zh", likes: "2", season: "1" },
          ],
        }),
    });

    const images = await client.fetchImages({
      mediaType: "tv",
      tmdbId: 1396,
      tvdbId: 81189,
      apiKey: "fanart-key",
    });

    expect(images?.clearlogoUrl).toBe("https://assets.fanart.tv/logo-zh-best.png");
    expect(images?.thumbUrl).toBe("https://assets.fanart.tv/thumb-en.jpg");
    expect(images?.fanartUrl).toBe("https://assets.fanart.tv/bg-2.jpg");
    expect(images?.extraFanartUrls).toEqual(["https://assets.fanart.tv/bg-1.jpg"]);
    expect(images?.seasonPosters[0]).toBe("https://assets.fanart.tv/s0.jpg");
    expect(images?.seasonPosters[1]).toBe("https://assets.fanart.tv/s1-zh.jpg");

    // 404 或网络报错静默返回 null
    const failingClient = createFanartClient({
      fetchImpl: async () => new Response("not found", { status: 404 }),
    });
    expect(
      await failingClient.fetchImages({ mediaType: "movie", tmdbId: 999999, apiKey: "k" }),
    ).toBeNull();

    // 过滤非 http/https 危险链接
    const unsafeClient = createFanartClient({
      fetchImpl: async () =>
        jsonResponse({
          movieposter: [
            { url: "file:///etc/passwd.jpg", lang: "zh", likes: "999" },
            { url: "javascript:alert(1)", lang: "zh", likes: "888" },
            { url: "https://assets.fanart.tv/safe.jpeg", lang: "en", likes: "1" },
          ],
        }),
    });
    const safeRes = await unsafeClient.fetchImages({ mediaType: "movie", tmdbId: 123, apiKey: "k" });
    expect(safeRes?.posterUrl).toBe("https://assets.fanart.tv/safe.jpg");
  });
});
