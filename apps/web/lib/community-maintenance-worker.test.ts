import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { XiaoyaSyncStatus } from "@media-track/workflow/xiaoya";
import type { XiaoyaEffectiveConfig, XiaoyaManualSyncOutcome } from "./xiaoya-runtime";

const mocks = vi.hoisted(() => ({
  getXiaoyaConfig: vi.fn<() => Promise<XiaoyaEffectiveConfig>>(),
  getXiaoyaSyncStatus: vi.fn<() => Promise<XiaoyaSyncStatus>>(),
  syncXiaoyaNow: vi.fn<() => Promise<XiaoyaManualSyncOutcome>>(),
  runScheduledCheckinsTick: vi.fn<() => Promise<{ accountsChecked: number; attempts: unknown[] }>>(),
  isUpdateHoldActive: vi.fn<() => boolean>(() => false),
}));

vi.mock("./xiaoya-runtime", () => ({
  getXiaoyaConfig: mocks.getXiaoyaConfig,
  getXiaoyaSyncStatus: mocks.getXiaoyaSyncStatus,
  syncXiaoyaNow: mocks.syncXiaoyaNow,
}));

vi.mock("./checkin-runtime", () => ({
  runScheduledCheckinsTick: mocks.runScheduledCheckinsTick,
}));

vi.mock("./update-hold", () => ({
  isUpdateHoldActive: mocks.isUpdateHoldActive,
  whileInFlight: async <T>(work: () => Promise<T>): Promise<T> => work(),
}));

function makeConfig(overrides: Partial<XiaoyaEffectiveConfig> = {}): XiaoyaEffectiveConfig {
  return {
    enabled: true,
    baseUrl: "https://ailg.ggbond.org",
    dbBaseUrl: "",
    syncIntervalHours: 24,
    fromEnv: false,
    ...overrides,
  };
}

function makeStatus(overrides: Partial<XiaoyaSyncStatus> = {}): XiaoyaSyncStatus {
  return {
    lastSyncedAt: null,
    lastResult: "idle",
    lastError: null,
    mountCount: 0,
    entryCount: 0,
    files: {},
    ...overrides,
  };
}

