"use client";

import { useState } from "react";
import { CheckCheck, LoaderCircle } from "lucide-react";
import { setLastSeen } from "../lib/notifications-seen";

export function NotificationsMarkAllReadButton({ newestCreatedAt }: { newestCreatedAt?: string }) {
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState<string | null>(null);

  const handleMarkAllRead = async () => {
    if (busy) return;
    setBusy(true);
    setStatusText(null);
    try {
      const nowIso = new Date().toISOString();
      const targetSeenAt = newestCreatedAt && newestCreatedAt > nowIso ? newestCreatedAt : nowIso;
      const res = await fetch("/api/notifications/read-all", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ seenAt: targetSeenAt }),
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { error?: string };
        setStatusText(payload.error ?? "标记已读失败");
        return;
      }
      const data = (await res.json()) as { lastSeen?: string };
      const finalSeen = data.lastSeen && data.lastSeen > targetSeenAt ? data.lastSeen : targetSeenAt;
      setLastSeen(finalSeen);
      for (const card of document.querySelectorAll<HTMLElement>("[data-created-at].is-new")) {
        card.classList.remove("is-new");
      }
      setStatusText("已全部标为已读");
    } catch {
      setStatusText("网络异常，请重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
      {statusText && (
        <span style={{ fontSize: 12, color: "var(--accent)", fontWeight: 600 }} data-testid="mark-all-read-status">
          {statusText}
        </span>
      )}
      <button
        type="button"
        className="secondary-button"
        data-testid="btn-mark-all-read"
        onClick={() => void handleMarkAllRead()}
        disabled={busy}
      >
        {busy ? <LoaderCircle size={14} className="spin" aria-hidden /> : <CheckCheck size={14} aria-hidden />}
        {busy ? "处理中…" : "一键已读"}
      </button>
    </div>
  );
}
