import { connection, NextResponse, type NextRequest } from "next/server";
import {
  ensureDemoSeeded,
  getWorkflowRepository,
  notificationWindowSince,
  resolveGlobalWorkspace,
} from "../../../../lib/workflow-runtime";

const NOTIFICATIONS_LAST_SEEN_KEY = "notifications_last_seen";

/**
 * Lightweight feed metadata for the 通知 nav unread badge: the recent notification
 * timestamps, newest first, plus the persisted per-account `lastSeen` watermark
 * so clicking「一键已读」syncs across tabs/devices and clears immediately.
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
      limit: 50,
      accountId,
      connectedStorageId,
      since: notificationWindowSince(),
    }),
    repository.getAccountSetting(accountId, NOTIFICATIONS_LAST_SEEN_KEY),
  ]);
  return NextResponse.json({
    createdAts: notifications.map((notification) => notification.createdAt),
    lastSeen: lastSeen ?? "",
  });
}
