import { randomUUID } from "node:crypto";
import pg, { type Pool, type PoolClient } from "pg";
import {
  CHECKIN_CHANNEL_DESCRIPTORS,
  CHECKIN_CHANNEL_IDS,
  SAFE_AUTO_CHECKIN_CHANNEL_IDS,
  computeCheckinStreakDays,
  formatDateKeyInTimeZone,
  isCheckinChannelId,
  isCheckinSuccessStatus,
  normalizeCheckinScheduleConfig,
  normalizeCheckinTimeZone,
  shiftDateKey,
  truncateCheckinError,
  type CheckinCalendarDay,
  type CheckinCalendarView,
  type CheckinChannelId,
  type CheckinChannelMeta,
  type CheckinLogRecord,
  type CheckinScheduleConfig,
  type CheckinStatus,
  type CheckinTriggerSource,
} from "./types.js";

export const CHECKIN_SCHEMA_ADVISORY_LOCK_KEY = 4_011_989_156;
export const CHECKIN_RUNNING_LEASE_MS = 120_000;
export const CHECKIN_SCHEDULER_RETRY_COOLDOWN_MS = 60 * 60 * 1000;

const INTERNAL_CLAIM_TOKEN_KEY = "_claimToken";
const PERMANENT_SCHEMA_SQLSTATES = new Set<string>(["28P01", "28000", "3D000"]);
const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const CHECKIN_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS checkin_logs (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    channel text NOT NULL,
    checkin_date text NOT NULL,
    status text NOT NULL,
    trigger_source text NOT NULL,
    reward_summary text NOT NULL DEFAULT '',
    error_message text,
    attempt_count integer NOT NULL DEFAULT 1,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    started_at text NOT NULL,
    finished_at text,
    updated_at text NOT NULL,
    UNIQUE (account_id, channel, checkin_date)
  );
  CREATE INDEX IF NOT EXISTS idx_checkin_logs_account_date
    ON checkin_logs (account_id, checkin_date DESC, channel);
