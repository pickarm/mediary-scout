import { brandOfUrl } from "../acquisition-v2/resource-link.js";
import { DEFAULT_ACCOUNT_ID, type MediaType, type ResourceType } from "../domain.js";
import { validateJuyingBaseUrl } from "./types.js";

const JUYING_SESSION_CACHE_SYMBOL = Symbol.for("media-track.juying-session-cache.v1");
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const SESSION_EXPIRY_BUFFER_MS = 60_000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const DEAD_RESOURCE_MESSAGE_RE =
  /不存在|已失效|已删除|已取消|已过期|分享失效|链接失效|资源失效|not[\s_-]*found|invalid[\s_-]*share|expired/i;
const NOT_CHARGED_MESSAGE_RE =
  /积分不足|余额不足|点数不足|未扣分|insufficient|not[\s_-]*enough[\s_-]*points|quota|rate[\s_-]*limit/i;

export interface JuyingResponseLike {
  ok: boolean;
  status: number;
  headers?: {
    get(name: string): string | null;
    getSetCookie?: () => string[];
  };
  json(): Promise<unknown>;
  text?: () => Promise<string>;
}

export type JuyingFetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: RequestRedirect;
    signal?: AbortSignal;
  },
) => Promise<JuyingResponseLike>;

export interface JuyingClientOptions {
  accountId?: string;
  baseUrl: string;
  username: string;
  password: string;
  fetchFn?: JuyingFetchFn;
  requestTimeoutMs?: number;
  nowMs?: () => number;
}

export interface JuyingMovieSearchInput {
  tmdbId?: number;
  mediaType?: MediaType;
  keyword?: string;
  title?: string;
  originalTitle?: string;
  aliases?: readonly string[];
  year?: number;
}

export interface JuyingMovieMatch {
  id: string;
  title: string;
  originalTitle: string;
  tmdbId: number | null;
  mediaType: string | null;
  year: number | null;
}

export interface JuyingResourceItem {
  id: string;
  title: string;
  url: string;
  password: string;
  driveBrand: ResourceType | null;
  unlockCost: number;
  requiresUnlock: boolean;
  sizeBytes: number | null;
  resolution: string;
  datetime: string;
  rawPayload: Record<string, unknown>;
}

export type JuyingAccessResourceResult =
  | {
      ok: true;
      url: string;
      password?: string;
      driveBrand?: ResourceType;
    }
  | {
      ok: false;
      deadLink: boolean;
      notCharged: boolean;
      reason: string;
    };

export interface JuyingCheckinOptions {
  includeLucky?: boolean;
}

export interface JuyingCheckinLuckyResult {
  attempted: boolean;
  status: "won" | "already_drawn" | "unavailable" | "failed";
  rewardSummary?: string;
  message?: string;
  rawPayload?: Record<string, unknown>;
}

export interface JuyingCheckinResult {
  status: "success" | "already_checked_in" | "failed" | "skipped";
  rewardSummary: string;
  errorMessage?: string;
  lucky?: JuyingCheckinLuckyResult;
  rawPayload?: Record<string, unknown>;
}

export class JuyingAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JuyingAuthError";
  }
}

export class JuyingProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JuyingProtocolError";
  }
}

export class JuyingRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JuyingRequestError";
  }
}

interface JuyingSessionState {
  version: number;
  token: string | null;
  csrfToken: string | null;
  cookies: Record<string, string>;
  expiresAtMs: number | null;
  updatedAtMs: number;
}

interface JuyingSessionRegistry {
  sessions: Map<string, JuyingSessionState>;
  locks: Map<string, Promise<void>>;
}

function getJuyingSessionRegistry(): JuyingSessionRegistry {
  const root = globalThis as typeof globalThis & {
    [JUYING_SESSION_CACHE_SYMBOL]?: JuyingSessionRegistry;
  };
  if (!root[JUYING_SESSION_CACHE_SYMBOL]) {
    root[JUYING_SESSION_CACHE_SYMBOL] = {
      sessions: new Map(),
      locks: new Map(),
    };
  }
  return root[JUYING_SESSION_CACHE_SYMBOL];
}

function isRehearsalMode(): boolean {
  return process.env.MEDIA_TRACK_REHEARSAL === "1";
}

function defaultFetchFn(
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: RequestRedirect;
    signal?: AbortSignal;
  },
): Promise<JuyingResponseLike> {
  return fetch(url, {
    method: init.method,
    headers: init.headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
    redirect: "manual",
    ...(init.signal ? { signal: init.signal } : {}),
  });
}

export class JuyingClient {
  readonly accountId: string;
  readonly baseUrl: string;
  private readonly username: string;
  private readonly password: string;
  private readonly fetchFn: JuyingFetchFn;
  private readonly requestTimeoutMs: number;
  private readonly nowMs: () => number;
  private readonly sessionKey: string;

  constructor(options: JuyingClientOptions) {
    this.accountId = (options.accountId ?? "").trim() || DEFAULT_ACCOUNT_ID;
    this.baseUrl = validateJuyingBaseUrl(options.baseUrl);
    this.username = options.username.trim();
    this.password = options.password;
    this.fetchFn = options.fetchFn ?? defaultFetchFn;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.sessionKey = `juying:${this.accountId}:${this.baseUrl}`;
  }

  hasCredentials(): boolean {
    return this.username.length > 0 && this.password.length > 0;
  }

  clearCachedSession(): void {
    getJuyingSessionRegistry().sessions.delete(this.sessionKey);
  }

