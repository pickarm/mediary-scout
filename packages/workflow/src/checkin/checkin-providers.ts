import { DEFAULT_ACCOUNT_ID } from "../domain.js";
import {
  HdhiveAuthManager,
  InMemoryHdhiveTokenStore,
  type HdhiveFetchFn,
  type HdhiveTokenStore,
} from "../community/hdhive-auth.js";
import {
  JuyingClient,
  type JuyingFetchFn,
} from "../community/juying-client.js";
import {
  validateHdhiveBaseUrl,
  type HdhiveConfig,
  type JuyingConfig,
} from "../community/types.js";
import {
  PAN115_CHECKIN_RISK_REASON,
  containsMaskedPlaceholder,
  truncateCheckinError,
  type CheckinChannelId,
  type CheckinStatus,
  type QuarkCheckinParams,
} from "./types.js";

const DEFAULT_PROVIDER_TIMEOUT_MS = 15_000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const QUARK_DRIVE_BASE_URL = "https://drive-m.quark.cn";
const QUARK_GROWTH_INFO_PATH = "/1/clouddrive/capacity/growth/info";
const QUARK_GROWTH_SIGN_PATH = "/1/clouddrive/capacity/growth/sign";
const QUARK_BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ALREADY_CHECKED_IN_RE =
  /今日已签到|已签到|重复签到|already[\s_-]*(?:checked|signed|checkin)|checked[\s_-]*in/i;
const QUARK_AUTH_EXPIRED_RE =
  /失效|过期|未登录|登录|身份|鉴权|invalid|expired|unauthoriz|forbidden|sign|kps/i;
const FORBIDDEN_PARAM_CHAR_RE = /[\s\x00-\x1f\x7f]/;

export interface CheckinHttpResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  text?: () => Promise<string>;
}

export type CheckinFetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: RequestRedirect;
    signal?: AbortSignal;
  },
) => Promise<CheckinHttpResponseLike>;

export interface CheckinProviderResult {
  status: Exclude<CheckinStatus, "running" | "manual_confirmed">;
  rewardSummary: string;
  errorMessage?: string;
  details: Record<string, unknown>;
  secretsToRedact?: readonly string[];
}

export interface ExecuteHdhiveCheckinInput {
  accountId?: string;
  config?: HdhiveConfig | null;
  tokenStore?: HdhiveTokenStore;
  authManager?: HdhiveAuthManager;
  fetchFn?: HdhiveFetchFn;
  requestTimeoutMs?: number;
  nowMs?: () => number;
}

export interface ExecuteJuyingCheckinInput {
  accountId?: string;
  config?: JuyingConfig | null;
  includeLucky?: boolean;
  fetchFn?: JuyingFetchFn;
  requestTimeoutMs?: number;
  nowMs?: () => number;
}

export interface ExecuteQuarkCheckinInput {
  enabled: boolean;
  params?: Partial<QuarkCheckinParams> | null;
  fetchFn?: CheckinFetchFn;
  requestTimeoutMs?: number;
}

export interface ExecuteCheckinProviderInput {
  accountId?: string;
  channel: CheckinChannelId;
  hdhiveConfig?: HdhiveConfig | null;
  hdhiveTokenStore?: HdhiveTokenStore;
  hdhiveAuthManager?: HdhiveAuthManager;
  hdhiveFetchFn?: HdhiveFetchFn;
  juyingConfig?: JuyingConfig | null;
  juyingLuckyEnabled?: boolean;
  juyingFetchFn?: JuyingFetchFn;
  quarkEnabled?: boolean;
  quarkParams?: Partial<QuarkCheckinParams> | null;
  quarkFetchFn?: CheckinFetchFn;
  customRunner?: () => Promise<CheckinProviderResult>;
  requestTimeoutMs?: number;
  nowMs?: () => number;
}

function isRehearsalMode(): boolean {
  return process.env.MEDIA_TRACK_REHEARSAL === "1";
}

function rehearsalBlockedResult(channel: CheckinChannelId): CheckinProviderResult {
  return {
    status: "skipped",
    rewardSummary: "",
    errorMessage: "演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用外网签到请求",
    details: { channel, rehearsalBlocked: true },
  };
}

async function defaultCheckinFetch(
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: RequestRedirect;
    signal?: AbortSignal;
  },
): Promise<CheckinHttpResponseLike> {
  return fetch(url, init);
}

