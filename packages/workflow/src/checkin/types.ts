/**
 * 网盘与社区自动签到中心纯类型与纯函数模块（导出为 @media-track/workflow/checkin-config）。
 *
 * 严格前后端边界：
 * 本文件严禁导入 pg、任何 node:*（含 node:crypto）或 AI SDK，
 * 以便 Next.js 客户端组件安全复用。
 */

export type CheckinChannelId =
  | "hdhive"
  | "juying"
  | "quark"
  | "hdhaven"
  | "dian115"
  | "woniu"
  | "pan115";

export type SafeAutoCheckinChannelId = Exclude<CheckinChannelId, "pan115">;

export const CHECKIN_CHANNEL_IDS: readonly CheckinChannelId[] = [
  "hdhive",
  "juying",
  "quark",
  "hdhaven",
  "dian115",
  "woniu",
  "pan115",
] as const;

export const SAFE_AUTO_CHECKIN_CHANNEL_IDS: readonly SafeAutoCheckinChannelId[] = [
  "hdhive",
  "juying",
  "quark",
  "hdhaven",
  "dian115",
  "woniu",
] as const;

export type CheckinAutomationPolicy = "safe_auto" | "paused_high_risk";

export type CheckinStatus =
  | "running"
  | "success"
  | "already_checked_in"
  | "failed"
  | "skipped"
  | "manual_confirmed";

export type CheckinTriggerSource = "scheduler" | "manual";

export const DEFAULT_CHECKIN_TIME_ZONE = "Asia/Shanghai";

export const PAN115_CHECKIN_OFFICIAL_URL = "https://115.com/";

export const PAN115_CHECKIN_RISK_REASON =
  "115 枫叶签到因客户端动态签名校验与 405/掉 Cookie 强风控已暂停自动调用，为保护主网盘免遭冻结，请使用下方手动官网外链或等待后续安全方案";

export const CHECKIN_ERROR_MAX_LENGTH = 300;

export interface CheckinScheduleConfig {
  enabled: boolean;
  timeZone: string;
  windowStartHour: number;
  windowEndHour: number;
  channels: {
    hdhive: boolean;
    juying: boolean;
    quark: boolean;
    hdhaven: boolean;
    dian115: boolean;
    woniu: boolean;
    pan115: boolean;
  };
  juyingLuckyEnabled: boolean;
}

export const DEFAULT_CHECKIN_SCHEDULE_CONFIG: CheckinScheduleConfig = {
  enabled: false,
  timeZone: DEFAULT_CHECKIN_TIME_ZONE,
  windowStartHour: 8,
  windowEndHour: 10,
  channels: {
    hdhive: false,
    juying: false,
    quark: false,
    hdhaven: false,
    dian115: false,
    woniu: false,
    pan115: false,
  },
  juyingLuckyEnabled: true,
};

export interface CheckinChannelStaticDescriptor {
  id: CheckinChannelId;
  label: string;
  description: string;
  automationPolicy: CheckinAutomationPolicy;
  riskNotice?: string;
  manualExternalUrl?: string;
}

export const CHECKIN_CHANNEL_DESCRIPTORS: Record<
  CheckinChannelId,
  CheckinChannelStaticDescriptor
> = {
  hdhive: {
    id: "hdhive",
    label: "HDHive 影巢",
    description: "通过 OpenAPI 自动完成每日签到获取积分奖励",
    automationPolicy: "safe_auto",
  },
  juying: {
    id: "juying",
    label: "聚影 JuYing",
    description: "自动执行每日签到，并可选尝试幸运奖池抽取额外积分",
    automationPolicy: "safe_auto",
  },
  quark: {
    id: "quark",
    label: "夸克网盘空间",
    description: "使用独立的抓包成长参数每日领取空间容量奖励，不触碰主网盘 Cookie",
    automationPolicy: "safe_auto",
  },
  hdhaven: {
    id: "hdhaven",
    label: "HDHaven",
    description: "通过外部云端人机验证登录后自动完成每日签到获取积分",
    automationPolicy: "safe_auto",
  },
  dian115: {
    id: "dian115",
    label: "Dian115",
    description: "使用原生 P-256 签名与外部人机验证登录后自动完成每日签到",
    automationPolicy: "safe_auto",
  },
  woniu: {
    id: "woniu",
    label: "蜗牛（Woniu）",
    description: "复用蜗牛登录会话自动完成每日签到获取积分",
    automationPolicy: "safe_auto",
  },
  pan115: {
    id: "pan115",
    label: "115 网盘枫叶",
    description: "受 115 客户端动态签名与强风控保护，仅支持外链手动签到与本地打卡标记",
    automationPolicy: "paused_high_risk",
    riskNotice: PAN115_CHECKIN_RISK_REASON,
    manualExternalUrl: PAN115_CHECKIN_OFFICIAL_URL,
  },
};