  /**
   * 步骤 3：优先按 tmdb_id + media_type 精确匹配，无 tmdbId 或未命中时回退 keyword 按归一化片名 + 年份匹配。
   */
  async searchMovies(input: JuyingMovieSearchInput): Promise<JuyingMovieMatch | null> {
    this.assertNotRehearsal("检索影片");
    this.assertCredentials();

    const tmdbId =
      typeof input.tmdbId === "number" && Number.isFinite(input.tmdbId) && input.tmdbId > 0
        ? Math.trunc(input.tmdbId)
        : null;

    if (tmdbId !== null) {
      const tmdbPath = `/api/app/movies/?tmdb_id=${tmdbId}`;
      const payload = await this.requestJson("GET", tmdbPath);
      const items = extractArrayFromPayload(payload, [
        "results",
        "items",
        "movies",
        "data",
        "list",
      ]);
      const matched = matchMovieByTmdb(items, tmdbId, input.mediaType);
      if (matched) {
        return matched;
      }
    }

    const searchQueries = collectSearchQueries(input);
    for (const query of searchQueries) {
      const keywordPath = `/api/app/movies/?keyword=${encodeURIComponent(query)}`;
      const payload = await this.requestJson("GET", keywordPath);
      const items = extractArrayFromPayload(payload, [
        "results",
        "items",
        "movies",
        "data",
        "list",
      ]);
      const matched = matchMovieByKeyword(items, {
        queries: searchQueries,
        ...(input.year !== undefined ? { year: input.year } : {}),
        ...(input.mediaType !== undefined ? { mediaType: input.mediaType } : {}),
      });
      if (matched) {
        return matched;
      }
    }

    return null;
  }

  /**
   * 步骤 4a：拉取影片下的资源列表（只读列表，不触发扣分或取链接口）。
   */
  async listMovieResources(movieId: string): Promise<JuyingResourceItem[]> {
    this.assertNotRehearsal("拉取资源列表");
    this.assertCredentials();

    const normalizedId = movieId.trim();
    if (!normalizedId) {
      return [];
    }

    const payload = await this.requestJson(
      "GET",
      `/api/app/movie/${encodeURIComponent(normalizedId)}/resources/`,
    );
    const items = extractArrayFromPayload(payload, [
      "resources",
      "results",
      "items",
      "data",
      "list",
    ]);

    const parsed: JuyingResourceItem[] = [];
    for (const item of items) {
      const resource = parseJuyingResourceItem(item);
      if (resource) {
        parsed.push(resource);
      }
    }
    return parsed;
  }

  /**
   * 步骤 4b：按需取链/解锁接口（POST /api/app/resource/{id}/access/，405 兼容回退 GET）。
   */
  async accessResource(resourceId: string): Promise<JuyingAccessResourceResult> {
    if (isRehearsalMode()) {
      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: "演练模式已禁用聚影外网取链请求",
      };
    }

