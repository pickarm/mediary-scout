/**
 * Emby / Jellyfin 真实库存缺集回扫与画质洗版 Web 运行时。
 *
 * - 复用现有 readMediaServerConfig（不重复存 API Key）；
 * - 按账号隔离配置、扫描快照与签名去重状态；
 * - 后台异步单飞扫描，避免 HTTP 网关超时；
 * - 演练模式（MEDIA_TRACK_REHEARSAL=1）全面禁用外网扫描与自动任务。
 */

import { randomUUID } from "node:crypto";
import {
  createEmptyMediaServerAuditSnapshot,
  createEpisodeStates,
  createTmdbMetadataProvider,
  evaluateMediaServerAudit,
  listEmbyOrJellyfinLibraries,
  normalizeMediaServerAuditConfig,
  PostgresMediaServerAuditStore,
  queueReplaceRequest,
  readMediaServerConfig,
  sanitizeMediaServerAuditError,
  scanEmbyOrJellyfinInventory,
  userMessageDrive,
  type MediaServerAuditConfig,
  type MediaServerAuditKind,
  type MediaServerAuditOverview,
  type MediaServerAuditRunSnapshot,
  type MediaServerAuditStore,
  type MediaServerLibraryOption,
  type MissingSeasonFinding,
  type QualityUpgradeFinding,
  type TmdbSeasonFact,
} from "@media-track/workflow";
import { getLibraryDatabasePool } from "./library-database";
import { recordSystemLog } from "./system-log-store";
import {
  getAccountScopedSettings,
  getTmdbAccesses,
  getWorkflowRepository,
  resolveQueueStorage,
} from "./workflow-runtime";

export const MEDIA_SERVER_AUDIT_CONFIG_SETTING_KEY = "media_server_audit_config";

export class MediaServerAuditRuntimeError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "MediaServerAuditRuntimeError";
    this.status = status;
  }
}

interface ActiveAuditRegistry {
  runningByAccount: Map<string, Promise<MediaServerAuditRunSnapshot>>;
  enqueuingByAccount: Map<string, Promise<unknown>>;
  librariesCacheByAccount: Map<string, { at: number; items: MediaServerLibraryOption[] }>;
  storeCache: { pool: unknown; store: MediaServerAuditStore } | null;
}

const GLOBAL_REGISTRY_KEY = Symbol.for("mediary.mediaServerAudit.runtime");
const LIBRARIES_CACHE_TTL_MS = 5 * 60_000;

function getRegistry(): ActiveAuditRegistry {
  const g = globalThis as typeof globalThis & { [GLOBAL_REGISTRY_KEY]?: ActiveAuditRegistry };
  if (!g[GLOBAL_REGISTRY_KEY]) {
    g[GLOBAL_REGISTRY_KEY] = {
      runningByAccount: new Map(),
      enqueuingByAccount: new Map(),
      librariesCacheByAccount: new Map(),
      storeCache: null,
    };
  }
  return g[GLOBAL_REGISTRY_KEY];
}

function isRehearsalMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEDIA_TRACK_REHEARSAL === "1";
}

let customStoreForTests: MediaServerAuditStore | null = null;

export function setMediaServerAuditStoreForTests(store: MediaServerAuditStore | null): void {
  customStoreForTests = store;
}

function getAuditStore(): MediaServerAuditStore {
  if (customStoreForTests) return customStoreForTests;
  const pool = getLibraryDatabasePool();
  const registry = getRegistry();
  if (registry.storeCache && registry.storeCache.pool === pool) {
    return registry.storeCache.store;
  }
  const store = new PostgresMediaServerAuditStore(pool);
  registry.storeCache = { pool, store };
  return store;
}

function parseStoredConfig(raw: string | null): MediaServerAuditConfig {
  if (!raw || !raw.trim()) {
    return normalizeMediaServerAuditConfig(null);
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return normalizeMediaServerAuditConfig(
      parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null,
    );
  } catch {
    return normalizeMediaServerAuditConfig(null);
  }
}

