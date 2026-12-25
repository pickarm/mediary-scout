/**
 * 115 生活事件流增量同步纯类型与纯工具模块（导出为 @media-track/workflow/pan115-life-config）。
 *
 * 严格前后端边界：
 * 本文件严禁静态或动态导入 pg、任何 node:* 模块、AI SDK、
 * ../pan115-cookie-client.js、../storage-115-executor.js 或 ../postgres.js，
 * 以便 Next.js 客户端组件安全复用。
 */

/** 115 生活事件接口风控/限流特征正则（独立定义，不耦合 storage-115-executor）。 */
export const PAN115_LIFE_RISK_PATTERNS: readonly RegExp[] = [
  /请求.*频繁/,
  /访问.*阻断/,
  /安全威胁/,
  /风控/,
  /频控/,
  /Method\s+Not\s+Allowed/i,
  /rate\s*limit/i,
  /too\s*many\s*requests/i,
  /throttl/i,
];

export const DEFAULT_PAN115_LIFE_POLL_SECONDS = 30;
export const MIN_PAN115_LIFE_POLL_SECONDS = 30;
export const MAX_PAN115_LIFE_POLL_SECONDS = 3600;

export const DEFAULT_PAN115_LIFE_DEBOUNCE_SECONDS = 10;
export const MIN_PAN115_LIFE_DEBOUNCE_SECONDS = 3;
export const MAX_PAN115_LIFE_DEBOUNCE_SECONDS = 120;

export const DEFAULT_PAN115_LIFE_COOLDOWN_MS = 2_000;

/** 405 / WAF 指数退避阶梯（秒）：5 分钟 -> 15 分钟 -> 1 小时 -> 6 小时。 */
export const PAN115_LIFE_BACKOFF_SCHEDULE_SECONDS = [300, 900, 3600, 21600] as const;

/** 连续 405 达到第 5 次自动进入 paused 熔断态并关闭自动轮询。 */
export const PAN115_LIFE_AUTO_PAUSE_THRESHOLD = 5;

export const PAN115_LIFE_ERROR_MAX_LENGTH = 300;

export type Pan115LifeCircuitState = "closed" | "cooldown" | "paused" | "auth_failed";

export type Pan115LifeActionKind = "create" | "move" | "rename" | "delete" | "ignore";

/** 115 behavior/detail 事件行为编码表（对齐 115 WebAPI / p115client / OpenStrm 实测）。 */
export const PAN115_LIFE_EVENT_TYPE_NAMES: Readonly<Record<number, string>> = {
  1: "upload_image_file",
  2: "upload_file",
  3: "star_image",
  4: "star_file",
  5: "move_image_file",
  6: "move_file",
  7: "browse_image",
  8: "browse_video",
  9: "browse_audio",
  10: "browse_document",
  14: "receive_files",
  17: "new_folder",
  18: "copy_folder",
  19: "folder_label",
  20: "folder_rename",
  22: "delete_file",
  23: "copy_file",
  24: "file_rename",
};

const CREATE_TYPE_CODES = new Set<number>([1, 2, 14, 17, 18, 23]);
const MOVE_TYPE_CODES = new Set<number>([5, 6]);
const RENAME_TYPE_CODES = new Set<number>([20, 24]);
const DELETE_TYPE_CODES = new Set<number>([22]);

export function classifyPan115LifeEventType(typeCode: number): Pan115LifeActionKind {
  if (!Number.isFinite(typeCode)) {
    return "ignore";
  }
  const code = Math.trunc(typeCode);
  if (CREATE_TYPE_CODES.has(code)) return "create";
  if (MOVE_TYPE_CODES.has(code)) return "move";
  if (RENAME_TYPE_CODES.has(code)) return "rename";
  if (DELETE_TYPE_CODES.has(code)) return "delete";
  return "ignore";
}

export interface Pan115LifeEventItem {
  /** 19 位事件 ID（字符串保留完整精度）。 */
  id: string;
  /** 19 位文件或目录 ID（字符串保留完整精度）。 */
  fileId: string;
  /** 19 位父目录 ID（字符串保留完整精度）。 */
  parentId: string;
  fileName: string;
  isDirectory: boolean;
  fileSizeBytes: number | null;
  /** 10 位秒级时间戳。 */
  updateTime: number;
  typeCode: number;
  actionKind: Pan115LifeActionKind;
  sha1: string | null;
  pickCode: string | null;
}

export interface Pan115LifeCursorRecord {
  accountId: string;
  connectedStorageId: string;
  enabled: boolean;
  pollIntervalSeconds: number;
  debounceSeconds: number;
  lastEventId: string | null;
  lastEventTime: number;
  consecutive405Count: number;
  cooldownUntil: string | null;
  circuitState: Pan115LifeCircuitState;
  lastError: string | null;
  lastErrorCode: string | null;
  lastPolledAt: string | null;
  lastSuccessAt: string | null;
  lastEventCount: number;
  updatedAt: string;
}