/**
 * 115 枫叶签到风控硬熔断：严禁发起任何出站请求。
 */
export function buildPan115RiskSkippedResult(): CheckinProviderResult {
  return {
    status: "skipped",
    rewardSummary: "",
    errorMessage: PAN115_CHECKIN_RISK_REASON,
    details: {
      channel: "pan115",
      automationPolicy: "paused_high_risk",
      blockedByRiskPolicy: true,
    },
  };
}

/**
 * 执行 HDHive（影巢）OpenAPI 签到：POST {baseUrl}/api/open/checkin。
 */
export async function executeHdhiveCheckin(
  input: ExecuteHdhiveCheckinInput,
): Promise<CheckinProviderResult> {
  if (isRehearsalMode()) {
    return rehearsalBlockedResult("hdhive");
  }

  const config = input.config;
  if (!config || !config.enabled) {
    return {
      status: "skipped",
      rewardSummary: "",
      errorMessage: "HDHive 签到未启用或账号未启用 HDHive，跳过签到",
      details: { reason: "not_enabled" },
    };
  }

  const accessToken = config.accessToken.trim();
  const refreshToken = config.refreshToken.trim();
  const storedBefore = input.tokenStore ? await input.tokenStore.read() : null;
  const hasAnyToken =
    Boolean(input.authManager) ||
    Boolean(accessToken) ||
    Boolean(refreshToken) ||
    Boolean(storedBefore?.accessToken?.trim()) ||
    Boolean(storedBefore?.refreshToken?.trim());

  if (!hasAnyToken) {
    return {
      status: "skipped",
      rewardSummary: "",
      errorMessage: "HDHive 未配置可用访问令牌，跳过签到",
      details: { reason: "not_configured" },
    };
  }

  const accountId = (input.accountId ?? "").trim() || DEFAULT_ACCOUNT_ID;
  const timeoutMs = input.requestTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  const fetchFn: HdhiveFetchFn = input.fetchFn ?? defaultCheckinFetch;
  const secretsToRedact = [
    config.apiKey,
    config.clientSecret,
    config.oauthBrokerSecret,
    accessToken,
    refreshToken,
  ];

  let authManager: HdhiveAuthManager;
  let baseUrl: string;
  let apiKey: string;
  try {
    if (input.authManager) {
      authManager = input.authManager;
      baseUrl = validateHdhiveBaseUrl(config.baseUrl || authManager.getBaseUrl());
      apiKey = (config.apiKey || authManager.getApiKey()).trim();
    } else {
      const tokenStore =
        input.tokenStore ??
        new InMemoryHdhiveTokenStore({
          accessToken,
          ...(refreshToken ? { refreshToken } : {}),
          ...(config.expiresAt ? { expiresAt: config.expiresAt } : {}),
          tokenType: "Bearer",
          updatedAt: new Date(input.nowMs ? input.nowMs() : Date.now()).toISOString(),
        });
      authManager = new HdhiveAuthManager({
        accountId,
        authMode: config.authMode,
        baseUrl: config.baseUrl,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        apiKey: config.apiKey,
        oauthBrokerUrl: config.oauthBrokerUrl,
        oauthBrokerSecret: config.oauthBrokerSecret,
        tokenStore,
        fetchFn,
        ...(input.nowMs ? { nowMs: input.nowMs } : {}),
        requestTimeoutMs: timeoutMs,
      });
      baseUrl = authManager.getBaseUrl();
      apiKey = authManager.getApiKey();
    }
  } catch (error) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: truncateCheckinError(
        error instanceof Error ? error.message : String(error),
        secretsToRedact,
      ),
      details: { phase: "config" },
      secretsToRedact,
    };
  }

  let usedToken: string;
  try {
    usedToken = await authManager.getValidAccessToken();
  } catch (error) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: truncateCheckinError(
        error instanceof Error ? error.message : String(error),
        secretsToRedact,
      ),
      details: { phase: "auth" },
      secretsToRedact,
    };
  }
  secretsToRedact.push(usedToken);

  const endpoint = `${baseUrl}/api/open/checkin`;
  const sendPost = async (token: string): Promise<CheckinHttpResponseLike> => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "mediary-scout/1.0",
      ...(apiKey ? { "X-API-Key": apiKey } : {}),
    };
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (REDIRECT_STATUS_CODES.has(res.status)) {
      throw new Error(`HDHive 签到拒绝重定向响应（HTTP ${res.status}），防止凭证泄露`);
    }
    return res;
  };

  let response: CheckinHttpResponseLike;
  try {
    response = await sendPost(usedToken);
    if (response.status === 401) {
      usedToken = await authManager.forceRefreshAccessToken(usedToken);
      secretsToRedact.push(usedToken);
      response = await sendPost(usedToken);
    }
  } catch (error) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: truncateCheckinError(
        `HDHive 签到请求异常：${error instanceof Error ? error.message : String(error)}`,
        secretsToRedact,
      ),
      details: { phase: "network" },
      secretsToRedact,
    };
  }

  if (
    response.status === 401 ||
    response.status === 403 ||
    response.status === 429 ||
    !response.ok
  ) {
    const detail = await safeReadResponseError(response, secretsToRedact);
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: truncateCheckinError(
        detail
          ? `HDHive 签到失败（HTTP ${response.status}）：${detail}`
          : `HDHive 签到失败（HTTP ${response.status}）`,
        secretsToRedact,
      ),
      details: { httpStatus: response.status },
      secretsToRedact,
    };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: truncateCheckinError(
        `HDHive 签到返回非 JSON 响应：${error instanceof Error ? error.message : String(error)}`,
        secretsToRedact,
      ),
      details: { httpStatus: response.status, phase: "json" },
      secretsToRedact,
    };
  }

  return parseHdhiveCheckinPayload(payload, secretsToRedact);
}

