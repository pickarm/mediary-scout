import {
  createAgentModel,
  llmConfigError,
  type WorkflowRepository,
} from "@media-track/workflow";
import { generateText, stepCountIs, type LanguageModel, type ToolSet } from "ai";
import { recognizeUserLink } from "../messaging/link-import";
import {
  getAccountScopedSettings,
  getWorkflowRepository,
  resolveAgentModelConfig,
} from "../workflow-runtime";
import { buildAssistantSystemPrompt, type AssistantPromptDeps } from "./prompts";
import {
  getDefaultAssistantSessionStore,
  type AssistantChannel,
  type AssistantMessageView,
  type AssistantSessionStore,
  type AssistantToolReceipt,
} from "./session-store";
import { createAssistantTools, type AssistantToolsDeps } from "./tools";

export const DEFAULT_ASSISTANT_TIMEOUT_MS = 90_000;
export const DEFAULT_ASSISTANT_MAX_STEPS = 15;

export interface RunAssistantTurnInput {
  accountId: string;
  channel: AssistantChannel;
  conversationId: string;
  text: string;
  modelOverride?: unknown; // LanguageModel
  onImmediateAck?: (ackText: string) => Promise<void> | void;
  fallbackHandle?: () => Promise<string>;
}

export interface RunAssistantTurnResult {
  reply: string;
  usedFallback: boolean;
  sessionId: string;
  toolCallsCount: number;
  toolReceipts: AssistantToolReceipt[];
}

export type GenerateTextInvoker = typeof generateText;

export interface AssistantRuntimeDeps {
  sessionStore?: AssistantSessionStore;
  repository?: WorkflowRepository;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  generateTextFn?: GenerateTextInvoker;
  promptDeps?: AssistantPromptDeps;
  toolsDeps?: AssistantToolsDeps;
}

type ModelResolution =
  | { ready: true; model: LanguageModel }
  | { ready: false; reason: "adapter_disabled" | "invalid_config" | "free_preset_no_key" | "init_error"; detail?: string };

