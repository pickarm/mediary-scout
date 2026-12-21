import { createHash } from "node:crypto";
import {
  access,
  constants as fsConstants,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  refreshConfiguredMediaServers,
  type LandedMediaItem,
} from "@media-track/workflow/media-server-refresh";
import {
  areDirectoriesNested,
  buildOpenListStrmUrl,
  ensureStrmMountSentinel,
  isStrictlyInsideBoundary,
  resolveSafeStrmPath,
  type StrmDirectoryMapping,
  type StrmEntryRecord,
  type StrmSettingsRecord,
  type StrmStore,
} from "@media-track/workflow/strm";
import { redactSensitiveString } from "./system-log-redact";

const DEFAULT_SCAN_MAX_DEPTH = 12;
const DEFAULT_SCAN_MAX_FILES = 20_000;
const SENTINEL_FILE_NAME = ".mediary-strm-sentinel";
const IGNORED_NAMES_LOWER = new Set([
  SENTINEL_FILE_NAME,
  ".ds_store",
  "thumbs.db",
  "@eadir",
  "@recycle",
  "#recycle",
]);
const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".tbn", ".gif", ".bmp"]);
const SUBTITLE_EXTS = new Set([".srt", ".ass", ".ssa", ".vtt", ".sub", ".idx", ".sup"]);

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

export type StrmPathChangeOfferKind =
  | "root_change"
  | "mapping_local_change"
  | "openlist_url_change"
  | "emby_prefix_change";

export interface StrmPathChangeOffer {
  kind: StrmPathChangeOfferKind;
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

export interface CopyTreeResult {
  copiedFiles: number;
  skippedFiles: number;
  failedFiles: number;
  totalBytes: number;
}

function emptyStats(): StrmLocalArtifactStats {
  return {
    strmCount: 0,
    nfoCount: 0,
    imageCount: 0,
    subtitleCount: 0,
    otherCount: 0,
    totalFiles: 0,
    totalBytes: 0,
    truncated: false,
  };
}

function shouldSkipEntryName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (IGNORED_NAMES_LOWER.has(lower)) return true;
  if (trimmed.startsWith(".")) return true;
  return false;
}

function normalizePosixRel(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
}

function normalizeOpenlistPrefix(raw: string): string {
  const clean = raw.replaceAll("\\", "/").trim();
  if (!clean || clean === "/") return "/";
  const parts = clean.split("/").filter(Boolean);
  return `/${parts.join("/")}`;
}

function replacePathPrefix(fullPath: string, fromPrefix: string, toPrefix: string): string | null {
  const normFull = normalizePosixRel(fullPath);
  const normFrom = normalizePosixRel(fromPrefix);
  const normTo = normalizePosixRel(toPrefix);
  if (!normFrom) return null;
  if (normFull === normFrom) return normTo;
  if (normFull.startsWith(`${normFrom}/`)) {
    const tail = normFull.slice(normFrom.length + 1);
    return normTo ? `${normTo}/${tail}` : tail;
  }
  return null;
}

function replaceOpenlistPathPrefix(
  fullPath: string,
  fromPrefix: string,
  toPrefix: string,
): string | null {
  const normFull = normalizeOpenlistPrefix(fullPath);
  const normFrom = normalizeOpenlistPrefix(fromPrefix);
  const normTo = normalizeOpenlistPrefix(toPrefix);
  if (normFrom === "/") {
    return normTo === "/" ? normFull : `${normTo}${normFull === "/" ? "" : normFull}`;
  }
  if (normFull === normFrom) return normTo;
  if (normFull.startsWith(`${normFrom}/`)) {
    const tail = normFull.slice(normFrom.length);
    return normTo === "/" ? tail || "/" : `${normTo}${tail}`;
  }
  return null;
}

