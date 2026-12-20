import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { getLibraryDatabasePool } from "../library-database";

export type AssistantChannel = "web" | "weixin" | "feishu" | "telegram";
export type AssistantChannelFilter = AssistantChannel | "all";

export interface AssistantToolReceipt {
  toolName: string;
  summary: string;
  isWrite: boolean;
  ok: boolean;
}

export interface AssistantMessageView {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolCalls?: AssistantToolReceipt[];
  createdAt: string;
}

export interface AssistantSessionRecord {
  id: string;
  accountId: string;
  channel: AssistantChannel;
  conversationId: string;
  summary: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AssistantSessionSnapshot {
  sessionId: string | null;
  summary: string | null;
  messages: AssistantMessageView[];
}

export interface AssistantSessionKey {
  accountId: string;
  channel: AssistantChannel;
  conversationId: string;
}

export interface AssistantSessionSummary {
  id: string;
  channel: AssistantChannel;
  conversationId: string;
  summary: string | null;
  messageCount: number;
  activeMessageCount: number;
  lastMessagePreview: string | null;
  lastRole: "user" | "assistant" | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListAccountSessionsOptions {
  channel?: AssistantChannelFilter;
  limit?: number;
}

export interface AssistantArchiveMessageView extends AssistantMessageView {
  sessionId: string;
  channel: AssistantChannel;
  conversationId: string;
  archived: boolean;
}

export interface ListArchiveMessagesOptions {
  channel?: AssistantChannelFilter;
  sessionId?: string;
  search?: string;
  page?: number;
  pageSize?: number;
}

export interface AssistantArchivePage {
  items: AssistantArchiveMessageView[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface AppendTurnMessagesInput extends AssistantSessionKey {
  userContent: string;
  assistantContent: string;
  toolCalls?: AssistantToolReceipt[];
}

export interface AppendSingleMessageInput extends AssistantSessionKey {
  role: "user" | "assistant";
  content: string;
  toolCalls?: AssistantToolReceipt[];
}

/** 单会话热消息窗口上限 */
export const MAX_WINDOW_MESSAGES = 16;

/** 会话压缩摘要字符上限 */
export const MAX_SUMMARY_CHARS = 2000;

/** 单会话永久归档消息上限（超出时仅温和淘汰最早的已归档记录） */
export const MAX_ARCHIVE_MESSAGES_PER_SESSION = 5000;

/** 会话列表查询默认与最大条数 */
export const DEFAULT_SESSIONS_LIMIT = 50;
export const MAX_SESSIONS_LIMIT = 200;

/** 存档分页查询默认与最大每页条数 */
export const DEFAULT_ARCHIVE_PAGE_SIZE = 30;
export const MAX_ARCHIVE_PAGE_SIZE = 100;

const MAX_PREVIEW_CHARS = 120;
const MAX_SEARCH_CHARS = 100;

/** 与全仓已有咨询锁键错开的独立 DDL 锁号（4_011_989_141..153 已占用，其中 153 为 STRM 表锁） */
export const ASSISTANT_SCHEMA_ADVISORY_LOCK_KEY = 4_011_989_154;

export const AGENT_CHAT_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS agent_chat_sessions (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    channel text NOT NULL,
    conversation_id text NOT NULL,
    summary text,
    created_at text NOT NULL,
    updated_at text NOT NULL,
    UNIQUE (account_id, channel, conversation_id)
  );
  CREATE TABLE IF NOT EXISTS agent_chat_messages (
    id text PRIMARY KEY,
    session_id text NOT NULL,
    account_id text NOT NULL,
    role text NOT NULL,
    content text NOT NULL,
    tool_calls jsonb,
    archived boolean NOT NULL DEFAULT false,
    created_at text NOT NULL
  );
  ALTER TABLE agent_chat_messages
    ADD COLUMN IF NOT EXISTS archived boolean NOT NULL DEFAULT false;
  CREATE INDEX IF NOT EXISTS idx_agent_chat_messages_session_created
    ON agent_chat_messages (session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_agent_chat_messages_account_created
    ON agent_chat_messages (account_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_agent_chat_messages_session_archived_created
    ON agent_chat_messages (session_id, archived, created_at ASC);
`;

export interface AssistantSessionPersistence {
  ensureSchema(): Promise<void>;
  getSession(key: AssistantSessionKey): Promise<AssistantSessionRecord | null>;
  getOrCreateSession(key: AssistantSessionKey, now: string): Promise<AssistantSessionRecord>;
  appendAndTrimMessages(input: {
    key: AssistantSessionKey;
    messages: Array<{
      id: string;
      role: "user" | "assistant";
      content: string;
      toolCalls?: AssistantToolReceipt[];
      createdAt: string;
    }>;
    now: string;
    maxWindow: number;
    maxArchivePerSession?: number;
    compressSummary: (prevSummary: string | null, overflow: AssistantMessageView[]) => string;
  }): Promise<AssistantSessionRecord>;
  listMessages(sessionId: string): Promise<AssistantMessageView[]>;
  clearSession(key: AssistantSessionKey, maxArchivePerSession?: number): Promise<void>;
  listAccountSessions(
    accountId: string,
    opts?: ListAccountSessionsOptions,
  ): Promise<AssistantSessionSummary[]>;
  listArchiveMessages(
    accountId: string,
    opts?: ListArchiveMessagesOptions,
  ): Promise<AssistantArchivePage>;
}

/** 构建单会话串行排队键 */
export function buildSessionQueueKey(key: AssistantSessionKey): string {
  return `${key.accountId}\0${key.channel}\0${key.conversationId}`;
}

/** 压缩超出 16 条热窗口的历史消息并合入现有摘要，控制摘要不超过 2000 字符 */
export function compactConversationSummary(
  prevSummary: string | null,
  overflowMessages: readonly AssistantMessageView[],
  maxChars: number = MAX_SUMMARY_CHARS,
): string {
  const segments: string[] = [];
  for (const msg of overflowMessages) {
    const roleLabel = msg.role === "user" ? "用户" : "助手";
    const normalizedText = msg.content.replace(/\s+/g, " ").trim().slice(0, 120);
    const toolNote =
      msg.toolCalls && msg.toolCalls.length > 0
        ? `（工具：${msg.toolCalls
            .map((t) => `${t.toolName}:${t.ok ? "成功" : "失败"}`)
            .slice(0, 3)
            .join("、")}）`
        : "";
    if (normalizedText || toolNote) {
      segments.push(`[${roleLabel}] ${normalizedText}${toolNote}`);
    }
  }

  const combined = [prevSummary?.trim(), segments.join("；")].filter(Boolean).join("\n");
  if (combined.length <= maxChars) {
    return combined;
  }

  // 超限时保留头部早期关键背景与尾部最新归档内容
  const headBudget = Math.floor(maxChars * 0.35);
  const tailBudget = maxChars - headBudget - 5;
  if (headBudget <= 0 || tailBudget <= 0) {
    return combined.slice(-maxChars);
  }
  const head = combined.slice(0, headBudget).trimEnd();
  const tail = combined.slice(-tailBudget).trimStart();
  return `${head}\n…\n${tail}`;
}

interface SessionRow extends QueryResultRow {
  id: string;
  account_id: string;
  channel: string;
  conversation_id: string;
  summary: string | null;
  created_at: string;
  updated_at: string;
}

interface SessionSummaryRow extends QueryResultRow {
  id: string;
  channel: string;
  conversation_id: string;
  summary: string | null;
  created_at: string;
  updated_at: string;
  message_count: number | string;
  active_message_count: number | string;
  last_content: string | null;
  last_role: string | null;
}

interface MessageRow extends QueryResultRow {
  id: string;
  session_id: string;
  account_id: string;
  role: string;
  content: string;
  tool_calls: unknown;
  archived?: boolean;
  created_at: string;
}

interface ArchiveMessageRow extends MessageRow {
  channel: string;
  conversation_id: string;
  archived: boolean;
}

function parseChannel(raw: string): AssistantChannel {
  if (raw === "weixin" || raw === "feishu" || raw === "telegram" || raw === "web") {
    return raw;
  }
  return "web";
}

function resolveChannelFilter(channel?: AssistantChannelFilter): AssistantChannel | null {
  if (!channel || channel === "all") return null;
  if (channel === "web" || channel === "weixin" || channel === "feishu" || channel === "telegram") {
    return channel;
  }
  return null;
}

function clampPositiveInt(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const int = Math.trunc(value);
  if (int < 1) return fallback;
  return Math.min(int, max);
}

function normalizePositiveLimit(
  value: number | undefined,
  fallback: number,
  minValue = 1,
): number {
  const safeFallback = Math.max(minValue, Math.trunc(fallback));
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return safeFallback;
  }
  const int = Math.trunc(value);
  if (int < 1) {
    return safeFallback;
  }
  return Math.max(minValue, int);
}

const VALID_CHANNEL_FILTERS = new Set<AssistantChannelFilter>([
  "all",
  "web",
  "weixin",
  "feishu",
  "telegram",
]);

/** 解析并校验渠道筛选查询参数，不合法时返回 null */
export function parseAssistantChannelFilter(raw: string | null): AssistantChannelFilter | null {
  if (raw === null || raw.trim() === "") return "all";
  const normalized = raw.trim().toLowerCase() as AssistantChannelFilter;
  return VALID_CHANNEL_FILTERS.has(normalized) ? normalized : null;
}

/** 脱敏 AI 助手接口异常日志中的密钥、令牌与数据库连接串 */
export function sanitizeAssistantApiError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, "sk-[redacted]")
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/giu, "postgres://[redacted]")
    .replace(
      /(["']?)([A-Za-z0-9_-]*?(?:api_?key|token|secret|password|cookie|authorization|credential))\1(\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"&()[\]{}]+)/giu,
      "$1$2$1$3[redacted]",
    );
}

function buildMessagePreview(content: string | null | undefined): string | null {
  if (typeof content !== "string") return null;
  const normalized = content.replace(/\s+/gu, " ").trim();
  if (!normalized) return null;
  if (normalized.length <= MAX_PREVIEW_CHARS) return normalized;
  return `${normalized.slice(0, MAX_PREVIEW_CHARS)}…`;
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/gu, (ch) => `\\${ch}`);
}

function normalizeSearchTerm(raw?: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().slice(0, MAX_SEARCH_CHARS);
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeToolCalls(raw: unknown): AssistantToolReceipt[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  const receipts: AssistantToolReceipt[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.toolName !== "string" || typeof rec.summary !== "string") continue;
    receipts.push({
      toolName: rec.toolName,
      summary: rec.summary,
      isWrite: Boolean(rec.isWrite),
      ok: Boolean(rec.ok),
    });
  }
  return receipts.length > 0 ? receipts : undefined;
}

function mapSessionRow(row: SessionRow): AssistantSessionRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    channel: parseChannel(row.channel),
    conversationId: row.conversation_id,
    summary: row.summary ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMessageRow(row: MessageRow): AssistantMessageView {
  const toolCalls = normalizeToolCalls(row.tool_calls);
  return {
    id: row.id,
    role: row.role === "assistant" ? "assistant" : "user",
    content: row.content,
    ...(toolCalls ? { toolCalls } : {}),
    createdAt: row.created_at,
  };
}

function mapArchiveMessageRow(row: ArchiveMessageRow): AssistantArchiveMessageView {
  const base = mapMessageRow(row);
  return {
    ...base,
    sessionId: row.session_id,
    channel: parseChannel(row.channel),
    conversationId: row.conversation_id,
    archived: Boolean(row.archived),
  };
}

function mapSessionSummaryRow(row: SessionSummaryRow): AssistantSessionSummary {
  const messageCount = Number(row.message_count ?? 0);
  const activeMessageCount = Number(row.active_message_count ?? 0);
  const lastRole =
    row.last_role === "assistant" ? "assistant" : row.last_role === "user" ? "user" : null;
  return {
    id: row.id,
    channel: parseChannel(row.channel),
    conversationId: row.conversation_id,
    summary: row.summary ?? null,
    messageCount: Number.isFinite(messageCount) ? messageCount : 0,
    activeMessageCount: Number.isFinite(activeMessageCount) ? activeMessageCount : 0,
    lastMessagePreview: buildMessagePreview(row.last_content),
    lastRole,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** PostgreSQL 持久化实现（复用共享 pool，独立咨询锁建表，软归档永久保留历史） */
export class PostgresAssistantSessionPersistence implements AssistantSessionPersistence {
  private schemaPromise: Promise<void> | null = null;
  private readonly resolvePool: () => Pool;

  constructor(poolOrGetter?: Pool | (() => Pool)) {
    if (typeof poolOrGetter === "function") {
      this.resolvePool = poolOrGetter;
    } else if (poolOrGetter) {
      this.resolvePool = () => poolOrGetter;
    } else {
      this.resolvePool = getLibraryDatabasePool;
    }
  }

  async ensureSchema(): Promise<void> {
    this.schemaPromise ??= this.createSchema().catch((error: unknown) => {
      this.schemaPromise = null;
      throw error;
    });
    await this.schemaPromise;
  }

  private async createSchema(): Promise<void> {
    const pool = this.resolvePool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [ASSISTANT_SCHEMA_ADVISORY_LOCK_KEY]);
      await client.query(AGENT_CHAT_SCHEMA_SQL);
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

  async getSession(key: AssistantSessionKey): Promise<AssistantSessionRecord | null> {
    await this.ensureSchema();
    const pool = this.resolvePool();
    const result = await pool.query<SessionRow>(
      `SELECT id, account_id, channel, conversation_id, summary, created_at, updated_at
         FROM agent_chat_sessions
        WHERE account_id = $1 AND channel = $2 AND conversation_id = $3
        LIMIT 1`,
      [key.accountId, key.channel, key.conversationId],
    );
    return result.rows[0] ? mapSessionRow(result.rows[0]) : null;
  }

  async getOrCreateSession(key: AssistantSessionKey, now: string): Promise<AssistantSessionRecord> {
    await this.ensureSchema();
    const pool = this.resolvePool();
    return this.getOrCreateSessionWithClient(pool, key, now);
  }

  private async getOrCreateSessionWithClient(
    client: Pool | PoolClient,
    key: AssistantSessionKey,
    now: string,
  ): Promise<AssistantSessionRecord> {
    const id = randomUUID();
    const result = await client.query<SessionRow>(
      `INSERT INTO agent_chat_sessions (id, account_id, channel, conversation_id, summary, created_at, updated_at)
       VALUES ($1, $2, $3, $4, NULL, $5, $5)
       ON CONFLICT (account_id, channel, conversation_id)
       DO UPDATE SET updated_at = agent_chat_sessions.updated_at
       RETURNING id, account_id, channel, conversation_id, summary, created_at, updated_at`,
      [id, key.accountId, key.channel, key.conversationId, now],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error("创建或读取助手会话记录失败");
    }
    return mapSessionRow(row);
  }

  /** 仅当单会话已归档消息超出上限时，温和淘汰最早的归档记录（绝不删活跃窗口消息） */
  private async pruneExcessArchivedMessages(
    client: PoolClient,
    sessionId: string,
    maxArchivePerSession: number,
  ): Promise<void> {
    const countRes = await client.query<{ archived_count: number | string }>(
      `SELECT COUNT(*)::int AS archived_count
         FROM agent_chat_messages
        WHERE session_id = $1 AND archived = true`,
      [sessionId],
    );
    const archivedCount = Number(countRes.rows[0]?.archived_count ?? 0);
    if (!Number.isFinite(archivedCount) || archivedCount <= maxArchivePerSession) {
      return;
    }
    const excess = archivedCount - maxArchivePerSession;
    await client.query(
      `DELETE FROM agent_chat_messages
        WHERE session_id = $1
          AND id IN (
            SELECT id
              FROM agent_chat_messages
             WHERE session_id = $1 AND archived = true
             ORDER BY created_at ASC, id ASC
             LIMIT $2
          )`,
      [sessionId, excess],
    );
  }

  async appendAndTrimMessages(input: {
    key: AssistantSessionKey;
    messages: Array<{
      id: string;
      role: "user" | "assistant";
      content: string;
      toolCalls?: AssistantToolReceipt[];
      createdAt: string;
    }>;
    now: string;
    maxWindow: number;
    maxArchivePerSession?: number;
    compressSummary: (prevSummary: string | null, overflow: AssistantMessageView[]) => string;
  }): Promise<AssistantSessionRecord> {
    await this.ensureSchema();
    const pool = this.resolvePool();
    const client = await pool.connect();
    const maxWindow = normalizePositiveLimit(input.maxWindow, MAX_WINDOW_MESSAGES, 1);
    const maxArchive = normalizePositiveLimit(
      input.maxArchivePerSession,
      MAX_ARCHIVE_MESSAGES_PER_SESSION,
      1,
    );
    try {
      await client.query("BEGIN");
      const session = await this.getOrCreateSessionWithClient(client, input.key, input.now);
      // 锁住当前会话行，确保窗口读取、软归档与摘要写入在同一事务中原子完成
      const lockedRes = await client.query<SessionRow>(
        `SELECT id, account_id, channel, conversation_id, summary, created_at, updated_at
           FROM agent_chat_sessions
          WHERE id = $1
          FOR UPDATE`,
        [session.id],
      );
      const lockedSession = lockedRes.rows[0] ? mapSessionRow(lockedRes.rows[0]) : session;

      for (const msg of input.messages) {
        await client.query(
          `INSERT INTO agent_chat_messages (id, session_id, account_id, role, content, tool_calls, archived, created_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, false, $7)`,
          [
            msg.id,
            lockedSession.id,
            input.key.accountId,
            msg.role,
            msg.content,
            msg.toolCalls && msg.toolCalls.length > 0 ? JSON.stringify(msg.toolCalls) : null,
            msg.createdAt,
          ],
        );
      }

      const activeRows = await client.query<MessageRow>(
        `SELECT id, session_id, account_id, role, content, tool_calls, created_at
           FROM agent_chat_messages
          WHERE session_id = $1 AND archived = false
          ORDER BY created_at ASC, id ASC`,
        [lockedSession.id],
      );

      let nextSummary = lockedSession.summary;
      if (activeRows.rows.length > maxWindow) {
        const overflowCount = activeRows.rows.length - maxWindow;
        const overflowRows = activeRows.rows.slice(0, overflowCount);
        const overflowViews = overflowRows.map(mapMessageRow);
        nextSummary = input.compressSummary(lockedSession.summary, overflowViews);
        const overflowIds = overflowRows.map((row) => row.id);
        await client.query(
          `UPDATE agent_chat_messages
              SET archived = true
            WHERE session_id = $1 AND id = ANY($2::text[])`,
          [lockedSession.id, overflowIds],
        );
        await this.pruneExcessArchivedMessages(client, lockedSession.id, maxArchive);
      }

      const updatedRes = await client.query<SessionRow>(
        `UPDATE agent_chat_sessions
            SET summary = $2,
                updated_at = $3
          WHERE id = $1
         RETURNING id, account_id, channel, conversation_id, summary, created_at, updated_at`,
        [lockedSession.id, nextSummary, input.now],
      );

      await client.query("COMMIT");
      return updatedRes.rows[0]
        ? mapSessionRow(updatedRes.rows[0])
        : { ...lockedSession, summary: nextSummary, updatedAt: input.now };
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

  /** 返回当前未归档的热窗口消息，供大模型上下文使用 */
  async listMessages(sessionId: string): Promise<AssistantMessageView[]> {
    await this.ensureSchema();
    const pool = this.resolvePool();
    const result = await pool.query<MessageRow>(
      `SELECT id, session_id, account_id, role, content, tool_calls, created_at
         FROM agent_chat_messages
        WHERE session_id = $1 AND archived = false
        ORDER BY created_at ASC, id ASC`,
      [sessionId],
    );
    return result.rows.map(mapMessageRow);
  }

  /** 软归档活跃窗口消息并置空摘要，绝不物理删除会话与历史聊天存档 */
  async clearSession(
    key: AssistantSessionKey,
    maxArchivePerSession: number = MAX_ARCHIVE_MESSAGES_PER_SESSION,
  ): Promise<void> {
    await this.ensureSchema();
    const pool = this.resolvePool();
    const client = await pool.connect();
    const maxArchive = normalizePositiveLimit(
      maxArchivePerSession,
      MAX_ARCHIVE_MESSAGES_PER_SESSION,
      1,
    );
    try {
      await client.query("BEGIN");
      const existing = await client.query<{ id: string }>(
        `SELECT id
           FROM agent_chat_sessions
          WHERE account_id = $1 AND channel = $2 AND conversation_id = $3
          FOR UPDATE`,
        [key.accountId, key.channel, key.conversationId],
      );
      const sessionId = existing.rows[0]?.id;
      if (sessionId) {
        await client.query(
          `UPDATE agent_chat_messages
              SET archived = true
            WHERE session_id = $1 AND archived = false`,
          [sessionId],
        );
        await client.query(
          `UPDATE agent_chat_sessions
              SET summary = NULL
            WHERE id = $1`,
          [sessionId],
        );
        await this.pruneExcessArchivedMessages(client, sessionId, maxArchive);
      }
      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // 保留原始异常
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async listAccountSessions(
    accountId: string,
    opts: ListAccountSessionsOptions = {},
  ): Promise<AssistantSessionSummary[]> {
    await this.ensureSchema();
    const pool = this.resolvePool();
    const channel = resolveChannelFilter(opts.channel);
    const limit = clampPositiveInt(opts.limit, DEFAULT_SESSIONS_LIMIT, MAX_SESSIONS_LIMIT);

    const conditions = ["s.account_id = $1"];
    const params: unknown[] = [accountId];
    if (channel) {
      params.push(channel);
      conditions.push(`s.channel = $${params.length}`);
    }
    params.push(limit);
    const limitParam = `$${params.length}`;

    const result = await pool.query<SessionSummaryRow>(
      `SELECT s.id,
              s.channel,
              s.conversation_id,
              s.summary,
              s.created_at,
              s.updated_at,
              COALESCE(stats.message_count, 0)::int AS message_count,
              COALESCE(stats.active_message_count, 0)::int AS active_message_count,
              last_msg.content AS last_content,
              last_msg.role AS last_role
         FROM agent_chat_sessions s
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS message_count,
                  COUNT(*) FILTER (WHERE m.archived = false)::int AS active_message_count
             FROM agent_chat_messages m
            WHERE m.session_id = s.id AND m.account_id = s.account_id
         ) stats ON true
         LEFT JOIN LATERAL (
           SELECT m.content, m.role
             FROM agent_chat_messages m
            WHERE m.session_id = s.id AND m.account_id = s.account_id
            ORDER BY m.created_at DESC, m.id DESC
            LIMIT 1
         ) last_msg ON true
        WHERE ${conditions.join(" AND ")}
        ORDER BY s.updated_at DESC, s.id DESC
        LIMIT ${limitParam}`,
      params,
    );

    return result.rows.map(mapSessionSummaryRow);
  }

  async listArchiveMessages(
    accountId: string,
    opts: ListArchiveMessagesOptions = {},
  ): Promise<AssistantArchivePage> {
    await this.ensureSchema();
    const pool = this.resolvePool();
    const channel = resolveChannelFilter(opts.channel);
    const sessionId = opts.sessionId?.trim() || null;
    const search = normalizeSearchTerm(opts.search);
    const page = clampPositiveInt(opts.page, 1, 10_000);
    const pageSize = clampPositiveInt(
      opts.pageSize,
      DEFAULT_ARCHIVE_PAGE_SIZE,
      MAX_ARCHIVE_PAGE_SIZE,
    );
    const offset = (page - 1) * pageSize;

    const conditions = ["m.account_id = $1", "s.account_id = $1"];
    const params: unknown[] = [accountId];

    if (channel) {
      params.push(channel);
      conditions.push(`s.channel = $${params.length}`);
    }
    if (sessionId) {
      params.push(sessionId);
      conditions.push(`m.session_id = $${params.length}`);
    }
    if (search) {
      params.push(`%${escapeLikePattern(search)}%`);
      const patternParam = `$${params.length}`;
      conditions.push(
        `(m.content ILIKE ${patternParam} ESCAPE '\\' OR EXISTS (
          SELECT 1
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(m.tool_calls) = 'array' THEN m.tool_calls ELSE '[]'::jsonb END
            ) AS tc
           WHERE COALESCE(tc->>'summary', '') ILIKE ${patternParam} ESCAPE '\\'
              OR COALESCE(tc->>'toolName', '') ILIKE ${patternParam} ESCAPE '\\'
        ))`,
      );
    }

    const whereClause = conditions.join(" AND ");

    const countRes = await pool.query<{ total: number | string }>(
      `SELECT COUNT(*)::int AS total
         FROM agent_chat_messages m
         JOIN agent_chat_sessions s ON s.id = m.session_id
        WHERE ${whereClause}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const dataParams = [...params, pageSize, offset];
    const limitParam = `$${dataParams.length - 1}`;
    const offsetParam = `$${dataParams.length}`;

    const rowsRes = await pool.query<ArchiveMessageRow>(
      `SELECT m.id,
              m.session_id,
              m.account_id,
              m.role,
              m.content,
              m.tool_calls,
              m.archived,
              m.created_at,
              s.channel,
              s.conversation_id
         FROM agent_chat_messages m
         JOIN agent_chat_sessions s ON s.id = m.session_id
        WHERE ${whereClause}
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT ${limitParam}
       OFFSET ${offsetParam}`,
      dataParams,
    );

    const items = rowsRes.rows.map(mapArchiveMessageRow);
    const rawTotal = Number.isFinite(total) ? Math.max(0, Math.trunc(total)) : items.length;
    const safeTotal = items.length > 0 ? Math.max(rawTotal, offset + items.length) : rawTotal;
    return {
      items,
      total: safeTotal,
      page,
      pageSize,
      hasMore: offset + items.length < safeTotal,
    };
  }
}

interface StoredMemoryMessage extends AssistantMessageView {
  sessionId: string;
  accountId: string;
  archived: boolean;
}

function cloneMessageView(item: StoredMemoryMessage): AssistantMessageView {
  return {
    id: item.id,
    role: item.role,
    content: item.content,
    ...(item.toolCalls ? { toolCalls: item.toolCalls.map((t) => ({ ...t })) } : {}),
    createdAt: item.createdAt,
  };
}

/** 轻量内存持久化适配器（供单元测试脱离外部数据库完整验证软归档、摘要压缩、分页检索与隔离语义） */
export class InMemoryAssistantSessionPersistence implements AssistantSessionPersistence {
  private readonly sessions = new Map<string, AssistantSessionRecord>();
  private readonly messagesBySession = new Map<string, StoredMemoryMessage[]>();

