import type { MediaType, ResourceCandidate, ResourceType } from "../domain.js";
import {
  buildCommunityTitleKey,
  isDeferredUnlockCandidate,
  readCommunityCandidatePayload,
  type CommunitySourceId,
  type CommunityUnlockBudgetConfig,
} from "../community/types.js";
import type {
  CommunityUnlockBlockCode,
  CommunityUnlockStore,
} from "../community/unlock-cache-store.js";
import {
  COMMUNITY_DEAD_LINK_TTL_MS,
  communityDeadLinkKey,
  type DeadLinkStore,
} from "./dead-links.js";
import { brandOfUrl } from "./resource-link.js";

/** 向社区源发起按需取链/积分解锁的请求载荷 */
export interface CommunityUnlockRequest {
  source: CommunitySourceId;
  slug: string;
  unlockRef: string;
  providerPayload: Record<string, unknown>;
}

/** 社区源取链/解锁结果 */
export type CommunityUnlockResult =
  | {
      ok: true;
      url: string;
      password?: string;
      driveBrand?: ResourceType;
      expiresAt?: string;
      providerPayloadPatch?: Record<string, unknown>;
    }
  | {
      ok: false;
      deadLink: boolean;
      notCharged: boolean;
      reason: string;
    };

/** 社区源取链/解锁端口（由 HDHive / 聚影客户端实现或测试注入） */
export interface CommunityUnlocker {
  unlock(input: CommunityUnlockRequest): Promise<CommunityUnlockResult>;
}

/** 候选解析上下文（单作品 + 单账号维度） */
export interface CommunityResolveContext {
  accountId: string;
  tmdbId?: number | null;
  mediaType?: MediaType | string | null;
  title?: string;
  unlockStore: CommunityUnlockStore;
  unlocker: CommunityUnlocker;
  budget: CommunityUnlockBudgetConfig;
  deadLinkStore?: DeadLinkStore;
  now?: () => string;
}

/** 运行时可复用的账号级社区解锁依赖包（由 worker/runtime 注入，orchestrator 绑定作品参数） */
export interface CommunityUnlockRuntimeDeps {
  unlockStore: CommunityUnlockStore;
  unlocker: CommunityUnlocker;
  budget: CommunityUnlockBudgetConfig;
}

export type CandidateResolutionBlockCode =
  | CommunityUnlockBlockCode
  | "REHEARSAL_BLOCKED"
  | "COMMUNITY_UNLOCK_FAILED"
  | "COMMUNITY_CONFIG_MISSING";

export type CandidateResolutionResult =
  | {
      kind: "ready";
      candidate: ResourceCandidate;
      fromCache?: boolean;
    }
  | {
      kind: "dead";
      key: string;
      reason: string;
    }
  | {
      kind: "blocked";
      code: CandidateResolutionBlockCode;
      retryable: boolean;
      reason: string;
    };

export type CandidateCommunityResolver = (
  candidate: ResourceCandidate,
) => Promise<CandidateResolutionResult>;

function buildResolvedCandidate(
  original: ResourceCandidate,
  resolved: {
    url: string;
    password?: string;
    driveBrand?: ResourceType;
    providerPayloadPatch?: Record<string, unknown>;
  },
): ResourceCandidate {
  const nextUrl = resolved.url.trim();
  const existingPassword =
    typeof original.providerPayload?.["password"] === "string" &&
    original.providerPayload["password"].trim() !== ""
      ? original.providerPayload["password"].trim()
      : undefined;
  const nextPassword =
    resolved.password !== undefined && resolved.password.trim() !== ""
      ? resolved.password.trim()
      : existingPassword;
  const existingBrand =
    typeof original.providerPayload?.["driveBrandHint"] === "string"
      ? (original.providerPayload["driveBrandHint"] as ResourceType)
      : undefined;
  const derivedBrand =
    resolved.driveBrand ?? brandOfUrl(nextUrl) ?? existingBrand;

  // 候选 ID 一致性硬不变量：原样保留 id、snapshotId、index、title、type、source
  return {
    ...original,
    id: original.id,
    snapshotId: original.snapshotId,
    index: original.index,
    title: original.title,
    type: original.type,
    source: original.source,
    providerPayload: {
      ...(original.providerPayload ?? {}),
      ...(resolved.providerPayloadPatch ?? {}),
      url: nextUrl,
      ...(nextPassword !== undefined ? { password: nextPassword } : {}),
      ...(derivedBrand !== undefined ? { driveBrandHint: derivedBrand } : {}),
    },
  };
}