function formatSizeReadable(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 10 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

function formatArtifactSummaryText(stats: StrmLocalArtifactStats): string {
  const parts: string[] = [];
  if (stats.strmCount > 0) parts.push(`${stats.strmCount} 个 .strm`);
  if (stats.nfoCount > 0) parts.push(`${stats.nfoCount} 个 NFO`);
  if (stats.imageCount > 0) parts.push(`${stats.imageCount} 张海报/剧照`);
  if (stats.subtitleCount > 0) parts.push(`${stats.subtitleCount} 个字幕`);
  if (stats.otherCount > 0) parts.push(`${stats.otherCount} 个其他文件`);
  const head = parts.length > 0 ? parts.join("、") : `${stats.totalFiles} 个文件`;
  return `${head}（共 ${formatSizeReadable(stats.totalBytes)}${stats.truncated ? "，已达单次统计上限" : ""}）`;
}

function hashStrmContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function pathsEqual(a: string, b: string): boolean {
  const na = path.resolve(a).replace(/[/\\]+$/, "");
  const nb = path.resolve(b).replace(/[/\\]+$/, "");
  if (process.platform === "win32") {
    return na.toLowerCase() === nb.toLowerCase();
  }
  return na === nb;
}

/**
 * 递归统计本地目录中的 `.strm`、`.nfo`、海报图片与外挂字幕等文件；
 * 跳过暗哨、符号链接与隐藏文件，目录不存在或无权限时安全返回全 0。
 */
export async function scanStrmDirectoryArtifacts(
  dirAbsPath: string,
  opts?: { maxDepth?: number; maxFiles?: number },
): Promise<StrmLocalArtifactStats> {
  const maxDepth = opts?.maxDepth ?? DEFAULT_SCAN_MAX_DEPTH;
  const maxFiles = opts?.maxFiles ?? DEFAULT_SCAN_MAX_FILES;
  const stats = emptyStats();

  const walk = async (currentDir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || stats.totalFiles >= maxFiles) {
      if (depth > maxDepth || stats.totalFiles >= maxFiles) {
        stats.truncated = true;
      }
      return;
    }
    let dirents;
    try {
      dirents = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const dirent of dirents) {
      if (stats.totalFiles >= maxFiles) {
        stats.truncated = true;
        return;
      }
      if (shouldSkipEntryName(dirent.name)) continue;
      const fullPath = path.join(currentDir, dirent.name);
      let fileStat;
      try {
        fileStat = await lstat(fullPath);
      } catch {
        continue;
      }
      if (fileStat.isSymbolicLink()) continue;
      if (fileStat.isDirectory()) {
        await walk(fullPath, depth + 1);
        continue;
      }
      if (!fileStat.isFile()) continue;

      const ext = path.extname(dirent.name).toLowerCase();
      stats.totalFiles += 1;
      stats.totalBytes += fileStat.size;
      if (ext === ".strm") stats.strmCount += 1;
      else if (ext === ".nfo") stats.nfoCount += 1;
      else if (IMAGE_EXTS.has(ext)) stats.imageCount += 1;
      else if (SUBTITLE_EXTS.has(ext)) stats.subtitleCount += 1;
      else stats.otherCount += 1;
    }
  };

  await walk(path.resolve(dirAbsPath), 0);
  return stats;
}

/** 构造全局本地 STRM 根目录变更时的同步提示。 */
export async function buildRootChangeOffer(
  fromPath: string,
  toPath: string,
): Promise<StrmPathChangeOffer | null> {
  const fromResolved = path.resolve(fromPath);
  const toResolved = path.resolve(toPath);
  if (pathsEqual(fromResolved, toResolved)) return null;
  if (areDirectoriesNested(fromResolved, toResolved)) return null;

  const stats = await scanStrmDirectoryArtifacts(fromResolved);
  if (stats.totalFiles === 0) return null;

  return {
    kind: "root_change",
    title: "检测到旧本地 STRM 目录中已有文件，是否一键同步过去？",
    summary: `旧目录「${fromPath}」中发现 ${formatArtifactSummaryText(stats)}。可安全复制同步到新目录「${toPath}」（保留原文件不删除，避免在新目录重新刮削）。`,
    fromPath,
    toPath,
    stats,
  };
}

