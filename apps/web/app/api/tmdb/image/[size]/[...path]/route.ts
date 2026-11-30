import type { NextRequest } from "next/server";
import type { TmdbAccess } from "@media-track/workflow";
import {
  isAllowedTmdbImageSize,
  isValidTmdbImageFilename,
  type TmdbImageSize,
} from "../../../../../../lib/tmdb-image";
import {
  type CachedTmdbImage,
  detectImageContentType,
  mapSizeForTmdbProxy,
  MAX_TMDB_IMAGE_BYTES,
  NotFoundCooldownCache,
  readBoundedResponseBytes,
  readDiskCachedImage,
  writeDiskCachedImage,
} from "../../../../../../lib/tmdb-image-cache";
import {
  getAccountScopedSettings,
  getCurrentAccountId,
  getTmdbAccesses,
} from "../../../../../../lib/workflow-runtime";

const TMDB_DIRECT_API_BASE_URL = "https://api.themoviedb.org/3";
const TMDB_DIRECT_IMAGE_ORIGIN = "https://image.tmdb.org";

const DIRECT_TIMEOUT_MS = 4500;
const PROXY_TIMEOUT_MS = 8000;
const DIRECT_COOLDOWN_MS = 5 * 60 * 1000;

const MAX_MEMORY_CACHE_ENTRIES = 128;
const MAX_MEMORY_CACHE_BYTES = 24 * 1024 * 1024;

type UpstreamFetchResult =
  | { ok: true; image: CachedTmdbImage }
  | { ok: false; status: 404 | 502 };

type SingleUrlFetchResult =
  | { kind: "ok"; image: CachedTmdbImage }
  | { kind: "not_found" }
  | { kind: "rejected" }
  | { kind: "error" };

type RouteContext = {
  params: Promise<{ size: string; path: string[] }>;
};

const memoryCache = new Map<string, CachedTmdbImage>();
let memoryCacheBytes = 0;
let directCooldownUntil = 0;
const notFoundCache = new NotFoundCooldownCache();
const inFlightRequests = new Map<string, Promise<UpstreamFetchResult>>();

function getMemoryCachedImage(key: string): CachedTmdbImage | null {
  const hit = memoryCache.get(key);
  if (!hit) return null;
  memoryCache.delete(key);
  memoryCache.set(key, hit);
  return hit;
}

function setMemoryCachedImage(key: string, image: CachedTmdbImage): void {
  const size = image.bytes.byteLength;
  if (size === 0 || size > MAX_TMDB_IMAGE_BYTES || size > MAX_MEMORY_CACHE_BYTES) {
    return;
  }
  const existing = memoryCache.get(key);
  if (existing) {
    memoryCacheBytes -= existing.bytes.byteLength;
    memoryCache.delete(key);
  }
  while (
    memoryCache.size > 0 &&
    (memoryCache.size >= MAX_MEMORY_CACHE_ENTRIES || memoryCacheBytes + size > MAX_MEMORY_CACHE_BYTES)
  ) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = memoryCache.get(oldestKey);
    memoryCache.delete(oldestKey);
    if (oldest) {
      memoryCacheBytes -= oldest.bytes.byteLength;
    }
  }
  memoryCache.set(key, image);
  memoryCacheBytes += size;
}

async function fetchImageFromUrl(
  url: string,
  timeoutMs: number,
): Promise<SingleUrlFetchResult> {
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: "not_found" };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: "error" };
    }

    const headerType = response.headers.get("content-type")?.trim().toLowerCase() ?? "";
    if (headerType.startsWith("image/svg")) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: "error" };
    }
    const isDeclaredImage = headerType.startsWith("image/");
    if (
      headerType !== "" &&
      !isDeclaredImage &&
      !headerType.startsWith("application/octet-stream")
    ) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: "error" };
    }

    const bytes = await readBoundedResponseBytes(response, MAX_TMDB_IMAGE_BYTES);
    if (!bytes) {
      // 区分单图体积超限与链路不可达，避免一张超大背景图误伤全局直连冷却。
      return isDeclaredImage ? { kind: "rejected" } : { kind: "error" };
    }

    const detectedType = detectImageContentType(bytes);
    if (!detectedType) {
      // 拒绝伪装成图片 Content-Type 的 HTML 劫持页或损坏内容，触发降级冷却与回退。
      return { kind: "error" };
    }

    return {
      kind: "ok",
      image: { bytes, contentType: detectedType },
    };
  } catch {
    return { kind: "error" };
  }
}

async function resolveProxyBaseUrls(): Promise<string[]> {
  let accesses: Array<TmdbAccess & { type?: string }> = [];
  try {
    const accountId = await getCurrentAccountId();
    accesses = await getTmdbAccesses(getAccountScopedSettings(accountId));
  } catch {
    try {
      accesses = await getTmdbAccesses({ getSetting: async () => null });
    } catch {
      accesses = [];
    }
  }

  const seen = new Set<string>();
  const proxyBases: string[] = [];
  for (const access of accesses) {
    if (!access || typeof access.baseURL !== "string") continue;
    const trimmed = access.baseURL.trim().replace(/\/+$/, "");
    if (!trimmed) continue;
    const isProxy =
      access.type !== undefined
        ? access.type === "proxy"
        : access.readToken === undefined && trimmed !== TMDB_DIRECT_API_BASE_URL;
    if (!isProxy || seen.has(trimmed)) continue;
    seen.add(trimmed);
    proxyBases.push(trimmed);
  }
  return proxyBases;
}

