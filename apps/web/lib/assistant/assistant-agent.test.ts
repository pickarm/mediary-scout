import type { WorkflowRepository } from "@media-track/workflow";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  clearAssistantSession,
  listAssistantHistory,
  redactChatSecretsForStorage,
  runAssistantTurn,
  type GenerateTextInvoker,
} from "./assistant-agent";
import { SETUP_TOOL_NAMES } from "./setup-tools";
import { AssistantSessionStore, InMemoryAssistantSessionPersistence } from "./session-store";

const fakeEnv = (adapter: string): NodeJS.ProcessEnv => ({
  NODE_ENV: "test",
  MEDIA_TRACK_AGENT_ADAPTER: adapter,
});

function createMinimalRepo(settings: Record<string, string | null> = {}): WorkflowRepository {
  return {
    getSetting: vi.fn(async (key: string) => settings[key] ?? null),
    getAccountSetting: vi.fn(async (_acct: string, key: string) => settings[key] ?? null),
    listConnectedStorages: vi.fn(async () => []),
    listAgentMemories: vi.fn(async () => []),
    listTrackedSeasonStates: vi.fn(async () => []),
    listActiveWorkflowRuns: vi.fn(async () => []),
    getAccountById: vi.fn(async () => null),
  } as unknown as WorkflowRepository;
}

