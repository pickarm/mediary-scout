import type { Pool } from "pg";
import {
  getLibraryLiveActivity,
  getLibraryTaskLogs,
  type LibraryTaskLogEntry,
  type LibraryTaskLogLevel,
  type LibraryTaskStage,
  type ScanScope,
} from "@media-track/workflow/library";
import { getStorageActiveOrganizationWork, type OrganizationWorkStage } from "./library-organization-runtime";

export type LibraryPhaseStatus =
  | "idle"
  | "running"
  | "completed"
  | "partial"
  | "failed"
  | "paused"
  | "cancelled";

export interface LibraryExecutionPhaseProgress {
  status: LibraryPhaseStatus;
  done: number;
  total: number;
  percent: number;
  summary: string;
}

export interface LibraryExecutionSnapshot {
  storageId: string;
  observedAt: string;
  hasActiveWork: boolean;
  stage: OrganizationWorkStage;
  overallPercent: number;
  headline: string;
  activeFile: string | null;
  actionText: string | null;
  phases: {
    scan: LibraryExecutionPhaseProgress;
    identify: LibraryExecutionPhaseProgress;
    organize: LibraryExecutionPhaseProgress;
  };
  logs: LibraryTaskLogEntry[];
  lastSeq: number;
}

export interface GetLibraryExecutionSnapshotOptions {
  sinceSeq?: number;
  includeColdLogs?: boolean;
  logLimit?: number;
  nowMs?: number;
}

const LIVE_ACTIVITY_STALE_MS = 3 * 60_000;
const COLD_LOG_TRIGGER_THRESHOLD = 20;
const DEFAULT_LOG_LIMIT = 200;

export function createIdleExecutionSnapshot(storageId: string, observedAt = new Date().toISOString()): LibraryExecutionSnapshot {
  return {
    storageId,
    observedAt,
    hasActiveWork: false,
    stage: "idle",
    overallPercent: 0,
    headline: "当前空闲，等待启动扫描、识别或整理任务",
    activeFile: null,
    actionText: null,
    phases: {
      scan: { status: "idle", done: 0, total: 0, percent: 0, summary: "尚未运行" },
      identify: { status: "idle", done: 0, total: 0, percent: 0, summary: "尚未运行" },
      organize: { status: "idle", done: 0, total: 0, percent: 0, summary: "尚未运行" },
    },
    logs: [],
    lastSeq: 0,
  };
}

function calcPercent(done: number, total: number, status: LibraryPhaseStatus): number {
  if (status === "completed") return 100;
  if (total <= 0) return status === "running" ? 5 : 0;
  const raw = Math.round((Math.min(done, total) / total) * 100);
  if (status === "running") return Math.max(3, Math.min(99, raw));
  return Math.max(0, Math.min(100, raw));
}

function normalizeScanStatus(status: string | undefined): LibraryPhaseStatus {
  if (!status) return "idle";
  if (status === "queued" || status === "running" || status === "cancelling") return "running";
  if (status === "completed" || status === "partial" || status === "failed" || status === "paused" || status === "cancelled") {
    return status;
  }
  return "idle";
}

function normalizeJobStatus(status: string | undefined): LibraryPhaseStatus {
  if (!status) return "idle";
  if (status === "waiting" || status === "pending" || status === "running") return "running";
  if (status === "completed" || status === "failed" || status === "cancelled") return status;
  return "idle";
}

function normalizePlanStatus(status: string | undefined, runningCount: number, plannedCount: number): LibraryPhaseStatus {
  if (runningCount > 0) return "running";
  if (!status) return plannedCount > 0 ? "running" : "idle";
  if (status === "running") return "running";
  if (status === "completed" || status === "failed" || status === "paused") return status;
  if (status === "planned") return plannedCount > 0 ? "paused" : "idle";
  return "idle";
}

function formatNumber(n: number): string {
  return n.toLocaleString("en-US");
}

