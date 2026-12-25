import { describe, expect, it, vi } from "vitest";
import type { ResourceSnapshot } from "./domain.js";
import type { ResourceProvider, ResourceSearchInput, SearchMediaContext } from "./ports.js";
import { CompositeResourceProvider } from "./composite-provider.js";
import { FallbackResourceProvider } from "./fallback-provider.js";
import { JevPrefilterProvider } from "./jev-prefilter-provider.js";
import { CandidateRegistry } from "./acquisition-v2/candidate-registry.js";
import { RealResourceProviderV2 } from "./acquisition-v2/real-provider-adapter.js";
import { PreparationService } from "./library/preparation.js";
import { createPreparationConsumer } from "./library/preparation-consumer.js";
import {
  validatePreparationDescriptor,
  type PostgresPreparationStore,
  type PreparationDescriptor,
  type PreparationJob,
  type PreparationResult,
} from "./library/preparation-store.js";

function makeSnapshot(id: string, keyword: string, title = "测试候选资源"): ResourceSnapshot {
  return {
    id,
    provider: "stub",
    keyword,
    createdAt: "2026-12-25T00:00:00.000Z",
    candidates: [
      {
        id: `${id}_c1`,
        snapshotId: id,
        index: 0,
        title,
        type: "115",
        source: "stub",
        providerPayload: { url: `https://115.com/s/${id}` },
      },
    ],
  };
}

const sampleContext: SearchMediaContext = {
  tmdbId: 9527,
  doubanId: "1234567",
  imdbId: "tt1234567",
  mediaType: "anime",
  title: "测试番剧",
  originalTitle: "Test Anime",
  aliases: ["别名甲", "别名乙"],
  year: 2025,
  seasonNumber: 2,
  seasons: [2],
  originCountries: ["JP"],
};

