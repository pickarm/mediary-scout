import { createHash } from "node:crypto";
import { brandOfUrl } from "../acquisition-v2/resource-link.js";
import type {
  ResourceCandidate,
  ResourceSnapshot,
  ResourceType,
} from "../domain.js";
import type { ResourceProvider, ResourceSearchInput } from "../ports.js";
import {
  classifySourceFailure,
  type MergedSourceHealth,
} from "../resource-source-health.js";
import {
  JuyingAuthError,
  JuyingClient,
  JuyingProtocolError,
  type JuyingAccessResourceResult,
  type JuyingFetchFn,
  type JuyingResourceItem,
} from "./juying-client.js";
import type { CommunityCandidatePayload } from "./types.js";

export interface JuyingResourceProviderOptions {
  client?: JuyingClient;
  accountId?: string;
  baseUrl?: string;
  username?: string;
  password?: string;
  allowedTypes?: ReadonlySet<ResourceType> | readonly ResourceType[];
  fetchFn?: JuyingFetchFn;
  requestTimeoutMs?: number;
  now?: () => string;
  nowMs?: () => number;
}

export class JuyingResourceProvider implements ResourceProvider {
  private readonly client: JuyingClient | null;
  private readonly allowedTypes: ReadonlySet<ResourceType> | null;
  private readonly now: () => string;

  constructor(options: JuyingResourceProviderOptions) {
    this.allowedTypes = normalizeAllowedTypes(options.allowedTypes);
    this.now = options.now ?? (() => new Date().toISOString());

    if (options.client) {
      this.client = options.client;
      return;
    }

    const baseUrl = (options.baseUrl ?? "").trim();
    if (!baseUrl) {
      this.client = null;
      return;
    }

    this.client = new JuyingClient({
      ...(options.accountId ? { accountId: options.accountId } : {}),
      baseUrl,
      username: options.username ?? "",
      password: options.password ?? "",
      ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
      ...(options.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: options.requestTimeoutMs }
        : {}),
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    });
  }

  /**
   * 仅透传按需取链能力供解耦调用方使用；search() 阶段绝不会调用此方法。
   */
  async accessResource(resourceId: string): Promise<JuyingAccessResourceResult> {
    if (!this.client) {
      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: "聚影服务尚未配置",
      };
    }
    return this.client.accessResource(resourceId);
  }

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    const keyword = input.keyword.trim();
    const createdAt = this.now();

    if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
      return buildEmptySnapshot({
        keyword,
        workflowRunId: input.workflowRunId,
        createdAt,
        health: { status: "healthy", unhealthySources: [] },
      });
    }

    if (!this.client || !this.client.hasCredentials()) {
      return buildEmptySnapshot({
        keyword,
        workflowRunId: input.workflowRunId,
        createdAt,
        health: { status: "healthy", unhealthySources: [] },
      });
    }

    const mediaContext = input.mediaContext;
    const tmdbId =
      typeof mediaContext?.tmdbId === "number" &&
      Number.isFinite(mediaContext.tmdbId) &&
      mediaContext.tmdbId > 0
        ? Math.trunc(mediaContext.tmdbId)
        : undefined;

    if (!tmdbId && !keyword && !mediaContext?.title && !mediaContext?.originalTitle) {
      return buildEmptySnapshot({
        keyword,
        workflowRunId: input.workflowRunId,
        createdAt,
        health: { status: "healthy", unhealthySources: [] },
      });
    }

    try {
      const movie = await this.client.searchMovies({
        ...(tmdbId !== undefined ? { tmdbId } : {}),
        ...(mediaContext?.mediaType ? { mediaType: mediaContext.mediaType } : {}),
        ...(keyword ? { keyword } : {}),
        ...(mediaContext?.title ? { title: mediaContext.title } : {}),
        ...(mediaContext?.originalTitle ? { originalTitle: mediaContext.originalTitle } : {}),
        ...(mediaContext?.aliases ? { aliases: mediaContext.aliases } : {}),
        ...(mediaContext?.year !== undefined ? { year: mediaContext.year } : {}),
      });

      if (!movie) {
        return buildEmptySnapshot({
          keyword,
          workflowRunId: input.workflowRunId,
          createdAt,
          health: { status: "healthy", unhealthySources: [] },
        });
      }

      // 步骤 4a：仅拉取资源列表，绝不在 search() 内调用 /access/ 取链或扣分。
      const rawResources = await this.client.listMovieResources(movie.id);
      const filteredResources = this.filterAndNormalizeResources(rawResources);

      return buildSnapshot({
        keyword,
        workflowRunId: input.workflowRunId,
        createdAt,
        resources: filteredResources,
        health: { status: "healthy", unhealthySources: [] },
      });
    } catch (error) {
      const status =
        error instanceof JuyingAuthError || error instanceof JuyingProtocolError
          ? "protocol_error"
          : classifySourceFailure(error);
      return buildEmptySnapshot({
        keyword,
        workflowRunId: input.workflowRunId,
        createdAt,
        health: {
          status,
          unhealthySources: ["juying"],
        },
      });
    }
  }

  private filterAndNormalizeResources(
    resources: readonly JuyingResourceItem[],
  ): NormalizedJuyingCandidate[] {
    const out: NormalizedJuyingCandidate[] = [];
    const seenSlugs = new Set<string>();

    for (const item of resources) {
      const slug = item.id.trim();
      if (!slug || seenSlugs.has(slug)) {
        continue;
      }

      const directFreeUrl = !item.requiresUnlock && item.url ? item.url : "";
      if (directFreeUrl) {
        const resolvedType = brandOfUrl(directFreeUrl) ?? item.driveBrand;
        if (!resolvedType) {
          continue;
        }
        if (this.allowedTypes && !this.allowedTypes.has(resolvedType)) {
          continue;
        }

        seenSlugs.add(slug);
        out.push({
          slug,
          title: item.title,
          type: resolvedType,
          url: directFreeUrl,
          password: item.password,
          requiresUnlock: false,
          unlockCost: 0,
          driveBrandHint: resolvedType,
          sizeBytes: item.sizeBytes,
          resolution: item.resolution,
          datetime: item.datetime,
        });
        continue;
      }

      // 需按需取链或消耗积分：构造延迟取链占位候选，不触发 /access/
      const driveBrandHint = item.driveBrand;
      if (this.allowedTypes && driveBrandHint && !this.allowedTypes.has(driveBrandHint)) {
        continue;
      }

      seenSlugs.add(slug);
      out.push({
        slug,
        title: item.title,
        type: driveBrandHint ?? "manual",
        url: "",
        password: item.password,
        requiresUnlock: true,
        unlockCost: item.unlockCost,
        driveBrandHint,
        sizeBytes: item.sizeBytes,
        resolution: item.resolution,
        datetime: item.datetime,
      });
    }

    return out;
  }
}

