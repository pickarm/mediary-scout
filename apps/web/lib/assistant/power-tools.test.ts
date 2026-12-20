import {
  getGuangYaWriteCoordinator,
  setStorageWriteAccountKey,
  type ConnectedStorage,
  type StorageExecutor,
  type TrackedSeasonState,
  type WorkflowRepository,
} from "@media-track/workflow";
import type { StrmDirectoryMapping, StrmEntryRecord, StrmStore } from "@media-track/workflow/strm";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import type { SystemLogEntry } from "../system-log-redact";
import { MAX_DELETE_FILES_PER_CALL } from "./power-tools";
import type { AssistantToolReceipt } from "./session-store";
import { createAssistantTools } from "./tools";

function createStorageFixture(overrides: Partial<ConnectedStorage> = {}): ConnectedStorage {
  return {
    id: "st_115_main",
    accountId: "acct_owner",
    provider: "pan115",
    providerUid: "uid_115_001",
    label: "主力 115",
    payload: { cookie: "UID=secret_cookie_115" },
    rootCid: "cid_root_protected",
    moviesCid: "cid_movies_protected",
    tvCid: "cid_tv_protected",
    animeCid: "cid_anime_protected",
    status: "active",
    frozenReason: null,
    frozenAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function createMovieTrackedState(overrides: Partial<TrackedSeasonState> = {}): TrackedSeasonState {
  return {
    accountId: "acct_owner",
    connectedStorageId: "st_115_main",
    title: {
      id: "tmdb_movie_51608",
      tmdbId: 51608,
      type: "movie",
      title: "让子弹飞",
      originalTitle: "Let the Bullets Fly",
      year: 2010,
      releaseDate: "2010-12-16",
      aliases: ["让子弹飞一会儿"],
      posterPath: null,
      backdropPath: null,
      overview: "",
    },
    season: {
      id: "tmdb_movie_51608_s1",
      mediaTitleId: "tmdb_movie_51608",
      seasonNumber: 1,
      status: "completed",
      qualityPreference: "4K",
      storageDirectoryId: "",
      totalEpisodes: 1,
      latestAiredEpisode: 1,
      latestAiredSource: "metadata",
    },
    episodes: [
      {
        trackedSeasonId: "tmdb_movie_51608_s1",
        episodeCode: "MOVIE",
        airDate: "2010-12-16",
        title: "让子弹飞",
        airStatus: "aired",
        obtained: true,
        metadataStatus: "confirmed",
        verifiedFileIds: ["file_ghost_1"],
      },
    ],
    ...overrides,
  };
}

function createFakeRepo(overrides: Partial<WorkflowRepository> = {}): WorkflowRepository {
  return {
    getSetting: vi.fn(async () => null),
    getAccountSetting: vi.fn(async () => null),
    listConnectedStorages: vi.fn(async () => [createStorageFixture()]),
    listTrackedSeasonStates: vi.fn(async () => [createMovieTrackedState()]),
    listActiveWorkflowRuns: vi.fn(async () => []),
    untrackTitle: vi.fn(async () => ({ status: "untracked" as const, removedSeasons: 1 })),
    createUserMessage: vi.fn(async (input) => ({
      id: "msg_replace_001",
      accountId: input.accountId,
      drive: input.drive,
      titleKey: input.titleKey,
      body: input.body,
      episodeTags: input.episodeTags,
      status: "pending" as const,
      urgent: false,
      runId: null,
      reply: null,
      createdAt: input.now,
      updatedAt: input.now,
      processedAt: null,
    })),
    markUserMessagesUrgent: vi.fn(async () => 1),
    getAccountById: vi.fn(async () => ({
      id: "acct_owner",
      username: "owner",
      passwordHash: "hash_owner",
      groupId: null,
      isOwner: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    })),
    ...overrides,
  } as unknown as WorkflowRepository;
}

function createMockStrmStore(overrides: Partial<StrmStore> = {}): StrmStore {
  return {
    findSettings: vi.fn(async () => ({
      accountId: "acct_owner",
      enabled: true,
      openlistBaseUrl: "http://127.0.0.1:5244",
      openlistAuthMode: "token" as const,
      openlistUsername: "",
      openlistTokenEncrypted: null,
      openlistPasswordEncrypted: null,
      playUrlPrefix: "",
      urlEncodingMode: "segment" as const,
      dailyReconcileEnabled: true,
      dailyReconcileHour: 4,
      cloudMissingAbortThresholdCount: 10,
      cloudMissingAbortThresholdRatio: 0.15,
      deleteSyncMode: "approval" as const,
      deleteBatchFuseCount: 10,
      deleteDelaySeconds: 15,
      embyWebhookSecretEncrypted: null,
      scraper: {
        enabled: true,
        enableTmdb: true,
        enableDouban: true,
        enableImdb: true,
        enableBangumi: true,
        enableOmdb: false,
        omdbApiKeyEncrypted: null,
        enableFanart: false,
        fanartApiKeyEncrypted: null,
        ratingPriority: ["douban", "imdb", "themoviedb", "bangumi"],
        writeLockdata: false,
        respectExistingLockdata: true,
        forceOverwrite: false,
        artwork: {
          poster: true,
          fanart: true,
          clearlogo: true,
          thumb: true,
          seasonPoster: true,
          episodeThumb: true,
          banner: false,
          disc: false,
          extraFanartCount: 0,
          downloadActors: false,
        },
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
    })),
    listMappings: vi.fn(async () => [
      {
        id: "map_115_movies",
        accountId: "acct_owner",
        connectedStorageId: "st_115_main",
        storageLabel: "主力 115",
        remoteRootId: "cid_movies_protected",
        remoteRootPath: "/电影",
        openlistPath: "/115/电影",
        localSubpath: "movies",
        embyPathPrefix: "/media/strm/movies",
        mediaKind: "movie" as const,
        copySubtitles: true,
        uploadScrapedToCloud: false,
        enabled: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ] as StrmDirectoryMapping[]),
    findEntriesByMedia: vi.fn(async () => [] as StrmEntryRecord[]),
    listConflicts: vi.fn(async () => []),
    getScrapeRecord: vi.fn(async () => null),
    markEntriesStatusByIds: vi.fn(async () => 0),
    ...overrides,
  } as unknown as StrmStore;
}

function createFakePool(rowsByQuery: {
  organized?: Array<Record<string, unknown>>;
  naming?: Array<Record<string, unknown>>;
  bindings?: Array<Record<string, unknown>>;
  failedOrg?: Array<Record<string, unknown>>;
} = {}): { pool: Pool; querySpy: ReturnType<typeof vi.fn> } {
  const querySpy = vi.fn(async (sql: string) => {
    if (sql.includes("FROM library_organized_index")) {
      return { rows: rowsByQuery.organized ?? [], rowCount: rowsByQuery.organized?.length ?? 0 };
    }
    if (sql.includes("FROM library_acquisition_naming_files")) {
      return { rows: rowsByQuery.naming ?? [], rowCount: rowsByQuery.naming?.length ?? 0 };
    }
    if (sql.includes("FROM library_file_bindings")) {
      return { rows: rowsByQuery.bindings ?? [], rowCount: rowsByQuery.bindings?.length ?? 0 };
    }
    if (sql.includes("FROM library_organization_operations")) {
      return { rows: rowsByQuery.failedOrg ?? [], rowCount: rowsByQuery.failedOrg?.length ?? 0 };
    }
    if (sql.trim().startsWith("DELETE FROM")) {
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
  return { pool: { query: querySpy } as unknown as Pool, querySpy };
}

async function execTool(
  tools: ReturnType<typeof createAssistantTools>,
  name: string,
  args: Record<string, unknown>,
) {
  const target = tools[name] as {
    execute: (input: Record<string, unknown>, ctx: { toolCallId: string; messages: [] }) => Promise<Record<string, unknown>>;
  };
  return target.execute(args, { toolCallId: `test_${name}`, messages: [] });
}

describe("高权限运维工具 1：verify_media_presence 四层穿透核验", () => {
  it("账本有记录但网盘查无真实文件时，应诊断为 ghost_record 并给出清理重拉建议", async () => {
    const { pool } = createFakePool({
      organized: [
        {
          connected_storage_id: "st_115_main",
          file_id: "file_ghost_1",
          parent_directory_id: "dir_movie_bullets",
          target_root_id: "cid_movies_protected",
          organized_name: "让子弹飞 (2010).mkv",
          organized_relative_path: "让子弹飞 (2010)/让子弹飞 (2010).mkv",
        },
      ],
    });
    const recordLog = vi.fn();
    const fakeExecutor = {
      listDirectoryPage: vi.fn(async () => ({ items: [], nextPage: null })),
      listChildDirectories: vi.fn(async () => []),
      listVideoFiles: vi.fn(async () => []),
    } as unknown as StorageExecutor;

    const tools = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: createFakeRepo(),
        pool,
        isRehearsal: () => false,
        powerTools: {
          isDemo: () => false,
          strmStore: createMockStrmStore(),
          strmRoot: "/tmp/strm",
          recordLog: recordLog as unknown as typeof import("../system-log-store").recordSystemLog,
          getStorageExecutor: vi.fn(async () => fakeExecutor),
          createOpenListClientFn: vi.fn(async () => null),
          readMediaServerCfg: vi.fn(async () => ({
            emby: { url: "http://127.0.0.1:8096", apiKey: "emby_secret_key_xyz" },
            jellyfin: null,
            plex: null,
            webhookUrl: null,
            delaySeconds: 0,
          })),
          fetchImpl: vi.fn(async () => new Response(JSON.stringify({ Items: [] }), { status: 200 })) as unknown as typeof fetch,
        },
      },
    });

    const res = await execTool(tools, "verify_media_presence", { query: "让子弹飞" });
    expect(res.ok).toBe(true);
    expect(res.diagnosis).toBe("ghost_record");
    expect(String(res.recommendedAction)).toContain("untrack_ghost");
    expect(String(res.recommendedAction)).toContain("reacquireNow=true");
    expect(JSON.stringify(res)).not.toContain("emby_secret_key_xyz");
    expect(recordLog).toHaveBeenCalledTimes(1);
  });

  it("网盘有真实文件但本地缺少 .strm 时应诊断为 missing_strm；STRM 正常但 Emby 未收录时应诊断为 missing_in_emby 且脱敏 API Key", async () => {
    const { pool } = createFakePool({
      organized: [
        {
          connected_storage_id: "st_115_main",
          file_id: "file_real_1",
          parent_directory_id: "dir_movie_bullets",
          target_root_id: "cid_movies_protected",
          organized_name: "让子弹飞 (2010).mkv",
          organized_relative_path: "让子弹飞 (2010)/让子弹飞 (2010).mkv",
        },
      ],
    });
    const fakeExecutor = {
      listDirectoryPage: vi.fn(async () => ({
        items: [
          {
            fileId: "file_real_1",
            parentId: "dir_movie_bullets",
            name: "让子弹飞 (2010).mkv",
            isDirectory: false,
            sizeBytes: 12_000_000_000,
          },
        ],
        nextPage: null,
      })),
    } as unknown as StorageExecutor;

    // 场景 A：无 STRM -> missing_strm
    const toolsMissingStrm = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: createFakeRepo(),
        pool,
        powerTools: {
          isDemo: () => false,
          strmStore: createMockStrmStore({ findEntriesByMedia: vi.fn(async () => []) }),
          strmRoot: "/tmp/strm",
          recordLog: vi.fn() as unknown as typeof import("../system-log-store").recordSystemLog,
          getStorageExecutor: vi.fn(async () => fakeExecutor),
          readMediaServerCfg: vi.fn(async () => ({
            emby: null,
            jellyfin: null,
            plex: null,
            webhookUrl: null,
            delaySeconds: 0,
          })),
        },
      },
    });
    const resStrm = await execTool(toolsMissingStrm, "verify_media_presence", {
      tmdbId: 51608,
      mediaType: "movie",
    });
    expect(resStrm.ok).toBe(true);
    expect(resStrm.diagnosis).toBe("missing_strm");

    // 场景 B：网盘 + STRM 正常，但 Emby 未收录 -> missing_in_emby
    const strmEntry: StrmEntryRecord = {
      id: "se_1",
      accountId: "acct_owner",
      mappingId: "map_115_movies",
      connectedStorageId: "st_115_main",
      remoteFileId: "file_real_1",
      remotePath: "/电影/让子弹飞 (2010)/让子弹飞 (2010).mkv",
      openlistPath: "/115/电影/让子弹飞 (2010)/让子弹飞 (2010).mkv",
      localStrmPath: "movies/让子弹飞 (2010)/让子弹飞 (2010).strm",
      fileSizeBytes: 12_000_000_000,
      tmdbId: 51608,
      mediaType: "movie",
      title: "让子弹飞",
      year: 2010,
      seasonNumber: null,
      episodeCodes: [],
      strmHash: "hash1",
      scrapeStatus: "done",
      cloudUploadStatus: "none",
      status: "active",
      lastSeenAt: "2026-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toContain("AnyProviderIdEquals=tmdb.51608");
      expect((init?.headers as Record<string, string>)["X-Emby-Token"]).toBe("emby_super_secret_token");
      return new Response(JSON.stringify({ Items: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const toolsMissingEmby = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: createFakeRepo(),
        pool,
        powerTools: {
          isDemo: () => false,
          strmStore: createMockStrmStore({ findEntriesByMedia: vi.fn(async () => [strmEntry]) }),
          strmRoot: "/tmp/strm",
          recordLog: vi.fn() as unknown as typeof import("../system-log-store").recordSystemLog,
          getStorageExecutor: vi.fn(async () => fakeExecutor),
          checkLocalFileExists: vi.fn(async () => ({ exists: true, sizeBytes: 128 })),
          readMediaServerCfg: vi.fn(async () => ({
            emby: { url: "http://127.0.0.1:8096", apiKey: "emby_super_secret_token" },
            jellyfin: null,
            plex: null,
            webhookUrl: null,
            delaySeconds: 0,
          })),
          fetchImpl: fetchMock,
        },
      },
    });
    const resEmby = await execTool(toolsMissingEmby, "verify_media_presence", {
      tmdbId: 51608,
      mediaType: "movie",
    });
    expect(resEmby.ok).toBe(true);
    expect(resEmby.diagnosis).toBe("missing_in_emby");
    expect(JSON.stringify(resEmby)).not.toContain("emby_super_secret_token");

    // 场景 C：存在跨盘冲突 -> strm_conflict
    const toolsConflict = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: createFakeRepo(),
        pool,
        powerTools: {
          isDemo: () => false,
          strmStore: createMockStrmStore({
            findEntriesByMedia: vi.fn(async () => [strmEntry]),
            listConflicts: vi.fn(async () => [
              {
                id: "cf_1",
                accountId: "acct_owner",
                identityKey: "movie:51608",
                mediaType: "movie" as const,
                tmdbId: 51608,
                title: "让子弹飞",
                year: 2010,
                seasonNumber: null,
                episodeCode: null,
                existingSide: {
                  connectedStorageId: "st_115_main",
                  storageLabel: "115",
                  mappingId: "map_115_movies",
                  remoteFileId: "f1",
                  remotePath: "/a.mkv",
                  openlistPath: "/115/a.mkv",
                  fileName: "让子弹飞.1080p.mkv",
                  fileSizeBytes: 5_000_000_000,
                  qualityTag: "1080P",
                },
                incomingSide: {
                  connectedStorageId: "st_quark",
                  storageLabel: "夸克",
                  mappingId: "map_quark",
                  remoteFileId: "f2",
                  remotePath: "/b.mkv",
                  openlistPath: "/quark/b.mkv",
                  fileName: "让子弹飞.4K.mkv",
                  fileSizeBytes: 25_000_000_000,
                  qualityTag: "4K",
                },
                status: "pending" as const,
                resolvedAt: null,
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ]),
          }),
          strmRoot: "/tmp/strm",
          recordLog: vi.fn() as unknown as typeof import("../system-log-store").recordSystemLog,
          getStorageExecutor: vi.fn(async () => fakeExecutor),
          checkLocalFileExists: vi.fn(async () => ({ exists: true, sizeBytes: 128 })),
          readMediaServerCfg: vi.fn(async () => ({
            emby: null,
            jellyfin: null,
            plex: null,
            webhookUrl: null,
            delaySeconds: 0,
          })),
        },
      },
    });
    const resConflict = await execTool(toolsConflict, "verify_media_presence", {
      tmdbId: 51608,
      mediaType: "movie",
    });
    expect(resConflict.ok).toBe(true);
    expect(resConflict.diagnosis).toBe("strm_conflict");
  });

  it("网盘冻结或接口失败时单盘隔离并输出 drive_unreachable，Emby 异常时绝不泄露 API Key", async () => {
    const { pool } = createFakePool();
    const frozenRepo = createFakeRepo({
      listConnectedStorages: vi.fn(async () => [
        createStorageFixture({ status: "frozen", frozenReason: "Cookie 已失效" }),
      ]),
    });

    const tools = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: frozenRepo,
        pool,
        powerTools: {
          isDemo: () => false,
          strmStore: createMockStrmStore(),
          strmRoot: "/tmp/strm",
          recordLog: vi.fn() as unknown as typeof import("../system-log-store").recordSystemLog,
          readMediaServerCfg: vi.fn(async () => ({
            emby: { url: "http://127.0.0.1:8096", apiKey: "emby_leaked_check_9999" },
            jellyfin: null,
            plex: null,
            webhookUrl: null,
            delaySeconds: 0,
          })),
          fetchImpl: vi.fn(async () => {
            throw new Error("connect failed with token=emby_leaked_check_9999");
          }) as unknown as typeof fetch,
        },
      },
    });

    const res = await execTool(tools, "verify_media_presence", { tmdbId: 51608, mediaType: "movie" });
    expect(res.ok).toBe(true);
    expect(res.diagnosis).toBe("drive_unreachable");
    expect(JSON.stringify(res)).not.toContain("emby_leaked_check_9999");
  });

  it("缺少 parentDirectoryId 且未配置 OpenList，或目录翻页超上限截断时，绝不应误判为 ghost_record", async () => {
    // 场景 1：仅 strm_entry 提供 remoteFileId（无 parentDirectoryId）且无 OpenList 客户端
    const { pool: emptyPool } = createFakePool();
    const strmEntryNoParent: StrmEntryRecord = {
      id: "se_no_parent",
      accountId: "acct_owner",
      mappingId: "map_115_movies",
      connectedStorageId: "st_115_main",
      remoteFileId: "file_only_in_strm",
      remotePath: "/电影/让子弹飞.mkv",
      openlistPath: "/115/电影/让子弹飞.mkv",
      localStrmPath: "movies/让子弹飞.strm",
      fileSizeBytes: 5_000_000_000,
      tmdbId: 51608,
      mediaType: "movie",
      title: "让子弹飞",
      year: 2010,
      seasonNumber: null,
      episodeCodes: [],
      strmHash: "h1",
      scrapeStatus: "done",
      cloudUploadStatus: "none",
      status: "active",
      lastSeenAt: "2026-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const toolsNoOl = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: createFakeRepo(),
        pool: emptyPool,
        powerTools: {
          isDemo: () => false,
          strmStore: createMockStrmStore({ findEntriesByMedia: vi.fn(async () => [strmEntryNoParent]) }),
          strmRoot: "/tmp/strm",
          checkLocalFileExists: vi.fn(async () => ({ exists: true, sizeBytes: 120 })),
          getStorageExecutor: vi.fn(async () => ({
            listDirectoryPage: vi.fn(async () => ({ items: [], nextPage: null })),
          }) as unknown as StorageExecutor),
          createOpenListClientFn: vi.fn(async () => null),
          readMediaServerCfg: vi.fn(async () => ({
            emby: null,
            jellyfin: null,
            plex: null,
            webhookUrl: null,
            delaySeconds: 0,
          })),
          recordLog: vi.fn() as unknown as typeof import("../system-log-store").recordSystemLog,
        },
      },
    });
    const resNoOl = await execTool(toolsNoOl, "verify_media_presence", {
      tmdbId: 51608,
      mediaType: "movie",
    });
    expect(resNoOl.ok).toBe(true);
    expect(resNoOl.diagnosis).not.toBe("ghost_record");
    expect(resNoOl.diagnosis).toBe("drive_unreachable");

    // 场景 2：原生目录翻页超过 20 页上限截断，不得误判 ghost_record
    const { pool: pagedPool } = createFakePool({
      organized: [
        {
          connected_storage_id: "st_115_main",
          file_id: "file_deep_page",
          parent_directory_id: "dir_huge",
          target_root_id: "cid_movies_protected",
          organized_name: "让子弹飞.mkv",
          organized_relative_path: "让子弹飞.mkv",
        },
      ],
    });
    const toolsTruncated = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: createFakeRepo(),
        pool: pagedPool,
        powerTools: {
          isDemo: () => false,
          strmStore: createMockStrmStore(),
          strmRoot: "/tmp/strm",
          getStorageExecutor: vi.fn(async () => ({
            listDirectoryPage: vi.fn(async ({ page }: { page: number }) => ({
              items: [],
              nextPage: page + 1,
            })),
          }) as unknown as StorageExecutor),
          createOpenListClientFn: vi.fn(async () => null),
          readMediaServerCfg: vi.fn(async () => ({
            emby: null,
            jellyfin: null,
            plex: null,
            webhookUrl: null,
            delaySeconds: 0,
          })),
          recordLog: vi.fn() as unknown as typeof import("../system-log-store").recordSystemLog,
        },
      },
    });
    const resTruncated = await execTool(toolsTruncated, "verify_media_presence", {
      tmdbId: 51608,
      mediaType: "movie",
    });
    expect(resTruncated.ok).toBe(true);
    expect(resTruncated.diagnosis).not.toBe("ghost_record");
    expect(resTruncated.diagnosis).toBe("drive_unreachable");
  });
});

