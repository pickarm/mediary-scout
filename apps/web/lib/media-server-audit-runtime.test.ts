import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEmptyMediaServerAuditSnapshot,
  type MediaServerAuditRunSnapshot,
} from "@media-track/workflow/media-server-audit-config";

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setAccountSetting: vi.fn(),
  listTrackedSeasonStates: vi.fn(),
  listActiveWorkflowRuns: vi.fn(),
  saveWorkflowRunSnapshot: vi.fn(),
  createUserMessage: vi.fn(),
  withdrawUserMessage: vi.fn(),
  queueReplaceRequest: vi.fn(),
  resolveQueueStorage: vi.fn(),
  readMediaServerConfig: vi.fn(),
  getTmdbAccesses: vi.fn(),
}));

vi.mock("@media-track/workflow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@media-track/workflow")>();
  return {
    ...actual,
    queueReplaceRequest: mocks.queueReplaceRequest,
    readMediaServerConfig: mocks.readMediaServerConfig,
  };
});

vi.mock("./workflow-runtime", () => ({
  getAccountScopedSettings: () => ({ getSetting: mocks.getSetting }),
  getWorkflowRepository: () => ({
    setAccountSetting: mocks.setAccountSetting,
    listTrackedSeasonStates: mocks.listTrackedSeasonStates,
    listActiveWorkflowRuns: mocks.listActiveWorkflowRuns,
    saveWorkflowRunSnapshot: mocks.saveWorkflowRunSnapshot,
    createUserMessage: mocks.createUserMessage,
    withdrawUserMessage: mocks.withdrawUserMessage,
  }),
  resolveQueueStorage: mocks.resolveQueueStorage,
  getTmdbAccesses: mocks.getTmdbAccesses,
}));

vi.mock("./library-database", () => ({
  getLibraryDatabasePool: () => ({}),
}));

vi.mock("./system-log-store", () => ({
  recordSystemLog: vi.fn(),
}));

import {
  enqueueMediaServerAuditItems,
  setMediaServerAuditStoreForTests,
} from "./media-server-audit-runtime";