function buildPhaseText(done: number, total: number, prefix: string): string {
  return `${prefix} ${formatNumber(done)} / ${formatNumber(total)}`;
}

async function queryIdentifyProgress(
  pool: Pool,
  scope: ScanScope,
  fallbackTaskId: string | null,
): Promise<{ taskId: string | null; status: LibraryPhaseStatus; totalFiles: number; confirmed: number; pending: number; ignored: number; failed: number }> {
  const activeJobRes = await pool
    .query<{ task_id: string; status: string }>(
      `SELECT task_id, status
         FROM library_identification_jobs
        WHERE account_id=$1 AND connected_storage_id=$2
          AND task_id NOT LIKE 'msg\\_%' ESCAPE '\\'
          AND status IN ('running','pending','waiting')
        ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                 updated_at DESC, task_id DESC
        LIMIT 1`,
      [scope.accountId, scope.connectedStorageId],
    )
    .catch(() => ({ rows: [] as Array<{ task_id: string; status: string }> }));

  let taskId = activeJobRes.rows[0]?.task_id ?? null;
  let jobStatus = activeJobRes.rows[0]?.status;

  if (!taskId && fallbackTaskId) {
    taskId = fallbackTaskId;
    const jobRes = await pool
      .query<{ status: string }>(
        `SELECT status FROM library_identification_jobs
          WHERE account_id=$1 AND connected_storage_id=$2 AND task_id=$3`,
        [scope.accountId, scope.connectedStorageId, taskId],
      )
      .catch(() => ({ rows: [] as Array<{ status: string }> }));
    jobStatus = jobRes.rows[0]?.status;
  }

  if (!taskId) {
    return { taskId: null, status: "idle", totalFiles: 0, confirmed: 0, pending: 0, ignored: 0, failed: 0 };
  }

  const [totalRes, groupRes] = await Promise.all([
    pool
      .query<{ count: string }>(
        `SELECT count(*)::text AS count
           FROM library_scan_task_files
          WHERE account_id=$1 AND connected_storage_id=$2 AND task_id=$3 AND is_directory=false`,
        [scope.accountId, scope.connectedStorageId, taskId],
      )
      .catch(() => ({ rows: [{ count: "0" }] })),
    pool
      .query<{ status: string; count: string }>(
        `SELECT status, count(*)::text AS count
           FROM library_scan_identifications
          WHERE account_id=$1 AND connected_storage_id=$2 AND task_id=$3
          GROUP BY status`,
        [scope.accountId, scope.connectedStorageId, taskId],
      )
      .catch(() => ({ rows: [] as Array<{ status: string; count: string }> })),
  ]);

  let confirmed = 0;
  let pending = 0;
  let ignored = 0;
  let failed = 0;
  for (const row of groupRes.rows) {
    const count = Number(row.count);
    if (row.status === "confirmed") confirmed += count;
    else if (row.status === "pending") pending += count;
    else if (row.status === "ignored") ignored += count;
    else if (row.status === "failed") failed += count;
  }
  const done = confirmed + pending + ignored + failed;
  const totalFiles = Math.max(Number(totalRes.rows[0]?.count ?? 0), done);
  const status = normalizeJobStatus(jobStatus);
  return { taskId, status, totalFiles, confirmed, pending, ignored, failed };
}

