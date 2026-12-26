import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  CandidateCommunityResolver,
  CommunityUnlockRequest,
  CommunityUnlockResult,
  CommunityUnlockRuntimeDeps,
  CommunityUnlocker,
} from "@media-track/workflow";
import { createCandidateResolver } from "@media-track/workflow";
import {
  DEFAULT_COMMUNITY_UNLOCK_BUDGET,
  DEFAULT_HDHIVE_BASE_URL,
  HdhiveAuthManager,
  HdhiveClient,
  InMemoryCommunityUnlockStore,
  JuyingClient,
  PostgresCommunityUnlockStore,
  normalizeCommunityUnlockBudget,
  parseCommunityUnlockBudgetSetting,
  validateHdhiveBaseUrl,
  validateHdhiveOAuthBrokerUrl,
  validateJuyingBaseUrl,
  type CommunityUnlockBudgetConfig,
  type CommunityUnlockStore,
  type HdhiveAuthMode,
  type HdhiveConfig,
  type HdhiveFetchFn,
  type HdhiveTokenBundle,
  type HdhiveTokenStore,
  type JuyingConfig,
  type JuyingFetchFn,
} from "@media-track/workflow/community";
import { getLibraryDatabasePool } from "./library-database";

export const HDHIVE_ENABLED_SETTING_KEY = "hdhive_enabled";
export const HDHIVE_AUTH_MODE_SETTING_KEY = "hdhive_auth_mode";
export const HDHIVE_BASE_URL_SETTING_KEY = "hdhive_base_url";
export const HDHIVE_CLIENT_ID_SETTING_KEY = "hdhive_client_id";
export const HDHIVE_CLIENT_SECRET_SETTING_KEY = "hdhive_client_secret";
export const HDHIVE_API_KEY_SETTING_KEY = "hdhive_api_key";
export const HDHIVE_OAUTH_BROKER_URL_SETTING_KEY = "hdhive_oauth_broker_url";
export const HDHIVE_OAUTH_BROKER_SECRET_SETTING_KEY = "hdhive_oauth_broker_secret";
export const HDHIVE_TOKENS_JSON_SETTING_KEY = "hdhive_tokens_json";

export const JUYING_ENABLED_SETTING_KEY = "juying_enabled";
export const JUYING_BASE_URL_SETTING_KEY = "juying_base_url";
export const JUYING_USERNAME_SETTING_KEY = "juying_username";
export const JUYING_PASSWORD_SETTING_KEY = "juying_password";

export const COMMUNITY_UNLOCK_BUDGET_SETTING_KEY = "community_unlock_budget_json";

export const HDHIVE_OAUTH_STATE_COOKIE_NAME = "mt_hdhive_oauth_state";
export const HDHIVE_OAUTH_STATE_COOKIE_PATH = "/api/community/hdhive/oauth";
export const HDHIVE_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export interface HdhiveOAuthStatePayload {
  state: string;
  accountId: string;
  authMode: "own_openapi" | "oauth_broker";
  redirectUri: string;
  expiresAt: number;
}

export function signHdhiveOAuthStateCookie(
  payload: HdhiveOAuthStatePayload,
  secret: string,
): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(encoded).digest("hex");
  return `${encoded}.${sig}`;
}

export function verifyHdhiveOAuthStateCookie(
  rawCookie: string | undefined,
  secret: string,
): HdhiveOAuthStatePayload | null {
  if (!rawCookie) {
    return null;
  }
  const dot = rawCookie.lastIndexOf(".");
  if (dot <= 0 || dot === rawCookie.length - 1) {
    return null;
  }
  const encoded = rawCookie.slice(0, dot);
  const sig = rawCookie.slice(dot + 1);
  const expected = createHmac("sha256", secret).update(encoded).digest("hex");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    const state = typeof rec["state"] === "string" ? rec["state"].trim() : "";
    const accountId = typeof rec["accountId"] === "string" ? rec["accountId"].trim() : "";
    const authMode = rec["authMode"];
    const redirectUri = typeof rec["redirectUri"] === "string" ? rec["redirectUri"].trim() : "";
    const expiresAt = rec["expiresAt"];
    if (
      !state ||
      !accountId ||
      (authMode !== "own_openapi" && authMode !== "oauth_broker") ||
      !redirectUri ||
      typeof expiresAt !== "number" ||
      !Number.isFinite(expiresAt)
    ) {
      return null;
    }
    return { state, accountId, authMode, redirectUri, expiresAt };
  } catch {
    return null;
  }
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export interface SettingsReader {
  getSetting(key: string): Promise<string | null>;
  getOwnSetting?: (key: string) => Promise<string | null>;
}

