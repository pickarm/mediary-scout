import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { redactSensitiveString } from "./system-log-redact";
import {
  flushSystemLogWrites,
  getSystemErrorMeta,
  getSystemLogStats,
  listSystemLogFiles,
  querySystemLogs,
  readSystemLogFileForDownload,
  recordSystemLog,
  resetSystemLogStoreForTest,
} from "./system-log-store";
import { shouldRefreshNotificationsFeed } from "../components/notifications-live-refresher";

describe("system-log-store", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mediary-syslogs-"));
    resetSystemLogStoreForTest({ logDir: tmpDir, retentionDays: 7, maxFileBytes: 1024 * 1024 });
  });

  afterEach(async () => {
    await flushSystemLogWrites();
    resetSystemLogStoreForTest({ logDir: null });
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("persists operations and errors separately with redaction and supports querying", async () => {
    const ts = "2026-12-19T12:00:00.000Z";
    recordSystemLog({
      level: "info",
      category: "settings",
      source: "proxy",
      action: "保存系统设置",
      message: "保存 API Key=abc",
      timestamp: ts,
      context: { apiKey: "secret-api-key", normal: "ok" },
    });
    recordSystemLog({
      level: "error",
      category: "drive",
      source: "server",
      action: "光鸭连接异常",
      message: "Bearer verysecrettoken123 请求失败",
      timestamp: "2026-12-19T12:01:00.000Z",
      statusCode: 403,
    });
    await flushSystemLogWrites();

    const files = await listSystemLogFiles();
    expect(files.map((file) => file.fileName)).toEqual([
      "errors-2026-12-19.jsonl",
      "operations-2026-12-19.jsonl",
    ]);

    const errorRaw = await readSystemLogFileForDownload("errors-2026-12-19.jsonl");
    expect(errorRaw?.content).toContain("Bearer [已脱敏]");
    expect(errorRaw?.content).not.toContain("verysecrettoken123");

    const opRaw = await readSystemLogFileForDownload("operations-2026-12-19.jsonl");
    expect(opRaw?.content).not.toContain("secret-api-key");
    expect(opRaw?.content).toContain("保存系统设置");
    expect(opRaw?.content).toContain("光鸭连接异常");

    const errorsOnly = await querySystemLogs({ scope: "errors", date: "2026-12-19" });
    expect(errorsOnly).toHaveLength(1);
    expect(errorsOnly[0]?.action).toBe("光鸭连接异常");

    const all = await querySystemLogs({ scope: "all", date: "2026-12-19" });
    expect(all).toHaveLength(2);
    expect(all[0]?.action).toBe("光鸭连接异常");

    const stats = await getSystemLogStats();
    expect(stats.diskEnabled).toBe(true);
    expect(stats.fileCount).toBe(2);
    expect(stats.lastWriteError).toBeNull();
  });

  it("rotates oversized files, cleans expired logs, and blocks path traversal", async () => {
    resetSystemLogStoreForTest({ logDir: tmpDir, retentionDays: 3, maxFileBytes: 220 });
    await fs.writeFile(path.join(tmpDir, "operations-2020-01-01.jsonl"), "{}\n", "utf8");
    await fs.writeFile(path.join(tmpDir, "errors-2020-01-01.jsonl"), "{}\n", "utf8");

    recordSystemLog({
      level: "error",
      category: "system",
      source: "server",
      action: "触发轮转一",
      message: "x".repeat(260),
    });
    recordSystemLog({
      level: "error",
      category: "system",
      source: "server",
      action: "触发轮转二",
      message: "y".repeat(260),
    });
    await flushSystemLogWrites();

    const files = await listSystemLogFiles();
    const names = files.map((file) => file.fileName);
    expect(names.some((name) => name.includes("2020-01-01"))).toBe(false);
    expect(names.some((name) => name.endsWith(".prev.jsonl"))).toBe(true);

    await expect(readSystemLogFileForDownload("../package.json")).rejects.toThrow("非法日志文件名");
    await expect(readSystemLogFileForDownload("operations-2026-12-19.jsonl/../../etc/passwd")).rejects.toThrow(
      "非法日志文件名",
    );
  });

  it("enforces total disk size budget by pruning oldest operation logs before error logs", async () => {
    resetSystemLogStoreForTest({
      logDir: tmpDir,
      retentionDays: 30,
      maxFileBytes: 400,
      maxTotalBytes: 900,
    });
    const todayKey = "2026-12-19";
    await fs.writeFile(path.join(tmpDir, "operations-2026-12-10.jsonl"), "a".repeat(380) + "\n", "utf8");
    await fs.writeFile(path.join(tmpDir, "operations-2026-12-11.jsonl"), "b".repeat(380) + "\n", "utf8");
    await fs.writeFile(path.join(tmpDir, "errors-2026-12-10.jsonl"), "e".repeat(260) + "\n", "utf8");

    recordSystemLog({
      level: "error",
      category: "system",
      source: "server",
      action: "最新关键报错",
      message: "budget-check-error",
      timestamp: `${todayKey}T12:00:00.000Z`,
    });
    await flushSystemLogWrites();

    const files = await listSystemLogFiles();
    const names = files.map((file) => file.fileName);
    const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
    expect(totalBytes).toBeLessThanOrEqual(900);
    expect(names).not.toContain("operations-2026-12-10.jsonl");
    expect(names).toContain(`errors-${todayKey}.jsonl`);
  });

  it("returns zero metadata gracefully when error logs do not exist or dir is missing", async () => {
    const missingDir = path.join(tmpDir, "not-created-yet");
    resetSystemLogStoreForTest({ logDir: missingDir });
    const meta = await getSystemErrorMeta("2026-12-19T10:00:00.000Z");
    expect(meta).toEqual({
      unreadCount: 0,
      latestAt: null,
      latestSummary: null,
      totalRecentErrors: 0,
    });
  });

  it("counts unread error/warn entries newer than sinceIso and deduplicates memory with disk", async () => {
    recordSystemLog({
      level: "info",
      category: "settings",
      source: "server",
      action: "普通操作",
      message: "不应计入错误提醒",
      timestamp: "2026-12-19T12:10:00.000Z",
    });
    recordSystemLog({
      level: "error",
      category: "drive",
      source: "server",
      action: "历史报错",
      message: "发生于水位之前",
      timestamp: "2026-12-19T11:50:00.000Z",
    });
    recordSystemLog({
      level: "warn",
      category: "library",
      source: "worker",
      action: "扫描超时",
      message: "已自动重试",
      timestamp: "2026-12-19T12:00:01.000Z",
    });
    recordSystemLog({
      level: "error",
      category: "acquire",
      source: "worker",
      action: "转存失败",
      message: "上游接口返回 HTTP 502",
      timestamp: "2026-12-19T12:05:00.000Z",
    });
    await flushSystemLogWrites();

    const metaWithSince = await getSystemErrorMeta("2026-12-19T12:00:00.000Z");
    expect(metaWithSince.totalRecentErrors).toBe(3);
    expect(metaWithSince.unreadCount).toBe(2);
    expect(metaWithSince.latestAt).toBe("2026-12-19T12:05:00.000Z");
    expect(metaWithSince.latestSummary).toBe("转存失败：上游接口返回 HTTP 502");

    const metaAfterSeen = await getSystemErrorMeta("2026-12-19T12:05:00.000Z");
    expect(metaAfterSeen.unreadCount).toBe(0);
    expect(metaAfterSeen.totalRecentErrors).toBe(3);

    const metaInvalidSince = await getSystemErrorMeta("not-a-timestamp");
    expect(metaInvalidSince.unreadCount).toBe(3);
  });

  it("filters legacy warn-level unauthenticated redirect noise from error queries and unread meta", async () => {
    const filePath = path.join(tmpDir, "errors-2026-12-20.jsonl");
    const legacyNoise = {
      id: "legacy-auth-307",
      timestamp: "2026-12-20T01:00:00.000Z",
      dateKey: "2026-12-20",
      level: "warn",
      category: "auth",
      source: "proxy",
      action: "拦截未登录访问",
      message: "未授权访问 /，已跳转登录页。",
      method: "GET",
      path: "/",
      statusCode: 307,
    };
    const realError = {
      id: "real-err-1",
      timestamp: "2026-12-20T01:05:00.000Z",
      dateKey: "2026-12-20",
      level: "error",
      category: "drive",
      source: "server",
      action: "光鸭读取异常",
      message: "HTTP 502",
    };
    await fs.writeFile(filePath, `${JSON.stringify(legacyNoise)}\n${JSON.stringify(realError)}\n`, "utf8");

    const errorLogs = await querySystemLogs({ scope: "errors", date: "2026-12-20" });
    expect(errorLogs.map((entry) => entry.id)).toEqual(["real-err-1"]);

    const meta = await getSystemErrorMeta("2026-12-20T00:00:00.000Z");
    expect(meta.unreadCount).toBe(1);
    expect(meta.totalRecentErrors).toBe(1);
    expect(meta.latestAt).toBe("2026-12-20T01:05:00.000Z");
  });

  it("reads only the bounded tail of oversized error log files", async () => {
    const filePath = path.join(tmpDir, "errors-2026-12-19.jsonl");
    const lines: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      lines.push(
        JSON.stringify({
          id: `old-${i}`,
          timestamp: `2026-12-19T01:${String(i).padStart(2, "0")}:00.000Z`,
          dateKey: "2026-12-19",
          level: "error",
          category: "system",
          source: "server",
          action: "历史旧报错",
          message: "p".repeat(120),
        }),
      );
    }
    lines.push(
      JSON.stringify({
        id: "tail-latest",
        timestamp: "2026-12-19T23:59:59.000Z",
        dateKey: "2026-12-19",
        level: "error",
        category: "system",
        source: "server",
        action: "尾部最新报错",
        message: "tail-hit",
      }),
    );
    await fs.writeFile(filePath, `${lines.join("\n")}\n`, "utf8");

    const meta = await getSystemErrorMeta("2026-12-19T12:00:00.000Z", { maxTailBytes: 1024 });
    expect(meta.unreadCount).toBe(1);
    expect(meta.latestAt).toBe("2026-12-19T23:59:59.000Z");
    expect(meta.latestSummary).toBe("尾部最新报错：tail-hit");
    expect(meta.totalRecentErrors).toBeLessThan(10);
  });

  it("redacts context/reply/bot/access/refresh tokens and app/client secrets across =, :, ：, and JSON", () => {
    const raw =
      'context_token=ctx123 contextToken="ctx456" replyToken=rep123 reply_token: rep456 ' +
      'bot_token：bot789 app_secret=asec1 client_secret: csec2 access_token=atok1 refresh_token=rtok2 ' +
      '{"context_token":"jsonCtx","bot_token": "jsonBot","ok":1} ok=1';
    const cleaned = redactSensitiveString(raw);
    for (const secret of [
      "ctx123",
      "ctx456",
      "rep123",
      "rep456",
      "bot789",
      "asec1",
      "csec2",
      "atok1",
      "rtok2",
      "jsonCtx",
      "jsonBot",
    ]) {
      expect(cleaned).not.toContain(secret);
    }
    expect(cleaned).toContain('{"context_token":"[已脱敏]","bot_token": "[已脱敏]","ok":1}');
    expect(cleaned).toContain("ok=1");
  });

  it("handles missing/non-string action, invalid level, and truncates Emoji by code points without lone surrogates", async () => {
    const filePath = path.join(tmpDir, "errors-2026-12-19.jsonl");
    const longEmojiMsg = "🎬".repeat(170);
    const lines = [
      JSON.stringify({
        id: "no-action-1",
        timestamp: "2026-12-19T10:00:00.000Z",
        dateKey: "2026-12-19",
        level: "error",
        category: "system",
        source: "server",
        message: "缺少 action 的历史报错",
      }),
      JSON.stringify({
        id: "bad-level-1",
        timestamp: "2026-12-19T10:05:00.000Z",
        dateKey: "2026-12-19",
        level: "fatal",
        category: "system",
        source: "server",
        action: "非法级别",
        message: "应被跳过",
      }),
      JSON.stringify({
        id: "emoji-1",
        timestamp: "2026-12-19T10:10:00.000Z",
        dateKey: "2026-12-19",
        level: "warn",
        category: "messaging",
        source: "worker",
        action: 12345,
        message: longEmojiMsg,
      }),
    ];
    await fs.writeFile(filePath, `${lines.join("\n")}\n`, "utf8");

    const meta = await getSystemErrorMeta("2026-12-19T09:00:00.000Z");
    expect(meta.totalRecentErrors).toBe(2);
    expect(meta.unreadCount).toBe(2);
    expect(meta.latestSummary).toBeDefined();
    expect(meta.latestSummary?.endsWith("…")).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(meta.latestSummary ?? "")).toBe(
      false,
    );
  });

  it("preserves exact line-boundary tail rows and oversized single JSON lines", async () => {
    const boundaryPath = path.join(tmpDir, "errors-2026-12-18.jsonl");
    const first = `${JSON.stringify({
      id: "b1",
      timestamp: "2026-12-18T01:00:00.000Z",
      dateKey: "2026-12-18",
      level: "error",
      category: "system",
      source: "server",
      action: "首行",
      message: "a".repeat(900),
    })}\n`;
    const second = `${JSON.stringify({
      id: "b2",
      timestamp: "2026-12-18T02:00:00.000Z",
      dateKey: "2026-12-18",
      level: "error",
      category: "system",
      source: "server",
      action: "边界行",
      message: "b".repeat(950),
    })}\n`;
    await fs.writeFile(boundaryPath, `${first}${second}`, "utf8");
    const exactSecondBytes = Buffer.byteLength(second, "utf8");
    const boundaryMeta = await getSystemErrorMeta("2026-12-18T00:00:00.000Z", {
      maxTailBytes: exactSecondBytes,
    });
    expect(boundaryMeta.totalRecentErrors).toBe(1);
    expect(boundaryMeta.latestSummary).toContain("边界行");

    const giantPath = path.join(tmpDir, "errors-2026-12-19.jsonl");
    const giantLine = `${JSON.stringify({
      id: "giant-1",
      timestamp: "2026-12-19T12:00:00.000Z",
      dateKey: "2026-12-19",
      level: "error",
      category: "system",
      source: "server",
      action: "超长尾行",
      message: "g".repeat(2200),
    })}\n`;
    await fs.writeFile(giantPath, `${first}${giantLine}`, "utf8");
    const giantMeta = await getSystemErrorMeta("2026-12-19T00:00:00.000Z", {
      maxTailBytes: 1024,
    });
    expect(giantMeta.latestSummary).toContain("超长尾行");
    expect(giantMeta.totalRecentErrors).toBeGreaterThanOrEqual(1);
  });

  it("matches method, statusCode, and Chinese category labels in querySystemLogs", async () => {
    recordSystemLog({
      level: "error",
      category: "messaging",
      source: "worker",
      action: "推送失败",
      message: "上游超时",
      method: "POST",
      statusCode: 502,
      path: "/ilink/bot/sendmessage",
      timestamp: "2026-12-19T15:00:00.000Z",
    });
    await flushSystemLogWrites();

    expect(await querySystemLogs({ scope: "errors", q: "502" })).toHaveLength(1);
    expect(await querySystemLogs({ scope: "errors", q: "post" })).toHaveLength(1);
    expect(await querySystemLogs({ scope: "errors", q: "消息机器人" })).toHaveLength(1);
    expect(await querySystemLogs({ scope: "errors", q: "不存在的词" })).toHaveLength(0);
  });

  it("clamps future timestamps and enforces monotonic updates on POST /api/system/logs/meta", async () => {
    const storeMap = new Map<string, string>();
    vi.resetModules();
    vi.doMock("next/server", async () => {
      const actual = await vi.importActual<typeof import("next/server")>("next/server");
      return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
    });
    vi.doMock("../lib/demo-mode", () => ({ isDemoMode: () => false }));
    vi.doMock("../lib/settings-attention-server", () => ({ resolveCurrentIsOwner: async () => true }));
    vi.doMock("../lib/workflow-runtime", async () => {
      const actual = await vi.importActual<typeof import("./workflow-runtime")>("./workflow-runtime");
      return {
        getCurrentAccountId: async () => "acct_owner",
        getWorkflowRepository: () => ({
          getAccountSetting: async (a: string, k: string) => storeMap.get(`${a}:${k}`) ?? null,
          setAccountSetting: async (a: string, k: string, v: string) => {
            storeMap.set(`${a}:${k}`, v);
          },
        }),
        hasLoginPassword: async () => true,
        isMultiUserEnabled: () => true,
        requireAuthenticatedAccountId: async () => "acct_owner",
        UnauthenticatedAccountError: actual.UnauthenticatedAccountError,
      };
    });

    try {
      const { GET, POST } = await import("../app/api/system/logs/meta/route");
      const futureIso = "2099-01-01T00:00:00.000Z";
      recordSystemLog({
        level: "error",
        category: "system",
        source: "server",
        action: "未来时钟报错",
        message: "future-ts",
        timestamp: futureIso,
      });
      storeMap.set("acct_owner:system_errors_last_seen", futureIso);

      const postRes = await POST();
      expect(postRes.status).toBe(200);
      const postBody = (await postRes.json()) as { lastSeenAt: string; unreadCount: number };
      expect(Date.parse(postBody.lastSeenAt)).toBeLessThanOrEqual(Date.now() + 65_000);
      expect(storeMap.get("acct_owner:system_errors_last_seen")).toBe(postBody.lastSeenAt);

      // 先等待未来时钟报错落盘完成，再清空 store 后测试合法水位并发不回退
      await flushSystemLogWrites();
      resetSystemLogStoreForTest({ logDir: null });
      const futureValid = new Date(Date.now() + 30_000).toISOString();
      storeMap.set("acct_owner:system_errors_last_seen", futureValid);
      const [r1, r2] = await Promise.all([POST(), POST()]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(storeMap.get("acct_owner:system_errors_last_seen")).toBe(futureValid);

      // GET 遇到未来中毒水位时也会夹紧查询上限，避免真实新报错永久漏报
      storeMap.set("acct_owner:system_errors_last_seen", futureIso);
      const getRes = await GET();
      expect(getRes.status).toBe(200);
      const getBody = (await getRes.json()) as { lastSeenAt: string | null };
      expect(Date.parse(getBody.lastSeenAt ?? "")).toBeLessThanOrEqual(Date.now() + 65_000);
    } finally {
      vi.doUnmock("next/server");
      vi.doUnmock("../lib/demo-mode");
      vi.doUnmock("../lib/settings-attention-server");
      vi.doUnmock("../lib/workflow-runtime");
      vi.resetModules();
    }
  });
});

