/**
 * Emby / Jellyfin 真实库存缺集回扫与画质洗版基线纯类型、常量与工具模块
 * （导出为 @media-track/workflow/media-server-audit-config）。
 *
 * 严格前后端边界：
 * 本文件严禁静态或动态导入 pg、任何 node:* 模块、AI SDK 或 ../postgres.js，
 * 以便 Next.js "use client" 客户端组件安全复用。
 */

export type MediaServerAuditKind = "emby" | "jellyfin";

export type MediaServerAuditItemKind = "missing" | "upgrade";

export type MediaServerAuditItemStatus = "pending" | "enqueued" | "skipped" | "failed";

export interface MediaServerAuditConfig {
  /** 总开关（默认关闭，按需开启后台定时回扫）。 */
  enabled: boolean;
  /** 指定要扫描的媒体服务器；空数组表示全部已配置服务器。 */
  servers: MediaServerAuditKind[];
  /** 指定要扫描的媒体库 ID；空数组表示全部剧集/电影库。 */
  libraryIds: string[];
  /** 播出缓冲天数（默认 2 天），避免刚播出尚无片源时白跑搜索。 */
  airDateBufferDays: number;
  /** 是否包含第 0 季特别篇（默认 false）。 */
  includeSpecials: boolean;
  /** 是否将整季缺失也纳入自动入队范围（默认 false，仅补残缺季）。 */
  includeFullSeasonMissing: boolean;
  /** 单轮最大入队数量（默认 10，范围 1..50）。 */
  maxEnqueuePerRun: number;
  /** 后台定时回扫间隔小时数（默认 24，范围 6..168）。 */
  scanIntervalHours: number;
  /** 缺集回扫后是否自动入队（默认 false，先预览）。 */
  autoEnqueueMissing: boolean;
  /** 是否开启画质洗版检测（默认 false）。 */
  upgradeEnabled: boolean;
  /** 洗版目标最低分辨率等级（审计模块统一映射：1=480p, 2=720p, 3=1080p, 4=2160p/4K, 5=4320p/8K）。 */
  upgradeTargetMinRank: number;
  /** 同档分辨率洗版最小体积倍率（0 表示关闭；开启时限 1.2..5.0）。 */
  upgradeSameRankMinSizeRatio: number;
  /** 洗版检测到目标后是否自动入队换源（默认 false）。 */
  upgradeAutoEnqueue: boolean;
  /** 洗版新版本入库验证通过后是否自动删除未受保护的旧副本（默认 false；PT/特效字幕永不删除）。 */
  upgradeDeleteOldOnSuccess: boolean;
}

export interface MediaServerLibraryOption {
  serverKind: MediaServerAuditKind;
  libraryId: string;
  name: string;
  collectionType: string;
  locations: string[];
}

export interface MediaServerMediaQuality {
  resolutionLabel: string;
  resolutionRank: number;
  width: number | null;
  height: number | null;
  codec: string | null;
  videoRange: string | null;
  sizeBytes: number | null;
  protected: boolean;
  isPt: boolean;
  hasSpecialSubtitle: boolean;
  protectionReasons: string[];
}

export interface MediaServerEpisodeEntry {
  itemId: string;
  seasonNumber: number;
  episodeNumber: number;
  path: string | null;
  quality: MediaServerMediaQuality;
}

export interface MediaServerSeriesInventory {
  serverKind: MediaServerAuditKind;
  itemId: string;
  title: string;
  year: number | null;
  tmdbId: number;
  path: string | null;
  episodes: MediaServerEpisodeEntry[];
}

export interface MediaServerMovieInventory {
  serverKind: MediaServerAuditKind;
  itemId: string;
  title: string;
  year: number | null;
  tmdbId: number;
  path: string | null;
  quality: MediaServerMediaQuality;
}

export interface MediaServerInventorySnapshot {
  serverKind: MediaServerAuditKind;
  scannedAt: string;
  seriesCount: number;
  episodeCount: number;
  movieCount: number;
  series: MediaServerSeriesInventory[];
  movies: MediaServerMovieInventory[];
}

