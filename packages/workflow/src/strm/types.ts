/**
 * 巡影「STRM 与刮削」全链路权威类型契约与默认值定义。
 *
 * 本文件保持纯类型与纯默认值工厂，不引入 Node 原生模块或数据库驱动，
 * 以便 workflow 内部多轨道及上层应用安全复用。
 */

/** STRM 播放链接路径编码策略：按段编码（默认推荐）或原文保留。 */
export type StrmUrlEncodingMode = "segment" | "raw";

/** Emby / 本地删片反向联动删除云端原文件的安全模式。 */
export type StrmDeleteSyncMode = "off" | "approval" | "auto_safe";

/** OpenList 鉴权方式：长期令牌或账号密码自动换取 JWT。 */
export type StrmOpenListAuthMode = "token" | "password";

/** 目录映射承载的媒体分类。 */
export type StrmMediaKind = "movie" | "tv" | "mixed";

/** STRM 账本与刮削归属的标准 TMDB 媒体类型。 */
export type StrmMediaType = "movie" | "tv";

/** 单条 STRM 记录的刮削状态。 */
export type StrmEntryScrapeStatus = "pending" | "done" | "failed" | "skipped";

/** 单条 STRM 记录的元数据/图片回传云端状态。 */
export type StrmEntryCloudUploadStatus = "none" | "pending" | "done" | "failed";

/** 单条 STRM 记录的生命周期状态。 */
export type StrmEntryStatus = "active" | "deleted_cloud" | "deleted_local";

/** 跨盘同作品/同集冲突裁决状态。 */
export type StrmConflictStatus =
  | "pending"
  | "kept_existing"
  | "kept_incoming"
  | "kept_both"
  | "ignored";

/** 反向删片事件来源。 */
export type StrmDeleteEventSource = "local_watcher" | "emby_webhook";

/** 反向删片事件状态流转。 */
export type StrmDeleteEventStatus =
  | "observing"
  | "pending_approval"
  | "deleted_cloud"
  | "rejected_restored"
  | "tripped"
  | "failed";

/**
 * 刮削图片下载开关配置。
 * 默认仅下载 Emby 与爆米花核心展示的实用 6 图，高级图种默认关闭。
 */
export interface StrmArtworkOptions {
  /** 主海报（poster.jpg），默认开启。 */
  poster: boolean;
  /** 主背景图（fanart.jpg），默认开启。 */
  fanart: boolean;
  /** 透明标题图（clearlogo.png），默认开启。 */
  clearlogo: boolean;
  /** 横版缩略图（thumb.jpg），默认开启。 */
  thumb: boolean;
  /** 分季海报（seasonXX-poster.jpg / season-specials-poster.jpg），默认开启。 */
  seasonPoster: boolean;
  /** 单集剧照（<视频同名>-thumb.jpg），默认开启。 */
  episodeThumb: boolean;
  /** 高级：横幅图（banner.jpg），默认关闭。 */
  banner: boolean;
  /** 高级：光盘碟面图（disc.png），默认关闭。 */
  disc: boolean;
  /** 高级：额外背景图数量（fanart1..N.jpg），默认 0。 */
  extraFanartCount: number;
  /** 高级：下载本地演员头像到 .actors/，默认关闭。 */
  downloadActors: boolean;
}

/** TMM 级多源刮削配置。 */
export interface StrmScraperConfig {
  enabled: boolean;
  enableTmdb: boolean;
  enableDouban: boolean;
  enableImdb: boolean;
  enableBangumi: boolean;
  enableOmdb: boolean;
  omdbApiKeyEncrypted: string | null;
  enableFanart: boolean;
  fanartApiKeyEncrypted: string | null;
  ratingPriority: string[];
  writeLockdata: boolean;
  respectExistingLockdata: boolean;
  forceOverwrite: boolean;
  artwork: StrmArtworkOptions;
}

/** 面向前端/日志的刮削配置脱敏视图（严禁包含密文或明文）。 */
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

/** 账号级 STRM 与刮削总配置（对应 `strm_settings` 表）。 */
export interface StrmSettingsRecord {
  accountId: string;
  enabled: boolean;
  openlistBaseUrl: string;
  openlistAuthMode: StrmOpenListAuthMode;
  openlistUsername: string;
  openlistTokenEncrypted: string | null;
  openlistPasswordEncrypted: string | null;
  playUrlPrefix: string;
  urlEncodingMode: StrmUrlEncodingMode;
  dailyReconcileEnabled: boolean;
  dailyReconcileHour: number;
  cloudMissingAbortThresholdCount: number;
  cloudMissingAbortThresholdRatio: number;
  deleteSyncMode: StrmDeleteSyncMode;
  deleteBatchFuseCount: number;
  deleteDelaySeconds: number;
  embyWebhookSecretEncrypted: string | null;
  scraper: StrmScraperConfig;
  updatedAt: string;
}

