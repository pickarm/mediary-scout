import type { MediaType, ResourceType } from "../domain.js";

/**
 * 社区资源源标识（波次 2：HDHive 影巢与聚影 JuYing；波次 6：HDHaven 与 Dian115）。
 * 本文件严格保持纯类型与纯函数，严禁导入 pg、Node 原生模块或 AI SDK，
 * 以便直接暴露给 Next.js 客户端组件复用。
 */
export type CommunitySourceId = "hdhive" | "juying" | "hdhaven" | "dian115";

/** HDHive（影巢）OpenAPI 三种无冲突接入模式 */
export type HdhiveAuthMode = "own_openapi" | "oauth_broker" | "manual_token";

/** 社区资源候选载荷（挂载于 ResourceCandidate.providerPayload） */
export interface CommunityCandidatePayload {
  /** 社区源标识；非社区直链候选无此字段 */
  communitySource?: CommunitySourceId;
  /** 社区内唯一资源标识，用于 dead_links 键 community:<source>:<slug> 与 unlock_cache 幂等键 */
  communitySlug?: string;
  /** 延迟取链或付费解锁引用参数（如聚影 resourceId、HDHive resource/slug 参数） */
  unlockRef?: string;
  /** true 表示转存前须经过 candidate-resolver.ts 调用远端取链/解锁；false/缺省且有 url 时直转 */
  requiresUnlock?: boolean;
  /** 预估积分消耗；0 或缺省表示免费（免费延迟取链仍走取链接口但不扣预算） */
  unlockCost?: number;
  /** 未取链前的目标网盘品牌提示，供多盘策略在扣分前完成盘型路由与硬空间门禁 */
  driveBrandHint?: ResourceType;
  /** 直出或已解锁后的真实网盘 URL；未解锁时为 "" */
  url?: string;
  /** 提取码（如有，供拼接或透传 executor） */
  password?: string;
  /** 可选文件体积字节数，供多盘空间预检 */
  sizeBytes?: number;
}

/** HDHive 账号配置 */
export interface HdhiveConfig {
  enabled: boolean;
  authMode: HdhiveAuthMode;
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  apiKey: string;
  oauthBrokerUrl: string;
  oauthBrokerSecret: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: string | null;
}

/** 聚影（JuYing）账号配置 */
export interface JuyingConfig {
  enabled: boolean;
  baseUrl: string;
  username: string;
  password: string;
}

/** SeedHub 公开资源站配置（波次 6：直连优先 + 云端过盾服务兜底） */
export interface SeedhubConfig {
  enabled: boolean;
  baseUrl: string;
  resultLimit: number;
  timeoutSeconds: number;
}

/** HDHaven 社区资源站配置（波次 6：Turnstile 云端求解登录 + 按需解锁 + 签到） */
export interface HdhavenConfig {
  enabled: boolean;
  baseUrl: string;
  username: string;
  password: string;
  magnetEnabled: boolean;
  resultLimit: number;
  timeoutSeconds: number;
}

/** Dian115 门户配置（波次 6：原生 P-256 ECDSA 证明 + Turnstile 云端求解 + 按需解锁 + 签到） */
export interface Dian115Config {
  enabled: boolean;
  baseUrl: string;
  email: string;
  password: string;
  resultLimit: number;
  timeoutSeconds: number;
}

/** 片库（Pianku）配置（波次 6：Turnstile 门控 + SSE 流解析 + 跳转直链） */
export interface PiankuConfig {
  enabled: boolean;
  baseUrl: string;
  resultLimit: number;
  timeoutSeconds: number;
}

/** 蜗牛（Woniu）配置（波次 6：账号登录 + 频控保护 + 签到） */
export interface WoniuConfig {
  enabled: boolean;
  baseUrl: string;
  username: string;
  password: string;
  resultLimit: number;
  timeoutSeconds: number;
}

export const DEFAULT_SEEDHUB_BASE_URL = "https://www.seedhub.cc";
export const DEFAULT_HDHAVEN_BASE_URL = "https://hdhaven.com";
export const DEFAULT_DIAN115_BASE_URL = "https://m.dian115.com";
export const DEFAULT_PIANKU_BASE_URL = "https://4k.pianku.online";
export const DEFAULT_WONIU_BASE_URL = "https://www.wn4k.com";

