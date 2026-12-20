import { describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import Database from "better-sqlite3";
import {
  autoDeleteReplacedOldFiles,
  createEpisodeStates,
  FakeStorageExecutor,
  InMemoryWorkflowRepository,
  MAX_AUTO_DELETE_OLD_FILES,
  movieAnchorSeason,
  queueReplaceRequest,
  runQueuedReplaceRequest,
  userMessageFromRow,
  type MediaTitle,
  type ResourceCandidate,
  type ResourceProvider,
  type StorageExecutor,
  type TrackedSeason,
  type UserMessageRow,
  type VerifiedFile,
} from "../src/index.js";
import { createSqliteWorkflowRepository, SqliteWorkflowRepository } from "../src/sqlite.js";

const NOW = "2026-12-20T08:00:00.000Z";
const fixedNow = () => NOW;
const DRIVE = "cs_drive_1";
const WORK = { accountId: "acct_1", drive: DRIVE, titleKey: "tmdb_tv_42" };
const NEW_TITLE = "[NewGroup] Show 01 [1.9G]";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

const tool = (name: string, input: unknown, i: number) => ({
  content: [{ type: "tool-call" as const, toolCallId: `c${i}`, toolName: name, input: JSON.stringify(input) }],
  finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
  usage: USAGE,
  warnings: [],
});

const text = (t: string) => ({
  content: [{ type: "text" as const, text: t }],
  finishReason: { unified: "stop" as const, raw: "stop" as const },
  usage: USAGE,
  warnings: [],
});

function lastToolOutput(prompt: unknown, toolName: string): any {
  const messages = prompt as Array<{ role: string; content: unknown }>;
  for (let m = messages.length - 1; m >= 0; m--) {
    const message = messages[m]!;
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    for (const part of message.content as Array<{ type: string; toolName?: string; output?: { value?: unknown } }>) {
      if (part.type === "tool-result" && part.toolName === toolName) return part.output?.value;
    }
  }
  return undefined;
}

function showProvider(): ResourceProvider {
  return {
    search: async ({ keyword }) => {
      const snapshotId = `snap_${keyword}`;
      const candidates: ResourceCandidate[] = keyword.startsWith("Show")
        ? [
            {
              id: "cand_new",
              snapshotId,
              index: 0,
              title: NEW_TITLE,
              type: "magnet",
              source: "pansou",
              providerPayload: { url: `magnet:?xt=urn:btih:${"b".repeat(40)}` },
            },
          ]
        : [];
      return { id: snapshotId, provider: "pansou", keyword, candidates, createdAt: NOW };
    },
  };
}

function tvFixture() {
  const title: MediaTitle = {
    id: "tmdb_tv_42",
    tmdbId: 42,
    type: "tv",
    title: "Show",
    originalTitle: "Show",
    year: 2026,
    aliases: [],
  };
  const season: TrackedSeason = {
    id: "tmdb_tv_42_s1",
    mediaTitleId: title.id,
    seasonNumber: 1,
    status: "completed",
    qualityPreference: "4K",
    storageDirectoryId: "dir_s1",
    totalEpisodes: 2,
    latestAiredEpisode: 2,
    latestAiredSource: "metadata",
  };
  return { title, season };
}

function verifiedFile(directoryId: string, id: string, code: string, name = `Show.${code}.mkv`): VerifiedFile {
  return {
    id,
    storageDirectoryId: directoryId,
    name,
    sizeBytes: 1_000_000_000,
    episodeCode: code,
    providerFileId: id,
  };
}

async function seedTrackedShow() {
  const repository = new InMemoryWorkflowRepository();
  const { title, season } = tvFixture();
  const episodes = createEpisodeStates({
    trackedSeasonId: season.id,
    seasonNumber: season.seasonNumber,
    totalEpisodes: season.totalEpisodes,
    latestAiredEpisode: season.latestAiredEpisode,
  }).map((ep) => ({ ...ep, obtained: true }));
  await repository.saveWorkflowRunSnapshot({
    accountId: "acct_1",
    connectedStorageId: DRIVE,
    title,
    season,
    workflowRun: {
      id: "seed_s1",
      kind: "type2_init",
      status: "succeeded",
      trackedSeasonId: season.id,
      startedAt: "2026-09-01T00:00:00.000Z",
      finishedAt: "2026-09-01T00:00:00.000Z",
      auditEvents: [],
    },
    episodes,
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
  return { repository, title, season };
}

async function seedSeasonDir(
  storage: FakeStorageExecutor,
  title: MediaTitle,
  season: TrackedSeason,
  files: Array<{ id: string; code: string; name?: string }>,
) {
  const showDir = await storage.createDirectory({ name: `${title.title} (${title.year})`, parentId: "library_root" });
  const seasonDir = await storage.createDirectory({
    name: `Season ${String(season.seasonNumber).padStart(2, "0")}`,
    parentId: showDir,
  });
  storage.seedDirectoryFiles(
    seasonDir,
    files.map((f) => verifiedFile(seasonDir, f.id, f.code, f.name)),
  );
  return seasonDir;
}

function storageWithNewEpisode01(): FakeStorageExecutor {
  return new FakeStorageExecutor({
    transferOutcomes: {
      cand_new: {
        status: "succeeded",
        providerMessage: "ok",
        files: [
          {
            id: "new01",
            storageDirectoryId: "staging",
            name: "[NewGroup] Show 01.mkv",
            sizeBytes: 2_000_000_000,
            episodeCode: "S01E01",
            providerFileId: "new01",
          },
        ],
      },
    },
  });
}

function replaceE01KeepE02Model(opts?: { rejectExtraE01Ids?: string[]; tryAgentDeleteOldId?: string }) {
  let i = 0;
  let agentDeleteOutput: unknown;
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      i += 1;
      if (i === 1) return tool("inspectTargetDir", { season: 1 }, i);
      if (i === 2) {
        return tool(
          "rejectCurrentSource",
          { rejections: [{ episode: "S01E01", fileIds: ["present_S01E01", ...(opts?.rejectExtraE01Ids ?? [])] }], reason: "发蓝" },
          i,
        );
      }
      if (i === 3) {
        return tool("rejectCurrentSource", { rejections: [{ episode: "S01E02", fileIds: ["present_S01E02"] }], reason: "发蓝" }, i);
      }
      if (i === 4 && opts?.tryAgentDeleteOldId) {
        return tool("deleteFiles", { directory: "season", season: 1, fileIds: [opts.tryAgentDeleteOldId] }, i);
      }
      const offset = opts?.tryAgentDeleteOldId ? 1 : 0;
      if (i === 4 + offset) {
        if (opts?.tryAgentDeleteOldId) {
          agentDeleteOutput = lastToolOutput(options.prompt, "deleteFiles");
        }
        return tool("searchResources", { keyword: "Show 01" }, i);
      }
      if (i === 5 + offset) {
        const search = lastToolOutput(options.prompt, "searchResources");
        const alias = (search.snapshot.candidates as Array<{ id: string; title: string }>).find((c) => c.title === NEW_TITLE)!.id;
        return tool("transferCandidate", { snapshotId: search.snapshot.id, candidateId: alias }, i);
      }
      if (i === 6 + offset) return tool("moveToSeason", { moves: [{ season: 1, fileIds: ["new01"] }] }, i);
      if (i === 7 + offset) return tool("markObtained", { codes: ["S01E01"] }, i);
      if (i === 8 + offset) {
        const search = lastToolOutput(options.prompt, "searchResources");
        const alias = (search.snapshot.candidates as Array<{ id: string; title: string }>)[0]!.id;
        return tool(
          "reportReplacement",
          {
            results: [
              { episode: "S01E01", outcome: "replaced", candidateId: alias, fileIds: ["new01"], note: "新版" },
              { episode: "S01E02", outcome: "not_found", note: "没找到别的版本" },
            ],
          },
          i,
        );
      }
      if (i === 9 + offset) return tool("finish", {}, i);
      return text("done");
    },
  });
  return { model, getAgentDeleteOutput: () => agentDeleteOutput };
}

