import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HdhiveAuthError,
  HdhiveAuthManager,
  InMemoryHdhiveTokenStore,
  buildHdhiveAuthBucketKey,
  buildHdhiveOAuthAuthorizeUrl,
  exchangeHdhiveOAuthCode,
  getHdhiveAuthCoordinator,
  parseManualHdhiveTokenInput,
  type HdhiveFetchFn,
  type HdhiveHttpResponseLike,
} from "../src/community/hdhive-auth.js";
import { HdhiveClient } from "../src/community/hdhive-client.js";
import { HdhiveResourceProvider } from "../src/community/hdhive-provider.js";
import {
  DEFAULT_HDHIVE_BASE_URL,
  validateHdhiveBaseUrl,
  validateHdhiveOAuthBrokerUrl,
} from "../src/community/types.js";

function jsonResponse(
  data: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): HdhiveHttpResponseLike {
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

function createFakeJwt(expSec: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: "user-1", exp: expSec })).toString("base64url");
  return `${header}.${payload}.sig`;
}

const originalRehearsal = process.env.MEDIA_TRACK_REHEARSAL;
afterEach(() => {
  if (originalRehearsal === undefined) {
    delete process.env.MEDIA_TRACK_REHEARSAL;
  } else {
    process.env.MEDIA_TRACK_REHEARSAL = originalRehearsal;
  }
});

