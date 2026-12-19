import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { getStorageBrand } from "@media-track/workflow";
import {
  DEFAULT_NAMING_TEMPLATES,
  PostgresIdentificationStore,
  PostgresOrganizationStore,
  PostgresScanStore,
  resetLibraryTaskLogHubForTest,
} from "@media-track/workflow/library";
import { getLibraryExecutionSnapshot } from "./library-execution-status";

const adminURL = process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL;

describe.skipIf(!adminURL)("library execution snapshot aggregation (PostgreSQL)", () => {
  it("computes accurate phase progress, active file fallback, and cold-start logs", async () => {
    resetLibraryTaskLogHubForTest();
    const dbName = `exec_status_${randomUUID().replaceAll("-", "")}`;
    const adminPool = new Pool({ connectionString: adminURL });
    adminPool.on("error", () => {});
    let pool: Pool | null = null;
    try {
      await adminPool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(adminURL!);
      url.pathname = `/${dbName}`;
      pool = new Pool({ connectionString: url.toString() });
      pool.on("error", () => {});

      const scanStore = new PostgresScanStore(pool);
      const idStore = new PostgresIdentificationStore(pool);
      const orgStore = new PostgresOrganizationStore(pool);
      await Promise.all([scanStore.ensureSchema(), idStore.ensureSchema(), orgStore.ensureSchema()]);

      const provider = getStorageBrand("quark").provider;
      await pool.query(
        "INSERT INTO connected_storages(id,account_id,provider,provider_uid,payload,created_at) VALUES('drive','acct',$1,'uid','{}'::jsonb,'2026-12-19T00:00:00.000Z')",
        [provider],
      );

      const scope = { accountId: "acct", connectedStorageId: "drive" };
      await scanStore.saveConfiguration({
        configId: "cfg-1",
        scope,
        sourceRoots: [{ directoryId: "root", name: "Library" }],
        movieTargetDirectoryId: "root",
        tvTargetDirectoryId: "root",
        mediaKind: "mixed",
        dailyScheduleEnabled: false,
        dailyScheduleTime: null,
        dailyScheduleTimezone: "Asia/Shanghai",
        autoOrganize: false,
        autoAcquire: false,
        templates: DEFAULT_NAMING_TEMPLATES,
      });

      await pool.query(
        `INSERT INTO library_scan_tasks(account_id,connected_storage_id,task_id,config_id,status,directories_done,files_discovered,directories_discovered,created_at,updated_at)
         VALUES('acct','drive','task-1','cfg-1','completed',4,3,4,'2026-12-19T01:00:00.000Z','2026-12-19T01:05:00.000Z')`,
      );
      await pool.query(
        `INSERT INTO library_scan_files(account_id,connected_storage_id,file_id,parent_directory_id,name,is_directory,size_bytes,path)
         VALUES
           ('acct','drive','f-1','root','a.mkv',false,1000,'Library/a.mkv'),
           ('acct','drive','f-2','root','b.mkv',false,2000,'Library/b.mkv'),
           ('acct','drive','f-3','root','c.mkv',false,3000,'Library/c.mkv')`,
      );
      await pool.query(
        `INSERT INTO library_scan_task_files(account_id,connected_storage_id,task_id,file_id,parent_directory_id,name,is_directory,size_bytes,path)
         VALUES
           ('acct','drive','task-1','f-1','root','a.mkv',false,1000,'Library/a.mkv'),
           ('acct','drive','task-1','f-2','root','b.mkv',false,2000,'Library/b.mkv'),
           ('acct','drive','task-1','f-3','root','c.mkv',false,3000,'Library/c.mkv')`,
      );
      await pool.query(
        `INSERT INTO library_identification_jobs(account_id,connected_storage_id,task_id,status,lease_id,lease_expires_at,attempts,created_at,updated_at)
         VALUES('acct','drive','task-1','running','l1','2099-01-01T00:00:00.000Z',1,'2026-12-19T01:05:00.000Z','2026-12-19T01:06:00.000Z')`,
      );
      await pool.query(
        `INSERT INTO library_scan_identifications(account_id,connected_storage_id,task_id,file_id,status,reason,import_status,manual,updated_at)
         VALUES
           ('acct','drive','task-1','f-1','confirmed','唯一匹配','imported',false,'2026-12-19T01:06:01.000Z'),
           ('acct','drive','task-1','f-2','pending','需要确认','not_applicable',false,'2026-12-19T01:06:02.000Z')`,
      );
      await pool.query(
        `INSERT INTO library_organization_plans(account_id,connected_storage_id,task_id,operation_key,source_root_ids,target_root_ids,status,execute_requested,created_at,updated_at)
         VALUES('acct','drive','task-1','org-1','["root"]'::jsonb,'["root"]'::jsonb,'running',true,'2026-12-19T01:07:00.000Z','2026-12-19T01:07:05.000Z')`,
      );
      await pool.query(
        `INSERT INTO library_organization_operations(account_id,connected_storage_id,task_id,operation_key,operation_id,file_id,original_parent_id,original_name,target_root_id,target_relative_path,target_name,status,updated_at)
         VALUES
           ('acct','drive','task-1','org-1','op-1','f-1','root','a.mkv','root','Movies/A (2024)/a.mkv','a.mkv','verified','2026-12-19T01:07:10.000Z'),
           ('acct','drive','task-1','org-1','op-2','f-2','root','b.mkv','root','Movies/B (2024)/b.mkv','b.mkv','running','2026-12-19T01:07:15.000Z')`,
      );

      const snapshot = await getLibraryExecutionSnapshot(pool, scope);
      expect(snapshot.hasActiveWork).toBe(true);
      expect(snapshot.stage).toBe("organizing");
      expect(snapshot.phases.scan).toMatchObject({ status: "completed", done: 4, total: 4, percent: 100 });
      expect(snapshot.phases.identify).toMatchObject({ status: "running", done: 2, total: 3, percent: 67 });
      expect(snapshot.phases.organize).toMatchObject({ status: "running", done: 1, total: 2, percent: 50 });
      expect(snapshot.activeFile).toBe("b.mkv");
      expect(snapshot.actionText).toContain("b.mkv");
      expect(snapshot.logs).toHaveLength(4);
      expect(snapshot.logs.every((entry) => entry.seq < 0)).toBe(true);
      expect(snapshot.lastSeq).toBe(0);
    } finally {
      if (pool) await pool.end().catch(() => {});
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await adminPool.end().catch(() => {});
    }
  });
});