async function queryOrganizeProgress(
  pool: Pool,
  scope: ScanScope,
  fallbackTaskId: string | null,
): Promise<{
  status: LibraryPhaseStatus;
  verified: number;
  failed: number;
  running: number;
  planned: number;
  runningSample: { originalName: string; targetRelativePath: string } | null;
}> {
  const activePlanRes = await pool
    .query<{ task_id: string; operation_key: string; status: string }>(
      `SELECT task_id, operation_key, status
         FROM library_organization_plans
        WHERE account_id=$1 AND connected_storage_id=$2
          AND (status='running' OR (execute_requested=true AND status IN ('planned','paused')))
        ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, updated_at DESC
        LIMIT 1`,
      [scope.accountId, scope.connectedStorageId],
    )
    .catch(() => ({ rows: [] as Array<{ task_id: string; operation_key: string; status: string }> }));

  let taskId = activePlanRes.rows[0]?.task_id ?? null;
  let planStatus = activePlanRes.rows[0]?.status;
  let operationKey: string | null = activePlanRes.rows[0]?.operation_key ?? null;

  if (!taskId) {
    const latestPlanRes = await pool
      .query<{ task_id: string; operation_key: string; status: string }>(
        `SELECT task_id, operation_key, status
           FROM library_organization_plans
          WHERE account_id=$1 AND connected_storage_id=$2
            AND ($3::text IS NULL OR task_id=$3)
          ORDER BY updated_at DESC
          LIMIT 1`,
        [scope.accountId, scope.connectedStorageId, fallbackTaskId],
      )
      .catch(() => ({ rows: [] as Array<{ task_id: string; operation_key: string; status: string }> }));
    if (latestPlanRes.rows[0]) {
      taskId = latestPlanRes.rows[0].task_id;
      operationKey = latestPlanRes.rows[0].operation_key;
      planStatus = latestPlanRes.rows[0].status;
    } else if (fallbackTaskId) {
      taskId = fallbackTaskId;
    }
  }

  if (!taskId) {
    return { status: "idle", verified: 0, failed: 0, running: 0, planned: 0, runningSample: null };
  }

  const [countsRes, runningSampleRes] = await Promise.all([
    pool
      .query<{ status: string; count: string }>(
        `SELECT status, count(*)::text AS count
           FROM library_organization_operations
          WHERE account_id=$1 AND connected_storage_id=$2 AND task_id=$3
            AND ($4::text IS NULL OR operation_key=$4)
          GROUP BY status`,
        [scope.accountId, scope.connectedStorageId, taskId, operationKey],
      )
      .catch(() => ({ rows: [] as Array<{ status: string; count: string }> })),
    pool
      .query<{ original_name: string; target_relative_path: string }>(
        `SELECT original_name, target_relative_path
           FROM library_organization_operations
          WHERE account_id=$1 AND connected_storage_id=$2 AND task_id=$3
            AND ($4::text IS NULL OR operation_key=$4)
            AND status='running'
          ORDER BY updated_at DESC
          LIMIT 1`,
        [scope.accountId, scope.connectedStorageId, taskId, operationKey],
      )
      .catch(() => ({ rows: [] as Array<{ original_name: string; target_relative_path: string }> })),
  ]);

  let verified = 0;
  let failed = 0;
  let running = 0;
  let planned = 0;
  for (const row of countsRes.rows) {
    const count = Number(row.count);
    if (row.status === "verified") verified += count;
    else if (row.status === "failed") failed += count;
    else if (row.status === "running") running += count;
    else if (row.status === "planned") planned += count;
  }

  const runningSample = runningSampleRes.rows[0]
    ? {
        originalName: runningSampleRes.rows[0].original_name,
        targetRelativePath: runningSampleRes.rows[0].target_relative_path,
      }
    : null;

  return {
    status: normalizePlanStatus(planStatus, running, planned),
    verified,
    failed,
    running,
    planned,
    runningSample,
  };
}

function toIsoTimestamp(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return new Date().toISOString();
}

