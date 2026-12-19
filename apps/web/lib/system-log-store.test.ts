import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  flushSystemLogWrites,
  getSystemLogStats,
  listSystemLogFiles,
  querySystemLogs,
  readSystemLogFileForDownload,
  recordSystemLog,
  resetSystemLogStoreForTest,
} from "./system-log-store";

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
});