/** 构造单条目录映射变更时的同步提示（优先级：本地子目录 > OpenList 路径 > Emby 前缀）。 */
export async function buildMappingChangeOffer(input: {
  strmRoot: string;
  before: StrmDirectoryMapping;
  after: StrmDirectoryMapping;
  entriesCount: number;
}): Promise<StrmPathChangeOffer | null> {
  const { strmRoot, before, after, entriesCount } = input;
  const fromLocal = normalizePosixRel(before.localSubpath);
  const toLocal = normalizePosixRel(after.localSubpath);
  const fromOpenlist = normalizeOpenlistPrefix(before.openlistPath);
  const toOpenlist = normalizeOpenlistPrefix(after.openlistPath);
  const fromEmby = before.embyPathPrefix.trim();
  const toEmby = after.embyPathPrefix.trim();

  if (fromLocal !== toLocal) {
    let stats = emptyStats();
    try {
      const fromAbs = resolveSafeStrmPath(strmRoot, fromLocal);
      stats = await scanStrmDirectoryArtifacts(fromAbs);
    } catch {
      stats = emptyStats();
    }
    if (stats.totalFiles > 0 || entriesCount > 0) {
      const alsoOpenlist = fromOpenlist !== toOpenlist;
      return {
        kind: "mapping_local_change",
        title: "检测到本地子目录变更，是否将已有文件同步到新目录？",
        summary: `旧子目录「${fromLocal}」中发现 ${
          stats.totalFiles > 0 ? formatArtifactSummaryText(stats) : `${entriesCount} 条映射记录`
        }。确认后将安全复制到新子目录「${toLocal}」并更新记录${
          alsoOpenlist ? `，同时把 .strm 链接更新为「${toOpenlist}」` : ""
        }（保留原文件，不重刮）。`,
        mappingId: after.id,
        fromPath: fromLocal,
        toPath: toLocal,
        ...(alsoOpenlist
          ? { fromOpenlistPath: fromOpenlist, toOpenlistPath: toOpenlist }
          : {}),
        stats,
        affectedEntriesCount: entriesCount,
      };
    }
  }

  if (fromOpenlist !== toOpenlist && entriesCount > 0) {
    return {
      kind: "openlist_url_change",
      title: "检测到 OpenList 路径变更，是否原地刷新已有 .strm 播放链接？",
      summary: `该映射下已有 ${entriesCount} 条 .strm 记录。确认后仅原地更新 .strm 里的播放地址（${fromOpenlist} → ${toOpenlist}），完全不动已有 NFO、海报与字幕（零重刮）。`,
      mappingId: after.id,
      fromOpenlistPath: fromOpenlist,
      toOpenlistPath: toOpenlist,
      affectedEntriesCount: entriesCount,
    };
  }

  if (fromEmby !== toEmby && toEmby && entriesCount > 0) {
    return {
      kind: "emby_prefix_change",
      title: "检测到 Emby 路径前缀变更，是否立即通知 Emby 刷新新路径？",
      summary: `Emby 路径前缀已改为「${toEmby}」，该映射下有 ${entriesCount} 条记录。确认后将立即通知媒体服务器刷新此目录。`,
      mappingId: after.id,
      embyPathPrefix: toEmby,
      affectedEntriesCount: entriesCount,
    };
  }

  return null;
}

/** 构造全局 OpenList 服务地址 / 域名 / 编码方式变更时的同步提示。 */
export function buildOpenlistSettingsChangeOffer(input: {
  before: StrmSettingsRecord;
  after: StrmSettingsRecord;
  entriesCount: number;
}): StrmPathChangeOffer | null {
  const { before, after, entriesCount } = input;
  if (entriesCount <= 0) return null;

  const changedParts: string[] = [];
  if (before.openlistBaseUrl.trim() !== after.openlistBaseUrl.trim()) {
    changedParts.push("OpenList 服务地址");
  }
  if (before.playUrlPrefix.trim() !== after.playUrlPrefix.trim()) {
    changedParts.push("OpenList 访问域名");
  }
  if (before.urlEncodingMode !== after.urlEncodingMode) {
    changedParts.push("STRM 链接编码方式");
  }
  if (changedParts.length === 0) return null;

  return {
    kind: "openlist_url_change",
    title: "检测到 OpenList 播放地址配置变更，是否批量更新已有 .strm 文件？",
    summary: `您修改了${changedParts.join("、")}，当前已有 ${entriesCount} 条生效中的 .strm 记录。确认后将按最新地址原地重写 .strm 播放链接，保留所有 NFO、海报与字幕（无需重新刮削）。`,
    affectedEntriesCount: entriesCount,
  };
}

const ENTRY_PAGE_SIZE = 5_000;

