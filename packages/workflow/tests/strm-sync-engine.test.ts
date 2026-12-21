import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  StrmEngineConflict,
  StrmEngineDeleteEvent,
  StrmEngineDirectoryIndex,
  StrmEngineEntry,
  StrmEngineMapping,
  StrmEngineSettings,
  StrmLogEvent,
  StrmOpenListItem,
  StrmOpenListPort,
  StrmStorePort,
  UpsertStrmConflictInput,
  UpsertStrmDeleteEventInput,
  UpsertStrmEntryInput,
} from "../src/strm/engine-ports.js";
import {
  buildConflictIdentityKey,
  shouldRunDailyReconcile,
  StrmSyncEngine,
  writeStrmFileAtomic,
} from "../src/strm/strm-sync-engine.js";

class InMemoryStrmStore implements StrmStorePort {
  entries = new Map<string, StrmEngineEntry>();
  conflicts = new Map<string, StrmEngineConflict>();
  deleteEvents = new Map<string, StrmEngineDeleteEvent>();
  dirIndexes = new Map<string, StrmEngineDirectoryIndex>();
  upsertEntryCalls = 0;
  touchLastSeenCalls = 0;
  private seq = 0;

  async listEntriesByMapping(
    accountId: string,
    mappingId: string,
    opts?: { status?: StrmEngineEntry["status"] },
  ): Promise<StrmEngineEntry[]> {
    return [...this.entries.values()].filter(
      (e) =>
        e.accountId === accountId &&
        e.mappingId === mappingId &&
        (!opts?.status || e.status === opts.status),
    );
  }

  async listActiveEntries(accountId: string): Promise<StrmEngineEntry[]> {
    return [...this.entries.values()].filter(
      (e) => e.accountId === accountId && e.status === "active",
    );
  }

  async findEntryByLocalPath(accountId: string, localStrmPath: string): Promise<StrmEngineEntry | null> {
    return (
      [...this.entries.values()].find(
        (e) => e.accountId === accountId && e.localStrmPath === localStrmPath,
      ) ?? null
    );
  }

  async findEntriesByIdentity(
    accountId: string,
    identity: {
      mediaType: "movie" | "tv" | "anime";
      tmdbId: number;
      seasonNumber?: number | null;
      episodeCode?: string | null;
    },
  ): Promise<StrmEngineEntry[]> {
    return [...this.entries.values()].filter((e) => {
      if (e.accountId !== accountId) return false;
      if (e.mediaType !== identity.mediaType || e.tmdbId !== identity.tmdbId) return false;
      if (identity.mediaType === "movie") return true;
      if (e.seasonNumber !== identity.seasonNumber) return false;
      if (!identity.episodeCode) return true;
      return (e.episodeCodes ?? []).includes(identity.episodeCode);
    });
  }

  async upsertEntry(input: UpsertStrmEntryInput): Promise<StrmEngineEntry> {
    this.upsertEntryCalls += 1;
    const existing = [...this.entries.values()].find(
      (e) => e.accountId === input.accountId && e.localStrmPath === input.localStrmPath,
    );
    const id = existing?.id ?? `entry_${++this.seq}`;
    const record: StrmEngineEntry = {
      id,
      ...input,
    };
    this.entries.set(id, record);
    return record;
  }

  async markEntriesStatus(
    accountId: string,
    entryIds: readonly string[],
    status: StrmEngineEntry["status"],
  ): Promise<void> {
    for (const id of entryIds) {
      const existing = this.entries.get(id);
      if (existing && existing.accountId === accountId) {
        this.entries.set(id, { ...existing, status });
      }
    }
  }

  async touchEntriesLastSeen(
    accountId: string,
    entryIds: readonly string[],
    lastSeenAt: string,
  ): Promise<void> {
    this.touchLastSeenCalls += 1;
    for (const id of entryIds) {
      const existing = this.entries.get(id);
      if (existing && existing.accountId === accountId) {
        this.entries.set(id, { ...existing, lastSeenAt });
      }
    }
  }

  async listDirectoryIndex(
    accountId: string,
    mappingId: string,
  ): Promise<StrmEngineDirectoryIndex[]> {
    const prefix = `${accountId}\0${mappingId}\0`;
    const out: StrmEngineDirectoryIndex[] = [];
    for (const [k, v] of this.dirIndexes) {
      if (k.startsWith(prefix)) out.push(v);
    }
    return out;
  }

  async upsertDirectoryIndexBatch(
    accountId: string,
    mappingId: string,
    records: readonly StrmEngineDirectoryIndex[],
  ): Promise<void> {
    for (const rec of records) {
      this.dirIndexes.set(`${accountId}\0${mappingId}\0${rec.dirPath}`, rec);
    }
  }

