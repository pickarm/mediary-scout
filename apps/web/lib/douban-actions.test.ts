import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DoubanAuthMode,
  DoubanWishConfigPatch,
  DoubanWishConfigRuntimeView,
  DoubanWishSyncItemRecord,
} from "./douban-types";

const mocks = vi.hoisted(() => ({
  accountId: "acct_alice" as string | null,
  demoMode: false,
  revalidatePath: vi.fn(),
  toDataURL: vi.fn<() => Promise<string>>(),
  getDoubanWishConfigView: vi.fn(),
  saveDoubanWishConfigForAccount: vi.fn(),
  testDoubanConnectionForAccount: vi.fn(),
  beginDoubanQrLoginForAccount: vi.fn(),
  pollDoubanQrLoginForAccount: vi.fn(),
  syncDoubanWishForAccount: vi.fn(),
  listDoubanSyncItemsForAccount: vi.fn(),
  bindDoubanUnmatchedItemForAccount: vi.fn(),
  resetDoubanSyncItemForAccount: vi.fn(),
}));

vi.mock("next/cache", () => ({
  revalidatePath: mocks.revalidatePath,
}));

vi.mock("qrcode", () => ({
  default: {
    toDataURL: mocks.toDataURL,
  },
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
      throw new Error("未登录：请先登录后再继续操作。");
    }
    return mocks.accountId;
  },
}));

vi.mock("./douban-runtime", () => ({
  getDoubanWishConfigView: mocks.getDoubanWishConfigView,
  saveDoubanWishConfigForAccount: mocks.saveDoubanWishConfigForAccount,
  testDoubanConnectionForAccount: mocks.testDoubanConnectionForAccount,
  beginDoubanQrLoginForAccount: mocks.beginDoubanQrLoginForAccount,
  pollDoubanQrLoginForAccount: mocks.pollDoubanQrLoginForAccount,
  syncDoubanWishForAccount: mocks.syncDoubanWishForAccount,
  listDoubanSyncItemsForAccount: mocks.listDoubanSyncItemsForAccount,
  bindDoubanUnmatchedItemForAccount: mocks.bindDoubanUnmatchedItemForAccount,
  resetDoubanSyncItemForAccount: mocks.resetDoubanSyncItemForAccount,
}));

import {
  beginDoubanQrLoginAction,
  bindDoubanUnmatchedAction,
  getDoubanWishStateAction,
  listDoubanSyncItemsAction,
  pollDoubanQrLoginAction,
  resetDoubanSyncItemAction,
  saveDoubanWishConfigAction,
  syncDoubanWishNowAction,
  testDoubanConnectionAction,
} from "./douban-actions";

function makeConfig(overrides: Partial<DoubanWishConfigRuntimeView> = {}): DoubanWishConfigRuntimeView {
  return {
    enabled: true,
    authMode: "cookie",
    uid: "123456",
    nickname: "巡影用户",
    hasCookie: true,
    cookieHint: "已保存豆瓣登录 Cookie（含 dbcl2 凭证）",
    cookieMasked: "***9988",
    targetStorageId: "st_1",
    firstSyncLimit: 200,
    syncIntervalHours: 6,
    lastSyncedAt: "2026-12-02T10:00:00.000Z",
    lastStatus: "ok",
    lastMessage: "同步完成",
    cooldownUntil: null,
    lastSummary: null,
    authExpired: false,
    ...overrides,
  };
}

function makeItem(overrides: Partial<DoubanWishSyncItemRecord> = {}): DoubanWishSyncItemRecord {
  return {
    accountId: "acct_alice",
    doubanId: "1292052",
    title: "肖申克的救赎",
    year: 1994,
    mediaType: "movie",
    tmdbId: 278,
    seasonNumber: null,
    status: "queued",
    workflowRunId: "run_1",
    note: "已入队",
    wishedAt: "2026-12-01T00:00:00.000Z",
    syncedAt: "2026-12-02T10:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.accountId = "acct_alice";
  mocks.demoMode = false;
  mocks.toDataURL.mockResolvedValue("data:image/png;base64,doubanqr");
  mocks.getDoubanWishConfigView.mockResolvedValue(makeConfig());
  mocks.saveDoubanWishConfigForAccount.mockResolvedValue(makeConfig());
  mocks.listDoubanSyncItemsForAccount.mockResolvedValue([makeItem()]);
});

