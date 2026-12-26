import { createHash } from "node:crypto";
import type { ResourceCandidate, ResourceSnapshot, ResourceType } from "../domain.js";
import type { ResourceProvider, ResourceSearchInput } from "../ports.js";
import { classifySourceFailure, type MergedSourceHealth } from "../resource-source-health.js";
import type { WoniuClient } from "./woniu-client.js";
import { extractResolutionLabel, parseHumanSizeToBytes, titleMatchesKeyword } from "./protected-site-utils.js";

export interface WoniuResourceProviderOptions {
  client: WoniuClient;
  allowedTypes?: ReadonlySet<ResourceType> | readonly ResourceType[];
  resultLimit?: number;
  now?: () => string;
}

export class WoniuResourceProvider implements ResourceProvider {
  private readonly client: WoniuClient;
  private readonly allowedTypes: ReadonlySet<ResourceType> | null;
  private readonly resultLimit: number;
  private readonly now: () => string;

  constructor(options: WoniuResourceProviderOptions) {
    this.client = options.client;
    this.allowedTypes = options.allowedTypes ? new Set(options.allowedTypes) : null;
    this.resultLimit = Math.max(1, Math.min(20, Math.trunc(options.resultLimit ?? 10)));
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    const keyword = (input.mediaContext?.title || input.keyword).trim();
    const createdAt = this.now();
    const snapshotId = `woniu_${createHash("sha1").update(`${input.workflowRunId}:${keyword}:${createdAt}`).digest("hex").slice(0, 12)}`;

    if (process.env.MEDIA_TRACK_REHEARSAL === "1" || !keyword) {
      return {
        id: snapshotId,
        provider: "woniu",
        keyword,
        candidates: [],
        createdAt,
        sourceHealth: { status: "healthy", unhealthySources: [] },
      };
    }

    const candidates: ResourceCandidate[] = [];
    const seenUrls = new Set<string>();
    const matchKeywords = [
      input.mediaContext?.title,
      input.mediaContext?.originalTitle,
      input.keyword,
    ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    let health: MergedSourceHealth = { status: "healthy", unhealthySources: [] };

    try {
      const cards = await this.client.searchVods(keyword);
      const matched = cards.filter((c) => titleMatchesKeyword(c.title, matchKeywords)).slice(0, 2);
      const targets = matched.length > 0 ? matched : cards.slice(0, 1);
      for (const card of targets) {
        if (candidates.length >= this.resultLimit) break;
        const links = await this.client.getVodDetail(card.vodId);
        for (const link of links) {
          if (candidates.length >= this.resultLimit) break;
          if (this.allowedTypes && !this.allowedTypes.has(link.brand)) continue;
          if (seenUrls.has(link.url)) continue;
          seenUrls.add(link.url);
          const idx = candidates.length;
          const sizeBytes = parseHumanSizeToBytes(link.title) ?? parseHumanSizeToBytes(link.rawMeta);
          candidates.push({
            id: `${snapshotId}_c${idx}`,
            snapshotId,
            index: idx,
            title: link.title || card.title,
            type: link.brand,
            source: "woniu",
            providerPayload: {
              url: link.url,
              ...(link.password ? { password: link.password } : {}),
              ...(sizeBytes !== null ? { sizeBytes } : {}),
              ...(extractResolutionLabel(link.title)
                ? { resolution: extractResolutionLabel(link.title) }
                : {}),
            },
          });
        }
      }
    } catch (error) {
      health = {
        status: classifySourceFailure(error),
        unhealthySources: ["woniu"],
      };
    }

    return {
      id: snapshotId,
      provider: "woniu",
      keyword,
      candidates,
      createdAt,
      sourceHealth: health,
    };
  }
}
