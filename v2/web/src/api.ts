import { useEffect, useState } from "preact/hooks";
import { navigate } from "./router";
import type { SearchResultItem, SSEEvent, TMDBSeasonSummary } from "./types";

export interface ApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  error: string | null;
  notReady?: boolean;
}

export interface ApiOptions extends RequestInit {
  json?: unknown;
  skipAuthRedirect?: boolean;
}

// 极薄 fetch 封装：统一处理 401 跳登录与清晰中文错误提示，绝不抛出未捕获拒绝
export async function apiFetch<T = unknown>(url: string, opts: ApiOptions = {}): Promise<ApiResult<T>> {
  const headers = new Headers(opts.headers);
  let body = opts.body;
  if (opts.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(opts.json);
  }

  try {
    const res = await fetch(url, {
      ...opts,
      headers,
      body,
      credentials: "same-origin",
    });

    if (res.status === 401 && !opts.skipAuthRedirect && window.location.pathname !== "/login") {
      navigate("/login", true);
      return { ok: false, status: 401, data: null, error: "登录状态已失效，请重新登录" };
    }

    const contentType = res.headers.get("content-type") || "";
    const isJson = contentType.includes("application/json");
    const payload = isJson ? await res.json().catch(() => null) : await res.text().catch(() => null);

    if (!res.ok) {
      const serverMsg =
        payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
          ? payload.error
          : "";
      if (res.status === 404 || res.status === 501) {
        return {
          ok: false,
          status: res.status,
          data: null,
          notReady: true,
          error: serverMsg || (res.status === 501 ? "当前环境暂不支持该功能" : "请求的资源或接口不存在"),
        };
      }
      return {
        ok: false,
        status: res.status,
        data: null,
        error: serverMsg || formatHttpError(res.status),
      };
    }

    return { ok: true, status: res.status, data: payload as T, error: null };
  } catch {
    return {
      ok: false,
      status: 0,
      data: null,
      error: "无法连接到巡影服务，请检查网络或服务状态",
    };
  }
}

function formatHttpError(status: number): string {
  if (status === 400) return "请求参数不正确";
  if (status === 401) return "请先登录后再操作";
  if (status === 403) return "当前账号无权执行此操作";
  if (status === 404) return "请求的资源不存在";
  if (status === 409) return "操作冲突，请刷新后重试";
  if (status === 429) return "请求过于频繁，请稍后再试";
  if (status === 501) return "当前环境暂不支持该功能";
  if (status >= 500) return "服务端处理失败，请查看系统日志";
  return `请求失败（状态码 ${status}）`;
}

// ============================================================
// 搜索与榜单结果统一解包与规范化（兼容 candidates / items / results / 裸数组）
// ============================================================

function parseYearFromDate(val?: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val > 1800 && val < 3000) {
    return Math.trunc(val);
  }
  if (typeof val !== "string") return undefined;
  const m = val.trim().match(/^(\d{4})/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return n > 1800 && n < 3000 ? n : undefined;
}

function readNonEmptyString(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const s = val.trim();
  return s ? s : undefined;
}

function readFiniteNumber(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

export function extractSearchItems(data: unknown): SearchResultItem[] {
  let rawList: unknown[] = [];
  if (Array.isArray(data)) {
    rawList = data;
  } else if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj.candidates)) rawList = obj.candidates;
    else if (Array.isArray(obj.items)) rawList = obj.items;
    else if (Array.isArray(obj.results)) rawList = obj.results;
  }

  const out: SearchResultItem[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    const idVal = readFiniteNumber(raw.tmdbId ?? raw.tmdb_id ?? raw.id);
    if (!idVal || idVal <= 0) continue;
    const tmdbId = Math.trunc(idVal);

    const releaseDate = readNonEmptyString(
      raw.releaseDate ?? raw.firstAirDate ?? raw.release_date ?? raw.first_air_date,
    );
    const year = parseYearFromDate(raw.year) ?? parseYearFromDate(releaseDate);
    const rawType = readNonEmptyString(raw.mediaType ?? raw.media_type)?.toLowerCase();
    const mediaType =
      rawType === "movie" || rawType === "tv" || rawType === "anime"
        ? rawType
        : raw.firstAirDate || raw.first_air_date || raw.name
          ? "tv"
          : "movie";

    const title =
      readNonEmptyString(raw.title ?? raw.name) ||
      readNonEmptyString(raw.originalTitle ?? raw.originalName ?? raw.original_title ?? raw.original_name) ||
      `TMDB #${tmdbId}`;
    const originalTitle = readNonEmptyString(
      raw.originalTitle ?? raw.originalName ?? raw.original_title ?? raw.original_name,
    );
    const posterPath = readNonEmptyString(raw.posterPath ?? raw.poster_path);
    const backdropPath = readNonEmptyString(raw.backdropPath ?? raw.backdrop_path);
    const overview = readNonEmptyString(raw.overview);
    const voteRaw = readFiniteNumber(raw.voteAverage ?? raw.vote_average);
    const voteAverage = voteRaw !== undefined && voteRaw > 0 ? voteRaw : undefined;
    const voteCountRaw = readFiniteNumber(raw.voteCount ?? raw.vote_count);
    const voteCount = voteCountRaw !== undefined && voteCountRaw >= 0 ? Math.trunc(voteCountRaw) : undefined;
    const inLibrary = Boolean(raw.inLibrary ?? raw.in_library);
    const seasons = Array.isArray(raw.seasons) ? (raw.seasons as TMDBSeasonSummary[]) : undefined;

    out.push({
      tmdbId,
      mediaType,
      title,
      originalTitle: originalTitle && originalTitle !== title ? originalTitle : undefined,
      year,
      releaseDate,
      overview,
      posterPath,
      backdropPath,
      voteAverage,
      voteCount,
      inLibrary,
      seasons,
    });
  }
  return out;
}

