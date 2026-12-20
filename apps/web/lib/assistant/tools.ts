import { randomUUID } from "node:crypto";
import { tool, type ToolSet } from "ai";
import type { Pool } from "pg";
import { z } from "zod";
import {
  AGENT_MEMORY_KINDS,
  AGENT_MEMORY_LIMITS,
  DEFAULT_ACCOUNT_ID,
  createTmdbMetadataProvider,
  createTmdbSearchProvider,
  getStorageBrand,
  getTrackedSeasonStatusView,
  isMovieUnreleased,
  isRegisteredStorageProvider,
  prepareMovieTarget,
  prepareSeriesTarget,
  prepareTrackingTarget,
  queueMovieAcquisition,
  queueSeriesInitialization,
  queueTrackingInitialization,
  reserveMovie,
  validateMemoryInput,
  type AgentMemoryKind,
  type AgentMemoryWrite,
  type ConnectedStorage,
  type MediaSearchCandidate,
  type TrackedSeasonState,
  type WorkflowRepository,
} from "@media-track/workflow";
import { PostgresActivityQuery } from "@media-track/workflow/activity-query";
import {
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  OrganizationAuthorizationError,
  PostgresIdentificationStore,
  PostgresOrganizationStore,
} from "@media-track/workflow/library";
import { PostgresLibraryQuery } from "@media-track/workflow/library-query";
import { isAgentMemoryEnabled } from "../agent-memory-server";
import {
  getDoubanWishConfigView,
  listDoubanSyncItemsForAccount,
  syncDoubanWishForAccount,
} from "../douban-runtime";
import { getLibraryDatabasePool } from "../library-database";
import {
  drainLibraryIdentifications,
  getLibraryIdentificationService,
  watchLibraryScanForIdentification,
} from "../library-identification-runtime";
import {
  getLibraryOrganizationService,
  getStorageActiveOrganizationWork,
  stopLibraryOrganizationForStorage,
} from "../library-organization-runtime";
import { wakeLibraryOrganizationWorker } from "../library-organization-worker";
import { getLibraryServices } from "../library-runtime";
import { createMessagingApplication, messagingPhaseLabel } from "../messaging/application";
import { readMessagingConnections } from "../messaging/config";
import {
  processLinkImport,
  recognizeUserLink,
  type LinkImportDependencies,
  type LinkImportStore,
} from "../messaging/link-import";
import { createLinkImportDependencies } from "../messaging/link-runtime";
import {
  PostgresMessagingStore,
  type MessagingCandidate,
  type MessagingJob,
  type MessagingJobPatch,
  type MessagingResultInput,
} from "../messaging/store";
import type { MessagingConnection } from "../messaging/types";
import { getMessagingConnectionHealthList } from "../messaging/worker";
import { collectSystemInfo } from "../system-info-server";
import { redactSensitiveString } from "../system-log-redact";
import { recordSystemLog } from "../system-log-store";
import {
  frozenDriveMessage,
  getAccountScopedSettings,
  getPreferredLanguage,
  getSelectionPreference,
  getTmdbAccesses,
  getWorkflowRepository,
  resolveCachedDriveSpace,
  resolveQueueStorage,
  runScheduledType3,
} from "../workflow-runtime";
import {
  cleanupTitleGhostIndexRows,
  createAssistantPowerTools,
  POWER_TOOL_NAMES,
  untrackTitleAcrossScopes,
  type AssistantPowerToolsDeps,
} from "./power-tools";
import type { AssistantChannel, AssistantToolReceipt } from "./session-store";

export interface AssistantToolsDeps {
  repository?: WorkflowRepository;
  pool?: Pool;
  isRehearsal?: () => boolean;
  now?: () => string;
  searchMedia?: (accountId: string, query: string) => Promise<MediaSearchCandidate[]>;
  listLibrary?: (
    accountId: string,
    input: {
      type?: "movie" | "tv" | "anime" | null;
      state?: "complete" | "tracking" | "partial" | "reserved" | null;
      search?: string;
      page?: number;
      pageSize?: number;
    },
  ) => ReturnType<PostgresLibraryQuery["list"]>;
  getSeasonStatus?: typeof getTrackedSeasonStatusView;
  resolveStorage?: typeof resolveQueueStorage;
  prepareMovie?: (accountId: string, tmdbId: number) => ReturnType<typeof prepareMovieTarget>;
  prepareTvSeason?: (
    accountId: string,
    tmdbId: number,
    seasonNumber: number,
  ) => ReturnType<typeof prepareTrackingTarget>;
  prepareTvSeries?: (accountId: string, tmdbId: number) => ReturnType<typeof prepareSeriesTarget>;
  queueMovie?: typeof queueMovieAcquisition;
  reserveMovieFn?: typeof reserveMovie;
  queueTracking?: typeof queueTrackingInitialization;
  queueSeries?: typeof queueSeriesInitialization;
  queryActivity?: (
    accountId: string,
    limit: number,
  ) => ReturnType<PostgresActivityQuery["getPage"]>;
  listRecentMessagingJobs?: (accountId: string, limit: number) => Promise<MessagingJob[]>;
  getMessagingJob?: (accountId: string, id: string) => Promise<MessagingJob | null>;
  stopMessagingTask?: (
    accountId: string,
    id: string,
  ) => Promise<{ taskId: string; stopped: boolean; reason: string }>;
  requestMessagingStop?: (accountId: string, id: string) => Promise<boolean>;
  triggerPatrolFn?: typeof runScheduledType3;
  queryOrgForStorage?: (
    accountId: string,
    storageId: string,
    status: "all" | "active" | "planned" | "running" | "verified" | "failed",
    pageSize: number,
  ) => Promise<{
    counts: Record<string, number>;
    items: Array<{
      taskId: string;
      originalName: string;
      targetName: string;
      status: string;
      error: string | null;
      updatedAt: string;
    }>;
    haltNotice: unknown;
    activeWork: Awaited<ReturnType<typeof getStorageActiveOrganizationWork>>;
    pendingConfirmations: {
      counts: { pending: number; failed: number; ignored: number; total: number };
      items: Array<{
        taskId: string;
        fileId: string;
        status: string;
        reason: string;
        fileName: string | null;
        updatedAt: string;
      }>;
    };
  }>;
  triggerOrgAction?: (
    accountId: string,
    input: {
      storageId: string;
      action: "retry_failed" | "scan_and_organize" | "retry_identifications" | "stop";
      configId?: string;
    },
  ) => Promise<Record<string, unknown>>;
  syncDouban?: typeof syncDoubanWishForAccount;
  listDoubanItems?: typeof listDoubanSyncItemsForAccount;
  getDoubanConfig?: typeof getDoubanWishConfigView;
  createLinkDeps?: (virtualStore: LinkImportStore) => LinkImportDependencies;
  runLinkImport?: typeof processLinkImport;
  checkMemoryEnabled?: typeof isAgentMemoryEnabled;
  collectSystem?: typeof collectSystemInfo;
  getDriveSpace?: typeof resolveCachedDriveSpace;
  getMessagingHealth?: typeof getMessagingConnectionHealthList;
  readMessagingConns?: typeof readMessagingConnections;
  powerTools?: AssistantPowerToolsDeps;
}

export interface CreateAssistantToolsInput {
  accountId: string;
  channel: AssistantChannel;
  onToolReceipt?: (receipt: AssistantToolReceipt) => void;
  deps?: AssistantToolsDeps;
}

export const ASSISTANT_TOOL_NAMES = [
  "search_media",
  "query_library",
  "acquire_media",
  "query_tasks",
  "cancel_task",
  "trigger_patrol",
  "query_library_org",
  "trigger_library_org",
  "sync_douban_wish",
  "import_direct_link",
  "manage_memory",
  "system_overview",
  ...POWER_TOOL_NAMES,
] as const;

export type AssistantToolName = (typeof ASSISTANT_TOOL_NAMES)[number];

