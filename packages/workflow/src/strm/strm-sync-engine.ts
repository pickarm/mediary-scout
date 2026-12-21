import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { MediaType } from "../domain.js";
import {
  DEFAULT_CLOUD_MISSING_ABORT_THRESHOLD_COUNT,
  DEFAULT_CLOUD_MISSING_ABORT_THRESHOLD_RATIO,
  DEFAULT_SUBTITLE_MAX_BYTES,
  type StrmEngineConflict,
  type StrmEngineConflictSide,
  type StrmEngineDirectoryIndex,
  type StrmEngineEntry,
  type StrmEngineMapping,
  type StrmEngineSettings,
  type StrmLoggerPort,
  type StrmOpenListItem,
  type StrmOpenListPort,
  type StrmScraperPort,
  type StrmStorePort,
} from "./engine-ports.js";
import {
  assertNonNestedDirectories,
  buildOpenListStrmUrl,
  hasIgnoredStrmPathSegment,
  hashStrmContent,
  isIgnoredStrmEntryName,
  isResidualMetadataFileName,
  isStrictlyInsideBoundary,
  isSubtitleFileName,
  isVideoFileName,
  joinOpenListPath,
  mapLocalRelPathToEmbyPath,
  normalizeOpenListPath,
  replaceVideoExtensionWithStrm,
  resolveSafeStrmPath,
  splitOpenListPath,
  STRM_SENTINEL_FILENAME,
  toRelativePosixPath,
} from "./url-builder.js";

/** 从文件名中提取常见清晰度与音画标签，供跨盘冲突对比页直观展示。 */
export function extractQualityTag(fileName: string): string | null {
  const tags: string[] = [];
  if (/(?:^|[\s._\-[])(?:2160p|4k|uhd)(?:$|[\s._\-\]])/i.test(fileName)) {
    tags.push("2160p");
  } else if (/(?:^|[\s._\-[])1080p(?:$|[\s._\-\]])/i.test(fileName)) {
    tags.push("1080p");
  } else if (/(?:^|[\s._\-[])720p(?:$|[\s._\-\]])/i.test(fileName)) {
    tags.push("720p");
  }
  if (/(?:^|[\s._\-[])remux(?:$|[\s._\-\]])/i.test(fileName)) {
    tags.push("REMUX");
  } else if (/(?:^|[\s._\-[])(?:bluray|blu-ray|bdrip)(?:$|[\s._\-\]])/i.test(fileName)) {
    tags.push("BluRay");
  } else if (/(?:^|[\s._\-[])web-?dl(?:$|[\s._\-\]])/i.test(fileName)) {
    tags.push("WEB-DL");
  }
  if (/(?:^|[\s._\-[])(?:dv|dovi|dolby\.?vision)(?:$|[\s._\-\]])/i.test(fileName)) {
    tags.push("DV");
  }
  if (/(?:^|[\s._\-[])hdr10\+(?:$|[\s._\-\]])/i.test(fileName)) {
    tags.push("HDR10+");
  } else if (/(?:^|[\s._\-[])hdr(?:10)?(?:$|[\s._\-\]])/i.test(fileName)) {
    tags.push("HDR");
  }
  return tags.length > 0 ? tags.join(" · ") : null;
}

function normalizeEpisodeCodePart(episodeCode: string): string {
  const trimmed = episodeCode.trim().toUpperCase();
  const sEp = /^S\d+E(\d+)$/.exec(trimmed);
  if (sEp?.[1]) {
    return sEp[1].padStart(2, "0");
  }
  const eOnly = /^E?(\d+)$/.exec(trimmed);
  if (eOnly?.[1]) {
    return eOnly[1].padStart(2, "0");
  }
  return trimmed.replace(/^E/, "");
}

/**
 * 构造跨盘冲突身份键：
 * - 电影：`movie:${tmdbId}`
 * - 剧集/番剧：`tv:${tmdbId}:S${season}:E${ep}`
 */
export function buildConflictIdentityKey(input: {
  mediaType?: MediaType | null;
  tmdbId?: number | null;
  seasonNumber?: number | null;
  episodeCode?: string | null;
}): string | null {
  const { mediaType, tmdbId, seasonNumber, episodeCode } = input;
  if (!mediaType || tmdbId === null || tmdbId === undefined || !Number.isInteger(tmdbId) || tmdbId <= 0) {
    return null;
  }
  if (mediaType === "movie") {
    return `movie:${tmdbId}`;
  }
  if (
    seasonNumber !== null &&
    seasonNumber !== undefined &&
    Number.isInteger(seasonNumber) &&
    seasonNumber >= 0 &&
    episodeCode &&
    episodeCode.trim()
  ) {
    const seasonStr = String(seasonNumber).padStart(2, "0");
    const epStr = normalizeEpisodeCodePart(episodeCode);
    return `tv:${tmdbId}:S${seasonStr}:E${epStr}`;
  }
  return null;
}

/** 原子写入二进制或文本文件（先写同目录 `.tmp` 再 `rename`）。 */
export async function writeFileAtomic(targetPath: string, data: string | Uint8Array): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const suffix = crypto.randomBytes(6).toString("hex");
  const tmpPath = `${targetPath}.${process.pid}.${suffix}.tmp`;
  try {
    if (typeof data === "string") {
      await fs.writeFile(tmpPath, data, "utf8");
    } else {
      await fs.writeFile(tmpPath, data);
    }
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    try {
      await fs.unlink(tmpPath);
    } catch {
      // 忽略临时文件清理失败
    }
    throw err;
  }
}

/**
 * 原子写入 `.strm` 文件；若现有文件内容 SHA-256 与待写内容完全一致，直接跳过并不修改 mtime。
 */
export async function writeStrmFileAtomic(
  localAbsPath: string,
  strmUrl: string,
): Promise<{ status: "written" | "unchanged"; sha256: string }> {
  const content = strmUrl.trim();
  const nextHash = hashStrmContent(content);

  try {
    const existing = await fs.readFile(localAbsPath, "utf8");
    if (hashStrmContent(existing) === nextHash) {
      return { status: "unchanged", sha256: nextHash };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }

  await writeFileAtomic(localAbsPath, content);
  return { status: "written", sha256: nextHash };
}

async function directoryContainsStrmFiles(dirPath: string): Promise<boolean> {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return false;
    throw err;
  }

  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".strm")) {
      return true;
    }
    if (entry.isDirectory() && !entry.name.startsWith(".")) {
      const childHas = await directoryContainsStrmFiles(path.join(dirPath, entry.name));
      if (childHas) return true;
    }
  }
  return false;
}

const SUBTITLE_SUFFIX_TAG_PATTERN =
  /^(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})?|chs|cht|sc|tc|zh-hans|zh-hant|default|forced|sdh|hi|cc|bilingual|commentary|eng|jpn|kor|chi|zho|双语|简体|繁体|简中|繁中|中字|中英|特效|\d{1,2})$/i;

function isSameStemCompanionFile(fileName: string, stemLower: string): boolean {
  const lower = fileName.toLowerCase();
  if (lower === `${stemLower}.nfo`) return true;
  if (
    lower === `${stemLower}-thumb.jpg` ||
    lower === `${stemLower}-thumb.jpeg` ||
    lower === `${stemLower}-thumb.png` ||
    lower === `${stemLower}-thumb.webp`
  ) {
    return true;
  }
  if (isSubtitleFileName(fileName)) {
    const dot = lower.lastIndexOf(".");
    const baseWithoutExt = dot > 0 ? lower.slice(0, dot) : lower;
    if (baseWithoutExt === stemLower) return true;
    if (baseWithoutExt.startsWith(`${stemLower}.`)) {
      const extraSuffix = baseWithoutExt.slice(stemLower.length + 1);
      const extraTags = extraSuffix.split(".").filter(Boolean);
      return extraTags.length > 0 && extraTags.every((tag) => SUBTITLE_SUFFIX_TAG_PATTERN.test(tag));
    }
  }
  return false;
}

async function removeActorsDirIfSafe(actorsDirPath: string): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(actorsDirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isFile() && isResidualMetadataFileName(entry.name)) {
      await fs.unlink(path.join(actorsDirPath, entry.name)).catch(() => {});
    }
  }
  await fs.rmdir(actorsDirPath).catch(() => {});
}

