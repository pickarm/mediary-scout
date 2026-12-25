import { describe, expect, it } from "vitest";
import {
  DEFAULT_TRANSFER_EXCLUDE_KEYWORDS,
  DEFAULT_TRANSFER_FILE_FILTER_CONFIG,
  normalizeTransferFileFilterConfig,
  parseTransferFileFilterSetting,
} from "../transfer-filter-config.js";
import { evaluateTransferFileFilter } from "./transfer-file-filter.js";
import { TaskSandbox } from "./sandbox.js";
import { FakeResourceProviderV2 } from "./fake-provider.js";
import { Storage115Simulator, type SimTreeFile, type StorageV2 } from "./storage-115-simulator.js";

const MB = 1024 * 1024;

function makeFile(overrides: Partial<SimTreeFile> & { id: string; path: string }): SimTreeFile {
  return {
    sizeBytes: 800 * MB,
    isVideo: true,
    isSubtitle: false,
    ...overrides,
  };
}

describe("transfer-filter-config — 纯配置归一化与解析", () => {
  it("提供预期默认值", () => {
    expect(DEFAULT_TRANSFER_EXCLUDE_KEYWORDS).toEqual([
      "预告",
      "Trailer",
      "Teaser",
      "Sample",
      "PV",
      "CM",
    ]);
    expect(DEFAULT_TRANSFER_FILE_FILTER_CONFIG).toEqual({
      movieMinSizeMb: 500,
      episodeMinSizeMb: 0,
      episodeMaxSizeMb: 0,
      excludeKeywords: ["预告", "Trailer", "Teaser", "Sample", "PV", "CM"],
    });
  });

  it("支持归一化非法字段、字符串数字及显式清空排除词", () => {
    expect(normalizeTransferFileFilterConfig(null)).toEqual(DEFAULT_TRANSFER_FILE_FILTER_CONFIG);
    expect(
      normalizeTransferFileFilterConfig({
        movieMinSizeMb: -10,
        episodeMinSizeMb: "120",
        episodeMaxSizeMb: "invalid",
        excludeKeywords: [],
      }),
    ).toEqual({
      movieMinSizeMb: 500,
      episodeMinSizeMb: 120,
      episodeMaxSizeMb: 0,
      excludeKeywords: [],
    });

    expect(
      normalizeTransferFileFilterConfig({
        excludeKeywords: [" PV ", "pv", "预告", "", "Trailer"],
      }).excludeKeywords,
    ).toEqual(["PV", "预告", "Trailer"]);
  });

  it("安全解析配置字符串并对损坏 JSON 优雅降级", () => {
    expect(parseTransferFileFilterSetting(undefined)).toEqual(DEFAULT_TRANSFER_FILE_FILTER_CONFIG);
    expect(parseTransferFileFilterSetting("{not-json")).toEqual(DEFAULT_TRANSFER_FILE_FILTER_CONFIG);
    expect(
      parseTransferFileFilterSetting(
        JSON.stringify({ movieMinSizeMb: 800, episodeMinSizeMb: 50, episodeMaxSizeMb: 4096 }),
      ),
    ).toEqual({
      movieMinSizeMb: 800,
      episodeMinSizeMb: 50,
      episodeMaxSizeMb: 4096,
      excludeKeywords: ["预告", "Trailer", "Teaser", "Sample", "PV", "CM"],
    });
  });
});