  async listConflictsByIdentity(accountId: string, identityKey: string): Promise<StrmEngineConflict[]> {
    return [...this.conflicts.values()].filter(
      (c) => c.accountId === accountId && c.identityKey === identityKey,
    );
  }

  async upsertConflict(input: UpsertStrmConflictInput): Promise<StrmEngineConflict> {
    const existing = [...this.conflicts.values()].find(
      (c) =>
        c.accountId === input.accountId &&
        c.identityKey === input.identityKey &&
        c.incomingSide.openlistPath === input.incomingSide.openlistPath,
    );
    const id = existing?.id ?? `conflict_${++this.seq}`;
    const record: StrmEngineConflict = {
      id,
      ...input,
      status: existing?.status ?? "pending",
    };
    this.conflicts.set(id, record);
    return record;
  }

  async listDeleteEvents(accountId: string): Promise<StrmEngineDeleteEvent[]> {
    return [...this.deleteEvents.values()].filter((e) => e.accountId === accountId);
  }

  async upsertDeleteEvent(input: UpsertStrmDeleteEventInput): Promise<StrmEngineDeleteEvent> {
    const id = `del_${++this.seq}`;
    const record: StrmEngineDeleteEvent = { id, ...input };
    this.deleteEvents.set(id, record);
    return record;
  }

  async updateDeleteEventStatus(
    accountId: string,
    eventId: string,
    patch: {
      status: StrmEngineDeleteEvent["status"];
      fuseReason?: string | null;
      errorMessage?: string | null;
      resolvedAt?: string | null;
    },
  ): Promise<StrmEngineDeleteEvent | null> {
    const existing = this.deleteEvents.get(eventId);
    if (!existing || existing.accountId !== accountId) return null;
    const next: StrmEngineDeleteEvent = { ...existing, ...patch };
    this.deleteEvents.set(eventId, next);
    return next;
  }
}

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const baseSettings: StrmEngineSettings = {
  accountId: "acct_default",
  enabled: true,
  openlistBaseUrl: "http://192.168.1.10:5244",
  urlEncodingMode: "segment",
  dailyReconcileEnabled: true,
  dailyReconcileHour: 3,
  cloudMissingAbortThresholdCount: 10,
  cloudMissingAbortThresholdRatio: 0.15,
  deleteSyncMode: "approval",
  deleteBatchFuseCount: 10,
  deleteDelaySeconds: 15,
};

function createFakeOpenList(
  tree: Record<string, StrmOpenListItem[] | Error>,
  files: Record<string, Uint8Array> = {},
): { port: StrmOpenListPort; downloadCalls: string[] } {
  const downloadCalls: string[] = [];
  const port: StrmOpenListPort = {
    async listDirectory(remotePath) {
      const entry = tree[remotePath];
      if (entry instanceof Error) throw entry;
      return { items: entry ?? [] };
    },
    async downloadFile(remotePath) {
      downloadCalls.push(remotePath);
      const data = files[remotePath];
      if (!data) throw new Error(`404 ${remotePath}`);
      return data;
    },
    async uploadFile() {},
    async removeFiles() {},
  };
  return { port, downloadCalls };
}

