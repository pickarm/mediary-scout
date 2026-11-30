import { getLibraryPool } from "../library-runtime";
import { getWorkflowRepository } from "../workflow-runtime";
import { readMessagingConnections, type MessagingConfigRepository } from "./config";
import { createFeishuTransport } from "./feishu";
import { PostgresMessagingStore } from "./store";
import { createTelegramTransport } from "./telegram";
import type { MessagingConnection, MessagingPlatform, MessagingTransport } from "./types";
import { createWeixinTransport } from "./weixin";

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
    console.error(
      `[messaging-notify] 读取消息机器人配置失败 (${input.accountId}): ${error instanceof Error ? error.message : String(error)}`,
    );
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
        const message = error instanceof Error ? error.message : String(error);
        result.failures.push({ platform: connection.platform, error: message });
        console.error(`[messaging-notify] 推送 ${connection.platform} 失败: ${message}`);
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
