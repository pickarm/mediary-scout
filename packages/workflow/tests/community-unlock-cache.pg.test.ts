import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import {
  COMMUNITY_DEAD_LINK_TTL_MS,
  communityDeadLinkKey,
  isCommunityShareDeathMessage,
} from "../src/acquisition-v2/dead-links.js";
import {
  buildCommunityTitleKey,
  DEFAULT_COMMUNITY_UNLOCK_BUDGET,
  DEFAULT_HDHIVE_BASE_URL,
  isDeferredUnlockCandidate,
  normalizeCommunityUnlockBudget,
  parseCommunityUnlockBudgetSetting,
  readCommunityCandidatePayload,
  validateHdhiveBaseUrl,
  validateHdhiveOAuthBrokerUrl,
  validateJuyingBaseUrl,
} from "../src/community/types.js";
import {
  COMMUNITY_UNLOCK_SCHEMA_ADVISORY_LOCK_KEY,
  InMemoryCommunityUnlockStore,
  PostgresCommunityUnlockStore,
  type CommunityUnlockStore,
} from "../src/community/unlock-cache-store.js";
import { PostgresWorkflowRepository } from "../src/postgres.js";
import { InMemoryWorkflowRepository } from "../src/repository.js";
import { createSqliteWorkflowRepository } from "../src/sqlite.js";

const adminUrl = process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL;
const policyPath = fileURLToPath(
  new URL("../../../scripts/fork-migration-policy.json", import.meta.url),
);

