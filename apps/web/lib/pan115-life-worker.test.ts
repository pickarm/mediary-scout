import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  demoMode: false,
  updateHold: false,
  tickCalls: 0,
  tickResult: { polledCount: 0, flushedCount: 0 },
}));

vi.mock("./demo-mode", () => ({
  isDemoMode: () => state.demoMode,
}));

vi.mock("./update-hold", () => ({
  isUpdateHoldActive: () => state.updateHold,
  whileInFlight: async <T>(fn: () => Promise<T>) => fn(),
}));

vi.mock("./pan115-life-runtime", () => ({
  runPan115LifeWorkerTick: async () => {
    state.tickCalls += 1;
    return state.tickResult;
  },
}));

import {
  __resetPan115LifeWorkerForTests,
  runPan115LifeWorkerTickNow,
  startPan115LifeWorker,
} from "./pan115-life-worker";

beforeEach(() => {
  state.demoMode = false;
  state.updateHold = false;
  state.tickCalls = 0;
  state.tickResult = { polledCount: 1, flushedCount: 2 };
  __resetPan115LifeWorkerForTests();
  vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", "1");
  vi.stubEnv("MEDIA_TRACK_REHEARSAL", "0");
  vi.stubEnv("MEDIA_TRACK_PAN115_LIFE_AUTO_POLL", "1");
});

afterEach(() => {
  __resetPan115LifeWorkerForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("pan115-life-worker", () => {
  it("演练模式、演示模式、MEDIA_TRACK_INPROCESS_WORKER=0 下拒绝启动且跳过 tick", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

    vi.stubEnv("MEDIA_TRACK_REHEARSAL", "1");
    startPan115LifeWorker();
    expect(await runPan115LifeWorkerTickNow()).toEqual({ polledCount: 0, flushedCount: 0 });

    vi.stubEnv("MEDIA_TRACK_REHEARSAL", "0");
    state.demoMode = true;
    startPan115LifeWorker();
    expect(await runPan115LifeWorkerTickNow()).toEqual({ polledCount: 0, flushedCount: 0 });

    state.demoMode = false;
    vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", "0");
    startPan115LifeWorker();
    expect(await runPan115LifeWorkerTickNow()).toEqual({ polledCount: 0, flushedCount: 0 });

    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(state.tickCalls).toBe(0);
  });

  it("updateHold 激活时跳过本轮 tick", async () => {
    state.updateHold = true;
    const res = await runPan115LifeWorkerTickNow();
    expect(res).toEqual({ polledCount: 0, flushedCount: 0 });
    expect(state.tickCalls).toBe(0);
  });

  it("常规条件下启动单例定时器并正常推进 runPan115LifeWorkerTick", async () => {
    vi.stubEnv("MEDIA_TRACK_PAN115_LIFE_WORKER_POLL_MS", "2000");
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

    startPan115LifeWorker();
    startPan115LifeWorker();
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);

    const res = await runPan115LifeWorkerTickNow();
    expect(res).toEqual({ polledCount: 1, flushedCount: 2 });
    expect(state.tickCalls).toBe(1);
  });
});