describe("douban-actions", () => {
  it("rejects unauthenticated callers and demo mode across actions without calling runtime", async () => {
    mocks.accountId = null;
    expect((await getDoubanWishStateAction()).success).toBe(false);
    expect((await saveDoubanWishConfigAction({ enabled: true })).success).toBe(false);
    expect((await testDoubanConnectionAction()).success).toBe(false);
    expect((await beginDoubanQrLoginAction()).success).toBe(false);
    expect((await pollDoubanQrLoginAction("tok_1")).success).toBe(false);
    expect((await syncDoubanWishNowAction()).success).toBe(false);
    expect((await listDoubanSyncItemsAction()).success).toBe(false);
    expect(
      (await bindDoubanUnmatchedAction({ doubanId: "123", tmdbId: 100, mediaType: "movie" })).success,
    ).toBe(false);
    expect((await resetDoubanSyncItemAction("123")).success).toBe(false);
    expect(mocks.getDoubanWishConfigView).not.toHaveBeenCalled();

    mocks.accountId = "acct_alice";
    mocks.demoMode = true;
    const demoRes = await saveDoubanWishConfigAction({ enabled: true });
    expect(demoRes.success).toBe(false);
    expect(demoRes.message).toContain("演示站");
    expect(mocks.saveDoubanWishConfigForAccount).not.toHaveBeenCalled();
  });

  it("validates masked cookie placeholder, positive integers, and revalidates on save", async () => {
    const maskedRes = await saveDoubanWishConfigAction({ cookie: "***9988" });
    expect(maskedRes.success).toBe(false);
    expect(maskedRes.message).toContain("脱敏占位符");
    expect(mocks.saveDoubanWishConfigForAccount).not.toHaveBeenCalled();

    const invalidLimit = await saveDoubanWishConfigAction({ firstSyncLimit: 0 });
    expect(invalidLimit.success).toBe(false);
    expect(invalidLimit.message).toContain("正整数");

    const invalidInterval = await saveDoubanWishConfigAction({ syncIntervalHours: -2 });
    expect(invalidInterval.success).toBe(false);
    expect(invalidInterval.message).toContain("正整数");

    const saved = await saveDoubanWishConfigAction({
      enabled: true,
      firstSyncLimit: 150,
      syncIntervalHours: 12,
    });
    expect(saved.success).toBe(true);
    expect(saved.config?.cookieMasked).toBe("***9988");
    expect(mocks.saveDoubanWishConfigForAccount).toHaveBeenCalledWith("acct_alice", {
      enabled: true,
      firstSyncLimit: 150,
      syncIntervalHours: 12,
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/settings");

    // 即使旧调用方仍传入 targetStorageId，也不要求且剥离该字段，交由多盘协同队列调度
    mocks.saveDoubanWishConfigForAccount.mockClear();
    const legacySave = await saveDoubanWishConfigAction({
      enabled: true,
      targetStorageId: "cs_legacy_old",
    });
    expect(legacySave.success).toBe(true);
    expect(mocks.saveDoubanWishConfigForAccount).toHaveBeenCalledWith("acct_alice", {
      enabled: true,
    });
  });

  it("tests connection and redacts secrets in connection messages and errors", async () => {
    mocks.testDoubanConnectionForAccount.mockResolvedValueOnce({
      ok: true,
      mode: "cookie",
      uid: "123456",
      nickname: "巡影用户",
      sampleCount: 12,
      message: "连接成功（dbcl2=123456:leak_secret）",
    });
    const okRes = await testDoubanConnectionAction({ authMode: "cookie" });
    expect(okRes.success).toBe(true);
    expect(okRes.message).toContain("[已脱敏]");
    expect(okRes.message).not.toContain("leak_secret");

    mocks.saveDoubanWishConfigForAccount.mockRejectedValueOnce(
      new Error("保存出错 cookie: dbcl2=1:super_raw_secret; ck=raw_ck_123"),
    );
    const errRes = await saveDoubanWishConfigAction({
      cookie: "dbcl2=1:super_raw_secret; ck=raw_ck_123",
    });
    expect(errRes.success).toBe(false);
    expect(errRes.message).toContain("[已脱敏]");
    expect(errRes.message).not.toContain("super_raw_secret");
    expect(errRes.message).not.toContain("raw_ck_123");
  });

  it("begins QR login with DataURL fallback and polls QR status with revalidate on confirm", async () => {
    mocks.beginDoubanQrLoginForAccount.mockResolvedValueOnce({
      token: "qr_tok_1",
      qrUrl: "https://accounts.douban.com/qr/1",
      qrcodeUrl: "https://accounts.douban.com/qr/1",
      qrImageUrl: "https://img.douban.example/qr.png",
      expiresAt: "2026-12-02T12:10:00.000Z",
    });

    const beginOk = await beginDoubanQrLoginAction();
    expect(beginOk).toMatchObject({
      success: true,
      token: "qr_tok_1",
      qrcodeDataUrl: "data:image/png;base64,doubanqr",
    });

    mocks.toDataURL.mockRejectedValueOnce(new Error("canvas error"));
    mocks.beginDoubanQrLoginForAccount.mockResolvedValueOnce({
      token: "qr_tok_2",
      qrUrl: "https://accounts.douban.com/qr/2",
      qrcodeUrl: "https://accounts.douban.com/qr/2",
      qrImageUrl: "https://img.douban.example/qr2.png",
      expiresAt: "2026-12-02T12:10:00.000Z",
    });
    const beginFallback = await beginDoubanQrLoginAction();
    expect(beginFallback.qrcodeDataUrl).toBe("https://img.douban.example/qr2.png");

    const emptyToken = await pollDoubanQrLoginAction("   ");
    expect(emptyToken.success).toBe(false);
    expect(emptyToken.status).toBe("error");

    mocks.pollDoubanQrLoginForAccount.mockResolvedValueOnce({
      status: "confirmed",
      message: "豆瓣扫码登录成功",
      config: makeConfig(),
    });
    const confirmed = await pollDoubanQrLoginAction("qr_tok_1");
    expect(confirmed).toMatchObject({
      success: true,
      status: "confirmed",
      config: { cookieMasked: "***9988" },
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/settings");
  });

  it("runs manual sync, validates manual bind, and resets sync items", async () => {
    mocks.syncDoubanWishForAccount.mockResolvedValueOnce({
      accountId: "acct_alice",
      trigger: "manual",
      status: "ok",
      message: "同步完成",
      cooldownUntil: null,
      summary: {
        scanned: 3,
        queued: 1,
        reserved: 0,
        alreadyInLibrary: 1,
        unmatched: 1,
        failed: 0,
        stoppedByConsecutiveHits: false,
      },
      queuedTitles: ["电影A"],
      reservedTitles: [],
      unmatchedTitles: ["未知片"],
      startedAt: "2026-12-02T10:00:00.000Z",
      finishedAt: "2026-12-02T10:00:05.000Z",
    });

    const syncRes = await syncDoubanWishNowAction({ ignoreCooldown: true });
    expect(syncRes.success).toBe(true);
    expect(mocks.syncDoubanWishForAccount).toHaveBeenCalledWith("acct_alice", {
      trigger: "manual",
      ignoreCooldown: true,
    });
    expect(syncRes.items).toHaveLength(1);
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/settings");

    // 手动绑定输入校验
    const badTmdb = await bindDoubanUnmatchedAction({
      doubanId: "999",
      tmdbId: 0,
      mediaType: "movie",
    });
    expect(badTmdb.success).toBe(false);
    expect(mocks.bindDoubanUnmatchedItemForAccount).not.toHaveBeenCalled();

    const badSeason = await bindDoubanUnmatchedAction({
      doubanId: "999",
      tmdbId: 1396,
      mediaType: "tv",
      seasonNumber: -1,
    });
    expect(badSeason.success).toBe(false);

    mocks.bindDoubanUnmatchedItemForAccount.mockResolvedValueOnce({
      status: "queued",
      item: makeItem({ doubanId: "999", mediaType: "tv", tmdbId: 1396, seasonNumber: 2 }),
      workflowRunId: "run_tv_2",
      message: "手动绑定成功并已入队追更第 2 季",
    });
    const bindOk = await bindDoubanUnmatchedAction({
      doubanId: "999",
      tmdbId: 1396,
      mediaType: "tv",
      seasonNumber: 2,
    });
    expect(bindOk.success).toBe(true);
    expect(mocks.bindDoubanUnmatchedItemForAccount).toHaveBeenCalledWith("acct_alice", {
      doubanId: "999",
      tmdbId: 1396,
      mediaType: "tv",
      seasonNumber: 2,
    });

    // 重置单条记录
    mocks.resetDoubanSyncItemForAccount.mockResolvedValueOnce(true);
    const resetOk = await resetDoubanSyncItemAction("999");
    expect(resetOk.success).toBe(true);
    expect(resetOk.removed).toBe(true);
    expect(mocks.resetDoubanSyncItemForAccount).toHaveBeenCalledWith("acct_alice", "999");
  });

  it("fails when QR DataURL and fallback qrImageUrl are both empty", async () => {
    mocks.toDataURL.mockRejectedValueOnce(new Error("canvas error"));
    mocks.beginDoubanQrLoginForAccount.mockResolvedValueOnce({
      token: "qr_tok_empty",
      qrUrl: "https://accounts.douban.com/qr/empty",
      qrcodeUrl: "https://accounts.douban.com/qr/empty",
      qrImageUrl: "",
      expiresAt: "2026-12-02T12:10:00.000Z",
    });

    const res = await beginDoubanQrLoginAction();
    expect(res).toEqual({
      success: false,
      message: "生成豆瓣登录二维码失败，请稍后重试或改用手动粘贴 Cookie。",
    });
  });

  it("rejects non-positive or non-integer query limits and invalid config/authMode inputs", async () => {
    for (const badLimit of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, 0, -5]) {
      const stateRes = await getDoubanWishStateAction({ limit: badLimit });
      expect(stateRes).toEqual({
        success: false,
        message: "同步记录查询条数必须为正整数。",
      });

      const listRes = await listDoubanSyncItemsAction({ limit: badLimit });
      expect(listRes).toEqual({
        success: false,
        message: "同步记录查询条数必须为正整数。",
      });
    }
    expect(mocks.listDoubanSyncItemsForAccount).not.toHaveBeenCalled();

    const clamped = await listDoubanSyncItemsAction({ status: "unmatched", limit: 999 });
    expect(clamped.success).toBe(true);
    expect(mocks.listDoubanSyncItemsForAccount).toHaveBeenCalledWith("acct_alice", {
      status: "unmatched",
      limit: 500,
    });

    const nullConfigRes = await saveDoubanWishConfigAction(
      null as unknown as DoubanWishConfigPatch,
    );
    expect(nullConfigRes).toEqual({
      success: false,
      message: "配置参数格式无效。",
    });
    expect(mocks.saveDoubanWishConfigForAccount).not.toHaveBeenCalled();

    const badAuthModeRes = await testDoubanConnectionAction({
      authMode: "invalid" as unknown as DoubanAuthMode,
    });
    expect(badAuthModeRes).toEqual({
      success: false,
      message: "接入模式无效。",
    });
    expect(mocks.testDoubanConnectionForAccount).not.toHaveBeenCalled();
  });
});
