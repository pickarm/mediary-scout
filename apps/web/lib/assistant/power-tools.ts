import { stat } from "node:fs/promises";
import { tool, type ToolSet } from "ai";
import type { Pool } from "pg";
import { z } from "zod";
import {
  createTmdbMetadataProvider,
  createTmdbSearchProvider,
  enqueueUrgentReplaceRequests,
  getStorageBrand,
  getStorageWriteAccountKey,
  isMovieUnreleased,
  isRegisteredStorageProvider,
  parseGuangYaUid,
  prepareMovieTarget,
  prepareSeriesTarget,
  queueMovieAcquisition,
  queueSeriesInitialization,
  reserveMovie,
  userMessageDrive,
  validateUserMessageInput,
  withStorageWriteTask,
  type ConnectedStorage,
  type MediaSearchCandidate,
  type StorageExecutor,
  type TrackedSeasonState,
  type WorkflowRepository,
} from "@media-track/workflow";
import {
  getGuangYaWriteCoordinator,
  PostgresIdentificationStore,
  PostgresScanStore,
  type OrganizationScope,
} from "@media-track/workflow/library";
import {
  readMediaServerConfig,
  refreshConfiguredMediaServers,
  validateMediaServerUrl,
  type ResolvedMediaServerConfig,
} from "@media-track/workflow/media-server-refresh";
import {
  cleanupDeletedStrmArtifacts,
  createOpenListClient,
  decryptStrmSecret,
  mapLocalRelPathToEmbyPath,
  OpenListError,
  resolveSafeStrmPath,
  type OpenListClient,
  type StrmDirectoryMapping,
  type StrmEntryRecord,
  type StrmStore,
} from "@media-track/workflow/strm";
import { isDemoMode } from "../demo-mode";
import { wakeLibraryAutoOrganizationWorker } from "../library-auto-organization-worker";
import {
  getLibraryIdentificationService,
  getLibraryReadIdentificationService,
} from "../library-identification-runtime";
import {
  deleteQualityDuplicatesForStorage,
  listQualityDuplicatesForStorage,
} from "../library-quality-duplicates-runtime";
import {
  getStrmOverview,
  getStrmStore,
  listStrmConflicts,
  onOrganizationFileReplacedForStrm,
  resolveStrmConflict,
  resolveConfiguredStrmRoot,
  startStrmJob,
} from "../strm-runtime";
import { redactSensitiveString, type SystemLogCategory } from "../system-log-redact";
import { querySystemLogs, recordSystemLog } from "../system-log-store";
import { pickWorkForMessage, resolveMessageWorksWithStates } from "../user-message-server";
import {
  frozenDriveMessage,
  getAccountScopedSettings,
  getLibraryStorageExecutor,
  getTmdbAccesses,
  isMultiUserEnabled,
  resolveQueueStorage,
  UNAUTHENTICATED_ACCOUNT_ID,
} from "../workflow-runtime";

export const POWER_TOOL_NAMES = [
  "verify_media_presence",
  "replace_media",
  "delete_media_files",
  "manage_strm_and_emby",
  "manage_library_files",
  "inspect_system_logs",
] as const;

export type PowerToolName = (typeof POWER_TOOL_NAMES)[number];

/** 受控安全删除铁律：单次工具调用最多删除 20 个云端视频文件 */
export const MAX_DELETE_FILES_PER_CALL = 20;

const EMBY_QUERY_TIMEOUT_MS = 8_000;
const ROOT_SENTINEL_IDS = new Set(["", "0", "/", "root"]);

export type MediaPresenceDiagnosis =
  | "healthy"
  | "ghost_record"
  | "pending_confirmation"
  | "missing_strm"
  | "strm_conflict"
  | "missing_in_emby"
  | "not_in_library"
  | "drive_unreachable";

export interface EmbyPresenceItem {
  id: string;
  name: string;
  type: string;
  year: number | null;
  path: string | null;
  providerIds: Record<string, string>;
}

export interface EmbyPresenceCheckResult {
  configured: boolean;
  checked: boolean;
  found: boolean;
  items: EmbyPresenceItem[];
  error: string | null;
}

export interface OwnedMediaFileRecord {
  fileId: string;
  connectedStorageId: string;
  parentDirectoryId: string | null;
  targetRootId: string | null;
  fileName: string;
  relativePath: string | null;
  sizeBytes: number | null;
  isDirectory: boolean;
  source: "organized_index" | "acquisition_naming" | "file_binding" | "strm_entry";
}

export interface AssistantPowerToolsDeps {
  isDemo?: () => boolean;
  isMultiUser?: () => boolean;
  strmStore?: StrmStore;
  strmRoot?: string;
  fetchImpl?: typeof fetch;
  recordLog?: typeof recordSystemLog;
  queryLogs?: typeof querySystemLogs;
  readMediaServerCfg?: (accountId: string, repository: WorkflowRepository) => Promise<ResolvedMediaServerConfig>;
  refreshMediaServers?: typeof refreshConfiguredMediaServers;
  getStorageExecutor?: (
    accountId: string,
    connectedStorageId: string,
    authorizedRoots: readonly string[],
  ) => Promise<StorageExecutor>;
  createOpenListClientFn?: (accountId: string, store: StrmStore) => Promise<OpenListClient | null>;
  checkLocalFileExists?: (absPath: string) => Promise<{ exists: boolean; sizeBytes: number | null }>;
  cleanupLocalStrmEntries?: (input: {
    accountId: string;
    strmRoot: string;
    store: StrmStore;
    entries: readonly StrmEntryRecord[];
    mappings: readonly StrmDirectoryMapping[];
  }) => Promise<{ removedCount: number; embyPaths: string[] }>;
  enqueueUrgentReplace?: typeof enqueueUrgentReplaceRequests;
  kickBackgroundWorker?: () => void;
  getStrmOverviewFn?: typeof getStrmOverview;
  startStrmJobFn?: typeof startStrmJob;
  listStrmConflictsFn?: typeof listStrmConflicts;
  resolveStrmConflictFn?: typeof resolveStrmConflict;
  listPendingConfirmationsFn?: (
    scope: OrganizationScope,
  ) => Promise<
    Awaited<ReturnType<PostgresIdentificationStore["listPendingConfirmations"]>>
  >;
  confirmPendingFileFn?: (input: {
    scope: OrganizationScope;
    taskId: string;
    fileId: string;
    tmdbId: number;
    mediaType: "movie" | "tv" | "anime";
    seasonNumber?: number;
    episodeNumbers?: number[];
  }) => Promise<unknown>;
  wakeAutoOrgWorker?: () => void;
  listDuplicatesFn?: typeof listQualityDuplicatesForStorage;
  deleteDuplicatesFn?: typeof deleteQualityDuplicatesForStorage;
  onFileReplacedForStrm?: typeof onOrganizationFileReplacedForStrm;
}

export interface CreateAssistantPowerToolsInput {
  accountId: string;
  resolveRepo: () => WorkflowRepository;
  resolvePool: () => Pool;
  isRehearsal: () => boolean;
  nowFn: () => string;
  executeWithReceipt: <T extends { ok: boolean; summary?: string }>(
    toolName: PowerToolName,
    isWriteResolver: boolean | (() => boolean),
    fn: () => Promise<T>,
  ) => Promise<T | { ok: false; error: string }>;
  searchMediaFn?: (accountId: string, query: string) => Promise<MediaSearchCandidate[]>;
  resolveStorageFn?: typeof resolveQueueStorage;
  prepareMovieFn?: (accountId: string, tmdbId: number) => ReturnType<typeof prepareMovieTarget>;
  prepareTvSeriesFn?: (accountId: string, tmdbId: number) => ReturnType<typeof prepareSeriesTarget>;
  queueMovieFn?: typeof queueMovieAcquisition;
  reserveMovieFn?: typeof reserveMovie;
  queueSeriesFn?: typeof queueSeriesInitialization;
  deps?: AssistantPowerToolsDeps;
}

type CompatibleCreateUserMessageInput = Parameters<WorkflowRepository["createUserMessage"]>[0] & {
  deleteOldOnSuccess?: boolean;
};

function mediaTypeFilters(mediaType: "movie" | "tv"): string[] {
  return mediaType === "movie" ? ["movie"] : ["tv", "anime"];
}

function titleKeyFor(tmdbId: number, mediaType: "movie" | "tv"): string {
  return mediaType === "movie" ? `tmdb_movie_${tmdbId}` : `tmdb_tv_${tmdbId}`;
}

function scrubError(error: unknown, secrets: readonly string[] = []): string {
  let raw = error instanceof Error ? error.message : String(error);
  for (const s of secrets) {
    const clean = s.trim();
    if (clean.length < 4) continue;
    raw = raw.split(clean).join("[已脱敏]");
    const enc = encodeURIComponent(clean);
    if (enc !== clean) {
      raw = raw.split(enc).join("[已脱敏]");
    }
  }
  return redactSensitiveString(raw, 280);
}

function normalizeNameForMatch(value: string): string {
  return value.trim().toLowerCase().replace(/[\s._\-:：()（）[\]【】]+/g, "");
}

function parsePendingCandidate(raw: unknown): {
  tmdbId: number | null;
  mediaType: string | null;
  title: string | null;
  year: number | null;
} | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const tmdbRaw = Number(obj.tmdbId);
  const yearRaw = obj.year !== null && obj.year !== undefined ? Number(obj.year) : NaN;
  return {
    tmdbId: Number.isInteger(tmdbRaw) && tmdbRaw > 0 ? tmdbRaw : null,
    mediaType: typeof obj.mediaType === "string" ? obj.mediaType : null,
    title: typeof obj.title === "string" ? obj.title : null,
    year: Number.isFinite(yearRaw) ? yearRaw : null,
  };
}

