/**
 * 片库（Pianku）客户端与 ResourceProvider（零本地无头浏览器）：
 * - 搜索页遇 Cloudflare 盾时自动走 CloudChallengeGateway.solvePage()；
 * - 详情页资源列表通过 /openapi/resources/turnstile_gate.php（外部 Turnstile 求解）+ SSE 流 fetch.php 拉取；
 * - 跳转链 open.php 携带同会话 Cookie 提取 302 Location 或内联 location.href。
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
import { DEFAULT_PIANKU_BASE_URL, validatePiankuBaseUrl } from "./types.js";
import {
  appendPasswordToShareUrl,
  assertProtectedSiteNotRehearsal,
  decodeHtmlEntities,
  detectDriveBrandFromHint,
  detectDriveBrandFromUrl,
  extractResolutionLabel,
  extractSharePassword,
  formatCookieHeader,
  isRecordObject,
  parseCookieHeader,
  parseSetCookies,
  readResponseHeadersMap,
  readStr,
  stripHtmlTags,
  titleMatchesKeyword,
} from "./protected-site-utils.js";

const GATE_PATH = "/openapi/resources/turnstile_gate.php";
const FETCH_PATH = "/openapi/resources/fetch.php";
const SESSION_TTL_MS = 10 * 60 * 1000;

export interface PiankuHttpResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null; getSetCookie?: () => string[] };
  text(): Promise<string>;
}

export type PiankuFetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect?: RequestRedirect;
    signal?: AbortSignal;
  },
) => Promise<PiankuHttpResponseLike>;

export interface PiankuClientOptions {
  baseUrl?: string;
  timeoutSeconds?: number;
  cloudGateway?: CloudChallengeGateway;
  fetchFn?: PiankuFetchFn;
}

export interface PiankuSearchTitle {
  vodId: string;
  title: string;
  remarks: string;
}

export interface PiankuStreamItem {
  href: string;
  title: string;
  platform: string;
  password: string;
}

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

const ITEM_RE =
  /<a[^>]+href="(?:https?:\/\/[^"]*)?\/voddetail\/(\d+)\.html"[^>]*title="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;

const REMARKS_RE = /class="remarks"[^>]*>([^<]*)</i;
const OPEN_REDIRECT_RE = /location\.href\s*=\s*["']([^"']+)["']/i;

export class PiankuClient {
  readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly cloudGateway: CloudChallengeGateway | undefined;
  private readonly fetchFn: PiankuFetchFn;
  private cookies: Record<string, string> = {};
  private userAgent = "";
  private verifiedUntil = 0;

  constructor(options: PiankuClientOptions = {}) {
    this.baseUrl = validatePiankuBaseUrl(options.baseUrl ?? DEFAULT_PIANKU_BASE_URL);
    this.timeoutMs = Math.max(5, Math.min(120, Math.trunc(options.timeoutSeconds ?? 60))) * 1000;
    this.cloudGateway = options.cloudGateway;
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));

    const staticHeaders = this.cloudGateway?.getStaticClearanceHeaders();
    if (staticHeaders?.cookie) {
      this.cookies = { ...parseCookieHeader(staticHeaders.cookie) };
    }
    if (staticHeaders?.userAgent) {
      this.userAgent = staticHeaders.userAgent;
    }
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {
      "User-Agent": this.userAgent || DEFAULT_UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      Referer: `${this.baseUrl}/`,
      ...extra,
    };
    const cookieHeader = formatCookieHeader(this.cookies);
    if (cookieHeader) out["Cookie"] = cookieHeader;
    return out;
  }

  private async request(
    method: string,
    url: string,
    init?: { headers?: Record<string, string>; body?: string; redirect?: RequestRedirect },
  ): Promise<PiankuHttpResponseLike> {
    assertProtectedSiteNotRehearsal("片库");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await this.fetchFn(url, {
        method,
        headers: this.headers(init?.headers),
        ...(init?.body !== undefined ? { body: init.body } : {}),
        redirect: init?.redirect ?? "follow",
        signal: controller.signal,
      });
      const setCookies = parseSetCookies(resp.headers);
      if (Object.keys(setCookies).length > 0) {
        this.cookies = { ...this.cookies, ...setCookies };
      }
      return resp;
    } finally {
      clearTimeout(timer);
    }
  }

  async searchTitles(keyword: string): Promise<PiankuSearchTitle[]> {
    const url = `${this.baseUrl}/vodsearch/${encodeURIComponent(keyword)}----------1---.html`;
    const resp = await this.request("GET", url);
    let html = await resp.text();
    if (isCloudflareChallenge(html, resp.status, readResponseHeadersMap(resp.headers))) {
      if (!this.cloudGateway?.hasPageSolver) {
        throw new Error("片库搜索触发 Cloudflare 质询，请在设置中配置云浏览器 / 页面过盾服务");
      }
      const solved = await this.cloudGateway.solvePage({ url, method: "GET" });
      html = solved.html;
      const merged = buildCookieHeaderForHost(solved.cookies, this.baseUrl);
      if (merged) this.cookies = { ...this.cookies, ...parseCookieHeader(merged) };
      if (solved.userAgent) this.userAgent = solved.userAgent;
    } else if (!resp.ok) {
      throw new Error(`片库搜索失败（HTTP ${resp.status}）`);
    }

    const out: PiankuSearchTitle[] = [];
    const seen = new Set<string>();
    ITEM_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ITEM_RE.exec(html)) !== null) {
      const vodId = (m[1] ?? "").trim();
      if (!vodId || seen.has(vodId)) continue;
      seen.add(vodId);
      const title = stripHtmlTags(m[2] ?? "");
      const body = m[3] ?? "";
      const remarks = stripHtmlTags(REMARKS_RE.exec(body)?.[1] ?? "");
      out.push({ vodId, title, remarks });
    }
    return out;
  }

  private async ensureGateVerified(): Promise<void> {
    if (this.verifiedUntil > Date.now()) return;
    const statusResp = await this.request("GET", `${this.baseUrl}${GATE_PATH}`);
    let statusJson: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(await statusResp.text());
      if (isRecordObject(parsed)) statusJson = parsed;
    } catch {
      statusJson = {};
    }
    if (statusJson["verified"] !== true) {
      const siteKey = readStr(statusJson, "sitekey");
      const action = readStr(statusJson, "action");
      if (!siteKey) {
        throw new Error("片库人机验证门控未返回 sitekey");
      }
      if (!this.cloudGateway?.hasTurnstileSolver) {
        throw new Error("片库资源列表需要 Turnstile 验证，请先在「设置 → 云端过盾与人机验证服务」中配置");
      }
      const token = await this.cloudGateway.solveTurnstile({
        pageUrl: `${this.baseUrl}/__gate`,
        siteKey,
        action,
      });
      await this.request("POST", `${this.baseUrl}${GATE_PATH}`, {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const recheck = await this.request("GET", `${this.baseUrl}${GATE_PATH}`);
      let recheckJson: unknown = {};
      try {
        recheckJson = JSON.parse(await recheck.text());
      } catch {
        recheckJson = {};
      }
      if (!isRecordObject(recheckJson) || recheckJson["verified"] !== true) {
        throw new Error("片库人机验证提交后未通过校验");
      }
    }
    this.verifiedUntil = Date.now() + SESSION_TTL_MS;
  }

  async fetchResources(vodId: string): Promise<PiankuStreamItem[]> {
    await this.ensureGateVerified();
    const url = `${this.baseUrl}${FETCH_PATH}?vod_id=${encodeURIComponent(vodId)}`;
    const resp = await this.request("GET", url, {
      headers: {
        Accept: "text/event-stream",
        Referer: `${this.baseUrl}/voddetail/${encodeURIComponent(vodId)}.html`,
      },
    });
    const text = await resp.text();
    const items: PiankuStreamItem[] = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let event: unknown;
      try {
        event = JSON.parse(payload);
      } catch {
        continue;
      }
      if (!isRecordObject(event)) continue;
      if (event["type"] === "error") {
        this.verifiedUntil = 0;
        throw new Error(readStr(event, "message") || "片库人机验证已失效");
      }
      const item = event["item"];
      if (!isRecordObject(item)) continue;
      const link = readStr(item, "link");
      const title = readStr(item, "title");
      if (!link || !title) continue;
      items.push({
        href: new URL(link, `${this.baseUrl}/`).toString(),
        title,
        platform: readStr(item, "platform").toLowerCase(),
        password: readStr(item, "password"),
      });
    }
    return items;
  }

  async resolveLink(href: string): Promise<string> {
    const resp = await this.request("GET", href, { redirect: "manual" });
    const location = resp.headers?.get("location")?.trim() ?? "";
    if (resp.status >= 300 && resp.status < 400 && location) {
      return new URL(location, href).toString();
    }
    const body = await resp.text();
    const jsTarget = decodeHtmlEntities(OPEN_REDIRECT_RE.exec(body)?.[1] ?? "").trim();
    if (jsTarget) {
      return new URL(jsTarget, href).toString();
    }
    return location ? new URL(location, href).toString() : "";
  }
}

export interface PiankuResourceProviderOptions {
  baseUrl?: string;
  resultLimit?: number;
  timeoutSeconds?: number;
  allowedTypes?: ReadonlySet<ResourceType> | readonly ResourceType[];
  cloudGateway?: CloudChallengeGateway;
  fetchFn?: PiankuFetchFn;
  now?: () => string;
}

export class PiankuResourceProvider implements ResourceProvider {
  private readonly client: PiankuClient;
  private readonly resultLimit: number;
  private readonly allowedTypes: ReadonlySet<ResourceType> | null;
  private readonly now: () => string;

  constructor(options: PiankuResourceProviderOptions = {}) {
    this.client = new PiankuClient({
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
    const snapshotId = `pianku_${createHash("sha1").update(`${input.workflowRunId}:${keyword}:${createdAt}`).digest("hex").slice(0, 12)}`;

    if (process.env.MEDIA_TRACK_REHEARSAL === "1" || !keyword) {
      return {
        id: snapshotId,
        provider: "pianku",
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
      const titles = await this.client.searchTitles(keyword);
      const matched = titles.filter((t) => titleMatchesKeyword(t.title, matchKeywords)).slice(0, 2);
      const targets = matched.length > 0 ? matched : titles.slice(0, 1);
      for (const work of targets) {
        if (candidates.length >= this.resultLimit) break;
        const rows = await this.client.fetchResources(work.vodId);
        for (const row of rows) {
          if (candidates.length >= this.resultLimit) break;
          const hintedBrand = detectDriveBrandFromHint(row.platform);
          if (hintedBrand && this.allowedTypes && !this.allowedTypes.has(hintedBrand)) continue;
          const resolvedUrl = await this.client.resolveLink(row.href).catch(() => "");
          if (!resolvedUrl) continue;
          const brand = detectDriveBrandFromUrl(resolvedUrl) ?? hintedBrand;
          if (!brand || (this.allowedTypes && !this.allowedTypes.has(brand))) continue;
          const pwd = row.password || extractSharePassword(resolvedUrl, row.title);
          const finalUrl = appendPasswordToShareUrl(resolvedUrl, pwd, brand);
          if (seenUrls.has(finalUrl)) continue;
          seenUrls.add(finalUrl);
          const idx = candidates.length;
          candidates.push({
            id: `${snapshotId}_c${idx}`,
            snapshotId,
            index: idx,
            title: row.title || work.title,
            type: brand,
            source: "pianku",
            providerPayload: {
              url: finalUrl,
              ...(pwd ? { password: pwd } : {}),
              ...(extractResolutionLabel(row.title)
                ? { resolution: extractResolutionLabel(row.title) }
                : {}),
            },
          });
        }
      }
    } catch (error) {
      health = {
        status: classifySourceFailure(error),
        unhealthySources: ["pianku"],
      };
    }

    return {
      id: snapshotId,
      provider: "pianku",
      keyword,
      candidates,
      createdAt,
      sourceHealth: health,
    };
  }
}