/**
 * 执行聚影（JuYing）签到与可选幸运奖池。
 */
export async function executeJuyingCheckin(
  input: ExecuteJuyingCheckinInput,
): Promise<CheckinProviderResult> {
  if (isRehearsalMode()) {
    return rehearsalBlockedResult("juying");
  }

  const config = input.config;
  if (
    !config ||
    !config.enabled ||
    !config.baseUrl.trim() ||
    !config.username.trim() ||
    !config.password
  ) {
    return {
      status: "skipped",
      rewardSummary: "",
      errorMessage: "聚影未启用或未配置完整账号凭证，跳过签到",
      details: { reason: "not_configured" },
    };
  }

  const secretsToRedact = [config.password];
  let client: JuyingClient;
  try {
    client = new JuyingClient({
      ...(input.accountId ? { accountId: input.accountId } : {}),
      baseUrl: config.baseUrl,
      username: config.username,
      password: config.password,
      ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
      ...(input.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: input.requestTimeoutMs }
        : {}),
      ...(input.nowMs ? { nowMs: input.nowMs } : {}),
    });
  } catch (error) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: truncateCheckinError(
        error instanceof Error ? error.message : String(error),
        secretsToRedact,
      ),
      details: { phase: "config" },
      secretsToRedact,
    };
  }

  const result = await client.checkin({
    includeLucky: input.includeLucky ?? true,
  });

  return {
    status: result.status,
    rewardSummary: result.rewardSummary,
    ...(result.errorMessage
      ? {
          errorMessage: truncateCheckinError(result.errorMessage, secretsToRedact),
        }
      : {}),
    details: {
      ...(result.lucky ? { lucky: result.lucky } : {}),
      ...(result.rawPayload ? { raw: result.rawPayload } : {}),
    },
    secretsToRedact,
  };
}

/**
 * 执行夸克网盘空间奖励签到：
 * 1. GET /1/clouddrive/capacity/growth/info 查询当日状态
 * 2. 未签到则 POST /1/clouddrive/capacity/growth/sign
 * 全程仅用 kps/sign/vcode 查询参数鉴权，严禁携带 Cookie，严禁字符串拼接 URL。
 */
