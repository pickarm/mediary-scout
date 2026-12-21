import { ApiRequestError, requestJson, type SafeLibraryStorage } from "./library-scan-client";

export type StrmUrlEncodingMode = "segment" | "raw";
export type StrmDeleteSyncMode = "off" | "approval" | "auto_safe";
export type StrmOpenlistAuthMode = "token" | "password";
export type StrmMediaKind = "movie" | "tv" | "mixed";
export type StrmTaskStage = "strm" | "scrape" | "sync" | "delete" | "system";
export type StrmTaskLogLevel = "info" | "success" | "warn" | "error";
export type StrmRunAction =
  | "full_sync_and_scrape"
  | "scrape_missing"
  | "force_rescrape"
  | "reconcile"
  | "stop";
export type StrmConflictStatus =
  | "pending"
  | "kept_existing"
  | "kept_incoming"
  | "kept_both"
  | "ignored";
export type StrmConflictResolution =
  | "keep_existing"
  | "keep_incoming"
  | "keep_both"
  | "ignore";
export type StrmDeleteEventSource = "local_watcher" | "emby_webhook";
export type StrmDeleteEventStatus =
  | "observing"
  | "pending_approval"
  | "deleted_cloud"
  | "rejected_restored"
  | "tripped"
  | "failed";
export type StrmDeleteEventAction = "approve_delete_cloud" | "reject_restore_local";

export interface StrmArtworkOptions {
  poster: boolean;
  fanart: boolean;
  clearlogo: boolean;
  thumb: boolean;
  seasonPoster: boolean;
  episodeThumb: boolean;
  banner: boolean;
  disc: boolean;
  extraFanartCount: number;
  downloadActors: boolean;
}

export interface StrmScraperConfigView {
  enabled: boolean;
  enableTmdb: boolean;
  enableDouban: boolean;
  enableImdb: boolean;
  enableBangumi: boolean;
  enableOmdb: boolean;
  hasOmdbApiKey: boolean;
  omdbApiKeyMask: string | null;
  enableFanart: boolean;
  hasFanartApiKey: boolean;
  fanartApiKeyMask: string | null;
  ratingPriority: string[];
  writeLockdata: boolean;
  respectExistingLockdata: boolean;
  forceOverwrite: boolean;
  artwork: StrmArtworkOptions;
}

export interface StrmSettingsView {
  enabled: boolean;
  openlistBaseUrl: string;
  openlistAuthMode: StrmOpenlistAuthMode;
  openlistUsername: string;
  hasOpenlistToken: boolean;
  openlistTokenMask: string | null;
  hasOpenlistPassword: boolean;
  openlistPasswordMask: string | null;
  playUrlPrefix: string;
  urlEncodingMode: StrmUrlEncodingMode;
  dailyReconcileEnabled: boolean;
  dailyReconcileHour: number;
  cloudMissingAbortThresholdCount: number;
  cloudMissingAbortThresholdRatio: number;
  deleteSyncMode: StrmDeleteSyncMode;
  deleteBatchFuseCount: number;
  deleteDelaySeconds: number;
  hasEmbyWebhookSecret: boolean;
  embyWebhookSecretMask: string | null;
  embyWebhookPath?: string;
  scraper: StrmScraperConfigView;
  updatedAt: string | null;
}

export interface StrmScraperConfigPatch {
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
  artwork?: Partial<StrmArtworkOptions>;
}

export interface StrmSettingsUpdatePayload {
  enabled?: boolean;
  strmRootDir?: string;
  openlistBaseUrl?: string;
  openlistAuthMode?: StrmOpenlistAuthMode;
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
  scraper?: StrmScraperConfigPatch;
}

export interface StrmMappingView {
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
  createdAt?: string;
  updatedAt?: string;
}

export interface StrmMappingPayload {
  connectedStorageId: string;
  storageLabel?: string;
  remoteRootId?: string;
  remoteRootPath?: string;
  openlistPath: string;
  localSubpath: string;
  embyPathPrefix?: string;
  mediaKind: StrmMediaKind;
  copySubtitles: boolean;
  uploadScrapedToCloud: boolean;
  enabled: boolean;
}

export interface StrmOverviewCounts {
  mappingsEnabled: number;
  entriesTotal: number;
  scrapedDone: number;
  pendingConflicts: number;
  pendingDeletes: number;
}

export interface StrmRunningJobView {
  active: boolean;
  mode: string | null;
  done: number;
  total: number;
  currentItem: string | null;
}

export type StrmRootSource = "setting" | "env" | "default";

export interface StrmOverviewResponse {
  ok: true;
  strmRoot: string;
  strmRootSource?: StrmRootSource;
  envDefaultStrmRoot?: string;
  sentinelHealthy: boolean;
  sentinelMessage: string;
  counts: StrmOverviewCounts;
  runningJob: StrmRunningJobView | null;
  settings: StrmSettingsView;
  mappings: StrmMappingView[];
}

export type StrmAutoAlignMatchStrategy = "exact_path" | "fingerprint" | "folder_name" | "unmatched";