/** 社区按需积分预算配置（account_settings 键 community_unlock_budget_json） */
export interface CommunityUnlockBudgetConfig {
  /** 默认 false：绝不在未授权时自动扣除社区积分 */
  autoUnlockEnabled: boolean;
  /** 单次解锁最高允许消耗积分（默认 10，>=0 整数；0 且开启自动解锁时仅允许免费延迟取链） */
  maxCostPerItem: number;
  /** 单作品累计最高允许消耗积分（默认 20，>=0 整数） */
  maxCostPerTitle: number;
}

export const DEFAULT_COMMUNITY_UNLOCK_BUDGET: CommunityUnlockBudgetConfig = {
  autoUnlockEnabled: false,
  maxCostPerItem: 10,
  maxCostPerTitle: 20,
};

export const DEFAULT_HDHIVE_BASE_URL = "https://hdhive.com";

export const HDHIVE_OFFICIAL_HOSTS = [
  "hdhive.com",
  "www.hdhive.com",
  "re0.me",
  "www.re0.me",
] as const;

const VALID_COMMUNITY_SOURCES = new Set<CommunitySourceId>([
  "hdhive",
  "juying",
  "hdhaven",
  "dian115",
]);

const VALID_RESOURCE_TYPES = new Set<ResourceType>([
  "115",
  "magnet",
  "manual",
  "quark",
  "uc",
  "tianyi",
  "123",
  "guangya",
]);

const OFFICIAL_HDHIVE_HOST_SET = new Set<string>(HDHIVE_OFFICIAL_HOSTS);

function normalizeHostForCheck(hostname: string): string {
  const lower = hostname.trim().toLowerCase();
  if (lower.startsWith("[") && lower.endsWith("]")) {
    return lower.slice(1, -1);
  }
  return lower;
}

function isLoopbackHost(host: string): boolean {
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1"
  );
}

function isForbiddenSsrfHost(host: string): boolean {
  if (!host) {
    return true;
  }
  // 拒绝通配零地址
  if (
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::0" ||
    host === "0:0:0:0:0:0:0:0"
  ) {
    return true;
  }
  // 拒绝 IPv4 链路本地与云元数据网段 169.254.0.0/16
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) {
    return true;
  }
  // 拒绝 IPv6 链路本地网段 fe80::/10（首 10 bit 为 1111 1110 10xx -> fe80..febf）
  if (/^fe[89ab][0-9a-f](:|$)/i.test(host)) {
    return true;
  }
  // 拒绝 IPv4-mapped IPv6 中的 0.0.0.0 或 169.254.0.0/16（如 ::ffff:169.254.169.254 或 ::ffff:a9fe:a9fe）
  if (
    host.startsWith("::ffff:") &&
    (/^::ffff:169\.254\./.test(host) ||
      /^::ffff:a9fe:/i.test(host) ||
      host === "::ffff:0.0.0.0" ||
      host === "::ffff:0:0")
  ) {
    return true;
  }
  return false;
}

