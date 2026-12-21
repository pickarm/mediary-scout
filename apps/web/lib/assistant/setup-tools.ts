import { access, constants as fsConstants } from "node:fs/promises";
import { tool, type ToolSet } from "ai";
import type { Pool } from "pg";
import { z } from "zod";
import {
  DEFAULT_ACCOUNT_ID,
  SELECTION_PREFERENCE_MAX_LENGTH,
  getStorageBrand,
  isRegisteredStorageProvider,
  llmConfigError,
  normalizeSelectionPreference,
  type ConnectedStorage,
  type WorkflowRepository,
} from "@media-track/workflow";
import {
  MAX_MEDIA_SERVER_DELAY_SECONDS,
  MEDIA_SERVER_SETTING_KEYS,
  readMediaServerConfig,
  validateMediaServerUrl,
} from "@media-track/workflow/media-server-refresh";
import type { StrmStore } from "@media-track/workflow/strm";
import { isDemoMode } from "../demo-mode";
import {
  getDoubanWishConfigView,
  saveDoubanWishConfigForAccount,
  testDoubanConnectionForAccount,
} from "../douban-runtime";
import { getLibraryDatabasePool } from "../library-database";
import { readMessagingConnections } from "../messaging/config";
import { getMessagingConnectionHealthList } from "../messaging/worker";
import { probePanSou, validatePanSouBaseUrlFormat } from "../pansou-probe";
import {
  autoAlignStrmMappings,
  browseOpenListDirectory,
  createStrmMapping,
  deleteStrmMapping,
  detectMappingPathChangeOffer,
  detectSettingsPathChangeOffer,
  getStrmOverview,
  getStrmRootSettingStatus,
  getStrmStore,
  runStrmPathSync,
  saveStrmRootDirSetting,
  saveStrmSettings,
  startStrmJob,
  testOpenListConnection,
  updateStrmMapping,
  type StrmPathChangeOffer,
  type StrmPathSyncRequest,
  type StrmRunAction,
} from "../strm-runtime";
import { redactSensitiveString } from "../system-log-redact";
import { querySystemLogs, recordSystemLog } from "../system-log-store";
import {
  DAILY_SWEEP_TIMES_SETTING_KEY,
  DAILY_SWEEP_TIME_SETTING_KEY,
  PANSOU_BASE_URL_SETTING_KEY,
  PANSOU_HEALTH_SETTING_KEY,
  PREFERRED_LANGUAGE_SETTING_KEY,
  PROWLARR_API_KEY_SETTING_KEY,
  PROWLARR_BASE_URL_SETTING_KEY,
  SELECTION_PREFERENCE_SETTING_KEY,
  TMDB_API_KEY_SETTING_KEY,
  getAccountScopedSettings,
  getPreferredLanguage,
  getSelectionPreference,
  getWorkflowRepository,
  isMultiUserEnabled,
  resolveAgentModelConfig,
} from "../workflow-runtime";
import type { AssistantToolReceipt } from "./session-store";

export const SETUP_TOOL_NAMES = [
  "audit_system_setup",
  "configure_strm_root",
  "configure_openlist",
  "align_and_manage_strm_mappings",
  "configure_strm_rules",
  "configure_media_server",
  "configure_core_services",
  "inspect_system_logs",
] as const;

export type SetupToolName = (typeof SETUP_TOOL_NAMES)[number];

export interface CommonMountProbeResult {
  path: string;
  exists: boolean;
  writable: boolean;
}

export interface MediaServerProbeResult {
  channel: "emby" | "jellyfin" | "plex" | "webhook";
  ok: boolean;
  statusCode?: number;
  serverName?: string;
  version?: string;
  message: string;
}

export interface SetupToolsDeps {
  repository?: WorkflowRepository;
  pool?: Pool;
  strmStore?: StrmStore;
  env?: NodeJS.ProcessEnv;
  isRehearsal?: () => boolean;
  isDemo?: () => boolean;
  isMultiUser?: () => boolean;
  fetchImpl?: typeof fetch;
  probeDirs?: (paths: readonly string[]) => Promise<CommonMountProbeResult[]>;
  getStrmRootStatusFn?: typeof getStrmRootSettingStatus;
  saveStrmRootFn?: typeof saveStrmRootDirSetting;
  getStrmOverviewFn?: typeof getStrmOverview;
  saveStrmSettingsFn?: typeof saveStrmSettings;
  testOpenListFn?: typeof testOpenListConnection;
  browseOpenListFn?: typeof browseOpenListDirectory;
  autoAlignMappingsFn?: typeof autoAlignStrmMappings;
  createMappingFn?: typeof createStrmMapping;
  updateMappingFn?: typeof updateStrmMapping;
  deleteMappingFn?: typeof deleteStrmMapping;
  startStrmJobFn?: typeof startStrmJob;
  probePanSouFn?: typeof probePanSou;
  getDoubanConfigFn?: typeof getDoubanWishConfigView;
  saveDoubanConfigFn?: typeof saveDoubanWishConfigForAccount;
  testDoubanFn?: typeof testDoubanConnectionForAccount;
  readMessagingFn?: typeof readMessagingConnections;
  getMessagingHealthFn?: typeof getMessagingConnectionHealthList;
  queryLogsFn?: typeof querySystemLogs;
  recordLogFn?: typeof recordSystemLog;
  resolveModelConfigFn?: typeof resolveAgentModelConfig;
}

export interface CreateSetupToolsInput {
  accountId: string;
  onToolReceipt?: (receipt: AssistantToolReceipt) => void;
  onSecretInput?: (secret: string) => void;
  deps?: SetupToolsDeps;
}

const COMMON_MOUNT_CANDIDATES = ["/media", "/strm", "/app/strm", "/mnt", "/data"] as const;
const MAX_ROOT_MOUNT_PROBES = 6;
const MEDIA_SERVER_PROBE_TIMEOUT_MS = 6_000;
const TIME_HH_MM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

function scrubText(raw: unknown, maxLen = 260): string {
  const str = raw instanceof Error ? raw.message : String(raw ?? "");
  return redactSensitiveString(str, maxLen);
}

function summarizeStorageBindings(storages: readonly ConnectedStorage[]) {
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
        hasRootDir: Boolean(s.rootCid?.trim()),
        hasMoviesDir: Boolean(s.moviesCid?.trim()),
        hasTvDir: Boolean(s.tvCid?.trim()),
        hasAnimeDir: Boolean(s.animeCid?.trim()),
      };
    });
}

async function defaultProbeCommonDirs(
  paths: readonly string[],
): Promise<CommonMountProbeResult[]> {
  const results: CommonMountProbeResult[] = [];
  for (const dirPath of paths) {
    let exists = false;
    let writable = false;
    try {
      await access(dirPath, fsConstants.R_OK);
      exists = true;
      try {
        await access(dirPath, fsConstants.W_OK);
        writable = true;
      } catch {
        writable = false;
      }
    } catch {
      exists = false;
      writable = false;
    }
    results.push({ path: dirPath, exists, writable });
  }
  return results;
}

