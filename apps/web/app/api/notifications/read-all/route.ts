import { NextResponse, type NextRequest } from "next/server";
import { apiErrorResponse, libraryAccount, readJson } from "../../../../lib/library-api";
import { ensureDemoSeeded, getWorkflowRepository } from "../../../../lib/workflow-runtime";

export const NOTIFICATIONS_LAST_SEEN_KEY = "notifications_last_seen";

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    let requestedSeenAt: string | undefined;
    try {
      const body = await readJson(request);
      if (typeof body.seenAt === "string" && body.seenAt.trim()) {
        const parsed = Date.parse(body.seenAt.trim());
        if (!Number.isFinite(parsed)) {
          return NextResponse.json({ error: "已读时间格式无效。" }, { status: 400 });
        }
        requestedSeenAt = new Date(parsed).toISOString();
      }
    } catch {
      // 允许空请求体触发一键已读，直接使用当前服务端时间
    }
    const repository = getWorkflowRepository();
    await ensureDemoSeeded(repository);
    const existing = await repository.getAccountSetting(accountId, NOTIFICATIONS_LAST_SEEN_KEY);
    const nowIso = requestedSeenAt ?? new Date().toISOString();
    const lastSeen = existing && existing > nowIso ? existing : nowIso;
    await repository.setAccountSetting(accountId, NOTIFICATIONS_LAST_SEEN_KEY, lastSeen);
    return NextResponse.json({ ok: true, lastSeen });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
