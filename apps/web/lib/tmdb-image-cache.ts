import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  isAllowedTmdbImageSize,
  isValidTmdbImageFilename,
  type TmdbImageSize,
} from "./tmdb-image";

/** 单张缓存图片最大允许体积（8 MiB）。 */
export const MAX_TMDB_IMAGE_BYTES = 8 * 1024 * 1024;
/** 默认临时磁盘缓存目录名（兼容既有容器部署）。 */
export const DEFAULT_IMAGE_CACHE_DIR_NAME = "mediary-tmdb-image-cache";
/** 默认磁盘缓存容量上限（500 MiB）。 */
export const DEFAULT_IMAGE_CACHE_MAX_BYTES = 500 * 1024 * 1024;
/** `MEDIA_TRACK_IMAGE_CACHE_MAX_MB` 允许设置的最小下限（32 MiB）。 */
export const MIN_IMAGE_CACHE_MAX_MB = 32;
/** 磁盘超限淘汰目标高水位线（清退至上限的 85%）。 */
export const EVICT_HIGH_WATER_RATIO = 0.85;
/** 默认每累计多少次写入触发一次后台 LRU 淘汰扫描。 */
export const DEFAULT_EVICT_EVERY_WRITES = 40;
/** 命中磁盘缓存时 mtime 更新节流间隔（1 小时），避免高频写元数据。 */
export const MTIME_TOUCH_INTERVAL_MS = 60 * 60 * 1000;
/** 遗留 `.tmp` 临时文件清理年龄阈值（5 分钟）。 */
export const ABANDONED_TMP_MAX_AGE_MS = 5 * 60 * 1000;
/** 404 负缓存冷却期（5 分钟）。 */
export const NOT_FOUND_COOLDOWN_MS = 5 * 60 * 1000;
/** 404 负缓存最大条目数，防止长时间运行内存无限增长。 */
export const MAX_NOT_FOUND_ENTRIES = 2000;
/** 磁盘缓存文件头部 JSON 元数据最大字节数。 */
export const MAX_DISK_META_BYTES = 1024;

export type DetectedImageContentType = "image/jpeg" | "image/png" | "image/webp";

export interface CachedTmdbImage {
  bytes: Uint8Array;
  contentType: DetectedImageContentType;
}

export type TmdbProxyImageSize = "w154" | "w185" | "w342" | "w500" | "w1280";

export interface ReadDiskCacheOptions {
  dirPath?: string;
  now?: () => number;
}

export interface WriteDiskCacheOptions {
  dirPath?: string;
  maxBytes?: number;
  evictEveryWrites?: number;
  now?: () => number;
}

export interface EvictDiskCacheOptions {
  dirPath?: string;
  maxBytes?: number;
  freeAtLeastBytes?: number;
  now?: () => number;
}

