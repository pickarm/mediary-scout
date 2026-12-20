import fs from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_CLOUD_UPLOAD_INTERVAL_MS,
  type StrmEngineMapping,
  type StrmLoggerPort,
  type StrmOpenListPort,
  type StrmStorePort,
} from "./engine-ports.js";
import {
  joinOpenListPath,
  resolveSafeStrmPath,
  toRelativePosixPath,
} from "./url-builder.js";

const UPLOADABLE_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".nfo": "application/xml; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

export function isUploadableScrapedFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return Object.prototype.hasOwnProperty.call(UPLOADABLE_CONTENT_TYPES, ext);
}

export function resolveScrapedFileContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return UPLOADABLE_CONTENT_TYPES[ext] ?? "application/octet-stream";
}

/** 默认单文件回传体积上限（50MB，防异常大文件导致内存溢出）。 */
export const DEFAULT_CLOUD_UPLOAD_MAX_FILE_BYTES = 50 * 1024 * 1024;

function resolveCloudUploadPaths(input: {
  strmRoot: string;
  mapping: Pick<StrmEngineMapping, "localSubpath" | "openlistPath">;
  localFilePath: string;
}): { safeLocalAbs: string; remotePath: string } {
  const resolvedRoot = path.resolve(input.strmRoot);
  const mappingRootAbs = resolveSafeStrmPath(resolvedRoot, input.mapping.localSubpath);
  const safeLocalAbs = path.isAbsolute(input.localFilePath)
    ? resolveSafeStrmPath(resolvedRoot, toRelativePosixPath(resolvedRoot, input.localFilePath))
    : resolveSafeStrmPath(resolvedRoot, input.localFilePath);

  const relInsideMapping = toRelativePosixPath(mappingRootAbs, safeLocalAbs);
  if (!relInsideMapping) {
    throw new Error(`待回传路径不能直接指向映射根目录：${input.localFilePath}`);
  }
  return {
    safeLocalAbs,
    remotePath: joinOpenListPath(input.mapping.openlistPath, relInsideMapping),
  };
}

/**
 * 将本地刮削产物路径映射为对应的云端 OpenList 目标路径。
 * 强校验文件必须位于 `strmRoot` 与该映射的 `localSubpath` 之内。
 */
export function resolveCloudUploadRemotePath(input: {
  strmRoot: string;
  mapping: Pick<StrmEngineMapping, "localSubpath" | "openlistPath">;
  localFilePath: string;
}): string {
  return resolveCloudUploadPaths(input).remotePath;
}

export interface CloudUploadJobItem {
  accountId: string;
  entryId?: string | null;
  mapping: StrmEngineMapping;
  localFiles: readonly string[];
}

export interface CloudUploadFailure {
  localFilePath: string;
  remotePath?: string;
  error: string;
}

export interface CloudUploadBatchResult {
  skipped: boolean;
  reason?: "disabled" | "no_uploadable_files" | "aborted";
  uploaded: Array<{ localFilePath: string; remotePath: string }>;
  failed: CloudUploadFailure[];
}

export interface CloudUploadSyncQueueOptions {
  strmRoot: string;
  openlist: Pick<StrmOpenListPort, "uploadFile">;
  store?: Pick<StrmStorePort, "updateEntryCloudUploadStatus">;
  logger?: StrmLoggerPort;
  /** 每个文件上传之间的节流间隔（毫秒），默认 350ms。 */
  intervalMs?: number;
  /** 单文件最大允许回传字节数，默认 50MB。 */
  maxFileBytes?: number;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * 可选经 OpenList 后台低速限流回传 NFO 与图片至云端队列：
 * - 仅当映射 `uploadScrapedToCloud === true` 时才执行；
 * - 严格串行（并发度 1），文件间按 `intervalMs`（默认 350ms）限速；
 * - 单文件失败仅记录日志与状态，绝不抛出阻断本地生效与 Emby 刷新。
 */
export class CloudUploadSyncQueue {
  private readonly strmRoot: string;
  private readonly openlist: Pick<StrmOpenListPort, "uploadFile">;
  private readonly store: Pick<StrmStorePort, "updateEntryCloudUploadStatus"> | undefined;
  private readonly logger: StrmLoggerPort | undefined;
  private readonly intervalMs: number;
  private readonly maxFileBytes: number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  private readonly pendingQueue: CloudUploadJobItem[] = [];
  private activeDrainPromise: Promise<void> | null = null;
  private readonly stopController = new AbortController();
  private stopped = false;

  constructor(options: CloudUploadSyncQueueOptions) {
    this.strmRoot = path.resolve(options.strmRoot);
    this.openlist = options.openlist;
    this.store = options.store;
    this.logger = options.logger;
    this.intervalMs =
      options.intervalMs !== undefined && options.intervalMs >= 0
        ? options.intervalMs
        : DEFAULT_CLOUD_UPLOAD_INTERVAL_MS;
    this.maxFileBytes =
      options.maxFileBytes !== undefined && options.maxFileBytes > 0
        ? options.maxFileBytes
        : DEFAULT_CLOUD_UPLOAD_MAX_FILE_BYTES;
    this.sleepFn = options.sleepFn ?? defaultSleep;
  }

