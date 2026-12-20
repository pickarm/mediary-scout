import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectedStorage } from "@media-track/workflow";
import {
  OpenListError,
  createDefaultStrmSettings,
  createPostgresStrmStorePortAdapter,
  createStrmOpenListPortAdapter,
  decryptStrmSecret,
  encryptStrmSecret,
  ensureStrmMountSentinel,
  type OpenListClient,
  type StrmConflictRecord,
  type StrmDeleteEventRecord,
  type StrmDirectoryMapping,
  type StrmEntryRecord,
  type StrmScrapeRecord,
  type StrmSettingsRecord,
  type StrmStore,
} from "@media-track/workflow/strm";
import {
  STRM_EMBY_WEBHOOK_PATH,
  StrmRuntimeError,
  __resetStrmRuntimeForTests,
  buildApiStrmSettingsView,
  createStrmMapping,
  deleteStrmMapping,
  extractEmbyWebhookSecret,
  getStrmOverview,
  onMediaLandedForStrm,
  resolveStrmConflict,
  saveStrmSettings,
  updateStrmMapping,
  verifyWebhookSecretTimingSafe,
} from "./strm-runtime";
import { sanitizePathForLog } from "./system-log-redact";

const TEST_MASTER_SECRET = "unit-test-strm-master-secret-key-0123456789";

