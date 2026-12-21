/**
 * 巡影「STRM 与刮削」核心模块统一导出入口及 PostgreSQL / OpenList 端口适配器。
 */
import crypto from "node:crypto";
import type { MediaType } from "../domain.js";
import type {
  StrmEngineConflict,
  StrmEngineConflictSide,
  StrmEngineDeleteEvent,
  StrmEngineEntry,
  StrmEngineMapping,
  StrmOpenListItem,
  StrmOpenListPort,
  StrmStorePort,
  UpsertStrmConflictInput,
  UpsertStrmDeleteEventInput,
  UpsertStrmEntryInput,
} from "./engine-ports.js";
import { OpenListError } from "./openlist-client.js";
import type { StrmQueryExecutor, StrmStore } from "./strm-store.js";
import type {
  OpenListClient,
  StrmConflictRecord,
  StrmConflictSide,
  StrmDeleteEventRecord,
  StrmDeleteEventStatus,
  StrmDirectoryMapping,
  StrmEntryCloudUploadStatus,
  StrmEntryRecord,
  StrmEntryScrapeStatus,
  StrmEntryStatus,
  StrmMediaType,
} from "./types.js";

export * from "./types.js";
export * from "./openlist-client.js";
export * from "./strm-store.js";
export {
  DEFAULT_CLOUD_MISSING_ABORT_THRESHOLD_COUNT,
  DEFAULT_CLOUD_MISSING_ABORT_THRESHOLD_RATIO,
  DEFAULT_CLOUD_UPLOAD_INTERVAL_MS,
  DEFAULT_DELETE_BATCH_FUSE_COUNT,
  DEFAULT_DELETE_DELAY_SECONDS,
  DEFAULT_SUBTITLE_MAX_BYTES,
  type StrmCloudDeletePort,
  type StrmEngineConflict,
  type StrmEngineConflictSide,
  type StrmEngineDeleteEvent,
  type StrmEngineDirectoryIndex,
  type StrmEngineEntry,
  type StrmEngineMapping,
  type StrmEngineSettings,
  type StrmLogEvent,
  type StrmLogLevel,
  type StrmLogStage,
  type StrmLoggerPort,
  type StrmMappingMediaKind,
  type StrmOpenListItem,
  type StrmOpenListListResult,
  type StrmOpenListPort,
  type StrmScraperPort,
  type StrmStorePort,
  type UpsertStrmConflictInput,
  type UpsertStrmDeleteEventInput,
  type UpsertStrmEntryInput,
} from "./engine-ports.js";
export {
  IGNORED_STRM_ENTRY_NAMES,
  RESIDUAL_METADATA_EXTENSIONS_WITH_DOT,
  STRM_SENTINEL_FILENAME,
  SUBTITLE_EXTENSION_NAMES,
  SUBTITLE_EXTENSIONS_WITH_DOT,
  areDirectoriesNested,
  assertNonNestedDirectories,
  buildOpenListStrmUrl,
  hasIgnoredStrmPathSegment,
  hashStrmContent,
  isIgnoredStrmEntryName,
  isRelativeWithinRoot,
  isResidualMetadataFileName,
  isStrictlyInsideBoundary,
  isSubtitleFileName,
  isVideoFileName,
  joinOpenListPath,
  mapEmbyPathToLocalRelPath,
  mapLocalRelPathToEmbyPath,
  normalizeOpenListPath as normalizeStrmOpenListPath,
  replaceVideoExtensionWithStrm,
  resolveSafeStrmPath,
  splitOpenListPath,
  toRelativePosixPath,
  type BuildOpenListStrmUrlInput,
} from "./url-builder.js";
export * from "./strm-sync-engine.js";
export * from "./cloud-upload-sync.js";
export {
  LocalDeleteWatcher,
  ensureStrmMountSentinel,
  parseEmbyDeleteWebhookPayload,
  verifyStrmMountSentinel,
  type DeleteActionResult,
  type EmbyWebhookHandleResult,
  type LocalDeleteScanSummary,
  type LocalDeleteWatcherOptions,
  type ParseEmbyDeleteWebhookInput,
  type ParsedEmbyDeleteEvent,
  type StrmMountSentinelPayload,
  type VerifySentinelResult,
} from "./local-delete-watcher.js";

const ENTRY_PAGE_SIZE = 5_000;
const MAX_ENTRY_PAGES = 200;

function toStrmMediaType(mediaType: MediaType | StrmMediaType | null | undefined): StrmMediaType | null {
  if (!mediaType) return null;
  return mediaType === "movie" ? "movie" : "tv";
}