describe("社区纯类型校验、预算解析与内存账本单测", () => {
  it("validateHdhiveBaseUrl / validateHdhiveOAuthBrokerUrl / validateJuyingBaseUrl 严格执行防 SSRF 校验", () => {
    expect(validateHdhiveBaseUrl("")).toBe(DEFAULT_HDHIVE_BASE_URL);
    expect(validateHdhiveBaseUrl(undefined)).toBe(DEFAULT_HDHIVE_BASE_URL);
    expect(validateHdhiveBaseUrl("https://hdhive.com/")).toBe("https://hdhive.com");
    expect(validateHdhiveBaseUrl("https://re0.me/")).toBe("https://re0.me");
    expect(validateHdhiveBaseUrl("https://www.re0.me")).toBe("https://www.re0.me");
    expect(validateHdhiveBaseUrl("http://localhost:8787/")).toBe("http://localhost:8787");
    expect(validateHdhiveBaseUrl("http://127.0.0.1:9000")).toBe("http://127.0.0.1:9000");
    expect(validateHdhiveBaseUrl("http://[::1]:8080/")).toBe("http://[::1]:8080");

    expect(validateHdhiveOAuthBrokerUrl("https://broker.example.com/oauth/")).toBe(
      "https://broker.example.com/oauth",
    );
    expect(validateJuyingBaseUrl("http://127.0.0.1:8000/")).toBe("http://127.0.0.1:8000");
    expect(validateJuyingBaseUrl("https://juying.example.org/sub/")).toBe(
      "https://juying.example.org/sub",
    );

    const invalidHdhiveUrls = [
      "http://hdhive.com",
      "http://re0.me",
      "http://example.com",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "https://user:pass@hdhive.com",
      "https://hdhive.com?a=1",
      "https://hdhive.com/#frag",
      "https://hdhive.com/extra-path",
      "http://0.0.0.0:3000",
      "https://169.254.169.254",
      "http://169.254.169.254",
      "http://[fe80::1]",
      "https://[fe80::1%25eth0]",
      "http://[::ffff:169.254.169.254]",
    ];
    for (const bad of invalidHdhiveUrls) {
      expect(() => validateHdhiveBaseUrl(bad), `应当拒绝非法地址: ${bad}`).toThrow();
    }

    expect(() => validateHdhiveOAuthBrokerUrl("")).toThrow();
    expect(() => validateHdhiveOAuthBrokerUrl("http://169.254.169.254/latest")).toThrow();
    expect(() => validateHdhiveOAuthBrokerUrl("http://broker.example.com/oauth")).toThrow();

    expect(() => validateJuyingBaseUrl("")).toThrow();
    expect(() => validateJuyingBaseUrl("http://192.168.1.5:8000")).toThrow();
    expect(() => validateJuyingBaseUrl("https://user:pass@juying.example.org")).toThrow();
  });

  it("积分预算配置规范化与解析默认关闭自动解锁", () => {
    expect(DEFAULT_COMMUNITY_UNLOCK_BUDGET).toEqual({
      autoUnlockEnabled: false,
      maxCostPerItem: 10,
      maxCostPerTitle: 20,
    });
    expect(parseCommunityUnlockBudgetSetting(null)).toEqual(DEFAULT_COMMUNITY_UNLOCK_BUDGET);
    expect(parseCommunityUnlockBudgetSetting("not-json")).toEqual(DEFAULT_COMMUNITY_UNLOCK_BUDGET);
    expect(
      parseCommunityUnlockBudgetSetting(
        JSON.stringify({ autoUnlockEnabled: true, maxCostPerItem: 5.9, maxCostPerTitle: -1 }),
      ),
    ).toEqual({
      autoUnlockEnabled: true,
      maxCostPerItem: 5,
      maxCostPerTitle: 20,
    });
    expect(normalizeCommunityUnlockBudget({ autoUnlockEnabled: true, maxCostPerItem: 0 })).toEqual({
      autoUnlockEnabled: true,
      maxCostPerItem: 0,
      maxCostPerTitle: 20,
    });
  });

  it("社区候选载荷读取与死链判据覆盖全品牌并排除掉线/超时/风控", () => {
    expect(readCommunityCandidatePayload(undefined)).toBeNull();
    expect(readCommunityCandidatePayload({ url: "https://115.com/s/abc" })).toBeNull();
    expect(
      readCommunityCandidatePayload({
        communitySource: "hdhive",
        communitySlug: "slug-1",
        requiresUnlock: true,
        unlockCost: 3,
        driveBrandHint: "quark",
        url: "",
      }),
    ).toEqual({
      communitySource: "hdhive",
      communitySlug: "slug-1",
      requiresUnlock: true,
      unlockCost: 3,
      driveBrandHint: "quark",
      url: "",
    });
    expect(isDeferredUnlockCandidate({ requiresUnlock: true })).toBe(true);
    expect(isDeferredUnlockCandidate({ url: "https://115.com/s/abc" })).toBe(false);
    expect(buildCommunityTitleKey("movie", 550)).toBe("movie:550");

    expect(communityDeadLinkKey({ communitySource: "juying", communitySlug: "r_42" })).toEqual({
      key: "community:juying:r_42",
      kind: "community",
    });
    expect(communityDeadLinkKey({ communitySource: "other", communitySlug: "r_42" })).toBeNull();

    expect(
      isCommunityShareDeathMessage({
        status: "failed",
        providerMessage: "QUARK_API_FAILED: 403 code=41027 分享不存在",
      }),
    ).toBe(true);
    expect(
      isCommunityShareDeathMessage({
        status: "failed",
        providerMessage: "TIANYI_SHARE_NOT_FOUND: 分享已取消",
      }),
    ).toBe(true);
    expect(
      isCommunityShareDeathMessage({
        status: "failed",
        providerMessage: "PAN123_SHARE_INVALID: 提取码错误",
      }),
    ).toBe(true);
    expect(
      isCommunityShareDeathMessage({
        status: "failed",
        providerMessage: "GUANGYA_SHARE_EMPTY: 分享可打开但列不出任何文件",
      }),
    ).toBe(true);

    // 严禁误杀账号掉线、风控、限流、超时、跨盘
    expect(
      isCommunityShareDeathMessage({
        status: "failed",
        providerMessage: "TIANYI_API_FAILED: 会话失效 (InvalidSessionKey)",
      }),
    ).toBe(false);
    expect(
      isCommunityShareDeathMessage({
        status: "failed",
        providerMessage: "401 Unauthorized: token expired",
      }),
    ).toBe(false);
    expect(
      isCommunityShareDeathMessage({
        status: "failed",
        providerMessage: "429 Too Many Requests 请求频繁",
      }),
    ).toBe(false);
    expect(
      isCommunityShareDeathMessage({
        status: "failed",
        providerMessage: "fetch failed: ETIMEDOUT",
      }),
    ).toBe(false);
    expect(
      isCommunityShareDeathMessage({
        status: "failed",
        providerMessage: "SANDBOX_DRIVE_OUT_OF_SPACE",
      }),
    ).toBe(false);
  });

  it("InMemoryWorkflowRepository 软死链过期后再次写入可刷新 reason 与 expiresAt", async () => {
    const repo = new InMemoryWorkflowRepository();
    const t0 = "2026-12-25T00:00:00.000Z";
    await repo.recordDeadLink({
      key: "community:hdhive:s1",
      kind: "community",
      reason: "首次失效",
      permanent: false,
      ttlMs: COMMUNITY_DEAD_LINK_TTL_MS,
      now: t0,
    });
    // 未过期前保持幂等，不覆盖
    await repo.recordDeadLink({
      key: "community:hdhive:s1",
      kind: "community",
      reason: "未过期重复写入",
      permanent: false,
      ttlMs: COMMUNITY_DEAD_LINK_TTL_MS,
      now: "2026-12-25T12:00:00.000Z",
    });
    expect(await repo.listDeadLinkKeys({ now: "2026-12-25T23:59:59.000Z" })).toEqual([
      "community:hdhive:s1",
    ]);

    // 24 小时后过期恢复
    const tAfter = "2026-12-26T00:00:01.000Z";
    expect(await repo.listDeadLinkKeys({ now: tAfter })).toEqual([]);

    // 过期后再次失效可刷新 TTL
    await repo.recordDeadLink({
      key: "community:hdhive:s1",
      kind: "community",
      reason: "二次失效",
      permanent: false,
      ttlMs: COMMUNITY_DEAD_LINK_TTL_MS,
      now: tAfter,
    });
    expect(await repo.listDeadLinkKeys({ now: "2026-12-26T12:00:00.000Z" })).toEqual([
      "community:hdhive:s1",
    ]);
  });

  it("InMemoryCommunityUnlockStore 支持预算拦截、并发不超支、租约接管与失效", async () => {
    const store = new InMemoryCommunityUnlockStore();
    await verifyUnlockStoreContract(store);
  });

  it("SqliteWorkflowRepository 软死链过期后再次写入可刷新 TTL，永久死链保持幂等", async () => {
    const repo = createSqliteWorkflowRepository({ path: ":memory:" });
    try {
      const t0 = "2026-12-25T00:00:00.000Z";
      await repo.recordDeadLink({
        key: "community:juying:sql_1",
        kind: "community",
        reason: "首次失败",
        permanent: false,
        ttlMs: COMMUNITY_DEAD_LINK_TTL_MS,
        now: t0,
      });
      await repo.recordDeadLink({
        key: "115:perm_1",
        kind: "pan115",
        reason: "分享已取消",
        permanent: true,
        now: t0,
      });

      // 未过期不覆盖
      await repo.recordDeadLink({
        key: "community:juying:sql_1",
        kind: "community",
        reason: "未过期覆盖尝试",
        permanent: false,
        ttlMs: COMMUNITY_DEAD_LINK_TTL_MS,
        now: "2026-12-25T06:00:00.000Z",
      });
      expect(new Set(await repo.listDeadLinkKeys({ now: "2026-12-25T12:00:00.000Z" }))).toEqual(
        new Set(["community:juying:sql_1", "115:perm_1"]),
      );

      // 过期后复活并可刷新 TTL，永久死链仍不可覆盖
      const tExpired = "2026-12-26T00:00:01.000Z";
      expect(await repo.listDeadLinkKeys({ now: tExpired })).toEqual(["115:perm_1"]);

      await repo.recordDeadLink({
        key: "community:juying:sql_1",
        kind: "community",
        reason: "二次失败刷新",
        permanent: false,
        ttlMs: COMMUNITY_DEAD_LINK_TTL_MS,
        now: tExpired,
      });
      expect(new Set(await repo.listDeadLinkKeys({ now: "2026-12-26T12:00:00.000Z" }))).toEqual(
        new Set(["community:juying:sql_1", "115:perm_1"]),
      );
    } finally {
      repo.close();
    }
  });
});

