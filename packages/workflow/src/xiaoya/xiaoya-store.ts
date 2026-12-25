import pg, { type Pool, type PoolClient } from "pg";
import type { MediaType } from "../domain.js";

export const XIAOYA_SCHEMA_ADVISORY_LOCK_KEY = 4_011_989_154;
export const XIAOYA_SYNC_STATUS_SETTING_KEY = "xiaoya_sync_status_json";
export const XIAOYA_SYNC_BATCH_SIZE = 1000;
export const DEFAULT_XIAOYA_BASE_URL = "https://ailg.ggbond.org";
export const DEFAULT_XIAOYA_SYNC_INTERVAL_HOURS = 24;

export type XiaoyaShareKind = "115" | "quark" | "123";

export interface XiaoyaConfig {
  enabled: boolean;
  baseUrl: string;
  syncIntervalHours: number;
}

export interface XiaoyaSyncFileState {
  etag: string | null;
  lastModified: string | null;
  lastSyncedAt: string | null;
  rowCount: number;
}

export interface XiaoyaSyncStatus {
  lastSyncedAt: string | null;
  lastResult: "idle" | "synced" | "not_modified" | "failed";
  lastError: string | null;
  mountCount: number;
  entryCount: number;
  files: Record<string, XiaoyaSyncFileState>;
}

export interface XiaoyaShareMountRecord {
  mountPath: string;
  shareKind: XiaoyaShareKind;
  shareId: string;
  sharePwd: string;
  folderId: string;
  sourceFile: string;
  syncedAt: string;
}

export interface XiaoyaIndexEntryRecord {
  entryKey: string;
  rawTitle: string;
  normalizedTitle: string;
  doubanId: string | null;
  mediaType: string | null;
  year: number | null;
  shareKind: XiaoyaShareKind;
  mountPath: string;
  shareId: string;
  sharePwd: string;
  folderId: string;
  entryPath: string;
  fileSizeBytes: number | null;
  updatedAt: string;
}

export interface XiaoyaSearchQuery {
  doubanIds?: readonly string[];
  normalizedTitles?: readonly string[];
  shareKinds?: readonly XiaoyaShareKind[];
  mediaType?: MediaType;
  year?: number;
  limit?: number;
}

export interface XiaoyaMatchedEntry extends XiaoyaIndexEntryRecord {
  matchedBy: "douban_id" | "exact_title" | "fuzzy_title";
}

export interface XiaoyaSettingCallbacks {
  readSetting?: (key: string) => Promise<string | null>;
  writeSetting?: (key: string, value: string) => Promise<void>;
}

export interface XiaoyaStore {
  ensureSchema(): Promise<void>;
  replaceMountsForSourceFile(
    sourceFile: string,
    mounts: readonly XiaoyaShareMountRecord[],
  ): Promise<number>;
  listMounts(): Promise<XiaoyaShareMountRecord[]>;
  upsertIndexEntriesBatch(
    entries: readonly XiaoyaIndexEntryRecord[],
    batchSize?: number,
  ): Promise<number>;
  findEntries(query: XiaoyaSearchQuery): Promise<XiaoyaMatchedEntry[]>;
  getCounts(): Promise<{ mountCount: number; entryCount: number }>;
  readSyncStatus(): Promise<XiaoyaSyncStatus>;
  writeSyncStatus(status: XiaoyaSyncStatus): Promise<void>;
}

export type XiaoyaQueryablePool = Pick<Pool, "query" | "connect">;

export function createDefaultXiaoyaSyncStatus(): XiaoyaSyncStatus {
  return {
    lastSyncedAt: null,
    lastResult: "idle",
    lastError: null,
    mountCount: 0,
    entryCount: 0,
    files: {},
  };
}

