import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { OrganizationAuthorizationError, type OrganizationPlan } from "@media-track/workflow/library";

const mocks = vi.hoisted(() => ({
  defaultPool: {} as Pool,
}));

vi.mock("./library-runtime", () => ({
  getLibraryPool: () => mocks.defaultPool,
  getLibraryReadServices: vi.fn(),
}));

import { OrganizationRuntimeService } from "./library-organization-runtime";

function makePlan(taskId: string, operationKey: string, status: OrganizationPlan["status"] = "completed"): OrganizationPlan {
  return {
    scope: { accountId: "acct", connectedStorageId: "drive" },
    taskId,
    operationKey,
    sourceRootIds: ["src"],
    targetRootIds: ["target"],
    targetRootByMediaType: { movie: "target" },
    skippedFiles: [],
    operations: [],
    status,
    executeRequested: status !== "completed",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

describe("OrganizationRuntimeService stale plan isolation", () => {
  it("abandons stale plans on OrganizationAuthorizationError during drainRequested and continues to next valid plan", async () => {
    const scope = { accountId: "acct", connectedStorageId: "drive" };
    const stalePlan = makePlan("task-stale", "org-stale", "planned");
    const validPlan = makePlan("task-valid", "org-valid", "planned");

    const abandonStalePlan = vi.fn(async () => true);
    const authorizeExecution = vi.fn(async (plan: OrganizationPlan) => {
      if (plan.taskId === "task-stale") {
        throw new OrganizationAuthorizationError("整理操作 org_0f2972d8 的身份/目录与F02导入绑定不一致");
      }
    });
    const listRequested = vi.fn(async () => [
      { taskId: "task-stale", operationKey: "org-stale" },
      { taskId: "task-valid", operationKey: "org-valid" },
    ]);
    const listVerifiedLocationPlanKeys = vi.fn(async () => []);
    const getPlan = vi.fn(async (_scope: unknown, taskId: string) =>
      taskId === "task-stale" ? stalePlan : { ...validPlan, status: "completed" as const, executeRequested: false },
    );

    const service = new OrganizationRuntimeService(
      scope,
      { storageFactory: async () => ({ list: async () => [], read: async () => null, createDir: async () => "d", rename: async () => {}, move: async () => {} }) },
      {} as Pool,
    );

    Object.assign(service.store, {
      listVerifiedLocationPlanKeys,
      listRequested,
      get: getPlan,
      authorizeExecution,
      abandonStalePlan,
      getTaskOrganizeConcurrency: vi.fn(async () => 1),
      getTaskTemplateFingerprint: vi.fn(async () => "fp"),
      listVerifiedLocationsToSync: vi.fn(async () => []),
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const processed = await service.drainRequested(2);
      expect(processed).toBe(1);
      expect(abandonStalePlan).toHaveBeenCalledTimes(1);
      expect(abandonStalePlan).toHaveBeenCalledWith(
        scope,
        "task-stale",
        "org-stale",
        "整理操作 org_0f2972d8 的身份/目录与F02导入绑定不一致",
        expect.any(String),
      );
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("rethrows transient non-authorization errors without abandoning healthy plans", async () => {
    const scope = { accountId: "acct", connectedStorageId: "drive" };
    const plan = makePlan("task-db", "org-db", "planned");
    const abandonStalePlan = vi.fn(async () => true);

    const service = new OrganizationRuntimeService(
      scope,
      { storageFactory: async () => ({ list: async () => [], read: async () => null, createDir: async () => "d", rename: async () => {}, move: async () => {} }) },
      {} as Pool,
    );

    Object.assign(service.store, {
      listVerifiedLocationPlanKeys: vi.fn(async () => []),
      listRequested: vi.fn(async () => [{ taskId: "task-db", operationKey: "org-db" }]),
      get: vi.fn(async () => plan),
      authorizeExecution: vi.fn(async () => {
        throw new Error("connection terminated unexpectedly");
      }),
      abandonStalePlan,
    });

    await expect(service.drainRequested(1)).rejects.toThrow("connection terminated unexpectedly");
    expect(abandonStalePlan).not.toHaveBeenCalled();
  });

  it("skips stale verified location recovery keys on OrganizationAuthorizationError and continues", async () => {
    const scope = { accountId: "acct", connectedStorageId: "drive" };
    const stalePlan = makePlan("task-old", "org-old", "completed");
    const validPlan = makePlan("task-new", "org-new", "completed");

    const service = new OrganizationRuntimeService(
      scope,
      { storageFactory: async () => ({ list: async () => [], read: async () => null, createDir: async () => "d", rename: async () => {}, move: async () => {} }) },
      {} as Pool,
    );

    const authorizeExecution = vi.fn(async (plan: OrganizationPlan) => {
      if (plan.taskId === "task-old") {
        throw new OrganizationAuthorizationError("整理必须引用该账号和网盘下已完成或部分完成的扫描任务");
      }
    });

    Object.assign(service.store, {
      listVerifiedLocationPlanKeys: vi.fn(async () => [
        { taskId: "task-old", operationKey: "org-old" },
        { taskId: "task-new", operationKey: "org-new" },
      ]),
      get: vi.fn(async (_scope: unknown, taskId: string) =>
        taskId === "task-old" ? stalePlan : validPlan,
      ),
      authorizeExecution,
      listVerifiedLocationsToSync: vi.fn(async () => []),
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(service.recoverVerifiedBindings(2)).resolves.toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