export interface Pan115LifeCursorView {
  connectedStorageId: string;
  enabled: boolean;
  pollIntervalSeconds: number;
  debounceSeconds: number;
  lastEventId: string | null;
  lastEventTime: number;
  consecutive405Count: number;
  cooldownUntil: string | null;
  circuitState: Pan115LifeCircuitState;
  lastError: string | null;
  lastErrorCode: string | null;
  lastPolledAt: string | null;
  lastSuccessAt: string | null;
  lastEventCount: number;
  updatedAt: string;
  statusLabel: string;
}

export interface Pan115LifeOverviewItem {
  connectedStorageId: string;
  storageLabel: string;
  storageStatus: string;
  cursor: Pan115LifeCursorView;
  watchedSummary: {
    strmMappingCount: number;
    scanRootCount: number;
    acquisitionTargetCount: number;
  };
}

export function clampPan115LifePollSeconds(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_PAN115_LIFE_POLL_SECONDS;
  }
  const truncated = Math.trunc(raw);
  return Math.max(MIN_PAN115_LIFE_POLL_SECONDS, Math.min(MAX_PAN115_LIFE_POLL_SECONDS, truncated));
}

export function clampPan115LifeDebounceSeconds(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_PAN115_LIFE_DEBOUNCE_SECONDS;
  }
  const truncated = Math.trunc(raw);
  return Math.max(
    MIN_PAN115_LIFE_DEBOUNCE_SECONDS,
    Math.min(MAX_PAN115_LIFE_DEBOUNCE_SECONDS, truncated),
  );
}

/**
 * 计算第 N 次（1-indexed）连续 405/WAF 命中的退避冷却秒数；
 * 达到第 5 次及以上时返回 null（进入 paused 自动暂停熔断态）。
 */
export function computeNextBackoffSeconds(consecutive405Count: number): number | null {
  const count = Number.isFinite(consecutive405Count) ? Math.trunc(consecutive405Count) : 1;
  if (count >= PAN115_LIFE_AUTO_PAUSE_THRESHOLD) {
    return null;
  }
  const index = Math.max(0, Math.min(PAN115_LIFE_BACKOFF_SCHEDULE_SECONDS.length - 1, count - 1));
  return PAN115_LIFE_BACKOFF_SCHEDULE_SECONDS[index] ?? 300;
}

/**
 * 长度优先字典序比较 19 位事件 ID（或任意非负整数字符串）。
 * a > b 返回 1，a < b 返回 -1，相等返回 0。
 */
export function comparePan115EventId(a: string, b: string): number {
  const normA = normalizeEventId(a);
  const normB = normalizeEventId(b);
  if (normA === normB) return 0;
  if (normA.length !== normB.length) {
    return normA.length > normB.length ? 1 : -1;
  }
  return normA > normB ? 1 : -1;
}

function normalizeEventId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^\d+$/.test(trimmed)) {
    const stripped = trimmed.replace(/^0+/, "");
    return stripped.length > 0 ? stripped : "0";
  }
  return trimmed;
}

export function isPan115LifeRiskSignal(text: string): boolean {
  if (!text) return false;
  return PAN115_LIFE_RISK_PATTERNS.some((pattern) => pattern.test(text));
}

export function formatPan115LifeStatusLabel(
  view: Pick<Pan115LifeCursorView, "enabled" | "circuitState" | "cooldownUntil">,
): string {
  if (view.circuitState === "auth_failed") {
    return "Cookie 已失效，已停止同步（请重新扫码绑定 115）";
  }
  if (view.circuitState === "paused") {
    return "风控连续熔断，已自动暂停（需手动恢复）";
  }
  if (view.circuitState === "cooldown") {
    return view.cooldownUntil ? "命中限流冷却中，稍后自动恢复" : "冷却中";
  }
  if (!view.enabled) {
    return "已关闭（默认不轮询）";
  }
  return "运行正常，增量监听中";
}

/** 对错误文案进行脱敏并截断至 300 字符，避免泄露 Cookie 或敏感凭证。 */
export function sanitizePan115LifeErrorMessage(
  raw: string,
  secretsToRedact: readonly (string | null | undefined)[] = [],
  maxLength = PAN115_LIFE_ERROR_MAX_LENGTH,
): string {
  let out = raw;
  const secrets = [...secretsToRedact]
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

  out = out.replace(
    /((?:^|[?&;\s"'])(?:UID|CID|SEID|KID|cookie|token|secret|password)\s*[=:]\s*)([^&#\s"',;)}\]]+)/gi,
    "$1[已脱敏]",
  );
  out = out.replace(/(Cookie\s*:\s*)([^\r\n]+)/gi, "$1[已脱敏]");
  out = out.trim();

  const safeMax = Math.max(16, Math.trunc(maxLength));
  if (out.length <= safeMax) {
    return out;
  }
  const suffix = "…(已截断)";
  const headLen = Math.max(1, safeMax - suffix.length);
  return `${out.slice(0, headLen)}${suffix}`;
}
