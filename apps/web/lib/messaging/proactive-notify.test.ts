import { describe, expect, it, vi } from "vitest";
import { sendMessagingNotifications } from "./proactive-notify";
import type { MessagingConnection, MessageReply } from "./types";

function makeConn(platform: MessagingConnection["platform"], overrides: Partial<MessagingConnection> = {}): MessagingConnection {
  return {
    id: `conn_${platform}`,
    accountId: "acct_default",
    platform,
    botId: `bot_${platform}`,
    enabled: true,
    senderId: platform === "telegram" ? "123456" : platform === "feishu" ? "ou_owner_1" : "wx_user_1",
    defaultStorageId: null,
    credentials: platform === "feishu" ? { appId: "app_1", appSecret: "sec_1" } : { token: "tok_1" },
    ...overrides,
  };
}

describe("proactive IM notifications", () => {
  it("delivers notifications across enabled Telegram, Feishu (open_id fallback), and Weixin (with context_token)", async () => {
    const sent: Array<{ platform: string; reply: MessageReply }> = [];
    const transportFor = (platform: string) => ({
      start: async () => undefined,
      send: async (_conn: MessagingConnection, reply: MessageReply) => {
        sent.push({ platform, reply });
      },
    });

    const result = await sendMessagingNotifications(
      { accountId: "acct_default", title: "光鸭云盘 · 库整理已完成", text: "共处理 10 个文件：成功 9 个，失败 1 个" },
      {
        loadConnections: async () => [
          makeConn("telegram"),
          makeConn("feishu"),
          makeConn("weixin"),
          makeConn("feishu", { id: "conn_feishu_off", enabled: false }),
        ],
        loadLatestOwnerConversation: async (_acct, connId, requireToken) => {
          if (connId === "conn_weixin" && requireToken) {
            return { conversationId: "wx_user_1", replyToken: "ctx_tok_99" };
          }
          return null;
        },
        transportFor,
      },
    );

    expect(result.sent.sort()).toEqual(["feishu", "telegram", "weixin"]);
    expect(result.failures).toEqual([]);
    expect(sent.find((entry) => entry.platform === "telegram")?.reply.conversationId).toBe("123456");
    expect(sent.find((entry) => entry.platform === "feishu")?.reply.conversationId).toBe("ou_owner_1");
    expect(sent.find((entry) => entry.platform === "weixin")?.reply).toMatchObject({
      conversationId: "wx_user_1",
      replyToken: "ctx_tok_99",
    });
  });

  it("skips Weixin gracefully without error when no owner inbound context token exists, and isolates transport errors", async () => {
    const warn = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await sendMessagingNotifications(
      { accountId: "acct_default", title: "通知标题", text: "通知内容" },
      {
        loadConnections: async () => [makeConn("weixin"), makeConn("telegram")],
        loadLatestOwnerConversation: async () => null,
        transportFor: (platform) => ({
          start: async () => undefined,
          send: async () => {
            if (platform === "telegram") throw new Error("tg unreachable");
          },
        }),
      },
    );
    expect(result.skipped).toEqual(["weixin"]);
    expect(result.failures).toEqual([{ platform: "telegram", error: "tg unreachable" }]);
    warn.mockRestore();
    err.mockRestore();
  });
});
