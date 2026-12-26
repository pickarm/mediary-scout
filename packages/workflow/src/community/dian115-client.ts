/**
 * Dian115 门户客户端（零本地无头浏览器）：
 * - 使用 Node.js 原生 node:crypto 生成 P-256 密钥对并执行 IEEE P1363 ECDSA-SHA256 请求签名；
 * - 登录/解锁所需 Turnstile 令牌委托外部 CloudChallengeGateway.solveTurnstile()；
 * - 支持按 TMDB ID（XOR 编码）检索、按需解锁（POST /api/portal/unlock）与每日签到。
 */

import { generateKeyPairSync, randomBytes, sign as cryptoSign, type KeyObject } from "node:crypto";
import type { CommunityUnlockResult } from "../acquisition-v2/candidate-resolver.js";
import type { CloudChallengeGateway } from "../cloud-solver/index.js";
import { DEFAULT_DIAN115_BASE_URL, validateDian115BaseUrl } from "./types.js";
import {
  appendPasswordToShareUrl,
  assertProtectedSiteNotRehearsal,
  detectDriveBrandFromUrl,
  formatCookieHeader,
  isRecordObject,
  parseCookieHeader,
  parseHumanSizeToBytes,
  parseSetCookies,
  readNum,
  readStr,
} from "./protected-site-utils.js";

const XOR_MASK = [55, 161, 92, 233] as const;

export function encodeDian115ResourceKey(
  source: string,
  mediaType: string,
  resourceId: number,
  season = 0,
): string {
  const raw = Buffer.from(
    `1|${source.trim().toLowerCase()}|${mediaType.trim().toLowerCase()}|${Math.trunc(resourceId)}|${Math.trunc(season)}`,
    "utf8",
  );
  const masked = Buffer.alloc(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    masked[i] = raw[i]! ^ XOR_MASK[i % XOR_MASK.length]!;
  }
  return masked.toString("base64url");
}

export interface Dian115HttpResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null; getSetCookie?: () => string[] };
  text(): Promise<string>;
}

export type Dian115FetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<Dian115HttpResponseLike>;

export interface Dian115SessionStore {
  read(): Promise<{ token: string; email: string } | null>;
  write(session: { token: string; email: string; updatedAt: string } | null): Promise<void>;
}

export interface Dian115ClientOptions {
  baseUrl?: string;
  email: string;
  password: string;
  timeoutSeconds?: number;
  cloudGateway?: CloudChallengeGateway;
  sessionStore?: Dian115SessionStore;
  fetchFn?: Dian115FetchFn;
}

export interface Dian115ShareItem {
  shareId: number;
  resourceId: number;
  title: string;
  url: string;
  password: string;
  unlockCost: number;
  isUnlocked: boolean;
  sizeBytes: number | null;
}

export interface Dian115CheckinOutcome {
  success: boolean;
  alreadyCheckedIn: boolean;
  message: string;
  pointsDelta: number | null;
}

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

export class Dian115Client {
  readonly baseUrl: string;
  private readonly email: string;
  private readonly password: string;
  private readonly timeoutMs: number;
  private readonly cloudGateway: CloudChallengeGateway | undefined;
  private readonly sessionStore: Dian115SessionStore | undefined;
  private readonly fetchFn: Dian115FetchFn;

  private readonly privateKey: KeyObject;
  private readonly publicJwk: Record<string, string>;
  private cookies: Record<string, string> = {};
  private proof: { value: string; expiresAt: number } | null = null;
  private browserSessionExpiresAt = 0;
  private serverTimeOffsetMs = 0;
  private sessionLoaded = false;

