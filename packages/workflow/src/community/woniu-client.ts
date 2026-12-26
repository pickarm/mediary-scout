/**
 * 蜗牛（Woniu）Web 客户端（零本地无头浏览器）：
 * - 登录维护 user_id + user_check Cookie（支持持久化回调）；
 * - 遇 Cloudflare 盾时自动走 CloudChallengeGateway.solvePage()；
 * - 遵守站点 >=3 秒搜索间隔，命中“跳转提示”频控页降速重试一次，识别封禁立即熔断；
 * - 支持每日签到 POST /user/checkin.html。
 */

import type { ResourceType } from "../domain.js";
import type { CloudChallengeGateway } from "../cloud-solver/index.js";
import { buildCookieHeaderForHost, isCloudflareChallenge } from "../cloud-solver/index.js";
import { DEFAULT_WONIU_BASE_URL, validateWoniuBaseUrl } from "./types.js";
import {
  appendPasswordToShareUrl,
  assertProtectedSiteNotRehearsal,
  decodeHtmlEntities,
  detectDriveBrandFromHint,
  detectDriveBrandFromUrl,
  extractSharePassword,
  formatCookieHeader,
  isRecordObject,
  parseCookieHeader,
  parseSetCookies,
  readNum,
  readResponseHeadersMap,
  readStr,
  stripHtmlTags,
} from "./protected-site-utils.js";

const INTERSTITIAL_MARKERS = ["跳转提示", "请不要频繁操作，搜索时间间隔"] as const;
const BAN_MARKERS = ["封禁", "禁用", "锁定", "banned", "blocked", "冻结"] as const;

export interface WoniuHttpResponseLike {
  ok: boolean;
  status: number;
  url?: string;
  headers?: { get(name: string): string | null; getSetCookie?: () => string[] };
  text(): Promise<string>;
}

export type WoniuFetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect?: RequestRedirect;
    signal?: AbortSignal;
  },
) => Promise<WoniuHttpResponseLike>;

export interface WoniuSessionStore {
  read(): Promise<{ cookieHeader: string; username: string } | null>;
  write(session: { cookieHeader: string; username: string; updatedAt: string } | null): Promise<void>;
}

export interface WoniuClientOptions {
  baseUrl?: string;
  username: string;
  password: string;
  timeoutSeconds?: number;
  cloudGateway?: CloudChallengeGateway;
  sessionStore?: WoniuSessionStore;
  fetchFn?: WoniuFetchFn;
  sleep?: (ms: number) => Promise<void>;
}

export interface WoniuVodCard {
  vodId: string;
  title: string;
  meta: string;
}

export interface WoniuDetailLink {
  title: string;
  url: string;
  brand: ResourceType;
  password: string;
  rawMeta: string;
}

export interface WoniuCheckinOutcome {
  success: boolean;
  alreadyCheckedIn: boolean;
  message: string;
  pointsDelta: number | null;
}

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

