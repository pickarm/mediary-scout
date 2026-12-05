import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LibraryOrganizationRuntimeError } from "../../../../lib/library-organization-runtime";

const mocks = vi.hoisted(() => ({
  listOperationHistory: vi.fn(),
  getLatestHaltState: vi.fn(),
  query: vi.fn(),
  listFailedPlans: vi.fn(),
  getPlan: vi.fn(),
  authorizeExecution: vi.fn(),
  abandonStalePlan: vi.fn(),
  requestExecution: vi.fn(),
  getOrgService: vi.fn(),
  getActiveWork: vi.fn(),
  stopOrgForStorage: vi.fn(),
  wakeOrgWorker: vi.fn(),
}));

vi.mock("../../../../lib/library-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../lib/library-api")>();
  return { ...actual, libraryAccount: vi.fn(async () => "account-a") };
});

vi.mock("../../../../lib/library-read-runtime", () => ({
  getLibraryReadOrganizationService: vi.fn(async () => ({
    scope: { accountId: "account-a", connectedStorageId: "storage-a" },
    store: {
      listOperationHistory: mocks.listOperationHistory,
      getLatestHaltState: mocks.getLatestHaltState,
    },
  })),
}));

vi.mock("../../../../lib/library-organization-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../lib/library-organization-runtime")>();
  return {
    ...actual,
    getLibraryOrganizationService: mocks.getOrgService,
    getStorageActiveOrganizationWork: mocks.getActiveWork,
    stopLibraryOrganizationForStorage: mocks.stopOrgForStorage,
  };
});

vi.mock("../../../../lib/library-organization-worker", () => ({
  wakeLibraryOrganizationWorker: mocks.wakeOrgWorker,
}));

vi.mock("../../../../lib/library-runtime", () => ({
  getLibraryReadServices: vi.fn(async () => ({
    pool: { query: mocks.query },
  })),
}));

import { GET, POST } from "./route";

