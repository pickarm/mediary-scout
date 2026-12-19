import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessagingConfigRepository } from "./config";
const auth = vi.hoisted(() => ({
  account: "alice" as string | null,
  counter: 0,
  poll: vi.fn(),
  latestOwnerConversation: vi.fn(),
  weixinSend: vi.fn(),
  feishuSend: vi.fn(),
  telegramSend: vi.fn(),
}));
const values = new Map<string, string>();
const repository: MessagingConfigRepository = {
  getAccountSetting: async (a, k) => values.get(`${a}:${k}`) ?? null,
  setAccountSetting: async (a, k, v) => { values.set(`${a}:${k}`, v); },
  listAccounts: async () => [{ id: "alice" }, { id: "bob" }], listConnectedStorages: async () => [],
};
vi.mock("../workflow-runtime", () => ({ getWorkflowRepository: () => repository, requireAuthenticatedAccountId: async () => { if (!auth.account) throw new Error("未登录"); return auth.account; } }));
vi.mock("../library-runtime", () => ({ getLibraryPool: () => ({}) }));
vi.mock("../demo-mode", () => ({ assertNotDemo: () => undefined }));
vi.mock("./config", async (original) => {
  const config = await original<typeof import("./config")>();
  return { ...config, saveMessagingConnectionWithLock: async (account: string, input: Parameters<typeof config.saveMessagingConnection>[1], repo: MessagingConfigRepository, _pool: unknown, options?: { pendingWeixinQr: string }) => {
    if (options && await repo.getAccountSetting(account, "messaging_weixin_login") !== options.pendingWeixinQr) throw new Error("二维码已失效");
    const saved = await config.saveMessagingConnection(account, input, repo);
    if (options) await repo.setAccountSetting(account, "messaging_weixin_login", "");
    return saved;
  } };
});
vi.mock("qrcode", () => ({ default: { toDataURL: async () => "data:image/png;base64,test" } }));
vi.mock("./store", () => ({
  PostgresMessagingStore: class {
    async loadLatestOwnerConversation(accountId: string, connectionId: string, requireReplyToken: boolean) {
      return auth.latestOwnerConversation(accountId, connectionId, requireReplyToken);
    }
  },
}));
vi.mock("./feishu", () => ({
  createFeishuTransport: () => ({
    start: async () => undefined,
    send: auth.feishuSend,
  }),
}));
vi.mock("./telegram", () => ({
  createTelegramTransport: () => ({
    start: async () => undefined,
    send: auth.telegramSend,
  }),
}));
vi.mock("./weixin", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./weixin")>();
  class MockWeixinReloginRequiredError extends Error {
    readonly code = -14;
    constructor(message = "微信会话已失效，请重新扫码登录。") {
      super(message);
      this.name = "WeixinReloginRequiredError";
    }
  }
  return {
    beginWeixinLogin: async () => ({ qrcode: `qr-${++auth.counter}`, qrcodeUrl: "https://weixin.example/qr" }),
    pollWeixinLogin: auth.poll,
    createWeixinTransport: () => ({
      start: async () => undefined,
      send: auth.weixinSend,
    }),
    formatWeixinPushError: actual.formatWeixinPushError,
    isWeixinContextTokenExpiredError: actual.isWeixinContextTokenExpiredError,
    WEIXIN_CONTEXT_TOKEN_EXPIRED_HINT: actual.WEIXIN_CONTEXT_TOKEN_EXPIRED_HINT,
    WeixinReloginRequiredError: MockWeixinReloginRequiredError,
  };
});
import {
  beginWeixinLoginAction,
  pollWeixinLoginAction,
  saveMessagingConnectionAction,
  sendTestMessagingAction,
} from "./actions";
import { readMessagingConnections, saveMessagingConnection } from "./config";
import { WEIXIN_CONTEXT_TOKEN_EXPIRED_HINT, WeixinReloginRequiredError } from "./weixin";
beforeEach(() => {
  values.clear();
  vi.clearAllMocks();
  auth.account = "alice";
  auth.counter = 0;
  auth.latestOwnerConversation.mockResolvedValue(null);
  auth.weixinSend.mockResolvedValue(undefined);
  auth.feishuSend.mockResolvedValue(undefined);
  auth.telegramSend.mockResolvedValue(undefined);
});
describe("messaging authenticated server actions", () => {
  it("rejects unauthenticated configuration and QR login before writing or contacting a platform", async () => {
    auth.account = null;
    expect((await beginWeixinLoginAction()).success).toBe(false);
    expect((await saveMessagingConnectionAction({ platform: "telegram", enabled: false, senderId: "", defaultStorageId: null, credentials: {} })).success).toBe(false);
    expect(values.size).toBe(0);
  });
  it("isolates QR pending state by account and supersedes the previous QR", async () => {
    const first = await beginWeixinLoginAction();
    auth.account = "bob";
    expect((await pollWeixinLoginAction({ qrcode: first.qrcode! })).success).toBe(false);
    expect(auth.poll).not.toHaveBeenCalled();
    auth.account = "alice";
    const second = await beginWeixinLoginAction();
    expect(second.qrcode).not.toBe(first.qrcode);
    expect((await pollWeixinLoginAction({ qrcode: first.qrcode! })).success).toBe(false);
    expect(auth.poll).not.toHaveBeenCalled();
  });
  it("binds credentials on the server, enables a new bot by default and returns only a masked view", async () => {
    const login = await beginWeixinLoginAction();
    auth.poll.mockResolvedValue({ state: "confirmed", token: "weixin-test-secret", botId: "wx-bot", userId: "wx-user", baseUrl: "https://weixin.example" });
    const result = await pollWeixinLoginAction({ qrcode: login.qrcode! });
    expect(result).toMatchObject({ success: true, state: "confirmed", connection: { enabled: true, credentialSet: { token: true } } });
    expect(JSON.stringify(result)).not.toContain("weixin-test-secret");
    expect((await readMessagingConnections("alice", repository))[0]?.credentials.token).toBe("weixin-test-secret");
    expect(values.get("alice:messaging_weixin_login")).toBe("");
  });
  it("does not overwrite another account's bot on QR confirmation", async () => {
    await saveMessagingConnection("bob", { platform: "weixin", enabled: false, senderId: "bob", botId: "wx-bot", defaultStorageId: null, credentials: { token: "bobs-token" } }, repository);
    const login = await beginWeixinLoginAction();
    auth.poll.mockResolvedValue({ state: "confirmed", token: "alices-token", botId: "wx-bot", userId: "alice", baseUrl: "https://weixin.example" });
    expect(await pollWeixinLoginAction({ qrcode: login.qrcode! })).toMatchObject({ success: false, message: expect.stringContaining("其他账号") });
    expect(await readMessagingConnections("alice", repository)).toEqual([]);
    expect(values.get("alice:messaging_weixin_login")).toBe(login.qrcode);
  });
  it("rejects an old confirmation when a new QR was generated during the platform poll", async () => {
    const first = await beginWeixinLoginAction();
    let finish!: (value: unknown) => void;
    auth.poll.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const oldPoll = pollWeixinLoginAction({ qrcode: first.qrcode! });
    await vi.waitFor(() => expect(auth.poll).toHaveBeenCalled());
    const current = await beginWeixinLoginAction();
    finish({ state: "confirmed", token: "old-secret", botId: "old-bot", userId: "wx-user", baseUrl: "https://weixin.example" });
    expect(await oldPoll).toMatchObject({ success: false, message: expect.stringContaining("失效") });
    expect(values.get("alice:messaging_weixin_login")).toBe(current.qrcode);
    expect(await readMessagingConnections("alice", repository)).toEqual([]);
  });

  it("explains missing inbound reply token on Weixin test message and sends when activated", async () => {
    await saveMessagingConnection(
      "alice",
      {
        platform: "weixin",
        enabled: true,
        senderId: "wx-user",
        botId: "wx-bot",
        defaultStorageId: null,
        credentials: { token: "wx-secret", baseUrl: "https://weixin.example", userId: "wx-user" },
      },
      repository,
    );

    const unactivated = await sendTestMessagingAction("weixin");
    expect(unactivated.success).toBe(false);
    expect(unactivated.message).toContain("你好");
    expect(auth.weixinSend).not.toHaveBeenCalled();

    auth.latestOwnerConversation.mockResolvedValueOnce({
      conversationId: "wx-user",
      replyToken: "ctx-token-1",
    });
    const sent = await sendTestMessagingAction("weixin");
    expect(sent).toMatchObject({ success: true });
    expect(auth.weixinSend).toHaveBeenCalledWith(
      expect.objectContaining({ platform: "weixin" }),
      expect.objectContaining({ conversationId: "wx-user", replyToken: "ctx-token-1" }),
    );

    auth.latestOwnerConversation.mockResolvedValueOnce({
      conversationId: "wx-user",
      replyToken: "ctx-token-2",
    });
    auth.weixinSend.mockRejectedValueOnce(new WeixinReloginRequiredError());
    const expired = await sendTestMessagingAction("weixin");
    expect(expired.success).toBe(false);
    expect(expired.message).toContain("-14");
  });

  it("sends Feishu and Telegram test messages and redacts credential secrets from errors", async () => {
    await saveMessagingConnection(
      "alice",
      {
        platform: "feishu",
        enabled: true,
        senderId: "ou_alice",
        botId: "cli_app_1",
        defaultStorageId: null,
        credentials: { appId: "cli_app_1", appSecret: "feishu-secret-123" },
      },
      repository,
    );
    await saveMessagingConnection(
      "alice",
      {
        platform: "telegram",
        enabled: true,
        senderId: "998877",
        defaultStorageId: null,
        credentials: { token: "123456:tg-secret-xyz" },
      },
      repository,
    );

    const feishuOk = await sendTestMessagingAction("feishu");
    expect(feishuOk.success).toBe(true);
    expect(auth.feishuSend).toHaveBeenCalledWith(
      expect.objectContaining({ platform: "feishu" }),
      expect.objectContaining({ conversationId: "ou_alice" }),
    );

    auth.telegramSend.mockRejectedValueOnce(new Error("request failed for 123456:tg-secret-xyz"));
    const tgFail = await sendTestMessagingAction("telegram");
    expect(tgFail.success).toBe(false);
    expect(tgFail.message).toContain("[redacted]");
    expect(tgFail.message).not.toContain("tg-secret-xyz");
  });

  it("redacts overlapping prefix credentials, kv parameters, and all action catch branches without corrupting baseUrl or error codes", async () => {
    await saveMessagingConnection(
      "alice",
      {
        platform: "weixin",
        enabled: true,
        senderId: "wx_user",
        botId: "wx-bot-prefix",
        defaultStorageId: null,
        credentials: {
          shortFlag: "1",
          userId: "wx_user",
          token: "wx_user_real_secret_token_999",
          baseUrl: "https://ilinkai.weixin.qq.com",
        },
      },
      repository,
    );
    auth.latestOwnerConversation.mockResolvedValueOnce({
      conversationId: "wx_user",
      replyToken: "ctx-token-prefix",
    });
    auth.weixinSend.mockRejectedValueOnce(
      new Error(
        "auth failed (-14) for wx_user_real_secret_token_999 at https://ilinkai.weixin.qq.com token=inline_raw_secret appSecret=feishu_sec_888",
      ),
    );
    const wxFail = await sendTestMessagingAction("weixin");
    expect(wxFail.success).toBe(false);
    expect(wxFail.message).toContain("[redacted]");
    expect(wxFail.message).toContain("https://ilinkai.weixin.qq.com");
    expect(wxFail.message).toContain("-14");
    expect(wxFail.message).toContain("token=[redacted]");
    expect(wxFail.message).toContain("appSecret=[redacted]");
    expect(wxFail.message).not.toContain("_real_secret_token_999");
    expect(wxFail.message).not.toContain("inline_raw_secret");
    expect(wxFail.message).not.toContain("feishu_sec_888");

    // 验证 saveMessagingConnectionAction / beginWeixinLoginAction / pollWeixinLoginAction 异常分支同样经过脱敏
    const getSettingSpy = vi
      .spyOn(repository, "getAccountSetting")
      .mockRejectedValueOnce(
        new Error(
          "db failed for cli_app_x_full_secret_777 with appSecret=feishu_sec_999 secret: raw_sec_123 password=\"p@ss\"",
        ),
      );
    const saveError = await saveMessagingConnectionAction({
      platform: "feishu",
      enabled: true,
      senderId: "ou_alice",
      defaultStorageId: null,
      credentials: { appId: "cli_app_x", appSecret: "cli_app_x_full_secret_777" },
    });
    expect(saveError.success).toBe(false);
    expect(saveError.message).toContain("for [redacted]");
    expect(saveError.message).toContain("appSecret=[redacted]");
    expect(saveError.message).toContain("secret=[redacted]");
    expect(saveError.message).toContain("password=[redacted]");
    expect(saveError.message).not.toContain("_full_secret_777");
    expect(saveError.message).not.toContain("feishu_sec_999");
    expect(saveError.message).not.toContain("raw_sec_123");
    expect(saveError.message).not.toContain("p@ss");
    getSettingSpy.mockRestore();

    const setSettingSpy = vi
      .spyOn(repository, "setAccountSetting")
      .mockRejectedValueOnce(new Error("qr write failed botToken=wx_bot_secret_abc"));
    const beginError = await beginWeixinLoginAction();
    expect(beginError.success).toBe(false);
    expect(beginError.message).toContain("botToken=[redacted]");
    expect(beginError.message).not.toContain("wx_bot_secret_abc");
    setSettingSpy.mockRestore();

    const login = await beginWeixinLoginAction();
    auth.poll.mockRejectedValueOnce(
      new Error("qr poll failed token=qr_tok_secret cookie='sid=abc'"),
    );
    const pollError = await pollWeixinLoginAction({ qrcode: login.qrcode! });
    expect(pollError.success).toBe(false);
    expect(pollError.message).toContain("token=[redacted]");
    expect(pollError.message).toContain("cookie=[redacted]");
    expect(pollError.message).not.toContain("qr_tok_secret");
    expect(pollError.message).not.toContain("sid=abc");
  });

  it("formats non-WeixinApiError ret=-2 and prepare_failed with Chinese diagnosis while redacting secrets", async () => {
    await saveMessagingConnection(
      "alice",
      {
        platform: "weixin",
        enabled: true,
        senderId: "wx_user",
        botId: "wx-bot-diag",
        defaultStorageId: null,
        credentials: {
          userId: "wx_user",
          token: "wx_secret_diag_tok",
          baseUrl: "https://ilinkai.weixin.qq.com",
        },
      },
      repository,
    );
    auth.latestOwnerConversation.mockResolvedValueOnce({
      conversationId: "wx_user",
      replyToken: "ctx_diag_1",
    });
    auth.weixinSend.mockRejectedValueOnce(new Error("sendmessage failed: ret: -2 context_token=raw_ctx_val"));
    const res1 = await sendTestMessagingAction("weixin");
    expect(res1.success).toBe(false);
    expect(res1.message).toContain(WEIXIN_CONTEXT_TOKEN_EXPIRED_HINT);
    expect(res1.message).not.toContain("raw_ctx_val");

    auth.latestOwnerConversation.mockResolvedValueOnce({
      conversationId: "wx_user",
      replyToken: "ctx_diag_2",
    });
    auth.weixinSend.mockRejectedValueOnce(new Error("prepare_failed with wx_secret_diag_tok"));
    const res2 = await sendTestMessagingAction("weixin");
    expect(res2.success).toBe(false);
    expect(res2.message).toContain(WEIXIN_CONTEXT_TOKEN_EXPIRED_HINT);
    expect(res2.message).not.toContain("wx_secret_diag_tok");
  });
});