function normalizeEpisodeComparable(raw: string): string {
  const trimmed = raw.trim().toUpperCase();
  const seMatch = /^S\d+E(\d+)$/.exec(trimmed);
  if (seMatch?.[1]) {
    return `E${seMatch[1].padStart(2, "0")}`;
  }
  const epMatch = /^E?(\d+)$/.exec(trimmed);
  if (epMatch?.[1]) {
    return `E${epMatch[1].padStart(2, "0")}`;
  }
  return trimmed;
}

function normalizeConflictSideForStore(side: StrmEngineConflictSide): StrmConflictSide {
  return {
    connectedStorageId: side.connectedStorageId,
    storageLabel: side.storageLabel,
    mappingId: side.mappingId,
    remoteFileId: side.remoteFileId ?? null,
    remotePath: side.remotePath,
    openlistPath: side.openlistPath,
    fileName: side.fileName,
    fileSizeBytes: side.fileSizeBytes ?? null,
    qualityTag: side.qualityTag ?? null,
  };
}

function mapEntryToEngine(entry: StrmEntryRecord): StrmEngineEntry {
  return {
    id: entry.id,
    accountId: entry.accountId,
    mappingId: entry.mappingId,
    connectedStorageId: entry.connectedStorageId,
    remoteFileId: entry.remoteFileId,
    remotePath: entry.remotePath,
    openlistPath: entry.openlistPath,
    localStrmPath: entry.localStrmPath,
    fileSizeBytes: entry.fileSizeBytes,
    tmdbId: entry.tmdbId,
    mediaType: entry.mediaType,
    title: entry.title,
    year: entry.year,
    seasonNumber: entry.seasonNumber,
    episodeCodes: [...entry.episodeCodes],
    strmHash: entry.strmHash,
    scrapeStatus: entry.scrapeStatus,
    cloudUploadStatus: entry.cloudUploadStatus,
    status: entry.status,
    lastSeenAt: entry.lastSeenAt,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

function mapConflictToEngine(conflict: StrmConflictRecord): StrmEngineConflict {
  return {
    id: conflict.id,
    accountId: conflict.accountId,
    identityKey: conflict.identityKey,
    mediaType: conflict.mediaType,
    tmdbId: conflict.tmdbId,
    title: conflict.title,
    year: conflict.year,
    seasonNumber: conflict.seasonNumber,
    episodeCode: conflict.episodeCode,
    existingSide: { ...conflict.existingSide },
    incomingSide: { ...conflict.incomingSide },
    status: conflict.status,
    resolvedAt: conflict.resolvedAt,
    createdAt: conflict.createdAt,
    updatedAt: conflict.updatedAt,
  };
}

function mapDeleteEventToEngine(event: StrmDeleteEventRecord): StrmEngineDeleteEvent {
  return {
    id: event.id,
    accountId: event.accountId,
    entryId: event.entryId,
    source: event.source,
    localStrmPath: event.localStrmPath,
    connectedStorageId: event.connectedStorageId,
    remoteFileId: event.remoteFileId,
    remotePath: event.remotePath,
    openlistPath: event.openlistPath,
    mediaTitle: event.mediaTitle,
    status: event.status,
    fuseReason: event.fuseReason,
    errorMessage: event.errorMessage,
    detectedAt: event.detectedAt,
    resolvedAt: event.resolvedAt,
    updatedAt: event.updatedAt,
  };
}

/** 将持久化层的目录映射转换为引擎端映射结构。 */
export function toStrmEngineMapping(mapping: StrmDirectoryMapping): StrmEngineMapping {
  return {
    id: mapping.id,
    accountId: mapping.accountId,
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
  };
}

export interface PostgresStrmStorePortAdapterOptions {
  /** 可选底层查询器，用于在大库场景下不截断地按 identity_key 或时间窗口检索冲突与删片事件。 */
  queryExecutor?: StrmQueryExecutor;
  now?: () => Date;
}

interface RawConflictRow {
  id: string;
  account_id: string;
  identity_key: string;
  media_type: StrmMediaType;
  tmdb_id: number | null;
  title: string;
  year: number | null;
  season_number: number | null;
  episode_code: string | null;
  existing_side: unknown;
  incoming_side: unknown;
  status: StrmConflictRecord["status"];
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RawDeleteEventRow {
  id: string;
  account_id: string;
  entry_id: string | null;
  source: StrmDeleteEventRecord["source"];
  local_strm_path: string;
  connected_storage_id: string;
  remote_file_id: string | null;
  remote_path: string;
  openlist_path: string;
  media_title: string | null;
  status: StrmDeleteEventStatus;
  fuse_reason: string | null;
  error_message: string | null;
  detected_at: string;
  resolved_at: string | null;
  updated_at: string;
}

function parseJsonRecord(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function parseConflictSideRow(raw: unknown): StrmConflictSide {
  const obj = parseJsonRecord(raw);
  const sizeVal =
    typeof obj.fileSizeBytes === "number" && Number.isFinite(obj.fileSizeBytes)
      ? obj.fileSizeBytes
      : typeof obj.fileSizeBytes === "string" && obj.fileSizeBytes.trim() !== ""
        ? Number(obj.fileSizeBytes)
        : null;
  return {
    connectedStorageId: typeof obj.connectedStorageId === "string" ? obj.connectedStorageId : "",
    storageLabel: typeof obj.storageLabel === "string" ? obj.storageLabel : "",
    mappingId: typeof obj.mappingId === "string" ? obj.mappingId : "",
    remoteFileId: typeof obj.remoteFileId === "string" ? obj.remoteFileId : null,
    remotePath: typeof obj.remotePath === "string" ? obj.remotePath : "",
    openlistPath: typeof obj.openlistPath === "string" ? obj.openlistPath : "",
    fileName: typeof obj.fileName === "string" ? obj.fileName : "",
    fileSizeBytes: sizeVal !== null && Number.isFinite(sizeVal) ? sizeVal : null,
    qualityTag: typeof obj.qualityTag === "string" ? obj.qualityTag : null,
  };
}

/**
 * 弥合 `PostgresStrmStore`（`StrmStore`）与 STRM 引擎端口（`StrmStorePort`）之间的全部方法与字段差异：
 * 1. 分页拉取全量活跃/映射条目，避免默认 limit=1000 截断导致云端校对误判；
 * 2. `upsertEntry` 先查已有记录并保留既有 `id`、`createdAt`、`scrapeStatus`、`cloudUploadStatus`，绝不洗掉已刮削状态；
 * 3. `listConflictsByIdentity` 返回包含已裁决历史记录的完整列表，支撑 `kept_incoming`/`kept_both`/`ignored` 裁决生效；
 * 4. `upsertDeleteEvent` 先按活跃路径去重再原地更新或新建，避免重复事件堆积。
 */
export function createPostgresStrmStorePortAdapter(
  store: StrmStore,
  boundAccountId?: string,
  options: PostgresStrmStorePortAdapterOptions = {},
): StrmStorePort {
  const now = options.now ?? (() => new Date());
  const queryExecutor = options.queryExecutor;

  const resolveAccountId = (requestedAccountId: string): string => {
    const trimmed = requestedAccountId.trim();
    if (boundAccountId && trimmed && trimmed !== boundAccountId) {
      throw new Error("STRM 存储适配器拒绝跨账号访问。");
    }
    const effective = boundAccountId || trimmed;
    if (!effective) {
      throw new Error("STRM 存储适配器缺少有效账号标识。");
    }
    return effective;
  };

  const listAllEntries = async (
    accountId: string,
    filter: { mappingId?: string; status?: StrmEntryStatus },
  ): Promise<StrmEngineEntry[]> => {
    const acct = resolveAccountId(accountId);
    const seenIds = new Set<string>();
    const all: StrmEngineEntry[] = [];
    for (let page = 0; page < MAX_ENTRY_PAGES; page += 1) {
      const batch = await store.listEntries(acct, {
        ...(filter.mappingId !== undefined ? { mappingId: filter.mappingId } : {}),
        ...(filter.status !== undefined ? { status: filter.status } : {}),
        limit: ENTRY_PAGE_SIZE,
        offset: page * ENTRY_PAGE_SIZE,
      });
      for (const row of batch) {
        if (seenIds.has(row.id)) continue;
        seenIds.add(row.id);
        all.push(mapEntryToEngine(row));
      }
      if (batch.length < ENTRY_PAGE_SIZE) {
        return all;
      }
    }
    throw new Error(
      `STRM 账本分页超过安全上限（${MAX_ENTRY_PAGES * ENTRY_PAGE_SIZE} 条），已中止读取以防截断误删。`,
    );
  };

  return {
    async listEntriesByMapping(accountId, mappingId, opts) {
      return listAllEntries(accountId, {
        mappingId,
        ...(opts?.status !== undefined ? { status: opts.status } : {}),
      });
    },

    async listActiveEntries(accountId) {
      return listAllEntries(accountId, { status: "active" });
    },

    async findEntryByLocalPath(accountId, localStrmPath) {
      const found = await store.getEntryByLocalPath(resolveAccountId(accountId), localStrmPath);
      return found ? mapEntryToEngine(found) : null;
    },

    async findEntryById(accountId, entryId) {
      const found = await store.getEntry(resolveAccountId(accountId), entryId);
      return found ? mapEntryToEngine(found) : null;
    },

    async findEntriesByIdentity(accountId, identity) {
      const acct = resolveAccountId(accountId);
      const mediaType = toStrmMediaType(identity.mediaType);
      if (!mediaType) return [];
      const rows = await store.findEntriesByMedia(acct, mediaType, identity.tmdbId, {
        ...(identity.seasonNumber !== undefined ? { seasonNumber: identity.seasonNumber } : {}),
      });
      const wantedEp = identity.episodeCode?.trim()
        ? normalizeEpisodeComparable(identity.episodeCode)
        : null;
      const filtered = wantedEp
        ? rows.filter((entry) =>
            entry.episodeCodes.some((code) => normalizeEpisodeComparable(code) === wantedEp),
          )
        : rows;
      return filtered.map(mapEntryToEngine);
    },

    async upsertEntry(input: UpsertStrmEntryInput) {
      const acct = resolveAccountId(input.accountId);
      const existing = await store.getEntryByLocalPath(acct, input.localStrmPath);
      const nowIso = now().toISOString();
      const scrapeStatus: StrmEntryScrapeStatus =
        input.scrapeStatus ?? existing?.scrapeStatus ?? "pending";
      const cloudUploadStatus: StrmEntryCloudUploadStatus =
        input.cloudUploadStatus ?? existing?.cloudUploadStatus ?? "none";

      const record: StrmEntryRecord = {
        id: existing?.id ?? `strme_${crypto.randomUUID().replace(/-/g, "")}`,
        accountId: acct,
        mappingId: input.mappingId,
        connectedStorageId: input.connectedStorageId,
        remoteFileId:
          input.remoteFileId !== undefined
            ? input.remoteFileId
            : (existing?.remoteFileId ?? null),
        remotePath: input.remotePath,
        openlistPath: input.openlistPath,
        localStrmPath: input.localStrmPath,
        fileSizeBytes:
          input.fileSizeBytes !== undefined
            ? input.fileSizeBytes
            : (existing?.fileSizeBytes ?? null),
        tmdbId: input.tmdbId !== undefined ? input.tmdbId : (existing?.tmdbId ?? null),
        mediaType:
          input.mediaType !== undefined
            ? toStrmMediaType(input.mediaType)
            : (existing?.mediaType ?? null),
        title: input.title !== undefined ? input.title : (existing?.title ?? null),
        year: input.year !== undefined ? input.year : (existing?.year ?? null),
        seasonNumber:
          input.seasonNumber !== undefined
            ? input.seasonNumber
            : (existing?.seasonNumber ?? null),
        episodeCodes:
          input.episodeCodes !== undefined
            ? [...input.episodeCodes]
            : (existing?.episodeCodes ? [...existing.episodeCodes] : []),
        strmHash: input.strmHash,
        scrapeStatus,
        cloudUploadStatus,
        status: input.status,
        lastSeenAt: input.lastSeenAt,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      const saved = await store.upsertEntry(record);
      return mapEntryToEngine(saved);
    },

    async markEntriesStatus(accountId, entryIds, status) {
      if (entryIds.length === 0) return;
      await store.markEntriesStatusByIds(resolveAccountId(accountId), entryIds, status, now().toISOString());
    },

    async touchEntriesLastSeen(accountId, entryIds, lastSeenAt) {
      if (entryIds.length === 0 || !store.touchEntriesLastSeen) return;
      await store.touchEntriesLastSeen(resolveAccountId(accountId), entryIds, lastSeenAt);
    },

    async listDirectoryIndex(accountId, mappingId) {
      if (!store.listDirectoryIndex) return [];
      const rows = await store.listDirectoryIndex(resolveAccountId(accountId), mappingId);
      return rows.map((row) => ({
        dirPath: row.dirPath,
        dirModified: row.dirModified,
        entries: row.entries,
        indexedAt: row.indexedAt,
      }));
    },

    async upsertDirectoryIndexBatch(accountId, mappingId, records) {
      if (records.length === 0 || !store.upsertDirectoryIndexBatch) return;
      await store.upsertDirectoryIndexBatch(resolveAccountId(accountId), mappingId, records);
    },

    async updateEntryCloudUploadStatus(accountId, entryId, status) {
      await store.updateEntryStatus(resolveAccountId(accountId), entryId, {
        cloudUploadStatus: status,
        updatedAt: now().toISOString(),
      });
    },

    async listConflictsByIdentity(accountId, identityKey) {
      const acct = resolveAccountId(accountId);
      if (queryExecutor) {
        await store.ensureSchema();
        const res = await queryExecutor.query<RawConflictRow>(
          `SELECT id, account_id, identity_key, media_type, tmdb_id, title, year,
                  season_number, episode_code, existing_side, incoming_side, status,
                  resolved_at, created_at, updated_at
             FROM strm_conflicts
            WHERE account_id = $1 AND identity_key = $2
            ORDER BY updated_at DESC, id DESC`,
          [acct, identityKey],
        );
        return res.rows.map((row) => ({
          id: row.id,
          accountId: row.account_id,
          identityKey: row.identity_key,
          mediaType: row.media_type,
          tmdbId: row.tmdb_id === null ? null : Number(row.tmdb_id),
          title: row.title,
          year: row.year === null ? null : Number(row.year),
          seasonNumber: row.season_number === null ? null : Number(row.season_number),
          episodeCode: row.episode_code,
          existingSide: parseConflictSideRow(row.existing_side),
          incomingSide: parseConflictSideRow(row.incoming_side),
          status: row.status,
          resolvedAt: row.resolved_at,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }));
      }

      const [pending, all] = await Promise.all([
        store.findPendingConflictByIdentity(acct, identityKey),
        store.listConflicts(acct, { status: "all", limit: 500 }),
      ]);
      const byId = new Map<string, StrmEngineConflict>();
      if (pending) {
        byId.set(pending.id, mapConflictToEngine(pending));
      }
      for (const item of all) {
        if (item.identityKey === identityKey && !byId.has(item.id)) {
          byId.set(item.id, mapConflictToEngine(item));
        }
      }
      return [...byId.values()];
    },

    async upsertConflict(input: UpsertStrmConflictInput) {
      const acct = resolveAccountId(input.accountId);
      const nowIso = now().toISOString();
      const record: StrmConflictRecord = {
        id: `strmc_${crypto.randomUUID().replace(/-/g, "")}`,
        accountId: acct,
        identityKey: input.identityKey,
        mediaType: toStrmMediaType(input.mediaType) ?? "movie",
        tmdbId: input.tmdbId ?? null,
        title: input.title?.trim() || input.incomingSide.fileName || "未命名作品",
        year: input.year ?? null,
        seasonNumber: input.seasonNumber ?? null,
        episodeCode: input.episodeCode ?? null,
        existingSide: normalizeConflictSideForStore(input.existingSide),
        incomingSide: normalizeConflictSideForStore(input.incomingSide),
        status: "pending",
        resolvedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = await store.upsertConflict(record);
      return mapConflictToEngine(saved);
    },

    async listDeleteEvents(accountId, opts) {
      const acct = resolveAccountId(accountId);
      if (queryExecutor && opts?.sinceIso) {
        await store.ensureSchema();
        const params: unknown[] = [acct, opts.sinceIso];
        const conditions: string[] = ["account_id = $1", "detected_at >= $2"];
        if (opts.statuses && opts.statuses.length > 0) {
          params.push([...opts.statuses]);
          conditions.push(`status = ANY($${params.length}::text[])`);
        }
        const res = await queryExecutor.query<RawDeleteEventRow>(
          `SELECT id, account_id, entry_id, source, local_strm_path, connected_storage_id,
                  remote_file_id, remote_path, openlist_path, media_title, status,
                  fuse_reason, error_message, detected_at, resolved_at, updated_at
             FROM strm_delete_events
            WHERE ${conditions.join(" AND ")}
            ORDER BY detected_at DESC, id DESC`,
          params,
        );
        return res.rows.map((row) => ({
          id: row.id,
          accountId: row.account_id,
          entryId: row.entry_id,
          source: row.source,
          localStrmPath: row.local_strm_path,
          connectedStorageId: row.connected_storage_id,
          remoteFileId: row.remote_file_id,
          remotePath: row.remote_path,
          openlistPath: row.openlist_path,
          mediaTitle: row.media_title,
          status: row.status,
          fuseReason: row.fuse_reason,
          errorMessage: row.error_message,
          detectedAt: row.detected_at,
          resolvedAt: row.resolved_at,
          updatedAt: row.updated_at,
        }));
      }

      const list = await store.listDeleteEvents(acct, {
        status: opts?.statuses && opts.statuses.length > 0 ? opts.statuses : "all",
        limit: 500,
      });
      const sinceIso = opts?.sinceIso;
      const filtered = sinceIso ? list.filter((ev) => ev.detectedAt >= sinceIso) : list;
      return filtered.map(mapDeleteEventToEngine);
    },

    async findDeleteEventById(accountId, eventId) {
      const found = await store.getDeleteEvent(resolveAccountId(accountId), eventId);
      return found ? mapDeleteEventToEngine(found) : null;
    },

    async upsertDeleteEvent(input: UpsertStrmDeleteEventInput) {
      const acct = resolveAccountId(input.accountId);
      const nowIso = now().toISOString();
      const existing = await store.findActiveDeleteEventByPath(acct, input.localStrmPath);
      if (existing) {
        const updated = await store.updateDeleteEventStatus(acct, existing.id, {
          status: input.status,
          ...(input.fuseReason !== undefined ? { fuseReason: input.fuseReason } : {}),
          ...(input.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
          ...(input.resolvedAt !== undefined ? { resolvedAt: input.resolvedAt } : {}),
          updatedAt: nowIso,
        });
        if (updated) {
          return mapDeleteEventToEngine(updated);
        }
      }

      const created = await store.createDeleteEvent({
        id: `strmd_${crypto.randomUUID().replace(/-/g, "")}`,
        accountId: acct,
        entryId: input.entryId ?? null,
        source: input.source,
        localStrmPath: input.localStrmPath,
        connectedStorageId: input.connectedStorageId ?? "",
        remoteFileId: input.remoteFileId ?? null,
        remotePath: input.remotePath ?? "",
        openlistPath: input.openlistPath ?? "",
        mediaTitle: input.mediaTitle ?? null,
        status: input.status,
        fuseReason: input.fuseReason ?? null,
        errorMessage: input.errorMessage ?? null,
        detectedAt: input.detectedAt,
        resolvedAt: input.resolvedAt ?? null,
        updatedAt: nowIso,
      });
      return mapDeleteEventToEngine(created);
    },

    async updateDeleteEventStatus(accountId, eventId, patch) {
      const updated = await store.updateDeleteEventStatus(resolveAccountId(accountId), eventId, {
        status: patch.status,
        ...(patch.fuseReason !== undefined ? { fuseReason: patch.fuseReason } : {}),
        ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
        ...(patch.resolvedAt !== undefined ? { resolvedAt: patch.resolvedAt } : {}),
        updatedAt: now().toISOString(),
      });
      return updated ? mapDeleteEventToEngine(updated) : null;
    },
  };
}

/**
 * 弥合 `OpenListClient` 与 `StrmOpenListPort` 之间的下载返回值及文件查询缺失语义差异。
 */
export function createStrmOpenListPortAdapter(client: OpenListClient): StrmOpenListPort {
  return {
    async listDirectory(remotePath, opts) {
      const res = await client.listDirectory(remotePath, opts);
      return {
        items: res.items.map<StrmOpenListItem>((item) => ({
          name: item.name,
          isDir: item.isDir,
          size: item.size,
          modified: item.modified,
          sign: item.sign,
        })),
        total: res.total,
      };
    },
    async getFileInfo(remotePath) {
      try {
        const info = await client.getFileInfo(remotePath);
        return {
          name: info.name,
          isDir: info.isDir,
          size: info.size,
          modified: info.modified,
          sign: info.sign,
        };
      } catch (error) {
        if (
          error instanceof OpenListError &&
          (error.statusCode === 404 ||
            error.apiCode === 404 ||
            (error.code === "API_ERROR" &&
              /(?:not\s*found|no\s+such\s+file|object\s+not\s+found|不存在|找不到)/i.test(
                error.message,
              )))
        ) {
          return null;
        }
        throw error;
      }
    },
    async downloadFile(remotePath, opts) {
      const res = await client.downloadFile(remotePath, opts);
      return res.buffer;
    },
    async uploadFile(remotePath, content, opts) {
      await client.uploadFile(remotePath, content, opts);
    },
    async removeFiles(dirPath, names) {
      await client.removeFiles(dirPath, names);
    },
  };
}
