import {
  DEFAULT_ACCOUNT_ID,
  type ResourceCandidate,
  type ResourceType,
  type TransferAttempt,
} from "../domain.js";
import {
  isDeferredUnlockCandidate,
  readCommunityCandidatePayload,
} from "../community/types.js";
import type { CommunityUnlockStore } from "../community/unlock-cache-store.js";
import type { StorageExecutor } from "../ports.js";
import { isBrandStorageAuthError } from "../storage-auth-error.js";
import type { CandidateRegistry } from "./candidate-registry.js";
import type { CandidateCommunityResolver } from "./candidate-resolver.js";
import {
  COMMUNITY_DEAD_LINK_TTL_MS,
  communityDeadLinkKey,
  deadLinkKey,
  deadLinkReason,
  GUANGYA_DEAD_LINK_TTL_MS,
  isCommunityShareDeathMessage,
  UNRESOLVED_MAGNET_DEAD_LINK_TTL_MS,
  type DeadLinkStore,
} from "./dead-links.js";
import { brandOfUrl, storageProviderForResourceType } from "./resource-link.js";
import { VIDEO_EXTENSION_REGEX } from "../video-extensions.js";
import type { SimTreeFile, StorageV2, SubtitleLandingResult, TransferAttemptResult } from "./storage-115-simulator.js";

/**
 * Phase 6 — the real 115 executor as a StorageV2. It maps the V2 sandbox's tool
 * surface onto the fail-loud Storage115Executor: transfers resolve the candidate
 * from the shared registry (the agent only ever passes ids), and the executor's
 * own write-scope / protected-dir / risk-control guards stay in force underneath.
 */
const VIDEO_EXTENSIONS = VIDEO_EXTENSION_REGEX;
const SUBTITLE_EXTENSIONS = /\.(srt|ass|ssa|sub|idx|vtt|sup|smi)$/i;
const MAGNET_CAPABLE_PROVIDERS = new Set(["pan115", "guangya", "pan123"]);

/** Consecutive per-file landing failures after which the rest of a package is
 *  skipped on the per-file fallback path. Each failed landing costs real drive
 *  API calls (offline task + materialization polls + cleanup) and a dead assrt
 *  package fails file after file the same way; a success resets the counter so
 *  mixed flakiness still lands. A brand with a batch method owns this policy
 *  itself (115 stops SUBMITTING after 3 rejections and polls once per round). */
const MAX_CONSECUTIVE_SUBTITLE_FAILURES = 3;

export function isBrandCompatibleWithStorageProvider(
  brand: Exclude<ResourceType, "manual"> | null,
  storageProvider: string | undefined,
): boolean {
  if (!brand || !storageProvider) {
    return true;
  }
  if (brand === "magnet") {
    return MAGNET_CAPABLE_PROVIDERS.has(storageProvider);
  }
  const expectedProvider = storageProviderForResourceType(brand);
  return expectedProvider === null || expectedProvider === storageProvider;
}

/** 解锁后的真实网盘链接与预选网盘品牌不一致时抛出，交由多盘协调器无损重路由（不写死链、不误调错盘） */
export class CommunityBrandMismatchError extends Error {
  readonly candidate: ResourceCandidate;
  readonly unlockedUrl: string;
  readonly brand: Exclude<ResourceType, "manual">;
  readonly storageProvider: string;

  constructor(input: {
    candidate: ResourceCandidate;
    unlockedUrl: string;
    brand: Exclude<ResourceType, "manual">;
    storageProvider: string;
  }) {
    super(
      `SANDBOX_NO_COMPATIBLE_DRIVE: 候选 ${input.candidate.id} 解锁出的链接属于 ${input.brand}，与当前网盘 ${input.storageProvider} 不兼容`,
    );
    this.name = "CommunityBrandMismatchError";
    this.candidate = input.candidate;
    this.unlockedUrl = input.unlockedUrl;
    this.brand = input.brand;
    this.storageProvider = input.storageProvider;
  }
}

export type PrepareTransferResolution =
  | {
      status: "ready";
      candidate: ResourceCandidate;
      url: string;
      driveBrand?: ResourceType;
      sizeBytes?: number;
    }
  | {
      status: "failed";
      providerMessage: string;
    };

