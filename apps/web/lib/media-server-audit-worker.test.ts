import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resetMediaServerAuditWorkerForTests,
  runMediaServerAuditWorkerTick,
  startMediaServerAuditWorker,
} from "./media-server-audit-worker";

describe("media-server-audit-worker", () => {
  afterEach(() => {
    resetMediaServerAuditWorkerForTests();
    vi.unstubAllEnvs();
  });

  it("refuses to start or run ticks in rehearsal, demo, or disabled-worker mode", async () => {
    vi.stubEnv("MEDIA_TRACK_REHEARSAL", "1");
    startMediaServerAuditWorker();
    expect(await runMediaServerAuditWorkerTick()).toBe(0);

    resetMediaServerAuditWorkerForTests();
    vi.stubEnv("MEDIA_TRACK_REHEARSAL", "0");
    vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", "0");
    startMediaServerAuditWorker();
    expect(await runMediaServerAuditWorkerTick()).toBe(0);

    resetMediaServerAuditWorkerForTests();
    vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", "1");
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
    startMediaServerAuditWorker();
    expect(await runMediaServerAuditWorkerTick()).toBe(0);
  });
});
