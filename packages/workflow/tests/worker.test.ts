import { describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import {
  AUTO_REQUEUE_BACKOFF_MS,
  AUTO_REQUEUE_MAX,
  FREE_LLM_PRESET,
  FakeResourceProvider,
  FakeStorageExecutor,
  InMemoryWorkflowRepository,
  OVERLOAD_REQUEUE_BACKOFF_MS,
  OVERLOAD_REQUEUE_MAX,
  handleWorkflowRunFailure,
  queueTrackingInitialization,
  requeueWorkflowRunForRetry,
  runQueuedType2Workflow,
  type JevJudge,
  type JevJudgeInput,
  type MediaTitle,
  type PersistWorkflowRunSnapshotInput,
  type PersistedWorkflowRunSnapshot,
  type TrackedSeason,
} from "../src/index.js";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

/** Searches once, honestly reports no coverage. Drives the V2 sandbox loop. */
function noCoverageModel() {
  let i = 0;
  const tool = (name: string, input: unknown) => ({
    content: [{ type: "tool-call" as const, toolCallId: `c${i}`, toolName: name, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
    usage: USAGE,
    warnings: [],
  });
  return new MockLanguageModelV3({
    doGenerate: async () => {
      i += 1;
      if (i === 1) return tool("searchResources", { keyword: "show" });
      if (i === 2) return tool("reportNoCoverage", { reason: "no candidates" });
      return { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" as const }, usage: USAGE, warnings: [] };
    },
  });
}

/** A model whose API is down — a hard infra failure mid-run. */
function throwingModel() {
  return new MockLanguageModelV3({
    doGenerate: async () => {
      throw new Error("agent model unavailable");
    },
  });
}

describe("runQueuedType2Workflow (V2 engine)", () => {
  it("resolves the CLAIMED run's account context (per-account 115 creds) — §7 form B", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await queueTrackingInitialization({
      title,
      season,
      keyword: "Show 4K",
      repository,
      accountId: "acct_bob",
      createWorkflowRunId: () => "run_bob_type2",
      now: fixedNow,
    });

    const bobStorage = new FakeStorageExecutor();
    const seenAccountIds: string[] = [];
    await runQueuedType2Workflow({
      repository,
      // Base deps (the "default account" fallback) — must NOT decide bob's run.
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: noCoverageModel(),
      storageParentDirectoryId: "default_root",
      resolveAccountContext: async (accountId) => {
        seenAccountIds.push(accountId);
        return { storage: bobStorage, storageParentDirectoryId: "bob_root" };
      },
    });

    // The resolver was called with the queued run's OWNER, not the default account.
    expect(seenAccountIds).toEqual(["acct_bob"]);
    const snapshot = await repository.getWorkflowRunSnapshot("run_bob_type2", "acct_bob");
    expect(snapshot?.accountId).toBe("acct_bob");
  });

  it("returns idle when no queued type2 run exists", async () => {
    const result = await runQueuedType2Workflow({
      repository: new InMemoryWorkflowRepository(),
      resourceProvider: new FakeResourceProvider({ keywordResults: {} }),
      storage: new FakeStorageExecutor(),
      model: throwingModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
    });

    expect(result).toEqual({ status: "idle" });
  });

  it("claims nothing while mayStartRun says no: the run stays queued for the new version", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await queueTrackingInitialization({
      title,
      season,
      keyword: "Show 4K",
      repository,
      createWorkflowRunId: () => "run_held",
      now: fixedNow,
    });

    const result = await runQueuedType2Workflow({
      repository,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: throwingModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      mayStartRun: () => false,
    });

    expect(result).toEqual({ status: "idle" });
    expect((await repository.getWorkflowRunSnapshot("run_held"))!.workflowRun.status).toBe("queued");
  });

  it("claims one queued type2 run, executes it on the V2 engine, and persists a type2_init snapshot", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await queueTrackingInitialization({
      title,
      season,
      keyword: "Show 4K",
      repository,
      createWorkflowRunId: () => "run_queued_type2",
      now: fixedNow,
    });

    const result = await runQueuedType2Workflow({
      repository,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: noCoverageModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
    });

    expect(result).toMatchObject({ status: "ran", workflowRunId: "run_queued_type2" });
    const snapshot = await repository.getWorkflowRunSnapshot("run_queued_type2");
    expect(snapshot!.workflowRun.kind).toBe("type2_init");
    expect(snapshot!.workflowRun.status).toBe("no_coverage");
  });

  it("stamps finishedAt at completion (after the run), so it is never before the notification createdAt", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await queueTrackingInitialization({
      title,
      season,
      keyword: "Show 4K",
      repository,
      createWorkflowRunId: () => "run_timing_type2",
      now: fixedNow,
    });

    // A clock that advances on every read. The acquisition reads it mid-run for
    // the notification createdAt; finishedAt must be stamped from a LATER read
    // (post-run), not pre-computed as a call argument before the run executes.
    const now = monotonicNow();
    await runQueuedType2Workflow({
      repository,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: noCoverageModel(),
      storageParentDirectoryId: "library_root",
      now,
    });

    const snapshot = await repository.getWorkflowRunSnapshot("run_timing_type2");
    const finishedAt = snapshot!.workflowRun.finishedAt;
    expect(finishedAt).not.toBeNull();
    // finishedAt reflects completion, strictly after the run's startedAt.
    expect(finishedAt! > snapshot!.workflowRun.startedAt).toBe(true);
    // The notification createdAt is read DURING the run; finishedAt is stamped
    // from a strictly later read AFTER it. The pre-fix bug froze the engine clock
    // to a precomputed finishedAt, making createdAt === finishedAt (no progress).
    const [notification] = await repository.listNotifications();
    expect(notification).toBeDefined();
    expect(finishedAt! > notification!.createdAt).toBe(true);
  });

  it("marks a claimed run failed and clears initial episode state when the agent model dies mid-run", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await queueTrackingInitialization({
      title,
      season,
      keyword: "Show 4K",
      repository,
      createWorkflowRunId: () => "run_failing_type2",
      now: fixedNow,
    });

    const result = await runQueuedType2Workflow({
      repository,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: throwingModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
    });

    expect(result).toMatchObject({
      status: "failed",
      workflowRunId: "run_failing_type2",
      errorMessage: "agent model unavailable",
    });
    await expect(repository.getWorkflowRunSnapshot("run_failing_type2")).resolves.toMatchObject({
      workflowRun: {
        status: "failed",
        auditEvents: [
          { type: "workflow_reserved" },
          { type: "tracking_request_queued" },
          { type: "workflow_claimed" },
          { type: "workflow_failed" },
        ],
      },
      episodes: [],
    });
    await expect(repository.listEpisodeStates(season.id)).resolves.toEqual([]);
  });
});