  private emitLog(
    level: "info" | "success" | "warn" | "error",
    message: string,
    fileName?: string,
  ): void {
    this.logger?.log({
      stage: "sync",
      level,
      message,
      ...(fileName !== undefined ? { fileName } : {}),
    });
  }

  /** 将一批刮削产物加入后台队列，立即返回不阻塞本地落盘与 Emby 刷新。 */
  enqueueNonBlocking(job: CloudUploadJobItem): boolean {
    if (this.stopped || !job.mapping.uploadScrapedToCloud) {
      return false;
    }
    const validFiles = job.localFiles.filter((f) => isUploadableScrapedFile(f));
    if (validFiles.length === 0) {
      return false;
    }
    this.pendingQueue.push({
      ...job,
      localFiles: validFiles,
    });
    if (!this.activeDrainPromise) {
      this.activeDrainPromise = this.drainLoop().finally(() => {
        this.activeDrainPromise = null;
      });
    }
    return true;
  }

  /** 等待当前队列内所有待回传任务串行消费完毕。 */
  async drain(): Promise<void> {
    if (this.activeDrainPromise) {
      await this.activeDrainPromise;
    }
  }

  get pendingJobCount(): number {
    return this.pendingQueue.length;
  }

  stop(): void {
    this.stopped = true;
    this.pendingQueue.length = 0;
    this.stopController.abort();
  }

  private async drainLoop(): Promise<void> {
    let uploadedAtLeastOne = false;
    while (!this.stopped && this.pendingQueue.length > 0) {
      const job = this.pendingQueue.shift()!;
      const res = await this.uploadBatch(job, {
        delayBeforeFirst: uploadedAtLeastOne,
      });
      if (res.uploaded.length > 0 || res.failed.length > 0) {
        uploadedAtLeastOne = true;
      }
    }
  }

  /** 按映射开关与限速规则串行上传一批刮削产物（NFO/图片），绝不向外抛错。 */
  async uploadBatch(
    job: CloudUploadJobItem,
    opts?: { signal?: AbortSignal; delayBeforeFirst?: boolean },
  ): Promise<CloudUploadBatchResult> {
    if (!job.mapping.uploadScrapedToCloud) {
      return { skipped: true, reason: "disabled", uploaded: [], failed: [] };
    }

    const dedupedFiles = [...new Set(job.localFiles)].filter((file) =>
      isUploadableScrapedFile(file),
    );
    if (dedupedFiles.length === 0) {
      return { skipped: true, reason: "no_uploadable_files", uploaded: [], failed: [] };
    }

    if (job.entryId && this.store?.updateEntryCloudUploadStatus) {
      await this.store
        .updateEntryCloudUploadStatus(job.accountId, job.entryId, "pending")
        .catch(() => {});
    }

    const uploaded: Array<{ localFilePath: string; remotePath: string }> = [];
    const failed: CloudUploadFailure[] = [];
    let aborted = false;

    for (let i = 0; i < dedupedFiles.length; i += 1) {
      if (this.stopped || opts?.signal?.aborted) {
        aborted = true;
        break;
      }

      const needsDelay = i > 0 || Boolean(opts?.delayBeforeFirst);
      if (needsDelay && this.intervalMs > 0) {
        const waitSignal = opts?.signal
          ? AbortSignal.any([this.stopController.signal, opts.signal])
          : this.stopController.signal;
        await this.sleepFn(this.intervalMs, waitSignal);
      }

      if (this.stopped || opts?.signal?.aborted) {
        aborted = true;
        break;
      }

      const localFile = dedupedFiles[i]!;
      const fileName = path.basename(localFile);
      let remotePath: string | undefined;

      try {
        const resolved = resolveCloudUploadPaths({
          strmRoot: this.strmRoot,
          mapping: job.mapping,
          localFilePath: localFile,
        });
        remotePath = resolved.remotePath;

        const stat = await fs.stat(resolved.safeLocalAbs);
        if (!stat.isFile()) {
          throw new Error("目标不是普通文件");
        }
        if (stat.size > this.maxFileBytes) {
          throw new Error(`文件体积 ${stat.size} 字节超过回传上限 ${this.maxFileBytes} 字节`);
        }

        const content = await fs.readFile(resolved.safeLocalAbs);
        await this.openlist.uploadFile(remotePath, content, {
          contentType: resolveScrapedFileContentType(resolved.safeLocalAbs),
        });

        uploaded.push({ localFilePath: resolved.safeLocalAbs, remotePath });
        this.emitLog("success", `已回传刮削文件到云端：${remotePath}`, fileName);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failed.push({
          localFilePath: localFile,
          ...(remotePath !== undefined ? { remotePath } : {}),
          error: msg,
        });
        this.emitLog("warn", `云端回传刮削文件失败（不影响本地生效）：${fileName} — ${msg}`, fileName);
      }
    }

    if (job.entryId && this.store?.updateEntryCloudUploadStatus) {
      const nextStatus = failed.length > 0 || aborted ? "failed" : "done";
      await this.store
        .updateEntryCloudUploadStatus(job.accountId, job.entryId, nextStatus)
        .catch(() => {});
    }

    return {
      skipped: false,
      ...(aborted ? { reason: "aborted" as const } : {}),
      uploaded,
      failed,
    };
  }
}
