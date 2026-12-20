import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isDemoMode: vi.fn(() => false),
  isMultiUserEnabled: vi.fn(() => true),
  hasLoginPassword: vi.fn<() => Promise<boolean | "unknown">>(async () => true),
  requireAuthenticatedAccountId: vi.fn(async () => "acct_owner"),
  listAssistantSessions: vi.fn(async () => [] as unknown[]),
  listAssistantArchive: vi.fn(async () => ({
    items: [] as unknown[],
    total: 0,
    page: 1,
    pageSize: 30,
    hasMore: false,
  })),
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

vi.mock("../../../../lib/demo-mode", () => ({
  isDemoMode: mocks.isDemoMode,
}));

vi.mock("../../../../lib/workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../../../../lib/workflow-runtime")>(
    "../../../../lib/workflow-runtime",
  );
  return {
    hasLoginPassword: mocks.hasLoginPassword,
    isMultiUserEnabled: mocks.isMultiUserEnabled,
    requireAuthenticatedAccountId: mocks.requireAuthenticatedAccountId,
    UnauthenticatedAccountError: actual.UnauthenticatedAccountError,
  };
});

vi.mock("../../../../lib/assistant", async () => {
  const actual = await vi.importActual<typeof import("../../../../lib/assistant")>(
    "../../../../lib/assistant",
  );
  return {
    DEFAULT_SESSIONS_LIMIT: actual.DEFAULT_SESSIONS_LIMIT,
    MAX_SESSIONS_LIMIT: actual.MAX_SESSIONS_LIMIT,
    DEFAULT_ARCHIVE_PAGE_SIZE: actual.DEFAULT_ARCHIVE_PAGE_SIZE,
    MAX_ARCHIVE_PAGE_SIZE: actual.MAX_ARCHIVE_PAGE_SIZE,
    parseAssistantChannelFilter: actual.parseAssistantChannelFilter,
    sanitizeAssistantApiError: actual.sanitizeAssistantApiError,
    listAssistantSessions: mocks.listAssistantSessions,
    listAssistantArchive: mocks.listAssistantArchive,
  };
});

import { UnauthenticatedAccountError } from "../../../../lib/workflow-runtime";
import { GET as getSessions } from "../sessions/route";
import { GET as getArchive } from "./route";

