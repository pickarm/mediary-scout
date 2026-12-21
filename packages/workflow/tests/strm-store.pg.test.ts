import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import {
  PostgresStrmStore,
  STRM_SCHEMA_ADVISORY_LOCK_KEY,
  decryptStrmSecret,
  encryptStrmSecret,
} from "../src/strm/strm-store.js";
import {
  createDefaultStrmScraperConfig,
  createDefaultStrmSettings,
  type StrmConflictRecord,
  type StrmDeleteEventRecord,
  type StrmDirectoryMapping,
  type StrmEntryRecord,
  type StrmScrapeRecord,
} from "../src/strm/types.js";

const adminUrl = process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL;
const policyPath = fileURLToPath(
  new URL("../../../scripts/fork-migration-policy.json", import.meta.url),
);

describe.skipIf(!adminUrl)("STRM 7 张表建表、并发安全与完整 CRUD（PostgreSQL）", () => {
  it("支持并发 ensureSchema、7 表完整 CRUD、账号隔离、事务回滚、同源密钥与迁移策略列对账", async () => {
    const dbName = `strm_store_${randomUUID().replaceAll("-", "")}`;
    const adminPool = new Pool({ connectionString: adminUrl });
    adminPool.on("error", () => {});
    let pool: Pool | null = null;

    try {
      await adminPool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(adminUrl!);
      url.pathname = `/${dbName}`;
      pool = new Pool({ connectionString: url.toString() });
      pool.on("error", () => {});

      expect(STRM_SCHEMA_ADVISORY_LOCK_KEY).toBe(4_011_989_153);

      // 并发建表，验证 advisory lock 保护下无 DDL 死锁
      const storeA = new PostgresStrmStore(pool);
      const storeB = new PostgresStrmStore(pool);
      await Promise.all([storeA.ensureSchema(), storeB.ensureSchema(), storeA.ensureSchema()]);

      // 核对 fork-migration-policy.json 中 7 张 strm 表列定义与真实 PostgreSQL 列完全一致
      const policy = JSON.parse(readFileSync(policyPath, "utf8")) as {
        fingerprintTables: Array<{
          id: string;
          table: string;
          columns: string[];
          group: string;
          required: boolean;
        }>;
      };
      const strmPolicies = policy.fingerprintTables.filter((t) => t.group === "strm");
      expect(strmPolicies.map((t) => t.table).sort()).toEqual([
        "strm_conflicts",
        "strm_delete_events",
        "strm_directory_index",
        "strm_directory_mappings",
        "strm_entries",
        "strm_scrape_records",
        "strm_settings",
      ]);
      for (const tablePolicy of strmPolicies) {
        expect(tablePolicy.required).toBe(false);
        const colRes = await pool.query<{ column_name: string }>(
          `SELECT column_name
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = $1
           ORDER BY ordinal_position ASC`,
          [tablePolicy.table],
        );
        expect(colRes.rows.map((r) => r.column_name)).toEqual(tablePolicy.columns);
      }

      // 1. 数据库同源密钥解析 + 配置读写与脱敏视图
      const masterSecret1 = await storeA.resolveMasterSecret();
      const masterSecret2 = await storeB.resolveMasterSecret();
      expect(masterSecret1).toBeTruthy();
      expect(masterSecret2).toBe(masterSecret1);

      const now = "2026-12-20T12:00:00.000Z";
      const tokenEncrypted = encryptStrmSecret("alist-pg-secret-token-7788", masterSecret1);
      const savedSettings = await storeA.upsertSettings({
        ...createDefaultStrmSettings("acct_alpha", now),
        enabled: true,
        openlistBaseUrl: "http://127.0.0.1:5244",
        openlistTokenEncrypted: tokenEncrypted,
        scraper: {
          ...createDefaultStrmScraperConfig(),
          enableOmdb: true,
          omdbApiKeyEncrypted: encryptStrmSecret("omdb-secret-9900", masterSecret1),
        },
      });
      expect(savedSettings.enabled).toBe(true);
      expect(decryptStrmSecret(savedSettings.openlistTokenEncrypted!, masterSecret1)).toBe(
        "alist-pg-secret-token-7788",
      );

      const view = await storeA.getSettingsView("acct_alpha");
      expect(view.hasOpenlistToken).toBe(true);
      expect(view.openlistTokenMask).toBe("al****7788");
      expect(view.scraper.hasOmdbApiKey).toBe(true);
      expect(JSON.stringify(view)).not.toContain("alist-pg-secret-token-7788");

      // 另一账号读取默认配置且互不串数据
      const otherSettings = await storeA.getSettings("acct_beta");
      expect(otherSettings.enabled).toBe(false);
      expect(otherSettings.openlistBaseUrl).toBe("");

      // 2. 目录映射 CRUD 与跨账号写保护
      const mapping: StrmDirectoryMapping = {
        id: "map_1",
        accountId: "acct_alpha",
        connectedStorageId: "cs_115",
        storageLabel: "115 主盘",
        remoteRootId: "cid_root_1",
        remoteRootPath: "/媒体库/电影",
        openlistPath: "/115/媒体库/电影",
        localSubpath: "movies",
        embyPathPrefix: "/media/strm/movies",
        mediaKind: "movie",
        copySubtitles: true,
        uploadScrapedToCloud: false,
        enabled: true,
        createdAt: now,
        updatedAt: now,
      };
      await storeA.upsertMapping(mapping);
      expect(await storeA.listMappings("acct_alpha")).toHaveLength(1);
      expect(await storeA.listMappings("acct_beta")).toHaveLength(0);
      await expect(
        storeA.upsertMapping({ ...mapping, accountId: "acct_beta", localSubpath: "beta_movies" }),
      ).rejects.toThrow(/跨账号/);

      // 3. STRM 条目幂等 upsert、状态更新与批量标记
      const entry: StrmEntryRecord = {
        id: "ent_1",
        accountId: "acct_alpha",
        mappingId: "map_1",
        connectedStorageId: "cs_115",
        remoteFileId: "file_100",
        remotePath: "/媒体库/电影/沙丘 (2021)/沙丘.mkv",
        openlistPath: "/115/媒体库/电影/沙丘 (2021)/沙丘.mkv",
        localStrmPath: "movies/沙丘 (2021)/沙丘.strm",
        fileSizeBytes: 24_000_000_000,
        tmdbId: 438631,
        mediaType: "movie",
        title: "沙丘",
        year: 2021,
        seasonNumber: null,
        episodeCodes: [],
        strmHash: "hash_v1",
        scrapeStatus: "pending",
        cloudUploadStatus: "none",
        status: "active",
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      };
      const insertedEntry = await storeA.upsertEntry(entry);
      expect(insertedEntry.id).toBe("ent_1");
      expect(insertedEntry.fileSizeBytes).toBe(24_000_000_000);

      // 同一 localStrmPath 再次 upsert 应保留原 id 与 createdAt 并更新 hash
      const updatedEntry = await storeA.upsertEntry({
        ...entry,
        id: "ent_should_not_replace_id",
        strmHash: "hash_v2",
        scrapeStatus: "done",
        updatedAt: "2026-12-20T12:10:00.000Z",
      });
      expect(updatedEntry.id).toBe("ent_1");
      expect(updatedEntry.strmHash).toBe("hash_v2");
      expect(updatedEntry.scrapeStatus).toBe("done");

      const byMedia = await storeA.findEntriesByMedia("acct_alpha", "movie", 438631);
      expect(byMedia).toHaveLength(1);
      expect(await storeA.getEntryByLocalPath("acct_alpha", entry.localStrmPath)).not.toBeNull();

      // 跨账号复用同一条目 id 但不同账号不得静默覆盖，必须触发主键冲突拒绝
      await expect(
        storeA.upsertEntry({
          ...entry,
          accountId: "acct_beta",
          localStrmPath: "beta/沙丘.strm",
        }),
      ).rejects.toThrow();

      // 4. 刮削缓存读写
      const scrapeRecord: StrmScrapeRecord = {
        accountId: "acct_alpha",
        mediaType: "movie",
        tmdbId: 438631,
        metadataJson: { title: "沙丘", tagline: "命运召唤" },
        ratingsJson: { douban: { value: 7.7, votes: 420000 }, themoviedb: { value: 7.8 } },
        externalIdsJson: { imdbId: "tt1160419", doubanId: "3001114" },
        writtenFiles: ["movies/沙丘 (2021)/movie.nfo", "movies/沙丘 (2021)/poster.jpg"],
        updatedAt: now,
      };
      await storeA.upsertScrapeRecord(scrapeRecord);
      const loadedScrape = await storeA.getScrapeRecord("acct_alpha", "movie", 438631);
      expect(loadedScrape?.externalIdsJson.imdbId).toBe("tt1160419");
      expect(loadedScrape?.writtenFiles).toHaveLength(2);

      // 5. 跨盘冲突幂等挂起与并发安全裁决
      const conflict: StrmConflictRecord = {
        id: "cnf_1",
        accountId: "acct_alpha",
        identityKey: "movie:438631",
        mediaType: "movie",
        tmdbId: 438631,
        title: "沙丘",
        year: 2021,
        seasonNumber: null,
        episodeCode: null,
        existingSide: {
          connectedStorageId: "cs_115",
          storageLabel: "115 主盘",
          mappingId: "map_1",
          remoteFileId: "file_100",
          remotePath: "/媒体库/电影/沙丘.mkv",
          openlistPath: "/115/媒体库/电影/沙丘.mkv",
          fileName: "沙丘.mkv",
          fileSizeBytes: 24_000_000_000,
          qualityTag: "2160p",
        },
        incomingSide: {
          connectedStorageId: "cs_quark",
          storageLabel: "夸克盘",
          mappingId: "map_2",
          remoteFileId: "file_200",
          remotePath: "/电影/沙丘.mkv",
          openlistPath: "/quark/电影/沙丘.mkv",
          fileName: "沙丘.mkv",
          fileSizeBytes: 18_000_000_000,
          qualityTag: "1080p",
        },
        status: "pending",
        resolvedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      const c1 = await storeA.upsertConflict(conflict);
      const c2 = await storeA.upsertConflict({
        ...conflict,
        id: "cnf_duplicate_ignored",
        updatedAt: "2026-12-20T12:15:00.000Z",
      });
      expect(c2.id).toBe(c1.id);
      expect(await storeA.listConflicts("acct_alpha", { status: "pending" })).toHaveLength(1);

      // 6. 反向删片事件创建、近窗口统计与 CAS 状态流转
      const delEvent: StrmDeleteEventRecord = {
        id: "del_1",
        accountId: "acct_alpha",
        entryId: "ent_1",
        source: "local_watcher",
        localStrmPath: entry.localStrmPath,
        connectedStorageId: "cs_115",
        remoteFileId: "file_100",
        remotePath: entry.remotePath,
        openlistPath: entry.openlistPath,
        mediaTitle: "沙丘",
        status: "observing",
        fuseReason: null,
        errorMessage: null,
        detectedAt: "2026-12-20T12:20:00.000Z",
        resolvedAt: null,
        updatedAt: "2026-12-20T12:20:00.000Z",
      };
      await storeA.createDeleteEvent(delEvent);
      expect(
        await storeA.countRecentDeleteEvents("acct_alpha", "2026-12-20T12:15:00.000Z"),
      ).toBe(1);

      const movedToApproval = await storeA.updateDeleteEventStatus("acct_alpha", "del_1", {
        expectedStatus: "observing",
        status: "pending_approval",
        updatedAt: "2026-12-20T12:20:20.000Z",
      });
      expect(movedToApproval?.status).toBe("pending_approval");

      // 重复使用过期 expectedStatus 更新必须返回 null（防并发重复删云端）
      const staleUpdate = await storeA.updateDeleteEventStatus("acct_alpha", "del_1", {
        expectedStatus: "observing",
        status: "deleted_cloud",
      });
      expect(staleUpdate).toBeNull();

      // 概览计数汇总
      const counts = await storeA.getOverviewCounts("acct_alpha");
      expect(counts).toEqual({
        mappingsEnabled: 1,
        entriesTotal: 1,
        entriesActive: 1,
        scrapedDone: 1,
        pendingConflicts: 1,
        pendingDeletes: 1,
      });

      // 裁决冲突（且再次裁决返回 null）
      const resolved = await storeA.resolveConflict("acct_alpha", c1.id, "kept_existing");
      expect(resolved?.status).toBe("kept_existing");
      expect(await storeA.resolveConflict("acct_alpha", c1.id, "kept_incoming")).toBeNull();

      // 7. 事务回滚验证
      await expect(
        storeA.withTransaction(async (tx) => {
          await tx.updateEntryStatus("acct_alpha", "ent_1", { status: "deleted_local" });
          throw new Error("模拟事务回滚");
        }),
      ).rejects.toThrow("模拟事务回滚");
      expect((await storeA.getEntry("acct_alpha", "ent_1"))?.status).toBe("active");

      // 8. 批量续期 last_seen_at 与目录索引 CRUD + 删映射级联清理验证
      expect(
        await storeA.touchEntriesLastSeen("acct_alpha", ["ent_1"], "2026-12-20T12:30:00.000Z"),
      ).toBe(1);
      expect((await storeA.getEntry("acct_alpha", "ent_1"))?.lastSeenAt).toBe(
        "2026-12-20T12:30:00.000Z",
      );

      await storeA.upsertDirectoryIndexBatch("acct_alpha", "map_1", [
        {
          dirPath: "/115/媒体库/电影/沙丘 (2021)",
          dirModified: "2026-12-20T12:00:00.000Z",
          entries: [
            {
              name: "沙丘.mkv",
              isDir: false,
              size: 24_000_000_000,
              modified: "2026-12-20T12:00:00.000Z",
              sign: "sig_1",
            },
          ],
          indexedAt: "2026-12-20T12:30:00.000Z",
        },
      ]);
      const cachedDirs = await storeA.listDirectoryIndex("acct_alpha", "map_1");
      expect(cachedDirs).toHaveLength(1);
      expect(cachedDirs[0]?.entries[0]?.name).toBe("沙丘.mkv");

      // 清理验证
      expect(await storeA.deleteEntry("acct_alpha", "ent_1")).toBe(true);
      expect(await storeA.deleteScrapeRecord("acct_alpha", "movie", 438631)).toBe(true);
      expect(await storeA.deleteMapping("acct_alpha", "map_1")).toBe(true);
      expect(await storeA.listDirectoryIndex("acct_alpha", "map_1")).toHaveLength(0);
    } finally {
      if (pool) {
        await pool.end().catch(() => {});
      }
      await adminPool
        .query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [dbName],
        )
        .catch(() => {});
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => {});
      await adminPool.end().catch(() => {});
    }
  });
});
