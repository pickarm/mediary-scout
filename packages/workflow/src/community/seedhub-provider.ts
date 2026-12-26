/**
 * SeedHub 公开资源站客户端与 ResourceProvider。
 *
 * 直连优先（支持复用预配 cf_clearance 或上次过盾缓存的 Cookie + UA）；
 * 遇 Cloudflare 质询页时自动委托外部 CloudChallengeGateway.solvePage()（FlareSolverr / Byparr / Browserless）。
 * 容器内零无头浏览器依赖。
 */

import { createHash } from "node:crypto";
import type { ResourceCandidate, ResourceSnapshot, ResourceType } from "../domain.js";
import type { ResourceProvider, ResourceSearchInput } from "../ports.js";
import { classifySourceFailure, type MergedSourceHealth } from "../resource-source-health.js";
import {
  buildCookieHeaderForHost,
  isCloudflareChallenge,
  type CloudChallengeGateway,
} from "../cloud-solver/index.js";
import { DEFAULT_SEEDHUB_BASE_URL, validateSeedhubBaseUrl } from "./types.js";
import {
  appendPasswordToShareUrl,
  assertProtectedSiteNotRehearsal,
  decodeHtmlEntities,
  detectDriveBrandFromUrl,
  extractResolutionLabel,
  extractSharePassword,
  extractYearFromText,
  parseHumanSizeToBytes,
  readResponseHeadersMap,
  stripHtmlTags,
  titleMatchesKeyword,
} from "./protected-site-utils.js";

export interface SeedhubHttpResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  text(): Promise<string>;
}

export type SeedhubFetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; redirect?: RequestRedirect; signal?: AbortSignal },
) => Promise<SeedhubHttpResponseLike>;

export interface SeedhubClientOptions {
  baseUrl?: string;
  timeoutSeconds?: number;
  cloudGateway?: CloudChallengeGateway;
  fetchFn?: SeedhubFetchFn;
}

export interface SeedhubSearchCandidate {
  movieId: string;
  title: string;
  anchorTitle: string;
  year: number | null;
  mediaTypeHint: string;
}

export interface SeedhubDetailEntry {
  kind: "magnet" | "pan";
  seedId?: string;
  href?: string;
  host?: string;
  title: string;
  size: string;
}

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

const SEARCH_RE =
  /<div class="cover">[\s\S]*?title="([^"]*)"[^>]*href="\/movies\/(\d+)\/"[\s\S]*?<li><h2><a[^>]+href="\/movies\/\d+\/"[^>]*>[\s\S]*?<\/a>\s*([\s\S]*?)<\/h2><\/li>\s*<li>([\s\S]*?)<\/li>/gi;

const MAGNET_ENTRY_RE =
  /<li>\s*(<a[^>]+href="\/link_start\/\?seed_id=(\d+)[^"]*"[^>]*>[\s\S]*?<\/a>)\s*\/\s*<code class="size">([^<]*)<\/code>/gi;

const PAN_ENTRY_RE =
  /<a[^>]+href="([^"]*redirect_to=pan_id_[^"]*)"([^>]*)>([\s\S]*?)<\/a>/gi;

const DIRECT_PAN_RE =
  /<a[^>]+class="[^"]*direct-pan[^"]*"[^>]+href="([^"]+)"/i;

export class SeedHubClient {
  readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly cloudGateway: CloudChallengeGateway | undefined;
  private readonly fetchFn: SeedhubFetchFn;
  private cookieHeader = "";
  private userAgent = "";