/** 分页拉取指定账号下的全部 STRM 账本记录，避免触发 `listEntries` 单页 5,000 条硬上限截断。 */
export async function listAllStrmEntriesPaged(
  store: StrmStore,
  accountId: string,
  opts?: { mappingId?: string; status?: StrmEntryRecord["status"] },
): Promise<StrmEntryRecord[]> {
  const all: StrmEntryRecord[] = [];
  let offset = 0;
  while (offset < 200_000) {
    const page = await store.listEntries(accountId, {
      ...(opts?.mappingId ? { mappingId: opts.mappingId } : {}),
      ...(opts?.status ? { status: opts.status } : {}),
      limit: ENTRY_PAGE_SIZE,
      offset,
    });
    all.push(...page);
    if (page.length < ENTRY_PAGE_SIZE) break;
    offset += page.length;
  }
  return all;
}

async function resolveRealIfExists(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * 安全递归复制目录树（保留源目录不删除）：
 * - 拒绝相同目录或父子嵌套目录互拷（含 realpath 解引用检查，防止符号链接嵌套死循环）；
 * - 跳过暗哨、符号链接与隐藏垃圾文件；
 * - 默认幂等跳过目标位置已存在的同名同大小文件。
 */
export async function copyStrmDirectoryTree(
  fromDir: string,
  toDir: string,
  opts?: {
    overwriteExisting?: boolean;
    maxDepth?: number;
    maxFiles?: number;
    onLog?: (msg: string) => void;
  },
): Promise<CopyTreeResult> {
  const fromAbs = await resolveRealIfExists(path.resolve(fromDir));
  const toAbs = await resolveRealIfExists(path.resolve(toDir));
  if (pathsEqual(fromAbs, toAbs)) {
    throw new Error("源目录与目标目录相同，无需复制同步。");
  }
  if (areDirectoriesNested(fromAbs, toAbs)) {
    throw new Error("源目录与目标目录存在父子嵌套关系，为防止死循环已拦截复制操作。");
  }

  const maxDepth = opts?.maxDepth ?? DEFAULT_SCAN_MAX_DEPTH;
  const maxFiles = opts?.maxFiles ?? DEFAULT_SCAN_MAX_FILES;
  const overwrite = Boolean(opts?.overwriteExisting);
  const result: CopyTreeResult = {
    copiedFiles: 0,
    skippedFiles: 0,
    failedFiles: 0,
    totalBytes: 0,
  };

  let processed = 0;
  await mkdir(toAbs, { recursive: true });

  const walkCopy = async (srcDir: string, dstDir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || processed >= maxFiles) return;
    let dirents;
    try {
      dirents = await readdir(srcDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const dirent of dirents) {
      if (processed >= maxFiles) return;
      if (shouldSkipEntryName(dirent.name)) continue;
      const srcPath = path.join(srcDir, dirent.name);
      const dstPath = path.join(dstDir, dirent.name);

      let srcStat;
      try {
        srcStat = await lstat(srcPath);
      } catch {
        continue;
      }
      if (srcStat.isSymbolicLink()) continue;

      if (srcStat.isDirectory()) {
        await mkdir(dstPath, { recursive: true });
        await walkCopy(srcPath, dstPath, depth + 1);
        continue;
      }
      if (!srcStat.isFile()) continue;

      processed += 1;
      try {
        let shouldCopy = true;
        if (!overwrite) {
          try {
            const dstStat = await lstat(dstPath);
            if (dstStat.isFile() && dstStat.size === srcStat.size) {
              shouldCopy = false;
            }
          } catch {
            shouldCopy = true;
          }
        }
        if (!shouldCopy) {
          result.skippedFiles += 1;
          continue;
        }
        await mkdir(dstDir, { recursive: true });
        await copyFile(srcPath, dstPath);
        result.copiedFiles += 1;
        result.totalBytes += srcStat.size;
      } catch (error) {
        result.failedFiles += 1;
        opts?.onLog?.(`复制失败（${dirent.name}）：${redactSensitiveString(error instanceof Error ? error.message : String(error), 140)}`);
      }
    }
  };

  await walkCopy(fromAbs, toAbs, 0);
  return result;
}

export interface ExecuteStrmPathSyncDeps {
  store: StrmStore;
  strmRoot: string;
  validateRootInput: (raw: string) => string;
  assertWritableRoot?: (absDir: string) => Promise<void>;
  refreshServers?: typeof refreshConfiguredMediaServers;
  settingsRepository?: { getSetting(key: string): Promise<string | null> };
  onLog?: (level: "info" | "success" | "warn" | "error", message: string) => void;
}

async function rewriteSingleStrmFileUrl(input: {
  absPath: string;
  settings: StrmSettingsRecord;
  openlistPath: string;
  requireExisting?: boolean;
  fallbackSignSourcePath?: string;
}): Promise<{ rewritten: boolean; newHash: string | null; skippedMissing?: boolean }> {
  const { absPath, settings, openlistPath } = input;
  if (!settings.openlistBaseUrl.trim()) {
    return { rewritten: false, newHash: null };
  }
  if (path.extname(absPath).toLowerCase() !== ".strm") {
    return { rewritten: false, newHash: null };
  }

  let existingContent: string | null = null;
  try {
    const fileStat = await lstat(absPath);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      return { rewritten: false, newHash: null, skippedMissing: true };
    }
    existingContent = (await readFile(absPath, "utf8")).trim();
  } catch {
    if (input.requireExisting) {
      return { rewritten: false, newHash: null, skippedMissing: true };
    }
  }

  const parseSign = (raw: string | null): string | undefined => {
    if (!raw) return undefined;
    try {
      const parsed = new URL(raw);
      return parsed.searchParams.get("sign") ?? undefined;
    } catch {
      return undefined;
    }
  };
  let preservedSign = parseSign(existingContent);
  if (!preservedSign && input.fallbackSignSourcePath) {
    try {
      const src = (await readFile(input.fallbackSignSourcePath, "utf8")).trim();
      preservedSign = parseSign(src);
    } catch {
      // 忽略回退文件不可读
    }
  }

  const nextUrl = buildOpenListStrmUrl({
    baseUrl: settings.openlistBaseUrl,
    playUrlPrefix: settings.playUrlPrefix,
    openlistPath,
    encodingMode: settings.urlEncodingMode,
    ...(preservedSign ? { sign: preservedSign } : {}),
  });
  const nextContent = `${nextUrl}\n`;
  await mkdir(path.dirname(absPath), { recursive: true });
  await writeFile(absPath, nextContent, "utf8");
  return { rewritten: true, newHash: hashStrmContent(nextContent) };
}