function buildCustomImageUrl(baseUrl: string, size: TmdbImageSize, filename: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  if (normalized.endsWith("/t/p")) {
    return `${normalized}/${size}/${filename}`;
  }
  return `${normalized}/t/p/${size}/${filename}`;
}

async function loadImageFromDiskOrUpstream(
  size: TmdbImageSize,
  filename: string,
  cacheKey: string,
): Promise<UpstreamFetchResult> {
  const diskHit = await readDiskCachedImage(size, filename);
  if (diskHit) {
    setMemoryCachedImage(cacheKey, diskHit);
    return { ok: true, image: diskHit };
  }

  if (notFoundCache.has(cacheKey)) {
    return { ok: false, status: 404 };
  }

  let sawNotFound = false;
  let sawDirectOrCustomError = false;
  const customBase = process.env.TMDB_IMAGE_BASE_URL?.trim();

  if (customBase) {
    const customResult = await fetchImageFromUrl(
      buildCustomImageUrl(customBase, size, filename),
      DIRECT_TIMEOUT_MS,
    );
    if (customResult.kind === "ok") {
      setMemoryCachedImage(cacheKey, customResult.image);
      await writeDiskCachedImage(size, filename, customResult.image);
      return { ok: true, image: customResult.image };
    }
    if (customResult.kind === "rejected") {
      return { ok: false, status: 502 };
    }
    if (customResult.kind === "not_found") {
      sawNotFound = true;
    } else {
      sawDirectOrCustomError = true;
    }
  } else if (Date.now() >= directCooldownUntil) {
    const directResult = await fetchImageFromUrl(
      `${TMDB_DIRECT_IMAGE_ORIGIN}/t/p/${size}/${filename}`,
      DIRECT_TIMEOUT_MS,
    );
    if (directResult.kind === "ok") {
      directCooldownUntil = 0;
      setMemoryCachedImage(cacheKey, directResult.image);
      await writeDiskCachedImage(size, filename, directResult.image);
      return { ok: true, image: directResult.image };
    }
    if (directResult.kind === "not_found") {
      notFoundCache.record(cacheKey);
      return { ok: false, status: 404 };
    }
    if (directResult.kind === "rejected") {
      return { ok: false, status: 502 };
    }
    // 直连超时、网络错误、5xx 或被劫持返回非图片响应时进入 5 分钟进程级冷却。
    sawDirectOrCustomError = true;
    directCooldownUntil = Date.now() + DIRECT_COOLDOWN_MS;
  }

  const proxyBases = await resolveProxyBaseUrls();
  const proxySize = mapSizeForTmdbProxy(size);
  for (const proxyBase of proxyBases) {
    const proxyResult = await fetchImageFromUrl(
      `${proxyBase}/img/t/p/${proxySize}/${filename}`,
      PROXY_TIMEOUT_MS,
    );
    if (proxyResult.kind === "ok") {
      setMemoryCachedImage(cacheKey, proxyResult.image);
      await writeDiskCachedImage(size, filename, proxyResult.image);
      return { ok: true, image: proxyResult.image };
    }
    if (proxyResult.kind === "rejected") {
      return { ok: false, status: 502 };
    }
    if (proxyResult.kind === "not_found") {
      sawNotFound = true;
    }
  }

  if (sawNotFound && !sawDirectOrCustomError) {
    notFoundCache.record(cacheKey);
    return { ok: false, status: 404 };
  }
  return { ok: false, status: 502 };
}

function buildImageResponse(image: CachedTmdbImage): Response {
  const body = new Uint8Array(image.bytes.byteLength);
  body.set(image.bytes);
  return new Response(body.buffer, {
    status: 200,
    headers: {
      "Content-Type": image.contentType,
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function GET(_request: NextRequest, context: RouteContext): Promise<Response> {
  const { size, path: pathSegments } = await context.params;
  if (!isAllowedTmdbImageSize(size)) {
    return new Response("Invalid image size", {
      status: 400,
      headers: { "Cache-Control": "no-store" },
    });
  }
  if (!Array.isArray(pathSegments) || pathSegments.length !== 1) {
    return new Response("Invalid image path", {
      status: 400,
      headers: { "Cache-Control": "no-store" },
    });
  }
  const filename = pathSegments[0];
  if (typeof filename !== "string" || !isValidTmdbImageFilename(filename)) {
    return new Response("Invalid image filename", {
      status: 400,
      headers: { "Cache-Control": "no-store" },
    });
  }

  const cacheKey = `${size}/${filename}`;
  const memoryHit = getMemoryCachedImage(cacheKey);
  if (memoryHit) {
    return buildImageResponse(memoryHit);
  }

  let loader = inFlightRequests.get(cacheKey);
  if (!loader) {
    loader = loadImageFromDiskOrUpstream(size, filename, cacheKey).finally(() => {
      inFlightRequests.delete(cacheKey);
    });
    inFlightRequests.set(cacheKey, loader);
  }

  const result = await loader;
  if (!result.ok) {
    return new Response(result.status === 404 ? "Image not found" : "Image upstream unavailable", {
      status: result.status,
      headers: { "Cache-Control": "no-store" },
    });
  }
  return buildImageResponse(result.image);
}
