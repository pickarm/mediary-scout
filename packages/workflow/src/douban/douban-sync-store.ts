/**
 * 豆瓣同步 PostgreSQL 持久化与全维度账号级查重存储。
 *
 * - 使用 `DOUBAN_SYNC_SCHEMA_ADVISORY_LOCK_KEY = 4_011_989_152`（不与已有 `4_011_989_141..151` 冲突）
 * - 使用 `pg_try_advisory_lock(hashtextextended($1, 0))` 防止同账号并发同步重入
 * - 查重联合检查 6 张表：`tracked_seasons`、`episode_states`、`episode_copies`、
 *   `library_file_bindings`、`workflow_runs`、`douban_wish_sync_items`，严格按 `account_id` 隔离。
 */
import pg, { type Pool, type PoolClient } from "pg";
import { initializeWorkflowPostgresSchema } from "../postgres.js";

export const DOUBAN_SYNC_SCHEMA_ADVISORY_LOCK_KEY = 4_011_989_152;

export type DoubanWishSyncStatus =
  | "queued"
  | "reserved"
  | "already_in_library"
  | "unmatched"
  | "failed"
  | "skipped";

export interface DoubanTmdbMapRecord {
  doubanId: string;
  imdbId: string | null;
  mediaType: "movie" | "tv";
  tmdbId: number;
  seasonNumber: number | null;
  title: string;
  year: number | null;
  confidence: string;
  updatedAt: string;
}

export interface DoubanWishSyncItemRecord {
  accountId: string;
  doubanId: string;
  title: string;
  year: number | null;
  mediaType: "movie" | "tv" | null;
  tmdbId: number | null;
  seasonNumber: number | null;
  status: DoubanWishSyncStatus;
  workflowRunId: string | null;
  note: string | null;
  wishedAt: string | null;
  syncedAt: string;
}

export interface LibraryPresenceCheckInput {
  accountId: string;
  mediaType: "movie" | "tv";
  tmdbId: number;
  seasonNumber?: number | null;
  doubanId?: string;
}

export type LibraryPresenceMatchedSource =
  | "tracked_seasons"
  | "episode_states"
  | "episode_copies"
  | "library_file_bindings"
  | "workflow_runs"
  | "douban_wish_sync_items";

export interface LibraryPresenceResult {
  exists: boolean;
  matchedBy: LibraryPresenceMatchedSource[];
}

export interface DoubanSyncStore {
  ensureSchema(): Promise<void>;
  tryAcquireAccountSyncLock(accountId: string): Promise<boolean>;
  releaseAccountSyncLock(accountId: string): Promise<void>;
  getTmdbMap(doubanId: string): Promise<DoubanTmdbMapRecord | null>;
  upsertTmdbMap(entry: DoubanTmdbMapRecord): Promise<void>;
  getSyncItem(accountId: string, doubanId: string): Promise<DoubanWishSyncItemRecord | null>;
  upsertSyncItem(item: DoubanWishSyncItemRecord): Promise<void>;
  listSyncItems(
    accountId: string,
    opts?: { status?: DoubanWishSyncStatus; limit?: number },
  ): Promise<DoubanWishSyncItemRecord[]>;
  resetSyncItem(accountId: string, doubanId: string): Promise<boolean>;
  hasRecentSyncedDoubanIds(
    accountId: string,
    doubanIds: readonly string[],
  ): Promise<Set<string>>;
  checkLibraryPresence(input: LibraryPresenceCheckInput): Promise<LibraryPresenceResult>;
}

const DOUBAN_FALLBACK_SCHEMA = `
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
  CREATE TABLE IF NOT EXISTS douban_wish_sync_items (
    account_id text NOT NULL,
    douban_id text NOT NULL,
    title text NOT NULL,
    year integer,
    media_type text,
    tmdb_id integer,
    season_number integer,
    status text NOT NULL,
    workflow_run_id text,
    note text,
    wished_at text,
    synced_at text NOT NULL,
    PRIMARY KEY (account_id, douban_id)
  );
  CREATE INDEX IF NOT EXISTS idx_douban_wish_sync_items_account_synced
    ON douban_wish_sync_items (account_id, synced_at DESC);
`;

export type QueryablePool = Pick<Pool, "query" | "connect">;

export function createPostgresDoubanSyncStore(options: {
  connectionString: string;
}): PostgresDoubanSyncStore {
  const pool = new pg.Pool({ connectionString: options.connectionString });
  pool.on("error", () => {});
  return new PostgresDoubanSyncStore(pool);
}