describe("evaluateTransferFileFilter — 规则判定与边界保护", () => {
  it("仅检测非零视频文件，忽略字幕、图片与 0 字节视频", () => {
    const files: SimTreeFile[] = [
      makeFile({ id: "sub1", path: "Trailer/电影.zh.ass", sizeBytes: 1024, isVideo: false, isSubtitle: true }),
      makeFile({ id: "img1", path: "Sample/cover.jpg", sizeBytes: 2048, isVideo: false, isSubtitle: false }),
      makeFile({ id: "zero", path: "empty.mkv", sizeBytes: 0, isVideo: true }),
      makeFile({ id: "main", path: "Movie.2024.mkv", sizeBytes: 900 * MB, isVideo: true }),
    ];

    const result = evaluateTransferFileFilter(files, "movie", DEFAULT_TRANSFER_FILE_FILTER_CONFIG);
    expect(result.keptVideos.map((f) => f.id)).toEqual(["main"]);
    expect(result.filteredVideos).toEqual([]);
    expect(result.allVideosFilteredOut).toBe(false);
  });

  it("中英文排除词准确命中且不误伤 Avatar / Example / PCM 等正常片名", () => {
    const files: SimTreeFile[] = [
      makeFile({ id: "ok_avatar", path: "Avatar.2009.2160p.mkv", sizeBytes: 1200 * MB }),
      makeFile({ id: "ok_example", path: "Example.Movie.2024.mkv", sizeBytes: 900 * MB }),
      makeFile({ id: "ok_pcm", path: "Concert.PCM.Audio.mkv", sizeBytes: 900 * MB }),
      makeFile({ id: "ok_pvc", path: "PVC.Figure.Story.2024.mkv", sizeBytes: 900 * MB }),
      makeFile({ id: "ok_acm", path: "ACM.Documentary.2024.mkv", sizeBytes: 900 * MB }),
      makeFile({ id: "ok_cmct", path: "Movie.2024.1080p.CMCT.mkv", sizeBytes: 900 * MB }),
      makeFile({ id: "ok_teaser_word", path: "The.Teasered.Truth.mkv", sizeBytes: 900 * MB }),
      makeFile({ id: "bad_cn", path: "阿凡达-先导预告片.mp4", sizeBytes: 700 * MB }),
      makeFile({ id: "bad_trailer", path: "Movie.2024.Trailer1.mp4", sizeBytes: 700 * MB }),
      makeFile({ id: "bad_trailers", path: "Movie.2024.Trailers.mp4", sizeBytes: 700 * MB }),
      makeFile({ id: "bad_sample", path: "Release/Sample/movie-sample.mkv", sizeBytes: 700 * MB }),
      makeFile({ id: "bad_samples", path: "Release/Samples/clip.mkv", sizeBytes: 700 * MB }),
      makeFile({ id: "bad_pv", path: "Anime/PV01.mkv", sizeBytes: 700 * MB }),
      makeFile({ id: "bad_pvs", path: "Anime/PVs/01.mkv", sizeBytes: 700 * MB }),
      makeFile({ id: "bad_cm", path: "Anime/[CM]宣传片.mp4", sizeBytes: 700 * MB }),
      makeFile({ id: "bad_cms", path: "Anime/CMs.mp4", sizeBytes: 700 * MB }),
      makeFile({ id: "bad_teaser", path: "Teaser/clip.mp4", sizeBytes: 700 * MB }),
      makeFile({ id: "bad_teasers", path: "Movie.Teasers.2024.mp4", sizeBytes: 700 * MB }),
    ];

    const result = evaluateTransferFileFilter(files, "movie", DEFAULT_TRANSFER_FILE_FILTER_CONFIG);
    expect(result.keptVideos.map((f) => f.id)).toEqual([
      "ok_avatar",
      "ok_example",
      "ok_pcm",
      "ok_pvc",
      "ok_acm",
      "ok_cmct",
      "ok_teaser_word",
    ]);
    expect(result.filteredVideos.map((f) => f.file.id)).toEqual([
      "bad_cn",
      "bad_trailer",
      "bad_trailers",
      "bad_sample",
      "bad_samples",
      "bad_pv",
      "bad_pvs",
      "bad_cm",
      "bad_cms",
      "bad_teaser",
      "bad_teasers",
    ]);
    expect(result.allVideosFilteredOut).toBe(false);
  });

  it("按电影下限与剧集上下限正确拦截", () => {
    const movieFiles: SimTreeFile[] = [
      makeFile({ id: "m_small", path: "Movie.120MB.mp4", sizeBytes: 120 * MB }),
      makeFile({ id: "m_ok", path: "Movie.600MB.mkv", sizeBytes: 600 * MB }),
    ];
    const movieEval = evaluateTransferFileFilter(movieFiles, "movie", DEFAULT_TRANSFER_FILE_FILTER_CONFIG);
    expect(movieEval.keptVideos.map((f) => f.id)).toEqual(["m_ok"]);
    expect(movieEval.filteredVideos.map((f) => f.file.id)).toEqual(["m_small"]);

    const tvFiles: SimTreeFile[] = [
      makeFile({ id: "e_too_small", path: "Show.E01.mp4", sizeBytes: 50 * MB }),
      makeFile({ id: "e_ok", path: "Show.E02.mkv", sizeBytes: 450 * MB }),
      makeFile({ id: "e_too_large", path: "Show.E03.remux.mkv", sizeBytes: 2500 * MB }),
    ];
    const tvEval = evaluateTransferFileFilter(tvFiles, "tv", {
      movieMinSizeMb: 500,
      episodeMinSizeMb: 100,
      episodeMaxSizeMb: 2000,
      excludeKeywords: [...DEFAULT_TRANSFER_EXCLUDE_KEYWORDS],
    });
    expect(tvEval.keptVideos.map((f) => f.id)).toEqual(["e_ok"]);
    expect(tvEval.filteredVideos.map((f) => f.file.id)).toEqual(["e_too_small", "e_too_large"]);
  });
});