export function parseXiaoyaSyncStatus(raw: string | null | undefined): XiaoyaSyncStatus {
  if (!raw) {
    return createDefaultXiaoyaSyncStatus();
  }
  try {
    const parsed = JSON.parse(raw) as Partial<XiaoyaSyncStatus> | null;
    if (!parsed || typeof parsed !== "object") {
      return createDefaultXiaoyaSyncStatus();
    }
    const files: Record<string, XiaoyaSyncFileState> = {};
    if (parsed.files && typeof parsed.files === "object") {
      for (const [k, v] of Object.entries(parsed.files)) {
        if (!v || typeof v !== "object") continue;
        files[k] = {
          etag: typeof v.etag === "string" ? v.etag : null,
          lastModified: typeof v.lastModified === "string" ? v.lastModified : null,
          lastSyncedAt: typeof v.lastSyncedAt === "string" ? v.lastSyncedAt : null,
          rowCount: typeof v.rowCount === "number" && Number.isFinite(v.rowCount) ? v.rowCount : 0,
        };
      }
    }
    const lastResult =
      parsed.lastResult === "synced" ||
      parsed.lastResult === "not_modified" ||
      parsed.lastResult === "failed" ||
      parsed.lastResult === "idle"
        ? parsed.lastResult
        : "idle";
    return {
      lastSyncedAt: typeof parsed.lastSyncedAt === "string" ? parsed.lastSyncedAt : null,
      lastResult,
      lastError: typeof parsed.lastError === "string" ? parsed.lastError : null,
      mountCount:
        typeof parsed.mountCount === "number" && Number.isFinite(parsed.mountCount)
          ? parsed.mountCount
          : 0,
      entryCount:
        typeof parsed.entryCount === "number" && Number.isFinite(parsed.entryCount)
          ? parsed.entryCount
          : 0,
      files,
    };
  } catch {
    return createDefaultXiaoyaSyncStatus();
  }
}

