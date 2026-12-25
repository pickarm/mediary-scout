import { createHash } from "node:crypto";
import type { Pool } from "pg";
import {
  Pan115AuthError,
  driveDisplayName,
  sendPushNotifications,
  type ConnectedStorage,
  type MediaType,
  type NotificationEvent,
  type WorkflowRepository,
} from "@media-track/workflow";
import {
  PostgresScanStore,
  type ScanConfiguration,
} from "@media-track/workflow/library";
import { refreshConfiguredMediaServers } from "@media-track/workflow/media-server-refresh";
import {
  PostgresStrmStore,
  toStrmEngineMapping,
  type StrmEngineMapping,
} from "@media-track/workflow/strm";
import {
  InMemoryPan115LifeCursorStore,
  Pan115LifeClient,
  Pan115LifeSyncCoordinator,
  PostgresPan115LifeCursorStore,
  isPan115LifeRateLimitError,
  type Pan115LifeClientOptions,
  type Pan115LifeCursorStore,
  type Pan115LifeLibraryContext,
  type Pan115LifeLibraryScanLedgerRow,
  type Pan115LifeResolvedMetadata,
  type Pan115LifeStrmContext,
  type Pan115LifeSyncDeps,
  type Pan115LifeWatchedRoots,
} from "@media-track/workflow/pan115-life";
import {
  DEFAULT_PAN115_LIFE_DEBOUNCE_SECONDS,
  DEFAULT_PAN115_LIFE_POLL_SECONDS,
  MAX_PAN115_LIFE_DEBOUNCE_SECONDS,
  MAX_PAN115_LIFE_POLL_SECONDS,
  MIN_PAN115_LIFE_DEBOUNCE_SECONDS,
  MIN_PAN115_LIFE_POLL_SECONDS,
  clampPan115LifeDebounceSeconds,
  clampPan115LifePollSeconds,
  formatPan115LifeStatusLabel,
  sanitizePan115LifeErrorMessage,
  type Pan115LifeCursorRecord,
  type Pan115LifeCursorView,
  type Pan115LifeOverviewItem,
} from "@media-track/workflow/pan115-life-config";
import { isDemoMode } from "./demo-mode";
import { redactSensitiveString } from "./system-log-redact";
import { isUpdateHoldActive } from "./update-hold";

export class Pan115LifeRuntimeError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "Pan115LifeRuntimeError";
    this.status = status;
  }
}

export interface Pan115LifeRuntimeDeps {
  cursorStore?: Pan115LifeCursorStore;
  pool?: Pool | null;
  repository?: Pick<
    WorkflowRepository,
    | "listConnectedStorages"
    | "setConnectedStorageStatus"
    | "appendStandaloneNotification"
    | "getAccountSetting"
    | "getSetting"
  >;
  createClient?: (options: Pan115LifeClientOptions) => Pick<
    Pan115LifeClient,
    "ensureLifeCalendarEnabled" | "pullEvents" | "getDirectoryAncestors"
  >;
  watchedRoots?: Pan115LifeWatchedRoots;
  strmContext?: Pan115LifeStrmContext | null;
  libraryContext?: Pan115LifeLibraryContext | null;
  refreshMediaServers?: (embyPaths: readonly string[]) => Promise<void>;
  now?: () => Date;
}

interface Pan115LifeRuntimeGlobalState {
  cursorStore: Pan115LifeCursorStore | null;
  cursorStorePool: Pool | null;
  inMemoryFallbackStore: InMemoryPan115LifeCursorStore | null;
  coordinator: Pan115LifeSyncCoordinator;
  inFlightLocks: Map<string, Promise<void>>;
  activePollSingleflight: Map<
    string,
    Promise<{ ok: boolean; message: string; item: Pan115LifeOverviewItem }>
  >;
  lastAutoPollAttemptAtMs: Map<string, number>;
  alertDedupe: Map<string, number>;
}

const RUNTIME_GLOBAL_KEY = "__mediaryPan115LifeRuntimeState_v1" as const;

function getRuntimeState(): Pan115LifeRuntimeGlobalState {
  const host = globalThis as typeof globalThis & {
    [RUNTIME_GLOBAL_KEY]?: Pan115LifeRuntimeGlobalState;
  };
  if (!host[RUNTIME_GLOBAL_KEY]) {
    host[RUNTIME_GLOBAL_KEY] = {
      cursorStore: null,
      cursorStorePool: null,
      inMemoryFallbackStore: null,
      coordinator: new Pan115LifeSyncCoordinator(),
      inFlightLocks: new Map(),
      activePollSingleflight: new Map(),
      lastAutoPollAttemptAtMs: new Map(),
      alertDedupe: new Map(),
    };
  }
  return host[RUNTIME_GLOBAL_KEY]!;
}

/** 仅供单元测试复位进程内状态与游标缓存。 */
export function __resetPan115LifeRuntimeForTests(): void {
  const state = getRuntimeState();
  state.cursorStore = null;
  state.cursorStorePool = null;
  state.inMemoryFallbackStore = null;
  state.coordinator = new Pan115LifeSyncCoordinator();
  state.inFlightLocks.clear();
  state.activePollSingleflight.clear();
  state.lastAutoPollAttemptAtMs.clear();
  state.alertDedupe.clear();
}

function isRehearsalEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEDIA_TRACK_REHEARSAL === "1";
}

function isAutoPollDisabledEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEDIA_TRACK_PAN115_LIFE_AUTO_POLL === "0";
}

async function getPoolSafe(deps?: Pan115LifeRuntimeDeps): Promise<Pool | null> {
  if (deps?.pool !== undefined) {
    return deps.pool;
  }
  if (!process.env.MEDIA_TRACK_POSTGRES_URL?.trim()) {
    return null;
  }
  try {
    const { getLibraryDatabasePool } = await import("./library-database");
    return getLibraryDatabasePool();
  } catch {
    return null;
  }
}

