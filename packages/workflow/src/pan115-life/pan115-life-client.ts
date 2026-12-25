import { fetchWithTimeout } from "../fetch-with-timeout.js";
import { Pan115AuthError } from "../pan115-cookie-client.js";
import {
  DEFAULT_PAN115_LIFE_COOLDOWN_MS,
  classifyPan115LifeEventType,
  comparePan115EventId,
  isPan115LifeRiskSignal,
  sanitizePan115LifeErrorMessage,
  type Pan115LifeEventItem,
} from "./types.js";

const PAN115_WEBAPI_BASE_URL = "https://webapi.115.com";
const PAN115_LIFE_SETOPTION_URL = "https://life.115.com/api/1.0/web/1.0/calendar/setoption";
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const DEFAULT_HTTP_TIMEOUT_MS = 20_000;
const DEFAULT_FIRST_BATCH_SIZE = 64;
const DEFAULT_NEXT_PAGE_SIZE = 200;
const DEFAULT_MAX_PAGES = 10;
const PAN115_AUTH_ERRNO = 990001;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class Pan115LifeRateLimitError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, message: string, code = "PAN115_LIFE_RATE_LIMITED") {
    super(message);
    this.name = "Pan115LifeRateLimitError";
    this.status = status;
    this.code = code;
  }
}

export function isPan115LifeRateLimitError(error: unknown): error is Pan115LifeRateLimitError {
  return error instanceof Pan115LifeRateLimitError;
}

export interface Pan115LifeHttpInit {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}

export interface Pan115LifeHttpResponse {
  status: number;
  ok: boolean;
  text: string;
}

export type Pan115LifeFetchText = (
  url: string,
  init: Pan115LifeHttpInit,
) => Promise<Pan115LifeHttpResponse>;

export interface Pan115LifeClientOptions {
  cookie: string;
  fetchText?: Pan115LifeFetchText;
  userAgent?: string;
  /** 翻页冷却毫秒数，默认 2000ms，单测可注入 0。 */
  cooldownMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface Pan115LifePullInput {
  lastEventId: string | null;
  lastEventTime: number;
  maxPages?: number;
  firstBatchSize?: number;
}

export interface Pan115LifePullResult {
  baselineOnly: boolean;
  events: Pan115LifeEventItem[];
  latestEventId: string | null;
  latestEventTime: number;
  rawEventCount: number;
  pagesFetched: number;
}

export interface Pan115LifeDirectoryAncestor {
  cid: string;
  name: string;
}

/**
 * 严格状态机文本扫描，将引号外 >= 16 位纯整数 JSON number token 包裹双引号转为字符串，
 * 防止 18~19 位 115 事件 ID / file_id / parent_id 在 `JSON.parse` 时发生 JS 浮点精度丢失。
 * - 完整处理字符串内 `\"` 与 `\\"` 转义；
 * - 浮点数（含 `.`）与科学计数法（含 `e`/`E`）以及 < 16 位短整数保持原样。
 */
export function parseJsonBigIntSafe<T = unknown>(rawText: string): T {
  const len = rawText.length;
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < len) {
    const ch = rawText[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const start = i;
      let cursor = i;
      if (rawText[cursor] === "-") {
        cursor += 1;
      }
      const intStart = cursor;
      while (cursor < len && rawText[cursor]! >= "0" && rawText[cursor]! <= "9") {
        cursor += 1;
      }
      const intDigitLen = cursor - intStart;

      if (intDigitLen === 0) {
        // 单独的 '-' 等非数字场景，直接原样输出当前字符
        out += ch;
        i += 1;
        continue;
      }

      let hasDecimalOrExponent = false;
      if (cursor < len && rawText[cursor] === ".") {
        hasDecimalOrExponent = true;
        cursor += 1;
        while (cursor < len && rawText[cursor]! >= "0" && rawText[cursor]! <= "9") {
          cursor += 1;
        }
      }
      if (cursor < len && (rawText[cursor] === "e" || rawText[cursor] === "E")) {
        hasDecimalOrExponent = true;
        cursor += 1;
        if (cursor < len && (rawText[cursor] === "+" || rawText[cursor] === "-")) {
          cursor += 1;
        }
        while (cursor < len && rawText[cursor]! >= "0" && rawText[cursor]! <= "9") {
          cursor += 1;
        }
      }

      const token = rawText.slice(start, cursor);
      if (!hasDecimalOrExponent && intDigitLen >= 16) {
        out += `"${token}"`;
      } else {
        out += token;
      }
      i = cursor;
      continue;
    }

    out += ch;
    i += 1;
  }

