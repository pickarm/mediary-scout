"use client";

import { useEffect, useState } from "react";
import { isDemoModeClient } from "../lib/demo-mode";
import { DEMO_ACQUIRED_EVENT, demoSessionNotifications, listDemoAcquisitions } from "../lib/demo-session";
import { getLastSeen, maxIsoTimestamp, NOTIFICATIONS_SEEN_EVENT } from "../lib/notifications-seen";

export const NOTIFICATIONS_META_EVENT = "mt:notifications-meta";

export interface NotificationsMetaDetail {
  createdAts: string[];
  lastSeen: string;
  storageId?: string | undefined;
  totalCount?: number | undefined;
  headIds?: string[] | undefined;
  feedDigest?: string | undefined;
}

let lastNotificationsMetaDetail: NotificationsMetaDetail | null = null;

export function getLastNotificationsMetaDetail(): NotificationsMetaDetail | null {
  return lastNotificationsMetaDetail;
}

export function NotificationsNavBadge({ storageId }: { storageId?: string | undefined }) {
  const [createdAts, setCreatedAts] = useState<string[]>([]);
  const [serverLastSeen, setServerLastSeen] = useState("");
  const [clientSeenRevision, setClientSeenRevision] = useState(0);
  const [demoUnread, setDemoUnread] = useState(0);

  useEffect(() => {
    let alive = true;
    let activeController: AbortController | null = null;

    const runPoll = async () => {
      if (!alive || (typeof document !== "undefined" && document.visibilityState === "hidden")) {
        return;
      }
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      try {
        const url = storageId
          ? `/api/notifications/meta?w=${encodeURIComponent(storageId)}`
          : "/api/notifications/meta";
        const res = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (!alive || controller.signal.aborted || !res.ok) return;
        const data = (await res.json()) as {
          createdAts?: unknown;
          lastSeen?: unknown;
          totalCount?: unknown;
          headIds?: unknown;
          feedDigest?: unknown;
        };
        if (!alive || controller.signal.aborted) return;
        const detail: NotificationsMetaDetail = {
          createdAts: Array.isArray(data.createdAts)
            ? data.createdAts.filter((item): item is string => typeof item === "string")
            : [],
          lastSeen: typeof data.lastSeen === "string" ? data.lastSeen : "",
          ...(storageId ? { storageId } : {}),
          ...(typeof data.totalCount === "number" && Number.isFinite(data.totalCount)
            ? { totalCount: Math.max(0, Math.floor(data.totalCount)) }
            : {}),
          ...(Array.isArray(data.headIds)
            ? { headIds: data.headIds.filter((item): item is string => typeof item === "string") }
            : {}),
          ...(typeof data.feedDigest === "string" && data.feedDigest.length > 0
            ? { feedDigest: data.feedDigest }
            : {}),
        };
        lastNotificationsMetaDetail = detail;
        setCreatedAts(detail.createdAts);
        setServerLastSeen(detail.lastSeen);
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent<NotificationsMetaDetail>(NOTIFICATIONS_META_EVENT, { detail }));
        }
      } catch {
        // transient network error or abort on workspace switch
      } finally {
        if (activeController === controller) {
          activeController = null;
        }
      }
    };

    const onSeen = () => {
      setClientSeenRevision((v) => v + 1);
      if (alive) void runPoll();
    };
    const onVisibility = () => {
      if (alive && document.visibilityState === "visible") {
        void runPoll();
      }
    };

    void runPoll();
    const id = setInterval(() => {
      void runPoll();
    }, 8000);
    window.addEventListener(NOTIFICATIONS_SEEN_EVENT, onSeen);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      activeController?.abort();
      clearInterval(id);
      window.removeEventListener(NOTIFICATIONS_SEEN_EVENT, onSeen);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [storageId]);

  useEffect(() => {
    if (!isDemoModeClient()) {
      return;
    }
    const recompute = () => {
      const effectiveSeen = maxIsoTimestamp(getLastSeen(), serverLastSeen);
      const unread = demoSessionNotifications(listDemoAcquisitions()).filter(
        (n) => n.createdAt > effectiveSeen,
      ).length;
      setDemoUnread(unread);
    };
    recompute();
    const id = window.setInterval(recompute, 2000);
    window.addEventListener(DEMO_ACQUIRED_EVENT, recompute);
    window.addEventListener(NOTIFICATIONS_SEEN_EVENT, recompute);
    return () => {
      window.clearInterval(id);
      window.removeEventListener(DEMO_ACQUIRED_EVENT, recompute);
      window.removeEventListener(NOTIFICATIONS_SEEN_EVENT, recompute);
    };
  }, [serverLastSeen]);

  void clientSeenRevision;
  const effectiveLastSeen = maxIsoTimestamp(getLastSeen(), serverLastSeen);
  const count = createdAts.filter((createdAt) => createdAt > effectiveLastSeen).length;
  const total = count + demoUnread;
  if (total === 0) {
    return null;
  }
  return <span className="nav-badge nav-badge-alert" data-testid="notifications-unread-badge">{total}</span>;
}
