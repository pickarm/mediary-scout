import {
  validateHdhiveBaseUrl,
  validateHdhiveOAuthBrokerUrl,
  type HdhiveAuthMode,
} from "./types.js";

/** 令牌过期前提前自动刷新的时间窗口（120 秒） */
export const HDHIVE_TOKEN_REFRESH_WINDOW_MS = 120_000;

const DEFAULT_AUTH_TIMEOUT_MS = 15_000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const COORDINATOR_SYMBOL = Symbol.for("media-track.hdhive-auth-coordinator.v1");
const LOCKS_SYMBOL = Symbol.for("media-track.hdhive-auth-locks.v1");

/** HDHive 持久化令牌包 */
export interface HdhiveTokenBundle {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  tokenType?: string;
  updatedAt: string;
}

/** 令牌读取与回写接口（可由 account_settings 或内存实现） */
export interface HdhiveTokenStore {
  read(): Promise<HdhiveTokenBundle | null>;
  write(tokens: HdhiveTokenBundle): Promise<void>;
}

/** 纯内存令牌存储，供测试与无持久化场景使用 */
export class InMemoryHdhiveTokenStore implements HdhiveTokenStore {
  private current: HdhiveTokenBundle | null;

  constructor(initial: HdhiveTokenBundle | null = null) {
    this.current = initial ? { ...initial } : null;
  }

  async read(): Promise<HdhiveTokenBundle | null> {
    return this.current ? { ...this.current } : null;
  }

  async write(tokens: HdhiveTokenBundle): Promise<void> {
    this.current = { ...tokens };
  }
}

export interface HdhiveHttpResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  text?: () => Promise<string>;
}

export type HdhiveFetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: RequestRedirect;
    signal?: AbortSignal;
  },
) => Promise<HdhiveHttpResponseLike>;

export interface HdhiveAuthCoordinator {
  runExclusive<T>(bucketKey: string, operation: () => Promise<T>): Promise<T>;
}

type LockRegistry = Map<string, Promise<void>>;

function getLockRegistry(): LockRegistry {
  const root = globalThis as typeof globalThis & { [LOCKS_SYMBOL]?: LockRegistry };
  if (!root[LOCKS_SYMBOL]) {
    root[LOCKS_SYMBOL] = new Map();
  }
  return root[LOCKS_SYMBOL];
}

/** 构造按 `hdhive:<accountId>:<authMode>` 分桶的刷新互斥键 */
export function buildHdhiveAuthBucketKey(
  accountId: string,
  authMode: HdhiveAuthMode,
): string {
  const trimmedAccount = accountId.trim();
  if (!trimmedAccount) {
    throw new HdhiveAuthError("HDHive 账号标识不能为空", { isProtocolError: true });
  }
  return `hdhive:${trimmedAccount}:${authMode}`;
}

/** 创建 HDHive 单飞刷新互斥协调器 */
export function createHdhiveAuthCoordinator(): HdhiveAuthCoordinator {
  return {
    async runExclusive<T>(bucketKey: string, operation: () => Promise<T>): Promise<T> {
      const key = bucketKey.trim();
      if (!key || key.length > 256) {
        throw new HdhiveAuthError("HDHive 刷新锁分桶键无效", { isProtocolError: true });
      }
      const locks = getLockRegistry();
      const previous = locks.get(key) ?? Promise.resolve();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => held);
      locks.set(key, tail);

      await previous;
      try {
        return await operation();
      } finally {
        release();
        if (locks.get(key) === tail) {
          locks.delete(key);
        }
      }
    },
  };
}

/** 获取进程级共享 HDHive 单飞刷新互斥协调器（基于 `globalThis` `Symbol.for`） */
export function getHdhiveAuthCoordinator(): HdhiveAuthCoordinator {
  const root = globalThis as typeof globalThis & {
    [COORDINATOR_SYMBOL]?: HdhiveAuthCoordinator;
  };
  if (!root[COORDINATOR_SYMBOL]) {
    root[COORDINATOR_SYMBOL] = createHdhiveAuthCoordinator();
  }
  return root[COORDINATOR_SYMBOL];
}

export class HdhiveAuthError extends Error {
  readonly status?: number;
  readonly invalidRefreshToken: boolean;
  readonly isProtocolError: boolean;