// ============================================================
// AI 助手 SSE 流式对话封装（同时兼容普通 JSON 响应，绝不抛出未捕获拒绝）
// ============================================================

export interface StreamAssistantChatParams {
  mode: "normal" | "setup";
  conversationId?: string;
  message: string;
  onDelta?: (delta: string) => void;
  onTool?: (toolName: string, detail?: string) => void;
  onConversationId?: (conversationId: string) => void;
  signal?: AbortSignal;
}

export interface StreamAssistantChatResult {
  ok: boolean;
  status: number;
  reply: string;
  conversationId?: string;
  error: string | null;
}

export async function streamAssistantChat(
  params: StreamAssistantChatParams,
): Promise<StreamAssistantChatResult> {
  try {
    const res = await fetch("/api/assistant/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      credentials: "same-origin",
      body: JSON.stringify({
        mode: params.mode,
        conversationId: params.conversationId || undefined,
        message: params.message,
        stream: true,
      }),
      signal: params.signal,
    });

    if (res.status === 401 && window.location.pathname !== "/login") {
      navigate("/login", true);
      return { ok: false, status: 401, reply: "", error: "登录状态已失效，请重新登录" };
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();

    if (!res.ok) {
      let serverMsg = "";
      if (contentType.includes("application/json")) {
        const errJson = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (errJson && typeof errJson.error === "string") serverMsg = errJson.error;
      } else {
        const errText = await res.text().catch(() => "");
        serverMsg = errText.trim().slice(0, 300);
      }
      return {
        ok: false,
        status: res.status,
        reply: "",
        error: serverMsg || formatHttpError(res.status),
      };
    }

    // 兼容普通 JSON 响应
    if (!contentType.includes("text/event-stream") || !res.body) {
      if (contentType.includes("application/json")) {
        const obj = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        const convId = readNonEmptyString(obj?.conversationId ?? obj?.conversation_id) || params.conversationId;
        if (convId) params.onConversationId?.(convId);
        if (Array.isArray(obj?.toolCallsExecuted)) {
          for (const t of obj.toolCallsExecuted) {
            if (t && typeof t === "object" && typeof (t as Record<string, unknown>).name === "string") {
              params.onTool?.((t as Record<string, unknown>).name as string);
            }
          }
        }
        const reply =
          readNonEmptyString(obj?.reply) ||
          readNonEmptyString(obj?.content) ||
          readNonEmptyString(obj?.message) ||
          "";
        if (reply) params.onDelta?.(reply);
        return { ok: true, status: res.status, reply, conversationId: convId, error: null };
      }
      const plain = (await res.text().catch(() => "")).trim();
      if (plain) params.onDelta?.(plain);
      return { ok: true, status: res.status, reply: plain, conversationId: params.conversationId, error: null };
    }

    // SSE 流式读取
    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let accumulated = "";
    let finalReply = "";
    let convId = params.conversationId;
    let streamErr: string | null = null;

    const handleBlock = (rawBlock: string) => {
      const lines = rawBlock.replace(/\r/g, "").split("\n");
      let eventType = "message";
      const dataLines: string[] = [];
      for (const line of lines) {
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          eventType = line.slice(6).trim() || "message";
        } else if (line.startsWith("data:")) {
          const val = line.slice(5);
          dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
        }
      }
      if (dataLines.length === 0) return;
      const rawData = dataLines.join("\n").trim();
      if (!rawData || rawData === "[DONE]") return;

      let parsed: Record<string, unknown> | null = null;
      try {
        const tmp = JSON.parse(rawData);
        if (tmp && typeof tmp === "object" && !Array.isArray(tmp)) {
          parsed = tmp as Record<string, unknown>;
        }
      } catch {
        // 纯文本块按增量内容处理
        accumulated += rawData;
        params.onDelta?.(rawData);
        return;
      }

      if (!parsed) return;

      const cid = readNonEmptyString(parsed.conversationId ?? parsed.conversation_id);
      if (cid) {
        convId = cid;
        params.onConversationId?.(cid);
      }

      if (typeof parsed.error === "string" && parsed.error.trim()) {
        streamErr = parsed.error.trim();
      }

      if (Array.isArray(parsed.toolCalls) && parsed.toolCalls.length > 0) {
        for (const item of parsed.toolCalls) {
          if (typeof item === "string" && item.trim()) {
            params.onTool?.(item.trim());
          } else if (item && typeof item === "object") {
            const tc = item as Record<string, unknown>;
            const name = readNonEmptyString(tc.name ?? tc.tool ?? tc.toolName);
            const detail = readNonEmptyString(tc.error ?? tc.status ?? tc.message);
            if (name) params.onTool?.(name, detail);
          }
        }
      } else {
        const toolField = parsed.tool ?? parsed.toolName ?? parsed.tool_name;
        if (eventType === "tool" || parsed.type === "tool" || toolField) {
          let toolName = "";
          let detail: string | undefined;
          if (typeof toolField === "string") {
            toolName = toolField;
          } else if (toolField && typeof toolField === "object") {
            const tf = toolField as Record<string, unknown>;
            toolName = readNonEmptyString(tf.name) || "工具";
            detail = readNonEmptyString(tf.status ?? tf.message);
          } else {
            toolName = readNonEmptyString(parsed.name) || "工具";
          }
          if (toolName) params.onTool?.(toolName, detail);
        }
      }

      if (typeof parsed.delta === "string" && parsed.delta.length > 0) {
        accumulated += parsed.delta;
        params.onDelta?.(parsed.delta);
      }

      const fullCandidate =
        typeof parsed.reply === "string" && parsed.reply.length > 0
          ? parsed.reply
          : typeof parsed.content === "string" && parsed.content.length > 0
            ? parsed.content
            : "";

      if (fullCandidate) {
        finalReply = fullCandidate;
        if (!accumulated) {
          accumulated = fullCandidate;
          params.onDelta?.(fullCandidate);
        }
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.search(/\r?\n\r?\n/);
        while (idx !== -1) {
          const sepMatch = buffer.slice(idx).match(/^\r?\n\r?\n/);
          const sepLen = sepMatch ? sepMatch[0].length : 2;
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + sepLen);
          handleBlock(block);
          idx = buffer.search(/\r?\n\r?\n/);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        handleBlock(buffer);
      }
    } finally {
      reader.releaseLock();
    }

    const reply = accumulated || finalReply;
    if (streamErr && !reply) {
      return { ok: false, status: res.status, reply: "", conversationId: convId, error: streamErr };
    }
    return { ok: true, status: res.status, reply, conversationId: convId, error: null };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      return { ok: false, status: 0, reply: "", conversationId: params.conversationId, error: "已取消本次对话请求" };
    }
    return {
      ok: false,
      status: 0,
      reply: "",
      conversationId: params.conversationId,
      error: "无法连接到巡影助手服务，请检查网络或服务状态",
    };
  }
}