export async function readMediaServerAuditConfig(
  accountId: string,
): Promise<MediaServerAuditConfig> {
  const scoped = getAccountScopedSettings(accountId);
  const raw = await scoped.getSetting(MEDIA_SERVER_AUDIT_CONFIG_SETTING_KEY);
  return parseStoredConfig(raw);
}

export async function saveMediaServerAuditConfig(
  accountId: string,
  patch: Partial<MediaServerAuditConfig> | Record<string, unknown>,
): Promise<MediaServerAuditConfig> {
  if (isRehearsalMode()) {
    throw new MediaServerAuditRuntimeError(
      403,
      "演练模式（MEDIA_TRACK_REHEARSAL=1）禁止修改媒体库缺集与洗版配置。",
    );
  }
  const existing = await readMediaServerAuditConfig(accountId);
  const next = normalizeMediaServerAuditConfig(patch, existing);
  const repo = getWorkflowRepository();
  await repo.setAccountSetting(
    accountId,
    MEDIA_SERVER_AUDIT_CONFIG_SETTING_KEY,
    JSON.stringify(next),
  );
  return next;
}

export async function getConfiguredAuditServers(
  accountId: string,
): Promise<Array<{ kind: MediaServerAuditKind; url: string; apiKey: string }>> {
  const scoped = getAccountScopedSettings(accountId);
  const cfg = await readMediaServerConfig(scoped);
  const out: Array<{ kind: MediaServerAuditKind; url: string; apiKey: string }> = [];
  if (cfg.emby) out.push({ kind: "emby", url: cfg.emby.url, apiKey: cfg.emby.apiKey });
  if (cfg.jellyfin) out.push({ kind: "jellyfin", url: cfg.jellyfin.url, apiKey: cfg.jellyfin.apiKey });
  return out;
}

export async function listAvailableMediaServerLibraries(
  accountId: string,
  options?: { forceRefresh?: boolean },
): Promise<MediaServerLibraryOption[]> {
  if (isRehearsalMode()) {
    throw new MediaServerAuditRuntimeError(
      403,
      "演练模式（MEDIA_TRACK_REHEARSAL=1）禁止请求外部媒体服务器。",
    );
  }
  const registry = getRegistry();
  const cached = registry.librariesCacheByAccount.get(accountId);
  if (!options?.forceRefresh && cached && Date.now() - cached.at < LIBRARIES_CACHE_TTL_MS) {
    return cached.items;
  }
  const servers = await getConfiguredAuditServers(accountId);
  const items: MediaServerLibraryOption[] = [];
  for (const server of servers) {
    const libs = await listEmbyOrJellyfinLibraries({
      kind: server.kind,
      baseUrl: server.url,
      apiKey: server.apiKey,
    });
    items.push(...libs);
  }
  registry.librariesCacheByAccount.set(accountId, { at: Date.now(), items });
  return items;
}

export function isMediaServerAuditRunning(accountId: string): boolean {
  return getRegistry().runningByAccount.has(accountId);
}

function computeNextEligibleAt(
  config: MediaServerAuditConfig,
  snapshot: MediaServerAuditRunSnapshot,
): string | null {
  if (!config.enabled) return null;
  const anchor = snapshot.finishedAt ?? snapshot.startedAt;
  if (!anchor) return new Date().toISOString();
  const parsed = Date.parse(anchor);
  if (!Number.isFinite(parsed)) return new Date().toISOString();
  return new Date(parsed + config.scanIntervalHours * 3_600_000).toISOString();
}

export async function getMediaServerAuditOverview(
  accountId: string,
): Promise<MediaServerAuditOverview> {
  const [config, servers, store] = await Promise.all([
    readMediaServerAuditConfig(accountId),
    getConfiguredAuditServers(accountId),
    Promise.resolve(getAuditStore()),
  ]);
  const snapshot = await store.getRunSnapshot(accountId);
  const cachedLibs = getRegistry().librariesCacheByAccount.get(accountId)?.items ?? [];
  const isRunning = isMediaServerAuditRunning(accountId);
  return {
    config,
    configuredServers: servers.map((s) => s.kind),
    libraries: cachedLibs,
    snapshot: isRunning && snapshot.status !== "running" ? { ...snapshot, status: "running" } : snapshot,
    isRunning,
    nextEligibleAt: computeNextEligibleAt(config, snapshot),
  };
}

