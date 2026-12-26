import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryCheckinStore, PostgresCheckinStore } from "@media-track/workflow/checkin";
import {
  DEFAULT_CHECKIN_SCHEDULE_CONFIG,
  computeStaggeredMinuteOfDay,
} from "@media-track/workflow/checkin-config";

const mocks = vi.hoisted(() => ({
  ownSettings: new Map<string, string>(),
  globalSettings: new Map<string, string>(),
  accounts: [] as Array<{ id: string }>,
  poolAvailable: false,
  mockPool: {
    query: vi.fn(),
    connect: vi.fn(),
  },
  isUpdateHoldActive: vi.fn<() => boolean>(() => false),
}));

vi.mock("./library-database", () => ({
  getLibraryDatabasePool: () => {
    if (!mocks.poolAvailable) {
      throw new Error("MEDIA_TRACK_POSTGRES_URL is required");
    }
    return mocks.mockPool;
  },
}));

vi.mock("./update-hold", () => ({
  isUpdateHoldActive: mocks.isUpdateHoldActive,
}));

vi.mock("./workflow-runtime", () => ({
  getAccountScopedSettings: (accountId: string) => ({
    getSetting: async (key: string) =>
      mocks.ownSettings.get(`${accountId}:${key}`) ?? mocks.globalSettings.get(key) ?? null,
    getOwnSetting: async (key: string) => mocks.ownSettings.get(`${accountId}:${key}`) ?? null,
  }),
  getWorkflowRepository: () => ({
    listAccounts: async () => mocks.accounts,
    setAccountSetting: async (accountId: string, key: string, value: string) => {
      mocks.ownSettings.set(`${accountId}:${key}`, value);
    },
  }),
}));

import {
  CHECKIN_CONFIG_JSON_SETTING_KEY,
  QUARK_CHECKIN_FR_SETTING_KEY,
  QUARK_CHECKIN_KPS_SETTING_KEY,
  QUARK_CHECKIN_SIGN_SETTING_KEY,
  QUARK_CHECKIN_VCODE_SETTING_KEY,
  __resetCheckinStoreForTests,
  getCheckinOverviewForAccount,
  getCheckinStore,
  getQuarkCredentialStatusForAccount,
  runManualCheckinForAccount,
  runScheduledCheckinsTick,
  saveCheckinSettingsForAccount,
} from "./checkin-runtime";
import {
  describeOperationFromRequest,
  redactSensitiveString,
  redactSensitiveValue,
} from "./system-log-redact";

function makeSettingsReader(accountId: string) {
  return {
    getSetting: async (key: string) =>
      mocks.ownSettings.get(`${accountId}:${key}`) ?? mocks.globalSettings.get(key) ?? null,
    getOwnSetting: async (key: string) => mocks.ownSettings.get(`${accountId}:${key}`) ?? null,
  };
}