async function getCursorStore(deps?: Pan115LifeRuntimeDeps): Promise<Pan115LifeCursorStore> {
  if (deps?.cursorStore) {
    await deps.cursorStore.ensureSchema();
    return deps.cursorStore;
  }
  const pool = await getPoolSafe(deps);
  const state = getRuntimeState();
  if (pool) {
    if (!state.cursorStore || state.cursorStorePool !== pool) {
      state.cursorStore = new PostgresPan115LifeCursorStore(pool);
      state.cursorStorePool = pool;
    }
    await state.cursorStore.ensureSchema();
    return state.cursorStore;
  }
  if (!state.inMemoryFallbackStore) {
    state.inMemoryFallbackStore = new InMemoryPan115LifeCursorStore();
  }
  await state.inMemoryFallbackStore.ensureSchema();
  return state.inMemoryFallbackStore;
}

async function getRepo(deps?: Pan115LifeRuntimeDeps) {
  if (deps?.repository) {
    return deps.repository;
  }
  const { getWorkflowRepository } = await import("./workflow-runtime");
  return getWorkflowRepository();
}

/**
 * 仅从 `connected_storages` 行 `payload.cookie` 读取 115 Cookie，
 * 严禁回退 `process.env.PAN115_COOKIE`。
 */
function extractPan115CookieFromPayload(payload: unknown): string {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return "";
  }
  const raw = (payload as Record<string, unknown>).cookie;
  return typeof raw === "string" ? raw.trim() : "";
}

function isValidNonRootId(raw: string | null | undefined): raw is string {
  const trimmed = (raw ?? "").trim();
  return trimmed.length > 0 && trimmed !== "0";
}

function toCursorView(
  connectedStorageId: string,
  record: Pan115LifeCursorRecord | null,
  nowIso: string,
): Pan115LifeCursorView {
  if (!record) {
    const base: Omit<Pan115LifeCursorView, "statusLabel"> = {
      connectedStorageId,
      enabled: false,
      pollIntervalSeconds: DEFAULT_PAN115_LIFE_POLL_SECONDS,
      debounceSeconds: DEFAULT_PAN115_LIFE_DEBOUNCE_SECONDS,
      lastEventId: null,
      lastEventTime: 0,
      consecutive405Count: 0,
      cooldownUntil: null,
      circuitState: "closed",
      lastError: null,
      lastErrorCode: null,
      lastPolledAt: null,
      lastSuccessAt: null,
      lastEventCount: 0,
      updatedAt: nowIso,
    };
    return {
      ...base,
      statusLabel: formatPan115LifeStatusLabel(base),
    };
  }

  const base: Omit<Pan115LifeCursorView, "statusLabel"> = {
    connectedStorageId: record.connectedStorageId,
    enabled: record.enabled,
    pollIntervalSeconds: record.pollIntervalSeconds,
    debounceSeconds: record.debounceSeconds,
    lastEventId: record.lastEventId,
    lastEventTime: record.lastEventTime,
    consecutive405Count: record.consecutive405Count,
    cooldownUntil: record.cooldownUntil,
    circuitState: record.circuitState,
    lastError: record.lastError,
    lastErrorCode: record.lastErrorCode,
    lastPolledAt: record.lastPolledAt,
    lastSuccessAt: record.lastSuccessAt,
    lastEventCount: record.lastEventCount,
    updatedAt: record.updatedAt,
  };
  return {
    ...base,
    statusLabel: formatPan115LifeStatusLabel(base),
  };
}

/**
 * 115 账号重绑恢复 `active` 时自动重置 `auth_failed` 为 `closed`（保持 `enabled = false`）。
 */
async function syncAuthRecoveryIfRebound(
  cursorStore: Pan115LifeCursorStore,
  storage: ConnectedStorage,
  existing: Pan115LifeCursorRecord | null,
  nowIso: string,
): Promise<Pan115LifeCursorRecord | null> {
  if (
    existing &&
    existing.circuitState === "auth_failed" &&
    storage.status === "active" &&
    extractPan115CookieFromPayload(storage.payload).length > 0
  ) {
    const reset = await cursorStore.resetCircuit(storage.accountId, storage.id, nowIso);
    return reset ?? existing;
  }
  return existing;
}

async function assertOwnedPan115Storage(
  accountId: string,
  connectedStorageId: string,
  deps?: Pan115LifeRuntimeDeps,
): Promise<ConnectedStorage> {
  const cleanId = connectedStorageId.trim();
  if (!cleanId) {
    throw new Pan115LifeRuntimeError(400, "请指定有效的 115 网盘连接标识。");
  }
  const repo = await getRepo(deps);
  const storages = await repo.listConnectedStorages(accountId);
  const found = storages.find(
    (s) => s.id === cleanId && s.accountId === accountId && s.provider === "pan115",
  );
  if (!found) {
    throw new Pan115LifeRuntimeError(404, "找不到指定的 115 网盘连接，请刷新后重试。");
  }
  return found;
}

async function loadWatchedRootsForStorage(
  accountId: string,
  storage: ConnectedStorage,
  deps?: Pan115LifeRuntimeDeps,
): Promise<Pan115LifeWatchedRoots> {
  if (deps?.watchedRoots) {
    return deps.watchedRoots;
  }

  const pool = await getPoolSafe(deps);
  let strmMappings: StrmEngineMapping[] = [];
  let scanConfigs: ScanConfiguration[] = [];

  if (pool) {
    try {
      const strmStore = new PostgresStrmStore(pool);
      const rawMappings = await strmStore.listMappings(accountId, {
        enabledOnly: true,
        connectedStorageId: storage.id,
      });
      strmMappings = rawMappings
        .map(toStrmEngineMapping)
        .filter((m) => isValidNonRootId(m.remoteRootId) || (m.remoteRootPath ?? "").trim().length > 0);
    } catch {
      strmMappings = [];
    }

    try {
      const scanStore = new PostgresScanStore(pool);
      scanConfigs = await scanStore.listConfigurations(
        { accountId, connectedStorageId: storage.id },
        100,
      );
    } catch {
      scanConfigs = [];
    }
  }

  const acquisitionTargetSet = new Set<string>();
  for (const cfg of scanConfigs) {
    if (isValidNonRootId(cfg.movieTargetDirectoryId)) {
      acquisitionTargetSet.add(cfg.movieTargetDirectoryId.trim());
    }
    if (isValidNonRootId(cfg.tvTargetDirectoryId)) {
      acquisitionTargetSet.add(cfg.tvTargetDirectoryId.trim());
    }
  }
  if (isValidNonRootId(storage.moviesCid)) {
    acquisitionTargetSet.add(storage.moviesCid.trim());
  }
  if (isValidNonRootId(storage.tvCid)) {
    acquisitionTargetSet.add(storage.tvCid.trim());
  }
  if (isValidNonRootId(storage.animeCid)) {
    acquisitionTargetSet.add(storage.animeCid.trim());
  }

  return {
    strmMappings,
    scanConfigs,
    acquisitionTargetRootIds: [...acquisitionTargetSet],
  };
}