async function resolveAssistantLanguageModel(input: {
  accountId: string;
  modelOverride?: unknown;
  repository: WorkflowRepository;
  env: NodeJS.ProcessEnv;
}): Promise<ModelResolution> {
  if (input.modelOverride) {
    return { ready: true, model: input.modelOverride as LanguageModel };
  }

  if (input.env.MEDIA_TRACK_AGENT_ADAPTER !== "vercel-ai") {
    return {
      ready: false,
      reason: "adapter_disabled",
      detail: "当前未启用 Vercel AI 智能体适配器（MEDIA_TRACK_AGENT_ADAPTER !== \"vercel-ai\"）。",
    };
  }

  try {
    const scopedSettings = getAccountScopedSettings(input.accountId, input.repository);
    const resolved = await resolveAgentModelConfig(scopedSettings, input.env);
    const configErr = llmConfigError(resolved);
    if (configErr !== null) {
      return {
        ready: false,
        reason: "invalid_config",
        detail: configErr,
      };
    }
    if (resolved.source === "free-preset" && !resolved.apiKey) {
      return {
        ready: false,
        reason: "free_preset_no_key",
        detail: "当前未配置自定义 AI 模型与 API Key，默认免费预设不带密钥，暂无法启用多步对话。",
      };
    }
    const model = createAgentModel(resolved);
    return { ready: true, model };
  } catch (error) {
    return {
      ready: false,
      reason: "init_error",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

function summarizeReceipts(receipts: readonly AssistantToolReceipt[]): string {
  if (receipts.length === 0) {
    return "已完成处理，但模型未返回文字说明。";
  }
  return receipts
    .map((r, index) => `${index + 1}. [${r.ok ? "成功" : "未完成"}] ${r.summary}`)
    .join("\n");
}

function extractFallbackSearchKeyword(text: string): string | null {
  const trimmed = text.trim();
  const patterns = [
    /^(?:我想看|想看)\s*(.+)$/,
    /^(?:帮我)?(?:搜一下|搜索|搜片|找一下|查找)\s*(.+)$/,
    /^\/search\s+(.+)$/i,
  ];
  for (const pattern of patterns) {
    const m = pattern.exec(trimmed);
    if (m?.[1]?.trim()) {
      return m[1].trim();
    }
  }
  return null;
}

async function runToolDirectly<TArgs>(
  tools: ToolSet,
  toolName: string,
  args: TArgs,
): Promise<Record<string, unknown>> {
  const target = tools[toolName] as
    | { execute?: (input: TArgs, options: { toolCallId: string; messages: [] }) => Promise<unknown> }
    | undefined;
  if (!target?.execute) {
    return { ok: false, error: `工具 ${toolName} 不可用` };
  }
  const raw = await target.execute(args, { toolCallId: `fallback_${toolName}`, messages: [] });
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : { ok: false };
}

async function runWebRuleFallback(input: {
  text: string;
  tools: ToolSet;
  reasonText: string;
}): Promise<{ reply: string; receipts: AssistantToolReceipt[] }> {
  const trimmed = input.text.trim();
  const receipts: AssistantToolReceipt[] = [];

  // 1. 分享链 / 磁力链直转快车道
  if (recognizeUserLink(trimmed)) {
    const result = await runToolDirectly(input.tools, "import_direct_link", { text: trimmed });
    const message =
      typeof result.text === "string"
        ? result.text
        : typeof result.error === "string"
          ? result.error
          : "已处理直转请求。";
    receipts.push({
      toolName: "import_direct_link",
      summary: typeof result.summary === "string" ? result.summary : message.slice(0, 120),
      isWrite: true,
      ok: Boolean(result.ok),
    });
    return { reply: message, receipts };
  }

  // 2. 帮助菜单
  if (/^(?:帮助|菜单|help|\/help|\?|？)$/i.test(trimmed)) {
    return {
      reply: [
        "当前处于规则兜底模式，可用快捷指令：",
        "• 发送「我想看 片名」或「搜片 片名」搜索影视资源",
        "• 发送「查询任务」或「进度」查看活跃与近期任务",
        "• 发送「系统状态」或「网盘状态」查看已挂载网盘与服务健康度",
        "• 直接粘贴网盘分享链接或磁力链接发起直转",
        `提示：${input.reasonText}`,
      ].join("\n"),
      receipts,
    };
  }

  // 3. 查询任务与进度
  if (/^(?:查询|查询任务|任务|进度|队列|\/status|status)$/i.test(trimmed)) {
    const result = await runToolDirectly(input.tools, "query_tasks", { limit: 10 });
    const totals = (result.totals ?? {}) as { running?: number; queued?: number };
    const activeRuns = Array.isArray(result.activeRuns)
      ? (result.activeRuns as Array<{ title?: string; status?: string; activity?: string | null }>)
      : [];
    const lines = [
      `任务概览：运行中 ${totals.running ?? 0} 个，排队中 ${totals.queued ?? 0} 个`,
      ...activeRuns.slice(0, 5).map(
        (run, idx) =>
          `${idx + 1}. ${run.title ?? "未知任务"} [${run.status ?? "-"}] ${run.activity ?? ""}`.trim(),
      ),
    ];
    if (activeRuns.length === 0) {
      lines.push("当前没有正在运行或排队的获取任务。");
    }
    receipts.push({
      toolName: "query_tasks",
      summary: typeof result.summary === "string" ? result.summary : "已查询任务列表",
      isWrite: false,
      ok: Boolean(result.ok),
    });
    return { reply: lines.join("\n"), receipts };
  }

  // 4. 系统与网盘概览
  if (/^(?:系统|系统状态|网盘|网盘状态|概览|状态)$/i.test(trimmed)) {
    const result = await runToolDirectly(input.tools, "system_overview", {
      includeDriveSpace: false,
    });
    const storages = Array.isArray(result.storages)
      ? (result.storages as Array<{ label?: string; brandLabel?: string; status?: string }>)
      : [];
    const lines = [
      typeof result.summary === "string" ? result.summary : "已获取系统概览。",
      ...(storages.length > 0
        ? storages.map(
            (s) =>
              `- ${s.label ?? "网盘"}（${s.brandLabel ?? ""}）：${s.status === "frozen" ? "已冻结" : "正常"}`,
          )
        : ["- 当前账号尚未绑定网盘。"]),
    ];
    receipts.push({
      toolName: "system_overview",
      summary: typeof result.summary === "string" ? result.summary : "已查询系统概览",
      isWrite: false,
      ok: Boolean(result.ok),
    });
    return { reply: lines.join("\n"), receipts };
  }

  // 5. 基础搜片
  const keyword = extractFallbackSearchKeyword(trimmed);
  if (keyword) {
    const result = await runToolDirectly(input.tools, "search_media", { query: keyword });
    const items = Array.isArray(result.items)
      ? (result.items as Array<{
          title?: string;
          year?: number | null;
          mediaType?: string;
          tmdbId?: number;
          inLibrary?: boolean;
        }>)
      : [];
    receipts.push({
      toolName: "search_media",
      summary: typeof result.summary === "string" ? result.summary : `搜索「${keyword}」`,
      isWrite: false,
      ok: Boolean(result.ok),
    });
    if (!result.ok && typeof result.error === "string") {
      return { reply: `搜索「${keyword}」失败：${result.error}`, receipts };
    }
    if (items.length === 0) {
      return { reply: `未搜索到与「${keyword}」匹配的影视作品。`, receipts };
    }
    const lines = [
      `搜索「${keyword}」匹配结果（前 ${Math.min(items.length, 6)} 条）：`,
      ...items.slice(0, 6).map((item, idx) => {
        const kind = item.mediaType === "movie" ? "电影" : "剧集";
        const year = item.year ? ` (${item.year})` : "";
        const status = item.inLibrary ? " [已在库/追踪中]" : "";
        return `${idx + 1}. ${item.title ?? "未知"}${year} · ${kind} · TMDB:${item.tmdbId ?? "-"}${status}`;
      }),
      "如需智能体自动入库与多轮对话，请先在「设置 → 资源与服务」完善 AI 模型配置。",
    ];
    return { reply: lines.join("\n"), receipts };
  }

  // 6. 默认配置引导说明
  return {
    reply: [
      `当前暂无法使用 AI 对话能力：${input.reasonText}`,
      "请在「设置 → 资源与服务」配置有效的自定义 OpenAI 兼容模型地址、模型名称与 API Key（并确保启用 Vercel AI 适配器）。",
      "在模型就绪前，您仍可发送「帮助」「我想看 片名」「查询任务」「系统状态」或直接发送分享链/磁力链使用基础功能。",
    ].join("\n"),
    receipts,
  };
}

/**
 * 统一智能体单轮执行入口（多端共用，单会话串行排队，自动记忆/工具编排与优雅降级）。
 */
export async function runAssistantTurn(
  input: RunAssistantTurnInput,
  deps: AssistantRuntimeDeps = {},
): Promise<RunAssistantTurnResult> {
  const store = deps.sessionStore ?? getDefaultAssistantSessionStore();
  const repository = deps.repository ?? getWorkflowRepository();
  const env = deps.env ?? process.env;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_ASSISTANT_TIMEOUT_MS;
  const invokeGenerateText = deps.generateTextFn ?? generateText;

  const trimmedText = input.text.trim();
  const sessionKey = {
    accountId: input.accountId,
    channel: input.channel,
    conversationId: input.conversationId,
  };

  return store.enqueueSessionTurn(sessionKey, async () => {
    const runFallback = async (reasonText: string): Promise<RunAssistantTurnResult> => {
      let reply = "";
      let receipts: AssistantToolReceipt[] = [];

      if (input.fallbackHandle) {
        // 显式注入了外部降级处理器（如 IM worker 重试队列）时，直接透传异常，
        // 绝不将失败占位消息写入会话历史，防止重试期间反复污染上下文。
        reply = await input.fallbackHandle();
      } else {
        const fallbackTools = createAssistantTools({
          accountId: input.accountId,
          channel: input.channel,
          deps: { repository, ...deps.toolsDeps },
        });
        try {
          const out = await runWebRuleFallback({
            text: trimmedText,
            tools: fallbackTools,
            reasonText,
          });
          reply = out.reply;
          receipts = out.receipts;
        } catch (error) {
          reply = `规则兜底处理失败：${error instanceof Error ? error.message : String(error)}`;
        }
      }

      let sessionId = `fallback_${input.accountId}_${input.conversationId}`;
      try {
        const saved = await store.appendTurnMessages({
          ...sessionKey,
          userContent: trimmedText,
          assistantContent: reply,
          toolCalls: receipts,
        });
        sessionId = saved.id;
      } catch {
        // 即使持久化不可用，降级路径仍保证不抛未捕获异常
      }

      return {
        reply,
        usedFallback: true,
        sessionId,
        toolCallsCount: receipts.length,
        toolReceipts: receipts,
      };
    };

    const resolution = await resolveAssistantLanguageModel({
      accountId: input.accountId,
      modelOverride: input.modelOverride,
      repository,
      env,
    });

    if (!resolution.ready) {
      return runFallback(resolution.detail ?? "未配置有效的 AI 模型。");
    }

    if (input.onImmediateAck) {
      try {
        await input.onImmediateAck("收到，正在为您处理，请稍候…");
      } catch {
        // 即时确认异常不影响主流程
      }
    }

    const snapshot = await store
      .getSessionSnapshot(sessionKey)
      .catch(() => ({ sessionId: null, summary: null, messages: [] as AssistantMessageView[] }));

    const systemPrompt = await buildAssistantSystemPrompt(
      {
        accountId: input.accountId,
        channel: input.channel,
        summary: snapshot.summary,
      },
      {
        repository,
        ...deps.promptDeps,
      },
    );

    const receipts: AssistantToolReceipt[] = [];
    const tools = createAssistantTools({
      accountId: input.accountId,
      channel: input.channel,
      onToolReceipt: (receipt) => {
        receipts.push(receipt);
      },
      deps: { repository, ...deps.toolsDeps },
    });

    const historyMessages = snapshot.messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    try {
      const result = await invokeGenerateText({
        model: resolution.model,
        system: systemPrompt,
        messages: [...historyMessages, { role: "user", content: trimmedText }],
        tools,
        stopWhen: stepCountIs(DEFAULT_ASSISTANT_MAX_STEPS),
        abortSignal: AbortSignal.timeout(timeoutMs),
      });

      const stepToolCalls = Array.isArray(result.steps)
        ? result.steps.reduce(
            (sum, step) => sum + (Array.isArray(step.toolCalls) ? step.toolCalls.length : 0),
            0,
          )
        : 0;
      const toolCallsCount = Math.max(stepToolCalls, receipts.length);
      const reply = (result.text ?? "").trim() || summarizeReceipts(receipts);

      let sessionId = snapshot.sessionId ?? `session_${input.accountId}_${input.conversationId}`;
      try {
        const saved = await store.appendTurnMessages({
          ...sessionKey,
          userContent: trimmedText,
          assistantContent: reply,
          toolCalls: receipts,
        });
        sessionId = saved.id;
      } catch {
        // 存储写入失败时不吞掉已生成结果
      }

      return {
        reply,
        usedFallback: false,
        sessionId,
        toolCallsCount,
        toolReceipts: receipts,
      };
    } catch (error) {
      const reason =
        error instanceof Error && error.name === "TimeoutError"
          ? "AI 模型响应超时"
          : `AI 模型调用失败（${error instanceof Error ? error.message : String(error)}）`;
      return runFallback(reason);
    }
  });
}

export async function clearAssistantSession(
  input: {
    accountId: string;
    channel: AssistantChannel;
    conversationId: string;
  },
  deps: { sessionStore?: AssistantSessionStore } = {},
): Promise<void> {
  const store = deps.sessionStore ?? getDefaultAssistantSessionStore();
  await store.enqueueSessionTurn(input, async () => {
    await store.clearSession(input);
  });
}

export async function listAssistantHistory(
  input: {
    accountId: string;
    channel: AssistantChannel;
    conversationId: string;
    limit?: number;
  },
  deps: { sessionStore?: AssistantSessionStore } = {},
): Promise<{
  sessionId: string | null;
  summary: string | null;
  messages: AssistantMessageView[];
}> {
  const store = deps.sessionStore ?? getDefaultAssistantSessionStore();
  return store.listHistory(input);
}
