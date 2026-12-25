import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_COMMUNITY_UNLOCK_BUDGET,
  DEFAULT_HDHIVE_BASE_URL,
  InMemoryCommunityUnlockStore,
  PostgresCommunityUnlockStore,
} from "@media-track/workflow/community";

const state = vi.hoisted(() => ({
  ownSettings: new Map<string, string>(),
  globalSettings: new Map<string, string>(),
  savedSettings: [] as Array<{ accountId: string; key: string; value: string }>,
  mockPool: {
    query: vi.fn(),
    connect: vi.fn(),
  },
  poolAvailable: true,
}));

vi.mock("./library-database", () => ({
  getLibraryDatabasePool: () => {
    if (!state.poolAvailable) {
      throw new Error("MEDIA_TRACK_POSTGRES_URL is required");
    }
    return state.mockPool;
  },
}));

vi.mock("./workflow-runtime", () => ({
  getAccountScopedSettings: (accountId: string) => ({
    getSetting: async (key: string) =>
      state.ownSettings.get(`${accountId}:${key}`) ?? state.globalSettings.get(key) ?? null,
    getOwnSetting: async (key: string) => state.ownSettings.get(`${accountId}:${key}`) ?? null,
  }),
  getWorkflowRepository: () => ({
    setAccountSetting: async (accountId: string, key: string, value: string) => {
      state.savedSettings.push({ accountId, key, value });
      state.ownSettings.set(`${accountId}:${key}`, value);
    },
  }),
}));

import {
  COMMUNITY_UNLOCK_BUDGET_SETTING_KEY,
  HDHIVE_API_KEY_SETTING_KEY,
  HDHIVE_AUTH_MODE_SETTING_KEY,
  HDHIVE_BASE_URL_SETTING_KEY,
  HDHIVE_CLIENT_ID_SETTING_KEY,
  HDHIVE_CLIENT_SECRET_SETTING_KEY,
  HDHIVE_ENABLED_SETTING_KEY,
  HDHIVE_OAUTH_BROKER_SECRET_SETTING_KEY,
  HDHIVE_OAUTH_BROKER_URL_SETTING_KEY,
  HDHIVE_TOKENS_JSON_SETTING_KEY,
  JUYING_BASE_URL_SETTING_KEY,
  JUYING_ENABLED_SETTING_KEY,
  JUYING_PASSWORD_SETTING_KEY,
  JUYING_USERNAME_SETTING_KEY,
  __resetCommunityUnlockStoreForTests,
  buildCommunityUnlockRuntimeDeps,
  getCommunityUnlockBudgetView,
  getCommunityUnlockStore,
  getHdhiveConfigView,
  getJuyingConfigView,
  resolveHdhiveConfig,
  resolveJuyingConfig,
} from "./community-runtime";

const emptyEnv = {} as unknown as NodeJS.ProcessEnv;

beforeEach(() => {
  state.ownSettings.clear();
  state.globalSettings.clear();
  state.savedSettings.length = 0;
  state.poolAvailable = true;
  __resetCommunityUnlockStoreForTests();
});

