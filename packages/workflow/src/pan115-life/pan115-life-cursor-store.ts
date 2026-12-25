import pg, { type Pool, type PoolClient } from "pg";
import {
  DEFAULT_PAN115_LIFE_DEBOUNCE_SECONDS,
  DEFAULT_PAN115_LIFE_POLL_SECONDS,
  clampPan115LifeDebounceSeconds,
  clampPan115LifePollSeconds,
  comparePan115EventId,
  computeNextBackoffSeconds,
  sanitizePan115LifeErrorMessage,
  type Pan115LifeCircuitState,
  type Pan115LifeCursorRecord,
} from "./types.js";

/** 115 生活事件游标表建表专用事务级咨询锁常量（接续 4_011_989_156）。 */
export const PAN115_LIFE_SCHEMA_ADVISORY_LOCK_KEY = 4_011_989_157;

const PERMANENT_SCHEMA_SQLSTATES = new Set<string>(["28P01", "28000", "3D000"]);

const PAN115_LIFE_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS pan115_life_cursors (
    account_id text NOT NULL,
    connected_storage_id text NOT NULL,
    enabled boolean NOT NULL DEFAULT false,
    poll_interval_seconds integer NOT NULL DEFAULT 30,
    debounce_seconds integer NOT NULL DEFAULT 10,
    last_event_id text,
    last_event_time bigint NOT NULL DEFAULT 0,
    consecutive_405_count integer NOT NULL DEFAULT 0,
    cooldown_until text,
    circuit_state text NOT NULL DEFAULT 'closed',
    last_error text,
    last_error_code text,
    last_polled_at text,
    last_success_at text,
    last_event_count integer NOT NULL DEFAULT 0,
    updated_at text NOT NULL,
    PRIMARY KEY (account_id, connected_storage_id)
  );

  CREATE INDEX IF NOT EXISTS idx_pan115_life_cursors_enabled
    ON pan115_life_cursors (enabled, circuit_state, updated_at);