    const normalizedId = resourceId.trim();
    if (!normalizedId) {
      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: "聚影资源 ID 为空，无法取链",
      };
    }

    if (!this.hasCredentials()) {
      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: "聚影账号或密码未配置，未执行取链",
      };
    }

    const path = `/api/app/resource/${encodeURIComponent(normalizedId)}/access/`;

    try {
      let response = await this.sendAuthenticatedRequest("POST", path, {});
      if (response.status === 405) {
        response = await this.sendAuthenticatedRequest("GET", path);
      }

      if (response.status === 404 || response.status === 410) {
        return {
          ok: false,
          deadLink: true,
          notCharged: true,
          reason: `聚影资源不存在或已下线（HTTP ${response.status}）`,
        };
      }

      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          deadLink: false,
          notCharged: true,
          reason: `聚影登录态或访问权限校验失败（HTTP ${response.status}）`,
        };
      }

      if (response.status === 402) {
        return {
          ok: false,
          deadLink: false,
          notCharged: true,
          reason: "聚影积分余额不足，未执行取链",
        };
      }

      if (!response.ok) {
        const bodyReason = await this.safeReadErrorReason(response);
        const deadLink = DEAD_RESOURCE_MESSAGE_RE.test(bodyReason);
        return {
          ok: false,
          deadLink,
          notCharged: true,
          reason: bodyReason
            ? `聚影取链失败（HTTP ${response.status}）：${bodyReason}`
            : `聚影取链请求失败（HTTP ${response.status}）`,
        };
      }

      let data: unknown;
      try {
        data = await response.json();
      } catch (error) {
        return {
          ok: false,
          deadLink: false,
          notCharged: true,
          reason: `聚影取链返回非 JSON 响应：${this.redactSecrets(
            error instanceof Error ? error.message : String(error),
          )}`,
        };
      }

      return parseAccessResourcePayload(data, (raw) => this.redactSecrets(raw));
    } catch (error) {
      const safeReason = this.redactSecrets(
        error instanceof Error ? error.message : String(error),
      );
      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: safeReason || "聚影取链请求异常",
      };
    }
  }

  /**
   * 波次 3 签到接口：POST /api/app/checkin/do/（405 回退 GET），
   * 并按需串行尝试幸运奖池 POST /api/app/checkin/lucky/（404/405 温降级，绝不覆盖主签到成功）。
   */
  async checkin(options?: JuyingCheckinOptions): Promise<JuyingCheckinResult> {
    if (isRehearsalMode()) {
      return {
        status: "skipped",
        rewardSummary: "",
        errorMessage: "演练模式已禁用聚影外网签到请求",
      };
    }

    if (!this.hasCredentials()) {
      return {
        status: "skipped",
        rewardSummary: "",
        errorMessage: "聚影账号或密码未配置，跳过签到",
      };
    }

    const checkinPath = "/api/app/checkin/do/";
    let response: JuyingResponseLike;
    try {
      response = await this.sendAuthenticatedRequest("POST", checkinPath, {});
      if (response.status === 405) {
        response = await this.sendAuthenticatedRequest("GET", checkinPath);
      }
    } catch (error) {
      const safeReason = this.redactSecrets(
        error instanceof Error ? error.message : String(error),
      );
      return {
        status: "failed",
        rewardSummary: "",
        errorMessage: safeReason || "聚影签到请求异常",
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        status: "failed",
        rewardSummary: "",
        errorMessage: `聚影登录态或访问权限校验失败（HTTP ${response.status}）`,
      };
    }

    if (!response.ok) {
      const detail = await this.safeReadErrorReason(response);
      return {
        status: "failed",
        rewardSummary: "",
        errorMessage: detail
          ? `聚影签到失败（HTTP ${response.status}）：${detail}`
          : `聚影签到请求失败（HTTP ${response.status}）`,
      };
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch (error) {
      return {
        status: "failed",
        rewardSummary: "",
        errorMessage: `聚影签到返回非 JSON 响应：${this.redactSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
      };
    }

    if (!isRecord(data)) {
      return {
        status: "failed",
        rewardSummary: "",
        errorMessage: "聚影签到响应格式无效",
      };
    }

    const parsedMain = parseJuyingCheckinMainPayload(data, (raw) => this.redactSecrets(raw));
    if (parsedMain.status === "failed") {
      return {
        status: "failed",
        rewardSummary: "",
        errorMessage: parsedMain.errorMessage ?? "聚影签到接口返回失败",
        rawPayload: data,
      };
    }

    let rewardSummary = parsedMain.rewardSummary;
    let lucky: JuyingCheckinLuckyResult | undefined;

    if (options?.includeLucky !== false) {
      lucky = await this.tryCheckinLucky();
      if (lucky.status === "won" && lucky.rewardSummary) {
        rewardSummary = rewardSummary
          ? `${rewardSummary} · ${lucky.rewardSummary}`
          : lucky.rewardSummary;
      }
    }

    return {
      status: parsedMain.status,
      rewardSummary,
      ...(lucky ? { lucky } : {}),
      rawPayload: data,
    };
  }

  private async tryCheckinLucky(): Promise<JuyingCheckinLuckyResult> {
    const luckyPath = "/api/app/checkin/lucky/";
    try {
      const response = await this.sendAuthenticatedRequest("POST", luckyPath, {});
      if (response.status === 404 || response.status === 405) {
        return {
          attempted: true,
          status: "unavailable",
          message: "当前聚影实例未开启幸运奖池",
        };
      }
      if (!response.ok) {
        const detail = await this.safeReadErrorReason(response);
        return {
          attempted: true,
          status: "failed",
          message: detail
            ? `幸运奖池请求失败（HTTP ${response.status}）：${detail}`
            : `幸运奖池请求失败（HTTP ${response.status}）`,
        };
      }

      let data: unknown;
      try {
        data = await response.json();
      } catch (error) {
        return {
          attempted: true,
          status: "failed",
          message: `幸运奖池返回非 JSON 响应：${this.redactSecrets(
            error instanceof Error ? error.message : String(error),
          )}`,
        };
      }

      return parseJuyingLuckyPayload(data, (raw) => this.redactSecrets(raw));
    } catch (error) {
      return {
        attempted: true,
        status: "failed",
        message: this.redactSecrets(
          error instanceof Error ? error.message : String(error),
        ),
      };
    }
  }

  private assertNotRehearsal(action: string): void {
    if (isRehearsalMode()) {
      throw new JuyingRequestError(`演练模式已禁止聚影外网${action}`);
    }
  }

  private assertCredentials(): void {
    if (!this.hasCredentials()) {
      throw new JuyingAuthError("聚影用户名或密码未配置");
    }
  }

  private async requestJson(method: "GET" | "POST", pathWithQuery: string, body?: unknown): Promise<unknown> {
    const response = await this.sendAuthenticatedRequest(method, pathWithQuery, body);
    if (response.status === 404) {
      return [];
    }
    if (response.status === 401 || response.status === 403) {
      throw new JuyingAuthError(`聚影鉴权失败（HTTP ${response.status}）`);
    }
    if (!response.ok) {
      const detail = await this.safeReadErrorReason(response);
      throw new JuyingRequestError(
        detail
          ? `聚影请求失败（HTTP ${response.status}）：${detail}`
          : `聚影请求失败（HTTP ${response.status}）`,
      );
    }

    try {
      return await response.json();
    } catch (error) {
      const msg = this.redactSecrets(
        error instanceof Error ? error.message : String(error),
      );
      throw new JuyingProtocolError(`聚影返回非 JSON 响应：${msg}`);
    }
  }

  private async sendAuthenticatedRequest(
    method: "GET" | "POST",
    pathWithQuery: string,
    body?: unknown,
  ): Promise<JuyingResponseLike> {
    const session = await this.ensureSession();
    let response = await this.performFetch(
      `${this.baseUrl}${pathWithQuery}`,
      method,
      this.buildAuthHeaders(session, method, body !== undefined),
      body,
      session,
    );

    if (response.status === 401 || response.status === 403) {
      const refreshed = await this.reauthenticateAfterFailure(session.version);
      response = await this.performFetch(
        `${this.baseUrl}${pathWithQuery}`,
        method,
        this.buildAuthHeaders(refreshed, method, body !== undefined),
        body,
        refreshed,
      );
    }

    return response;
  }

  private buildAuthHeaders(
    session: JuyingSessionState,
    method: "GET" | "POST",
    hasBody: boolean,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (hasBody) {
      headers["Content-Type"] = "application/json";
    }
    if (session.token) {
      headers["Authorization"] = `Bearer ${session.token}`;
    }
    if (method !== "GET" && session.csrfToken) {
      headers["X-CSRFToken"] = session.csrfToken;
    }
    const cookieHeader = serializeCookies(session.cookies);
    if (cookieHeader) {
      headers["Cookie"] = cookieHeader;
    }
    return headers;
  }

  private async ensureSession(): Promise<JuyingSessionState> {
    const registry = getJuyingSessionRegistry();
    const now = this.nowMs();
    const cached = registry.sessions.get(this.sessionKey);
    if (cached && isSessionUsable(cached, now)) {
      return cached;
    }

    const observedVersion = cached?.version ?? 0;
    return this.runLoginExclusive(async () => {
      const currentNow = this.nowMs();
      const latest = registry.sessions.get(this.sessionKey);
      if (latest && latest.version > observedVersion && isSessionUsable(latest, currentNow)) {
        return latest;
      }
      return this.loginAndCacheSession((latest?.version ?? observedVersion) + 1);
    });
  }

  private async reauthenticateAfterFailure(failedVersion: number): Promise<JuyingSessionState> {
    const registry = getJuyingSessionRegistry();
    return this.runLoginExclusive(async () => {
      const currentNow = this.nowMs();
      const latest = registry.sessions.get(this.sessionKey);
      if (latest && latest.version > failedVersion && isSessionUsable(latest, currentNow)) {
        return latest;
      }
      registry.sessions.delete(this.sessionKey);
      const nextVersion = Math.max(failedVersion, latest?.version ?? 0) + 1;
      return this.loginAndCacheSession(nextVersion);
    });
  }

  private async runLoginExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const registry = getJuyingSessionRegistry();
    const previous = registry.locks.get(this.sessionKey) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => held);
    registry.locks.set(this.sessionKey, tail);

    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (registry.locks.get(this.sessionKey) === tail) {
        registry.locks.delete(this.sessionKey);
      }
    }
  }

  /**
   * 步骤 1 + 步骤 2：GET /api/csrf/ → POST /api/app/login/
   */
  private async loginAndCacheSession(nextVersion: number): Promise<JuyingSessionState> {
    this.assertNotRehearsal("登录");
    this.assertCredentials();

    // 步骤 1：获取 CSRF Token 与 Cookie
    const csrfResponse = await this.performFetch(
      `${this.baseUrl}/api/csrf/`,
      "GET",
      { Accept: "application/json" },
    );

    if (!csrfResponse.ok) {
      throw new JuyingProtocolError(`聚影获取 CSRF 失败（HTTP ${csrfResponse.status}）`);
    }

    const cookies: Record<string, string> = {};
    mergeCookiesFromResponse(cookies, csrfResponse);

    let csrfToken =
      cookies["csrftoken"] ??
      cookies["csrf_token"] ??
      cookies["XSRF-TOKEN"] ??
      null;

    try {
      const csrfBody = await csrfResponse.json();
      const jsonCsrf = extractCsrfTokenFromJson(csrfBody);
      if (jsonCsrf) {
        csrfToken = jsonCsrf;
      }
    } catch {
      // 部分实现仅通过 Set-Cookie 下发 csrftoken 且响应体为空
    }

    // 步骤 2：登录换取认证令牌与会话 Cookie
    const loginHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (csrfToken) {
      loginHeaders["X-CSRFToken"] = csrfToken;
    }
    const csrfCookieHeader = serializeCookies(cookies);
    if (csrfCookieHeader) {
      loginHeaders["Cookie"] = csrfCookieHeader;
    }

    const loginResponse = await this.performFetch(
      `${this.baseUrl}/api/app/login/`,
      "POST",
      loginHeaders,
      {
        username: this.username,
        password: this.password,
      },
    );

    if (loginResponse.status === 401 || loginResponse.status === 403) {
      throw new JuyingAuthError(`聚影账号或密码错误（HTTP ${loginResponse.status}）`);
    }
    if (!loginResponse.ok) {
      const detail = await this.safeReadErrorReason(loginResponse);
      throw new JuyingRequestError(
        detail
          ? `聚影登录失败（HTTP ${loginResponse.status}）：${detail}`
          : `聚影登录失败（HTTP ${loginResponse.status}）`,
      );
    }

    const hadSessionCookieBeforeLogin = hasAuthSessionCookie(cookies);
    mergeCookiesFromResponse(cookies, loginResponse);

    let loginPayload: unknown = null;
    try {
      loginPayload = await loginResponse.json();
    } catch {
      loginPayload = null;
    }

    if (isRecord(loginPayload) && isExplicitErrorEnvelope(loginPayload)) {
      const msg = extractEnvelopeErrorMessage(loginPayload);
      throw new JuyingAuthError(
        `聚影登录被拒绝：${this.redactSecrets(msg || "账号校验未通过")}`,
      );
    }

    const parsedLogin = extractLoginSessionFromJson(loginPayload, this.nowMs());
    const hasSessionCookieAfterLogin =
      hasAuthSessionCookie(cookies) ||
      (!hadSessionCookieBeforeLogin && Object.keys(cookies).length > 0 && parsedLogin.token === null);

    if (!parsedLogin.token && !hasSessionCookieAfterLogin) {
      throw new JuyingProtocolError("聚影登录响应缺少有效的认证令牌或会话 Cookie");
    }

    const nextCsrf =
      parsedLogin.csrfToken ??
      cookies["csrftoken"] ??
      cookies["csrf_token"] ??
      csrfToken;

    const session: JuyingSessionState = {
      version: nextVersion,
      token: parsedLogin.token,
      csrfToken: nextCsrf,
      cookies,
      expiresAtMs: parsedLogin.expiresAtMs,
      updatedAtMs: this.nowMs(),
    };

    getJuyingSessionRegistry().sessions.set(this.sessionKey, session);
    return session;
  }

  private async performFetch(
    url: string,
    method: "GET" | "POST",
    headers: Record<string, string>,
    body?: unknown,
    session?: JuyingSessionState,
  ): Promise<JuyingResponseLike> {
    let response: JuyingResponseLike;
    try {
      response = await this.fetchFn(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (error) {
      const safeMessage = this.redactSecrets(
        error instanceof Error ? error.message : String(error),
        session,
      );
      const wrapped = new JuyingRequestError(`聚影网络请求异常：${safeMessage}`);
      if (typeof error === "object" && error !== null && "code" in error) {
        (wrapped as Error & { code?: unknown }).code = (error as { code?: unknown }).code;
      }
      if (typeof error === "object" && error !== null && "cause" in error) {
        (wrapped as Error & { cause?: unknown }).cause = (error as { cause?: unknown }).cause;
      }
      throw wrapped;
    }

    if (REDIRECT_STATUS_CODES.has(response.status)) {
      throw new JuyingProtocolError(
        `JUYING_REDIRECT_BLOCKED: 聚影接口返回重定向（HTTP ${response.status}），已按安全策略阻断以防凭证泄露`,
      );
    }

    return response;
  }

  private async safeReadErrorReason(response: JuyingResponseLike): Promise<string> {
    try {
      const data = await response.json();
      const msg = extractEnvelopeErrorMessage(data);
      if (msg) {
        return this.redactSecrets(msg).slice(0, 160);
      }
    } catch {
      // ignore JSON parse failure when extracting error details
    }
    try {
      if (typeof response.text === "function") {
        const raw = await response.text();
        if (raw.trim()) {
          return this.redactSecrets(raw.trim()).slice(0, 160);
        }
      }
    } catch {
      // ignore text read failure
    }
    return "";
  }

  private redactSecrets(text: string, session?: JuyingSessionState): string {
    let out = text;
    const cached = session ?? getJuyingSessionRegistry().sessions.get(this.sessionKey);
    const secrets = new Set<string>();
    if (this.password) secrets.add(this.password);
    if (cached?.token) secrets.add(cached.token);
    if (cached?.csrfToken) secrets.add(cached.csrfToken);
    if (cached) {
      for (const value of Object.values(cached.cookies)) {
        if (value) secrets.add(value);
      }
    }
    for (const secret of secrets) {
      if (secret.length >= 2) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
    out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]");
    out = out.replace(/(password["'\s:=]+)[^"',\s}]+/gi, "$1[REDACTED]");
    return out;
  }
}

function isSessionUsable(session: JuyingSessionState, nowMs: number): boolean {
  if (!session.token && Object.keys(session.cookies).length === 0) {
    return false;
  }
  if (session.expiresAtMs !== null && session.expiresAtMs - nowMs <= SESSION_EXPIRY_BUFFER_MS) {
    return false;
  }
  return true;
}

function hasAuthSessionCookie(cookies: Record<string, string>): boolean {
  for (const name of Object.keys(cookies)) {
    const lower = name.toLowerCase();
    if (lower !== "csrftoken" && lower !== "csrf_token" && lower !== "xsrf-token") {
      return true;
    }
  }
  return false;
}

function mergeCookiesFromResponse(
  target: Record<string, string>,
  response: JuyingResponseLike,
): void {
  const headerValues: string[] = [];
  if (typeof response.headers?.getSetCookie === "function") {
    headerValues.push(...response.headers.getSetCookie());
  } else {
    const raw = response.headers?.get("set-cookie");
    if (raw) {
      headerValues.push(...splitCombinedSetCookieHeader(raw));
    }
  }

  for (const entry of headerValues) {
    const firstSegment = entry.split(";")[0]?.trim();
    if (!firstSegment) continue;
    const eqIdx = firstSegment.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = firstSegment.slice(0, eqIdx).trim();
    const value = firstSegment.slice(eqIdx + 1).trim();
    if (name && value) {
      target[name] = value;
    }
  }
}

function splitCombinedSetCookieHeader(raw: string): string[] {
  return raw
    .split(/,(?=\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function serializeCookies(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .filter(([, value]) => value.length > 0)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

function extractCsrfTokenFromJson(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const direct = stringValue(
    payload["csrfToken"] ?? payload["csrf_token"] ?? payload["token"],
  ).trim();
  if (direct) return direct;

  const nested = payload["data"];
  if (isRecord(nested)) {
    const nestedToken = stringValue(
      nested["csrfToken"] ?? nested["csrf_token"] ?? nested["token"],
    ).trim();
    if (nestedToken) return nestedToken;
  }
  return null;
}

function extractLoginSessionFromJson(
  payload: unknown,
  nowMs: number,
): { token: string | null; csrfToken: string | null; expiresAtMs: number | null } {
  if (!isRecord(payload)) {
    return { token: null, csrfToken: null, expiresAtMs: null };
  }
  const nested = isRecord(payload["data"]) ? payload["data"] : null;
  const userObj = isRecord(payload["user"]) ? payload["user"] : null;

  const token =
    nonEmptyString(
      payload["token"] ??
        payload["access_token"] ??
        payload["accessToken"] ??
        payload["jwt"] ??
        payload["key"] ??
        nested?.["token"] ??
        nested?.["access_token"] ??
        nested?.["accessToken"] ??
        nested?.["jwt"] ??
        nested?.["key"] ??
        userObj?.["token"],
    ) ?? null;

  const csrfToken =
    nonEmptyString(
      payload["csrfToken"] ??
        payload["csrf_token"] ??
        nested?.["csrfToken"] ??
        nested?.["csrf_token"],
    ) ?? null;

  const rawExpiresIn =
    payload["expires_in"] ??
    payload["expiresIn"] ??
    nested?.["expires_in"] ??
    nested?.["expiresIn"];
  const rawExpiresAt =
    payload["expires_at"] ??
    payload["expiresAt"] ??
    nested?.["expires_at"] ??
    nested?.["expiresAt"];

  let expiresAtMs: number | null = null;
  const expiresInSec = parsePositiveNumber(rawExpiresIn);
  if (expiresInSec !== null) {
    expiresAtMs = nowMs + expiresInSec * 1000;
  } else if (typeof rawExpiresAt === "number" && Number.isFinite(rawExpiresAt) && rawExpiresAt > 0) {
    expiresAtMs = rawExpiresAt > 1e12 ? rawExpiresAt : rawExpiresAt * 1000;
  } else if (typeof rawExpiresAt === "string" && rawExpiresAt.trim()) {
    const parsedMs = Date.parse(rawExpiresAt.trim());
    if (Number.isFinite(parsedMs)) {
      expiresAtMs = parsedMs;
    }
  }

  return { token, csrfToken, expiresAtMs };
}

function isExplicitErrorEnvelope(payload: Record<string, unknown>): boolean {
  if (payload["ok"] === false || payload["success"] === false) {
    return true;
  }
  const code = payload["code"];
  if (typeof code === "number" && code !== 0 && code !== 200) {
    return true;
  }
  return false;
}

function extractEnvelopeErrorMessage(payload: unknown): string {
  if (!isRecord(payload)) return "";
  const nested = isRecord(payload["data"]) ? payload["data"] : null;
  return (
    nonEmptyString(
      payload["message"] ??
        payload["msg"] ??
        payload["error"] ??
        payload["detail"] ??
        nested?.["message"] ??
        nested?.["msg"] ??
        nested?.["error"] ??
        nested?.["detail"],
    ) ?? ""
  );
}

function extractArrayFromPayload(payload: unknown, keys: readonly string[]): unknown[] {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (!isRecord(payload)) {
    return [];
  }
  for (const key of keys) {
    const candidate = payload[key];
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }
  const nestedData = payload["data"];
  if (isRecord(nestedData)) {
    for (const key of keys) {
      const candidate = nestedData[key];
      if (Array.isArray(candidate)) {
        return candidate;
      }
    }
  }
  return [];
}

function matchMovieByTmdb(
  items: readonly unknown[],
  targetTmdbId: number,
  targetMediaType?: MediaType,
): JuyingMovieMatch | null {
  let fallbackSameIdWithoutType: JuyingMovieMatch | null = null;
  for (const raw of items) {
    const movie = parseMovieItem(raw);
    if (!movie) continue;
    if (movie.tmdbId !== null && movie.tmdbId !== targetTmdbId) {
      continue;
    }
    if (movie.tmdbId === targetTmdbId) {
      if (!targetMediaType || !movie.mediaType) {
        if (!targetMediaType) return movie;
        if (!fallbackSameIdWithoutType) {
          fallbackSameIdWithoutType = movie;
        }
        continue;
      }
      if (mediaTypesCompatible(movie.mediaType, targetMediaType)) {
        return movie;
      }
    }
  }
  return fallbackSameIdWithoutType;
}

function matchMovieByKeyword(
  items: readonly unknown[],
  options: {
    queries: readonly string[];
    year?: number;
    mediaType?: MediaType;
  },
): JuyingMovieMatch | null {
  const normalizedTargets = options.queries
    .map((q) => normalizeTitleForMatch(q))
    .filter(Boolean);

  let bestMovie: JuyingMovieMatch | null = null;
  let bestScore = -1;

  for (const raw of items) {
    const movie = parseMovieItem(raw);
    if (!movie) continue;

    if (options.mediaType && movie.mediaType && !mediaTypesCompatible(movie.mediaType, options.mediaType)) {
      continue;
    }

    const candidateNames = [
      movie.title,
      movie.originalTitle,
      ...extractStringAliases(raw),
    ]
      .map((name) => normalizeTitleForMatch(name))
      .filter(Boolean);

    let titleScore = 0;
    for (const target of normalizedTargets) {
      for (const candidateName of candidateNames) {
        if (candidateName === target) {
          titleScore = Math.max(titleScore, 100);
        } else if (
          target.length >= 2 &&
          candidateName.length >= 2 &&
          (candidateName.includes(target) || target.includes(candidateName))
        ) {
          titleScore = Math.max(titleScore, 40);
        }
      }
    }

    if (titleScore === 0) {
      continue;
    }

    let yearScore = 0;
    if (options.year !== undefined && movie.year !== null) {
      const diff = Math.abs(options.year - movie.year);
      if (diff === 0) {
        yearScore = 30;
      } else if (diff === 1) {
        yearScore = 10;
      } else {
        // 年份差距超过 1 年，在精确标题下降低权重；非精确标题直接视为不匹配
        if (titleScore < 100) {
          continue;
        }
        yearScore = -40;
      }
    }

    const totalScore = titleScore + yearScore;
    if (totalScore > bestScore) {
      bestScore = totalScore;
      bestMovie = movie;
    }
  }

  return bestScore >= 40 ? bestMovie : null;
}

function parseMovieItem(raw: unknown): JuyingMovieMatch | null {
  if (!isRecord(raw)) return null;
  const rawId = raw["id"] ?? raw["movie_id"] ?? raw["movieId"];
  const id =
    typeof rawId === "number" && Number.isFinite(rawId)
      ? String(Math.trunc(rawId))
      : nonEmptyString(rawId);
  if (!id) return null;

  const title = nonEmptyString(raw["title"] ?? raw["name"] ?? raw["cn_title"]) ?? "";
  const originalTitle =
    nonEmptyString(raw["original_title"] ?? raw["originalTitle"] ?? raw["en_title"]) ?? "";
  const tmdbId = parsePositiveInt(raw["tmdb_id"] ?? raw["tmdbId"] ?? raw["tmdbid"]);
  const mediaType =
    nonEmptyString(raw["media_type"] ?? raw["mediaType"] ?? raw["type"])?.toLowerCase() ?? null;
  const year = extractYear(
    raw["year"] ?? raw["release_year"] ?? raw["release_date"] ?? raw["first_air_date"],
  );

  return {
    id,
    title: title || originalTitle || `Movie #${id}`,
    originalTitle,
    tmdbId,
    mediaType,
    year,
  };
}

function parseJuyingResourceItem(raw: unknown): JuyingResourceItem | null {
  if (!isRecord(raw)) return null;
  const rawId = raw["id"] ?? raw["resource_id"] ?? raw["resourceId"] ?? raw["slug"];
  const id =
    typeof rawId === "number" && Number.isFinite(rawId)
      ? String(Math.trunc(rawId))
      : nonEmptyString(rawId);
  if (!id) return null;

  const url =
    nonEmptyString(
      raw["url"] ??
        raw["share_url"] ??
        raw["shareUrl"] ??
        raw["share_link"] ??
        raw["shareLink"] ??
        raw["link"],
    ) ?? "";

  const password =
    nonEmptyString(
      raw["password"] ??
        raw["pwd"] ??
        raw["extract_code"] ??
        raw["extractCode"] ??
        raw["access_code"] ??
        raw["accessCode"] ??
        raw["code"],
    ) ?? "";

  const unlockCost = parseNonNegativeInt(
    raw["unlock_cost"] ??
      raw["unlockCost"] ??
      raw["cost"] ??
      raw["points"] ??
      raw["point"] ??
      raw["price"] ??
      raw["score"],
    0,
  );

  const explicitUnlocked = raw["is_unlocked"] === true || raw["unlocked"] === true;
  const explicitLocked =
    raw["requires_unlock"] === true ||
    raw["requiresUnlock"] === true ||
    raw["need_unlock"] === true ||
    raw["is_unlocked"] === false ||
    raw["unlocked"] === false;

  const requiresUnlock =
    !url || explicitLocked || (unlockCost > 0 && !explicitUnlocked);

  const rawBrandField = nonEmptyString(
    raw["drive_brand"] ??
      raw["driveBrand"] ??
      raw["drive_type"] ??
      raw["driveType"] ??
      raw["pan_type"] ??
      raw["panType"] ??
      raw["platform"] ??
      raw["type"],
  );
  const driveBrand =
    (url ? brandOfUrl(url) : null) ?? normalizeJuyingDriveBrand(rawBrandField);

  const title =
    nonEmptyString(raw["title"] ?? raw["name"] ?? raw["resource_name"] ?? raw["remark"]) ??
    `聚影资源 #${id}`;
  const sizeBytes = parseSizeBytes(raw["size_bytes"] ?? raw["sizeBytes"] ?? raw["size"]);
  const resolution = nonEmptyString(raw["resolution"] ?? raw["quality"]) ?? "";
  const datetime =
    nonEmptyString(raw["datetime"] ?? raw["updated_at"] ?? raw["created_at"]) ?? "";

  return {
    id,
    title,
    url: requiresUnlock ? "" : url,
    password,
    driveBrand,
    unlockCost,
    requiresUnlock,
    sizeBytes,
    resolution,
    datetime,
    rawPayload: { ...raw },
  };
}

function parseAccessResourcePayload(
  payload: unknown,
  redact: (raw: string) => string,
): JuyingAccessResourceResult {
  if (!isRecord(payload)) {
    return {
      ok: false,
      deadLink: false,
      notCharged: true,
      reason: "聚影取链响应格式无效",
    };
  }

  if (isExplicitErrorEnvelope(payload)) {
    const msg = redact(extractEnvelopeErrorMessage(payload) || "取链接口返回失败");
    const explicitlyCharged =
      payload["charged"] === true ||
      payload["not_charged"] === false ||
      payload["notCharged"] === false;
    const notCharged = explicitlyCharged
      ? false
      : payload["not_charged"] === true ||
        payload["notCharged"] === true ||
        payload["charged"] === false ||
        NOT_CHARGED_MESSAGE_RE.test(msg) ||
        DEAD_RESOURCE_MESSAGE_RE.test(msg) ||
        true;
    return {
      ok: false,
      deadLink: DEAD_RESOURCE_MESSAGE_RE.test(msg),
      notCharged,
      reason: msg,
    };
  }

  const nested = isRecord(payload["data"]) ? payload["data"] : null;
  const url = nonEmptyString(
    payload["url"] ??
      payload["share_url"] ??
      payload["shareUrl"] ??
      payload["share_link"] ??
      payload["shareLink"] ??
      payload["link"] ??
      nested?.["url"] ??
      nested?.["share_url"] ??
      nested?.["shareUrl"] ??
      nested?.["share_link"] ??
      nested?.["shareLink"] ??
      nested?.["link"],
  );

  if (!url) {
    const msg = redact(extractEnvelopeErrorMessage(payload));
    return {
      ok: false,
      deadLink: msg ? DEAD_RESOURCE_MESSAGE_RE.test(msg) : false,
      notCharged: true,
      reason: msg || "聚影取链响应缺少有效网盘链接",
    };
  }

  const password = nonEmptyString(
    payload["password"] ??
      payload["pwd"] ??
      payload["extract_code"] ??
      payload["extractCode"] ??
      payload["access_code"] ??
      payload["accessCode"] ??
      nested?.["password"] ??
      nested?.["pwd"] ??
      nested?.["extract_code"] ??
      nested?.["extractCode"] ??
      nested?.["access_code"],
  );

  const rawBrand = nonEmptyString(
    payload["drive_brand"] ??
      payload["driveBrand"] ??
      payload["drive_type"] ??
      payload["pan_type"] ??
      payload["platform"] ??
      nested?.["drive_brand"] ??
      nested?.["driveBrand"] ??
      nested?.["drive_type"] ??
      nested?.["pan_type"] ??
      nested?.["platform"],
  );
  const driveBrand = brandOfUrl(url) ?? normalizeJuyingDriveBrand(rawBrand);

  return {
    ok: true,
    url,
    ...(password ? { password } : {}),
    ...(driveBrand ? { driveBrand } : {}),
  };
}

export function normalizeJuyingDriveBrand(raw: string | null | undefined): ResourceType | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;

  if (normalized === "115" || normalized === "pan115" || normalized.includes("115")) {
    return "115";
  }
  if (normalized === "quark" || normalized.includes("夸克")) {
    return "quark";
  }
  if (normalized === "uc" || normalized.includes("uc网盘") || normalized.includes("uc云盘")) {
    return "uc";
  }
  if (
    normalized === "tianyi" ||
    normalized === "189" ||
    normalized.includes("天翼")
  ) {
    return "tianyi";
  }
  if (
    normalized === "123" ||
    normalized === "pan123" ||
    normalized.includes("123")
  ) {
    return "123";
  }
  if (
    normalized === "guangya" ||
    normalized.includes("光鸭")
  ) {
    return "guangya";
  }
  if (
    normalized === "magnet" ||
    normalized === "bt" ||
    normalized.includes("磁力")
  ) {
    return "magnet";
  }
  return null;
}

function collectSearchQueries(input: JuyingMovieSearchInput): string[] {
  const candidates = [
    input.keyword,
    input.title,
    input.originalTitle,
    ...(input.aliases ?? []),
  ];
  const seen = new Set<string>();
  const queries: string[] = [];
  for (const item of candidates) {
    const trimmed = typeof item === "string" ? item.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    queries.push(trimmed);
  }
  return queries;
}

function mediaTypesCompatible(actual: string, expected: MediaType): boolean {
  const norm = actual.trim().toLowerCase();
  if (!norm) return true;
  if (expected === "movie") {
    return norm === "movie" || norm === "film";
  }
  return norm === "tv" || norm === "series" || norm === "anime" || norm === "show";
}

function normalizeTitleForMatch(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s·・:：\-—_.,，。!！?？'’"“”()（）[\]【】《》/\\]+/g, "");
}

function extractStringAliases(raw: unknown): string[] {
  if (!isRecord(raw) || !Array.isArray(raw["aliases"])) return [];
  return raw["aliases"].filter((v): v is string => typeof v === "string");
}

function extractYear(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const y = Math.trunc(raw);
    return y >= 1888 && y <= 2100 ? y : null;
  }
  if (typeof raw === "string") {
    const match = /\b(19\d{2}|20\d{2})\b/.exec(raw);
    if (match?.[1]) {
      return Number.parseInt(match[1], 10);
    }
  }
  return null;
}

