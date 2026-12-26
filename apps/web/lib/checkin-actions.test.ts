import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CHECKIN_SCHEDULE_CONFIG,
  PAN115_CHECKIN_RISK_REASON,
  type CheckinCalendarView,
  type CheckinChannelId,
  type CheckinScheduleConfig,
} from "@media-track/workflow/checkin-config";
import type {
  CheckinOverviewData,
  QuarkCredentialStatus,
  RunCheckinOverviewResult,
} from "./checkin-runtime";

const mocks = vi.hoisted(() => ({
  accountId: "acct_alice" as string | null,
  demoMode: false,
  revalidatePath: vi.fn(),
  getCheckinOverviewForAccount: vi.fn(),
  saveCheckinSettingsForAccount: vi.fn(),
  runManualCheckinForAccount: vi.fn(),
}));

vi.mock("next/cache", () => ({
  revalidatePath: mocks.revalidatePath,
}));

vi.mock("./demo-mode", () => ({
  assertNotDemo: () => {
    if (mocks.demoMode) {
      const err = new Error("演示站为只读：此操作在 demo 模式下不可用。请自部署后使用。");
      err.name = "DemoReadOnlyError";
      throw err;
    }
  },
}));

vi.mock("./workflow-runtime", () => ({
  requireAuthenticatedAccountId: async () => {
    if (!mocks.accountId) {
      throw new Error("未登录，请先登录后再操作。");
    }
    return mocks.accountId;
  },
}));

vi.mock("./checkin-runtime", () => ({
  getCheckinOverviewForAccount: mocks.getCheckinOverviewForAccount,
  saveCheckinSettingsForAccount: mocks.saveCheckinSettingsForAccount,
  runManualCheckinForAccount: mocks.runManualCheckinForAccount,
}));

import {
  confirmPan115ManualCheckinAction,
  loadCheckinOverviewAction,
  runCheckinAction,
  saveCheckinConfigAction,
} from "./checkin-actions";

function makeQuarkStatus(
  overrides: Partial<QuarkCredentialStatus> = {},
): QuarkCredentialStatus {
  return {
    configured: true,
    fr: "pc",
    kps: "kps***1234",
    sign: "sig***5678",
    vcode: "vcd***9012",
    ...overrides,
  };
}

function makeCalendar(
  overrides: Partial<CheckinCalendarView> = {},
): CheckinCalendarView {
  return {
    days: 14,
    timeZone: "Asia/Shanghai",
    todayDate: "2026-12-25",
    channels: [
      {
        id: "hdhive",
        label: "HDHive 影巢",
        description: "desc",
        automationPolicy: "safe_auto",
        enabled: true,
        configured: true,
        todayStatus: "success",
      },
      {
        id: "juying",
        label: "聚影 JuYing",
        description: "desc",
        automationPolicy: "safe_auto",
        enabled: true,
        configured: true,
        todayStatus: null,
      },
      {
        id: "quark",
        label: "夸克网盘空间",
        description: "desc",
        automationPolicy: "safe_auto",
        enabled: true,
        configured: true,
        todayStatus: null,
      },
      {
        id: "pan115",
        label: "115 网盘枫叶",
        description: "desc",
        automationPolicy: "paused_high_risk",
        enabled: false,
        configured: false,
        todayStatus: null,
        riskNotice: PAN115_CHECKIN_RISK_REASON,
      },
    ],
    dates: [
      {
        date: "2026-12-25",
        entries: {
          hdhive: null,
          juying: null,
          quark: null,
          hdhaven: null,
          dian115: null,
          woniu: null,
          pan115: null,
        },
      },
    ],
    summary: {
      totalSuccessToday: 1,
      enabledCount: 3,
      streakDaysByChannel: {
        hdhive: 1,
        juying: 0,
        quark: 0,
        hdhaven: 0,
        dian115: 0,
        woniu: 0,
        pan115: 0,
      },
    },
    ...overrides,
  };
}

function makeOverview(
  overrides: Partial<CheckinOverviewData> = {},
): CheckinOverviewData {
  return {
    config: {
      ...DEFAULT_CHECKIN_SCHEDULE_CONFIG,
      enabled: true,
      channels: {
        hdhive: true,
        juying: true,
        quark: true,
        hdhaven: false,
        dian115: false,
        woniu: false,
        pan115: false,
      },
    },
    quarkCredentialStatus: makeQuarkStatus(),
    calendar: makeCalendar(),
    rehearsalMode: false,
    ...overrides,
  };
}

