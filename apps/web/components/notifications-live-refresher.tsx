"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import {
  getLastNotificationsMetaDetail,
  NOTIFICATIONS_META_EVENT,
  type NotificationsMetaDetail,
} from "./notifications-nav-badge";

const META_WINDOW_LIMIT = 50;
const REFRESH_DEBOUNCE_MS = 400;

export interface NotificationsFeedSnapshot {
  latestCreatedAt: string;
  count: number;
  feedDigest?: string | undefined;
}

/**
 * 纯比对逻辑：判断 `/api/notifications/meta` 广播的最新摘要是否需要触发页面无闪烁刷新。
 * - 双方均有 `feedDigest` 时直接比对摘要，精确捕捉删除非最新条与同毫秒新增，且稳态无死循环；
 * - 若只提供 `totalCount`（与页面 limit=100 对齐），则同时比较最新时间与总数；
 * - 若未提供上述新字段（兼容旧调用方），则按 meta 上限 50 条回退比对。
 */
export function shouldRefreshNotificationsFeed(
  current: NotificationsFeedSnapshot,
  incoming: Pick<NotificationsMetaDetail, "createdAts" | "storageId" | "totalCount" | "feedDigest">,
  activeStorageId?: string | undefined,
): boolean {
  const incomingScope = incoming.storageId ?? "";
  const currentScope = activeStorageId ?? "";
  if (incomingScope !== currentScope) {
    return false;
  }

  if (current.feedDigest && incoming.feedDigest) {
    return incoming.feedDigest !== current.feedDigest;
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

  if (typeof incoming.totalCount === "number" && Number.isFinite(incoming.totalCount)) {
    return incoming.totalCount !== current.count;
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
 * 复用侧栏 `NotificationsNavBadge` 每 8 秒拉取及回前台轻量探测后派发的 `mt:notifications-meta` 事件，
 * 仅在检测到数据真正变化或用户点击「立即刷新」时执行 `router.refresh()`。
 */
export function NotificationsLiveRefresher({
  latestCreatedAt,
  count,
  feedDigest,
  storageId,
}: {
  latestCreatedAt: string;
  count: number;
  feedDigest?: string | undefined;
  storageId?: string | undefined;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [autoNotice, setAutoNotice] = useState<string | null>(null);
  const snapshotRef = useRef<NotificationsFeedSnapshot>({ latestCreatedAt, count, feedDigest });
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingRefreshRef = useRef<{ reason: "auto" | "manual"; baselineKey: string } | null>(null);
  const wasPendingRef = useRef(false);

  const currentKey = `${latestCreatedAt}|${count}|${feedDigest ?? ""}`;

  useLayoutEffect(() => {
    snapshotRef.current = { latestCreatedAt, count, feedDigest };
  }, [latestCreatedAt, count, feedDigest]);

  useEffect(() => {
    if (isPending) {
      wasPendingRef.current = true;
      return;
    }
    if (!wasPendingRef.current) return;
    wasPendingRef.current = false;
    const pending = pendingRefreshRef.current;
    if (!pending) return;
    pendingRefreshRef.current = null;

    setLastSyncedAt(Date.now());
    if (pending.reason === "auto") {
      setAutoNotice(
        currentKey !== pending.baselineKey ? "检测到新变化，已自动同步" : "已核对最新通知",
      );
    } else {
      setAutoNotice(null);
    }
  }, [isPending, currentKey]);

  const triggerRefresh = useCallback(
    (reason: "auto" | "manual") => {
      if (debounceTimerRef.current !== undefined) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
      pendingRefreshRef.current = { reason, baselineKey: currentKey };
      startTransition(() => {
        router.refresh();
      });
    },
    [router, currentKey],
  );

  const scheduleRefresh = useCallback(() => {
    if (debounceTimerRef.current !== undefined) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = undefined;
      triggerRefresh("auto");
    }, REFRESH_DEBOUNCE_MS);
  }, [triggerRefresh]);

  useEffect(() => {
    const checkDetail = (detail: NotificationsMetaDetail | null | undefined) => {
      if (document.visibilityState === "hidden") return;
      if (!detail || !Array.isArray(detail.createdAts)) return;
      if (shouldRefreshNotificationsFeed(snapshotRef.current, detail, storageId)) {
        scheduleRefresh();
      }
    };

    // 挂载时立即读取侧栏已派发的最近一次事件快照，避免 Suspense 晚挂载白等 8 秒
    checkDetail(getLastNotificationsMetaDetail());

    const handleMeta = (event: Event) => {
      const customEvent = event as CustomEvent<NotificationsMetaDetail>;
      checkDetail(customEvent.detail);
    };

    window.addEventListener(NOTIFICATIONS_META_EVENT, handleMeta);
    return () => {
      if (debounceTimerRef.current !== undefined) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
      window.removeEventListener(NOTIFICATIONS_META_EVENT, handleMeta);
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