export interface RealStorageV2Options {
  executor: StorageExecutor;
  registry: CandidateRegistry;
  workflowRunId: string;
  /** When set, a transfer PROVEN dead (115 fail-loud / magnet-no-秒传) records the
   *  link so future PanSou searches filter it out before the agent sees it (#15). */
  deadLinkStore?: DeadLinkStore;
  /** 所属账号 ID，用于社区死链触发时联动失效 community_unlock_cache */
  accountId?: string;
  /** 当前存储执行器对应的网盘品牌（如 "pan115" | "quark"），用于阻止跨品牌错盘转存与误杀死链 */
  storageProvider?: string;
  /** 社区延迟取链/按需解锁解析器 */
  communityResolver?: CandidateCommunityResolver;
  /** 社区解锁缓存仓库（仅用于网盘证实死链时失效旧缓存） */
  communityUnlockStore?: Pick<CommunityUnlockStore, "invalidateCache">;
}

export class RealStorageV2 implements StorageV2 {
  private readonly executor: StorageExecutor;
  private readonly registry: CandidateRegistry;
  private readonly workflowRunId: string;
  private readonly deadLinkStore: DeadLinkStore | undefined;
  private readonly accountId: string;
  private readonly storageProvider: string | undefined;
  private readonly communityResolver: CandidateCommunityResolver | undefined;
  private readonly communityUnlockStore: Pick<CommunityUnlockStore, "invalidateCache"> | undefined;
  private readonly recordedAttempts: TransferAttempt[] = [];
  private readonly preparedCandidates = new Map<string, ResourceCandidate>();

  constructor(options: RealStorageV2Options) {
    this.executor = options.executor;
    this.registry = options.registry;
    this.workflowRunId = options.workflowRunId;
    this.deadLinkStore = options.deadLinkStore;
    this.accountId = options.accountId ?? DEFAULT_ACCOUNT_ID;
    this.storageProvider = options.storageProvider;
    this.communityResolver = options.communityResolver;
    this.communityUnlockStore = options.communityUnlockStore;
  }

  /** Every transfer attempt this run, for the workflow to persist. */
  attempts(): TransferAttempt[] {
    return [...this.recordedAttempts];
  }

  /** Classify a candidate's link from its recorded payload url: a fail-loud
   *  转存分享 (115/夸克/天翼/123/光鸭 — a dead share errors back immediately) vs a
   *  magnet (silent — success only via the landing point) vs unknown.
   *  transferUntilLanded iterates ONLY "share" candidates (its loop is sound only
   *  when death is loud). Brand share shapes are delegated to each brand's OWN
   *  parser — the same one its executor transfers with — so this classifier can
   *  never drift from what actually transfers (no second domain list). */
  candidateLinkKind(candidateId: string): "share" | "magnet" | "unknown" {
    const candidate = this.registry.get(candidateId);
    const payload = candidate?.providerPayload;
    const url = String(payload?.["url"] ?? "").trim();
    if (url) {
      const brand = brandOfUrl(url);
      if (brand === "magnet") return "magnet";
      if (brand !== null) return "share";
    }
    const community = readCommunityCandidatePayload(payload);
    if (
      community &&
      (community.requiresUnlock === true || community.communitySource !== undefined)
    ) {
      if (community.driveBrandHint === "magnet" || candidate?.type === "magnet") {
        return "magnet";
      }
      return "share";
    }
    return "unknown";
  }

  /**
   * 为多盘协调器提供前置按需解锁钩子：在目标盘建目录与执行 transfer 之前先解析真实链接，
   * 以便发现无 hint 或跨品牌解锁时立即重路由至兼容网盘。
   */
  async prepareCandidateForTransfer(candidateId: string): Promise<PrepareTransferResolution> {
    const candidate = this.registry.get(candidateId);
    if (!candidate) {
      throw new Error(
        `REAL_STORAGE_CANDIDATE_NOT_REGISTERED: ${candidateId} was never observed in a search this run`,
      );
    }
    return this.resolveCandidateInternal(candidateId, candidate);
  }

