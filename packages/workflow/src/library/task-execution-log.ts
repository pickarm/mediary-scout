export type LibraryTaskStage =
  | "scan"
  | "identify"
  | "organize"
  | "system"
  | "strm"
  | "scrape"
  | "sync"
  | "delete";
export type LibraryTaskLogLevel = "info" | "success" | "warn" | "error";

export interface LibraryTaskProgressCount {
  done: number;
  total: number;
}

export interface LibraryTaskLogEntry {
  seq: number;
  timestamp: string;
  accountId: string;
  connectedStorageId: string;
  stage: LibraryTaskStage;
  level: LibraryTaskLogLevel;
  taskId?: string;
  fileName?: string;
  detail?: string;
  message: string;
  progress?: LibraryTaskProgressCount;
}

export interface LibraryLiveActivity {
  stage: LibraryTaskStage | "idle";
  activeFile: string | null;
  actionText: string | null;
  done: number | null;
  total: number | null;
  updatedAt: string;
}

export type LibraryTaskStreamEvent =
  | { type: "log"; entry: LibraryTaskLogEntry }
  | { type: "activity"; activity: LibraryLiveActivity };

export interface LibraryTaskScopeRef {
  accountId: string;
  connectedStorageId: string;
}

export interface EmitLibraryTaskLogInput {
  accountId: string;
  connectedStorageId: string;
  stage: LibraryTaskStage;
  level: LibraryTaskLogLevel;
  taskId?: string;
  fileName?: string;
  detail?: string;
  message: string;
  progress?: LibraryTaskProgressCount;
  timestamp?: string;
  activeFile?: string | null;
  actionText?: string | null;
}

type Listener = (event: LibraryTaskStreamEvent) => void;

interface ScopeBucket {
  logs: LibraryTaskLogEntry[];
  activity: LibraryLiveActivity | null;
  listeners: Set<Listener>;
  lastTouchedAt: number;
}

export type LibraryTaskLogSink = (entry: LibraryTaskLogEntry) => void;

interface LibraryTaskLogHub {
  seq: number;
  buckets: Map<string, ScopeBucket>;
  sinks?: Set<LibraryTaskLogSink>;
}

const MAX_LOGS_PER_SCOPE = 300;
const MAX_SCOPES = 64;
const GLOBAL_KEY = "__mediaryLibraryTaskLogHub_v1" as const;

function getHub(): LibraryTaskLogHub {
  const host = globalThis as typeof globalThis & { [GLOBAL_KEY]?: LibraryTaskLogHub };
  if (!host[GLOBAL_KEY]) {
    host[GLOBAL_KEY] = { seq: 0, buckets: new Map<string, ScopeBucket>(), sinks: new Set<LibraryTaskLogSink>() };
  }
  if (!host[GLOBAL_KEY]!.sinks) {
    host[GLOBAL_KEY]!.sinks = new Set<LibraryTaskLogSink>();
  }
  return host[GLOBAL_KEY]!;
}

function scopeKey(scope: LibraryTaskScopeRef): string {
  return `${scope.accountId}\0${scope.connectedStorageId}`;
}

function getOrCreateBucket(hub: LibraryTaskLogHub, scope: LibraryTaskScopeRef): ScopeBucket {
  const key = scopeKey(scope);
  const existing = hub.buckets.get(key);
  if (existing) {
    existing.lastTouchedAt = Date.now();
    return existing;
  }
  if (hub.buckets.size >= MAX_SCOPES) {
    let oldestKey: string | null = null;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [entryKey, entryBucket] of hub.buckets) {
      if (entryBucket.listeners.size > 0) continue;
      if (entryBucket.lastTouchedAt < oldestAt) {
        oldestAt = entryBucket.lastTouchedAt;
        oldestKey = entryKey;
      }
    }
    if (oldestKey !== null) {
      hub.buckets.delete(oldestKey);
    }
  }
  const bucket: ScopeBucket = {
    logs: [],
    activity: null,
    listeners: new Set<Listener>(),
    lastTouchedAt: Date.now(),
  };
  hub.buckets.set(key, bucket);
  return bucket;
}

function broadcast(bucket: ScopeBucket, event: LibraryTaskStreamEvent): void {
  for (const listener of [...bucket.listeners]) {
    try {
      listener(event);
    } catch {
      // 单个订阅者异常不得中断任务执行或其他订阅者接收
    }
  }
}

