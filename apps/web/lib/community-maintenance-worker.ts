import { runScheduledCheckinsTick } from "./checkin-runtime";
import { isDemoMode } from "./demo-mode";
import { isUpdateHoldActive, whileInFlight } from "./update-hold";
import { getXiaoyaConfig, getXiaoyaSyncStatus, syncXiaoyaNow } from "./xiaoya-runtime";

const DEFAULT_POLL_MS = 60_000;
const MIN_POLL_MS = 1_000;
const MAX_POLL_MS = 3_600_000;

let started = false;
let ticking = false;
let timer: ReturnType<typeof setInterval> | null = null;

/** 仅供单元测试使用：清理定时器并复位进程内单例守卫。 */
export function __resetCommunityMaintenanceWorkerForTests(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
  started = false;
  ticking = false;
}

/** 启动社区资源源与自动签到后台维护 Worker（负责小雅索引增量同步与网盘社区错峰自动签到）。 */
export function startCommunityMaintenanceWorker(): void {
  if (started) return;
  if (process.env.MEDIA_TRACK_INPROCESS_WORKER === "0") {
    console.log(
      "[community-maintenance-worker] 已跳过启动：MEDIA_TRACK_INPROCESS_WORKER=0 禁用了进程内后台任务。",
    );
    return;
  }
  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    console.log(
      "[community-maintenance-worker] 已跳过启动：当前处于演练模式（MEDIA_TRACK_REHEARSAL=1），已禁用小雅后台同步。",
    );
    return;
  }
  if (isDemoMode()) {
    console.log(
      "[community-maintenance-worker] 已跳过启动：当前处于演示模式，已禁用小雅后台同步。",
    );
    return;
  }

  started = true;
  const pollMs = boundedEnv(
    "MEDIA_TRACK_COMMUNITY_WORKER_POLL_MS",
    DEFAULT_POLL_MS,
    MIN_POLL_MS,
    MAX_POLL_MS,
  );
  timer = setInterval(() => {
    void tick();
  }, pollMs);
  timer.unref?.();

  console.log(
    `[community-maintenance-worker] 已启动（演练禁用校验通过，轮询检查间隔 ${pollMs}ms，按小雅同步周期增量更新并错峰执行自动签到）。`,
  );
}

/** 执行单轮社区源维护检查（供定时器与测试复用）。 */
export async function runCommunityMaintenanceTick(): Promise<void> {
  await tick();
}

async function tick(): Promise<void> {
  if (
    ticking ||
    process.env.MEDIA_TRACK_INPROCESS_WORKER === "0" ||
    process.env.MEDIA_TRACK_REHEARSAL === "1" ||
    isDemoMode() ||
    isUpdateHoldActive(Date.now())
  ) {
    return;
  }

  ticking = true;
  try {
    await whileInFlight(async () => {
      if (isUpdateHoldActive(Date.now())) return;

      await runXiaoyaSyncCycle();

      if (isUpdateHoldActive(Date.now())) return;

      await runCheckinScheduleCycle();
    });
  } finally {
    ticking = false;
  }
}

async function runXiaoyaSyncCycle(): Promise<void> {
  let config: Awaited<ReturnType<typeof getXiaoyaConfig>>;
  try {
    config = await getXiaoyaConfig();
  } catch (error) {
    console.error(
      `[community-maintenance-worker] 读取小雅全局配置失败：${safeError(error)}`,
    );
    return;
  }

  if (!config.enabled) {
    return;
  }

  let status: Awaited<ReturnType<typeof getXiaoyaSyncStatus>>;
  try {
    status = await getXiaoyaSyncStatus();
  } catch (error) {
    console.error(
      `[community-maintenance-worker] 读取小雅同步状态失败：${safeError(error)}`,
    );
    return;
  }

  const nowMs = Date.now();
  const intervalMs = Math.max(1, config.syncIntervalHours || 24) * 3_600_000;
  if (status.lastSyncedAt) {
    const lastSyncedMs = Date.parse(status.lastSyncedAt);
    if (Number.isFinite(lastSyncedMs) && nowMs - lastSyncedMs < intervalMs) {
      return;
    }
  }

  if (isUpdateHoldActive(Date.now())) {
    return;
  }

  try {
    const outcome = await syncXiaoyaNow();
    if (!outcome.ok) {
      console.warn(
        `[community-maintenance-worker] 小雅定时同步未成功：${outcome.message}`,
      );
      return;
    }
    console.log(
      `[community-maintenance-worker] ${outcome.message}`,
    );
  } catch (error) {
    console.error(
      `[community-maintenance-worker] 执行小雅定时同步异常：${safeError(error)}`,
    );
  }
}

async function runCheckinScheduleCycle(): Promise<void> {
  try {
    const summary = await runScheduledCheckinsTick();
    const executedAttempts = summary.attempts.filter(
      (item) => item.outcome === "executed" || item.outcome === "blocked_by_risk_policy",
    );
    if (executedAttempts.length > 0) {
      const doneCount = executedAttempts.filter(
        (item) => item.status === "success" || item.status === "already_checked_in",
      ).length;
      const failCount = executedAttempts.filter((item) => item.status === "failed").length;
      console.log(
        `[community-maintenance-worker] 自动签到调度本轮检查 ${summary.accountsChecked} 个账号，触发 ${executedAttempts.length} 次（成功/已签 ${doneCount}，失败 ${failCount}）。`,
      );
    }
  } catch (error) {
    console.error(
      `[community-maintenance-worker] 执行自动签到调度异常：${safeError(error)}`,
    );
  }
}

function boundedEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

function safeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.slice(0, 300);
}
