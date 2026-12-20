import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_DELETE_BATCH_FUSE_COUNT,
  DEFAULT_DELETE_DELAY_SECONDS,
  type StrmCloudDeletePort,
  type StrmEngineDeleteEvent,
  type StrmEngineEntry,
  type StrmEngineMapping,
  type StrmEngineSettings,
  type StrmLoggerPort,
  type StrmOpenListPort,
  type StrmStorePort,
} from "./engine-ports.js";
import {
  cleanupDeletedStrmArtifacts,
  writeFileAtomic,
  writeStrmFileAtomic,
} from "./strm-sync-engine.js";
import {
  buildOpenListStrmUrl,
  hashStrmContent,
  mapEmbyPathToLocalRelPath,
  normalizeOpenListPath,
  resolveSafeStrmPath,
  splitOpenListPath,
  STRM_SENTINEL_FILENAME,
} from "./url-builder.js";

/** 第一层物理防误删保险丝：STRM 根目录挂载暗哨文件名。 */
export { STRM_SENTINEL_FILENAME };

const STRM_SENTINEL_MAGIC = "xunying-strm-mount-sentinel";
const STRM_SENTINEL_VERSION = 1;
const BATCH_FUSE_WINDOW_MS = 5 * 60 * 1000;

export interface StrmMountSentinelPayload {
  magic: typeof STRM_SENTINEL_MAGIC;
  version: typeof STRM_SENTINEL_VERSION;
  instanceId: string;
  createdAt: string;
}

export interface VerifySentinelResult {
  healthy: boolean;
  sentinelPath: string;
  reason?: string;
  payload?: StrmMountSentinelPayload;
}

function isValidSentinelPayload(value: unknown): value is StrmMountSentinelPayload {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    obj["magic"] === STRM_SENTINEL_MAGIC &&
    obj["version"] === STRM_SENTINEL_VERSION &&
    typeof obj["instanceId"] === "string" &&
    obj["instanceId"].trim().length > 0 &&
    typeof obj["createdAt"] === "string" &&
    obj["createdAt"].trim().length > 0
  );
}

/** 确保 STRM 根目录下存在有效的挂载暗哨文件（第一层物理保险丝）。 */
export async function ensureStrmMountSentinel(
  strmRoot: string,
  now: () => Date = () => new Date(),
): Promise<{ sentinelPath: string; created: boolean; payload: StrmMountSentinelPayload }> {
  const resolvedRoot = path.resolve(strmRoot);
  await fs.mkdir(resolvedRoot, { recursive: true });
  const sentinelPath = resolveSafeStrmPath(resolvedRoot, STRM_SENTINEL_FILENAME);

  const existing = await verifyStrmMountSentinel(resolvedRoot);
  if (existing.healthy && existing.payload) {
    return { sentinelPath, created: false, payload: existing.payload };
  }

  const payload: StrmMountSentinelPayload = {
    magic: STRM_SENTINEL_MAGIC,
    version: STRM_SENTINEL_VERSION,
    instanceId: crypto.randomUUID(),
    createdAt: now().toISOString(),
  };
  await writeFileAtomic(sentinelPath, `${JSON.stringify(payload, null, 2)}\n`);
  return { sentinelPath, created: true, payload };
}

/**
 * 校验挂载暗哨是否存在且内容有效。
 * 任何反向云端删片执行前必须通过此检查；一旦宿主机挂载掉落或暗哨不可读，立即全域熔断。
 */