/**
 * 在转存前按需解析社区候选真实链接。
 *
 * 执行铁律：
 * 1. 非延迟取链且 url 非空时 O(1) 原样放行（保障既有 PanSou/Nullbr/XiaoYa 零行为变更）；
 * 2. 演练模式（MEDIA_TRACK_REHEARSAL=1）阻断外网解锁；
 * 3. 前置检查 dead_links 中的 community:<source>:<slug>（24h TTL）；
 * 4. 走 CommunityUnlockStore.beginOrReuseUnlock() 原子校验缓存、并发租约与积分预算上限；
 * 5. 返回的新 ResourceCandidate 副本严格保留原始 id/snapshotId/index/title/type/source。
 */
export async function resolveCandidateForTransfer(input: {
  candidate: ResourceCandidate;
  context: CommunityResolveContext;
}): Promise<CandidateResolutionResult> {
  const { candidate, context } = input;
  const rawPayload = candidate.providerPayload ?? {};
  const rawUrl =
    typeof rawPayload["url"] === "string" ? rawPayload["url"].trim() : "";

  if (!isDeferredUnlockCandidate(rawPayload) && rawUrl !== "") {
    return { kind: "ready", candidate };
  }

  const community = readCommunityCandidatePayload(rawPayload);
  if (!community) {
    if (rawUrl !== "") {
      return { kind: "ready", candidate };
    }
    return {
      kind: "blocked",
      code: "COMMUNITY_CONFIG_MISSING",
      retryable: false,
      reason: "候选既无有效链接又缺少社区解锁元数据，无法转存",
    };
  }

  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    return {
      kind: "blocked",
      code: "REHEARSAL_BLOCKED",
      retryable: false,
      reason: "演练模式已禁用社区外网解锁",
    };
  }

  const source = community.communitySource;
  const slug = community.communitySlug;
  if (!source || !slug) {
    return {
      kind: "blocked",
      code: "COMMUNITY_CONFIG_MISSING",
      retryable: false,
      reason: "社区候选缺少源标识或资源唯一标识，无法执行按需解锁",
    };
  }

  const nowIso = context.now?.();
  const deadKey = communityDeadLinkKey(rawPayload);
  if (context.deadLinkStore && deadKey) {
    const deadKeys = new Set(
      await context.deadLinkStore.listDeadLinkKeys(
        nowIso ? { now: nowIso } : undefined,
      ),
    );
    if (deadKeys.has(deadKey.key)) {
      return {
        kind: "dead",
        key: deadKey.key,
        reason: "社区资源在 24 小时冷却期内，已跳过以防重复扣分",
      };
    }
  }

  const titleKey = buildCommunityTitleKey(
    context.mediaType,
    context.tmdbId,
    context.title,
  );
  const unlockCost = community.unlockCost ?? 0;

  const begin = await context.unlockStore.beginOrReuseUnlock({
    accountId: context.accountId,
    source,
    slug,
    tmdbId: context.tmdbId ?? null,
    mediaType: context.mediaType ? String(context.mediaType) : null,
    titleKey,
    unlockCost,
    budget: context.budget,
    ...(nowIso ? { now: nowIso } : {}),
    providerPayload: rawPayload,
  });

  if (begin.kind === "cached") {
    const cachedPassword =
      typeof begin.record.providerPayload["password"] === "string"
        ? (begin.record.providerPayload["password"] as string)
        : undefined;
    const cachedBrand =
      (begin.record.driveBrand as ResourceType | null) ??
      brandOfUrl(begin.url) ??
      community.driveBrandHint;
    return {
      kind: "ready",
      fromCache: true,
      candidate: buildResolvedCandidate(candidate, {
        url: begin.url,
        ...(cachedPassword ? { password: cachedPassword } : {}),
        ...(cachedBrand ? { driveBrand: cachedBrand } : {}),
        providerPayloadPatch: begin.record.providerPayload,
      }),
    };
  }

  if (begin.kind === "in_progress") {
    return {
      kind: "blocked",
      code: "COMMUNITY_UNLOCK_IN_PROGRESS",
      retryable: true,
      reason: "该社区资源正在解锁中，已跳过并发重复调用",
    };
  }

  if (begin.kind === "blocked") {
    return {
      kind: "blocked",
      code: begin.code,
      retryable: false,
      reason: begin.reason,
    };
  }

  const leaseUpdatedAt = begin.record.updatedAt;
  let unlockResult: CommunityUnlockResult;
  try {
    unlockResult = await context.unlocker.unlock({
      source,
      slug,
      unlockRef: community.unlockRef ?? slug,
      providerPayload: { ...rawPayload },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await context.unlockStore.markUnlockFailed({
      accountId: context.accountId,
      source,
      slug,
      reason: message,
      resetCost: true,
      expectedUpdatedAt: leaseUpdatedAt,
      ...(nowIso ? { now: nowIso } : {}),
    });
    return {
      kind: "blocked",
      code: "COMMUNITY_UNLOCK_FAILED",
      retryable: true,
      reason: message,
    };
  }

  if (unlockResult.ok) {
    const unlockedUrl = unlockResult.url.trim();
    if (!unlockedUrl) {
      const emptyReason = "社区解锁接口返回空链接";
      await context.unlockStore.markUnlockFailed({
        accountId: context.accountId,
        source,
        slug,
        reason: emptyReason,
        resetCost: true,
        expectedUpdatedAt: leaseUpdatedAt,
        ...(nowIso ? { now: nowIso } : {}),
      });
      return {
        kind: "blocked",
        code: "COMMUNITY_UNLOCK_FAILED",
        retryable: true,
        reason: emptyReason,
      };
    }

    const resolvedCandidate = buildResolvedCandidate(candidate, {
      url: unlockedUrl,
      ...(unlockResult.password !== undefined
        ? { password: unlockResult.password }
        : {}),
      ...(unlockResult.driveBrand !== undefined
        ? { driveBrand: unlockResult.driveBrand }
        : {}),
      ...(unlockResult.providerPayloadPatch !== undefined
        ? { providerPayloadPatch: unlockResult.providerPayloadPatch }
        : {}),
    });
    const resolvedBrand =
      unlockResult.driveBrand ??
      brandOfUrl(unlockedUrl) ??
      community.driveBrandHint ??
      null;

    await context.unlockStore.markUnlockSucceeded({
      accountId: context.accountId,
      source,
      slug,
      unlockedUrl,
      driveBrand: resolvedBrand,
      actualCost: unlockCost,
      providerPayload: resolvedCandidate.providerPayload,
      expectedUpdatedAt: leaseUpdatedAt,
      ...(unlockResult.expiresAt !== undefined
        ? { expiresAt: unlockResult.expiresAt }
        : {}),
      ...(nowIso ? { now: nowIso } : {}),
    });

    return {
      kind: "ready",
      fromCache: false,
      candidate: resolvedCandidate,
    };
  }

  const failedRecord = await context.unlockStore.markUnlockFailed({
    accountId: context.accountId,
    source,
    slug,
    reason: unlockResult.reason,
    resetCost: unlockResult.notCharged,
    expectedUpdatedAt: leaseUpdatedAt,
    ...(nowIso ? { now: nowIso } : {}),
  });

  if (unlockResult.deadLink) {
    if (failedRecord === null) {
      return {
        kind: "blocked",
        code: "COMMUNITY_UNLOCK_IN_PROGRESS",
        retryable: true,
        reason: "解锁租约已被其他并发任务接管",
      };
    }
    if (deadKey) {
      if (context.deadLinkStore) {
        await context.deadLinkStore.recordDeadLink({
          key: deadKey.key,
          kind: "community",
          reason: unlockResult.reason,
          permanent: false,
          ttlMs: COMMUNITY_DEAD_LINK_TTL_MS,
          ...(nowIso ? { now: nowIso } : {}),
        });
      }
      await context.unlockStore.invalidateCache(
        context.accountId,
        source,
        slug,
        unlockResult.reason,
        nowIso,
      );
      return {
        kind: "dead",
        key: deadKey.key,
        reason: unlockResult.reason,
      };
    }
  }

  return {
    kind: "blocked",
    code: "COMMUNITY_UNLOCK_FAILED",
    retryable: unlockResult.notCharged,
    reason: unlockResult.reason,
  };
}

/** 构造绑定好作品上下文的候选按需解析函数 */
export function createCandidateResolver(
  context: CommunityResolveContext,
): CandidateCommunityResolver {
  return (candidate) => resolveCandidateForTransfer({ candidate, context });
}
