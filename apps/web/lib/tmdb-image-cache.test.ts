import { mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_IMAGE_CACHE_DIR_NAME,
  DEFAULT_IMAGE_CACHE_MAX_BYTES,
  detectImageContentType,
  evictDiskCacheIfNeeded,
  mapSizeForTmdbProxy,
  NotFoundCooldownCache,
  readBoundedResponseBytes,
  readDiskCachedImage,
  resolveImageCacheDir,
  resolveImageCacheMaxBytes,
  writeDiskCachedImage,
} from "./tmdb-image-cache";

const SHORT_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const SHORT_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBP_HEADER = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

const tempDirs: string[] = [];

async function makeTempCacheDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mediary-tmdb-cache-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("tmdb-image-cache", () => {
  it("sniffs JPEG, PNG, and WebP magic bytes while rejecting HTML/SVG/empty payloads", () => {
    expect(detectImageContentType(SHORT_JPEG)).toBe("image/jpeg");
    expect(detectImageContentType(new Uint8Array([0xff, 0xd8, 0xff]))).toBe("image/jpeg");
    expect(detectImageContentType(SHORT_PNG)).toBe("image/png");
    expect(detectImageContentType(WEBP_HEADER)).toBe("image/webp");

    expect(detectImageContentType(new Uint8Array())).toBeNull();
    expect(detectImageContentType(new TextEncoder().encode("<html>blocked</html>"))).toBeNull();
    expect(detectImageContentType(new TextEncoder().encode("<svg></svg>"))).toBeNull();
    expect(
      detectImageContentType(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00])),
    ).toBeNull();
  });

  it("reads bounded response streams and cancels streams exceeding maxBytes even without Content-Length", async () => {
    const okStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5]));
        controller.close();
      },
    });
    const okBytes = await readBoundedResponseBytes(new Response(okStream), 10);
    expect(okBytes).toEqual(new Uint8Array([1, 2, 3, 4, 5]));

    let cancelled = false;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        cancelled = true;
      },
    });
    const rejectedStream = await readBoundedResponseBytes(new Response(oversizedStream), 100);
    expect(rejectedStream).toBeNull();
    expect(cancelled).toBe(true);

    const declaredTooLarge = await readBoundedResponseBytes(
      new Response(SHORT_JPEG, { headers: { "Content-Length": "999" } }),
      100,
    );
    expect(declaredTooLarge).toBeNull();

    const emptyRes = await readBoundedResponseBytes(new Response(new Uint8Array()), 100);
    expect(emptyRes).toBeNull();
  });

  it("resolves disk cache directory and byte cap with safe fallbacks", () => {
    expect(
      resolveImageCacheDir({
        MEDIA_TRACK_IMAGE_CACHE_DIR: "/custom/img-cache",
        MEDIA_TRACK_DATA_DIR: "/data",
      }),
    ).toBe(path.resolve("/custom/img-cache"));

    expect(resolveImageCacheDir({ MEDIA_TRACK_DATA_DIR: "/data/mediary" })).toBe(
      path.resolve("/data/mediary", "image-cache"),
    );

    expect(resolveImageCacheDir({})).toBe(path.join(os.tmpdir(), DEFAULT_IMAGE_CACHE_DIR_NAME));

    expect(resolveImageCacheMaxBytes({})).toBe(DEFAULT_IMAGE_CACHE_MAX_BYTES);
    expect(resolveImageCacheMaxBytes({ MEDIA_TRACK_IMAGE_CACHE_MAX_MB: "invalid" })).toBe(
      DEFAULT_IMAGE_CACHE_MAX_BYTES,
    );
    expect(resolveImageCacheMaxBytes({ MEDIA_TRACK_IMAGE_CACHE_MAX_MB: "0" })).toBe(
      DEFAULT_IMAGE_CACHE_MAX_BYTES,
    );
    expect(resolveImageCacheMaxBytes({ MEDIA_TRACK_IMAGE_CACHE_MAX_MB: "8" })).toBe(
      32 * 1024 * 1024,
    );
    expect(resolveImageCacheMaxBytes({ MEDIA_TRACK_IMAGE_CACHE_MAX_MB: "256" })).toBe(
      256 * 1024 * 1024,
    );
  });

  it("maps Web image sizes onto tmdb-proxy allowlist", () => {
    expect(mapSizeForTmdbProxy("w92")).toBe("w154");
    expect(mapSizeForTmdbProxy("w154")).toBe("w154");
    expect(mapSizeForTmdbProxy("w185")).toBe("w185");
    expect(mapSizeForTmdbProxy("w342")).toBe("w342");
    expect(mapSizeForTmdbProxy("w500")).toBe("w500");
    expect(mapSizeForTmdbProxy("w780")).toBe("w1280");
    expect(mapSizeForTmdbProxy("w1280")).toBe("w1280");
    expect(mapSizeForTmdbProxy("original")).toBe("w1280");
  });

  it("tracks 404 negative cache entries with TTL expiration and bounded size", () => {
    const cache = new NotFoundCooldownCache({ cooldownMs: 5000, maxEntries: 2 });
    cache.record("w342/a.jpg", 1000);
    cache.record("w342/b.jpg", 1000);
    expect(cache.has("w342/a.jpg", 5999)).toBe(true);
    expect(cache.has("w342/a.jpg", 6000)).toBe(false);
    expect(cache.size).toBe(1);

    cache.record("w342/a.jpg", 7000);
    cache.record("w342/c.jpg", 7000);
    // cap=2 时插入新键会挤出最旧条目 b.jpg。
    expect(cache.has("w342/b.jpg", 7000)).toBe(false);
    expect(cache.has("w342/a.jpg", 7000)).toBe(true);
    expect(cache.has("w342/c.jpg", 7000)).toBe(true);
  });

  it("self-heals corrupt disk cache files and updates stale mtime on read", async () => {
    const dir = await makeTempCacheDir();
    const corruptPath = path.join(dir, "w342__bad.jpg.cache");
    const header = Buffer.allocUnsafe(4);
    const meta = Buffer.from(JSON.stringify({ contentType: "image/jpeg" }), "utf8");
    header.writeUInt32BE(meta.byteLength, 0);
    await writeFile(
      corruptPath,
      Buffer.concat([header, meta, Buffer.from("<html>not an image</html>", "utf8")]),
    );

    const corruptHit = await readDiskCachedImage("w342", "bad.jpg", { dirPath: dir });
    expect(corruptHit).toBeNull();
    const afterCorrupt = await readdir(dir);
    expect(afterCorrupt).not.toContain("w342__bad.jpg.cache");

    const nowMs = 1_700_000_000_000;
    await writeDiskCachedImage(
      "w342",
      "good.png",
      { bytes: SHORT_PNG, contentType: "image/png" },
      { dirPath: dir },
    );
    const goodPath = path.join(dir, "w342__good.png.cache");
    const staleDate = new Date(nowMs - 2 * 60 * 60 * 1000);
    await utimes(goodPath, staleDate, staleDate);

    const hit = await readDiskCachedImage("w342", "good.png", {
      dirPath: dir,
      now: () => nowMs,
    });
    expect(hit).toEqual({ bytes: SHORT_PNG, contentType: "image/png" });

    // 触发了 1 小时防抖后的异步 utimes 刷新。
    await new Promise((resolve) => setTimeout(resolve, 25));
    const refreshedStat = await stat(goodPath);
    expect(Math.round(refreshedStat.mtimeMs)).toBeGreaterThan(staleDate.getTime());
  });

  it("evicts oldest cached files down to 85% watermark and sweeps stale tmp files", async () => {
    const dir = await makeTempCacheDir();
    const bigJpeg = new Uint8Array(600);
    bigJpeg.set(SHORT_JPEG, 0);

    await writeDiskCachedImage(
      "w342",
      "old.jpg",
      { bytes: bigJpeg, contentType: "image/jpeg" },
      { dirPath: dir, evictEveryWrites: 99 },
    );
    await writeDiskCachedImage(
      "w342",
      "mid.jpg",
      { bytes: bigJpeg, contentType: "image/jpeg" },
      { dirPath: dir, evictEveryWrites: 99 },
    );
    await writeDiskCachedImage(
      "w342",
      "new.jpg",
      { bytes: bigJpeg, contentType: "image/jpeg" },
      { dirPath: dir, evictEveryWrites: 99 },
    );

    const staleTmpPath = path.join(dir, "w342__stale.jpg.cache.123.tmp");
    await writeFile(staleTmpPath, Buffer.from("partial"));

    const nowMs = 1_800_000_000_000;
    await utimes(path.join(dir, "w342__old.jpg.cache"), new Date(nowMs - 30_000), new Date(nowMs - 30_000));
    await utimes(path.join(dir, "w342__mid.jpg.cache"), new Date(nowMs - 20_000), new Date(nowMs - 20_000));
    await utimes(path.join(dir, "w342__new.jpg.cache"), new Date(nowMs - 10_000), new Date(nowMs - 10_000));
    await utimes(staleTmpPath, new Date(nowMs - 10 * 60 * 1000), new Date(nowMs - 10 * 60 * 1000));

    // 每个缓存文件约 633B，3 个共 ~1899B；设上限 1500B（85% 为 1275B），至少淘汰 1 个最旧文件 + 1 个 stale tmp。
    const result = await evictDiskCacheIfNeeded({
      dirPath: dir,
      maxBytes: 1500,
      now: () => nowMs,
    });
    expect(result.removedFiles).toBeGreaterThanOrEqual(2);
    expect(result.remainingBytes).toBeLessThanOrEqual(1500 * 0.85);

    const remaining = await readdir(dir);
    expect(remaining).not.toContain("w342__old.jpg.cache");
    expect(remaining).not.toContain("w342__stale.jpg.cache.123.tmp");
    expect(remaining).toContain("w342__new.jpg.cache");
  });
});
