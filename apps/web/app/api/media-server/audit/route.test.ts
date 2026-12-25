import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAuthenticatedAccountId: vi.fn(),
  resolveCurrentIsOwner: vi.fn(),
  isDemoMode: vi.fn(),
  getMediaServerAuditOverview: vi.fn(),
  saveMediaServerAuditConfig: vi.fn(),
  listAvailableMediaServerLibraries: vi.fn(),
  triggerMediaServerAuditScan: vi.fn(),
  enqueueMediaServerAuditItems: vi.fn(),
  resetMediaServerAuditSignatures: vi.fn(),
}));

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, connection: vi.fn(async () => {}) };
});
vi.mock("../../../../lib/demo-mode", () => ({
  DemoReadOnlyError: class DemoReadOnlyError extends Error {},
  assertNotDemo: () => {
    if (mocks.isDemoMode()) throw new Error("demo read only");
  },
  isDemoMode: mocks.isDemoMode,
}));
vi.mock("../../../../lib/settings-attention-server", () => ({
  resolveCurrentIsOwner: mocks.resolveCurrentIsOwner,
}));
vi.mock("../../../../lib/workflow-runtime", () => ({
  UnauthenticatedAccountError: class UnauthenticatedAccountError extends Error {},
  requireAuthenticatedAccountId: mocks.requireAuthenticatedAccountId,
}));
vi.mock("../../../../lib/media-server-audit-runtime", () => ({
  MediaServerAuditRuntimeError: class MediaServerAuditRuntimeError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
  getMediaServerAuditOverview: mocks.getMediaServerAuditOverview,
  saveMediaServerAuditConfig: mocks.saveMediaServerAuditConfig,
  listAvailableMediaServerLibraries: mocks.listAvailableMediaServerLibraries,
  triggerMediaServerAuditScan: mocks.triggerMediaServerAuditScan,
  enqueueMediaServerAuditItems: mocks.enqueueMediaServerAuditItems,
  resetMediaServerAuditSignatures: mocks.resetMediaServerAuditSignatures,
}));

import { GET, POST } from "./route";

describe("/api/media-server/audit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isDemoMode.mockReturnValue(false);
    mocks.requireAuthenticatedAccountId.mockResolvedValue("acct_owner");
    mocks.resolveCurrentIsOwner.mockResolvedValue(true);
    mocks.getMediaServerAuditOverview.mockResolvedValue({
      config: { enabled: false },
      configuredServers: ["emby"],
      libraries: [],
      snapshot: { status: "idle", missingFindings: [], upgradeFindings: [] },
      isRunning: false,
      nextEligibleAt: null,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects non-owner users with 403", async () => {
    mocks.resolveCurrentIsOwner.mockResolvedValue(false);
    const res = await GET();
    expect(res.status).toBe(403);
  });

  it("returns overview for owner and dispatches scan / enqueue actions", async () => {
    const getRes = await GET();
    expect(getRes.status).toBe(200);
    expect((await getRes.json()).ok).toBe(true);

    mocks.triggerMediaServerAuditScan.mockResolvedValue({
      started: true,
      alreadyRunning: false,
      snapshot: { status: "running" },
    });
    const scanReq = new NextRequest("http://127.0.0.1/api/media-server/audit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "scan" }),
    });
    const scanRes = await POST(scanReq);
    expect(scanRes.status).toBe(200);
    expect((await scanRes.json()).started).toBe(true);

    mocks.enqueueMediaServerAuditItems.mockResolvedValue({
      enqueued: [{ itemKey: "k1", kind: "missing", title: "测试剧", workflowRunId: "run_1" }],
      skipped: [],
      failed: [],
    });
    const enqReq = new NextRequest("http://127.0.0.1/api/media-server/audit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "enqueue", itemKeys: ["k1"] }),
    });
    const enqRes = await POST(enqReq);
    expect(enqRes.status).toBe(200);
    expect((await enqRes.json()).result.enqueued).toHaveLength(1);
  });
});
