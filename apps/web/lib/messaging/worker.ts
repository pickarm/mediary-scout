import { createHash } from "node:crypto";
import type { Pool } from "pg";
import {
  brandOfUrl,
  type NotificationEvent,
  type PersistedWorkflowRunSnapshot,
  type WorkflowStatus,
} from "@media-track/workflow";
import {
  clearAssistantSession,
  runAssistantTurn,
  type AssistantChannel,
  type RunAssistantTurnInput,
  type RunAssistantTurnResult,
} from "../assistant";
import { isDemoMode } from "../demo-mode";
import { getLibraryPool } from "../library-runtime";
import { isUpdateHoldActive, whileInFlight } from "../update-hold";
import { getWorkflowRepository } from "../workflow-runtime";
import {
  createMessagingApplication,
  messagingPhaseLabel,
} from "./application";
import {
  MessagingCommandProcessor,
  type MessagingCommandPorts,
  type MessagingEnqueueInput,
} from "./commands";
import { readMessagingConnections } from "./config";
import { createFeishuTransport } from "./feishu";
import {
  extractResourceLink,
  processLinkImport,
  type LinkImportOutcome,
} from "./link-import";
import { createLinkImportDependencies } from "./link-runtime";
import {
  PostgresMessagingStore,
  type MessagingJob,
  type MessagingJobPhase,
} from "./store";
import { createTelegramTransport } from "./telegram";
import type {
  InboundMessage,
  MessageReply,
  MessagingConnection,
  MessagingPlatform,
  MessagingSink,
  MessagingTransport,
} from "./types";
import { createWeixinTransport, WeixinReloginRequiredError } from "./weixin";

const DEFAULT_POLL_MS = 2_000;
const DIRECT_PHASES: readonly MessagingJobPhase[] = [
  "direct_pending",
  "queued",
  "submitted",
  "transferring",
  "verifying",
  "identifying",
  "organizing",
];

export interface RecoverableMessagingJobRef {
  accountId: string;
  id: string;
}

export interface MessagingWorkerRuntime {
  store: PostgresMessagingStore;
  commandProcessor: Pick<MessagingCommandProcessor, "handle">;
  application: Pick<MessagingCommandPorts, "enqueue">;
  loadConnections(): Promise<readonly MessagingConnection[]>;
  transportFor(connection: MessagingConnection): MessagingTransport;
  getWorkflowRunSnapshot(
    workflowRunId: string,
    accountId: string,
  ): Promise<PersistedWorkflowRunSnapshot | null>;
  listRecoverableJobIds(): Promise<readonly RecoverableMessagingJobRef[]>;
  processDirectLink(
    job: MessagingJob,
    connection: MessagingConnection,
    store: PostgresMessagingStore,
  ): Promise<LinkImportOutcome>;
  isUpdateHoldActive(): boolean;
  whileInFlight<T>(work: () => Promise<T>): Promise<T>;
  now(): string;
  appendNotification?(input: {
    accountId: string;
    connectedStorageId?: string | null;
    notification: NotificationEvent;
  }): Promise<boolean>;
  runAssistantTurn?(
    input: RunAssistantTurnInput,
  ): Promise<RunAssistantTurnResult>;
  clearAssistantSession?(input: {
    accountId: string;
    channel: AssistantChannel;
    conversationId: string;
  }): Promise<void>;
}

export interface MessagingWorker {
  tick(): Promise<void>;
  stop(): void;
}

export interface StartMessagingWorkerOptions {
  pollMs?: number;
  runtimeFactory?: () => Promise<MessagingWorkerRuntime>;
}

export type MessagingConnectionHealth = {
  accountId: string;
  connectionId: string;
  platform: MessagingPlatform;
  status: "running" | "error" | "relogin_required" | "stopped";
  lastHeartbeatAt?: string;
  lastMessageAt?: string;
  lastError?: string;
  pausedUntilRelogin: boolean;
};

interface ActiveReceiver {
  controller: AbortController;
  signature: string;
  transport: MessagingTransport;
}

const HEALTH_STORE_KEY = Symbol.for("media-track.messaging.connection-health");

function getHealthStore(): Map<string, MessagingConnectionHealth> {
  const globalStore = globalThis as typeof globalThis & {
    [HEALTH_STORE_KEY]?: Map<string, MessagingConnectionHealth>;
  };
  globalStore[HEALTH_STORE_KEY] ??= new Map<string, MessagingConnectionHealth>();
  return globalStore[HEALTH_STORE_KEY];
}

function healthStoreKey(accountId: string, connectionId: string): string {
  return `${accountId}\u0000${connectionId}`;
}

export function getMessagingConnectionHealthList(accountId: string): MessagingConnectionHealth[] {
  const list: MessagingConnectionHealth[] = [];
  for (const item of getHealthStore().values()) {
    if (item.accountId === accountId) {
      list.push({ ...item });
    }
  }
  return list;
}

export function getMessagingConnectionHealth(
  accountId: string,
  connectionId: string,
): MessagingConnectionHealth | null {
  const found = getHealthStore().get(healthStoreKey(accountId, connectionId));
  return found ? { ...found } : null;
}

let workerStarted = false;
let stopStartedWorker: (() => void) | null = null;

