import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isDemoMode: vi.fn(() => false),
  isMultiUserEnabled: vi.fn(() => true),
  hasLoginPassword: vi.fn<() => Promise<boolean | "unknown">>(async () => true),
  requireAuthenticatedAccountId: vi.fn(async () => "acct_owner"),
  resolveCurrentIsOwner: vi.fn(async () => true),
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});
vi.mock("../../../../lib/demo-mode", () => ({
  isDemoMode: mocks.isDemoMode,
}));
vi.mock("../../../../lib/settings-attention-server", () => ({
  resolveCurrentIsOwner: mocks.resolveCurrentIsOwner,
}));
vi.mock("../../../../lib/workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../../../../lib/workflow-runtime")>(
    "../../../../lib/workflow-runtime",
  );
  return {
    hasLoginPassword: mocks.hasLoginPassword,
    isMultiUserEnabled: mocks.isMultiUserEnabled,
    requireAuthenticatedAccountId: mocks.requireAuthenticatedAccountId,
    UnauthenticatedAccountError: actual.UnauthenticatedAccountError,
  };
});

import { flushSystemLogWrites, resetSystemLogStoreForTest } from "../../../../lib/system-log-store";
import { UnauthenticatedAccountError } from "../../../../lib/workflow-runtime";
import { GET } from "./route";
import { POST } from "./client/route";

describe("/api/system/logs and /api/system/logs/client", () => {
  let tmpDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.isDemoMode.mockReturnValue(false);
    mocks.isMultiUserEnabled.mockReturnValue(true);
    mocks.hasLoginPassword.mockResolvedValue(true);
    mocks.requireAuthenticatedAccountId.mockResolvedValue("acct_owner");
    mocks.resolveCurrentIsOwner.mockResolvedValue(true);
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mediary-logs-api-"));
    resetSystemLogStoreForTest({ logDir: tmpDir, retentionDays: 7 });
  });

  afterEach(async () => {
    await flushSystemLogWrites();
    resetSystemLogStoreForTest({ logDir: null });
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("enforces owner-only access on GET /api/system/logs", async () => {
    mocks.requireAuthenticatedAccountId.mockRejectedValueOnce(new UnauthenticatedAccountError());
    const unauth = await GET(new NextRequest("http://localhost/api/system/logs"));
    expect(unauth.status).toBe(401);

    mocks.resolveCurrentIsOwner.mockResolvedValueOnce(false);
    const forbidden = await GET(new NextRequest("http://localhost/api/system/logs"));
    expect(forbidden.status).toBe(403);

    mocks.isDemoMode.mockReturnValue(true);
    const demo = await GET(new NextRequest("http://localhost/api/system/logs"));
    expect(demo.status).toBe(403);
  });

  it("accepts client error reports, redacts secrets, lists and downloads logs for owner", async () => {
    const postRes = await POST(
      new NextRequest("http://localhost/api/system/logs/client", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          level: "error",
          category: "drive",
          action: "二维码加载失败",
          message: "请求携带 token=my-secret-tok 返回 HTTP 400",
          path: "/api/guangya/qrcode/image?token=url-secret",
          method: "GET",
          statusCode: 400,
          context: { cookie: "secret-cookie" },
        }),
      }),
    );
    expect(postRes.status).toBe(200);
    await flushSystemLogWrites();

    const listRes = await GET(new NextRequest("http://localhost/api/system/logs?scope=errors&limit=50"));
    expect(listRes.status).toBe(200);
    const payload = (await listRes.json()) as {
      files: Array<{ fileName: string; kind: string }>;
      entries: Array<{ action: string; message: string; path?: string; context?: Record<string, unknown> }>;
    };
    expect(payload.entries).toHaveLength(1);
    expect(payload.entries[0]?.action).toBe("二维码加载失败");
    expect(payload.entries[0]?.message).not.toContain("my-secret-tok");
    expect(payload.entries[0]?.path).not.toContain("url-secret");
    expect(payload.entries[0]?.context?.cookie).toBe("[已脱敏]");

    const errorFile = payload.files.find((file) => file.kind === "errors");
    expect(errorFile).toBeDefined();
    const downloadRes = await GET(
      new NextRequest(`http://localhost/api/system/logs?download=${encodeURIComponent(errorFile!.fileName)}`),
    );
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get("Content-Disposition")).toContain(errorFile!.fileName);
    const downloadedText = await downloadRes.text();
    expect(downloadedText).toContain("二维码加载失败");
    expect(downloadedText).not.toContain("my-secret-tok");

    const badDownload = await GET(new NextRequest("http://localhost/api/system/logs?download=..%2Fsecret.txt"));
    expect(badDownload.status).toBe(400);
  });
});