  constructor(
    message: string,
    options?: {
      status?: number;
      invalidRefreshToken?: boolean;
      isProtocolError?: boolean;
    },
  ) {
    super(message);
    this.name = "HdhiveAuthError";
    if (options?.status !== undefined) {
      this.status = options.status;
    }
    this.invalidRefreshToken = options?.invalidRefreshToken === true;
    this.isProtocolError = options?.isProtocolError ?? true;
  }
}

export function isHdhiveAuthError(error: unknown): error is HdhiveAuthError {
  return error instanceof HdhiveAuthError;
}

/**
 * 解析手动粘贴的 HDHive Token：
 * - 支持裸 JWT / `Bearer <token>` 字符串（尝试解码 JWT `exp`）；
 * - 支持包含 `access_token` / `refresh_token` / `expires_at` / `expires_in` 的 JSON 文本。
 */
export function parseManualHdhiveTokenInput(
  raw: string,
  now: () => string = () => new Date().toISOString(),
): HdhiveTokenBundle {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new HdhiveAuthError("请粘贴有效的 HDHive Token 或令牌 JSON");
  }

  const updatedAt = now();

  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new HdhiveAuthError("HDHive 令牌 JSON 格式无效，请检查括号与引号");
    }
    const payload = extractTokenPayloadObject(parsed);
    if (!payload) {
      throw new HdhiveAuthError("HDHive 令牌 JSON 必须为对象结构");
    }
    return buildBundleFromRecord(payload, {
      updatedAt,
      nowMs: parseIsoOrNowMs(updatedAt),
      requireAccessToken: true,
    });
  }

  const stripped = stripBearerPrefix(trimmed);
  if (!stripped || /\s/.test(stripped)) {
    throw new HdhiveAuthError("HDHive Token 格式无效，不能包含空白字符");
  }

  const jwtExpiresAt = extractJwtExpiresAtIso(stripped);
  return {
    accessToken: stripped,
    tokenType: "Bearer",
    ...(jwtExpiresAt ? { expiresAt: jwtExpiresAt } : {}),
    updatedAt,
  };
}

export interface BuildHdhiveOAuthAuthorizeUrlInput {
  authMode: "own_openapi" | "oauth_broker";
  baseUrl?: string;
  clientId?: string;
  oauthBrokerUrl?: string;
  redirectUri: string;
  state: string;
  scope?: string;
}

/**
 * 构造浏览器端跳转至 HDHive 或 OAuth Broker 的授权地址。
 */
export function buildHdhiveOAuthAuthorizeUrl(
  input: BuildHdhiveOAuthAuthorizeUrlInput,
): string {
  const redirectUri = input.redirectUri.trim();
  const state = input.state.trim();
  if (!redirectUri) {
    throw new HdhiveAuthError("缺少 OAuth redirect_uri 参数");
  }
  if (!state) {
    throw new HdhiveAuthError("缺少 OAuth state 防伪参数");
  }

  const baseUrl = validateHdhiveBaseUrl(input.baseUrl);

  if (input.authMode === "own_openapi") {
    const clientId = input.clientId?.trim() ?? "";
    if (!clientId) {
      throw new HdhiveAuthError("own_openapi 模式缺少 HDHive client_id 配置");
    }
    const target = new URL(`${baseUrl}/oauth/authorize`);
    target.searchParams.set("response_type", "code");
    target.searchParams.set("client_id", clientId);
    target.searchParams.set("redirect_uri", redirectUri);
    target.searchParams.set("state", state);
    if (input.scope?.trim()) {
      target.searchParams.set("scope", input.scope.trim());
    }
    return target.toString();
  }

  const brokerUrl = validateHdhiveOAuthBrokerUrl(input.oauthBrokerUrl ?? "");
  const target = new URL(brokerUrl);
  target.searchParams.set("redirect_uri", redirectUri);
  target.searchParams.set("state", state);
  target.searchParams.set("target_base_url", baseUrl);
  if (input.clientId?.trim()) {
    target.searchParams.set("client_id", input.clientId.trim());
  }
  if (input.scope?.trim()) {
    target.searchParams.set("scope", input.scope.trim());
  }
  return target.toString();
}

