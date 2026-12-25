import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pan115AuthError, type ConnectedStorage } from "@media-track/workflow";
import {
  InMemoryPan115LifeCursorStore,
  Pan115LifeRateLimitError,
  type Pan115LifePullResult,
} from "@media-track/workflow/pan115-life";
import {
  ensureStrmMountSentinel,
  type StrmEngineEntry,
  type StrmEngineMapping,
  type StrmStorePort,
} from "@media-track/workflow/strm";

const mockState = vi.hoisted(() => ({
  demoMode: false,
  updateHold: false,
}));

vi.mock("./demo-mode", async () => {
  const actual = await vi.importActual<typeof import("./demo-mode")>("./demo-mode");
  return {
    ...actual,
    isDemoMode: () => mockState.demoMode,
  };
});

vi.mock("./update-hold", () => ({
  isUpdateHoldActive: () => mockState.updateHold,
  whileInFlight: async <T>(fn: () => Promise<T>) => fn(),
}));

import {
  Pan115LifeRuntimeError,
  __resetPan115LifeRuntimeForTests,
  enablePan115LifeCalendar,
  getPan115LifeOverviewForAccount,
  resetPan115LifeCircuit,
  runPan115LifeWorkerTick,
  savePan115LifeSettingsForAccount,
  triggerPan115LifePollNow,
  type Pan115LifeRuntimeDeps,
} from "./pan115-life-runtime";

function createTestRepo(storages: ConnectedStorage[]) {
  const frozenCalls: Array<{ id: string; status: string; reason: string | null }> = [];
  const notifications: Array<{ accountId: string; title: string; kind: string }> = [];

  return {
    frozenCalls,
    notifications,
    repo: {
      listConnectedStorages: async (accountId: string) =>
        storages.filter((s) => s.accountId === accountId),
      setConnectedStorageStatus: async (
        id: string,
        status: "active" | "frozen",
        reason: string | null,
      ) => {
        frozenCalls.push({ id, status, reason });
        const target = storages.find((s) => s.id === id);
        if (target) {
          target.status = status;
        }
      },
      appendStandaloneNotification: async (input: {
        accountId: string;
        notification: { title: string; kind: string };
      }) => {
        notifications.push({
          accountId: input.accountId,
          title: input.notification.title,
          kind: input.notification.kind,
        });
        return true;
      },
      getAccountSetting: async () => null,
      getSetting: async () => null,
    },
  };
}

