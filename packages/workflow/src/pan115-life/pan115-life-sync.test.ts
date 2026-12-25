import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  AuthorizedSubdirRootInput,
} from "../library/scan-store.js";
import type { ScanConfiguration, ScanScope, ScanTask } from "../library/scanner.js";
import type {
  StrmEngineConflict,
  StrmEngineDeleteEvent,
  StrmEngineEntry,
  StrmEngineMapping,
  StrmEngineSettings,
  StrmOpenListItem,
  StrmOpenListPort,
  StrmStorePort,
} from "../strm/engine-ports.js";
import { ensureStrmMountSentinel } from "../strm/local-delete-watcher.js";
import { InMemoryPan115LifeCursorStore } from "./pan115-life-cursor-store.js";
import {
  Pan115LifeSyncCoordinator,
  deriveOpenlistPathsFor115Event,
  type Pan115LifeSyncDeps,
} from "./pan115-life-sync.js";
import type { Pan115LifeEventItem } from "./types.js";

function createInMemoryStrmStorePort(initialEntries: StrmEngineEntry[] = []): {
  storePort: StrmStorePort;
  entries: Map<string, StrmEngineEntry>;
  invalidatedMappingIds: string[];
} {
  const entries = new Map<string, StrmEngineEntry>();
  for (const e of initialEntries) {
    entries.set(e.id, { ...e });
  }
  const invalidatedMappingIds: string[] = [];
  let seq = 1;

  const storePort: StrmStorePort = {
    async listEntriesByMapping(accountId, mappingId, opts) {
      return [...entries.values()].filter(
        (e) =>
          e.accountId === accountId &&
          e.mappingId === mappingId &&
          (opts?.status === undefined || e.status === opts.status),
      );
    },
    async listActiveEntries(accountId) {
      return [...entries.values()].filter(
        (e) => e.accountId === accountId && e.status === "active",
      );
    },
    async findEntryByLocalPath(accountId, localStrmPath) {
      return (
        [...entries.values()].find(
          (e) =>
            e.accountId === accountId &&
            e.localStrmPath.toLowerCase() === localStrmPath.toLowerCase(),
        ) ?? null
      );
    },
    async findEntriesByIdentity(accountId, identity) {
      return [...entries.values()].filter(
        (e) =>
          e.accountId === accountId &&
          e.mediaType === identity.mediaType &&
          e.tmdbId === identity.tmdbId,
      );
    },
    async upsertEntry(input) {
      const existing = [...entries.values()].find(
        (e) =>
          e.accountId === input.accountId &&
          e.localStrmPath.toLowerCase() === input.localStrmPath.toLowerCase(),
      );
      const saved: StrmEngineEntry = {
        id: existing?.id ?? `entry_${seq++}`,
        accountId: input.accountId,
        mappingId: input.mappingId,
        connectedStorageId: input.connectedStorageId,
        remoteFileId: input.remoteFileId ?? null,
        remotePath: input.remotePath,
        openlistPath: input.openlistPath,
        localStrmPath: input.localStrmPath,
        fileSizeBytes: input.fileSizeBytes ?? null,
        tmdbId: input.tmdbId ?? null,
        mediaType: input.mediaType ?? null,
        title: input.title ?? null,
        year: input.year ?? null,
        seasonNumber: input.seasonNumber ?? null,
        episodeCodes: input.episodeCodes ?? [],
        strmHash: input.strmHash,
        scrapeStatus: input.scrapeStatus ?? existing?.scrapeStatus ?? "pending",
        cloudUploadStatus: input.cloudUploadStatus ?? existing?.cloudUploadStatus ?? "none",
        status: input.status,
        lastSeenAt: input.lastSeenAt,
      };
      entries.set(saved.id, saved);
      return saved;
    },
    async markEntriesStatus(accountId, entryIds, status) {
      for (const id of entryIds) {
        const found = entries.get(id);
        if (found && found.accountId === accountId) {
          entries.set(id, { ...found, status });
        }
      }
    },
    async listConflictsByIdentity() {
      return [];
    },
    async upsertConflict(input): Promise<StrmEngineConflict> {
      return {
        id: `conflict_${seq++}`,
        accountId: input.accountId,
        identityKey: input.identityKey,
        existingSide: input.existingSide,
        incomingSide: input.incomingSide,
        status: "pending",
      };
    },
    async listDeleteEvents(): Promise<StrmEngineDeleteEvent[]> {
      return [];
    },
    async upsertDeleteEvent(input): Promise<StrmEngineDeleteEvent> {
      return {
        id: `del_${seq++}`,
        accountId: input.accountId,
        localStrmPath: input.localStrmPath,
        source: input.source,
        status: input.status,
        detectedAt: input.detectedAt,
      };
    },
    async updateDeleteEventStatus() {
      return null;
    },
  };

  return { storePort, entries, invalidatedMappingIds };
}

function makeStrmMapping(overrides: Partial<StrmEngineMapping> = {}): StrmEngineMapping {
  return {
    id: "map_tv",
    accountId: "acct_1",
    connectedStorageId: "stor_115",
    storageLabel: "115主力",
    remoteRootId: "dir_tv_root",
    remoteRootPath: "/媒体库/剧集",
    openlistPath: "/115/剧集",
    localSubpath: "tv",
    embyPathPrefix: "/strm/tv",
    mediaKind: "tv",
    copySubtitles: true,
    uploadScrapedToCloud: false,
    enabled: true,
    ...overrides,
  };
}

