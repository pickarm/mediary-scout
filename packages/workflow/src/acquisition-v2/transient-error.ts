/**
 * Conservative classifier: TRUE only for clear connectivity/transport failures
 * (DNS, TLS, socket, timeout, fetch-layer). Everything else — "no coverage",
 * validation, agent give-up, 404/model-not-found — is FALSE so it terminates as
 * `failed` and is NOT auto-requeued (we never re-spam the queue for a genuine
 * no-resource result, and a retired model stays retired no matter how many
 * times we retry). Recurses through the `cause` chain (AI SDK / fetch wrap the
 * real error).
 *
 * HTTP-level backpressure (429 rate limit / 5xx service fluctuation — the
 * free-pool Kilo spikes) is a SEPARATE, opt-in layer (Copilot r5 M): it only
 * runs when the caller passes `opts.httpStatusClassified === true`. That
 * recovery strategy belongs to the factory free preset's LLM failures — BYO
 * users and non-LLM (drive/search-source) failures keep the conservative
 * connection-class classification, so their behavior is unchanged (spec:
 * 已配置 DB/env 用户行为不变). The worker gates the flag on
 * isFreeLlmPreset(llmConfig) × isLlm*Error(error) — see handleWorkflowRunFailure.
 */
const TRANSIENT_PATTERNS = [
  "econnreset",
  "etimedout",
  "econnrefused",
  "enotfound",
  "eai_again",
  "epipe",
  "socket disconnected",
  "socket hang up",
  "fetch failed",
  "network socket",
  "cannot connect to api",
  "secure tls connection",
  "timeout",
  "network error",
];

// ---- 系统资源 / CPU 过载（全用户含 BYO 模型通用 5 级退避排队）----
// 线上真实报错示例："Failed after 3 attempts. Last error: system cpu overloaded
// (current: 99.6%, threshold: 90%)"。这类错误不属于「无资源」或「模型已下架」，
// 无论是否传 httpStatusClassified、无论是否免费预设，都应放通自动退避重排。
const RESOURCE_OVERLOAD_PHRASES = [
  "system cpu overloaded",
  "cpu overloaded",
  "cpu overload",
  "memory overloaded",
  "memory overload",
  "resource exhausted",
  "resource_exhausted",
  "server overloaded",
  "service overloaded",
  "temporarily overloaded",
  "upstream overloaded",
  "model overloaded",
  "api overloaded",
  "server too busy",
  "system too busy",
  "service too busy",
  "system is busy",
  "server is busy",
  "service is busy",
  "worker busy",
  "system busy",
  "load shedding",
  "capacity exceeded",
];

const RESOURCE_OVERLOAD_REGEXES: RegExp[] = [
  /\boverloaded\b/,
  /\bhigh load\b/,
  /\btoo busy\b/,
  /\b529\b/,
];

// 明确属于网盘/存储/空间容量而非系统/计算过载的报错上下文，避免把容量已满等错误
// 误送入 67 分钟的 5 级过载退避队列。
const STORAGE_CAPACITY_EXCLUSION_RE =
  /(?:storage|disk|drive|space|quota|bucket|volume|upload|download|网盘|存储|空间|配额).{0,24}capacity exceeded|capacity exceeded.{0,24}(?:storage|disk|drive|space|quota|bucket|volume|网盘|存储|空间|配额)|(?:pan115|quark|guangya|tianyi|pan123|uc)[_-].*capacity exceeded/;

// 明确永久性 HTTP 状态码：即使消息含过载表述也绝不自动重排。
const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 501]);

// ---- HTTP 限流 / 服务端波动（免费池 Kilo 高峰 429/5xx，2026-10）----
//
// 免费池专属恢复策略（spec）：只随 opts.httpStatusClassified 显式开启，缺省
// 不生效 —— BYO 模型、网盘/搜索源等非 LLM 的 429/5xx 维持既有保守连接类
// 分类，不进 1/5/15 分钟退避重排。
//
// 保守性论证：messageOf 只看 error 对象的 name+message（或裸抛的 string），
// 分类输入是传输层抛出的错误，不是候选标题/剧情简介那类业务文本 —— 候选
// 内容活在 tool result 和 DB 字段里，不会被 isTransientAcquisitionError 拿来
// 匹配。这些 token（"429"/"too many requests"/"rate limit"）是 HTTP 状态码
// 及其标准短语，只出现在 LLM/HTTP 传输层的报错消息中。残剩的误报面（业务
// 错误文本碰巧带独立的三位 5xx token，如「第 503 集」）代价有界：多吃最多
// 3 次 1/5/15min 退避重排后仍会终止失败，不会把失败藏成永久重试。
//
// 5xx 的 message 侧不走这里的子串枚举，由下面的词边界正则统一提取（见
// messageHasTransient5xx）。
const HTTP_STATUS_TEXT_PATTERNS = [
  "429",
  "too many requests",
  "rate limit",
];