  async ensureSchema(): Promise<void> {
    // 内存适配器无需 DDL
  }

  private compositeKey(key: AssistantSessionKey): string {
    return buildSessionQueueKey(key);
  }

  private pruneExcessArchivedInMemory(
    list: StoredMemoryMessage[],
    maxArchivePerSession: number,
  ): StoredMemoryMessage[] {
    const archived = list
      .filter((m) => m.archived)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    if (archived.length <= maxArchivePerSession) {
      return list;
    }
    const dropIds = new Set(archived.slice(0, archived.length - maxArchivePerSession).map((m) => m.id));
    return list.filter((m) => !dropIds.has(m.id));
  }

  async getSession(key: AssistantSessionKey): Promise<AssistantSessionRecord | null> {
    const found = this.sessions.get(this.compositeKey(key));
    return found ? { ...found } : null;
  }

  async getOrCreateSession(key: AssistantSessionKey, now: string): Promise<AssistantSessionRecord> {
    const ck = this.compositeKey(key);
    const existing = this.sessions.get(ck);
    if (existing) return { ...existing };
    const created: AssistantSessionRecord = {
      id: randomUUID(),
      accountId: key.accountId,
      channel: key.channel,
      conversationId: key.conversationId,
      summary: null,
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(ck, created);
    this.messagesBySession.set(created.id, []);
    return { ...created };
  }

  async appendAndTrimMessages(input: {
    key: AssistantSessionKey;
    messages: Array<{
      id: string;
      role: "user" | "assistant";
      content: string;
      toolCalls?: AssistantToolReceipt[];
      createdAt: string;
    }>;
    now: string;
    maxWindow: number;
    maxArchivePerSession?: number;
    compressSummary: (prevSummary: string | null, overflow: AssistantMessageView[]) => string;
  }): Promise<AssistantSessionRecord> {
    const ck = this.compositeKey(input.key);
    const session = await this.getOrCreateSession(input.key, input.now);
    const maxWindow = normalizePositiveLimit(input.maxWindow, MAX_WINDOW_MESSAGES, 1);
    const maxArchive = normalizePositiveLimit(
      input.maxArchivePerSession,
      MAX_ARCHIVE_MESSAGES_PER_SESSION,
      1,
    );

    let list = [...(this.messagesBySession.get(session.id) ?? [])];
    for (const msg of input.messages) {
      list.push({
        id: msg.id,
        sessionId: session.id,
        accountId: input.key.accountId,
        role: msg.role,
        content: msg.content,
        ...(msg.toolCalls && msg.toolCalls.length > 0
          ? { toolCalls: msg.toolCalls.map((t) => ({ ...t })) }
          : {}),
        archived: false,
        createdAt: msg.createdAt,
      });
    }
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

    const active = list.filter((m) => !m.archived);
    let nextSummary = session.summary;
    if (active.length > maxWindow) {
      const overflowCount = active.length - maxWindow;
      const overflow = active.slice(0, overflowCount);
      nextSummary = input.compressSummary(
        session.summary,
        overflow.map(cloneMessageView),
      );
      const overflowIds = new Set(overflow.map((m) => m.id));
      list = list.map((m) => (overflowIds.has(m.id) ? { ...m, archived: true } : m));
      list = this.pruneExcessArchivedInMemory(list, maxArchive);
    }

    this.messagesBySession.set(session.id, list);

    const updated: AssistantSessionRecord = {
      ...session,
      summary: nextSummary,
      updatedAt: input.now,
    };
    this.sessions.set(ck, updated);
    return { ...updated };
  }

  async listMessages(sessionId: string): Promise<AssistantMessageView[]> {
    const list = this.messagesBySession.get(sessionId) ?? [];
    return list
      .filter((item) => !item.archived)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map(cloneMessageView);
  }

  async clearSession(
    key: AssistantSessionKey,
    maxArchivePerSession: number = MAX_ARCHIVE_MESSAGES_PER_SESSION,
  ): Promise<void> {
    const ck = this.compositeKey(key);
    const existing = this.sessions.get(ck);
    if (!existing) return;
    const maxArchive = normalizePositiveLimit(
      maxArchivePerSession,
      MAX_ARCHIVE_MESSAGES_PER_SESSION,
      1,
    );
    const current = this.messagesBySession.get(existing.id) ?? [];
    const archivedAll = current.map((m) => (m.archived ? m : { ...m, archived: true }));
    this.messagesBySession.set(
      existing.id,
      this.pruneExcessArchivedInMemory(archivedAll, maxArchive),
    );
    this.sessions.set(ck, { ...existing, summary: null });
  }

  async listAccountSessions(
    accountId: string,
    opts: ListAccountSessionsOptions = {},
  ): Promise<AssistantSessionSummary[]> {
    const channel = resolveChannelFilter(opts.channel);
    const limit = clampPositiveInt(opts.limit, DEFAULT_SESSIONS_LIMIT, MAX_SESSIONS_LIMIT);

    const matched = Array.from(this.sessions.values())
      .filter((s) => s.accountId === accountId && (!channel || s.channel === channel))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
      .slice(0, limit);

    return matched.map((session) => {
      const msgs = (this.messagesBySession.get(session.id) ?? []).filter(
        (m) => m.accountId === accountId,
      );
      let activeCount = 0;
      let latest: StoredMemoryMessage | null = null;
      for (const msg of msgs) {
        if (!msg.archived) activeCount += 1;
        if (
          !latest ||
          msg.createdAt.localeCompare(latest.createdAt) > 0 ||
          (msg.createdAt === latest.createdAt && msg.id.localeCompare(latest.id) > 0)
        ) {
          latest = msg;
        }
      }
      return {
        id: session.id,
        channel: session.channel,
        conversationId: session.conversationId,
        summary: session.summary,
        messageCount: msgs.length,
        activeMessageCount: activeCount,
        lastMessagePreview: buildMessagePreview(latest?.content),
        lastRole: latest ? latest.role : null,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      };
    });
  }

  async listArchiveMessages(
    accountId: string,
    opts: ListArchiveMessagesOptions = {},
  ): Promise<AssistantArchivePage> {
    const channel = resolveChannelFilter(opts.channel);
    const sessionIdFilter = opts.sessionId?.trim() || null;
    const search = normalizeSearchTerm(opts.search)?.toLowerCase() ?? null;
    const page = clampPositiveInt(opts.page, 1, 10_000);
    const pageSize = clampPositiveInt(
      opts.pageSize,
      DEFAULT_ARCHIVE_PAGE_SIZE,
      MAX_ARCHIVE_PAGE_SIZE,
    );

    const collected: AssistantArchiveMessageView[] = [];
    for (const session of this.sessions.values()) {
      if (session.accountId !== accountId) continue;
      if (channel && session.channel !== channel) continue;
      if (sessionIdFilter && session.id !== sessionIdFilter) continue;

      const msgs = this.messagesBySession.get(session.id) ?? [];
      for (const msg of msgs) {
        if (msg.accountId !== accountId) continue;
        if (search) {
          const hitContent = msg.content.toLowerCase().includes(search);
          const hitTools =
            msg.toolCalls?.some(
              (tc) =>
                tc.summary.toLowerCase().includes(search) ||
                tc.toolName.toLowerCase().includes(search),
            ) ?? false;
          if (!hitContent && !hitTools) continue;
        }
        collected.push({
          ...cloneMessageView(msg),
          sessionId: session.id,
          channel: session.channel,
          conversationId: session.conversationId,
          archived: msg.archived,
        });
      }
    }

    collected.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    const total = collected.length;
    const offset = (page - 1) * pageSize;
    const items = collected.slice(offset, offset + pageSize);
    return {
      items,
      total,
      page,
      pageSize,
      hasMore: offset + items.length < total,
    };
  }
}

export interface AssistantSessionStoreOptions {
  persistence?: AssistantSessionPersistence;
  pool?: Pool;
  maxWindowMessages?: number;
  maxArchiveMessagesPerSession?: number;
  now?: () => string;
  idFactory?: () => string;
}

/** 多端统一会话编排与持久化存储 */
export class AssistantSessionStore {
  private readonly persistence: AssistantSessionPersistence;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly maxWindowMessages: number;
  private readonly maxArchiveMessagesPerSession: number;
  private readonly now: () => string;
  private readonly idFactory: () => string;
  private lastTimestampMs = 0;