async function probeMediaServerEndpoint(input: {
  channel: "emby" | "jellyfin" | "plex" | "webhook";
  url: string;
  apiKeyOrToken?: string;
  fetchImpl?: typeof fetch;
}): Promise<MediaServerProbeResult> {
  const fetcher = input.fetchImpl ?? fetch;
  if (input.channel === "webhook") {
    return {
      channel: "webhook",
      ok: true,
      message: "已保存 Webhook 回调地址（Webhook 仅在真实入库刷新时触发，不做 GET 探测）。",
    };
  }
  const cleanUrl = input.url.replace(/\/+$/, "");
  const token = (input.apiKeyOrToken ?? "").trim();
  if (!token) {
    return {
      channel: input.channel,
      ok: false,
      message: `已填写 ${input.channel} 地址，但缺少访问密钥/令牌，无法实测连通性。`,
    };
  }

  try {
    if (input.channel === "emby" || input.channel === "jellyfin") {
      const res = await fetcher(`${cleanUrl}/System/Info`, {
        method: "GET",
        headers: { "X-Emby-Token": token, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(MEDIA_SERVER_PROBE_TIMEOUT_MS),
      });
      if (!res.ok) {
        return {
          channel: input.channel,
          ok: false,
          statusCode: res.status,
          message:
            res.status === 401 || res.status === 403
              ? `${input.channel === "emby" ? "Emby" : "Jellyfin"} 鉴权失败（HTTP ${res.status}），请核对 API 密钥是否正确。`
              : `${input.channel === "emby" ? "Emby" : "Jellyfin"} 接口返回异常（HTTP ${res.status}）。`,
        };
      }
      const data = (await res.json().catch(() => ({}))) as {
        ServerName?: unknown;
        Version?: unknown;
      };
      const serverName = typeof data.ServerName === "string" ? data.ServerName.trim() : undefined;
      const version = typeof data.Version === "string" ? data.Version.trim() : undefined;
      return {
        channel: input.channel,
        ok: true,
        statusCode: res.status,
        ...(serverName ? { serverName } : {}),
        ...(version ? { version } : {}),
        message: `连接 ${input.channel === "emby" ? "Emby" : "Jellyfin"} 成功${serverName ? `（服务器：${serverName}${version ? `，版本 ${version}` : ""}）` : ""}。`,
      };
    }

    // Plex 探活
    const res = await fetcher(`${cleanUrl}/identity`, {
      method: "GET",
      headers: { "X-Plex-Token": token, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(MEDIA_SERVER_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) {
      return {
        channel: "plex",
        ok: false,
        statusCode: res.status,
        message:
          res.status === 401 || res.status === 403
            ? `Plex 鉴权失败（HTTP ${res.status}），请核对 X-Plex-Token 是否正确。`
            : `Plex 接口返回异常（HTTP ${res.status}）。`,
      };
    }
    return {
      channel: "plex",
      ok: true,
      statusCode: res.status,
      message: "连接 Plex 成功。",
    };
  } catch (error) {
    return {
      channel: input.channel,
      ok: false,
      message: `连接 ${input.channel} 失败：${scrubText(error, 180)}`,
    };
  }
}

async function resolveIsOwner(
  accountId: string,
  repository: WorkflowRepository,
  isMultiUser: () => boolean,
): Promise<boolean> {
  if (!isMultiUser()) return true;
  if (accountId === DEFAULT_ACCOUNT_ID) return true;
  const account = await repository.getAccountById(accountId).catch(() => null);
  return Boolean(account?.isOwner);
}

interface SetupChecklistItem {
  key: string;
  label: string;
  status: "ok" | "warning" | "missing";
  summary: string;
  howToGet: string;
}

async function probeOpenListMounts(input: {
  accountId: string;
  browseFn: typeof browseOpenListDirectory;
  maxDirs?: number;
}): Promise<{
  rootItems: Array<{ name: string; path: string; isDir: boolean }>;
  mountChecks: Array<{ path: string; ok: boolean; childCount?: number; message: string }>;
}> {
  const rootRes = await input.browseFn(input.accountId, "/", { refresh: false });
  const rootDirs = rootRes.items.filter((it) => it.isDir);
  const targets = rootDirs.slice(0, input.maxDirs ?? MAX_ROOT_MOUNT_PROBES);
  const mountChecks: Array<{ path: string; ok: boolean; childCount?: number; message: string }> =
    [];
  for (const dir of targets) {
    try {
      const child = await input.browseFn(input.accountId, dir.path, { refresh: false });
      mountChecks.push({
        path: dir.path,
        ok: true,
        childCount: child.items.length,
        message: `可读（发现 ${child.items.length} 项）`,
      });
    } catch (error) {
      mountChecks.push({
        path: dir.path,
        ok: false,
        message: scrubText(error, 260),
      });
    }
  }
  return {
    rootItems: rootRes.items.map((it) => ({ name: it.name, path: it.path, isDir: it.isDir })),
    mountChecks,
  };
}

/**
 * 构建专职「帮我配置（配置管家）」工具集（8 个工具，全链路体检 + 实测保存 + 强脱敏）。
 */
export function createSetupAssistantTools(input: CreateSetupToolsInput): ToolSet {
  const deps = input.deps ?? {};
  const resolveRepo = () => deps.repository ?? getWorkflowRepository();
  const resolvePool = () => deps.pool ?? getLibraryDatabasePool();
  const env = deps.env ?? process.env;
  const isRehearsal = () => (deps.isRehearsal ? deps.isRehearsal() : env.MEDIA_TRACK_REHEARSAL === "1");
  const isDemo = () => (deps.isDemo ? deps.isDemo() : isDemoMode());
  const isMultiUser = () => (deps.isMultiUser ? deps.isMultiUser() : isMultiUserEnabled());

  const captureSecret = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && trimmed.length >= 6) {
      input.onSecretInput?.(trimmed);
    }
  };

  const emitReceipt = (toolName: SetupToolName, isWrite: boolean, ok: boolean, summary: string) => {
    input.onToolReceipt?.({
      toolName,
      isWrite,
      ok,
      summary: scrubText(summary, 180),
    });
  };

  const executeWithReceipt = async <T extends { ok: boolean; summary?: string }>(
    toolName: SetupToolName,
    isWrite: boolean,
    fn: () => Promise<T>,
  ): Promise<T | { ok: false; error: string }> => {
    if (isWrite && isDemo()) {
      const msg = "演示模式禁止修改任何系统配置。";
      emitReceipt(toolName, true, false, msg);
      return { ok: false, error: msg };
    }
    if (isWrite && isRehearsal()) {
      const msg = "演练隔离模式禁止写入或修改生产配置。";
      emitReceipt(toolName, true, false, msg);
      return { ok: false, error: msg };
    }
    try {
      const res = await fn();
      emitReceipt(toolName, isWrite, Boolean(res.ok), res.summary ?? (res.ok ? "已完成" : "未完成"));
      return res;
    } catch (error) {
      const safeMsg = scrubText(error, 260);
      emitReceipt(toolName, isWrite, false, safeMsg);
      return { ok: false, error: safeMsg };
    }
  };

  const browseOpenList = deps.browseOpenListFn ?? browseOpenListDirectory;
  const testOpenList = deps.testOpenListFn ?? testOpenListConnection;
  const getStrmOverviewFn = deps.getStrmOverviewFn ?? getStrmOverview;
  const getStrmRootStatusFn = deps.getStrmRootStatusFn ?? getStrmRootSettingStatus;
  const saveStrmRootFn = deps.saveStrmRootFn ?? saveStrmRootDirSetting;
  const saveStrmSettingsFn = deps.saveStrmSettingsFn ?? saveStrmSettings;
  const autoAlignFn = deps.autoAlignMappingsFn ?? autoAlignStrmMappings;
  const createMappingFn = deps.createMappingFn ?? createStrmMapping;
  const updateMappingFn = deps.updateMappingFn ?? updateStrmMapping;
  const deleteMappingFn = deps.deleteMappingFn ?? deleteStrmMapping;
  const startStrmJobFn = deps.startStrmJobFn ?? startStrmJob;
  const probeDirs = deps.probeDirs ?? defaultProbeCommonDirs;
  const probePanSouFn = deps.probePanSouFn ?? probePanSou;
  const getDoubanFn = deps.getDoubanConfigFn ?? getDoubanWishConfigView;
  const saveDoubanFn = deps.saveDoubanConfigFn ?? saveDoubanWishConfigForAccount;
  const testDoubanFn = deps.testDoubanFn ?? testDoubanConnectionForAccount;
  const readMessagingFn = deps.readMessagingFn ?? readMessagingConnections;
  const getMessagingHealthFn = deps.getMessagingHealthFn ?? getMessagingConnectionHealthList;
  const queryLogsFn = deps.queryLogsFn ?? querySystemLogs;
  const recordLogFn = deps.recordLogFn ?? recordSystemLog;
  const resolveModelFn = deps.resolveModelConfigFn ?? resolveAgentModelConfig;

  const auditSystemSetupTool = tool({
    description:
      "全面体检当前账号与服务器的全部配置状态（网盘、AI 模型、TMDB/PanSou/Prowlarr、本地 STRM 根目录及容器挂载点、OpenList 与各挂载盘可读性、STRM 映射与刮削、Emby/Jellyfin/Plex、豆瓣想看、消息机器人与最近错误日志）。所有凭据严格脱敏。",
    inputSchema: z.object({
      probeOpenList: z.boolean().optional().describe("是否实时测试 OpenList 连通性，默认 true"),
      probeDriveMounts: z.boolean().optional().describe("OpenList 连通后是否浅测根目录前 6 个挂载盘，默认 true"),
      probeMediaServers: z.boolean().optional().describe("是否实时探活已配置的 Emby/Jellyfin/Plex，默认 true"),
    }),
    execute: async (args) =>
      executeWithReceipt("audit_system_setup", false, async () => {
        const repository = resolveRepo();
        const scopedSettings = getAccountScopedSettings(input.accountId, repository);
        const isOwner = await resolveIsOwner(input.accountId, repository, isMultiUser);

        const [
          rawStorages,
          modelConfigRes,
          tmdbOwn,
          pansouUrl,
          pansouHealth,
          prowlarrUrl,
          prowlarrKey,
          preferredLanguage,
          selectionPreference,
          dailySweepTimesRaw,
          dailySweepTimeLegacy,
          strmRootStatus,
          commonMounts,
          strmOverview,
          mediaServerCfg,
          doubanView,
          messagingConns,
          messagingHealth,
          recentErrors,
        ] = await Promise.all([
          repository.listConnectedStorages(input.accountId).catch(() => [] as ConnectedStorage[]),
          resolveModelFn(scopedSettings, env)
            .then((cfg) => ({
              ready: llmConfigError(cfg) === null && !(cfg.source === "free-preset" && !cfg.apiKey),
              source: cfg.source,
              model: cfg.modelId,
              hasApiKey: Boolean(cfg.apiKey?.trim()),
              error: llmConfigError(cfg),
            }))
            .catch((err) => ({
              ready: false,
              source: "unknown",
              model: "",
              hasApiKey: false,
              error: scrubText(err, 120),
            })),
          scopedSettings.getOwnSetting?.(TMDB_API_KEY_SETTING_KEY).catch(() => null) ??
            scopedSettings.getSetting(TMDB_API_KEY_SETTING_KEY).catch(() => null),
          scopedSettings.getSetting(PANSOU_BASE_URL_SETTING_KEY).catch(() => null),
          scopedSettings.getSetting(PANSOU_HEALTH_SETTING_KEY).catch(() => null),
          scopedSettings.getSetting(PROWLARR_BASE_URL_SETTING_KEY).catch(() => null),
          scopedSettings.getSetting(PROWLARR_API_KEY_SETTING_KEY).catch(() => null),
          getPreferredLanguage(scopedSettings).catch(() => undefined),
          getSelectionPreference(scopedSettings).catch(() => undefined),
          scopedSettings.getSetting(DAILY_SWEEP_TIMES_SETTING_KEY).catch(() => null),
          scopedSettings.getSetting(DAILY_SWEEP_TIME_SETTING_KEY).catch(() => null),
          getStrmRootStatusFn({ repository, accountId: input.accountId }).catch(() => null),
          probeDirs(COMMON_MOUNT_CANDIDATES).catch(() => [] as CommonMountProbeResult[]),
          getStrmOverviewFn(input.accountId, {
            ...(deps.strmStore ? { store: deps.strmStore } : {}),
            repository,
          }).catch(() => null),
          readMediaServerConfig(scopedSettings).catch(() => ({
            emby: null,
            jellyfin: null,
            plex: null,
            webhookUrl: null,
            delaySeconds: 5,
          })),
          getDoubanFn(input.accountId).catch(() => null),
          readMessagingFn(input.accountId, repository).catch(() => []),
          Promise.resolve(getMessagingHealthFn(input.accountId)),
          isOwner
            ? queryLogsFn({ scope: "errors", limit: 5 }).catch(() => [])
            : Promise.resolve([]),
        ]);

        // 统计库管理扫描目录数（容错无 DB 场景）
        let scanRootsCount = 0;
        if (deps.pool || process.env.MEDIA_TRACK_POSTGRES_URL?.trim()) {
          try {
            const scanRes = await resolvePool().query<{ cnt: string }>(
              `SELECT COUNT(*)::text AS cnt FROM library_scan_roots WHERE account_id = $1`,
              [input.accountId],
            );
            scanRootsCount = Number(scanRes.rows[0]?.cnt ?? 0);
          } catch {
            scanRootsCount = 0;
          }
        }

        const storages = summarizeStorageBindings(rawStorages);
        const tmdbHasCustom = Boolean(tmdbOwn?.trim());
        const tmdbHasEnv = Boolean(env.TMDB_API_KEY?.trim() || env.MEDIA_TRACK_TMDB_API_KEY?.trim());

        // OpenList 实测与子挂载目录浅测
        const olSettings = strmOverview?.settings ?? null;
        let openlistProbe: { ok: boolean; message: string; rootCount?: number } | null = null;
        let openlistMounts: Array<{ path: string; ok: boolean; childCount?: number; message: string }> =
          [];
        let openlistRootItems: Array<{ name: string; path: string; isDir: boolean }> = [];

        if (args.probeOpenList !== false && olSettings?.openlistBaseUrl?.trim()) {
          try {
            openlistProbe = await testOpenList(input.accountId, undefined, {
              ...(deps.strmStore ? { store: deps.strmStore } : {}),
            });
          } catch (error) {
            openlistProbe = { ok: false, message: scrubText(error, 200) };
          }
          if (openlistProbe.ok && args.probeDriveMounts !== false) {
            try {
              const mountResult = await probeOpenListMounts({
                accountId: input.accountId,
                browseFn: browseOpenList,
              });
              openlistRootItems = mountResult.rootItems;
              openlistMounts = mountResult.mountChecks;
            } catch (error) {
              openlistMounts = [{ path: "/", ok: false, message: scrubText(error, 200) }];
            }
          }
        }

        // 媒体服务器只读探活
        const [rawEmbyUrl, rawEmbyKey, rawJellyfinUrl, rawJellyfinKey, rawPlexUrl, rawPlexToken] =
          await Promise.all([
            scopedSettings.getSetting(MEDIA_SERVER_SETTING_KEYS.embyUrl).catch(() => null),
            scopedSettings.getSetting(MEDIA_SERVER_SETTING_KEYS.embyApiKey).catch(() => null),
            scopedSettings.getSetting(MEDIA_SERVER_SETTING_KEYS.jellyfinUrl).catch(() => null),
            scopedSettings.getSetting(MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey).catch(() => null),
            scopedSettings.getSetting(MEDIA_SERVER_SETTING_KEYS.plexUrl).catch(() => null),
            scopedSettings.getSetting(MEDIA_SERVER_SETTING_KEYS.plexToken).catch(() => null),
          ]);
        const embyUrl = mediaServerCfg.emby?.url ?? (rawEmbyUrl?.trim() || "");
        const embyApiKey = mediaServerCfg.emby?.apiKey ?? (rawEmbyKey?.trim() || "");
        const jellyfinUrl = mediaServerCfg.jellyfin?.url ?? (rawJellyfinUrl?.trim() || "");
        const jellyfinApiKey = mediaServerCfg.jellyfin?.apiKey ?? (rawJellyfinKey?.trim() || "");
        const plexUrl = mediaServerCfg.plex?.url ?? (rawPlexUrl?.trim() || "");
        const plexToken = mediaServerCfg.plex?.token ?? (rawPlexToken?.trim() || "");

        const mediaProbes: MediaServerProbeResult[] = [];
        if (args.probeMediaServers !== false) {
          if (embyUrl) {
            mediaProbes.push(
              await probeMediaServerEndpoint({
                channel: "emby",
                url: embyUrl,
                apiKeyOrToken: embyApiKey,
                ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
              }),
            );
          }
          if (jellyfinUrl) {
            mediaProbes.push(
              await probeMediaServerEndpoint({
                channel: "jellyfin",
                url: jellyfinUrl,
                apiKeyOrToken: jellyfinApiKey,
                ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
              }),
            );
          }
          if (plexUrl) {
            mediaProbes.push(
              await probeMediaServerEndpoint({
                channel: "plex",
                url: plexUrl,
                apiKeyOrToken: plexToken,
                ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
              }),
            );
          }
        }

        // 构造结构化体检清单
        const checklist: SetupChecklistItem[] = [];
        const activeStorages = storages.filter((s) => s.status === "active");
        const frozenStorages = storages.filter((s) => s.status === "frozen");
        checklist.push({
          key: "storages",
          label: "网盘连接",
          status:
            activeStorages.length === 0
              ? "missing"
              : frozenStorages.length > 0
                ? "warning"
                : "ok",
          summary:
            storages.length === 0
              ? "尚未绑定任何网盘"
              : `已绑定 ${storages.length} 个网盘（可用 ${activeStorages.length} 个${frozenStorages.length > 0 ? `，冻结 ${frozenStorages.length} 个` : ""}）`,
          howToGet: "请前往巡影「设置 → 网盘连接」扫码绑定 115 / 夸克 / 光鸭 / 天翼 / UC / 123。",
        });

        checklist.push({
          key: "llm",
          label: "AI 对话模型",
          status: modelConfigRes.ready ? "ok" : "missing",
          summary: modelConfigRes.ready
            ? `已就绪（模型：${modelConfigRes.model || "默认"}，来源：${modelConfigRes.source}）`
            : `未就绪（${modelConfigRes.error || "缺少 API Key 或模型配置"}）`,
          howToGet: "请前往「设置 → 资源与服务」填写兼容 OpenAI 接口的 API 地址、模型名与密钥。",
        });

        checklist.push({
          key: "tmdb",
          label: "TMDB 影视元数据",
          status: tmdbHasCustom || tmdbHasEnv ? "ok" : "missing",
          summary: tmdbHasCustom
            ? "已配置账号独立 TMDB API Key"
            : tmdbHasEnv
              ? "已通过环境变量全局配置 TMDB API Key"
              : "未配置 TMDB API Key",
          howToGet: "在 themoviedb.org 注册后进入「设置 → API」复制 v3 API 密钥发给我即可。",
        });

        checklist.push({
          key: "pansou",
          label: "PanSou 搜源服务",
          status: pansouUrl?.trim() ? (pansouHealth === "ok" ? "ok" : "warning") : "missing",
          summary: pansouUrl?.trim()
            ? `已配置：${pansouUrl.trim()}（健康状态：${pansouHealth || "待检测"}）`
            : "未配置 PanSou 地址",
          howToGet: "填入巡影容器能访问到的 PanSou 地址（如同网络下 http://pansou:8888）。",
        });

        const writableCommon = commonMounts.filter((m) => m.exists && m.writable).map((m) => m.path);
        checklist.push({
          key: "strm_root",
          label: "本地 STRM 根目录",
          status: strmRootStatus?.sentinelHealthy
            ? "ok"
            : strmRootStatus?.strmRoot
              ? "warning"
              : "missing",
          summary: strmRootStatus
            ? `当前：${strmRootStatus.strmRoot}（来源：${strmRootStatus.source}，${strmRootStatus.sentinelHealthy ? "读写暗哨正常" : strmRootStatus.sentinelMessage}）${writableCommon.length > 0 ? `；容器可写目录：${writableCommon.join("、")}` : ""}`
            : "暂无法读取 STRM 根目录状态",
          howToGet: "确保巡影与 Emby 挂载了同一个宿主机目录（例如 /opt/media:/media），然后由我帮您设置为 /media。",
        });

        const failedMounts = openlistMounts.filter((m) => !m.ok);
        checklist.push({
          key: "openlist",
          label: "OpenList 连接与挂载盘",
          status: !olSettings?.openlistBaseUrl?.trim()
            ? "missing"
            : openlistProbe && !openlistProbe.ok
              ? "warning"
              : failedMounts.length > 0
                ? "warning"
                : "ok",
          summary: !olSettings?.openlistBaseUrl?.trim()
            ? "未配置 OpenList 服务地址"
            : openlistProbe && !openlistProbe.ok
              ? `连接异常：${openlistProbe.message}`
              : failedMounts.length > 0
                ? `OpenList 主服务已通，但 ${failedMounts.length} 个挂载目录异常：${failedMounts.map((m) => `${m.path}（${m.message}）`).join("；")}`
                : `已配置 ${olSettings.openlistBaseUrl}${openlistRootItems.length > 0 ? `，根目录可见 ${openlistRootItems.filter((i) => i.isDir).map((i) => i.path).join("、")}` : ""}`,
          howToGet: "在 OpenList 后台「设置 → 其他」复制「令牌（Token）」，连同内网地址（如 http://openlist:5244）和外网播放域名发给我即可。",
        });

        const mappingsEnabled = strmOverview?.counts.mappingsEnabled ?? 0;
        const mappingsTotal = strmOverview?.mappings.length ?? 0;
        checklist.push({
          key: "strm_mappings",
          label: "STRM 目录映射",
          status: mappingsEnabled > 0 ? "ok" : mappingsTotal > 0 ? "warning" : "missing",
          summary:
            mappingsTotal === 0
              ? "尚未配置任何网盘目录映射"
              : `已配置 ${mappingsTotal} 条映射（启用 ${mappingsEnabled} 条），已生成 STRM ${strmOverview?.counts.entriesTotal ?? 0} 条`,
          howToGet: "告诉我使用哪块网盘和对应 OpenList 挂载目录（如 /QK），我可以直接帮您自动探测对齐并一键应用。",
        });

        const embyProbe = mediaProbes.find((p) => p.channel === "emby");
        const hasAnyMediaServer = Boolean(
          embyUrl || jellyfinUrl || plexUrl || mediaServerCfg.webhookUrl,
        );
        checklist.push({
          key: "media_server",
          label: "媒体服务器（Emby/Jellyfin/Plex）",
          status: !hasAnyMediaServer
            ? "missing"
            : mediaProbes.some((p) => !p.ok)
              ? "warning"
              : "ok",
          summary: !hasAnyMediaServer
            ? "尚未配置 Emby / Jellyfin / Plex 刷新"
            : embyProbe
              ? embyProbe.message
              : mediaProbes.map((p) => p.message).join("；") || "已配置地址",
          howToGet: "在 Emby 后台「设置 → 高级 → API 密钥」新建一个密钥，连同 Emby 内网地址（如 http://emby:8096）发给我即可。",
        });

        checklist.push({
          key: "douban",
          label: "豆瓣「想看」自动同步",
          status: doubanView?.enabled ? "ok" : "missing",
          summary: doubanView?.enabled
            ? `已开启（UID：${doubanView.uid || "未填"}，${doubanView.hasCookie ? "已配 Cookie" : "公开 RSS 模式"}）`
            : "未开启",
          howToGet: "可去「设置 → 豆瓣想看」扫码登录，或发给我豆瓣 UID / Cookie。",
        });

        const okCount = checklist.filter((c) => c.status === "ok").length;
        const warnCount = checklist.filter((c) => c.status === "warning").length;
        const missingCount = checklist.filter((c) => c.status === "missing").length;

        return {
          ok: true,
          summary: `全盘体检完成：正常 ${okCount} 项、异常/待修 ${warnCount} 项、未配置 ${missingCount} 项`,
          isOwner,
          checklist,
          storages,
          scanRootsCount,
          aiModel: modelConfigRes,
          coreServices: {
            tmdbConfigured: tmdbHasCustom || tmdbHasEnv,
            tmdbSource: tmdbHasCustom ? "account" : tmdbHasEnv ? "env" : "none",
            pansouBaseUrl: pansouUrl?.trim() || "",
            pansouHealth: pansouHealth?.trim() || "",
            prowlarrBaseUrl: prowlarrUrl?.trim() || "",
            prowlarrHasApiKey: Boolean(prowlarrKey?.trim()),
            preferredLanguage: preferredLanguage ?? "",
            selectionPreferencePreview: (selectionPreference ?? "").trim().slice(0, 120),
            dailySweepTimes: dailySweepTimesRaw?.trim() || dailySweepTimeLegacy?.trim() || "",
          },
          strmRoot: {
            current: strmRootStatus,
            commonMounts,
          },
          openlist: {
            enabled: Boolean(olSettings?.enabled),
            baseUrl: olSettings?.openlistBaseUrl ?? "",
            playUrlPrefix: olSettings?.playUrlPrefix ?? "",
            authMode: olSettings?.openlistAuthMode ?? "token",
            hasToken: Boolean(olSettings?.hasOpenlistToken),
            hasPassword: Boolean(olSettings?.hasOpenlistPassword),
            urlEncodingMode: olSettings?.urlEncodingMode ?? "segment",
            probe: openlistProbe,
            rootItems: openlistRootItems,
            mountChecks: openlistMounts,
          },
          strmMappings: {
            counts: strmOverview?.counts ?? null,
            mappings: (strmOverview?.mappings ?? []).map((m) => ({
              id: m.id,
              storageLabel: m.storageLabel,
              connectedStorageId: m.connectedStorageId,
              openlistPath: m.openlistPath,
              localSubpath: m.localSubpath,
              embyPathPrefix: m.embyPathPrefix,
              mediaKind: m.mediaKind,
              enabled: m.enabled,
            })),
            scraperEnabled: Boolean(olSettings?.scraper.enabled),
            deleteSyncMode: olSettings?.deleteSyncMode ?? "off",
            dailyReconcileEnabled: Boolean(olSettings?.dailyReconcileEnabled),
            dailyReconcileHour: olSettings?.dailyReconcileHour ?? 3,
            hasWebhookSecret: Boolean(olSettings?.hasEmbyWebhookSecret),
            embyWebhookPath: olSettings?.embyWebhookPath ?? "",
          },
          mediaServers: {
            embyUrl,
            embyHasApiKey: Boolean(embyApiKey),
            jellyfinUrl,
            jellyfinHasApiKey: Boolean(jellyfinApiKey),
            plexUrl,
            plexHasToken: Boolean(plexToken),
            webhookUrlConfigured: Boolean(mediaServerCfg.webhookUrl),
            delaySeconds: mediaServerCfg.delaySeconds,
            probes: mediaProbes,
          },
          douban: doubanView
            ? {
                enabled: doubanView.enabled,
                uid: doubanView.uid,
                hasCookie: doubanView.hasCookie,
                syncIntervalHours: doubanView.syncIntervalHours,
                lastStatus: doubanView.lastStatus,
              }
            : null,
          messaging: {
            connectionsCount: messagingConns.length,
            enabledCount: messagingConns.filter((c) => c.enabled).length,
            health: messagingHealth.map((h) => ({
              platform: h.platform,
              status: h.status,
            })),
          },
          recentErrors: recentErrors.map((e) => ({
            timestamp: e.timestamp,
            category: e.category,
            action: e.action,
            message: redactSensitiveString(e.message, 200),
          })),
        };
      }),
  });

  const configureStrmRootTool = tool({
    description:
      "修改全局本地 STRM 根目录（例如 /media；传空字符串恢复默认）。仅站主或单用户模式可调用，保存时自动初始化读写暗哨。",
    inputSchema: z.object({
      strmRootDir: z.string().max(500).describe("容器内挂载的本地 STRM 根目录绝对路径，例如 /media；留空恢复默认"),
    }),
    execute: async (args) =>
      executeWithReceipt("configure_strm_root", true, async () => {
        const repository = resolveRepo();
        const isOwner = await resolveIsOwner(input.accountId, repository, isMultiUser);
        if (!isOwner) {
          return {
            ok: false,
            summary: "权限不足：仅站主可修改全局 STRM 根目录",
            error: "仅站主可以修改全局本地 STRM 根目录。",
          };
        }
        const status = await saveStrmRootFn(args.strmRootDir, {
          repository,
          accountId: input.accountId,
          ...(deps.strmStore ? { store: deps.strmStore } : {}),
        });
        recordLogFn({
          level: "info",
          category: "settings",
          source: "server",
          action: "配置管家修改 STRM 根目录",
          message: `已将本地 STRM 根目录设置为 ${status.strmRoot}`,
          accountId: input.accountId,
        });
        return {
          ok: true,
          summary: status.pathChangeOffer
            ? `本地 STRM 根目录已设为 ${status.strmRoot}。${status.pathChangeOffer.summary}`
            : `本地 STRM 根目录已设为 ${status.strmRoot}（${status.sentinelHealthy ? "读写暗哨正常" : status.sentinelMessage}）`,
          strmRoot: status.strmRoot,
          source: status.source,
          sentinelHealthy: status.sentinelHealthy,
          sentinelMessage: status.sentinelMessage,
          ...(status.pathChangeOffer ? { pathChangeOffer: status.pathChangeOffer } : {}),
        };
      }),
  });

  const configureOpenListTool = tool({
    description:
      "保存 OpenList 连接配置（服务地址、访问域名、访问令牌或账号密码、STRM 开关与编码方式），并在保存后自动实测连通性与根目录挂载盘可读性。",
    inputSchema: z.object({
      enabled: z.boolean().optional().describe("是否启用 STRM 生成与入库自动联动"),
      openlistBaseUrl: z.string().max(500).optional().describe("巡影容器访问 OpenList 的地址，如 http://openlist:5244"),
      playUrlPrefix: z.string().max(500).optional().describe("播放器/外网访问 OpenList 的域名，如 https://openlist.example.com"),
      openlistAuthMode: z.enum(["token", "password"]).optional().describe("认证方式：token（推荐）或 password"),
      openlistToken: z.string().max(2000).optional().describe("OpenList 后台访问令牌（留空保留旧令牌）"),
      openlistUsername: z.string().max(200).optional().describe("OpenList 用户名（仅 password 模式）"),
      openlistPassword: z.string().max(500).optional().describe("OpenList 密码（仅 password 模式，留空保留旧密码）"),
      urlEncodingMode: z.enum(["segment", "raw"]).optional().describe("STRM 链接路径编码方式，默认 segment"),
      testAfterSave: z.boolean().optional().describe("保存后是否立即实测连通性与挂载盘，默认 true"),
    }),
    execute: async (args) => {
      captureSecret(args.openlistToken);
      captureSecret(args.openlistPassword);
      return executeWithReceipt("configure_openlist", true, async () => {
        const repository = resolveRepo();
        const strmStoreForDetect = deps.strmStore ?? (deps.saveStrmSettingsFn ? null : getStrmStore());
        const beforeSettings = strmStoreForDetect
          ? await strmStoreForDetect.getSettings(input.accountId).catch(() => null)
          : null;
        const saved = await saveStrmSettingsFn(
          input.accountId,
          {
            ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
            ...(args.openlistBaseUrl !== undefined ? { openlistBaseUrl: args.openlistBaseUrl } : {}),
            ...(args.playUrlPrefix !== undefined ? { playUrlPrefix: args.playUrlPrefix } : {}),
            ...(args.openlistAuthMode !== undefined ? { openlistAuthMode: args.openlistAuthMode } : {}),
            ...(args.openlistToken !== undefined ? { openlistToken: args.openlistToken } : {}),
            ...(args.openlistUsername !== undefined ? { openlistUsername: args.openlistUsername } : {}),
            ...(args.openlistPassword !== undefined ? { openlistPassword: args.openlistPassword } : {}),
            ...(args.urlEncodingMode !== undefined ? { urlEncodingMode: args.urlEncodingMode } : {}),
          },
          {
            repository,
            ...(deps.strmStore ? { store: deps.strmStore } : {}),
          },
        );
        let pathChangeOffer: StrmPathChangeOffer | null = null;
        if (strmStoreForDetect && beforeSettings) {
          const afterSettings = await strmStoreForDetect.getSettings(input.accountId).catch(() => null);
          if (afterSettings) {
            pathChangeOffer = await detectSettingsPathChangeOffer(
              input.accountId,
              beforeSettings,
              afterSettings,
              { store: strmStoreForDetect },
            ).catch(() => null);
          }
        }

        let probeResult: { ok: boolean; message: string; rootCount?: number } | null = null;
        let mountChecks: Array<{ path: string; ok: boolean; childCount?: number; message: string }> =
          [];
        let rootItems: Array<{ name: string; path: string; isDir: boolean }> = [];

        if (args.testAfterSave !== false && saved.openlistBaseUrl.trim()) {
          probeResult = await testOpenList(input.accountId, undefined, {
            ...(deps.strmStore ? { store: deps.strmStore } : {}),
          });
          if (probeResult.ok) {
            try {
              const res = await probeOpenListMounts({
                accountId: input.accountId,
                browseFn: browseOpenList,
              });
              rootItems = res.rootItems;
              mountChecks = res.mountChecks;
            } catch (error) {
              mountChecks = [{ path: "/", ok: false, message: scrubText(error, 200) }];
            }
          }
        }

        const failedMounts = mountChecks.filter((m) => !m.ok);
        const summary = !probeResult
          ? `已保存 OpenList 连接配置（${saved.openlistBaseUrl || "未填地址"}）`
          : !probeResult.ok
            ? `已保存 OpenList 配置，但连通测试未通过：${probeResult.message}`
            : failedMounts.length > 0
              ? `OpenList 已连通，但 ${failedMounts.length} 个挂载目录异常（${failedMounts.map((m) => m.path).join("、")}）`
              : `OpenList 配置已保存并实测通过（发现 ${rootItems.filter((i) => i.isDir).length} 个挂载目录）`;

        return {
          ok: true,
          summary,
          settings: {
            enabled: saved.enabled,
            openlistBaseUrl: saved.openlistBaseUrl,
            playUrlPrefix: saved.playUrlPrefix,
            openlistAuthMode: saved.openlistAuthMode,
            hasOpenlistToken: saved.hasOpenlistToken,
            openlistTokenMask: saved.openlistTokenMask,
            hasOpenlistPassword: saved.hasOpenlistPassword,
            urlEncodingMode: saved.urlEncodingMode,
          },
          probe: probeResult,
          rootItems,
          mountChecks,
          ...(pathChangeOffer ? { pathChangeOffer } : {}),
        };
      });
    },
  });

  const alignAndManageMappingsTool = tool({
    description:
      "浏览 OpenList 目录、自动探测对齐巡影网盘与 OpenList 挂载目录（支持只预览或一键批量应用）、新增/修改/删除单条 STRM 目录映射，或在路径变更后执行无损复制迁移/原地重写 .strm 链接/刷新 Emby。",
    inputSchema: z.object({
      action: z
        .enum([
          "browse_openlist",
          "probe_align",
          "apply_align",
          "create_mapping",
          "update_mapping",
          "delete_mapping",
          "sync_path_change",
        ])
        .describe("操作类型"),
      syncAction: z
        .enum(["migrate_root", "migrate_mapping_local", "rewrite_openlist_urls", "refresh_emby_prefix"])
        .optional()
        .describe("action=sync_path_change 时的同步动作类型"),
      fromPath: z.string().max(1000).optional().describe("migrate_root 或 migrate_mapping_local 的旧路径"),
      toPath: z.string().max(1000).optional().describe("可选新路径"),
      fromOpenlistPath: z.string().max(1000).optional().describe("可选旧 OpenList 路径前缀"),
      toOpenlistPath: z.string().max(1000).optional().describe("可选新 OpenList 路径前缀"),
      overwriteExisting: z.boolean().optional().describe("复制文件时是否覆盖已存在的同名文件，默认 false"),
      path: z.string().max(1000).optional().describe("browse_openlist 时的目标路径，默认 /"),
      refresh: z.boolean().optional().describe("browse_openlist 时是否强制刷新 OpenList 缓存"),
      connectedStorageId: z.string().max(200).optional().describe("网盘连接 ID"),
      openlistMountRoot: z.string().max(1000).optional().describe("该网盘在 OpenList 下的挂载目录，如 /QK"),
      embyBasePrefix: z.string().max(1000).optional().describe("Emby 根路径前缀，如 /media"),
      copySubtitles: z.boolean().optional().describe("是否同步外挂字幕，默认 true"),
      uploadScrapedToCloud: z.boolean().optional().describe("是否将刮削元数据回传云端，默认 false"),
      mappingId: z.string().max(200).optional().describe("update_mapping / delete_mapping 时的映射 ID"),
      openlistPath: z.string().max(1000).optional().describe("单条映射的 OpenList 路径"),
      localSubpath: z.string().max(500).optional().describe("单条映射的本地 STRM 子目录，如 Movies"),
      embyPathPrefix: z.string().max(1000).optional().describe("单条映射的 Emby 路径前缀，如 /media/Movies"),
      mediaKind: z.enum(["movie", "tv", "mixed"]).optional().describe("媒体类型"),
      enabled: z.boolean().optional().describe("是否启用该映射"),
      storageLabel: z.string().max(200).optional().describe("可选网盘显示名称"),
      remoteRootId: z.string().max(300).optional().describe("可选云端根目录 ID"),
      remoteRootPath: z.string().max(1000).optional().describe("可选云端根目录路径"),
    }),
    execute: async (args) => {
      const isWrite =
        args.action === "apply_align" ||
        args.action === "create_mapping" ||
        args.action === "update_mapping" ||
        args.action === "delete_mapping" ||
        args.action === "sync_path_change";
      return executeWithReceipt("align_and_manage_strm_mappings", isWrite, async () => {
        if (args.action === "browse_openlist") {
          const res = await browseOpenList(input.accountId, args.path || "/", {
            refresh: Boolean(args.refresh),
            ...(deps.strmStore ? { store: deps.strmStore } : {}),
          });
          return {
            ok: true,
            summary: `已读取 OpenList 目录「${res.path}」（共 ${res.items.length} 项）`,
            path: res.path,
            items: res.items.slice(0, 80),
          };
        }

        if (args.action === "probe_align" || args.action === "apply_align") {
          if (!args.connectedStorageId?.trim()) {
            return { ok: false, summary: "缺少网盘连接 ID", error: "请先提供 connectedStorageId。" };
          }
          const res = await autoAlignFn(
            input.accountId,
            {
              connectedStorageId: args.connectedStorageId.trim(),
              openlistMountRoot: args.openlistMountRoot || "/",
              apply: args.action === "apply_align",
              ...(args.embyBasePrefix !== undefined ? { embyBasePrefix: args.embyBasePrefix } : {}),
              ...(args.copySubtitles !== undefined ? { copySubtitles: args.copySubtitles } : {}),
              ...(args.uploadScrapedToCloud !== undefined
                ? { uploadScrapedToCloud: args.uploadScrapedToCloud }
                : {}),
            },
            {
              ...(deps.strmStore ? { store: deps.strmStore } : {}),
              ...(deps.pool ? { pool: deps.pool } : {}),
            },
          );
          return {
            ok: true,
            summary:
              args.action === "apply_align"
                ? `一键对齐完成：新增 ${res.createdCount} 条、更新 ${res.updatedCount} 条映射`
                : `对齐探测完成：发现 ${res.candidates.length} 个巡影目录候选`,
            result: res,
          };
        }

        if (args.action === "create_mapping") {
          if (!args.connectedStorageId?.trim() || !args.openlistPath?.trim() || !args.localSubpath?.trim()) {
            return {
              ok: false,
              summary: "创建映射缺少必填参数",
              error: "创建映射需要 connectedStorageId、openlistPath 与 localSubpath。",
            };
          }
          const created = await createMappingFn(
            input.accountId,
            {
              connectedStorageId: args.connectedStorageId.trim(),
              openlistPath: args.openlistPath.trim(),
              localSubpath: args.localSubpath.trim(),
              ...(args.embyPathPrefix !== undefined ? { embyPathPrefix: args.embyPathPrefix } : {}),
              ...(args.mediaKind !== undefined ? { mediaKind: args.mediaKind } : {}),
              ...(args.copySubtitles !== undefined ? { copySubtitles: args.copySubtitles } : {}),
              ...(args.uploadScrapedToCloud !== undefined
                ? { uploadScrapedToCloud: args.uploadScrapedToCloud }
                : {}),
              ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
              ...(args.storageLabel !== undefined ? { storageLabel: args.storageLabel } : {}),
              ...(args.remoteRootId !== undefined ? { remoteRootId: args.remoteRootId } : {}),
              ...(args.remoteRootPath !== undefined ? { remoteRootPath: args.remoteRootPath } : {}),
            },
            { ...(deps.strmStore ? { store: deps.strmStore } : {}) },
          );
          return {
            ok: true,
            summary: `已新增目录映射：${created.openlistPath} → ${created.localSubpath}`,
            mapping: created,
          };
        }

        if (args.action === "update_mapping") {
          if (!args.mappingId?.trim()) {
            return { ok: false, summary: "缺少 mappingId", error: "更新映射需要提供 mappingId。" };
          }
          const strmStoreForDetect = deps.strmStore ?? (deps.updateMappingFn ? null : getStrmStore());
          const beforeMapping = strmStoreForDetect
            ? await strmStoreForDetect.getMapping(input.accountId, args.mappingId.trim()).catch(() => null)
            : null;
          const updated = await updateMappingFn(
            input.accountId,
            args.mappingId.trim(),
            {
              ...(args.openlistPath !== undefined ? { openlistPath: args.openlistPath } : {}),
              ...(args.localSubpath !== undefined ? { localSubpath: args.localSubpath } : {}),
              ...(args.embyPathPrefix !== undefined ? { embyPathPrefix: args.embyPathPrefix } : {}),
              ...(args.mediaKind !== undefined ? { mediaKind: args.mediaKind } : {}),
              ...(args.copySubtitles !== undefined ? { copySubtitles: args.copySubtitles } : {}),
              ...(args.uploadScrapedToCloud !== undefined
                ? { uploadScrapedToCloud: args.uploadScrapedToCloud }
                : {}),
              ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
              ...(args.storageLabel !== undefined ? { storageLabel: args.storageLabel } : {}),
              ...(args.remoteRootId !== undefined ? { remoteRootId: args.remoteRootId } : {}),
              ...(args.remoteRootPath !== undefined ? { remoteRootPath: args.remoteRootPath } : {}),
            },
            { ...(deps.strmStore ? { store: deps.strmStore } : {}) },
          );
          let pathChangeOffer: StrmPathChangeOffer | null = null;
          if (strmStoreForDetect && beforeMapping) {
            const afterMapping = await strmStoreForDetect
              .getMapping(input.accountId, args.mappingId.trim())
              .catch(() => null);
            if (afterMapping) {
              pathChangeOffer = await detectMappingPathChangeOffer(
                input.accountId,
                beforeMapping,
                afterMapping,
                { store: strmStoreForDetect },
              ).catch(() => null);
            }
          }
          return {
            ok: true,
            summary: pathChangeOffer
              ? `已更新目录映射：${updated.openlistPath} → ${updated.localSubpath}。${pathChangeOffer.summary}`
              : `已更新目录映射：${updated.openlistPath} → ${updated.localSubpath}`,
            mapping: updated,
            ...(pathChangeOffer ? { pathChangeOffer } : {}),
          };
        }

        if (args.action === "sync_path_change") {
          if (!args.syncAction) {
            return {
              ok: false,
              summary: "缺少 syncAction 参数",
              error: "sync_path_change 需要指定 syncAction（migrate_root / migrate_mapping_local / rewrite_openlist_urls / refresh_emby_prefix）。",
            };
          }
          let req: StrmPathSyncRequest;
          if (args.syncAction === "migrate_root") {
            const repository = resolveRepo();
            const isOwner = await resolveIsOwner(input.accountId, repository, isMultiUser);
            if (!isOwner) {
              return {
                ok: false,
                summary: "权限不足：仅站主可迁移全局 STRM 根目录",
                error: "仅站主可以迁移全局本地 STRM 根目录文件。",
              };
            }
            if (!args.fromPath?.trim()) {
              return { ok: false, summary: "缺少旧目录路径 fromPath", error: "请提供旧根目录路径 fromPath。" };
            }
            req = {
              action: "migrate_root",
              fromPath: args.fromPath.trim(),
              ...(args.toPath?.trim() ? { toPath: args.toPath.trim() } : {}),
              ...(args.overwriteExisting !== undefined ? { overwriteExisting: args.overwriteExisting } : {}),
            };
          } else if (args.syncAction === "migrate_mapping_local") {
            if (!args.mappingId?.trim() || !args.fromPath?.trim()) {
              return { ok: false, summary: "缺少 mappingId 或 fromPath", error: "migrate_mapping_local 需要提供 mappingId 与旧子目录 fromPath。" };
            }
            req = {
              action: "migrate_mapping_local",
              mappingId: args.mappingId.trim(),
              fromLocalSubpath: args.fromPath.trim(),
              ...(args.toPath?.trim() ? { toLocalSubpath: args.toPath.trim() } : {}),
              ...(args.fromOpenlistPath?.trim() ? { fromOpenlistPath: args.fromOpenlistPath.trim() } : {}),
              ...(args.toOpenlistPath?.trim() ? { toOpenlistPath: args.toOpenlistPath.trim() } : {}),
              ...(args.overwriteExisting !== undefined ? { overwriteExisting: args.overwriteExisting } : {}),
            };
          } else if (args.syncAction === "rewrite_openlist_urls") {
            req = {
              action: "rewrite_openlist_urls",
              ...(args.mappingId?.trim() ? { mappingId: args.mappingId.trim() } : {}),
              ...(args.fromOpenlistPath?.trim() ? { fromOpenlistPath: args.fromOpenlistPath.trim() } : {}),
              ...(args.toOpenlistPath?.trim() ? { toOpenlistPath: args.toOpenlistPath.trim() } : {}),
            };
          } else {
            if (!args.mappingId?.trim()) {
              return { ok: false, summary: "缺少 mappingId", error: "refresh_emby_prefix 需要提供 mappingId。" };
            }
            req = { action: "refresh_emby_prefix", mappingId: args.mappingId.trim() };
          }
          const synced = await runStrmPathSync(input.accountId, req, {
            ...(deps.strmStore ? { store: deps.strmStore } : {}),
            repository: resolveRepo(),
          });
          return {
            ok: true,
            summary: synced.summary,
            result: synced,
          };
        }

        // delete_mapping
        if (!args.mappingId?.trim()) {
          return { ok: false, summary: "缺少 mappingId", error: "删除映射需要提供 mappingId。" };
        }
        await deleteMappingFn(input.accountId, args.mappingId.trim(), {
          ...(deps.strmStore ? { store: deps.strmStore } : {}),
        });
        return {
          ok: true,
          summary: `已删除目录映射 ${args.mappingId.trim()}`,
          deletedMappingId: args.mappingId.trim(),
        };
      });
    },
  });

  const configureStrmRulesTool = tool({
    description:
      "配置 STRM 刮削规则、反向防误删模式、每日定时校对时间、Emby Webhook 密钥及 OMDb/Fanart 扩展密钥，并可选立即发起存量生成或补缺刮削。",
    inputSchema: z.object({
      scraperEnabled: z.boolean().optional().describe("是否开启 TMM 级元数据与海报刮削"),
      omdbApiKey: z.string().max(300).optional().describe("可选 OMDb API Key"),
      fanartApiKey: z.string().max(300).optional().describe("可选 Fanart.tv API Key"),
      deleteSyncMode: z.enum(["off", "approval", "auto_safe"]).optional().describe("本地删片同步模式"),
      dailyReconcileEnabled: z.boolean().optional().describe("是否开启每日定时校对"),
      dailyReconcileHour: z.number().int().min(0).max(23).optional().describe("每日定时校对小时（0-23）"),
      embyWebhookSecret: z.string().max(300).optional().describe("Emby Webhook 校验密钥"),
      startSyncAction: z
        .enum(["full_sync_and_scrape", "scrape_missing", "reconcile"])
        .optional()
        .describe("保存后可选立即启动的 STRM 任务"),
    }),
    execute: async (args) => {
      captureSecret(args.embyWebhookSecret);
      captureSecret(args.omdbApiKey);
      captureSecret(args.fanartApiKey);
      return executeWithReceipt("configure_strm_rules", true, async () => {
        const repository = resolveRepo();
        const hasScraperPatch =
          args.scraperEnabled !== undefined ||
          args.omdbApiKey !== undefined ||
          args.fanartApiKey !== undefined;
        const saved = await saveStrmSettingsFn(
          input.accountId,
          {
            ...(args.deleteSyncMode !== undefined ? { deleteSyncMode: args.deleteSyncMode } : {}),
            ...(args.dailyReconcileEnabled !== undefined
              ? { dailyReconcileEnabled: args.dailyReconcileEnabled }
              : {}),
            ...(args.dailyReconcileHour !== undefined
              ? { dailyReconcileHour: args.dailyReconcileHour }
              : {}),
            ...(args.embyWebhookSecret !== undefined
              ? { embyWebhookSecret: args.embyWebhookSecret }
              : {}),
            ...(hasScraperPatch
              ? {
                  scraper: {
                    ...(args.scraperEnabled !== undefined ? { enabled: args.scraperEnabled } : {}),
                    ...(args.omdbApiKey !== undefined ? { omdbApiKey: args.omdbApiKey } : {}),
                    ...(args.fanartApiKey !== undefined ? { fanartApiKey: args.fanartApiKey } : {}),
                  },
                }
              : {}),
          },
          {
            repository,
            ...(deps.strmStore ? { store: deps.strmStore } : {}),
          },
        );

        let jobResult: { ok: boolean; message: string } | null = null;
        if (args.startSyncAction) {
          const started = await startStrmJobFn(input.accountId, {
            action: args.startSyncAction as StrmRunAction,
          });
          jobResult = { ok: started.ok, message: started.message };
        }

        return {
          ok: true,
          summary: jobResult
            ? `已保存 STRM 规则并启动任务：${jobResult.message}`
            : "已保存 STRM 刮削、防误删与定时校对规则",
          rules: {
            scraperEnabled: saved.scraper.enabled,
            hasOmdbKey: saved.scraper.hasOmdbApiKey,
            hasFanartKey: saved.scraper.hasFanartApiKey,
            deleteSyncMode: saved.deleteSyncMode,
            dailyReconcileEnabled: saved.dailyReconcileEnabled,
            dailyReconcileHour: saved.dailyReconcileHour,
            hasEmbyWebhookSecret: saved.hasEmbyWebhookSecret,
            embyWebhookPath: saved.embyWebhookPath,
          },
          ...(jobResult ? { job: jobResult } : {}),
        };
      });
    },
  });

  const configureMediaServerTool = tool({
    description:
      "配置或清空 Emby / Jellyfin / Plex / Webhook 入库刷新服务（留空 apiKeyOrToken 保留已有密钥），保存后自动只读探活并返回服务器名与版本。",
    inputSchema: z.object({
      channel: z.enum(["emby", "jellyfin", "plex", "webhook"]).describe("媒体服务器类型"),
      url: z.string().max(500).optional().describe("服务地址，如 http://emby:8096"),
      apiKeyOrToken: z.string().max(500).optional().describe("Emby/Jellyfin API Key 或 Plex Token"),
      delaySeconds: z.number().int().min(0).max(MAX_MEDIA_SERVER_DELAY_SECONDS).optional().describe("入库后延迟刷新秒数"),
      clear: z.boolean().optional().describe("为 true 时清空该通道配置"),
      testAfterSave: z.boolean().optional().describe("保存后是否立即探活，默认 true"),
    }),
    execute: async (args) => {
      captureSecret(args.apiKeyOrToken);
      if (args.channel === "webhook" && args.url) {
        try {
          const parsedWebhook = new URL(args.url.trim());
          for (const [, v] of parsedWebhook.searchParams.entries()) {
            captureSecret(v);
          }
        } catch {
          // URL 格式将在后续 validateMediaServerUrl 中统一报错
        }
      }
      return executeWithReceipt("configure_media_server", true, async () => {
        const repository = resolveRepo();
        const urlKey =
          args.channel === "emby"
            ? MEDIA_SERVER_SETTING_KEYS.embyUrl
            : args.channel === "jellyfin"
              ? MEDIA_SERVER_SETTING_KEYS.jellyfinUrl
              : args.channel === "plex"
                ? MEDIA_SERVER_SETTING_KEYS.plexUrl
                : MEDIA_SERVER_SETTING_KEYS.webhookUrl;
        const keyKey =
          args.channel === "emby"
            ? MEDIA_SERVER_SETTING_KEYS.embyApiKey
            : args.channel === "jellyfin"
              ? MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey
              : args.channel === "plex"
                ? MEDIA_SERVER_SETTING_KEYS.plexToken
                : null;

        if (args.clear) {
          await repository.setAccountSetting(input.accountId, urlKey, "");
          if (keyKey) {
            await repository.setAccountSetting(input.accountId, keyKey, "");
          }
          return {
            ok: true,
            summary: `已清空 ${args.channel} 配置`,
            channel: args.channel,
          };
        }

        const scopedSettings = getAccountScopedSettings(input.accountId, repository);
        const existingCfg = await readMediaServerConfig(scopedSettings);
        const existingUrl =
          args.channel === "emby"
            ? (existingCfg.emby?.url ?? "")
            : args.channel === "jellyfin"
              ? (existingCfg.jellyfin?.url ?? "")
              : args.channel === "plex"
                ? (existingCfg.plex?.url ?? "")
                : (existingCfg.webhookUrl ?? "");
        const existingKey =
          args.channel === "emby"
            ? (existingCfg.emby?.apiKey ?? "")
            : args.channel === "jellyfin"
              ? (existingCfg.jellyfin?.apiKey ?? "")
              : args.channel === "plex"
                ? (existingCfg.plex?.token ?? "")
                : "";

        let finalUrl = existingUrl;
        if (args.url !== undefined) {
          const check = validateMediaServerUrl(args.url, { allowQuery: args.channel === "webhook" });
          if (!check.ok) {
            return { ok: false, summary: check.message, error: check.message };
          }
          finalUrl = check.url;
          await repository.setAccountSetting(input.accountId, urlKey, finalUrl);
        }

        if (!finalUrl) {
          return {
            ok: false,
            summary: `请提供 ${args.channel} 的完整服务地址`,
            error: `请先提供 ${args.channel} 的 http:// 或 https:// 服务地址。`,
          };
        }

        let finalKey = existingKey;
        const newKey = args.apiKeyOrToken?.trim();
        if (keyKey && newKey) {
          finalKey = newKey;
          await repository.setAccountSetting(input.accountId, keyKey, newKey);
        }

        if (args.delaySeconds !== undefined) {
          await repository.setAccountSetting(
            input.accountId,
            MEDIA_SERVER_SETTING_KEYS.delaySeconds,
            String(args.delaySeconds),
          );
        }

        let probe: MediaServerProbeResult | null = null;
        if (args.testAfterSave !== false) {
          probe = await probeMediaServerEndpoint({
            channel: args.channel,
            url: finalUrl,
            apiKeyOrToken: finalKey,
            ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          });
        }

        const safeReturnUrl =
          args.channel === "webhook" ? scrubText(finalUrl, 260) : finalUrl;
        return {
          ok: true,
          summary: probe ? probe.message : `已保存 ${args.channel} 配置（${safeReturnUrl}）`,
          channel: args.channel,
          url: safeReturnUrl,
          hasCredential: Boolean(finalKey),
          ...(probe ? { probe } : {}),
        };
      });
    },
  });

  const configureCoreServicesTool = tool({
    description:
      "增量配置或清空 TMDB API Key、PanSou 地址（自动探活成功后才保存）、Prowlarr、字幕语言偏好、通用选源偏好、每日巡检时间与豆瓣想看设置。",
    inputSchema: z.object({
      tmdbApiKey: z.string().max(300).optional().describe("TMDB v3 API Key"),
      clearTmdbApiKey: z.boolean().optional().describe("清空账号独立 TMDB API Key"),
      pansouBaseUrl: z.string().max(500).optional().describe("PanSou 服务地址，如 http://pansou:8888"),
      clearPansou: z.boolean().optional().describe("清空 PanSou 配置"),
      prowlarrBaseUrl: z.string().max(500).optional().describe("Prowlarr 服务地址"),
      prowlarrApiKey: z.string().max(300).optional().describe("Prowlarr API Key"),
      clearProwlarr: z.boolean().optional().describe("清空 Prowlarr 配置"),
      preferredLanguage: z.string().max(100).optional().describe("首选字幕语言，如 zh-CN"),
      selectionPreference: z.string().max(SELECTION_PREFERENCE_MAX_LENGTH).optional().describe("通用选源偏好说明"),
      dailySweepTimes: z.array(z.string().max(10)).max(6).optional().describe("每日定时巡检时间列表，如 [\"08:00\", \"20:00\"]"),
      doubanEnabled: z.boolean().optional().describe("是否启用豆瓣想看自动同步"),
      doubanUid: z.string().max(100).optional().describe("豆瓣公开 UID"),
      doubanCookie: z.string().max(8000).optional().describe("豆瓣登录 Cookie（留空保留原值）"),
      doubanSyncIntervalHours: z.number().int().min(1).max(168).optional().describe("豆瓣同步间隔小时数"),
      testDoubanAfterSave: z.boolean().optional().describe("保存豆瓣配置后是否测试连通性，默认 true"),
    }),
    execute: async (args) => {
      captureSecret(args.tmdbApiKey);
      captureSecret(args.prowlarrApiKey);
      captureSecret(args.doubanCookie);
      return executeWithReceipt("configure_core_services", true, async () => {
        const repository = resolveRepo();
        const updates: string[] = [];
        const warnings: string[] = [];

        if (args.clearTmdbApiKey) {
          await repository.setAccountSetting(input.accountId, TMDB_API_KEY_SETTING_KEY, "");
          updates.push("已清空 TMDB API Key");
        } else if (args.tmdbApiKey !== undefined && args.tmdbApiKey.trim()) {
          await repository.setAccountSetting(
            input.accountId,
            TMDB_API_KEY_SETTING_KEY,
            args.tmdbApiKey.trim(),
          );
          updates.push("已保存 TMDB API Key");
        }

        if (args.clearPansou) {
          await repository.setAccountSetting(input.accountId, PANSOU_BASE_URL_SETTING_KEY, "");
          await repository.setAccountSetting(input.accountId, PANSOU_HEALTH_SETTING_KEY, "");
          updates.push("已清空 PanSou 地址");
        } else if (args.pansouBaseUrl !== undefined && args.pansouBaseUrl.trim()) {
          const trimmed = args.pansouBaseUrl.trim();
          const formatCheck = validatePanSouBaseUrlFormat(trimmed);
          if (!formatCheck.ok) {
            return { ok: false, summary: formatCheck.message, error: formatCheck.message };
          }
          const probe = await probePanSouFn(trimmed);
          if (!probe.ok) {
            return {
              ok: false,
              summary: `PanSou 探活失败，未覆盖原配置：${probe.message}`,
              error: probe.message,
            };
          }
          await repository.setAccountSetting(input.accountId, PANSOU_BASE_URL_SETTING_KEY, trimmed);
          await repository.setAccountSetting(input.accountId, PANSOU_HEALTH_SETTING_KEY, "ok");
          updates.push(`PanSou 已探活并保存（${trimmed}）`);
        }

        if (args.clearProwlarr) {
          await repository.setAccountSetting(input.accountId, PROWLARR_BASE_URL_SETTING_KEY, "");
          await repository.setAccountSetting(input.accountId, PROWLARR_API_KEY_SETTING_KEY, "");
          updates.push("已清空 Prowlarr 配置");
        } else {
          if (args.prowlarrBaseUrl !== undefined) {
            const trimmedProwlarr = args.prowlarrBaseUrl.trim();
            if (trimmedProwlarr) {
              const formatCheck = validatePanSouBaseUrlFormat(trimmedProwlarr);
              if (!formatCheck.ok) {
                return { ok: false, summary: `Prowlarr 地址无效：${formatCheck.message}`, error: formatCheck.message };
              }
            }
            await repository.setAccountSetting(
              input.accountId,
              PROWLARR_BASE_URL_SETTING_KEY,
              trimmedProwlarr,
            );
            updates.push("已保存 Prowlarr 地址");
          }
          if (args.prowlarrApiKey !== undefined && args.prowlarrApiKey.trim()) {
            await repository.setAccountSetting(
              input.accountId,
              PROWLARR_API_KEY_SETTING_KEY,
              args.prowlarrApiKey.trim(),
            );
            updates.push("已保存 Prowlarr API Key");
          }
        }

        if (args.preferredLanguage !== undefined) {
          await repository.setAccountSetting(
            input.accountId,
            PREFERRED_LANGUAGE_SETTING_KEY,
            args.preferredLanguage.trim(),
          );
          updates.push(`首选语言已设为「${args.preferredLanguage.trim() || "不限"}」`);
        }

        if (args.selectionPreference !== undefined) {
          const normalized = normalizeSelectionPreference(args.selectionPreference);
          if (normalized.length > SELECTION_PREFERENCE_MAX_LENGTH) {
            return {
              ok: false,
              summary: `选源偏好超出 ${SELECTION_PREFERENCE_MAX_LENGTH} 字上限`,
              error: `选源偏好最多 ${SELECTION_PREFERENCE_MAX_LENGTH} 字（当前 ${normalized.length} 字）。`,
            };
          }
          await repository.setAccountSetting(
            input.accountId,
            SELECTION_PREFERENCE_SETTING_KEY,
            normalized,
          );
          updates.push("已更新通用选源偏好");
        }

        if (args.dailySweepTimes !== undefined) {
          const cleanTimes = args.dailySweepTimes.map((t) => t.trim()).filter(Boolean);
          for (const t of cleanTimes) {
            if (!TIME_HH_MM_PATTERN.test(t)) {
              return {
                ok: false,
                summary: `巡检时间格式错误：${t}`,
                error: `每日巡检时间「${t}」格式无效，请使用 HH:MM（如 08:00）。`,
              };
            }
          }
          await repository.setAccountSetting(
            input.accountId,
            DAILY_SWEEP_TIMES_SETTING_KEY,
            JSON.stringify(cleanTimes),
          );
          await repository.setAccountSetting(
            input.accountId,
            DAILY_SWEEP_TIME_SETTING_KEY,
            cleanTimes[0] ?? "",
          );
          updates.push(`每日巡检时间已更新（${cleanTimes.join("、") || "已清空"}）`);
        }

        const hasDoubanPatch =
          args.doubanEnabled !== undefined ||
          args.doubanUid !== undefined ||
          args.doubanCookie !== undefined ||
          args.doubanSyncIntervalHours !== undefined;
        let doubanTestResult: { ok: boolean; message: string } | null = null;
        if (hasDoubanPatch) {
          await saveDoubanFn(input.accountId, {
            ...(args.doubanEnabled !== undefined ? { enabled: args.doubanEnabled } : {}),
            ...(args.doubanUid !== undefined ? { uid: args.doubanUid.trim() } : {}),
            ...(args.doubanCookie !== undefined && args.doubanCookie.trim()
              ? { cookie: args.doubanCookie.trim() }
              : {}),
            ...(args.doubanSyncIntervalHours !== undefined
              ? { syncIntervalHours: args.doubanSyncIntervalHours }
              : {}),
          });
          updates.push("已更新豆瓣想看配置");
          if (args.testDoubanAfterSave !== false) {
            try {
              const tested = await testDoubanFn(input.accountId);
              doubanTestResult = { ok: tested.ok, message: tested.message };
              if (!tested.ok) warnings.push(`豆瓣测试未通过：${tested.message}`);
            } catch (err) {
              warnings.push(`豆瓣测试失败：${scrubText(err, 120)}`);
            }
          }
        }

        if (updates.length === 0) {
          return {
            ok: false,
            summary: "未提供任何需要更新的配置项",
            error: "请至少提供一项需要修改的配置参数。",
          };
        }

        return {
          ok: true,
          summary: updates.join("；"),
          updates,
          warnings,
          ...(doubanTestResult ? { doubanTest: doubanTestResult } : {}),
        };
      });
    },
  });

  // 复用 inspect_system_logs，严格保持站主与非站主脱敏隔离
  const inspectSystemLogsTool = tool({
    description:
      "查询最近脱敏后的系统错误、警告或运行操作日志，辅助定位配置失败、OpenList 报错、Emby 刷新异常的根本原因。",
    inputSchema: z.object({
      view: z.enum(["error", "all"]).optional().describe("日志视图：error（默认）或 all"),
      category: z
        .enum(["auth", "drive", "library", "acquire", "settings", "messaging", "client", "system"])
        .optional()
        .describe("可选日志分类筛选"),
      search: z.string().trim().max(120).optional().describe("可选关键词筛选"),
      limit: z.number().int().min(1).max(50).optional().describe("返回条数，默认 20，最大 50"),
    }),
    execute: async (args) =>
      executeWithReceipt("inspect_system_logs", false, async () => {
        if (isDemo()) {
          return { ok: false, summary: "演示模式不开放系统日志查看", error: "演示模式禁止查看日志。" };
        }
        const repository = resolveRepo();
        const isOwner = await resolveIsOwner(input.accountId, repository, isMultiUser);
        const scope = args.view === "all" ? "all" : "errors";
        const limit = Math.max(1, Math.min(50, Math.floor(args.limit ?? 20)));
        const entries = await queryLogsFn({
          scope,
          ...(args.category ? { category: args.category } : {}),
          ...(args.search ? { q: args.search } : {}),
          limit: isOwner ? limit : 50,
        });
        const visible = isOwner ? entries : entries.filter((e) => e.accountId === input.accountId).slice(0, limit);
        return {
          ok: true,
          summary: `已查询最近 ${visible.length} 条${scope === "errors" ? "错误/警告" : "运行"}日志`,
          items: visible.map((e) => ({
            timestamp: e.timestamp,
            level: e.level,
            category: e.category,
            action: e.action,
            message: redactSensitiveString(e.message, 220),
          })),
        };
      }),
  });

  return {
    audit_system_setup: auditSystemSetupTool,
    configure_strm_root: configureStrmRootTool,
    configure_openlist: configureOpenListTool,
    align_and_manage_strm_mappings: alignAndManageMappingsTool,
    configure_strm_rules: configureStrmRulesTool,
    configure_media_server: configureMediaServerTool,
    configure_core_services: configureCoreServicesTool,
    inspect_system_logs: inspectSystemLogsTool,
  };
}