function make115Storage(overrides?: Partial<ConnectedStorage>): ConnectedStorage {
  return {
    id: "cs_115_1",
    accountId: "acct_alice",
    provider: "pan115",
    providerUid: "uid_115_1001",
    label: "主 115 网盘",
    payload: { cookie: "UID=secret_uid_999; CID=secret_cid; SEID=secret_seid" },
    status: "active",
    frozenReason: null,
    frozenAt: null,
    rootCid: "100",
    moviesCid: "200",
    tvCid: "300",
    animeCid: "400",
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  mockState.demoMode = false;
  mockState.updateHold = false;
  __resetPan115LifeRuntimeForTests();
  vi.stubEnv("MEDIA_TRACK_REHEARSAL", "0");
  vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", "1");
  vi.stubEnv("MEDIA_TRACK_PAN115_LIFE_AUTO_POLL", "1");
  vi.stubEnv("PAN115_COOKIE", "UID=env_cookie_forbidden; CID=env_cid; SEID=env_seid");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("pan115-life-runtime", () => {
  it("演练模式禁止回退 PAN115_COOKIE 且拦截所有写/触发操作，概览绝不泄露 Cookie", async () => {
    vi.stubEnv("MEDIA_TRACK_REHEARSAL", "1");
    const cursorStore = new InMemoryPan115LifeCursorStore();
    const storages = [make115Storage()];
    const { repo } = createTestRepo(storages);
    const clientSpy = vi.fn();

    const deps: Pan115LifeRuntimeDeps = {
      cursorStore,
      pool: null,
      repository: repo,
      watchedRoots: { strmMappings: [], scanConfigs: [], acquisitionTargetRootIds: [] },
      createClient: () => {
        clientSpy();
        throw new Error("演练模式严禁创建客户端发起请求");
      },
    };

    const overview = await getPan115LifeOverviewForAccount("acct_alice", deps);
    expect(overview.rehearsalMode).toBe(true);
    expect(overview.items).toHaveLength(1);
    expect(overview.items[0]!.connectedStorageId).toBe("cs_115_1");
    expect(JSON.stringify(overview)).not.toContain("secret_uid_999");
    expect(JSON.stringify(overview)).not.toContain("env_cookie_forbidden");

    await expect(
      savePan115LifeSettingsForAccount(
        "acct_alice",
        { connectedStorageId: "cs_115_1", enabled: true },
        deps,
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      triggerPan115LifePollNow("acct_alice", { connectedStorageId: "cs_115_1" }, deps),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      resetPan115LifeCircuit("acct_alice", "cs_115_1", deps),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      enablePan115LifeCalendar("acct_alice", "cs_115_1", deps),
    ).rejects.toMatchObject({ status: 403 });

    const tickRes = await runPan115LifeWorkerTick({ ...deps, now: new Date() });
    expect(tickRes).toEqual({ polledCount: 0, flushedCount: 0 });
    expect(clientSpy).not.toHaveBeenCalled();
  });

  it("非演练模式下即使设置 PAN115_COOKIE 环境变量，缺少 payload.cookie 时也绝不回退", async () => {
    const cursorStore = new InMemoryPan115LifeCursorStore();
    const storages = [make115Storage({ payload: {} })];
    const { repo } = createTestRepo(storages);
    const clientSpy = vi.fn();

    const deps: Pan115LifeRuntimeDeps = {
      cursorStore,
      pool: null,
      repository: repo,
      watchedRoots: { strmMappings: [], scanConfigs: [], acquisitionTargetRootIds: [] },
      createClient: () => {
        clientSpy();
        throw new Error("should not call client");
      },
    };

    await expect(
      triggerPan115LifePollNow("acct_alice", { connectedStorageId: "cs_115_1" }, deps),
    ).rejects.toMatchObject({ status: 400 });
    expect(clientSpy).not.toHaveBeenCalled();
  });

  it("严格防越权（IDOR）与非 115 网盘隔离，越权返回 404", async () => {
    const cursorStore = new InMemoryPan115LifeCursorStore();
    const storages = [
      make115Storage({ id: "cs_bob_115", accountId: "acct_bob" }),
      make115Storage({ id: "cs_alice_quark", accountId: "acct_alice", provider: "quark" }),
    ];
    const { repo } = createTestRepo(storages);
    const deps: Pan115LifeRuntimeDeps = { cursorStore, pool: null, repository: repo };

    await expect(
      savePan115LifeSettingsForAccount(
        "acct_alice",
        { connectedStorageId: "cs_bob_115", enabled: true },
        deps,
      ),
    ).rejects.toBeInstanceOf(Pan115LifeRuntimeError);

    await expect(
      savePan115LifeSettingsForAccount(
        "acct_alice",
        { connectedStorageId: "cs_bob_115", enabled: true },
        deps,
      ),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      triggerPan115LifePollNow("acct_alice", { connectedStorageId: "cs_alice_quark" }, deps),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      resetPan115LifeCircuit("acct_alice", "cs_bob_115", deps),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("同一 providerUid / connectedStorageId 进程内严格单飞互斥，绝不并发拉取", async () => {
    const cursorStore = new InMemoryPan115LifeCursorStore();
    const storages = [make115Storage()];
    const { repo } = createTestRepo(storages);

    let activeCalls = 0;
    let maxConcurrent = 0;
    let totalPulls = 0;
    let resolvePull!: (value: Pan115LifePullResult) => void;
    const gatePromise = new Promise<Pan115LifePullResult>((resolve) => {
      resolvePull = resolve;
    });

    await savePan115LifeSettingsForAccount(
      "acct_alice",
      { connectedStorageId: "cs_115_1", enabled: true, pollIntervalSeconds: 30 },
      { cursorStore, pool: null, repository: repo, watchedRoots: { strmMappings: [], scanConfigs: [], acquisitionTargetRootIds: [] } },
    );

    const deps: Pan115LifeRuntimeDeps = {
      cursorStore,
      pool: null,
      repository: repo,
      watchedRoots: { strmMappings: [], scanConfigs: [], acquisitionTargetRootIds: [] },
      createClient: () => ({
        ensureLifeCalendarEnabled: async () => ({ ok: true, message: "ok" }),
        getDirectoryAncestors: async () => [],
        pullEvents: async () => {
          totalPulls += 1;
          activeCalls += 1;
          maxConcurrent = Math.max(maxConcurrent, activeCalls);
          try {
            return await gatePromise;
          } finally {
            activeCalls -= 1;
          }
        },
      }),
    };

    // 并发发起两路手动同步 + 一轮后台 worker tick
    const p1 = triggerPan115LifePollNow("acct_alice", { connectedStorageId: "cs_115_1" }, deps);
    const p2 = triggerPan115LifePollNow("acct_alice", { connectedStorageId: "cs_115_1" }, deps);

    // 等一微任务确保 p1 已进入 pullEvents 占用单飞锁
    await Promise.resolve();
    const workerTick = await runPan115LifeWorkerTick({ ...deps, now: new Date() });
    expect(workerTick.polledCount).toBe(0);

    resolvePull({
      baselineOnly: true,
      events: [],
      latestEventId: "9000000000000000100",
      latestEventTime: 1735000000,
      rawEventCount: 1,
      pagesFetched: 1,
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(totalPulls).toBe(1);
    expect(maxConcurrent).toBe(1);
  });

  it("遇到 990001 (Pan115AuthError) 冻结网盘与游标，重绑恢复 active 后自动重置为 closed 且保持 enabled=false", async () => {
    const cursorStore = new InMemoryPan115LifeCursorStore();
    const storage = make115Storage();
    const storages = [storage];
    const { repo, frozenCalls, notifications } = createTestRepo(storages);

    await savePan115LifeSettingsForAccount(
      "acct_alice",
      { connectedStorageId: "cs_115_1", enabled: true },
      { cursorStore, pool: null, repository: repo, watchedRoots: { strmMappings: [], scanConfigs: [], acquisitionTargetRootIds: [] } },
    );

    const deps: Pan115LifeRuntimeDeps = {
      cursorStore,
      pool: null,
      repository: repo,
      watchedRoots: { strmMappings: [], scanConfigs: [], acquisitionTargetRootIds: [] },
      createClient: () => ({
        ensureLifeCalendarEnabled: async () => ({ ok: true, message: "ok" }),
        getDirectoryAncestors: async () => [],
        pullEvents: async () => {
          throw new Pan115AuthError("登录超时 UID=secret_uid_999", 990001);
        },
      }),
    };

    const failRes = await triggerPan115LifePollNow(
      "acct_alice",
      { connectedStorageId: "cs_115_1" },
      deps,
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.item.cursor.circuitState).toBe("auth_failed");
    expect(failRes.item.cursor.enabled).toBe(false);
    expect(JSON.stringify(failRes)).not.toContain("secret_uid_999");
    expect(frozenCalls).toHaveLength(1);
    expect(frozenCalls[0]?.status).toBe("frozen");
    expect(notifications.some((n) => n.kind === "pan115_life_auth_failed")).toBe(true);

    // 模拟用户在设置页重新扫码绑定恢复 active 新 Cookie
    storage.status = "active";
    storage.payload = { cookie: "UID=fresh_uid_2000; CID=fresh_cid; SEID=fresh_seid" };

    const afterRebind = await getPan115LifeOverviewForAccount("acct_alice", deps);
    expect(afterRebind.items[0]!.storageStatus).toBe("active");
    expect(afterRebind.items[0]!.cursor.circuitState).toBe("closed");
    expect(afterRebind.items[0]!.cursor.enabled).toBe(false);
    expect(JSON.stringify(afterRebind)).not.toContain("fresh_uid_2000");
  });

  it("405 连续限流 5 次进入 paused 自动暂停并通知，支持 resetPan115LifeCircuit 手动解除", async () => {
    const cursorStore = new InMemoryPan115LifeCursorStore();
    const storages = [make115Storage()];
    const { repo, notifications } = createTestRepo(storages);

    await savePan115LifeSettingsForAccount(
      "acct_alice",
      { connectedStorageId: "cs_115_1", enabled: true },
      { cursorStore, pool: null, repository: repo, watchedRoots: { strmMappings: [], scanConfigs: [], acquisitionTargetRootIds: [] } },
    );

    const deps: Pan115LifeRuntimeDeps = {
      cursorStore,
      pool: null,
      repository: repo,
      watchedRoots: { strmMappings: [], scanConfigs: [], acquisitionTargetRootIds: [] },
      createClient: () => ({
        ensureLifeCalendarEnabled: async () => ({ ok: true, message: "ok" }),
        getDirectoryAncestors: async () => [],
        pullEvents: async () => {
          throw new Pan115LifeRateLimitError(405, "Method Not Allowed UID=secret_uid_999");
        },
      }),
    };

    for (let i = 1; i <= 4; i += 1) {
      const r = await triggerPan115LifePollNow("acct_alice", { connectedStorageId: "cs_115_1" }, deps);
      expect(r.ok).toBe(false);
      expect(r.item.cursor.circuitState).toBe("cooldown");
      expect(r.item.cursor.consecutive405Count).toBe(i);
    }

    const r5 = await triggerPan115LifePollNow("acct_alice", { connectedStorageId: "cs_115_1" }, deps);
    expect(r5.ok).toBe(false);
    expect(r5.item.cursor.circuitState).toBe("paused");
    expect(r5.item.cursor.enabled).toBe(false);
    expect(notifications.some((n) => n.kind === "pan115_life_circuit_paused")).toBe(true);
    expect(JSON.stringify(r5)).not.toContain("secret_uid_999");

    const resetItem = await resetPan115LifeCircuit("acct_alice", "cs_115_1", deps);
    expect(resetItem.cursor.circuitState).toBe("closed");
    expect(resetItem.cursor.consecutive405Count).toBe(0);
    expect(resetItem.cursor.enabled).toBe(false);
  });

  it("MEDIA_TRACK_PAN115_LIFE_AUTO_POLL=0 时跳过自动轮询，演示模式禁止一切写操作与 tick", async () => {
    vi.stubEnv("MEDIA_TRACK_PAN115_LIFE_AUTO_POLL", "0");
    const cursorStore = new InMemoryPan115LifeCursorStore();
    const storages = [make115Storage()];
    const { repo } = createTestRepo(storages);
    const pullSpy = vi.fn();

    await savePan115LifeSettingsForAccount(
      "acct_alice",
      { connectedStorageId: "cs_115_1", enabled: true },
      { cursorStore, pool: null, repository: repo, watchedRoots: { strmMappings: [], scanConfigs: [], acquisitionTargetRootIds: [] } },
    );

    const deps: Pan115LifeRuntimeDeps = {
      cursorStore,
      pool: null,
      repository: repo,
      watchedRoots: { strmMappings: [], scanConfigs: [], acquisitionTargetRootIds: [] },
      createClient: () => ({
        ensureLifeCalendarEnabled: async () => ({ ok: true, message: "ok" }),
        getDirectoryAncestors: async () => [],
        pullEvents: async () => {
          pullSpy();
          return {
            baselineOnly: true,
            events: [],
            latestEventId: null,
            latestEventTime: 0,
            rawEventCount: 0,
            pagesFetched: 1,
          };
        },
      }),
    };

    const tickRes = await runPan115LifeWorkerTick({ ...deps, now: new Date() });
    expect(tickRes).toEqual({ polledCount: 0, flushedCount: 0 });
    expect(pullSpy).not.toHaveBeenCalled();

    mockState.demoMode = true;
    await expect(
      savePan115LifeSettingsForAccount(
        "acct_alice",
        { connectedStorageId: "cs_115_1", enabled: false },
        deps,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      triggerPan115LifePollNow("acct_alice", { connectedStorageId: "cs_115_1" }, deps),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("账号 A 手动拉取只冲刷自身目标盘，绝不提前冲刷账号 B 未到期桶且不受账号 B 刷新抛错影响", async () => {
    const tmpStrmRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pan115-life-rt-"));
    try {
      await ensureStrmMountSentinel(tmpStrmRoot);
      const cursorStore = new InMemoryPan115LifeCursorStore();
      const storageA = make115Storage({
        id: "cs_alice_115",
        accountId: "acct_alice",
        providerUid: "uid_alice",
        payload: { cookie: "UID=alice_uid; CID=c1; SEID=s1" },
      });
      const storageB = make115Storage({
        id: "cs_bob_115",
        accountId: "acct_bob",
        providerUid: "uid_bob",
        payload: { cookie: "UID=bob_uid; CID=c2; SEID=s2" },
      });
      const { repo } = createTestRepo([storageA, storageB]);

      let nowMs = Date.parse("2026-12-25T08:00:00.000Z");
      await savePan115LifeSettingsForAccount(
        "acct_bob",
        {
          connectedStorageId: "cs_bob_115",
          enabled: true,
          pollIntervalSeconds: 30,
          debounceSeconds: 60,
        },
        {
          cursorStore,
          pool: null,
          repository: repo,
          watchedRoots: { strmMappings: [], scanConfigs: [], acquisitionTargetRootIds: [] },
          now: () => new Date(nowMs),
        },
      );

      const bobMapping: StrmEngineMapping = {
        id: "map_bob_tv",
        accountId: "acct_bob",
        connectedStorageId: "cs_bob_115",
        storageLabel: "Bob 115",
        remoteRootId: "dir_bob_root",
        remoteRootPath: "/Bob剧集",
        openlistPath: "/115/Bob剧集",
        localSubpath: "bob_tv",
        embyPathPrefix: "/strm/bob_tv",
        mediaKind: "tv",
        copySubtitles: false,
        uploadScrapedToCloud: false,
        enabled: true,
      };
      const bobEntries = new Map<string, StrmEngineEntry>();
      let bobEntrySeq = 1;
      const bobStorePort: StrmStorePort = {
        async listEntriesByMapping(accountId, mappingId) {
          return [...bobEntries.values()].filter(
            (e) => e.accountId === accountId && e.mappingId === mappingId,
          );
        },
        async listActiveEntries(accountId) {
          return [...bobEntries.values()].filter(
            (e) => e.accountId === accountId && e.status === "active",
          );
        },
        async findEntryByLocalPath(accountId, localStrmPath) {
          return (
            [...bobEntries.values()].find(
              (e) =>
                e.accountId === accountId &&
                e.localStrmPath.toLowerCase() === localStrmPath.toLowerCase(),
            ) ?? null
          );
        },
        async findEntriesByIdentity() {
          return [];
        },
        async upsertEntry(input) {
          const saved: StrmEngineEntry = {
            id: `bob_ent_${bobEntrySeq++}`,
            accountId: input.accountId,
            mappingId: input.mappingId,
            connectedStorageId: input.connectedStorageId,
            remoteFileId: input.remoteFileId ?? null,
            remotePath: input.remotePath,
            openlistPath: input.openlistPath,
            localStrmPath: input.localStrmPath,
            status: input.status,
            strmHash: input.strmHash,
            lastSeenAt: input.lastSeenAt,
          };
          bobEntries.set(saved.id, saved);
          return saved;
        },
        async markEntriesStatus() {},
        async upsertConflict() {
          throw new Error("not used");
        },
        async listDeleteEvents() {
          return [];
        },
        async upsertDeleteEvent() {
          throw new Error("not used");
        },
        async updateDeleteEventStatus() {
          return null;
        },
      };

      const bobRefreshSpy = vi.fn(async () => {
        throw new Error("账号 B 媒体服务器刷新失败");
      });

      const bobDeps: Pan115LifeRuntimeDeps = {
        cursorStore,
        pool: null,
        repository: repo,
        watchedRoots: {
          strmMappings: [bobMapping],
          scanConfigs: [],
          acquisitionTargetRootIds: [],
        },
        strmContext: {
          strmRoot: tmpStrmRoot,
          settings: {
            accountId: "acct_bob",
            enabled: true,
            openlistBaseUrl: "http://127.0.0.1:5244",
            urlEncodingMode: "segment",
            cloudMissingAbortThresholdCount: 10,
            cloudMissingAbortThresholdRatio: 0.15,
            deleteSyncMode: "approval",
            deleteBatchFuseCount: 10,
            deleteDelaySeconds: 15,
          },
          mappings: [bobMapping],
          store: { deleteDirectoryIndexByMapping: async () => 0 },
          storePort: bobStorePort,
          openlistPort: {
            listDirectory: async () => ({
              items: [{ name: "BobShow.mkv", isDir: false, size: 1000, sign: "s" }],
              total: 1,
            }),
            downloadFile: async () => new Uint8Array(),
            uploadFile: async () => {},
            removeFiles: async () => {},
          },
        },
        libraryContext: null,
        refreshMediaServers: bobRefreshSpy,
        createClient: () => ({
          ensureLifeCalendarEnabled: async () => ({ ok: true, message: "ok" }),
          getDirectoryAncestors: async () => [
            { cid: "0", name: "根目录" },
            { cid: "dir_bob_root", name: "Bob剧集" },
          ],
          pullEvents: async () => ({
            baselineOnly: false,
            events: [
              {
                id: "8001",
                fileId: "file_bob_1",
                parentId: "dir_bob_root",
                fileName: "BobShow.mkv",
                isDirectory: false,
                fileSizeBytes: 1000,
                updateTime: 1735010000,
                typeCode: 2,
                actionKind: "create",
                sha1: null,
                pickCode: null,
              },
            ],
            latestEventId: "8001",
            latestEventTime: 1735010000,
            rawEventCount: 1,
            pagesFetched: 1,
          }),
        }),
      };

      // 1. 后台 tick 为账号 B 拉取到事件，进入 60s 防抖桶（未到期）
      const tickRes = await runPan115LifeWorkerTick({ ...bobDeps, now: new Date(nowMs) });
      expect(tickRes.polledCount).toBe(1);
      expect(bobRefreshSpy).not.toHaveBeenCalled();
      expect((await cursorStore.getCursor("acct_bob", "cs_bob_115"))?.lastEventId ?? null).toBeNull();

      // 2. 10 秒后，账号 A 手动触发同步：此时账号 B 仍未到期，且绑定会抛错的 refreshMediaServers
      nowMs += 10_000;
      const aliceScanQueued: string[] = [];
      const aliceDeps: Pan115LifeRuntimeDeps = {
        cursorStore,
        pool: null,
        repository: repo,
        watchedRoots: {
          strmMappings: [],
          scanConfigs: [
            {
              configId: "cfg_alice",
              scope: { accountId: "acct_alice", connectedStorageId: "cs_alice_115" },
              sourceRoots: [{ directoryId: "dir_alice_root", name: "Alice电影" }],
              movieTargetDirectoryId: null,
              tvTargetDirectoryId: null,
              mediaKind: "movie",
              dailyScheduleEnabled: false,
              dailyScheduleTime: null,
              dailyScheduleTimezone: "Asia/Shanghai",
              autoOrganize: false,
              autoAcquire: false,
              templates: {},
            },
          ],
          acquisitionTargetRootIds: [],
        },
        strmContext: null,
        libraryContext: {
          configurations: [],
          scanStore: {
            hasActiveTaskForConfiguration: async () => false,
            createAuthorizedSubdirTask: async (input) => {
              aliceScanQueued.push(input.taskId);
              return {
                taskId: input.taskId,
                scope: input.scope,
                configId: input.configuration.configId,
                status: "queued",
                directoriesDone: 0,
                filesDiscovered: 0,
                directoriesDiscovered: 1,
                failures: [],
                createdAt: input.now,
                updatedAt: input.now,
              };
            },
          },
        },
        refreshMediaServers: async () => {},
        now: () => new Date(nowMs),
        createClient: () => ({
          ensureLifeCalendarEnabled: async () => ({ ok: true, message: "ok" }),
          getDirectoryAncestors: async () => [
            { cid: "0", name: "根目录" },
            { cid: "dir_alice_root", name: "Alice电影" },
          ],
          pullEvents: async () => ({
            baselineOnly: false,
            events: [
              {
                id: "9001",
                fileId: "file_alice_1",
                parentId: "dir_alice_root",
                fileName: "AliceMovie.mkv",
                isDirectory: false,
                fileSizeBytes: 2000,
                updateTime: 1735010010,
                typeCode: 2,
                actionKind: "create",
                sha1: null,
                pickCode: null,
              },
            ],
            latestEventId: "9001",
            latestEventTime: 1735010010,
            rawEventCount: 1,
            pagesFetched: 1,
          }),
        }),
      };

      const aliceRes = await triggerPan115LifePollNow(
        "acct_alice",
        { connectedStorageId: "cs_alice_115" },
        aliceDeps,
      );
      expect(aliceRes.ok).toBe(true);
      expect(aliceRes.item.cursor.lastEventId).toBe("9001");
      expect(aliceScanQueued).toHaveLength(1);
      // 账号 B 未到期桶未被提前冲刷，也没有触发其抛错的 refreshMediaServers
      expect(bobRefreshSpy).not.toHaveBeenCalled();
      expect((await cursorStore.getCursor("acct_bob", "cs_bob_115"))?.lastEventId ?? null).toBeNull();

      // 3. 当时间推进到账号 B 桶到期，后台 tick 冲刷账号 B 时即便其 refreshMediaServers 抛错也会被安全隔离并回滚
      nowMs += 60_000;
      const tickAfterDue = await runPan115LifeWorkerTick({ ...bobDeps, now: new Date(nowMs) });
      expect(bobRefreshSpy).toHaveBeenCalledTimes(1);
      expect(tickAfterDue.flushedCount).toBe(0);
      expect((await cursorStore.getCursor("acct_bob", "cs_bob_115"))?.lastEventId ?? null).toBeNull();

      // 4. 此时账号 A 再次手动拉取，依然绝不受账号 B 坏桶干扰
      nowMs += 5_000;
      const aliceRes2 = await triggerPan115LifePollNow(
        "acct_alice",
        { connectedStorageId: "cs_alice_115" },
        aliceDeps,
      );
      expect(aliceRes2.ok).toBe(true);
      expect(aliceScanQueued).toHaveLength(2);
    } finally {
      await fs.rm(tmpStrmRoot, { recursive: true, force: true });
    }
  });
});