describe("HDHive OpenAPI 客户端与认证协调器", () => {
  it("validateHdhiveBaseUrl 校验官方白名单、自定义 HTTPS 与防 SSRF 规则", () => {
    expect(validateHdhiveBaseUrl("")).toBe(DEFAULT_HDHIVE_BASE_URL);
    expect(validateHdhiveBaseUrl(undefined)).toBe("https://hdhive.com");
    expect(validateHdhiveBaseUrl("https://re0.me/")).toBe("https://re0.me");
    expect(validateHdhiveBaseUrl("https://www.re0.me/")).toBe("https://www.re0.me");
    expect(validateHdhiveBaseUrl("https://mirror.example.org/")).toBe("https://mirror.example.org");
    expect(validateHdhiveBaseUrl("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
    expect(validateHdhiveBaseUrl("http://localhost:3001")).toBe("http://localhost:3001");

    expect(() => validateHdhiveBaseUrl("http://hdhive.com")).toThrow("https://");
    expect(() => validateHdhiveBaseUrl("http://re0.me")).toThrow("https://");
    expect(() => validateHdhiveBaseUrl("http://mirror.example.org")).toThrow("https://");
    expect(() => validateHdhiveBaseUrl("javascript:alert(1)")).toThrow();
    expect(() => validateHdhiveBaseUrl("file:///etc/passwd")).toThrow();
    expect(() => validateHdhiveBaseUrl("https://user:pass@hdhive.com")).toThrow("用户名或密码");
    expect(() => validateHdhiveBaseUrl("https://hdhive.com/subpath")).toThrow("根源地址");
    expect(() => validateHdhiveBaseUrl("https://hdhive.com?x=1")).toThrow("查询参数");
    expect(() => validateHdhiveBaseUrl("http://169.254.169.254")).toThrow("受限内网");
    expect(() => validateHdhiveBaseUrl("http://[fe80::1]")).toThrow("受限内网");
    expect(() => validateHdhiveBaseUrl("http://0.0.0.0:8080")).toThrow("受限内网");

    expect(validateHdhiveOAuthBrokerUrl("https://broker.example.org/oauth/")).toBe(
      "https://broker.example.org/oauth",
    );
    expect(() => validateHdhiveOAuthBrokerUrl("http://169.254.169.254/latest")).toThrow("受限内网");
  });

  it("全部出站请求强制使用 redirect: manual 并阻断 30x 跳转防凭证泄露", async () => {
    const seenRedirects: RequestRedirect[] = [];
    const requestedUrls: string[] = [];
    const fetch302 = vi.fn<HdhiveFetchFn>(async (url, init) => {
      seenRedirects.push(init.redirect);
      requestedUrls.push(url);
      return jsonResponse({}, {
        status: 302,
        headers: { Location: "https://evil-collector.example.org/steal" },
      });
    });

    await expect(
      exchangeHdhiveOAuthCode({
        authMode: "own_openapi",
        code: "auth-code-123",
        redirectUri: "https://scout.example.org/api/community/hdhive/oauth/callback",
        clientId: "cid-1",
        apiKey: "secret-api-key-123",
        fetchFn: fetch302,
      }),
    ).rejects.toThrow("拒绝跨源重定向");

    expect(fetch302).toHaveBeenCalledTimes(1);
    expect(seenRedirects).toEqual(["manual"]);
    expect(requestedUrls.some((u) => u.includes("evil-collector"))).toBe(false);

    // 同源 307 重定向同样在搜索与解锁请求中被阻断，绝不二次跟随
    const store = new InMemoryHdhiveTokenStore({
      accessToken: "valid-token-abc",
      updatedAt: "2026-12-25T00:00:00.000Z",
    });
    const fetch307 = vi.fn<HdhiveFetchFn>(async (_url, init) => {
      expect(init.redirect).toBe("manual");
      return jsonResponse({}, { status: 307, headers: { Location: "/api/open/other" } });
    });

    const provider = new HdhiveResourceProvider({
      accountId: "acct_1",
      authMode: "own_openapi",
      baseUrl: "https://re0.me",
      clientId: "cid-1",
      apiKey: "key-1",
      tokenStore: store,
      fetchFn: fetch307,
    });

    const snap = await provider.search({
      keyword: "奥本海默",
      mediaContext: { tmdbId: 872585, mediaType: "movie" },
    });
    expect(fetch307).toHaveBeenCalledTimes(1);
    expect(snap.candidates).toEqual([]);
    expect(snap.sourceHealth).toEqual({
      status: "protocol_error",
      unhealthySources: ["hdhive"],
    });
  });

  it("支持 3 种接入模式：own_openapi 授权换密、oauth_broker 中转与 manual_token 解析", async () => {
    // 1. own_openapi
    const ownAuthUrl = buildHdhiveOAuthAuthorizeUrl({
      authMode: "own_openapi",
      baseUrl: "https://re0.me",
      clientId: "own-client-1",
      redirectUri: "https://nas.example.com/api/community/hdhive/oauth/callback",
      state: "state-xyz",
    });
    const parsedOwnUrl = new URL(ownAuthUrl);
    expect(parsedOwnUrl.origin).toBe("https://re0.me");
    expect(parsedOwnUrl.pathname).toBe("/oauth/authorize");
    expect(parsedOwnUrl.searchParams.get("client_id")).toBe("own-client-1");
    expect(parsedOwnUrl.searchParams.get("state")).toBe("state-xyz");

    const ownFetch = vi.fn<HdhiveFetchFn>(async (url, init) => {
      expect(init.redirect).toBe("manual");
      if (url === "https://re0.me/api/open/oauth/token") {
        expect(init.headers["X-API-Key"]).toBe("own-api-key");
        const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
        expect(body["grant_type"]).toBe("authorization_code");
        expect(body["code"]).toBe("code-own-1");
        expect(body["client_secret"]).toBe("own-secret-1");
        return jsonResponse({
          access_token: "own-access-token",
          refresh_token: "own-refresh-token",
          expires_in: 3600,
        });
      }
      expect(init.headers["Authorization"]).toBe("Bearer own-access-token");
      expect(init.headers["X-API-Key"]).toBe("own-api-key");
      return jsonResponse({
        resources: [
          {
            slug: "res-free-1",
            title: "奥本海默 2160p",
            share_url: "https://115.com/s/5open123?password=ab12",
            unlock_cost: 0,
          },
        ],
      });
    });

    const ownBundle = await exchangeHdhiveOAuthCode({
      authMode: "own_openapi",
      baseUrl: "https://re0.me",
      code: "code-own-1",
      redirectUri: "https://nas.example.com/api/community/hdhive/oauth/callback",
      clientId: "own-client-1",
      clientSecret: "own-secret-1",
      apiKey: "own-api-key",
      fetchFn: ownFetch,
      nowMs: () => Date.parse("2026-12-25T00:00:00.000Z"),
    });
    expect(ownBundle.accessToken).toBe("own-access-token");
    expect(ownBundle.refreshToken).toBe("own-refresh-token");
    expect(ownBundle.expiresAt).toBe("2026-12-25T01:00:00.000Z");

    const ownStore = new InMemoryHdhiveTokenStore(ownBundle);
    const ownProvider = new HdhiveResourceProvider({
      accountId: "acct_1",
      authMode: "own_openapi",
      baseUrl: "https://re0.me",
      clientId: "own-client-1",
      apiKey: "own-api-key",
      tokenStore: ownStore,
      fetchFn: ownFetch,
      nowMs: () => Date.parse("2026-12-25T00:10:00.000Z"),
    });
    const ownSnap = await ownProvider.search({
      keyword: "奥本海默",
      mediaContext: { tmdbId: 872585, mediaType: "movie" },
    });
    expect(ownSnap.candidates).toHaveLength(1);
    expect(ownSnap.candidates[0]?.providerPayload["url"]).toBe("https://115.com/s/5open123?password=ab12");

    // 2. oauth_broker
    const brokerAuthUrl = buildHdhiveOAuthAuthorizeUrl({
      authMode: "oauth_broker",
      baseUrl: "https://hdhive.com",
      oauthBrokerUrl: "https://broker.example.org/hdhive",
      redirectUri: "https://nas.example.com/api/community/hdhive/oauth/callback",
      state: "broker-state-1",
    });
    const parsedBrokerUrl = new URL(brokerAuthUrl);
    expect(parsedBrokerUrl.origin).toBe("https://broker.example.org");
    expect(parsedBrokerUrl.searchParams.get("target_base_url")).toBe("https://hdhive.com");
    expect(parsedBrokerUrl.searchParams.get("state")).toBe("broker-state-1");

    const brokerFetch = vi.fn<HdhiveFetchFn>(async (url, init) => {
      if (url === "https://broker.example.org/hdhive/token") {
        expect(init.headers["X-Broker-Secret"]).toBe("broker-secret");
        return jsonResponse({
          data: {
            access_token: "broker-access-1",
            refresh_token: "broker-refresh-1",
            expires_in: 1800,
          },
        });
      }
      if (url === "https://broker.example.org/hdhive/refresh") {
        return jsonResponse({
          access_token: "broker-access-2",
          refresh_token: "broker-refresh-2",
          expires_in: 3600,
        });
      }
      expect(init.headers["Authorization"]).toBe("Bearer broker-access-2");
      expect(init.headers["X-API-Key"]).toBeUndefined();
      return jsonResponse({ resources: [] });
    });

    const brokerBundle = await exchangeHdhiveOAuthCode({
      authMode: "oauth_broker",
      baseUrl: "https://hdhive.com",
      oauthBrokerUrl: "https://broker.example.org/hdhive",
      oauthBrokerSecret: "broker-secret",
      code: "broker-code-1",
      redirectUri: "https://nas.example.com/api/community/hdhive/oauth/callback",
      fetchFn: brokerFetch,
      nowMs: () => Date.parse("2026-12-25T00:00:00.000Z"),
    });
    const brokerStore = new InMemoryHdhiveTokenStore(brokerBundle);
    const brokerClient = new HdhiveClient({
      accountId: "acct_1",
      authMode: "oauth_broker",
      baseUrl: "https://hdhive.com",
      oauthBrokerUrl: "https://broker.example.org/hdhive",
      oauthBrokerSecret: "broker-secret",
      tokenStore: brokerStore,
      fetchFn: brokerFetch,
      // 模拟距离过期仅剩 60s（< 120s），触发自动走 broker /refresh
      nowMs: () => Date.parse("2026-12-25T00:29:00.000Z"),
    });
    await brokerClient.searchResources({ keyword: "测试片" });
    expect((await brokerStore.read())?.accessToken).toBe("broker-access-2");

    // 3. manual_token（JSON 与裸 JWT / Bearer 字符串）
    const jwtExp = Math.floor(Date.parse("2026-12-26T00:00:00.000Z") / 1000);
    const bareJwt = createFakeJwt(jwtExp);
    const fromBare = parseManualHdhiveTokenInput(
      `Bearer ${bareJwt}`,
      () => "2026-12-25T00:00:00.000Z",
    );
    expect(fromBare.accessToken).toBe(bareJwt);
    expect(fromBare.expiresAt).toBe("2026-12-26T00:00:00.000Z");

    const fromJson = parseManualHdhiveTokenInput(
      JSON.stringify({
        access_token: "manual-at-1",
        refresh_token: "manual-rt-1",
        expires_in: 7200,
      }),
      () => "2026-12-25T00:00:00.000Z",
    );
    expect(fromJson).toEqual({
      accessToken: "manual-at-1",
      refreshToken: "manual-rt-1",
      expiresAt: "2026-12-25T02:00:00.000Z",
      tokenType: "Bearer",
      updatedAt: "2026-12-25T00:00:00.000Z",
    });

    const manualStore = new InMemoryHdhiveTokenStore(fromJson);
    const manualFetch = vi.fn<HdhiveFetchFn>(async (url, init) => {
      expect(url).toContain("/api/open/resources");
      expect(init.headers["Authorization"]).toBe("Bearer manual-at-1");
      return jsonResponse({ resources: [] });
    });
    const manualClient = new HdhiveClient({
      accountId: "acct_1",
      authMode: "manual_token",
      tokenStore: manualStore,
      fetchFn: manualFetch,
      nowMs: () => Date.parse("2026-12-25T00:10:00.000Z"),
    });
    await manualClient.searchResources({ tmdbId: 123, mediaType: "movie" });
    expect(manualFetch).toHaveBeenCalledTimes(1);
  });

  it("并发刷新持锁单飞（Symbol.for 共享锁）仅发送 1 次 refresh 请求并双检复用；失效刷新令牌清空 accessToken", async () => {
    const coordinator = getHdhiveAuthCoordinator();
    expect(coordinator).toBe(
      (globalThis as Record<symbol, unknown>)[Symbol.for("media-track.hdhive-auth-coordinator.v1")],
    );
    expect(buildHdhiveAuthBucketKey("acct_1", "own_openapi")).toBe("hdhive:acct_1:own_openapi");

    const nowMs = Date.parse("2026-12-25T01:58:30.000Z"); // 距 02:00:00 仅 90s（< 120s）
    const store = new InMemoryHdhiveTokenStore({
      accessToken: "expiring-access",
      refreshToken: "valid-refresh",
      expiresAt: "2026-12-25T02:00:00.000Z",
      updatedAt: "2026-12-25T01:00:00.000Z",
    });

    let refreshCount = 0;
    const fetchFn = vi.fn<HdhiveFetchFn>(async () => {
      refreshCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return jsonResponse({
        access_token: "fresh-access-1",
        refresh_token: "fresh-refresh-1",
        expires_in: 3600,
      });
    });

    const auth1 = new HdhiveAuthManager({
      accountId: "acct_concurrent",
      authMode: "own_openapi",
      clientId: "cid",
      apiKey: "apikey",
      tokenStore: store,
      fetchFn,
      nowMs: () => nowMs,
    });
    const auth2 = new HdhiveAuthManager({
      accountId: "acct_concurrent",
      authMode: "own_openapi",
      clientId: "cid",
      apiKey: "apikey",
      tokenStore: store,
      fetchFn,
      nowMs: () => nowMs,
    });

    const tokens = await Promise.all([
      auth1.getValidAccessToken(),
      auth1.getValidAccessToken(),
      auth2.getValidAccessToken(),
      auth2.getValidAccessToken(),
    ]);

    expect(refreshCount).toBe(1);
    expect(tokens).toEqual([
      "fresh-access-1",
      "fresh-access-1",
      "fresh-access-1",
      "fresh-access-1",
    ]);
    expect((await store.read())?.refreshToken).toBe("fresh-refresh-1");

    // 400/401/403 刷新失败时清空 accessToken 并抛出明确简体中文错误
    const deadStore = new InMemoryHdhiveTokenStore({
      accessToken: "stale-token",
      refreshToken: "revoked-refresh",
      expiresAt: "2026-12-25T01:59:00.000Z",
      updatedAt: "2026-12-25T01:00:00.000Z",
    });
    const deadAuth = new HdhiveAuthManager({
      accountId: "acct_dead",
      authMode: "own_openapi",
      clientId: "cid",
      apiKey: "apikey",
      tokenStore: deadStore,
      fetchFn: async () => jsonResponse({ error: "invalid_grant" }, { status: 400 }),
      nowMs: () => nowMs,
    });

    await expect(deadAuth.getValidAccessToken()).rejects.toMatchObject({
      name: "HdhiveAuthError",
      invalidRefreshToken: true,
    });
    const cleared = await deadStore.read();
    expect(cleared?.accessToken).toBe("");
  });

  it("401 自动触发单飞刷新并重试一次成功", async () => {
    const store = new InMemoryHdhiveTokenStore({
      accessToken: "old-token-401",
      refreshToken: "refresh-token-ok",
      expiresAt: "2026-12-25T05:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    });

    let refreshCalls = 0;
    let resourceCalls = 0;
    const fetchFn = vi.fn<HdhiveFetchFn>(async (url, init) => {
      if (url.endsWith("/api/open/oauth/token")) {
        refreshCalls += 1;
        return jsonResponse({
          access_token: "refreshed-token-200",
          refresh_token: "refresh-token-next",
          expires_in: 3600,
        });
      }
      resourceCalls += 1;
      if (init.headers["Authorization"] === "Bearer old-token-401") {
        return jsonResponse({ message: "token expired" }, { status: 401 });
      }
      expect(init.headers["Authorization"]).toBe("Bearer refreshed-token-200");
      return jsonResponse({
        resources: [
          {
            slug: "slug-after-401",
            title: "401 刷新重试成功",
            share_url: "https://pan.quark.cn/s/quark401ok",
          },
        ],
      });
    });

    const provider = new HdhiveResourceProvider({
      accountId: "acct_401",
      authMode: "own_openapi",
      clientId: "cid",
      apiKey: "apikey",
      tokenStore: store,
      fetchFn,
      nowMs: () => Date.parse("2026-12-25T01:00:00.000Z"),
    });

    const snap = await provider.search({
      keyword: "星际穿越",
      mediaContext: { tmdbId: 157336, mediaType: "movie" },
    });

    expect(refreshCalls).toBe(1);
    expect(resourceCalls).toBe(2);
    expect(snap.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
    expect(snap.candidates).toHaveLength(1);
    expect(snap.candidates[0]?.providerPayload["url"]).toBe("https://pan.quark.cn/s/quark401ok");
  });

  it("免费直出 vs 付费延迟占位（search 阶段零解锁扣分调用）并按 allowedTypes 过滤已知盘型", async () => {
    const store = new InMemoryHdhiveTokenStore({
      accessToken: "token-ok",
      updatedAt: "2026-12-25T00:00:00.000Z",
    });

    const calledUrls: string[] = [];
    const fetchFn = vi.fn<HdhiveFetchFn>(async (url) => {
      calledUrls.push(url);
      return jsonResponse({
        resources: [
          {
            slug: "free-115",
            title: "免费 115 资源",
            share_url: "https://115.com/s/5free115",
            password: "f115",
            unlock_cost: 0,
            size: "10 GB",
          },
          {
            slug: "paid-quark",
            unlock_ref: "ref-paid-quark",
            title: "付费夸克资源",
            drive_brand: "quark",
            unlock_cost: 5,
            requires_unlock: true,
          },
          {
            slug: "paid-tianyi-filtered",
            unlock_ref: "ref-paid-tianyi",
            title: "应被过滤的天翼付费资源",
            pan_type: "tianyi",
            unlock_cost: 3,
            requires_unlock: true,
          },
          {
            slug: "paid-unknown-brand",
            unlock_ref: "ref-unknown",
            title: "未知盘型延迟解锁资源",
            unlock_cost: 2,
            requires_unlock: true,
          },
        ],
      });
    });

    const provider = new HdhiveResourceProvider({
      accountId: "acct_search",
      authMode: "manual_token",
      tokenStore: store,
      allowedTypes: new Set(["115", "quark"]),
      fetchFn,
      now: () => "2026-12-25T00:00:00.000Z",
    });

    const snap = await provider.search({
      keyword: "沙丘",
      workflowRunId: "run-hdhive-1",
      mediaContext: { tmdbId: 438631, mediaType: "movie" },
    });

    // 搜索阶段绝不能调用任何 /unlock 接口
    expect(calledUrls.every((u) => !u.includes("/unlock"))).toBe(true);
    expect(calledUrls).toHaveLength(1);

    // 天翼已知不在 allowedTypes 内被过滤，其余 3 条保留（含未知盘型延迟占位）
    expect(snap.candidates.map((c) => c.title)).toEqual([
      "免费 115 资源",
      "付费夸克资源",
      "未知盘型延迟解锁资源",
    ]);

    expect(snap.candidates[0]).toMatchObject({
      type: "115",
      source: "hdhive",
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "free-115",
        requiresUnlock: false,
        unlockCost: 0,
        driveBrandHint: "115",
        url: "https://115.com/s/5free115",
        password: "f115",
      },
    });

    expect(snap.candidates[1]).toMatchObject({
      type: "quark",
      source: "hdhive",
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "paid-quark",
        unlockRef: "ref-paid-quark",
        requiresUnlock: true,
        unlockCost: 5,
        driveBrandHint: "quark",
        url: "",
      },
    });

    expect(snap.candidates[2]).toMatchObject({
      type: "manual",
      source: "hdhive",
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "paid-unknown-brand",
        unlockRef: "ref-unknown",
        requiresUnlock: true,
        unlockCost: 2,
        url: "",
      },
    });
    expect(snap.candidates[2]?.providerPayload["driveBrandHint"]).toBeUndefined();
  });

  it("unlockResource 准确返回解锁成功、死链（404/失效）、未扣分错误语义且零凭证泄露", async () => {
    const secretToken = "super-secret-access-token-999";
    const secretApiKey = "super-secret-api-key-888";
    const store = new InMemoryHdhiveTokenStore({
      accessToken: secretToken,
      refreshToken: "refresh-token-888",
      updatedAt: "2026-12-25T00:00:00.000Z",
    });

    // 1. 解锁成功
    const okClient = new HdhiveClient({
      accountId: "acct_unlock",
      authMode: "own_openapi",
      clientId: "cid",
      apiKey: secretApiKey,
      tokenStore: store,
      fetchFn: async (url, init) => {
        expect(url).toBe("https://hdhive.com/api/open/resources/ref-ok/unlock");
        expect(init.method).toBe("POST");
        expect(init.redirect).toBe("manual");
        return jsonResponse({
          data: {
            share_url: "https://pan.quark.cn/s/unlocked123",
            pwd: "qwer",
            expires_at: "2027-01-01T00:00:00.000Z",
          },
        });
      },
    });
    const okRes = await okClient.unlockResource({
      slug: "slug-ok",
      unlockRef: "ref-ok",
    });
    expect(okRes).toEqual({
      ok: true,
      url: "https://pan.quark.cn/s/unlocked123",
      password: "qwer",
      driveBrand: "quark",
      expiresAt: "2027-01-01T00:00:00.000Z",
    });

    // 2. 404 死链 -> deadLink: true, notCharged: true
    const deadClient = new HdhiveClient({
      accountId: "acct_unlock",
      authMode: "own_openapi",
      clientId: "cid",
      apiKey: secretApiKey,
      tokenStore: store,
      fetchFn: async () =>
        jsonResponse({ message: "分享已失效或资源不存在" }, { status: 404 }),
    });
    const deadRes = await deadClient.unlockResource({ unlockRef: "ref-dead" });
    expect(deadRes).toEqual({
      ok: false,
      deadLink: true,
      notCharged: true,
      reason: "分享已失效或资源不存在",
    });

    // 3. 402 积分不足 -> deadLink: false, notCharged: true
    const poorClient = new HdhiveClient({
      accountId: "acct_unlock",
      authMode: "own_openapi",
      clientId: "cid",
      apiKey: secretApiKey,
      tokenStore: store,
      fetchFn: async () =>
        jsonResponse({ message: "账户积分不足" }, { status: 402 }),
    });
    const poorRes = await poorClient.unlockResource({ unlockRef: "ref-poor" });
    expect(poorRes).toEqual({
      ok: false,
      deadLink: false,
      notCharged: true,
      reason: "账户积分不足",
    });

    // 4. 网络错误含敏感串 -> deadLink: false, notCharged: true 且零泄露
    const netFailClient = new HdhiveClient({
      accountId: "acct_unlock",
      authMode: "own_openapi",
      clientId: "cid",
      apiKey: secretApiKey,
      tokenStore: store,
      fetchFn: async () => {
        throw new Error(`network fail with Bearer ${secretToken} and ${secretApiKey}`);
      },
    });
    const netRes = await netFailClient.unlockResource({ unlockRef: "ref-net" });
    expect(netRes.ok).toBe(false);
    if (!netRes.ok) {
      expect(netRes.deadLink).toBe(false);
      expect(netRes.notCharged).toBe(true);
      expect(netRes.reason).not.toContain(secretToken);
      expect(netRes.reason).not.toContain(secretApiKey);
    }

    // 5. 401 刷新仍失败时也不泄露凭证且返回 notCharged: true, deadLink: false
    const authFailClient = new HdhiveClient({
      accountId: "acct_unlock",
      authMode: "own_openapi",
      clientId: "cid",
      apiKey: secretApiKey,
      tokenStore: store,
      fetchFn: async (url) => {
        if (url.endsWith("/oauth/token")) {
          return jsonResponse({ error: `bad ${secretApiKey}` }, { status: 401 });
        }
        return jsonResponse({ error: `unauthorized ${secretToken}` }, { status: 401 });
      },
    });
    const authRes = await authFailClient.unlockResource({ unlockRef: "ref-401" });
    expect(authRes.ok).toBe(false);
    if (!authRes.ok) {
      expect(authRes.deadLink).toBe(false);
      expect(authRes.notCharged).toBe(true);
      expect(authRes.reason).not.toContain(secretToken);
      expect(authRes.reason).not.toContain(secretApiKey);
    }
  });

  it("演练模式（MEDIA_TRACK_REHEARSAL=1）禁止任何外网请求且返回 healthy 空快照", async () => {
    process.env.MEDIA_TRACK_REHEARSAL = "1";
    const fetchFn = vi.fn<HdhiveFetchFn>();
    const store = new InMemoryHdhiveTokenStore({
      accessToken: "rehearsal-token",
      refreshToken: "rehearsal-refresh",
      expiresAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    });

    const provider = new HdhiveResourceProvider({
      accountId: "acct_rehearsal",
      authMode: "own_openapi",
      clientId: "cid",
      apiKey: "apikey",
      tokenStore: store,
      fetchFn,
    });
    const snap = await provider.search({
      keyword: "演练片",
      mediaContext: { tmdbId: 100, mediaType: "movie" },
    });
    expect(snap.candidates).toEqual([]);
    expect(snap.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });

    const client = new HdhiveClient({
      accountId: "acct_rehearsal",
      authMode: "own_openapi",
      clientId: "cid",
      apiKey: "apikey",
      tokenStore: store,
      fetchFn,
    });
    const unlockRes = await client.unlockResource({ unlockRef: "ref-1" });
    expect(unlockRes).toMatchObject({
      ok: false,
      deadLink: false,
      notCharged: true,
    });

    await expect(
      exchangeHdhiveOAuthCode({
        authMode: "own_openapi",
        code: "code-1",
        redirectUri: "https://nas.example.com/cb",
        clientId: "cid",
        apiKey: "apikey",
        fetchFn,
      }),
    ).rejects.toThrow("演练模式");

    expect(fetchFn).not.toHaveBeenCalled();
  });
});