describe("多步智能体执行器与优雅降级（assistant-agent）", () => {
  it("当非 vercel-ai、free-preset 无 key 或 llmConfigError 时应自动降级到 IM fallbackHandle 与 Web 规则兜底", async () => {
    const store = new AssistantSessionStore({
      persistence: new InMemoryAssistantSessionPersistence(),
    });
    const repo = createMinimalRepo();
    const generateTextFn = vi.fn() as unknown as GenerateTextInvoker;

    // 1. 非 vercel-ai（IM 渠道注入 fallbackHandle）
    const fallbackHandle = vi.fn(async () => "IM原有命令处理结果");
    const imResult = await runAssistantTurn(
      {
        accountId: "acct_1",
        channel: "weixin",
        conversationId: "wx_1",
        text: "我想看奥本海默",
        fallbackHandle,
      },
      {
        sessionStore: store,
        repository: repo,
        env: fakeEnv("fake"),
        generateTextFn,
      },
    );
    expect(imResult.usedFallback).toBe(true);
    expect(imResult.reply).toBe("IM原有命令处理结果");
    expect(fallbackHandle).toHaveBeenCalledTimes(1);
    expect(generateTextFn).not.toHaveBeenCalled();

    // 2. 开启 vercel-ai 但未配置自定义 key（命中 free-preset 无 key）-> Web 搜片规则兜底
    const webSearchResult = await runAssistantTurn(
      {
        accountId: "acct_1",
        channel: "web",
        conversationId: "web_1",
        text: "我想看 沙丘",
      },
      {
        sessionStore: store,
        repository: repo,
        env: fakeEnv("vercel-ai"),
        generateTextFn,
        toolsDeps: {
          pool: {} as Pool,
          searchMedia: async () => [
            {
              tmdbId: 438631,
              mediaType: "movie",
              title: "沙丘",
              originalTitle: "Dune",
              year: 2021,
              releaseDate: "2021-09-15",
              overview: "史诗科幻",
              posterPath: null,
              backdropPath: null,
              seasons: [],
            },
          ],
          listLibrary: async () => ({
            items: [],
            total: 0,
            page: 1,
            pageSize: 50,
            hasMore: false,
          }),
        },
      },
    );
    expect(webSearchResult.usedFallback).toBe(true);
    expect(webSearchResult.reply).toContain("沙丘");
    expect(webSearchResult.reply).toContain("438631");
    expect(generateTextFn).not.toHaveBeenCalled();

    // 3. 半截配置（仅有 baseURL 无 modelId，触发 llmConfigError）-> Web 帮助菜单兜底
    const halfConfigRepo = createMinimalRepo({
      llm_base_url: "https://example.com/v1",
      llm_api_key: "sk-test-1234",
    });
    const halfConfigResult = await runAssistantTurn(
      {
        accountId: "acct_1",
        channel: "web",
        conversationId: "web_2",
        text: "帮助",
      },
      {
        sessionStore: store,
        repository: halfConfigRepo,
        env: fakeEnv("vercel-ai"),
        generateTextFn,
        toolsDeps: { pool: {} as Pool },
      },
    );
    expect(halfConfigResult.usedFallback).toBe(true);
    expect(halfConfigResult.reply).toContain("规则兜底模式");
    expect(generateTextFn).not.toHaveBeenCalled();
  });

  it("当 generateText 抛错或超时时应捕获异常并优雅降级", async () => {
    const store = new AssistantSessionStore({
      persistence: new InMemoryAssistantSessionPersistence(),
    });
    const repo = createMinimalRepo();

    // 模拟超时错误
    const timeoutGenerateText = vi.fn(async () => {
      const err = new Error("Aborted due to timeout");
      err.name = "TimeoutError";
      throw err;
    }) as unknown as GenerateTextInvoker;

    const fallbackHandle = vi.fn(async () => "超时后降级到规则结果");

    const res = await runAssistantTurn(
      {
        accountId: "acct_1",
        channel: "feishu",
        conversationId: "fs_1",
        text: "帮我查一下任务",
        modelOverride: { modelId: "mock-model" },
        fallbackHandle,
      },
      {
        sessionStore: store,
        repository: repo,
        generateTextFn: timeoutGenerateText,
        promptDeps: {
          isMemoryEnabled: async () => false,
          readPreferredLanguage: async () => "中文",
          readSelectionPreference: async () => undefined,
        },
        toolsDeps: { pool: {} as Pool },
      },
    );

    expect(res.usedFallback).toBe(true);
    expect(res.reply).toBe("超时后降级到规则结果");
    expect(timeoutGenerateText).toHaveBeenCalledTimes(1);
    expect(fallbackHandle).toHaveBeenCalledTimes(1);
  });

  it("正常模型多步执行时应先触发 onImmediateAck、正确落库会话与工具回执，并支持查询与清空历史", async () => {
    const store = new AssistantSessionStore({
      persistence: new InMemoryAssistantSessionPersistence(),
    });
    const repo = createMinimalRepo();
    const ackCalls: string[] = [];

    const mockGenerateText = vi.fn(async (opts: { tools: Record<string, { execute: (args: unknown, ctx: unknown) => Promise<unknown> }> }) => {
      // 模拟模型在多步中真实调用了一次 query_tasks 工具
      await opts.tools.query_tasks!.execute({}, { toolCallId: "tc_1", messages: [] });
      return {
        text: "当前有 0 个运行中任务，全部正常。",
        steps: [{ toolCalls: [{ toolCallId: "tc_1", toolName: "query_tasks" }] }],
      };
    }) as unknown as GenerateTextInvoker;

    const result = await runAssistantTurn(
      {
        accountId: "acct_live",
        channel: "weixin",
        conversationId: "wx_live_1",
        text: "最近有什么任务？",
        modelOverride: { modelId: "mock-live" },
        onImmediateAck: async (ackText) => {
          ackCalls.push(ackText);
          // 即使回调自身抛错也不应阻断主流程
          throw new Error("模拟临时 ack 抖动");
        },
      },
      {
        sessionStore: store,
        repository: repo,
        generateTextFn: mockGenerateText,
        promptDeps: {
          isMemoryEnabled: async () => false,
          readPreferredLanguage: async () => "中文",
          readSelectionPreference: async () => undefined,
        },
        toolsDeps: {
          pool: {} as Pool,
          queryActivity: async () => ({
            active: { items: [], total: 0, page: 1, pageSize: 15, hasMore: false },
            totals: { queued: 0, running: 0, active: 0 },
            recentCompleted: { items: [], nextCursor: null, hasMore: false },
          }),
          listRecentMessagingJobs: async () => [],
        },
      },
    );

    expect(ackCalls).toEqual(["收到，正在为您处理，请稍候…"]);
    expect(result.usedFallback).toBe(false);
    expect(result.reply).toBe("当前有 0 个运行中任务，全部正常。");
    expect(result.toolCallsCount).toBe(1);
    expect(result.toolReceipts).toHaveLength(1);
    expect(result.toolReceipts[0]?.toolName).toBe("query_tasks");

    const history = await listAssistantHistory(
      { accountId: "acct_live", channel: "weixin", conversationId: "wx_live_1" },
      { sessionStore: store },
    );
    expect(history.sessionId).toBe(result.sessionId);
    expect(history.messages).toHaveLength(2);
    expect(history.messages[0]?.role).toBe("user");
    expect(history.messages[1]?.role).toBe("assistant");
    expect(history.messages[1]?.toolCalls?.[0]?.toolName).toBe("query_tasks");

    await clearAssistantSession(
      { accountId: "acct_live", channel: "weixin", conversationId: "wx_live_1" },
      { sessionStore: store },
    );
    const afterClear = await listAssistantHistory(
      { accountId: "acct_live", channel: "weixin", conversationId: "wx_live_1" },
      { sessionStore: store },
    );
    expect(afterClear.sessionId).toBeNull();
    expect(afterClear.messages).toHaveLength(0);
  });

  it("Web 规则兜底应支持查询任务、系统状态、分享链直转与普通聊天指引", async () => {
    const store = new AssistantSessionStore({
      persistence: new InMemoryAssistantSessionPersistence(),
    });
    const repo = createMinimalRepo();
    const env = fakeEnv("fake");

    const tasksRes = await runAssistantTurn(
      { accountId: "acct_rule", channel: "web", conversationId: "r1", text: "查询任务" },
      {
        sessionStore: store,
        repository: repo,
        env,
        toolsDeps: {
          pool: {} as Pool,
          queryActivity: async () => ({
            active: {
              items: [
                {
                  runId: "run_1",
                  kind: "movie_init",
                  tmdbId: 1,
                  title: "流浪地球2",
                  year: 2023,
                  type: "movie",
                  posterPath: null,
                  seasonNumber: null,
                  seasonNumbers: [],
                  status: "running",
                  queuePosition: null,
                  missingCount: 0,
                  progress: null,
                },
              ],
              total: 1,
              page: 1,
              pageSize: 10,
              hasMore: false,
            },
            totals: { queued: 0, running: 1, active: 1 },
            recentCompleted: { items: [], nextCursor: null, hasMore: false },
          }),
          listRecentMessagingJobs: async () => [],
        },
      },
    );
    expect(tasksRes.usedFallback).toBe(true);
    expect(tasksRes.reply).toContain("流浪地球2");
    expect(tasksRes.toolReceipts[0]?.toolName).toBe("query_tasks");

    const linkRes = await runAssistantTurn(
      {
        accountId: "acct_rule",
        channel: "web",
        conversationId: "r2",
        text: "https://pan.quark.cn/s/abc123def",
      },
      {
        sessionStore: store,
        repository: repo,
        env,
        toolsDeps: {
          pool: {} as Pool,
          isRehearsal: () => false,
          createLinkDeps: (virtualStore) => ({
            store: virtualStore,
            listStorages: async () => [],
            prepareLanding: async () => ({ directoryId: "d1", name: "消息转存" }),
            submitTransfer: async () => ({
              status: "succeeded",
              providerMessage: "ok",
              receipt: {},
              materializedFileIds: [],
            }),
            reconcileTransfer: async () => ({
              status: "succeeded",
              providerMessage: "ok",
              receipt: {},
              materializedFileIds: [],
            }),
            scanAndIdentify: async () => ({
              scanTaskId: "s1",
              videos: [],
              identities: [],
              partial: false,
            }),
            organize: async () => ({
              organizationKey: "o1",
              status: "completed",
              verifiedNewVideoFileIds: [],
              providerMessage: "ok",
            }),
            refresh: async () => {},
          }),
          runLinkImport: async () => ({
            phase: "completed",
            text: "夸克分享链接已转存并整理完成。",
            result: { kind: "direct_link_result" },
          }),
        },
      },
    );
    expect(linkRes.usedFallback).toBe(true);
    expect(linkRes.reply).toContain("夸克分享链接已转存并整理完成");
    expect(linkRes.toolReceipts[0]?.toolName).toBe("import_direct_link");

    const chatRes = await runAssistantTurn(
      {
        accountId: "acct_rule",
        channel: "web",
        conversationId: "r3",
        text: "今天晚上适合看什么片？",
      },
      {
        sessionStore: store,
        repository: repo,
        env,
        toolsDeps: { pool: {} as Pool },
      },
    );
    expect(chatRes.usedFallback).toBe(true);
    expect(chatRes.reply).toContain("设置 → 资源与服务");
  });

  it("当显式注入 fallbackHandle 且其抛错时应直接向上透传原始错误且绝不污染会话历史", async () => {
    const store = new AssistantSessionStore({
      persistence: new InMemoryAssistantSessionPersistence(),
    });
    const repo = createMinimalRepo();
    const fallbackHandle = vi.fn(async () => {
      throw new Error("transient_db_timeout");
    });

    // 模拟 IM worker 连续两次失败重试
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(
        runAssistantTurn(
          {
            accountId: "acct_retry",
            channel: "weixin",
            conversationId: "wx_retry",
            text: "帮我查进度",
            fallbackHandle,
          },
          {
            sessionStore: store,
            repository: repo,
            env: fakeEnv("fake"),
          },
        ),
      ).rejects.toThrow("transient_db_timeout");
    }

    expect(fallbackHandle).toHaveBeenCalledTimes(2);
    const history = await listAssistantHistory(
      { accountId: "acct_retry", channel: "weixin", conversationId: "wx_retry" },
      { sessionStore: store },
    );
    expect(history.sessionId).toBeNull();
    expect(history.messages).toHaveLength(0);
  });
});