  constructor(options: SeedhubClientOptions = {}) {
    this.baseUrl = validateSeedhubBaseUrl(options.baseUrl ?? DEFAULT_SEEDHUB_BASE_URL);
    this.timeoutMs = Math.max(5, Math.min(120, Math.trunc(options.timeoutSeconds ?? 45))) * 1000;
    this.cloudGateway = options.cloudGateway;
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));

    const staticHeaders = this.cloudGateway?.getStaticClearanceHeaders();
    if (staticHeaders?.cookie) this.cookieHeader = staticHeaders.cookie;
    if (staticHeaders?.userAgent) this.userAgent = staticHeaders.userAgent;
  }

  private headers(): Record<string, string> {
    const out: Record<string, string> = {
      "User-Agent": this.userAgent || DEFAULT_UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      Referer: `${this.baseUrl}/`,
    };
    if (this.cookieHeader) {
      out["Cookie"] = this.cookieHeader;
    }
    return out;
  }

  async getText(url: string): Promise<string> {
    assertProtectedSiteNotRehearsal("SeedHub");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: SeedhubHttpResponseLike;
    try {
      response = await this.fetchFn(url, {
        method: "GET",
        headers: this.headers(),
        redirect: "follow",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    const headerMap = readResponseHeadersMap(response.headers);
    if (isCloudflareChallenge(text, response.status, headerMap)) {
      if (!this.cloudGateway?.hasPageSolver) {
        throw new Error("SeedHub 触发 Cloudflare 质询，请先在「设置 → 云端过盾与人机验证服务」中配置 FlareSolverr / Byparr / Browserless");
      }
      const solved = await this.cloudGateway.solvePage({
        url,
        method: "GET",
        timeoutSeconds: Math.max(15, Math.round(this.timeoutMs / 1000)),
      });
      if (!solved.html || isCloudflareChallenge(solved.html, solved.status ?? 200, null)) {
        throw new Error("SeedHub 经云端过盾服务后仍未通过 Cloudflare 验证");
      }
      const mergedCookie = buildCookieHeaderForHost(solved.cookies, this.baseUrl);
      if (mergedCookie) this.cookieHeader = mergedCookie;
      if (solved.userAgent) this.userAgent = solved.userAgent;
      return solved.html;
    }
    if (!response.ok) {
      throw new Error(`SeedHub 请求失败（HTTP ${response.status}）`);
    }
    return text;
  }

  async searchCandidates(keyword: string): Promise<SeedhubSearchCandidate[]> {
    const html = await this.getText(`${this.baseUrl}/s/${encodeURIComponent(keyword)}/`);
    const out: SeedhubSearchCandidate[] = [];
    const seen = new Set<string>();
    SEARCH_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = SEARCH_RE.exec(html)) !== null) {
      const anchorTitle = stripHtmlTags(m[1] ?? "");
      const movieId = (m[2] ?? "").trim();
      const title = stripHtmlTags(m[3] ?? "");
      const meta = stripHtmlTags(m[4] ?? "");
      if (!movieId || seen.has(movieId)) continue;
      seen.add(movieId);
      const parts = meta.split("/").map((p) => p.trim()).filter(Boolean);
      out.push({
        movieId,
        title: title || anchorTitle,
        anchorTitle,
        year: extractYearFromText(meta),
        mediaTypeHint: parts[1] ?? "",
      });
    }
    return out;
  }

  async fetchDetailEntries(movieId: string): Promise<SeedhubDetailEntry[]> {
    const html = await this.getText(`${this.baseUrl}/movies/${encodeURIComponent(movieId)}/`);
    const out: SeedhubDetailEntry[] = [];
    const seenSeeds = new Set<string>();
    MAGNET_ENTRY_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MAGNET_ENTRY_RE.exec(html)) !== null) {
      const anchor = m[1] ?? "";
      const seedId = (m[2] ?? "").trim();
      const size = stripHtmlTags(m[3] ?? "");
      if (!seedId || seenSeeds.has(seedId)) continue;
      seenSeeds.add(seedId);
      const titleMatch = /title="([^"]*)"/i.exec(anchor);
      out.push({
        kind: "magnet",
        seedId,
        title: stripHtmlTags(titleMatch?.[1] ?? anchor),
        size,
      });
    }
    PAN_ENTRY_RE.lastIndex = 0;
    let pm: RegExpExecArray | null;
    while ((pm = PAN_ENTRY_RE.exec(html)) !== null) {
      const href = decodeHtmlEntities(pm[1] ?? "").trim();
      const attrs = pm[2] ?? "";
      const inner = stripHtmlTags(pm[3] ?? "");
      const hostMatch = /data-link="([^"]*)"/i.exec(attrs);
      const titleMatch = /title="([^"]*)"/i.exec(attrs);
      if (!href) continue;
      out.push({
        kind: "pan",
        href,
        host: (hostMatch?.[1] ?? "").trim().toLowerCase(),
        title: stripHtmlTags(titleMatch?.[1] ?? "") || inner,
        size: "",
      });
    }
    return out;
  }

  async resolveEntry(entry: SeedhubDetailEntry): Promise<{ url: string; type: ResourceType } | null> {
    if (entry.kind === "magnet" && entry.seedId) {
      const html = await this.getText(
        `${this.baseUrl}/link_start/?seed_id=${encodeURIComponent(entry.seedId)}&movie_title=seedhub`,
      );
      const b64 = /const\s+data\s*=\s*"([A-Za-z0-9+/=]+)"/.exec(html)?.[1];
      if (!b64) return null;
      const magnet = Buffer.from(b64, "base64").toString("utf8").trim();
      if (!/^magnet:\?/i.test(magnet)) return null;
      return { url: magnet, type: "magnet" };
    }
    if (entry.kind === "pan" && entry.href) {
      const targetUrl = new URL(entry.href, `${this.baseUrl}/`).toString();
      const html = await this.getText(targetUrl);
      const rawUrl = decodeHtmlEntities(DIRECT_PAN_RE.exec(html)?.[1] ?? "").trim();
      if (!rawUrl) return null;
      const type = detectDriveBrandFromUrl(rawUrl);
      if (!type) return null;
      const pwd = extractSharePassword(rawUrl, entry.title);
      return { url: appendPasswordToShareUrl(rawUrl, pwd, type), type };
    }
    return null;
  }
}