describe("shouldRefreshNotificationsFeed", () => {
  it("detects newer timestamps, count changes, and avoids loops when meta is capped at 50", () => {
    expect(
      shouldRefreshNotificationsFeed(
        { latestCreatedAt: "2026-12-19T10:00:00.000Z", count: 3 },
        { createdAts: ["2026-12-19T10:05:00.000Z", "2026-12-19T10:00:00.000Z"] },
      ),
    ).toBe(true);

    expect(
      shouldRefreshNotificationsFeed(
        { latestCreatedAt: "2026-12-19T10:00:00.000Z", count: 2 },
        { createdAts: ["2026-12-19T10:00:00.000Z", "2026-12-19T09:00:00.000Z"] },
      ),
    ).toBe(false);

    expect(
      shouldRefreshNotificationsFeed(
        { latestCreatedAt: "2026-12-19T10:00:00.000Z", count: 2 },
        { createdAts: ["2026-12-19T10:00:00.000Z"], storageId: "drive-2" },
        undefined,
      ),
    ).toBe(false);

    expect(
      shouldRefreshNotificationsFeed(
        { latestCreatedAt: "2026-12-19T10:00:00.000Z", count: 3 },
        { createdAts: ["2026-12-19T10:00:00.000Z", "2026-12-19T09:00:00.000Z"] },
      ),
    ).toBe(true);

    const fiftySameLatest = Array.from({ length: 50 }, (_, idx) =>
      `2026-12-19T10:${String(idx % 60).padStart(2, "0")}:00.000Z`,
    );
    expect(
      shouldRefreshNotificationsFeed(
        { latestCreatedAt: "2026-12-19T10:49:00.000Z", count: 65 },
        { createdAts: fiftySameLatest },
      ),
    ).toBe(false);

    expect(
      shouldRefreshNotificationsFeed(
        { latestCreatedAt: "2026-12-19T10:48:00.000Z", count: 65 },
        { createdAts: fiftySameLatest },
      ),
    ).toBe(true);

    // 使用 feedDigest / totalCount 精确捕捉 >=50 条时删非最新条、同毫秒新增且稳态无死循环
    expect(
      shouldRefreshNotificationsFeed(
        { latestCreatedAt: "2026-12-19T10:49:00.000Z", count: 60, feedDigest: "60:aaaabbbb" },
        { createdAts: fiftySameLatest, totalCount: 60, feedDigest: "60:aaaabbbb" },
      ),
    ).toBe(false);

    expect(
      shouldRefreshNotificationsFeed(
        { latestCreatedAt: "2026-12-19T10:49:00.000Z", count: 60, feedDigest: "60:aaaabbbb" },
        { createdAts: fiftySameLatest, totalCount: 59, feedDigest: "59:ccccdddd" },
      ),
    ).toBe(true);

    expect(
      shouldRefreshNotificationsFeed(
        { latestCreatedAt: "2026-12-19T10:49:00.000Z", count: 100, feedDigest: "100:11111111" },
        { createdAts: fiftySameLatest, totalCount: 100, feedDigest: "100:22222222" },
      ),
    ).toBe(true);
  });

  it("returns totalCount, headIds, and feedDigest on GET /api/notifications/meta", async () => {
    vi.resetModules();
    const listNotifications = vi.fn(async () => [
      { id: "n2", createdAt: "2026-12-19T10:00:00.000Z" },
      { id: "n1", createdAt: "2026-12-19T10:00:00.000Z" },
    ]);
    vi.doMock("next/server", async () => {
      const actual = await vi.importActual<typeof import("next/server")>("next/server");
      return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
    });
    vi.doMock("./workflow-runtime", () => ({
      ensureDemoSeeded: vi.fn(async () => undefined),
      notificationWindowSince: () => "2026-12-12T00:00:00.000Z",
      resolveGlobalWorkspace: async () => ({
        accountId: "acct_a",
        connectedStorageId: null,
      }),
      getWorkflowRepository: () => ({
        listNotifications,
        getAccountSetting: async () => "2026-12-19T09:00:00.000Z",
      }),
    }));

    try {
      const { GET } = await import("../app/api/notifications/meta/route");
      const res = await GET(new NextRequest("http://localhost/api/notifications/meta"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        createdAts: string[];
        lastSeen: string;
        totalCount: number;
        headIds: string[];
        feedDigest: string;
      };
      expect(listNotifications).toHaveBeenCalledWith(expect.objectContaining({ limit: 100 }));
      expect(body.createdAts).toEqual(["2026-12-19T10:00:00.000Z", "2026-12-19T10:00:00.000Z"]);
      expect(body.lastSeen).toBe("2026-12-19T09:00:00.000Z");
      expect(body.totalCount).toBe(2);
      expect(body.headIds).toEqual(["n2", "n1"]);
      expect(body.feedDigest).toMatch(/^2:[0-9a-f]{8}$/);
    } finally {
      vi.doUnmock("next/server");
      vi.doUnmock("./workflow-runtime");
      vi.resetModules();
    }
  });
});