export async function verifyStrmMountSentinel(strmRoot: string): Promise<VerifySentinelResult> {
  const resolvedRoot = path.resolve(strmRoot);
  let sentinelPath: string;
  try {
    sentinelPath = resolveSafeStrmPath(resolvedRoot, STRM_SENTINEL_FILENAME);
  } catch (err) {
    return {
      healthy: false,
      sentinelPath: path.join(resolvedRoot, STRM_SENTINEL_FILENAME),
      reason: err instanceof Error ? err.message : "STRM 根目录路径非法",
    };
  }

  try {
    const rootStat = await fs.stat(resolvedRoot);
    if (!rootStat.isDirectory()) {
      return { healthy: false, sentinelPath, reason: "STRM 根目录不是有效目录" };
    }
  } catch {
    return { healthy: false, sentinelPath, reason: "STRM 根目录不存在或挂载已断开" };
  }

  try {
    const fileStat = await fs.lstat(sentinelPath);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      return { healthy: false, sentinelPath, reason: "挂载暗哨不是普通文件，拒绝放行" };
    }
    const raw = await fs.readFile(sentinelPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isValidSentinelPayload(parsed)) {
      return { healthy: false, sentinelPath, reason: "挂载暗哨内容损坏或格式不匹配" };
    }
    return { healthy: true, sentinelPath, payload: parsed };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return {
        healthy: false,
        sentinelPath,
        reason: `挂载暗哨文件 ${STRM_SENTINEL_FILENAME} 不存在，疑似挂载掉落或目录错配`,
      };
    }
    return {
      healthy: false,
      sentinelPath,
      reason: `读取挂载暗哨失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export interface ParseEmbyDeleteWebhookInput {
  contentType?: string | null;
  rawBody?: string | null;
  formDataField?: string | null;
}

export interface ParsedEmbyDeleteEvent {
  event: "library.deleted" | "item.deleted";
  itemPath: string;
  itemType: string;
  itemName: string;
  seriesName?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  itemId?: string;
  providerIds: Record<string, string>;
}

function extractMultipartDataField(rawBody: string, contentType: string): string | null {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary) {
    // 兜底：从 body 首行 `--xxx` 推断 boundary
    const firstLineMatch = /^--([^\r\n]+)/.exec(rawBody.trimStart());
    const fallbackBoundary = firstLineMatch?.[1]?.trim();
    if (!fallbackBoundary) return null;
    return extractMultipartByBoundary(rawBody, fallbackBoundary);
  }
  return extractMultipartByBoundary(rawBody, boundary);
}

function extractMultipartByBoundary(rawBody: string, boundary: string): string | null {
  const delimiter = `--${boundary}`;
  const sections = rawBody.split(delimiter);
  for (const section of sections) {
    const trimmed = section.trim();
    if (!trimmed || trimmed === "--") continue;
    const headerEndCrlf = section.indexOf("\r\n\r\n");
    const headerEndLf = section.indexOf("\n\n");
    let headerText: string;
    let bodyText: string;
    if (headerEndCrlf !== -1 && (headerEndLf === -1 || headerEndCrlf < headerEndLf)) {
      headerText = section.slice(0, headerEndCrlf);
      bodyText = section.slice(headerEndCrlf + 4);
    } else if (headerEndLf !== -1) {
      headerText = section.slice(0, headerEndLf);
      bodyText = section.slice(headerEndLf + 2);
    } else {
      continue;
    }

    if (/Content-Disposition\s*:[^\r\n]*\bname\s*=\s*(?:"data"|data(?:\s*;|\s*$))/im.test(headerText)) {
      return bodyText.replace(/(?:\r\n|\n)$/, "").trim();
    }
  }
  return null;
}

function extractJsonTextFromWebhookInput(input: ParseEmbyDeleteWebhookInput): string | null {
  if (typeof input.formDataField === "string" && input.formDataField.trim().length > 0) {
    return input.formDataField.trim();
  }

  const rawBody = (input.rawBody ?? "").trim();
  if (!rawBody) return null;

  const contentType = (input.contentType ?? "").toLowerCase();

  if (contentType.includes("multipart/form-data")) {
    return extractMultipartDataField(input.rawBody ?? "", input.contentType ?? "");
  }

  if (contentType.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(rawBody);
    const dataField = params.get("data") ?? params.get("payload");
    return dataField ? dataField.trim() : null;
  }

  if (rawBody.startsWith("{")) {
    return rawBody;
  }

  // 无明确 Content-Type 时的容错识别
  if (/Content-Disposition\s*:[^\r\n]*\bname\s*=\s*(?:"data"|data(?:\s*;|\s*$))/im.test(rawBody)) {
    return extractMultipartDataField(input.rawBody ?? "", input.contentType ?? "");
  }
  if (rawBody.includes("data=")) {
    const params = new URLSearchParams(rawBody);
    const dataField = params.get("data");
    if (dataField) return dataField.trim();
  }

  return null;
}

function readOptionalNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Emby Webhook 删片载荷双格式解析器（吸收 MoviePilot `emby.py`）：
 * 同时兼容纯 `application/json`、`multipart/form-data`（`data` 字段）与 `application/x-www-form-urlencoded`（`data=`）。
 * 仅放行 `library.deleted` 与 `item.deleted` 删片事件，其余事件返回 `null`。
 */
export function parseEmbyDeleteWebhookPayload(
  input: ParseEmbyDeleteWebhookInput,
): ParsedEmbyDeleteEvent | null {
  const jsonText = extractJsonTextFromWebhookInput(input);
  if (!jsonText) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const root = parsed as Record<string, unknown>;
  const rawEvent =
    typeof root["Event"] === "string"
      ? root["Event"]
      : typeof root["event"] === "string"
        ? root["event"]
        : "";
  const normalizedEvent = rawEvent.trim().toLowerCase();
  if (normalizedEvent !== "library.deleted" && normalizedEvent !== "item.deleted") {
    return null;
  }

  const rawItem =
    root["Item"] && typeof root["Item"] === "object"
      ? (root["Item"] as Record<string, unknown>)
      : root["item"] && typeof root["item"] === "object"
        ? (root["item"] as Record<string, unknown>)
        : null;
  if (!rawItem) return null;

  const itemPath =
    typeof rawItem["Path"] === "string"
      ? rawItem["Path"].trim()
      : typeof rawItem["path"] === "string"
        ? rawItem["path"].trim()
        : "";
  if (!itemPath) return null;

  const itemType =
    typeof rawItem["Type"] === "string"
      ? rawItem["Type"].trim()
      : typeof rawItem["type"] === "string"
        ? rawItem["type"].trim()
        : "Unknown";

  const itemName =
    typeof rawItem["Name"] === "string"
      ? rawItem["Name"].trim()
      : typeof rawItem["name"] === "string"
        ? rawItem["name"].trim()
        : "";

  const seriesName =
    typeof rawItem["SeriesName"] === "string" && rawItem["SeriesName"].trim()
      ? rawItem["SeriesName"].trim()
      : undefined;

  const itemId =
    typeof rawItem["Id"] === "string" && rawItem["Id"].trim()
      ? rawItem["Id"].trim()
      : undefined;

  const seasonNumber = readOptionalNumber(rawItem["ParentIndexNumber"]);
  const episodeNumber = readOptionalNumber(rawItem["IndexNumber"]);

  const providerIds: Record<string, string> = {};
  const rawProviderIds = rawItem["ProviderIds"] ?? rawItem["providerIds"];
  if (rawProviderIds && typeof rawProviderIds === "object") {
    for (const [k, v] of Object.entries(rawProviderIds as Record<string, unknown>)) {
      if (v !== null && v !== undefined && String(v).trim() !== "") {
        providerIds[k] = String(v).trim();
      }
    }
  }

  return {
    event: normalizedEvent,
    itemPath,
    itemType,
    itemName,
    ...(seriesName !== undefined ? { seriesName } : {}),
    ...(seasonNumber !== undefined ? { seasonNumber } : {}),
    ...(episodeNumber !== undefined ? { episodeNumber } : {}),
    ...(itemId !== undefined ? { itemId } : {}),
    providerIds,
  };
}

export interface LocalDeleteWatcherOptions {
  strmRoot: string;
  store: StrmStorePort;
  openlist?: Pick<StrmOpenListPort, "removeFiles">;
  cloudDelete?: StrmCloudDeletePort;
  logger?: StrmLoggerPort;
  now?: () => Date;
}

export interface LocalDeleteScanSummary {
  skipped: boolean;
  skipReason?: "mode_off";
  fuseTripped: boolean;
  fuseReason?: string;
  newlyObserved: number;
  canceledAsRename: number;
  canceledAsRestored: number;
  movedToApproval: number;
  deletedCloud: number;
  trippedEvents: number;
  failedDeletes: number;
}

export interface EmbyWebhookHandleResult {
  handled: boolean;
  reason?: string;
  fuseTripped: boolean;
  fuseReason?: string;
  matchedEntries: number;
  events: StrmEngineDeleteEvent[];
}

export interface DeleteActionResult {
  ok: boolean;
  event?: StrmEngineDeleteEvent | null;
  fuseTripped?: boolean;
  error?: string;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

function decodeUrlPathSafely(urlOrPath: string): string {
  try {
    const parsed = new URL(urlOrPath);
    return parsed.pathname
      .split("/")
      .map((seg) => {
        try {
          return decodeURIComponent(seg);
        } catch {
          return seg;
        }
      })
      .join("/");
  } catch {
    try {
      return decodeURIComponent(urlOrPath);
    } catch {
      return urlOrPath;
    }
  }
}

function strmContentPointsToOpenListPath(strmContent: string, expectedOpenListPath: string): boolean {
  const trimmed = strmContent.trim();
  if (!trimmed) return false;
  const normExpected = normalizeOpenListPath(expectedOpenListPath);
  const decodedPath = decodeUrlPathSafely(trimmed).replace(/\\/g, "/").replace(/\/+/g, "/");
  return decodedPath === normExpected || decodedPath.endsWith(normExpected);
}

function formatEntryMediaTitle(entry: StrmEngineEntry): string {
  if (entry.title) {
    if (entry.seasonNumber !== null && entry.seasonNumber !== undefined && entry.episodeCodes?.length) {
      return `${entry.title} S${String(entry.seasonNumber).padStart(2, "0")}${entry.episodeCodes.join("-")}`;
    }
    return entry.year ? `${entry.title} (${entry.year})` : entry.title;
  }
  return path.basename(entry.localStrmPath);
}

/**
 * Emby / 本地删片反向联动删除云端原文件引擎（含三层物理防误删保险丝）：
 * - 第一层：挂载暗哨文件（`.xunying-strm-mount-sentinel`），不可读瞬间全域熔断；
 * - 第二层：15 秒延迟 + 同目录防重命名复核（识别指向同一 `remoteFileId` / `openlistPath` 的新 `.strm`）；
 * - 第三层：5 分钟滚动窗口批量阈值熔断 + 整映射目录突空熔断 + 默认人工审批模式。
 */
export class LocalDeleteWatcher {
  private readonly strmRoot: string;
  private readonly store: StrmStorePort;
  private readonly openlist: Pick<StrmOpenListPort, "removeFiles"> | undefined;
  private readonly cloudDelete: StrmCloudDeletePort | undefined;
  private readonly logger: StrmLoggerPort | undefined;
  private readonly now: () => Date;
  private readonly internalCleanupRefCounts = new Map<string, number>();

  constructor(options: LocalDeleteWatcherOptions) {
    this.strmRoot = path.resolve(options.strmRoot);
    this.store = options.store;
    this.openlist = options.openlist;
    this.cloudDelete = options.cloudDelete;
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
  }

  private emitLog(
    level: "info" | "success" | "warn" | "error",
    message: string,
    fileName?: string,
  ): void {
    this.logger?.log({
      stage: "delete",
      level,
      message,
      ...(fileName !== undefined ? { fileName } : {}),
    });
  }

  private normalizeRelKey(localStrmRelPath: string): string {
    return localStrmRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
  }

  /** 标记某本地路径正在执行巡影内部清理，防止监控误判为用户删片。 */
  beginInternalCleanup(localStrmRelPath: string): void {
    const key = this.normalizeRelKey(localStrmRelPath);
    this.internalCleanupRefCounts.set(key, (this.internalCleanupRefCounts.get(key) ?? 0) + 1);
  }

  endInternalCleanup(localStrmRelPath: string): void {
    const key = this.normalizeRelKey(localStrmRelPath);
    const next = (this.internalCleanupRefCounts.get(key) ?? 0) - 1;
    if (next <= 0) {
      this.internalCleanupRefCounts.delete(key);
    } else {
      this.internalCleanupRefCounts.set(key, next);
    }
  }

  isInternalCleanupInProgress(localStrmRelPath: string): boolean {
    return (this.internalCleanupRefCounts.get(this.normalizeRelKey(localStrmRelPath)) ?? 0) > 0;
  }

  /**
   * 检查同目录是否出现了指向同一 `remoteFileId` 或同一 `openlistPath` 的新 `.strm` 文件（防重命名误删）。
   */
  private async detectSiblingRename(
    accountId: string,
    event: StrmEngineDeleteEvent,
    entry: StrmEngineEntry | null,
    activeEntries: readonly StrmEngineEntry[],
  ): Promise<boolean> {
    let targetAbs: string;
    try {
      targetAbs = resolveSafeStrmPath(this.strmRoot, event.localStrmPath);
    } catch {
      return false;
    }
    const parentDirAbs = path.dirname(targetAbs);
    const targetRelNorm = this.normalizeRelKey(event.localStrmPath);
    const parentRelDir = path.posix.dirname(targetRelNorm);

    const expectedRemoteFileId = (event.remoteFileId ?? entry?.remoteFileId ?? "").trim();
    const expectedStorageId = (event.connectedStorageId ?? entry?.connectedStorageId ?? "").trim();
    const expectedOpenListPath = (event.openlistPath ?? entry?.openlistPath ?? "").trim();
    const expectedHash = (entry?.strmHash ?? "").trim();

    // 1. 先检查账本同目录下是否已有指向相同 remoteFileId 的其他存活 .strm
    if (expectedRemoteFileId && expectedStorageId) {
      for (const candidate of activeEntries) {
        if (this.normalizeRelKey(candidate.localStrmPath) === targetRelNorm) continue;
        if (path.posix.dirname(this.normalizeRelKey(candidate.localStrmPath)) !== parentRelDir) {
          continue;
        }
        if (
          candidate.connectedStorageId === expectedStorageId &&
          (candidate.remoteFileId ?? "").trim() === expectedRemoteFileId
        ) {
          try {
            const candAbs = resolveSafeStrmPath(this.strmRoot, candidate.localStrmPath);
            if (await fileExists(candAbs)) {
              return true;
            }
          } catch {
            // 忽略异常路径条目
          }
        }
      }
    }

    // 2. 扫描本地同目录其他 `.strm` 文件内容，检查是否指向同一云端文件（即使账本尚未同步新文件名）
    let siblings;
    try {
      siblings = await fs.readdir(parentDirAbs, { withFileTypes: true });
    } catch {
      return false;
    }

    const originalBase = path.basename(targetAbs);
    for (const sib of siblings) {
      if (!sib.isFile()) continue;
      if (!sib.name.toLowerCase().endsWith(".strm")) continue;
      if (sib.name === originalBase) continue;

      try {
        const sibContent = await fs.readFile(path.join(parentDirAbs, sib.name), "utf8");
        if (expectedHash && hashStrmContent(sibContent.trim()) === expectedHash) {
          return true;
        }
        if (expectedOpenListPath && strmContentPointsToOpenListPath(sibContent, expectedOpenListPath)) {
          return true;
        }
      } catch {
        // 忽略单个文件读取失败
      }
    }

    return false;
  }

  /**
   * 执行云端精准删片并清理本地残余：
   * 1. 执行前再次强校验挂载暗哨；
   * 2. 优先用 `connectedStorageId + remoteFileId` 调巡影网盘原生删除端口（安全进回收站）；
   *    仅在缺少 `remoteFileId`（或未接入原生删除端口）时回退 OpenList `/api/fs/remove`；
   * 3. 删除成功后联动清理本地同前缀残余与空片目目录（严禁越过映射根目录）。
   */
  async executeCloudDeletionForEvent(input: {
    settings: StrmEngineSettings;
    event: StrmEngineDeleteEvent;
    mappings: readonly StrmEngineMapping[];
  }): Promise<DeleteActionResult> {
    const { settings, event, mappings } = input;

    // 第一层保险丝：删除云端前再次核验挂载暗哨
    const sentinel = await verifyStrmMountSentinel(this.strmRoot);
    if (!sentinel.healthy) {
      const fuseReason = `挂载暗哨校验失败，已全域熔断：${sentinel.reason ?? "暗哨不可读"}`;
      const updated = await this.store.updateDeleteEventStatus(settings.accountId, event.id, {
        status: "tripped",
        fuseReason,
      });
      this.emitLog("error", fuseReason, path.basename(event.localStrmPath));
      return { ok: false, event: updated, fuseTripped: true, error: fuseReason };
    }

    const storageId = (event.connectedStorageId ?? "").trim();
    const remoteFileId = (event.remoteFileId ?? "").trim();
    const openlistPath = (event.openlistPath ?? "").trim();

    let cloudDeleted = false;
    let deleteErrMsg: string | undefined;

    if (storageId && remoteFileId && this.cloudDelete) {
      // 优先走巡影网盘原生删除（安全进入各网盘回收站）
      try {
        const nativeRes = await this.cloudDelete.deleteCloudFile({
          accountId: settings.accountId,
          connectedStorageId: storageId,
          remoteFileId,
          ...(event.remotePath !== undefined ? { remotePath: event.remotePath } : {}),
        });
        if (nativeRes.ok) {
          cloudDeleted = true;
        } else {
          deleteErrMsg = nativeRes.error || "网盘原生删除接口返回失败";
        }
      } catch (err) {
        deleteErrMsg = err instanceof Error ? err.message : String(err);
      }
    } else if (openlistPath && this.openlist) {
      // 无 remoteFileId 时回退 OpenList /api/fs/remove
      try {
        const { dirPath, fileName } = splitOpenListPath(openlistPath);
        await this.openlist.removeFiles(dirPath, [fileName]);
        cloudDeleted = true;
      } catch (err) {
        deleteErrMsg = err instanceof Error ? err.message : String(err);
      }
    } else {
      deleteErrMsg = "缺少可用的网盘原生删除凭据（remoteFileId）或 OpenList 删除通道";
    }

    if (!cloudDeleted) {
      const errText = deleteErrMsg ?? "云端删除失败";
      const updated = await this.store.updateDeleteEventStatus(settings.accountId, event.id, {
        status: "failed",
        errorMessage: errText,
      });
      this.emitLog("error", `反向删除云端原文件失败：${event.localStrmPath} — ${errText}`, path.basename(event.localStrmPath));
      return { ok: false, event: updated, error: errText };
    }

    // 标记账本条目为已由本地侧删除
    if (event.entryId) {
      await this.store.markEntriesStatus(settings.accountId, [event.entryId], "deleted_local");
    }

    // 清理本地残留的同名缩略图/NFO/字幕与空片目目录（严禁越过映射根；失败仅告警，绝不阻塞事件更新为 deleted_cloud）
    const matchedMapping = this.findMappingForLocalPath(event.localStrmPath, mappings);
    if (matchedMapping) {
      this.beginInternalCleanup(event.localStrmPath);
      try {
        await cleanupDeletedStrmArtifacts({
          strmRoot: this.strmRoot,
          mappingLocalSubpath: matchedMapping.localSubpath,
          localStrmRelPath: event.localStrmPath,
          removeStrmItself: true,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.emitLog(
          "warn",
          `云端原文件已删除，但本地残余清理异常：${event.localStrmPath} — ${msg}`,
          path.basename(event.localStrmPath),
        );
      } finally {
        this.endInternalCleanup(event.localStrmPath);
      }
    }

    const updated = await this.store.updateDeleteEventStatus(settings.accountId, event.id, {
      status: "deleted_cloud",
      errorMessage: null,
      resolvedAt: this.now().toISOString(),
    });
    this.emitLog(
      "success",
      `已反向删除云端原文件并清理本地残余：${event.mediaTitle ?? event.localStrmPath}`,
      path.basename(event.localStrmPath),
    );
    return { ok: true, event: updated };
  }

  private findMappingForLocalPath(
    localStrmRelPath: string,
    mappings: readonly StrmEngineMapping[],
  ): StrmEngineMapping | null {
    const cleanRel = this.normalizeRelKey(localStrmRelPath);
    let best: { mapping: StrmEngineMapping; len: number } | null = null;
    for (const mapping of mappings) {
      const sub = mapping.localSubpath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      if (!sub) {
        if (!best) best = { mapping, len: 0 };
        continue;
      }
      if (cleanRel === sub || cleanRel.startsWith(`${sub}/`)) {
        if (!best || sub.length > best.len) {
          best = { mapping, len: sub.length };
        }
      }
    }
    return best?.mapping ?? null;
  }

  private async countRecentDisappearancesInWindow(
    accountId: string,
    additionalLocalPaths: readonly string[],
  ): Promise<number> {
    const windowStartIso = new Date(this.now().getTime() - BATCH_FUSE_WINDOW_MS).toISOString();
    const recentEvents = await this.store.listDeleteEvents(accountId, {
      statuses: ["observing", "pending_approval", "deleted_cloud", "tripped"],
      sinceIso: windowStartIso,
    });
    const uniquePaths = new Set<string>();
    for (const ev of recentEvents) {
      uniquePaths.add(this.normalizeRelKey(ev.localStrmPath));
    }
    for (const p of additionalLocalPaths) {
      uniquePaths.add(this.normalizeRelKey(p));
    }
    return uniquePaths.size;
  }

  /**
   * 免会员本地目录巡检：
   * 1. 第一层保险丝：先核验挂载暗哨；
   * 2. 检查每个映射是否存在目录失踪或整映射目录突空；
   * 3. 发现新消失的 active `.strm`（且非巡影内部清理）记录为 `observing`；
   * 4. 对满 `deleteDelaySeconds`（默认 15s）的 `observing` 事件执行复核（仍不存在 + 非同目录重命名 + 未触批量熔断），
   *    再按 `approval` / `auto_safe` 转入待审批或执行云端删除。
   */
  async scanLocalDeletions(
    settings: StrmEngineSettings,
    mappings: readonly StrmEngineMapping[],
  ): Promise<LocalDeleteScanSummary> {
    const summary: LocalDeleteScanSummary = {
      skipped: false,
      fuseTripped: false,
      newlyObserved: 0,
      canceledAsRename: 0,
      canceledAsRestored: 0,
      movedToApproval: 0,
      deletedCloud: 0,
      trippedEvents: 0,
      failedDeletes: 0,
    };

    if (settings.deleteSyncMode === "off") {
      summary.skipped = true;
      summary.skipReason = "mode_off";
      return summary;
    }

    // 第一层保险丝：挂载暗哨检查
    const sentinel = await verifyStrmMountSentinel(this.strmRoot);
    if (!sentinel.healthy) {
      summary.fuseTripped = true;
      summary.fuseReason = `挂载暗哨异常，已全域熔断：${sentinel.reason ?? "不可读"}`;
      const observing = await this.store.listDeleteEvents(settings.accountId, {
        statuses: ["observing"],
      });
      for (const ev of observing) {
        await this.store.updateDeleteEventStatus(settings.accountId, ev.id, {
          status: "tripped",
          fuseReason: summary.fuseReason,
        });
        summary.trippedEvents += 1;
      }
      this.emitLog("error", summary.fuseReason);
      return summary;
    }

    const nowMs = this.now().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const delayMs =
      (Number.isFinite(settings.deleteDelaySeconds) && settings.deleteDelaySeconds >= 0
        ? settings.deleteDelaySeconds
        : DEFAULT_DELETE_DELAY_SECONDS) * 1000;
    const batchFuseLimit =
      Number.isFinite(settings.deleteBatchFuseCount) && settings.deleteBatchFuseCount > 0
        ? settings.deleteBatchFuseCount
        : DEFAULT_DELETE_BATCH_FUSE_COUNT;

    const activeEntries = await this.store.listActiveEntries(settings.accountId);
    const entryByLocalPath = new Map<string, StrmEngineEntry>(
      activeEntries.map((e) => [this.normalizeRelKey(e.localStrmPath), e]),
    );
    const mappingById = new Map<string, StrmEngineMapping>(mappings.map((m) => [m.id, m]));

    // 按映射统计当前消失情况，识别「映射目录丢失 / 整映射目录突空」
    const entriesByMapping = new Map<string, StrmEngineEntry[]>();
    for (const entry of activeEntries) {
      const list = entriesByMapping.get(entry.mappingId) ?? [];
      list.push(entry);
      entriesByMapping.set(entry.mappingId, list);
    }

    const missingEntries: StrmEngineEntry[] = [];
    const trippedMappingReasons = new Map<string, string>();

    for (const [mappingId, mapEntries] of entriesByMapping) {
      const mapping = mappingById.get(mappingId);
      if (mapping) {
        const mappingRootAbs = resolveSafeStrmPath(this.strmRoot, mapping.localSubpath);
        const mappingRootPresent = await dirExists(mappingRootAbs);
        if (!mappingRootPresent && mapEntries.length > 0) {
          trippedMappingReasons.set(
            mappingId,
            `映射「${mapping.storageLabel}」本地目录不存在，疑似挂载异常，已触发熔断`,
          );
        }
      }

      let missingInMapping = 0;
      const candidateMissing: StrmEngineEntry[] = [];
      for (const entry of mapEntries) {
        if (this.isInternalCleanupInProgress(entry.localStrmPath)) continue;
        let absPath: string;
        try {
          absPath = resolveSafeStrmPath(this.strmRoot, entry.localStrmPath);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.emitLog("warn", `跳过非法账本路径（避免中断巡检）：${entry.localStrmPath} — ${msg}`);
          continue;
        }
        if (!(await fileExists(absPath))) {
          missingInMapping += 1;
          candidateMissing.push(entry);
        }
      }

      if (
        !trippedMappingReasons.has(mappingId) &&
        mapEntries.length >= 2 &&
        missingInMapping === mapEntries.length
      ) {
        const label = mapping?.storageLabel ?? mappingId;
        trippedMappingReasons.set(
          mappingId,
          `映射「${label}」目录下全部 ${mapEntries.length} 个 STRM 同时消失（整目录突空），已触发防误删熔断`,
        );
      }

      missingEntries.push(...candidateMissing);
    }

    const existingEvents = await this.store.listDeleteEvents(settings.accountId, {
      statuses: ["observing", "pending_approval", "tripped"],
    });
    const activeEventByPath = new Map<string, StrmEngineDeleteEvent>(
      existingEvents.map((ev) => [this.normalizeRelKey(ev.localStrmPath), ev]),
    );

    // 批量窗口检查（含本轮新发现的消失路径）
    const totalInWindow = await this.countRecentDisappearancesInWindow(
      settings.accountId,
      missingEntries.map((e) => e.localStrmPath),
    );
    const batchFuseExceeded = totalInWindow > batchFuseLimit;
    const batchFuseMessage = `5 分钟内累计消失 ${totalInWindow} 个文件，超过批量熔断阈值 ${batchFuseLimit}，已自动熔断暂停反向删片`;

    // 记录新消失文件（若已触发整目录突空或批量熔断，直接标记为 tripped）
    for (const entry of missingEntries) {
      const relKey = this.normalizeRelKey(entry.localStrmPath);
      const existingEv = activeEventByPath.get(relKey);
      const mappingTripReason = trippedMappingReasons.get(entry.mappingId);
      const tripReason = mappingTripReason ?? (batchFuseExceeded ? batchFuseMessage : null);

      if (!existingEv) {
        const created = await this.store.upsertDeleteEvent({
          accountId: settings.accountId,
          entryId: entry.id,
          source: "local_watcher",
          localStrmPath: relKey,
          connectedStorageId: entry.connectedStorageId,
          ...(entry.remoteFileId !== undefined ? { remoteFileId: entry.remoteFileId } : {}),
          remotePath: entry.remotePath,
          openlistPath: entry.openlistPath,
          mediaTitle: formatEntryMediaTitle(entry),
          status: tripReason ? "tripped" : "observing",
          ...(tripReason ? { fuseReason: tripReason } : {}),
          detectedAt: nowIso,
        });
        activeEventByPath.set(relKey, created);
        if (tripReason) {
          summary.trippedEvents += 1;
          summary.fuseTripped = true;
          summary.fuseReason = tripReason;
        } else {
          summary.newlyObserved += 1;
          this.emitLog(
            "info",
            `检测到本地 STRM 消失，进入 ${Math.round(delayMs / 1000)} 秒防重命名观察期：${relKey}`,
            path.basename(relKey),
          );
        }
      } else if (tripReason && existingEv.status === "observing") {
        await this.store.updateDeleteEventStatus(settings.accountId, existingEv.id, {
          status: "tripped",
          fuseReason: tripReason,
        });
        summary.trippedEvents += 1;
        summary.fuseTripped = true;
        summary.fuseReason = tripReason;
      }
    }

    if (batchFuseExceeded) {
      summary.fuseTripped = true;
      summary.fuseReason = batchFuseMessage;
      this.emitLog("error", batchFuseMessage);
    } else if (trippedMappingReasons.size > 0) {
      const firstReason = [...trippedMappingReasons.values()][0]!;
      summary.fuseTripped = true;
      summary.fuseReason = firstReason;
      this.emitLog("error", firstReason);
    }

    // 复核已满观察期的 `observing` 事件
    const observingEvents = await this.store.listDeleteEvents(settings.accountId, {
      statuses: ["observing"],
    });

    for (const ev of observingEvents) {
      const relKey = this.normalizeRelKey(ev.localStrmPath);
      const entry = entryByLocalPath.get(relKey) ?? null;

      // 若所属映射已熔断或全局批量熔断已触发，立刻转 tripped
      const mappingTripReason = entry ? trippedMappingReasons.get(entry.mappingId) : undefined;
      if (batchFuseExceeded || mappingTripReason) {
        const reason = mappingTripReason ?? batchFuseMessage;
        await this.store.updateDeleteEventStatus(settings.accountId, ev.id, {
          status: "tripped",
          fuseReason: reason,
        });
        summary.trippedEvents += 1;
        continue;
      }

      const detectedMs = Date.parse(ev.detectedAt);
      if (Number.isFinite(detectedMs) && nowMs - detectedMs < delayMs) {
        continue;
      }

      // 第二层保险丝复查 1：文件是否已重新出现
      let absPath: string;
      try {
        absPath = resolveSafeStrmPath(this.strmRoot, relKey);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.store.updateDeleteEventStatus(settings.accountId, ev.id, {
          status: "failed",
          errorMessage: `本地路径安全校验失败：${msg}`,
        });
        summary.failedDeletes += 1;
        continue;
      }
      if (await fileExists(absPath)) {
        await this.store.updateDeleteEventStatus(settings.accountId, ev.id, {
          status: "rejected_restored",
          fuseReason: "观察期复核时发现本地 STRM 已恢复存在，已取消云端删片",
          resolvedAt: nowIso,
        });
        summary.canceledAsRestored += 1;
        this.emitLog("info", `复核发现本地 STRM 已恢复，取消云端删片：${relKey}`, path.basename(relKey));
        continue;
      }

      // 第二层保险丝复查 2：同目录防重命名检测
      const renamed = await this.detectSiblingRename(settings.accountId, ev, entry, activeEntries);
      if (renamed) {
        await this.store.updateDeleteEventStatus(settings.accountId, ev.id, {
          status: "rejected_restored",
          fuseReason: "检测到同目录出现指向同一云端文件的新 STRM（重命名），已取消云端删片",
          resolvedAt: nowIso,
        });
        summary.canceledAsRename += 1;
        this.emitLog("info", `检测到同目录重命名，已拦截误删云端：${relKey}`, path.basename(relKey));
        continue;
      }

      // 第三层分流：approval 模式等待用户审批，auto_safe 模式直接执行云端删片
      if (settings.deleteSyncMode === "approval") {
        await this.store.updateDeleteEventStatus(settings.accountId, ev.id, {
          status: "pending_approval",
        });
        summary.movedToApproval += 1;
        this.emitLog(
          "warn",
          `已通过观察期复核，等待人工审批删除云端原文件：${ev.mediaTitle ?? relKey}`,
          path.basename(relKey),
        );
      } else if (settings.deleteSyncMode === "auto_safe") {
        const execRes = await this.executeCloudDeletionForEvent({
          settings,
          event: ev,
          mappings,
        });
        if (execRes.ok) {
          summary.deletedCloud += 1;
        } else if (execRes.fuseTripped) {
          summary.fuseTripped = true;
          if (execRes.error) summary.fuseReason = execRes.error;
          summary.trippedEvents += 1;
        } else {
          summary.failedDeletes += 1;
        }
      }
    }

    return summary;
  }

  /**
   * 处理 Emby `library.deleted` / `item.deleted` Webhook 请求（兼容 JSON 与 multipart/urlencoded 双格式）。
   */
  async handleEmbyDeleteWebhook(input: {
    settings: StrmEngineSettings;
    mappings: readonly StrmEngineMapping[];
    contentType?: string | null;
    rawBody?: string | null;
    formDataField?: string | null;
  }): Promise<EmbyWebhookHandleResult> {
    const { settings, mappings } = input;
    if (settings.deleteSyncMode === "off") {
      return { handled: false, reason: "反向删片联动已关闭", fuseTripped: false, matchedEntries: 0, events: [] };
    }

    const parsed = parseEmbyDeleteWebhookPayload({
      ...(input.contentType !== undefined ? { contentType: input.contentType } : {}),
      ...(input.rawBody !== undefined ? { rawBody: input.rawBody } : {}),
      ...(input.formDataField !== undefined ? { formDataField: input.formDataField } : {}),
    });
    if (!parsed) {
      return { handled: false, reason: "非 Emby 删片事件或载荷无效", fuseTripped: false, matchedEntries: 0, events: [] };
    }

    const mapped = mapEmbyPathToLocalRelPath(parsed.itemPath, mappings);
    if (!mapped) {
      return {
        handled: false,
        reason: `未匹配到任何已配置的 Emby 路径前缀：${parsed.itemPath}`,
        fuseTripped: false,
        matchedEntries: 0,
        events: [],
      };
    }

    const activeEntries = await this.store.listActiveEntries(settings.accountId);
    const localRelNorm = this.normalizeRelKey(mapped.localRelPath);
    const mappingSubpathNorm = this.normalizeRelKey(mapped.mapping.localSubpath).replace(/\/+$/, "");
    const targetsEntireMappingRoot = localRelNorm === "" || localRelNorm === mappingSubpathNorm;

    // 匹配单文件（Movie/Episode）、目录子树（Season/Series/电影目录）或整个映射根目录
    let matchedEntries: StrmEngineEntry[] = [];
    if (targetsEntireMappingRoot) {
      matchedEntries = activeEntries.filter((entry) => entry.mappingId === mapped.mapping.id);
    } else {
      const exactEntry = await this.store.findEntryByLocalPath(settings.accountId, localRelNorm);
      if (exactEntry && exactEntry.status === "active") {
        matchedEntries = [exactEntry];
      } else {
        const dirPrefix = localRelNorm.replace(/\/+$/, "");
        matchedEntries = activeEntries.filter((entry) => {
          const entryRel = this.normalizeRelKey(entry.localStrmPath);
          return entryRel === dirPrefix || entryRel.startsWith(`${dirPrefix}/`);
        });
      }
    }

    if (matchedEntries.length === 0) {
      return {
        handled: false,
        reason: `巡影账本中未找到对应活跃 STRM 记录：${localRelNorm || mappingSubpathNorm || "/"}`,
        fuseTripped: false,
        matchedEntries: 0,
        events: [],
      };
    }

    const nowIso = this.now().toISOString();

    // 第一层保险丝：挂载暗哨检查
    const sentinel = await verifyStrmMountSentinel(this.strmRoot);
    if (!sentinel.healthy) {
      const fuseReason = `收到 Emby 删片通知，但挂载暗哨不可读，已全域熔断：${sentinel.reason ?? "暗哨缺失"}`;
      const trippedEvents = await this.recordTrippedWebhookEvents({
        accountId: settings.accountId,
        entries: matchedEntries,
        itemName: parsed.itemName,
        fuseReason,
        detectedAt: nowIso,
      });
      this.emitLog("error", fuseReason);
      return {
        handled: true,
        fuseTripped: true,
        fuseReason,
        matchedEntries: matchedEntries.length,
        events: trippedEvents,
      };
    }

    // 第三层保险丝：5 分钟批量阈值熔断 + 整映射目录清空熔断
    const batchFuseLimit =
      Number.isFinite(settings.deleteBatchFuseCount) && settings.deleteBatchFuseCount > 0
        ? settings.deleteBatchFuseCount
        : DEFAULT_DELETE_BATCH_FUSE_COUNT;
    const totalInWindow = await this.countRecentDisappearancesInWindow(
      settings.accountId,
      matchedEntries.map((e) => e.localStrmPath),
    );
    const activeInMatchedMapping = activeEntries.filter(
      (e) => e.mappingId === mapped.mapping.id,
    );
    const wipesEntireMapping =
      targetsEntireMappingRoot ||
      (activeInMatchedMapping.length >= 2 &&
        matchedEntries.filter((e) => e.mappingId === mapped.mapping.id).length >=
          activeInMatchedMapping.length);

    if (totalInWindow > batchFuseLimit || wipesEntireMapping) {
      const fuseReason = wipesEntireMapping
        ? `Emby Webhook 试图清空映射「${mapped.mapping.storageLabel}」全部 ${activeInMatchedMapping.length} 个条目，已触发整目录防误删熔断`
        : `Emby Webhook 触发 5 分钟批量熔断（累计 ${totalInWindow} > 阈值 ${batchFuseLimit}），已暂停云端删片`;
      const trippedEvents = await this.recordTrippedWebhookEvents({
        accountId: settings.accountId,
        entries: matchedEntries,
        itemName: parsed.itemName,
        fuseReason,
        detectedAt: nowIso,
      });
      this.emitLog("error", fuseReason);
      return {
        handled: true,
        fuseTripped: true,
        fuseReason,
        matchedEntries: matchedEntries.length,
        events: trippedEvents,
      };
    }

    const resultEvents: StrmEngineDeleteEvent[] = [];
    let anyFuseTripped = false;
    let midBatchFuseReason: string | undefined;

    for (const entry of matchedEntries) {
      const relKey = this.normalizeRelKey(entry.localStrmPath);
      const initialStatus =
        settings.deleteSyncMode === "approval" ? "pending_approval" : "observing";
      const ev = await this.store.upsertDeleteEvent({
        accountId: settings.accountId,
        entryId: entry.id,
        source: "emby_webhook",
        localStrmPath: relKey,
        connectedStorageId: entry.connectedStorageId,
        ...(entry.remoteFileId !== undefined ? { remoteFileId: entry.remoteFileId } : {}),
        remotePath: entry.remotePath,
        openlistPath: entry.openlistPath,
        mediaTitle: parsed.itemName || formatEntryMediaTitle(entry),
        status: initialStatus,
        detectedAt: nowIso,
      });

      if (settings.deleteSyncMode === "approval") {
        this.emitLog(
          "warn",
          `收到 Emby 删片事件，已进入待审批队列：${ev.mediaTitle ?? relKey}`,
          path.basename(relKey),
        );
        resultEvents.push(ev);
        continue;
      }

      // auto_safe 模式：额外执行同目录防重命名核验后再删除云端
      const renamed = await this.detectSiblingRename(settings.accountId, ev, entry, activeEntries);
      if (renamed) {
        const canceled = await this.store.updateDeleteEventStatus(settings.accountId, ev.id, {
          status: "rejected_restored",
          fuseReason: "检测到同目录重命名，已取消 Emby Webhook 触发的云端删片",
          resolvedAt: nowIso,
        });
        resultEvents.push(canceled ?? ev);
        continue;
      }

      const execRes = await this.executeCloudDeletionForEvent({
        settings,
        event: ev,
        mappings,
      });
      resultEvents.push(execRes.event ?? ev);
      if (execRes.fuseTripped) {
        anyFuseTripped = true;
        midBatchFuseReason = execRes.error;
        break;
      }
    }

    return {
      handled: true,
      fuseTripped: anyFuseTripped,
      ...(midBatchFuseReason !== undefined ? { fuseReason: midBatchFuseReason } : {}),
      matchedEntries: matchedEntries.length,
      events: resultEvents,
    };
  }

  private async recordTrippedWebhookEvents(input: {
    accountId: string;
    entries: readonly StrmEngineEntry[];
    itemName: string;
    fuseReason: string;
    detectedAt: string;
  }): Promise<StrmEngineDeleteEvent[]> {
    const out: StrmEngineDeleteEvent[] = [];
    for (const entry of input.entries) {
      const ev = await this.store.upsertDeleteEvent({
        accountId: input.accountId,
        entryId: entry.id,
        source: "emby_webhook",
        localStrmPath: this.normalizeRelKey(entry.localStrmPath),
        connectedStorageId: entry.connectedStorageId,
        ...(entry.remoteFileId !== undefined ? { remoteFileId: entry.remoteFileId } : {}),
        remotePath: entry.remotePath,
        openlistPath: entry.openlistPath,
        mediaTitle: input.itemName || formatEntryMediaTitle(entry),
        status: "tripped",
        fuseReason: input.fuseReason,
        detectedAt: input.detectedAt,
      });
      out.push(ev);
    }
    return out;
  }

  /** 用户在控制台点击「批准删云端」时执行安全云端删除（严格校验事件状态机，严禁绕过熔断或重复删片）。 */
  async approveDeleteEvent(input: {
    settings: StrmEngineSettings;
    eventId: string;
    mappings: readonly StrmEngineMapping[];
    /** 仅当用户明确确认解除单条熔断时才允许对 `tripped` 事件放行。 */
    allowTrippedOverride?: boolean;
  }): Promise<DeleteActionResult> {
    const event = await this.findDeleteEvent(input.settings.accountId, input.eventId);
    if (!event) {
      return { ok: false, error: `未找到删片事件：${input.eventId}` };
    }
    if (event.status === "deleted_cloud") {
      return { ok: false, event, error: "该删片事件已完成云端删除，不可重复执行" };
    }
    if (event.status === "rejected_restored") {
      return { ok: false, event, error: "该删片事件已被驳回并恢复，不可再执行云端删除" };
    }
    if (event.status === "observing") {
      return { ok: false, event, error: "该删片事件仍在防重命名观察期内，请等待复核完成" };
    }
    if (event.status === "tripped" && !input.allowTrippedOverride) {
      return {
        ok: false,
        event,
        fuseTripped: true,
        error: "该删片事件处于防误删熔断状态，请先核查挂载与原因或显式确认解除熔断",
      };
    }
    return this.executeCloudDeletionForEvent({
      settings: input.settings,
      event,
      mappings: input.mappings,
    });
  }

  /**
   * 用户驳回审批（或解除误删熔断）时，一键重新生成被误删的本地 `.strm` 文件并恢复活跃状态。
   * 严格拒绝已执行完云端删除（`deleted_cloud`）的事件，防止生成指向已删云端文件的死链。
   */
  async rejectAndRestoreDeleteEvent(input: {
    settings: StrmEngineSettings;
    eventId: string;
    sign?: string | null;
  }): Promise<DeleteActionResult> {
    const { settings, eventId } = input;
    const event = await this.findDeleteEvent(settings.accountId, eventId);
    if (!event) {
      return { ok: false, error: `未找到删片事件：${eventId}` };
    }
    if (event.status === "deleted_cloud") {
      return {
        ok: false,
        event,
        error: "该事件对应的云端原文件已被删除，无法仅靠重建本地 STRM 恢复播放",
      };
    }
    if (event.status === "rejected_restored") {
      return { ok: false, event, error: "该删片事件此前已驳回并恢复，无需重复操作" };
    }

    const entry = event.entryId && this.store.findEntryById
      ? await this.store.findEntryById(settings.accountId, event.entryId)
      : await this.store.findEntryByLocalPath(settings.accountId, event.localStrmPath);

    const openlistPath = (event.openlistPath ?? entry?.openlistPath ?? "").trim();
    if (!openlistPath) {
      return { ok: false, error: "缺少 OpenList 路径，无法自动重建本地 STRM 文件" };
    }

    const sentinel = await verifyStrmMountSentinel(this.strmRoot);
    if (!sentinel.healthy) {
      return {
        ok: false,
        fuseTripped: true,
        error: `挂载暗哨异常，暂无法向 STRM 目录恢复文件：${sentinel.reason ?? "暗哨不可读"}`,
      };
    }

    const strmUrl = buildOpenListStrmUrl({
      baseUrl: settings.openlistBaseUrl,
      ...(settings.playUrlPrefix !== undefined ? { playUrlPrefix: settings.playUrlPrefix } : {}),
      openlistPath,
      encodingMode: settings.urlEncodingMode,
      ...(input.sign !== undefined ? { sign: input.sign } : {}),
    });

    const targetAbsPath = resolveSafeStrmPath(this.strmRoot, event.localStrmPath);
    await writeStrmFileAtomic(targetAbsPath, strmUrl);

    if (entry && entry.status !== "active") {
      await this.store.markEntriesStatus(settings.accountId, [entry.id], "active");
    }

    const updated = await this.store.updateDeleteEventStatus(settings.accountId, event.id, {
      status: "rejected_restored",
      fuseReason: null,
      errorMessage: null,
      resolvedAt: this.now().toISOString(),
    });

    this.emitLog(
      "success",
      `已驳回云端删片并重新生成本地 STRM：${event.localStrmPath}`,
      path.basename(event.localStrmPath),
    );
    return { ok: true, event: updated };
  }

  private async findDeleteEvent(
    accountId: string,
    eventId: string,
  ): Promise<StrmEngineDeleteEvent | null> {
    if (this.store.findDeleteEventById) {
      return this.store.findDeleteEventById(accountId, eventId);
    }
    const all = await this.store.listDeleteEvents(accountId);
    return all.find((ev) => ev.id === eventId) ?? null;
  }
}