const CARD_RE = /<a[^>]+class="[^"]*video-card[^"]*"[^>]+href="([^"]*\/voddetail\/(\d+)\/[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
const PAN_ITEM_RE = /<div[^>]+class="[^"]*pan-link-item[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;

export class WoniuClient {
  readonly baseUrl: string;
  private readonly username: string;
  private readonly password: string;
  private readonly timeoutMs: number;
  private readonly cloudGateway: CloudChallengeGateway | undefined;
  private readonly sessionStore: WoniuSessionStore | undefined;
  private readonly fetchFn: WoniuFetchFn;
  private readonly sleep: (ms: number) => Promise<void>;
  private cookies: Record<string, string> = {};
  private userAgent = "";
  private sessionLoaded = false;
  private banned = false;

  constructor(options: WoniuClientOptions) {
    this.baseUrl = validateWoniuBaseUrl(options.baseUrl ?? DEFAULT_WONIU_BASE_URL);
    this.username = options.username.trim();
    this.password = options.password;
    this.timeoutMs = Math.max(5, Math.min(120, Math.trunc(options.timeoutSeconds ?? 45))) * 1000;
    this.cloudGateway = options.cloudGateway;
    this.sessionStore = options.sessionStore;
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

    const staticHeaders = this.cloudGateway?.getStaticClearanceHeaders();
    if (staticHeaders?.cookie) this.cookies = { ...parseCookieHeader(staticHeaders.cookie) };
    if (staticHeaders?.userAgent) this.userAgent = staticHeaders.userAgent;
  }

  private async ensureSessionLoaded(): Promise<void> {
    if (this.sessionLoaded) return;
    this.sessionLoaded = true;
    const saved = await this.sessionStore?.read().catch(() => null);
    if (saved && saved.username === this.username && saved.cookieHeader) {
      this.cookies = { ...parseCookieHeader(saved.cookieHeader), ...this.cookies };
    }
  }

  private hasLoginCookies(): boolean {
    return Boolean(this.cookies["user_id"] && this.cookies["user_check"]);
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
    path: string,
    init?: { headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; text: string }> {
    assertProtectedSiteNotRehearsal("蜗牛");
    const url = `${this.baseUrl}/${path.replace(/^\/+/, "")}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let resp: WoniuHttpResponseLike;
    try {
      resp = await this.fetchFn(url, {
        method,
        headers: this.headers(init?.headers),
        ...(init?.body !== undefined ? { body: init.body } : {}),
        redirect: "follow",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    const setCookies = parseSetCookies(resp.headers);
    if (Object.keys(setCookies).length > 0) {
      this.cookies = { ...this.cookies, ...setCookies };
    }
    const text = await resp.text();
    if (
      method === "GET" &&
      isCloudflareChallenge(text, resp.status, readResponseHeadersMap(resp.headers))
    ) {
      if (!this.cloudGateway?.hasPageSolver) {
        throw new Error("蜗牛触发 Cloudflare 质询，请先在设置中配置云浏览器 / 页面过盾服务");
      }
      const solved = await this.cloudGateway.solvePage({ url, method: "GET" });
      const merged = buildCookieHeaderForHost(solved.cookies, this.baseUrl);
      if (merged) this.cookies = { ...this.cookies, ...parseCookieHeader(merged) };
      if (solved.userAgent) this.userAgent = solved.userAgent;
      return { status: solved.status ?? 200, text: solved.html };
    }
    return { status: resp.status, text };
  }

  async login(force = false): Promise<void> {
    assertProtectedSiteNotRehearsal("蜗牛");
    if (this.banned) {
      throw new Error("蜗牛账号已被封禁，已停止请求");
    }
    await this.ensureSessionLoaded();
    if (!force && this.hasLoginCookies()) return;
    if (!this.username || !this.password) {
      throw new Error("蜗牛未配置账号或密码");
    }
    const body = new URLSearchParams({
      user_name: this.username,
      user_pwd: this.password,
    }).toString();
    const resp = await this.request("POST", "/user/login.html", {
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Requested-With": "XMLHttpRequest",
        Referer: `${this.baseUrl}/user/login.html`,
      },
      body,
    });
    let json: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(resp.text);
      if (isRecordObject(parsed)) json = parsed;
    } catch {
      json = null;
    }
    if (!json || readNum(json, "code") !== 1) {
      const msg = readStr(json ?? {}, "msg") || `HTTP ${resp.status}`;
      if (BAN_MARKERS.some((w) => msg.toLowerCase().includes(w))) {
        this.banned = true;
        throw new Error(`蜗牛账号被封禁：${msg}`);
      }
      throw new Error(`蜗牛登录失败：${msg}`);
    }
    await this.sessionStore?.write({
      cookieHeader: formatCookieHeader(this.cookies),
      username: this.username,
      updatedAt: new Date().toISOString(),
    });
  }

  private async fetchHtmlWithInterstitialRetry(path: string): Promise<string> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const resp = await this.request("GET", path);
      if (resp.status >= 400) {
        throw new Error(`蜗牛页面请求失败（HTTP ${resp.status}）`);
      }
      if (INTERSTITIAL_MARKERS.some((m) => resp.text.includes(m))) {
        if (attempt === 0) {
          await this.sleep(3_200);
          continue;
        }
        throw new Error("蜗牛触发搜索频控（跳转提示），降速后仍被拦截");
      }
      return resp.text;
    }
    return "";
  }

  async searchVods(keyword: string): Promise<WoniuVodCard[]> {
    assertProtectedSiteNotRehearsal("蜗牛");
    const html = await this.fetchHtmlWithInterstitialRetry(
      `/vodsearch/-------------/?wd=${encodeURIComponent(keyword)}`,
    );
    const out: WoniuVodCard[] = [];
    const seen = new Set<string>();
    CARD_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = CARD_RE.exec(html)) !== null) {
      const vodId = (m[2] ?? "").trim();
      if (!vodId || seen.has(vodId)) continue;
      seen.add(vodId);
      const inner = m[3] ?? "";
      const titleMatch = /class="[^"]*video-title[^"]*"[^>]*>([\s\S]*?)<\/[a-z]+>/i.exec(inner);
      const metaMatch = /class="[^"]*video-meta[^"]*"[^>]*>([\s\S]*?)<\/[a-z]+>/i.exec(inner);
      out.push({
        vodId,
        title: stripHtmlTags(titleMatch?.[1] ?? "") || `影片 #${vodId}`,
        meta: stripHtmlTags(metaMatch?.[1] ?? ""),
      });
    }
    return out;
  }

  async getVodDetail(vodId: string): Promise<WoniuDetailLink[]> {
    assertProtectedSiteNotRehearsal("蜗牛");
    await this.login(false);
    const html = await this.fetchHtmlWithInterstitialRetry(`/voddetail/${encodeURIComponent(vodId)}/`);
    const out: WoniuDetailLink[] = [];
    PAN_ITEM_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PAN_ITEM_RE.exec(html)) !== null) {
      const block = m[1] ?? "";
      const title = stripHtmlTags(/class="[^"]*pan-link-title[^"]*"[^>]*>([\s\S]*?)<\/[a-z]+>/i.exec(block)?.[1] ?? "");
      const rawMeta = stripHtmlTags(/class="[^"]*pan-link-meta[^"]*"[^>]*>([\s\S]*?)<\/[a-z]+>/i.exec(block)?.[1] ?? "");
      const hrefMatch = /<a[^>]+class="[^"]*pan-link-btn[^"]*"[^>]+href="([^"]+)"/i.exec(block);
      const rawUrl = decodeHtmlEntities(hrefMatch?.[1] ?? "").trim();
      if (!rawUrl || rawUrl.includes("登录后可见") || rawUrl.includes("已锁定")) continue;
      const brand = detectDriveBrandFromUrl(rawUrl) ?? detectDriveBrandFromHint(title);
      if (!brand) continue;
      const pwd = extractSharePassword(rawUrl, `${title} ${rawMeta}`);
      out.push({
        title: title || rawMeta,
        url: appendPasswordToShareUrl(rawUrl, pwd, brand),
        brand,
        password: pwd,
        rawMeta,
      });
    }
    return out;
  }

  async checkin(): Promise<WoniuCheckinOutcome> {
    assertProtectedSiteNotRehearsal("蜗牛");
    await this.login(false);
    const headers = {
      "X-Requested-With": "XMLHttpRequest",
      Referer: `${this.baseUrl}/user/checkin.html`,
    };
    const resp = await this.request("POST", "/user/checkin.html", { headers });
    let json: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(resp.text);
      if (isRecordObject(parsed)) json = parsed;
    } catch {
      json = null;
    }
    if (!json) {
      return { success: false, alreadyCheckedIn: false, message: `蜗牛签到响应无法解析（HTTP ${resp.status}）`, pointsDelta: null };
    }
    const code = readNum(json, "code");
    const msg = readStr(json, "msg");
    const already = code === 1001 || msg.includes("今日已签到") || msg.includes("已经签到");
    if (already) {
      return { success: true, alreadyCheckedIn: true, message: "今日已签到，无需重复签到", pointsDelta: 0 };
    }
    if (code !== 1) {
      return { success: false, alreadyCheckedIn: false, message: `蜗牛签到失败：${msg || "未知错误"}`, pointsDelta: null };
    }
    const info = isRecordObject(json["info"]) ? json["info"] : {};
    const points = readNum(info, "points") || 10;
    return {
      success: true,
      alreadyCheckedIn: false,
      message: msg ? `签到成功（+${points} 积分，${msg}）` : `签到成功（+${points} 积分）`,
      pointsDelta: points,
    };
  }
}
