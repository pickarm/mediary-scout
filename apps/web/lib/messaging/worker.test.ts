import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersistedWorkflowRunSnapshot, WorkflowRepository } from "@media-track/workflow";
import { clearUpdateHold, setUpdateHold } from "../update-hold";
import {
  MessagingCommandProcessor,
  type MessagingCommandPorts,
} from "./commands";
import { PostgresMessagingStore, type MessagingJob, type MessagingJobPatch, type MessagingResultInput } from "./store";
import type { InboundMessage, MessageReply, MessagingConnection, MessagingSink, MessagingTransport } from "./types";
import { WeixinReloginRequiredError } from "./weixin";
import {
  __resetMessagingWorkerForTests,
  createMessagingWorker,
  formatAssistantReplyForPlatform,
  getMessagingConnectionHealth,
  getMessagingConnectionHealthList,
  startMessagingWorker,
  type MessagingWorkerRuntime,
} from "./worker";

const NOW = "2026-11-17T09:00:00.000Z";

const connection: MessagingConnection = {
  id: "connection-a",
  accountId: "account-a",
  platform: "weixin",
  botId: "bot-a",
  enabled: true,
  senderId: "owner-a",
  defaultStorageId: "storage-a",
  credentials: { token: "secret-token" },
};

function job(input: Partial<MessagingJob> & Pick<MessagingJob, "id">): MessagingJob {
  const { id, ...overrides } = input;
  return {
    id,
    connectionId: connection.id,
    accountId: connection.accountId,
    platform: connection.platform,
    platformMessageId: `platform-${input.id}`,
    conversationId: "private-chat",
    senderId: connection.senderId,
    text: "帮助",
    callbackData: null,
    replyToken: "token-from-inbound",
    inputKind: "text",
    phase: "received",
    candidates: [],
    selectedCandidateIndex: null,
    workflowRunId: null,
    scanTaskId: null,
    organizationKey: null,
    landingStorageId: null,
    landingDirectoryId: null,
    receipt: null,
    result: null,
    error: null,
    sendStatus: "not_applicable",
    stopRequested: false,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

class MemoryMessagingStore {
  readonly jobs = new Map<string, MessagingJob>();
  readonly latestTokens = new Map<string, string>();

  seed(value: MessagingJob): void {
    this.jobs.set(value.id, structuredClone(value));
  }

  async ensureSchema(): Promise<void> {}

  async accept(
    owner: MessagingConnection,
    messages: readonly InboundMessage[],
    _cursor?: string,
  ): Promise<MessagingJob[]> {
    return messages.map((message) => {
      const accepted = job({
        id: `inbound-${message.messageId}`,
        connectionId: owner.id,
        accountId: owner.accountId,
        platform: owner.platform,
        platformMessageId: message.messageId,
        conversationId: message.conversationId,
        senderId: message.senderId,
        text: message.text,
        replyToken: message.replyToken ?? null,
      });
      this.seed(accepted);
      if (accepted.replyToken) this.latestTokens.set(accepted.conversationId, accepted.replyToken);
      return structuredClone(accepted);
    });
  }

  async claimNext(): Promise<MessagingJob | null> {
    const next = [...this.jobs.values()]
      .filter((candidate) => candidate.phase === "received")
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))[0];
    if (!next) return null;
    next.phase = "running";
    next.updatedAt = NOW;
    return structuredClone(next);
  }

  async get(accountId: string, id: string): Promise<MessagingJob | null> {
    const found = this.jobs.get(id);
    return found?.accountId === accountId ? structuredClone(found) : null;
  }

  async findLatestPending(
    accountId: string,
    connectionId: string,
    conversationId: string,
  ): Promise<MessagingJob | null> {
    const found = [...this.jobs.values()]
      .filter(
        (candidate) =>
          candidate.accountId === accountId &&
          candidate.connectionId === connectionId &&
          candidate.conversationId === conversationId &&
          candidate.phase === "pending_selection",
      )
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    return found ? structuredClone(found) : null;
  }

  async loadLatestReplyToken(
    _accountId: string,
    _connectionId: string,
    conversationId: string,
  ): Promise<string | null> {
    return this.latestTokens.get(conversationId) ?? null;
  }

  async update(
    accountId: string,
    id: string,
    patch: MessagingJobPatch,
    now = NOW,
  ): Promise<boolean> {
    const found = this.jobs.get(id);
    if (!found || found.accountId !== accountId) return false;
    Object.assign(found, structuredClone(patch), { updatedAt: now });
    return true;
  }

  async saveResult(
    accountId: string,
    id: string,
    input: MessagingResultInput,
    now = NOW,
  ): Promise<boolean> {
    const found = this.jobs.get(id);
    if (!found || found.accountId !== accountId) return false;
    found.phase = input.phase;
    found.result = structuredClone(input.result);
    found.error = input.error ?? null;
    found.sendStatus = input.sendStatus;
    found.updatedAt = now;
    return true;
  }

  require(id: string): MessagingJob {
    const found = this.jobs.get(id);
    if (!found) throw new Error(`Missing job ${id}`);
    return found;
  }
}

interface RuntimeFixture {
  runtime: MessagingWorkerRuntime;
  store: MemoryMessagingStore;
  starts: { connection: MessagingConnection; sink: MessagingSink; signal: AbortSignal }[];
  sends: { connection: MessagingConnection; reply: MessageReply }[];
  processDirect: ReturnType<typeof vi.fn>;
  enqueue: ReturnType<typeof vi.fn>;
  snapshots: ReturnType<typeof vi.fn>;
}

