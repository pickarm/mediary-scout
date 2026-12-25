import { describe, expect, it, vi } from "vitest";
import { InMemoryCommunityUnlockStore } from "../src/community/unlock-cache-store.js";
import { CandidateRegistry } from "../src/acquisition-v2/candidate-registry.js";
import { resolveCandidateForTransfer } from "../src/acquisition-v2/candidate-resolver.js";
import {
  COMMUNITY_DEAD_LINK_TTL_MS,
  communityDeadLinkKey,
  deadLinkKey,
  deadLinkReason,
  isCommunityShareDeathMessage,
} from "../src/acquisition-v2/dead-links.js";
import { RealResourceProviderV2 } from "../src/acquisition-v2/real-provider-adapter.js";
import { RealStorageV2 } from "../src/acquisition-v2/real-storage-adapter.js";
import type { ResourceCandidate } from "../src/domain.js";
import { InMemoryWorkflowRepository } from "../src/index.js";
import type { ResourceProvider, StorageExecutor } from "../src/ports.js";

describe("deadLinkKey — the stable identity for a resource link", () => {
  it("keys a 115 share by its share code (host/password/fragment irrelevant)", () => {
    expect(deadLinkKey("https://115cdn.com/s/sww96353nl6?password=g876#")).toEqual({
      key: "115:sww96353nl6",
      kind: "pan115",
    });
    // same share code, different host + no password → same key
    expect(deadLinkKey("https://115.com/s/sww96353nl6")).toEqual({ key: "115:sww96353nl6", kind: "pan115" });
  });

  it("keys a magnet by its lowercased 40-hex infohash, stripping PanSou junk suffixes", () => {
    expect(deadLinkKey("magnet:?xt=urn:btih:edef9b0fc91c9ccdf5b3e43f6cc5278160e81dd5")).toEqual({
      key: "magnet:edef9b0fc91c9ccdf5b3e43f6cc5278160e81dd5",
      kind: "magnet",
    });
    // the real-world "2160P" junk glued onto the infohash by PanSou is stripped
    expect(deadLinkKey("magnet:?xt=urn:btih:8E39A62E48E3CEDB488355D863A4A27DF8ED720A2160P")).toEqual({
      key: "magnet:8e39a62e48e3cedb488355d863a4a27df8ed720a",
      kind: "magnet",
    });
  });

  it("keys a 光鸭 share by its whole shareId (the same identity the executor transfers with)", () => {
    expect(deadLinkKey("https://www.guangyapan.com/s/1945376531793305622_aeWnPia0Twth-NLu?pwd=x")).toEqual({
      key: "guangya:1945376531793305622_aeWnPia0Twth-NLu",
      kind: "guangya",
    });
    // A lookalike host is not 光鸭.
    expect(deadLinkKey("https://evilguangyapan.com/s/1945376531793305622_x")).toBeNull();
  });

  it("returns null for a url it cannot identify (never key the unknown)", () => {
    expect(deadLinkKey("https://example.com/whatever")).toBeNull();
    expect(deadLinkKey("")).toBeNull();
  });
});