function countWatchedSummary(roots: Pan115LifeWatchedRoots): Pan115LifeOverviewItem["watchedSummary"] {
  const strmMappingCount = roots.strmMappings.filter((m) => m.enabled).length;
  const scanRootIds = new Set<string>();
  for (const cfg of roots.scanConfigs) {
    for (const root of cfg.sourceRoots) {
      if (isValidNonRootId(root.directoryId)) {
        scanRootIds.add(root.directoryId.trim());
      }
    }
  }
  const acquisitionTargetCount = new Set(
    roots.acquisitionTargetRootIds.filter((id) => isValidNonRootId(id)),
  ).size;

  return {
    strmMappingCount,
    scanRootCount: scanRootIds.size,
    acquisitionTargetCount,
  };
}

async function buildOverviewItem(
  accountId: string,
  storage: ConnectedStorage,
  cursor: Pan115LifeCursorRecord | null,
  nowIso: string,
  deps?: Pan115LifeRuntimeDeps,
): Promise<Pan115LifeOverviewItem> {
  const watchedRoots = await loadWatchedRootsForStorage(accountId, storage, deps);
  return {
    connectedStorageId: storage.id,
    storageLabel: driveDisplayName(storage),
    storageStatus: storage.status,
    cursor: toCursorView(storage.id, cursor, nowIso),
    watchedSummary: countWatchedSummary(watchedRoots),
  };
}

function buildLockKeysForStorage(storage: ConnectedStorage): string[] {
  const keys = [`storage:${storage.id}`];
  const uid = storage.providerUid.trim();
  if (uid && uid !== "pan115_default") {
    keys.push(`uid:${uid}`);
  }
  return keys;
}

function isLockBusy(lockKeys: readonly string[]): boolean {
  const state = getRuntimeState();
  return lockKeys.some((key) => state.inFlightLocks.has(key));
}

async function withStorageExclusiveLock<T>(
  lockKeys: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  const state = getRuntimeState();
  // 等待冲突键上正在运行的任务完成，确保绝不并发打 115 接口
  while (true) {
    const blocking = lockKeys
      .map((k) => state.inFlightLocks.get(k))
      .filter((p): p is Promise<void> => p !== undefined);
    if (blocking.length === 0) break;
    await Promise.allSettled(blocking);
  }

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  for (const key of lockKeys) {
    state.inFlightLocks.set(key, gate);
  }
  try {
    return await fn();
  } finally {
    for (const key of lockKeys) {
      if (state.inFlightLocks.get(key) === gate) {
        state.inFlightLocks.delete(key);
      }
    }
    release();
  }
}

async function emitLifeAlertNotification(
  input: {
    accountId: string;
    dedupeKey: string;
    kind: string;
    title: string;
    body: string;
  },
  deps?: Pan115LifeRuntimeDeps,
): Promise<void> {
  const state = getRuntimeState();
  const nowMs = Date.now();
  const prevMs = state.alertDedupe.get(input.dedupeKey);
  if (prevMs !== undefined && nowMs - prevMs < 10 * 60 * 1000) {
    return;
  }
  state.alertDedupe.set(input.dedupeKey, nowMs);
  if (state.alertDedupe.size > 500) {
    const oldest = state.alertDedupe.keys().next().value;
    if (oldest) state.alertDedupe.delete(oldest);
  }

  try {
    const repo = await getRepo(deps);
    const bucket = Math.floor(nowMs / (10 * 60 * 1000));
    const notification: NotificationEvent = {
      id: `pan115life_${createHash("sha256").update(`${input.accountId}:${input.dedupeKey}:${bucket}`).digest("hex").slice(0, 18)}`,
      workflowRunId: `pan115life_${input.accountId}`,
      kind: input.kind,
      title: input.title,
      body: input.body,
      createdAt: new Date(nowMs).toISOString(),
      trigger: "scheduled",
      accountId: input.accountId,
    };
    if (repo.appendStandaloneNotification) {
      await repo.appendStandaloneNotification({
        accountId: input.accountId,
        notification,
      });
    }
    if (!deps?.repository) {
      const { getAccountScopedSettings } = await import("./workflow-runtime");
      const { sendMessagingNotifications } = await import("./messaging/proactive-notify");
      const settings = getAccountScopedSettings(input.accountId);
      await Promise.allSettled([
        sendPushNotifications({ repository: settings, notification }),
        sendMessagingNotifications({
          accountId: input.accountId,
          title: input.title,
          text: input.body,
        }),
      ]);
    }
  } catch (error) {
    console.warn(
      `[pan115-life] 发送告警通知失败（${input.accountId}）：${redactSensitiveString(error instanceof Error ? error.message : String(error), 200)}`,
    );
  }
}

