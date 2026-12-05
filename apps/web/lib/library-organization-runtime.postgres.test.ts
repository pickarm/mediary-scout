import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { getStorageBrand } from "@media-track/workflow";
import {
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_NAMING_TEMPLATES,
  PostgresAutoOrganizationStore,
  PostgresIdentificationStore,
  PostgresLibraryStore,
  PostgresScanStore,
} from "@media-track/workflow/library";
import {
  OrganizationRuntimeService,
  getStorageActiveOrganizationWork,
  stopLibraryOrganizationForStorage,
} from "./library-organization-runtime";

const adminURL=process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL;

describe.skipIf(!adminURL)("F08c PostgreSQL runtime recovery with a fake cloud",()=>{
  it("previews without writes, executes under the account fence, and repairs a verified move after restart",async()=>{
    const dbName=`organization_runtime_${randomUUID().replaceAll("-","")}`;
    const adminPool=new Pool({connectionString:adminURL});
    let pool:Pool|null=null;
    const fence=new TestFence();
    const cloud=new FakeCloud(fence);
    const authorizedRootCalls:string[][]=[];
    try {
      await adminPool.query(`CREATE DATABASE ${dbName}`);
      const url=new URL(adminURL!); url.pathname=`/${dbName}`;
      pool=new Pool({connectionString:url.toString()});
      pool.on("error", () => {});
      const provider=getStorageBrand("quark").provider;
      const scanStore=new PostgresScanStore(pool); await scanStore.ensureSchema();
      await pool.query("INSERT INTO connected_storages(id,account_id,provider,provider_uid,payload,created_at) VALUES('drive','acct',$1,'uid','{}'::jsonb,'now')",[provider]);
      const scope={accountId:"acct",connectedStorageId:"drive"};
      const configuration={
        configId:"config",scope,sourceRoots:[{directoryId:"src",name:"Source"},{directoryId:"target",name:"Library"}],
        movieTargetDirectoryId:"target",tvTargetDirectoryId:"target",mediaKind:"mixed" as const,
        dailyScheduleEnabled:false,dailyScheduleTime:null,dailyScheduleTimezone:"Asia/Shanghai" as const,
        autoOrganize:false,autoAcquire:false as const,templates:DEFAULT_NAMING_TEMPLATES,
      };
      await scanStore.saveConfiguration(configuration);
      await scanStore.createTask({taskId:"task",scope,configuration,roots:configuration.sourceRoots,now:"2026-11-14T00:00:00.000Z"});
      expect(await scanStore.claimTask(scope,"task","scan-lease","2026-11-14T00:00:00.000Z","2026-11-14T00:02:00.000Z")).toBe(true);
      await pool.query("INSERT INTO library_scan_files(account_id,connected_storage_id,file_id,parent_directory_id,name,is_directory,path) VALUES('acct','drive','file','src','raw.mkv',false,'Source/raw.mkv')");
      await pool.query("INSERT INTO library_scan_task_files(account_id,connected_storage_id,task_id,file_id,parent_directory_id,name,is_directory,path) VALUES('acct','drive','task','file','src','raw.mkv',false,'Source/raw.mkv')");
      expect(await scanStore.finishTask({scope,taskId:"task",leaseId:"scan-lease",status:"completed",now:"2026-11-14T00:00:01.000Z"})).toBe(true);
      const title={id:"tmdb_movie_123",tmdbId:123,type:"movie" as const,title:"Film",originalTitle:"Film Original",year:2024,aliases:[]};
      const season={id:"tmdb_movie_123_movie",mediaTitleId:title.id,seasonNumber:1,status:"active" as const,qualityPreference:"",storageDirectoryId:"src",totalEpisodes:1,latestAiredEpisode:0,latestAiredSource:"unknown" as const};
      const libraryStore=new PostgresLibraryStore(pool);
      await libraryStore.importExistingMedia({accountId:"acct",connectedStorageId:"drive",title,season,episodes:[],files:[{fileId:"file",parentDirectoryId:"src",episodeCode:"S01E01"}],directories:[{directoryId:"src",parentDirectoryId:null}],now:"2026-11-14T00:00:02.000Z"});

      const service=new OrganizationRuntimeService(
        scope,
        { storageFactory: async (roots) => { authorizedRootCalls.push([...roots]); return cloud; } },
        pool,
        "quark:uid",
        fence,
      );
      const plan=await service.preview("task",{fileIds:["file"]});
      expect(cloud.writeCount).toBe(0);
      expect(plan.operations).toHaveLength(1);
      expect(authorizedRootCalls[0]).toEqual(["src","target"]);
      expect(await service.store.requestExecution(scope,"task",plan.operationKey,"2026-11-14T00:00:03.000Z")).toBe(true);
      const completed=await service.executeSlice("task",plan.operationKey);
      expect(completed.status).toBe("completed");
      expect(cloud.writeCount).toBe(3);
      expect(authorizedRootCalls[1]).toEqual(["src","target"]);
      expect((await libraryStore.listPhysicalFileBindings({accountId:"acct",connectedStorageId:"drive",limit:10})).find(({fileId})=>fileId==="file")?.parentDirectoryId).toBe("dir-1");

      // Simulate process exit after F06 persisted verified but before F02 sync.
      await pool.query("UPDATE library_file_bindings SET parent_directory_id='src' WHERE account_id='acct' AND connected_storage_id='drive' AND file_id='file'");
      expect(await service.store.listVerifiedLocationPlanKeys(scope,10)).toEqual([{taskId:"task",operationKey:plan.operationKey}]);
      expect(await service.recoverVerifiedBindings()).toBe(1);
      expect(authorizedRootCalls[2]).toEqual(["src","target"]);
      expect((await libraryStore.listPhysicalFileBindings({accountId:"acct",connectedStorageId:"drive",limit:10})).find(({fileId})=>fileId==="file")?.parentDirectoryId).toBe("dir-1");
      expect(cloud.writeCount).toBe(3);
      expect(await service.store.listVerifiedLocationPlanKeys(scope,10)).toEqual([]);

      expect(await service.store.getTaskOrganizeConcurrency(scope, "task")).toBe(3);
      const historyPage = await service.store.listOperationHistory(scope, { page: 1, pageSize: 20, status: "verified" });
      expect(historyPage).toMatchObject({
        page: 1,
        pageSize: 20,
        total: 1,
        totalPages: 1,
        counts: { all: 1, running: 0, planned: 0, verified: 1, failed: 0 },
      });
      expect(historyPage.items[0]?.fileId).toBe("file");

      fence.failNextAssertion=true;
      await expect(service.executeSlice("task",plan.operationKey)).rejects.toThrow("FENCE_LOST");
      expect(cloud.writeCount).toBe(3);
      const previousRehearsal=process.env.MEDIA_TRACK_REHEARSAL;
      process.env.MEDIA_TRACK_REHEARSAL="1";
      try { await expect(service.executeSlice("task",plan.operationKey)).rejects.toThrow(/演练模式/); }
      finally { if(previousRehearsal===undefined) delete process.env.MEDIA_TRACK_REHEARSAL; else process.env.MEDIA_TRACK_REHEARSAL=previousRehearsal; }
      expect(cloud.writeCount).toBe(3);
    } finally {
      await pool?.end();
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(()=>undefined);
      await adminPool.end();
    }
  },30_000);

  it("primes nested ancestor directories top-down for listed write-scope drives before renaming", async () => {
    const dbName = `organization_listed_${randomUUID().replaceAll("-", "")}`;
    const adminPool = new Pool({ connectionString: adminURL });
    let pool: Pool | null = null;
    const fence = new TestFence();
    try {
      await adminPool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(adminURL!);
      url.pathname = `/${dbName}`;
      pool = new Pool({ connectionString: url.toString() });
      pool.on("error", () => {});
      const provider = getStorageBrand("guangya").provider;
      const scanStore = new PostgresScanStore(pool);
      await scanStore.ensureSchema();
      await pool.query("INSERT INTO connected_storages(id,account_id,provider,provider_uid,payload,created_at) VALUES('drive','acct',$1,'uid','{}'::jsonb,'now')", [provider]);
      const scope = { accountId: "acct", connectedStorageId: "drive" };
      const configuration = {
        configId: "config",
        scope,
        sourceRoots: [{ directoryId: "src", name: "Movies" }],
        movieTargetDirectoryId: "src",
        tvTargetDirectoryId: "src",
        mediaKind: "mixed" as const,
        dailyScheduleEnabled: false,
        dailyScheduleTime: null,
        dailyScheduleTimezone: "Asia/Shanghai" as const,
        autoOrganize: true,
        organizeConcurrency: 3,
        autoAcquire: false as const,
        templates: DEFAULT_NAMING_TEMPLATES,
      };
      await scanStore.saveConfiguration(configuration);
      await scanStore.createTask({ taskId: "task", scope, configuration, roots: configuration.sourceRoots, now: "2026-11-14T00:00:00.000Z" });
      expect(await scanStore.claimTask(scope, "task", "scan-lease", "2026-11-14T00:00:00.000Z", "2026-11-14T00:02:00.000Z")).toBe(true);
      await pool.query(
        "INSERT INTO library_scan_directories(account_id,connected_storage_id,task_id,directory_id,parent_directory_id,path,next_page,status) VALUES('acct','drive','task','wrapper','src','Movies/Wrapper',0,'done'),('acct','drive','task','nested','wrapper','Movies/Wrapper/Part1',0,'done')",
      );
      await pool.query("INSERT INTO library_scan_files(account_id,connected_storage_id,file_id,parent_directory_id,name,is_directory,path) VALUES('acct','drive','file-nested','nested','raw.mkv',false,'Movies/Wrapper/Part1/raw.mkv')");
      await pool.query("INSERT INTO library_scan_task_files(account_id,connected_storage_id,task_id,file_id,parent_directory_id,name,is_directory,path) VALUES('acct','drive','task','file-nested','nested','raw.mkv',false,'Movies/Wrapper/Part1/raw.mkv')");
      expect(await scanStore.finishTask({ scope, taskId: "task", leaseId: "scan-lease", status: "completed", now: "2026-11-14T00:00:01.000Z" })).toBe(true);

      const title = { id: "tmdb_movie_672", tmdbId: 672, type: "movie" as const, title: "哈利·波特与密室", originalTitle: "Harry Potter", year: 2002, aliases: [] };
      const season = { id: "tmdb_movie_672_movie", mediaTitleId: title.id, seasonNumber: 1, status: "active" as const, qualityPreference: "", storageDirectoryId: "src", totalEpisodes: 1, latestAiredEpisode: 0, latestAiredSource: "unknown" as const };
      const libraryStore = new PostgresLibraryStore(pool);
      await libraryStore.importExistingMedia({
        accountId: "acct",
        connectedStorageId: "drive",
        title,
        season,
        episodes: [],
        files: [{ fileId: "file-nested", parentDirectoryId: "nested", episodeCode: "S01E01" }],
        directories: [{ directoryId: "nested", parentDirectoryId: "wrapper" }],
        now: "2026-11-14T00:00:02.000Z",
      });

      const unprimed = new OrganizationRuntimeService(
        scope,
        { storageFactory: async (roots) => new ListedScopeFakeCloud(fence, roots) },
        pool,
        "guangya:uid",
        fence,
        false,
      );
      const plan = await unprimed.preview("task", { fileIds: ["file-nested"] });
      expect(await unprimed.store.requestExecution(scope, "task", plan.operationKey, "2026-11-14T00:00:03.000Z")).toBe(true);
      const failedResult = await unprimed.executeSlice("task", plan.operationKey);
      expect(failedResult.status).toBe("failed");
      expect(failedResult.operations[0]?.error).toContain("WRITE_SCOPE_VIOLATION");
      expect(await unprimed.store.listFailedPlans(scope, 10)).toEqual([{ taskId: "task", operationKey: plan.operationKey }]);

      const primed = new OrganizationRuntimeService(
        scope,
        { storageFactory: async (roots) => new ListedScopeFakeCloud(fence, roots) },
        pool,
        "guangya:uid",
        fence,
        true,
      );
      expect(await primed.store.requestExecution(scope, "task", plan.operationKey, "2026-11-14T00:00:04.000Z")).toBe(true);
      const completed = await primed.executeSlice("task", plan.operationKey);
      expect(completed.status).toBe("completed");
      expect(completed.operations[0]?.status).toBe("verified");
      expect(await primed.store.listFailedPlans(scope, 10)).toEqual([]);
    } finally {
      await pool?.end();
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
      await adminPool.end();
    }
  }, 30_000);

  it("persists circuit breaker halt state after consecutive failures and stops active tasks without touching msg_* tasks", async () => {
    const dbName = `organization_halt_${randomUUID().replaceAll("-", "")}`;
    const adminPool = new Pool({ connectionString: adminURL });
    let pool: Pool | null = null;
    const fence = new TestFence();
    try {
      await adminPool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(adminURL!);
      url.pathname = `/${dbName}`;
      pool = new Pool({ connectionString: url.toString() });
      pool.on("error", () => {});
      const provider = getStorageBrand("quark").provider;
      const scanStore = new PostgresScanStore(pool);
      const idStore = new PostgresIdentificationStore(pool);
      const autoStore = new PostgresAutoOrganizationStore(pool);
      await Promise.all([scanStore.ensureSchema(), idStore.ensureSchema(), autoStore.ensureSchema()]);
      await pool.query("INSERT INTO connected_storages(id,account_id,provider,provider_uid,payload,created_at) VALUES('drive','acct',$1,'uid','{}'::jsonb,'now')", [provider]);
      const scope = { accountId: "acct", connectedStorageId: "drive" };
      const configuration = {
        configId: "config",
        scope,
        sourceRoots: [{ directoryId: "src", name: "Source" }, { directoryId: "target", name: "Library" }],
        movieTargetDirectoryId: "target",
        tvTargetDirectoryId: "target",
        mediaKind: "mixed" as const,
        dailyScheduleEnabled: false,
        dailyScheduleTime: null,
        dailyScheduleTimezone: "Asia/Shanghai" as const,
        autoOrganize: false,
        autoAcquire: false as const,
        templates: { ...DEFAULT_NAMING_TEMPLATES, movieFile: "{originalName}{ext}" },
      };
      await scanStore.saveConfiguration(configuration);
      await scanStore.saveConfiguration({ ...configuration, configId: "msg_bot_cfg" });
      await scanStore.createTask({ taskId: "task", scope, configuration, roots: configuration.sourceRoots, now: "2026-11-28T00:00:00.000Z" });
      await scanStore.createTask({ taskId: "task_active", scope, configuration, roots: configuration.sourceRoots, now: "2026-11-28T00:00:00.000Z" });
      await scanStore.createTask({ taskId: "msg_task_1", scope, configuration: { ...configuration, configId: "msg_bot_cfg" }, roots: configuration.sourceRoots, now: "2026-11-28T00:00:00.000Z" });

      expect(await scanStore.claimTask(scope, "task", "scan-lease", "2026-11-28T00:00:00.000Z", "2026-11-28T00:02:00.000Z")).toBe(true);
      const libraryStore = new PostgresLibraryStore(pool);
      for (let i = 1; i <= 7; i += 1) {
        const fid = `f${i}`;
        await pool.query(
          "INSERT INTO library_scan_files(account_id,connected_storage_id,file_id,parent_directory_id,name,is_directory,path) VALUES('acct','drive',$1,'src',$2,false,$3)",
          [fid, `Movie${i}.mkv`, `Source/Movie${i}.mkv`],
        );
        await pool.query(
          "INSERT INTO library_scan_task_files(account_id,connected_storage_id,task_id,file_id,parent_directory_id,name,is_directory,path) VALUES('acct','drive','task',$1,'src',$2,false,$3)",
          [fid, `Movie${i}.mkv`, `Source/Movie${i}.mkv`],
        );
        await libraryStore.importExistingMedia({
          accountId: "acct",
          connectedStorageId: "drive",
          title: { id: `tmdb_movie_${900 + i}`, tmdbId: 900 + i, type: "movie", title: `BatchMovie${i}`, originalTitle: `BatchMovie${i}`, year: 2024, aliases: [] },
          season: { id: `tmdb_movie_${900 + i}_movie`, mediaTitleId: `tmdb_movie_${900 + i}`, seasonNumber: 1, status: "active", qualityPreference: "", storageDirectoryId: "src", totalEpisodes: 1, latestAiredEpisode: 0, latestAiredSource: "unknown" },
          episodes: [],
          files: [{ fileId: fid, parentDirectoryId: "src", episodeCode: "S01E01" }],
          directories: [{ directoryId: "src", parentDirectoryId: null }],
          now: "2026-11-28T00:00:02.000Z",
        });
      }
      expect(await scanStore.finishTask({ scope, taskId: "task", leaseId: "scan-lease", status: "completed", now: "2026-11-28T00:00:02.000Z" })).toBe(true);

      const alwaysFailCloud = new FakeCloud(fence);
      for (let i = 1; i <= 7; i += 1) {
        (alwaysFailCloud as unknown as { items: Map<string, { fileId: string; parentId: string; name: string; isDirectory: boolean }> }).items.set(`f${i}`, {
          fileId: `f${i}`,
          parentId: "src",
          name: `Movie${i}.mkv`,
          isDirectory: false,
        });
      }
      alwaysFailCloud.createDir = async () => {
        throw new Error("网盘写入限流 429");
      };

      const service = new OrganizationRuntimeService(
        scope,
        { storageFactory: async () => alwaysFailCloud },
        pool,
        "quark:uid",
        fence,
      );
      await service.store.ensureSchema();
      const plan = await service.preview("task", { limit: 10 });
      await pool.query(
        "INSERT INTO library_auto_organization_tasks(account_id,connected_storage_id,task_id,config_id,status,operation_key,created_at,updated_at) VALUES('acct','drive','task','config','requested',$1,'2026-11-28T00:00:03.000Z','2026-11-28T00:00:03.000Z')",
        [plan.operationKey],
      );
      expect(await service.store.requestExecution(scope, "task", plan.operationKey, "2026-11-28T00:00:03.000Z")).toBe(true);
      await pool.query("UPDATE library_scan_configs SET configuration = jsonb_set(configuration, '{organizeConcurrency}', '1') WHERE account_id='acct' AND connected_storage_id='drive' AND config_id='config'");

      const haltedPlan = await service.executeSlice("task", plan.operationKey);
      expect(haltedPlan.status).toBe("failed");
      const haltState = await service.store.getLatestHaltState(scope, DEFAULT_MAX_CONSECUTIVE_FAILURES);
      expect(haltState).not.toBeNull();
      expect(haltState?.consecutiveFailures).toBe(5);
      expect(haltState?.remainingPlanned).toBe(2);
      expect(haltState?.lastError).toContain("网盘写入限流 429");

      const autoRow = await pool.query<{ status: string; last_error: string }>(
        "SELECT status, last_error FROM library_auto_organization_tasks WHERE account_id='acct' AND connected_storage_id='drive' AND task_id='task'",
      );
      expect(autoRow.rows[0]?.status).toBe("failed");
      expect(autoRow.rows[0]?.last_error).toContain("连续失败 5 项已自动停止");

      // 再准备可手动停止的扫描/识别/整理任务及不应被停止的 msg_* 任务
      await pool.query(
        "INSERT INTO library_identification_jobs(account_id,connected_storage_id,task_id,status,created_at,updated_at) VALUES('acct','drive','task_active','pending','now','now'),('acct','drive','msg_task_1','pending','now','now')",
      );
      await service.store.requestExecution(scope, "task", plan.operationKey, "2026-11-28T00:00:05.000Z");

      const stopResult = await stopLibraryOrganizationForStorage("acct", "drive", pool);
      expect(stopResult.stopped).toBe(true);
      expect(stopResult.stoppedPlans).toBe(1);
      expect(stopResult.stoppedScanTasks).toBe(1);
      expect(stopResult.stoppedIdentificationJobs).toBe(1);

      const afterStopPlan = await service.store.get(scope, "task", plan.operationKey);
      expect(afterStopPlan?.executeRequested).toBe(false);
      const scanStatuses = await pool.query<{ task_id: string; status: string }>(
        "SELECT task_id, status FROM library_scan_tasks WHERE account_id='acct' AND connected_storage_id='drive' AND task_id IN ('task_active','msg_task_1')",
      );
      expect(Object.fromEntries(scanStatuses.rows.map((r) => [r.task_id, r.status]))).toEqual({
        task_active: "cancelled",
        msg_task_1: "queued",
      });
    } finally {
      await pool?.end();
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
      await adminPool.end();
    }
  }, 30_000);

  it("abandons stale plans with OrganizationAuthorizationError and ignores superseded verified rows", async () => {
    const dbName = `organization_stale_${randomUUID().replaceAll("-", "")}`;
    const adminPool = new Pool({ connectionString: adminURL });
    let pool: Pool | null = null;
    const fence = new TestFence();
    try {
      await adminPool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(adminURL!);
      url.pathname = `/${dbName}`;
      pool = new Pool({ connectionString: url.toString() });
      pool.on("error", () => {});
      const provider = getStorageBrand("quark").provider;
      const scanStore = new PostgresScanStore(pool);
      await scanStore.ensureSchema();
      await pool.query("INSERT INTO connected_storages(id,account_id,provider,provider_uid,payload,created_at) VALUES('drive','acct',$1,'uid','{}'::jsonb,'now')", [provider]);
      const scope = { accountId: "acct", connectedStorageId: "drive" };
      const configuration = {
        configId: "config",
        scope,
        sourceRoots: [{ directoryId: "src", name: "Source" }, { directoryId: "target", name: "Library" }],
        movieTargetDirectoryId: "target",
        tvTargetDirectoryId: "target",
        mediaKind: "mixed" as const,
        dailyScheduleEnabled: false,
        dailyScheduleTime: null,
        dailyScheduleTimezone: "Asia/Shanghai" as const,
        autoOrganize: false,
        autoAcquire: false as const,
        templates: DEFAULT_NAMING_TEMPLATES,
      };
      await scanStore.saveConfiguration(configuration);
      await scanStore.createTask({ taskId: "task-old", scope, configuration, roots: configuration.sourceRoots, now: "2026-11-28T00:00:00.000Z" });
      expect(await scanStore.claimTask(scope, "task-old", "lease-1", "2026-11-28T00:00:00.000Z", "2026-11-28T00:02:00.000Z")).toBe(true);
      await pool.query("INSERT INTO library_scan_files(account_id,connected_storage_id,file_id,parent_directory_id,name,is_directory,path) VALUES('acct','drive','file-moved','src','Movie.mkv',false,'Source/Movie.mkv')");
      await pool.query("INSERT INTO library_scan_task_files(account_id,connected_storage_id,task_id,file_id,parent_directory_id,name,is_directory,path) VALUES('acct','drive','task-old','file-moved','src','Movie.mkv',false,'Source/Movie.mkv')");
      expect(await scanStore.finishTask({ scope, taskId: "task-old", leaseId: "lease-1", status: "completed", now: "2026-11-28T00:00:01.000Z" })).toBe(true);

      const title = { id: "tmdb_movie_321", tmdbId: 321, type: "movie" as const, title: "OldFilm", originalTitle: "OldFilm", year: 2023, aliases: [] };
      const season = { id: "tmdb_movie_321_movie", mediaTitleId: title.id, seasonNumber: 1, status: "active" as const, qualityPreference: "", storageDirectoryId: "src", totalEpisodes: 1, latestAiredEpisode: 0, latestAiredSource: "unknown" as const };
      const libraryStore = new PostgresLibraryStore(pool);
      await libraryStore.importExistingMedia({
        accountId: "acct",
        connectedStorageId: "drive",
        title,
        season,
        episodes: [],
        files: [{ fileId: "file-moved", parentDirectoryId: "src", episodeCode: "S01E01" }],
        directories: [{ directoryId: "src", parentDirectoryId: null }],
        now: "2026-11-28T00:00:02.000Z",
      });

      const service = new OrganizationRuntimeService(
        scope,
        { storageFactory: async () => new FakeCloud(fence) },
        pool,
        "quark:uid",
        fence,
      );
      const oldPlan = await service.preview("task-old", { fileIds: ["file-moved"] });
      await service.store.requestExecution(scope, "task-old", oldPlan.operationKey, "2026-11-28T00:00:03.000Z");

      // 模拟另一个后续新整理任务已把该文件移入 dir-new，并同步了 binding 的 parent_directory_id。
      await scanStore.createTask({ taskId: "task-new", scope, configuration, roots: configuration.sourceRoots, now: "2026-11-29T00:00:00.000Z" });
      await pool.query(
        "INSERT INTO library_organization_plans(account_id,connected_storage_id,task_id,operation_key,source_root_ids,target_root_ids,target_roots_by_media_type,skipped_files,status,execute_requested,created_at,updated_at) VALUES('acct','drive','task-new','org_newer','[\"src\",\"target\"]'::jsonb,'[\"target\"]'::jsonb,'{\"movie\":\"target\"}'::jsonb,'[]'::jsonb,'completed',false,'2026-11-29T00:00:00.000Z','2026-11-29T00:00:05.000Z')",
      );
      await pool.query(
        "INSERT INTO library_organization_operations(account_id,connected_storage_id,task_id,operation_key,operation_id,file_id,original_parent_id,original_name,target_root_id,target_relative_path,target_parent_id,target_name,identity,paired_file_id,paired_video_target_path,status,error,updated_at) VALUES('acct','drive','task-new','org_newer','op_new','file-moved','src','Movie.mkv','target','OldFilm (2023) [tmdbid=321]/OldFilm (2023).mkv','dir-new','OldFilm (2023).mkv',$1::jsonb,'file-moved','OldFilm (2023) [tmdbid=321]/OldFilm (2023).mkv','verified',NULL,'2026-11-29T00:00:05.000Z')",
        [JSON.stringify(oldPlan.operations[0]!.identity)],
      );
      expect(
        await libraryStore.updateVerifiedOrganizationLocation({
          accountId: "acct",
          connectedStorageId: "drive",
          taskId: "task-new",
          operationKey: "org_newer",
          fileId: "file-moved",
          parentDirectoryId: "dir-new",
          parentOfTargetDirectoryId: "target",
          name: "OldFilm (2023).mkv",
        }),
      ).toBe(true);
      // 即便旧计划里曾存在一条 verified 记录，也不得覆盖更新后的绑定。
      await pool.query(
        "INSERT INTO library_organization_plans(account_id,connected_storage_id,task_id,operation_key,source_root_ids,target_root_ids,target_roots_by_media_type,skipped_files,status,execute_requested,created_at,updated_at) VALUES('acct','drive','task-old','org_old_verified','[\"src\",\"target\"]'::jsonb,'[\"target\"]'::jsonb,'{\"movie\":\"target\"}'::jsonb,'[]'::jsonb,'completed',false,'2026-11-27T00:00:00.000Z','2026-11-27T00:00:05.000Z')",
      );
      await pool.query(
        "INSERT INTO library_organization_operations(account_id,connected_storage_id,task_id,operation_key,operation_id,file_id,original_parent_id,original_name,target_root_id,target_relative_path,target_parent_id,target_name,identity,paired_file_id,paired_video_target_path,status,error,updated_at) VALUES('acct','drive','task-old','org_old_verified','op_old','file-moved','src','Movie.mkv','target','OldFilm (2023) [tmdbid=321]/OldFilm (2023).mkv','dir-old','OldFilm (2023).mkv',$1::jsonb,'file-moved','OldFilm (2023) [tmdbid=321]/OldFilm (2023).mkv','verified',NULL,'2026-11-27T00:00:05.000Z')",
        [JSON.stringify(oldPlan.operations[0]!.identity)],
      );

      expect(await service.store.listVerifiedLocationPlanKeys(scope, 10)).toEqual([]);
      expect(await service.store.listVerifiedLocationsToSync(scope, "task-old", "org_old_verified", 10)).toEqual([]);

      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        expect(await service.drainRequested(5)).toBe(0);
      } finally {
        warn.mockRestore();
      }
      const abandoned = await service.store.get(scope, "task-old", oldPlan.operationKey);
      expect(abandoned?.status).toBe("failed");
      expect(abandoned?.executeRequested).toBe(false);
      expect(abandoned?.operations[0]?.status).toBe("failed");
      expect(abandoned?.operations[0]?.error).toContain("F02导入绑定不一致");
      expect(await service.store.listRequested(scope, 10)).toEqual([]);
    } finally {
      await pool?.end();
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
      await adminPool.end();
    }
  }, 30_000);

  it("resets stale running operations under paused plans on stop and does not count them as running", async () => {
    const dbName = `organization_stale_running_${randomUUID().replaceAll("-", "")}`;
    const adminPool = new Pool({ connectionString: adminURL });
    adminPool.on("error", () => {});
    let pool: Pool | null = null;
    const fence = new TestFence();
    try {
      await adminPool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(adminURL!);
      url.pathname = `/${dbName}`;
      pool = new Pool({ connectionString: url.toString() });
      pool.on("error", () => {});
      const provider = getStorageBrand("quark").provider;
      const scanStore = new PostgresScanStore(pool);
      await scanStore.ensureSchema();
      await pool.query("INSERT INTO connected_storages(id,account_id,provider,provider_uid,payload,created_at) VALUES('drive','acct',$1,'uid','{}'::jsonb,'now')", [provider]);
      const scope = { accountId: "acct", connectedStorageId: "drive" };
      const configuration = {
        configId: "config",
        scope,
        sourceRoots: [{ directoryId: "src", name: "Source" }, { directoryId: "target", name: "Library" }],
        movieTargetDirectoryId: "target",
        tvTargetDirectoryId: "target",
        mediaKind: "mixed" as const,
        dailyScheduleEnabled: false,
        dailyScheduleTime: null,
        dailyScheduleTimezone: "Asia/Shanghai" as const,
        autoOrganize: false,
        autoAcquire: false as const,
        templates: DEFAULT_NAMING_TEMPLATES,
      };
      await scanStore.saveConfiguration(configuration);
      await scanStore.createTask({ taskId: "task", scope, configuration, roots: configuration.sourceRoots, now: "2026-11-28T00:00:00.000Z" });
      expect(await scanStore.claimTask(scope, "task", "lease-1", "2026-11-28T00:00:00.000Z", "2026-11-28T00:02:00.000Z")).toBe(true);
      await pool.query("INSERT INTO library_scan_files(account_id,connected_storage_id,file_id,parent_directory_id,name,is_directory,path) VALUES('acct','drive','file-z','src','Zombie.mkv',false,'Source/Zombie.mkv')");
      await pool.query("INSERT INTO library_scan_task_files(account_id,connected_storage_id,task_id,file_id,parent_directory_id,name,is_directory,path) VALUES('acct','drive','task','file-z','src','Zombie.mkv',false,'Source/Zombie.mkv')");
      expect(await scanStore.finishTask({ scope, taskId: "task", leaseId: "lease-1", status: "completed", now: "2026-11-28T00:00:01.000Z" })).toBe(true);

      const title = { id: "tmdb_movie_801", tmdbId: 801, type: "movie" as const, title: "ZombieFilm", originalTitle: "ZombieFilm", year: 2024, aliases: [] };
      const season = { id: "tmdb_movie_801_movie", mediaTitleId: title.id, seasonNumber: 1, status: "active" as const, qualityPreference: "", storageDirectoryId: "src", totalEpisodes: 1, latestAiredEpisode: 0, latestAiredSource: "unknown" as const };
      const libraryStore = new PostgresLibraryStore(pool);
      await libraryStore.importExistingMedia({
        accountId: "acct",
        connectedStorageId: "drive",
        title,
        season,
        episodes: [],
        files: [{ fileId: "file-z", parentDirectoryId: "src", episodeCode: "S01E01" }],
        directories: [{ directoryId: "src", parentDirectoryId: null }],
        now: "2026-11-28T00:00:02.000Z",
      });

      const service = new OrganizationRuntimeService(
        scope,
        { storageFactory: async () => new FakeCloud(fence) },
        pool,
        "quark:uid",
        fence,
      );
      const plan = await service.preview("task", { fileIds: ["file-z"] });
      // 模拟历史中断后清单已处于 paused/execute_requested=false，但子表操作行遗留 status='running'。
      await pool.query(
        "UPDATE library_organization_plans SET status='paused', execute_requested=false WHERE account_id='acct' AND connected_storage_id='drive' AND task_id='task' AND operation_key=$1",
        [plan.operationKey],
      );
      await pool.query(
        "UPDATE library_organization_operations SET status='running' WHERE account_id='acct' AND connected_storage_id='drive' AND task_id='task' AND operation_key=$1",
        [plan.operationKey],
      );

      const historyBeforeStop = await service.store.listOperationHistory(scope, { page: 1, pageSize: 20, status: "all" });
      expect(historyBeforeStop.counts).toMatchObject({ all: 1, running: 0, planned: 1, verified: 0, failed: 0 });
      expect(historyBeforeStop.items[0]?.status).toBe("planned");

      const stopResult = await stopLibraryOrganizationForStorage("acct", "drive", pool);
      expect(stopResult.stopped).toBe(true);

      const opAfterStop = await pool.query<{ status: string }>(
        "SELECT status FROM library_organization_operations WHERE account_id='acct' AND connected_storage_id='drive' AND task_id='task' AND operation_key=$1",
        [plan.operationKey],
      );
      expect(opAfterStop.rows[0]?.status).toBe("planned");

      const activeWork = await getStorageActiveOrganizationWork(pool, scope);
      expect(activeWork.hasActiveWork).toBe(false);
    } finally {
      await pool?.end();
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
      await adminPool.end();
    }
  }, 30_000);

  it("includes paused plans with failed operations in listFailedPlans and re-queues them on retry", async () => {
    const dbName = `organization_paused_failed_${randomUUID().replaceAll("-", "")}`;
    const adminPool = new Pool({ connectionString: adminURL });
    adminPool.on("error", () => {});
    let pool: Pool | null = null;
    const fence = new TestFence();
    try {
      await adminPool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(adminURL!);
      url.pathname = `/${dbName}`;
      pool = new Pool({ connectionString: url.toString() });
      pool.on("error", () => {});
      const provider = getStorageBrand("quark").provider;
      const scanStore = new PostgresScanStore(pool);
      await scanStore.ensureSchema();
      await pool.query("INSERT INTO connected_storages(id,account_id,provider,provider_uid,payload,created_at) VALUES('drive','acct',$1,'uid','{}'::jsonb,'now')", [provider]);
      const scope = { accountId: "acct", connectedStorageId: "drive" };
      const configuration = {
        configId: "config",
        scope,
        sourceRoots: [{ directoryId: "src", name: "Source" }, { directoryId: "target", name: "Library" }],
        movieTargetDirectoryId: "target",
        tvTargetDirectoryId: "target",
        mediaKind: "mixed" as const,
        dailyScheduleEnabled: false,
        dailyScheduleTime: null,
        dailyScheduleTimezone: "Asia/Shanghai" as const,
        autoOrganize: false,
        autoAcquire: false as const,
        templates: DEFAULT_NAMING_TEMPLATES,
      };
      await scanStore.saveConfiguration(configuration);
      await scanStore.createTask({ taskId: "task", scope, configuration, roots: configuration.sourceRoots, now: "2026-11-28T00:00:00.000Z" });
      expect(await scanStore.claimTask(scope, "task", "lease-1", "2026-11-28T00:00:00.000Z", "2026-11-28T00:02:00.000Z")).toBe(true);
      await pool.query("INSERT INTO library_scan_files(account_id,connected_storage_id,file_id,parent_directory_id,name,is_directory,path) VALUES('acct','drive','file-f','src','FailedPaused.mkv',false,'Source/FailedPaused.mkv')");
      await pool.query("INSERT INTO library_scan_task_files(account_id,connected_storage_id,task_id,file_id,parent_directory_id,name,is_directory,path) VALUES('acct','drive','task','file-f','src','FailedPaused.mkv',false,'Source/FailedPaused.mkv')");
      expect(await scanStore.finishTask({ scope, taskId: "task", leaseId: "lease-1", status: "completed", now: "2026-11-28T00:00:01.000Z" })).toBe(true);

      const title = { id: "tmdb_movie_802", tmdbId: 802, type: "movie" as const, title: "PausedFailedFilm", originalTitle: "PausedFailedFilm", year: 2024, aliases: [] };
      const season = { id: "tmdb_movie_802_movie", mediaTitleId: title.id, seasonNumber: 1, status: "active" as const, qualityPreference: "", storageDirectoryId: "src", totalEpisodes: 1, latestAiredEpisode: 0, latestAiredSource: "unknown" as const };
      const libraryStore = new PostgresLibraryStore(pool);
      await libraryStore.importExistingMedia({
        accountId: "acct",
        connectedStorageId: "drive",
        title,
        season,
        episodes: [],
        files: [{ fileId: "file-f", parentDirectoryId: "src", episodeCode: "S01E01" }],
        directories: [{ directoryId: "src", parentDirectoryId: null }],
        now: "2026-11-28T00:00:02.000Z",
      });

      const service = new OrganizationRuntimeService(
        scope,
        { storageFactory: async () => new FakeCloud(fence) },
        pool,
        "quark:uid",
        fence,
      );
      const plan = await service.preview("task", { fileIds: ["file-f"] });
      await pool.query(
        "UPDATE library_organization_plans SET status='paused', execute_requested=false WHERE account_id='acct' AND connected_storage_id='drive' AND task_id='task' AND operation_key=$1",
        [plan.operationKey],
      );
      await pool.query(
        "UPDATE library_organization_operations SET status='failed', error='timeout' WHERE account_id='acct' AND connected_storage_id='drive' AND task_id='task' AND operation_key=$1",
        [plan.operationKey],
      );

      expect(await service.store.listFailedPlans(scope, 10)).toEqual([{ taskId: "task", operationKey: plan.operationKey }]);
      expect(await service.store.requestExecution(scope, "task", plan.operationKey, "2026-11-28T00:00:05.000Z")).toBe(true);
      expect(await service.store.listRequested(scope, 10)).toEqual([{ taskId: "task", operationKey: plan.operationKey }]);
    } finally {
      await pool?.end();
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
      await adminPool.end();
    }
  }, 30_000);
});

