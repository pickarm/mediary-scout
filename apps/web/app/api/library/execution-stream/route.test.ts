import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  emitLibraryTaskLog,
  resetLibraryTaskLogHubForTest,
  updateLibraryLiveActivity,
} from "@media-track/workflow/library";
import { LibraryApiError } from "../../../../lib/library-api";
import { createIdleExecutionSnapshot } from "../../../../lib/library-execution-status";

const mocks = vi.hoisted(() => ({
  libraryAccount: vi.fn(),
  getLibraryReadServices: vi.fn(),
  getLibraryExecutionSnapshot: vi.fn(),
  isDemoMode: vi.fn(),
}));

vi.mock("../../../../lib/library-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../lib/library-api")>();
  return {
    ...actual,
    libraryAccount: mocks.libraryAccount,
  };
});

vi.mock("../../../../lib/library-runtime", () => ({
  getLibraryReadServices: mocks.getLibraryReadServices,
}));

vi.mock("../../../../lib/library-execution-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../lib/library-execution-status")>();
  return {
    ...actual,
    getLibraryExecutionSnapshot: mocks.getLibraryExecutionSnapshot,
  };
});

vi.mock("../../../../lib/demo-mode", () => ({
  isDemoMode: mocks.isDemoMode,
}));

import { GET } from "./route";

describe("/api/library/execution-stream", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetLibraryTaskLogHubForTest();
    mocks.isDemoMode.mockReturnValue(false);
    mocks.libraryAccount.mockResolvedValue("acct_1");
    mocks.getLibraryReadServices.mockResolvedValue({ pool: {} });
    mocks.getLibraryExecutionSnapshot.mockResolvedValue(createIdleExecutionSnapshot("drive_1", "2026-12-19T12:00:00.000Z"));
  });

  afterEach(() => {
    resetLibraryTaskLogHubForTest();
  });

  it("rejects unauthorized or unowned storage requests", async () => {
    mocks.getLibraryReadServices.mockRejectedValueOnce(new LibraryApiError(404, "找不到该账号的网盘连接。"));
    const req = new NextRequest("http://localhost/api/library/execution-stream?storageId=other_drive");
    const res = await GET(req);
    expect(res.status).toBe(404);

    mocks.libraryAccount.mockRejectedValueOnce(new LibraryApiError(401, "未登录"));
    const unauth = new NextRequest("http://localhost/api/library/execution-stream?storageId=drive_1");
    const unauthRes = await GET(unauth);
    expect(unauthRes.status).toBe(401);
  });

  it("returns snapshot JSON when mode=snapshot", async () => {
    const req = new NextRequest("http://localhost/api/library/execution-stream?storageId=drive_1&mode=snapshot&sinceSeq=5");
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.storageId).toBe("drive_1");
    expect(mocks.getLibraryExecutionSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      { accountId: "acct_1", connectedStorageId: "drive_1" },
      { sinceSeq: 5, includeColdLogs: false },
    );
  });

  it("streams initial snapshot, live log events, throttled activity updates, and cleans up on abort", async () => {
    const abortController = new AbortController();
    const req = new NextRequest("http://localhost/api/library/execution-stream?storageId=drive_1", {
      signal: abortController.signal,
    });
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const first = await reader.read();
    buffer += decoder.decode(first.value, { stream: true });
    expect(buffer).toContain("event: snapshot");
    expect(buffer).toContain("\"storageId\":\"drive_1\"");

    emitLibraryTaskLog({
      accountId: "acct_1",
      connectedStorageId: "drive_1",
      stage: "identify",
      level: "success",
      fileName: "Sample.S01E01.mkv",
      message: "识别成功：Sample.S01E01.mkv",
      progress: { done: 1, total: 2 },
    });

    const second = await reader.read();
    const logChunk = decoder.decode(second.value, { stream: true });
    expect(logChunk).toContain("event: log");
    expect(logChunk).toContain("Sample.S01E01.mkv");

    updateLibraryLiveActivity(
      { accountId: "acct_1", connectedStorageId: "drive_1" },
      { stage: "organize", activeFile: "Move.mkv", actionText: "正在整理：Move.mkv", done: 1, total: 3 },
    );

    const third = await reader.read();
    const actChunk = decoder.decode(third.value, { stream: true });
    expect(actChunk).toContain("event: activity");
    expect(actChunk).toContain("Move.mkv");

    abortController.abort();
    await reader.cancel().catch(() => undefined);
  });
});
