/**
 * HDHaven 客户端（零本地无头浏览器）：
 * - 登录通过 CloudChallengeGateway.solveTurnstile() 获取一次性 turnstile_token；
 * - 支持持久化会话 Cookie 回调；
 * - 支持按 TMDB ID 检索网盘资源/磁力、按需解锁（POST /api/resources/unlock）与每日签到。
 */

import type { ResourceType } from "../domain.js";
import type { CommunityUnlockResult } from "../acquisition-v2/candidate-resolver.js";
import type { CloudChallengeGateway } from "../cloud-solver/index.js";
import { DEFAULT_HDHAVEN_BASE_URL, validateHdhiveBaseUrl, validateHdhavenBaseUrl } from "./types.js";
import {
  appendPasswordToShareUrl,
  assertProtectedSiteNotRehearsal,
  detectDriveBrandFromHint,
  detectDriveBrandFromUrl,
  formatCookieHeader,
  isRecordObject,
  parseCookieHeader,
  parseHumanSizeToBytes,
  parseSetCookies,
  readNum,
  readStr,
} from "./protected-site-utils.js";

export interface HdhavenHttpResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null; getSetCookie?: () => string[] };
  text(): Promise<string>;
}

export type HdhavenFetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<HdhavenHttpResponseLike>;

export interface HdhavenSessionStore {
  read(): Promise<{ cookieHeader: string; username: string } | null>;
  write(session: { cookieHeader: string; username: string; updatedAt: string } | null): Promise<void>;
}

export interface HdhavenClientOptions {
  baseUrl?: string;
  username: string;
  password: string;
  timeoutSeconds?: number;
  cloudGateway?: CloudChallengeGateway;
  sessionStore?: HdhavenSessionStore;
  fetchFn?: HdhavenFetchFn;
}

export interface HdhavenResourceItem {
  slug: string;
  title: string;
  driveBrand: ResourceType;
  unlockCost: number;
  isUnlocked: boolean;
  url: string;
  password: string;
  sizeBytes: number | null;
  resolution: string;
  episodeRange: string;
}

export interface HdhavenCheckinOutcome {
  success: boolean;
  alreadyCheckedIn: boolean;
  message: string;
  pointsDelta: number | null;
}

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

function normalizeUuidSlug(slug: string): string {
  const clean = slug.trim().replace(/-/g, "");
  if (clean.length === 32 && /^[0-9a-f]{32}$/i.test(clean)) {
    return `${clean.slice(0, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}-${clean.slice(16, 20)}-${clean.slice(20)}`;
  }
  return slug.trim();
}

export class HdhavenClient {
  readonly baseUrl: string;
  private readonly username: string;
  private readonly password: string;
  private readonly timeoutMs: number;
  private readonly cloudGateway: CloudChallengeGateway | undefined;
  private readonly sessionStore: HdhavenSessionStore | undefined;
  private readonly fetchFn: HdhavenFetchFn;
  private cookies: Record<string, string> = {};
  private sessionLoaded = false;

  constructor(options: HdhavenClientOptions) {
    // 兼容自定义镜像地址
    this.baseUrl = options.baseUrl?.trim()
      ? validateHdhavenBaseUrl(options.baseUrl)
      : validateHdhiveBaseUrl(DEFAULT_HDHAVEN_BASE_URL);
    this.username = options.username.trim();
    this.password = options.password;
    this.timeoutMs = Math.max(5, Math.min(120, Math.trunc(options.timeoutSeconds ?? 45))) * 1000;
    this.cloudGateway = options.cloudGateway;
    this.sessionStore = options.sessionStore;
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
  }

  private async ensureSessionLoaded(): Promise<void> {
    if (this.sessionLoaded) return;
    this.sessionLoaded = true;
    const saved = await this.sessionStore?.read().catch(() => null);
    if (saved && saved.username === this.username && saved.cookieHeader) {
      this.cookies = { ...parseCookieHeader(saved.cookieHeader), ...this.cookies };
    }
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const base: Record<string, string> = {
      "User-Agent": DEFAULT_UA,
      Accept: "*/*",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      Origin: this.baseUrl,
      Referer: `${this.baseUrl}/`,
      "sec-ch-ua": '"Chromium";v="128", "Not(A:Brand";v="24", "Google Chrome";v="128"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"Windows"',
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-origin",
      ...extra,
    };
    const cookieHeader = formatCookieHeader(this.cookies);
    if (cookieHeader) base["Cookie"] = cookieHeader;
    return base;
  }