const XIAOYA_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS xiaoya_share_mounts (
    mount_path text PRIMARY KEY,
    share_kind text NOT NULL,
    share_id text NOT NULL,
    share_pwd text NOT NULL DEFAULT '',
    folder_id text NOT NULL DEFAULT '',
    source_file text NOT NULL,
    synced_at timestamptz NOT NULL
  );

  CREATE TABLE IF NOT EXISTS xiaoya_index_entries (
    entry_key text PRIMARY KEY,
    raw_title text NOT NULL,
    normalized_title text NOT NULL,
    douban_id text,
    media_type text,
    year integer,
    share_kind text NOT NULL,
    mount_path text NOT NULL,
    share_id text NOT NULL,
    share_pwd text NOT NULL DEFAULT '',
    folder_id text NOT NULL DEFAULT '',
    entry_path text NOT NULL,
    file_size_bytes bigint,
    updated_at timestamptz NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_xiaoya_entries_norm_title
    ON xiaoya_index_entries (normalized_title);
  CREATE INDEX IF NOT EXISTS idx_xiaoya_entries_douban_id
    ON xiaoya_index_entries (douban_id)
    WHERE douban_id IS NOT NULL;
`;

const PERMANENT_SCHEMA_SQLSTATES = new Set<string>(["28P01", "28000", "3D000"]);

function isPermanentSchemaError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && PERMANENT_SCHEMA_SQLSTATES.has(code);
}

function isPgUndefinedTableError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === "42P01";
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function createPostgresXiaoyaStore(options: {
  connectionString: string;
  settingCallbacks?: XiaoyaSettingCallbacks;
}): PostgresXiaoyaStore {
  const pool = new pg.Pool({ connectionString: options.connectionString });
  pool.on("error", () => {});
  return new PostgresXiaoyaStore(pool, {
    ownsPool: true,
    ...(options.settingCallbacks ? { settingCallbacks: options.settingCallbacks } : {}),
  });
}

export class PostgresXiaoyaStore implements XiaoyaStore {
  private readonly pool: XiaoyaQueryablePool;
  private readonly ownsPool: boolean;
  private readonly settingCallbacks: XiaoyaSettingCallbacks;
  private schemaReady: Promise<void> | undefined;

  constructor(
    pool: XiaoyaQueryablePool,
    options?: {
      ownsPool?: boolean;
      settingCallbacks?: XiaoyaSettingCallbacks;
    },
  ) {
    this.pool = pool;
    this.ownsPool = options?.ownsPool ?? false;
    this.settingCallbacks = options?.settingCallbacks ?? {};
  }

  async close(): Promise<void> {
    if (this.ownsPool && "end" in this.pool && typeof this.pool.end === "function") {
      await this.pool.end();
    }
  }

  async ensureSchema(): Promise<void> {
    if (this.schemaReady === undefined) {
      this.schemaReady = this.runSchemaInit().catch((error) => {
        if (!isPermanentSchemaError(error)) {
          this.schemaReady = undefined;
        }
        throw error;
      });
    }
    return this.schemaReady;
  }

  private async runSchemaInit(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [
        XIAOYA_SCHEMA_ADVISORY_LOCK_KEY,
      ]);
      await client.query(XIAOYA_SCHEMA_DDL);
      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // 保留原始 DDL 异常
      }
      throw error;
    } finally {
      client.release();
    }
  }

  private async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    await this.ensureSchema();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // 保留原始事务异常
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async replaceMountsForSourceFile(
    sourceFile: string,
    mounts: readonly XiaoyaShareMountRecord[],
  ): Promise<number> {
    // 同一批内按 mount_path 去重，防止 PostgreSQL ON CONFLICT DO UPDATE 报 21000
    const deduped = new Map<string, XiaoyaShareMountRecord>();
    for (const mount of mounts) {
      deduped.set(mount.mountPath, mount);
    }
    const rows = Array.from(deduped.values());

    return this.withTransaction(async (client) => {
      await client.query("DELETE FROM xiaoya_share_mounts WHERE source_file = $1", [
        sourceFile,
      ]);
      if (rows.length === 0) {
        return 0;
      }

      for (let i = 0; i < rows.length; i += XIAOYA_SYNC_BATCH_SIZE) {
        const chunk = rows.slice(i, i + XIAOYA_SYNC_BATCH_SIZE);
        await client.query(
          `INSERT INTO xiaoya_share_mounts (
             mount_path, share_kind, share_id, share_pwd, folder_id, source_file, synced_at
           )
           SELECT * FROM unnest(
             $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::timestamptz[]
           )
           ON CONFLICT (mount_path) DO UPDATE SET
             share_kind = EXCLUDED.share_kind,
             share_id = EXCLUDED.share_id,
             share_pwd = EXCLUDED.share_pwd,
             folder_id = EXCLUDED.folder_id,
             source_file = EXCLUDED.source_file,
             synced_at = EXCLUDED.synced_at`,
          [
            chunk.map((r) => r.mountPath),
            chunk.map((r) => r.shareKind),
            chunk.map((r) => r.shareId),
            chunk.map((r) => r.sharePwd),
            chunk.map((r) => r.folderId),
            chunk.map(() => sourceFile),
            chunk.map((r) => r.syncedAt),
          ],
        );
      }
      return rows.length;
    });
  }

  async listMounts(): Promise<XiaoyaShareMountRecord[]> {
    await this.ensureSchema();
    const res = await this.pool.query<{
      mount_path: string;
      share_kind: XiaoyaShareKind;
      share_id: string;
      share_pwd: string;
      folder_id: string;
      source_file: string;
      synced_at: Date | string;
    }>(
      `SELECT mount_path, share_kind, share_id, share_pwd, folder_id, source_file, synced_at
       FROM xiaoya_share_mounts
       ORDER BY length(mount_path) DESC, mount_path ASC`,
    );
    return res.rows.map((row) => ({
      mountPath: row.mount_path,
      shareKind: row.share_kind,
      shareId: row.share_id,
      sharePwd: row.share_pwd,
      folderId: row.folder_id,
      sourceFile: row.source_file,
      syncedAt:
        row.synced_at instanceof Date ? row.synced_at.toISOString() : String(row.synced_at),
    }));
  }

  async upsertIndexEntriesBatch(
    entries: readonly XiaoyaIndexEntryRecord[],
    batchSize: number = XIAOYA_SYNC_BATCH_SIZE,
  ): Promise<number> {
    if (entries.length === 0) {
      return 0;
    }
    const size = Math.max(1, Math.min(5000, Math.trunc(batchSize)));
    await this.ensureSchema();
    let total = 0;

    for (let i = 0; i < entries.length; i += size) {
      const rawChunk = entries.slice(i, i + size);
      const deduped = new Map<string, XiaoyaIndexEntryRecord>();
      for (const entry of rawChunk) {
        deduped.set(entry.entryKey, entry);
      }
      const chunk = Array.from(deduped.values());
      if (chunk.length === 0) continue;

      await this.withTransaction(async (client) => {
        await client.query(
          `INSERT INTO xiaoya_index_entries (
             entry_key, raw_title, normalized_title, douban_id, media_type, year,
             share_kind, mount_path, share_id, share_pwd, folder_id, entry_path,
             file_size_bytes, updated_at
           )
           SELECT * FROM unnest(
             $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::integer[],
             $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[],
             $13::bigint[], $14::timestamptz[]
           )
           ON CONFLICT (entry_key) DO UPDATE SET
             raw_title = EXCLUDED.raw_title,
             normalized_title = EXCLUDED.normalized_title,
             douban_id = COALESCE(EXCLUDED.douban_id, xiaoya_index_entries.douban_id),
             media_type = COALESCE(EXCLUDED.media_type, xiaoya_index_entries.media_type),
             year = COALESCE(EXCLUDED.year, xiaoya_index_entries.year),
             share_kind = EXCLUDED.share_kind,
             mount_path = EXCLUDED.mount_path,
             share_id = EXCLUDED.share_id,
             share_pwd = EXCLUDED.share_pwd,
             folder_id = EXCLUDED.folder_id,
             entry_path = EXCLUDED.entry_path,
             file_size_bytes = COALESCE(EXCLUDED.file_size_bytes, xiaoya_index_entries.file_size_bytes),
             updated_at = EXCLUDED.updated_at`,
          [
            chunk.map((r) => r.entryKey),
            chunk.map((r) => r.rawTitle),
            chunk.map((r) => r.normalizedTitle),
            chunk.map((r) => r.doubanId),
            chunk.map((r) => r.mediaType),
            chunk.map((r) => r.year),
            chunk.map((r) => r.shareKind),
            chunk.map((r) => r.mountPath),
            chunk.map((r) => r.shareId),
            chunk.map((r) => r.sharePwd),
            chunk.map((r) => r.folderId),
            chunk.map((r) => r.entryPath),
            chunk.map((r) => r.fileSizeBytes),
            chunk.map((r) => r.updatedAt),
          ],
        );
      });
      total += chunk.length;
    }

    return total;
  }

  async findEntries(query: XiaoyaSearchQuery): Promise<XiaoyaMatchedEntry[]> {
    await this.ensureSchema();
    const limit = Math.max(1, Math.min(200, query.limit ?? 50));
    const doubanIds = uniqueNonEmpty(query.doubanIds);
    const normalizedTitles = uniqueNonEmpty(query.normalizedTitles);
    const shareKinds =
      query.shareKinds && query.shareKinds.length > 0 ? [...query.shareKinds] : null;

    if (doubanIds.length === 0 && normalizedTitles.length === 0) {
      return [];
    }

    const seenKeys = new Set<string>();
    const results: XiaoyaMatchedEntry[] = [];

    const runSelect = async (
      whereSql: string,
      params: unknown[],
      matchedBy: XiaoyaMatchedEntry["matchedBy"],
      rowLimit: number,
    ): Promise<void> => {
      if (results.length >= limit || rowLimit <= 0) return;
      const kindParamIndex = params.length + 1;
      const limitParamIndex = params.length + (shareKinds ? 2 : 1);
      const kindFilter = shareKinds
        ? ` AND COALESCE(NULLIF(m.share_kind, ''), e.share_kind) = ANY($${kindParamIndex}::text[])`
        : "";
      const fullParams = shareKinds
        ? [...params, shareKinds, rowLimit]
        : [...params, rowLimit];

      const sql = `
        SELECT
          e.entry_key,
          e.raw_title,
          e.normalized_title,
          e.douban_id,
          e.media_type,
          e.year,
          COALESCE(NULLIF(m.share_kind, ''), e.share_kind) AS share_kind,
          e.mount_path,
          COALESCE(NULLIF(m.share_id, ''), e.share_id) AS share_id,
          CASE
            WHEN m.mount_path IS NOT NULL AND m.share_id <> '' THEN m.share_pwd
            ELSE e.share_pwd
          END AS share_pwd,
          CASE
            WHEN m.mount_path IS NOT NULL AND m.folder_id <> '' THEN m.folder_id
            ELSE e.folder_id
          END AS folder_id,
          e.entry_path,
          e.file_size_bytes,
          e.updated_at
        FROM xiaoya_index_entries e
        LEFT JOIN xiaoya_share_mounts m ON m.mount_path = e.mount_path
        WHERE (${whereSql})
          AND COALESCE(NULLIF(m.share_id, ''), e.share_id) <> ''
          ${kindFilter}
        ORDER BY e.file_size_bytes DESC NULLS LAST, e.updated_at DESC
        LIMIT $${limitParamIndex}
      `;

      const res = await this.pool.query<{
        entry_key: string;
        raw_title: string;
        normalized_title: string;
        douban_id: string | null;
        media_type: string | null;
        year: number | null;
        share_kind: XiaoyaShareKind;
        mount_path: string;
        share_id: string;
        share_pwd: string;
        folder_id: string;
        entry_path: string;
        file_size_bytes: string | number | null;
        updated_at: Date | string;
      }>(sql, fullParams);

      for (const row of res.rows) {
        if (seenKeys.has(row.entry_key)) continue;
        seenKeys.add(row.entry_key);
        results.push({
          entryKey: row.entry_key,
          rawTitle: row.raw_title,
          normalizedTitle: row.normalized_title,
          doubanId: row.douban_id,
          mediaType: row.media_type,
          year: row.year,
          shareKind: row.share_kind,
          mountPath: row.mount_path,
          shareId: row.share_id,
          sharePwd: row.share_pwd,
          folderId: row.folder_id,
          entryPath: row.entry_path,
          fileSizeBytes:
            row.file_size_bytes === null || row.file_size_bytes === undefined
              ? null
              : Number(row.file_size_bytes),
          updatedAt:
            row.updated_at instanceof Date
              ? row.updated_at.toISOString()
              : String(row.updated_at),
          matchedBy,
        });
        if (results.length >= limit) break;
      }
    };

    // 1. 优先精确匹配豆瓣 ID
    if (doubanIds.length > 0) {
      await runSelect("e.douban_id = ANY($1::text[])", [doubanIds], "douban_id", limit);
    }

    // 2. 精确命中归一化片名索引
    if (normalizedTitles.length > 0 && results.length < limit) {
      await runSelect(
        "e.normalized_title = ANY($1::text[])",
        [normalizedTitles],
        "exact_title",
        limit - results.length,
      );
    }

    // 3. 若命中较少，使用受限前缀/包含匹配补充（过滤过短词避免全表扫描）
    const fuzzyPatterns = normalizedTitles
      .filter((t) => t.length >= 2)
      .slice(0, 5)
      .map((t) => `%${escapeLikePattern(t)}%`);
    if (fuzzyPatterns.length > 0 && results.length < limit) {
      await runSelect(
        "EXISTS (SELECT 1 FROM unnest($1::text[]) AS p(pattern) WHERE e.normalized_title LIKE p.pattern ESCAPE '\\')",
        [fuzzyPatterns],
        "fuzzy_title",
        limit - results.length,
      );
    }

    return sortMatchedEntries(results, query);
  }

  async getCounts(): Promise<{ mountCount: number; entryCount: number }> {
    await this.ensureSchema();
    const [mountRes, entryRes] = await Promise.all([
      this.pool.query<{ cnt: string }>("SELECT count(*)::text AS cnt FROM xiaoya_share_mounts"),
      this.pool.query<{ cnt: string }>("SELECT count(*)::text AS cnt FROM xiaoya_index_entries"),
    ]);
    return {
      mountCount: Number(mountRes.rows[0]?.cnt ?? 0),
      entryCount: Number(entryRes.rows[0]?.cnt ?? 0),
    };
  }

  async readSyncStatus(): Promise<XiaoyaSyncStatus> {
    if (this.settingCallbacks.readSetting) {
      const raw = await this.settingCallbacks.readSetting(XIAOYA_SYNC_STATUS_SETTING_KEY);
      return parseXiaoyaSyncStatus(raw);
    }
    try {
      const res = await this.pool.query<{ value: string }>(
        "SELECT value FROM app_settings WHERE key = $1",
        [XIAOYA_SYNC_STATUS_SETTING_KEY],
      );
      return parseXiaoyaSyncStatus(res.rows[0]?.value);
    } catch (error) {
      if (isPgUndefinedTableError(error)) {
        return createDefaultXiaoyaSyncStatus();
      }
      throw error;
    }
  }

  async writeSyncStatus(status: XiaoyaSyncStatus): Promise<void> {
    const serialized = JSON.stringify(status);
    if (this.settingCallbacks.writeSetting) {
      await this.settingCallbacks.writeSetting(XIAOYA_SYNC_STATUS_SETTING_KEY, serialized);
      return;
    }
    await this.pool.query(
      `INSERT INTO app_settings (key, value)
       VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [XIAOYA_SYNC_STATUS_SETTING_KEY, serialized],
    );
  }
}

