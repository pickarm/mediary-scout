import { connection, NextResponse, type NextRequest } from "next/server";
import {
  DEFAULT_ARCHIVE_PAGE_SIZE,
  MAX_ARCHIVE_PAGE_SIZE,
  listAssistantArchive,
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

const SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/u;
const MAX_PAGE = 10_000;
const MAX_SEARCH_CHARS = 100;

function parseSessionIdParam(raw: string | null): string | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  if (!SESSION_ID_PATTERN.test(trimmed)) {
    throw new LibraryApiError(400, "会话编号参数无效。");
  }
  return trimmed;
}

function parseSearchParam(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_SEARCH_CHARS) {
    throw new LibraryApiError(400, `搜索关键词不能超过 ${MAX_SEARCH_CHARS} 字。`);
  }
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new LibraryApiError(400, "搜索关键词包含不支持的控制字符。");
  }
  return trimmed;
}

function parsePageParam(raw: string | null): number {
  if (raw === null || raw === "") return 1;
  if (!/^\d+$/u.test(raw)) {
    throw new LibraryApiError(400, "页码参数无效。");
  }
  const page = Number(raw);
  if (!Number.isSafeInteger(page) || page < 1 || page > MAX_PAGE) {
    throw new LibraryApiError(400, "页码超出允许范围。");
  }
  return page;
}

/** 按渠道、会话与关键词分页查询当前登录账号的全渠道永久对话存档与工具回执。 */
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
    const params = request.nextUrl.searchParams;
    const channel = parseAssistantChannelFilter(params.get("channel"));
    if (!channel) {
      throw new LibraryApiError(400, "渠道筛选参数无效。");
    }
    const sessionId = parseSessionIdParam(params.get("sessionId"));
    const search = parseSearchParam(params.get("search"));
    const page = parsePageParam(params.get("page"));
    const pageSize = parseLimit(
      params.get("pageSize"),
      DEFAULT_ARCHIVE_PAGE_SIZE,
      MAX_ARCHIVE_PAGE_SIZE,
    );

    const isRehearsal = process.env.MEDIA_TRACK_REHEARSAL === "1";
    const hasDatabase = Boolean(process.env.MEDIA_TRACK_POSTGRES_URL?.trim());
    if ((isDemoMode() || isRehearsal) && !hasDatabase) {
      return NextResponse.json(
        {
          items: [],
          total: 0,
          page,
          pageSize,
          hasMore: false,
          isDemo: isDemoMode(),
        },
        { headers: noStoreHeaders },
      );
    }

    const result = await listAssistantArchive({
      accountId,
      channel,
      ...(sessionId ? { sessionId } : {}),
      ...(search ? { search } : {}),
      page,
      pageSize,
    });

    return NextResponse.json(
      {
        ...result,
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
    console.error("[api/assistant/archive] GET 失败：", sanitizeAssistantApiError(error));
    return NextResponse.json(
      { error: "读取对话存档失败，请稍后重试。" },
      { status: 500, headers: noStoreHeaders },
    );
  }
}