async function buildLibraryContext(
  accountId: string,
  storage: ConnectedStorage,
  scanConfigs: readonly ScanConfiguration[],
  deps?: Pan115LifeRuntimeDeps,
): Promise<Pan115LifeLibraryContext | null> {
  if (deps?.libraryContext !== undefined) {
    return deps.libraryContext;
  }
  const pool = await getPoolSafe(deps);
  if (!pool) {
    return null;
  }
  const scanStore = new PostgresScanStore(pool);

  return {
    scanStore,
    configurations: scanConfigs,
    resolveMetadataByFileId: async (fileId: string): Promise<Pan115LifeResolvedMetadata | null> => {
      if (!fileId.trim()) return null;
      const orgRes = await pool
        .query<{ organized_relative_path: string; identity: unknown }>(
          `SELECT organized_relative_path, identity
             FROM library_organized_index
            WHERE account_id = $1 AND connected_storage_id = $2 AND file_id = $3 AND drift_status <> 'drifted'
            LIMIT 1`,
          [accountId, storage.id, fileId],
        )
        .catch(() => ({ rows: [] as Array<{ organized_relative_path: string; identity: unknown }> }));

      const orgRow = orgRes.rows[0];
      if (orgRow && orgRow.identity && typeof orgRow.identity === "object" && !Array.isArray(orgRow.identity)) {
        const idObj = orgRow.identity as Record<string, unknown>;
        const tmdbId = typeof idObj.tmdbId === "number" ? idObj.tmdbId : null;
        const rawType = typeof idObj.mediaType === "string" ? idObj.mediaType : null;
        const mediaType: MediaType | null =
          rawType === "movie" ? "movie" : rawType === "tv" || rawType === "anime" ? "tv" : null;
        const seasonNumber = typeof idObj.season === "number" ? idObj.season : null;
        const episodeCodes: string[] = [];
        if (typeof idObj.episodeCode === "string" && idObj.episodeCode.trim()) {
          episodeCodes.push(idObj.episodeCode.trim());
        } else if (typeof idObj.episode === "number" && Number.isFinite(idObj.episode)) {
          episodeCodes.push(`E${String(Math.trunc(idObj.episode)).padStart(2, "0")}`);
        }
        return {
          tmdbId,
          mediaType,
          title: typeof idObj.title === "string" ? idObj.title : null,
          year: typeof idObj.year === "number" ? idObj.year : null,
          seasonNumber,
          episodeCodes,
        };
      }

      const acqRes = await pool
        .query<{ media_type: MediaType; tmdb_id: number; episode_codes: unknown }>(
          `SELECT media_type, tmdb_id, episode_codes
             FROM library_acquisition_naming_files
            WHERE account_id = $1 AND connected_storage_id = $2 AND file_id = $3 AND kind = 'video' AND status = 'verified'
            ORDER BY updated_at DESC
            LIMIT 1`,
          [accountId, storage.id, fileId],
        )
        .catch(() => ({
          rows: [] as Array<{ media_type: MediaType; tmdb_id: number; episode_codes: unknown }>,
        }));

      const acqRow = acqRes.rows[0];
      if (!acqRow) return null;
      const episodeCodes = Array.isArray(acqRow.episode_codes)
        ? acqRow.episode_codes.filter((c): c is string => typeof c === "string")
        : [];
      let seasonNumber: number | null = null;
      for (const code of episodeCodes) {
        const m = /^S(\d+)E\d+/i.exec(code);
        if (m?.[1]) {
          seasonNumber = Number.parseInt(m[1], 10);
          break;
        }
      }
      return {
        tmdbId: Number(acqRow.tmdb_id) || null,
        mediaType: acqRow.media_type === "movie" ? "movie" : "tv",
        title: null,
        year: null,
        seasonNumber,
        episodeCodes,
      };
    },
    findScanFileById: async (fileId: string): Promise<Pan115LifeLibraryScanLedgerRow | null> => {
      if (!fileId.trim()) return null;
      const res = await pool
        .query<{ file_id: string; parent_directory_id: string; path: string }>(
          `SELECT file_id, parent_directory_id, path
             FROM library_scan_files
            WHERE account_id = $1 AND connected_storage_id = $2 AND file_id = $3
            LIMIT 1`,
          [accountId, storage.id, fileId],
        )
        .catch(() => ({
          rows: [] as Array<{ file_id: string; parent_directory_id: string; path: string }>,
        }));
      const row = res.rows[0];
      if (!row) return null;
      return {
        fileId: row.file_id,
        parentDirectoryId: row.parent_directory_id,
        path: row.path,
      };
    },
    hasFileInScanLedger: async (fileId: string): Promise<boolean> => {
      if (!fileId.trim()) return false;
      const res = await pool
        .query(
          `SELECT 1 FROM library_scan_files
            WHERE account_id = $1 AND connected_storage_id = $2 AND file_id = $3
            LIMIT 1`,
          [accountId, storage.id, fileId],
        )
        .catch(() => ({ rowCount: 0 }));
      return (res.rowCount ?? 0) > 0;
    },
    onPartialScanQueued: (taskIds) => {
      console.log(
        `[pan115-life] 账号 ${accountId} 网盘 ${storage.id} 已触发局部增量扫描任务：${taskIds.join("、")}`,
      );
    },
  };
}

async function buildStrmContextForStorage(
  accountId: string,
  storage: ConnectedStorage,
  deps?: Pan115LifeRuntimeDeps,
): Promise<Pan115LifeStrmContext | null> {
  if (deps?.strmContext !== undefined) {
    return deps.strmContext;
  }
  const pool = await getPoolSafe(deps);
  if (!pool) {
    return null;
  }
  const { createAccountStrmSyncContext } = await import("./strm-runtime");
  return createAccountStrmSyncContext(accountId, {
    pool,
    connectedStorageId: storage.id,
  });
}

async function buildRefreshMediaServersFn(
  accountId: string,
  deps?: Pan115LifeRuntimeDeps,
): Promise<((embyPaths: readonly string[]) => Promise<void>) | undefined> {
  if (deps?.refreshMediaServers) {
    return deps.refreshMediaServers;
  }
  if (deps?.repository) {
    return undefined;
  }
  return async (embyPaths: readonly string[]) => {
    const uniquePaths = [...new Set(embyPaths.map((p) => p.trim()).filter(Boolean))];
    if (uniquePaths.length === 0) return;
    const { getAccountScopedSettings } = await import("./workflow-runtime");
    const summary = await refreshConfiguredMediaServers({
      repository: getAccountScopedSettings(accountId),
      items: [{ titleName: "115 生活事件增量同步", embyPaths: uniquePaths }],
      delayMs: 0,
    });
    for (const fail of summary.failures) {
      console.warn(`[pan115-life] 媒体服务器刷新失败（${fail.server}）：${fail.error}`);
    }
  };
}