class TestFence {
  held=false;
  failNextAssertion=false;
  async run<T>(_keys:readonly string[],fn:()=>Promise<T>):Promise<T> { this.held=true; try{return await fn();}finally{this.held=false;} }
  async assertHeld():Promise<void> { if(this.failNextAssertion){this.failNextAssertion=false;throw new Error("FENCE_LOST");} if(!this.held)throw new Error("FENCE_NOT_HELD"); }
}

class FakeCloud {
  writeCount=0;
  private nextDirectory=0;
  private readonly items=new Map<string,{fileId:string;parentId:string;name:string;isDirectory:boolean}>();
  constructor(private readonly fence:TestFence) { this.items.set("file",{fileId:"file",parentId:"src",name:"raw.mkv",isDirectory:false}); }
  async list(parentId:string) {
    return [...this.items.values()].filter((item)=>item.parentId===parentId);
  }
  async read(fileId:string,knownParentIds:readonly string[]) {
    return [...this.items.values()].find((item)=>item.fileId===fileId&&knownParentIds.includes(item.parentId)) ?? null;
  }
  async createDir(parentId:string,name:string):Promise<string> {
    await this.fence.assertHeld(); this.writeCount+=1;
    const fileId=`dir-${++this.nextDirectory}`; this.items.set(fileId,{fileId,parentId,name,isDirectory:true}); return fileId;
  }
  async rename(fileId:string,name:string):Promise<void> { await this.fence.assertHeld(); this.writeCount+=1; const current=this.items.get(fileId)!; this.items.set(fileId,{...current,name}); }
  async move(fileId:string,parentId:string):Promise<void> { await this.fence.assertHeld(); this.writeCount+=1; const current=this.items.get(fileId)!;this.items.set(fileId,{...current,parentId}); }
}