function emptyProvider() {
  return new FakeResourceProvider({ keywordResults: {} });
}

function trackedFixture(): { title: MediaTitle; season: TrackedSeason } {
  const title: MediaTitle = {
    id: "title_show",
    tmdbId: 123,
    type: "tv",
    title: "Show",
    originalTitle: "Show",
    year: 2026,
    aliases: [],
  };
  return {
    title,
    season: {
      id: "season_show_1",
      mediaTitleId: title.id,
      seasonNumber: 1,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "dir_show_s1",
      totalEpisodes: 2,
      latestAiredEpisode: 1,
      latestAiredSource: "metadata",
    },
  };
}

function fixedNow(): string {
  return "2026-06-11T00:00:00.000Z";
}

/** A wall clock that advances one second per read, for ordering assertions. */
function monotonicNow(): () => string {
  let tick = 0;
  return () => {
    tick += 1;
    return new Date(Date.UTC(2026, 5, 11, 0, 0, tick)).toISOString();
  };
}

/**
 * Chain guard (2026-09-20). The live A/B ran with the prefilter ON and still
 * persisted `prefilter: null`: worker.ts spreads `jevJudge` into runner-v2's
 * persist input, whose type never declared it — TypeScript does not
 * excess-property-check spread expressions, so the judge was silently dropped
 * one hop below the worker. These tests therefore enter at the WORKER entry
 * point (not at runAcquisitionV2Workflow) so every hop is covered.
 */