export interface ExchangeHdhiveOAuthCodeInput {
  authMode: "own_openapi" | "oauth_broker";
  code: string;
  redirectUri: string;
  baseUrl?: string;
  clientId?: string;
  clientSecret?: string;
  apiKey?: string;
  oauthBrokerUrl?: string;
  oauthBrokerSecret?: string;
  fetchFn?: HdhiveFetchFn;
  nowMs?: () => number;
  requestTimeoutMs?: number;
}

/**
 * 服务端使用一次性授权码换取 HDHive 访问令牌（强制 `redirect: "manual"`，禁跟 30x）。
 */
export async function exchangeHdhiveOAuthCode(
  input: ExchangeHdhiveOAuthCodeInput,
): Promise<HdhiveTokenBundle> {
  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    throw new HdhiveAuthError("演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用 HDHive OAuth 换密请求", {
      isProtocolError: false,
    });
  }

  const code = input.code.trim();
  const redirectUri = input.redirectUri.trim();
  if (!code) {
    throw new HdhiveAuthError("缺少 OAuth 授权码 code");
  }
  if (!redirectUri) {
    throw new HdhiveAuthError("缺少 OAuth redirect_uri 参数");
  }

  const baseUrl = validateHdhiveBaseUrl(input.baseUrl);
  const clientId = input.clientId?.trim() ?? "";
  const clientSecret = input.clientSecret?.trim() ?? "";
  const apiKey = input.apiKey?.trim() ?? "";
  const oauthBrokerSecret = input.oauthBrokerSecret?.trim() ?? "";
  const fetchFn = input.fetchFn ?? defaultHdhiveFetch;
  const nowMs = input.nowMs ?? (() => Date.now());
  const timeoutMs = input.requestTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;

  const secretsToRedact = [code, clientSecret, apiKey, oauthBrokerSecret];

  let endpoint: string;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "mediary-scout/1.0",
  };
  let bodyPayload: Record<string, unknown>;

  if (input.authMode === "own_openapi") {
    if (!clientId) {
      throw new HdhiveAuthError("own_openapi 模式缺少 HDHive client_id 配置");
    }
    if (!apiKey) {
      throw new HdhiveAuthError("own_openapi 模式缺少 HDHive X-API-Key 配置");
    }
    endpoint = `${baseUrl}/api/open/oauth/token`;
    headers["X-API-Key"] = apiKey;
    bodyPayload = {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
    };
  } else {
    const brokerUrl = validateHdhiveOAuthBrokerUrl(input.oauthBrokerUrl ?? "");
    endpoint = `${brokerUrl.replace(/\/+$/, "")}/token`;
    if (oauthBrokerSecret) {
      headers["X-Broker-Secret"] = oauthBrokerSecret;
    }
    bodyPayload = {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      target_base_url: baseUrl,
      ...(clientId ? { client_id: clientId } : {}),
      ...(oauthBrokerSecret ? { client_secret: oauthBrokerSecret } : {}),
    };
  }

  const response = await performManualPost({
    endpoint,
    headers,
    bodyPayload,
    fetchFn,
    timeoutMs,
    secretsToRedact,
    label: "HDHive OAuth 换取令牌",
  });

  if (!response.ok) {
    throw new HdhiveAuthError(
      `HDHive OAuth 换取令牌失败（HTTP ${response.status}）`,
      { status: response.status, isProtocolError: true },
    );
  }

  const data = await parseResponseJson(response, secretsToRedact, "HDHive OAuth 换取令牌");
  const record = extractTokenPayloadObject(data);
  if (!record) {
    throw new HdhiveAuthError("HDHive OAuth 令牌响应格式无效");
  }
  const currentMs = nowMs();
  return buildBundleFromRecord(record, {
    updatedAt: new Date(currentMs).toISOString(),
    nowMs: currentMs,
    requireAccessToken: true,
  });
}

export interface HdhiveAuthOptions {
  accountId: string;
  authMode: HdhiveAuthMode;
  baseUrl?: string;
  clientId?: string;
  clientSecret?: string;
  apiKey?: string;
  oauthBrokerUrl?: string;
  oauthBrokerSecret?: string;
  tokenStore: HdhiveTokenStore;
  fetchFn?: HdhiveFetchFn;
  nowMs?: () => number;
  requestTimeoutMs?: number;
  coordinator?: HdhiveAuthCoordinator;
}

