import os from "node:os";
import type { QueueClaimOptions } from "@media-track/workflow";
import { resolveUpdateDistribution } from "./fork-release";
import { isUpdateHoldActive, whileInFlight } from "./update-hold";

export const DEFAULT_CPU_BACKPRESSURE_PERCENT = 90;
export const MIN_CPU_BACKPRESSURE_PERCENT = 50;
export const MAX_CPU_BACKPRESSURE_PERCENT = 99;
const DEFAULT_CPU_SAMPLE_MIN_WINDOW_MS = 200;
const DEFAULT_CPU_SAMPLE_WINDOW_MS = 100;
const CPU_BACKPRESSURE_LOG_INTERVAL_MS = 60_000;

export interface CpuTotals {
  idle: number;
  total: number;
}

function clampCpuBackpressureThreshold(value: number): number {
  return Math.min(MAX_CPU_BACKPRESSURE_PERCENT, Math.max(MIN_CPU_BACKPRESSURE_PERCENT, value));
}

/**
 * 解析本机出队前 CPU 背压阈值，默认 90%，支持环境变量
 * MEDIA_TRACK_CPU_BACKPRESSURE_PERCENT 覆盖并钳制在 50–99 区间。
 */
export function resolveCpuBackpressureThreshold(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = env.MEDIA_TRACK_CPU_BACKPRESSURE_PERCENT?.trim();
  if (!raw) return DEFAULT_CPU_BACKPRESSURE_PERCENT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_CPU_BACKPRESSURE_PERCENT;
  return clampCpuBackpressureThreshold(parsed);
}