export interface StrmAutoAlignPayload {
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

export interface StrmOpenlistTestPayload {
  openlistBaseUrl?: string;
  openlistAuthMode?: StrmOpenlistAuthMode;
  openlistUsername?: string;
  openlistToken?: string;
  openlistPassword?: string;
}

export interface StrmOpenlistTestResult {
  ok: boolean;
  message: string;
  rootCount?: number;
}

export interface StrmOpenlistBrowseItem {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
}

export interface StrmOpenlistBrowseResponse {
  ok: true;
  path: string;
  items: StrmOpenlistBrowseItem[];
}

export interface StrmRunResult {
  ok: boolean;
  message?: string;
  runningJob?: StrmRunningJobView | null;
}

export interface StrmLogEntry {
  seq: number;
  timestamp: string;
  stage: StrmTaskStage;
  level: StrmTaskLogLevel;
  fileName?: string;
  message: string;
  progress?: { done: number; total: number };
}

export interface StrmLiveActivity {
  stage: StrmTaskStage | "idle";
  activeFile: string | null;
  actionText: string | null;
  done: number | null;
  total: number | null;
  updatedAt: string;
}

export interface StrmStreamSnapshotEvent {
  active?: boolean;
  mode?: string | null;
  runningJob?: StrmRunningJobView | null;
  activity?: StrmLiveActivity | null;
  logs?: StrmLogEntry[];
  lastSeq?: number;
}

export interface StrmConflictSide {
  connectedStorageId: string;
  storageLabel: string;
  mappingId: string;
  remoteFileId: string;
  remotePath: string;
  openlistPath: string;
  fileName: string;
  fileSizeBytes: number | null;
  qualityTag: string | null;
}

export interface StrmConflictRecord {
  id: string;
  identityKey: string;
  mediaType: "movie" | "tv";
  tmdbId: number | null;
  title: string;
  year: number | null;
  seasonNumber: number | null;
  episodeCode: string | null;
  existingSide: StrmConflictSide;
  incomingSide: StrmConflictSide;
  status: StrmConflictStatus;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ResolveStrmConflictPayload {
  resolution: StrmConflictResolution;
  deleteDiscardedCloud?: boolean;
}

export interface StrmDeleteEventRecord {
  id: string;
  entryId: string;
  source: StrmDeleteEventSource;
  localStrmPath: string;
  connectedStorageId: string;
  storageLabel?: string | null;
  remoteFileId: string;
  remotePath: string;
  openlistPath: string;
  mediaTitle: string;
  status: StrmDeleteEventStatus;
  fuseReason: string | null;
  errorMessage: string | null;
  detectedAt: string;
  resolvedAt: string | null;
  updatedAt: string;
}

export const DEFAULT_STRM_ARTWORK_OPTIONS: StrmArtworkOptions = {
  poster: true,
  fanart: true,
  clearlogo: true,
  thumb: true,
  seasonPoster: true,
  episodeThumb: true,
  banner: false,
  disc: false,
  extraFanartCount: 0,
  downloadActors: false,
};

export const DEFAULT_RATING_PRIORITY: readonly string[] = [
  "douban",
  "imdb",
  "themoviedb",
  "bangumi",
  "rottentomatoes",
  "metacritic",
];

export const RATING_SOURCE_LABELS: Readonly<Record<string, string>> = {
  douban: "豆瓣评分",
  imdb: "IMDb 评分",
  themoviedb: "TMDB 评分",
  bangumi: "番组计划 Bangumi",
  rottentomatoes: "烂番茄（需 OMDb）",
  metacritic: "Metacritic（需 OMDb）",
};

export const STORAGE_PROVIDER_LABELS: Readonly<Record<SafeLibraryStorage["provider"], string>> = {
  pan115: "115网盘",
  quark: "夸克网盘",
  uc: "UC网盘",
  guangya: "光鸭网盘",
  tianyi: "天翼云盘",
  pan123: "123云盘",
};

export const STRM_RUN_MODE_LABELS: Readonly<Record<string, string>> = {
  full_sync_and_scrape: "存量生成与补缺刮削",
  scrape_missing: "补缺刮削",
  force_rescrape: "强制重刮全部",
  reconcile: "云端变动校对",
  stop: "正在停止任务",
};

export const MAX_VISIBLE_STRM_LOGS = 400;

export class StrmPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StrmPayloadError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function assertOkEnvelope(raw: Record<string, unknown>, fallbackMessage: string): void {
  if (raw.ok === false) {
    const serverMessage =
      asNullableString(raw.error) ?? asNullableString(raw.message) ?? fallbackMessage;
    throw new StrmPayloadError(serverMessage);
  }
}

function normalizeArtworkOptions(raw: unknown): StrmArtworkOptions {
  if (!isRecord(raw)) return { ...DEFAULT_STRM_ARTWORK_OPTIONS };
  return {
    poster: asBoolean(raw.poster, DEFAULT_STRM_ARTWORK_OPTIONS.poster),
    fanart: asBoolean(raw.fanart, DEFAULT_STRM_ARTWORK_OPTIONS.fanart),
    clearlogo: asBoolean(raw.clearlogo, DEFAULT_STRM_ARTWORK_OPTIONS.clearlogo),
    thumb: asBoolean(raw.thumb, DEFAULT_STRM_ARTWORK_OPTIONS.thumb),
    seasonPoster: asBoolean(raw.seasonPoster, DEFAULT_STRM_ARTWORK_OPTIONS.seasonPoster),
    episodeThumb: asBoolean(raw.episodeThumb, DEFAULT_STRM_ARTWORK_OPTIONS.episodeThumb),
    banner: asBoolean(raw.banner, DEFAULT_STRM_ARTWORK_OPTIONS.banner),
    disc: asBoolean(raw.disc, DEFAULT_STRM_ARTWORK_OPTIONS.disc),
    extraFanartCount: Math.max(0, Math.min(5, Math.floor(asNumber(raw.extraFanartCount, 0)))),
    downloadActors: asBoolean(raw.downloadActors, DEFAULT_STRM_ARTWORK_OPTIONS.downloadActors),
  };
}

export function normalizeRatingPriority(raw: unknown): string[] {
  const result: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed && !result.includes(trimmed)) {
          result.push(trimmed);
        }
      }
    }
  }
  for (const fallback of DEFAULT_RATING_PRIORITY) {
    if (!result.includes(fallback)) {
      result.push(fallback);
    }
  }
  return result;
}

