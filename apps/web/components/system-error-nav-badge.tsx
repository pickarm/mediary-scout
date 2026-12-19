"use client";

import { useEffect, useRef, useState } from "react";

export const SYSTEM_ERRORS_SEEN_EVENT = "mt:system-errors-seen";

export interface SystemErrorMetaResponse {
  unreadCount: number;
  latestAt: string | null;
  latestSummary?: string | null;
  lastSeenAt: string | null;
  totalRecentErrors: number;
}

const POLL_INTERVAL_MS = 15_000;
const AUTH_RETRY_COOLDOWN_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * 侧栏「系统信息」未读新报错红色角标。
 * 每 15 秒轻量轮询 `/api/system/logs/meta`；页面不可见时暂停，
 * 遇 403 停用轮询，遇 401 暂停高频轮询并允许回前台低频重探恢复；
 * 监听 `mt:system-errors-seen` 自定义事件即时清零。
 */
export function SystemErrorNavBadge({
  visibleWhen = "always",
}: {
  visibleWhen?: "mobile" | "desktop" | "always" | undefined;
}) {
  const [matchesBreakpoint, setMatchesBreakpoint] = useState(visibleWhen === "always");
  const [unreadCount, setUnreadCount] = useState(0);
  const [latestSummary, setLatestSummary] = useState<string | null>(null);
  const seenEpochRef = useRef(0);
  const deniedRef = useRef(false);
  const authPausedRef = useRef(false);
  const lastAuthProbeAtRef = useRef(0);

  useEffect(() => {
    if (visibleWhen === "always") {
      setMatchesBreakpoint(true);
      return;
    }
    const mq = window.matchMedia("(max-width: 860px)");
    const sync = () => {
      const next = visibleWhen === "mobile" ? mq.matches : !mq.matches;
      setMatchesBreakpoint(next);
      if (!next) {
        seenEpochRef.current += 1;
        setUnreadCount(0);
        setLatestSummary(null);
      }
    };
    sync();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", sync);
      return () => mq.removeEventListener("change", sync);
    }
    mq.addListener(sync);
    return () => mq.removeListener(sync);
  }, [visibleWhen]);

  useEffect(() => {
    if (!matchesBreakpoint || deniedRef.current) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeController: AbortController | null = null;

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const scheduleNext = () => {
      clearTimer();
      if (
        !alive ||
        deniedRef.current ||
        authPausedRef.current ||
        document.visibilityState === "hidden"
      ) {
        return;
      }
      timer = setTimeout(() => {
        void poll();
      }, POLL_INTERVAL_MS);
    };

    const poll = async () => {
      clearTimer();
      if (!alive || deniedRef.current) return;
      if (document.visibilityState === "hidden") return;

      const epochAtStart = seenEpochRef.current;
      const controller = new AbortController();
      activeController?.abort();
      activeController = controller;
      const abortTimer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      try {
        const res = await fetch("/api/system/logs/meta", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (res.status === 403) {
          deniedRef.current = true;
          authPausedRef.current = false;
          if (alive) {
            setUnreadCount(0);
            setLatestSummary(null);
          }
          return;
        }
        if (res.status === 401) {
          // 401 可能是瞬时会话过期：暂停高频轮询，允许页面回前台低频重探
          authPausedRef.current = true;
          lastAuthProbeAtRef.current = Date.now();
          if (alive) {
            setUnreadCount(0);
            setLatestSummary(null);
          }
          return;
        }
        if (!res.ok) return;
        authPausedRef.current = false;
        const data = (await res.json()) as Partial<SystemErrorMetaResponse>;
        if (!alive || seenEpochRef.current !== epochAtStart) return;
        const count = typeof data.unreadCount === "number" && Number.isFinite(data.unreadCount)
          ? Math.max(0, Math.floor(data.unreadCount))
          : 0;
        setUnreadCount(count);
        setLatestSummary(typeof data.latestSummary === "string" ? data.latestSummary : null);
      } catch {
        // 瞬时网络波动或超时保持当前角标状态，待下次周期恢复
      } finally {
        clearTimeout(abortTimer);
        if (activeController === controller) {
          activeController = null;
        }
        scheduleNext();
      }
    };

    const handleVisibilityChange = () => {
      if (!alive || deniedRef.current) return;
      if (document.visibilityState === "hidden") {
        clearTimer();
        activeController?.abort();
        return;
      }
      if (
        authPausedRef.current &&
        Date.now() - lastAuthProbeAtRef.current < AUTH_RETRY_COOLDOWN_MS
      ) {
        return;
      }
      void poll();
    };

    const handleErrorsSeen = () => {
      seenEpochRef.current += 1;
      activeController?.abort();
      setUnreadCount(0);
      setLatestSummary(null);
      scheduleNext();
    };

    void poll();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener(SYSTEM_ERRORS_SEEN_EVENT, handleErrorsSeen);
    return () => {
      alive = false;
      clearTimer();
      activeController?.abort();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener(SYSTEM_ERRORS_SEEN_EVENT, handleErrorsSeen);
    };
  }, [matchesBreakpoint]);

  if (!matchesBreakpoint || unreadCount <= 0) {
    return null;
  }

  const label = unreadCount > 99 ? "99+" : String(unreadCount);
  const title = latestSummary
    ? `有 ${unreadCount} 条未读新报错，最新：${latestSummary}`
    : `有 ${unreadCount} 条未读新报错`;

  return (
    <span
      className="nav-badge nav-badge-alert"
      data-testid="system-errors-unread-badge"
      aria-label={`有 ${unreadCount} 条未读新报错`}
      title={title}
    >
      {label}
    </span>
  );
}