interface NormalizedJuyingCandidate {
  slug: string;
  title: string;
  type: ResourceType;
  url: string;
  password: string;
  requiresUnlock: boolean;
  unlockCost: number;
  driveBrandHint: ResourceType | null;
  sizeBytes: number | null;
  resolution: string;
  datetime: string;
}

function normalizeAllowedTypes(
  input: ReadonlySet<ResourceType> | readonly ResourceType[] | undefined,
): ReadonlySet<ResourceType> | null {
  if (!input) return null;
  const set =
    input instanceof Set ? new Set(input) : new Set(input as readonly ResourceType[]);
  return set.size > 0 ? set : null;
}

function buildEmptySnapshot(input: {
  keyword: string;
  workflowRunId: string | undefined;
  createdAt: string;
  health: MergedSourceHealth;
}): ResourceSnapshot {
  return buildSnapshot({
    keyword: input.keyword,
    workflowRunId: input.workflowRunId,
    createdAt: input.createdAt,
    resources: [],
    health: input.health,
  });
}

function buildSnapshot(input: {
  keyword: string;
  workflowRunId: string | undefined;
  createdAt: string;
  resources: readonly NormalizedJuyingCandidate[];
  health: MergedSourceHealth;
}): ResourceSnapshot {
  const material = JSON.stringify({
    workflowRunId: input.workflowRunId ?? null,
    keyword: input.keyword,
    resources: input.resources.map((r) => ({
      slug: r.slug,
      title: r.title,
      type: r.type,
      url: r.url,
      requiresUnlock: r.requiresUnlock,
      unlockCost: r.unlockCost,
      driveBrandHint: r.driveBrandHint,
    })),
  });
  const hash = createHash("sha1").update(material).digest("hex").slice(0, 12);
  const snapshotId = input.workflowRunId
    ? `juying_${input.workflowRunId}_${hash}`
    : `juying_${hash}`;

  const candidates: ResourceCandidate[] = input.resources.map((item, index) => {
    const communityPayload: CommunityCandidatePayload = {
      communitySource: "juying",
      communitySlug: item.slug,
      ...(item.requiresUnlock ? { unlockRef: item.slug } : {}),
      requiresUnlock: item.requiresUnlock,
      unlockCost: item.unlockCost,
      ...(item.driveBrandHint ? { driveBrandHint: item.driveBrandHint } : {}),
      url: item.url,
      ...(item.password ? { password: item.password } : {}),
      ...(item.sizeBytes !== null ? { sizeBytes: item.sizeBytes } : {}),
    };

    return {
      id: `${snapshotId}_candidate_${index + 1}`,
      snapshotId,
      index,
      title: item.title,
      type: item.type,
      source: "juying",
      providerPayload: {
        ...communityPayload,
        ...(item.resolution ? { resolution: item.resolution } : {}),
        ...(item.datetime ? { datetime: item.datetime } : {}),
        source: "juying",
      },
    };
  });

  return {
    id: snapshotId,
    provider: "juying",
    keyword: input.keyword,
    candidates,
    createdAt: input.createdAt,
    sourceHealth: input.health,
  };
}
