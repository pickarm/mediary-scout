import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  StrmCloudDeletePort,
  StrmEngineConflict,
  StrmEngineDeleteEvent,
  StrmEngineEntry,
  StrmEngineMapping,
  StrmEngineSettings,
  StrmStorePort,
  UpsertStrmConflictInput,
  UpsertStrmDeleteEventInput,
  UpsertStrmEntryInput,
} from "../src/strm/engine-ports.js";
import {
  ensureStrmMountSentinel,
  LocalDeleteWatcher,
  parseEmbyDeleteWebhookPayload,
  STRM_SENTINEL_FILENAME,
  verifyStrmMountSentinel,
} from "../src/strm/local-delete-watcher.js";
import { writeStrmFileAtomic } from "../src/strm/strm-sync-engine.js";
import { hashStrmContent } from "../src/strm/url-builder.js";

class InMemoryDeleteStore implements StrmStorePort {
  entries = new Map<string, StrmEngineEntry>();
  deleteEvents = new Map<string, StrmEngineDeleteEvent>();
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

  async findEntryById(accountId: string, entryId: string): Promise<StrmEngineEntry | null> {
    const e = this.entries.get(entryId);
    return e && e.accountId === accountId ? e : null;
  }

  async findEntriesByIdentity(): Promise<StrmEngineEntry[]> {
    return [];
  }

