import { randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readdir, readFile, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  formatBeijingDateKey,
  redactSensitiveString,
  redactSensitiveValue,
  sanitizePathForLog,
  SYSTEM_LOG_CATEGORY_LABELS,
  type SystemLogCategory,
  type SystemLogEntry,
  type SystemLogFileInfo,
  type SystemLogLevel,
  type SystemLogSource,
  type SystemLogStats,
} from "./system-log-redact";

const VALID_LOG_LEVELS = new Set<SystemLogLevel>(["info", "warn", "error"]);
const MAX_SINGLE_LINE_TAIL_BYTES = 4 * 1024 * 1024;

const DEFAULT_RETENTION_DAYS = 14;
const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 90;
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const MIN_MAX_FILE_MB = 1;
const MAX_MAX_FILE_MB = 100;
const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MIN_MAX_TOTAL_MB = 5;
const MAX_MAX_TOTAL_MB = 500;
const MAX_MEMORY_OPERATIONS = 500;
const MAX_MEMORY_ERRORS = 300;
const MAX_QUERY_LIMIT = 500;
const TAIL_READ_BYTES = 512 * 1024;
const DEFAULT_META_MAX_FILES = 4;
const DEFAULT_META_TAIL_BYTES = 256 * 1024;
const DEFAULT_META_MAX_ENTRIES = 500;
const LOG_FILE_NAME_PATTERN = /^(errors|operations)-(\d{4}-\d{2}-\d{2})(\.prev)?\.jsonl$/;
const GLOBAL_STORE_KEY = "__mediarySystemLogHub_v1" as const;

export const SYSTEM_ERRORS_LAST_SEEN_KEY = "system_errors_last_seen";

export interface SystemErrorMeta {
  unreadCount: number;
  latestAt: string | null;
  latestSummary: string | null;
  totalRecentErrors: number;
}

export interface SystemErrorMetaOptions {
  maxFiles?: number | undefined;
  maxTailBytes?: number | undefined;
  maxEntries?: number | undefined;
}

export interface RecordSystemLogInput {
  level: SystemLogLevel;
  category: SystemLogCategory;
  source: SystemLogSource;
  action: string;
  message: string;
  timestamp?: string;
  accountId?: string;
  method?: string;
  path?: string;
  statusCode?: number;
  durationMs?: number;
  errorName?: string;
  errorDigest?: string;
  stack?: string;
  context?: Record<string, unknown>;
}

export interface QuerySystemLogsOptions {
  scope?: "all" | "errors";
  date?: string;
  level?: SystemLogLevel;
  category?: SystemLogCategory;
  q?: string;
  limit?: number;
}

interface SystemLogHubState {
  operations: SystemLogEntry[];
  errors: SystemLogEntry[];
  writeChain: Promise<void>;
  lastCleanupDateKey: string | null;
  bytesSinceBudgetCheck: number;
  lastWriteError: string | null;
  todayDateKey: string;
  todayOperationCount: number;
  todayErrorCount: number;
  overrideLogDir?: string | null;
  overrideRetentionDays?: number;
  overrideMaxFileBytes?: number;
  overrideMaxTotalBytes?: number;
}

function getState(): SystemLogHubState {
  const host = globalThis as typeof globalThis & { [GLOBAL_STORE_KEY]?: SystemLogHubState };
  if (!host[GLOBAL_STORE_KEY]) {
    host[GLOBAL_STORE_KEY] = {
      operations: [],
      errors: [],
      writeChain: Promise.resolve(),
      lastCleanupDateKey: null,
      bytesSinceBudgetCheck: 0,
      lastWriteError: null,
      todayDateKey: formatBeijingDateKey(),
      todayOperationCount: 0,
      todayErrorCount: 0,
    };
  }
  return host[GLOBAL_STORE_KEY]!;
}

export function resolveSystemLogDir(): string | null {
  const state = getState();
  if (state.overrideLogDir !== undefined) {
    return state.overrideLogDir;
  }
  const configured = process.env.MEDIA_TRACK_LOG_DIR?.trim();
  if (configured) {
    return path.resolve(/*turbopackIgnore: true*/ configured);
  }
  const dataDir = process.env.MEDIA_TRACK_DATA_DIR?.trim();
  if (dataDir) {
    return path.resolve(/*turbopackIgnore: true*/ dataDir, "logs");
  }
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") {
    return null;
  }
  return path.join(/*turbopackIgnore: true*/ os.tmpdir(), "mediary-scout-logs");
}