function createInMemoryStrmStore(): StrmStore {
  const settingsMap = new Map<string, StrmSettingsRecord>();
  const mappingsMap = new Map<string, StrmDirectoryMapping>();
  const entriesMap = new Map<string, StrmEntryRecord>();
  const scrapesMap = new Map<string, StrmScrapeRecord>();
  const conflictsMap = new Map<string, StrmConflictRecord>();
  const deleteEventsMap = new Map<string, StrmDeleteEventRecord>();

  const store: StrmStore = {
    async ensureSchema() {},
    async withTransaction(fn) {
      return fn(store);
    },
    async resolveMasterSecret() {
      return TEST_MASTER_SECRET;
    },
    async close() {},

    async findSettings(accountId) {
      return settingsMap.get(accountId) ?? null;
    },
    async getSettings(accountId) {
      return settingsMap.get(accountId) ?? createDefaultStrmSettings(accountId);
    },
    async upsertSettings(record) {
      settingsMap.set(record.accountId, structuredClone(record));
      return structuredClone(record);
    },
    async getSettingsView(accountId) {
      const rec = await store.getSettings(accountId);
      return buildApiStrmSettingsView(rec, TEST_MASTER_SECRET);
    },

    async listMappings(accountId, opts) {
      return [...mappingsMap.values()].filter((m) => {
        if (m.accountId !== accountId) return false;
        if (opts?.enabledOnly && !m.enabled) return false;
        if (opts?.connectedStorageId && m.connectedStorageId !== opts.connectedStorageId) return false;
        return true;
      });
    },
    async getMapping(accountId, mappingId) {
      const m = mappingsMap.get(mappingId);
      return m && m.accountId === accountId ? structuredClone(m) : null;
    },
    async upsertMapping(mapping) {
      mappingsMap.set(mapping.id, structuredClone(mapping));
      return structuredClone(mapping);
    },
    async deleteMapping(accountId, mappingId) {
      const m = mappingsMap.get(mappingId);
      if (!m || m.accountId !== accountId) return false;
      return mappingsMap.delete(mappingId);
    },

    async getEntry(accountId, entryId) {
      const e = entriesMap.get(entryId);
      return e && e.accountId === accountId ? structuredClone(e) : null;
    },
    async getEntryByLocalPath(accountId, localStrmPath) {
      for (const e of entriesMap.values()) {
        if (e.accountId === accountId && e.localStrmPath === localStrmPath) {
          return structuredClone(e);
        }
      }
      return null;
    },
    async listEntries(accountId, opts = {}) {
      const rows = [...entriesMap.values()].filter((e) => {
        if (e.accountId !== accountId) return false;
        if (opts.mappingId !== undefined && e.mappingId !== opts.mappingId) return false;
        if (opts.connectedStorageId !== undefined && e.connectedStorageId !== opts.connectedStorageId) {
          return false;
        }
        if (opts.status !== undefined && e.status !== opts.status) return false;
        if (opts.scrapeStatus !== undefined && e.scrapeStatus !== opts.scrapeStatus) return false;
        return true;
      });
      const offset = opts.offset ?? 0;
      const limit = opts.limit ?? 1000;
      return rows.slice(offset, offset + limit).map((e) => structuredClone(e));
    },
    async findEntriesByMedia(accountId, mediaType, tmdbId, opts = {}) {
      return [...entriesMap.values()]
        .filter((e) => {
          if (e.accountId !== accountId || e.mediaType !== mediaType || e.tmdbId !== tmdbId) {
            return false;
          }
          if (opts.seasonNumber !== undefined && e.seasonNumber !== opts.seasonNumber) return false;
          if (opts.status !== undefined && e.status !== opts.status) return false;
          return true;
        })
        .map((e) => structuredClone(e));
    },
    async upsertEntry(entry) {
      for (const [k, v] of entriesMap) {
        if (v.accountId === entry.accountId && v.localStrmPath === entry.localStrmPath && k !== entry.id) {
          entriesMap.delete(k);
        }
      }
      entriesMap.set(entry.id, structuredClone(entry));
      return structuredClone(entry);
    },
    async updateEntryStatus(accountId, entryId, patch) {
      const cur = entriesMap.get(entryId);
      if (!cur || cur.accountId !== accountId) return null;
      const next: StrmEntryRecord = {
        ...cur,
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.scrapeStatus !== undefined ? { scrapeStatus: patch.scrapeStatus } : {}),
        ...(patch.cloudUploadStatus !== undefined ? { cloudUploadStatus: patch.cloudUploadStatus } : {}),
        ...(patch.strmHash !== undefined ? { strmHash: patch.strmHash } : {}),
        ...(patch.lastSeenAt !== undefined ? { lastSeenAt: patch.lastSeenAt } : {}),
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      };
      entriesMap.set(entryId, next);
      return structuredClone(next);
    },
    async markEntriesStatusByIds(accountId, entryIds, status, updatedAt) {
      let count = 0;
      for (const id of entryIds) {
        const cur = entriesMap.get(id);
        if (cur && cur.accountId === accountId) {
          entriesMap.set(id, { ...cur, status, updatedAt: updatedAt ?? new Date().toISOString() });
          count += 1;
        }
      }
      return count;
    },
    async deleteEntry(accountId, entryId) {
      const cur = entriesMap.get(entryId);
      if (!cur || cur.accountId !== accountId) return false;
      return entriesMap.delete(entryId);
    },

    async getScrapeRecord(accountId, mediaType, tmdbId) {
      return scrapesMap.get(`${accountId}:${mediaType}:${tmdbId}`) ?? null;
    },
    async upsertScrapeRecord(record) {
      scrapesMap.set(`${record.accountId}:${record.mediaType}:${record.tmdbId}`, structuredClone(record));
      return structuredClone(record);
    },
    async deleteScrapeRecord(accountId, mediaType, tmdbId) {
      return scrapesMap.delete(`${accountId}:${mediaType}:${tmdbId}`);
    },

    async getConflict(accountId, conflictId) {
      const c = conflictsMap.get(conflictId);
      return c && c.accountId === accountId ? structuredClone(c) : null;
    },
    async findPendingConflictByIdentity(accountId, identityKey) {
      for (const c of conflictsMap.values()) {
        if (c.accountId === accountId && c.identityKey === identityKey && c.status === "pending") {
          return structuredClone(c);
        }
      }
      return null;
    },
    async listConflicts(accountId, opts = {}) {
      return [...conflictsMap.values()]
        .filter((c) => {
          if (c.accountId !== accountId) return false;
          if (opts.status && opts.status !== "all" && c.status !== opts.status) return false;
          return true;
        })
        .slice(0, opts.limit ?? 100)
        .map((c) => structuredClone(c));
    },
    async upsertConflict(conflict) {
      conflictsMap.set(conflict.id, structuredClone(conflict));
      return structuredClone(conflict);
    },
    async resolveConflict(accountId, conflictId, status, resolvedAt) {
      const cur = conflictsMap.get(conflictId);
      if (!cur || cur.accountId !== accountId || cur.status !== "pending") return null;
      const ts = resolvedAt ?? new Date().toISOString();
      const next: StrmConflictRecord = { ...cur, status, resolvedAt: ts, updatedAt: ts };
      conflictsMap.set(conflictId, next);
      return structuredClone(next);
    },

    async getDeleteEvent(accountId, eventId) {
      const ev = deleteEventsMap.get(eventId);
      return ev && ev.accountId === accountId ? structuredClone(ev) : null;
    },
    async findActiveDeleteEventByPath(accountId, localStrmPath) {
      for (const ev of deleteEventsMap.values()) {
        if (
          ev.accountId === accountId &&
          ev.localStrmPath === localStrmPath &&
          (ev.status === "observing" || ev.status === "pending_approval" || ev.status === "tripped")
        ) {
          return structuredClone(ev);
        }
      }
      return null;
    },
    async listDeleteEvents(accountId, opts = {}) {
      const statusOpt = opts.status;
      let statuses: readonly string[] | null = null;
      if (statusOpt === "pending") statuses = ["observing", "pending_approval", "tripped"];
      else if (Array.isArray(statusOpt)) statuses = statusOpt;
      else if (typeof statusOpt === "string" && statusOpt !== "all") statuses = [statusOpt];

      return [...deleteEventsMap.values()]
        .filter((ev) => {
          if (ev.accountId !== accountId) return false;
          if (statuses && !statuses.includes(ev.status)) return false;
          return true;
        })
        .slice(0, opts.limit ?? 100)
        .map((ev) => structuredClone(ev));
    },
    async countRecentDeleteEvents(accountId, sinceIso) {
      return [...deleteEventsMap.values()].filter(
        (ev) => ev.accountId === accountId && ev.detectedAt >= sinceIso,
      ).length;
    },
    async createDeleteEvent(event) {
      deleteEventsMap.set(event.id, structuredClone(event));
      return structuredClone(event);
    },
    async updateDeleteEventStatus(accountId, eventId, patch) {
      const cur = deleteEventsMap.get(eventId);
      if (!cur || cur.accountId !== accountId) return null;
      const next: StrmDeleteEventRecord = {
        ...cur,
        status: patch.status,
        ...(patch.fuseReason !== undefined ? { fuseReason: patch.fuseReason } : {}),
        ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
        ...(patch.resolvedAt !== undefined ? { resolvedAt: patch.resolvedAt } : {}),
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      };
      deleteEventsMap.set(eventId, next);
      return structuredClone(next);
    },

    async getOverviewCounts(accountId) {
      const mappings = [...mappingsMap.values()].filter((m) => m.accountId === accountId);
      const entries = [...entriesMap.values()].filter((e) => e.accountId === accountId);
      const activeEntries = entries.filter((e) => e.status === "active");
      const conflicts = [...conflictsMap.values()].filter(
        (c) => c.accountId === accountId && c.status === "pending",
      );
      const deletes = [...deleteEventsMap.values()].filter(
        (d) => d.accountId === accountId && (d.status === "pending_approval" || d.status === "tripped"),
      );
      return {
        mappingsEnabled: mappings.filter((m) => m.enabled).length,
        entriesTotal: entries.length,
        entriesActive: activeEntries.length,
        scrapedDone: activeEntries.filter((e) => e.scrapeStatus === "done").length,
        pendingConflicts: conflicts.length,
        pendingDeletes: deletes.length,
      };
    },
  };

  return store;
}