  private async resolveCandidateInternal(
    lookupId: string,
    candidate: ResourceCandidate,
  ): Promise<PrepareTransferResolution> {
    const cachedPrepared = this.preparedCandidates.get(candidate.id);
    if (cachedPrepared) {
      return this.readyPreparation(cachedPrepared);
    }

    const rawPayload = candidate.providerPayload ?? {};
    const rawUrl = typeof rawPayload["url"] === "string" ? rawPayload["url"].trim() : "";
    const needsResolution =
      this.communityResolver !== undefined &&
      (isDeferredUnlockCandidate(rawPayload) || rawUrl === "");

    if (!needsResolution) {
      return this.readyPreparation(candidate);
    }

    const resolution = await this.communityResolver!(candidate);
    if (resolution.kind === "ready") {
      this.preparedCandidates.set(candidate.id, resolution.candidate);
      this.registry.record(
        resolution.candidate,
        lookupId !== resolution.candidate.id ? lookupId : undefined,
      );
      return this.readyPreparation(resolution.candidate);
    }

    const providerMessage =
      resolution.kind === "dead"
        ? `COMMUNITY_RESOURCE_DEAD: ${resolution.reason}`
        : `${resolution.code}: ${resolution.reason}`;
    this.recordedAttempts.push({
      id: `${this.workflowRunId}_transfer_${this.recordedAttempts.length + 1}`,
      workflowRunId: this.workflowRunId,
      candidateId: candidate.id,
      status: "failed",
      providerMessage,
      materializedFileIds: [],
    });
    return {
      status: "failed",
      providerMessage,
    };
  }