  private async rawRequest(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal } = {
        method,
        headers: this.headers(body ? { "Content-Type": "application/json" } : undefined),
        signal: controller.signal,
      };
      if (body !== undefined) {
        init.body = JSON.stringify(body);
      }
      const resp = await this.fetchFn(`${this.baseUrl}${path}`, init);
      const setCookies = parseSetCookies(resp.headers);
      if (Object.keys(setCookies).length > 0) {
        this.cookies = { ...this.cookies, ...setCookies };
      }
      const text = await resp.text();
      let json: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = JSON.parse(text);
        if (isRecordObject(parsed)) json = parsed;
      } catch {
        json = null;
      }
      return { status: resp.status, json, text };
    } finally {
      clearTimeout(timer);
    }
  }

  async login(force = false): Promise<void> {
    assertProtectedSiteNotRehearsal("HDHaven");
    await this.ensureSessionLoaded();
    if (!force && this.cookies["hdh_session"]) return;
    if (!this.username || !this.password) {
      throw new Error("HDHaven 未配置用户名或密码");
    }

    const confResp = await this.rawRequest("GET", "/api/auth/registration-config");
    const confData = isRecordObject(confResp.json?.["data"]) ? confResp.json["data"] : {};
    const siteKey = readStr(confData, "turnstile_site_key");
    if (!siteKey) {
      throw new Error("HDHaven registration-config 未返回 turnstile_site_key");
    }
    if (!this.cloudGateway?.hasTurnstileSolver) {
      throw new Error("HDHaven 登录需要 Turnstile 验证，请先在「设置 → 云端过盾与人机验证服务」中配置");
    }
    const cfToken = await this.cloudGateway.solveTurnstile({
      pageUrl: `${this.baseUrl}/login`,
      siteKey,
      action: "login",
    });

    const loginResp = await this.rawRequest("POST", "/api/auth/login", {
      username: this.username,
      password: this.password,
      turnstile_token: cfToken,
    });
    if (loginResp.status < 200 || loginResp.status >= 300 || loginResp.json?.["success"] !== true) {
      const msg = readStr(loginResp.json ?? {}, "message") || `HTTP ${loginResp.status}`;
      throw new Error(`HDHaven 登录失败：${msg}`);
    }
    await this.sessionStore?.write({
      cookieHeader: formatCookieHeader(this.cookies),
      username: this.username,
      updatedAt: new Date().toISOString(),
    });
  }

  private async requestAuthed(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
    assertProtectedSiteNotRehearsal("HDHaven");
    await this.login(false);
    let resp = await this.rawRequest(method, path, body);
    if (resp.status === 401 || (resp.status === 403 && !resp.text.includes("BROWSER_REQUIRED"))) {
      this.cookies = {};
      await this.sessionStore?.write(null);
      await this.login(true);
      resp = await this.rawRequest(method, path, body);
    }
    return resp;
  }

  async searchResources(input: {
    tmdbId: number;
    mediaType: "movie" | "tv";
    includeMagnets?: boolean;
  }): Promise<HdhavenResourceItem[]> {
    const typePath = input.mediaType === "movie" ? "movie" : "tv";
    const resp = await this.requestAuthed("GET", `/api/resources/${typePath}/${Math.trunc(input.tmdbId)}`);
    if (resp.status >= 400) {
      throw new Error(`HDHaven 资源检索失败（HTTP ${resp.status}）`);
    }
    const dataField = resp.json?.["data"];
    const rawList: unknown[] = Array.isArray(dataField)
      ? dataField
      : isRecordObject(dataField)
        ? ((Array.isArray(dataField["items"]) ? dataField["items"] : dataField["resources"]) as unknown[] ?? [])
        : [];
    const out: HdhavenResourceItem[] = [];
    for (const raw of rawList) {
      if (!isRecordObject(raw)) continue;
      const panType = readStr(raw, "pan_type") || readStr(raw, "storage") || readStr(raw, "type");
      const rawUrl = readStr(raw, "share_url") || readStr(raw, "link") || readStr(raw, "url");
      const pwd =
        readStr(raw, "access_code") ||
        readStr(raw, "code") ||
        readStr(raw, "pwd") ||
        readStr(raw, "share_code");
      const brand = detectDriveBrandFromUrl(rawUrl) ?? detectDriveBrandFromHint(panType);
      if (!brand) continue;
      const url = rawUrl ? appendPasswordToShareUrl(rawUrl, pwd, brand) : "";
      const unlockCost = Math.max(
        0,
        Math.trunc(readNum(raw, "unlock_points") || readNum(raw, "points") || readNum(raw, "cost")),
      );
      const isUnlocked = Boolean(raw["is_unlocked"]) || Boolean(url);
      const remark = readStr(raw, "remark");
      const origTitle = readStr(raw, "title") || readStr(raw, "name");
      const slug = readStr(raw, "slug") || readStr(raw, "id");
      if (!slug) continue;
      const sizeBytes =
        readNum(raw, "size_bytes") > 0
          ? readNum(raw, "size_bytes")
          : parseHumanSizeToBytes(readStr(raw, "share_size") || readStr(raw, "size"));
      out.push({
        slug,
        title: remark.length >= 6 ? remark : origTitle,
        driveBrand: brand,
        unlockCost,
        isUnlocked,
        url,
        password: pwd,
        sizeBytes,
        resolution: readStr(raw, "resolution"),
        episodeRange: readStr(raw, "episode_range"),
      });
    }

    if (input.includeMagnets) {
      const magResp = await this.requestAuthed("GET", `/api/magnets/${typePath}/${Math.trunc(input.tmdbId)}`);
      if (magResp.status === 200) {
        const magData = magResp.json?.["data"];
        const list = isRecordObject(magData)
          ? (Array.isArray(magData["results"]) ? magData["results"] : magData["list"])
          : Array.isArray(magData)
            ? magData
            : [];
        if (Array.isArray(list)) {
          for (const raw of list) {
            if (!isRecordObject(raw)) continue;
            const magnet = readStr(raw, "magnet") || readStr(raw, "url");
            if (!/^magnet:\?/i.test(magnet)) continue;
            const title = readStr(raw, "title");
            const slug = readStr(raw, "info_hash") || title;
            const sizeBytes =
              readNum(raw, "size_bytes") > 0
                ? readNum(raw, "size_bytes")
                : parseHumanSizeToBytes(readStr(raw, "size"));
            out.push({
              slug,
              title,
              driveBrand: "magnet",
              unlockCost: 0,
              isUnlocked: true,
              url: magnet,
              password: "",
              sizeBytes,
              resolution: "",
              episodeRange: "",
            });
          }
        }
      }
    }
    return out;
  }

  async unlockResource(slug: string): Promise<CommunityUnlockResult> {
    assertProtectedSiteNotRehearsal("HDHaven");
    const uuid = normalizeUuidSlug(slug);
    const resp = await this.requestAuthed("POST", "/api/resources/unlock", { slug: uuid });
    if (resp.status === 404) {
      return { ok: false, deadLink: true, notCharged: true, reason: "HDHaven 资源不存在或已失效" };
    }
    if (resp.status < 200 || resp.status >= 300 || resp.json?.["success"] !== true) {
      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: readStr(resp.json ?? {}, "message") || `HDHaven 解锁失败（HTTP ${resp.status}）`,
      };
    }
    const data = isRecordObject(resp.json?.["data"]) ? resp.json["data"] : {};
    const rawUrl = readStr(data, "url") || readStr(data, "share_url");
    const pwd = readStr(data, "access_code") || readStr(data, "code") || readStr(data, "pwd");
    if (!rawUrl) {
      return { ok: false, deadLink: true, notCharged: false, reason: "HDHaven 解锁未返回分享链接" };
    }
    const brand = detectDriveBrandFromUrl(rawUrl);
    return {
      ok: true,
      url: appendPasswordToShareUrl(rawUrl, pwd, brand),
      ...(pwd ? { password: pwd } : {}),
      ...(brand ? { driveBrand: brand } : {}),
    };
  }

  async checkin(mode: "normal" | "gambler" = "normal"): Promise<HdhavenCheckinOutcome> {
    assertProtectedSiteNotRehearsal("HDHaven");
    const endpoint = mode === "gambler" ? "/api/account/checkin/gamble" : "/api/account/checkin";
    const resp = await this.requestAuthed("POST", endpoint);
    if (resp.status === 409) {
      return {
        success: true,
        alreadyCheckedIn: true,
        message: "今日已签到，无需重复签到",
        pointsDelta: 0,
      };
    }
    if (resp.status < 200 || resp.status >= 300 || resp.json?.["success"] !== true) {
      const msg = readStr(resp.json ?? {}, "message") || `HTTP ${resp.status}`;
      return { success: false, alreadyCheckedIn: false, message: `HDHaven 签到失败：${msg}`, pointsDelta: null };
    }
    const data = isRecordObject(resp.json?.["data"]) ? resp.json["data"] : {};
    const delta = readNum(data, "points_change") || readNum(data, "award") || readNum(data, "points");
    return {
      success: true,
      alreadyCheckedIn: false,
      message: readStr(resp.json ?? {}, "message") || (delta ? `签到成功（${delta > 0 ? `+${delta}` : delta} 积分）` : "签到成功"),
      pointsDelta: delta || null,
    };
  }
}