  return JSON.parse(out) as T;
}

export class Pan115LifeClient {
  private readonly cookie: string;
  private readonly fetchText: Pan115LifeFetchText;
  private readonly userAgent: string;
  private readonly cooldownMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: Pan115LifeClientOptions) {
    const cookie = normalizeCookie(options.cookie);
    if (!cookie) {
      throw new Error("创建 115 生活事件客户端失败：缺少有效 Cookie");
    }
    this.cookie = cookie;
    this.fetchText = options.fetchText ?? defaultFetchText;
    this.userAgent = options.userAgent?.trim() || DEFAULT_USER_AGENT;
    this.cooldownMs =
      typeof options.cooldownMs === "number" && Number.isFinite(options.cooldownMs) && options.cooldownMs >= 0
        ? Math.trunc(options.cooldownMs)
        : DEFAULT_PAN115_LIFE_COOLDOWN_MS;
    this.sleep = options.sleep ?? defaultSleep;
  }

  /**
   * 前置确认已开启「115 生活」操作记录开关：
   * `POST https://life.115.com/api/1.0/web/1.0/calendar/setoption` (`locus=1&open_life=1`)
   */
  async ensureLifeCalendarEnabled(): Promise<{ ok: boolean; message: string }> {
    assertNotRehearsal("开启 115 生活记录开关");
    const response = await this.requestAndParse(PAN115_LIFE_SETOPTION_URL, {
      method: "POST",
      headers: {
        ...this.headers(),
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      },
      body: "locus=1&open_life=1",
    });

    if (responseState(response)) {
      return {
        ok: true,
        message: responseMessage(response) || "已确认开启 115 生活记录",
      };
    }

    const msg = sanitizePan115LifeErrorMessage(
      responseMessage(response) || "开启 115 生活记录返回失败状态",
      [this.cookie],
    );
    return { ok: false, message: msg };
  }

  /**
   * 拉取 115 生活事件流：
   * - 严禁请求 `proapi.115.com`，只走 `https://webapi.115.com/behavior/detail`；
   * - 无游标首轮开启仅拉 `limit=1&offset=0` 锚定当前最新水位，绝不回溯历史千页；
   * - 增量模式按逆序翻页直到命中游标（或达到 maxPages），去重保留同 file_id 最新一条并反转为时间正序。
   */
  async pullEvents(input: Pan115LifePullInput): Promise<Pan115LifePullResult> {
    assertNotRehearsal("拉取 115 生活事件流");

    const isBaselineMode = input.lastEventId === null && input.lastEventTime <= 0;
    if (isBaselineMode) {
      const url = `${PAN115_WEBAPI_BASE_URL}/behavior/detail?type=&limit=1&offset=0`;
      const payload = await this.requestAndParse(url, {
        method: "GET",
        headers: this.headers(),
      });
      if (!responseState(payload)) {
        const msg = sanitizePan115LifeErrorMessage(
          `115 生活事件基线拉取失败：${responseMessage(payload) || "未知错误"}`,
          [this.cookie],
        );
        throw new Error(msg);
      }

      const rawItems = extractBehaviorList(payload);
      const firstItem = rawItems.length > 0 ? parseBehaviorEvent(rawItems[0]) : null;
      return {
        baselineOnly: true,
        events: [],
        latestEventId: firstItem ? firstItem.id : null,
        latestEventTime: firstItem ? firstItem.updateTime : 0,
        rawEventCount: rawItems.length,
        pagesFetched: 1,
      };
    }

    const maxPages =
      typeof input.maxPages === "number" && Number.isFinite(input.maxPages) && input.maxPages >= 1
        ? Math.min(50, Math.trunc(input.maxPages))
        : DEFAULT_MAX_PAGES;
    const firstBatchSize =
      typeof input.firstBatchSize === "number" &&
      Number.isFinite(input.firstBatchSize) &&
      input.firstBatchSize >= 1
        ? Math.min(200, Math.trunc(input.firstBatchSize))
        : DEFAULT_FIRST_BATCH_SIZE;

    let offset = 0;
    let pagesFetched = 0;
    let latestEventId: string | null = null;
    let latestEventTime = 0;
    let rawEventCount = 0;
    const seenFileIds = new Set<string>();
    const collectedNewestFirst: Pan115LifeEventItem[] = [];

    for (let page = 0; page < maxPages; page += 1) {
      if (page > 0 && this.cooldownMs > 0) {
        await this.sleep(this.cooldownMs);
      }
      const limit = page === 0 ? firstBatchSize : DEFAULT_NEXT_PAGE_SIZE;
      const url = `${PAN115_WEBAPI_BASE_URL}/behavior/detail?type=&limit=${limit}&offset=${offset}`;
      const payload = await this.requestAndParse(url, {
        method: "GET",
        headers: this.headers(),
      });
      pagesFetched += 1;

      if (!responseState(payload)) {
        const msg = sanitizePan115LifeErrorMessage(
          `115 生活事件拉取失败：${responseMessage(payload) || "未知错误"}`,
          [this.cookie],
        );
        throw new Error(msg);
      }

      const rawItems = extractBehaviorList(payload);
      if (rawItems.length === 0) {
        break;
      }

      let hitCursor = false;
      for (const rawItem of rawItems) {
        const parsed = parseBehaviorEvent(rawItem);
        if (!parsed) {
          continue;
        }

        if (
          input.lastEventId !== null &&
          comparePan115EventId(parsed.id, input.lastEventId) <= 0
        ) {
          hitCursor = true;
          break;
        }
        if (
          input.lastEventTime > 0 &&
          parsed.updateTime > 0 &&
          parsed.updateTime < input.lastEventTime
        ) {
          hitCursor = true;
          break;
        }

        rawEventCount += 1;
        if (latestEventId === null) {
          latestEventId = parsed.id;
          latestEventTime = parsed.updateTime;
        }

        // 忽略类事件（预览、标星等）不得占坑去重，防止吞掉同批内同一文件的真实变更事件
        if (parsed.actionKind === "ignore") {
          continue;
        }

        const dedupKey = parsed.fileId || `ev:${parsed.id}`;
        if (seenFileIds.has(dedupKey)) {
          continue;
        }
        seenFileIds.add(dedupKey);
        collectedNewestFirst.push(parsed);
      }

      if (hitCursor || rawItems.length < limit) {
        break;
      }
      offset += rawItems.length;
    }

    collectedNewestFirst.reverse();
    return {
      baselineOnly: false,
      events: collectedNewestFirst,
      latestEventId,
      latestEventTime,
      rawEventCount,
      pagesFetched,
    };
  }

  /**
   * 查询目录祖先链（复用同源 `https://webapi.115.com/files`）：
   * 必须校验响应 `cid` 等于请求的 `directoryId`（`"0"` 除外），防止 115 在目录已删时静默回退根 `"0"`。
   */
  async getDirectoryAncestors(
    directoryId: string,
  ): Promise<Pan115LifeDirectoryAncestor[] | null> {
    assertNotRehearsal("查询 115 目录祖先链");
    const targetCid = directoryId.trim();
    if (!targetCid) {
      return null;
    }
    const query = new URLSearchParams([
      ["aid", "1"],
      ["cid", targetCid],
      ["limit", "1"],
      ["offset", "0"],
      ["show_dir", "1"],
      ["format", "json"],
    ]);
    const url = `${PAN115_WEBAPI_BASE_URL}/files?${query.toString()}`;
    const payload = await this.requestAndParse(url, {
      method: "GET",
      headers: this.headers(),
    });

    if (!responseState(payload)) {
      return null;
    }
    const resolvedCid = stringIdValue(recordValue(payload, "cid"));
    if (targetCid !== "0" && resolvedCid !== targetCid) {
      return null;
    }

    const rawPath = arrayValue(recordValue(payload, "path"));
    const ancestors: Pan115LifeDirectoryAncestor[] = [];
    for (const entry of rawPath) {
      if (!isRecord(entry)) continue;
      const cid = stringIdValue(recordValue(entry, "cid"));
      const name = stringValue(recordValue(entry, "name"));
      if (cid || name) {
        ancestors.push({ cid, name });
      }
    }
    if (ancestors.length === 0 && targetCid === "0") {
      ancestors.push({ cid: "0", name: "根目录" });
    }
    return ancestors;
  }

  private async requestAndParse(url: string, init: Pan115LifeHttpInit): Promise<unknown> {
    // 物理防线：二次确认严禁访问 proapi.115.com（剥离域名尾点规范化）
    const parsedUrl = new URL(url);
    const normalizedHost = parsedUrl.hostname.toLowerCase().replace(/\.+$/, "");
    if (normalizedHost === "proapi.115.com") {
      throw new Error("安全拦截：115 生活事件流禁止调用高风控端点 proapi.115.com");
    }

    const res = await this.fetchText(url, init);
    const bodyText = res.text ?? "";

    // 仅在 HTTP 405/429 或非 2xx 错误响应命中风控特征时提前拦截；避免扫描正常 200 JSON 中含“风控”字样的文件名
    if (res.status === 405 || res.status === 429 || (!res.ok && isPan115LifeRiskSignal(bodyText))) {
      const safeSnippet = sanitizePan115LifeErrorMessage(
        bodyText || `HTTP ${res.status}`,
        [this.cookie],
        180,
      );
      throw new Pan115LifeRateLimitError(
        res.status || 429,
        `115 生活接口触发风控或限流（HTTP ${res.status}）：${safeSnippet}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = parseJsonBigIntSafe<unknown>(bodyText);
    } catch {
      if (isPan115LifeRiskSignal(bodyText)) {
        const safeSnippet = sanitizePan115LifeErrorMessage(bodyText, [this.cookie], 180);
        throw new Pan115LifeRateLimitError(
          res.status || 429,
          `115 生活接口触发风控或限流（HTTP ${res.status}）：${safeSnippet}`,
        );
      }
      if (!res.ok) {
        throw new Error(
          sanitizePan115LifeErrorMessage(
            `115 生活接口请求失败（HTTP ${res.status}）`,
            [this.cookie],
          ),
        );
      }
      throw new Error(
        sanitizePan115LifeErrorMessage(
          `115 生活接口返回非 JSON 响应：${bodyText.slice(0, 120)}`,
          [this.cookie],
        ),
      );
    }

    if (isAuthFailure(parsed)) {
      const errnoRaw = isRecord(parsed)
        ? (parsed["errno"] ?? parsed["errNo"] ?? parsed["errcode"])
        : null;
      const errnoNum = parseOptionalInt(errnoRaw);
      const safeMsg = sanitizePan115LifeErrorMessage(
        responseMessage(parsed) || "登录超时，请重新登录",
        [this.cookie],
      );
      throw new Pan115AuthError(`115 登录态失效：${safeMsg}`, errnoNum ?? PAN115_AUTH_ERRNO);
    }

    if (!responseState(parsed)) {
      const errText = responseMessage(parsed);
      if (isPan115LifeRiskSignal(errText)) {
        throw new Pan115LifeRateLimitError(
          res.status || 405,
          sanitizePan115LifeErrorMessage(`115 生活接口风控拦截：${errText}`, [this.cookie]),
        );
      }
    }

    if (!res.ok && responseState(parsed) === false && !isRecord(parsed)) {
      throw new Error(
        sanitizePan115LifeErrorMessage(`115 生活接口请求失败（HTTP ${res.status}）`, [this.cookie]),
      );
    }

    return parsed;
  }

  private headers(): Record<string, string> {
    return {
      Cookie: this.cookie,
      "User-Agent": this.userAgent,
      Referer: "https://115.com/",
      Accept: "application/json, text/plain, */*",
    };
  }
}

function assertNotRehearsal(actionLabel: string): void {
  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    throw new Error(`演练模式已启用，禁止执行外网请求（${actionLabel}）`);
  }
}

async function defaultFetchText(
  url: string,
  init: Pan115LifeHttpInit,
): Promise<Pan115LifeHttpResponse> {
  const requestInit: RequestInit = {
    method: init.method,
    headers: init.headers,
  };
  if (init.body !== undefined) {
    requestInit.body = init.body;
  }
  const response = await fetchWithTimeout(url, requestInit, DEFAULT_HTTP_TIMEOUT_MS);
  const text = await response.text();
  return {
    status: response.status,
    ok: response.ok,
    text,
  };
}

function extractBehaviorList(payload: unknown): unknown[] {
  if (!isRecord(payload)) return [];
  const data = payload["data"];
  if (Array.isArray(data)) return data;
  if (isRecord(data)) {
    const list = data["list"];
    if (Array.isArray(list)) return list;
  }
  const list = payload["list"];
  return Array.isArray(list) ? list : [];
}

function parseBehaviorEvent(raw: unknown): Pan115LifeEventItem | null {
  if (!isRecord(raw)) return null;
  const id = stringIdValue(raw["id"] ?? raw["event_id"]);
  if (!id) return null;

  const fileId = stringIdValue(raw["file_id"] ?? raw["fid"] ?? raw["cid"]);
  const parentId = stringIdValue(raw["parent_id"] ?? raw["pid"]);
  const fileName = stringValue(raw["file_name"] ?? raw["name"]);
  const typeCode = parseOptionalInt(raw["type"]) ?? 0;
  const updateTime = parseOptionalInt(raw["update_time"] ?? raw["create_time"]) ?? 0;
  const fileSizeBytes = parseOptionalNumber(raw["file_size"] ?? raw["size"]);
  const category = parseOptionalInt(raw["file_category"]);
  const isDirExplicit = raw["is_dir"] === true || raw["is_directory"] === true;
  const isDirectory = isDirExplicit || category === 0 || typeCode === 17 || typeCode === 18 || typeCode === 20;

  const sha1Raw = stringValue(raw["sha1"]).trim();
  const pickCodeRaw = stringValue(raw["pick_code"]).trim();

  return {
    id,
    fileId,
    parentId,
    fileName,
    isDirectory,
    fileSizeBytes,
    updateTime,
    typeCode,
    actionKind: classifyPan115LifeEventType(typeCode),
    sha1: sha1Raw || null,
    pickCode: pickCodeRaw || null,
  };
}

function normalizeCookie(cookie: string | undefined): string {
  const trimmed = cookie?.trim() ?? "";
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordValue(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function stringIdValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  return "";
}

function parseOptionalInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
  }
  return null;
}

function parseOptionalNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function responseState(response: unknown): boolean {
  if (!isRecord(response)) return false;
  const state = response["state"];
  if (typeof state === "boolean") return state;
  if (typeof state === "number") return state === 1;
  if (typeof state === "string") return state === "1" || state.toLowerCase() === "true";
  return false;
}

function responseMessage(response: unknown): string {
  return stringValue(
    recordValue(response, "msg") ??
      recordValue(response, "message") ??
      recordValue(response, "error_msg") ??
      recordValue(response, "error") ??
      recordValue(response, "errtype"),
  );
}

function isAuthFailure(response: unknown): boolean {
  if (responseState(response)) return false;
  const errno = isRecord(response)
    ? (response["errno"] ?? response["errNo"] ?? response["errcode"])
    : undefined;
  if (errno === PAN115_AUTH_ERRNO || errno === String(PAN115_AUTH_ERRNO)) {
    return true;
  }
  return /登录|登陆|未登录|重新登录|relogin|not.?login/i.test(responseMessage(response));
}