describe("UserMessage deleteOldOnSuccess persistence", () => {
  it("defaults deleteOldOnSuccess to false and preserves true across InMemory lifecycle", async () => {
    const repo = new InMemoryWorkflowRepository();
    const defaultMsg = await repo.createUserMessage({ ...WORK, body: "默认不删旧", episodeTags: ["S01E01"], now: NOW });
    expect(defaultMsg.deleteOldOnSuccess).toBe(false);

    const autoMsg = await repo.createUserMessage({
      ...WORK,
      body: "洗版后自动删旧",
      episodeTags: ["S01E02"],
      now: "2026-12-20T08:01:00.000Z",
      deleteOldOnSuccess: true,
    });
    expect(autoMsg.deleteOldOnSuccess).toBe(true);

    const edited = await repo.editUserMessage({
      accountId: WORK.accountId,
      id: autoMsg.id,
      body: "洗版后自动删旧（修改）",
      episodeTags: ["S01E02"],
      now: "2026-12-20T08:02:00.000Z",
    });
    expect(edited?.deleteOldOnSuccess).toBe(true);

    const claimed = await repo.claimUserMessages({ ...WORK, runId: "run_1", now: "2026-12-20T08:03:00.000Z" });
    expect(claimed.map((m) => [m.id, m.deleteOldOnSuccess])).toEqual([
      [defaultMsg.id, false],
      [autoMsg.id, true],
    ]);
  });

  it("userMessageFromRow handles missing, boolean and integer delete_old_on_success values", () => {
    const legacyRow: UserMessageRow = {
      id: "msg_legacy",
      account_id: "acct_1",
      drive: DRIVE,
      title_key: "tmdb_tv_42",
      body: "old",
      episode_tags: "[]",
      status: "pending",
      urgent: 0,
      run_id: null,
      reply: null,
      created_at: NOW,
      updated_at: NOW,
      processed_at: null,
    };
    expect(userMessageFromRow(legacyRow).deleteOldOnSuccess).toBe(false);
    expect(userMessageFromRow({ ...legacyRow, delete_old_on_success: null }).deleteOldOnSuccess).toBe(false);
    expect(userMessageFromRow({ ...legacyRow, delete_old_on_success: 0 }).deleteOldOnSuccess).toBe(false);
    expect(userMessageFromRow({ ...legacyRow, delete_old_on_success: false }).deleteOldOnSuccess).toBe(false);
    expect(userMessageFromRow({ ...legacyRow, delete_old_on_success: 1 }).deleteOldOnSuccess).toBe(true);
    expect(userMessageFromRow({ ...legacyRow, delete_old_on_success: true }).deleteOldOnSuccess).toBe(true);
  });

  it("persists deleteOldOnSuccess in SQLite and upgrades legacy user_messages table without the column", async () => {
    const repo = createSqliteWorkflowRepository({ path: ":memory:" });
    try {
      const m1 = await repo.createUserMessage({ ...WORK, body: "默认", episodeTags: [], now: NOW });
      const m2 = await repo.createUserMessage({
        ...WORK,
        body: "删旧",
        episodeTags: ["S01E01"],
        now: "2026-12-20T08:01:00.000Z",
        deleteOldOnSuccess: true,
      });
      expect(m1.deleteOldOnSuccess).toBe(false);
      expect(m2.deleteOldOnSuccess).toBe(true);
      const listed = await repo.listUserMessages(WORK);
      expect(listed.map((m) => [m.id, m.deleteOldOnSuccess])).toEqual([
        [m2.id, true],
        [m1.id, false],
      ]);
    } finally {
      repo.close();
    }

    // Simulate a legacy SQLite DB created before delete_old_on_success existed.
    const rawDb = new Database(":memory:");
    rawDb.exec(`
      CREATE TABLE user_messages (
        id text PRIMARY KEY,
        account_id text NOT NULL,
        drive text NOT NULL DEFAULT '',
        title_key text NOT NULL,
        body text NOT NULL,
        episode_tags text NOT NULL DEFAULT '[]',
        status text NOT NULL,
        urgent integer NOT NULL DEFAULT 0,
        run_id text,
        reply text,
        created_at text NOT NULL,
        updated_at text NOT NULL,
        processed_at text
      );
      INSERT INTO user_messages (id, account_id, drive, title_key, body, episode_tags, status, urgent, run_id, reply, created_at, updated_at, processed_at)
      VALUES ('msg_old', 'acct_1', 'cs_drive_1', 'tmdb_tv_42', '旧留言', '[]', 'pending', 0, NULL, NULL, '${NOW}', '${NOW}', NULL);
    `);
    const upgraded = new SqliteWorkflowRepository(rawDb);
    try {
      const created = await upgraded.createUserMessage({
        ...WORK,
        body: "新留言自动删旧",
        episodeTags: ["S01E01"],
        now: "2026-12-20T09:00:00.000Z",
        deleteOldOnSuccess: true,
      });
      expect(created.deleteOldOnSuccess).toBe(true);
      const all = await upgraded.listUserMessages(WORK);
      expect(all.find((m) => m.id === "msg_old")?.deleteOldOnSuccess).toBe(false);
      expect(all.find((m) => m.id === created.id)?.deleteOldOnSuccess).toBe(true);
    } finally {
      upgraded.close();
    }
  });
});