describe("media-server-audit-runtime", () => {
  const savedSnapshots: unknown[] = [];
  const savedStates: unknown[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    savedSnapshots.length = 0;
    savedStates.length = 0;
    vi.stubEnv("MEDIA_TRACK_REHEARSAL", "0");
    mocks.getSetting.mockResolvedValue(
      JSON.stringify({
        upgradeEnabled: true,
        upgradeDeleteOldOnSuccess: true,
        maxEnqueuePerRun: 10,
      }),
    );
    mocks.listTrackedSeasonStates.mockResolvedValue([
      {
        accountId: "acct_1",
        connectedStorageId: "cs_1",
        title: { id: "tmdb_movie_102", tmdbId: 102, type: "movie", title: "保护电影" },
        season: { id: "tmdb_movie_102_movie", seasonNumber: 0 },
        episodes: [],
      },
    ]);
    mocks.createUserMessage.mockResolvedValue({ id: "msg_1" });
    mocks.withdrawUserMessage.mockResolvedValue(true);
    mocks.queueReplaceRequest.mockResolvedValue({ status: "queued", workflowRunId: "run_replace_1" });
    setMediaServerAuditStoreForTests({
      ensureSchema: async () => {},
      close: async () => {},
      getRunSnapshot: async () => ({
        ...createEmptyMediaServerAuditSnapshot(),
        status: "completed",
        upgradeFindings: [
          {
            itemKey: "emby:upgrade:movie:102",
            serverKind: "emby",
            mediaType: "movie",
            tmdbId: 102,
            title: "保护电影",
            year: 2021,
            seasonNumber: null,
            episodeCodes: ["MOVIE"],
            currentMinResolution: "1080p",
            currentMinRank: 3,
            targetMinResolution: "2160p",
            targetMinRank: 4,
            totalSizeBytes: 8_000_000_000,
            protected: true,
            protectionReasons: ["PT来源（CHD）"],
            allowAutoDeleteOld: false,
            signature: "sig_protected",
            alreadyProcessed: false,
            eligibleForAutoEnqueue: true,
            status: "pending",
          },
        ],
      }),
      saveRunSnapshot: async (_accountId, snap) => {
        savedSnapshots.push(snap);
      },
      listSignatureStates: async () => [],
      upsertSignatureState: async (state) => {
        savedStates.push(state);
      },
      clearSignatureStates: async () => 0,
    });
  });

  afterEach(() => {
    setMediaServerAuditStoreForTests(null);
    vi.unstubAllEnvs();
  });

  it("forces deleteOldOnSuccess=false when upgrading PT/ASS protected media", async () => {
    const res = await enqueueMediaServerAuditItems("acct_1", {
      itemKeys: ["emby:upgrade:movie:102"],
    });
    expect(res.enqueued).toHaveLength(1);
    expect(mocks.createUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        deleteOldOnSuccess: false,
        titleKey: "tmdb_movie_102",
      }),
    );
  });

  it("blocks enqueue in rehearsal mode", async () => {
    vi.stubEnv("MEDIA_TRACK_REHEARSAL", "1");
    await expect(enqueueMediaServerAuditItems("acct_1")).rejects.toThrow(/MEDIA_TRACK_REHEARSAL=1/);
  });

  it("withdraws orphan user message when replace request is skipped as already_running", async () => {
    mocks.queueReplaceRequest.mockResolvedValue({ status: "already_running", workflowRunId: null });
    const res = await enqueueMediaServerAuditItems("acct_1", {
      itemKeys: ["emby:upgrade:movie:102"],
    });
    expect(res.enqueued).toHaveLength(0);
    expect(res.skipped).toHaveLength(1);
    expect(mocks.withdrawUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acct_1",
        id: "msg_1",
      }),
    );
  });

  it("skips alreadyProcessed items even when explicitly passed in itemKeys", async () => {
    let currentSnapshot: MediaServerAuditRunSnapshot = {
      ...createEmptyMediaServerAuditSnapshot(),
      status: "completed",
      upgradeFindings: [
        {
          itemKey: "emby:upgrade:movie:102",
          serverKind: "emby" as const,
          mediaType: "movie" as const,
          tmdbId: 102,
          title: "保护电影",
          year: 2021,
          seasonNumber: null,
          episodeCodes: ["MOVIE"],
          currentMinResolution: "1080p",
          currentMinRank: 3,
          targetMinResolution: "2160p",
          targetMinRank: 4,
          totalSizeBytes: 8_000_000_000,
          protected: true,
          protectionReasons: ["PT来源（CHD）"],
          allowAutoDeleteOld: false,
          signature: "sig_protected",
          alreadyProcessed: false,
          eligibleForAutoEnqueue: true,
          status: "pending" as const,
        },
      ],
    };
    setMediaServerAuditStoreForTests({
      ensureSchema: async () => {},
      close: async () => {},
      getRunSnapshot: async () => structuredClone(currentSnapshot),
      saveRunSnapshot: async (_accountId, snap) => {
        currentSnapshot = structuredClone(snap);
      },
      listSignatureStates: async () => [],
      upsertSignatureState: async () => {},
      clearSignatureStates: async () => 0,
    });

    const first = await enqueueMediaServerAuditItems("acct_1", {
      itemKeys: ["emby:upgrade:movie:102"],
    });
    expect(first.enqueued).toHaveLength(1);
    expect(currentSnapshot.upgradeFindings[0]?.eligibleForAutoEnqueue).toBe(false);
    expect(currentSnapshot.upgradeFindings[0]?.alreadyProcessed).toBe(true);

    const second = await enqueueMediaServerAuditItems("acct_1", {
      itemKeys: ["emby:upgrade:movie:102"],
    });
    expect(second.enqueued).toHaveLength(0);
    expect(second.skipped).toHaveLength(1);
  });
});