function validateSecureHttpUrl(
  raw: string,
  options: {
    label: string;
    requireOriginOnly?: boolean;
    officialHttpsOnlyHosts?: ReadonlySet<string>;
  },
): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${options.label}不能为空`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${options.label}格式无效，请提供合法的 https:// 或本地测试 http:// 地址`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${options.label}仅支持 https:// 或本地测试 http:// 协议`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`${options.label}禁止包含用户名或密码信息`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(`${options.label}不允许携带查询参数或锚点片段`);
  }
  if (options.requireOriginOnly && parsed.pathname !== "" && parsed.pathname !== "/") {
    throw new Error(`${options.label}仅允许填写根源地址，不能包含子路径`);
  }

  const host = normalizeHostForCheck(parsed.hostname);
  if (isForbiddenSsrfHost(host)) {
    throw new Error(`${options.label}指向受限内网或链路本地地址，已被安全策略拦截`);
  }

  if (options.officialHttpsOnlyHosts?.has(host) && parsed.protocol !== "https:") {
    throw new Error(`${options.label}使用官方站点时必须启用 https://`);
  }

  if (parsed.protocol === "http:" && !isLoopbackHost(host)) {
    throw new Error(`${options.label}仅允许 localhost、127.0.0.1 或 ::1 使用 http://，其余站点必须使用 https://`);
  }

  if (parsed.pathname === "/" || parsed.pathname === "") {
    return parsed.origin;
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

/**
 * 校验并标准化 HDHive 站点地址。
 * 留空时回退官方默认地址 https://hdhive.com。
 */
export function validateHdhiveBaseUrl(raw?: string | null): string {
  const candidate = (raw ?? "").trim() || DEFAULT_HDHIVE_BASE_URL;
  return validateSecureHttpUrl(candidate, {
    label: "HDHive 服务地址",
    requireOriginOnly: true,
    officialHttpsOnlyHosts: OFFICIAL_HDHIVE_HOST_SET,
  });
}

/**
 * 校验并标准化 HDHive OAuth Broker 中转地址。
 */
export function validateHdhiveOAuthBrokerUrl(raw: string): string {
  return validateSecureHttpUrl(raw, {
    label: "HDHive OAuth Broker 地址",
    requireOriginOnly: false,
    officialHttpsOnlyHosts: OFFICIAL_HDHIVE_HOST_SET,
  });
}

/**
 * 校验并标准化聚影（JuYing）服务地址。
 */
export function validateJuyingBaseUrl(raw: string): string {
  return validateSecureHttpUrl(raw, {
    label: "聚影服务地址",
    requireOriginOnly: false,
  });
}

export function validateSeedhubBaseUrl(raw?: string | null): string {
  return validateSecureHttpUrl((raw ?? "").trim() || DEFAULT_SEEDHUB_BASE_URL, {
    label: "SeedHub 服务地址",
    requireOriginOnly: false,
  });
}

export function validateHdhavenBaseUrl(raw?: string | null): string {
  return validateSecureHttpUrl((raw ?? "").trim() || DEFAULT_HDHAVEN_BASE_URL, {
    label: "HDHaven 服务地址",
    requireOriginOnly: true,
  });
}

export function validateDian115BaseUrl(raw?: string | null): string {
  return validateSecureHttpUrl((raw ?? "").trim() || DEFAULT_DIAN115_BASE_URL, {
    label: "Dian115 服务地址",
    requireOriginOnly: false,
  });
}

export function validatePiankuBaseUrl(raw?: string | null): string {
  return validateSecureHttpUrl((raw ?? "").trim() || DEFAULT_PIANKU_BASE_URL, {
    label: "片库服务地址",
    requireOriginOnly: false,
  });
}

export function validateWoniuBaseUrl(raw?: string | null): string {
  return validateSecureHttpUrl((raw ?? "").trim() || DEFAULT_WONIU_BASE_URL, {
    label: "蜗牛服务地址",
    requireOriginOnly: false,
  });
}

function normalizeNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  const intVal = Math.trunc(value);
  return intVal >= 0 ? intVal : fallback;
}

/**
 * 规范化社区积分预算配置，确保缺失字段回退到安全默认值（默认关闭自动扣分）。
 */
export function normalizeCommunityUnlockBudget(
  raw: Partial<CommunityUnlockBudgetConfig> | null | undefined,
): CommunityUnlockBudgetConfig {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_COMMUNITY_UNLOCK_BUDGET };
  }
  return {
    autoUnlockEnabled:
      typeof raw.autoUnlockEnabled === "boolean"
        ? raw.autoUnlockEnabled
        : DEFAULT_COMMUNITY_UNLOCK_BUDGET.autoUnlockEnabled,
    maxCostPerItem: normalizeNonNegativeInt(
      raw.maxCostPerItem,
      DEFAULT_COMMUNITY_UNLOCK_BUDGET.maxCostPerItem,
    ),
    maxCostPerTitle: normalizeNonNegativeInt(
      raw.maxCostPerTitle,
      DEFAULT_COMMUNITY_UNLOCK_BUDGET.maxCostPerTitle,
    ),
  };
}