  constructor(options: Dian115ClientOptions) {
    this.baseUrl = validateDian115BaseUrl(options.baseUrl ?? DEFAULT_DIAN115_BASE_URL);
    this.email = options.email.trim();
    this.password = options.password;
    this.timeoutMs = Math.max(5, Math.min(120, Math.trunc(options.timeoutSeconds ?? 45))) * 1000;
    this.cloudGateway = options.cloudGateway;
    this.sessionStore = options.sessionStore;
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));

    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    this.privateKey = privateKey;
    const exported = publicKey.export({ format: "jwk" }) as { x?: string; y?: string };
    this.publicJwk = {
      kty: "EC",
      crv: "P-256",
      x: exported.x ?? "",
      y: exported.y ?? "",
    };
  }

  private async ensureSessionLoaded(): Promise<void> {
    if (this.sessionLoaded) return;
    this.sessionLoaded = true;
    const saved = await this.sessionStore?.read().catch(() => null);
    if (saved && saved.email.toLowerCase() === this.email.toLowerCase() && saved.token) {
      this.cookies["portal_token"] = saved.token;
      this.cookies["__Host-portal_token"] = saved.token;
    }
  }

  private getPortalToken(): string {
    return this.cookies["portal_token"] || this.cookies["__Host-portal_token"] || "";
  }

  private baseHeaders(currentPath: string, extra?: Record<string, string>): Record<string, string> {
    const cleanPath = currentPath.startsWith("/") ? currentPath : "/";
    const headers: Record<string, string> = {
      "User-Agent": DEFAULT_UA,
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      "x-requested-with": "XMLHttpRequest",
      Referer: `${this.baseUrl}${cleanPath}`,
      ...extra,
    };
    const cookieHeader = formatCookieHeader(this.cookies);
    if (cookieHeader) headers["Cookie"] = cookieHeader;
    return headers;
  }

  private signRequest(method: string, apiPath: string): Record<string, string> {
    const timestamp = String(Math.round(Date.now() + this.serverTimeOffsetMs));
    const nonce = randomBytes(24).toString("base64url");
    const pathname = apiPath.split("?")[0] || "/";
    const canonical = `portal-browser-request/v1\n${method.toUpperCase()}\n${pathname}\n${timestamp}\n${nonce}`;
    const sig = cryptoSign("sha256", Buffer.from(canonical, "utf8"), {
      key: this.privateKey,
      dsaEncoding: "ieee-p1363",
    }).toString("base64url");
    return {
      "x-portal-browser-ts": timestamp,
      "x-portal-browser-nonce": nonce,
      "x-portal-browser-sig": sig,
    };
  }

  private async rawRequest(
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal } = {
        method,
        headers: body ? { "Content-Type": "application/json", ...headers } : headers,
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

  private async ensureBrowserProof(currentPath: string): Promise<string> {
    if (this.proof && this.proof.expiresAt > Date.now() + 15_000) {
      return this.proof.value;
    }
    const resp = await this.rawRequest("GET", "/api/portal/auth/browser-challenge", this.baseHeaders(currentPath));
    const proof = readStr(resp.json ?? {}, "proof");
    if (resp.status !== 200 || !proof) {
      throw new Error(`Dian115 获取 browser-challenge 失败（HTTP ${resp.status}）`);
    }
    const ttl = Math.max(30, readNum(resp.json ?? {}, "ttl") || 600);
    this.proof = { value: proof, expiresAt: Date.now() + ttl * 1000 };
    return proof;
  }

  private async ensureBrowserSession(currentPath: string, proof: string): Promise<void> {
    if (this.browserSessionExpiresAt > Date.now() + 15_000) {
      return;
    }
    const headers = this.baseHeaders(currentPath, { "x-portal-browser-proof": proof });
    const resp = await this.rawRequest("POST", "/api/portal/auth/browser-session", headers, {
      public_jwk: this.publicJwk,
    });
    if (resp.status !== 200) {
      throw new Error(`Dian115 browser-session 握手失败（HTTP ${resp.status}）`);
    }
    const serverTimeMs = readNum(resp.json ?? {}, "server_time_ms");
    this.serverTimeOffsetMs = serverTimeMs > 0 ? serverTimeMs - Date.now() : 0;
    const ttl = Math.max(60, readNum(resp.json ?? {}, "ttl") || 1800);
    this.browserSessionExpiresAt = Date.now() + ttl * 1000;
  }

  private async resolveTurnstileIfNeeded(action: "portal_login" | "portal_unlock"): Promise<string | null> {
    const proof = await this.ensureBrowserProof("/login");
    await this.ensureBrowserSession("/login", proof);
    const headers = {
      ...this.baseHeaders("/login", { "x-portal-browser-proof": proof }),
      ...this.signRequest("GET", "/api/portal/auth/policy"),
    };
    const resp = await this.rawRequest("GET", "/api/portal/auth/policy", headers);
    if (resp.json?.["turnstile_enabled"] === false) {
      return null;
    }
    const siteKey = readStr(resp.json ?? {}, "turnstile_site_key");
    if (!siteKey) {
      throw new Error("Dian115 未返回 turnstile_site_key");
    }
    if (!this.cloudGateway?.hasTurnstileSolver) {
      throw new Error("Dian115 验证需要 Turnstile 令牌，请先在「设置 → 云端过盾与人机验证服务」中配置");
    }
    return this.cloudGateway.solveTurnstile({
      pageUrl: `${this.baseUrl}/login`,
      siteKey,
      action,
    });
  }

  async login(force = false): Promise<void> {
    assertProtectedSiteNotRehearsal("Dian115");
    await this.ensureSessionLoaded();
    if (!force && this.getPortalToken()) return;
    if (!this.email || !this.password) {
      throw new Error("Dian115 未配置邮箱或密码");
    }
    const cfToken = await this.resolveTurnstileIfNeeded("portal_login");
    const proof = await this.ensureBrowserProof("/login");
    await this.ensureBrowserSession("/login", proof);
    const body: Record<string, unknown> = { email: this.email, password: this.password };
    if (cfToken) body["turnstile_token"] = cfToken;
    const headers = {
      ...this.baseHeaders("/login", { "x-portal-browser-proof": proof }),
      ...this.signRequest("POST", "/api/portal/auth/login"),
    };
    const resp = await this.rawRequest("POST", "/api/portal/auth/login", headers, body);
    const dataObj = isRecordObject(resp.json?.["data"]) ? resp.json["data"] : {};
    const token =
      this.getPortalToken() ||
      readStr(resp.json ?? {}, "token") ||
      readStr(resp.json ?? {}, "portal_token") ||
      readStr(dataObj, "token") ||
      readStr(dataObj, "portal_token");
    if (resp.status !== 200 || !token) {
      const msg = readStr(resp.json ?? {}, "msg") || readStr(resp.json ?? {}, "message") || `HTTP ${resp.status}`;
      throw new Error(`Dian115 登录失败：${msg}`);
    }
    this.cookies["portal_token"] = token;
    this.cookies["__Host-portal_token"] = token;
    await this.sessionStore?.write({
      token,
      email: this.email,
      updatedAt: new Date().toISOString(),
    });
  }

  private async requestAuthed(
    method: string,
    apiPath: string,
    currentPath: string,
    body?: Record<string, unknown>,
    options?: { retryLogin?: boolean; turnstileAction?: "portal_unlock" },
  ): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
    assertProtectedSiteNotRehearsal("Dian115");
    await this.login(false);
    const proof = await this.ensureBrowserProof(currentPath);
    await this.ensureBrowserSession(currentPath, proof);
    let payload = body ? { ...body } : undefined;
    if (options?.turnstileAction) {
      const cfToken = await this.resolveTurnstileIfNeeded(options.turnstileAction);
      if (cfToken && payload) {
        payload["turnstile_token"] = cfToken;
      }
    }
    const headers = {
      ...this.baseHeaders(currentPath, { "x-portal-browser-proof": proof }),
      ...this.signRequest(method, apiPath),
    };
    const resp = await this.rawRequest(method, apiPath, headers, payload);
    if (resp.status === 401 && options?.retryLogin !== false) {
      this.cookies = {};
      await this.sessionStore?.write(null);
      await this.login(true);
      return this.requestAuthed(method, apiPath, currentPath, body, { ...options, retryLogin: false });
    }
    return resp;
  }

  async searchResources(input: {
    tmdbId: number;
    mediaType: "movie" | "tv";
    season?: number;
  }): Promise<Dian115ShareItem[]> {
    const season = input.mediaType === "tv" ? Math.max(1, Math.trunc(input.season ?? 1)) : 0;
    const key = encodeDian115ResourceKey("tmdb", input.mediaType, input.tmdbId, season);
    const currentPath = `/r/${key}`;
    const resp = await this.requestAuthed(
      "GET",
      `/api/portal/resource-detail?key=${encodeURIComponent(key)}`,
      currentPath,
    );
    if (resp.status >= 400) {
      throw new Error(`Dian115 资源详情请求失败（HTTP ${resp.status}）`);
    }
    const rawShares =
      (Array.isArray(resp.json?.["shares"]) ? resp.json["shares"] : null) ??
      (isRecordObject(resp.json?.["data"]) && Array.isArray(resp.json["data"]["shares"])
        ? resp.json["data"]["shares"]
        : []);
    const resourceObj = isRecordObject(resp.json?.["resource"]) ? resp.json["resource"] : {};
    const resourceId = Math.trunc(readNum(resourceObj, "id") || readNum(resp.json ?? {}, "resource_id"));
    const baseTitle = readStr(resourceObj, "title") || `TMDB ${input.tmdbId}`;
    const out: Dian115ShareItem[] = [];
    for (const raw of rawShares) {
      if (!isRecordObject(raw)) continue;
      const shareId = Math.trunc(readNum(raw, "id") || readNum(raw, "share_id"));
      if (shareId <= 0) continue;
      const rawUrl = readStr(raw, "share_url") || readStr(raw, "url") || readStr(raw, "link");
      const pwd = readStr(raw, "receive_code") || readStr(raw, "password") || readStr(raw, "pwd");
      const brand = detectDriveBrandFromUrl(rawUrl) ?? "115";
      const url = rawUrl ? appendPasswordToShareUrl(rawUrl, pwd, brand) : "";
      const unlockCost = Math.max(0, Math.trunc(readNum(raw, "cost_points") || readNum(raw, "points")));
      const isUnlocked = Boolean(raw["is_unlocked"] || raw["already"] || url);
      const sizeBytes =
        readNum(raw, "size_bytes") > 0
          ? readNum(raw, "size_bytes")
          : parseHumanSizeToBytes(readStr(raw, "size"));
      out.push({
        shareId,
        resourceId,
        title: readStr(raw, "title") || readStr(raw, "name") || baseTitle,
        url,
        password: pwd,
        unlockCost,
        isUnlocked,
        sizeBytes,
      });
    }
    return out;
  }

  async unlockShare(input: { shareId: number; resourceId?: number }): Promise<CommunityUnlockResult> {
    assertProtectedSiteNotRehearsal("Dian115");
    const shareId = Math.trunc(input.shareId);
    if (shareId <= 0) {
      return { ok: false, deadLink: false, notCharged: true, reason: "Dian115 分享 ID 无效" };
    }
    const currentPath = `/s/${encodeDian115ResourceKey("share", "other", shareId, 0)}`;
    const body: Record<string, unknown> = { share_id: shareId };
    if (input.resourceId && input.resourceId > 0) {
      body["resource_id"] = Math.trunc(input.resourceId);
    }
    const resp = await this.requestAuthed("POST", "/api/portal/unlock", currentPath, body, {
      turnstileAction: "portal_unlock",
    });
    const code = readStr(resp.json ?? {}, "code");
    if (resp.status !== 200 || (code && code !== "ok" && code !== "0")) {
      const msg = readStr(resp.json ?? {}, "msg") || readStr(resp.json ?? {}, "message") || `HTTP ${resp.status}`;
      return { ok: false, deadLink: resp.status === 404, notCharged: true, reason: `Dian115 解锁失败：${msg}` };
    }
    const shareObj = isRecordObject(resp.json?.["share"]) ? resp.json["share"] : {};
    const rawUrl =
      readStr(shareObj, "share_url") ||
      readStr(shareObj, "url") ||
      readStr(resp.json ?? {}, "share_url") ||
      readStr(resp.json ?? {}, "url");
    const pwd = readStr(shareObj, "receive_code") || readStr(shareObj, "password") || readStr(resp.json ?? {}, "receive_code");
    if (!rawUrl) {
      return { ok: false, deadLink: true, notCharged: false, reason: "Dian115 解锁响应缺少分享链接" };
    }
    const brand = detectDriveBrandFromUrl(rawUrl) ?? "115";
    return {
      ok: true,
      url: appendPasswordToShareUrl(rawUrl, pwd, brand),
      ...(pwd ? { password: pwd } : {}),
      driveBrand: brand,
    };
  }

  async checkin(mode: "normal" | "lucky" = "normal"): Promise<Dian115CheckinOutcome> {
    assertProtectedSiteNotRehearsal("Dian115");
    const resp = await this.requestAuthed("POST", "/api/portal/signin", "/me/signin", { mode }, { retryLogin: false });
    const code = readStr(resp.json ?? {}, "code");
    if (code === "already_signed") {
      return { success: true, alreadyCheckedIn: true, message: "今日已签到，无需重复签到", pointsDelta: 0 };
    }
    if (resp.status !== 200 || (code && code !== "ok" && code !== "0")) {
      const msg = readStr(resp.json ?? {}, "msg") || readStr(resp.json ?? {}, "message") || `HTTP ${resp.status}`;
      return { success: false, alreadyCheckedIn: false, message: `Dian115 签到失败：${msg}`, pointsDelta: null };
    }
    const award = readNum(resp.json ?? {}, "award");
    return {
      success: true,
      alreadyCheckedIn: false,
      message: readStr(resp.json ?? {}, "message") || (award ? `签到成功（+${award} 积分）` : "签到成功"),
      pointsDelta: award || null,
    };
  }
}

export { parseCookieHeader };
