import type { MediaType } from "../domain.js";

/**
 * 轨道 C（STRM 引擎）依赖的最小端口契约。
 * 字段命名与轨道 A `packages/workflow/src/strm/types.ts`、`openlist-client.ts`、`strm-store.ts`
 * 保持完全一致，确保在独立工作区零依赖编译且合入主干后无缝结构兼容。
 */

export type StrmUrlEncodingMode = "segment" | "raw";

export type StrmDeleteSyncMode = "off" | "approval" | "auto_safe";

export type StrmMappingMediaKind = "movie" | "tv" | "mixed";

export type StrmEntryScrapeStatus = "pending" | "done" | "failed" | "skipped";

export type StrmEntryCloudUploadStatus = "none" | "pending" | "done" | "failed";

export type StrmEntryStatus = "active" | "deleted_cloud" | "deleted_local";

export type StrmConflictStatus =
  | "pending"
  | "kept_existing"
  | "kept_incoming"
  | "kept_both"
  | "ignored";

export type StrmDeleteEventSource = "local_watcher" | "emby_webhook";

export type StrmDeleteEventStatus =
  | "observing"
  | "pending_approval"
  | "deleted_cloud"
  | "rejected_restored"
  | "tripped"
  | "failed";

export type StrmLogStage = "strm" | "scrape" | "sync" | "delete" | "system";

export type StrmLogLevel = "info" | "success" | "warn" | "error";

export const DEFAULT_CLOUD_MISSING_ABORT_THRESHOLD_COUNT = 10;
export const DEFAULT_CLOUD_MISSING_ABORT_THRESHOLD_RATIO = 0.15;
export const DEFAULT_DELETE_BATCH_FUSE_COUNT = 10;
export const DEFAULT_DELETE_DELAY_SECONDS = 15;
export const DEFAULT_SUBTITLE_MAX_BYTES = 30 * 1024 * 1024;
export const DEFAULT_CLOUD_UPLOAD_INTERVAL_MS = 350;

export interface StrmEngineSettings {
  accountId: string;
  enabled: boolean;
  openlistBaseUrl: string;
  playUrlPrefix?: string | null;
  urlEncodingMode: StrmUrlEncodingMode;
  dailyReconcileEnabled?: boolean;
  dailyReconcileHour?: number;
  cloudMissingAbortThresholdCount: number;
  cloudMissingAbortThresholdRatio: number;
  deleteSyncMode: StrmDeleteSyncMode;
  deleteBatchFuseCount: number;
  deleteDelaySeconds: number;
}

export interface StrmEngineMapping {
  id: string;
  accountId: string;
  connectedStorageId: string;
  storageLabel: string;
  remoteRootId: string;
  remoteRootPath: string;
  openlistPath: string;
  localSubpath: string;
  embyPathPrefix?: string | null;
  mediaKind: StrmMappingMediaKind;
  copySubtitles: boolean;
  uploadScrapedToCloud: boolean;
  enabled: boolean;
}