describe("mediaContext 透传链路", () => {
  it("CompositeResourceProvider 透传 mediaContext 且保持 snapshotId 幂等计算不变", async () => {
    const receivedA: ResourceSearchInput[] = [];
    const receivedB: ResourceSearchInput[] = [];
    const providerA: ResourceProvider = {
      search: async (input) => {
        receivedA.push(input);
        return makeSnapshot("snap-a", input.keyword);
      },
    };
    const providerB: ResourceProvider = {
      search: async (input) => {
        receivedB.push(input);
        return makeSnapshot("snap-b", input.keyword);
      },
    };
    const composite = new CompositeResourceProvider({
      providers: [
        { name: "source-a", provider: providerA },
        { name: "source-b", provider: providerB },
      ],
      now: () => "2026-12-25T00:00:00.000Z",
    });

    const withContext = await composite.search({
      keyword: "测试番剧",
      workflowRunId: "run-1",
      mediaContext: sampleContext,
    });
    const withoutContext = await composite.search({
      keyword: "测试番剧",
      workflowRunId: "run-1",
    });

    expect(receivedA[0]?.mediaContext).toEqual(sampleContext);
    expect(receivedB[0]?.mediaContext).toEqual(sampleContext);
    expect(receivedA[1]?.mediaContext).toBeUndefined();
    expect(withContext.id).toBe(withoutContext.id);
  });

  it("FallbackResourceProvider 在主源健康与回退场景下均透传 mediaContext", async () => {
    const primaryCalls: ResourceSearchInput[] = [];
    const secondaryCalls: ResourceSearchInput[] = [];
    let failPrimary = false;

    const fallback = new FallbackResourceProvider({
      primary: {
        name: "主源",
        provider: {
          search: async (input) => {
            primaryCalls.push(input);
            if (failPrimary) {
              throw new Error("ECONNREFUSED");
            }
            return { ...makeSnapshot("p1", input.keyword), candidates: [] };
          },
        },
      },
      secondary: {
        name: "备源",
        provider: {
          search: async (input) => {
            secondaryCalls.push(input);
            return makeSnapshot("s1", input.keyword);
          },
        },
      },
      fallbackOnEmpty: true,
    });

    const rescued = await fallback.search({
      keyword: "测试番剧",
      workflowRunId: "run-2",
      mediaContext: sampleContext,
    });
    expect(rescued.candidates).toHaveLength(1);
    expect(primaryCalls[0]?.mediaContext).toEqual(sampleContext);
    expect(secondaryCalls[0]?.mediaContext).toEqual(sampleContext);

    failPrimary = true;
    await fallback.search({
      keyword: "测试番剧",
      workflowRunId: "run-3",
      mediaContext: sampleContext,
    });
    expect(primaryCalls[1]?.mediaContext).toEqual(sampleContext);
    expect(secondaryCalls[1]?.mediaContext).toEqual(sampleContext);
  });

  it("JevPrefilterProvider 原样透传 mediaContext 至内层 provider", async () => {
    const innerInputs: ResourceSearchInput[] = [];
    const prefilter = new JevPrefilterProvider({
      inner: {
        search: async (input) => {
          innerInputs.push(input);
          return makeSnapshot("jev-raw", input.keyword, "测试番剧 S02");
        },
      },
      target: { kind: "tv", title: "测试番剧", aliases: ["Test Anime"], year: 2025 },
      judge: {
        judgeCandidates: async (input) => ({
          scores: Object.fromEntries(input.candidates.map((c) => [c.id, 0.95])),
          model: "test-jev",
        }),
      },
      log: () => {},
    });

    await prefilter.search({
      keyword: "测试番剧",
      workflowRunId: "run-jev",
      mediaContext: sampleContext,
    });

    expect(innerInputs).toHaveLength(1);
    expect(innerInputs[0]?.mediaContext).toEqual(sampleContext);
  });

  it("RealResourceProviderV2 支持可选透传 mediaContext 并向后兼容无上下文调用", async () => {
    const recorded: ResourceSearchInput[] = [];
    const inner: ResourceProvider = {
      search: async (input) => {
        recorded.push(input);
        return makeSnapshot("real-1", input.keyword);
      },
    };

    const withContext = new RealResourceProviderV2({
      provider: inner,
      registry: new CandidateRegistry(),
      workflowRunId: "run-v2-ctx",
      mediaContext: sampleContext,
    });
    await withContext.search("测试番剧");

    const legacy = new RealResourceProviderV2({
      provider: inner,
      registry: new CandidateRegistry(),
      workflowRunId: "run-v2-legacy",
    });
    await legacy.search("测试番剧");

    expect(recorded[0]).toEqual({
      keyword: "测试番剧",
      workflowRunId: "run-v2-ctx",
      mediaContext: sampleContext,
    });
    expect(recorded[1]).toEqual({
      keyword: "测试番剧",
      workflowRunId: "run-v2-legacy",
    });
    expect("mediaContext" in recorded[1]!).toBe(false);
  });

  it("PreparationService 携带完整 mediaContext 搜索并在目标扩展字段变更时判 stale", async () => {
    const job: PreparationJob = {
      accountId: "acct-1",
      connectedStorageId: "drive-1",
      workflowRunId: "run-prep-1",
      mediaType: "anime",
      tmdbId: 9527,
      title: "测试番剧",
      aliases: ["别名甲"],
      year: 2025,
      originalTitle: "Test Anime",
      seasons: [2],
      originCountries: ["JP"],
      searchConfigFingerprint: "fp-12345678",
      status: "running",
      attempts: 1,
      leaseId: "lease-1",
      leaseExpiresAt: "2026-12-25T01:00:00.000Z",
      createdAt: "2026-12-25T00:00:00.000Z",
      expiresAt: "2026-12-26T00:00:00.000Z",
      result: null,
    };

    const searchInputs: ResourceSearchInput[] = [];
    let committed: PreparationResult | undefined;
    let staleCount = 0;

    const store = {
      claim: async () => job,
      isLive: async () => true,
      heartbeat: async () => true,
      commit: async (_job: PreparationJob, result: PreparationResult) => {
        committed = result;
        return true;
      },
      stale: async () => {
        staleCount += 1;
        return true;
      },
      fail: async () => {
        throw new Error("不应进入 fail 分支");
      },
    } as unknown as PostgresPreparationStore;

    const service = new PreparationService({
      store,
      context: {
        refresh: async () => ({
          target: {
            title: "测试番剧",
            aliases: ["别名甲"],
            year: 2025,
            originalTitle: "Test Anime",
            seasons: [2],
            originCountries: ["JP"],
            searchConfigFingerprint: "fp-12345678",
          },
          resourceProvider: {
            search: async (input) => {
              searchInputs.push(input);
              return makeSnapshot("prep-snap", input.keyword);
            },
          },
          searchServiceKey: "pansou.local",
          searchLane: "pansou",
        }),
      },
    });

    expect(await service.tick(1)).toBe(1);
    expect(staleCount).toBe(0);
    expect(committed?.snapshots).toHaveLength(1);
    expect(searchInputs[0]).toEqual({
      keyword: "测试番剧",
      workflowRunId: "run-prep-1",
      mediaContext: {
        tmdbId: 9527,
        mediaType: "anime",
        title: "测试番剧",
        originalTitle: "Test Anime",
        aliases: ["别名甲"],
        year: 2025,
        seasons: [2],
        seasonNumber: 2,
        originCountries: ["JP"],
      },
    });

    // 若刷新后的 target 中 seasons 发生变化，应识别为 stale
    const staleService = new PreparationService({
      store,
      context: {
        refresh: async () => ({
          target: {
            title: "测试番剧",
            aliases: ["别名甲"],
            year: 2025,
            originalTitle: "Test Anime",
            seasons: [2, 3],
            originCountries: ["JP"],
            searchConfigFingerprint: "fp-12345678",
          },
          resourceProvider: {
            search: async () => makeSnapshot("unused", "测试番剧"),
          },
          searchServiceKey: "pansou.local",
          searchLane: "pansou",
        }),
      },
    });
    expect(await staleService.tick(1)).toBe(0);
    expect(staleCount).toBe(1);
  });

  it("createPreparationConsumer 在回退内层搜索时原样透传 mediaContext", async () => {
    const descriptor: PreparationDescriptor = {
      accountId: "acct-1",
      connectedStorageId: "drive-1",
      workflowRunId: "run-cons-1",
      mediaType: "tv",
      tmdbId: 1001,
      title: "测试剧集",
      aliases: [],
      year: 2024,
      seasons: [1],
      originCountries: ["US"],
      searchConfigFingerprint: "fp-12345678",
    };

    const innerSearch = vi.fn(async (input: ResourceSearchInput) => makeSnapshot("live", input.keyword));
    const consumer = createPreparationConsumer({
      descriptor,
      reader: { getReadyResult: async () => null },
      inner: { search: innerSearch },
    });

    await consumer.resourceProvider.search({
      keyword: "测试剧集",
      workflowRunId: "run-cons-1",
      mediaContext: sampleContext,
    });

    expect(innerSearch).toHaveBeenCalledOnce();
    expect(innerSearch).toHaveBeenCalledWith({
      keyword: "测试剧集",
      workflowRunId: "run-cons-1",
      mediaContext: sampleContext,
    });
  });

  it("validatePreparationDescriptor 校验新增扩展字段与 8192 字节上限并兼容旧格式", () => {
    const legacyDescriptor: PreparationDescriptor = {
      accountId: "acct-1",
      connectedStorageId: null,
      workflowRunId: "run-legacy",
      mediaType: "movie",
      tmdbId: 42,
      title: "老记录电影",
      aliases: [],
      year: 2020,
      searchConfigFingerprint: "fp-12345678",
    };
    expect(() => validatePreparationDescriptor(legacyDescriptor)).not.toThrow();

    const extendedDescriptor: PreparationDescriptor = {
      ...legacyDescriptor,
      mediaType: "tv",
      originalTitle: "Legacy Show",
      seasons: [0, 1, 2],
      originCountries: ["US", "GB"],
    };
    expect(() => validatePreparationDescriptor(extendedDescriptor)).not.toThrow();

    expect(() =>
      validatePreparationDescriptor({
        ...extendedDescriptor,
        seasons: [-1],
      }),
    ).toThrow("PREPARATION_DESCRIPTOR_INVALID");

    expect(() =>
      validatePreparationDescriptor({
        ...extendedDescriptor,
        originCountries: [""],
      }),
    ).toThrow("PREPARATION_DESCRIPTOR_INVALID");

    expect(() =>
      validatePreparationDescriptor({
        ...extendedDescriptor,
        title: "标".repeat(300),
        originalTitle: "原".repeat(300),
        aliases: Array.from({ length: 20 }, (_, idx) => `别名_${idx}_${"x".repeat(290)}`),
        seasons: Array.from({ length: 100 }, (_, idx) => idx),
        searchConfigFingerprint: "f".repeat(256),
      }),
    ).toThrow("PREPARATION_DESCRIPTOR_TOO_LARGE");
  });

  it("runTvAcquisitionV2 与 runMovieAcquisitionV2 将 mediaType、originalTitle 与 originCountries 传入编排器", async () => {
    vi.resetModules();
    const capturedCalls: Array<{ target: Record<string, unknown>; originCountries?: string[] | undefined }> = [];
    vi.doMock("./acquisition-v2/orchestrator.js", () => ({
      runAcquisitionV2: vi.fn(async (req: { target: Record<string, unknown>; originCountries?: string[] }) => {
        capturedCalls.push({ target: req.target, originCountries: req.originCountries });
        return {
          text: "",
          coverage: { obtained: [], coverageMet: true, subtitleFallback: false },
          outcome: { resourceSnapshots: [], decisions: [], transferAttempts: [] },
          auditEvents: [],
        };
      }),
    }));

    const { MockLanguageModelV3 } = await import("ai/test");
    const { runTvAcquisitionV2 } = await import("./acquisition-v2/run-tv-v2.js");
    const { runMovieAcquisitionV2 } = await import("./movie-workflow-v2.js");

    const stubModel = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: "text" as const, text: "done" }],
        finishReason: { unified: "stop" as const, raw: "stop" as const },
        usage: {
          inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: undefined, text: undefined, reasoning: undefined },
        },
        warnings: [],
      }),
    });

    const stubStorage = {
      listChildDirectories: async () => [{ id: "show_dir", name: "测试动画 (2025) {tmdb-9527}" }],
      createDirectory: async () => "dir_1",
      listVideoFiles: async () => [],
      listUnparsedVideoFiles: async () => [],
      renameFile: async () => {},
      transfer: async () => { throw new Error("unused"); },
      flattenDirectory: async () => ({ moved: [], removed: [] }),
      deleteFiles: async () => ({ deleted: [] }),
      removeDirectory: async () => ({ removed: true }),
      listTree: async () => [],
      listSubdirectories: async () => [],
      moveFiles: async () => ({ moved: [] }),
    };

    const stubProvider: ResourceProvider = {
      search: async ({ keyword }) => makeSnapshot("s", keyword),
    };

    await runTvAcquisitionV2({
      title: {
        id: "t_anime",
        tmdbId: 9527,
        type: "anime",
        title: "测试动画",
        originalTitle: "Test Anime JP",
        year: 2025,
        aliases: ["Test Anime"],
        originCountries: ["JP"],
      },
      mode: "type2",
      seasons: [{ seasonNumber: 1, totalEpisodes: 12, latestAiredEpisode: 12, qualityPreference: "1080p" }],
      categoryParentId: "anime_root",
      resourceProvider: stubProvider,
      storage: stubStorage,
      model: stubModel,
      workflowRunId: "run_tv_1",
    });

    await runMovieAcquisitionV2({
      title: {
        id: "t_movie",
        tmdbId: 10086,
        type: "movie",
        title: "测试电影",
        originalTitle: "Test Movie EN",
        year: 2024,
        aliases: ["TM"],
        originCountries: ["US"],
      },
      resourceProvider: stubProvider,
      storage: stubStorage,
      model: stubModel,
      workflowRunId: "run_movie_1",
      moviesParentDirectoryId: "movies_root",
    });

    vi.doUnmock("./acquisition-v2/orchestrator.js");
    vi.resetModules();

    expect(capturedCalls).toHaveLength(2);
    expect(capturedCalls[0]?.target).toMatchObject({
      kind: "tv",
      mediaType: "anime",
      originalTitle: "Test Anime JP",
      tmdbId: 9527,
    });
    expect(capturedCalls[0]?.originCountries).toEqual(["JP"]);

    expect(capturedCalls[1]?.target).toMatchObject({
      kind: "movie",
      mediaType: "movie",
      originalTitle: "Test Movie EN",
      tmdbId: 10086,
    });
    expect(capturedCalls[1]?.originCountries).toEqual(["US"]);
  });
});
