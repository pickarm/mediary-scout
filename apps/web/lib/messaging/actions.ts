"use server";

import QRCode from "qrcode";
import { getLibraryPool } from "../library-runtime";
import { getWorkflowRepository, requireAuthenticatedAccountId } from "../workflow-runtime";
import { assertNotDemo } from "../demo-mode";
import { messagingConnectionViews, readMessagingConnections, saveMessagingConnectionWithLock, type MessagingConnectionInput, type MessagingConnectionView } from "./config";
import { createFeishuTransport } from "./feishu";
import { PostgresMessagingStore } from "./store";
import { createTelegramTransport } from "./telegram";
import type { MessagingPlatform } from "./types";
import {
  beginWeixinLogin,
  createWeixinTransport,
  formatWeixinPushError,
  pollWeixinLogin,
  WeixinReloginRequiredError,
  type WeixinLoginState,
} from "./weixin";

type ConnectionActionResult = { success: boolean; message?: string; connection?: MessagingConnectionView };
const LOGIN_KEY = "messaging_weixin_login";

export async function saveMessagingConnectionAction(input: MessagingConnectionInput): Promise<ConnectionActionResult> {
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();
    const saved = await saveMessagingConnectionWithLock(accountId, input, getWorkflowRepository(), getLibraryPool());
    return { success: true, connection: messagingConnectionViews([saved])[0]! };
  } catch (error) {
    return { success: false, message: sanitizeActionError(error, input.credentials, "保存失败") };
  }
}

export async function unlinkMessagingConnectionAction(platform: MessagingPlatform): Promise<ConnectionActionResult> {
  return saveMessagingConnectionAction({ platform, enabled: false, senderId: "", defaultStorageId: null, credentials: {}, unlink: true });
}

export async function beginWeixinLoginAction(): Promise<{ success: boolean; qrcode?: string; qrcodeUrl?: string; message?: string }> {
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();
    const login = await beginWeixinLogin();
    await getWorkflowRepository().setAccountSetting(accountId, LOGIN_KEY, login.qrcode);
    return { success: true, qrcode: login.qrcode, qrcodeUrl: await QRCode.toDataURL(login.qrcodeUrl) };
  } catch (error) {
    return { success: false, message: sanitizeActionError(error, null, "获取二维码失败") };
  }
}

export async function pollWeixinLoginAction(input: { qrcode: string; pin?: string }): Promise<{ success: boolean; state?: WeixinLoginState; connection?: MessagingConnectionView; message?: string }> {
  let polledCredentials: Record<string, string> | null = null;
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();
    const repository = getWorkflowRepository();
    if ((await repository.getAccountSetting(accountId, LOGIN_KEY)) !== input.qrcode) return { success: false, message: "二维码已失效，请重新扫码" };
    const result = await pollWeixinLogin(input);
    polledCredentials = {
      ...(result.token ? { token: result.token } : {}),
      ...(result.userId ? { userId: result.userId } : {}),
    };
    if (result.state === "confirmed" && result.token && result.userId && result.botId && result.baseUrl) {
      const previous = (await readMessagingConnections(accountId, repository)).find((c) => c.platform === "weixin");
      const saved = await saveMessagingConnectionWithLock(accountId, {
        platform: "weixin", enabled: previous?.enabled ?? true, senderId: result.userId, botId: result.botId,
        defaultStorageId: previous?.defaultStorageId ?? null,
        credentials: { token: result.token, baseUrl: result.baseUrl, userId: result.userId },
      }, repository, getLibraryPool(), { pendingWeixinQr: input.qrcode });
      return { success: true, state: result.state, connection: messagingConnectionViews([saved])[0]! };
    }
    const sanitizedMessage = result.message ? sanitizeActionError(result.message, polledCredentials) : undefined;
    return { success: result.state !== "error", state: result.state, ...(sanitizedMessage ? { message: sanitizedMessage } : {}) };
  } catch (error) {
    return { success: false, message: sanitizeActionError(error, polledCredentials, "扫码状态查询失败") };
  }
}

