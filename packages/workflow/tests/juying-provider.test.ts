import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  JuyingClient,
  type JuyingFetchFn,
  type JuyingResponseLike,
} from "../src/community/juying-client.js";
import { JuyingResourceProvider } from "../src/community/juying-provider.js";

const JUYING_SESSION_CACHE_SYMBOL = Symbol.for("media-track.juying-session-cache.v1");

function jsonResponse(
  data: unknown,
  init: { status?: number; headers?: Record<string, string>; setCookies?: string[] } = {},
): JuyingResponseLike {
  const status = init.status ?? 200;
  const headerMap = new Map<string, string>(
    Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const setCookies = init.setCookies ?? [];
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => headerMap.get(name.toLowerCase()) ?? null,
      ...(setCookies.length > 0 ? { getSetCookie: () => [...setCookies] } : {}),
    },
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

function clearSessionRegistry(): void {
  const root = globalThis as Record<PropertyKey, unknown>;
  delete root[JUYING_SESSION_CACHE_SYMBOL];
}

const originalRehearsal = process.env.MEDIA_TRACK_REHEARSAL;

beforeEach(() => {
  clearSessionRegistry();
});

afterEach(() => {
  clearSessionRegistry();
  if (originalRehearsal === undefined) {
    delete process.env.MEDIA_TRACK_REHEARSAL;
  } else {
    process.env.MEDIA_TRACK_REHEARSAL = originalRehearsal;
  }
});

describe("JuyingClient 与 JuyingResourceProvider", () => {
  it("校验聚影 baseUrl（拒绝非本地 http、非法协议、userinfo 及链路本地 SSRF 地址）", () => {
    expect(() =>
      new JuyingClient({
        baseUrl: "http://juying.example.com",
        username: "u",
        password: "p",
      }),
    ).toThrow("https://");

    expect(() =>
      new JuyingClient({
        baseUrl: "ftp://juying.example.com",
        username: "u",
        password: "p",
      }),
    ).toThrow("协议");

    expect(() =>
      new JuyingClient({
        baseUrl: "https://user:pass@juying.example.com",
        username: "u",
        password: "p",
      }),
    ).toThrow("用户名或密码");

    expect(() =>
      new JuyingClient({
        baseUrl: "https://169.254.169.254",
        username: "u",
        password: "p",
      }),
    ).toThrow("安全策略");

    const localClient = new JuyingClient({
      baseUrl: "http://127.0.0.1:8080/",
      username: "u",
      password: "p",
    });
    expect(localClient.baseUrl).toBe("http://127.0.0.1:8080");
  });

  it("演练模式（MEDIA_TRACK_REHEARSAL=1）禁止任何外网请求（search 与 accessResource）", async () => {
    process.env.MEDIA_TRACK_REHEARSAL = "1";
    const fetchFn = vi.fn<JuyingFetchFn>();
    const provider = new JuyingResourceProvider({
      accountId: "acct_rehearsal",
      baseUrl: "https://juying.example.test",
      username: "alice",
      password: "secret-password",
      fetchFn,
      now: () => "2026-12-25T00:00:00.000Z",
    });

    const snapshot = await provider.search({
      keyword: "盗梦空间",
      workflowRunId: "run-rehearsal",
      mediaContext: { tmdbId: 27205, mediaType: "movie" },
    });
    const accessRes = await provider.accessResource("res-1");

    expect(fetchFn).not.toHaveBeenCalled();
    expect(snapshot.candidates).toEqual([]);
    expect(snapshot.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
    expect(accessRes).toEqual({
      ok: false,
      deadLink: false,
      notCharged: true,
      reason: expect.stringContaining("演练模式"),
    });
  });

  it("完整执行 4 步 WebAPI 流程，且 search() 阶段绝不调用 /access/", async () => {
    const calls: Array<{ method: string; url: string; headers: Record<string, string>; redirect: RequestRedirect }> = [];
    const fetchFn = vi.fn<JuyingFetchFn>(async (url, init) => {
      calls.push({
        method: init.method,
        url,
        headers: init.headers,
        redirect: init.redirect,
      });

      if (url === "https://juying.example.test/api/csrf/") {
        return jsonResponse(
          { csrfToken: "csrf-json-1" },
          { setCookies: ["csrftoken=csrf-cookie-1; Path=/; HttpOnly"] },
        );
      }
      if (url === "https://juying.example.test/api/app/login/") {
        expect(init.headers["X-CSRFToken"]).toBe("csrf-json-1");
        expect(init.headers["Cookie"]).toContain("csrftoken=csrf-cookie-1");
        expect(JSON.parse(init.body ?? "{}")).toEqual({
          username: "alice",
          password: "pw-secret",
        });
        return jsonResponse({
          token: "jy-token-1",
          expires_in: 3600,
        });
      }
      if (url === "https://juying.example.test/api/app/movies/?tmdb_id=27205") {
        expect(init.headers["Authorization"]).toBe("Bearer jy-token-1");
        return jsonResponse({
          results: [
            { id: 88, title: "盗梦空间（剧集同ID干扰项）", tmdb_id: 27205, media_type: "tv", year: 2010 },
            { id: 101, title: "盗梦空间", tmdb_id: 27205, media_type: "movie", year: 2010 },
          ],
        });
      }
      if (url === "https://juying.example.test/api/app/movie/101/resources/") {
        return jsonResponse({
          resources: [
            {
              id: 5001,
              title: "盗梦空间.2010.2160p.免费直出",
              url: "https://pan.quark.cn/s/abc123456789",
              password: "qk88",
              unlock_cost: 0,
              size: "14.2 GB",
              resolution: "2160p",
              datetime: "2026-12-01T10:00:00Z",
            },
            {
              id: 5002,
              title: "盗梦空间.2010.115原盘.需积分取链",
              drive_brand: "115",
              unlock_cost: 5,
              requires_unlock: true,
              size_bytes: 42_000_000_000,
              resolution: "4K",
            },
            {
              id: 5003,
              title: "盗梦空间.2010.免费延迟取链",
              drive_type: "tianyi",
              unlock_cost: 0,
              requires_unlock: true,
            },
          ],
        });
      }
      if (url === "https://juying.example.test/api/app/resource/5002/access/") {
        return jsonResponse({
          url: "https://115.com/s/5xyz9876",
          password: "mima",
        });
      }
      return jsonResponse({}, { status: 404 });
    });

    const provider = new JuyingResourceProvider({
      accountId: "acct_1",
      baseUrl: "https://juying.example.test",
      username: "alice",
      password: "pw-secret",
      fetchFn,
      now: () => "2026-12-25T08:00:00.000Z",
    });

    const snapshot = await provider.search({
      keyword: "盗梦空间",
      workflowRunId: "run-jy-1",
      mediaContext: { tmdbId: 27205, mediaType: "movie", year: 2010 },
    });

    // 验证全部请求均强制 redirect: "manual" 且 search() 阶段绝不调用 /access/
    expect(calls.every((c) => c.redirect === "manual")).toBe(true);
    expect(calls.some((c) => c.url.includes("/access/"))).toBe(false);
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "GET /api/csrf/",
      "POST /api/app/login/",
      "GET /api/app/movies/",
      "GET /api/app/movie/101/resources/",
    ]);

    expect(snapshot.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
    expect(snapshot.candidates).toHaveLength(3);

    // 候选 0：免费直出直接填充 url
    expect(snapshot.candidates[0]).toMatchObject({
      type: "quark",
      source: "juying",
      providerPayload: {
        communitySource: "juying",
        communitySlug: "5001",
        requiresUnlock: false,
        unlockCost: 0,
        driveBrandHint: "quark",
        url: "https://pan.quark.cn/s/abc123456789",
        password: "qk88",
        resolution: "2160p",
      },
    });
    expect(snapshot.candidates[0]?.providerPayload["sizeBytes"]).toBe(
      Math.round(14.2 * 1024 ** 3),
    );

    // 候选 1：付费延迟取链占位候选
    expect(snapshot.candidates[1]).toMatchObject({
      type: "115",
      source: "juying",
      providerPayload: {
        communitySource: "juying",
        communitySlug: "5002",
        unlockRef: "5002",
        requiresUnlock: true,
        unlockCost: 5,
        driveBrandHint: "115",
        url: "",
        sizeBytes: 42_000_000_000,
      },
    });

    // 候选 2：免费延迟取链占位候选
    expect(snapshot.candidates[2]).toMatchObject({
      type: "tianyi",
      source: "juying",
      providerPayload: {
        communitySource: "juying",
        communitySlug: "5003",
        unlockRef: "5003",
        requiresUnlock: true,
        unlockCost: 0,
        driveBrandHint: "tianyi",
        url: "",
      },
    });

    // 后续由 resolver 按需取链：此时才触发 /api/app/resource/5002/access/，且复用缓存会话无需重新登录
    const unlocked = await provider.accessResource("5002");
    expect(unlocked).toEqual({
      ok: true,
      url: "https://115.com/s/5xyz9876",
      password: "mima",
      driveBrand: "115",
    });
    expect(calls.filter((c) => c.url.includes("/api/app/login/"))).toHaveLength(1);
    expect(calls.at(-1)).toMatchObject({
      method: "POST",
      url: "https://juying.example.test/api/app/resource/5002/access/",
    });
  });

  it("tmdb_id 未命中或缺失时回退 keyword 检索并按归一化片名+年份匹配", async () => {
    const requestedUrls: string[] = [];
    const fetchFn = vi.fn<JuyingFetchFn>(async (url) => {
      requestedUrls.push(url);
      if (url.endsWith("/api/csrf/")) {
        return jsonResponse({ csrfToken: "c1" });
      }
      if (url.endsWith("/api/app/login/")) {
        return jsonResponse({ token: "tok-fallback" });
      }
      if (url.includes("/api/app/movies/?tmdb_id=999999")) {
        return jsonResponse({ results: [] });
      }
      if (url.includes("/api/app/movies/?keyword=")) {
        return jsonResponse({
          results: [
            { id: 201, title: "沙丘", year: 1984, media_type: "movie" },
            { id: 202, title: "沙丘：第一部", original_title: "Dune: Part One", year: 2021, media_type: "movie" },
            { id: 203, title: "沙丘", original_title: "Dune", year: 2021, media_type: "movie" },
          ],
        });
      }
      if (url.endsWith("/api/app/movie/203/resources/")) {
        return jsonResponse([
          {
            id: "r-203",
            title: "Dune.2021.123",
            url: "https://www.123pan.com/s/abcd-1234",
            unlock_cost: 0,
          },
        ]);
      }
      return jsonResponse({}, { status: 404 });
    });

    const provider = new JuyingResourceProvider({
      accountId: "acct_kw",
      baseUrl: "https://juying.example.test",
      username: "bob",
      password: "pw",
      fetchFn,
    });

    const snapshot = await provider.search({
      keyword: "沙丘！",
      mediaContext: {
        tmdbId: 999999,
        mediaType: "movie",
        title: "沙丘",
        year: 2021,
      },
    });

    expect(requestedUrls.some((u) => u.includes("tmdb_id=999999"))).toBe(true);
    expect(requestedUrls.some((u) => u.includes("keyword=%E6%B2%99%E4%B8%98%EF%BC%81"))).toBe(true);
    expect(snapshot.candidates).toHaveLength(1);
    expect(snapshot.candidates[0]).toMatchObject({
      type: "123",
      providerPayload: {
        communitySlug: "r-203",
        url: "https://www.123pan.com/s/abcd-1234",
      },
    });
  });

  it("accessResource 兼容 405 回退 GET，且正确分类 404 死链与 402 未扣分失败", async () => {
    const methods: string[] = [];
    const fetchFn = vi.fn<JuyingFetchFn>(async (url, init) => {
      if (url.endsWith("/api/csrf/")) return jsonResponse({ csrfToken: "c1" });
      if (url.endsWith("/api/app/login/")) return jsonResponse({ token: "t1" });
      if (url.endsWith("/api/app/resource/res-405/access/")) {
        methods.push(init.method);
        if (init.method === "POST") {
          return jsonResponse({ detail: "Method Not Allowed" }, { status: 405 });
        }
        return jsonResponse({
          data: {
            share_url: "https://drive.uc.cn/s/uc123456",
            extract_code: "uc99",
          },
        });
      }
      if (url.endsWith("/api/app/resource/res-404/access/")) {
        return jsonResponse({ message: "资源不存在" }, { status: 404 });
      }
      if (url.endsWith("/api/app/resource/res-402/access/")) {
        return jsonResponse({ message: "积分不足" }, { status: 402 });
      }
      return jsonResponse({ message: "服务器异常" }, { status: 500 });
    });

    const client = new JuyingClient({
      accountId: "acct_access",
      baseUrl: "https://juying.example.test",
      username: "u",
      password: "p",
      fetchFn,
    });

    const res405 = await client.accessResource("res-405");
    expect(methods).toEqual(["POST", "GET"]);
    expect(res405).toEqual({
      ok: true,
      url: "https://drive.uc.cn/s/uc123456",
      password: "uc99",
      driveBrand: "uc",
    });

    const res404 = await client.accessResource("res-404");
    expect(res404).toMatchObject({
      ok: false,
      deadLink: true,
      notCharged: true,
    });

    const res402 = await client.accessResource("res-402");
    expect(res402).toMatchObject({
      ok: false,
      deadLink: false,
      notCharged: true,
    });
  });

  it("并发请求遇到 401 时按 juying:<accountId>:<baseUrl> 持锁单飞重登仅 1 次", async () => {
    let loginCount = 0;
    let csrfCount = 0;
    let activeToken = "stale-token";

    // 先预置一个即将被服务端判为失效的旧缓存会话
    const seedFetch: JuyingFetchFn = async (url) => {
      if (url.endsWith("/api/csrf/")) return jsonResponse({ csrfToken: "c-seed" });
      if (url.endsWith("/api/app/login/")) return jsonResponse({ token: "stale-token" });
      return jsonResponse({ results: [] });
    };
    const seedClient = new JuyingClient({
      accountId: "acct_concurrent",
      baseUrl: "https://juying.example.test",
      username: "alice",
      password: "pw",
      fetchFn: seedFetch,
    });
    await seedClient.searchMovies({ keyword: "预热" });

    const fetchFn = vi.fn<JuyingFetchFn>(async (url, init) => {
      if (url.endsWith("/api/csrf/")) {
        csrfCount += 1;
        await new Promise((r) => setTimeout(r, 15));
        return jsonResponse({ csrfToken: `csrf-${csrfCount}` });
      }
      if (url.endsWith("/api/app/login/")) {
        loginCount += 1;
        await new Promise((r) => setTimeout(r, 15));
        activeToken = `fresh-token-${loginCount}`;
        return jsonResponse({ token: activeToken, expires_in: 3600 });
      }
      if (url.includes("/api/app/movies/")) {
        if (init.headers["Authorization"] !== `Bearer ${activeToken}` || activeToken === "stale-token") {
          return jsonResponse({ detail: "Token expired" }, { status: 401 });
        }
        return jsonResponse({
          results: [{ id: 77, title: "星际穿越", tmdb_id: 157336, media_type: "movie" }],
        });
      }
      if (url.endsWith("/api/app/movie/77/resources/")) {
        return jsonResponse([
          { id: "r-77", title: "星际穿越.115", url: "https://115.com/s/5interstellar", unlock_cost: 0 },
        ]);
      }
      return jsonResponse({}, { status: 404 });
    });

    const provider = new JuyingResourceProvider({
      accountId: "acct_concurrent",
      baseUrl: "https://juying.example.test",
      username: "alice",
      password: "pw",
      fetchFn,
    });

    const results = await Promise.all([
      provider.search({ keyword: "星际穿越", mediaContext: { tmdbId: 157336, mediaType: "movie" } }),
      provider.search({ keyword: "星际穿越", mediaContext: { tmdbId: 157336, mediaType: "movie" } }),
      provider.search({ keyword: "星际穿越", mediaContext: { tmdbId: 157336, mediaType: "movie" } }),
      provider.search({ keyword: "星际穿越", mediaContext: { tmdbId: 157336, mediaType: "movie" } }),
    ]);

    expect(csrfCount).toBe(1);
    expect(loginCount).toBe(1);
    for (const snap of results) {
      expect(snap.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
      expect(snap.candidates).toHaveLength(1);
    }
  });

  it("强制 redirect: manual 并阻断 302 重定向，且错误消息脱敏零密码/Token 泄露", async () => {
    const fetchFn = vi.fn<JuyingFetchFn>(async (url, init) => {
      expect(init.redirect).toBe("manual");
      if (url.endsWith("/api/csrf/")) {
        return jsonResponse({ csrfToken: "super-csrf-secret" });
      }
      if (url.endsWith("/api/app/login/")) {
        return jsonResponse({ token: "super-jwt-secret" });
      }
      if (url.includes("/api/app/movies/")) {
        return jsonResponse(
          {},
          { status: 302, headers: { location: "https://evil.example.test/steal" } },
        );
      }
      if (url.includes("/access/")) {
        throw new Error("upstream failed with password=my-raw-password and Bearer super-jwt-secret");
      }
      return jsonResponse({}, { status: 404 });
    });

    const provider = new JuyingResourceProvider({
      accountId: "acct_sec",
      baseUrl: "https://juying.example.test",
      username: "alice",
      password: "my-raw-password",
      fetchFn,
    });

    const snap = await provider.search({ keyword: "测试片" });
    expect(snap.sourceHealth).toEqual({
      status: "protocol_error",
      unhealthySources: ["juying"],
    });
    // 确认未跟随跳转至 evil.example.test
    expect(fetchFn.mock.calls.some(([u]) => u.includes("evil.example.test"))).toBe(false);

    const accessErr = await provider.accessResource("res-err");
    expect(accessErr.ok).toBe(false);
    if (!accessErr.ok) {
      expect(accessErr.reason).not.toContain("my-raw-password");
      expect(accessErr.reason).not.toContain("super-jwt-secret");
      expect(accessErr.reason).toContain("[REDACTED]");
    }
  });

  it("支持 allowedTypes 过滤、多账号会话隔离，并准确区分 protocol_error 与 unreachable", async () => {
    const tokensSeenByMovieApi: string[] = [];
    const fetchFn = vi.fn<JuyingFetchFn>(async (url, init) => {
      if (url.endsWith("/api/csrf/")) {
        return jsonResponse({ csrfToken: "c" });
      }
      if (url.endsWith("/api/app/login/")) {
        const body = JSON.parse(init.body ?? "{}") as { username: string };
        if (body.username === "bad-user") {
          return jsonResponse({ detail: "invalid credentials" }, { status: 401 });
        }
        return jsonResponse({ token: `tok-${body.username}` });
      }
      if (url.includes("/api/app/movies/")) {
        const auth = init.headers["Authorization"] ?? "";
        tokensSeenByMovieApi.push(auth);
        if (auth === "Bearer tok-server-500") {
          return jsonResponse({ message: "upstream busy" }, { status: 503 });
        }
        return jsonResponse({ results: [{ id: 301, title: "测试电影", tmdb_id: 301, media_type: "movie" }] });
      }
      if (url.endsWith("/api/app/movie/301/resources/")) {
        return jsonResponse([
          { id: "r-quark", title: "夸克直链", url: "https://pan.quark.cn/s/qk1", unlock_cost: 0 },
          { id: "r-115", title: "115延迟", drive_brand: "115", requires_unlock: true, unlock_cost: 3 },
          { id: "r-unknown", title: "未知盘延迟", requires_unlock: true, unlock_cost: 1 },
        ]);
      }
      return jsonResponse({}, { status: 404 });
    });

    const p1 = new JuyingResourceProvider({
      accountId: "acct_a",
      baseUrl: "https://juying.example.test",
      username: "user-a",
      password: "p1",
      allowedTypes: ["115"],
      fetchFn,
    });
    const p2 = new JuyingResourceProvider({
      accountId: "acct_b",
      baseUrl: "https://juying.example.test",
      username: "user-b",
      password: "p2",
      fetchFn,
    });

    const s1 = await p1.search({ keyword: "测试电影", mediaContext: { tmdbId: 301, mediaType: "movie" } });
    await p2.search({ keyword: "测试电影", mediaContext: { tmdbId: 301, mediaType: "movie" } });

    expect(tokensSeenByMovieApi).toEqual(["Bearer tok-user-a", "Bearer tok-user-b"]);
    // allowedTypes: ["115"] 过滤掉夸克直链，保留 115 与未知品牌延迟候选
    expect(s1.candidates.map((c) => c.providerPayload["communitySlug"])).toEqual([
      "r-115",
      "r-unknown",
    ]);

    const badAuthProvider = new JuyingResourceProvider({
      accountId: "acct_bad",
      baseUrl: "https://juying.example.test",
      username: "bad-user",
      password: "wrong",
      fetchFn,
    });
    const badAuthSnap = await badAuthProvider.search({ keyword: "测试" });
    expect(badAuthSnap.sourceHealth).toEqual({
      status: "protocol_error",
      unhealthySources: ["juying"],
    });

    const err503Provider = new JuyingResourceProvider({
      accountId: "acct_503",
      baseUrl: "https://juying.example.test",
      username: "server-500",
      password: "p",
      fetchFn,
    });
    const err503Snap = await err503Provider.search({ keyword: "测试" });
    expect(err503Snap.sourceHealth).toEqual({
      status: "unreachable",
      unhealthySources: ["juying"],
    });
  });
});
