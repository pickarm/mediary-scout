/**
 * 云端过盾与人机验证服务网关 —— 纯类型与纯函数模块。
 *
 * 严格前后端边界：
 * 本文件严禁导入 pg、任何 node:* 模块或 AI SDK，
 * 以便 Next.js 客户端组件安全复用（导出为 @media-track/workflow/cloud-solver-config）。
 */

export type TurnstileSolverMode =
  | "auto"
  | "sync_gateway"
  | "capsolver"
  | "yescaptcha"
  | "twocaptcha"
  | "manual_token";

export type PageSolverMode = "flaresolverr" | "browserless" | "custom_http";

export const TURNSTILE_SOLVER_MODES: readonly TurnstileSolverMode[] = [
  "auto",
  "sync_gateway",
  "capsolver",
  "yescaptcha",
  "twocaptcha",
  "manual_token",
] as const;

export const PAGE_SOLVER_MODES: readonly PageSolverMode[] = [
  "flaresolverr",
  "browserless",
  "custom_http",
] as const;

export interface CloudSolverConfig {
  /** 是否启用 Turnstile / 人机验证求解服务 */
  turnstileEnabled: boolean;
  /** 人机验证模式：自动探测 / 同步网关 / CapSolver / YesCaptcha / 2Captcha / 手动令牌 */
  turnstileMode: TurnstileSolverMode;
  /** 人机验证服务根地址（如 https://api.capsolver.com 或自建 http://turnstile:8000） */
  turnstileEndpoint: string;
  /** 人机验证服务 API Key / Client Key */
  turnstileApiKey: string;
  /** 可选自定义 task.type（留空时按模式选用 AntiTurnstileTaskProxyLess / TurnstileTaskProxyless） */
  turnstileTaskType: string;
  /** 可选手动预置的 Cloudflare Turnstile 令牌 */
  manualTurnstileToken: string;
  /** 是否启用外部云浏览器 / 页面过盾服务 */
  pageSolverEnabled: boolean;
  /** 页面过盾模式：FlareSolverr/Byparr / Browserless / 自定义 HTTP 抓取服务 */
  pageSolverMode: PageSolverMode;
  /** 页面过盾服务根地址（如 http://flaresolverr:8191 或 https://chrome.browserless.io） */
  pageSolverEndpoint: string;
  /** 页面过盾服务 API Token（Browserless / 自定义网关使用） */
  pageSolverApiKey: string;
  /** 可选透传给 FlareSolverr/Byparr 的代理地址 */
  pageSolverProxy: string;
  /** 可选手动预配的 cf_clearance 或站点 Cookie 字符串 */
  cfClearanceCookie: string;
  /** 与 cf_clearance 配套的 User-Agent */
  cfUserAgent: string;
  /** 单次云端求解超时秒数（15..120，默认 60） */
  timeoutSeconds: number;
}

export const DEFAULT_CLOUD_SOLVER_CONFIG: CloudSolverConfig = {
  turnstileEnabled: false,
  turnstileMode: "auto",
  turnstileEndpoint: "",
  turnstileApiKey: "",
  turnstileTaskType: "",
  manualTurnstileToken: "",
  pageSolverEnabled: false,
  pageSolverMode: "flaresolverr",
  pageSolverEndpoint: "",
  pageSolverApiKey: "",
  pageSolverProxy: "",
  cfClearanceCookie: "",
  cfUserAgent: "",
  timeoutSeconds: 60,
};

export interface CloudSolverCookie {
  name: string;
  value: string;
  domain?: string;
}

export interface CloudPageSolveResult {
  html: string;
  cookies: CloudSolverCookie[];
  userAgent: string;
  status?: number;
}

export interface CloudSolverProbeResult {
  ok: boolean;
  target: "turnstile" | "page";
  mode: string;
  detectedFlavor?: string;
  message: string;
}

const CHALLENGE_STRONG_MARKERS = [
  "cf-chl-",
  "challenges.cloudflare.com",
  "cf-browser-verification",
  "enable javascript and cookies",
  "<title>just a moment",
  "verify you are human",
  "checking your browser",
] as const;

