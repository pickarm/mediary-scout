import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  currentAccountId: "acct_alice",
  authenticated: true,
  sessionSecret: "test-hmac-secret-0123456789abcdef",
  accountSettings: new Map<string, string>(),
  savedTokens: [] as Array<{ accountId: string; key: string; value: string }>,
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    connection: async () => undefined,
  };
});

vi.mock("../../../../../../lib/demo-mode", () => ({
  isDemoMode: () => false,
}));

vi.mock("../../../../../../lib/workflow-runtime", () => ({
  UnauthenticatedAccountError: class UnauthenticatedAccountError extends Error {
    constructor(message = "未登录，请先登录后再操作。") {
      super(message);
      this.name = "UnauthenticatedAccountError";
    }
  },
  requireAuthenticatedAccountId: async () => {
    if (!state.authenticated) {
      throw new Error("未登录，请先登录后再操作。");
    }
    return state.currentAccountId;
  },
  getSessionSecret: async () => state.sessionSecret,
  isCookieSecure: (req: { headers: { get(name: string): string | null } }) =>
    req.headers.get("x-forwarded-proto")?.toLowerCase() === "https",
  getAccountScopedSettings: (accountId: string) => ({
    getSetting: async (key: string) => state.accountSettings.get(`${accountId}:${key}`) ?? null,
    getOwnSetting: async (key: string) => state.accountSettings.get(`${accountId}:${key}`) ?? null,
  }),
  getWorkflowRepository: () => ({
    setAccountSetting: async (accountId: string, key: string, value: string) => {
      state.savedTokens.push({ accountId, key, value });
      state.accountSettings.set(`${accountId}:${key}`, value);
    },
  }),
}));

import {
  HDHIVE_API_KEY_SETTING_KEY,
  HDHIVE_AUTH_MODE_SETTING_KEY,
  HDHIVE_BASE_URL_SETTING_KEY,
  HDHIVE_CLIENT_ID_SETTING_KEY,
  HDHIVE_CLIENT_SECRET_SETTING_KEY,
  HDHIVE_OAUTH_BROKER_SECRET_SETTING_KEY,
  HDHIVE_OAUTH_BROKER_URL_SETTING_KEY,
  HDHIVE_OAUTH_STATE_COOKIE_NAME,
  HDHIVE_TOKENS_JSON_SETTING_KEY,
  signHdhiveOAuthStateCookie,
} from "../../../../../../lib/community-runtime";
import { GET as startGet } from "../start/route";
import { GET as callbackGet } from "./route";

const PREV_REHEARSAL = process.env.MEDIA_TRACK_REHEARSAL;

beforeEach(() => {
  delete process.env.MEDIA_TRACK_REHEARSAL;
  state.currentAccountId = "acct_alice";
  state.authenticated = true;
  state.accountSettings.clear();
  state.savedTokens.length = 0;

  state.accountSettings.set(`acct_alice:${HDHIVE_AUTH_MODE_SETTING_KEY}`, "own_openapi");
  state.accountSettings.set(`acct_alice:${HDHIVE_BASE_URL_SETTING_KEY}`, "https://hdhive.com");
  state.accountSettings.set(`acct_alice:${HDHIVE_CLIENT_ID_SETTING_KEY}`, "cid_alice");
  state.accountSettings.set(`acct_alice:${HDHIVE_CLIENT_SECRET_SETTING_KEY}`, "csec_alice");
  state.accountSettings.set(`acct_alice:${HDHIVE_API_KEY_SETTING_KEY}`, "apikey_alice");
});

afterEach(() => {
  if (PREV_REHEARSAL === undefined) {
    delete process.env.MEDIA_TRACK_REHEARSAL;
  } else {
    process.env.MEDIA_TRACK_REHEARSAL = PREV_REHEARSAL;
  }
  vi.unstubAllGlobals();
});