export function normalizeStrmSettingsView(raw: unknown): StrmSettingsView {
  const src = isRecord(raw) ? raw : {};
  const scraperRaw = isRecord(src.scraper) ? src.scraper : {};
  const authMode = src.openlistAuthMode === "password" ? "password" : "token";
  const encodingMode = src.urlEncodingMode === "raw" ? "raw" : "segment";
  const deleteSyncMode: StrmDeleteSyncMode =
    src.deleteSyncMode === "off" || src.deleteSyncMode === "auto_safe"
      ? src.deleteSyncMode
      : "approval";

  const embyWebhookPath = asNullableString(src.embyWebhookPath);

  return {
    enabled: asBoolean(src.enabled, false),
    openlistBaseUrl: asString(src.openlistBaseUrl, ""),
    openlistAuthMode: authMode,
    openlistUsername: asString(src.openlistUsername, ""),
    hasOpenlistToken: asBoolean(src.hasOpenlistToken, false),
    openlistTokenMask: asNullableString(src.openlistTokenMask),
    hasOpenlistPassword: asBoolean(src.hasOpenlistPassword, false),
    openlistPasswordMask: asNullableString(src.openlistPasswordMask),
    playUrlPrefix: asString(src.playUrlPrefix, ""),
    urlEncodingMode: encodingMode,
    dailyReconcileEnabled: asBoolean(src.dailyReconcileEnabled, true),
    dailyReconcileHour: Math.max(0, Math.min(23, Math.floor(asNumber(src.dailyReconcileHour, 4)))),
    cloudMissingAbortThresholdCount: Math.max(
      1,
      Math.floor(asNumber(src.cloudMissingAbortThresholdCount, 10)),
    ),
    cloudMissingAbortThresholdRatio: Math.max(
      0.01,
      Math.min(1, asNumber(src.cloudMissingAbortThresholdRatio, 0.15)),
    ),
    deleteSyncMode,
    deleteBatchFuseCount: Math.max(1, Math.floor(asNumber(src.deleteBatchFuseCount, 10))),
    deleteDelaySeconds: Math.max(5, Math.min(300, Math.floor(asNumber(src.deleteDelaySeconds, 15)))),
    hasEmbyWebhookSecret: asBoolean(src.hasEmbyWebhookSecret, false),
    embyWebhookSecretMask: asNullableString(src.embyWebhookSecretMask),
    ...(embyWebhookPath ? { embyWebhookPath } : {}),
    scraper: {
      enabled: asBoolean(scraperRaw.enabled, true),
      enableTmdb: asBoolean(scraperRaw.enableTmdb, true),
      enableDouban: asBoolean(scraperRaw.enableDouban, true),
      enableImdb: asBoolean(scraperRaw.enableImdb, true),
      enableBangumi: asBoolean(scraperRaw.enableBangumi, true),
      enableOmdb: asBoolean(scraperRaw.enableOmdb, false),
      hasOmdbApiKey: asBoolean(scraperRaw.hasOmdbApiKey, false),
      omdbApiKeyMask: asNullableString(scraperRaw.omdbApiKeyMask),
      enableFanart: asBoolean(scraperRaw.enableFanart, false),
      hasFanartApiKey: asBoolean(scraperRaw.hasFanartApiKey, false),
      fanartApiKeyMask: asNullableString(scraperRaw.fanartApiKeyMask),
      ratingPriority: normalizeRatingPriority(scraperRaw.ratingPriority),
      writeLockdata: asBoolean(scraperRaw.writeLockdata, false),
      respectExistingLockdata: asBoolean(scraperRaw.respectExistingLockdata, true),
      forceOverwrite: asBoolean(scraperRaw.forceOverwrite, false),
      artwork: normalizeArtworkOptions(scraperRaw.artwork),
    },
    updatedAt: asNullableString(src.updatedAt),
  };
}

function normalizeMappingView(raw: unknown): StrmMappingView | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.length === 0) return null;
  const mediaKind: StrmMediaKind =
    raw.mediaKind === "movie" || raw.mediaKind === "tv" ? raw.mediaKind : "mixed";
  const createdAt = asNullableString(raw.createdAt);
  const updatedAt = asNullableString(raw.updatedAt);
  return {
    id: raw.id,
    connectedStorageId: asString(raw.connectedStorageId, ""),
    storageLabel: asString(raw.storageLabel, ""),
    remoteRootId: asString(raw.remoteRootId, ""),
    remoteRootPath: asString(raw.remoteRootPath, ""),
    openlistPath: asString(raw.openlistPath, "/"),
    localSubpath: asString(raw.localSubpath, ""),
    embyPathPrefix: asString(raw.embyPathPrefix, ""),
    mediaKind,
    copySubtitles: asBoolean(raw.copySubtitles, true),
    uploadScrapedToCloud: asBoolean(raw.uploadScrapedToCloud, false),
    enabled: asBoolean(raw.enabled, true),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function normalizeRunningJob(raw: unknown): StrmRunningJobView | null {
  if (!isRecord(raw)) return null;
  return {
    active: asBoolean(raw.active, false),
    mode: asNullableString(raw.mode),
    done: Math.max(0, Math.floor(asNumber(raw.done, 0))),
    total: Math.max(0, Math.floor(asNumber(raw.total, 0))),
    currentItem: asNullableString(raw.currentItem),
  };
}

function normalizeConflictSide(raw: unknown): StrmConflictSide {
  const src = isRecord(raw) ? raw : {};
  return {
    connectedStorageId: asString(src.connectedStorageId, ""),
    storageLabel: asString(src.storageLabel, "未命名网盘"),
    mappingId: asString(src.mappingId, ""),
    remoteFileId: asString(src.remoteFileId, ""),
    remotePath: asString(src.remotePath, ""),
    openlistPath: asString(src.openlistPath, ""),
    fileName: asString(src.fileName, "未知文件"),
    fileSizeBytes: asNullableNumber(src.fileSizeBytes),
    qualityTag: asNullableString(src.qualityTag),
  };
}

function normalizeConflictRecord(raw: unknown): StrmConflictRecord | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.length === 0) return null;
  const status: StrmConflictStatus =
    raw.status === "kept_existing"
    || raw.status === "kept_incoming"
    || raw.status === "kept_both"
    || raw.status === "ignored"
      ? raw.status
      : "pending";
  return {
    id: raw.id,
    identityKey: asString(raw.identityKey, raw.id),
    mediaType: raw.mediaType === "tv" ? "tv" : "movie",
    tmdbId: asNullableNumber(raw.tmdbId),
    title: asString(raw.title, "未命名作品"),
    year: asNullableNumber(raw.year),
    seasonNumber: asNullableNumber(raw.seasonNumber),
    episodeCode: asNullableString(raw.episodeCode),
    existingSide: normalizeConflictSide(raw.existingSide),
    incomingSide: normalizeConflictSide(raw.incomingSide),
    status,
    resolvedAt: asNullableString(raw.resolvedAt),
    createdAt: asString(raw.createdAt, ""),
    updatedAt: asString(raw.updatedAt, ""),
  };
}