class ListedScopeFakeCloud {
  private nextDirectory = 0;
  private readonly scope: Set<string>;
  private readonly items = new Map<string, { fileId: string; parentId: string; name: string; isDirectory: boolean }>();

  constructor(private readonly fence: TestFence, roots: readonly string[]) {
    this.scope = new Set(roots);
    this.items.set("wrapper", { fileId: "wrapper", parentId: "src", name: "Wrapper", isDirectory: true });
    this.items.set("nested", { fileId: "nested", parentId: "wrapper", name: "Part1", isDirectory: true });
    this.items.set("file-nested", { fileId: "file-nested", parentId: "nested", name: "raw.mkv", isDirectory: false });
  }

  async list(parentId: string) {
    const entries = [...this.items.values()].filter((item) => item.parentId === parentId);
    if (this.scope.has(parentId)) {
      for (const entry of entries) {
        if (entry.isDirectory) this.scope.add(entry.fileId);
      }
    }
    return entries;
  }

  async read(fileId: string, knownParentIds: readonly string[]) {
    for (const parentId of knownParentIds) await this.list(parentId);
    return [...this.items.values()].find((item) => item.fileId === fileId && knownParentIds.includes(item.parentId)) ?? null;
  }

  async createDir(parentId: string, name: string): Promise<string> {
    await this.fence.assertHeld();
    if (!this.scope.has(parentId)) throw new Error(`WRITE_SCOPE_VIOLATION: refusing to createDir outside scope; fileId=${parentId}`);
    const fileId = `dir-${++this.nextDirectory}`;
    this.items.set(fileId, { fileId, parentId, name, isDirectory: true });
    this.scope.add(fileId);
    return fileId;
  }

  async rename(fileId: string, name: string): Promise<void> {
    await this.fence.assertHeld();
    const current = this.items.get(fileId)!;
    if (!this.scope.has(current.parentId)) throw new Error(`WRITE_SCOPE_VIOLATION: refusing to rename file outside configured write scope; fileId=${fileId}`);
    this.items.set(fileId, { ...current, name });
  }

  async move(fileId: string, parentId: string): Promise<void> {
    await this.fence.assertHeld();
    if (!this.scope.has(parentId)) throw new Error(`WRITE_SCOPE_VIOLATION: refusing to move outside scope; fileId=${parentId}`);
    const current = this.items.get(fileId)!;
    this.items.set(fileId, { ...current, parentId });
  }
}