`;

export interface UpsertPan115LifeSettingsPatch {
  enabled?: boolean;
  pollIntervalSeconds?: number;
  debounceSeconds?: number;
  nowIso?: string;
}

export interface RecordPan115LifePullSuccessInput {
  lastEventId: string | null;
  lastEventTime: number;
  eventCount: number;
  /** true 时按单调前进规则持久化游标；false 时仅刷新拉取时间与复位 405 计数。 */
  advanceCursor: boolean;
  nowIso?: string;
}

export interface RecordPan115LifeRateLimitFailureInput {
  errorMessage: string;
  errorCode?: string;
  nowIso?: string;
}

export interface RecordPan115LifeAuthFailureInput {
  errorMessage: string;
  errorCode?: string;
  nowIso?: string;
}

export interface Pan115LifeCursorStore {
  ensureSchema(): Promise<void>;
  close(): Promise<void>;
  getCursor(
    accountId: string,
    connectedStorageId: string,
  ): Promise<Pan115LifeCursorRecord | null>;
  listCursorsByAccount(accountId: string): Promise<Pan115LifeCursorRecord[]>;
  listEnabledCursors(): Promise<Pan115LifeCursorRecord[]>;
  deleteCursor(accountId: string, connectedStorageId: string): Promise<boolean>;
  upsertSettings(
    accountId: string,
    connectedStorageId: string,
    patch: UpsertPan115LifeSettingsPatch,
  ): Promise<Pan115LifeCursorRecord>;
  recordPullSuccess(
    accountId: string,
    connectedStorageId: string,
    input: RecordPan115LifePullSuccessInput,
  ): Promise<Pan115LifeCursorRecord>;
  recordRateLimitFailure(
    accountId: string,
    connectedStorageId: string,
    input: RecordPan115LifeRateLimitFailureInput,
  ): Promise<Pan115LifeCursorRecord>;
  recordAuthFailure(
    accountId: string,
    connectedStorageId: string,
    input: RecordPan115LifeAuthFailureInput,
  ): Promise<Pan115LifeCursorRecord>;
  resetCircuit(
    accountId: string,
    connectedStorageId: string,
    nowIso?: string,
  ): Promise<Pan115LifeCursorRecord | null>;
}

interface CursorRow {
  account_id: string;
  connected_storage_id: string;
  enabled: boolean;
  poll_interval_seconds: number | string;
  debounce_seconds: number | string;
  last_event_id: string | null;
  last_event_time: number | string;
  consecutive_405_count: number | string;
  cooldown_until: string | null;
  circuit_state: string;
  last_error: string | null;
  last_error_code: string | null;
  last_polled_at: string | null;
  last_success_at: string | null;
  last_event_count: number | string;
  updated_at: string;
}

function isPermanentSchemaError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && PERMANENT_SCHEMA_SQLSTATES.has(code);
}

function resolveNowIso(raw?: string): { iso: string; ms: number } {
  if (raw === undefined) {
    const now = new Date();
    return { iso: now.toISOString(), ms: now.getTime() };
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`时间戳格式无效：${raw}`);
  }
  return { iso: new Date(parsed).toISOString(), ms: parsed };
}

function normalizeCircuitState(raw: string): Pan115LifeCircuitState {
  if (raw === "closed" || raw === "cooldown" || raw === "paused" || raw === "auth_failed") {
    return raw;
  }
  return "closed";
}

function rowToRecord(row: CursorRow): Pan115LifeCursorRecord {
  return {
    accountId: row.account_id,
    connectedStorageId: row.connected_storage_id,
    enabled: Boolean(row.enabled),
    pollIntervalSeconds: clampPan115LifePollSeconds(Number(row.poll_interval_seconds)),
    debounceSeconds: clampPan115LifeDebounceSeconds(Number(row.debounce_seconds)),
    lastEventId: row.last_event_id,
    lastEventTime: Number(row.last_event_time) || 0,
    consecutive405Count: Number(row.consecutive_405_count) || 0,
    cooldownUntil: row.cooldown_until,
    circuitState: normalizeCircuitState(row.circuit_state),
    lastError: row.last_error,
    lastErrorCode: row.last_error_code,
    lastPolledAt: row.last_polled_at,
    lastSuccessAt: row.last_success_at,
    lastEventCount: Number(row.last_event_count) || 0,
    updatedAt: row.updated_at,
  };
}

function createDefaultRecord(
  accountId: string,
  connectedStorageId: string,
  nowIso: string,
): Pan115LifeCursorRecord {
  return {
    accountId,
    connectedStorageId,
    enabled: false,
    pollIntervalSeconds: DEFAULT_PAN115_LIFE_POLL_SECONDS,
    debounceSeconds: DEFAULT_PAN115_LIFE_DEBOUNCE_SECONDS,
    lastEventId: null,
    lastEventTime: 0,
    consecutive405Count: 0,
    cooldownUntil: null,
    circuitState: "closed",
    lastError: null,
    lastErrorCode: null,
    lastPolledAt: null,
    lastSuccessAt: null,
    lastEventCount: 0,
    updatedAt: nowIso,
  };
}

/** 计算单调不回退的下一游标位置。 */
function mergeMonotonicCursor(
  currentId: string | null,
  currentTime: number,
  nextId: string | null,
  nextTime: number,
): { lastEventId: string | null; lastEventTime: number } {
  const safeCurrentTime = Number.isFinite(currentTime) && currentTime > 0 ? Math.trunc(currentTime) : 0;
  const safeNextTime = Number.isFinite(nextTime) && nextTime > 0 ? Math.trunc(nextTime) : 0;

  let resolvedId = currentId;
  if (nextId !== null && nextId.trim() !== "") {
    const trimmedNext = nextId.trim();
    if (currentId === null || currentId.trim() === "") {
      resolvedId = trimmedNext;
    } else if (comparePan115EventId(trimmedNext, currentId) > 0) {
      resolvedId = trimmedNext;
    }
  }

  const resolvedTime = Math.max(safeCurrentTime, safeNextTime);
  return {
    lastEventId: resolvedId,
    lastEventTime: resolvedTime,
  };
}

const CURSOR_COLUMNS = `
  account_id, connected_storage_id, enabled, poll_interval_seconds, debounce_seconds,
  last_event_id, last_event_time, consecutive_405_count, cooldown_until, circuit_state,
  last_error, last_error_code, last_polled_at, last_success_at, last_event_count, updated_at
