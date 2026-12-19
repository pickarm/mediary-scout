"use client";

import { useCallback, useEffect, useState } from "react";
import { isDemoModeClient } from "../lib/demo-mode";
import { DEMO_ACQUIRED_EVENT, demoSessionNotifications, listDemoAcquisitions } from "../lib/demo-session";
import { getLastSeen, maxIsoTimestamp, NOTIFICATIONS_SEEN_EVENT } from "../lib/notifications-seen";

export const NOTIFICATIONS_META_EVENT = "mt:notifications-meta";

export interface NotificationsMetaDetail {
  createdAts: string[];
  lastSeen: string;
  storageId?: string | undefined;
}

export function NotificationsNavBadge({ storageId }: { storageId?: string | undefined }) {
  const [createdAts, setCreatedAts] = useState<string[]>([]);
  const [serverLastSeen, setServerLastSeen] = useState("");
  const [clientSeenRevision, setClientSeenRevision] = useState(0);
  const [demoUnread, setDemoUnread] = useState(0);

  const poll = useCallback(async () => {
    try {
      const url = storageId
        ? `/api/notifications/meta?w=${encodeURIComponent(storageId)}`
        : "/api/notifications/meta";
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as { createdAts?: string[]; lastSeen?: string };
      const detail: NotificationsMetaDetail = {
        createdAts: Array.isArray(data.createdAts) ? data.createdAts : [],
        lastSeen: typeof data.lastSeen === "string" ? data.lastSeen : "",
        ...(storageId ? { storageId } : {}),
      };
      setCreatedAts(detail.createdAts);
      setServerLastSeen(detail.lastSeen);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent<NotificationsMetaDetail>(NOTIFICATIONS_META_EVENT, { detail }));
      }
    } catch {
      // transient
    }
  }, [storageId]);

  useEffect(() => {
    let alive = true;
    const runPoll = () => {
      if (alive) void poll();
    };
    const onSeen = () => {
      setClientSeenRevision((v) => v + 1);
      if (alive) void poll();
    };
    runPoll();
    const id = setInterval(runPoll, 8000);
    window.addEventListener(NOTIFICATIONS_SEEN_EVENT, onSeen);
    return () => {
      alive = false;
      clearInterval(id);
      window.removeEventListener(NOTIFICATIONS_SEEN_EVENT, onSeen);
    };
  }, [poll]);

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
