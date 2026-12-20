import type { Pool, PoolClient, QueryResult } from "pg";
import { describe, expect, it } from "vitest";
import {
  ASSISTANT_SCHEMA_ADVISORY_LOCK_KEY,
  AssistantSessionStore,
  InMemoryAssistantSessionPersistence,
  MAX_ARCHIVE_MESSAGES_PER_SESSION,
  MAX_SUMMARY_CHARS,
  MAX_WINDOW_MESSAGES,
  PostgresAssistantSessionPersistence,
  compactConversationSummary,
  listAssistantArchive,
  listAssistantSessions,
} from "./session-store";

describe("助手会话存储、软归档与全渠道查询（session-store）", () => {
  it("ensureSchema 应使用独立咨询锁 4_011_989_154 建表、追加 archived 列与存档索引且失败后可重试", async () => {
    const executedQueries: Array<{ sql: string; params?: unknown[] }> = [];
    let shouldFailDdl = true;

    const fakeClient = {
      async query(sql: string, params?: unknown[]) {
        executedQueries.push(params ? { sql, params } : { sql });
        if (shouldFailDdl && sql.includes("CREATE TABLE")) {
          throw new Error("模拟建表瞬态故障");
        }
        return { rows: [], rowCount: 0 } as unknown as QueryResult;
      },
      release() {},
    } as unknown as PoolClient;

    const fakePool = {
      async connect() {
        return fakeClient;
      },
      async query() {
        return { rows: [], rowCount: 0 } as unknown as QueryResult;
      },
    } as unknown as Pool;

    expect(ASSISTANT_SCHEMA_ADVISORY_LOCK_KEY).toBe(4_011_989_154);

    const persistence = new PostgresAssistantSessionPersistence(fakePool);

    await expect(persistence.ensureSchema()).rejects.toThrow("模拟建表瞬态故障");

    shouldFailDdl = false;
    await persistence.ensureSchema();
    // 再次调用应走缓存 promise，不再重复执行 DDL
    const queryCountBeforeSecondCall = executedQueries.length;
    await persistence.ensureSchema();
    expect(executedQueries.length).toBe(queryCountBeforeSecondCall);

    const lockCalls = executedQueries.filter((q) => q.sql.includes("pg_advisory_xact_lock"));
    expect(lockCalls.some((q) => q.params?.[0] === 4_011_989_154)).toBe(true);

    const ddlSql = executedQueries.map((q) => q.sql).join("\n");
    expect(ddlSql).toContain("CREATE TABLE IF NOT EXISTS agent_chat_sessions");
    expect(ddlSql).toContain("CREATE TABLE IF NOT EXISTS agent_chat_messages");
    expect(ddlSql).toContain("archived boolean NOT NULL DEFAULT false");
    expect(ddlSql).toContain(
      "ALTER TABLE agent_chat_messages\n    ADD COLUMN IF NOT EXISTS archived boolean NOT NULL DEFAULT false;",
    );
    expect(ddlSql).toContain("idx_agent_chat_messages_account_created");
    expect(ddlSql).toContain("(account_id, created_at DESC)");
    expect(ddlSql).toContain("idx_agent_chat_messages_session_archived_created");
    expect(ddlSql).toContain("(session_id, archived, created_at ASC)");
  });

  it("PostgreSQL 持久化：溢出窗口与清空会话只做软归档 UPDATE，仅超单会话归档上限时温和淘汰", async () => {
    const executedQueries: Array<{ sql: string; params?: unknown[] }> = [];
    let archivedCountToReport = 2;

    const fakeClient = {
      async query(sql: string, params?: unknown[]) {
        executedQueries.push(params ? { sql, params } : { sql });
        if (sql.includes("INSERT INTO agent_chat_sessions")) {
          return {
            rows: [
              {
                id: "sess_pg_1",
                account_id: "acct_1",
                channel: "weixin",
                conversation_id: "wx_1",
                summary: null,
                created_at: "2026-01-01T00:00:00.000Z",
                updated_at: "2026-01-01T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          } as unknown as QueryResult;
        }
        if (sql.includes("FROM agent_chat_sessions") && sql.includes("FOR UPDATE")) {
          return {
            rows: [
              {
                id: "sess_pg_1",
                account_id: "acct_1",
                channel: "weixin",
                conversation_id: "wx_1",
                summary: null,
                created_at: "2026-01-01T00:00:00.000Z",
                updated_at: "2026-01-01T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          } as unknown as QueryResult;
        }
        if (sql.includes("FROM agent_chat_messages") && sql.includes("archived = false")) {
          return {
            rows: [
              {
                id: "m1",
                session_id: "sess_pg_1",
                account_id: "acct_1",
                role: "user",
                content: "最早一条",
                tool_calls: null,
                created_at: "2026-01-01T00:00:01.000Z",
              },
              {
                id: "m2",
                session_id: "sess_pg_1",
                account_id: "acct_1",
                role: "assistant",
                content: "第二条",
                tool_calls: null,
                created_at: "2026-01-01T00:00:02.000Z",
              },
              {
                id: "m3",
                session_id: "sess_pg_1",
                account_id: "acct_1",
                role: "user",
                content: "第三条",
                tool_calls: null,
                created_at: "2026-01-01T00:00:03.000Z",
              },
            ],
            rowCount: 3,
          } as unknown as QueryResult;
        }
        if (sql.includes("AS archived_count")) {
          return {
            rows: [{ archived_count: archivedCountToReport }],
            rowCount: 1,
          } as unknown as QueryResult;
        }
        if (sql.includes("UPDATE agent_chat_sessions") && sql.includes("RETURNING")) {
          return {
            rows: [
              {
                id: "sess_pg_1",
                account_id: "acct_1",
                channel: "weixin",
                conversation_id: "wx_1",
                summary: params?.[1] ?? null,
                created_at: "2026-01-01T00:00:00.000Z",
                updated_at: params?.[2] ?? "2026-01-01T00:00:03.000Z",
              },
            ],
            rowCount: 1,
          } as unknown as QueryResult;
        }
        return { rows: [], rowCount: 0 } as unknown as QueryResult;
      },
      release() {},
    } as unknown as PoolClient;

    const fakePool = {
      async connect() {
        return fakeClient;
      },
      async query(sql: string, params?: unknown[]) {
        executedQueries.push(params ? { sql, params } : { sql });
        if (sql.includes("AS total")) {
          return { rows: [{ total: 0 }], rowCount: 1 } as unknown as QueryResult;
        }
        return { rows: [], rowCount: 0 } as unknown as QueryResult;
      },
    } as unknown as Pool;

    const persistence = new PostgresAssistantSessionPersistence(fakePool);

    // 1. 未超归档上限时，窗口溢出只软归档 UPDATE，绝不发 DELETE
    await persistence.appendAndTrimMessages({
      key: { accountId: "acct_1", channel: "weixin", conversationId: "wx_1" },
      messages: [
        { id: "m3", role: "user", content: "第三条", createdAt: "2026-01-01T00:00:03.000Z" },
      ],
      now: "2026-01-01T00:00:03.000Z",
      maxWindow: 2,
      maxArchivePerSession: MAX_ARCHIVE_MESSAGES_PER_SESSION,
      compressSummary: (prev, overflow) => compactConversationSummary(prev, overflow),
    });

    expect(
      executedQueries.some(
        (q) =>
          q.sql.includes("UPDATE agent_chat_messages") &&
          q.sql.includes("SET archived = true") &&
          Array.isArray(q.params?.[1]) &&
          (q.params[1] as string[]).includes("m1"),
      ),
    ).toBe(true);
    expect(executedQueries.some((q) => q.sql.includes("DELETE FROM"))).toBe(false);

    // 2. listMessages 必须只查询 archived = false 的热上下文
    await persistence.listMessages("sess_pg_1");
    expect(
      executedQueries.some(
        (q) =>
          q.sql.includes("FROM agent_chat_messages") &&
          q.sql.includes("WHERE session_id = $1 AND archived = false"),
      ),
    ).toBe(true);

    // 3. clearSession 必须只软归档消息并清空 summary，绝不 DELETE 会话或消息
    executedQueries.length = 0;
    await persistence.clearSession({
      accountId: "acct_1",
      channel: "weixin",
      conversationId: "wx_1",
    });
    expect(
      executedQueries.some(
        (q) =>
          q.sql.includes("UPDATE agent_chat_messages") &&
          q.sql.includes("SET archived = true") &&
          q.sql.includes("archived = false"),
      ),
    ).toBe(true);
    expect(
      executedQueries.some(
        (q) => q.sql.includes("UPDATE agent_chat_sessions") && q.sql.includes("SET summary = NULL"),
      ),
    ).toBe(true);
    expect(executedQueries.some((q) => q.sql.includes("DELETE FROM"))).toBe(false);

    // 4. 超过单会话归档上限时，温和淘汰最早的 archived = true 记录
    executedQueries.length = 0;
    archivedCountToReport = MAX_ARCHIVE_MESSAGES_PER_SESSION + 3;
    await persistence.clearSession({
      accountId: "acct_1",
      channel: "weixin",
      conversationId: "wx_1",
    });
    expect(
      executedQueries.some(
        (q) =>
          q.sql.includes("DELETE FROM agent_chat_messages") &&
          q.sql.includes("archived = true") &&
          q.params?.[1] === 3,
      ),
    ).toBe(true);

    // 5. listArchiveMessages 必须参数化并转义 LIKE 通配符，同时双表锁定 account_id
    executedQueries.length = 0;
    await persistence.listArchiveMessages("acct_1", {
      channel: "weixin",
      sessionId: "sess_pg_1",
      search: "100%_测试\\片",
      page: 2,
      pageSize: 20,
    });
    const archiveQuery = executedQueries.find((q) => q.sql.includes("JOIN agent_chat_sessions"));
    expect(archiveQuery).toBeDefined();
    expect(archiveQuery?.sql).toContain("m.account_id = $1 AND s.account_id = $1");
    expect(archiveQuery?.params).toContain("%100\\%\\_测试\\\\片%");
    expect(archiveQuery?.sql).not.toContain("100%_测试");
  });

  it("同一会话并发回合必须严格 FIFO 串行执行，且上一回合异常不破坏后续队列", async () => {
    const store = new AssistantSessionStore({
      persistence: new InMemoryAssistantSessionPersistence(),
    });

    const events: string[] = [];
    const key = { accountId: "acct_1", channel: "web" as const, conversationId: "conv_1" };

    const t1 = store.enqueueSessionTurn(key, async () => {
      events.push("start_1");
      await new Promise((r) => setTimeout(r, 30));
      events.push("end_1");
      return "r1";
    });

    const t2 = store.enqueueSessionTurn(key, async () => {
      events.push("start_2_fail");
      await new Promise((r) => setTimeout(r, 15));
      events.push("end_2_fail");
      throw new Error("回合2异常");
    });

    const t3 = store.enqueueSessionTurn(key, async () => {
      events.push("start_3");
      events.push("end_3");
      return "r3";
    });

    // 不同会话可同时并发，不受 key 锁阻塞
    const otherSession = store.enqueueSessionTurn(
      { accountId: "acct_1", channel: "weixin", conversationId: "conv_other" },
      async () => {
        events.push("other_run");
        return "other";
      },
    );

    await expect(t1).resolves.toBe("r1");
    await expect(t2).rejects.toThrow("回合2异常");
    await expect(t3).resolves.toBe("r3");
    await expect(otherSession).resolves.toBe("other");

    const sameSessionEvents = events.filter((e) => e !== "other_run");
    expect(sameSessionEvents).toEqual([
      "start_1",
      "end_1",
      "start_2_fail",
      "end_2_fail",
      "start_3",
      "end_3",
    ]);
  });

  it("超出 16 条热消息窗口时应压缩摘要并软归档最早消息，热上下文保持 16 条且永久存档完整保留全部 20 条", async () => {
    const store = new AssistantSessionStore({
      persistence: new InMemoryAssistantSessionPersistence(),
    });
    const key = { accountId: "acct_1", channel: "web" as const, conversationId: "default" };

    // 追加 10 轮共 20 条消息
    for (let turn = 1; turn <= 10; turn += 1) {
      await store.appendTurnMessages({
        ...key,
        userContent: `第${turn}轮提问内容`,
        assistantContent: `第${turn}轮回复内容`,
        ...(turn === 1
          ? {
              toolCalls: [
                {
                  toolName: "search_media",
                  summary: "搜索了沙丘",
                  isWrite: false,
                  ok: true,
                },
              ],
            }
          : {}),
      });
    }

    const snapshot = await store.listHistory(key);
    expect(snapshot.sessionId).toBeTruthy();
    expect(snapshot.messages).toHaveLength(MAX_WINDOW_MESSAGES);
    // 最早 4 条（第1、2轮）应被软归档，热窗口内最早应为第3轮提问
    expect(snapshot.messages[0]?.content).toBe("第3轮提问内容");
    expect(snapshot.messages[snapshot.messages.length - 1]?.content).toBe("第10轮回复内容");
    expect(snapshot.summary).toContain("第1轮提问内容");
    expect(snapshot.summary).toContain("search_media:成功");
    expect(snapshot.summary).toContain("第2轮回复内容");

    // 全渠道永久存档中 20 条全部保留（含 4 条历史归档与第1轮工具回执）
    const archive = await listAssistantArchive(
      { accountId: "acct_1", page: 1, pageSize: 50 },
      { sessionStore: store },
    );
    expect(archive.total).toBe(20);
    expect(archive.items).toHaveLength(20);
    expect(archive.hasMore).toBe(false);
    expect(archive.items.filter((m) => m.archived)).toHaveLength(4);
    expect(archive.items.filter((m) => !m.archived)).toHaveLength(16);

    const firstAssistant = archive.items.find((m) => m.content === "第1轮回复内容");
    expect(firstAssistant?.archived).toBe(true);
    expect(firstAssistant?.toolCalls?.[0]).toEqual({
      toolName: "search_media",
      summary: "搜索了沙丘",
      isWrite: false,
      ok: true,
    });
  });

  it("单会话归档消息超过上限时仅温和淘汰最早已归档记录，绝不删活跃窗口消息", async () => {
    const store = new AssistantSessionStore({
      persistence: new InMemoryAssistantSessionPersistence(),
      maxWindowMessages: 4,
      maxArchiveMessagesPerSession: 4,
    });
    const key = { accountId: "acct_cap", channel: "web" as const, conversationId: "cap_1" };

    // 写入 6 轮共 12 条：活跃 4 条 + 归档 8 条 -> 淘汰最早 4 条归档，剩余 4 条归档 + 4 条活跃 = 8 条
    for (let turn = 1; turn <= 6; turn += 1) {
      await store.appendTurnMessages({
        ...key,
        userContent: `回合${turn}问`,
        assistantContent: `回合${turn}答`,
      });
    }

    const active = await store.listHistory(key);
    expect(active.messages).toHaveLength(4);
    expect(active.messages[0]?.content).toBe("回合5问");

    const archive = await store.listArchiveMessages("acct_cap", { page: 1, pageSize: 50 });
    expect(archive.total).toBe(8);
    expect(archive.items.filter((m) => !m.archived)).toHaveLength(4);
    expect(archive.items.filter((m) => m.archived)).toHaveLength(4);
    // 第1、2轮被温和淘汰，第3、4轮仍保留在归档中
    expect(archive.items.some((m) => m.content === "回合1问")).toBe(false);
    expect(archive.items.some((m) => m.content === "回合3问")).toBe(true);

    // 传入 NaN / Infinity / 负数上限时应安全回退默认常量，不穿透产生异常淘汰
    const nanStore = new AssistantSessionStore({
      persistence: new InMemoryAssistantSessionPersistence(),
      maxWindowMessages: Number.NaN,
      maxArchiveMessagesPerSession: Number.POSITIVE_INFINITY,
    });
    const nanKey = { accountId: "acct_nan", channel: "web" as const, conversationId: "nan_1" };
    await nanStore.appendTurnMessages({ ...nanKey, userContent: "问1", assistantContent: "答1" });
    await nanStore.clearSession(nanKey);
    const nanArchive = await nanStore.listArchiveMessages("acct_nan");
    expect(nanArchive.total).toBe(2);
  });

  it("摘要压缩在超长文本下应严格受控于 2000 字符上限", () => {
    const longPrev = "历史背景".repeat(450); // 1800 字
    const overflow = Array.from({ length: 8 }, (_, i) => ({
      id: `m_${i}`,
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `超长归档条目_${i}_` + "测试文本内容".repeat(20),
      createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    }));

    const compacted = compactConversationSummary(longPrev, overflow);
    expect(compacted.length).toBeLessThanOrEqual(MAX_SUMMARY_CHARS);
    expect(compacted).toContain("历史背景");
    expect(compacted).toContain("超长归档条目_7");
  });

  it("clearSession 仅软归档当前上下文并置空摘要，永久存档中依然可查且后续新对话继续累积", async () => {
    const store = new AssistantSessionStore({
      persistence: new InMemoryAssistantSessionPersistence(),
    });

    const keyAWeb = { accountId: "acct_a", channel: "web" as const, conversationId: "c1" };
    const keyAWx = { accountId: "acct_a", channel: "weixin" as const, conversationId: "c1" };
    const keyBWeb = { accountId: "acct_b", channel: "web" as const, conversationId: "c1" };

    await store.appendTurnMessages({
      ...keyAWeb,
      userContent: "A-Web 旧话题",
      assistantContent: "回复 A-Web 旧话题",
    });
    await store.appendTurnMessages({
      ...keyAWx,
      userContent: "A-WX 微信指令",
      assistantContent: "回复 A-WX",
    });
    await store.appendTurnMessages({
      ...keyBWeb,
      userContent: "B-Web 私密消息",
      assistantContent: "回复 B-Web",
    });

    await store.clearSession(keyAWeb);
    // 喂给大模型的热上下文清空（与旧契约兼容）
    const cleared = await store.listHistory(keyAWeb);
    expect(cleared.sessionId).toBeNull();
    expect(cleared.summary).toBeNull();
    expect(cleared.messages).toHaveLength(0);

    // 但永久存档与会话列表中，A-Web 的旧消息完好无损且标记为 archived = true
    const sessionsAfterClear = await listAssistantSessions(
      { accountId: "acct_a", channel: "web" },
      { sessionStore: store },
    );
    expect(sessionsAfterClear).toHaveLength(1);
    expect(sessionsAfterClear[0]?.messageCount).toBe(2);
    expect(sessionsAfterClear[0]?.activeMessageCount).toBe(0);
    expect(sessionsAfterClear[0]?.lastMessagePreview).toBe("回复 A-Web 旧话题");

    const webArchiveAfterClear = await listAssistantArchive(
      { accountId: "acct_a", channel: "web" },
      { sessionStore: store },
    );
    expect(webArchiveAfterClear.total).toBe(2);
    expect(webArchiveAfterClear.items.every((m) => m.archived)).toBe(true);

    // 清空后再发新话题，新消息为活跃上下文，旧消息仍保留在同会话存档里
    await store.appendTurnMessages({
      ...keyAWeb,
      userContent: "A-Web 新话题",
      assistantContent: "回复 A-Web 新话题",
    });
    const activeNew = await store.listHistory(keyAWeb);
    expect(activeNew.messages).toHaveLength(2);
    expect(activeNew.messages[0]?.content).toBe("A-Web 新话题");

    const allWebArchive = await listAssistantArchive(
      { accountId: "acct_a", channel: "web" },
      { sessionStore: store },
    );
    expect(allWebArchive.total).toBe(4);
    expect(allWebArchive.items.filter((m) => m.archived)).toHaveLength(2);
    expect(allWebArchive.items.filter((m) => !m.archived)).toHaveLength(2);

    // 其余会话完全不受影响
    expect((await store.listHistory(keyAWx)).messages).toHaveLength(2);
    expect((await store.listHistory(keyBWeb)).messages).toHaveLength(2);
  });

  it("全渠道会话清单与存档分页检索应支持按渠道、会话与工具回执模糊搜索，并严防跨账号越权", async () => {
    const store = new AssistantSessionStore({
      persistence: new InMemoryAssistantSessionPersistence(),
    });

    await store.appendTurnMessages({
      accountId: "acct_owner",
      channel: "web",
      conversationId: "web-default",
      userContent: "帮我查一下沙丘2为什么 Emby 看不到",
      assistantContent: "已核验四层状态，发现缺少 STRM 文件。",
      toolCalls: [
        {
          toolName: "verify_media_presence",
          summary: "115实盘存在，Emby未入库，缺少STRM",
          isWrite: false,
          ok: true,
        },
      ],
    });

    const wxSession = await store.appendTurnMessages({
      accountId: "acct_owner",
      channel: "weixin",
      conversationId: "wx_user_88",
      userContent: "给沙丘2洗版换中文字幕",
      assistantContent: "已发起洗版任务。",
      toolCalls: [
        {
          toolName: "replace_media",
          summary: "发起洗版换源任务 #901",
          isWrite: true,
          ok: true,
        },
      ],
    });

    await store.appendTurnMessages({
      accountId: "acct_owner",
      channel: "feishu",
      conversationId: "fs_chat_9",
      userContent: "查看系统日志",
      assistantContent: "未发现异常错误。",
      toolCalls: [
        {
          toolName: "inspect_system_logs",
          summary: "读取最近 50 条系统日志正常",
          isWrite: false,
          ok: true,
        },
      ],
    });

    const otherSession = await store.appendTurnMessages({
      accountId: "acct_other",
      channel: "telegram",
      conversationId: "tg_secret",
      userContent: "他人账号的沙丘2绝密对话",
      assistantContent: "他人账号回复",
    });

    // 1. 会话列表按 updatedAt DESC 排序且只含当前账号
    const allOwnerSessions = await listAssistantSessions(
      { accountId: "acct_owner", channel: "all" },
      { sessionStore: store },
    );
    expect(allOwnerSessions).toHaveLength(3);
    expect(allOwnerSessions.map((s) => s.channel)).toEqual(["feishu", "weixin", "web"]);
    expect(allOwnerSessions[0]?.lastRole).toBe("assistant");
    expect(allOwnerSessions[0]?.lastMessagePreview).toBe("未发现异常错误。");

    // 2. 按工具摘要模糊搜索应命中对应消息，且不包含他人账号
    const hitToolSummary = await listAssistantArchive(
      { accountId: "acct_owner", search: "洗版换源任务" },
      { sessionStore: store },
    );
    expect(hitToolSummary.total).toBe(1);
    expect(hitToolSummary.items[0]?.channel).toBe("weixin");
    expect(hitToolSummary.items[0]?.toolCalls?.[0]?.toolName).toBe("replace_media");

    // 3. 按关键词跨渠道搜索并分页
    const page1 = await listAssistantArchive(
      { accountId: "acct_owner", search: "沙丘2", page: 1, pageSize: 1 },
      { sessionStore: store },
    );
    expect(page1.total).toBe(2);
    expect(page1.items).toHaveLength(1);
    expect(page1.hasMore).toBe(true);

    const page2 = await listAssistantArchive(
      { accountId: "acct_owner", search: "沙丘2", page: 2, pageSize: 1 },
      { sessionStore: store },
    );
    expect(page2.items).toHaveLength(1);
    expect(page2.hasMore).toBe(false);
    expect(page2.items[0]?.id).not.toBe(page1.items[0]?.id);

    // 4. 指定本账号 sessionId 只返回该会话消息
    const bySession = await listAssistantArchive(
      { accountId: "acct_owner", sessionId: wxSession.id },
      { sessionStore: store },
    );
    expect(bySession.total).toBe(2);
    expect(bySession.items.every((m) => m.sessionId === wxSession.id)).toBe(true);

    // 5. 传入他人账号的 sessionId 必须严格返回空结果，严禁跨账号越权
    const crossAccount = await listAssistantArchive(
      { accountId: "acct_owner", sessionId: otherSession.id },
      { sessionStore: store },
    );
    expect(crossAccount.total).toBe(0);
    expect(crossAccount.items).toHaveLength(0);
  });
});