  constructor(options: AssistantSessionStoreOptions = {}) {
    this.persistence =
      options.persistence ?? new PostgresAssistantSessionPersistence(options.pool);
    this.maxWindowMessages = normalizePositiveLimit(
      options.maxWindowMessages,
      MAX_WINDOW_MESSAGES,
      2,
    );
    this.maxArchiveMessagesPerSession = normalizePositiveLimit(
      options.maxArchiveMessagesPerSession,
      MAX_ARCHIVE_MESSAGES_PER_SESSION,
      this.maxWindowMessages,
    );
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? randomUUID;
  }

  private nextTimestamp(): string {
    const parsed = Date.parse(this.now());
    const baseMs = Number.isFinite(parsed) ? parsed : Date.now();
    const nextMs = Math.max(baseMs, this.lastTimestampMs + 1);
    this.lastTimestampMs = nextMs;
    return new Date(nextMs).toISOString();
  }

  async ensureSchema(): Promise<void> {
    await this.persistence.ensureSchema();
  }

  /** 对同一 `(accountId, channel, conversationId)` 串行排队，上一回合 `finally` 释放后才执行下一回合 */
  async enqueueSessionTurn<T>(key: AssistantSessionKey, task: () => Promise<T>): Promise<T> {
    const queueKey = buildSessionQueueKey(key);
    const previous = this.queues.get(queueKey) ?? Promise.resolve();

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => gate);
    this.queues.set(queueKey, tail);

    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
      if (this.queues.get(queueKey) === tail) {
        this.queues.delete(queueKey);
      }
    }
  }