export interface EvictDiskCacheResult {
  removedFiles: number;
  remainingBytes: number;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const writesSinceEvictByDir = new Map<string, number>();
const activeEvictionDirs = new Set<string>();

/**
 * 通过文件头二进制魔数校验真实图片格式，防止 DNS 劫持或代理异常返回 HTML/JSON 污染缓存。
 * 按各格式最小魔数头长校验（JPEG 3 字节、PNG 8 字节、WebP 12 字节）。
 */
export function detectImageContentType(bytes: Uint8Array): DetectedImageContentType | null {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.byteLength >= 8) {
    let matchesPng = true;
    for (let i = 0; i < PNG_MAGIC.length; i += 1) {
      if (bytes[i] !== PNG_MAGIC[i]) {
        matchesPng = false;
        break;
      }
    }
    if (matchesPng) {
      return "image/png";
    }
  }
  if (
    bytes.byteLength >= 12 &&
    // RIFF
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    // WEBP
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

/**
 * 有界流式读取 HTTP 响应字节，无论上游是否返回 `Content-Length` 均在超过 `maxBytes` 时立即中止读取。
 */
export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number = MAX_TMDB_IMAGE_BYTES,
): Promise<Uint8Array | null> {
  const rawLength = response.headers.get("content-length");
  if (rawLength !== null && rawLength.trim() !== "") {
    const declared = Number(rawLength.trim());
    if (Number.isFinite(declared) && (declared <= 0 || declared > maxBytes)) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
  }

  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength === 0 || ab.byteLength > maxBytes) {
      return null;
    }
    return new Uint8Array(ab);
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
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) {
    return null;
  }
  if (chunks.length === 1 && chunks[0]) {
    return chunks[0];
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * 将站内允许的全部 TMDB 图片尺寸映射到 `workers/tmdb-proxy` 放行的白名单尺寸。
 */
export function mapSizeForTmdbProxy(size: TmdbImageSize): TmdbProxyImageSize {
  if (size === "w92") return "w154";
  if (size === "w780" || size === "original") return "w1280";
  return size;
}

/**
 * 解析 TMDB 图片磁盘缓存目录：
 * `MEDIA_TRACK_IMAGE_CACHE_DIR` > `MEDIA_TRACK_DATA_DIR/image-cache` > 临时目录。
 */
export function resolveImageCacheDir(
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = env.MEDIA_TRACK_IMAGE_CACHE_DIR?.trim();
  if (explicit) {
    return path.resolve(/*turbopackIgnore: true*/ explicit);
  }
  const dataDir = env.MEDIA_TRACK_DATA_DIR?.trim();
  if (dataDir) {
    return path.resolve(/*turbopackIgnore: true*/ dataDir, "image-cache");
  }
  return path.join(/*turbopackIgnore: true*/ os.tmpdir(), DEFAULT_IMAGE_CACHE_DIR_NAME);
}

/**
 * 解析 TMDB 图片磁盘缓存容量上限（默认 500 MiB，若配置环境变量则保底 32 MiB）。
 */
export function resolveImageCacheMaxBytes(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.MEDIA_TRACK_IMAGE_CACHE_MAX_MB?.trim();
  if (!raw) {
    return DEFAULT_IMAGE_CACHE_MAX_BYTES;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_IMAGE_CACHE_MAX_BYTES;
  }
  return Math.max(MIN_IMAGE_CACHE_MAX_MB, Math.floor(parsed)) * 1024 * 1024;
}

/**
 * 404 负缓存：在冷却期内抑制对已知缺失图片的重复上游探测，并限制最大条目数。
 */
export class NotFoundCooldownCache {
  private readonly cooldownMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, number>();

  constructor(options?: { cooldownMs?: number; maxEntries?: number }) {
    this.cooldownMs = Math.max(1, options?.cooldownMs ?? NOT_FOUND_COOLDOWN_MS);
    this.maxEntries = Math.max(1, options?.maxEntries ?? MAX_NOT_FOUND_ENTRIES);
  }

  get size(): number {
    return this.entries.size;
  }

  has(key: string, nowMs: number = Date.now()): boolean {
    const expiresAt = this.entries.get(key);
    if (expiresAt === undefined) {
      return false;
    }
    if (nowMs < expiresAt) {
      return true;
    }
    this.entries.delete(key);
    return false;
  }

  record(key: string, nowMs: number = Date.now()): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else {
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, nowMs + this.cooldownMs);
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

function resolveDiskCacheFilePath(
  size: TmdbImageSize,
  filename: string,
  dirPath?: string,
): { rootAbs: string; filePath: string } {
  if (!isAllowedTmdbImageSize(size) || !isValidTmdbImageFilename(filename)) {
    throw new Error("INVALID_TMDB_IMAGE_CACHE_KEY");
  }
  const rootAbs = path.resolve(/*turbopackIgnore: true*/ dirPath ?? resolveImageCacheDir());
  const filePath = path.resolve(/*turbopackIgnore: true*/ rootAbs, `${size}__${filename}.cache`);
  const prefix = rootAbs.endsWith(path.sep) ? rootAbs : `${rootAbs}${path.sep}`;
  if (!filePath.startsWith(prefix)) {
    throw new Error("TMDB_IMAGE_CACHE_PATH_ESCAPE");
  }
  return { rootAbs, filePath };
}

/**
 * 读取并校验本地磁盘缓存图片；损坏或非魔数合法图片的条目会自动清退。
 */
export async function readDiskCachedImage(
  size: TmdbImageSize,
  filename: string,
  options?: ReadDiskCacheOptions,
): Promise<CachedTmdbImage | null> {
  const { filePath } = resolveDiskCacheFilePath(size, filename, options?.dirPath);
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(/*turbopackIgnore: true*/ filePath, "r");
    const fileStat = await fh.stat();
    const maxFileBytes = 4 + MAX_DISK_META_BYTES + MAX_TMDB_IMAGE_BYTES;
    if (!fileStat.isFile() || fileStat.size < 6 || fileStat.size > maxFileBytes) {
      await fh.close().catch(() => undefined);
      fh = null;
      await unlink(/*turbopackIgnore: true*/ filePath).catch(() => undefined);
      return null;
    }

    const buf = Buffer.allocUnsafe(fileStat.size);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset === maxFileBytes) {
      const extra = Buffer.allocUnsafe(1);
      const { bytesRead } = await fh.read(extra, 0, 1, offset);
      if (bytesRead > 0) {
        await fh.close().catch(() => undefined);
        fh = null;
        await unlink(/*turbopackIgnore: true*/ filePath).catch(() => undefined);
        return null;
      }
    }
    await fh.close().catch(() => undefined);
    fh = null;

    const raw = offset === buf.length ? buf : buf.subarray(0, offset);
    if (raw.byteLength < 6) {
      await unlink(/*turbopackIgnore: true*/ filePath).catch(() => undefined);
      return null;
    }
    const metaLength = raw.readUInt32BE(0);
    if (metaLength === 0 || metaLength > MAX_DISK_META_BYTES || 4 + metaLength >= raw.byteLength) {
      await unlink(/*turbopackIgnore: true*/ filePath).catch(() => undefined);
      return null;
    }

    const metaJson = raw.subarray(4, 4 + metaLength).toString("utf8");
    const parsed = JSON.parse(metaJson) as { contentType?: unknown };
    if (
      typeof parsed.contentType !== "string" ||
      !parsed.contentType.trim().toLowerCase().startsWith("image/")
    ) {
      await unlink(/*turbopackIgnore: true*/ filePath).catch(() => undefined);
      return null;
    }

    const bytes = new Uint8Array(raw.subarray(4 + metaLength));
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_TMDB_IMAGE_BYTES) {
      await unlink(/*turbopackIgnore: true*/ filePath).catch(() => undefined);
      return null;
    }
    const detectedType = detectImageContentType(bytes);
    if (!detectedType) {
      await unlink(/*turbopackIgnore: true*/ filePath).catch(() => undefined);
      return null;
    }

    const nowMs = options?.now?.() ?? Date.now();
    if (nowMs - fileStat.mtimeMs >= MTIME_TOUCH_INTERVAL_MS) {
      const touchedAt = new Date(nowMs);
      void utimes(/*turbopackIgnore: true*/ filePath, touchedAt, touchedAt).catch(() => undefined);
    }

    return { bytes, contentType: detectedType };
  } catch {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
    return null;
  }
}

