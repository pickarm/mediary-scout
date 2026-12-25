/**
 * Emby / Jellyfin 库存审计状态与签名去重 PostgreSQL 存储。
 *
 * 严格约束：
 * - 所有自建 pg.Pool 必须挂载 pool.on("error", ...)；
 * - 并发建表受事务级 advisory lock（4_011_989_158）保护；
 * - 按 account_id 严格隔离。
 */

import pg, { type Pool, type PoolClient } from "pg";
import {
  createEmptyMediaServerAuditSnapshot,
  type MediaServerAuditItemKind,
  type MediaServerAuditItemStatus,
  type MediaServerAuditKind,
  type MediaServerAuditRunSnapshot,
} from "./types.js";

/** 媒体服务器审计状态表建表专用事务级咨询锁常量（接续 4_011_989_157）。 */
export const MEDIA_SERVER_AUDIT_SCHEMA_ADVISORY_LOCK_KEY = 4_011_989_158;

const PERMANENT_SCHEMA_SQLSTATES = new Set<string>(["28P01", "28000", "3D000"]);
const SUMMARY_SERVER_KIND = "summary";
const SUMMARY_ITEM_KEY = "__run_summary__";

const MEDIA_SERVER_AUDIT_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS media_server_audit_state (
    account_id text NOT NULL,
    server_kind text NOT NULL,
    item_key text NOT NULL,
    audit_kind text NOT NULL,
    media_type text,
    tmdb_id integer,
    season_number integer,
    signature text NOT NULL,
    status text NOT NULL DEFAULT 'pending',
    last_enqueued_at text,
    last_workflow_run_id text,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at text NOT NULL,
    PRIMARY KEY (account_id, server_kind, item_key)
  );

  CREATE INDEX IF NOT EXISTS idx_media_server_audit_state_lookup
    ON media_server_audit_state (account_id, audit_kind, updated_at);
