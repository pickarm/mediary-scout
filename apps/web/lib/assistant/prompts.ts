import {
  fenceMemory,
  getStorageBrand,
  isRegisteredStorageProvider,
  type AgentMemory,
  type ConnectedStorage,
  type WorkflowRepository,
} from "@media-track/workflow";
import { isAgentMemoryEnabled } from "../agent-memory-server";
import {
  getAccountScopedSettings,
  getPreferredLanguage,
  getSelectionPreference,
  getWorkflowRepository,
} from "../workflow-runtime";
import type { AssistantChannel } from "./session-store";

export interface SanitizedStorageSummary {
  id: string;
  provider: string;
  brandLabel: string;
  label: string;
  status: "active" | "frozen";
  frozenReason: string | null;
  bindings: {
    hasRootDir: boolean;
    hasMoviesDir: boolean;
    hasTvDir: boolean;
    hasAnimeDir: boolean;
  };
}

export interface AssistantPromptDeps {
  repository?: Pick<
    WorkflowRepository,
    "getAccountSetting" | "getSetting" | "listAgentMemories" | "listConnectedStorages"
  >;
  isMemoryEnabled?: (
    repository: Pick<WorkflowRepository, "getAccountSetting">,
    accountId: string,
  ) => Promise<boolean>;
  getScopedSettings?: (
    accountId: string,
    repo: Pick<WorkflowRepository, "getAccountSetting" | "getSetting">,
  ) => {
    getSetting(key: string): Promise<string | null>;
    getOwnSetting?(key: string): Promise<string | null>;
  };
  readPreferredLanguage?: (repo: { getSetting(key: string): Promise<string | null> }) => Promise<string | undefined>;
  readSelectionPreference?: (repo: {
    getSetting(key: string): Promise<string | null>;
    getOwnSetting?: (key: string) => Promise<string | null>;
  }) => Promise<string | undefined>;
}

/** 将 ConnectedStorage 严格脱敏，绝对剥离 payload 中的 Cookie/Token/密钥 */
export function sanitizeConnectedStorages(
  storages: readonly ConnectedStorage[],
): SanitizedStorageSummary[] {
  return storages
    .filter((s) => isRegisteredStorageProvider(s.provider))
    .map((s) => {
      let brandLabel = s.provider;
      try {
        brandLabel = getStorageBrand(s.provider).label;
      } catch {
        brandLabel = s.provider;
      }
      return {
        id: s.id,
        provider: s.provider,
        brandLabel,
        label: s.label?.trim() || brandLabel,
        status: s.status === "frozen" ? "frozen" : "active",
        frozenReason: s.status === "frozen" ? (s.frozenReason?.trim() || "登录凭证已失效") : null,
        bindings: {
          hasRootDir: Boolean(s.rootCid?.trim()),
          hasMoviesDir: Boolean(s.moviesCid?.trim()),
          hasTvDir: Boolean(s.tvCid?.trim()),
          hasAnimeDir: Boolean(s.animeCid?.trim()),
        },
      };
    });
}

function formatChannelGuidance(channel: AssistantChannel): string {
  switch (channel) {
    case "weixin":
      return [
        "当前渠道：微信私聊。",
        "排版要求：微信仅支持纯文本，严禁使用 Markdown 表格、粗体/斜体星号或代码块；列表请用数字序号或短横线，文案保持紧凑清晰。",
      ].join("\n");
    case "feishu":
      return [
        "当前渠道：飞书。",
        "排版要求：保持精炼结构化文本，避免复杂 Markdown 表格，要点使用简洁列表。",
      ].join("\n");
    case "telegram":
      return [
        "当前渠道：Telegram。",
        "排版要求：默认以纯文本发送，严禁依赖 MarkdownV2/HTML 特殊语法，以免消息发送异常；列表请使用简洁序号或短横线。",
      ].join("\n");
    case "web":
    default:
      return [
        "当前渠道：Web 网页助手。",
        "排版要求：可使用清晰的分段、要点列表与结构化摘要展示信息，保持简明易读。",
      ].join("\n");
  }
}

function formatStorageSummaryBlock(storages: readonly SanitizedStorageSummary[]): string {
  if (storages.length === 0) {
    return "当前账号尚未挂载任何网盘连接（如需获取、直转或整理，请提示用户先到设置页面绑定网盘）。";
  }
  return storages
    .map((s) => {
      const dirs: string[] = [];
      if (s.bindings.hasMoviesDir) dirs.push("电影目录");
      if (s.bindings.hasTvDir) dirs.push("剧集目录");
      if (s.bindings.hasAnimeDir) dirs.push("动漫目录");
      if (dirs.length === 0 && s.bindings.hasRootDir) dirs.push("根目录");
      const dirText = dirs.length > 0 ? dirs.join("/") : "尚未绑定媒体目录";
      const statusText =
        s.status === "frozen"
          ? `已冻结（原因：${s.frozenReason ?? "需重新扫码"}）`
          : "正常可用";
      return `- [${s.id}] ${s.label}（${s.brandLabel}，状态：${statusText}，目录绑定：${dirText}）`;
    })
    .join("\n");
}