export interface MediaServerAuditEnqueueResult {
  enqueued: Array<{ itemKey: string; kind: "missing" | "upgrade"; title: string; workflowRunId: string }>;
  skipped: Array<{ itemKey: string; kind: "missing" | "upgrade"; title: string; reason: string }>;
  failed: Array<{ itemKey: string; kind: "missing" | "upgrade"; title: string; reason: string }>;
}

async function enqueueMissingItem(
  accountId: string,
  item: MissingSeasonFinding,
  store: MediaServerAuditStore,
): Promise<{ status: "enqueued"; workflowRunId: string } | { status: "skipped"; reason: string }> {
  const repo = getWorkflowRepository();
  const titleKey = `tmdb_tv_${item.tmdbId}`;
  const trackedSeasonId = `${titleKey}_s${item.seasonNumber}`;
  // 多网盘账号下优先复用已有追踪记录所在的网盘，避免在默认盘重复建追踪
  const allAccountStates = await repo.listTrackedSeasonStates({
    accountId,
    connectedStorageId: null,
  });
  const priorBound = allAccountStates.find(
    (s) => s.season.id === trackedSeasonId && typeof s.connectedStorageId === "string" && s.connectedStorageId.length > 0,
  );
  const workspace = await resolveQueueStorage(accountId, priorBound?.connectedStorageId ?? null);
  if (workspace.unknown || workspace.frozen || !workspace.id) {
    return {
      status: "skipped",
      reason: workspace.frozen
        ? "账号已绑定网盘均已掉线，请先重新登录恢复。"
        : "尚未绑定可用网盘，无法自动入队补缺。",
    };
  }
  const targetStorageId = workspace.id;
  const scopedSettings = getAccountScopedSettings(accountId, repo);
  const tmdbAccesses = await getTmdbAccesses(scopedSettings);
  const metadata = createTmdbMetadataProvider(tmdbAccesses);

  const scope = { accountId, connectedStorageId: targetStorageId };
  const activeRuns = await repo.listActiveWorkflowRuns(scope);
  const existingRun = activeRuns.find(
    (r) =>
      r.workflowRun.kind !== "staging_recovery" &&
      r.workflowRun.kind !== "replace_request" &&
      r.season.id === trackedSeasonId,
  );
  if (existingRun) {
    await store.upsertSignatureState({
      accountId,
      serverKind: item.serverKind,
      itemKey: item.itemKey,
      auditKind: "missing",
      mediaType: "tv",
      tmdbId: item.tmdbId,
      seasonNumber: item.seasonNumber,
      signature: item.signature,
      status: "enqueued",
      lastEnqueuedAt: new Date().toISOString(),
      lastWorkflowRunId: existingRun.workflowRun.id,
      payload: { missingEpisodes: item.missingEpisodes, reused: true },
    });
    return { status: "enqueued", workflowRunId: existingRun.workflowRun.id };
  }

  // 读取或构造作品与季信息
  const existingStates = await repo.listTrackedSeasonStates(scope);
  const existingSeason = existingStates.find((s) => s.season.id === trackedSeasonId);
  let titleObj = existingSeason?.title ?? null;
  let seasonObj = existingSeason?.season ?? null;
  let episodes = existingSeason?.episodes ?? [];

  if (!titleObj || !seasonObj) {
    const details = await metadata.getTvDetails(item.tmdbId);
    const seasonDetails = await metadata.getTvSeason(item.tmdbId, item.seasonNumber);
    const parsedYear = /^\d{4}/.exec(details.first_air_date ?? "");
    titleObj = titleObj ?? {
      id: titleKey,
      tmdbId: item.tmdbId,
      type: "tv",
      title: details.name || item.title,
      originalTitle: details.original_name || item.title,
      year: parsedYear ? Number(parsedYear[0]) : item.year ?? new Date().getUTCFullYear(),
      aliases: [],
    };
    const seasonEpisodes = seasonDetails.episodes ?? [];
    const totalEpisodes = Math.max(seasonEpisodes.length, ...item.airedEpisodes, 1);
    const latestAiredEpisode = Math.max(...item.airedEpisodes, 1);
    seasonObj = {
      id: trackedSeasonId,
      mediaTitleId: titleKey,
      seasonNumber: item.seasonNumber,
      status: "active",
      qualityPreference: "high",
      storageDirectoryId: "",
      totalEpisodes,
      latestAiredEpisode,
      latestAiredSource: "metadata",
      autoAcquire: true,
    };
    episodes = createEpisodeStates({
      trackedSeasonId,
      seasonNumber: item.seasonNumber,
      totalEpisodes,
      latestAiredEpisode,
    });
  }

  const resolvedTitle = titleObj;
  const resolvedSeason = seasonObj;
  const nowIso = new Date().toISOString();
  const workflowRunId = `run_audit_${randomUUID()}`;
  await repo.saveWorkflowRunSnapshot({
    title: resolvedTitle,
    season: resolvedSeason,
    episodes,
    workflowRun: {
      id: workflowRunId,
      kind: "type2_init",
      status: "queued",
      trackedSeasonId,
      startedAt: nowIso,
      finishedAt: null,
      auditEvents: [
        {
          type: "media_server_missing_queued",
          message: `媒体服务器（${item.serverKind === "emby" ? "Emby" : "Jellyfin"}）缺集回扫入队：S${String(item.seasonNumber).padStart(2, "0")} 缺 ${item.missingEpisodes.length} 集`,
          data: {
            serverKind: item.serverKind,
            missingEpisodes: item.missingEpisodes,
            signature: item.signature,
          },
        },
      ],
    },
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
    accountId,
    connectedStorageId: targetStorageId,
  });

  await store.upsertSignatureState({
    accountId,
    serverKind: item.serverKind,
    itemKey: item.itemKey,
    auditKind: "missing",
    mediaType: "tv",
    tmdbId: item.tmdbId,
    seasonNumber: item.seasonNumber,
    signature: item.signature,
    status: "enqueued",
    lastEnqueuedAt: nowIso,
    lastWorkflowRunId: workflowRunId,
    payload: { missingEpisodes: item.missingEpisodes },
  });

  return { status: "enqueued", workflowRunId };
}