export function resolveLogRetentionDays(): number {
  const state = getState();
  if (state.overrideRetentionDays !== undefined) {
    return state.overrideRetentionDays;
  }
  const raw = process.env.MEDIA_TRACK_LOG_RETENTION_DAYS?.trim();
  if (!raw) return DEFAULT_RETENTION_DAYS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_RETENTION_DAYS;
  return Math.max(MIN_RETENTION_DAYS, Math.min(MAX_RETENTION_DAYS, Math.floor(parsed)));
}

export function resolveMaxFileBytes(): number {
  const state = getState();
  if (state.overrideMaxFileBytes !== undefined) {
    return state.overrideMaxFileBytes;
  }
  const raw = process.env.MEDIA_TRACK_LOG_MAX_FILE_MB?.trim();
  if (!raw) return DEFAULT_MAX_FILE_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_FILE_BYTES;
  const mb = Math.max(MIN_MAX_FILE_MB, Math.min(MAX_MAX_FILE_MB, Math.floor(parsed)));
  return mb * 1024 * 1024;
}

export function resolveMaxTotalBytes(): number {
  const state = getState();
  if (state.overrideMaxTotalBytes !== undefined) {
    return state.overrideMaxTotalBytes;
  }
  const raw = process.env.MEDIA_TRACK_LOG_MAX_TOTAL_MB?.trim();
  if (!raw) return DEFAULT_MAX_TOTAL_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_TOTAL_BYTES;
  const mb = Math.max(MIN_MAX_TOTAL_MB, Math.min(MAX_MAX_TOTAL_MB, Math.floor(parsed)));
  return mb * 1024 * 1024;
}

function isErrorLike(level: SystemLogLevel): boolean {
  return level === "warn" || level === "error";
}

function rollDayCountersIfNeeded(state: SystemLogHubState, dateKey: string): void {
  if (state.todayDateKey !== dateKey) {
    state.todayDateKey = dateKey;
    state.todayOperationCount = 0;
    state.todayErrorCount = 0;
  }
}

function pushBounded(list: SystemLogEntry[], entry: SystemLogEntry, maxSize: number): void {
  list.push(entry);
  if (list.length > maxSize) {
    list.splice(0, list.length - maxSize);
  }
}

function enqueueDiskWrite(entry: SystemLogEntry): void {
  const logDir = resolveSystemLogDir();
  if (!logDir) return;
  const state = getState();
  const maxFileBytes = resolveMaxFileBytes();
  const maxTotalBytes = resolveMaxTotalBytes();
  const retentionDays = resolveLogRetentionDays();
  const line = `${JSON.stringify(entry)}\n`;
  const lineBytes = Buffer.byteLength(line, "utf8");
  const checkThreshold = Math.min(256 * 1024, Math.max(256, Math.floor(maxTotalBytes / 4)));

  state.writeChain = state.writeChain
    .then(async () => {
      await mkdir(/*turbopackIgnore: true*/ logDir, { recursive: true });
      const operationPath = path.join(/*turbopackIgnore: true*/ logDir, `operations-${entry.dateKey}.jsonl`);
      let rotated = await appendWithRotation(operationPath, line, maxFileBytes);
      let writtenBytes = lineBytes;
      if (isErrorLike(entry.level)) {
        const errorPath = path.join(/*turbopackIgnore: true*/ logDir, `errors-${entry.dateKey}.jsonl`);
        const errorRotated = await appendWithRotation(errorPath, line, maxFileBytes);
        rotated = rotated || errorRotated;
        writtenBytes += lineBytes;
      }
      state.bytesSinceBudgetCheck += writtenBytes;
      let shouldCheckBudget = rotated || state.bytesSinceBudgetCheck >= checkThreshold;
      if (state.lastCleanupDateKey !== entry.dateKey) {
        state.lastCleanupDateKey = entry.dateKey;
        await cleanupExpiredLogFiles(logDir, retentionDays);
        shouldCheckBudget = true;
      }
      if (shouldCheckBudget) {
        await enforceTotalLogSizeBudget(logDir, maxTotalBytes, entry.dateKey);
        state.bytesSinceBudgetCheck = 0;
      }
      state.lastWriteError = null;
    })
    .catch((error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      state.lastWriteError = redactSensitiveString(msg, 300);
    });
}

