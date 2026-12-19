import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  libraryAccount: vi.fn(),
  listQualityDuplicatesForStorage: vi.fn(),
  deleteQualityDuplicatesForStorage: vi.fn(),
}));

vi.mock("../../../../lib/library-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../lib/library-api")>();
  return {
    ...actual,
    libraryAccount: mocks.libraryAccount,
  };
});

vi.mock("../../../../lib/library-quality-duplicates-runtime", () => ({
  listQualityDuplicatesForStorage: mocks.listQualityDuplicatesForStorage,
  deleteQualityDuplicatesForStorage: mocks.deleteQualityDuplicatesForStorage,
}));

import { GET, POST } from "./route";

describe("/api/library/quality-duplicates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.libraryAccount.mockResolvedValue("acct_1");
  });

  it("returns duplicate report on GET", async () => {
    mocks.listQualityDuplicatesForStorage.mockResolvedValue({
      groups: [],
      summary: { groupCount: 0, redundantFileCount: 0, protectedFileCount: 0, reclaimableBytes: 0 },
    });
    const req = new NextRequest("http://localhost/api/library/quality-duplicates?storageId=drive_1");
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(mocks.listQualityDuplicatesForStorage).toHaveBeenCalledWith({
      accountId: "acct_1",
      connectedStorageId: "drive_1",
    });
  });

  it("validates payload strictly and calls deleteQualityDuplicatesForStorage on POST", async () => {
    const badReq = new NextRequest("http://localhost/api/library/quality-duplicates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ storageId: "drive_1", action: "delete", fileIds: [] }),
    });
    expect((await POST(badReq)).status).toBe(400);

    mocks.deleteQualityDuplicatesForStorage.mockResolvedValue({
      deletedFileIds: ["low-1"],
      deletedSubtitleIds: ["sub-1"],
      failed: [],
      reclaimedBytes: 1024,
    });
    const okReq = new NextRequest("http://localhost/api/library/quality-duplicates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        storageId: "drive_1",
        action: "delete",
        fileIds: ["low-1"],
        includeCompanionSubtitles: true,
      }),
    });
    const okRes = await POST(okReq);
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      deletedFileIds: ["low-1"],
      deletedSubtitleIds: ["sub-1"],
      failed: [],
      reclaimedBytes: 1024,
    });
  });
});
