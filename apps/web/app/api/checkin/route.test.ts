import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  authenticated: true,
  currentAccountId: "acct_alice",
  demoMode: false,
  ownSettings: new Map<string, string>(),
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    connection: async () => undefined,
  };
});

vi.mock("../../../lib/demo-mode", async () => {
  const actual = await vi.importActual<typeof import("../../../lib/demo-mode")>(
    "../../../lib/demo-mode",
  );
  return {
    ...actual,
    isDemoMode: () => state.demoMode,
    assertNotDemo: () => {
      if (state.demoMode) {
        throw new actual.DemoReadOnlyError();
      }
    },
  };
});

vi.mock("../../../lib/library-database", () => ({
  getLibraryDatabasePool: () => {
    throw new Error("no pg in unit test");
  },
}));

vi.mock("../../../lib/workflow-runtime", () => {
  class UnauthenticatedAccountError extends Error {
    constructor(message = "未登录，请先登录后再操作。") {
      super(message);
      this.name = "UnauthenticatedAccountError";
    }
  }
  return {
    UnauthenticatedAccountError,
    requireAuthenticatedAccountId: async () => {
      if (!state.authenticated) {
        throw new UnauthenticatedAccountError();
      }
      return state.currentAccountId;
    },
    getAccountScopedSettings: (accountId: string) => ({
      getSetting: async (key: string) => state.ownSettings.get(`${accountId}:${key}`) ?? null,
      getOwnSetting: async (key: string) => state.ownSettings.get(`${accountId}:${key}`) ?? null,
    }),
    getWorkflowRepository: () => ({
      listAccounts: async () => [{ id: state.currentAccountId }],
      setAccountSetting: async (accountId: string, key: string, value: string) => {
        state.ownSettings.set(`${accountId}:${key}`, value);
      },
    }),
  };
});

import {
  CHECKIN_CONFIG_JSON_SETTING_KEY,
  QUARK_CHECKIN_KPS_SETTING_KEY,
  QUARK_CHECKIN_SIGN_SETTING_KEY,
  QUARK_CHECKIN_VCODE_SETTING_KEY,
  __resetCheckinStoreForTests,
} from "../../../lib/checkin-runtime";
import { GET as getCalendar } from "./calendar/route";
import { POST as postRun } from "./run/route";

