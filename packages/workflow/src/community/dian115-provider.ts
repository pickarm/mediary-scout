import { createHash } from "node:crypto";
import type { ResourceCandidate, ResourceSnapshot, ResourceType } from "../domain.js";
import type { ResourceProvider, ResourceSearchInput } from "../ports.js";
import { classifySourceFailure, type MergedSourceHealth } from "../resource-source-health.js";
import type { Dian115Client } from "./dian115-client.js";
import { extractResolutionLabel } from "./protected-site-utils.js";

export interface Dian115ResourceProviderOptions {
  client: Dian115Client;
  allowedTypes?: ReadonlySet<ResourceType> | readonly ResourceType[];
  resultLimit?: number;
  now?: () => string;
}

export class Dian115ResourceProvider implements ResourceProvider {
  private readonly client: Dian115Client;
  private readonly allowedTypes: ReadonlySet<ResourceType> | null;
  private readonly resultLimit: number;
  private readonly now: () => string;

  constructor(options: Dian115ResourceProviderOptions) {
    this.client = options.client;
    this.allowedTypes = options.allowedTypes ? new Set(options.allowedTypes) : null;
    this.resultLimit = Math.max(1, Math.min(20, Math.trunc(options.resultLimit ?? 10)));
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    const keyword = (input.mediaContext?.title || input.keyword).trim();
    const createdAt = this.now();
    const snapshotId = `dian115_${createHash("sha1").update(`${input.workflowRunId}:${keyword}:${createdAt}`).digest("hex").slice(0, 12)}`;
    const tmdbId = input.mediaContext?.tmdbId;

    if (
      process.env.MEDIA_TRACK_REHEARSAL === "1" ||
      !tmdbId ||
      tmdbId <= 0 ||
      (this.allowedTypes && !this.allowedTypes.has("115"))
    ) {
      return {
        id: snapshotId,
        provider: "dian115",
        keyword,
        candidates: [],
        createdAt,
        sourceHealth: { status: "healthy", unhealthySources: [] },
      };
    }

    const candidates: ResourceCandidate[] = [];
    let health: MergedSourceHealth = { status: "healthy", unhealthySources: [] };
    try {
      const shares = await this.client.searchResources({
        tmdbId,
        mediaType: input.mediaContext?.mediaType === "movie" ? "movie" : "tv",
        season: input.mediaContext?.seasonNumber ?? 1,
      });
      for (const share of shares) {
        if (candidates.length >= this.resultLimit) break;
        const idx = candidates.length;
        candidates.push({
          id: `${snapshotId}_c${idx}`,
          snapshotId,
          index: idx,
          title: share.title || keyword,
          type: "115",
          source: "dian115",
          providerPayload: {
            communitySource: "dian115",
            communitySlug: String(share.shareId),
            unlockRef: `${share.shareId}:${share.resourceId}`,
            requiresUnlock: !share.isUnlocked,
            unlockCost: share.unlockCost,
            driveBrandHint: "115",
            url: share.url,
            ...(share.password ? { password: share.password } : {}),
            ...(share.sizeBytes !== null ? { sizeBytes: share.sizeBytes } : {}),
            ...(extractResolutionLabel(share.title)
              ? { resolution: extractResolutionLabel(share.title) }
              : {}),
          },
        });
      }
    } catch (error) {
      health = {
        status: classifySourceFailure(error),
        unhealthySources: ["dian115"],
      };
    }

    return {
      id: snapshotId,
      provider: "dian115",
      keyword,
      candidates,
      createdAt,
      sourceHealth: health,
    };
  }
}