function readOsCpuTotals(): CpuTotals | null {
  const cpus = os.cpus();
  if (!Array.isArray(cpus) || cpus.length === 0) return null;
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const times = cpu.times;
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

function computeCpuBusyPercent(start: CpuTotals, end: CpuTotals): number | null {
  const totalDelta = end.total - start.total;
  const idleDelta = end.idle - start.idle;
  if (!Number.isFinite(totalDelta) || totalDelta <= 0) return null;
  const clampedIdle = Math.max(0, Math.min(totalDelta, idleDelta));
  const busyPercent = (1 - clampedIdle / totalDelta) * 100;
  return Math.max(0, Math.min(100, busyPercent));
}

/**
 * 基于连续快照差值的轻量本机 CPU 占用率采样器（无定时器等待，不阻塞假定时器测试）。
 * 首次调用建立基线返回 null；间隔不足 minWindowMs 时复用最近一次有效读数。
 */
export function createCpuUsageSampler(options?: {
  readTotals?: (() => CpuTotals | null) | undefined;
  now?: (() => number) | undefined;
  minWindowMs?: number | undefined;
}): { sample: () => number | null; prime: () => void; reset: () => void } {
  const readTotals = options?.readTotals ?? readOsCpuTotals;
  const now = options?.now ?? Date.now;
  const minWindowMs = options?.minWindowMs ?? DEFAULT_CPU_SAMPLE_MIN_WINDOW_MS;
  let prevTotals: CpuTotals | null = null;
  let prevAt = -Infinity;
  let lastPercent: number | null = null;
  return {
    prime: () => {
      prevTotals = readTotals();
      prevAt = now();
      lastPercent = null;
    },
    reset: () => {
      prevTotals = null;
      prevAt = -Infinity;
      lastPercent = null;
    },
    sample: () => {
      const currentAt = now();
      if (prevTotals && currentAt - prevAt < minWindowMs) {
        return lastPercent;
      }
      const current = readTotals();
      if (!current) return null;
      if (!prevTotals) {
        prevTotals = current;
        prevAt = currentAt;
        return null;
      }
      const busyPercent = computeCpuBusyPercent(prevTotals, current);
      if (busyPercent === null) {
        return lastPercent;
      }
      prevTotals = current;
      prevAt = currentAt;
      lastPercent = busyPercent;
      return busyPercent;
    },
  };
}

/**
 * 短间隔差值采样本机 CPU 占用率（适合一次性诊断调用）。
 */
export async function sampleCpuUsagePercent(options?: {
  windowMs?: number | undefined;
  readTotals?: (() => CpuTotals | null) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}): Promise<number | null> {
  const readTotals = options?.readTotals ?? readOsCpuTotals;
  const sleep =
    options?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const windowMs = options?.windowMs ?? DEFAULT_CPU_SAMPLE_WINDOW_MS;
  const start = readTotals();
  if (!start) return null;
  await sleep(windowMs);
  const end = readTotals();
  if (!end) return null;
  return computeCpuBusyPercent(start, end);
}

const defaultCpuUsageSampler = createCpuUsageSampler();
let lastCpuBackpressureLogAt = -Infinity;

/**
 * In-process queue drainer.
 *
 * A browser "获取" click only ENQUEUES a workflow run (so it survives a closed
 * browser / reload — the queued/running state lives in Postgres). Something then
 * has to CLAIM and EXECUTE that run, or the UI spins "获取中" forever. On the
 * single long-running Node server (dev, and a single-instance deploy like
 * Railway) that something is this in-process loop: it claims queued runs and
 * runs the long workflows in the background, with all state in Postgres so it
 * stays resumable. A multi-instance deploy would instead run a dedicated worker
 * process that pokes /api/workflows/run-next; this loop is the single-instance
 * form of the same thing. Wired up from instrumentation.ts on server start.
 */

export interface DrainDeps {
  /** Claim+run the next queued workflow; "idle" means nothing claimable. The drain
   *  passes its drive filter and learns the claimed run's drive through `claim`. */
  runNext: (claim?: QueueClaimOptions) => Promise<{ status: string }>;
  /** The daily 巡检 — self-gated to run at most once per day after the set time. */
  runScheduled: () => Promise<unknown>;
  /** Safety cap on runs per tick so a never-idle queue can't spin forever. */
  maxDrains?: number;
  /** Whether any drive is connected. When provided and false (a fresh instance
   *  with no 网盘 yet), the tick skips drain + sweep QUIETLY instead of building a
   *  drive client that throws "PAN115_COOKIE is required" every poll. Optional so
   *  existing callers/tests behave unchanged (absent ⇒ assume configured). */
  isDriveConfigured?: (() => Promise<boolean>) | undefined;
  /** The daily auto-update check — self-gated, reads a few settings and returns. Runs
   *  after the sweep, and also when no drive is connected: it touches no drive. */
  autoUpdate?: (() => Promise<void>) | undefined;
  /** How many queued runs may go at once (the 同时处理 setting, shared with the patrol).
   *  Absent ⇒ 1: one after another. */
  concurrency?: (() => Promise<number>) | undefined;
  /** While runs are going, how often to look for newly queued ones. */
  pollMs?: number | undefined;
  /** Injectable wait (tests). */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Sample current host CPU usage percentage (0-100) before claiming a run.
   *  Returning null means unavailable/unknown (fails open so queue never starves). */
  sampleCpuUsagePercent?: (() => Promise<number | null> | number | null) | undefined;
  /** CPU backpressure threshold percentage (clamped 50-99). Defaults to env
   *  MEDIA_TRACK_CPU_BACKPRESSURE_PERCENT or 90. */
  cpuBackpressureThreshold?: number | undefined;
  /** Injectable clock in ms for rate-limiting backpressure logs (tests). */
  now?: (() => number) | undefined;
}

async function checkAutoUpdate(deps: DrainDeps): Promise<void> {
  if (!deps.autoUpdate) return;
  try {
    await deps.autoUpdate();
  } catch (error) {
    console.error(
      `[background-worker] auto-update check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * One drain tick: claim+run queued workflows (several at once on different drives,
 * see drainQueue) until nothing is going and nothing more can start (or the safety
 * cap is hit), then attempt the self-gated daily sweep and the auto-update check.
 * Returns how many queued runs were started. The sweep is always attempted,
 * even if draining threw, so a transient queue failure never starves 巡检; a failing
 * sweep never starves the auto-update check either.
 */
export async function drainQueueOnce(deps: DrainDeps): Promise<number> {
  // Fresh instance, no 网盘 connected yet → nothing the worker can do. Skip QUIETLY
  // (don't call runNext/runScheduled, which would build a drive client and throw
  // every poll). Resumes automatically once the user connects a drive.
  if (deps.isDriveConfigured && !(await deps.isDriveConfigured())) {
    await checkAutoUpdate(deps);
    return 0;
  }
  const { drained, backpressured } = await drainQueue(deps);
  if (!backpressured) {
    try {
      await deps.runScheduled();
    } catch (error) {
      console.error(
        `[background-worker] daily sweep failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  await checkAutoUpdate(deps);
  return drained;
}

async function readConcurrency(deps: DrainDeps): Promise<number> {
  if (!deps.concurrency) return 1;
  try {
    const value = Math.floor(await deps.concurrency());
    return Number.isFinite(value) && value >= 1 ? value : 1;
  } catch (error) {
    console.error(
      `[background-worker] could not read the concurrency setting, running one at a time: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

/**
 * Claim and run queued runs until nothing is going and nothing more can start. Up to
 * the concurrency setting go at once, never two on one drive (two runs on one drive
 * double the call rate its risk control sees): each claim skips the drives that have a
 * run going, and a run with no bound drive (it lands on the account's default drive,
 * not known here) only starts when nothing else runs. While runs are going it looks at
 * the queue again every `pollMs`, so a 获取 clicked on another drive starts right away
 * instead of waiting for the run in front of it. A claim that comes back empty after a
 * run on a drive it skipped has finished looks again at once, so the drain never stops
 * on an out-of-date skip list. A throw stops new claims for this
 * drain; the runs already going finish. Returns how many runs were started.
 */
async function checkCpuBackpressure(deps: DrainDeps): Promise<boolean> {
  const sampleFn = deps.sampleCpuUsagePercent ?? defaultCpuUsageSampler.sample;
  let cpuPercent: number | null;
  try {
    cpuPercent = await sampleFn();
  } catch {
    return false;
  }
  if (cpuPercent === null || !Number.isFinite(cpuPercent)) {
    return false;
  }
  const threshold =
    deps.cpuBackpressureThreshold !== undefined && Number.isFinite(deps.cpuBackpressureThreshold)
      ? clampCpuBackpressureThreshold(deps.cpuBackpressureThreshold)
      : resolveCpuBackpressureThreshold();
  if (cpuPercent <= threshold) {
    return false;
  }
  const nowMs = (deps.now ?? Date.now)();
  if (nowMs - lastCpuBackpressureLogAt >= CPU_BACKPRESSURE_LOG_INTERVAL_MS) {
    lastCpuBackpressureLogAt = nowMs;
    console.warn(
      `[background-worker] 本机 CPU 占用过高（当前 ${cpuPercent.toFixed(1)}%，阈值 ${threshold}%），本轮暂缓出队新任务与巡检，等待负载回落`,
    );
  }
  return true;
}

async function drainQueue(deps: DrainDeps): Promise<{ drained: number; backpressured: boolean }> {
  const maxDrains = deps.maxDrains ?? 50;
  const pollMs = deps.pollMs ?? 3000;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const busyDrives = new Set<string>();
  const running = new Set<Promise<void>>();
  let unboundRunning = false;
  let failed = false;
  let started = 0;
  let backpressured = false;

  // One claim at a time, so the next claim already sees this one's drive as busy.
  // Settles as soon as a run is claimed (it keeps going in `running`), or once
  // runNext returns without claiming; the bookkeeping is done before it settles.
  // "stale": nothing claimed, but a run on a drive it skipped finished while it was
  // looking, so what it skipped may be claimable now.
  const claimOne = () =>
    new Promise<"claimed" | "idle" | "stale">((settleClaim) => {
      const excludeConnectedStorageIds = [...busyDrives];
      const excludeUnbound = running.size > 0;
      let claimedDrive: string | null | undefined;
      let ran = false;
      const job: Promise<void> = Promise.resolve()
        .then(() =>
          deps.runNext({
            excludeConnectedStorageIds,
            excludeUnbound,
            onClaimed: ({ connectedStorageId }) => {
              claimedDrive = connectedStorageId;
              if (connectedStorageId === null) unboundRunning = true;
              else busyDrives.add(connectedStorageId);
              settleClaim("claimed");
            },
          }),
        )
        .then(
          (result) => {
            ran = result.status !== "idle";
          },
          (error: unknown) => {
            failed = true;
            console.error(
              `[background-worker] drain failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          },
        )
        .finally(() => {
          if (claimedDrive === null) unboundRunning = false;
          else if (claimedDrive !== undefined) busyDrives.delete(claimedDrive);
          running.delete(job);
          if (ran || claimedDrive !== undefined) settleClaim("claimed");
          else settleClaim(excludeConnectedStorageIds.some((drive) => !busyDrives.has(drive)) ? "stale" : "idle");
        });
      running.add(job);
    });

  for (;;) {
    const limit = await readConcurrency(deps);
    backpressured = false;
    while (!failed && !unboundRunning && running.size < limit && started < maxDrains) {
      if (await checkCpuBackpressure(deps)) {
        backpressured = true;
        break;
      }
      const outcome = await claimOne();
      if (outcome === "idle") break;
      if (outcome === "claimed") started += 1;
    }
    if (running.size === 0) break;
    await Promise.race([...running, sleep(pollMs)]);
  }
  return { drained: started, backpressured };
}

let started = false;

/**
 * The runtime the worker drives. Injectable so the loop is testable without a
 * real Postgres / Next server; production defaults to the workflow-runtime glue.
 */
export interface WorkerRuntime {
  /** Claim+run the next queued workflow; "idle" = nothing claimable (see DrainDeps). */
  runNext: (claim?: QueueClaimOptions) => Promise<{ status: string }>;
  /** Self-gated daily 巡检. */
  runScheduled: () => Promise<unknown>;
  /** Requeue orphaned "running" runs left by a dead worker; returns the count. */
  recover: () => Promise<number>;
  /** Whether any drive is connected (gates the tick — see DrainDeps). Optional so
   *  test runtimes can omit it (absent ⇒ assume configured). */
  isDriveConfigured?: () => Promise<boolean>;
  /** Daily auto-update check (see DrainDeps). Optional so test runtimes can omit it. */
  autoUpdate?: () => Promise<void>;
  /** How many queued runs may go at once (see DrainDeps). Optional so test runtimes can omit it. */
  concurrency?: () => Promise<number>;
  /** Optional host CPU usage sampler (0-100) for pre-claim backpressure. */
  sampleCpuUsagePercent?: () => Promise<number | null> | number | null;
  /** Optional CPU backpressure threshold override (clamped 50-99). */
  cpuBackpressureThreshold?: number;
}

/**
 * The runtime the worker drives in production. Exported so a test can assert the
 * daily-sweep wiring. 调度闸全在 runScheduledType3 内核（per-slot 认领 + 合并补跑）
 * ——桌面与容器同一语义，无任何 env 特例（曾经的 MEDIA_TRACK_PATROL_IGNORE_TIME_GATE
 * 是桌面零点巡检 bug 的源头，已退役）。
 */
export async function defaultRuntime(): Promise<WorkerRuntime> {
  const {
    runNextQueuedWorkflow,
    runScheduledType3,
    runAutoUpdateIfDue,
    recoverOrphanedRuns,
    workerHasConfiguredDrive,
    getWorkerConcurrency,
  } = await import("./workflow-runtime");
  return {
    runNext: (claim) => runNextQueuedWorkflow(claim),
    concurrency: () => getWorkerConcurrency(),
    runScheduled: () => runScheduledType3(),
    // A prebuilt image updates by pulling a new image, not by rebuilding this
    // checkout. Do not even arm the legacy daily updater there.
    ...(resolveUpdateDistribution(process.env) === "local-source" ? { autoUpdate: () => runAutoUpdateIfDue() } : {}),
    recover: () => recoverOrphanedRuns(),
    isDriveConfigured: () => workerHasConfiguredDrive(),
  };
}

/** Test-only: clear the singleton guard and CPU backpressure state so a fresh loop can be started. */
export function __resetBackgroundWorkerForTests(): void {
  started = false;
  lastCpuBackpressureLogAt = -Infinity;
  defaultCpuUsageSampler.reset();
}

/**
 * Start the in-process worker loop. Idempotent (a no-op if already started, so
 * Next's instrumentation calling it more than once is safe). On start it first
 * recovers orphaned "running" runs (crash recovery), THEN polls: each tick
 * drains the queue and runs the self-gated daily sweep. Ticks never overlap: a
 * tick's drain keeps runs on different drives going side by side (see drainQueue),
 * the sweep waits until they have all finished, and the next tick picks up whatever
 * is left. This is what makes a browser "获取" click actually run end-to-end with no
 * external trigger.
 */
export function startBackgroundWorker(options?: { pollMs?: number; runtime?: WorkerRuntime }): void {
  if (started) {
    return;
  }
  if (process.env.MEDIA_TRACK_INPROCESS_WORKER === "0") {
    // Opt-out for multi-instance deploys that run a dedicated worker process.
    return;
  }
  started = true;
  const pollMs = options?.pollMs ?? 3000;
  console.log(`[background-worker] started (poll ${pollMs}ms)`);
  const loadRuntime = options?.runtime ? async () => options.runtime! : defaultRuntime;
  let running = false;
  const tick = async () => {
    // An update is about to replace this process: start nothing new (see update-hold.ts).
    if (running || isUpdateHoldActive(Date.now())) {
      return;
    }
    running = true;
    try {
      // In flight for the updater's busy check: a tick may be between its hold check
      // and claiming a run, or cleaning staging at the end of a patrol.
      await whileInFlight(async () => {
        const runtime = await loadRuntime();
        const drained = await drainQueueOnce({
          runNext: runtime.runNext,
          runScheduled: runtime.runScheduled,
          isDriveConfigured: runtime.isDriveConfigured,
          autoUpdate: runtime.autoUpdate,
          concurrency: runtime.concurrency,
          sampleCpuUsagePercent: runtime.sampleCpuUsagePercent,
          cpuBackpressureThreshold: runtime.cpuBackpressureThreshold,
          pollMs,
        });
        if (drained > 0) {
          console.log(`[background-worker] drained ${drained} queued run(s) this tick`);
        }
      });
    } finally {
      running = false;
    }
  };
  // Recover orphaned runs BEFORE polling, then start the loop. A just-clicked
  // acquisition isn't delayed a full interval (immediate first tick).
  defaultCpuUsageSampler.prime();
  void (async () => {
    try {
      const runtime = await loadRuntime();
      const recovered = await runtime.recover();
      if (recovered > 0) {
        console.log(`[background-worker] recovered ${recovered} orphaned run(s) → requeued`);
      }
    } catch (error) {
      console.error(
        `[background-worker] orphan recovery failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    setInterval(() => {
      void tick();
    }, pollMs);
    void tick();
  })();
}
