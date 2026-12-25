import { describe, expect, it } from "vitest";
import {
  DEFAULT_TRANSFER_FILE_FILTER_CONFIG,
  MULTI_DRIVE_MOVIE_HANDLE,
  MULTI_DRIVE_STAGING_HANDLE,
  MultiDriveStorageV2,
  TaskSandbox,
  FakeResourceProviderV2,
  Storage115Simulator,
  multiDriveSeasonHandle,
  hasSystemicTransferBlock,
  type AcquisitionDriveContext,
  type StorageExecutor,
  type StorageV2,
  type TransferAttemptResult,
} from "../src/index.js";

function makeExecutor(sim: Storage115Simulator): StorageExecutor {
  return {
    createDirectory: (input) => sim.createDirectory(input),
    listChildDirectories: () => Promise.resolve([]),
    listVideoFiles: () => Promise.resolve([]),
    listUnparsedVideoFiles: () => Promise.resolve([]),
    renameFile: (input) => sim.renameFile(input),
    transfer: async () => ({
      id: "t1",
      workflowRunId: "r1",
      candidateId: "c1",
      status: "succeeded",
      providerMessage: "",
      materializedFileIds: [],
    }),
    flattenDirectory: async () => ({ moved: [], removed: [] }),
    deleteFiles: (input) => sim.deleteFiles(input),
    removeDirectory: async (directoryId) => {
      await sim.removeDirectory({ directoryId });
      return { removed: true };
    },
    listTree: async () => [],
    listSubdirectories: async () => [],
    moveFiles: (input) => sim.moveFiles(input),
  };
}

function makeDrive(options: {
  storageId: string;
  provider: string;
  label: string;
  sim: Storage115Simulator;
  space?: { totalBytes: number; usedBytes: number } | null;
}): AcquisitionDriveContext {
  return {
    storageId: options.storageId,
    provider: options.provider,
    label: options.label,
    storage: makeExecutor(options.sim),
    parents: { tv: "root", anime: "root", movies: "root" },
    space: options.space ?? { totalBytes: 20 * 1024 ** 4, usedBytes: 1 * 1024 ** 4 },
  };
}

function wrapCustomTransfer(
  sim: Storage115Simulator,
  overrides: Record<string, () => Promise<TransferAttemptResult>>,
): StorageV2 {
  return {
    createDirectory: (i) => sim.createDirectory(i),
    transferCandidate: async (i) => {
      const fn = overrides[i.candidateId];
      if (fn) return fn();
      return sim.transferCandidate(i);
    },
    transferSubtitleUrls: (i) => sim.transferSubtitleUrls(i),
    candidateLinkKind: (id) => sim.candidateLinkKind(id),
    listTree: (i) => sim.listTree(i),
    listSubdirectories: (i) => sim.listSubdirectories(i),
    moveFiles: (i) => sim.moveFiles(i),
    renameFile: (i) => sim.renameFile(i),
    deleteFiles: (i) => sim.deleteFiles(i),
    removeDirectory: (i) => sim.removeDirectory(i),
  };
}