/**
 * HDHive OpenAPI 认证协调器：
 * - 按 `hdhive:<accountId>:<authMode>` 分桶持锁单飞刷新；
 * - 距过期 < 120s 或 401 强制刷新时入锁双检；
 * - 遇到 400/401/403 刷新失败清空失效 accessToken 并抛出明确简体中文错误；
 * - 全部出站请求强制 `redirect: "manual"` 并拒绝 30x 跳转，演练模式禁止外网请求。
 */
export class HdhiveAuthManager {
  private readonly accountId: string;
  private readonly authMode: HdhiveAuthMode;
  private readonly baseUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly apiKey: string;
  private readonly oauthBrokerUrl: string;
  private readonly oauthBrokerSecret: string;
  private readonly tokenStore: HdhiveTokenStore;
  private readonly fetchFn: HdhiveFetchFn;
  private readonly nowMs: () => number;
  private readonly requestTimeoutMs: number;
  private readonly coordinator: HdhiveAuthCoordinator;
  private readonly bucketKey: string;

  constructor(options: HdhiveAuthOptions) {
    this.accountId = options.accountId.trim();
    this.authMode = options.authMode;
    this.baseUrl = validateHdhiveBaseUrl(options.baseUrl);
    this.clientId = options.clientId?.trim() ?? "";
    this.clientSecret = options.clientSecret?.trim() ?? "";
    this.apiKey = options.apiKey?.trim() ?? "";
    this.oauthBrokerUrl =
      options.authMode === "oauth_broker" || options.oauthBrokerUrl?.trim()
        ? validateHdhiveOAuthBrokerUrl(options.oauthBrokerUrl ?? "")
        : "";
    this.oauthBrokerSecret = options.oauthBrokerSecret?.trim() ?? "";
    this.tokenStore = options.tokenStore;
    this.fetchFn = options.fetchFn ?? defaultHdhiveFetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
    this.coordinator = options.coordinator ?? getHdhiveAuthCoordinator();
    this.bucketKey = buildHdhiveAuthBucketKey(this.accountId, this.authMode);
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  getApiKey(): string {
    return this.apiKey;
  }

  getAuthMode(): HdhiveAuthMode {
    return this.authMode;
  }

  redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
    return redactSecretValues(text, [
      this.apiKey,
      this.clientSecret,
      this.oauthBrokerSecret,
      ...extraSecrets,
    ]);
  }

  /**
   * 获取当前可用的 access_token；若距过期不足 120s 且具备 refresh_token，
   * 则按分桶单飞加锁、入锁双检并刷新落库。
   */
  async getValidAccessToken(): Promise<string> {
    const initial = await this.tokenStore.read();
    const initialAccess = initial?.accessToken?.trim() ?? "";
    const initialRefresh = initial?.refreshToken?.trim() ?? "";
    const currentMs = this.nowMs();

    if (initialAccess && !isTokenExpiringSoon(initial, currentMs)) {
      return initialAccess;
    }

    if (!initialRefresh) {
      if (initialAccess && !isTokenAlreadyExpired(initial, currentMs)) {
        return initialAccess;
      }
      throw new HdhiveAuthError(
        initialAccess
          ? "HDHive 访问令牌已过期且缺少 refresh_token，请重新授权或更新 Token"
          : "HDHive 尚未配置有效访问令牌，请先完成授权或导入 Token",
        { isProtocolError: true },
      );
    }

    return this.coordinator.runExclusive(this.bucketKey, async () => {
      const latest = await this.tokenStore.read();
      const latestAccess = latest?.accessToken?.trim() ?? "";
      const lockNowMs = this.nowMs();

      // 入锁双检：若前序持锁协程已完成刷新且有效期充足，直接复用新令牌
      if (latestAccess && !isTokenExpiringSoon(latest, lockNowMs)) {
        return latestAccess;
      }

      const latestRefresh = latest?.refreshToken?.trim() ?? "";
      if (!latestRefresh) {
        if (latestAccess && !isTokenAlreadyExpired(latest, lockNowMs)) {
          return latestAccess;
        }
        throw new HdhiveAuthError(
          "HDHive 访问令牌已过期且缺少 refresh_token，请重新授权或更新 Token",
          { isProtocolError: true },
        );
      }

      const refreshed = await this.executeRefresh(latest, latestRefresh);
      return refreshed.accessToken;
    });
  }