async function enqueueUpgradeItem(
  accountId: string,
  item: QualityUpgradeFinding,
  config: MediaServerAuditConfig,
  store: MediaServerAuditStore,
): Promise<{ status: "enqueued"; workflowRunId: string } | { status: "skipped"; reason: string }> {
  const repo = getWorkflowRepository();
  const titleKey = item.mediaType === "movie" ? `tmdb_movie_${item.tmdbId}` : `tmdb_tv_${item.tmdbId}`;
  const states = (await repo.listTrackedSeasonStates({ accountId, connectedStorageId: null })).filter(
    (s) => s.title.id === titleKey,
  );
  if (states.length === 0) {
    return {
      status: "skipped",
      reason: "尚未在巡影追踪库中，请先添加追踪或执行已有库扫描导入后再洗版。",
    };
  }
  const preferredState =
    item.seasonNumber !== null
      ? states.find((s) => s.season.seasonNumber === item.seasonNumber) ?? states[0]!
      : states[0]!;
  const drive = userMessageDrive(preferredState.connectedStorageId);
  const nowIso = new Date().toISOString();

  // 安全铁律：PT 或 ASS/SSA 特效字幕受保护文件强制禁止自动删除旧文件
  const deleteOldOnSuccess = Boolean(
    config.upgradeDeleteOldOnSuccess && item.allowAutoDeleteOld && !item.protected,
  );
  const messageBody =
    item.mediaType === "movie"
      ? `媒体库画质洗版：当前为 ${item.currentMinResolution}，请寻找 ${item.targetMinResolution} 或更高画质版本。`
      : `媒体库画质洗版：第 ${item.seasonNumber} 季（${item.episodeCodes.slice(0, 6).join("、")}${item.episodeCodes.length > 6 ? " 等" : ""}）当前为 ${item.currentMinResolution}，请寻找 ${item.targetMinResolution} 或更高画质版本。`;

  const createdMsg = await repo.createUserMessage({
    accountId,
    drive,
    titleKey,
    body: messageBody,
    episodeTags: item.episodeCodes,
    deleteOldOnSuccess,
    now: nowIso,
  });

  const queued = await queueReplaceRequest({
    repository: repo,
    work: { accountId, drive, titleKey },
    origin: "user",
    now: () => nowIso,
  });

  if (queued.status !== "queued") {
    if (createdMsg?.id) {
      await repo
        .withdrawUserMessage({ accountId, id: createdMsg.id, now: nowIso })
        .catch(() => {});
    }
    return {
      status: "skipped",
      reason:
        queued.status === "already_running"
          ? "当前作品已有活跃任务正在运行。"
          : "当前作品未在追踪队列中，请先添加追踪后再洗版。",
    };
  }

  await store.upsertSignatureState({
    accountId,
    serverKind: item.serverKind,
    itemKey: item.itemKey,
    auditKind: "upgrade",
    mediaType: item.mediaType,
    tmdbId: item.tmdbId,
    seasonNumber: item.seasonNumber,
    signature: item.signature,
    status: "enqueued",
    lastEnqueuedAt: nowIso,
    lastWorkflowRunId: queued.workflowRunId ?? null,
    payload: {
      deleteOldOnSuccess,
      protected: item.protected,
      episodeCodes: item.episodeCodes,
    },
  });

  return { status: "enqueued", workflowRunId: queued.workflowRunId ?? "" };
}

