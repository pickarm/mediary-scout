import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_COMMUNITY_UNLOCK_BUDGET,
  type CommunityUnlockBudgetConfig,
} from "../src/community/types.js";
import {
  COMMUNITY_UNLOCK_PENDING_LEASE_MS,
  InMemoryCommunityUnlockStore,
} from "../src/community/unlock-cache-store.js";
import { CandidateRegistry } from "../src/acquisition-v2/candidate-registry.js";
import {
  createCandidateResolver,
  resolveCandidateForTransfer,
  type CommunityUnlockRequest,
  type CommunityUnlockResult,
  type CommunityUnlocker,
} from "../src/acquisition-v2/candidate-resolver.js";
import { COMMUNITY_DEAD_LINK_TTL_MS } from "../src/acquisition-v2/dead-links.js";
import {
  MULTI_DRIVE_MOVIE_HANDLE,
  MultiDriveStorageV2,
} from "../src/acquisition-v2/multi-drive-storage.js";
import { RealResourceProviderV2 } from "../src/acquisition-v2/real-provider-adapter.js";
import { RealStorageV2 } from "../src/acquisition-v2/real-storage-adapter.js";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import type { LanguageModel } from "ai";
import type { ResourceCandidate, ResourceSnapshot } from "../src/domain.js";
import { InMemoryWorkflowRepository } from "../src/index.js";
import { resolveWorkerDeps } from "../src/worker.js";
import type {
  AcquisitionDriveContext,
  ResourceProvider,
  StorageExecutor,
} from "../src/ports.js";
import { DEFAULT_TRANSFER_FILE_FILTER_CONFIG } from "../src/transfer-filter-config.js";

function makeCandidate(overrides: Partial<ResourceCandidate> = {}): ResourceCandidate {
  return {
    id: "cand_real_1",
    snapshotId: "snap_real_1",
    index: 3,
    title: "沙丘2 (2024) 4K HDR",
    type: "manual",
    source: "hdhive",
    providerPayload: {
      communitySource: "hdhive",
      communitySlug: "slug_dune2",
      unlockRef: "ref_dune2",
      requiresUnlock: true,
      unlockCost: 5,
      driveBrandHint: "115",
      url: "",
    },
    ...overrides,
  };
}

function makeMockExecutor(options: {
  onTransfer?: (candidate: ResourceCandidate, directoryId: string) => Promise<{
    status: "succeeded" | "failed" | "no_target_change";
    providerMessage?: string;
    files?: Array<{ id: string; name: string; sizeBytes: number }>;
  }>;
} = {}): StorageExecutor {
  const dirs = new Map<string, { name: string; parentId: string }>([
    ["root", { name: "root", parentId: "" }],
  ]);
  const filesByDir = new Map<string, Array<{ id: string; name: string; sizeBytes: number }>>();
  let seq = 0;

  return {
    createDirectory: async ({ name, parentId }) => {
      seq += 1;
      const id = `dir_${seq}`;
      dirs.set(id, { name, parentId });
      return id;
    },
    listChildDirectories: async (parentId) =>
      [...dirs.entries()]
        .filter(([, d]) => d.parentId === parentId)
        .map(([id, d]) => ({ id, name: d.name })),
    listVideoFiles: async (dirId) =>
      (filesByDir.get(dirId) ?? []).map((f) => ({
        id: f.id,
        storageDirectoryId: dirId,
        name: f.name,
        sizeBytes: f.sizeBytes,
        episodeCode: null,
        providerFileId: f.id,
      })),
    listUnparsedVideoFiles: async () => [],
    renameFile: async () => {},
    transfer: async ({ workflowRunId, directoryId, candidate }) => {
      if (options.onTransfer) {
        const res = await options.onTransfer(candidate, directoryId);
        const files = res.files ?? [];
        if (files.length > 0) {
          const existing = filesByDir.get(directoryId) ?? [];
          filesByDir.set(directoryId, [...existing, ...files]);
        }
        return {
          id: `t_${seq + 1}`,
          workflowRunId,
          candidateId: candidate.id,
          status: res.status,
          providerMessage: res.providerMessage ?? "",
          materializedFileIds: files.map((f) => f.id),
        };
      }
      seq += 1;
      const fid = `file_${seq}`;
      const existing = filesByDir.get(directoryId) ?? [];
      filesByDir.set(directoryId, [
        ...existing,
        { id: fid, name: "Dune.Part.Two.2024.2160p.mkv", sizeBytes: 4_000_000_000 },
      ]);
      return {
        id: `t_${seq}`,
        workflowRunId,
        candidateId: candidate.id,
        status: "succeeded",
        providerMessage: "",
        materializedFileIds: [fid],
      };
    },
    flattenDirectory: async () => ({ moved: [], removed: [] }),
    deleteFiles: async ({ fileIds }) => ({ deleted: fileIds }),
    removeDirectory: async () => ({ removed: true }),
    listTree: async ({ directoryId }) =>
      (filesByDir.get(directoryId) ?? []).map((f) => ({
        providerFileId: f.id,
        path: f.name,
        sizeBytes: f.sizeBytes,
      })),
    listSubdirectories: async () => [],
    moveFiles: async ({ fileIds }) => ({ moved: fileIds }),
  };
}

