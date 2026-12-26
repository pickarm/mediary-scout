/**
 * 云端过盾 / 人机验证服务网关 与 五大反爬社区源（SeedHub / HDHaven / Dian115 / 片库 / 蜗牛）运行时装配。
 *
 * - 全部配置与会话持久化均存入现有 account_settings（零表结构变更）；
 * - 演练模式（MEDIA_TRACK_REHEARSAL=1）阻断环境变量回退与外网请求；
 * - 视图函数绝不向前端回显 API Key、Token、密码或 Cookie 明文。
 */

import type { ResourceProvider, ResourceType } from "@media-track/workflow";
import {
  CloudChallengeGateway,
  DEFAULT_CLOUD_SOLVER_CONFIG,
  normalizeCloudSolverConfig,
  type CloudSolverConfig,
  type PageSolverMode,
  type TurnstileSolverMode,
} from "@media-track/workflow/cloud-solver";
import {
  DEFAULT_DIAN115_BASE_URL,
  DEFAULT_HDHAVEN_BASE_URL,
  DEFAULT_PIANKU_BASE_URL,
  DEFAULT_SEEDHUB_BASE_URL,
  DEFAULT_WONIU_BASE_URL,
  Dian115Client,
  Dian115ResourceProvider,
  HdhavenClient,
  HdhavenResourceProvider,
  PiankuResourceProvider,
  SeedHubResourceProvider,
  WoniuClient,
  WoniuResourceProvider,
  validateDian115BaseUrl,
  validateHdhavenBaseUrl,
  validatePiankuBaseUrl,
  validateSeedhubBaseUrl,
  validateWoniuBaseUrl,
  type Dian115Config,
  type Dian115SessionStore,
  type HdhavenConfig,
  type HdhavenSessionStore,
  type PiankuConfig,
  type SeedhubConfig,
  type WoniuConfig,
  type WoniuSessionStore,
} from "@media-track/workflow/community";

export const CLOUD_SOLVER_CONFIG_SETTING_KEY = "cloud_solver_config_json";

export const SEEDHUB_CONFIG_SETTING_KEY = "seedhub_config_json";
export const HDHAVEN_CONFIG_SETTING_KEY = "hdhaven_config_json";
export const HDHAVEN_SESSION_SETTING_KEY = "hdhaven_session_json";
export const DIAN115_CONFIG_SETTING_KEY = "dian115_config_json";
export const DIAN115_SESSION_SETTING_KEY = "dian115_session_json";
export const PIANKU_CONFIG_SETTING_KEY = "pianku_config_json";
export const WONIU_CONFIG_SETTING_KEY = "woniu_config_json";
export const WONIU_SESSION_SETTING_KEY = "woniu_session_json";

export interface SettingsReaderLike {
  getSetting(key: string): Promise<string | null>;
}

function isRehearsal(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEDIA_TRACK_REHEARSAL === "1";
}