  private readyPreparation(candidate: ResourceCandidate): Extract<PrepareTransferResolution, { status: "ready" }> {
    const payload = candidate.providerPayload ?? {};
    const url = typeof payload["url"] === "string" ? payload["url"].trim() : "";
    const rawBrand = payload["driveBrandHint"];
    const driveBrand =
      (url ? brandOfUrl(url) : null) ??
      (typeof rawBrand === "string" ? (rawBrand as ResourceType) : undefined);
    const rawSize = payload["sizeBytes"];
    const sizeBytes =
      typeof rawSize === "number" && Number.isFinite(rawSize) && rawSize > 0
        ? rawSize
        : undefined;
    return {
      status: "ready",
      candidate,
      url,
      ...(driveBrand !== undefined ? { driveBrand } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    };
  }

  /**
   * 死链记录（严格拆分为两条独立分支，严禁在 !identity 处提前短路）：
   * 1. 原网盘死链分支（115 / magnet / guangya）；
   * 2. 社区源死链分支（覆盖夸克/UC/天翼/123/115/光鸭/磁力全品牌）：
   *    写入 community:<source>:<slug>（24h TTL）并同步失效 community_unlock_cache。
   */
  private async maybeRecordDeadLink(
    candidate: ResourceCandidate,
    attempt: TransferAttempt,
  ): Promise<void> {
    const url = String(candidate.providerPayload?.["url"] ?? "");
    const identity = deadLinkKey(url);

    // 分支 ①：原网盘死链分支
    if (this.deadLinkStore && identity) {
      const reason = deadLinkReason(attempt, identity.kind);
      if (reason !== null) {
        const permanent = identity.kind === "pan115";
        const ttlMs =
          identity.kind === "guangya"
            ? GUANGYA_DEAD_LINK_TTL_MS
            : !permanent && /name == infohash/.test(reason)
              ? UNRESOLVED_MAGNET_DEAD_LINK_TTL_MS
              : undefined;
        await this.deadLinkStore.recordDeadLink({
          key: identity.key,
          kind: identity.kind,
          reason,
          permanent,
          ...(ttlMs === undefined ? {} : { ttlMs }),
        });
      }
    }

    // 分支 ②：社区源死链分支（覆盖六大网盘与磁力全品牌）
    const communityIdentity = communityDeadLinkKey(candidate.providerPayload);
    if (!communityIdentity) {
      return;
    }
    const communityPayload = readCommunityCandidatePayload(candidate.providerPayload);
    const source = communityPayload?.communitySource;
    const slug = communityPayload?.communitySlug;
    if (!source || !slug) {
      return;
    }

    const originalReason = identity ? deadLinkReason(attempt, identity.kind) : null;
    const communityReason =
      originalReason ??
      (isCommunityShareDeathMessage(attempt, identity?.kind)
        ? (attempt.providerMessage ?? "").trim() || "社区分享链接已失效"
        : null);
    if (communityReason === null) {
      return;
    }

    if (this.deadLinkStore) {
      await this.deadLinkStore.recordDeadLink({
        key: communityIdentity.key,
        kind: "community",
        reason: communityReason,
        permanent: false,
        ttlMs: COMMUNITY_DEAD_LINK_TTL_MS,
      });
    }
    if (this.communityUnlockStore) {
      await this.communityUnlockStore.invalidateCache(
        this.accountId,
        source,
        slug,
        communityReason,
      );
    }
  }

  async createDirectory(input: { name: string; parentId: string }): Promise<string> {
    return this.executor.createDirectory(input);
  }

  async transferCandidate(input: {
    candidateId: string;
    intoDirectoryId: string;
  }): Promise<TransferAttemptResult> {
    const candidate = this.registry.get(input.candidateId);
    if (!candidate) {
      throw new Error(
        `REAL_STORAGE_CANDIDATE_NOT_REGISTERED: ${input.candidateId} was never observed in a search this run`,
      );
    }

    const prepared = await this.resolveCandidateInternal(input.candidateId, candidate);
    if (prepared.status === "failed") {
      return {
        status: "failed",
        materializedFileIds: [],
        providerMessage: prepared.providerMessage,
      };
    }

    const effectiveCandidate = prepared.candidate;
    this.preparedCandidates.delete(candidate.id);
    const effectiveUrl = prepared.url;
    const effectiveBrand = effectiveUrl ? brandOfUrl(effectiveUrl) : null;

    if (
      this.storageProvider &&
      effectiveBrand !== null &&
      !isBrandCompatibleWithStorageProvider(effectiveBrand, this.storageProvider)
    ) {
      // 严禁在错盘调用 executor.transfer() 或误写 dead_links
      throw new CommunityBrandMismatchError({
        candidate: effectiveCandidate,
        unlockedUrl: effectiveUrl,
        brand: effectiveBrand,
        storageProvider: this.storageProvider,
      });
    }

    const attempt = await this.executor.transfer({
      workflowRunId: this.workflowRunId,
      directoryId: input.intoDirectoryId,
      candidate: effectiveCandidate,
    });
    this.recordedAttempts.push(attempt);
    await this.maybeRecordDeadLink(effectiveCandidate, attempt);
    // Only a real materialization counts as success; no_target_change (115 has no
    // cached copy) is a miss the agent must recover from, surfaced as failed +
    // an empty reread. Layer-1: surface providerMessage so the agent sees WHY.
    // The noTargetChange flag rides along so brand-agnostic callers can tell a
    // silent-late async copy (123 — possible FALSE miss) from a loud dead link.
    return {
      status: attempt.status === "succeeded" ? "succeeded" : "failed",
      materializedFileIds: attempt.materializedFileIds,
      ...(attempt.status === "no_target_change" ? { noTargetChange: true as const } : {}),
      ...(attempt.providerMessage ? { providerMessage: attempt.providerMessage } : {}),
    };
  }

  /** Whole-package subtitle landing. Batch-capable executor (115) → one call;
   *  otherwise (光鸭) loop the per-file method under the consecutive-failure
   *  abort. Either way the attempts stay OUT of attempts(): their synthetic
   *  `subtitle:<filename>` candidateIds belong to no snapshot, and persisting them
   *  would abort the run's snapshot save after the video already landed. */
  async transferSubtitleUrls(input: {
    files: Array<{ url: string; filename: string }>;
    intoDirectoryId: string;
  }): Promise<SubtitleLandingResult[]> {
    // Unlike transferCandidate, the subtitle path has no iterate-on-failure consumer
    // (nothing burns "the next candidate" on a miss), so `noTargetChange` is
    // deliberately NOT propagated here — status collapsed to succeeded/failed is all
    // the agent needs to decide keep-going vs. give-up on a soft goal.
    const toResult = (filename: string, attempt: TransferAttempt): SubtitleLandingResult => ({
      filename,
      status: attempt.status === "succeeded" ? "succeeded" : "failed",
      materializedFileIds: attempt.materializedFileIds,
      ...(attempt.materializedNames?.[0] ? { landedFilename: attempt.materializedNames[0] } : {}),
      ...(attempt.providerMessage ? { providerMessage: attempt.providerMessage } : {}),
    });
    if (this.executor.transferSubtitleUrls) {
      let attempts: TransferAttempt[];
      try {
        attempts = await this.executor.transferSubtitleUrls({
          files: input.files,
          directoryId: input.intoDirectoryId,
          workflowRunId: this.workflowRunId,
        });
      } catch (error) {
        // A batch-level throw (write-scope violation, a before-snapshot listTree the
        // guard refused, …) kills the whole package at once. Subtitles are a SOFT
        // goal — the sandbox promises the agent {status:"failed"}, never an {error}
        // — so map it to the same per-file soft failure the fallback loop produces
        // for a thrown per-file error. EXCEPT a dead cookie/token: that is not a
        // landing miss, and softening it would hide the one error the worker freezes
        // the drive on (the video path's transfer() lets it out the same way).
        if (isBrandStorageAuthError(error)) {
          throw error;
        }
        return input.files.map((file) => ({
          filename: file.filename,
          status: "failed" as const,
          materializedFileIds: [],
          providerMessage: error instanceof Error ? error.message : String(error),
        }));
      }
      // The port contract is one attempt per input file, in input order. A brand that
      // drops a file instead of marking it failed would otherwise surface as a bare
      // TypeError that asEvidence turns into an inscrutable {error} for the agent —
      // fail loud by name instead. (Order cannot be cross-checked via candidateId: the
      // 115 executor rewrites it for path-y filenames.) NOT caught by the wrapper
      // above: a contract violation stays loud.
      if (attempts.length !== input.files.length) {
        throw new Error(
          `REAL_STORAGE_SUBTITLE_BATCH_ARITY: executor returned ${attempts.length} attempts for ${input.files.length} files — ` +
            `transferSubtitleUrls must return one attempt per input file, in input order`,
        );
      }
      return input.files.map((file, index) => toResult(file.filename, attempts[index]!));
    }
    if (!this.executor.transferSubtitleUrl) {
      throw new Error("REAL_STORAGE_NO_SUBTITLE_SUPPORT: this storage brand has no transferSubtitleUrl");
    }
    const results: SubtitleLandingResult[] = [];
    let consecutiveFailures = 0;
    let lastError: string | undefined;
    let abortMessage: string | null = null;
    for (let i = 0; i < input.files.length; i += 1) {
      const file = input.files[i]!;
      if (abortMessage !== null) {
        results.push({ filename: file.filename, status: "failed", materializedFileIds: [], providerMessage: abortMessage });
        continue;
      }
      let result: SubtitleLandingResult;
      try {
        result = toResult(
          file.filename,
          await this.executor.transferSubtitleUrl({
            url: file.url,
            filename: file.filename,
            directoryId: input.intoDirectoryId,
            workflowRunId: this.workflowRunId,
          }),
        );
      } catch (error) {
        if (isBrandStorageAuthError(error)) {
          throw error; // dead credential ≠ a landing miss (see the batch catch)
        }
        result = {
          filename: file.filename,
          status: "failed",
          materializedFileIds: [],
          providerMessage: error instanceof Error ? error.message : String(error),
        };
      }
      results.push(result);
      if (result.status === "succeeded") {
        consecutiveFailures = 0;
        continue;
      }
      consecutiveFailures += 1;
      if (result.providerMessage) {
        lastError = result.providerMessage;
      }
      if (consecutiveFailures >= MAX_CONSECUTIVE_SUBTITLE_FAILURES) {
        // Only when files actually remain: when the third consecutive failure is the
        // LAST file nothing was skipped, so the file's own message stands (no
        // "剩余 0 个未尝试" lie riding out to the agent as this package's error).
        const remaining = input.files.length - i - 1;
        if (remaining > 0) {
          abortMessage =
            `已连续 ${MAX_CONSECUTIVE_SUBTITLE_FAILURES} 个字幕文件落盘失败,提前中止(剩余 ${remaining} 个未尝试)。` +
            `字幕是软目标——不要重试,带着已落的继续,或直接只交付视频。${lastError ? ` 最后错误: ${lastError}` : ""}`;
        }
      }
    }
    return results;
  }

  async listTree(input: { directoryId: string; maxDepth?: number }): Promise<SimTreeFile[]> {
    const tree = await this.executor.listTree({
      directoryId: input.directoryId,
      ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
    });
    return tree.map((file) => ({
      id: file.providerFileId,
      path: file.path,
      sizeBytes: file.sizeBytes,
      isVideo: VIDEO_EXTENSIONS.test(file.path),
      isSubtitle: SUBTITLE_EXTENSIONS.test(file.path),
    }));
  }

  async listSubdirectories(input: { directoryId: string; maxDepth?: number }): Promise<Array<{ id: string; path: string }>> {
    return this.executor.listSubdirectories({
      directoryId: input.directoryId,
      ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
    });
  }

  async moveFiles(input: { fileIds: string[]; targetDirectoryId: string }): Promise<{ moved: string[] }> {
    return this.executor.moveFiles(input);
  }

  async renameFile(input: { directoryId: string; fileId: string; newName: string }): Promise<void> {
    return this.executor.renameFile(input);
  }

  async deleteFiles(input: { directoryId: string; fileIds: string[] }): Promise<{ deleted: string[] }> {
    return this.executor.deleteFiles(input);
  }

  async removeDirectory(input: { directoryId: string }): Promise<{ removed: string[] }> {
    const result = await this.executor.removeDirectory(input.directoryId);
    return { removed: result.removed ? [input.directoryId] : [] };
  }
}
