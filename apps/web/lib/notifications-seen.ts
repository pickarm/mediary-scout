export const LAST_SEEN_KEY = "mt_notifications_last_seen";
export const NOTIFICATIONS_SEEN_EVENT = "mt-notifications-seen-changed";

export function maxIsoTimestamp(left: string | null | undefined, right: string | null | undefined): string {
  const a = left?.trim() ?? "";
  const b = right?.trim() ?? "";
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

export function getLastSeen(): string {
  try {
    return localStorage.getItem(LAST_SEEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setLastSeen(value: string): void {
  try {
    const current = localStorage.getItem(LAST_SEEN_KEY) ?? "";
    const next = maxIsoTimestamp(current, value);
    localStorage.setItem(LAST_SEEN_KEY, next);
  } catch {
    // storage unavailable (private mode) — degrade silently
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(NOTIFICATIONS_SEEN_EVENT, { detail: value }));
  }
}