describe("高权限运维工具 2：replace_media 一句话洗版删旧", () => {
  it("应立即创建留言（默认透传 deleteOldOnSuccess=true）、标记加急、立即入队并写入审计日志", async () => {
    const repo = createFakeRepo();
    const enqueueUrgentReplace = vi.fn(async () => 1);
    const kickBackgroundWorker = vi.fn();
    const recordLog = vi.fn();

    const tools = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: repo,
        pool: createFakePool().pool,
        isRehearsal: () => false,
        now: () => "2026-06-01T12:00:00.000Z",
        powerTools: {
          isDemo: () => false,
          enqueueUrgentReplace,
          kickBackgroundWorker,
          recordLog: recordLog as unknown as typeof import("../system-log-store").recordSystemLog,
        },
      },
    });

    const res = await execTool(tools, "replace_media", {
      tmdbId: 51608,
      mediaType: "movie",
      reason: "没有中文字幕，请换带中文字幕的 4K 原盘",
    });

    expect(res.ok).toBe(true);
    expect(res.deleteOldOnSuccess).toBe(true);
    expect(res.messageId).toBe("msg_replace_001");
    expect(repo.createUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acct_owner",
        drive: "st_115_main",
        titleKey: "tmdb_movie_51608",
        episodeTags: ["MOVIE"],
        deleteOldOnSuccess: true,
      }),
    );
    expect(repo.markUserMessagesUrgent).toHaveBeenCalledTimes(1);
    expect(enqueueUrgentReplace).toHaveBeenCalledTimes(1);
    expect(kickBackgroundWorker).toHaveBeenCalledTimes(1);
    expect(recordLog).toHaveBeenCalledTimes(1);
  });

  it("演练模式拦截且未跟踪作品时应提示引导 acquire_media", async () => {
    const emptyRepo = createFakeRepo({ listTrackedSeasonStates: vi.fn(async () => []) });
    let rehearsal = true;
    const tools = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: emptyRepo,
        pool: createFakePool().pool,
        isRehearsal: () => rehearsal,
        powerTools: {
          isDemo: () => false,
          recordLog: vi.fn() as unknown as typeof import("../system-log-store").recordSystemLog,
        },
      },
    });

    const rehRes = await execTool(tools, "replace_media", {
      tmdbId: 51608,
      mediaType: "movie",
      reason: "画质模糊",
    });
    expect(rehRes.ok).toBe(false);
    expect(String(rehRes.error)).toContain("演练");

    rehearsal = false;
    const untrackedRes = await execTool(tools, "replace_media", {
      tmdbId: 99999,
      mediaType: "movie",
      reason: "画质模糊",
    });
    expect(untrackedRes.ok).toBe(false);
    expect(untrackedRes.needsAcquire).toBe(true);
    expect(String(untrackedRes.error)).toContain("acquire_media");
  });
});

