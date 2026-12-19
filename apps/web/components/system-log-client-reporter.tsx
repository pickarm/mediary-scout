"use client";

import { useEffect } from "react";
import { describeOperationFromRequest } from "../lib/system-log-redact";

const REPORT_ENDPOINT = "/api/system/logs/client";
const DEDUPE_WINDOW_MS = 3_000;
const MAX_REPORTS_PER_MINUTE = 30;
const SKIP_GET_PATHS = [
  "/api/health",
  "/api/activity/meta",
  "/api/notifications/meta",
  "/api/library/progress",
  "/api/library/execution-stream",
];

interface ClientLogPayload {
  level: "info" | "warn" | "error";
  category: "auth" | "drive" | "library" | "acquire" | "settings" | "messaging" | "client" | "system";
  action: string;
  message: string;
  path?: string;
  method?: string;
  statusCode?: number;
  durationMs?: number;
  errorName?: string;
  errorDigest?: string;
  stack?: string;
  pagePath?: string;
  context?: Record<string, unknown>;
}

const recentSignatures = new Map<string, number>();
let windowStart = 0;
let windowCount = 0;
let reporterInstalled = false;

function shouldThrottle(signature: string): boolean {
  const now = Date.now();
  if (now - windowStart >= 60_000) {
    windowStart = now;
    windowCount = 0;
  }
  if (windowCount >= MAX_REPORTS_PER_MINUTE) return true;
  const last = recentSignatures.get(signature);
  if (last !== undefined && now - last < DEDUPE_WINDOW_MS) return true;
  recentSignatures.set(signature, now);
  if (recentSignatures.size > 100) {
    for (const [key, ts] of recentSignatures) {
      if (now - ts >= DEDUPE_WINDOW_MS) recentSignatures.delete(key);
    }
  }
  windowCount += 1;
  return false;
}

export function reportClientSystemLog(payload: ClientLogPayload, originalFetch?: typeof fetch): void {
  try {
    const signature = `${payload.level}|${payload.action}|${payload.path ?? ""}|${payload.statusCode ?? ""}|${payload.message.slice(0, 120)}`;
    if (shouldThrottle(signature)) return;
    const sender = originalFetch ?? window.fetch.bind(window);
    void sender(REPORT_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...payload,
        pagePath: payload.pagePath ?? `${window.location.pathname}${window.location.search}`,
      }),
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    // 日志上报完全静默，不影响界面交互
  }
}

function shouldSkipGetPath(pathname: string): boolean {
  if (SKIP_GET_PATHS.some((prefix) => pathname.startsWith(prefix))) return true;
  if (pathname.includes("/qrcode/status")) return true;
  return false;
}

function resolveRequestUrl(input: RequestInfo | URL): URL | null {
  try {
    if (typeof input === "string") return new URL(input, window.location.origin);
    if (input instanceof URL) return input;
    return new URL(input.url, window.location.origin);
  } catch {
    return null;
  }
}