describe("deadLinkReason — conservative dead detection (a false positive hides a link forever)", () => {
  const dead = (status: string, message: string, kind: "pan115" | "magnet") =>
    deadLinkReason({ status: status as never, providerMessage: message }, kind);

  it("records a 115 share that failed loud with a known death message", () => {
    expect(dead("failed", "链接已过期", "pan115")).toBe("链接已过期");
    expect(dead("failed", "分享已取消", "pan115")).toBe("分享已取消");
    expect(dead("failed", "访问码错误", "pan115")).toBe("访问码错误");
    expect(dead("failed", "错误的链接", "pan115")).toBe("错误的链接");
  });

  it("records a magnet 115 rejected (错误的链接), and a magnet that did NOT 秒传", () => {
    expect(dead("failed", "错误的链接", "magnet")).toBe("错误的链接");
    // ok=true but nothing materialized → no_target_change → dead-for-us (we never wait)
    expect(dead("no_target_change", "; no target video materialized yet", "magnet")).toMatch(/materializ|秒传/);
  });

  it("NEVER records 任务已存在 (errcode 10008) — a prior GOOD task, not a dead link", () => {
    expect(dead("no_target_change", "任务已存在，请勿输入重复的链接地址", "magnet")).toBeNull();
  });

  it("NEVER records a CONFIRMED 秒传 whose file listing merely lagged (115 said 下载成功)", () => {
    // The executor confirmed the magnet 秒传 (115 statusText 下载成功) but the file
    // didn't list within the grace window → no_target_change. It is ALIVE, not
    // dead — recording it would permanently hide a good resource.
    expect(dead("no_target_change", "115 秒传 confirmed (下载成功); file listing lagging", "magnet")).toBeNull();
  });

  it("does NOT record an unknown/transient failure (avoid false positives)", () => {
    // a non-death message (e.g. a network blip) must not poison the link forever
    expect(dead("failed", "网络超时，请重试", "pan115")).toBeNull();
    expect(dead("failed", "", "pan115")).toBeNull();
  });

  it("records a 光鸭 share only on PROVEN death: 分享已失效 / 链接错误 / GUANGYA_SHARE_EMPTY", () => {
    const g = (status: string, message: string) => deadLinkReason({ status: status as never, providerMessage: message }, "guangya");
    expect(g("failed", "GUANGYA_API_FAILED: /userres/v1/get_share_access_token status=200 msg=分享已失效")).toMatch(/分享已失效/);
    expect(g("failed", "GUANGYA_API_FAILED: ... msg=分享链接错误")).toMatch(/分享链接错误/);
    expect(g("failed", "GUANGYA_SHARE_EMPTY: 分享可打开但列不出任何文件")).toMatch(/GUANGYA_SHARE_EMPTY/);
    // Pending / transient / ambiguous outcomes never poison a share.
    expect(g("no_target_change", "GUANGYA_RESTORE_TIMEOUT: 转存任务 t 在 60 次轮询内未完成")).toBeNull();
    expect(g("failed", "GUANGYA_RESTORE_FAILED: task t status=3")).toBeNull();
    expect(g("failed", "fetch failed: ECONNRESET")).toBeNull();
    expect(g("failed", "GUANGYA_API_FAILED: ... msg=参数错误")).toBeNull();
    expect(g("failed", "GUANGYA_SHARE_NO_VIDEO: 转存完成但分享里没有视频")).toBeNull();
  });

  it("does NOT record a succeeded transfer", () => {
    expect(dead("succeeded", "", "pan115")).toBeNull();
    expect(dead("succeeded", "", "magnet")).toBeNull();
  });
});

