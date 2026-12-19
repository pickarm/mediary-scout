import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { getStorageBrand, type StorageExecutor } from "@media-track/workflow";
import {
  DEFAULT_NAMING_TEMPLATES,
  PostgresLibraryStore,
  PostgresScanStore,
} from "@media-track/workflow/library";
import {
  deleteQualityDuplicatesForStorage,
  listQualityDuplicatesForStorage,
} from "./library-quality-duplicates-runtime";

const adminURL = process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL;

describe.skipIf(!adminURL)("library quality duplicates detection and safe deletion (PostgreSQL)", () => {
  it("detects lower-resolution copies, marks PT/ASS protection, refuses deleting best file, and cleans DB rows on confirmed delete", async () => {
    const dbName = `quality_dups_${randomUUID().replaceAll("-", "")}`;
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
      const libraryStore = new PostgresLibraryStore(pool);
      await Promise.all([scanStore.ensureSchema(), libraryStore.ensureSchema()]);

      const provider = getStorageBrand("quark").provider;
      await pool.query(
        "INSERT INTO connected_storages(id,account_id,provider,provider_uid,payload,created_at) VALUES('drive','acct',$1,'uid','{}'::jsonb,'now')",
        [provider],
      );
      const scope = { accountId: "acct", connectedStorageId: "drive" };
      await scanStore.saveConfiguration({
        configId: "cfg",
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

      const title = { id: "tmdb_movie_901", tmdbId: 901, type: "movie" as const, title: "沙丘测试", originalTitle: "Dune Test", year: 2024, aliases: [] };
      const season = { id: "tmdb_movie_901_movie", mediaTitleId: title.id, seasonNumber: 1, status: "active" as const, qualityPreference: "", storageDirectoryId: "dir-m", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "unknown" as const };
      await libraryStore.importExistingMedia({
        accountId: "acct",
        connectedStorageId: "drive",
        title,
        season,
        episodes: [],
        files: [
          { fileId: "f-4k", parentDirectoryId: "dir-m", episodeCode: "S01E01", sizeBytes: 10_000_000_000, quality: "2160p" },
          { fileId: "f-1080-plain", parentDirectoryId: "dir-m", episodeCode: "S01E01", sizeBytes: 3_000_000_000, quality: "1080p" },
          { fileId: "f-720-pt", parentDirectoryId: "dir-m", episodeCode: "S01E01", sizeBytes: 1_500_000_000, quality: "720p" },
        ],
        directories: [{ directoryId: "dir-m", parentDirectoryId: "root" }],
        now: "2026-12-19T00:00:00.000Z",
      });

      await pool.query(
        `INSERT INTO library_scan_files(account_id,connected_storage_id,file_id,parent_directory_id,name,is_directory,size_bytes,path)
         VALUES
           ('acct','drive','f-4k','dir-m','沙丘测试 (2024) - 2160p.WEB-DL.mkv',false,10000000000,'Library/沙丘测试 (2024) - 2160p.WEB-DL.mkv'),
           ('acct','drive','f-1080-plain','dir-m','沙丘测试 (2024) - 1080p.WEB-DL.mkv',false,3000000000,'Library/沙丘测试 (2024) - 1080p.WEB-DL.mkv'),
           ('acct','drive','s-1080-srt','dir-m','沙丘测试 (2024) - 1080p.WEB-DL.zh.srt',false,50000,'Library/沙丘测试 (2024) - 1080p.WEB-DL.zh.srt'),
           ('acct','drive','f-720-pt','dir-m','沙丘测试 (2024) - 720p.BluRay-CHD.mkv',false,1500000000,'Library/沙丘测试 (2024) - 720p.BluRay-CHD.mkv')`,
      );

      const report = await listQualityDuplicatesForStorage(scope, pool);
      expect(report.groups).toHaveLength(1);
      expect(report.groups[0]?.bestResolution).toBe("2160p");
      expect(report.summary.redundantFileCount).toBe(2);
      expect(report.summary.protectedFileCount).toBe(1);

      const ptItem = report.groups[0]?.redundantFiles.find((f) => f.fileId === "f-720-pt");
      expect(ptItem?.protected).toBe(true);
      expect(ptItem?.isPt).toBe(true);

      const deletedCalls: string[][] = [];
      const fakeExecutor = {
        async deleteFiles({ fileIds }: { directoryId: string; fileIds: string[] }) {
          deletedCalls.push(fileIds);
          return { deleted: fileIds };
        },
      } as unknown as StorageExecutor;

      const deleteResult = await deleteQualityDuplicatesForStorage(
        scope,
        { fileIds: ["f-4k", "f-1080-plain", "unknown-id"], includeCompanionSubtitles: true },
        { poolOverride: pool, executorFactory: async () => fakeExecutor },
      );

      expect(deleteResult.deletedFileIds).toEqual(["f-1080-plain"]);
      expect(deleteResult.deletedSubtitleIds).toEqual(["s-1080-srt"]);
      expect(deleteResult.failed.map((f) => f.fileId).sort()).toEqual(["f-4k", "unknown-id"]);
      expect(deletedCalls.flat().sort()).toEqual(["f-1080-plain", "s-1080-srt"]);

      const remaining = await pool.query<{ file_id: string }>(
        "SELECT file_id FROM library_file_bindings WHERE account_id='acct' AND connected_storage_id='drive' ORDER BY file_id",
      );
      expect(remaining.rows.map((r) => r.file_id)).toEqual(["f-4k", "f-720-pt"]);
    } finally {
      await pool?.end();
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
      await adminPool.end();
    }
  }, 30_000);
});