function isOpenListNotFoundError(error: unknown): boolean {
  if (error instanceof OpenListError) {
    if (error.statusCode === 404 || error.apiCode === 404) return true;
    if (
      error.code === "API_ERROR" &&
      /(?:not\s*found|no\s*such|不存在|找不到|object\s+not\s+found)/i.test(error.message)
    ) {
      return true;
    }
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /(?:object\s+not\s+found|no\s+such\s+file|404\s+not\s+found|文件不存在)/i.test(msg);
}

async function defaultCheckLocalFileExists(
  absPath: string,
): Promise<{ exists: boolean; sizeBytes: number | null }> {
  try {
    const info = await stat(/*turbopackIgnore: true*/ absPath);
    return { exists: info.isFile(), sizeBytes: info.isFile() ? info.size : null };
  } catch {
    return { exists: false, sizeBytes: null };
  }
}

async function defaultCreateOpenListClient(
  accountId: string,
  store: StrmStore,
): Promise<OpenListClient | null> {
  const settings = await store.findSettings(accountId).catch(() => null);
  if (!settings || !settings.openlistBaseUrl.trim()) {
    return null;
  }
  const masterSecret = await store.resolveMasterSecret();
  const decrypt = (enc: string | null): string | null => {
    if (!enc || !enc.trim()) return null;
    try {
      return decryptStrmSecret(enc, masterSecret);
    } catch {
      return null;
    }
  };
  return createOpenListClient({
    baseUrl: settings.openlistBaseUrl,
    authMode: settings.openlistAuthMode,
    token: decrypt(settings.openlistTokenEncrypted),
    username: settings.openlistUsername.trim() || null,
    password: decrypt(settings.openlistPasswordEncrypted),
    timeoutMs: 8_000,
  });
}

/**
 * 在当前账号的真实网盘维度上安全取消作品追踪（兼容多盘与旧无盘行）。
 * 防止传入 `connectedStorageId: null` 时漏删绑定在具体网盘上的 `tracked_seasons` 行。
 */
export async function untrackTitleAcrossScopes(
  repository: Pick<WorkflowRepository, "listTrackedSeasonStates" | "untrackTitle">,
  input: {
    accountId: string;
    tmdbId: number;
    mediaType: "movie" | "tv";
    connectedStorageId?: string | null;
    seasonNumber?: number;
  },
): Promise<{
  status: "untracked" | "not_found" | "in_flight";
  removedSeasons: number;
  touchedStorageIds: Array<string | null>;
}> {
  const wantMovie = input.mediaType === "movie";
  const allStates = await repository.listTrackedSeasonStates(input.accountId).catch(() => [] as TrackedSeasonState[]);
  const matchedStates = allStates.filter(
    (s) =>
      s.title.tmdbId === input.tmdbId &&
      (s.title.type === "movie") === wantMovie &&
      (input.connectedStorageId === undefined ||
        input.connectedStorageId === null ||
        s.connectedStorageId === input.connectedStorageId) &&
      (input.seasonNumber === undefined || s.season.seasonNumber === input.seasonNumber),
  );

  const storageSet = new Set<string | null>();
  for (const st of matchedStates) {
    storageSet.add(st.connectedStorageId ?? null);
  }
  if (storageSet.size === 0 && input.connectedStorageId !== undefined) {
    storageSet.add(input.connectedStorageId);
  }
  if (storageSet.size === 0) {
    return { status: "not_found", removedSeasons: 0, touchedStorageIds: [] };
  }

  let removedSeasons = 0;
  const touchedStorageIds: Array<string | null> = [];
  for (const sid of storageSet) {
    const res = await repository.untrackTitle(
      input.tmdbId,
      { accountId: input.accountId, connectedStorageId: sid },
      input.mediaType,
      input.seasonNumber,
    );
    if (res.status === "in_flight") {
      return { status: "in_flight", removedSeasons, touchedStorageIds };
    }
    if (res.status === "untracked") {
      removedSeasons += res.removedSeasons;
      touchedStorageIds.push(sid);
    }
  }
  return {
    status: touchedStorageIds.length > 0 ? "untracked" : "not_found",
    removedSeasons,
    touchedStorageIds,
  };
}

/** 清理巡影数据库内某部作品（或单季）的幽灵索引记录（不碰真实云端文件）。 */
export async function cleanupTitleGhostIndexRows(
  pool: Pool,
  input: {
    accountId: string;
    tmdbId: number;
    mediaType: "movie" | "tv";
    connectedStorageId?: string;
    seasonNumber?: number;
  },
): Promise<{ organizedDeleted: number; bindingsDeleted: number; namingDeleted: number }> {
  if (!pool || typeof pool.query !== "function") {
    return { organizedDeleted: 0, bindingsDeleted: 0, namingDeleted: 0 };
  }
  const titleId = titleKeyFor(input.tmdbId, input.mediaType);
  const types = mediaTypeFilters(input.mediaType);

  if (input.seasonNumber !== undefined) {
    // 单季清理：严禁清空其他健康季的索引行，也不按整剧清理无季号列的 naming 表
    const seasonId = `${titleId}_s${input.seasonNumber}`;
    const orgParams = input.connectedStorageId
      ? [input.accountId, titleId, seasonId, String(input.tmdbId), types, input.seasonNumber, input.connectedStorageId]
      : [input.accountId, titleId, seasonId, String(input.tmdbId), types, input.seasonNumber];
    const orgStorageClause = input.connectedStorageId ? " AND connected_storage_id = $7" : "";

    const bindParams = input.connectedStorageId
      ? [input.accountId, input.tmdbId, types, seasonId, input.connectedStorageId]
      : [input.accountId, input.tmdbId, types, seasonId];
    const bindStorageClause = input.connectedStorageId ? " AND connected_storage_id = $5" : "";

    const [orgRes, bindRes] = await Promise.all([
      pool
        .query(
          `DELETE FROM library_organized_index
            WHERE account_id = $1
              AND (
                tracked_season_id = $3
                OR (
                  (media_title_id = $2 OR ((identity->>'tmdbId') = $4 AND (identity->>'mediaType') = ANY($5::text[])))
                  AND (identity->>'seasonNumber') = $6::text
                )
              )${orgStorageClause}`,
          orgParams,
        )
        .catch(() => ({ rowCount: 0 })),
      pool
        .query(
          `DELETE FROM library_file_bindings
            WHERE account_id = $1 AND tmdb_id = $2 AND media_type = ANY($3::text[])
              AND tracked_season_id = $4${bindStorageClause}`,
          bindParams,
        )
        .catch(() => ({ rowCount: 0 })),
    ]);

    return {
      organizedDeleted: orgRes.rowCount ?? 0,
      bindingsDeleted: bindRes.rowCount ?? 0,
      namingDeleted: 0,
    };
  }

  const orgParams = input.connectedStorageId
    ? [input.accountId, titleId, String(input.tmdbId), types, input.connectedStorageId]
    : [input.accountId, titleId, String(input.tmdbId), types];
  const orgStorageClause = input.connectedStorageId ? " AND connected_storage_id = $5" : "";

  const typedParams = input.connectedStorageId
    ? [input.accountId, input.tmdbId, types, input.connectedStorageId]
    : [input.accountId, input.tmdbId, types];
  const typedStorageClause = input.connectedStorageId ? " AND connected_storage_id = $4" : "";

  const [orgRes, bindRes, namingRes] = await Promise.all([
    pool
      .query(
        `DELETE FROM library_organized_index
          WHERE account_id = $1
            AND (media_title_id = $2 OR ((identity->>'tmdbId') = $3 AND (identity->>'mediaType') = ANY($4::text[])))${orgStorageClause}`,
        orgParams,
      )
      .catch(() => ({ rowCount: 0 })),
    pool
      .query(
        `DELETE FROM library_file_bindings WHERE account_id = $1 AND tmdb_id = $2 AND media_type = ANY($3::text[])${typedStorageClause}`,
        typedParams,
      )
      .catch(() => ({ rowCount: 0 })),
    pool
      .query(
        `DELETE FROM library_acquisition_naming_files WHERE account_id = $1 AND tmdb_id = $2 AND media_type = ANY($3::text[])${typedStorageClause}`,
        typedParams,
      )
      .catch(() => ({ rowCount: 0 })),
  ]);

  return {
    organizedDeleted: orgRes.rowCount ?? 0,
    bindingsDeleted: bindRes.rowCount ?? 0,
    namingDeleted: namingRes.rowCount ?? 0,
  };
}

/** 汇总当前账号某部作品的全部权威登记文件（严格限定 accountId + tmdbId + mediaType）。 */
async function collectOwnedMediaFiles(
  pool: Pool,
  strmStore: StrmStore | null,
  input: {
    accountId: string;
    tmdbId: number;
    mediaType: "movie" | "tv";
    connectedStorageId?: string;
  },
): Promise<{
  files: OwnedMediaFileRecord[];
  organizedCount: number;
  acquisitionCount: number;
  scanBoundCount: number;
}> {
  const byKey = new Map<string, OwnedMediaFileRecord>();
  const types = mediaTypeFilters(input.mediaType);
  const titleId = titleKeyFor(input.tmdbId, input.mediaType);
  const hasPoolQuery = Boolean(pool && typeof pool.query === "function");

  let organizedCount = 0;
  let acquisitionCount = 0;
  let scanBoundCount = 0;

  if (hasPoolQuery) {
    const orgParams = input.connectedStorageId
      ? [input.accountId, titleId, String(input.tmdbId), types, input.connectedStorageId]
      : [input.accountId, titleId, String(input.tmdbId), types];
    const orgStorageFilter = input.connectedStorageId ? " AND connected_storage_id = $5" : "";

    const typedParams = input.connectedStorageId
      ? [input.accountId, input.tmdbId, types, input.connectedStorageId]
      : [input.accountId, input.tmdbId, types];
    const typedStorageFilter = input.connectedStorageId ? " AND connected_storage_id = $4" : "";

    const [orgRows, acqRows, bindRows] = await Promise.all([
      pool
        .query<{
          connected_storage_id: string;
          file_id: string;
          parent_directory_id: string;
          target_root_id: string;
          organized_name: string;
          organized_relative_path: string;
        }>(
          `SELECT connected_storage_id, file_id, parent_directory_id, target_root_id, organized_name, organized_relative_path
             FROM library_organized_index
            WHERE account_id = $1
              AND (media_title_id = $2 OR ((identity->>'tmdbId') = $3 AND (identity->>'mediaType') = ANY($4::text[])))
              ${orgStorageFilter}`,
          orgParams,
        )
        .catch(() => ({ rows: [] })),
      pool
        .query<{
          connected_storage_id: string;
          file_id: string;
          target_directory_id: string;
          target_name: string;
          kind: string;
          status: string;
        }>(
          `SELECT connected_storage_id, file_id, target_directory_id, target_name, kind, status
             FROM library_acquisition_naming_files
            WHERE account_id = $1 AND tmdb_id = $2 AND media_type = ANY($3::text[])
              AND status IN ('verified', 'planned')
              ${typedStorageFilter}`,
          typedParams,
        )
        .catch(() => ({ rows: [] })),
      pool
        .query<{
          connected_storage_id: string;
          file_id: string;
          parent_directory_id: string;
          size_bytes: string | number | null;
          scan_name: string | null;
          scan_path: string | null;
          is_directory: boolean | null;
        }>(
          `SELECT b.connected_storage_id, b.file_id, b.parent_directory_id, b.size_bytes,
                  sf.name AS scan_name, sf.path AS scan_path, sf.is_directory
             FROM library_file_bindings b
             LEFT JOIN library_scan_files sf
               ON sf.account_id = b.account_id
              AND sf.connected_storage_id = b.connected_storage_id
              AND sf.file_id = b.file_id
            WHERE b.account_id = $1 AND b.tmdb_id = $2 AND b.media_type = ANY($3::text[])
              ${input.connectedStorageId ? " AND b.connected_storage_id = $4" : ""}`,
          typedParams,
        )
        .catch(() => ({ rows: [] })),
    ]);

    organizedCount = orgRows.rows.length;
    acquisitionCount = acqRows.rows.length;
    scanBoundCount = bindRows.rows.length;

    for (const r of orgRows.rows) {
      const key = `${r.connected_storage_id}\0${r.file_id}`;
      byKey.set(key, {
        fileId: r.file_id,
        connectedStorageId: r.connected_storage_id,
        parentDirectoryId: r.parent_directory_id || null,
        targetRootId: r.target_root_id || null,
        fileName: r.organized_name,
        relativePath: r.organized_relative_path || null,
        sizeBytes: null,
        isDirectory: false,
        source: "organized_index",
      });
    }

    for (const r of bindRows.rows) {
      const key = `${r.connected_storage_id}\0${r.file_id}`;
      const existing = byKey.get(key);
      const parsedSize = r.size_bytes !== null && r.size_bytes !== undefined ? Number(r.size_bytes) : null;
      const safeSize = parsedSize !== null && Number.isFinite(parsedSize) ? parsedSize : null;
      if (existing) {
        if (existing.sizeBytes === null && safeSize !== null) existing.sizeBytes = safeSize;
        if (r.is_directory === true) existing.isDirectory = true;
        continue;
      }
      byKey.set(key, {
        fileId: r.file_id,
        connectedStorageId: r.connected_storage_id,
        parentDirectoryId: r.parent_directory_id || null,
        targetRootId: null,
        fileName: r.scan_name ?? r.file_id,
        relativePath: r.scan_path ?? null,
        sizeBytes: safeSize,
        isDirectory: Boolean(r.is_directory),
        source: "file_binding",
      });
    }

    for (const r of acqRows.rows) {
      const key = `${r.connected_storage_id}\0${r.file_id}`;
      if (byKey.has(key)) continue;
      byKey.set(key, {
        fileId: r.file_id,
        connectedStorageId: r.connected_storage_id,
        parentDirectoryId: r.target_directory_id || null,
        targetRootId: null,
        fileName: r.target_name || r.file_id,
        relativePath: null,
        sizeBytes: null,
        isDirectory: false,
        source: "acquisition_naming",
      });
    }
  }

  if (strmStore) {
    const entries = await strmStore
      .findEntriesByMedia(input.accountId, input.mediaType, input.tmdbId, { status: "active" })
      .catch(() => [] as StrmEntryRecord[]);
    for (const entry of entries) {
      if (!entry.remoteFileId) continue;
      if (input.connectedStorageId && entry.connectedStorageId !== input.connectedStorageId) continue;
      const key = `${entry.connectedStorageId}\0${entry.remoteFileId}`;
      if (byKey.has(key)) continue;
      byKey.set(key, {
        fileId: entry.remoteFileId,
        connectedStorageId: entry.connectedStorageId,
        parentDirectoryId: null,
        targetRootId: null,
        fileName: entry.remotePath.split("/").pop() || entry.localStrmPath.split("/").pop() || entry.remoteFileId,
        relativePath: entry.remotePath || null,
        sizeBytes: entry.fileSizeBytes ?? null,
        isDirectory: false,
        source: "strm_entry",
      });
    }
  }

  return {
    files: [...byKey.values()],
    organizedCount,
    acquisitionCount,
    scanBoundCount,
  };
}

/** 收集当前账号所有受保护根目录 ID（网盘根、电影/剧集/动漫根、扫描根、映射根） */
async function collectProtectedRootIds(
  pool: Pool,
  strmStore: StrmStore | null,
  storages: readonly ConnectedStorage[],
  accountId: string,
): Promise<Set<string>> {
  const protectedIds = new Set<string>(ROOT_SENTINEL_IDS);
  for (const s of storages) {
    if (s.rootCid?.trim()) protectedIds.add(s.rootCid.trim());
    if (s.moviesCid?.trim()) protectedIds.add(s.moviesCid.trim());
    if (s.tvCid?.trim()) protectedIds.add(s.tvCid.trim());
    if (s.animeCid?.trim()) protectedIds.add(s.animeCid.trim());
  }

  if (pool && typeof pool.query === "function") {
    const scanStore = new PostgresScanStore(pool);
    for (const s of storages) {
      const configs = await scanStore
        .listConfigurations({ accountId, connectedStorageId: s.id }, 100)
        .catch(() => []);
      for (const cfg of configs) {
        for (const root of cfg.sourceRoots) {
          if (root.directoryId?.trim()) protectedIds.add(root.directoryId.trim());
        }
        if (cfg.movieTargetDirectoryId?.trim()) protectedIds.add(cfg.movieTargetDirectoryId.trim());
        if (cfg.tvTargetDirectoryId?.trim()) protectedIds.add(cfg.tvTargetDirectoryId.trim());
      }
    }
  }

  if (strmStore) {
    const mappings = await strmStore.listMappings(accountId).catch(() => [] as StrmDirectoryMapping[]);
    for (const m of mappings) {
      if (m.remoteRootId?.trim()) protectedIds.add(m.remoteRootId.trim());
    }
  }

  return protectedIds;
}

/** 收集单个网盘的合法授权根目录（绝不把任意未验证父目录塞进授权根） */
async function collectAuthorizedRootsForStorage(
  pool: Pool,
  strmStore: StrmStore | null,
  storage: ConnectedStorage,
  extraTargetRoots: readonly string[],
): Promise<string[]> {
  const roots = new Set<string>();
  if (storage.moviesCid?.trim()) roots.add(storage.moviesCid.trim());
  if (storage.tvCid?.trim()) roots.add(storage.tvCid.trim());
  if (storage.animeCid?.trim()) roots.add(storage.animeCid.trim());
  if (storage.rootCid?.trim()) roots.add(storage.rootCid.trim());
  for (const r of extraTargetRoots) {
    if (r.trim()) roots.add(r.trim());
  }

  if (pool && typeof pool.query === "function") {
    const scanStore = new PostgresScanStore(pool);
    const configs = await scanStore
      .listConfigurations({ accountId: storage.accountId, connectedStorageId: storage.id }, 100)
      .catch(() => []);
    for (const cfg of configs) {
      for (const root of cfg.sourceRoots) {
        if (root.directoryId?.trim()) roots.add(root.directoryId.trim());
      }
      if (cfg.movieTargetDirectoryId?.trim()) roots.add(cfg.movieTargetDirectoryId.trim());
      if (cfg.tvTargetDirectoryId?.trim()) roots.add(cfg.tvTargetDirectoryId.trim());
    }
  }

  if (strmStore) {
    const mappings = await strmStore
      .listMappings(storage.accountId, { connectedStorageId: storage.id })
      .catch(() => [] as StrmDirectoryMapping[]);
    for (const m of mappings) {
      if (m.remoteRootId?.trim()) roots.add(m.remoteRootId.trim());
    }
  }

  return [...roots];
}

/** 对 listed 写范围网盘（光鸭/123/天翼）沿父目录祖先链预热列目录，确保删文件时写范围保护实证通过 */
async function primeListedParentDirectories(
  pool: Pool,
  scope: OrganizationScope,
  targetDirIds: readonly string[],
  authorizedRoots: readonly string[],
  executor: StorageExecutor,
): Promise<void> {
  if (!executor.listDirectoryPage || targetDirIds.length === 0) return;
  const rootSet = new Set(authorizedRoots);
  const parentMap = new Map<string, string | null>();
  if (pool && typeof pool.query === "function") {
    const [dirBindings, scanDirs] = await Promise.all([
      pool
        .query<{ directory_id: string; parent_directory_id: string | null }>(
          `SELECT directory_id, parent_directory_id FROM library_directory_bindings
            WHERE account_id = $1 AND connected_storage_id = $2`,
          [scope.accountId, scope.connectedStorageId],
        )
        .catch(() => ({ rows: [] as Array<{ directory_id: string; parent_directory_id: string | null }> })),
      pool
        .query<{ directory_id: string; parent_directory_id: string | null }>(
          `SELECT DISTINCT directory_id, parent_directory_id FROM library_scan_directories
            WHERE account_id = $1 AND connected_storage_id = $2`,
          [scope.accountId, scope.connectedStorageId],
        )
        .catch(() => ({ rows: [] as Array<{ directory_id: string; parent_directory_id: string | null }> })),
    ]);
    for (const row of dirBindings.rows) parentMap.set(row.directory_id, row.parent_directory_id);
    for (const row of scanDirs.rows) {
      if (!parentMap.has(row.directory_id)) parentMap.set(row.directory_id, row.parent_directory_id);
    }
  }

  const listed = new Set<string>();
  const listOne = async (dirId: string) => {
    if (listed.has(dirId)) return;
    listed.add(dirId);
    let page = 0;
    let cursor: string | undefined;
    for (let guard = 0; guard < 30; guard += 1) {
      const res = await executor.listDirectoryPage!({
        directoryId: dirId,
        page,
        pageSize: 200,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (res.nextPage === null) break;
      page = res.nextPage;
      cursor = res.nextCursor;
    }
  };

  for (const dirId of targetDirIds) {
    const chain: string[] = [];
    const seen = new Set<string>();
    let current: string | null = dirId;
    while (current && !seen.has(current)) {
      seen.add(current);
      chain.unshift(current);
      if (rootSet.has(current)) break;
      current = parentMap.get(current) ?? null;
    }
    for (const ancestor of chain) {
      try {
        await listOne(ancestor);
      } catch {
        // 单目录预热失败交给后续 deleteFiles 的写范围保护把关
      }
    }
  }
}

async function cleanupDeletedFileRowsInDb(
  pool: Pool,
  scope: OrganizationScope,
  deletedIds: readonly string[],
): Promise<void> {
  if (!pool || typeof pool.query !== "function" || deletedIds.length === 0) return;
  await Promise.all([
    pool
      .query(
        "DELETE FROM library_file_bindings WHERE account_id = $1 AND connected_storage_id = $2 AND file_id = ANY($3::text[])",
        [scope.accountId, scope.connectedStorageId, deletedIds],
      )
      .catch(() => undefined),
    pool
      .query(
        "DELETE FROM library_organized_index WHERE account_id = $1 AND connected_storage_id = $2 AND file_id = ANY($3::text[])",
        [scope.accountId, scope.connectedStorageId, deletedIds],
      )
      .catch(() => undefined),
    pool
      .query(
        "DELETE FROM library_scan_files WHERE account_id = $1 AND connected_storage_id = $2 AND file_id = ANY($3::text[])",
        [scope.accountId, scope.connectedStorageId, deletedIds],
      )
      .catch(() => undefined),
    pool
      .query(
        "DELETE FROM library_acquisition_naming_files WHERE account_id = $1 AND connected_storage_id = $2 AND file_id = ANY($3::text[])",
        [scope.accountId, scope.connectedStorageId, deletedIds],
      )
      .catch(() => undefined),
  ]);
}

async function defaultCleanupLocalStrmEntries(input: {
  accountId: string;
  strmRoot: string;
  store: StrmStore;
  entries: readonly StrmEntryRecord[];
  mappings: readonly StrmDirectoryMapping[];
}): Promise<{ removedCount: number; embyPaths: string[] }> {
  if (input.entries.length === 0) {
    return { removedCount: 0, embyPaths: [] };
  }
  const settings = await input.store.findSettings(input.accountId).catch(() => null);
  if (!settings?.enabled) {
    return { removedCount: 0, embyPaths: [] };
  }

  const mappingById = new Map(input.mappings.map((m) => [m.id, m]));
  const embyPaths = new Set<string>();
  const directCleanupEntries: StrmEntryRecord[] = [];
  const handledRemoteIds = new Set<string>();
  let removedCount = 0;

  for (const entry of input.entries) {
    const mapping = mappingById.get(entry.mappingId);
    if (mapping) {
      const mappedEmby = mapLocalRelPathToEmbyPath(entry.localStrmPath, mapping);
      if (mappedEmby) embyPaths.add(mappedEmby);
    }
    if (entry.remoteFileId) {
      const remoteKey = `${entry.connectedStorageId}\0${entry.remoteFileId}`;
      if (!handledRemoteIds.has(remoteKey)) {
        handledRemoteIds.add(remoteKey);
        // 优先经由 onOrganizationFileReplacedForStrm 清理，确保带内部清理标记防止反向删片误触发
        await onOrganizationFileReplacedForStrm(
          { accountId: input.accountId, connectedStorageId: entry.connectedStorageId },
          entry.remoteFileId,
        ).catch(() => undefined);
      }
      // 回查真实条目状态，仅在确认已转为 deleted_cloud 时累加，绝不虚报；若超过 5000 条早退则降级精确清理
      const updated = await input.store.getEntry(input.accountId, entry.id).catch(() => null);
      if (updated && updated.status !== "active") {
        removedCount += 1;
      } else {
        directCleanupEntries.push(entry);
      }
    } else {
      directCleanupEntries.push(entry);
    }
  }

  if (directCleanupEntries.length > 0) {
    const cleanedIds: string[] = [];
    for (const entry of directCleanupEntries) {
      const mapping = mappingById.get(entry.mappingId);
      if (mapping) {
        await cleanupDeletedStrmArtifacts({
          strmRoot: input.strmRoot,
          mappingLocalSubpath: mapping.localSubpath,
          localStrmRelPath: entry.localStrmPath,
          removeStrmItself: true,
        }).catch(() => undefined);
      }
      cleanedIds.push(entry.id);
    }
    const marked = await input.store
      .markEntriesStatusByIds(input.accountId, cleanedIds, "deleted_cloud")
      .catch(() => 0);
    removedCount += marked;
  }

  return { removedCount, embyPaths: [...embyPaths] };
}

async function queryEmbyPresence(input: {
  accountId: string;
  tmdbId: number;
  repository: WorkflowRepository;
  readMediaServerCfg?: AssistantPowerToolsDeps["readMediaServerCfg"];
  fetchImpl?: typeof fetch;
}): Promise<EmbyPresenceCheckResult> {
  const cfg = input.readMediaServerCfg
    ? await input.readMediaServerCfg(input.accountId, input.repository)
    : await readMediaServerConfig(getAccountScopedSettings(input.accountId, input.repository));

  if (!cfg.emby) {
    return { configured: false, checked: false, found: false, items: [], error: null };
  }

  const valid = validateMediaServerUrl(cfg.emby.url);
  if (!valid.ok) {
    return { configured: true, checked: false, found: false, items: [], error: valid.message };
  }

  const apiKey = cfg.emby.apiKey.trim();
  const fetchFn = input.fetchImpl ?? fetch;
  const url = `${valid.url}/Items?Recursive=true&AnyProviderIdEquals=tmdb.${encodeURIComponent(String(input.tmdbId))}&IncludeItemTypes=Movie,Series&Fields=Path,ProviderIds`;

  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: {
        "X-Emby-Token": apiKey,
        Accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(EMBY_QUERY_TIMEOUT_MS),
    });

    if (!res.ok) {
      return {
        configured: true,
        checked: true,
        found: false,
        items: [],
        error: `Emby 查询返回 HTTP ${res.status}`,
      };
    }

    const parsed = (await res.json()) as {
      Items?: Array<{
        Id?: unknown;
        Name?: unknown;
        Type?: unknown;
        ProductionYear?: unknown;
        Path?: unknown;
        ProviderIds?: unknown;
      }>;
    };
    const rawItems = Array.isArray(parsed?.Items) ? parsed.Items : [];
    const items: EmbyPresenceItem[] = rawItems.slice(0, 10).map((it) => {
      const providerIds: Record<string, string> = {};
      if (it.ProviderIds && typeof it.ProviderIds === "object" && !Array.isArray(it.ProviderIds)) {
        for (const [k, v] of Object.entries(it.ProviderIds as Record<string, unknown>)) {
          if (typeof v === "string" && v.trim()) {
            providerIds[k] = v.trim();
          }
        }
      }
      return {
        id: typeof it.Id === "string" || typeof it.Id === "number" ? String(it.Id) : "",
        name: typeof it.Name === "string" ? it.Name : "未知",
        type: typeof it.Type === "string" ? it.Type : "Unknown",
        year: typeof it.ProductionYear === "number" && Number.isFinite(it.ProductionYear) ? it.ProductionYear : null,
        path: typeof it.Path === "string" ? it.Path : null,
        providerIds,
      };
    });

    return {
      configured: true,
      checked: true,
      found: items.length > 0,
      items,
      error: null,
    };
  } catch (error) {
    return {
      configured: true,
      checked: true,
      found: false,
      items: [],
      error: scrubError(error, [apiKey]),
    };
  }
}

/**
 * 构建 6 个高权限 AI 运维工具（全部严格闭包绑定 accountId、演练/演示禁写、全量审计日志）。
 */
export function createAssistantPowerTools(input: CreateAssistantPowerToolsInput): ToolSet {
  const {
    accountId,
    resolveRepo,
    resolvePool,
    isRehearsal,
    nowFn,
    executeWithReceipt,
    deps = {},
  } = input;

  const isDemo = deps.isDemo ?? isDemoMode;
  const logRecord = deps.recordLog ?? recordSystemLog;
  const logQuery = deps.queryLogs ?? querySystemLogs;
  const resolveStrmStoreSafe = (pool: Pool): StrmStore | null => {
    if (deps.strmStore) return deps.strmStore;
    if (!pool || typeof pool.query !== "function") return null;
    try {
      return getStrmStore(pool);
    } catch {
      return null;
    }
  };

  const writeAuditLog = (
    level: "info" | "warn" | "error",
    category: SystemLogCategory,
    action: string,
    message: string,
    context?: Record<string, unknown>,
  ) => {
    try {
      logRecord({
        level,
        category,
        source: "server",
        accountId,
        action,
        message,
        ...(context ? { context } : {}),
      });
    } catch {
      // 审计日志自身异常不阻断主流程
    }
  };

  const resolveSearchMedia = async (query: string): Promise<MediaSearchCandidate[]> => {
    if (input.searchMediaFn) return input.searchMediaFn(accountId, query);
    const repository = resolveRepo();
    const scoped = getAccountScopedSettings(accountId, repository);
    const accesses = await getTmdbAccesses(scoped);
    return createTmdbSearchProvider(accesses).searchMedia({ query });
  };

  return {
    // 13. 四层穿透核验诊断工具（账本 + 实盘/OpenList + STRM/刮削 + Emby）
    verify_media_presence: tool({
      description:
        "穿透核验某部影视作品在【①巡影数据库账本、②真实网盘/OpenList 文件、③本地 STRM 与刮削/冲突、④Emby 实时媒体库】四层的真实状态，返回明确诊断码（如 ghost_record 幽灵假记录、pending_confirmation 待确认、missing_strm 缺 STRM、strm_conflict 冲突、missing_in_emby Emby 未收录、drive_unreachable 网盘不可达、healthy 正常）及一步修复建议。",
      inputSchema: z.object({
        tmdbId: z.number().int().positive().optional().describe("作品 TMDB ID；若未知可仅传 query 自动定位"),
        mediaType: z.enum(["movie", "tv"]).optional().describe("媒体类型：movie 或 tv"),
        query: z.string().trim().min(1).max(120).optional().describe("片名关键词（未提供 tmdbId 时用于自动搜索定位）"),
        checkCloud: z.boolean().optional().describe("是否穿透查验真实网盘/OpenList 文件，默认 true"),
        checkEmby: z.boolean().optional().describe("是否实时查询 Emby 媒体库，默认 true"),
      }),
      execute: async (args) =>
        executeWithReceipt("verify_media_presence", false, async () => {
          if (args.tmdbId === undefined && !args.query) {
            return {
              ok: false,
              summary: "缺少核验目标",
              error: "请至少提供 tmdbId 或片名 query。",
            };
          }

          const repository = resolveRepo();
          const pool = resolvePool();
          const strmStore = resolveStrmStoreSafe(pool);
          const strmRoot = deps.strmRoot ?? (await resolveConfiguredStrmRoot());
          const checkCloud = args.checkCloud !== false;
          const checkEmby = args.checkEmby !== false;

          const [allTrackedStates, rawStorages] = await Promise.all([
            repository.listTrackedSeasonStates(accountId).catch(() => [] as TrackedSeasonState[]),
            repository.listConnectedStorages(accountId).catch(() => [] as ConnectedStorage[]),
          ]);
          const validStorages = rawStorages.filter((s) => isRegisteredStorageProvider(s.provider));
          const storageById = new Map(validStorages.map((s) => [s.id, s]));

          // Step 0: 解析目标 tmdbId / mediaType / title
          let targetTmdbId = args.tmdbId;
          let targetMediaType = args.mediaType;
          let targetTitle = args.query ?? "";
          let otherCandidates: Array<{ tmdbId: number; mediaType: "movie" | "tv"; title: string; year: number | null }> = [];

          if (targetTmdbId === undefined && args.query) {
            const normQuery = normalizeNameForMatch(args.query);
            const trackedHits = allTrackedStates.filter((s) => {
              if (targetMediaType) {
                const kind = s.title.type === "movie" ? "movie" : "tv";
                if (kind !== targetMediaType) return false;
              }
              const names = [s.title.title, s.title.originalTitle, ...s.title.aliases].filter(Boolean);
              return names.some((n) => {
                const norm = normalizeNameForMatch(n);
                return norm === normQuery || norm.includes(normQuery) || normQuery.includes(norm);
              });
            });

            if (trackedHits.length > 0) {
              const exact = trackedHits.find((s) => normalizeNameForMatch(s.title.title) === normQuery) ?? trackedHits[0]!;
              targetTmdbId = exact.title.tmdbId;
              targetMediaType = exact.title.type === "movie" ? "movie" : "tv";
              targetTitle = exact.title.title;
            } else {
              const searchRes = await resolveSearchMedia(args.query).catch(() => [] as MediaSearchCandidate[]);
              const filtered = targetMediaType
                ? searchRes.filter((item) => item.mediaType === targetMediaType)
                : searchRes;
              if (filtered.length > 0) {
                const first = filtered[0]!;
                targetTmdbId = first.tmdbId;
                targetMediaType = first.mediaType;
                targetTitle = first.title;
                otherCandidates = filtered.slice(1, 5).map((c) => ({
                  tmdbId: c.tmdbId,
                  mediaType: c.mediaType,
                  title: c.title,
                  year: c.year ?? null,
                }));
              }
            }
          }

          if (targetTmdbId === undefined) {
            return {
              ok: true,
              diagnosis: "not_in_library" as MediaPresenceDiagnosis,
              target: { tmdbId: null, mediaType: targetMediaType ?? null, title: args.query ?? "" },
              recommendedAction: "未在巡影库与 TMDB 中定位到该片，请核对片名或提供更准确的年份/TMDB ID 后再试。",
              summary: `未找到与「${args.query ?? ""}」匹配的影视作品`,
            };
          }

          // 若未提供 mediaType，优先从已追踪记录推断
          if (!targetMediaType) {
            const matchedState = allTrackedStates.find((s) => s.title.tmdbId === targetTmdbId);
            targetMediaType = matchedState ? (matchedState.title.type === "movie" ? "movie" : "tv") : "movie";
            if (!targetTitle && matchedState) targetTitle = matchedState.title.title;
          }

          const matchedTracked = allTrackedStates.filter(
            (s) =>
              s.title.tmdbId === targetTmdbId &&
              (s.title.type === "movie") === (targetMediaType === "movie"),
          );
          if (!targetTitle && matchedTracked[0]) {
            targetTitle = matchedTracked[0].title.title;
          }
          const titleAliases = [
            ...new Set([
              targetTitle,
              ...matchedTracked.flatMap((s) => [s.title.title, s.title.originalTitle, ...s.title.aliases]),
            ].filter(Boolean)),
          ];

          // 并行穿透 4 层
          const [ownedData, pendingAndFailed, strmData, embyData] = await Promise.all([
            // 层 1a：已登记文件账本
            collectOwnedMediaFiles(pool, strmStore, {
              accountId,
              tmdbId: targetTmdbId,
              mediaType: targetMediaType,
            }),
            // 层 1b：待确认识别项与整理失败项
            (async () => {
              const pendingItems: Array<{
                connectedStorageId: string;
                taskId: string;
                fileId: string;
                fileName: string | null;
                status: string;
                reason: string;
              }> = [];
              const failedOrgItems: Array<{
                connectedStorageId: string;
                originalName: string;
                targetName: string;
                error: string | null;
              }> = [];
              if (!pool || typeof pool.query !== "function") {
                return { pendingItems, failedOrgItems };
              }
              const normAliases = titleAliases.map(normalizeNameForMatch).filter((v) => v.length >= 2);
              const matchesTitleText = (text: string | null | undefined): boolean => {
                if (!text) return false;
                const norm = normalizeNameForMatch(text);
                return normAliases.some((a) => norm.includes(a));
              };

              const idStore = new PostgresIdentificationStore(pool);
              for (const s of validStorages) {
                const pendingPage = await idStore
                  .listPendingConfirmations(
                    { accountId, connectedStorageId: s.id },
                    { limit: 50, status: "all" },
                  )
                  .catch(() => null);
                if (pendingPage) {
                  for (const item of pendingPage.items) {
                    if (item.status !== "pending" && item.status !== "failed") continue;
                    const hitByTmdb = item.candidates.some(
                      (c) => parsePendingCandidate(c)?.tmdbId === targetTmdbId,
                    );
                    const hitByName = matchesTitleText(item.file?.name) || matchesTitleText(item.file?.path);
                    if (hitByTmdb || hitByName) {
                      pendingItems.push({
                        connectedStorageId: s.id,
                        taskId: item.taskId,
                        fileId: item.fileId,
                        fileName: item.file?.name ?? null,
                        status: item.status,
                        reason: item.reason,
                      });
                    }
                  }
                }
              }

              const failedOrgRes = await pool
                .query<{
                  connected_storage_id: string;
                  original_name: string;
                  target_name: string;
                  error: string | null;
                  identity: unknown;
                }>(
                  `SELECT connected_storage_id, original_name, target_name, error, identity
                     FROM library_organization_operations
                    WHERE account_id = $1 AND status = 'failed'
                    ORDER BY updated_at DESC
                    LIMIT 100`,
                  [accountId],
                )
                .catch(() => ({ rows: [] }));
              for (const row of failedOrgRes.rows) {
                const idObj =
                  row.identity && typeof row.identity === "object"
                    ? (row.identity as Record<string, unknown>)
                    : null;
                const hitByTmdb = Number(idObj?.tmdbId) === targetTmdbId;
                const hitByName = matchesTitleText(row.original_name) || matchesTitleText(row.target_name);
                if (hitByTmdb || hitByName) {
                  failedOrgItems.push({
                    connectedStorageId: row.connected_storage_id,
                    originalName: row.original_name,
                    targetName: row.target_name,
                    error: row.error,
                  });
                }
              }
              return { pendingItems, failedOrgItems };
            })(),
            // 层 3：本地 STRM 与刮削、冲突层
            (async () => {
              if (!strmStore) {
                return {
                  strmEnabled: false,
                  entries: [] as Array<{
                    id: string;
                    connectedStorageId: string;
                    remoteFileId: string | null;
                    openlistPath: string;
                    localStrmPath: string;
                    diskExists: boolean;
                    diskSizeBytes: number | null;
                    scrapeStatus: string;
                    embyPath: string | null;
                  }>,
                  rawEntries: [] as StrmEntryRecord[],
                  mappings: [] as StrmDirectoryMapping[],
                  pendingConflicts: [] as Array<{
                    id: string;
                    title: string;
                    episodeCode: string | null;
                    existingFile: string;
                    incomingFile: string;
                  }>,
                  scrapedRecord: null as { updatedAt: string; writtenFilesCount: number } | null,
                };
              }
              const [settings, mappings, entries, allPendingConflicts, scrapeRecord] = await Promise.all([
                strmStore.findSettings(accountId).catch(() => null),
                strmStore.listMappings(accountId).catch(() => [] as StrmDirectoryMapping[]),
                strmStore
                  .findEntriesByMedia(accountId, targetMediaType, targetTmdbId, { status: "active" })
                  .catch(() => [] as StrmEntryRecord[]),
                strmStore.listConflicts(accountId, { status: "pending", limit: 200 }).catch(() => []),
                strmStore.getScrapeRecord(accountId, targetMediaType, targetTmdbId).catch(() => null),
              ]);

              const mappingById = new Map(mappings.map((m) => [m.id, m]));
              const checkDisk = deps.checkLocalFileExists ?? defaultCheckLocalFileExists;
              const entryViews = await Promise.all(
                entries.map(async (e) => {
                  let diskExists = false;
                  let diskSizeBytes: number | null = null;
                  try {
                    const abs = resolveSafeStrmPath(strmRoot, e.localStrmPath);
                    const st = await checkDisk(abs);
                    diskExists = st.exists;
                    diskSizeBytes = st.sizeBytes;
                  } catch {
                    diskExists = false;
                  }
                  const mapping = mappingById.get(e.mappingId);
                  const embyPath = mapping ? mapLocalRelPathToEmbyPath(e.localStrmPath, mapping) : null;
                  return {
                    id: e.id,
                    connectedStorageId: e.connectedStorageId,
                    remoteFileId: e.remoteFileId,
                    openlistPath: e.openlistPath,
                    localStrmPath: e.localStrmPath,
                    diskExists,
                    diskSizeBytes,
                    scrapeStatus: e.scrapeStatus,
                    embyPath,
                  };
                }),
              );

              const normAliases = titleAliases.map(normalizeNameForMatch).filter((v) => v.length >= 2);
              const matchedConflicts = allPendingConflicts
                .filter(
                  (c) =>
                    c.tmdbId === targetTmdbId ||
                    normAliases.some((a) => normalizeNameForMatch(c.title).includes(a)),
                )
                .map((c) => ({
                  id: c.id,
                  title: c.title,
                  episodeCode: c.episodeCode,
                  existingFile: `${c.existingSide.storageLabel}/${c.existingSide.fileName}`,
                  incomingFile: `${c.incomingSide.storageLabel}/${c.incomingSide.fileName}`,
                }));

              return {
                strmEnabled: Boolean(settings?.enabled),
                entries: entryViews,
                rawEntries: entries,
                mappings,
                pendingConflicts: matchedConflicts,
                scrapedRecord: scrapeRecord
                  ? {
                      updatedAt: scrapeRecord.updatedAt,
                      writtenFilesCount: scrapeRecord.writtenFiles.length,
                    }
                  : null,
              };
            })(),
            // 层 4：Emby 实时查询层
            checkEmby
              ? queryEmbyPresence({
                  accountId,
                  tmdbId: targetTmdbId,
                  repository,
                  ...(deps.readMediaServerCfg ? { readMediaServerCfg: deps.readMediaServerCfg } : {}),
                  ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
                })
              : Promise.resolve<EmbyPresenceCheckResult>({
                  configured: false,
                  checked: false,
                  found: false,
                  items: [],
                  error: null,
                }),
          ]);

          // 层 2：真实网盘 / OpenList 实盘核验（单盘隔离不崩全局）
          const verifiedExistingFiles: Array<{
            connectedStorageId: string;
            fileId: string | null;
            fileName: string;
            sizeBytes: number | null;
            source: "drive_api" | "openlist";
          }> = [];
          const missingFiles: Array<{
            connectedStorageId: string;
            fileId: string | null;
            fileName: string;
            source: "drive_api" | "openlist";
          }> = [];
          const unreachableDrives: Array<{
            connectedStorageId: string;
            label: string;
            reason: string;
          }> = [];

          const registeredVideoFiles = ownedData.files.filter((f) => !f.isDirectory);
          const trackedStorageIds = [
            ...new Set(
              matchedTracked
                .map((s) => s.connectedStorageId)
                .filter((id): id is string => Boolean(id)),
            ),
          ];
          // 实盘核验完备性标记：存在未完成核验项或目录翻页截断时，绝不下 ghost_record 结论
          let hasUnverifiedCloudItems = false;
          let cloudListingTruncated = false;
          const pendingNoParentFiles: OwnedMediaFileRecord[] = [];

          if (checkCloud) {
            const filesByStorage = new Map<string, OwnedMediaFileRecord[]>();
            for (const f of registeredVideoFiles) {
              const list = filesByStorage.get(f.connectedStorageId) ?? [];
              list.push(f);
              filesByStorage.set(f.connectedStorageId, list);
            }

            const storagesToCheck = new Set<string>([...filesByStorage.keys(), ...trackedStorageIds]);
            const getExec = deps.getStorageExecutor ?? getLibraryStorageExecutor;

            await Promise.all(
              [...storagesToCheck].map(async (storageId) => {
                const storage = storageById.get(storageId);
                if (!storage) {
                  unreachableDrives.push({
                    connectedStorageId: storageId,
                    label: storageId,
                    reason: "网盘连接不存在或已移除",
                  });
                  return;
                }
                const label = storage.label?.trim() || storage.provider;
                if (storage.status !== "active") {
                  unreachableDrives.push({
                    connectedStorageId: storageId,
                    label,
                    reason: `网盘已冻结（${storage.frozenReason ?? "登录已失效"}）`,
                  });
                  return;
                }

                const filesForDrive = filesByStorage.get(storageId) ?? [];
                try {
                  const extraRoots = filesForDrive
                    .map((f) => f.targetRootId)
                    .filter((v): v is string => Boolean(v));
                  const authorizedRoots = await collectAuthorizedRootsForStorage(
                    pool,
                    strmStore,
                    storage,
                    extraRoots,
                  );
                  const executor = await getExec(accountId, storageId, authorizedRoots);

                  if (filesForDrive.length > 0) {
                    const byDir = new Map<string, OwnedMediaFileRecord[]>();
                    const noParent: OwnedMediaFileRecord[] = [];
                    for (const f of filesForDrive) {
                      if (f.parentDirectoryId) {
                        const list = byDir.get(f.parentDirectoryId) ?? [];
                        list.push(f);
                        byDir.set(f.parentDirectoryId, list);
                      } else {
                        noParent.push(f);
                      }
                    }

                    for (const [dirId, dirFiles] of byDir) {
                      const foundById = new Map<string, { name: string; sizeBytes: number | null }>();
                      let truncated = false;
                      if (executor.listDirectoryPage) {
                        let page = 0;
                        let cursor: string | undefined;
                        let hitCap = false;
                        for (let guard = 0; guard < 20; guard += 1) {
                          const res = await executor.listDirectoryPage({
                            directoryId: dirId,
                            page,
                            pageSize: 200,
                            ...(cursor !== undefined ? { cursor } : {}),
                          });
                          for (const it of res.items) {
                            if (!it.isDirectory) {
                              foundById.set(it.fileId, { name: it.name, sizeBytes: it.sizeBytes });
                            }
                          }
                          if (res.nextPage === null) break;
                          if (guard === 19) {
                            hitCap = true;
                            break;
                          }
                          page = res.nextPage;
                          cursor = res.nextCursor;
                        }
                        truncated = hitCap;
                      } else {
                        const videos = await executor.listVideoFiles(dirId);
                        for (const v of videos) {
                          foundById.set(v.providerFileId, { name: v.name, sizeBytes: v.sizeBytes });
                        }
                      }

                      if (truncated) {
                        cloudListingTruncated = true;
                      }

                      for (const f of dirFiles) {
                        const hit = foundById.get(f.fileId);
                        if (hit) {
                          verifiedExistingFiles.push({
                            connectedStorageId: storageId,
                            fileId: f.fileId,
                            fileName: hit.name,
                            sizeBytes: hit.sizeBytes,
                            source: "drive_api",
                          });
                        } else if (!truncated) {
                          missingFiles.push({
                            connectedStorageId: storageId,
                            fileId: f.fileId,
                            fileName: f.fileName,
                            source: "drive_api",
                          });
                        } else {
                          hasUnverifiedCloudItems = true;
                        }
                      }
                    }

                    // 缺少 parentDirectoryId 的条目留待 OpenList 核实；若无 OpenList 则记为未完成核验，绝不武断判幽灵
                    if (noParent.length > 0) {
                      pendingNoParentFiles.push(...noParent);
                    }
                  } else if (titleAliases.length > 0) {
                    // 账本有追踪但无任何文件索引：穿透探测网盘媒体根目录（含直放文件、一层子目录及两层子目录）
                    const categoryRootId =
                      targetMediaType === "movie"
                        ? storage.moviesCid
                        : (storage.tvCid || storage.animeCid);
                    if (!categoryRootId?.trim()) {
                      hasUnverifiedCloudItems = true;
                    } else {
                      const rootId = categoryRootId.trim();
                      const normAliases = titleAliases.map(normalizeNameForMatch).filter((v) => v.length >= 2);
                      const matchesAlias = (name: string) =>
                        normAliases.some((a) => normalizeNameForMatch(name).includes(a));

                      // 先查根目录下直放视频文件（接口偶发失败记为未完成核验，绝不静默当空目录）
                      const rootVideos = await executor.listVideoFiles(rootId).catch(() => {
                        hasUnverifiedCloudItems = true;
                        return [];
                      });
                      for (const v of rootVideos) {
                        if (matchesAlias(v.name)) {
                          verifiedExistingFiles.push({
                            connectedStorageId: storageId,
                            fileId: v.providerFileId,
                            fileName: v.name,
                            sizeBytes: v.sizeBytes,
                            source: "drive_api",
                          });
                        }
                      }

                      // 再查子目录（含两层嵌套目录，如 剧集/Season 1 或 分类/片名）
                      if (verifiedExistingFiles.length === 0) {
                        const childDirs = await executor.listChildDirectories(rootId);
                        const matchedDirs = childDirs.filter((d) => matchesAlias(d.name));
                        for (const dir of matchedDirs.slice(0, 5)) {
                          const videos = await executor.listVideoFiles(dir.id).catch(() => {
                            hasUnverifiedCloudItems = true;
                            return [];
                          });
                          for (const v of videos.slice(0, 20)) {
                            verifiedExistingFiles.push({
                              connectedStorageId: storageId,
                              fileId: v.providerFileId,
                              fileName: v.name,
                              sizeBytes: v.sizeBytes,
                              source: "drive_api",
                            });
                          }
                          if (videos.length === 0) {
                            const subDirs = await executor.listChildDirectories(dir.id).catch(() => {
                              hasUnverifiedCloudItems = true;
                              return [];
                            });
                            for (const sub of subDirs.slice(0, 5)) {
                              const subVideos = await executor.listVideoFiles(sub.id).catch(() => {
                                hasUnverifiedCloudItems = true;
                                return [];
                              });
                              for (const v of subVideos.slice(0, 20)) {
                                verifiedExistingFiles.push({
                                  connectedStorageId: storageId,
                                  fileId: v.providerFileId,
                                  fileName: v.name,
                                  sizeBytes: v.sizeBytes,
                                  source: "drive_api",
                                });
                              }
                            }
                          }
                        }
                      }
                    }
                  } else {
                    hasUnverifiedCloudItems = true;
                  }
                } catch (error) {
                  unreachableDrives.push({
                    connectedStorageId: storageId,
                    label,
                    reason: scrubError(error),
                  });
                }
              }),
            );

            // 若原生网盘未核验到任何文件或存在缺 parentDirectoryId 的条目，尝试 OpenList 实盘核实
            let openListCheckedEntries = false;
            if (
              (verifiedExistingFiles.length === 0 || pendingNoParentFiles.length > 0) &&
              strmStore &&
              strmData.rawEntries.length > 0
            ) {
              const createOl = deps.createOpenListClientFn ?? defaultCreateOpenListClient;
              const olClient = await createOl(accountId, strmStore).catch(() => null);
              if (olClient) {
                openListCheckedEntries = true;
                for (const entry of strmData.rawEntries.slice(0, 10)) {
                  try {
                    const info = await olClient.getFileInfo(entry.openlistPath);
                    if (!info.isDir) {
                      verifiedExistingFiles.push({
                        connectedStorageId: entry.connectedStorageId,
                        fileId: entry.remoteFileId,
                        fileName: info.name,
                        sizeBytes: info.size,
                        source: "openlist",
                      });
                    }
                  } catch (error) {
                    if (isOpenListNotFoundError(error)) {
                      missingFiles.push({
                        connectedStorageId: entry.connectedStorageId,
                        fileId: entry.remoteFileId,
                        fileName: entry.openlistPath.split("/").pop() || entry.openlistPath,
                        source: "openlist",
                      });
                    } else {
                      unreachableDrives.push({
                        connectedStorageId: entry.connectedStorageId,
                        label: "OpenList",
                        reason: scrubError(error),
                      });
                    }
                  }
                }
              }
            }

            if (pendingNoParentFiles.length > 0 && !openListCheckedEntries) {
              hasUnverifiedCloudItems = true;
            }
          }

          // 计算最终诊断码与一步修复建议
          const obtainedEpisodesCount = matchedTracked.reduce(
            (sum, st) => sum + st.episodes.filter((ep) => ep.obtained).length,
            0,
          );
          const hasLedgerPresence =
            matchedTracked.length > 0 || registeredVideoFiles.length > 0;
          const diskValidStrmCount = strmData.entries.filter((e) => e.diskExists).length;
          const involvedStorageIds = new Set<string>([
            ...trackedStorageIds,
            ...registeredVideoFiles.map((f) => f.connectedStorageId),
            ...verifiedExistingFiles.map((f) => f.connectedStorageId),
          ]);
          const hasEnabledMappingForWork = strmData.mappings.some(
            (m) => m.enabled && (involvedStorageIds.size === 0 || involvedStorageIds.has(m.connectedStorageId)),
          );
          const cloudVerificationIncomplete = hasUnverifiedCloudItems || cloudListingTruncated;

          let diagnosis: MediaPresenceDiagnosis;
          let recommendedAction: string;

          if (
            !hasLedgerPresence &&
            pendingAndFailed.pendingItems.length === 0 &&
            strmData.entries.length === 0 &&
            !embyData.found
          ) {
            diagnosis = "not_in_library";
            recommendedAction = `作品《${targetTitle || targetTmdbId}》尚未入库，可直接调用 acquire_media 入队获取。`;
          } else if (
            checkCloud &&
            verifiedExistingFiles.length === 0 &&
            unreachableDrives.length > 0 &&
            hasLedgerPresence
          ) {
            diagnosis = "drive_unreachable";
            recommendedAction = `关联的网盘暂时不可达或已冻结（${unreachableDrives.map((d) => `${d.label}: ${d.reason}`).join("；")}），请先恢复网盘登录状态后再重试核验。`;
          } else if (
            pendingAndFailed.pendingItems.length > 0 &&
            verifiedExistingFiles.length === 0 &&
            diskValidStrmCount === 0
          ) {
            diagnosis = "pending_confirmation";
            recommendedAction = `发现 ${pendingAndFailed.pendingItems.length} 个文件卡在「待人工确认」，可直接调用 manage_library_files(action="confirm_pending_file") 确认入库。`;
          } else if (
            checkCloud &&
            hasLedgerPresence &&
            verifiedExistingFiles.length === 0 &&
            unreachableDrives.length === 0 &&
            !cloudVerificationIncomplete &&
            pendingAndFailed.pendingItems.length === 0
          ) {
            diagnosis = "ghost_record";
            recommendedAction = `巡影账本记录了该作品（已标记获取 ${obtainedEpisodesCount} 集/登记 ${registeredVideoFiles.length} 个文件），但实盘查验确认网盘内不存在真实视频文件（幽灵假记录）。建议直接调用 delete_media_files(mode="untrack_ghost", tmdbId=${targetTmdbId}, mediaType="${targetMediaType}", reacquireNow=true) 清理假记录并自动重新拉片。`;
          } else if (
            checkCloud &&
            hasLedgerPresence &&
            verifiedExistingFiles.length === 0 &&
            cloudVerificationIncomplete
          ) {
            diagnosis = "drive_unreachable";
            recommendedAction = cloudListingTruncated
              ? "目标网盘目录条目过多（超过翻页上限），暂未能完成全量实盘核验，为防误判幽灵记录已保留账本；建议配置 OpenList 后复查或人工核实网盘目录。"
              : "部分已登记文件缺少父目录索引且当前未配置 OpenList（或网盘未绑定媒体分类目录），暂无法完成可靠实盘核验；为防误删已保留账本，请先补齐 OpenList/目录配置后再查验。";
          } else if (strmData.pendingConflicts.length > 0) {
            diagnosis = "strm_conflict";
            recommendedAction = `存在 ${strmData.pendingConflicts.length} 条待裁决的 STRM 跨盘冲突，建议调用 manage_strm_and_emby(action="resolve_conflict") 选择保留版本并生成 STRM。`;
          } else if (
            strmData.strmEnabled &&
            hasEnabledMappingForWork &&
            diskValidStrmCount === 0 &&
            (verifiedExistingFiles.length > 0 || registeredVideoFiles.length > 0)
          ) {
            diagnosis = "missing_strm";
            recommendedAction =
              "网盘已有视频文件，但本地缺少有效 .strm 文件（导致 Emby/爆米花无法扫描到）。建议立即调用 manage_strm_and_emby(action=\"sync_and_scrape\") 补生成 STRM、刮削并刷新 Emby。";
          } else if (
            checkEmby &&
            embyData.configured &&
            embyData.checked &&
            !embyData.error &&
            !embyData.found
          ) {
            diagnosis = "missing_in_emby";
            const embyPaths = strmData.entries
              .map((e) => e.embyPath)
              .filter((p): p is string => Boolean(p));
            recommendedAction = `网盘文件与本地 STRM 正常，但 Emby 当前尚未收录该作品。建议立即调用 manage_strm_and_emby(action="refresh_emby"${embyPaths.length > 0 ? `, embyPaths=${JSON.stringify(embyPaths.slice(0, 5))}` : ""}) 触发精准刷新。`;
          } else if (pendingAndFailed.pendingItems.length > 0 && !embyData.found) {
            diagnosis = "pending_confirmation";
            recommendedAction = `仍有 ${pendingAndFailed.pendingItems.length} 个关联文件卡在「待人工确认」，建议调用 manage_library_files(action="confirm_pending_file") 完成入库。`;
          } else {
            diagnosis = "healthy";
            recommendedAction = "四层核验全部正常，网盘原片、STRM 与 Emby 状态一致。";
          }

          writeAuditLog("info", "library", "AI 助手：四层穿透核验", `核验《${targetTitle || targetTmdbId}》结果：${diagnosis}`, {
            tmdbId: targetTmdbId,
            mediaType: targetMediaType,
            diagnosis,
            verifiedCloudCount: verifiedExistingFiles.length,
            missingCloudCount: missingFiles.length,
            diskValidStrmCount,
            embyFound: embyData.found,
          });

          return {
            ok: true,
            diagnosis,
            recommendedAction,
            target: {
              tmdbId: targetTmdbId,
              mediaType: targetMediaType,
              title: targetTitle || `TMDB:${targetTmdbId}`,
              otherCandidates,
            },
            layers: {
              ledger: {
                tracked: matchedTracked.length > 0,
                trackedSeasonsCount: matchedTracked.length,
                obtainedEpisodesCount,
                trackedStorageIds,
                registeredFilesCount: registeredVideoFiles.length,
                organizedCount: ownedData.organizedCount,
                acquisitionCount: ownedData.acquisitionCount,
                scanBoundCount: ownedData.scanBoundCount,
                registeredFiles: registeredVideoFiles.slice(0, 20).map((f) => ({
                  connectedStorageId: f.connectedStorageId,
                  fileId: f.fileId,
                  fileName: f.fileName,
                  relativePath: f.relativePath,
                  sizeBytes: f.sizeBytes,
                  source: f.source,
                })),
                pendingConfirmations: pendingAndFailed.pendingItems.slice(0, 10),
                failedOrgOperations: pendingAndFailed.failedOrgItems.slice(0, 10),
              },
              cloud: {
                checked: checkCloud,
                verifiedExistingCount: verifiedExistingFiles.length,
                verifiedExistingFiles: verifiedExistingFiles.slice(0, 20),
                missingCount: missingFiles.length,
                missingFiles: missingFiles.slice(0, 20),
                unreachableDrives,
              },
              strm: {
                enabled: strmData.strmEnabled,
                entriesCount: strmData.entries.length,
                diskValidStrmCount,
                entries: strmData.entries.slice(0, 20),
                pendingConflicts: strmData.pendingConflicts,
                scrapedRecord: strmData.scrapedRecord,
              },
              emby: embyData,
            },
            summary: `《${targetTitle || targetTmdbId}》四层核验诊断：${diagnosis}（网盘实证 ${verifiedExistingFiles.length} 个，缺失 ${missingFiles.length} 个，本地有效 STRM ${diskValidStrmCount} 个，Emby ${embyData.configured ? (embyData.found ? "已收录" : "未收录") : "未配置"}）`,
          };
        }),
    }),

    // 14. AI 一句话洗版 / 换源工具（默认洗完自动删除确认有问题的旧版本）
    replace_media: tool({
      description:
        "为已入库/追踪的电影或剧集立即发起洗版或换源（例如：没中文字幕、画质不佳、音轨不对、下成假片等），默认洗版成功后自动删除确认有问题的旧版本，并立即入队处理无需等待每日巡检。",
      inputSchema: z.object({
        tmdbId: z.number().int().positive(),
        mediaType: z.enum(["movie", "tv"]),
        reason: z.string().trim().min(1, "请说明换源或洗版原因").max(450),
        episodes: z
          .array(z.string().trim().regex(/^(?:S\d{2}E\d{2,4}|MOVIE)$/i, "集数标签格式应为 S01E01 或 MOVIE"))
          .max(200)
          .optional()
          .describe("可选：仅换指定集数（如 [\"S01E03\", \"S01E04\"]）；电影或不传则针对整部作品"),
        deleteOldOnSuccess: z.boolean().optional().describe("洗版成功后是否自动删除确认有问题的旧版本，默认 true"),
        connectedStorageId: z.string().trim().min(1).optional().describe("可选指定目标网盘 ID"),
      }),
      execute: async (args) =>
        executeWithReceipt("replace_media", true, async () => {
          if (isRehearsal() || isDemo()) {
            writeAuditLog("warn", "acquire", "AI 助手：发起洗版换源", "演练/演示模式已拦截洗版请求", {
              tmdbId: args.tmdbId,
              mediaType: args.mediaType,
            });
            return {
              ok: false,
              summary: "演练/演示模式已拦截洗版换源",
              error: "当前处于演练或演示模式，禁止发起真实洗版换源任务。",
            };
          }

          const repository = resolveRepo();
          const deleteOldOnSuccess = args.deleteOldOnSuccess !== false;
          const episodeTags =
            args.episodes && args.episodes.length > 0
              ? [...new Set(args.episodes.map((e) => e.trim().toUpperCase()))]
              : args.mediaType === "movie"
                ? ["MOVIE"]
                : [];

          const suffix = deleteOldOnSuccess ? "（换源成功后请自动删除确认有问题的旧版本）" : "";
          const rawReason = args.reason.trim();
          const body =
            suffix && !rawReason.includes("删除") && rawReason.length + suffix.length <= 500
              ? `${rawReason}${suffix}`
              : rawReason.slice(0, 500);

          const validationErr = validateUserMessageInput({ body, episodeTags });
          if (validationErr) {
            return {
              ok: false,
              summary: `洗版参数校验失败：${validationErr}`,
              error: validationErr,
            };
          }

          const scope = {
            accountId,
            connectedStorageId: args.connectedStorageId ?? null,
          };
          const { works, states } = await resolveMessageWorksWithStates({
            repo: repository,
            scope,
            tmdbId: args.tmdbId,
            mediaType: args.mediaType,
          });

          if (works.length === 0) {
            return {
              ok: false,
              needsAcquire: true,
              summary: `媒体库尚未跟踪 TMDB:${args.tmdbId}，无法发起洗版`,
              error: `当前账号媒体库尚未跟踪该作品（${args.mediaType} TMDB:${args.tmdbId}），无法发起洗版换源；请直接调用 acquire_media 重新入队获取。`,
            };
          }

          const targetWork = args.connectedStorageId
            ? works.find((w) => w.drive === args.connectedStorageId) ?? null
            : (await pickWorkForMessage({
                repo: repository,
                scope,
                works,
                episodeTags,
                states,
              })) ?? works[0]!;

          if (!targetWork) {
            return {
              ok: false,
              summary: "指定网盘未跟踪该作品",
              error: `在指定网盘（${args.connectedStorageId}）上未找到该作品的追踪记录，请确认目标网盘 ID。`,
            };
          }

          const storages = await repository.listConnectedStorages(accountId).catch(() => [] as ConnectedStorage[]);
          const targetStorage = storages.find((s) => s.id === targetWork.drive) ?? null;
          if (targetStorage && targetStorage.status === "frozen") {
            return {
              ok: false,
              summary: `目标网盘已冻结：${targetStorage.label ?? targetStorage.provider}`,
              error: frozenDriveMessage(targetStorage.provider, "获取"),
            };
          }

          const now = nowFn();
          const createPayload: CompatibleCreateUserMessageInput = {
            ...targetWork,
            body,
            episodeTags,
            now,
            deleteOldOnSuccess,
          };
          const created = await repository.createUserMessage(createPayload);
          const urgentCount = await repository.markUserMessagesUrgent({
            ...targetWork,
            now,
          });

          const enqueueFn = deps.enqueueUrgentReplace ?? enqueueUrgentReplaceRequests;
          const enqueuedCount = await enqueueFn({ repository, now: nowFn });

          try {
            deps.kickBackgroundWorker?.();
          } catch {
            // 后台轮询会自动认领
          }

          const activeRuns = await repository
            .listActiveWorkflowRuns({ accountId, connectedStorageId: targetWork.drive || null })
            .catch(() => []);
          const matchedRun = activeRuns.find(
            (r) =>
              r.title.id === targetWork.titleKey &&
              userMessageDrive(r.connectedStorageId) === targetWork.drive,
          );

          const titleName = states[0]?.title.title ?? `TMDB:${args.tmdbId}`;
          const targetScopeLabel =
            args.mediaType === "movie"
              ? "整部电影"
              : episodeTags.length > 0
                ? episodeTags.join("、")
                : "整部剧集（按原因匹配）";
          const queueStatus =
            enqueuedCount > 0 || matchedRun?.workflowRun.kind === "replace_request"
              ? "已立即入队等待后台处理"
              : matchedRun
                ? "该作品已有其他进行中任务，将在当前任务结束后立刻衔接处理"
                : "已标记加急等待后台调度";

          const receiptSummary = `已为《${titleName}》发起紧急洗版换源（范围：${targetScopeLabel}，已附带洗版后自动删旧要求：${deleteOldOnSuccess ? "是" : "否"}，留言 ID：${created.id}，状态：${queueStatus}）`;

          writeAuditLog("info", "acquire", "AI 助手：发起洗版换源", receiptSummary, {
            tmdbId: args.tmdbId,
            mediaType: args.mediaType,
            titleName,
            connectedStorageId: targetWork.drive || null,
            messageId: created.id,
            episodeTags,
            deleteOldOnSuccess,
            urgentCount,
            enqueuedCount,
            workflowRunId: matchedRun?.workflowRun.id ?? null,
          });

          return {
            ok: true,
            title: titleName,
            tmdbId: args.tmdbId,
            mediaType: args.mediaType,
            connectedStorageId: targetWork.drive || null,
            storageLabel: targetStorage?.label?.trim() || targetStorage?.provider || null,
            reason: rawReason,
            targetScope: targetScopeLabel,
            episodes: episodeTags,
            deleteOldOnSuccess,
            messageId: created.id,
            enqueuedCount,
            workflowRunId: matchedRun?.workflowRun.id ?? null,
            queueStatus,
            summary: receiptSummary,
          };
        }),
    }),

    // 15. 受控安全删除权限（清幽灵假记录 / 精准删坏片或重复版 / 删除单部作品）
    delete_media_files: tool({
      description:
        "在严格防误删安全护栏下清理幽灵假记录、删除指定坏片/重复版云端文件或删除单部作品。铁律：演练模式禁写；单次仅限 1 部明确 tmdbId 作品且最多删除 20 个云端视频文件；严禁删除任何根目录或非本账号本作品文件。",
      inputSchema: z.object({
        mode: z
          .enum(["untrack_ghost", "delete_files", "delete_work"])
          .describe(
            "untrack_ghost=清理幽灵假记录(不删云端文件，可选立即重拉)；delete_files=精准删除指定 fileIds；delete_work=删除整部作品全部已登记文件并取消追踪",
          ),
        tmdbId: z.number().int().positive(),
        mediaType: z.enum(["movie", "tv"]),
        connectedStorageId: z.string().trim().min(1).optional(),
        fileIds: z
          .array(z.string().trim().min(1).max(300))
          .max(200)
          .optional()
          .describe("delete_files 模式必填：待删除的云端 fileId 列表（单次上限 20 个）"),
        deleteLocalStrm: z.boolean().optional().describe("是否同步清理本地 .strm 与附属元数据，默认 true"),
        reacquireNow: z
          .boolean()
          .optional()
          .describe("仅 untrack_ghost 模式：清理完幽灵记录后是否立即重新入队拉片"),
        reason: z.string().trim().min(1, "请填写删除或清理原因").max(300),
      }),
      execute: async (args) =>
        executeWithReceipt("delete_media_files", true, async () => {
          if (isRehearsal() || isDemo()) {
            writeAuditLog("warn", "library", "AI 助手：受控删除媒体", "演练/演示模式已拦截删除请求", {
              mode: args.mode,
              tmdbId: args.tmdbId,
              mediaType: args.mediaType,
            });
            return {
              ok: false,
              summary: "演练/演示模式已拦截删除操作",
              error: "当前处于演练或演示模式，严禁执行任何删除或清理操作。",
            };
          }

          const repository = resolveRepo();
          const pool = resolvePool();
          const strmStore = resolveStrmStoreSafe(pool);
          const strmRoot = deps.strmRoot ?? (await resolveConfiguredStrmRoot());
          const shouldDeleteStrm = args.deleteLocalStrm !== false;
          const cleanupStrm = deps.cleanupLocalStrmEntries ?? defaultCleanupLocalStrmEntries;
          const refreshMedia = deps.refreshMediaServers ?? refreshConfiguredMediaServers;

          const allStorages = (await repository.listConnectedStorages(accountId).catch(() => [] as ConnectedStorage[]))
            .filter((s) => isRegisteredStorageProvider(s.provider));
          const storageById = new Map(allStorages.map((s) => [s.id, s]));

          if (args.connectedStorageId && !storageById.has(args.connectedStorageId)) {
            return {
              ok: false,
              summary: "目标网盘不存在或不属于当前账号",
              error: "指定的网盘连接不存在或不属于当前账号。",
            };
          }

          // ---------------- 模式 A：untrack_ghost ----------------
          if (args.mode === "untrack_ghost") {
            const untrackRes = await untrackTitleAcrossScopes(repository, {
              accountId,
              tmdbId: args.tmdbId,
              mediaType: args.mediaType,
              ...(args.connectedStorageId ? { connectedStorageId: args.connectedStorageId } : {}),
            });

            if (untrackRes.status === "in_flight") {
              writeAuditLog("warn", "library", "AI 助手：清理幽灵记录被阻断", "作品存在进行中任务无法清理", {
                tmdbId: args.tmdbId,
                mediaType: args.mediaType,
              });
              return {
                ok: false,
                status: "in_flight",
                summary: "该作品当前存在运行中的任务，暂无法清理追踪记录",
                error: "该作品存在正在运行或排队中的获取/换源任务，请先等待结束或取消任务后再清理幽灵记录。",
              };
            }

            const ghostRows = await cleanupTitleGhostIndexRows(pool, {
              accountId,
              tmdbId: args.tmdbId,
              mediaType: args.mediaType,
              ...(args.connectedStorageId ? { connectedStorageId: args.connectedStorageId } : {}),
            });

            let removedStrmCount = 0;
            let refreshedServers: string[] = [];
            if (shouldDeleteStrm && strmStore) {
              const [entries, mappings] = await Promise.all([
                strmStore
                  .findEntriesByMedia(accountId, args.mediaType, args.tmdbId, { status: "active" })
                  .catch(() => [] as StrmEntryRecord[]),
                strmStore.listMappings(accountId).catch(() => [] as StrmDirectoryMapping[]),
              ]);
              const scopedEntries = args.connectedStorageId
                ? entries.filter((e) => e.connectedStorageId === args.connectedStorageId)
                : entries;
              if (scopedEntries.length > 0) {
                const cleaned = await cleanupStrm({
                  accountId,
                  strmRoot,
                  store: strmStore,
                  entries: scopedEntries,
                  mappings,
                });
                removedStrmCount = cleaned.removedCount;
                if (cleaned.embyPaths.length > 0) {
                  const refreshRes = await refreshMedia({
                    repository: getAccountScopedSettings(accountId, repository),
                    items: [{ titleName: `TMDB:${args.tmdbId}`, embyPaths: cleaned.embyPaths }],
                    delayMs: 0,
                  }).catch(() => ({ refreshed: [] as string[], failures: [] }));
                  refreshedServers = refreshRes.refreshed;
                }
              }
            }

            let reacquireResult: Record<string, unknown> | null = null;
            if (args.reacquireNow) {
              const resolveStorageFn = input.resolveStorageFn ?? resolveQueueStorage;
              const preferredStorageId =
                args.connectedStorageId ??
                untrackRes.touchedStorageIds.find((s): s is string => Boolean(s));
              const storage = await resolveStorageFn(accountId, preferredStorageId);
              if (storage.unknown || !storage.id) {
                reacquireResult = {
                  ok: false,
                  error: "已清理幽灵记录，但找不到可用网盘无法自动重拉，请先检查网盘绑定。",
                };
              } else if (storage.frozen) {
                reacquireResult = {
                  ok: false,
                  error: `已清理幽灵记录，但${frozenDriveMessage(storage.provider, "获取")}`,
                };
              } else {
                const getMetaProvider = async () => {
                  const scoped = getAccountScopedSettings(accountId, repository);
                  const accesses = await getTmdbAccesses(scoped);
                  return createTmdbMetadataProvider(accesses);
                };
                if (args.mediaType === "movie") {
                  const prepared = input.prepareMovieFn
                    ? await input.prepareMovieFn(accountId, args.tmdbId)
                    : await prepareMovieTarget({
                        tmdbId: args.tmdbId,
                        qualityPreference: "4K",
                        metadataProvider: await getMetaProvider(),
                      });
                  if (isMovieUnreleased(prepared.title.releaseDate, nowFn())) {
                    const res = await (input.reserveMovieFn ?? reserveMovie)({
                      title: prepared.title,
                      repository,
                      accountId,
                      connectedStorageId: storage.id,
                    });
                    reacquireResult = {
                      ok: true,
                      action: "reserve_movie",
                      title: prepared.title.title,
                      status: res.status,
                      workflowRunId: res.workflowRunId,
                    };
                  } else {
                    const res = await (input.queueMovieFn ?? queueMovieAcquisition)({
                      title: prepared.title,
                      keyword: prepared.keyword,
                      repository,
                      accountId,
                      connectedStorageId: storage.id,
                    });
                    reacquireResult = {
                      ok: true,
                      action: "acquire_movie",
                      title: prepared.title.title,
                      status: res.status,
                      workflowRunId: res.workflowRunId,
                    };
                  }
                } else {
                  const target = input.prepareTvSeriesFn
                    ? await input.prepareTvSeriesFn(accountId, args.tmdbId)
                    : await prepareSeriesTarget({
                        tmdbId: args.tmdbId,
                        qualityPreference: "4K",
                        metadataProvider: await getMetaProvider(),
                      });
                  const res = await (input.queueSeriesFn ?? queueSeriesInitialization)({
                    title: target.title,
                    seasons: target.seasons,
                    keyword: target.keyword,
                    repository,
                    accountId,
                    connectedStorageId: storage.id,
                  });
                  reacquireResult = {
                    ok: true,
                    action: "acquire_tv_series",
                    title: target.title.title,
                    status: res.status,
                    workflowRunId: res.workflowRunId,
                  };
                }
              }
            }

            const summary = `已清理幽灵记录（TMDB:${args.tmdbId}，取消追踪 ${untrackRes.removedSeasons} 季，清索引 ${ghostRows.organizedDeleted + ghostRows.bindingsDeleted + ghostRows.namingDeleted} 条，清失效 STRM ${removedStrmCount} 个）${
              reacquireResult
                ? reacquireResult.ok
                  ? `，并已自动重新入队拉片（状态：${String(reacquireResult.status)}${reacquireResult.workflowRunId ? `，任务 ${String(reacquireResult.workflowRunId)}` : ""}）`
                  : `，但自动重拉未成功：${String(reacquireResult.error)}`
                : ""
            }`;

            writeAuditLog("info", "library", "AI 助手：清理幽灵账本记录", summary, {
              tmdbId: args.tmdbId,
              mediaType: args.mediaType,
              reason: args.reason,
              removedSeasons: untrackRes.removedSeasons,
              ghostRows,
              removedStrmCount,
              reacquireNow: Boolean(args.reacquireNow),
              reacquireResult,
            });

            return {
              ok: true,
              mode: "untrack_ghost",
              tmdbId: args.tmdbId,
              mediaType: args.mediaType,
              untrackStatus: untrackRes.status,
              removedSeasons: untrackRes.removedSeasons,
              ghostRows,
              removedStrmCount,
              refreshedServers,
              reacquireResult,
              summary,
            };
          }

          // ---------------- 模式 B / C：delete_files / delete_work ----------------
          const [ownedData, protectedIds] = await Promise.all([
            collectOwnedMediaFiles(pool, strmStore, {
              accountId,
              tmdbId: args.tmdbId,
              mediaType: args.mediaType,
              ...(args.connectedStorageId ? { connectedStorageId: args.connectedStorageId } : {}),
            }),
            collectProtectedRootIds(pool, strmStore, allStorages, accountId),
          ]);

          const ownedNonDirList = ownedData.files.filter((f) => !f.isDirectory);
          const ownedByFileId = new Map<string, OwnedMediaFileRecord[]>();
          for (const f of ownedNonDirList) {
            const list = ownedByFileId.get(f.fileId) ?? [];
            list.push(f);
            ownedByFileId.set(f.fileId, list);
          }

          let targetFiles: OwnedMediaFileRecord[] = [];

          if (args.mode === "delete_files") {
            const requestedIds = [...new Set((args.fileIds ?? []).map((id) => id.trim()).filter(Boolean))];
            if (requestedIds.length === 0) {
              return {
                ok: false,
                summary: "缺少待删除文件 ID",
                error: "delete_files 模式必须提供至少 1 个待删除的 fileId。",
              };
            }
            if (requestedIds.length > MAX_DELETE_FILES_PER_CALL) {
              writeAuditLog("warn", "library", "AI 助手：受控删除被拦截（超数量上限）", `请求删除 ${requestedIds.length} 个文件超过单次上限 ${MAX_DELETE_FILES_PER_CALL}`, {
                tmdbId: args.tmdbId,
                mediaType: args.mediaType,
                requestedCount: requestedIds.length,
              });
              return {
                ok: false,
                summary: `单次删除数量超出安全上限（${requestedIds.length} > ${MAX_DELETE_FILES_PER_CALL}）`,
                error: `安全护栏拦截：单次最多允许删除 ${MAX_DELETE_FILES_PER_CALL} 个云端文件（本次请求 ${requestedIds.length} 个），请分批执行或前往媒体库管理页面确认。`,
              };
            }

            const rejected: Array<{ fileId: string; reason: string }> = [];
            for (const fid of requestedIds) {
              if (protectedIds.has(fid)) {
                rejected.push({ fileId: fid, reason: "命中受保护根目录，严禁删除" });
                continue;
              }
              const matches = ownedByFileId.get(fid) ?? [];
              if (matches.length === 0) {
                rejected.push({
                  fileId: fid,
                  reason: `该文件未归属当前账号及作品 TMDB:${args.tmdbId}（或为目录），已拒绝删除`,
                });
                continue;
              }
              if (matches.length > 1) {
                const storageIds = matches.map((m) => m.connectedStorageId).join("、");
                rejected.push({
                  fileId: fid,
                  reason: `该文件 ID 同时命中多张网盘（${storageIds}），请明确传入 connectedStorageId 后再执行删除`,
                });
                continue;
              }
              targetFiles.push(matches[0]!);
            }

            if (rejected.length > 0) {
              writeAuditLog("warn", "library", "AI 助手：受控删除被拦截（归属或根保护失败）", `拒绝删除 ${rejected.length} 个非法 fileId`, {
                tmdbId: args.tmdbId,
                mediaType: args.mediaType,
                rejected,
              });
              return {
                ok: false,
                rejected,
                summary: `安全护栏拦截：有 ${rejected.length} 个文件未通过归属、网盘唯一性或根目录保护校验`,
                error: rejected.map((r) => `${r.fileId}：${r.reason}`).join("；"),
              };
            }
          } else {
            // delete_work（保留全部网盘的 (connectedStorageId, fileId) 复合项，不丢弃跨盘同 ID）
            targetFiles = [...ownedNonDirList];
            if (targetFiles.length > MAX_DELETE_FILES_PER_CALL) {
              writeAuditLog("warn", "library", "AI 助手：整片删除被拦截（超数量上限）", `作品包含 ${targetFiles.length} 个文件超过单次上限 ${MAX_DELETE_FILES_PER_CALL}`, {
                tmdbId: args.tmdbId,
                mediaType: args.mediaType,
                fileCount: targetFiles.length,
              });
              return {
                ok: false,
                fileCount: targetFiles.length,
                summary: `整片删除文件数超出安全上限（${targetFiles.length} > ${MAX_DELETE_FILES_PER_CALL}）`,
                error: `安全护栏拦截：该作品登记了 ${targetFiles.length} 个云端文件，超过单次最大删除上限 ${MAX_DELETE_FILES_PER_CALL} 个。请使用 delete_files 分批删除或前往媒体库管理页面确认。`,
              };
            }
            const protectedHit = targetFiles.find((f) => protectedIds.has(f.fileId));
            if (protectedHit) {
              return {
                ok: false,
                summary: "安全护栏拦截：待删列表包含受保护根目录",
                error: `文件 ID ${protectedHit.fileId} 属于受保护根目录，严禁删除。`,
              };
            }
          }

          // 按网盘分组执行云端原生删除
          const byStorage = new Map<string, OwnedMediaFileRecord[]>();
          for (const f of targetFiles) {
            const list = byStorage.get(f.connectedStorageId) ?? [];
            list.push(f);
            byStorage.set(f.connectedStorageId, list);
          }

          const deletedItems: Array<{ connectedStorageId: string; fileId: string; fileName: string }> = [];
          const failedItems: Array<{ connectedStorageId: string; fileId: string; fileName: string; reason: string }> = [];
          const getExec = deps.getStorageExecutor ?? getLibraryStorageExecutor;

          for (const [storageId, driveFiles] of byStorage) {
            const storage = storageById.get(storageId);
            if (!storage) {
              for (const f of driveFiles) {
                failedItems.push({ connectedStorageId: storageId, fileId: f.fileId, fileName: f.fileName, reason: "找不到该网盘连接" });
              }
              continue;
            }
            if (storage.status !== "active") {
              for (const f of driveFiles) {
                failedItems.push({
                  connectedStorageId: storageId,
                  fileId: f.fileId,
                  fileName: f.fileName,
                  reason: `网盘已冻结（${storage.frozenReason ?? "需重新绑定"}）`,
                });
              }
              continue;
            }

            const extraRoots = driveFiles
              .map((f) => f.targetRootId)
              .filter((r): r is string => Boolean(r));
            const authorizedRoots = await collectAuthorizedRootsForStorage(pool, strmStore, storage, extraRoots);
            const fallbackDirId = storage.moviesCid || storage.tvCid || storage.animeCid || authorizedRoots[0] || "";

            const runDriveDeleteWithExecutor = async (executor: StorageExecutor) => {
              const byDir = new Map<string, OwnedMediaFileRecord[]>();
              for (const f of driveFiles) {
                const dirId = f.parentDirectoryId || f.targetRootId || fallbackDirId;
                const list = byDir.get(dirId) ?? [];
                list.push(f);
                byDir.set(dirId, list);
              }

              if (getStorageBrand(storage.provider).writeScope === "listed") {
                await primeListedParentDirectories(
                  pool,
                  { accountId, connectedStorageId: storageId },
                  [...byDir.keys()].filter(Boolean),
                  authorizedRoots,
                  executor,
                );
              }

              const deletedIdsThisDrive: string[] = [];
              for (const [dirId, items] of byDir) {
                try {
                  const res = await executor.deleteFiles({
                    directoryId: dirId,
                    fileIds: items.map((i) => i.fileId),
                  });
                  const confirmed = new Set(res.deleted);
                  for (const item of items) {
                    if (confirmed.has(item.fileId)) {
                      deletedIdsThisDrive.push(item.fileId);
                      deletedItems.push({
                        connectedStorageId: storageId,
                        fileId: item.fileId,
                        fileName: item.fileName,
                      });
                    } else {
                      failedItems.push({
                        connectedStorageId: storageId,
                        fileId: item.fileId,
                        fileName: item.fileName,
                        reason: "网盘接口未确认删除该文件",
                      });
                    }
                  }
                } catch (error) {
                  const msg = scrubError(error);
                  for (const item of items) {
                    failedItems.push({
                      connectedStorageId: storageId,
                      fileId: item.fileId,
                      fileName: item.fileName,
                      reason: msg,
                    });
                  }
                }
              }

              if (deletedIdsThisDrive.length > 0) {
                await cleanupDeletedFileRowsInDb(
                  pool,
                  { accountId, connectedStorageId: storageId },
                  deletedIdsThisDrive,
                );
              }
            };

            const executor = await getExec(accountId, storageId, authorizedRoots);
            if (getStorageWriteAccountKey(executor)) {
              // 直接复用 executor 上由工厂绑定的权威写锁键，杜绝 GUANGYA_WRITE_LOCK_ORDER 冲突
              await withStorageWriteTask([executor], () => runDriveDeleteWithExecutor(executor));
            } else if (getStorageBrand(storage.provider).provider === "guangya") {
              const payload =
                storage.payload && typeof storage.payload === "object"
                  ? (storage.payload as Record<string, unknown>)
                  : {};
              const accessToken =
                typeof payload.accessToken === "string"
                  ? payload.accessToken
                  : typeof payload.access_token === "string"
                    ? payload.access_token
                    : "";
              const deviceId =
                typeof payload.deviceId === "string"
                  ? payload.deviceId
                  : typeof payload.device_id === "string"
                    ? payload.device_id
                    : "";
              const accountKey =
                storage.providerUid.trim() ||
                parseGuangYaUid(accessToken)?.trim() ||
                deviceId.trim() ||
                "unknown-account";
              await getGuangYaWriteCoordinator().run([`guangya:${accountKey}`], () =>
                runDriveDeleteWithExecutor(executor),
              );
            } else {
              await runDriveDeleteWithExecutor(executor);
            }
          }

          // 同步清理本地 STRM 与附属 NFO/图
          let removedStrmCount = 0;
          let embyPathsToRefresh: string[] = [];
          if (shouldDeleteStrm && strmStore) {
            const [entries, mappings] = await Promise.all([
              strmStore
                .findEntriesByMedia(accountId, args.mediaType, args.tmdbId, { status: "active" })
                .catch(() => [] as StrmEntryRecord[]),
              strmStore.listMappings(accountId).catch(() => [] as StrmDirectoryMapping[]),
            ]);
            const deletedIdSet = new Set(deletedItems.map((d) => `${d.connectedStorageId}\0${d.fileId}`));
            const targetEntries =
              args.mode === "delete_work"
                ? entries.filter(
                    (e) =>
                      (!args.connectedStorageId || e.connectedStorageId === args.connectedStorageId) &&
                      (failedItems.length === 0 || !e.remoteFileId || deletedIdSet.has(`${e.connectedStorageId}\0${e.remoteFileId}`)),
                  )
                : entries.filter(
                    (e) => e.remoteFileId && deletedIdSet.has(`${e.connectedStorageId}\0${e.remoteFileId}`),
                  );
            if (targetEntries.length > 0) {
              const cleaned = await cleanupStrm({
                accountId,
                strmRoot,
                store: strmStore,
                entries: targetEntries,
                mappings,
              });
              removedStrmCount = cleaned.removedCount;
              embyPathsToRefresh = cleaned.embyPaths;
            }
          }

          // delete_work 仅当云端删除无失败项时安全取消追踪，防止留下孤儿文件
          let untrackStatus: string | null = null;
          if (args.mode === "delete_work" && failedItems.length === 0) {
            const untrackRes = await untrackTitleAcrossScopes(repository, {
              accountId,
              tmdbId: args.tmdbId,
              mediaType: args.mediaType,
              ...(args.connectedStorageId ? { connectedStorageId: args.connectedStorageId } : {}),
            });
            untrackStatus = untrackRes.status;
          }

          // 触发 Emby 精准/全库刷新
          let refreshedServers: string[] = [];
          if (deletedItems.length > 0 || removedStrmCount > 0) {
            const refreshRes = await refreshMedia({
              repository: getAccountScopedSettings(accountId, repository),
              items: [
                {
                  titleName: `TMDB:${args.tmdbId}`,
                  ...(embyPathsToRefresh.length > 0 ? { embyPaths: embyPathsToRefresh } : {}),
                },
              ],
              delayMs: 0,
            }).catch(() => ({ refreshed: [] as string[], failures: [] }));
            refreshedServers = refreshRes.refreshed;
          }

          const allOk = failedItems.length === 0;
          const summary = `受控删除（${args.mode}，TMDB:${args.tmdbId}）：云端已删 ${deletedItems.length} 个，失败 ${failedItems.length} 个，清理本地 STRM ${removedStrmCount} 个${
            untrackStatus ? `，取消追踪：${untrackStatus}` : ""
          }${refreshedServers.length > 0 ? `，已刷新 ${refreshedServers.join("、")}` : ""}`;

          writeAuditLog(allOk ? "info" : "warn", "library", "AI 助手：受控删除媒体", summary, {
            mode: args.mode,
            tmdbId: args.tmdbId,
            mediaType: args.mediaType,
            reason: args.reason,
            deletedCount: deletedItems.length,
            failedCount: failedItems.length,
            removedStrmCount,
            untrackStatus,
            refreshedServers,
          });

          return {
            ok: allOk || deletedItems.length > 0,
            mode: args.mode,
            tmdbId: args.tmdbId,
            mediaType: args.mediaType,
            reason: args.reason,
            deletedFiles: deletedItems,
            failedFiles: failedItems,
            removedStrmCount,
            untrackStatus,
            refreshedServers,
            summary,
          };
        }),
    }),

    // 16. STRM 同步、TMM 刮削、跨盘冲突裁决与 Emby 刷新全能工具
    manage_strm_and_emby: tool({
      description:
        "管理本地 STRM 生成、TMM 多源刮削、云端变动校对、跨盘冲突查询/裁决，以及手动触发 Emby/Jellyfin/Plex/Webhook 媒体库精准刷新。",
      inputSchema: z.object({
        action: z.enum([
          "overview",
          "sync_and_scrape",
          "scrape_missing",
          "force_rescrape",
          "reconcile",
          "list_conflicts",
          "resolve_conflict",
          "refresh_emby",
        ]),
        mappingId: z.string().trim().min(1).optional().describe("可选：仅针对指定 STRM 目录映射执行同步/刮削"),
        conflictId: z.string().trim().min(1).optional().describe("resolve_conflict 必填：冲突记录 ID"),
        resolution: z
          .enum(["keep_existing", "keep_incoming", "keep_both", "ignore"])
          .optional()
          .describe("resolve_conflict 必填：裁决方式"),
        deleteDiscardedCloud: z
          .boolean()
          .optional()
          .describe("resolve_conflict 可选：是否联动删除被舍弃侧的云端原文件，默认 false"),
        embyPaths: z
          .array(z.string().trim().min(1).max(1000))
          .max(50)
          .optional()
          .describe("refresh_emby 可选：指定 Emby 容器内路径做精准局部刷新，不传则全库刷新"),
      }),
      execute: async (args) =>
        executeWithReceipt(
          "manage_strm_and_emby",
          () => args.action !== "overview" && args.action !== "list_conflicts",
          async () => {
            const isWrite = args.action !== "overview" && args.action !== "list_conflicts";
            if (isWrite && (isRehearsal() || isDemo())) {
              writeAuditLog("warn", "library", "AI 助手：STRM 与 Emby 运维", `演练/演示模式拦截 ${args.action}`, {
                action: args.action,
              });
              return {
                ok: false,
                summary: `演练/演示模式已拦截 ${args.action}`,
                error: "当前处于演练或演示模式，禁止启动 STRM 写盘、冲突裁决或触发真实媒体服务器刷新。",
              };
            }

            const repository = resolveRepo();

            if (args.action === "overview") {
              const overview = await (deps.getStrmOverviewFn ?? getStrmOverview)(accountId);
              return {
                ok: true,
                strmRoot: overview.strmRoot,
                sentinelHealthy: overview.sentinelHealthy,
                sentinelMessage: overview.sentinelMessage,
                enabled: overview.settings.enabled,
                counts: overview.counts,
                runningJob: overview.runningJob,
                mappings: overview.mappings.map((m) => ({
                  id: m.id,
                  storageLabel: m.storageLabel,
                  connectedStorageId: m.connectedStorageId,
                  openlistPath: m.openlistPath,
                  localSubpath: m.localSubpath,
                  embyPathPrefix: m.embyPathPrefix,
                  mediaKind: m.mediaKind,
                  enabled: m.enabled,
                })),
                summary: `STRM 状态：${overview.settings.enabled ? "已启用" : "未启用"}，暗哨${overview.sentinelHealthy ? "正常" : "异常"}，活跃 STRM ${overview.counts.entriesTotal} 条，已刮削 ${overview.counts.scrapedDone} 条，待处理冲突 ${overview.counts.pendingConflicts} 条`,
              };
            }

            if (args.action === "list_conflicts") {
              const conflicts = await (deps.listStrmConflictsFn ?? listStrmConflicts)(accountId, "pending");
              return {
                ok: true,
                count: conflicts.length,
                conflicts: conflicts.slice(0, 30).map((c) => ({
                  id: c.id,
                  title: c.title,
                  year: c.year,
                  tmdbId: c.tmdbId,
                  mediaType: c.mediaType,
                  episodeCode: c.episodeCode,
                  existingSide: {
                    storageLabel: c.existingSide.storageLabel,
                    fileName: c.existingSide.fileName,
                    fileSizeBytes: c.existingSide.fileSizeBytes,
                    qualityTag: c.existingSide.qualityTag,
                  },
                  incomingSide: {
                    storageLabel: c.incomingSide.storageLabel,
                    fileName: c.incomingSide.fileName,
                    fileSizeBytes: c.incomingSide.fileSizeBytes,
                    qualityTag: c.incomingSide.qualityTag,
                  },
                })),
                summary: `当前共有 ${conflicts.length} 条待裁决的 STRM 跨盘冲突`,
              };
            }

            if (args.action === "resolve_conflict") {
              if (!args.conflictId || !args.resolution) {
                return {
                  ok: false,
                  summary: "缺少冲突 ID 或裁决选项",
                  error: "裁决冲突时必须提供 conflictId 与 resolution。",
                };
              }
              const res = await (deps.resolveStrmConflictFn ?? resolveStrmConflict)(
                accountId,
                args.conflictId,
                {
                  resolution: args.resolution,
                  deleteDiscardedCloud: Boolean(args.deleteDiscardedCloud),
                },
              );
              writeAuditLog("info", "library", "AI 助手：裁决 STRM 冲突", res.message, {
                conflictId: args.conflictId,
                resolution: args.resolution,
                deleteDiscardedCloud: Boolean(args.deleteDiscardedCloud),
              });
              return {
                ok: true,
                conflictId: args.conflictId,
                resolution: args.resolution,
                message: res.message,
                summary: res.message,
              };
            }

            if (args.action === "refresh_emby") {
              const embyPaths = (args.embyPaths ?? []).map((p) => p.trim()).filter(Boolean);
              const res = await (deps.refreshMediaServers ?? refreshConfiguredMediaServers)({
                repository: getAccountScopedSettings(accountId, repository),
                items: [
                  {
                    titleName: "AI 助手手动触发刷新",
                    ...(embyPaths.length > 0 ? { embyPaths } : {}),
                  },
                ],
                delayMs: 0,
              });
              if (res.refreshed.length === 0 && res.failures.length === 0) {
                return {
                  ok: false,
                  refreshed: [],
                  failures: [],
                  summary: "尚未配置 Emby / Jellyfin / Plex / 入库 Webhook",
                  error: "当前账号尚未配置任何媒体服务器（Emby / Jellyfin / Plex / Webhook），请先到「设置 → 巡检与通知」填写服务器地址与 API Key。",
                };
              }
              const summary = `媒体服务器刷新完成：成功 ${res.refreshed.length > 0 ? res.refreshed.join("、") : "无"}${
                res.failures.length > 0
                  ? `；失败 ${res.failures.map((f) => `${f.server}(${f.error})`).join("、")}`
                  : ""
              }${embyPaths.length > 0 ? `（精准路径 ${embyPaths.length} 个）` : "（全库刷新）"}`;
              writeAuditLog(
                res.failures.length > 0 ? "warn" : "info",
                "library",
                "AI 助手：刷新媒体服务器",
                summary,
                { refreshed: res.refreshed, failuresCount: res.failures.length, pathsCount: embyPaths.length },
              );
              return {
                ok: res.refreshed.length > 0,
                refreshed: res.refreshed,
                failures: res.failures,
                pathsCount: embyPaths.length,
                summary,
              };
            }

            // STRM 异步同步/刮削/校对任务
            const actionMap = {
              sync_and_scrape: "full_sync_and_scrape",
              scrape_missing: "scrape_missing",
              force_rescrape: "force_rescrape",
              reconcile: "reconcile",
            } as const;
            const mappedAction = actionMap[args.action];
            const jobRes = await (deps.startStrmJobFn ?? startStrmJob)(accountId, {
              action: mappedAction,
              ...(args.mappingId ? { mappingId: args.mappingId } : {}),
            });
            writeAuditLog("info", "library", "AI 助手：启动 STRM 任务", jobRes.message, {
              action: mappedAction,
              mappingId: args.mappingId ?? null,
            });
            return {
              ok: true,
              action: args.action,
              runningJob: jobRes.runningJob,
              message: jobRes.message,
              summary: jobRes.message,
            };
          },
        ),
    }),

    // 17. 网盘待手动确认处理与画质去重工具
    manage_library_files: tool({
      description:
        "查看并手动确认卡在「待手动确认」列表的网盘媒体文件，以及检测并清理同一作品的低画质重复版本（内置最高画质保底护栏）。",
      inputSchema: z.object({
        action: z.enum([
          "list_pending_confirmations",
          "confirm_pending_file",
          "list_duplicates",
          "delete_duplicate",
        ]),
        connectedStorageId: z.string().trim().min(1).optional(),
        taskId: z.string().trim().min(1).max(150).optional().describe("confirm_pending_file 必填：扫描任务 ID"),
        fileId: z.string().trim().min(1).max(500).optional().describe("confirm_pending_file 必填：文件 ID"),
        tmdbId: z.number().int().positive().optional().describe("confirm_pending_file 必填：目标 TMDB ID"),
        mediaType: z.enum(["movie", "tv", "anime"]).optional().describe("confirm_pending_file 必填：媒体类型"),
        seasonNumber: z.number().int().min(0).max(99).optional().describe("剧集/动漫季号"),
        episodes: z
          .array(z.number().int().min(1).max(2000))
          .min(1)
          .max(50)
          .optional()
          .describe("剧集/动漫集号列表"),
        duplicateFileIds: z
          .array(z.string().trim().min(1).max(300))
          .min(1)
          .max(MAX_DELETE_FILES_PER_CALL)
          .optional()
          .describe("delete_duplicate 必填：要删除的低画质重复文件 ID 列表（单次上限 20 个）"),
      }),
      execute: async (args) =>
        executeWithReceipt(
          "manage_library_files",
          () => args.action === "confirm_pending_file" || args.action === "delete_duplicate",
          async () => {
            const isWrite =
              args.action === "confirm_pending_file" || args.action === "delete_duplicate";
            if (isWrite && (isRehearsal() || isDemo())) {
              writeAuditLog("warn", "library", "AI 助手：库文件与去重管理", `演练/演示模式拦截 ${args.action}`, {
                action: args.action,
              });
              return {
                ok: false,
                summary: `演练/演示模式已拦截 ${args.action}`,
                error: "当前处于演练或演示模式，禁止执行待确认入库或删除重复文件操作。",
              };
            }

            const repository = resolveRepo();
            const pool = resolvePool();
            const allStorages = (
              await repository.listConnectedStorages(accountId).catch(() => [] as ConnectedStorage[])
            ).filter((s) => isRegisteredStorageProvider(s.provider));
            const storageById = new Map(allStorages.map((s) => [s.id, s]));

            if (args.connectedStorageId && !storageById.has(args.connectedStorageId)) {
              return {
                ok: false,
                summary: "目标网盘不存在或不属于当前账号",
                error: "指定的网盘不存在或不属于当前账号。",
              };
            }

            const resolveWriteStorage = (): ConnectedStorage | null => {
              if (args.connectedStorageId) return storageById.get(args.connectedStorageId) ?? null;
              const active = allStorages.filter((s) => s.status === "active");
              return active.length === 1 ? active[0]! : null;
            };

            if (args.action === "list_pending_confirmations") {
              const targetStorages = args.connectedStorageId
                ? [storageById.get(args.connectedStorageId)!]
                : allStorages;
              const listFn =
                deps.listPendingConfirmationsFn ??
                (async (scope: OrganizationScope) => {
                  const svc = await getLibraryReadIdentificationService(scope);
                  return svc.identificationStore.listPendingConfirmations(scope, {
                    limit: 30,
                    status: "pending",
                  });
                });

              const reports = await Promise.all(
                targetStorages.map(async (s) => {
                  const page = await listFn({ accountId, connectedStorageId: s.id }).catch(() => null);
                  return {
                    connectedStorageId: s.id,
                    storageLabel: s.label?.trim() || s.provider,
                    counts: page?.counts ?? { pending: 0, failed: 0, ignored: 0, total: 0 },
                    items: (page?.items ?? []).slice(0, 20).map((it) => ({
                      taskId: it.taskId,
                      fileId: it.fileId,
                      fileName: it.file?.name ?? null,
                      path: it.file?.path ?? null,
                      sizeBytes: it.file?.sizeBytes ?? null,
                      status: it.status,
                      reason: it.reason,
                      candidates: it.candidates
                        .slice(0, 3)
                        .map(parsePendingCandidate)
                        .filter((c): c is NonNullable<ReturnType<typeof parsePendingCandidate>> => c !== null),
                    })),
                  };
                }),
              );
              const totalPending = reports.reduce((sum, r) => sum + r.counts.pending, 0);
              return {
                ok: true,
                totalPending,
                storages: reports,
                summary: `共查到 ${totalPending} 个待人工确认文件（覆盖 ${reports.length} 个网盘）`,
              };
            }

            if (args.action === "confirm_pending_file") {
              const targetStorage = resolveWriteStorage();
              if (!targetStorage) {
                return {
                  ok: false,
                  summary: "请指定目标网盘 connectedStorageId",
                  error: "当前账号绑定了多个网盘（或无活跃网盘），请明确传入 connectedStorageId。",
                };
              }
              if (targetStorage.status !== "active") {
                return {
                  ok: false,
                  summary: "目标网盘已冻结",
                  error: frozenDriveMessage(targetStorage.provider, "获取"),
                };
              }
              if (!args.taskId || !args.fileId || !args.tmdbId || !args.mediaType) {
                return {
                  ok: false,
                  summary: "缺少确认必填参数",
                  error: "确认待人工识别文件时必须提供 taskId、fileId、tmdbId 与 mediaType。",
                };
              }

              const scope: OrganizationScope = {
                accountId,
                connectedStorageId: targetStorage.id,
              };
              const confirmFn =
                deps.confirmPendingFileFn ??
                (async (payload) => {
                  const service = await getLibraryIdentificationService(payload.scope);
                  return service.confirmFile(payload);
                });

              const result = await confirmFn({
                scope,
                taskId: args.taskId,
                fileId: args.fileId,
                tmdbId: args.tmdbId,
                mediaType: args.mediaType,
                ...(args.seasonNumber !== undefined ? { seasonNumber: args.seasonNumber } : {}),
                ...(args.episodes !== undefined ? { episodeNumbers: args.episodes } : {}),
              });
              (deps.wakeAutoOrgWorker ?? wakeLibraryAutoOrganizationWorker)();

              const summary = `已手动确认文件 ${args.fileId} 归属 ${args.mediaType} TMDB:${args.tmdbId}${
                args.seasonNumber !== undefined ? ` 第${args.seasonNumber}季` : ""
              }，并已唤醒自动整理调度`;
              writeAuditLog("info", "library", "AI 助手：手动确认待识别文件", summary, {
                connectedStorageId: targetStorage.id,
                taskId: args.taskId,
                fileId: args.fileId,
                tmdbId: args.tmdbId,
                mediaType: args.mediaType,
              });

              return {
                ok: true,
                connectedStorageId: targetStorage.id,
                taskId: args.taskId,
                fileId: args.fileId,
                tmdbId: args.tmdbId,
                mediaType: args.mediaType,
                result,
                summary,
              };
            }

            if (args.action === "list_duplicates") {
              const targetStorages = args.connectedStorageId
                ? [storageById.get(args.connectedStorageId)!]
                : allStorages;
              const listDupFn = deps.listDuplicatesFn ?? listQualityDuplicatesForStorage;
              const reports = await Promise.all(
                targetStorages.map(async (s) => {
                  const report = await listDupFn({ accountId, connectedStorageId: s.id }, pool).catch(
                    () => null,
                  );
                  return {
                    connectedStorageId: s.id,
                    storageLabel: s.label?.trim() || s.provider,
                    duplicateGroupCount: report?.summary.groupCount ?? 0,
                    deletableFileCount: report?.summary.redundantFileCount ?? 0,
                    reclaimableBytes: report?.summary.reclaimableBytes ?? 0,
                    groups: (report?.groups ?? []).slice(0, 20),
                  };
                }),
              );
              const totalDeletable = reports.reduce((sum, r) => sum + r.deletableFileCount, 0);
              const totalBytes = reports.reduce((sum, r) => sum + r.reclaimableBytes, 0);
              return {
                ok: true,
                totalDeletable,
                totalReclaimableBytes: totalBytes,
                storages: reports,
                summary: `画质去重检测完成：共发现 ${totalDeletable} 个可清理低画质重复文件，预计可释放 ${(totalBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`,
              };
            }

            // delete_duplicate
            const targetStorage = resolveWriteStorage();
            if (!targetStorage) {
              return {
                ok: false,
                summary: "请指定目标网盘 connectedStorageId",
                error: "当前账号绑定了多个网盘（或无活跃网盘），请明确传入 connectedStorageId。",
              };
            }
            if (targetStorage.status !== "active") {
              return {
                ok: false,
                summary: "目标网盘已冻结",
                error: frozenDriveMessage(targetStorage.provider, "获取"),
              };
            }
            const fileIds = [...new Set((args.duplicateFileIds ?? []).map((id) => id.trim()).filter(Boolean))];
            if (fileIds.length === 0) {
              return {
                ok: false,
                summary: "缺少待清理重复文件 ID",
                error: "delete_duplicate 模式必须提供至少 1 个 duplicateFileIds。",
              };
            }
            if (fileIds.length > MAX_DELETE_FILES_PER_CALL) {
              return {
                ok: false,
                summary: `单次清理数量超出上限（${fileIds.length} > ${MAX_DELETE_FILES_PER_CALL}）`,
                error: `安全护栏拦截：单次最多清理 ${MAX_DELETE_FILES_PER_CALL} 个重复文件，请分批执行。`,
              };
            }

            const deleteDupFn = deps.deleteDuplicatesFn ?? deleteQualityDuplicatesForStorage;
            const res = await deleteDupFn(
              { accountId, connectedStorageId: targetStorage.id },
              { fileIds, includeCompanionSubtitles: true },
              { poolOverride: pool },
            );

            // 同步清理关联 STRM 并刷新 Emby
            if (res.deletedFileIds.length > 0) {
              const notifyStrmReplaced = deps.onFileReplacedForStrm ?? onOrganizationFileReplacedForStrm;
              for (const deletedId of res.deletedFileIds) {
                await notifyStrmReplaced(
                  { accountId, connectedStorageId: targetStorage.id },
                  deletedId,
                ).catch(() => undefined);
              }
              await (deps.refreshMediaServers ?? refreshConfiguredMediaServers)({
                repository: getAccountScopedSettings(accountId, repository),
                items: [{ titleName: "画质去重清理" }],
                delayMs: 0,
              }).catch(() => undefined);
            }

            const summary = `画质去重清理完成：删除低画质视频 ${res.deletedFileIds.length} 个、伴生字幕 ${res.deletedSubtitleIds.length} 个，释放 ${(res.reclaimedBytes / (1024 * 1024 * 1024)).toFixed(2)} GB${
              res.failed.length > 0 ? `，未删除/拦截 ${res.failed.length} 个` : ""
            }`;
            writeAuditLog(
              res.failed.length > 0 ? "warn" : "info",
              "library",
              "AI 助手：清理低画质重复文件",
              summary,
              {
                connectedStorageId: targetStorage.id,
                deletedFileIds: res.deletedFileIds,
                deletedSubtitleIds: res.deletedSubtitleIds,
                failedCount: res.failed.length,
                reclaimedBytes: res.reclaimedBytes,
              },
            );

            return {
              ok: res.deletedFileIds.length > 0 || res.failed.length === 0,
              connectedStorageId: targetStorage.id,
              ...res,
              summary,
            };
          },
        ),
    }),

    // 18. 系统日志与故障自查工具（借鉴 MoviePilot，严格账号隔离与二次脱敏）
    inspect_system_logs: tool({
      description:
        "查询最近脱敏后的系统错误、警告或运行操作日志，辅助定位任务失败、网盘接口报错、STRM 刮削异常或 Emby 刷新失败的根本原因。",
      inputSchema: z.object({
        view: z.enum(["error", "all"]).optional().describe("日志视图：error（仅错误与警告，默认）或 all（全部日志）"),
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
            return {
              ok: false,
              summary: "演示模式不开放系统日志查看",
              error: "演示模式禁止查看系统运行与错误日志。",
            };
          }

          const repository = resolveRepo();
          const limit = Math.max(1, Math.min(50, Math.floor(args.limit ?? 20)));
          const scope = args.view === "all" ? "all" : "errors";

          // 站主判定严格对齐 settings-attention-server.ts 与 /api/system/logs
          const multiUser = (deps.isMultiUser ?? isMultiUserEnabled)();
          let isOwner = false;
          if (accountId !== UNAUTHENTICATED_ACCOUNT_ID) {
            if (!multiUser) {
              isOwner = true;
            } else {
              const account = await repository.getAccountById(accountId).catch(() => null);
              isOwner = Boolean(account?.isOwner);
            }
          }

          // 非站主仅允许查看严格归属自身 accountId 的操作/错误日志，严禁读无归属全局日志与堆栈
          const rawEntries = await logQuery({
            scope,
            ...(args.category ? { category: args.category } : {}),
            ...(args.search ? { q: args.search } : {}),
            limit: isOwner ? limit : Math.min(200, limit * 4),
          });

          const visibleEntries = (
            isOwner
              ? rawEntries
              : rawEntries.filter((e) => e.accountId === accountId)
          ).slice(0, limit);

          const items = visibleEntries.map((entry) => ({
            id: entry.id,
            timestamp: entry.timestamp,
            level: entry.level,
            category: entry.category,
            source: entry.source,
            action: redactSensitiveString(entry.action, 120),
            message: redactSensitiveString(entry.message, 400),
            ...(entry.path ? { path: redactSensitiveString(entry.path, 200) } : {}),
            ...(entry.statusCode !== undefined ? { statusCode: entry.statusCode } : {}),
            ...(entry.errorName ? { errorName: redactSensitiveString(entry.errorName, 80) } : {}),
            ...(isOwner && entry.stack ? { stackPreview: redactSensitiveString(entry.stack, 300) } : {}),
          }));

          return {
            ok: true,
            view: args.view ?? "error",
            count: items.length,
            items,
            summary: `共查到 ${items.length} 条${scope === "errors" ? "错误/警告" : "系统"}日志${
              args.category ? `（分类：${args.category}）` : ""
            }${args.search ? `（关键词：${args.search}）` : ""}`,
          };
        }),
    }),
  };
}