describe("runQueuedReplaceRequest — automatic old-file deletion on replacement success", () => {
  it("deletes ONLY the replaced episode's rejected old file(s), preserves not_found episode's old file and new file, and keeps sandbox protection intact", async () => {
    const { repository, title, season } = await seedTrackedShow();
    const storage = storageWithNewEpisode01();
    const seasonDir = await seedSeasonDir(storage, title, season, [
      { id: "present_S01E01", code: "S01E01" },
      { id: "present_S01E01_srt", code: "S01E01", name: "Show.S01E01.chs.srt" },
      { id: "present_S01E02", code: "S01E02" },
    ]);
    await repository.createUserMessage({
      ...WORK,
      body: "1、2 集发蓝，换好后自动删旧",
      episodeTags: ["S01E01", "S01E02"],
      now: NOW,
      deleteOldOnSuccess: true,
    });
    await queueReplaceRequest({ repository, work: WORK, now: fixedNow, createWorkflowRunId: () => "run_autodel_tv" });

    // Agent also tries to delete the old file directly mid-run -> sandbox MUST still refuse!
    const { model, getAgentDeleteOutput } = replaceE01KeepE02Model({
      rejectExtraE01Ids: ["present_S01E01_srt"],
      tryAgentDeleteOldId: "present_S01E01",
    });

    const result = await runQueuedReplaceRequest({
      repository,
      resourceProvider: showProvider(),
      storage,
      model,
      storageParentDirectoryId: "library_root",
      moviesParentDirectoryId: "movies_root",
      agentMemory: false,
      now: fixedNow,
    });

    expect(result).toMatchObject({ status: "ran", workflowRunId: "run_autodel_tv", workflowStatus: "succeeded" });
    // Sandbox guard remained enforced during agent execution.
    expect(String((getAgentDeleteOutput() as { error?: string } | undefined)?.error ?? "")).toContain("SANDBOX_FILE_PROTECTED");

    // Post-replacement deterministic cleanup deleted E01 video + srt, kept E02 old file and E01 new file.
    const remainingIds = (await storage.listTree({ directoryId: seasonDir })).map((f) => f.providerFileId).sort();
    expect(remainingIds).toEqual(["new01", "present_S01E02"]);

    const [done] = await repository.listUserMessages(WORK);
    expect(done?.status).toBe("done");
    expect(done?.reply).toEqual({
      results: [
        { episode: "S01E01", outcome: "replaced", label: NEW_TITLE, sizeBytes: 2_000_000_000, note: "新版" },
        { episode: "S01E02", outcome: "not_found", note: "没找到别的版本" },
      ],
      oldFiles: ["Season 01/Show.S01E02.mkv"],
      deletedOldFiles: ["Season 01/Show.S01E01.mkv", "Season 01/Show.S01E01.chs.srt"],
      runId: "run_autodel_tv",
    });
  });

  it("does NOT delete any old file when deleteOldOnSuccess is false or omitted", async () => {
    const { repository, title, season } = await seedTrackedShow();
    const storage = storageWithNewEpisode01();
    const seasonDir = await seedSeasonDir(storage, title, season, [
      { id: "present_S01E01", code: "S01E01" },
      { id: "present_S01E02", code: "S01E02" },
    ]);
    await repository.createUserMessage({
      ...WORK,
      body: "1、2 集发蓝",
      episodeTags: ["S01E01", "S01E02"],
      now: NOW,
      deleteOldOnSuccess: false,
    });
    await queueReplaceRequest({ repository, work: WORK, now: fixedNow, createWorkflowRunId: () => "run_no_autodel" });

    const { model } = replaceE01KeepE02Model();
    await runQueuedReplaceRequest({
      repository,
      resourceProvider: showProvider(),
      storage,
      model,
      storageParentDirectoryId: "library_root",
      moviesParentDirectoryId: "movies_root",
      agentMemory: false,
      now: fixedNow,
    });

    expect((await storage.listTree({ directoryId: seasonDir })).map((f) => f.providerFileId).sort()).toEqual([
      "new01",
      "present_S01E01",
      "present_S01E02",
    ]);
    const [done] = await repository.listUserMessages(WORK);
    expect(done?.reply?.deletedOldFiles).toBeUndefined();
    expect(done?.reply?.deleteOldErrors).toBeUndefined();
    expect(done?.reply?.oldFiles).toEqual(["Season 01/Show.S01E01.mkv", "Season 01/Show.S01E02.mkv"]);
  });

  it("keeps replacement bookkeeping succeeding and records deleteOldErrors when drive deleteFiles fails", async () => {
    const { repository, title, season } = await seedTrackedShow();
    const storage = storageWithNewEpisode01();
    const seasonDir = await seedSeasonDir(storage, title, season, [
      { id: "present_S01E01", code: "S01E01" },
      { id: "present_S01E02", code: "S01E02" },
    ]);
    storage.deleteFiles = async () => {
      throw new Error("drive recycle bin unavailable");
    };
    await repository.createUserMessage({
      ...WORK,
      body: "1、2 集发蓝",
      episodeTags: ["S01E01", "S01E02"],
      now: NOW,
      deleteOldOnSuccess: true,
    });
    await queueReplaceRequest({ repository, work: WORK, now: fixedNow, createWorkflowRunId: () => "run_del_err" });

    const { model } = replaceE01KeepE02Model();
    const result = await runQueuedReplaceRequest({
      repository,
      resourceProvider: showProvider(),
      storage,
      model,
      storageParentDirectoryId: "library_root",
      moviesParentDirectoryId: "movies_root",
      agentMemory: false,
      now: fixedNow,
    });

    expect(result).toMatchObject({ status: "ran", workflowRunId: "run_del_err", workflowStatus: "succeeded" });
    expect((await storage.listTree({ directoryId: seasonDir })).map((f) => f.providerFileId).sort()).toEqual([
      "new01",
      "present_S01E01",
      "present_S01E02",
    ]);
    const [done] = await repository.listUserMessages(WORK);
    expect(done?.status).toBe("done");
    expect(done?.reply?.deletedOldFiles).toBeUndefined();
    expect(done?.reply?.oldFiles).toEqual(["Season 01/Show.S01E01.mkv", "Season 01/Show.S01E02.mkv"]);
    expect(done?.reply?.deleteOldErrors).toEqual([expect.stringContaining("drive recycle bin unavailable")]);
    expect(await repository.listEpisodeSources(WORK)).toEqual([expect.objectContaining({ episode: "S01E01", runId: "run_del_err" })]);
  });

  it("handles single-drive movie replacement: deletes old movie on replaced and keeps old movie on not_found", async () => {
    for (const outcome of ["replaced", "not_found"] as const) {
      const repository = new InMemoryWorkflowRepository();
      const title: MediaTitle = {
        id: "tmdb_movie_27205",
        tmdbId: 27205,
        type: "movie",
        title: "Film",
        originalTitle: "Film",
        year: 2010,
        aliases: [],
      };
      const season = movieAnchorSeason({ titleId: title.id, qualityPreference: "4K", storageDirectoryId: "dir_movie" });
      await repository.saveWorkflowRunSnapshot({
        accountId: "acct_1",
        connectedStorageId: DRIVE,
        title,
        season,
        workflowRun: {
          id: "seed_movie",
          kind: "movie_init",
          status: "succeeded",
          trackedSeasonId: season.id,
          startedAt: "2026-09-01T00:00:00.000Z",
          finishedAt: "2026-09-01T00:00:00.000Z",
          auditEvents: [],
        },
        episodes: createEpisodeStates({ trackedSeasonId: season.id, seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1 }).map((e) => ({
          ...e,
          obtained: true,
        })),
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });
      const work = { accountId: "acct_1", drive: DRIVE, titleKey: title.id };
      const storage = new FakeStorageExecutor({
        transferOutcomes: {
          cand_film: {
            status: "succeeded",
            providerMessage: "ok",
            files: [{ id: "newfilm", storageDirectoryId: "x", name: "Film.2010.Real.mkv", sizeBytes: 9_000_000_000, episodeCode: null, providerFileId: "newfilm" }],
          },
        },
      });
      const movieDir = await storage.createDirectory({ name: "Film (2010) {tmdb-27205}", parentId: "movies_root" });
      storage.seedDirectoryFiles(movieDir, [
        { id: "oldfilm", storageDirectoryId: movieDir, name: "Film.2010.KnockOff.mkv", sizeBytes: 4_000_000_000, episodeCode: null, providerFileId: "oldfilm" },
      ]);
      const filmProvider: ResourceProvider = {
        search: async ({ keyword }) => ({
          id: `snap_${keyword}`,
          provider: "pansou",
          keyword,
          candidates: [
            {
              id: "cand_film",
              snapshotId: `snap_${keyword}`,
              index: 0,
              title: "Film 2010 Real [8.4G]",
              type: "magnet",
              source: "pansou",
              providerPayload: { url: `magnet:?xt=urn:btih:${"c".repeat(40)}` },
            },
          ],
          createdAt: NOW,
        }),
      };
      await repository.createUserMessage({ ...work, body: "这是假片，换正版并删旧", episodeTags: [], now: NOW, deleteOldOnSuccess: true });
      await queueReplaceRequest({ repository, work, now: fixedNow, createWorkflowRunId: () => `run_movie_${outcome}` });

      let step = 0;
      const model = new MockLanguageModelV3({
        doGenerate: async (options) => {
          step += 1;
          if (step === 1) return tool("rejectCurrentSource", { rejections: [{ fileIds: ["oldfilm"] }], reason: "假片" }, step);
          if (outcome === "not_found") {
            if (step === 2) return tool("reportReplacement", { results: [{ episode: "MOVIE", outcome: "not_found", note: "没找到" }] }, step);
            return text("done");
          }
          if (step === 2) return tool("searchResources", { keyword: "Film" }, step);
          if (step === 3) {
            const search = lastToolOutput(options.prompt, "searchResources");
            return tool("transferCandidate", { snapshotId: search.snapshot.id, candidateId: search.snapshot.candidates[0].id }, step);
          }
          if (step === 4) return tool("markObtained", { codes: ["MOVIE"] }, step);
          if (step === 5) {
            const search = lastToolOutput(options.prompt, "searchResources");
            return tool(
              "reportReplacement",
              { results: [{ episode: "MOVIE", outcome: "replaced", candidateId: search.snapshot.candidates[0].id, fileIds: ["newfilm"], note: "正版" }] },
              step,
            );
          }
          return text("done");
        },
      });

      const res = await runQueuedReplaceRequest({
        repository,
        resourceProvider: filmProvider,
        storage,
        model,
        storageParentDirectoryId: "library_root",
        moviesParentDirectoryId: "movies_root",
        agentMemory: false,
        now: fixedNow,
      });
      expect(res).toMatchObject({ status: "ran", workflowStatus: "succeeded" });
      const ids = (await storage.listTree({ directoryId: movieDir })).map((f) => f.providerFileId).sort();
      const [done] = await repository.listUserMessages(work);
      if (outcome === "replaced") {
        expect(ids).toEqual(["newfilm"]);
        expect(done?.reply?.deletedOldFiles).toEqual(["Film.2010.KnockOff.mkv"]);
        expect(done?.reply?.oldFiles).toEqual([]);
      } else {
        expect(ids).toEqual(["oldfilm"]);
        expect(done?.reply?.deletedOldFiles).toBeUndefined();
        expect(done?.reply?.oldFiles).toEqual(["Film.2010.KnockOff.mkv"]);
      }
    }
  });

  it("multi-drive movie replace deletes old copies across 115 + 123 while keeping new 夸克 copy, and isolates partial drive failures", async () => {
    for (const fail123 of [false, true]) {
      const repository = new InMemoryWorkflowRepository();
      const title: MediaTitle = {
        id: "tmdb_movie_910850",
        tmdbId: 910850,
        type: "movie",
        title: "机动战士高达 闪光的哈萨维",
        originalTitle: "Hathaway",
        year: 2026,
        aliases: [],
      };
      const season = movieAnchorSeason({ titleId: title.id, qualityPreference: "4K", storageDirectoryId: "dir_123" });
      for (const [sid, fid, dir] of [
        ["cs_115", "file_115_old", "dir_115"],
        ["cs_pan123", "file_123_old", "dir_123"],
      ] as const) {
        await repository.saveWorkflowRunSnapshot({
          accountId: "acct_default",
          connectedStorageId: sid,
          title,
          season: { ...season, storageDirectoryId: dir },
          workflowRun: {
            id: `seed_${sid}`,
            kind: "movie_init",
            status: "succeeded",
            trackedSeasonId: season.id,
            startedAt: "2026-09-01T00:00:00.000Z",
            finishedAt: "2026-09-01T00:01:00.000Z",
            auditEvents: [],
          },
          episodes: createEpisodeStates({ trackedSeasonId: season.id, seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1 }).map((e) => ({
            ...e,
            obtained: true,
            verifiedFileIds: [fid],
          })),
          resourceSnapshots: [],
          decisions: [],
          transferAttempts: [],
          notifications: [],
        });
      }

      const exec115 = new FakeStorageExecutor();
      const dir115 = await exec115.createDirectory({ name: "机动战士高达 闪光的哈萨维 (2026) {tmdb-910850}", parentId: "115_movies" });
      exec115.seedDirectoryFiles(dir115, [
        { id: "file_115_old", storageDirectoryId: dir115, name: "Hathaway.1080P.mp4", sizeBytes: 1_400_000_000, episodeCode: null, providerFileId: "file_115_old" },
      ]);

      const exec123 = new FakeStorageExecutor();
      const dir123 = await exec123.createDirectory({ name: "机动战士高达 闪光的哈萨维 (2026) {tmdb-910850}", parentId: "123_movies" });
      exec123.seedDirectoryFiles(dir123, [
        { id: "file_123_old", storageDirectoryId: dir123, name: "Hathaway.1080P.mp4", sizeBytes: 1_400_000_000, episodeCode: null, providerFileId: "file_123_old" },
      ]);
      if (fail123) {
        exec123.deleteFiles = async () => {
          throw new Error("123 network timeout");
        };
      }

      const execQuark = new FakeStorageExecutor();
      execQuark.transfer = async ({ candidate, directoryId, workflowRunId }) => {
        execQuark.seedDirectoryFiles(directoryId, [
          { id: "quark_new_4k", storageDirectoryId: directoryId, name: "Hathaway.2026.2160p.mkv", sizeBytes: 9_600_000_000, episodeCode: null, providerFileId: "quark_new_4k" },
        ]);
        return {
          id: `${workflowRunId}_t_quark`,
          workflowRunId,
          candidateId: candidate.id,
          status: "succeeded",
          providerMessage: "transferred",
          materializedFileIds: ["quark_new_4k"],
        };
      };

      const work = { accountId: "acct_default", drive: "cs_pan123", titleKey: title.id };
      await repository.createUserMessage({ ...work, body: "洗版换 4K 并删旧", episodeTags: [], now: NOW, deleteOldOnSuccess: true });
      await queueReplaceRequest({ repository, work, now: fixedNow, createWorkflowRunId: () => `run_multi_${fail123 ? "partial" : "all"}` });

      const filmProvider: ResourceProvider = {
        search: async ({ keyword }) => ({
          id: `snap_${keyword}`,
          provider: "pansou",
          keyword,
          candidates: [
            {
              id: "cand_quark_4k",
              snapshotId: `snap_${keyword}`,
              index: 0,
              title: "机动战士高达 闪光的哈萨维 4K HDR",
              type: "quark",
              source: "pansou",
              providerPayload: { url: "https://pan.quark.cn/s/33bd460a39c2" },
            },
          ],
          createdAt: NOW,
        }),
      };

      let step = 0;
      const model = new MockLanguageModelV3({
        doGenerate: async () => {
          step += 1;
          if (step === 1) return tool("inspectTargetDir", {}, step);
          if (step === 2) {
            return tool("rejectCurrentSource", { rejections: [{ fileIds: ["cs_115::file_115_old", "cs_pan123::file_123_old"] }], reason: "画质差" }, step);
          }
          if (step === 3) return tool("viewResourceSnapshot", {}, step);
          if (step === 4) return tool("transferUntilLanded", { candidateIds: ["s1-1"] }, step);
          if (step === 5) return tool("markObtained", { codes: ["MOVIE"] }, step);
          if (step === 6) {
            return tool(
              "reportReplacement",
              { results: [{ episode: "MOVIE", outcome: "replaced", candidateId: "s1-1", fileIds: ["cs_quark::quark_new_4k"], note: "4K 新版" }] },
              step,
            );
          }
          if (step === 7) return tool("finish", {}, step);
          return text("done");
        },
      });

      const drives = [
        { storageId: "cs_115", provider: "pan115", label: "115 网盘", storage: exec115, parents: { tv: "115_tv", anime: "115_anime", movies: "115_movies" }, space: null },
        { storageId: "cs_pan123", provider: "pan123", label: "123网盘", storage: exec123, parents: { tv: "123_tv", anime: "123_anime", movies: "123_movies" }, space: null },
        { storageId: "cs_quark", provider: "quark", label: "夸克网盘", storage: execQuark, parents: { tv: "quark_tv", anime: "quark_anime", movies: "quark_movies" }, space: null },
      ];

      const res = await runQueuedReplaceRequest({
        repository,
        resourceProvider: filmProvider,
        storage: exec123,
        model,
        storageParentDirectoryId: "123_tv",
        moviesParentDirectoryId: "123_movies",
        now: fixedNow,
        resolveAccountContext: async () => ({
          storage: exec123,
          storageProvider: "pan123",
          storageParentDirectoryId: "123_tv",
          moviesParentDirectoryId: "123_movies",
          agentMemory: false,
          drives,
        }),
      });

      expect(res).toMatchObject({ status: "ran", workflowStatus: "succeeded" });
      expect(await exec115.listTree({ directoryId: dir115 })).toEqual([]);
      const quarkChildren = await execQuark.listChildDirectories("quark_movies");
      expect(quarkChildren).toHaveLength(1);
      expect((await execQuark.listTree({ directoryId: quarkChildren[0]!.id })).map((f) => f.providerFileId)).toEqual(["quark_new_4k"]);

      const [done] = await repository.listUserMessages(work);
      if (!fail123) {
        expect(await exec123.listTree({ directoryId: dir123 })).toEqual([]);
        expect(done?.reply?.deletedOldFiles).toEqual(["Hathaway.1080P.mp4"]);
        expect(done?.reply?.oldFiles).toEqual([]);
        expect(done?.reply?.deleteOldErrors).toBeUndefined();
      } else {
        expect((await exec123.listTree({ directoryId: dir123 })).map((f) => f.providerFileId)).toEqual(["file_123_old"]);
        // Same path deleted on 115 but still present on 123 -> stays in oldFiles AND reported in deletedOldFiles + deleteOldErrors.
        expect(done?.reply?.deletedOldFiles).toEqual(["Hathaway.1080P.mp4"]);
        expect(done?.reply?.oldFiles).toEqual(["Hathaway.1080P.mp4"]);
        expect(done?.reply?.deleteOldErrors).toEqual([expect.stringContaining("123 network timeout")]);
      }
    }
  });
});