describe("candidate-resolver — 社区延迟取链与按需解锁闸门", () => {
  const originalRehearsal = process.env.MEDIA_TRACK_REHEARSAL;

  afterEach(() => {
    if (originalRehearsal === undefined) {
      delete process.env.MEDIA_TRACK_REHEARSAL;
    } else {
      process.env.MEDIA_TRACK_REHEARSAL = originalRehearsal;
    }
  });

  it("非延迟取链且 url 非空的直链候选 O(1) 原样放行，不触达解锁器与账本", async () => {
    const unlockStore = new InMemoryCommunityUnlockStore();
    const unlockSpy = vi.fn<CommunityUnlocker["unlock"]>();
    const directCandidate: ResourceCandidate = {
      id: "pansou_cand_1",
      snapshotId: "snap_1",
      index: 0,
      title: "沙丘2 PanSou 直链",
      type: "115",
      source: "pansou",
      providerPayload: {
        url: "https://115.com/s/sww96353nl6?password=abcd",
      },
    };

    const result = await resolveCandidateForTransfer({
      candidate: directCandidate,
      context: {
        accountId: "acct_1",
        tmdbId: 693134,
        mediaType: "movie",
        title: "沙丘2",
        unlockStore,
        unlocker: { unlock: unlockSpy },
        budget: DEFAULT_COMMUNITY_UNLOCK_BUDGET,
      },
    });

    expect(result).toEqual({ kind: "ready", candidate: directCandidate });
    expect(unlockSpy).not.toHaveBeenCalled();
    expect(unlockStore.records.size).toBe(0);
  });

  it("默认关闭自动积分解锁（autoUnlockEnabled=false）时拦截付费候选，免费延迟取链正常放行", async () => {
    const unlockStore = new InMemoryCommunityUnlockStore();
    const unlockSpy = vi.fn<CommunityUnlocker["unlock"]>(async (req) => ({
      ok: true,
      url: `https://115.com/s/${req.slug}`,
      driveBrand: "115",
    }));

    const paidCandidate = makeCandidate({
      providerPayload: {
        communitySource: "juying",
        communitySlug: "res_paid_1",
        unlockRef: "res_paid_1",
        requiresUnlock: true,
        unlockCost: 3,
        url: "",
      },
    });
    const freeCandidate = makeCandidate({
      id: "cand_free_1",
      providerPayload: {
        communitySource: "juying",
        communitySlug: "res_free_1",
        unlockRef: "res_free_1",
        requiresUnlock: true,
        unlockCost: 0,
        url: "",
      },
    });

    const paidResult = await resolveCandidateForTransfer({
      candidate: paidCandidate,
      context: {
        accountId: "acct_1",
        tmdbId: 693134,
        mediaType: "movie",
        title: "沙丘2",
        unlockStore,
        unlocker: { unlock: unlockSpy },
        budget: DEFAULT_COMMUNITY_UNLOCK_BUDGET,
      },
    });

    expect(paidResult).toMatchObject({
      kind: "blocked",
      code: "COMMUNITY_UNLOCK_DISABLED",
      retryable: false,
    });
    expect(unlockSpy).not.toHaveBeenCalled();

    const freeResult = await resolveCandidateForTransfer({
      candidate: freeCandidate,
      context: {
        accountId: "acct_1",
        tmdbId: 693134,
        mediaType: "movie",
        title: "沙丘2",
        unlockStore,
        unlocker: { unlock: unlockSpy },
        budget: DEFAULT_COMMUNITY_UNLOCK_BUDGET,
      },
    });

    expect(freeResult.kind).toBe("ready");
    expect(unlockSpy).toHaveBeenCalledTimes(1);
    if (freeResult.kind === "ready") {
      expect(freeResult.candidate.providerPayload?.["url"]).toBe("https://115.com/s/res_free_1");
    }
  });

  it("严格校验单次与单作品积分上限，并发解锁同一作品不超支，且原样保留候选 ID/snapshotId/index", async () => {
    const unlockStore = new InMemoryCommunityUnlockStore();
    const budget: CommunityUnlockBudgetConfig = {
      autoUnlockEnabled: true,
      maxCostPerItem: 8,
      maxCostPerTitle: 10,
    };
    const unlockSpy = vi.fn<CommunityUnlocker["unlock"]>(async (req) => ({
      ok: true,
      url: `https://pan.quark.cn/s/${req.slug}`,
      password: "6666",
      driveBrand: "quark",
    }));

    const overItem = makeCandidate({
      id: "cand_over_item",
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "slug_over",
        requiresUnlock: true,
        unlockCost: 9,
        url: "",
      },
    });
    const overItemRes = await resolveCandidateForTransfer({
      candidate: overItem,
      context: {
        accountId: "acct_1",
        tmdbId: 693134,
        mediaType: "movie",
        title: "沙丘2",
        unlockStore,
        unlocker: { unlock: unlockSpy },
        budget,
      },
    });
    expect(overItemRes).toMatchObject({
      kind: "blocked",
      code: "COMMUNITY_UNLOCK_ITEM_CAP_EXCEEDED",
    });

    const candA = makeCandidate({
      id: "cand_real_A",
      snapshotId: "snap_orig_A",
      index: 7,
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "slug_a",
        requiresUnlock: true,
        unlockCost: 6,
        url: "",
      },
    });
    const candB = makeCandidate({
      id: "cand_real_B",
      snapshotId: "snap_orig_B",
      index: 8,
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "slug_b",
        requiresUnlock: true,
        unlockCost: 6,
        url: "",
      },
    });

    const [resA, resB] = await Promise.all([
      resolveCandidateForTransfer({
        candidate: candA,
        context: {
          accountId: "acct_1",
          tmdbId: 693134,
          mediaType: "movie",
          title: "沙丘2",
          unlockStore,
          unlocker: { unlock: unlockSpy },
          budget,
        },
      }),
      resolveCandidateForTransfer({
        candidate: candB,
        context: {
          accountId: "acct_1",
          tmdbId: 693134,
          mediaType: "movie",
          title: "沙丘2",
          unlockStore,
          unlocker: { unlock: unlockSpy },
          budget,
        },
      }),
    ]);

    const outcomes = [resA, resB];
    const readyOnes = outcomes.filter((r) => r.kind === "ready");
    const blockedOnes = outcomes.filter((r) => r.kind === "blocked");
    expect(readyOnes).toHaveLength(1);
    expect(blockedOnes).toHaveLength(1);
    expect(blockedOnes[0]).toMatchObject({
      kind: "blocked",
      code: "COMMUNITY_UNLOCK_TITLE_CAP_EXCEEDED",
    });
    expect(unlockSpy).toHaveBeenCalledTimes(1);

    const winner = readyOnes[0]!;
    if (winner.kind === "ready") {
      // 候选 ID 一致性硬不变量
      expect(winner.candidate.id).toBe(candA.id);
      expect(winner.candidate.snapshotId).toBe(candA.snapshotId);
      expect(winner.candidate.index).toBe(candA.index);
      expect(winner.candidate.title).toBe(candA.title);
      expect(winner.candidate.type).toBe(candA.type);
      expect(winner.candidate.source).toBe(candA.source);
      expect(winner.candidate.providerPayload?.["password"]).toBe("6666");
    }
  });

  it("幂等缓存复用：同一资源二次解锁命中缓存不重复调用远端也不二次扣分", async () => {
    const unlockStore = new InMemoryCommunityUnlockStore();
    const budget: CommunityUnlockBudgetConfig = {
      autoUnlockEnabled: true,
      maxCostPerItem: 10,
      maxCostPerTitle: 10,
    };
    const unlockSpy = vi.fn<CommunityUnlocker["unlock"]>(async () => ({
      ok: true,
      url: "https://115.com/s/swcached1234",
      driveBrand: "115",
    }));

    const cand = makeCandidate({
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "slug_idempotent",
        requiresUnlock: true,
        unlockCost: 8,
        url: "",
      },
    });

    const first = await resolveCandidateForTransfer({
      candidate: cand,
      context: {
        accountId: "acct_1",
        tmdbId: 693134,
        mediaType: "movie",
        title: "沙丘2",
        unlockStore,
        unlocker: { unlock: unlockSpy },
        budget,
      },
    });
    const second = await resolveCandidateForTransfer({
      candidate: cand,
      context: {
        accountId: "acct_1",
        tmdbId: 693134,
        mediaType: "movie",
        title: "沙丘2",
        unlockStore,
        unlocker: { unlock: unlockSpy },
        budget,
      },
    });

    expect(first.kind).toBe("ready");
    expect(second.kind).toBe("ready");
    if (second.kind === "ready") {
      expect(second.fromCache).toBe(true);
      expect(second.candidate.providerPayload?.["url"]).toBe("https://115.com/s/swcached1234");
      expect(second.candidate.id).toBe(cand.id);
    }
    expect(unlockSpy).toHaveBeenCalledTimes(1);
    expect(await unlockStore.getSpentCostForTitle("acct_1", "movie:693134")).toBe(8);
  });

  it("60s 活跃 pending 租约返回可重试阻塞且不记死链，超时后允许接管", async () => {
    const unlockStore = new InMemoryCommunityUnlockStore();
    const budget: CommunityUnlockBudgetConfig = {
      autoUnlockEnabled: true,
      maxCostPerItem: 10,
      maxCostPerTitle: 20,
    };
    const deadLinkStore = new InMemoryWorkflowRepository();
    const t0 = "2026-10-01T00:00:00.000Z";
    const t10s = new Date(Date.parse(t0) + 10_000).toISOString();
    const t61s = new Date(Date.parse(t0) + COMMUNITY_UNLOCK_PENDING_LEASE_MS + 1_000).toISOString();

    // 模拟另一个协程正在解锁中（写入 pending 租约）
    const began = await unlockStore.beginOrReuseUnlock({
      accountId: "acct_1",
      source: "hdhive",
      slug: "slug_inflight",
      tmdbId: 100,
      mediaType: "tv",
      titleKey: "tv:100",
      unlockCost: 5,
      budget,
      now: t0,
    });
    expect(began.kind).toBe("proceed");

    const cand = makeCandidate({
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "slug_inflight",
        requiresUnlock: true,
        unlockCost: 5,
        url: "",
      },
    });
    const unlockSpy = vi.fn<CommunityUnlocker["unlock"]>(async () => ({
      ok: true,
      url: "https://115.com/s/swtakeover11",
    }));

    const inProgress = await resolveCandidateForTransfer({
      candidate: cand,
      context: {
        accountId: "acct_1",
        tmdbId: 100,
        mediaType: "tv",
        title: "剧集",
        unlockStore,
        unlocker: { unlock: unlockSpy },
        budget,
        deadLinkStore,
        now: () => t10s,
      },
    });

    expect(inProgress).toMatchObject({
      kind: "blocked",
      code: "COMMUNITY_UNLOCK_IN_PROGRESS",
      retryable: true,
    });
    expect(unlockSpy).not.toHaveBeenCalled();
    expect(await deadLinkStore.listDeadLinkKeys({ now: t10s })).toEqual([]);

    // 60s 租约过期后新进程接管成功
    const takeover = await resolveCandidateForTransfer({
      candidate: cand,
      context: {
        accountId: "acct_1",
        tmdbId: 100,
        mediaType: "tv",
        title: "剧集",
        unlockStore,
        unlocker: { unlock: unlockSpy },
        budget,
        deadLinkStore,
        now: () => t61s,
      },
    });

    expect(takeover.kind).toBe("ready");
    expect(unlockSpy).toHaveBeenCalledTimes(1);
  });

  it("演练模式 MEDIA_TRACK_REHEARSAL=1 阻断外网解锁且不扣预算", async () => {
    process.env.MEDIA_TRACK_REHEARSAL = "1";
    const unlockStore = new InMemoryCommunityUnlockStore();
    const unlockSpy = vi.fn<CommunityUnlocker["unlock"]>();

    const result = await resolveCandidateForTransfer({
      candidate: makeCandidate(),
      context: {
        accountId: "acct_1",
        tmdbId: 693134,
        mediaType: "movie",
        title: "沙丘2",
        unlockStore,
        unlocker: { unlock: unlockSpy },
        budget: { autoUnlockEnabled: true, maxCostPerItem: 10, maxCostPerTitle: 20 },
      },
    });

    expect(result).toMatchObject({
      kind: "blocked",
      code: "REHEARSAL_BLOCKED",
      retryable: false,
    });
    expect(unlockSpy).not.toHaveBeenCalled();
  });

  it("解锁失败未扣分时释放累计额度；远端返回死链时写 24h TTL 并失效缓存", async () => {
    const unlockStore = new InMemoryCommunityUnlockStore();
    const deadLinkStore = new InMemoryWorkflowRepository();
    const budget: CommunityUnlockBudgetConfig = {
      autoUnlockEnabled: true,
      maxCostPerItem: 10,
      maxCostPerTitle: 10,
    };
    const t0 = "2026-10-01T00:00:00.000Z";

    const failTransient = makeCandidate({
      id: "c_transient",
      providerPayload: {
        communitySource: "juying",
        communitySlug: "jy_1",
        requiresUnlock: true,
        unlockCost: 8,
        url: "",
      },
    });
    const res1 = await resolveCandidateForTransfer({
      candidate: failTransient,
      context: {
        accountId: "acct_1",
        tmdbId: 500,
        mediaType: "movie",
        title: "测试片",
        unlockStore,
        unlocker: {
          unlock: async () => ({
            ok: false,
            deadLink: false,
            notCharged: true,
            reason: "ETIMEDOUT",
          }),
        },
        budget,
        deadLinkStore,
        now: () => t0,
      },
    });
    expect(res1).toMatchObject({
      kind: "blocked",
      code: "COMMUNITY_UNLOCK_FAILED",
      retryable: true,
    });
    expect(await unlockStore.getSpentCostForTitle("acct_1", "movie:500")).toBe(0);
    expect(await deadLinkStore.listDeadLinkKeys({ now: t0 })).toEqual([]);

    const failDead = makeCandidate({
      id: "c_dead",
      providerPayload: {
        communitySource: "juying",
        communitySlug: "jy_dead",
        requiresUnlock: true,
        unlockCost: 5,
        url: "",
      },
    });
    const res2 = await resolveCandidateForTransfer({
      candidate: failDead,
      context: {
        accountId: "acct_1",
        tmdbId: 500,
        mediaType: "movie",
        title: "测试片",
        unlockStore,
        unlocker: {
          unlock: async () => ({
            ok: false,
            deadLink: true,
            notCharged: true,
            reason: "COMMUNITY_RESOURCE_DEAD: 资源已被删除",
          }),
        },
        budget,
        deadLinkStore,
        now: () => t0,
      },
    });
    expect(res2).toMatchObject({
      kind: "dead",
      key: "community:juying:jy_dead",
    });
    expect(await deadLinkStore.listDeadLinkKeys({ now: t0 })).toEqual(["community:juying:jy_dead"]);

    // 24h 内再次请求直接命中前置死链拦截，不再调 unlocker
    const spyAfterDead = vi.fn<CommunityUnlocker["unlock"]>();
    const res3 = await resolveCandidateForTransfer({
      candidate: failDead,
      context: {
        accountId: "acct_1",
        tmdbId: 500,
        mediaType: "movie",
        title: "测试片",
        unlockStore,
        unlocker: { unlock: spyAfterDead },
        budget,
        deadLinkStore,
        now: () => new Date(Date.parse(t0) + COMMUNITY_DEAD_LINK_TTL_MS - 1_000).toISOString(),
      },
    });
    expect(res3.kind).toBe("dead");
    expect(spyAfterDead).not.toHaveBeenCalled();
  });

  it("多盘防误扣：有 driveBrandHint 时先通过空间硬门禁再解锁（空间不足不扣分）；无 hint 解锁跨盘自动重路由，不误写死链", async () => {
    const unlockStore = new InMemoryCommunityUnlockStore();
    const deadLinkStore = new InMemoryWorkflowRepository();
    const budget: CommunityUnlockBudgetConfig = {
      autoUnlockEnabled: true,
      maxCostPerItem: 10,
      maxCostPerTitle: 30,
    };

    const unlockCalls: CommunityUnlockRequest[] = [];
    const unlocker: CommunityUnlocker = {
      unlock: async (req) => {
        unlockCalls.push(req);
        if (req.slug === "slug_no_hint_quark") {
          return {
            ok: true,
            url: "https://pan.quark.cn/s/qk_unlocked_1",
            driveBrand: "quark",
          };
        }
        return {
          ok: true,
          url: "https://115.com/s/sw_unlocked_1",
          driveBrand: "115",
        };
      },
    };

    const candQuarkHint = makeCandidate({
      id: "real_qk_hint",
      index: 0,
      title: "星际穿越 夸克付费占位",
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "slug_qk_full",
        requiresUnlock: true,
        unlockCost: 5,
        driveBrandHint: "quark",
        url: "",
      },
    });
    const candNoHintQuark = makeCandidate({
      id: "real_no_hint_qk",
      index: 1,
      title: "星际穿越 无hint占位",
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "slug_no_hint_quark",
        requiresUnlock: true,
        unlockCost: 5,
        url: "",
      },
    });
    const candMagnetHint = makeCandidate({
      id: "real_magnet_hint",
      index: 2,
      title: "星际穿越 磁力占位",
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "slug_magnet_hint",
        requiresUnlock: true,
        unlockCost: 0,
        driveBrandHint: "magnet",
        url: "",
      },
    });

    const rawSnapshot: ResourceSnapshot = {
      id: "snap_multi_1",
      keyword: "星际穿越",
      provider: "hdhive",
      createdAt: "2026-10-01T00:00:00.000Z",
      candidates: [candQuarkHint, candNoHintQuark, candMagnetHint],
    };
    const innerProvider: ResourceProvider = {
      search: async () => rawSnapshot,
    };

    const registry = new CandidateRegistry();
    const providerV2 = new RealResourceProviderV2({
      provider: innerProvider,
      registry,
      workflowRunId: "run_multi_1",
      deadLinkStore,
    });

    const exec115Transfers: string[] = [];
    const execQuarkTransfers: string[] = [];
    const exec115 = makeMockExecutor({
      onTransfer: async (c) => {
        exec115Transfers.push(c.id);
        return { status: "succeeded", files: [] };
      },
    });
    const execQuark = makeMockExecutor({
      onTransfer: async (c) => {
        execQuarkTransfers.push(c.id);
        return {
          status: "succeeded",
          files: [{ id: "qk_f1", name: "Interstellar.2014.mkv", sizeBytes: 5000 }],
        };
      },
    });

    const resolver = createCandidateResolver({
      accountId: "acct_1",
      tmdbId: 157336,
      mediaType: "movie",
      title: "星际穿越",
      unlockStore,
      unlocker,
      budget,
      deadLinkStore,
    });

    const makeCoordinator = (quarkOverQuota: boolean) => {
      const drives: AcquisitionDriveContext[] = [
        {
          storageId: "cs_115",
          provider: "pan115",
          label: "115网盘",
          storage: exec115,
          parents: { tv: "root", anime: "root", movies: "root" },
          space: { totalBytes: 20 * 1024 ** 4, usedBytes: 1 * 1024 ** 4 },
        },
        {
          storageId: "cs_quark",
          provider: "quark",
          label: "夸克网盘",
          storage: execQuark,
          parents: { tv: "root", anime: "root", movies: "root" },
          space: quarkOverQuota
            ? { totalBytes: 10 * 1024 ** 3, usedBytes: 20 * 1024 ** 3 }
            : { totalBytes: 20 * 1024 ** 4, usedBytes: 1 * 1024 ** 4 },
        },
      ];
      return new MultiDriveStorageV2({
        drives,
        primaryStorageId: "cs_115",
        target: {
          kind: "movie",
          categoryKey: "movies",
          title: "星际穿越",
          year: 2014,
          tmdbId: 157336,
          seasons: [1],
          workflowRunId: "run_multi_1",
        },
        buildDriveAdapter: (drive) =>
          new RealStorageV2({
            executor: drive.storage,
            registry,
            workflowRunId: "run_multi_1",
            accountId: "acct_1",
            storageProvider: drive.provider,
            deadLinkStore,
            communityResolver: resolver,
            communityUnlockStore: unlockStore,
          }),
        resolveCandidate: (candidateId) => {
          const c = registry.get(candidateId);
          if (!c) return undefined;
          const url = String(c.providerPayload?.["url"] ?? "");
          const hint = c.providerPayload?.["driveBrandHint"] as ResourceCandidate["type"] | undefined;
          return {
            url,
            ...(hint ? { driveBrandHint: hint } : {}),
            ...(c.providerPayload?.["requiresUnlock"] === true ? { requiresUnlock: true } : {}),
            ...(c.providerPayload?.["communitySource"]
              ? { communitySource: c.providerPayload["communitySource"] as "hdhive" | "juying" }
              : {}),
          };
        },
      });
    };

    const searchRes = await providerV2.search("星际穿越");
    // RealResourceProviderV2 在 url 为空时应读取 driveBrandHint 并保留正确品牌标签
    expect(searchRes.candidates.find((c) => c.id === "s1-1")?.drive).toBe("quark");
    expect(searchRes.candidates.find((c) => c.id === "s1-3")?.drive).toBe("magnet");

    // 1. 当夸克盘空间超额时，有 driveBrandHint="quark" 的候选必须在门禁就被拦住，绝不触发解锁扣分
    const coordFull = makeCoordinator(true);
    expect(coordFull.candidateLinkKind("s1-1")).toBe("share");
    expect(coordFull.candidateLinkKind("s1-2")).toBe("share");
    expect(coordFull.candidateLinkKind("s1-3")).toBe("magnet");

    await expect(
      coordFull.transferCandidate({ candidateId: "s1-1", intoDirectoryId: MULTI_DRIVE_MOVIE_HANDLE }),
    ).rejects.toThrow(/SANDBOX_DRIVE_OUT_OF_SPACE/);
    expect(unlockCalls).toHaveLength(0);

    // 2. 无 hint 候选（s1-2）在 115 为主盘时触发解锁出夸克链，若无空间（夸克超额）必须保留 cache 并抛空间不足，绝不进 115 executor 也不写死链
    await expect(
      coordFull.transferCandidate({ candidateId: "s1-2", intoDirectoryId: MULTI_DRIVE_MOVIE_HANDLE }),
    ).rejects.toThrow(/SANDBOX_DRIVE_OUT_OF_SPACE/);
    expect(unlockCalls).toHaveLength(1);
    expect(exec115Transfers).toEqual([]);
    expect(await deadLinkStore.listDeadLinkKeys()).toEqual([]);
    // 保留了 community_unlock_cache，下次换盘/有空间时零扣分复用
    const cachedRec = await unlockStore.getRecord("acct_1", "hdhive", "slug_no_hint_quark");
    expect(cachedRec?.status).toBe("unlocked");
    expect(cachedRec?.unlockedUrl).toBe("https://pan.quark.cn/s/qk_unlocked_1");

    // 3. 夸克有空间后，走 TaskSandbox.transferUntilLanded（验证延迟取链可以通过 "share" 门禁）：
    //    命中刚才缓存（零二次解锁），并正确重路由到夸克盘落盘成功！
    const coordHealthy = makeCoordinator(false);
    const sandbox = new TaskSandbox({
      provider: providerV2,
      storage: coordHealthy,
      stagingDirectoryId: MULTI_DRIVE_MOVIE_HANDLE,
      targetMovieDirectoryId: MULTI_DRIVE_MOVIE_HANDLE,
      need: ["MOVIE"],
      transferFileFilter: { ...DEFAULT_TRANSFER_FILE_FILTER_CONFIG, movieMinSizeMb: 0 },
    });
    await sandbox.searchResources("星际穿越");

    const landedRes = await sandbox.transferUntilLanded({ candidateIds: ["s1-2"] });
    expect(landedRes.transferredCandidateId).toBe("s1-2");
    expect(execQuarkTransfers).toEqual(["real_no_hint_qk"]);
    expect(exec115Transfers).toEqual([]);
    // 未再次调用 unlocker（直接复用保留的 unlock_cache）
    expect(unlockCalls).toHaveLength(1);
  });

  it("跨品牌解锁但账号无兼容盘时保留 unlock_cache、不写 dead_links 并抛出 SANDBOX_NO_COMPATIBLE_DRIVE", async () => {
    const unlockStore = new InMemoryCommunityUnlockStore();
    const deadLinkStore = new InMemoryWorkflowRepository();
    const registry = new CandidateRegistry();
    const cand = makeCandidate({
      id: "real_only_115",
      providerPayload: {
        communitySource: "juying",
        communitySlug: "jy_mismatch",
        requiresUnlock: true,
        unlockCost: 3,
        url: "",
      },
    });
    registry.record(cand, "s1-1");

    const exec115Transfers: string[] = [];
    const exec115 = makeMockExecutor({
      onTransfer: async (c) => {
        exec115Transfers.push(c.id);
        return { status: "succeeded", files: [] };
      },
    });

    const resolver = createCandidateResolver({
      accountId: "acct_1",
      tmdbId: 999,
      mediaType: "movie",
      title: "孤片",
      unlockStore,
      unlocker: {
        unlock: async () => ({
          ok: true,
          url: "https://pan.quark.cn/s/only_quark_link",
          driveBrand: "quark",
        }),
      },
      budget: { autoUnlockEnabled: true, maxCostPerItem: 10, maxCostPerTitle: 10 },
      deadLinkStore,
    });

    const coordinator = new MultiDriveStorageV2({
      drives: [
        {
          storageId: "cs_115",
          provider: "pan115",
          label: "115网盘",
          storage: exec115,
          parents: { tv: "root", anime: "root", movies: "root" },
          space: { totalBytes: 20 * 1024 ** 4, usedBytes: 1 * 1024 ** 4 },
        },
      ],
      target: {
        kind: "movie",
        categoryKey: "movies",
        title: "孤片",
        year: 2026,
        tmdbId: 999,
        seasons: [1],
        workflowRunId: "run_no_compat",
      },
      buildDriveAdapter: (drive) =>
        new RealStorageV2({
          executor: drive.storage,
          registry,
          workflowRunId: "run_no_compat",
          accountId: "acct_1",
          storageProvider: drive.provider,
          deadLinkStore,
          communityResolver: resolver,
          communityUnlockStore: unlockStore,
        }),
      resolveCandidate: (id) => {
        const c = registry.get(id);
        if (!c) return undefined;
        return {
          url: String(c.providerPayload?.["url"] ?? ""),
          requiresUnlock: c.providerPayload?.["requiresUnlock"] === true,
          communitySource: "juying",
        };
      },
    });

    await expect(
      coordinator.transferCandidate({ candidateId: "s1-1", intoDirectoryId: MULTI_DRIVE_MOVIE_HANDLE }),
    ).rejects.toThrow(/SANDBOX_NO_COMPATIBLE_DRIVE/);

    expect(exec115Transfers).toEqual([]);
    expect(await deadLinkStore.listDeadLinkKeys()).toEqual([]);
    const cached = await unlockStore.getRecord("acct_1", "juying", "jy_mismatch");
    expect(cached?.status).toBe("unlocked");
    expect(cached?.unlockedUrl).toBe("https://pan.quark.cn/s/only_quark_link");
  });

  it("resolveWorkerDeps 严格按账号隔离 communityResolver / communityUnlock / communityUnlockStore", async () => {
    const baseStore = new InMemoryCommunityUnlockStore();
    const acctStore = new InMemoryCommunityUnlockStore();
    const baseResolver = vi.fn();
    const acctResolver = vi.fn();
    const baseUnlock = {
      unlockStore: baseStore,
      unlocker: { unlock: vi.fn() },
      budget: DEFAULT_COMMUNITY_UNLOCK_BUDGET,
    };
    const acctUnlock = {
      unlockStore: acctStore,
      unlocker: { unlock: vi.fn() },
      budget: { autoUnlockEnabled: true, maxCostPerItem: 5, maxCostPerTitle: 15 },
    };

    const baseDeps = {
      storage: makeMockExecutor(),
      resourceProvider: {
        search: async () => ({
          id: "s",
          keyword: "k",
          provider: "hdhive",
          createdAt: "",
          candidates: [],
        }),
      },
      model: {} as LanguageModel,
      communityResolver: baseResolver,
      communityUnlock: baseUnlock,
      communityUnlockStore: baseStore,
    };

    // 无 resolver 时保留 base
    const noResolver = await resolveWorkerDeps(undefined, "acct_a", null, baseDeps);
    expect(noResolver.communityResolver).toBe(baseResolver);
    expect(noResolver.communityUnlock).toBe(baseUnlock);
    expect(noResolver.communityUnlockStore).toBe(baseStore);

    // 有 resolver 且账号未配置社区解锁时，绝不继承 base 中的其他账号依赖
    const cleared = await resolveWorkerDeps(async () => ({}), "acct_b", null, baseDeps);
    expect(cleared.communityResolver).toBeUndefined();
    expect(cleared.communityUnlock).toBeUndefined();
    expect(cleared.communityUnlockStore).toBeUndefined();

    // 有 resolver 且账号返回自身配置时精确采用账号自身依赖
    const resolved = await resolveWorkerDeps(
      async () => ({
        communityResolver: acctResolver,
        communityUnlock: acctUnlock,
        communityUnlockStore: acctStore,
      }),
      "acct_c",
      null,
      baseDeps,
    );
    expect(resolved.communityResolver).toBe(acctResolver);
    expect(resolved.communityUnlock).toBe(acctUnlock);
    expect(resolved.communityUnlockStore).toBe(acctStore);
  });

  it("RACE-01：租约被并发后发任务接管后，迟到请求既不覆写新缓存也不触发 invalidateCache 或死链写入", async () => {
    const unlockStore = new InMemoryCommunityUnlockStore();
    const deadLinkStore = new InMemoryWorkflowRepository();
    const budget: CommunityUnlockBudgetConfig = {
      autoUnlockEnabled: true,
      maxCostPerItem: 10,
      maxCostPerTitle: 20,
    };
    const t0 = "2026-10-01T00:00:00.000Z";
    const t61s = new Date(Date.parse(t0) + COMMUNITY_UNLOCK_PENDING_LEASE_MS + 1_000).toISOString();
    const t62s = new Date(Date.parse(t0) + COMMUNITY_UNLOCK_PENDING_LEASE_MS + 2_000).toISOString();

    const cand = makeCandidate({
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "slug_race",
        requiresUnlock: true,
        unlockCost: 5,
        url: "",
      },
    });

    // 场景 A：先发请求 A 卡在解锁接口，期间租约过期并被后发请求 B 接管成功写入新链接；
    // A 迟到返回成功或死链时，都不允许覆写 B 的新缓存，也不允许误写 dead_links
    let releaseSlowA!: (res: CommunityUnlockResult) => void;
    const slowPromiseA = new Promise<CommunityUnlockResult>((resolve) => {
      releaseSlowA = resolve;
    });
    const invalidateSpy = vi.spyOn(unlockStore, "invalidateCache");

    let callIndex = 0;
    const resAPromise = resolveCandidateForTransfer({
      candidate: cand,
      context: {
        accountId: "acct_race",
        tmdbId: 777,
        mediaType: "movie",
        title: "并发竞态片",
        unlockStore,
        unlocker: {
          unlock: async () => {
            callIndex += 1;
            return slowPromiseA;
          },
        },
        budget,
        deadLinkStore,
        now: () => t0,
      },
    });

    // 等待请求 A 已经拿到 pending 租约并进入 unlocker.unlock
    await vi.waitFor(() => {
      expect(callIndex).toBe(1);
    });

    // 61s 后租约过期，任务 B 接管并迅速解锁成功
    const resB = await resolveCandidateForTransfer({
      candidate: cand,
      context: {
        accountId: "acct_race",
        tmdbId: 777,
        mediaType: "movie",
        title: "并发竞态片",
        unlockStore,
        unlocker: {
          unlock: async () => ({
            ok: true,
            url: "https://115.com/s/new_fresh_link",
            driveBrand: "115",
          }),
        },
        budget,
        deadLinkStore,
        now: () => t61s,
      },
    });
    expect(resB.kind).toBe("ready");

    // 此时迟到请求 A 返回 deadLink: true
    releaseSlowA({
      ok: false,
      deadLink: true,
      notCharged: true,
      reason: "迟到请求返回旧死链误报",
    });
    const resA = await resAPromise;

    expect(resA).toEqual({
      kind: "blocked",
      code: "COMMUNITY_UNLOCK_IN_PROGRESS",
      retryable: true,
      reason: "解锁租约已被其他并发任务接管",
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(await deadLinkStore.listDeadLinkKeys({ now: t62s })).toEqual([]);
    const latestRecord = await unlockStore.getRecord("acct_race", "hdhive", "slug_race");
    expect(latestRecord?.status).toBe("unlocked");
    expect(latestRecord?.unlockedUrl).toBe("https://115.com/s/new_fresh_link");
    expect(latestRecord?.updatedAt).toBe(t61s);

    // 场景 B：迟到请求返回 ok: true 同样不得覆写新接管者写入的缓存
    let releaseSlowA2!: (res: CommunityUnlockResult) => void;
    const slowPromiseA2 = new Promise<CommunityUnlockResult>((resolve) => {
      releaseSlowA2 = resolve;
    });
    let callIndex2 = 0;
    const cand2 = makeCandidate({
      id: "cand_race_2",
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "slug_race_2",
        requiresUnlock: true,
        unlockCost: 4,
        url: "",
      },
    });
    const resA2Promise = resolveCandidateForTransfer({
      candidate: cand2,
      context: {
        accountId: "acct_race",
        tmdbId: 778,
        mediaType: "movie",
        title: "并发竞态片2",
        unlockStore,
        unlocker: {
          unlock: async () => {
            callIndex2 += 1;
            return slowPromiseA2;
          },
        },
        budget,
        deadLinkStore,
        now: () => t0,
      },
    });
    await vi.waitFor(() => {
      expect(callIndex2).toBe(1);
    });

    await resolveCandidateForTransfer({
      candidate: cand2,
      context: {
        accountId: "acct_race",
        tmdbId: 778,
        mediaType: "movie",
        title: "并发竞态片2",
        unlockStore,
        unlocker: {
          unlock: async () => ({
            ok: true,
            url: "https://115.com/s/fresh_winner",
            driveBrand: "115",
          }),
        },
        budget,
        deadLinkStore,
        now: () => t61s,
      },
    });

    releaseSlowA2({
      ok: true,
      url: "https://115.com/s/stale_loser",
      driveBrand: "115",
    });
    await resA2Promise;
    const latestRecord2 = await unlockStore.getRecord("acct_race", "hdhive", "slug_race_2");
    expect(latestRecord2?.status).toBe("unlocked");
    expect(latestRecord2?.unlockedUrl).toBe("https://115.com/s/fresh_winner");
  });

  it("BUDGET-01：已扣分资源被 invalidateCache 失效后，仍计入同作品累计额度，后续解锁不突破 maxCostPerTitle", async () => {
    const unlockStore = new InMemoryCommunityUnlockStore();
    const budget: CommunityUnlockBudgetConfig = {
      autoUnlockEnabled: true,
      maxCostPerItem: 10,
      maxCostPerTitle: 10,
    };

    const candPaid = makeCandidate({
      id: "cand_paid_invalidated",
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "slug_paid_dead",
        requiresUnlock: true,
        unlockCost: 6,
        url: "",
      },
    });
    const first = await resolveCandidateForTransfer({
      candidate: candPaid,
      context: {
        accountId: "acct_budget",
        tmdbId: 888,
        mediaType: "movie",
        title: "预算守卫片",
        unlockStore,
        unlocker: {
          unlock: async () => ({
            ok: true,
            url: "https://pan.quark.cn/s/dead_after_unlock",
            driveBrand: "quark",
          }),
        },
        budget,
      },
    });
    expect(first.kind).toBe("ready");

    // 后续转存发现该链接实际上已死，失效缓存（已扣 6 分保留在账本上）
    await unlockStore.invalidateCache("acct_budget", "hdhive", "slug_paid_dead", "QUARK_SHARE_INVALID");
    expect(await unlockStore.getSpentCostForTitle("acct_budget", "movie:888")).toBe(6);

    // 同作品再解锁另一个需要 6 分的候选（6 + 6 = 12 > 10），必须触发单作品额度上限拦截
    const secondUnlockSpy = vi.fn<CommunityUnlocker["unlock"]>();
    const candNext = makeCandidate({
      id: "cand_next_6",
      providerPayload: {
        communitySource: "juying",
        communitySlug: "slug_next_6",
        requiresUnlock: true,
        unlockCost: 6,
        url: "",
      },
    });
    const second = await resolveCandidateForTransfer({
      candidate: candNext,
      context: {
        accountId: "acct_budget",
        tmdbId: 888,
        mediaType: "movie",
        title: "预算守卫片",
        unlockStore,
        unlocker: { unlock: secondUnlockSpy },
        budget,
      },
    });
    expect(second).toMatchObject({
      kind: "blocked",
      code: "COMMUNITY_UNLOCK_TITLE_CAP_EXCEEDED",
    });
    expect(secondUnlockSpy).not.toHaveBeenCalled();
  });
});