describe("runQueuedType2Workflow — the Jev prefilter reaches the engine", () => {
  it("runs the per-account judge over the run's candidates (worker → runner-v2 → run-tv-v2 → workflow)", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await queueTrackingInitialization({
      title,
      season,
      keyword: "Show 4K",
      repository,
      createWorkflowRunId: () => "run_jev_type2",
      now: fixedNow,
    });

    const seen: JevJudgeInput[] = [];
    const jevJudge: JevJudge = {
      judgeCandidates: async (input) => {
        seen.push(input);
        return { scores: {}, model: "m" };
      },
    };

    await runQueuedType2Workflow({
      repository,
      resourceProvider: judgeableProvider(),
      storage: new FakeStorageExecutor(),
      model: noCoverageModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      // Production path: the judge arrives through the per-account resolver,
      // exactly like the account's 115 credentials.
      resolveAccountContext: async () => ({
        storage: new FakeStorageExecutor(),
        storageParentDirectoryId: "library_root",
        jevJudge,
      }),
    });

    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]!.target.kind).toBe("tv");
  });

  it("an account the resolver gives NO judge never inherits a process-level one (Jev is per-account opt-in)", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await queueTrackingInitialization({
      title,
      season,
      keyword: "Show 4K",
      repository,
      createWorkflowRunId: () => "run_jev_type2_opted_out",
      now: fixedNow,
    });

    const seen: JevJudgeInput[] = [];
    const processLevelJudge: JevJudge = {
      judgeCandidates: async (input) => {
        seen.push(input);
        return { scores: {}, model: "m" };
      },
    };

    // A caller that shares one wider deps object (with a judge in it) across
    // accounts — built as a variable, the way a real shared deps object would be.
    const sharedDeps = {
      repository,
      resourceProvider: judgeableProvider(),
      storage: new FakeStorageExecutor(),
      model: noCoverageModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      jevJudge: processLevelJudge,
      // This account never configured Jev (or switched it off): the resolver is
      // authoritative, so the base deps' judge must not leak into its run.
      resolveAccountContext: async () => ({
        storage: new FakeStorageExecutor(),
        storageParentDirectoryId: "library_root",
      }),
    };
    await runQueuedType2Workflow(sharedDeps);

    expect(seen).toHaveLength(0);
  });
});

/** One titled candidate under both the pre-warm keyword (the bare title) and the
 *  agent's own search keyword — the prefilter only calls the judge for a snapshot
 *  that carries at least one judgeable (titled) candidate. */
function judgeableProvider() {
  return new FakeResourceProvider({
    keywordResults: {
      Show: [{ title: "Show.S01.2026.2160p.WEB-DL" }],
      show: [{ title: "Show.S01.2026.2160p.WEB-DL" }],
    },
  });
}

