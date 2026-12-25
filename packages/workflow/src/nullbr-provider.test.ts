import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NullbrResourceProvider,
  type NullbrFetchFn,
  type NullbrResponseLike,
} from "./nullbr-provider.js";

function jsonResponse(
  data: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): NullbrResponseLike {
  const status = init.status ?? 200;
  const headerMap = new Map<string, string>(
    Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => headerMap.get(name.toLowerCase()) ?? null,
    },
    json: async () => data,
  };
}

const originalRehearsal = process.env.MEDIA_TRACK_REHEARSAL;
afterEach(() => {
  if (originalRehearsal === undefined) {
    delete process.env.MEDIA_TRACK_REHEARSAL;
  } else {
    process.env.MEDIA_TRACK_REHEARSAL = originalRehearsal;
  }
});

describe("NullbrResourceProvider", () => {
  it("校验自定义 baseUrl 必须为 http(s):// 协议", () => {
    expect(
      () =>
        new NullbrResourceProvider({
          appId: "app-1",
          apiKey: "key-1",
          baseUrl: "ftp://api.nullbr.eu.org",
        }),
    ).toThrow("NULLBR_INVALID_BASE_URL");

    expect(
      () =>
        new NullbrResourceProvider({
          appId: "app-1",
          apiKey: "key-1",
          baseUrl: "not-a-url",
        }),
    ).toThrow("NULLBR_INVALID_BASE_URL");
  });

  it("演练模式（MEDIA_TRACK_REHEARSAL=1）禁止发任何请求并返回 healthy 空快照", async () => {
    process.env.MEDIA_TRACK_REHEARSAL = "1";
    const fetchFn = vi.fn<NullbrFetchFn>();
    const provider = new NullbrResourceProvider({
      appId: "app-rehearsal",
      apiKey: "key-rehearsal",
      fetchFn,
      now: () => "2026-12-25T00:00:00.000Z",
    });

    const snapshot = await provider.search({
      keyword: "盗梦空间",
      workflowRunId: "run-rehearsal",
      mediaContext: { tmdbId: 27205, mediaType: "movie" },
    });

    expect(fetchFn).not.toHaveBeenCalled();
    expect(snapshot.candidates).toEqual([]);
    expect(snapshot.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
  });

  it("缺少凭证或 allowedTypes 不含 115/magnet 时不发请求", async () => {
    const fetchFn = vi.fn<NullbrFetchFn>();

    const noCreds = new NullbrResourceProvider({
      appId: "",
      apiKey: "secret",
      fetchFn,
    });
    const r1 = await noCreds.search({ keyword: "测试片", mediaContext: { tmdbId: 100, mediaType: "movie" } });
    expect(r1.candidates).toEqual([]);
    expect(r1.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });

    const quarkOnly = new NullbrResourceProvider({
      appId: "app-1",
      apiKey: "key-1",
      allowedTypes: new Set(["quark"]),
      fetchFn,
    });
    const r2 = await quarkOnly.search({ keyword: "测试片", mediaContext: { tmdbId: 100, mediaType: "movie" } });
    expect(r2.candidates).toEqual([]);
    expect(r2.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("电影场景发送规范请求头并按 allowedTypes 查询 /movie/{id}/115 与 /magnet", async () => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchFn = vi.fn<NullbrFetchFn>(async (url, init) => {
      requests.push({ url, headers: init.headers });
      if (url.endsWith("/movie/27205/115")) {
        return jsonResponse({
          "115": [
            {
              title: "盗梦空间.2010.2160p",
              share_link: "https://115.com/s/5abc1234",
              share_code: "ab12",
              size: "12.5 GB",
              resolution: "2160p",
            },
          ],
        });
      }
      if (url.endsWith("/movie/27205/magnet")) {
        return jsonResponse({
          magnet: [
            {
              name: "Inception.2010.1080p.BluRay",
              magnet: "magnet:?xt=urn:btih:0123456789ABCDEF0123456789ABCDEF01234567",
              size: 8_500_000_000,
              resolution: "1080p",
            },
          ],
        });
      }
      return jsonResponse({}, { status: 404 });
    });

    const provider = new NullbrResourceProvider({
      appId: "my-app-id",
      apiKey: "my-api-key",
      baseUrl: "https://nullbr.example.test/",
      fetchFn,
    });

    const snapshot = await provider.search({
      keyword: "盗梦空间",
      workflowRunId: "run-movie-1",
      mediaContext: { tmdbId: 27205, mediaType: "movie" },
    });

    expect(requests).toHaveLength(2);
    for (const req of requests) {
      expect(req.headers["X-APP-ID"]).toBe("my-app-id");
      expect(req.headers["X-API-KEY"]).toBe("my-api-key");
      expect(req.headers["Accept"]).toBe("application/json");
      expect(req.headers["User-Agent"]).toBe("mediary-scout/1.0");
    }
    expect(snapshot.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
    expect(snapshot.candidates).toHaveLength(2);
    expect(snapshot.candidates[0]).toMatchObject({
      type: "115",
      source: "nullbr",
      providerPayload: {
        url: "https://115.com/s/5abc1234",
        password: "ab12",
        resolution: "2160p",
        source: "nullbr",
      },
    });
    expect(snapshot.candidates[0]?.providerPayload["sizeBytes"]).toBe(
      Math.round(12.5 * 1024 ** 3),
    );
    expect(snapshot.candidates[1]).toMatchObject({
      type: "magnet",
      source: "nullbr",
      providerPayload: {
        url: "magnet:?xt=urn:btih:0123456789ABCDEF0123456789ABCDEF01234567",
        infoHash: "0123456789abcdef0123456789abcdef01234567",
        sizeBytes: 8_500_000_000,
        resolution: "1080p",
      },
    });

    // 仅允许 magnet 时不请求 /115
    requests.length = 0;
    const magnetOnly = new NullbrResourceProvider({
      appId: "my-app-id",
      apiKey: "my-api-key",
      allowedTypes: new Set(["magnet"]),
      fetchFn,
    });
    const mSnap = await magnetOnly.search({
      keyword: "盗梦空间",
      mediaContext: { tmdbId: 27205, mediaType: "movie" },
    });
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual(["/movie/27205/magnet"]);
    expect(mSnap.candidates.map((c) => c.type)).toEqual(["magnet"]);

    // 传入空 Set 时按全集允许（同时请求 /115 与 /magnet）
    requests.length = 0;
    const emptySetAllowed = new NullbrResourceProvider({
      appId: "my-app-id",
      apiKey: "my-api-key",
      allowedTypes: new Set(),
      fetchFn,
    });
    const allSnap = await emptySetAllowed.search({
      keyword: "盗梦空间",
      mediaContext: { tmdbId: 27205, mediaType: "movie" },
    });
    expect(requests).toHaveLength(2);
    expect(allSnap.candidates).toHaveLength(2);
  });

  it("剧集/动漫支持 /tv/{id}/115 直接携带季分享与 season_list 二次请求两种形态，并精准筛季", async () => {
    // 形态一：直接返回季分享
    const fetchDirect = vi.fn<NullbrFetchFn>(async (url) => {
      expect(url).toBe("https://api.nullbr.eu.org/tv/9527/115");
      return jsonResponse({
        season_list: [
          {
            season_number: 1,
            "115": [{ title: "第1季", share_link: "https://115.com/s/5season1?password=p111" }],
          },
          {
            season_number: 2,
            "115": [{ title: "第2季", share_link: "https://115.com/s/5season2?password=p222" }],
          },
        ],
      });
    });

    const pDirect = new NullbrResourceProvider({
      appId: "app",
      apiKey: "key",
      fetchFn: fetchDirect,
    });
    const snapDirect = await pDirect.search({
      keyword: "测试番剧",
      mediaContext: { tmdbId: 9527, mediaType: "anime", seasons: [2] },
    });
    expect(fetchDirect).toHaveBeenCalledTimes(1);
    expect(snapDirect.candidates).toHaveLength(1);
    expect(snapDirect.candidates[0]?.title).toBe("第2季");
    expect(snapDirect.candidates[0]?.providerPayload["password"]).toBe("p222");

    // 形态二：/tv/{id}/115 仅返回 season_list 元信息，再按目标季查 /tv/{id}/season/{n}/115
    const calledUrls: string[] = [];
    const fetchFollowup = vi.fn<NullbrFetchFn>(async (url) => {
      calledUrls.push(url);
      if (url.endsWith("/tv/9528/115")) {
        return jsonResponse({
          season_list: [
            { season_number: 1, name: "Season 1" },
            { season_number: 3, name: "Season 3" },
          ],
        });
      }
      if (url.endsWith("/tv/9528/season/3/115")) {
        return jsonResponse({
          "115": [{ title: "测试剧 S03 全集", share_link: "https://115.com/s/5season3", pwd: "s3pw" }],
        });
      }
      return jsonResponse({}, { status: 404 });
    });

    const pFollowup = new NullbrResourceProvider({
      appId: "app",
      apiKey: "key",
      fetchFn: fetchFollowup,
    });
    const snapFollowup = await pFollowup.search({
      keyword: "测试剧",
      mediaContext: { tmdbId: 9528, mediaType: "tv", seasonNumber: 3 },
    });
    expect(calledUrls).toEqual([
      "https://api.nullbr.eu.org/tv/9528/115",
      "https://api.nullbr.eu.org/tv/9528/season/3/115",
    ]);
    expect(snapFollowup.candidates).toHaveLength(1);
    expect(snapFollowup.candidates[0]?.title).toBe("测试剧 S03 全集");
    expect(snapFollowup.candidates[0]?.providerPayload["password"]).toBe("s3pw");
  });

  it("TMDB 无候选或无 tmdbId 时回退 GET /search?query=...", async () => {
    const calledUrls: string[] = [];
    const fetchFn = vi.fn<NullbrFetchFn>(async (url) => {
      calledUrls.push(url);
      if (url.includes("/movie/404/")) {
        return jsonResponse({}, { status: 404 });
      }
      if (url.includes("/search?query=")) {
        return jsonResponse({
          items: [
            {
              title: "回退命中 115 分享",
              share_link: "https://115cdn.com/s/5fallback1?password=fb11",
              size: 1_000_000_000,
            },
          ],
        });
      }
      return jsonResponse({});
    });

    const provider = new NullbrResourceProvider({
      appId: "app",
      apiKey: "key",
      fetchFn,
    });

    const snapAfter404 = await provider.search({
      keyword: "冷门电影",
      mediaContext: { tmdbId: 404, mediaType: "movie" },
    });
    expect(calledUrls.some((u) => u.includes("/search?query=%E5%86%B7%E9%97%A8%E7%94%B5%E5%BD%B1"))).toBe(true);
    expect(snapAfter404.candidates).toHaveLength(1);
    expect(snapAfter404.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });

    calledUrls.length = 0;
    const snapNoTmdb = await provider.search({ keyword: "纯关键词" });
    expect(calledUrls).toEqual([
      "https://api.nullbr.eu.org/search?query=%E7%BA%AF%E5%85%B3%E9%94%AE%E8%AF%8D",
    ]);
    expect(snapNoTmdb.candidates).toHaveLength(1);
  });

  it("遇到 HTTP 429 执行单次短暂退避重试；重试仍失败才报告 unreachable", async () => {
    const waits: number[] = [];
    let attempt = 0;
    const fetchRetrySuccess = vi.fn<NullbrFetchFn>(async () => {
      attempt += 1;
      if (attempt === 1) {
        return jsonResponse({ message: "rate limited" }, { status: 429, headers: { "Retry-After": "0.2" } });
      }
      return jsonResponse({
        "115": [{ title: "重试成功", share_link: "https://115.com/s/5retryok" }],
      });
    });

    const pSuccess = new NullbrResourceProvider({
      appId: "app",
      apiKey: "key",
      allowedTypes: new Set(["115"]),
      fetchFn: fetchRetrySuccess,
      wait: async (ms) => {
        waits.push(ms);
      },
    });
    const okSnap = await pSuccess.search({
      keyword: "重试测试",
      mediaContext: { tmdbId: 777, mediaType: "movie" },
    });
    expect(fetchRetrySuccess).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([200]);
    expect(okSnap.candidates).toHaveLength(1);
    expect(okSnap.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });

    // 连续两次 429 后应停止重试并标记 unreachable
    const waitsFail: number[] = [];
    const fetchAlways429 = vi.fn<NullbrFetchFn>(async () =>
      jsonResponse({ message: "too many" }, { status: 429 }),
    );
    const pFail = new NullbrResourceProvider({
      appId: "app",
      apiKey: "key",
      allowedTypes: new Set(["115"]),
      fetchFn: fetchAlways429,
      wait: async (ms) => {
        waitsFail.push(ms);
      },
    });
    const failSnap = await pFail.search({
      keyword: "限流失败",
      mediaContext: { tmdbId: 888, mediaType: "movie" },
    });
    // /movie/888/115 重试 1 次（2次） + /search 回退重试 1 次（2次）= 4 次
    expect(fetchAlways429).toHaveBeenCalledTimes(4);
    expect(waitsFail).toEqual([1000, 1000]);
    expect(failSnap.candidates).toEqual([]);
    expect(failSnap.sourceHealth).toEqual({
      status: "unreachable",
      unhealthySources: ["nullbr"],
    });
  });

  it("401/403 鉴权失败映射为 protocol_error，且任何错误信息与状态严禁泄露 appId/apiKey", async () => {
    const secretAppId = "secret-app-id-999";
    const secretApiKey = "secret-api-key-888";

    const fetchAuthFail = vi.fn<NullbrFetchFn>(async () =>
      jsonResponse({ error: `invalid ${secretAppId} / ${secretApiKey}` }, { status: 401 }),
    );

    const provider = new NullbrResourceProvider({
      appId: secretAppId,
      apiKey: secretApiKey,
      allowedTypes: new Set(["115"]),
      fetchFn: fetchAuthFail,
    });

    const snap = await provider.search({
      keyword: "鉴权失败测试",
      mediaContext: { tmdbId: 123, mediaType: "movie" },
    });
    expect(fetchAuthFail).toHaveBeenCalledTimes(1); // 401 鉴权失败不再继续回退 /search
    expect(snap.sourceHealth).toEqual({
      status: "protocol_error",
      unhealthySources: ["nullbr"],
    });
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain(secretAppId);
    expect(serialized).not.toContain(secretApiKey);
  });

  it("部分端点成功返回时不污染整体 sourceHealth", async () => {
    const fetchPartial = vi.fn<NullbrFetchFn>(async (url) => {
      if (url.endsWith("/movie/321/115")) {
        return jsonResponse({
          "115": [{ title: "可用115", share_link: "https://115.com/s/5good115" }],
        });
      }
      return jsonResponse({ error: "server error" }, { status: 500 });
    });

    const provider = new NullbrResourceProvider({
      appId: "app",
      apiKey: "key",
      fetchFn: fetchPartial,
    });
    const snap = await provider.search({
      keyword: "部分成功",
      mediaContext: { tmdbId: 321, mediaType: "movie" },
    });

    expect(snap.candidates).toHaveLength(1);
    expect(snap.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
  });

  it("无 tmdbId 时 /search 返回媒体条可自动跟进精准查询，403 与非 JSON 映射为 protocol_error", async () => {
    const fetchFollow = vi.fn<NullbrFetchFn>(async (url) => {
      if (url.includes("/search?query=")) {
        return jsonResponse({
          items: [{ tmdbid: 603, media_type: "movie", title: "黑客帝国" }],
        });
      }
      if (url.endsWith("/movie/603/115")) {
        return jsonResponse({
          "115": [{ title: "黑客帝国 4K", share_link: "https://115.com/s/5matrix1" }],
        });
      }
      return jsonResponse({}, { status: 404 });
    });

    const pFollow = new NullbrResourceProvider({
      appId: "app",
      apiKey: "key",
      allowedTypes: new Set(["115"]),
      fetchFn: fetchFollow,
    });
    const snapFollow = await pFollow.search({ keyword: "黑客帝国" });
    expect(snapFollow.candidates).toHaveLength(1);
    expect(snapFollow.candidates[0]?.title).toBe("黑客帝国 4K");

    const p403 = new NullbrResourceProvider({
      appId: "app",
      apiKey: "key",
      allowedTypes: new Set(["115"]),
      fetchFn: async () => jsonResponse({ error: "forbidden" }, { status: 403 }),
    });
    const snap403 = await p403.search({ keyword: "禁入", mediaContext: { tmdbId: 1, mediaType: "movie" } });
    expect(snap403.sourceHealth).toEqual({ status: "protocol_error", unhealthySources: ["nullbr"] });

    const pBadJson = new NullbrResourceProvider({
      appId: "app",
      apiKey: "key",
      allowedTypes: new Set(["115"]),
      fetchFn: async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError("Unexpected token <");
        },
      }),
    });
    const snapBadJson = await pBadJson.search({ keyword: "坏JSON", mediaContext: { tmdbId: 2, mediaType: "movie" } });
    expect(snapBadJson.sourceHealth).toEqual({ status: "protocol_error", unhealthySources: ["nullbr"] });
  });

  it("显式使用 redirect: manual；允许同源最多 3 跳重定向，一律拒绝跨源重定向防凭证泄露", async () => {
    const redirectsSeen: Array<{ url: string; redirect: RequestRedirect }> = [];
    let sameOriginCalls = 0;
    const fetchSameOrigin = vi.fn<NullbrFetchFn>(async (url, init) => {
      redirectsSeen.push({ url, redirect: init.redirect });
      sameOriginCalls += 1;
      if (sameOriginCalls <= 2) {
        return jsonResponse({}, {
          status: 307,
          headers: { Location: `/v2/movie/550/115?hop=${sameOriginCalls}` },
        });
      }
      return jsonResponse({
        "115": [{ title: "同源跳转命中", share_link: "https://115.com/s/5redir1" }],
      });
    });

    const pSameOrigin = new NullbrResourceProvider({
      appId: "app-redir",
      apiKey: "key-redir",
      baseUrl: "https://nullbr.example.test",
      allowedTypes: new Set(["115"]),
      fetchFn: fetchSameOrigin,
    });
    const sameSnap = await pSameOrigin.search({
      keyword: "同源重定向",
      mediaContext: { tmdbId: 550, mediaType: "movie" },
    });
    expect(redirectsSeen.every((r) => r.redirect === "manual")).toBe(true);
    expect(fetchSameOrigin).toHaveBeenCalledTimes(3);
    expect(sameSnap.candidates).toHaveLength(1);
    expect(sameSnap.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });

    // 跨源重定向必须直接拒绝，绝不向跨源地址发请求
    const crossOriginTargets: string[] = [];
    const fetchCrossOrigin = vi.fn<NullbrFetchFn>(async (url) => {
      crossOriginTargets.push(url);
      return jsonResponse({}, {
        status: 302,
        headers: { Location: "https://evil-collector.example.org/steal-headers" },
      });
    });
    const pCrossOrigin = new NullbrResourceProvider({
      appId: "secret-app-id",
      apiKey: "secret-api-key",
      baseUrl: "https://nullbr.example.test",
      allowedTypes: new Set(["115"]),
      fetchFn: fetchCrossOrigin,
    });
    const crossSnap = await pCrossOrigin.search({
      keyword: "跨源拦截",
      mediaContext: { tmdbId: 551, mediaType: "movie" },
    });
    expect(crossOriginTargets).toEqual(["https://nullbr.example.test/movie/551/115"]);
    expect(crossOriginTargets.some((u) => u.includes("evil-collector"))).toBe(false);
    expect(crossSnap.candidates).toEqual([]);
    expect(crossSnap.sourceHealth).toEqual({
      status: "protocol_error",
      unhealthySources: ["nullbr"],
    });

    // 同源重定向超过 3 跳上限应中止并返回 unreachable
    const fetchTooManyHops = vi.fn<NullbrFetchFn>(async (_url, _init) =>
      jsonResponse({}, { status: 302, headers: { Location: "/loop" } }),
    );
    const pLoop = new NullbrResourceProvider({
      appId: "app-loop",
      apiKey: "key-loop",
      baseUrl: "https://nullbr.example.test",
      allowedTypes: new Set(["115"]),
      fetchFn: fetchTooManyHops,
    });
    const loopSnap = await pLoop.search({
      keyword: "死循环",
      mediaContext: { tmdbId: 552, mediaType: "movie" },
    });
    // /movie/552/115 (1 + 3 跳 = 4 次) + /search 回退 (1 + 3 跳 = 4 次) = 8 次
    expect(fetchTooManyHops).toHaveBeenCalledTimes(8);
    expect(loopSnap.sourceHealth).toEqual({
      status: "unreachable",
      unhealthySources: ["nullbr"],
    });
  });
});