function runtimeFixture(input: {
  store?: MemoryMessagingStore;
  recoverableIds?: readonly string[];
  held?: boolean;
  sendError?: Error;
  connections?: readonly MessagingConnection[];
  snapshot?: PersistedWorkflowRunSnapshot | null;
  direct?: (target: MessagingJob, owner: MessagingConnection) => Promise<{
    phase: MessagingJob["phase"];
    text: string;
    result: Record<string, unknown>;
  }>;
  enqueueHandler?: MessagingCommandPorts["enqueue"];
  enqueueResult?: Awaited<ReturnType<MessagingCommandPorts["enqueue"]>>;
} = {}): RuntimeFixture {
  const store = input.store ?? new MemoryMessagingStore();
  const starts: RuntimeFixture["starts"] = [];
  const sends: RuntimeFixture["sends"] = [];
  const processDirect = vi.fn(
    input.direct ??
      (async (target: MessagingJob) => {
        await store.update(target.accountId, target.id, { phase: "completed" });
        return {
          phase: "completed" as const,
          text: "直转完成",
          result: { kind: "direct_link_result", text: "直转完成" },
        };
      }),
  );
  const enqueue = vi.fn<MessagingCommandPorts["enqueue"]>(
    input.enqueueHandler ??
      (async () =>
        input.enqueueResult ?? {
          status: "queued" as const,
          workflowRunId: "run-recovered",
          reused: false,
          associationCommitted: true as const,
        }),
  );
  const snapshots = vi.fn(async () => input.snapshot ?? null);
  const commandPorts: MessagingCommandPorts = {
    search: async () => ({ choices: [] }),
    enqueue,
    query: async () => [],
    stop: async ({ id }) => ({ taskId: id, stopped: false, reason: "not_found" }),
    listStorages: async () => [{ id: "storage-a", label: "主网盘" }],
  };
  const commandProcessor = new MessagingCommandProcessor(
    store as unknown as PostgresMessagingStore,
    commandPorts,
    { now: () => NOW },
  );
  const runtime: MessagingWorkerRuntime = {
    store: store as unknown as PostgresMessagingStore,
    commandProcessor,
    application: commandPorts,
    loadConnections: async () => input.connections ?? [connection],
    transportFor: () => ({
      async start(owner, sink, signal) {
        starts.push({ connection: owner, sink, signal });
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      async send(owner, reply) {
        sends.push({ connection: owner, reply });
        if (input.sendError) throw input.sendError;
      },
    }),
    getWorkflowRunSnapshot: snapshots,
    listRecoverableJobIds: async () =>
      (input.recoverableIds ?? []).map((id) => ({ accountId: connection.accountId, id })),
    processDirectLink: processDirect,
    isUpdateHoldActive: () => input.held ?? false,
    whileInFlight: async (work) => work(),
    now: () => NOW,
  };
  return { runtime, store, starts, sends, processDirect, enqueue, snapshots };
}

afterEach(() => {
  clearUpdateHold();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  __resetMessagingWorkerForTests();
});

describe("startMessagingWorker", () => {
  it.each([
    ["in-process workers disabled", "MEDIA_TRACK_INPROCESS_WORKER", "0"],
    ["rehearsal", "MEDIA_TRACK_REHEARSAL", "1"],
    ["demo mode", "MEDIA_TRACK_DEMO_MODE", "1"],
  ])("does not load the runtime when %s", async (_label, key, value) => {
    vi.useFakeTimers();
    vi.stubEnv(key, value);
    const runtimeFactory = vi.fn(async () => runtimeFixture().runtime);

    startMessagingWorker({ runtimeFactory, pollMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(runtimeFactory).not.toHaveBeenCalled();
  });

  it("retries runtime creation after a factory rejection", async () => {
    vi.useFakeTimers();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fixture = runtimeFixture();
    const runtimeFactory = vi
      .fn<() => Promise<MessagingWorkerRuntime>>()
      .mockRejectedValueOnce(new Error("database unavailable"))
      .mockResolvedValueOnce(fixture.runtime);

    startMessagingWorker({ runtimeFactory, pollMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(runtimeFactory).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(100);

    expect(runtimeFactory).toHaveBeenCalledTimes(2);
    errorLog.mockRestore();
  });

  it("does not load the runtime while an update hold is active", async () => {
    vi.useFakeTimers();
    const runtimeFactory = vi.fn(async () => runtimeFixture().runtime);
    setUpdateHold(Date.now(), 10_000);

    startMessagingWorker({ runtimeFactory, pollMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    expect(runtimeFactory).not.toHaveBeenCalled();

    clearUpdateHold();
    await vi.advanceTimersByTimeAsync(100);
    expect(runtimeFactory).toHaveBeenCalledTimes(1);
  });
});

describe("messaging worker tick", () => {
  it("commits an accepted batch before claiming or answering its job", async () => {
    const order: string[] = [];
    const store = new MemoryMessagingStore();
    const fixture = runtimeFixture({ store });
    const command = fixture.runtime.commandProcessor.handle.bind(fixture.runtime.commandProcessor);
    fixture.runtime.commandProcessor = {
      handle: vi.fn(async (target, owner) => {
        order.push("handle");
        return command(target, owner);
      }),
    };
    const worker = createMessagingWorker(fixture.runtime);
    await worker.tick();
    const receiver = fixture.starts[0];
    expect(receiver).toBeDefined();

    await receiver!.sink.accept(
      [
        {
          connectionId: connection.id,
          platform: connection.platform,
          botId: connection.botId,
          messageId: "message-1",
          conversationId: "private-chat",
          senderId: connection.senderId,
          text: "帮助",
          replyToken: "latest-token",
        },
      ],
      "cursor-1",
    );
    order.push("accepted");
    expect(order).toEqual(["accepted"]);

    await worker.tick();

    expect(order).toEqual(["accepted", "handle"]);
    expect(fixture.sends).toHaveLength(1);
    expect(fixture.sends[0]?.reply.replyToken).toBe("latest-token");
    expect(store.require("inbound-message-1")).toMatchObject({
      phase: "completed",
      sendStatus: "sent",
    });
    worker.stop();
  });

  it("keeps the durable reply and marks a failed send without retrying it", async () => {
    const store = new MemoryMessagingStore();
    store.seed(job({ id: "help-job" }));
    const fixture = runtimeFixture({ store, sendError: new Error("transport offline") });
    const worker = createMessagingWorker(fixture.runtime);

    await worker.tick();

    expect(fixture.sends).toHaveLength(1);
    expect(store.require("help-job")).toMatchObject({
      phase: "completed",
      sendStatus: "failed",
      error: "transport offline",
      result: { kind: "help" },
    });
    expect(store.require("help-job").result?.text).toContain("可用命令");
    worker.stop();
  });

  it("sends the original acquisition's terminal result only after its persisted run finishes", async () => {
    const store = new MemoryMessagingStore();
    store.seed(
      job({
        id: "native-job",
        phase: "queued",
        workflowRunId: "run-native",
        result: { kind: "acquisition_request" },
      }),
    );
    const fixture = runtimeFixture({
      store,
      recoverableIds: ["native-job"],
      snapshot: {
        accountId: connection.accountId,
        connectedStorageId: "storage-a",
        title: {
          id: "tmdb_movie_1",
          tmdbId: 1,
          type: "movie",
          title: "测试电影",
          originalTitle: "Test Movie",
          year: 2026,
          aliases: [],
        },
        season: {
          id: "tmdb_movie_1_movie",
          mediaTitleId: "tmdb_movie_1",
          seasonNumber: 0,
          status: "completed",
          qualityPreference: "4K",
          storageDirectoryId: "",
          totalEpisodes: 1,
          latestAiredEpisode: 1,
          latestAiredSource: "metadata",
        },
        workflowRun: {
          id: "run-native",
          kind: "movie_init",
          status: "succeeded",
          trackedSeasonId: "tmdb_movie_1_movie",
          startedAt: NOW,
          finishedAt: NOW,
          auditEvents: [],
        },
        episodes: [],
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [
          {
            id: "notification-1",
            workflowRunId: "run-native",
            kind: "acquisition_finished",
            title: "获取完成",
            body: "《测试电影》已入库。",
            createdAt: NOW,
          },
        ],
        obtainedEpisodes: [],
        providerAheadEpisodes: [],
      },
    });
    const worker = createMessagingWorker(fixture.runtime);

    await worker.tick();

    expect(fixture.snapshots).toHaveBeenCalledWith("run-native", connection.accountId);
    expect(fixture.sends[0]?.reply.text).toContain("《测试电影》已入库");
    expect(store.require("native-job")).toMatchObject({
      phase: "completed",
      sendStatus: "sent",
    });
    worker.stop();
  });

  it("converges a missing linked run to stopped instead of polling forever", async () => {
    const store = new MemoryMessagingStore();
    store.seed(
      job({
        id: "missing-linked-run",
        phase: "queued",
        workflowRunId: "run-already-removed",
        result: { kind: "acquisition_request" },
      }),
    );
    const fixture = runtimeFixture({
      store,
      recoverableIds: ["missing-linked-run"],
      snapshot: null,
    });
    const worker = createMessagingWorker(fixture.runtime);

    await worker.tick();

    expect(fixture.enqueue).not.toHaveBeenCalled();
    expect(fixture.sends).toHaveLength(1);
    expect(fixture.sends[0]?.reply.text).toBe("原获取任务已取消或已移除");
    expect(store.require("missing-linked-run")).toMatchObject({
      phase: "stopped",
      stopRequested: true,
      sendStatus: "sent",
      result: {
        kind: "acquisition_stopped",
        workflowRunId: "run-already-removed",
        text: "原获取任务已取消或已移除",
      },
    });
    worker.stop();
  });

  it("resumes a persisted acquisition request through the idempotent enqueue port", async () => {
    const store = new MemoryMessagingStore();
    store.seed(
      job({
        id: "recovery-job",
        phase: "queued",
        result: {
          kind: "acquisition_request",
          request: {
            titleId: "tmdb_movie_2",
            mediaType: "movie",
            seasonNumber: null,
            title: "恢复测试",
          },
          storageId: "storage-a",
        },
      }),
    );
    const fixture = runtimeFixture({
      store,
      recoverableIds: ["recovery-job"],
      snapshot: null,
    });
    const worker = createMessagingWorker(fixture.runtime);

    await worker.tick();

    expect(fixture.enqueue).toHaveBeenCalledTimes(1);
    expect(fixture.enqueue).toHaveBeenCalledWith({
      accountId: connection.accountId,
      messagingJobId: "recovery-job",
      request: {
        titleId: "tmdb_movie_2",
        mediaType: "movie",
        seasonNumber: null,
        title: "恢复测试",
      },
      storageId: "storage-a",
    });
    expect(store.require("recovery-job")).toMatchObject({
      phase: "queued",
      workflowRunId: "run-recovered",
    });
    worker.stop();
  });

  it("does not let one failing recovery block later recoveries or incoming commands", async () => {
    const store = new MemoryMessagingStore();
    const poisonReceipt = {
      stage: "provider_submitted",
      providerTaskId: "unknown-provider-task",
    };
    store.seed(
      job({
        id: "poison-recovery",
        phase: "queued",
        receipt: poisonReceipt,
        result: {
          kind: "acquisition_request",
          request: {
            titleId: "tmdb_movie_3",
            mediaType: "movie",
            seasonNumber: null,
            title: "永久失败",
          },
          storageId: "storage-a",
        },
      }),
    );
    store.seed(
      job({
        id: "later-recovery",
        phase: "queued",
        result: {
          kind: "acquisition_request",
          request: {
            titleId: "tmdb_movie_4",
            mediaType: "movie",
            seasonNumber: null,
            title: "后续恢复",
          },
          storageId: "storage-a",
        },
      }),
    );
    store.seed(job({ id: "incoming-after-poison", text: "帮助" }));
    const fixture = runtimeFixture({
      store,
      recoverableIds: ["poison-recovery", "later-recovery"],
      enqueueHandler: async (input) => {
        if (input.request.title === "永久失败") throw new Error("drive remains frozen");
        return {
          status: "queued",
          workflowRunId: "run-after-poison",
          reused: false,
          associationCommitted: true,
        };
      },
    });
    const worker = createMessagingWorker(fixture.runtime);

    await worker.tick();

    expect(fixture.enqueue).toHaveBeenCalledTimes(2);
    expect(store.require("poison-recovery")).toMatchObject({
      phase: "queued",
      receipt: poisonReceipt,
      error: "drive remains frozen",
      result: { kind: "acquisition_request" },
    });
    expect(store.require("later-recovery")).toMatchObject({
      phase: "queued",
      workflowRunId: "run-after-poison",
    });
    expect(store.require("incoming-after-poison")).toMatchObject({
      phase: "completed",
      sendStatus: "sent",
    });
    worker.stop();
  });

  it("sends an atomically persisted already-tracked reply once after restart", async () => {
    const store = new MemoryMessagingStore();
    store.seed(
      job({
        id: "already-tracked-pending",
        phase: "completed",
        sendStatus: "pending",
        result: {
          kind: "already_tracked",
          text: "该作品已在追踪，无需重复入队。",
        },
      }),
    );
    const fixture = runtimeFixture({
      store,
      recoverableIds: ["already-tracked-pending"],
    });
    const worker = createMessagingWorker(fixture.runtime);

    await worker.tick();
    await worker.tick();

    expect(fixture.enqueue).not.toHaveBeenCalled();
    expect(fixture.sends).toHaveLength(1);
    expect(fixture.sends[0]?.reply.text).toContain("已在追踪");
    expect(store.require("already-tracked-pending")).toMatchObject({
      phase: "completed",
      sendStatus: "sent",
      result: { kind: "already_tracked" },
    });
    worker.stop();
  });

  it("continues claiming received commands after one handler throws", async () => {
    const store = new MemoryMessagingStore();
    store.seed(job({ id: "poison-command", text: "触发失败" }));
    store.seed(job({ id: "later-command", text: "帮助" }));
    const fixture = runtimeFixture({ store });
    const handle = fixture.runtime.commandProcessor.handle.bind(fixture.runtime.commandProcessor);
    fixture.runtime.commandProcessor = {
      handle: vi.fn(async (target, owner) => {
        if (target.id === "poison-command") throw new Error("command remains unavailable");
        return handle(target, owner);
      }),
    };
    const worker = createMessagingWorker(fixture.runtime);

    await worker.tick();

    expect(store.require("poison-command")).toMatchObject({
      phase: "running",
      error: "command remains unavailable",
    });
    expect(store.require("later-command")).toMatchObject({
      phase: "completed",
      sendStatus: "sent",
    });
    worker.stop();
  });

  it("hands a direct link to the link importer once while that job is in flight", async () => {
    const store = new MemoryMessagingStore();
    store.seed(
      job({
        id: "direct-job",
        inputKind: "direct_link",
        phase: "direct_pending",
        text: "https://115.com/s/abc",
      }),
    );
    let release: (() => void) | undefined;
    const fixture = runtimeFixture({
      store,
      recoverableIds: ["direct-job"],
      direct: async (target) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        await store.update(target.accountId, target.id, { phase: "completed" });
        return {
          phase: "completed",
          text: "直转完成",
          result: { kind: "direct_link_result", text: "直转完成" },
        };
      },
    });
    const worker = createMessagingWorker(fixture.runtime);

    const first = worker.tick();
    await vi.waitFor(() => expect(fixture.processDirect).toHaveBeenCalledTimes(1));
    await worker.tick();
    expect(fixture.processDirect).toHaveBeenCalledTimes(1);
    release?.();
    await first;
    await worker.tick();

    expect(fixture.processDirect).toHaveBeenCalledTimes(1);
    expect(fixture.sends[0]?.reply).toMatchObject({
      conversationId: "private-chat",
      text: "直转完成",
    });
    worker.stop();
  });

  it("claims a stop command while a direct operation is still in flight", async () => {
    const store = new MemoryMessagingStore();
    store.seed(
      job({
        id: "slow-direct",
        inputKind: "direct_link",
        phase: "direct_pending",
        text: "https://115.com/s/slow",
      }),
    );
    store.seed(job({ id: "query-during-direct", text: "帮助" }));
    let release: (() => void) | undefined;
    const fixture = runtimeFixture({
      store,
      recoverableIds: ["slow-direct"],
      direct: async (target) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        await store.update(target.accountId, target.id, { phase: "completed" });
        return {
          phase: "completed",
          text: "直转完成",
          result: { kind: "direct_link_result", text: "直转完成" },
        };
      },
    });
    const command = fixture.runtime.commandProcessor.handle.bind(fixture.runtime.commandProcessor);
    const handle = vi.fn(command);
    fixture.runtime.commandProcessor = { handle };
    const worker = createMessagingWorker(fixture.runtime);
    const ticking = worker.tick();

    try {
      await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(1));
      expect(store.require("query-during-direct").sendStatus).toBe("sent");
    } finally {
      release?.();
      await ticking;
      worker.stop();
    }
  });

  it("does not resend an unchanged pending direct stage on every poll", async () => {
    const store = new MemoryMessagingStore();
    store.seed(
      job({
        id: "pending-direct",
        inputKind: "direct_link",
        phase: "direct_pending",
        text: "https://115.com/s/pending",
      }),
    );
    const fixture = runtimeFixture({
      store,
      recoverableIds: ["pending-direct"],
      direct: async (target) => {
        const result = {
          kind: "direct_link_result",
          stage: "transferring",
          text: "转存仍在进行，等待网盘回执。",
        };
        await store.update(target.accountId, target.id, {
          phase: "transferring",
          result,
        });
        return { phase: "transferring", result, text: result.text };
      },
    });
    const worker = createMessagingWorker(fixture.runtime);

    await worker.tick();
    await vi.waitFor(() => expect(fixture.sends).toHaveLength(1));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await worker.tick();
    await vi.waitFor(() => expect(fixture.processDirect).toHaveBeenCalledTimes(2));

    expect(fixture.sends).toHaveLength(1);
    expect(store.require("pending-direct").sendStatus).toBe("sent");
    worker.stop();
  });
});

describe("messaging worker stability and connection health", () => {
  it("logs startup status including poll interval, connection counts, and enabled platforms", async () => {
    vi.useFakeTimers();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const fixture = runtimeFixture({
      connections: [
        connection,
        { ...connection, id: "connection-tg", platform: "telegram", enabled: false },
      ],
    });

    try {
      startMessagingWorker({ runtimeFactory: async () => fixture.runtime, pollMs: 1_500 });
      await vi.advanceTimersByTimeAsync(0);

      const logs = logSpy.mock.calls.map((args) => args.join(" "));
      expect(logs.some((line) => line.includes("1500ms") && line.includes("已启动"))).toBe(true);
      expect(
        logs.some(
          (line) =>
            line.includes("总连接数 2") &&
            line.includes("已启用 1") &&
            line.includes("weixin") &&
            line.includes("1500ms"),
        ),
      ).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("records sanitized error logs and health state when transport.start rejects", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const fixture = runtimeFixture();
    fixture.runtime.transportFor = () => ({
      start: async () => {
        throw new Error("upstream failed using token secret-token");
      },
      send: async () => undefined,
    });
    const worker = createMessagingWorker(fixture.runtime);

    try {
      await worker.tick();
      await vi.waitFor(() => {
        const health = getMessagingConnectionHealth(connection.accountId, connection.id);
        expect(health?.status).toBe("error");
      });

      const health = getMessagingConnectionHealth(connection.accountId, connection.id);
      expect(health).toMatchObject({
        accountId: connection.accountId,
        connectionId: connection.id,
        platform: "weixin",
        status: "error",
        lastError: "upstream failed using token [redacted]",
        pausedUntilRelogin: false,
      });

      const errorOutput = errorSpy.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(errorOutput).toContain("weixin");
      expect(errorOutput).toContain(connection.id);
      expect(errorOutput).toContain("[redacted]");
      expect(errorOutput).not.toContain("secret-token");
    } finally {
      worker.stop();
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("pauses polling on -14 WeixinReloginRequiredError, deduplicates notification, and resumes after credential change", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const appendNotification = vi.fn<NonNullable<MessagingWorkerRuntime["appendNotification"]>>(
      async () => true,
    );
    let currentConnections: MessagingConnection[] = [{ ...connection }];
    let startCalls = 0;
    const fixture = runtimeFixture();
    fixture.runtime.loadConnections = async () => currentConnections;
    fixture.runtime.appendNotification = appendNotification;
    fixture.runtime.transportFor = () => ({
      start: async (owner, _sink, signal) => {
        startCalls += 1;
        if (owner.credentials.token === "secret-token") {
          throw new WeixinReloginRequiredError();
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      send: async () => undefined,
    });

    const worker = createMessagingWorker(fixture.runtime);

    try {
      await worker.tick();
      await vi.waitFor(() => {
        expect(getMessagingConnectionHealth(connection.accountId, connection.id)?.status).toBe(
          "relogin_required",
        );
      });

      expect(startCalls).toBe(1);
      expect(appendNotification).toHaveBeenCalledTimes(1);
      expect(appendNotification.mock.calls[0]?.[0]).toMatchObject({
        accountId: connection.accountId,
        notification: {
          kind: "messaging_relogin_required",
          title: "微信机器人会话已过期",
        },
      });
      expect(getMessagingConnectionHealthList(connection.accountId)).toEqual([
        expect.objectContaining({
          connectionId: connection.id,
          platform: "weixin",
          status: "relogin_required",
          lastError: "会话已过期，需重新扫码",
          pausedUntilRelogin: true,
        }),
      ]);

      // Subsequent ticks must not restart polling while credentials remain unchanged.
      await worker.tick();
      await worker.tick();
      expect(startCalls).toBe(1);
      expect(appendNotification).toHaveBeenCalledTimes(1);

      // Re-scanning updates credentials -> pause lifts and polling resumes.
      currentConnections = [{ ...connection, credentials: { token: "fresh-token-2" } }];
      await worker.tick();
      expect(startCalls).toBe(2);
      expect(getMessagingConnectionHealth(connection.accountId, connection.id)).toMatchObject({
        status: "running",
        pausedUntilRelogin: false,
      });
      expect(getMessagingConnectionHealth(connection.accountId, connection.id)?.lastError).toBeUndefined();
    } finally {
      worker.stop();
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("updates lastHeartbeatAt, lastMessageAt on accept, and marks stopped on disable or worker stop", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let currentConnections: MessagingConnection[] = [{ ...connection }];
    const fixture = runtimeFixture();
    fixture.runtime.loadConnections = async () => currentConnections;
    const worker = createMessagingWorker(fixture.runtime);

    try {
      await worker.tick();
      const receiver = fixture.starts[0];
      expect(receiver).toBeDefined();

      await receiver!.sink.accept(
        [
          {
            connectionId: connection.id,
            platform: "weixin",
            botId: connection.botId,
            messageId: "msg-health-1",
            conversationId: "private-chat",
            senderId: connection.senderId,
            text: "你好",
            replyToken: "tok-1",
          },
        ],
        "cursor-next",
      );

      expect(getMessagingConnectionHealth(connection.accountId, connection.id)).toMatchObject({
        status: "running",
        lastHeartbeatAt: NOW,
        lastMessageAt: NOW,
        pausedUntilRelogin: false,
      });

      currentConnections = [{ ...connection, enabled: false }];
      await worker.tick();
      expect(getMessagingConnectionHealth(connection.accountId, connection.id)).toMatchObject({
        status: "stopped",
        lastHeartbeatAt: NOW,
        lastMessageAt: NOW,
      });

      currentConnections = [{ ...connection, enabled: true }];
      await worker.tick();
      expect(getMessagingConnectionHealth(connection.accountId, connection.id)?.status).toBe("running");

      worker.stop();
      expect(getMessagingConnectionHealth(connection.accountId, connection.id)?.status).toBe("stopped");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("redacts overlapping prefix credentials without leaking suffixes, keeps baseUrl/short error codes intact, and redacts kv secrets without connection context", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const prefixConnection: MessagingConnection = {
      ...connection,
      id: "connection-prefix",
      credentials: {
        shortCode: "1",
        userId: "wx_user",
        token: "wx_user_real_secret_token_999",
        baseUrl: "https://ilinkai.weixin.qq.com",
      },
    };
    const fixture = runtimeFixture({
      connections: [prefixConnection],
    });
    fixture.runtime.transportFor = () => ({
      start: async () => {
        throw new Error(
          "auth failed (-14) for wx_user_real_secret_token_999 at https://ilinkai.weixin.qq.com",
        );
      },
      send: async () => undefined,
    });
    const worker = createMessagingWorker(fixture.runtime);

    try {
      await worker.tick();
      await vi.waitFor(() => {
        expect(getMessagingConnectionHealth(prefixConnection.accountId, prefixConnection.id)?.status).toBe(
          "error",
        );
      });

      const health = getMessagingConnectionHealth(prefixConnection.accountId, prefixConnection.id);
      expect(health?.lastError).toBe(
        "auth failed (-14) for [redacted] at https://ilinkai.weixin.qq.com",
      );
      expect(health?.lastError).not.toContain("_real_secret_token_999");
      expect(health?.lastError).toContain("-14");

      const connErrorOutput = errorSpy.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(connErrorOutput).not.toContain("wx_user_real_secret_token_999");
      expect(connErrorOutput).not.toContain("_real_secret_token_999");

      errorSpy.mockClear();
      startMessagingWorker({
        pollMs: 1_000,
        runtimeFactory: async () => {
          throw new Error(
            "DB dump leaked token=raw_secret_val_999 appSecret=feishu_sec_888 app_secret: sec_777 password=\"p@ss1\" cookie='sid=abc'",
          );
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      const noCtxErrorOutput = errorSpy.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(noCtxErrorOutput).toContain("token=[redacted]");
      expect(noCtxErrorOutput).toContain("appSecret=[redacted]");
      expect(noCtxErrorOutput).toContain("app_secret=[redacted]");
      expect(noCtxErrorOutput).toContain("password=[redacted]");
      expect(noCtxErrorOutput).toContain("cookie=[redacted]");
      expect(noCtxErrorOutput).not.toContain("raw_secret_val_999");
      expect(noCtxErrorOutput).not.toContain("feishu_sec_888");
      expect(noCtxErrorOutput).not.toContain("sec_777");
      expect(noCtxErrorOutput).not.toContain("p@ss1");
      expect(noCtxErrorOutput).not.toContain("sid=abc");
    } finally {
      worker.stop();
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("blocks outbound sendReply without calling transport.send or duplicating logs/alerts while pausedRelogin is active", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const appendNotification = vi.fn<NonNullable<MessagingWorkerRuntime["appendNotification"]>>(
      async () => true,
    );
    const store = new MemoryMessagingStore();
    const pendingIds: string[] = [];
    const fixture = runtimeFixture({
      store,
      connections: [connection],
    });
    fixture.runtime.appendNotification = appendNotification;
    fixture.runtime.listRecoverableJobIds = async () =>
      pendingIds.map((id) => ({ accountId: connection.accountId, id }));
    fixture.runtime.transportFor = () => ({
      start: async () => {
        throw new WeixinReloginRequiredError();
      },
      send: async (owner, reply) => {
        fixture.sends.push({ connection: owner, reply });
      },
    });
    const worker = createMessagingWorker(fixture.runtime);

    try {
      await worker.tick();
      await vi.waitFor(() => {
        expect(getMessagingConnectionHealth(connection.accountId, connection.id)?.status).toBe(
          "relogin_required",
        );
      });
      expect(appendNotification).toHaveBeenCalledTimes(1);
      const initialErrorLogs = errorSpy.mock.calls.length;
      expect(initialErrorLogs).toBe(1);

      store.seed(
        job({
          id: "pending-after-relogin",
          phase: "completed",
          sendStatus: "pending",
          result: { kind: "help", text: "待补发的回复" },
        }),
      );
      store.seed(
        job({
          id: "queued-command-after-relogin",
          text: "帮助",
        }),
      );
      pendingIds.push("pending-after-relogin");

      await worker.tick();

      expect(fixture.sends).toHaveLength(0);
      expect(appendNotification).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls.length).toBe(initialErrorLogs);
      expect(store.require("pending-after-relogin")).toMatchObject({
        sendStatus: "failed",
        error: "会话已过期，需重新扫码",
      });
      expect(store.require("queued-command-after-relogin")).toMatchObject({
        phase: "completed",
        sendStatus: "failed",
        error: "会话已过期，需重新扫码",
      });
      expect(getMessagingConnectionHealth(connection.accountId, connection.id)).toMatchObject({
        status: "relogin_required",
        lastError: "会话已过期，需重新扫码",
        pausedUntilRelogin: true,
      });
    } finally {
      worker.stop();
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});

describe("messaging worker M3 assistant integration", () => {
  it("routes callbackData, numeric selection, and direct links directly to commandProcessor without calling assistantTurn, and handles clear session commands", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const store = new MemoryMessagingStore();
    store.seed(
      job({
        id: "pending-menu",
        phase: "pending_selection",
        candidates: [{ kind: "title", value: "tmdb_tv_1", label: "剧集 A" }],
      }),
    );
    store.seed(job({ id: "cb-job", text: "", callbackData: "msg:pending-menu:0" }));
    store.seed(job({ id: "num-job", text: "1" }));
    store.seed(job({ id: "link-job", text: "帮我转存 https://115.com/s/sw123456" }));
    store.seed(job({ id: "clear-job", text: "清空对话" }));

    const fixture = runtimeFixture({ store });
    const commandHandle = vi.fn(async (target: MessagingJob) => ({
      conversationId: target.conversationId,
      text: `命令直走:${target.id}`,
    }));
    const runAssistantTurnMock = vi.fn(async () => ({
      reply: "不应触发",
      usedFallback: false,
      sessionId: "sess-1",
      toolCallsCount: 0,
      toolReceipts: [],
    }));
    const clearAssistantSessionMock = vi.fn(async () => undefined);

    fixture.runtime.commandProcessor = { handle: commandHandle };
    fixture.runtime.runAssistantTurn = runAssistantTurnMock;
    fixture.runtime.clearAssistantSession = clearAssistantSessionMock;

    const worker = createMessagingWorker(fixture.runtime);
    try {
      await worker.tick();

      expect(runAssistantTurnMock).not.toHaveBeenCalled();
      expect(commandHandle).toHaveBeenCalledTimes(3);
      expect(commandHandle.mock.calls.map((c) => c[0].id)).toEqual([
        "cb-job",
        "link-job",
        "num-job",
      ]);
      expect(clearAssistantSessionMock).toHaveBeenCalledTimes(1);
      expect(clearAssistantSessionMock).toHaveBeenCalledWith({
        accountId: connection.accountId,
        channel: "weixin",
        conversationId: "private-chat",
      });
      expect(store.require("clear-job")).toMatchObject({
        phase: "completed",
        sendStatus: "sent",
        result: { kind: "assistant_cleared" },
      });
    } finally {
      worker.stop();
      logSpy.mockRestore();
    }
  });

  it("routes natural language messages through assistantTurn and formats replies per platform", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const store = new MemoryMessagingStore();
    store.seed(job({ id: "nl-job", text: "帮我查一下最近在追的剧缺哪些集" }));

    const fixture = runtimeFixture({ store });
    const runAssistantTurnMock = vi.fn(async () => ({
      reply: [
        "### 在追剧集缺集统计",
        "",
        "| 剧名 | 缺失集 |",
        "| --- | --- |",
        "| **黑镜** | 第 3 集 |",
        "",
        "```text",
        "1. 黑镜 第7季 缺第3集",
        "```",
        "- 可回复 [剧集详情](https://example.com/show/1)",
      ].join("\n"),
      usedFallback: false,
      sessionId: "sess-nl-1",
      toolCallsCount: 2,
      toolReceipts: [{ toolName: "query_library", summary: "查询库内 1 部缺集", isWrite: false, ok: true }],
    }));
    fixture.runtime.runAssistantTurn = runAssistantTurnMock;

    const worker = createMessagingWorker(fixture.runtime);
    try {
      await worker.tick();

      expect(runAssistantTurnMock).toHaveBeenCalledTimes(1);
      expect(runAssistantTurnMock).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: connection.accountId,
          channel: "weixin",
          conversationId: "private-chat",
          text: "帮我查一下最近在追的剧缺哪些集",
        }),
      );
      expect(fixture.sends).toHaveLength(1);
      const sentText = fixture.sends[0]!.reply.text;
      expect(sentText).not.toContain("###");
      expect(sentText).not.toContain("**");
      expect(sentText).not.toContain("```");
      expect(sentText).not.toContain("| --- |");
      expect(sentText).toContain("在追剧集缺集统计");
      expect(sentText).toContain("黑镜 · 第 3 集");
      expect(sentText).toContain("1. 黑镜 第7季 缺第3集");
      expect(sentText).toContain("• 可回复 剧集详情 (https://example.com/show/1)");
      expect(store.require("nl-job")).toMatchObject({
        phase: "completed",
        sendStatus: "sent",
        result: {
          kind: "assistant_reply",
          sessionId: "sess-nl-1",
          toolCallsCount: 2,
          usedFallback: false,
        },
      });

      // 校验渠道长度上限约束
      const longBody = "第一行测试内容\n".repeat(400);
      expect(formatAssistantReplyForPlatform(longBody, "weixin").length).toBeLessThanOrEqual(1800);
      expect(formatAssistantReplyForPlatform(longBody, "telegram").length).toBeLessThanOrEqual(4096);

      // 校验代码块内部标识符不被剥离，正文单/三重星号斜体被剥离且数学乘号不受影响
      const mdWithCodeBlock = [
        "这是 ***三重强调***、**粗体** 与 *单星号斜体*，数学运算 2 * 3 * 4 保持不变。",
        "* 列表项中的 *斜体词* 也应正确清理",
        "```ts",
        "const __init__ = '/app';",
        "const boldLike = '**keep_me**';",
        "const italicLike = '*keep_italic*';",
        "```",
        "行内代码 `__keep_inline__` 与 `*inline*` 也应完整保留。",
      ].join("\n");
      const formattedCodeReply = formatAssistantReplyForPlatform(mdWithCodeBlock, "feishu");
      expect(formattedCodeReply).not.toContain("```");
      expect(formattedCodeReply).toContain("这是 三重强调、粗体 与 单星号斜体，数学运算 2 * 3 * 4 保持不变。");
      expect(formattedCodeReply).toContain("• 列表项中的 斜体词 也应正确清理");
      expect(formattedCodeReply).toContain("const __init__ = '/app';");
      expect(formattedCodeReply).toContain("const boldLike = '**keep_me**';");
      expect(formattedCodeReply).toContain("const italicLike = '*keep_italic*';");
      expect(formattedCodeReply).toContain("行内代码 __keep_inline__ 与 *inline* 也应完整保留。");
    } finally {
      worker.stop();
      logSpy.mockRestore();
    }
  });

  it("sends Weixin immediate ack before final reply without mutating job sendStatus prematurely, and handles ack errors safely", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = new MemoryMessagingStore();
    store.latestTokens.set("private-chat", "ctx-token-fresh");
    store.seed(job({ id: "wx-ack-job", text: "帮我同步豆瓣想看" }));

    const fixture = runtimeFixture({ store });
    let statusDuringTurn: string | undefined;
    fixture.runtime.runAssistantTurn = vi.fn(async (input) => {
      await input.onImmediateAck?.("收到，正在为您处理，请稍候…");
      statusDuringTurn = store.require("wx-ack-job").sendStatus;
      return {
        reply: "豆瓣想看同步完成，新增入队 2 部。",
        usedFallback: false,
        sessionId: "sess-wx-1",
        toolCallsCount: 1,
        toolReceipts: [{ toolName: "sync_douban_wish", summary: "同步完成", isWrite: true, ok: true }],
      };
    });

    const worker = createMessagingWorker(fixture.runtime);
    try {
      await worker.tick();

      // 发出即时确认时绝不可提前写为 sent
      expect(statusDuringTurn).toBe("not_applicable");
      expect(fixture.sends).toHaveLength(2);
      expect(fixture.sends[0]?.reply).toEqual({
        conversationId: "private-chat",
        text: "收到，正在为您处理，请稍候…",
        replyToken: "ctx-token-fresh",
      });
      expect(fixture.sends[1]?.reply).toEqual({
        conversationId: "private-chat",
        text: "豆瓣想看同步完成，新增入队 2 部。",
        replyToken: "ctx-token-fresh",
      });
      expect(store.require("wx-ack-job")).toMatchObject({
        phase: "completed",
        sendStatus: "sent",
        result: {
          kind: "assistant_reply",
          text: "豆瓣想看同步完成，新增入队 2 部。",
        },
      });
    } finally {
      worker.stop();
      warnSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("pauses polling and blocks final send when Weixin immediate ack triggers -14 relogin error", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const store = new MemoryMessagingStore();
    store.latestTokens.set("private-chat", "ctx-token-expired");
    store.seed(job({ id: "wx-ack-relogin-job", text: "查一下系统状态" }));

    const fixture = runtimeFixture({ store });
    fixture.runtime.transportFor = () => ({
      start: async (_owner, _sink, signal) => {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      send: async (owner, reply) => {
        fixture.sends.push({ connection: owner, reply });
        throw new WeixinReloginRequiredError();
      },
    });
    fixture.runtime.runAssistantTurn = vi.fn(async (input) => {
      await input.onImmediateAck?.("收到，正在为您处理，请稍候…");
      return {
        reply: "系统运行正常。",
        usedFallback: false,
        sessionId: "sess-wx-relogin",
        toolCallsCount: 1,
        toolReceipts: [],
      };
    });

    const worker = createMessagingWorker(fixture.runtime);
    try {
      await worker.tick();

      // 仅尝试发送了即时确认；触发 -14 后最终主回复被 pausedRelogin 拦截，不再调用 transport.send
      expect(fixture.sends).toHaveLength(1);
      expect(getMessagingConnectionHealth(connection.accountId, connection.id)).toMatchObject({
        status: "relogin_required",
        pausedUntilRelogin: true,
      });
      expect(store.require("wx-ack-relogin-job")).toMatchObject({
        phase: "completed",
        sendStatus: "failed",
        error: "会话已过期，需重新扫码",
      });
    } finally {
      worker.stop();
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("falls back seamlessly to MessagingCommandProcessor and preserves interactive choices when assistant degrades or throws", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const store = new MemoryMessagingStore();
    const feishuConn: MessagingConnection = {
      ...connection,
      id: "connection-feishu",
      platform: "feishu",
      credentials: { appId: "cli_1", appSecret: "sec_1" },
    };
    store.seed(
      job({
        id: "fallback-choices-job",
        connectionId: feishuConn.id,
        platform: "feishu",
        text: "我想看 流人",
      }),
    );
    store.seed(
      job({
        id: "throw-fallback-job",
        connectionId: feishuConn.id,
        platform: "feishu",
        text: "我想看 沙丘",
      }),
    );

    const fixture = runtimeFixture({ store, connections: [feishuConn] });
    fixture.runtime.commandProcessor = {
      handle: vi.fn(async (target) => ({
        conversationId: target.conversationId,
        text: `规则菜单:${target.text}`,
        choices: [
          { label: "流人 (2022)", value: `msg:${target.id}:0` },
          { label: "流人 第一季", value: `msg:${target.id}:1` },
        ],
      })),
    };
    fixture.runtime.runAssistantTurn = vi.fn(async (input) => {
      if (input.text.includes("流人")) {
        const fallbackText = (await input.fallbackHandle?.()) ?? "";
        return {
          reply: fallbackText,
          usedFallback: true,
          sessionId: "fallback-sess",
          toolCallsCount: 0,
          toolReceipts: [],
        };
      }
      throw new Error("assistant unavailable");
    });

    const worker = createMessagingWorker(fixture.runtime);
    try {
      await worker.tick();

      expect(fixture.sends).toHaveLength(2);
      expect(fixture.sends[0]?.reply).toEqual({
        conversationId: "private-chat",
        text: "规则菜单:我想看 流人",
        choices: [
          { label: "流人 (2022)", value: "msg:fallback-choices-job:0" },
          { label: "流人 第一季", value: "msg:fallback-choices-job:1" },
        ],
      });
      expect(fixture.sends[1]?.reply).toEqual({
        conversationId: "private-chat",
        text: "规则菜单:我想看 沙丘",
        choices: [
          { label: "流人 (2022)", value: "msg:throw-fallback-job:0" },
          { label: "流人 第一季", value: "msg:throw-fallback-job:1" },
        ],
      });
    } finally {
      worker.stop();
      logSpy.mockRestore();
    }
  });

  it("does not pollute assistant session history across worker retries when fallback processor throws", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { runAssistantTurn } = await import("../assistant/assistant-agent");
    const { AssistantSessionStore, InMemoryAssistantSessionPersistence } = await import(
      "../assistant/session-store"
    );

    const sessionStore = new AssistantSessionStore({
      persistence: new InMemoryAssistantSessionPersistence(),
    });
    const fakeRepo = {
      getSetting: vi.fn(async () => null),
      getAccountSetting: vi.fn(async () => null),
      listConnectedStorages: vi.fn(async () => []),
      listAgentMemories: vi.fn(async () => []),
      listTrackedSeasonStates: vi.fn(async () => []),
      listActiveWorkflowRuns: vi.fn(async () => []),
      getAccountById: vi.fn(async () => null),
    } as unknown as WorkflowRepository;

    const store = new MemoryMessagingStore();
    store.seed(job({ id: "retry-fallback-job", text: "帮我查任务" }));

    let attempts = 0;
    const fixture = runtimeFixture({ store });
    fixture.runtime.commandProcessor = {
      handle: vi.fn(async (target) => {
        attempts += 1;
        if (attempts <= 2) {
          throw new Error("transient_db_timeout");
        }
        await store.saveResult(
          target.accountId,
          target.id,
          {
            phase: "completed",
            result: { kind: "help", text: "重试恢复成功" },
            error: null,
            sendStatus: "pending",
          },
          NOW,
        );
        return {
          conversationId: target.conversationId,
          text: "重试恢复成功",
        };
      }),
    };
    fixture.runtime.runAssistantTurn = (input) =>
      runAssistantTurn(input, {
        sessionStore,
        repository: fakeRepo,
        env: { NODE_ENV: "test", MEDIA_TRACK_AGENT_ADAPTER: "fake" },
      });

    const worker = createMessagingWorker(fixture.runtime);
    try {
      await worker.tick();
      expect(store.require("retry-fallback-job")).toMatchObject({
        phase: "running",
        error: "transient_db_timeout",
      });

      // 模拟队列重新投递重试（第 2 次仍失败）
      await store.update(connection.accountId, "retry-fallback-job", { phase: "received" });
      await worker.tick();
      expect(store.require("retry-fallback-job")).toMatchObject({
        phase: "running",
        error: "transient_db_timeout",
      });

      const historyBeforeRecovery = await sessionStore.listHistory({
        accountId: connection.accountId,
        channel: connection.platform,
        conversationId: "private-chat",
      });
      expect(historyBeforeRecovery.sessionId).toBeNull();
      expect(historyBeforeRecovery.messages).toHaveLength(0);

      // 第 3 次重试恢复成功
      await store.update(connection.accountId, "retry-fallback-job", { phase: "received" });
      await worker.tick();
      expect(store.require("retry-fallback-job")).toMatchObject({
        phase: "completed",
        sendStatus: "sent",
      });
      expect(fixture.sends).toHaveLength(1);
      expect(fixture.sends[0]?.reply.text).toBe("重试恢复成功");

      const historyAfterRecovery = await sessionStore.listHistory({
        accountId: connection.accountId,
        channel: connection.platform,
        conversationId: "private-chat",
      });
      expect(historyAfterRecovery.messages).toHaveLength(2);
      expect(historyAfterRecovery.messages.map((m) => m.content)).toEqual([
        "帮我查任务",
        "重试恢复成功",
      ]);
    } finally {
      worker.stop();
      logSpy.mockRestore();
    }
  });
});
