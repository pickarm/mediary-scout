export type SystemLogLevel = "info" | "warn" | "error";

export type SystemLogCategory =
  | "auth"
  | "drive"
  | "library"
  | "acquire"
  | "settings"
  | "messaging"
  | "client"
  | "system";

export type SystemLogSource =
  | "server"
  | "worker"
  | "proxy"
  | "library"
  | "client"
  | "request-error";

export interface SystemLogEntry {
  id: string;
  timestamp: string;
  dateKey: string;
  level: SystemLogLevel;
  category: SystemLogCategory;
  source: SystemLogSource;
  action: string;
  message: string;
  accountId?: string;
  method?: string;
  path?: string;
  statusCode?: number;
  durationMs?: number;
  errorName?: string;
  errorDigest?: string;
  stack?: string;
  context?: Record<string, unknown>;
}

export interface SystemLogFileInfo {
  fileName: string;
  kind: "errors" | "operations";
  dateKey: string;
  isRotated: boolean;
  sizeBytes: number;
  updatedAt: string;
}

export interface SystemLogStats {
  logDir: string | null;
  diskEnabled: boolean;
  retentionDays: number;
  todayDateKey: string;
  todayOperationCount: number;
  todayErrorCount: number;
  fileCount: number;
  totalSizeBytes: number;
  maxTotalBytes: number;
  maxFileBytes: number;
  lastWriteError: string | null;
}

export const SYSTEM_LOG_CATEGORY_LABELS: Record<SystemLogCategory, string> = {
  auth: "登录账号",
  drive: "网盘连接",
  library: "库管理",
  acquire: "资源获取",
  settings: "系统设置",
  messaging: "消息机器人",
  client: "前端页面",
  system: "系统后台",
};

const REDACTED = "[已脱敏]";
const SENSITIVE_KEY_PATTERN =
  /pass(?:word)?|pwd|token|secret|cookie|csrf(?:[_-]?token)?|oauth[_-]?state|auth(?:orization)?|api[_-]?key|session|sson|device[_-]?code|user[_-]?code|credential|kps|vcode|quark[_-]?paste[_-]?url|quark[_-]?sign|(?:^|[_-])sign$/i;
const SENSITIVE_QUERY_PARAM_PATTERN =
  /((?:^|[\s?&;,"'{(\[])(?:password|passwd|pwd|context[_-]?token|reply[_-]?token|bot[_-]?token|access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?token|token|apikey|api[_-]?key|app[_-]?secret|client[_-]?secret|secret[_-]?key|secret|cookie|csrf(?:[_-]?token)?|state|code|sson|session|devicecode|device[_-]?code|user[_-]?code|auth|key|kps|vcode|quark[_-]?paste[_-]?url|sign)["']?\s*[=:：]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^&#\s"',;)}\]，）]+)/gi;
const BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const MT_SESSION_PATTERN = /(mt_session=)[^;\s&]+/gi;
const COOKIE_HEADER_PATTERN = /((?:set-)?cookie\s*[:=]\s*)([^\r\n;]+)/gi;
const CONNECTION_URL_PASSWORD_PATTERN = /((?:postgres(?:ql)?|rediss?):\/\/[^:/\s@]+:)([^@/\s]+)(@)/gi;

export function redactSensitiveString(text: string, maxLength = 2000): string {
  const safeMax = Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : 2000;
  let result = text;
  result = result.replace(CONNECTION_URL_PASSWORD_PATTERN, "$1***$3");
  result = result.replace(BEARER_PATTERN, `$1${REDACTED}`);
  result = result.replace(MT_SESSION_PATTERN, `$1${REDACTED}`);
  result = result.replace(COOKIE_HEADER_PATTERN, `$1${REDACTED}`);
  result = result.replace(SENSITIVE_QUERY_PARAM_PATTERN, (_match, prefix: string, value: string) => {
    if (value.startsWith('"') && value.endsWith('"')) return `${prefix}"${REDACTED}"`;
    if (value.startsWith("'") && value.endsWith("'")) return `${prefix}'${REDACTED}'`;
    return `${prefix}${REDACTED}`;
  });
  if (result.length > safeMax) {
    result = `${result.slice(0, safeMax)}…(已截断)`;
  }
  return result;
}

