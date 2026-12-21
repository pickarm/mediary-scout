import type { ConnectedStorage, WorkflowRepository } from "@media-track/workflow";
import { describe, expect, it, vi } from "vitest";
import { createSetupAssistantTools, SETUP_TOOL_NAMES } from "./setup-tools";

type ExecTool = {
  execute: (args: Record<string, unknown>, opts: { toolCallId: string; messages: [] }) => Promise<Record<string, unknown>>;
};

function createFakeRepo(options?: {
  settings?: Record<string, string>;
  storages?: ConnectedStorage[];
  isOwner?: boolean;
}) {
  const settings = new Map<string, string>(Object.entries(options?.settings ?? {}));
  const repo = {
    getSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
    setSetting: vi.fn(async (key: string, value: string) => {
      settings.set(key, value);
    }),
    deleteSetting: vi.fn(async (key: string) => {
      settings.delete(key);
    }),
    getAccountSetting: vi.fn(async (_acct: string, key: string) => settings.get(key) ?? null),
    setAccountSetting: vi.fn(async (_acct: string, key: string, value: string) => {
      settings.set(key, value);
    }),
    listConnectedStorages: vi.fn(async () => options?.storages ?? []),
    getAccountById: vi.fn(async (id: string) => ({
      id,
      username: "user",
      isOwner: options?.isOwner ?? false,
    })),
  } as unknown as WorkflowRepository;
  return { repo, settings };
}

function callTool(tools: Record<string, unknown>, name: string, args: Record<string, unknown> = {}) {
  const target = tools[name] as ExecTool;
  return target.execute(args, { toolCallId: `test_${name}`, messages: [] });
}

