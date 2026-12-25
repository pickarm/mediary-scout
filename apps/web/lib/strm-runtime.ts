import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  access,
  constants as fsConstants,
  mkdir,
  readFile,
  realpath,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { NextRequest } from "next/server";
import type { Pool } from "pg";
import {
  driveDisplayName,
  getStorageBrand,
  isRegisteredStorageProvider,
  parseGuangYaUid,
  sendPushNotifications,
  type ConnectedStorage,
  type MediaType,
  type NotificationEvent,
  type WorkflowRepository,
} from "@media-track/workflow";
import {
  PostgresScanStore,
  emitLibraryTaskLog,
  getGuangYaWriteCoordinator,
  getLibraryLiveActivity,
  getLibraryTaskLogs,
  subscribeLibraryTaskEvents,
  updateLibraryLiveActivity,
  type LibraryLiveActivity,
  type LibraryTaskLogEntry,
  type LibraryTaskStreamEvent,
  type OrganizationIdentity,
} from "@media-track/workflow/library";
import {
  refreshConfiguredMediaServers,
  type LandedMediaItem,
} from "@media-track/workflow/media-server-refresh";
import {
  DEFAULT_RATING_PRIORITY,
  aggregateMediaMetadata,
  buildEpisodeNfoXml,
  buildMovieNfoXml,
  buildSeasonNfoXml,
  buildTvShowNfoXml,
  createTmdbDetailEnricher,
  downloadMediaArtwork,
  hasLockdataEnabled,
  writeNfoIfChanged,
  type AggregatedMediaMetadata,
  type EpisodeArtworkTarget,
  type ScrapedEpisodeMetadata,
  type ScraperEngineConfig,
} from "@media-track/workflow/scraper";
import {
  CloudUploadSyncQueue,
  LocalDeleteWatcher,
  OpenListError,
  PostgresStrmStore,
  StrmSyncEngine,
  areDirectoriesNested,
  buildOpenListStrmUrl,
  buildStrmSettingsView,
  cleanupDeletedStrmArtifacts,
  createOpenListClient,
  createPostgresStrmStorePortAdapter,
  createStrmOpenListPortAdapter,
  decryptStrmSecret,
  encryptStrmSecret,
  ensureStrmMountSentinel,
  formatLocalDateKey,
  isIgnoredStrmEntryName,
  isMaskedStrmSecretPlaceholder,
  isStrictlyInsideBoundary,
  isVideoFileName,
  joinOpenListPath,
  mapLocalRelPathToEmbyPath,
  normalizeStrmOpenListPath,
  redactOpenListSecrets,
  resolveSafeStrmPath,
  shouldRunDailyReconcile,
  splitOpenListPath,
  testOpenListConnection as testOpenListClientConnection,
  toStrmEngineMapping,
  validateOpenListBaseUrl,
  verifyStrmMountSentinel,
  type OpenListClient,
  type StrmCloudDeletePort,
  type StrmConflictRecord,
  type StrmConflictStatus,
  type StrmDeleteEventRecord,
  type StrmDeleteSyncMode,
  type StrmDirectoryMapping,
  type StrmEngineEntry,
  type StrmEngineMapping,
  type StrmEngineSettings,
  type StrmEntryRecord,
  type StrmLogEvent,
  type StrmLoggerPort,
  type StrmMediaKind,
  type StrmMediaType,
  type StrmOpenListAuthMode,
  type StrmOpenListItem,
  type StrmOpenListPort,
  type StrmScraperPort,
  type StrmSettingsRecord,
  type StrmSettingsView,
  type StrmStore,
  type StrmUrlEncodingMode,
} from "@media-track/workflow/strm";
import type { Pan115LifeStrmContext } from "@media-track/workflow/pan115-life";
import { isDemoMode } from "./demo-mode";
import { LibraryApiError } from "./library-api";
import { resolveDefaultLibraryDirectories } from "./library-default-directories";
import { getLibraryPool } from "./library-runtime";
import { sendMessagingNotifications } from "./messaging/proactive-notify";
import { redactSensitiveString } from "./system-log-redact";
import {
  buildMappingChangeOffer,
  buildOpenlistSettingsChangeOffer,
  buildRootChangeOffer,
  executeStrmPathSync,
  listAllStrmEntriesPaged,
  type StrmPathChangeOffer,
  type StrmPathSyncRequest,
  type StrmPathSyncResult,
} from "./strm-path-migration";
import {
  getAccountScopedSettings,
  getLibraryStorageExecutor,
  getTmdbAccesses,
  getWorkflowRepository,
} from "./workflow-runtime";

export const STRM_LOG_CHANNEL_STORAGE_ID = "__strm__";
export const STRM_EMBY_WEBHOOK_PATH = "/api/strm/emby-webhook";
export const STRM_LOCAL_ROOT_SETTING_KEY = "strm_local_root_dir";
export const DEFAULT_STRM_LOCAL_ROOT = "/app/strm";

export type StrmRootSource = "setting" | "env" | "default";

export interface ResolvedStrmRootInfo {
  strmRoot: string;
  source: StrmRootSource;
  configuredRoot: string;
  envDefaultStrmRoot: string;
}

export interface StrmRootSettingStatus extends ResolvedStrmRootInfo {
  sentinelHealthy: boolean;
  sentinelMessage: string;
  pathChangeOffer?: StrmPathChangeOffer | null;
}

export type { StrmPathChangeOffer, StrmPathSyncRequest, StrmPathSyncResult };

const STRM_ROOT_CACHE_TTL_MS = 15_000;
const FORBIDDEN_EXACT_UNIX_ROOTS = new Set([
  "/",
  "/app",
  "/etc",
  "/bin",
  "/sbin",
  "/usr",
  "/var",
  "/root",
  "/home",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/lib",
  "/lib64",
  "/run",
]);
const FORBIDDEN_UNIX_SUBTREE_PREFIXES = [
  "/etc/",
  "/bin/",
  "/sbin/",
  "/usr/",
  "/proc/",
  "/sys/",
  "/dev/",
  "/boot/",
  "/lib/",
  "/lib64/",
  "/root/.ssh",
  "/var/log",
  "/var/run",
  "/app/.next",
  "/app/node_modules",
  "/app/data",
  "/app/apps",
  "/app/packages",
];
const FORBIDDEN_WIN_TOP_SEGMENTS = new Set([
  "windows",
  "program files",
  "program files (x86)",
  "programdata",
  "system volume information",
  "$recycle.bin",
]);

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024; // 1 MiB
const SEASON_DIR_RE = /^(?:season[\s._-]*\d+|s\d{1,2}|specials|第\s*\d+\s*季|特别篇|番外)$/i;

export type StrmRunAction =
  | "full_sync_and_scrape"
  | "scrape_missing"
  | "force_rescrape"
  | "reconcile"
  | "stop";

export type StrmConflictResolution =
  | "keep_existing"
  | "keep_incoming"
  | "keep_both"
  | "ignore";

export type StrmDeleteEventAction = "approve_delete_cloud" | "reject_restore_local";

export interface StrmRunningJobView {
  active: boolean;
  mode: string | null;
  done: number;
  total: number;
  currentItem: string | null;
}

export interface ApiStrmSettingsView extends StrmSettingsView {
  embyWebhookPath: string;
}

export interface ApiStrmMappingView {
  id: string;
  connectedStorageId: string;
  storageLabel: string;
  remoteRootId: string;
  remoteRootPath: string;
  openlistPath: string;
  localSubpath: string;
  embyPathPrefix: string;
  mediaKind: StrmMediaKind;
  copySubtitles: boolean;
  uploadScrapedToCloud: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ApiStrmOverviewResponse {
  ok: true;
  strmRoot: string;
  strmRootSource?: StrmRootSource;
  envDefaultStrmRoot?: string;
  sentinelHealthy: boolean;
  sentinelMessage: string;
  counts: {
    mappingsEnabled: number;
    entriesTotal: number;
    scrapedDone: number;
    pendingConflicts: number;
    pendingDeletes: number;
  };
  runningJob: StrmRunningJobView | null;
  settings: ApiStrmSettingsView;
  mappings: ApiStrmMappingView[];
}

export interface StrmSettingsUpdateInput {
  enabled?: boolean;
  strmRootDir?: string;
  openlistBaseUrl?: string;
  openlistAuthMode?: StrmOpenListAuthMode;
  openlistUsername?: string;
  openlistToken?: string;
  openlistPassword?: string;
  playUrlPrefix?: string;
  urlEncodingMode?: StrmUrlEncodingMode;
  dailyReconcileEnabled?: boolean;
  dailyReconcileHour?: number;
  cloudMissingAbortThresholdCount?: number;
  cloudMissingAbortThresholdRatio?: number;
  deleteSyncMode?: StrmDeleteSyncMode;
  deleteBatchFuseCount?: number;
  deleteDelaySeconds?: number;
  embyWebhookSecret?: string;
  scraper?: {
    enabled?: boolean;
    enableTmdb?: boolean;
    enableDouban?: boolean;
    enableImdb?: boolean;
    enableBangumi?: boolean;
    enableOmdb?: boolean;
    omdbApiKey?: string;
    enableFanart?: boolean;
    fanartApiKey?: string;
    ratingPriority?: string[];
    writeLockdata?: boolean;
    respectExistingLockdata?: boolean;
    forceOverwrite?: boolean;
    artwork?: Partial<StrmSettingsRecord["scraper"]["artwork"]>;
  };
}

export interface StrmMappingCreateInput {
  connectedStorageId: string;
  storageLabel?: string;
  remoteRootId?: string | null;
  remoteRootPath?: string;
  openlistPath: string;
  localSubpath: string;
  embyPathPrefix?: string;
  mediaKind?: StrmMediaKind;
  copySubtitles?: boolean;
  uploadScrapedToCloud?: boolean;
  enabled?: boolean;
}

export interface StrmMappingUpdateInput {
  connectedStorageId?: string;
  storageLabel?: string;
  remoteRootId?: string | null;
  remoteRootPath?: string;
  openlistPath?: string;
  localSubpath?: string;
  embyPathPrefix?: string;
  mediaKind?: StrmMediaKind;
  copySubtitles?: boolean;
  uploadScrapedToCloud?: boolean;
  enabled?: boolean;
}

export interface StrmOpenListTestOverride {
  openlistBaseUrl?: string;
  openlistAuthMode?: StrmOpenListAuthMode;
  openlistUsername?: string;
  openlistToken?: string;
  openlistPassword?: string;
}

export interface ApiStrmConflictView {
  id: string;
  identityKey: string;
  mediaType: StrmMediaType;
  tmdbId: number | null;
  title: string;
  year: number | null;
  seasonNumber: number | null;
  episodeCode: string | null;
  existingSide: {
    connectedStorageId: string;
    storageLabel: string;
    mappingId: string;
    remoteFileId: string;
    remotePath: string;
    openlistPath: string;
    fileName: string;
    fileSizeBytes: number | null;
    qualityTag: string | null;
  };
  incomingSide: {
    connectedStorageId: string;
    storageLabel: string;
    mappingId: string;
    remoteFileId: string;
    remotePath: string;
    openlistPath: string;
    fileName: string;
    fileSizeBytes: number | null;
    qualityTag: string | null;
  };
  status: StrmConflictStatus;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApiStrmDeleteEventView {
  id: string;
  entryId: string;
  source: StrmDeleteEventRecord["source"];
  localStrmPath: string;
  connectedStorageId: string;
  storageLabel: string | null;
  remoteFileId: string;
  remotePath: string;
  openlistPath: string;
  mediaTitle: string;
  status: StrmDeleteEventRecord["status"];
  fuseReason: string | null;
  errorMessage: string | null;
  detectedAt: string;
  resolvedAt: string | null;
  updatedAt: string;
}

export interface StrmStreamSnapshot {
  active: boolean;
  mode: string | null;
  runningJob: StrmRunningJobView | null;
  activity: LibraryLiveActivity | null;
  logs: Array<{
    seq: number;
    timestamp: string;
    stage: string;
    level: string;
    fileName?: string;
    message: string;
    progress?: { done: number; total: number };
  }>;
  lastSeq: number;
}

export interface StrmRuntimeErrorOptions {
  cause?: unknown;
}

export class StrmRuntimeError extends Error {
  constructor(
    readonly status: number,
    message: string,
    options?: StrmRuntimeErrorOptions,
  ) {
    super(message, options);
    this.name = "StrmRuntimeError";
  }
}

interface ActiveStrmJobState {
  accountId: string;
  mode: Exclude<StrmRunAction, "stop">;
  forceRefreshIndex?: boolean;
  controller: AbortController;
  done: number;
  total: number;
  currentItem: string | null;
  startedAt: string;
}

interface StrmRuntimeGlobalState {
  store: PostgresStrmStore | null;
  storePool: Pool | null;
  activeJobs: Map<string, ActiveStrmJobState>;
  uploadQueues: Map<string, CloudUploadSyncQueue>;
  internalCleanupRefCounts: Map<string, number>;
  alertDedupe: Map<string, number>;
  deleteFuseLogDedupe: Map<string, { reason: string; atMs: number }>;
  dailyReconcileLastDate: Map<string, string>;
  configuredStrmRootCache: {
    loaded: boolean;
    value: string | null;
    loadedAt: number;
  };
}

const RUNTIME_GLOBAL_KEY = "__mediaryStrmRuntimeState_v1" as const;

function getRuntimeState(): StrmRuntimeGlobalState {
  const host = globalThis as typeof globalThis & { [RUNTIME_GLOBAL_KEY]?: StrmRuntimeGlobalState };
  if (!host[RUNTIME_GLOBAL_KEY]) {
    host[RUNTIME_GLOBAL_KEY] = {
      store: null,
      storePool: null,
      activeJobs: new Map(),
      uploadQueues: new Map(),
      internalCleanupRefCounts: new Map(),
      alertDedupe: new Map(),
      deleteFuseLogDedupe: new Map(),
      dailyReconcileLastDate: new Map(),
      configuredStrmRootCache: {
        loaded: false,
        value: null,
        loadedAt: 0,
      },
    };
  } else {
    if (!host[RUNTIME_GLOBAL_KEY]!.configuredStrmRootCache) {
      host[RUNTIME_GLOBAL_KEY]!.configuredStrmRootCache = {
        loaded: false,
        value: null,
        loadedAt: 0,
      };
    }
    if (!host[RUNTIME_GLOBAL_KEY]!.deleteFuseLogDedupe) {
      host[RUNTIME_GLOBAL_KEY]!.deleteFuseLogDedupe = new Map();
    }
  }
  return host[RUNTIME_GLOBAL_KEY]!;
}

/** 仅供测试清理进程内缓存状态。 */
export function __resetStrmRuntimeForTests(): void {
  const state = getRuntimeState();
  for (const job of state.activeJobs.values()) {
    job.controller.abort();
  }
  state.activeJobs.clear();
  for (const queue of state.uploadQueues.values()) {
    queue.stop();
  }
  state.uploadQueues.clear();
  state.internalCleanupRefCounts.clear();
  state.alertDedupe.clear();
  state.deleteFuseLogDedupe.clear();
  state.dailyReconcileLastDate.clear();
  state.configuredStrmRootCache = {
    loaded: false,
    value: null,
    loadedAt: 0,
  };
  state.store = null;
  state.storePool = null;
}

function normalizeDisplayStrmRoot(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_STRM_LOCAL_ROOT;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    const parts = trimmed.split("/").filter(Boolean);
    return parts.length > 0 ? `/${parts.join("/")}` : "/";
  }
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const drive = trimmed.slice(0, 1).toUpperCase();
    const parts = trimmed.slice(2).split(/[\\/]+/).filter(Boolean);
    return parts.length > 0 ? `${drive}:\\${parts.join("\\")}` : `${drive}:\\`;
  }
  return path.resolve(/*turbopackIgnore: true*/ trimmed);
}

/**
 * 强校验用户输入的本地 STRM 根目录：
 * - 留空表示恢复默认（环境变量 `MEDIA_TRACK_STRM_ROOT` 或 `/app/strm`）；
 * - 非空必须是合法绝对路径（Unix `/...` 或 Windows 盘符路径），严禁包含 `..`/`.`/控制字符；
 * - 严禁设置为系统危险根目录与高危系统子树（如 `/`、`/app`、`/etc`、`/bin`、`/usr`、`/var`、`/root`、`/home`、`/proc`、`/sys`、`/dev`、`C:\` 等）。
 */
export function validateStrmRootDirInput(raw: string): string {
  if (typeof raw !== "string") {
    throw new StrmRuntimeError(400, "本地 STRM 根目录格式无效，必须为字符串。");
  }
  if (raw.includes("\0") || raw.includes("\r") || raw.includes("\n")) {
    throw new StrmRuntimeError(400, "本地 STRM 根目录包含非法控制字符，请检查后重试。");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.length > 500) {
    throw new StrmRuntimeError(400, "本地 STRM 根目录路径过长（最多 500 个字符）。");
  }

  const isUnixAbs = trimmed.startsWith("/") && !trimmed.startsWith("//");
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed);
  if (!isUnixAbs && !isWinAbs) {
    throw new StrmRuntimeError(
      400,
      "本地 STRM 根目录必须是绝对路径（例如 /app/strm、/mnt/strm 或 D:\\strm）。",
    );
  }

  if (isUnixAbs) {
    if (trimmed.includes("\\") || trimmed.includes(":")) {
      throw new StrmRuntimeError(400, "Unix 路径格式的 STRM 根目录不能包含反斜杠或冒号。");
    }
    const rawSegments = trimmed.split("/");
    const cleanSegments: string[] = [];
    for (const seg of rawSegments) {
      if (!seg) continue;
      if (seg === "." || seg === "..") {
        throw new StrmRuntimeError(400, "本地 STRM 根目录严禁包含相对路径段（. 或 ..）。");
      }
      cleanSegments.push(seg);
    }
    const normalizedUnix = cleanSegments.length > 0 ? `/${cleanSegments.join("/")}` : "/";
    const lowerUnix = normalizedUnix.toLowerCase();
    const hitsForbiddenSubtree = FORBIDDEN_UNIX_SUBTREE_PREFIXES.some((prefix) => {
      const cleanPrefix = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
      return lowerUnix === cleanPrefix || lowerUnix.startsWith(`${cleanPrefix}/`);
    });
    if (FORBIDDEN_EXACT_UNIX_ROOTS.has(lowerUnix) || hitsForbiddenSubtree) {
      throw new StrmRuntimeError(
        400,
        `出于安全保护，禁止将 STRM 根目录设置为系统目录或应用根目录（${normalizedUnix}），请指定专用子目录（例如 /app/strm 或 /mnt/strm）。`,
      );
    }
    return normalizedUnix;
  }

  // Windows 盘符绝对路径
  const drive = trimmed.slice(0, 1).toUpperCase();
  const restRaw = trimmed.slice(2);
  const rawSegments = restRaw.split(/[\\/]/);
  const cleanSegments: string[] = [];
  for (const seg of rawSegments) {
    if (!seg) continue;
    if (seg === "." || seg === "..") {
      throw new StrmRuntimeError(400, "本地 STRM 根目录严禁包含相对路径段（. 或 ..）。");
    }
    if (/[:*?"<>|]/.test(seg)) {
      throw new StrmRuntimeError(400, "本地 STRM 根目录包含非法路径字符。");
    }
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    throw new StrmRuntimeError(
      400,
      `出于安全保护，禁止将 STRM 根目录直接设置为磁盘根目录（${drive}:\\），请指定专用子目录（例如 ${drive}:\\strm）。`,
    );
  }
  if (FORBIDDEN_WIN_TOP_SEGMENTS.has(cleanSegments[0]!.toLowerCase())) {
    throw new StrmRuntimeError(
      400,
      "出于安全保护，禁止将 STRM 根目录设置为系统目录，请指定专用子目录。",
    );
  }
  return `${drive}:\\${cleanSegments.join("\\")}`;
}

/** 读取环境变量或内置默认 STRM 根目录（不查询数据库）。 */
export function resolveEnvDefaultStrmRoot(): string {
  const raw = process.env.MEDIA_TRACK_STRM_ROOT?.trim();
  return raw ? normalizeDisplayStrmRoot(raw) : DEFAULT_STRM_LOCAL_ROOT;
}

/** 同步解析本地 STRM 根目录（优先命中进程内配置缓存，否则回退环境变量与 `/app/strm`）。 */
export function resolveStrmRoot(): string {
  const cache = getRuntimeState().configuredStrmRootCache;
  if (cache.loaded && cache.value) {
    return path.resolve(/*turbopackIgnore: true*/ cache.value);
  }
  const raw = process.env.MEDIA_TRACK_STRM_ROOT?.trim() || DEFAULT_STRM_LOCAL_ROOT;
  return path.resolve(/*turbopackIgnore: true*/ raw);
}

/** 异步解析全局可配置 STRM 根目录详情：优先 `app_settings["strm_local_root_dir"]`，次之 `MEDIA_TRACK_STRM_ROOT`，最后 `/app/strm`。 */
export async function resolveConfiguredStrmRootInfo(
  repo?: Pick<WorkflowRepository, "getSetting">,
): Promise<ResolvedStrmRootInfo> {
  const envRaw = process.env.MEDIA_TRACK_STRM_ROOT?.trim() || "";
  const envDefaultStrmRoot = resolveEnvDefaultStrmRoot();

  let rawSetting: string | null = null;
  if (repo) {
    rawSetting = await repo.getSetting(STRM_LOCAL_ROOT_SETTING_KEY);
  } else {
    const state = getRuntimeState();
    const now = Date.now();
    if (
      state.configuredStrmRootCache.loaded &&
      now - state.configuredStrmRootCache.loadedAt < STRM_ROOT_CACHE_TTL_MS
    ) {
      rawSetting = state.configuredStrmRootCache.value;
    } else {
      try {
        rawSetting = await getWorkflowRepository().getSetting(STRM_LOCAL_ROOT_SETTING_KEY);
        state.configuredStrmRootCache = {
          loaded: true,
          value: rawSetting?.trim() || null,
          loadedAt: now,
        };
      } catch {
        rawSetting = null;
      }
    }
  }

  if (rawSetting && rawSetting.trim()) {
    try {
      const validated = validateStrmRootDirInput(rawSetting);
      if (validated) {
        return {
          strmRoot: validated,
          source: "setting",
          configuredRoot: validated,
          envDefaultStrmRoot,
        };
      }
    } catch {
      // 若数据库历史值非法则安全回退到环境变量或内置默认目录
    }
  }

  return {
    strmRoot: envDefaultStrmRoot,
    source: envRaw ? "env" : "default",
    configuredRoot: "",
    envDefaultStrmRoot,
  };
}

/** 异步解析当前生效的本地 STRM 根目录路径（全链路统一真源）。 */
export async function resolveConfiguredStrmRoot(
  repo?: Pick<WorkflowRepository, "getSetting">,
): Promise<string> {
  const info = await resolveConfiguredStrmRootInfo(repo);
  return info.strmRoot;
}

async function assertRealPathNotForbidden(targetDir: string): Promise<void> {
  try {
    const resolvedReal = await realpath(targetDir);
    validateStrmRootDirInput(resolvedReal);
  } catch (error) {
    if (error instanceof StrmRuntimeError) {
      throw new StrmRuntimeError(
        400,
        `目标目录经符号链接解析后指向受保护系统目录，已拒绝保存：${error.message}`,
      );
    }
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      throw new StrmRuntimeError(
        400,
        `无法解析目标 STRM 目录真实路径：${redactSensitiveString(error instanceof Error ? error.message : String(error), 200)}`,
      );
    }
  }
}

async function assertStrmRootDirectoryWritable(targetDir: string): Promise<void> {
  // 先沿着已存在的最近祖先目录做 realpath 安全检查，防止新建目录穿越符号链接进入受保护系统目录
  let probeAncestor = targetDir;
  for (let depth = 0; depth < 16; depth += 1) {
    try {
      const info = await stat(probeAncestor);
      if (probeAncestor === targetDir && !info.isDirectory()) {
        throw new StrmRuntimeError(400, "指定路径已存在且不是文件夹，请更换为有效的目录路径。");
      }
      if (probeAncestor === targetDir) {
        await assertRealPathNotForbidden(targetDir);
      } else {
        const realAncestor = await realpath(probeAncestor);
        const rel = path.relative(probeAncestor, targetDir);
        const projected = path.resolve(realAncestor, rel);
        validateStrmRootDirInput(projected);
      }
      break;
    } catch (error) {
      if (error instanceof StrmRuntimeError) throw error;
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        throw new StrmRuntimeError(
          400,
          `无法访问指定 STRM 目录：${redactSensitiveString(error instanceof Error ? error.message : String(error), 200)}`,
        );
      }
      const parent = path.dirname(probeAncestor);
      if (!parent || parent === probeAncestor) break;
      probeAncestor = parent;
    }
  }

  try {
    await mkdir(targetDir, { recursive: true });
    await assertRealPathNotForbidden(targetDir);
    await access(targetDir, fsConstants.R_OK | fsConstants.W_OK);
    const probeFile = path.join(targetDir, `.mediary-write-probe-${randomBytes(6).toString("hex")}.tmp`);
    await writeFile(probeFile, "ok", "utf8");
    await unlink(probeFile).catch(() => undefined);
  } catch (error) {
    if (error instanceof StrmRuntimeError) throw error;
    throw new StrmRuntimeError(
      400,
      `本地 STRM 根目录不可创建或没有写入权限，请确认容器已正确挂载并授予读写权限：${redactSensitiveString(error instanceof Error ? error.message : String(error), 200)}`,
    );
  }
}

async function resolveActiveEntryCountSafe(deps?: {
  store?: StrmStore;
  accountId?: string;
}): Promise<number> {
  try {
    if (deps?.accountId) {
      const store = deps.store ?? getStrmStore();
      const counts = await store.getOverviewCounts(deps.accountId);
      return counts.entriesActive;
    }
  } catch {
    return 0;
  }
  return 0;
}

/** 读取全局 STRM 根目录配置及挂载暗哨状态（纯只读查询，绝不写盘）。 */
export async function getStrmRootSettingStatus(deps?: {
  repository?: Pick<WorkflowRepository, "getSetting">;
  store?: StrmStore;
  accountId?: string;
}): Promise<StrmRootSettingStatus> {
  const info = await resolveConfiguredStrmRootInfo(deps?.repository);
  if (isDemoMode()) {
    return {
      ...info,
      sentinelHealthy: true,
      sentinelMessage: "演示模式只读预览（不读写宿主机本地目录）。",
    };
  }
  const entriesActive = await resolveActiveEntryCountSafe(deps);
  const sentinel = await inspectMountSentinel(info.strmRoot, entriesActive, false);
  return {
    ...info,
    sentinelHealthy: sentinel.healthy,
    sentinelMessage: sentinel.message,
  };
}

/**
 * 保存全局本地 STRM 根目录配置：
 * - 先校验路径合法性、符号链接解析与危险系统目录拦截；
 * - 真实校验目录可创建且可写后再写入 `app_settings["strm_local_root_dir"]`（空串表示恢复默认）；
 * - 立即刷新进程内缓存、重建上传队列，并按安全规则校验或初始化暗哨。
 */
