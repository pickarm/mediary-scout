import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  emitLibraryTaskLog,
  getLibraryLiveActivity,
  getLibraryTaskLogs,
  resetLibraryTaskLogHubForTest,
  subscribeLibraryTaskEvents,
  updateLibraryLiveActivity,
  type LibraryTaskStreamEvent,
} from "../src/library/task-execution-log.js";

describe("task execution log hub", () => {
  beforeEach(() => {
    resetLibraryTaskLogHubForTest();
  });

  it("isolates logs and activities strictly by account and storage scope", () => {
    const scopeA = { accountId: "acct_1", connectedStorageId: "cs_a" };
    const scopeB = { accountId: "acct_1", connectedStorageId: "cs_b" };
    const scopeC = { accountId: "acct_2", connectedStorageId: "cs_a" };

    emitLibraryTaskLog({ ...scopeA, stage: "scan", level: "info", message: "A 扫描开始" });
    emitLibraryTaskLog({ ...scopeB, stage: "identify", level: "success", message: "B 识别完成" });
    updateLibraryLiveActivity(scopeA, { stage: "scan", activeFile: "/Movies", actionText: "扫描电影目录", done: 1, total: 5 });

    expect(getLibraryTaskLogs(scopeA).map((e) => e.message)).toEqual(["A 扫描开始"]);
    expect(getLibraryTaskLogs(scopeB).map((e) => e.message)).toEqual(["B 识别完成"]);
    expect(getLibraryTaskLogs(scopeC)).toEqual([]);
    expect(getLibraryLiveActivity(scopeA)?.activeFile).toBe("/Movies");
    expect(getLibraryLiveActivity(scopeB)).toBeNull();
    expect(getLibraryLiveActivity(scopeC)).toBeNull();
  });

  it("caps ring buffer at 300 entries and supports incremental sinceSeq queries", () => {
    const scope = { accountId: "acct_1", connectedStorageId: "cs_ring" };
    for (let i = 1; i <= 320; i += 1) {
      emitLibraryTaskLog({ ...scope, stage: "organize", level: "info", message: `line-${i}` });
    }
    const all = getLibraryTaskLogs(scope);
    expect(all).toHaveLength(300);
    expect(all[0]?.message).toBe("line-21");
    expect(all.at(-1)?.message).toBe("line-320");

    const since = getLibraryTaskLogs(scope, { sinceSeq: 317 });
    expect(since.map((e) => e.message)).toEqual(["line-318", "line-319", "line-320"]);
  });

  it("broadcasts activity updates without adding log entries and isolates listener errors", () => {
    const scope = { accountId: "acct_1", connectedStorageId: "cs_sub" };
    const received: LibraryTaskStreamEvent[] = [];
    const badListener = vi.fn(() => {
      throw new Error("boom");
    });
    const unsubBad = subscribeLibraryTaskEvents(scope, badListener);
    const unsubGood = subscribeLibraryTaskEvents(scope, (event) => received.push(event));

    updateLibraryLiveActivity(scope, {
      stage: "identify",
      activeFile: "Demo.S01E01.mkv",
      actionText: "正在识别：Demo.S01E01.mkv",
      done: 3,
      total: 10,
    });
    emitLibraryTaskLog({
      ...scope,
      stage: "identify",
      level: "success",
      fileName: "Demo.S01E01.mkv",
      message: "识别成功：Demo.S01E01.mkv",
      progress: { done: 4, total: 10 },
    });

    unsubBad();
    unsubGood();

    emitLibraryTaskLog({ ...scope, stage: "identify", level: "info", message: "after-unsub" });

    expect(badListener).toHaveBeenCalledTimes(2);
    expect(received).toHaveLength(2);
    expect(received[0]?.type).toBe("activity");
    expect(received[1]?.type).toBe("log");
    expect(getLibraryTaskLogs(scope)).toHaveLength(2);
  });
});