let savedRehearsalEnv: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  savedRehearsalEnv = process.env.MEDIA_TRACK_REHEARSAL;
  delete process.env.MEDIA_TRACK_REHEARSAL;
  mocks.accountId = "acct_alice";
  mocks.demoMode = false;
  mocks.getCheckinOverviewForAccount.mockResolvedValue(makeOverview());
  mocks.saveCheckinSettingsForAccount.mockResolvedValue({
    config: makeOverview().config,
    quarkCredentialStatus: makeQuarkStatus(),
  });
  mocks.runManualCheckinForAccount.mockResolvedValue({
    ok: true,
    message: "签到成功",
    results: [],
    overview: makeOverview(),
  } satisfies RunCheckinOverviewResult);
});

afterEach(() => {
  if (savedRehearsalEnv === undefined) {
    delete process.env.MEDIA_TRACK_REHEARSAL;
  } else {
    process.env.MEDIA_TRACK_REHEARSAL = savedRehearsalEnv;
  }
});

describe("checkin-actions", () => {
  it("rejects unauthenticated callers and demo mode across all actions", async () => {
    mocks.accountId = null;
    expect((await loadCheckinOverviewAction()).success).toBe(false);
    expect((await saveCheckinConfigAction({ config: { enabled: true } })).success).toBe(false);
    expect((await runCheckinAction({ channel: "all" })).success).toBe(false);
    expect((await confirmPan115ManualCheckinAction()).success).toBe(false);
    expect(mocks.getCheckinOverviewForAccount).not.toHaveBeenCalled();
    expect(mocks.saveCheckinSettingsForAccount).not.toHaveBeenCalled();
    expect(mocks.runManualCheckinForAccount).not.toHaveBeenCalled();

    mocks.accountId = "acct_alice";
    mocks.demoMode = true;
    const demoLoad = await loadCheckinOverviewAction();
    const demoSave = await saveCheckinConfigAction({ config: { enabled: true } });
    const demoRun = await runCheckinAction({ channel: "hdhive" });
    const demoPan115 = await confirmPan115ManualCheckinAction();

    for (const res of [demoLoad, demoSave, demoRun, demoPan115]) {
      expect(res.success).toBe(false);
      expect(res.message).toContain("演示站");
    }
    expect(mocks.getCheckinOverviewForAccount).not.toHaveBeenCalled();
    expect(mocks.saveCheckinSettingsForAccount).not.toHaveBeenCalled();
    expect(mocks.runManualCheckinForAccount).not.toHaveBeenCalled();
  });

  it("blocks external check-in execution in rehearsal mode while keeping overview readable", async () => {
    process.env.MEDIA_TRACK_REHEARSAL = "1";

    const runRes = await runCheckinAction({ channel: "all" });
    expect(runRes).toMatchObject({
      success: false,
      rehearsalBlocked: true,
    });
    expect(runRes.message).toContain("演练模式");
    expect(mocks.runManualCheckinForAccount).not.toHaveBeenCalled();

    const overviewRes = await loadCheckinOverviewAction({ days: 7 });
    expect(overviewRes.success).toBe(true);
    expect(mocks.getCheckinOverviewForAccount).toHaveBeenCalledWith("acct_alice", { days: 7 });
  });

  it("blocks pan115 automated run under risk policy and allows manual confirmation", async () => {
    const blockedRes = await runCheckinAction({ channel: "pan115" });
    expect(blockedRes).toMatchObject({
      success: false,
      blockedByRiskPolicy: true,
      message: PAN115_CHECKIN_RISK_REASON,
    });
    expect(mocks.runManualCheckinForAccount).not.toHaveBeenCalled();

    const manualOverview = makeOverview({
      calendar: makeCalendar({
        dates: [
          {
            date: "2026-12-25",
            entries: {
              hdhive: null,
              juying: null,
              quark: null,
              hdhaven: null,
              dian115: null,
              woniu: null,
              pan115: {
                id: "log_115",
                accountId: "acct_alice",
                channel: "pan115",
                checkinDate: "2026-12-25",
                status: "manual_confirmed",
                triggerSource: "manual",
                rewardSummary: "已手动打卡确认",
                errorMessage: null,
                attemptCount: 1,
                details: { confirmedBy: "user" },
                startedAt: "2026-12-25T08:00:00.000Z",
                finishedAt: "2026-12-25T08:00:00.000Z",
                updatedAt: "2026-12-25T08:00:00.000Z",
              },
            },
          },
        ],
      }),
    });
    mocks.runManualCheckinForAccount.mockResolvedValueOnce({
      ok: true,
      message: "已记录今日 115 枫叶手动签到打卡",
      results: [],
      overview: manualOverview,
    });

    const confirmRes = await confirmPan115ManualCheckinAction({ days: 7 });
    expect(confirmRes.success).toBe(true);
    expect(confirmRes.message).toContain("115");
    expect(confirmRes.overview?.calendar.dates[0]?.entries.pan115?.status).toBe("manual_confirmed");
    expect(mocks.runManualCheckinForAccount).toHaveBeenCalledWith("acct_alice", {
      channel: "pan115",
      action: "confirm_manual",
      days: 7,
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/settings");
  });

  it("rejects masked placeholders, invalid windows, and invalid quark paste URLs before calling runtime", async () => {
    const maskedRes = await saveCheckinConfigAction({
      quarkPasteUrl: "https://drive-m.quark.cn/1/clouddrive/capacity/growth/info?kps=kps***1234&sign=abc&vcode=def",
    });
    expect(maskedRes.success).toBe(false);
    expect(maskedRes.message).toContain("脱敏占位符");
    expect(mocks.saveCheckinSettingsForAccount).not.toHaveBeenCalled();

    const badUrlRes = await saveCheckinConfigAction({
      quarkPasteUrl: "kps=only_kps&sign=only_sign",
    });
    expect(badUrlRes.success).toBe(false);
    expect(badUrlRes.message).toContain("vcode");
    expect(mocks.saveCheckinSettingsForAccount).not.toHaveBeenCalled();

    const badHourRes = await saveCheckinConfigAction({
      config: {
        windowStartHour: 12,
        windowEndHour: 10,
      },
    });
    expect(badHourRes.success).toBe(false);
    expect(badHourRes.message).toContain("大于开始小时");
    expect(mocks.saveCheckinSettingsForAccount).not.toHaveBeenCalled();
  });

  it("forces pan115 false, saves valid config, revalidates settings, and redacts leaked secrets on error", async () => {
    const validPaste =
      "https://drive-m.quark.cn/1/clouddrive/capacity/growth/info?pr=ucpro&fr=pc&kps=RAW_KPS_SECRET_XYZ&sign=RAW_SIGN_SECRET_123&vcode=RAW_VCODE_456";

    const savedRes = await saveCheckinConfigAction({
      days: 7,
      config: {
        enabled: true,
        timeZone: "Invalid/Zone",
        windowStartHour: 8,
        windowEndHour: 10,
        channels: {
          hdhive: true,
          juying: false,
          quark: true,
          pan115: true,
        } as CheckinScheduleConfig["channels"],
        juyingLuckyEnabled: true,
      },
      quarkPasteUrl: validPaste,
    });

    expect(savedRes.success).toBe(true);
    expect(mocks.saveCheckinSettingsForAccount).toHaveBeenCalledWith("acct_alice", {
      config: {
        enabled: true,
        timeZone: "Asia/Shanghai",
        windowStartHour: 8,
        windowEndHour: 10,
        channels: {
          hdhive: true,
          juying: false,
          quark: true,
          hdhaven: false,
          dian115: false,
          woniu: false,
          pan115: false,
        },
        juyingLuckyEnabled: true,
      },
      quarkPasteUrl: validPaste,
    });
    expect(mocks.getCheckinOverviewForAccount).toHaveBeenCalledWith("acct_alice", { days: 7 });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/settings");

    // 异常文本中包含夸克密钥时必须脱敏
    mocks.saveCheckinSettingsForAccount.mockRejectedValueOnce(
      new Error("存储失败 kps=RAW_KPS_SECRET_XYZ&sign=RAW_SIGN_SECRET_123"),
    );
    const errRes = await saveCheckinConfigAction({
      quarkPasteUrl: validPaste,
    });
    expect(errRes.success).toBe(false);
    expect(errRes.message).toContain("[已脱敏]");
    expect(errRes.message).not.toContain("RAW_KPS_SECRET_XYZ");
    expect(errRes.message).not.toContain("RAW_SIGN_SECRET_123");
  });

  it("validates channel input, clamps calendar days, and triggers manual check-in", async () => {
    const badChannel = await runCheckinAction({
      channel: "unknown_drive" as unknown as CheckinChannelId,
    });
    expect(badChannel.success).toBe(false);
    expect(mocks.runManualCheckinForAccount).not.toHaveBeenCalled();

    const runRes = await runCheckinAction({ channel: "quark", days: 99 });
    expect(runRes.success).toBe(true);
    expect(mocks.runManualCheckinForAccount).toHaveBeenCalledWith("acct_alice", {
      channel: "quark",
      action: "run",
      days: 31,
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/settings");

    await loadCheckinOverviewAction({ days: 0 });
    expect(mocks.getCheckinOverviewForAccount).toHaveBeenCalledWith("acct_alice", { days: 1 });
  });
});