async function verifyUnlockStoreContract(store: CommunityUnlockStore): Promise<void> {
  const t0 = "2026-12-25T08:00:00.000Z";
  const accountId = "acct_alpha";
  const titleKey = "movie:550";

  // 1. 默认关闭自动积分解锁时拒绝付费，放行免费延迟取链
  const blockedDisabled = await store.beginOrReuseUnlock({
    accountId,
    source: "hdhive",
    slug: "paid_1",
    tmdbId: 550,
    mediaType: "movie",
    titleKey,
    unlockCost: 3,
    budget: DEFAULT_COMMUNITY_UNLOCK_BUDGET,
    now: t0,
  });
  expect(blockedDisabled).toMatchObject({
    kind: "blocked",
    code: "COMMUNITY_UNLOCK_DISABLED",
  });

  const freeProceed = await store.beginOrReuseUnlock({
    accountId,
    source: "juying",
    slug: "free_1",
    tmdbId: 550,
    mediaType: "movie",
    titleKey,
    unlockCost: 0,
    budget: DEFAULT_COMMUNITY_UNLOCK_BUDGET,
    now: t0,
  });
  expect(freeProceed.kind).toBe("proceed");

  // 2. 活跃 pending 租约（< 60s）返回 in_progress；超时（>= 60s）事务内接管覆盖
  const inProgress = await store.beginOrReuseUnlock({
    accountId,
    source: "juying",
    slug: "free_1",
    tmdbId: 550,
    mediaType: "movie",
    titleKey,
    unlockCost: 0,
    budget: DEFAULT_COMMUNITY_UNLOCK_BUDGET,
    now: "2026-12-25T08:00:30.000Z",
  });
  expect(inProgress.kind).toBe("in_progress");

  const takeover = await store.beginOrReuseUnlock({
    accountId,
    source: "juying",
    slug: "free_1",
    tmdbId: 550,
    mediaType: "movie",
    titleKey,
    unlockCost: 0,
    budget: DEFAULT_COMMUNITY_UNLOCK_BUDGET,
    now: "2026-12-25T08:01:00.000Z",
  });
  expect(takeover.kind).toBe("proceed");

  // 3. 成功写入缓存后，幂等返回 cached 且 costCharged = 0
  await store.markUnlockSucceeded({
    accountId,
    source: "juying",
    slug: "free_1",
    unlockedUrl: "https://pan.quark.cn/s/abc123",
    driveBrand: "quark",
    now: "2026-12-25T08:01:02.000Z",
  });
  const cached = await store.beginOrReuseUnlock({
    accountId,
    source: "juying",
    slug: "free_1",
    tmdbId: 550,
    mediaType: "movie",
    titleKey,
    unlockCost: 5,
    budget: DEFAULT_COMMUNITY_UNLOCK_BUDGET,
    now: "2026-12-25T08:05:00.000Z",
  });
  expect(cached).toMatchObject({
    kind: "cached",
    url: "https://pan.quark.cn/s/abc123",
    costCharged: 0,
  });

  // 4. invalidateCache 失效旧缓存后不再命中旧 url
  await store.invalidateCache(
    accountId,
    "juying",
    "free_1",
    "QUARK_SHARE_INVALID",
    "2026-12-25T08:06:00.000Z",
  );
  const afterInvalidated = await store.getRecord(accountId, "juying", "free_1");
  expect(afterInvalidated).toMatchObject({
    status: "failed",
    unlockedUrl: null,
    errorMessage: "QUARK_SHARE_INVALID",
  });
  const retryAfterInvalid = await store.beginOrReuseUnlock({
    accountId,
    source: "juying",
    slug: "free_1",
    tmdbId: 550,
    mediaType: "movie",
    titleKey,
    unlockCost: 0,
    budget: DEFAULT_COMMUNITY_UNLOCK_BUDGET,
    now: "2026-12-25T08:06:05.000Z",
  });
  expect(retryAfterInvalid.kind).toBe("proceed");

  // 5. 单次上限校验
  const enabledBudget = {
    autoUnlockEnabled: true,
    maxCostPerItem: 10,
    maxCostPerTitle: 20,
  };
  const itemCapBlocked = await store.beginOrReuseUnlock({
    accountId,
    source: "hdhive",
    slug: "too_expensive",
    tmdbId: 550,
    mediaType: "movie",
    titleKey,
    unlockCost: 11,
    budget: enabledBudget,
    now: t0,
  });
  expect(itemCapBlocked).toMatchObject({
    kind: "blocked",
    code: "COMMUNITY_UNLOCK_ITEM_CAP_EXCEEDED",
  });

  // 6. 并发下 advisory lock 防超支：5 个并发请求各扣 10 分，单作品上限 20，只允许 2 个通过
  const concurrentResults = await Promise.all(
    [1, 2, 3, 4, 5].map((i) =>
      store.beginOrReuseUnlock({
        accountId,
        source: "hdhive",
        slug: `concurrent_${i}`,
        tmdbId: 999,
        mediaType: "movie",
        titleKey: "movie:999",
        unlockCost: 10,
        budget: enabledBudget,
        now: t0,
      }),
    ),
  );
  const proceeded = concurrentResults.filter((r) => r.kind === "proceed");
  const titleBlocked = concurrentResults.filter(
    (r) => r.kind === "blocked" && r.code === "COMMUNITY_UNLOCK_TITLE_CAP_EXCEEDED",
  );
  expect(proceeded).toHaveLength(2);
  expect(titleBlocked).toHaveLength(3);
  expect(await store.getSpentCostForTitle(accountId, "movie:999")).toBe(20);

  // 7. 其中 1 个未扣分失败释放额度后，新候选可补位占用
  const firstProceedSlug = proceeded[0]!.kind === "proceed" ? proceeded[0]!.record.slug : "";
  await store.markUnlockFailed({
    accountId,
    source: "hdhive",
    slug: firstProceedSlug,
    reason: "timeout",
    resetCost: true,
    now: "2026-12-25T08:02:00.000Z",
  });
  expect(await store.getSpentCostForTitle(accountId, "movie:999")).toBe(10);

  const refill = await store.beginOrReuseUnlock({
    accountId,
    source: "hdhive",
    slug: "concurrent_refill",
    tmdbId: 999,
    mediaType: "movie",
    titleKey: "movie:999",
    unlockCost: 10,
    budget: enabledBudget,
    now: "2026-12-25T08:02:05.000Z",
  });
  expect(refill.kind).toBe("proceed");

  // 8. pending 超时接管自身时不双倍计入自身旧 unlock_cost
  const selfTakeover = await store.beginOrReuseUnlock({
    accountId,
    source: "hdhive",
    slug: "concurrent_refill",
    tmdbId: 999,
    mediaType: "movie",
    titleKey: "movie:999",
    unlockCost: 10,
    budget: enabledBudget,
    now: "2026-12-25T08:04:00.000Z",
  });
  expect(selfTakeover.kind).toBe("proceed");

  // 9. RACE-01：租约接管后迟到请求携带旧 expectedUpdatedAt 不得覆写新接管者的 pending / unlocked 记录
  const raceTakeover = await store.beginOrReuseUnlock({
    accountId,
    source: "hdhive",
    slug: "race_slug",
    tmdbId: 1001,
    mediaType: "movie",
    titleKey: "movie:1001",
    unlockCost: 5,
    budget: enabledBudget,
    now: "2026-12-25T09:00:00.000Z",
  });
  expect(raceTakeover.kind).toBe("proceed");
  const staleUpdatedAt =
    raceTakeover.kind === "proceed" ? raceTakeover.record.updatedAt : "";

  // 60s 后被新任务接管，updatedAt 已变更为 09:01:00
  const freshTakeover = await store.beginOrReuseUnlock({
    accountId,
    source: "hdhive",
    slug: "race_slug",
    tmdbId: 1001,
    mediaType: "movie",
    titleKey: "movie:1001",
    unlockCost: 5,
    budget: enabledBudget,
    now: "2026-12-25T09:01:00.000Z",
  });
  expect(freshTakeover.kind).toBe("proceed");
  const freshUpdatedAt =
    freshTakeover.kind === "proceed" ? freshTakeover.record.updatedAt : "";

  // 迟到请求带着旧 updatedAt 尝试 markUnlockFailed / markUnlockSucceeded，必须返回 null 且不覆写
  expect(
    await store.markUnlockFailed({
      accountId,
      source: "hdhive",
      slug: "race_slug",
      reason: "stale failure",
      resetCost: true,
      expectedUpdatedAt: staleUpdatedAt,
      now: "2026-12-25T09:01:01.000Z",
    }),
  ).toBeNull();
  expect(
    await store.markUnlockSucceeded({
      accountId,
      source: "hdhive",
      slug: "race_slug",
      unlockedUrl: "https://115.com/s/stale",
      expectedUpdatedAt: staleUpdatedAt,
      now: "2026-12-25T09:01:02.000Z",
    }),
  ).toBeNull();
  expect(await store.getRecord(accountId, "hdhive", "race_slug")).toMatchObject({
    status: "pending",
    updatedAt: freshUpdatedAt,
    unlockedUrl: null,
  });

  // 新任务携带正确的 expectedUpdatedAt 成功写入
  const committed = await store.markUnlockSucceeded({
    accountId,
    source: "hdhive",
    slug: "race_slug",
    unlockedUrl: "https://115.com/s/fresh_ok",
    expectedUpdatedAt: freshUpdatedAt,
    now: "2026-12-25T09:01:03.000Z",
  });
  expect(committed).toMatchObject({
    status: "unlocked",
    unlockedUrl: "https://115.com/s/fresh_ok",
  });

  // 10. BUDGET-01：已扣分缓存经 invalidateCache 失效后，已扣积分仍计入同作品预算，不突破 maxCostPerTitle
  const chargedBegin = await store.beginOrReuseUnlock({
    accountId,
    source: "hdhive",
    slug: "budget_dead_1",
    tmdbId: 1002,
    mediaType: "movie",
    titleKey: "movie:1002",
    unlockCost: 12,
    budget: { autoUnlockEnabled: true, maxCostPerItem: 15, maxCostPerTitle: 20 },
    now: "2026-12-25T10:00:00.000Z",
  });
  expect(chargedBegin.kind).toBe("proceed");
  await store.markUnlockSucceeded({
    accountId,
    source: "hdhive",
    slug: "budget_dead_1",
    unlockedUrl: "https://pan.quark.cn/s/dead1",
    actualCost: 12,
    now: "2026-12-25T10:00:01.000Z",
  });
  await store.invalidateCache(
    accountId,
    "hdhive",
    "budget_dead_1",
    "QUARK_TRANSFER_FAILED: share has no transferable files",
    "2026-12-25T10:00:05.000Z",
  );
  expect(await store.getSpentCostForTitle(accountId, "movie:1002")).toBe(12);

  const overBudgetAfterInvalid = await store.beginOrReuseUnlock({
    accountId,
    source: "juying",
    slug: "budget_second_10",
    tmdbId: 1002,
    mediaType: "movie",
    titleKey: "movie:1002",
    unlockCost: 10,
    budget: { autoUnlockEnabled: true, maxCostPerItem: 15, maxCostPerTitle: 20 },
    now: "2026-12-25T10:00:10.000Z",
  });
  expect(overBudgetAfterInvalid).toMatchObject({
    kind: "blocked",
    code: "COMMUNITY_UNLOCK_TITLE_CAP_EXCEEDED",
    spentForTitle: 12,
  });
}