export interface CheckinChannelMeta {
  id: CheckinChannelId;
  label: string;
  description: string;
  automationPolicy: CheckinAutomationPolicy;
  enabled: boolean;
  configured: boolean;
  todayStatus: CheckinStatus | null;
  riskNotice?: string;
  manualExternalUrl?: string;
}

export interface CheckinLogRecord {
  id: string;
  accountId: string;
  channel: CheckinChannelId;
  checkinDate: string;
  status: CheckinStatus;
  triggerSource: CheckinTriggerSource;
  rewardSummary: string;
  errorMessage: string | null;
  attemptCount: number;
  details: Record<string, unknown>;
  startedAt: string;
  finishedAt: string | null;
  updatedAt: string;
}

export interface CheckinCalendarDay {
  date: string;
  entries: Record<CheckinChannelId, CheckinLogRecord | null>;
}

export interface CheckinCalendarView {
  days: number;
  timeZone: string;
  todayDate: string;
  channels: CheckinChannelMeta[];
  dates: CheckinCalendarDay[];
  summary: {
    totalSuccessToday: number;
    enabledCount: number;
    streakDaysByChannel: Record<CheckinChannelId, number>;
  };
}

export interface QuarkCheckinParams {
  kps: string;
  sign: string;
  vcode: string;
  fr: string;
}

export type QuarkCheckinParseResult =
  | {
      ok: true;
      kps: string;
      sign: string;
      vcode: string;
      fr?: string;
    }
  | {
      ok: false;
      reason: string;
    };

const VALID_CHANNEL_SET = new Set<CheckinChannelId>(CHECKIN_CHANNEL_IDS);
const VALID_FR_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/;
const FORBIDDEN_PARAM_CHAR_PATTERN = /[\s\x00-\x1f\x7f]/;
const DATE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isCheckinChannelId(value: unknown): value is CheckinChannelId {
  return typeof value === "string" && VALID_CHANNEL_SET.has(value as CheckinChannelId);
}

export function isSafeAutoCheckinChannel(
  channel: CheckinChannelId,
): channel is SafeAutoCheckinChannelId {
  return channel !== "pan115";
}

export function isCheckinSuccessStatus(
  status: CheckinStatus | null | undefined,
): boolean {
  return (
    status === "success" ||
    status === "already_checked_in" ||
    status === "manual_confirmed"
  );
}

/**
 * 校验并归一化 IANA 时区字符串，遇非法值安全回退 "Asia/Shanghai"。
 */
export function normalizeCheckinTimeZone(raw?: string): string {
  const candidate = typeof raw === "string" ? raw.trim() : "";
  if (!candidate) {
    return DEFAULT_CHECKIN_TIME_ZONE;
  }
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: candidate });
    return candidate;
  } catch {
    return DEFAULT_CHECKIN_TIME_ZONE;
  }
}

/**
 * 按指定时区将时间格式化为 YYYY-MM-DD。
 */