describe("高权限运维工具 3：delete_media_files 受控安全删除与防误删铁律", () => {
  it("应严格执行演练拦截、20 文件上限拦截、根目录保护拦截及跨作品/未归属 fileId 越权拦截", async () => {
    const ownedRows = Array.from({ length: 22 }, (_, i) => ({
      connected_storage_id: "st_115_main",
      file_id: `file_ep_${i + 1}`,
      parent_directory_id: "dir_tv_show",
      target_root_id: "cid_tv_protected",
      organized_name: `S01E${String(i + 1).padStart(2, "0")}.mkv`,
      organized_relative_path: `Show/Season 1/S01E${String(i + 1).padStart(2, "0")}.mkv`,
    }));
    const { pool } = createFakePool({ organized: ownedRows });
    const deleteFilesSpy = vi.fn(async () => ({ deleted: [] as string[] }));
    const fakeExecutor = { deleteFiles: deleteFilesSpy } as unknown as StorageExecutor;

    let rehearsal = true;
    const tools = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: createFakeRepo(),
        pool,
        isRehearsal: () => rehearsal,
        powerTools: {
          isDemo: () => false,
          strmStore: createMockStrmStore(),
          recordLog: vi.fn() as unknown as typeof import("../system-log-store").recordSystemLog,
          getStorageExecutor: vi.fn(async () => fakeExecutor),
        },
      },
    });

    // 1. 演练模式硬拦截
    const rehRes = await execTool(tools, "delete_media_files", {
      mode: "delete_files",
      tmdbId: 51608,
      mediaType: "tv",
      fileIds: ["file_ep_1"],
      reason: "测试演练拦截",
    });
    expect(rehRes.ok).toBe(false);
    expect(deleteFilesSpy).not.toHaveBeenCalled();

    rehearsal = false;

    // 2. delete_files 超过 20 个文件硬上限拦截
    const over20Ids = Array.from({ length: MAX_DELETE_FILES_PER_CALL + 1 }, (_, i) => `file_ep_${i + 1}`);
    const overRes = await execTool(tools, "delete_media_files", {
      mode: "delete_files",
      tmdbId: 51608,
      mediaType: "tv",
      fileIds: over20Ids,
      reason: "批量删片",
    });
    expect(overRes.ok).toBe(false);
    expect(String(overRes.error)).toContain("20");
    expect(deleteFilesSpy).not.toHaveBeenCalled();

    // 3. delete_work 作品文件总数 > 20 硬上限拦截
    const overWorkRes = await execTool(tools, "delete_media_files", {
      mode: "delete_work",
      tmdbId: 51608,
      mediaType: "tv",
      reason: "删整部剧",
    });
    expect(overWorkRes.ok).toBe(false);
    expect(String(overWorkRes.error)).toContain("20");
    expect(deleteFilesSpy).not.toHaveBeenCalled();

    // 4. 根目录保护拦截（moviesCid / rootCid / "0"）
    const rootRes = await execTool(tools, "delete_media_files", {
      mode: "delete_files",
      tmdbId: 51608,
      mediaType: "tv",
      fileIds: ["cid_movies_protected"],
      reason: "恶意删目录",
    });
    expect(rootRes.ok).toBe(false);
    expect(String(rootRes.error)).toContain("根目录");
    expect(deleteFilesSpy).not.toHaveBeenCalled();

    // 5. 夹杂未归属/越权 fileId 时整批 fail-closed 拒绝
    const forgedRes = await execTool(tools, "delete_media_files", {
      mode: "delete_files",
      tmdbId: 51608,
      mediaType: "tv",
      fileIds: ["file_ep_1", "file_belongs_to_other_work_or_account"],
      reason: "越权探测",
    });
    expect(forgedRes.ok).toBe(false);
    expect(String(forgedRes.error)).toContain("未归属");
    expect(deleteFilesSpy).not.toHaveBeenCalled();
  });

  it("untrack_ghost + reacquireNow=true 应按真实网盘取消追踪、清幽灵索引与 STRM 并立刻重拉", async () => {
    const repo = createFakeRepo();
    const { pool, querySpy } = createFakePool();
    const queueMovie = vi.fn(async () => ({
      status: "queued" as const,
      titleId: "tmdb_movie_51608",
      workflowRunId: "run_reacquire_bullets",
    }));
    const cleanupLocalStrmEntries = vi.fn(async () => ({
      removedCount: 1,
      embyPaths: ["/media/strm/movies/让子弹飞 (2010)/让子弹飞 (2010).strm"],
    }));
    const refreshMediaServers = vi.fn(async () => ({ refreshed: ["Emby"], failures: [] }));
    const recordLog = vi.fn();

    const tools = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: repo,
        pool,
        isRehearsal: () => false,
        now: () => "2026-06-01T00:00:00.000Z",
        resolveStorage: vi.fn(async () => ({
          id: "st_115_main",
          frozen: false,
          unknown: false,
          provider: "pan115",
        })),
        prepareMovie: vi.fn(async () => ({
          title: createMovieTrackedState().title,
          keyword: "让子弹飞",
        })),
        queueMovie,
        powerTools: {
          isDemo: () => false,
          strmStore: createMockStrmStore({
            findEntriesByMedia: vi.fn(async () => [
              {
                id: "se_ghost",
                accountId: "acct_owner",
                mappingId: "map_115_movies",
                connectedStorageId: "st_115_main",
                remoteFileId: "file_ghost_1",
                remotePath: "/电影/让子弹飞.mkv",
                openlistPath: "/115/电影/让子弹飞.mkv",
                localStrmPath: "movies/让子弹飞.strm",
                fileSizeBytes: null,
                tmdbId: 51608,
                mediaType: "movie" as const,
                title: "让子弹飞",
                year: 2010,
                seasonNumber: null,
                episodeCodes: [],
                strmHash: "h",
                scrapeStatus: "pending" as const,
                cloudUploadStatus: "none" as const,
                status: "active" as const,
                lastSeenAt: "2026-01-01T00:00:00.000Z",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ]),
          }),
          cleanupLocalStrmEntries,
          refreshMediaServers,
          recordLog: recordLog as unknown as typeof import("../system-log-store").recordSystemLog,
        },
      },
    });

    const res = await execTool(tools, "delete_media_files", {
      mode: "untrack_ghost",
      tmdbId: 51608,
      mediaType: "movie",
      reacquireNow: true,
      reason: "网盘实查无文件，清理幽灵假记录并重拉",
    });

    expect(res.ok).toBe(true);
    // 关键校验：必须传真实 connectedStorageId="st_115_main"，而非 null
    expect(repo.untrackTitle).toHaveBeenCalledWith(
      51608,
      { accountId: "acct_owner", connectedStorageId: "st_115_main" },
      "movie",
      undefined,
    );
    expect(querySpy).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM library_organized_index"),
      expect.any(Array),
    );
    expect(cleanupLocalStrmEntries).toHaveBeenCalledTimes(1);
    expect(queueMovie).toHaveBeenCalledTimes(1);
    expect((res.reacquireResult as { workflowRunId?: string }).workflowRunId).toBe(
      "run_reacquire_bullets",
    );
    expect(recordLog).toHaveBeenCalledTimes(1);
  });

  it("delete_files 与 delete_work 在合法核验后应执行原生删除、清理数据库与 STRM 并精准刷新 Emby", async () => {
    const { pool } = createFakePool({
      organized: [
        {
          connected_storage_id: "st_115_main",
          file_id: "file_bad_1",
          parent_directory_id: "dir_movie_1",
          target_root_id: "cid_movies_protected",
          organized_name: "坏片.mkv",
          organized_relative_path: "让子弹飞 (2010)/坏片.mkv",
        },
      ],
    });
    const repo = createFakeRepo();
    const deleteFilesSpy = vi.fn(async () => ({ deleted: ["file_bad_1"] }));
    const fakeExecutor = { deleteFiles: deleteFilesSpy } as unknown as StorageExecutor;
    const refreshMediaServers = vi.fn(async () => ({ refreshed: ["Emby"], failures: [] }));
    const cleanupLocalStrmEntries = vi.fn(async () => ({
      removedCount: 1,
      embyPaths: ["/media/strm/movies/让子弹飞 (2010)/坏片.strm"],
    }));

    const tools = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: repo,
        pool,
        isRehearsal: () => false,
        powerTools: {
          isDemo: () => false,
          strmStore: createMockStrmStore({
            findEntriesByMedia: vi.fn(async () => [
              {
                id: "se_bad_1",
                accountId: "acct_owner",
                mappingId: "map_115_movies",
                connectedStorageId: "st_115_main",
                remoteFileId: "file_bad_1",
                remotePath: "/电影/让子弹飞 (2010)/坏片.mkv",
                openlistPath: "/115/电影/让子弹飞 (2010)/坏片.mkv",
                localStrmPath: "movies/让子弹飞 (2010)/坏片.strm",
                fileSizeBytes: 1000,
                tmdbId: 51608,
                mediaType: "movie" as const,
                title: "让子弹飞",
                year: 2010,
                seasonNumber: null,
                episodeCodes: [],
                strmHash: "h",
                scrapeStatus: "done" as const,
                cloudUploadStatus: "none" as const,
                status: "active" as const,
                lastSeenAt: "2026-01-01T00:00:00.000Z",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ]),
          }),
          getStorageExecutor: vi.fn(async () => fakeExecutor),
          cleanupLocalStrmEntries,
          refreshMediaServers,
          recordLog: vi.fn() as unknown as typeof import("../system-log-store").recordSystemLog,
        },
      },
    });

    const delRes = await execTool(tools, "delete_media_files", {
      mode: "delete_work",
      tmdbId: 51608,
      mediaType: "movie",
      reason: "删除错误影片",
    });

    expect(delRes.ok).toBe(true);
    expect(deleteFilesSpy).toHaveBeenCalledWith({
      directoryId: "dir_movie_1",
      fileIds: ["file_bad_1"],
    });
    expect(cleanupLocalStrmEntries).toHaveBeenCalledTimes(1);
    expect(repo.untrackTitle).toHaveBeenCalledTimes(1);
    expect(refreshMediaServers).toHaveBeenCalledTimes(1);
  });

  it("跨盘同 fileId 时 delete_files 未传网盘应拒绝防误删、delete_work 应覆盖双盘，且光鸭盘应复用工厂写锁键无锁序冲突", async () => {
    const storage115 = createStorageFixture({ id: "st_115_main", provider: "pan115" });
    const storageGuangYa = createStorageFixture({
      id: "zzz_st_guangya",
      provider: "guangya",
      providerUid: "",
      label: "光鸭云盘",
      payload: { accessToken: "", deviceId: "aaa_device_key" },
    });
    const { pool } = createFakePool({
      organized: [
        {
          connected_storage_id: "st_115_main",
          file_id: "shared_fid_001",
          parent_directory_id: "dir_115",
          target_root_id: "cid_movies_protected",
          organized_name: "让子弹飞.mkv",
          organized_relative_path: "让子弹飞/让子弹飞.mkv",
        },
        {
          connected_storage_id: "zzz_st_guangya",
          file_id: "shared_fid_001",
          parent_directory_id: "dir_gy",
          target_root_id: "cid_movies_protected",
          organized_name: "让子弹飞.mkv",
          organized_relative_path: "让子弹飞/让子弹飞.mkv",
        },
      ],
    });
    const repo = createFakeRepo({
      listConnectedStorages: vi.fn(async () => [storage115, storageGuangYa]),
    });

    const deletedCalls: Array<{ storageId: string; fileIds: string[] }> = [];
    const coordinator = getGuangYaWriteCoordinator();
    const getStorageExecutor = vi.fn(async (_acct: string, sid: string) => {
      const exec = {
        listDirectoryPage: vi.fn(async () => ({ items: [], nextPage: null })),
        deleteFiles: vi.fn(async ({ fileIds }: { directoryId: string; fileIds: string[] }) => {
          if (sid === "zzz_st_guangya") {
            // 模拟工厂内层校验同一把锁：若外层误锁了字典序更大的 storage.id 会直接抛 GUANGYA_WRITE_LOCK_ORDER
            await coordinator.run(["guangya:aaa_device_key"], async () => {
              await coordinator.assertHeld("guangya:aaa_device_key");
            });
          }
          deletedCalls.push({ storageId: sid, fileIds });
          return { deleted: fileIds };
        }),
      } as unknown as StorageExecutor;
      if (sid === "zzz_st_guangya") {
        setStorageWriteAccountKey(exec, "guangya:aaa_device_key", coordinator);
      }
      return exec;
    });

    const tools = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: repo,
        pool,
        isRehearsal: () => false,
        powerTools: {
          isDemo: () => false,
          strmStore: createMockStrmStore(),
          getStorageExecutor,
          refreshMediaServers: vi.fn(async () => ({ refreshed: [], failures: [] })),
          recordLog: vi.fn() as unknown as typeof import("../system-log-store").recordSystemLog,
        },
      },
    });

    // 1. delete_files 未传 connectedStorageId 且同 fileId 跨两盘命中 -> 必须 fail-closed 拒绝
    const ambiguous = await execTool(tools, "delete_media_files", {
      mode: "delete_files",
      tmdbId: 51608,
      mediaType: "movie",
      fileIds: ["shared_fid_001"],
      reason: "测试跨盘同 ID 防误删",
    });
    expect(ambiguous.ok).toBe(false);
    expect(String(ambiguous.error)).toContain("多张网盘");
    expect(deletedCalls).toHaveLength(0);

    // 2. delete_work 应同时删除 115 与光鸭两张盘上的文件，且光鸭盘不触发锁序冲突
    const workDel = await execTool(tools, "delete_media_files", {
      mode: "delete_work",
      tmdbId: 51608,
      mediaType: "movie",
      reason: "双盘清理",
    });
    expect(workDel.ok).toBe(true);
    expect(deletedCalls.map((c) => c.storageId).sort()).toEqual(["st_115_main", "zzz_st_guangya"]);
  });
});