function parseJsonRecord(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function maskSecret(raw: string | null | undefined): string | null {
  const clean = raw?.trim() ?? "";
  if (!clean) return null;
  return clean.length > 8 ? `***${clean.slice(-4)}` : "***";
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

function safeUrl(fn: (v: string) => string, raw: string, fallback: string): string {
  try {
    return fn(raw);
  } catch {
    return fallback;
  }
}

export interface CloudSolverConfigView {
  turnstileEnabled: boolean;
  turnstileMode: TurnstileSolverMode;
  turnstileEndpoint: string;
  turnstileApiKeySet: boolean;
  turnstileApiKeyMasked: string | null;
  turnstileTaskType: string;
  manualTurnstileTokenSet: boolean;
  manualTurnstileTokenMasked: string | null;
  pageSolverEnabled: boolean;
  pageSolverMode: PageSolverMode;
  pageSolverEndpoint: string;
  pageSolverApiKeySet: boolean;
  pageSolverApiKeyMasked: string | null;
  pageSolverProxySet: boolean;
  cfClearanceCookieSet: boolean;
  cfUserAgent: string;
  timeoutSeconds: number;
  fromEnv: boolean;
}

export async function resolveCloudSolverConfig(
  settings: SettingsReaderLike,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ config: CloudSolverConfig; fromEnv: boolean }> {
  const rec = parseJsonRecord(await settings.getSetting(CLOUD_SOLVER_CONFIG_SETTING_KEY));
  const base = normalizeCloudSolverConfig(rec ?? DEFAULT_CLOUD_SOLVER_CONFIG);
  let fromEnv = false;

  if (!isRehearsal(env)) {
    if (!base.turnstileEndpoint && env.CLOUD_TURNSTILE_ENDPOINT?.trim()) {
      base.turnstileEndpoint = env.CLOUD_TURNSTILE_ENDPOINT.trim();
      fromEnv = true;
    }
    if (!base.turnstileApiKey && env.CLOUD_TURNSTILE_API_KEY?.trim()) {
      base.turnstileApiKey = env.CLOUD_TURNSTILE_API_KEY.trim();
      fromEnv = true;
    }
    if (!base.pageSolverEndpoint) {
      const envFlare = env.FLARESOLVERR_URL?.trim();
      const envBrowserless = env.CLOUD_BROWSER_ENDPOINT?.trim();
      if (envFlare) {
        base.pageSolverEndpoint = envFlare;
        base.pageSolverMode = "flaresolverr";
        fromEnv = true;
      } else if (envBrowserless) {
        base.pageSolverEndpoint = envBrowserless;
        base.pageSolverMode = "browserless";
        fromEnv = true;
      }
    }
    if (!base.pageSolverApiKey && env.CLOUD_BROWSER_TOKEN?.trim()) {
      base.pageSolverApiKey = env.CLOUD_BROWSER_TOKEN.trim();
      fromEnv = true;
    }
  }
  return { config: base, fromEnv };
}

export function toCloudSolverConfigView(
  config: CloudSolverConfig,
  fromEnv: boolean,
): CloudSolverConfigView {
  return {
    turnstileEnabled: config.turnstileEnabled,
    turnstileMode: config.turnstileMode,
    turnstileEndpoint: config.turnstileEndpoint,
    turnstileApiKeySet: Boolean(config.turnstileApiKey),
    turnstileApiKeyMasked: maskSecret(config.turnstileApiKey),
    turnstileTaskType: config.turnstileTaskType,
    manualTurnstileTokenSet: Boolean(config.manualTurnstileToken),
    manualTurnstileTokenMasked: maskSecret(config.manualTurnstileToken),
    pageSolverEnabled: config.pageSolverEnabled,
    pageSolverMode: config.pageSolverMode,
    pageSolverEndpoint: config.pageSolverEndpoint,
    pageSolverApiKeySet: Boolean(config.pageSolverApiKey),
    pageSolverApiKeyMasked: maskSecret(config.pageSolverApiKey),
    pageSolverProxySet: Boolean(config.pageSolverProxy),
    cfClearanceCookieSet: Boolean(config.cfClearanceCookie),
    cfUserAgent: config.cfUserAgent,
    timeoutSeconds: config.timeoutSeconds,
    fromEnv,
  };
}

export async function buildCloudChallengeGateway(
  settings: SettingsReaderLike,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CloudChallengeGateway> {
  const { config } = await resolveCloudSolverConfig(settings, env);
  return new CloudChallengeGateway({ config });
}

export async function resolveSeedhubConfig(settings: SettingsReaderLike): Promise<SeedhubConfig> {
  const rec = parseJsonRecord(await settings.getSetting(SEEDHUB_CONFIG_SETTING_KEY));
  return {
    enabled: Boolean(rec?.["enabled"]),
    baseUrl: safeUrl(
      validateSeedhubBaseUrl,
      typeof rec?.["baseUrl"] === "string" ? rec["baseUrl"] : "",
      DEFAULT_SEEDHUB_BASE_URL,
    ),
    resultLimit: clampInt(rec?.["resultLimit"], 20, 1, 80),
    timeoutSeconds: clampInt(rec?.["timeoutSeconds"], 45, 10, 120),
  };
}

export async function resolveHdhavenConfig(settings: SettingsReaderLike): Promise<HdhavenConfig> {
  const rec = parseJsonRecord(await settings.getSetting(HDHAVEN_CONFIG_SETTING_KEY));
  return {
    enabled: Boolean(rec?.["enabled"]),
    baseUrl: safeUrl(
      validateHdhavenBaseUrl,
      typeof rec?.["baseUrl"] === "string" ? rec["baseUrl"] : "",
      DEFAULT_HDHAVEN_BASE_URL,
    ),
    username: typeof rec?.["username"] === "string" ? rec["username"].trim() : "",
    password: typeof rec?.["password"] === "string" ? rec["password"] : "",
    magnetEnabled: Boolean(rec?.["magnetEnabled"]),
    resultLimit: clampInt(rec?.["resultLimit"], 10, 1, 20),
    timeoutSeconds: clampInt(rec?.["timeoutSeconds"], 45, 10, 120),
  };
}

export async function resolveDian115Config(settings: SettingsReaderLike): Promise<Dian115Config> {
  const rec = parseJsonRecord(await settings.getSetting(DIAN115_CONFIG_SETTING_KEY));
  return {
    enabled: Boolean(rec?.["enabled"]),
    baseUrl: safeUrl(
      validateDian115BaseUrl,
      typeof rec?.["baseUrl"] === "string" ? rec["baseUrl"] : "",
      DEFAULT_DIAN115_BASE_URL,
    ),
    email: typeof rec?.["email"] === "string" ? rec["email"].trim() : "",
    password: typeof rec?.["password"] === "string" ? rec["password"] : "",
    resultLimit: clampInt(rec?.["resultLimit"], 10, 1, 20),
    timeoutSeconds: clampInt(rec?.["timeoutSeconds"], 45, 10, 120),
  };
}

export async function resolvePiankuConfig(settings: SettingsReaderLike): Promise<PiankuConfig> {
  const rec = parseJsonRecord(await settings.getSetting(PIANKU_CONFIG_SETTING_KEY));
  return {
    enabled: Boolean(rec?.["enabled"]),
    baseUrl: safeUrl(
      validatePiankuBaseUrl,
      typeof rec?.["baseUrl"] === "string" ? rec["baseUrl"] : "",
      DEFAULT_PIANKU_BASE_URL,
    ),
    resultLimit: clampInt(rec?.["resultLimit"], 20, 1, 80),
    timeoutSeconds: clampInt(rec?.["timeoutSeconds"], 60, 10, 120),
  };
}

export async function resolveWoniuConfig(settings: SettingsReaderLike): Promise<WoniuConfig> {
  const rec = parseJsonRecord(await settings.getSetting(WONIU_CONFIG_SETTING_KEY));
  return {
    enabled: Boolean(rec?.["enabled"]),
    baseUrl: safeUrl(
      validateWoniuBaseUrl,
      typeof rec?.["baseUrl"] === "string" ? rec["baseUrl"] : "",
      DEFAULT_WONIU_BASE_URL,
    ),
    username: typeof rec?.["username"] === "string" ? rec["username"].trim() : "",
    password: typeof rec?.["password"] === "string" ? rec["password"] : "",
    resultLimit: clampInt(rec?.["resultLimit"], 10, 1, 20),
    timeoutSeconds: clampInt(rec?.["timeoutSeconds"], 45, 10, 120),
  };
}

export interface ProtectedSitesView {
  seedhub: SeedhubConfig;
  hdhaven: Omit<HdhavenConfig, "password"> & { passwordSet: boolean };
  dian115: Omit<Dian115Config, "password"> & { passwordSet: boolean };
  pianku: PiankuConfig;
  woniu: Omit<WoniuConfig, "password"> & { passwordSet: boolean };
}

export async function getProtectedSitesView(
  settings: SettingsReaderLike,
): Promise<ProtectedSitesView> {
  const [seedhub, hdhaven, dian115, pianku, woniu] = await Promise.all([
    resolveSeedhubConfig(settings),
    resolveHdhavenConfig(settings),
    resolveDian115Config(settings),
    resolvePiankuConfig(settings),
    resolveWoniuConfig(settings),
  ]);
  return {
    seedhub,
    hdhaven: {
      enabled: hdhaven.enabled,
      baseUrl: hdhaven.baseUrl,
      username: hdhaven.username,
      magnetEnabled: hdhaven.magnetEnabled,
      resultLimit: hdhaven.resultLimit,
      timeoutSeconds: hdhaven.timeoutSeconds,
      passwordSet: Boolean(hdhaven.password),
    },
    dian115: {
      enabled: dian115.enabled,
      baseUrl: dian115.baseUrl,
      email: dian115.email,
      resultLimit: dian115.resultLimit,
      timeoutSeconds: dian115.timeoutSeconds,
      passwordSet: Boolean(dian115.password),
    },
    pianku,
    woniu: {
      enabled: woniu.enabled,
      baseUrl: woniu.baseUrl,
      username: woniu.username,
      resultLimit: woniu.resultLimit,
      timeoutSeconds: woniu.timeoutSeconds,
      passwordSet: Boolean(woniu.password),
    },
  };
}

async function readAccountSetting(accountId: string, key: string): Promise<string | null> {
  const { getAccountScopedSettings } = await import("./workflow-runtime");
  return getAccountScopedSettings(accountId).getSetting(key);
}

async function writeAccountSetting(accountId: string, key: string, value: string): Promise<void> {
  const { getWorkflowRepository } = await import("./workflow-runtime");
  await getWorkflowRepository().setAccountSetting(accountId, key, value);
}

export function createAccountHdhavenSessionStore(accountId: string): HdhavenSessionStore {
  return {
    async read() {
      const rec = parseJsonRecord(await readAccountSetting(accountId, HDHAVEN_SESSION_SETTING_KEY));
      const cookieHeader = typeof rec?.["cookieHeader"] === "string" ? rec["cookieHeader"] : "";
      const username = typeof rec?.["username"] === "string" ? rec["username"] : "";
      return cookieHeader && username ? { cookieHeader, username } : null;
    },
    async write(session) {
      await writeAccountSetting(
        accountId,
        HDHAVEN_SESSION_SETTING_KEY,
        session ? JSON.stringify(session) : "",
      );
    },
  };
}

export function createAccountDian115SessionStore(accountId: string): Dian115SessionStore {
  return {
    async read() {
      const rec = parseJsonRecord(await readAccountSetting(accountId, DIAN115_SESSION_SETTING_KEY));
      const token = typeof rec?.["token"] === "string" ? rec["token"] : "";
      const email = typeof rec?.["email"] === "string" ? rec["email"] : "";
      return token && email ? { token, email } : null;
    },
    async write(session) {
      await writeAccountSetting(
        accountId,
        DIAN115_SESSION_SETTING_KEY,
        session ? JSON.stringify(session) : "",
      );
    },
  };
}

export function createAccountWoniuSessionStore(accountId: string): WoniuSessionStore {
  return {
    async read() {
      const rec = parseJsonRecord(await readAccountSetting(accountId, WONIU_SESSION_SETTING_KEY));
      const cookieHeader = typeof rec?.["cookieHeader"] === "string" ? rec["cookieHeader"] : "";
      const username = typeof rec?.["username"] === "string" ? rec["username"] : "";
      return cookieHeader && username ? { cookieHeader, username } : null;
    },
    async write(session) {
      await writeAccountSetting(
        accountId,
        WONIU_SESSION_SETTING_KEY,
        session ? JSON.stringify(session) : "",
      );
    },
  };
}

/**
 * 装配五大反爬社区源（全部共享该账号的 CloudChallengeGateway，容器内零无头浏览器）。
 */
export async function buildProtectedSiteProviders(input: {
  accountId: string;
  settings: SettingsReaderLike;
  allowedTypes: ResourceType[];
  env?: NodeJS.ProcessEnv;
}): Promise<Array<{ name: string; provider: ResourceProvider }>> {
  const env = input.env ?? process.env;
  if (isRehearsal(env)) {
    return [];
  }
  const [cloudGateway, seedhub, hdhaven, dian115, pianku, woniu] = await Promise.all([
    buildCloudChallengeGateway(input.settings, env),
    resolveSeedhubConfig(input.settings),
    resolveHdhavenConfig(input.settings),
    resolveDian115Config(input.settings),
    resolvePiankuConfig(input.settings),
    resolveWoniuConfig(input.settings),
  ]);

  const providers: Array<{ name: string; provider: ResourceProvider }> = [];

  if (seedhub.enabled) {
    try {
      providers.push({
        name: "seedhub",
        provider: new SeedHubResourceProvider({
          baseUrl: seedhub.baseUrl,
          resultLimit: seedhub.resultLimit,
          timeoutSeconds: seedhub.timeoutSeconds,
          allowedTypes: input.allowedTypes,
          cloudGateway,
        }),
      });
    } catch (error) {
      console.warn(`[cloud-solver-runtime] 装配 SeedHub 失败已跳过：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (hdhaven.enabled && hdhaven.username && hdhaven.password) {
    try {
      providers.push({
        name: "hdhaven",
        provider: new HdhavenResourceProvider({
          client: new HdhavenClient({
            baseUrl: hdhaven.baseUrl,
            username: hdhaven.username,
            password: hdhaven.password,
            timeoutSeconds: hdhaven.timeoutSeconds,
            cloudGateway,
            sessionStore: createAccountHdhavenSessionStore(input.accountId),
          }),
          allowedTypes: input.allowedTypes,
          magnetEnabled: hdhaven.magnetEnabled,
          resultLimit: hdhaven.resultLimit,
        }),
      });
    } catch (error) {
      console.warn(`[cloud-solver-runtime] 装配 HDHaven 失败已跳过：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (dian115.enabled && dian115.email && dian115.password && input.allowedTypes.includes("115")) {
    try {
      providers.push({
        name: "dian115",
        provider: new Dian115ResourceProvider({
          client: new Dian115Client({
            baseUrl: dian115.baseUrl,
            email: dian115.email,
            password: dian115.password,
            timeoutSeconds: dian115.timeoutSeconds,
            cloudGateway,
            sessionStore: createAccountDian115SessionStore(input.accountId),
          }),
          allowedTypes: input.allowedTypes,
          resultLimit: dian115.resultLimit,
        }),
      });
    } catch (error) {
      console.warn(`[cloud-solver-runtime] 装配 Dian115 失败已跳过：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (pianku.enabled) {
    try {
      providers.push({
        name: "pianku",
        provider: new PiankuResourceProvider({
          baseUrl: pianku.baseUrl,
          resultLimit: pianku.resultLimit,
          timeoutSeconds: pianku.timeoutSeconds,
          allowedTypes: input.allowedTypes,
          cloudGateway,
        }),
      });
    } catch (error) {
      console.warn(`[cloud-solver-runtime] 装配片库失败已跳过：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (woniu.enabled && woniu.username && woniu.password) {
    try {
      providers.push({
        name: "woniu",
        provider: new WoniuResourceProvider({
          client: new WoniuClient({
            baseUrl: woniu.baseUrl,
            username: woniu.username,
            password: woniu.password,
            timeoutSeconds: woniu.timeoutSeconds,
            cloudGateway,
            sessionStore: createAccountWoniuSessionStore(input.accountId),
          }),
          allowedTypes: input.allowedTypes,
          resultLimit: woniu.resultLimit,
        }),
      });
    } catch (error) {
      console.warn(`[cloud-solver-runtime] 装配蜗牛失败已跳过：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return providers;
}
