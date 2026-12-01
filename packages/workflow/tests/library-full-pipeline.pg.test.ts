import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import type { QuarkCookieClient, QuarkItem } from "../src/quark-cookie-client.js";
import { QuarkStorageExecutor } from "../src/quark-storage-executor.js";
import { getStorageBrand } from "../src/storage-brands.js";
import {
  buildOrganizationPlan,
  computeNamingTemplatesFingerprint,
  createStorageDirectoryReader,
  createStorageOrganizationStorage,
  DEFAULT_NAMING_TEMPLATES,
  IdentificationService,
  LibraryOrganizer,
  LibraryScanner,
  OrganizationAuthorizationError,
  PostgresIdentificationStore,
  PostgresLibraryStore,
  PostgresOrganizationStore,
  PostgresOrganizedIndexStore,
  PostgresScanStore,
  type IdentificationTmdbPort,
  type OrganizationStorage,
  type ScanConfiguration,
} from "../src/library/index.js";

const adminUrl = process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL;

interface FakeQuarkNode extends QuarkItem {
  fid: string;
  pdir_fid: string;
  file_name: string;
  dir: boolean;
  size: number;
}

class FakeQuarkCloud {
  readonly nodes = new Map<string, FakeQuarkNode>();
  private nextId = 1;
  readonly pageSizesSeen: number[] = [];
  injectShiftedDuplicateForDir: string | null = null;
  hideCreatedDirOnce = false;
  private hiddenCreatedDirIds = new Set<string>();

  constructor() {
    this.nodes.set("root", { fid: "root", pdir_fid: "0", file_name: "Root", dir: true, size: 0 });
    this.nodes.set("src-root", { fid: "src-root", pdir_fid: "root", file_name: "待整理", dir: true, size: 0 });
    this.nodes.set("target-root", { fid: "target-root", pdir_fid: "root", file_name: "媒体库", dir: true, size: 0 });
  }

  asClient(): QuarkCookieClient {
    const self = this;
    return {
      async listItemsPage(input: { directoryId: string; page?: number; size?: number }) {
        const requestedSize = input.size ?? 100;
        self.pageSizesSeen.push(requestedSize);
        // 模拟真实夸克服务端最多返回 100 条且不总是下发 total 的分页特征。
        const serverSize = Math.min(requestedSize, 100);
        const pageNo = Math.max(1, input.page ?? 1);
        const children = [...self.nodes.values()].filter(
          (node) => node.pdir_fid === input.directoryId && !self.hiddenCreatedDirIds.has(node.fid),
        );
        self.hiddenCreatedDirIds.clear();
        const start = (pageNo - 1) * serverSize;
        const slice = children.slice(start, start + serverSize);
        if (
          self.injectShiftedDuplicateForDir === input.directoryId &&
          pageNo === 2 &&
          start > 0 &&
          children[start - 1]
        ) {
          slice.unshift(children[start - 1]!);
        }
        return { items: slice.map((item) => ({ ...item })), total: null };
      },
      async getFileInfo(fid: string) {
        const node = self.nodes.get(fid);
        if (!node) throw new Error(`FAKE_QUARK_MISSING:${fid}`);
        return { fid: node.fid, file_name: node.file_name, pdir_fid: node.pdir_fid, dir: node.dir };
      },
      async createFolder(input: { name: string; parentId: string }) {
        const fid = `dir_q_${self.nextId++}`;
        self.nodes.set(fid, {
          fid,
          pdir_fid: input.parentId,
          file_name: input.name,
          dir: true,
          size: 0,
        });
        if (self.hideCreatedDirOnce) {
          self.hideCreatedDirOnce = false;
          self.hiddenCreatedDirIds.add(fid);
        }
        return fid;
      },
      async renameFile(input: { fid: string; name: string }) {
        const node = self.nodes.get(input.fid);
        if (!node) throw new Error(`FAKE_QUARK_MISSING:${input.fid}`);
        self.nodes.set(input.fid, { ...node, file_name: input.name });
      },
      async moveFiles(input: { fids: string[]; to: string }) {
        for (const fid of input.fids) {
          const node = self.nodes.get(fid);
          if (!node) throw new Error(`FAKE_QUARK_MISSING:${fid}`);
          self.nodes.set(fid, { ...node, pdir_fid: input.to });
        }
      },
    } as unknown as QuarkCookieClient;
  }
}