  /**
   * 当远端接口返回 401 时触发持锁单飞强制刷新；
   * 若入锁后发现本地存储的令牌已由前序刷新更换为新值，则直接复用新令牌而不重复请求远端。
   */
  async forceRefreshAccessToken(failedAccessToken?: string): Promise<string> {
    const failedTrimmed = failedAccessToken?.trim() ?? "";
    return this.coordinator.runExclusive(this.bucketKey, async () => {
      const latest = await this.tokenStore.read();
      const latestAccess = latest?.accessToken?.trim() ?? "";
      const lockNowMs = this.nowMs();

      if (
        failedTrimmed &&
        latestAccess &&
        latestAccess !== failedTrimmed &&
        !isTokenExpiringSoon(latest, lockNowMs)
      ) {
        return latestAccess;
      }

      const latestRefresh = latest?.refreshToken?.trim() ?? "";
      if (!latestRefresh) {
        throw new HdhiveAuthError(
          "HDHive 访问令牌已失效且缺少 refresh_token，请重新授权或更新 Token",
          { status: 401, invalidRefreshToken: true, isProtocolError: true },
        );
      }

      const refreshed = await this.executeRefresh(latest, latestRefresh);
      return refreshed.accessToken;
    });
  }

  private async executeRefresh(
    previous: HdhiveTokenBundle | null,
    refreshToken: string,
  ): Promise<HdhiveTokenBundle> {
    if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
      throw new HdhiveAuthError("演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用 HDHive 令牌刷新请求", {
        isProtocolError: false,
      });
    }

    const secretsToRedact = [
      previous?.accessToken ?? "",
      refreshToken,
      this.apiKey,
      this.clientSecret,
      this.oauthBrokerSecret,
    ];

    const { endpoint, headers, bodyPayload } = this.buildRefreshRequest(refreshToken);
    const response = await performManualPost({
      endpoint,
      headers,
      bodyPayload,
      fetchFn: this.fetchFn,
      timeoutMs: this.requestTimeoutMs,
      secretsToRedact,
      label: "HDHive 刷新令牌",
    });

    if (response.status === 400 || response.status === 401 || response.status === 403) {
      const nowIso = new Date(this.nowMs()).toISOString();
      await this.tokenStore.write({
        accessToken: "",
        ...(previous?.tokenType ? { tokenType: previous.tokenType } : {}),
        updatedAt: nowIso,
      });
      throw new HdhiveAuthError(
        `HDHive 刷新令牌已失效（HTTP ${response.status}），已清空失效会话，请重新授权或导入 Token`,
        {
          status: response.status,
          invalidRefreshToken: true,
          isProtocolError: true,
        },
      );
    }

    if (!response.ok) {
      throw new HdhiveAuthError(
        `HDHive 刷新令牌请求失败（HTTP ${response.status}）`,
        { status: response.status, isProtocolError: false },
      );
    }

    const data = await parseResponseJson(response, secretsToRedact, "HDHive 刷新令牌");
    const record = extractTokenPayloadObject(data);
    if (!record) {
      throw new HdhiveAuthError("HDHive 刷新令牌响应格式无效");
    }