describe("GET /api/assistant/sessions 与 GET /api/assistant/archive", () => {
  const originalPgUrl = process.env.MEDIA_TRACK_POSTGRES_URL;
  const originalRehearsal = process.env.MEDIA_TRACK_REHEARSAL;
  const originalDesktop = process.env.MEDIA_TRACK_DESKTOP;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isDemoMode.mockReturnValue(false);
    mocks.isMultiUserEnabled.mockReturnValue(true);
    mocks.hasLoginPassword.mockResolvedValue(true);
    mocks.requireAuthenticatedAccountId.mockResolvedValue("acct_owner");
    process.env.MEDIA_TRACK_POSTGRES_URL = "postgres://local-test/db";
    delete process.env.MEDIA_TRACK_REHEARSAL;
    delete process.env.MEDIA_TRACK_DESKTOP;
  });

  afterEach(() => {
    if (originalPgUrl === undefined) delete process.env.MEDIA_TRACK_POSTGRES_URL;
    else process.env.MEDIA_TRACK_POSTGRES_URL = originalPgUrl;
    if (originalRehearsal === undefined) delete process.env.MEDIA_TRACK_REHEARSAL;
    else process.env.MEDIA_TRACK_REHEARSAL = originalRehearsal;
    if (originalDesktop === undefined) delete process.env.MEDIA_TRACK_DESKTOP;
    else process.env.MEDIA_TRACK_DESKTOP = originalDesktop;
  });

  it("未登录或单用户模式未初始化密码时应返回 401 且带 no-store 响应头", async () => {
    mocks.requireAuthenticatedAccountId.mockRejectedValueOnce(new UnauthenticatedAccountError());
    const unauthSessions = await getSessions(
      new NextRequest("http://localhost/api/assistant/sessions"),
    );
    expect(unauthSessions.status).toBe(401);
    expect(unauthSessions.headers.get("Cache-Control")).toBe("no-store");

    mocks.requireAuthenticatedAccountId.mockRejectedValueOnce(new UnauthenticatedAccountError());
    const unauthArchive = await getArchive(
      new NextRequest("http://localhost/api/assistant/archive"),
    );
    expect(unauthArchive.status).toBe(401);
    expect(unauthArchive.headers.get("Cache-Control")).toBe("no-store");

    // 单用户未初始化密码门禁
    mocks.isMultiUserEnabled.mockReturnValue(false);
    mocks.hasLoginPassword.mockResolvedValue(false);

    const noPwdSessions = await getSessions(
      new NextRequest("http://localhost/api/assistant/sessions"),
    );
    expect(noPwdSessions.status).toBe(401);
    expect(noPwdSessions.headers.get("Cache-Control")).toBe("no-store");

    const noPwdArchive = await getArchive(
      new NextRequest("http://localhost/api/assistant/archive"),
    );
    expect(noPwdArchive.status).toBe(401);
    expect(noPwdArchive.headers.get("Cache-Control")).toBe("no-store");
    expect(mocks.listAssistantArchive).not.toHaveBeenCalled();
  });

  it("非法筛选与分页参数应返回 400", async () => {
    const badChannel = await getSessions(
      new NextRequest("http://localhost/api/assistant/sessions?channel=discord"),
    );
    expect(badChannel.status).toBe(400);

    const badLimit = await getSessions(
      new NextRequest("http://localhost/api/assistant/sessions?limit=999"),
    );
    expect(badLimit.status).toBe(400);

    const badArchiveChannel = await getArchive(
      new NextRequest("http://localhost/api/assistant/archive?channel=invalid"),
    );
    expect(badArchiveChannel.status).toBe(400);

    const badSessionId = await getArchive(
      new NextRequest("http://localhost/api/assistant/archive?sessionId=bad%20id;drop"),
    );
    expect(badSessionId.status).toBe(400);

    const badPage = await getArchive(
      new NextRequest("http://localhost/api/assistant/archive?page=0"),
    );
    expect(badPage.status).toBe(400);

    const badPageSize = await getArchive(
      new NextRequest("http://localhost/api/assistant/archive?pageSize=500"),
    );
    expect(badPageSize.status).toBe(400);

    const badSearch = await getArchive(
      new NextRequest("http://localhost/api/assistant/archive?search=hello%00world"),
    );
    expect(badSearch.status).toBe(400);

    const longSearch = await getArchive(
      new NextRequest(`http://localhost/api/assistant/archive?search=${"a".repeat(101)}`),
    );
    expect(longSearch.status).toBe(400);
  });

  it("演示无库模式与演练无库模式应平滑返回空列表而不报 500", async () => {
    delete process.env.MEDIA_TRACK_POSTGRES_URL;
    mocks.isDemoMode.mockReturnValue(true);

    const demoSessions = await getSessions(
      new NextRequest("http://localhost/api/assistant/sessions?channel=weixin"),
    );
    expect(demoSessions.status).toBe(200);
    expect(demoSessions.headers.get("Cache-Control")).toBe("no-store");
    expect(await demoSessions.json()).toEqual({
      sessions: [],
      total: 0,
      channel: "weixin",
      isDemo: true,
    });

    const demoArchive = await getArchive(
      new NextRequest("http://localhost/api/assistant/archive?page=2&pageSize=15"),
    );
    expect(demoArchive.status).toBe(200);
    expect(demoArchive.headers.get("Cache-Control")).toBe("no-store");
    expect(await demoArchive.json()).toEqual({
      items: [],
      total: 0,
      page: 2,
      pageSize: 15,
      hasMore: false,
      isDemo: true,
    });

    // 演练模式无库同样平滑降级
    mocks.isDemoMode.mockReturnValue(false);
    process.env.MEDIA_TRACK_REHEARSAL = "1";

    const rehearsalArchive = await getArchive(
      new NextRequest("http://localhost/api/assistant/archive"),
    );
    expect(rehearsalArchive.status).toBe(200);
    expect(await rehearsalArchive.json()).toMatchObject({
      items: [],
      total: 0,
      hasMore: false,
      isDemo: false,
    });
    expect(mocks.listAssistantSessions).not.toHaveBeenCalled();
    expect(mocks.listAssistantArchive).not.toHaveBeenCalled();
  });

  it("合法查询应严格透传当前认证 accountId 与筛选参数，并返回完整存档与工具回执", async () => {
    mocks.listAssistantSessions.mockResolvedValueOnce([
      {
        id: "sess_1",
        channel: "weixin",
        conversationId: "wx_001",
        summary: "摘要",
        messageCount: 12,
        activeMessageCount: 4,
        lastMessagePreview: "已完成洗版",
        lastRole: "assistant",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
    ]);

    const sessionsRes = await getSessions(
      new NextRequest("http://localhost/api/assistant/sessions?channel=weixin&limit=25"),
    );
    expect(sessionsRes.status).toBe(200);
    expect(sessionsRes.headers.get("Cache-Control")).toBe("no-store");
    expect(mocks.listAssistantSessions).toHaveBeenCalledWith({
      accountId: "acct_owner",
      channel: "weixin",
      limit: 25,
    });
    const sessionsPayload = (await sessionsRes.json()) as { total: number; sessions: unknown[] };
    expect(sessionsPayload.total).toBe(1);
    expect(sessionsPayload.sessions).toHaveLength(1);

    mocks.listAssistantArchive.mockResolvedValueOnce({
      items: [
        {
          id: "msg_1",
          sessionId: "sess_1",
          channel: "weixin",
          conversationId: "wx_001",
          role: "assistant",
          content: "已完成沙丘2洗版换源",
          toolCalls: [
            {
              toolName: "replace_media",
              summary: "已发起中文字幕洗版",
              isWrite: true,
              ok: true,
            },
          ],
          archived: true,
          createdAt: "2026-01-02T00:00:00.000Z",
        },
      ],
      total: 1,
      page: 1,
      pageSize: 20,
      hasMore: false,
    });

    const archiveRes = await getArchive(
      new NextRequest(
        "http://localhost/api/assistant/archive?channel=weixin&sessionId=sess_1&search=%E6%B4%97%E7%89%88&page=1&pageSize=20",
      ),
    );
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.headers.get("Cache-Control")).toBe("no-store");
    expect(mocks.listAssistantArchive).toHaveBeenCalledWith({
      accountId: "acct_owner",
      channel: "weixin",
      sessionId: "sess_1",
      search: "洗版",
      page: 1,
      pageSize: 20,
    });
    const archivePayload = (await archiveRes.json()) as {
      total: number;
      items: Array<{ archived: boolean; toolCalls?: Array<{ toolName: string }> }>;
    };
    expect(archivePayload.total).toBe(1);
    expect(archivePayload.items[0]?.archived).toBe(true);
    expect(archivePayload.items[0]?.toolCalls?.[0]?.toolName).toBe("replace_media");
  });

  it("内部异常时应对日志脱敏且不向前端泄露敏感凭据", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.listAssistantArchive.mockRejectedValueOnce(
      new Error("连接 postgres://admin:supersecret@db.internal:5432/app 失败 Bearer tok_123 sk-abcdef123456"),
    );

    const res = await getArchive(new NextRequest("http://localhost/api/assistant/archive"));
    expect(res.status).toBe(500);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("读取对话存档失败，请稍后重试。");
    expect(body.error).not.toContain("supersecret");

    const logged = errorSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("postgres://[redacted]");
    expect(logged).toContain("Bearer [redacted]");
    expect(logged).toContain("sk-[redacted]");
    expect(logged).not.toContain("supersecret");
    expect(logged).not.toContain("tok_123");

    errorSpy.mockClear();
    mocks.listAssistantSessions.mockRejectedValueOnce(
      new Error("sessions 失败 token=secret_session_tok postgres://u:p@h/d"),
    );
    const sessionsErrRes = await getSessions(
      new NextRequest("http://localhost/api/assistant/sessions"),
    );
    expect(sessionsErrRes.status).toBe(500);
    expect(sessionsErrRes.headers.get("Cache-Control")).toBe("no-store");
    const sessionsErrBody = (await sessionsErrRes.json()) as { error: string };
    expect(sessionsErrBody.error).toBe("读取会话清单失败，请稍后重试。");
    const sessionsLogged = errorSpy.mock.calls.flat().join(" ");
    expect(sessionsLogged).toContain("postgres://[redacted]");
    expect(sessionsLogged).not.toContain("secret_session_tok");
    errorSpy.mockRestore();
  });
});
