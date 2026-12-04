import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DoubanSyncRunReport } from "@media-track/workflow/douban";
import type { DoubanWishConfigRuntimeView } from "./douban-runtime";

const mocks = vi.hoisted(() => ({
  listEnabledDoubanAccounts: vi.fn<() => Promise<string[]>>(),
  getDoubanWishConfigView: vi.fn<(accountId: string) => Promise<DoubanWishConfigRuntimeView>>(),
  syncDoubanWishForAccount: vi.fn<
    (accountId: string, opts?: { trigger?: "manual" | "worker" | "assistant"; ignoreCooldown?: boolean }) => Promise<DoubanSyncRunReport>
  >(),
  isUpdateHoldActive: vi.fn<() => boolean>(() => false),
}));

vi.mock("./douban-runtime", () => ({
  listEnabledDoubanAccounts: mocks.listEnabledDoubanAccounts,
  getDoubanWishConfigView: mocks.getDoubanWishConfigView,
  syncDoubanWishForAccount: mocks.syncDoubanWishForAccount,
}));

vi.mock("./update-hold", () => ({
  isUpdateHoldActive: mocks.isUpdateHoldActive,
  whileInFlight: async <T>(work: () => Promise<T>): Promise<T> => work(),
}));

function makeConfigView(
  overrides: Partial<DoubanWishConfigRuntimeView> = {},
): DoubanWishConfigRuntimeView {
  return {
    enabled: true,
    authMode: "cookie",
    uid: "10001",
    nickname: "测试用户",
    hasCookie: true,
    cookieHint: "已保存豆瓣登录 Cookie（含 dbcl2 凭证）",
    cookieMasked: "***abcd",
    targetStorageId: null,
    firstSyncLimit: 200,
    syncIntervalHours: 6,
    lastSyncedAt: null,
    lastStatus: "idle",
    lastMessage: null,
    cooldownUntil: null,
    lastSummary: null,
    authExpired: false,
    ...overrides,
  };
}

function makeReport(
  accountId: string,
  overrides: Partial<DoubanSyncRunReport> = {},
): DoubanSyncRunReport {
  return {
    accountId,
    trigger: "worker",
    status: "ok",
    message: "豆瓣「想看」同步完成",
    cooldownUntil: null,
    summary: {
      scanned: 5,
      queued: 2,
      reserved: 1,
      alreadyInLibrary: 2,
      unmatched: 0,
      failed: 0,
      stoppedByConsecutiveHits: false,
    },
    queuedTitles: ["电影A", "电影B"],
    reservedTitles: ["电影C"],
    unmatchedTitles: [],
    startedAt: "2026-12-02T10:00:00.000Z",
    finishedAt: "2026-12-02T10:00:05.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-02T12:00:00.000Z"));
  vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", "1");
  vi.stubEnv("MEDIA_TRACK_REHEARSAL", "0");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_DOUBAN_SYNC_WORKER_POLL_MS", "2000");

  mocks.listEnabledDoubanAccounts.mockReset().mockResolvedValue([]);
  mocks.getDoubanWishConfigView.mockReset().mockResolvedValue(makeConfigView());
  mocks.syncDoubanWishForAccount
    .mockReset()
    .mockImplementation(async (accountId) => makeReport(accountId));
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