/**
 * 构建基于 `douban_tmdb_map` 的 TMDB -> 豆瓣 ID 容错反查器。
 * 表未初始化时（`to_regclass` 为空或遇到 PostgreSQL 42P01）优雅降级返回 `[]`，
 * 绝不缓存负结果，后续建表写入后同一实例即可立即查得。
 */
export function createPostgresDoubanIdResolver(
  pool: XiaoyaQueryablePool,
): (tmdbId: number, mediaType?: MediaType) => Promise<string[]> {
  return async (tmdbId: number, mediaType?: MediaType): Promise<string[]> => {
    if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) {
      return [];
    }
    try {
      const reg = await pool.query<{ exists: boolean }>(
        "SELECT to_regclass('douban_tmdb_map') IS NOT NULL AS exists",
      );
      if (!reg.rows[0]?.exists) {
        return [];
      }
      const mappedType =
        mediaType === "movie" ? "movie" : mediaType === "tv" || mediaType === "anime" ? "tv" : null;
      const res = await pool.query<{ douban_id: string }>(
        `SELECT douban_id
         FROM douban_tmdb_map
         WHERE tmdb_id = $1
         ORDER BY
           CASE WHEN $2::text IS NOT NULL AND media_type = $2::text THEN 0 ELSE 1 END,
           updated_at DESC
         LIMIT 10`,
        [tmdbId, mappedType],
      );
      return uniqueNonEmpty(res.rows.map((r) => r.douban_id));
    } catch (error) {
      if (isPgUndefinedTableError(error)) {
        return [];
      }
      throw error;
    }
  };
}