/**
 * 将魔数校验通过的图片原子写入磁盘缓存，异常时清理临时文件并按需触发 LRU 淘汰。
 */
export async function writeDiskCachedImage(
  size: TmdbImageSize,
  filename: string,
  image: CachedTmdbImage,
  options?: WriteDiskCacheOptions,
): Promise<void> {
  if (image.bytes.byteLength === 0 || image.bytes.byteLength > MAX_TMDB_IMAGE_BYTES) {
    return;
  }
  const detectedType = detectImageContentType(image.bytes);
  if (!detectedType) {
    return;
  }

  const { rootAbs, filePath } = resolveDiskCacheFilePath(size, filename, options?.dirPath);
  const maxBytes = Math.max(256, options?.maxBytes ?? resolveImageCacheMaxBytes());
  const evictEveryWrites = Math.max(1, options?.evictEveryWrites ?? DEFAULT_EVICT_EVERY_WRITES);

  const metaBuffer = Buffer.from(JSON.stringify({ contentType: detectedType }), "utf8");
  if (metaBuffer.byteLength === 0 || metaBuffer.byteLength > MAX_DISK_META_BYTES) {
    return;
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(metaBuffer.byteLength, 0);
  const payload = Buffer.concat([header, metaBuffer, image.bytes]);

  const attemptWrite = async (): Promise<void> => {
    const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await mkdir(/*turbopackIgnore: true*/ rootAbs, { recursive: true });
      await writeFile(/*turbopackIgnore: true*/ tempPath, payload);
      await rename(/*turbopackIgnore: true*/ tempPath, /*turbopackIgnore: true*/ filePath);
    } catch (error) {
      await unlink(/*turbopackIgnore: true*/ tempPath).catch(() => undefined);
      throw error;
    }
  };

  try {
    await attemptWrite();
    const writes = (writesSinceEvictByDir.get(rootAbs) ?? 0) + 1;
    if (writes >= evictEveryWrites) {
      writesSinceEvictByDir.set(rootAbs, 0);
      void evictDiskCacheIfNeeded({
        dirPath: rootAbs,
        maxBytes,
        ...(options?.now !== undefined ? { now: options.now } : {}),
      });
    } else {
      writesSinceEvictByDir.set(rootAbs, writes);
    }
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ENOSPC") {
      const freed = await evictDiskCacheIfNeeded({
        dirPath: rootAbs,
        maxBytes,
        freeAtLeastBytes: Math.max(payload.byteLength * 2, 4 * 1024 * 1024),
        ...(options?.now !== undefined ? { now: options.now } : {}),
      });
      if (freed.removedFiles > 0) {
        try {
          await attemptWrite();
        } catch {
          // 淘汰重试一次仍失败后静默降级。
        }
      }
    }
  }
}