async function appendWithRotation(filePath: string, line: string, maxFileBytes: number): Promise<boolean> {
  let rotated = false;
  try {
    const fileStat = await stat(/*turbopackIgnore: true*/ filePath);
    if (fileStat.size >= maxFileBytes) {
      const rotatedPath = filePath.replace(/\.jsonl$/, ".prev.jsonl");
      await rename(/*turbopackIgnore: true*/ filePath, /*turbopackIgnore: true*/ rotatedPath);
      rotated = true;
    }
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code !== "ENOENT") {
      throw error;
    }
  }
  await appendFile(/*turbopackIgnore: true*/ filePath, line, "utf8");
  return rotated;
}

function pruningPriority(file: SystemLogFileInfo): number {
  if (file.kind === "operations" && file.isRotated) return 0;
  if (file.kind === "operations" && !file.isRotated) return 1;
  if (file.kind === "errors" && file.isRotated) return 2;
  return 3;
}

async function listLogFilesInDir(logDir: string): Promise<SystemLogFileInfo[]> {
  const names = await readdir(/*turbopackIgnore: true*/ logDir).catch(() => [] as string[]);
  const files: SystemLogFileInfo[] = [];
  for (const name of names) {
    const match = LOG_FILE_NAME_PATTERN.exec(name);
    if (!match) continue;
    const fileStat = await stat(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ logDir, name)).catch(() => null);
    if (!fileStat || !fileStat.isFile()) continue;
    files.push({
      fileName: name,
      kind: match[1] as "errors" | "operations",
      dateKey: match[2]!,
      isRotated: Boolean(match[3]),
      sizeBytes: fileStat.size,
      updatedAt: fileStat.mtime.toISOString(),
    });
  }
  return files;
}

async function enforceTotalLogSizeBudget(
  logDir: string,
  maxTotalBytes: number,
  todayDateKey: string,
): Promise<void> {
  const files = await listLogFilesInDir(logDir);
  let totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
  if (totalBytes <= maxTotalBytes) return;

  const evictable = files
    .filter((file) => !(file.dateKey === todayDateKey && !file.isRotated))
    .sort((a, b) => {
      const pa = pruningPriority(a);
      const pb = pruningPriority(b);
      if (pa !== pb) return pa - pb;
      if (a.dateKey !== b.dateKey) return a.dateKey.localeCompare(b.dateKey);
      return a.fileName.localeCompare(b.fileName);
    });

  for (const target of evictable) {
    if (totalBytes <= maxTotalBytes) break;
    await unlink(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ logDir, target.fileName)).catch(() => undefined);
    totalBytes -= target.sizeBytes;
  }
}

async function cleanupExpiredLogFiles(logDir: string, retentionDays: number): Promise<void> {
  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const names = await readdir(/*turbopackIgnore: true*/ logDir).catch(() => [] as string[]);
  for (const name of names) {
    const match = LOG_FILE_NAME_PATTERN.exec(name);
    if (!match) continue;
    const dateKey = match[2]!;
    const fileTs = Date.parse(`${dateKey}T23:59:59+08:00`);
    if (Number.isFinite(fileTs) && fileTs < cutoffMs) {
      await unlink(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ logDir, name)).catch(() => undefined);
    }
  }
}

export function recordSystemLog(input: RecordSystemLogInput): SystemLogEntry {
  const nowDate = input.timestamp ? new Date(input.timestamp) : new Date();
  const safeDate = Number.isFinite(nowDate.getTime()) ? nowDate : new Date();
  const timestamp = safeDate.toISOString();
  const dateKey = formatBeijingDateKey(safeDate);

  const sanitizedContext = input.context
    ? (redactSensitiveValue(input.context) as Record<string, unknown>)
    : undefined;

  const entry: SystemLogEntry = {
    id: randomUUID(),
    timestamp,
    dateKey,
    level: input.level,
    category: input.category,
    source: input.source,
    action: redactSensitiveString(input.action.trim() || "系统操作", 120),
    message: redactSensitiveString(input.message.trim() || input.action.trim() || "无详细信息", 2000),
    ...(input.accountId ? { accountId: redactSensitiveString(input.accountId, 120) } : {}),
    ...(input.method ? { method: input.method.toUpperCase().slice(0, 16) } : {}),
    ...(input.path ? { path: sanitizePathForLog(input.path) } : {}),
    ...(typeof input.statusCode === "number" && Number.isFinite(input.statusCode)
      ? { statusCode: Math.trunc(input.statusCode) }
      : {}),
    ...(typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
      ? { durationMs: Math.max(0, Math.round(input.durationMs)) }
      : {}),
    ...(input.errorName ? { errorName: redactSensitiveString(input.errorName, 120) } : {}),
    ...(input.errorDigest ? { errorDigest: redactSensitiveString(input.errorDigest, 120) } : {}),
    ...(input.stack ? { stack: redactSensitiveString(input.stack, 3000) } : {}),
    ...(sanitizedContext && Object.keys(sanitizedContext).length > 0 ? { context: sanitizedContext } : {}),
  };

  const state = getState();
  rollDayCountersIfNeeded(state, formatBeijingDateKey());
  if (entry.dateKey === state.todayDateKey) {
    state.todayOperationCount += 1;
    if (isErrorLike(entry.level)) {
      state.todayErrorCount += 1;
    }
  }

  pushBounded(state.operations, entry, MAX_MEMORY_OPERATIONS);
  if (isErrorLike(entry.level)) {
    pushBounded(state.errors, entry, MAX_MEMORY_ERRORS);
  }
  enqueueDiskWrite(entry);
  return entry;
}