describe("community-runtime 配置读取与脱敏视图", () => {
  it("HDHive 脱敏视图绝不暴露明文秘钥并正确回退环境变量", async () => {
    state.ownSettings.set(`acct_a:${HDHIVE_ENABLED_SETTING_KEY}`, "1");
    state.ownSettings.set(`acct_a:${HDHIVE_AUTH_MODE_SETTING_KEY}`, "oauth_broker");
    state.ownSettings.set(`acct_a:${HDHIVE_CLIENT_ID_SETTING_KEY}`, "cid_public");
    state.ownSettings.set(`acct_a:${HDHIVE_CLIENT_SECRET_SETTING_KEY}`, "secret_1234567890");
    state.ownSettings.set(`acct_a:${HDHIVE_API_KEY_SETTING_KEY}`, "apikey_abcdef1234");
    state.ownSettings.set(
      `acct_a:${HDHIVE_OAUTH_BROKER_URL_SETTING_KEY}`,
      "https://broker.example.com/oauth",
    );
    state.ownSettings.set(`acct_a:${HDHIVE_OAUTH_BROKER_SECRET_SETTING_KEY}`, "brk_secret_9876");

    const env = {
      HDHIVE_ACCESS_TOKEN: "env_access_token_xyz1",
      HDHIVE_REFRESH_TOKEN: "env_refresh_token_uvw2",
    } as unknown as NodeJS.ProcessEnv;

    const view = await getHdhiveConfigView("acct_a", env);
    expect(view.enabled).toBe(true);
    expect(view.authMode).toBe("oauth_broker");
    expect(view.baseUrl).toBe(DEFAULT_HDHIVE_BASE_URL);
    expect(view.clientId).toBe("cid_public");
    expect(view.clientSecretSet).toBe(true);
    expect(view.clientSecretMasked).toBe("***7890");
    expect(view.apiKeySet).toBe(true);
    expect(view.apiKeyMasked).toBe("***1234");
    expect(view.oauthBrokerSecretMasked).toBe("***9876");
    expect(view.accessTokenSet).toBe(true);
    expect(view.accessTokenMasked).toBe("***xyz1");
    expect(view.refreshTokenSet).toBe(true);
    expect(view.refreshTokenMasked).toBe("***uvw2");
    expect(view.tokenValid).toBe(true);
    expect(view.fromEnv).toBe(true);

    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain("secret_1234567890");
    expect(serialized).not.toContain("apikey_abcdef1234");
    expect(serialized).not.toContain("brk_secret_9876");
    expect(serialized).not.toContain("env_access_token_xyz1");
    expect(serialized).not.toContain("env_refresh_token_uvw2");
  });

  it("演练模式（MEDIA_TRACK_REHEARSAL=1）阻断社区环境变量回退", async () => {
    const env = {
      MEDIA_TRACK_REHEARSAL: "1",
      HDHIVE_BASE_URL: "https://re0.me",
      HDHIVE_API_KEY: "env_api_key_12345",
      HDHIVE_ACCESS_TOKEN: "env_token_12345",
      JUYING_BASE_URL: "https://jy.example.com",
      JUYING_USERNAME: "alice",
      JUYING_PASSWORD: "password123",
    } as unknown as NodeJS.ProcessEnv;

    const hdhive = await resolveHdhiveConfig(
      { getSetting: async () => null },
      env,
    );
    expect(hdhive.baseUrl).toBe(DEFAULT_HDHIVE_BASE_URL);
    expect(hdhive.apiKey).toBe("");
    expect(hdhive.accessToken).toBe("");
    expect(hdhive.fromEnv).toBe(false);

    const juying = await resolveJuyingConfig(
      { getSetting: async () => null },
      env,
    );
    expect(juying.baseUrl).toBe("");
    expect(juying.username).toBe("");
    expect(juying.password).toBe("");
    expect(juying.fromEnv).toBe(false);
  });

  it("聚影视图与按需积分预算默认值及账号隔离解析正常", async () => {
    state.ownSettings.set(`acct_b:${JUYING_ENABLED_SETTING_KEY}`, "1");
    state.ownSettings.set(`acct_b:${JUYING_BASE_URL_SETTING_KEY}`, "https://jy.example.com/");
    state.ownSettings.set(`acct_b:${JUYING_USERNAME_SETTING_KEY}`, "bob");
    state.ownSettings.set(`acct_b:${JUYING_PASSWORD_SETTING_KEY}`, "super_secret_pw");
    state.ownSettings.set(
      `acct_b:${COMMUNITY_UNLOCK_BUDGET_SETTING_KEY}`,
      JSON.stringify({ autoUnlockEnabled: true, maxCostPerItem: 5, maxCostPerTitle: 15 }),
    );

    const juyingView = await getJuyingConfigView("acct_b", emptyEnv);
    expect(juyingView).toEqual({
      enabled: true,
      baseUrl: "https://jy.example.com",
      dbBaseUrl: "https://jy.example.com/",
      username: "bob",
      passwordSet: true,
      passwordMasked: "***t_pw",
      fromEnv: false,
    });

    expect(await getCommunityUnlockBudgetView("acct_b")).toEqual({
      autoUnlockEnabled: true,
      maxCostPerItem: 5,
      maxCostPerTitle: 15,
    });
    expect(await getCommunityUnlockBudgetView("acct_other")).toEqual(
      DEFAULT_COMMUNITY_UNLOCK_BUDGET,
    );
  });
});

