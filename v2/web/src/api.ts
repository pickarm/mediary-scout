import { useEffect, useState } from "preact/hooks";
import { navigate } from "./router";
import type { SSEEvent } from "./types";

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

// 极薄 fetch 封装：统一处理 401 跳登录、中文错误与后续阶段接口优雅降级，绝不抛出未捕获拒绝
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
          error: serverMsg || "该能力将在后续阶段接入",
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
  if (status === 409) return "操作冲突，请刷新后重试";
  if (status === 429) return "请求过于频繁，请稍后再试";
  if (status >= 500) return "服务端处理失败，请查看系统日志";
  return `请求失败（状态码 ${status}）`;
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

export function posterUrl(path?: string): string | null {
  if (!path) return null;
  if (path.startsWith("http://") || path.startsWith("https://") || path.startsWith("/")) {
    if (path.startsWith("/") && !path.startsWith("/api/")) {
      return `/api/tmdb/image/w500${path}`;
    }
    return path;
  }
  return `/api/tmdb/image/w500/${path}`;
}

export function mediaTypeLabel(t?: string): string {
  if (t === "movie") return "电影";
  if (t === "tv") return "剧集";
  if (t === "anime") return "动漫";
  return t || "影视";
}

export function workStatusLabel(s?: string): string {
  const map: Record<string, string> = {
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
