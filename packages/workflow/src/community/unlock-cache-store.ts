import pg, { type Pool, type PoolClient } from "pg";
import {
  normalizeCommunityUnlockBudget,
  type CommunitySourceId,
  type CommunityUnlockBudgetConfig,
} from "./types.js";

export const COMMUNITY_UNLOCK_SCHEMA_ADVISORY_LOCK_KEY = 4_011_989_155;
export const COMMUNITY_UNLOCK_PENDING_LEASE_MS = 60_000;
export const DEFAULT_COMMUNITY_UNLOCK_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type CommunityUnlockStatus = "pending" | "unlocked" | "failed";

export type CommunityUnlockBlockCode =
  | "COMMUNITY_UNLOCK_IN_PROGRESS"
  | "COMMUNITY_UNLOCK_DISABLED"
  | "COMMUNITY_UNLOCK_ITEM_CAP_EXCEEDED"
  | "COMMUNITY_UNLOCK_TITLE_CAP_EXCEEDED";

export interface CommunityUnlockCacheRecord {
  accountId: string;
  source: CommunitySourceId;
  slug: string;
  tmdbId: number | null;
  mediaType: string | null;
  titleKey: string;
  unlockCost: number;
  status: CommunityUnlockStatus;
  unlockedUrl: string | null;
  driveBrand: string | null;
  providerPayload: Record<string, unknown>;
  errorMessage: string | null;
  unlockedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BeginOrReuseUnlockInput {
  accountId: string;
  source: CommunitySourceId;
  slug: string;
  tmdbId?: number | null;
  mediaType?: string | null;
  titleKey: string;
  unlockCost: number;
  budget: CommunityUnlockBudgetConfig;
  now?: string;
  leaseMs?: number;
  providerPayload?: Record<string, unknown>;
}

export type BeginOrReuseUnlockResult =
  | {
      kind: "cached";
      url: string;
      costCharged: 0;
      record: CommunityUnlockCacheRecord;
    }
  | {
      kind: "in_progress";
      record: CommunityUnlockCacheRecord;
    }
  | {
      kind: "blocked";
      code: Exclude<CommunityUnlockBlockCode, "COMMUNITY_UNLOCK_IN_PROGRESS">;
      reason: string;
      spentForTitle?: number;
    }
  | {
      kind: "proceed";
      record: CommunityUnlockCacheRecord;
    };

export interface MarkUnlockSucceededInput {
  accountId: string;
  source: CommunitySourceId;
  slug: string;
  unlockedUrl: string;
  driveBrand?: string | null;
  actualCost?: number;
  providerPayload?: Record<string, unknown>;
  ttlMs?: number | null;
  expiresAt?: string | null;
  expectedUpdatedAt?: string;
  now?: string;
}

export interface MarkUnlockFailedInput {
  accountId: string;
  source: CommunitySourceId;
  slug: string;
  reason: string;
  /** 默认 true：远端明确未扣分时置 unlock_cost = 0 释放作品累计额度；已扣分时传 false */
  resetCost?: boolean;
  expectedUpdatedAt?: string;
  now?: string;
}

export interface CommunityUnlockStore {
  ensureSchema(): Promise<void>;
  beginOrReuseUnlock(input: BeginOrReuseUnlockInput): Promise<BeginOrReuseUnlockResult>;
  markUnlockSucceeded(input: MarkUnlockSucceededInput): Promise<CommunityUnlockCacheRecord | null>;
  markUnlockFailed(input: MarkUnlockFailedInput): Promise<CommunityUnlockCacheRecord | null>;
  invalidateCache(
    accountId: string,
    source: CommunitySourceId,
    slug: string,
    reason: string,
    now?: string,
  ): Promise<void>;
  getRecord(
    accountId: string,
    source: CommunitySourceId,
    slug: string,
  ): Promise<CommunityUnlockCacheRecord | null>;
  getSpentCostForTitle(accountId: string, titleKey: string): Promise<number>;
}

export type CommunityUnlockQueryablePool = Pick<Pool, "query" | "connect">;

const COMMUNITY_UNLOCK_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS community_unlock_cache (
    account_id text NOT NULL,
    source text NOT NULL,
    slug text NOT NULL,
    tmdb_id integer,
    media_type text,
    title_key text NOT NULL DEFAULT '',
    unlock_cost integer NOT NULL DEFAULT 0,
    status text NOT NULL,
    unlocked_url text,
    drive_brand text,
    provider_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    error_message text,
    unlocked_at text,
    expires_at text,
    created_at text NOT NULL,
    updated_at text NOT NULL,
    PRIMARY KEY (account_id, source, slug)
  );
  CREATE INDEX IF NOT EXISTS idx_community_unlock_account_title
    ON community_unlock_cache (account_id, title_key, status);
`;

const PERMANENT_SCHEMA_SQLSTATES = new Set<string>(["28P01", "28000", "3D000"]);

function isPermanentSchemaError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && PERMANENT_SCHEMA_SQLSTATES.has(code);
}

interface CommunityUnlockRow {
  account_id: string;
  source: string;
  slug: string;
  tmdb_id: number | null;
  media_type: string | null;
  title_key: string;
  unlock_cost: number | string;
  status: string;
  unlocked_url: string | null;
  drive_brand: string | null;
  provider_payload: Record<string, unknown> | string | null;
  error_message: string | null;
  unlocked_at: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

function parseProviderPayload(
  raw: Record<string, unknown> | string | null | undefined,
): Record<string, unknown> {
  if (!raw) {
    return {};
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
}

function recordFromRow(row: CommunityUnlockRow): CommunityUnlockCacheRecord {
  const status: CommunityUnlockStatus =
    row.status === "unlocked" || row.status === "pending" || row.status === "failed"
      ? row.status
      : "failed";
  return {
    accountId: row.account_id,
    source: row.source === "juying" ? "juying" : "hdhive",
    slug: row.slug,
    tmdbId: row.tmdb_id === null || row.tmdb_id === undefined ? null : Number(row.tmdb_id),
    mediaType: row.media_type ?? null,
    titleKey: row.title_key ?? "",
    unlockCost: Math.max(0, Math.trunc(Number(row.unlock_cost) || 0)),
    status,
    unlockedUrl: row.unlocked_url ?? null,
    driveBrand: row.drive_brand ?? null,
    providerPayload: parseProviderPayload(row.provider_payload),
    errorMessage: row.error_message ?? null,
    unlockedAt: row.unlocked_at ?? null,
    expiresAt: row.expires_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeCost(cost: number): number {
  if (!Number.isFinite(cost) || cost <= 0) {
    return 0;
  }
  return Math.trunc(cost);
}

function resolveNowIso(now?: string): { iso: string; ms: number } {
  const iso = now ?? new Date().toISOString();
  const parsed = Date.parse(iso);
  if (Number.isFinite(parsed)) {
    return { iso, ms: parsed };
  }
  const fallback = new Date();
  return { iso: fallback.toISOString(), ms: fallback.getTime() };
}

function computeExpiresAtIso(
  nowIso: string,
  nowMs: number,
  options: { expiresAt?: string | null | undefined; ttlMs?: number | null | undefined },
): string | null {
  if (options.expiresAt !== undefined) {
    return options.expiresAt;
  }
  if (options.ttlMs === null) {
    return null;
  }
  const ttl =
    typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
      ? options.ttlMs
      : DEFAULT_COMMUNITY_UNLOCK_CACHE_TTL_MS;
  return new Date(nowMs + ttl).toISOString();
}

function isCacheRecordValid(record: CommunityUnlockCacheRecord, nowMs: number): boolean {
  if (record.status !== "unlocked") {
    return false;
  }
  if (!record.unlockedUrl || !record.unlockedUrl.trim()) {
    return false;
  }
  if (record.expiresAt === null) {
    return true;
  }
  const expMs = Date.parse(record.expiresAt);
  return Number.isFinite(expMs) && expMs > nowMs;
}

function isPendingLeaseActive(
  record: CommunityUnlockCacheRecord,
  nowMs: number,
  leaseMs: number,
): boolean {
  if (record.status !== "pending") {
    return false;
  }
  const updatedMs = Date.parse(record.updatedAt);
  if (!Number.isFinite(updatedMs)) {
    return false;
  }
  return nowMs - updatedMs < leaseMs;
}

function checkBudgetBeforeUnlock(input: {
  unlockCost: number;
  budget: CommunityUnlockBudgetConfig;
  spentOther: number;
}): Extract<BeginOrReuseUnlockResult, { kind: "blocked" }> | null {
  if (input.unlockCost <= 0) {
    return null;
  }
  if (!input.budget.autoUnlockEnabled) {
    return {
      kind: "blocked",
      code: "COMMUNITY_UNLOCK_DISABLED",
      reason: "默认关闭自动积分解锁，未消耗积分",
    };
  }
  if (input.unlockCost > input.budget.maxCostPerItem) {
    return {
      kind: "blocked",
      code: "COMMUNITY_UNLOCK_ITEM_CAP_EXCEEDED",
      reason: `单次解锁需要 ${input.unlockCost} 积分，超出单次上限 ${input.budget.maxCostPerItem}`,
    };
  }
  if (input.spentOther + input.unlockCost > input.budget.maxCostPerTitle) {
    return {
      kind: "blocked",
      code: "COMMUNITY_UNLOCK_TITLE_CAP_EXCEEDED",
      reason: `本作品已消耗 ${input.spentOther} 积分，加上本次 ${input.unlockCost} 将超出单作品上限 ${input.budget.maxCostPerTitle}`,
      spentForTitle: input.spentOther,
    };
  }
  return null;
}

/**
 * 创建自持连接池的 PostgreSQL 社区解锁缓存与预算账本仓库。
 */
export function createPostgresCommunityUnlockStore(options: {
  connectionString: string;
}): PostgresCommunityUnlockStore {
  const pool = new pg.Pool({ connectionString: options.connectionString });
  pool.on("error", () => {});
  return new PostgresCommunityUnlockStore(pool, { ownsPool: true });
}

export class PostgresCommunityUnlockStore implements CommunityUnlockStore {
  private readonly pool: CommunityUnlockQueryablePool;
  private readonly ownsPool: boolean;
  private schemaReady: Promise<void> | undefined;

  constructor(
    pool: CommunityUnlockQueryablePool,
    options?: {
      ownsPool?: boolean;
    },
  ) {
    this.pool = pool;
    this.ownsPool = options?.ownsPool ?? false;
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
        COMMUNITY_UNLOCK_SCHEMA_ADVISORY_LOCK_KEY,
      ]);
      await client.query(COMMUNITY_UNLOCK_SCHEMA_DDL);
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

  async beginOrReuseUnlock(input: BeginOrReuseUnlockInput): Promise<BeginOrReuseUnlockResult> {
    const { iso: nowIso, ms: nowMs } = resolveNowIso(input.now);
    const leaseMs =
      typeof input.leaseMs === "number" && Number.isFinite(input.leaseMs) && input.leaseMs > 0
        ? input.leaseMs
        : COMMUNITY_UNLOCK_PENDING_LEASE_MS;
    const unlockCost = normalizeCost(input.unlockCost);
    const budget = normalizeCommunityUnlockBudget(input.budget);
    const titleKey = input.titleKey.trim();
    const lockScope = `${input.accountId}::${titleKey}`;

    return this.withTransaction(async (client) => {
      // 以账户 + 作品级事务咨询锁串行化预算累计与租约占位，杜绝并发超支或双次扣分
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lockScope]);

      const existingRes = await client.query<CommunityUnlockRow>(
        `SELECT * FROM community_unlock_cache
         WHERE account_id = $1 AND source = $2 AND slug = $3
         FOR UPDATE`,
        [input.accountId, input.source, input.slug],
      );
      const existing = existingRes.rows[0] ? recordFromRow(existingRes.rows[0]) : null;

      if (existing && isCacheRecordValid(existing, nowMs)) {
        return {
          kind: "cached",
          url: existing.unlockedUrl!,
          costCharged: 0,
          record: existing,
        };
      }

      if (existing && isPendingLeaseActive(existing, nowMs, leaseMs)) {
        return {
          kind: "in_progress",
          record: existing,
        };
      }

      let spentOther = 0;
      if (unlockCost > 0) {
        const spentRes = await client.query<{ spent: string }>(
          `SELECT COALESCE(SUM(unlock_cost), 0)::bigint AS spent
           FROM community_unlock_cache
           WHERE account_id = $1
             AND title_key = $2
             AND unlock_cost > 0
             AND NOT (source = $3 AND slug = $4)`,
          [input.accountId, titleKey, input.source, input.slug],
        );
        spentOther = Math.max(0, Math.trunc(Number(spentRes.rows[0]?.spent ?? 0)));
      }

      const blocked = checkBudgetBeforeUnlock({
        unlockCost,
        budget,
        spentOther,
      });
      if (blocked) {
        return blocked;
      }

      const payloadJson = JSON.stringify(input.providerPayload ?? existing?.providerPayload ?? {});
      const upsertRes = await client.query<CommunityUnlockRow>(
        `INSERT INTO community_unlock_cache (
           account_id, source, slug, tmdb_id, media_type, title_key,
           unlock_cost, status, unlocked_url, drive_brand, provider_payload,
           error_message, unlocked_at, expires_at, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, 'pending', NULL, NULL, $8::jsonb,
           NULL, NULL, NULL, $9, $9
         )
         ON CONFLICT (account_id, source, slug) DO UPDATE SET
           tmdb_id = COALESCE(EXCLUDED.tmdb_id, community_unlock_cache.tmdb_id),
           media_type = COALESCE(EXCLUDED.media_type, community_unlock_cache.media_type),
           title_key = EXCLUDED.title_key,
           unlock_cost = EXCLUDED.unlock_cost,
           status = 'pending',
           unlocked_url = NULL,
           drive_brand = NULL,
           provider_payload = EXCLUDED.provider_payload,
           error_message = NULL,
           unlocked_at = NULL,
           expires_at = NULL,
           updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          input.accountId,
          input.source,
          input.slug,
          input.tmdbId ?? null,
          input.mediaType ?? null,
          titleKey,
          unlockCost,
          payloadJson,
          nowIso,
        ],
      );

      return {
        kind: "proceed",
        record: recordFromRow(upsertRes.rows[0]!),
      };
    });
  }

  async markUnlockSucceeded(
    input: MarkUnlockSucceededInput,
  ): Promise<CommunityUnlockCacheRecord | null> {
    await this.ensureSchema();
    const { iso: nowIso, ms: nowMs } = resolveNowIso(input.now);
    const expiresAt = computeExpiresAtIso(nowIso, nowMs, {
      expiresAt: input.expiresAt,
      ttlMs: input.ttlMs,
    });
    const actualCost =
      input.actualCost !== undefined ? normalizeCost(input.actualCost) : null;
    const payloadJson =
      input.providerPayload !== undefined ? JSON.stringify(input.providerPayload) : null;

    const res = await this.pool.query<CommunityUnlockRow>(
      `UPDATE community_unlock_cache
       SET status = 'unlocked',
           unlocked_url = $4,
           drive_brand = COALESCE($5, drive_brand),
           unlock_cost = COALESCE($6, unlock_cost),
           provider_payload = COALESCE($7::jsonb, provider_payload),
           error_message = NULL,
           unlocked_at = $8,
           expires_at = $9,
           updated_at = $8
       WHERE account_id = $1 AND source = $2 AND slug = $3
         AND ($10::text IS NULL OR (status = 'pending' AND updated_at = $10))
       RETURNING *`,
      [
        input.accountId,
        input.source,
        input.slug,
        input.unlockedUrl,
        input.driveBrand ?? null,
        actualCost,
        payloadJson,
        nowIso,
        expiresAt,
        input.expectedUpdatedAt ?? null,
      ],
    );
    return res.rows[0] ? recordFromRow(res.rows[0]) : null;
  }

  async markUnlockFailed(input: MarkUnlockFailedInput): Promise<CommunityUnlockCacheRecord | null> {
    await this.ensureSchema();
    const { iso: nowIso } = resolveNowIso(input.now);
    const resetCost = input.resetCost !== false;

    const res = await this.pool.query<CommunityUnlockRow>(
      `UPDATE community_unlock_cache
       SET status = 'failed',
           unlocked_url = NULL,
           unlock_cost = CASE WHEN $5 THEN 0 ELSE unlock_cost END,
           error_message = $4,
           updated_at = $6
       WHERE account_id = $1 AND source = $2 AND slug = $3
         AND ($7::text IS NULL OR (status = 'pending' AND updated_at = $7))
       RETURNING *`,
      [
        input.accountId,
        input.source,
        input.slug,
        input.reason,
        resetCost,
        nowIso,
        input.expectedUpdatedAt ?? null,
      ],
    );
    return res.rows[0] ? recordFromRow(res.rows[0]) : null;
  }

  async invalidateCache(
    accountId: string,
    source: CommunitySourceId,
    slug: string,
    reason: string,
    now?: string,
  ): Promise<void> {
    await this.ensureSchema();
    const { iso: nowIso } = resolveNowIso(now);
    await this.pool.query(
      `UPDATE community_unlock_cache
       SET status = 'failed',
           unlocked_url = NULL,
           error_message = $4,
           updated_at = $5
       WHERE account_id = $1 AND source = $2 AND slug = $3`,
      [accountId, source, slug, reason, nowIso],
    );
  }

  async getRecord(
    accountId: string,
    source: CommunitySourceId,
    slug: string,
  ): Promise<CommunityUnlockCacheRecord | null> {
    await this.ensureSchema();
    const res = await this.pool.query<CommunityUnlockRow>(
      `SELECT * FROM community_unlock_cache
       WHERE account_id = $1 AND source = $2 AND slug = $3`,
      [accountId, source, slug],
    );
    return res.rows[0] ? recordFromRow(res.rows[0]) : null;
  }

  async getSpentCostForTitle(accountId: string, titleKey: string): Promise<number> {
    await this.ensureSchema();
    const res = await this.pool.query<{ spent: string }>(
      `SELECT COALESCE(SUM(unlock_cost), 0)::bigint AS spent
       FROM community_unlock_cache
       WHERE account_id = $1
         AND title_key = $2
         AND unlock_cost > 0`,
      [accountId, titleKey.trim()],
    );
    return Math.max(0, Math.trunc(Number(res.rows[0]?.spent ?? 0)));
  }
}