export async function enqueueMediaServerAuditItems(
  accountId: string,
  options?: { itemKeys?: readonly string[] },
): Promise<MediaServerAuditEnqueueResult> {
  if (isRehearsalMode()) {
    throw new MediaServerAuditRuntimeError(
      403,
      "演练模式（MEDIA_TRACK_REHEARSAL=1）禁止通过媒体库审计入队任务。",
    );
  }
  const registry = getRegistry();
  const prevLock = registry.enqueuingByAccount.get(accountId) ?? Promise.resolve();
  const runTask = prevLock.then(
    () => runEnqueueMediaServerAuditItemsUnlocked(accountId, options),
    () => runEnqueueMediaServerAuditItemsUnlocked(accountId, options),
  );
  registry.enqueuingByAccount.set(accountId, runTask);
  try {
    return await runTask;
  } finally {
    if (registry.enqueuingByAccount.get(accountId) === runTask) {
      registry.enqueuingByAccount.delete(accountId);
    }
  }
}

async function runEnqueueMediaServerAuditItemsUnlocked(
  accountId: string,
  options?: { itemKeys?: readonly string[] },
): Promise<MediaServerAuditEnqueueResult> {
  const store = getAuditStore();
  const [config, snapshot, servers] = await Promise.all([
    readMediaServerAuditConfig(accountId),
    store.getRunSnapshot(accountId),
    getConfiguredAuditServers(accountId).catch(() => []),
  ]);
  const serverSecrets = servers.map((s) => s.apiKey).filter((k): k is string => Boolean(k));
  const filterSet =
    options?.itemKeys && options.itemKeys.length > 0 ? new Set(options.itemKeys) : null;
  const result: MediaServerAuditEnqueueResult = {
    enqueued: [],
    skipped: [],
    failed: [],
  };

  const targetMissing = filterSet
    ? snapshot.missingFindings.filter((item) => filterSet.has(item.itemKey))
    : snapshot.missingFindings.filter((item) => item.eligibleForAutoEnqueue);
  const targetUpgrade = filterSet
    ? snapshot.upgradeFindings.filter((item) => filterSet.has(item.itemKey))
    : snapshot.upgradeFindings.filter((item) => item.eligibleForAutoEnqueue);

  let budget = Math.max(1, config.maxEnqueuePerRun);

  for (const item of targetMissing) {
    if (item.alreadyProcessed) {
      result.skipped.push({
        itemKey: item.itemKey,
        kind: "missing",
        title: item.title,
        reason: "该缺集签名已完成过入队，跳过重复入队。",
      });
      continue;
    }
    if (budget <= 0) {
      result.skipped.push({
        itemKey: item.itemKey,
        kind: "missing",
        title: item.title,
        reason: `已达到单轮入队上限（${config.maxEnqueuePerRun}）。`,
      });
      continue;
    }
    try {
      const outcome = await enqueueMissingItem(accountId, item, store);
      if (outcome.status === "enqueued") {
        budget -= 1;
        item.status = "enqueued";
        item.alreadyProcessed = true;
        item.eligibleForAutoEnqueue = false;
        item.lastWorkflowRunId = outcome.workflowRunId;
        result.enqueued.push({
          itemKey: item.itemKey,
          kind: "missing",
          title: item.title,
          workflowRunId: outcome.workflowRunId,
        });
      } else {
        item.status = "skipped";
        item.note = outcome.reason;
        result.skipped.push({
          itemKey: item.itemKey,
          kind: "missing",
          title: item.title,
          reason: outcome.reason,
        });
      }
    } catch (error) {
      const msg = sanitizeMediaServerAuditError(
        error instanceof Error ? error.message : String(error),
        serverSecrets,
      );
      item.status = "failed";
      item.note = msg;
      result.failed.push({ itemKey: item.itemKey, kind: "missing", title: item.title, reason: msg });
    }
  }

  for (const item of targetUpgrade) {
    if (item.alreadyProcessed) {
      result.skipped.push({
        itemKey: item.itemKey,
        kind: "upgrade",
        title: item.title,
        reason: "该洗版签名已完成过入队，跳过重复入队。",
      });
      continue;
    }
    if (budget <= 0) {
      result.skipped.push({
        itemKey: item.itemKey,
        kind: "upgrade",
        title: item.title,
        reason: `已达到单轮入队上限（${config.maxEnqueuePerRun}）。`,
      });
      continue;
    }
    try {
      const outcome = await enqueueUpgradeItem(accountId, item, config, store);
      if (outcome.status === "enqueued") {
        budget -= 1;
        item.status = "enqueued";
        item.alreadyProcessed = true;
        item.eligibleForAutoEnqueue = false;
        item.lastWorkflowRunId = outcome.workflowRunId;
        result.enqueued.push({
          itemKey: item.itemKey,
          kind: "upgrade",
          title: item.title,
          workflowRunId: outcome.workflowRunId,
        });
      } else {
        item.status = "skipped";
        item.note = outcome.reason;
        result.skipped.push({
          itemKey: item.itemKey,
          kind: "upgrade",
          title: item.title,
          reason: outcome.reason,
        });
      }
    } catch (error) {
      const msg = sanitizeMediaServerAuditError(
        error instanceof Error ? error.message : String(error),
        serverSecrets,
      );
      item.status = "failed";
      item.note = msg;
      result.failed.push({ itemKey: item.itemKey, kind: "upgrade", title: item.title, reason: msg });
    }
  }

  snapshot.enqueuedCount = (snapshot.enqueuedCount ?? 0) + result.enqueued.length;
  snapshot.skippedCount = result.skipped.length;
  await store.saveRunSnapshot(accountId, snapshot);

  return result;
}