export function formatDateKeyInTimeZone(
  dateInput: Date | string | number = new Date(),
  timeZone?: string,
): string {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const safeDate = Number.isFinite(date.getTime()) ? date : new Date();
  const safeTz = normalizeCheckinTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(safeDate);
  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

/**
 * 计算指定时间在目标时区下处于当天的第几分钟（0 ~ 1439）。
 */
export function getMinuteOfDayInTimeZone(
  dateInput: Date | string | number = new Date(),
  timeZone?: string,
): number {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const safeDate = Number.isFinite(date.getTime()) ? date : new Date();
  const safeTz = normalizeCheckinTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: safeTz,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(safeDate);
  const rawHour = Number.parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
  const rawMinute = Number.parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
  const hour = Number.isFinite(rawHour) ? rawHour % 24 : 0;
  const minute = Number.isFinite(rawMinute) ? Math.max(0, Math.min(59, rawMinute)) : 0;
  return hour * 60 + minute;
}

/**
 * 对 YYYY-MM-DD 日期键按 UTC 日历日加减天数，不依赖宿主机本地时区。
 */
export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const match = DATE_KEY_PATTERN.exec(dateKey.trim());
  if (!match) {
    return formatDateKeyInTimeZone(
      Date.now() + deltaDays * 86_400_000,
      DEFAULT_CHECKIN_TIME_ZONE,
    );
  }
  const year = Number.parseInt(match[1] ?? "1970", 10);
  const month = Number.parseInt(match[2] ?? "1", 10);
  const day = Number.parseInt(match[3] ?? "1", 10);
  const utc = new Date(Date.UTC(year, month - 1, day + Math.trunc(deltaDays)));
  const y = String(utc.getUTCFullYear()).padStart(4, "0");
  const m = String(utc.getUTCMonth() + 1).padStart(2, "0");
  const d = String(utc.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function clampWindowHours(
  rawStart: unknown,
  rawEnd: unknown,
): { windowStartHour: number; windowEndHour: number } {
  const startCandidate =
    typeof rawStart === "number" && Number.isFinite(rawStart)
      ? Math.trunc(rawStart)
      : DEFAULT_CHECKIN_SCHEDULE_CONFIG.windowStartHour;
  const windowStartHour = Math.max(0, Math.min(23, startCandidate));

  const endCandidate =
    typeof rawEnd === "number" && Number.isFinite(rawEnd)
      ? Math.trunc(rawEnd)
      : DEFAULT_CHECKIN_SCHEDULE_CONFIG.windowEndHour;
  const clampedEnd = Math.max(1, Math.min(24, endCandidate));
  const windowEndHour =
    clampedEnd > windowStartHour
      ? clampedEnd
      : Math.min(24, Math.max(windowStartHour + 1, windowStartHour + 2));

  return { windowStartHour, windowEndHour };
}

/**
 * 规范化签到调度配置；pan115 恒强制为 false 以遵守风控熔断红线。
 */
export function normalizeCheckinScheduleConfig(
  raw?: Partial<CheckinScheduleConfig> | null,
): CheckinScheduleConfig {
  if (!raw || typeof raw !== "object") {
    return {
      ...DEFAULT_CHECKIN_SCHEDULE_CONFIG,
      channels: { ...DEFAULT_CHECKIN_SCHEDULE_CONFIG.channels },
    };
  }

  const { windowStartHour, windowEndHour } = clampWindowHours(
    raw.windowStartHour,
    raw.windowEndHour,
  );
  const rawChannels =
    raw.channels && typeof raw.channels === "object" ? raw.channels : undefined;

  return {
    enabled:
      typeof raw.enabled === "boolean"
        ? raw.enabled
        : DEFAULT_CHECKIN_SCHEDULE_CONFIG.enabled,
    timeZone: normalizeCheckinTimeZone(raw.timeZone),
    windowStartHour,
    windowEndHour,
    channels: {
      hdhive: typeof rawChannels?.hdhive === "boolean" ? rawChannels.hdhive : false,
      juying: typeof rawChannels?.juying === "boolean" ? rawChannels.juying : false,
      quark: typeof rawChannels?.quark === "boolean" ? rawChannels.quark : false,
      hdhaven: typeof rawChannels?.hdhaven === "boolean" ? rawChannels.hdhaven : false,
      dian115: typeof rawChannels?.dian115 === "boolean" ? rawChannels.dian115 : false,
      woniu: typeof rawChannels?.woniu === "boolean" ? rawChannels.woniu : false,
      // 115 枫叶签到暂停自动化，任何输入均强制关闭
      pan115: false,
    },
    juyingLuckyEnabled:
      typeof raw.juyingLuckyEnabled === "boolean"
        ? raw.juyingLuckyEnabled
        : DEFAULT_CHECKIN_SCHEDULE_CONFIG.juyingLuckyEnabled,
  };
}

export function parseCheckinScheduleSetting(
  raw: string | null | undefined,
): CheckinScheduleConfig {
  if (!raw || !raw.trim()) {
    return normalizeCheckinScheduleConfig(null);
  }
  try {
    const parsed = JSON.parse(raw) as Partial<CheckinScheduleConfig> | null;
    return normalizeCheckinScheduleConfig(parsed);
  } catch {
    return normalizeCheckinScheduleConfig(null);
  }
}

/**
 * 纯 JS 32 位 FNV-1a 确定性哈希（无任何 Node 依赖）。
 */
function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * 计算账号 × 渠道 × 日期在错峰窗口内的确定性目标分钟数。
 * 返回值严格钳制在 [startMinute, endMinute - 1]，windowEndHour = 24 时最大为 1439。
 */
export function computeStaggeredMinuteOfDay(input: {
  accountId: string;
  channel: CheckinChannelId;
  checkinDate: string;
  windowStartHour: number;
  windowEndHour: number;
}): number {
  const { windowStartHour, windowEndHour } = clampWindowHours(
    input.windowStartHour,
    input.windowEndHour,
  );
  const startMinute = windowStartHour * 60;
  const endMinute = windowEndHour * 60;
  const span = Math.max(1, endMinute - startMinute);
  const digest = fnv1a32(`${input.accountId}::${input.channel}::${input.checkinDate}`);
  const offset = digest % span;
  return Math.min(1439, Math.min(endMinute - 1, startMinute + offset));
}

/**
 * 检查字符串是否包含脱敏占位符（禁止覆盖真实凭证）。
 */
export function containsMaskedPlaceholder(value: string | null | undefined): boolean {
  return typeof value === "string" && value.includes("***");
}

/**
 * 解析夸克成长签到抓包输入（支持完整 URL 或裸 query/分号参数串）。
 * 保留 Base64 中的 `+`、`/`、`=`，并严格拒绝空白、控制字符与脱敏占位符。
 */
export function parseQuarkCheckinInput(raw: string): QuarkCheckinParseResult {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return { ok: false, reason: "请输入夸克抓包链接或 kps/sign/vcode 参数串" };
  }
  if (containsMaskedPlaceholder(trimmed)) {
    return { ok: false, reason: "不允许使用脱敏占位符（***）覆盖夸克签到参数" };
  }

  let querySegment = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      return { ok: false, reason: "夸克抓包链接 URL 格式无效，请检查后重新粘贴" };
    }
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      return { ok: false, reason: "夸克抓包链接仅支持 http/https 协议" };
    }
    querySegment = parsedUrl.search.startsWith("?")
      ? parsedUrl.search.slice(1)
      : "";
  } else {
    const qIndex = trimmed.indexOf("?");
    if (qIndex >= 0) {
      querySegment = trimmed.slice(qIndex + 1);
    }
  }

  const hashIndex = querySegment.indexOf("#");
  if (hashIndex >= 0) {
    querySegment = querySegment.slice(0, hashIndex);
  }

  if (!querySegment.trim()) {
    return { ok: false, reason: "未能从输入中提取到查询参数，请确认链接包含 kps、sign 和 vcode" };
  }

  const pairs = querySegment.split(/[&;]/);
  const extracted = new Map<string, string>();
  for (const part of pairs) {
    const segment = part.trim();
    if (!segment) continue;
    const eqIndex = segment.indexOf("=");
    if (eqIndex <= 0) continue;
    const rawKey = segment.slice(0, eqIndex).trim();
    const rawValue = segment.slice(eqIndex + 1).trim();

    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(rawKey).trim();
      // 注意：故意不将 '+' 转为空格，以兼容原始抓包工具直接复制的未编码 Base64 参数
      value = decodeURIComponent(rawValue);
    } catch {
      return { ok: false, reason: `参数 ${rawKey} URL 解码失败，请检查链接是否被截断` };
    }

    if (key) {
      extracted.set(key, value);
    }
  }

  const kps = extracted.get("kps") ?? "";
  const sign = extracted.get("sign") ?? "";
  const vcode = extracted.get("vcode") ?? "";
  const rawFr = extracted.get("fr");

  for (const [name, val] of [
    ["kps", kps],
    ["sign", sign],
    ["vcode", vcode],
  ] as const) {
    if (!val) {
      return { ok: false, reason: `缺少必要参数 ${name}，请确认复制了完整的成长接口请求参数` };
    }
    if (containsMaskedPlaceholder(val)) {
      return { ok: false, reason: `参数 ${name} 包含脱敏占位符（***），请填写原始参数值` };
    }
    if (FORBIDDEN_PARAM_CHAR_PATTERN.test(val)) {
      return { ok: false, reason: `参数 ${name} 包含空白或控制字符，请检查粘贴内容` };
    }
  }

  if (rawFr !== undefined && rawFr !== "") {
    if (containsMaskedPlaceholder(rawFr) || FORBIDDEN_PARAM_CHAR_PATTERN.test(rawFr)) {
      return { ok: false, reason: "夸克参数 fr 包含非法字符" };
    }
    if (!VALID_FR_PATTERN.test(rawFr)) {
      return { ok: false, reason: "夸克参数 fr 格式无效（仅允许 1~32 位字母、数字、下划线或连字符）" };
    }
    return { ok: true, kps, sign, vcode, fr: rawFr };
  }

  return { ok: true, kps, sign, vcode };
}

