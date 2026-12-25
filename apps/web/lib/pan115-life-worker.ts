import { isDemoMode } from "./demo-mode";
import { runPan115LifeWorkerTick } from "./pan115-life-runtime";
import { redactSensitiveString } from "./system-log-redact";
import { isUpdateHoldActive, whileInFlight } from "./update-hold";

const DEFAULT_POLL_MS = 5_000;
const MIN_POLL_MS = 1_000;
const MAX_POLL_MS = 60_000;

const GLOBAL_WORKER_KEY = Symbol.for("mediary.pan115Life.worker");

interface Pan115LifeWorkerState {
  started: boolean;
  ticking: boolean;
  timer: ReturnType<typeof setInterval> | null;
}

function getWorkerState(): Pan115LifeWorkerState {
  const g = globalThis as typeof globalThis & { [GLOBAL_WORKER_KEY]?: Pan115LifeWorkerState };
  if (!g[GLOBAL_WORKER_KEY]) {
    g[GLOBAL_WORKER_KEY] = { started: false, ticking: false, timer: null };
  }
  return g[GLOBAL_WORKER_KEY];
}

/** 仅供单元测试使用：清理定时器并复位进程内单例守卫。 */
export function __resetPan115LifeWorkerForTests(): void {
  const state = getWorkerState();
  if (state.timer !== null) {
    clearInterval(state.timer);
    state.timer = null;
  }
  state.started = false;
  state.ticking = false;
}

/**
 * 启动 115 生活事件流增量同步后台 Worker：
 * - 每 5 秒检查一次到期防抖批次，并按各盘设置的轮询间隔（默认 30 秒）拉取增量事件；
 * - 在 `MEDIA_TRACK_INPROCESS_WORKER=0`、演练模式（`MEDIA_TRACK_REHEARSAL=1`）或演示模式下绝不启动或外呼；
 * - 若 `MEDIA_TRACK_PAN115_LIFE_AUTO_POLL=0`，仅执行防抖收尾并跳过自动轮询。
 */
export function startPan115LifeWorker(): void {
  const state = getWorkerState();
  if (state.started) return;
  if (process.env.MEDIA_TRACK_INPROCESS_WORKER === "0") {
    console.log(
      "[pan115-life-worker] 已跳过启动：MEDIA_TRACK_INPROCESS_WORKER=0 禁用了进程内后台任务。",
    );
    return;
  }
  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    console.log(
      "[pan115-life-worker] 已跳过启动：当前处于演练模式（MEDIA_TRACK_REHEARSAL=1），已禁用 115 生活事件后台同步。",
    );
    return;
  }
  if (isDemoMode()) {
    console.log(
      "[pan115-life-worker] 已跳过启动：当前处于演示模式，已禁用 115 生活事件后台同步。",
    );
    return;
  }

  state.started = true;
  const pollMs = boundedEnv(
    "MEDIA_TRACK_PAN115_LIFE_WORKER_POLL_MS",
    DEFAULT_POLL_MS,
    MIN_POLL_MS,
    MAX_POLL_MS,
  );
  state.timer = setInterval(() => {
    void tick();
  }, pollMs);
  state.timer.unref?.();

  const autoPollHint =
    process.env.MEDIA_TRACK_PAN115_LIFE_AUTO_POLL === "0"
      ? "（已禁用自动轮询，仅处理防抖收尾）"
      : "";
  console.log(
    `[pan115-life-worker] 已启动（演练禁用校验通过，调度心跳 ${pollMs}ms${autoPollHint}）。`,
  );
}

/** 执行单轮 115 生活事件后台调度 tick（供定时器与测试复用）。 */
export async function runPan115LifeWorkerTickNow(
  now?: Date,
): Promise<{ polledCount: number; flushedCount: number }> {
  return tick(now);
}

async function tick(now: Date = new Date()): Promise<{ polledCount: number; flushedCount: number }> {
  const state = getWorkerState();
  if (
    state.ticking ||
    process.env.MEDIA_TRACK_INPROCESS_WORKER === "0" ||
    process.env.MEDIA_TRACK_REHEARSAL === "1" ||
    isDemoMode() ||
    isUpdateHoldActive(Date.now())
  ) {
    return { polledCount: 0, flushedCount: 0 };
  }

  state.ticking = true;
  try {
    return await whileInFlight(async () => {
      if (isUpdateHoldActive(Date.now())) {
        return { polledCount: 0, flushedCount: 0 };
      }
      try {
        return await runPan115LifeWorkerTick({ now });
      } catch (error) {
        console.error(
          `[pan115-life-worker] 执行调度 tick 失败：${safeError(error)}`,
        );
        return { polledCount: 0, flushedCount: 0 };
      }
    });
  } finally {
    state.ticking = false;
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