export async function runMediaServerAuditSync(
  accountId: string,
  options?: { trigger?: "manual" | "worker" },
): Promise<MediaServerAuditRunSnapshot> {
  if (isRehearsalMode()) {
    throw new MediaServerAuditRuntimeError(
      403,
      "演练模式（MEDIA_TRACK_REHEARSAL=1）禁止执行媒体库缺集与洗版扫描。",
    );
  }
  const trigger = options?.trigger ?? "manual";
  const store = getAuditStore();
  const config = await readMediaServerAuditConfig(accountId);
  const startedAt = new Date().toISOString();
  const runningSnapshot: MediaServerAuditRunSnapshot = {
    ...(await store.getRunSnapshot(accountId)),
    status: "running",
    trigger,
    startedAt,
    finishedAt: null,
    errorMessage: null,
    summaryMessage: "正在读取媒体服务器真实库存…",
  };
  await store.saveRunSnapshot(accountId, runningSnapshot);

  const serverSecrets: string[] = [];
  try {
    const allServers = await getConfiguredAuditServers(accountId);
    for (const s of allServers) {
      if (s.apiKey) serverSecrets.push(s.apiKey);
    }
    const targetServers =
      config.servers.length > 0
        ? allServers.filter((s) => config.servers.includes(s.kind))
        : allServers;
    if (targetServers.length === 0) {
      throw new MediaServerAuditRuntimeError(
        400,
        "尚未配置可用的 Emby 或 Jellyfin 服务地址与 API Key，请先在「影视服务器入库刷新」中完成配置。",
      );
    }

    const inventories = [];
    for (const server of targetServers) {
      const inv = await scanEmbyOrJellyfinInventory({
        kind: server.kind,
        baseUrl: server.url,
        apiKey: server.apiKey,
        libraryIds: config.libraryIds,
        includeMovies: config.upgradeEnabled,
      });
      inventories.push(inv);
    }

    const scoped = getAccountScopedSettings(accountId);
    const tmdbAccesses = await getTmdbAccesses(scoped);
    const metadata = createTmdbMetadataProvider(tmdbAccesses);
    const fetchTvSeasons = async (tmdbId: number): Promise<TmdbSeasonFact[]> => {
      const details = await metadata.getTvDetails(tmdbId);
      const seasonNums = (details.seasons ?? [])
        .map((s) => s.season_number)
        .filter((n): n is number => typeof n === "number" && (config.includeSpecials ? n >= 0 : n > 0));
      const facts: TmdbSeasonFact[] = [];
      for (const seasonNumber of seasonNums) {
        try {
          const seasonDetails = await metadata.getTvSeason(tmdbId, seasonNumber);
          const episodes = (seasonDetails.episodes ?? [])
            .filter((ep): ep is { episode_number: number; air_date?: string | null } =>
              typeof ep.episode_number === "number" && ep.episode_number > 0,
            )
            .map((ep) => ({
              episodeNumber: ep.episode_number,
              airDate: ep.air_date ?? null,
            }));
          facts.push({ seasonNumber, episodes });
        } catch {
          // 单季读取失败不中断整剧扫描
        }
      }
      return facts;
    };

    const existingRows = await store.listSignatureStates(accountId);
    const existingMap = new Map(
      existingRows.map((row) => [
        row.itemKey,
        {
          signature: row.signature,
          status: row.status,
          lastWorkflowRunId: row.lastWorkflowRunId,
        },
      ]),
    );

    const evaluated = await evaluateMediaServerAudit({
      config,
      inventories,
      fetchTvSeasons,
      existingStates: existingMap,
    });

    const finishedAt = new Date().toISOString();
    const finalSnapshot: MediaServerAuditRunSnapshot = {
      status: "completed",
      trigger,
      startedAt,
      finishedAt,
      errorMessage: null,
      serversScanned: evaluated.serversScanned,
      seriesScanned: evaluated.seriesScanned,
      episodesScanned: evaluated.episodesScanned,
      moviesScanned: evaluated.moviesScanned,
      missingFindings: evaluated.missingFindings,
      upgradeFindings: evaluated.upgradeFindings,
      enqueuedCount: 0,
      skippedCount: 0,
      summaryMessage: `已扫描 ${evaluated.seriesScanned} 部剧集（${evaluated.episodesScanned} 集）与 ${evaluated.moviesScanned} 部电影：检出 ${evaluated.missingFindings.length} 个缺失季、${evaluated.upgradeFindings.length} 个可洗版条目。`,
    };
    await store.saveRunSnapshot(accountId, finalSnapshot);

    // 若用户开启了自动入队，按单轮上限安全入队
    const autoKeys: string[] = [];
    if (config.autoEnqueueMissing) {
      for (const item of evaluated.suggestedMissingQueue) {
        autoKeys.push(item.itemKey);
      }
    }
    if (config.upgradeEnabled && config.upgradeAutoEnqueue) {
      for (const item of evaluated.suggestedUpgradeQueue) {
        autoKeys.push(item.itemKey);
      }
    }
    if (autoKeys.length > 0) {
      const enq = await enqueueMediaServerAuditItems(accountId, { itemKeys: autoKeys });
      const latestSnapshot = await store.getRunSnapshot(accountId);
      const mergedSnapshot: MediaServerAuditRunSnapshot = {
        ...latestSnapshot,
        enqueuedCount: enq.enqueued.length,
        skippedCount: enq.skipped.length,
        summaryMessage: `${finalSnapshot.summaryMessage} 已自动入队 ${enq.enqueued.length} 项。`,
      };
      await store.saveRunSnapshot(accountId, mergedSnapshot);
      recordSystemLog({
        level: "info",
        category: "system",
        source: "worker",
        action: "媒体库缺集与洗版回扫完成",
        message: mergedSnapshot.summaryMessage ?? "扫描完成",
      });
      return mergedSnapshot;
    }

    recordSystemLog({
      level: "info",
      category: "system",
      source: "worker",
      action: "媒体库缺集与洗版回扫完成",
      message: finalSnapshot.summaryMessage ?? "扫描完成",
    });

    return finalSnapshot;
  } catch (error) {
    const message = sanitizeMediaServerAuditError(
      error instanceof Error ? error.message : String(error),
      serverSecrets,
    );
    const failedSnapshot: MediaServerAuditRunSnapshot = {
      ...runningSnapshot,
      status: "failed",
      finishedAt: new Date().toISOString(),
      errorMessage: message,
      summaryMessage: `扫描失败：${message}`,
    };
    await store.saveRunSnapshot(accountId, failedSnapshot);
    recordSystemLog({
      level: "error",
      category: "system",
      source: "worker",
      action: "媒体库缺集与洗版回扫失败",
      message,
    });
    return failedSnapshot;
  }
}