export async function flushSystemLogWrites(): Promise<void> {
  await getState().writeChain;
}

async function readTailLines(filePath: string, maxBytes: number): Promise<string[]> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(/*turbopackIgnore: true*/ filePath, "r");
    const fileStat = await handle.stat();
    if (fileStat.size <= 0) return [];
    const hardCap = Math.min(fileStat.size, Math.max(maxBytes, MAX_SINGLE_LINE_TAIL_BYTES));
    let windowBytes = Math.min(fileStat.size, maxBytes);

    while (true) {
      const offset = Math.max(0, fileStat.size - windowBytes);
      const hasPrevByte = offset > 0;
      const readOffset = hasPrevByte ? offset - 1 : 0;
      const readLength = windowBytes + (hasPrevByte ? 1 : 0);
      const buffer = Buffer.alloc(readLength);
      const { bytesRead } = await handle.read(buffer, 0, readLength, readOffset);
      if (bytesRead <= 0) return [];

      // 仅当 offset 前一字节不是换行符时，才说明起始位置落在行中间
      const startsAtLineBoundary = !hasPrevByte || buffer[0] === 0x0a;
      const slice = hasPrevByte ? buffer.subarray(1, bytesRead) : buffer.subarray(0, bytesRead);
      const lines = slice.toString("utf8").split(/\r?\n/);

      if (startsAtLineBoundary) {
        return lines.filter((line) => line.trim().length > 0);
      }

      const nonEmptyLines = lines.filter((line) => line.trim().length > 0);
      if (nonEmptyLines.length <= 1) {
        const candidate = nonEmptyLines[0];
        if (candidate && parseEntryLine(candidate) !== null) {
          return [candidate];
        }
        if (windowBytes < hardCap) {
          windowBytes = Math.min(hardCap, windowBytes * 2);
          continue;
        }
        return candidate && parseEntryLine(candidate) !== null ? [candidate] : [];
      }

      const firstLine = lines[0] ?? "";
      if (firstLine.trim().length === 0 || parseEntryLine(firstLine) === null) {
        lines.shift();
      }
      return lines.filter((line) => line.trim().length > 0);
    }
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function parseEntryLine(line: string): SystemLogEntry | null {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.id !== "string" || typeof obj.timestamp !== "string" || typeof obj.message !== "string") {
      return null;
    }
    if (typeof obj.level !== "string" || !VALID_LOG_LEVELS.has(obj.level as SystemLogLevel)) {
      return null;
    }
    const safeAction = typeof obj.action === "string" ? obj.action : "";
    const safeCategory =
      typeof obj.category === "string" && obj.category in SYSTEM_LOG_CATEGORY_LABELS
        ? (obj.category as SystemLogCategory)
        : "system";
    return {
      ...obj,
      level: obj.level as SystemLogLevel,
      category: safeCategory,
      action: safeAction,
    } as unknown as SystemLogEntry;
  } catch {
    return null;
  }
}

export async function listSystemLogFiles(): Promise<SystemLogFileInfo[]> {
  const logDir = resolveSystemLogDir();
  if (!logDir) return [];
  const files = await listLogFilesInDir(logDir);
  files.sort((a, b) => {
    if (a.dateKey !== b.dateKey) return b.dateKey.localeCompare(a.dateKey);
    if (a.kind !== b.kind) return a.kind === "errors" ? -1 : 1;
    if (a.isRotated !== b.isRotated) return a.isRotated ? 1 : -1;
    return a.fileName.localeCompare(b.fileName);
  });
  return files;
}

