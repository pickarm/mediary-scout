import { createHash } from "node:crypto";
import { brandOfUrl } from "../acquisition-v2/resource-link.js";
import { parsePan123ShareUrl } from "../pan123-storage-executor.js";
import { parseQuarkShareUrl } from "../quark-storage-executor.js";
import { parsePan115ShareUrl } from "../storage-115-executor.js";
import {
  buildXiaoyaShareUrl,
  isXiaoyaRehearsalMode,
  normalizeXiaoyaTitle,
} from "./xiaoya-provider.js";
import {
  createDefaultXiaoyaSyncStatus,
  DEFAULT_XIAOYA_BASE_URL,
  XIAOYA_SYNC_BATCH_SIZE,
  type XiaoyaIndexEntryRecord,
  type XiaoyaShareKind,
  type XiaoyaShareMountRecord,
  type XiaoyaStore,
  type XiaoyaSyncFileState,
  type XiaoyaSyncStatus,
} from "./xiaoya-store.js";
import { streamZipTextLines } from "./zip-stream.js";

export const XIAOYA_SHARE_LIST_FILES = [
  { fileName: "115share_list.txt", defaultKind: "115" as XiaoyaShareKind, optional: false },
  { fileName: "quarkshare_list.txt", defaultKind: "quark" as XiaoyaShareKind, optional: false },
  { fileName: "123share_list.txt", defaultKind: "123" as XiaoyaShareKind, optional: true },
] as const;

export const XIAOYA_INDEX_ZIP_FILE = "index.zip";

const DEFAULT_SHARE_LIST_TIMEOUT_MS = 30_000;
const DEFAULT_INDEX_ZIP_TIMEOUT_MS = 180_000;

export interface ParseShareListResult {
  mounts: XiaoyaShareMountRecord[];
  skippedCount: number;
}

