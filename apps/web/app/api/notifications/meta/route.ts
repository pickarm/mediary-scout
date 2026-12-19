import { connection, NextResponse, type NextRequest } from "next/server";
import {
  ensureDemoSeeded,
  getWorkflowRepository,
  notificationWindowSince,
  resolveGlobalWorkspace,
} from "../../../../lib/workflow-runtime";

const NOTIFICATIONS_LAST_SEEN_KEY = "notifications_last_seen";
const META_CREATED_ATS_LIMIT = 50;
const FEED_SYNC_LIMIT = 100;

function computeFeedDigest(items: ReadonlyArray<{ id: string; createdAt: string }>): string {
  const sorted = [...items].sort((a, b) => {
    if (b.createdAt !== a.createdAt) return b.createdAt.localeCompare(a.createdAt);
    return b.id.localeCompare(a.id);
  });
  let hash = 0x811c9dc5;
  for (const item of sorted) {
    const line = `${item.id}|${item.createdAt}\n`;
    for (let i = 0; i < line.length; i += 1) {
      hash ^= line.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
  }
  return `${sorted.length}:${hash.toString(16).padStart(8, "0")}`;
}

/**
 * Lightweight feed metadata for the 通知 nav unread badge: the recent notification
 * timestamps, newest first, plus the persisted per-account `lastSeen` watermark
 * and bounded digest fields so the notifications page detects deletions and
 * same-millisecond inserts without polling loops.
 */
export async function GET(request: NextRequest) {
  await connection();
  const repository = getWorkflowRepository();
  await ensureDemoSeeded(repository);
  const { accountId, connectedStorageId } = await resolveGlobalWorkspace(
    request.nextUrl.searchParams.get("w") ?? undefined,
  );
  const [notifications, lastSeen] = await Promise.all([
    repository.listNotifications({
      limit: FEED_SYNC_LIMIT,
      accountId,
      connectedStorageId,
      since: notificationWindowSince(),
    }),
    repository.getAccountSetting(accountId, NOTIFICATIONS_LAST_SEEN_KEY),
  ]);
  const sorted = [...notifications].sort((a, b) => {
    if (b.createdAt !== a.createdAt) return b.createdAt.localeCompare(a.createdAt);
    return b.id.localeCompare(a.id);
  });
  return NextResponse.json({
    createdAts: sorted.slice(0, META_CREATED_ATS_LIMIT).map((notification) => notification.createdAt),
    lastSeen: lastSeen ?? "",
    totalCount: sorted.length,
    headIds: sorted.slice(0, 10).map((notification) => notification.id),
    feedDigest: computeFeedDigest(sorted),
  });
}