    const lockNowMs = this.nowMs();
    const nextBundle = buildBundleFromRecord(record, {
      updatedAt: new Date(lockNowMs).toISOString(),
      nowMs: lockNowMs,
      requireAccessToken: true,
      fallbackRefreshToken: refreshToken,
      ...(previous?.tokenType ? { fallbackTokenType: previous.tokenType } : {}),
    });
    await this.tokenStore.write(nextBundle);
    return nextBundle;
  }

  private buildRefreshRequest(refreshToken: string): {
    endpoint: string;
    headers: Record<string, string>;
    bodyPayload: Record<string, unknown>;
  } {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "mediary-scout/1.0",
    };

    const useBroker =
      this.authMode === "oauth_broker" ||
      (this.authMode === "manual_token" &&
        Boolean(this.oauthBrokerUrl) &&
        !this.clientId &&
        !this.apiKey);

    if (useBroker) {
      if (!this.oauthBrokerUrl) {
        throw new HdhiveAuthError("oauth_broker 模式缺少 OAuth Broker 地址配置");
      }
      if (this.oauthBrokerSecret) {
        headers["X-Broker-Secret"] = this.oauthBrokerSecret;
      }
      return {
        endpoint: `${this.oauthBrokerUrl.replace(/\/+$/, "")}/refresh`,
        headers,
        bodyPayload: {
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          target_base_url: this.baseUrl,
          ...(this.clientId ? { client_id: this.clientId } : {}),
          ...(this.oauthBrokerSecret ? { client_secret: this.oauthBrokerSecret } : {}),
        },
      };
    }

    if (this.authMode === "own_openapi") {
      if (!this.clientId) {
        throw new HdhiveAuthError("own_openapi 模式缺少 HDHive client_id 配置");
      }
      if (!this.apiKey) {
        throw new HdhiveAuthError("own_openapi 模式缺少 HDHive X-API-Key 配置");
      }
    }

    if (this.apiKey) {
      headers["X-API-Key"] = this.apiKey;
    }

    return {
      endpoint: `${this.baseUrl}/api/open/oauth/token`,
      headers,
      bodyPayload: {
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        ...(this.clientId ? { client_id: this.clientId } : {}),
        ...(this.clientSecret ? { client_secret: this.clientSecret } : {}),
      },
    };
  }
}

async function defaultHdhiveFetch(
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: RequestRedirect;
    signal?: AbortSignal;
  },
): Promise<HdhiveHttpResponseLike> {
  return fetch(url, init);
}

async function performManualPost(input: {
  endpoint: string;
  headers: Record<string, string>;
  bodyPayload: Record<string, unknown>;
  fetchFn: HdhiveFetchFn;
  timeoutMs: number;
  secretsToRedact: readonly string[];
  label: string;
}): Promise<HdhiveHttpResponseLike> {
  let response: HdhiveHttpResponseLike;
  try {
    response = await input.fetchFn(input.endpoint, {
      method: "POST",
      headers: input.headers,
      body: JSON.stringify(input.bodyPayload),
      redirect: "manual",
      signal: AbortSignal.timeout(input.timeoutMs),
    });
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const safe = redactSecretValues(raw, input.secretsToRedact);
    throw new HdhiveAuthError(`${input.label}网络请求异常：${safe}`, {
      isProtocolError: false,
    });
  }

  if (REDIRECT_STATUS_CODES.has(response.status)) {
    const location = response.headers?.get("location")?.trim() ?? "";
    const crossOrigin = isCrossOriginLocation(input.endpoint, location);
    throw new HdhiveAuthError(
      crossOrigin
        ? `${input.label}拒绝跨源重定向（HTTP ${response.status}），防止凭证泄露`
        : `${input.label}拒绝重定向响应（HTTP ${response.status}），防止凭证泄露`,
      { status: response.status, isProtocolError: true },
    );
  }

  return response;
}

async function parseResponseJson(
  response: HdhiveHttpResponseLike,
  secretsToRedact: readonly string[],
  label: string,
): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const safe = redactSecretValues(raw, secretsToRedact);
    throw new HdhiveAuthError(`${label}返回非 JSON 响应：${safe}`, {
      status: response.status,
      isProtocolError: true,
    });
  }
}

function isCrossOriginLocation(baseUrl: string, location: string): boolean {
  if (!location) {
    return false;
  }
  try {
    const current = new URL(baseUrl);
    const next = new URL(location, baseUrl);
    return next.origin !== current.origin;
  } catch {
    return true;
  }
}

function isTokenExpiringSoon(
  bundle: HdhiveTokenBundle | null | undefined,
  nowMs: number,
): boolean {
  if (!bundle?.expiresAt) {
    return false;
  }
  const expMs = Date.parse(bundle.expiresAt);
  if (!Number.isFinite(expMs)) {
    return false;
  }
  return expMs - nowMs < HDHIVE_TOKEN_REFRESH_WINDOW_MS;
}

