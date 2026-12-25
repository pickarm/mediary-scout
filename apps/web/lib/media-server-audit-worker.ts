/**
 * Emby / Jellyfin 真实库存缺集回扫与画质洗版定时后台 Worker。
 *
 * - 严格在演练模式（MEDIA_TRACK_REHEARSAL=1）、演示模式或 MEDIA_TRACK_INPROCESS_WORKER=0 下跳过启动与 tick；
 * - 定时检查已启用审计且已过 scanIntervalHours 的账号，错峰触发异步扫描。
 */

import { isDemoMode } from "./demo-mode";
import {
  getMediaServerAuditOverview,
  isMediaServerAuditRunning,
  triggerMediaServerAuditScan,
} from "./media-server-audit-runtime";
import { isUpdateHoldActive, whileInFlight } from "./update-hold";
import { redactSensitiveString } from "./system-log-redact";
import { getWorkflowRepository } from "./workflow-runtime";

const GLOBAL_WORKER_KEY = Symbol.for("mediary.mediaServerAudit.worker");
const DEFAULT_POLL_MS = 10 * 60_000;

interface WorkerGlobalState {
  started: boolean;
  timer: ReturnType<typeof setInterval> | null;
  tickInFlight: boolean;
}

function getWorkerState(): WorkerGlobalState {
  const g = globalThis as typeof globalThis & { [GLOBAL_WORKER_KEY]?: WorkerGlobalState };
  if (!g[GLOBAL_WORKER_KEY]) {
    g[GLOBAL_WORKER_KEY] = { started: false, timer: null, tickInFlight: false };
  }
  return g[GLOBAL_WORKER_KEY];
}

export async function runMediaServerAuditWorkerTick(nowMs: number = Date.now()): Promise<number> {
  if (
    process.env.MEDIA_TRACK_REHEARSAL === "1" ||
    process.env.MEDIA_TRACK_INPROCESS_WORKER === "0" ||
    isDemoMode() ||
    isUpdateHoldActive(nowMs)
  ) {
    return 0;
  }
  const state = getWorkerState();
  if (state.tickInFlight) return 0;
  state.tickInFlight = true;
  let triggered = 0;
  try {
    triggered = await whileInFlight(async () => {
      if (isUpdateHoldActive(Date.now())) return 0;
      let count = 0;
      const repo = getWorkflowRepository();
      const accounts = await repo.listAccounts();
      for (const account of accounts) {
        if (isUpdateHoldActive(Date.now())) break;
        if (isMediaServerAuditRunning(account.id)) continue;
        try {
          const overview = await getMediaServerAuditOverview(account.id);
          if (!overview.config.enabled || overview.configuredServers.length === 0) continue;
          if (!overview.nextEligibleAt) continue;
          const nextMs = Date.parse(overview.nextEligibleAt);
          if (!Number.isFinite(nextMs) || nowMs < nextMs) continue;
          const res = await triggerMediaServerAuditScan(account.id, { trigger: "worker" });
          if (res.started) {
            count += 1;
          }
        } catch (error) {
          const safeMsg = redactSensitiveString(
            error instanceof Error ? error.message : String(error),
            260,
          );
          console.warn(
            `[media-server-audit-worker] 账号 ${account.id} 检查失败：${safeMsg}`,
          );
        }
      }
      return count;
    });
  } finally {
    state.tickInFlight = false;
  }
  return triggered;
}

export function startMediaServerAuditWorker(options?: { pollMs?: number }): void {
  const state = getWorkerState();
  if (state.started) return;
  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    console.log(
      "[media-server-audit-worker] 已跳过启动：当前处于演练模式（MEDIA_TRACK_REHEARSAL=1），已禁用媒体库审计后台任务。",
    );
    return;
  }
  if (isDemoMode()) {
    console.log("[media-server-audit-worker] 已跳过启动：当前处于演示模式，已禁用媒体库审计后台任务。");
    return;
  }
  if (process.env.MEDIA_TRACK_INPROCESS_WORKER === "0") {
    console.log("[media-server-audit-worker] 已跳过启动：MEDIA_TRACK_INPROCESS_WORKER=0 禁用了进程内后台任务。");
    return;
  }
  const pollMs = Math.max(10_000, options?.pollMs ?? DEFAULT_POLL_MS);
  state.started = true;
  console.log(`[media-server-audit-worker] 已启动（演练禁用校验通过，调度心跳 ${pollMs}ms）。`);
  state.timer = setInterval(() => {
    void runMediaServerAuditWorkerTick();
  }, pollMs);
  if (typeof state.timer.unref === "function") {
    state.timer.unref();
  }
}

export function resetMediaServerAuditWorkerForTests(): void {
  const state = getWorkerState();
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
  state.started = false;
  state.tickInFlight = false;
}