beforeEach(() => {
  mocks.ownSettings.clear();
  mocks.globalSettings.clear();
  mocks.accounts = [{ id: "acct_default" }];
  mocks.poolAvailable = false;
  mocks.isUpdateHoldActive.mockReset().mockReturnValue(false);
  __resetCheckinStoreForTests();
  vi.stubEnv("MEDIA_TRACK_REHEARSAL", "0");
  vi.stubEnv("QUARK_CHECKIN_KPS", "");
  vi.stubEnv("QUARK_CHECKIN_SIGN", "");
  vi.stubEnv("QUARK_CHECKIN_VCODE", "");
  vi.stubEnv("QUARK_CHECKIN_FR", "");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("getCheckinStore", () => {
  it("无 PG 连接池时回退 InMemoryCheckinStore，可用连接池时返回 PostgresCheckinStore", () => {
    expect(getCheckinStore()).toBeInstanceOf(InMemoryCheckinStore);
    __resetCheckinStoreForTests();
    mocks.poolAvailable = true;
    expect(getCheckinStore()).toBeInstanceOf(PostgresCheckinStore);
  });
});

describe("getQuarkCredentialStatusForAccount 与演练阻断", () => {
  it("对 kps/sign/vcode 脱敏返回，并在演练模式下阻断环境变量回退", async () => {
    vi.stubEnv("QUARK_CHECKIN_KPS", "env_kps_secret_1234");
    vi.stubEnv("QUARK_CHECKIN_SIGN", "env_sign_secret_5678");
    vi.stubEnv("QUARK_CHECKIN_VCODE", "env_vcode_9012");
    vi.stubEnv("QUARK_CHECKIN_FR", "android");

    const normal = await getQuarkCredentialStatusForAccount(makeSettingsReader("acct_a"));
    expect(normal).toEqual({
      configured: true,
      fr: "android",
      kps: "env***1234",
      sign: "env***5678",
      vcode: "env***9012",
    });
    expect(JSON.stringify(normal)).not.toContain("env_kps_secret_1234");

    vi.stubEnv("MEDIA_TRACK_REHEARSAL", "1");
    const rehearsal = await getQuarkCredentialStatusForAccount(makeSettingsReader("acct_a"));
    expect(rehearsal).toEqual({
      configured: false,
      fr: "pc",
      kps: null,
      sign: null,
      vcode: null,
    });
  });
});

describe("saveCheckinSettingsForAccount 与 getCheckinOverviewForAccount", () => {
  it("支持 quarkPasteUrl 解析、强制关闭 pan115、拒绝 *** 占位符并可清空参数", async () => {
    await expect(
      saveCheckinSettingsForAccount("acct_a", { quarkKps: "***1234" }),
    ).rejects.toThrow("脱敏占位符");

    await expect(
      saveCheckinSettingsForAccount("acct_a", { quarkPasteUrl: "https://drive-m.quark.cn/?kps=***" }),
    ).rejects.toThrow("脱敏占位符");

    const saved = await saveCheckinSettingsForAccount("acct_a", {
      config: {
        enabled: true,
        windowStartHour: 7,
        windowEndHour: 11,
        channels: {
          hdhive: true,
          juying: false,
          quark: true,
          hdhaven: false,
          dian115: false,
          woniu: false,
          pan115: true,
        },
      },
      quarkPasteUrl:
        "https://drive-m.quark.cn/1/clouddrive/capacity/growth/info?pr=ucpro&fr=pc&kps=kps_A%2BB%3D%3D&sign=sign_X%2FY%3D&vcode=vcode_9988",
    });

    expect(saved.config.enabled).toBe(true);
    expect(saved.config.channels.pan115).toBe(false);
    expect(saved.quarkCredentialStatus).toEqual({
      configured: true,
      fr: "pc",
      kps: "kps***+B==",
      sign: "sig***X/Y=",
      vcode: "vco***9988",
    });
    expect(mocks.ownSettings.get(`acct_a:${QUARK_CHECKIN_KPS_SETTING_KEY}`)).toBe("kps_A+B==");
    expect(mocks.ownSettings.get(`acct_a:${QUARK_CHECKIN_SIGN_SETTING_KEY}`)).toBe("sign_X/Y=");
    expect(mocks.ownSettings.get(`acct_a:${QUARK_CHECKIN_VCODE_SETTING_KEY}`)).toBe("vcode_9988");
    expect(mocks.ownSettings.get(`acct_a:${QUARK_CHECKIN_FR_SETTING_KEY}`)).toBe("pc");

    const overview = await getCheckinOverviewForAccount("acct_a", { days: 7 });
    expect(overview.calendar.days).toBe(7);
    expect(overview.config.channels.pan115).toBe(false);
    expect(overview.rehearsalMode).toBe(false);

    const cleared = await saveCheckinSettingsForAccount("acct_a", {
      clearQuarkParams: true,
    });
    expect(cleared.quarkCredentialStatus.configured).toBe(false);
    expect(cleared.quarkCredentialStatus.kps).toBeNull();
  });
});

describe("runManualCheckinForAccount", () => {
  it("演练模式下 Fail-Closed 拦截全部签到操作且零出站请求", async () => {
    vi.stubEnv("MEDIA_TRACK_REHEARSAL", "1");
    const fetchSpy = vi.fn();

    const res = await runManualCheckinForAccount(
      "acct_a",
      { channel: "quark" },
      { store: new InMemoryCheckinStore(), quarkFetchFn: fetchSpy },
    );
    expect(res.ok).toBe(false);
    expect(res.message).toContain("演练模式");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.overview.rehearsalMode).toBe(true);
  });

  it("115 渠道禁止自动执行并返回风控提示，但支持 confirm_manual 写本地打卡记录", async () => {
    const store = new InMemoryCheckinStore();

    const blocked = await runManualCheckinForAccount(
      "acct_a",
      { channel: "pan115", action: "run" },
      { store },
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.blockedByRiskPolicy).toBe(true);
    expect(blocked.message).toContain("115 枫叶签到");

    const confirmed = await runManualCheckinForAccount(
      "acct_a",
      { channel: "pan115", action: "confirm_manual" },
      { store },
    );
    expect(confirmed.ok).toBe(true);
    expect(confirmed.message).toContain("手动签到打卡");
    expect(confirmed.overview.calendar.summary.totalSuccessToday).toBe(1);
    const pan115Meta = confirmed.overview.calendar.channels.find((c) => c.id === "pan115");
    expect(pan115Meta?.todayStatus).toBe("manual_confirmed");
  });

  it("channel=all 仅运行启用的安全渠道并跳过 pan115", async () => {
    const store = new InMemoryCheckinStore();
    mocks.ownSettings.set(
      `acct_a:${CHECKIN_CONFIG_JSON_SETTING_KEY}`,
      JSON.stringify({
        ...DEFAULT_CHECKIN_SCHEDULE_CONFIG,
        enabled: true,
        channels: { hdhive: false, juying: false, quark: true, pan115: true },
      }),
    );
    mocks.ownSettings.set(`acct_a:${QUARK_CHECKIN_KPS_SETTING_KEY}`, "kps_raw_12345");
    mocks.ownSettings.set(`acct_a:${QUARK_CHECKIN_SIGN_SETTING_KEY}`, "sign_raw_67890");
    mocks.ownSettings.set(`acct_a:${QUARK_CHECKIN_VCODE_SETTING_KEY}`, "vcode_raw_abc");

    const quarkFetchFn = vi.fn(async (url: string) => {
      if (url.includes("/growth/info")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ code: 0, data: { cap_sign: { sign_daily: false } } }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 0,
          data: { sign_daily_reward: 104_857_600, sign_progress: 2, sign_target: 7 },
        }),
      };
    });

    const res = await runManualCheckinForAccount(
      "acct_a",
      { channel: "all" },
      { store, quarkFetchFn },
    );
    expect(res.ok).toBe(true);
    expect(res.results).toHaveLength(1);
    expect(res.results[0]?.channel).toBe("quark");
    expect(res.results[0]?.status).toBe("success");
    expect(res.message).toContain("115 枫叶受风控保护已跳过");
    expect(quarkFetchFn).toHaveBeenCalledTimes(2);
  });
});