function normalizeDeleteEventRecord(raw: unknown): StrmDeleteEventRecord | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.length === 0) return null;
  const source: StrmDeleteEventSource =
    raw.source === "emby_webhook" ? "emby_webhook" : "local_watcher";
  const status: StrmDeleteEventStatus =
    raw.status === "observing"
    || raw.status === "pending_approval"
    || raw.status === "deleted_cloud"
    || raw.status === "rejected_restored"
    || raw.status === "tripped"
    || raw.status === "failed"
      ? raw.status
      : "pending_approval";
  return {
    id: raw.id,
    entryId: asString(raw.entryId, ""),
    source,
    localStrmPath: asString(raw.localStrmPath, ""),
    connectedStorageId: asString(raw.connectedStorageId, ""),
    storageLabel: asNullableString(raw.storageLabel),
    remoteFileId: asString(raw.remoteFileId, ""),
    remotePath: asString(raw.remotePath, ""),
    openlistPath: asString(raw.openlistPath, ""),
    mediaTitle: asString(raw.mediaTitle, "未命名影片"),
    status,
    fuseReason: asNullableString(raw.fuseReason),
    errorMessage: asNullableString(raw.errorMessage),
    detectedAt: asString(raw.detectedAt, ""),
    resolvedAt: asNullableString(raw.resolvedAt),
    updatedAt: asString(raw.updatedAt, ""),
  };
}