describe("getCommunityUnlockStore 与 buildCommunityUnlockRuntimeDeps", () => {
  it("可用数据库连接池时返回 PostgresCommunityUnlockStore，不可用时回退内存 Store", () => {
    expect(getCommunityUnlockStore()).toBeInstanceOf(PostgresCommunityUnlockStore);
    __resetCommunityUnlockStoreForTests();
    state.poolAvailable = false;
    expect(getCommunityUnlockStore()).toBeInstanceOf(InMemoryCommunityUnlockStore);
  });

  it("演练模式下 unlocker 拦截外网解锁且零 fetch 调用", async () => {
    const hdhiveFetchFn = vi.fn();
    const juyingFetchFn = vi.fn();
    const deps = await buildCommunityUnlockRuntimeDeps("acct_a", {
      unlockStore: new InMemoryCommunityUnlockStore(),
      env: { MEDIA_TRACK_REHEARSAL: "1" } as unknown as NodeJS.ProcessEnv,
      hdhiveFetchFn,
      juyingFetchFn,
    });

    const res = await deps.unlocker.unlock({
      source: "hdhive",
      slug: "res_1",
      unlockRef: "res_1",
      providerPayload: {},
    });
    expect(res).toMatchObject({
      ok: false,
      deadLink: false,
      notCharged: true,
    });
    expect(hdhiveFetchFn).not.toHaveBeenCalled();
    expect(juyingFetchFn).not.toHaveBeenCalled();
  });

  it("正确将 hdhive 与 juying 解锁请求路由到各自客户端并透传取链结果", async () => {
    state.ownSettings.set(`acct_r:${HDHIVE_ENABLED_SETTING_KEY}`, "1");
    state.ownSettings.set(`acct_r:${HDHIVE_AUTH_MODE_SETTING_KEY}`, "manual_token");
    state.ownSettings.set(`acct_r:${HDHIVE_BASE_URL_SETTING_KEY}`, "https://hdhive.com");
    state.ownSettings.set(
      `acct_r:${HDHIVE_TOKENS_JSON_SETTING_KEY}`,
      JSON.stringify({ accessToken: "tok_ok", updatedAt: "2026-12-25T00:00:00.000Z" }),
    );

    state.ownSettings.set(`acct_r:${JUYING_ENABLED_SETTING_KEY}`, "1");
    state.ownSettings.set(`acct_r:${JUYING_BASE_URL_SETTING_KEY}`, "https://jy.example.com");
    state.ownSettings.set(`acct_r:${JUYING_USERNAME_SETTING_KEY}`, "alice");
    state.ownSettings.set(`acct_r:${JUYING_PASSWORD_SETTING_KEY}`, "pw123");

    const hdhiveFetchFn = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        code: 0,
        data: { share_url: "https://115.com/s/sw123?password=abcd" },
      }),
    }));
    const juyingFetchFn = vi.fn(async (url: string) => {
      if (url.endsWith("/api/csrf/")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null, getSetCookie: () => ["csrftoken=csrf_1; Path=/"] },
          json: async () => ({ csrfToken: "csrf_1" }),
        };
      }
      if (url.endsWith("/api/app/login/")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null, getSetCookie: () => ["sessionid=sess_1; Path=/"] },
          json: async () => ({ token: "jy_tok_1" }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null, getSetCookie: () => [] },
        json: async () => ({
          share_url: "https://pan.quark.cn/s/qk999",
          password: "8888",
        }),
      };
    });

    const deps = await buildCommunityUnlockRuntimeDeps("acct_r", {
      unlockStore: new InMemoryCommunityUnlockStore(),
      env: emptyEnv,
      hdhiveFetchFn,
      juyingFetchFn,
    });

    const hdhiveRes = await deps.unlocker.unlock({
      source: "hdhive",
      slug: "hd_1",
      unlockRef: "hd_1",
      providerPayload: {},
    });
    expect(hdhiveRes).toEqual({
      ok: true,
      url: "https://115.com/s/sw123?password=abcd",
      driveBrand: "115",
    });

    const juyingRes = await deps.unlocker.unlock({
      source: "juying",
      slug: "jy_1",
      unlockRef: "jy_1",
      providerPayload: {},
    });
    expect(juyingRes).toEqual({
      ok: true,
      url: "https://pan.quark.cn/s/qk999",
      password: "8888",
      driveBrand: "quark",
    });
  });
});
