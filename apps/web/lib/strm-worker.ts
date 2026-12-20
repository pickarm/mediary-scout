import { isDemoMode } from "./demo-mode";
import { listEnabledStrmAccountIds, runStrmWorkerAccountTick } from "./strm-runtime";
import { redactSensitiveString } from "./system-log-redact";
import { isUpdateHoldActive, whileInFlight } from "./update-hold";

const DEFAULT_POLL_MS = 20_000;
const MIN_POLL_MS = 1_000;
const MAX_POLL_MS = 600_000;

let started = false;
let ticking = false;
let timer: ReturnType<typeof setInterval> | null = null;

/** 仅供单元测试使用：清理定时器并复位进程内单例守卫。 */
export function __resetStrmWorkerForTests(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
  started = false;
  ticking = false;
}

/**
 * 启动 STRM 后台守护 Worker：
 * - 每 20 秒轻量巡检已启用 STRM 账号的本地删片观察期（15 秒延迟复核 + 三层防误删保险丝）
 *   以及每日定时云端变动校对；
 * - 演练模式（`MEDIA_TRACK_REHEARSAL=1`）、禁用进程内 Worker（`MEDIA_TRACK_INPROCESS_WORKER=0`）
 *   或演示模式一律拒绝启动，严禁写盘或删除。
 */
export function startStrmWorker(): void {
  if (started) return;
  if (process.env.MEDIA_TRACK_INPROCESS_WORKER === "0") {
    console.log(
      "[strm-worker] 已跳过启动：MEDIA_TRACK_INPROCESS_WORKER=0 禁用了进程内后台任务。",
    );
    return;
  }
  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    console.log(
      "[strm-worker] 已跳过启动：当前处于演练模式（MEDIA_TRACK_REHEARSAL=1），严禁执行 STRM 写盘与删片巡检。",
    );
    return;
  }
  if (isDemoMode()) {
    console.log(
      "[strm-worker] 已跳过启动：当前处于演示模式，已禁用 STRM 后台任务。",
    );
    return;
  }

  started = true;
  const pollMs = boundedEnv(
    "MEDIA_TRACK_STRM_WORKER_POLL_MS",
    DEFAULT_POLL_MS,
    MIN_POLL_MS,
    MAX_POLL_MS,
  );
  timer = setInterval(() => {
    void tick();
  }, pollMs);
  timer.unref?.();

  console.log(
    `[strm-worker] 已启动（演练禁用校验通过，轮询间隔 ${pollMs}ms，负责本地删片 15 秒延迟复核与每日定时校对）。`,
  );
}

/** 执行单轮 STRM 后台维护 tick（供定时器与测试复用）。 */
export async function runStrmWorkerTick(now?: Date): Promise<void> {
  await tick(now);
}

async function tick(now: Date = new Date()): Promise<void> {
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
        accountIds = await listEnabledStrmAccountIds();
      } catch (error) {
        console.error(
          `[strm-worker] 查询已启用 STRM 账号列表失败：${safeError(error)}`,
        );
        return;
      }

      for (const accountId of accountIds) {
        if (isUpdateHoldActive(Date.now())) return;
        try {
          await runStrmWorkerAccountTick(accountId, now);
        } catch (error) {
          console.error(
            `[strm-worker] 账号 ${accountId} 执行 STRM 巡检 tick 失败：${safeError(error)}`,
          );
        }
      }
    });
  } finally {
    ticking = false;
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
  return redactSensitiveString(raw, 260);
}