beforeEach(() => {
  state.authenticated = true;
  state.currentAccountId = "acct_alice";
  state.demoMode = false;
  state.ownSettings.clear();
  __resetCheckinStoreForTests();
  vi.stubEnv("MEDIA_TRACK_REHEARSAL", "0");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("GET /api/checkin/calendar 与 POST /api/checkin/run", () => {
  it("未登录时返回 401", async () => {
    state.authenticated = false;

    const getRes = await getCalendar(
      new NextRequest("http://localhost:3000/api/checkin/calendar"),
    );
    expect(getRes.status).toBe(401);

    const postRes = await postRun(
      new NextRequest("http://localhost:3000/api/checkin/run", {
        method: "POST",
        body: JSON.stringify({ channel: "all" }),
      }),
    );
    expect(postRes.status).toBe(401);
  });

  it("演示模式下 GET 与 POST 均返回 403", async () => {
    state.demoMode = true;

    const getRes = await getCalendar(
      new NextRequest("http://localhost:3000/api/checkin/calendar"),
    );
    expect(getRes.status).toBe(403);

    const postRes = await postRun(
      new NextRequest("http://localhost:3000/api/checkin/run", {
        method: "POST",
        body: JSON.stringify({ channel: "all" }),
      }),
    );
    expect(postRes.status).toBe(403);
  });

  it("演练模式下 GET 返回只读视图并标注 rehearsalMode=true，POST 返回 403", async () => {
    vi.stubEnv("MEDIA_TRACK_REHEARSAL", "1");
    state.ownSettings.set("acct_alice:quark_checkin_kps", "plain_kps_secret_0001");
    state.ownSettings.set("acct_alice:quark_checkin_sign", "plain_sign_secret_0002");
    state.ownSettings.set("acct_alice:quark_checkin_vcode", "plain_vcode_secret_0003");

    const getRes = await getCalendar(
      new NextRequest("http://localhost:3000/api/checkin/calendar?days=7"),
    );
    expect(getRes.status).toBe(200);
    const body = await getRes.json();
    expect(body.rehearsalMode).toBe(true);
    expect(body.calendar.days).toBe(7);
    expect(body.quarkCredentialStatus.kps).toBe("pla***0001");
    expect(JSON.stringify(body)).not.toContain("plain_kps_secret_0001");

    const postRes = await postRun(
      new NextRequest("http://localhost:3000/api/checkin/run", {
        method: "POST",
        body: JSON.stringify({ channel: "quark" }),
      }),
    );
    expect(postRes.status).toBe(403);
  });

  it("POST /api/checkin/run 校验请求体并返回 400", async () => {
    const badJson = await postRun(
      new NextRequest("http://localhost:3000/api/checkin/run", {
        method: "POST",
        body: "not-json",
      }),
    );
    expect(badJson.status).toBe(400);

    const badChannel = await postRun(
      new NextRequest("http://localhost:3000/api/checkin/run", {
        method: "POST",
        body: JSON.stringify({ channel: "unknown_drive" }),
      }),
    );
    expect(badChannel.status).toBe(400);

    const badAction = await postRun(
      new NextRequest("http://localhost:3000/api/checkin/run", {
        method: "POST",
        body: JSON.stringify({ channel: "pan115", action: "force_hack" }),
      }),
    );
    expect(badAction.status).toBe(400);
  });

  it("POST /api/checkin/run 对 pan115 拦截自动请求并支持 confirm_manual，且正常执行安全渠道", async () => {
    const blockedRes = await postRun(
      new NextRequest("http://localhost:3000/api/checkin/run", {
        method: "POST",
        body: JSON.stringify({ channel: "pan115" }),
      }),
    );
    expect(blockedRes.status).toBe(200);
    const blockedJson = await blockedRes.json();
    expect(blockedJson.ok).toBe(false);
    expect(blockedJson.blockedByRiskPolicy).toBe(true);

    const confirmRes = await postRun(
      new NextRequest("http://localhost:3000/api/checkin/run", {
        method: "POST",
        body: JSON.stringify({ channel: "pan115", action: "confirm_manual", days: 7 }),
      }),
    );
    expect(confirmRes.status).toBe(200);
    const confirmJson = await confirmRes.json();
    expect(confirmJson.ok).toBe(true);
    expect(confirmJson.overview.calendar.days).toBe(7);
    expect(confirmJson.overview.calendar.summary.totalSuccessToday).toBe(1);

    // 准备夸克配置测试 "all"
    state.ownSettings.set(
      `acct_alice:${CHECKIN_CONFIG_JSON_SETTING_KEY}`,
      JSON.stringify({
        enabled: true,
        timeZone: "Asia/Shanghai",
        windowStartHour: 8,
        windowEndHour: 10,
        channels: { hdhive: false, juying: false, quark: true, pan115: false },
        juyingLuckyEnabled: true,
      }),
    );
    state.ownSettings.set(`acct_alice:${QUARK_CHECKIN_KPS_SETTING_KEY}`, "kps_api_123456");
    state.ownSettings.set(`acct_alice:${QUARK_CHECKIN_SIGN_SETTING_KEY}`, "sign_api_123456");
    state.ownSettings.set(`acct_alice:${QUARK_CHECKIN_VCODE_SETTING_KEY}`, "vcode_api_123456");

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/growth/info")) {
        return new Response(
          JSON.stringify({ code: 0, data: { cap_sign: { sign_daily: false } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ code: 0, data: { sign_daily_reward: 52_428_800 } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const runAllRes = await postRun(
      new NextRequest("http://localhost:3000/api/checkin/run", {
        method: "POST",
        body: JSON.stringify({ channel: "all" }),
      }),
    );
    expect(runAllRes.status).toBe(200);
    const runAllJson = await runAllRes.json();
    expect(runAllJson.ok).toBe(true);
    expect(runAllJson.results).toHaveLength(1);
    expect(runAllJson.results[0].channel).toBe("quark");
    expect(runAllJson.results[0].status).toBe("success");
    expect(JSON.stringify(runAllJson)).not.toContain("kps_api_123456");
  });
});