describe("专职配置管家工具箱（setup-tools）", () => {
  it("应注册全部 8 个配置管家工具", () => {
    const { repo } = createFakeRepo();
    const tools = createSetupAssistantTools({
      accountId: "acct_default",
      deps: { repository: repo, isDemo: () => false, isRehearsal: () => false, isMultiUser: () => false },
    });
    expect(Object.keys(tools).sort()).toEqual([...SETUP_TOOL_NAMES].sort());
  });

  it("audit_system_setup 返回脱敏体检结果并能识别 OpenList 挂载子目录过期", async () => {
    const { repo } = createFakeRepo({
      settings: {
        media_server_emby_url: "http://emby:8096",
        media_server_emby_api_key: "super-secret-emby-key-9999",
      },
      storages: [
        {
          id: "st_gy",
          accountId: "acct_default",
          provider: "guangya",
          providerUid: "u1",
          label: "光鸭云盘",
          payload: { token: "raw-drive-token-secret" },
          rootCid: "r1",
          moviesCid: "m1",
          tvCid: null,
          animeCid: null,
          status: "active",
          frozenReason: null,
          frozenAt: null,
          createdAt: "2026-12-21T00:00:00.000Z",
        },
      ],
    });

    const tools = createSetupAssistantTools({
      accountId: "acct_default",
      deps: {
        repository: repo,
        isDemo: () => false,
        isRehearsal: () => false,
        isMultiUser: () => false,
        env: { NODE_ENV: "test" },
        probeDirs: async () => [{ path: "/media", exists: true, writable: true }],
        getStrmRootStatusFn: async () => ({
          strmRoot: "/media",
          source: "setting",
          configuredRoot: "/media",
          envDefaultStrmRoot: "/app/strm",
          sentinelHealthy: true,
          sentinelMessage: "读写正常",
        }),
        getStrmOverviewFn: async () => ({
          ok: true,
          strmRoot: "/media",
          sentinelHealthy: true,
          sentinelMessage: "读写正常",
          counts: {
            mappingsEnabled: 0,
            entriesTotal: 0,
            scrapedDone: 0,
            pendingConflicts: 0,
            pendingDeletes: 0,
          },
          runningJob: null,
          mappings: [],
          settings: {
            accountId: "acct_default",
            enabled: true,
            openlistBaseUrl: "http://openlist:5244",
            openlistAuthMode: "token",
            openlistUsername: "",
            hasOpenlistToken: true,
            openlistTokenMask: "op****9999",
            hasOpenlistPassword: false,
            openlistPasswordMask: "",
            playUrlPrefix: "https://openlist.example.com",
            urlEncodingMode: "segment",
            dailyReconcileEnabled: true,
            dailyReconcileHour: 3,
            cloudMissingAbortThresholdCount: 10,
            cloudMissingAbortThresholdRatio: 0.3,
            deleteSyncMode: "approval",
            deleteBatchFuseCount: 10,
            deleteDelaySeconds: 15,
            hasEmbyWebhookSecret: false,
            embyWebhookSecretMask: "",
            embyWebhookPath: "/api/strm/emby-webhook",
            updatedAt: "2026-12-21T00:00:00.000Z",
            scraper: {
              enabled: true,
              enableTmdb: true,
              enableDouban: true,
              enableImdb: true,
              enableBangumi: true,
              enableOmdb: false,
              hasOmdbApiKey: false,
              omdbApiKeyMask: "",
              enableFanart: false,
              hasFanartApiKey: false,
              fanartApiKeyMask: "",
              ratingPriority: ["tmdb"],
              writeLockdata: false,
              respectExistingLockdata: true,
              forceOverwrite: false,
              artwork: {
                poster: true,
                fanart: true,
                clearlogo: true,
                banner: false,
                thumb: true,
                seasonPoster: true,
                episodeThumb: true,
                disc: false,
                extraFanartCount: 0,
                downloadActors: false,
              },
            },
          },
        }),
        testOpenListFn: async () => ({ ok: true, message: "连接成功", rootCount: 2 }),
        browseOpenListFn: async (_acct, targetPath) => {
          if (targetPath === "/") {
            return {
              ok: true,
              path: "/",
              items: [
                { name: "GY", path: "/GY", isDir: true, size: 0 },
                { name: "QK", path: "/QK", isDir: true, size: 0 },
              ],
            };
          }
          if (targetPath === "/GY") {
            throw new Error("OpenList 中该网盘的登录凭证已过期或失效（invalid_grant）");
          }
          return {
            ok: true,
            path: targetPath,
            items: [{ name: "Mediary Scout", path: `${targetPath}/Mediary Scout`, isDir: true, size: 0 }],
          };
        },
        fetchImpl: vi.fn(async () => ({
          ok: true,
          status: 200,
          json: async () => ({ ServerName: "我的Emby", Version: "4.8.10" }),
        })) as unknown as typeof fetch,
        getDoubanConfigFn: async () =>
          ({
            enabled: false,
            uid: "",
            hasCookie: false,
            syncIntervalHours: 6,
            lastStatus: "idle",
          }) as never,
        readMessagingFn: async () => [],
        getMessagingHealthFn: () => [],
        queryLogsFn: async () => [],
      },
    });

    const res = await callTool(tools, "audit_system_setup");
    expect(res.ok).toBe(true);
    const json = JSON.stringify(res);
    expect(json).not.toContain("super-secret-emby-key-9999");
    expect(json).not.toContain("raw-drive-token-secret");
    expect(json).toContain("invalid_grant");
    expect(json).toContain("我的Emby");
    const checklist = res.checklist as Array<{ key: string; status: string }>;
    expect(checklist.find((c) => c.key === "openlist")?.status).toBe("warning");
    expect(checklist.find((c) => c.key === "media_server")?.status).toBe("ok");
  });

  it("configure_openlist 保存后自动实测并登记明文令牌用于脱敏", async () => {
    const { repo } = createFakeRepo();
    const captured: string[] = [];
    const testOpenListFn = vi.fn(async () => ({ ok: true, message: "连接成功", rootCount: 1 }));
    const tools = createSetupAssistantTools({
      accountId: "acct_default",
      onSecretInput: (s) => captured.push(s),
      deps: {
        repository: repo,
        isDemo: () => false,
        isRehearsal: () => false,
        isMultiUser: () => false,
        saveStrmSettingsFn: vi.fn(async (_acct, patch) => ({
          accountId: "acct_default",
          enabled: patch.enabled ?? true,
          openlistBaseUrl: patch.openlistBaseUrl ?? "http://openlist:5244",
          openlistAuthMode: "token" as const,
          openlistUsername: "",
          hasOpenlistToken: true,
          openlistTokenMask: "op****abcd",
          hasOpenlistPassword: false,
          openlistPasswordMask: "",
          playUrlPrefix: patch.playUrlPrefix ?? "",
          urlEncodingMode: "segment" as const,
          dailyReconcileEnabled: true,
          dailyReconcileHour: 3,
          cloudMissingAbortThresholdCount: 10,
          cloudMissingAbortThresholdRatio: 0.3,
          deleteSyncMode: "approval" as const,
          deleteBatchFuseCount: 10,
          deleteDelaySeconds: 15,
          hasEmbyWebhookSecret: false,
          embyWebhookSecretMask: "",
          embyWebhookPath: "/api/strm/emby-webhook",
          updatedAt: "2026-12-21T00:00:00.000Z",
          scraper: {
            enabled: true,
            enableTmdb: true,
            enableDouban: true,
            enableImdb: true,
            enableBangumi: true,
            enableOmdb: false,
            hasOmdbApiKey: false,
            omdbApiKeyMask: "",
            enableFanart: false,
            hasFanartApiKey: false,
            fanartApiKeyMask: "",
            ratingPriority: ["tmdb"],
            writeLockdata: false,
            respectExistingLockdata: true,
            forceOverwrite: false,
            artwork: {
              poster: true,
              fanart: true,
              clearlogo: true,
              banner: false,
              thumb: true,
              seasonPoster: true,
              episodeThumb: true,
              disc: false,
              extraFanartCount: 0,
              downloadActors: false,
            },
          },
        })),
        testOpenListFn,
        browseOpenListFn: vi.fn(async (_acct, p) => ({
          ok: true as const,
          path: p,
          items: p === "/" ? [{ name: "QK", path: "/QK", isDir: true, size: 0 }] : [],
        })),
      },
    });

    const token = "openlist-real-token-123456789abcd";
    const res = await callTool(tools, "configure_openlist", {
      openlistBaseUrl: "http://openlist:5244",
      openlistToken: token,
      playUrlPrefix: "https://openlist.example.com",
    });

    expect(res.ok).toBe(true);
    expect(captured).toContain(token);
    expect(testOpenListFn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(res)).not.toContain(token);
  });

  it("configure_media_server 校验地址、写入配置并实测 Emby 连通性", async () => {
    const { repo, settings } = createFakeRepo();
    const captured: string[] = [];
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ServerName: "家庭影院Emby", Version: "4.8.11" }),
    })) as unknown as typeof fetch;

    const tools = createSetupAssistantTools({
      accountId: "acct_default",
      onSecretInput: (s) => captured.push(s),
      deps: {
        repository: repo,
        isDemo: () => false,
        isRehearsal: () => false,
        isMultiUser: () => false,
        fetchImpl: fetchMock,
      },
    });

    const apiKey = "emby-secret-api-key-987654";
    const res = await callTool(tools, "configure_media_server", {
      channel: "emby",
      url: "http://emby:8096/",
      apiKeyOrToken: apiKey,
      delaySeconds: 10,
    });

    expect(res.ok).toBe(true);
    expect(settings.get("media_server_emby_url")).toBe("http://emby:8096");
    expect(settings.get("media_server_emby_api_key")).toBe(apiKey);
    expect(settings.get("media_server_refresh_delay_sec")).toBe("10");
    expect(captured).toContain(apiKey);
    expect(JSON.stringify(res)).not.toContain(apiKey);
    expect(String(res.summary)).toContain("家庭影院Emby");
  });

  it("configure_strm_root 在多用户模式下拒绝非站主账号", async () => {
    const { repo } = createFakeRepo({ isOwner: false });
    const saveFn = vi.fn();
    const tools = createSetupAssistantTools({
      accountId: "acct_member_2",
      deps: {
        repository: repo,
        isDemo: () => false,
        isRehearsal: () => false,
        isMultiUser: () => true,
        saveStrmRootFn: saveFn,
      },
    });

    const res = await callTool(tools, "configure_strm_root", { strmRootDir: "/media" });
    expect(res.ok).toBe(false);
    expect(String(res.error)).toContain("仅站主");
    expect(saveFn).not.toHaveBeenCalled();
  });

  it("configure_core_services 仅在 PanSou 探活成功后才落库，演练模式拦截写操作", async () => {
    const { repo, settings } = createFakeRepo();
    const tools = createSetupAssistantTools({
      accountId: "acct_default",
      deps: {
        repository: repo,
        isDemo: () => false,
        isRehearsal: () => false,
        isMultiUser: () => false,
        probePanSouFn: vi.fn(async (url) =>
          url.includes("bad")
            ? { ok: false as const, reason: "unreachable" as const, message: "连接超时" }
            : { ok: true as const },
        ),
        saveDoubanConfigFn: vi.fn(async () => ({}) as never),
        testDoubanFn: vi.fn(async () => ({ ok: true, message: "豆瓣连通" }) as never),
      },
    });

    const bad = await callTool(tools, "configure_core_services", {
      pansouBaseUrl: "http://bad-pansou:8888",
    });
    expect(bad.ok).toBe(false);
    expect(settings.has("pansou_base_url")).toBe(false);

    const good = await callTool(tools, "configure_core_services", {
      pansouBaseUrl: "http://pansou:8888",
      tmdbApiKey: "tmdb-key-12345678",
      selectionPreference: "优先光鸭 4K 杜比视界",
      dailySweepTimes: ["08:00", "20:00"],
    });
    expect(good.ok).toBe(true);
    expect(settings.get("pansou_base_url")).toBe("http://pansou:8888");
    expect(settings.get("tmdb_api_key")).toBe("tmdb-key-12345678");
    expect(settings.get("selection_preference")).toBe("优先光鸭 4K 杜比视界");

    // 演练模式拒绝写入
    const rehearsalTools = createSetupAssistantTools({
      accountId: "acct_default",
      deps: { repository: repo, isDemo: () => false, isRehearsal: () => true, isMultiUser: () => false },
    });
    const blocked = await callTool(rehearsalTools, "configure_media_server", {
      channel: "emby",
      url: "http://emby:8096",
      apiKeyOrToken: "abc123456",
    });
    expect(blocked.ok).toBe(false);
    expect(String(blocked.error)).toContain("演练");
  });
});