describe.skipIf(!adminUrl)(
  "community_unlock_cache 账本锁与 dead_links 软死链刷新（PostgreSQL）",
  () => {
    it("支持并发 ensureSchema、迁移策略 16 列对账、PG 事务锁防超支、租约接管、缓存失效与软死链过期刷新", async () => {
      const dbName = `community_unlock_${randomUUID().replaceAll("-", "")}`;
      const adminPool = new Pool({ connectionString: adminUrl });
      adminPool.on("error", () => {});
      let pool: Pool | null = null;

      try {
        await adminPool.query(`CREATE DATABASE ${dbName}`);
        const url = new URL(adminUrl!);
        url.pathname = `/${dbName}`;
        pool = new Pool({ connectionString: url.toString() });
        pool.on("error", () => {});

        expect(COMMUNITY_UNLOCK_SCHEMA_ADVISORY_LOCK_KEY).toBe(4_011_989_155);

        // 1. 并发建表，验证 advisory lock 保护下无 DDL 死锁
        const storeA = new PostgresCommunityUnlockStore(pool);
        const storeB = new PostgresCommunityUnlockStore(pool);
        await Promise.all([storeA.ensureSchema(), storeB.ensureSchema(), storeA.ensureSchema()]);

        // 2. 与 scripts/fork-migration-policy.json 的 16 列定义对账
        const policy = JSON.parse(readFileSync(policyPath, "utf8")) as {
          fingerprintTables: Array<{
            id: string;
            table: string;
            columns: string[];
            group: string;
            required: boolean;
          }>;
        };
        const tablePolicy = policy.fingerprintTables.find(
          (t) => t.table === "community_unlock_cache",
        );
        expect(tablePolicy).toBeDefined();
        expect(tablePolicy?.group).toBe("community");
        expect(tablePolicy?.required).toBe(false);
        expect(tablePolicy?.columns).toHaveLength(16);

        const colRes = await pool.query<{ column_name: string }>(
          `SELECT column_name
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'community_unlock_cache'
           ORDER BY ordinal_position ASC`,
        );
        expect(colRes.rows.map((r) => r.column_name)).toEqual(tablePolicy?.columns);

        // 3. 完整账本与并发锁契约验证
        await verifyUnlockStoreContract(storeA);

        // 4. 验证 PostgresWorkflowRepository.recordDeadLink 软死链过期刷新修复
        const repo = new PostgresWorkflowRepository(pool);
        const t0 = "2026-12-25T00:00:00.000Z";
        await repo.recordDeadLink({
          key: "community:hdhive:pg_1",
          kind: "community",
          reason: "首次 41027",
          permanent: false,
          ttlMs: COMMUNITY_DEAD_LINK_TTL_MS,
          now: t0,
        });
        // 未过期幂等不覆盖
        await repo.recordDeadLink({
          key: "community:hdhive:pg_1",
          kind: "community",
          reason: "未过期不应覆盖",
          permanent: false,
          ttlMs: COMMUNITY_DEAD_LINK_TTL_MS,
          now: "2026-12-25T10:00:00.000Z",
        });
        const beforeExpiry = await pool.query<{ reason: string; expires_at: string }>(
          "SELECT reason, expires_at FROM dead_links WHERE key = $1",
          ["community:hdhive:pg_1"],
        );
        expect(beforeExpiry.rows[0]?.reason).toBe("首次 41027");

        // 过期后可刷新 reason 与 expires_at
        const tExpired = "2026-12-26T00:00:05.000Z";
        expect(await repo.listDeadLinkKeys({ now: tExpired })).toEqual([]);
        await repo.recordDeadLink({
          key: "community:hdhive:pg_1",
          kind: "community",
          reason: "二次失效刷新",
          permanent: false,
          ttlMs: COMMUNITY_DEAD_LINK_TTL_MS,
          now: tExpired,
        });
        const afterRefresh = await pool.query<{ reason: string; recorded_at: string }>(
          "SELECT reason, recorded_at FROM dead_links WHERE key = $1",
          ["community:hdhive:pg_1"],
        );
        expect(afterRefresh.rows[0]?.reason).toBe("二次失效刷新");
        expect(afterRefresh.rows[0]?.recorded_at).toBe(tExpired);
        expect(await repo.listDeadLinkKeys({ now: "2026-12-26T12:00:00.000Z" })).toEqual([
          "community:hdhive:pg_1",
        ]);
      } finally {
        await pool?.end().catch(() => {});
        await adminPool.query(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => {});
        await adminPool.end().catch(() => {});
      }
    });
  },
);