const CHALLENGE_WEAK_MARKERS = ["cdn-cgi/challenge-platform"] as const;

const CHALLENGE_BLOCK_MARKERS = [
  "cloudflare",
  "attention required",
  "error 1020",
  "ray id:",
  "access denied",
] as const;

const TURNSTILE_MODE_SET = new Set<string>(TURNSTILE_SOLVER_MODES);
const PAGE_MODE_SET = new Set<string>(PAGE_SOLVER_MODES);

function normalizeHostForCheck(hostname: string): string {
  const lower = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (lower.startsWith("[") && lower.endsWith("]")) {
    return lower.slice(1, -1);
  }
  return lower;
}

function isForbiddenSsrfHost(host: string): boolean {
  if (!host) return true;
  if (
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::0" ||
    host === "0:0:0:0:0:0:0:0"
  ) {
    return true;
  }
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) {
    return true;
  }
  if (/^fe[89ab][0-9a-f](:|$)/i.test(host)) {
    return true;
  }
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

/**
 * 校验外部云端过盾/人机验证服务地址：
 * 允许 https:// 与自建/容器/内网 http://（如 http://flaresolverr:8191、http://browserless:3000），
 * 拦截通配零地址、云元数据链路本地地址（169.254.0.0/16、fe80::/10）及内嵌账密的 URL。
 */