export async function executeQuarkCheckin(
  input: ExecuteQuarkCheckinInput,
): Promise<CheckinProviderResult> {
  if (isRehearsalMode()) {
    return rehearsalBlockedResult("quark");
  }

  if (!input.enabled) {
    return {
      status: "skipped",
      rewardSummary: "",
      errorMessage: "夸克空间签到未启用，跳过签到",
      details: { reason: "not_enabled" },
    };
  }

  const kps = input.params?.kps?.trim() ?? "";
  const sign = input.params?.sign?.trim() ?? "";
  const vcode = input.params?.vcode?.trim() ?? "";
  const fr = (input.params?.fr?.trim() ?? "") || "pc";

  if (!kps || !sign || !vcode) {
    return {
      status: "skipped",
      rewardSummary: "",
      errorMessage: "夸克签到缺少 kps/sign/vcode 参数，请先粘贴抓包链接保存后再签到",
      details: { reason: "not_configured" },
    };
  }

  const secretsToRedact = [kps, sign, vcode];

  if (
    containsMaskedPlaceholder(kps) ||
    containsMaskedPlaceholder(sign) ||
    containsMaskedPlaceholder(vcode) ||
    FORBIDDEN_PARAM_CHAR_RE.test(kps) ||
    FORBIDDEN_PARAM_CHAR_RE.test(sign) ||
    FORBIDDEN_PARAM_CHAR_RE.test(vcode)
  ) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: "夸克签到参数格式无效或包含脱敏占位符，请重新抓包粘贴链接更新",
      details: { phase: "validate" },
      secretsToRedact,
    };
  }

  const fetchFn: CheckinFetchFn = input.fetchFn ?? defaultCheckinFetch;
  const timeoutMs = input.requestTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;

  const infoUrl = buildQuarkGrowthUrl(QUARK_GROWTH_INFO_PATH, {
    kps,
    sign,
    vcode,
    fr,
  });

  let infoResponse: CheckinHttpResponseLike;
  try {
    infoResponse = await fetchFn(infoUrl, {
      method: "GET",
      headers: {
        Accept: "application/json, text/plain, */*",
        Origin: "https://pan.quark.cn",
        Referer: "https://pan.quark.cn/",
        "User-Agent": QUARK_BROWSER_UA,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (REDIRECT_STATUS_CODES.has(infoResponse.status)) {
      throw new Error(`夸克成长接口返回重定向（HTTP ${infoResponse.status}），已拒绝`);
    }
  } catch (error) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: truncateCheckinError(
        `夸克成长信息查询异常：${error instanceof Error ? error.message : String(error)}`,
        secretsToRedact,
      ),
      details: { phase: "info_network" },
      secretsToRedact,
    };
  }

  if (infoResponse.status === 401 || infoResponse.status === 403) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: "夸克签到参数（kps/sign/vcode）已失效，请重新抓包粘贴链接更新",
      details: { phase: "info_http", httpStatus: infoResponse.status },
      secretsToRedact,
    };
  }

  if (!infoResponse.ok) {
    const detail = await safeReadResponseError(infoResponse, secretsToRedact);
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: truncateCheckinError(
        detail
          ? `夸克成长信息查询失败（HTTP ${infoResponse.status}）：${detail}`
          : `夸克成长信息查询失败（HTTP ${infoResponse.status}）`,
        secretsToRedact,
      ),
      details: { phase: "info_http", httpStatus: infoResponse.status },
      secretsToRedact,
    };
  }

  let infoPayload: unknown;
  try {
    infoPayload = await infoResponse.json();
  } catch (error) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: truncateCheckinError(
        `夸克成长信息返回非 JSON 响应：${error instanceof Error ? error.message : String(error)}`,
        secretsToRedact,
      ),
      details: { phase: "info_json" },
      secretsToRedact,
    };
  }

  const infoCheck = validateQuarkEnvelope(infoPayload, secretsToRedact);
  if (!infoCheck.ok) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: infoCheck.errorMessage,
      details: { phase: "info_envelope", code: infoCheck.code ?? null },
      secretsToRedact,
    };
  }

  const infoData = isRecord(infoCheck.data) ? infoCheck.data : null;
  const capSign = isRecord(infoData?.["cap_sign"]) ? infoData["cap_sign"] : null;
  const alreadySignedToday =
    capSign?.["sign_daily"] === true || infoData?.["sign_daily"] === true;

  if (alreadySignedToday) {
    const dailyRewardBytes = parseFiniteMetric(
      capSign?.["sign_daily_reward"] ?? infoData?.["sign_daily_reward"],
    );
    const rewardText =
      dailyRewardBytes !== null && dailyRewardBytes > 0
        ? `今日已签到（已获 +${formatQuarkBytesToMb(dailyRewardBytes)} 容量）`
        : "今日已签到";
    return {
      status: "already_checked_in",
      rewardSummary: rewardText,
      details: {
        phase: "info_short_circuit",
        ...(dailyRewardBytes !== null ? { rewardBytes: dailyRewardBytes } : {}),
      },
      secretsToRedact,
    };
  }

  // 尚未签到，执行 POST /capacity/growth/sign
  const signUrl = buildQuarkGrowthUrl(QUARK_GROWTH_SIGN_PATH, {
    kps,
    sign,
    vcode,
    fr,
  });

  let signResponse: CheckinHttpResponseLike;
  try {
    signResponse = await fetchFn(signUrl, {
      method: "POST",
      headers: {
        Accept: "application/json, text/plain, */*",
        "Content-Type": "application/json",
        Origin: "https://pan.quark.cn",
        Referer: "https://pan.quark.cn/",
        "User-Agent": QUARK_BROWSER_UA,
      },
      body: JSON.stringify({ sign_cyclic: true }),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (REDIRECT_STATUS_CODES.has(signResponse.status)) {
      throw new Error(`夸克签到接口返回重定向（HTTP ${signResponse.status}），已拒绝`);
    }
  } catch (error) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: truncateCheckinError(
        `夸克签到请求异常：${error instanceof Error ? error.message : String(error)}`,
        secretsToRedact,
      ),
      details: { phase: "sign_network" },
      secretsToRedact,
    };
  }

  if (signResponse.status === 401 || signResponse.status === 403) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: "夸克签到参数（kps/sign/vcode）已失效，请重新抓包粘贴链接更新",
      details: { phase: "sign_http", httpStatus: signResponse.status },
      secretsToRedact,
    };
  }

  if (!signResponse.ok) {
    const detail = await safeReadResponseError(signResponse, secretsToRedact);
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: truncateCheckinError(
        detail
          ? `夸克签到失败（HTTP ${signResponse.status}）：${detail}`
          : `夸克签到失败（HTTP ${signResponse.status}）`,
        secretsToRedact,
      ),
      details: { phase: "sign_http", httpStatus: signResponse.status },
      secretsToRedact,
    };
  }

  let signPayload: unknown;
  try {
    signPayload = await signResponse.json();
  } catch (error) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: truncateCheckinError(
        `夸克签到返回非 JSON 响应：${error instanceof Error ? error.message : String(error)}`,
        secretsToRedact,
      ),
      details: { phase: "sign_json" },
      secretsToRedact,
    };
  }

  const signCheck = validateQuarkEnvelope(signPayload, secretsToRedact);
  if (!signCheck.ok) {
    if (ALREADY_CHECKED_IN_RE.test(signCheck.rawMessage)) {
      return {
        status: "already_checked_in",
        rewardSummary: "今日已签到",
        details: { phase: "sign_idempotent" },
        secretsToRedact,
      };
    }
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: signCheck.errorMessage,
      details: { phase: "sign_envelope", code: signCheck.code ?? null },
      secretsToRedact,
    };
  }

  const signData = isRecord(signCheck.data) ? signCheck.data : null;
  if (!signData) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: "夸克签到响应缺少 data 奖励信息，请重新抓包粘贴链接确认参数有效性",
      details: { phase: "sign_missing_data" },
      secretsToRedact,
    };
  }

  const rewardBytes = parseFiniteMetric(signData["sign_daily_reward"]);
  const progress = parseFiniteMetric(signData["sign_progress"]);
  const target = parseFiniteMetric(signData["sign_target"]);

  const baseText =
    rewardBytes !== null && rewardBytes > 0
      ? `获得 +${formatQuarkBytesToMb(rewardBytes)} 容量`
      : "已完成夸克空间签到";
  const progressSuffix =
    progress !== null && target !== null && target > 0
      ? `（连签进度 ${progress}/${target}）`
      : "";

  return {
    status: "success",
    rewardSummary: `${baseText}${progressSuffix}`,
    details: {
      ...(rewardBytes !== null ? { rewardBytes } : {}),
      ...(progress !== null ? { signProgress: progress } : {}),
      ...(target !== null ? { signTarget: target } : {}),
    },
    secretsToRedact,
  };
}