export interface XiaoyaSyncOptions {
  store: XiaoyaStore;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => string;
  env?: NodeJS.ProcessEnv;
  maxEntryBytes?: number;
  batchSize?: number;
  shareListTimeoutMs?: number;
  indexZipTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface XiaoyaSyncResult {
  status: XiaoyaSyncStatus;
  didNetworkRequest: boolean;
  skippedReason?: "rehearsal_mode";
  updatedFiles: string[];
  notModifiedFiles: string[];
  skippedOptionalFiles: string[];
  skippedRowCount: number;
  errors: Array<{ fileName: string; message: string }>;
}

/**
 * 校验并规范化小雅索引库地址，只允许 http(s) 协议。
 */
export function normalizeXiaoyaBaseUrl(raw?: string): string {
  const candidate = (raw ?? DEFAULT_XIAOYA_BASE_URL).trim() || DEFAULT_XIAOYA_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`无效的小雅索引地址: ${candidate}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`小雅索引地址仅支持 http/https 协议: ${candidate}`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

function inferShareKindFromSourceFile(sourceFile: string): XiaoyaShareKind | null {
  const lower = sourceFile.toLowerCase();
  if (lower.includes("115")) return "115";
  if (lower.includes("quark")) return "quark";
  if (lower.includes("123")) return "123";
  return null;
}

function normalizeMountPath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  const prefixed = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return prefixed.length > 1 ? prefixed.replace(/\/+$/, "") : prefixed;
}

function cleanPasswordToken(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (lower === "无" || lower === "none" || lower === "null") {
    return "";
  }
  return trimmed;
}

function extractShareInfoFromUrl(rawUrl: string): {
  shareKind: XiaoyaShareKind;
  shareId: string;
  sharePwd: string;
} | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // 兼容 123 网盘链接常见 `?提取码=xxxx` 参数写法
  let urlForBrand = trimmed;
  let extractedCnPwd = "";
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const cnPwd = parsed.searchParams.get("提取码");
      if (cnPwd) {
        extractedCnPwd = cnPwd.trim();
        parsed.searchParams.delete("提取码");
        parsed.searchParams.set("pwd", extractedCnPwd);
        urlForBrand = parsed.toString();
      }
    } catch {
      // 保留原始文本继续尝试
    }
  }

  const brand = brandOfUrl(urlForBrand);
  if (brand === "115") {
    const parsed = parsePan115ShareUrl(urlForBrand);
    if (!parsed) return null;
    return {
      shareKind: "115",
      shareId: parsed.shareCode,
      sharePwd: parsed.receiveCode || extractedCnPwd,
    };
  }
  if (brand === "quark") {
    const parsed = parseQuarkShareUrl(urlForBrand);
    if (!parsed) return null;
    return {
      shareKind: "quark",
      shareId: parsed.pwdId,
      sharePwd: parsed.passcode || extractedCnPwd,
    };
  }
  if (brand === "123") {
    const parsed = parsePan123ShareUrl(urlForBrand);
    if (!parsed) return null;
    return {
      shareKind: "123",
      shareId: parsed.shareKey,
      sharePwd: parsed.sharePwd || extractedCnPwd,
    };
  }
  return null;
}

function splitShareListRow(line: string): string[] {
  if (line.includes("\t")) {
    return line.split("\t").map((s) => s.trim());
  }
  if (line.includes("|")) {
    return line.split("|").map((s) => s.trim());
  }
  if (line.includes(",")) {
    return line.split(",").map((s) => s.trim());
  }
  if (/\s{2,}/.test(line)) {
    return line.split(/\s{2,}/).map((s) => s.trim());
  }
  return line.split(/\s+/).map((s) => s.trim());
}

/**
 * 解析 `*share_list.txt` 挂载表文本。
 * 兼容 `\t` / `,` / `|` / 多空格分隔，并通过 `brandOfUrl()` 验证分享链合法性。
 */
export function parseXiaoyaShareListText(
  text: string,
  sourceFile: string,
  syncedAt: string = new Date().toISOString(),
): ParseShareListResult {
  const defaultKind = inferShareKindFromSourceFile(sourceFile);
  const mounts: XiaoyaShareMountRecord[] = [];
  let skippedCount = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) {
      continue;
    }

    const cols = splitShareListRow(line);
    if (cols.length < 2) {
      skippedCount += 1;
      continue;
    }

    const firstLower = (cols[0] ?? "").toLowerCase();
    const secondLower = (cols[1] ?? "").toLowerCase();
    if (
      (firstLower === "mount_path" || firstLower === "mountpath" || firstLower === "path") &&
      (secondLower === "share_id" ||
        secondLower === "shareid" ||
        secondLower === "url" ||
        secondLower === "share_kind")
    ) {
      continue;
    }

    const mountPath = normalizeMountPath(cols[0] ?? "");
    if (!mountPath) {
      skippedCount += 1;
      continue;
    }

    let shareKind: XiaoyaShareKind | null = defaultKind;
    let shareId = "";
    let sharePwd = "";
    let folderId = "";

    // 先检查各列是否包含完整网盘分享 URL；若明显是 URL 但不被 brandOfUrl 识别，直接跳过该行
    let urlColIndex = -1;
    let invalidUrlRow = false;
    for (let idx = 1; idx < cols.length; idx += 1) {
      const col = cols[idx] ?? "";
      const urlInfo = extractShareInfoFromUrl(col);
      if (urlInfo) {
        urlColIndex = idx;
        shareKind = urlInfo.shareKind;
        shareId = urlInfo.shareId;
        sharePwd = urlInfo.sharePwd;
        break;
      }
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(col)) {
        invalidUrlRow = true;
        break;
      }
    }
    if (invalidUrlRow) {
      skippedCount += 1;
      continue;
    }

    if (urlColIndex >= 0) {
      const extra1 = cols[urlColIndex + 1];
      const extra2 = cols[urlColIndex + 2];
      if (!sharePwd && extra1 && !/^\d{6,}$/.test(extra1)) {
        sharePwd = cleanPasswordToken(extra1);
        folderId = (extra2 ?? "").trim();
      } else {
        folderId = (extra1 ?? "").trim();
      }
    } else {
      // 列形态 A: mount_path | share_kind | share_id | share_pwd | folder_id
      const col1Lower = (cols[1] ?? "").toLowerCase();
      if (
        (col1Lower === "115" || col1Lower === "quark" || col1Lower === "123") &&
        cols.length >= 3
      ) {
        shareKind = col1Lower;
        shareId = (cols[2] ?? "").trim();
        sharePwd = cleanPasswordToken(cols[3]);
        folderId = (cols[4] ?? "").trim();
      } else {
        // 列形态 B: mount_path | share_id | share_pwd | folder_id
        shareId = (cols[1] ?? "").trim();
        sharePwd = cleanPasswordToken(cols[2]);
        folderId = (cols[3] ?? "").trim();
      }
    }

    if (!shareKind || !shareId) {
      skippedCount += 1;
      continue;
    }

    const verifiedUrl = buildXiaoyaShareUrl({
      shareKind,
      shareId,
      sharePwd,
    });
    if (!verifiedUrl) {
      skippedCount += 1;
      continue;
    }

    mounts.push({
      mountPath,
      shareKind,
      shareId,
      sharePwd,
      folderId,
      sourceFile,
      syncedAt,
    });
  }

  return { mounts, skippedCount };
}

export interface XiaoyaIndexParseContext {
  /** 已按 mountPath 长度降序排列的挂载列表，用于最长前缀匹配 */
  mountsDescending: readonly XiaoyaShareMountRecord[];
  updatedAt: string;
}

const GENERIC_DIR_NAMES = new Set([
  "电影",
  "剧集",
  "电视剧",
  "动漫",
  "动画",
  "纪录片",
  "综艺",
  "每日更新",
  "最新更新",
  "华语",
  "欧美",
  "日韩",
  "科幻",
  "动作",
  "喜剧",
  "movie",
  "movies",
  "tv",
  "anime",
  "series",
]);

function isGenericOrSeasonDir(segment: string): boolean {
  const clean = segment.trim().toLowerCase();
  if (!clean) return true;
  if (GENERIC_DIR_NAMES.has(clean)) return true;
  if (/^season\s*\d+$/i.test(clean)) return true;
  if (/^s\d{1,2}$/i.test(clean)) return true;
  if (/^第\s*[一二三四五六七八九十0-9]+\s*季$/i.test(clean)) return true;
  return false;
}

function stripFileExtension(name: string): string {
  return name.replace(
    /\.(?:mkv|mp4|avi|ts|m2ts|mov|wmv|flv|webm|iso|rmvb|srt|ass|ssa|sub|vtt)$/i,
    "",
  );
}

function deriveTitleFromEntryPath(entryPath: string): string {
  const parts = entryPath
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p !== ".");
  if (parts.length === 0) return "";
  const leaf = parts[parts.length - 1] ?? "";
  const leafWithoutExt = stripFileExtension(leaf);
  if (parts.length >= 2) {
    const parent = parts[parts.length - 2] ?? "";
    if (parent && !isGenericOrSeasonDir(parent)) {
      // 若父目录已是标准片名（且自身文件名是集数/压制文件名），优先取父目录名
      if (
        /^s\d{2}e\d{2}/i.test(leafWithoutExt) ||
        /^e?\d{1,3}(?:v\d)?$/i.test(leafWithoutExt) ||
        leafWithoutExt.length >= parent.length + 8
      ) {
        return parent;
      }
      return parent;
    }
  }
  return leafWithoutExt;
}

function extractDoubanId(text: string): string | null {
  const match = /(?:douban[:/=\-_]|subject\/)(\d{5,12})/i.exec(text);
  return match?.[1] ?? null;
}

function extractYear(text: string): number | null {
  const match = /(?:^|[（(\s._\-/])((?:19|20)\d{2})(?=[)）\s._\-/]|$)/.exec(text);
  if (!match?.[1]) return null;
  const year = Number(match[1]);
  return year >= 1900 && year <= 2099 ? year : null;
}

function normalizeMediaTypeHint(raw: string | undefined, entryPath: string): string | null {
  const val = (raw ?? "").trim().toLowerCase();
  if (val === "movie" || val === "电影") return "movie";
  if (val === "tv" || val === "series" || val === "电视剧" || val === "剧集") return "tv";
  if (val === "anime" || val === "动漫" || val === "动画" || val === "番剧") return "anime";

  if (/\/(?:动漫|番剧|anime)\b/i.test(entryPath)) return "anime";
  if (/\/(?:剧集|电视剧|美剧|韩剧|日剧|tv|series)\b/i.test(entryPath)) return "tv";
  if (/\/(?:电影|movies?)\b/i.test(entryPath)) return "movie";
  return null;
}

function matchLongestMount(
  entryPath: string,
  mountsDescending: readonly XiaoyaShareMountRecord[],
): XiaoyaShareMountRecord | null {
  const normalizedPath = normalizeMountPath(entryPath);
  for (const mount of mountsDescending) {
    if (mount.mountPath === "/") {
      return mount;
    }
    if (
      normalizedPath === mount.mountPath ||
      normalizedPath.startsWith(`${mount.mountPath}/`)
    ) {
      return mount;
    }
  }
  return null;
}

/**
 * 解析 `index.zip` 中的单行索引记录。
 * 兼容纯路径格式与 `\t` / `|` 分隔结构化格式。
 */
export function parseXiaoyaIndexLine(
  rawLine: string,
  context: XiaoyaIndexParseContext,
): XiaoyaIndexEntryRecord | null {
  const line = rawLine.trim();
  if (!line || line.startsWith("#") || line.startsWith("//")) {
    return null;
  }

  const cols = line.includes("\t")
    ? line.split("\t").map((s) => s.trim())
    : line.includes("|")
      ? line.split("|").map((s) => s.trim())
      : [line];

  const col0Lower = (cols[0] ?? "").toLowerCase();
  if (col0Lower === "entry_path" || col0Lower === "path") {
    return null;
  }

  const entryPath = normalizeMountPath(cols[0] ?? "");
  if (!entryPath) {
    return null;
  }

  let explicitTitle = "";
  let explicitDoubanId: string | null = null;
  let explicitMediaType: string | undefined;
  let explicitYear: number | null = null;
  let explicitSizeBytes: number | null = null;
  let explicitMountPath = "";
  let explicitShareKind: XiaoyaShareKind | null = null;
  let explicitShareId = "";
  let explicitSharePwd = "";
  let explicitFolderId = "";

  if (cols.length >= 2) {
    // 兼容两列 `path \t sizeBytes` 或结构化多列
    if (cols.length === 2 && /^\d+$/.test(cols[1] ?? "")) {
      const n = Number(cols[1]);
      if (Number.isSafeInteger(n) && n >= 0) {
        explicitSizeBytes = n;
      }
    } else {
      explicitTitle = cols[1] ?? "";
      const col2 = cols[2] ?? "";
      if (/^\d{5,12}$/.test(col2)) {
        explicitDoubanId = col2;
      } else {
        explicitDoubanId = extractDoubanId(col2);
      }
      explicitMediaType = cols[3];
      if (cols[4] && /^\d{4}$/.test(cols[4])) {
        const y = Number(cols[4]);
        if (y >= 1900 && y <= 2099) explicitYear = y;
      }
      if (cols[5] && /^\d+$/.test(cols[5])) {
        const s = Number(cols[5]);
        if (Number.isSafeInteger(s) && s >= 0) explicitSizeBytes = s;
      }
      if (cols[6]) explicitMountPath = normalizeMountPath(cols[6]);
      if (cols[7]) {
        const k = cols[7].toLowerCase();
        if (k === "115" || k === "quark" || k === "123") {
          explicitShareKind = k;
        }
      }
      if (cols[8]) explicitShareId = cols[8].trim();
      if (cols[9]) explicitSharePwd = cleanPasswordToken(cols[9]);
      if (cols[10]) explicitFolderId = cols[10].trim();
    }

    // 扫描各列是否内嵌了分享 URL
    for (let i = 1; i < cols.length; i += 1) {
      const urlInfo = extractShareInfoFromUrl(cols[i] ?? "");
      if (urlInfo) {
        explicitShareKind = urlInfo.shareKind;
        explicitShareId = urlInfo.shareId;
        explicitSharePwd = explicitSharePwd || urlInfo.sharePwd;
        break;
      }
    }
  }

  const matchedMount = explicitMountPath
    ? context.mountsDescending.find((m) => m.mountPath === explicitMountPath) ??
      matchLongestMount(entryPath, context.mountsDescending)
    : matchLongestMount(entryPath, context.mountsDescending);

  const shareKind = explicitShareKind ?? matchedMount?.shareKind ?? null;
  const shareId = explicitShareId || matchedMount?.shareId || "";
  const sharePwd = explicitSharePwd || matchedMount?.sharePwd || "";
  const folderId = explicitFolderId || matchedMount?.folderId || "";
  const mountPath = explicitMountPath || matchedMount?.mountPath || "";

  if (!shareKind || (!shareId && !mountPath)) {
    return null;
  }

  const rawTitle = explicitTitle.trim() || deriveTitleFromEntryPath(entryPath);
  if (!rawTitle) {
    return null;
  }

  const normalizedTitle = normalizeXiaoyaTitle(rawTitle);
  if (!normalizedTitle) {
    return null;
  }

  const doubanId = explicitDoubanId ?? extractDoubanId(line);
  const year = explicitYear ?? extractYear(rawTitle) ?? extractYear(entryPath);
  const mediaType = normalizeMediaTypeHint(explicitMediaType, entryPath);
  const entryKey = createHash("sha1")
    .update(`${shareKind}:${mountPath}:${entryPath}`)
    .digest("hex");

  return {
    entryKey,
    rawTitle,
    normalizedTitle,
    doubanId,
    mediaType,
    year,
    shareKind,
    mountPath,
    shareId,
    sharePwd,
    folderId,
    entryPath,
    fileSizeBytes: explicitSizeBytes,
    updatedAt: context.updatedAt,
  };
}

function buildConditionalHeaders(
  prevState: XiaoyaSyncFileState | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": "mediary-scout/1.0",
  };
  if (prevState?.etag) {
    headers["If-None-Match"] = prevState.etag;
  }
  if (prevState?.lastModified) {
    headers["If-Modified-Since"] = prevState.lastModified;
  }
  return headers;
}

function responseMetaFromHeaders(
  headers: Headers,
  prevState: XiaoyaSyncFileState | undefined,
): { etag: string | null; lastModified: string | null } {
  const etag = headers.get("etag") ?? prevState?.etag ?? null;
  const lastModified = headers.get("last-modified") ?? prevState?.lastModified ?? null;
  return { etag, lastModified };
}

function mergeSignal(
  timeoutMs: number,
  outerSignal?: AbortSignal,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return outerSignal ? AbortSignal.any([outerSignal, timeout]) : timeout;
}

/**
 * 小雅离线索引库增量同步：
 * - 演练模式（MEDIA_TRACK_REHEARSAL=1）严禁发起任何网络请求
 * - 依次拉取 `115share_list.txt`、`quarkshare_list.txt`、`123share_list.txt`（404 跳过）、`index.zip`
 * - 携带 ETag / Last-Modified 请求头，304 跳过解析与写库
 * - 200 时按 `source_file` 精准替换挂载，并通过流式 ZIP 解析每 1000 条批量入库
 */
export async function syncXiaoyaIndex(
  options: XiaoyaSyncOptions,
): Promise<XiaoyaSyncResult> {
  const env = options.env ?? process.env;
  const store = options.store;
  const nowFn = options.now ?? (() => new Date().toISOString());

  if (isXiaoyaRehearsalMode(env)) {
    const existing = await store.readSyncStatus().catch(() => createDefaultXiaoyaSyncStatus());
    return {
      status: existing,
      didNetworkRequest: false,
      skippedReason: "rehearsal_mode",
      updatedFiles: [],
      notModifiedFiles: [],
      skippedOptionalFiles: [],
      skippedRowCount: 0,
      errors: [],
    };
  }

  await store.ensureSchema();

  const baseUrl = normalizeXiaoyaBaseUrl(options.baseUrl ?? env.XIAOYA_BASE_URL);
  const fetchImpl = options.fetchImpl ?? fetch;
  const batchSize = options.batchSize ?? XIAOYA_SYNC_BATCH_SIZE;
  const shareListTimeoutMs = options.shareListTimeoutMs ?? DEFAULT_SHARE_LIST_TIMEOUT_MS;
  const indexZipTimeoutMs = options.indexZipTimeoutMs ?? DEFAULT_INDEX_ZIP_TIMEOUT_MS;

  const prevStatus = await store.readSyncStatus();
  const nextFiles: Record<string, XiaoyaSyncFileState> = { ...prevStatus.files };
  const updatedFiles: string[] = [];
  const notModifiedFiles: string[] = [];
  const skippedOptionalFiles: string[] = [];
  const errors: Array<{ fileName: string; message: string }> = [];
  let skippedRowCount = 0;

  // 1. 拉取并按 source_file 替换各网盘挂载列表
  for (const item of XIAOYA_SHARE_LIST_FILES) {
    const prevFileState = prevStatus.files[item.fileName];
    const url = `${baseUrl}/${item.fileName}`;
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        headers: buildConditionalHeaders(prevFileState),
        signal: mergeSignal(shareListTimeoutMs, options.signal),
      });

      if (response.status === 304) {
        const meta = responseMetaFromHeaders(response.headers, prevFileState);
        nextFiles[item.fileName] = {
          etag: meta.etag,
          lastModified: meta.lastModified,
          lastSyncedAt: prevFileState?.lastSyncedAt ?? nowFn(),
          rowCount: prevFileState?.rowCount ?? 0,
        };
        notModifiedFiles.push(item.fileName);
        continue;
      }

      if (response.status === 404 && item.optional) {
        skippedOptionalFiles.push(item.fileName);
        continue;
      }

      if (!response.ok) {
        errors.push({
          fileName: item.fileName,
          message: `HTTP ${response.status}`,
        });
        continue;
      }

      const text = await response.text();
      const syncedAt = nowFn();
      const parsed = parseXiaoyaShareListText(text, item.fileName, syncedAt);
      skippedRowCount += parsed.skippedCount;
      const inserted = await store.replaceMountsForSourceFile(
        item.fileName,
        parsed.mounts,
      );
      const meta = responseMetaFromHeaders(response.headers, undefined);
      nextFiles[item.fileName] = {
        etag: meta.etag,
        lastModified: meta.lastModified,
        lastSyncedAt: syncedAt,
        rowCount: inserted,
      };
      updatedFiles.push(item.fileName);
    } catch (error) {
      errors.push({
        fileName: item.fileName,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 2. 拉取并流式解压 index.zip，每 1000 条单事务批量入库
  {
    const prevZipState = prevStatus.files[XIAOYA_INDEX_ZIP_FILE];
    const url = `${baseUrl}/${XIAOYA_INDEX_ZIP_FILE}`;
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        headers: buildConditionalHeaders(prevZipState),
        signal: mergeSignal(indexZipTimeoutMs, options.signal),
      });

      if (response.status === 304) {
        const meta = responseMetaFromHeaders(response.headers, prevZipState);
        nextFiles[XIAOYA_INDEX_ZIP_FILE] = {
          etag: meta.etag,
          lastModified: meta.lastModified,
          lastSyncedAt: prevZipState?.lastSyncedAt ?? nowFn(),
          rowCount: prevZipState?.rowCount ?? 0,
        };
        notModifiedFiles.push(XIAOYA_INDEX_ZIP_FILE);
      } else if (!response.ok) {
        errors.push({
          fileName: XIAOYA_INDEX_ZIP_FILE,
          message: `HTTP ${response.status}`,
        });
      } else {
        const mountsDescending = await store.listMounts();
        const syncedAt = nowFn();
        const streamSource =
          response.body ?? new Uint8Array(await response.arrayBuffer());

        let batch: XiaoyaIndexEntryRecord[] = [];
        let indexedCount = 0;

        for await (const { line } of streamZipTextLines(streamSource, {
          ...(options.maxEntryBytes !== undefined
            ? { maxEntryBytes: options.maxEntryBytes }
            : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        })) {
          const entry = parseXiaoyaIndexLine(line, {
            mountsDescending,
            updatedAt: syncedAt,
          });
          if (!entry) {
            if (line.trim() && !line.trim().startsWith("#")) {
              skippedRowCount += 1;
            }
            continue;
          }
          batch.push(entry);
          if (batch.length >= batchSize) {
            await store.upsertIndexEntriesBatch(batch, batchSize);
            indexedCount += batch.length;
            batch = [];
          }
        }

        if (batch.length > 0) {
          await store.upsertIndexEntriesBatch(batch, batchSize);
          indexedCount += batch.length;
        }

        const meta = responseMetaFromHeaders(response.headers, undefined);
        nextFiles[XIAOYA_INDEX_ZIP_FILE] = {
          etag: meta.etag,
          lastModified: meta.lastModified,
          lastSyncedAt: syncedAt,
          rowCount: indexedCount,
        };
        updatedFiles.push(XIAOYA_INDEX_ZIP_FILE);
      }
    } catch (error) {
      errors.push({
        fileName: XIAOYA_INDEX_ZIP_FILE,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const counts = await store.getCounts();
  const syncedAt = nowFn();
  const lastResult: XiaoyaSyncStatus["lastResult"] =
    errors.length > 0
      ? "failed"
      : updatedFiles.length > 0
        ? "synced"
        : "not_modified";

  const nextStatus: XiaoyaSyncStatus = {
    lastSyncedAt: syncedAt,
    lastResult,
    lastError:
      errors.length > 0
        ? errors.map((e) => `${e.fileName}: ${e.message}`).join("; ")
        : null,
    mountCount: counts.mountCount,
    entryCount: counts.entryCount,
    files: nextFiles,
  };

  await store.writeSyncStatus(nextStatus);

  return {
    status: nextStatus,
    didNetworkRequest: true,
    updatedFiles,
    notModifiedFiles,
    skippedOptionalFiles,
    skippedRowCount,
    errors,
  };
}