`;

export class PostgresPan115LifeCursorStore implements Pan115LifeCursorStore {
  private readonly pool: Pool;
  private readonly ownsPool: boolean;
  private schemaReady: Promise<void> | null = null;

  constructor(poolOrConnectionString: Pool | string) {
    if (typeof poolOrConnectionString === "string") {
      this.pool = new pg.Pool({ connectionString: poolOrConnectionString });
      this.pool.on("error", () => {});
      this.ownsPool = true;
    } else {
      this.pool = poolOrConnectionString;
      this.ownsPool = false;
    }
  }

  async ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.initializeSchema().catch((error) => {
        if (!isPermanentSchemaError(error)) {
          this.schemaReady = null;
        }
        throw error;
      });
    }
    return this.schemaReady;
  }

  private async initializeSchema(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [
        PAN115_LIFE_SCHEMA_ADVISORY_LOCK_KEY,
      ]);
      await client.query(PAN115_LIFE_SCHEMA_DDL);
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
  }

  async close(): Promise<void> {
    if (this.ownsPool) {
      await this.pool.end();
    }
  }

  async getCursor(
    accountId: string,
    connectedStorageId: string,
  ): Promise<Pan115LifeCursorRecord | null> {
    await this.ensureSchema();
    const res = await this.pool.query<CursorRow>(
      `SELECT ${CURSOR_COLUMNS}
         FROM pan115_life_cursors
        WHERE account_id = $1 AND connected_storage_id = $2`,
      [accountId, connectedStorageId],
    );
    const row = res.rows[0];
    return row ? rowToRecord(row) : null;
  }

  async listCursorsByAccount(accountId: string): Promise<Pan115LifeCursorRecord[]> {
    await this.ensureSchema();
    const res = await this.pool.query<CursorRow>(
      `SELECT ${CURSOR_COLUMNS}
         FROM pan115_life_cursors
        WHERE account_id = $1
        ORDER BY connected_storage_id ASC`,
      [accountId],
    );
    return res.rows.map(rowToRecord);
  }

  async listEnabledCursors(): Promise<Pan115LifeCursorRecord[]> {
    await this.ensureSchema();
    const res = await this.pool.query<CursorRow>(
      `SELECT ${CURSOR_COLUMNS}
         FROM pan115_life_cursors
        WHERE enabled = true
        ORDER BY updated_at ASC, account_id ASC, connected_storage_id ASC`,
    );
    return res.rows.map(rowToRecord);
  }

  async deleteCursor(accountId: string, connectedStorageId: string): Promise<boolean> {
    await this.ensureSchema();
    const res = await this.pool.query(
      `DELETE FROM pan115_life_cursors
        WHERE account_id = $1 AND connected_storage_id = $2`,
      [accountId, connectedStorageId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async upsertSettings(
    accountId: string,
    connectedStorageId: string,
    patch: UpsertPan115LifeSettingsPatch,
  ): Promise<Pan115LifeCursorRecord> {
    await this.ensureSchema();
    const { iso: nowIso } = resolveNowIso(patch.nowIso);

    return this.withTransaction(async (client) => {
      const existing = await this.selectForUpdate(client, accountId, connectedStorageId);
      const base = existing ?? createDefaultRecord(accountId, connectedStorageId, nowIso);

      const nextEnabled =
        typeof patch.enabled === "boolean" ? patch.enabled : base.enabled;
      const nextPollSeconds =
        patch.pollIntervalSeconds !== undefined
          ? clampPan115LifePollSeconds(patch.pollIntervalSeconds)
          : base.pollIntervalSeconds;
      const nextDebounceSeconds =
        patch.debounceSeconds !== undefined
          ? clampPan115LifeDebounceSeconds(patch.debounceSeconds)
          : base.debounceSeconds;

      const shouldClearCircuit = patch.enabled === true;
      const nextRecord: Pan115LifeCursorRecord = {
        ...base,
        enabled: nextEnabled,
        pollIntervalSeconds: nextPollSeconds,
        debounceSeconds: nextDebounceSeconds,
        consecutive405Count: shouldClearCircuit ? 0 : base.consecutive405Count,
        cooldownUntil: shouldClearCircuit ? null : base.cooldownUntil,
        circuitState: shouldClearCircuit ? "closed" : base.circuitState,
        lastError: shouldClearCircuit ? null : base.lastError,
        lastErrorCode: shouldClearCircuit ? null : base.lastErrorCode,
        updatedAt: nowIso,
      };

      return this.upsertRecord(client, nextRecord);
    });
  }

  async recordPullSuccess(
    accountId: string,
    connectedStorageId: string,
    input: RecordPan115LifePullSuccessInput,
  ): Promise<Pan115LifeCursorRecord> {
    await this.ensureSchema();
    const { iso: nowIso } = resolveNowIso(input.nowIso);

    return this.withTransaction(async (client) => {
      const existing = await this.selectForUpdate(client, accountId, connectedStorageId);
      const base = existing ?? createDefaultRecord(accountId, connectedStorageId, nowIso);

      const cursor = input.advanceCursor
        ? mergeMonotonicCursor(
            base.lastEventId,
            base.lastEventTime,
            input.lastEventId,
            input.lastEventTime,
          )
        : {
            lastEventId: base.lastEventId,
            lastEventTime: base.lastEventTime,
          };

      const preserveTripped =
        base.circuitState === "paused" || base.circuitState === "auth_failed";
      const nextRecord: Pan115LifeCursorRecord = {
        ...base,
        lastEventId: cursor.lastEventId,
        lastEventTime: cursor.lastEventTime,
        consecutive405Count: preserveTripped ? base.consecutive405Count : 0,
        cooldownUntil: preserveTripped ? base.cooldownUntil : null,
        circuitState: preserveTripped ? base.circuitState : "closed",
        lastError: preserveTripped ? base.lastError : null,
        lastErrorCode: preserveTripped ? base.lastErrorCode : null,
        lastPolledAt: nowIso,
        lastSuccessAt: input.advanceCursor ? nowIso : base.lastSuccessAt,
        lastEventCount: input.advanceCursor
          ? Math.max(0, Math.trunc(input.eventCount))
          : base.lastEventCount,
        updatedAt: nowIso,
      };

      return this.upsertRecord(client, nextRecord);
    });
  }

  async recordRateLimitFailure(
    accountId: string,
    connectedStorageId: string,
    input: RecordPan115LifeRateLimitFailureInput,
  ): Promise<Pan115LifeCursorRecord> {
    await this.ensureSchema();
    const { iso: nowIso, ms: nowMs } = resolveNowIso(input.nowIso);

    return this.withTransaction(async (client) => {
      const existing = await this.selectForUpdate(client, accountId, connectedStorageId);
      const base = existing ?? createDefaultRecord(accountId, connectedStorageId, nowIso);

      const next405Count = Math.max(0, base.consecutive405Count) + 1;
      const backoffSeconds = computeNextBackoffSeconds(next405Count);
      const shouldPause = backoffSeconds === null;

      const nextRecord: Pan115LifeCursorRecord = {
        ...base,
        enabled: shouldPause ? false : base.enabled,
        consecutive405Count: next405Count,
        cooldownUntil: shouldPause
          ? null
          : new Date(nowMs + backoffSeconds * 1000).toISOString(),
        circuitState: shouldPause ? "paused" : "cooldown",
        lastError: sanitizePan115LifeErrorMessage(input.errorMessage),
        lastErrorCode: input.errorCode?.trim() || "RATE_LIMITED",
        lastPolledAt: nowIso,
        updatedAt: nowIso,
      };

      return this.upsertRecord(client, nextRecord);
    });
  }

  async recordAuthFailure(
    accountId: string,
    connectedStorageId: string,
    input: RecordPan115LifeAuthFailureInput,
  ): Promise<Pan115LifeCursorRecord> {
    await this.ensureSchema();
    const { iso: nowIso } = resolveNowIso(input.nowIso);

    return this.withTransaction(async (client) => {
      const existing = await this.selectForUpdate(client, accountId, connectedStorageId);
      const base = existing ?? createDefaultRecord(accountId, connectedStorageId, nowIso);

      const nextRecord: Pan115LifeCursorRecord = {
        ...base,
        enabled: false,
        cooldownUntil: null,
        circuitState: "auth_failed",
        lastError: sanitizePan115LifeErrorMessage(input.errorMessage),
        lastErrorCode: input.errorCode?.trim() || "AUTH_FAILED",
        lastPolledAt: nowIso,
        updatedAt: nowIso,
      };

      return this.upsertRecord(client, nextRecord);
    });
  }

  async resetCircuit(
    accountId: string,
    connectedStorageId: string,
    nowIsoInput?: string,
  ): Promise<Pan115LifeCursorRecord | null> {
    await this.ensureSchema();
    const { iso: nowIso } = resolveNowIso(nowIsoInput);

    return this.withTransaction(async (client) => {
      const existing = await this.selectForUpdate(client, accountId, connectedStorageId);
      if (!existing) {
        return null;
      }

      const nextRecord: Pan115LifeCursorRecord = {
        ...existing,
        consecutive405Count: 0,
        cooldownUntil: null,
        circuitState: "closed",
        lastError: null,
        lastErrorCode: null,
        updatedAt: nowIso,
      };

      return this.upsertRecord(client, nextRecord);
    });
  }

  private async selectForUpdate(
    client: PoolClient,
    accountId: string,
    connectedStorageId: string,
  ): Promise<Pan115LifeCursorRecord | null> {
    const res = await client.query<CursorRow>(
      `SELECT ${CURSOR_COLUMNS}
         FROM pan115_life_cursors
        WHERE account_id = $1 AND connected_storage_id = $2
        FOR UPDATE`,
      [accountId, connectedStorageId],
    );
    const row = res.rows[0];
    return row ? rowToRecord(row) : null;
  }

  private async upsertRecord(
    client: PoolClient,
    record: Pan115LifeCursorRecord,
  ): Promise<Pan115LifeCursorRecord> {
    const res = await client.query<CursorRow>(
      `INSERT INTO pan115_life_cursors (
         account_id, connected_storage_id, enabled, poll_interval_seconds, debounce_seconds,
         last_event_id, last_event_time, consecutive_405_count, cooldown_until, circuit_state,
         last_error, last_error_code, last_polled_at, last_success_at, last_event_count, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9, $10,
         $11, $12, $13, $14, $15, $16
       )
       ON CONFLICT (account_id, connected_storage_id) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         poll_interval_seconds = EXCLUDED.poll_interval_seconds,
         debounce_seconds = EXCLUDED.debounce_seconds,
         last_event_id = EXCLUDED.last_event_id,
         last_event_time = EXCLUDED.last_event_time,
         consecutive_405_count = EXCLUDED.consecutive_405_count,
         cooldown_until = EXCLUDED.cooldown_until,
         circuit_state = EXCLUDED.circuit_state,
         last_error = EXCLUDED.last_error,
         last_error_code = EXCLUDED.last_error_code,
         last_polled_at = EXCLUDED.last_polled_at,
         last_success_at = EXCLUDED.last_success_at,
         last_event_count = EXCLUDED.last_event_count,
         updated_at = EXCLUDED.updated_at
       RETURNING ${CURSOR_COLUMNS}`,
      [
        record.accountId,
        record.connectedStorageId,
        record.enabled,
        record.pollIntervalSeconds,
        record.debounceSeconds,
        record.lastEventId,
        record.lastEventTime,
        record.consecutive405Count,
        record.cooldownUntil,
        record.circuitState,
        record.lastError,
        record.lastErrorCode,
        record.lastPolledAt,
        record.lastSuccessAt,
        record.lastEventCount,
        record.updatedAt,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error("写入 115 生活事件游标后未返回数据行");
    }
    return rowToRecord(row);
  }

  private async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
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
        // 保留原始业务异常
      }
      throw error;
    } finally {
      client.release();
    }
  }
}

/** 内存版 115 生活事件游标存储（供纯单元测试使用）。 */
export class InMemoryPan115LifeCursorStore implements Pan115LifeCursorStore {
  private readonly records = new Map<string, Pan115LifeCursorRecord>();

  private key(accountId: string, connectedStorageId: string): string {
    return `${accountId}::${connectedStorageId}`;
  }

  async ensureSchema(): Promise<void> {}

  async close(): Promise<void> {}

  async getCursor(
    accountId: string,
    connectedStorageId: string,
  ): Promise<Pan115LifeCursorRecord | null> {
    const found = this.records.get(this.key(accountId, connectedStorageId));
    return found ? { ...found } : null;
  }

  async listCursorsByAccount(accountId: string): Promise<Pan115LifeCursorRecord[]> {
    return [...this.records.values()]
      .filter((item) => item.accountId === accountId)
      .sort((a, b) => a.connectedStorageId.localeCompare(b.connectedStorageId))
      .map((item) => ({ ...item }));
  }

  async listEnabledCursors(): Promise<Pan115LifeCursorRecord[]> {
    return [...this.records.values()]
      .filter((item) => item.enabled)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .map((item) => ({ ...item }));
  }

  async deleteCursor(accountId: string, connectedStorageId: string): Promise<boolean> {
    return this.records.delete(this.key(accountId, connectedStorageId));
  }

  async upsertSettings(
    accountId: string,
    connectedStorageId: string,
    patch: UpsertPan115LifeSettingsPatch,
  ): Promise<Pan115LifeCursorRecord> {
    const { iso: nowIso } = resolveNowIso(patch.nowIso);
    const k = this.key(accountId, connectedStorageId);
    const base =
      this.records.get(k) ?? createDefaultRecord(accountId, connectedStorageId, nowIso);
    const shouldClearCircuit = patch.enabled === true;
    const next: Pan115LifeCursorRecord = {
      ...base,
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : base.enabled,
      pollIntervalSeconds:
        patch.pollIntervalSeconds !== undefined
          ? clampPan115LifePollSeconds(patch.pollIntervalSeconds)
          : base.pollIntervalSeconds,
      debounceSeconds:
        patch.debounceSeconds !== undefined
          ? clampPan115LifeDebounceSeconds(patch.debounceSeconds)
          : base.debounceSeconds,
      consecutive405Count: shouldClearCircuit ? 0 : base.consecutive405Count,
      cooldownUntil: shouldClearCircuit ? null : base.cooldownUntil,
      circuitState: shouldClearCircuit ? "closed" : base.circuitState,
      lastError: shouldClearCircuit ? null : base.lastError,
      lastErrorCode: shouldClearCircuit ? null : base.lastErrorCode,
      updatedAt: nowIso,
    };
    this.records.set(k, next);
    return { ...next };
  }

  async recordPullSuccess(
    accountId: string,
    connectedStorageId: string,
    input: RecordPan115LifePullSuccessInput,
  ): Promise<Pan115LifeCursorRecord> {
    const { iso: nowIso } = resolveNowIso(input.nowIso);
    const k = this.key(accountId, connectedStorageId);
    const base =
      this.records.get(k) ?? createDefaultRecord(accountId, connectedStorageId, nowIso);

    const cursor = input.advanceCursor
      ? mergeMonotonicCursor(
          base.lastEventId,
          base.lastEventTime,
          input.lastEventId,
          input.lastEventTime,
        )
      : {
          lastEventId: base.lastEventId,
          lastEventTime: base.lastEventTime,
        };

    const preserveTripped =
      base.circuitState === "paused" || base.circuitState === "auth_failed";
    const next: Pan115LifeCursorRecord = {
      ...base,
      lastEventId: cursor.lastEventId,
      lastEventTime: cursor.lastEventTime,
      consecutive405Count: preserveTripped ? base.consecutive405Count : 0,
      cooldownUntil: preserveTripped ? base.cooldownUntil : null,
      circuitState: preserveTripped ? base.circuitState : "closed",
      lastError: preserveTripped ? base.lastError : null,
      lastErrorCode: preserveTripped ? base.lastErrorCode : null,
      lastPolledAt: nowIso,
      lastSuccessAt: input.advanceCursor ? nowIso : base.lastSuccessAt,
      lastEventCount: input.advanceCursor
        ? Math.max(0, Math.trunc(input.eventCount))
        : base.lastEventCount,
      updatedAt: nowIso,
    };
    this.records.set(k, next);
    return { ...next };
  }

  async recordRateLimitFailure(
    accountId: string,
    connectedStorageId: string,
    input: RecordPan115LifeRateLimitFailureInput,
  ): Promise<Pan115LifeCursorRecord> {
    const { iso: nowIso, ms: nowMs } = resolveNowIso(input.nowIso);
    const k = this.key(accountId, connectedStorageId);
    const base =
      this.records.get(k) ?? createDefaultRecord(accountId, connectedStorageId, nowIso);

    const next405Count = Math.max(0, base.consecutive405Count) + 1;
    const backoffSeconds = computeNextBackoffSeconds(next405Count);
    const shouldPause = backoffSeconds === null;

    const next: Pan115LifeCursorRecord = {
      ...base,
      enabled: shouldPause ? false : base.enabled,
      consecutive405Count: next405Count,
      cooldownUntil: shouldPause
        ? null
        : new Date(nowMs + backoffSeconds * 1000).toISOString(),
      circuitState: shouldPause ? "paused" : "cooldown",
      lastError: sanitizePan115LifeErrorMessage(input.errorMessage),
      lastErrorCode: input.errorCode?.trim() || "RATE_LIMITED",
      lastPolledAt: nowIso,
      updatedAt: nowIso,
    };
    this.records.set(k, next);
    return { ...next };
  }

  async recordAuthFailure(
    accountId: string,
    connectedStorageId: string,
    input: RecordPan115LifeAuthFailureInput,
  ): Promise<Pan115LifeCursorRecord> {
    const { iso: nowIso } = resolveNowIso(input.nowIso);
    const k = this.key(accountId, connectedStorageId);
    const base =
      this.records.get(k) ?? createDefaultRecord(accountId, connectedStorageId, nowIso);

    const next: Pan115LifeCursorRecord = {
      ...base,
      enabled: false,
      cooldownUntil: null,
      circuitState: "auth_failed",
      lastError: sanitizePan115LifeErrorMessage(input.errorMessage),
      lastErrorCode: input.errorCode?.trim() || "AUTH_FAILED",
      lastPolledAt: nowIso,
      updatedAt: nowIso,
    };
    this.records.set(k, next);
    return { ...next };
  }

  async resetCircuit(
    accountId: string,
    connectedStorageId: string,
    nowIsoInput?: string,
  ): Promise<Pan115LifeCursorRecord | null> {
    const { iso: nowIso } = resolveNowIso(nowIsoInput);
    const k = this.key(accountId, connectedStorageId);
    const existing = this.records.get(k);
    if (!existing) {
      return null;
    }
    const next: Pan115LifeCursorRecord = {
      ...existing,
      consecutive405Count: 0,
      cooldownUntil: null,
      circuitState: "closed",
      lastError: null,
      lastErrorCode: null,
      updatedAt: nowIso,
    };
    this.records.set(k, next);
    return { ...next };
  }
}