/**
 * 统一渠道签到路由入口。
 */
export async function executeCheckinProvider(
  input: ExecuteCheckinProviderInput,
): Promise<CheckinProviderResult> {
  if (isRehearsalMode()) {
    return rehearsalBlockedResult(input.channel);
  }

  switch (input.channel) {
    case "pan115":
      return buildPan115RiskSkippedResult();
    case "hdhive":
      return executeHdhiveCheckin({
        ...(input.accountId ? { accountId: input.accountId } : {}),
        ...(input.hdhiveConfig !== undefined ? { config: input.hdhiveConfig } : {}),
        ...(input.hdhiveTokenStore ? { tokenStore: input.hdhiveTokenStore } : {}),
        ...(input.hdhiveAuthManager ? { authManager: input.hdhiveAuthManager } : {}),
        ...(input.hdhiveFetchFn ? { fetchFn: input.hdhiveFetchFn } : {}),
        ...(input.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: input.requestTimeoutMs }
          : {}),
        ...(input.nowMs ? { nowMs: input.nowMs } : {}),
      });
    case "juying":
      return executeJuyingCheckin({
        ...(input.accountId ? { accountId: input.accountId } : {}),
        ...(input.juyingConfig !== undefined ? { config: input.juyingConfig } : {}),
        ...(input.juyingLuckyEnabled !== undefined
          ? { includeLucky: input.juyingLuckyEnabled }
          : {}),
        ...(input.juyingFetchFn ? { fetchFn: input.juyingFetchFn } : {}),
        ...(input.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: input.requestTimeoutMs }
          : {}),
        ...(input.nowMs ? { nowMs: input.nowMs } : {}),
      });
    case "quark":
      return executeQuarkCheckin({
        enabled: input.quarkEnabled === true,
        ...(input.quarkParams !== undefined ? { params: input.quarkParams } : {}),
        ...(input.quarkFetchFn ? { fetchFn: input.quarkFetchFn } : {}),
        ...(input.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: input.requestTimeoutMs }
          : {}),
      });
    case "hdhaven":
    case "dian115":
    case "woniu":
      if (input.customRunner) {
        return input.customRunner();
      }
      return {
        status: "skipped",
        rewardSummary: "",
        errorMessage: "该渠道尚未注入运行时执行器",
        details: { channel: input.channel },
      };
  }
}