function makeStrmSettings(overrides: Partial<StrmEngineSettings> = {}): StrmEngineSettings {
  return {
    accountId: "acct_1",
    enabled: true,
    openlistBaseUrl: "http://127.0.0.1:5244",
    urlEncodingMode: "segment",
    cloudMissingAbortThresholdCount: 10,
    cloudMissingAbortThresholdRatio: 0.15,
    deleteSyncMode: "approval",
    deleteBatchFuseCount: 2,
    deleteDelaySeconds: 15,
    ...overrides,
  };
}

function makeScanConfig(overrides: Partial<ScanConfiguration> = {}): ScanConfiguration {
  return {
    configId: "cfg_tv",
    scope: { accountId: "acct_1", connectedStorageId: "stor_115" },
    sourceRoots: [{ directoryId: "dir_scan_root", name: "剧集扫描根" }],
    movieTargetDirectoryId: null,
    tvTargetDirectoryId: "dir_target_only",
    mediaKind: "tv",
    dailyScheduleEnabled: false,
    dailyScheduleTime: null,
    dailyScheduleTimezone: "Asia/Shanghai",
    autoOrganize: false,
    autoAcquire: false,
    templates: {},
    ...overrides,
  };
}

function makeEvent(overrides: Partial<Pan115LifeEventItem> = {}): Pan115LifeEventItem {
  return {
    id: "9007199254740996001",
    fileId: "file_1",
    parentId: "dir_show",
    fileName: "S01E01.mkv",
    isDirectory: false,
    fileSizeBytes: 1024 * 1024,
    updateTime: 1735000000,
    typeCode: 2,
    actionKind: "create",
    sha1: null,
    pickCode: null,
    ...overrides,
  };
}

describe("deriveOpenlistPathsFor115Event", () => {
  it("matches by remoteRootId first and falls back to remoteRootPath prefix stripping", () => {
    const ancestors = [
      { cid: "0", name: "根目录" },
      { cid: "dir_media", name: "媒体库" },
      { cid: "dir_tv_root", name: "剧集" },
      { cid: "dir_show", name: "繁花 (2023)" },
      { cid: "dir_s1", name: "Season 01" },
    ];

    const byId = deriveOpenlistPathsFor115Event(
      ancestors,
      "E01.mkv",
      makeStrmMapping(),
    );
    expect(byId).toEqual({
      openlistPath: "/115/剧集/繁花 (2023)/Season 01/E01.mkv",
      parentOpenlistDir: "/115/剧集/繁花 (2023)/Season 01",
      remotePath: "/媒体库/剧集/繁花 (2023)/Season 01/E01.mkv",
      relativeSegments: ["繁花 (2023)", "Season 01", "E01.mkv"],
    });

    const byPath = deriveOpenlistPathsFor115Event(
      ancestors,
      "E01.mkv",
      makeStrmMapping({ remoteRootId: "", remoteRootPath: "/媒体库/剧集" }),
    );
    expect(byPath?.openlistPath).toBe("/115/剧集/繁花 (2023)/Season 01/E01.mkv");
  });
});