export async function sendTestMessagingAction(
  platform: MessagingPlatform,
): Promise<{ success: boolean; message: string }> {
  let loadedCredentials: Record<string, string> | null = null;
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();
    if (platform !== "weixin" && platform !== "feishu" && platform !== "telegram") {
      return { success: false, message: "不支持的消息平台。" };
    }

    const repository = getWorkflowRepository();
    const connections = await readMessagingConnections(accountId, repository);
    const connection = connections.find((c) => c.platform === platform);
    if (!connection) {
      return { success: false, message: "尚未配置该消息机器人，请先保存设置或完成扫码绑定。" };
    }
    loadedCredentials = connection.credentials;
    if (!connection.enabled) {
      return { success: false, message: "该机器人当前处于关闭状态，请先开启并保存设置后再发送测试消息。" };
    }

    const requiredKeys =
      platform === "feishu"
        ? ["appId", "appSecret"]
        : platform === "weixin"
          ? ["token", "baseUrl", "userId"]
          : ["token"];
    if (!connection.botId || requiredKeys.some((key) => !connection.credentials[key]?.trim())) {
      return { success: false, message: "机器人凭证尚未配置完整，请先填写并保存设置。" };
    }

    const testText = "【巡影】测试消息：消息机器人通道工作正常。";

    if (platform === "telegram") {
      const conversationId = connection.senderId.trim();
      if (!conversationId) {
        return { success: false, message: "未配置本人平台 ID（目标会话），请先填写 Telegram 用户 ID 并保存。" };
      }
      await createTelegramTransport().send(connection, {
        conversationId,
        text: testText,
      });
      return { success: true, message: "测试消息已发送，请在 Telegram 私聊中查收。" };
    }

    const store = new PostgresMessagingStore(getLibraryPool());
    if (platform === "feishu") {
      const latest = await store.loadLatestOwnerConversation(accountId, connection.id, false).catch(() => null);
      const conversationId = latest?.conversationId?.trim() || connection.senderId.trim();
      if (!conversationId) {
        return {
          success: false,
          message: "未配置本人平台 ID（目标会话），请先填写飞书用户 ID 或先向机器人发送一条私聊消息。",
        };
      }
      await createFeishuTransport().send(connection, {
        conversationId,
        text: testText,
      });
      return { success: true, message: "测试消息已发送，请在飞书私聊中查收。" };
    }

    const latest = await store.loadLatestOwnerConversation(accountId, connection.id, true);
    if (!latest?.replyToken || !latest.conversationId) {
      return {
        success: false,
        message: "微信机器人尚未收到过您的私聊消息，无法获取回复令牌；请先用微信给机器人发送一句“你好”激活双向通道后再试。",
      };
    }
    await createWeixinTransport().send(connection, {
      conversationId: latest.conversationId,
      replyToken: latest.replyToken,
      text: testText,
    });
    return { success: true, message: "测试消息已发送，请在微信私聊中查收。" };
  } catch (error) {
    if (
      error instanceof WeixinReloginRequiredError ||
      (error instanceof Error && error.name === "WeixinReloginRequiredError")
    ) {
      return { success: false, message: "微信会话已过期（错误码 -14），请重新扫码登录。" };
    }
    if (error instanceof Error && error.name === "DemoReadOnlyError") {
      return { success: false, message: sanitizeActionError(error, loadedCredentials) };
    }
    const formattedError =
      platform === "weixin" ? formatWeixinPushError(error).message : error;
    const sanitized = sanitizeActionError(formattedError, loadedCredentials);
    if (sanitized.startsWith("未登录")) {
      return { success: false, message: sanitized };
    }
    return { success: false, message: `发送测试消息失败：${sanitized}` };
  }
}

const SENSITIVE_KEY_PATTERN =
  /\b(access_?token|refresh_?token|bot_?token|reply_?token|context_?token|auth_?token|api_?token|token|app_?secret|client_?secret|secret_?key|secret|password|passwd|pwd|cookie|api_?key)(["']?\s*[:=]\s*)(?:\[redacted\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"&()[\]{}]+)/gi;

function extractSensitiveCredentials(credentials: Record<string, string> | null | undefined): string[] {
  if (!credentials) return [];
  const secrets = new Set<string>();
  for (const [key, value] of Object.entries(credentials)) {
    if (typeof value !== "string") continue;
    const normalizedKey = key.toLowerCase();
    if (normalizedKey === "baseurl" || normalizedKey.endsWith("url")) continue;
    const trimmed = value.trim();
    if (trimmed.length < 4) continue;
    if (/^https?:\/\//i.test(trimmed)) continue;
    secrets.add(trimmed);
    if (value !== trimmed && value.length >= 4) {
      secrets.add(value);
    }
  }
  return [...secrets].sort((left, right) => right.length - left.length);
}

function sanitizeActionError(
  error: unknown,
  credentials: Record<string, string> | null,
  fallback?: string,
): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : fallback !== undefined
          ? fallback
          : String(error);
  let message = raw || fallback || "";
  for (const secret of extractSensitiveCredentials(credentials)) {
    message = message.split(secret).join("[redacted]");
  }
  return message
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bbot\d+:[A-Za-z0-9_-]{10,}/g, "bot[redacted]")
    .replace(SENSITIVE_KEY_PATTERN, "$1=[redacted]");
}