function isSuppressedErrorEntry(entry: SystemLogEntry): boolean {
  return (
    entry.level === "warn" &&
    entry.category === "auth" &&
    entry.action === "拦截未登录访问"
  );
}

export async function querySystemLogs(options: QuerySystemLogsOptions = {}): Promise<SystemLogEntry[]> {
  const scope = options.scope === "all" ? "all" : "errors";
  const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, Math.floor(options.limit ?? 100)));
  const dateFilter = options.date && /^\d{4}-\d{2}-\d{2}$/.test(options.date) ? options.date : null;
  const keyword = options.q?.trim().toLowerCase() ?? "";

  const state = getState();
  const byId = new Map<string, SystemLogEntry>();

  const diskEntries: SystemLogEntry[] = [];
  const logDir = resolveSystemLogDir();
  if (logDir) {
    const allFiles = await listSystemLogFiles();
    const targetKind: "errors" | "operations" = scope === "errors" ? "errors" : "operations";
    const candidates = allFiles.filter(
      (file) => file.kind === targetKind && (!dateFilter || file.dateKey === dateFilter),
    );
    const chosen = dateFilter ? candidates : candidates.slice(0, 4);
    for (const file of chosen) {
      const lines = await readTailLines(path.join(/*turbopackIgnore: true*/ logDir, file.fileName), TAIL_READ_BYTES);
      for (const line of lines) {
        const entry = parseEntryLine(line);
        if (entry) diskEntries.push(entry);
      }
    }
  }

  for (const entry of diskEntries) {
    byId.set(entry.id, entry);
  }
  const memoryList = scope === "errors" ? state.errors : state.operations;
  for (const entry of memoryList) {
    byId.set(entry.id, entry);
  }

  const filtered: SystemLogEntry[] = [];
  for (const entry of byId.values()) {
    if (scope === "errors" && (!isErrorLike(entry.level) || isSuppressedErrorEntry(entry))) continue;
    if (dateFilter && entry.dateKey !== dateFilter) continue;
    if (options.level && entry.level !== options.level) continue;
    if (options.category && entry.category !== options.category) continue;
    if (keyword) {
      const categoryLabel = SYSTEM_LOG_CATEGORY_LABELS[entry.category] ?? "";
      const haystack = [
        typeof entry.action === "string" ? entry.action : "",
        typeof entry.message === "string" ? entry.message : "",
        entry.path ?? "",
        entry.method ?? "",
        entry.errorName ?? "",
        entry.errorDigest ?? "",
        entry.category,
        categoryLabel,
        entry.source,
        entry.statusCode !== undefined ? String(entry.statusCode) : "",
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(keyword)) continue;
    }
    filtered.push(entry);
  }

  filtered.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  return filtered.slice(0, limit);
}

export async function readSystemLogFileForDownload(
  fileName: string,
): Promise<{ fileName: string; content: string; sizeBytes: number } | null> {
  if (!LOG_FILE_NAME_PATTERN.test(fileName)) {
    throw new Error("非法日志文件名");
  }
  const logDir = resolveSystemLogDir();
  if (!logDir) return null;
  const resolvedDir = path.resolve(/*turbopackIgnore: true*/ logDir);
  const fullPath = path.resolve(/*turbopackIgnore: true*/ resolvedDir, fileName);
  if (path.dirname(fullPath) !== resolvedDir) {
    throw new Error("非法日志文件路径");
  }
  try {
    const fileStat = await stat(/*turbopackIgnore: true*/ fullPath);
    if (!fileStat.isFile()) return null;
    const content = await readFile(/*turbopackIgnore: true*/ fullPath, "utf8");
    return { fileName, content, sizeBytes: fileStat.size };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "ENOENT") return null;
    throw error;
  }
}

function summarizeErrorEntry(entry: SystemLogEntry): string {
  const action = typeof entry.action === "string" ? entry.action.trim() : "";
  const message =
    typeof entry.message === "string" ? entry.message.trim().replace(/\s+/g, " ") : "";
  const combined = action && message && message !== action ? `${action}：${message}` : message || action || "系统异常";
  const codePoints = Array.from(combined);
  return codePoints.length > 160 ? `${codePoints.slice(0, 159).join("")}…` : combined;
}

/**
 * 轻量统计近期错误/警告元数据（严格有界尾读磁盘文件并与内存去重，绝不将超大日志全量读入内存）。
 * 文件不存在或不可读时优雅返回 0 / null。
 */
