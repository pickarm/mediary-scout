import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PAN115_LIFE_SCHEMA_ADVISORY_LOCK_KEY,
  PostgresPan115LifeCursorStore,
} from "./pan115-life-cursor-store.js";
import { PAN115_LIFE_BACKOFF_SCHEDULE_SECONDS } from "./types.js";

const adminConnectionString = process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL;
const integration = describe.skipIf(!adminConnectionString);

integration("PostgresPan115LifeCursorStore", () => {
  let adminPool: pg.Pool;
  let pool: pg.Pool;
  let databaseName: string;
  let dbUrl: string;

  beforeAll(async () => {
    if (!adminConnectionString) {
      throw new Error("MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL is required");
    }
    adminPool = new pg.Pool({ connectionString: adminConnectionString });
    adminPool.on("error", () => {});
    databaseName = `pan115_life_cursor_${randomUUID().replaceAll("-", "")}`;
    await adminPool.query(`CREATE DATABASE "${databaseName}"`);
    const url = new URL(adminConnectionString);
    url.pathname = `/${databaseName}`;
    dbUrl = url.toString();
    pool = new pg.Pool({ connectionString: dbUrl });
    pool.on("error", () => {});
  }, 30_000);

  afterAll(async () => {
    if (pool) await pool.end();
    if (adminPool && databaseName) {
      await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      await adminPool.end();
    }
  }, 30_000);

  it("initializes schema safely under concurrent advisory lock and manages ownsPool", async () => {
    expect(PAN115_LIFE_SCHEMA_ADVISORY_LOCK_KEY).toBe(4_011_989_157);
    const storeA = new PostgresPan115LifeCursorStore(pool);
    const storeB = new PostgresPan115LifeCursorStore(dbUrl);
    await Promise.all([storeA.ensureSchema(), storeB.ensureSchema(), storeA.ensureSchema()]);

    // 传入外部 pool 时 close() 不得关闭共享 pool；自建 pool 时 close() 应正常释放
    await storeA.close();
    await expect(pool.query("SELECT 1")).resolves.toBeDefined();
    await storeB.close();
  });

  it("enforces 405 exponential backoff (300->900->3600->21600->paused) and delayed advanceCursor contract", async () => {
    const store = new PostgresPan115LifeCursorStore(pool);
    await store.ensureSchema();
    const accountId = `acct_${randomUUID().replaceAll("-", "")}`;
    const storageId = `stor_${randomUUID().replaceAll("-", "")}`;

    const initial = await store.upsertSettings(accountId, storageId, {
      enabled: true,
      pollIntervalSeconds: 45,
      debounceSeconds: 12,
      nowIso: "2026-12-25T00:00:00.000Z",
    });
    expect(initial.enabled).toBe(true);
    expect(initial.pollIntervalSeconds).toBe(45);
    expect(initial.debounceSeconds).toBe(12);
    expect(initial.circuitState).toBe("closed");

    // 基线推进游标
    const afterBaseline = await store.recordPullSuccess(accountId, storageId, {
      lastEventId: "1000000000000000100",
      lastEventTime: 1735000100,
      eventCount: 0,
      advanceCursor: true,
      nowIso: "2026-12-25T00:01:00.000Z",
    });
    expect(afterBaseline.lastEventId).toBe("1000000000000000100");
    expect(afterBaseline.lastEventTime).toBe(1735000100);

    // advanceCursor = false 时绝不提前持久化越过待刷新事件的游标
    const afterEnqueue = await store.recordPullSuccess(accountId, storageId, {
      lastEventId: "1000000000000000200",
      lastEventTime: 1735000200,
      eventCount: 3,
      advanceCursor: false,
      nowIso: "2026-12-25T00:02:00.000Z",
    });
    expect(afterEnqueue.lastEventId).toBe("1000000000000000100");
    expect(afterEnqueue.lastEventTime).toBe(1735000100);
    expect(afterEnqueue.lastPolledAt).toBe("2026-12-25T00:02:00.000Z");

    // 连续 4 次 405 退避：300s -> 900s -> 3600s -> 21600s
    const baseMs = Date.parse("2026-12-25T01:00:00.000Z");
    for (let i = 0; i < PAN115_LIFE_BACKOFF_SCHEDULE_SECONDS.length; i += 1) {
      const expectedSec = PAN115_LIFE_BACKOFF_SCHEDULE_SECONDS[i]!;
      const nowIso = new Date(baseMs + i * 1000).toISOString();
      const failed = await store.recordRateLimitFailure(accountId, storageId, {
        errorMessage: "HTTP 405 Method Not Allowed Cookie=UID=secret",
        nowIso,
      });
      expect(failed.consecutive405Count).toBe(i + 1);
      expect(failed.circuitState).toBe("cooldown");
      expect(failed.enabled).toBe(true);
      expect(failed.cooldownUntil).toBe(
        new Date(baseMs + i * 1000 + expectedSec * 1000).toISOString(),
      );
      expect(failed.lastError).not.toContain("secret");
    }

    // 第 5 次进入 paused 且自动置 enabled = false
    const paused = await store.recordRateLimitFailure(accountId, storageId, {
      errorMessage: "HTTP 405 第 5 次触发阻断",
      nowIso: "2026-12-25T02:00:00.000Z",
    });
    expect(paused.consecutive405Count).toBe(5);
    expect(paused.circuitState).toBe("paused");
    expect(paused.enabled).toBe(false);
    expect(paused.cooldownUntil).toBeNull();

    // resetCircuit 只复位熔断，不擅自强开 enabled
    const reset = await store.resetCircuit(accountId, storageId, "2026-12-25T02:05:00.000Z");
    expect(reset?.circuitState).toBe("closed");
    expect(reset?.consecutive405Count).toBe(0);
    expect(reset?.enabled).toBe(false);

    // auth_failed 测试
    await store.upsertSettings(accountId, storageId, { enabled: true });
    const authFailed = await store.recordAuthFailure(accountId, storageId, {
      errorMessage: "errno 990001 登录超时",
      nowIso: "2026-12-25T02:10:00.000Z",
    });
    expect(authFailed.circuitState).toBe("auth_failed");
    expect(authFailed.enabled).toBe(false);
  });
});