function buildQuarkGrowthUrl(
  path: string,
  params: { kps: string; sign: string; vcode: string; fr: string },
): string {
  const url = new URL(`${QUARK_DRIVE_BASE_URL}${path}`);
  url.searchParams.set("pr", "ucpro");
  url.searchParams.set("fr", params.fr || "pc");
  url.searchParams.set("uc_param_str", "");
  url.searchParams.set("kps", params.kps);
  url.searchParams.set("sign", params.sign);
  url.searchParams.set("vcode", params.vcode);
  return url.toString();
}

function validateQuarkEnvelope(
  payload: unknown,
  secretsToRedact: readonly string[],
):
  | { ok: true; data: unknown }
  | { ok: false; code?: number | string; rawMessage: string; errorMessage: string } {
  if (!isRecord(payload)) {
    return {
      ok: false,
      rawMessage: "",
      errorMessage: "夸克接口响应格式无效",
    };
  }

  const code = payload["code"];
  const status = payload["status"];
  const rawMessage =
    stringField(payload["message"]) ||
    stringField(payload["msg"]) ||
    stringField(payload["error"]) ||
    "";

  const codeFailed =
    code !== undefined &&
    code !== null &&
    code !== 0 &&
    code !== "0";
  const statusFailed =
    typeof status === "number" && Number.isFinite(status) && status >= 400;

  if (codeFailed || statusFailed || payload["success"] === false || payload["ok"] === false) {
    const isAuthExpired =
      code === 31001 ||
      code === 401 ||
      code === 403 ||
      QUARK_AUTH_EXPIRED_RE.test(rawMessage);
    const composed = isAuthExpired
      ? "夸克签到参数（kps/sign/vcode）已失效，请重新抓包粘贴链接更新"
      : rawMessage
        ? `夸克签到接口返回错误：${rawMessage}`
        : `夸克签到接口返回失败（code=${String(code ?? status ?? "unknown")}）`;

    return {
      ok: false,
      ...(typeof code === "number" || typeof code === "string" ? { code } : {}),
      rawMessage,
      errorMessage: truncateCheckinError(composed, secretsToRedact),
    };
  }

  return { ok: true, data: payload["data"] };
}

