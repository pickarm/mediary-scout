import { beforeEach, describe, expect, it, vi } from "vitest";
import { installSystemLogCapture } from "../system-log-capture";
import { querySystemLogs, resetSystemLogStoreForTest } from "../system-log-store";
import { _resetExpiredWeixinTokenCacheForTest, sendMessagingNotifications } from "./proactive-notify";
import type { MessagingConnection, MessageReply } from "./types";
import {
  WeixinApiError,
  WEIXIN_CONTEXT_TOKEN_EXPIRED_HINT,
  isWeixinContextTokenExpiredError,
} from "./weixin";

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

  beforeEach(() => {
    resetSystemLogStoreForTest({ logDir: null });
    _resetExpiredWeixinTokenCacheForTest();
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
    const logs = await querySystemLogs({ scope: "errors", category: "messaging" });
    expect(logs).toHaveLength(1);
    expect(logs[0]?.action).toBe("Telegram主动推送失败");
    warn.mockRestore();
    err.mockRestore();
  });

  it("records clear Chinese diagnosis to system error logs when Weixin returns ret=-2 / prepare failed", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await sendMessagingNotifications(
      { accountId: "acct_default", title: "通知标题", text: "通知内容" },
      {
        loadConnections: async () => [makeConn("weixin")],
        loadLatestOwnerConversation: async () => ({
          conversationId: "wx_user_1",
          replyToken: "secret_ctx_tok_never_log",
        }),
        transportFor: () => ({
          start: async () => undefined,
          send: async () => {
            throw new WeixinApiError("sendmessage", -2, undefined, "prepare failed");
          },
        }),
      },
    );

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.platform).toBe("weixin");
    const failureText = result.failures[0]?.error ?? "";
    expect(failureText).toContain(WEIXIN_CONTEXT_TOKEN_EXPIRED_HINT);
    expect(failureText.split(WEIXIN_CONTEXT_TOKEN_EXPIRED_HINT)).toHaveLength(2);
    expect(failureText).toContain("ret=-2");
    expect(failureText).toContain("prepare failed");
    expect(failureText).not.toContain("secret_ctx_tok_never_log");
    expect(errSpy).not.toHaveBeenCalled();

    const logs = await querySystemLogs({ scope: "errors", category: "messaging" });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      level: "error",
      category: "messaging",
      source: "worker",
      action: "微信主动推送会话凭证失效",
      accountId: "acct_default",
      context: {
        platform: "weixin",
        connectionId: "conn_weixin",
        reason: "context_token_expired",
        ret: -2,
        api: "sendmessage",
      },
    });
    expect(logs[0]?.message).toContain(WEIXIN_CONTEXT_TOKEN_EXPIRED_HINT);
    expect(JSON.stringify(logs[0])).not.toContain("secret_ctx_tok_never_log");
    errSpy.mockRestore();
  });

  it("diagnoses plain Error containing prepare failed or ret=-2 without misclassifying ret=-20 or getupdates", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(isWeixinContextTokenExpiredError(new WeixinApiError("sendmessage", -20, undefined, "other"))).toBe(false);
    expect(isWeixinContextTokenExpiredError(new WeixinApiError("getupdates", -2, undefined, "bad cursor"))).toBe(false);
    expect(isWeixinContextTokenExpiredError(new Error("rpc error: ret=-20"))).toBe(false);
    expect(isWeixinContextTokenExpiredError(new Error("prepare failed"))).toBe(true);
    expect(isWeixinContextTokenExpiredError(new Error("sendmessage 失败：ret=-2"))).toBe(true);

    const result = await sendMessagingNotifications(
      { accountId: "acct_default", title: "测试", text: "内容" },
      {
        loadConnections: async () => [makeConn("weixin")],
        loadLatestOwnerConversation: async () => ({
          conversationId: "wx_user_1",
          replyToken: "ctx_tok_123",
        }),
        transportFor: () => ({
          start: async () => undefined,
          send: async () => {
            throw new Error("sendmessage failed: prepare failed");
          },
        }),
      },
    );
    expect(result.failures[0]?.error).toContain(WEIXIN_CONTEXT_TOKEN_EXPIRED_HINT);

    await sendMessagingNotifications(
      { accountId: "acct_default", title: "测试", text: "内容" },
      {
        loadConnections: async () => [makeConn("weixin", { id: "conn_wx_2" })],
        loadLatestOwnerConversation: async () => ({
          conversationId: "wx_user_1",
          replyToken: "ctx_tok_456",
        }),
        transportFor: () => ({
          start: async () => undefined,
          send: async () => {
            throw new WeixinApiError("sendmessage", -20, undefined, "other error");
          },
        }),
      },
    );

    const logs = await querySystemLogs({ scope: "errors", category: "messaging" });
    expect(logs).toHaveLength(2);
    expect(logs.find((entry) => entry.context?.connectionId === "conn_weixin")?.action).toBe(
      "微信主动推送会话凭证失效",
    );
    expect(logs.find((entry) => entry.context?.connectionId === "conn_wx_2")?.action).toBe(
      "微信主动推送失败",
    );
    errSpy.mockRestore();
  });

  it("writes only ONE redacted error entry even when global system-log-capture is installed", async () => {
    const captureHost = globalThis as typeof globalThis & {
      __mediarySystemLogCapture_v1?: {
        installed: boolean;
        originalLog: typeof console.log;
        originalWarn: typeof console.warn;
        originalError: typeof console.error;
        unregisterLibrarySink?: () => void;
      };
    };
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    const prevVitest = process.env.VITEST;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevCapture = captureHost.__mediarySystemLogCapture_v1;
    delete captureHost.__mediarySystemLogCapture_v1;
    delete process.env.VITEST;
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";

    try {
      installSystemLogCapture();
      const result = await sendMessagingNotifications(
        { accountId: "acct_default", title: "测试", text: "内容" },
        {
          loadConnections: async () => [makeConn("weixin")],
          loadLatestOwnerConversation: async () => ({
            conversationId: "wx_user_1",
            replyToken: "ctx_raw_tok",
          }),
          transportFor: () => ({
            start: async () => undefined,
            send: async () => {
              throw new Error("sendmessage 失败：ret=-2 context_token=super_secret_ctx");
            },
          }),
        },
      );
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]?.error).not.toContain("super_secret_ctx");

      const logs = await querySystemLogs({ scope: "errors", category: "messaging" });
      expect(logs).toHaveLength(1);
      expect(logs[0]?.action).toBe("微信主动推送会话凭证失效");
      expect(JSON.stringify(logs[0])).not.toContain("super_secret_ctx");
    } finally {
      const installed = Reflect.get(globalThis, "__mediarySystemLogCapture_v1") as
        | { unregisterLibrarySink?: () => void }
        | undefined;
      installed?.unregisterLibrarySink?.();
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
      if (prevCapture === undefined) delete captureHost.__mediarySystemLogCapture_v1;
      else captureHost.__mediarySystemLogCapture_v1 = prevCapture;
      if (prevVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = prevVitest;
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
    }
  });

  it("circuit-breaks repeated Weixin pushes with the same expired token hash and recovers on a new token", async () => {
    const persisted = new Map<string, string>();
    let currentToken = "expired_ctx_tok_v1";
    let sendCalls = 0;

    const deps = {
      loadConnections: async () => [makeConn("weixin")],
      loadLatestOwnerConversation: async () => ({
        conversationId: "wx_user_1",
        replyToken: currentToken,
      }),
      getExpiredWeixinTokenHash: async (accountId: string, connId: string) =>
        persisted.get(`${accountId}:${connId}`) ?? null,
      setExpiredWeixinTokenHash: async (accountId: string, connId: string, tokenHash: string | null) => {
        if (tokenHash) persisted.set(`${accountId}:${connId}`, tokenHash);
        else persisted.delete(`${accountId}:${connId}`);
      },
      transportFor: () => ({
        start: async () => undefined,
        send: async (_conn: MessagingConnection, reply: MessageReply) => {
          sendCalls += 1;
          if (reply.replyToken === "expired_ctx_tok_v1") {
            throw new WeixinApiError("sendmessage", -2, undefined, "prepare failed");
          }
        },
      }),
    };

    const first = await sendMessagingNotifications({ accountId: "acct_default", title: "1", text: "a" }, deps);
    const second = await sendMessagingNotifications({ accountId: "acct_default", title: "2", text: "b" }, deps);
    const third = await sendMessagingNotifications({ accountId: "acct_default", title: "3", text: "c" }, deps);

    expect(first.failures).toHaveLength(1);
    expect(second.skipped).toEqual(["weixin"]);
    expect(second.failures).toEqual([]);
    expect(third.skipped).toEqual(["weixin"]);
    expect(third.failures).toEqual([]);
    expect(sendCalls).toBe(1);
    expect(persisted.get("acct_default:conn_weixin")).toBeTruthy();
    expect(persisted.get("acct_default:conn_weixin")).not.toContain("expired_ctx_tok_v1");

    const errorLogs = await querySystemLogs({ scope: "errors", category: "messaging" });
    expect(errorLogs).toHaveLength(1);
    expect(errorLogs[0]?.action).toBe("微信主动推送会话凭证失效");

    currentToken = "fresh_ctx_tok_v2";
    const recovered = await sendMessagingNotifications({ accountId: "acct_default", title: "4", text: "d" }, deps);
    expect(recovered.sent).toEqual(["weixin"]);
    expect(recovered.failures).toEqual([]);
    expect(sendCalls).toBe(2);
    expect(persisted.has("acct_default:conn_weixin")).toBe(false);
  });
});