async function handlePollException(input: {
  error: unknown;
  accountId: string;
  storage: ConnectedStorage;
  cookie: string;
  cursorStore: Pan115LifeCursorStore;
  nowIso: string;
  deps?: Pan115LifeRuntimeDeps;
}): Promise<{ kind: "auth" | "rate_limit" | "other"; message: string }> {
  const { error, accountId, storage, cookie, cursorStore, nowIso, deps } = input;
  const rawMessage = error instanceof Error ? error.message : String(error);
  const safeMessage = sanitizePan115LifeErrorMessage(rawMessage, [cookie]);

  if (error instanceof Pan115AuthError) {
    await cursorStore.recordAuthFailure(accountId, storage.id, {
      errorMessage: safeMessage,
      errorCode: String(error.errno ?? "990001"),
      nowIso,
    });
    const repo = await getRepo(deps);
    await repo
      .setConnectedStorageStatus(storage.id, "frozen", safeMessage, nowIso)
      .catch(() => undefined);
    await emitLifeAlertNotification(
      {
        accountId,
        dedupeKey: `pan115_life_auth:${storage.id}`,
        kind: "pan115_life_auth_failed",
        title: "115 登录态失效，生活事件同步已停止",
        body: `网盘「${driveDisplayName(storage)}」Cookie 已失效，请前往「设置 → 网盘连接」重新扫码绑定 115。`,
      },
      deps,
    );
    return {
      kind: "auth",
      message: "115 Cookie 已失效（990001），已暂停生活事件同步并冻结该网盘连接，请重新扫码绑定。",
    };
  }

  if (isPan115LifeRateLimitError(error)) {
    const updated = await cursorStore.recordRateLimitFailure(accountId, storage.id, {
      errorMessage: safeMessage,
      errorCode: String(error.status || 405),
      nowIso,
    });
    if (updated.circuitState === "paused") {
      await emitLifeAlertNotification(
        {
          accountId,
          dedupeKey: `pan115_life_paused:${storage.id}`,
          kind: "pan115_life_circuit_paused",
          title: "115 生活事件连续触发风控，已自动暂停",
          body: `网盘「${driveDisplayName(storage)}」连续 ${updated.consecutive405Count} 次触发 405/限流保护，已自动关闭轮询，请在确认风控解除后手动恢复。`,
        },
        deps,
      );
      return {
        kind: "rate_limit",
        message: `触发 115 风控限流并已累计 ${updated.consecutive405Count} 次，已自动暂停同步，请稍后手动恢复。`,
      };
    }
    return {
      kind: "rate_limit",
      message: `触发 115 接口限流保护，已进入退避冷却（第 ${updated.consecutive405Count} 次）：${safeMessage}`,
    };
  }

  return {
    kind: "other",
    message: `同步失败：${safeMessage}`,
  };
}

function createClientForCookie(
  cookie: string,
  deps?: Pan115LifeRuntimeDeps,
): Pick<Pan115LifeClient, "ensureLifeCalendarEnabled" | "pullEvents" | "getDirectoryAncestors"> {
  if (deps?.createClient) {
    return deps.createClient({ cookie });
  }
  return new Pan115LifeClient({ cookie });
}

function resolvePullCursorWatermark(
  accountId: string,
  storageId: string,
  cursor: Pan115LifeCursorRecord | null,
): { lastEventId: string | null; lastEventTime: number } {
  const coordinator = getRuntimeState().coordinator;
  const pending = coordinator.getPendingHighWaterCursor(accountId, storageId);
  if (!pending) {
    return {
      lastEventId: cursor?.lastEventId ?? null,
      lastEventTime: cursor?.lastEventTime ?? 0,
    };
  }
  return {
    lastEventId: pending.lastEventId ?? cursor?.lastEventId ?? null,
    lastEventTime: Math.max(pending.lastEventTime, cursor?.lastEventTime ?? 0),
  };
}

/**
 * 读取当前账号下全部 115 网盘的生活事件同步总览（严格按账号隔离，绝不返回 Cookie）。
 */
export async function getPan115LifeOverviewForAccount(
  accountId: string,
  deps?: Pan115LifeRuntimeDeps,
): Promise<{
  items: Pan115LifeOverviewItem[];
  rehearsalMode: boolean;
  autoPollDisabled: boolean;
}> {
  const nowDate = deps?.now ? deps.now() : new Date();
  const nowIso = nowDate.toISOString();
  const [repo, cursorStore] = await Promise.all([getRepo(deps), getCursorStore(deps)]);
  const [allStorages, existingCursors] = await Promise.all([
    repo.listConnectedStorages(accountId),
    cursorStore.listCursorsByAccount(accountId),
  ]);

  const pan115Storages = allStorages.filter(
    (s) => s.accountId === accountId && s.provider === "pan115",
  );
  const cursorByStorageId = new Map(existingCursors.map((c) => [c.connectedStorageId, c]));

  const items: Pan115LifeOverviewItem[] = [];
  for (const storage of pan115Storages) {
    const rawCursor = cursorByStorageId.get(storage.id) ?? null;
    const syncedCursor = await syncAuthRecoveryIfRebound(cursorStore, storage, rawCursor, nowIso);
    items.push(await buildOverviewItem(accountId, storage, syncedCursor, nowIso, deps));
  }

  return {
    items,
    rehearsalMode: isRehearsalEnv(),
    autoPollDisabled: isAutoPollDisabledEnv(),
  };
}

/**
 * 保存指定 115 网盘的生活事件同步配置（强制校验归属与参数区间）。
 */