// ============================================================
// 全局单例 SSE 总线（全站仅建立一条 /api/events 长连接）
// ============================================================

export type SSEStatus = "idle" | "connecting" | "open" | "closed";
type SSEListener = (evt: SSEEvent) => void;

const sseListeners = new Set<SSEListener>();
const statusListeners = new Set<(s: SSEStatus) => void>();
let eventSource: EventSource | null = null;
let sseStatus: SSEStatus = "idle";
let reconnectTimer: number | null = null;
let retryDelayMs = 1500;
let sseActive = false;

function setStatus(next: SSEStatus): void {
  sseStatus = next;
  statusListeners.forEach((fn) => fn(next));
}

function dispatchSSE(raw: MessageEvent<string>, eventType: string): void {
  let parsed: SSEEvent;
  try {
    const obj = JSON.parse(raw.data) as Partial<SSEEvent>;
    parsed = {
      id: obj.id,
      type: obj.type || eventType,
      accountId: obj.accountId,
      payload: obj.payload ?? obj,
      timestamp: obj.timestamp || new Date().toISOString(),
    };
  } catch {
    parsed = { type: eventType, payload: raw.data, timestamp: new Date().toISOString() };
  }
  sseListeners.forEach((fn) => {
    try {
      fn(parsed);
    } catch {
      // 单个监听器异常不得影响全局总线
    }
  });
}

