import {
  DEFAULT_XIAOYA_BASE_URL,
  DEFAULT_XIAOYA_SYNC_INTERVAL_HOURS,
  PostgresXiaoyaStore,
  XIAOYA_SYNC_STATUS_SETTING_KEY,
  createDefaultXiaoyaSyncStatus,
  createPostgresDoubanIdResolver,
  normalizeXiaoyaBaseUrl,
  parseXiaoyaSyncStatus,
  syncXiaoyaIndex,
  type XiaoyaConfig,
  type XiaoyaSyncResult,
  type XiaoyaSyncStatus,
} from "@media-track/workflow/xiaoya";
import type { MediaType } from "@media-track/workflow";
import { getLibraryDatabasePool } from "./library-database";

export const XIAOYA_ENABLED_SETTING_KEY = "xiaoya_enabled";
export const XIAOYA_BASE_URL_SETTING_KEY = "xiaoya_base_url";
export const XIAOYA_SYNC_INTERVAL_HOURS_SETTING_KEY = "xiaoya_sync_interval_hours";
export { XIAOYA_SYNC_STATUS_SETTING_KEY };

export const MIN_XIAOYA_SYNC_INTERVAL_HOURS = 1;
export const MAX_XIAOYA_SYNC_INTERVAL_HOURS = 168;

export interface XiaoyaEffectiveConfig extends XiaoyaConfig {
  dbBaseUrl: string;
  fromEnv: boolean;
}

export interface XiaoyaConfigView extends XiaoyaEffectiveConfig {
  status: XiaoyaSyncStatus;
}

export interface XiaoyaManualSyncOutcome {
  ok: boolean;
  message: string;
  status: XiaoyaSyncStatus;
  result?: XiaoyaSyncResult;
}

let inFlightXiaoyaSync: Promise<XiaoyaManualSyncOutcome> | null = null;

async function getGlobalSettingReader(): Promise<{
  getSetting(key: string): Promise<string | null>;
  setSetting(key: string, value: string): Promise<void>;
}> {
  const { getWorkflowRepository } = await import("./workflow-runtime");
  return getWorkflowRepository();
}

export function normalizeXiaoyaSyncIntervalHours(raw: unknown): number {
  const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : Number.NaN;
  if (!Number.isInteger(parsed)) {
    return DEFAULT_XIAOYA_SYNC_INTERVAL_HOURS;
  }
  return Math.max(MIN_XIAOYA_SYNC_INTERVAL_HOURS, Math.min(MAX_XIAOYA_SYNC_INTERVAL_HOURS, parsed));
}

/** 读取小雅实例级全局配置（仅读全局 `app_settings`，`XIAOYA_BASE_URL` 作环境变量回退）。 */
export async function getXiaoyaConfig(
  settings?: { getSetting(key: string): Promise<string | null> },
  env: NodeJS.ProcessEnv = process.env,
): Promise<XiaoyaEffectiveConfig> {
  const reader = settings ?? (await getGlobalSettingReader());
  const [enabledRaw, dbBaseUrlRaw, intervalRaw] = await Promise.all([
    reader.getSetting(XIAOYA_ENABLED_SETTING_KEY),
    reader.getSetting(XIAOYA_BASE_URL_SETTING_KEY),
    reader.getSetting(XIAOYA_SYNC_INTERVAL_HOURS_SETTING_KEY),
  ]);

  const enabled = enabledRaw?.trim() === "1";
  const dbBaseUrl = dbBaseUrlRaw?.trim() ?? "";
  const envBaseUrl = env.XIAOYA_BASE_URL?.trim() ?? "";
  const rawCandidate = dbBaseUrl || envBaseUrl || DEFAULT_XIAOYA_BASE_URL;
  let baseUrl = DEFAULT_XIAOYA_BASE_URL;
  try {
    baseUrl = normalizeXiaoyaBaseUrl(rawCandidate);
  } catch {
    baseUrl = DEFAULT_XIAOYA_BASE_URL;
  }

  return {
    enabled,
    baseUrl,
    dbBaseUrl,
    syncIntervalHours: normalizeXiaoyaSyncIntervalHours(intervalRaw),
    fromEnv: !dbBaseUrl && Boolean(envBaseUrl),
  };
}

/** 读取小雅最新同步状态与各文件 ETag 统计。 */
export async function getXiaoyaSyncStatus(
  settings?: { getSetting(key: string): Promise<string | null> },
): Promise<XiaoyaSyncStatus> {
  try {
    const reader = settings ?? (await getGlobalSettingReader());
    const raw = await reader.getSetting(XIAOYA_SYNC_STATUS_SETTING_KEY);
    return parseXiaoyaSyncStatus(raw);
  } catch {
    return createDefaultXiaoyaSyncStatus();
  }
}

/** 读取小雅配置与状态完整视图（供设置页与配置 API 使用）。 */
export async function getXiaoyaConfigView(
  settings?: { getSetting(key: string): Promise<string | null> },
  env: NodeJS.ProcessEnv = process.env,
): Promise<XiaoyaConfigView> {
  const reader = settings ?? (await getGlobalSettingReader());
  const [config, status] = await Promise.all([
    getXiaoyaConfig(reader, env),
    getXiaoyaSyncStatus(reader),
  ]);
  return { ...config, status };
}

/** 检查指定账号是否具备修改实例级全局配置（小雅）的站主或单用户权限。 */
export async function canAccountManageGlobalXiaoya(accountId: string): Promise<boolean> {
  const { isMultiUserEnabled, UNAUTHENTICATED_ACCOUNT_ID, getWorkflowRepository } = await import(
    "./workflow-runtime"
  );
  if (!accountId.trim() || accountId === UNAUTHENTICATED_ACCOUNT_ID) {
    return false;
  }
  if (!isMultiUserEnabled()) {
    return true;
  }
  const account = await getWorkflowRepository().getAccountById(accountId);
  return account?.isOwner ?? false;
}