  async upsertEntry(input: UpsertStrmEntryInput): Promise<StrmEngineEntry> {
    const existing = [...this.entries.values()].find(
      (e) => e.accountId === input.accountId && e.localStrmPath === input.localStrmPath,
    );
    const id = existing?.id ?? `entry_${++this.seq}`;
    const record: StrmEngineEntry = { id, ...input };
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

  async upsertConflict(_input: UpsertStrmConflictInput): Promise<StrmEngineConflict> {
    throw new Error("not used");
  }

  async listDeleteEvents(
    accountId: string,
    opts?: { statuses?: readonly StrmEngineDeleteEvent["status"][]; sinceIso?: string },
  ): Promise<StrmEngineDeleteEvent[]> {
    const sinceMs = opts?.sinceIso ? Date.parse(opts.sinceIso) : null;
    return [...this.deleteEvents.values()].filter((ev) => {
      if (ev.accountId !== accountId) return false;
      if (opts?.statuses && !opts.statuses.includes(ev.status)) return false;
      if (sinceMs !== null && Number.isFinite(sinceMs) && Date.parse(ev.detectedAt) < sinceMs) {
        return false;
      }
      return true;
    });
  }

  async findDeleteEventById(accountId: string, eventId: string): Promise<StrmEngineDeleteEvent | null> {
    const ev = this.deleteEvents.get(eventId);
    return ev && ev.accountId === accountId ? ev : null;
  }

  async upsertDeleteEvent(input: UpsertStrmDeleteEventInput): Promise<StrmEngineDeleteEvent> {
    const existing = [...this.deleteEvents.values()].find(
      (ev) =>
        ev.accountId === input.accountId &&
        ev.localStrmPath === input.localStrmPath &&
        (ev.status === "observing" || ev.status === "pending_approval"),
    );
    const id = existing?.id ?? `del_${++this.seq}`;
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

const defaultMapping: StrmEngineMapping = {
  id: "m1",
  accountId: "acct_default",
  connectedStorageId: "storage_115",
  storageLabel: "115网盘",
  remoteRootId: "0",
  remoteRootPath: "/Movies",
  openlistPath: "/115/Movies",
  localSubpath: "Movies",
  embyPathPrefix: "/emby/movies",
  mediaKind: "movie",
  copySubtitles: true,
  uploadScrapedToCloud: false,
  enabled: true,
};

function makeSettings(overrides: Partial<StrmEngineSettings> = {}): StrmEngineSettings {
  return {
    accountId: "acct_default",
    enabled: true,
    openlistBaseUrl: "http://192.168.1.10:5244",
    urlEncodingMode: "segment",
    cloudMissingAbortThresholdCount: 10,
    cloudMissingAbortThresholdRatio: 0.15,
    deleteSyncMode: "auto_safe",
    deleteBatchFuseCount: 10,
    deleteDelaySeconds: 15,
    ...overrides,
  };
}

describe("strm/local-delete-watcher", () => {
  describe("Layer 1 Fuse: mount sentinel", () => {
    it("creates and verifies sentinel file, and trips immediately if sentinel is missing or corrupted", async () => {
      const root = await createTempDir("xunying-sentinel-");

      const before = await verifyStrmMountSentinel(root);
      expect(before.healthy).toBe(false);

      const created = await ensureStrmMountSentinel(root);
      expect(created.created).toBe(true);
      expect(path.basename(created.sentinelPath)).toBe(STRM_SENTINEL_FILENAME);

      const second = await ensureStrmMountSentinel(root);
      expect(second.created).toBe(false);
      expect(second.payload.instanceId).toBe(created.payload.instanceId);

      const healthy = await verifyStrmMountSentinel(root);
      expect(healthy.healthy).toBe(true);

      // 破坏暗哨内容应立即报错熔断
      await fs.writeFile(created.sentinelPath, "{bad-json", "utf8");
      expect((await verifyStrmMountSentinel(root)).healthy).toBe(false);
    });

    it("refuses any cloud deletion when mount sentinel is missing", async () => {
      const root = await createTempDir("xunying-no-sentinel-");
      const store = new InMemoryDeleteStore();
      let nativeCalls = 0;
      let openlistCalls = 0;

      await store.upsertEntry({
        accountId: "acct_default",
        mappingId: "m1",
        connectedStorageId: "storage_115",
        remoteFileId: "fid_1",
        remotePath: "/Movies/Dune/Dune.mkv",
        openlistPath: "/115/Movies/Dune/Dune.mkv",
        localStrmPath: "Movies/Dune/Dune.strm",
        strmHash: "h1",
        status: "active",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      });

      const watcher = new LocalDeleteWatcher({
        strmRoot: root,
        store,
        cloudDelete: {
          async deleteCloudFile() {
            nativeCalls += 1;
            return { ok: true };
          },
        },
        openlist: {
          async removeFiles() {
            openlistCalls += 1;
          },
        },
      });

      const scanRes = await watcher.scanLocalDeletions(makeSettings(), [defaultMapping]);
      expect(scanRes.fuseTripped).toBe(true);
      expect(scanRes.fuseReason).toContain("挂载暗哨");
      expect(nativeCalls).toBe(0);
      expect(openlistCalls).toBe(0);
    });
  });

  describe("Emby Webhook dual-format parser (JSON + multipart/form-data + urlencoded)", () => {
    const samplePayload = {
      Event: "library.deleted",
      Item: {
        Id: "item_99",
        Name: "沙丘2",
        Type: "Movie",
        Path: "/emby/movies/沙丘2 (2024)/沙丘2.strm",
        ProviderIds: { Tmdb: "693134", Imdb: "tt15239678" },
      },
    };

    it("parses pure application/json delete webhook payloads", () => {
      const parsed = parseEmbyDeleteWebhookPayload({
        contentType: "application/json; charset=utf-8",
        rawBody: JSON.stringify(samplePayload),
      });
      expect(parsed).toEqual({
        event: "library.deleted",
        itemPath: "/emby/movies/沙丘2 (2024)/沙丘2.strm",
        itemType: "Movie",
        itemName: "沙丘2",
        itemId: "item_99",
        providerIds: { Tmdb: "693134", Imdb: "tt15239678" },
      });
    });

    it("parses multipart/form-data with data field (Emby / MoviePilot format)", () => {
      const boundary = "----WebKitFormBoundary7MA4YWxkTrZu0gW";
      const multipartBody = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="data"',
        "Content-Type: application/json",
        "",
        JSON.stringify({
          Event: "item.deleted",
          Item: {
            Name: "第 3 集",
            SeriesName: "怪奇物语",
            Type: "Episode",
            Path: "/emby/tv/怪奇物语/Season 05/S05E03.strm",
            ParentIndexNumber: 5,
            IndexNumber: 3,
            ProviderIds: { Tmdb: "66732" },
          },
        }),
        `--${boundary}--`,
        "",
      ].join("\r\n");

      const parsed = parseEmbyDeleteWebhookPayload({
        contentType: `multipart/form-data; boundary=${boundary}`,
        rawBody: multipartBody,
      });
      expect(parsed).toEqual({
        event: "item.deleted",
        itemPath: "/emby/tv/怪奇物语/Season 05/S05E03.strm",
        itemType: "Episode",
        itemName: "第 3 集",
        seriesName: "怪奇物语",
        seasonNumber: 5,
        episodeNumber: 3,
        providerIds: { Tmdb: "66732" },
      });
    });

    it("parses x-www-form-urlencoded data= and pre-extracted formDataField, and ignores non-delete events", () => {
      const encoded = `data=${encodeURIComponent(JSON.stringify(samplePayload))}`;
      expect(
        parseEmbyDeleteWebhookPayload({
          contentType: "application/x-www-form-urlencoded",
          rawBody: encoded,
        })?.itemName,
      ).toBe("沙丘2");

      expect(
        parseEmbyDeleteWebhookPayload({
          formDataField: JSON.stringify(samplePayload),
        })?.event,
      ).toBe("library.deleted");

      expect(
        parseEmbyDeleteWebhookPayload({
          contentType: "application/json",
          rawBody: JSON.stringify({ Event: "playback.start", Item: samplePayload.Item }),
        }),
      ).toBeNull();
    });
  });

  describe("Layer 2 Fuse: 15-second delay & anti-rename re-verification", () => {
    it("cancels cloud delete when a renamed sibling .strm pointing to the same cloud file appears within 15s", async () => {
      const root = await createTempDir("xunying-rename-");
      await ensureStrmMountSentinel(root);
      await fs.mkdir(path.join(root, "Movies", "Dune"), { recursive: true });

      const strmUrl = "http://192.168.1.10:5244/d/115/Movies/Dune/Dune.2160p.mkv";
      const store = new InMemoryDeleteStore();
      await store.upsertEntry({
        accountId: "acct_default",
        mappingId: "m1",
        connectedStorageId: "storage_115",
        remoteFileId: "fid_dune",
        remotePath: "/Movies/Dune/Dune.2160p.mkv",
        openlistPath: "/115/Movies/Dune/Dune.2160p.mkv",
        localStrmPath: "Movies/Dune/Dune.Old.strm",
        strmHash: hashStrmContent(strmUrl),
        status: "active",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      });
      // 同时在映射下留另一部存活电影，避免触发「整映射目录突空」
      await writeStrmFileAtomic(
        path.join(root, "Movies", "Other", "Other.strm"),
        "http://192.168.1.10:5244/d/115/Movies/Other/Other.mkv",
      );
      await store.upsertEntry({
        accountId: "acct_default",
        mappingId: "m1",
        connectedStorageId: "storage_115",
        remoteFileId: "fid_other",
        remotePath: "/Movies/Other/Other.mkv",
        openlistPath: "/115/Movies/Other/Other.mkv",
        localStrmPath: "Movies/Other/Other.strm",
        strmHash: "h_other",
        status: "active",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      });

      // 模拟用户把 Dune.Old.strm 重命名为 Dune.New.strm（原文件消失，同目录出现指向同一云端文件的新 .strm）
      await writeStrmFileAtomic(path.join(root, "Movies", "Dune", "Dune.New.strm"), strmUrl);

      let currentTime = Date.parse("2026-05-01T10:00:00.000Z");
      let cloudDeleteCalls = 0;

      const watcher = new LocalDeleteWatcher({
        strmRoot: root,
        store,
        now: () => new Date(currentTime),
        cloudDelete: {
          async deleteCloudFile() {
            cloudDeleteCalls += 1;
            return { ok: true };
          },
        },
      });

      // t=0s：首次巡检，仅进入 observing 观察期，绝不删除
      const tick1 = await watcher.scanLocalDeletions(makeSettings({ deleteDelaySeconds: 15 }), [
        defaultMapping,
      ]);
      expect(tick1.newlyObserved).toBe(1);
      expect(tick1.deletedCloud).toBe(0);
      expect(cloudDeleteCalls).toBe(0);

      // t=10s：未满 15 秒，仍保持 observing
      currentTime += 10_000;
      const tick2 = await watcher.scanLocalDeletions(makeSettings({ deleteDelaySeconds: 15 }), [
        defaultMapping,
      ]);
      expect(tick2.deletedCloud).toBe(0);
      expect(tick2.canceledAsRename).toBe(0);

      // t=16s：满 15 秒复核 -> 发现同目录 Dune.New.strm 指向同一云端文件 -> 识别为改名并取消删云端！
      currentTime += 6_000;
      const tick3 = await watcher.scanLocalDeletions(makeSettings({ deleteDelaySeconds: 15 }), [
        defaultMapping,
      ]);
      expect(tick3.canceledAsRename).toBe(1);
      expect(tick3.deletedCloud).toBe(0);
      expect(cloudDeleteCalls).toBe(0);
    });
  });

  describe("Layer 3 Fuse: batch threshold, empty-mapping fuse, approval & cloud delete priority", () => {
    it("trips batch fuse when > deleteBatchFuseCount files disappear within 5 minutes", async () => {
      const root = await createTempDir("xunying-batch-fuse-");
      await ensureStrmMountSentinel(root);
      await fs.mkdir(path.join(root, "Movies"), { recursive: true });

      const store = new InMemoryDeleteStore();
      // 保留 1 个文件存活 + 11 个文件消失（阈值 10）
      await writeStrmFileAtomic(
        path.join(root, "Movies", "Stay", "Stay.strm"),
        "http://192.168.1.10:5244/d/115/Movies/Stay/Stay.mkv",
      );
      await store.upsertEntry({
        accountId: "acct_default",
        mappingId: "m1",
        connectedStorageId: "storage_115",
        remoteFileId: "fid_stay",
        remotePath: "/Movies/Stay/Stay.mkv",
        openlistPath: "/115/Movies/Stay/Stay.mkv",
        localStrmPath: "Movies/Stay/Stay.strm",
        strmHash: "h_stay",
        status: "active",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      });

      for (let i = 1; i <= 11; i += 1) {
        await store.upsertEntry({
          accountId: "acct_default",
          mappingId: "m1",
          connectedStorageId: "storage_115",
          remoteFileId: `fid_${i}`,
          remotePath: `/Movies/Gone${i}/Gone${i}.mkv`,
          openlistPath: `/115/Movies/Gone${i}/Gone${i}.mkv`,
          localStrmPath: `Movies/Gone${i}/Gone${i}.strm`,
          strmHash: `h_${i}`,
          status: "active",
          lastSeenAt: "2026-01-01T00:00:00.000Z",
        });
      }

      let cloudDeletes = 0;
      const watcher = new LocalDeleteWatcher({
        strmRoot: root,
        store,
        cloudDelete: {
          async deleteCloudFile() {
            cloudDeletes += 1;
            return { ok: true };
          },
        },
      });

      const res = await watcher.scanLocalDeletions(
        makeSettings({ deleteBatchFuseCount: 10, deleteDelaySeconds: 0 }),
        [defaultMapping],
      );

      expect(res.fuseTripped).toBe(true);
      expect(res.trippedEvents).toBe(11);
      expect(res.deletedCloud).toBe(0);
      expect(cloudDeletes).toBe(0);
    });

    it("prefers native drive delete (with remoteFileId), falls back to OpenList remove without remoteFileId, cleans local residuals, and supports reject-restore", async () => {
      const root = await createTempDir("xunying-delete-exec-");
      await ensureStrmMountSentinel(root);
      const store = new InMemoryDeleteStore();

      // 保持一个存活影片防止整目录突空
      await writeStrmFileAtomic(
        path.join(root, "Movies", "Keep", "Keep.strm"),
        "http://192.168.1.10:5244/d/115/Movies/Keep/Keep.mkv",
      );
      await store.upsertEntry({
        accountId: "acct_default",
        mappingId: "m1",
        connectedStorageId: "storage_115",
        remoteFileId: "fid_keep",
        remotePath: "/Movies/Keep/Keep.mkv",
        openlistPath: "/115/Movies/Keep/Keep.mkv",
        localStrmPath: "Movies/Keep/Keep.strm",
        strmHash: "h_keep",
        status: "active",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      });

      // 影片 A：有 remoteFileId，且本地残余 nfo/thumb/srt
      const dirA = path.join(root, "Movies", "FilmA");
      await fs.mkdir(dirA, { recursive: true });
      await fs.writeFile(path.join(dirA, "FilmA.nfo"), "<movie/>", "utf8");
      await fs.writeFile(path.join(dirA, "FilmA-thumb.jpg"), "img", "utf8");
      await fs.writeFile(path.join(dirA, "FilmA.zh.srt"), "sub", "utf8");
      await store.upsertEntry({
        accountId: "acct_default",
        mappingId: "m1",
        connectedStorageId: "storage_115",
        remoteFileId: "fid_A",
        remotePath: "/Movies/FilmA/FilmA.mkv",
        openlistPath: "/115/Movies/FilmA/FilmA.mkv",
        localStrmPath: "Movies/FilmA/FilmA.strm",
        title: "影片A",
        strmHash: "h_a",
        status: "active",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      });

      // 影片 B：无 remoteFileId（应回退 OpenList /api/fs/remove）
      await store.upsertEntry({
        accountId: "acct_default",
        mappingId: "m1",
        connectedStorageId: "storage_115",
        remoteFileId: null,
        remotePath: "/Movies/FilmB/FilmB.mkv",
        openlistPath: "/115/Movies/FilmB/FilmB.mkv",
        localStrmPath: "Movies/FilmB/FilmB.strm",
        title: "影片B",
        strmHash: "h_b",
        status: "active",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      });

      // 影片 C：用于测试「审批模式 + 驳回一键恢复本地 STRM」
      await store.upsertEntry({
        accountId: "acct_default",
        mappingId: "m1",
        connectedStorageId: "storage_115",
        remoteFileId: "fid_C",
        remotePath: "/Movies/FilmC/FilmC.mkv",
        openlistPath: "/115/Movies/FilmC/FilmC.mkv",
        localStrmPath: "Movies/FilmC/FilmC.strm",
        title: "影片C",
        strmHash: "h_c",
        status: "active",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      });

      const nativeCalls: Array<{ connectedStorageId: string; remoteFileId: string }> = [];
      const openlistRemoveCalls: Array<{ dirPath: string; names: readonly string[] }> = [];

      const cloudDelete: StrmCloudDeletePort = {
        async deleteCloudFile(req) {
          nativeCalls.push({
            connectedStorageId: req.connectedStorageId,
            remoteFileId: req.remoteFileId,
          });
          return { ok: true };
        },
      };

      const watcher = new LocalDeleteWatcher({
        strmRoot: root,
        store,
        cloudDelete,
        openlist: {
          async removeFiles(dirPath, names) {
            openlistRemoveCalls.push({ dirPath, names });
          },
        },
      });

      // 1. 审批模式下通过 Emby Webhook 触发影片 A / B / C 删片 -> 全部进入 pending_approval，不删云端
      const hookA = await watcher.handleEmbyDeleteWebhook({
        settings: makeSettings({ deleteSyncMode: "approval" }),
        mappings: [defaultMapping],
        contentType: "application/json",
        rawBody: JSON.stringify({
          Event: "library.deleted",
          Item: { Name: "影片A", Type: "Movie", Path: "/emby/movies/FilmA/FilmA.strm" },
        }),
      });
      const hookB = await watcher.handleEmbyDeleteWebhook({
        settings: makeSettings({ deleteSyncMode: "approval" }),
        mappings: [defaultMapping],
        contentType: "application/json",
        rawBody: JSON.stringify({
          Event: "library.deleted",
          Item: { Name: "影片B", Type: "Movie", Path: "/emby/movies/FilmB/FilmB.strm" },
        }),
      });
      const hookC = await watcher.handleEmbyDeleteWebhook({
        settings: makeSettings({ deleteSyncMode: "approval" }),
        mappings: [defaultMapping],
        contentType: "application/json",
        rawBody: JSON.stringify({
          Event: "library.deleted",
          Item: { Name: "影片C", Type: "Movie", Path: "/emby/movies/FilmC/FilmC.strm" },
        }),
      });

      expect(hookA.events[0]?.status).toBe("pending_approval");
      expect(hookB.events[0]?.status).toBe("pending_approval");
      expect(hookC.events[0]?.status).toBe("pending_approval");
      expect(nativeCalls).toHaveLength(0);
      expect(openlistRemoveCalls).toHaveLength(0);

      // 2. 批准影片 A（有 remoteFileId）-> 走网盘原生删除，并清理本地残余与空目录 FilmA（保留 Movies 映射根）
      const approveA = await watcher.approveDeleteEvent({
        settings: makeSettings({ deleteSyncMode: "approval" }),
        eventId: hookA.events[0]!.id,
        mappings: [defaultMapping],
      });
      expect(approveA.ok).toBe(true);
      expect(approveA.event?.status).toBe("deleted_cloud");
      expect(nativeCalls).toEqual([{ connectedStorageId: "storage_115", remoteFileId: "fid_A" }]);
      expect(openlistRemoveCalls).toHaveLength(0);
      await expect(fs.access(dirA)).rejects.toThrow();
      await expect(fs.access(path.join(root, "Movies"))).resolves.toBeUndefined();
      await expect(fs.access(path.join(root, STRM_SENTINEL_FILENAME))).resolves.toBeUndefined();

      // 3. 批准影片 B（无 remoteFileId）-> 回退 OpenList /api/fs/remove
      const approveB = await watcher.approveDeleteEvent({
        settings: makeSettings({ deleteSyncMode: "approval" }),
        eventId: hookB.events[0]!.id,
        mappings: [defaultMapping],
      });
      expect(approveB.ok).toBe(true);
      expect(openlistRemoveCalls).toEqual([
        { dirPath: "/115/Movies/FilmB", names: ["FilmB.mkv"] },
      ]);

      // 4. 驳回影片 C -> 不删云端，且一键重建本地 FilmC.strm
      const rejectC = await watcher.rejectAndRestoreDeleteEvent({
        settings: makeSettings({ deleteSyncMode: "approval" }),
        eventId: hookC.events[0]!.id,
      });
      expect(rejectC.ok).toBe(true);
      expect(rejectC.event?.status).toBe("rejected_restored");
      const restoredContent = await fs.readFile(
        path.join(root, "Movies", "FilmC", "FilmC.strm"),
        "utf8",
      );
      expect(restoredContent).toBe("http://192.168.1.10:5244/d/115/Movies/FilmC/FilmC.mkv");

      // 5. 状态机防御：已删云端(deleted_cloud)不可重复审批也不可驳回重建；已恢复(rejected_restored)不可再审批
      const reApproveA = await watcher.approveDeleteEvent({
        settings: makeSettings({ deleteSyncMode: "approval" }),
        eventId: hookA.events[0]!.id,
        mappings: [defaultMapping],
      });
      expect(reApproveA.ok).toBe(false);
      const restoreDeletedA = await watcher.rejectAndRestoreDeleteEvent({
        settings: makeSettings({ deleteSyncMode: "approval" }),
        eventId: hookA.events[0]!.id,
      });
      expect(restoreDeletedA.ok).toBe(false);
      const reApproveC = await watcher.approveDeleteEvent({
        settings: makeSettings({ deleteSyncMode: "approval" }),
        eventId: hookC.events[0]!.id,
        mappings: [defaultMapping],
      });
      expect(reApproveC.ok).toBe(false);
    });

    it("does not misclassify prefix-similar filenames (A.mp4 vs A.mp40) as rename and trips fuse when Emby deletes entire mapping root", async () => {
      const root = await createTempDir("xunying-delete-edges-");
      await ensureStrmMountSentinel(root);
      await fs.mkdir(path.join(root, "Movies", "Series"), { recursive: true });

      const store = new InMemoryDeleteStore();
      // 同目录存在 A.mp40 的 .strm，不能把 A.mp4 的真删除误判成改名！
      await writeStrmFileAtomic(
        path.join(root, "Movies", "Series", "A.mp40.strm"),
        "http://192.168.1.10:5244/d/115/Movies/Series/A.mp40",
      );
      await store.upsertEntry({
        accountId: "acct_default",
        mappingId: "m1",
        connectedStorageId: "storage_115",
        remoteFileId: "fid_a40",
        remotePath: "/Movies/Series/A.mp40",
        openlistPath: "/115/Movies/Series/A.mp40",
        localStrmPath: "Movies/Series/A.mp40.strm",
        strmHash: hashStrmContent("http://192.168.1.10:5244/d/115/Movies/Series/A.mp40"),
        status: "active",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      });
      await store.upsertEntry({
        accountId: "acct_default",
        mappingId: "m1",
        connectedStorageId: "storage_115",
        remoteFileId: "fid_a",
        remotePath: "/Movies/Series/A.mp4",
        openlistPath: "/115/Movies/Series/A.mp4",
        localStrmPath: "Movies/Series/A.strm",
        strmHash: hashStrmContent("http://192.168.1.10:5244/d/115/Movies/Series/A.mp4"),
        status: "active",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
      });

      const deletedIds: string[] = [];
      let nowMs = Date.parse("2026-05-01T12:00:00.000Z");
      const watcher = new LocalDeleteWatcher({
        strmRoot: root,
        store,
        now: () => new Date(nowMs),
        cloudDelete: {
          async deleteCloudFile(req) {
            deletedIds.push(req.remoteFileId);
            return { ok: true };
          },
        },
      });

      // t=0s 发现 A.strm 消失，t=16s 复核 -> A.mp40.strm 不是 A.mp4 的改名，应正常执行删除
      await watcher.scanLocalDeletions(makeSettings({ deleteDelaySeconds: 15 }), [defaultMapping]);
      nowMs += 16_000;
      const scanRes = await watcher.scanLocalDeletions(makeSettings({ deleteDelaySeconds: 15 }), [
        defaultMapping,
      ]);
      expect(scanRes.canceledAsRename).toBe(0);
      expect(scanRes.deletedCloud).toBe(1);
      expect(deletedIds).toEqual(["fid_a"]);

      // Emby Webhook 删除整个映射根目录 /emby/movies -> 即使只剩 1 条也必须触发整映射熔断，且熔断态禁止直接审批
      const rootHook = await watcher.handleEmbyDeleteWebhook({
        settings: makeSettings({ deleteSyncMode: "auto_safe" }),
        mappings: [defaultMapping],
        contentType: "application/json",
        rawBody: JSON.stringify({
          Event: "library.deleted",
          Item: { Name: "Movies", Type: "Folder", Path: "/emby/movies" },
        }),
      });
      expect(rootHook.handled).toBe(true);
      expect(rootHook.fuseTripped).toBe(true);
      expect(rootHook.events[0]?.status).toBe("tripped");
      expect(deletedIds).toEqual(["fid_a"]);

      const blockedApprove = await watcher.approveDeleteEvent({
        settings: makeSettings({ deleteSyncMode: "approval" }),
        eventId: rootHook.events[0]!.id,
        mappings: [defaultMapping],
      });
      expect(blockedApprove.ok).toBe(false);
      expect(blockedApprove.fuseTripped).toBe(true);
    });
  });
});