export async function savePan115LifeSettingsForAccount(
  accountId: string,
  input: {
    connectedStorageId: string;
    enabled?: boolean;
    pollIntervalSeconds?: number;
    debounceSeconds?: number;
  },
  deps?: Pan115LifeRuntimeDeps,
): Promise<Pan115LifeOverviewItem> {
  if (isDemoMode()) {
    throw new Pan115LifeRuntimeError(403, "演示模式禁止修改 115 生活事件同步配置。");
  }
  if (isRehearsalEnv()) {
    throw new Pan115LifeRuntimeError(403, "演练模式（MEDIA_TRACK_REHEARSAL=1）禁止修改 115 生活事件同步配置。");
  }
  if (typeof input.connectedStorageId !== "string" || !input.connectedStorageId.trim()) {
    throw new Pan115LifeRuntimeError(400, "缺少有效的 115 网盘连接标识。");
  }
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    throw new Pan115LifeRuntimeError(400, "enabled 必须为布尔值。");
  }
  if (
    input.pollIntervalSeconds !== undefined &&
    (typeof input.pollIntervalSeconds !== "number" ||
      !Number.isInteger(input.pollIntervalSeconds) ||
      input.pollIntervalSeconds < MIN_PAN115_LIFE_POLL_SECONDS ||
      input.pollIntervalSeconds > MAX_PAN115_LIFE_POLL_SECONDS)
  ) {
    throw new Pan115LifeRuntimeError(
      400,
      `轮询间隔必须为 ${MIN_PAN115_LIFE_POLL_SECONDS}~${MAX_PAN115_LIFE_POLL_SECONDS} 秒之间的整数。`,
    );
  }
  if (
    input.debounceSeconds !== undefined &&
    (typeof input.debounceSeconds !== "number" ||
      !Number.isInteger(input.debounceSeconds) ||
      input.debounceSeconds < MIN_PAN115_LIFE_DEBOUNCE_SECONDS ||
      input.debounceSeconds > MAX_PAN115_LIFE_DEBOUNCE_SECONDS)
  ) {
    throw new Pan115LifeRuntimeError(
      400,
      `防抖合并窗口必须为 ${MIN_PAN115_LIFE_DEBOUNCE_SECONDS}~${MAX_PAN115_LIFE_DEBOUNCE_SECONDS} 秒之间的整数。`,
    );
  }

  const nowDate = deps?.now ? deps.now() : new Date();
  const nowIso = nowDate.toISOString();
  const storage = await assertOwnedPan115Storage(accountId, input.connectedStorageId, deps);
  const cursorStore = await getCursorStore(deps);
  const existing = await cursorStore.getCursor(accountId, storage.id);
  await syncAuthRecoveryIfRebound(cursorStore, storage, existing, nowIso);

  if (input.enabled === true) {
    if (storage.status !== "active" || !extractPan115CookieFromPayload(storage.payload)) {
      throw new Pan115LifeRuntimeError(
        400,
        "该 115 网盘连接已冻结或缺少有效 Cookie，请先重新扫码绑定 115 后再开启同步。",
      );
    }
  }

  const saved = await cursorStore.upsertSettings(accountId, storage.id, {
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.pollIntervalSeconds !== undefined
      ? { pollIntervalSeconds: clampPan115LifePollSeconds(input.pollIntervalSeconds) }
      : {}),
    ...(input.debounceSeconds !== undefined
      ? { debounceSeconds: clampPan115LifeDebounceSeconds(input.debounceSeconds) }
      : {}),
    nowIso,
  });

  if (input.enabled === true) {
    getRuntimeState().lastAutoPollAttemptAtMs.delete(storage.id);
  }

  return buildOverviewItem(accountId, storage, saved, nowIso, deps);
}

/**
 * 立即执行一次 115 生活事件拉取与三端增量刷新（进程内同账号/同 UID 严格单飞互斥）。
 */
