import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  getActiveWork: vi.fn(),
  enqueueForScan: vi.fn(),
  watch: vi.fn(async () => undefined),
}));

vi.mock("../../../../lib/library-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../lib/library-api")>();
  return { ...actual, libraryAccount: vi.fn(async () => "account-a") };
});

vi.mock("../../../../lib/library-runtime", () => ({
  getLibraryServices: vi.fn(async () => ({
    pool: {},
    scanner: { start: mocks.start },
  })),
  getLibraryReadServices: vi.fn(async () => ({
    scanStore: { listTasks: vi.fn(async () => []) },
  })),
}));

vi.mock("../../../../lib/library-organization-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../lib/library-organization-runtime")>();
  return {
    ...actual,
    getStorageActiveOrganizationWork: mocks.getActiveWork,
  };
});

vi.mock("../../../../lib/library-identification-runtime", () => ({
  getLibraryIdentificationService: vi.fn(async () => ({ enqueueForScan: mocks.enqueueForScan })),
  watchLibraryScanForIdentification: mocks.watch,
}));

import { POST } from "./route";

describe("library scans POST single-flight guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.start.mockResolvedValue({
      taskId: "scan-new",
      scope: { accountId: "account-a", connectedStorageId: "storage-a" },
      configId: "cfg-1",
      status: "queued",
      directoriesDone: 0,
      filesDiscovered: 0,
      directoriesDiscovered: 1,
      failures: [],
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
    });
  });

  function makePost() {
    return POST(new NextRequest("https://app.example/api/library/scans", {
      method: "POST",
      headers: { origin: "https://app.example", host: "app.example", "x-forwarded-proto": "https", "content-type": "application/json" },
      body: JSON.stringify({ storageId: "storage-a", configId: "cfg-1" }),
    }));
  }

  it("rejects creating a new scan task with 409 when active work already exists", async () => {
    mocks.getActiveWork.mockResolvedValueOnce({
      hasActiveWork: true,
      stage: "organizing",
      latestScanTask: null,
      activePlanCount: 1,
      activeIdentificationCount: 0,
      activeAutoTaskCount: 0,
      pendingConfirmCount: 0,
    });
    const res = await makePost();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "当前网盘已有正在执行的整理任务，请等待结束或先停止当前任务后再新建。" });
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("starts and queues a new scan task when storage is idle", async () => {
    mocks.getActiveWork.mockResolvedValueOnce({
      hasActiveWork: false,
      stage: "idle",
      latestScanTask: null,
      activePlanCount: 0,
      activeIdentificationCount: 0,
      activeAutoTaskCount: 0,
      pendingConfirmCount: 0,
    });
    const res = await makePost();
    expect(res.status).toBe(202);
    expect(mocks.start).toHaveBeenCalledWith({ accountId: "account-a", connectedStorageId: "storage-a" }, "cfg-1");
    expect(mocks.enqueueForScan).toHaveBeenCalledWith({ accountId: "account-a", connectedStorageId: "storage-a" }, "scan-new");
  });
});