describe("Web 助手 API 路由安全与 Demo 降级（/api/assistant/chat）", () => {
  it("POST 报错日志应全面脱敏复合凭据键名（appSecret/botToken/access_token 等），且 Demo 无 PG 时 GET 返回 200 空历史", async () => {
    const prevDemo = process.env.MEDIA_TRACK_DEMO_MODE;
    const prevPgUrl = process.env.MEDIA_TRACK_POSTGRES_URL;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      vi.resetModules();
      vi.doMock("next/server", async () => {
        const actual = await vi.importActual<typeof import("next/server")>("next/server");
        return {
          ...actual,
          connection: vi.fn(async () => undefined),
        };
      });
      vi.doMock("../workflow-runtime", () => ({
        hasLoginPassword: vi.fn(async () => true),
        isMultiUserEnabled: vi.fn(() => true),
        requireAuthenticatedAccountId: vi.fn(async () => "acct_default"),
        UnauthenticatedAccountError: class UnauthenticatedAccountError extends Error {},
      }));
      vi.doMock("../library-api", async () => {
        const actual = await vi.importActual<typeof import("../library-api")>("../library-api");
        return {
          ...actual,
          libraryAccount: vi.fn(async () => "acct_owner"),
        };
      });
      vi.doMock("./index", () => ({
        listAssistantHistory: vi.fn(async () => {
          throw new Error("should not hit postgres in demo mode without PG url");
        }),
        clearAssistantSession: vi.fn(async () => undefined),
        runAssistantTurn: vi.fn(async () => {
          throw new Error(
            'DB postgres://admin:db_secret@127.0.0.1:5432/mediary; Bearer jwt.header.sig; sk-proj-1234567890abcdef; appSecret=feishu_sec_999; botToken=tg_bot_888; access_token="wx_tok_777"; "clientSecret": "cli_sec_666"',
          );
        }),
      }));

      const { NextRequest } = await import("next/server");
      const route = await import("../../app/api/assistant/chat/route");

      // 1. 验证 POST 错误日志脱敏覆盖所有复合键名
      process.env.MEDIA_TRACK_DEMO_MODE = "0";
      const postReq = new NextRequest("http://localhost/api/assistant/chat", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
        },
        body: JSON.stringify({ message: "你好" }),
      });
      const postRes = await route.POST(postReq);
      expect(postRes.status).toBe(500);
      const logged = errorSpy.mock.calls.flat().join(" ");
      expect(logged).toContain("postgres://[redacted]");
      expect(logged).toContain("Bearer [redacted]");
      expect(logged).toContain("sk-[redacted]");
      expect(logged).toContain("appSecret=[redacted]");
      expect(logged).toContain("botToken=[redacted]");
      expect(logged).toContain("access_token=[redacted]");
      expect(logged).toContain('"clientSecret": [redacted]');
      expect(logged).not.toContain("db_secret");
      expect(logged).not.toContain("jwt.header.sig");
      expect(logged).not.toContain("1234567890abcdef");
      expect(logged).not.toContain("feishu_sec_999");
      expect(logged).not.toContain("tg_bot_888");
      expect(logged).not.toContain("wx_tok_777");
      expect(logged).not.toContain("cli_sec_666");

      // 2. 验证 Demo 且无 MEDIA_TRACK_POSTGRES_URL 时 GET 优雅返回 200 空历史
      process.env.MEDIA_TRACK_DEMO_MODE = "1";
      process.env.MEDIA_TRACK_POSTGRES_URL = "";
      const getReq = new NextRequest("http://localhost/api/assistant/chat");
      const getRes = await route.GET(getReq);
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        sessionId: string | null;
        summary: string | null;
        messages: unknown[];
        isDemo: boolean;
      };
      expect(getJson).toMatchObject({
        sessionId: null,
        summary: null,
        messages: [],
        isDemo: true,
      });
    } finally {
      vi.doUnmock("next/server");
      vi.doUnmock("../workflow-runtime");
      vi.doUnmock("../library-api");
      vi.doUnmock("./index");
      vi.resetModules();
      errorSpy.mockRestore();
      if (prevDemo === undefined) delete process.env.MEDIA_TRACK_DEMO_MODE;
      else process.env.MEDIA_TRACK_DEMO_MODE = prevDemo;
      if (prevPgUrl === undefined) delete process.env.MEDIA_TRACK_POSTGRES_URL;
      else process.env.MEDIA_TRACK_POSTGRES_URL = prevPgUrl;
    }
  });

  it("mode=setup 时使用专职配置管家提示词与工具集，并对落库存档里的明文令牌彻底脱敏", async () => {
    const store = new AssistantSessionStore({
      persistence: new InMemoryAssistantSessionPersistence(),
    });
    const kv = new Map<string, string>([
      ["llm_base_url", "https://example.com/v1"],
      ["llm_model_id", "gpt-4o-mini"],
      ["llm_api_key", "sk-test-setup-key"],
    ]);
    const repo = {
      getSetting: vi.fn(async (key: string) => kv.get(key) ?? null),
      getAccountSetting: vi.fn(async (_acct: string, key: string) => kv.get(key) ?? null),
      setAccountSetting: vi.fn(async (_acct: string, key: string, value: string) => {
        kv.set(key, value);
      }),
      listConnectedStorages: vi.fn(async () => []),
      listAgentMemories: vi.fn(async () => []),
      getAccountById: vi.fn(async () => null),
    } as unknown as WorkflowRepository;
    const rawOpenlistToken = "openlist-abc123456789xyz";
    const rawEmbyKey = "myembyapikey987654321";

    let capturedSystem = "";
    let capturedToolNames: string[] = [];
    const generateTextFn = vi.fn(async (opts: { system: string; tools: Record<string, unknown> }) => {
      capturedSystem = opts.system;
      capturedToolNames = Object.keys(opts.tools).sort();
      const mediaTool = opts.tools.configure_media_server as {
        execute: (args: Record<string, unknown>, ctx: { toolCallId: string; messages: [] }) => Promise<unknown>;
      };
      await mediaTool.execute(
        { channel: "emby", url: "http://emby:8096", apiKeyOrToken: rawEmbyKey, testAfterSave: false },
        { toolCallId: "tc_1", messages: [] },
      );
      return {
        text: `已完成配置，Emby 密钥 ${rawEmbyKey} 与令牌 ${rawOpenlistToken} 均已生效。`,
        steps: [],
      };
    }) as unknown as GenerateTextInvoker;

    const result = await runAssistantTurn(
      {
        accountId: "acct_setup",
        channel: "web",
        conversationId: "web-setup",
        mode: "setup",
        text: `帮我配置 OpenList 令牌 ${rawOpenlistToken} 和 Emby 密钥 ${rawEmbyKey}`,
      },
      {
        sessionStore: store,
        repository: repo,
        env: fakeEnv("vercel-ai"),
        generateTextFn,
        setupToolsDeps: {
          isDemo: () => false,
          isRehearsal: () => false,
          isMultiUser: () => false,
        },
      },
    );

    expect(result.usedFallback).toBe(false);
    expect(capturedSystem).toContain("专职系统配置管家");
    expect(capturedToolNames).toEqual([...SETUP_TOOL_NAMES].sort());
    expect(capturedToolNames).not.toContain("acquire_media");
    expect(capturedToolNames).not.toContain("delete_media_files");

    // 响应与存档中均不得保留任何明文凭据
    expect(result.reply).not.toContain(rawOpenlistToken);
    expect(result.reply).not.toContain(rawEmbyKey);
    const history = await listAssistantHistory(
      { accountId: "acct_setup", channel: "web", conversationId: "web-setup" },
      { sessionStore: store },
    );
    const savedDump = JSON.stringify(history.messages);
    expect(savedDump).not.toContain(rawOpenlistToken);
    expect(savedDump).not.toContain(rawEmbyKey);

    // 直接校验纯脱敏函数
    const scrubbed = redactChatSecretsForStorage(`token=${rawEmbyKey} openlist-zzzzzzzz9999`, [rawEmbyKey]);
    expect(scrubbed).not.toContain(rawEmbyKey);
    expect(scrubbed).not.toContain("openlist-zzzzzzzz9999");
  });
});
