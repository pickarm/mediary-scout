import { redactDoubanSecrets } from "@media-track/workflow/douban";
import { isDemoMode } from "./demo-mode";
import {
  getDoubanWishConfigView,
  listEnabledDoubanAccounts,
  syncDoubanWishForAccount,
} from "./douban-runtime";
import { isUpdateHoldActive, whileInFlight } from "./update-hold";

const DEFAULT_POLL_MS = 60_000;
const MIN_POLL_MS = 1_000;
const MAX_POLL_MS = 3_600_000;

let started = false;
let ticking = false;
let timer: ReturnType<typeof setInterval> | null = null;

/** 仅供单元测试使用：清理定时器并复位进程内单例守卫。 */
export function __resetDoubanSyncWorkerForTests(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
  started = false;
  ticking = false;
}

/** 启动豆瓣「想看」后台定时同步 Worker。 */
export function startDoubanSyncWorker(): void {
  if (started) return;
  if (process.env.MEDIA_TRACK_INPROCESS_WORKER === "0") {
    console.log(
      "[douban-sync-worker] 已跳过启动：MEDIA_TRACK_INPROCESS_WORKER=0 禁用了进程内后台任务。",
    );
    return;
  }
  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    console.log(
      "[douban-sync-worker] 已跳过启动：当前处于演练模式（MEDIA_TRACK_REHEARSAL=1），已禁用豆瓣同步后台任务。",
    );
    return;
  }
  if (isDemoMode()) {
    console.log(
      "[douban-sync-worker] 已跳过启动：当前处于演示模式，已禁用豆瓣同步后台任务。",
    );
    return;
  }

  started = true;
  const pollMs = boundedEnv(
    "MEDIA_TRACK_DOUBAN_SYNC_WORKER_POLL_MS",
    DEFAULT_POLL_MS,
    MIN_POLL_MS,
    MAX_POLL_MS,
  );
  timer = setInterval(() => {
    void tick();
  }, pollMs);
  timer.unref?.();

  console.log(
    `[douban-sync-worker] 已启动（演练禁用校验通过，轮询检查间隔 ${pollMs}ms，按账号配置周期触发，默认每 6 小时同步）。`,
  );
}

/** 执行单轮豆瓣同步扫描调度（供定时器与测试复用）。 */
export async function runDoubanSyncWorkerTick(): Promise<void> {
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

      let accountIds: string[];
      try {
        accountIds = await listEnabledDoubanAccounts();
      } catch (error) {
        console.error(
          `[douban-sync-worker] 查询启用豆瓣同步账号列表失败：${safeError(error)}`,
        );
        return;
      }

      for (const accountId of accountIds) {
        if (isUpdateHoldActive(Date.now())) return;
        await processAccount(accountId);
      }
    });
  } finally {
    ticking = false;
  }
}

async function processAccount(accountId: string): Promise<void> {
  let view: Awaited<ReturnType<typeof getDoubanWishConfigView>>;
  try {
    view = await getDoubanWishConfigView(accountId);
  } catch (error) {
    console.error(
      `[douban-sync-worker] 账号 ${accountId} 读取豆瓣配置失败：${safeError(error)}`,
    );
    return;
  }

  if (!view.enabled || view.authExpired) {
    return;
  }

  const nowMs = Date.now();
  if (view.cooldownUntil) {
    const cooldownMs = Date.parse(view.cooldownUntil);
    if (Number.isFinite(cooldownMs) && cooldownMs > nowMs) {
      return;
    }
  }

  const intervalMs = Math.max(1, view.syncIntervalHours || 6) * 3_600_000;
  if (view.lastSyncedAt) {
    const lastSyncedMs = Date.parse(view.lastSyncedAt);
    if (Number.isFinite(lastSyncedMs) && nowMs - lastSyncedMs < intervalMs) {
      return;
    }
  }

  if (isUpdateHoldActive(Date.now())) {
    return;
  }

  try {
    const report = await syncDoubanWishForAccount(accountId, { trigger: "worker" });
    const safeMessage = redactDoubanSecrets(report.message).slice(0, 300);
    const { summary } = report;

    if (
      report.status === "blocked" ||
      report.status === "auth_expired" ||
      report.status === "error"
    ) {
      console.warn(
        `[douban-sync-worker] 账号 ${accountId} 执行同步结束（状态=${report.status}）：${safeMessage}`,
      );
      return;
    }

    if (report.status === "ok") {
      console.log(
        `[douban-sync-worker] 账号 ${accountId} 同步完成（状态=${report.status}）：扫描 ${summary.scanned}，入队 ${summary.queued}，预定 ${summary.reserved}，已在库 ${summary.alreadyInLibrary}，未匹配 ${summary.unmatched}，失败 ${summary.failed}`,
      );
    }
  } catch (error) {
    console.error(
      `[douban-sync-worker] 账号 ${accountId} 执行豆瓣同步失败：${safeError(error)}`,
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
  return redactDoubanSecrets(raw).slice(0, 300);
}