/**
 * Start the single in-process messaging loop. Next instrumentation may call this
 * more than once; only one receiver and processing loop exists per process.
 */
export function startMessagingWorker(options: StartMessagingWorkerOptions = {}): void {
  if (
    workerStarted ||
    process.env.MEDIA_TRACK_INPROCESS_WORKER === "0" ||
    process.env.MEDIA_TRACK_REHEARSAL === "1" ||
    isDemoMode()
  ) {
    return;
  }

  workerStarted = true;
  const pollMs = Math.max(100, Math.trunc(options.pollMs ?? DEFAULT_POLL_MS));
  const runtimeFactory = options.runtimeFactory ?? createDefaultRuntime;
  let runtimePromise: Promise<MessagingWorkerRuntime> | null = null;
  let worker: MessagingWorker | null = null;
  let stopped = false;

  console.log(`[messaging-worker] 消息机器人后台进程已启动，轮询间隔 ${pollMs}ms`);

  const tick = async (): Promise<void> => {
    if (stopped || isUpdateHoldActive(Date.now())) return;
    try {
      runtimePromise ??= runtimeFactory();
      const runtime = await runtimePromise;
      worker ??= createMessagingWorker(runtime, { pollMs });
      await worker.tick();
    } catch (error) {
      if (!worker) runtimePromise = null;
      // Keep polling after a transient database or network failure. Never include
      // connection objects in worker logs; they contain platform credentials.
      const errorType = error instanceof Error ? error.name : typeof error;
      console.error(
        `[messaging-worker] 后台轮询周期执行失败（类型=${errorType}）：${safeErrorMessage(error, null)}`,
      );
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, pollMs);
  timer.unref?.();
  stopStartedWorker = () => {
    stopped = true;
    clearInterval(timer);
    worker?.stop();
  };
  void tick();
}

/** Test-only: release the singleton guard, stop its timer and clear health state. */
export function __resetMessagingWorkerForTests(): void {
  stopStartedWorker?.();
  stopStartedWorker = null;
  workerStarted = false;
  getHealthStore().clear();
}

export function createMessagingWorker(
  runtime: MessagingWorkerRuntime,
  options: { pollMs?: number } = {},
): MessagingWorker {
  const pollMs = Math.max(100, Math.trunc(options.pollMs ?? DEFAULT_POLL_MS));
  const activeReceivers = new Map<string, ActiveReceiver>();
  const knownConnections = new Map<string, MessagingConnection>();
  const pausedRelogin = new Map<string, string>();
  const notifiedReloginFingerprints = new Set<string>();
  const directInFlight = new Map<string, Promise<void>>();
  let initialConnectionsLogged = false;
  let running = false;
  let stopped = false;

  const connectionKey = (connection: Pick<MessagingConnection, "accountId" | "id">): string =>
    healthStoreKey(connection.accountId, connection.id);

  const setHealth = (
    connection: Pick<MessagingConnection, "accountId" | "id" | "platform">,
    patch: Omit<MessagingConnectionHealth, "accountId" | "connectionId" | "platform">,
  ): void => {
    const store = getHealthStore();
    const key = connectionKey(connection);
    const previous = store.get(key);
    const next: MessagingConnectionHealth = {
      accountId: connection.accountId,
      connectionId: connection.id,
      platform: connection.platform,
      status: patch.status,
      pausedUntilRelogin: patch.pausedUntilRelogin,
      ...(patch.lastHeartbeatAt !== undefined
        ? { lastHeartbeatAt: patch.lastHeartbeatAt }
        : previous?.lastHeartbeatAt !== undefined
          ? { lastHeartbeatAt: previous.lastHeartbeatAt }
          : {}),
      ...(patch.lastMessageAt !== undefined
        ? { lastMessageAt: patch.lastMessageAt }
        : previous?.lastMessageAt !== undefined
          ? { lastMessageAt: previous.lastMessageAt }
          : {}),
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
    };
    store.set(key, next);
  };

  const currentConnection = (job: MessagingJob): MessagingConnection | null =>
    knownConnections.get(`${job.accountId}\u0000${job.connectionId}`) ?? null;

  const handleReloginRequired = async (
    connection: MessagingConnection,
    error: unknown,
  ): Promise<void> => {
    const key = connectionKey(connection);
    const credSig = credentialSignature(connection);
    pausedRelogin.set(key, credSig);

    const active = activeReceivers.get(key);
    if (active) {
      active.controller.abort();
      activeReceivers.delete(key);
    }

    const reason = "会话已过期，需重新扫码";
    setHealth(connection, {
      status: "relogin_required",
      lastError: reason,
      pausedUntilRelogin: true,
    });

    const errorType = error instanceof Error ? error.name : typeof error;
    console.error(
      `[messaging-worker] 消息连接会话已过期，已暂停自动重连（平台=${connection.platform}，连接=${connection.id}，类型=${errorType}）：${reason}`,
    );

    const fingerprint = createHash("sha256")
      .update(`${connection.accountId}\u0000${connection.id}\u0000${credSig}`)
      .digest("hex")
      .slice(0, 16);
    if (notifiedReloginFingerprints.has(fingerprint)) return;
    notifiedReloginFingerprints.add(fingerprint);

    if (!runtime.appendNotification) return;
    const notification: NotificationEvent = {
      id: `msg_relogin_${connection.platform}_${connection.id}_${fingerprint}`,
      workflowRunId: `msg_relogin_${connection.id}`,
      kind: "messaging_relogin_required",
      title: "微信机器人会话已过期",
      body: "微信机器人会话已失效（错误码 -14），后台已暂停轮询。请前往「设置 → 巡检与通知 → 消息机器人」重新扫码登录。",
      createdAt: runtime.now(),
      accountId: connection.accountId,
      connectedStorageId: connection.defaultStorageId ?? null,
    };
    await runtime
      .appendNotification({
        accountId: connection.accountId,
        connectedStorageId: connection.defaultStorageId ?? null,
        notification,
      })
      .catch((notifyError) => {
        notifiedReloginFingerprints.delete(fingerprint);
        console.error(
          `[messaging-worker] 写入会话过期站内告警通知失败（平台=${connection.platform}，连接=${connection.id}）：${safeErrorMessage(notifyError, connection)}`,
        );
      });
  };

  const recordJobError = async (
    job: Pick<MessagingJob, "accountId" | "id"> & Partial<Pick<MessagingJob, "connectionId">>,
    error: unknown,
  ): Promise<void> => {
    const connection = job.connectionId
      ? knownConnections.get(`${job.accountId}\u0000${job.connectionId}`) ?? null
      : null;
    const message = safeErrorMessage(error, connection);
    await runtime.store
      .update(job.accountId, job.id, { error: message }, runtime.now())
      .catch(() => false);
  };

  const refreshConnections = async (): Promise<void> => {
    const loaded = await runtime.loadConnections();
    if (!initialConnectionsLogged) {
      initialConnectionsLogged = true;
      const enabledConnections = loaded.filter((item) => item.enabled);
      const platforms = [...new Set(enabledConnections.map((item) => item.platform))];
      const platformText = platforms.length > 0 ? platforms.join("、") : "无";
      console.log(
        `[messaging-worker] 消息连接已加载：总连接数 ${loaded.length}，已启用 ${enabledConnections.length}，启用平台：${platformText}，轮询间隔 ${pollMs}ms`,
      );
    }

    const next = new Map<string, MessagingConnection>();
    for (const connection of loaded) next.set(connectionKey(connection), connection);

    for (const [key, receiver] of activeReceivers) {
      const nextConnection = next.get(key);
      if (
        !nextConnection ||
        !nextConnection.enabled ||
        receiver.signature !== connectionSignature(nextConnection)
      ) {
        receiver.controller.abort();
        activeReceivers.delete(key);
      }
    }

    const store = getHealthStore();
    for (const oldKey of knownConnections.keys()) {
      if (!next.has(oldKey)) {
        pausedRelogin.delete(oldKey);
        store.delete(oldKey);
      }
    }

    knownConnections.clear();
    for (const [key, connection] of next) knownConnections.set(key, connection);

    for (const [key, connection] of next) {
      const credSig = credentialSignature(connection);
      const pausedSig = pausedRelogin.get(key);
      if (pausedSig !== undefined && pausedSig !== credSig) {
        pausedRelogin.delete(key);
      }

      if (!connection.enabled) {
        const previousHealth = store.get(key);
        setHealth(connection, {
          status: "stopped",
          pausedUntilRelogin: pausedRelogin.has(key),
          ...(previousHealth?.lastError !== undefined ? { lastError: previousHealth.lastError } : {}),
        });
        continue;
      }

      if (pausedRelogin.has(key)) {
        setHealth(connection, {
          status: "relogin_required",
          lastError: "会话已过期，需重新扫码",
          pausedUntilRelogin: true,
        });
        continue;
      }

      if (activeReceivers.has(key)) continue;

      const transport = runtime.transportFor(connection);
      const controller = new AbortController();
      const signature = connectionSignature(connection);
      const receiver: ActiveReceiver = { controller, signature, transport };
      activeReceivers.set(key, receiver);
      setHealth(connection, {
        status: "running",
        lastHeartbeatAt: runtime.now(),
        pausedUntilRelogin: false,
      });

      const sink: MessagingSink = {
        loadCursor: (connectionId) => runtime.store.loadCursor(connectionId),
        accept: async (messages, cursor) => {
          await runtime.store.accept(connection, messages, cursor);
          if (!controller.signal.aborted && !stopped) {
            const acceptedAt = runtime.now();
            setHealth(connection, {
              status: "running",
              lastHeartbeatAt: acceptedAt,
              pausedUntilRelogin: false,
              ...(messages.length > 0 ? { lastMessageAt: acceptedAt } : {}),
            });
          }
        },
      };

      let startPromise: Promise<void>;
      try {
        startPromise = transport.start(connection, sink, controller.signal);
      } catch (error) {
        startPromise = Promise.reject(error);
      }

      void startPromise
        .then(() => {
          if (!controller.signal.aborted && !stopped && !pausedRelogin.has(key)) {
            setHealth(connection, {
              status: "stopped",
              pausedUntilRelogin: false,
            });
          }
        })
        .catch(async (error: unknown) => {
          if (controller.signal.aborted || stopped) return;
          if (isReloginRequiredError(error)) {
            await handleReloginRequired(connection, error);
            return;
          }
          const sanitized = safeErrorMessage(error, connection);
          const errorType = error instanceof Error ? error.name : typeof error;
          setHealth(connection, {
            status: "error",
            lastError: sanitized,
            pausedUntilRelogin: false,
          });
          console.error(
            `[messaging-worker] 消息连接接收失败（平台=${connection.platform}，连接=${connection.id}，类型=${errorType}）：${sanitized}`,
          );
        })
        .finally(() => {
          if (activeReceivers.get(key) === receiver) activeReceivers.delete(key);
        });
    }
  };

  const sendReply = async (
    job: MessagingJob,
    connection: MessagingConnection,
    reply: MessageReply,
    targetIds: readonly string[],
  ): Promise<boolean> => {
    const key = connectionKey(connection);
    if (pausedRelogin.has(key)) {
      const reason = "会话已过期，需重新扫码";
      setHealth(connection, {
        status: "relogin_required",
        lastError: reason,
        pausedUntilRelogin: true,
      });
      await Promise.all(
        [...new Set(targetIds)].map((id) =>
          runtime.store.update(connection.accountId, id, {
            sendStatus: "failed",
            error: reason,
          }),
        ),
      );
      return false;
    }
    const replyToken =
      connection.platform === "weixin"
        ? await runtime.store.loadLatestReplyToken(
            connection.accountId,
            connection.id,
            job.conversationId,
          )
        : null;
    const outbound: MessageReply = {
      ...reply,
      ...(replyToken ? { replyToken } : {}),
    };
    const active = activeReceivers.get(key);
    const transport =
      active?.signature === connectionSignature(connection)
        ? active.transport
        : runtime.transportFor(connection);
    try {
      await transport.send(connection, outbound);
      await Promise.all(
        [...new Set(targetIds)].map((id) =>
          runtime.store.update(connection.accountId, id, { sendStatus: "sent" }),
        ),
      );
      return true;
    } catch (error) {
      if (isReloginRequiredError(error)) {
        await handleReloginRequired(connection, error);
      }
      const message = safeErrorMessage(error, connection);
      await Promise.all(
        [...new Set(targetIds)].map((id) =>
          runtime.store.update(connection.accountId, id, {
            sendStatus: "failed",
            error: message,
          }),
        ),
      );
      return false;
    }
  };

  const storedReply = (job: MessagingJob): MessageReply | null => {
    const text = stringField(job.result?.["text"]);
    if (!text) return null;
    return {
      conversationId: job.conversationId,
      text,
      ...(job.candidates.length > 0
        ? {
            choices: job.candidates.map((choice, index) => ({
              label: choice.label,
              value: `msg:${job.id}:${index}`,
            })),
          }
        : {}),
    };
  };

  const replyTargetsBeforeHandling = async (job: MessagingJob): Promise<string[]> => {
    const ids = new Set<string>([job.id]);
    const callbackTarget = /^msg:([^:]+):\d+$/.exec(job.callbackData ?? "")?.[1];
    if (callbackTarget) ids.add(callbackTarget);
    if (/^[1-9]\d*$/.test(job.text.trim())) {
      const pending = await runtime.store.findLatestPending(
        job.accountId,
        job.connectionId,
        job.conversationId,
      );
      if (pending) ids.add(pending.id);
    }
    return [...ids];
  };

  const sendImmediateWeixinAck = async (
    job: MessagingJob,
    connection: MessagingConnection,
    ackText: string,
  ): Promise<void> => {
    if (connection.platform !== "weixin") return;
    const key = connectionKey(connection);
    if (pausedRelogin.has(key)) return;
    try {
      const replyToken = await runtime.store.loadLatestReplyToken(
        connection.accountId,
        connection.id,
        job.conversationId,
      );
      if (!replyToken) return;
      const active = activeReceivers.get(key);
      const transport =
        active?.signature === connectionSignature(connection)
          ? active.transport
          : runtime.transportFor(connection);
      await transport.send(connection, {
        conversationId: job.conversationId,
        text: ackText,
        replyToken,
      });
    } catch (ackError) {
      if (isReloginRequiredError(ackError)) {
        await handleReloginRequired(connection, ackError);
        return;
      }
      console.warn(
        `[messaging-worker] 发送微信即时确认失败（平台=${connection.platform}，连接=${connection.id}）：${safeErrorMessage(ackError, connection)}`,
      );
    }
  };

  const handleCommand = async (
    job: MessagingJob,
    connection: MessagingConnection,
  ): Promise<void> => {
    const targetIds = await replyTargetsBeforeHandling(job);
    const commandConnection = { ...connection, enabled: true };
    const trimmed = job.text.trim();

    // 1. 快车道：按钮回调、纯数字选号与分享链/磁力链直接交由规则命令处理器
    if (isFastTrackCommand(job)) {
      const reply = await runtime.commandProcessor.handle(job, commandConnection);
      await sendReply(job, commandConnection, reply, targetIds);
      return;
    }

    // 2. 显式清空对话指令：重置当前会话记忆并回执确认
    if (isClearAssistantSessionCommand(trimmed)) {
      const clearSessionFn = runtime.clearAssistantSession ?? clearAssistantSession;
      try {
        await clearSessionFn({
          accountId: connection.accountId,
          channel: connection.platform,
          conversationId: job.conversationId,
        });
      } catch (clearError) {
        if (!isMissingDatabaseConfigError(clearError)) {
          throw clearError;
        }
      }
      const clearedReply: MessageReply = {
        conversationId: job.conversationId,
        text: "已清空当前对话上下文，开启全新对话。",
      };
      await runtime.store.saveResult(
        job.accountId,
        job.id,
        {
          phase: "completed",
          result: { kind: "assistant_cleared", text: clearedReply.text },
          error: null,
          sendStatus: "pending",
        },
        runtime.now(),
      );
      await sendReply(job, commandConnection, clearedReply, targetIds);
      return;
    }

    // 3. 自然语言消息统一交由智能体引擎处理，降级或异常时回退既有命令处理器
    let fallbackCalled = false;
    let fallbackReply: MessageReply | null = null;
    let fallbackError: unknown = null;
    const invokeFallback = async (): Promise<string> => {
      fallbackCalled = true;
      try {
        const handled = await runtime.commandProcessor.handle(job, commandConnection);
        fallbackReply = handled;
        return handled.text;
      } catch (err) {
        fallbackError = err;
        throw err;
      }
    };

    const runTurn = runtime.runAssistantTurn ?? runAssistantTurn;
    let turnResult: RunAssistantTurnResult;
    try {
      turnResult = await runTurn({
        accountId: connection.accountId,
        channel: connection.platform,
        conversationId: job.conversationId,
        text: job.text,
        ...(connection.platform === "weixin"
          ? {
              onImmediateAck: async (ackText: string) => {
                await sendImmediateWeixinAck(job, commandConnection, ackText);
              },
            }
          : {}),
        fallbackHandle: invokeFallback,
      });
    } catch (assistantError) {
      if (!fallbackCalled) {
        await invokeFallback();
        const recoveredReply = fallbackReply as MessageReply | null;
        if (recoveredReply) {
          await sendReply(job, commandConnection, recoveredReply, targetIds);
          return;
        }
      }
      if (fallbackError !== null) {
        throw fallbackError;
      }
      throw assistantError;
    }

    if (turnResult.usedFallback) {
      if (fallbackError !== null) {
        throw fallbackError;
      }
      if (fallbackReply !== null) {
        await sendReply(job, commandConnection, fallbackReply, targetIds);
        return;
      }
    }

    const formattedText = formatAssistantReplyForPlatform(turnResult.reply, connection.platform);
    const assistantReply: MessageReply = {
      conversationId: job.conversationId,
      text: formattedText,
    };
    await runtime.store.saveResult(
      job.accountId,
      job.id,
      {
        phase: "completed",
        result: {
          kind: "assistant_reply",
          sessionId: turnResult.sessionId,
          toolCallsCount: turnResult.toolCallsCount,
          usedFallback: turnResult.usedFallback,
          text: formattedText,
        },
        error: null,
        sendStatus: "pending",
      },
      runtime.now(),
    );
    await sendReply(job, commandConnection, assistantReply, targetIds);
  };

  const handleDirect = async (
    job: MessagingJob,
    connection: MessagingConnection,
  ): Promise<void> => {
    const outcome = await runtime.processDirectLink(job, connection, runtime.store);
    const current = await runtime.store.get(job.accountId, job.id);
    if (!current) return;
    const senderConnection = currentConnection(job);
    if (!senderConnection) {
      await runtime.store.update(
        job.accountId,
        job.id,
        {
          sendStatus: "failed",
          error: "消息连接已解除，结果已保留但无法发送。",
        },
        runtime.now(),
      );
      return;
    }
    const unchanged =
      job.phase === outcome.phase &&
      stringField(job.result?.["text"]) === outcome.text &&
      stringField(job.result?.["stage"]) === stringField(outcome.result["stage"]);
    if (unchanged) {
      if (current.sendStatus !== job.sendStatus) {
        await runtime.store.update(
          job.accountId,
          job.id,
          { sendStatus: job.sendStatus },
          runtime.now(),
        );
      }
      return;
    }
    if (current.phase !== outcome.phase || current.result?.["text"] !== outcome.text) {
      await runtime.store.saveResult(
        job.accountId,
        job.id,
        {
          phase: outcome.phase,
          result: outcome.result,
          error: current.error,
          sendStatus: "pending",
        },
        runtime.now(),
      );
    } else {
      await runtime.store.update(
        job.accountId,
        job.id,
        { sendStatus: "pending" },
        runtime.now(),
      );
    }
    const reply: MessageReply = {
      conversationId: job.conversationId,
      text: outcome.text,
      ...(outcome.choices
        ? {
            choices: outcome.choices.map((choice, index) => ({
              label: choice.label,
              value: `msg:${job.id}:${index}`,
            })),
          }
        : {}),
    };
    await sendReply(job, { ...senderConnection, enabled: true }, reply, [job.id]);
  };

  const launchDirect = (job: MessagingJob, connection: MessagingConnection): void => {
    const key = `${job.accountId}\u0000${job.id}`;
    if (directInFlight.has(key)) return;
    const work = runtime
      .whileInFlight(() => handleDirect(job, connection))
      .catch(async (error: unknown) => {
        // Preserve the external-transfer receipt and retry the same durable phase.
        await recordJobError(job, error);
      })
      .finally(() => {
        directInFlight.delete(key);
      });
    directInFlight.set(key, work);
  };

  const pollNativeRun = async (
    job: MessagingJob,
    connection: MessagingConnection,
  ): Promise<void> => {
    if (!job.workflowRunId) return;
    const snapshot = await runtime.getWorkflowRunSnapshot(
      job.workflowRunId,
      job.accountId,
    );
    if (!snapshot) {
      const text = "原获取任务已取消或已移除";
      const result = {
        kind: "acquisition_stopped",
        workflowRunId: job.workflowRunId,
        status: "stopped",
        text,
      };
      await runtime.store.update(
        job.accountId,
        job.id,
        {
          phase: "stopped",
          result,
          error: null,
          sendStatus: "pending",
          stopRequested: true,
        },
        runtime.now(),
      );
      await sendReply(
        job,
        { ...connection, enabled: true },
        { conversationId: job.conversationId, text },
        [job.id],
      );
      return;
    }
    if (!isTerminalWorkflowStatus(snapshot.workflowRun.status)) return;

    const text = terminalText(snapshot);
    const phase: MessagingJobPhase =
      snapshot.workflowRun.status === "succeeded"
        ? "completed"
        : snapshot.workflowRun.status === "partial"
          ? "partial"
          : "failed";
    const result = {
      kind: "acquisition_result",
      workflowRunId: job.workflowRunId,
      status: snapshot.workflowRun.status,
      activity: messagingPhaseLabel(snapshot.workflowRun.status),
      text,
    };
    await runtime.store.saveResult(
      job.accountId,
      job.id,
      {
        phase,
        result,
        error:
          snapshot.workflowRun.status === "succeeded" ||
          snapshot.workflowRun.status === "partial"
            ? null
            : text,
        sendStatus: "pending",
      },
      runtime.now(),
    );
    await sendReply(
      job,
      { ...connection, enabled: true },
      { conversationId: job.conversationId, text },
      [job.id],
    );
  };

  const recoverEnqueue = async (
    job: MessagingJob,
    connection: MessagingConnection,
  ): Promise<void> => {
    const input = acquisitionEnqueueInput(job);
    if (!input) {
      await handleCommand(job, connection);
      return;
    }
    const queued = await runtime.application.enqueue(input);
    if (queued.status === "already_tracked") {
      const result = {
        kind: "already_tracked",
        text: `该作品《${input.request.title}》已在追踪，无需重复入队。`,
      };
      await runtime.store.saveResult(
        job.accountId,
        job.id,
        {
          phase: "completed",
          result,
          error: null,
          sendStatus: "pending",
        },
        runtime.now(),
      );
      await sendReply(
        job,
        { ...connection, enabled: true },
        { conversationId: job.conversationId, text: result.text },
        [job.id],
      );
      return;
    }

    const result = {
      kind: "acquisition_queued",
      workflowRunId: queued.workflowRunId,
      reused: queued.reused,
      text: `已恢复排队获取《${input.request.title}》。\n任务：${queued.workflowRunId}`,
    };
    await runtime.store.update(
      job.accountId,
      job.id,
      {
        phase: "queued",
        workflowRunId: queued.workflowRunId,
        landingStorageId: input.storageId,
        result,
        error: null,
        sendStatus: "pending",
      },
      runtime.now(),
    );
    await sendReply(
      job,
      { ...connection, enabled: true },
      { conversationId: job.conversationId, text: result.text },
      [job.id],
    );
  };

  const connectionUnavailable = async (job: MessagingJob): Promise<void> => {
    await runtime.store.update(
      job.accountId,
      job.id,
      {
        ...(job.phase === "received" || job.phase === "running"
          ? { phase: "failed" as const }
          : {}),
        error: "消息连接已解除，无法发送或处理。",
        sendStatus: "failed",
      },
      runtime.now(),
    );
  };

  const recoverJob = async (job: MessagingJob): Promise<void> => {
    const connection = currentConnection(job);
    if (!connection) {
      await connectionUnavailable(job);
      return;
    }

    const reply = storedReply(job);
    if (job.sendStatus === "pending" && reply) {
      await sendReply(job, { ...connection, enabled: true }, reply, [job.id]);
      return;
    }

    if (job.inputKind === "direct_link") {
      if (job.phase === "pending_selection") return;
      if (DIRECT_PHASES.includes(job.phase)) {
        launchDirect(job, connection);
      }
      return;
    }

    if (job.phase === "running") {
      await handleCommand(job, connection);
      return;
    }
    if (job.phase !== "queued") return;
    if (job.workflowRunId) {
      await pollNativeRun(job, connection);
      return;
    }
    await recoverEnqueue(job, connection);
  };

  const tick = async (): Promise<void> => {
    if (stopped || running || runtime.isUpdateHoldActive()) return;
    running = true;
    try {
      await runtime.whileInFlight(async () => {
        if (runtime.isUpdateHoldActive()) return;
        await refreshConnections();
        const recoverable = await runtime.listRecoverableJobIds();
        for (const ref of recoverable) {
          try {
            const job = await runtime.store.get(ref.accountId, ref.id);
            if (job) await recoverJob(job);
          } catch (error) {
            await recordJobError(ref, error);
          }
        }
        for (;;) {
          const job = await runtime.store.claimNext();
          if (!job) break;
          const connection = currentConnection(job);
          if (!connection) {
            try {
              await connectionUnavailable(job);
            } catch (error) {
              await recordJobError(job, error);
            }
            continue;
          }
          try {
            await handleCommand(job, connection);
          } catch (error) {
            await recordJobError(job, error);
          }
        }
      });
    } finally {
      running = false;
    }
  };

  return {
    tick,
    stop() {
      stopped = true;
      for (const receiver of activeReceivers.values()) receiver.controller.abort();
      activeReceivers.clear();
      const store = getHealthStore();
      for (const [key, conn] of knownConnections) {
        const previousHealth = store.get(key);
        setHealth(conn, {
          status: "stopped",
          pausedUntilRelogin: pausedRelogin.has(key),
          ...(previousHealth?.lastError !== undefined ? { lastError: previousHealth.lastError } : {}),
        });
      }
    },
  };
}

export async function listRecoverableMessagingJobIds(
  pool: Pick<Pool, "query">,
): Promise<RecoverableMessagingJobRef[]> {
  const result = await pool.query<{ account_id: string; id: string }>(
    `SELECT account_id, id
     FROM messaging_jobs
     WHERE phase = 'running'
        OR (phase = 'queued' AND input_kind <> 'direct_link')
        OR (input_kind = 'direct_link' AND phase IN (
          'direct_pending','queued','submitted','transferring',
          'verifying','identifying','organizing'
        ))
        OR (send_status = 'pending' AND result->>'text' IS NOT NULL)
     ORDER BY created_at ASC, id ASC`,
  );
  return result.rows.map((row) => ({ accountId: row.account_id, id: row.id }));
}

async function createDefaultRuntime(): Promise<MessagingWorkerRuntime> {
  const pool = getLibraryPool();
  const store = new PostgresMessagingStore(pool);
  await store.ensureSchema();
  const repository = getWorkflowRepository();
  const application = createMessagingApplication(store);
  return {
    store,
    commandProcessor: new MessagingCommandProcessor(store, application),
    application,
    loadConnections: async () => {
      const accounts = new Set([
        "acct_default",
        ...(await repository.listAccounts()).map((account) => account.id),
      ]);
      const connections: MessagingConnection[] = [];
      for (const accountId of accounts) {
        connections.push(...(await readMessagingConnections(accountId, repository)));
      }
      return connections;
    },
    transportFor: (connection) => {
      switch (connection.platform) {
        case "weixin":
          return createWeixinTransport();
        case "feishu":
          return createFeishuTransport();
        case "telegram":
          return createTelegramTransport();
      }
    },
    getWorkflowRunSnapshot: (workflowRunId, accountId) =>
      repository.getWorkflowRunSnapshot(workflowRunId, accountId),
    listRecoverableJobIds: () => listRecoverableMessagingJobIds(pool),
    processDirectLink: (job, connection, directStore) =>
      processLinkImport(job, connection, createLinkImportDependencies(directStore)),
    isUpdateHoldActive: () => isUpdateHoldActive(Date.now()),
    whileInFlight,
    now: () => new Date().toISOString(),
    ...(repository.appendStandaloneNotification
      ? { appendNotification: (input) => repository.appendStandaloneNotification!(input) }
      : {}),
    runAssistantTurn: (input) => runAssistantTurn(input),
    clearAssistantSession: (input) => clearAssistantSession(input),
  };
}

function connectionSignature(connection: MessagingConnection): string {
  return JSON.stringify(connection);
}

function credentialSignature(connection: MessagingConnection): string {
  const sortedCredentials = Object.keys(connection.credentials)
    .sort()
    .map((key) => [key, connection.credentials[key] ?? ""]);
  return JSON.stringify({
    platform: connection.platform,
    botId: connection.botId,
    senderId: connection.senderId,
    credentials: sortedCredentials,
  });
}

function isReloginRequiredError(error: unknown): boolean {
  return (
    error instanceof WeixinReloginRequiredError ||
    (error instanceof Error && error.name === "WeixinReloginRequiredError") ||
    (typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === -14)
  );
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

function safeErrorMessage(
  error: unknown,
  connection: Pick<MessagingConnection, "credentials"> | null,
): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of extractSensitiveCredentials(connection?.credentials)) {
    message = message.split(secret).join("[redacted]");
  }
  message = message
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bbot\d+:[A-Za-z0-9_-]{10,}/g, "bot[redacted]")
    .replace(SENSITIVE_KEY_PATTERN, "$1=[redacted]");
  return message;
}