export function redactSensitiveValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSensitiveString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "symbol" || typeof value === "function") return `[${typeof value}]`;

  if (value instanceof Error) {
    return {
      name: value.name || "Error",
      message: redactSensitiveString(value.message || "", 1000),
      ...(value.stack ? { stack: redactSensitiveString(value.stack, 3000) } : {}),
    };
  }

  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : "Invalid Date";
  }

  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[循环引用]";
  if (depth >= 4) return "[层级已截断]";

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const sliced = value.slice(0, 20).map((item) => redactSensitiveValue(item, depth + 1, seen));
      if (value.length > 20) sliced.push(`…(其余 ${value.length - 20} 项已省略)`);
      return sliced;
    }

    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    const capped = entries.slice(0, 20);
    for (const [key, entryValue] of capped) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = REDACTED;
      } else {
        out[key] = redactSensitiveValue(entryValue, depth + 1, seen);
      }
    }
    if (entries.length > 20) {
      out.__omittedKeys = entries.length - 20;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function sanitizePathForLog(rawUrlOrPath: string): string {
  const trimmed = rawUrlOrPath.trim();
  if (!trimmed) return "/";
  try {
    const parsed = trimmed.startsWith("http://") || trimmed.startsWith("https://")
      ? new URL(trimmed)
      : new URL(trimmed, "http://localhost");
    const combined = `${parsed.pathname}${parsed.search}`;
    return redactSensitiveString(combined, 500);
  } catch {
    return redactSensitiveString(trimmed, 500);
  }
}

export function describeOperationFromRequest(
  method: string,
  pathname: string,
  isServerAction: boolean,
): { category: SystemLogCategory; action: string } {
  const upperMethod = method.toUpperCase();
  const path = pathname.split("?")[0] || "/";

  if (path.startsWith("/api/auth/login")) return { category: "auth", action: "账号登录" };
  if (path.startsWith("/api/auth/logout")) return { category: "auth", action: "退出登录" };
  if (path.startsWith("/api/auth/register")) return { category: "auth", action: "注册账号" };
  if (path.startsWith("/api/auth/password")) return { category: "auth", action: "修改密码" };
  if (path.startsWith("/api/auth/")) return { category: "auth", action: "认证操作" };

  if (path.startsWith("/api/115/life")) return { category: "drive", action: "115 生活事件流同步操作" };
  if (path.startsWith("/api/115/")) return { category: "drive", action: "115网盘连接操作" };
  if (path.startsWith("/api/quark/")) return { category: "drive", action: "夸克网盘连接操作" };
  if (path.startsWith("/api/uc/")) return { category: "drive", action: "UC网盘连接操作" };
  if (path.startsWith("/api/guangya/")) return { category: "drive", action: "光鸭云盘连接操作" };
  if (path.startsWith("/api/tianyi/")) return { category: "drive", action: "天翼云盘连接操作" };
  if (path.startsWith("/api/pan123/")) return { category: "drive", action: "123网盘连接操作" };

  if (path.startsWith("/api/library/quality-duplicates")) {
    return { category: "library", action: upperMethod === "DELETE" ? "删除低画质重复文件" : "画质去重操作" };
  }
  if (path.startsWith("/api/library/scans")) return { category: "library", action: "库扫描与识别操作" };
  if (path.startsWith("/api/library/organize") || path.startsWith("/api/library/organization")) {
    return { category: "library", action: "库整理操作" };
  }
  if (path.startsWith("/api/library/pending-identifications")) {
    return { category: "library", action: "待确认文件处理" };
  }
  if (path.startsWith("/api/strm/emby-webhook")) return { category: "library", action: "Emby 删片回调" };
  if (path.startsWith("/api/strm/")) return { category: "library", action: "STRM 与刮削操作" };

  if (path.startsWith("/api/library/")) return { category: "library", action: "媒体库管理操作" };

  if (path.startsWith("/api/agent/acquire")) return { category: "acquire", action: "资源获取入队" };
  if (path.startsWith("/api/agent/patrol")) return { category: "acquire", action: "巡检任务操作" };
  if (path.startsWith("/api/agent/config")) return { category: "settings", action: "智能体配置更新" };
  if (path.startsWith("/api/agent/")) return { category: "acquire", action: "智能体接口操作" };
  if (path.startsWith("/api/workflows/")) return { category: "acquire", action: "工作流调度操作" };
  if (path.startsWith("/api/activity/")) return { category: "acquire", action: "活动任务操作" };

  if (path.startsWith("/api/settings/")) return { category: "settings", action: "系统设置更新" };
  if (path.startsWith("/api/community/hdhive/oauth/")) {
    return { category: "settings", action: "HDHive OAuth 授权" };
  }
  if (path.startsWith("/api/community/")) return { category: "settings", action: "社区资源配置操作" };
  if (path.startsWith("/api/checkin/")) return { category: "settings", action: "自动签到操作" };
  if (path.startsWith("/api/update/")) return { category: "system", action: "版本更新操作" };
  if (path.startsWith("/api/system/")) return { category: "system", action: "系统管理操作" };
  if (path.startsWith("/api/messaging/")) return { category: "messaging", action: "消息机器人配置" };

  if (path.startsWith("/settings")) {
    return { category: "settings", action: isServerAction ? "保存系统设置" : "提交设置页面请求" };
  }
  if (path.startsWith("/library/manage")) {
    return { category: "library", action: isServerAction ? "执行库管理动作" : "提交库管理请求" };
  }
  if (path.startsWith("/library/tools")) {
    return { category: "library", action: isServerAction ? "执行片库工具动作" : "提交片库工具请求" };
  }
  if (path.startsWith("/show/")) {
    return { category: "acquire", action: isServerAction ? "执行作品操作" : "提交作品页面请求" };
  }
  if (path.startsWith("/assistant")) {
    return { category: "acquire", action: "AI 助手交互" };
  }

  return {
    category: isServerAction ? "settings" : "system",
    action: isServerAction ? "页面交互操作" : `${upperMethod} 页面请求`,
  };
}

export function formatBeijingDateKey(date: Date = new Date()): string {
  try {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const formatted = formatter.format(date);
    if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) return formatted;
  } catch {
    // 若运行环境缺失时区数据则回退至 UTC+8 手动计算
  }
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}
