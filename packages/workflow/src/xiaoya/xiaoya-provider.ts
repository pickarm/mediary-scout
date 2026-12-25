import { createHash } from "node:crypto";
import { brandOfUrl } from "../acquisition-v2/resource-link.js";
import type {
  MediaType,
  ResourceCandidate,
  ResourceSnapshot,
  ResourceType,
} from "../domain.js";
import type { ResourceProvider, ResourceSearchInput } from "../ports.js";
import type { SourceHealth } from "../resource-source-health.js";
import { mergeSourceHealth } from "../resource-source-health.js";
import type {
  XiaoyaMatchedEntry,
  XiaoyaShareKind,
  XiaoyaStore,
} from "./xiaoya-store.js";

const XIAOYA_SUPPORTED_SHARE_KINDS: readonly XiaoyaShareKind[] = ["115", "quark", "123"];

export function isXiaoyaRehearsalMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEDIA_TRACK_REHEARSAL === "1";
}

/**
 * 统一片名归一化：
 * 1. NFKC 全半角统一
 * 2. 去除常见 ID 标签（如 `{douban-12345}`、`[imdb:tt12345]`）与括号年份 `（2024）`/`(2024)`
 * 3. 去除常见季后缀（如 `第1季`、`第一季`、`Season 1`、`S01`、`全24集`）
 * 4. 转小写并清除全部标点、符号与空白字符
 */
export function normalizeXiaoyaTitle(raw: string): string {
  const nfkc = raw.normalize("NFKC").trim();
  if (!nfkc) {
    return "";
  }

  let cleaned = nfkc
    .replace(/\{(?:douban|tmdb|imdb)[:\-_=]?[^}]*\}/gi, " ")
    .replace(/\[(?:douban|tmdb|imdb)[:\-_=]?[^\]]*\]/gi, " ")
    .replace(/[（(]\s*(?:19|20)\d{2}\s*[)）]/g, " ")
    .replace(/第\s*[一二三四五六七八九十百千万零两0-9]{1,4}\s*[季部辑]/g, " ")
    .replace(/(?:^|[\s._\-/])season\s*0*\d{1,2}(?=$|[\s._\-/])/gi, " ")
    .replace(/(?:^|[\s._\-/])s0*\d{1,2}(?=$|[\s._\-/])/gi, " ")
    .replace(/[（(]?\s*全\s*\d+\s*[集话期]\s*[)）]?/g, " ")
    .toLowerCase();

  cleaned = cleaned.replace(/[\p{P}\p{S}\s]+/gu, "");
  if (cleaned.length > 0) {
    return cleaned;
  }

  return nfkc.toLowerCase().replace(/\s+/g, "");
}

/**
 * 拼装标准网盘分享 URL，并通过 `brandOfUrl()` 严格校验确保域名与路径形态可被下游执行器识别。
 */
export function buildXiaoyaShareUrl(input: {
  shareKind: XiaoyaShareKind;
  shareId: string;
  sharePwd?: string | undefined;
}): string | null {
  const shareId = input.shareId.trim();
  if (!shareId || !/^[A-Za-z0-9_-]+$/.test(shareId)) {
    return null;
  }
  const pwd = (input.sharePwd ?? "").trim();

  let url: string;
  if (input.shareKind === "115") {
    url = `https://115.com/s/${shareId}${pwd ? `?password=${encodeURIComponent(pwd)}` : ""}`;
  } else if (input.shareKind === "quark") {
    url = `https://pan.quark.cn/s/${shareId}${pwd ? `?pwd=${encodeURIComponent(pwd)}` : ""}`;
  } else if (input.shareKind === "123") {
    url = `https://www.123pan.com/s/${shareId}${pwd ? `?pwd=${encodeURIComponent(pwd)}` : ""}`;
  } else {
    return null;
  }

  return brandOfUrl(url) === input.shareKind ? url : null;
}