describe("WorkflowRepository dead-link store", () => {
  it("records dead keys and lists them back (deduped, idempotent)", async () => {
    const repo = new InMemoryWorkflowRepository();
    expect(await repo.listDeadLinkKeys()).toEqual([]);

    await repo.recordDeadLink({ key: "115:sww96353nl6", kind: "pan115", reason: "链接已过期", permanent: true });
    await repo.recordDeadLink({ key: "magnet:edef9b0f", kind: "magnet", reason: "no 秒传", permanent: false });
    // re-recording the same key is a no-op (idempotent), not a duplicate
    await repo.recordDeadLink({ key: "115:sww96353nl6", kind: "pan115", reason: "再次过期", permanent: true });

    expect(new Set(await repo.listDeadLinkKeys())).toEqual(new Set(["115:sww96353nl6", "magnet:edef9b0f"]));
  });

  it("a SOFT (TTL) dead-link expires; a PERMANENT one never does", async () => {
    const repo = new InMemoryWorkflowRepository();
    const t0 = "2026-06-16T00:00:00.000Z";
    // a permanent 115-share death + a soft (TTL) magnet no-秒传
    await repo.recordDeadLink({ key: "115:gone", kind: "pan115", reason: "分享已取消", permanent: true, now: t0 });
    await repo.recordDeadLink({ key: "magnet:nocache", kind: "magnet", reason: "no 秒传", permanent: false, now: t0 });

    // within the TTL window → both filtered
    expect(new Set(await repo.listDeadLinkKeys({ now: "2026-06-18T00:00:00.000Z" }))).toEqual(
      new Set(["115:gone", "magnet:nocache"]),
    );
    // well past the TTL (e.g. +30 days) → the soft magnet link RESURRECTS (allowed
    // to retry — 115 may have cached it by now); the permanent share stays dead
    expect(await repo.listDeadLinkKeys({ now: "2026-07-16T00:00:00.000Z" })).toEqual(["115:gone"]);
  });

  it("honors a per-record ttlMs — an unresolvable (name==infohash) magnet gets a LONGER soft TTL", async () => {
    const repo = new InMemoryWorkflowRepository();
    const t0 = "2026-06-16T00:00:00.000Z";
    const ms = (days: number) => days * 24 * 60 * 60 * 1000;
    await repo.recordDeadLink({ key: "magnet:normal", kind: "magnet", reason: "no 秒传", permanent: false, now: t0 }); // default 7d
    await repo.recordDeadLink({ key: "magnet:fake", kind: "magnet", reason: "name==infohash", permanent: false, ttlMs: ms(90), now: t0 });

    // +30 days: the normal one already resurrected, the long-TTL fake is still skipped
    expect(await repo.listDeadLinkKeys({ now: "2026-07-16T00:00:00.000Z" })).toEqual(["magnet:fake"]);
    // +120 days: even the long-TTL fake finally resurrects (never permanent)
    expect(await repo.listDeadLinkKeys({ now: "2026-10-14T00:00:00.000Z" })).toEqual([]);
  });
});

describe("光鸭 share dead-links are soft (a restricted/under-review share can come back)", () => {
  it("records with a TTL and resurrects after it", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.recordDeadLink({ key: "guangya:s1_u", kind: "guangya", reason: "GUANGYA_SHARE_EMPTY", permanent: false, now: "2026-09-25T00:00:00.000Z" });
    expect(await repo.listDeadLinkKeys({ now: "2026-09-26T00:00:00.000Z" })).toEqual(["guangya:s1_u"]);
    expect(await repo.listDeadLinkKeys({ now: "2026-10-30T00:00:00.000Z" })).toEqual([]);
  });
});

function makeDummyExecutor(
  transferFn: StorageExecutor["transfer"],
): StorageExecutor {
  return {
    createDirectory: async () => "dir_1",
    listChildDirectories: async () => [],
    listVideoFiles: async () => [],
    listUnparsedVideoFiles: async () => [],
    renameFile: async () => {},
    transfer: transferFn,
    flattenDirectory: async () => ({ moved: [], removed: [] }),
    deleteFiles: async ({ fileIds }) => ({ deleted: fileIds }),
    removeDirectory: async () => ({ removed: true }),
    listTree: async () => [],
    listSubdirectories: async () => [],
    moveFiles: async ({ fileIds }) => ({ moved: fileIds }),
  };
}