`;

export interface MediaServerAuditStateRecord {
  accountId: string;
  serverKind: MediaServerAuditKind;
  itemKey: string;
  auditKind: MediaServerAuditItemKind;
  mediaType: "movie" | "tv" | null;
  tmdbId: number | null;
  seasonNumber: number | null;
  signature: string;
  status: MediaServerAuditItemStatus;
  lastEnqueuedAt: string | null;
  lastWorkflowRunId: string | null;
  payload: Record<string, unknown>;
  updatedAt: string;
}

export interface UpsertMediaServerAuditStateInput {
  accountId: string;
  serverKind: MediaServerAuditKind;
  itemKey: string;
  auditKind: MediaServerAuditItemKind;
  mediaType: "movie" | "tv" | null;
  tmdbId: number | null;
  seasonNumber: number | null;
  signature: string;
  status: MediaServerAuditItemStatus;
  lastEnqueuedAt?: string | null;
  lastWorkflowRunId?: string | null;
  payload?: Record<string, unknown>;
  updatedAt?: string;
}

export interface MediaServerAuditStore {
  ensureSchema(): Promise<void>;
  close(): Promise<void>;
  getRunSnapshot(accountId: string): Promise<MediaServerAuditRunSnapshot>;
  saveRunSnapshot(accountId: string, snapshot: MediaServerAuditRunSnapshot): Promise<void>;
  listSignatureStates(accountId: string): Promise<MediaServerAuditStateRecord[]>;
  upsertSignatureState(input: UpsertMediaServerAuditStateInput): Promise<void>;
  clearSignatureStates(accountId: string): Promise<number>;
}

interface StateRow {
  account_id: string;
  server_kind: string;
  item_key: string;
  audit_kind: string;
  media_type: string | null;
  tmdb_id: number | string | null;
  season_number: number | string | null;
  signature: string;
  status: string;
  last_enqueued_at: string | null;
  last_workflow_run_id: string | null;
  payload: unknown;
  updated_at: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function toOptionalInt(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

function mapStateRow(row: StateRow): MediaServerAuditStateRecord {
  const status: MediaServerAuditItemStatus =
    row.status === "enqueued" || row.status === "skipped" || row.status === "failed"
      ? row.status
      : "pending";
  const mediaType =
    row.media_type === "movie" || row.media_type === "tv" ? row.media_type : null;
  const auditKind: MediaServerAuditItemKind =
    row.audit_kind === "upgrade" ? "upgrade" : "missing";
  const serverKind: MediaServerAuditKind =
    row.server_kind === "jellyfin" ? "jellyfin" : "emby";

  return {
    accountId: row.account_id,
    serverKind,
    itemKey: row.item_key,
    auditKind,
    mediaType,
    tmdbId: toOptionalInt(row.tmdb_id),
    seasonNumber: toOptionalInt(row.season_number),
    signature: row.signature,
    status,
    lastEnqueuedAt: row.last_enqueued_at ?? null,
    lastWorkflowRunId: row.last_workflow_run_id ?? null,
    payload: asRecord(row.payload),
    updatedAt: row.updated_at,
  };
}

export class PostgresMediaServerAuditStore implements MediaServerAuditStore {
  private readonly pool: Pool;
  private readonly ownsPool: boolean;
  private schemaReadyPromise: Promise<void> | null = null;

  constructor(poolOrUrl: Pool | string) {
    if (typeof poolOrUrl === "string") {
      this.pool = new pg.Pool({ connectionString: poolOrUrl });
      this.pool.on("error", () => {});
      this.ownsPool = true;
    } else {
      this.pool = poolOrUrl;
      this.ownsPool = false;
    }
  }

  async ensureSchema(): Promise<void> {
    if (!this.schemaReadyPromise) {
      this.schemaReadyPromise = this.runEnsureSchema().catch((error) => {
        const sqlState =
          error && typeof error === "object" && "code" in error
            ? String((error as { code?: unknown }).code ?? "")
            : "";
        if (!PERMANENT_SCHEMA_SQLSTATES.has(sqlState)) {
          this.schemaReadyPromise = null;
        }
        throw error;
      });
    }
    return this.schemaReadyPromise;
  }

  private async runEnsureSchema(): Promise<void> {
    let client: PoolClient | null = null;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [
        MEDIA_SERVER_AUDIT_SCHEMA_ADVISORY_LOCK_KEY,
      ]);
      await client.query(MEDIA_SERVER_AUDIT_SCHEMA_DDL);
      await client.query("COMMIT");
    } catch (error) {
      if (client) {
        await client.query("ROLLBACK").catch(() => {});
      }
      throw error;
    } finally {
      client?.release();
    }
  }

  async close(): Promise<void> {
    if (this.ownsPool) {
      await this.pool.end();
    }
  }

  async getRunSnapshot(accountId: string): Promise<MediaServerAuditRunSnapshot> {
    await this.ensureSchema();
    const result = await this.pool.query<StateRow>(
      `SELECT account_id, server_kind, item_key, audit_kind, media_type, tmdb_id, season_number,
              signature, status, last_enqueued_at, last_workflow_run_id, payload, updated_at
       FROM media_server_audit_state
       WHERE account_id = $1 AND server_kind = $2 AND item_key = $3`,
      [accountId, SUMMARY_SERVER_KIND, SUMMARY_ITEM_KEY],
    );
    const row = result.rows[0];
    if (!row) {
      return createEmptyMediaServerAuditSnapshot();
    }
    const payload = asRecord(row.payload);
    return {
      ...createEmptyMediaServerAuditSnapshot(),
      ...(payload as Partial<MediaServerAuditRunSnapshot>),
    };
  }

  async saveRunSnapshot(
    accountId: string,
    snapshot: MediaServerAuditRunSnapshot,
  ): Promise<void> {
    await this.ensureSchema();
    const updatedAt = snapshot.finishedAt ?? snapshot.startedAt ?? new Date().toISOString();
    await this.pool.query(
      `INSERT INTO media_server_audit_state (
         account_id, server_kind, item_key, audit_kind, media_type, tmdb_id, season_number,
         signature, status, last_enqueued_at, last_workflow_run_id, payload, updated_at
       ) VALUES ($1, $2, $3, 'summary', NULL, NULL, NULL, $4, $5, NULL, NULL, $6::jsonb, $7)
       ON CONFLICT (account_id, server_kind, item_key) DO UPDATE SET
         signature = EXCLUDED.signature,
         status = EXCLUDED.status,
         payload = EXCLUDED.payload,
         updated_at = EXCLUDED.updated_at`,
      [
        accountId,
        SUMMARY_SERVER_KIND,
        SUMMARY_ITEM_KEY,
        snapshot.status,
        snapshot.status,
        JSON.stringify(snapshot),
        updatedAt,
      ],
    );
  }

  async listSignatureStates(accountId: string): Promise<MediaServerAuditStateRecord[]> {
    await this.ensureSchema();
    const result = await this.pool.query<StateRow>(
      `SELECT account_id, server_kind, item_key, audit_kind, media_type, tmdb_id, season_number,
              signature, status, last_enqueued_at, last_workflow_run_id, payload, updated_at
       FROM media_server_audit_state
       WHERE account_id = $1 AND audit_kind <> 'summary'
       ORDER BY updated_at DESC`,
      [accountId],
    );
    return result.rows.map(mapStateRow);
  }

  async upsertSignatureState(input: UpsertMediaServerAuditStateInput): Promise<void> {
    await this.ensureSchema();
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    await this.pool.query(
      `INSERT INTO media_server_audit_state (
         account_id, server_kind, item_key, audit_kind, media_type, tmdb_id, season_number,
         signature, status, last_enqueued_at, last_workflow_run_id, payload, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13)
       ON CONFLICT (account_id, server_kind, item_key) DO UPDATE SET
         audit_kind = EXCLUDED.audit_kind,
         media_type = EXCLUDED.media_type,
         tmdb_id = EXCLUDED.tmdb_id,
         season_number = EXCLUDED.season_number,
         signature = EXCLUDED.signature,
         status = EXCLUDED.status,
         last_enqueued_at = COALESCE(EXCLUDED.last_enqueued_at, media_server_audit_state.last_enqueued_at),
         last_workflow_run_id = COALESCE(EXCLUDED.last_workflow_run_id, media_server_audit_state.last_workflow_run_id),
         payload = EXCLUDED.payload,
         updated_at = EXCLUDED.updated_at`,
      [
        input.accountId,
        input.serverKind,
        input.itemKey,
        input.auditKind,
        input.mediaType,
        input.tmdbId,
        input.seasonNumber,
        input.signature,
        input.status,
        input.lastEnqueuedAt ?? null,
        input.lastWorkflowRunId ?? null,
        JSON.stringify(input.payload ?? {}),
        updatedAt,
      ],
    );
  }

  async clearSignatureStates(accountId: string): Promise<number> {
    await this.ensureSchema();
    const result = await this.pool.query(
      `DELETE FROM media_server_audit_state
       WHERE account_id = $1 AND audit_kind <> 'summary'`,
      [accountId],
    );
    return result.rowCount ?? 0;
  }
}