function isTokenAlreadyExpired(
  bundle: HdhiveTokenBundle | null | undefined,
  nowMs: number,
): boolean {
  if (!bundle?.expiresAt) {
    return false;
  }
  const expMs = Date.parse(bundle.expiresAt);
  if (!Number.isFinite(expMs)) {
    return false;
  }
  return expMs <= nowMs;
}

function extractTokenPayloadObject(payload: unknown): Record<string, unknown> | null {
  if (!isRecord(payload)) {
    return null;
  }
  const nested = payload["data"];
  if (
    isRecord(nested) &&
    (typeof nested["access_token"] === "string" || typeof nested["accessToken"] === "string")
  ) {
    return nested;
  }
  return payload;
}

function buildBundleFromRecord(
  record: Record<string, unknown>,
  options: {
    updatedAt: string;
    nowMs: number;
    requireAccessToken: boolean;
    fallbackRefreshToken?: string;
    fallbackTokenType?: string;
  },
): HdhiveTokenBundle {
  const rawAccess = stringField(record["access_token"] ?? record["accessToken"]);
  const accessToken = stripBearerPrefix(rawAccess);
  if (options.requireAccessToken && !accessToken) {
    throw new HdhiveAuthError("HDHive 令牌数据缺少 access_token 字段");
  }

  const rawRefresh = stringField(record["refresh_token"] ?? record["refreshToken"]);
  const refreshToken = rawRefresh || options.fallbackRefreshToken?.trim() || "";
  const tokenType =
    stringField(record["token_type"] ?? record["tokenType"]) ||
    options.fallbackTokenType?.trim() ||
    "Bearer";

  const expiresAt = resolveExpiresAtIso(record, options.nowMs, accessToken);

  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(tokenType ? { tokenType } : {}),
    updatedAt: options.updatedAt,
  };
}

function resolveExpiresAtIso(
  record: Record<string, unknown>,
  nowMs: number,
  accessToken: string,
): string | undefined {
  const rawExpiresAt = record["expires_at"] ?? record["expiresAt"];
  if (typeof rawExpiresAt === "string" && rawExpiresAt.trim()) {
    const parsed = Date.parse(rawExpiresAt.trim());
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  } else if (typeof rawExpiresAt === "number" && Number.isFinite(rawExpiresAt) && rawExpiresAt > 0) {
    const ms = rawExpiresAt > 1e12 ? rawExpiresAt : rawExpiresAt * 1000;
    return new Date(ms).toISOString();
  }

  const rawExpiresIn = record["expires_in"] ?? record["expiresIn"];
  const expiresInSec =
    typeof rawExpiresIn === "number"
      ? rawExpiresIn
      : typeof rawExpiresIn === "string" && rawExpiresIn.trim()
        ? Number(rawExpiresIn.trim())
        : Number.NaN;
  if (Number.isFinite(expiresInSec) && expiresInSec > 0) {
    return new Date(nowMs + Math.round(expiresInSec * 1000)).toISOString();
  }

  return extractJwtExpiresAtIso(accessToken);
}

function extractJwtExpiresAtIso(token: string): string | undefined {
  const segments = token.split(".");
  if (segments.length !== 3 || !segments[1]) {
    return undefined;
  }
  try {
    const json = Buffer.from(segments[1], "base64url").toString("utf8");
    const payload = JSON.parse(json) as unknown;
    if (!isRecord(payload)) {
      return undefined;
    }
    const exp = payload["exp"];
    if (typeof exp === "number" && Number.isFinite(exp) && exp > 0) {
      return new Date(Math.round(exp * 1000)).toISOString();
    }
  } catch {
    // 非标准 JWT，忽略过期字段解码
  }
  return undefined;
}

function stripBearerPrefix(value: string): string {
  const trimmed = value.trim();
  if (/^bearer\s+/i.test(trimmed)) {
    return trimmed.replace(/^bearer\s+/i, "").trim();
  }
  return trimmed;
}

function parseIsoOrNowMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Date.now();
}

export function redactSecretValues(
  text: string,
  secrets: readonly (string | undefined | null)[],
): string {
  let out = text.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]");
  for (const secret of secrets) {
    const trimmed = secret?.trim() ?? "";
    if (trimmed.length >= 4) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  return out;
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