export interface HdhiveConfigView {
  enabled: boolean;
  authMode: HdhiveAuthMode;
  baseUrl: string;
  dbBaseUrl: string;
  clientId: string;
  clientSecretSet: boolean;
  clientSecretMasked: string | null;
  apiKeySet: boolean;
  apiKeyMasked: string | null;
  oauthBrokerUrl: string;
  oauthBrokerSecretSet: boolean;
  oauthBrokerSecretMasked: string | null;
  accessTokenSet: boolean;
  accessTokenMasked: string | null;
  refreshTokenSet: boolean;
  refreshTokenMasked: string | null;
  tokenExpiresAt: string | null;
  tokenUpdatedAt: string | null;
  tokenValid: boolean;
  fromEnv: boolean;
}

export interface JuyingConfigView {
  enabled: boolean;
  baseUrl: string;
  dbBaseUrl: string;
  username: string;
  passwordSet: boolean;
  passwordMasked: string | null;
  fromEnv: boolean;
}

let sharedPostgresUnlockStore: PostgresCommunityUnlockStore | null = null;
let sharedInMemoryUnlockStore: InMemoryCommunityUnlockStore | null = null;

function maskCommunitySecret(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.length > 8 ? `***${trimmed.slice(-4)}` : "***";
}

function normalizeHdhiveAuthMode(raw: string | null | undefined): HdhiveAuthMode {
  const trimmed = raw?.trim();
  if (trimmed === "oauth_broker" || trimmed === "manual_token" || trimmed === "own_openapi") {
    return trimmed;
  }
  return "own_openapi";
}

export function isRehearsalMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEDIA_TRACK_REHEARSAL === "1";
}

/**
 * 解析持久化存储的 `hdhive_tokens_json` 字符串；格式损坏或为空时返回 null。
 */
export function parseHdhiveTokensJson(raw: string | null | undefined): HdhiveTokenBundle | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    const accessToken =
      typeof rec["accessToken"] === "string" ? rec["accessToken"].trim() : "";
    const refreshToken =
      typeof rec["refreshToken"] === "string" ? rec["refreshToken"].trim() : "";
    const expiresAt =
      typeof rec["expiresAt"] === "string" && rec["expiresAt"].trim()
        ? rec["expiresAt"].trim()
        : undefined;
    const tokenType =
      typeof rec["tokenType"] === "string" && rec["tokenType"].trim()
        ? rec["tokenType"].trim()
        : undefined;
    const updatedAt =
      typeof rec["updatedAt"] === "string" && rec["updatedAt"].trim()
        ? rec["updatedAt"].trim()
        : new Date().toISOString();
    if (!accessToken && !refreshToken) {
      return null;
    }
    return {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(tokenType ? { tokenType } : {}),
      updatedAt,
    };
  } catch {
    return null;
  }
}

async function readSettingWithEnv(
  settings: SettingsReader,
  key: string,
  envKey: string,
  env: NodeJS.ProcessEnv,
): Promise<{ value: string; dbValue: string; fromEnv: boolean }> {
  const dbRaw = (await settings.getSetting(key))?.trim() ?? "";
  if (dbRaw) {
    return { value: dbRaw, dbValue: dbRaw, fromEnv: false };
  }
  const envRaw = isRehearsalMode(env) ? "" : (env[envKey]?.trim() ?? "");
  return {
    value: envRaw,
    dbValue: "",
    fromEnv: Boolean(envRaw),
  };
}