describe("高权限运维工具 4–6：manage_strm_and_emby、manage_library_files、inspect_system_logs", () => {
  it("manage_strm_and_emby 应支持概览、触发同步刮削、冲突裁决、Emby 刷新及演练模式写拦截", async () => {
    const startStrmJobFn = vi.fn(async () => ({
      ok: true as const,
      message: "已启动「存量生成与补缺刮削」任务",
      runningJob: { active: true, mode: "full_sync_and_scrape", done: 0, total: 0, currentItem: null },
    }));
    const resolveStrmConflictFn = vi.fn(async () => ({
      ok: true as const,
      message: "《让子弹飞》已切换为新版本。",
      conflict: {} as never,
    }));
    const refreshMediaServers = vi.fn(async () => ({ refreshed: ["Emby"], failures: [] }));
    const receipts: AssistantToolReceipt[] = [];

    let rehearsal = true;
    const tools = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      onToolReceipt: (r) => receipts.push(r),
      deps: {
        repository: createFakeRepo(),
        pool: createFakePool().pool,
        isRehearsal: () => rehearsal,
        powerTools: {
          isDemo: () => false,
          getStrmOverviewFn: vi.fn(async () => ({
            ok: true as const,
            strmRoot: "/app/strm",
            sentinelHealthy: true,
            sentinelMessage: "ok",
            counts: {
              mappingsEnabled: 1,
              entriesTotal: 12,
              scrapedDone: 10,
              pendingConflicts: 1,
              pendingDeletes: 0,
            },
            runningJob: null,
            settings: { enabled: true } as never,
            mappings: [],
          })),
          startStrmJobFn,
          listStrmConflictsFn: vi.fn(async () => []),
          resolveStrmConflictFn,
          refreshMediaServers,
          recordLog: vi.fn() as unknown as typeof import("../system-log-store").recordSystemLog,
        },
      },
    });

    // 演练模式下允许只读 overview，拦截写操作 sync_and_scrape
    const ov = await execTool(tools, "manage_strm_and_emby", { action: "overview" });
    expect(ov.ok).toBe(true);
    const blocked = await execTool(tools, "manage_strm_and_emby", { action: "sync_and_scrape" });
    expect(blocked.ok).toBe(false);
    expect(startStrmJobFn).not.toHaveBeenCalled();

    rehearsal = false;
    const syncRes = await execTool(tools, "manage_strm_and_emby", { action: "sync_and_scrape" });
    expect(syncRes.ok).toBe(true);
    expect(startStrmJobFn).toHaveBeenCalledWith("acct_owner", { action: "full_sync_and_scrape" });

    const resolveRes = await execTool(tools, "manage_strm_and_emby", {
      action: "resolve_conflict",
      conflictId: "cf_1",
      resolution: "keep_incoming",
      deleteDiscardedCloud: true,
    });
    expect(resolveRes.ok).toBe(true);
    expect(resolveStrmConflictFn).toHaveBeenCalledWith("acct_owner", "cf_1", {
      resolution: "keep_incoming",
      deleteDiscardedCloud: true,
    });

    const embyRes = await execTool(tools, "manage_strm_and_emby", {
      action: "refresh_emby",
      embyPaths: ["/media/strm/movies/让子弹飞 (2010)"],
    });
    expect(embyRes.ok).toBe(true);
    expect(refreshMediaServers).toHaveBeenCalledTimes(1);
  });

  it("manage_library_files 应支持待确认列表、手动确认入库（唤醒自动整理）、画质去重查删", async () => {
    const confirmPendingFileFn = vi.fn(async () => ({ status: "confirmed" }));
    const wakeAutoOrgWorker = vi.fn();
    const deleteDuplicatesFn = vi.fn(async () => ({
      deletedFileIds: ["dup_low_1"],
      deletedSubtitleIds: [],
      failed: [],
      reclaimedBytes: 4 * 1024 * 1024 * 1024,
    }));
    const onFileReplacedForStrm = vi.fn(async () => undefined);
    const refreshMediaServers = vi.fn(async () => ({ refreshed: ["Emby"], failures: [] }));

    const tools = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: createFakeRepo(),
        pool: createFakePool().pool,
        isRehearsal: () => false,
        powerTools: {
          isDemo: () => false,
          listPendingConfirmationsFn: vi.fn(async () => ({
            items: [
              {
                taskId: "scan_1",
                fileId: "f_pending_1",
                status: "pending",
                reason: "多候选需确认",
                file: { name: "未知影片.mkv", path: "/未整理/未知影片.mkv", sizeBytes: 1000 },
                candidates: [{ tmdbId: 51608, mediaType: "movie", title: "让子弹飞", year: 2010 }],
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
            counts: { pending: 1, failed: 0, ignored: 0, total: 1 },
            latestTaskId: "scan_1",
            reidentifying: false,
            nextCursor: null,
            hasMore: false,
          })) as never,
          confirmPendingFileFn,
          wakeAutoOrgWorker,
          listDuplicatesFn: vi.fn(async () => ({
            groups: [],
            summary: {
              groupCount: 1,
              redundantFileCount: 1,
              protectedFileCount: 1,
              reclaimableBytes: 4 * 1024 * 1024 * 1024,
            },
          })) as never,
          deleteDuplicatesFn,
          onFileReplacedForStrm,
          refreshMediaServers,
          recordLog: vi.fn() as unknown as typeof import("../system-log-store").recordSystemLog,
        },
      },
    });

    const listPending = await execTool(tools, "manage_library_files", {
      action: "list_pending_confirmations",
    });
    expect(listPending.ok).toBe(true);
    expect(listPending.totalPending).toBe(1);

    const confirmRes = await execTool(tools, "manage_library_files", {
      action: "confirm_pending_file",
      taskId: "scan_1",
      fileId: "f_pending_1",
      tmdbId: 51608,
      mediaType: "movie",
    });
    expect(confirmRes.ok).toBe(true);
    expect(confirmPendingFileFn).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { accountId: "acct_owner", connectedStorageId: "st_115_main" },
        taskId: "scan_1",
        fileId: "f_pending_1",
        tmdbId: 51608,
      }),
    );
    expect(wakeAutoOrgWorker).toHaveBeenCalledTimes(1);

    const listDup = await execTool(tools, "manage_library_files", { action: "list_duplicates" });
    expect(listDup.ok).toBe(true);
    expect(listDup.totalDeletable).toBe(1);

    const delDup = await execTool(tools, "manage_library_files", {
      action: "delete_duplicate",
      duplicateFileIds: ["dup_low_1"],
    });
    expect(delDup.ok).toBe(true);
    expect(deleteDuplicatesFn).toHaveBeenCalledTimes(1);
    expect(onFileReplacedForStrm).toHaveBeenCalledWith(
      { accountId: "acct_owner", connectedStorageId: "st_115_main" },
      "dup_low_1",
    );
    expect(refreshMediaServers).toHaveBeenCalledTimes(1);
  });

  it("inspect_system_logs 应拦截演示模式、严格隔离普通账号并隐藏堆栈且脱敏凭证，站主可看全局与脱敏堆栈", async () => {
    const sampleLogs: SystemLogEntry[] = [
      {
        id: "log_other",
        timestamp: "2026-06-01T10:00:00.000Z",
        dateKey: "2026-06-01",
        level: "error",
        category: "drive",
        source: "worker",
        accountId: "acct_victim",
        action: "网盘刷新失败",
        message: "其他用户的敏感错误",
      },
      {
        id: "log_mine",
        timestamp: "2026-06-01T10:01:00.000Z",
        dateKey: "2026-06-01",
        level: "error",
        category: "acquire",
        source: "worker",
        accountId: "acct_normal",
        action: "获取失败",
        message: "请求失败 Bearer eyJhbGciOiJIUzI1NiJ9.secret_jwt_payload token=my_secret_tok",
        stack: "Error: boom\n at secretInternalFile.ts:10",
      },
      {
        id: "log_sys",
        timestamp: "2026-06-01T10:02:00.000Z",
        dateKey: "2026-06-01",
        level: "warn",
        category: "system",
        source: "server",
        action: "全局系统告警",
        message: "CPU 负载偏高",
        stack: "Error: sys_stack_trace",
      },
    ];

    // 1. 演示模式直接拒绝
    const demoTools = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: createFakeRepo(),
        pool: createFakePool().pool,
        powerTools: {
          isDemo: () => true,
          isMultiUser: () => true,
          queryLogs: vi.fn(async () => sampleLogs),
        },
      },
    });
    const demoRes = await execTool(demoTools, "inspect_system_logs", { view: "error" });
    expect(demoRes.ok).toBe(false);
    expect(String(demoRes.error)).toContain("演示模式");

    // 2. 多用户模式下普通账号：严禁看他人日志、严禁看无 accountId 的全局日志、严禁看 stackPreview
    const nonOwnerRepo = createFakeRepo({
      getAccountById: vi.fn(async () => ({
        id: "acct_normal",
        username: "normal",
        passwordHash: "hash_normal",
        groupId: null,
        isOwner: false,
        createdAt: "2026-01-01T00:00:00.000Z",
      })),
    });

    const normalTools = createAssistantTools({
      accountId: "acct_normal",
      channel: "web",
      deps: {
        repository: nonOwnerRepo,
        pool: createFakePool().pool,
        powerTools: {
          isDemo: () => false,
          isMultiUser: () => true,
          queryLogs: vi.fn(async () => sampleLogs),
        },
      },
    });

    const res = await execTool(normalTools, "inspect_system_logs", { view: "error", limit: 10 });
    expect(res.ok).toBe(true);
    const items = res.items as Array<{ id: string; message: string; stackPreview?: string }>;
    expect(items.map((i) => i.id)).toEqual(["log_mine"]);
    expect(items[0]?.stackPreview).toBeUndefined();
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("其他用户的敏感错误");
    expect(serialized).not.toContain("CPU 负载偏高");
    expect(serialized).not.toContain("secretInternalFile");
    expect(serialized).not.toContain("secret_jwt_payload");
    expect(serialized).not.toContain("my_secret_tok");

    // 3. 站主可看全局日志与脱敏堆栈
    const ownerTools = createAssistantTools({
      accountId: "acct_owner",
      channel: "web",
      deps: {
        repository: createFakeRepo(),
        pool: createFakePool().pool,
        powerTools: {
          isDemo: () => false,
          isMultiUser: () => true,
          queryLogs: vi.fn(async () => sampleLogs),
        },
      },
    });
    const ownerRes = await execTool(ownerTools, "inspect_system_logs", { view: "error", limit: 10 });
    expect(ownerRes.ok).toBe(true);
    const ownerItems = ownerRes.items as Array<{ id: string; stackPreview?: string }>;
    expect(ownerItems.map((i) => i.id)).toEqual(["log_other", "log_mine", "log_sys"]);
    expect(ownerItems[2]?.stackPreview).toContain("sys_stack_trace");
  });
});