describe("CPU / resource overload 5-level backoff requeue", () => {
  const productionOverloadMessage =
    "Failed after 3 attempts. Last error: system cpu overloaded (current: 99.6%, threshold: 90%)";

  function overloadSnapshot(autoRequeueCount?: number): PersistedWorkflowRunSnapshot {
    const { title, season } = trackedFixture();
    return {
      accountId: "acct_default",
      connectedStorageId: "cs_1",
      title,
      season,
      workflowRun: {
        id: "run_overload_1",
        kind: "type2_init",
        status: "running",
        trackedSeasonId: season.id,
        startedAt: "2026-06-11T00:00:00.000Z",
        finishedAt: null,
        auditEvents: [],
        ...(autoRequeueCount === undefined ? {} : { autoRequeueCount }),
      },
      episodes: [],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
      obtainedEpisodes: [],
      providerAheadEpisodes: [],
    } as PersistedWorkflowRunSnapshot;
  }

  it("keeps legacy AUTO_REQUEUE constants intact and exposes the 5-level overload schedule", () => {
    expect(AUTO_REQUEUE_MAX).toBe(3);
    expect(AUTO_REQUEUE_BACKOFF_MS).toEqual([60_000, 300_000, 900_000]);
    expect(OVERLOAD_REQUEUE_MAX).toBe(5);
    expect(OVERLOAD_REQUEUE_BACKOFF_MS).toEqual([120_000, 300_000, 600_000, 1_200_000, 1_800_000]);
  });

  it("requeueWorkflowRunForRetry applies the overload schedule and Chinese audit message", () => {
    const now = "2026-06-11T00:00:00.000Z";
    const base = overloadSnapshot().workflowRun;
    const expectedMinutes = [2, 5, 10, 20, 30];
    for (let attempt = 0; attempt < OVERLOAD_REQUEUE_MAX; attempt += 1) {
      const next = requeueWorkflowRunForRetry(
        { ...base, autoRequeueCount: attempt },
        productionOverloadMessage,
        now,
        "overload",
      );
      expect(next.status).toBe("queued");
      expect(next.autoRequeueCount).toBe(attempt + 1);
      expect(next.nextAttemptAt).toBe(
        new Date(Date.parse(now) + OVERLOAD_REQUEUE_BACKOFF_MS[attempt]!).toISOString(),
      );
      expect(next.auditEvents.at(-1)?.message).toContain(
        `系统或上游接口负载过高，已排队等待退避重试（第 ${attempt + 1}/5 次，约 ${expectedMinutes[attempt]} 分钟后重试）`,
      );
    }
  });

  it("requeues BYO, free-preset, and absent-llmConfig runs on system cpu overloaded up to 5 attempts", async () => {
    const llmConfigs = [
      undefined,
      { ...FREE_LLM_PRESET },
      { baseURL: "https://api.deepseek.com/v1", modelId: "deepseek-chat" },
    ];
    for (const llmConfig of llmConfigs) {
      const save = vi.fn(async (_input: PersistWorkflowRunSnapshotInput) => {});
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const out = await handleWorkflowRunFailure({
          claimed: overloadSnapshot(3), // 超过普通 3 次上限，但仍在 5 次过载上限内
          error: new Error(productionOverloadMessage),
          repository: { saveWorkflowRunSnapshot: save },
          now: fixedNow,
          ...(llmConfig === undefined ? {} : { llmConfig }),
        });
        expect(out.status, JSON.stringify(llmConfig ?? "absent")).toBe("auto_requeued");
        const saved = save.mock.calls[0]![0];
        expect(saved.workflowRun.status).toBe("queued");
        expect(saved.workflowRun.autoRequeueCount).toBe(4);
        expect(saved.workflowRun.nextAttemptAt).toBe(
          new Date(Date.parse(fixedNow()) + OVERLOAD_REQUEUE_BACKOFF_MS[3]!).toISOString(),
        );
        expect(saved.notifications[0]?.report?.lines[0]).toBe(
          "系统或上游接口负载过高，已排队等待退避重试（第 4/5 次，约 20 分钟后重试）",
        );
        expect(logSpy).toHaveBeenCalledWith(
          expect.stringContaining("第 4/5 次，约 20 分钟后重试"),
        );
      } finally {
        logSpy.mockRestore();
      }
    }
  });

  it("terminally fails after exhausting all 5 overload retry attempts", async () => {
    const save = vi.fn(async (_input: PersistWorkflowRunSnapshotInput) => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const out = await handleWorkflowRunFailure({
        claimed: overloadSnapshot(OVERLOAD_REQUEUE_MAX),
        error: new Error(productionOverloadMessage),
        repository: { saveWorkflowRunSnapshot: save },
        now: fixedNow,
        llmConfig: { baseURL: "https://api.deepseek.com/v1", modelId: "deepseek-chat" },
      });
      expect(out.status).toBe("failed");
      const saved = save.mock.calls[0]![0];
      expect(saved.workflowRun.status).toBe("failed");
      expect(saved.notifications[0]?.report?.status).toBe("failed");
      expect(saved.notifications[0]?.report?.lines[0]).toBe(
        "系统或上游接口持续过载，已自动退避重试 5 次仍失败",
      );
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining("已自动退避重试 5 次仍失败"),
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  it("isolates transient vs overload retry counters so alternating failures never truncate or lie about caps", async () => {
    const base = overloadSnapshot().workflowRun;
    const now = "2026-06-11T00:00:00.000Z";

    // 先过载 3 次（autoRequeueCount=3，transient=0，overload=3）
    let run = base;
    for (let i = 0; i < 3; i += 1) {
      run = requeueWorkflowRunForRetry(run, productionOverloadMessage, now, "overload");
    }
    expect(run.autoRequeueCount).toBe(3);

    // 紧接着遇普通瞬时错：必须从第 1/3 次、1 分钟退避开始，绝不误终态失败或跳档
    const save1 = vi.fn(async (_input: PersistWorkflowRunSnapshotInput) => {});
    const out1 = await handleWorkflowRunFailure({
      claimed: { ...overloadSnapshot(), workflowRun: run },
      error: new Error("fetch failed"),
      repository: { saveWorkflowRunSnapshot: save1 },
      now: fixedNow,
    });
    expect(out1.status).toBe("auto_requeued");
    const saved1 = save1.mock.calls[0]![0];
    expect(saved1.workflowRun.nextAttemptAt).toBe(
      new Date(Date.parse(fixedNow()) + AUTO_REQUEUE_BACKOFF_MS[0]!).toISOString(),
    );
    expect(saved1.notifications[0]?.id).toBe(`notification_${run.id}_retry4`);
    expect(saved1.notifications[0]?.report?.lines[0]).toContain("第 1 次自动重试");

    // 模拟已过载 4 次 + 普通瞬时 3 次后再次普通瞬时失败 → 终态文案必须报 3 次（绝不出现 4 次）
    let mixedRun = base;
    for (let i = 0; i < 4; i += 1) {
      mixedRun = requeueWorkflowRunForRetry(mixedRun, productionOverloadMessage, now, "overload");
    }
    for (let i = 0; i < 3; i += 1) {
      mixedRun = requeueWorkflowRunForRetry(mixedRun, "fetch failed", now, "transient");
    }
    const save2 = vi.fn(async (_input: PersistWorkflowRunSnapshotInput) => {});
    const out2 = await handleWorkflowRunFailure({
      claimed: { ...overloadSnapshot(), workflowRun: mixedRun },
      error: new Error("fetch failed"),
      repository: { saveWorkflowRunSnapshot: save2 },
      now: fixedNow,
    });
    expect(out2.status).toBe("failed");
    expect(save2.mock.calls[0]![0].notifications[0]?.report?.lines[0]).toBe(
      "网络中断,已自动重试 3 次仍失败",
    );

    // 先普通瞬时 3 次再遇过载 → 过载从第 1/5 次、2 分钟退避开始
    let transRun = base;
    for (let i = 0; i < 3; i += 1) {
      transRun = requeueWorkflowRunForRetry(transRun, "fetch failed", now, "transient");
    }
    const save3 = vi.fn(async (_input: PersistWorkflowRunSnapshotInput) => {});
    const out3 = await handleWorkflowRunFailure({
      claimed: { ...overloadSnapshot(), workflowRun: transRun },
      error: new Error(productionOverloadMessage),
      repository: { saveWorkflowRunSnapshot: save3 },
      now: fixedNow,
    });
    expect(out3.status).toBe("auto_requeued");
    const saved3 = save3.mock.calls[0]![0];
    expect(saved3.workflowRun.nextAttemptAt).toBe(
      new Date(Date.parse(fixedNow()) + OVERLOAD_REQUEUE_BACKOFF_MS[0]!).toISOString(),
    );
    expect(saved3.notifications[0]?.report?.lines[0]).toContain("第 1/5 次，约 2 分钟后重试");
  });

  it("keeps overload terminal copy when free-tier exhausted failure is an overload 503", async () => {
    const save = vi.fn(async (_input: PersistWorkflowRunSnapshotInput) => {});
    const err = Object.assign(new Error("Service temporarily overloaded"), { statusCode: 503 });
    const out = await handleWorkflowRunFailure({
      claimed: overloadSnapshot(OVERLOAD_REQUEUE_MAX),
      error: err,
      repository: { saveWorkflowRunSnapshot: save },
      now: fixedNow,
      llmConfig: { ...FREE_LLM_PRESET },
    });
    expect(out.status).toBe("failed");
    const line = save.mock.calls[0]![0].notifications[0]?.report?.lines[0] ?? "";
    expect(line).toBe("系统或上游接口持续过载，已自动退避重试 5 次仍失败");
    expect(line).not.toContain("Kilo");
  });
});