function safeValidateHdhiveBaseUrl(raw: string): string {
  try {
    return validateHdhiveBaseUrl(raw);
  } catch {
    return DEFAULT_HDHIVE_BASE_URL;
  }
}

function safeValidateOAuthBrokerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  try {
    return validateHdhiveOAuthBrokerUrl(trimmed);
  } catch {
    return "";
  }
}

function safeValidateJuyingBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  try {
    return validateJuyingBaseUrl(trimmed);
  } catch {
    return "";
  }
}

export interface ResolvedHdhiveEffectiveConfig extends HdhiveConfig {
  dbBaseUrl: string;
  tokenUpdatedAt: string | null;
  fromEnv: boolean;
}

/**
 * 读取生效的 HDHive 配置（DB 账号级 → 全局 → 环境变量回退；演练模式下阻断敏感环境变量）。
 */
export async function resolveHdhiveConfig(
  settings: SettingsReader,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedHdhiveEffectiveConfig> {
  const [
    enabledRaw,
    authModeRaw,
    baseUrlRes,
    clientIdRes,
    clientSecretRes,
    apiKeyRes,
    brokerUrlRes,
    brokerSecretRes,
    tokensRaw,
  ] = await Promise.all([
    settings.getSetting(HDHIVE_ENABLED_SETTING_KEY),
    settings.getSetting(HDHIVE_AUTH_MODE_SETTING_KEY),
    readSettingWithEnv(settings, HDHIVE_BASE_URL_SETTING_KEY, "HDHIVE_BASE_URL", env),
    readSettingWithEnv(settings, HDHIVE_CLIENT_ID_SETTING_KEY, "HDHIVE_CLIENT_ID", env),
    readSettingWithEnv(settings, HDHIVE_CLIENT_SECRET_SETTING_KEY, "HDHIVE_CLIENT_SECRET", env),
    readSettingWithEnv(settings, HDHIVE_API_KEY_SETTING_KEY, "HDHIVE_API_KEY", env),
    readSettingWithEnv(
      settings,
      HDHIVE_OAUTH_BROKER_URL_SETTING_KEY,
      "HDHIVE_OAUTH_BROKER_URL",
      env,
    ),
    readSettingWithEnv(
      settings,
      HDHIVE_OAUTH_BROKER_SECRET_SETTING_KEY,
      "HDHIVE_OAUTH_BROKER_SECRET",
      env,
    ),
    settings.getSetting(HDHIVE_TOKENS_JSON_SETTING_KEY),
  ]);

  const dbTokens = parseHdhiveTokensJson(tokensRaw);
  const envAccessToken = isRehearsalMode(env) ? "" : (env.HDHIVE_ACCESS_TOKEN?.trim() ?? "");
  const envRefreshToken = isRehearsalMode(env) ? "" : (env.HDHIVE_REFRESH_TOKEN?.trim() ?? "");
  const tokensFromEnv = !dbTokens && Boolean(envAccessToken || envRefreshToken);

  const accessToken = dbTokens?.accessToken ?? envAccessToken;
  const refreshToken = dbTokens?.refreshToken ?? envRefreshToken;
  const expiresAt = dbTokens?.expiresAt ?? null;
  const tokenUpdatedAt = dbTokens?.updatedAt ?? null;

  return {
    enabled: enabledRaw?.trim() === "1",
    authMode: normalizeHdhiveAuthMode(authModeRaw),
    baseUrl: safeValidateHdhiveBaseUrl(baseUrlRes.value),
    dbBaseUrl: baseUrlRes.dbValue,
    clientId: clientIdRes.value,
    clientSecret: clientSecretRes.value,
    apiKey: apiKeyRes.value,
    oauthBrokerUrl: safeValidateOAuthBrokerUrl(brokerUrlRes.value),
    oauthBrokerSecret: brokerSecretRes.value,
    accessToken,
    refreshToken,
    expiresAt,
    tokenUpdatedAt,
    fromEnv:
      baseUrlRes.fromEnv ||
      clientIdRes.fromEnv ||
      clientSecretRes.fromEnv ||
      apiKeyRes.fromEnv ||
      brokerUrlRes.fromEnv ||
      brokerSecretRes.fromEnv ||
      tokensFromEnv,
  };
}

export interface ResolvedJuyingEffectiveConfig extends JuyingConfig {
  dbBaseUrl: string;
  fromEnv: boolean;
}

/**
 * 读取生效的聚影（JuYing）配置（DB 账号级 → 全局 → 环境变量回退；演练模式阻断环境变量）。
 */
export async function resolveJuyingConfig(
  settings: SettingsReader,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedJuyingEffectiveConfig> {
  const [enabledRaw, baseUrlRes, usernameRes, passwordRes] = await Promise.all([
    settings.getSetting(JUYING_ENABLED_SETTING_KEY),
    readSettingWithEnv(settings, JUYING_BASE_URL_SETTING_KEY, "JUYING_BASE_URL", env),
    readSettingWithEnv(settings, JUYING_USERNAME_SETTING_KEY, "JUYING_USERNAME", env),
    readSettingWithEnv(settings, JUYING_PASSWORD_SETTING_KEY, "JUYING_PASSWORD", env),
  ]);

  return {
    enabled: enabledRaw?.trim() === "1",
    baseUrl: safeValidateJuyingBaseUrl(baseUrlRes.value),
    dbBaseUrl: baseUrlRes.dbValue,
    username: usernameRes.value,
    password: passwordRes.value,
    fromEnv: baseUrlRes.fromEnv || usernameRes.fromEnv || passwordRes.fromEnv,
  };
}

export async function resolveCommunityUnlockBudget(
  settings: SettingsReader,
): Promise<CommunityUnlockBudgetConfig> {
  const raw = await settings.getSetting(COMMUNITY_UNLOCK_BUDGET_SETTING_KEY);
  return parseCommunityUnlockBudgetSetting(raw);
}

async function getScopedReaderForAccount(accountId: string): Promise<SettingsReader> {
  const { getAccountScopedSettings } = await import("./workflow-runtime");
  return getAccountScopedSettings(accountId);
}

function isTokenBundleUsable(cfg: {
  accessToken: string;
  refreshToken: string;
  expiresAt: string | null;
}): boolean {
  if (cfg.refreshToken.trim()) {
    return true;
  }
  const access = cfg.accessToken.trim();
  if (!access) {
    return false;
  }
  if (!cfg.expiresAt) {
    return true;
  }
  const expMs = Date.parse(cfg.expiresAt);
  return !Number.isFinite(expMs) || expMs > Date.now();
}

/**
 * 读取指定账号的 HDHive 脱敏视图（绝不回传明文凭证），供设置页与配置面板渲染。
 */
export async function getHdhiveConfigView(
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HdhiveConfigView> {
  const scoped = await getScopedReaderForAccount(accountId);
  const cfg = await resolveHdhiveConfig(scoped, env);
  return {
    enabled: cfg.enabled,
    authMode: cfg.authMode,
    baseUrl: cfg.baseUrl,
    dbBaseUrl: cfg.dbBaseUrl,
    clientId: cfg.clientId,
    clientSecretSet: Boolean(cfg.clientSecret),
    clientSecretMasked: maskCommunitySecret(cfg.clientSecret),
    apiKeySet: Boolean(cfg.apiKey),
    apiKeyMasked: maskCommunitySecret(cfg.apiKey),
    oauthBrokerUrl: cfg.oauthBrokerUrl,
    oauthBrokerSecretSet: Boolean(cfg.oauthBrokerSecret),
    oauthBrokerSecretMasked: maskCommunitySecret(cfg.oauthBrokerSecret),
    accessTokenSet: Boolean(cfg.accessToken),
    accessTokenMasked: maskCommunitySecret(cfg.accessToken),
    refreshTokenSet: Boolean(cfg.refreshToken),
    refreshTokenMasked: maskCommunitySecret(cfg.refreshToken),
    tokenExpiresAt: cfg.expiresAt,
    tokenUpdatedAt: cfg.tokenUpdatedAt,
    tokenValid: isTokenBundleUsable(cfg),
    fromEnv: cfg.fromEnv,
  };
}

/**
 * 读取指定账号的聚影（JuYing）脱敏视图（绝不回传明文密码）。
 */
export async function getJuyingConfigView(
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<JuyingConfigView> {
  const scoped = await getScopedReaderForAccount(accountId);
  const cfg = await resolveJuyingConfig(scoped, env);
  return {
    enabled: cfg.enabled,
    baseUrl: cfg.baseUrl,
    dbBaseUrl: cfg.dbBaseUrl,
    username: cfg.username,
    passwordSet: Boolean(cfg.password),
    passwordMasked: maskCommunitySecret(cfg.password),
    fromEnv: cfg.fromEnv,
  };
}

/**
 * 读取指定账号的社区按需解锁积分预算视图。
 */
export async function getCommunityUnlockBudgetView(
  accountId: string,
): Promise<CommunityUnlockBudgetConfig> {
  const scoped = await getScopedReaderForAccount(accountId);
  return resolveCommunityUnlockBudget(scoped);
}

/**
 * 持久化指定账号的 HDHive 令牌包到 `account_settings[accountId].hdhive_tokens_json`。
 */
export async function saveHdhiveTokensForAccount(
  accountId: string,
  tokens: HdhiveTokenBundle,
): Promise<void> {
  const { getWorkflowRepository } = await import("./workflow-runtime");
  await getWorkflowRepository().setAccountSetting(
    accountId,
    HDHIVE_TOKENS_JSON_SETTING_KEY,
    JSON.stringify(tokens),
  );
}

/**
 * 创建绑定到指定账号 `account_settings` 的 `HdhiveTokenStore`，确保刷新令牌单飞完成后原子落库。
 */
export function createAccountHdhiveTokenStore(
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
  customSettings?: SettingsReader,
): HdhiveTokenStore {
  return {
    async read(): Promise<HdhiveTokenBundle | null> {
      const reader = customSettings ?? (await getScopedReaderForAccount(accountId));
      const raw = await reader.getSetting(HDHIVE_TOKENS_JSON_SETTING_KEY);
      const parsed = parseHdhiveTokensJson(raw);
      if (parsed) {
        return parsed;
      }
      if (isRehearsalMode(env)) {
        return null;
      }
      const envAccess = env.HDHIVE_ACCESS_TOKEN?.trim() ?? "";
      const envRefresh = env.HDHIVE_REFRESH_TOKEN?.trim() ?? "";
      if (!envAccess && !envRefresh) {
        return null;
      }
      return {
        accessToken: envAccess,
        ...(envRefresh ? { refreshToken: envRefresh } : {}),
        updatedAt: new Date().toISOString(),
      };
    },
    async write(tokens: HdhiveTokenBundle): Promise<void> {
      await saveHdhiveTokensForAccount(accountId, tokens);
    },
  };
}

/**
 * 获取社区按需解锁缓存与预算账本仓库。
 * 优先复用 `getLibraryDatabasePool()` 构造 `PostgresCommunityUnlockStore`；
 * 在未配置 PostgreSQL 的离线单测或桌面 SQLite 模式下回退 `InMemoryCommunityUnlockStore`。
 */
export function getCommunityUnlockStore(): CommunityUnlockStore {
  try {
    const pool = getLibraryDatabasePool();
    if (!sharedPostgresUnlockStore) {
      sharedPostgresUnlockStore = new PostgresCommunityUnlockStore(pool);
    }
    return sharedPostgresUnlockStore;
  } catch {
    if (!sharedInMemoryUnlockStore) {
      sharedInMemoryUnlockStore = new InMemoryCommunityUnlockStore();
    }
    return sharedInMemoryUnlockStore;
  }
}

/** 仅限测试重置内存缓存单例 */
export function __resetCommunityUnlockStoreForTests(): void {
  sharedPostgresUnlockStore = null;
  sharedInMemoryUnlockStore = null;
}

export interface BuildCommunityUnlockRuntimeDepsOptions {
  unlockStore?: CommunityUnlockStore;
  settings?: SettingsReader;
  env?: NodeJS.ProcessEnv;
  hdhiveFetchFn?: HdhiveFetchFn;
  juyingFetchFn?: JuyingFetchFn;
}

/**
 * 组装指定账号的社区按需解锁依赖包：
 * - `unlockStore`：复用共享数据库连接池的 `PostgresCommunityUnlockStore`；
 * - `unlocker`：按 `source` 路由至 `HdhiveClient.unlockResource()` 或 `JuyingClient.accessResource()`；
 * - `budget`：账号级 `community_unlock_budget_json` 配置（默认关闭自动扣分）。
 * 演练模式（`MEDIA_TRACK_REHEARSAL=1`）阻断任何外网取链与登录请求。
 */
export async function buildCommunityUnlockRuntimeDeps(
  accountId: string,
  options?: BuildCommunityUnlockRuntimeDepsOptions,
): Promise<CommunityUnlockRuntimeDeps> {
  const env = options?.env ?? process.env;
  const unlockStore = options?.unlockStore ?? getCommunityUnlockStore();
  const scoped = options?.settings ?? (await getScopedReaderForAccount(accountId));
  const budget = normalizeCommunityUnlockBudget(await resolveCommunityUnlockBudget(scoped));

  const unlocker: CommunityUnlocker = {
    async unlock(request: CommunityUnlockRequest): Promise<CommunityUnlockResult> {
      if (isRehearsalMode(env)) {
        return {
          ok: false,
          deadLink: false,
          notCharged: true,
          reason: "演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用社区外网解锁请求",
        };
      }

      const reader = options?.settings ?? (await getScopedReaderForAccount(accountId));

      if (request.source === "hdhive") {
        const cfg = await resolveHdhiveConfig(reader, env);
        if (!cfg.enabled) {
          return {
            ok: false,
            deadLink: false,
            notCharged: true,
            reason: "HDHive 尚未启用，已跳过按需解锁",
          };
        }
        try {
          const tokenStore = createAccountHdhiveTokenStore(
            accountId,
            env,
            options?.settings,
          );
          const auth = new HdhiveAuthManager({
            accountId,
            authMode: cfg.authMode,
            baseUrl: cfg.baseUrl,
            clientId: cfg.clientId,
            clientSecret: cfg.clientSecret,
            apiKey: cfg.apiKey,
            oauthBrokerUrl: cfg.oauthBrokerUrl,
            oauthBrokerSecret: cfg.oauthBrokerSecret,
            tokenStore,
            ...(options?.hdhiveFetchFn ? { fetchFn: options.hdhiveFetchFn } : {}),
          });
          const client = new HdhiveClient({
            auth,
            ...(options?.hdhiveFetchFn ? { fetchFn: options.hdhiveFetchFn } : {}),
          });
          return await client.unlockResource({
            slug: request.slug,
            unlockRef: request.unlockRef,
            providerPayload: request.providerPayload,
          });
        } catch (error) {
          return {
            ok: false,
            deadLink: false,
            notCharged: true,
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      }

      if (request.source === "juying") {
        const cfg = await resolveJuyingConfig(reader, env);
        if (!cfg.enabled || !cfg.baseUrl || !cfg.username || !cfg.password) {
          return {
            ok: false,
            deadLink: false,
            notCharged: true,
            reason: "聚影尚未启用或配置不完整，已跳过按需取链",
          };
        }
        try {
          const client = new JuyingClient({
            accountId,
            baseUrl: cfg.baseUrl,
            username: cfg.username,
            password: cfg.password,
            ...(options?.juyingFetchFn ? { fetchFn: options.juyingFetchFn } : {}),
          });
          return await client.accessResource(request.unlockRef || request.slug);
        } catch (error) {
          return {
            ok: false,
            deadLink: false,
            notCharged: true,
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      }

      if (request.source === "hdhaven") {
        try {
          const {
            buildCloudChallengeGateway,
            createAccountHdhavenSessionStore,
            resolveHdhavenConfig,
          } = await import("./cloud-solver-runtime");
          const { HdhavenClient } = await import("@media-track/workflow/community");
          const cfg = await resolveHdhavenConfig(reader);
          if (!cfg.enabled || !cfg.username || !cfg.password) {
            return {
              ok: false,
              deadLink: false,
              notCharged: true,
              reason: "HDHaven 尚未启用或账号配置不完整，已跳过按需解锁",
            };
          }
          const cloudGateway = await buildCloudChallengeGateway(reader, env);
          const client = new HdhavenClient({
            baseUrl: cfg.baseUrl,
            username: cfg.username,
            password: cfg.password,
            timeoutSeconds: cfg.timeoutSeconds,
            cloudGateway,
            sessionStore: createAccountHdhavenSessionStore(accountId),
          });
          return await client.unlockResource(request.unlockRef || request.slug);
        } catch (error) {
          return {
            ok: false,
            deadLink: false,
            notCharged: true,
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      }

      if (request.source === "dian115") {
        try {
          const {
            buildCloudChallengeGateway,
            createAccountDian115SessionStore,
            resolveDian115Config,
          } = await import("./cloud-solver-runtime");
          const { Dian115Client } = await import("@media-track/workflow/community");
          const cfg = await resolveDian115Config(reader);
          if (!cfg.enabled || !cfg.email || !cfg.password) {
            return {
              ok: false,
              deadLink: false,
              notCharged: true,
              reason: "Dian115 尚未启用或账号配置不完整，已跳过按需解锁",
            };
          }
          const cloudGateway = await buildCloudChallengeGateway(reader, env);
          const client = new Dian115Client({
            baseUrl: cfg.baseUrl,
            email: cfg.email,
            password: cfg.password,
            timeoutSeconds: cfg.timeoutSeconds,
            cloudGateway,
            sessionStore: createAccountDian115SessionStore(accountId),
          });
          const [shareIdStr, resourceIdStr] = (request.unlockRef || request.slug).split(":");
          return await client.unlockShare({
            shareId: Number(shareIdStr || 0),
            ...(resourceIdStr && Number(resourceIdStr) > 0 ? { resourceId: Number(resourceIdStr) } : {}),
          });
        } catch (error) {
          return {
            ok: false,
            deadLink: false,
            notCharged: true,
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      }

      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: `未知社区资源源：${String(request.source)}`,
      };
    },
  };

  return {
    unlockStore,
    unlocker,
    budget: budget ?? { ...DEFAULT_COMMUNITY_UNLOCK_BUDGET },
  };
}

/**
 * 为指定账号与作品直接构建 `CandidateCommunityResolver` 便捷入口。
 */
export async function buildCandidateCommunityResolver(input: {
  accountId: string;
  tmdbId?: number | null;
  mediaType?: string | null;
  title?: string;
  deps?: CommunityUnlockRuntimeDeps;
}): Promise<CandidateCommunityResolver> {
  const deps = input.deps ?? (await buildCommunityUnlockRuntimeDeps(input.accountId));
  return createCandidateResolver({
    accountId: input.accountId,
    tmdbId: input.tmdbId ?? null,
    mediaType: input.mediaType ?? null,
    ...(input.title ? { title: input.title } : {}),
    unlockStore: deps.unlockStore,
    unlocker: deps.unlocker,
    budget: deps.budget,
  });
}
