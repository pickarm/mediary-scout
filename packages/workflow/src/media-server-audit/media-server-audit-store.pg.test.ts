import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MEDIA_SERVER_AUDIT_SCHEMA_ADVISORY_LOCK_KEY,
  PostgresMediaServerAuditStore,
} from "./media-server-audit-store.js";
import { createEmptyMediaServerAuditSnapshot } from "./types.js";

const adminConnectionString = process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL;
const integration = describe.skipIf(!adminConnectionString);

integration("PostgresMediaServerAuditStore", () => {
  let adminPool: pg.Pool;
  let pool: pg.Pool;
  let databaseName: string;

  beforeAll(async () => {
    if (!adminConnectionString) {
      throw new Error("MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL is required");
    }
    adminPool = new pg.Pool({ connectionString: adminConnectionString });
    adminPool.on("error", () => {});
    databaseName = `media_server_audit_${randomUUID().replaceAll("-", "")}`;
    await adminPool.query(`CREATE DATABASE "${databaseName}"`);
    const url = new URL(adminConnectionString);
    url.pathname = `/${databaseName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    pool.on("error", () => {});
  }, 30_000);

  afterAll(async () => {
    if (pool) await pool.end();
    if (adminPool && databaseName) {
      await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      await adminPool.end();
    }
  }, 30_000);

  it("initializes schema under advisory lock and persists snapshots + isolated signatures", async () => {
    expect(MEDIA_SERVER_AUDIT_SCHEMA_ADVISORY_LOCK_KEY).toBe(4_011_989_158);
    const storeA = new PostgresMediaServerAuditStore(pool);
    const storeB = new PostgresMediaServerAuditStore(pool);
    await Promise.all([storeA.ensureSchema(), storeB.ensureSchema()]);

    const emptySnap = await storeA.getRunSnapshot("acct_a");
    expect(emptySnap.status).toBe("idle");

    await storeA.saveRunSnapshot("acct_a", {
      ...createEmptyMediaServerAuditSnapshot(),
      status: "completed",
      seriesScanned: 3,
      summaryMessage: "已完成扫描",
      finishedAt: "2026-12-26T01:00:00.000Z",
    });
    expect((await storeA.getRunSnapshot("acct_a")).seriesScanned).toBe(3);
    expect((await storeA.getRunSnapshot("acct_b")).status).toBe("idle");

    await storeA.upsertSignatureState({
      accountId: "acct_a",
      serverKind: "emby",
      itemKey: "emby:missing:tv:9001:S01",
      auditKind: "missing",
      mediaType: "tv",
      tmdbId: 9001,
      seasonNumber: 1,
      signature: "sig_1",
      status: "enqueued",
      lastWorkflowRunId: "run_1",
    });

    const statesA = await storeA.listSignatureStates("acct_a");
    const statesB = await storeA.listSignatureStates("acct_b");
    expect(statesA).toHaveLength(1);
    expect(statesA[0]?.signature).toBe("sig_1");
    expect(statesB).toHaveLength(0);

    const cleared = await storeA.clearSignatureStates("acct_a");
    expect(cleared).toBe(1);
    expect(await storeA.listSignatureStates("acct_a")).toHaveLength(0);
    // 清理签名不应删除运行摘要
    expect((await storeA.getRunSnapshot("acct_a")).status).toBe("completed");
  });
});