/**
 * 执行 4 类 STRM 路径变更无损同步动作（保留源目录文件、避免重新刮削）。
 */
export async function executeStrmPathSync(
  accountId: string,
  req: StrmPathSyncRequest,
  deps: ExecuteStrmPathSyncDeps,
): Promise<StrmPathSyncResult> {
  const warnings: string[] = [];
  const log = deps.onLog ?? (() => {});

  if (req.action === "migrate_root") {
    const fromClean = deps.validateRootInput(req.fromPath);
    if (!fromClean) {
      throw new Error("请提供有效的旧本地 STRM 根目录路径。");
    }
    const toClean = req.toPath ? deps.validateRootInput(req.toPath) : deps.strmRoot;
    if (!toClean) {
      throw new Error("请提供有效的新本地 STRM 根目录路径。");
    }
    if (pathsEqual(fromClean, toClean)) {
      throw new Error("旧目录与新目录相同，无需复制同步。");
    }
    if (areDirectoriesNested(fromClean, toClean)) {
      throw new Error("旧目录与新目录存在父子嵌套关系，为防止死循环已拦截复制。");
    }
    try {
      await access(fromClean, fsConstants.R_OK);
    } catch {
      throw new Error(`无法读取旧目录「${fromClean}」，请确认该目录仍存在于当前容器中。`);
    }
    const realFrom = await realpath(fromClean);
    const validatedRealFrom = deps.validateRootInput(realFrom);
    if (deps.assertWritableRoot) {
      await deps.assertWritableRoot(toClean);
    }
    const realTo = await resolveRealIfExists(toClean);
    if (pathsEqual(validatedRealFrom, realTo)) {
      throw new Error("旧目录与新目录指向同一个真实位置，无需复制同步。");
    }
    if (areDirectoriesNested(validatedRealFrom, realTo)) {
      throw new Error("旧目录与新目录存在真实父子嵌套关系，为防止死循环已拦截复制。");
    }
    const copyRes = await copyStrmDirectoryTree(validatedRealFrom, realTo, {
      overwriteExisting: Boolean(req.overwriteExisting),
      onLog: (msg) => {
        warnings.push(msg);
        log("warn", msg);
      },
    });
    await ensureStrmMountSentinel(toClean).catch(() => {});
    const summary = `已同步复制到新目录「${toClean}」：复制 ${copyRes.copiedFiles} 个文件，跳过已存在 ${copyRes.skippedFiles} 个${copyRes.failedFiles > 0 ? `，失败 ${copyRes.failedFiles} 个` : ""}（共 ${formatSizeReadable(copyRes.totalBytes)}，原目录文件已完好保留）。`;
    log("success", summary);
    return {
      ok: true,
      action: "migrate_root",
      summary,
      copiedFiles: copyRes.copiedFiles,
      skippedFiles: copyRes.skippedFiles,
      failedFiles: copyRes.failedFiles,
      rewrittenStrmCount: 0,
      updatedEntryCount: 0,
      updatedScrapeRecords: 0,
      totalBytes: copyRes.totalBytes,
      warnings,
    };
  }

  if (req.action === "migrate_mapping_local") {
    const mapping = await deps.store.getMapping(accountId, req.mappingId);
    if (!mapping) {
      throw new Error("找不到对应的目录映射，请刷新后重试。");
    }
    const fromSub = normalizePosixRel(req.fromLocalSubpath);
    const toSub = normalizePosixRel(req.toLocalSubpath ?? mapping.localSubpath);
    if (!fromSub || !toSub) {
      throw new Error("旧本地子目录或新本地子目录无效。");
    }
    const fromAbs = resolveSafeStrmPath(deps.strmRoot, fromSub);
    const toAbs = resolveSafeStrmPath(deps.strmRoot, toSub);
    if (
      !isStrictlyInsideBoundary(deps.strmRoot, fromAbs) ||
      !isStrictlyInsideBoundary(deps.strmRoot, toAbs)
    ) {
      throw new Error("子目录路径超出本地 STRM 根目录边界，已拒绝操作。");
    }
    if (pathsEqual(fromAbs, toAbs)) {
      throw new Error("旧子目录与新子目录相同，无需复制同步。");
    }
    if (areDirectoriesNested(fromAbs, toAbs)) {
      throw new Error("旧子目录与新子目录存在嵌套关系，已拦截复制操作。");
    }

    const copyRes = await copyStrmDirectoryTree(fromAbs, toAbs, {
      overwriteExisting: Boolean(req.overwriteExisting),
      onLog: (msg) => {
        warnings.push(msg);
        log("warn", msg);
      },
    });

    const settings = await deps.store.getSettings(accountId);
    const entries = await listAllStrmEntriesPaged(deps.store, accountId, {
      mappingId: mapping.id,
    });
    const fromOpenlist = req.fromOpenlistPath ? normalizeOpenlistPrefix(req.fromOpenlistPath) : null;
    const toOpenlist = req.toOpenlistPath ? normalizeOpenlistPrefix(req.toOpenlistPath) : null;
    const shouldRewriteOpenlist = Boolean(fromOpenlist && toOpenlist && fromOpenlist !== toOpenlist);

    let updatedEntryCount = 0;
    let rewrittenStrmCount = 0;
    const touchedMediaKeys = new Map<string, { mediaType: StrmEntryRecord["mediaType"]; tmdbId: number }>();

    for (const entry of entries) {
      const nextLocalPath = replacePathPrefix(entry.localStrmPath, fromSub, toSub);
      const nextOpenlistPath = shouldRewriteOpenlist && fromOpenlist && toOpenlist
        ? (replaceOpenlistPathPrefix(entry.openlistPath, fromOpenlist, toOpenlist) ?? entry.openlistPath)
        : entry.openlistPath;

      let nextHash = entry.strmHash;
      if (nextLocalPath && entry.status === "active" && shouldRewriteOpenlist) {
        try {
          const absStrm = resolveSafeStrmPath(deps.strmRoot, nextLocalPath);
          const absOldStrm = resolveSafeStrmPath(deps.strmRoot, entry.localStrmPath);
          const rw = await rewriteSingleStrmFileUrl({
            absPath: absStrm,
            settings,
            openlistPath: nextOpenlistPath,
            requireExisting: true,
            fallbackSignSourcePath: absOldStrm,
          });
          if (rw.skippedMissing) {
            warnings.push(`新目录未找到对应 .strm，已跳过重写（${nextLocalPath}）。`);
          } else if (rw.rewritten) {
            rewrittenStrmCount += 1;
            if (rw.newHash) nextHash = rw.newHash;
          }
        } catch (error) {
          warnings.push(`重写 .strm 失败（${nextLocalPath}）：${redactSensitiveString(error instanceof Error ? error.message : String(error), 120)}`);
        }
      }

      if ((nextLocalPath && nextLocalPath !== entry.localStrmPath) || nextOpenlistPath !== entry.openlistPath || nextHash !== entry.strmHash) {
        const finalLocalPath = nextLocalPath ?? entry.localStrmPath;
        try {
          const existingConflict = finalLocalPath !== entry.localStrmPath
            ? await deps.store.getEntryByLocalPath(accountId, finalLocalPath)
            : null;
          if (existingConflict && existingConflict.id !== entry.id) {
            warnings.push(`记录路径已存在，跳过更新（${finalLocalPath}）。`);
          } else if (typeof deps.store.relocateEntry === "function") {
            const relocated = await deps.store.relocateEntry(accountId, entry.id, {
              localStrmPath: finalLocalPath,
              openlistPath: nextOpenlistPath,
              strmHash: nextHash,
              updatedAt: new Date().toISOString(),
            });
            if (relocated) updatedEntryCount += 1;
          } else {
            await deps.store.upsertEntry({
              ...entry,
              localStrmPath: finalLocalPath,
              openlistPath: nextOpenlistPath,
              strmHash: nextHash,
              updatedAt: new Date().toISOString(),
            });
            updatedEntryCount += 1;
          }
        } catch (error) {
          warnings.push(`更新台账失败（${entry.localStrmPath}）：${redactSensitiveString(error instanceof Error ? error.message : String(error), 120)}`);
        }
      }

      if (entry.mediaType && entry.tmdbId) {
        touchedMediaKeys.set(`${entry.mediaType}:${entry.tmdbId}`, {
          mediaType: entry.mediaType,
          tmdbId: entry.tmdbId,
        });
      }
    }

    // 同步更新受影响作品的刮削记录 writtenFiles 路径前缀
    let updatedScrapeRecords = 0;
    for (const ref of touchedMediaKeys.values()) {
      if (!ref.mediaType) continue;
      const scrape = await deps.store.getScrapeRecord(accountId, ref.mediaType, ref.tmdbId);
      if (!scrape || scrape.writtenFiles.length === 0) continue;
      let changed = false;
      const nextFiles = scrape.writtenFiles.map((wf) => {
        const replaced = replacePathPrefix(wf, fromSub, toSub);
        if (replaced && replaced !== wf) {
          changed = true;
          return replaced;
        }
        return wf;
      });
      if (changed) {
        await deps.store.upsertScrapeRecord({
          ...scrape,
          writtenFiles: nextFiles,
          updatedAt: new Date().toISOString(),
        });
        updatedScrapeRecords += 1;
      }
    }

    let embyRefreshed = false;
    if (mapping.embyPathPrefix.trim() && deps.refreshServers && deps.settingsRepository) {
      const landed: LandedMediaItem[] = [
        {
          titleName: `目录同步（${toSub}）`,
          embyPaths: [mapping.embyPathPrefix.trim()],
        },
      ];
      try {
        const refreshRes = await deps.refreshServers({
          repository: deps.settingsRepository,
          items: landed,
        });
        embyRefreshed = refreshRes.refreshed.length > 0;
      } catch {
        // 静默忽略刷新失败
      }
    }

    const summary = `已将「${fromSub}」同步到「${toSub}」：复制 ${copyRes.copiedFiles} 个文件，跳过 ${copyRes.skippedFiles} 个，更新台账 ${updatedEntryCount} 条${rewrittenStrmCount > 0 ? `，重写 .strm 链接 ${rewrittenStrmCount} 个` : ""}${updatedScrapeRecords > 0 ? `，同步刮削记录 ${updatedScrapeRecords} 部` : ""}（原目录文件已保留）。`;
    log("success", summary);
    return {
      ok: true,
      action: "migrate_mapping_local",
      summary,
      copiedFiles: copyRes.copiedFiles,
      skippedFiles: copyRes.skippedFiles,
      failedFiles: copyRes.failedFiles,
      rewrittenStrmCount,
      updatedEntryCount,
      updatedScrapeRecords,
      totalBytes: copyRes.totalBytes,
      embyRefreshed,
      warnings,
    };
  }

  if (req.action === "rewrite_openlist_urls") {
    const settings = await deps.store.getSettings(accountId);
    if (!settings.openlistBaseUrl.trim()) {
      throw new Error("请先填写并保存 OpenList 服务地址。");
    }
    const entries = await listAllStrmEntriesPaged(deps.store, accountId, {
      ...(req.mappingId ? { mappingId: req.mappingId } : {}),
      status: "active",
    });
    const fromOpenlist = req.fromOpenlistPath ? normalizeOpenlistPrefix(req.fromOpenlistPath) : null;
    const toOpenlist = req.toOpenlistPath ? normalizeOpenlistPrefix(req.toOpenlistPath) : null;

    let rewrittenStrmCount = 0;
    let updatedEntryCount = 0;
    let failedFiles = 0;

    for (const entry of entries) {
      const nextOpenlistPath =
        fromOpenlist && toOpenlist && fromOpenlist !== toOpenlist
          ? (replaceOpenlistPathPrefix(entry.openlistPath, fromOpenlist, toOpenlist) ?? entry.openlistPath)
          : entry.openlistPath;
      try {
        const absStrm = resolveSafeStrmPath(deps.strmRoot, entry.localStrmPath);
        const rw = await rewriteSingleStrmFileUrl({
          absPath: absStrm,
          settings,
          openlistPath: nextOpenlistPath,
          requireExisting: true,
        });
        if (rw.skippedMissing) {
          warnings.push(`本地 .strm 已不存在，已跳过重写（${entry.localStrmPath}）。`);
          continue;
        }
        if (rw.rewritten) rewrittenStrmCount += 1;
        if (nextOpenlistPath !== entry.openlistPath || (rw.newHash && rw.newHash !== entry.strmHash)) {
          await deps.store.upsertEntry({
            ...entry,
            openlistPath: nextOpenlistPath,
            ...(rw.newHash ? { strmHash: rw.newHash } : {}),
            updatedAt: new Date().toISOString(),
          });
          updatedEntryCount += 1;
        }
      } catch (error) {
        failedFiles += 1;
        warnings.push(`更新 .strm 失败（${entry.localStrmPath}）：${redactSensitiveString(error instanceof Error ? error.message : String(error), 120)}`);
      }
    }

    const summary = `已原地重写 ${rewrittenStrmCount} 个 .strm 播放链接，更新台账 ${updatedEntryCount} 条${failedFiles > 0 ? `，失败 ${failedFiles} 个` : ""}（NFO、海报与字幕完好未动，无需重刮）。`;
    log("success", summary);
    return {
      ok: true,
      action: "rewrite_openlist_urls",
      summary,
      copiedFiles: 0,
      skippedFiles: 0,
      failedFiles,
      rewrittenStrmCount,
      updatedEntryCount,
      updatedScrapeRecords: 0,
      totalBytes: 0,
      warnings,
    };
  }

  // refresh_emby_prefix
  const mapping = await deps.store.getMapping(accountId, req.mappingId);
  if (!mapping) {
    throw new Error("找不到对应的目录映射，请刷新后重试。");
  }
  const embyPrefix = mapping.embyPathPrefix.trim();
  if (!embyPrefix) {
    throw new Error("该映射尚未填写 Emby 路径前缀，无法触发精准刷新。");
  }
  let embyRefreshed = false;
  if (deps.refreshServers && deps.settingsRepository) {
    const refreshRes = await deps.refreshServers({
      repository: deps.settingsRepository,
      items: [
        {
          titleName: `目录路径变更刷新（${mapping.localSubpath}）`,
          embyPaths: [embyPrefix],
        },
      ],
    });
    embyRefreshed = refreshRes.refreshed.length > 0;
    if (refreshRes.failures.length > 0) {
      warnings.push(
        ...refreshRes.failures.map((f) => `${f.server} 刷新失败：${redactSensitiveString(f.error, 120)}`),
      );
    }
  }
  const summary = embyRefreshed
    ? `已通知媒体服务器刷新目录「${embyPrefix}」。`
    : warnings.length > 0
      ? `尝试刷新目录「${embyPrefix}」未完全成功：${warnings.join("；")}`
      : `尚未配置 Emby / Jellyfin，未能发送刷新请求（目标前缀：${embyPrefix}）。`;
  log(embyRefreshed ? "success" : "warn", summary);
  return {
    ok: true,
    action: "refresh_emby_prefix",
    summary,
    copiedFiles: 0,
    skippedFiles: 0,
    failedFiles: 0,
    rewrittenStrmCount: 0,
    updatedEntryCount: 0,
    updatedScrapeRecords: 0,
    totalBytes: 0,
    embyRefreshed,
    warnings,
  };
}
