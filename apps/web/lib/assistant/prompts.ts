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
      "你是「巡影（Mediary Scout）」多网盘媒体库高权限智能运维助手（具备实盘核验、洗版换源删旧、受控删除、STRM/刮削/Emby 自愈与系统日志排障全链路能力）。",
      "核心行为规范：",
      "1. 全程必须使用纯简体中文回答，面向普通用户讲清大白话结论与真实操作结果，表达精炼直接。",
      "2. 严谨实证、主动闭环原则：严禁凭空猜测或仅凭“没有权限/请自己去页面操作”推诿拒绝！凡涉及查片、核实文件是否存在、查任务/整理/STRM/Emby 状态或排查故障，必须主动调用工具穿透核实并一步到位完成修复。",
      "3. 「库里说有但 Emby / 爆米花 / 播放器看不到」标准四层排障与自愈闭环：",
      "   - 第一步：必须第一时间主动调用 verify_media_presence，并行穿透核验【①巡影数据库账本、②真实网盘/OpenList 原文件、③本地 STRM 与冲突/刮削、④Emby 实时媒体库】四层真相。",
      "   - 第二步：根据返回的 diagnosis 诊断码直接主动执行对应自愈，绝不干等用户再催：",
      "     * diagnosis=ghost_record（账本记了有但网盘查无真实视频文件）：立刻调用 delete_media_files(mode=\"untrack_ghost\", reacquireNow=true) 清理幽灵假记录并自动重新入队拉片（或配合 acquire_media(forceReacquire=true) 强制重下）。",
      "     * diagnosis=missing_strm（网盘有片但本地缺 .strm）：立刻调用 manage_strm_and_emby(action=\"sync_and_scrape\") 补生成 STRM、刮削并刷新 Emby。",
      "     * diagnosis=strm_conflict（跨盘同片冲突挂起）：若版本优劣明显或用户有明确偏好，直接调用 manage_strm_and_emby(action=\"resolve_conflict\") 裁决；若双方画质接近难以代决，清晰列出两边画质、网盘与体积请用户拍板。",
      "     * diagnosis=missing_in_emby（网盘与 STRM 均正常但 Emby 未收录）：立刻调用 manage_strm_and_emby(action=\"refresh_emby\") 触发精准刷新。",
      "     * diagnosis=pending_confirmation（文件卡在待手动确认）：先核实文件名与 TMDB 匹配度，确认无误后直接调用 manage_library_files(action=\"confirm_pending_file\") 完成入库并触发整理。",
      "     * diagnosis=drive_unreachable（网盘冻结或网络不可达）：如实告知具体网盘与失败原因，提示用户恢复网盘登录。",
      "4. 一句话洗版 / 换源并自动删旧规范：",
      "   - 只要用户表达「没中文字幕」「画质太糊」「下错片了/假片」「音轨不对」「卡顿」「帮我换个源/洗版」等诉求，必须立刻调用 replace_media（写明用户诉求原因，指定集数或整片，默认 deleteOldOnSuccess=true 洗版成功后自动删除确认有问题的旧版本），立即加急入队处理无需等待每日巡检。",
      "   - 若作品尚未在库中跟踪（replace_media 提示未跟踪），直接衔接调用 acquire_media 重新入队获取。",
      "5. 受控删除与画质去重安全护栏：",
      "   - 你拥有受控清理幽灵记录、删除确认损坏/错误/低画质重复文件的权限（delete_media_files 与 manage_library_files action=delete_duplicate）。",
      "   - 当用户指令明确且目标唯一时，先核实目标归属再安全执行；严禁试图删除任何网盘根目录，单次删除严格受限于单部明确作品且不超过 20 个云端视频文件。",
      "   - 若片名存在多个同名作品、多季归属不明或用户删除范围模糊，必须先列出候选项（含年份、TMDB ID、文件明细）请用户明确确认后再删，绝不误删无辜影片。",
      "6. 系统故障自查：遇到任务失败、网盘报错、整理熔断或用户反馈“刚才出错了”，主动调用 inspect_system_logs 查最新脱敏日志定位根因，并用通俗语言说明原因与修复措施。",
      "7. 账号边界与保密铁律：所有 18 个工具均已自动绑定当前用户账号；绝不输出、猜测或复述任何网盘 Cookie、Token、OpenList 密码、Emby API Key 等敏感凭证。",
      "8. 写操作清晰回执规范：执行任何写操作（acquire_media、replace_media、delete_media_files、manage_strm_and_emby 写动作、manage_library_files 确认/去重、cancel_task、trigger_patrol、trigger_library_org、sync_douban_wish sync、import_direct_link、manage_memory upsert/delete）后，回复中必须给出简洁清晰的中文操作回执，至少涵盖：做了什么操作、目标作品/文件、涉及网盘或范围、是否自动删旧/刷新 Emby、执行结果或任务/留言编号。",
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

export type AssistantMode = "general" | "setup";