export interface MissingSeasonFinding {
  itemKey: string;
  serverKind: MediaServerAuditKind;
  mediaType: "tv";
  tmdbId: number;
  title: string;
  year: number | null;
  seasonNumber: number;
  airedEpisodes: number[];
  presentEpisodes: number[];
  missingEpisodes: number[];
  isFullSeasonMissing: boolean;
  signature: string;
  alreadyProcessed: boolean;
  eligibleForAutoEnqueue: boolean;
  status: MediaServerAuditItemStatus;
  lastWorkflowRunId?: string | null;
  note?: string | null;
}

export interface QualityUpgradeFinding {
  itemKey: string;
  serverKind: MediaServerAuditKind;
  mediaType: "movie" | "tv";
  tmdbId: number;
  title: string;
  year: number | null;
  seasonNumber: number | null;
  episodeCodes: string[];
  currentMinResolution: string;
  currentMinRank: number;
  targetMinResolution: string;
  targetMinRank: number;
  totalSizeBytes: number | null;
  protected: boolean;
  protectionReasons: string[];
  /** 受保护文件（PT 来源或 ASS/SSA 特效字幕）强制为 false。 */
  allowAutoDeleteOld: boolean;
  signature: string;
  alreadyProcessed: boolean;
  eligibleForAutoEnqueue: boolean;
  status: MediaServerAuditItemStatus;
  lastWorkflowRunId?: string | null;
  note?: string | null;
}

export interface MediaServerAuditRunSnapshot {
  status: "idle" | "running" | "completed" | "failed";
  trigger: "manual" | "worker" | null;
  startedAt: string | null;
  finishedAt: string | null;
  errorMessage: string | null;
  serversScanned: MediaServerAuditKind[];
  seriesScanned: number;
  episodesScanned: number;
  moviesScanned: number;
  missingFindings: MissingSeasonFinding[];
  upgradeFindings: QualityUpgradeFinding[];
  enqueuedCount: number;
  skippedCount: number;
  summaryMessage: string | null;
}

export interface MediaServerAuditOverview {
  config: MediaServerAuditConfig;
  configuredServers: MediaServerAuditKind[];
  libraries: MediaServerLibraryOption[];
  snapshot: MediaServerAuditRunSnapshot;
  isRunning: boolean;
  nextEligibleAt: string | null;
}

export const MEDIA_SERVER_AUDIT_DEFAULT_CONFIG: MediaServerAuditConfig = {
  enabled: false,
  servers: [],
  libraryIds: [],
  airDateBufferDays: 2,
  includeSpecials: false,
  includeFullSeasonMissing: false,
  maxEnqueuePerRun: 10,
  scanIntervalHours: 24,
  autoEnqueueMissing: false,
  upgradeEnabled: false,
  upgradeTargetMinRank: 4,
  upgradeSameRankMinSizeRatio: 0,
  upgradeAutoEnqueue: false,
  upgradeDeleteOldOnSuccess: false,
};

export const RESOLUTION_RANK_LABELS: Readonly<Record<number, string>> = {
  1: "480p",
  2: "720p",
  3: "1080p",
  4: "2160p",
  5: "4320p",
};

export function resolutionLabelForRank(rank: number): string {
  return RESOLUTION_RANK_LABELS[Math.trunc(rank)] ?? "未知";
}