/**
 * 纯内存 XiaoyaStore，供不依赖 PostgreSQL 的单元测试使用。
 */
export class InMemoryXiaoyaStore implements XiaoyaStore {
  readonly mounts = new Map<string, XiaoyaShareMountRecord>();
  readonly entries = new Map<string, XiaoyaIndexEntryRecord>();
  private syncStatus: XiaoyaSyncStatus = createDefaultXiaoyaSyncStatus();
  private readonly settingCallbacks: XiaoyaSettingCallbacks;

  constructor(settingCallbacks: XiaoyaSettingCallbacks = {}) {
    this.settingCallbacks = settingCallbacks;
  }

  async ensureSchema(): Promise<void> {
    // 内存实现无需建表
  }

  async replaceMountsForSourceFile(
    sourceFile: string,
    mounts: readonly XiaoyaShareMountRecord[],
  ): Promise<number> {
    for (const [mountPath, existing] of this.mounts.entries()) {
      if (existing.sourceFile === sourceFile) {
        this.mounts.delete(mountPath);
      }
    }
    let count = 0;
    for (const mount of mounts) {
      this.mounts.set(mount.mountPath, { ...mount, sourceFile });
      count += 1;
    }
    return count;
  }

  async listMounts(): Promise<XiaoyaShareMountRecord[]> {
    return Array.from(this.mounts.values()).sort(
      (a, b) => b.mountPath.length - a.mountPath.length || a.mountPath.localeCompare(b.mountPath),
    );
  }

