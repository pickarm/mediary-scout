import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CHECKIN_ERROR_MAX_LENGTH,
  PostgresCheckinStore,
  confirmManualChannelCheckin,
  createPostgresCheckinStore,
} from "./index.js";

const ADMIN_URL =
  process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL ??
  process.env.MEDIA_TRACK_POSTGRES_URL ??
  "";

if (process.env.MEDIA_TRACK_CI_REQUIRE_POSTGRES === "1" && !ADMIN_URL) {
  throw new Error(
    "MEDIA_TRACK_CI_REQUIRE_POSTGRES=1 requires MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL for checkin-store.pg.test.ts.",
  );
}

async function checkPostgresReachable(url: string): Promise<boolean> {
  if (!url) return false;
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: 1500,
  });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    return false;
  }
}

const reachable = await checkPostgresReachable(ADMIN_URL);
if (!reachable) {
  console.info(
    "Skipping checkin-store.pg.test.ts: set MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL to a reachable PostgreSQL instance.",
  );
}

describe.skipIf(!reachable)("PostgresCheckinStore", () => {
  const dbName = `checkin_pg_test_${randomUUID().replaceAll("-", "")}`.toLowerCase();
  let adminPool: pg.Pool;
  let dbUrl = "";
  let mainPool: pg.Pool;
  let store: PostgresCheckinStore;

  beforeAll(async () => {
    adminPool = new pg.Pool({ connectionString: ADMIN_URL, max: 2 });
    adminPool.on("error", () => {});
    await adminPool.query(`CREATE DATABASE "${dbName}"`);
    const u = new URL(ADMIN_URL);
    u.pathname = `/${dbName}`;
    dbUrl = u.toString();

    mainPool = new pg.Pool({ connectionString: dbUrl, max: 6 });
    mainPool.on("error", () => {});
    store = new PostgresCheckinStore(mainPool);
  }, 60_000);

  afterAll(async () => {
    if (mainPool) {
      await mainPool.end();
    }
    if (adminPool) {
      await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await adminPool.end();
    }
  }, 30_000);

  it("支持 12 并发连接同时 ensureSchema() 无死锁，且表结构与索引匹配迁移策略", async () => {
    const pools = Array.from({ length: 12 }, () => {
      const p = new pg.Pool({ connectionString: dbUrl, max: 2 });
      p.on("error", () => {});
      return p;
    });
    try {
      const results = await Promise.allSettled(
        pools.map((p) => new PostgresCheckinStore(p).ensureSchema()),
      );
      expect(results.filter((r) => r.status === "rejected")).toEqual([]);

      const cols = await mainPool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'checkin_logs'
         ORDER BY ordinal_position`,
      );
      expect(cols.rows.map((r) => r.column_name)).toEqual([
        "id",
        "account_id",
        "channel",
        "checkin_date",
        "status",
        "trigger_source",
        "reward_summary",
        "error_message",
        "attempt_count",
        "details",
        "started_at",
        "finished_at",
        "updated_at",
      ]);

      const indexes = await mainPool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
         WHERE schemaname = 'public' AND tablename = 'checkin_logs'`,
      );
      expect(indexes.rows.map((r) => r.indexname)).toContain(
        "idx_checkin_logs_account_date",
      );
    } finally {
      await Promise.all(pools.map((p) => p.end()));
    }
  });

  it("高并发抢占仅 1 个 proceed，联合 CAS 令牌与租约过期防重签", async () => {
    const accountId = "acct_pg_race";
    const checkinDate = "2026-12-25";
    const attempts = await Promise.all(
      Array.from({ length: 10 }, () =>
        store.beginCheckinAttempt({
          accountId,
          channel: "hdhive",
          checkinDate,
          triggerSource: "scheduler",
          now: "2026-12-25T08:00:00+08:00",
        }),
      ),
    );

    const proceeds = attempts.filter((item) => item.kind === "proceed");
    const inProgress = attempts.filter((item) => item.kind === "in_progress");
    expect(proceeds).toHaveLength(1);
    expect(inProgress).toHaveLength(9);

    const winner = proceeds[0]!;
    expect(winner.record.startedAt).toBe("2026-12-25T00:00:00.000Z");

    // 租约过期后（超过 120s），第二个抢占接管
    const takeover = await store.beginCheckinAttempt({
      accountId,
      channel: "hdhive",
      checkinDate,
      triggerSource: "manual",
      now: "2026-12-25T00:03:00.000Z",
    });
    expect(takeover.kind).toBe("proceed");
    if (takeover.kind !== "proceed") throw new Error("expected takeover proceed");
    expect(takeover.claimAttemptCount).toBe(2);

    // 旧进程迟到提交被联合 CAS 拒绝
    const staleRes = await store.finishCheckinAttempt({
      accountId,
      channel: "hdhive",
      checkinDate,
      claimAttemptCount: winner.claimAttemptCount,
      claimToken: winner.claimToken,
      status: "failed",
      errorMessage: "stale error",
      now: "2026-12-25T00:03:01.000Z",
    });
    expect(staleRes).toBeNull();

    // 接管者提交成功终态，且剥离 _claimToken
    const done = await store.finishCheckinAttempt({
      accountId,
      channel: "hdhive",
      checkinDate,
      claimAttemptCount: takeover.claimAttemptCount,
      claimToken: takeover.claimToken,
      status: "success",
      rewardSummary: "获得 +5 积分",
      details: { points: 5 },
      now: "2026-12-25T00:03:02.000Z",
    });
    expect(done?.status).toBe("success");
    expect(done?.details._claimToken).toBeUndefined();

    // 数据库中也不得残留 _claimToken
    const rawRow = await mainPool.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM checkin_logs WHERE account_id = $1 AND channel = 'hdhive' AND checkin_date = $2`,
      [accountId, checkinDate],
    );
    expect(rawRow.rows[0]?.details._claimToken).toBeUndefined();

    // 当日已完成，后续禁止再次抢占
    const blocked = await store.beginCheckinAttempt({
      accountId,
      channel: "hdhive",
      checkinDate,
      triggerSource: "manual",
      now: "2026-12-25T00:10:00.000Z",
    });
    expect(blocked.kind).toBe("already_done");
  });

  it("支持 scheduler 冷却/跳过、错误截断脱敏、confirmManualCheckin 原子防覆盖与连签日历", async () => {
    const ownStore = createPostgresCheckinStore({ connectionString: dbUrl });
    try {
      const accountId = "acct_pg_cal";

      // 1) quark 连续两天成功
      for (const d of ["2026-12-23", "2026-12-24"]) {
        const c = await ownStore.beginCheckinAttempt({
          accountId,
          channel: "quark",
          checkinDate: d,
          triggerSource: "scheduler",
          now: `${d}T01:00:00.000Z`,
        });
        if (c.kind !== "proceed") throw new Error("expected proceed");
        await ownStore.finishCheckinAttempt({
          accountId,
          channel: "quark",
          checkinDate: d,
          claimAttemptCount: c.claimAttemptCount,
          claimToken: c.claimToken,
          status: "success",
          rewardSummary: "获得 +100 MB 容量",
          now: `${d}T01:00:05.000Z`,
        });
      }

      // 2) juying 今日失败 -> 脱敏截断至 300 字符 + scheduler 1 小时冷却
      const jyClaim = await ownStore.beginCheckinAttempt({
        accountId,
        channel: "juying",
        checkinDate: "2026-12-25",
        triggerSource: "scheduler",
        now: "2026-12-25T01:00:00.000Z",
      });
      if (jyClaim.kind !== "proceed") throw new Error("expected proceed");
      const jyFailed = await ownStore.finishCheckinAttempt({
        accountId,
        channel: "juying",
        checkinDate: "2026-12-25",
        claimAttemptCount: jyClaim.claimAttemptCount,
        claimToken: jyClaim.claimToken,
        status: "failed",
        errorMessage: `失败 password=MY_PG_PASS ${"x".repeat(350)}`,
        secretsToRedact: ["MY_PG_PASS"],
        now: "2026-12-25T01:00:05.000Z",
      });
      expect(jyFailed?.errorMessage?.length).toBeLessThanOrEqual(CHECKIN_ERROR_MAX_LENGTH);
      expect(jyFailed?.errorMessage).not.toContain("MY_PG_PASS");

      const jyCool = await ownStore.beginCheckinAttempt({
        accountId,
        channel: "juying",
        checkinDate: "2026-12-25",
        triggerSource: "scheduler",
        now: "2026-12-25T01:30:00.000Z",
      });
      expect(jyCool.kind).toBe("cooldown");

      // 3) pan115 先记 skipped，再 confirmManualCheckin 转为 manual_confirmed，再次调用幂等
      const pClaim = await ownStore.beginCheckinAttempt({
        accountId,
        channel: "pan115",
        checkinDate: "2026-12-25",
        triggerSource: "scheduler",
        now: "2026-12-25T01:00:00.000Z",
      });
      if (pClaim.kind !== "proceed") throw new Error("expected proceed");
      await ownStore.finishCheckinAttempt({
        accountId,
        channel: "pan115",
        checkinDate: "2026-12-25",
        claimAttemptCount: pClaim.claimAttemptCount,
        claimToken: pClaim.claimToken,
        status: "skipped",
        errorMessage: "风控跳过",
        now: "2026-12-25T01:00:01.000Z",
      });
      const pSkipAgain = await ownStore.beginCheckinAttempt({
        accountId,
        channel: "pan115",
        checkinDate: "2026-12-25",
        triggerSource: "scheduler",
        now: "2026-12-25T01:05:00.000Z",
      });
      expect(pSkipAgain.kind).toBe("already_skipped");

      const confirmed = await confirmManualChannelCheckin({
        store: ownStore,
        accountId,
        channel: "pan115",
        checkinDate: "2026-12-25",
        now: "2026-12-25T02:00:00.000Z",
      });
      expect(confirmed.kind).toBe("confirmed");
      expect(confirmed.record.status).toBe("manual_confirmed");

      const confirmedAgain = await confirmManualChannelCheckin({
        store: ownStore,
        accountId,
        channel: "pan115",
        checkinDate: "2026-12-25",
        now: "2026-12-25T02:01:00.000Z",
      });
      expect(confirmedAgain.kind).toBe("already_done");

      // 4) 查询日历
      const cal = await ownStore.getCheckinCalendar(accountId, {
        days: 14,
        endDate: "2026-12-25",
        timeZone: "Asia/Shanghai",
        schedule: {
          enabled: true,
          channels: { hdhive: true, juying: true, quark: false, hdhaven: false, dian115: false, woniu: false, pan115: true },
        },
      });
      expect(cal.dates).toHaveLength(14);
      expect(cal.summary.enabledCount).toBe(2);
      expect(cal.summary.streakDaysByChannel.quark).toBe(2);
      expect(cal.summary.streakDaysByChannel.pan115).toBe(1);
    } finally {
      await ownStore.close();
    }
  });
});