describe("社区资源死链 24h TTL 防复试（全品牌覆盖 + 缓存联动失效）", () => {
  it("communityDeadLinkKey 与 isCommunityShareDeathMessage 严格区分确定性失效与瞬态/鉴权/风控故障", () => {
    expect(
      communityDeadLinkKey({ communitySource: "hdhive", communitySlug: "slug_1" }),
    ).toEqual({ key: "community:hdhive:slug_1", kind: "community" });
    expect(communityDeadLinkKey({ communitySource: "unknown", communitySlug: "s" })).toBeNull();
    expect(communityDeadLinkKey({ communitySource: "juying", communitySlug: "  " })).toBeNull();

    // 确定性失效覆盖 夸克/UC/天翼/123/光鸭/115
    expect(isCommunityShareDeathMessage({ status: "failed", providerMessage: "QUARK_SHARE_INVALID: 分享已失效" })).toBe(true);
    expect(isCommunityShareDeathMessage({ status: "failed", providerMessage: "QUARK_TRANSFER_FAILED: share has no transferable files" })).toBe(true);
    expect(isCommunityShareDeathMessage({ status: "failed", providerMessage: "UC_SHARE_NOT_FOUND: 分享不存在" })).toBe(true);
    expect(isCommunityShareDeathMessage({ status: "failed", providerMessage: "UC_TRANSFER_FAILED: share has no transferable files" })).toBe(true);
    expect(isCommunityShareDeathMessage({ status: "failed", providerMessage: "QUARK_SHARE_INVALID: 分享已经过期" })).toBe(true);
    expect(isCommunityShareDeathMessage({ status: "failed", providerMessage: "TIANYI_SHARE_NOT_FOUND" })).toBe(true);
    expect(isCommunityShareDeathMessage({ status: "failed", providerMessage: "PAN123_SHARE_INVALID: 提取码错误" })).toBe(true);
    expect(isCommunityShareDeathMessage({ status: "failed", providerMessage: "GUANGYA_SHARE_EMPTY" })).toBe(true);

    // 严禁误判为死链的瞬态/鉴权/风控/跨盘信号
    expect(isCommunityShareDeathMessage({ status: "failed", providerMessage: "401 UNAUTHORIZED: 请重新登录" })).toBe(false);
    expect(isCommunityShareDeathMessage({ status: "failed", providerMessage: "429 RATE_LIMIT: 操作频繁触发风控" })).toBe(false);
    expect(isCommunityShareDeathMessage({ status: "failed", providerMessage: "ETIMEDOUT: 网络超时" })).toBe(false);
    expect(isCommunityShareDeathMessage({ status: "failed", providerMessage: "SANDBOX_DRIVE_OUT_OF_SPACE" })).toBe(false);
    expect(isCommunityShareDeathMessage({ status: "no_target_change", providerMessage: "115 秒传 confirmed (下载成功)" }, "magnet")).toBe(false);
  });

  it.each([
    {
      brand: "quark",
      url: "https://pan.quark.cn/s/deadqk123",
      message: "QUARK_SHARE_INVALID: 分享已失效",
      status: "failed" as const,
      expectedExtraNetKey: null,
    },
    {
      brand: "uc",
      url: "https://drive.uc.cn/s/deaduc123",
      message: "UC_SHARE_INVALID: 分享已取消",
      status: "failed" as const,
      expectedExtraNetKey: null,
    },
    {
      brand: "tianyi",
      url: "https://cloud.189.cn/t/deadty123",
      message: "TIANYI_SHARE_NOT_FOUND: 分享不存在",
      status: "failed" as const,
      expectedExtraNetKey: null,
    },
    {
      brand: "pan123",
      url: "https://www.123pan.com/s/dead123",
      message: "PAN123_SHARE_INVALID: 提取码错误",
      status: "failed" as const,
      expectedExtraNetKey: null,
    },
    {
      brand: "guangya",
      url: "https://www.guangyapan.com/s/1945376531793305622_dead",
      message: "分享已失效",
      status: "failed" as const,
      expectedExtraNetKey: "guangya:1945376531793305622_dead",
    },
    {
      brand: "pan115",
      url: "https://115.com/s/swdead115",
      message: "链接已过期",
      status: "failed" as const,
      expectedExtraNetKey: "115:swdead115",
    },
    {
      brand: "magnet",
      url: "magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      message: "no target materialized",
      status: "no_target_change" as const,
      expectedExtraNetKey: "magnet:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    },
  ])(
    "$brand 社区分享转存确定失效时：不因 deadLinkKey 为空而短路，写 community:<source>:<slug> (24h TTL) 并失效旧缓存",
    async ({ brand, url, message, status, expectedExtraNetKey }) => {
      const repo = new InMemoryWorkflowRepository();
      const unlockStore = new InMemoryCommunityUnlockStore();
      const registry = new CandidateRegistry();

      const slug = `slug_${brand}`;
      await unlockStore.beginOrReuseUnlock({
        accountId: "acct_dead",
        source: "hdhive",
        slug,
        titleKey: "movie:1",
        unlockCost: 5,
        budget: { autoUnlockEnabled: true, maxCostPerItem: 10, maxCostPerTitle: 20 },
      });
      await unlockStore.markUnlockSucceeded({
        accountId: "acct_dead",
        source: "hdhive",
        slug,
        unlockedUrl: url,
      });

      const candidate: ResourceCandidate = {
        id: `cand_${brand}`,
        snapshotId: "snap_dead",
        index: 0,
        title: `测试片 ${brand}`,
        type: "manual",
        source: "hdhive",
        providerPayload: {
          communitySource: "hdhive",
          communitySlug: slug,
          requiresUnlock: true,
          url,
        },
      };
      registry.record(candidate, "s1-1");

      const storage = new RealStorageV2({
        executor: makeDummyExecutor(async ({ workflowRunId, candidate: c }) => ({
          id: "t1",
          workflowRunId,
          candidateId: c.id,
          status,
          providerMessage: message,
          materializedFileIds: [],
        })),
        registry,
        workflowRunId: "run_dead_brand",
        deadLinkStore: repo,
        accountId: "acct_dead",
        communityUnlockStore: unlockStore,
      });

      const attemptRes = await storage.transferCandidate({
        candidateId: "s1-1",
        intoDirectoryId: "dir_1",
      });
      expect(attemptRes.status).toBe("failed");

      const keys = await repo.listDeadLinkKeys();
      expect(keys).toContain(`community:hdhive:${slug}`);
      if (expectedExtraNetKey) {
        expect(keys).toContain(expectedExtraNetKey);
      }

      // 旧缓存必须已被置失效，避免 24h 期满后直接读回失效的旧 unlockedUrl
      const cached = await unlockStore.getRecord("acct_dead", "hdhive", slug);
      expect(cached?.status).toBe("failed");
      expect(cached?.unlockedUrl).toBeNull();
    },
  );

  it("瞬态超时/401/风控失败不写入社区死链，也不失效健康缓存", async () => {
    const repo = new InMemoryWorkflowRepository();
    const unlockStore = new InMemoryCommunityUnlockStore();
    const registry = new CandidateRegistry();

    await unlockStore.beginOrReuseUnlock({
      accountId: "acct_1",
      source: "juying",
      slug: "jy_healthy",
      titleKey: "movie:2",
      unlockCost: 0,
      budget: { autoUnlockEnabled: true, maxCostPerItem: 10, maxCostPerTitle: 20 },
    });
    await unlockStore.markUnlockSucceeded({
      accountId: "acct_1",
      source: "juying",
      slug: "jy_healthy",
      unlockedUrl: "https://pan.quark.cn/s/healthy_qk",
    });

    const candidate: ResourceCandidate = {
      id: "cand_healthy",
      snapshotId: "snap_h",
      index: 0,
      title: "健康片",
      type: "manual",
      source: "juying",
      providerPayload: {
        communitySource: "juying",
        communitySlug: "jy_healthy",
        requiresUnlock: true,
        url: "https://pan.quark.cn/s/healthy_qk",
      },
    };
    registry.record(candidate, "s1-1");

    const storage = new RealStorageV2({
      executor: makeDummyExecutor(async ({ workflowRunId, candidate: c }) => ({
        id: "t1",
        workflowRunId,
        candidateId: c.id,
        status: "failed",
        providerMessage: "401 UNAUTHORIZED: 会话失效请重新登录",
        materializedFileIds: [],
      })),
      registry,
      workflowRunId: "run_transient",
      deadLinkStore: repo,
      accountId: "acct_1",
      communityUnlockStore: unlockStore,
    });

    await storage.transferCandidate({ candidateId: "s1-1", intoDirectoryId: "dir_1" });
    expect(await repo.listDeadLinkKeys()).toEqual([]);
    const cached = await unlockStore.getRecord("acct_1", "juying", "jy_healthy");
    expect(cached?.status).toBe("unlocked");
    expect(cached?.unlockedUrl).toBe("https://pan.quark.cn/s/healthy_qk");
  });

  it("24h 内被搜索与解析器双端拦截；24h 过期复活后再次失败成功刷新新的 24h TTL", async () => {
    const repo = new InMemoryWorkflowRepository();
    const unlockStore = new InMemoryCommunityUnlockStore();
    const t0 = "2026-10-01T00:00:00.000Z";
    const t12h = new Date(Date.parse(t0) + 12 * 60 * 60 * 1000).toISOString();
    const t25h = new Date(Date.parse(t0) + COMMUNITY_DEAD_LINK_TTL_MS + 60 * 60 * 1000).toISOString();
    const t36h = new Date(Date.parse(t25h) + 11 * 60 * 60 * 1000).toISOString();

    await repo.recordDeadLink({
      key: "community:hdhive:slug_cycle",
      kind: "community",
      reason: "QUARK_SHARE_INVALID",
      permanent: false,
      ttlMs: COMMUNITY_DEAD_LINK_TTL_MS,
      now: t0,
    });

    // 24h 内 RealResourceProviderV2.search 过滤死链（即使 url 还是空占位）
    const communityCandidate: ResourceCandidate = {
      id: "cand_cycle",
      snapshotId: "snap_c",
      index: 0,
      title: "死链防复试片",
      type: "manual",
      source: "hdhive",
      providerPayload: {
        communitySource: "hdhive",
        communitySlug: "slug_cycle",
        requiresUnlock: true,
        unlockCost: 5,
        driveBrandHint: "quark",
        url: "",
      },
    };
    const innerProvider: ResourceProvider = {
      search: async () => ({
        id: "snap_c",
        keyword: "死链防复试片",
        provider: "hdhive",
        createdAt: t0,
        candidates: [communityCandidate],
      }),
    };

    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse(t12h));
      const providerV2 = new RealResourceProviderV2({
        provider: innerProvider,
        registry: new CandidateRegistry(),
        workflowRunId: "run_filter",
        deadLinkStore: repo,
      });
      const filtered = await providerV2.search("死链防复试片");
      expect(filtered.candidates).toEqual([]);

      // 直接调 resolveCandidateForTransfer 在 24h 内同样拦截
      const blockedInTtl = await resolveCandidateForTransfer({
        candidate: communityCandidate,
        context: {
          accountId: "acct_1",
          tmdbId: 100,
          mediaType: "movie",
          title: "死链防复试片",
          unlockStore,
          unlocker: { unlock: vi.fn() },
          budget: { autoUnlockEnabled: true, maxCostPerItem: 10, maxCostPerTitle: 20 },
          deadLinkStore: repo,
          now: () => t12h,
        },
      });
      expect(blockedInTtl.kind).toBe("dead");

      // 24h 过期复活后再次失败，必须刷新新的 24h TTL（t25h + 24h = t49h，因此在 t36h 仍被拦截）
      vi.setSystemTime(Date.parse(t25h));
      expect(await repo.listDeadLinkKeys({ now: t25h })).toEqual([]);

      const unlockAfterExpiry = vi.fn(async () => ({
        ok: false as const,
        deadLink: true,
        notCharged: true,
        reason: "COMMUNITY_RESOURCE_DEAD: 再次失效",
      }));
      const failAgain = await resolveCandidateForTransfer({
        candidate: communityCandidate,
        context: {
          accountId: "acct_1",
          tmdbId: 100,
          mediaType: "movie",
          title: "死链防复试片",
          unlockStore,
          unlocker: { unlock: unlockAfterExpiry },
          budget: { autoUnlockEnabled: true, maxCostPerItem: 10, maxCostPerTitle: 20 },
          deadLinkStore: repo,
          now: () => t25h,
        },
      });
      expect(failAgain.kind).toBe("dead");
      expect(unlockAfterExpiry).toHaveBeenCalledTimes(1);
      expect(await repo.listDeadLinkKeys({ now: t36h })).toEqual(["community:hdhive:slug_cycle"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