export function SystemLogClientReporter() {
  useEffect(() => {
    if (reporterInstalled || typeof window === "undefined") return;
    reporterInstalled = true;

    const nativeFetch = window.fetch.bind(window);

    const handleError = (event: ErrorEvent | Event) => {
      const target = event.target;
      if (target && target !== window && target instanceof HTMLElement) {
        if (target instanceof HTMLImageElement) {
          const rawSrc = target.getAttribute("src") ?? target.src ?? "";
          if (!rawSrc) return;
          try {
            const url = new URL(rawSrc, window.location.origin);
            if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/")) return;
            reportClientSystemLog(
              {
                level: "error",
                category: url.pathname.includes("/guangya/") || url.pathname.includes("/quark/") || url.pathname.includes("/uc/") || url.pathname.includes("/115/") || url.pathname.includes("/123/") || url.pathname.includes("/tianyi/")
                  ? "drive"
                  : "client",
                action: "页面图片加载失败",
                message: `图片资源加载失败：${target.alt || url.pathname}`,
                path: `${url.pathname}${url.search}`,
                method: "GET",
              },
              nativeFetch,
            );
          } catch {
            // 忽略异常图片地址
          }
        }
        return;
      }

      if (event instanceof ErrorEvent) {
        const message = event.message || event.error?.message || "前端脚本运行错误";
        reportClientSystemLog(
          {
            level: "error",
            category: "client",
            action: "浏览器脚本报错",
            message,
            ...(event.error instanceof Error && event.error.name ? { errorName: event.error.name } : {}),
            ...(event.error instanceof Error && event.error.stack ? { stack: event.error.stack } : {}),
            context: {
              ...(event.filename ? { filename: event.filename } : {}),
              ...(event.lineno ? { lineno: event.lineno } : {}),
              ...(event.colno ? { colno: event.colno } : {}),
            },
          },
          nativeFetch,
        );
      }
    };

    const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      const err = reason instanceof Error ? reason : null;
      const message = err ? err.message : String(reason ?? "未处理的浏览器异步错误");
      if (message.includes("AbortError") || err?.name === "AbortError") return;
      reportClientSystemLog(
        {
          level: "error",
          category: "client",
          action: "浏览器异步请求异常",
          message,
          ...(err?.name ? { errorName: err.name } : {}),
          ...(err?.stack ? { stack: err.stack } : {}),
        },
        nativeFetch,
      );
    };

    const wrappedFetch: typeof window.fetch = async (input, init) => {
      const url = resolveRequestUrl(input);
      const isSameOriginApi = Boolean(
        url && url.origin === window.location.origin && url.pathname.startsWith("/api/"),
      );
      if (!isSameOriginApi || !url || url.pathname.startsWith("/api/system/logs")) {
        return nativeFetch(input, init);
      }
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const skipRoutineGet = method === "GET" && shouldSkipGetPath(url.pathname);
      const startedAt = performance.now();

      try {
        const response = await nativeFetch(input, init);
        const durationMs = Math.round(performance.now() - startedAt);
        const pathWithQuery = `${url.pathname}${url.search}`;
        if (response.status >= 400) {
          const described = describeOperationFromRequest(method, url.pathname, false);
          void response
            .clone()
            .text()
            .then((text) => {
              const snippet = text.trim().slice(0, 300);
              reportClientSystemLog(
                {
                  level: response.status === 401 ? "warn" : "error",
                  category: described.category,
                  action: `${described.action}失败`,
                  message: snippet
                    ? `HTTP ${response.status}：${snippet}`
                    : `请求返回异常状态码 HTTP ${response.status}`,
                  path: pathWithQuery,
                  method,
                  statusCode: response.status,
                  durationMs,
                },
                nativeFetch,
              );
            })
            .catch(() => undefined);
        } else if (!skipRoutineGet && method !== "GET" && method !== "HEAD") {
          const described = describeOperationFromRequest(method, url.pathname, false);
          reportClientSystemLog(
            {
              level: "info",
              category: described.category,
              action: described.action,
              message: `已完成 ${method} ${url.pathname}（HTTP ${response.status}，耗时 ${durationMs} ms）`,
              path: pathWithQuery,
              method,
              statusCode: response.status,
              durationMs,
            },
            nativeFetch,
          );
        }
        return response;
      } catch (error) {
        const err = error instanceof Error ? error : null;
        if (err?.name !== "AbortError") {
          const durationMs = Math.round(performance.now() - startedAt);
          const described = describeOperationFromRequest(method, url.pathname, false);
          reportClientSystemLog(
            {
              level: "error",
              category: described.category,
              action: `${described.action}网络异常`,
              message: err?.message || "浏览器请求接口失败",
              path: `${url.pathname}${url.search}`,
              method,
              durationMs,
              ...(err?.name ? { errorName: err.name } : {}),
            },
            nativeFetch,
          );
        }
        throw error;
      }
    };

    window.addEventListener("error", handleError, true);
    window.addEventListener("unhandledrejection", handleUnhandledRejection);
    window.fetch = wrappedFetch;

    return () => {
      window.removeEventListener("error", handleError, true);
      window.removeEventListener("unhandledrejection", handleUnhandledRejection);
      window.fetch = nativeFetch;
      reporterInstalled = false;
    };
  }, []);

  return null;
}