/** 面向接口返回与前端展示的配置脱敏视图。 */
export interface StrmSettingsView {
  accountId: string;
  enabled: boolean;
  openlistBaseUrl: string;
  openlistAuthMode: StrmOpenListAuthMode;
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
  scraper: StrmScraperConfigView;
  updatedAt: string;
}

/** 云端目录 ↔ OpenList 路径 ↔ 本地 STRM 路径映射（对应 `strm_directory_mappings` 表）。 */
export interface StrmDirectoryMapping {
  id: string;
  accountId: string;
  connectedStorageId: string;
  storageLabel: string;
  remoteRootId: string | null;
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

/** 单条 STRM 映射账本记录（对应 `strm_entries` 表）。 */
export interface StrmEntryRecord {
  id: string;
  accountId: string;
  mappingId: string;
  connectedStorageId: string;
  remoteFileId: string | null;
  remotePath: string;
  openlistPath: string;
  localStrmPath: string;
  fileSizeBytes: number | null;
  tmdbId: number | null;
  mediaType: StrmMediaType | null;
  title: string | null;
  year: number | null;
  seasonNumber: number | null;
  episodeCodes: string[];
  strmHash: string;
  scrapeStatus: StrmEntryScrapeStatus;
  cloudUploadStatus: StrmEntryCloudUploadStatus;
  status: StrmEntryStatus;
  lastSeenAt: string;
  createdAt: string;
  updatedAt: string;
}

/** 单条评分源缓存结构。 */
export interface StrmScrapeRatingEntry {
  value: number;
  votes?: number;
  max?: number;
}

/** 刮削聚合外部 ID 结构。 */
export interface StrmScrapeExternalIds {
  imdbId?: string | null;
  tvdbId?: number | null;
  doubanId?: string | null;
  bangumiId?: number | null;
  [key: string]: string | number | null | undefined;
}

/** 作品级刮削聚合缓存记录（对应 `strm_scrape_records` 表，主键 `accountId + mediaType + tmdbId`）。 */
export interface StrmScrapeRecord {
  accountId: string;
  mediaType: StrmMediaType;
  tmdbId: number;
  metadataJson: Record<string, unknown>;
  ratingsJson: Record<string, StrmScrapeRatingEntry>;
  externalIdsJson: StrmScrapeExternalIds;
  writtenFiles: string[];
  updatedAt: string;
}

/** 跨盘冲突对比单侧信息。 */
export interface StrmConflictSide {
  connectedStorageId: string;
  storageLabel: string;
  mappingId: string;
  remoteFileId: string | null;
  remotePath: string;
  openlistPath: string;
  fileName: string;
  fileSizeBytes: number | null;
  qualityTag: string | null;
}

/** 跨盘同作品/同集冲突记录（对应 `strm_conflicts` 表）。 */
export interface StrmConflictRecord {
  id: string;
  accountId: string;
  identityKey: string;
  mediaType: StrmMediaType;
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

/** 本地 / Emby 反向删片审批与审计事件（对应 `strm_delete_events` 表）。 */
export interface StrmDeleteEventRecord {
  id: string;
  accountId: string;
  entryId: string | null;
  source: StrmDeleteEventSource;
  localStrmPath: string;
  connectedStorageId: string;
  remoteFileId: string | null;
  remotePath: string;
  openlistPath: string;
  mediaTitle: string | null;
  status: StrmDeleteEventStatus;
  fuseReason: string | null;
  errorMessage: string | null;
  detectedAt: string;
  resolvedAt: string | null;
  updatedAt: string;
}

/** 概览计数汇总。 */
export interface StrmOverviewCounts {
  mappingsEnabled: number;
  entriesTotal: number;
  entriesActive: number;
  scrapedDone: number;
  pendingConflicts: number;
  pendingDeletes: number;
}

/** OpenList 目录索引中的单个子节点快照。 */
export interface StrmDirectoryIndexEntry {
  name: string;
  isDir: boolean;
  size: number;
  modified?: string;
  sign?: string;
}

/** 持久化 OpenList 目录索引记录（对应 `strm_directory_index` 表）。 */
export interface StrmDirectoryIndexRecord {
  accountId: string;
  mappingId: string;
  dirPath: string;
  dirModified: string;
  entries: StrmDirectoryIndexEntry[];
  indexedAt: string;
}

/** OpenList 标准目录项。 */
export interface OpenListFileItem {
  name: string;
  isDir: boolean;
  size: number;
  modified: string;
  sign: string;
}

/** OpenList 列目录分页参数。 */
export interface OpenListListDirectoryOptions {
  page?: number;
  perPage?: number;
  refresh?: boolean;
  password?: string;
}

/** OpenList 列目录分页结果。 */
export interface OpenListListDirectoryResult {
  path: string;
  items: OpenListFileItem[];
  total: number;
  page: number;
  perPage: number;
  provider: string | null;
}

/** OpenList 单文件/目录详情。 */
export interface OpenListFileInfo extends OpenListFileItem {
  rawUrl: string | null;
  provider: string | null;
}

/** OpenList 下载选项。 */
export interface OpenListDownloadOptions {
  maxBytes?: number;
  password?: string;
}

/** OpenList 下载结果。 */
export interface OpenListDownloadResult {
  buffer: Buffer;
  size: number;
  contentType: string | null;
  fileName: string;
}

/** OpenList 上传选项。 */
export interface OpenListUploadOptions {
  contentType?: string;
  asTask?: boolean;
}

/** OpenList 连通性测试结果。 */
export interface OpenListTestConnectionResult {
  ok: boolean;
  message: string;
  username?: string | null;
  rootCount?: number;
}

/** OpenList 客户端构造选项。 */
export interface OpenListClientOptions {
  baseUrl: string;
  authMode: StrmOpenListAuthMode;
  token?: string | null;
  username?: string | null;
  password?: string | null;
  timeoutMs?: number;
  downloadTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** OpenList HTTP 客户端接口契约。 */
export interface OpenListClient {
  testConnection(): Promise<OpenListTestConnectionResult>;
  listDirectory(
    dirPath: string,
    options?: OpenListListDirectoryOptions,
  ): Promise<OpenListListDirectoryResult>;
  getFileInfo(filePath: string, options?: { password?: string }): Promise<OpenListFileInfo>;
  downloadFile(
    filePath: string,
    options?: OpenListDownloadOptions,
  ): Promise<OpenListDownloadResult>;
  uploadFile(
    remotePath: string,
    content: Buffer | Uint8Array | string,
    options?: OpenListUploadOptions,
  ): Promise<void>;
  removeFiles(dirPath: string, names: readonly string[]): Promise<void>;
}

/** 默认评分源优先级。 */
export const DEFAULT_STRM_RATING_PRIORITY: readonly string[] = [
  "douban",
  "imdb",
  "themoviedb",
  "bangumi",
];

/** 默认图片选项：实用 6 图全部开启，高级图种默认关闭。 */
export function createDefaultStrmArtworkOptions(): StrmArtworkOptions {
  return {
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
}

/** 构造默认刮削配置。 */
export function createDefaultStrmScraperConfig(): StrmScraperConfig {
  return {
    enabled: true,
    enableTmdb: true,
    enableDouban: true,
    enableImdb: true,
    enableBangumi: true,
    enableOmdb: false,
    omdbApiKeyEncrypted: null,
    enableFanart: false,
    fanartApiKeyEncrypted: null,
    ratingPriority: [...DEFAULT_STRM_RATING_PRIORITY],
    writeLockdata: false,
    respectExistingLockdata: true,
    forceOverwrite: false,
    artwork: createDefaultStrmArtworkOptions(),
  };
}

/** 构造账号默认 STRM 配置记录。 */
export function createDefaultStrmSettings(
  accountId: string,
  now = new Date().toISOString(),
): StrmSettingsRecord {
  return {
    accountId,
    enabled: false,
    openlistBaseUrl: "",
    openlistAuthMode: "token",
    openlistUsername: "",
    openlistTokenEncrypted: null,
    openlistPasswordEncrypted: null,
    playUrlPrefix: "",
    urlEncodingMode: "segment",
    dailyReconcileEnabled: true,
    dailyReconcileHour: 4,
    cloudMissingAbortThresholdCount: 10,
    cloudMissingAbortThresholdRatio: 0.15,
    deleteSyncMode: "approval",
    deleteBatchFuseCount: 10,
    deleteDelaySeconds: 15,
    embyWebhookSecretEncrypted: null,
    scraper: createDefaultStrmScraperConfig(),
    updatedAt: now,
  };
}
