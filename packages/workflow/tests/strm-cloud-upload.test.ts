import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CloudUploadSyncQueue,
  isUploadableScrapedFile,
  resolveCloudUploadRemotePath,
} from "../src/strm/cloud-upload-sync.js";
import type {
  StrmEngineMapping,
  StrmEntryCloudUploadStatus,
  StrmLogEvent,
} from "../src/strm/engine-ports.js";

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function createMapping(uploadScrapedToCloud: boolean): StrmEngineMapping {
  return {
    id: "m1",
    accountId: "acct_default",
    connectedStorageId: "s1",
    storageLabel: "115网盘",
    remoteRootId: "0",
    remoteRootPath: "/Movies",
    openlistPath: "/115/Movies",
    localSubpath: "Movies",
    mediaKind: "movie",
    copySubtitles: false,
    uploadScrapedToCloud,
    enabled: true,
  };
}

describe("strm/cloud-upload-sync", () => {
  it("skips completely when mapping.uploadScrapedToCloud is false", async () => {
    const root = await createTempDir("xunying-upload-off-");
    let calls = 0;
    const queue = new CloudUploadSyncQueue({
      strmRoot: root,
      openlist: {
        async uploadFile() {
          calls += 1;
        },
      },
      sleepFn: async () => {},
    });

    const res = await queue.uploadBatch({
      accountId: "acct_default",
      entryId: "e1",
      mapping: createMapping(false),
      localFiles: ["Movies/Dune/movie.nfo", "Movies/Dune/poster.jpg"],
    });

    expect(res.skipped).toBe(true);
    expect(res.reason).toBe("disabled");
    expect(calls).toBe(0);
    expect(
      queue.enqueueNonBlocking({
        accountId: "acct_default",
        mapping: createMapping(false),
        localFiles: ["Movies/Dune/movie.nfo"],
      }),
    ).toBe(false);
  });

  it("uploads NFO and artwork serially with configured throttle interval and updates store status", async () => {
    const root = await createTempDir("xunying-upload-on-");
    const movieDir = path.join(root, "Movies", "Dune (2024)");
    await fs.mkdir(movieDir, { recursive: true });
    const nfoPath = path.join(movieDir, "movie.nfo");
    const posterPath = path.join(movieDir, "poster.jpg");
    const logoPath = path.join(movieDir, "clearlogo.png");
    const strmPath = path.join(movieDir, "Dune.strm");
    await fs.writeFile(nfoPath, "<movie><title>沙丘2</title></movie>", "utf8");
    await fs.writeFile(posterPath, new Uint8Array([0xff, 0xd8, 0xff]));
    await fs.writeFile(logoPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    await fs.writeFile(strmPath, "http://openlist:5244/d/115/Movies/Dune.mkv", "utf8");

    const uploadedCalls: Array<{ remotePath: string; contentType: string | undefined }> = [];
    const sleepCalls: number[] = [];
    const statusHistory: StrmEntryCloudUploadStatus[] = [];
    let inFlight = 0;
    let maxConcurrency = 0;

    const queue = new CloudUploadSyncQueue({
      strmRoot: root,
      intervalMs: 350,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      store: {
        async updateEntryCloudUploadStatus(_accountId, _entryId, status) {
          statusHistory.push(status);
        },
      },
      openlist: {
        async uploadFile(remotePath, _content, opts) {
          inFlight += 1;
          maxConcurrency = Math.max(maxConcurrency, inFlight);
          await Promise.resolve();
          uploadedCalls.push({ remotePath, contentType: opts?.contentType });
          inFlight -= 1;
        },
      },
    });

    // 传入包含 .strm 的清单，应自动忽略 .strm 只传 nfo + 图片
    const res = await queue.uploadBatch({
      accountId: "acct_default",
      entryId: "entry_1",
      mapping: createMapping(true),
      localFiles: [nfoPath, posterPath, logoPath, strmPath],
    });

    expect(res.skipped).toBe(false);
    expect(res.failed).toEqual([]);
    expect(res.uploaded).toHaveLength(3);
    expect(maxConcurrency).toBe(1);
    expect(sleepCalls).toEqual([350, 350]);
    expect(uploadedCalls).toEqual([
      {
        remotePath: "/115/Movies/Dune (2024)/movie.nfo",
        contentType: "application/xml; charset=utf-8",
      },
      {
        remotePath: "/115/Movies/Dune (2024)/poster.jpg",
        contentType: "image/jpeg",
      },
      {
        remotePath: "/115/Movies/Dune (2024)/clearlogo.png",
        contentType: "image/png",
      },
    ]);
    expect(statusHistory).toEqual(["pending", "done"]);
  });

  it("isolates individual upload failures without throwing or blocking remaining files", async () => {
    const root = await createTempDir("xunying-upload-fail-");
    const movieDir = path.join(root, "Movies", "Dune");
    await fs.mkdir(movieDir, { recursive: true });
    const nfoPath = path.join(movieDir, "movie.nfo");
    const posterPath = path.join(movieDir, "poster.jpg");
    await fs.writeFile(nfoPath, "<movie/>", "utf8");
    await fs.writeFile(posterPath, "jpg-data", "utf8");

    const logs: StrmLogEvent[] = [];
    const statuses: StrmEntryCloudUploadStatus[] = [];

    const queue = new CloudUploadSyncQueue({
      strmRoot: root,
      intervalMs: 10,
      sleepFn: async () => {},
      logger: { log: (e) => logs.push(e) },
      store: {
        async updateEntryCloudUploadStatus(_accountId, _entryId, status) {
          statuses.push(status);
        },
      },
      openlist: {
        async uploadFile(remotePath) {
          if (remotePath.endsWith("movie.nfo")) {
            throw new Error("OpenList 429 rate limited");
          }
        },
      },
    });

    const res = await queue.uploadBatch({
      accountId: "acct_default",
      entryId: "entry_2",
      mapping: createMapping(true),
      localFiles: [nfoPath, posterPath],
    });

    expect(res.failed).toHaveLength(1);
    expect(res.failed[0]?.error).toContain("429");
    expect(res.uploaded).toHaveLength(1);
    expect(res.uploaded[0]?.remotePath).toBe("/115/Movies/Dune/poster.jpg");
    expect(statuses).toEqual(["pending", "failed"]);
    expect(logs.some((l) => l.level === "warn" && l.message.includes("不影响本地生效"))).toBe(true);
  });

  it("supports non-blocking background enqueue + drain and validates path boundaries", async () => {
    const root = await createTempDir("xunying-upload-bg-");
    const movieDir = path.join(root, "Movies", "FilmA");
    await fs.mkdir(movieDir, { recursive: true });
    const nfoPath = path.join(movieDir, "movie.nfo");
    await fs.writeFile(nfoPath, "<movie/>", "utf8");

    const uploaded: string[] = [];
    const queue = new CloudUploadSyncQueue({
      strmRoot: root,
      intervalMs: 0,
      sleepFn: async () => {},
      openlist: {
        async uploadFile(remotePath) {
          uploaded.push(remotePath);
        },
      },
    });

    const accepted = queue.enqueueNonBlocking({
      accountId: "acct_default",
      mapping: createMapping(true),
      localFiles: [nfoPath],
    });
    expect(accepted).toBe(true);
    await queue.drain();
    expect(uploaded).toEqual(["/115/Movies/FilmA/movie.nfo"]);

    expect(isUploadableScrapedFile("poster.webp")).toBe(true);
    expect(isUploadableScrapedFile("video.strm")).toBe(false);
    expect(() =>
      resolveCloudUploadRemotePath({
        strmRoot: root,
        mapping: createMapping(true),
        localFilePath: "../outside/movie.nfo",
      }),
    ).toThrow();
  });

  it("throttles across consecutive queued jobs and interrupts pending sleep on stop()", async () => {
    const root = await createTempDir("xunying-upload-stop-");
    const movieDir = path.join(root, "Movies", "FilmStop");
    await fs.mkdir(movieDir, { recursive: true });
    const f1 = path.join(movieDir, "movie.nfo");
    const f2 = path.join(movieDir, "poster.jpg");
    await fs.writeFile(f1, "<movie/>", "utf8");
    await fs.writeFile(f2, "img", "utf8");

    const sleepCalls: number[] = [];
    const uploaded: string[] = [];
    const queue = new CloudUploadSyncQueue({
      strmRoot: root,
      intervalMs: 350,
      sleepFn: async (ms, signal) => {
        sleepCalls.push(ms);
        if (!signal?.aborted) {
          queue.stop();
        }
      },
      openlist: {
        async uploadFile(remotePath) {
          uploaded.push(remotePath);
        },
      },
    });

    queue.enqueueNonBlocking({
      accountId: "acct_default",
      mapping: createMapping(true),
      localFiles: [f1],
    });
    queue.enqueueNonBlocking({
      accountId: "acct_default",
      mapping: createMapping(true),
      localFiles: [f2],
    });

    await queue.drain();
    // 第一个任务上传后，进入第二个任务前触发 350ms 间隔并在 stop() 后立刻中断不上传第二个文件
    expect(uploaded).toEqual(["/115/Movies/FilmStop/movie.nfo"]);
    expect(sleepCalls).toEqual([350]);
  });
});