describe("strm-runtime", () => {
  let tempRoot: string;

  beforeEach(async () => {
    __resetStrmRuntimeForTests();
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "xunying-strm-runtime-"));
  });

  afterEach(async () => {
    __resetStrmRuntimeForTests();
    vi.restoreAllMocks();
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("returns sanitized settings view without leaking plaintext secrets and preserves keys on blank/masked updates", async () => {
    const store = createInMemoryStrmStore();
    const accountId = "acct_test";

    const saved = await saveStrmSettings(
      accountId,
      {
        enabled: true,
        openlistBaseUrl: "http://192.168.1.20:5244/",
        openlistAuthMode: "token",
        openlistToken: "alist-super-secret-token-9988",
        scraper: {
          enableOmdb: true,
          omdbApiKey: "omdb-secret-key-1234",
          enableFanart: true,
          fanartApiKey: "fanart-secret-key-5678",
        },
      },
      { store, strmRoot: tempRoot },
    );

    expect(saved.enabled).toBe(true);
    expect(saved.openlistBaseUrl).toBe("http://192.168.1.20:5244");
    expect(saved.hasOpenlistToken).toBe(true);
    expect(saved.openlistTokenMask).toBe("al****9988");
    expect(saved.hasEmbyWebhookSecret).toBe(true);
    expect(saved.embyWebhookPath).toBe(STRM_EMBY_WEBHOOK_PATH);
    expect(saved.scraper.hasOmdbApiKey).toBe(true);
    expect(saved.scraper.hasFanartApiKey).toBe(true);
    expect(saved.scraper.ratingPriority).toHaveLength(6);

    // 确认自动生成了 32 字节（64 字符 hex）Webhook 密钥并加密存库
    const rawStored = await store.getSettings(accountId);
    expect(rawStored.embyWebhookSecretEncrypted).toBeTruthy();
    const autoSecretPlain = decryptStrmSecret(
      rawStored.embyWebhookSecretEncrypted!,
      TEST_MASTER_SECRET,
    );
    expect(autoSecretPlain).toMatch(/^[0-9a-f]{64}$/);

    // 确认脱敏视图序列化后绝不泄露任何明文密钥
    const overview = await getStrmOverview(accountId, { store, strmRoot: tempRoot });
    const serialized = JSON.stringify(overview);
    expect(serialized).not.toContain("alist-super-secret-token-9988");
    expect(serialized).not.toContain("omdb-secret-key-1234");
    expect(serialized).not.toContain("fanart-secret-key-5678");
    expect(serialized).not.toContain(autoSecretPlain);
    expect(overview.sentinelHealthy).toBe(true);

    // 传入空串或掩码占位符时保留原有加密密钥不覆写
    await saveStrmSettings(
      accountId,
      {
        openlistToken: saved.openlistTokenMask ?? "al****9988",
        embyWebhookSecret: "   ",
        scraper: {
          omdbApiKey: "****",
          fanartApiKey: "",
        },
      },
      { store, strmRoot: tempRoot },
    );
    const afterBlank = await store.getSettings(accountId);
    expect(decryptStrmSecret(afterBlank.openlistTokenEncrypted!, TEST_MASTER_SECRET)).toBe(
      "alist-super-secret-token-9988",
    );
    expect(decryptStrmSecret(afterBlank.embyWebhookSecretEncrypted!, TEST_MASTER_SECRET)).toBe(
      autoSecretPlain,
    );
    expect(decryptStrmSecret(afterBlank.scraper.omdbApiKeyEncrypted!, TEST_MASTER_SECRET)).toBe(
      "omdb-secret-key-1234",
    );
  });

  it("verifies webhook secret in constant time and redacts query secrets in proxy logs", () => {
    expect(verifyWebhookSecretTimingSafe("abc123456", "abc123456")).toBe(true);
    expect(verifyWebhookSecretTimingSafe("abc123456", "abc123457")).toBe(false);
    expect(verifyWebhookSecretTimingSafe("short", "much-longer-secret")).toBe(false);
    expect(verifyWebhookSecretTimingSafe("", "")).toBe(false);

    const fromHeader = extractEmbyWebhookSecret({
      url: "http://localhost:3000/api/strm/emby-webhook?secret=query-secret",
      headers: new Headers({ "x-strm-webhook-secret": "header-secret" }),
    });
    expect(fromHeader).toBe("header-secret");

    const fromQuery = extractEmbyWebhookSecret({
      url: "http://localhost:3000/api/strm/emby-webhook?secret=query-secret-999",
      headers: new Headers(),
    });
    expect(fromQuery).toBe("query-secret-999");

    const sanitized = sanitizePathForLog(
      "/api/strm/emby-webhook?secret=top-secret-hex&token=tok123&apikey=k999&keep=ok",
    );
    expect(sanitized).not.toContain("top-secret-hex");
    expect(sanitized).not.toContain("tok123");
    expect(sanitized).not.toContain("k999");
    expect(sanitized).toContain("keep=ok");
  });

  it("validates mapping CRUD boundaries (ownership, path traversal, nested collision)", async () => {
    const store = createInMemoryStrmStore();
    const accountId = "acct_1";
    const storages: ConnectedStorage[] = [
      {
        id: "st_115",
        accountId,
        provider: "pan115",
        providerUid: "u1",
        label: "主力115",
        payload: {},
        rootCid: null,
        moviesCid: null,
        tvCid: null,
        animeCid: null,
        status: "active",
        frozenReason: null,
        frozenAt: null,
        createdAt: new Date().toISOString(),
      },
    ];
    const listStorages = async () => storages;

    // 跨账号/不存在网盘 -> 404
    await expect(
      createStrmMapping(
        accountId,
        {
          connectedStorageId: "st_other",
          openlistPath: "/115/电影",
          localSubpath: "电影",
        },
        { store, strmRoot: tempRoot, listStorages },
      ),
    ).rejects.toMatchObject({ name: StrmRuntimeError.name, status: 404 });

    // 目录穿越 -> 400
    await expect(
      createStrmMapping(
        accountId,
        {
          connectedStorageId: "st_115",
          openlistPath: "/115/电影",
          localSubpath: "../escape",
        },
        { store, strmRoot: tempRoot, listStorages },
      ),
    ).rejects.toMatchObject({ name: StrmRuntimeError.name, status: 400 });

    // 正常创建
    const created = await createStrmMapping(
      accountId,
      {
        connectedStorageId: "st_115",
        openlistPath: "/115/电影",
        localSubpath: "电影",
        embyPathPrefix: "/media/strm/电影",
        mediaKind: "movie",
      },
      { store, strmRoot: tempRoot, listStorages },
    );
    expect(created.storageLabel).toBe("主力115");
    expect(created.localSubpath).toBe("电影");

    // 嵌套子目录碰撞 -> 409
    await expect(
      createStrmMapping(
        accountId,
        {
          connectedStorageId: "st_115",
          openlistPath: "/115/电影/4K",
          localSubpath: "电影/4K",
        },
        { store, strmRoot: tempRoot, listStorages },
      ),
    ).rejects.toMatchObject({ name: StrmRuntimeError.name, status: 409 });

    // 更新并删除
    const updated = await updateStrmMapping(
      accountId,
      created.id,
      { enabled: false, embyPathPrefix: "/emby/movies" },
      { store, strmRoot: tempRoot, listStorages },
    );
    expect(updated.enabled).toBe(false);
    expect(updated.embyPathPrefix).toBe("/emby/movies");

    await deleteStrmMapping(accountId, created.id, { store });
    expect(await store.listMappings(accountId)).toHaveLength(0);
  });

  it("bypasses STRM when disabled and takes over targeted Emby refresh when enabled", async () => {
    const store = createInMemoryStrmStore();
    const accountId = "acct_land";

    // 未启用 STRM -> handled: false（原流程继续走普通刷新）
    const skipped = await onMediaLandedForStrm(
      accountId,
      [{ titleName: "星际穿越", mediaType: "movie", tmdbId: 157336 }],
      { store, strmRoot: tempRoot },
    );
    expect(skipped).toEqual({ handled: false, embyPaths: [] });

    // 启用 STRM 并配置映射
    await ensureStrmMountSentinel(tempRoot);
    await store.upsertSettings({
      ...createDefaultStrmSettings(accountId),
      enabled: true,
      openlistBaseUrl: "http://127.0.0.1:5244",
      openlistTokenEncrypted: encryptStrmSecret("tok-123456", TEST_MASTER_SECRET),
    });
    const nowIso = new Date().toISOString();
    await store.upsertMapping({
      id: "map_movie",
      accountId,
      connectedStorageId: "st_115",
      storageLabel: "主力115",
      remoteRootId: "root_movie",
      remoteRootPath: "/电影",
      openlistPath: "/115/电影",
      localSubpath: "电影",
      embyPathPrefix: "/media/strm/电影",
      mediaKind: "movie",
      copySubtitles: false,
      uploadScrapedToCloud: false,
      enabled: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const fakePool = {
      query: vi.fn().mockResolvedValue({
        rows: [
          {
            connected_storage_id: "st_115",
            file_id: "fid_interstellar",
            target_root_id: "root_movie",
            organized_name: "星际穿越 (2014).mkv",
            organized_relative_path: "星际穿越 (2014)/星际穿越 (2014).mkv",
            identity: {
              mediaTitleId: "mt_1",
              trackedSeasonId: "ts_1",
              mediaType: "movie",
              title: "星际穿越",
              originalTitle: "Interstellar",
              year: 2014,
              tmdbId: 157336,
            },
          },
        ],
      }),
    };

    const fakeOpenList: OpenListClient = {
      testConnection: vi.fn(),
      listDirectory: vi.fn().mockResolvedValue({
        path: "/115/电影/星际穿越 (2014)",
        items: [{ name: "星际穿越 (2014).mkv", isDir: false, size: 123456, modified: "", sign: "sig1" }],
        total: 1,
        page: 1,
        perPage: 200,
        provider: "115",
      }),
      getFileInfo: vi.fn(),
      downloadFile: vi.fn(),
      uploadFile: vi.fn(),
      removeFiles: vi.fn(),
    };

    const scrapeSpy = vi.fn().mockResolvedValue({ ok: true, writtenFiles: [] });
    const refreshSpy = vi.fn().mockResolvedValue({ refreshed: ["Emby"], failures: [] });

    const outcome = await onMediaLandedForStrm(
      accountId,
      [{ titleName: "星际穿越", mediaType: "movie", tmdbId: 157336 }],
      {
        store,
        pool: fakePool as unknown as import("pg").Pool,
        strmRoot: tempRoot,
        openlistClient: fakeOpenList,
        scraperPort: { scrapeEntry: scrapeSpy },
        refreshServers: refreshSpy,
        settingsRepository: { getSetting: async () => null },
      },
    );

    expect(outcome.handled).toBe(true);
    expect(outcome.embyPaths).toEqual(["/media/strm/电影/星际穿越 (2014)/星际穿越 (2014).strm"]);
    expect(scrapeSpy).toHaveBeenCalledTimes(1);
    expect(refreshSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [
          expect.objectContaining({
            embyPaths: ["/media/strm/电影/星际穿越 (2014)/星际穿越 (2014).strm"],
          }),
        ],
      }),
    );

    const writtenStrm = await fs.readFile(
      path.join(tempRoot, "电影", "星际穿越 (2014)", "星际穿越 (2014).strm"),
      "utf8",
    );
    expect(writtenStrm).toContain("http://127.0.0.1:5244/d/115/");
    expect(writtenStrm).toContain("sign=sig1");
  });

  it("store port adapter preserves existing scrapeStatus/cloudUploadStatus and resolves historical conflicts", async () => {
    const store = createInMemoryStrmStore();
    const accountId = "acct_adapt";
    const port = createPostgresStrmStorePortAdapter(store, accountId);

    const created = await port.upsertEntry({
      accountId,
      mappingId: "m1",
      connectedStorageId: "s1",
      remoteFileId: "f1",
      remotePath: "/a.mkv",
      openlistPath: "/115/a.mkv",
      localStrmPath: "电影/a.strm",
      strmHash: "h1",
      scrapeStatus: "done",
      cloudUploadStatus: "done",
      status: "active",
      lastSeenAt: "2026-12-20T00:00:00.000Z",
    });
    expect(created.scrapeStatus).toBe("done");

    // 第二次 upsert 省略 scrapeStatus/cloudUploadStatus 时必须保留原有状态
    const updated = await port.upsertEntry({
      accountId,
      mappingId: "m1",
      connectedStorageId: "s1",
      remotePath: "/a.mkv",
      openlistPath: "/115/a.mkv",
      localStrmPath: "电影/a.strm",
      strmHash: "h1",
      status: "active",
      lastSeenAt: "2026-12-20T01:00:00.000Z",
    });
    expect(updated.id).toBe(created.id);
    expect(updated.scrapeStatus).toBe("done");
    expect(updated.cloudUploadStatus).toBe("done");
    expect(updated.remoteFileId).toBe("f1");

    // 冲突已裁决后 listConflictsByIdentity 仍可查到历史裁决
    const c = await port.upsertConflict({
      accountId,
      identityKey: "movie:550",
      mediaType: "movie",
      tmdbId: 550,
      title: "搏击俱乐部",
      existingSide: {
        connectedStorageId: "s1",
        storageLabel: "115",
        mappingId: "m1",
        remotePath: "/a.mkv",
        openlistPath: "/115/a.mkv",
        fileName: "a.mkv",
      },
      incomingSide: {
        connectedStorageId: "s2",
        storageLabel: "夸克",
        mappingId: "m2",
        remotePath: "/b.mkv",
        openlistPath: "/quark/b.mkv",
        fileName: "b.mkv",
      },
    });
    await store.resolveConflict(accountId, c.id, "kept_both");
    const history = await port.listConflictsByIdentity!(accountId, "movie:550");
    expect(history).toHaveLength(1);
    expect(history[0]?.status).toBe("kept_both");
  });

  it("rejects non-string field types with 400, guards conflict state before write, and keeps API 500 errors in getFileInfo", async () => {
    const store = createInMemoryStrmStore();
    const accountId = "acct_guards";

    // 1. 非字符串字段返回 400 而非 TypeError 500
    await expect(
      saveStrmSettings(
        accountId,
        { openlistBaseUrl: 12345 as unknown as string },
        { store, strmRoot: tempRoot },
      ),
    ).rejects.toMatchObject({ name: StrmRuntimeError.name, status: 400 });

    await expect(
      createStrmMapping(
        accountId,
        {
          connectedStorageId: 999 as unknown as string,
          openlistPath: "/115/电影",
          localSubpath: "电影",
        },
        { store, strmRoot: tempRoot, listStorages: async () => [] },
      ),
    ).rejects.toMatchObject({ name: StrmRuntimeError.name, status: 400 });

    // 2. 冲突裁决在 OpenList 未配置时拒绝且保留 pending 状态（绝不永久锁死 409）
    const nowIso = new Date().toISOString();
    await store.upsertMapping({
      id: "map_inc",
      accountId,
      connectedStorageId: "st_2",
      storageLabel: "夸克",
      remoteRootId: null,
      remoteRootPath: "/电影",
      openlistPath: "/quark/电影",
      localSubpath: "电影",
      embyPathPrefix: "",
      mediaKind: "movie",
      copySubtitles: true,
      uploadScrapedToCloud: false,
      enabled: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await store.upsertConflict({
      id: "cf_keep_pending",
      accountId,
      identityKey: "movie:999",
      mediaType: "movie",
      tmdbId: 999,
      title: "测试片",
      year: 2026,
      seasonNumber: null,
      episodeCode: null,
      existingSide: {
        connectedStorageId: "st_1",
        storageLabel: "115",
        mappingId: "map_old",
        remoteFileId: "f1",
        remotePath: "/old.mkv",
        openlistPath: "/115/old.mkv",
        fileName: "old.mkv",
        fileSizeBytes: 1000,
        qualityTag: "1080p",
      },
      incomingSide: {
        connectedStorageId: "st_2",
        storageLabel: "夸克",
        mappingId: "map_inc",
        remoteFileId: "f2",
        remotePath: "/new.mkv",
        openlistPath: "/quark/电影/new.mkv",
        fileName: "new.mkv",
        fileSizeBytes: 2000,
        qualityTag: "2160p",
      },
      status: "pending",
      resolvedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await expect(
      resolveStrmConflict(accountId, "cf_keep_pending", { resolution: "keep_incoming" }, { store, strmRoot: tempRoot }),
    ).rejects.toMatchObject({ name: StrmRuntimeError.name, status: 400 });
    expect((await store.getConflict(accountId, "cf_keep_pending"))?.status).toBe("pending");

    // 3. OpenList getFileInfo 仅在 404/不存在时转 null，500/限流继续上抛
    const fakeClient: OpenListClient = {
      testConnection: vi.fn(),
      listDirectory: vi.fn(),
      getFileInfo: vi
        .fn()
        .mockRejectedValueOnce(new OpenListError("API_ERROR", "object not found", { apiCode: 500 }))
        .mockRejectedValueOnce(new OpenListError("API_ERROR", "storage offline", { apiCode: 500 })),
      downloadFile: vi.fn(),
      uploadFile: vi.fn(),
      removeFiles: vi.fn(),
    };
    const adapted = createStrmOpenListPortAdapter(fakeClient);
    expect(await adapted.getFileInfo!("/missing.mkv")).toBeNull();
    await expect(adapted.getFileInfo!("/offline.mkv")).rejects.toThrow("storage offline");
  });
});