export class PostgresDoubanSyncStore implements DoubanSyncStore {
  private readonly pool: QueryablePool;
  private schemaReady: Promise<void> | undefined;
  private readonly heldLocks = new Map<string, PoolClient>();

  constructor(pool: QueryablePool) {
    this.pool = pool;
  }

  async ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.runSchemaInit().catch((error) => {
        this.schemaReady = undefined;
        throw error;
      });
    }
    return this.schemaReady;
  }

  private async runSchemaInit(): Promise<void> {
    if ("connect" in this.pool && typeof this.pool.connect === "function") {
      await initializeWorkflowPostgresSchema(this.pool as Pool);
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock($1)", [
          DOUBAN_SYNC_SCHEMA_ADVISORY_LOCK_KEY,
        ]);
        await client.query(DOUBAN_FALLBACK_SCHEMA);
        await client.query("COMMIT");
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // 保留原始 DDL 错误
        }
        throw error;
      } finally {
        client.release();
      }
      return;
    }
    await this.pool.query(DOUBAN_FALLBACK_SCHEMA);
  }

  async tryAcquireAccountSyncLock(accountId: string): Promise<boolean> {
    await this.ensureSchema();
    if (this.heldLocks.has(accountId)) {
      return false;
    }
    const lockKey = `douban_wish_sync:${accountId}`;
    const client = await this.pool.connect();
    try {
      const res = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
        [lockKey],
      );
      const locked = Boolean(res.rows[0]?.locked);
      if (!locked) {
        client.release();
        return false;
      }
      this.heldLocks.set(accountId, client);
      return true;
    } catch (error) {
      client.release();
      throw error;
    }
  }

  async releaseAccountSyncLock(accountId: string): Promise<void> {
    const client = this.heldLocks.get(accountId);
    if (!client) {
      return;
    }
    this.heldLocks.delete(accountId);
    const lockKey = `douban_wish_sync:${accountId}`;
    try {
      await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]);
    } finally {
      client.release();
    }
  }

  async getTmdbMap(doubanId: string): Promise<DoubanTmdbMapRecord | null> {
    await this.ensureSchema();
    const res = await this.pool.query<DoubanTmdbMapRow>(
      `SELECT douban_id, imdb_id, media_type, tmdb_id, season_number, title, year, confidence, updated_at
       FROM douban_tmdb_map
       WHERE douban_id = $1`,
      [doubanId],
    );
    const row = res.rows[0];
    return row ? mapTmdbMapRow(row) : null;
  }

  async upsertTmdbMap(entry: DoubanTmdbMapRecord): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      `INSERT INTO douban_tmdb_map (
         douban_id, imdb_id, media_type, tmdb_id, season_number, title, year, confidence, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (douban_id) DO UPDATE SET
         imdb_id = EXCLUDED.imdb_id,
         media_type = EXCLUDED.media_type,
         tmdb_id = EXCLUDED.tmdb_id,
         season_number = EXCLUDED.season_number,
         title = EXCLUDED.title,
         year = EXCLUDED.year,
         confidence = EXCLUDED.confidence,
         updated_at = EXCLUDED.updated_at`,
      [
        entry.doubanId,
        entry.imdbId,
        entry.mediaType,
        entry.tmdbId,
        entry.seasonNumber,
        entry.title,
        entry.year,
        entry.confidence,
        entry.updatedAt,
      ],
    );
  }

  async getSyncItem(
    accountId: string,
    doubanId: string,
  ): Promise<DoubanWishSyncItemRecord | null> {
    await this.ensureSchema();
    const res = await this.pool.query<DoubanWishSyncItemRow>(
      `SELECT account_id, douban_id, title, year, media_type, tmdb_id, season_number,
              status, workflow_run_id, note, wished_at, synced_at
       FROM douban_wish_sync_items
       WHERE account_id = $1 AND douban_id = $2`,
      [accountId, doubanId],
    );
    const row = res.rows[0];
    return row ? mapSyncItemRow(row) : null;
  }

  async upsertSyncItem(item: DoubanWishSyncItemRecord): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      `INSERT INTO douban_wish_sync_items (
         account_id, douban_id, title, year, media_type, tmdb_id, season_number,
         status, workflow_run_id, note, wished_at, synced_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (account_id, douban_id) DO UPDATE SET
         title = EXCLUDED.title,
         year = EXCLUDED.year,
         media_type = EXCLUDED.media_type,
         tmdb_id = EXCLUDED.tmdb_id,
         season_number = EXCLUDED.season_number,
         status = EXCLUDED.status,
         workflow_run_id = EXCLUDED.workflow_run_id,
         note = EXCLUDED.note,
         wished_at = COALESCE(EXCLUDED.wished_at, douban_wish_sync_items.wished_at),
         synced_at = EXCLUDED.synced_at`,
      [
        item.accountId,
        item.doubanId,
        item.title,
        item.year,
        item.mediaType,
        item.tmdbId,
        item.seasonNumber,
        item.status,
        item.workflowRunId,
        item.note,
        item.wishedAt,
        item.syncedAt,
      ],
    );
  }

  async listSyncItems(
    accountId: string,
    opts: { status?: DoubanWishSyncStatus; limit?: number } = {},
  ): Promise<DoubanWishSyncItemRecord[]> {
    await this.ensureSchema();
    const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
    if (opts.status) {
      const res = await this.pool.query<DoubanWishSyncItemRow>(
        `SELECT account_id, douban_id, title, year, media_type, tmdb_id, season_number,
                status, workflow_run_id, note, wished_at, synced_at
         FROM douban_wish_sync_items
         WHERE account_id = $1 AND status = $2
         ORDER BY synced_at DESC, douban_id DESC
         LIMIT $3`,
        [accountId, opts.status, limit],
      );
      return res.rows.map(mapSyncItemRow);
    }

    const res = await this.pool.query<DoubanWishSyncItemRow>(
      `SELECT account_id, douban_id, title, year, media_type, tmdb_id, season_number,
              status, workflow_run_id, note, wished_at, synced_at
       FROM douban_wish_sync_items
       WHERE account_id = $1
       ORDER BY synced_at DESC, douban_id DESC
       LIMIT $2`,
      [accountId, limit],
    );
    return res.rows.map(mapSyncItemRow);
  }

  async resetSyncItem(accountId: string, doubanId: string): Promise<boolean> {
    await this.ensureSchema();
    const res = await this.pool.query(
      `DELETE FROM douban_wish_sync_items
       WHERE account_id = $1 AND douban_id = $2`,
      [accountId, doubanId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async hasRecentSyncedDoubanIds(
    accountId: string,
    doubanIds: readonly string[],
  ): Promise<Set<string>> {
    await this.ensureSchema();
    if (doubanIds.length === 0) {
      return new Set<string>();
    }
    const res = await this.pool.query<{ douban_id: string }>(
      `SELECT douban_id
       FROM douban_wish_sync_items
       WHERE account_id = $1 AND douban_id = ANY($2::text[])`,
      [accountId, [...doubanIds]],
    );
    return new Set(res.rows.map((row) => row.douban_id));
  }

  /**
   * 账号维度全网盘 6 表联合查重：
   * - `tracked_seasons`
   * - `episode_states`（关联 `tracked_seasons` 过滤 `account_id`）
   * - `episode_copies`（关联 `tracked_seasons` 或 `connected_storages` 过滤 `account_id`）
   * - `workflow_runs`（排除 `staging_recovery`，仅保留 `queued`/`running`/`reserved`/`succeeded`）
   * - `douban_wish_sync_items`（`queued`/`reserved`/`already_in_library`）
   * - `library_file_bindings`（先校验 `to_regclass('public.library_file_bindings') IS NOT NULL`）
   */
  async checkLibraryPresence(
    input: LibraryPresenceCheckInput,
  ): Promise<LibraryPresenceResult> {
    await this.ensureSchema();
    const seasonNumber = input.mediaType === "movie" ? null : (input.seasonNumber ?? 1);
    const targetSeasonId =
      input.mediaType === "movie"
        ? `tmdb_movie_${input.tmdbId}_movie`
        : `tmdb_tv_${input.tmdbId}_s${seasonNumber ?? 1}`;
    const bindingMediaTypes = input.mediaType === "movie" ? ["movie"] : ["tv", "anime"];
    const doubanItemMediaTypes = [input.mediaType];

    const coreRes = await this.pool.query<CorePresenceRow>(
      `SELECT
        EXISTS (
          SELECT 1 FROM tracked_seasons ts
          WHERE ts.account_id = $1
            AND ts.id = $2
        ) AS in_tracked_seasons,
        EXISTS (
          SELECT 1 FROM episode_states es
          JOIN tracked_seasons ts
            ON ts.id = es.tracked_season_id
           AND ts.connected_storage_id = es.connected_storage_id
          WHERE ts.account_id = $1
            AND es.tracked_season_id = $2
            AND COALESCE((es.payload->>'obtained')::boolean, false) = true
        ) AS in_episode_states,
        EXISTS (
          SELECT 1 FROM episode_copies ec
          WHERE ec.tracked_season_id = $2
            AND (
              EXISTS (
                SELECT 1 FROM tracked_seasons ts
                WHERE ts.id = ec.tracked_season_id
                  AND ts.account_id = $1
              )
              OR EXISTS (
                SELECT 1 FROM connected_storages cs
                WHERE cs.id = ec.storage_id
                  AND cs.account_id = $1
              )
            )
        ) AS in_episode_copies,
        EXISTS (
          SELECT 1 FROM workflow_runs wr
          WHERE wr.account_id = $1
            AND wr.tracked_season_id = $2
            AND COALESCE(wr.payload->>'kind', '') <> 'staging_recovery'
            AND (wr.payload->>'status') IN ('queued', 'running', 'reserved', 'succeeded')
        ) AS in_workflow_runs,
        EXISTS (
          SELECT 1 FROM douban_wish_sync_items dw
          WHERE dw.account_id = $1
            AND dw.status IN ('queued', 'reserved', 'already_in_library')
            AND (
              ($3::text IS NOT NULL AND dw.douban_id = $3)
              OR (
                dw.tmdb_id = $4
                AND dw.media_type = ANY($5::text[])
                AND ($6::integer IS NULL OR dw.season_number = $6 OR dw.season_number IS NULL)
              )
            )
        ) AS in_douban_items`,
      [
        input.accountId,
        targetSeasonId,
        input.doubanId ?? null,
        input.tmdbId,
        doubanItemMediaTypes,
        seasonNumber,
      ],
    );

    const core = coreRes.rows[0];
    const matchedBy: LibraryPresenceMatchedSource[] = [];
    if (core?.in_tracked_seasons) matchedBy.push("tracked_seasons");
    if (core?.in_episode_states) matchedBy.push("episode_states");
    if (core?.in_episode_copies) matchedBy.push("episode_copies");
    if (core?.in_workflow_runs) matchedBy.push("workflow_runs");
    if (core?.in_douban_items) matchedBy.push("douban_wish_sync_items");

    const regRes = await this.pool.query<{ present: boolean }>(
      "SELECT to_regclass('public.library_file_bindings') IS NOT NULL AS present",
    );
    if (regRes.rows[0]?.present) {
      const bindingRes = await this.pool.query<{ matched: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM library_file_bindings lfb
           WHERE lfb.account_id = $1
             AND lfb.tmdb_id = $2
             AND lfb.media_type = ANY($3::text[])
             AND lfb.tracked_season_id = $4
         ) AS matched`,
        [input.accountId, input.tmdbId, bindingMediaTypes, targetSeasonId],
      );
      if (bindingRes.rows[0]?.matched) {
        matchedBy.push("library_file_bindings");
      }
    }

    return {
      exists: matchedBy.length > 0,
      matchedBy,
    };
  }
}

interface DoubanTmdbMapRow {
  douban_id: string;
  imdb_id: string | null;
  media_type: "movie" | "tv";
  tmdb_id: number;
  season_number: number | null;
  title: string;
  year: number | null;
  confidence: string;
  updated_at: string;
}

interface DoubanWishSyncItemRow {
  account_id: string;
  douban_id: string;
  title: string;
  year: number | null;
  media_type: "movie" | "tv" | null;
  tmdb_id: number | null;
  season_number: number | null;
  status: DoubanWishSyncStatus;
  workflow_run_id: string | null;
  note: string | null;
  wished_at: string | null;
  synced_at: string;
}

interface CorePresenceRow {
  in_tracked_seasons: boolean;
  in_episode_states: boolean;
  in_episode_copies: boolean;
  in_workflow_runs: boolean;
  in_douban_items: boolean;
}

function mapTmdbMapRow(row: DoubanTmdbMapRow): DoubanTmdbMapRecord {
  return {
    doubanId: row.douban_id,
    imdbId: row.imdb_id,
    mediaType: row.media_type,
    tmdbId: Number(row.tmdb_id),
    seasonNumber: row.season_number === null ? null : Number(row.season_number),
    title: row.title,
    year: row.year === null ? null : Number(row.year),
    confidence: row.confidence,
    updatedAt: row.updated_at,
  };
}

function mapSyncItemRow(row: DoubanWishSyncItemRow): DoubanWishSyncItemRecord {
  return {
    accountId: row.account_id,
    doubanId: row.douban_id,
    title: row.title,
    year: row.year === null ? null : Number(row.year),
    mediaType: row.media_type,
    tmdbId: row.tmdb_id === null ? null : Number(row.tmdb_id),
    seasonNumber: row.season_number === null ? null : Number(row.season_number),
    status: row.status,
    workflowRunId: row.workflow_run_id,
    note: row.note,
    wishedAt: row.wished_at,
    syncedAt: row.synced_at,
  };
}