describe("strm/strm-sync-engine", () => {
  it("writes .strm atomically and skips rewriting (preserving mtime) when SHA-256 is unchanged", async () => {
    const root = await createTempDir("xunying-atomic-");
    const strmPath = path.join(root, "Movies", "Dune (2024)", "Dune.strm");

    const first = await writeStrmFileAtomic(strmPath, "http://openlist:5244/d/115/Dune.mkv");
    expect(first.status).toBe("written");

    // 手动把 mtime 拨回 2 小时前，确认二次相同内容不会触发重写修改 mtime
    const fixedTime = new Date("2026-01-01T00:00:00.000Z");
    await fs.utimes(strmPath, fixedTime, fixedTime);
    const statBefore = await fs.stat(strmPath);

    const second = await writeStrmFileAtomic(strmPath, "http://openlist:5244/d/115/Dune.mkv");
    expect(second.status).toBe("unchanged");
    expect(second.sha256).toBe(first.sha256);

    const statAfter = await fs.stat(strmPath);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
  });

  it("suspends cross-drive same-movie and same-episode conflicts without overwriting existing .strm", async () => {
    const root = await createTempDir("xunying-conflict-");
    const store = new InMemoryStrmStore();
    const logs: StrmLogEvent[] = [];
    const { port: openlist } = createFakeOpenList({});

    const mapping115: StrmEngineMapping = {
      id: "map_115",
      accountId: "acct_default",
      connectedStorageId: "storage_115",
      storageLabel: "115网盘",
      remoteRootId: "0",
      remoteRootPath: "/Movies",
      openlistPath: "/115/Movies",
      localSubpath: "Movies",
      mediaKind: "movie",
      copySubtitles: false,
      uploadScrapedToCloud: false,
      enabled: true,
    };

    const mappingQuark: StrmEngineMapping = {
      id: "map_quark",
      accountId: "acct_default",
      connectedStorageId: "storage_quark",
      storageLabel: "夸克网盘",
      remoteRootId: "0",
      remoteRootPath: "/Movies",
      openlistPath: "/quark/Movies",
      localSubpath: "Movies",
      mediaKind: "movie",
      copySubtitles: false,
      uploadScrapedToCloud: false,
      enabled: true,
    };

    const engine = new StrmSyncEngine({
      strmRoot: root,
      store,
      openlist,
      logger: { log: (e) => logs.push(e) },
    });

    const labels = new Map<string, string>([
      ["map_115", "115网盘"],
      ["map_quark", "夸克网盘"],
    ]);

    // 1. 115 网盘先落地《沙丘2》2160p REMUX
    const res1 = await engine.syncMediaItem(
      baseSettings,
      {
        mapping: mapping115,
        openlistPath: "/115/Movies/沙丘2 (2024)/沙丘2.2024.2160p.REMUX.HDR.mkv",
        remoteFileId: "fid_115_dune",
        fileName: "沙丘2.2024.2160p.REMUX.HDR.mkv",
        fileSizeBytes: 60_000_000_000,
        localStrmRelPath: "Movies/沙丘2 (2024)/沙丘2.strm",
        mediaType: "movie",
        tmdbId: 693134,
        title: "沙丘2",
        year: 2024,
      },
      labels,
    );
    expect(res1.outcome).toBe("written");

    const originalContent = await fs.readFile(
      path.join(root, "Movies", "沙丘2 (2024)", "沙丘2.strm"),
      "utf8",
    );

    // 2. 夸克网盘又扫到同一部《沙丘2》1080p WEB-DL（即便文件名不同，同 TMDB ID 必须挂起冲突）
    const res2 = await engine.syncMediaItem(
      baseSettings,
      {
        mapping: mappingQuark,
        openlistPath: "/quark/Movies/沙丘2 (2024)/Dune.Part.Two.1080p.WEB-DL.mkv",
        remoteFileId: "fid_quark_dune",
        fileName: "Dune.Part.Two.1080p.WEB-DL.mkv",
        fileSizeBytes: 8_000_000_000,
        localStrmRelPath: "Movies/沙丘2 (2024)/Dune.Part.Two.strm",
        mediaType: "movie",
        tmdbId: 693134,
        title: "沙丘2",
        year: 2024,
      },
      labels,
    );

    expect(res2.outcome).toBe("conflict_suspended");
    expect(res2.conflict?.identityKey).toBe("movie:693134");
    expect(res2.conflict?.existingSide.storageLabel).toBe("115网盘");
    expect(res2.conflict?.existingSide.qualityTag).toBe("2160p · REMUX · HDR");
    expect(res2.conflict?.incomingSide.storageLabel).toBe("夸克网盘");
    expect(res2.conflict?.incomingSide.qualityTag).toBe("1080p · WEB-DL");
    expect(logs.some((l) => l.level === "warn" && l.message.includes("冲突已挂起"))).toBe(true);

    // 原 115 的 .strm 纹丝未动，夸克的 .strm 也未被写入
    const afterContent = await fs.readFile(
      path.join(root, "Movies", "沙丘2 (2024)", "沙丘2.strm"),
      "utf8",
    );
    expect(afterContent).toBe(originalContent);
    await expect(
      fs.access(path.join(root, "Movies", "沙丘2 (2024)", "Dune.Part.Two.strm")),
    ).rejects.toThrow();

    // 3. 若用户裁决为 kept_both，再次同步允许共存且不覆盖已有文件
    const conflictRecord = [...store.conflicts.values()][0]!;
    store.conflicts.set(conflictRecord.id, { ...conflictRecord, status: "kept_both" });

    const res3 = await engine.syncMediaItem(
      baseSettings,
      {
        mapping: mappingQuark,
        openlistPath: "/quark/Movies/沙丘2 (2024)/Dune.Part.Two.1080p.WEB-DL.mkv",
        remoteFileId: "fid_quark_dune",
        fileName: "Dune.Part.Two.1080p.WEB-DL.mkv",
        fileSizeBytes: 8_000_000_000,
        localStrmRelPath: "Movies/沙丘2 (2024)/沙丘2.strm", // 故意传同名路径测试自动后缀避让
        mediaType: "movie",
        tmdbId: 693134,
        title: "沙丘2",
        year: 2024,
      },
      labels,
    );
    expect(res3.outcome).toBe("written");
    expect(res3.entry?.localStrmPath).toBe("Movies/沙丘2 (2024)/沙丘2 [夸克网盘].strm");
    // 原文件仍未被覆盖
    expect(
      await fs.readFile(path.join(root, "Movies", "沙丘2 (2024)", "沙丘2.strm"), "utf8"),
    ).toBe(originalContent);

    // 4. 验证剧集冲突身份键格式
    expect(
      buildConflictIdentityKey({
        mediaType: "tv",
        tmdbId: 66732,
        seasonNumber: 5,
        episodeCode: "E3",
      }),
    ).toBe("tv:66732:S05:E03");
  });

  it("copies matching cloud subtitles (skipping existing same-size and oversized >30MB)", async () => {
    const root = await createTempDir("xunying-subs-");
    const store = new InMemoryStrmStore();
    const subContent = new TextEncoder().encode("1\n00:00:01,000 --> 00:00:03,000\n你好\n");

    const { port: openlist, downloadCalls } = createFakeOpenList(
      {},
      {
        "/115/Movies/Dune/Dune.zh.srt": subContent,
      },
    );

    const mapping: StrmEngineMapping = {
      id: "m1",
      accountId: "acct_default",
      connectedStorageId: "s1",
      storageLabel: "115网盘",
      remoteRootId: "0",
      remoteRootPath: "/Movies",
      openlistPath: "/115/Movies",
      localSubpath: "Movies",
      mediaKind: "movie",
      copySubtitles: true,
      uploadScrapedToCloud: false,
      enabled: true,
    };

    const engine = new StrmSyncEngine({ strmRoot: root, store, openlist });

    const siblings: StrmOpenListItem[] = [
      { name: "Dune.zh.srt", isDir: false, size: subContent.byteLength },
      { name: "Dune.huge.sup", isDir: false, size: 35 * 1024 * 1024 },
    ];

    const first = await engine.syncMediaItem(baseSettings, {
      mapping,
      openlistPath: "/115/Movies/Dune/Dune.mkv",
      fileName: "Dune.mkv",
      siblingSubtitles: siblings,
      siblingVideoCount: 1,
    });
    expect(first.copiedSubtitles).toHaveLength(1);
    expect(downloadCalls).toEqual(["/115/Movies/Dune/Dune.zh.srt"]);
    expect(await fs.readFile(path.join(root, "Movies", "Dune", "Dune.zh.srt"), "utf8")).toContain("你好");

    // 再次同步：同体积已存在字幕直接跳过，不再重复下载
    const second = await engine.syncMediaItem(baseSettings, {
      mapping,
      openlistPath: "/115/Movies/Dune/Dune.mkv",
      fileName: "Dune.mkv",
      siblingSubtitles: siblings,
      siblingVideoCount: 1,
    });
    expect(second.copiedSubtitles).toHaveLength(0);
    expect(downloadCalls).toHaveLength(1);
  });

  it("skips cleanup completely when OpenList listDirectory fails", async () => {
    const root = await createTempDir("xunying-list-fail-");
    const store = new InMemoryStrmStore();
    const mapping: StrmEngineMapping = {
      id: "m1",
      accountId: "acct_default",
      connectedStorageId: "s1",
      storageLabel: "115网盘",
      remoteRootId: "0",
      remoteRootPath: "/Movies",
      openlistPath: "/115/Movies",
      localSubpath: "Movies",
      mediaKind: "movie",
      copySubtitles: false,
      uploadScrapedToCloud: false,
      enabled: true,
    };

    const strmAbs = path.join(root, "Movies", "KeepMe", "KeepMe.strm");
    await writeStrmFileAtomic(strmAbs, "http://openlist:5244/d/115/Movies/KeepMe/KeepMe.mkv");
    await store.upsertEntry({
      accountId: "acct_default",
      mappingId: "m1",
      connectedStorageId: "s1",
      remotePath: "/Movies/KeepMe/KeepMe.mkv",
      openlistPath: "/115/Movies/KeepMe/KeepMe.mkv",
      localStrmPath: "Movies/KeepMe/KeepMe.strm",
      strmHash: "h1",
      status: "active",
      lastSeenAt: "2026-01-01T00:00:00.000Z",
    });

    const { port: openlist } = createFakeOpenList({
      "/115/Movies": new Error("502 Bad Gateway"),
    });

    const engine = new StrmSyncEngine({ strmRoot: root, store, openlist });
    const res = await engine.reconcileMapping(baseSettings, mapping);

    expect(res.cleanupSkippedReason).toBe("list_failed");
    expect(res.deletedCount).toBe(0);
    expect(res.listErrors).toHaveLength(1);
    // 本地 .strm 文件必须完好保留
    await expect(fs.access(strmAbs)).resolves.toBeUndefined();
    expect((await store.listActiveEntries("acct_default")).length).toBe(1);
  });

  it("trips cloud missing circuit breaker when missing count >= 10 and ratio >= 15%", async () => {
    const root = await createTempDir("xunying-fuse-");
    const store = new InMemoryStrmStore();
    const mapping: StrmEngineMapping = {
      id: "m1",
      accountId: "acct_default",
      connectedStorageId: "s1",
      storageLabel: "115网盘",
      remoteRootId: "0",
      remoteRootPath: "/Movies",
      openlistPath: "/115/Movies",
      localSubpath: "Movies",
      mediaKind: "movie",
      copySubtitles: false,
      uploadScrapedToCloud: false,
      enabled: true,
    };

    // 准备 12 部活跃电影，本轮扫描突然只剩 1 部（消失 11/12 = 91.7%，满足 >=10 且 >=15%）
    for (let i = 1; i <= 12; i += 1) {
      const rel = `Movies/Film${i}/Film${i}.strm`;
      await writeStrmFileAtomic(
        path.join(root, rel),
        `http://192.168.1.10:5244/d/115/Movies/Film${i}/Film${i}.mkv`,
      );
      await store.upsertEntry({
        accountId: "acct_default",
        mappingId: "m1",
        connectedStorageId: "s1",
        remotePath: `/Movies/Film${i}/Film${i}.mkv`,
        openlistPath: `/115/Movies/Film${i}/Film${i}.mkv`,
        localStrmPath: rel,
        strmHash: `h_${i}`,
        status: "active",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      });
    }

    const { port: openlist } = createFakeOpenList({
      "/115/Movies": [{ name: "Film1", isDir: true, size: 0 }],
      "/115/Movies/Film1": [{ name: "Film1.mkv", isDir: false, size: 1000 }],
    });

    const engine = new StrmSyncEngine({ strmRoot: root, store, openlist });
    const res = await engine.reconcileMapping(baseSettings, mapping);

    expect(res.circuitBreakerTripped).toBe(true);
    expect(res.cleanupSkippedReason).toBe("circuit_breaker_tripped");
    expect(res.circuitBreakerDetail?.missingCount).toBe(11);
    expect(res.deletedCount).toBe(0);
    // 所有 12 个本地 .strm 文件都未误删
    for (let i = 1; i <= 12; i += 1) {
      await expect(fs.access(path.join(root, `Movies/Film${i}/Film${i}.strm`))).resolves.toBeUndefined();
    }
  });

  it("safely cleans disappeared .strm, residual NFO/artwork and empty movie dirs while preserving mapping root", async () => {
    const root = await createTempDir("xunying-clean-");
    const store = new InMemoryStrmStore();
    const mapping: StrmEngineMapping = {
      id: "m1",
      accountId: "acct_default",
      connectedStorageId: "s1",
      storageLabel: "115网盘",
      remoteRootId: "0",
      remoteRootPath: "/Movies",
      openlistPath: "/115/Movies",
      localSubpath: "Movies",
      embyPathPrefix: "/emby/movies",
      mediaKind: "movie",
      copySubtitles: false,
      uploadScrapedToCloud: false,
      enabled: true,
    };

    // 创建两部电影，其中 GoneMovie 在云端被删除，StayMovie 仍在
    const goneDir = path.join(root, "Movies", "GoneMovie (2023)");
    const stayDir = path.join(root, "Movies", "StayMovie (2024)");
    await writeStrmFileAtomic(
      path.join(goneDir, "GoneMovie.strm"),
      "http://192.168.1.10:5244/d/115/Movies/GoneMovie%20(2023)/GoneMovie.mkv",
    );
    await fs.writeFile(path.join(goneDir, "movie.nfo"), "<movie/>", "utf8");
    await fs.writeFile(path.join(goneDir, "poster.jpg"), "img", "utf8");
    await fs.writeFile(path.join(goneDir, "GoneMovie.zh.srt"), "sub", "utf8");

    await writeStrmFileAtomic(
      path.join(stayDir, "StayMovie.strm"),
      "http://192.168.1.10:5244/d/115/Movies/StayMovie%20(2024)/StayMovie.mkv",
    );

    await store.upsertEntry({
      accountId: "acct_default",
      mappingId: "m1",
      connectedStorageId: "s1",
      remotePath: "/Movies/GoneMovie (2023)/GoneMovie.mkv",
      openlistPath: "/115/Movies/GoneMovie (2023)/GoneMovie.mkv",
      localStrmPath: "Movies/GoneMovie (2023)/GoneMovie.strm",
      strmHash: "h_gone",
      status: "active",
      lastSeenAt: "2026-01-01T00:00:00.000Z",
    });
    await store.upsertEntry({
      accountId: "acct_default",
      mappingId: "m1",
      connectedStorageId: "s1",
      remotePath: "/Movies/StayMovie (2024)/StayMovie.mkv",
      openlistPath: "/115/Movies/StayMovie (2024)/StayMovie.mkv",
      localStrmPath: "Movies/StayMovie (2024)/StayMovie.strm",
      strmHash: "h_stay",
      status: "active",
      lastSeenAt: "2026-01-01T00:00:00.000Z",
    });

    const { port: openlist } = createFakeOpenList({
      "/115/Movies": [
        { name: "@Recycle", isDir: true, size: 0 },
        { name: "StayMovie (2024)", isDir: true, size: 0 },
      ],
      "/115/Movies/StayMovie (2024)": [{ name: "StayMovie.mkv", isDir: false, size: 1000 }],
    });

    const cleanedSignals: string[] = [];
    const engine = new StrmSyncEngine({
      strmRoot: root,
      store,
      openlist,
      onInternalCleanupStart: (p) => cleanedSignals.push(`start:${p}`),
      onInternalCleanupEnd: (p) => cleanedSignals.push(`end:${p}`),
    });

    const res = await engine.reconcileMapping(baseSettings, mapping);
    expect(res.circuitBreakerTripped).toBe(false);
    expect(res.deletedCount).toBe(1);
    expect(cleanedSignals).toEqual([
      "start:Movies/GoneMovie (2023)/GoneMovie.strm",
      "end:Movies/GoneMovie (2023)/GoneMovie.strm",
    ]);
    // GoneMovie 目录及其残余 nfo/jpg/srt 已被彻底清理
    await expect(fs.access(goneDir)).rejects.toThrow();
    // 映射根目录 Movies 与 StayMovie 完好无损
    await expect(fs.access(path.join(root, "Movies"))).resolves.toBeUndefined();
    await expect(fs.access(path.join(stayDir, "StayMovie.strm"))).resolves.toBeUndefined();
    // Emby 精准刷新路径包含受影响条目
    expect(res.affectedEmbyPaths).toContain("/emby/movies/GoneMovie (2023)/GoneMovie.strm");
  });

  it("handles kept_incoming replacement, kept_existing skip, episode-code normalization, malicious subtitle isolation, and reverse nesting guard", async () => {
    const root = await createTempDir("xunying-sync-edges-");
    const store = new InMemoryStrmStore();
    const { port: openlist } = createFakeOpenList({});

    const mappingA: StrmEngineMapping = {
      id: "map_a",
      accountId: "acct_default",
      connectedStorageId: "storage_a",
      storageLabel: "115网盘",
      remoteRootId: "0",
      remoteRootPath: "/TV",
      openlistPath: "/115/TV",
      localSubpath: "TV",
      mediaKind: "tv",
      copySubtitles: true,
      uploadScrapedToCloud: false,
      enabled: true,
    };
    const mappingB: StrmEngineMapping = {
      ...mappingA,
      id: "map_b",
      connectedStorageId: "storage_b",
      storageLabel: "夸克网盘",
      openlistPath: "/quark/TV",
    };

    const engine = new StrmSyncEngine({ strmRoot: root, store, openlist });
    const labels = new Map<string, string>([
      ["map_a", "115网盘"],
      ["map_b", "夸克网盘"],
    ]);

    // 1. 剧集 S05E03 落盘 + 携带恶意路径穿越字幕名，必须不阻断视频 .strm 生成
    const ep1 = await engine.syncMediaItem(
      baseSettings,
      {
        mapping: mappingA,
        openlistPath: "/115/TV/Show/Season 05/Show.S05E03.1080p.mkv",
        remoteFileId: "fid_ep_a",
        fileName: "Show.S05E03.1080p.mkv",
        localStrmRelPath: "TV/Show/Season 05/Show.S05E03.1080p.strm",
        mediaType: "tv",
        tmdbId: 66732,
        title: "怪奇物语",
        seasonNumber: 5,
        episodeCodes: ["S05E03"],
        siblingSubtitles: [{ name: "../../evil.srt", isDir: false, size: 10 }],
      },
      labels,
    );
    expect(ep1.outcome).toBe("written");

    // 2. 夸克网盘用不同集号写法 "E3" 入库同集 -> 归一化匹配触发冲突挂起
    const epConflict = await engine.syncMediaItem(
      baseSettings,
      {
        mapping: mappingB,
        openlistPath: "/quark/TV/Show/Season 05/Show.S05E03.2160p.mkv",
        remoteFileId: "fid_ep_b",
        fileName: "Show.S05E03.2160p.mkv",
        localStrmRelPath: "TV/Show/Season 05/Show.S05E03.2160p.strm",
        mediaType: "tv",
        tmdbId: 66732,
        title: "怪奇物语",
        seasonNumber: 5,
        episodeCodes: ["E3"],
      },
      labels,
    );
    expect(epConflict.outcome).toBe("conflict_suspended");
    expect(epConflict.conflict?.identityKey).toBe("tv:66732:S05:E03");

    // 3. 裁决 kept_existing -> 跳过夸克版本
    const conflictRec = epConflict.conflict!;
    store.conflicts.set(conflictRec.id, { ...conflictRec, status: "kept_existing" });
    const skippedRes = await engine.syncMediaItem(
      baseSettings,
      {
        mapping: mappingB,
        openlistPath: "/quark/TV/Show/Season 05/Show.S05E03.2160p.mkv",
        remoteFileId: "fid_ep_b",
        fileName: "Show.S05E03.2160p.mkv",
        localStrmRelPath: "TV/Show/Season 05/Show.S05E03.2160p.strm",
        mediaType: "tv",
        tmdbId: 66732,
        title: "怪奇物语",
        seasonNumber: 5,
        episodeCodes: ["E3"],
      },
      labels,
    );
    expect(skippedRes.outcome).toBe("skipped_resolution");

    // 4. 改裁决为 kept_incoming -> 写入新文件并停用+清理异名旧 .strm
    store.conflicts.set(conflictRec.id, { ...conflictRec, status: "kept_incoming" });
    const replacedRes = await engine.syncMediaItem(
      baseSettings,
      {
        mapping: mappingB,
        openlistPath: "/quark/TV/Show/Season 05/Show.S05E03.2160p.mkv",
        remoteFileId: "fid_ep_b",
        fileName: "Show.S05E03.2160p.mkv",
        localStrmRelPath: "TV/Show/Season 05/Show.S05E03.2160p.strm",
        mediaType: "tv",
        tmdbId: 66732,
        title: "怪奇物语",
        seasonNumber: 5,
        episodeCodes: ["E3"],
      },
      labels,
    );
    expect(replacedRes.outcome).toBe("written");
    await expect(
      fs.access(path.join(root, "TV/Show/Season 05/Show.S05E03.1080p.strm")),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(root, "TV/Show/Season 05/Show.S05E03.2160p.strm")),
    ).resolves.toBeUndefined();
    expect(store.entries.get(ep1.entry!.id)?.status).toBe("deleted_local");

    // 5. 反向目录嵌套校验：remoteRootPath 落在 mappingLocalRootAbs 内部也必须报错
    const nestedMapping: StrmEngineMapping = {
      ...mappingA,
      remoteRootPath: path.join(root, "TV", "nested-source"),
    };
    await expect(engine.reconcileMapping(baseSettings, nestedMapping)).rejects.toThrow(/嵌套/);
  });

  it("evaluates daily reconcile schedule accurately", () => {
    const at2am = new Date(2026, 4, 10, 2, 30, 0);
    const at3am = new Date(2026, 4, 10, 3, 0, 0);
    expect(shouldRunDailyReconcile(baseSettings, at2am, null)).toBe(false);
    expect(shouldRunDailyReconcile(baseSettings, at3am, null)).toBe(true);
    expect(shouldRunDailyReconcile(baseSettings, at3am, "2026-05-10")).toBe(false);
    expect(shouldRunDailyReconcile({ ...baseSettings, dailyReconcileEnabled: false }, at3am, null)).toBe(false);
  });

  it("reuses persisted directory index and skips unchanged videos via fast-path", async () => {
    const root = await createTempDir("strm-fast-");
    const store = new InMemoryStrmStore();
    const listCalls: string[] = [];
    const dirs: Record<string, StrmOpenListItem[]> = {
      "/quark/Movies": [
        { name: "Dune (2021)", isDir: true, size: 0, modified: "2026-12-01T00:00:00Z" },
        { name: "Interstellar (2014)", isDir: true, size: 0, modified: "2026-12-01T00:00:00Z" },
      ],
      "/quark/Movies/Dune (2021)": [
        { name: "Dune.2021.2160p.mkv", isDir: false, size: 1000, sign: "s1" },
      ],
      "/quark/Movies/Interstellar (2014)": [
        { name: "Interstellar.2014.2160p.mkv", isDir: false, size: 2000, sign: "s2" },
      ],
    };
    const openlist: StrmOpenListPort = {
      async listDirectory(remotePath) {
        listCalls.push(remotePath);
        return { items: dirs[remotePath] ?? [] };
      },
      async downloadFile() {
        return new Uint8Array();
      },
      async uploadFile() {},
      async removeFiles() {},
    };
    const mapping: StrmEngineMapping = {
      id: "map_idx_1",
      accountId: "acct_default",
      connectedStorageId: "st_q",
      storageLabel: "夸克",
      remoteRootId: "r_q",
      remoteRootPath: "/Movies",
      openlistPath: "/quark/Movies",
      localSubpath: "Movies",
      mediaKind: "movie",
      copySubtitles: false,
      uploadScrapedToCloud: false,
      enabled: true,
    };

    const nowTime = new Date("2026-12-21T10:00:00Z");
    const engine = new StrmSyncEngine({
      strmRoot: root,
      store,
      openlist,
      minDirListIntervalMs: 0,
      now: () => nowTime,
      sleep: async () => {},
    });

    // 首次同步：全量实查 3 个目录，写入 2 个 STRM 并建立目录索引
    const first = await engine.reconcileMapping(baseSettings, mapping);
    expect(first.remoteDirsListed).toBe(3);
    expect(first.indexedDirsReused).toBe(0);
    expect(first.writtenCount).toBe(2);
    expect(listCalls).toHaveLength(3);
    expect(store.upsertEntryCalls).toBe(2);

    // 二次同步：顶层目录必查，但两个子目录 modified 未变 → 0 次云端请求，且 2 个视频命中 Fast-Path
    listCalls.length = 0;
    store.upsertEntryCalls = 0;
    const second = await engine.reconcileMapping(baseSettings, mapping);
    expect(listCalls).toEqual(["/quark/Movies"]);
    expect(second.remoteDirsListed).toBe(1);
    expect(second.indexedDirsReused).toBe(2);
    expect(second.fastSkippedVideos).toBe(2);
    expect(second.unchangedCount).toBe(2);
    expect(second.deletedCount).toBe(0);
    expect(store.upsertEntryCalls).toBe(0);
    expect(store.touchLastSeenCalls).toBe(1);

    // 仅 Dune 子目录 modified 变化（新增续作），Interstellar 未变 → 只穿透 Dune，Interstellar 仍命中索引
    dirs["/quark/Movies"] = [
      { name: "Dune (2021)", isDir: true, size: 0, modified: "2026-12-02T00:00:00Z" },
      { name: "Interstellar (2014)", isDir: true, size: 0, modified: "2026-12-01T00:00:00Z" },
    ];
    dirs["/quark/Movies/Dune (2021)"] = [
      { name: "Dune.2021.2160p.mkv", isDir: false, size: 1000, sign: "s1" },
      { name: "Dune.Part.Two.2024.2160p.mkv", isDir: false, size: 3000, sign: "s3" },
    ];
    listCalls.length = 0;
    const third = await engine.reconcileMapping(baseSettings, mapping);
    expect(listCalls.sort()).toEqual(["/quark/Movies", "/quark/Movies/Dune (2021)"]);
    expect(third.remoteDirsListed).toBe(2);
    expect(third.indexedDirsReused).toBe(1);
    expect(third.writtenCount).toBe(1);
    expect(third.fastSkippedVideos).toBe(2);

    // refresh: true 时强制穿透全部目录忽略索引
    listCalls.length = 0;
    const forced = await engine.reconcileMapping(baseSettings, mapping, { refresh: true });
    expect(forced.remoteDirsListed).toBe(3);
    expect(forced.indexedDirsReused).toBe(0);
    expect(listCalls).toHaveLength(3);
  });

  it("backs off and retries when OpenList directory listing hits 429 rate limit", async () => {
    const root = await createTempDir("strm-fast-");
    const store = new InMemoryStrmStore();
    const logs: StrmLogEvent[] = [];
    const sleeps: number[] = [];
    let attempts = 0;

    const openlist: StrmOpenListPort = {
      async listDirectory() {
        attempts += 1;
        if (attempts <= 2) {
          const err = Object.assign(new Error("HTTP 429 Too Many Requests"), { statusCode: 429 });
          throw err;
        }
        return {
          items: [{ name: "Retry.Movie.2026.mkv", isDir: false, size: 500, sign: "ok" }],
        };
      },
      async downloadFile() {
        return new Uint8Array();
      },
      async uploadFile() {},
      async removeFiles() {},
    };
    const mapping: StrmEngineMapping = {
      id: "map_rl_1",
      accountId: "acct_default",
      connectedStorageId: "st_q",
      storageLabel: "夸克",
      remoteRootId: "r_q",
      remoteRootPath: "/Movies",
      openlistPath: "/quark/Movies",
      localSubpath: "Movies",
      mediaKind: "movie",
      copySubtitles: false,
      uploadScrapedToCloud: false,
      enabled: true,
    };

    const engine = new StrmSyncEngine({
      strmRoot: root,
      store,
      openlist,
      logger: { log: (ev) => logs.push(ev) },
      minDirListIntervalMs: 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const res = await engine.reconcileMapping(baseSettings, mapping);
    expect(attempts).toBe(3);
    expect(res.listErrors).toHaveLength(0);
    expect(res.writtenCount).toBe(1);
    expect(sleeps.some((ms) => ms >= 1500)).toBe(true);
    expect(logs.some((ev) => ev.level === "warn" && ev.message.includes("限流"))).toBe(true);
  });
});