/**
 * 清理过期 `.tmp` 残留并在磁盘缓存超过上限时按 `mtimeMs` 从旧到新淘汰至 85% 高水位线。
 */
export async function evictDiskCacheIfNeeded(
  options?: EvictDiskCacheOptions,
): Promise<EvictDiskCacheResult> {
  const rootAbs = path.resolve(/*turbopackIgnore: true*/ options?.dirPath ?? resolveImageCacheDir());
  if (activeEvictionDirs.has(rootAbs)) {
    return { removedFiles: 0, remainingBytes: 0 };
  }
  activeEvictionDirs.add(rootAbs);
  try {
    const nowMs = options?.now?.() ?? Date.now();
    const maxBytes = Math.max(256, options?.maxBytes ?? resolveImageCacheMaxBytes());
    let names: string[];
    try {
      names = await readdir(/*turbopackIgnore: true*/ rootAbs);
    } catch {
      return { removedFiles: 0, remainingBytes: 0 };
    }

    const entries: Array<{ filePath: string; size: number; mtimeMs: number }> = [];
    let totalBytes = 0;
    let removedFiles = 0;

    for (const name of names) {
      const entryPath = path.join(/*turbopackIgnore: true*/ rootAbs, name);
      try {
        const st = await stat(/*turbopackIgnore: true*/ entryPath);
        if (!st.isFile()) continue;
        if (name.endsWith(".tmp")) {
          if (nowMs - st.mtimeMs >= ABANDONED_TMP_MAX_AGE_MS) {
            try {
              await unlink(/*turbopackIgnore: true*/ entryPath);
              removedFiles += 1;
            } catch {
              // 忽略并发清理竞争。
            }
          }
          continue;
        }
        entries.push({ filePath: entryPath, size: st.size, mtimeMs: st.mtimeMs });
        totalBytes += st.size;
      } catch {
        // 文件可能已被并发删除。
      }
    }

    const hasForcedFree =
      options?.freeAtLeastBytes !== undefined && options.freeAtLeastBytes > 0;
    const targetBytes = hasForcedFree
      ? Math.max(0, totalBytes - options.freeAtLeastBytes!)
      : Math.floor(maxBytes * EVICT_HIGH_WATER_RATIO);
    const shouldEvict = hasForcedFree ? totalBytes > targetBytes : totalBytes > maxBytes;
    if (!shouldEvict) {
      return { removedFiles, remainingBytes: totalBytes };
    }

    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      if (totalBytes <= targetBytes) break;
      try {
        await unlink(/*turbopackIgnore: true*/ entry.filePath);
        totalBytes -= entry.size;
        removedFiles += 1;
      } catch {
        // 忽略并发删除。
      }
    }
    return { removedFiles, remainingBytes: totalBytes };
  } finally {
    activeEvictionDirs.delete(rootAbs);
  }
}