async function queryColdLogs(pool: Pool, scope: ScanScope): Promise<LibraryTaskLogEntry[]> {
  const [orgRes, idRes] = await Promise.all([
    pool
      .query<{
        task_id: string;
        original_name: string;
        target_relative_path: string;
        status: string;
        error: string | null;
        updated_at: string | Date;
      }>(
        `SELECT task_id, original_name, target_relative_path, status, error, updated_at
           FROM library_organization_operations
          WHERE account_id=$1 AND connected_storage_id=$2
            AND status IN ('verified','failed','running')
          ORDER BY updated_at DESC
          LIMIT 15`,
        [scope.accountId, scope.connectedStorageId],
      )
      .catch(() => ({
        rows: [] as Array<{
          task_id: string;
          original_name: string;
          target_relative_path: string;
          status: string;
          error: string | null;
          updated_at: string | Date;
        }>,
      })),
    pool
      .query<{
        task_id: string;
        file_name: string | null;
        status: string;
        reason: string;
        updated_at: string | Date;
      }>(
        `SELECT i.task_id, f.name AS file_name, i.status, i.reason, i.updated_at
           FROM library_scan_identifications i
           LEFT JOIN library_scan_task_files f
             ON f.account_id=i.account_id
            AND f.connected_storage_id=i.connected_storage_id
            AND f.task_id=i.task_id
            AND f.file_id=i.file_id
          WHERE i.account_id=$1 AND i.connected_storage_id=$2
            AND i.task_id NOT LIKE 'msg\\_%' ESCAPE '\\'
          ORDER BY i.updated_at DESC
          LIMIT 15`,
        [scope.accountId, scope.connectedStorageId],
      )
      .catch(() => ({
        rows: [] as Array<{
          task_id: string;
          file_name: string | null;
          status: string;
          reason: string;
          updated_at: string | Date;
        }>,
      })),
  ]);

  const raw: Array<Omit<LibraryTaskLogEntry, "seq">> = [];
  for (const row of orgRes.rows) {
    const level: LibraryTaskLogLevel = row.status === "verified" ? "success" : row.status === "failed" ? "error" : "info";
    const message = row.status === "verified"
      ? `整理完成：${row.original_name} → ${row.target_relative_path}`
      : row.status === "failed"
        ? `整理失败：${row.original_name}${row.error ? `（${row.error}）` : ""}`
        : `正在整理：${row.original_name} → ${row.target_relative_path}`;
    raw.push({
      timestamp: toIsoTimestamp(row.updated_at),
      accountId: scope.accountId,
      connectedStorageId: scope.connectedStorageId,
      stage: "organize" satisfies LibraryTaskStage,
      level,
      taskId: row.task_id,
      fileName: row.original_name,
      detail: row.error ?? row.target_relative_path,
      message,
    });
  }
  for (const row of idRes.rows) {
    const name = row.file_name ?? "未知文件";
    const level: LibraryTaskLogLevel = row.status === "confirmed"
      ? "success"
      : row.status === "pending"
        ? "warn"
        : row.status === "failed"
          ? "error"
          : "info";
    const label = row.status === "confirmed"
      ? "识别成功"
      : row.status === "pending"
        ? "待手动确认"
        : row.status === "ignored"
          ? "已忽略"
          : "识别异常";
    raw.push({
      timestamp: toIsoTimestamp(row.updated_at),
      accountId: scope.accountId,
      connectedStorageId: scope.connectedStorageId,
      stage: "identify" satisfies LibraryTaskStage,
      level,
      taskId: row.task_id,
      fileName: name,
      detail: row.reason,
      message: `${label}：${name}（${row.reason}）`,
    });
  }

  raw.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const tail = raw.length > 30 ? raw.slice(raw.length - 30) : raw;
  return tail.map((entry, idx) => ({
    ...entry,
    seq: idx - tail.length,
  }));
}