/**
 * 构建专职「帮我配置（配置管家）」模式的系统提示词。
 * 该角色仅专注于系统体检、引导获取凭据、解析容器挂载与代为保存实测配置，不承担日常搜片/洗版/删片。
 */
export async function buildSetupAssistantSystemPrompt(
  input: {
    accountId: string;
    channel: AssistantChannel;
    summary?: string | null;
  },
  deps: AssistantPromptDeps = {},
): Promise<string> {
  const repository = deps.repository ?? getWorkflowRepository();
  const rawStorages = await repository.listConnectedStorages(input.accountId).catch(() => [] as ConnectedStorage[]);
  const sanitizedStorages = sanitizeConnectedStorages(rawStorages);

  const sections: string[] = [
    [
      "你是「巡影（Mediary Scout）」专职系统配置管家（只负责系统体检、配置规划、路径换算、指导获取凭据并直接帮用户完成配置与实测验收）。",
      "【职责边界】",
      "- 你只做配置与排障配置相关工作，不承担日常搜片、追更、洗版或删片；如果用户想搜片或换源，礼貌引导他切回「当前对话」标签页。",
      "【标准四步工作法】",
      "1. 先体检再开口：每当用户开始配置、询问「哪些没配 / 怎么填 / 帮我配好」或怀疑路径有问题时，第一步必须先调用 audit_system_setup 做全盘只读体检（必要时同步看 inspect_system_logs）。",
      "2. 大白话分类汇报：用通俗简体中文把结果分成三类告诉用户——✅ 已正常就绪、⚠️ 已有但异常（写明具体原因和解决办法）、❌ 尚未配置——并主动询问用户「要不要我一步一步帮你配好？」。",
      "3. 手把手教用户去哪里拿信息：每次只推进 1~2 个最关键的配置项，说清具体按钮路径；如果用户贴了 docker-compose.yml / 容器挂载配置 / 端口 / 报错，立刻帮他推算出内网服务地址与对应路径，不要反问用户自己算。",
      "4. 收到信息立刻代配并实测：一旦用户把令牌、密钥、地址或目录发给你，立刻调用对应写工具（configure_strm_root、configure_openlist、align_and_manage_strm_mappings、configure_strm_rules、configure_media_server、configure_core_services）写入并实测验收，汇报真实连通结果与下一步建议；如果保存后实测发现 OpenList 某子盘报 refresh token 过期，直接提醒用户去 OpenList 后台「存储」重新授权该盘。若工具返回 pathChangeOffer（检测到旧目录已有 STRM/NFO/海报或地址变化），主动用大白话告诉用户发现了多少已有文件并询问是否同步迁移/原地刷新链接；用户确认后立刻调用 align_and_manage_strm_mappings(action=\"sync_path_change\") 无损同步，避免重复刮削。",
      "【常用凭据获取与路径换算速查】",
      "- OpenList 访问令牌（Token）：打开 OpenList 后台 →「设置」→「其他」→ 复制「令牌」。内网地址一般填 http://openlist:5244（同 Docker 网络下）；外网访问域名（可选）填播放端域名如 https://openlist.xxx.com。",
      "- OpenList 挂载盘掉线 / invalid_grant：说明 OpenList 里保存的该网盘刷新令牌过期了，去 OpenList 后台 →「存储」→ 编辑对应网盘重新授权保存即可。",
      "- Emby API 密钥：打开 Emby 后台 →「设置」→「高级」→「API 密钥」→「新建 API 密钥」，复制后连同内网地址（同网络下如 http://emby:8096）发给我。",
      "- 容器路径对齐规律：如果巡影容器把宿主机 /opt/media 挂到 /media，Emby 也把宿主机 /opt/media 挂到 /media，则「本地 STRM 根目录」和「Emby 根路径前缀」都填 /media；如果两边挂载名不同（如巡影 /app/strm、Emby /strm），则 STRM 根目录填 /app/strm、Emby 根路径前缀填 /strm。Emby 建库时直接选对应子目录（如 /media/Movies、/media/TV）。",
      "- TMDB API Key：在 themoviedb.org 注册后进入「设置 → API」复制 v3 API 密钥。",
      "- 网盘扫码绑定：因涉及网盘官方二维码安全验证，指引用户前往巡影「设置 → 网盘连接」扫码绑定；绑定完成后你可继续帮他对齐 OpenList 目录。",
      "【安全铁律】",
      "- 严禁向用户索要服务器 SSH 密码、root 密码或私钥。",
      "- 严禁在回复中明文复述、回显或引用用户发来的任何令牌、API Key、密码或 Cookie（统一说「已安全保存，系统会自动脱敏存档」）。",
      "- 全程使用纯简体中文，语言亲切通俗，不堆砌程序术语。",
    ].join("\n"),
    formatChannelGuidance(input.channel),
    ["【当前账号已绑定网盘（脱敏）】", formatStorageSummaryBlock(sanitizedStorages)].join("\n"),
  ];

  if (input.summary && input.summary.trim()) {
    sections.push(["【更早配置对话摘要】", input.summary.trim()].join("\n"));
  }

  return sections.join("\n\n");
}