  async upsertIndexEntriesBatch(
    entries: readonly XiaoyaIndexEntryRecord[],
    _batchSize?: number,
  ): Promise<number> {
    for (const entry of entries) {
      const prev = this.entries.get(entry.entryKey);
      this.entries.set(entry.entryKey, {
        ...entry,
        doubanId: entry.doubanId ?? prev?.doubanId ?? null,
        mediaType: entry.mediaType ?? prev?.mediaType ?? null,
        year: entry.year ?? prev?.year ?? null,
        fileSizeBytes: entry.fileSizeBytes ?? prev?.fileSizeBytes ?? null,
      });
    }
    return entries.length;
  }

  async findEntries(query: XiaoyaSearchQuery): Promise<XiaoyaMatchedEntry[]> {
    const limit = Math.max(1, Math.min(200, query.limit ?? 50));
    const doubanSet = new Set(uniqueNonEmpty(query.doubanIds));
    const titleList = uniqueNonEmpty(query.normalizedTitles);
    const titleSet = new Set(titleList);
    const shareKindSet =
      query.shareKinds && query.shareKinds.length > 0 ? new Set(query.shareKinds) : null;

    const results: XiaoyaMatchedEntry[] = [];
    for (const entry of this.entries.values()) {
      const mount = entry.mountPath ? this.mounts.get(entry.mountPath) : undefined;
      const shareKind = mount?.shareKind ?? entry.shareKind;
      const shareId = mount?.shareId || entry.shareId;
      const sharePwd = mount && mount.shareId ? mount.sharePwd : entry.sharePwd;
      const folderId = mount && mount.folderId ? mount.folderId : entry.folderId;
      if (!shareId) continue;
      if (shareKindSet && !shareKindSet.has(shareKind)) continue;

      let matchedBy: XiaoyaMatchedEntry["matchedBy"] | null = null;
      if (entry.doubanId && doubanSet.has(entry.doubanId)) {
        matchedBy = "douban_id";
      } else if (titleSet.has(entry.normalizedTitle)) {
        matchedBy = "exact_title";
      } else if (
        titleList.some((t) => t.length >= 2 && entry.normalizedTitle.includes(t))
      ) {
        matchedBy = "fuzzy_title";
      }
      if (!matchedBy) continue;

      results.push({
        ...entry,
        shareKind,
        shareId,
        sharePwd,
        folderId,
        matchedBy,
      });
    }

    return sortMatchedEntries(results, query).slice(0, limit);
  }