function makeStubTmdb(): IdentificationTmdbPort {
  return {
    async search(query, kind) {
      if (query.includes("深空九号") || query.includes("Deep Space Nine")) {
        return [{
          tmdbId: 580,
          mediaType: "tv",
          title: "星际迷航：深空九号",
          originalTitle: "Star Trek: Deep Space Nine",
          year: 1993,
          reason: "TMDB",
        }];
      }
      if ((query.includes("沙丘") || query.includes("Dune")) && kind !== "tv") {
        return [{
          tmdbId: 438631,
          mediaType: "movie",
          title: "沙丘",
          originalTitle: "Dune",
          year: 2021,
          reason: "TMDB",
        }];
      }
      return [];
    },
    async getTitle(tmdbId, mediaType) {
      if (tmdbId === 580 && mediaType === "tv") {
        return {
          id: 580,
          mediaType: "tv",
          title: "星际迷航：深空九号",
          originalTitle: "Star Trek: Deep Space Nine",
          year: 1993,
          overview: "Deep Space Nine",
          posterPath: null,
          backdropPath: null,
          originCountries: ["US"],
          genreIds: [10765],
          seasons: [{ seasonNumber: 3, episodeCount: 26 }],
        };
      }
      if (tmdbId === 438631 && mediaType === "movie") {
        return {
          id: 438631,
          mediaType: "movie",
          title: "沙丘",
          originalTitle: "Dune",
          year: 2021,
          overview: "Dune",
          posterPath: null,
          backdropPath: null,
          originCountries: ["US"],
          genreIds: [878],
          seasons: [],
        };
      }
      throw new Error(`NOT_FOUND:${mediaType}:${tmdbId}`);
    },
    async getSeason(tmdbId, seasonNumber) {
      if (tmdbId === 580 && seasonNumber === 3) {
        return [{ episodeNumber: 12, airDate: "1995-01-09", title: "Past Tense, Part II" }];
      }
      return [];
    },
  };
}