export async function getLibraryExecutionSnapshot(
  pool: Pool,
  scope: ScanScope,
  options?: GetLibraryExecutionSnapshotOptions,
): Promise<LibraryExecutionSnapshot> {
  const nowMs = options?.nowMs ?? Date.now();
  const observedAt = new Date(nowMs).toISOString();
  const logLimit = options?.logLimit ?? DEFAULT_LOG_LIMIT;

  const activeWork = await getStorageActiveOrganizationWork(pool, scope);
  const fallbackTaskId = activeWork.latestScanTask?.taskId ?? null;

  const [identifyRaw, organizeRaw] = await Promise.all([
    queryIdentifyProgress(pool, scope, fallbackTaskId),
    queryOrganizeProgress(pool, scope, fallbackTaskId),
  ]);

  const scanStatus = normalizeScanStatus(activeWork.latestScanTask?.status);
  const scanDone = activeWork.latestScanTask?.directoriesDone ?? 0;
  const scanTotal = Math.max(activeWork.latestScanTask?.directoriesDiscovered ?? 0, scanDone);
  const scanFiles = activeWork.latestScanTask?.filesDiscovered ?? 0;
  const scanPhase: LibraryExecutionPhaseProgress = {
    status: scanStatus,
    done: scanDone,
    total: scanTotal,
    percent: calcPercent(scanDone, scanTotal, scanStatus),
    summary: scanStatus === "idle"
      ? "尚未运行"
      : `${buildPhaseText(scanDone, scanTotal, "已扫目录")} · 发现 ${formatNumber(scanFiles)} 个文件`,
  };

  let identifyDone = identifyRaw.confirmed + identifyRaw.pending + identifyRaw.ignored + identifyRaw.failed;
  const identifyTotal = Math.max(identifyRaw.totalFiles, identifyDone);

  let organizeDone = organizeRaw.verified + organizeRaw.failed;
  const organizeTotal = organizeRaw.verified + organizeRaw.failed + organizeRaw.running + organizeRaw.planned;

  const liveActivity = getLibraryLiveActivity(scope);
  const liveFresh = Boolean(
    activeWork.hasActiveWork
    && liveActivity
    && Number.isFinite(Date.parse(liveActivity.updatedAt))
    && nowMs - Date.parse(liveActivity.updatedAt) <= LIVE_ACTIVITY_STALE_MS,
  );

  if (liveFresh && liveActivity) {
    if (liveActivity.stage === "identify" && liveActivity.done !== null && liveActivity.done > identifyDone) {
      identifyDone = Math.min(liveActivity.done, Math.max(identifyTotal, liveActivity.done));
    }
    if (liveActivity.stage === "organize" && liveActivity.done !== null && liveActivity.done > organizeDone) {
      organizeDone = Math.min(liveActivity.done, Math.max(organizeTotal, liveActivity.done));
    }
  }

  const effectiveIdentifyTotal = Math.max(identifyTotal, identifyDone);
  const identifyPhase: LibraryExecutionPhaseProgress = {
    status: identifyRaw.status,
    done: identifyDone,
    total: effectiveIdentifyTotal,
    percent: calcPercent(identifyDone, effectiveIdentifyTotal, identifyRaw.status),
    summary: identifyRaw.status === "idle" && effectiveIdentifyTotal === 0
      ? "尚未运行"
      : `${buildPhaseText(identifyDone, effectiveIdentifyTotal, "已识别")}（成功 ${formatNumber(identifyRaw.confirmed)} · 待确认 ${formatNumber(identifyRaw.pending)}${identifyRaw.failed > 0 ? ` · 异常 ${formatNumber(identifyRaw.failed)}` : ""}）`,
  };

  const effectiveOrganizeTotal = Math.max(organizeTotal, organizeDone);
  const organizePhase: LibraryExecutionPhaseProgress = {
    status: organizeRaw.status,
    done: organizeDone,
    total: effectiveOrganizeTotal,
    percent: calcPercent(organizeDone, effectiveOrganizeTotal, organizeRaw.status),
    summary: organizeRaw.status === "idle" && effectiveOrganizeTotal === 0
      ? "尚未运行"
      : `${buildPhaseText(organizeDone, effectiveOrganizeTotal, "已处理")}（完成 ${formatNumber(organizeRaw.verified)}${organizeRaw.running > 0 ? ` · 进行中 ${formatNumber(organizeRaw.running)}` : ""}${organizeRaw.planned > 0 ? ` · 排队 ${formatNumber(organizeRaw.planned)}` : ""}${organizeRaw.failed > 0 ? ` · 失败 ${formatNumber(organizeRaw.failed)}` : ""}）`,
  };

  let overallPercent = 0;
  let headline = "当前空闲，等待启动扫描、识别或整理任务";
  if (activeWork.stage === "scanning") {
    overallPercent = scanPhase.percent;
    headline = `正在执行：目录扫描（${scanPhase.done} / ${scanPhase.total}）`;
  } else if (activeWork.stage === "identifying") {
    overallPercent = identifyPhase.percent;
    headline = `正在执行：文件识别（${identifyPhase.done} / ${identifyPhase.total}）`;
  } else if (activeWork.stage === "organizing") {
    overallPercent = organizePhase.percent;
    headline = `正在执行：归档整理（${organizePhase.done} / ${organizePhase.total}）`;
  } else if (organizePhase.status !== "idle" && organizePhase.total > 0) {
    overallPercent = organizePhase.percent;
    headline = organizePhase.status === "completed"
      ? `最近整理已完成（${organizePhase.done} / ${organizePhase.total} 项）`
      : organizePhase.status === "failed"
        ? `最近整理部分失败（已完成 ${organizeRaw.verified} · 失败 ${organizeRaw.failed}）`
        : `整理已暂停（${organizePhase.done} / ${organizePhase.total}）`;
  } else if (identifyPhase.status !== "idle" && identifyPhase.total > 0) {
    overallPercent = identifyPhase.percent;
    headline = identifyPhase.status === "completed"
      ? `最近识别已完成（${identifyPhase.done} / ${identifyPhase.total} 个文件）`
      : `最近识别状态：${identifyPhase.status}（${identifyPhase.done} / ${identifyPhase.total}）`;
  } else if (scanPhase.status !== "idle") {
    overallPercent = scanPhase.percent;
    headline = `最近扫描状态：${scanPhase.status}（${scanPhase.done} / ${scanPhase.total} 目录）`;
  }

  let activeFile: string | null = liveFresh ? (liveActivity?.activeFile ?? null) : null;
  let actionText: string | null = liveFresh ? (liveActivity?.actionText ?? null) : null;
  if (!activeFile && activeWork.stage === "organizing" && organizeRaw.runningSample) {
    activeFile = organizeRaw.runningSample.originalName;
    actionText = `正在整理：${organizeRaw.runningSample.originalName} → ${organizeRaw.runningSample.targetRelativePath}`;
  }

  const liveLogs = logLimit > 0
    ? getLibraryTaskLogs(scope, {
        ...(options?.sinceSeq !== undefined ? { sinceSeq: options.sinceSeq } : {}),
        limit: logLimit,
      })
    : [];
  const allLiveForSeq = getLibraryTaskLogs(scope, { limit: 1 });
  const lastSeq = allLiveForSeq.at(-1)?.seq ?? 0;

  let logs: LibraryTaskLogEntry[] = liveLogs;
  if (
    logLimit > 0
    && options?.includeColdLogs !== false
    && options?.sinceSeq === undefined
    && liveLogs.length < COLD_LOG_TRIGGER_THRESHOLD
  ) {
    const coldLogs = await queryColdLogs(pool, scope);
    if (coldLogs.length > 0) {
      logs = [...coldLogs, ...liveLogs];
      if (logs.length > logLimit) {
        logs = logs.slice(logs.length - logLimit);
      }
    }
  }

  return {
    storageId: scope.connectedStorageId,
    observedAt,
    hasActiveWork: activeWork.hasActiveWork,
    stage: activeWork.stage,
    overallPercent,
    headline,
    activeFile,
    actionText,
    phases: {
      scan: scanPhase,
      identify: identifyPhase,
      organize: organizePhase,
    },
    logs,
    lastSeq,
  };
}