export function validateCloudServiceUrl(raw: string, label = "云端服务地址"): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${label}不能为空`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label}格式无效，请提供合法的 http:// 或 https:// 地址`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label}仅支持 http:// 或 https:// 协议`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`${label}禁止包含用户名或密码信息`);
  }
  if (parsed.hash !== "") {
    throw new Error(`${label}不允许携带锚点片段`);
  }
  const host = normalizeHostForCheck(parsed.hostname);
  if (isForbiddenSsrfHost(host)) {
    throw new Error(`${label}指向受限通配或云元数据地址，已被安全策略拦截`);
  }
  const path = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${path}`;
}

export function normalizeTurnstileSolverMode(raw: unknown): TurnstileSolverMode {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return TURNSTILE_MODE_SET.has(value) ? (value as TurnstileSolverMode) : "auto";
}

export function normalizePageSolverMode(raw: unknown): PageSolverMode {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return PAGE_MODE_SET.has(value) ? (value as PageSolverMode) : "flaresolverr";
}

export function normalizeCloudSolverConfig(
  raw: Partial<CloudSolverConfig> | Record<string, unknown> | null | undefined,
): CloudSolverConfig {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_CLOUD_SOLVER_CONFIG };
  }
  const rec = raw as Record<string, unknown>;
  const rawTimeout =
    typeof rec["timeoutSeconds"] === "number" && Number.isFinite(rec["timeoutSeconds"])
      ? Math.trunc(rec["timeoutSeconds"])
      : DEFAULT_CLOUD_SOLVER_CONFIG.timeoutSeconds;
  const timeoutSeconds = Math.max(15, Math.min(120, rawTimeout));
  const str = (key: string): string =>
    typeof rec[key] === "string" ? (rec[key] as string).trim() : "";

  return {
    turnstileEnabled: Boolean(rec["turnstileEnabled"]),
    turnstileMode: normalizeTurnstileSolverMode(rec["turnstileMode"]),
    turnstileEndpoint: str("turnstileEndpoint"),
    turnstileApiKey: str("turnstileApiKey"),
    turnstileTaskType: str("turnstileTaskType"),
    manualTurnstileToken: str("manualTurnstileToken"),
    pageSolverEnabled: Boolean(rec["pageSolverEnabled"]),
    pageSolverMode: normalizePageSolverMode(rec["pageSolverMode"]),
    pageSolverEndpoint: str("pageSolverEndpoint"),
    pageSolverApiKey: str("pageSolverApiKey"),
    pageSolverProxy: str("pageSolverProxy"),
    cfClearanceCookie: str("cfClearanceCookie"),
    cfUserAgent: str("cfUserAgent"),
    timeoutSeconds,
  };
}

export function defaultTurnstileTaskType(mode: TurnstileSolverMode): string {
  if (mode === "capsolver") return "AntiTurnstileTaskProxyLess";
  return "TurnstileTaskProxyless";
}

export function defaultTurnstileEndpoint(mode: TurnstileSolverMode): string {
  switch (mode) {
    case "capsolver":
      return "https://api.capsolver.com";
    case "yescaptcha":
      return "https://api.yescaptcha.com";
    case "twocaptcha":
      return "https://api.2captcha.com";
    default:
      return "";
  }
}

/**
 * 判定 HTTP 响应是否命中 Cloudflare 质询拦截页。
 * 有效 JSON 业务响应直接放行，避免误判。
 */
export function isCloudflareChallenge(
  text = "",
  statusCode = 200,
  headers?: Record<string, string | null | undefined> | null,
): boolean {
  const normalizedHeaders: Record<string, string> = {};
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      if (v !== null && v !== undefined) {
        normalizedHeaders[k.toLowerCase()] = String(v).toLowerCase();
      }
    }
  }
  if (normalizedHeaders["cf-mitigated"] === "challenge") {
    return true;
  }
  const lowered = String(text ?? "").toLowerCase();
  if (CHALLENGE_STRONG_MARKERS.some((marker) => lowered.includes(marker))) {
    return true;
  }
  const contentType = normalizedHeaders["content-type"] ?? "";
  const stripped = lowered.trim();
  if (contentType.includes("json") || (stripped.startsWith("{") && stripped.endsWith("}"))) {
    return false;
  }
  if (
    (statusCode === 403 || statusCode === 503) &&
    CHALLENGE_WEAK_MARKERS.some((marker) => lowered.includes(marker))
  ) {
    return true;
  }
  const server = normalizedHeaders["server"] ?? "";
  return (
    (statusCode === 403 || statusCode === 503) &&
    server.includes("cloudflare") &&
    CHALLENGE_BLOCK_MARKERS.some((marker) => lowered.includes(marker))
  );
}

/**
 * 脱敏云端过盾与人机验证错误文本，绝不回显密钥、令牌、Cookie 或 Bearer 值。
 */
export function sanitizeCloudSolverError(
  raw: string,
  secrets: readonly (string | null | undefined)[] = [],
  maxLength = 280,
): string {
  let out = String(raw ?? "");
  for (const secret of secrets) {
    const clean = typeof secret === "string" ? secret.trim() : "";
    if (clean.length < 3) continue;
    out = out.split(clean).join("[已脱敏]");
    const encoded = encodeURIComponent(clean);
    if (encoded !== clean && encoded.length >= 4) {
      out = out.split(encoded).join("[已脱敏]");
    }
  }
  out = out.replace(
    /((?:^|[?&;\s"'])(?:authorization)\s*[=:]\s*bearer\s+)([^&#\s"',;)}\]]+)/gi,
    "$1[已脱敏]",
  );
  out = out.replace(
    /((?:^|[?&;\s"'])(?:api_?key|clientkey|x-api-key|token|key|cf_clearance|cookie|password|secret)\s*[=:]\s*)([^&#\s"',;)}\]]+)/gi,
    "$1[已脱敏]",
  );
  out = out.replace(/\s+/g, " ").trim();
  if (out.length <= maxLength) {
    return out;
  }
  return `${out.slice(0, Math.max(1, maxLength - 6))}…(已截断)`;
}

/**
 * 把预配的 Cookie 字符串或 FlareSolverr 返回的 Cookie 数组合并为 Cookie Header 值。
 */
export function buildCookieHeaderForHost(
  cookies: readonly CloudSolverCookie[],
  targetUrl: string,
): string {
  let host = "";
  try {
    host = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    host = "";
  }
  const parts: string[] = [];
  for (const cookie of cookies) {
    const name = cookie.name.trim();
    if (!name) continue;
    const domain = (cookie.domain ?? "").trim().replace(/^\./, "").toLowerCase();
    if (domain && host && host !== domain && !host.endsWith(`.${domain}`)) {
      continue;
    }
    parts.push(`${name}=${cookie.value}`);
  }
  return parts.join("; ");
}