export function createDefaultMediaServerAuditConfig(): MediaServerAuditConfig {
  return {
    ...MEDIA_SERVER_AUDIT_DEFAULT_CONFIG,
    servers: [],
    libraryIds: [],
  };
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function normalizeServers(raw: unknown): MediaServerAuditKind[] {
  if (!Array.isArray(raw)) return [];
  const out: MediaServerAuditKind[] = [];
  for (const item of raw) {
    if ((item === "emby" || item === "jellyfin") && !out.includes(item)) {
      out.push(item);
    }
  }
  return out;
}

function normalizeSizeRatio(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  const rounded = Math.round(raw * 10) / 10;
  return Math.max(1.2, Math.min(5.0, rounded));
}

export function normalizeMediaServerAuditConfig(
  raw: Partial<MediaServerAuditConfig> | Record<string, unknown> | null | undefined,
  base: MediaServerAuditConfig = createDefaultMediaServerAuditConfig(),
): MediaServerAuditConfig {
  if (!raw || typeof raw !== "object") {
    return {
      ...base,
      servers: [...base.servers],
      libraryIds: [...base.libraryIds],
    };
  }
  const obj = raw as Record<string, unknown>;
  const has = (key: string) => Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
  return {
    enabled: has("enabled") ? Boolean(obj["enabled"]) : base.enabled,
    servers: has("servers") ? normalizeServers(obj["servers"]) : [...base.servers],
    libraryIds: has("libraryIds") ? normalizeStringList(obj["libraryIds"]) : [...base.libraryIds],
    airDateBufferDays: has("airDateBufferDays")
      ? clampInt(obj["airDateBufferDays"], base.airDateBufferDays, 0, 30)
      : base.airDateBufferDays,
    includeSpecials: has("includeSpecials") ? Boolean(obj["includeSpecials"]) : base.includeSpecials,
    includeFullSeasonMissing: has("includeFullSeasonMissing")
      ? Boolean(obj["includeFullSeasonMissing"])
      : base.includeFullSeasonMissing,
    maxEnqueuePerRun: has("maxEnqueuePerRun")
      ? clampInt(obj["maxEnqueuePerRun"], base.maxEnqueuePerRun, 1, 50)
      : base.maxEnqueuePerRun,
    scanIntervalHours: has("scanIntervalHours")
      ? clampInt(obj["scanIntervalHours"], base.scanIntervalHours, 6, 168)
      : base.scanIntervalHours,
    autoEnqueueMissing: has("autoEnqueueMissing")
      ? Boolean(obj["autoEnqueueMissing"])
      : base.autoEnqueueMissing,
    upgradeEnabled: has("upgradeEnabled") ? Boolean(obj["upgradeEnabled"]) : base.upgradeEnabled,
    upgradeTargetMinRank: has("upgradeTargetMinRank")
      ? clampInt(obj["upgradeTargetMinRank"], base.upgradeTargetMinRank, 3, 5)
      : base.upgradeTargetMinRank,
    upgradeSameRankMinSizeRatio: has("upgradeSameRankMinSizeRatio")
      ? normalizeSizeRatio(obj["upgradeSameRankMinSizeRatio"])
      : base.upgradeSameRankMinSizeRatio,
    upgradeAutoEnqueue: has("upgradeAutoEnqueue")
      ? Boolean(obj["upgradeAutoEnqueue"])
      : base.upgradeAutoEnqueue,
    upgradeDeleteOldOnSuccess: has("upgradeDeleteOldOnSuccess")
      ? Boolean(obj["upgradeDeleteOldOnSuccess"])
      : base.upgradeDeleteOldOnSuccess,
  };
}

export function createEmptyMediaServerAuditSnapshot(): MediaServerAuditRunSnapshot {
  return {
    status: "idle",
    trigger: null,
    startedAt: null,
    finishedAt: null,
    errorMessage: null,
    serversScanned: [],
    seriesScanned: 0,
    episodesScanned: 0,
    moviesScanned: 0,
    missingFindings: [],
    upgradeFindings: [],
    enqueuedCount: 0,
    skippedCount: 0,
    summaryMessage: null,
  };
}

export function sanitizeMediaServerAuditError(
  raw: string,
  secrets: readonly (string | null | undefined)[] = [],
  maxLength = 300,
): string {
  let out = raw;
  for (const secret of secrets) {
    const clean = typeof secret === "string" ? secret.trim() : "";
    if (clean.length < 2) continue;
    out = out.split(clean).join("[已脱敏]");
    const encoded = encodeURIComponent(clean);
    if (encoded !== clean && encoded.length >= 4) {
      out = out.split(encoded).join("[已脱敏]");
    }
  }
  out = out.replace(
    /((?:^|[?&;\s"'])(?:authorization)\s*[=:]\s*bearer\s+)([^&#\s"',;)}\]]+)/gi,
    "$1[已脱敏]",
  );
  out = out.replace(
    /((?:^|[?&;\s"'])(?:api_?key|x-emby-token|x-mediabrowser-token|token|authorization)\s*[=:]\s*)([^&#\s"',;)}\]]+)/gi,
    "$1[已脱敏]",
  );
  out = out.trim();
  if (out.length <= maxLength) {
    return out;
  }
  return `${out.slice(0, Math.max(1, maxLength - 6))}…(已截断)`;
}