`;

export type CheckinQueryablePool = Pick<Pool, "query" | "connect">;

export interface BeginCheckinAttemptInput {
  accountId: string;
  channel: CheckinChannelId;
  checkinDate: string;
  triggerSource: CheckinTriggerSource;
  now?: string;
  leaseMs?: number;
  cooldownMs?: number;
  details?: Record<string, unknown>;
}

export type BeginCheckinAttemptResult =
  | {
      kind: "already_done";
      record: CheckinLogRecord;
    }
  | {
      kind: "in_progress";
      record: CheckinLogRecord;
    }
  | {
      kind: "already_skipped";
      record: CheckinLogRecord;
    }
  | {
      kind: "cooldown";
      record: CheckinLogRecord;
    }
  | {
      kind: "proceed";
      record: CheckinLogRecord;
      claimAttemptCount: number;
      claimUpdatedAt: string;
      claimToken: string;
    };

export interface FinishCheckinAttemptInput {
  accountId: string;
  channel: CheckinChannelId;
  checkinDate: string;
  claimAttemptCount: number;
  claimToken: string;
  status: Exclude<CheckinStatus, "running">;
  rewardSummary?: string;
  errorMessage?: string | null;
  details?: Record<string, unknown>;
  secretsToRedact?: readonly (string | undefined | null)[];
  now?: string;
}

export interface ConfirmManualCheckinInput {
  accountId: string;
  channel: CheckinChannelId;
  checkinDate: string;
  rewardSummary?: string;
  now?: string;
  leaseMs?: number;
  details?: Record<string, unknown>;
}

export type ConfirmManualCheckinResult =
  | {
      kind: "confirmed";
      record: CheckinLogRecord;
    }
  | {
      kind: "already_done";
      record: CheckinLogRecord;
    }
  | {
      kind: "in_progress";
      record: CheckinLogRecord;
    };

export interface GetCheckinCalendarOptions {
  days?: number;
  endDate?: string;
  timeZone?: string;
  schedule?: Partial<CheckinScheduleConfig> | null;
  configuredChannels?: Partial<Record<CheckinChannelId, boolean>>;
}

export interface CheckinStore {
  ensureSchema(): Promise<void>;
  beginCheckinAttempt(input: BeginCheckinAttemptInput): Promise<BeginCheckinAttemptResult>;
  finishCheckinAttempt(input: FinishCheckinAttemptInput): Promise<CheckinLogRecord | null>;
  confirmManualCheckin(input: ConfirmManualCheckinInput): Promise<ConfirmManualCheckinResult>;
  getRecord(
    accountId: string,
    channel: CheckinChannelId,
    checkinDate: string,
  ): Promise<CheckinLogRecord | null>;
  getCheckinCalendar(
    accountId: string,
    options?: GetCheckinCalendarOptions,
  ): Promise<CheckinCalendarView>;
}

interface CheckinLogRow {
  id: string;
  account_id: string;
  channel: string;
  checkin_date: string;
  status: string;
  trigger_source: string;
  reward_summary: string | null;
  error_message: string | null;
  attempt_count: number | string;
  details: Record<string, unknown> | string | null;
  started_at: string;
  finished_at: string | null;
  updated_at: string;
}

function isPermanentSchemaError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && PERMANENT_SCHEMA_SQLSTATES.has(code);
}

function resolveUtcNow(now?: string): { iso: string; ms: number } {
  if (now === undefined) {
    const d = new Date();
    return { iso: d.toISOString(), ms: d.getTime() };
  }
  const trimmed = now.trim();
  if (!trimmed) {
    throw new Error("签到时间戳不能为空字符串");
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`签到时间戳格式无效：${trimmed}`);
  }
  return { iso: new Date(parsed).toISOString(), ms: parsed };
}

function assertCheckinDateKey(dateKey: string): string {
  const trimmed = dateKey.trim();
  if (!DATE_KEY_PATTERN.test(trimmed)) {
    throw new Error(`签到日期键格式无效（需 YYYY-MM-DD）：${dateKey}`);
  }
  return trimmed;
}

function normalizePositiveMs(raw: number | undefined, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.trunc(raw);
  }
  return fallback;
}

function clampCalendarDays(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return 14;
  }
  const truncated = Math.trunc(raw);
  return Math.max(1, Math.min(31, truncated));
}

function parseDetailsObject(
  raw: Record<string, unknown> | string | null | undefined,
): Record<string, unknown> {
  if (!raw) {
    return {};
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? { ...(parsed as Record<string, unknown>) }
        : {};
    } catch {
      return {};
    }
  }
  return typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
}

function stripInternalDetails(
  raw: Record<string, unknown> | string | null | undefined,
): Record<string, unknown> {
  const parsed = parseDetailsObject(raw);
  delete parsed[INTERNAL_CLAIM_TOKEN_KEY];
  return parsed;
}

function normalizeCheckinStatus(raw: string): CheckinStatus {
  if (
    raw === "running" ||
    raw === "success" ||
    raw === "already_checked_in" ||
    raw === "failed" ||
    raw === "skipped" ||
    raw === "manual_confirmed"
  ) {
    return raw;
  }
  return "failed";
}

function normalizeTriggerSource(raw: string): CheckinTriggerSource {
  return raw === "scheduler" ? "scheduler" : "manual";
}

function recordFromRow(row: CheckinLogRow): CheckinLogRecord {
  const channel: CheckinChannelId = isCheckinChannelId(row.channel)
    ? row.channel
    : "hdhive";
  return {
    id: row.id,
    accountId: row.account_id,
    channel,
    checkinDate: row.checkin_date,
    status: normalizeCheckinStatus(row.status),
    triggerSource: normalizeTriggerSource(row.trigger_source),
    rewardSummary: row.reward_summary ?? "",
    errorMessage: row.error_message ?? null,
    attemptCount: Math.max(1, Math.trunc(Number(row.attempt_count) || 1)),
    details: stripInternalDetails(row.details),
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? null,
    updatedAt: row.updated_at,
  };
}

function isRunningLeaseActive(
  record: CheckinLogRecord,
  nowMs: number,
  leaseMs: number,
): boolean {
  if (record.status !== "running") {
    return false;
  }
  const updatedMs = Date.parse(record.updatedAt);
  if (!Number.isFinite(updatedMs)) {
    return false;
  }
  return nowMs - updatedMs < leaseMs;
}

function isSchedulerCooldownActive(
  record: CheckinLogRecord,
  nowMs: number,
  cooldownMs: number,
): boolean {
  if (record.status !== "failed") {
    return false;
  }
  const updatedMs = Date.parse(record.updatedAt);
  if (!Number.isFinite(updatedMs)) {
    return false;
  }
  return nowMs - updatedMs < cooldownMs;
}

function sanitizeErrorMessageForStorage(
  raw: string | null | undefined,
  secretsToRedact?: readonly (string | undefined | null)[],
): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  return truncateCheckinError(trimmed, secretsToRedact ?? []);
}

function buildCalendarView(input: {
  days: number;
  timeZone: string;
  todayDate: string;
  records: readonly CheckinLogRecord[];
  schedule?: Partial<CheckinScheduleConfig> | null | undefined;
  configuredChannels?: Partial<Record<CheckinChannelId, boolean>> | undefined;
}): CheckinCalendarView {
  const schedule = normalizeCheckinScheduleConfig(input.schedule);
  const recordsByDate = new Map<
    string,
    Record<CheckinChannelId, CheckinLogRecord | null>
  >();

  for (const record of input.records) {
    let bucket = recordsByDate.get(record.checkinDate);
    if (!bucket) {
      bucket = {
        hdhive: null,
        juying: null,
        quark: null,
        hdhaven: null,
        dian115: null,
        woniu: null,
        pan115: null,
      };
      recordsByDate.set(record.checkinDate, bucket);
    }
    bucket[record.channel] = record;
  }

  const dates: CheckinCalendarDay[] = [];
  for (let offset = 0; offset < input.days; offset += 1) {
    const date = shiftDateKey(input.todayDate, -offset);
    const existing = recordsByDate.get(date);
    dates.push({
      date,
      entries: {
        hdhive: existing?.hdhive ?? null,
        juying: existing?.juying ?? null,
        quark: existing?.quark ?? null,
        hdhaven: existing?.hdhaven ?? null,
        dian115: existing?.dian115 ?? null,
        woniu: existing?.woniu ?? null,
        pan115: existing?.pan115 ?? null,
      },
    });
  }

  const todayBucket = recordsByDate.get(input.todayDate);
  const channels: CheckinChannelMeta[] = CHECKIN_CHANNEL_IDS.map((channelId) => {
    const desc = CHECKIN_CHANNEL_DESCRIPTORS[channelId];
    const enabled =
      channelId === "pan115" ? false : schedule.channels[channelId] === true;
    const configured =
      channelId === "pan115"
        ? false
        : input.configuredChannels?.[channelId] ?? false;
    const todayStatus = todayBucket?.[channelId]?.status ?? null;
    return {
      id: desc.id,
      label: desc.label,
      description: desc.description,
      automationPolicy: desc.automationPolicy,
      enabled,
      configured,
      todayStatus,
      ...(desc.riskNotice ? { riskNotice: desc.riskNotice } : {}),
      ...(desc.manualExternalUrl ? { manualExternalUrl: desc.manualExternalUrl } : {}),
    };
  });

  let totalSuccessToday = 0;
  for (const channelId of CHECKIN_CHANNEL_IDS) {
    if (isCheckinSuccessStatus(todayBucket?.[channelId]?.status)) {
      totalSuccessToday += 1;
    }
  }

  let enabledCount = 0;
  for (const safeChannel of SAFE_AUTO_CHECKIN_CHANNEL_IDS) {
    if (schedule.channels[safeChannel]) {
      enabledCount += 1;
    }
  }

  const streakDaysByChannel = computeCheckinStreakDays({
    todayDate: input.todayDate,
    recordsByDate,
  });

  return {
    days: input.days,
    timeZone: input.timeZone,
    todayDate: input.todayDate,
    channels,
    dates,
    summary: {
      totalSuccessToday,
      enabledCount,
      streakDaysByChannel,
    },
  };
}

/**
 * 创建自持连接池的 PostgreSQL 签到日志仓储。
 */
export function createPostgresCheckinStore(options: {
  connectionString: string;
}): PostgresCheckinStore {
  const pool = new pg.Pool({ connectionString: options.connectionString });
  pool.on("error", () => {});
  return new PostgresCheckinStore(pool, { ownsPool: true });
}

export class PostgresCheckinStore implements CheckinStore {
  private readonly pool: CheckinQueryablePool;
  private readonly ownsPool: boolean;
  private schemaReady: Promise<void> | undefined;

  constructor(
    pool: CheckinQueryablePool,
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
        CHECKIN_SCHEMA_ADVISORY_LOCK_KEY,
      ]);
      await client.query(CHECKIN_SCHEMA_DDL);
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

  async beginCheckinAttempt(
    input: BeginCheckinAttemptInput,
  ): Promise<BeginCheckinAttemptResult> {
    const checkinDate = assertCheckinDateKey(input.checkinDate);
    const { iso: nowIso, ms: nowMs } = resolveUtcNow(input.now);
    const leaseMs = normalizePositiveMs(input.leaseMs, CHECKIN_RUNNING_LEASE_MS);
    const cooldownMs = normalizePositiveMs(
      input.cooldownMs,
      CHECKIN_SCHEDULER_RETRY_COOLDOWN_MS,
    );
    const lockScope = `checkin::${input.accountId}::${input.channel}::${checkinDate}`;

    return this.withTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lockScope]);

      const existingRes = await client.query<CheckinLogRow>(
        `SELECT * FROM checkin_logs
         WHERE account_id = $1 AND channel = $2 AND checkin_date = $3
         FOR UPDATE`,
        [input.accountId, input.channel, checkinDate],
      );
      const existing = existingRes.rows[0] ? recordFromRow(existingRes.rows[0]) : null;

      if (existing) {
        if (isCheckinSuccessStatus(existing.status)) {
          return { kind: "already_done", record: existing };
        }
        if (isRunningLeaseActive(existing, nowMs, leaseMs)) {
          return { kind: "in_progress", record: existing };
        }
        if (input.triggerSource === "scheduler") {
          if (existing.status === "skipped") {
            return { kind: "already_skipped", record: existing };
          }
          if (isSchedulerCooldownActive(existing, nowMs, cooldownMs)) {
            return { kind: "cooldown", record: existing };
          }
        }
      }

      const claimToken = randomUUID();
      const nextDetails = {
        ...stripInternalDetails(input.details),
        [INTERNAL_CLAIM_TOKEN_KEY]: claimToken,
      };
      const rowId = existing?.id ?? randomUUID();

      const upsertRes = await client.query<CheckinLogRow>(
        `INSERT INTO checkin_logs (
           id, account_id, channel, checkin_date, status, trigger_source,
           reward_summary, error_message, attempt_count, details,
           started_at, finished_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, 'running', $5,
           '', NULL, 1, $6::jsonb,
           $7, NULL, $7
         )
         ON CONFLICT (account_id, channel, checkin_date) DO UPDATE SET
           status = 'running',
           trigger_source = EXCLUDED.trigger_source,
           reward_summary = '',
           error_message = NULL,
           attempt_count = checkin_logs.attempt_count + 1,
           details = EXCLUDED.details,
           started_at = EXCLUDED.started_at,
           finished_at = NULL,
           updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          rowId,
          input.accountId,
          input.channel,
          checkinDate,
          input.triggerSource,
          JSON.stringify(nextDetails),
          nowIso,
        ],
      );

      const claimed = recordFromRow(upsertRes.rows[0]!);
      return {
        kind: "proceed",
        record: claimed,
        claimAttemptCount: claimed.attemptCount,
        claimUpdatedAt: claimed.updatedAt,
        claimToken,
      };
    });
  }

  async finishCheckinAttempt(
    input: FinishCheckinAttemptInput,
  ): Promise<CheckinLogRecord | null> {
    await this.ensureSchema();
    const checkinDate = assertCheckinDateKey(input.checkinDate);
    const { iso: nowIso } = resolveUtcNow(input.now);
    const cleanDetails = stripInternalDetails(input.details);
    const rewardSummary = (input.rewardSummary ?? "").trim();
    const sanitizedError = isCheckinSuccessStatus(input.status)
      ? null
      : sanitizeErrorMessageForStorage(input.errorMessage, input.secretsToRedact);

    const res = await this.pool.query<CheckinLogRow>(
      `UPDATE checkin_logs
       SET status = $6,
           reward_summary = $7,
           error_message = $8,
           details = $9::jsonb,
           finished_at = $10,
           updated_at = $10
       WHERE account_id = $1
         AND channel = $2
         AND checkin_date = $3
         AND status = 'running'
         AND attempt_count = $4
         AND (details->>'${INTERNAL_CLAIM_TOKEN_KEY}') = $5
       RETURNING *`,
      [
        input.accountId,
        input.channel,
        checkinDate,
        input.claimAttemptCount,
        input.claimToken,
        input.status,
        rewardSummary,
        sanitizedError,
        JSON.stringify(cleanDetails),
        nowIso,
      ],
    );

    return res.rows[0] ? recordFromRow(res.rows[0]) : null;
  }

  async confirmManualCheckin(
    input: ConfirmManualCheckinInput,
  ): Promise<ConfirmManualCheckinResult> {
    const checkinDate = assertCheckinDateKey(input.checkinDate);
    const { iso: nowIso, ms: nowMs } = resolveUtcNow(input.now);
    const leaseMs = normalizePositiveMs(input.leaseMs, CHECKIN_RUNNING_LEASE_MS);
    const lockScope = `checkin::${input.accountId}::${input.channel}::${checkinDate}`;
    const rewardSummary = (input.rewardSummary ?? "已手动打卡确认").trim() || "已手动打卡确认";
    const cleanDetails = stripInternalDetails(input.details);

    return this.withTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lockScope]);

      const existingRes = await client.query<CheckinLogRow>(
        `SELECT * FROM checkin_logs
         WHERE account_id = $1 AND channel = $2 AND checkin_date = $3
         FOR UPDATE`,
        [input.accountId, input.channel, checkinDate],
      );
      const existing = existingRes.rows[0] ? recordFromRow(existingRes.rows[0]) : null;

      if (existing) {
        if (isCheckinSuccessStatus(existing.status)) {
          return { kind: "already_done", record: existing };
        }
        if (isRunningLeaseActive(existing, nowMs, leaseMs)) {
          return { kind: "in_progress", record: existing };
        }
      }

      const rowId = existing?.id ?? randomUUID();
      const upsertRes = await client.query<CheckinLogRow>(
        `INSERT INTO checkin_logs (
           id, account_id, channel, checkin_date, status, trigger_source,
           reward_summary, error_message, attempt_count, details,
           started_at, finished_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, 'manual_confirmed', 'manual',
           $5, NULL, 1, $6::jsonb,
           $7, $7, $7
         )
         ON CONFLICT (account_id, channel, checkin_date) DO UPDATE SET
           status = 'manual_confirmed',
           trigger_source = 'manual',
           reward_summary = EXCLUDED.reward_summary,
           error_message = NULL,
           attempt_count = checkin_logs.attempt_count + 1,
           details = EXCLUDED.details,
           finished_at = EXCLUDED.finished_at,
           updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          rowId,
          input.accountId,
          input.channel,
          checkinDate,
          rewardSummary,
          JSON.stringify(cleanDetails),
          nowIso,
        ],
      );

      return {
        kind: "confirmed",
        record: recordFromRow(upsertRes.rows[0]!),
      };
    });
  }

  async getRecord(
    accountId: string,
    channel: CheckinChannelId,
    checkinDate: string,
  ): Promise<CheckinLogRecord | null> {
    await this.ensureSchema();
    const safeDate = assertCheckinDateKey(checkinDate);
    const res = await this.pool.query<CheckinLogRow>(
      `SELECT * FROM checkin_logs
       WHERE account_id = $1 AND channel = $2 AND checkin_date = $3`,
      [accountId, channel, safeDate],
    );
    return res.rows[0] ? recordFromRow(res.rows[0]) : null;
  }

  async getCheckinCalendar(
    accountId: string,
    options?: GetCheckinCalendarOptions,
  ): Promise<CheckinCalendarView> {
    await this.ensureSchema();
    const days = clampCalendarDays(options?.days);
    const timeZone = normalizeCheckinTimeZone(options?.timeZone);
    const todayDate = options?.endDate
      ? assertCheckinDateKey(options.endDate)
      : formatDateKeyInTimeZone(new Date(), timeZone);
    const lookbackStartDate = shiftDateKey(todayDate, -Math.max(days + 365, 400));

    const res = await this.pool.query<CheckinLogRow>(
      `SELECT * FROM checkin_logs
       WHERE account_id = $1
         AND checkin_date >= $2
         AND checkin_date <= $3
       ORDER BY checkin_date DESC, channel ASC`,
      [accountId, lookbackStartDate, todayDate],
    );

    return buildCalendarView({
      days,
      timeZone,
      todayDate,
      records: res.rows.map(recordFromRow),
      schedule: options?.schedule,
      configuredChannels: options?.configuredChannels,
    });
  }
}

interface InMemoryStoredRow {
  record: CheckinLogRecord;
  claimToken: string | null;
}

/**
 * 纯内存签到仓储（与 PostgresCheckinStore 拥有完全一致的状态机、CAS 令牌与时间归一化语义）。
 */
export class InMemoryCheckinStore implements CheckinStore {
  readonly rows = new Map<string, InMemoryStoredRow>();
  private readonly queues = new Map<string, Promise<unknown>>();

  private key(
    accountId: string,
    channel: CheckinChannelId,
    checkinDate: string,
  ): string {
    return `${accountId}::${channel}::${checkinDate}`;
  }

  private withRowLock<T>(lockScope: string, fn: () => T): Promise<T> {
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

  private cloneRecord(record: CheckinLogRecord): CheckinLogRecord {
    return {
      ...record,
      details: { ...record.details },
    };
  }

  async ensureSchema(): Promise<void> {
    // 内存仓储无需建表
  }

  async beginCheckinAttempt(
    input: BeginCheckinAttemptInput,
  ): Promise<BeginCheckinAttemptResult> {
    const checkinDate = assertCheckinDateKey(input.checkinDate);
    const { iso: nowIso, ms: nowMs } = resolveUtcNow(input.now);
    const leaseMs = normalizePositiveMs(input.leaseMs, CHECKIN_RUNNING_LEASE_MS);
    const cooldownMs = normalizePositiveMs(
      input.cooldownMs,
      CHECKIN_SCHEDULER_RETRY_COOLDOWN_MS,
    );
    const rowKey = this.key(input.accountId, input.channel, checkinDate);

    return this.withRowLock(rowKey, () => {
      const existing = this.rows.get(rowKey)?.record ?? null;

      if (existing) {
        if (isCheckinSuccessStatus(existing.status)) {
          return { kind: "already_done", record: this.cloneRecord(existing) };
        }
        if (isRunningLeaseActive(existing, nowMs, leaseMs)) {
          return { kind: "in_progress", record: this.cloneRecord(existing) };
        }
        if (input.triggerSource === "scheduler") {
          if (existing.status === "skipped") {
            return { kind: "already_skipped", record: this.cloneRecord(existing) };
          }
          if (isSchedulerCooldownActive(existing, nowMs, cooldownMs)) {
            return { kind: "cooldown", record: this.cloneRecord(existing) };
          }
        }
      }

      const claimToken = randomUUID();
      const nextAttemptCount = existing ? existing.attemptCount + 1 : 1;
      const nextRecord: CheckinLogRecord = {
        id: existing?.id ?? randomUUID(),
        accountId: input.accountId,
        channel: input.channel,
        checkinDate,
        status: "running",
        triggerSource: input.triggerSource,
        rewardSummary: "",
        errorMessage: null,
        attemptCount: nextAttemptCount,
        details: stripInternalDetails(input.details),
        startedAt: nowIso,
        finishedAt: null,
        updatedAt: nowIso,
      };
      this.rows.set(rowKey, {
        record: nextRecord,
        claimToken,
      });

      return {
        kind: "proceed",
        record: this.cloneRecord(nextRecord),
        claimAttemptCount: nextAttemptCount,
        claimUpdatedAt: nowIso,
        claimToken,
      };
    });
  }

  async finishCheckinAttempt(
    input: FinishCheckinAttemptInput,
  ): Promise<CheckinLogRecord | null> {
    const checkinDate = assertCheckinDateKey(input.checkinDate);
    const { iso: nowIso } = resolveUtcNow(input.now);
    const rowKey = this.key(input.accountId, input.channel, checkinDate);

    return this.withRowLock(rowKey, () => {
      const stored = this.rows.get(rowKey);
      if (!stored) {
        return null;
      }
      if (
        stored.record.status !== "running" ||
        stored.record.attemptCount !== input.claimAttemptCount ||
        stored.claimToken !== input.claimToken
      ) {
        return null;
      }

      const sanitizedError = isCheckinSuccessStatus(input.status)
        ? null
        : sanitizeErrorMessageForStorage(input.errorMessage, input.secretsToRedact);

      const updated: CheckinLogRecord = {
        ...stored.record,
        status: input.status,
        rewardSummary: (input.rewardSummary ?? "").trim(),
        errorMessage: sanitizedError,
        details: stripInternalDetails(input.details),
        finishedAt: nowIso,
        updatedAt: nowIso,
      };
      this.rows.set(rowKey, {
        record: updated,
        claimToken: null,
      });
      return this.cloneRecord(updated);
    });
  }

  async confirmManualCheckin(
    input: ConfirmManualCheckinInput,
  ): Promise<ConfirmManualCheckinResult> {
    const checkinDate = assertCheckinDateKey(input.checkinDate);
    const { iso: nowIso, ms: nowMs } = resolveUtcNow(input.now);
    const leaseMs = normalizePositiveMs(input.leaseMs, CHECKIN_RUNNING_LEASE_MS);
    const rowKey = this.key(input.accountId, input.channel, checkinDate);
    const rewardSummary = (input.rewardSummary ?? "已手动打卡确认").trim() || "已手动打卡确认";

    return this.withRowLock(rowKey, () => {
      const existing = this.rows.get(rowKey)?.record ?? null;
      if (existing) {
        if (isCheckinSuccessStatus(existing.status)) {
          return { kind: "already_done", record: this.cloneRecord(existing) };
        }
        if (isRunningLeaseActive(existing, nowMs, leaseMs)) {
          return { kind: "in_progress", record: this.cloneRecord(existing) };
        }
      }

      const updated: CheckinLogRecord = {
        id: existing?.id ?? randomUUID(),
        accountId: input.accountId,
        channel: input.channel,
        checkinDate,
        status: "manual_confirmed",
        triggerSource: "manual",
        rewardSummary,
        errorMessage: null,
        attemptCount: existing ? existing.attemptCount + 1 : 1,
        details: stripInternalDetails(input.details),
        startedAt: existing?.startedAt ?? nowIso,
        finishedAt: nowIso,
        updatedAt: nowIso,
      };
      this.rows.set(rowKey, {
        record: updated,
        claimToken: null,
      });
      return {
        kind: "confirmed",
        record: this.cloneRecord(updated),
      };
    });
  }

  async getRecord(
    accountId: string,
    channel: CheckinChannelId,
    checkinDate: string,
  ): Promise<CheckinLogRecord | null> {
    const safeDate = assertCheckinDateKey(checkinDate);
    const stored = this.rows.get(this.key(accountId, channel, safeDate));
    return stored ? this.cloneRecord(stored.record) : null;
  }

  async getCheckinCalendar(
    accountId: string,
    options?: GetCheckinCalendarOptions,
  ): Promise<CheckinCalendarView> {
    const days = clampCalendarDays(options?.days);
    const timeZone = normalizeCheckinTimeZone(options?.timeZone);
    const todayDate = options?.endDate
      ? assertCheckinDateKey(options.endDate)
      : formatDateKeyInTimeZone(new Date(), timeZone);
    const lookbackStartDate = shiftDateKey(todayDate, -Math.max(days + 365, 400));

    const matched: CheckinLogRecord[] = [];
    for (const stored of this.rows.values()) {
      const rec = stored.record;
      if (
        rec.accountId === accountId &&
        rec.checkinDate >= lookbackStartDate &&
        rec.checkinDate <= todayDate
      ) {
        matched.push(this.cloneRecord(rec));
      }
    }

    return buildCalendarView({
      days,
      timeZone,
      todayDate,
      records: matched,
      schedule: options?.schedule,
      configuredChannels: options?.configuredChannels,
    });
  }
}