function parsePositiveInt(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.trunc(raw);
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number.parseInt(raw.trim(), 10);
    return n > 0 ? n : null;
  }
  return null;
}

function parsePositiveNumber(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const n = Number(raw.trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

function parseNonNegativeInt(raw: unknown, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.trunc(raw);
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    return Number.parseInt(raw.trim(), 10);
  }
  return fallback;
}

function parseSizeBytes(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(B|KB|K|MB|M|GB|G|TB|T)(?:i?B)?$/i.exec(trimmed);
  if (!match?.[1] || !match[2]) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = match[2].toUpperCase();
  const multiplier =
    unit.startsWith("T")
      ? 1024 ** 4
      : unit.startsWith("G")
        ? 1024 ** 3
        : unit.startsWith("M")
          ? 1024 ** 2
          : unit.startsWith("K")
            ? 1024
            : 1;
  return Math.round(num * multiplier);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const JUYING_ALREADY_CHECKED_IN_RE =
  /今日已签到|已签到|重复签到|already[\s_-]*(?:checked|signed|checkin)/i;
const JUYING_LUCKY_UNAVAILABLE_RE =
  /未开启|未启用|不支持|已关闭|unavailable|disabled|not[\s_-]*enabled/i;
const JUYING_LUCKY_ALREADY_DRAWN_RE =
  /次数已用完|今日已抽|已抽过|已参与|already[\s_-]*(?:drawn|played)|no[\s_-]*chance|exhausted/i;

function isCheckinBusinessEnvelopeError(payload: Record<string, unknown>): boolean {
  if (isExplicitErrorEnvelope(payload)) {
    return true;
  }
  const statusField = payload["status"];
  if (typeof statusField === "number" && Number.isFinite(statusField) && statusField >= 400) {
    return true;
  }
  const codeField = payload["code"];
  if (typeof codeField === "string") {
    const trimmedCode = codeField.trim();
    if (trimmedCode && trimmedCode !== "0" && trimmedCode !== "200") {
      return true;
    }
  }
  return false;
}

function extractCheckinRewardMetrics(payload: Record<string, unknown>): {
  pointsText: string;
  streakDays: number | null;
} {
  const nested = isRecord(payload["data"]) ? payload["data"] : null;
  const rawReward =
    nested?.["points"] ??
    nested?.["credits"] ??
    nested?.["score"] ??
    nested?.["added_points"] ??
    nested?.["points_earned"] ??
    nested?.["reward"] ??
    nested?.["bonus"] ??
    nested?.["prize"] ??
    payload["points"] ??
    payload["credits"] ??
    payload["score"] ??
    payload["added_points"] ??
    payload["points_earned"] ??
    payload["reward"] ??
    payload["bonus"] ??
    payload["prize"];

  let pointsText = "";
  if (typeof rawReward === "number" && Number.isFinite(rawReward) && rawReward > 0) {
    pointsText = `+${rawReward} 积分`;
  } else if (typeof rawReward === "string" && rawReward.trim()) {
    const trimmed = rawReward.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed) && Number(trimmed) > 0) {
      pointsText = `+${trimmed} 积分`;
    } else if (!/^(?:0|false|null|none)$/i.test(trimmed)) {
      pointsText = trimmed;
    }
  }

  const streakDays = parsePositiveInt(
    nested?.["continuous_days"] ??
      nested?.["continuousDays"] ??
      nested?.["streak"] ??
      nested?.["sign_days"] ??
      nested?.["days"] ??
      payload["continuous_days"] ??
      payload["continuousDays"] ??
      payload["streak"] ??
      payload["sign_days"],
  );

  return { pointsText, streakDays };
}

