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
import { isHdhiveAuthError } from "./hdhive-auth.js";
import {
  HdhiveClient,
  HdhiveProtocolError,
  type HdhiveClientOptions,
  type HdhiveResourceItem,
} from "./hdhive-client.js";
import type { CommunityCandidatePayload } from "./types.js";

export type HdhiveResourceProviderOptions = (
  | {
      client: HdhiveClient;
    }
  | (HdhiveClientOptions & {
      client?: undefined;
    })
) & {
  allowedTypes?: ReadonlySet<ResourceType> | readonly ResourceType[];
  now?: () => string;
  enabled?: boolean;
};

/**
 * HDHive（影巢）ResourceProvider 实现：
 * - `search()` 仅查询免费/公开或资源元数据，绝不调用按需解锁扣分接口；
 * - 免费且已直出链接的候选直接填充 `url`；付费或未直出链接的候选构造延迟取链占位；
 * - 按 `allowedTypes` 过滤已知目标网盘品牌且不在允许列表中的候选；
 * - 演练模式（`MEDIA_TRACK_REHEARSAL=1`）直接返回空快照且不污染健康态。
 */
export class HdhiveResourceProvider implements ResourceProvider {
  private readonly client: HdhiveClient;
  private readonly allowedTypes: ReadonlySet<ResourceType> | null;
  private readonly now: () => string;
  private readonly enabled: boolean;

  constructor(options: HdhiveResourceProviderOptions) {
    if ("client" in options && options.client) {
      this.client = options.client;
    } else {
      const { allowedTypes: _a, now: _n, enabled: _e, client: _c, ...clientOpts } = options;
      this.client = new HdhiveClient(clientOpts as HdhiveClientOptions);
    }
    this.allowedTypes = normalizeAllowedTypes(options.allowedTypes);
    this.now = options.now ?? (() => new Date().toISOString());
    this.enabled = options.enabled ?? true;
  }

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    const keyword = input.keyword.trim();
    const createdAt = this.now();

    if (process.env.MEDIA_TRACK_REHEARSAL === "1" || !this.enabled) {
      return buildSnapshot({
        keyword,
        workflowRunId: input.workflowRunId,
        items: [],
        createdAt,
        health: { status: "healthy", unhealthySources: [] },
      });
    }

    const mediaContext = input.mediaContext;
    const tmdbId =
      mediaContext?.tmdbId !== undefined &&
      Number.isFinite(mediaContext.tmdbId) &&
      mediaContext.tmdbId > 0
        ? Math.trunc(mediaContext.tmdbId)
        : undefined;

    if (tmdbId === undefined && !keyword) {
      return buildSnapshot({
        keyword,
        workflowRunId: input.workflowRunId,
        items: [],
        createdAt,
        health: { status: "healthy", unhealthySources: [] },
      });
    }

    try {
      const rawItems = await this.client.searchResources({
        ...(tmdbId !== undefined ? { tmdbId } : {}),
        ...(mediaContext?.mediaType ? { mediaType: mediaContext.mediaType } : {}),
        ...(keyword ? { keyword } : {}),
        ...(mediaContext?.seasonNumber !== undefined
          ? { seasonNumber: mediaContext.seasonNumber }
          : {}),
        ...(mediaContext?.seasons ? { seasons: mediaContext.seasons } : {}),
      });

      const filtered = rawItems.filter((item) => {
        const knownBrand = resolveKnownBrand(item);
        if (this.allowedTypes && knownBrand !== null && !this.allowedTypes.has(knownBrand)) {
          return false;
        }
        return true;
      });

      return buildSnapshot({
        keyword,
        workflowRunId: input.workflowRunId,
        items: filtered,
        createdAt,
        health: { status: "healthy", unhealthySources: [] },
      });
    } catch (error) {
      const status = resolveFailureStatus(error);
      return buildSnapshot({
        keyword,
        workflowRunId: input.workflowRunId,
        items: [],
        createdAt,
        health: {
          status,
          unhealthySources: ["hdhive"],
        },
      });
    }
  }
}

function resolveKnownBrand(item: HdhiveResourceItem): ResourceType | null {
  if (item.driveBrand) {
    return item.driveBrand;
  }
  if (item.url) {
    return brandOfUrl(item.url);
  }
  return null;
}

function resolveFailureStatus(error: unknown): "protocol_error" | "unreachable" {
  if (error instanceof HdhiveProtocolError) {
    return "protocol_error";
  }
  if (isHdhiveAuthError(error)) {
    return error.isProtocolError ? "protocol_error" : "unreachable";
  }
  return classifySourceFailure(error);
}

function normalizeAllowedTypes(
  input: ReadonlySet<ResourceType> | readonly ResourceType[] | undefined,
): ReadonlySet<ResourceType> | null {
  if (!input) {
    return null;
  }
  const set =
    input instanceof Set ? new Set(input) : new Set(input as readonly ResourceType[]);
  return set.size > 0 ? set : null;
}

function buildSnapshot(input: {
  keyword: string;
  workflowRunId: string | undefined;
  items: readonly HdhiveResourceItem[];
  createdAt: string;
  health: MergedSourceHealth;
}): ResourceSnapshot {
  const material = JSON.stringify({
    workflowRunId: input.workflowRunId ?? null,
    keyword: input.keyword,
    items: input.items.map((item) => ({
      slug: item.slug,
      unlockRef: item.unlockRef,
      title: item.title,
      url: item.url,
      requiresUnlock: item.requiresUnlock,
      unlockCost: item.unlockCost,
      driveBrand: item.driveBrand ?? null,
    })),
  });
  const hash = createHash("sha1").update(material).digest("hex").slice(0, 12);
  const snapshotId = input.workflowRunId
    ? `hdhive_${input.workflowRunId}_${hash}`
    : `hdhive_${hash}`;

  const candidates: ResourceCandidate[] = input.items.map((item, index) => {
    const knownBrand = resolveKnownBrand(item);
    const communityPayload: CommunityCandidatePayload = item.requiresUnlock
      ? {
          communitySource: "hdhive",
          communitySlug: item.slug,
          unlockRef: item.unlockRef,
          requiresUnlock: true,
          unlockCost: item.unlockCost,
          ...(knownBrand ? { driveBrandHint: knownBrand } : {}),
          url: "",
          ...(item.password ? { password: item.password } : {}),
          ...(item.sizeBytes !== null ? { sizeBytes: item.sizeBytes } : {}),
        }
      : {
          communitySource: "hdhive",
          communitySlug: item.slug,
          requiresUnlock: false,
          unlockCost: 0,
          ...(knownBrand ? { driveBrandHint: knownBrand } : {}),
          url: item.url,
          ...(item.password ? { password: item.password } : {}),
          ...(item.sizeBytes !== null ? { sizeBytes: item.sizeBytes } : {}),
        };

    return {
      id: `${snapshotId}_candidate_${index + 1}`,
      snapshotId,
      index,
      title: item.title,
      type: knownBrand ?? "manual",
      source: "hdhive",
      providerPayload: {
        ...communityPayload,
        source: "hdhive",
        ...(item.resolution ? { resolution: item.resolution } : {}),
        ...(item.datetime ? { datetime: item.datetime } : {}),
      },
    };
  });

  return {
    id: snapshotId,
    provider: "hdhive",
    keyword: input.keyword,
    candidates,
    createdAt: input.createdAt,
    sourceHealth: input.health,
  };
}