export async function saveStrmRootDirSetting(
  rawPath: string,
  deps?: {
    repository?: Pick<WorkflowRepository, "getSetting" | "setSetting" | "deleteSetting">;
    store?: StrmStore;
    accountId?: string;
    skipWritableCheck?: boolean;
  },
): Promise<StrmRootSettingStatus> {
  if (isDemoMode()) {
    throw new StrmRuntimeError(403, "演示模式只读，无法修改本地 STRM 根目录。");
  }
  const validated = validateStrmRootDirInput(rawPath);
  const envRaw = process.env.MEDIA_TRACK_STRM_ROOT?.trim() || "";
  const envDefaultStrmRoot = resolveEnvDefaultStrmRoot();
  const effectiveRoot = validated || envDefaultStrmRoot;
  const source: StrmRootSource = validated ? "setting" : envRaw ? "env" : "default";

  if (!deps?.skipWritableCheck && !isRehearsalMode()) {
    await assertStrmRootDirectoryWritable(effectiveRoot);
  }

  const repo = deps?.repository ?? getWorkflowRepository();
  const previousInfo = await resolveConfiguredStrmRootInfo(repo);
  if (validated) {
    await repo.setSetting(STRM_LOCAL_ROOT_SETTING_KEY, validated);
  } else {
    await repo.deleteSetting(STRM_LOCAL_ROOT_SETTING_KEY);
  }

  const state = getRuntimeState();
  if (!deps?.repository) {
    state.configuredStrmRootCache = {
      loaded: true,
      value: validated || null,
      loadedAt: Date.now(),
    };
  }
  for (const queue of state.uploadQueues.values()) {
    queue.stop();
  }
  state.uploadQueues.clear();

  const entriesActive = await resolveActiveEntryCountSafe(deps);
  const sentinel = await inspectMountSentinel(effectiveRoot, entriesActive, entriesActive === 0);
  const pathChangeOffer =
    !isRehearsalMode() && !isDemoMode() && previousInfo.strmRoot !== effectiveRoot
      ? await buildRootChangeOffer(previousInfo.strmRoot, effectiveRoot).catch(() => null)
      : null;
  return {
    strmRoot: effectiveRoot,
    source,
    configuredRoot: validated,
    envDefaultStrmRoot,
    sentinelHealthy: sentinel.healthy,
    sentinelMessage: sentinel.message,
    ...(pathChangeOffer ? { pathChangeOffer } : {}),
  };
}

/** 获取复用共享连接池（已挂 `pool.on("error")`）的 PostgreSQL STRM 存储实例。 */
export function getStrmStore(poolOverride?: Pool): PostgresStrmStore {
  const pool = poolOverride ?? getLibraryPool();
  if (poolOverride) {
    return new PostgresStrmStore(poolOverride);
  }
  const state = getRuntimeState();
  if (!state.store || state.storePool !== pool) {
    state.store = new PostgresStrmStore(pool);
    state.storePool = pool;
  }
  return state.store;
}

function isRehearsalMode(): boolean {
  return process.env.MEDIA_TRACK_REHEARSAL === "1";
}

function toStrmEngineSettings(settings: StrmSettingsRecord): StrmEngineSettings {
  return {
    accountId: settings.accountId,
    enabled: settings.enabled,
    openlistBaseUrl: settings.openlistBaseUrl,
    playUrlPrefix: settings.playUrlPrefix,
    urlEncodingMode: settings.urlEncodingMode,
    dailyReconcileEnabled: settings.dailyReconcileEnabled,
    dailyReconcileHour: settings.dailyReconcileHour,
    cloudMissingAbortThresholdCount: settings.cloudMissingAbortThresholdCount,
    cloudMissingAbortThresholdRatio: settings.cloudMissingAbortThresholdRatio,
    deleteSyncMode: settings.deleteSyncMode,
    deleteBatchFuseCount: settings.deleteBatchFuseCount,
    deleteDelaySeconds: settings.deleteDelaySeconds,
  };
}

function expectOptionalString(value: unknown, label: string, maxLength = 2000): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new StrmRuntimeError(400, `${label}格式无效，必须为字符串。`);
  }
  if (value.length > maxLength) {
    throw new StrmRuntimeError(400, `${label}长度超出允许上限。`);
  }
  return value;
}

function expectOptionalNullableString(
  value: unknown,
  label: string,
  maxLength = 2000,
): string | null | undefined {
  if (value === undefined || value === null) return value;
  return expectOptionalString(value, label, maxLength);
}

function expectOptionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new StrmRuntimeError(400, `${label}格式无效，必须为布尔值。`);
  }
  return value;
}

function expectOptionalNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new StrmRuntimeError(400, `${label}格式无效，必须为有效数字。`);
  }
  return value;
}

function expectOptionalPlainObject(
  value: unknown,
  label: string,
): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new StrmRuntimeError(400, `${label}格式无效，必须为对象。`);
  }
  return value as Record<string, unknown>;
}

function normalizeRatingPriorityForView(raw: readonly string[]): string[] {
  const out: string[] = [];
  for (const item of raw) {
    const clean = item.trim().toLowerCase();
    if (clean && !out.includes(clean)) {
      out.push(clean);
    }
  }
  for (const fallback of DEFAULT_RATING_PRIORITY) {
    if (!out.includes(fallback)) {
      out.push(fallback);
    }
  }
  return out;
}

/** 将内部配置记录安全转换为脱敏视图，并补齐前端期望的 `embyWebhookPath` 与 6 源评分优先级。 */
export function buildApiStrmSettingsView(
  record: StrmSettingsRecord,
  masterSecret?: string,
): ApiStrmSettingsView {
  const base = buildStrmSettingsView(record, masterSecret);
  return {
    ...base,
    embyWebhookPath: STRM_EMBY_WEBHOOK_PATH,
    scraper: {
      ...base.scraper,
      ratingPriority: normalizeRatingPriorityForView(base.scraper.ratingPriority),
    },
  };
}

function toApiMappingView(mapping: StrmDirectoryMapping): ApiStrmMappingView {
  return {
    id: mapping.id,
    connectedStorageId: mapping.connectedStorageId,
    storageLabel: mapping.storageLabel,
    remoteRootId: mapping.remoteRootId ?? "",
    remoteRootPath: mapping.remoteRootPath,
    openlistPath: mapping.openlistPath,
    localSubpath: mapping.localSubpath,
    embyPathPrefix: mapping.embyPathPrefix,
    mediaKind: mapping.mediaKind,
    copySubtitles: mapping.copySubtitles,
    uploadScrapedToCloud: mapping.uploadScrapedToCloud,
    enabled: mapping.enabled,
    createdAt: mapping.createdAt,
    updatedAt: mapping.updatedAt,
  };
}

function toApiConflictView(conflict: StrmConflictRecord): ApiStrmConflictView {
  return {
    id: conflict.id,
    identityKey: conflict.identityKey,
    mediaType: conflict.mediaType,
    tmdbId: conflict.tmdbId,
    title: conflict.title,
    year: conflict.year,
    seasonNumber: conflict.seasonNumber,
    episodeCode: conflict.episodeCode,
    existingSide: {
      ...conflict.existingSide,
      remoteFileId: conflict.existingSide.remoteFileId ?? "",
    },
    incomingSide: {
      ...conflict.incomingSide,
      remoteFileId: conflict.incomingSide.remoteFileId ?? "",
    },
    status: conflict.status,
    resolvedAt: conflict.resolvedAt,
    createdAt: conflict.createdAt,
    updatedAt: conflict.updatedAt,
  };
}

function toApiDeleteEventView(
  ev: StrmDeleteEventRecord,
  storageLabelsById: ReadonlyMap<string, string>,
): ApiStrmDeleteEventView {
  return {
    id: ev.id,
    entryId: ev.entryId ?? "",
    source: ev.source,
    localStrmPath: ev.localStrmPath,
    connectedStorageId: ev.connectedStorageId,
    storageLabel: storageLabelsById.get(ev.connectedStorageId) ?? null,
    remoteFileId: ev.remoteFileId ?? "",
    remotePath: ev.remotePath,
    openlistPath: ev.openlistPath,
    mediaTitle: ev.mediaTitle?.trim() || path.basename(ev.localStrmPath) || "未命名影片",
    status: ev.status,
    fuseReason: ev.fuseReason,
    errorMessage: ev.errorMessage,
    detectedAt: ev.detectedAt,
    resolvedAt: ev.resolvedAt,
    updatedAt: ev.updatedAt,
  };
}

function toRunningJobView(job: ActiveStrmJobState | undefined): StrmRunningJobView | null {
  if (!job) return null;
  return {
    active: true,
    mode: job.mode,
    done: job.done,
    total: job.total,
    currentItem: job.currentItem,
  };
}

function createStrmLogger(accountId: string, activeJob?: ActiveStrmJobState): StrmLoggerPort {
  return {
    log(event: StrmLogEvent) {
      if (activeJob) {
        if (event.fileName) {
          activeJob.currentItem = event.fileName;
        }
        if (event.progress) {
          activeJob.done = Math.max(activeJob.done, event.progress.done);
          activeJob.total = Math.max(activeJob.total, event.progress.total, event.progress.done);
        }
      }
      emitLibraryTaskLog({
        accountId,
        connectedStorageId: STRM_LOG_CHANNEL_STORAGE_ID,
        stage: event.stage,
        level: event.level,
        message: event.message,
        ...(event.fileName !== undefined ? { fileName: event.fileName } : {}),
        ...(event.progress !== undefined ? { progress: event.progress } : {}),
      });
    },
  };
}

function formatLogEntryForClient(entry: LibraryTaskLogEntry) {
  return {
    seq: entry.seq,
    timestamp: entry.timestamp,
    stage: entry.stage,
    level: entry.level,
    ...(entry.fileName !== undefined ? { fileName: entry.fileName } : {}),
    message: entry.message,
    ...(entry.progress !== undefined ? { progress: entry.progress } : {}),
  };
}

/** 读取指定账号当前 STRM 实时快照（用于 SSE 建连首帧与断线补拉）。 */
export function getStrmStreamSnapshot(
  accountId: string,
  options?: { sinceSeq?: number; logLimit?: number },
): StrmStreamSnapshot {
  const scope = { accountId, connectedStorageId: STRM_LOG_CHANNEL_STORAGE_ID };
  const logs = getLibraryTaskLogs(scope, {
    ...(options?.sinceSeq !== undefined ? { sinceSeq: options.sinceSeq } : {}),
    limit: options?.logLimit ?? 200,
  });
  const activity = getLibraryLiveActivity(scope);
  const job = getRuntimeState().activeJobs.get(accountId);
  const runningJob = toRunningJobView(job);
  const lastSeq = logs.length > 0 ? logs[logs.length - 1]!.seq : (options?.sinceSeq ?? 0);

  return {
    active: Boolean(runningJob?.active),
    mode: runningJob?.mode ?? null,
    runningJob,
    activity,
    logs: logs.map(formatLogEntryForClient),
    lastSeq,
  };
}

/** 订阅指定账号 STRM 实时日志与活动事件流。 */
export function subscribeStrmStreamEvents(
  accountId: string,
  listener: (event: LibraryTaskStreamEvent) => void,
): () => void {
  return subscribeLibraryTaskEvents(
    { accountId, connectedStorageId: STRM_LOG_CHANNEL_STORAGE_ID },
    listener,
  );
}

function safeDecryptSecret(encrypted: string | null, masterSecret: string): string | null {
  if (!encrypted || !encrypted.trim()) return null;
  try {
    return decryptStrmSecret(encrypted, masterSecret);
  } catch {
    return null;
  }
}

function resolveUpdatedEncryptedSecret(
  incoming: string | undefined,
  existingEncrypted: string | null,
  masterSecret: string,
): string | null {
  if (incoming === undefined) return existingEncrypted;
  const trimmed = incoming.trim();
  if (!trimmed || isMaskedStrmSecretPlaceholder(trimmed)) {
    return existingEncrypted;
  }
  return encryptStrmSecret(trimmed, masterSecret);
}

function validatePlayUrlPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new StrmRuntimeError(400, "播放地址前缀格式无效，请填写完整的 http:// 或 https:// 地址。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new StrmRuntimeError(400, "播放地址前缀仅支持 http:// 或 https:// 协议。");
  }
  if (parsed.username || parsed.password) {
    throw new StrmRuntimeError(400, "播放地址前缀禁止内嵌账号密码。");
  }
  if (parsed.hash) {
    throw new StrmRuntimeError(400, "播放地址前缀不能包含 # 锚点片段。");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}${parsed.search}`;
}

function validateEmbyPathPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.includes("\0") || trimmed.includes("\r") || trimmed.includes("\n")) {
    throw new StrmRuntimeError(400, "Emby 容器内路径前缀包含非法控制字符。");
  }
  const unified = trimmed.replaceAll("\\", "/");
  if (unified.split("/").some((seg) => seg === "..")) {
    throw new StrmRuntimeError(400, "Emby 容器内路径前缀不能包含目录穿越段（..）。");
  }
  return unified.replace(/\/+$/, "") || "/";
}

function validateAndNormalizeLocalSubpath(strmRoot: string, raw: string): string {
  const trimmed = raw.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!trimmed) {
    throw new StrmRuntimeError(400, "本地 STRM 子目录不能为空。");
  }
  if (trimmed.includes("\0") || trimmed.includes("\r") || trimmed.includes("\n")) {
    throw new StrmRuntimeError(400, "本地 STRM 子目录包含非法控制字符。");
  }
  const parts = trimmed.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === ".." || seg.includes(":"))) {
    throw new StrmRuntimeError(400, "本地 STRM 子目录不能包含「..」、盘符或空目录段。");
  }
  try {
    resolveSafeStrmPath(strmRoot, trimmed);
  } catch (error) {
    throw new StrmRuntimeError(
      400,
      error instanceof Error ? error.message : "本地 STRM 子目录路径校验未通过。",
    );
  }
  return parts.join("/");
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

async function inspectMountSentinel(
  strmRoot: string,
  entriesActive: number,
  allowAutoCreate: boolean,
): Promise<{ healthy: boolean; message: string }> {
  const verified = await verifyStrmMountSentinel(strmRoot);
  if (verified.healthy) {
    return {
      healthy: true,
      message: "暗哨文件读写正常，可安全执行 STRM 生成、刮削与联动校验。",
    };
  }
  // 仅当账本中尚无任何活跃 STRM 且允许初始化（非演练/演示模式）时才自动创建暗哨；
  // 已有活跃条目时严禁自动补写，防止宿主机挂载掉落后绕过物理防误删保险丝。
  if (allowAutoCreate && entriesActive === 0 && !isRehearsalMode() && !isDemoMode()) {
    try {
      await ensureStrmMountSentinel(strmRoot);
      return {
        healthy: true,
        message: "已初始化本地 STRM 根目录暗哨文件，目录读写正常。",
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        healthy: false,
        message: `无法初始化 STRM 根目录暗哨文件：${redactSensitiveString(msg, 240)}`,
      };
    }
  }
  return {
    healthy: false,
    message: verified.reason || "本地 STRM 根目录暗哨校验失败，请检查容器挂载路径与读写权限。",
  };
}

/** 读取账号级 STRM 控制台概览（严格对齐前端 `StrmOverviewResponse`）。 */
export async function getStrmOverview(
  accountId: string,
  deps?: {
    store?: StrmStore;
    strmRoot?: string;
    repository?: Pick<WorkflowRepository, "getSetting">;
  },
): Promise<ApiStrmOverviewResponse> {
  const rootInfo = deps?.strmRoot
    ? {
        strmRoot: deps.strmRoot,
        source: "setting" as StrmRootSource,
        configuredRoot: deps.strmRoot,
        envDefaultStrmRoot: resolveEnvDefaultStrmRoot(),
      }
    : await resolveConfiguredStrmRootInfo(deps?.repository);
  const strmRoot = rootInfo.strmRoot;
  const store = deps?.store ?? getStrmStore();

  const [settingsRecord, mappings, counts] = await Promise.all([
    store.getSettings(accountId),
    store.listMappings(accountId),
    store.getOverviewCounts(accountId),
  ]);

  const hasAnySecret = Boolean(
    settingsRecord.openlistTokenEncrypted ||
      settingsRecord.openlistPasswordEncrypted ||
      settingsRecord.embyWebhookSecretEncrypted ||
      settingsRecord.scraper.omdbApiKeyEncrypted ||
      settingsRecord.scraper.fanartApiKeyEncrypted,
  );
  const masterSecret = hasAnySecret ? await store.resolveMasterSecret() : undefined;
  const sentinel = await inspectMountSentinel(strmRoot, counts.entriesActive, true);
  const runningJob = toRunningJobView(getRuntimeState().activeJobs.get(accountId));

  return {
    ok: true,
    strmRoot,
    strmRootSource: rootInfo.source,
    envDefaultStrmRoot: rootInfo.envDefaultStrmRoot,
    sentinelHealthy: sentinel.healthy,
    sentinelMessage: sentinel.message,
    counts: {
      mappingsEnabled: counts.mappingsEnabled,
      // 与 scrapedDone 分子保持统一活跃口径，避免已删历史条目拉偏完成率
      entriesTotal: counts.entriesActive,
      scrapedDone: counts.scrapedDone,
      pendingConflicts: counts.pendingConflicts,
      pendingDeletes: counts.pendingDeletes,
    },
    runningJob,
    settings: buildApiStrmSettingsView(settingsRecord, masterSecret),
    mappings: mappings.map(toApiMappingView),
  };
}

/** 保存账号级 STRM 与刮削设置（敏感密钥留空或掩码占位符保留原值，首次开启自动生成随机 32 字节 hex Webhook 密钥）。 */
export async function saveStrmSettings(
  accountId: string,
  payload: StrmSettingsUpdateInput,
  deps?: {
    store?: StrmStore;
    strmRoot?: string;
    repository?: Pick<WorkflowRepository, "getSetting" | "setSetting" | "deleteSetting">;
  },
): Promise<ApiStrmSettingsView> {
  const rawPayload = expectOptionalPlainObject(payload, "配置请求体") ?? {};
  const rawStrmRootDir = expectOptionalString(rawPayload.strmRootDir, "本地 STRM 根目录", 500);
  if (rawStrmRootDir !== undefined) {
    // 仅先做词法与安全校验，等全部字段通过并保存后再持久化全局根目录，避免半写入脏状态
    validateStrmRootDirInput(rawStrmRootDir);
  }
  let strmRoot = deps?.strmRoot ?? (await resolveConfiguredStrmRoot(deps?.repository));
  const store = deps?.store ?? getStrmStore();
  const existing = await store.getSettings(accountId);
  const masterSecret = await store.resolveMasterSecret();

  const rawBaseUrl = expectOptionalString(rawPayload.openlistBaseUrl, "OpenList 服务地址");
  let openlistBaseUrl = existing.openlistBaseUrl;
  if (rawBaseUrl !== undefined) {
    const trimmed = rawBaseUrl.trim();
    if (!trimmed) {
      openlistBaseUrl = "";
    } else {
      try {
        openlistBaseUrl = validateOpenListBaseUrl(trimmed);
      } catch (error) {
        throw new StrmRuntimeError(
          400,
          error instanceof Error ? error.message : "OpenList 服务地址格式无效。",
        );
      }
    }
  }

  const rawPlayPrefix = expectOptionalString(rawPayload.playUrlPrefix, "播放地址前缀");
  const playUrlPrefix =
    rawPlayPrefix !== undefined
      ? validatePlayUrlPrefix(rawPlayPrefix)
      : existing.playUrlPrefix;

  const rawAuthMode = expectOptionalString(rawPayload.openlistAuthMode, "OpenList 鉴权方式", 32);
  if (rawAuthMode !== undefined && rawAuthMode !== "token" && rawAuthMode !== "password") {
    throw new StrmRuntimeError(400, "OpenList 鉴权方式仅支持 token 或 password。");
  }
  const openlistAuthMode: StrmOpenListAuthMode =
    rawAuthMode === "password" || rawAuthMode === "token"
      ? rawAuthMode
      : existing.openlistAuthMode;

  const rawEncodingMode = expectOptionalString(rawPayload.urlEncodingMode, "链接编码策略", 32);
  if (rawEncodingMode !== undefined && rawEncodingMode !== "segment" && rawEncodingMode !== "raw") {
    throw new StrmRuntimeError(400, "链接编码策略仅支持 segment 或 raw。");
  }
  const urlEncodingMode: StrmUrlEncodingMode =
    rawEncodingMode === "raw" || rawEncodingMode === "segment"
      ? rawEncodingMode
      : existing.urlEncodingMode;

  const rawDeleteMode = expectOptionalString(rawPayload.deleteSyncMode, "反向删片模式", 32);
  if (
    rawDeleteMode !== undefined &&
    rawDeleteMode !== "off" &&
    rawDeleteMode !== "approval" &&
    rawDeleteMode !== "auto_safe"
  ) {
    throw new StrmRuntimeError(400, "反向删片模式仅支持 off、approval 或 auto_safe。");
  }
  const deleteSyncMode: StrmDeleteSyncMode =
    rawDeleteMode === "off" || rawDeleteMode === "approval" || rawDeleteMode === "auto_safe"
      ? rawDeleteMode
      : existing.deleteSyncMode;

  const openlistTokenEncrypted = resolveUpdatedEncryptedSecret(
    expectOptionalString(rawPayload.openlistToken, "OpenList 访问令牌", 4096),
    existing.openlistTokenEncrypted,
    masterSecret,
  );
  const openlistPasswordEncrypted = resolveUpdatedEncryptedSecret(
    expectOptionalString(rawPayload.openlistPassword, "OpenList 登录密码", 1024),
    existing.openlistPasswordEncrypted,
    masterSecret,
  );
  let embyWebhookSecretEncrypted = resolveUpdatedEncryptedSecret(
    expectOptionalString(rawPayload.embyWebhookSecret, "Emby Webhook 校验密钥", 1024),
    existing.embyWebhookSecretEncrypted,
    masterSecret,
  );

  const enabledInput = expectOptionalBoolean(rawPayload.enabled, "启用 STRM 开关");
  const nextEnabled = enabledInput !== undefined ? enabledInput : existing.enabled;

  // 首次开启 STRM（或开启反向删片联动）且尚未设置 Webhook 密钥时，自动生成 32 字节随机密钥加密存库
  if ((nextEnabled || deleteSyncMode !== "off") && !embyWebhookSecretEncrypted) {
    const generatedSecret = randomBytes(32).toString("hex");
    embyWebhookSecretEncrypted = encryptStrmSecret(generatedSecret, masterSecret);
  }

  const sPatch = expectOptionalPlainObject(rawPayload.scraper, "刮削配置");
  const artPatch = expectOptionalPlainObject(sPatch?.artwork, "图片下载选项");
  const prevScraper = existing.scraper;
  const nextArtwork = {
    ...prevScraper.artwork,
    ...(artPatch
      ? {
          ...(expectOptionalBoolean(artPatch.poster, "poster") !== undefined
            ? { poster: Boolean(artPatch.poster) }
            : {}),
          ...(expectOptionalBoolean(artPatch.fanart, "fanart") !== undefined
            ? { fanart: Boolean(artPatch.fanart) }
            : {}),
          ...(expectOptionalBoolean(artPatch.clearlogo, "clearlogo") !== undefined
            ? { clearlogo: Boolean(artPatch.clearlogo) }
            : {}),
          ...(expectOptionalBoolean(artPatch.thumb, "thumb") !== undefined
            ? { thumb: Boolean(artPatch.thumb) }
            : {}),
          ...(expectOptionalBoolean(artPatch.seasonPoster, "seasonPoster") !== undefined
            ? { seasonPoster: Boolean(artPatch.seasonPoster) }
            : {}),
          ...(expectOptionalBoolean(artPatch.episodeThumb, "episodeThumb") !== undefined
            ? { episodeThumb: Boolean(artPatch.episodeThumb) }
            : {}),
          ...(expectOptionalBoolean(artPatch.banner, "banner") !== undefined
            ? { banner: Boolean(artPatch.banner) }
            : {}),
          ...(expectOptionalBoolean(artPatch.disc, "disc") !== undefined
            ? { disc: Boolean(artPatch.disc) }
            : {}),
          ...(expectOptionalNumber(artPatch.extraFanartCount, "额外背景图数量") !== undefined
            ? {
                extraFanartCount: clampInteger(
                  artPatch.extraFanartCount,
                  prevScraper.artwork.extraFanartCount,
                  0,
                  5,
                ),
              }
            : {}),
          ...(expectOptionalBoolean(artPatch.downloadActors, "下载演员头像") !== undefined
            ? { downloadActors: Boolean(artPatch.downloadActors) }
            : {}),
        }
      : {}),
  };

  if (sPatch?.ratingPriority !== undefined && !Array.isArray(sPatch.ratingPriority)) {
    throw new StrmRuntimeError(400, "评分源优先级必须为字符串数组。");
  }
  const nextScraper = {
    enabled: expectOptionalBoolean(sPatch?.enabled, "自动刮削开关") ?? prevScraper.enabled,
    enableTmdb: expectOptionalBoolean(sPatch?.enableTmdb, "TMDB 开关") ?? prevScraper.enableTmdb,
    enableDouban: expectOptionalBoolean(sPatch?.enableDouban, "豆瓣开关") ?? prevScraper.enableDouban,
    enableImdb: expectOptionalBoolean(sPatch?.enableImdb, "IMDb 开关") ?? prevScraper.enableImdb,
    enableBangumi:
      expectOptionalBoolean(sPatch?.enableBangumi, "Bangumi 开关") ?? prevScraper.enableBangumi,
    enableOmdb: expectOptionalBoolean(sPatch?.enableOmdb, "OMDb 开关") ?? prevScraper.enableOmdb,
    omdbApiKeyEncrypted: resolveUpdatedEncryptedSecret(
      expectOptionalString(sPatch?.omdbApiKey, "OMDb API Key", 1024),
      prevScraper.omdbApiKeyEncrypted,
      masterSecret,
    ),
    enableFanart: expectOptionalBoolean(sPatch?.enableFanart, "Fanart 开关") ?? prevScraper.enableFanart,
    fanartApiKeyEncrypted: resolveUpdatedEncryptedSecret(
      expectOptionalString(sPatch?.fanartApiKey, "Fanart API Key", 1024),
      prevScraper.fanartApiKeyEncrypted,
      masterSecret,
    ),
    ratingPriority:
      Array.isArray(sPatch?.ratingPriority) && sPatch.ratingPriority.length > 0
        ? normalizeRatingPriorityForView(
            sPatch.ratingPriority.filter((x): x is string => typeof x === "string"),
          )
        : normalizeRatingPriorityForView(prevScraper.ratingPriority),
    writeLockdata:
      expectOptionalBoolean(sPatch?.writeLockdata, "写入锁定标记") ?? prevScraper.writeLockdata,
    respectExistingLockdata:
      expectOptionalBoolean(sPatch?.respectExistingLockdata, "尊重已有锁定") ??
      prevScraper.respectExistingLockdata,
    forceOverwrite:
      expectOptionalBoolean(sPatch?.forceOverwrite, "强制覆盖已有元数据") ??
      prevScraper.forceOverwrite,
    artwork: nextArtwork,
  };

  const ratioRaw = expectOptionalNumber(
    rawPayload.cloudMissingAbortThresholdRatio,
    "云端消失熔断比例",
  );
  const cloudMissingAbortThresholdRatio =
    ratioRaw !== undefined
      ? Math.max(0.01, Math.min(1, ratioRaw))
      : existing.cloudMissingAbortThresholdRatio;

  const rawUsername = expectOptionalString(rawPayload.openlistUsername, "OpenList 用户名", 300);
  const dailyReconcileEnabled =
    expectOptionalBoolean(rawPayload.dailyReconcileEnabled, "每日定时校对开关") ??
    existing.dailyReconcileEnabled;
  const dailyReconcileHour = clampInteger(
    expectOptionalNumber(rawPayload.dailyReconcileHour, "每日定时校对小时"),
    existing.dailyReconcileHour,
    0,
    23,
  );
  const cloudMissingAbortThresholdCount = clampInteger(
    expectOptionalNumber(rawPayload.cloudMissingAbortThresholdCount, "云端消失熔断数量"),
    existing.cloudMissingAbortThresholdCount,
    1,
    1_000,
  );
  const deleteBatchFuseCount = clampInteger(
    expectOptionalNumber(rawPayload.deleteBatchFuseCount, "批量删除熔断上限"),
    existing.deleteBatchFuseCount,
    1,
    500,
  );
  const deleteDelaySeconds = clampInteger(
    expectOptionalNumber(rawPayload.deleteDelaySeconds, "防改名复核等待秒数"),
    existing.deleteDelaySeconds,
    5,
    300,
  );

  const updatedRecord: StrmSettingsRecord = {
    accountId,
    enabled: nextEnabled,
    openlistBaseUrl,
    openlistAuthMode,
    openlistUsername: rawUsername !== undefined ? rawUsername.trim() : existing.openlistUsername,
    openlistTokenEncrypted,
    openlistPasswordEncrypted,
    playUrlPrefix,
    urlEncodingMode,
    dailyReconcileEnabled,
    dailyReconcileHour,
    cloudMissingAbortThresholdCount,
    cloudMissingAbortThresholdRatio,
    deleteSyncMode,
    deleteBatchFuseCount,
    deleteDelaySeconds,
    embyWebhookSecretEncrypted,
    scraper: nextScraper,
    updatedAt: new Date().toISOString(),
  };

  if (rawStrmRootDir !== undefined) {
    const savedRoot = await saveStrmRootDirSetting(rawStrmRootDir, {
      ...(deps?.repository ? { repository: deps.repository } : {}),
      store,
      accountId,
    });
    strmRoot = savedRoot.strmRoot;
  }

  const saved = await store.upsertSettings(updatedRecord);

  // OpenList 凭据或地址变动后重置旧上传队列
  const existingQueue = getRuntimeState().uploadQueues.get(accountId);
  if (existingQueue) {
    existingQueue.stop();
    getRuntimeState().uploadQueues.delete(accountId);
  }

  if (saved.enabled && !isRehearsalMode() && !isDemoMode()) {
    const counts = await store.getOverviewCounts(accountId);
    await inspectMountSentinel(strmRoot, counts.entriesActive, true);
  }

  return buildApiStrmSettingsView(saved, masterSecret);
}

async function resolveAccountOpenListOptions(
  accountId: string,
  store: StrmStore,
  override?: StrmOpenListTestOverride,
): Promise<{
  baseUrl: string;
  authMode: StrmOpenListAuthMode;
  token: string | null;
  username: string | null;
  password: string | null;
}> {
  const settings = await store.getSettings(accountId);
  const masterSecret = await store.resolveMasterSecret();

  const savedToken = safeDecryptSecret(settings.openlistTokenEncrypted, masterSecret);
  const savedPassword = safeDecryptSecret(settings.openlistPasswordEncrypted, masterSecret);

  const rawOverride = expectOptionalPlainObject(override, "OpenList 测试参数");
  const ovBaseUrl = expectOptionalString(rawOverride?.openlistBaseUrl, "OpenList 服务地址");
  const ovAuthMode = expectOptionalString(rawOverride?.openlistAuthMode, "OpenList 鉴权方式", 32);
  const ovUsername = expectOptionalString(rawOverride?.openlistUsername, "OpenList 用户名", 300);
  const ovToken = expectOptionalString(rawOverride?.openlistToken, "OpenList 访问令牌", 4096);
  const ovPassword = expectOptionalString(rawOverride?.openlistPassword, "OpenList 登录密码", 1024);

  const baseUrl = (ovBaseUrl?.trim() || settings.openlistBaseUrl).trim();
  const authMode: StrmOpenListAuthMode =
    ovAuthMode === "password" || ovAuthMode === "token"
      ? ovAuthMode
      : settings.openlistAuthMode;
  const username = (ovUsername?.trim() || settings.openlistUsername).trim();

  const pickOverrideSecret = (raw: string | undefined, saved: string | null): string | null => {
    if (raw === undefined) return saved;
    const trimmed = raw.trim();
    if (!trimmed || isMaskedStrmSecretPlaceholder(trimmed)) return saved;
    return trimmed;
  };

  const token = pickOverrideSecret(ovToken, savedToken);
  const password = pickOverrideSecret(ovPassword, savedPassword);

  return {
    baseUrl,
    authMode,
    token,
    username: username || null,
    password,
  };
}

async function buildAccountOpenListClient(
  accountId: string,
  store: StrmStore,
  override?: StrmOpenListTestOverride,
): Promise<OpenListClient> {
  const opts = await resolveAccountOpenListOptions(accountId, store, override);
  if (!opts.baseUrl) {
    throw new StrmRuntimeError(400, "请先填写并保存 OpenList 服务地址。");
  }
  try {
    return createOpenListClient({
      baseUrl: opts.baseUrl,
      authMode: opts.authMode,
      token: opts.token,
      username: opts.username,
      password: opts.password,
    });
  } catch (error) {
    throw new StrmRuntimeError(
      400,
      error instanceof Error ? error.message : "OpenList 配置格式无效。",
    );
  }
}

/** 测试 OpenList 服务连通性（支持传入页面表单未保存的临时覆盖值）。 */
export async function testOpenListConnection(
  accountId: string,
  override?: StrmOpenListTestOverride,
  deps?: { store?: StrmStore; fetchImpl?: typeof fetch },
): Promise<{ ok: boolean; message: string; rootCount?: number }> {
  const store = deps?.store ?? getStrmStore();
  const opts = await resolveAccountOpenListOptions(accountId, store, override);
  if (!opts.baseUrl) {
    return { ok: false, message: "请先填写 OpenList 服务地址。" };
  }
  const res = await testOpenListClientConnection({
    baseUrl: opts.baseUrl,
    authMode: opts.authMode,
    token: opts.token,
    username: opts.username,
    password: opts.password,
    ...(deps?.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  return {
    ok: res.ok,
    message: res.message,
    ...(res.rootCount !== undefined ? { rootCount: res.rootCount } : {}),
  };
}

/**
 * 将 OpenList 目录读取失败转换为脱敏后的友好中文说明，避免吞掉上游真实错误（如 refresh token 过期）。
 */
export function formatOpenListReadError(targetPath: string, error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const safeDetail = redactSensitiveString(raw, 260).trim();
  const isAuthExpired =
    (error instanceof OpenListError && error.code === "AUTH_FAILED") ||
    /refresh\s*token|invalid_grant|token.*(?:expired|invalid|incorrect)|unauthorized|access\s*denied|expired|401|403|鉴权失败|登录凭证/i.test(
      safeDetail,
    );
  if (isAuthExpired) {
    return `无法读取 OpenList 目录「${targetPath}」：OpenList 中该网盘的登录凭证已过期或失效，请前往 OpenList 后台「存储」重新授权/更新该网盘后再试${safeDetail ? `（详情：${safeDetail}）` : ""}。`;
  }
  if (error instanceof OpenListError && error.code === "TIMEOUT") {
    return `读取 OpenList 目录「${targetPath}」超时，该网盘响应较慢，请稍后重试${safeDetail ? `（详情：${safeDetail}）` : ""}。`;
  }
  if (error instanceof OpenListError && error.code === "NETWORK_ERROR") {
    return `无法连接 OpenList 读取目录「${targetPath}」，请检查 OpenList 服务地址与网络连通性${safeDetail ? `（详情：${safeDetail}）` : ""}。`;
  }
  if (safeDetail) {
    return `无法读取 OpenList 目录「${targetPath}」：${safeDetail}`;
  }
  return `无法读取 OpenList 目录「${targetPath}」，请确认 OpenList 已连通且该挂载路径存在。`;
}

/** 浏览账号已配置 OpenList 目录下的子文件夹与文件（补全每项完整 `path`）。 */
export async function browseOpenListDirectory(
  accountId: string,
  targetPath: string,
  options?: { refresh?: boolean; store?: StrmStore; client?: OpenListClient },
): Promise<{
  ok: true;
  path: string;
  items: Array<{ name: string; path: string; isDir: boolean; size: number }>;
}> {
  const client =
    options?.client ??
    (await buildAccountOpenListClient(accountId, options?.store ?? getStrmStore()));

  let normalizedPath: string;
  try {
    normalizedPath = normalizeStrmOpenListPath(targetPath || "/");
  } catch (error) {
    throw new StrmRuntimeError(
      400,
      error instanceof Error ? error.message : "OpenList 目录路径格式无效。",
    );
  }

  try {
    const res = await client.listDirectory(normalizedPath, {
      page: 1,
      perPage: 500,
      refresh: Boolean(options?.refresh),
    });
    return {
      ok: true,
      path: res.path,
      items: res.items.map((item) => ({
        name: item.name,
        path: joinOpenListPath(res.path, item.name),
        isDir: item.isDir,
        size: item.size,
      })),
    };
  } catch (error) {
    const status =
      error instanceof OpenListError &&
      (error.code === "INVALID_PATH" || error.code === "INVALID_URL")
        ? 400
        : 502;
    throw new StrmRuntimeError(status, formatOpenListReadError(normalizedPath, error));
  }
}

async function assertAccountStorageOwned(
  accountId: string,
  connectedStorageId: string,
  listStoragesFn?: (acct: string) => Promise<ConnectedStorage[]>,
): Promise<ConnectedStorage> {
  const storages = await (listStoragesFn ?? ((acct) => getWorkflowRepository().listConnectedStorages(acct)))(
    accountId,
  );
  const found = storages.find((s) => s.id === connectedStorageId && s.accountId === accountId);
  if (!found) {
    throw new StrmRuntimeError(404, "找不到指定的网盘连接，请刷新后重新选择。");
  }
  return found;
}

function assertLocalSubpathNoCollision(
  strmRoot: string,
  candidateSubpath: string,
  existingMappings: readonly StrmDirectoryMapping[],
  ignoreMappingId?: string,
): void {
  const candidateAbs = resolveSafeStrmPath(strmRoot, candidateSubpath);
  for (const existing of existingMappings) {
    if (ignoreMappingId && existing.id === ignoreMappingId) continue;
    const existingAbs = resolveSafeStrmPath(strmRoot, existing.localSubpath);
    if (areDirectoriesNested(candidateAbs, existingAbs)) {
      throw new StrmRuntimeError(
        409,
        `本地 STRM 子目录「${candidateSubpath}」与已有映射「${existing.localSubpath}」存在重复或嵌套关系，请改用独立的子目录名。`,
      );
    }
  }
}

/** 新增云端目录 ↔ OpenList 路径 ↔ 本地 STRM 映射。 */
export async function createStrmMapping(
  accountId: string,
  payload: StrmMappingCreateInput,
  deps?: {
    store?: StrmStore;
    strmRoot?: string;
    listStorages?: (acct: string) => Promise<ConnectedStorage[]>;
  },
): Promise<ApiStrmMappingView> {
  const raw = expectOptionalPlainObject(payload, "目录映射参数") ?? {};
  const strmRoot = deps?.strmRoot ?? (await resolveConfiguredStrmRoot());
  const store = deps?.store ?? getStrmStore();

  const storageId = expectOptionalString(raw.connectedStorageId, "云盘连接标识", 200)?.trim();
  if (!storageId) {
    throw new StrmRuntimeError(400, "请选择对应的云盘连接。");
  }
  const storage = await assertAccountStorageOwned(accountId, storageId, deps?.listStorages);

  const rawOpenlistPath = expectOptionalString(raw.openlistPath, "OpenList 目录路径", 1000);
  let openlistPath: string;
  try {
    openlistPath = normalizeStrmOpenListPath(rawOpenlistPath || "/");
  } catch (error) {
    throw new StrmRuntimeError(
      400,
      error instanceof Error ? error.message : "OpenList 路径格式无效。",
    );
  }
  const rawLocalSubpath = expectOptionalString(raw.localSubpath, "本地 STRM 子目录", 500) ?? "";
  const localSubpath = validateAndNormalizeLocalSubpath(strmRoot, rawLocalSubpath);
  const rawEmbyPrefix = expectOptionalString(raw.embyPathPrefix, "Emby 路径前缀", 1000) ?? "";
  const embyPathPrefix = validateEmbyPathPrefix(rawEmbyPrefix);
  const rawMediaKind = expectOptionalString(raw.mediaKind, "媒体分类", 32);
  if (
    rawMediaKind !== undefined &&
    rawMediaKind !== "movie" &&
    rawMediaKind !== "tv" &&
    rawMediaKind !== "mixed"
  ) {
    throw new StrmRuntimeError(400, "媒体分类仅支持 movie、tv 或 mixed。");
  }
  const mediaKind: StrmMediaKind =
    rawMediaKind === "movie" || rawMediaKind === "tv" ? rawMediaKind : "mixed";

  const rawStorageLabel = expectOptionalString(raw.storageLabel, "网盘名称", 200);
  const rawRemoteRootId = expectOptionalNullableString(raw.remoteRootId, "云端根目录 ID", 300);
  const rawRemoteRootPath = expectOptionalString(raw.remoteRootPath, "云端根目录路径", 1000) ?? "";
  const copySubtitles = expectOptionalBoolean(raw.copySubtitles, "拷贝外挂字幕开关") ?? true;
  const uploadScrapedToCloud =
    expectOptionalBoolean(raw.uploadScrapedToCloud, "回传云端开关") ?? false;
  const enabled = expectOptionalBoolean(raw.enabled, "启用映射开关") ?? true;

  const existingMappings = await store.listMappings(accountId);
  assertLocalSubpathNoCollision(strmRoot, localSubpath, existingMappings);

  const nowIso = new Date().toISOString();
  const record: StrmDirectoryMapping = {
    id: `strmm_${randomBytes(12).toString("hex")}`,
    accountId,
    connectedStorageId: storage.id,
    storageLabel: rawStorageLabel?.trim() || driveDisplayName(storage),
    remoteRootId: rawRemoteRootId?.trim() || null,
    remoteRootPath: rawRemoteRootPath.trim(),
    openlistPath,
    localSubpath,
    embyPathPrefix,
    mediaKind,
    copySubtitles,
    uploadScrapedToCloud,
    enabled,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  try {
    const saved = await store.upsertMapping(record);
    return toApiMappingView(saved);
  } catch (error) {
    const pgCode = (error as { code?: string } | null)?.code;
    if (pgCode === "23505") {
      throw new StrmRuntimeError(409, "本地 STRM 子目录已被其他映射占用，请更换目录名。");
    }
    throw error;
  }
}

/** 更新已有目录映射（支持局部 PATCH 更新）。 */
export async function detectSettingsPathChangeOffer(
  accountId: string,
  before: StrmSettingsRecord,
  after: StrmSettingsRecord,
  deps?: { store?: StrmStore },
): Promise<StrmPathChangeOffer | null> {
  if (isDemoMode() || isRehearsalMode()) return null;
  const store = deps?.store ?? getStrmStore();
  const entries = await listAllStrmEntriesPaged(store, accountId, { status: "active" });
  return buildOpenlistSettingsChangeOffer({
    before,
    after,
    entriesCount: entries.length,
  });
}

export async function detectMappingPathChangeOffer(
  accountId: string,
  before: StrmDirectoryMapping,
  after: StrmDirectoryMapping,
  deps?: { store?: StrmStore; strmRoot?: string },
): Promise<StrmPathChangeOffer | null> {
  if (isDemoMode() || isRehearsalMode()) return null;
  const store = deps?.store ?? getStrmStore();
  const strmRoot = deps?.strmRoot ?? (await resolveConfiguredStrmRoot());
  const entries = await listAllStrmEntriesPaged(store, accountId, { mappingId: after.id });
  return buildMappingChangeOffer({
    strmRoot,
    before,
    after,
    entriesCount: entries.length,
  });
}

/**
 * 执行路径变更后的本地文件/链接/台账无损同步（保留原文件、避免重刮）。
 */
export async function runStrmPathSync(
  accountId: string,
  req: StrmPathSyncRequest,
  deps?: {
    store?: StrmStore;
    strmRoot?: string;
    repository?: Pick<WorkflowRepository, "getSetting">;
  },
): Promise<StrmPathSyncResult> {
  if (isDemoMode()) {
    throw new StrmRuntimeError(403, "演示模式只读，无法执行路径同步。");
  }
  if (isRehearsalMode()) {
    throw new StrmRuntimeError(403, "演练隔离模式禁止写入本地 STRM 目录或修改台账。");
  }
  const store = deps?.store ?? getStrmStore();
  const strmRoot = deps?.strmRoot ?? (await resolveConfiguredStrmRoot(deps?.repository));
  const repo = deps?.repository ?? getAccountScopedSettings(accountId, getWorkflowRepository());
  const logger = createStrmLogger(accountId);
  try {
    return await executeStrmPathSync(accountId, req, {
      store,
      strmRoot,
      validateRootInput: validateStrmRootDirInput,
      assertWritableRoot: assertStrmRootDirectoryWritable,
      refreshServers: refreshConfiguredMediaServers,
      settingsRepository: repo,
      onLog: (level, message) => {
        logger.log({ stage: "sync", level, message });
      },
    });
  } catch (error) {
    if (error instanceof StrmRuntimeError) throw error;
    throw new StrmRuntimeError(
      400,
      error instanceof Error ? error.message : "路径同步执行失败。",
    );
  }
}

export async function updateStrmMapping(
  accountId: string,
  mappingId: string,
  payload: StrmMappingUpdateInput,
  deps?: {
    store?: StrmStore;
    strmRoot?: string;
    listStorages?: (acct: string) => Promise<ConnectedStorage[]>;
  },
): Promise<ApiStrmMappingView> {
  const raw = expectOptionalPlainObject(payload, "更新映射参数") ?? {};
  const strmRoot = deps?.strmRoot ?? (await resolveConfiguredStrmRoot());
  const store = deps?.store ?? getStrmStore();
  const existing = await store.getMapping(accountId, mappingId);
  if (!existing) {
    throw new StrmRuntimeError(404, "找不到指定的 STRM 目录映射。");
  }

  const rawStorageId = expectOptionalString(raw.connectedStorageId, "云盘连接标识", 200);
  const rawStorageLabel = expectOptionalString(raw.storageLabel, "网盘名称", 200);

  let connectedStorageId = existing.connectedStorageId;
  let storageLabel = existing.storageLabel;
  if (rawStorageId !== undefined && rawStorageId.trim() !== existing.connectedStorageId) {
    const trimmedStorageId = rawStorageId.trim();
    if (!trimmedStorageId) {
      throw new StrmRuntimeError(400, "云盘连接标识不能为空。");
    }
    const nextStorage = await assertAccountStorageOwned(
      accountId,
      trimmedStorageId,
      deps?.listStorages,
    );
    connectedStorageId = nextStorage.id;
    storageLabel = rawStorageLabel?.trim() || driveDisplayName(nextStorage);
  } else if (rawStorageLabel !== undefined && rawStorageLabel.trim()) {
    storageLabel = rawStorageLabel.trim();
  }

  const rawOpenlistPath = expectOptionalString(raw.openlistPath, "OpenList 目录路径", 1000);
  let openlistPath = existing.openlistPath;
  if (rawOpenlistPath !== undefined) {
    try {
      openlistPath = normalizeStrmOpenListPath(rawOpenlistPath);
    } catch (error) {
      throw new StrmRuntimeError(
        400,
        error instanceof Error ? error.message : "OpenList 路径格式无效。",
      );
    }
  }

  const rawLocalSubpath = expectOptionalString(raw.localSubpath, "本地 STRM 子目录", 500);
  const localSubpath =
    rawLocalSubpath !== undefined
      ? validateAndNormalizeLocalSubpath(strmRoot, rawLocalSubpath)
      : existing.localSubpath;

  if (localSubpath !== existing.localSubpath) {
    const allMappings = await store.listMappings(accountId);
    assertLocalSubpathNoCollision(strmRoot, localSubpath, allMappings, mappingId);
  }

  const rawEmbyPrefix = expectOptionalString(raw.embyPathPrefix, "Emby 路径前缀", 1000);
  const embyPathPrefix =
    rawEmbyPrefix !== undefined
      ? validateEmbyPathPrefix(rawEmbyPrefix)
      : existing.embyPathPrefix;

  const rawMediaKind = expectOptionalString(raw.mediaKind, "媒体分类", 32);
  if (
    rawMediaKind !== undefined &&
    rawMediaKind !== "movie" &&
    rawMediaKind !== "tv" &&
    rawMediaKind !== "mixed"
  ) {
    throw new StrmRuntimeError(400, "媒体分类仅支持 movie、tv 或 mixed。");
  }
  const mediaKind: StrmMediaKind =
    rawMediaKind === "movie" || rawMediaKind === "tv" || rawMediaKind === "mixed"
      ? rawMediaKind
      : existing.mediaKind;

  const rawRemoteRootId = expectOptionalNullableString(raw.remoteRootId, "云端根目录 ID", 300);
  const rawRemoteRootPath = expectOptionalString(raw.remoteRootPath, "云端根目录路径", 1000);
  const copySubtitles = expectOptionalBoolean(raw.copySubtitles, "拷贝外挂字幕开关");
  const uploadScrapedToCloud = expectOptionalBoolean(raw.uploadScrapedToCloud, "回传云端开关");
  const enabled = expectOptionalBoolean(raw.enabled, "启用映射开关");

  const nextRecord: StrmDirectoryMapping = {
    ...existing,
    connectedStorageId,
    storageLabel,
    remoteRootId:
      rawRemoteRootId !== undefined ? (rawRemoteRootId?.trim() || null) : existing.remoteRootId,
    remoteRootPath:
      rawRemoteRootPath !== undefined ? rawRemoteRootPath.trim() : existing.remoteRootPath,
    openlistPath,
    localSubpath,
    embyPathPrefix,
    mediaKind,
    copySubtitles: copySubtitles !== undefined ? copySubtitles : existing.copySubtitles,
    uploadScrapedToCloud:
      uploadScrapedToCloud !== undefined ? uploadScrapedToCloud : existing.uploadScrapedToCloud,
    enabled: enabled !== undefined ? enabled : existing.enabled,
    updatedAt: new Date().toISOString(),
  };

  try {
    const saved = await store.upsertMapping(nextRecord);
    return toApiMappingView(saved);
  } catch (error) {
    const pgCode = (error as { code?: string } | null)?.code;
    if (pgCode === "23505") {
      throw new StrmRuntimeError(409, "本地 STRM 子目录已被其他映射占用，请更换目录名。");
    }
    throw error;
  }
}

/** 删除指定目录映射（不删除本地或云端媒体文件）。 */
export async function deleteStrmMapping(
  accountId: string,
  mappingId: string,
  deps?: { store?: StrmStore },
): Promise<void> {
  const store = deps?.store ?? getStrmStore();
  const deleted = await store.deleteMapping(accountId, mappingId);
  if (!deleted) {
    throw new StrmRuntimeError(404, "找不到要删除的 STRM 目录映射。");
  }
}

// ==================== 巡影 ↔ OpenList 智能对齐探测与一键批量映射 ====================

export type StrmAutoAlignMatchStrategy = "exact_path" | "fingerprint" | "folder_name" | "unmatched";

export interface StrmAutoAlignInput {
  connectedStorageId: string;
  openlistMountRoot: string;
  apply?: boolean;
  copySubtitles?: boolean;
  uploadScrapedToCloud?: boolean;
  embyBasePrefix?: string;
}

export interface StrmAutoAlignCandidateView {
  remoteRootId: string;
  remoteRootPath: string;
  mediaKind: StrmMediaKind;
  openlistPath: string | null;
  localSubpath: string;
  embyPathPrefix: string;
  matchStrategy: StrmAutoAlignMatchStrategy;
  verifiedReachable: boolean;
  matchedSampleFolders: string[];
  sampleRelativePath: string | null;
  sampleStrmUrl: string | null;
  existingMappingId: string | null;
  appliedAction: "none" | "created" | "updated" | "skipped";
  note: string;
}

export interface StrmAutoAlignResult {
  ok: true;
  connectedStorageId: string;
  storageLabel: string;
  openlistMountRoot: string;
  applied: boolean;
  createdCount: number;
  updatedCount: number;
  candidates: StrmAutoAlignCandidateView[];
}

interface InternalLibraryRootSource {
  directoryId: string;
  remoteRootPath: string;
  mediaKind: StrmMediaKind;
  preferredSubpath: string;
}

interface InternalOrganizedSample {
  organizedRelativePath: string;
  organizedName: string;
  topFolder: string;
}

interface OpenListDirSnapshot {
  path: string;
  depth: number;
  items: Array<{ name: string; isDir: boolean; size: number; sign?: string | null }>;
}

const MAX_AUTO_ALIGN_BFS_DEPTH = 2;
const MAX_AUTO_ALIGN_LIST_CALLS = 15;

function sanitizeLocalSubpathLeaf(raw: string, fallback: string): string {
  const leaf = raw
    .replaceAll("\\", "/")
    .split("/")
    .filter(Boolean)
    .pop()
    ?.replace(/[:*?"<>|]/g, "")
    .trim();
  if (!leaf || leaf === "." || leaf === "..") return fallback;
  return leaf;
}

function inferPreferredLocalSubpath(remoteRootPath: string, mediaKind: StrmMediaKind): string {
  const leaf = sanitizeLocalSubpathLeaf(remoteRootPath, "");
  const lower = leaf.toLowerCase();
  if (lower === "anime" || lower === "动漫" || lower === "番剧" || lower === "动画") {
    return "Anime";
  }
  if (mediaKind === "movie" || lower === "movies" || lower === "movie" || lower === "电影") {
    return "Movies";
  }
  if (mediaKind === "tv" || lower === "tv" || lower === "tv shows" || lower === "剧集" || lower === "电视剧") {
    return "TV";
  }
  return leaf || "Media";
}

function folderNameAliasesForCandidate(candidate: InternalLibraryRootSource): Set<string> {
  const leaf = sanitizeLocalSubpathLeaf(candidate.remoteRootPath, "").toLowerCase();
  const aliases = new Set<string>();
  if (leaf) aliases.add(leaf);
  if (candidate.preferredSubpath === "Anime") {
    for (const alias of ["anime", "动漫", "番剧", "动画"]) aliases.add(alias);
  } else if (candidate.mediaKind === "movie" || candidate.preferredSubpath === "Movies") {
    for (const alias of ["movies", "movie", "电影"]) aliases.add(alias);
  } else if (candidate.mediaKind === "tv" || candidate.preferredSubpath === "TV") {
    for (const alias of ["tv", "tv shows", "shows", "series", "剧集", "电视剧"]) aliases.add(alias);
  }
  return aliases;
}

function splitCleanPathSegments(rawPath: string): string[] {
  return rawPath
    .replaceAll("\\", "/")
    .split("/")
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== ".");
}

function openlistPathEndsWithSegments(openlistPath: string, suffixSegments: readonly string[]): boolean {
  if (suffixSegments.length === 0) return false;
  const pathSegments = splitCleanPathSegments(openlistPath);
  if (pathSegments.length < suffixSegments.length) return false;
  const offset = pathSegments.length - suffixSegments.length;
  for (let i = 0; i < suffixSegments.length; i += 1) {
    if (pathSegments[offset + i]!.toLowerCase() !== suffixSegments[i]!.toLowerCase()) {
      return false;
    }
  }
  return true;
}

function pickNonCollidingLocalSubpath(
  strmRoot: string,
  preferred: string,
  storageLabel: string,
  occupiedSubpaths: readonly string[],
): string {
  const cleanPreferred = preferred.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "") || "Media";
  const isAvailable = (candidate: string): boolean => {
    let candidateAbs: string;
    try {
      candidateAbs = resolveSafeStrmPath(strmRoot, candidate);
    } catch {
      return false;
    }
    for (const existing of occupiedSubpaths) {
      try {
        const existingAbs = resolveSafeStrmPath(strmRoot, existing);
        if (areDirectoriesNested(candidateAbs, existingAbs)) {
          return false;
        }
      } catch {
        continue;
      }
    }
    return true;
  };

  if (isAvailable(cleanPreferred)) return cleanPreferred;

  const cleanLabel = storageLabel
    .replace(/[\\/:*?"<>|()（）\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
  if (cleanLabel) {
    const withLabel = `${cleanPreferred}-${cleanLabel}`;
    if (isAvailable(withLabel)) return withLabel;
  }

  for (let idx = 2; idx <= 50; idx += 1) {
    const numbered = `${cleanPreferred}-${idx}`;
    if (isAvailable(numbered)) return numbered;
  }
  return `${cleanPreferred}-${randomBytes(3).toString("hex")}`;
}

async function defaultLoadScanRootsForStorage(
  pool: Pool,
  accountId: string,
  connectedStorageId: string,
): Promise<Array<{ directoryId: string; name: string; mediaKind?: StrmMediaKind }>> {
  try {
    const scanStore = new PostgresScanStore(pool);
    const configs = await scanStore.listConfigurations({ accountId, connectedStorageId }, 50);
    const out: Array<{ directoryId: string; name: string; mediaKind?: StrmMediaKind }> = [];
    for (const cfg of configs) {
      if (cfg.configId.startsWith("msg_")) continue;
      if (cfg.movieTargetDirectoryId) {
        out.push({
          directoryId: cfg.movieTargetDirectoryId,
          name: cfg.movieTargetDirectoryName?.trim() || "Movies",
          mediaKind: "movie",
        });
      }
      if (cfg.tvTargetDirectoryId) {
        out.push({
          directoryId: cfg.tvTargetDirectoryId,
          name: cfg.tvTargetDirectoryName?.trim() || "TV",
          mediaKind: "tv",
        });
      }
      for (const root of cfg.sourceRoots) {
        if (!root.directoryId?.trim()) continue;
        out.push({
          directoryId: root.directoryId.trim(),
          name: root.name?.trim() || "Media",
          mediaKind: cfg.mediaKind,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function defaultLoadOrganizedSamples(
  pool: Pool,
  accountId: string,
  connectedStorageId: string,
  targetRootIds: readonly string[],
): Promise<Map<string, Array<{ organizedRelativePath: string; organizedName: string }>>> {
  const map = new Map<string, Array<{ organizedRelativePath: string; organizedName: string }>>();
  if (targetRootIds.length === 0) return map;
  try {
    const res = await pool.query<{
      target_root_id: string;
      organized_relative_path: string;
      organized_name: string;
    }>(
      `SELECT target_root_id, organized_relative_path, organized_name
         FROM (
           SELECT target_root_id,
                  organized_relative_path,
                  organized_name,
                  ROW_NUMBER() OVER (PARTITION BY target_root_id ORDER BY updated_at DESC, file_id ASC) AS rn
             FROM library_organized_index
            WHERE account_id = $1
              AND connected_storage_id = $2
              AND target_root_id = ANY($3::text[])
         ) ranked
        WHERE rn <= 5`,
      [accountId, connectedStorageId, [...targetRootIds]],
    );
    for (const row of res.rows) {
      const list = map.get(row.target_root_id) ?? [];
      list.push({
        organizedRelativePath: row.organized_relative_path,
        organizedName: row.organized_name,
      });
      map.set(row.target_root_id, list);
    }
  } catch {
    // 索引表尚未初始化或无数据时安全降级为空样本
  }
  return map;
}

/**
 * 巡影 ↔ OpenList 智能对齐探测与一键批量映射：
 * 1. 拉取该网盘在巡影中的真实默认库目录（Movies/TV/Anime）与扫描配置目录及整理索引样本；
 * 2. 在 `openlistMountRoot` 下做三层确定性探测：精确路径直连 → 样本片目指纹（BFS ≤ 2 层 / ≤ 15 目录） → 末段目录名；
 * 3. 生成真实样片 `.strm` 播放链接预览并核验 OpenList 路径可达；
 * 4. 当 `apply === true` 时批量创建或更新映射，一步到位完成整块网盘的映射配置。
 */
export async function autoAlignStrmMappings(
  accountId: string,
  input: StrmAutoAlignInput,
  deps?: {
    store?: StrmStore;
    strmRoot?: string;
    pool?: Pool;
    openlistClient?: OpenListClient;
    listStorages?: (acct: string) => Promise<ConnectedStorage[]>;
    loadScanRoots?: (
      accountId: string,
      connectedStorageId: string,
    ) => Promise<Array<{ directoryId: string; name: string; mediaKind?: StrmMediaKind }>>;
    loadOrganizedSamples?: (
      accountId: string,
      connectedStorageId: string,
      targetRootIds: readonly string[],
    ) => Promise<Map<string, Array<{ organizedRelativePath: string; organizedName: string }>>>;
  },
): Promise<StrmAutoAlignResult> {
  const raw = expectOptionalPlainObject(input, "智能对齐请求参数") ?? {};
  const storageId = expectOptionalString(raw.connectedStorageId, "网盘连接标识", 200)?.trim();
  if (!storageId) {
    throw new StrmRuntimeError(400, "请选择要对齐的网盘连接。");
  }
  const rawMountRoot = expectOptionalString(raw.openlistMountRoot, "OpenList 挂载目录", 1000) ?? "/";
  let openlistMountRoot: string;
  try {
    openlistMountRoot = normalizeStrmOpenListPath(rawMountRoot || "/");
  } catch (error) {
    throw new StrmRuntimeError(
      400,
      error instanceof Error ? error.message : "OpenList 挂载目录路径格式无效。",
    );
  }
  const apply = expectOptionalBoolean(raw.apply, "一键应用开关") ?? false;
  const copySubtitlesInput = expectOptionalBoolean(raw.copySubtitles, "拷贝外挂字幕开关");
  const uploadScrapedToCloudInput = expectOptionalBoolean(raw.uploadScrapedToCloud, "回传云端开关");
  const copySubtitles = copySubtitlesInput ?? true;
  const uploadScrapedToCloud = uploadScrapedToCloudInput ?? false;
  const rawEmbyBasePrefix = expectOptionalString(raw.embyBasePrefix, "Emby 路径前缀", 1000) ?? "";
  const embyBasePrefix = rawEmbyBasePrefix.trim() ? validateEmbyPathPrefix(rawEmbyBasePrefix) : "";

  const storage = await assertAccountStorageOwned(accountId, storageId, deps?.listStorages);
  const storageLabel = driveDisplayName(storage);
  const store = deps?.store ?? getStrmStore(deps?.pool);
  const strmRoot = deps?.strmRoot ?? (await resolveConfiguredStrmRoot());
  const pool = deps?.pool ?? (deps?.store ? undefined : getLibraryPool());

  const [settings, existingMappings] = await Promise.all([
    store.getSettings(accountId),
    store.listMappings(accountId),
  ]);

  const openlistClient = deps?.openlistClient ?? (await buildAccountOpenListClient(accountId, store));

  // 1. 收集巡影该网盘全部真实媒体目录
  const rootMap = new Map<string, InternalLibraryRootSource>();
  const registerRoot = (entry: InternalLibraryRootSource) => {
    const id = entry.directoryId.trim();
    if (!id || rootMap.has(id)) return;
    rootMap.set(id, { ...entry, directoryId: id });
  };

  const defaults = resolveDefaultLibraryDirectories({
    provider: storage.provider,
    moviesCid: storage.moviesCid ?? null,
    tvCid: storage.tvCid ?? null,
  });
  if (defaults.movie) {
    registerRoot({
      directoryId: defaults.movie.directoryId,
      remoteRootPath: defaults.movie.name,
      mediaKind: "movie",
      preferredSubpath: "Movies",
    });
  }
  if (defaults.tv) {
    registerRoot({
      directoryId: defaults.tv.directoryId,
      remoteRootPath: defaults.tv.name,
      mediaKind: "tv",
      preferredSubpath: "TV",
    });
  }
  if (storage.animeCid?.trim()) {
    const rootName = process.env.MEDIA_TRACK_LIBRARY_ROOT_DIR?.trim() || "Mediary Scout";
    const animeLeaf = process.env.MEDIA_TRACK_LIBRARY_ANIME_DIR?.trim() || "Anime";
    registerRoot({
      directoryId: storage.animeCid.trim(),
      remoteRootPath: `${rootName}/${animeLeaf}`,
      mediaKind: "tv",
      preferredSubpath: "Anime",
    });
  }

  const scanRoots = deps?.loadScanRoots
    ? await deps.loadScanRoots(accountId, storage.id)
    : pool
      ? await defaultLoadScanRootsForStorage(pool, accountId, storage.id)
      : [];
  for (const root of scanRoots) {
    const mediaKind: StrmMediaKind =
      root.mediaKind === "movie" || root.mediaKind === "tv" ? root.mediaKind : "mixed";
    registerRoot({
      directoryId: root.directoryId,
      remoteRootPath: root.name,
      mediaKind,
      preferredSubpath: inferPreferredLocalSubpath(root.name, mediaKind),
    });
  }

  const rootSources = [...rootMap.values()];
  const sampleRawMap = deps?.loadOrganizedSamples
    ? await deps.loadOrganizedSamples(
        accountId,
        storage.id,
        rootSources.map((r) => r.directoryId),
      )
    : pool
      ? await defaultLoadOrganizedSamples(
          pool,
          accountId,
          storage.id,
          rootSources.map((r) => r.directoryId),
        )
      : new Map<string, Array<{ organizedRelativePath: string; organizedName: string }>>();

  const samplesByRootId = new Map<string, InternalOrganizedSample[]>();
  for (const [rootId, list] of sampleRawMap.entries()) {
    const parsed: InternalOrganizedSample[] = [];
    for (const item of list) {
      const cleanRel = item.organizedRelativePath.replaceAll("\\", "/").replace(/^\/+/, "").trim();
      if (!cleanRel) continue;
      const topFolder = cleanRel.split("/").filter(Boolean)[0] ?? item.organizedName.trim();
      parsed.push({
        organizedRelativePath: cleanRel,
        organizedName: item.organizedName.trim(),
        topFolder,
      });
    }
    samplesByRootId.set(rootId, parsed);
  }

  // 2. 有界 OpenList 目录探测缓存
  const dirCache = new Map<string, OpenListDirSnapshot | null>();
  const dirErrorCache = new Map<string, unknown>();
  const listDirCached = async (
    targetPath: string,
    depth: number,
  ): Promise<OpenListDirSnapshot | null> => {
    const normalized = normalizeStrmOpenListPath(targetPath);
    if (dirCache.has(normalized)) {
      return dirCache.get(normalized) ?? null;
    }
    try {
      const res = await openlistClient.listDirectory(normalized, {
        page: 1,
        perPage: 200,
        refresh: false,
      });
      const snap: OpenListDirSnapshot = {
        path: normalized,
        depth,
        items: res.items.map((it) => ({
          name: it.name,
          isDir: it.isDir,
          size: it.size,
          ...(it.sign !== undefined ? { sign: it.sign } : {}),
        })),
      };
      dirCache.set(normalized, snap);
      return snap;
    } catch (error) {
      dirCache.set(normalized, null);
      dirErrorCache.set(normalized, error);
      return null;
    }
  };

  // 首先确认用户指定的 OpenList 挂载根目录本身可读
  const mountRootSnapshot = await listDirCached(openlistMountRoot, 0);
  if (!mountRootSnapshot) {
    const mountRootError = dirErrorCache.get(normalizeStrmOpenListPath(openlistMountRoot));
    const friendlyMsg = formatOpenListReadError(openlistMountRoot, mountRootError);
    createStrmLogger(accountId).log({
      stage: "system",
      level: "error",
      message: friendlyMsg,
    });
    throw new StrmRuntimeError(502, friendlyMsg);
  }

  // 延迟按需执行的浅层 BFS（最多 2 层、全局最多列 15 个目录）
  let bfsSnapshots: OpenListDirSnapshot[] | null = null;
  const ensureShallowBfs = async (): Promise<OpenListDirSnapshot[]> => {
    if (bfsSnapshots) return bfsSnapshots;
    const collected: OpenListDirSnapshot[] = [mountRootSnapshot];
    const queue: OpenListDirSnapshot[] = [mountRootSnapshot];
    const visited = new Set<string>([mountRootSnapshot.path]);
    let listCalls = 1;

    while (queue.length > 0 && listCalls < MAX_AUTO_ALIGN_LIST_CALLS) {
      const current = queue.shift()!;
      if (current.depth >= MAX_AUTO_ALIGN_BFS_DEPTH) continue;
      for (const item of current.items) {
        if (!item.isDir || isIgnoredStrmEntryName(item.name)) continue;
        if (listCalls >= MAX_AUTO_ALIGN_LIST_CALLS) break;
        const childPath = joinOpenListPath(current.path, item.name);
        if (visited.has(childPath)) continue;
        visited.add(childPath);
        listCalls += 1;
        const snap = await listDirCached(childPath, current.depth + 1);
        if (snap) {
          collected.push(snap);
          queue.push(snap);
        }
      }
    }
    bfsSnapshots = collected;
    return collected;
  };

  // 查找同网盘下的已有映射（严禁跨网盘误匹配覆盖他盘配置）
  const findExistingMapping = (
    remoteRootId: string,
    openlistPath: string | null,
  ): StrmDirectoryMapping | null => {
    const byRoot = existingMappings.find(
      (m) => m.connectedStorageId === storage.id && (m.remoteRootId ?? "") === remoteRootId,
    );
    if (byRoot) return byRoot;
    if (openlistPath) {
      const norm = normalizeStrmOpenListPath(openlistPath).toLowerCase();
      const byPath = existingMappings.find(
        (m) =>
          m.connectedStorageId === storage.id &&
          normalizeStrmOpenListPath(m.openlistPath).toLowerCase() === norm,
      );
      if (byPath) return byPath;
    }
    return null;
  };

  // 跟踪已占用的 OpenList 路径和本地子目录，避免同批次多条候选相互冲突
  const claimedOpenlistPaths = new Set<string>();
  const workingMappings: StrmDirectoryMapping[] = [...existingMappings];
  const candidates: StrmAutoAlignCandidateView[] = [];
  let createdCount = 0;
  let updatedCount = 0;

  for (const source of rootSources) {
    const samples = samplesByRootId.get(source.directoryId) ?? [];
    const sampleFolders = [...new Set(samples.map((s) => s.topFolder).filter(Boolean))];
    const remoteSegments = splitCleanPathSegments(source.remoteRootPath);

    let matchedSnapshot: OpenListDirSnapshot | null = null;
    let matchStrategy: StrmAutoAlignMatchStrategy = "unmatched";
    let matchedSampleFolders: string[] = [];
    let note = "";

    // 第 1 层：精确路径直连匹配（全量挂载最常见，例如 /光鸭/Mediary Scout/Movies）
    const exactCandidates: string[] = [];
    if (remoteSegments.length > 0) {
      if (openlistPathEndsWithSegments(openlistMountRoot, remoteSegments)) {
        exactCandidates.push(openlistMountRoot);
      } else {
        exactCandidates.push(joinOpenListPath(openlistMountRoot, source.remoteRootPath));
        // 兼容挂载根已深入父目录一层（如挂载根为 /光鸭/Mediary Scout，而巡影目录为 Mediary Scout/Movies）
        if (
          remoteSegments.length >= 2 &&
          openlistPathEndsWithSegments(openlistMountRoot, remoteSegments.slice(0, -1))
        ) {
          exactCandidates.push(
            joinOpenListPath(openlistMountRoot, remoteSegments[remoteSegments.length - 1]!),
          );
        }
      }
    }

    for (const exactPath of exactCandidates) {
      const normExact = normalizeStrmOpenListPath(exactPath);
      if (claimedOpenlistPaths.has(normExact.toLowerCase())) continue;
      const snap = await listDirCached(normExact, 1);
      if (snap) {
        matchedSnapshot = snap;
        matchStrategy = "exact_path";
        const itemNamesLower = new Set(snap.items.map((it) => it.name.toLowerCase()));
        matchedSampleFolders = sampleFolders.filter((f) => itemNamesLower.has(f.toLowerCase()));
        note = "已按巡影目录结构精确命中 OpenList 路径。";
        break;
      }
    }

    // 第 2 层：样本片目指纹匹配（兼容子目录挂载或自定义路径名，BFS 最多 2 层、最多 15 目录）
    if (!matchedSnapshot && sampleFolders.length > 0) {
      const snapshots = await ensureShallowBfs();
      let bestSnap: OpenListDirSnapshot | null = null;
      let bestHits: string[] = [];
      for (const snap of snapshots) {
        if (claimedOpenlistPaths.has(snap.path.toLowerCase())) continue;
        const itemNamesLower = new Set(snap.items.map((it) => it.name.toLowerCase()));
        const hits = sampleFolders.filter((folder) => itemNamesLower.has(folder.toLowerCase()));
        if (hits.length > bestHits.length) {
          bestHits = hits;
          bestSnap = snap;
        }
      }
      if (bestSnap && bestHits.length >= 1) {
        matchedSnapshot = bestSnap;
        matchStrategy = "fingerprint";
        matchedSampleFolders = bestHits;
        note = `已通过 ${bestHits.length} 个真实片目文件夹指纹精准锁定目录。`;
      }
    }

    // 第 3 层：末段目录名辅助匹配（Movies/TV/Anime 等常见命名）
    if (!matchedSnapshot) {
      const snapshots = await ensureShallowBfs();
      const aliases = folderNameAliasesForCandidate(source);
      const matchedByName = snapshots.find((snap) => {
        if (claimedOpenlistPaths.has(snap.path.toLowerCase())) return false;
        const segs = splitCleanPathSegments(snap.path);
        const leaf = segs[segs.length - 1]?.toLowerCase() ?? "";
        return leaf.length > 0 && aliases.has(leaf);
      });
      if (matchedByName) {
        matchedSnapshot = matchedByName;
        matchStrategy = "folder_name";
        note =
          openlistMountRoot === "/"
            ? "当前选择了 OpenList 根目录 / 且仅按名称匹配，建议改为选中具体网盘挂载文件夹（如 /光鸭）并核对预览链接。"
            : "按目录名称（Movies/TV/Anime）匹配到候选目录，建议核对下方预览链接。";
      }
    }

    const matchedOpenlistPath = matchedSnapshot?.path ?? null;
    if (matchedOpenlistPath) {
      claimedOpenlistPaths.add(matchedOpenlistPath.toLowerCase());
    } else {
      note = `在「${openlistMountRoot}」及其浅层子目录中未找到对应目录，可手动新增映射或确认挂载位置。`;
    }

    // 真实样片 `.strm` 播放链接预览与 OpenList 可达核验
    let verifiedReachable = false;
    let sampleRelativePath: string | null = null;
    let sampleStrmUrl: string | null = null;

    if (matchedSnapshot && matchedOpenlistPath) {
      let verifiedOpenlistFilePath: string | null = null;
      let verifiedSign: string | null | undefined;

      // 优先使用巡影账本里的真实已整理样片做精准文件存在性核验
      for (const sample of samples) {
        try {
          const candidateFilePath = joinOpenListPath(
            matchedOpenlistPath,
            sample.organizedRelativePath,
          );
          const { dirPath, fileName } = splitOpenListPath(candidateFilePath);
          const parentSnap = await listDirCached(dirPath, matchedSnapshot.depth + 1);
          const hit = parentSnap?.items.find((it) => !it.isDir && it.name === fileName);
          if (hit) {
            verifiedReachable = true;
            sampleRelativePath = sample.organizedRelativePath;
            verifiedOpenlistFilePath = candidateFilePath;
            verifiedSign = hit.sign;
            break;
          }
        } catch {
          continue;
        }
      }

      // 若暂无账本样片（例如刚挂载尚未跑库整理），从目录自身或 1 层子目录挑第 1 个真实视频文件做预览
      if (!verifiedOpenlistFilePath) {
        const directVideo = matchedSnapshot.items.find((it) => !it.isDir && isVideoFileName(it.name));
        if (directVideo) {
          verifiedReachable = true;
          sampleRelativePath = directVideo.name;
          verifiedOpenlistFilePath = joinOpenListPath(matchedOpenlistPath, directVideo.name);
          verifiedSign = directVideo.sign;
        } else {
          const firstSubDirs = matchedSnapshot.items
            .filter((it) => it.isDir && !isIgnoredStrmEntryName(it.name))
            .slice(0, 3);
          for (const subDir of firstSubDirs) {
            const subSnap = await listDirCached(
              joinOpenListPath(matchedOpenlistPath, subDir.name),
              matchedSnapshot.depth + 1,
            );
            const subVideo = subSnap?.items.find((it) => !it.isDir && isVideoFileName(it.name));
            if (subVideo) {
              verifiedReachable = true;
              sampleRelativePath = `${subDir.name}/${subVideo.name}`;
              verifiedOpenlistFilePath = joinOpenListPath(
                matchedOpenlistPath,
                subDir.name,
                subVideo.name,
              );
              verifiedSign = subVideo.sign;
              break;
            }
          }
          // 即使目录内暂无视频文件，只要目录本身可读也标记目录可达
          if (!verifiedOpenlistFilePath) {
            verifiedReachable = true;
          }
        }
      }

      if (verifiedOpenlistFilePath && (settings.openlistBaseUrl.trim() || settings.playUrlPrefix.trim())) {
        try {
          sampleStrmUrl = buildOpenListStrmUrl({
            baseUrl: settings.openlistBaseUrl,
            playUrlPrefix: settings.playUrlPrefix,
            openlistPath: verifiedOpenlistFilePath,
            encodingMode: settings.urlEncodingMode,
            ...(verifiedSign ? { sign: verifiedSign } : {}),
          });
        } catch {
          sampleStrmUrl = null;
        }
      }
    }

    const existing = findExistingMapping(source.directoryId, matchedOpenlistPath);
    const occupiedSubpaths = workingMappings
      .filter((m) => !existing || m.id !== existing.id)
      .map((m) => m.localSubpath);
    const localSubpath = existing
      ? existing.localSubpath
      : pickNonCollidingLocalSubpath(strmRoot, source.preferredSubpath, storageLabel, occupiedSubpaths);
    const embyPathPrefix = embyBasePrefix
      ? joinOpenListPath(embyBasePrefix, localSubpath)
      : existing?.embyPathPrefix ?? "";

    let appliedAction: StrmAutoAlignCandidateView["appliedAction"] = "none";

    if (apply && matchedOpenlistPath) {
      if (existing) {
        const updated = await updateStrmMapping(
          accountId,
          existing.id,
          {
            connectedStorageId: storage.id,
            storageLabel,
            remoteRootId: source.directoryId,
            remoteRootPath: source.remoteRootPath,
            openlistPath: matchedOpenlistPath,
            localSubpath,
            ...(embyBasePrefix ? { embyPathPrefix } : {}),
            mediaKind: source.mediaKind,
            ...(copySubtitlesInput !== undefined ? { copySubtitles: copySubtitlesInput } : {}),
            ...(uploadScrapedToCloudInput !== undefined
              ? { uploadScrapedToCloud: uploadScrapedToCloudInput }
              : {}),
          },
          {
            store,
            strmRoot,
            ...(deps?.listStorages ? { listStorages: deps.listStorages } : {}),
          },
        );
        const idx = workingMappings.findIndex((m) => m.id === existing.id);
        if (idx >= 0) {
          workingMappings[idx] = {
            ...existing,
            connectedStorageId: updated.connectedStorageId,
            storageLabel: updated.storageLabel,
            remoteRootId: updated.remoteRootId || null,
            remoteRootPath: updated.remoteRootPath,
            openlistPath: updated.openlistPath,
            localSubpath: updated.localSubpath,
            embyPathPrefix: updated.embyPathPrefix,
            mediaKind: updated.mediaKind,
            copySubtitles: updated.copySubtitles,
            uploadScrapedToCloud: updated.uploadScrapedToCloud,
            enabled: updated.enabled,
            updatedAt: updated.updatedAt,
          };
        }
        updatedCount += 1;
        appliedAction = "updated";
      } else {
        const created = await createStrmMapping(
          accountId,
          {
            connectedStorageId: storage.id,
            storageLabel,
            remoteRootId: source.directoryId,
            remoteRootPath: source.remoteRootPath,
            openlistPath: matchedOpenlistPath,
            localSubpath,
            embyPathPrefix,
            mediaKind: source.mediaKind,
            copySubtitles,
            uploadScrapedToCloud,
            enabled: true,
          },
          {
            store,
            strmRoot,
            ...(deps?.listStorages ? { listStorages: deps.listStorages } : {}),
          },
        );
        workingMappings.push({
          id: created.id,
          accountId,
          connectedStorageId: created.connectedStorageId,
          storageLabel: created.storageLabel,
          remoteRootId: created.remoteRootId || null,
          remoteRootPath: created.remoteRootPath,
          openlistPath: created.openlistPath,
          localSubpath: created.localSubpath,
          embyPathPrefix: created.embyPathPrefix,
          mediaKind: created.mediaKind,
          copySubtitles: created.copySubtitles,
          uploadScrapedToCloud: created.uploadScrapedToCloud,
          enabled: created.enabled,
          createdAt: created.createdAt,
          updatedAt: created.updatedAt,
        });
        createdCount += 1;
        appliedAction = "created";
      }
    } else if (apply && !matchedOpenlistPath) {
      appliedAction = "skipped";
    }

    candidates.push({
      remoteRootId: source.directoryId,
      remoteRootPath: source.remoteRootPath,
      mediaKind: source.mediaKind,
      openlistPath: matchedOpenlistPath,
      localSubpath,
      embyPathPrefix,
      matchStrategy,
      verifiedReachable,
      matchedSampleFolders,
      sampleRelativePath,
      sampleStrmUrl,
      existingMappingId: existing?.id ?? null,
      appliedAction,
      note,
    });
  }

  return {
    ok: true,
    connectedStorageId: storage.id,
    storageLabel,
    openlistMountRoot,
    applied: apply,
    createdCount,
    updatedCount,
    candidates,
  };
}

/**
 * 运行期 `.strm` 拼接防 404 二次兜底：
 * 先按 `joinOpenListPath(mapping.openlistPath, organizedRelativePath)` 查找目标文件；
 * 若未命中且 `mapping.remoteRootPath` 非空且 `mapping.openlistPath` 末尾尚未包含该中间路径，
 * 自动尝试补拼 `joinOpenListPath(mapping.openlistPath, mapping.remoteRootPath, organizedRelativePath)` 并核验文件真实存在。
 */
async function resolveVerifiedOpenListPathForTarget(params: {
  mapping: StrmDirectoryMapping;
  organizedRelativePath: string;
  organizedName: string;
  openlistPort: StrmOpenListPort;
  dirCache: Map<string, Awaited<ReturnType<StrmOpenListPort["listDirectory"]>>>;
}): Promise<{
  openlistPath: string;
  effectiveMappingOpenlistPath: string;
  siblingItems: Awaited<ReturnType<StrmOpenListPort["listDirectory"]>>;
  matchedItem: StrmOpenListItem | undefined;
  usedFallbackRemoteRoot: boolean;
}> {
  const { mapping, organizedRelativePath, organizedName, openlistPort, dirCache } = params;
  const loadDir = async (dirPath: string) => {
    const cached = dirCache.get(dirPath);
    if (cached) return cached;
    try {
      const listed = await openlistPort.listDirectory(dirPath, {
        page: 1,
        perPage: 200,
        refresh: true,
      });
      dirCache.set(dirPath, listed);
      return listed;
    } catch {
      // 网络瞬态错误不写入 dirCache，避免污染同目录后续集数的查询
      return { items: [] };
    }
  };

  const primaryPath = joinOpenListPath(mapping.openlistPath, organizedRelativePath);
  const { dirPath: primaryDir } = splitOpenListPath(primaryPath);
  const primarySiblings = await loadDir(primaryDir);
  const primaryMatch = primarySiblings.items.find((it) => it.name === organizedName);
  if (primaryMatch) {
    return {
      openlistPath: primaryPath,
      effectiveMappingOpenlistPath: mapping.openlistPath,
      siblingItems: primarySiblings,
      matchedItem: primaryMatch,
      usedFallbackRemoteRoot: false,
    };
  }

  const remoteRootSegments = splitCleanPathSegments(mapping.remoteRootPath);
  if (
    remoteRootSegments.length > 0 &&
    !openlistPathEndsWithSegments(mapping.openlistPath, remoteRootSegments)
  ) {
    const effectiveFallbackBase = joinOpenListPath(mapping.openlistPath, mapping.remoteRootPath);
    const fallbackPath = joinOpenListPath(effectiveFallbackBase, organizedRelativePath);
    const { dirPath: fallbackDir } = splitOpenListPath(fallbackPath);
    const fallbackSiblings = await loadDir(fallbackDir);
    const fallbackMatch = fallbackSiblings.items.find((it) => it.name === organizedName);
    if (fallbackMatch) {
      return {
        openlistPath: fallbackPath,
        effectiveMappingOpenlistPath: effectiveFallbackBase,
        siblingItems: fallbackSiblings,
        matchedItem: fallbackMatch,
        usedFallbackRemoteRoot: true,
      };
    }
  }

  return {
    openlistPath: primaryPath,
    effectiveMappingOpenlistPath: mapping.openlistPath,
    siblingItems: primarySiblings,
    matchedItem: undefined,
    usedFallbackRemoteRoot: false,
  };
}

// ==================== 媒体索引加载与 TMM 多源刮削适配 ====================

interface IndexedMediaMeta {
  remoteFileId: string;
  tmdbId: number;
  mediaType: StrmMediaType;
  title: string;
  year: number | null;
  seasonNumber: number | null;
  episodeCodes: string[];
  organizedName: string;
  organizedRelativePath?: string;
  source: "organization_index" | "acquisition_naming";
}

export interface StorageMediaIndexCache {
  byFileId: Map<string, IndexedMediaMeta>;
  byRelPathLower: Map<string, IndexedMediaMeta>;
  byLastTwoSegmentsLower: Map<string, IndexedMediaMeta>;
  byVerifiedAcqNameLower: Map<string, IndexedMediaMeta>;
  driftedFileIds: Set<string>;
  driftedRelPathsLower: Set<string>;
  pendingOrgFileIds: Set<string>;
}

export type StrmScrapeRenameGateReason =
  | "ok"
  | "pending_organization"
  | "drifted"
  | "name_mismatch"
  | "unrenamed";

export interface StrmScrapeRenameGateResult {
  allowed: boolean;
  reason: StrmScrapeRenameGateReason;
  message: string;
  matchedMeta?: IndexedMediaMeta;
}

function parseEpisodeNumbersFromCodes(codes: readonly string[] | undefined): number[] {
  if (!codes || codes.length === 0) return [];
  const nums = new Set<number>();
  for (const code of codes) {
    const seMatch = /S\d+E(\d+)/i.exec(code);
    if (seMatch?.[1]) {
      const n = Number.parseInt(seMatch[1], 10);
      if (Number.isInteger(n) && n >= 0) nums.add(n);
      continue;
    }
    const eMatch = /^E?(\d+)$/i.exec(code.trim());
    if (eMatch?.[1]) {
      const n = Number.parseInt(eMatch[1], 10);
      if (Number.isInteger(n) && n >= 0) nums.add(n);
    }
  }
  return [...nums].sort((a, b) => a - b);
}

function parseFallbackMediaHints(
  openlistPath: string,
  fileName: string,
  mediaKind: StrmMediaKind,
): {
  tmdbId: number | null;
  mediaType: StrmMediaType | null;
  seasonNumber: number | null;
  episodeCodes: string[];
} {
  const tmdbMatch = /(?:\{tmdb-(\d+)\}|\[tmdbid[=:-](\d+)\]|tmdb[_-](\d+))/i.exec(openlistPath);
  const tmdbId = tmdbMatch?.[1] ?? tmdbMatch?.[2] ?? tmdbMatch?.[3]
    ? Number.parseInt((tmdbMatch?.[1] ?? tmdbMatch?.[2] ?? tmdbMatch?.[3])!, 10)
    : null;

  const epRange = /S(\d{1,2})E(\d{1,3})(?:[-~]E?(\d{1,3}))?/i.exec(fileName);
  let seasonNumber: number | null = null;
  const episodeCodes: string[] = [];
  if (epRange?.[1] && epRange[2]) {
    seasonNumber = Number.parseInt(epRange[1], 10);
    const startEp = Number.parseInt(epRange[2], 10);
    const endEp = epRange[3] ? Number.parseInt(epRange[3], 10) : startEp;
    if (Number.isInteger(startEp) && Number.isInteger(endEp) && endEp >= startEp && endEp - startEp <= 12) {
      for (let ep = startEp; ep <= endEp; ep += 1) {
        episodeCodes.push(`E${String(ep).padStart(2, "0")}`);
      }
    } else if (Number.isInteger(startEp)) {
      episodeCodes.push(`E${String(startEp).padStart(2, "0")}`);
    }
  }

  let mediaType: StrmMediaType | null = null;
  if (mediaKind === "movie") mediaType = "movie";
  else if (mediaKind === "tv" || seasonNumber !== null || episodeCodes.length > 0) mediaType = "tv";

  return {
    tmdbId: tmdbId && Number.isInteger(tmdbId) && tmdbId > 0 ? tmdbId : null,
    mediaType,
    seasonNumber,
    episodeCodes,
  };
}

async function loadStorageMediaIndex(
  pool: Pool,
  accountId: string,
  connectedStorageId: string,
): Promise<StorageMediaIndexCache> {
  const byFileId = new Map<string, IndexedMediaMeta>();
  const byRelPathLower = new Map<string, IndexedMediaMeta>();
  const byLastTwoSegmentsLower = new Map<string, IndexedMediaMeta>();
  const byVerifiedAcqNameLower = new Map<string, IndexedMediaMeta>();
  const driftedFileIds = new Set<string>();
  const driftedRelPathsLower = new Set<string>();
  const pendingOrgFileIds = new Set<string>();

  const [orgResult, acqResult, pendingOrgResult] = await Promise.all([
    pool
      .query<{
        file_id: string;
        organized_name: string;
        organized_relative_path: string;
        identity: unknown;
        drift_status?: string | null;
      }>(
        `SELECT file_id, organized_name, organized_relative_path, identity, drift_status
           FROM library_organized_index
          WHERE account_id = $1 AND connected_storage_id = $2`,
        [accountId, connectedStorageId],
      )
      .catch(() => ({
        rows: [] as Array<{
          file_id: string;
          organized_name: string;
          organized_relative_path: string;
          identity: unknown;
          drift_status?: string | null;
        }>,
      })),
    pool
      .query<{
        file_id: string;
        media_type: MediaType;
        tmdb_id: number;
        target_name: string;
        episode_codes: unknown;
      }>(
        `SELECT file_id, media_type, tmdb_id, target_name, episode_codes
           FROM library_acquisition_naming_files
          WHERE account_id = $1
            AND connected_storage_id = $2
            AND kind = 'video'
            AND status = 'verified'`,
        [accountId, connectedStorageId],
      )
      .catch(() => ({
        rows: [] as Array<{
          file_id: string;
          media_type: MediaType;
          tmdb_id: number;
          target_name: string;
          episode_codes: unknown;
        }>,
      })),
    pool
      .query<{ file_id: string }>(
        `SELECT DISTINCT file_id
           FROM library_organization_operations
          WHERE account_id = $1
            AND connected_storage_id = $2
            AND status IN ('planned', 'running', 'failed')`,
        [accountId, connectedStorageId],
      )
      .catch(() => ({ rows: [] as Array<{ file_id: string }> })),
  ]);

  for (const row of pendingOrgResult.rows) {
    if (row.file_id) {
      pendingOrgFileIds.add(row.file_id);
    }
  }

  for (const row of orgResult.rows) {
    const relKey = row.organized_relative_path.replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
    if (row.drift_status === "drifted") {
      if (row.file_id) driftedFileIds.add(row.file_id);
      if (relKey) driftedRelPathsLower.add(relKey);
      continue;
    }

    const idObj =
      row.identity && typeof row.identity === "object" && !Array.isArray(row.identity)
        ? (row.identity as Record<string, unknown>)
        : null;
    const tmdbId = typeof idObj?.tmdbId === "number" ? idObj.tmdbId : null;
    if (!tmdbId || tmdbId <= 0) continue;
    const rawType = typeof idObj?.mediaType === "string" ? idObj.mediaType : "movie";
    const mediaType: StrmMediaType = rawType === "movie" ? "movie" : "tv";
    const title = typeof idObj?.title === "string" ? idObj.title : "";
    const year = typeof idObj?.year === "number" && Number.isFinite(idObj.year) ? idObj.year : null;
    const seasonNumber =
      typeof idObj?.season === "number" && Number.isFinite(idObj.season) ? idObj.season : null;
    const episodeCodes: string[] = [];
    if (typeof idObj?.episodeCode === "string" && idObj.episodeCode.trim()) {
      episodeCodes.push(idObj.episodeCode.trim());
    } else if (typeof idObj?.episode === "number" && Number.isFinite(idObj.episode)) {
      episodeCodes.push(`E${String(Math.trunc(idObj.episode)).padStart(2, "0")}`);
    }

    const meta: IndexedMediaMeta = {
      remoteFileId: row.file_id,
      tmdbId,
      mediaType,
      title,
      year,
      seasonNumber,
      episodeCodes,
      organizedName: row.organized_name.trim(),
      organizedRelativePath: row.organized_relative_path,
      source: "organization_index",
    };
    if (row.file_id) {
      byFileId.set(row.file_id, meta);
    }
    if (relKey) {
      byRelPathLower.set(relKey, meta);
      const parts = relKey.split("/").filter(Boolean);
      if (parts.length >= 2) {
        const lastTwo = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
        if (!byLastTwoSegmentsLower.has(lastTwo)) {
          byLastTwoSegmentsLower.set(lastTwo, meta);
        }
      }
    }
  }

  for (const row of acqResult.rows) {
    const cleanTargetName = row.target_name.trim();
    const nameKey = cleanTargetName.toLowerCase();
    const rawCodes = Array.isArray(row.episode_codes)
      ? row.episode_codes.filter((c): c is string => typeof c === "string")
      : [];
    let seasonNumber: number | null = null;
    for (const code of rawCodes) {
      const m = /^S(\d+)E\d+/i.exec(code);
      if (m?.[1]) {
        seasonNumber = Number.parseInt(m[1], 10);
        break;
      }
    }
    const meta: IndexedMediaMeta = {
      remoteFileId: row.file_id,
      tmdbId: Number(row.tmdb_id),
      mediaType: row.media_type === "movie" ? "movie" : "tv",
      title: "",
      year: null,
      seasonNumber,
      episodeCodes: rawCodes,
      organizedName: cleanTargetName,
      source: "acquisition_naming",
    };
    if (row.file_id && !byFileId.has(row.file_id) && !driftedFileIds.has(row.file_id)) {
      byFileId.set(row.file_id, meta);
    }
    if (nameKey && !byVerifiedAcqNameLower.has(nameKey)) {
      byVerifiedAcqNameLower.set(nameKey, meta);
    }
  }

  return {
    byFileId,
    byRelPathLower,
    byLastTwoSegmentsLower,
    byVerifiedAcqNameLower,
    driftedFileIds,
    driftedRelPathsLower,
    pendingOrgFileIds,
  };
}

function extractRelativeLowerFromMapping(
  mapping: Pick<StrmEngineMapping, "openlistPath">,
  openlistPath: string,
): string {
  const normRoot = normalizeStrmOpenListPath(mapping.openlistPath);
  const normFile = normalizeStrmOpenListPath(openlistPath);
  let rel = normFile.slice(1);
  if (normRoot !== "/" && normFile.startsWith(`${normRoot}/`)) {
    rel = normFile.slice(normRoot.length + 1);
  }
  return rel.replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
}

function lookupPathInSetBySuffix(
  relLower: string,
  targetSet: ReadonlySet<string>,
): boolean {
  if (!relLower) return false;
  if (targetSet.has(relLower)) return true;
  let slashIdx = relLower.indexOf("/");
  while (slashIdx >= 0 && slashIdx + 1 < relLower.length) {
    if (targetSet.has(relLower.slice(slashIdx + 1))) return true;
    slashIdx = relLower.indexOf("/", slashIdx + 1);
  }
  return false;
}

function lookupPathInMapBySuffix<T>(
  relLower: string,
  targetMap: ReadonlyMap<string, T>,
): T | null {
  if (!relLower) return null;
  const exact = targetMap.get(relLower);
  if (exact !== undefined) return exact;
  let slashIdx = relLower.indexOf("/");
  while (slashIdx >= 0 && slashIdx + 1 < relLower.length) {
    const hit = targetMap.get(relLower.slice(slashIdx + 1));
    if (hit !== undefined) return hit;
    slashIdx = relLower.indexOf("/", slashIdx + 1);
  }
  return null;
}

/**
 * 「先重命名、后刮削」硬顺序门禁：
 * 仅允许经过「库管理」规范整理（且未漂移、不在整理队列中）或经搜片入库命名核实的文件进入刮削。
 */
export function evaluateStrmScrapeRenameGate(input: {
  entry: Pick<StrmEngineEntry, "remoteFileId" | "openlistPath" | "remotePath" | "localStrmPath">;
  mapping: Pick<StrmEngineMapping, "openlistPath">;
  index: StorageMediaIndexCache;
}): StrmScrapeRenameGateResult {
  const { entry, mapping, index } = input;
  const sourcePath = (entry.openlistPath || entry.remotePath || entry.localStrmPath || "").trim();
  const currentFileName = path.posix.basename(sourcePath.replaceAll("\\", "/")).trim();
  const currentFileNameLower = currentFileName.toLowerCase();
  const relLower = entry.openlistPath
    ? extractRelativeLowerFromMapping(mapping, entry.openlistPath)
    : "";

  if (entry.remoteFileId && index.pendingOrgFileIds.has(entry.remoteFileId)) {
    return {
      allowed: false,
      reason: "pending_organization",
      message: "文件仍在库管理整理重命名队列中，请等待重命名完成后再刮削",
    };
  }

  if (
    (entry.remoteFileId && index.driftedFileIds.has(entry.remoteFileId)) ||
    lookupPathInSetBySuffix(relLower, index.driftedRelPathsLower)
  ) {
    return {
      allowed: false,
      reason: "drifted",
      message: "文件命名已不符合当前规范（待重新整理），请先在「库管理」重新整理重命名后再刮削",
    };
  }

  if (entry.remoteFileId) {
    const byId = index.byFileId.get(entry.remoteFileId);
    if (byId) {
      if (currentFileNameLower && byId.organizedName.trim().toLowerCase() === currentFileNameLower) {
        return {
          allowed: true,
          reason: "ok",
          message: byId.source === "acquisition_naming" ? "已通过搜片入库命名核实" : "已完成规范重命名",
          matchedMeta: byId,
        };
      }
      return {
        allowed: false,
        reason: "name_mismatch",
        message: "当前网盘文件名与库管理重命名记录不一致，请先校对目录或完成重命名后再刮削",
      };
    }
  }

  const byRel = lookupPathInMapBySuffix(relLower, index.byRelPathLower);
  if (byRel) {
    return {
      allowed: true,
      reason: "ok",
      message: "已完成规范重命名",
      matchedMeta: byRel,
    };
  }

  const byAcqName = currentFileNameLower
    ? index.byVerifiedAcqNameLower.get(currentFileNameLower)
    : undefined;
  if (byAcqName) {
    return {
      allowed: true,
      reason: "ok",
      message: "已通过搜片入库命名核实",
      matchedMeta: byAcqName,
    };
  }

  return {
    allowed: false,
    reason: "unrenamed",
    message:
      "尚未经过「库管理」规范重命名归档，已拦截刮削以防生成错名 NFO/图片；请先在「库管理」完成扫描与整理重命名",
  };
}

function lookupMediaIndexMatch(
  index: StorageMediaIndexCache | undefined,
  mapping: StrmEngineMapping,
  openlistPath: string,
  fileName: string,
): IndexedMediaMeta | null {
  if (!index) return null;
  const relLower = extractRelativeLowerFromMapping(mapping, openlistPath);
  const byRel = lookupPathInMapBySuffix(relLower, index.byRelPathLower);
  if (byRel) return byRel;

  const parts = relLower.split("/").filter(Boolean);
  if (parts.length >= 2) {
    const lastTwo = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
    const byTail = index.byLastTwoSegmentsLower.get(lastTwo);
    if (byTail) return byTail;
  }

  return index.byVerifiedAcqNameLower.get(fileName.trim().toLowerCase()) ?? null;
}

function getOrCreateUploadQueue(
  accountId: string,
  strmRoot: string,
  openlist: OpenListClient,
  storePort: ReturnType<typeof createPostgresStrmStorePortAdapter>,
  logger: StrmLoggerPort,
): CloudUploadSyncQueue {
  const state = getRuntimeState();
  const existing = state.uploadQueues.get(accountId);
  if (existing) return existing;
  const queue = new CloudUploadSyncQueue({
    strmRoot,
    openlist: createStrmOpenListPortAdapter(openlist),
    store: storePort,
    logger,
  });
  state.uploadQueues.set(accountId, queue);
  return queue;
}

async function readExistingNfoIfPresent(nfoPath: string): Promise<string | null> {
  try {
    return await readFile(nfoPath, "utf8");
  } catch {
    return null;
  }
}

function resolveTvShowAndSeasonDirs(
  strmRoot: string,
  mappingLocalSubpath: string,
  localStrmAbsPath: string,
): { showDir: string; seasonDir: string; hasSeasonSubdir: boolean } {
  const mappingRootAbs = resolveSafeStrmPath(strmRoot, mappingLocalSubpath);
  const parentDir = path.dirname(localStrmAbsPath);
  const parentName = path.basename(parentDir);
  if (SEASON_DIR_RE.test(parentName)) {
    const candidateShowDir = path.dirname(parentDir);
    if (
      isStrictlyInsideBoundary(path.resolve(strmRoot), candidateShowDir) &&
      isStrictlyInsideBoundary(mappingRootAbs, candidateShowDir)
    ) {
      return { showDir: candidateShowDir, seasonDir: parentDir, hasSeasonSubdir: true };
    }
  }
  return { showDir: parentDir, seasonDir: parentDir, hasSeasonSubdir: false };
}

interface AccountScraperContext {
  accountId: string;
  strmRoot: string;
  settings: StrmSettingsRecord;
  masterSecret: string;
  store: StrmStore;
  uploadQueue?: CloudUploadSyncQueue;
  logger: StrmLoggerPort;
  forceOverwriteOverride?: boolean;
  trustVerifiedRename?: boolean;
  checkRenameGate?: (input: {
    entry: StrmEngineEntry;
    mapping: StrmEngineMapping;
  }) => Promise<StrmScrapeRenameGateResult>;
  onBlockedByRenameGate?: (info: {
    entry: StrmEngineEntry;
    result: StrmScrapeRenameGateResult;
  }) => void;
  settingsRepository?: { getSetting(key: string): Promise<string | null> };
}

async function createAccountStrmScraperPort(
  ctx: AccountScraperContext,
): Promise<StrmScraperPort> {
  const tmdbAccesses = await getTmdbAccesses(
    ctx.settingsRepository ?? getAccountScopedSettings(ctx.accountId),
  );
  const enricher = createTmdbDetailEnricher({ accesses: tmdbAccesses });
  const omdbApiKey = safeDecryptSecret(ctx.settings.scraper.omdbApiKeyEncrypted, ctx.masterSecret);
  const fanartApiKey = safeDecryptSecret(ctx.settings.scraper.fanartApiKeyEncrypted, ctx.masterSecret);

  const scraperConfig: ScraperEngineConfig = {
    enableTmdb: ctx.settings.scraper.enableTmdb,
    enableDouban: ctx.settings.scraper.enableDouban,
    enableImdb: ctx.settings.scraper.enableImdb,
    enableBangumi: ctx.settings.scraper.enableBangumi,
    enableOmdb: ctx.settings.scraper.enableOmdb && Boolean(omdbApiKey),
    omdbApiKey,
    enableFanart: ctx.settings.scraper.enableFanart && Boolean(fanartApiKey),
    fanartApiKey,
    ratingPriority: ctx.settings.scraper.ratingPriority,
    writeLockdata: ctx.settings.scraper.writeLockdata,
    respectExistingLockdata: ctx.settings.scraper.respectExistingLockdata,
    forceOverwrite: ctx.forceOverwriteOverride ?? ctx.settings.scraper.forceOverwrite,
    artwork: { ...ctx.settings.scraper.artwork },
  };

  // 同批任务内存缓存，避免一部多集剧反复调用外部元数据 API 与重复校验整剧封面
  const metadataCache = new Map<string, AggregatedMediaMetadata>();
  const fetchedSeasonsByKey = new Map<string, Set<number>>();
  const showDirProcessed = new Set<string>();
  const showSeasonArtProcessed = new Set<string>();

  const loadAggregated = async (
    mediaType: StrmMediaType,
    tmdbId: number,
    seasonNumber: number | null,
  ): Promise<AggregatedMediaMetadata> => {
    const cacheKey = `${mediaType}:${tmdbId}`;
    const cached = metadataCache.get(cacheKey);
    const fetchedSeasons = fetchedSeasonsByKey.get(cacheKey) ?? new Set<number>();

    if (cached) {
      if (
        mediaType === "tv" &&
        seasonNumber !== null &&
        seasonNumber >= 0 &&
        !fetchedSeasons.has(seasonNumber)
      ) {
        try {
          const seasonDetail = await enricher.fetchSeasonDetail(tmdbId, seasonNumber);
          fetchedSeasons.add(seasonNumber);
          fetchedSeasonsByKey.set(cacheKey, fetchedSeasons);
          const mappedSeason = {
            id: seasonDetail.id,
            seasonNumber: seasonDetail.seasonNumber,
            name: seasonDetail.name,
            overview: seasonDetail.overview,
            airDate: seasonDetail.airDate,
            posterPath: seasonDetail.posterPath,
            posterUrl: seasonDetail.posterUrl,
            episodes: seasonDetail.episodes.map<ScrapedEpisodeMetadata>((ep) => ({
              episodeTmdbId: ep.episodeTmdbId,
              seasonNumber: ep.seasonNumber,
              episodeNumber: ep.episodeNumber,
              title: ep.name,
              overview: ep.overview,
              airDate: ep.airDate,
              runtimeMinutes: ep.runtimeMinutes,
              rating: ep.voteAverage,
              votes: ep.voteCount,
              stillPath: ep.stillPath,
              stillUrl: ep.stillUrl,
              directors: ep.directors,
              writers: ep.writers,
              guestStars: ep.guestStars,
            })),
          };
          const existingIdx = cached.seasons.findIndex((s) => s.seasonNumber === seasonNumber);
          if (existingIdx >= 0) {
            cached.seasons[existingIdx] = mappedSeason;
          } else {
            cached.seasons.push(mappedSeason);
          }
          if (seasonDetail.posterUrl && !cached.artwork.seasonPosters[seasonNumber]) {
            cached.artwork.seasonPosters[seasonNumber] = seasonDetail.posterUrl;
          }
        } catch (error) {
          ctx.logger.log({
            stage: "scrape",
            level: "warn",
            message: `补充拉取第 ${seasonNumber} 季详情失败：${redactSensitiveString(error instanceof Error ? error.message : String(error), 180)}`,
          });
        }
      }
      return cached;
    }

    const aggregated = await aggregateMediaMetadata({
      mediaType,
      tmdbId,
      ...(mediaType === "tv" && seasonNumber !== null && seasonNumber >= 0
        ? { seasonNumbers: [seasonNumber] }
        : {}),
      config: scraperConfig,
      deps: {
        fetchTmdbMovieDetail: (id) => enricher.fetchMovieDetail(id),
        fetchTmdbTvDetail: (id) => enricher.fetchTvDetail(id),
        fetchTmdbSeasonDetail: (id, sn) => enricher.fetchSeasonDetail(id, sn),
      },
    });
    metadataCache.set(cacheKey, aggregated);
    if (mediaType === "tv" && seasonNumber !== null && seasonNumber >= 0) {
      fetchedSeasons.add(seasonNumber);
      fetchedSeasonsByKey.set(cacheKey, fetchedSeasons);
    }
    return aggregated;
  };

  return {
    async scrapeEntry({ entry, mapping, localStrmAbsPath }) {
      if (!ctx.settings.scraper.enabled) {
        await ctx.store.updateEntryStatus(ctx.accountId, entry.id, { scrapeStatus: "skipped" });
        return { ok: true, writtenFiles: [] };
      }

      let gateMatchedMeta: IndexedMediaMeta | undefined;
      if (!ctx.trustVerifiedRename && ctx.checkRenameGate) {
        const gate = await ctx.checkRenameGate({ entry, mapping });
        if (!gate.allowed) {
          await ctx.store.updateEntryStatus(ctx.accountId, entry.id, { scrapeStatus: "skipped" });
          ctx.onBlockedByRenameGate?.({ entry, result: gate });
          ctx.logger.log({
            stage: "scrape",
            level: "warn",
            fileName: path.basename(localStrmAbsPath),
            message: `跳过刮削（${gate.message}）：${entry.localStrmPath}`,
          });
          return { ok: true, writtenFiles: [] };
        }
        gateMatchedMeta = gate.matchedMeta;
      }

      const rawMediaType = entry.mediaType ?? gateMatchedMeta?.mediaType ?? null;
      const mediaType: StrmMediaType | null =
        rawMediaType === "movie" ? "movie" : rawMediaType ? "tv" : null;
      const tmdbId = entry.tmdbId ?? gateMatchedMeta?.tmdbId ?? null;
      const effectiveSeasonNumber = entry.seasonNumber ?? gateMatchedMeta?.seasonNumber ?? null;
      const effectiveEpisodeCodes =
        entry.episodeCodes && entry.episodeCodes.length > 0
          ? entry.episodeCodes
          : (gateMatchedMeta?.episodeCodes ?? []);
      if (!mediaType || !tmdbId || tmdbId <= 0) {
        await ctx.store.updateEntryStatus(ctx.accountId, entry.id, { scrapeStatus: "skipped" });
        ctx.logger.log({
          stage: "scrape",
          level: "warn",
          fileName: path.basename(localStrmAbsPath),
          message: `跳过刮削（缺少 TMDB 标识，请先在库管理完成识别）：${entry.localStrmPath}`,
        });
        return { ok: true, writtenFiles: [] };
      }

      const fileName = path.basename(localStrmAbsPath);
      const effectiveForce = Boolean(scraperConfig.forceOverwrite);
      const respectLock = scraperConfig.respectExistingLockdata ?? true;

      try {
        const metadata = await loadAggregated(mediaType, tmdbId, effectiveSeasonNumber);
        const writtenFiles: string[] = [];

        const safeWriteNfo = async (targetNfoPath: string, buildXml: (existing: string | null) => string) => {
          const existingXml = await readExistingNfoIfPresent(targetNfoPath);
          // 即使开启「强制重刮全部」，只要用户勾选「尊重 Emby 手动锁定」，仍严格保护 <lockdata>true</lockdata>
          if (respectLock && hasLockdataEnabled(existingXml)) {
            ctx.logger.log({
              stage: "scrape",
              level: "info",
              fileName: path.basename(targetNfoPath),
              message: `检测到 Emby 手动锁定（lockdata=true），跳过覆盖：${path.basename(targetNfoPath)}`,
            });
            return;
          }
          const nextXml = buildXml(existingXml);
          const res = await writeNfoIfChanged(targetNfoPath, nextXml, {
            strmRoot: ctx.strmRoot,
            respectExistingLockdata: respectLock,
            forceOverwrite: effectiveForce,
          });
          if (res.status === "written") {
            writtenFiles.push(res.filePath);
          }
        };

        if (mediaType === "movie") {
          const movieDir = path.dirname(localStrmAbsPath);
          const stem = fileName.toLowerCase().endsWith(".strm") ? fileName.slice(0, -5) : fileName;
          const nfoPath = path.join(movieDir, `${stem}.nfo`);
          await safeWriteNfo(nfoPath, (existingXml) =>
            buildMovieNfoXml(metadata, {
              existingNfoXml: existingXml,
              writeLockdata: Boolean(scraperConfig.writeLockdata),
              ratingPriority: scraperConfig.ratingPriority ?? DEFAULT_RATING_PRIORITY,
            }),
          );
          const artSummary = await downloadMediaArtwork({
            strmRoot: ctx.strmRoot,
            mediaDir: movieDir,
            metadata,
            options: scraperConfig.artwork ?? ctx.settings.scraper.artwork,
            forceOverwrite: effectiveForce,
          });
          for (const item of artSummary.items) {
            if (item.status === "downloaded") {
              writtenFiles.push(item.filePath);
            }
          }
        } else {
          const { showDir, seasonDir, hasSeasonSubdir } = resolveTvShowAndSeasonDirs(
            ctx.strmRoot,
            mapping.localSubpath,
            localStrmAbsPath,
          );
          const showKey = `${showDir.toLowerCase()}|${tmdbId}`;
          const isFirstShowPass = !showDirProcessed.has(showKey);
          if (isFirstShowPass) {
            showDirProcessed.add(showKey);
            await safeWriteNfo(path.join(showDir, "tvshow.nfo"), () =>
              buildTvShowNfoXml(metadata, {
                writeLockdata: Boolean(scraperConfig.writeLockdata),
                ratingPriority: scraperConfig.ratingPriority ?? DEFAULT_RATING_PRIORITY,
              }),
            );
          }

          const seasonNum = effectiveSeasonNumber;
          const seasonObj =
            seasonNum !== null
              ? metadata.seasons.find((s) => s.seasonNumber === seasonNum) ?? null
              : null;

          const seasonKey = `${showKey}|S${seasonNum ?? "none"}`;
          const isFirstSeasonPass = !showSeasonArtProcessed.has(seasonKey);
          if (isFirstSeasonPass) {
            showSeasonArtProcessed.add(seasonKey);
            if (seasonObj && hasSeasonSubdir) {
              await safeWriteNfo(path.join(seasonDir, "season.nfo"), () =>
                buildSeasonNfoXml(seasonObj, {
                  writeLockdata: Boolean(scraperConfig.writeLockdata),
                }),
              );
            }
          }

          const episodeNums = parseEpisodeNumbersFromCodes(effectiveEpisodeCodes);
          const primaryEpNum = episodeNums[0] ?? null;
          const episodeTargets: EpisodeArtworkTarget[] = [];

          if (seasonNum !== null && primaryEpNum !== null) {
            const matchedEp = seasonObj?.episodes.find((ep) => ep.episodeNumber === primaryEpNum);
            const episodePayload: ScrapedEpisodeMetadata = matchedEp
              ? {
                  ...matchedEp,
                  ...(episodeNums.length > 1 ? { episodeNumbers: episodeNums } : {}),
                }
              : {
                  episodeTmdbId: null,
                  seasonNumber: seasonNum,
                  episodeNumber: primaryEpNum,
                  ...(episodeNums.length > 1 ? { episodeNumbers: episodeNums } : {}),
                  title: `第 ${primaryEpNum} 集`,
                  overview: "",
                  airDate: null,
                  runtimeMinutes: null,
                  rating: null,
                  votes: null,
                  stillPath: null,
                  stillUrl: null,
                  directors: [],
                  writers: [],
                  guestStars: [],
                };

            const stem = fileName.toLowerCase().endsWith(".strm") ? fileName.slice(0, -5) : fileName;
            await safeWriteNfo(path.join(path.dirname(localStrmAbsPath), `${stem}.nfo`), () =>
              buildEpisodeNfoXml(episodePayload, {
                writeLockdata: Boolean(scraperConfig.writeLockdata),
              }),
            );
            episodeTargets.push({
              mediaFilePath: localStrmAbsPath,
              seasonNumber: seasonNum,
              episodeNumber: primaryEpNum,
              stillUrl: episodePayload.stillUrl,
            });
          }

          const fullArtOptions = scraperConfig.artwork ?? ctx.settings.scraper.artwork;
          // 同一部剧在同批刮削内，整剧图只在首集下载一次，季海报在每季首集下载一次，后续单集仅下本集剧照
          const effectiveTvArtOptions = isFirstShowPass
            ? fullArtOptions
            : {
                poster: false,
                fanart: false,
                clearlogo: false,
                thumb: false,
                seasonPoster: isFirstSeasonPass ? Boolean(fullArtOptions.seasonPoster) : false,
                episodeThumb: Boolean(fullArtOptions.episodeThumb),
                banner: false,
                disc: false,
                extraFanartCount: 0,
                downloadActors: false,
              };

          if (isFirstShowPass || isFirstSeasonPass || episodeTargets.length > 0) {
            const artSummary = await downloadMediaArtwork({
              strmRoot: ctx.strmRoot,
              mediaDir: showDir,
              metadata,
              ...(seasonNum !== null ? { seasonNumbers: [seasonNum] } : {}),
              ...(episodeTargets.length > 0 ? { episodeTargets } : {}),
              options: effectiveTvArtOptions,
              forceOverwrite: effectiveForce,
            });
            for (const item of artSummary.items) {
              if (item.status === "downloaded") {
                writtenFiles.push(item.filePath);
              }
            }
          }
        }

        const ratingsMap: Record<string, { value: number; votes?: number; max?: number }> = {};
        for (const r of metadata.ratings) {
          ratingsMap[r.source] = {
            value: r.value,
            max: r.max,
            ...(r.votes !== null ? { votes: r.votes } : {}),
          };
        }
        await ctx.store.upsertScrapeRecord({
          accountId: ctx.accountId,
          mediaType,
          tmdbId,
          metadataJson: {
            title: metadata.title,
            originalTitle: metadata.originalTitle,
            year: metadata.year,
            plotSource: metadata.plotSource,
            sourcesUsed: metadata.sourcesUsed,
          },
          ratingsJson: ratingsMap,
          externalIdsJson: {
            imdbId: metadata.externalIds.imdbId,
            tvdbId: metadata.externalIds.tvdbId,
            doubanId: metadata.externalIds.doubanId,
            bangumiId: metadata.externalIds.bangumiId ? Number(metadata.externalIds.bangumiId) || null : null,
          },
          writtenFiles,
          updatedAt: new Date().toISOString(),
        });

        await ctx.store.updateEntryStatus(ctx.accountId, entry.id, { scrapeStatus: "done" });

        if (mapping.uploadScrapedToCloud && writtenFiles.length > 0 && ctx.uploadQueue) {
          ctx.uploadQueue.enqueueNonBlocking({
            accountId: ctx.accountId,
            entryId: entry.id,
            mapping,
            localFiles: writtenFiles,
          });
        }

        ctx.logger.log({
          stage: "scrape",
          level: "success",
          fileName,
          message: `已完成 TMM 刮削（${metadata.title}${metadata.year ? ` (${metadata.year})` : ""}，写入 ${writtenFiles.length} 个元数据/配图文件）`,
        });

        return { ok: true, writtenFiles };
      } catch (error) {
        const msg = redactSensitiveString(
          error instanceof Error ? error.message : String(error),
          240,
        );
        await ctx.store
          .updateEntryStatus(ctx.accountId, entry.id, { scrapeStatus: "failed" })
          .catch(() => {});
        ctx.logger.log({
          stage: "scrape",
          level: "warn",
          fileName,
          message: `刮削失败（不影响 STRM 播放）：${fileName} — ${msg}`,
        });
        return { ok: false, error: msg };
      }
    },
  };
}

// ==================== 六盘原生云端删除适配器 ====================

async function lookupCloudFileParentAndRoot(
  pool: Pool,
  accountId: string,
  connectedStorageId: string,
  remoteFileId: string,
): Promise<{ parentId: string | null; rootId: string | null }> {
  const orgRes = await pool
    .query<{ parent_directory_id: string; target_root_id: string }>(
      `SELECT parent_directory_id, target_root_id
         FROM library_organized_index
        WHERE account_id = $1 AND connected_storage_id = $2 AND file_id = $3
        LIMIT 1`,
      [accountId, connectedStorageId, remoteFileId],
    )
    .catch(() => ({ rows: [] as Array<{ parent_directory_id: string; target_root_id: string }> }));
  if (orgRes.rows[0]) {
    return {
      parentId: orgRes.rows[0].parent_directory_id,
      rootId: orgRes.rows[0].target_root_id,
    };
  }

  const acqRes = await pool
    .query<{ target_directory_id: string }>(
      `SELECT target_directory_id
         FROM library_acquisition_naming_files
        WHERE account_id = $1 AND connected_storage_id = $2 AND file_id = $3
        ORDER BY updated_at DESC
        LIMIT 1`,
      [accountId, connectedStorageId, remoteFileId],
    )
    .catch(() => ({ rows: [] as Array<{ target_directory_id: string }> }));
  if (acqRes.rows[0]) {
    return { parentId: acqRes.rows[0].target_directory_id, rootId: null };
  }

  const scanRes = await pool
    .query<{ parent_directory_id: string }>(
      `SELECT parent_directory_id
         FROM library_scan_files
        WHERE account_id = $1 AND connected_storage_id = $2 AND file_id = $3
        ORDER BY updated_at DESC
        LIMIT 1`,
      [accountId, connectedStorageId, remoteFileId],
    )
    .catch(() => ({ rows: [] as Array<{ parent_directory_id: string }> }));
  return { parentId: scanRes.rows[0]?.parent_directory_id ?? null, rootId: null };
}

function createNativeCloudDeletePort(
  pool: Pool,
  mappings: readonly StrmDirectoryMapping[],
): StrmCloudDeletePort {
  return {
    async deleteCloudFile(input) {
      if (isRehearsalMode() || isDemoMode()) {
        return { ok: false, error: "演练或演示模式严禁执行真实网盘删除。" };
      }

      const storages = await getWorkflowRepository().listConnectedStorages(input.accountId);
      const storage = storages.find(
        (s) => s.id === input.connectedStorageId && s.accountId === input.accountId,
      );
      if (!storage || !isRegisteredStorageProvider(storage.provider)) {
        return { ok: false, error: "找不到对应的网盘连接，无法调用原生删除。" };
      }
      if (storage.status !== "active") {
        return { ok: false, error: "对应网盘连接已冻结，请恢复连接后再试。" };
      }

      const located = await lookupCloudFileParentAndRoot(
        pool,
        input.accountId,
        input.connectedStorageId,
        input.remoteFileId,
      );
      const mappingRoots = mappings
        .filter((m) => m.connectedStorageId === input.connectedStorageId && m.remoteRootId)
        .map((m) => m.remoteRootId!);
      // 仅将已授权的映射根目录与已整理目标根目录纳入写范围，绝不将任意未核实父目录提升为授权根
      const authorizedRoots = [
        ...new Set([...mappingRoots, ...(located.rootId ? [located.rootId] : [])]),
      ];

      const runDelete = async (): Promise<{ ok: boolean; error?: string }> => {
        const executor = await getLibraryStorageExecutor(
          input.accountId,
          input.connectedStorageId,
          authorizedRoots,
        );
        const res = await executor.deleteFiles({
          directoryId: located.parentId ?? located.rootId ?? mappingRoots[0] ?? "",
          fileIds: [input.remoteFileId],
        });
        if (res.deleted.includes(input.remoteFileId)) {
          return { ok: true };
        }
        return { ok: false, error: "网盘原生删除接口未确认删除目标文件。" };
      };

      try {
        if (getStorageBrand(storage.provider).provider === "guangya") {
          const payload =
            storage.payload && typeof storage.payload === "object"
              ? (storage.payload as Record<string, unknown>)
              : {};
          const token =
            typeof payload.accessToken === "string"
              ? payload.accessToken
              : typeof payload.access_token === "string"
                ? payload.access_token
                : "";
          const uid = storage.providerUid.trim() || parseGuangYaUid(token)?.trim() || storage.id;
          return await getGuangYaWriteCoordinator().run([`guangya:${uid}`], runDelete);
        }
        return await runDelete();
      } catch (error) {
        return {
          ok: false,
          error: redactSensitiveString(
            error instanceof Error ? error.message : String(error),
            240,
          ),
        };
      }
    },
  };
}

// ==================== 内部清理标记协调（防删片误判） ====================

function normalizeInternalCleanupKey(accountId: string, localRelPath: string): string {
  return `${accountId}\0${localRelPath.replaceAll("\\", "/").replace(/^\/+/, "")}`;
}

function beginSharedInternalCleanup(accountId: string, localRelPath: string): void {
  const map = getRuntimeState().internalCleanupRefCounts;
  const key = normalizeInternalCleanupKey(accountId, localRelPath);
  map.set(key, (map.get(key) ?? 0) + 1);
}

function endSharedInternalCleanup(accountId: string, localRelPath: string): void {
  const map = getRuntimeState().internalCleanupRefCounts;
  const key = normalizeInternalCleanupKey(accountId, localRelPath);
  const next = (map.get(key) ?? 0) - 1;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}

function applySharedCleanupMarkersToWatcher(
  accountId: string,
  watcher: LocalDeleteWatcher,
): void {
  const prefix = `${accountId}\0`;
  for (const [key, count] of getRuntimeState().internalCleanupRefCounts) {
    if (count > 0 && key.startsWith(prefix)) {
      watcher.beginInternalCleanup(key.slice(prefix.length));
    }
  }
}

// ==================== 告警通知推送（站内 + Push + IM，带时间窗口去重） ====================

async function emitStrmAlertNotification(input: {
  accountId: string;
  dedupeKey: string;
  kind: string;
  title: string;
  body: string;
}): Promise<void> {
  const dedupeMap = getRuntimeState().alertDedupe;
  const nowMs = Date.now();
  const prevMs = dedupeMap.get(input.dedupeKey);
  if (prevMs !== undefined && nowMs - prevMs < 10 * 60 * 1000) {
    return;
  }
  dedupeMap.set(input.dedupeKey, nowMs);
  if (dedupeMap.size > 500) {
    const oldestKey = dedupeMap.keys().next().value;
    if (oldestKey) dedupeMap.delete(oldestKey);
  }

  try {
    const repository = getWorkflowRepository();
    const bucket = Math.floor(nowMs / (10 * 60 * 1000));
    const notification: NotificationEvent = {
      id: `strm_${createHash("sha256").update(`${input.accountId}:${input.dedupeKey}:${bucket}`).digest("hex").slice(0, 20)}`,
      workflowRunId: `strm_${input.accountId}`,
      kind: input.kind,
      title: input.title,
      body: input.body,
      createdAt: new Date(nowMs).toISOString(),
      trigger: "scheduled",
      accountId: input.accountId,
    };
    if (repository.appendStandaloneNotification) {
      await repository.appendStandaloneNotification({
        accountId: input.accountId,
        notification,
      });
    }
    const settings = getAccountScopedSettings(input.accountId);
    await Promise.allSettled([
      sendPushNotifications({ repository: settings, notification }),
      sendMessagingNotifications({
        accountId: input.accountId,
        title: input.title,
        text: input.body,
      }),
    ]);
  } catch (error) {
    console.error(
      `[strm-notify] 发送 STRM 告警通知失败 (${input.accountId}): ${redactSensitiveString(error instanceof Error ? error.message : String(error), 200)}`,
    );
  }
}

async function triggerTargetedEmbyRefresh(
  accountId: string,
  titleName: string,
  embyPaths: readonly string[],
  logger?: StrmLoggerPort,
): Promise<void> {
  const uniquePaths = [...new Set(embyPaths.map((p) => p.trim()).filter(Boolean))];
  if (uniquePaths.length === 0) return;

  try {
    const summary = await refreshConfiguredMediaServers({
      repository: getAccountScopedSettings(accountId),
      items: [{ titleName, embyPaths: uniquePaths }],
      delayMs: 0,
    });
    if (summary.refreshed.length > 0) {
      logger?.log({
        stage: "sync",
        level: "success",
        message: `已精准通知媒体服务器刷新 ${uniquePaths.length} 个受影响路径（${summary.refreshed.join("、")}）`,
      });
    }
    for (const fail of summary.failures) {
      logger?.log({
        stage: "sync",
        level: "warn",
        message: `媒体服务器刷新失败（${fail.server}）：${fail.error}`,
      });
    }
  } catch (error) {
    logger?.log({
      stage: "sync",
      level: "warn",
      message: `通知媒体服务器刷新异常：${redactSensitiveString(error instanceof Error ? error.message : String(error), 180)}`,
    });
  }
}

// ==================== 任务执行与并发控制 ====================

async function backfillRemoteFileIdsAfterReconcile(
  store: StrmStore,
  accountId: string,
  mapping: StrmEngineMapping,
  indexCache: StorageMediaIndexCache,
  affectedEntries: readonly StrmEngineEntry[],
): Promise<void> {
  for (const entry of affectedEntries) {
    if (entry.remoteFileId) continue;
    const match = lookupMediaIndexMatch(
      indexCache,
      mapping,
      entry.openlistPath,
      path.basename(entry.openlistPath),
    );
    if (!match?.remoteFileId) continue;
    const current = await store.getEntry(accountId, entry.id);
    if (!current || current.remoteFileId) continue;
    await store.upsertEntry({
      ...current,
      remoteFileId: match.remoteFileId,
      updatedAt: new Date().toISOString(),
    });
  }
}

/** 启动或停止账号级 STRM 同步与刮削任务（同账号严格防重入并发控制）。 */
export async function startStrmJob(
  accountId: string,
  input: { action: StrmRunAction; mappingId?: string; forceRefreshIndex?: boolean },
): Promise<{ ok: true; message: string; runningJob: StrmRunningJobView | null }> {
  const state = getRuntimeState();
  const existing = state.activeJobs.get(accountId);

  if (input.action === "stop") {
    if (!existing) {
      return { ok: true, message: "当前没有运行中的 STRM 任务。", runningJob: null };
    }
    existing.controller.abort();
    createStrmLogger(accountId, existing).log({
      stage: "system",
      level: "warn",
      message: "收到停止指令，正在安全中止当前 STRM 任务…",
    });
    return {
      ok: true,
      message: "已发送停止指令，当前步骤收尾后将安全停止。",
      runningJob: toRunningJobView(existing),
    };
  }

  if (isRehearsalMode() || isDemoMode()) {
    throw new StrmRuntimeError(403, "演练或演示模式禁止启动 STRM 写盘与刮削任务。");
  }

  if (existing) {
    throw new StrmRuntimeError(409, "当前已有 STRM 任务运行中，请等待完成或先点击停止。");
  }

  const store = getStrmStore();
  const [settings, allMappings] = await Promise.all([
    store.getSettings(accountId),
    store.listMappings(accountId),
  ]);

  const targetMappings = input.mappingId
    ? allMappings.filter((m) => m.id === input.mappingId)
    : allMappings.filter((m) => m.enabled);

  if (input.mappingId && targetMappings.length === 0) {
    throw new StrmRuntimeError(404, "找不到指定的目录映射。");
  }

  if (input.action === "full_sync_and_scrape" || input.action === "reconcile") {
    if (!settings.openlistBaseUrl.trim()) {
      throw new StrmRuntimeError(400, "请先填写并保存 OpenList 服务地址后再执行同步。");
    }
    if (targetMappings.length === 0) {
      throw new StrmRuntimeError(400, "请先新增并启用至少一条网盘目录映射。");
    }
  }

  const job: ActiveStrmJobState = {
    accountId,
    mode: input.action,
    forceRefreshIndex: Boolean(input.forceRefreshIndex),
    controller: new AbortController(),
    done: 0,
    total: 0,
    currentItem: null,
    startedAt: new Date().toISOString(),
  };
  state.activeJobs.set(accountId, job);

  const actionLabelMap: Record<Exclude<StrmRunAction, "stop">, string> = {
    full_sync_and_scrape: "存量生成与补缺刮削",
    scrape_missing: "补缺刮削",
    force_rescrape: "强制重刮全部",
    reconcile: "云端变动校对",
  };
  const label = actionLabelMap[input.action];

  void executeStrmJobInBackground(job, settings, allMappings, targetMappings, label).finally(() => {
    if (state.activeJobs.get(accountId) === job) {
      state.activeJobs.delete(accountId);
    }
  });

  return {
    ok: true,
    message: `已启动「${label}」任务，实时进度与日志将在下方滚动展示。`,
    runningJob: toRunningJobView(job),
  };
}

async function executeStrmJobInBackground(
  job: ActiveStrmJobState,
  settings: StrmSettingsRecord,
  allMappings: readonly StrmDirectoryMapping[],
  targetMappings: readonly StrmDirectoryMapping[],
  label: string,
): Promise<void> {
  const { accountId, mode, controller } = job;
  const strmRoot = await resolveConfiguredStrmRoot();
  const pool = getLibraryPool();
  const store = getStrmStore(pool);
  const logger = createStrmLogger(accountId, job);
  const scope = { accountId, connectedStorageId: STRM_LOG_CHANNEL_STORAGE_ID };

  updateLibraryLiveActivity(scope, {
    stage: mode === "scrape_missing" || mode === "force_rescrape" ? "scrape" : "sync",
    activeFile: null,
    actionText: `正在准备执行：${label}`,
    done: 0,
    total: 0,
  });
  logger.log({
    stage: "system",
    level: "info",
    message: `开始执行「${label}」（根目录：${strmRoot}）`,
  });

  const embyPathsSet = new Set<string>();

  try {
    const counts = await store.getOverviewCounts(accountId);
    const sentinel = await inspectMountSentinel(strmRoot, counts.entriesActive, true);
    if (!sentinel.healthy) {
      logger.log({
        stage: "system",
        level: "error",
        message: `挂载暗哨校验未通过，已中止任务：${sentinel.message}`,
      });
      return;
    }

    const masterSecret = await store.resolveMasterSecret();
    const storePort = createPostgresStrmStorePortAdapter(store, accountId, {
      queryExecutor: pool,
    });
    const engineMappings = targetMappings.map(toStrmEngineMapping);
    const allMappingMap = new Map(allMappings.map((m) => [m.id, toStrmEngineMapping(m)]));
    const mappingLabelsById = new Map(allMappings.map((m) => [m.id, m.storageLabel]));

    let openlistClient: OpenListClient | null = null;
    if (settings.openlistBaseUrl.trim()) {
      openlistClient = await buildAccountOpenListClient(accountId, store);
    }

    const uploadQueue = openlistClient
      ? getOrCreateUploadQueue(accountId, strmRoot, openlistClient, storePort, logger)
      : undefined;

    const storageIndexCache = new Map<string, StorageMediaIndexCache>();
    const loadIndexForStorage = async (storageId: string): Promise<StorageMediaIndexCache> => {
      const cached = storageIndexCache.get(storageId);
      if (cached) return cached;
      const loaded = await loadStorageMediaIndex(pool, accountId, storageId);
      storageIndexCache.set(storageId, loaded);
      return loaded;
    };
    const blockedByRenameGateIds = new Set<string>();

    const scraperPort =
      mode !== "reconcile"
        ? await createAccountStrmScraperPort({
            accountId,
            strmRoot,
            settings,
            masterSecret,
            store,
            ...(uploadQueue ? { uploadQueue } : {}),
            logger,
            ...(mode === "force_rescrape" ? { forceOverwriteOverride: true } : {}),
            checkRenameGate: async ({ entry, mapping }) => {
              const idx = await loadIndexForStorage(mapping.connectedStorageId);
              return evaluateStrmScrapeRenameGate({ entry, mapping, index: idx });
            },
            onBlockedByRenameGate: ({ entry }) => {
              blockedByRenameGateIds.add(entry.id);
            },
          })
        : undefined;

    if (mode === "full_sync_and_scrape" || mode === "reconcile") {
      if (!openlistClient) {
        throw new Error("未配置 OpenList 服务地址，无法执行同步。");
      }
      const openlistPort = createStrmOpenListPortAdapter(openlistClient);

      const engine = new StrmSyncEngine({
        strmRoot,
        store: storePort,
        openlist: openlistPort,
        ...(mode === "full_sync_and_scrape" && scraperPort ? { scraper: scraperPort } : {}),
        logger,
        onInternalCleanupStart: (relPath) => beginSharedInternalCleanup(accountId, relPath),
        onInternalCleanupEnd: (relPath) => endSharedInternalCleanup(accountId, relPath),
        resolveMediaMetadata: async ({ mapping, openlistPath, fileName }) => {
          const idx = await loadIndexForStorage(mapping.connectedStorageId);
          const matched = lookupMediaIndexMatch(idx, mapping, openlistPath, fileName);
          if (matched) {
            return {
              tmdbId: matched.tmdbId,
              mediaType: matched.mediaType,
              title: matched.title || null,
              year: matched.year,
              seasonNumber: matched.seasonNumber,
              episodeCodes: matched.episodeCodes,
            };
          }
          const fallback = parseFallbackMediaHints(openlistPath, fileName, mapping.mediaKind);
          return fallback.tmdbId || fallback.seasonNumber !== null
            ? {
                tmdbId: fallback.tmdbId,
                mediaType: fallback.mediaType,
                seasonNumber: fallback.seasonNumber,
                episodeCodes: fallback.episodeCodes,
              }
            : null;
        },
      });

      const engineSettings = toStrmEngineSettings(settings);

      for (const mapping of engineMappings) {
        if (controller.signal.aborted) break;
        logger.log({
          stage: "sync",
          level: "info",
          message: `开始扫描映射「${mapping.storageLabel}」(${mapping.openlistPath} → ${mapping.localSubpath})`,
        });
        const res = await engine.reconcileMapping(engineSettings, mapping, {
          refresh: Boolean(job.forceRefreshIndex),
          signal: controller.signal,
          mappingLabelsById,
        });
        const idx = await loadIndexForStorage(mapping.connectedStorageId);
        await backfillRemoteFileIdsAfterReconcile(store, accountId, mapping, idx, res.affectedEntries);
        for (const p of res.affectedEmbyPaths) embyPathsSet.add(p);

        if (res.circuitBreakerTripped) {
          const detail = res.circuitBreakerDetail;
          await emitStrmAlertNotification({
            accountId,
            dedupeKey: `cloud_fuse:${mapping.id}:${formatLocalDateKey(new Date())}`,
            kind: "strm_cloud_fuse_tripped",
            title: "STRM 云端校对触发防误删熔断",
            body: `映射「${mapping.storageLabel}」本次检测到 ${detail?.missingCount ?? 0}/${detail?.totalActive ?? 0} 个云端文件消失，已自动熔断中止本地清理。`,
          });
        }

        logger.log({
          stage: "sync",
          level: res.circuitBreakerTripped || res.listErrors.length > 0 ? "warn" : "success",
          message: `映射「${mapping.storageLabel}」完成：目录实查 ${res.remoteDirsListed} / 命中索引 ${res.indexedDirsReused}，视频 ${res.scannedVideos}（极速跳过 ${res.fastSkippedVideos}，新写 ${res.writtenCount}，未变 ${res.unchangedCount}，字幕 ${res.copiedSubtitlesCount}，冲突挂起 ${res.conflictsSuspended}，清理失效 ${res.deletedCount}）`,
        });
      }
    }

    // 补缺刮削（独立执行或附属于 full_sync_and_scrape）与强制重刮全部
    if (
      !controller.signal.aborted &&
      scraperPort &&
      (mode === "full_sync_and_scrape" || mode === "scrape_missing" || mode === "force_rescrape")
    ) {
      if (!settings.scraper.enabled) {
        logger.log({
          stage: "scrape",
          level: "warn",
          message: "自动刮削开关已关闭，已跳过本次刮削步骤。",
        });
      } else {
        const targetMappingIds = new Set(targetMappings.map((m) => m.id));
        const activeEntries = await storePort.listActiveEntries(accountId);
        const candidates = activeEntries.filter((entry) => {
          if (targetMappingIds.size > 0 && !targetMappingIds.has(entry.mappingId)) {
            return false;
          }
          if (mode === "force_rescrape") return true;
          if (entry.scrapeStatus === "done") return false;
          return true;
        });

        job.done = 0;
        job.total = candidates.length;
        if (candidates.length > 0) {
          logger.log({
            stage: "scrape",
            level: "info",
            message: `开始刮削 ${candidates.length} 个本地 STRM 条目…`,
            progress: { done: 0, total: candidates.length },
          });
        }

        for (let i = 0; i < candidates.length; i += 1) {
          if (controller.signal.aborted) break;
          const entry = candidates[i]!;
          const mapping = allMappingMap.get(entry.mappingId);
          if (!mapping) continue;
          let absPath: string;
          try {
            absPath = resolveSafeStrmPath(strmRoot, entry.localStrmPath);
          } catch {
            continue;
          }
          const scrapeRes = await scraperPort.scrapeEntry({
            entry,
            mapping,
            localStrmAbsPath: absPath,
          });
          if (scrapeRes.ok && (scrapeRes.writtenFiles?.length ?? 0) > 0) {
            const embyPath = mapLocalRelPathToEmbyPath(entry.localStrmPath, mapping);
            if (embyPath) embyPathsSet.add(embyPath);
          }
          logger.log({
            stage: "scrape",
            level: "info",
            fileName: path.basename(entry.localStrmPath),
            message: `刮削进度 ${i + 1}/${candidates.length}`,
            progress: { done: i + 1, total: candidates.length },
          });
        }
      }
    }

    if (!controller.signal.aborted && embyPathsSet.size > 0) {
      await triggerTargetedEmbyRefresh(accountId, `STRM ${label}`, [...embyPathsSet], logger);
    }

    if (blockedByRenameGateIds.size > 0) {
      logger.log({
        stage: "scrape",
        level: "warn",
        message: `已按「先重命名后刮削」顺序拦截 ${blockedByRenameGateIds.size} 个未完成重命名的条目，防止错名刮削；请先前往「库管理」完成扫描与整理重命名，整理完成后将自动接力生成规范 STRM 并刮削。`,
      });
    }

    logger.log({
      stage: "system",
      level: controller.signal.aborted ? "warn" : "success",
      message: controller.signal.aborted
        ? `「${label}」已按用户指令安全停止。`
        : `「${label}」执行完成。`,
    });
  } catch (error) {
    const msg = redactSensitiveString(error instanceof Error ? error.message : String(error), 240);
    logger.log({
      stage: "system",
      level: "error",
      message: `「${label}」执行失败：${msg}`,
    });
  } finally {
    updateLibraryLiveActivity(scope, {
      stage: "idle",
      activeFile: null,
      actionText: null,
      done: null,
      total: null,
    });
  }
}

// ==================== 跨盘冲突列表与裁决 ====================

const RESOLUTION_TO_CONFLICT_STATUS: Record<
  StrmConflictResolution,
  Exclude<StrmConflictStatus, "pending">
> = {
  keep_existing: "kept_existing",
  keep_incoming: "kept_incoming",
  keep_both: "kept_both",
  ignore: "ignored",
};

/** 查询跨盘冲突记录。 */
export async function listStrmConflicts(
  accountId: string,
  status: "pending" | "all" = "pending",
  deps?: { store?: StrmStore },
): Promise<ApiStrmConflictView[]> {
  const store = deps?.store ?? getStrmStore();
  const rows = await store.listConflicts(accountId, { status, limit: 200 });
  return rows.map(toApiConflictView);
}

/** 裁决跨盘冲突（支持可选联动删除被舍弃侧云端原文件，暗哨异常严格拒绝删云端）。 */
export async function resolveStrmConflict(
  accountId: string,
  conflictId: string,
  input: { resolution: StrmConflictResolution; deleteDiscardedCloud?: boolean },
  deps?: {
    store?: StrmStore;
    pool?: Pool;
    strmRoot?: string;
    openlistClient?: OpenListClient;
  },
): Promise<{ ok: true; message: string; conflict: ApiStrmConflictView }> {
  const mappedStatus = RESOLUTION_TO_CONFLICT_STATUS[input.resolution];
  if (!mappedStatus) {
    throw new StrmRuntimeError(400, "不支持的冲突裁决选项。");
  }

  const strmRoot = deps?.strmRoot ?? (await resolveConfiguredStrmRoot());
  const pool = deps?.pool ?? (deps?.store ? undefined : getLibraryPool());
  const store = deps?.store ?? getStrmStore(pool);
  const conflict = await store.getConflict(accountId, conflictId);
  if (!conflict) {
    throw new StrmRuntimeError(404, "找不到指定的跨盘冲突记录。");
  }
  if (conflict.status !== "pending") {
    throw new StrmRuntimeError(409, "该冲突此前已处理，请刷新列表。");
  }

  const wantsCloudDelete =
    Boolean(input.deleteDiscardedCloud) &&
    (input.resolution === "keep_existing" || input.resolution === "keep_incoming");

  if (wantsCloudDelete) {
    if (isRehearsalMode() || isDemoMode()) {
      throw new StrmRuntimeError(403, "演练或演示模式禁止执行真实云端删除。");
    }
    const sentinel = await verifyStrmMountSentinel(strmRoot);
    if (!sentinel.healthy) {
      throw new StrmRuntimeError(
        423,
        `挂载暗哨校验未通过，禁止删除云端文件：${sentinel.reason ?? "暗哨不可读"}`,
      );
    }
  }

  const [settings, allMappings] = await Promise.all([
    store.getSettings(accountId),
    store.listMappings(accountId),
  ]);

  const needsLocalWrite = input.resolution === "keep_incoming" || input.resolution === "keep_both";
  let incomingMapping: StrmDirectoryMapping | null = null;
  let openlistClient: OpenListClient | null = null;
  let prefetchedDirItems: Awaited<ReturnType<ReturnType<typeof createStrmOpenListPortAdapter>["listDirectory"]>> =
    { items: [] };

  // 先在修改冲突状态之前校验映射与 OpenList 配置并预取同目录 sign/字幕，防止中途失败永久锁死冲突为 409
  if (needsLocalWrite) {
    incomingMapping = allMappings.find((m) => m.id === conflict.incomingSide.mappingId) ?? null;
    if (!incomingMapping) {
      throw new StrmRuntimeError(404, "新版本所属目录映射已不存在，请刷新后重试。");
    }
    openlistClient = deps?.openlistClient ?? (await buildAccountOpenListClient(accountId, store));
    try {
      const openlistPort = createStrmOpenListPortAdapter(openlistClient);
      const { dirPath } = splitOpenListPath(conflict.incomingSide.openlistPath);
      prefetchedDirItems = await openlistPort
        .listDirectory(dirPath, { page: 1, perPage: 200, refresh: true })
        .catch(() => ({ items: [] }));
    } catch {
      prefetchedDirItems = { items: [] };
    }
  }

  const resolved = await store.resolveConflict(accountId, conflictId, mappedStatus);
  if (!resolved) {
    throw new StrmRuntimeError(409, "该冲突正在被其他操作处理或已完成裁决。");
  }

  const logger = createStrmLogger(accountId);
  const storePort = createPostgresStrmStorePortAdapter(
    store,
    accountId,
    pool ? { queryExecutor: pool } : {},
  );
  const embyPaths: string[] = [];

  // 如裁决为换用新版本或保留共存，立刻落盘更新本地 STRM（携带最新 sign 与同目录外挂字幕）
  if (needsLocalWrite && incomingMapping && openlistClient) {
    const engine = new StrmSyncEngine({
      strmRoot,
      store: storePort,
      openlist: createStrmOpenListPortAdapter(openlistClient),
      logger,
      onInternalCleanupStart: (relPath) => beginSharedInternalCleanup(accountId, relPath),
      onInternalCleanupEnd: (relPath) => endSharedInternalCleanup(accountId, relPath),
    });
    const matchedOpenListItem = prefetchedDirItems.items.find(
      (it) => it.name === conflict.incomingSide.fileName,
    );
    try {
      const syncRes = await engine.syncMediaItem(
        toStrmEngineSettings(settings),
        {
          mapping: toStrmEngineMapping(incomingMapping),
          openlistPath: conflict.incomingSide.openlistPath,
          remotePath: conflict.incomingSide.remotePath,
          remoteFileId: conflict.incomingSide.remoteFileId,
          fileName: conflict.incomingSide.fileName,
          fileSizeBytes: matchedOpenListItem?.size ?? conflict.incomingSide.fileSizeBytes,
          ...(matchedOpenListItem?.sign ? { sign: matchedOpenListItem.sign } : {}),
          tmdbId: conflict.tmdbId,
          mediaType: conflict.mediaType,
          title: conflict.title,
          year: conflict.year,
          seasonNumber: conflict.seasonNumber,
          ...(conflict.episodeCode ? { episodeCodes: [conflict.episodeCode] } : {}),
          siblingSubtitles: prefetchedDirItems.items,
          siblingVideoCount: prefetchedDirItems.items.filter(
            (it) => !it.isDir && isVideoFileName(it.name),
          ).length,
        },
        new Map(allMappings.map((m) => [m.id, m.storageLabel])),
      );
      if (syncRes.embyPath) embyPaths.push(syncRes.embyPath);
    } catch (error) {
      const msg = redactSensitiveString(error instanceof Error ? error.message : String(error), 200);
      logger.log({
        stage: "strm",
        level: "error",
        fileName: conflict.incomingSide.fileName,
        message: `冲突裁决已记录，但写入新 STRM 失败（可点击「校对云端变动」重新补写）：${msg}`,
      });
      throw new StrmRuntimeError(500, `冲突裁决已记录，但本地 STRM 写入失败（请点击「校对云端变动」补写）：${msg}`);
    }
  }

  let cloudDeleteNote = "";
  if (wantsCloudDelete) {
    const discarded =
      input.resolution === "keep_existing" ? conflict.incomingSide : conflict.existingSide;
    let deletedOk = false;
    let errText = "";

    if (discarded.remoteFileId && discarded.connectedStorageId && pool) {
      const cloudDeletePort = createNativeCloudDeletePort(pool, allMappings);
      const nativeRes = await cloudDeletePort.deleteCloudFile({
        accountId,
        connectedStorageId: discarded.connectedStorageId,
        remoteFileId: discarded.remoteFileId,
        remotePath: discarded.remotePath,
      });
      deletedOk = nativeRes.ok;
      errText = nativeRes.error ?? "";
    }

    if (!deletedOk && discarded.openlistPath && settings.openlistBaseUrl.trim()) {
      try {
        const clientForDelete = openlistClient ?? (await buildAccountOpenListClient(accountId, store));
        const { dirPath, fileName } = splitOpenListPath(discarded.openlistPath);
        await clientForDelete.removeFiles(dirPath, [fileName]);
        deletedOk = true;
      } catch (error) {
        errText = redactSensitiveString(
          error instanceof Error ? error.message : String(error),
          180,
        );
      }
    }

    cloudDeleteNote = deletedOk
      ? `，并已将舍弃版本（${discarded.storageLabel}/${discarded.fileName}）移出云端`
      : `，但舍弃版本云端删除未成功（${errText || "请手动前往网盘清理"}）`;
    logger.log({
      stage: "delete",
      level: deletedOk ? "success" : "warn",
      fileName: discarded.fileName,
      message: `冲突裁决联动删云端：${discarded.storageLabel}/${discarded.fileName}${deletedOk ? " 已完成" : ` 失败（${errText}）`}`,
    });
  }

  if (embyPaths.length > 0) {
    await triggerTargetedEmbyRefresh(accountId, conflict.title, embyPaths, logger);
  }

  const labelMap: Record<StrmConflictResolution, string> = {
    keep_existing: "已保留已有版本",
    keep_incoming: "已切换为新版本",
    keep_both: "已保留多版本共存",
    ignore: "已忽略本次冲突",
  };
  return {
    ok: true,
    message: `《${conflict.title}》${labelMap[input.resolution]}${cloudDeleteNote}。`,
    conflict: toApiConflictView(resolved),
  };
}

// ==================== 删片审批与反向联动 ====================

/** 查询反向删片事件列表（自动关联补填网盘名称 `storageLabel`）。 */
export async function listStrmDeleteEvents(
  accountId: string,
  status: "pending" | "all" = "pending",
  deps?: {
    store?: StrmStore;
    listStorages?: (acct: string) => Promise<ConnectedStorage[]>;
  },
): Promise<ApiStrmDeleteEventView[]> {
  const store = deps?.store ?? getStrmStore();
  const [events, storages] = await Promise.all([
    store.listDeleteEvents(accountId, { status, limit: 200 }),
    (deps?.listStorages ?? ((acct) => getWorkflowRepository().listConnectedStorages(acct)))(accountId),
  ]);
  const labelMap = new Map(storages.map((s) => [s.id, driveDisplayName(s)]));
  return events.map((ev) => toApiDeleteEventView(ev, labelMap));
}

const DELETE_FUSE_LOG_COOLDOWN_MS = 10 * 60_000;

/**
 * 包装反向删片日志记录器：对同一账号下重复触发的「挂载暗哨异常」错误做 10 分钟降频，避免系统日志被刷屏。
 */
export function createThrottledDeleteWatcherLogger(
  accountId: string,
  nowMs: number,
  cooldownMs: number = DELETE_FUSE_LOG_COOLDOWN_MS,
  baseLogger?: StrmLoggerPort,
): StrmLoggerPort {
  const targetLogger = baseLogger ?? createStrmLogger(accountId);
  return {
    log(event: StrmLogEvent) {
      if (
        event.stage === "delete" &&
        event.level === "error" &&
        event.message.includes("挂载暗哨异常")
      ) {
        const state = getRuntimeState();
        const prev = state.deleteFuseLogDedupe.get(accountId);
        if (prev && prev.reason === event.message && nowMs - prev.atMs < cooldownMs) {
          return;
        }
        state.deleteFuseLogDedupe.set(accountId, { reason: event.message, atMs: nowMs });
      }
      targetLogger.log(event);
    },
  };
}

async function createAccountDeleteWatcher(
  accountId: string,
  pool: Pool,
  store: StrmStore,
  strmRoot: string,
  settings: StrmSettingsRecord,
  mappings: readonly StrmDirectoryMapping[],
  loggerOverride?: StrmLoggerPort,
): Promise<LocalDeleteWatcher> {
  const storePort = createPostgresStrmStorePortAdapter(store, accountId, { queryExecutor: pool });
  const openlistClient = settings.openlistBaseUrl.trim()
    ? await buildAccountOpenListClient(accountId, store).catch(() => null)
    : null;
  const watcher = new LocalDeleteWatcher({
    strmRoot,
    store: storePort,
    ...(openlistClient ? { openlist: createStrmOpenListPortAdapter(openlistClient) } : {}),
    cloudDelete: createNativeCloudDeletePort(pool, mappings),
    logger: loggerOverride ?? createStrmLogger(accountId),
  });
  applySharedCleanupMarkersToWatcher(accountId, watcher);
  return watcher;
}

/** 执行删片审批操作：批准删云端或驳回并恢复本地 `.strm`。 */
export async function actOnStrmDeleteEvent(
  accountId: string,
  eventId: string,
  action: StrmDeleteEventAction,
): Promise<{ ok: true; message: string; event: StrmDeleteEventRecord | null }> {
  if (action !== "approve_delete_cloud" && action !== "reject_restore_local") {
    throw new StrmRuntimeError(400, "不支持的删片审批操作。");
  }
  if (isRehearsalMode() || isDemoMode()) {
    throw new StrmRuntimeError(403, "演练或演示模式禁止执行删片或恢复写盘操作。");
  }

  const strmRoot = await resolveConfiguredStrmRoot();
  const pool = getLibraryPool();
  const store = getStrmStore(pool);
  const [settings, mappings] = await Promise.all([
    store.getSettings(accountId),
    store.listMappings(accountId),
  ]);
  const watcher = await createAccountDeleteWatcher(accountId, pool, store, strmRoot, settings, mappings);
  const engineSettings = toStrmEngineSettings(settings);

  if (action === "approve_delete_cloud") {
    const res = await watcher.approveDeleteEvent({
      settings: engineSettings,
      eventId,
      mappings: mappings.map(toStrmEngineMapping),
      allowTrippedOverride: true,
    });
    if (!res.ok) {
      throw new StrmRuntimeError(
        res.fuseTripped ? 423 : 409,
        res.error || "批准删除云端原文件失败。",
      );
    }
    const latest = await store.getDeleteEvent(accountId, eventId);
    return {
      ok: true,
      message: "已批准并完成云端原文件删除与本地残余清理。",
      event: latest,
    };
  }

  const res = await watcher.rejectAndRestoreDeleteEvent({
    settings: engineSettings,
    eventId,
  });
  if (!res.ok) {
    throw new StrmRuntimeError(
      res.fuseTripped ? 423 : 409,
      res.error || "驳回删片并恢复本地 STRM 失败。",
    );
  }
  const latest = await store.getDeleteEvent(accountId, eventId);
  return {
    ok: true,
    message: "已驳回云端删片并重新生成本地 STRM 文件。",
    event: latest,
  };
}

// ==================== Emby Webhook 鉴权与分发 ====================

/** 恒定时间比较两个密钥字符串（通过 SHA-256 归一至等长 32 字节后 `timingSafeEqual`，防长度与字节时序侧信道）。 */
export function verifyWebhookSecretTimingSafe(supplied: string, expected: string): boolean {
  if (!supplied || !expected) return false;
  const a = createHash("sha256").update(supplied, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/** 从 Emby Webhook 请求中提取密钥（支持 `?secret=`、`X-Strm-Webhook-Secret`、`X-Webhook-Secret`）。 */
export function extractEmbyWebhookSecret(request: {
  nextUrl?: { searchParams: URLSearchParams };
  url?: string;
  headers: { get(name: string): string | null };
}): string {
  const fromHeader =
    request.headers.get("x-strm-webhook-secret")?.trim() ||
    request.headers.get("x-webhook-secret")?.trim() ||
    "";
  if (fromHeader) return fromHeader;

  if (request.nextUrl) {
    return request.nextUrl.searchParams.get("secret")?.trim() ?? "";
  }
  if (request.url) {
    try {
      return new URL(request.url).searchParams.get("secret")?.trim() ?? "";
    } catch {
      return "";
    }
  }
  return "";
}

async function readBoundedRequestText(request: Request, maxBytes: number): Promise<string> {
  const rawLength = request.headers.get("content-length");
  if (
    rawLength !== null &&
    (!/^\d+$/u.test(rawLength) || !Number.isSafeInteger(Number(rawLength)) || Number(rawLength) > maxBytes)
  ) {
    void request.body?.cancel().catch(() => undefined);
    throw new StrmRuntimeError(413, "Webhook 请求体过大。");
  }
  if (!request.body) {
    return "";
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new StrmRuntimeError(413, "Webhook 请求体过大。");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)), total).toString("utf8");
}

export interface HandleEmbyWebhookDeps {
  pool?: Pool;
  store?: StrmStore;
  strmRoot?: string;
  listAccountsWithSecret?: () => Promise<StrmSettingsRecord[]>;
  createWatcher?: (input: {
    accountId: string;
    settings: StrmSettingsRecord;
    mappings: readonly StrmDirectoryMapping[];
    strmRoot: string;
  }) => Promise<LocalDeleteWatcher>;
  notifyAlert?: typeof emitStrmAlertNotification;
}

/** 处理 Emby `library.deleted` / `item.deleted` Webhook 请求（免 Cookie，自守 `timingSafeEqual` 密钥校验，双格式解析）。 */
export async function handleEmbyDeleteWebhookRequest(
  request: NextRequest | Request,
  deps: HandleEmbyWebhookDeps = {},
): Promise<{
  status: number;
  body: Record<string, unknown>;
}> {
  if (isRehearsalMode() || isDemoMode()) {
    return { status: 403, body: { ok: false, error: "演练或演示模式不接受 Emby 删片 Webhook。" } };
  }

  const suppliedSecret = extractEmbyWebhookSecret(request);
  if (!suppliedSecret) {
    return { status: 401, body: { ok: false, error: "缺少 Webhook 校验密钥。" } };
  }

  let cachedPool: Pool | undefined = deps.pool;
  const resolvePool = (): Pool => {
    if (!cachedPool) {
      cachedPool = getLibraryPool();
    }
    return cachedPool;
  };
  const store = deps.store ?? getStrmStore(resolvePool());
  await store.ensureSchema();
  const masterSecret = await store.resolveMasterSecret();

  const candidateSettings: StrmSettingsRecord[] = deps.listAccountsWithSecret
    ? await deps.listAccountsWithSecret()
    : await (async () => {
        const res = await resolvePool().query<{ account_id: string }>(
          `SELECT account_id
             FROM strm_settings
            WHERE emby_webhook_secret_encrypted IS NOT NULL
              AND emby_webhook_secret_encrypted <> ''`,
        );
        const list: StrmSettingsRecord[] = [];
        for (const row of res.rows) {
          const rec = await store.findSettings(row.account_id);
          if (rec) list.push(rec);
        }
        return list;
      })();

  let matchedSettings: StrmSettingsRecord | null = null;
  for (const candidate of candidateSettings) {
    const plain = safeDecryptSecret(candidate.embyWebhookSecretEncrypted, masterSecret);
    if (plain && verifyWebhookSecretTimingSafe(suppliedSecret, plain)) {
      matchedSettings = candidate;
    }
  }

  if (!matchedSettings) {
    return { status: 401, body: { ok: false, error: "Webhook 校验密钥无效。" } };
  }

  const contentType = request.headers.get("content-type");
  let rawBody: string;
  try {
    rawBody = await readBoundedRequestText(request, MAX_WEBHOOK_BODY_BYTES);
  } catch (error) {
    if (error instanceof StrmRuntimeError) {
      return { status: error.status, body: { ok: false, error: error.message } };
    }
    return { status: 400, body: { ok: false, error: "读取 Webhook 请求体失败。" } };
  }

  const strmRoot = deps.strmRoot ?? (await resolveConfiguredStrmRoot());
  const mappings = await store.listMappings(matchedSettings.accountId);
  const watcher = deps.createWatcher
    ? await deps.createWatcher({
        accountId: matchedSettings.accountId,
        settings: matchedSettings,
        mappings,
        strmRoot,
      })
    : await createAccountDeleteWatcher(
        matchedSettings.accountId,
        resolvePool(),
        store,
        strmRoot,
        matchedSettings,
        mappings,
      );

  const result = await watcher.handleEmbyDeleteWebhook({
    settings: toStrmEngineSettings(matchedSettings),
    mappings: mappings.map(toStrmEngineMapping),
    contentType,
    rawBody,
  });

  const notify = deps.notifyAlert ?? emitStrmAlertNotification;
  if (result.fuseTripped) {
    await notify({
      accountId: matchedSettings.accountId,
      dedupeKey: `webhook_fuse:${result.fuseReason ?? "tripped"}`,
      kind: "strm_delete_fuse_tripped",
      title: "STRM 反向删片触发防误删熔断",
      body: result.fuseReason || "Emby 删片通知触发安全熔断，已暂停删除网盘原文件。",
    });
  } else {
    const pendingApprovalEvents = result.events.filter((ev) => ev.status === "pending_approval");
    if (pendingApprovalEvents.length > 0) {
      const titles = pendingApprovalEvents
        .slice(0, 3)
        .map((ev) => ev.mediaTitle || path.basename(ev.localStrmPath))
        .join("、");
      await notify({
        accountId: matchedSettings.accountId,
        dedupeKey: `webhook_approval:${pendingApprovalEvents.map((e) => e.id).join(",")}`,
        kind: "strm_delete_pending_approval",
        title: `STRM 收到 ${pendingApprovalEvents.length} 条 Emby 删片待审批`,
        body: `涉及影片：${titles}${pendingApprovalEvents.length > 3 ? " 等" : ""}。请前往「片库工具 → STRM 与刮削」确认是否删除网盘原文件。`,
      });
    }
  }

  return {
    status: 200,
    body: {
      ok: true,
      handled: result.handled,
      fuseTripped: result.fuseTripped,
      matchedEntries: result.matchedEntries,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.fuseReason ? { fuseReason: result.fuseReason } : {}),
    },
  };
}

// ==================== 后台 Worker 驱动能力 ====================

/** 列出当前所有已启用 STRM 的账号 ID。 */
export async function listEnabledStrmAccountIds(poolOverride?: Pool): Promise<string[]> {
  const pool = poolOverride ?? getLibraryPool();
  const store = getStrmStore(pool);
  await store.ensureSchema();
  const res = await pool.query<{ account_id: string }>(
    `SELECT account_id FROM strm_settings WHERE enabled = true ORDER BY account_id ASC`,
  );
  return res.rows.map((r) => r.account_id);
}

/** 为指定账号执行一轮后台 Worker 维护：本地删片巡检（含 15s 复核与熔断告警）+ 每日定时校对。 */
export async function runStrmWorkerAccountTick(
  accountId: string,
  now: Date = new Date(),
  deps?: {
    store?: StrmStore;
    pool?: Pool;
    strmRoot?: string;
    watcherFactory?: (
      accountId: string,
      pool: Pool,
      store: StrmStore,
      strmRoot: string,
      settings: StrmSettingsRecord,
      mappings: readonly StrmDirectoryMapping[],
      logger: StrmLoggerPort,
    ) => Promise<Pick<LocalDeleteWatcher, "scanLocalDeletions">>;
    notifyAlert?: typeof emitStrmAlertNotification;
  },
): Promise<void> {
  if (isRehearsalMode() || isDemoMode()) return;

  const strmRoot = deps?.strmRoot ?? (await resolveConfiguredStrmRoot());
  const pool = deps?.pool ?? getLibraryPool();
  const store = deps?.store ?? getStrmStore(pool);
  const [settings, mappings] = await Promise.all([
    store.findSettings(accountId),
    store.listMappings(accountId),
  ]);
  if (!settings || !settings.enabled) return;

  const hasEnabledMappings = mappings.some((m) => m.enabled);

  // 1. 本地删片扫描与 15 秒延迟复核（尚未配置任何启用映射时跳过，避免无意义暗哨报错刷屏）
  if (settings.deleteSyncMode !== "off" && hasEnabledMappings) {
    const throttledLogger = createThrottledDeleteWatcherLogger(accountId, now.getTime());
    const watcher = await (deps?.watcherFactory ?? createAccountDeleteWatcher)(
      accountId,
      pool,
      store,
      strmRoot,
      settings,
      mappings,
      throttledLogger,
    );
    const summary = await watcher.scanLocalDeletions(
      toStrmEngineSettings(settings),
      mappings.map(toStrmEngineMapping),
    );
    const notify = deps?.notifyAlert ?? emitStrmAlertNotification;

    if (summary.fuseTripped) {
      await notify({
        accountId,
        dedupeKey: `local_delete_fuse:${summary.fuseReason ?? "tripped"}`,
        kind: "strm_delete_fuse_tripped",
        title: "STRM 本地删片巡检触发防误删熔断",
        body: summary.fuseReason || "检测到异常批量删片或挂载暗哨异常，已自动锁死云端删片。",
      });
    } else {
      getRuntimeState().deleteFuseLogDedupe.delete(accountId);
      if (summary.movedToApproval > 0) {
        await notify({
          accountId,
          dedupeKey: `local_delete_approval:${formatLocalDateKey(now)}:${summary.movedToApproval}`,
          kind: "strm_delete_pending_approval",
          title: `STRM 检测到 ${summary.movedToApproval} 条本地删片待审批`,
          body: "本地 .strm 文件已通过防改名复核，请前往「片库工具 → STRM 与刮削 → 删片审批」决定是否删除网盘原文件。",
        });
      }
    }
  }

  // 2. 每日到达定时校对窗口时触发一次增量校对（同日仅一次，不与运行中任务冲突）
  const state = getRuntimeState();
  const lastRunDateKey = state.dailyReconcileLastDate.get(accountId);
  if (
    settings.openlistBaseUrl.trim() &&
    hasEnabledMappings &&
    !state.activeJobs.has(accountId) &&
    shouldRunDailyReconcile(settings, now, lastRunDateKey)
  ) {
    state.dailyReconcileLastDate.set(accountId, formatLocalDateKey(now));
    try {
      await startStrmJob(accountId, { action: "reconcile" });
    } catch (error) {
      console.warn(
        `[strm-worker] 账号 ${accountId} 触发每日定时校对失败：${redactSensitiveString(error instanceof Error ? error.message : String(error), 200)}`,
      );
    }
  }
}

// ==================== 新片入库 & 库整理完成后增量触发钩子 ====================

function pickMatchingMappingForStorageFile(
  mappings: readonly StrmDirectoryMapping[],
  connectedStorageId: string,
  targetRootId: string | null,
  mediaType: StrmMediaType,
): StrmDirectoryMapping | null {
  const sameDrive = mappings.filter((m) => m.enabled && m.connectedStorageId === connectedStorageId);
  if (sameDrive.length === 0) return null;

  if (targetRootId) {
    const exactRoot = sameDrive.find(
      (m) => m.remoteRootId && m.remoteRootId === targetRootId && (m.mediaKind === "mixed" || m.mediaKind === mediaType),
    );
    if (exactRoot) return exactRoot;
    const anyRoot = sameDrive.find((m) => m.remoteRootId && m.remoteRootId === targetRootId);
    if (anyRoot) return anyRoot;
  }

  const exactKind = sameDrive.find((m) => m.mediaKind === mediaType);
  if (exactKind) return exactKind;
  return sameDrive.find((m) => m.mediaKind === "mixed") ?? null;
}

export interface OnMediaLandedForStrmDeps {
  store?: StrmStore;
  pool?: Pool;
  strmRoot?: string;
  openlistClient?: OpenListClient;
  scraperPort?: StrmScraperPort;
  refreshServers?: typeof refreshConfiguredMediaServers;
  settingsRepository?: { getSetting(key: string): Promise<string | null> };
}

/**
 * 新片获取/追更入库后的增量 STRM 钩子：
 * - 未开启 STRM 或无匹配映射时返回 `{ handled: false }`，让原流程 100% 走既有媒体服务器刷新；
 * - 已开启 STRM 且命中映射时，先增量生成 `.strm` + 拷贝同目录字幕 + TMM 刮削 + 按需云端回传，
 *   再精准单路径通知 Emby 刷新，返回 `{ handled: true }`，避免 Emby 提前扫描毛坯片！
 */
export async function onMediaLandedForStrm(
  accountId: string,
  landedItems: readonly LandedMediaItem[],
  deps: OnMediaLandedForStrmDeps = {},
): Promise<{ handled: boolean; embyPaths: string[] }> {
  if (landedItems.length === 0 || isRehearsalMode() || isDemoMode()) {
    return { handled: false, embyPaths: [] };
  }

  let cachedPool: Pool | undefined = deps.pool;
  const resolvePool = (): Pool => {
    if (!cachedPool) {
      cachedPool = getLibraryPool();
    }
    return cachedPool;
  };
  const store = deps.store ?? getStrmStore(resolvePool());
  const settings = await store.findSettings(accountId);
  if (!settings || !settings.enabled || !settings.openlistBaseUrl.trim()) {
    return { handled: false, embyPaths: [] };
  }

  const mappings = await store.listMappings(accountId, { enabledOnly: true });
  if (mappings.length === 0) {
    return { handled: false, embyPaths: [] };
  }

  const tmdbIds = [
    ...new Set(
      landedItems
        .map((item) => item.tmdbId)
        .filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0),
    ),
  ];
  if (tmdbIds.length === 0) {
    return { handled: false, embyPaths: [] };
  }

  const pool = resolvePool();
  const orgRows = await pool
    .query<{
      connected_storage_id: string;
      file_id: string;
      target_root_id: string;
      organized_name: string;
      organized_relative_path: string;
      identity: unknown;
    }>(
      `SELECT connected_storage_id, file_id, target_root_id, organized_name, organized_relative_path, identity
         FROM library_organized_index
        WHERE account_id = $1
          AND drift_status <> 'drifted'
          AND (identity->>'tmdbId') ~ '^\\d+$'
          AND (identity->>'tmdbId')::integer = ANY($2::integer[])
        ORDER BY updated_at DESC
        LIMIT 200`,
      [accountId, tmdbIds],
    )
    .catch(() => ({
      rows: [] as Array<{
        connected_storage_id: string;
        file_id: string;
        target_root_id: string;
        organized_name: string;
        organized_relative_path: string;
        identity: unknown;
      }>,
    }));

  // 按 (mediaType, tmdbId) 精确构建匹配规格，防止电影与剧集 TMDB ID 同号串片，并缩小单集追更扫描范围
  const landedCriteria = landedItems
    .filter((item) => typeof item.tmdbId === "number" && Number.isInteger(item.tmdbId) && item.tmdbId > 0)
    .map((item) => {
      const normalizedType: StrmMediaType | null = item.mediaType
        ? item.mediaType === "movie"
          ? "movie"
          : "tv"
        : null;
      const episodeKeys = new Set<string>();
      for (const rawCode of item.newlyObtained ?? []) {
        const m = /^S(\d+)E(\d+)$/i.exec(rawCode.trim());
        if (m?.[1] && m[2]) {
          episodeKeys.add(`S${Number.parseInt(m[1], 10)}E${Number.parseInt(m[2], 10)}`);
        }
      }
      return {
        tmdbId: item.tmdbId!,
        mediaType: normalizedType,
        episodeKeys,
      };
    });

  const matchedTargets: Array<{
    mapping: StrmDirectoryMapping;
    fileId: string;
    organizedName: string;
    organizedRelativePath: string;
    mediaType: StrmMediaType;
    tmdbId: number;
    title: string | null;
    year: number | null;
    seasonNumber: number | null;
    episodeCodes: string[];
  }> = [];

  for (const row of orgRows.rows) {
    const idObj =
      row.identity && typeof row.identity === "object" && !Array.isArray(row.identity)
        ? (row.identity as Record<string, unknown>)
        : null;
    const tmdbId = typeof idObj?.tmdbId === "number" ? idObj.tmdbId : null;
    if (!tmdbId) continue;
    const rawType = typeof idObj?.mediaType === "string" ? idObj.mediaType : "movie";
    const mediaType: StrmMediaType = rawType === "movie" ? "movie" : "tv";
    const seasonNumber = typeof idObj?.season === "number" ? idObj.season : null;
    const episodeCodes: string[] = [];
    if (typeof idObj?.episodeCode === "string" && idObj.episodeCode.trim()) {
      episodeCodes.push(idObj.episodeCode.trim());
    } else if (typeof idObj?.episode === "number" && Number.isFinite(idObj.episode)) {
      episodeCodes.push(`E${String(Math.trunc(idObj.episode)).padStart(2, "0")}`);
    }

    const rowEpNumbers = parseEpisodeNumbersFromCodes(episodeCodes);
    const matchesAnyCriterion = landedCriteria.some((crit) => {
      if (crit.tmdbId !== tmdbId) return false;
      if (crit.mediaType !== null && crit.mediaType !== mediaType) return false;
      if (mediaType === "tv" && crit.episodeKeys.size > 0) {
        if (seasonNumber === null || rowEpNumbers.length === 0) return false;
        return rowEpNumbers.some((epNum) => crit.episodeKeys.has(`S${seasonNumber}E${epNum}`));
      }
      return true;
    });
    if (!matchesAnyCriterion) continue;

    const mapping = pickMatchingMappingForStorageFile(
      mappings,
      row.connected_storage_id,
      row.target_root_id,
      mediaType,
    );
    if (!mapping) continue;
    matchedTargets.push({
      mapping,
      fileId: row.file_id,
      organizedName: row.organized_name,
      organizedRelativePath: row.organized_relative_path,
      mediaType,
      tmdbId,
      title: typeof idObj?.title === "string" ? idObj.title : null,
      year: typeof idObj?.year === "number" ? idObj.year : null,
      seasonNumber,
      episodeCodes,
    });
  }

  if (matchedTargets.length === 0) {
    return { handled: false, embyPaths: [] };
  }

  const strmRoot = deps.strmRoot ?? (await resolveConfiguredStrmRoot());
  const logger = createStrmLogger(accountId);
  const storePort = createPostgresStrmStorePortAdapter(store, accountId, { queryExecutor: pool });
  const openlistClient = deps.openlistClient ?? (await buildAccountOpenListClient(accountId, store));
  const openlistPort = createStrmOpenListPortAdapter(openlistClient);
  const masterSecret = await store.resolveMasterSecret();
  const uploadQueue = getOrCreateUploadQueue(accountId, strmRoot, openlistClient, storePort, logger);
  const scraperPort =
    deps.scraperPort ??
    (await createAccountStrmScraperPort({
      accountId,
      strmRoot,
      settings,
      masterSecret,
      store,
      uploadQueue,
      logger,
      trustVerifiedRename: true,
      ...(deps.settingsRepository ? { settingsRepository: deps.settingsRepository } : {}),
    }));

  const engine = new StrmSyncEngine({
    strmRoot,
    store: storePort,
    openlist: openlistPort,
    scraper: scraperPort,
    logger,
    onInternalCleanupStart: (relPath) => beginSharedInternalCleanup(accountId, relPath),
    onInternalCleanupEnd: (relPath) => endSharedInternalCleanup(accountId, relPath),
  });

  const engineSettings = toStrmEngineSettings(settings);
  const labelMap = new Map(mappings.map((m) => [m.id, m.storageLabel]));
  const embyPathsSet = new Set<string>();
  const dirCache = new Map<string, Awaited<ReturnType<typeof openlistPort.listDirectory>>>();
  let hadEffectiveWrite = false;

  for (const target of matchedTargets) {
    try {
      const resolvedTarget = await resolveVerifiedOpenListPathForTarget({
        mapping: target.mapping,
        organizedRelativePath: target.organizedRelativePath,
        organizedName: target.organizedName,
        openlistPort,
        dirCache,
      });
      const {
        openlistPath,
        effectiveMappingOpenlistPath,
        siblingItems,
        matchedItem: matchedOpenListItem,
      } = resolvedTarget;
      const syncRes = await engine.syncMediaItem(
        engineSettings,
        {
          mapping: {
            ...toStrmEngineMapping(target.mapping),
            openlistPath: effectiveMappingOpenlistPath,
          },
          openlistPath,
          remotePath: target.organizedRelativePath,
          remoteFileId: target.fileId,
          fileName: target.organizedName,
          ...(matchedOpenListItem ? { fileSizeBytes: matchedOpenListItem.size } : {}),
          ...(matchedOpenListItem?.sign !== undefined ? { sign: matchedOpenListItem.sign } : {}),
          tmdbId: target.tmdbId,
          mediaType: target.mediaType,
          title: target.title,
          year: target.year,
          seasonNumber: target.seasonNumber,
          episodeCodes: target.episodeCodes,
          siblingSubtitles: siblingItems.items,
          siblingVideoCount: siblingItems.items.filter(
            (it) => !it.isDir && isVideoFileName(it.name),
          ).length,
        },
        labelMap,
      );
      if (syncRes.outcome === "written" || syncRes.outcome === "unchanged") {
        hadEffectiveWrite = true;
      }
      if (syncRes.embyPath) {
        embyPathsSet.add(syncRes.embyPath);
      }
    } catch (error) {
      logger.log({
        stage: "strm",
        level: "warn",
        fileName: target.organizedName,
        message: `入库增量生成 STRM 单条失败（不阻断其余条目）：${redactSensitiveString(error instanceof Error ? error.message : String(error), 180)}`,
      });
    }
  }

  const embyPaths = [...embyPathsSet];
  // 仅当有实际生成的 STRM 变更且存在目标路径（或映射未配 embyPathPrefix 但确有落盘）时才通知刷新；
  // 若全部目标因跨盘冲突挂起未落盘，跳过无效刷新避免 Emby 空扫
  if (embyPaths.length > 0 || (hadEffectiveWrite && mappings.every((m) => !m.embyPathPrefix))) {
    const refreshFn = deps.refreshServers ?? refreshConfiguredMediaServers;
    const enrichedItems: LandedMediaItem[] = landedItems.map((item, idx) =>
      idx === 0 && embyPaths.length > 0 ? { ...item, embyPaths } : item,
    );
    await refreshFn({
      repository: deps.settingsRepository ?? getAccountScopedSettings(accountId),
      items: enrichedItems,
    }).catch((error: unknown) => {
      logger.log({
        stage: "sync",
        level: "warn",
        message: `STRM 入库后精准刷新 Emby 失败：${redactSensitiveString(error instanceof Error ? error.message : String(error), 180)}`,
      });
    });
  }

  return { handled: true, embyPaths };
}

export interface OrganizationVerifiedStrmEntry {
  fileId: string;
  targetRootId: string;
  organizedName: string;
  organizedRelativePath: string;
  identity: OrganizationIdentity;
}

export interface OnOrganizationVerifiedForStrmDeps {
  pool?: Pool;
  store?: StrmStore;
  strmRoot?: string;
  openlistClient?: OpenListClient;
  scraperPort?: StrmScraperPort;
  refreshServers?: typeof triggerTargetedEmbyRefresh;
}

/**
 * 库整理核实落盘后的增量 STRM 钩子：
 * - 先清理该文件重命名前残存的旧名 `.strm` 与附属文件，并清空对应映射目录索引缓存；
 * - 再按规范新名生成 `.strm` + 拷贝字幕 + 直接刮削 + 精准刷新 Emby，绝不阻断库整理本身。
 */
export async function onOrganizationVerifiedForStrm(
  scope: { accountId: string; connectedStorageId: string },
  verifiedEntries: readonly OrganizationVerifiedStrmEntry[],
  deps: OnOrganizationVerifiedForStrmDeps = {},
): Promise<void> {
  if (verifiedEntries.length === 0 || isRehearsalMode() || isDemoMode()) return;

  try {
    const pool = deps.pool ?? getLibraryPool();
    const store = deps.store ?? getStrmStore(pool);
    const settings = await store.findSettings(scope.accountId);
    if (!settings || !settings.enabled || !settings.openlistBaseUrl.trim()) return;

    const mappings = await store.listMappings(scope.accountId, {
      enabledOnly: true,
      connectedStorageId: scope.connectedStorageId,
    });
    if (mappings.length === 0) return;

    const strmRoot = deps.strmRoot ?? (await resolveConfiguredStrmRoot());
    const logger = createStrmLogger(scope.accountId);
    const storePort = createPostgresStrmStorePortAdapter(store, scope.accountId, {
      queryExecutor: pool,
    });
    const openlistClient = deps.openlistClient ?? (await buildAccountOpenListClient(scope.accountId, store));
    const openlistPort = createStrmOpenListPortAdapter(openlistClient);
    const masterSecret = await store.resolveMasterSecret();
    const uploadQueue = getOrCreateUploadQueue(
      scope.accountId,
      strmRoot,
      openlistClient,
      storePort,
      logger,
    );
    const scraperPort =
      deps.scraperPort ??
      (await createAccountStrmScraperPort({
        accountId: scope.accountId,
        strmRoot,
        settings,
        masterSecret,
        store,
        uploadQueue,
        logger,
        trustVerifiedRename: true,
      }));

    // 预加载当前网盘活跃 STRM 记录，用于识别并清理同一 fileId 改名前的旧路径 STRM
    const activeEntries = await store.listEntries(scope.accountId, {
      connectedStorageId: scope.connectedStorageId,
      status: "active",
      limit: 5_000,
    });
    const activeByFileId = new Map<string, StrmEntryRecord[]>();
    for (const active of activeEntries) {
      if (!active.remoteFileId) continue;
      const list = activeByFileId.get(active.remoteFileId) ?? [];
      list.push(active);
      activeByFileId.set(active.remoteFileId, list);
    }

    const engine = new StrmSyncEngine({
      strmRoot,
      store: storePort,
      openlist: openlistPort,
      scraper: scraperPort,
      logger,
      onInternalCleanupStart: (relPath) => beginSharedInternalCleanup(scope.accountId, relPath),
      onInternalCleanupEnd: (relPath) => endSharedInternalCleanup(scope.accountId, relPath),
    });

    const engineSettings = toStrmEngineSettings(settings);
    const labelMap = new Map(mappings.map((m) => [m.id, m.storageLabel]));
    const mappingById = new Map(mappings.map((m) => [m.id, m]));
    const embyPathsSet = new Set<string>();
    const invalidatedMappingIds = new Set<string>();
    const dirCache = new Map<string, Awaited<ReturnType<typeof openlistPort.listDirectory>>>();

    for (const item of verifiedEntries) {
      const mediaType: StrmMediaType = item.identity.mediaType === "movie" ? "movie" : "tv";
      const mapping = pickMatchingMappingForStorageFile(
        mappings,
        scope.connectedStorageId,
        item.targetRootId,
        mediaType,
      );
      if (!mapping) continue;

      try {
        const resolvedTarget = await resolveVerifiedOpenListPathForTarget({
          mapping,
          organizedRelativePath: item.organizedRelativePath,
          organizedName: item.organizedName,
          openlistPort,
          dirCache,
        });
        const {
          openlistPath,
          effectiveMappingOpenlistPath,
          siblingItems,
          matchedItem,
        } = resolvedTarget;

        // 计算新 STRM 预期相对路径，提前清理同一文件改名前的旧名 STRM 与残余文件
        const normRoot = normalizeStrmOpenListPath(effectiveMappingOpenlistPath);
        const normFile = normalizeStrmOpenListPath(openlistPath);
        let relFromMapping = normFile.slice(1);
        if (normRoot !== "/" && normFile.startsWith(`${normRoot}/`)) {
          relFromMapping = normFile.slice(normRoot.length + 1);
        }
        const relParts = relFromMapping.split("/").filter(Boolean);
        const rawNewName = relParts.pop() ?? item.organizedName;
        const newStrmName = rawNewName.replace(/\.[^.]+$/, "") + ".strm";
        const subParts = mapping.localSubpath
          .replaceAll("\\", "/")
          .split("/")
          .filter((seg) => seg && seg !== ".");
        const nextLocalStrmRelPath = [...subParts, ...relParts, newStrmName].join("/");

        const oldMatches = activeByFileId.get(item.fileId) ?? [];
        const staleOldIds: string[] = [];
        for (const oldEntry of oldMatches) {
          if (oldEntry.localStrmPath.toLowerCase() === nextLocalStrmRelPath.toLowerCase()) continue;
          const oldMapping = mappingById.get(oldEntry.mappingId) ?? mapping;
          beginSharedInternalCleanup(scope.accountId, oldEntry.localStrmPath);
          try {
            await cleanupDeletedStrmArtifacts({
              strmRoot,
              mappingLocalSubpath: oldMapping.localSubpath,
              localStrmRelPath: oldEntry.localStrmPath,
              removeStrmItself: true,
            });
            staleOldIds.push(oldEntry.id);
            const oldEmbyPath = mapLocalRelPathToEmbyPath(oldEntry.localStrmPath, oldMapping);
            if (oldEmbyPath) embyPathsSet.add(oldEmbyPath);
            logger.log({
              stage: "strm",
              level: "info",
              fileName: path.basename(oldEntry.localStrmPath),
              message: `已清理重命名前的旧路径 STRM，准备按规范新名生成并刮削：${oldEntry.localStrmPath}`,
            });
          } catch (cleanupError) {
            logger.log({
              stage: "strm",
              level: "warn",
              fileName: path.basename(oldEntry.localStrmPath),
              message: `清理重命名前旧 STRM 失败（继续生成新 STRM）：${redactSensitiveString(cleanupError instanceof Error ? cleanupError.message : String(cleanupError), 160)}`,
            });
          } finally {
            endSharedInternalCleanup(scope.accountId, oldEntry.localStrmPath);
          }
        }
        if (staleOldIds.length > 0) {
          await store.markEntriesStatusByIds(scope.accountId, staleOldIds, "deleted_local");
        }
        invalidatedMappingIds.add(mapping.id);

        const episodeCodes: string[] = [];
        if (item.identity.episodeCode) {
          episodeCodes.push(item.identity.episodeCode);
        } else if (item.identity.episode !== undefined) {
          episodeCodes.push(`E${String(item.identity.episode).padStart(2, "0")}`);
        }

        const syncRes = await engine.syncMediaItem(
          engineSettings,
          {
            mapping: {
              ...toStrmEngineMapping(mapping),
              openlistPath: effectiveMappingOpenlistPath,
            },
            openlistPath,
            remotePath: item.organizedRelativePath,
            remoteFileId: item.fileId,
            fileName: item.organizedName,
            ...(matchedItem ? { fileSizeBytes: matchedItem.size } : {}),
            ...(matchedItem?.sign !== undefined ? { sign: matchedItem.sign } : {}),
            tmdbId: item.identity.tmdbId,
            mediaType,
            title: item.identity.title,
            year: item.identity.year,
            ...(item.identity.season !== undefined ? { seasonNumber: item.identity.season } : {}),
            episodeCodes,
            siblingSubtitles: siblingItems.items,
            siblingVideoCount: siblingItems.items.filter(
              (it) => !it.isDir && isVideoFileName(it.name),
            ).length,
          },
          labelMap,
        );
        if (syncRes.embyPath) embyPathsSet.add(syncRes.embyPath);
      } catch (error) {
        logger.log({
          stage: "strm",
          level: "warn",
          fileName: item.organizedName,
          message: `库整理增量生成 STRM 单条失败（不阻断其余条目）：${redactSensitiveString(error instanceof Error ? error.message : String(error), 180)}`,
        });
      }
    }

    for (const mappingId of invalidatedMappingIds) {
      await store.deleteDirectoryIndexByMapping?.(scope.accountId, mappingId).catch(() => 0);
    }

    if (embyPathsSet.size > 0) {
      const refreshFn = deps.refreshServers ?? triggerTargetedEmbyRefresh;
      await refreshFn(
        scope.accountId,
        "库整理增量 STRM 更新",
        [...embyPathsSet],
        logger,
      );
    }
  } catch (error) {
    console.warn(
      `[strm-runtime] 库整理增量 STRM 触发失败（不影响库整理结果）：${redactSensitiveString(error instanceof Error ? error.message : String(error), 220)}`,
    );
  }
}

/**
 * 库整理替换删除旧低画质文件时同步知会 STRM：清理旧条目对应 `.strm` 并标记内部清理防误判。
 */
export async function onOrganizationFileReplacedForStrm(
  scope: { accountId: string; connectedStorageId: string },
  replacedFileId: string,
): Promise<void> {
  if (!replacedFileId.trim() || isRehearsalMode() || isDemoMode()) return;

  try {
    const pool = getLibraryPool();
    const store = getStrmStore(pool);
    const settings = await store.findSettings(scope.accountId);
    if (!settings || !settings.enabled) return;

    const entries = await store.listEntries(scope.accountId, {
      connectedStorageId: scope.connectedStorageId,
      status: "active",
      limit: 5_000,
    });
    const targets = entries.filter((e) => e.remoteFileId === replacedFileId);
    if (targets.length === 0) return;

    const mappings = await store.listMappings(scope.accountId);
    const mappingById = new Map(mappings.map((m) => [m.id, m]));
    const strmRoot = await resolveConfiguredStrmRoot();

    for (const entry of targets) {
      const mapping = mappingById.get(entry.mappingId);
      beginSharedInternalCleanup(scope.accountId, entry.localStrmPath);
      try {
        if (mapping) {
          await cleanupDeletedStrmArtifacts({
            strmRoot,
            mappingLocalSubpath: mapping.localSubpath,
            localStrmRelPath: entry.localStrmPath,
            removeStrmItself: true,
          });
        }
      } finally {
        endSharedInternalCleanup(scope.accountId, entry.localStrmPath);
      }
    }

    await store.markEntriesStatusByIds(
      scope.accountId,
      targets.map((t) => t.id),
      "deleted_cloud",
    );
  } catch (error) {
    console.warn(
      `[strm-runtime] 清理库整理替换旧 STRM 失败（不影响库整理）：${redactSensitiveString(error instanceof Error ? error.message : String(error), 200)}`,
    );
  }
}

/** 统一将 STRM 接口异常转换为脱敏 JSON 响应。 */
export function strmApiErrorResponse(error: unknown): Response {
  if (error instanceof LibraryApiError) {
    return Response.json({ ok: false, error: error.message }, { status: error.status });
  }
  if (error instanceof StrmRuntimeError) {
    return Response.json({ ok: false, error: error.message }, { status: error.status });
  }
  if (error instanceof OpenListError) {
    const status =
      error.code === "AUTH_FAILED"
        ? 401
        : error.code === "INVALID_URL" || error.code === "INVALID_PATH"
          ? 400
          : 502;
    return Response.json({ ok: false, error: error.message }, { status });
  }
  console.error(
    "[strm-api] unexpected error:",
    redactSensitiveString(error instanceof Error ? (error.stack ?? error.message) : String(error), 1500),
  );
  return Response.json({ ok: false, error: "STRM 服务请求暂时无法完成，请稍后重试。" }, { status: 500 });
}

/**
 * 导出供 115 生活事件增量同步复用的 STRM 内部清理防误判钩子。
 */
export function createSharedStrmCleanupHooks(accountId: string): {
  onInternalCleanupStart: (localStrmRelPath: string) => void;
  onInternalCleanupEnd: (localStrmRelPath: string) => void;
} {
  return {
    onInternalCleanupStart: (localStrmRelPath) => beginSharedInternalCleanup(accountId, localStrmRelPath),
    onInternalCleanupEnd: (localStrmRelPath) => endSharedInternalCleanup(accountId, localStrmRelPath),
  };
}

/**
 * 为指定账号组装 115 生活事件增量同步所需的 STRM 上下文。
 * 未启用 STRM、缺少 OpenList 地址、无启用映射或处于演练/演示模式时返回 null。
 */
export async function createAccountStrmSyncContext(
  accountId: string,
  options?: {
    pool?: Pool;
    store?: StrmStore;
    connectedStorageId?: string;
    strmRoot?: string;
  },
): Promise<Pan115LifeStrmContext | null> {
  if (isRehearsalMode() || isDemoMode()) {
    return null;
  }

  const pool = options?.pool ?? getLibraryPool();
  const store = options?.store ?? getStrmStore(pool);
  const settings = await store.findSettings(accountId);
  if (!settings || !settings.enabled || !settings.openlistBaseUrl.trim()) {
    return null;
  }

  const mappings = await store.listMappings(accountId, {
    enabledOnly: true,
    ...(options?.connectedStorageId ? { connectedStorageId: options.connectedStorageId } : {}),
  });
  if (mappings.length === 0) {
    return null;
  }

  const logger = createStrmLogger(accountId);
  let openlistClient: OpenListClient;
  try {
    openlistClient = await buildAccountOpenListClient(accountId, store);
  } catch (error) {
    logger.log({
      stage: "strm",
      level: "warn",
      message: `初始化 OpenList 客户端失败，本次跳过 STRM 增量同步：${redactSensitiveString(error instanceof Error ? error.message : String(error), 180)}`,
    });
    return null;
  }

  const strmRoot = options?.strmRoot ?? (await resolveConfiguredStrmRoot());
  const storePort = createPostgresStrmStorePortAdapter(store, accountId, {
    queryExecutor: pool,
  });
  const openlistPort = createStrmOpenListPortAdapter(openlistClient);
  const masterSecret = await store.resolveMasterSecret();
  const uploadQueue = getOrCreateUploadQueue(accountId, strmRoot, openlistClient, storePort, logger);
  const scraperPort = await createAccountStrmScraperPort({
    accountId,
    strmRoot,
    settings,
    masterSecret,
    store,
    uploadQueue,
    logger,
    trustVerifiedRename: true,
  });
  const cleanupHooks = createSharedStrmCleanupHooks(accountId);

  return {
    strmRoot,
    settings: toStrmEngineSettings(settings),
    mappings: mappings.map(toStrmEngineMapping),
    store,
    storePort,
    openlistPort,
    scraperPort,
    onInternalCleanupStart: cleanupHooks.onInternalCleanupStart,
    onInternalCleanupEnd: cleanupHooks.onInternalCleanupEnd,
    onFuseTrippedAlert: async (reason: string) => {
      await emitStrmAlertNotification({
        accountId,
        dedupeKey: `pan115_life_fuse:${reason}`,
        kind: "strm_delete_fuse_tripped",
        title: "115 生活事件增量删片触发防误删熔断",
        body: reason,
      });
    },
  };
}

export { redactOpenListSecrets };
