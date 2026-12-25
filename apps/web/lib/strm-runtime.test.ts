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
  STRM_LOCAL_ROOT_SETTING_KEY,
  StrmRuntimeError,
  __resetStrmRuntimeForTests,
  autoAlignStrmMappings,
  buildApiStrmSettingsView,
  createStrmMapping,
  createThrottledDeleteWatcherLogger,
  deleteStrmMapping,
  evaluateStrmScrapeRenameGate,
  extractEmbyWebhookSecret,
  getStrmOverview,
  onMediaLandedForStrm,
  onOrganizationVerifiedForStrm,
  resolveConfiguredStrmRoot,
  resolveConfiguredStrmRootInfo,
  resolveStrmConflict,
  runStrmWorkerAccountTick,
  saveStrmRootDirSetting,
  saveStrmSettings,
  updateStrmMapping,
  validateStrmRootDirInput,
  verifyWebhookSecretTimingSafe,
  type StorageMediaIndexCache,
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

  it("强校验 STRM 根目录输入，拦截系统危险目录与路径穿越，并按 setting > env > default 解析", async () => {
    expect(validateStrmRootDirInput("")).toBe("");
    expect(validateStrmRootDirInput("   ")).toBe("");
    expect(validateStrmRootDirInput("/app/strm/")).toBe("/app/strm");
    expect(validateStrmRootDirInput("/mnt/media//strm/")).toBe("/mnt/media/strm");
    expect(validateStrmRootDirInput("D:\\media\\strm\\")).toBe("D:\\media\\strm");

    for (const bad of [
      "/",
      "/app",
      "/app/",
      "/app/.next",
      "/app/node_modules",
      "/root/.ssh",
      "/var/log",
      "/etc",
      "/etc/nginx",
      "/bin",
      "/usr",
      "/usr/local",
      "/var",
      "/root",
      "/home",
      "/proc",
      "/sys",
      "/dev",
      "C:\\",
      "D:/",
      "C:\\Windows",
      "/mnt/../etc",
      "/mnt/./strm",
      "relative/strm",
      "/mnt/strm\0evil",
      "/mnt/strm\nnext",
    ]) {
      expect(() => validateStrmRootDirInput(bad), `应拒绝非法目录: ${bad}`).toThrow(
        StrmRuntimeError,
      );
    }

    const kv = new Map<string, string>();
    const fakeRepo = {
      async getSetting(key: string) {
        return kv.get(key) ?? null;
      },
      async setSetting(key: string, value: string) {
        kv.set(key, value);
      },
      async deleteSetting(key: string) {
        kv.delete(key);
      },
    };

    const prevEnv = process.env.MEDIA_TRACK_STRM_ROOT;
    try {
      delete process.env.MEDIA_TRACK_STRM_ROOT;
      const defInfo = await resolveConfiguredStrmRootInfo(fakeRepo);
      expect(defInfo.strmRoot).toBe("/app/strm");
      expect(defInfo.source).toBe("default");

      process.env.MEDIA_TRACK_STRM_ROOT = "/mnt/env-strm";
      const envInfo = await resolveConfiguredStrmRootInfo(fakeRepo);
      expect(envInfo.strmRoot).toBe("/mnt/env-strm");
      expect(envInfo.source).toBe("env");

      const customDir = path.join(tempRoot, "custom-strm-root");
      const saved = await saveStrmRootDirSetting(customDir, { repository: fakeRepo });
      expect(saved.source).toBe("setting");
      expect(saved.strmRoot).toBe(validateStrmRootDirInput(customDir));
      expect(saved.sentinelHealthy).toBe(true);
      expect(kv.get(STRM_LOCAL_ROOT_SETTING_KEY)).toBe(validateStrmRootDirInput(customDir));
      expect(await resolveConfiguredStrmRoot(fakeRepo)).toBe(validateStrmRootDirInput(customDir));

      // 目标已存在且是普通文件时应拒绝，不覆写数据库
      const blockingFile = path.join(tempRoot, "not-a-dir");
      await fs.writeFile(blockingFile, "x", "utf8");
      await expect(
        saveStrmRootDirSetting(blockingFile, { repository: fakeRepo }),
      ).rejects.toMatchObject({ name: StrmRuntimeError.name, status: 400 });
      expect(kv.get(STRM_LOCAL_ROOT_SETTING_KEY)).toBe(validateStrmRootDirInput(customDir));

      // 清空恢复默认（退回 env）
      const resetDir = path.join(tempRoot, "env-default-dir");
      process.env.MEDIA_TRACK_STRM_ROOT = resetDir;
      const restored = await saveStrmRootDirSetting("", { repository: fakeRepo });
      expect(restored.source).toBe("env");
      expect(restored.configuredRoot).toBe("");
      expect(kv.has(STRM_LOCAL_ROOT_SETTING_KEY)).toBe(false);
    } finally {
      if (prevEnv === undefined) delete process.env.MEDIA_TRACK_STRM_ROOT;
      else process.env.MEDIA_TRACK_STRM_ROOT = prevEnv;
    }
  });

  it("全量挂载场景下智能对齐可按精确路径命中电影/剧集/动漫并生成真实 .strm 预览与一键批量落库", async () => {
    const store = createInMemoryStrmStore();
    const accountId = "acct_align_full";
    await saveStrmSettings(
      accountId,
      {
        enabled: true,
        openlistBaseUrl: "http://192.168.1.10:5244",
        playUrlPrefix: "https://openlist.example.com",
        urlEncodingMode: "segment",
      },
      { store, strmRoot: tempRoot },
    );

    const storage: ConnectedStorage = {
      id: "st_guangya",
      accountId,
      provider: "guangya",
      providerUid: "uid_gy",
      label: "主力光鸭",
      payload: {},
      rootCid: "root_gy",
      moviesCid: "cid_movies",
      tvCid: "cid_tv",
      animeCid: "cid_anime",
      status: "active",
      frozenReason: null,
      frozenAt: null,
      createdAt: "2026-12-20T00:00:00.000Z",
    };

    const dirTree: Record<string, Array<{ name: string; isDir: boolean; size: number; sign?: string }>> = {
      "/光鸭": [{ name: "Mediary Scout", isDir: true, size: 0 }],
      "/光鸭/Mediary Scout": [
        { name: "Movies", isDir: true, size: 0 },
        { name: "TV", isDir: true, size: 0 },
        { name: "Anime", isDir: true, size: 0 },
      ],
      "/光鸭/Mediary Scout/Movies": [
        { name: "沙丘2 (2024) [tmdbid=693134]", isDir: true, size: 0 },
      ],
      "/光鸭/Mediary Scout/Movies/沙丘2 (2024) [tmdbid=693134]": [
        { name: "沙丘2 (2024) - 2160p.mkv", isDir: false, size: 20_000_000_000, sign: "sig1" },
      ],
      "/光鸭/Mediary Scout/TV": [
        { name: "三体 (2023)", isDir: true, size: 0 },
      ],
      "/光鸭/Mediary Scout/TV/三体 (2023)": [
        { name: "三体 S01E01.mkv", isDir: false, size: 4_000_000_000 },
      ],
      "/光鸭/Mediary Scout/Anime": [],
    };

    const fakeOpenList: OpenListClient = {
      testConnection: vi.fn(),
      listDirectory: vi.fn(async (targetPath: string) => {
        const items = dirTree[targetPath];
        if (!items) throw new OpenListError("API_ERROR", "not found", { statusCode: 404 });
        return {
          path: targetPath,
          items: items.map((it) => ({
            ...it,
            sign: it.sign ?? "",
            modified: "2026-12-20T00:00:00Z",
          })),
          total: items.length,
          page: 1,
          perPage: 200,
          provider: "mock",
        };
      }),
      getFileInfo: vi.fn(),
      downloadFile: vi.fn(),
      uploadFile: vi.fn(),
      removeFiles: vi.fn(),
    };

    const samples = new Map<string, Array<{ organizedRelativePath: string; organizedName: string }>>([
      [
        "cid_movies",
        [
          {
            organizedRelativePath: "沙丘2 (2024) [tmdbid=693134]/沙丘2 (2024) - 2160p.mkv",
            organizedName: "沙丘2 (2024) - 2160p.mkv",
          },
        ],
      ],
    ]);

    const probe = await autoAlignStrmMappings(
      accountId,
      { connectedStorageId: "st_guangya", openlistMountRoot: "/光鸭", apply: false },
      {
        store,
        strmRoot: tempRoot,
        openlistClient: fakeOpenList,
        listStorages: async () => [storage],
        loadScanRoots: async () => [],
        loadOrganizedSamples: async () => samples,
      },
    );

    expect(probe.applied).toBe(false);
    expect(probe.candidates).toHaveLength(3);
    const movieCand = probe.candidates.find((c) => c.remoteRootId === "cid_movies");
    expect(movieCand?.matchStrategy).toBe("exact_path");
    expect(movieCand?.openlistPath).toBe("/光鸭/Mediary Scout/Movies");
    expect(movieCand?.localSubpath).toBe("Movies");
    expect(movieCand?.verifiedReachable).toBe(true);
    expect(movieCand?.sampleStrmUrl).toContain("https://openlist.example.com/d/");
    expect(movieCand?.sampleStrmUrl).toContain("?sign=sig1");

    const applied = await autoAlignStrmMappings(
      accountId,
      {
        connectedStorageId: "st_guangya",
        openlistMountRoot: "/光鸭",
        apply: true,
        embyBasePrefix: "/media/strm",
      },
      {
        store,
        strmRoot: tempRoot,
        openlistClient: fakeOpenList,
        listStorages: async () => [storage],
        loadScanRoots: async () => [],
        loadOrganizedSamples: async () => samples,
      },
    );
    expect(applied.createdCount).toBe(3);
    expect(applied.updatedCount).toBe(0);
    expect((await store.listMappings(accountId)).length).toBe(3);

    // 再次 apply 应更新已有映射而非重复创建
    const appliedAgain = await autoAlignStrmMappings(
      accountId,
      { connectedStorageId: "st_guangya", openlistMountRoot: "/光鸭", apply: true },
      {
        store,
        strmRoot: tempRoot,
        openlistClient: fakeOpenList,
        listStorages: async () => [storage],
        loadScanRoots: async () => [],
        loadOrganizedSamples: async () => samples,
      },
    );
    expect(appliedAgain.createdCount).toBe(0);
    expect(appliedAgain.updatedCount).toBe(3);
    expect((await store.listMappings(accountId)).length).toBe(3);
  });

  it("子目录自定义挂载场景下智能对齐通过真实片目指纹精准锁定目录并预览可播链接", async () => {
    const store = createInMemoryStrmStore();
    const accountId = "acct_align_fp";
    await saveStrmSettings(
      accountId,
      {
        enabled: true,
        openlistBaseUrl: "http://10.0.0.8:5244",
        urlEncodingMode: "segment",
      },
      { store, strmRoot: tempRoot },
    );

    const storage: ConnectedStorage = {
      id: "st_quark",
      accountId,
      provider: "quark",
      providerUid: "uid_qk",
      label: "夸克影视",
      payload: {},
      rootCid: "root_qk",
      moviesCid: "cid_qk_movies",
      tvCid: null,
      animeCid: null,
      status: "active",
      frozenReason: null,
      frozenAt: null,
      createdAt: "2026-12-20T00:00:00.000Z",
    };

    // OpenList 里只挂了子目录，且名字完全自定义为 /私人影音/收藏片库
    const dirTree: Record<string, Array<{ name: string; isDir: boolean; size: number; sign?: string }>> = {
      "/私人影音": [{ name: "收藏片库", isDir: true, size: 0 }],
      "/私人影音/收藏片库": [{ name: "星际穿越 (2014) [tmdbid=157336]", isDir: true, size: 0 }],
      "/私人影音/收藏片库/星际穿越 (2014) [tmdbid=157336]": [
        { name: "Interstellar.2014.4K.mkv", isDir: false, size: 32_000_000_000 },
      ],
    };

    const fakeOpenList: OpenListClient = {
      testConnection: vi.fn(),
      listDirectory: vi.fn(async (targetPath: string) => {
        const items = dirTree[targetPath];
        if (!items) throw new OpenListError("API_ERROR", "not found", { statusCode: 404 });
        return {
          path: targetPath,
          items: items.map((it) => ({
            ...it,
            sign: it.sign ?? "",
            modified: "2026-12-20T00:00:00Z",
          })),
          total: items.length,
          page: 1,
          perPage: 200,
          provider: "mock",
        };
      }),
      getFileInfo: vi.fn(),
      downloadFile: vi.fn(),
      uploadFile: vi.fn(),
      removeFiles: vi.fn(),
    };

    const probe = await autoAlignStrmMappings(
      accountId,
      { connectedStorageId: "st_quark", openlistMountRoot: "/私人影音", apply: false },
      {
        store,
        strmRoot: tempRoot,
        openlistClient: fakeOpenList,
        listStorages: async () => [storage],
        loadScanRoots: async () => [],
        loadOrganizedSamples: async () =>
          new Map([
            [
              "cid_qk_movies",
              [
                {
                  organizedRelativePath: "星际穿越 (2014) [tmdbid=157336]/Interstellar.2014.4K.mkv",
                  organizedName: "Interstellar.2014.4K.mkv",
                },
              ],
            ],
          ]),
      },
    );

    expect(probe.candidates).toHaveLength(1);
    const cand = probe.candidates[0]!;
    expect(cand.matchStrategy).toBe("fingerprint");
    expect(cand.openlistPath).toBe("/私人影音/收藏片库");
    expect(cand.matchedSampleFolders).toContain("星际穿越 (2014) [tmdbid=157336]");
    expect(cand.verifiedReachable).toBe(true);
    expect(cand.sampleStrmUrl).toContain("http://10.0.0.8:5244/d/");
    expect(cand.sampleStrmUrl).toContain("Interstellar.2014.4K.mkv");
  });

  it("运行期拼接缺失中间目录时自动使用 remoteRootPath 二次兜底防 404", async () => {
    const store = createInMemoryStrmStore();
    const accountId = "acct_fallback_404";
    await ensureStrmMountSentinel(tempRoot);
    await saveStrmSettings(
      accountId,
      {
        enabled: true,
        openlistBaseUrl: "http://192.168.1.20:5244",
        urlEncodingMode: "segment",
        scraper: { enabled: false },
      },
      { store, strmRoot: tempRoot },
    );

    const nowIso = new Date().toISOString();
    // 模拟用户手工只填了盘根 /光鸭，而真实云端文件在 /光鸭/Mediary Scout/Movies/...
    await store.upsertMapping({
      id: "map_root_only",
      accountId,
      connectedStorageId: "st_gy",
      storageLabel: "光鸭",
      remoteRootId: "cid_movies",
      remoteRootPath: "Mediary Scout/Movies",
      openlistPath: "/光鸭",
      localSubpath: "Movies",
      embyPathPrefix: "/media/strm/Movies",
      mediaKind: "movie",
      copySubtitles: false,
      uploadScrapedToCloud: false,
      enabled: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const fakeOpenList: OpenListClient = {
      testConnection: vi.fn(),
      listDirectory: vi.fn(async (dirPath: string) => {
        if (dirPath === "/光鸭/Mediary Scout/Movies/流浪地球2 (2023)") {
          return {
            path: dirPath,
            items: [
              {
                name: "流浪地球2 (2023).mkv",
                isDir: false,
                size: 15_000_000_000,
                sign: "",
                modified: nowIso,
              },
            ],
            total: 1,
            page: 1,
            perPage: 200,
            provider: "mock",
          };
        }
        return { path: dirPath, items: [], total: 0, page: 1, perPage: 200, provider: "mock" };
      }),
      getFileInfo: vi.fn(),
      downloadFile: vi.fn(),
      uploadFile: vi.fn(),
      removeFiles: vi.fn(),
    };

    const fakePool = {
      query: vi.fn(async () => ({
        rows: [
          {
            connected_storage_id: "st_gy",
            file_id: "file_1",
            target_root_id: "cid_movies",
            organized_name: "流浪地球2 (2023).mkv",
            organized_relative_path: "流浪地球2 (2023)/流浪地球2 (2023).mkv",
            identity: { mediaType: "movie", tmdbId: 842675, title: "流浪地球2", year: 2023 },
          },
        ],
      })),
    } as unknown as import("pg").Pool;

    const result = await onMediaLandedForStrm(
      accountId,
      [{ titleName: "流浪地球2", mediaType: "movie", tmdbId: 842675 }],
      {
        store,
        pool: fakePool,
        strmRoot: tempRoot,
        openlistClient: fakeOpenList,
        scraperPort: { scrapeEntry: vi.fn(async () => ({ ok: true, writtenFiles: [] })) },
        refreshServers: vi.fn(async () => ({ refreshed: [], failures: [] })),
        settingsRepository: { getSetting: async () => null },
      },
    );

    expect(result.handled).toBe(true);
    const writtenStrm = await fs.readFile(
      path.join(tempRoot, "Movies", "流浪地球2 (2023)", "流浪地球2 (2023).strm"),
      "utf8",
    );
    expect(writtenStrm).toContain(
      "http://192.168.1.20:5244/d/%E5%85%89%E9%B8%AD/Mediary%20Scout/Movies/",
    );

    // 校验 saveStrmSettings 原子性：若其他字段校验失败，不提前持久化全局 strmRootDir
    const kv = new Map<string, string>();
    const repo = {
      async getSetting(key: string) {
        return kv.get(key) ?? null;
      },
      async setSetting(key: string, value: string) {
        kv.set(key, value);
      },
      async deleteSetting(key: string) {
        kv.delete(key);
      },
    };
    const nextDir = path.join(tempRoot, "should-not-persist-on-error");
    await expect(
      saveStrmSettings(
        accountId,
        {
          strmRootDir: nextDir,
          openlistBaseUrl: "ftp://invalid-protocol.example.com",
        },
        { store, repository: repo },
      ),
    ).rejects.toMatchObject({ name: StrmRuntimeError.name, status: 400 });
    expect(kv.has(STRM_LOCAL_ROOT_SETTING_KEY)).toBe(false);
  });

  it("智能对齐读取 OpenList 凭证失效目录时透传真实脱敏报错并给出中文排查指引", async () => {
    const store = createInMemoryStrmStore();
    const accountId = "acct_align_auth_err";
    await saveStrmSettings(
      accountId,
      {
        enabled: true,
        openlistBaseUrl: "http://openlist:5244",
        urlEncodingMode: "segment",
      },
      { store, strmRoot: tempRoot },
    );

    const storage: ConnectedStorage = {
      id: "st_gy_err",
      accountId,
      provider: "guangya",
      providerUid: "uid_gy_err",
      label: "光鸭云盘",
      payload: {},
      rootCid: "root_gy",
      moviesCid: "cid_movies",
      tvCid: null,
      animeCid: null,
      status: "active",
      frozenReason: null,
      frozenAt: null,
      createdAt: "2026-12-21T00:00:00.000Z",
    };

    const fakeOpenList: OpenListClient = {
      testConnection: vi.fn(),
      listDirectory: vi.fn(async (targetPath: string) => {
        if (targetPath === "/GY") {
          throw new OpenListError(
            "API_ERROR",
            'OpenList 接口返回错误（code=500）：failed get objs: refresh token failed: {"error":"invalid_grant","message":"The refresh token is incorrect or expired"}',
            { statusCode: 200, apiCode: 500 },
          );
        }
        return {
          path: targetPath,
          items: [],
          total: 0,
          page: 1,
          perPage: 200,
          provider: "mock",
        };
      }),
      getFileInfo: vi.fn(),
      downloadFile: vi.fn(),
      uploadFile: vi.fn(),
      removeFiles: vi.fn(),
    };

    let caught: unknown;
    try {
      await autoAlignStrmMappings(
        accountId,
        { connectedStorageId: "st_gy_err", openlistMountRoot: "/GY", apply: false },
        {
          store,
          strmRoot: tempRoot,
          openlistClient: fakeOpenList,
          listStorages: async () => [storage],
          loadScanRoots: async () => [],
          loadOrganizedSamples: async () => new Map(),
        },
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(StrmRuntimeError);
    const err = caught as StrmRuntimeError;
    expect(err.status).toBe(502);
    expect(err.message).toContain("登录凭证已过期或失效");
    expect(err.message).toContain("OpenList 后台");
    expect(err.message).toContain("invalid_grant");
    expect(err.message).not.toContain("请确认 OpenList 已连通且该挂载路径存在");
  });

  it("后台 Worker 在无启用映射时跳过暗哨扫描，且相同暗哨错误日志 10 分钟内仅记录一次", async () => {
    const store = createInMemoryStrmStore();
    const accountId = "acct_worker_throttle";
    await saveStrmSettings(
      accountId,
      {
        enabled: true,
        openlistBaseUrl: "http://openlist:5244",
        deleteSyncMode: "approval",
      },
      { store, strmRoot: tempRoot },
    );

    const fakePool = { query: vi.fn() } as unknown as import("pg").Pool;
    const scanMock = vi.fn(async () => ({
      skipped: false,
      fuseTripped: false,
      newlyObserved: 0,
      canceledAsRename: 0,
      canceledAsRestored: 0,
      movedToApproval: 0,
      deletedCloud: 0,
      trippedEvents: 0,
      failedDeletes: 0,
    }));
    const watcherFactory = vi.fn(async () => ({ scanLocalDeletions: scanMock }));

    // 尚未配置任何启用映射时，不得触发本地删片暗哨巡检
    await runStrmWorkerAccountTick(accountId, new Date("2026-12-21T08:00:00.000Z"), {
      store,
      pool: fakePool,
      strmRoot: tempRoot,
      watcherFactory,
    });
    expect(watcherFactory).not.toHaveBeenCalled();
    expect(scanMock).not.toHaveBeenCalled();

    // 验证暗哨错误日志 10 分钟冷却降频
    const emitted: string[] = [];
    const baseLogger = {
      log(event: { message: string }) {
        emitted.push(event.message);
      },
    };
    const fuseEvent = {
      stage: "delete" as const,
      level: "error" as const,
      message: "挂载暗哨异常，已全域熔断：STRM 根目录不存在或挂载已断开",
    };

    const t0 = Date.parse("2026-12-21T08:00:00.000Z");
    createThrottledDeleteWatcherLogger(accountId, t0, 10 * 60_000, baseLogger).log(fuseEvent);
    createThrottledDeleteWatcherLogger(accountId, t0 + 20_000, 10 * 60_000, baseLogger).log(fuseEvent);
    expect(emitted).toHaveLength(1);

    createThrottledDeleteWatcherLogger(accountId, t0 + 10 * 60_000 + 1, 10 * 60_000, baseLogger).log(fuseEvent);
    expect(emitted).toHaveLength(2);
  });

  it("evaluateStrmScrapeRenameGate 严格拦截未重命名、漂移、排队中与文件名不一致的条目", () => {
    const mapping = { openlistPath: "/115/电影" };
    type MetaValue = StorageMediaIndexCache["byFileId"] extends Map<string, infer T> ? T : never;
    const cleanMeta: MetaValue = {
      remoteFileId: "fid_clean",
      tmdbId: 157336,
      mediaType: "movie",
      title: "星际穿越",
      year: 2014,
      seasonNumber: null,
      episodeCodes: [],
      organizedName: "星际穿越 (2014).mkv",
      organizedRelativePath: "星际穿越 (2014)/星际穿越 (2014).mkv",
      source: "organization_index",
    };
    const acqMeta: MetaValue = {
      remoteFileId: "fid_acq",
      tmdbId: 603,
      mediaType: "movie",
      title: "",
      year: null,
      seasonNumber: null,
      episodeCodes: [],
      organizedName: "黑客帝国 (1999).mkv",
      source: "acquisition_naming",
    };
    const index: StorageMediaIndexCache = {
      byFileId: new Map([
        ["fid_clean", cleanMeta],
        ["fid_acq", acqMeta],
      ]),
      byRelPathLower: new Map([["星际穿越 (2014)/星际穿越 (2014).mkv", cleanMeta]]),
      byLastTwoSegmentsLower: new Map([["星际穿越 (2014)/星际穿越 (2014).mkv", cleanMeta]]),
      byVerifiedAcqNameLower: new Map([["黑客帝国 (1999).mkv", acqMeta]]),
      driftedFileIds: new Set(["fid_drifted"]),
      driftedRelPathsLower: new Set(["漂移影片 (2020)/old.name.mkv"]),
      pendingOrgFileIds: new Set(["fid_pending"]),
    };

    // 1. 未整理裸文件（即使自带 tmdbid 字样）→ 拦截
    const unrenamed = evaluateStrmScrapeRenameGate({
      mapping,
      index,
      entry: {
        remoteFileId: "fid_raw",
        openlistPath: "/115/电影/Interstellar [tmdbid=157336].mkv",
        remotePath: "/电影/Interstellar [tmdbid=157336].mkv",
        localStrmPath: "Movies/Interstellar [tmdbid=157336].strm",
      },
    });
    expect(unrenamed.allowed).toBe(false);
    expect(unrenamed.reason).toBe("unrenamed");

    // 2. 仍在整理队列中的文件 → 拦截
    const pending = evaluateStrmScrapeRenameGate({
      mapping,
      index,
      entry: {
        remoteFileId: "fid_pending",
        openlistPath: "/115/电影/星际穿越 (2014)/星际穿越 (2014).mkv",
        remotePath: "/电影/星际穿越 (2014)/星际穿越 (2014).mkv",
        localStrmPath: "Movies/星际穿越 (2014)/星际穿越 (2014).strm",
      },
    });
    expect(pending.allowed).toBe(false);
    expect(pending.reason).toBe("pending_organization");

    // 3. 命名已漂移文件 → 拦截
    const drifted = evaluateStrmScrapeRenameGate({
      mapping,
      index,
      entry: {
        remoteFileId: "fid_drifted",
        openlistPath: "/115/电影/漂移影片 (2020)/old.name.mkv",
        remotePath: "/电影/漂移影片 (2020)/old.name.mkv",
        localStrmPath: "Movies/漂移影片 (2020)/old.name.strm",
      },
    });
    expect(drifted.allowed).toBe(false);
    expect(drifted.reason).toBe("drifted");

    // 4. fileId 命中但当前文件名与已记录规范名不一致 → 拦截
    const mismatch = evaluateStrmScrapeRenameGate({
      mapping,
      index,
      entry: {
        remoteFileId: "fid_clean",
        openlistPath: "/115/电影/星际穿越 (2014)/wrong.release.mkv",
        remotePath: "/电影/星际穿越 (2014)/wrong.release.mkv",
        localStrmPath: "Movies/星际穿越 (2014)/wrong.release.strm",
      },
    });
    expect(mismatch.allowed).toBe(false);
    expect(mismatch.reason).toBe("name_mismatch");

    // 5. 经库管理整理核实（clean）与经搜片命名核实（verified）→ 放行
    const cleanOk = evaluateStrmScrapeRenameGate({
      mapping,
      index,
      entry: {
        remoteFileId: "fid_clean",
        openlistPath: "/115/电影/星际穿越 (2014)/星际穿越 (2014).mkv",
        remotePath: "/电影/星际穿越 (2014)/星际穿越 (2014).mkv",
        localStrmPath: "Movies/星际穿越 (2014)/星际穿越 (2014).strm",
      },
    });
    expect(cleanOk.allowed).toBe(true);
    expect(cleanOk.reason).toBe("ok");
    expect(cleanOk.matchedMeta?.tmdbId).toBe(157336);

    const acqOk = evaluateStrmScrapeRenameGate({
      mapping,
      index,
      entry: {
        remoteFileId: null,
        openlistPath: "/115/电影/黑客帝国 (1999)/黑客帝国 (1999).mkv",
        remotePath: "/电影/黑客帝国 (1999)/黑客帝国 (1999).mkv",
        localStrmPath: "Movies/黑客帝国 (1999)/黑客帝国 (1999).strm",
      },
    });
    expect(acqOk.allowed).toBe(true);
    expect(acqOk.reason).toBe("ok");
    expect(acqOk.matchedMeta?.tmdbId).toBe(603);
  });

  it("onOrganizationVerifiedForStrm 重命名完成后自动清理旧名 STRM、清目录索引并按新名生成刮削", async () => {
    const store = createInMemoryStrmStore();
    const deletedIndexMappings: string[] = [];
    store.deleteDirectoryIndexByMapping = vi.fn(async (_acct: string, mappingId: string) => {
      deletedIndexMappings.push(mappingId);
      return 1;
    });

    const accountId = "acct_org_chain";
    const storageId = "st_115_chain";
    await saveStrmSettings(
      accountId,
      { enabled: true, openlistBaseUrl: "http://127.0.0.1:5244", urlEncodingMode: "segment" },
      { store, strmRoot: tempRoot },
    );

    const mapping: StrmDirectoryMapping = {
      id: "map_movie_chain",
      accountId,
      connectedStorageId: storageId,
      storageLabel: "115主盘",
      remoteRootId: "root_movies",
      remoteRootPath: "/Movies",
      openlistPath: "/115/Movies",
      localSubpath: "Movies",
      embyPathPrefix: "/media/Movies",
      mediaKind: "movie",
      copySubtitles: false,
      uploadScrapedToCloud: false,
      enabled: true,
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    };
    await store.upsertMapping(mapping);

    // 预先制造该 fileId 重命名前遗留的旧名 STRM 文件与账本记录
    const oldRelPath = "Movies/raw.release.1080p.strm";
    const oldAbsPath = path.join(tempRoot, oldRelPath);
    await fs.mkdir(path.dirname(oldAbsPath), { recursive: true });
    await fs.writeFile(oldAbsPath, "http://127.0.0.1:5244/d/115/Movies/raw.release.1080p.mkv", "utf8");
    const oldEntry = await store.upsertEntry({
      id: "ent_old_name",
      accountId,
      mappingId: mapping.id,
      connectedStorageId: storageId,
      remoteFileId: "fid_dune_2",
      remotePath: "/Movies/raw.release.1080p.mkv",
      openlistPath: "/115/Movies/raw.release.1080p.mkv",
      localStrmPath: oldRelPath,
      fileSizeBytes: 888,
      tmdbId: null,
      mediaType: null,
      title: null,
      year: null,
      seasonNumber: null,
      episodeCodes: [],
      strmHash: "old_hash",
      scrapeStatus: "skipped",
      cloudUploadStatus: "none",
      status: "active",
      lastSeenAt: "2026-12-25T00:00:00.000Z",
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    });

    const fakeOpenList: OpenListClient = {
      testConnection: vi.fn(),
      listDirectory: vi.fn().mockResolvedValue({
        path: "/115/Movies/沙丘2 (2024)",
        items: [{ name: "沙丘2 (2024).mkv", isDir: false, size: 9999, modified: "", sign: "s2" }],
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
    const scrapeSpy = vi.fn().mockResolvedValue({ ok: true, writtenFiles: ["poster.jpg"] });
    const refreshSpy = vi.fn().mockResolvedValue(undefined);

    await onOrganizationVerifiedForStrm(
      { accountId, connectedStorageId: storageId },
      [
        {
          fileId: "fid_dune_2",
          targetRootId: "root_movies",
          organizedName: "沙丘2 (2024).mkv",
          organizedRelativePath: "沙丘2 (2024)/沙丘2 (2024).mkv",
          identity: {
            mediaTitleId: "mt_dune2",
            trackedSeasonId: "ts_dune2",
            mediaType: "movie",
            title: "沙丘2",
            originalTitle: "Dune: Part Two",
            year: 2024,
            tmdbId: 693134,
          },
        },
      ],
      {
        store,
        pool: { query: vi.fn(async () => ({ rows: [] })) } as unknown as import("pg").Pool,
        strmRoot: tempRoot,
        openlistClient: fakeOpenList,
        scraperPort: { scrapeEntry: scrapeSpy },
        refreshServers: refreshSpy,
      },
    );

    // 旧名 STRM 已被清理且账本停用
    await expect(fs.access(oldAbsPath)).rejects.toThrow();
    expect((await store.getEntry(accountId, oldEntry.id))?.status).toBe("deleted_local");

    // 目录索引已失效清空
    expect(deletedIndexMappings).toEqual([mapping.id]);

    // 新规范 STRM 已落盘并直接触发刮削与精准刷新
    const newAbsPath = path.join(tempRoot, "Movies", "沙丘2 (2024)", "沙丘2 (2024).strm");
    const newContent = await fs.readFile(newAbsPath, "utf8");
    expect(newContent).toContain("http://127.0.0.1:5244/d/115/Movies/");
    expect(scrapeSpy).toHaveBeenCalledTimes(1);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });
});