export async function triggerMediaServerAuditScan(
  accountId: string,
  options?: { trigger?: "manual" | "worker" },
): Promise<{ started: boolean; alreadyRunning: boolean; snapshot: MediaServerAuditRunSnapshot }> {
  if (isRehearsalMode()) {
    throw new MediaServerAuditRuntimeError(
      403,
      "演练模式（MEDIA_TRACK_REHEARSAL=1）禁止触发媒体库缺集与洗版扫描。",
    );
  }
  const registry = getRegistry();
  if (registry.runningByAccount.has(accountId)) {
    const snapshot = await getAuditStore().getRunSnapshot(accountId);
    return { started: false, alreadyRunning: true, snapshot: { ...snapshot, status: "running" } };
  }
  const task = runMediaServerAuditSync(accountId, options).finally(() => {
    registry.runningByAccount.delete(accountId);
  });
  registry.runningByAccount.set(accountId, task);
  const initial = await getAuditStore().getRunSnapshot(accountId);
  return {
    started: true,
    alreadyRunning: false,
    snapshot: { ...initial, status: "running", trigger: options?.trigger ?? "manual" },
  };
}

export async function resetMediaServerAuditSignatures(accountId: string): Promise<number> {
  if (isRehearsalMode()) {
    throw new MediaServerAuditRuntimeError(
      403,
      "演练模式（MEDIA_TRACK_REHEARSAL=1）禁止重置媒体库审计签名。",
    );
  }
  return getAuditStore().clearSignatureStates(accountId);
}
