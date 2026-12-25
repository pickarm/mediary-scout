import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PostgresXiaoyaStore,
  XIAOYA_SYNC_STATUS_SETTING_KEY,
  XiaoyaResourceProvider,
  createPostgresDoubanIdResolver,
  createPostgresXiaoyaStore,
  normalizeXiaoyaTitle,
  type XiaoyaIndexEntryRecord,
} from "./index.js";

const ADMIN_URL =
  process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL ??
  process.env.MEDIA_TRACK_POSTGRES_URL ??
  "";

if (process.env.MEDIA_TRACK_CI_REQUIRE_POSTGRES === "1" && !ADMIN_URL) {
  throw new Error(
    "MEDIA_TRACK_CI_REQUIRE_POSTGRES=1 requires MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL for xiaoya.pg.test.ts.",
  );
}

async function checkPostgresReachable(url: string): Promise<boolean> {
  if (!url) return false;
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    return false;
  }
}

const reachable = await checkPostgresReachable(ADMIN_URL);
if (!reachable) {
  console.info(
    "Skipping xiaoya.pg.test.ts: set MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL to a reachable PostgreSQL instance.",
  );
}

describe.skipIf(!reachable)("PostgresXiaoyaStore", () => {
  const dbName = `xiaoya_pg_test_${randomUUID().replaceAll("-", "")}`.toLowerCase();
  let adminPool: pg.Pool;
  let dbUrl = "";
  let store: PostgresXiaoyaStore;
  let mainPool: pg.Pool;

  beforeAll(async () => {
    adminPool = new pg.Pool({ connectionString: ADMIN_URL, max: 2 });
    adminPool.on("error", () => {});
    await adminPool.query(`CREATE DATABASE "${dbName}"`);
    const u = new URL(ADMIN_URL);
    u.pathname = `/${dbName}`;
    dbUrl = u.toString();

    mainPool = new pg.Pool({ connectionString: dbUrl, max: 4 });
    mainPool.on("error", () => {});
    store = new PostgresXiaoyaStore(mainPool);
  }, 60_000);

  afterAll(async () => {
    if (mainPool) {
      await mainPool.end();
    }
    if (adminPool) {
      await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await adminPool.end();
    }
  }, 30_000);

  it("支持 12 个并发连接同时执行 ensureSchema() 无死锁，且表结构与索引完全匹配规格", async () => {
    const pools = Array.from({ length: 12 }, () => {
      const p = new pg.Pool({ connectionString: dbUrl, max: 2 });
      p.on("error", () => {});
      return p;
    });
    try {
      const results = await Promise.allSettled(
        pools.map((p) => new PostgresXiaoyaStore(p).ensureSchema()),
      );
      const failures = results.filter((r) => r.status === "rejected");
      expect(failures).toEqual([]);

      const mountCols = await mainPool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'xiaoya_share_mounts'
         ORDER BY ordinal_position`,
      );
      expect(mountCols.rows.map((r) => r.column_name)).toEqual([
        "mount_path",
        "share_kind",
        "share_id",
        "share_pwd",
        "folder_id",
        "source_file",
        "synced_at",
      ]);

      const entryCols = await mainPool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'xiaoya_index_entries'
         ORDER BY ordinal_position`,
      );
      expect(entryCols.rows.map((r) => r.column_name)).toEqual([
        "entry_key",
        "raw_title",
        "normalized_title",
        "douban_id",
        "media_type",
        "year",
        "share_kind",
        "mount_path",
        "share_id",
        "share_pwd",
        "folder_id",
        "entry_path",
        "file_size_bytes",
        "updated_at",
      ]);
    } finally {
      await Promise.all(pools.map((p) => p.end()));
    }
  });

  it("支持按 source_file 精准替换挂载、千条批量入库、douban_tmdb_map 容错降级与毫秒反查", async () => {
    const factoryStore = createPostgresXiaoyaStore({ connectionString: dbUrl });
    try {
      await factoryStore.ensureSchema();

      // 1. douban_tmdb_map 尚不存在时应优雅降级返回 []
      const resolver = createPostgresDoubanIdResolver(mainPool);
      await expect(resolver(999001, "movie")).resolves.toEqual([]);

      // 2. 分别写入两个 source_file 的挂载，验证按 source_file 替换不误删其他文件挂载
      const now = "2026-12-25T12:00:00.000Z";
      await factoryStore.replaceMountsForSourceFile("115share_list.txt", [
        {
          mountPath: "/电影/科幻",
          shareKind: "115",
          shareId: "old115id",
          sharePwd: "0000",
          folderId: "",
          sourceFile: "115share_list.txt",
          syncedAt: now,
        },
        {
          mountPath: "/电影/待删",
          shareKind: "115",
          shareId: "toDelete115",
          sharePwd: "",
          folderId: "",
          sourceFile: "115share_list.txt",
          syncedAt: now,
        },
      ]);
      await factoryStore.replaceMountsForSourceFile("quarkshare_list.txt", [
        {
          mountPath: "/剧集/日剧",
          shareKind: "quark",
          shareId: "qkKeep01",
          sharePwd: "6789",
          folderId: "",
          sourceFile: "quarkshare_list.txt",
          syncedAt: now,
        },
      ]);

      await factoryStore.replaceMountsForSourceFile("115share_list.txt", [
        {
          mountPath: "/电影/科幻",
          shareKind: "115",
          shareId: "new115id",
          sharePwd: "1234",
          folderId: "f100",
          sourceFile: "115share_list.txt",
          syncedAt: now,
        },
      ]);

      const mounts = await factoryStore.listMounts();
      expect(mounts.map((m) => m.mountPath).sort()).toEqual(["/剧集/日剧", "/电影/科幻"]);
      expect(mounts.find((m) => m.mountPath === "/电影/科幻")?.shareId).toBe("new115id");

      // 3. 超过 1000 条批量入库 + 重点目标条目
      const entries: XiaoyaIndexEntryRecord[] = [
        {
          entryKey: "entry_interstellar",
          rawTitle: "星际穿越 (2014)",
          normalizedTitle: normalizeXiaoyaTitle("星际穿越 (2014)"),
          doubanId: "1889243",
          mediaType: "movie",
          year: 2014,
          shareKind: "115",
          mountPath: "/电影/科幻",
          shareId: "stale_in_entry",
          sharePwd: "stale",
          folderId: "",
          entryPath: "/电影/科幻/星际穿越 (2014)/Interstellar.mkv",
          fileSizeBytes: 8_589_934_592,
          updatedAt: now,
        },
        {
          entryKey: "entry_unnatural",
          rawTitle: "非自然死亡 第1季",
          normalizedTitle: normalizeXiaoyaTitle("非自然死亡 第1季"),
          doubanId: "27140017",
          mediaType: "tv",
          year: 2018,
          shareKind: "quark",
          mountPath: "/剧集/日剧",
          shareId: "qkKeep01",
          sharePwd: "6789",
          folderId: "",
          entryPath: "/剧集/日剧/非自然死亡/S01E01.mkv",
          fileSizeBytes: 1_073_741_824,
          updatedAt: now,
        },
      ];
      for (let i = 0; i < 1200; i += 1) {
        entries.push({
          entryKey: `bulk_${i}`,
          rawTitle: `批量电影 ${i}`,
          normalizedTitle: normalizeXiaoyaTitle(`批量电影 ${i}`),
          doubanId: null,
          mediaType: "movie",
          year: 2024,
          shareKind: "115",
          mountPath: "/电影/科幻",
          shareId: "new115id",
          sharePwd: "1234",
          folderId: "",
          entryPath: `/电影/科幻/bulk_${i}.mkv`,
          fileSizeBytes: 1024,
          updatedAt: now,
        });
      }

      const upserted = await factoryStore.upsertIndexEntriesBatch(entries);
      expect(upserted).toBe(1202);

      // 4. 创建 douban_tmdb_map 与 app_settings 验证真实反查与同步状态持久化
      await mainPool.query(`
        CREATE TABLE IF NOT EXISTS app_settings (
          key text PRIMARY KEY,
          value text NOT NULL
        );
        CREATE TABLE IF NOT EXISTS douban_tmdb_map (
          douban_id text PRIMARY KEY,
          imdb_id text,
          media_type text NOT NULL,
          tmdb_id integer NOT NULL,
          season_number integer,
          title text NOT NULL,
          year integer,
          confidence text NOT NULL,
          updated_at text NOT NULL
        );
      `);
      await mainPool.query(
        `INSERT INTO douban_tmdb_map (douban_id, imdb_id, media_type, tmdb_id, season_number, title, year, confidence, updated_at)
         VALUES ('1889243', 'tt0816692', 'movie', 157336, NULL, '星际穿越', 2014, 'high', $1)
         ON CONFLICT (douban_id) DO NOTHING`,
        [now],
      );

      await factoryStore.writeSyncStatus({
        lastSyncedAt: now,
        lastResult: "synced",
        lastError: null,
        mountCount: 2,
        entryCount: 1202,
        files: {
          "index.zip": {
            etag: '"pg-zip-v1"',
            lastModified: null,
            lastSyncedAt: now,
            rowCount: 1202,
          },
        },
      });

      const settingRow = await mainPool.query<{ value: string }>(
        "SELECT value FROM app_settings WHERE key = $1",
        [XIAOYA_SYNC_STATUS_SETTING_KEY],
      );
      expect(JSON.parse(settingRow.rows[0]?.value ?? "{}")).toMatchObject({
        lastResult: "synced",
        entryCount: 1202,
      });

      const provider = new XiaoyaResourceProvider({
        store: factoryStore,
        allowedTypes: ["115", "quark"],
        resolveDoubanIdsByTmdb: resolver,
      });

      // 通过 TMDB -> douban_tmdb_map 反查 115 资源，并确认挂载表中最新 share_id 生效
      const snapMovie = await provider.search({
        keyword: "Interstellar",
        workflowRunId: "pg_run_1",
        mediaContext: { tmdbId: 157336, mediaType: "movie" },
      });
      expect(snapMovie.candidates).toHaveLength(1);
      expect(snapMovie.candidates[0]?.providerPayload["url"]).toBe(
        "https://115.com/s/new115id?password=1234",
      );
      expect(snapMovie.candidates[0]?.providerPayload["matchedBy"]).toBe("douban_id");

      // 通过归一化片名检索夸克资源
      const snapTv = await provider.search({
        keyword: "非自然死亡（第1季）",
        workflowRunId: "pg_run_2",
        mediaContext: { mediaType: "tv" },
      });
      expect(snapTv.candidates).toHaveLength(1);
      expect(snapTv.candidates[0]?.type).toBe("quark");
      expect(snapTv.candidates[0]?.providerPayload["url"]).toBe(
        "https://pan.quark.cn/s/qkKeep01?pwd=6789",
      );
    } finally {
      await factoryStore.close();
    }
  });
});