describe("autoDeleteReplacedOldFiles — safety guards & edge cases", () => {
  it("never deletes a fileId colliding with newFileIds or transferAttempts.materializedFileIds", async () => {
    const storage = new FakeStorageExecutor();
    storage.seedDirectoryFiles("dir_s1", [
      verifiedFile("dir_s1", "file_colliding_new", "S01E01", "Show.S01E01.new.mkv"),
      verifiedFile("dir_s1", "file_materialized_new", "S01E01", "Show.S01E01.mat.mkv"),
      verifiedFile("dir_s1", "file_real_old", "S01E01", "Show.S01E01.old.mkv"),
    ]);
    const deleteSpy = vi.spyOn(storage, "deleteFiles");

    const out = await autoDeleteReplacedOldFiles({
      replacement: {
        results: [{ episode: "S01E01", outcome: "replaced", newFileIds: ["file_colliding_new"], note: "ok" }],
        rejected: [],
        oldFiles: ["Season 01/Show.S01E01.new.mkv", "Season 01/Show.S01E01.mat.mkv", "Season 01/Show.S01E01.old.mkv"],
        oldFileEntries: [
          { episode: "S01E01", fileId: "file_colliding_new", path: "Season 01/Show.S01E01.new.mkv", storageId: DRIVE, directoryId: "dir_s1" },
          { episode: "S01E01", fileId: "file_materialized_new", path: "Season 01/Show.S01E01.mat.mkv", storageId: DRIVE, directoryId: "dir_s1" },
          { episode: "S01E01", fileId: "file_real_old", path: "Season 01/Show.S01E01.old.mkv", storageId: DRIVE, directoryId: "dir_s1" },
        ],
        identified: true,
      },
      transferAttempts: [
        {
          id: "t1",
          workflowRunId: "run_1",
          candidateId: "c1",
          status: "succeeded",
          providerMessage: "ok",
          materializedFileIds: ["file_materialized_new"],
        },
      ],
      workDrive: DRIVE,
      movie: false,
      primaryStorage: storage,
    });

    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith({ directoryId: "dir_s1", fileIds: ["file_real_old"] });
    expect((await storage.listTree({ directoryId: "dir_s1" })).map((f) => f.providerFileId).sort()).toEqual([
      "file_colliding_new",
      "file_materialized_new",
    ]);
    expect(out.deletedOldFiles).toEqual(["Season 01/Show.S01E01.old.mkv"]);
    expect(out.remainingOldFiles).toEqual(["Season 01/Show.S01E01.new.mkv", "Season 01/Show.S01E01.mat.mkv"]);
    expect(out.deleteOldErrors).toHaveLength(2);
    expect(out.deleteOldErrors.every((msg) => msg.includes("受保护"))).toBe(true);
  });

  it("allows deleting an old file on drive A even when drive B's new file happens to share the same raw id, while blocking same-drive collisions", async () => {
    const execA = new FakeStorageExecutor();
    execA.seedDirectoryFiles("dir_a", [
      verifiedFile("dir_a", "same_raw", "S01E01", "OldOnA.mkv"),
      verifiedFile("dir_a", "new_on_a", "S01E02", "NewOnA.mkv"),
    ]);
    const execB = new FakeStorageExecutor();
    execB.seedDirectoryFiles("dir_b", [verifiedFile("dir_b", "same_raw", "S01E01", "NewOnB.mkv")]);

    const out = await autoDeleteReplacedOldFiles({
      replacement: {
        results: [
          { episode: "S01E01", outcome: "replaced", driveId: "cs_b", newFileIds: ["cs_b::same_raw"], note: "ok" },
          { episode: "S01E02", outcome: "replaced", driveId: "cs_a", newFileIds: ["new_on_a"], note: "ok" },
        ],
        rejected: [],
        oldFiles: ["Season 01/OldOnA.mkv", "Season 01/NewOnA.mkv"],
        oldFileEntries: [
          { episode: "S01E01", fileId: "cs_a::same_raw", path: "Season 01/OldOnA.mkv", storageId: "cs_a", directoryId: "dir_a" },
          { episode: "S01E02", fileId: "cs_a::new_on_a", path: "Season 01/NewOnA.mkv", storageId: "cs_a", directoryId: "dir_a" },
        ],
        identified: true,
      },
      workDrive: "cs_a",
      movie: false,
      primaryStorage: execA,
      drives: [
        { storageId: "cs_a", provider: "pan115", label: "115", storage: execA, parents: { tv: "t", anime: "a", movies: "m" }, space: null },
        { storageId: "cs_b", provider: "quark", label: "夸克", storage: execB, parents: { tv: "t", anime: "a", movies: "m" }, space: null },
      ],
    });

    expect((await execA.listTree({ directoryId: "dir_a" })).map((f) => f.providerFileId)).toEqual(["new_on_a"]);
    expect((await execB.listTree({ directoryId: "dir_b" })).map((f) => f.providerFileId)).toEqual(["same_raw"]);
    expect(out.deletedOldFiles).toEqual(["Season 01/OldOnA.mkv"]);
    expect(out.remainingOldFiles).toEqual(["Season 01/NewOnA.mkv"]);
    expect(out.deleteOldErrors).toEqual([expect.stringContaining("受保护")]);
  });

  it("refuses to delete a shared old file referenced by both a replaced episode and a not_found episode", async () => {
    const storage = new FakeStorageExecutor();
    storage.seedDirectoryFiles("dir_s1", [verifiedFile("dir_s1", "shared_ep1_ep2", "S01E01", "Show.S01E01-E02.mkv")]);

    const out = await autoDeleteReplacedOldFiles({
      replacement: {
        results: [
          { episode: "S01E01", outcome: "replaced", newFileIds: ["new01"], note: "ok" },
          { episode: "S01E02", outcome: "not_found", note: "missing" },
        ],
        rejected: [],
        oldFiles: ["Season 01/Show.S01E01-E02.mkv"],
        oldFileEntries: [
          { episode: "S01E01", fileId: "shared_ep1_ep2", path: "Season 01/Show.S01E01-E02.mkv", storageId: DRIVE, directoryId: "dir_s1" },
          { episode: "S01E02", fileId: "shared_ep1_ep2", path: "Season 01/Show.S01E01-E02.mkv", storageId: DRIVE, directoryId: "dir_s1" },
        ],
        identified: true,
      },
      workDrive: DRIVE,
      movie: false,
      primaryStorage: storage,
    });

    expect((await storage.listTree({ directoryId: "dir_s1" })).map((f) => f.providerFileId)).toEqual(["shared_ep1_ep2"]);
    expect(out.deletedOldFiles).toEqual([]);
    expect(out.remainingOldFiles).toEqual(["Season 01/Show.S01E01-E02.mkv"]);
    expect(out.deleteOldErrors).toEqual([]);
  });

  it("enforces the single-run cap of MAX_AUTO_DELETE_OLD_FILES (30)", async () => {
    const storage = new FakeStorageExecutor();
    const total = MAX_AUTO_DELETE_OLD_FILES + 3;
    const files: VerifiedFile[] = [];
    const oldFiles: string[] = [];
    const oldFileEntries: NonNullable<Parameters<typeof autoDeleteReplacedOldFiles>[0]["replacement"]["oldFileEntries"]> = [];
    for (let i = 1; i <= total; i++) {
      const id = `old_${i}`;
      const name = `Show.S01E01.part${i}.mkv`;
      const path = `Season 01/${name}`;
      files.push(verifiedFile("dir_s1", id, "S01E01", name));
      oldFiles.push(path);
      oldFileEntries.push({ episode: "S01E01", fileId: id, path, storageId: DRIVE, directoryId: "dir_s1" });
    }
    storage.seedDirectoryFiles("dir_s1", files);

    const out = await autoDeleteReplacedOldFiles({
      replacement: {
        results: [{ episode: "S01E01", outcome: "replaced", newFileIds: ["new01"], note: "ok" }],
        rejected: [],
        oldFiles,
        oldFileEntries,
        identified: true,
      },
      workDrive: DRIVE,
      movie: false,
      primaryStorage: storage,
    });

    expect(out.deletedOldFiles).toHaveLength(MAX_AUTO_DELETE_OLD_FILES);
    expect(out.remainingOldFiles).toHaveLength(3);
    expect(await storage.listTree({ directoryId: "dir_s1" })).toHaveLength(3);
    expect(out.deleteOldErrors).toEqual([expect.stringContaining(`最多 ${MAX_AUTO_DELETE_OLD_FILES} 个文件`)]);
  });

  it("handles unsupported delete interface, deleteFile fallback, custom resolveDriveStorage, and batch-to-single fallback", async () => {
    // 1. Unsupported storage executor
    const unsupportedStorage = {} as unknown as StorageExecutor;
    const unsupported = await autoDeleteReplacedOldFiles({
      replacement: {
        results: [{ episode: "S01E01", outcome: "replaced", newFileIds: ["new01"], note: "ok" }],
        rejected: [],
        oldFiles: ["Season 01/Show.S01E01.mkv"],
        oldFileEntries: [{ episode: "S01E01", fileId: "old1", path: "Season 01/Show.S01E01.mkv", storageId: DRIVE, directoryId: "dir_s1" }],
        identified: true,
      },
      workDrive: DRIVE,
      movie: false,
      primaryStorage: unsupportedStorage,
    });
    expect(unsupported.deletedOldFiles).toEqual([]);
    expect(unsupported.remainingOldFiles).toEqual(["Season 01/Show.S01E01.mkv"]);
    expect(unsupported.deleteOldErrors).toEqual([expect.stringContaining("不支持删除接口")]);

    // 2. deleteFile fallback + custom resolveDriveStorage
    const deletedViaSingle: Array<{ directoryId: string; fileId: string }> = [];
    const singleMethodStorage = {
      deleteFile: async (args: { directoryId: string; fileId: string }) => {
        deletedViaSingle.push(args);
      },
    } as unknown as StorageExecutor;
    const singleOut = await autoDeleteReplacedOldFiles({
      replacement: {
        results: [{ episode: "S01E01", outcome: "replaced", newFileIds: ["new01"], note: "ok" }],
        rejected: [],
        oldFiles: ["Season 01/Show.S01E01.mkv"],
        oldFileEntries: [{ episode: "S01E01", fileId: "old1", path: "Season 01/Show.S01E01.mkv", storageId: "cs_custom", directoryId: "dir_s1" }],
        identified: true,
      },
      workDrive: DRIVE,
      movie: false,
      primaryStorage: unsupportedStorage,
      resolveDriveStorage: (sid) => (sid === "cs_custom" ? singleMethodStorage : undefined),
    });
    expect(deletedViaSingle).toEqual([{ directoryId: "dir_s1", fileId: "old1" }]);
    expect(singleOut.deletedOldFiles).toEqual(["Season 01/Show.S01E01.mkv"]);
    expect(singleOut.remainingOldFiles).toEqual([]);
    expect(singleOut.deleteOldErrors).toEqual([]);

    // 3. Batch fails because one file is gone -> retries per-file so remaining valid file still deletes
    const storage = new FakeStorageExecutor();
    storage.seedDirectoryFiles("dir_s1", [verifiedFile("dir_s1", "old_ok", "S01E01", "Show.S01E01.mkv")]);
    const originalDelete = storage.deleteFiles.bind(storage);
    storage.deleteFiles = async (args) => {
      if (args.fileIds.includes("old_missing")) {
        throw new Error("SAFETY_VIOLATION: refusing to delete unverified file ids");
      }
      return originalDelete(args);
    };
    const fallbackOut = await autoDeleteReplacedOldFiles({
      replacement: {
        results: [{ episode: "S01E01", outcome: "replaced", newFileIds: ["new01"], note: "ok" }],
        rejected: [],
        oldFiles: ["Season 01/Show.S01E01.missing.mkv", "Season 01/Show.S01E01.mkv"],
        oldFileEntries: [
          { episode: "S01E01", fileId: "old_missing", path: "Season 01/Show.S01E01.missing.mkv", storageId: DRIVE, directoryId: "dir_s1" },
          { episode: "S01E01", fileId: "old_ok", path: "Season 01/Show.S01E01.mkv", storageId: DRIVE, directoryId: "dir_s1" },
        ],
        identified: true,
      },
      workDrive: DRIVE,
      movie: false,
      primaryStorage: storage,
    });
    expect(await storage.listTree({ directoryId: "dir_s1" })).toEqual([]);
    expect(fallbackOut.deletedOldFiles).toEqual(["Season 01/Show.S01E01.mkv"]);
    expect(fallbackOut.remainingOldFiles).toEqual(["Season 01/Show.S01E01.missing.mkv"]);
    expect(fallbackOut.deleteOldErrors).toEqual([expect.stringContaining("SAFETY_VIOLATION")]);
  });

  it("mixed batch authorization: only deletes old files of episodes authorized by deleteOldOnSuccess:true, preserving false-message and historical pending episodes", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season: baseSeason } = tvFixture();
    const season: TrackedSeason = { ...baseSeason, totalEpisodes: 3, latestAiredEpisode: 3 };
    const episodes = createEpisodeStates({
      trackedSeasonId: season.id,
      seasonNumber: 1,
      totalEpisodes: 3,
      latestAiredEpisode: 3,
    }).map((ep) => ({ ...ep, obtained: true }));
    await repository.saveWorkflowRunSnapshot({
      accountId: "acct_1",
      connectedStorageId: DRIVE,
      title,
      season,
      workflowRun: {
        id: "seed_mixed",
        kind: "type2_init",
        status: "succeeded",
        trackedSeasonId: season.id,
        startedAt: "2026-09-01T00:00:00.000Z",
        finishedAt: "2026-09-01T00:00:00.000Z",
        auditEvents: [],
      },
      episodes,
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const storage = new FakeStorageExecutor({
      transferOutcomes: {
        cand_new: {
          status: "succeeded",
          providerMessage: "ok",
          files: [
            { id: "new01", storageDirectoryId: "staging", name: "Show.S01E01.new.mkv", sizeBytes: 2_000_000_000, episodeCode: "S01E01", providerFileId: "new01" },
            { id: "new02", storageDirectoryId: "staging", name: "Show.S01E02.new.mkv", sizeBytes: 2_000_000_000, episodeCode: "S01E02", providerFileId: "new02" },
            { id: "new03", storageDirectoryId: "staging", name: "Show.S01E03.new.mkv", sizeBytes: 2_000_000_000, episodeCode: "S01E03", providerFileId: "new03" },
          ],
        },
      },
    });
    const seasonDir = await seedSeasonDir(storage, title, season, [
      { id: "present_S01E01", code: "S01E01" },
      { id: "present_S01E02", code: "S01E02" },
      { id: "present_S01E03", code: "S01E03" },
    ]);

    // Historical pending row for S01E03 (not opted into auto-delete)
    await repository.addPendingReplacements({ ...WORK, episodes: ["S01E03"], messageId: "msg_older", now: "2026-12-19T00:00:00.000Z" });
    // M1 opts into auto-delete for S01E01; M2 explicitly keeps deleteOldOnSuccess false for S01E02
    await repository.createUserMessage({ ...WORK, body: "1 集洗版删旧", episodeTags: ["S01E01"], now: NOW, deleteOldOnSuccess: true });
    await repository.createUserMessage({ ...WORK, body: "2 集换源别删旧", episodeTags: ["S01E02"], now: "2026-12-20T08:01:00.000Z", deleteOldOnSuccess: false });
    await queueReplaceRequest({ repository, work: WORK, now: fixedNow, createWorkflowRunId: () => "run_mixed_auth" });

    let step = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        step += 1;
        if (step === 1) return tool("inspectTargetDir", { season: 1 }, step);
        if (step === 2) {
          return tool(
            "rejectCurrentSource",
            {
              rejections: [
                { episode: "S01E01", fileIds: ["present_S01E01"] },
                { episode: "S01E02", fileIds: ["present_S01E02"] },
                { episode: "S01E03", fileIds: ["present_S01E03"] },
              ],
              reason: "批量换源",
            },
            step,
          );
        }
        if (step === 3) return tool("searchResources", { keyword: "Show 01" }, step);
        if (step === 4) {
          const search = lastToolOutput(options.prompt, "searchResources");
          return tool("transferCandidate", { snapshotId: search.snapshot.id, candidateId: search.snapshot.candidates[0].id }, step);
        }
        if (step === 5) return tool("moveToSeason", { moves: [{ season: 1, fileIds: ["new01", "new02", "new03"] }] }, step);
        if (step === 6) return tool("markObtained", { codes: ["S01E01", "S01E02", "S01E03"] }, step);
        if (step === 7) {
          const search = lastToolOutput(options.prompt, "searchResources");
          const alias = search.snapshot.candidates[0].id;
          return tool(
            "reportReplacement",
            {
              results: [
                { episode: "S01E01", outcome: "replaced", candidateId: alias, fileIds: ["new01"], note: "新版1" },
                { episode: "S01E02", outcome: "replaced", candidateId: alias, fileIds: ["new02"], note: "新版2" },
                { episode: "S01E03", outcome: "replaced", candidateId: alias, fileIds: ["new03"], note: "新版3" },
              ],
            },
            step,
          );
        }
        if (step === 8) return tool("finish", {}, step);
        return text("done");
      },
    });

    const res = await runQueuedReplaceRequest({
      repository,
      resourceProvider: showProvider(),
      storage,
      model,
      storageParentDirectoryId: "library_root",
      moviesParentDirectoryId: "movies_root",
      agentMemory: false,
      now: fixedNow,
    });

    expect(res).toMatchObject({ status: "ran", workflowRunId: "run_mixed_auth", workflowStatus: "succeeded" });
    // ONLY present_S01E01 deleted; present_S01E02 (false) and present_S01E03 (pending) stay untouched!
    expect((await storage.listTree({ directoryId: seasonDir })).map((f) => f.providerFileId).sort()).toEqual([
      "new01",
      "new02",
      "new03",
      "present_S01E02",
      "present_S01E03",
    ]);
    const msgs = await repository.listUserMessages(WORK);
    expect(msgs[0]?.reply?.deletedOldFiles).toEqual(["Season 01/Show.S01E01.mkv"]);
    expect(msgs[0]?.reply?.oldFiles).toEqual(["Season 01/Show.S01E02.mkv", "Season 01/Show.S01E03.mkv"]);
    expect(msgs[0]?.reply?.deleteOldErrors).toBeUndefined();
  });

  it("fails closed on workDrive='' with foreign storageId, unknown :: prefix, and unconfirmed deleteFile responses", async () => {
    // 1. workDrive: "" with foreign storageId must NOT fall back to primaryStorage
    const primary = new FakeStorageExecutor();
    primary.seedDirectoryFiles("dir_s1", [verifiedFile("dir_s1", "old_foreign", "S01E01")]);
    const deleteSpy = vi.spyOn(primary, "deleteFiles");
    const foreignOut = await autoDeleteReplacedOldFiles({
      replacement: {
        results: [{ episode: "S01E01", outcome: "replaced", newFileIds: ["new01"], note: "ok" }],
        rejected: [],
        oldFiles: ["Season 01/Show.S01E01.mkv"],
        oldFileEntries: [
          { episode: "S01E01", fileId: "old_foreign", path: "Season 01/Show.S01E01.mkv", storageId: "cs_other_drive", directoryId: "dir_s1" },
        ],
        identified: true,
      },
      workDrive: "",
      movie: false,
      primaryStorage: primary,
    });
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(foreignOut.deletedOldFiles).toEqual([]);
    expect(foreignOut.remainingOldFiles).toEqual(["Season 01/Show.S01E01.mkv"]);
    expect(foreignOut.deleteOldErrors).toEqual([expect.stringContaining("无法定位旧文件所属网盘执行器")]);

    // 2. Unknown :: prefix in fileId (e.g. removed drive) must NOT route to sole touched drive
    const touchedExec = new FakeStorageExecutor();
    touchedExec.seedDirectoryFiles("dir_115", [verifiedFile("dir_115", "cs_removed::old1", "S01E01")]);
    const touchedSpy = vi.spyOn(touchedExec, "deleteFiles");
    const unknownPrefixOut = await autoDeleteReplacedOldFiles({
      replacement: {
        results: [{ episode: "S01E01", outcome: "replaced", newFileIds: ["new01"], note: "ok" }],
        rejected: [],
        oldFiles: ["Season 01/Show.S01E01.mkv"],
        oldFileEntries: [{ episode: "S01E01", fileId: "cs_removed::old1", path: "Season 01/Show.S01E01.mkv", directoryId: "dir_115" }],
        identified: true,
      },
      workDrive: "cs_115",
      movie: false,
      primaryStorage: touchedExec,
      touchedTargetDrives: [
        { storageId: "cs_115", provider: "pan115", label: "115", executor: touchedExec, directoryIds: ["dir_115"], seasonDirectoryIds: { 1: "dir_115" } },
      ],
    });
    expect(touchedSpy).not.toHaveBeenCalled();
    expect(unknownPrefixOut.deletedOldFiles).toEqual([]);
    expect(unknownPrefixOut.remainingOldFiles).toEqual(["Season 01/Show.S01E01.mkv"]);
    expect(unknownPrefixOut.deleteOldErrors).toEqual([expect.stringContaining("无法定位旧文件所属网盘执行器")]);

    // 3. deleteFile returning { ok: false } or { deleted: [] } is treated as unconfirmed
    for (const fakeOutcome of [{ ok: false }, { deleted: [] }, { deleted: false }]) {
      const unconfirmedExec = {
        deleteFile: async () => fakeOutcome,
      } as unknown as StorageExecutor;
      const out = await autoDeleteReplacedOldFiles({
        replacement: {
          results: [{ episode: "S01E01", outcome: "replaced", newFileIds: ["new01"], note: "ok" }],
          rejected: [],
          oldFiles: ["Season 01/Show.S01E01.mkv"],
          oldFileEntries: [{ episode: "S01E01", fileId: "old1", path: "Season 01/Show.S01E01.mkv", storageId: DRIVE, directoryId: "dir_s1" }],
          identified: true,
        },
        workDrive: DRIVE,
        movie: false,
        primaryStorage: unconfirmedExec,
      });
      expect(out.deletedOldFiles).toEqual([]);
      expect(out.remainingOldFiles).toEqual(["Season 01/Show.S01E01.mkv"]);
      expect(out.deleteOldErrors).toEqual([expect.stringContaining("未确认删除")]);
    }
  });
});