function makeOutcome(overrides: Partial<XiaoyaManualSyncOutcome> = {}): XiaoyaManualSyncOutcome {
  return {
    ok: true,
    message: "小雅索引同步完成：挂载 3 条，索引 120 条。",
    status: makeStatus({
      lastSyncedAt: "2026-12-25T07:00:00.000Z",
      lastResult: "synced",
      mountCount: 3,
      entryCount: 120,
    }),
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-25T12:00:00.000Z"));
  vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", "1");
  vi.stubEnv("MEDIA_TRACK_REHEARSAL", "0");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_COMMUNITY_WORKER_POLL_MS", "2000");

  mocks.getXiaoyaConfig.mockReset().mockResolvedValue(makeConfig());
  mocks.getXiaoyaSyncStatus.mockReset().mockResolvedValue(makeStatus());
  mocks.syncXiaoyaNow.mockReset().mockResolvedValue(makeOutcome());
  mocks.runScheduledCheckinsTick.mockReset().mockResolvedValue({
    accountsChecked: 0,
    attempts: [],
  });
  mocks.isUpdateHoldActive.mockReset().mockReturnValue(false);

  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("community-maintenance-worker", () => {
  it.each([
    ["MEDIA_TRACK_REHEARSAL", "1", "演练模式"],
    ["MEDIA_TRACK_INPROCESS_WORKER", "0", "禁用了进程内后台任务"],
    ["MEDIA_TRACK_DEMO_MODE", "1", "演示模式"],
  ])("当 %s=%s 时跳过启动且不执行 tick", async (key, value, expectedHint) => {
    vi.stubEnv(key, value);
    const mod = await import("./community-maintenance-worker");
    mod.__resetCommunityMaintenanceWorkerForTests();
    mod.startCommunityMaintenanceWorker();

    await vi.advanceTimersByTimeAsync(5_000);
    await mod.runCommunityMaintenanceTick();
    expect(mocks.getXiaoyaConfig).not.toHaveBeenCalled();
    expect(mocks.syncXiaoyaNow).not.toHaveBeenCalled();
    expect(mocks.runScheduledCheckinsTick).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(expectedHint));
  });

  it("重复调用 start 只创建一次定时器并注册 unref", async () => {
    const unrefSpy = vi.fn();
    const realSetInterval = globalThis.setInterval;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((fn: (...args: unknown[]) => void, ms?: number) => {
        const handle = realSetInterval(fn, ms);
        return Object.assign(handle, { unref: unrefSpy });
      }) as unknown as typeof setInterval);

    const mod = await import("./community-maintenance-worker");
    mod.__resetCommunityMaintenanceWorkerForTests();
    mod.startCommunityMaintenanceWorker();
    mod.startCommunityMaintenanceWorker();

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(unrefSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("[community-maintenance-worker] 已启动"),
    );

    mod.__resetCommunityMaintenanceWorkerForTests();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("小雅关闭或仍在同步周期内时跳过同步", async () => {
    const mod = await import("./community-maintenance-worker");
    mod.__resetCommunityMaintenanceWorkerForTests();

    mocks.getXiaoyaConfig.mockResolvedValueOnce(makeConfig({ enabled: false }));
    await mod.runCommunityMaintenanceTick();
    expect(mocks.syncXiaoyaNow).not.toHaveBeenCalled();

    mocks.getXiaoyaConfig.mockResolvedValueOnce(makeConfig({ enabled: true, syncIntervalHours: 24 }));
    mocks.getXiaoyaSyncStatus.mockResolvedValueOnce(
      makeStatus({ lastSyncedAt: "2026-12-25T06:00:00.000Z" }), // 仅过 6 小时
    );
    await mod.runCommunityMaintenanceTick();
    expect(mocks.syncXiaoyaNow).not.toHaveBeenCalled();
  });

  it("首次或超过 syncIntervalHours 后触发增量同步", async () => {
    const mod = await import("./community-maintenance-worker");
    mod.__resetCommunityMaintenanceWorkerForTests();

    // 首次同步（lastSyncedAt 为 null）
    await mod.runCommunityMaintenanceTick();
    expect(mocks.syncXiaoyaNow).toHaveBeenCalledTimes(1);

    // 超过 24 小时后再次同步
    mocks.getXiaoyaConfig.mockResolvedValueOnce(makeConfig({ enabled: true, syncIntervalHours: 12 }));
    mocks.getXiaoyaSyncStatus.mockResolvedValueOnce(
      makeStatus({ lastSyncedAt: "2026-12-24T23:59:00.000Z" }), // 距 12:00 已过 12h 1m
    );
    await mod.runCommunityMaintenanceTick();
    expect(mocks.syncXiaoyaNow).toHaveBeenCalledTimes(2);
  });

  it("update hold 激活时跳过执行，即使在等待配置后才触发", async () => {
    const mod = await import("./community-maintenance-worker");
    mod.__resetCommunityMaintenanceWorkerForTests();

    mocks.isUpdateHoldActive.mockReturnValue(true);
    await mod.runCommunityMaintenanceTick();
    expect(mocks.getXiaoyaConfig).not.toHaveBeenCalled();

    mocks.isUpdateHoldActive.mockReturnValue(false);
    mocks.getXiaoyaSyncStatus.mockImplementationOnce(async () => {
      mocks.isUpdateHoldActive.mockReturnValue(true);
      return makeStatus();
    });
    await mod.runCommunityMaintenanceTick();
    expect(mocks.syncXiaoyaNow).not.toHaveBeenCalled();
  });

  it("异常隔离：配置读取或同步抛错时记录中文日志而不崩溃，且不影响自动签到调度", async () => {
    const mod = await import("./community-maintenance-worker");
    mod.__resetCommunityMaintenanceWorkerForTests();

    mocks.getXiaoyaConfig.mockRejectedValueOnce(new Error("数据库连接超时"));
    await mod.runCommunityMaintenanceTick();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("读取小雅全局配置失败"));
    expect(mocks.runScheduledCheckinsTick).toHaveBeenCalledTimes(1);

    mocks.syncXiaoyaNow.mockRejectedValueOnce(new Error("网络请求超时"));
    await mod.runCommunityMaintenanceTick();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("执行小雅定时同步异常"));
    expect(mocks.runScheduledCheckinsTick).toHaveBeenCalledTimes(2);
  });

  it("错峰自动签到调度与小雅同步双向隔离：签到抛错不阻断小雅执行", async () => {
    const mod = await import("./community-maintenance-worker");
    mod.__resetCommunityMaintenanceWorkerForTests();

    mocks.runScheduledCheckinsTick.mockRejectedValueOnce(new Error("签到数据库短暂不可用"));
    await mod.runCommunityMaintenanceTick();
    expect(mocks.syncXiaoyaNow).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("执行自动签到调度异常"));

    mocks.runScheduledCheckinsTick.mockResolvedValueOnce({
      accountsChecked: 2,
      attempts: [
        {
          outcome: "executed",
          channel: "hdhive",
          checkinDate: "2026-12-25",
          status: "success",
          rewardSummary: "+5 积分",
          errorMessage: null,
          blockedByRiskPolicy: false,
          record: null,
        },
      ],
    });
    await mod.runCommunityMaintenanceTick();
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("自动签到调度本轮检查 2 个账号，触发 1 次"),
    );
  });
});
