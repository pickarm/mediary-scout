import { connection, NextResponse, type NextRequest } from "next/server";
import {
  DEFAULT_SESSIONS_LIMIT,
  MAX_SESSIONS_LIMIT,
  listAssistantSessions,
  parseAssistantChannelFilter,
  sanitizeAssistantApiError,
} from "../../../../lib/assistant";
import { isDemoMode } from "../../../../lib/demo-mode";
import { LibraryApiError, parseLimit } from "../../../../lib/library-api";
import {
  hasLoginPassword,
  isMultiUserEnabled,
  requireAuthenticatedAccountId,
  UnauthenticatedAccountError,
} from "../../../../lib/workflow-runtime";

/** 列出当前登录账号在全部渠道的 AI 助手会话清单（按最近活跃时间倒序）。 */
export async function GET(request: NextRequest) {
  await connection();
  const noStoreHeaders = { "Cache-Control": "no-store" };

  if (!isDemoMode() && !isMultiUserEnabled() && process.env.MEDIA_TRACK_DESKTOP !== "1") {
    if ((await hasLoginPassword()) !== true) {
      return NextResponse.json(
        { error: "未设置访问密码，请先完成初始化。" },
        { status: 401, headers: noStoreHeaders },
      );
    }
  }

  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId();
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) {
      return NextResponse.json({ error: error.message }, { status: 401, headers: noStoreHeaders });
    }
    throw error;
  }

  try {
    const channel = parseAssistantChannelFilter(request.nextUrl.searchParams.get("channel"));
    if (!channel) {
      throw new LibraryApiError(400, "渠道筛选参数无效。");
    }
    const limit = parseLimit(
      request.nextUrl.searchParams.get("limit"),
      DEFAULT_SESSIONS_LIMIT,
      MAX_SESSIONS_LIMIT,
    );

    const isRehearsal = process.env.MEDIA_TRACK_REHEARSAL === "1";
    const hasDatabase = Boolean(process.env.MEDIA_TRACK_POSTGRES_URL?.trim());
    if ((isDemoMode() || isRehearsal) && !hasDatabase) {
      return NextResponse.json(
        {
          sessions: [],
          total: 0,
          channel,
          isDemo: isDemoMode(),
        },
        { headers: noStoreHeaders },
      );
    }

    const sessions = await listAssistantSessions({
      accountId,
      channel,
      limit,
    });

    return NextResponse.json(
      {
        sessions,
        total: sessions.length,
        channel,
        isDemo: isDemoMode(),
      },
      { headers: noStoreHeaders },
    );
  } catch (error) {
    if (error instanceof LibraryApiError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status, headers: noStoreHeaders },
      );
    }
    console.error("[api/assistant/sessions] GET 失败：", sanitizeAssistantApiError(error));
    return NextResponse.json(
      { error: "读取会话清单失败，请稍后重试。" },
      { status: 500, headers: noStoreHeaders },
    );
  }
}
