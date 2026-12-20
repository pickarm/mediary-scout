/**
 * Emby + 爆米花实用 6 图优选下载器。
 * 默认仅下载核心 6 图：
 * 1. poster.jpg
 * 2. fanart.jpg（仅 1 张）
 * 3. clearlogo.png
 * 4. thumb.jpg
 * 5. seasonXX-poster.jpg（第 0 季特别篇强制命名 season-specials-poster.jpg）
 * 6. <单集视频同名>-thumb.jpg
 * 高级开关（默认全部关闭）：banner.jpg、disc.png、fanart1..N.jpg、本地 .actors/*.jpg。
 * 强校验所有落盘路径（含符号链接/目录联接 realpath 解析）必须严格位于指定 strmRoot 内，
 * 支持已存在非空文件跳过、仅放行 http/https 图片、原子写盘与单图失败静默告警。
 */
import { randomBytes } from "node:crypto";
import { lstat, mkdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { getSeasonPosterFilename } from "./fanart-client.js";
import {
  DEFAULT_SCRAPER_ARTWORK_OPTIONS,
  type AggregatedMediaMetadata,
  type ArtworkDownloadItemResult,
  type ArtworkDownloadSummary,
  type ScraperArtworkOptions,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_CONCURRENCY = 3;
const MAX_EXTRA_FANART_COUNT = 20;
const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

export interface EpisodeArtworkTarget {
  /** 单集对应的本地视频或 .strm 文件路径（用于派生 `<同名>-thumb.jpg`）。 */
  mediaFilePath: string;
  seasonNumber: number;
  episodeNumber: number;
  /** 可选直接覆盖剧照 URL；未提供时自动从 metadata.seasons 匹配。 */
  stillUrl?: string | null;
}

export interface DownloadMediaArtworkInput {
  /** 安全根目录：强校验所有写入路径（含符号链接真实目标）必须绝对落在此目录内，严禁路径穿越。 */
  strmRoot: string;
  /** 作品目录（电影目录或剧集根目录）。 */
  mediaDir: string;
  metadata: AggregatedMediaMetadata;
  /** 可选限定需要下载季海报的季号列表；未传时按 metadata.artwork.seasonPosters 全量下载。 */
  seasonNumbers?: readonly number[];
  /** 剧集单集视频/STRM 文件列表，用于派生并下载 `<单集视频同名>-thumb.jpg`。 */
  episodeTargets?: readonly EpisodeArtworkTarget[];
  options?: Partial<ScraperArtworkOptions>;
  forceOverwrite?: boolean;
  concurrency?: number;
  timeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
}

interface PlannedArtworkTask {
  kind: ArtworkDownloadItemResult["kind"];
  filePath: string;
  sourceUrl: string | null;
  enabled: boolean;
}

function isWithinResolvedRoot(resolvedRoot: string, resolvedTarget: string): boolean {
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return Boolean(rel && rel !== "." && !rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 词法强校验目标路径绝对落在 `strmRoot` 目录内，拦截 `..`、空字节、跨盘路径与指向根目录本身。
 */
export function assertPathWithinStrmRoot(strmRoot: string, targetPath: string): string {
  if (!strmRoot || strmRoot.includes("\0")) {
    throw new Error("非法 strmRoot：路径为空或包含空字节");
  }
  if (!targetPath || targetPath.includes("\0")) {
    throw new Error("非法目标路径：路径为空或包含空字节");
  }
  const resolvedRoot = path.resolve(strmRoot);
  const resolvedTarget = path.resolve(targetPath);
  if (!isWithinResolvedRoot(resolvedRoot, resolvedTarget)) {
    throw new Error(`拒绝越界路径写入：${targetPath} 不在安全目录 ${strmRoot} 内`);
  }
  return resolvedTarget;
}

/** 沿目标路径向上找到最近已存在的路径求 realpath，再拼回尚未创建的子段。 */
async function resolveEffectiveRealPath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let probe = resolved;

  while (true) {
    try {
      const realProbe = await realpath(probe);
      return missingSegments.length > 0
        ? path.join(realProbe, ...missingSegments.reverse())
        : realProbe;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        throw error;
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        return resolved;
      }
      missingSegments.push(path.basename(probe));
      probe = parent;
    }
  }
}

/**
 * 符号链接/目录联接安全校验（realpath 穿透防护）：
 * 1. 先执行词法边界校验；
 * 2. 将 `strmRoot` 与目标路径最近已存在祖先解析为真实物理路径，拦截指向外部的符号链接或目录联接；
 * 3. 当 `expectFile` 为 true 且目标已存在时，额外拒绝目录与悬空/越界符号链接。
 */
export async function assertRealPathWithinStrmRoot(
  strmRoot: string,
  targetPath: string,
  options?: { expectFile?: boolean },
): Promise<string> {
  const resolvedTarget = assertPathWithinStrmRoot(strmRoot, targetPath);
  const resolvedRoot = path.resolve(strmRoot);

  const realRoot = await resolveEffectiveRealPath(resolvedRoot);
  const effectiveRealTarget = await resolveEffectiveRealPath(resolvedTarget);

  if (!isWithinResolvedRoot(realRoot, effectiveRealTarget)) {
    throw new Error(`拒绝符号链接越界写入：${targetPath} 真实目标超出安全目录 ${strmRoot}`);
  }

  if (options?.expectFile) {
    try {
      const linkInfo = await lstat(resolvedTarget);
      if (linkInfo.isSymbolicLink()) {
        // 目标本身是符号链接时，强制验证链接解析后的最终路径仍在安全根目录内
        const realLinkTarget = await realpath(resolvedTarget);
        if (!isWithinResolvedRoot(realRoot, realLinkTarget)) {
          throw new Error(`拒绝符号链接越界写入：${targetPath} 指向安全目录外`);
        }
      }
      if (linkInfo.isDirectory()) {
        throw new Error(`拒绝覆写目录：目标路径 ${targetPath} 是一个目录而非文件`);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        throw error;
      }
    }
  }

  return resolvedTarget;
}

/** 仅允许安全的 http:// 与 https:// 下载链接。 */
export function isSafeHttpUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** 由单集视频/STRM 路径派生 Emby 标准单集剧照路径 `<视频同名>-thumb.jpg`。 */
export function resolveEpisodeThumbPath(mediaFilePath: string): string {
  const dir = path.dirname(mediaFilePath);
  const parsed = path.parse(mediaFilePath);
  const baseName = parsed.name || parsed.base;
  return path.join(dir, `${baseName}-thumb.jpg`);
}

/** 将演员名清洗为安全的单层本地文件名，防止路径分隔符或特殊字符导致越界。 */
export function sanitizeActorImageFilename(actorName: string): string | null {
  const cleaned = actorName
    .replace(/[\u0000-\u001F<>:"/\\|?*]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/\s+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return null;
  }
  return `${cleaned}.jpg`;
}

function resolveArtworkOptions(partial?: Partial<ScraperArtworkOptions>): ScraperArtworkOptions {
  const rawExtra = partial?.extraFanartCount ?? DEFAULT_SCRAPER_ARTWORK_OPTIONS.extraFanartCount;
  const extraFanartCount = Number.isFinite(rawExtra)
    ? Math.min(MAX_EXTRA_FANART_COUNT, Math.max(0, Math.trunc(rawExtra)))
    : 0;
  return {
    ...DEFAULT_SCRAPER_ARTWORK_OPTIONS,
    ...(partial ?? {}),
    extraFanartCount,
  };
}

function normalizePositiveInt(value: number | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.min(max, Math.trunc(value));
}

function findEpisodeStillUrl(
  metadata: AggregatedMediaMetadata,
  target: EpisodeArtworkTarget,
): string | null {
  if (target.stillUrl?.trim()) {
    return target.stillUrl.trim();
  }
  const season = metadata.seasons.find((s) => s.seasonNumber === target.seasonNumber);
  if (!season) return null;
  const ep = season.episodes.find(
    (item) =>
      item.episodeNumber === target.episodeNumber ||
      Boolean(item.episodeNumbers?.includes(target.episodeNumber)),
  );
  return ep?.stillUrl ?? null;
}

async function buildArtworkPlan(
  input: DownloadMediaArtworkInput,
  opts: ScraperArtworkOptions,
): Promise<PlannedArtworkTask[]> {
  const safeMediaDir = await assertRealPathWithinStrmRoot(input.strmRoot, input.mediaDir);
  const { metadata } = input;
  const tasks: PlannedArtworkTask[] = [];
  const seenPaths = new Set<string>();

  const pushTask = async (task: PlannedArtworkTask): Promise<void> => {
    const safeFilePath = await assertRealPathWithinStrmRoot(input.strmRoot, task.filePath, {
      expectFile: true,
    });
    const dedupeKey = CASE_INSENSITIVE_FS ? safeFilePath.toLowerCase() : safeFilePath;
    if (seenPaths.has(dedupeKey)) return;
    seenPaths.add(dedupeKey);
    tasks.push({ ...task, filePath: safeFilePath });
  };

  // 核心实用 6 图：1. poster.jpg  2. fanart.jpg  3. clearlogo.png  4. thumb.jpg
  await pushTask({
    kind: "poster",
    filePath: path.join(safeMediaDir, "poster.jpg"),
    sourceUrl: metadata.artwork.posterUrl,
    enabled: opts.poster,
  });
  await pushTask({
    kind: "fanart",
    filePath: path.join(safeMediaDir, "fanart.jpg"),
    sourceUrl: metadata.artwork.fanartUrl,
    enabled: opts.fanart,
  });
  await pushTask({
    kind: "clearlogo",
    filePath: path.join(safeMediaDir, "clearlogo.png"),
    sourceUrl: metadata.artwork.clearlogoUrl,
    enabled: opts.clearlogo,
  });
  await pushTask({
    kind: "thumb",
    filePath: path.join(safeMediaDir, "thumb.jpg"),
    sourceUrl: metadata.artwork.thumbUrl,
    enabled: opts.thumb,
  });

  // 核心实用 6 图：5. 剧集季海报 seasonXX-poster.jpg（特别篇第 0 季强制 season-specials-poster.jpg）
  if (metadata.mediaType === "tv") {
    const seasonNumbers =
      input.seasonNumbers && input.seasonNumbers.length > 0
        ? [...new Set(input.seasonNumbers.filter((n) => Number.isInteger(n) && n >= 0))].sort(
            (a, b) => a - b,
          )
        : Object.keys(metadata.artwork.seasonPosters)
            .map((k) => Number(k))
            .filter((n) => Number.isInteger(n) && n >= 0)
            .sort((a, b) => a - b);

    for (const seasonNumber of seasonNumbers) {
      await pushTask({
        kind: "season_poster",
        filePath: path.join(safeMediaDir, getSeasonPosterFilename(seasonNumber)),
        sourceUrl: metadata.artwork.seasonPosters[seasonNumber] ?? null,
        enabled: opts.seasonPoster,
      });
    }

    // 核心实用 6 图：6. 单集剧照 <单集视频同名>-thumb.jpg
    for (const epTarget of input.episodeTargets ?? []) {
      const thumbPath = resolveEpisodeThumbPath(epTarget.mediaFilePath);
      await pushTask({
        kind: "episode_thumb",
        filePath: thumbPath,
        sourceUrl: findEpisodeStillUrl(metadata, epTarget),
        enabled: opts.episodeThumb,
      });
    }
  }

  // 高级图种（默认全部关闭）
  if (opts.banner) {
    await pushTask({
      kind: "banner",
      filePath: path.join(safeMediaDir, "banner.jpg"),
      sourceUrl: metadata.artwork.bannerUrl,
      enabled: true,
    });
  }

  if (opts.disc && metadata.mediaType === "movie") {
    await pushTask({
      kind: "disc",
      filePath: path.join(safeMediaDir, "disc.png"),
      sourceUrl: metadata.artwork.discUrl,
      enabled: true,
    });
  }

  if (opts.extraFanartCount > 0) {
    const extras = metadata.artwork.extraFanartUrls.slice(0, opts.extraFanartCount);
    for (let index = 0; index < extras.length; index++) {
      await pushTask({
        kind: "extra_fanart",
        filePath: path.join(safeMediaDir, `fanart${index + 1}.jpg`),
        sourceUrl: extras[index] ?? null,
        enabled: true,
      });
    }
  }

  if (opts.downloadActors) {
    const actorsDir = path.join(safeMediaDir, ".actors");
    for (const actor of metadata.actors) {
      if (!actor.thumbUrl) continue;
      const filename = sanitizeActorImageFilename(actor.name);
      if (!filename) continue;
      await pushTask({
        kind: "actor_thumb",
        filePath: path.join(actorsDir, filename),
        sourceUrl: actor.thumbUrl,
        enabled: true,
      });
    }
  }

  return tasks;
}

async function isNonEmptyFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

async function readBoundedImageBuffer(response: Response, maxBytes: number): Promise<Buffer> {
  const declaredLen = response.headers.get("content-length");
  if (declaredLen && /^\d+$/.test(declaredLen.trim()) && Number(declaredLen.trim()) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`图片体积超限（>${maxBytes} 字节）`);
  }

  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength === 0) throw new Error("图片响应为空");
    if (buf.byteLength > maxBytes) throw new Error(`图片体积超限（>${maxBytes} 字节）`);
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`图片体积超限（>${maxBytes} 字节）`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) {
    throw new Error("图片响应为空");
  }
  return Buffer.concat(chunks, total);
}