/**
 * 从 account_settings 的 JSON 字符串解析社区积分预算配置。
 */
export function parseCommunityUnlockBudgetSetting(
  raw: string | null | undefined,
): CommunityUnlockBudgetConfig {
  if (!raw || !raw.trim()) {
    return { ...DEFAULT_COMMUNITY_UNLOCK_BUDGET };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<CommunityUnlockBudgetConfig> | null;
    return normalizeCommunityUnlockBudget(parsed);
  } catch {
    return { ...DEFAULT_COMMUNITY_UNLOCK_BUDGET };
  }
}

export function isCommunitySourceId(value: unknown): value is CommunitySourceId {
  return typeof value === "string" && VALID_COMMUNITY_SOURCES.has(value as CommunitySourceId);
}

/**
 * 安全提取候选上的社区延迟取链载荷；若既无合法 communitySource 又非延迟解锁候选，返回 null。
 */
export function readCommunityCandidatePayload(
  payload: Record<string, unknown> | undefined | null,
): CommunityCandidatePayload | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const rawSource = payload["communitySource"];
  const communitySource = isCommunitySourceId(rawSource) ? rawSource : undefined;
  const requiresUnlock = payload["requiresUnlock"] === true;
  if (!communitySource && !requiresUnlock) {
    return null;
  }

  const rawSlug = payload["communitySlug"];
  const communitySlug =
    typeof rawSlug === "string" && rawSlug.trim() ? rawSlug.trim() : undefined;

  const rawUnlockRef = payload["unlockRef"];
  const unlockRef =
    typeof rawUnlockRef === "string" && rawUnlockRef.trim()
      ? rawUnlockRef.trim()
      : undefined;

  const rawCost = payload["unlockCost"];
  const unlockCost =
    typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0
      ? Math.trunc(rawCost)
      : undefined;

  const rawBrand = payload["driveBrandHint"];
  const driveBrandHint =
    typeof rawBrand === "string" && VALID_RESOURCE_TYPES.has(rawBrand as ResourceType)
      ? (rawBrand as ResourceType)
      : undefined;

  const rawUrl = payload["url"];
  const url = typeof rawUrl === "string" ? rawUrl.trim() : undefined;

  const rawPassword = payload["password"];
  const password =
    typeof rawPassword === "string" && rawPassword.trim()
      ? rawPassword.trim()
      : undefined;

  const rawSize = payload["sizeBytes"];
  const sizeBytes =
    typeof rawSize === "number" && Number.isFinite(rawSize) && rawSize >= 0
      ? rawSize
      : undefined;

  return {
    ...(communitySource ? { communitySource } : {}),
    ...(communitySlug ? { communitySlug } : {}),
    ...(unlockRef ? { unlockRef } : {}),
    ...(requiresUnlock ? { requiresUnlock: true } : {}),
    ...(unlockCost !== undefined ? { unlockCost } : {}),
    ...(driveBrandHint ? { driveBrandHint } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(password ? { password } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
}

/**
 * 判断候选是否需要经过 candidate-resolver.ts 执行远端取链或积分解锁。
 */
export function isDeferredUnlockCandidate(
  payload: Record<string, unknown> | undefined | null,
): boolean {
  if (!payload || typeof payload !== "object") {
    return false;
  }
  return payload["requiresUnlock"] === true;
}

/**
 * 规范化社区作品积分累计账本键。
 */
export function buildCommunityTitleKey(
  mediaType: MediaType | string | null | undefined,
  tmdbId: number | null | undefined,
  fallbackTitle?: string,
): string {
  if (typeof tmdbId === "number" && Number.isFinite(tmdbId) && tmdbId > 0) {
    const normalizedType =
      mediaType === "movie" || mediaType === "tv" || mediaType === "anime"
        ? mediaType
        : "unknown";
    return `${normalizedType}:${Math.trunc(tmdbId)}`;
  }
  const normalizedFallback = (fallbackTitle ?? "").trim().toLowerCase();
  return normalizedFallback ? `title:${normalizedFallback}` : "";
}