export interface SeedhubResourceProviderOptions {
  baseUrl?: string;
  resultLimit?: number;
  timeoutSeconds?: number;
  allowedTypes?: ReadonlySet<ResourceType> | readonly ResourceType[];
  cloudGateway?: CloudChallengeGateway;
  fetchFn?: SeedhubFetchFn;
  now?: () => string;
}

export class SeedHubResourceProvider implements ResourceProvider {
  private readonly client: SeedHubClient;
  private readonly resultLimit: number;
  private readonly allowedTypes: ReadonlySet<ResourceType> | null;
  private readonly now: () => string;

  constructor(options: SeedhubResourceProviderOptions = {}) {
    this.client = new SeedHubClient({
      ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
      ...(options.timeoutSeconds !== undefined ? { timeoutSeconds: options.timeoutSeconds } : {}),
      ...(options.cloudGateway ? { cloudGateway: options.cloudGateway } : {}),
      ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    });
    this.resultLimit = Math.max(1, Math.min(80, Math.trunc(options.resultLimit ?? 20)));
    this.allowedTypes = options.allowedTypes ? new Set(options.allowedTypes) : null;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    const keyword = (input.mediaContext?.title || input.keyword).trim();
    const createdAt = this.now();
    const snapshotId = `seedhub_${createHash("sha1").update(`${input.workflowRunId}:${keyword}:${createdAt}`).digest("hex").slice(0, 12)}`;

    if (process.env.MEDIA_TRACK_REHEARSAL === "1" || !keyword) {
      return {
        id: snapshotId,
        provider: "seedhub",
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
      const titles = await this.client.searchCandidates(keyword);
      const matched = titles
        .filter((t) => titleMatchesKeyword(t.title, matchKeywords) || titleMatchesKeyword(t.anchorTitle, matchKeywords))
        .slice(0, 3);
      const targets = matched.length > 0 ? matched : titles.slice(0, 2);

      for (const work of targets) {
        if (candidates.length >= this.resultLimit) break;
        const entries = await this.client.fetchDetailEntries(work.movieId);
        for (const entry of entries) {
          if (candidates.length >= this.resultLimit) break;
          if (entry.kind === "magnet" && this.allowedTypes && !this.allowedTypes.has("magnet")) {
            continue;
          }
          if (entry.kind === "pan" && entry.host) {
            const hinted = detectDriveBrandFromUrl(`https://${entry.host}`);
            if (hinted && this.allowedTypes && !this.allowedTypes.has(hinted)) {
              continue;
            }
          }
          const resolved = await this.client.resolveEntry(entry).catch(() => null);
          if (!resolved) continue;
          if (this.allowedTypes && !this.allowedTypes.has(resolved.type)) continue;
          if (seenUrls.has(resolved.url)) continue;
          seenUrls.add(resolved.url);
          const idx = candidates.length;
          const sizeBytes = parseHumanSizeToBytes(entry.size);
          candidates.push({
            id: `${snapshotId}_c${idx}`,
            snapshotId,
            index: idx,
            title: entry.title || work.title,
            type: resolved.type,
            source: "seedhub",
            providerPayload: {
              url: resolved.url,
              ...(sizeBytes !== null ? { sizeBytes } : {}),
              ...(extractResolutionLabel(entry.title) ? { resolution: extractResolutionLabel(entry.title) } : {}),
            },
          });
        }
      }
    } catch (error) {
      health = {
        status: classifySourceFailure(error),
        unhealthySources: ["seedhub"],
      };
    }

    return {
      id: snapshotId,
      provider: "seedhub",
      keyword,
      candidates,
      createdAt,
      sourceHealth: health,
    };
  }
}