function parseJuyingCheckinMainPayload(
  payload: Record<string, unknown>,
  redact: (raw: string) => string,
): {
  status: "success" | "already_checked_in" | "failed";
  rewardSummary: string;
  errorMessage?: string;
} {
  const nested = isRecord(payload["data"]) ? payload["data"] : null;
  const rawMsg = redact(extractEnvelopeErrorMessage(payload));
  const explicitAlready =
    payload["already_checked_in"] === true ||
    payload["alreadyCheckedIn"] === true ||
    nested?.["already_checked_in"] === true ||
    nested?.["alreadyCheckedIn"] === true ||
    JUYING_ALREADY_CHECKED_IN_RE.test(rawMsg);

  if (isCheckinBusinessEnvelopeError(payload)) {
    if (explicitAlready) {
      return {
        status: "already_checked_in",
        rewardSummary: "今日已签到",
      };
    }
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: rawMsg || "聚影签到接口返回失败",
    };
  }

  const { pointsText, streakDays } = extractCheckinRewardMetrics(payload);
  const status: "success" | "already_checked_in" =
    explicitAlready && !pointsText ? "already_checked_in" : "success";

  const baseText =
    status === "already_checked_in"
      ? "今日已签到"
      : pointsText
        ? `签到 ${pointsText}`
        : "签到成功";
  const rewardSummary =
    streakDays !== null ? `${baseText}（连签 ${streakDays} 天）` : baseText;

  return { status, rewardSummary };
}