describe.skipIf(!adminUrl)("library full ingestion & organization pipeline (PostgreSQL)", () => {
  it("runs >100-item quark scan, .rmvb identification, import, deduped concurrent organization, index sync, and drift recovery", async () => {
    const dbName = `full_pipeline_${randomUUID().replaceAll("-", "")}`;
    const adminPool = new Pool({ connectionString: adminUrl });
    adminPool.on("error", () => {});
    let pool: Pool | null = null;
    try {
      await adminPool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(adminUrl!);
      url.pathname = `/${dbName}`;
      pool = new Pool({ connectionString: url.toString() });
      pool.on("error", () => {});

      const scanStore = new PostgresScanStore(pool);
      const idStore = new PostgresIdentificationStore(pool);
      const libraryStore = new PostgresLibraryStore(pool);
      const orgStore = new PostgresOrganizationStore(pool);
      const indexStore = new PostgresOrganizedIndexStore(pool);
      await Promise.all([
        scanStore.ensureSchema(),
        idStore.ensureSchema(),
        libraryStore.ensureSchema(),
        orgStore.ensureSchema(),
        indexStore.ensureSchema(),
      ]);

      const provider = getStorageBrand("quark").provider;
      await pool.query(
        "INSERT INTO connected_storages(id,account_id,provider,provider_uid,payload,created_at) VALUES('drive','acct',$1,'uid','{}'::jsonb,'now')",
        [provider],
      );
      const scope = { accountId: "acct", connectedStorageId: "drive" };

      const cloud = new FakeQuarkCloud();
      // 1. 超过单页 100 项的大目录（含 1 部正片 + 104 个可忽略侧车文件，并注入跨页重复漂移）。
      cloud.nodes.set("src-big", { fid: "src-big", pdir_fid: "src-root", file_name: "大目录", dir: true, size: 0 });
      for (let i = 1; i <= 104; i += 1) {
        cloud.nodes.set(`note-${i}`, {
          fid: `note-${i}`,
          pdir_fid: "src-big",
          file_name: `readme_${i}.txt`,
          dir: false,
          size: 128,
        });
      }
      cloud.nodes.set("file-dune", {
        fid: "file-dune",
        pdir_fid: "src-big",
        file_name: "沙丘 (2021) - 2160p.DV.mkv",
        dir: false,
        size: 8_000_000_000,
      });
      cloud.injectShiftedDuplicateForDir = "src-big";

      // 2. .rmvb 老剧目录与配套中文字幕。
      cloud.nodes.set("src-ds9", {
        fid: "src-ds9",
        pdir_fid: "src-root",
        file_name: "星际迷航：深空九号 (1993) {tmdb-580}",
        dir: true,
        size: 0,
      });
      cloud.nodes.set("src-ds9-s3", {
        fid: "src-ds9-s3",
        pdir_fid: "src-ds9",
        file_name: "Season 03",
        dir: true,
        size: 0,
      });
      cloud.nodes.set("file-rmvb", {
        fid: "file-rmvb",
        pdir_fid: "src-ds9-s3",
        file_name: "S03E12.rmvb",
        dir: false,
        size: 203_300_000,
      });
      cloud.nodes.set("file-rmvb-sub", {
        fid: "file-rmvb-sub",
        pdir_fid: "src-ds9-s3",
        file_name: "S03E12.zh-Hans.srt",
        dir: false,
        size: 42_000,
      });

      // 3. 缺少可靠年份/候选题的待确认文件。
      cloud.nodes.set("file-pending", {
        fid: "file-pending",
        pdir_fid: "src-root",
        file_name: "神秘电影.mkv",
        dir: false,
        size: 1_500_000_000,
      });

      const configuration: ScanConfiguration = {
        configId: "cfg-main",
        scope,
        sourceRoots: [
          { directoryId: "src-root", name: "待整理" },
          { directoryId: "target-root", name: "媒体库" },
        ],
        movieTargetDirectoryId: "target-root",
        tvTargetDirectoryId: "target-root",
        mediaKind: "mixed",
        dailyScheduleEnabled: false,
        dailyScheduleTime: null,
        dailyScheduleTimezone: "Asia/Shanghai",
        autoOrganize: false,
        organizeConcurrency: 2,
        autoAcquire: false,
        templates: DEFAULT_NAMING_TEMPLATES,
      };
      await scanStore.saveConfiguration(configuration);

      const executor = new QuarkStorageExecutor({
        client: cloud.asClient(),
        writeScopeDirectoryIds: ["root", "src-root", "target-root"],
      });
      const reader = createStorageDirectoryReader(executor);
      const scanner = new LibraryScanner({ store: scanStore, reader, pageSize: 500, concurrency: 2 });

      await scanStore.createTask({
        taskId: "scan-1",
        scope,
        configuration,
        roots: configuration.sourceRoots,
        now: "2026-12-01T00:00:00.000Z",
      });
      await scanner.resume(scope, "scan-1");
      await scanner.waitForIdle(scope, "scan-1");

      // 验证 QuarkStorageExecutor 将 500 钳制为 100，并完整扫出大目录全部 105 个文件 + .rmvb 与待确认项。
      expect(cloud.pageSizesSeen.every((size) => size <= 100)).toBe(true);
      const task1 = await scanStore.getTask(scope, "scan-1");
      expect(task1?.status).toBe("completed");
      expect(task1?.filesDiscovered).toBe(108);

      const idService = new IdentificationService({
        pool,
        scanStore,
        identificationStore: idStore,
        libraryStore,
        tmdb: makeStubTmdb(),
      });
      await idService.enqueueForScan(scope, "scan-1");
      await idService.drainPending(scope, 10);

      const allResults = await idStore.listResults(scope, "scan-1", { limit: 200 });
      const rmvbId = allResults.find((item) => item.fileId === "file-rmvb");
      expect(rmvbId?.status).toBe("confirmed");
      expect(rmvbId?.importStatus).toBe("imported");
      expect(rmvbId?.tmdbId).toBe(580);
      expect(rmvbId?.episodeCodes).toEqual(["S03E12"]);

      const duneId = allResults.find((item) => item.fileId === "file-dune");
      expect(duneId?.status).toBe("confirmed");
      expect(duneId?.importStatus).toBe("imported");
      expect(duneId?.tmdbId).toBe(438631);

      const pendingId = allResults.find((item) => item.fileId === "file-pending");
      expect(pendingId?.status).toBe("pending");
      expect(pendingId?.importStatus).toBe("not_applicable");

      // 并发执行整理，同时模拟一次写前跨目录瞬态重复读与一次创建目录后延迟回读收敛。
      const baseStorage = createStorageOrganizationStorage(executor);
      let initialDupCount = 1;
      cloud.hideCreatedDirOnce = true;
      const flakyStorage: OrganizationStorage = {
        list: (parentId) => baseStorage.list(parentId),
        async read(fileId, knownParentIds) {
          if (fileId === "file-rmvb" && initialDupCount > 0) {
            initialDupCount -= 1;
            throw new Error("按已知父目录回读到重复provider ID，无法确定文件位置");
          }
          return baseStorage.read(fileId, knownParentIds);
        },
        createDir: (parentId, name) => baseStorage.createDir(parentId, name),
        rename: (fileId, name) => baseStorage.rename(fileId, name),
        move: (fileId, parentId) => baseStorage.move(fileId, parentId),
      };

      const planInput = await orgStore.derivePlanInput(scope, "scan-1", {
        fileIds: ["file-rmvb", "file-dune"],
        limit: 10,
        operationKey: "org-full-1",
      });
      const organizer = new LibraryOrganizer({
        store: orgStore,
        storage: flakyStorage,
        readbackRetryDelaysMs: [1, 1],
        sleep: async () => {},
      });
      const planned = await organizer.plan(planInput);
      expect(planned.operations.map((op) => op.targetRelativePath).sort()).toEqual([
        "星际迷航：深空九号 (1993) [tmdbid=580]/Season 03/星际迷航：深空九号 - S03E12.rmvb",
        "星际迷航：深空九号 (1993) [tmdbid=580]/Season 03/星际迷航：深空九号 - S03E12.zh-Hans.srt",
        "沙丘 (2021) [tmdbid=438631]/沙丘 (2021) - 2160p.DV.mkv",
      ]);

      const execution = await organizer.execute(scope, "scan-1", "org-full-1", { concurrency: 2 });
      expect(execution.plan.status).toBe("completed");
      expect(execution.plan.operations.every((op) => op.status === "verified")).toBe(true);

      const fingerprint = computeNamingTemplatesFingerprint(DEFAULT_NAMING_TEMPLATES);
      const pendingSync = await orgStore.listVerifiedLocationsToSync(scope, "scan-1", "org-full-1", 50);
      for (const item of pendingSync) {
        const parentOfTargetDirectoryId = cloud.nodes.get(item.parentId)?.pdir_fid ?? null;
        expect(
          await libraryStore.updateVerifiedOrganizationLocation({
            accountId: scope.accountId,
            connectedStorageId: scope.connectedStorageId,
            taskId: "scan-1",
            operationKey: "org-full-1",
            fileId: item.fileId,
            parentDirectoryId: item.parentId,
            ...(parentOfTargetDirectoryId !== null ? { parentOfTargetDirectoryId } : {}),
            name: item.name,
          }),
        ).toBe(true);
      }
      for (const op of execution.plan.operations) {
        if (op.fileId !== op.pairedFileId || !op.targetParentId) continue;
        await indexStore.upsertOrganized({
          scope,
          fileId: op.fileId,
          parentDirectoryId: op.targetParentId,
          targetRootId: op.targetRootId,
          organizedName: op.targetName,
          organizedRelativePath: op.targetRelativePath,
          templateFingerprint: fingerprint,
          source: "organization",
          identity: op.identity,
          now: "2026-12-01T00:05:00.000Z",
        });
      }

      expect(cloud.nodes.get("file-rmvb")?.file_name).toBe("星际迷航：深空九号 - S03E12.rmvb");
      expect(cloud.nodes.get("file-rmvb-sub")?.file_name).toBe("星际迷航：深空九号 - S03E12.zh-Hans.srt");
      expect(cloud.nodes.get("file-dune")?.file_name).toBe("沙丘 (2021) - 2160p.DV.mkv");

      // 篡改沙丘文件名 -> 二次扫库检出漂移 -> 忽略后三次扫库不再重复提示 -> 再改名打破忽略 -> 重新整理无损恢复。
      const duneNode = cloud.nodes.get("file-dune")!;
      cloud.nodes.set("file-dune", { ...duneNode, file_name: "沙丘_手动篡改.mkv" });
      cloud.injectShiftedDuplicateForDir = null;

      await scanStore.createTask({
        taskId: "scan-drift-1",
        scope,
        configuration,
        roots: configuration.sourceRoots,
        now: "2026-12-01T01:00:00.000Z",
      });
      await scanner.resume(scope, "scan-drift-1");
      await scanner.waitForIdle(scope, "scan-drift-1");
      const rec1 = await indexStore.reconcileScanTask({
        scope,
        taskId: "scan-drift-1",
        now: "2026-12-01T01:00:05.000Z",
      });
      expect(rec1.cleanSkipped).toBe(1);
      expect(rec1.drifted).toBe(1);

      expect(await indexStore.ignoreDrifts(scope, ["file-dune"], "2026-12-01T01:01:00.000Z")).toBe(1);
      await scanStore.createTask({
        taskId: "scan-drift-2",
        scope,
        configuration,
        roots: configuration.sourceRoots,
        now: "2026-12-01T01:02:00.000Z",
      });
      await scanner.resume(scope, "scan-drift-2");
      await scanner.waitForIdle(scope, "scan-drift-2");
      const rec2 = await indexStore.reconcileScanTask({
        scope,
        taskId: "scan-drift-2",
        now: "2026-12-01T01:02:05.000Z",
      });
      expect(rec2.ignored).toBe(1);
      expect(rec2.drifted).toBe(0);

      cloud.nodes.set("file-dune", { ...cloud.nodes.get("file-dune")!, file_name: "沙丘_再次篡改.mkv" });
      await scanStore.createTask({
        taskId: "scan-drift-3",
        scope,
        configuration,
        roots: configuration.sourceRoots,
        now: "2026-12-01T01:03:00.000Z",
      });
      await scanner.resume(scope, "scan-drift-3");
      await scanner.waitForIdle(scope, "scan-drift-3");
      const rec3 = await indexStore.reconcileScanTask({
        scope,
        taskId: "scan-drift-3",
        now: "2026-12-01T01:03:05.000Z",
      });
      expect(rec3.drifted).toBe(1);

      const reorgInput = await orgStore.derivePlanInput(scope, "scan-drift-3", {
        fileIds: ["file-dune"],
        limit: 5,
        operationKey: "org-reorg-dune",
      });
      const reorgResult = await organizer.plan(reorgInput);
      expect(reorgResult.operations[0]?.targetName).toBe("沙丘 (2021) - 2160p.DV.mkv");
      const reorgExec = await organizer.execute(scope, "scan-drift-3", "org-reorg-dune", { concurrency: 1 });
      expect(reorgExec.plan.status).toBe("completed");
      expect(cloud.nodes.get("file-dune")?.file_name).toBe("沙丘 (2021) - 2160p.DV.mkv");
    } finally {
      await pool?.end();
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
      await adminPool.end();
    }
  }, 30_000);

  it("rejects stale plans with OrganizationAuthorizationError, abandons them cleanly, and ignores superseded verified rows", async () => {
    const dbName = `stale_lifecycle_${randomUUID().replaceAll("-", "")}`;
    const adminPool = new Pool({ connectionString: adminUrl });
    adminPool.on("error", () => {});
    let pool: Pool | null = null;
    try {
      await adminPool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(adminUrl!);
      url.pathname = `/${dbName}`;
      pool = new Pool({ connectionString: url.toString() });
      pool.on("error", () => {});

      const scanStore = new PostgresScanStore(pool);
      const libraryStore = new PostgresLibraryStore(pool);
      const orgStore = new PostgresOrganizationStore(pool);
      await Promise.all([
        scanStore.ensureSchema(),
        libraryStore.ensureSchema(),
        orgStore.ensureSchema(),
      ]);

      const provider = getStorageBrand("quark").provider;
      await pool.query(
        "INSERT INTO connected_storages(id,account_id,provider,provider_uid,payload,created_at) VALUES('drive','acct',$1,'uid','{}'::jsonb,'now')",
        [provider],
      );
      const scope = { accountId: "acct", connectedStorageId: "drive" };
      const configuration: ScanConfiguration = {
        configId: "cfg-main",
        scope,
        sourceRoots: [
          { directoryId: "src", name: "Source" },
          { directoryId: "target", name: "Library" },
        ],
        movieTargetDirectoryId: "target",
        tvTargetDirectoryId: "target",
        mediaKind: "mixed",
        dailyScheduleEnabled: false,
        dailyScheduleTime: null,
        dailyScheduleTimezone: "Asia/Shanghai",
        autoOrganize: false,
        autoAcquire: false,
        templates: DEFAULT_NAMING_TEMPLATES,
      };
      await scanStore.saveConfiguration(configuration);
      await scanStore.createTask({
        taskId: "task-old",
        scope,
        configuration,
        roots: configuration.sourceRoots,
        now: "2026-11-28T00:00:00.000Z",
      });
      expect(
        await scanStore.claimTask(scope, "task-old", "scan-lease", "2026-11-28T00:00:00.000Z", "2026-11-28T00:02:00.000Z"),
      ).toBe(true);
      await pool.query(
        "INSERT INTO library_scan_files(account_id,connected_storage_id,file_id,parent_directory_id,name,is_directory,path) VALUES('acct','drive','f-rmvb','src','S03E12.rmvb',false,'Source/S03E12.rmvb')",
      );
      await pool.query(
        "INSERT INTO library_scan_task_files(account_id,connected_storage_id,task_id,file_id,parent_directory_id,name,is_directory,path) VALUES('acct','drive','task-old','f-rmvb','src','S03E12.rmvb',false,'Source/S03E12.rmvb')",
      );
      expect(
        await scanStore.finishTask({
          scope,
          taskId: "task-old",
          leaseId: "scan-lease",
          status: "completed",
          now: "2026-11-28T00:00:01.000Z",
        }),
      ).toBe(true);

      await libraryStore.importExistingMedia({
        accountId: "acct",
        connectedStorageId: "drive",
        title: {
          id: "tmdb_tv_580",
          tmdbId: 580,
          type: "tv",
          title: "星际迷航：深空九号",
          originalTitle: "Star Trek: Deep Space Nine",
          year: 1993,
          aliases: [],
        },
        season: {
          id: "tmdb_tv_580_s3",
          mediaTitleId: "tmdb_tv_580",
          seasonNumber: 3,
          status: "active",
          qualityPreference: "",
          storageDirectoryId: "src",
          totalEpisodes: 26,
          latestAiredEpisode: 26,
          latestAiredSource: "metadata",
        },
        episodes: [],
        files: [{ fileId: "f-rmvb", parentDirectoryId: "src", episodeCode: "S03E12" }],
        directories: [{ directoryId: "src", parentDirectoryId: null }],
        now: "2026-11-28T00:00:02.000Z",
      });

      const oldPlanInput = await orgStore.derivePlanInput(scope, "task-old", {
        fileIds: ["f-rmvb"],
        limit: 5,
        operationKey: "org-old",
      });
      const built = buildOrganizationPlan(oldPlanInput);
      const oldPlan = await orgStore.createOrGet({ plan: built, operationKey: "org-old" });
      await orgStore.requestExecution(scope, "task-old", "org-old", "2026-11-28T00:00:03.000Z");

      // 插入较新的已验证计划与更新后的物理目录绑定，使 oldPlan 成为过时计划。
      await scanStore.createTask({
        taskId: "task-new",
        scope,
        configuration,
        roots: configuration.sourceRoots,
        now: "2026-11-29T00:00:00.000Z",
      });
      await pool.query(
        "INSERT INTO library_organization_plans(account_id,connected_storage_id,task_id,operation_key,source_root_ids,target_root_ids,target_roots_by_media_type,skipped_files,status,execute_requested,created_at,updated_at) VALUES('acct','drive','task-new','org-new','[\"src\",\"target\"]'::jsonb,'[\"target\"]'::jsonb,'{\"tv\":\"target\"}'::jsonb,'[]'::jsonb,'completed',false,'2026-11-29T00:00:00.000Z','2026-11-29T00:00:10.000Z')",
      );
      await pool.query(
        "INSERT INTO library_organization_operations(account_id,connected_storage_id,task_id,operation_key,operation_id,file_id,original_parent_id,original_name,target_root_id,target_relative_path,target_parent_id,target_name,identity,paired_file_id,paired_video_target_path,status,error,updated_at) VALUES('acct','drive','task-new','org-new','op_new','f-rmvb','src','S03E12.rmvb','target','星际迷航：深空九号 (1993) [tmdbid=580]/Season 03/星际迷航：深空九号 - S03E12.rmvb','dir-new','星际迷航：深空九号 - S03E12.rmvb',$1::jsonb,'f-rmvb','星际迷航：深空九号 (1993) [tmdbid=580]/Season 03/星际迷航：深空九号 - S03E12.rmvb','verified',NULL,'2026-11-29T00:00:10.000Z')",
        [JSON.stringify(oldPlan.operations[0]!.identity)],
      );
      await pool.query(
        "INSERT INTO library_organization_plans(account_id,connected_storage_id,task_id,operation_key,source_root_ids,target_root_ids,target_roots_by_media_type,skipped_files,status,execute_requested,created_at,updated_at) VALUES('acct','drive','task-old','org-superseded','[\"src\",\"target\"]'::jsonb,'[\"target\"]'::jsonb,'{\"tv\":\"target\"}'::jsonb,'[]'::jsonb,'completed',false,'2026-11-27T00:00:00.000Z','2026-11-27T00:00:10.000Z')",
      );
      await pool.query(
        "INSERT INTO library_organization_operations(account_id,connected_storage_id,task_id,operation_key,operation_id,file_id,original_parent_id,original_name,target_root_id,target_relative_path,target_parent_id,target_name,identity,paired_file_id,paired_video_target_path,status,error,updated_at) VALUES('acct','drive','task-old','org-superseded','op_sup','f-rmvb','src','S03E12.rmvb','target','星际迷航：深空九号 (1993) [tmdbid=580]/Season 03/星际迷航：深空九号 - S03E12.rmvb','dir-superseded','星际迷航：深空九号 - S03E12.rmvb',$1::jsonb,'f-rmvb','星际迷航：深空九号 (1993) [tmdbid=580]/Season 03/星际迷航：深空九号 - S03E12.rmvb','verified',NULL,'2026-11-27T00:00:10.000Z')",
        [JSON.stringify(oldPlan.operations[0]!.identity)],
      );
      expect(
        await libraryStore.updateVerifiedOrganizationLocation({
          accountId: "acct",
          connectedStorageId: "drive",
          taskId: "task-new",
          operationKey: "org-new",
          fileId: "f-rmvb",
          parentDirectoryId: "dir-new",
          parentOfTargetDirectoryId: "target",
          name: "星际迷航：深空九号 - S03E12.rmvb",
        }),
      ).toBe(true);

      // 历史旧 verified 不再被同步也不再触发恢复。
      expect(await orgStore.listVerifiedLocationPlanKeys(scope, 10)).toEqual([]);
      expect(await orgStore.listVerifiedLocationsToSync(scope, "task-old", "org-superseded", 10)).toEqual([]);

      let caught: unknown = null;
      try {
        await orgStore.authorizeExecution(oldPlan);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OrganizationAuthorizationError);
      expect((caught as Error).message).toContain("F02导入绑定不一致");

      expect(
        await orgStore.abandonStalePlan(scope, "task-old", "org-old", (caught as Error).message, "2026-12-01T00:10:00.000Z"),
      ).toBe(true);
      const after = await orgStore.get(scope, "task-old", "org-old");
      expect(after?.status).toBe("failed");
      expect(after?.executeRequested).toBe(false);
      expect(after?.operations[0]?.status).toBe("failed");
      expect(after?.operations[0]?.error).toContain("F02导入绑定不一致");
      expect(await orgStore.listRequested(scope, 10)).toEqual([]);
      expect(await orgStore.listActivePlans(scope, 10)).toEqual([]);
    } finally {
      await pool?.end();
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
      await adminPool.end();
    }
  }, 30_000);
});