export async function triggerPan115LifePollNow(
  accountId: string,
  input: { connectedStorageId: string; enableCalendarFirst?: boolean },
  deps?: Pan115LifeRuntimeDeps,
): Promise<{ ok: boolean; message: string; item: Pan115LifeOverviewItem }> {
  if (isDemoMode()) {
    throw new Pan115LifeRuntimeError(403, "演示模式禁止执行 115 生活事件外网同步。");
  }
  if (isRehearsalEnv()) {
    throw new Pan115LifeRuntimeError(403, "演练模式（MEDIA_TRACK_REHEARSAL=1）禁止执行 115 生活事件外网同步。");
  }

  const storage = await assertOwnedPan115Storage(accountId, input.connectedStorageId, deps);
  const nowDate = deps?.now ? deps.now() : new Date();
  const nowIso = nowDate.toISOString();
  const cursorStore = await getCursorStore(deps);
  const existingCursor = await cursorStore.getCursor(accountId, storage.id);
  const syncedCursor = await syncAuthRecoveryIfRebound(cursorStore, storage, existingCursor, nowIso);

  const cookie = extractPan115CookieFromPayload(storage.payload);
  if (storage.status !== "active" || !cookie) {
    throw new Pan115LifeRuntimeError(
      400,
      "该 115 网盘连接已冻结或缺少有效 Cookie，请先重新扫码绑定 115。",
    );
  }

  const state = getRuntimeState();
  const singleflightKey = `${accountId}::${storage.id}::${input.enableCalendarFirst ? "cal" : "poll"}`;
  const existingInFlight = state.activePollSingleflight.get(singleflightKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const lockKeys = buildLockKeysForStorage(storage);
  const task = withStorageExclusiveLock(lockKeys, async () => {
    const client = createClientForCookie(cookie, deps);
    const coordinator = state.coordinator;
    const latestCursor =
      (await cursorStore.getCursor(accountId, storage.id)) ?? syncedCursor;

    try {
      if (input.enableCalendarFirst) {
        const calRes = await client.ensureLifeCalendarEnabled();
        if (!calRes.ok) {
          const item = await buildOverviewItem(
            accountId,
            storage,
            await cursorStore.getCursor(accountId, storage.id),
            nowIso,
            deps,
          );
          return {
            ok: false,
            message: `开启 115 生活记录开关未成功：${calRes.message}`,
            item,
          };
        }
      }

      const watermark = resolvePullCursorWatermark(accountId, storage.id, latestCursor);
      const pullResult = await client.pullEvents({
        lastEventId: watermark.lastEventId,
        lastEventTime: watermark.lastEventTime,
      });

      const watchedRoots = await loadWatchedRootsForStorage(accountId, storage, deps);
      const [strmContext, libraryContext, refreshMediaServers] = await Promise.all([
        buildStrmContextForStorage(accountId, storage, deps),
        buildLibraryContext(accountId, storage, watchedRoots.scanConfigs, deps),
        buildRefreshMediaServersFn(accountId, deps),
      ]);

      const syncDeps: Pan115LifeSyncDeps = {
        accountId,
        connectedStorageId: storage.id,
        client,
        watchedRoots,
        strm: strmContext,
        library: libraryContext,
        ...(refreshMediaServers ? { refreshMediaServers } : {}),
        ...(deps?.now ? { now: deps.now } : {}),
      };

      await coordinator.enqueuePollResult({
        deps: syncDeps,
        pullResult,
        cursorStore,
        debounceSeconds: latestCursor?.debounceSeconds ?? DEFAULT_PAN115_LIFE_DEBOUNCE_SECONDS,
      });

      const flushed = await coordinator.flushForStorage(
        accountId,
        storage.id,
        deps?.now ? deps.now() : new Date(),
      );
      const finalCursor = await cursorStore.getCursor(accountId, storage.id);
      const item = await buildOverviewItem(accountId, storage, finalCursor, nowIso, deps);

      if (pullResult.baselineOnly) {
        return {
          ok: true,
          message: "已锚定当前最新生活事件水位（首次开启不回溯历史），后续变更将准实时增量同步。",
          item,
        };
      }

      const ownFlushed = flushed.filter(
        (f) => f.accountId === accountId && f.connectedStorageId === storage.id,
      );
      if (ownFlushed.length > 0) {
        const totals = ownFlushed.reduce(
          (acc, cur) => ({
            events: acc.events + cur.outcome.processedEvents,
            written: acc.written + cur.outcome.strmWrittenCount,
            cleaned: acc.cleaned + cur.outcome.strmCleanedCount,
            scans: acc.scans + cur.outcome.queuedScanTaskIds.length,
          }),
          { events: 0, written: 0, cleaned: 0, scans: 0 },
        );
        return {
          ok: true,
          message: `同步完成：处理 ${totals.events} 条有效变更（写入 STRM ${totals.written} 条，清理 ${totals.cleaned} 条，触发局部扫描 ${totals.scans} 个）。`,
          item,
        };
      }

      return {
        ok: true,
        message: "检查完成：当前暂无需要同步的媒体目录变动。",
        item,
      };
    } catch (error) {
      const handled = await handlePollException({
        error,
        accountId,
        storage,
        cookie,
        cursorStore,
        nowIso,
        ...(deps ? { deps } : {}),
      });
      const updatedCursor = await cursorStore.getCursor(accountId, storage.id);
      const item = await buildOverviewItem(accountId, storage, updatedCursor, nowIso, deps);
      return {
        ok: false,
        message: handled.message,
        item,
      };
    }
  }).finally(() => {
    if (state.activePollSingleflight.get(singleflightKey) === task) {
      state.activePollSingleflight.delete(singleflightKey);
    }
  });

  state.activePollSingleflight.set(singleflightKey, task);
  return task;
}

/**
 * 人工解除 405 熔断冷却/暂停态，恢复为待命态（`closed`）。
 */
export async function resetPan115LifeCircuit(
  accountId: string,
  connectedStorageId: string,
  deps?: Pan115LifeRuntimeDeps,
): Promise<Pan115LifeOverviewItem> {
  if (isDemoMode()) {
    throw new Pan115LifeRuntimeError(403, "演示模式禁止解除 115 生活事件熔断状态。");
  }
  if (isRehearsalEnv()) {
    throw new Pan115LifeRuntimeError(403, "演练模式（MEDIA_TRACK_REHEARSAL=1）禁止修改 115 生活事件熔断状态。");
  }

  const storage = await assertOwnedPan115Storage(accountId, connectedStorageId, deps);
  if (storage.status !== "active" || !extractPan115CookieFromPayload(storage.payload)) {
    throw new Pan115LifeRuntimeError(
      400,
      "该 115 网盘连接仍处于冻结状态或缺少 Cookie，请先重新扫码绑定 115。",
    );
  }

  const nowDate = deps?.now ? deps.now() : new Date();
  const nowIso = nowDate.toISOString();
  const cursorStore = await getCursorStore(deps);
  const reset = await cursorStore.resetCircuit(accountId, storage.id, nowIso);
  getRuntimeState().lastAutoPollAttemptAtMs.delete(storage.id);
  return buildOverviewItem(accountId, storage, reset, nowIso, deps);
}

/**
 * 调用 115 生活日历开启接口（确保 `locus=1&open_life=1` 已开启）。
 */
export async function enablePan115LifeCalendar(
  accountId: string,
  connectedStorageId: string,
  deps?: Pan115LifeRuntimeDeps,
): Promise<{ ok: boolean; message: string; item: Pan115LifeOverviewItem }> {
  if (isDemoMode()) {
    throw new Pan115LifeRuntimeError(403, "演示模式禁止操作 115 生活记录开关。");
  }
  if (isRehearsalEnv()) {
    throw new Pan115LifeRuntimeError(403, "演练模式（MEDIA_TRACK_REHEARSAL=1）禁止调用 115 外网接口。");
  }

  const storage = await assertOwnedPan115Storage(accountId, connectedStorageId, deps);
  const nowDate = deps?.now ? deps.now() : new Date();
  const nowIso = nowDate.toISOString();
  const cursorStore = await getCursorStore(deps);
  const existingCursor = await cursorStore.getCursor(accountId, storage.id);
  await syncAuthRecoveryIfRebound(cursorStore, storage, existingCursor, nowIso);

  const cookie = extractPan115CookieFromPayload(storage.payload);
  if (storage.status !== "active" || !cookie) {
    throw new Pan115LifeRuntimeError(
      400,
      "该 115 网盘连接已冻结或缺少有效 Cookie，请先重新扫码绑定 115。",
    );
  }

  const lockKeys = buildLockKeysForStorage(storage);
  return withStorageExclusiveLock(lockKeys, async () => {
    const client = createClientForCookie(cookie, deps);
    try {
      const res = await client.ensureLifeCalendarEnabled();
      const finalCursor = await cursorStore.getCursor(accountId, storage.id);
      const item = await buildOverviewItem(accountId, storage, finalCursor, nowIso, deps);
      return {
        ok: res.ok,
        message: res.message,
        item,
      };
    } catch (error) {
      const handled = await handlePollException({
        error,
        accountId,
        storage,
        cookie,
        cursorStore,
        nowIso,
        ...(deps ? { deps } : {}),
      });
      const updatedCursor = await cursorStore.getCursor(accountId, storage.id);
      const item = await buildOverviewItem(accountId, storage, updatedCursor, nowIso, deps);
      return {
        ok: false,
        message: handled.message,
        item,
      };
    }
  });
}

/**
 * 后台 Worker 单轮 tick：
 * 1. 先检查并刷新到期防抖桶（即使开启了 `MEDIA_TRACK_PAN115_LIFE_AUTO_POLL=0` 也执行防抖收尾）；
 * 2. 若未禁用自动轮询，按每盘 `pollIntervalSeconds`、冷却期与单飞互斥执行增量拉取。
 */
export async function runPan115LifeWorkerTick(
  options?: { now?: Date } & Omit<Pan115LifeRuntimeDeps, "now">,
): Promise<{ polledCount: number; flushedCount: number }> {
  const nowDate = options?.now ?? new Date();
  const runtimeDeps: Pan115LifeRuntimeDeps | undefined = options
    ? { ...options, now: () => nowDate }
    : undefined;
  const nowMs = nowDate.getTime();
  if (
    process.env.MEDIA_TRACK_INPROCESS_WORKER === "0" ||
    isRehearsalEnv() ||
    isDemoMode() ||
    isUpdateHoldActive(nowMs)
  ) {
    return { polledCount: 0, flushedCount: 0 };
  }

  const state = getRuntimeState();
  const coordinator = state.coordinator;
  let flushedCount = 0;

  try {
    const flushed = await coordinator.flushDueBatches(nowDate);
    flushedCount = flushed.length;
  } catch (error) {
    console.warn(
      `[pan115-life] 刷新到期防抖批次失败（将保留桶待下轮重试）：${redactSensitiveString(error instanceof Error ? error.message : String(error), 220)}`,
    );
  }

  if (isAutoPollDisabledEnv() || isUpdateHoldActive(Date.now())) {
    return { polledCount: 0, flushedCount };
  }

  const [repo, cursorStore] = await Promise.all([getRepo(runtimeDeps), getCursorStore(runtimeDeps)]);
  const enabledCursors = await cursorStore.listEnabledCursors();
  let polledCount = 0;
  const storagesCacheByAccount = new Map<string, ConnectedStorage[]>();

  for (const cursor of enabledCursors) {
    if (isUpdateHoldActive(Date.now())) {
      break;
    }

    let storages = storagesCacheByAccount.get(cursor.accountId);
    if (!storages) {
      storages = await repo.listConnectedStorages(cursor.accountId);
      storagesCacheByAccount.set(cursor.accountId, storages);
    }

    const storage = storages.find(
      (s) => s.id === cursor.connectedStorageId && s.provider === "pan115",
    );
    if (!storage) {
      // 清理已解绑的孤儿游标，避免无意义空轮询
      await cursorStore.deleteCursor(cursor.accountId, cursor.connectedStorageId).catch(() => false);
      coordinator.clearAccountBuckets(cursor.accountId, cursor.connectedStorageId);
      continue;
    }

    const nowIso = nowDate.toISOString();
    const syncedCursor = await syncAuthRecoveryIfRebound(cursorStore, storage, cursor, nowIso);
    const activeCursor = syncedCursor ?? cursor;
    if (!activeCursor.enabled) {
      continue;
    }

    if (activeCursor.circuitState === "paused" || activeCursor.circuitState === "auth_failed") {
      continue;
    }

    if (activeCursor.circuitState === "cooldown" && activeCursor.cooldownUntil) {
      const untilMs = Date.parse(activeCursor.cooldownUntil);
      if (Number.isFinite(untilMs) && untilMs > nowMs) {
        continue;
      }
    }

    const cookie = extractPan115CookieFromPayload(storage.payload);
    if (storage.status !== "active" || !cookie) {
      continue;
    }

    const intervalMs = clampPan115LifePollSeconds(activeCursor.pollIntervalSeconds) * 1000;
    const lastDbPolledMs = activeCursor.lastPolledAt ? Date.parse(activeCursor.lastPolledAt) : 0;
    const lastMemAttemptMs = state.lastAutoPollAttemptAtMs.get(storage.id) ?? 0;
    const lastAttemptMs = Math.max(
      Number.isFinite(lastDbPolledMs) ? lastDbPolledMs : 0,
      lastMemAttemptMs,
    );
    if (lastAttemptMs > 0 && nowMs - lastAttemptMs < intervalMs) {
      continue;
    }

    const lockKeys = buildLockKeysForStorage(storage);
    if (isLockBusy(lockKeys)) {
      continue;
    }

    state.lastAutoPollAttemptAtMs.set(storage.id, nowMs);

    await withStorageExclusiveLock(lockKeys, async () => {
      const client = createClientForCookie(cookie, runtimeDeps);
      try {
        const watermark = resolvePullCursorWatermark(cursor.accountId, storage.id, activeCursor);
        const pullResult = await client.pullEvents({
          lastEventId: watermark.lastEventId,
          lastEventTime: watermark.lastEventTime,
        });

        const watchedRoots = await loadWatchedRootsForStorage(cursor.accountId, storage, runtimeDeps);
        const [strmContext, libraryContext, refreshMediaServers] = await Promise.all([
          buildStrmContextForStorage(cursor.accountId, storage, runtimeDeps),
          buildLibraryContext(cursor.accountId, storage, watchedRoots.scanConfigs, runtimeDeps),
          buildRefreshMediaServersFn(cursor.accountId, runtimeDeps),
        ]);

        const syncDeps: Pan115LifeSyncDeps = {
          accountId: cursor.accountId,
          connectedStorageId: storage.id,
          client,
          watchedRoots,
          strm: strmContext,
          library: libraryContext,
          ...(refreshMediaServers ? { refreshMediaServers } : {}),
          ...(runtimeDeps?.now ? { now: runtimeDeps.now } : {}),
        };

        await coordinator.enqueuePollResult({
          deps: syncDeps,
          pullResult,
          cursorStore,
          debounceSeconds: activeCursor.debounceSeconds,
        });
        polledCount += 1;
      } catch (error) {
        await handlePollException({
          error,
          accountId: cursor.accountId,
          storage,
          cookie,
          cursorStore,
          nowIso,
          ...(runtimeDeps ? { deps: runtimeDeps } : {}),
        });
      }
    });
  }

  return { polledCount, flushedCount };
}