/** 内存虚拟 LinkImportStore：专用于避免将非 IM 渠道的直转任务写入 messaging_jobs 导致 worker 误杀 */
export function createVirtualLinkImportStore(initialJob: MessagingJob): {
  store: LinkImportStore;
  getJob: () => MessagingJob;
} {
  let current: MessagingJob = { ...initialJob, candidates: [...initialJob.candidates] };

  const cloneJob = (job: MessagingJob): MessagingJob => ({
    ...job,
    candidates: job.candidates.map((c) => ({ ...c })),
    receipt: job.receipt ? { ...job.receipt } : null,
    result: job.result ? { ...job.result } : null,
  });

  const store: LinkImportStore = {
    async get(accountId: string, id: string): Promise<MessagingJob | null> {
      if (current.accountId !== accountId || current.id !== id) {
        return null;
      }
      return cloneJob(current);
    },
    async update(
      accountId: string,
      id: string,
      patch: MessagingJobPatch,
      now: string,
    ): Promise<boolean> {
      if (current.accountId !== accountId || current.id !== id) {
        return false;
      }
      current = {
        ...current,
        ...(patch.inputKind !== undefined ? { inputKind: patch.inputKind } : {}),
        ...(patch.phase !== undefined ? { phase: patch.phase } : {}),
        ...(patch.workflowRunId !== undefined ? { workflowRunId: patch.workflowRunId } : {}),
        ...(patch.scanTaskId !== undefined ? { scanTaskId: patch.scanTaskId } : {}),
        ...(patch.organizationKey !== undefined ? { organizationKey: patch.organizationKey } : {}),
        ...(patch.landingStorageId !== undefined ? { landingStorageId: patch.landingStorageId } : {}),
        ...(patch.landingDirectoryId !== undefined ? { landingDirectoryId: patch.landingDirectoryId } : {}),
        ...(patch.receipt !== undefined ? { receipt: patch.receipt } : {}),
        ...(patch.result !== undefined ? { result: patch.result } : {}),
        ...(patch.error !== undefined ? { error: patch.error } : {}),
        ...(patch.sendStatus !== undefined ? { sendStatus: patch.sendStatus } : {}),
        ...(patch.stopRequested !== undefined ? { stopRequested: patch.stopRequested } : {}),
        updatedAt: now,
      };
      return true;
    },
    async saveResult(
      accountId: string,
      id: string,
      input: MessagingResultInput,
      now: string,
    ): Promise<boolean> {
      if (current.accountId !== accountId || current.id !== id) {
        return false;
      }
      current = {
        ...current,
        phase: input.phase,
        result: input.result,
        error: input.error ?? null,
        sendStatus: input.sendStatus,
        updatedAt: now,
      };
      return true;
    },
    async replacePendingCandidates(
      accountId: string,
      id: string,
      candidates: readonly MessagingCandidate[],
      now: string,
    ): Promise<boolean> {
      if (current.accountId !== accountId || current.id !== id) {
        return false;
      }
      current = {
        ...current,
        candidates: candidates.map((c) => ({ ...c })),
        updatedAt: now,
      };
      return true;
    },
  };

  return {
    store,
    getJob: () => cloneJob(current),
  };
}

function sanitizeStoragesForTool(storages: readonly ConnectedStorage[]) {
  return storages
    .filter((s) => isRegisteredStorageProvider(s.provider))
    .map((s) => {
      let brandLabel = s.provider;
      try {
        brandLabel = getStorageBrand(s.provider).label;
      } catch {
        brandLabel = s.provider;
      }
      return {
        id: s.id,
        provider: s.provider,
        brandLabel,
        label: s.label?.trim() || brandLabel,
        status: s.status,
        frozenReason: s.status === "frozen" ? (s.frozenReason ?? "登录已失效") : null,
        hasRootDir: Boolean(s.rootCid?.trim()),
        hasMoviesDir: Boolean(s.moviesCid?.trim()),
        hasTvDir: Boolean(s.tvCid?.trim()),
        hasAnimeDir: Boolean(s.animeCid?.trim()),
      };
    });
}

function toSafeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSensitiveString(raw, 280);
}

/**
 * 构建 18 个严格按 `accountId` 闭包隔离的领域与高权限运维工具。
 * 任何工具的 Zod 入参均绝不暴露 `accountId`，且绝不暴露命令行工具或 Cookie 读取函数。
 */
