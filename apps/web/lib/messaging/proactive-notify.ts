import { getLibraryPool } from "../library-runtime";
import { redactSensitiveString } from "../system-log-redact";
import { recordSystemLog, type RecordSystemLogInput } from "../system-log-store";
import { getWorkflowRepository } from "../workflow-runtime";
import { readMessagingConnections, type MessagingConfigRepository } from "./config";
import { createFeishuTransport } from "./feishu";
import { PostgresMessagingStore } from "./store";
import { createTelegramTransport } from "./telegram";
import type { MessagingConnection, MessagingPlatform, MessagingTransport } from "./types";
import { createWeixinTransport, formatWeixinPushError, WeixinApiError } from "./weixin";

export interface ProactiveMessagingInput {
  accountId: string;
  title: string;
  text: string;
  url?: string;
}

export interface ProactiveMessagingResult {
  sent: MessagingPlatform[];
  skipped: MessagingPlatform[];
  failures: Array<{ platform: MessagingPlatform; error: string }>;
}

export interface ProactiveMessagingDeps {
  loadConnections?: (accountId: string) => Promise<readonly MessagingConnection[]>;
  loadLatestOwnerConversation?: (
    accountId: string,
    connectionId: string,
    requireReplyToken: boolean,
  ) => Promise<{ conversationId: string; replyToken: string | null } | null>;
  transportFor?: (platform: MessagingPlatform) => MessagingTransport;
  recordLog?: ((input: RecordSystemLogInput) => unknown) | undefined;
}

/** 向账号下所有已启用的 IM 消息机器人（飞书 / Telegram / 微信）主动发送通知，单渠道异常不影响其他渠道与主流程。 */
export async function sendMessagingNotifications(
  input: ProactiveMessagingInput,
  deps: ProactiveMessagingDeps = {},
): Promise<ProactiveMessagingResult> {
  const result: ProactiveMessagingResult = { sent: [], skipped: [], failures: [] };
  const loadConnections = deps.loadConnections ?? defaultLoadConnections;
  const loadOwnerConversation = deps.loadLatestOwnerConversation ?? defaultLoadOwnerConversation;
  const transportFor = deps.transportFor ?? defaultTransportFor();

  let connections: readonly MessagingConnection[];
  try {
    connections = (await loadConnections(input.accountId)).filter((connection) => connection.enabled);
  } catch (error) {
    const safeError = redactSensitiveString(error instanceof Error ? error.message : String(error));
    try {
      const recordLog = deps.recordLog ?? recordSystemLog;
      recordLog({
        level: "error",
        category: "messaging",
        source: "worker",
        action: "读取消息机器人配置失败",
        message: `读取消息机器人配置失败（${input.accountId}）：${safeError}`,
        accountId: input.accountId,
        ...(error instanceof Error && error.name ? { errorName: error.name } : {}),
      });
    } catch {
      // 系统日志写入失败不得影响主流程
    }
    return result;
  }
  if (connections.length === 0) return result;

  const lines = [input.title.trim(), input.text.trim(), input.url?.trim()].filter(Boolean);
  const fullText = lines.join("\n");

  await Promise.allSettled(
    connections.map(async (connection) => {
      try {
        if (connection.platform === "telegram") {
          const conversationId = connection.senderId.trim();
          if (!conversationId) {
            result.skipped.push("telegram");
            return;
          }
          await transportFor("telegram").send(connection, { conversationId, text: fullText });
          result.sent.push("telegram");
          return;
        }

        if (connection.platform === "feishu") {
          const latest = await loadOwnerConversation(input.accountId, connection.id, false).catch(() => null);
          const conversationId = latest?.conversationId?.trim() || connection.senderId.trim();
          if (!conversationId) {
            result.skipped.push("feishu");
            return;
          }
          await transportFor("feishu").send(connection, { conversationId, text: fullText });
          result.sent.push("feishu");
          return;
        }

        if (connection.platform === "weixin") {
          const latest = await loadOwnerConversation(input.accountId, connection.id, true).catch(() => null);
          if (!latest?.replyToken || !latest.conversationId) {
            console.log(
              `[messaging-notify] 微信机器人尚未收到过本人私聊会话，暂跳过本次主动推送 (${connection.id})`,
            );
            result.skipped.push("weixin");
            return;
          }
          await transportFor("weixin").send(connection, {
            conversationId: latest.conversationId,
            replyToken: latest.replyToken,
            text: fullText,
          });
          result.sent.push("weixin");
        }
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : String(error);
        const weixinDiag =
          connection.platform === "weixin"
            ? formatWeixinPushError(error)
            : null;
        const safeMessage = redactSensitiveString(weixinDiag ? weixinDiag.message : rawMessage);
        const contextTokenExpired = weixinDiag?.contextTokenExpired ?? false;
        result.failures.push({ platform: connection.platform, error: safeMessage });
        try {
          // 仅写入一次脱敏后的结构化系统日志，避免与全局 console.error 采集器双写两条错误记录
          const recordLog = deps.recordLog ?? recordSystemLog;
          const platformLabel =
            connection.platform === "weixin"
              ? "微信"
              : connection.platform === "feishu"
                ? "飞书"
                : "Telegram";
          const errorName = error instanceof Error && error.name ? error.name : undefined;
          const apiCodeContext: Record<string, unknown> =
            error instanceof WeixinApiError
              ? {
                  ...(error.ret !== undefined ? { ret: error.ret } : {}),
                  ...(error.errcode !== undefined ? { errcode: error.errcode } : {}),
                  ...(error.api ? { api: error.api } : {}),
                }
              : {};
          recordLog({
            level: "error",
            category: "messaging",
            source: "worker",
            action: contextTokenExpired
              ? "微信主动推送会话凭证失效"
              : `${platformLabel}主动推送失败`,
            message: contextTokenExpired ? safeMessage : `${platformLabel}主动推送失败：${safeMessage}`,
            accountId: input.accountId,
            ...(errorName ? { errorName } : {}),
            context: {
              platform: connection.platform,
              connectionId: connection.id,
              ...(contextTokenExpired ? { reason: "context_token_expired" } : {}),
              ...apiCodeContext,
            },
          });
        } catch {
          // 系统日志写入失败不得影响其他渠道与主流程
        }
      }
    }),
  );

  return result;
}

async function defaultLoadConnections(accountId: string): Promise<readonly MessagingConnection[]> {
  const repository = getWorkflowRepository();
  const configRepo: MessagingConfigRepository = {
    getAccountSetting: (acct, key) => repository.getAccountSetting(acct, key),
    setAccountSetting: (acct, key, value) => repository.setAccountSetting(acct, key, value),
    listAccounts: () => repository.listAccounts(),
    listConnectedStorages: (acct) => repository.listConnectedStorages(acct),
  };
  return readMessagingConnections(accountId, configRepo);
}

async function defaultLoadOwnerConversation(
  accountId: string,
  connectionId: string,
  requireReplyToken: boolean,
) {
  const store = new PostgresMessagingStore(getLibraryPool());
  return store.loadLatestOwnerConversation(accountId, connectionId, requireReplyToken);
}

function defaultTransportFor(): (platform: MessagingPlatform) => MessagingTransport {
  let feishu: MessagingTransport | undefined;
  let telegram: MessagingTransport | undefined;
  let weixin: MessagingTransport | undefined;
  return (platform) => {
    if (platform === "feishu") return (feishu ??= createFeishuTransport());
    if (platform === "telegram") return (telegram ??= createTelegramTransport());
    return (weixin ??= createWeixinTransport());
  };
}