export interface StrmEngineEntry {
  id: string;
  accountId: string;
  mappingId: string;
  connectedStorageId: string;
  remoteFileId?: string | null;
  remotePath: string;
  openlistPath: string;
  localStrmPath: string;
  fileSizeBytes?: number | null;
  tmdbId?: number | null;
  mediaType?: MediaType | null;
  title?: string | null;
  year?: number | null;
  seasonNumber?: number | null;
  episodeCodes?: string[];
  strmHash?: string | null;
  scrapeStatus?: StrmEntryScrapeStatus;
  cloudUploadStatus?: StrmEntryCloudUploadStatus;
  status: StrmEntryStatus;
  lastSeenAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpsertStrmEntryInput {
  accountId: string;
  mappingId: string;
  connectedStorageId: string;
  remoteFileId?: string | null;
  remotePath: string;
  openlistPath: string;
  localStrmPath: string;
  fileSizeBytes?: number | null;
  tmdbId?: number | null;
  mediaType?: MediaType | null;
  title?: string | null;
  year?: number | null;
  seasonNumber?: number | null;
  episodeCodes?: string[];
  strmHash: string;
  scrapeStatus?: StrmEntryScrapeStatus;
  cloudUploadStatus?: StrmEntryCloudUploadStatus;
  status: StrmEntryStatus;
  lastSeenAt: string;
}

export interface StrmEngineConflictSide {
  connectedStorageId: string;
  storageLabel: string;
  mappingId: string;
  remoteFileId?: string | null;
  remotePath: string;
  openlistPath: string;
  fileName: string;
  fileSizeBytes?: number | null;
  qualityTag?: string | null;
}

export interface StrmEngineConflict {
  id: string;
  accountId: string;
  identityKey: string;
  mediaType?: MediaType | null;
  tmdbId?: number | null;
  title?: string | null;
  year?: number | null;
  seasonNumber?: number | null;
  episodeCode?: string | null;
  existingSide: StrmEngineConflictSide;
  incomingSide: StrmEngineConflictSide;
  status: StrmConflictStatus;
  resolvedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpsertStrmConflictInput {
  accountId: string;
  identityKey: string;
  mediaType?: MediaType | null;
  tmdbId?: number | null;
  title?: string | null;
  year?: number | null;
  seasonNumber?: number | null;
  episodeCode?: string | null;
  existingSide: StrmEngineConflictSide;
  incomingSide: StrmEngineConflictSide;
}

export interface StrmEngineDeleteEvent {
  id: string;
  accountId: string;
  entryId?: string | null;
  source: StrmDeleteEventSource;
  localStrmPath: string;
  connectedStorageId?: string | null;
  remoteFileId?: string | null;
  remotePath?: string | null;
  openlistPath?: string | null;
  mediaTitle?: string | null;
  status: StrmDeleteEventStatus;
  fuseReason?: string | null;
  errorMessage?: string | null;
  detectedAt: string;
  resolvedAt?: string | null;
  updatedAt?: string;
}

export interface UpsertStrmDeleteEventInput {
  accountId: string;
  entryId?: string | null;
  source: StrmDeleteEventSource;
  localStrmPath: string;
  connectedStorageId?: string | null;
  remoteFileId?: string | null;
  remotePath?: string | null;
  openlistPath?: string | null;
  mediaTitle?: string | null;
  status: StrmDeleteEventStatus;
  fuseReason?: string | null;
  errorMessage?: string | null;
  detectedAt: string;
  resolvedAt?: string | null;
}

export interface StrmOpenListItem {
  name: string;
  isDir: boolean;
  size: number;
  modified?: string;
  sign?: string;
}

export interface StrmOpenListListResult {
  items: StrmOpenListItem[];
  total?: number;
}

export interface StrmEngineDirectoryIndex {
  dirPath: string;
  dirModified: string;
  entries: StrmOpenListItem[];
  indexedAt: string;
}

export interface StrmOpenListPort {
  listDirectory(
    remotePath: string,
    opts?: { page?: number; perPage?: number; refresh?: boolean },
  ): Promise<StrmOpenListListResult>;
  getFileInfo?(remotePath: string): Promise<StrmOpenListItem | null>;
  downloadFile(remotePath: string, opts?: { maxBytes?: number }): Promise<Uint8Array>;
  uploadFile(
    remotePath: string,
    content: Uint8Array,
    opts?: { contentType?: string },
  ): Promise<void>;
  removeFiles(dirPath: string, names: readonly string[]): Promise<void>;
}

export interface StrmStorePort {
  listEntriesByMapping(
    accountId: string,
    mappingId: string,
    opts?: { status?: StrmEntryStatus },
  ): Promise<StrmEngineEntry[]>;
  listActiveEntries(accountId: string): Promise<StrmEngineEntry[]>;
  findEntryByLocalPath(accountId: string, localStrmPath: string): Promise<StrmEngineEntry | null>;
  findEntryById?(accountId: string, entryId: string): Promise<StrmEngineEntry | null>;
  findEntriesByIdentity(
    accountId: string,
    identity: {
      mediaType: MediaType;
      tmdbId: number;
      seasonNumber?: number | null;
      episodeCode?: string | null;
    },
  ): Promise<StrmEngineEntry[]>;
  upsertEntry(input: UpsertStrmEntryInput): Promise<StrmEngineEntry>;
  markEntriesStatus(
    accountId: string,
    entryIds: readonly string[],
    status: StrmEntryStatus,
  ): Promise<void>;
  touchEntriesLastSeen?(
    accountId: string,
    entryIds: readonly string[],
    lastSeenAt: string,
  ): Promise<void>;
  listDirectoryIndex?(
    accountId: string,
    mappingId: string,
  ): Promise<StrmEngineDirectoryIndex[]>;
  upsertDirectoryIndexBatch?(
    accountId: string,
    mappingId: string,
    records: readonly StrmEngineDirectoryIndex[],
  ): Promise<void>;
  updateEntryCloudUploadStatus?(
    accountId: string,
    entryId: string,
    status: StrmEntryCloudUploadStatus,
  ): Promise<void>;
  listConflictsByIdentity?(accountId: string, identityKey: string): Promise<StrmEngineConflict[]>;
  upsertConflict(input: UpsertStrmConflictInput): Promise<StrmEngineConflict>;
  listDeleteEvents(
    accountId: string,
    opts?: { statuses?: readonly StrmDeleteEventStatus[]; sinceIso?: string },
  ): Promise<StrmEngineDeleteEvent[]>;
  findDeleteEventById?(accountId: string, eventId: string): Promise<StrmEngineDeleteEvent | null>;
  upsertDeleteEvent(input: UpsertStrmDeleteEventInput): Promise<StrmEngineDeleteEvent>;
  updateDeleteEventStatus(
    accountId: string,
    eventId: string,
    patch: {
      status: StrmDeleteEventStatus;
      fuseReason?: string | null;
      errorMessage?: string | null;
      resolvedAt?: string | null;
    },
  ): Promise<StrmEngineDeleteEvent | null>;
}

export interface StrmCloudDeletePort {
  deleteCloudFile(input: {
    accountId: string;
    connectedStorageId: string;
    remoteFileId: string;
    remotePath?: string | null;
  }): Promise<{ ok: boolean; error?: string }>;
}

export interface StrmScraperPort {
  scrapeEntry(input: {
    entry: StrmEngineEntry;
    mapping: StrmEngineMapping;
    localStrmAbsPath: string;
  }): Promise<{ ok: boolean; writtenFiles?: string[]; error?: string }>;
}

export interface StrmLogEvent {
  stage: StrmLogStage;
  level: StrmLogLevel;
  message: string;
  fileName?: string;
  progress?: { done: number; total: number };
}

export interface StrmLoggerPort {
  log(event: StrmLogEvent): void;
}