describe("organization history API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getLatestHaltState.mockResolvedValue(null);
    mocks.stopOrgForStorage.mockResolvedValue({
      stoppedPlans: 1,
      stoppedScanTasks: 1,
      stoppedIdentificationJobs: 0,
      stoppedAutoTasks: 0,
      stopped: true,
    });
    mocks.getPlan.mockImplementation(async (_scope, taskId: string, operationKey: string) => ({
      taskId,
      operationKey,
    }));
    mocks.authorizeExecution.mockResolvedValue(undefined);
    mocks.abandonStalePlan.mockResolvedValue(true);
    mocks.getOrgService.mockResolvedValue({
      scope: { accountId: "account-a", connectedStorageId: "storage-a" },
      store: {
        listFailedPlans: mocks.listFailedPlans,
        get: mocks.getPlan,
        authorizeExecution: mocks.authorizeExecution,
        abandonStalePlan: mocks.abandonStalePlan,
        requestExecution: mocks.requestExecution,
      },
    });
  });

  it("returns paginated history with status counts and active summary", async () => {
    mocks.listOperationHistory.mockResolvedValue({
      items: [
        {
          taskId: "scan-1",
          operationKey: "org-1",
          operationId: "op-1",
          fileId: "file-1",
          originalParentId: "src",
          originalName: "Dune.mkv",
          targetRootId: "movies",
          targetRelativePath: "沙丘2 (2024)/沙丘2 (2024).mkv",
          targetParentId: "dir-1",
          targetName: "沙丘2 (2024).mkv",
          identity: null,
          pairedFileId: "file-1",
          pairedVideoTargetPath: "沙丘2 (2024)/沙丘2 (2024).mkv",
          status: "verified",
          error: null,
          updatedAt: "2026-11-27T12:00:00.000Z",
        },
      ],
      page: 2,
      pageSize: 20,
      total: 42,
      totalPages: 3,
      counts: { all: 42, running: 1, planned: 2, verified: 38, failed: 1 },
    });
    mocks.getActiveWork.mockResolvedValueOnce({
      hasActiveWork: true,
      stage: "scanning",
      latestScanTask: {
        taskId: "scan-1",
        configId: "cfg-1",
        status: "running",
        directoriesDone: 1,
        directoriesDiscovered: 3,
        filesDiscovered: 15,
        updatedAt: "2026-11-27T12:00:00.000Z",
      },
      activePlanCount: 2,
      activeIdentificationCount: 0,
      activeAutoTaskCount: 0,
      pendingConfirmCount: 4,
    });

    const response = await GET(new NextRequest("https://app.example/api/library/organization-history?storageId=storage-a&page=2&pageSize=20&status=verified"));
    expect(response.status).toBe(200);
    expect(mocks.listOperationHistory).toHaveBeenCalledWith(
      { accountId: "account-a", connectedStorageId: "storage-a" },
      { page: 2, pageSize: 20, status: "verified" },
    );
    expect(await response.json()).toMatchObject({
      page: 2,
      total: 42,
      totalPages: 3,
      counts: { all: 42, running: 1, planned: 2, verified: 38, failed: 1 },
      activeSummary: {
        hasActiveWork: true,
        stage: "scanning",
        activePlanCount: 2,
        pendingConfirmCount: 4,
        latestScanTask: { taskId: "scan-1", status: "running", directoriesDone: 1, directoriesDiscovered: 3, filesDiscovered: 15 },
      },
    });
  });

  it("rejects invalid page, pageSize, or status values", async () => {
    for (const query of [
      "storageId=storage-a&page=0",
      "storageId=storage-a&page=abc",
      "storageId=storage-a&pageSize=200",
      "storageId=storage-a&status=unknown",
    ]) {
      const response = await GET(new NextRequest(`https://app.example/api/library/organization-history?${query}`));
      expect(response.status).toBe(400);
    }
  });

  it("retries failed organization plans on POST retry_failed and rejects frozen storages or invalid actions", async () => {
    mocks.listFailedPlans.mockResolvedValue([
      { taskId: "task-1", operationKey: "org-1" },
      { taskId: "task-1", operationKey: "org-2" },
    ]);
    mocks.requestExecution.mockResolvedValueOnce(true).mockResolvedValueOnce(true);

    const response = await POST(new NextRequest("https://app.example/api/library/organization-history", {
      method: "POST",
      headers: { origin: "https://app.example", host: "app.example", "x-forwarded-proto": "https", "content-type": "application/json" },
      body: JSON.stringify({ storageId: "storage-a", action: "retry_failed" }),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ retriedPlans: 2, skippedStalePlans: 0, accepted: true });
    expect(mocks.wakeOrgWorker).toHaveBeenCalledTimes(1);

    // 校验包含过时计划时仅重排有效失败计划，过时计划会被自动退场而非重新激活。
    const { OrganizationAuthorizationError } = await import("@media-track/workflow/library");
    mocks.listFailedPlans.mockResolvedValueOnce([
      { taskId: "task-stale", operationKey: "org-stale" },
      { taskId: "task-valid", operationKey: "org-valid" },
    ]);
    mocks.authorizeExecution
      .mockRejectedValueOnce(new OrganizationAuthorizationError("整理操作 org_x 的身份/目录与F02导入绑定不一致"))
      .mockResolvedValueOnce(undefined);
    mocks.requestExecution.mockResolvedValueOnce(true);

    const mixedRes = await POST(new NextRequest("https://app.example/api/library/organization-history", {
      method: "POST",
      headers: { origin: "https://app.example", host: "app.example", "x-forwarded-proto": "https", "content-type": "application/json" },
      body: JSON.stringify({ storageId: "storage-a", action: "retry_failed" }),
    }));
    expect(mixedRes.status).toBe(200);
    expect(await mixedRes.json()).toEqual({ retriedPlans: 1, skippedStalePlans: 1, accepted: true });
    expect(mocks.abandonStalePlan).toHaveBeenCalledWith(
      { accountId: "account-a", connectedStorageId: "storage-a" },
      "task-stale",
      "org-stale",
      "整理操作 org_x 的身份/目录与F02导入绑定不一致",
      expect.any(String),
    );
    expect(mocks.requestExecution).toHaveBeenCalledTimes(3);

    const badAction = await POST(new NextRequest("https://app.example/api/library/organization-history", {
      method: "POST",
      headers: { origin: "https://app.example", host: "app.example", "x-forwarded-proto": "https", "content-type": "application/json" },
      body: JSON.stringify({ storageId: "storage-a", action: "delete" }),
    }));
    expect(badAction.status).toBe(400);

    mocks.getOrgService.mockRejectedValueOnce(new LibraryOrganizationRuntimeError("storage_frozen", "已冻结"));
    const frozenRes = await POST(new NextRequest("https://app.example/api/library/organization-history", {
      method: "POST",
      headers: { origin: "https://app.example", host: "app.example", "x-forwarded-proto": "https", "content-type": "application/json" },
      body: JSON.stringify({ storageId: "storage-a", action: "retry_failed" }),
    }));
    expect(frozenRes.status).toBe(409);
  });

  it("includes haltNotice in GET activeSummary and handles POST stop action", async () => {
    mocks.listOperationHistory.mockResolvedValue({
      items: [],
      page: 1,
      pageSize: 20,
      total: 8,
      totalPages: 1,
      counts: { all: 8, running: 0, planned: 3, verified: 0, failed: 5 },
    });
    mocks.getActiveWork.mockResolvedValueOnce({
      hasActiveWork: false,
      stage: "idle",
      latestScanTask: null,
      activePlanCount: 0,
      activeIdentificationCount: 0,
      activeAutoTaskCount: 0,
      pendingConfirmCount: 0,
    });
    mocks.getLatestHaltState.mockResolvedValueOnce({
      taskId: "scan-1",
      operationKey: "org-1",
      consecutiveFailures: 5,
      remainingPlanned: 3,
      lastError: "权限被拒绝",
      haltedAt: "2026-11-28T01:00:00.000Z",
    });

    const getRes = await GET(new NextRequest("https://app.example/api/library/organization-history?storageId=storage-a"));
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toMatchObject({
      activeSummary: {
        hasActiveWork: false,
        haltNotice: {
          consecutiveFailures: 5,
          remainingPlanned: 3,
          lastError: "权限被拒绝",
        },
      },
    });

    const stopRes = await POST(new NextRequest("https://app.example/api/library/organization-history", {
      method: "POST",
      headers: { origin: "https://app.example", host: "app.example", "x-forwarded-proto": "https", "content-type": "application/json" },
      body: JSON.stringify({ storageId: "storage-a", action: "stop" }),
    }));
    expect(stopRes.status).toBe(200);
    expect(mocks.stopOrgForStorage).toHaveBeenCalledWith("account-a", "storage-a");
    expect(await stopRes.json()).toEqual({
      stoppedPlans: 1,
      stoppedScanTasks: 1,
      stoppedIdentificationJobs: 0,
      stoppedAutoTasks: 0,
      stopped: true,
    });
  });

  it("does not report hasActiveWork=true when activeWork.hasActiveWork is false even if counts.running > 0", async () => {
    mocks.listOperationHistory.mockResolvedValue({
      items: [],
      page: 1,
      pageSize: 20,
      total: 5,
      totalPages: 1,
      counts: { all: 5, running: 5, planned: 0, verified: 0, failed: 0 },
    });
    mocks.getActiveWork.mockResolvedValueOnce({
      hasActiveWork: false,
      stage: "idle",
      latestScanTask: null,
      activePlanCount: 0,
      activeIdentificationCount: 0,
      activeAutoTaskCount: 0,
      pendingConfirmCount: 0,
    });

    const response = await GET(new NextRequest("https://app.example/api/library/organization-history?storageId=storage-a"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      activeSummary: {
        hasActiveWork: false,
        stage: "idle",
      },
    });
  });
});
