import type { Pool, PoolClient, QueryResult } from "pg";
import { describe, expect, it } from "vitest";
import {
  ASSISTANT_SCHEMA_ADVISORY_LOCK_KEY,
  AssistantSessionStore,
  InMemoryAssistantSessionPersistence,
  MAX_SUMMARY_CHARS,
  MAX_WINDOW_MESSAGES,
  PostgresAssistantSessionPersistence,
  compactConversationSummary,
} from "./session-store";

describe("助手会话存储与窗口编排（session-store）", () => {
  it("ensureSchema 应使用独立咨询锁 4_011_989_153 建表且失败后可重置重试", async () => {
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

    const persistence = new PostgresAssistantSessionPersistence(fakePool);

    await expect(persistence.ensureSchema()).rejects.toThrow("模拟建表瞬态故障");

    shouldFailDdl = false;
    await persistence.ensureSchema();
    // 再次调用应走缓存 promise，不再重复执行 DDL
    const queryCountBeforeSecondCall = executedQueries.length;
    await persistence.ensureSchema();
    expect(executedQueries.length).toBe(queryCountBeforeSecondCall);

    const lockCalls = executedQueries.filter((q) => q.sql.includes("pg_advisory_xact_lock"));
    expect(lockCalls.some((q) => q.params?.[0] === ASSISTANT_SCHEMA_ADVISORY_LOCK_KEY)).toBe(true);

    const ddlSql = executedQueries.map((q) => q.sql).join("\n");
    expect(ddlSql).toContain("CREATE TABLE IF NOT EXISTS agent_chat_sessions");
    expect(ddlSql).toContain("CREATE TABLE IF NOT EXISTS agent_chat_messages");
    expect(ddlSql).toContain("CREATE INDEX IF NOT EXISTS idx_agent_chat_messages_session_created");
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

  it("超出 16 条热消息窗口时应自动归档最早消息进 summary 并精确裁剪至 16 条", async () => {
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
    // 最早 4 条（第1、2轮）应被归档，窗口内最早应为第3轮提问
    expect(snapshot.messages[0]?.content).toBe("第3轮提问内容");
    expect(snapshot.messages[snapshot.messages.length - 1]?.content).toBe("第10轮回复内容");
    expect(snapshot.summary).toContain("第1轮提问内容");
    expect(snapshot.summary).toContain("search_media:成功");
    expect(snapshot.summary).toContain("第2轮回复内容");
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

  it("不同账号与不同渠道会话应严格隔离，且清空会话只清除目标会话", async () => {
    const store = new AssistantSessionStore({
      persistence: new InMemoryAssistantSessionPersistence(),
    });

    const keyAWeb = { accountId: "acct_a", channel: "web" as const, conversationId: "c1" };
    const keyAWx = { accountId: "acct_a", channel: "weixin" as const, conversationId: "c1" };
    const keyBWeb = { accountId: "acct_b", channel: "web" as const, conversationId: "c1" };

    await store.appendTurnMessages({ ...keyAWeb, userContent: "A-Web", assistantContent: "回复A-Web" });
    await store.appendTurnMessages({ ...keyAWx, userContent: "A-WX", assistantContent: "回复A-WX" });
    await store.appendTurnMessages({ ...keyBWeb, userContent: "B-Web", assistantContent: "回复B-Web" });

    expect((await store.listHistory(keyAWeb)).messages[0]?.content).toBe("A-Web");
    expect((await store.listHistory(keyAWx)).messages[0]?.content).toBe("A-WX");
    expect((await store.listHistory(keyBWeb)).messages[0]?.content).toBe("B-Web");

    await store.clearSession(keyAWeb);
    const cleared = await store.listHistory(keyAWeb);
    expect(cleared.sessionId).toBeNull();
    expect(cleared.summary).toBeNull();
    expect(cleared.messages).toHaveLength(0);

    // 其余会话完整保留
    expect((await store.listHistory(keyAWx)).messages).toHaveLength(2);
    expect((await store.listHistory(keyBWeb)).messages).toHaveLength(2);
  });
});