describe("TaskSandbox 硬过滤集成 — 拦截、清理、回退与防漏", () => {
  it("电影 < 500MB 整包拦截：默认配置生效、清理伴随字幕封面、不记 materialized 且释放链接", async () => {
    const provider = new FakeResourceProviderV2({
      results: {
        film: [
          { id: "fake_small", title: "某电影 4K 假包" },
          { id: "real_film", title: "某电影 4K 真包" },
        ],
      },
    });
    const storage = new Storage115Simulator({
      packs: {
        fake_small: {
          files: [
            { path: "Fake/Movie.120MB.mp4", sizeBytes: 120 * MB },
            { path: "Fake/Movie.zh.ass", sizeBytes: 4096 },
            { path: "Fake/poster.jpg", sizeBytes: 8192 },
          ],
        },
        real_film: {
          files: [{ path: "Real/Movie.2024.mkv", sizeBytes: 900 * MB }],
        },
      },
    });
    const movieDir = await storage.createDirectory({ name: "Movie (2024)", parentId: "root" });
    // 不传 transferFileFilter，验证默认 500MB 保护生效；同一 linkOf 校验 releaseLink 释放
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
      linkOf: () => "share:same-link",
    });

    const search = await sandbox.searchResources("film");
    const first = await sandbox.transferCandidate({
      snapshotId: search.snapshot!.id,
      candidateId: "fake_small",
    });

    expect(first.landingWarning).toContain("硬过滤");
    expect(first.landingWarning).toContain("120.0 MB");
    expect(first.staging).toEqual([]);
    expect(sandbox.materializedFate("fake_small")).toEqual({ kept: 0, thrownAway: 0 });
    await expect(sandbox.markObtained({ codes: ["MOVIE"] })).resolves.toBeDefined();

    // 重新建一个无 need 满足干扰的沙箱验证 releaseLink：被拦截后同 link 另一个候选可继续尝试
    const sandbox2 = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
      linkOf: () => "share:same-link",
    });
    const s2 = await sandbox2.searchResources("film");
    await sandbox2.transferCandidate({ snapshotId: s2.snapshot!.id, candidateId: "fake_small" });
    const second = await sandbox2.transferCandidate({
      snapshotId: s2.snapshot!.id,
      candidateId: "real_film",
    });
    expect(second.landingWarning).toBeUndefined();
    expect(second.staging.map((f) => f.path)).toEqual(["Real/Movie.2024.mkv"]);
    expect(sandbox2.materializedFate("real_film")).toEqual({ kept: 1, thrownAway: 0 });
  });

  it("transferUntilLanded 对单候选、末条候选均无条件硬过滤，并能自动回退至下一合规候选", async () => {
    const provider = new FakeResourceProviderV2({
      results: {
        film: [
          { id: "only_trailer", title: "只有预告片" },
          { id: "small_fake", title: "120MB 假文件" },
          { id: "valid_main", title: "正片 2GB" },
        ],
      },
    });
    const storage = new Storage115Simulator({
      packs: {
        only_trailer: {
          files: [
            { path: "Pack1/Movie.Trailer.mp4", sizeBytes: 800 * MB },
            { path: "Pack1/Movie.srt", sizeBytes: 1024 },
          ],
        },
        small_fake: {
          files: [{ path: "Pack2/Movie.120MB.mp4", sizeBytes: 120 * MB }],
        },
        valid_main: {
          files: [{ path: "Pack3/Movie.2024.mkv", sizeBytes: 2048 * MB }],
        },
      },
      linkKinds: {
        only_trailer: "share",
        small_fake: "share",
        valid_main: "share",
      },
    });

    // 1. 单候选（仅有 1 条且命中预告片排除词）→ 必须无条件拦截并清理
    const dir1 = await storage.createDirectory({ name: "Movie1 (2024)", parentId: "root" });
    const singleSandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: dir1,
      targetMovieDirectoryId: dir1,
      need: ["MOVIE"],
    });
    await singleSandbox.searchResources("film");
    const singleRes = await singleSandbox.transferUntilLanded({ candidateIds: ["only_trailer"] });
    expect(singleRes.transferredCandidateId).toBeNull();
    expect(singleRes.attempts).toHaveLength(1);
    expect(singleRes.attempts[0]!.status).toBe("failed");
    expect(singleRes.attempts[0]!.providerMessage).toContain("Trailer");
    expect(singleRes.landed).toEqual([]);

    // 2. 多候选先遇预告片再遇小文件，自动回退到最后一条合规正片
    const dir2 = await storage.createDirectory({ name: "Movie2 (2024)", parentId: "root" });
    const multiSandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: dir2,
      targetMovieDirectoryId: dir2,
      need: ["MOVIE"],
    });
    await multiSandbox.searchResources("film");
    const multiRes = await multiSandbox.transferUntilLanded({
      candidateIds: ["only_trailer", "small_fake", "valid_main"],
    });
    expect(multiRes.transferredCandidateId).toBe("valid_main");
    expect(multiRes.attempts.map((a) => a.status)).toEqual(["failed", "failed", "succeeded"]);
    expect(multiRes.landed.map((f) => f.path)).toEqual(["Pack3/Movie.2024.mkv"]);

    // 3. 末条候选也不合格（如最后一条是 120MB 小文件）→ 无条件拦截
    const dir3 = await storage.createDirectory({ name: "Movie3 (2024)", parentId: "root" });
    const lastBadSandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: dir3,
      targetMovieDirectoryId: dir3,
      need: ["MOVIE"],
    });
    await lastBadSandbox.searchResources("film");
    const lastBadRes = await lastBadSandbox.transferUntilLanded({
      candidateIds: ["only_trailer", "small_fake"],
    });
    expect(lastBadRes.transferredCandidateId).toBeNull();
    expect(lastBadRes.attempts.map((a) => a.status)).toEqual(["failed", "failed"]);
    expect(lastBadRes.landed).toEqual([]);
  });

  it("transferUntilLanded 单候选回读滞后（listTree 返回空）时不放行、记失败并阻断", async () => {
    const provider = new FakeResourceProviderV2({
      results: {
        film: [{ id: "lag_only", title: "单候选回读滞后电影" }],
      },
    });
    const sim = new Storage115Simulator({
      packs: {},
      linkKinds: { lag_only: "share" },
    });
    const movieDir = await sim.createDirectory({ name: "LagMovie (2025)", parentId: "root" });
    const storage: StorageV2 = {
      createDirectory: (i) => sim.createDirectory(i),
      transferCandidate: async () => ({
        status: "succeeded",
        materializedFileIds: ["lag-file-1"],
      }),
      transferSubtitleUrls: (i) => sim.transferSubtitleUrls(i),
      candidateLinkKind: () => "share",
      listTree: async () => [],
      listSubdirectories: (i) => sim.listSubdirectories(i),
      moveFiles: (i) => sim.moveFiles(i),
      renameFile: (i) => sim.renameFile(i),
      deleteFiles: (i) => sim.deleteFiles(i),
      removeDirectory: (i) => sim.removeDirectory(i),
    };
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
      replace: {
        requestedEpisodes: ["MOVIE"],
        hasMessages: true,
        untaggedMessages: 0,
        onReject: async () => undefined,
        onReport: async () => undefined,
      },
    });
    await sandbox.captureProtectedFiles();
    await sandbox.searchResources("film");

    const res = await sandbox.transferUntilLanded({ candidateIds: ["lag_only"] });
    expect(res.transferredCandidateId).toBeNull();
    expect(res.attempts).toHaveLength(1);
    expect(res.attempts[0]?.status).toBe("failed");
    expect(res.attempts[0]?.providerMessage).toContain("回读滞后");
    await expect(sandbox.markObtained({ codes: ["MOVIE"] })).rejects.toThrow(
      /SANDBOX_REPLACEMENT_NOT_LANDED/,
    );
  });

  it("混合包（正片 + 预告片）只保留正片与字幕并清理预告片", async () => {
    const provider = new FakeResourceProviderV2({
      results: {
        film: [{ id: "mixed_movie", title: "电影含预告片包" }],
        show: [{ id: "mixed_tv", title: "番剧含PV包" }],
      },
    });
    const storage = new Storage115Simulator({
      packs: {
        mixed_movie: {
          files: [
            { path: "Release/Movie.2024.mkv", sizeBytes: 1500 * MB },
            { path: "Release/Movie.Trailer.mp4", sizeBytes: 80 * MB },
            { path: "Release/Movie.zh.ass", sizeBytes: 4096 },
          ],
        },
        mixed_tv: {
          files: [
            { path: "Anime/Show - 01.mkv", sizeBytes: 400 * MB },
            { path: "Anime/Show - PV01.mp4", sizeBytes: 50 * MB },
            { path: "Anime/Show - 01.ass", sizeBytes: 2048 },
          ],
        },
      },
      linkKinds: { mixed_movie: "share" },
    });

    // 电影混合包（transferUntilLanded）
    const movieDir = await storage.createDirectory({ name: "MixedMovie (2024)", parentId: "root" });
    const movieSandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
    });
    await movieSandbox.searchResources("film");
    const movieRes = await movieSandbox.transferUntilLanded({ candidateIds: ["mixed_movie"] });
    expect(movieRes.transferredCandidateId).toBe("mixed_movie");
    expect(movieRes.landed.map((f) => f.path).sort()).toEqual([
      "Release/Movie.2024.mkv",
      "Release/Movie.zh.ass",
    ]);
    expect(movieSandbox.materializedFate("mixed_movie")).toEqual({ kept: 2, thrownAway: 0 });

    // 剧集混合包（transferCandidate + episodeMinSizeMb / episodeMaxSizeMb）
    const staging = await storage.createDirectory({ name: "staging", parentId: "root" });
    const season1 = await storage.createDirectory({ name: "Season 1", parentId: "root" });
    const tvSandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: staging,
      targetSeasonDirectoryIds: { 1: season1 },
      need: ["S01E01"],
      transferFileFilter: {
        movieMinSizeMb: 500,
        episodeMinSizeMb: 100,
        episodeMaxSizeMb: 1000,
        excludeKeywords: ["PV", "预告"],
      },
    });
    const tvSearch = await tvSandbox.searchResources("show");
    const tvRes = await tvSandbox.transferCandidate({
      snapshotId: tvSearch.snapshot!.id,
      candidateId: "mixed_tv",
    });
    expect(tvRes.landingWarning).toBeUndefined();
    expect(tvRes.staging.map((f) => f.path).sort()).toEqual([
      "Anime/Show - 01.ass",
      "Anime/Show - 01.mkv",
    ]);
  });

  it("moveToSeason 拒绝移入被过滤文件，flattenMovie 不提级被过滤文件且不误删含保留正片/受保护文件的目录", async () => {
    const provider = new FakeResourceProviderV2({
      results: {
        show: [{ id: "tv_pack", title: "TV 包" }],
        film: [{ id: "movie_pack", title: "Movie 包" }],
      },
    });
    const storage = new Storage115Simulator({
      packs: {
        tv_pack: {
          files: [
            { path: "Pack/Ep01.mkv", sizeBytes: 400 * MB },
            { path: "Pack/Ep01-预告.mp4", sizeBytes: 300 * MB },
          ],
        },
        movie_pack: {
          files: [
            { path: "Wrapper/Main.mkv", sizeBytes: 1200 * MB },
            { path: "Wrapper/Sample.mp4", sizeBytes: 700 * MB },
          ],
        },
      },
    });

    // 模拟清理阶段 deleteFiles 失败，使被过滤文件仍残留在暂存区
    const originalDeleteFiles = storage.deleteFiles.bind(storage);
    storage.deleteFiles = async () => {
      throw new Error("SIM_DELETE_FAIL");
    };

    const staging = await storage.createDirectory({ name: "staging", parentId: "root" });
    const season1 = await storage.createDirectory({ name: "Season 1", parentId: "root" });
    const tvSandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: staging,
      targetSeasonDirectoryIds: { 1: season1 },
      need: ["S01E01"],
    });
    const tvSearch = await tvSandbox.searchResources("show");
    const tvRes = await tvSandbox.transferCandidate({
      snapshotId: tvSearch.snapshot!.id,
      candidateId: "tv_pack",
    });
    const filteredTvFile = tvRes.staging.find((f) => f.path.includes("预告"))!;
    expect(filteredTvFile).toBeDefined();

    // moveToSeason 必须直接拒绝含被过滤文件的请求
    await expect(
      tvSandbox.moveToSeason({ moves: [{ season: 1, fileIds: [filteredTvFile.id] }] }),
    ).rejects.toThrow(/SANDBOX_FILES_FILTERED_OUT/);

    // 电影 flattenMovie：即使残留未删，也不得提级被过滤文件；
    // 同时构造 moveFiles 部分失败的场景：若保留正片未移出，绝不能删除包含保留正片的包装目录
    const movieDir = await storage.createDirectory({ name: "Movie (2024)", parentId: "root" });
    const movieSandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
    });
    const movieSearch = await movieSandbox.searchResources("film");
    await movieSandbox.transferCandidate({
      snapshotId: movieSearch.snapshot!.id,
      candidateId: "movie_pack",
    });

    // 模拟正片 moveFiles 失败，验证 flattenMovie 不会删掉含正片的 Wrapper 目录
    const originalMoveFiles = storage.moveFiles.bind(storage);
    storage.moveFiles = async () => ({ moved: [] });
    await expect(movieSandbox.flattenMovie()).rejects.toThrow(/FLATTEN_NOT_DONE/);
    const dirsStillExist = await movieSandbox.inspectStagingDirs();
    expect(dirsStillExist.map((d) => d.path)).toEqual(["Wrapper"]);

    // 恢复 moveFiles 与 deleteFiles，验证 flattenMovie 仅提级正片而不提级被过滤的 Sample.mp4
    storage.moveFiles = originalMoveFiles;
    storage.deleteFiles = originalDeleteFiles;
    const flattened = await movieSandbox.flattenMovie();
    expect(flattened.movie.map((f) => f.path)).toEqual(["Main.mkv"]);
    expect(await movieSandbox.inspectStagingDirs()).toEqual([]);
  });

  it("replace 场景下 protectedFiles 中的既有旧文件（即便小体积或含排除词）绝不会被清理误删", async () => {
    const provider = new FakeResourceProviderV2({
      results: {
        film: [{ id: "bad_new", title: "新候选只有预告片" }],
      },
    });
    const storage = new Storage115Simulator({
      packs: {
        old_film: {
          files: [{ path: "Old.Sample.2020.mkv", sizeBytes: 100 * MB }],
        },
        bad_new: {
          files: [
            { path: "New/Trailer.mp4", sizeBytes: 50 * MB },
            { path: "New/Trailer.srt", sizeBytes: 1024 },
          ],
        },
      },
    });
    const movieDir = await storage.createDirectory({ name: "Movie (2020)", parentId: "root" });
    await storage.transferCandidate({ candidateId: "old_film", intoDirectoryId: movieDir });
    const oldFile = (await storage.listTree({ directoryId: movieDir }))[0]!;

    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
      replace: {
        requestedEpisodes: ["MOVIE"],
        hasMessages: true,
        untaggedMessages: 0,
        onReject: async () => undefined,
        onReport: async () => undefined,
      },
    });
    await sandbox.captureProtectedFiles();
    await sandbox.rejectCurrentSource({
      rejections: [{ episode: "MOVIE", fileIds: [oldFile.id] }],
      reason: "画质差",
    });

    const search = await sandbox.searchResources("film");
    const transferRes = await sandbox.transferCandidate({
      snapshotId: search.snapshot!.id,
      candidateId: "bad_new",
    });

    expect(transferRes.landingWarning).toContain("硬过滤");
    // 新转存的预告片与字幕被清理，但受保护的旧文件依然完好无损
    expect(transferRes.staging.map((f) => f.id)).toEqual([oldFile.id]);
  });
});