async function atomicWriteFile(strmRoot: string, filePath: string, data: Buffer): Promise<void> {
  const safePath = await assertRealPathWithinStrmRoot(strmRoot, filePath, { expectFile: true });
  await mkdir(path.dirname(safePath), { recursive: true });
  // 创建目录后再复核一次真实路径边界，防止并发符号链接替换
  await assertRealPathWithinStrmRoot(strmRoot, safePath, { expectFile: true });
  const tempPath = `${safePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempPath, data);
    await rename(tempPath, safePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function downloadSingleArtwork(
  task: PlannedArtworkTask,
  cfg: {
    strmRoot: string;
    forceOverwrite: boolean;
    timeoutMs: number;
    maxBytes: number;
    fetchImpl: typeof fetch;
  },
): Promise<ArtworkDownloadItemResult> {
  if (!task.enabled) {
    return {
      kind: task.kind,
      filePath: task.filePath,
      sourceUrl: task.sourceUrl,
      status: "skipped_disabled",
      bytesWritten: 0,
    };
  }

  if (!task.sourceUrl) {
    return {
      kind: task.kind,
      filePath: task.filePath,
      sourceUrl: null,
      status: "skipped_missing",
      bytesWritten: 0,
    };
  }

  if (!isSafeHttpUrl(task.sourceUrl)) {
    return {
      kind: task.kind,
      filePath: task.filePath,
      sourceUrl: task.sourceUrl,
      status: "failed",
      bytesWritten: 0,
      warning: `拒绝非法图片协议链接：${path.basename(task.filePath)}`,
    };
  }

  if (!cfg.forceOverwrite && (await isNonEmptyFile(task.filePath))) {
    return {
      kind: task.kind,
      filePath: task.filePath,
      sourceUrl: task.sourceUrl,
      status: "skipped_exists",
      bytesWritten: 0,
    };
  }

  try {
    const response = await cfg.fetchImpl(task.sourceUrl, {
      method: "GET",
      headers: { Accept: "image/*,*/*;q=0.8" },
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return {
        kind: task.kind,
        filePath: task.filePath,
        sourceUrl: task.sourceUrl,
        status: "failed",
        bytesWritten: 0,
        warning: `下载图片失败（HTTP ${response.status}）：${path.basename(task.filePath)}`,
      };
    }

    const contentType = response.headers.get("content-type")?.trim().toLowerCase() ?? "";
    if (
      contentType &&
      (contentType.startsWith("image/svg") ||
        (!contentType.startsWith("image/") && !contentType.startsWith("application/octet-stream")))
    ) {
      await response.body?.cancel().catch(() => undefined);
      return {
        kind: task.kind,
        filePath: task.filePath,
        sourceUrl: task.sourceUrl,
        status: "failed",
        bytesWritten: 0,
        warning: `拒绝非位图响应（${contentType}）：${path.basename(task.filePath)}`,
      };
    }

    const buffer = await readBoundedImageBuffer(response, cfg.maxBytes);
    await atomicWriteFile(cfg.strmRoot, task.filePath, buffer);

    return {
      kind: task.kind,
      filePath: task.filePath,
      sourceUrl: task.sourceUrl,
      status: "downloaded",
      bytesWritten: buffer.byteLength,
    };
  } catch (error) {
    return {
      kind: task.kind,
      filePath: task.filePath,
      sourceUrl: task.sourceUrl,
      status: "failed",
      bytesWritten: 0,
      warning: `下载图片异常（${path.basename(task.filePath)}）：${String(error)}`,
    };
  }
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;

  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        results[index] = await worker(items[index]!);
      }
    }),
  );
  return results;
}

/**
 * 执行媒体图片下载计划：
 * - 入口强校验所有路径（含符号链接 realpath）均严格位于 `strmRoot` 内（越界立即抛错拒绝）；
 * - 默认仅下载实用 6 图，高级图种默认关闭；
 * - 单张图片失败仅记入 warnings，绝不中断其余图片与 NFO 落盘。
 */
export async function downloadMediaArtwork(
  input: DownloadMediaArtworkInput,
): Promise<ArtworkDownloadSummary> {
  const opts = resolveArtworkOptions(input.options);
  const plan = await buildArtworkPlan(input, opts);
  const concurrency = normalizePositiveInt(input.concurrency, DEFAULT_CONCURRENCY, 16);
  const timeoutMs = normalizePositiveInt(input.timeoutMs, DEFAULT_TIMEOUT_MS, 120_000);
  const maxBytes = normalizePositiveInt(input.maxBytes, DEFAULT_MAX_BYTES, 100 * 1024 * 1024);

  const items = await runWithConcurrency(plan, concurrency, (task) =>
    downloadSingleArtwork(task, {
      strmRoot: input.strmRoot,
      forceOverwrite: input.forceOverwrite ?? false,
      timeoutMs,
      maxBytes,
      fetchImpl: input.fetchImpl ?? globalThis.fetch,
    }),
  );

  let downloadedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  const warnings: string[] = [];

  for (const item of items) {
    if (item.status === "downloaded") {
      downloadedCount += 1;
    } else if (item.status === "failed") {
      failedCount += 1;
      if (item.warning) warnings.push(item.warning);
    } else {
      skippedCount += 1;
    }
  }

  return {
    items,
    downloadedCount,
    skippedCount,
    failedCount,
    warnings,
  };
}