export function createAssistantTools(input: CreateAssistantToolsInput): ToolSet {
  const { accountId, onToolReceipt, deps = {} } = input;
  const resolveRepo = () => deps.repository ?? getWorkflowRepository();
  const resolvePool = () => deps.pool ?? getLibraryDatabasePool();
  const isRehearsal = deps.isRehearsal ?? (() => process.env.MEDIA_TRACK_REHEARSAL === "1");
  const nowFn = deps.now ?? (() => new Date().toISOString());

  const recordReceipt = (receipt: AssistantToolReceipt) => {
    try {
      onToolReceipt?.(receipt);
    } catch {
      // 忽略回执记录回调异常
    }
  };

  async function executeWithReceipt<T extends { ok: boolean; summary?: string }>(
    toolName: AssistantToolName,
    isWriteResolver: boolean | (() => boolean),
    fn: () => Promise<T>,
  ): Promise<T | { ok: false; error: string }> {
    const isWrite = typeof isWriteResolver === "function" ? isWriteResolver() : isWriteResolver;
    try {
      const result = await fn();
      recordReceipt({
        toolName,
        summary: result.summary ?? (result.ok ? `${toolName} 执行成功` : `${toolName} 未成功`),
        isWrite,
        ok: result.ok,
      });
      return result;
    } catch (error) {
      const message = toSafeErrorMessage(error);
      recordReceipt({
        toolName,
        summary: `${toolName} 失败：${message.slice(0, 120)}`,
        isWrite,
        ok: false,
      });
      return { ok: false, error: message };
    }
  }

  return {
    // 1. 搜索 TMDB 并联查当前账号媒体库存在性
    search_media: tool({
      description:
        "在 TMDB 搜索影视作品，并自动联查当前账号本地媒体库与追更状态，标明是否已在库或正在追踪。",
      inputSchema: z.object({
        query: z.string().trim().min(1, "请提供片名或关键词").max(120),
        mediaType: z.enum(["all", "movie", "tv"]).optional().describe("可选媒体类型筛选，默认 all"),
      }),
      execute: async (args) =>
        executeWithReceipt("search_media", false, async () => {
          const repository = resolveRepo();
          const searchFn =
            deps.searchMedia ??
            (async (acctId: string, q: string) => {
              const scoped = getAccountScopedSettings(acctId, repository);
              const accesses = await getTmdbAccesses(scoped);
              const provider = createTmdbSearchProvider(accesses);
              return provider.searchMedia({ query: q });
            });
          const listLibraryFn =
            deps.listLibrary ??
            ((acctId: string, opts) =>
              new PostgresLibraryQuery(resolvePool()).list({
                accountId: acctId,
                connectedStorageId: null,
                ...opts,
              }));

          const [rawResults, libraryPage, trackedStates] = await Promise.all([
            searchFn(accountId, args.query),
            listLibraryFn(accountId, { search: args.query, page: 1, pageSize: 50 }).catch(() => ({
              items: [],
              total: 0,
              page: 1,
              pageSize: 50,
              hasMore: false,
            })),
            repository.listTrackedSeasonStates(accountId).catch(() => [] as TrackedSeasonState[]),
          ]);

          const filtered =
            args.mediaType && args.mediaType !== "all"
              ? rawResults.filter((item) => item.mediaType === args.mediaType)
              : rawResults;

          const libraryByTmdb = new Map<string, (typeof libraryPage.items)[number]>();
          for (const item of libraryPage.items) {
            const key = `${item.type === "movie" ? "movie" : "tv"}:${item.tmdbId}`;
            libraryByTmdb.set(key, item);
          }

          const trackedSeasonsMap = new Map<string, number[]>();
          for (const st of trackedStates) {
            const kind = st.title.type === "movie" ? "movie" : "tv";
            const key = `${kind}:${st.title.tmdbId}`;
            const list = trackedSeasonsMap.get(key) ?? [];
            if (!list.includes(st.season.seasonNumber)) {
              list.push(st.season.seasonNumber);
            }
            trackedSeasonsMap.set(key, list);
          }

          const items = filtered.slice(0, 15).map((item) => {
            const key = `${item.mediaType}:${item.tmdbId}`;
            const lib = libraryByTmdb.get(key);
            const trackedSeasons = (trackedSeasonsMap.get(key) ?? []).sort((a, b) => a - b);
            return {
              tmdbId: item.tmdbId,
              mediaType: item.mediaType,
              title: item.title,
              originalTitle: item.originalTitle,
              year: item.year,
              releaseDate: item.releaseDate,
              overview: item.overview ? item.overview.slice(0, 140) : "",
              seasons:
                item.seasons?.map((s) => ({
                  seasonNumber: s.seasonNumber,
                  episodeCount: s.episodeCount,
                })) ?? [],
              inLibrary: Boolean(lib) || trackedSeasons.length > 0,
              libraryState: lib?.state ?? (trackedSeasons.length > 0 ? "tracking" : null),
              obtainedEpisodes: lib?.obtainedEpisodes ?? 0,
              totalAiredEpisodes: lib?.totalAiredEpisodes ?? 0,
              trackedSeasons,
            };
          });

          return {
            ok: true,
            summary: `搜索「${args.query}」共命中 ${filtered.length} 条结果（展示前 ${items.length} 条）`,
            total: filtered.length,
            items,
          };
        }),
    }),

    // 2. 查询当前账号本地媒体库与剧集分季缺集明细
    query_library: tool({
      description:
        "查询当前账号本地媒体库作品列表；传入 tmdbId 时还会联查该作品各季的总集数、已播集数、已获取集数及缺失已播集明细。",
      inputSchema: z.object({
        search: z.string().trim().max(120).optional(),
        mediaType: z.enum(["movie", "tv", "anime"]).optional(),
        state: z.enum(["complete", "tracking", "partial", "reserved"]).optional(),
        tmdbId: z.number().int().positive().optional(),
        page: z.number().int().min(1).max(1000).optional(),
        pageSize: z.number().int().min(1).max(100).optional(),
      }),
      execute: async (args) =>
        executeWithReceipt("query_library", false, async () => {
          const repository = resolveRepo();
          const listLibraryFn =
            deps.listLibrary ??
            ((acctId: string, opts) =>
              new PostgresLibraryQuery(resolvePool()).list({
                accountId: acctId,
                connectedStorageId: null,
                ...opts,
              }));
          const seasonStatusFn = deps.getSeasonStatus ?? getTrackedSeasonStatusView;

          const safePageSize = Math.min(100, args.pageSize ?? 20);
          let pageResult: Awaited<ReturnType<typeof listLibraryFn>>;
          let filteredItems: Awaited<ReturnType<typeof listLibraryFn>>["items"];

          if (args.tmdbId !== undefined && args.page === undefined) {
            // 仅按 tmdbId 精确检索且未指定页码时，放大单页容量并翻页扫描直至命中或读完，
            // 避免默认 pageSize=20 导致第 2 页以后的库内作品被截断漏查。
            const scanPageSize = 100;
            const maxScanPages = 20;
            const matched: Awaited<ReturnType<typeof listLibraryFn>>["items"] = [];
            let currentPage = 1;
            let lastPage = await listLibraryFn(accountId, {
              type: args.mediaType ?? null,
              state: args.state ?? null,
              ...(args.search ? { search: args.search } : {}),
              page: currentPage,
              pageSize: scanPageSize,
            });
            while (true) {
              const hits = lastPage.items.filter((i) => i.tmdbId === args.tmdbId);
              if (hits.length > 0) {
                matched.push(...hits);
                break;
              }
              if (!lastPage.hasMore || lastPage.items.length === 0 || currentPage >= maxScanPages) {
                break;
              }
              currentPage += 1;
              lastPage = await listLibraryFn(accountId, {
                type: args.mediaType ?? null,
                state: args.state ?? null,
                ...(args.search ? { search: args.search } : {}),
                page: currentPage,
                pageSize: scanPageSize,
              });
            }
            filteredItems = matched;
            pageResult = {
              ...lastPage,
              items: matched,
              hasMore: false,
            };
          } else {
            pageResult = await listLibraryFn(accountId, {
              type: args.mediaType ?? null,
              state: args.state ?? null,
              ...(args.search ? { search: args.search } : {}),
              page: args.page ?? 1,
              pageSize: safePageSize,
            });
            filteredItems =
              args.tmdbId !== undefined
                ? pageResult.items.filter((i) => i.tmdbId === args.tmdbId)
                : pageResult.items;
          }

          let seasonDetails: Array<{
            trackedSeasonId: string;
            title: string;
            seasonNumber: number;
            totalEpisodes: number;
            latestAiredEpisode: number;
            obtainedCount: number;
            missingAiredCount: number;
            obtainedEpisodes: string[];
            missingAiredEpisodes: string[];
          }> = [];

          const targetTmdbId =
            args.tmdbId ?? (filteredItems.length === 1 && filteredItems[0]!.type !== "movie" ? filteredItems[0]!.tmdbId : undefined);

          if (targetTmdbId !== undefined) {
            const states = await repository.listTrackedSeasonStates(accountId);
            const matchedStates = states.filter((s) => s.title.tmdbId === targetTmdbId);
            const seenSeasonIds = new Set<string>();
            for (const st of matchedStates) {
              if (seenSeasonIds.has(st.season.id)) continue;
              seenSeasonIds.add(st.season.id);
              const view = await seasonStatusFn({
                repository,
                trackedSeasonId: st.season.id,
                scope: { accountId, connectedStorageId: null },
              });
              if (view) {
                seasonDetails.push({
                  trackedSeasonId: view.trackedSeasonId,
                  title: view.title,
                  seasonNumber: view.seasonNumber,
                  totalEpisodes: view.totalEpisodes,
                  latestAiredEpisode: view.latestAiredEpisode,
                  obtainedCount: view.obtainedCount,
                  missingAiredCount: view.missingAiredCount,
                  obtainedEpisodes: view.obtainedEpisodes,
                  missingAiredEpisodes: view.missingAiredEpisodes,
                });
              }
            }
            seasonDetails.sort((a, b) => a.seasonNumber - b.seasonNumber);
          }

          return {
            ok: true,
            summary: `媒体库共 ${pageResult.total} 项，本页返回 ${filteredItems.length} 项${
              seasonDetails.length > 0 ? `（含 ${seasonDetails.length} 季集数明细）` : ""
            }`,
            total: pageResult.total,
            page: pageResult.page,
            pageSize: pageResult.pageSize,
            hasMore: pageResult.hasMore,
            items: filteredItems,
            seasonDetails,
          };
        }),
    }),

    // 3. 发起电影获取/预定或剧集单季/全季获取（显式 accountId，支持 forceReacquire 清理幽灵账本重下）
    acquire_media: tool({
      description:
        "为用户获取电影、预定未上映电影，或发起剧集单季/全季获取与追更。写入前会自动校验网盘冻结状态与演练模式；若核实为幽灵假入库（already_tracked），可传 forceReacquire=true 先安全清理旧追踪记录再重新入队拉片。",
      inputSchema: z.object({
        tmdbId: z.number().int().positive(),
        mediaType: z.enum(["movie", "tv"]),
        mode: z.enum(["acquire", "reserve", "tv_season", "tv_series"]).optional(),
        seasonNumber: z.number().int().positive().optional(),
        connectedStorageId: z.string().trim().min(1).optional(),
        forceReacquire: z
          .boolean()
          .optional()
          .describe("当返回 already_tracked（如幽灵假记录）时设为 true，先安全取消旧追踪再重新入队获取，默认 false"),
      }),
      execute: async (args) =>
        executeWithReceipt("acquire_media", true, async () => {
          if (isRehearsal()) {
            return {
              ok: false,
              summary: "演练模式已拦截获取/预定操作",
              error: "当前处于演练模式，已禁止发起真实获取或预定任务。",
            };
          }

          const repository = resolveRepo();
          const pool = resolvePool();
          const resolveStorageFn = deps.resolveStorage ?? resolveQueueStorage;
          const storage = await resolveStorageFn(accountId, args.connectedStorageId);
          if (storage.unknown) {
            return {
              ok: false,
              summary: "目标网盘不存在或不可用",
              error: "找不到指定的网盘连接，或暂时无法访问网盘信息。",
            };
          }
          if (!storage.id) {
            return {
              ok: false,
              summary: "当前账号尚未绑定可用网盘",
              error: "当前账号尚未绑定可用网盘，请先到设置页面绑定网盘后再试。",
            };
          }
          if (storage.frozen) {
            const actionLabel = args.mode === "reserve" ? "预定" : "获取";
            return {
              ok: false,
              summary: `网盘已冻结：${storage.provider ?? "未知"}`,
              error: frozenDriveMessage(storage.provider, actionLabel),
            };
          }
          const resolvedStorageId = storage.id;

          const getMetadataProvider = () => {
            const scoped = getAccountScopedSettings(accountId, repository);
            return getTmdbAccesses(scoped).then((accesses) => createTmdbMetadataProvider(accesses));
          };

          const cleanupGhostForForceReacquire = async (
            mediaType: "movie" | "tv",
            seasonNumber?: number,
          ): Promise<{ ok: true; removedSeasons: number } | { ok: false; error: string }> => {
            // 仅清理当前已解析目标网盘的幽灵记录；用户显式指定网盘时严禁扩盘误伤其他网盘健康记录
            let untrackRes = await untrackTitleAcrossScopes(repository, {
              accountId,
              tmdbId: args.tmdbId,
              mediaType,
              connectedStorageId: resolvedStorageId,
              ...(seasonNumber !== undefined ? { seasonNumber } : {}),
            });
            if (untrackRes.status === "not_found" && !args.connectedStorageId) {
              // 仅当确认当前账号下该作品（及对应季）的全部追踪记录均无绑定网盘（connectedStorageId == null）时，
              // 才允许执行 null 范围清理，严防因 untrackTitle(null) 通配而误删其他具名网盘的健康追踪记录。
              const wantMovie = mediaType === "movie";
              const allTracked = await repository
                .listTrackedSeasonStates(accountId)
                .catch(() => [] as TrackedSeasonState[]);
              const matchedAll = allTracked.filter(
                (s) =>
                  s.title.tmdbId === args.tmdbId &&
                  (s.title.type === "movie") === wantMovie &&
                  (seasonNumber === undefined || s.season.seasonNumber === seasonNumber),
              );
              if (matchedAll.length > 0 && matchedAll.every((s) => s.connectedStorageId == null)) {
                const unscopedRes = await repository.untrackTitle(
                  args.tmdbId,
                  { accountId, connectedStorageId: null },
                  mediaType,
                  seasonNumber,
                );
                untrackRes = {
                  status: unscopedRes.status,
                  removedSeasons: unscopedRes.removedSeasons,
                  touchedStorageIds: unscopedRes.status === "untracked" ? [null] : [],
                };
              }
            }
            if (untrackRes.status === "in_flight") {
              return {
                ok: false,
                error: "该作品当前存在正在运行或排队中的任务，无法强制清理重下，请等待结束或先取消任务。",
              };
            }
            // 严格限定已解析的 resolvedStorageId 与单季 seasonNumber，杜绝跨盘/跨季误删索引
            await cleanupTitleGhostIndexRows(pool, {
              accountId,
              tmdbId: args.tmdbId,
              mediaType,
              connectedStorageId: resolvedStorageId,
              ...(seasonNumber !== undefined ? { seasonNumber } : {}),
            });
            try {
              (deps.powerTools?.recordLog ?? recordSystemLog)({
                level: "info",
                category: "acquire",
                source: "server",
                accountId,
                action: "AI 助手：强制清理幽灵记录重下",
                message: `acquire_media(forceReacquire=true) 清理 ${mediaType} TMDB:${args.tmdbId}${
                  seasonNumber !== undefined ? ` 第${seasonNumber}季` : ""
                } 旧追踪 ${untrackRes.removedSeasons} 季后重新入队`,
                context: {
                  tmdbId: args.tmdbId,
                  mediaType,
                  connectedStorageId: resolvedStorageId,
                  ...(seasonNumber !== undefined ? { seasonNumber } : {}),
                  removedSeasons: untrackRes.removedSeasons,
                },
              });
            } catch {
              // 审计日志失败不阻断重拉
            }
            return { ok: true, removedSeasons: untrackRes.removedSeasons };
          };

          if (args.mediaType === "movie") {
            const prepared = deps.prepareMovie
              ? await deps.prepareMovie(accountId, args.tmdbId)
              : await prepareMovieTarget({
                  tmdbId: args.tmdbId,
                  qualityPreference: "4K",
                  metadataProvider: await getMetadataProvider(),
                });

            const shouldReserve =
              args.mode === "reserve" || isMovieUnreleased(prepared.title.releaseDate, nowFn());
            if (shouldReserve) {
              const res = await (deps.reserveMovieFn ?? reserveMovie)({
                title: prepared.title,
                repository,
                accountId,
                connectedStorageId: storage.id,
              });
              return {
                ok: true,
                action: "reserve_movie",
                status: res.status,
                title: prepared.title.title,
                tmdbId: prepared.title.tmdbId,
                connectedStorageId: storage.id,
                workflowRunId: res.workflowRunId,
                summary: `电影《${prepared.title.title}》预定结果：${res.status}${
                  res.workflowRunId ? `（任务 ${res.workflowRunId}）` : ""
                }`,
              };
            }

            const queueMovieFn = deps.queueMovie ?? queueMovieAcquisition;
            let res = await queueMovieFn({
              title: prepared.title,
              keyword: prepared.keyword,
              repository,
              accountId,
              connectedStorageId: storage.id,
            });
            let forcedReacquire = false;
            if (res.status === "already_tracked" && args.forceReacquire) {
              const cleaned = await cleanupGhostForForceReacquire("movie");
              if (!cleaned.ok) {
                return {
                  ok: false,
                  action: "acquire_movie",
                  status: "in_flight",
                  title: prepared.title.title,
                  tmdbId: prepared.title.tmdbId,
                  summary: `电影《${prepared.title.title}》存在运行中任务，无法强制重下`,
                  error: cleaned.error,
                };
              }
              forcedReacquire = true;
              res = await queueMovieFn({
                title: prepared.title,
                keyword: prepared.keyword,
                repository,
                accountId,
                connectedStorageId: storage.id,
              });
            }
            return {
              ok: true,
              action: "acquire_movie",
              status: res.status,
              forcedReacquire,
              title: prepared.title.title,
              tmdbId: prepared.title.tmdbId,
              connectedStorageId: storage.id,
              workflowRunId: res.workflowRunId,
              summary: `电影《${prepared.title.title}》${forcedReacquire ? "已清理旧幽灵追踪并重新" : ""}获取结果：${res.status}${
                res.workflowRunId ? `（任务 ${res.workflowRunId}）` : ""
              }`,
            };
          }

          // 剧集分支：显式 tv_series 或未指定 seasonNumber 且非 tv_season 时走全季，否则走单季
          const useSeries =
            args.mode === "tv_series" ||
            (args.seasonNumber === undefined && args.mode !== "tv_season");

          if (useSeries) {
            const target = deps.prepareTvSeries
              ? await deps.prepareTvSeries(accountId, args.tmdbId)
              : await prepareSeriesTarget({
                  tmdbId: args.tmdbId,
                  qualityPreference: "4K",
                  metadataProvider: await getMetadataProvider(),
                });
            const queueSeriesFn = deps.queueSeries ?? queueSeriesInitialization;
            let res = await queueSeriesFn({
              title: target.title,
              seasons: target.seasons,
              keyword: target.keyword,
              repository,
              accountId,
              connectedStorageId: storage.id,
            });
            let forcedReacquire = false;
            if (res.status === "already_tracked" && args.forceReacquire) {
              const cleaned = await cleanupGhostForForceReacquire("tv");
              if (!cleaned.ok) {
                return {
                  ok: false,
                  action: "acquire_tv_series",
                  status: "in_flight",
                  title: target.title.title,
                  tmdbId: target.title.tmdbId,
                  summary: `剧集《${target.title.title}》存在运行中任务，无法强制重下`,
                  error: cleaned.error,
                };
              }
              forcedReacquire = true;
              res = await queueSeriesFn({
                title: target.title,
                seasons: target.seasons,
                keyword: target.keyword,
                repository,
                accountId,
                connectedStorageId: storage.id,
              });
            }
            return {
              ok: true,
              action: "acquire_tv_series",
              status: res.status,
              forcedReacquire,
              title: target.title.title,
              tmdbId: target.title.tmdbId,
              seasonsCount: target.seasons.length,
              connectedStorageId: storage.id,
              workflowRunId: res.workflowRunId,
              summary: `剧集《${target.title.title}》全季（${target.seasons.length} 季）${forcedReacquire ? "已清理旧幽灵追踪并重新" : ""}获取结果：${res.status}${
                res.workflowRunId ? `（任务 ${res.workflowRunId}）` : ""
              }`,
            };
          }

          const seasonNumber = args.seasonNumber ?? 1;
          const target = deps.prepareTvSeason
            ? await deps.prepareTvSeason(accountId, args.tmdbId, seasonNumber)
            : await prepareTrackingTarget({
                tmdbId: args.tmdbId,
                mediaType: "tv",
                seasonNumber,
                qualityPreference: "4K",
                storageDirectoryId: "",
                metadataProvider: await getMetadataProvider(),
              });
          const queueTrackingFn = deps.queueTracking ?? queueTrackingInitialization;
          let res = await queueTrackingFn({
            title: target.title,
            season: target.season,
            keyword: target.keyword,
            repository,
            accountId,
            connectedStorageId: storage.id,
          });
          let forcedReacquire = false;
          if (res.status === "already_tracked" && args.forceReacquire) {
            const cleaned = await cleanupGhostForForceReacquire("tv", seasonNumber);
            if (!cleaned.ok) {
              return {
                ok: false,
                action: "acquire_tv_season",
                status: "in_flight",
                title: target.title.title,
                tmdbId: target.title.tmdbId,
                seasonNumber,
                summary: `剧集《${target.title.title}》第 ${seasonNumber} 季存在运行中任务，无法强制重下`,
                error: cleaned.error,
              };
            }
            forcedReacquire = true;
            res = await queueTrackingFn({
              title: target.title,
              season: target.season,
              keyword: target.keyword,
              repository,
              accountId,
              connectedStorageId: storage.id,
            });
          }
          return {
            ok: true,
            action: "acquire_tv_season",
            status: res.status,
            forcedReacquire,
            title: target.title.title,
            tmdbId: target.title.tmdbId,
            seasonNumber,
            trackedSeasonId: res.trackedSeasonId,
            connectedStorageId: storage.id,
            workflowRunId: res.workflowRunId,
            summary: `剧集《${target.title.title}》第 ${seasonNumber} 季${forcedReacquire ? "已清理旧幽灵追踪并重新" : ""}获取结果：${res.status}${
              res.workflowRunId ? `（任务 ${res.workflowRunId}）` : ""
            }`,
          };
        }),
    }),

    // 4. 查询当前账号的活跃任务、排队任务与近期完成/失败原因
    query_tasks: tool({
      description:
        "查询当前账号运行中、排队中的获取任务，近期完成/失败记录以及直转与消息任务状态。",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).optional(),
      }),
      execute: async (args) =>
        executeWithReceipt("query_tasks", false, async () => {
          const repository = resolveRepo();
          const limit = Math.min(50, args.limit ?? 15);
          const queryActivityFn =
            deps.queryActivity ??
            ((acctId: string, l: number) =>
              new PostgresActivityQuery(resolvePool()).getPage({
                accountId: acctId,
                connectedStorageId: null,
                activePage: 1,
                activePageSize: l,
                recentLimit: l,
              }));
          const listMessagingFn =
            deps.listRecentMessagingJobs ??
            ((acctId: string, l: number) =>
              new PostgresMessagingStore(resolvePool()).listRecent(acctId, l));

          const [activityPage, activeSnapshots, messagingJobs] = await Promise.all([
            queryActivityFn(accountId, limit),
            repository.listActiveWorkflowRuns(accountId).catch(() => []),
            listMessagingFn(accountId, limit).catch(() => [] as MessagingJob[]),
          ]);

          const snapshotByRunId = new Map(activeSnapshots.map((s) => [s.workflowRun.id, s]));

          const activeItems = activityPage.active.items.map((item) => {
            const snap = snapshotByRunId.get(item.runId);
            const lastEvent = snap?.workflowRun.auditEvents.at(-1)?.message ?? null;
            return {
              runId: item.runId,
              title: item.title,
              type: item.type,
              status: item.status,
              queuePosition: item.queuePosition,
              seasonNumber: item.seasonNumber,
              missingCount: item.missingCount,
              activity: item.progress?.activity ?? lastEvent,
              percent: item.progress?.percent ?? null,
              connectedStorageId: snap?.connectedStorageId ?? null,
            };
          });

          const messagingSummaries = messagingJobs.slice(0, limit).map((job) => ({
            id: job.id,
            workflowRunId: job.workflowRunId,
            platform: job.platform,
            inputKind: job.inputKind,
            phase: job.phase,
            phaseLabel: messagingPhaseLabel(job.phase),
            textPreview: job.text.slice(0, 80),
            error: job.error,
            updatedAt: job.updatedAt,
          }));

          return {
            ok: true,
            summary: `运行中 ${activityPage.totals.running} 个，排队中 ${activityPage.totals.queued} 个，近期完成/结束 ${activityPage.recentCompleted.items.length} 条`,
            totals: activityPage.totals,
            activeRuns: activeItems,
            recentCompleted: activityPage.recentCompleted.items,
            messagingOrDirectJobs: messagingSummaries,
          };
        }),
    }),

    // 5. 取消排队中工作流或请求停止直转/消息任务
    cancel_task: tool({
      description: "取消指定任务 ID 的排队中工作流，或请求停止指定的直转/消息任务。",
      inputSchema: z.object({
        taskId: z.string().trim().min(1, "请提供任务 ID").max(200),
      }),
      execute: async (args) =>
        executeWithReceipt("cancel_task", true, async () => {
          const repository = resolveRepo();
          const cancelled = await repository.cancelQueuedWorkflowRun(args.taskId, accountId);
          if (cancelled.status === "cancelled") {
            return {
              ok: true,
              taskId: args.taskId,
              cancelledType: "workflow_run",
              summary: `已取消排队任务 ${args.taskId}`,
            };
          }

          const stopMessagingFn =
            deps.stopMessagingTask ??
            ((acctId: string, id: string) =>
              createMessagingApplication(new PostgresMessagingStore(resolvePool())).stop({
                accountId: acctId,
                id,
              }));
          const appStop = await stopMessagingFn(accountId, args.taskId);
          if (appStop.stopped) {
            return {
              ok: true,
              taskId: args.taskId,
              cancelledType: "messaging_workflow",
              reason: appStop.reason,
              summary: `已取消关联排队任务 ${args.taskId}`,
            };
          }

          const getJobFn =
            deps.getMessagingJob ??
            ((acctId: string, id: string) =>
              new PostgresMessagingStore(resolvePool()).get(acctId, id));
          const requestStopFn =
            deps.requestMessagingStop ??
            ((acctId: string, id: string) =>
              new PostgresMessagingStore(resolvePool()).requestStop(acctId, id));

          const msgJob = await getJobFn(accountId, args.taskId);
          if (msgJob) {
            const stopped = await requestStopFn(accountId, args.taskId);
            return {
              ok: stopped,
              taskId: args.taskId,
              cancelledType: "direct_or_messaging_job",
              summary: stopped
                ? `已向消息/直转任务 ${args.taskId} 发送停止请求`
                : `任务 ${args.taskId} 当前无法停止`,
            };
          }

          return {
            ok: false,
            taskId: args.taskId,
            reason: appStop.reason,
            summary: `任务 ${args.taskId} 无法取消（可能正在运行中、已结束或不存在）`,
            error:
              appStop.reason === "running_original"
                ? "任务已在执行中，排队阶段已结束，无法直接取消。"
                : "未找到可取消的排队任务或直转任务。",
          };
        }),
    }),

    // 6. 立即触发追更巡检（注明实例级全局巡检语义及当前账号在追数量）
    trigger_patrol: tool({
      description:
        "立即触发追更巡检（检查已上映预定电影与在追剧集新播集）。注意：底层巡检为实例级全局调度，返回中会如实说明实例巡检结果与当前账号在追数量。",
      inputSchema: z.object({
        reason: z.string().trim().max(120).optional(),
      }),
      execute: async () =>
        executeWithReceipt("trigger_patrol", true, async () => {
          if (isRehearsal()) {
            return {
              ok: false,
              summary: "演练模式已拦截追更巡检",
              error: "当前处于演练模式，已禁止触发真实追更巡检。",
            };
          }
          const repository = resolveRepo();
          const [states, storages, result] = await Promise.all([
            repository.listTrackedSeasonStates(accountId),
            repository.listConnectedStorages(accountId),
            (deps.triggerPatrolFn ?? runScheduledType3)({ force: true }),
          ]);

          const activeDrives = storages.filter(
            (s) => s.status === "active" && isRegisteredStorageProvider(s.provider),
          ).length;

          if (result.skipped) {
            return {
              ok: false,
              scope: "instance_global",
              skipped: result.skipped,
              scheduledFor: result.scheduledFor ?? null,
              accountTrackedCount: states.length,
              activeDrives,
              summary: `巡检被跳过（原因：${result.skipped}）`,
              error:
                result.skipped === "update_in_progress"
                  ? "当前系统正在执行版本更新保护，已跳过本次巡检。"
                  : `本次巡检被跳过（${result.skipped}）。`,
            };
          }

          return {
            ok: true,
            scope: "instance_global",
            accountTrackedCount: states.length,
            activeDrives,
            outcomesCount: result.outcomes.length,
            summary: `已触发实例级追更巡检（当前账号在追 ${states.length} 个季度/电影，本次全局巡检产出 ${result.outcomes.length} 项处理结果）`,
          };
        }),
    }),

    // 7. 查询库整理历史、失败明细、熔断状态与待人工确认列表
    query_library_org: tool({
      description:
        "查询当前账号已挂载网盘的媒体库整理历史、失败文件明细、连续失败熔断状态及待人工确认识别项。",
      inputSchema: z.object({
        storageId: z.string().trim().min(1).optional(),
        status: z.enum(["all", "active", "planned", "running", "verified", "failed"]).optional(),
        pageSize: z.number().int().min(1).max(50).optional(),
      }),
      execute: async (args) =>
        executeWithReceipt("query_library_org", false, async () => {
          const repository = resolveRepo();
          const allStorages = (await repository.listConnectedStorages(accountId)).filter((s) =>
            isRegisteredStorageProvider(s.provider),
          );
          const targets = args.storageId
            ? allStorages.filter((s) => s.id === args.storageId)
            : allStorages;

          if (args.storageId && targets.length === 0) {
            return {
              ok: false,
              summary: "未找到指定网盘",
              error: "指定的网盘不存在或不属于当前账号。",
            };
          }

          const filterStatus = args.status ?? "all";
          const safePageSize = Math.min(50, args.pageSize ?? 10);

          const queryOne =
            deps.queryOrgForStorage ??
            (async (acctId: string, sid: string, st: typeof filterStatus, ps: number) => {
              const pool = resolvePool();
              const scope = { accountId: acctId, connectedStorageId: sid };
              const orgStore = new PostgresOrganizationStore(pool);
              const idStore = new PostgresIdentificationStore(pool);
              await idStore.ensureSchema();
              const [history, haltNotice, activeWork, pending] = await Promise.all([
                orgStore.listOperationHistory(scope, { page: 1, pageSize: ps, status: st }),
                orgStore.getLatestHaltState(scope, DEFAULT_MAX_CONSECUTIVE_FAILURES),
                getStorageActiveOrganizationWork(pool, scope, { ensureSchemas: true }),
                idStore.listPendingConfirmations(scope, { limit: 10, status: "all" }),
              ]);
              return {
                counts: history.counts,
                items: history.items.map((item) => ({
                  taskId: item.taskId,
                  originalName: item.originalName,
                  targetName: item.targetName,
                  status: item.status,
                  error: item.error,
                  updatedAt: item.updatedAt,
                })),
                haltNotice,
                activeWork,
                pendingConfirmations: {
                  counts: pending.counts,
                  items: pending.items.map((item) => ({
                    taskId: item.taskId,
                    fileId: item.fileId,
                    status: item.status,
                    reason: item.reason,
                    fileName: item.file?.name ?? null,
                    updatedAt: item.updatedAt,
                  })),
                },
              };
            });

          const storagesReport = await Promise.all(
            targets.map(async (s) => {
              const data = await queryOne(accountId, s.id, filterStatus, safePageSize);
              return {
                storageId: s.id,
                provider: s.provider,
                label: s.label?.trim() || s.provider,
                status: s.status,
                ...data,
              };
            }),
          );

          return {
            ok: true,
            summary: `已查询 ${storagesReport.length} 个网盘的整理与待确认状态`,
            storages: storagesReport,
          };
        }),
    }),

    // 8. 触发库整理、重试失败项、AI 重试待确认识别项或停止整理
    trigger_library_org: tool({
      description:
        "对指定网盘执行库整理操作：retry_failed（重试失败整理计划）、scan_and_organize（启动扫描与识别）、retry_identifications（AI 重试待确认项）、stop（停止当前扫描/整理）。",
      inputSchema: z.object({
        storageId: z.string().trim().min(1, "请指定目标网盘 ID"),
        action: z.enum(["retry_failed", "scan_and_organize", "retry_identifications", "stop"]),
        configId: z.string().trim().min(1).optional(),
      }),
      execute: async (args) =>
        executeWithReceipt("trigger_library_org", true, async () => {
          if (isRehearsal()) {
            return {
              ok: false,
              summary: "演练模式已拦截库整理操作",
              error: "当前处于演练模式，已禁止执行真实库整理或扫描任务。",
            };
          }

          const repository = resolveRepo();
          const storage = (await repository.listConnectedStorages(accountId)).find(
            (s) => s.id === args.storageId && isRegisteredStorageProvider(s.provider),
          );
          if (!storage) {
            return {
              ok: false,
              summary: "找不到目标网盘",
              error: "找不到该账号的网盘连接。",
            };
          }
          if (args.action !== "stop" && storage.status !== "active") {
            return {
              ok: false,
              summary: "目标网盘已冻结",
              error: frozenDriveMessage(storage.provider, "获取"),
            };
          }

          if (deps.triggerOrgAction) {
            const custom = await deps.triggerOrgAction(accountId, {
              storageId: args.storageId,
              action: args.action,
              ...(args.configId !== undefined ? { configId: args.configId } : {}),
            });
            return {
              ok: Boolean(custom.ok ?? true),
              summary:
                typeof custom.summary === "string"
                  ? custom.summary
                  : `网盘 ${storage.label ?? storage.id} 执行 ${args.action} 完成`,
              ...custom,
            };
          }

          if (args.action === "stop") {
            const stopped = await stopLibraryOrganizationForStorage(accountId, args.storageId);
            return {
              ok: true,
              action: "stop",
              storageId: args.storageId,
              ...stopped,
              summary: stopped.stopped
                ? `已停止网盘 ${storage.label ?? args.storageId} 的整理与扫描任务`
                : `网盘 ${storage.label ?? args.storageId} 当前没有正在运行的整理或扫描任务`,
            };
          }

          if (args.action === "retry_failed") {
            const service = await getLibraryOrganizationService(accountId, args.storageId);
            const failedPlans = await service.store.listFailedPlans(service.scope, 20);
            const now = nowFn();
            let retriedPlans = 0;
            let skippedStalePlans = 0;
            for (const plan of failedPlans) {
              const fullPlan = await service.store.get(
                service.scope,
                plan.taskId,
                plan.operationKey,
              );
              if (!fullPlan) {
                skippedStalePlans += 1;
                continue;
              }
              try {
                await service.store.authorizeExecution(fullPlan);
              } catch (error) {
                if (error instanceof OrganizationAuthorizationError) {
                  await service.store.abandonStalePlan(
                    service.scope,
                    plan.taskId,
                    plan.operationKey,
                    error.message,
                    now,
                  );
                  skippedStalePlans += 1;
                  continue;
                }
                throw error;
              }
              if (
                await service.store.requestExecution(
                  service.scope,
                  plan.taskId,
                  plan.operationKey,
                  now,
                )
              ) {
                retriedPlans += 1;
              }
            }
            if (retriedPlans > 0) {
              wakeLibraryOrganizationWorker();
            }
            return {
              ok: true,
              action: "retry_failed",
              storageId: args.storageId,
              retriedPlans,
              skippedStalePlans,
              summary:
                retriedPlans > 0
                  ? `已重新入队 ${retriedPlans} 个失败整理计划（跳过失效计划 ${skippedStalePlans} 个）`
                  : `暂无需要重试的失败整理计划（跳过失效计划 ${skippedStalePlans} 个）`,
            };
          }

          const scope = { accountId, connectedStorageId: args.storageId };

          if (args.action === "retry_identifications") {
            const pool = resolvePool();
            const idStore = new PostgresIdentificationStore(pool);
            await idStore.ensureSchema();
            const reset = await idStore.requeuePendingWithAi(scope, nowFn());
            await drainLibraryIdentifications(scope, 10);
            return {
              ok: true,
              action: "retry_identifications",
              storageId: args.storageId,
              resetFiles: reset.resetFiles,
              summary: `已重置并触发 AI 重试 ${reset.resetFiles} 个待确认/失败识别项`,
            };
          }

          // scan_and_organize
          const { pool, scanStore, scanner } = await getLibraryServices(scope);
          const activeWork = await getStorageActiveOrganizationWork(pool, scope, {
            ensureSchemas: true,
          });
          if (activeWork.hasActiveWork) {
            return {
              ok: false,
              action: "scan_and_organize",
              storageId: args.storageId,
              summary: "当前网盘已有活跃扫描或整理任务",
              error: "当前网盘已有正在执行的扫描或整理任务，请等待完成或先停止后再发起。",
            };
          }
          const configs = await scanStore.listConfigurations(scope, 20);
          const selectedConfig = args.configId
            ? configs.find((c) => c.configId === args.configId)
            : configs[0];
          if (!selectedConfig) {
            return {
              ok: false,
              action: "scan_and_organize",
              storageId: args.storageId,
              summary: "未找到扫描配置",
              error: "该网盘尚未配置库扫描目录，请先在「媒体库管理」页面创建扫描配置。",
            };
          }
          const task = await scanner.start(scope, selectedConfig.configId);
          const identification = await getLibraryIdentificationService(scope);
          await identification.enqueueForScan(scope, task.taskId);
          void watchLibraryScanForIdentification(scope, task.taskId).catch(() => undefined);
          return {
            ok: true,
            action: "scan_and_organize",
            storageId: args.storageId,
            configId: selectedConfig.configId,
            scanTaskId: task.taskId,
            summary: `已启动网盘 ${storage.label ?? args.storageId} 的扫描与识别任务（${task.taskId}）`,
          };
        }),
    }),

    // 9. 豆瓣「想看」同步、查询同步条目与状态（严禁输出任何 Cookie）
    sync_douban_wish: tool({
      description:
        "同步当前账号的豆瓣「想看」片单（sync）、查看同步记录及未匹配列表（list_items），或查询当前豆瓣同步配置与状态（status）。",
      inputSchema: z.object({
        action: z.enum(["sync", "list_items", "status"]),
        itemStatus: z
          .enum(["queued", "reserved", "already_in_library", "unmatched", "failed", "skipped"])
          .optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      execute: async (args) =>
        executeWithReceipt(
          "sync_douban_wish",
          () => args.action === "sync",
          async () => {
            if (args.action === "sync") {
              if (isRehearsal()) {
                return {
                  ok: false,
                  summary: "演练模式已拦截豆瓣同步",
                  error: "当前处于演练模式，已禁止触发豆瓣「想看」自动同步与入队。",
                };
              }
              const report = await (deps.syncDouban ?? syncDoubanWishForAccount)(accountId, {
                trigger: "assistant",
              });
              const ok = report.status === "ok";
              return {
                ok,
                status: report.status,
                message: report.message,
                cooldownUntil: report.cooldownUntil,
                summaryCounts: report.summary,
                queuedTitles: report.queuedTitles,
                reservedTitles: report.reservedTitles,
                unmatchedTitles: report.unmatchedTitles,
                summary: `豆瓣同步状态：${report.status}（扫描 ${report.summary.scanned}，入队 ${report.summary.queued}，预定 ${report.summary.reserved}，跳过 ${report.summary.alreadyInLibrary}，未匹配 ${report.summary.unmatched}）`,
              };
            }

            if (args.action === "list_items") {
              const items = await (deps.listDoubanItems ?? listDoubanSyncItemsForAccount)(
                accountId,
                {
                  ...(args.itemStatus ? { status: args.itemStatus } : {}),
                  limit: Math.min(50, args.limit ?? 20),
                },
              );
              return {
                ok: true,
                count: items.length,
                items: items.map((i) => ({
                  doubanId: i.doubanId,
                  title: i.title,
                  year: i.year,
                  mediaType: i.mediaType,
                  tmdbId: i.tmdbId,
                  seasonNumber: i.seasonNumber,
                  status: i.status,
                  workflowRunId: i.workflowRunId,
                  note: i.note,
                  syncedAt: i.syncedAt,
                })),
                summary: `共查询到 ${items.length} 条豆瓣同步记录`,
              };
            }

            const config = await (deps.getDoubanConfig ?? getDoubanWishConfigView)(accountId);
            return {
              ok: true,
              config: {
                enabled: config.enabled,
                authMode: config.authMode,
                uid: config.uid,
                nickname: config.nickname ?? null,
                hasCookie: config.hasCookie,
                // 旧字段已废弃：豆瓣想看不再按单盘目标绑定，统一由多盘协同调度
                targetStorageId: null,
                lastSyncedAt: config.lastSyncedAt,
                lastStatus: config.lastStatus,
                lastMessage: config.lastMessage,
                cooldownUntil: config.cooldownUntil,
                lastSummary: config.lastSummary,
              },
              summary: `豆瓣配置状态：${config.enabled ? "已开启" : "未开启"}，模式=${config.authMode}，最近状态=${config.lastStatus}`,
            };
          },
        ),
    }),

    // 10. 网盘分享链 / 磁力链直转（通过内存 LinkImportStore 隔离，严禁写入 messaging_jobs 孤儿行）
    import_direct_link: tool({
      description:
        "识别并转存六盘分享链接（含提取码）或磁力链接到当前账号网盘独立落地区；当存在多个兼容网盘且未指定 storageId 时返回候选列表。",
      inputSchema: z.object({
        text: z.string().trim().min(1, "请提供包含分享链或磁力链的文本").max(2000),
        storageId: z.string().trim().min(1).optional(),
      }),
      execute: async (args) =>
        executeWithReceipt("import_direct_link", true, async () => {
          if (isRehearsal()) {
            return {
              ok: false,
              summary: "演练模式已拦截直链转存",
              error: "当前处于演练模式，已禁止真实网盘直链转存。",
            };
          }

          const recognized = recognizeUserLink(args.text);
          if (!recognized) {
            return {
              ok: false,
              summary: "未识别到有效的分享链或磁力链",
              error: "未能从文本中识别受支持的网盘分享链接或磁力链接。",
            };
          }

          const now = nowFn();
          const jobId = `assistant_direct_${randomUUID()}`;
          const initialJob: MessagingJob = {
            id: jobId,
            connectionId: "assistant_virtual",
            accountId,
            platform: "weixin",
            platformMessageId: jobId,
            conversationId: `assistant_${accountId}`,
            senderId: accountId,
            text: args.text,
            callbackData: null,
            replyToken: null,
            inputKind: "direct_link",
            phase: "direct_pending",
            candidates: [],
            selectedCandidateIndex: null,
            workflowRunId: null,
            scanTaskId: null,
            organizationKey: null,
            landingStorageId: args.storageId ?? null,
            landingDirectoryId: null,
            receipt: null,
            result: null,
            error: null,
            sendStatus: "not_applicable",
            stopRequested: false,
            createdAt: now,
            updatedAt: now,
          };

          const virtualConnection: MessagingConnection = {
            id: "assistant_virtual",
            accountId,
            platform: "weixin",
            botId: "assistant",
            enabled: true,
            senderId: accountId,
            defaultStorageId: args.storageId ?? null,
            credentials: {},
          };

          const { store: virtualStore, getJob } = createVirtualLinkImportStore(initialJob);
          const linkDeps = deps.createLinkDeps
            ? deps.createLinkDeps(virtualStore)
            : createLinkImportDependencies(virtualStore as unknown as PostgresMessagingStore);

          const outcome = await (deps.runLinkImport ?? processLinkImport)(
            getJob(),
            virtualConnection,
            linkDeps,
          );

          const isOk = outcome.phase !== "failed";
          return {
            ok: isOk,
            phase: outcome.phase,
            resourceType: recognized.type,
            text: outcome.text,
            choices: outcome.choices ?? [],
            result: outcome.result,
            summary:
              outcome.phase === "pending_selection"
                ? "存在多个兼容网盘，需用户选择目标网盘"
                : outcome.text,
          };
        }),
    }),

    // 11. 管理用户全局长期偏好记忆（validateMemoryInput + globalEntriesMax 校验）
    manage_memory: tool({
      description:
        "查看、新增/更新或删除当前账号的全局长期偏好记忆（agent_memories）。写入时 name 必须为小写字母/数字/短横线 kebab-case。",
      inputSchema: z.object({
        action: z.enum(["list", "upsert", "delete"]),
        name: z.string().trim().optional().describe("记忆标识，需 kebab-case，如 prefer-4k-remux"),
        kind: z.enum(["works", "avoid", "search", "resource", "drive", "pitfall", "other"]).optional(),
        description: z.string().trim().optional().describe("一句话摘要，单行不超过 160 字"),
        body: z.string().trim().optional().describe("详细说明与依据，不超过 1500 字"),
        provider: z.string().trim().optional().describe("可选关联网盘品牌，如 pan115"),
      }),
      execute: async (args) =>
        executeWithReceipt(
          "manage_memory",
          () => args.action !== "list",
          async () => {
            const repository = resolveRepo();
            const enabled = await (deps.checkMemoryEnabled ?? isAgentMemoryEnabled)(
              repository,
              accountId,
            );
            if (!enabled) {
              return {
                ok: false,
                summary: "智能体长期记忆未启用",
                error: "当前账号已关闭智能体长期记忆功能，请先在设置中开启后再试。",
              };
            }

            if (args.action === "list") {
              const items = await repository.listAgentMemories({
                accountId,
                scope: "global",
                titleKey: null,
              });
              return {
                ok: true,
                count: items.length,
                items: items.map((m) => ({
                  name: m.name,
                  kind: m.kind,
                  description: m.description,
                  body: m.body,
                  provider: m.provider,
                  updatedAt: m.updatedAt,
                })),
                summary: `当前共有 ${items.length} 条全局长期记忆`,
              };
            }

            if (args.action === "delete") {
              if (!args.name) {
                return {
                  ok: false,
                  summary: "缺少记忆名称",
                  error: "删除记忆时必须提供 name。",
                };
              }
              const deleted = await repository.deleteAgentMemory({
                accountId,
                scope: "global",
                titleKey: null,
                name: args.name,
              });
              return {
                ok: deleted,
                name: args.name,
                summary: deleted
                  ? `已删除全局记忆 ${args.name}`
                  : `未找到名为 ${args.name} 的全局记忆`,
                ...(!deleted ? { error: `未找到名为 ${args.name} 的全局记忆` } : {}),
              };
            }

            const kind = (args.kind ?? "other") as AgentMemoryKind;
            if (!AGENT_MEMORY_KINDS.includes(kind)) {
              return {
                ok: false,
                summary: "记忆类型无效",
                error: `kind 必须属于：${AGENT_MEMORY_KINDS.join(", ")}`,
              };
            }

            const entry: AgentMemoryWrite = {
              scope: "global",
              name: args.name ?? "",
              kind,
              description: args.description ?? "",
              body: args.body ?? "",
              ...(args.provider ? { provider: args.provider } : {}),
            };
            const validationError = validateMemoryInput(entry);
            if (validationError) {
              return {
                ok: false,
                summary: `记忆参数校验未通过：${validationError}`,
                error: validationError,
              };
            }

            const saved = await repository.upsertAgentMemory({
              accountId,
              titleKey: null,
              entry,
              now: nowFn(),
              maxEntries: AGENT_MEMORY_LIMITS.globalEntriesMax,
            });

            return {
              ok: true,
              item: {
                name: saved.name,
                kind: saved.kind,
                description: saved.description,
                provider: saved.provider,
                updatedAt: saved.updatedAt,
              },
              summary: `已保存全局记忆 ${saved.name}（${saved.kind}）`,
            };
          },
        ),
    }),

    // 12. 系统与网盘/消息健康概览（严格剔除凭证与 Cookie 明文）
    system_overview: tool({
      description:
        "查看系统运行状态、入库统计、当前账号已挂载网盘健康与空间概况、消息机器人状态及选源偏好。",
      inputSchema: z.object({
        includeDriveSpace: z.boolean().optional(),
      }),
      execute: async (args) =>
        executeWithReceipt("system_overview", false, async () => {
          const repository = resolveRepo();
          const scoped = getAccountScopedSettings(accountId, repository);
          const account = await repository.getAccountById(accountId).catch(() => null);
          const canViewInfraDetails =
            Boolean(account?.isOwner) || accountId === DEFAULT_ACCOUNT_ID;

          const [sysInfo, rawStorages, preferredLanguage, selectionPreference, messagingConns] =
            await Promise.all([
              (deps.collectSystem ?? collectSystemInfo)({ accountId, canViewInfraDetails }),
              repository.listConnectedStorages(accountId),
              getPreferredLanguage(scoped).catch(() => undefined),
              getSelectionPreference(scoped).catch(() => undefined),
              (deps.readMessagingConns ?? readMessagingConnections)(accountId, repository).catch(
                () => [] as MessagingConnection[],
              ),
            ]);

          const safeStorages = sanitizeStoragesForTool(rawStorages);
          const storagesWithSpace = await Promise.all(
            safeStorages.map(async (s) => {
              const space =
                args.includeDriveSpace === false
                  ? null
                  : await (deps.getDriveSpace ?? resolveCachedDriveSpace)(
                      accountId,
                      s.id,
                      s.status,
                    ).catch(() => null);
              return {
                ...s,
                space,
              };
            }),
          );

          const healthList = (deps.getMessagingHealth ?? getMessagingConnectionHealthList)(accountId);
          const healthByConnId = new Map(healthList.map((h) => [h.connectionId, h]));

          const safeMessaging = messagingConns.map((c) => {
            const health = healthByConnId.get(c.id);
            return {
              id: c.id,
              platform: c.platform,
              enabled: c.enabled,
              defaultStorageId: c.defaultStorageId,
              runtimeStatus: health?.status ?? (c.enabled ? "stopped" : "disabled"),
              lastHeartbeatAt: health?.lastHeartbeatAt ?? null,
              lastMessageAt: health?.lastMessageAt ?? null,
              lastError: health?.lastError ?? null,
              pausedUntilRelogin: health?.pausedUntilRelogin ?? false,
            };
          });

          return {
            ok: true,
            version: sysInfo.version,
            process: {
              uptimeSeconds: sysInfo.process.uptimeSeconds,
              memoryRssMb: sysInfo.process.memoryRssMb,
            },
            databaseStatus: sysInfo.database.status,
            redisStatus: sysInfo.redis.status,
            library: sysInfo.library,
            preferences: {
              preferredLanguage: preferredLanguage ?? "不限",
              selectionPreference: selectionPreference?.trim() || "系统默认",
            },
            storages: storagesWithSpace,
            messagingConnections: safeMessaging,
            summary: `系统运行正常，活跃网盘 ${sysInfo.library.activeDrives}/${sysInfo.library.totalDrives} 个，已入库作品 ${sysInfo.library.landedTotal} 部`,
          };
        }),
    }),

    // 13–18. 对标 MoviePilot 的 6 个高权限 AI 运维工具
    ...createAssistantPowerTools({
      accountId,
      resolveRepo,
      resolvePool,
      isRehearsal,
      nowFn,
      executeWithReceipt,
      ...(deps.searchMedia ? { searchMediaFn: deps.searchMedia } : {}),
      ...(deps.resolveStorage ? { resolveStorageFn: deps.resolveStorage } : {}),
      ...(deps.prepareMovie ? { prepareMovieFn: deps.prepareMovie } : {}),
      ...(deps.prepareTvSeries ? { prepareTvSeriesFn: deps.prepareTvSeries } : {}),
      ...(deps.queueMovie ? { queueMovieFn: deps.queueMovie } : {}),
      ...(deps.reserveMovieFn ? { reserveMovieFn: deps.reserveMovieFn } : {}),
      ...(deps.queueSeries ? { queueSeriesFn: deps.queueSeries } : {}),
      ...(deps.powerTools ? { deps: deps.powerTools } : {}),
    }),
  };
}