function acquisitionEnqueueInput(job: MessagingJob): MessagingEnqueueInput | null {
  if (job.result?.["kind"] !== "acquisition_request") return null;
  const request = job.result["request"];
  const storageId = job.result["storageId"];
  if (typeof request !== "object" || request === null || typeof storageId !== "string") {
    return null;
  }
  const value = request as Record<string, unknown>;
  if (
    typeof value["titleId"] !== "string" ||
    (value["mediaType"] !== "movie" && value["mediaType"] !== "tv") ||
    (value["seasonNumber"] !== null && typeof value["seasonNumber"] !== "number") ||
    typeof value["title"] !== "string"
  ) {
    return null;
  }
  return {
    accountId: job.accountId,
    messagingJobId: job.id,
    request: {
      titleId: value["titleId"],
      mediaType: value["mediaType"],
      seasonNumber: value["seasonNumber"],
      title: value["title"],
    },
    storageId,
  };
}

function isTerminalWorkflowStatus(status: WorkflowStatus): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "partial" ||
    status === "no_coverage"
  );
}

function terminalText(snapshot: PersistedWorkflowRunSnapshot): string {
  const notification = [...snapshot.notifications]
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    .at(-1);
  if (notification?.body.trim()) return notification.body.trim();
  const title = snapshot.title.title;
  const status = snapshot.workflowRun.status;
  if (status === "succeeded") return `《${title}》已完成获取。`;
  if (status === "partial") return `《${title}》已部分完成，请在任务中查看结果。`;
  if (status === "no_coverage") return `《${title}》暂未找到可用资源。`;
  return `《${title}》获取失败。`;
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

const CLEAR_ASSISTANT_COMMANDS = /^(?:清空对话|新对话|重置对话|\/clear|\/new)$/iu;

function isClearAssistantSessionCommand(text: string): boolean {
  return CLEAR_ASSISTANT_COMMANDS.test(text.trim());
}

function isFastTrackCommand(job: MessagingJob): boolean {
  if (job.callbackData) return true;
  if (/^[1-9]\d*$/u.test(job.text.trim())) return true;
  const directLink = extractResourceLink(job.text);
  const directBrand = directLink ? brandOfUrl(directLink) : null;
  return directBrand !== null;
}

function isMissingDatabaseConfigError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("MEDIA_TRACK_POSTGRES_URL is required") ||
    message.includes("Database connection string")
  );
}