  async getOrCreateSession(key: AssistantSessionKey): Promise<AssistantSessionRecord> {
    return this.persistence.getOrCreateSession(key, this.now());
  }

  async appendMessage(input: AppendSingleMessageInput): Promise<AssistantSessionRecord> {
    const ts = this.nextTimestamp();
    return this.persistence.appendAndTrimMessages({
      key: {
        accountId: input.accountId,
        channel: input.channel,
        conversationId: input.conversationId,
      },
      messages: [
        {
          id: this.idFactory(),
          role: input.role,
          content: input.content,
          ...(input.toolCalls ? { toolCalls: input.toolCalls } : {}),
          createdAt: ts,
        },
      ],
      now: ts,
      maxWindow: this.maxWindowMessages,
      maxArchivePerSession: this.maxArchiveMessagesPerSession,
      compressSummary: (prev, overflow) => compactConversationSummary(prev, overflow),
    });
  }

  async appendTurnMessages(input: AppendTurnMessagesInput): Promise<AssistantSessionRecord> {
    const userTs = this.nextTimestamp();
    const assistantTs = this.nextTimestamp();

    return this.persistence.appendAndTrimMessages({
      key: {
        accountId: input.accountId,
        channel: input.channel,
        conversationId: input.conversationId,
      },
      messages: [
        {
          id: `${this.idFactory()}_u`,
          role: "user",
          content: input.userContent,
          createdAt: userTs,
        },
        {
          id: `${this.idFactory()}_a`,
          role: "assistant",
          content: input.assistantContent,
          ...(input.toolCalls && input.toolCalls.length > 0 ? { toolCalls: input.toolCalls } : {}),
          createdAt: assistantTs,
        },
      ],
      now: assistantTs,
      maxWindow: this.maxWindowMessages,
      maxArchivePerSession: this.maxArchiveMessagesPerSession,
      compressSummary: (prev, overflow) => compactConversationSummary(prev, overflow),
    });
  }