function parseJuyingLuckyPayload(
  payload: unknown,
  redact: (raw: string) => string,
): JuyingCheckinLuckyResult {
  if (!isRecord(payload)) {
    return {
      attempted: true,
      status: "failed",
      message: "幸运奖池响应格式无效",
    };
  }

  const rawMsg = redact(extractEnvelopeErrorMessage(payload));
  if (isCheckinBusinessEnvelopeError(payload)) {
    if (JUYING_LUCKY_ALREADY_DRAWN_RE.test(rawMsg)) {
      return {
        attempted: true,
        status: "already_drawn",
        message: rawMsg || "今日幸运奖池已抽取",
        rawPayload: payload,
      };
    }
    if (JUYING_LUCKY_UNAVAILABLE_RE.test(rawMsg)) {
      return {
        attempted: true,
        status: "unavailable",
        message: rawMsg || "幸运奖池未开启",
        rawPayload: payload,
      };
    }
    return {
      attempted: true,
      status: "failed",
      message: rawMsg || "幸运奖池抽取失败",
      rawPayload: payload,
    };
  }

  if (JUYING_LUCKY_ALREADY_DRAWN_RE.test(rawMsg)) {
    return {
      attempted: true,
      status: "already_drawn",
      message: rawMsg,
      rawPayload: payload,
    };
  }
  if (JUYING_LUCKY_UNAVAILABLE_RE.test(rawMsg)) {
    return {
      attempted: true,
      status: "unavailable",
      message: rawMsg,
      rawPayload: payload,
    };
  }

  const { pointsText } = extractCheckinRewardMetrics(payload);
  const rewardSummary = pointsText ? `幸运奖池 ${pointsText}` : "幸运奖池已中奖";
  return {
    attempted: true,
    status: "won",
    rewardSummary,
    ...(rawMsg ? { message: rawMsg } : {}),
    rawPayload: payload,
  };
}