export function emitLibraryTaskLog(input: EmitLibraryTaskLogInput): LibraryTaskLogEntry {
  const hub = getHub();
  const bucket = getOrCreateBucket(hub, input);
  hub.seq += 1;
  const timestamp = input.timestamp ?? new Date().toISOString();
  const entry: LibraryTaskLogEntry = {
    seq: hub.seq,
    timestamp,
    accountId: input.accountId,
    connectedStorageId: input.connectedStorageId,
    stage: input.stage,
    level: input.level,
    ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
    ...(input.fileName !== undefined ? { fileName: input.fileName } : {}),
    ...(input.detail !== undefined ? { detail: input.detail } : {}),
    message: input.message,
    ...(input.progress !== undefined
      ? { progress: { done: input.progress.done, total: input.progress.total } }
      : {}),
  };

  bucket.logs.push(entry);
  if (bucket.logs.length > MAX_LOGS_PER_SCOPE) {
    bucket.logs.splice(0, bucket.logs.length - MAX_LOGS_PER_SCOPE);
  }

  if (
    input.actionText !== undefined
    || input.activeFile !== undefined
    || input.fileName !== undefined
    || input.progress !== undefined
  ) {
    const clearing = input.actionText === null;
    bucket.activity = {
      stage: clearing ? "idle" : input.stage,
      activeFile: clearing
        ? null
        : input.activeFile !== undefined
          ? input.activeFile
          : input.fileName ?? bucket.activity?.activeFile ?? null,
      actionText: clearing ? null : input.actionText ?? bucket.activity?.actionText ?? input.message,
      done: input.progress?.done ?? (clearing ? null : bucket.activity?.done ?? null),
      total: input.progress?.total ?? (clearing ? null : bucket.activity?.total ?? null),
      updatedAt: timestamp,
    };
  }

  broadcast(bucket, { type: "log", entry });
  if (hub.sinks && hub.sinks.size > 0) {
    for (const sink of [...hub.sinks]) {
      try {
        sink(entry);
      } catch {
        // 全局日志汇入失败不得中断业务任务执行
      }
    }
  }
  return entry;
}

export function updateLibraryLiveActivity(
  scope: LibraryTaskScopeRef,
  activity: Omit<LibraryLiveActivity, "updatedAt"> & { updatedAt?: string },
): LibraryLiveActivity {
  const hub = getHub();
  const bucket = getOrCreateBucket(hub, scope);
  const next: LibraryLiveActivity = {
    stage: activity.stage,
    activeFile: activity.activeFile,
    actionText: activity.actionText,
    done: activity.done,
    total: activity.total,
    updatedAt: activity.updatedAt ?? new Date().toISOString(),
  };
  bucket.activity = next;
  broadcast(bucket, { type: "activity", activity: { ...next } });
  return { ...next };
}

export function getLibraryTaskLogs(
  scope: LibraryTaskScopeRef,
  options?: { sinceSeq?: number; limit?: number },
): LibraryTaskLogEntry[] {
  const hub = getHub();
  const bucket = hub.buckets.get(scopeKey(scope));
  if (!bucket || bucket.logs.length === 0) return [];
  const sinceSeq = options?.sinceSeq;
  const filtered = sinceSeq !== undefined && Number.isFinite(sinceSeq)
    ? bucket.logs.filter((entry) => entry.seq > sinceSeq)
    : bucket.logs;
  const limit = options?.limit === undefined ? MAX_LOGS_PER_SCOPE : Math.max(0, Math.min(MAX_LOGS_PER_SCOPE, Math.floor(options.limit)));
  if (limit === 0) return [];
  const slice = filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered;
  return slice.map((entry) => ({
    ...entry,
    ...(entry.progress ? { progress: { ...entry.progress } } : {}),
  }));
}

export function getLibraryLiveActivity(scope: LibraryTaskScopeRef): LibraryLiveActivity | null {
  const hub = getHub();
  const bucket = hub.buckets.get(scopeKey(scope));
  if (!bucket?.activity) return null;
  return { ...bucket.activity };
}

export function subscribeLibraryTaskEvents(
  scope: LibraryTaskScopeRef,
  listener: Listener,
): () => void {
  const hub = getHub();
  const bucket = getOrCreateBucket(hub, scope);
  bucket.listeners.add(listener);
  return () => {
    bucket.listeners.delete(listener);
  };
}

export function registerLibraryTaskLogSink(sink: LibraryTaskLogSink): () => void {
  const hub = getHub();
  hub.sinks!.add(sink);
  return () => {
    hub.sinks?.delete(sink);
  };
}

export function resetLibraryTaskLogHubForTest(): void {
  const hub = getHub();
  hub.seq = 0;
  hub.buckets.clear();
  hub.sinks?.clear();
}