function formatSafeErrorSummary(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  const rawMessage = error instanceof Error ? error.message : String(error);
  const redacted = rawMessage
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "postgresql://[已脱敏]")
    .replace(/password=[^\s&;]+/gi, "password=[已脱敏]");
  return typeof code === "string" && code
    ? `[SQLSTATE ${code}] ${redacted}`
    : redacted;
}

export interface XiaoyaResourceProviderOptions {
  store: XiaoyaStore;
  allowedTypes?: readonly ResourceType[];
  resolveDoubanIdsByTmdb?: (tmdbId: number, mediaType?: MediaType) => Promise<string[]>;
  now?: () => string;
  env?: NodeJS.ProcessEnv;
  maxResults?: number;
}

export class XiaoyaResourceProvider implements ResourceProvider {
  private readonly store: XiaoyaStore;
  private readonly allowedShareKinds: XiaoyaShareKind[];
  private readonly resolveDoubanIdsByTmdb:
    | ((tmdbId: number, mediaType?: MediaType) => Promise<string[]>)
    | undefined;
  private readonly now: () => string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly maxResults: number;

  constructor(options: XiaoyaResourceProviderOptions) {
    this.store = options.store;
    this.resolveDoubanIdsByTmdb = options.resolveDoubanIdsByTmdb;
    this.now = options.now ?? (() => new Date().toISOString());
    this.env = options.env ?? process.env;
    this.maxResults = options.maxResults ?? 50;

    if (options.allowedTypes && options.allowedTypes.length > 0) {
      const allowedSet = new Set<ResourceType>(options.allowedTypes);
      this.allowedShareKinds = XIAOYA_SUPPORTED_SHARE_KINDS.filter((kind) =>
        allowedSet.has(kind),
      );
    } else {
      this.allowedShareKinds = [...XIAOYA_SUPPORTED_SHARE_KINDS];
    }
  }

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    if (this.allowedShareKinds.length === 0) {
      return this.buildSnapshot(input, [], {
        status: "healthy",
        source: "xiaoya",
      });
    }

    const doubanIds = await this.collectDoubanIds(input);
    const normalizedTitles = collectNormalizedTitles(input);

    if (doubanIds.length === 0 && normalizedTitles.length === 0) {
      return this.buildSnapshot(input, [], {
        status: "healthy",
        source: "xiaoya",
      });
    }