describe("runScheduledCheckinsTick 错峰调度", () => {
  it("按多账号遍历，未启用或缺凭证直接跳过不刷库，到点才执行并在 updateHold 时退出", async () => {
    const store = new InMemoryCheckinStore();
    mocks.accounts = [{ id: "acct_default" }, { id: "acct_u2" }];

    // acct_default 启用但未配任何渠道凭证 -> 跳过不写库
    mocks.ownSettings.set(
      `acct_default:${CHECKIN_CONFIG_JSON_SETTING_KEY}`,
      JSON.stringify({
        enabled: true,
        timeZone: "Asia/Shanghai",
        windowStartHour: 8,
        windowEndHour: 10,
        channels: { hdhive: false, juying: false, quark: true, pan115: false },
        juyingLuckyEnabled: true,
      }),
    );

    // acct_u2 启用夸克且配置齐全
    mocks.ownSettings.set(
      `acct_u2:${CHECKIN_CONFIG_JSON_SETTING_KEY}`,
      JSON.stringify({
        enabled: true,
        timeZone: "Asia/Shanghai",
        windowStartHour: 8,
        windowEndHour: 10,
        channels: { hdhive: false, juying: false, quark: true, pan115: false },
        juyingLuckyEnabled: true,
      }),
    );
    mocks.ownSettings.set(`acct_u2:${QUARK_CHECKIN_KPS_SETTING_KEY}`, "kps_u2_123");
    mocks.ownSettings.set(`acct_u2:${QUARK_CHECKIN_SIGN_SETTING_KEY}`, "sign_u2_456");
    mocks.ownSettings.set(`acct_u2:${QUARK_CHECKIN_VCODE_SETTING_KEY}`, "vcode_u2_789");

    const targetMinute = computeStaggeredMinuteOfDay({
      accountId: "acct_u2",
      channel: "quark",
      checkinDate: "2026-12-25",
      windowStartHour: 8,
      windowEndHour: 10,
    });
    const beforeHour = Math.floor((targetMinute - 1) / 60);
    const beforeMin = (targetMinute - 1) % 60;
    const beforeUtc = new Date(
      `2026-12-25T${String(beforeHour).padStart(2, "0")}:${String(beforeMin).padStart(2, "0")}:00+08:00`,
    );

    const quarkFetchFn = vi.fn(async (url: string) => {
      if (url.includes("/growth/info")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ code: 0, data: { cap_sign: { sign_daily: true, sign_daily_reward: 52_428_800 } } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });

    // 未到错峰分钟数 -> 不触发、不刷库
    const earlyTick = await runScheduledCheckinsTick({
      now: beforeUtc,
      interChannelDelayMs: 0,
      store,
      quarkFetchFn,
    });
    expect(earlyTick.accountsChecked).toBe(2);
    expect(earlyTick.attempts).toHaveLength(0);
    expect(store.rows.size).toBe(0);
    expect(quarkFetchFn).not.toHaveBeenCalled();

    // 刚好到错峰分钟数 -> 执行 acct_u2 夸克签到
    const exactHour = Math.floor(targetMinute / 60);
    const exactMin = targetMinute % 60;
    const exactUtc = new Date(
      `2026-12-25T${String(exactHour).padStart(2, "0")}:${String(exactMin).padStart(2, "0")}:00+08:00`,
    );

    const onTimeTick = await runScheduledCheckinsTick({
      now: exactUtc,
      interChannelDelayMs: 0,
      store,
      quarkFetchFn,
    });
    expect(onTimeTick.attempts).toHaveLength(1);
    expect(onTimeTick.attempts[0]?.status).toBe("already_checked_in");
    expect(quarkFetchFn).toHaveBeenCalledTimes(1);
    expect(await store.getRecord("acct_default", "quark", "2026-12-25")).toBeNull();

    // updateHold 激活时提前退出
    mocks.isUpdateHoldActive.mockReturnValue(true);
    const holdTick = await runScheduledCheckinsTick({
      now: exactUtc,
      interChannelDelayMs: 0,
      store,
      quarkFetchFn,
    });
    expect(holdTick).toEqual({ accountsChecked: 0, attempts: [] });
  });
});

describe("system-log-redact 签到脱敏与词边界校验", () => {
  it("对 kps/vcode/quarkPasteUrl 及独立 sign 脱敏，且不误伤 assign/design/signature", () => {
    const obj = {
      kps: "secret-kps",
      vcode: "secret-vcode",
      sign: "secret-sign",
      quark_checkin_sign: "secret-quark-sign",
      quarkPasteUrl: "https://drive-m.quark.cn/?kps=1&sign=2",
      assign: "keep-assign",
      design: "keep-design",
      signature: "keep-signature",
    };

    const cleaned = redactSensitiveValue(obj) as Record<string, unknown>;
    expect(cleaned.kps).toBe("[已脱敏]");
    expect(cleaned.vcode).toBe("[已脱敏]");
    expect(cleaned.sign).toBe("[已脱敏]");
    expect(cleaned.quark_checkin_sign).toBe("[已脱敏]");
    expect(cleaned.quarkPasteUrl).toBe("[已脱敏]");
    expect(cleaned.assign).toBe("keep-assign");
    expect(cleaned.design).toBe("keep-design");
    expect(cleaned.signature).toBe("keep-signature");

    const urlStr = redactSensitiveString(
      "https://drive-m.quark.cn/growth?kps=kps123&sign=sig456&vcode=vc789&assign=ok&fr=pc",
    );
    expect(urlStr).toBe(
      "https://drive-m.quark.cn/growth?kps=[已脱敏]&sign=[已脱敏]&vcode=[已脱敏]&assign=ok&fr=pc",
    );

    expect(describeOperationFromRequest("POST", "/api/checkin/run", false)).toEqual({
      category: "settings",
      action: "自动签到操作",
    });
  });
});