/**
 * 清理已失效或已删除的本地 `.strm` 文件及其残余附属文件：
 * 1. 删除指定 `.strm` 与同前缀的 `.nfo`、`-thumb.jpg`、字幕文件；
 * 2. 若所在片目/季目录已无任何剩余 `.strm` 视频文件，联动清理同目录残余 `.nfo`、图片、字幕与空目录；
 * 3. 严禁向上越界删掉映射根目录 `mappingRootAbs` 或 `strmRoot`，严禁触碰挂载暗哨文件。
 */
export async function cleanupDeletedStrmArtifacts(input: {
  strmRoot: string;
  mappingLocalSubpath: string;
  localStrmRelPath: string;
  removeStrmItself?: boolean;
}): Promise<{ removedFiles: string[]; removedDirs: string[] }> {
  const resolvedRoot = path.resolve(input.strmRoot);
  const mappingRootAbs = resolveSafeStrmPath(resolvedRoot, input.mappingLocalSubpath);
  const strmAbsPath = resolveSafeStrmPath(resolvedRoot, input.localStrmRelPath);

  const removedFiles: string[] = [];
  const removedDirs: string[] = [];

  if (input.removeStrmItself !== false) {
    try {
      await fs.unlink(strmAbsPath);
      removedFiles.push(strmAbsPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") throw err;
    }
  }

  const parentDir = path.dirname(strmAbsPath);
  const strmFileName = path.basename(strmAbsPath);
  const stem = strmFileName.toLowerCase().endsWith(".strm")
    ? strmFileName.slice(0, -5)
    : strmFileName;
  const stemLower = stem.toLowerCase();

  // 1. 删除同级同名附属文件（单集 NFO、单集缩略图、匹配字幕）
  try {
    const siblings = await fs.readdir(parentDir, { withFileTypes: true });
    for (const sib of siblings) {
      if (!sib.isFile()) continue;
      if (sib.name === STRM_SENTINEL_FILENAME) continue;
      if (isSameStemCompanionFile(sib.name, stemLower)) {
        const companionAbs = path.join(parentDir, sib.name);
        await fs.unlink(companionAbs).catch(() => {});
        removedFiles.push(companionAbs);
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") throw err;
  }

  // 2. 逐级向上检查目录是否已无任何剩余 `.strm`；绝不越过 mappingRootAbs 与 strmRoot
  let currentDir = parentDir;
  while (
    isStrictlyInsideBoundary(resolvedRoot, currentDir) &&
    isStrictlyInsideBoundary(mappingRootAbs, currentDir)
  ) {
    const stillHasStrm = await directoryContainsStrmFiles(currentDir);
    if (stillHasStrm) {
      break;
    }

    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        currentDir = path.dirname(currentDir);
        continue;
      }
      throw err;
    }

    for (const entry of entries) {
      if (entry.name === STRM_SENTINEL_FILENAME) continue;
      const entryAbs = path.join(currentDir, entry.name);
      if (entry.isFile() && isResidualMetadataFileName(entry.name)) {
        await fs.unlink(entryAbs).catch(() => {});
        removedFiles.push(entryAbs);
      } else if (entry.isDirectory() && entry.name === ".actors") {
        await removeActorsDirIfSafe(entryAbs);
      }
    }

    try {
      const remaining = await fs.readdir(currentDir);
      if (remaining.length === 0) {
        await fs.rmdir(currentDir);
        removedDirs.push(currentDir);
      } else {
        break;
      }
    } catch {
      break;
    }

    currentDir = path.dirname(currentDir);
  }

  return { removedFiles, removedDirs };
}

export interface SyncMediaItemInput {
  mapping: StrmEngineMapping;
  openlistPath: string;
  remotePath?: string;
  remoteFileId?: string | null;
  fileName: string;
  fileSizeBytes?: number | null;
  sign?: string | null;
  /** 相对于 `strmRoot` 的目标 `.strm` 路径；缺省时按映射 `localSubpath` + 相对远端目录推导。 */
  localStrmRelPath?: string;
  tmdbId?: number | null;
  mediaType?: MediaType | null;
  title?: string | null;
  year?: number | null;
  seasonNumber?: number | null;
  episodeCodes?: string[];
  /** 同级目录中的外挂字幕清单（可选，用于开启 `copySubtitles` 时自动拷贝）。 */
  siblingSubtitles?: readonly StrmOpenListItem[];
  /** 同级目录中视频数量（仅 1 个视频时放宽电影目录字幕匹配）。 */
  siblingVideoCount?: number;
}

export interface SyncSingleItemResult {
  outcome: "written" | "unchanged" | "conflict_suspended" | "skipped_resolution" | "skipped_ignored";
  entry?: StrmEngineEntry;
  conflict?: StrmEngineConflict;
  localStrmAbsPath?: string;
  embyPath?: string | null;
  copiedSubtitles: string[];
  scrapedFiles: string[];
}

export interface ReconcileMappingResult {
  mappingId: string;
  scannedVideos: number;
  writtenCount: number;
  unchangedCount: number;
  conflictsSuspended: number;
  copiedSubtitlesCount: number;
  deletedCount: number;
  indexedDirsReused: number;
  remoteDirsListed: number;
  fastSkippedVideos: number;
  cleanupSkippedReason?: "list_failed" | "circuit_breaker_tripped" | "aborted";
  circuitBreakerTripped: boolean;
  circuitBreakerDetail?: {
    missingCount: number;
    totalActive: number;
    missingRatio: number;
    thresholdCount: number;
    thresholdRatio: number;
  };
  listErrors: string[];
  affectedEmbyPaths: string[];
  affectedEntries: StrmEngineEntry[];
}

export interface StrmSyncEngineOptions {
  strmRoot: string;
  store: StrmStorePort;
  openlist: StrmOpenListPort;
  scraper?: StrmScraperPort;
  logger?: StrmLoggerPort;
  now?: () => Date;
  maxSubtitleBytes?: number;
  listPageSize?: number;
  /** OpenList 目录列表最大并发度（默认 3，上限 4；命中限流自动降为 1）。 */
  dirListConcurrency?: number;
  /** 相邻目录列表请求最小间隔毫秒数（默认 80ms；命中限流自动指数退避）。 */
  minDirListIntervalMs?: number;
  /** 父目录上报了 modified 时间戳且未变化时，目录索引最长复用时长（默认 24 小时）。 */
  dirIndexTtlMs?: number;
  /** 父目录未上报 modified 时间戳时，目录索引短窗复用时长（默认 10 分钟）。 */
  dirIndexNoModifiedTtlMs?: number;
  /** 可注入休眠函数（便于单元测试零延迟验证退避重试）。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 可选元数据识别钩子，扫描全量目录时为视频补全 TMDB 信息以启用跨盘冲突检测。 */
  resolveMediaMetadata?: (input: {
    mapping: StrmEngineMapping;
    openlistPath: string;
    fileName: string;
  }) => Promise<{
    tmdbId?: number | null;
    mediaType?: MediaType | null;
    title?: string | null;
    year?: number | null;
    seasonNumber?: number | null;
    episodeCodes?: string[];
    localStrmRelPath?: string;
  } | null>;
  /** 巡影内部清理本地 `.strm` 前后的回调，用于通知删片监控避免误判。 */
  onInternalCleanupStart?: (localStrmRelPath: string) => void;
  onInternalCleanupEnd?: (localStrmRelPath: string) => void;
}

function isSameSourceEntry(
  existing: StrmEngineEntry,
  incoming: { connectedStorageId: string; remoteFileId?: string | null; openlistPath: string },
): boolean {
  if (existing.connectedStorageId !== incoming.connectedStorageId) {
    return false;
  }
  const existingFid = (existing.remoteFileId ?? "").trim();
  const incomingFid = (incoming.remoteFileId ?? "").trim();
  if (existingFid && incomingFid) {
    return existingFid === incomingFid;
  }
  return normalizeOpenListPath(existing.openlistPath) === normalizeOpenListPath(incoming.openlistPath);
}

function conflictSideMatchesSource(
  side: StrmEngineConflictSide,
  source: { connectedStorageId: string; remoteFileId?: string | null; openlistPath: string },
): boolean {
  if (side.connectedStorageId !== source.connectedStorageId) return false;
  const sideFid = (side.remoteFileId ?? "").trim();
  const sourceFid = (source.remoteFileId ?? "").trim();
  if (sideFid && sourceFid) return sideFid === sourceFid;
  return normalizeOpenListPath(side.openlistPath) === normalizeOpenListPath(source.openlistPath);
}

function sanitizeFilenameTag(raw: string): string {
  const cleaned = raw.replace(/[<>:"/\\|?*\0]+/g, "_").trim();
  return cleaned || "alt";
}

function appendTagBeforeStrm(localStrmRelPath: string, tag: string): string {
  const safeTag = sanitizeFilenameTag(tag);
  if (localStrmRelPath.toLowerCase().endsWith(".strm")) {
    return `${localStrmRelPath.slice(0, -5)} [${safeTag}].strm`;
  }
  return `${localStrmRelPath} [${safeTag}].strm`;
}

function deriveLocalStrmRelPath(mapping: StrmEngineMapping, openlistPath: string): string {
  const normRoot = normalizeOpenListPath(mapping.openlistPath);
  const normFile = normalizeOpenListPath(openlistPath);
  let relFromMapping = normFile.slice(1);
  if (normRoot !== "/" && normFile.startsWith(`${normRoot}/`)) {
    relFromMapping = normFile.slice(normRoot.length + 1);
  }
  const parts = relFromMapping.split("/").filter(Boolean);
  const rawFileName = parts.pop();
  if (!rawFileName) {
    throw new Error(`无法从 OpenList 路径提取文件名：${openlistPath}`);
  }
  const strmName = replaceVideoExtensionWithStrm(rawFileName);
  const subParts = mapping.localSubpath
    .replace(/\\/g, "/")
    .split("/")
    .filter((seg) => seg && seg !== ".");
  return [...subParts, ...parts, strmName].join("/");
}

function filterMatchingSubtitles(
  videoFileName: string,
  siblingSubtitles: readonly StrmOpenListItem[],
  siblingVideoCount: number,
): StrmOpenListItem[] {
  const dot = videoFileName.lastIndexOf(".");
  const stemLower = (dot > 0 ? videoFileName.slice(0, dot) : videoFileName).toLowerCase();

  return siblingSubtitles.filter((sub) => {
    if (sub.isDir || isIgnoredStrmEntryName(sub.name) || !isSubtitleFileName(sub.name)) {
      return false;
    }
    const subDot = sub.name.lastIndexOf(".");
    const subBaseLower = (subDot > 0 ? sub.name.slice(0, subDot) : sub.name).toLowerCase();
    if (subBaseLower === stemLower || subBaseLower.startsWith(`${stemLower}.`)) {
      return true;
    }
    // 电影目录仅有一部正片时，允许同目录外挂字幕一并拷贝
    return siblingVideoCount === 1;
  });
}

/** 校验本地时间是否到达每日定时增量校对窗口且今日尚未执行。 */
export function formatLocalDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function shouldRunDailyReconcile(
  settings: Pick<StrmEngineSettings, "enabled" | "dailyReconcileEnabled" | "dailyReconcileHour">,
  now: Date,
  lastRunDateKey: string | null | undefined,
): boolean {
  if (!settings.enabled || !settings.dailyReconcileEnabled) {
    return false;
  }
  const todayKey = formatLocalDateKey(now);
  if (lastRunDateKey === todayKey) {
    return false;
  }
  const rawHour = settings.dailyReconcileHour ?? 3;
  const targetHour = Number.isFinite(rawHour) ? Math.min(23, Math.max(0, Math.floor(rawHour))) : 3;
  return now.getHours() >= targetHour;
}

const DEFAULT_DIR_LIST_CONCURRENCY = 3;
const DEFAULT_MIN_DIR_LIST_INTERVAL_MS = 80;
const DEFAULT_DIR_INDEX_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DIR_INDEX_NO_MODIFIED_TTL_MS = 10 * 60 * 1000;
const RATE_LIMIT_BACKOFF_MS = [1500, 3500] as const;
const RATE_LIMIT_ERROR_RE = /(?:429|too\s+many\s+requests|rate[\s_-]*limit|slow\s+down|qps|频繁|限流|风控)/i;

function isRateLimitError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "object") {
    const statusCode = (error as { statusCode?: unknown; apiCode?: unknown }).statusCode;
    const apiCode = (error as { apiCode?: unknown }).apiCode;
    if (statusCode === 429 || apiCode === 429) return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return RATE_LIMIT_ERROR_RE.test(msg);
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new Error("任务已中止"));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("任务已中止"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class AdaptiveRateLimiter {
  private readonly minIntervalMs: number;
  private readonly maxIntervalMs = 3_000;
  private currentIntervalMs: number;
  private nextSlotMs = 0;
  private consecutiveSuccesses = 0;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    minIntervalMs: number,
    sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>,
  ) {
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.currentIntervalMs = this.minIntervalMs;
    this.sleepFn = sleepFn;
  }

  async throttle(signal?: AbortSignal): Promise<void> {
    if (this.currentIntervalMs <= 0) return;
    const nowMs = Date.now();
    const scheduled = Math.max(nowMs, this.nextSlotMs);
    this.nextSlotMs = scheduled + this.currentIntervalMs;
    const waitMs = scheduled - nowMs;
    if (waitMs > 0) {
      await this.sleepFn(waitMs, signal);
    }
  }

  onSuccess(): void {
    this.consecutiveSuccesses += 1;
    if (this.consecutiveSuccesses >= 15 && this.currentIntervalMs > this.minIntervalMs) {
      this.currentIntervalMs = Math.max(this.minIntervalMs, Math.floor(this.currentIntervalMs / 2));
      this.consecutiveSuccesses = 0;
    }
  }

  onRateLimit(): void {
    this.consecutiveSuccesses = 0;
    this.currentIntervalMs = Math.min(
      this.maxIntervalMs,
      Math.max(this.currentIntervalMs * 2, 500),
    );
  }

  shouldDegradeConcurrency(): boolean {
    return this.currentIntervalMs >= 500;
  }
}

export class StrmSyncEngine {
  private readonly strmRoot: string;
  private readonly store: StrmStorePort;
  private readonly openlist: StrmOpenListPort;
  private readonly scraper: StrmScraperPort | undefined;
  private readonly logger: StrmLoggerPort | undefined;
  private readonly now: () => Date;
  private readonly maxSubtitleBytes: number;
  private readonly listPageSize: number;
  private readonly dirListConcurrency: number;
  private readonly minDirListIntervalMs: number;
  private readonly dirIndexTtlMs: number;
  private readonly dirIndexNoModifiedTtlMs: number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly resolveMediaMetadata: StrmSyncEngineOptions["resolveMediaMetadata"];
  private readonly onInternalCleanupStart: StrmSyncEngineOptions["onInternalCleanupStart"];
  private readonly onInternalCleanupEnd: StrmSyncEngineOptions["onInternalCleanupEnd"];

  constructor(options: StrmSyncEngineOptions) {
    this.strmRoot = path.resolve(options.strmRoot);
    this.store = options.store;
    this.openlist = options.openlist;
    this.scraper = options.scraper;
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
    this.maxSubtitleBytes = options.maxSubtitleBytes ?? DEFAULT_SUBTITLE_MAX_BYTES;
    this.listPageSize = options.listPageSize ?? 200;
    const rawConc = options.dirListConcurrency ?? DEFAULT_DIR_LIST_CONCURRENCY;
    this.dirListConcurrency = Math.max(1, Math.min(4, Math.trunc(rawConc)));
    this.minDirListIntervalMs = Math.max(
      0,
      options.minDirListIntervalMs ?? DEFAULT_MIN_DIR_LIST_INTERVAL_MS,
    );
    this.dirIndexTtlMs = Math.max(0, options.dirIndexTtlMs ?? DEFAULT_DIR_INDEX_TTL_MS);
    this.dirIndexNoModifiedTtlMs = Math.max(
      0,
      options.dirIndexNoModifiedTtlMs ?? DEFAULT_DIR_INDEX_NO_MODIFIED_TTL_MS,
    );
    this.sleepFn = options.sleep ?? defaultAbortableSleep;
    this.resolveMediaMetadata = options.resolveMediaMetadata;
    this.onInternalCleanupStart = options.onInternalCleanupStart;
    this.onInternalCleanupEnd = options.onInternalCleanupEnd;
  }

  private emitLog(
    stage: "strm" | "scrape" | "sync" | "delete" | "system",
    level: "info" | "success" | "warn" | "error",
    message: string,
    extra?: { fileName?: string; progress?: { done: number; total: number } },
  ): void {
    this.logger?.log({
      stage,
      level,
      message,
      ...(extra?.fileName !== undefined ? { fileName: extra.fileName } : {}),
      ...(extra?.progress !== undefined ? { progress: extra.progress } : {}),
    });
  }

  private async copySubtitlesForVideo(input: {
    mapping: StrmEngineMapping;
    videoOpenlistPath: string;
    videoFileName: string;
    localVideoDirAbs: string;
    siblingSubtitles: readonly StrmOpenListItem[];
    siblingVideoCount: number;
  }): Promise<string[]> {
    if (!input.mapping.copySubtitles || input.siblingSubtitles.length === 0) {
      return [];
    }

    const matched = filterMatchingSubtitles(
      input.videoFileName,
      input.siblingSubtitles,
      input.siblingVideoCount,
    );
    if (matched.length === 0) return [];

    const { dirPath: remoteDir } = splitOpenListPath(input.videoOpenlistPath);
    const localVideoDirRel = toRelativePosixPath(this.strmRoot, input.localVideoDirAbs);
    const copied: string[] = [];

    for (const sub of matched) {
      if (sub.size > this.maxSubtitleBytes) {
        this.emitLog(
          "strm",
          "warn",
          `跳过超大外挂字幕（${sub.size} 字节，超出上限 ${this.maxSubtitleBytes} 字节）：${sub.name}`,
          { fileName: sub.name },
        );
        continue;
      }

      if (sub.name.includes("/") || sub.name.includes("\\") || sub.name.includes("\0")) {
        this.emitLog("strm", "warn", `跳过非法外挂字幕文件名：${sub.name}`, {
          fileName: sub.name,
        });
        continue;
      }

      let targetSubAbs: string;
      try {
        targetSubAbs = resolveSafeStrmPath(this.strmRoot, localVideoDirRel, sub.name);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.emitLog("strm", "warn", `外挂字幕路径安全校验失败（不阻断视频 STRM）：${sub.name} — ${msg}`, {
          fileName: sub.name,
        });
        continue;
      }

      // 已存在且体积一致直接跳过
      if (sub.size > 0) {
        try {
          const stat = await fs.stat(targetSubAbs);
          if (stat.isFile() && stat.size === sub.size) {
            continue;
          }
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code !== "ENOENT") {
            this.emitLog("strm", "warn", `检查本地字幕状态失败，跳过：${sub.name}`, {
              fileName: sub.name,
            });
            continue;
          }
        }
      }

      try {
        const remoteSubPath = joinOpenListPath(remoteDir, sub.name);
        const bytes = await this.openlist.downloadFile(remoteSubPath, {
          maxBytes: this.maxSubtitleBytes,
        });
        if (bytes.byteLength > this.maxSubtitleBytes) {
          this.emitLog(
            "strm",
            "warn",
            `下载外挂字幕超出体积上限（${bytes.byteLength} 字节），已丢弃：${sub.name}`,
            { fileName: sub.name },
          );
          continue;
        }
        await writeFileAtomic(targetSubAbs, bytes);
        copied.push(targetSubAbs);
        this.emitLog("strm", "info", `已拷贝云端外挂字幕：${sub.name}`, { fileName: sub.name });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.emitLog("strm", "warn", `外挂字幕下载失败（不阻断视频 STRM）：${sub.name} — ${msg}`, {
          fileName: sub.name,
        });
      }
    }

    return copied;
  }

  /**
   * 同步单条云端视频记录：检查跨盘/同作品冲突、原子写 `.strm`、按需拷贝字幕与触发刮削。
   */
  async syncMediaItem(
    settings: StrmEngineSettings,
    item: SyncMediaItemInput,
    mappingLabelsById?: ReadonlyMap<string, string>,
  ): Promise<SyncSingleItemResult> {
    const normalizedOpenListPath = normalizeOpenListPath(item.openlistPath);
    if (isIgnoredStrmEntryName(item.fileName) || hasIgnoredStrmPathSegment(normalizedOpenListPath)) {
      return { outcome: "skipped_ignored", copiedSubtitles: [], scrapedFiles: [] };
    }

    let targetLocalRelPath = (
      item.localStrmRelPath ?? deriveLocalStrmRelPath(item.mapping, normalizedOpenListPath)
    )
      .replace(/\\/g, "/")
      .replace(/^\/+/, "");

    // 校验本地目标路径绝对落在 strmRoot 内
    let targetLocalAbsPath = resolveSafeStrmPath(this.strmRoot, targetLocalRelPath);
    targetLocalRelPath = toRelativePosixPath(this.strmRoot, targetLocalAbsPath);

    const incomingSource = {
      connectedStorageId: item.mapping.connectedStorageId,
      ...(item.remoteFileId !== undefined ? { remoteFileId: item.remoteFileId } : {}),
      openlistPath: normalizedOpenListPath,
    };

    // 1. 收集所有需要检查的冲突候选（身份键维度 + 目标本地路径维度）
    const conflictChecks: Array<{
      identityKey: string;
      episodeCode: string | null;
      existingEntry: StrmEngineEntry;
    }> = [];

    if (item.mediaType && item.tmdbId) {
      if (item.mediaType === "movie") {
        const key = buildConflictIdentityKey({ mediaType: "movie", tmdbId: item.tmdbId });
        if (key) {
          const matches = await this.store.findEntriesByIdentity(settings.accountId, {
            mediaType: "movie",
            tmdbId: item.tmdbId,
          });
          for (const existing of matches) {
            if (existing.status === "active" && !isSameSourceEntry(existing, incomingSource)) {
              conflictChecks.push({ identityKey: key, episodeCode: null, existingEntry: existing });
            }
          }
        }
      } else if (
        item.seasonNumber !== null &&
        item.seasonNumber !== undefined &&
        item.episodeCodes &&
        item.episodeCodes.length > 0
      ) {
        const seenConflictEntryIds = new Set<string>();
        for (const epCode of item.episodeCodes) {
          const key = buildConflictIdentityKey({
            mediaType: item.mediaType,
            tmdbId: item.tmdbId,
            seasonNumber: item.seasonNumber,
            episodeCode: epCode,
          });
          if (!key) continue;
          const canonicalEp = `E${normalizeEpisodeCodePart(epCode)}`;
          const queryCodes = canonicalEp === epCode.trim() ? [canonicalEp] : [canonicalEp, epCode.trim()];
          const matchedEntries: StrmEngineEntry[] = [];
          for (const qCode of queryCodes) {
            const batch = await this.store.findEntriesByIdentity(settings.accountId, {
              mediaType: item.mediaType,
              tmdbId: item.tmdbId,
              seasonNumber: item.seasonNumber,
              episodeCode: qCode,
            });
            matchedEntries.push(...batch);
          }
          // 兼容账本中以不同格式（如 S05E03 vs E03）存放同季集号的情况
          const seasonEntries = await this.store.findEntriesByIdentity(settings.accountId, {
            mediaType: item.mediaType,
            tmdbId: item.tmdbId,
            seasonNumber: item.seasonNumber,
          });
          for (const se of seasonEntries) {
            if (
              (se.episodeCodes ?? []).some(
                (existingEp) => `E${normalizeEpisodeCodePart(existingEp)}` === canonicalEp,
              )
            ) {
              matchedEntries.push(se);
            }
          }
          for (const existing of matchedEntries) {
            const dedupKey = `${key}|${existing.id}`;
            if (seenConflictEntryIds.has(dedupKey)) continue;
            seenConflictEntryIds.add(dedupKey);
            if (existing.status === "active" && !isSameSourceEntry(existing, incomingSource)) {
              conflictChecks.push({
                identityKey: key,
                episodeCode: canonicalEp,
                existingEntry: existing,
              });
            }
          }
        }
      }
    }

    const existingAtLocalPath = await this.store.findEntryByLocalPath(
      settings.accountId,
      targetLocalRelPath,
    );
    if (
      existingAtLocalPath &&
      existingAtLocalPath.status === "active" &&
      !isSameSourceEntry(existingAtLocalPath, incomingSource)
    ) {
      const alreadyFound = conflictChecks.some((c) => c.existingEntry.id === existingAtLocalPath.id);
      if (!alreadyFound) {
        const fallbackKey =
          buildConflictIdentityKey({
            ...(item.mediaType !== undefined ? { mediaType: item.mediaType } : {}),
            ...(item.tmdbId !== undefined ? { tmdbId: item.tmdbId } : {}),
            ...(item.seasonNumber !== undefined ? { seasonNumber: item.seasonNumber } : {}),
            ...(item.episodeCodes?.[0] !== undefined ? { episodeCode: item.episodeCodes[0] } : {}),
          }) ?? `path:${targetLocalRelPath.toLowerCase()}`;
        conflictChecks.push({
          identityKey: fallbackKey,
          episodeCode: item.episodeCodes?.[0] ?? null,
          existingEntry: existingAtLocalPath,
        });
      }
    }

    const displacedEntriesForKeptIncoming: StrmEngineEntry[] = [];

    // 2. 逐条检查冲突裁决状态：未裁决则严格挂起，绝不覆盖也不静默跳过
    for (const check of conflictChecks) {
      const priorConflicts = this.store.listConflictsByIdentity
        ? await this.store.listConflictsByIdentity(settings.accountId, check.identityKey)
        : [];
      const matchingPrior = priorConflicts.find(
        (c) =>
          (conflictSideMatchesSource(c.existingSide, check.existingEntry) &&
            conflictSideMatchesSource(c.incomingSide, incomingSource)) ||
          (conflictSideMatchesSource(c.incomingSide, check.existingEntry) &&
            conflictSideMatchesSource(c.existingSide, incomingSource)),
      );

      if (matchingPrior?.status === "kept_both") {
        // 用户明确裁决保留多版本共存：若本地路径碰撞则追加网盘（及必要时短哈希）避让，绝不覆盖原文件
        if (
          check.existingEntry.localStrmPath.toLowerCase() === targetLocalRelPath.toLowerCase()
        ) {
          const candidateTag =
            check.existingEntry.connectedStorageId === item.mapping.connectedStorageId
              ? `${item.mapping.storageLabel}-${hashStrmContent(normalizedOpenListPath).slice(0, 6)}`
              : item.mapping.storageLabel;
          let disambiguated = appendTagBeforeStrm(targetLocalRelPath, candidateTag);
          const occupied = await this.store.findEntryByLocalPath(settings.accountId, disambiguated);
          if (occupied && occupied.status === "active" && !isSameSourceEntry(occupied, incomingSource)) {
            const uniqueTag = `${item.mapping.storageLabel}-${hashStrmContent(
              `${item.mapping.connectedStorageId}:${item.remoteFileId ?? normalizedOpenListPath}`,
            ).slice(0, 8)}`;
            disambiguated = appendTagBeforeStrm(targetLocalRelPath, uniqueTag);
          }
          targetLocalRelPath = disambiguated;
          targetLocalAbsPath = resolveSafeStrmPath(this.strmRoot, targetLocalRelPath);
          targetLocalRelPath = toRelativePosixPath(this.strmRoot, targetLocalAbsPath);
        }
        continue;
      }

      if (matchingPrior?.status === "kept_existing" || matchingPrior?.status === "ignored") {
        this.emitLog(
          "strm",
          "info",
          `已按历史冲突裁决（${matchingPrior.status}）跳过入库：${item.fileName}`,
          { fileName: item.fileName },
        );
        return { outcome: "skipped_resolution", copiedSubtitles: [], scrapedFiles: [] };
      }

      if (matchingPrior?.status === "kept_incoming") {
        // 用户明确裁决采用新版本：记录待替换旧条目，待新 .strm 原子落盘后停用并清理旧文件
        displacedEntriesForKeptIncoming.push(check.existingEntry);
        continue;
      }

      // 挂起冲突！完整记录双方网盘名、文件名、体积、画质与路径
      const existingFileName = splitOpenListPath(check.existingEntry.openlistPath).fileName;
      const existingStorageLabel =
        mappingLabelsById?.get(check.existingEntry.mappingId) ??
        check.existingEntry.connectedStorageId;

      const existingSide: StrmEngineConflictSide = {
        connectedStorageId: check.existingEntry.connectedStorageId,
        storageLabel: existingStorageLabel,
        mappingId: check.existingEntry.mappingId,
        ...(check.existingEntry.remoteFileId !== undefined
          ? { remoteFileId: check.existingEntry.remoteFileId }
          : {}),
        remotePath: check.existingEntry.remotePath,
        openlistPath: check.existingEntry.openlistPath,
        fileName: existingFileName,
        ...(check.existingEntry.fileSizeBytes !== undefined
          ? { fileSizeBytes: check.existingEntry.fileSizeBytes }
          : {}),
        qualityTag: extractQualityTag(existingFileName),
      };

      const incomingSide: StrmEngineConflictSide = {
        connectedStorageId: item.mapping.connectedStorageId,
        storageLabel: item.mapping.storageLabel,
        mappingId: item.mapping.id,
        ...(item.remoteFileId !== undefined ? { remoteFileId: item.remoteFileId } : {}),
        remotePath: item.remotePath ?? normalizedOpenListPath,
        openlistPath: normalizedOpenListPath,
        fileName: item.fileName,
        ...(item.fileSizeBytes !== undefined ? { fileSizeBytes: item.fileSizeBytes } : {}),
        qualityTag: extractQualityTag(item.fileName),
      };

      const conflict = await this.store.upsertConflict({
        accountId: settings.accountId,
        identityKey: check.identityKey,
        ...(item.mediaType !== undefined ? { mediaType: item.mediaType } : {}),
        ...(item.tmdbId !== undefined ? { tmdbId: item.tmdbId } : {}),
        ...(item.title !== undefined ? { title: item.title } : {}),
        ...(item.year !== undefined ? { year: item.year } : {}),
        ...(item.seasonNumber !== undefined ? { seasonNumber: item.seasonNumber } : {}),
        episodeCode: check.episodeCode,
        existingSide,
        incomingSide,
      });

      this.emitLog(
        "strm",
        "warn",
        `检测到跨盘/重复片源冲突已挂起（${check.identityKey}）：现有「${existingSide.storageLabel}/${existingSide.fileName}」vs 新来「${incomingSide.storageLabel}/${incomingSide.fileName}」，未覆盖本地文件`,
        { fileName: item.fileName },
      );

      return {
        outcome: "conflict_suspended",
        conflict,
        copiedSubtitles: [],
        scrapedFiles: [],
      };
    }

    // 3. 构造 OpenList 播放链接并原子写盘（内容 SHA-256 一致则不改 mtime）
    const strmUrl = buildOpenListStrmUrl({
      baseUrl: settings.openlistBaseUrl,
      ...(settings.playUrlPrefix !== undefined ? { playUrlPrefix: settings.playUrlPrefix } : {}),
      openlistPath: normalizedOpenListPath,
      encodingMode: settings.urlEncodingMode,
      ...(item.sign !== undefined ? { sign: item.sign } : {}),
    });

    const writeResult = await writeStrmFileAtomic(targetLocalAbsPath, strmUrl);

    const nowIso = this.now().toISOString();
    const entry = await this.store.upsertEntry({
      accountId: settings.accountId,
      mappingId: item.mapping.id,
      connectedStorageId: item.mapping.connectedStorageId,
      ...(item.remoteFileId !== undefined ? { remoteFileId: item.remoteFileId } : {}),
      remotePath: item.remotePath ?? normalizedOpenListPath,
      openlistPath: normalizedOpenListPath,
      localStrmPath: targetLocalRelPath,
      ...(item.fileSizeBytes !== undefined ? { fileSizeBytes: item.fileSizeBytes } : {}),
      ...(item.tmdbId !== undefined ? { tmdbId: item.tmdbId } : {}),
      ...(item.mediaType !== undefined ? { mediaType: item.mediaType } : {}),
      ...(item.title !== undefined ? { title: item.title } : {}),
      ...(item.year !== undefined ? { year: item.year } : {}),
      ...(item.seasonNumber !== undefined ? { seasonNumber: item.seasonNumber } : {}),
      ...(item.episodeCodes !== undefined ? { episodeCodes: item.episodeCodes } : {}),
      strmHash: writeResult.sha256,
      status: "active",
      lastSeenAt: nowIso,
    });

    if (writeResult.status === "written") {
      this.emitLog("strm", "success", `已生成 STRM：${targetLocalRelPath}`, {
        fileName: item.fileName,
      });
    }

    // 若用户裁决为 kept_incoming 且新旧文件名不同，安全停用并清理被替代的旧 STRM
    for (const displaced of displacedEntriesForKeptIncoming) {
      if (displaced.id === entry.id) continue;
      if (displaced.localStrmPath.toLowerCase() !== targetLocalRelPath.toLowerCase()) {
        this.onInternalCleanupStart?.(displaced.localStrmPath);
        try {
          await cleanupDeletedStrmArtifacts({
            strmRoot: this.strmRoot,
            mappingLocalSubpath: item.mapping.localSubpath,
            localStrmRelPath: displaced.localStrmPath,
            removeStrmItself: true,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.emitLog("strm", "warn", `清理被替换旧 STRM 失败：${displaced.localStrmPath} — ${msg}`);
        } finally {
          this.onInternalCleanupEnd?.(displaced.localStrmPath);
        }
      }
      await this.store.markEntriesStatus(settings.accountId, [displaced.id], "deleted_local");
    }

    // 4. 自动拷贝同目录云端外挂字幕
    const copiedSubtitles = await this.copySubtitlesForVideo({
      mapping: item.mapping,
      videoOpenlistPath: normalizedOpenListPath,
      videoFileName: item.fileName,
      localVideoDirAbs: path.dirname(targetLocalAbsPath),
      siblingSubtitles: item.siblingSubtitles ?? [],
      siblingVideoCount: item.siblingVideoCount ?? 0,
    });

    // 5. 可选触发刮削端口
    let scrapedFiles: string[] = [];
    if (this.scraper && writeResult.status === "written") {
      try {
        const scrapeRes = await this.scraper.scrapeEntry({
          entry,
          mapping: item.mapping,
          localStrmAbsPath: targetLocalAbsPath,
        });
        if (scrapeRes.ok && scrapeRes.writtenFiles) {
          scrapedFiles = scrapeRes.writtenFiles;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.emitLog("scrape", "warn", `刮削执行异常（不影响 STRM 落盘）：${item.fileName} — ${msg}`, {
          fileName: item.fileName,
        });
      }
    }

    const embyPath = mapLocalRelPathToEmbyPath(targetLocalRelPath, item.mapping);
    return {
      outcome: writeResult.status,
      entry,
      localStrmAbsPath: targetLocalAbsPath,
      embyPath,
      copiedSubtitles,
      scrapedFiles,
    };
  }

  private async listAllItemsInDirectory(
    remoteDir: string,
    refresh: boolean,
    rateLimiter?: AdaptiveRateLimiter,
    signal?: AbortSignal,
  ): Promise<StrmOpenListItem[]> {
    const collected: StrmOpenListItem[] = [];
    let rawSeenCount = 0;
    const maxPages = 1000;
    for (let page = 1; page <= maxPages; page += 1) {
      let res: Awaited<ReturnType<StrmOpenListPort["listDirectory"]>> | null = null;
      for (let attempt = 0; attempt <= RATE_LIMIT_BACKOFF_MS.length; attempt += 1) {
        if (signal?.aborted) {
          throw new Error("任务已中止");
        }
        if (rateLimiter) {
          await rateLimiter.throttle(signal);
        }
        try {
          res = await this.openlist.listDirectory(remoteDir, {
            page,
            perPage: this.listPageSize,
            refresh,
          });
          rateLimiter?.onSuccess();
          break;
        } catch (err) {
          const canRetry =
            attempt < RATE_LIMIT_BACKOFF_MS.length && isRateLimitError(err) && !signal?.aborted;
          if (!canRetry) throw err;
          rateLimiter?.onRateLimit();
          const backoffMs = RATE_LIMIT_BACKOFF_MS[attempt]!;
          this.emitLog(
            "sync",
            "warn",
            `检测到网盘限流，自动降速退避 ${(backoffMs / 1000).toFixed(1)} 秒后重试：${remoteDir}`,
          );
          await this.sleepFn(backoffMs, signal);
        }
      }
      if (!res) {
        throw new Error(`目录「${remoteDir}」第 ${page} 页未返回有效结果`);
      }
      const pageItems = res.items ?? [];
      rawSeenCount += pageItems.length;
      for (const it of pageItems) {
        if (!isIgnoredStrmEntryName(it.name)) {
          collected.push(it);
        }
      }
      if (pageItems.length === 0) return collected;
      if (res.total !== undefined && rawSeenCount >= res.total) return collected;
      if (pageItems.length < this.listPageSize) return collected;
    }
    throw new Error(`目录「${remoteDir}」分页超出最大上限 ${maxPages} 页，已中止遍历以防截断误删`);
  }

  private async areMatchingSubtitlesPresent(input: {
    mapping: StrmEngineMapping;
    videoFileName: string;
    localVideoDirAbs: string;
    siblingSubtitles: readonly StrmOpenListItem[];
    siblingVideoCount: number;
  }): Promise<boolean> {
    if (!input.mapping.copySubtitles || input.siblingSubtitles.length === 0) {
      return true;
    }
    const matched = filterMatchingSubtitles(
      input.videoFileName,
      input.siblingSubtitles,
      input.siblingVideoCount,
    );
    if (matched.length === 0) return true;
    const localVideoDirRel = toRelativePosixPath(this.strmRoot, input.localVideoDirAbs);
    for (const sub of matched) {
      if (sub.size > this.maxSubtitleBytes) continue;
      if (sub.name.includes("/") || sub.name.includes("\\") || sub.name.includes("\0")) continue;
      let targetSubAbs: string;
      try {
        targetSubAbs = resolveSafeStrmPath(this.strmRoot, localVideoDirRel, sub.name);
      } catch {
        continue;
      }
      try {
        const stat = await fs.stat(targetSubAbs);
        if (!stat.isFile()) return false;
        if (sub.size > 0 && stat.size !== sub.size) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /**
   * 针对单个映射执行全量/增量扫描与云端校对：
   * - 优先复用持久化目录索引（`strm_directory_index`），未变动子目录零网络请求跳过；
   * - 遇到限流自动降速并退避重试；未变视频走 Fast-Path 跳过单条查库与写盘；
   * - 遍历过程任一目录请求失败，立即跳过该映射的失效清理阶段；
   * - 消失数量 >= `cloudMissingAbortThresholdCount` 且比例 >= `cloudMissingAbortThresholdRatio` 时立即熔断中止清理；
   * - 安全清理失效 `.strm` 并级联清理无剩余视频的残余目录，绝不越界删除映射根目录。
   */
  async reconcileMapping(
    settings: StrmEngineSettings,
    mapping: StrmEngineMapping,
    options?: {
      refresh?: boolean;
      signal?: AbortSignal;
      mappingLabelsById?: ReadonlyMap<string, string>;
    },
  ): Promise<ReconcileMappingResult> {
    // 双向校验本地目标目录与非根源目录不能互相嵌套（排除云盘根 `/` 避免 Linux 下误判）
    const mappingLocalRootAbs = resolveSafeStrmPath(this.strmRoot, mapping.localSubpath);
    const trimmedRemoteRoot = (mapping.remoteRootPath ?? "").trim();
    if (trimmedRemoteRoot && trimmedRemoteRoot !== "/" && path.isAbsolute(trimmedRemoteRoot)) {
      assertNonNestedDirectories(trimmedRemoteRoot, mappingLocalRootAbs);
    }

    const result: ReconcileMappingResult = {
      mappingId: mapping.id,
      scannedVideos: 0,
      writtenCount: 0,
      unchangedCount: 0,
      conflictsSuspended: 0,
      copiedSubtitlesCount: 0,
      deletedCount: 0,
      indexedDirsReused: 0,
      remoteDirsListed: 0,
      fastSkippedVideos: 0,
      circuitBreakerTripped: false,
      listErrors: [],
      affectedEmbyPaths: [],
      affectedEntries: [],
    };

    const refresh = options?.refresh ?? false;
    const signal = options?.signal;
    const seenOpenListPaths = new Set<string>();
    const visitedDirs = new Set<string>();
    const embyPathSet = new Set<string>();

    // 1. 开头一次性预加载该映射活跃条目与目录索引，避免后续逐条 N+1 查库与重复分页
    const [activeEntries, existingDirIndexes] = await Promise.all([
      this.store.listEntriesByMapping(settings.accountId, mapping.id, { status: "active" }),
      this.store.listDirectoryIndex
        ? this.store.listDirectoryIndex(settings.accountId, mapping.id).catch(() => [])
        : Promise.resolve([]),
    ]);
    const activeByOpenlistPath = new Map<string, StrmEngineEntry>();
    for (const entry of activeEntries) {
      activeByOpenlistPath.set(normalizeOpenListPath(entry.openlistPath), entry);
    }
    const dirIndexMap = new Map<string, StrmEngineDirectoryIndex>();
    for (const rec of existingDirIndexes) {
      dirIndexMap.set(normalizeOpenListPath(rec.dirPath), rec);
    }

    const startDir = normalizeOpenListPath(mapping.openlistPath);
    const queue: Array<{ dir: string; depth: number; parentModified: string }> = [
      { dir: startDir, depth: 0, parentModified: "" },
    ];
    const maxDepth = 32;
    const rateLimiter = new AdaptiveRateLimiter(this.minDirListIntervalMs, this.sleepFn);
    const dirtyDirIndexes: StrmEngineDirectoryIndex[] = [];

    interface DiscoveredVideo {
      openlistPath: string;
      item: StrmOpenListItem;
      siblingSubtitles: StrmOpenListItem[];
      siblingVideoCount: number;
    }

    const discoveredVideos: DiscoveredVideo[] = [];
    let listFailed = false;
    let lastProgressEmitAt = Date.now();
    let dirsProcessedSinceEmit = 0;

    const processDirResult = (
      current: { dir: string; depth: number; parentModified: string },
      items: StrmOpenListItem[],
    ) => {
      const videos: StrmOpenListItem[] = [];
      const subtitles: StrmOpenListItem[] = [];

      for (const entry of items) {
        if (isIgnoredStrmEntryName(entry.name)) continue;
        if (entry.isDir) {
          queue.push({
            dir: joinOpenListPath(current.dir, entry.name),
            depth: current.depth + 1,
            parentModified: (entry.modified ?? "").trim(),
          });
        } else if (isVideoFileName(entry.name)) {
          videos.push(entry);
        } else if (isSubtitleFileName(entry.name)) {
          subtitles.push(entry);
        }
      }

      for (const vid of videos) {
        const videoPath = joinOpenListPath(current.dir, vid.name);
        seenOpenListPaths.add(videoPath);
        discoveredVideos.push({
          openlistPath: videoPath,
          item: vid,
          siblingSubtitles: subtitles,
          siblingVideoCount: videos.length,
        });
      }

      dirsProcessedSinceEmit += 1;
      const nowMs = Date.now();
      if (dirsProcessedSinceEmit >= 10 || nowMs - lastProgressEmitAt >= 1200) {
        dirsProcessedSinceEmit = 0;
        lastProgressEmitAt = nowMs;
        this.emitLog(
          "sync",
          "info",
          `目录扫描中（实查 ${result.remoteDirsListed} / 命中索引 ${result.indexedDirsReused}，待扫 ${queue.length}）`,
        );
      }
    };

    const nowMsForIndex = this.now().getTime();

    while (queue.length > 0 && !listFailed) {
      if (signal?.aborted) {
        result.cleanupSkippedReason = "aborted";
        this.emitLog("sync", "warn", `映射「${mapping.storageLabel}」校对任务已中止`);
        return result;
      }

      // 先原地消化所有可直接命中本地索引的子目录（零网络开销）
      const remoteBatch: Array<{ dir: string; depth: number; parentModified: string }> = [];
      const batchLimit = rateLimiter.shouldDegradeConcurrency() ? 1 : this.dirListConcurrency;

      while (queue.length > 0 && remoteBatch.length < batchLimit) {
        const current = queue.shift()!;
        if (visitedDirs.has(current.dir) || current.depth > maxDepth) {
          continue;
        }
        visitedDirs.add(current.dir);

        let reused: StrmEngineDirectoryIndex | null = null;
        if (!refresh && current.depth > 0) {
          const cached = dirIndexMap.get(current.dir);
          if (cached) {
            const indexedAtMs = Date.parse(cached.indexedAt);
            const ageMs = Number.isFinite(indexedAtMs) ? nowMsForIndex - indexedAtMs : Number.POSITIVE_INFINITY;
            const modifiedMatches =
              current.parentModified.length > 0 &&
              cached.dirModified === current.parentModified &&
              ageMs >= 0 &&
              ageMs < this.dirIndexTtlMs;
            const shortWindowMatches =
              current.parentModified.length === 0 &&
              ageMs >= 0 &&
              ageMs < this.dirIndexNoModifiedTtlMs;
            if (modifiedMatches || shortWindowMatches) {
              reused = cached;
            }
          }
        }

        if (reused) {
          result.indexedDirsReused += 1;
          processDirResult(current, reused.entries);
        } else {
          remoteBatch.push(current);
        }
      }

      if (remoteBatch.length === 0) {
        continue;
      }

      const settled = await Promise.all(
        remoteBatch.map(async (current) => {
          try {
            const items = await this.listAllItemsInDirectory(
              current.dir,
              refresh,
              rateLimiter,
              signal,
            );
            return { current, items, error: null as unknown };
          } catch (error) {
            return { current, items: null as StrmOpenListItem[] | null, error };
          }
        }),
      );

      for (const outcome of settled) {
        if (outcome.error !== null || outcome.items === null) {
          if (signal?.aborted) {
            result.cleanupSkippedReason = "aborted";
            this.emitLog("sync", "warn", `映射「${mapping.storageLabel}」校对任务已中止`);
            return result;
          }
          listFailed = true;
          const msg =
            outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
          result.listErrors.push(`${outcome.current.dir}: ${msg}`);
          this.emitLog(
            "sync",
            "error",
            `列出云端目录失败（将跳过该映射的失效清理防误删）：${outcome.current.dir} — ${msg}`,
          );
          break;
        }
        result.remoteDirsListed += 1;
        dirtyDirIndexes.push({
          dirPath: outcome.current.dir,
          dirModified: outcome.current.parentModified,
          entries: outcome.items,
          indexedAt: this.now().toISOString(),
        });
        processDirResult(outcome.current, outcome.items);
      }
    }

    // 批量持久化新刷新的目录索引（索引写失败仅告警不阻断同步主流程）
    if (!signal?.aborted && dirtyDirIndexes.length > 0 && this.store.upsertDirectoryIndexBatch) {
      try {
        await this.store.upsertDirectoryIndexBatch(
          settings.accountId,
          mapping.id,
          dirtyDirIndexes,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.emitLog("sync", "warn", `保存目录索引缓存失败（不影响本次同步）：${msg}`);
      }
    }

    result.scannedVideos = discoveredVideos.length;
    const touchedEntryIds: string[] = [];

    // 同步发现的所有云端视频（未变文件走 Fast-Path 跳过单条查库与写盘）
    for (let i = 0; i < discoveredVideos.length; i += 1) {
      if (signal?.aborted) {
        result.cleanupSkippedReason = "aborted";
        return result;
      }
      const discovered = discoveredVideos[i]!;
      let meta: Awaited<ReturnType<NonNullable<StrmSyncEngineOptions["resolveMediaMetadata"]>>> =
        null;
      if (this.resolveMediaMetadata) {
        meta = await this.resolveMediaMetadata({
          mapping,
          openlistPath: discovered.openlistPath,
          fileName: discovered.item.name,
        });
      }

      const existing = activeByOpenlistPath.get(normalizeOpenListPath(discovered.openlistPath));
      if (
        existing &&
        existing.status === "active" &&
        existing.mappingId === mapping.id &&
        existing.connectedStorageId === mapping.connectedStorageId &&
        (existing.fileSizeBytes ?? null) === (discovered.item.size ?? null) &&
        !(!existing.tmdbId && meta?.tmdbId)
      ) {
        const expectedUrl = buildOpenListStrmUrl({
          baseUrl: settings.openlistBaseUrl,
          ...(settings.playUrlPrefix !== undefined
            ? { playUrlPrefix: settings.playUrlPrefix }
            : {}),
          openlistPath: normalizeOpenListPath(discovered.openlistPath),
          encodingMode: settings.urlEncodingMode,
          ...(discovered.item.sign !== undefined ? { sign: discovered.item.sign } : {}),
        });
        if (existing.strmHash && existing.strmHash === hashStrmContent(expectedUrl)) {
          let localAbsPath: string | null = null;
          try {
            localAbsPath = resolveSafeStrmPath(this.strmRoot, existing.localStrmPath);
            await fs.access(localAbsPath);
          } catch {
            localAbsPath = null;
          }
          if (localAbsPath) {
            const subsOk = await this.areMatchingSubtitlesPresent({
              mapping,
              videoFileName: discovered.item.name,
              localVideoDirAbs: path.dirname(localAbsPath),
              siblingSubtitles: discovered.siblingSubtitles,
              siblingVideoCount: discovered.siblingVideoCount,
            });
            if (subsOk) {
              result.unchangedCount += 1;
              result.fastSkippedVideos += 1;
              touchedEntryIds.push(existing.id);
              continue;
            }
          }
        }
      }

      const syncRes = await this.syncMediaItem(
        settings,
        {
          mapping,
          openlistPath: discovered.openlistPath,
          fileName: discovered.item.name,
          fileSizeBytes: discovered.item.size,
          ...(discovered.item.sign !== undefined ? { sign: discovered.item.sign } : {}),
          siblingSubtitles: discovered.siblingSubtitles,
          siblingVideoCount: discovered.siblingVideoCount,
          ...(meta?.localStrmRelPath !== undefined ? { localStrmRelPath: meta.localStrmRelPath } : {}),
          ...(meta?.tmdbId !== undefined ? { tmdbId: meta.tmdbId } : {}),
          ...(meta?.mediaType !== undefined ? { mediaType: meta.mediaType } : {}),
          ...(meta?.title !== undefined ? { title: meta.title } : {}),
          ...(meta?.year !== undefined ? { year: meta.year } : {}),
          ...(meta?.seasonNumber !== undefined ? { seasonNumber: meta.seasonNumber } : {}),
          ...(meta?.episodeCodes !== undefined ? { episodeCodes: meta.episodeCodes } : {}),
        },
        options?.mappingLabelsById,
      );

      if (syncRes.outcome === "written") {
        result.writtenCount += 1;
        if (syncRes.embyPath) embyPathSet.add(syncRes.embyPath);
        if (syncRes.entry) result.affectedEntries.push(syncRes.entry);
      } else if (syncRes.outcome === "unchanged") {
        result.unchangedCount += 1;
      } else if (syncRes.outcome === "conflict_suspended") {
        result.conflictsSuspended += 1;
      }
      result.copiedSubtitlesCount += syncRes.copiedSubtitles.length;

      this.emitLog("sync", "info", `正在同步映射「${mapping.storageLabel}」`, {
        fileName: discovered.item.name,
        progress: { done: i + 1, total: discoveredVideos.length },
      });
    }

    if (touchedEntryIds.length > 0 && this.store.touchEntriesLastSeen) {
      await this.store
        .touchEntriesLastSeen(settings.accountId, touchedEntryIds, this.now().toISOString())
        .catch(() => {});
    }

    // 若任何目录列表请求失败，立即跳过清理阶段！
    if (listFailed) {
      result.cleanupSkippedReason = "list_failed";
      result.affectedEmbyPaths = [...embyPathSet];
      return result;
    }

    // 直接复用预加载的 activeEntries 找出云端已消失的文件
    const missingEntries = activeEntries.filter(
      (entry) => !seenOpenListPaths.has(normalizeOpenListPath(entry.openlistPath)),
    );

    if (missingEntries.length === 0) {
      result.affectedEmbyPaths = [...embyPathSet];
      return result;
    }

    const totalActive = activeEntries.length;
    const missingCount = missingEntries.length;
    const missingRatio = totalActive > 0 ? missingCount / totalActive : 0;

    const thresholdCount =
      Number.isFinite(settings.cloudMissingAbortThresholdCount) &&
      settings.cloudMissingAbortThresholdCount > 0
        ? settings.cloudMissingAbortThresholdCount
        : DEFAULT_CLOUD_MISSING_ABORT_THRESHOLD_COUNT;
    const thresholdRatio =
      Number.isFinite(settings.cloudMissingAbortThresholdRatio) &&
      settings.cloudMissingAbortThresholdRatio > 0
        ? settings.cloudMissingAbortThresholdRatio
        : DEFAULT_CLOUD_MISSING_ABORT_THRESHOLD_RATIO;

    // 云端防误删熔断：同时满足数量阈值和比例阈值时立即中止清理
    if (missingCount >= thresholdCount && missingRatio >= thresholdRatio) {
      result.circuitBreakerTripped = true;
      result.cleanupSkippedReason = "circuit_breaker_tripped";
      result.circuitBreakerDetail = {
        missingCount,
        totalActive,
        missingRatio,
        thresholdCount,
        thresholdRatio,
      };
      const pct = (missingRatio * 100).toFixed(1);
      this.emitLog(
        "sync",
        "error",
        `触发云端防误删熔断！映射「${mapping.storageLabel}」本次检测到 ${missingCount}/${totalActive}（${pct}%）个文件消失，达到熔断阈值（>=${thresholdCount} 且 >=${(thresholdRatio * 100).toFixed(0)}%），已中止本地清理！`,
      );
      result.affectedEmbyPaths = [...embyPathSet];
      return result;
    }

    // 安全清理失效 `.strm` 及无剩余视频的残余目录
    const deletedIds: string[] = [];
    for (const missing of missingEntries) {
      if (signal?.aborted) {
        result.cleanupSkippedReason = "aborted";
        break;
      }
      this.onInternalCleanupStart?.(missing.localStrmPath);
      try {
        await cleanupDeletedStrmArtifacts({
          strmRoot: this.strmRoot,
          mappingLocalSubpath: mapping.localSubpath,
          localStrmRelPath: missing.localStrmPath,
          removeStrmItself: true,
        });
        deletedIds.push(missing.id);
        const embyPath = mapLocalRelPathToEmbyPath(missing.localStrmPath, mapping);
        if (embyPath) embyPathSet.add(embyPath);
        this.emitLog("sync", "info", `已清理云端失效 STRM：${missing.localStrmPath}`, {
          fileName: path.basename(missing.localStrmPath),
        });
      } finally {
        this.onInternalCleanupEnd?.(missing.localStrmPath);
      }
    }

    if (deletedIds.length > 0) {
      await this.store.markEntriesStatus(settings.accountId, deletedIds, "deleted_cloud");
      result.deletedCount = deletedIds.length;
    }

    result.affectedEmbyPaths = [...embyPathSet];
    return result;
  }

  /** 对账号下全部已启用映射依次执行增量校对。 */
  async reconcileAllMappings(
    settings: StrmEngineSettings,
    mappings: readonly StrmEngineMapping[],
    options?: { refresh?: boolean; signal?: AbortSignal },
  ): Promise<ReconcileMappingResult[]> {
    const labelMap = new Map<string, string>(mappings.map((m) => [m.id, m.storageLabel]));
    const results: ReconcileMappingResult[] = [];
    for (const mapping of mappings) {
      if (!mapping.enabled) continue;
      if (options?.signal?.aborted) break;
      const res = await this.reconcileMapping(settings, mapping, {
        ...(options?.refresh !== undefined ? { refresh: options.refresh } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        mappingLabelsById: labelMap,
      });
      results.push(res);
    }
    return results;
  }
}
