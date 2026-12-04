import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { getLibraryDatabasePool } from "../library-database";

export type AssistantChannel = "web" | "weixin" | "feishu" | "telegram";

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

/** 与全仓已有咨询锁键错开的独立 DDL 锁号（4_011_989_141..152 已占用） */
export const ASSISTANT_SCHEMA_ADVISORY_LOCK_KEY = 4_011_989_153;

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
    created_at text NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_chat_messages_session_created
    ON agent_chat_messages (session_id, created_at);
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
    compressSummary: (prevSummary: string | null, overflow: AssistantMessageView[]) => string;
  }): Promise<AssistantSessionRecord>;
  listMessages(sessionId: string): Promise<AssistantMessageView[]>;
  clearSession(key: AssistantSessionKey): Promise<void>;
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

interface MessageRow extends QueryResultRow {
  id: string;
  session_id: string;
  account_id: string;
  role: string;
  content: string;
  tool_calls: unknown;
  created_at: string;
}

function parseChannel(raw: string): AssistantChannel {
  if (raw === "weixin" || raw === "feishu" || raw === "telegram" || raw === "web") {
    return raw;
  }
  return "web";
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

/** PostgreSQL 持久化实现（复用共享 pool，独立咨询锁建表） */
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
    compressSummary: (prevSummary: string | null, overflow: AssistantMessageView[]) => string;
  }): Promise<AssistantSessionRecord> {
    await this.ensureSchema();
    const pool = this.resolvePool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const session = await this.getOrCreateSessionWithClient(client, input.key, input.now);
      // 锁住当前会话行，确保窗口读取、归档裁剪与摘要写入在同一事务中原子完成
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
          `INSERT INTO agent_chat_messages (id, session_id, account_id, role, content, tool_calls, created_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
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

      const allRows = await client.query<MessageRow>(
        `SELECT id, session_id, account_id, role, content, tool_calls, created_at
           FROM agent_chat_messages
          WHERE session_id = $1
          ORDER BY created_at ASC, id ASC`,
        [lockedSession.id],
      );

      let nextSummary = lockedSession.summary;
      if (allRows.rows.length > input.maxWindow) {
        const overflowCount = allRows.rows.length - input.maxWindow;
        const overflowRows = allRows.rows.slice(0, overflowCount);
        const overflowViews = overflowRows.map(mapMessageRow);
        nextSummary = input.compressSummary(lockedSession.summary, overflowViews);
        const overflowIds = overflowRows.map((row) => row.id);
        await client.query(
          `DELETE FROM agent_chat_messages WHERE session_id = $1 AND id = ANY($2::text[])`,
          [lockedSession.id, overflowIds],
        );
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
      return updatedRes.rows[0] ? mapSessionRow(updatedRes.rows[0]) : { ...lockedSession, summary: nextSummary, updatedAt: input.now };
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

  async listMessages(sessionId: string): Promise<AssistantMessageView[]> {
    await this.ensureSchema();
    const pool = this.resolvePool();
    const result = await pool.query<MessageRow>(
      `SELECT id, session_id, account_id, role, content, tool_calls, created_at
         FROM agent_chat_messages
        WHERE session_id = $1
        ORDER BY created_at ASC, id ASC`,
      [sessionId],
    );
    return result.rows.map(mapMessageRow);
  }

  async clearSession(key: AssistantSessionKey): Promise<void> {
    await this.ensureSchema();
    const pool = this.resolvePool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query<{ id: string }>(
        `SELECT id
           FROM agent_chat_sessions
          WHERE account_id = $1 AND channel = $2 AND conversation_id = $3
          LIMIT 1`,
        [key.accountId, key.channel, key.conversationId],
      );
      const sessionId = existing.rows[0]?.id;
      if (sessionId) {
        await client.query(`DELETE FROM agent_chat_messages WHERE session_id = $1`, [sessionId]);
        await client.query(`DELETE FROM agent_chat_sessions WHERE id = $1`, [sessionId]);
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
}

/** 轻量内存持久化适配器（供单元测试脱离外部数据库完整验证窗口裁剪、摘要归档与隔离语义） */
export class InMemoryAssistantSessionPersistence implements AssistantSessionPersistence {
  private readonly sessions = new Map<string, AssistantSessionRecord>();
  private readonly messagesBySession = new Map<string, AssistantMessageView[]>();

  async ensureSchema(): Promise<void> {
    // 内存适配器无需 DDL
  }

  private compositeKey(key: AssistantSessionKey): string {
    return buildSessionQueueKey(key);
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
    compressSummary: (prevSummary: string | null, overflow: AssistantMessageView[]) => string;
  }): Promise<AssistantSessionRecord> {
    const ck = this.compositeKey(input.key);
    const session = await this.getOrCreateSession(input.key, input.now);
    const list = [...(this.messagesBySession.get(session.id) ?? [])];
    for (const msg of input.messages) {
      list.push({
        id: msg.id,
        role: msg.role,
        content: msg.content,
        ...(msg.toolCalls && msg.toolCalls.length > 0 ? { toolCalls: [...msg.toolCalls] } : {}),
        createdAt: msg.createdAt,
      });
    }
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

    let nextSummary = session.summary;
    if (list.length > input.maxWindow) {
      const overflowCount = list.length - input.maxWindow;
      const overflow = list.slice(0, overflowCount);
      nextSummary = input.compressSummary(session.summary, overflow);
      list.splice(0, overflowCount);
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
    return list.map((item) => ({
      ...item,
      ...(item.toolCalls ? { toolCalls: item.toolCalls.map((t) => ({ ...t })) } : {}),
    }));
  }

  async clearSession(key: AssistantSessionKey): Promise<void> {
    const ck = this.compositeKey(key);
    const existing = this.sessions.get(ck);
    if (!existing) return;
    this.messagesBySession.delete(existing.id);
    this.sessions.delete(ck);
  }
}

export interface AssistantSessionStoreOptions {
  persistence?: AssistantSessionPersistence;
  pool?: Pool;
  maxWindowMessages?: number;
  now?: () => string;
  idFactory?: () => string;
}

/** 多端统一会话编排与持久化存储 */
export class AssistantSessionStore {
  private readonly persistence: AssistantSessionPersistence;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly maxWindowMessages: number;
  private readonly now: () => string;
  private readonly idFactory: () => string;
  private lastTimestampMs = 0;

  constructor(options: AssistantSessionStoreOptions = {}) {
    this.persistence =
      options.persistence ?? new PostgresAssistantSessionPersistence(options.pool);
    this.maxWindowMessages = Math.max(2, options.maxWindowMessages ?? MAX_WINDOW_MESSAGES);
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
    await this.persistence.clearSession(key);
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