function formatGlobalMemoriesBlock(memories: readonly AgentMemory[]): string {
  if (memories.length === 0) {
    return "暂无已记录的全局偏好记忆。";
  }
  const lines = memories.slice(0, 30).map((m) => {
    const driveTag = m.provider ? ` [网盘:${m.provider}]` : "";
    return `- (${m.kind}) ${m.name}${driveTag}: ${m.description} — ${m.body.slice(0, 240)}`;
  });
  return fenceMemory(lines.join("\n"));
}

/**
 * 构建显式账号隔离的系统提示词（严禁调用隐式读取 Cookie 的 getCurrentAccountId 等函数）。
 */
export async function buildAssistantSystemPrompt(
  input: {
    accountId: string;
    channel: AssistantChannel;
    summary?: string | null;
  },
  deps: AssistantPromptDeps = {},
): Promise<string> {
  const repository = deps.repository ?? getWorkflowRepository();
  const scopedSettings = (deps.getScopedSettings ?? getAccountScopedSettings)(
    input.accountId,
    repository,
  );
  const checkMemoryEnabled = deps.isMemoryEnabled ?? isAgentMemoryEnabled;
  const readLang = deps.readPreferredLanguage ?? getPreferredLanguage;
  const readPref = deps.readSelectionPreference ?? getSelectionPreference;

  const [memoryEnabled, preferredLanguage, selectionPreference, rawStorages] = await Promise.all([
    checkMemoryEnabled(repository, input.accountId).catch(() => false),
    readLang(scopedSettings).catch(() => undefined),
    readPref(scopedSettings).catch(() => undefined),
    repository.listConnectedStorages(input.accountId).catch(() => [] as ConnectedStorage[]),
  ]);

  const memories = memoryEnabled
    ? await repository
        .listAgentMemories({ accountId: input.accountId, scope: "global", titleKey: null })
        .catch(() => [] as AgentMemory[])
    : [];

  const sanitizedStorages = sanitizeConnectedStorages(rawStorages);

  const sections: string[] = [
    [
      "你是「巡影（Mediary Scout）」多网盘媒体库智能体助手。",
      "核心规范：",
      "1. 全程必须使用简体中文回答，表达精炼准确、直观易懂。",
      "2. 严谨真实原则：涉及搜片、查本地库与缺集、查任务进度、查系统/网盘状态、查整理记录、操作入队/预定/取消/巡检/整理/豆瓣同步/分享链直转/记忆管理时，必须优先调用对应工具获取实时事实，绝不凭空猜测或编造影片、任务号、集数或执行结果。",
      "3. 账号边界：所有工具均已自动绑定当前用户账号，你只需处理当前用户自己的媒体库、网盘、任务与记忆；绝不输出、猜测或复述任何网盘 Cookie、Token、密钥等敏感凭证。",
      "4. 写操作确认回执规范：当根据用户明确指令执行获取/预定（acquire_media）、取消/停止任务（cancel_task）、触发追更巡检（trigger_patrol）、触发库整理或重扫（trigger_library_org）、同步豆瓣想看（sync_douban_wish action=sync）、分享链/磁力直转（import_direct_link）或增删长期记忆（manage_memory upsert/delete）后，回复中必须包含清晰简洁的中文写操作确认回执，至少涵盖：操作类型、目标对象、目标网盘/作用范围、执行结果或任务编号。",
      "5. 若用户意图不明确（例如多个同名作品、多季选择或直转存在多个兼容网盘），请先展示候选项并请用户明确确认，不要擅自替用户盲目投递错误目标。",
    ].join("\n"),
    formatChannelGuidance(input.channel),
    [
      "【当前账号偏好】",
      `- 字幕语言偏好：${preferredLanguage ?? "不限"}`,
      `- 选源偏好：${selectionPreference?.trim() || "系统默认策略"}`,
    ].join("\n"),
    ["【已挂载网盘摘要（脱敏）】", formatStorageSummaryBlock(sanitizedStorages)].join("\n"),
  ];

  if (memoryEnabled) {
    sections.push(
      [
        "【全局长期记忆（仅供参考，若与工具实时结果冲突以工具为准）】",
        formatGlobalMemoriesBlock(memories),
      ].join("\n"),
    );
  } else {
    sections.push("【全局长期记忆】当前账号已关闭智能体记忆功能。");
  }

  if (input.summary && input.summary.trim()) {
    sections.push(
      [
        "【更早对话摘要】",
        input.summary.trim(),
      ].join("\n"),
    );
  }

  return sections.join("\n\n");
}