const KNOWN_EVENTS = ["message", "log", "job", "activity", "notification", "library", "update", "ping"];

function connectSSE(): void {
  if (!sseActive || eventSource || typeof EventSource === "undefined") return;
  setStatus("connecting");
  const es = new EventSource("/api/events", { withCredentials: true });
  eventSource = es;

  es.onopen = () => {
    retryDelayMs = 1500;
    setStatus("open");
  };

  for (const name of KNOWN_EVENTS) {
    es.addEventListener(name, (ev) => dispatchSSE(ev as MessageEvent<string>, name));
  }

  es.onerror = () => {
    es.close();
    if (eventSource === es) eventSource = null;
    setStatus("closed");
    if (!sseActive || window.location.pathname === "/login") return;
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connectSSE();
    }, retryDelayMs);
    retryDelayMs = Math.min(retryDelayMs * 1.8, 15000);
  };
}

export function startGlobalSSE(): void {
  sseActive = true;
  connectSSE();
}

export function stopGlobalSSE(): void {
  sseActive = false;
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  setStatus("idle");
}

export function useSSEStatus(): SSEStatus {
  const [status, set] = useState<SSEStatus>(sseStatus);
  useEffect(() => {
    statusListeners.add(set);
    set(sseStatus);
    return () => {
      statusListeners.delete(set);
    };
  }, []);
  return status;
}

export function useSSE(onEvent: SSEListener, types?: string[]): void {
  const typeKey = types ? types.join(",") : "*";
  useEffect(() => {
    const allowed = types && types.length > 0 ? new Set(types) : null;
    const handler: SSEListener = (evt) => {
      if (!allowed || allowed.has(evt.type)) onEvent(evt);
    };
    sseListeners.add(handler);
    return () => {
      sseListeners.delete(handler);
    };
  }, [onEvent, typeKey]);
}

// ============================================================
// 全局前端异常捕获与自动上报（防刷限流 + 忽略未登录页面）
// ============================================================

let lastReportAt = 0;
let lastReportMsg = "";
let reporterInstalled = false;

export function reportClientLog(level: "info" | "warn" | "error", message: string): void {
  const clean = String(message || "").slice(0, 800);
  if (!clean) return;
  const now = Date.now();
  if (clean === lastReportMsg && now - lastReportAt < 5000) return;
  if (now - lastReportAt < 1000) return;
  lastReportAt = now;
  lastReportMsg = clean;

  if (window.location.pathname === "/login") return;
  void fetch("/api/system/logs/client", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ level, message: clean, path: window.location.pathname + window.location.search }),
  }).catch(() => undefined);
}

export function installClientErrorReporter(): void {
  if (reporterInstalled || typeof window === "undefined") return;
  reporterInstalled = true;

  window.addEventListener("error", (ev) => {
    const detail = ev.message || (ev.error instanceof Error ? ev.error.message : "前端运行时未知错误");
    reportClientLog("error", `[脚本异常] ${detail}`);
  });

  window.addEventListener("unhandledrejection", (ev) => {
    const reason = ev.reason instanceof Error ? ev.reason.message : String(ev.reason ?? "未知异步拒绝");
    reportClientLog("error", `[未捕获拒绝] ${reason}`);
    ev.preventDefault();
  });
}

// 公共格式化辅助函数
export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function formatUptime(sec?: number): string {
  if (!sec || sec < 0) return "—";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  if (m > 0) return `${m} 分 ${s} 秒`;
  return `${s} 秒`;
}

export function formatTime(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", { hour12: false });
}

export function posterUrl(path?: string, size = "w500"): string | null {
  if (!path) return null;
  if (path.startsWith("http://") || path.startsWith("https://") || path.startsWith("/")) {
    if (path.startsWith("/") && !path.startsWith("/api/")) {
      return `/api/tmdb/image/${size}${path}`;
    }
    return path;
  }
  return `/api/tmdb/image/${size}/${path}`;
}

export function mediaTypeLabel(t?: string): string {
  if (t === "movie") return "电影";
  if (t === "tv") return "剧集";
  if (t === "anime") return "动漫";
  return t || "影视";
}

export function workStatusLabel(s?: string): string {
  const map: Record<string, string> = {
    active: "追更中",
    tracking: "追更中",
    completed: "已完结",
    library: "已在库",
    missing: "缺集",
    pending: "待获取",
    paused: "已暂停",
    error: "异常",
  };
  return map[s || ""] || s || "未知";
}