export async function getSystemErrorMeta(
  sinceIso?: string | null,
  options: SystemErrorMetaOptions = {},
): Promise<SystemErrorMeta> {
  const maxFiles = Math.max(1, Math.min(16, Math.floor(options.maxFiles ?? DEFAULT_META_MAX_FILES)));
  const maxTailBytes = Math.max(
    1024,
    Math.min(1024 * 1024, Math.floor(options.maxTailBytes ?? DEFAULT_META_TAIL_BYTES)),
  );
  const maxEntries = Math.max(1, Math.min(2000, Math.floor(options.maxEntries ?? DEFAULT_META_MAX_ENTRIES)));

  const state = getState();
  const byId = new Map<string, SystemLogEntry>();
  const logDir = resolveSystemLogDir();
  if (logDir) {
    const allFiles = await listSystemLogFiles();
    const errorFiles = allFiles.filter((file) => file.kind === "errors").slice(0, maxFiles);
    for (const file of errorFiles) {
      const lines = await readTailLines(path.join(/*turbopackIgnore: true*/ logDir, file.fileName), maxTailBytes);
      for (const line of lines) {
        const entry = parseEntryLine(line);
        if (entry && isErrorLike(entry.level) && !isSuppressedErrorEntry(entry)) {
          byId.set(entry.id, entry);
        }
      }
    }
  }

  for (const entry of state.errors) {
    if (isErrorLike(entry.level) && !isSuppressedErrorEntry(entry)) {
      byId.set(entry.id, entry);
    }
  }

  const validEntries: Array<{ entry: SystemLogEntry; ts: number }> = [];
  for (const entry of byId.values()) {
    const ts = Date.parse(entry.timestamp);
    if (!Number.isFinite(ts)) continue;
    validEntries.push({ entry, ts });
  }

  validEntries.sort((a, b) => {
    if (b.ts !== a.ts) return b.ts - a.ts;
    return b.entry.id.localeCompare(a.entry.id);
  });

  const recent = validEntries.slice(0, maxEntries);
  if (recent.length === 0) {
    return {
      unreadCount: 0,
      latestAt: null,
      latestSummary: null,
      totalRecentErrors: 0,
    };
  }

  const latest = recent[0]!.entry;
  const trimmedSince = sinceIso?.trim() ?? "";
  const sinceMs = trimmedSince ? Date.parse(trimmedSince) : NaN;
  const unreadCount = Number.isFinite(sinceMs)
    ? recent.filter((item) => item.ts > sinceMs).length
    : recent.length;

  return {
    unreadCount,
    latestAt: latest.timestamp,
    latestSummary: summarizeErrorEntry(latest),
    totalRecentErrors: recent.length,
  };
}

export async function getSystemLogStats(): Promise<SystemLogStats> {
  const state = getState();
  const todayDateKey = formatBeijingDateKey();
  rollDayCountersIfNeeded(state, todayDateKey);
  const logDir = resolveSystemLogDir();
  const files = await listSystemLogFiles();
  const totalSizeBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);

  return {
    logDir,
    diskEnabled: Boolean(logDir),
    retentionDays: resolveLogRetentionDays(),
    todayDateKey,
    todayOperationCount: state.todayOperationCount,
    todayErrorCount: state.todayErrorCount,
    fileCount: files.length,
    totalSizeBytes,
    maxTotalBytes: resolveMaxTotalBytes(),
    maxFileBytes: resolveMaxFileBytes(),
    lastWriteError: state.lastWriteError,
  };
}

export function resetSystemLogStoreForTest(options?: {
  logDir?: string | null;
  retentionDays?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}): void {
  const host = globalThis as typeof globalThis & { [GLOBAL_STORE_KEY]?: SystemLogHubState };
  host[GLOBAL_STORE_KEY] = {
    operations: [],
    errors: [],
    writeChain: Promise.resolve(),
    lastCleanupDateKey: null,
    bytesSinceBudgetCheck: 0,
    lastWriteError: null,
    todayDateKey: formatBeijingDateKey(),
    todayOperationCount: 0,
    todayErrorCount: 0,
    ...(options?.logDir !== undefined ? { overrideLogDir: options.logDir } : {}),
    ...(options?.retentionDays !== undefined ? { overrideRetentionDays: options.retentionDays } : {}),
    ...(options?.maxFileBytes !== undefined ? { overrideMaxFileBytes: options.maxFileBytes } : {}),
    ...(options?.maxTotalBytes !== undefined ? { overrideMaxTotalBytes: options.maxTotalBytes } : {}),
  };
}