/**
 * 纯内存社区解锁缓存与预算账本，供不依赖 PostgreSQL 的单元测试使用。
 * 通过按 accountId::titleKey 串行排队的互斥队列模拟 PG advisory lock 行为。
 */
export class InMemoryCommunityUnlockStore implements CommunityUnlockStore {
  readonly records = new Map<string, CommunityUnlockCacheRecord>();
  private readonly queues = new Map<string, Promise<unknown>>();

  private key(accountId: string, source: CommunitySourceId, slug: string): string {
    return `${accountId}::${source}::${slug}`;
  }

  private withTitleLock<T>(lockScope: string, fn: () => T): Promise<T> {
    const prev = this.queues.get(lockScope) ?? Promise.resolve();
    const next = prev.then(() => fn());
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(lockScope, tail);
    return next.finally(() => {
      if (this.queues.get(lockScope) === tail) {
        this.queues.delete(lockScope);
      }
    });
  }

  async ensureSchema(): Promise<void> {
    // 内存实现无需建表
  }

  async beginOrReuseUnlock(input: BeginOrReuseUnlockInput): Promise<BeginOrReuseUnlockResult> {
    const { iso: nowIso, ms: nowMs } = resolveNowIso(input.now);
    const leaseMs =
      typeof input.leaseMs === "number" && Number.isFinite(input.leaseMs) && input.leaseMs > 0
        ? input.leaseMs
        : COMMUNITY_UNLOCK_PENDING_LEASE_MS;
    const unlockCost = normalizeCost(input.unlockCost);
    const budget = normalizeCommunityUnlockBudget(input.budget);
    const titleKey = input.titleKey.trim();
    const lockScope = `${input.accountId}::${titleKey}`;

    return this.withTitleLock(lockScope, () => {
      const k = this.key(input.accountId, input.source, input.slug);
      const existing = this.records.get(k) ?? null;

      if (existing && isCacheRecordValid(existing, nowMs)) {
        return {
          kind: "cached",
          url: existing.unlockedUrl!,
          costCharged: 0,
          record: { ...existing, providerPayload: { ...existing.providerPayload } },
        };
      }

      if (existing && isPendingLeaseActive(existing, nowMs, leaseMs)) {
        return {
          kind: "in_progress",
          record: { ...existing, providerPayload: { ...existing.providerPayload } },
        };
      }

      let spentOther = 0;
      if (unlockCost > 0) {
        for (const rec of this.records.values()) {
          if (
            rec.accountId === input.accountId &&
            rec.titleKey === titleKey &&
            rec.unlockCost > 0 &&
            !(rec.source === input.source && rec.slug === input.slug)
          ) {
            spentOther += rec.unlockCost;
          }
        }
      }

      const blocked = checkBudgetBeforeUnlock({
        unlockCost,
        budget,
        spentOther,
      });
      if (blocked) {
        return blocked;
      }

      const nextRecord: CommunityUnlockCacheRecord = {
        accountId: input.accountId,
        source: input.source,
        slug: input.slug,
        tmdbId: input.tmdbId ?? existing?.tmdbId ?? null,
        mediaType: input.mediaType ?? existing?.mediaType ?? null,
        titleKey,
        unlockCost,
        status: "pending",
        unlockedUrl: null,
        driveBrand: null,
        providerPayload: { ...(input.providerPayload ?? existing?.providerPayload ?? {}) },
        errorMessage: null,
        unlockedAt: null,
        expiresAt: null,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      this.records.set(k, nextRecord);

      return {
        kind: "proceed",
        record: { ...nextRecord, providerPayload: { ...nextRecord.providerPayload } },
      };
    });
  }

  async markUnlockSucceeded(
    input: MarkUnlockSucceededInput,
  ): Promise<CommunityUnlockCacheRecord | null> {
    const k = this.key(input.accountId, input.source, input.slug);
    const existing = this.records.get(k);
    if (!existing) {
      return null;
    }
    if (
      input.expectedUpdatedAt !== undefined &&
      (existing.status !== "pending" || existing.updatedAt !== input.expectedUpdatedAt)
    ) {
      return null;
    }
    const { iso: nowIso, ms: nowMs } = resolveNowIso(input.now);
    const expiresAt = computeExpiresAtIso(nowIso, nowMs, {
      expiresAt: input.expiresAt,
      ttlMs: input.ttlMs,
    });
    const updated: CommunityUnlockCacheRecord = {
      ...existing,
      status: "unlocked",
      unlockedUrl: input.unlockedUrl,
      driveBrand: input.driveBrand !== undefined ? input.driveBrand : existing.driveBrand,
      unlockCost:
        input.actualCost !== undefined ? normalizeCost(input.actualCost) : existing.unlockCost,
      providerPayload:
        input.providerPayload !== undefined
          ? { ...input.providerPayload }
          : { ...existing.providerPayload },
      errorMessage: null,
      unlockedAt: nowIso,
      expiresAt,
      updatedAt: nowIso,
    };
    this.records.set(k, updated);
    return { ...updated, providerPayload: { ...updated.providerPayload } };
  }

  async markUnlockFailed(input: MarkUnlockFailedInput): Promise<CommunityUnlockCacheRecord | null> {
    const k = this.key(input.accountId, input.source, input.slug);
    const existing = this.records.get(k);
    if (!existing) {
      return null;
    }
    if (
      input.expectedUpdatedAt !== undefined &&
      (existing.status !== "pending" || existing.updatedAt !== input.expectedUpdatedAt)
    ) {
      return null;
    }
    const { iso: nowIso } = resolveNowIso(input.now);
    const resetCost = input.resetCost !== false;
    const updated: CommunityUnlockCacheRecord = {
      ...existing,
      status: "failed",
      unlockedUrl: null,
      unlockCost: resetCost ? 0 : existing.unlockCost,
      errorMessage: input.reason,
      updatedAt: nowIso,
    };
    this.records.set(k, updated);
    return { ...updated, providerPayload: { ...updated.providerPayload } };
  }

  async invalidateCache(
    accountId: string,
    source: CommunitySourceId,
    slug: string,
    reason: string,
    now?: string,
  ): Promise<void> {
    const k = this.key(accountId, source, slug);
    const existing = this.records.get(k);
    if (!existing) {
      return;
    }
    const { iso: nowIso } = resolveNowIso(now);
    this.records.set(k, {
      ...existing,
      status: "failed",
      unlockedUrl: null,
      errorMessage: reason,
      updatedAt: nowIso,
    });
  }

  async getRecord(
    accountId: string,
    source: CommunitySourceId,
    slug: string,
  ): Promise<CommunityUnlockCacheRecord | null> {
    const existing = this.records.get(this.key(accountId, source, slug));
    return existing ? { ...existing, providerPayload: { ...existing.providerPayload } } : null;
  }

  async getSpentCostForTitle(accountId: string, titleKey: string): Promise<number> {
    const normalized = titleKey.trim();
    let spent = 0;
    for (const rec of this.records.values()) {
      if (
        rec.accountId === accountId &&
        rec.titleKey === normalized &&
        rec.unlockCost > 0
      ) {
        spent += rec.unlockCost;
      }
    }
    return spent;
  }
}