// 5xx 的 message 侧：提取「独立的三位 5xx token」（两侧词边界），501 同样
// 排除（与数值分支同一刀口）。替换掉原来枚举的 "500"/"502"/"503"/"504" 四个
// 子串 —— Cloudflare 网关常见的 520/521/522/523/524 对那份枚举不可见，message
// 只带 "HTTP 520" 的错误就不退避了。词边界保证 "fileId 50345"/"任务 5030 号"
// 这类长数字不误伤；业务文本里恰好独立的「503」（如「第 503 集」）仍会命中
// —— 维持既有「有界代价 ≤3 次退避」的论证，不为此加码。
const TRANSIENT_5XX_TOKEN = /\b5\d{2}\b/g;

function messageHasTransient5xx(message: string): boolean {
  const tokens = message.match(TRANSIENT_5XX_TOKEN);
  return tokens !== null && tokens.some((token) => token !== "501");
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name} ${error.message}`.toLowerCase();
  }
  if (typeof error === "string") {
    return error.toLowerCase();
  }
  return "";
}

/**
 * 提取错误节点上携带的 HTTP 状态码：兼容 `statusCode`、`responseStatus` 与标准
 * Fetch/HTTP 封装的 `status` 字段（按此优先级读取，只认有限数值）。无则 null。
 *
 * 共享给两处按状态码分类的判定器 —— 本文件的退避闸门和 agent-error.ts 的
 * 免费档 headline 桶 —— 保证口径不漂移。
 */
export function extractHttpStatus(error: unknown): number | null {
  if (error === null || typeof error !== "object") {
    return null;
  }
  const { statusCode, responseStatus, status } = error as {
    statusCode?: unknown;
    responseStatus?: unknown;
    status?: unknown;
  };
  if (typeof statusCode === "number" && Number.isFinite(statusCode)) {
    return statusCode;
  }
  if (typeof responseStatus === "number" && Number.isFinite(responseStatus)) {
    return responseStatus;
  }
  if (typeof status === "number" && Number.isFinite(status)) {
    return status;
  }
  return null;
}

/**
 * 数值判定比文本扫描稳：AI SDK 的 APICallError 把状态码放在数值字段上，
 * message 可能完全不含数字（如 `{statusCode: 503, message: "Request failed"}`）
 * —— 只扫文本就漏退避。只认 429 与 5xx（4xx 里只有 429 是「等一下再试」，
 * 404/401 重试也不会好）；501 刻意排除 —— Not Implemented 是服务端配置/实现
 * 问题，重试大概率原样再犯，不属于「等高峰过去就好」的波动（数值与文本两侧
 * 同一刀口，同一个 501 不会因为长在不同字段上就命运不同）。数值相等不会像
 * 子串那样被业务文本（「第 503 集」）误触发。
 */
function isTransientHttpStatus(code: number | null): boolean {
  return code !== null && (code === 429 || (code >= 500 && code <= 599 && code !== 501));
}

/** 一个 cause 链节点上是否带瞬时的 HTTP 状态码字段（APICallError.statusCode /
 *  fetch 封装的 responseStatus）。 */
function carriesTransientHttpStatus(error: unknown): boolean {
  return isTransientHttpStatus(extractHttpStatus(error));
}

/**
 * 单个 cause 链节点是否命中「HTTP 状态类」形态 —— 即门控（httpStatusClassified）
 * 开启后 isTransientAcquisitionError 在该节点上追加判定的全部状态特征：
 * 数值 statusCode/responseStatus 为瞬时状态（429/5xx、501 排除），或 message
 * 带 429/"too many requests"/"rate limit" 文本，或含独立三位 5xx token。
 *
 * 导出给 agent-error.ts 的 isLlmHttpStatusError（免费档退避门控，Copilot r6 M）
 * 复用：门控识别的形态必须与被门控的能力同源 —— 单一来源，不再抄第二份
 * 正则（此前门控分类器比被门控能力窄，message-only 的 "…status code 429" /
 * "HTTP 520" 过不了门，免费池真 LLM 错直接终止不退避）。
 */
export function nodeCarriesHttpStatusShape(error: unknown): boolean {
  if (carriesTransientHttpStatus(error)) {
    return true;
  }
  const msg = messageOf(error);
  if (HTTP_STATUS_TEXT_PATTERNS.some((pattern) => msg.includes(pattern))) {
    return true;
  }
  return messageHasTransient5xx(msg);
}

/** 分层门控的开关（Copilot r5 M）：`httpStatusClassified` 缺省 false 时只认
 *  旧的连接类 pattern（BYO / 非 LLM 失败的既有行为）；true 时才追加 HTTP
 *  状态类判定（文本 token + 5xx 词边界正则 + 数值 statusCode/responseStatus）。
 *  调用侧（worker 失败处理）只在「免费预设 × LLM 类错误」时传 true。 */
export interface TransientClassificationOptions {
  httpStatusClassified?: boolean;
}

function resolveOuterHttpStatusOutcome(
  error: unknown,
  depth = 0,
): "transient" | "permanent" | "none" {
  if (error === null || error === undefined || depth > 5) {
    return "none";
  }
  const status = extractHttpStatus(error);
  if (status !== null) {
    if (PERMANENT_HTTP_STATUSES.has(status)) {
      return "permanent";
    }
    if (isTransientHttpStatus(status)) {
      return "transient";
    }
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined ? "none" : resolveOuterHttpStatusOutcome(cause, depth + 1);
}

function matchesResourceOverloadMessage(msg: string): boolean {
  if (!msg) {
    return false;
  }
  const hasExplicitOverload =
    RESOURCE_OVERLOAD_PHRASES.some((phrase) =>
      phrase === "capacity exceeded"
        ? msg.includes(phrase) && !STORAGE_CAPACITY_EXCLUSION_RE.test(msg)
        : msg.includes(phrase),
    ) || RESOURCE_OVERLOAD_REGEXES.some((re) => re.test(msg));
  return hasExplicitOverload;
}

/**
 * 识别系统资源 / CPU 过载类错误（递归检查 cause 链）。
 * 自外向内判定 HTTP 状态码：外层明确携带瞬时码（如 503/529）时优先采信外层，
 * 不被内层子请求的 404 误排；外层未带瞬时码而链上节点携带永久码（400/401/403/404/501）
 * 时一律排除返回 false，避免把配置错误、鉴权失效或资源不存在误判为可重试过载。
 */
export function isResourceOverloadError(error: unknown, depth = 0): boolean {
  if (error === null || error === undefined || depth > 5) {
    return false;
  }
  if (resolveOuterHttpStatusOutcome(error, depth) === "permanent") {
    return false;
  }
  const status = extractHttpStatus(error);
  if (status === 529) {
    return true;
  }
  const msg = messageOf(error);
  if (matchesResourceOverloadMessage(msg)) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined ? false : isResourceOverloadError(cause, depth + 1);
}

export function isTransientAcquisitionError(
  error: unknown,
  depth = 0,
  opts?: TransientClassificationOptions,
): boolean {
  if (error === null || error === undefined || depth > 5) {
    return false;
  }
  // 系统/上游资源过载对全用户生效（不受 httpStatusClassified 门控限制）。
  if (isResourceOverloadError(error, depth)) {
    return true;
  }
  const httpStatusClassified = opts?.httpStatusClassified === true;
  // 门控开启后的状态类判定走 nodeCarriesHttpStatusShape（与 agent-error.ts 的
  // 门控形态判定共用同一实现，口径不漂移）。与连接类 pattern 是纯布尔或，
  // 检查先后不影响结果。
  if (httpStatusClassified && nodeCarriesHttpStatusShape(error)) {
    return true;
  }
  const msg = messageOf(error);
  if (TRANSIENT_PATTERNS.some((pattern) => msg.includes(pattern))) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined
    ? false
    : isTransientAcquisitionError(cause, depth + 1, opts);
}