describe("douban-sync-worker", () => {
  it.each([
    ["MEDIA_TRACK_REHEARSAL", "1", "演练模式"],
    ["MEDIA_TRACK_INPROCESS_WORKER", "0", "禁用了进程内后台任务"],
    ["MEDIA_TRACK_DEMO_MODE", "1", "演示模式"],
  ])(" skips startup when %s=%s", async (key, value, expectedHint) => {
    vi.stubEnv(key, value);
    const mod = await import("./douban-sync-worker");
    mod.__resetDoubanSyncWorkerForTests();
    mod.startDoubanSyncWorker();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.listEnabledDoubanAccounts).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(expectedHint));
  });

  it("starts once with unref timer and logs startup status", async () => {
    const unrefSpy = vi.fn();
    const realSetInterval = globalThis.setInterval;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((fn: (...args: unknown[]) => void, ms?: number) => {
        const handle = realSetInterval(fn, ms);
        return Object.assign(handle, { unref: unrefSpy });
      }) as unknown as typeof setInterval);

    const mod = await import("./douban-sync-worker");
    mod.__resetDoubanSyncWorkerForTests();
    mod.startDoubanSyncWorker();
    mod.startDoubanSyncWorker();

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(unrefSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("[douban-sync-worker] 已启动（演练禁用校验通过，轮询检查间隔 2000ms"),
    );

    mod.__resetDoubanSyncWorkerForTests();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("syncs due accounts serially and skips accounts in interval, cooldown, or authExpired", async () => {
    const executionOrder: string[] = [];
    mocks.listEnabledDoubanAccounts.mockResolvedValue([
      "acct_due_never",
      "acct_not_due",
      "acct_cooldown",
      "acct_auth_expired",
      "acct_disabled",
      "acct_due_expired_interval",
    ]);

    mocks.getDoubanWishConfigView.mockImplementation(async (accountId) => {
      switch (accountId) {
        case "acct_due_never":
          return makeConfigView({ lastSyncedAt: null });
        case "acct_not_due":
          return makeConfigView({
            syncIntervalHours: 6,
            lastSyncedAt: "2026-12-02T09:00:00.000Z", // 仅过 3 小时，未到 6 小时
          });
        case "acct_cooldown":
          return makeConfigView({
            cooldownUntil: "2026-12-02T14:00:00.000Z", // 仍在冷却期
          });
        case "acct_auth_expired":
          return makeConfigView({ authExpired: true, lastStatus: "auth_expired" });
        case "acct_disabled":
          return makeConfigView({ enabled: false });
        case "acct_due_expired_interval":
          return makeConfigView({
            syncIntervalHours: 4,
            lastSyncedAt: "2026-12-02T07:59:00.000Z", // 超过 4 小时
          });
        default:
          return makeConfigView();
      }
    });

    mocks.syncDoubanWishForAccount.mockImplementation(async (accountId) => {
      executionOrder.push(`start:${accountId}`);
      await Promise.resolve();
      executionOrder.push(`end:${accountId}`);
      return makeReport(accountId);
    });

    const mod = await import("./douban-sync-worker");
    mod.__resetDoubanSyncWorkerForTests();
    mod.startDoubanSyncWorker();

    await vi.advanceTimersByTimeAsync(2_000);

    expect(executionOrder).toEqual([
      "start:acct_due_never",
      "end:acct_due_never",
      "start:acct_due_expired_interval",
      "end:acct_due_expired_interval",
    ]);
    expect(mocks.syncDoubanWishForAccount).toHaveBeenCalledTimes(2);
    expect(mocks.syncDoubanWishForAccount).toHaveBeenNthCalledWith(1, "acct_due_never", {
      trigger: "worker",
    });
    expect(mocks.syncDoubanWishForAccount).toHaveBeenNthCalledWith(2, "acct_due_expired_interval", {
      trigger: "worker",
    });

    mod.__resetDoubanSyncWorkerForTests();
  });

  it("respects isUpdateHoldActive before and during account iteration", async () => {
    mocks.listEnabledDoubanAccounts.mockResolvedValue(["acct_1", "acct_2"]);
    mocks.isUpdateHoldActive.mockReturnValue(true);

    const mod = await import("./douban-sync-worker");
    mod.__resetDoubanSyncWorkerForTests();
    mod.startDoubanSyncWorker();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(mocks.listEnabledDoubanAccounts).not.toHaveBeenCalled();

    // 放行进入轮询，但在第一个账号同步后触发 update hold，第二个账号应停止继续
    mocks.isUpdateHoldActive.mockReturnValue(false);
    mocks.syncDoubanWishForAccount.mockImplementationOnce(async (accountId) => {
      mocks.isUpdateHoldActive.mockReturnValue(true);
      return makeReport(accountId);
    });

    await vi.advanceTimersByTimeAsync(2_000);
    expect(mocks.syncDoubanWishForAccount).toHaveBeenCalledTimes(1);
    expect(mocks.syncDoubanWishForAccount).toHaveBeenCalledWith("acct_1", { trigger: "worker" });

    mod.__resetDoubanSyncWorkerForTests();
  });

  it("aborts sync when isUpdateHoldActive flips true while awaiting getDoubanWishConfigView", async () => {
    mocks.listEnabledDoubanAccounts.mockResolvedValue(["acct_1"]);
    mocks.isUpdateHoldActive.mockReturnValue(false);
    mocks.getDoubanWishConfigView.mockImplementationOnce(async () => {
      mocks.isUpdateHoldActive.mockReturnValue(true);
      return makeConfigView();
    });

    const mod = await import("./douban-sync-worker");
    mod.__resetDoubanSyncWorkerForTests();
    await mod.runDoubanSyncWorkerTick();

    expect(mocks.getDoubanWishConfigView).toHaveBeenCalledTimes(1);
    expect(mocks.syncDoubanWishForAccount).not.toHaveBeenCalled();
  });

  it("isolates per-account errors and redacts douban secrets in logs", async () => {
    mocks.listEnabledDoubanAccounts.mockResolvedValue(["acct_cfg_err", "acct_sync_err", "acct_ok"]);
    mocks.getDoubanWishConfigView.mockImplementation(async (accountId) => {
      if (accountId === "acct_cfg_err") {
        throw new Error('读取失败 dbcl2="12345:secret_cookie_val" ck=abc999');
      }
      return makeConfigView();
    });
    mocks.syncDoubanWishForAccount.mockImplementation(async (accountId) => {
      if (accountId === "acct_sync_err") {
        throw new Error("请求失败 cookie: dbcl2=999:raw_secret_val; bid=xyz123");
      }
      return makeReport(accountId);
    });

    const mod = await import("./douban-sync-worker");
    mod.__resetDoubanSyncWorkerForTests();
    await mod.runDoubanSyncWorkerTick();

    expect(mocks.syncDoubanWishForAccount).toHaveBeenCalledTimes(2);
    expect(mocks.syncDoubanWishForAccount).toHaveBeenLastCalledWith("acct_ok", {
      trigger: "worker",
    });

    const errorCalls = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(errorCalls).toContain("读取豆瓣配置失败");
    expect(errorCalls).toContain("执行豆瓣同步失败");
    expect(errorCalls).toContain("[已脱敏]");
    expect(errorCalls).not.toContain("secret_cookie_val");
    expect(errorCalls).not.toContain("raw_secret_val");
    expect(errorCalls).not.toContain("abc999");

    // 列表查询异常也应脱敏且写明步骤
    mocks.listEnabledDoubanAccounts.mockRejectedValueOnce(new Error("DB error bid=secret_bid_777"));
    await mod.runDoubanSyncWorkerTick();
    const allErrors = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(allErrors).toContain("查询启用豆瓣同步账号列表失败");
    expect(allErrors).not.toContain("secret_bid_777");
  });
});