function parseHdhiveCheckinPayload(
  payload: unknown,
  secretsToRedact: readonly string[],
): CheckinProviderResult {
  if (!isRecord(payload)) {
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: "HDHive 签到响应格式无效",
      details: { phase: "envelope" },
      secretsToRedact,
    };
  }

  const nested = isRecord(payload["data"]) ? payload["data"] : null;
  const code = payload["code"];
  const statusField = payload["status"];
  const envelopeFailed =
    payload["ok"] === false ||
    payload["success"] === false ||
    (typeof code === "number" && code !== 0 && code !== 200) ||
    (typeof code === "string" &&
      code.trim() !== "" &&
      code.trim() !== "0" &&
      code.trim() !== "200") ||
    (typeof statusField === "number" &&
      Number.isFinite(statusField) &&
      statusField >= 400);

  const rawMessage =
    stringField(payload["message"]) ||
    stringField(payload["msg"]) ||
    stringField(payload["error"]) ||
    stringField(nested?.["message"]) ||
    stringField(nested?.["msg"]) ||
    "";

  const explicitAlready =
    payload["already_checked_in"] === true ||
    payload["alreadyCheckedIn"] === true ||
    nested?.["already_checked_in"] === true ||
    nested?.["alreadyCheckedIn"] === true ||
    ALREADY_CHECKED_IN_RE.test(rawMessage);

  if (envelopeFailed) {
    if (explicitAlready) {
      return {
        status: "already_checked_in",
        rewardSummary: "今日已签到",
        details: { raw: payload },
        secretsToRedact,
      };
    }
    return {
      status: "failed",
      rewardSummary: "",
      errorMessage: truncateCheckinError(
        rawMessage || "HDHive 签到接口返回失败",
        secretsToRedact,
      ),
      details: { raw: payload },
      secretsToRedact,
    };
  }

  const pointsVal =
    parseFiniteMetric(
      nested?.["points"] ??
        nested?.["credits"] ??
        nested?.["added_points"] ??
        nested?.["reward"] ??
        payload["points"] ??
        payload["credits"] ??
        payload["added_points"] ??
        payload["reward"],
    );
  const rewardStr =
    pointsVal !== null && pointsVal > 0
      ? `+${pointsVal} 积分`
      : stringField(nested?.["reward"]) || stringField(payload["reward"]);

  const streakDays = parseFiniteMetric(
    nested?.["streak"] ??
      nested?.["continuous_days"] ??
      nested?.["continuousDays"] ??
      payload["streak"] ??
      payload["continuous_days"],
  );

  const status: "success" | "already_checked_in" =
    explicitAlready && !rewardStr ? "already_checked_in" : "success";

  const baseText =
    status === "already_checked_in"
      ? "今日已签到"
      : rewardStr
        ? `获得 ${rewardStr}`
        : "已完成 HDHive 签到";
  const streakSuffix =
    streakDays !== null && streakDays > 0 ? `（连签 ${streakDays} 天）` : "";

  return {
    status,
    rewardSummary: `${baseText}${streakSuffix}`,
    details: {
      ...(pointsVal !== null ? { points: pointsVal } : {}),
      ...(streakDays !== null ? { streak: streakDays } : {}),
      ...(nested?.["checked_in"] !== undefined
        ? { checkedIn: Boolean(nested["checked_in"]) }
        : {}),
    },
    secretsToRedact,
  };
}

async function safeReadResponseError(
  response: CheckinHttpResponseLike,
  secretsToRedact: readonly string[],
): Promise<string> {
  try {
    const data = await response.json();
    if (isRecord(data)) {
      const msg =
        stringField(data["message"]) ||
        stringField(data["msg"]) ||
        stringField(data["error"]) ||
        stringField(data["detail"]);
      if (msg) {
        return truncateCheckinError(msg, secretsToRedact, 180);
      }
    }
  } catch {
    // 忽略非 JSON 错误体
  }
  try {
    if (typeof response.text === "function") {
      const text = await response.text();
      if (text.trim()) {
        return truncateCheckinError(text.trim(), secretsToRedact, 180);
      }
    }
  } catch {
    // 忽略文本读取异常
  }
  return "";
}

function formatQuarkBytesToMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (Math.abs(mb - Math.round(mb)) < 0.05) {
    return `${Math.round(mb)} MB`;
  }
  return `${mb.toFixed(1)} MB`;
}

function parseFiniteMetric(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === "string" && /^\d+(?:\.\d+)?$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
