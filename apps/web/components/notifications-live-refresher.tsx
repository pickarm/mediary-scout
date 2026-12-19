"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { NOTIFICATIONS_META_EVENT, type NotificationsMetaDetail } from "./notifications-nav-badge";

const META_WINDOW_LIMIT = 50;
const REFRESH_DEBOUNCE_MS = 400;
const VISIBILITY_REFRESH_COOLDOWN_MS = 3_000;

export interface NotificationsFeedSnapshot {
  latestCreatedAt: string;
  count: number;
}

/**
 * 纯比对逻辑：判断 `/api/notifications/meta` 广播的最新摘要是否需要触发页面无闪烁刷新。
 * 兼容 meta 上限 50 条与通知页上限 100 条的差异，避免通知 >= 50 条时陷入死循环刷新。
 */
export function shouldRefreshNotificationsFeed(
  current: NotificationsFeedSnapshot,
  incoming: Pick<NotificationsMetaDetail, "createdAts" | "storageId">,
  activeStorageId?: string | undefined,
): boolean {
  const incomingScope = incoming.storageId ?? "";
  const currentScope = activeStorageId ?? "";
  if (incomingScope !== currentScope) {
    return false;
  }

  let incomingLatest = "";
  for (const ts of incoming.createdAts) {
    if (typeof ts === "string" && ts > incomingLatest) {
      incomingLatest = ts;
    }
  }

  const currentMs = current.latestCreatedAt ? Date.parse(current.latestCreatedAt) : NaN;
  const incomingMs = incomingLatest ? Date.parse(incomingLatest) : NaN;
  if (Number.isFinite(incomingMs)) {
    if (!Number.isFinite(currentMs) || incomingMs > currentMs) {
      return true;
    }
  } else if (incomingLatest && incomingLatest > current.latestCreatedAt) {
    return true;
  }

  const incomingCount = incoming.createdAts.length;
  if (incomingCount < META_WINDOW_LIMIT && incomingCount !== current.count) {
    return true;
  }
  if (incomingCount === META_WINDOW_LIMIT && current.count < META_WINDOW_LIMIT) {
    return true;
  }
  return false;
}

function formatSyncTime(ts: number): string {
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date(ts));
  } catch {
    return "";
  }
}

/**
 * 通知页实时自动刷新条。
 * 复用侧栏 `NotificationsNavBadge` 每 8 秒拉取后派发的 `mt:notifications-meta` 事件（零额外后端请求），
 * 并在标签页回到前台时做温和同步。
 */
export function NotificationsLiveRefresher({
  latestCreatedAt,
  count,
  storageId,
}: {
  latestCreatedAt: string;
  count: number;
  storageId?: string | undefined;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [autoNotice, setAutoNotice] = useState<string | null>(null);
  const snapshotRef = useRef<NotificationsFeedSnapshot>({ latestCreatedAt, count });
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastRefreshTriggerRef = useRef<number>(0);

  useEffect(() => {
    snapshotRef.current = { latestCreatedAt, count };
  }, [latestCreatedAt, count]);

  const triggerRefresh = useCallback(
    (reason: "auto" | "visibility" | "manual") => {
      if (debounceTimerRef.current !== undefined) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
      const now = Date.now();
      lastRefreshTriggerRef.current = now;
      if (reason === "auto") {
        setAutoNotice("检测到新通知，已自动同步");
      } else if (reason === "visibility") {
        setAutoNotice("已恢复前台并同步最新通知");
      } else {
        setAutoNotice(null);
      }
      startTransition(() => {
        router.refresh();
      });
      setLastSyncedAt(now);
    },
    [router],
  );

  const scheduleRefresh = useCallback(
    (reason: "auto" | "visibility") => {
      if (debounceTimerRef.current !== undefined) {
        clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = undefined;
        triggerRefresh(reason);
      }, REFRESH_DEBOUNCE_MS);
    },
    [triggerRefresh],
  );

  useEffect(() => {
    const handleMeta = (event: Event) => {
      if (document.visibilityState === "hidden") return;
      const customEvent = event as CustomEvent<NotificationsMetaDetail>;
      const detail = customEvent.detail;
      if (!detail || !Array.isArray(detail.createdAts)) return;
      if (shouldRefreshNotificationsFeed(snapshotRef.current, detail, storageId)) {
        scheduleRefresh("auto");
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastRefreshTriggerRef.current < VISIBILITY_REFRESH_COOLDOWN_MS) return;
      scheduleRefresh("visibility");
    };

    window.addEventListener(NOTIFICATIONS_META_EVENT, handleMeta);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      if (debounceTimerRef.current !== undefined) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
      window.removeEventListener(NOTIFICATIONS_META_EVENT, handleMeta);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [scheduleRefresh, storageId]);

  const statusText = isPending
    ? "正在同步最新通知…"
    : autoNotice && lastSyncedAt
      ? `${autoNotice} · ${formatSyncTime(lastSyncedAt)}`
      : lastSyncedAt
        ? `实时同步中 · 上次更新 ${formatSyncTime(lastSyncedAt)}`
        : "实时同步中";

  return (
    <div
      data-testid="notifications-live-bar"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
        marginBottom: 14,
        padding: "8px 12px",
        borderRadius: "var(--radius-card, 8px)",
        border: "1px solid var(--divider, #2a2a2a)",
        background: "rgba(255, 255, 255, 0.025)",
      }}
    >
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 8,
          minWidth: 0,
          fontSize: 12,
          color: isPending ? "var(--text, #fff)" : "var(--text-muted, #b3b3b3)",
        }}
        role="status"
        aria-live="polite"
      >
        <span
          aria-hidden
          style={{
            width: 8,
            height: 8,
            borderRadius: "50%",
            flexShrink: 0,
            background: isPending ? "var(--warning, #ffa42b)" : "var(--accent, #1ed760)",
            boxShadow: isPending
              ? "0 0 0 3px rgba(255, 164, 43, 0.2)"
              : "0 0 0 3px rgba(30, 215, 96, 0.18)",
          }}
        />
        <span>{statusText}</span>
      </div>
      <button
        type="button"
        className="secondary-button"
        onClick={() => triggerRefresh("manual")}
        disabled={isPending}
        style={{ padding: "5px 12px", fontSize: 12 }}
      >
        <RefreshCw size={13} className={isPending ? "spin" : undefined} aria-hidden />
        {isPending ? "刷新中…" : "立即刷新"}
      </button>
    </div>
  );
}
