import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getAccountSetting: vi.fn(),
  setAccountSetting: vi.fn(),
}));

vi.mock("../../../../lib/library-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../lib/library-api")>();
  return { ...actual, libraryAccount: vi.fn(async () => "account-a") };
});

vi.mock("../../../../lib/workflow-runtime", () => ({
  ensureDemoSeeded: vi.fn(async () => undefined),
  getWorkflowRepository: vi.fn(() => ({
    getAccountSetting: mocks.getAccountSetting,
    setAccountSetting: mocks.setAccountSetting,
  })),
}));

import { POST } from "./route";

describe("notifications read-all API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAccountSetting.mockResolvedValue(null);
    mocks.setAccountSetting.mockResolvedValue(undefined);
  });

  it("persists the newest seenAt watermark Monotonically", async () => {
    mocks.getAccountSetting.mockResolvedValueOnce("2026-11-28T05:00:00.000Z");
    const olderReq = new NextRequest("https://app.example/api/notifications/read-all", {
      method: "POST",
      headers: { origin: "https://app.example", host: "app.example", "x-forwarded-proto": "https", "content-type": "application/json" },
      body: JSON.stringify({ seenAt: "2026-11-28T04:00:00.000Z" }),
    });
    const res1 = await POST(olderReq);
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ ok: true, lastSeen: "2026-11-28T05:00:00.000Z" });
    expect(mocks.setAccountSetting).toHaveBeenCalledWith("account-a", "notifications_last_seen", "2026-11-28T05:00:00.000Z");

    mocks.getAccountSetting.mockResolvedValueOnce("2026-11-28T05:00:00.000Z");
    const newerReq = new NextRequest("https://app.example/api/notifications/read-all", {
      method: "POST",
      headers: { origin: "https://app.example", host: "app.example", "x-forwarded-proto": "https", "content-type": "application/json" },
      body: JSON.stringify({ seenAt: "2026-11-28T06:00:00.000Z" }),
    });
    const res2 = await POST(newerReq);
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ ok: true, lastSeen: "2026-11-28T06:00:00.000Z" });
  });
});