/**
 * 脱敏展示签到密钥。
 */
export function maskCheckinSecret(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) {
    return null;
  }
  if (trimmed.length <= 4) {
    return "***";
  }
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-4)}`;
}

/**
 * 对签到错误与日志文本执行敏感凭证脱敏。
 */
export function redactCheckinText(
  text: string,
  extraSecrets: readonly (string | undefined | null)[] = [],
): string {
  let out = text;
  const secrets = [...extraSecrets]
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item.length >= 2)
    .sort((a, b) => b.length - a.length);

  for (const secret of secrets) {
    out = out.split(secret).join("[已脱敏]");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded.length >= 4) {
      out = out.split(encoded).join("[已脱敏]");
    }
  }

  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[已脱敏]");
  out = out.replace(
    /((?:^|[?&;\s"'])(?:kps|vcode|password|passwd|pwd|access_token|refresh_token|api_key|apikey|token|secret|cookie)\s*[=:]\s*)([^&#\s"',;)}\]]+)/gi,
    "$1[已脱敏]",
  );
  out = out.replace(
    /((?:^|[?&;\s"'])sign\s*[=:]\s*)([^&#\s"',;)}\]]+)/gi,
    "$1[已脱敏]",
  );
  return out;
}

/**
 * 先脱敏再截断错误文案，确保写入 checkin_logs.error_message 不超 300 字符且绝不泄密。
 */
export function truncateCheckinError(
  text: string,
  extraSecrets: readonly (string | undefined | null)[] = [],
  maxLength = CHECKIN_ERROR_MAX_LENGTH,
): string {
  const safeMax = Math.max(16, Math.trunc(maxLength));
  const redacted = redactCheckinText(text, extraSecrets).trim();
  if (redacted.length <= safeMax) {
    return redacted;
  }
  const suffix = "…(已截断)";
  const headLen = Math.max(1, safeMax - suffix.length);
  return `${redacted.slice(0, headLen)}${suffix}`;
}

/**
 * 按当日未达终态锚点规则计算各渠道连续签到天数。
 */
export function computeCheckinStreakDays(input: {
  todayDate: string;
  recordsByDate: ReadonlyMap<string, Partial<Record<CheckinChannelId, CheckinLogRecord | null>>>;
}): Record<CheckinChannelId, number> {
  const result: Record<CheckinChannelId, number> = {
    hdhive: 0,
    juying: 0,
    quark: 0,
    hdhaven: 0,
    dian115: 0,
    woniu: 0,
    pan115: 0,
  };

  for (const channel of CHECKIN_CHANNEL_IDS) {
    const todayRec = input.recordsByDate.get(input.todayDate)?.[channel] ?? null;
    let cursorDate = isCheckinSuccessStatus(todayRec?.status)
      ? input.todayDate
      : shiftDateKey(input.todayDate, -1);

    let streak = 0;
    // 防御性迭代上限，避免异常输入导致死循环
    for (let step = 0; step < 3660; step += 1) {
      const rec = input.recordsByDate.get(cursorDate)?.[channel] ?? null;
      if (!isCheckinSuccessStatus(rec?.status)) {
        break;
      }
      streak += 1;
      cursorDate = shiftDateKey(cursorDate, -1);
    }
    result[channel] = streak;
  }

  return result;
}