/** 保存小雅实例级全局配置（仅站主或单用户模式可写）。 */
export async function saveXiaoyaConfig(input: {
  enabled: boolean;
  baseUrl: string;
  syncIntervalHours: number;
}): Promise<{ ok: true; view: XiaoyaConfigView } | { ok: false; field: string; message: string }> {
  const { resolveCurrentIsOwner } = await import("./settings-attention-server");
  if (!(await resolveCurrentIsOwner())) {
    return { ok: false, field: "xiaoya", message: "只有站主可以修改小雅离线索引库配置。" };
  }

  const trimmedUrl = input.baseUrl.trim();
  let normalizedDbUrl = "";
  if (trimmedUrl) {
    try {
      normalizedDbUrl = normalizeXiaoyaBaseUrl(trimmedUrl);
    } catch (error) {
      return {
        ok: false,
        field: "xiaoya.baseUrl",
        message: error instanceof Error ? error.message : "小雅索引地址无效。",
      };
    }
  }

  if (
    !Number.isInteger(input.syncIntervalHours) ||
    input.syncIntervalHours < MIN_XIAOYA_SYNC_INTERVAL_HOURS ||
    input.syncIntervalHours > MAX_XIAOYA_SYNC_INTERVAL_HOURS
  ) {
    return {
      ok: false,
      field: "xiaoya.syncIntervalHours",
      message: `同步间隔需为 ${MIN_XIAOYA_SYNC_INTERVAL_HOURS} 到 ${MAX_XIAOYA_SYNC_INTERVAL_HOURS} 小时之间的整数。`,
    };
  }

  const repo = await getGlobalSettingReader();
  await repo.setSetting(XIAOYA_ENABLED_SETTING_KEY, input.enabled ? "1" : "0");
  await repo.setSetting(XIAOYA_BASE_URL_SETTING_KEY, normalizedDbUrl);
  await repo.setSetting(XIAOYA_SYNC_INTERVAL_HOURS_SETTING_KEY, String(input.syncIntervalHours));

  return { ok: true, view: await getXiaoyaConfigView(repo) };
}

/** 构造复用 Web 共享连接池的 PostgresXiaoyaStore，状态统一落全局 `app_settings`。 */
export function createWebXiaoyaStore(): PostgresXiaoyaStore {
  const pool = getLibraryDatabasePool();
  return new PostgresXiaoyaStore(pool, {
    settingCallbacks: {
      readSetting: async (key) => (await getGlobalSettingReader()).getSetting(key),
      writeSetting: async (key, value) => (await getGlobalSettingReader()).setSetting(key, value),
    },
  });
}

/** 构造 TMDB -> 豆瓣 ID 容错反查器（`douban_tmdb_map` 表不存在时优雅降级返回 `[]`）。 */
export function createWebDoubanIdResolver(): (
  tmdbId: number,
  mediaType?: MediaType,
) => Promise<string[]> {
  return createPostgresDoubanIdResolver(getLibraryDatabasePool());
}

/** 立即执行一次小雅索引增量同步（演练模式禁用外网请求并返回友好提示；并发去重）。 */
export async function syncXiaoyaNow(
  options?: { requireOwner?: boolean },
): Promise<XiaoyaManualSyncOutcome> {
  if (options?.requireOwner) {
    const { resolveCurrentIsOwner } = await import("./settings-attention-server");
    if (!(await resolveCurrentIsOwner())) {
      return {
        ok: false,
        message: "只有站主可以触发小雅离线索引同步。",
        status: await getXiaoyaSyncStatus(),
      };
    }
  }

  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    return {
      ok: false,
      message: "当前处于演练模式（MEDIA_TRACK_REHEARSAL=1），已禁止执行小雅外网同步。",
      status: await getXiaoyaSyncStatus(),
    };
  }

  if (inFlightXiaoyaSync) {
    return inFlightXiaoyaSync;
  }

  inFlightXiaoyaSync = (async (): Promise<XiaoyaManualSyncOutcome> => {
    try {
      const config = await getXiaoyaConfig();
      const store = createWebXiaoyaStore();
      const result = await syncXiaoyaIndex({
        store,
        baseUrl: config.baseUrl,
        env: process.env,
      });

      if (result.skippedReason === "rehearsal_mode") {
        return {
          ok: false,
          message: "当前处于演练模式，已跳过小雅外网同步。",
          status: result.status,
          result,
        };
      }

      if (result.status.lastResult === "failed") {
        const detail = result.status.lastError || result.errors.map((e) => `${e.fileName}: ${e.message}`).join("；");
        return {
          ok: false,
          message: `小雅索引同步部分或全部失败：${detail || "未知错误"}`,
          status: result.status,
          result,
        };
      }

      if (result.status.lastResult === "not_modified") {
        return {
          ok: true,
          message: `小雅索引已是最新（挂载 ${result.status.mountCount} 条，索引 ${result.status.entryCount} 条）。`,
          status: result.status,
          result,
        };
      }

      return {
        ok: true,
        message: `小雅索引同步完成：挂载 ${result.status.mountCount} 条，索引 ${result.status.entryCount} 条。`,
        status: result.status,
        result,
      };
    } catch (error) {
      return {
        ok: false,
        message: `小雅索引同步失败：${error instanceof Error ? error.message : String(error)}`,
        status: await getXiaoyaSyncStatus(),
      };
    }
  })().finally(() => {
    inFlightXiaoyaSync = null;
  });

  return inFlightXiaoyaSync;
}