    try {
      const entries = await this.store.findEntries({
        doubanIds,
        normalizedTitles,
        shareKinds: this.allowedShareKinds,
        ...(input.mediaContext?.mediaType !== undefined
          ? { mediaType: input.mediaContext.mediaType }
          : {}),
        ...(input.mediaContext?.year !== undefined
          ? { year: input.mediaContext.year }
          : {}),
        limit: this.maxResults * 2,
      });

      const candidates = this.entriesToCandidates(entries);
      return this.buildSnapshot(input, candidates, {
        status: "healthy",
        source: "xiaoya",
      });
    } catch (error) {
      console.warn(
        `[小雅索引] 检索本地索引失败，已降级返回空候选：${formatSafeErrorSummary(error)}`,
      );
      // 演练模式或局部故障时不阻塞上游组合源，返回健康/降级信号由调用方判定
      const health: SourceHealth = isXiaoyaRehearsalMode(this.env)
        ? { status: "healthy", source: "xiaoya" }
        : { status: "unreachable", source: "xiaoya" };
      return this.buildSnapshot(input, [], health);
    }
  }

  private async collectDoubanIds(input: ResourceSearchInput): Promise<string[]> {
    const out: string[] = [];
    const seen = new Set<string>();
    const addId = (raw: string | undefined) => {
      const clean = raw?.trim().replace(/\D+/g, "") ?? "";
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    };

    addId(input.mediaContext?.doubanId);

    const tmdbId = input.mediaContext?.tmdbId;
    if (tmdbId !== undefined && tmdbId > 0 && this.resolveDoubanIdsByTmdb) {
      try {
        const resolved = await this.resolveDoubanIdsByTmdb(
          tmdbId,
          input.mediaContext?.mediaType,
        );
        for (const id of resolved) {
          addId(id);
        }
      } catch (error) {
        console.warn(
          `[小雅索引] 反查豆瓣映射失败，将回退片名索引检索：${formatSafeErrorSummary(error)}`,
        );
        // 豆瓣映射反查失败时优雅降级继续走片名索引检索
      }
    }

    return out;
  }

  private entriesToCandidates(
    entries: readonly XiaoyaMatchedEntry[],
  ): Array<{
    title: string;
    type: XiaoyaShareKind;
    providerPayload: Record<string, unknown>;
  }> {
    const out: Array<{
      title: string;
      type: XiaoyaShareKind;
      providerPayload: Record<string, unknown>;
    }> = [];
    const seenUrls = new Set<string>();

    for (const entry of entries) {
      const url = buildXiaoyaShareUrl({
        shareKind: entry.shareKind,
        shareId: entry.shareId,
        sharePwd: entry.sharePwd,
      });
      if (!url) continue;

      const dedupKey = `${url}::${entry.folderId}`;
      if (seenUrls.has(dedupKey)) continue;
      seenUrls.add(dedupKey);

      out.push({
        title: entry.rawTitle,
        type: entry.shareKind,
        providerPayload: {
          url,
          password: entry.sharePwd,
          ...(entry.folderId ? { folderId: entry.folderId } : {}),
          ...(entry.doubanId ? { doubanId: entry.doubanId } : {}),
          ...(entry.fileSizeBytes !== null ? { sizeBytes: entry.fileSizeBytes } : {}),
          mountPath: entry.mountPath,
          entryPath: entry.entryPath,
          matchedBy: entry.matchedBy,
          source: "xiaoya",
        },
      });

      if (out.length >= this.maxResults) {
        break;
      }
    }

    return out;
  }

  private buildSnapshot(
    input: ResourceSearchInput,
    rawCandidates: Array<{
      title: string;
      type: XiaoyaShareKind;
      providerPayload: Record<string, unknown>;
    }>,
    health: SourceHealth,
  ): ResourceSnapshot {
    const snapshotId = createSnapshotId(
      input.keyword,
      rawCandidates,
      input.workflowRunId,
    );
    const candidates: ResourceCandidate[] = rawCandidates.map((item, index) => ({
      id: `${snapshotId}_candidate_${index + 1}`,
      snapshotId,
      index,
      title: item.title,
      type: item.type,
      source: "xiaoya",
      providerPayload: item.providerPayload,
    }));

    return {
      id: snapshotId,
      provider: "xiaoya",
      keyword: input.keyword,
      candidates,
      createdAt: this.now(),
      sourceHealth: mergeSourceHealth([health]),
    };
  }
}

function collectNormalizedTitles(input: ResourceSearchInput): string[] {
  const candidates = [
    input.keyword,
    input.mediaContext?.title,
    input.mediaContext?.originalTitle,
    ...(input.mediaContext?.aliases ?? []),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    if (!raw) continue;
    const norm = normalizeXiaoyaTitle(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function createSnapshotId(
  keyword: string,
  candidates: Array<{ title: string; type: XiaoyaShareKind; providerPayload: Record<string, unknown> }>,
  workflowRunId?: string,
): string {
  const material = JSON.stringify({
    workflowRunId: workflowRunId ?? null,
    keyword,
    candidates: candidates.map((c) => ({
      title: c.title,
      type: c.type,
      url: c.providerPayload["url"] ?? "",
    })),
  });
  const hash = createHash("sha1").update(material).digest("hex").slice(0, 12);
  return workflowRunId ? `xiaoya_${workflowRunId}_${hash}` : `xiaoya_${hash}`;
}
