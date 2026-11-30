"use client";

import { useEffect } from "react";
import {
  getLastSeen,
  maxIsoTimestamp,
  NOTIFICATIONS_SEEN_EVENT,
  setLastSeen,
} from "../lib/notifications-seen";

/**
 * 标记通知页中晚于当前已读水位的卡片为 NEW；支持通过「一键已读」按钮即时清除。
 */
export function NotificationsSeenMarker({ serverLastSeen = "" }: { serverLastSeen?: string }) {
  useEffect(() => {
    let tries = 0;

    const applyMarks = () => {
      const effectiveSeen = maxIsoTimestamp(getLastSeen(), serverLastSeen);
      if (serverLastSeen) setLastSeen(effectiveSeen);
      const cards = Array.from(document.querySelectorAll<HTMLElement>("[data-created-at]"));
      if (cards.length === 0 && tries < 20) {
        tries += 1;
        window.setTimeout(applyMarks, 150);
        return;
      }
      for (const card of cards) {
        const createdAt = card.dataset.createdAt ?? "";
        if (createdAt && createdAt > effectiveSeen) {
          card.classList.add("is-new");
        } else {
          card.classList.remove("is-new");
        }
      }
    };

    applyMarks();
    window.addEventListener(NOTIFICATIONS_SEEN_EVENT, applyMarks);
    return () => window.removeEventListener(NOTIFICATIONS_SEEN_EVENT, applyMarks);
  }, [serverLastSeen]);

  return null;
}