  async getSessionSnapshot(
    key: AssistantSessionKey & { limit?: number },
  ): Promise<AssistantSessionSnapshot> {
    const session = await this.persistence.getSession(key);
    if (!session) {
      return { sessionId: null, summary: null, messages: [] };
    }
    const allMessages = await this.persistence.listMessages(session.id);
    if (allMessages.length === 0 && !session.summary) {
      return { sessionId: null, summary: null, messages: [] };
    }
    const messages =
      typeof key.limit === "number" && key.limit > 0
        ? allMessages.slice(-Math.trunc(key.limit))
        : allMessages;
    return {
      sessionId: session.id,
      summary: session.summary,
      messages,
    };
  }

  async listHistory(
    key: AssistantSessionKey & { limit?: number },
  ): Promise<AssistantSessionSnapshot> {
    return this.getSessionSnapshot(key);
  }

  async clearSession(key: AssistantSessionKey): Promise<void> {
    await this.persistence.clearSession(key, this.maxArchiveMessagesPerSession);
  }

  async listAccountSessions(
    accountId: string,
    opts?: ListAccountSessionsOptions,
  ): Promise<AssistantSessionSummary[]> {
    return this.persistence.listAccountSessions(accountId, opts);
  }

  async listArchiveMessages(
    accountId: string,
    opts?: ListArchiveMessagesOptions,
  ): Promise<AssistantArchivePage> {
    return this.persistence.listArchiveMessages(accountId, opts);
  }
}

const DEFAULT_SESSION_STORE_KEY = Symbol.for("media-track.assistant.default-session-store");

/** 获取跨 chunk 复用的默认会话存储单例 */
export function getDefaultAssistantSessionStore(): AssistantSessionStore {
  const g = globalThis as typeof globalThis & {
    [DEFAULT_SESSION_STORE_KEY]?: AssistantSessionStore;
  };
  g[DEFAULT_SESSION_STORE_KEY] ??= new AssistantSessionStore();
  return g[DEFAULT_SESSION_STORE_KEY];
}

/** 列出指定账号在全部渠道的会话清单（按最近活跃时间倒序） */
export async function listAssistantSessions(
  input: {
    accountId: string;
    channel?: AssistantChannelFilter;
    limit?: number;
  },
  deps: { sessionStore?: AssistantSessionStore } = {},
): Promise<AssistantSessionSummary[]> {
  const store = deps.sessionStore ?? getDefaultAssistantSessionStore();
  return store.listAccountSessions(input.accountId, {
    ...(input.channel !== undefined ? { channel: input.channel } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  });
}

/** 分页查询指定账号的全渠道永久对话存档（含完整原话与工具执行回执） */
export async function listAssistantArchive(
  input: {
    accountId: string;
    channel?: AssistantChannelFilter;
    sessionId?: string;
    search?: string;
    page?: number;
    pageSize?: number;
  },
  deps: { sessionStore?: AssistantSessionStore } = {},
): Promise<AssistantArchivePage> {
  const store = deps.sessionStore ?? getDefaultAssistantSessionStore();
  return store.listArchiveMessages(input.accountId, {
    ...(input.channel !== undefined ? { channel: input.channel } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.search !== undefined ? { search: input.search } : {}),
    ...(input.page !== undefined ? { page: input.page } : {}),
    ...(input.pageSize !== undefined ? { pageSize: input.pageSize } : {}),
  });
}