  async getCounts(): Promise<{ mountCount: number; entryCount: number }> {
    return {
      mountCount: this.mounts.size,
      entryCount: this.entries.size,
    };
  }

  async readSyncStatus(): Promise<XiaoyaSyncStatus> {
    if (this.settingCallbacks.readSetting) {
      return parseXiaoyaSyncStatus(
        await this.settingCallbacks.readSetting(XIAOYA_SYNC_STATUS_SETTING_KEY),
      );
    }
    return structuredClone(this.syncStatus);
  }

  async writeSyncStatus(status: XiaoyaSyncStatus): Promise<void> {
    if (this.settingCallbacks.writeSetting) {
      await this.settingCallbacks.writeSetting(
        XIAOYA_SYNC_STATUS_SETTING_KEY,
        JSON.stringify(status),
      );
      return;
    }
    this.syncStatus = structuredClone(status);
  }
}

function uniqueNonEmpty(items: readonly string[] | undefined): string[] {
  if (!items || items.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function sortMatchedEntries(
  entries: XiaoyaMatchedEntry[],
  query: XiaoyaSearchQuery,
): XiaoyaMatchedEntry[] {
  const rank = (m: XiaoyaMatchedEntry["matchedBy"]): number =>
    m === "douban_id" ? 0 : m === "exact_title" ? 1 : 2;
  const targetYear = query.year;
  const targetMedia = query.mediaType;

  return [...entries].sort((a, b) => {
    const matchDiff = rank(a.matchedBy) - rank(b.matchedBy);
    if (matchDiff !== 0) return matchDiff;

    if (targetYear !== undefined) {
      const aYearHit = a.year === targetYear ? 0 : 1;
      const bYearHit = b.year === targetYear ? 0 : 1;
      if (aYearHit !== bYearHit) return aYearHit - bYearHit;
    }

    if (targetMedia !== undefined) {
      const aMediaHit = a.mediaType === targetMedia ? 0 : 1;
      const bMediaHit = b.mediaType === targetMedia ? 0 : 1;
      if (aMediaHit !== bMediaHit) return aMediaHit - bMediaHit;
    }

    const sizeDiff = (b.fileSizeBytes ?? 0) - (a.fileSizeBytes ?? 0);
    if (sizeDiff !== 0) return sizeDiff;

    return b.updatedAt.localeCompare(a.updatedAt);
  });
}
