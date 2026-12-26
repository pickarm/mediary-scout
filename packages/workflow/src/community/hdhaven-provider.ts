import { createHash } from "node:crypto";
import type { ResourceCandidate, ResourceSnapshot, ResourceType } from "../domain.js";
import type { ResourceProvider, ResourceSearchInput } from "../ports.js";
import { classifySourceFailure, type MergedSourceHealth } from "../resource-source-health.js";
import type { HdhavenClient } from "./hdhaven-client.js";
import { extractResolutionLabel } from "./protected-site-utils.js";

export interface HdhavenResourceProviderOptions {
  client: HdhavenClient;
  allowedTypes?: ReadonlySet<ResourceType> | readonly ResourceType[];
  magnetEnabled?: boolean;
  resultLimit?: number;
  now?: () => string;
}

export class HdhavenResourceProvider implements ResourceProvider {
  private readonly client: HdhavenClient;
  private readonly allowedTypes: ReadonlySet<ResourceType> | null;
  private readonly magnetEnabled: boolean;
  private readonly resultLimit: number;
  private readonly now: () => string;

  constructor(options: HdhavenResourceProviderOptions) {
    this.client = options.client;
    this.allowedTypes = options.allowedTypes ? new Set(options.allowedTypes) : null;
    this.magnetEnabled = Boolean(options.magnetEnabled);
    this.resultLimit = Math.max(1, Math.min(20, Math.trunc(options.resultLimit ?? 10)));
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    const keyword = (input.mediaContext?.title || input.keyword).trim();
    const createdAt = this.now();
    const snapshotId = `hdhaven_${createHash("sha1").update(`${input.workflowRunId}:${keyword}:${createdAt}`).digest("hex").slice(0, 12)}`;
    const tmdbId = input.mediaContext?.tmdbId;

    if (process.env.MEDIA_TRACK_REHEARSAL === "1" || !tmdbId || tmdbId <= 0) {
      return {
        id: snapshotId,
        provider: "hdhaven",
        keyword,
        candidates: [],
        createdAt,
        sourceHealth: { status: "healthy", unhealthySources: [] },
      };
    }

    const candidates: ResourceCandidate[] = [];
    let health: MergedSourceHealth = { status: "healthy", unhealthySources: [] };
    try {
      const items = await this.client.searchResources({
        tmdbId,
        mediaType: input.mediaContext?.mediaType === "movie" ? "movie" : "tv",
        includeMagnets: this.magnetEnabled && (!this.allowedTypes || this.allowedTypes.has("magnet")),
      });
      for (const item of items) {
        if (candidates.length >= this.resultLimit) break;
        if (this.allowedTypes && !this.allowedTypes.has(item.driveBrand)) continue;
        const idx = candidates.length;
        candidates.push({
          id: `${snapshotId}_c${idx}`,
          snapshotId,
          index: idx,
          title: item.title || keyword,
          type: item.driveBrand,
          source: "hdhaven",
          providerPayload: {
            communitySource: "hdhaven",
            communitySlug: item.slug,
            unlockRef: item.slug,
            requiresUnlock: !item.isUnlocked,
            unlockCost: item.unlockCost,
            driveBrandHint: item.driveBrand,
            url: item.url,
            ...(item.password ? { password: item.password } : {}),
            ...(item.sizeBytes !== null ? { sizeBytes: item.sizeBytes } : {}),
            ...(item.resolution || extractResolutionLabel(item.title)
              ? { resolution: item.resolution || extractResolutionLabel(item.title) }
              : {}),
          },
        });
      }
    } catch (error) {
      health = {
        status: classifySourceFailure(error),
        unhealthySources: ["hdhaven"],
      };
    }

    return {
      id: snapshotId,
      provider: "hdhaven",
      keyword,
      candidates,
      createdAt,
      sourceHealth: health,
    };
  }
}