describe("HDHive OAuth start & callback 路由安全测试", () => {
  it("oauth/start 依据 x-forwarded-proto 与 x-forwarded-host 生成外部 redirect_uri 并写入 HttpOnly state Cookie", async () => {
    const req = new NextRequest("http://localhost:3000/api/community/hdhive/oauth/start", {
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "scout.example.com:8443",
      },
    });
    const res = await startGet(req);
    expect(res.status).toBe(302);

    const location = res.headers.get("location");
    expect(location).toBeTruthy();
    const target = new URL(location!);
    expect(target.origin).toBe("https://hdhive.com");
    expect(target.pathname).toBe("/oauth/authorize");
    expect(target.searchParams.get("client_id")).toBe("cid_alice");
    expect(target.searchParams.get("redirect_uri")).toBe(
      "https://scout.example.com:8443/api/community/hdhive/oauth/callback",
    );
    const stateParam = target.searchParams.get("state");
    expect(stateParam).toBeTruthy();

    const cookie = res.cookies.get(HDHIVE_OAUTH_STATE_COOKIE_NAME);
    expect(cookie?.value).toBeTruthy();
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe("lax");
    expect(cookie?.secure).toBe(true);
  });

  it("oauth/start 缺少合法外部 Host 时返回 400", async () => {
    const req = new NextRequest("http://localhost:3000/api/community/hdhive/oauth/start", {
      headers: {
        host: "evil host with spaces",
      },
    });
    // 移除所有 host 头构造无合法 host 请求
    const noHostHeaders = new Headers();
    const badReq = new NextRequest("http://localhost:3000/api/community/hdhive/oauth/start", {
      headers: noHostHeaders,
    });
    badReq.headers.delete("host");
    const res = await startGet(badReq);
    expect(res.status).toBe(400);
    expect(req).toBeTruthy();
  });

  it("oauth/start 拦截非法的 hdhive_oauth_broker_url（SSRF 防护）", async () => {
    state.accountSettings.set(`acct_alice:${HDHIVE_AUTH_MODE_SETTING_KEY}`, "oauth_broker");
    state.accountSettings.set(
      `acct_alice:${HDHIVE_OAUTH_BROKER_URL_SETTING_KEY}`,
      "http://169.254.169.254/latest/meta-data",
    );

    const req = new NextRequest("http://localhost:3000/api/community/hdhive/oauth/start", {
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "scout.example.com",
      },
    });
    const res = await startGet(req);
    expect(res.status).toBe(400);
  });

  it("oauth/start 与 callback 在演练模式下禁止发起外网授权", async () => {
    process.env.MEDIA_TRACK_REHEARSAL = "1";
    const startRes = await startGet(
      new NextRequest("https://scout.example.com/api/community/hdhive/oauth/start", {
        headers: { host: "scout.example.com" },
      }),
    );
    expect(startRes.status).toBe(403);

    const cbRes = await callbackGet(
      new NextRequest(
        "https://scout.example.com/api/community/hdhive/oauth/callback?code=c1&state=s1",
        { headers: { host: "scout.example.com" } },
      ),
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("location")).toContain("hdhive_oauth=error&reason=rehearsal_blocked");
    expect(state.savedTokens).toHaveLength(0);
  });

  it("callback 对未登录、缺 Cookie、state 不匹配、过期与跨账号全部 Fail-Closed 拒绝且不落库", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // 1. 未登录
    state.authenticated = false;
    const unauthRes = await callbackGet(
      new NextRequest("https://scout.example.com/api/community/hdhive/oauth/callback?code=c1&state=s1", {
        headers: { host: "scout.example.com" },
      }),
    );
    expect(unauthRes.status).toBe(302);
    expect(unauthRes.headers.get("location")).toContain("reason=unauthenticated");

    state.authenticated = true;

    // 2. 缺 state Cookie
    const noCookieRes = await callbackGet(
      new NextRequest("https://scout.example.com/api/community/hdhive/oauth/callback?code=c1&state=s1", {
        headers: { host: "scout.example.com" },
      }),
    );
    expect(noCookieRes.headers.get("location")).toContain("reason=missing_state_cookie");

    // 3. state 不匹配
    const validCookieForAlice = signHdhiveOAuthStateCookie(
      {
        state: "expected_state_123",
        accountId: "acct_alice",
        authMode: "own_openapi",
        redirectUri: "https://scout.example.com/api/community/hdhive/oauth/callback",
        expiresAt: Date.now() + 60_000,
      },
      state.sessionSecret,
    );
    const mismatchReq = new NextRequest(
      "https://scout.example.com/api/community/hdhive/oauth/callback?code=c1&state=wrong_state",
      {
        headers: {
          host: "scout.example.com",
          cookie: `${HDHIVE_OAUTH_STATE_COOKIE_NAME}=${validCookieForAlice}`,
        },
      },
    );
    const mismatchRes = await callbackGet(mismatchReq);
    expect(mismatchRes.headers.get("location")).toContain("reason=state_mismatch");
    expect(mismatchRes.cookies.get(HDHIVE_OAUTH_STATE_COOKIE_NAME)?.maxAge).toBe(0);

    // 3b. state Cookie 已过期
    const expiredCookieForAlice = signHdhiveOAuthStateCookie(
      {
        state: "expired_state_123",
        accountId: "acct_alice",
        authMode: "own_openapi",
        redirectUri: "https://scout.example.com/api/community/hdhive/oauth/callback",
        expiresAt: Date.now() - 1000,
      },
      state.sessionSecret,
    );
    const expiredRes = await callbackGet(
      new NextRequest(
        "https://scout.example.com/api/community/hdhive/oauth/callback?code=c1&state=expired_state_123",
        {
          headers: {
            host: "scout.example.com",
            cookie: `${HDHIVE_OAUTH_STATE_COOKIE_NAME}=${expiredCookieForAlice}`,
          },
        },
      ),
    );
    expect(expiredRes.headers.get("location")).toContain("reason=state_expired");
    expect(expiredRes.cookies.get(HDHIVE_OAUTH_STATE_COOKIE_NAME)?.maxAge).toBe(0);

    // 4. 跨账号绑定拒绝
    state.currentAccountId = "acct_bob";
    const crossAccountReq = new NextRequest(
      "https://scout.example.com/api/community/hdhive/oauth/callback?code=c1&state=expected_state_123",
      {
        headers: {
          host: "scout.example.com",
          cookie: `${HDHIVE_OAUTH_STATE_COOKIE_NAME}=${validCookieForAlice}`,
        },
      },
    );
    const crossAccountRes = await callbackGet(crossAccountReq);
    expect(crossAccountRes.headers.get("location")).toContain("reason=account_mismatch");

    // 5. 拒绝未验签 query 参数直接传 access_token 绕过 code 换密
    state.currentAccountId = "acct_alice";
    const directTokenReq = new NextRequest(
      "https://scout.example.com/api/community/hdhive/oauth/callback?access_token=forged&state=expected_state_123",
      {
        headers: {
          host: "scout.example.com",
          cookie: `${HDHIVE_OAUTH_STATE_COOKIE_NAME}=${validCookieForAlice}`,
        },
      },
    );
    const directTokenRes = await callbackGet(directTokenReq);
    expect(directTokenRes.headers.get("location")).toContain("reason=missing_code");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.savedTokens).toHaveLength(0);
  });

  it("callback 校验 state 通过后向 HDHive POST 换密并落库 hdhive_tokens_json，同时消费清理 Cookie", async () => {
    const startReq = new NextRequest("http://localhost:3000/api/community/hdhive/oauth/start", {
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "scout.example.com",
      },
    });
    const startRes = await startGet(startReq);
    const startLocation = new URL(startRes.headers.get("location")!);
    const issuedState = startLocation.searchParams.get("state")!;
    const issuedCookie = startRes.cookies.get(HDHIVE_OAUTH_STATE_COOKIE_NAME)!.value;

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("manual");
      return new Response(
        JSON.stringify({
          access_token: "hd_access_fresh_999",
          refresh_token: "hd_refresh_fresh_888",
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const cbReq = new NextRequest(
      `http://localhost:3000/api/community/hdhive/oauth/callback?code=auth_code_777&state=${encodeURIComponent(issuedState)}`,
      {
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "scout.example.com",
          cookie: `${HDHIVE_OAUTH_STATE_COOKIE_NAME}=${issuedCookie}`,
        },
      },
    );
    const cbRes = await callbackGet(cbReq);
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("location")).toBe(
      "https://scout.example.com/settings?tab=services&hdhive_oauth=ok",
    );
    expect(cbRes.cookies.get(HDHIVE_OAUTH_STATE_COOKIE_NAME)?.maxAge).toBe(0);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://hdhive.com/api/open/oauth/token");
    expect(state.savedTokens).toHaveLength(1);
    expect(state.savedTokens[0]?.accountId).toBe("acct_alice");
    expect(state.savedTokens[0]?.key).toBe(HDHIVE_TOKENS_JSON_SETTING_KEY);
    const persisted = JSON.parse(state.savedTokens[0]!.value);
    expect(persisted.accessToken).toBe("hd_access_fresh_999");
    expect(persisted.refreshToken).toBe("hd_refresh_fresh_888");
  });

  it("oauth_broker 模式正常跳转 Broker 并在回调时向 Broker /token 换密落库", async () => {
    state.accountSettings.set(`acct_alice:${HDHIVE_AUTH_MODE_SETTING_KEY}`, "oauth_broker");
    state.accountSettings.set(
      `acct_alice:${HDHIVE_OAUTH_BROKER_URL_SETTING_KEY}`,
      "https://broker.example.com/hdhive",
    );
    state.accountSettings.set(
      `acct_alice:${HDHIVE_OAUTH_BROKER_SECRET_SETTING_KEY}`,
      "broker_sec_1",
    );

    const startRes = await startGet(
      new NextRequest("https://scout.example.com/api/community/hdhive/oauth/start", {
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "scout.example.com",
        },
      }),
    );
    expect(startRes.status).toBe(302);
    const authUrl = new URL(startRes.headers.get("location")!);
    expect(authUrl.origin).toBe("https://broker.example.com");
    expect(authUrl.searchParams.get("target_base_url")).toBe("https://hdhive.com");
    const issuedState = authUrl.searchParams.get("state")!;
    const issuedCookie = startRes.cookies.get(HDHIVE_OAUTH_STATE_COOKIE_NAME)!.value;

    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe("https://broker.example.com/hdhive/token");
      return new Response(
        JSON.stringify({
          access_token: "brk_access_1",
          refresh_token: "brk_refresh_1",
          expires_in: 7200,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const cbRes = await callbackGet(
      new NextRequest(
        `https://scout.example.com/api/community/hdhive/oauth/callback?code=brk_code&state=${issuedState}`,
        {
          headers: {
            "x-forwarded-proto": "https",
            "x-forwarded-host": "scout.example.com",
            cookie: `${HDHIVE_OAUTH_STATE_COOKIE_NAME}=${issuedCookie}`,
          },
        },
      ),
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("location")).toBe(
      "https://scout.example.com/settings?tab=services&hdhive_oauth=ok",
    );
    expect(state.savedTokens).toHaveLength(1);
    expect(JSON.parse(state.savedTokens[0]!.value).accessToken).toBe("brk_access_1");
  });

  it("callback 携带伪造 x-forwarded-host 时在失败与成功场景下均绝不开放重定向至恶意域名", async () => {
    // 1. 失败场景（未提供 state Cookie）：返回站内相对路径，绝不跳转到 attacker.evil
    const failNoCookieRes = await callbackGet(
      new NextRequest(
        "http://localhost:3000/api/community/hdhive/oauth/callback?code=c1&state=s1",
        {
          headers: {
            "x-forwarded-proto": "https",
            "x-forwarded-host": "attacker.evil",
          },
        },
      ),
    );
    expect(failNoCookieRes.status).toBe(302);
    const failNoCookieLocation = failNoCookieRes.headers.get("location");
    expect(failNoCookieLocation).toBe(
      "/settings?tab=services&hdhive_oauth=error&reason=missing_state_cookie",
    );
    expect(failNoCookieLocation).not.toContain("attacker.evil");

    // 2. 失败场景（state 不匹配）：仍返回站内相对路径，绝不跳转到 attacker.evil
    const signedCookie = signHdhiveOAuthStateCookie(
      {
        state: "trusted_state_xyz",
        accountId: "acct_alice",
        authMode: "own_openapi",
        redirectUri: "https://scout.example.com/api/community/hdhive/oauth/callback",
        expiresAt: Date.now() + 60_000,
      },
      state.sessionSecret,
    );
    const failMismatchRes = await callbackGet(
      new NextRequest(
        "http://localhost:3000/api/community/hdhive/oauth/callback?code=c1&state=tampered_state",
        {
          headers: {
            "x-forwarded-proto": "https",
            "x-forwarded-host": "attacker.evil",
            cookie: `${HDHIVE_OAUTH_STATE_COOKIE_NAME}=${signedCookie}`,
          },
        },
      ),
    );
    expect(failMismatchRes.status).toBe(302);
    const failMismatchLocation = failMismatchRes.headers.get("location");
    expect(failMismatchLocation).toBe(
      "/settings?tab=services&hdhive_oauth=error&reason=state_mismatch",
    );
    expect(failMismatchLocation).not.toContain("attacker.evil");

    // 3. 验签通过后的失败场景（missing_code）：仅使用 statePayload.redirectUri 的 origin
    const failMissingCodeRes = await callbackGet(
      new NextRequest(
        "http://localhost:3000/api/community/hdhive/oauth/callback?state=trusted_state_xyz",
        {
          headers: {
            "x-forwarded-proto": "https",
            "x-forwarded-host": "attacker.evil",
            cookie: `${HDHIVE_OAUTH_STATE_COOKIE_NAME}=${signedCookie}`,
          },
        },
      ),
    );
    expect(failMissingCodeRes.status).toBe(302);
    expect(failMissingCodeRes.headers.get("location")).toBe(
      "https://scout.example.com/settings?tab=services&hdhive_oauth=error&reason=missing_code",
    );

    // 4. 成功场景：即使请求头被伪造 x-forwarded-host: attacker.evil，仍重定向到已签名 redirectUri 的 origin
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          access_token: "hd_access_safe_1",
          refresh_token: "hd_refresh_safe_1",
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const successRes = await callbackGet(
      new NextRequest(
        "http://localhost:3000/api/community/hdhive/oauth/callback?code=auth_code_safe&state=trusted_state_xyz",
        {
          headers: {
            "x-forwarded-proto": "https",
            "x-forwarded-host": "attacker.evil",
            cookie: `${HDHIVE_OAUTH_STATE_COOKIE_NAME}=${signedCookie}`,
          },
        },
      ),
    );
    expect(successRes.status).toBe(302);
    const successLocation = successRes.headers.get("location");
    expect(successLocation).toBe(
      "https://scout.example.com/settings?tab=services&hdhive_oauth=ok",
    );
    expect(successLocation).not.toContain("attacker.evil");
  });
});