describe("多盘 1→N 全局试错、验货回退与跨盘补齐", () => {
  it("电影 transferUntilLanded：光鸭死链/空包/无正片后自动跨盘切换至夸克有效正片并记录回退原因", async () => {
    const simGuangya = new Storage115Simulator({
      packs: {
        gy_empty: { files: [] },
        gy_junk: { files: [{ path: "说明.txt", sizeBytes: 128 }, { path: "打包.zip", sizeBytes: 5000 }] },
      },
      linkKinds: {
        gy_dead: "share",
        gy_empty: "share",
        gy_junk: "share",
      },
      failureMessages: {
        gy_dead: "分享已失效",
      },
    });
    const simQuark = new Storage115Simulator({
      packs: {
        qk_live: { files: [{ path: "奥本海默 (2023)/Oppenheimer.2023.2160p.mkv", sizeBytes: 9800 }] },
      },
      linkKinds: {
        qk_live: "share",
      },
    });

    const driveGuangya = makeDrive({ storageId: "cs_guangya", provider: "guangya", label: "光鸭云盘", sim: simGuangya });
    const driveQuark = makeDrive({ storageId: "cs_quark", provider: "quark", label: "夸克网盘", sim: simQuark });

    const urlMap: Record<string, string> = {
      gy_dead: "https://guangyapan.com/s/dead1",
      gy_empty: "https://guangyapan.com/s/empty1",
      gy_junk: "https://guangyapan.com/s/junk1",
      qk_live: "https://pan.quark.cn/s/live1",
    };

    const coordinator = new MultiDriveStorageV2({
      drives: [driveGuangya, driveQuark],
      primaryStorageId: "cs_quark",
      target: {
        kind: "movie",
        categoryKey: "movies",
        title: "奥本海默",
        year: 2023,
        tmdbId: 872585,
        seasons: [1],
        workflowRunId: "run_mv_fb",
      },
      buildDriveAdapter: (d) =>
        d.storageId === "cs_guangya"
          ? wrapCustomTransfer(simGuangya, {
              gy_empty: async () => ({ status: "succeeded", materializedFileIds: [] }),
            })
          : simQuark,
      resolveCandidate: (id) => (urlMap[id] ? { url: urlMap[id] } : undefined),
    });

    const provider = new FakeResourceProviderV2({
      results: {
        奥本海默: [
          { id: "gy_dead", title: "奥本海默 光鸭死链" },
          { id: "gy_empty", title: "奥本海默 光鸭空包" },
          { id: "gy_junk", title: "奥本海默 光鸭仅压缩包" },
          { id: "qk_live", title: "奥本海默 夸克正片" },
        ],
      },
    });

    const sandbox = new TaskSandbox({
      provider,
      storage: coordinator,
      stagingDirectoryId: MULTI_DRIVE_MOVIE_HANDLE,
      targetMovieDirectoryId: MULTI_DRIVE_MOVIE_HANDLE,
      need: ["MOVIE"],
      transferFileFilter: { ...DEFAULT_TRANSFER_FILE_FILTER_CONFIG, movieMinSizeMb: 0 },
    });
    await sandbox.searchResources("奥本海默");

    const res = await sandbox.transferUntilLanded({
      candidateIds: ["gy_dead", "gy_empty", "gy_junk", "qk_live"],
    });

    expect(res.transferredCandidateId).toBe("qk_live");
    expect(res.systemicBlock).toBeUndefined();
    expect(res.attempts.map((a) => ({ id: a.candidateId, status: a.status }))).toEqual([
      { id: "gy_dead", status: "failed" },
      { id: "gy_empty", status: "failed" },
      { id: "gy_junk", status: "failed" },
      { id: "qk_live", status: "succeeded" },
    ]);
    expect(res.attempts[1]?.providerMessage).toContain("空文件夹");
    expect(res.attempts[2]?.providerMessage).toContain("未检测到有效正片视频");
    expect(res.landed.some((f) => f.isVideo && f.id.startsWith("cs_quark::"))).toBe(true);
    // 光鸭残留垃圾应已自动清理，避免污染目录
    expect(res.landed.filter((f) => f.id.startsWith("cs_guangya::"))).toEqual([]);
    expect(res.fallbacks).toHaveLength(3);
    expect(res.fallbacks?.[2]).toMatchObject({
      fromCandidateId: "gy_junk",
      fromDrive: "光鸭云盘",
      toCandidateId: "qk_live",
      toDrive: "夸克网盘",
    });

    const fallbackAudit = sandbox.auditTrail().filter((e) => e.type === "candidate_fallback");
    expect(fallbackAudit.length).toBeGreaterThanOrEqual(3);
    expect(fallbackAudit.some((e) => e.message.includes("光鸭云盘 → 夸克网盘"))).toBe(true);
  });

  it("电影 transferUntilLanded：第 1 顺位空间已满或单盘风控限流时跳过受阻盘并自动切至另一可用盘", async () => {
    const simQuark = new Storage115Simulator({ packs: {}, linkKinds: { qk_full_1: "share", qk_full_2: "share" } });
    const simGuangya = new Storage115Simulator({ packs: {}, linkKinds: { gy_rl_1: "share", gy_rl_2: "share" } });
    const sim115 = new Storage115Simulator({
      packs: { p115_ok: { files: [{ path: "沙丘 (2021)/Dune.2021.4K.mkv", sizeBytes: 12000 }] } },
      linkKinds: { p115_ok: "share" },
    });

    let guangyaCalls = 0;
    const driveQuark = makeDrive({
      storageId: "cs_quark",
      provider: "quark",
      label: "夸克网盘",
      sim: simQuark,
      space: { totalBytes: 10 * 1024 ** 3, usedBytes: 50 * 1024 ** 3 }, // 超配额
    });
    const driveGuangya = makeDrive({
      storageId: "cs_guangya",
      provider: "guangya",
      label: "光鸭云盘",
      sim: simGuangya,
    });
    const drive115 = makeDrive({
      storageId: "cs_115",
      provider: "pan115",
      label: "115网盘",
      sim: sim115,
    });

    const urlMap: Record<string, string> = {
      qk_full_1: "https://pan.quark.cn/s/full1",
      qk_full_2: "https://pan.quark.cn/s/full2",
      gy_rl_1: "https://guangyapan.com/s/rl1",
      gy_rl_2: "https://guangyapan.com/s/rl2",
      p115_ok: "https://115.com/s/sw3ok1234",
    };

    const coordinator = new MultiDriveStorageV2({
      drives: [driveQuark, driveGuangya, drive115],
      target: {
        kind: "movie",
        categoryKey: "movies",
        title: "沙丘",
        year: 2021,
        tmdbId: 438631,
        seasons: [1],
        workflowRunId: "run_mv_block",
      },
      buildDriveAdapter: (d) => {
        if (d.storageId === "cs_guangya") {
          return wrapCustomTransfer(simGuangya, {
            gy_rl_1: async () => {
              guangyaCalls += 1;
              return { status: "failed", materializedFileIds: [], providerMessage: "云下载配额不足，请稍后重试" };
            },
            gy_rl_2: async () => {
              guangyaCalls += 1;
              return { status: "failed", materializedFileIds: [], providerMessage: "不应再打同一受阻盘" };
            },
          });
        }
        return d.storageId === "cs_quark" ? simQuark : sim115;
      },
      resolveCandidate: (id) => (urlMap[id] ? { url: urlMap[id] } : undefined),
    });

    const provider = new FakeResourceProviderV2({
      results: {
        沙丘: [
          { id: "qk_full_1", title: "沙丘 夸克1" },
          { id: "qk_full_2", title: "沙丘 夸克2" },
          { id: "gy_rl_1", title: "沙丘 光鸭1" },
          { id: "gy_rl_2", title: "沙丘 光鸭2" },
          { id: "p115_ok", title: "沙丘 115" },
        ],
      },
    });

    const sandbox = new TaskSandbox({
      provider,
      storage: coordinator,
      stagingDirectoryId: MULTI_DRIVE_MOVIE_HANDLE,
      targetMovieDirectoryId: MULTI_DRIVE_MOVIE_HANDLE,
      need: ["MOVIE"],
      transferFileFilter: { ...DEFAULT_TRANSFER_FILE_FILTER_CONFIG, movieMinSizeMb: 0 },
    });
    await sandbox.searchResources("沙丘");

    const res = await sandbox.transferUntilLanded({
      candidateIds: ["qk_full_1", "qk_full_2", "gy_rl_1", "gy_rl_2", "p115_ok"],
    });

    expect(res.transferredCandidateId).toBe("p115_ok");
    expect(res.systemicBlock).toBeUndefined();
    // 光鸭第 1 条触发限流后，第 2 条直接跳过，不再发请求
    expect(guangyaCalls).toBe(1);
    expect(res.attempts[1]?.providerMessage).toContain("跳过已受阻网盘");
    expect(res.attempts[3]?.providerMessage).toContain("跳过已受阻网盘");
  });

  it("电影 transferUntilLanded：其余网盘已超配额且当前唯一可用盘风控/配额受阻时，正确触发 systemicBlock 停止", async () => {
    const simQuark = new Storage115Simulator({ packs: {}, linkKinds: { qk_1: "share" } });
    const simGuangya = new Storage115Simulator({ packs: {}, linkKinds: { gy_1: "share" } });
    const driveQuark = makeDrive({
      storageId: "cs_quark",
      provider: "quark",
      label: "夸克网盘",
      sim: simQuark,
      space: { totalBytes: 10 * 1024 ** 3, usedBytes: 30 * 1024 ** 3 },
    });
    const driveGuangya = makeDrive({
      storageId: "cs_guangya",
      provider: "guangya",
      label: "光鸭云盘",
      sim: simGuangya,
    });

    const urlMap: Record<string, string> = {
      gy_1: "https://guangyapan.com/s/gy1",
      qk_1: "https://pan.quark.cn/s/qk1",
    };

    const coordinator = new MultiDriveStorageV2({
      drives: [driveGuangya, driveQuark],
      target: {
        kind: "movie",
        categoryKey: "movies",
        title: "测试片",
        year: 2025,
        tmdbId: 1001,
        seasons: [1],
        workflowRunId: "run_mv_all_blocked",
      },
      buildDriveAdapter: (d) =>
        d.storageId === "cs_guangya"
          ? wrapCustomTransfer(simGuangya, {
              gy_1: async () => ({
                status: "failed",
                materializedFileIds: [],
                providerMessage: "云下载配额不足",
              }),
            })
          : simQuark,
      resolveCandidate: (id) => (urlMap[id] ? { url: urlMap[id] } : undefined),
    });

    const provider = new FakeResourceProviderV2({
      results: { 测试片: [{ id: "gy_1", title: "测试片 光鸭" }, { id: "qk_1", title: "测试片 夸克" }] },
    });

    const sandbox = new TaskSandbox({
      provider,
      storage: coordinator,
      stagingDirectoryId: MULTI_DRIVE_MOVIE_HANDLE,
      targetMovieDirectoryId: MULTI_DRIVE_MOVIE_HANDLE,
      need: ["MOVIE"],
    });
    await sandbox.searchResources("测试片");

    const res = await sandbox.transferUntilLanded({ candidateIds: ["gy_1", "qk_1"] });
    expect(res.transferredCandidateId).toBeNull();
    expect(res.systemicBlock?.reason).toContain("配额不足");
  });

  it("剧集 transferCandidate：光鸭受阻时不触发全任务 systemicBlock，并支持磁力自动绕开受阻盘及部分命中跨盘补齐零重复", async () => {
    const simGuangya = new Storage115Simulator({
      packs: {
        gy_part: {
          files: Array.from({ length: 5 }, (_, idx) => ({
            path: `Show.S01E${String(idx + 1).padStart(2, "0")}.mkv`,
            sizeBytes: 1500,
          })),
        },
        gy_empty_tv: { files: [] },
      },
    });
    const simQuark = new Storage115Simulator({
      packs: {
        qk_full: {
          files: Array.from({ length: 20 }, (_, idx) => ({
            path: `Show.S01E${String(idx + 1).padStart(2, "0")}.mkv`,
            sizeBytes: 1500,
          })),
        },
      },
    });
    const sim123 = new Storage115Simulator({
      packs: {
        mag_ok: {
          files: [{ path: "Show.S01E20.mkv", sizeBytes: 1800 }],
        },
      },
    });

    const driveGuangya = makeDrive({ storageId: "cs_guangya", provider: "guangya", label: "光鸭云盘", sim: simGuangya });
    const driveQuark = makeDrive({ storageId: "cs_quark", provider: "quark", label: "夸克网盘", sim: simQuark });
    const drive123 = makeDrive({ storageId: "cs_123", provider: "pan123", label: "123网盘", sim: sim123 });

    const urlMap: Record<string, string> = {
      gy_part: "https://guangyapan.com/s/part5",
      gy_empty_tv: "https://guangyapan.com/s/emptytv",
      gy_block: "https://guangyapan.com/s/blocktv",
      qk_full: "https://pan.quark.cn/s/full20",
      mag_ok: "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    };

    const coordinator = new MultiDriveStorageV2({
      drives: [driveGuangya, driveQuark, drive123],
      primaryStorageId: "cs_guangya",
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "二十集剧",
        year: 2026,
        tmdbId: 202601,
        seasons: [1],
        workflowRunId: "run_tv_fill",
      },
      buildDriveAdapter: (d) => {
        if (d.storageId === "cs_guangya") {
          return wrapCustomTransfer(simGuangya, {
            gy_empty_tv: async () => ({ status: "succeeded", materializedFileIds: [] }),
            gy_block: async () => ({
              status: "failed",
              materializedFileIds: [],
              providerMessage: "云下载配额不足",
            }),
          });
        }
        if (d.storageId === "cs_quark") return simQuark;
        return sim123;
      },
      resolveCandidate: (id) => (urlMap[id] ? { url: urlMap[id] } : undefined),
    });

    const need = Array.from({ length: 20 }, (_, idx) => `S01E${String(idx + 1).padStart(2, "0")}`);
    const provider = new FakeResourceProviderV2({
      results: {
        二十集剧: [
          { id: "gy_part", title: "二十集剧 1-5 光鸭" },
          { id: "gy_empty_tv", title: "二十集剧 空包 光鸭" },
          { id: "gy_block", title: "二十集剧 受阻 光鸭" },
          { id: "qk_full", title: "二十集剧 全20集 夸克" },
          { id: "mag_ok", title: "二十集剧 第20集 磁力" },
        ],
      },
    });

    const sandbox = new TaskSandbox({
      provider,
      storage: coordinator,
      stagingDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
      targetSeasonDirectoryIds: { 1: multiDriveSeasonHandle(1) },
      need,
    });
    const searched = await sandbox.searchResources("二十集剧");
    const snapId = searched.snapshot!.id;

    // 1. 光鸭高优先盘先落盘 E01-E05（保留已成功集数）
    const r1 = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "gy_part" });
    expect(r1.attempt.status).toBe("succeeded");
    expect(r1.landingWarning).toBeUndefined();
    await sandbox.moveToSeason({
      moves: [{ season: 1, fileIds: r1.attempt.materializedFileIds }],
    });
    await sandbox.markObtained({ codes: need.slice(0, 5) });

    // 2. 光鸭空包验货返回 landingWarning
    const rEmpty = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "gy_empty_tv" });
    expect(rEmpty.landingWarning).toContain("未检测到有效正片视频");

    // 3. 光鸭单盘配额阻塞：返回 driveBlocked 而不是全任务 systemicBlock
    const rBlock = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "gy_block" });
    expect(rBlock.systemicBlock).toBeUndefined();
    expect(rBlock.driveBlocked).toEqual({ drive: "光鸭云盘", reason: "云下载配额不足" });
    expect(hasSystemicTransferBlock([{ toolResults: [{ output: rBlock }] }])).toBe(false);

    // 4. 磁力链自动绕开已受阻的光鸭，路由至 123 网盘
    const rMag = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "mag_ok" });
    expect(rMag.attempt.status).toBe("succeeded");
    expect(coordinator.driveOfFile(rMag.attempt.materializedFileIds[0]!)).toBe("cs_123");

    // 5. 夸克全集包补齐剩余 E06-E19（跳过已有的 E01-E05 与 E20，零重复）
    const rQuark = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "qk_full" });
    expect(rQuark.attempt.status).toBe("succeeded");
    const quarkOnlyMissing = rQuark.staging
      .filter((f) => f.id.startsWith("cs_quark::"))
      .filter((f) => {
        const m = /S01E(\d{2})/.exec(f.path);
        const ep = m ? Number(m[1]) : 0;
        return ep >= 6 && ep <= 19;
      })
      .map((f) => f.id);
    expect(quarkOnlyMissing).toHaveLength(14);

    await sandbox.moveToSeason({
      moves: [{ season: 1, fileIds: [...rMag.attempt.materializedFileIds, ...quarkOnlyMissing] }],
    });
    await sandbox.markObtained({ codes: need.slice(5) });
    await sandbox.discardStaging();

    const seasonFiles = await sandbox.inspectTargetDir({ season: 1 });
    expect(seasonFiles).toHaveLength(20);
    const epNames = seasonFiles.map((f) => f.path).sort();
    expect(new Set(epNames).size).toBe(20);
    expect(seasonFiles.filter((f) => f.id.startsWith("cs_guangya::"))).toHaveLength(5);
    expect(seasonFiles.filter((f) => f.id.startsWith("cs_quark::"))).toHaveLength(14);
    expect(seasonFiles.filter((f) => f.id.startsWith("cs_123::"))).toHaveLength(1);

    const summary = await sandbox.finish();
    expect(summary.coverageMet).toBe(true);
    expect(summary.missing).toEqual([]);

    // 审计事件明确记录了光鸭到其他盘的回退原因
    const fallbackAudit = sandbox.auditTrail().filter((e) => e.type === "candidate_fallback");
    expect(fallbackAudit.length).toBeGreaterThanOrEqual(2);
    expect(fallbackAudit.some((e) => e.message.includes("光鸭云盘 → 123网盘"))).toBe(true);
  });

  it("高危2：回读滞后时不回退扫描整目录旧视频，且绝不误删未在快照中确证为垃圾的新文件 ID", async () => {
    const simGuangya = new Storage115Simulator({
      packs: {
        old_film: { files: [{ path: "OldFilm.2020.mkv", sizeBytes: 5000 }] },
      },
      linkKinds: { lag_cand: "share" },
    });
    const movieDir = await simGuangya.createDirectory({ name: "Movie (2020)", parentId: "root" });
    await simGuangya.transferCandidate({ candidateId: "old_film", intoDirectoryId: movieDir });
    const deletedIds: string[] = [];

    const storage: StorageV2 = {
      createDirectory: (i) => simGuangya.createDirectory(i),
      transferCandidate: async () => ({
        status: "succeeded",
        materializedFileIds: ["fresh_video_not_visible_yet"],
      }),
      transferSubtitleUrls: (i) => simGuangya.transferSubtitleUrls(i),
      candidateLinkKind: () => "share",
      listTree: (i) => simGuangya.listTree(i),
      listSubdirectories: (i) => simGuangya.listSubdirectories(i),
      moveFiles: (i) => simGuangya.moveFiles(i),
      renameFile: (i) => simGuangya.renameFile(i),
      deleteFiles: async (i) => {
        deletedIds.push(...i.fileIds);
        return simGuangya.deleteFiles(i);
      },
      removeDirectory: (i) => simGuangya.removeDirectory(i),
    };

    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({
        results: { film: [{ id: "lag_cand", title: "Movie Lag" }] },
      }),
      storage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
    });
    await sandbox.searchResources("film");

    const res = await sandbox.transferUntilLanded({ candidateIds: ["lag_cand"] });
    expect(res.transferredCandidateId).toBeNull();
    expect(res.attempts[0]?.providerMessage).toContain("回读滞后");
    // 绝不盲删回读滞后的新文件 ID
    expect(deletedIds).toEqual([]);
  });

  it("高危3 & 低危14：transferCandidate 验货失败不计入 succeededCandidates（防击穿替换门禁），垃圾清理失败记审计", async () => {
    const sim = new Storage115Simulator({
      packs: { junk_pack: { files: [{ path: "readme.txt", sizeBytes: 100 }] } },
    });
    const staging = await sim.createDirectory({ name: "staging", parentId: "root" });
    const season = await sim.createDirectory({ name: "Season 1", parentId: "root" });
    const deleted: string[] = [];

    const storage: StorageV2 = {
      createDirectory: (i) => sim.createDirectory(i),
      transferCandidate: (i) => sim.transferCandidate(i),
      transferSubtitleUrls: (i) => sim.transferSubtitleUrls(i),
      candidateLinkKind: () => "share",
      listTree: (i) => sim.listTree(i),
      listSubdirectories: (i) => sim.listSubdirectories(i),
      moveFiles: (i) => sim.moveFiles(i),
      renameFile: (i) => sim.renameFile(i),
      deleteFiles: async (i) => {
        deleted.push(...i.fileIds);
        throw new Error("delete permission denied");
      },
      removeDirectory: (i) => sim.removeDirectory(i),
    };

    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({
        results: { show: [{ id: "junk_pack", title: "Show Junk" }] },
      }),
      storage,
      stagingDirectoryId: staging,
      targetSeasonDirectoryIds: { 1: season },
      need: ["S01E01"],
      replace: {
        requestedEpisodes: ["S01E01"],
        hasMessages: true,
        untaggedMessages: 0,
        onReject: async () => undefined,
        onReport: async () => undefined,
      },
    });
    const snap = (await sandbox.searchResources("show")).snapshot!.id;
    await sandbox.rejectCurrentSource({ rejections: [{ episode: "S01E01", fileIds: [] }], reason: "bad" });

    const r = await sandbox.transferCandidate({ snapshotId: snap, candidateId: "junk_pack" });
    expect(r.landingWarning).toContain("未检测到有效正片视频");
    expect(deleted.length).toBe(1);
    expect(sandbox.auditTrail().some((e) => e.type === "junk_cleanup_failed")).toBe(true);
    // 验货失败未写入 succeededCandidates，markObtained 必须仍被 SANDBOX_REPLACEMENT_NOT_LANDED 拦住
    await expect(sandbox.markObtained({ codes: ["S01E01"] })).rejects.toThrow(/SANDBOX_REPLACEMENT_NOT_LANDED/);
  });

  it("高危4：transferUntilLanded 仅传入光鸭候选但账号仍有健康夸克盘时，只返回 driveBlocked 而不误发 systemicBlock", async () => {
    const simGuangya = new Storage115Simulator({ packs: {}, linkKinds: { gy1: "share", gy2: "share" } });
    const simQuark = new Storage115Simulator({ packs: {}, linkKinds: {} });
    const driveGuangya = makeDrive({ storageId: "cs_guangya", provider: "guangya", label: "光鸭云盘", sim: simGuangya });
    const driveQuark = makeDrive({ storageId: "cs_quark", provider: "quark", label: "夸克网盘", sim: simQuark });

    const coordinator = new MultiDriveStorageV2({
      drives: [driveGuangya, driveQuark],
      target: {
        kind: "movie",
        categoryKey: "movies",
        title: "局部批测试",
        year: 2026,
        tmdbId: 3001,
        seasons: [1],
        workflowRunId: "run_partial_batch",
      },
      buildDriveAdapter: (d) =>
        d.storageId === "cs_guangya"
          ? wrapCustomTransfer(simGuangya, {
              gy1: async () => ({
                status: "failed",
                materializedFileIds: [],
                providerMessage: "当前网盘触发风控限流",
              }),
            })
          : simQuark,
      resolveCandidate: (id) =>
        id.startsWith("gy") ? { url: `https://guangyapan.com/s/${id}` } : undefined,
    });

    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({
        results: { movie: [{ id: "gy1", title: "光鸭1" }, { id: "gy2", title: "光鸭2" }] },
      }),
      storage: coordinator,
      stagingDirectoryId: MULTI_DRIVE_MOVIE_HANDLE,
      targetMovieDirectoryId: MULTI_DRIVE_MOVIE_HANDLE,
      need: ["MOVIE"],
    });
    await sandbox.searchResources("movie");

    const res = await sandbox.transferUntilLanded({ candidateIds: ["gy1", "gy2"] });
    expect(res.systemicBlock).toBeUndefined();
    expect(res.driveBlocked).toEqual({ drive: "光鸭云盘", reason: "当前网盘触发风控限流" });
  });

  it("高危5 & 中危12 & 低危13：单链VIP不拉黑整盘；跳项不覆盖首错候选；显式受阻盘被拒；退出清空 lastFailedAttempt", async () => {
    const simGuangya = new Storage115Simulator({
      packs: { gy_ok: { files: [{ path: "Movie.2026.mkv", sizeBytes: 4000 }] } },
      linkKinds: { gy_vip: "share", gy_rl1: "share", gy_rl2: "share", gy_ok: "share" },
    });
    const simQuark = new Storage115Simulator({
      packs: { qk_ok: { files: [{ path: "Movie.Quark.2026.mkv", sizeBytes: 4000 }] } },
      linkKinds: { qk_ok: "share" },
    });
    const driveGuangya = makeDrive({ storageId: "cs_guangya", provider: "guangya", label: "光鸭云盘", sim: simGuangya });
    const driveQuark = makeDrive({ storageId: "cs_quark", provider: "quark", label: "夸克网盘", sim: simQuark });

    const coordinator = new MultiDriveStorageV2({
      drives: [driveGuangya, driveQuark],
      target: {
        kind: "movie",
        categoryKey: "movies",
        title: "多盘细粒度测试",
        year: 2026,
        tmdbId: 3002,
        seasons: [1],
        workflowRunId: "run_vip_skip",
      },
      buildDriveAdapter: (d) =>
        d.storageId === "cs_guangya"
          ? wrapCustomTransfer(simGuangya, {
              gy_vip: async () => ({
                status: "failed",
                materializedFileIds: [],
                providerMessage: "该文件需升级 VIP 后转存",
              }),
              gy_rl1: async () => ({
                status: "failed",
                materializedFileIds: [],
                providerMessage: "当前账号触发风控限流",
              }),
            })
          : simQuark,
      resolveCandidate: (id) =>
        id.startsWith("gy")
          ? { url: `https://guangyapan.com/s/${id}` }
          : { url: `https://pan.quark.cn/s/${id}` },
    });

    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({
        results: {
          movie: [
            { id: "gy_vip", title: "光鸭VIP单链" },
            { id: "gy_ok", title: "光鸭正常链" },
            { id: "gy_rl1", title: "光鸭限流1" },
            { id: "gy_rl2", title: "光鸭限流2" },
            { id: "qk_ok", title: "夸克正常链" },
          ],
        },
      }),
      storage: coordinator,
      stagingDirectoryId: MULTI_DRIVE_MOVIE_HANDLE,
      targetMovieDirectoryId: MULTI_DRIVE_MOVIE_HANDLE,
      need: ["MOVIE"],
      transferFileFilter: { ...DEFAULT_TRANSFER_FILE_FILTER_CONFIG, movieMinSizeMb: 0 },
    });
    const snapId = (await sandbox.searchResources("movie")).snapshot!.id;

    // 1. 单链 VIP 失败后不会拉黑光鸭，紧接着的 gy_ok 依然能在光鸭成功转存
    const vipRes = await sandbox.transferUntilLanded({ candidateIds: ["gy_vip", "gy_ok"] });
    expect(vipRes.transferredCandidateId).toBe("gy_ok");
    expect(vipRes.systemicBlock).toBeUndefined();

    // 2. [gy_rl1, gy_rl2, qk_ok]：gy_rl1 拉黑光鸭，gy_rl2 被跳过但不覆盖首错，qk_ok 看到的回退源仍是 gy_rl1
    const fbRes = await sandbox.transferUntilLanded({ candidateIds: ["gy_rl1", "gy_rl2", "qk_ok"] });
    expect(fbRes.transferredCandidateId).toBe("qk_ok");
    expect(fbRes.fallbacks).toHaveLength(1);
    expect(fbRes.fallbacks?.[0]).toMatchObject({
      fromCandidateId: "gy_rl1",
      fromDrive: "光鸭云盘",
      toCandidateId: "qk_ok",
      toDrive: "夸克网盘",
      reason: "当前账号触发风控限流",
    });

    // 3. 低危13：显式传 storageId 指向已受阻的光鸭盘时被拦截
    await expect(
      sandbox.transferCandidate({ snapshotId: snapId, candidateId: "gy_ok", storageId: "cs_guangya" }),
    ).rejects.toThrow(/SANDBOX_DRIVE_BLOCKED/);

    // 4. 非成功退出清空 lastFailedAttempt，不串链到后续 transferCandidate
    const auditBefore = sandbox.auditTrail().filter((e) => e.type === "candidate_fallback").length;
    await sandbox.transferUntilLanded({ candidateIds: ["gy_rl2"] });
    await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "qk_ok" });
    const auditAfter = sandbox.auditTrail().filter((e) => e.type === "candidate_fallback").length;
    expect(auditAfter).toBe(auditBefore);
  });

  it("transferUntilLanded 失败但落盘遇 unverified_lag 时记失败并立即中断；transferCandidate 清理垃圾后同步过滤返回值", async () => {
    const sim = new Storage115Simulator({
      packs: {
        junk_cand: { files: [{ path: "垃圾.txt", sizeBytes: 128 }] },
      },
      linkKinds: { lag_failed: "share", next_cand: "share", junk_cand: "share" },
    });
    let nextCalled = false;
    const stagingDir = await sim.createDirectory({ name: "staging", parentId: "root" });
    const movieDir = stagingDir;
    const storage = wrapCustomTransfer(sim, {
      lag_failed: async () => ({
        status: "failed",
        materializedFileIds: ["delayed-real-id"],
        providerMessage: "quark async lag",
      }),
      next_cand: async () => {
        nextCalled = true;
        return { status: "succeeded", materializedFileIds: [] };
      },
    });
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({
        results: {
          movie: [
            { id: "lag_failed", title: "滞后候选" },
            { id: "next_cand", title: "下一顺位" },
            { id: "junk_cand", title: "垃圾候选" },
          ],
        },
      }),
      storage,
      stagingDirectoryId: stagingDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
    });
    const snapId = (await sandbox.searchResources("movie")).snapshot!.id;

    const lagRes = await sandbox.transferUntilLanded({ candidateIds: ["lag_failed", "next_cand"] });
    expect(lagRes.transferredCandidateId).toBeNull();
    expect(nextCalled).toBe(false);
    expect(lagRes.attempts).toHaveLength(1);
    expect(lagRes.attempts[0]).toMatchObject({ candidateId: "lag_failed", status: "failed" });
    expect(lagRes.attempts[0]?.providerMessage).toContain("回读滞后");
    expect(
      sandbox.auditTrail().some((e) => e.type === "candidate_attempt_failed" && e.message.includes("回读滞后")),
    ).toBe(true);

    const junkRes = await sandbox.transferCandidate({ snapshotId: snapId, candidateId: "junk_cand" });
    expect(junkRes.landingWarning).toContain("未检测到有效正片视频");
    expect(junkRes.staging).toEqual([]);
  });
});