describe("Pan115LifeSyncCoordinator & flushLifeSyncBatch", () => {
  let tmpRoot = "";

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pan115-life-sync-"));
    await ensureStrmMountSentinel(tmpRoot);
  });

  afterEach(async () => {
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("separates watched roots: acquisitionTargetRootIds never trigger unrelated ScanConfiguration", async () => {
    const coordinator = new Pan115LifeSyncCoordinator();
    const cursorStore = new InMemoryPan115LifeCursorStore();
    const scanConfig = makeScanConfig({
      sourceRoots: [{ directoryId: "dir_scan_root", name: "剧集扫描根" }],
      tvTargetDirectoryId: "dir_target_only",
    });

    const queuedSubdirs: AuthorizedSubdirRootInput[][] = [];
    const deps: Pan115LifeSyncDeps = {
      accountId: "acct_1",
      connectedStorageId: "stor_115",
      client: {
        getDirectoryAncestors: async (dirId) => {
          if (dirId === "dir_target_only") {
            return [
              { cid: "0", name: "根目录" },
              { cid: "dir_target_only", name: "入库目标文件夹" },
            ];
          }
          return null;
        },
      },
      watchedRoots: {
        strmMappings: [],
        scanConfigs: [scanConfig],
        acquisitionTargetRootIds: ["dir_target_only"],
      },
      library: {
        configurations: [scanConfig],
        scanStore: {
          hasActiveTaskForConfiguration: async () => false,
          createAuthorizedSubdirTask: async (input): Promise<ScanTask | null> => {
            queuedSubdirs.push([...input.subdirRoots]);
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
      now: () => new Date("2026-12-25T00:00:00.000Z"),
    };

    await coordinator.enqueuePollResult({
      deps,
      cursorStore,
      debounceSeconds: 3,
      pullResult: {
        baselineOnly: false,
        events: [makeEvent({ parentId: "dir_target_only", fileId: "f_target" })],
        latestEventId: "9007199254740996001",
        latestEventTime: 1735000000,
        rawEventCount: 1,
        pagesFetched: 1,
      },
    });

    const flushed = await coordinator.flushAll(new Date("2026-12-25T00:00:10.000Z"));
    expect(flushed).toHaveLength(1);
    expect(queuedSubdirs).toHaveLength(0);
    expect(flushed[0]?.outcome.queuedScanTaskIds).toEqual([]);
  });

  it("invalidates ancestor cache immediately on directory rename/move/delete within same batch", async () => {
    const coordinator = new Pan115LifeSyncCoordinator();
    let dirChildLookups = 0;

    const deps: Pan115LifeSyncDeps = {
      accountId: "acct_1",
      connectedStorageId: "stor_115",
      client: {
        getDirectoryAncestors: async (dirId) => {
          if (dirId === "dir_show") {
            dirChildLookups += 1;
            // 第一次返回旧名，第二次（目录改名失效缓存后）返回新名
            const name = dirChildLookups === 1 ? "旧剧名" : "新剧名 (2025)";
            return [
              { cid: "0", name: "根目录" },
              { cid: "dir_tv_root", name: "剧集" },
              { cid: "dir_show", name },
            ];
          }
          if (dirId === "dir_tv_root") {
            return [
              { cid: "0", name: "根目录" },
              { cid: "dir_tv_root", name: "剧集" },
            ];
          }
          return null;
        },
      },
      watchedRoots: {
        strmMappings: [makeStrmMapping()],
        scanConfigs: [],
        acquisitionTargetRootIds: [],
      },
    };

    const matched = await coordinator.resolveAndFilterEvents(
      [
        // 1. 子文件在旧目录下创建，缓存了 dir_show -> "旧剧名"
        makeEvent({ id: "1001", fileId: "f1", parentId: "dir_show", fileName: "E01.mkv", actionKind: "create", typeCode: 2 }),
        // 2. 目录 dir_show 重命名，必须立即失效 dir_show 缓存
        makeEvent({ id: "1002", fileId: "dir_show", parentId: "dir_tv_root", fileName: "新剧名 (2025)", isDirectory: true, actionKind: "rename", typeCode: 20 }),
        // 3. 同批后续子文件事件应拉取到新祖先链
        makeEvent({ id: "1003", fileId: "f2", parentId: "dir_show", fileName: "E02.mkv", actionKind: "create", typeCode: 2 }),
      ],
      deps,
    );

    expect(dirChildLookups).toBe(2);
    expect(matched[2]?.ancestors?.map((a) => a.name)).toEqual(["根目录", "剧集", "新剧名 (2025)"]);
  });

  it("debounces events with maxWaitMs cap and only advances persisted cursor after flushLifeSyncBatch succeeds", async () => {
    const coordinator = new Pan115LifeSyncCoordinator();
    const cursorStore = new InMemoryPan115LifeCursorStore();
    await cursorStore.upsertSettings("acct_1", "stor_115", { enabled: true, debounceSeconds: 10 });
    await cursorStore.recordPullSuccess("acct_1", "stor_115", {
      lastEventId: "1000",
      lastEventTime: 1735000000,
      eventCount: 0,
      advanceCursor: true,
      nowIso: "2026-12-25T00:00:00.000Z",
    });

    const { storePort } = createInMemoryStrmStorePort();
    const mapping = makeStrmMapping();
    const openlistPort: StrmOpenListPort = {
      listDirectory: async () => ({
        items: [
          { name: "E01.mkv", isDir: false, size: 1000, sign: "sig1" },
          { name: "E01.zh-cn.srt", isDir: false, size: 50 },
        ],
        total: 2,
      }),
      downloadFile: async () => new TextEncoder().encode("1\n00:00:01,000 --> 00:00:02,000\n你好"),
      uploadFile: async () => {},
      removeFiles: async () => {},
    };

    let currentMs = Date.parse("2026-12-25T00:01:00.000Z");
    let dirIndexInvalidated = 0;
    const refreshedPaths: string[] = [];

    const deps: Pan115LifeSyncDeps = {
      accountId: "acct_1",
      connectedStorageId: "stor_115",
      client: {
        getDirectoryAncestors: async () => [
          { cid: "0", name: "根目录" },
          { cid: "dir_tv_root", name: "剧集" },
          { cid: "dir_show", name: "ShowA" },
        ],
      },
      watchedRoots: {
        strmMappings: [mapping],
        scanConfigs: [],
        acquisitionTargetRootIds: [],
      },
      strm: {
        strmRoot: tmpRoot,
        settings: makeStrmSettings(),
        mappings: [mapping],
        store: {
          deleteDirectoryIndexByMapping: async () => {
            dirIndexInvalidated += 1;
            return 1;
          },
        },
        storePort,
        openlistPort,
      },
      refreshMediaServers: async (paths) => {
        refreshedPaths.push(...paths);
      },
      now: () => new Date(currentMs),
    };

    // t=0: 入队事件 1001，debounce=10s -> maxWait=30s
    await coordinator.enqueuePollResult({
      deps,
      cursorStore,
      debounceSeconds: 10,
      pullResult: {
        baselineOnly: false,
        events: [makeEvent({ id: "1001", fileId: "f1", fileName: "E01.mkv", updateTime: 1735000010 })],
        latestEventId: "1001",
        latestEventTime: 1735000010,
        rawEventCount: 1,
        pagesFetched: 1,
      },
    });

    // 防抖窗口未 flush 前，DB 游标绝不能提前推进到 1001
    expect((await cursorStore.getCursor("acct_1", "stor_115"))?.lastEventId).toBe("1000");
    expect(coordinator.getPendingHighWaterCursor("acct_1", "stor_115")?.lastEventId).toBe("1001");

    // 连续推送事件直到超过 maxWaitMs=30s：每次推进 9s，第 4 次 t=27s 时 dueAt 被钳在 t+30s
    for (const [stepSec, evId] of [[9, "1002"], [18, "1003"], [27, "1004"]] as const) {
      currentMs = Date.parse("2026-12-25T00:01:00.000Z") + stepSec * 1000;
      await coordinator.enqueuePollResult({
        deps,
        cursorStore,
        debounceSeconds: 10,
        pullResult: {
          baselineOnly: false,
          events: [makeEvent({ id: evId, fileId: "f1", fileName: "E01.mkv", updateTime: 1735000010 + stepSec })],
          latestEventId: evId,
          latestEventTime: 1735000010 + stepSec,
          rawEventCount: 1,
          pagesFetched: 1,
        },
      });
    }

    const snap = coordinator.getPendingBucketSnapshot("acct_1", "stor_115");
    expect(snap?.dueAtMs).toBe(Date.parse("2026-12-25T00:01:00.000Z") + 30_000);
    expect(snap?.eventCount).toBe(1); // 同一 fileId 合并

    // t=30s 触发 flush
    currentMs = Date.parse("2026-12-25T00:01:30.000Z");
    const flushed = await coordinator.flushDueBatches(new Date(currentMs));
    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.cursorAdvanced).toBe(true);
    expect(flushed[0]?.outcome.strmWrittenCount).toBe(1);
    expect(dirIndexInvalidated).toBe(1);
    expect(refreshedPaths).toEqual(["/strm/tv/ShowA/E01.strm"]);

    // 验证 .strm 与同级字幕均已落盘，且 DB 游标终于推进到 1004
    const strmContent = await fs.readFile(path.join(tmpRoot, "tv/ShowA/E01.strm"), "utf8");
    expect(strmContent).toContain("http://127.0.0.1:5244/d/115/");
    expect(await fs.readFile(path.join(tmpRoot, "tv/ShowA/E01.zh-cn.srt"), "utf8")).toContain("你好");
    expect((await cursorStore.getCursor("acct_1", "stor_115"))?.lastEventId).toBe("1004");
  });

  it("handles folder create/rename with bounded BFS recursion and cleans stale strm entries safely", async () => {
    const coordinator = new Pan115LifeSyncCoordinator();
    const cursorStore = new InMemoryPan115LifeCursorStore();
    const mapping = makeStrmMapping();

    // 预置旧目录下已生成的 .strm 文件与账本条目
    const oldRel = "tv/OldShow/E01.strm";
    await fs.mkdir(path.join(tmpRoot, "tv/OldShow"), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, oldRel), "http://127.0.0.1:5244/d/115/剧集/OldShow/E01.mkv", "utf8");

    const { storePort, entries } = createInMemoryStrmStorePort([
      {
        id: "old_entry_1",
        accountId: "acct_1",
        mappingId: "map_tv",
        connectedStorageId: "stor_115",
        remoteFileId: "vid_1",
        remotePath: "/媒体库/剧集/OldShow/E01.mkv",
        openlistPath: "/115/剧集/OldShow/E01.mkv",
        localStrmPath: oldRel,
        status: "active",
      },
    ]);

    const cleanupLog: string[] = [];
    const openlistPort: StrmOpenListPort = {
      listDirectory: async (remotePath) => {
        if (remotePath === "/115/剧集") {
          return {
            items: [{ name: "NewShow", isDir: true, size: 0 }],
            total: 1,
          };
        }
        if (remotePath === "/115/剧集/NewShow") {
          return {
            items: [{ name: "Season 01", isDir: true, size: 0 }],
            total: 1,
          };
        }
        if (remotePath === "/115/剧集/NewShow/Season 01") {
          return {
            items: [{ name: "E01.mkv", isDir: false, size: 500, sign: "s1" }],
            total: 1,
          };
        }
        return { items: [], total: 0 };
      },
      downloadFile: async () => new Uint8Array(),
      uploadFile: async () => {},
      removeFiles: async () => {},
    };

    const deps: Pan115LifeSyncDeps = {
      accountId: "acct_1",
      connectedStorageId: "stor_115",
      client: {
        getDirectoryAncestors: async () => [
          { cid: "0", name: "根目录" },
          { cid: "dir_media", name: "媒体库" },
          { cid: "dir_tv_root", name: "剧集" },
        ],
      },
      watchedRoots: {
        strmMappings: [mapping],
        scanConfigs: [],
        acquisitionTargetRootIds: [],
      },
      strm: {
        strmRoot: tmpRoot,
        settings: makeStrmSettings(),
        mappings: [mapping],
        store: { deleteDirectoryIndexByMapping: async () => 1 },
        storePort,
        openlistPort,
        onInternalCleanupStart: (p) => cleanupLog.push(`start:${p}`),
        onInternalCleanupEnd: (p) => cleanupLog.push(`end:${p}`),
      },
    };

    await coordinator.enqueuePollResult({
      deps,
      cursorStore,
      debounceSeconds: 3,
      pullResult: {
        baselineOnly: false,
        events: [
          makeEvent({
            id: "2001",
            fileId: "dir_new_show",
            parentId: "dir_tv_root",
            fileName: "NewShow",
            isDirectory: true,
            actionKind: "rename",
            typeCode: 20,
          }),
        ],
        latestEventId: "2001",
        latestEventTime: 1735001000,
        rawEventCount: 1,
        pagesFetched: 1,
      },
    });

    const flushed = await coordinator.flushAll();
    expect(flushed[0]?.outcome.strmWrittenCount).toBe(1);
    expect(flushed[0]?.outcome.strmCleanedCount).toBe(1);
    expect(cleanupLog).toEqual([`start:${oldRel}`, `end:${oldRel}`]);
    expect(entries.get("old_entry_1")?.status).toBe("deleted_local");
    await expect(fs.access(path.join(tmpRoot, oldRel))).rejects.toThrow();
    await expect(fs.access(path.join(tmpRoot, "tv/NewShow/Season 01/E01.strm"))).resolves.toBeUndefined();
  });

  it("matches moved-out and parent-deleted items via remoteFileId ledger and respects sentinel & batch fuse", async () => {
    const coordinator = new Pan115LifeSyncCoordinator();
    const cursorStore = new InMemoryPan115LifeCursorStore();
    const mapping = makeStrmMapping();

    const rel1 = "tv/ShowA/E01.strm";
    const rel2 = "tv/ShowA/E02.strm";
    const rel3 = "tv/ShowB/E01.strm";
    await fs.mkdir(path.join(tmpRoot, "tv/ShowA"), { recursive: true });
    await fs.mkdir(path.join(tmpRoot, "tv/ShowB"), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, rel1), "url1", "utf8");
    await fs.writeFile(path.join(tmpRoot, rel2), "url2", "utf8");
    await fs.writeFile(path.join(tmpRoot, rel3), "url3", "utf8");

    const { storePort, entries } = createInMemoryStrmStorePort([
      {
        id: "e1",
        accountId: "acct_1",
        mappingId: "map_tv",
        connectedStorageId: "stor_115",
        remoteFileId: "fid_1",
        remotePath: "/媒体库/剧集/ShowA/E01.mkv",
        openlistPath: "/115/剧集/ShowA/E01.mkv",
        localStrmPath: rel1,
        status: "active",
      },
      {
        id: "e2",
        accountId: "acct_1",
        mappingId: "map_tv",
        connectedStorageId: "stor_115",
        remoteFileId: "fid_2",
        remotePath: "/媒体库/剧集/ShowA/E02.mkv",
        openlistPath: "/115/剧集/ShowA/E02.mkv",
        localStrmPath: rel2,
        status: "active",
      },
      {
        id: "e3",
        accountId: "acct_1",
        mappingId: "map_tv",
        connectedStorageId: "stor_115",
        remoteFileId: "fid_3",
        remotePath: "/媒体库/剧集/ShowB/E01.mkv",
        openlistPath: "/115/剧集/ShowB/E01.mkv",
        localStrmPath: rel3,
        status: "active",
      },
    ]);

    const fuseAlerts: string[] = [];
    const deps: Pan115LifeSyncDeps = {
      accountId: "acct_1",
      connectedStorageId: "stor_115",
      client: {
        // 父目录连同被删返回 null；移出到的目录也不在监控根下
        getDirectoryAncestors: async (dirId) =>
          dirId === "dir_unwatched"
            ? [{ cid: "0", name: "根目录" }, { cid: "dir_unwatched", name: "临时区" }]
            : null,
      },
      watchedRoots: {
        strmMappings: [mapping],
        scanConfigs: [],
        acquisitionTargetRootIds: [],
      },
      strm: {
        strmRoot: tmpRoot,
        settings: makeStrmSettings({ deleteBatchFuseCount: 2 }),
        mappings: [mapping],
        store: { deleteDirectoryIndexByMapping: async () => 1 },
        storePort,
        openlistPort: {
          listDirectory: async () => ({ items: [], total: 0 }),
          downloadFile: async () => new Uint8Array(),
          uploadFile: async () => {},
          removeFiles: async () => {},
        },
        onFuseTrippedAlert: async (reason) => {
          fuseAlerts.push(reason);
        },
      },
    };

    // 1. 未知删片（未命中任何本地账本）应 Fail-Closed 跳过，单条移出/父删命中账本应清理
    await coordinator.enqueuePollResult({
      deps,
      cursorStore,
      debounceSeconds: 3,
      pullResult: {
        baselineOnly: false,
        events: [
          makeEvent({ id: "3001", fileId: "fid_unknown", parentId: "dir_deleted", fileName: "E01.mkv", actionKind: "delete", typeCode: 22 }),
          makeEvent({ id: "3002", fileId: "fid_1", parentId: "dir_unwatched", fileName: "E01.mkv", actionKind: "move", typeCode: 6 }),
        ],
        latestEventId: "3002",
        latestEventTime: 1735002000,
        rawEventCount: 2,
        pagesFetched: 1,
      },
    });
    const res1 = await coordinator.flushAll();
    expect(res1[0]?.outcome.strmCleanedCount).toBe(1);
    expect(entries.get("e1")?.status).toBe("deleted_cloud");
    await expect(fs.access(path.join(tmpRoot, rel1))).rejects.toThrow();

    // 2. 破坏暗哨后尝试删除 e2：必须触发熔断中止，保留文件不动
    await fs.rm(path.join(tmpRoot, ".xunying-strm-mount-sentinel"));
    await coordinator.enqueuePollResult({
      deps,
      cursorStore,
      debounceSeconds: 3,
      pullResult: {
        baselineOnly: false,
        events: [
          makeEvent({ id: "3003", fileId: "fid_2", parentId: "dir_deleted", fileName: "E02.mkv", actionKind: "delete", typeCode: 22 }),
        ],
        latestEventId: "3003",
        latestEventTime: 1735002100,
        rawEventCount: 1,
        pagesFetched: 1,
      },
    });
    const res2 = await coordinator.flushAll();
    expect(res2[0]?.outcome.fuseTripped).toBe(true);
    expect(fuseAlerts).toHaveLength(1);
    expect(entries.get("e2")?.status).toBe("active");
    await expect(fs.access(path.join(tmpRoot, rel2))).resolves.toBeUndefined();

    // 3. 恢复暗哨，尝试一次删除 e2 + e3（2 >= mapping 全部活跃条目 2），触发整目录突空熔断
    await ensureStrmMountSentinel(tmpRoot);
    await coordinator.enqueuePollResult({
      deps,
      cursorStore,
      debounceSeconds: 3,
      pullResult: {
        baselineOnly: false,
        events: [
          makeEvent({ id: "3004", fileId: "fid_2", parentId: "dir_deleted", fileName: "E02.mkv", actionKind: "delete", typeCode: 22 }),
          makeEvent({ id: "3005", fileId: "fid_3", parentId: "dir_deleted", fileName: "E01.mkv", actionKind: "delete", typeCode: 22 }),
        ],
        latestEventId: "3005",
        latestEventTime: 1735002200,
        rawEventCount: 2,
        pagesFetched: 1,
      },
    });
    const res3 = await coordinator.flushAll();
    expect(res3[0]?.outcome.fuseTripped).toBe(true);
    expect(res3[0]?.outcome.fuseReason).toContain("整目录突空熔断");
    expect(entries.get("e2")?.status).toBe("active");
    expect(entries.get("e3")?.status).toBe("active");
  });

  it("isolates debounce buckets by (accountId, connectedStorageId) and isolates per-bucket errors in batch flushes", async () => {
    const coordinator = new Pan115LifeSyncCoordinator();
    const cursorStore = new InMemoryPan115LifeCursorStore();

    const mappingA = makeStrmMapping({
      id: "map_a",
      accountId: "acct_a",
      connectedStorageId: "stor_a",
      localSubpath: "tv_a",
      embyPathPrefix: "/strm/tv_a",
    });
    const mappingB = makeStrmMapping({
      id: "map_b",
      accountId: "acct_b",
      connectedStorageId: "stor_b",
      localSubpath: "tv_b",
      embyPathPrefix: "/strm/tv_b",
    });

    const storeA = createInMemoryStrmStorePort();
    const storeB = createInMemoryStrmStorePort();
    const refreshedA: string[] = [];

    const makeOpenlist = (epName: string): StrmOpenListPort => ({
      listDirectory: async () => ({
        items: [{ name: epName, isDir: false, size: 1000, sign: "sig" }],
        total: 1,
      }),
      downloadFile: async () => new Uint8Array(),
      uploadFile: async () => {},
      removeFiles: async () => {},
    });

    let nowMs = Date.parse("2026-12-25T01:00:00.000Z");
    const depsA: Pan115LifeSyncDeps = {
      accountId: "acct_a",
      connectedStorageId: "stor_a",
      client: {
        getDirectoryAncestors: async () => [
          { cid: "0", name: "根目录" },
          { cid: "dir_tv_root", name: "剧集" },
          { cid: "dir_show_a", name: "ShowA" },
        ],
      },
      watchedRoots: {
        strmMappings: [mappingA],
        scanConfigs: [],
        acquisitionTargetRootIds: [],
      },
      strm: {
        strmRoot: tmpRoot,
        settings: makeStrmSettings({ accountId: "acct_a" }),
        mappings: [mappingA],
        store: { deleteDirectoryIndexByMapping: async () => 1 },
        storePort: storeA.storePort,
        openlistPort: makeOpenlist("E01.mkv"),
      },
      refreshMediaServers: async (paths) => {
        refreshedA.push(...paths);
      },
      now: () => new Date(nowMs),
    };

    const depsB: Pan115LifeSyncDeps = {
      accountId: "acct_b",
      connectedStorageId: "stor_b",
      client: {
        getDirectoryAncestors: async () => [
          { cid: "0", name: "根目录" },
          { cid: "dir_tv_root", name: "剧集" },
          { cid: "dir_show_b", name: "ShowB" },
        ],
      },
      watchedRoots: {
        strmMappings: [mappingB],
        scanConfigs: [],
        acquisitionTargetRootIds: [],
      },
      strm: {
        strmRoot: tmpRoot,
        settings: makeStrmSettings({ accountId: "acct_b" }),
        mappings: [mappingB],
        store: { deleteDirectoryIndexByMapping: async () => 1 },
        storePort: storeB.storePort,
        openlistPort: makeOpenlist("E02.mkv"),
      },
      refreshMediaServers: async () => {
        throw new Error("账号 B 媒体服务器连接超时");
      },
      now: () => new Date(nowMs),
    };

    // 先为账号 B 入队（debounce 30s），再在同时间点为账号 A 入队（debounce 10s）
    await coordinator.enqueuePollResult({
      deps: depsB,
      cursorStore,
      debounceSeconds: 30,
      pullResult: {
        baselineOnly: false,
        events: [makeEvent({ id: "4001", fileId: "fb_1", parentId: "dir_show_b", fileName: "E02.mkv" })],
        latestEventId: "4001",
        latestEventTime: 1735003000,
        rawEventCount: 1,
        pagesFetched: 1,
      },
    });
    await coordinator.enqueuePollResult({
      deps: depsA,
      cursorStore,
      debounceSeconds: 10,
      pullResult: {
        baselineOnly: false,
        events: [makeEvent({ id: "5001", fileId: "fa_1", parentId: "dir_show_a", fileName: "E01.mkv" })],
        latestEventId: "5001",
        latestEventTime: 1735003010,
        rawEventCount: 1,
        pagesFetched: 1,
      },
    });

    // 1. 按存储隔离冲刷账号 A：绝不提前冲刷账号 B 未到期桶，且不受账号 B 异常影响
    const flushedA = await coordinator.flushForStorage("acct_a", "stor_a", new Date(nowMs));
    expect(flushedA).toHaveLength(1);
    expect(flushedA[0]?.accountId).toBe("acct_a");
    expect(flushedA[0]?.outcome.strmWrittenCount).toBe(1);
    expect(refreshedA).toEqual(["/strm/tv_a/ShowA/E01.strm"]);
    expect(coordinator.getPendingBucketSnapshot("acct_a", "stor_a")).toBeNull();
    expect(coordinator.getPendingBucketSnapshot("acct_b", "stor_b")?.eventCount).toBe(1);
    expect((await cursorStore.getCursor("acct_a", "stor_a"))?.lastEventId).toBe("5001");
    expect((await cursorStore.getCursor("acct_b", "stor_b"))?.lastEventId ?? null).toBeNull();

    // 2. 再次同时给账号 B（已有到期桶）和账号 A 入队，验证批量 flushDueBatches 中账号 B 抛错时账号 A 仍正常完成
    nowMs += 35_000;
    await coordinator.enqueuePollResult({
      deps: depsA,
      cursorStore,
      debounceSeconds: 3,
      pullResult: {
        baselineOnly: false,
        events: [makeEvent({ id: "5002", fileId: "fa_2", parentId: "dir_show_a", fileName: "E01.mkv" })],
        latestEventId: "5002",
        latestEventTime: 1735003050,
        rawEventCount: 1,
        pagesFetched: 1,
      },
    });

    // 让账号 A 桶也到期
    nowMs += 5_000;
    const dueRes = await coordinator.flushDueBatches(new Date(nowMs));
    expect(dueRes).toHaveLength(1);
    expect(dueRes[0]?.accountId).toBe("acct_a");
    expect(dueRes[0]?.cursorAdvanced).toBe(true);
    expect((await cursorStore.getCursor("acct_a", "stor_a"))?.lastEventId).toBe("5002");

    // 账号 B 因异常被回滚保留，且游标未推进
    expect(coordinator.getPendingBucketSnapshot("acct_b", "stor_b")?.eventCount).toBe(1);
    expect((await cursorStore.getCursor("acct_b", "stor_b"))?.lastEventId ?? null).toBeNull();
  });

  it("cleans stale .strm entries when moving a folder across subdirectories inside the same STRM mapping", async () => {
    const coordinator = new Pan115LifeSyncCoordinator();
    const cursorStore = new InMemoryPan115LifeCursorStore();
    const mapping = makeStrmMapping();

    const oldRel = "tv/Action/ShowA/E01.strm";
    await fs.mkdir(path.join(tmpRoot, "tv/Action/ShowA"), { recursive: true });
    await fs.writeFile(
      path.join(tmpRoot, oldRel),
      "http://127.0.0.1:5244/d/115/%E5%89%A7%E9%9B%86/Action/ShowA/E01.mkv",
      "utf8",
    );

    const { storePort, entries } = createInMemoryStrmStorePort([
      {
        id: "old_action_e01",
        accountId: "acct_1",
        mappingId: "map_tv",
        connectedStorageId: "stor_115",
        remoteFileId: null,
        remotePath: "/媒体库/剧集/Action/ShowA/E01.mkv",
        openlistPath: "/115/剧集/Action/ShowA/E01.mkv",
        localStrmPath: oldRel,
        status: "active",
      },
    ]);

    const cleanupLog: string[] = [];
    const refreshedPaths: string[] = [];
    const scanConfig = makeScanConfig();

    const deps: Pan115LifeSyncDeps = {
      accountId: "acct_1",
      connectedStorageId: "stor_115",
      client: {
        getDirectoryAncestors: async (dirId) => {
          if (dirId === "dir_drama") {
            return [
              { cid: "0", name: "根目录" },
              { cid: "dir_media", name: "媒体库" },
              { cid: "dir_tv_root", name: "剧集" },
              { cid: "dir_drama", name: "Drama" },
            ];
          }
          return null;
        },
      },
      watchedRoots: {
        strmMappings: [mapping],
        scanConfigs: [],
        acquisitionTargetRootIds: [],
      },
      library: {
        configurations: [scanConfig],
        scanStore: {
          hasActiveTaskForConfiguration: async () => false,
          createAuthorizedSubdirTask: async () => null,
        },
        findScanFileById: async (fileId) =>
          fileId === "dir_show_a"
            ? {
                fileId: "dir_show_a",
                parentDirectoryId: "dir_action",
                path: "/媒体库/剧集/Action/ShowA",
              }
            : null,
      },
      strm: {
        strmRoot: tmpRoot,
        settings: makeStrmSettings(),
        mappings: [mapping],
        store: { deleteDirectoryIndexByMapping: async () => 1 },
        storePort,
        openlistPort: {
          listDirectory: async (remotePath) => {
            if (remotePath === "/115/剧集/Drama/ShowA") {
              return {
                items: [{ name: "E01.mkv", isDir: false, size: 2048, sign: "sig_drama" }],
                total: 1,
              };
            }
            return { items: [], total: 0 };
          },
          downloadFile: async () => new Uint8Array(),
          uploadFile: async () => {},
          removeFiles: async () => {},
        },
        onInternalCleanupStart: (p) => cleanupLog.push(`start:${p}`),
        onInternalCleanupEnd: (p) => cleanupLog.push(`end:${p}`),
      },
      refreshMediaServers: async (paths) => {
        refreshedPaths.push(...paths);
      },
    };

    await coordinator.enqueuePollResult({
      deps,
      cursorStore,
      debounceSeconds: 3,
      pullResult: {
        baselineOnly: false,
        events: [
          makeEvent({
            id: "6001",
            fileId: "dir_show_a",
            parentId: "dir_drama",
            fileName: "ShowA",
            isDirectory: true,
            actionKind: "move",
            typeCode: 6,
          }),
        ],
        latestEventId: "6001",
        latestEventTime: 1735004000,
        rawEventCount: 1,
        pagesFetched: 1,
      },
    });

    const flushed = await coordinator.flushForStorage("acct_1", "stor_115");
    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.outcome.strmWrittenCount).toBe(1);
    expect(flushed[0]?.outcome.strmCleanedCount).toBe(1);
    expect(cleanupLog).toEqual([`start:${oldRel}`, `end:${oldRel}`]);

    // 旧条目已清理并标记 deleted_local，新条目写入 active
    expect(entries.get("old_action_e01")?.status).toBe("deleted_local");
    await expect(fs.access(path.join(tmpRoot, oldRel))).rejects.toThrow();

    const newEntry = [...entries.values()].find(
      (e) => e.localStrmPath === "tv/Drama/ShowA/E01.strm",
    );
    expect(newEntry?.status).toBe("active");
    await expect(
      fs.access(path.join(tmpRoot, "tv/Drama/ShowA/E01.strm")),
    ).resolves.toBeUndefined();
    expect(refreshedPaths).toContain("/strm/tv/Drama/ShowA/E01.strm");
    expect(refreshedPaths).toContain("/strm/tv/Action/ShowA/E01.strm");
  });

  it("aborts stale cleanup on folder rename when directory traversal fails or sentinel is missing", async () => {
    const coordinator = new Pan115LifeSyncCoordinator();
    const cursorStore = new InMemoryPan115LifeCursorStore();
    const mapping = makeStrmMapping();

    const oldRel = "tv/OldShow/E01.strm";
    await fs.mkdir(path.join(tmpRoot, "tv/OldShow"), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, oldRel), "http://127.0.0.1:5244/d/115/剧集/OldShow/E01.mkv", "utf8");

    const { storePort, entries } = createInMemoryStrmStorePort([
      {
        id: "old_keep_1",
        accountId: "acct_1",
        mappingId: "map_tv",
        connectedStorageId: "stor_115",
        remoteFileId: "vid_keep_1",
        remotePath: "/媒体库/剧集/OldShow/E01.mkv",
        openlistPath: "/115/剧集/OldShow/E01.mkv",
        localStrmPath: oldRel,
        status: "active",
      },
    ]);

    const openlistPort: StrmOpenListPort = {
      listDirectory: async () => {
        throw new Error("OpenList temporary outage");
      },
      downloadFile: async () => new Uint8Array(),
      uploadFile: async () => {},
      removeFiles: async () => {},
    };

    await coordinator.enqueuePollResult({
      deps: {
        accountId: "acct_1",
        connectedStorageId: "stor_115",
        client: {
          getDirectoryAncestors: async () => [
            { cid: "0", name: "根目录" },
            { cid: "dir_media", name: "媒体库" },
            { cid: "dir_tv_root", name: "剧集" },
          ],
        },
        watchedRoots: {
          strmMappings: [mapping],
          scanConfigs: [],
          acquisitionTargetRootIds: [],
        },
        strm: {
          strmRoot: tmpRoot,
          settings: {
            ...makeStrmSettings(),
            deleteBatchFuseCount: 20,
          },
          mappings: [mapping],
          storePort,
          store: { deleteDirectoryIndexByMapping: async () => 1 },
          openlistPort,
        },
      },
      cursorStore,
      debounceSeconds: 3,
      pullResult: {
        baselineOnly: false,
        events: [
          makeEvent({
            id: "7001",
            fileId: "dir_new_show",
            parentId: "dir_tv_root",
            fileName: "NewShow",
            isDirectory: true,
            actionKind: "rename",
            typeCode: 24,
          }),
        ],
        latestEventId: "7001",
        latestEventTime: 1735005000,
        rawEventCount: 1,
        pagesFetched: 1,
      },
    });

    const flushed = await coordinator.flushForStorage("acct_1", "stor_115");
    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.outcome.strmCleanedCount).toBe(0);
    expect(entries.get("old_keep_1")?.status).toBe("active");
    await expect(fs.access(path.join(tmpRoot, oldRel))).resolves.toBeUndefined();
  });

  it("preserves paused and auth_failed circuit states when recordPullSuccess runs", async () => {
    const store = new InMemoryPan115LifeCursorStore();
    await store.recordAuthFailure("acct_1", "stor_115", {
      errorMessage: "errno 990001 登录失效",
      errorCode: "990001",
      nowIso: "2026-12-26T00:00:00.000Z",
    });
    const afterFlush = await store.recordPullSuccess("acct_1", "stor_115", {
      lastEventId: "8001",
      lastEventTime: 1735006000,
      eventCount: 1,
      advanceCursor: true,
      nowIso: "2026-12-26T00:00:05.000Z",
    });
    expect(afterFlush.circuitState).toBe("auth_failed");
    expect(afterFlush.lastErrorCode).toBe("990001");
    expect(afterFlush.lastError).toContain("990001");
    expect(afterFlush.lastEventId).toBe("8001");
  });
});