export function sanitizeSecretField(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 清理设置保存载荷：所有敏感密钥留空时直接省略，确保服务端保留原密钥不覆写。
 */
export function prepareStrmSettingsUpdatePayload(
  payload: StrmSettingsUpdatePayload,
): StrmSettingsUpdatePayload {
  const out: StrmSettingsUpdatePayload = {};
  if (payload.enabled !== undefined) out.enabled = payload.enabled;
  if (payload.strmRootDir !== undefined) out.strmRootDir = payload.strmRootDir.trim();
  if (payload.openlistBaseUrl !== undefined) out.openlistBaseUrl = payload.openlistBaseUrl.trim();
  if (payload.openlistAuthMode !== undefined) out.openlistAuthMode = payload.openlistAuthMode;
  if (payload.openlistUsername !== undefined) out.openlistUsername = payload.openlistUsername.trim();
  const openlistToken = sanitizeSecretField(payload.openlistToken);
  if (openlistToken !== undefined) out.openlistToken = openlistToken;
  const openlistPassword = sanitizeSecretField(payload.openlistPassword);
  if (openlistPassword !== undefined) out.openlistPassword = openlistPassword;
  if (payload.playUrlPrefix !== undefined) out.playUrlPrefix = payload.playUrlPrefix.trim();
  if (payload.urlEncodingMode !== undefined) out.urlEncodingMode = payload.urlEncodingMode;
  if (payload.dailyReconcileEnabled !== undefined) out.dailyReconcileEnabled = payload.dailyReconcileEnabled;
  if (payload.dailyReconcileHour !== undefined) out.dailyReconcileHour = payload.dailyReconcileHour;
  if (payload.cloudMissingAbortThresholdCount !== undefined) {
    out.cloudMissingAbortThresholdCount = payload.cloudMissingAbortThresholdCount;
  }
  if (payload.cloudMissingAbortThresholdRatio !== undefined) {
    out.cloudMissingAbortThresholdRatio = payload.cloudMissingAbortThresholdRatio;
  }
  if (payload.deleteSyncMode !== undefined) out.deleteSyncMode = payload.deleteSyncMode;
  if (payload.deleteBatchFuseCount !== undefined) out.deleteBatchFuseCount = payload.deleteBatchFuseCount;
  if (payload.deleteDelaySeconds !== undefined) out.deleteDelaySeconds = payload.deleteDelaySeconds;
  const webhookSecret = sanitizeSecretField(payload.embyWebhookSecret);
  if (webhookSecret !== undefined) out.embyWebhookSecret = webhookSecret;

  if (payload.scraper) {
    const s = payload.scraper;
    const scraperOut: StrmScraperConfigPatch = {};
    if (s.enabled !== undefined) scraperOut.enabled = s.enabled;
    if (s.enableTmdb !== undefined) scraperOut.enableTmdb = s.enableTmdb;
    if (s.enableDouban !== undefined) scraperOut.enableDouban = s.enableDouban;
    if (s.enableImdb !== undefined) scraperOut.enableImdb = s.enableImdb;
    if (s.enableBangumi !== undefined) scraperOut.enableBangumi = s.enableBangumi;
    if (s.enableOmdb !== undefined) scraperOut.enableOmdb = s.enableOmdb;
    const omdbApiKey = sanitizeSecretField(s.omdbApiKey);
    if (omdbApiKey !== undefined) scraperOut.omdbApiKey = omdbApiKey;
    if (s.enableFanart !== undefined) scraperOut.enableFanart = s.enableFanart;
    const fanartApiKey = sanitizeSecretField(s.fanartApiKey);
    if (fanartApiKey !== undefined) scraperOut.fanartApiKey = fanartApiKey;
    if (s.ratingPriority !== undefined) scraperOut.ratingPriority = [...s.ratingPriority];
    if (s.writeLockdata !== undefined) scraperOut.writeLockdata = s.writeLockdata;
    if (s.respectExistingLockdata !== undefined) scraperOut.respectExistingLockdata = s.respectExistingLockdata;
    if (s.forceOverwrite !== undefined) scraperOut.forceOverwrite = s.forceOverwrite;
    if (s.artwork !== undefined) scraperOut.artwork = { ...s.artwork };
    out.scraper = scraperOut;
  }
  return out;
}

export async function loadStrmOverview(signal?: AbortSignal): Promise<StrmOverviewResponse> {
  const raw = await requestJson<unknown>("/api/strm/overview", signal ? { signal } : {});
  if (!isRecord(raw) || raw.ok !== true) {
    throw new StrmPayloadError("STRM 概览响应格式无效，请刷新重试。");
  }
  const countsRaw = isRecord(raw.counts) ? raw.counts : {};
  const mappingsRaw = Array.isArray(raw.mappings) ? raw.mappings : [];
  const mappings: StrmMappingView[] = [];
  for (const item of mappingsRaw) {
    const normalized = normalizeMappingView(item);
    if (normalized) mappings.push(normalized);
  }
  const strmRootSource: StrmRootSource | undefined =
    raw.strmRootSource === "setting" || raw.strmRootSource === "env" || raw.strmRootSource === "default"
      ? raw.strmRootSource
      : undefined;
  const envDefaultStrmRoot = asNullableString(raw.envDefaultStrmRoot);
  return {
    ok: true,
    strmRoot: asString(raw.strmRoot, "/app/strm"),
    ...(strmRootSource ? { strmRootSource } : {}),
    ...(envDefaultStrmRoot ? { envDefaultStrmRoot } : {}),
    sentinelHealthy: asBoolean(raw.sentinelHealthy, false),
    sentinelMessage: asString(raw.sentinelMessage, ""),
    counts: {
      mappingsEnabled: Math.max(0, Math.floor(asNumber(countsRaw.mappingsEnabled, 0))),
      entriesTotal: Math.max(0, Math.floor(asNumber(countsRaw.entriesTotal, 0))),
      scrapedDone: Math.max(0, Math.floor(asNumber(countsRaw.scrapedDone, 0))),
      pendingConflicts: Math.max(0, Math.floor(asNumber(countsRaw.pendingConflicts, 0))),
      pendingDeletes: Math.max(0, Math.floor(asNumber(countsRaw.pendingDeletes, 0))),
    },
    runningJob: normalizeRunningJob(raw.runningJob),
    settings: normalizeStrmSettingsView(raw.settings),
    mappings,
  };
}

export async function saveStrmSettings(
  payload: StrmSettingsUpdatePayload,
  signal?: AbortSignal,
): Promise<StrmSettingsView> {
  const cleaned = prepareStrmSettingsUpdatePayload(payload);
  const raw = await requestJson<unknown>("/api/strm/settings", {
    method: "PUT",
    ...(signal ? { signal } : {}),
    body: JSON.stringify(cleaned),
  });
  if (!isRecord(raw)) {
    throw new StrmPayloadError("保存配置后服务器返回了无效响应。");
  }
  assertOkEnvelope(raw, "保存 STRM 配置失败。");
  const nextSettings = raw.settings ?? raw.item ?? raw;
  if (!isRecord(nextSettings)) {
    throw new StrmPayloadError("保存配置后服务器缺少有效配置数据。");
  }
  return normalizeStrmSettingsView(nextSettings);
}

export interface StrmLocalArtifactStats {
  strmCount: number;
  nfoCount: number;
  imageCount: number;
  subtitleCount: number;
  otherCount: number;
  totalFiles: number;
  totalBytes: number;
  truncated: boolean;
}

export interface StrmPathChangeOffer {
  kind: "root_change" | "mapping_local_change" | "openlist_url_change" | "emby_prefix_change";
  title: string;
  summary: string;
  fromPath?: string;
  toPath?: string;
  mappingId?: string;
  fromOpenlistPath?: string;
  toOpenlistPath?: string;
  embyPathPrefix?: string;
  stats?: StrmLocalArtifactStats;
  affectedEntriesCount?: number;
}

export type StrmPathSyncRequest =
  | {
      action: "migrate_root";
      fromPath: string;
      toPath?: string;
      overwriteExisting?: boolean;
    }
  | {
      action: "migrate_mapping_local";
      mappingId: string;
      fromLocalSubpath: string;
      toLocalSubpath?: string;
      fromOpenlistPath?: string;
      toOpenlistPath?: string;
      overwriteExisting?: boolean;
    }
  | {
      action: "rewrite_openlist_urls";
      mappingId?: string;
      fromOpenlistPath?: string;
      toOpenlistPath?: string;
    }
  | {
      action: "refresh_emby_prefix";
      mappingId: string;
    };

export interface StrmPathSyncResult {
  ok: true;
  action: StrmPathSyncRequest["action"];
  summary: string;
  copiedFiles: number;
  skippedFiles: number;
  failedFiles: number;
  rewrittenStrmCount: number;
  updatedEntryCount: number;
  updatedScrapeRecords: number;
  totalBytes: number;
  embyRefreshed?: boolean;
  warnings: string[];
}

export async function saveStrmSettingsDetailed(
  payload: StrmSettingsUpdatePayload,
  signal?: AbortSignal,
): Promise<{ settings: StrmSettingsView; pathChangeOffer?: StrmPathChangeOffer | null }> {
  const cleaned = prepareStrmSettingsUpdatePayload(payload);
  const raw = await requestJson<unknown>("/api/strm/settings", {
    method: "PUT",
    ...(signal ? { signal } : {}),
    body: JSON.stringify(cleaned),
  });
  if (!isRecord(raw)) {
    throw new StrmPayloadError("保存配置后服务器返回了无效响应。");
  }
  assertOkEnvelope(raw, "保存 STRM 配置失败。");
  const nextSettings = raw.settings ?? raw.item ?? raw;
  if (!isRecord(nextSettings)) {
    throw new StrmPayloadError("保存配置后服务器缺少有效配置数据。");
  }
  const offer = isRecord(raw.pathChangeOffer)
    ? (raw.pathChangeOffer as unknown as StrmPathChangeOffer)
    : null;
  return {
    settings: normalizeStrmSettingsView(nextSettings),
    pathChangeOffer: offer,
  };
}

export async function syncStrmPathChange(
  payload: StrmPathSyncRequest,
  signal?: AbortSignal,
): Promise<StrmPathSyncResult> {
  const raw = await requestJson<unknown>("/api/strm/path-sync", {
    method: "POST",
    ...(signal ? { signal } : {}),
    body: JSON.stringify(payload),
  });
  if (!isRecord(raw)) {
    throw new StrmPayloadError("路径同步响应无效。");
  }
  assertOkEnvelope(raw, "路径同步执行失败。");
  return raw as unknown as StrmPathSyncResult;
}

export async function testOpenlistConnection(
  payload: StrmOpenlistTestPayload = {},
  signal?: AbortSignal,
): Promise<StrmOpenlistTestResult> {
  const body: StrmOpenlistTestPayload = {};
  if (payload.openlistBaseUrl !== undefined && payload.openlistBaseUrl.trim().length > 0) {
    body.openlistBaseUrl = payload.openlistBaseUrl.trim();
  }
  if (payload.openlistAuthMode !== undefined) {
    body.openlistAuthMode = payload.openlistAuthMode;
  }
  if (payload.openlistUsername !== undefined && payload.openlistUsername.trim().length > 0) {
    body.openlistUsername = payload.openlistUsername.trim();
  }
  const token = sanitizeSecretField(payload.openlistToken);
  if (token !== undefined) body.openlistToken = token;
  const password = sanitizeSecretField(payload.openlistPassword);
  if (password !== undefined) body.openlistPassword = password;

  const raw = await requestJson<unknown>("/api/strm/openlist/test", {
    method: "POST",
    ...(signal ? { signal } : {}),
    body: JSON.stringify(body),
  });
  if (!isRecord(raw) || typeof raw.ok !== "boolean") {
    throw new StrmPayloadError("测试 OpenList 连接返回了无效结果。");
  }
  const rootCount = asNullableNumber(raw.rootCount);
  return {
    ok: raw.ok,
    message: asString(raw.message, raw.ok ? "连接成功" : "连接失败"),
    ...(rootCount !== null ? { rootCount } : {}),
  };
}

export async function browseOpenlistDirectory(
  path: string,
  options: { refresh?: boolean; signal?: AbortSignal } = {},
): Promise<StrmOpenlistBrowseResponse> {
  const normalizedPath = normalizeOpenlistPath(path);
  const raw = await requestJson<unknown>("/api/strm/openlist/browse", {
    method: "POST",
    ...(options.signal ? { signal: options.signal } : {}),
    body: JSON.stringify({
      path: normalizedPath,
      ...(options.refresh ? { refresh: true } : {}),
    }),
  });
  if (!isRecord(raw) || raw.ok !== true || !Array.isArray(raw.items)) {
    throw new StrmPayloadError("无法读取 OpenList 目录列表，请检查连接后重试。");
  }
  const items: StrmOpenlistBrowseItem[] = [];
  for (const item of raw.items) {
    if (!isRecord(item) || typeof item.name !== "string") continue;
    items.push({
      name: item.name,
      path: asString(item.path, joinOpenlistPath(normalizedPath, item.name)),
      isDir: asBoolean(item.isDir, false),
      size: Math.max(0, asNumber(item.size, 0)),
    });
  }
  return {
    ok: true,
    path: asString(raw.path, normalizedPath),
    items,
  };
}

export async function createStrmMapping(
  payload: StrmMappingPayload,
  signal?: AbortSignal,
): Promise<StrmMappingView> {
  const raw = await requestJson<unknown>("/api/strm/mappings", {
    method: "POST",
    ...(signal ? { signal } : {}),
    body: JSON.stringify(payload),
  });
  if (!isRecord(raw)) {
    throw new StrmPayloadError("新建目录映射响应无效。");
  }
  assertOkEnvelope(raw, "新建目录映射失败。");
  const item = normalizeMappingView(raw.mapping ?? raw.item ?? raw);
  if (!item) {
    throw new StrmPayloadError("新建目录映射缺少有效记录标识。");
  }
  return item;
}

function normalizeAutoAlignCandidate(raw: unknown): StrmAutoAlignCandidateView | null {
  if (!isRecord(raw) || typeof raw.remoteRootId !== "string") return null;
  const mediaKind: StrmMediaKind =
    raw.mediaKind === "movie" || raw.mediaKind === "tv" ? raw.mediaKind : "mixed";
  const matchStrategy: StrmAutoAlignMatchStrategy =
    raw.matchStrategy === "exact_path"
    || raw.matchStrategy === "fingerprint"
    || raw.matchStrategy === "folder_name"
      ? raw.matchStrategy
      : "unmatched";
  const appliedAction: StrmAutoAlignCandidateView["appliedAction"] =
    raw.appliedAction === "created"
    || raw.appliedAction === "updated"
    || raw.appliedAction === "skipped"
      ? raw.appliedAction
      : "none";
  return {
    remoteRootId: raw.remoteRootId,
    remoteRootPath: asString(raw.remoteRootPath, ""),
    mediaKind,
    openlistPath: asNullableString(raw.openlistPath),
    localSubpath: asString(raw.localSubpath, ""),
    embyPathPrefix: asString(raw.embyPathPrefix, ""),
    matchStrategy,
    verifiedReachable: asBoolean(raw.verifiedReachable, false),
    matchedSampleFolders: Array.isArray(raw.matchedSampleFolders)
      ? raw.matchedSampleFolders.filter((v): v is string => typeof v === "string")
      : [],
    sampleRelativePath: asNullableString(raw.sampleRelativePath),
    sampleStrmUrl: asNullableString(raw.sampleStrmUrl),
    existingMappingId: asNullableString(raw.existingMappingId),
    appliedAction,
    note: asString(raw.note, ""),
  };
}

export async function autoAlignStrmMappings(
  payload: StrmAutoAlignPayload,
  signal?: AbortSignal,
): Promise<StrmAutoAlignResult> {
  const raw = await requestJson<unknown>("/api/strm/mappings/auto-align", {
    method: "POST",
    ...(signal ? { signal } : {}),
    body: JSON.stringify({
      connectedStorageId: payload.connectedStorageId,
      openlistMountRoot: normalizeOpenlistPath(payload.openlistMountRoot || "/"),
      ...(payload.apply !== undefined ? { apply: payload.apply } : {}),
      ...(payload.copySubtitles !== undefined ? { copySubtitles: payload.copySubtitles } : {}),
      ...(payload.uploadScrapedToCloud !== undefined
        ? { uploadScrapedToCloud: payload.uploadScrapedToCloud }
        : {}),
      ...(payload.embyBasePrefix !== undefined ? { embyBasePrefix: payload.embyBasePrefix.trim() } : {}),
    }),
  });
  if (!isRecord(raw)) {
    throw new StrmPayloadError("智能对齐响应格式无效，请稍后重试。");
  }
  assertOkEnvelope(raw, "智能对齐网盘目录失败。");
  const candidatesRaw = Array.isArray(raw.candidates) ? raw.candidates : [];
  const candidates: StrmAutoAlignCandidateView[] = [];
  for (const item of candidatesRaw) {
    const normalized = normalizeAutoAlignCandidate(item);
    if (normalized) candidates.push(normalized);
  }
  return {
    ok: true,
    connectedStorageId: asString(raw.connectedStorageId, payload.connectedStorageId),
    storageLabel: asString(raw.storageLabel, ""),
    openlistMountRoot: asString(raw.openlistMountRoot, normalizeOpenlistPath(payload.openlistMountRoot || "/")),
    applied: asBoolean(raw.applied, Boolean(payload.apply)),
    createdCount: Math.max(0, Math.floor(asNumber(raw.createdCount, 0))),
    updatedCount: Math.max(0, Math.floor(asNumber(raw.updatedCount, 0))),
    candidates,
  };
}

export async function updateStrmMapping(
  id: string,
  payload: Partial<StrmMappingPayload>,
  signal?: AbortSignal,
): Promise<StrmMappingView> {
  const raw = await requestJson<unknown>(`/api/strm/mappings/${encodeURIComponent(id)}`, {
    method: "PATCH",
    ...(signal ? { signal } : {}),
    body: JSON.stringify(payload),
  });
  if (!isRecord(raw)) {
    throw new StrmPayloadError("更新目录映射响应无效。");
  }
  assertOkEnvelope(raw, "更新目录映射失败。");
  const item = normalizeMappingView(raw.mapping ?? raw.item ?? raw);
  if (!item) {
    throw new StrmPayloadError("更新目录映射缺少有效记录标识。");
  }
  return item;
}

export async function updateStrmMappingDetailed(
  id: string,
  payload: Partial<StrmMappingPayload>,
  signal?: AbortSignal,
): Promise<{ mapping: StrmMappingView; pathChangeOffer?: StrmPathChangeOffer | null }> {
  const raw = await requestJson<unknown>(`/api/strm/mappings/${encodeURIComponent(id)}`, {
    method: "PATCH",
    ...(signal ? { signal } : {}),
    body: JSON.stringify(payload),
  });
  if (!isRecord(raw)) {
    throw new StrmPayloadError("更新目录映射响应无效。");
  }
  assertOkEnvelope(raw, "更新目录映射失败。");
  const item = normalizeMappingView(raw.mapping ?? raw.item ?? raw);
  if (!item) {
    throw new StrmPayloadError("更新目录映射缺少有效记录标识。");
  }
  const offer = isRecord(raw.pathChangeOffer)
    ? (raw.pathChangeOffer as unknown as StrmPathChangeOffer)
    : null;
  return { mapping: item, pathChangeOffer: offer };
}

export async function deleteStrmMapping(id: string, signal?: AbortSignal): Promise<void> {
  const raw = await requestJson<unknown>(`/api/strm/mappings/${encodeURIComponent(id)}`, {
    method: "DELETE",
    ...(signal ? { signal } : {}),
  });
  if (isRecord(raw)) {
    assertOkEnvelope(raw, "删除目录映射失败。");
  }
}

export async function runStrmAction(
  action: StrmRunAction,
  options: { mappingId?: string; forceRefreshIndex?: boolean; signal?: AbortSignal } = {},
): Promise<StrmRunResult> {
  const body: { action: StrmRunAction; mappingId?: string; forceRefreshIndex?: boolean } = {
    action,
  };
  if (options.mappingId) body.mappingId = options.mappingId;
  if (options.forceRefreshIndex) body.forceRefreshIndex = true;
  const raw = await requestJson<unknown>("/api/strm/run", {
    method: "POST",
    ...(options.signal ? { signal: options.signal } : {}),
    body: JSON.stringify(body),
  });
  if (!isRecord(raw)) {
    throw new StrmPayloadError("任务操作返回了无效响应。");
  }
  assertOkEnvelope(raw, "启动或停止 STRM 任务失败。");
  const message = asNullableString(raw.message);
  return {
    ok: true,
    ...(message ? { message } : {}),
    runningJob: normalizeRunningJob(raw.runningJob),
  };
}

export async function loadStrmConflicts(
  status: "pending" | "all" = "pending",
  signal?: AbortSignal,
): Promise<StrmConflictRecord[]> {
  const query = new URLSearchParams({ status }).toString();
  const raw = await requestJson<unknown>(`/api/strm/conflicts?${query}`, signal ? { signal } : {});
  if (!isRecord(raw)) {
    throw new StrmPayloadError("读取跨盘冲突列表失败。");
  }
  assertOkEnvelope(raw, "读取跨盘冲突列表失败。");
  const list = Array.isArray(raw.items)
    ? raw.items
    : Array.isArray(raw.conflicts)
      ? raw.conflicts
      : null;
  if (!list) {
    throw new StrmPayloadError("跨盘冲突列表格式异常。");
  }
  const records: StrmConflictRecord[] = [];
  for (const item of list) {
    const normalized = normalizeConflictRecord(item);
    if (normalized) records.push(normalized);
  }
  return records;
}

export async function resolveStrmConflict(
  id: string,
  payload: ResolveStrmConflictPayload,
  signal?: AbortSignal,
): Promise<{ ok: boolean; message?: string }> {
  const raw = await requestJson<unknown>(
    `/api/strm/conflicts/${encodeURIComponent(id)}/resolve`,
    {
      method: "POST",
      ...(signal ? { signal } : {}),
      body: JSON.stringify(payload),
    },
  );
  if (!isRecord(raw)) {
    throw new StrmPayloadError("提交冲突裁决返回了无效响应。");
  }
  assertOkEnvelope(raw, "提交冲突裁决失败。");
  const message = asNullableString(raw.message);
  return {
    ok: true,
    ...(message ? { message } : {}),
  };
}

export async function loadStrmDeleteEvents(
  status: "pending" | "all" = "pending",
  signal?: AbortSignal,
): Promise<StrmDeleteEventRecord[]> {
  const query = new URLSearchParams({ status }).toString();
  const raw = await requestJson<unknown>(
    `/api/strm/delete-events?${query}`,
    signal ? { signal } : {},
  );
  if (!isRecord(raw)) {
    throw new StrmPayloadError("读取删片审批列表失败。");
  }
  assertOkEnvelope(raw, "读取删片审批列表失败。");
  const list = Array.isArray(raw.items)
    ? raw.items
    : Array.isArray(raw.events)
      ? raw.events
      : null;
  if (!list) {
    throw new StrmPayloadError("删片审批列表格式异常。");
  }
  const records: StrmDeleteEventRecord[] = [];
  for (const item of list) {
    const normalized = normalizeDeleteEventRecord(item);
    if (normalized) records.push(normalized);
  }
  return records;
}

export async function actOnStrmDeleteEvent(
  id: string,
  action: StrmDeleteEventAction,
  signal?: AbortSignal,
): Promise<{ ok: boolean; message?: string }> {
  const raw = await requestJson<unknown>(
    `/api/strm/delete-events/${encodeURIComponent(id)}/action`,
    {
      method: "POST",
      ...(signal ? { signal } : {}),
      body: JSON.stringify({ action }),
    },
  );
  if (!isRecord(raw)) {
    throw new StrmPayloadError("处理删片审批返回了无效响应。");
  }
  assertOkEnvelope(raw, "处理删片审批失败。");
  const message = asNullableString(raw.message);
  return {
    ok: true,
    ...(message ? { message } : {}),
  };
}

export function buildStrmLogStreamUrl(sinceSeq?: number): string {
  if (sinceSeq !== undefined && sinceSeq > 0) {
    const params = new URLSearchParams({ sinceSeq: String(Math.floor(sinceSeq)) });
    return `/api/strm/logs/stream?${params.toString()}`;
  }
  return "/api/strm/logs/stream";
}

export function mergeStrmLogs(
  existing: readonly StrmLogEntry[],
  incoming: readonly StrmLogEntry[],
  clearedSeq: number,
  maxItems = MAX_VISIBLE_STRM_LOGS,
): StrmLogEntry[] {
  if (incoming.length === 0) return existing as StrmLogEntry[];
  const bySeq = new Map<number, StrmLogEntry>();
  for (const item of existing) {
    bySeq.set(item.seq, item);
  }
  let changed = false;
  for (const item of incoming) {
    if (item.seq > 0 && item.seq <= clearedSeq) continue;
    if (!bySeq.has(item.seq)) {
      bySeq.set(item.seq, item);
      changed = true;
    }
  }
  if (!changed) return existing as StrmLogEntry[];
  const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return sorted.length > maxItems ? sorted.slice(sorted.length - maxItems) : sorted;
}

export function normalizeOpenlistPath(raw: string): string {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (!trimmed || trimmed === "/") return "/";
  const parts = trimmed.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  return `/${parts.join("/")}`;
}

export function joinOpenlistPath(parent: string, childName: string): string {
  const base = normalizeOpenlistPath(parent);
  const cleanChild = childName.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!cleanChild) return base;
  return base === "/" ? `/${cleanChild}` : `${base}/${cleanChild}`;
}

export function validateLocalSubpath(raw: string): string | null {
  const trimmed = raw.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "请填写本地 STRM 存放子目录（例如「电影」或「剧集」）。";
  if (trimmed.includes("\0")) return "目录名不能包含非法空字符。";
  const segments = trimmed.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return "子目录不能包含「..」或多余斜杠，请填写干净的相对目录名。";
  }
  return null;
}

export function normalizeLocalSubpath(raw: string): string {
  return raw.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
}

export function formatStrmBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "未知大小";
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(2)} ${units[index]}`;
}

export function formatStrmTimestamp(timestamp: string | null | undefined): string {
  if (!timestamp) return "—";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
}

export function getErrorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiRequestError || cause instanceof StrmPayloadError || cause instanceof Error) {
    return cause.message || fallback;
  }
  return fallback;
}

export { ApiRequestError };