const TELEGRAM_MAX_MESSAGE_CHARS = 4096;
const WEIXIN_MAX_MESSAGE_CHARS = 1800;
const FEISHU_MAX_MESSAGE_CHARS = 4000;

function truncateForChannel(text: string, maxChars: number, suffix: string): string {
  if (text.length <= maxChars) return text;
  const budget = Math.max(0, maxChars - suffix.length);
  const slice = text.slice(0, budget);
  const lastBreak = slice.lastIndexOf("\n");
  const cut = lastBreak > budget * 0.6 ? slice.slice(0, lastBreak) : slice;
  return `${cut.trimEnd()}${suffix}`;
}

function stripInlineMarkdown(line: string): string {
  // 按行内代码分片，避免误伤反引号中的标识符或星号字面量
  const segments = line.split(/(`[^`]+`)/gu);
  return segments
    .map((segment) => {
      if (segment.startsWith("`") && segment.endsWith("`") && segment.length >= 2) {
        return segment.slice(1, -1);
      }
      return segment
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/gu, "$1 ($2)")
        .replace(/\*\*\*([^*]+?)\*\*\*/gu, "$1")
        .replace(/\*\*([^*]+?)\*\*/gu, "$1")
        .replace(/__([^_]+?)__/gu, "$1")
        .replace(/(?<![\w*])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?![\w*])/gu, "$1");
    })
    .join("");
}

/**
 * 将智能体生成的响应文本格式化为适配不同 IM 渠道的纯文本/轻量排版。
 */
export function formatAssistantReplyForPlatform(
  text: string,
  platform: MessagingPlatform,
): string {
  const normalized = text.replace(/\r\n?/gu, "\n").trim();
  if (!normalized) return "已完成处理。";

  const cleanedLines: string[] = [];
  let inCodeFence = false;
  for (const rawLine of normalized.split("\n")) {
    const trimmedLine = rawLine.trim();
    if (/^```/u.test(trimmedLine)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      // 代码块内部完全保留原始代码字面量，不执行任何 Markdown 剥离
      cleanedLines.push(rawLine.trimEnd());
      continue;
    }
    if (/^\|?[\s:-]+\|[\s|:-]*$/u.test(trimmedLine)) {
      // 跳过 Markdown 表格分隔行
      continue;
    }

    let line = rawLine;
    if (trimmedLine.startsWith("|") && trimmedLine.endsWith("|")) {
      const cells = trimmedLine
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim())
        .filter(Boolean);
      line = cells.join(" · ");
    } else {
      line = line
        .replace(/^#{1,6}\s+/u, "")
        .replace(/^[-*]\s+/u, "• ")
        .replace(/^>\s?/u, "");
    }

    line = stripInlineMarkdown(line);

    cleanedLines.push(line.trimEnd());
  }

  const collapsed = cleanedLines
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

  const body = collapsed || normalized;
  if (platform === "weixin") {
    return truncateForChannel(
      body,
      WEIXIN_MAX_MESSAGE_CHARS,
      "\n…（内容较长已分段精简，详情请在 Web「AI 助手」查看）",
    );
  }
  if (platform === "telegram") {
    return truncateForChannel(
      body,
      TELEGRAM_MAX_MESSAGE_CHARS,
      "\n…（已按长度上限截断）",
    );
  }
  return truncateForChannel(
    body,
    FEISHU_MAX_MESSAGE_CHARS,
    "\n…（内容较长已精简）",
  );
}
