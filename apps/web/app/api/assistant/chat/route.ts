import { connection, NextResponse, type NextRequest } from "next/server";
import {
  clearAssistantSession,
  listAssistantHistory,
  runAssistantTurn,
  type AssistantMode,
} from "../../../../lib/assistant";
import { isDemoMode } from "../../../../lib/demo-mode";
import { LibraryApiError, libraryAccount, readJson } from "../../../../lib/library-api";
import {
  hasLoginPassword,
  isMultiUserEnabled,
  requireAuthenticatedAccountId,
  UnauthenticatedAccountError,
} from "../../../../lib/workflow-runtime";

const DEFAULT_WEB_CONVERSATION_ID = "web-default";
const SETUP_WEB_CONVERSATION_ID = "web-setup";
const MAX_ASSISTANT_MESSAGE_CHARS = 12_000;
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

function resolveAssistantMode(rawMode: unknown, conversationId: string): AssistantMode {
  if (rawMode === undefined || rawMode === null || rawMode === "") {
    return conversationId === SETUP_WEB_CONVERSATION_ID ? "setup" : "general";
  }
  if (rawMode === "general" || rawMode === "setup") {
    return rawMode;
  }
  throw new LibraryApiError(400, "智能体模式参数无效。");
}

function resolveConversationId(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_WEB_CONVERSATION_ID;
  }
  if (typeof raw !== "string" || !CONVERSATION_ID_PATTERN.test(raw.trim())) {
    throw new LibraryApiError(400, "会话标识无效。");
  }
  return raw.trim();
}

function sanitizeAssistantApiError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, "sk-[redacted]")
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/giu, "postgres://[redacted]")
    .replace(
      /(["']?)([A-Za-z0-9_-]*?(?:api_?key|token|secret|password|cookie|authorization|credential))\1(\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"&()[\]{}]+)/giu,
      "$1$2$1$3[redacted]",
    );
}

/** 获取当前登录账号在 Web 端「AI 助手」的对话历史与摘要。 */
export async function GET(request: NextRequest) {
  await connection();
  if (!isDemoMode() && !isMultiUserEnabled() && process.env.MEDIA_TRACK_DESKTOP !== "1") {
    if ((await hasLoginPassword()) !== true) {
      return NextResponse.json({ error: "未设置访问密码，请先完成初始化。" }, { status: 401 });
    }
  }

  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId();
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) {
      return NextResponse.json({ error: error.message }, { status: 401 });
    }
    throw error;
  }

  try {
    const conversationId = resolveConversationId(request.nextUrl.searchParams.get("conversationId"));
    if (isDemoMode() && !process.env.MEDIA_TRACK_POSTGRES_URL?.trim()) {
      const emptyHistory = { sessionId: null, summary: null, messages: [] };
      return NextResponse.json(
        {
          sessionId: null,
          summary: null,
          messages: [],
          history: emptyHistory,
          isDemo: true,
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    const history = await listAssistantHistory({
      accountId,
      channel: "web",
      conversationId,
    });
    return NextResponse.json(
      {
        sessionId: history.sessionId,
        summary: history.summary,
        messages: history.messages,
        history,
        isDemo: isDemoMode(),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof LibraryApiError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("[api/assistant/chat] GET 失败：", sanitizeAssistantApiError(error));
    return NextResponse.json({ error: "读取对话历史失败，请稍后重试。" }, { status: 500 });
  }
}

/** 向当前账号的 Web 端智能体会话发送一条自然语言指令或链接。 */
export async function POST(request: NextRequest) {
  await connection();
  if (!isDemoMode() && !isMultiUserEnabled() && process.env.MEDIA_TRACK_DESKTOP !== "1") {
    if ((await hasLoginPassword()) !== true) {
      return NextResponse.json({ error: "未设置访问密码，请先完成初始化。" }, { status: 401 });
    }
  }

  try {
    const accountId = await libraryAccount(request, true);
    const body = await readJson(request, 48_000);
    const conversationId = resolveConversationId(body.conversationId);
    const mode = resolveAssistantMode(body.mode, conversationId);
    const rawMessage =
      typeof body.message === "string"
        ? body.message
        : typeof body.text === "string"
          ? body.text
          : "";
    const trimmed = rawMessage.trim();
    if (!trimmed) {
      throw new LibraryApiError(400, "发送内容不能为空。");
    }
    if (trimmed.length > MAX_ASSISTANT_MESSAGE_CHARS) {
      throw new LibraryApiError(400, `发送内容不能超过 ${MAX_ASSISTANT_MESSAGE_CHARS} 字。`);
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(trimmed)) {
      throw new LibraryApiError(400, "发送内容包含不支持的控制字符。");
    }

    const result = await runAssistantTurn({
      accountId,
      channel: "web",
      conversationId,
      mode,
      text: trimmed,
    });

    return NextResponse.json(
      {
        reply: result.reply,
        usedFallback: result.usedFallback,
        sessionId: result.sessionId,
        toolCallsCount: result.toolCallsCount,
        toolReceipts: result.toolReceipts,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof LibraryApiError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("[api/assistant/chat] POST 失败：", sanitizeAssistantApiError(error));
    return NextResponse.json({ error: "智能体处理请求失败，请稍后重试。" }, { status: 500 });
  }
}

/** 清空当前账号在 Web 端「AI 助手」的对话历史与上下文摘要。 */
export async function DELETE(request: NextRequest) {
  await connection();
  if (!isDemoMode() && !isMultiUserEnabled() && process.env.MEDIA_TRACK_DESKTOP !== "1") {
    if ((await hasLoginPassword()) !== true) {
      return NextResponse.json({ error: "未设置访问密码，请先完成初始化。" }, { status: 401 });
    }
  }

  try {
    const accountId = await libraryAccount(request, true);
    const conversationId = resolveConversationId(request.nextUrl.searchParams.get("conversationId"));
    await clearAssistantSession({
      accountId,
      channel: "web",
      conversationId,
    });
    return NextResponse.json(
      { cleared: true },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof LibraryApiError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("[api/assistant/chat] DELETE 失败：", sanitizeAssistantApiError(error));
    return NextResponse.json({ error: "清空对话失败，请稍后重试。" }, { status: 500 });
  }
}
