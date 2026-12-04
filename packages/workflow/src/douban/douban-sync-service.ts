/**
 * 豆瓣「想看」自动同步服务编排：
 * - 脱敏配置视图与合并辅助（严禁 Cookie 明文出站或覆盖占位符）
 * - 时间倒序分页抓取 + 连续 10 条已同步条目提前停止 + 首次上限保护
 * - 403/418 立即冷却（默认 6 小时）并触发登录失效/风控告警回调
 * - 三级 TMDB 匹配 + 账号级全网盘查重 + 电影获取/预定/剧集单季追踪投递
 */
import type {
  MovieAcquisitionRequestResult,
  MovieReservationResult,
  TrackingInitializationRequestResult,
} from "../commands.js";
import { isMovieUnreleased, type MediaTitle, type TrackedSeason } from "../domain.js";
import type { MediaSearchProvider } from "../search-view.js";
import type {
  PreparedMovieTarget,
  PreparedTrackingTarget,
  TmdbMetadataProvider,
} from "../tmdb-provider.js";
import {
  DoubanBlockedOrAuthError,
  DoubanClient,
  parseDoubanCookie,
  redactDoubanSecrets,
  type DoubanAuthMode,
} from "./douban-client.js";
import {
  resolveDoubanItemToTmdb,
  type DoubanAiDisambiguator,
} from "./douban-resolver.js";
import type {
  DoubanSyncStore,
  DoubanWishSyncItemRecord,
} from "./douban-sync-store.js";

export const DEFAULT_DOUBAN_FIRST_SYNC_LIMIT = 200;
export const DEFAULT_DOUBAN_SYNC_INTERVAL_HOURS = 6;
export const DOUBAN_CONSECUTIVE_HIT_STOP_THRESHOLD = 10;
export const DOUBAN_BLOCKED_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export type DoubanSyncAccountStatus =
  | "idle"
  | "ok"
  | "blocked"
  | "auth_expired"
  | "error";

export interface DoubanSyncRunSummary {
  scanned: number;
  queued: number;
  reserved: number;
  alreadyInLibrary: number;
  unmatched: number;
  failed: number;
  stoppedByConsecutiveHits: boolean;
}

export interface DoubanWishConfig {
  enabled: boolean;
  authMode: DoubanAuthMode;
  uid: string;
  nickname?: string;
  /** 仅持久化在服务端 `account_settings` 中，严禁透传到客户端视图或日志。 */
  cookie?: string;
  targetStorageId?: string | null;
  firstSyncLimit: number;
  syncIntervalHours: number;
  lastSyncedAt?: string | null;
  lastStatus?: DoubanSyncAccountStatus;
  lastMessage?: string | null;
  cooldownUntil?: string | null;
  lastSummary?: DoubanSyncRunSummary | null;
}

export interface DoubanWishConfigView {
  enabled: boolean;
  authMode: DoubanAuthMode;
  uid: string;
  nickname: string | null;
  hasCookie: boolean;
  cookieHint: string | null;
  targetStorageId: string | null;
  firstSyncLimit: number;
  syncIntervalHours: number;
  lastSyncedAt: string | null;
  lastStatus: DoubanSyncAccountStatus;
  lastMessage: string | null;
  cooldownUntil: string | null;
  lastSummary: DoubanSyncRunSummary | null;
}

export interface DoubanWishConfigPatch {
  enabled?: boolean;
  authMode?: DoubanAuthMode;
  uid?: string;
  nickname?: string | null;
  cookie?: string;
  clearCookie?: boolean;
  targetStorageId?: string | null;
  firstSyncLimit?: number;
  syncIntervalHours?: number;
}

export interface DoubanSyncServicePorts {
  client: Pick<DoubanClient, "fetchWishPage" | "fetchSubjectDetail">;
  store: DoubanSyncStore;
  metadataProvider: Pick<TmdbMetadataProvider, "findByImdbId">;
  searchProvider: Pick<MediaSearchProvider, "searchMedia">;
  disambiguateWithAi?: DoubanAiDisambiguator;
  prepareMovie: (tmdbId: number) => Promise<PreparedMovieTarget>;
  prepareTvSeason: (tmdbId: number, seasonNumber: number) => Promise<PreparedTrackingTarget>;
  queueMovie: (input: {
    title: MediaTitle;
    keyword: string;
  }) => Promise<MovieAcquisitionRequestResult>;
  reserveMovie: (input: { title: MediaTitle }) => Promise<MovieReservationResult>;
  queueTvSeason: (input: {
    title: MediaTitle;
    season: TrackedSeason;
    keyword: string;
  }) => Promise<TrackingInitializationRequestResult>;
  onAuthOrBlocked?: (event: {
    accountId: string;
    statusCode: number;
    cooldownUntil: string;
    message: string;
  }) => Promise<void>;
  onSyncCompleted?: (report: DoubanSyncRunReport) => Promise<void>;
  now?: () => Date;
}

export interface DoubanSyncRunReport {
  accountId: string;
  trigger: "manual" | "worker" | "assistant";
  status: "ok" | "cooldown" | "already_running" | "blocked" | "auth_expired" | "error";
  message: string;
  cooldownUntil: string | null;
  summary: DoubanSyncRunSummary;
  queuedTitles: string[];
  reservedTitles: string[];
  unmatchedTitles: string[];
  startedAt: string;
  finishedAt: string;
}

/** 创建默认豆瓣同步配置。 */
export function createDefaultDoubanWishConfig(): DoubanWishConfig {
  return {
    enabled: false,
    authMode: "cookie",
    uid: "",
    targetStorageId: null,
    firstSyncLimit: DEFAULT_DOUBAN_FIRST_SYNC_LIMIT,
    syncIntervalHours: DEFAULT_DOUBAN_SYNC_INTERVAL_HOURS,
    lastSyncedAt: null,
    lastStatus: "idle",
    lastMessage: null,
    cooldownUntil: null,
    lastSummary: null,
  };
}

/** 生成返回前端或 AI 助手的脱敏配置视图，严禁包含任何 Cookie 明文。 */
export function maskDoubanConfig(config: DoubanWishConfig): DoubanWishConfigView {
  const parsed = config.cookie ? parseDoubanCookie(config.cookie) : { rawCookie: "" };
  const hasCookie = parsed.rawCookie.length > 0;
  return {
    enabled: config.enabled,
    authMode: config.authMode,
    uid: config.uid,
    nickname: config.nickname ?? null,
    hasCookie,
    cookieHint: hasCookie
      ? parsed.dbcl2
        ? "已保存豆瓣登录 Cookie（含 dbcl2 凭证）"
        : "已保存豆瓣 Cookie"
      : null,
    targetStorageId: config.targetStorageId ?? null,
    firstSyncLimit: config.firstSyncLimit,
    syncIntervalHours: config.syncIntervalHours,
    lastSyncedAt: config.lastSyncedAt ?? null,
    lastStatus: config.lastStatus ?? "idle",
    lastMessage: config.lastMessage ? redactDoubanSecrets(config.lastMessage) : null,
    cooldownUntil: config.cooldownUntil ?? null,
    lastSummary: config.lastSummary ?? null,
  };
}

/** 判定用户输入是否为脱敏 Cookie 占位符（如 `***1234`、`•••1234`、`···1234` 或纯星号/圆点）。 */
export function isMaskedDoubanCookieInput(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return (
    trimmed.includes("***") ||
    trimmed.includes("•••") ||
    trimmed.includes("···") ||
    /^[*•·]+$/.test(trimmed)
  );
}

/** 合并用户提交的配置更新：拒绝 `"***"` 等掩码占位符，空串保留旧 Cookie。 */
export function mergeDoubanConfigInput(
  existing: DoubanWishConfig | null | undefined,
  patch: DoubanWishConfigPatch,
): DoubanWishConfig {
  const base = existing ?? createDefaultDoubanWishConfig();

  let nextCookie = base.cookie;
  let parsedNewUid: string | undefined;
  if (patch.clearCookie === true) {
    nextCookie = undefined;
  } else if (patch.cookie !== undefined) {
    const raw = patch.cookie.trim();
    if (isMaskedDoubanCookieInput(raw)) {
      throw new Error("请勿提交脱敏占位符，如需更新请粘贴完整豆瓣 Cookie 或留空保留原凭证。");
    }
    if (raw !== "") {
      const parsed = parseDoubanCookie(raw);
      if (parsed.rawCookie) {
        nextCookie = parsed.rawCookie;
        parsedNewUid = parsed.uid;
      }
    }
  }

  const nextUid =
    patch.uid !== undefined ? patch.uid.trim() || parsedNewUid || "" : base.uid || parsedNewUid || "";
  const nextAuthMode: DoubanAuthMode =
    patch.authMode ?? (nextCookie ? "cookie" : base.authMode);

  const nextLimit =
    patch.firstSyncLimit !== undefined && Number.isFinite(patch.firstSyncLimit)
      ? Math.max(10, Math.min(2000, Math.trunc(patch.firstSyncLimit)))
      : base.firstSyncLimit;

  const nextInterval =
    patch.syncIntervalHours !== undefined && Number.isFinite(patch.syncIntervalHours)
      ? Math.max(1, Math.min(168, Math.trunc(patch.syncIntervalHours)))
      : base.syncIntervalHours;

  const nextNickname =
    patch.nickname === null
      ? undefined
      : patch.nickname !== undefined
        ? patch.nickname.trim() || undefined
        : base.nickname;

  return {
    ...base,
    enabled: patch.enabled ?? base.enabled,
    authMode: nextAuthMode,
    uid: nextUid,
    ...(nextNickname !== undefined ? { nickname: nextNickname } : {}),
    ...(nextCookie !== undefined ? { cookie: nextCookie } : {}),
    targetStorageId:
      patch.targetStorageId !== undefined
        ? patch.targetStorageId
        : (base.targetStorageId ?? null),
    firstSyncLimit: nextLimit,
    syncIntervalHours: nextInterval,
  };
}

/**
 * 为指定账号执行一轮豆瓣「想看」同步：
 * 1. 检查冷却期与账号级同步互斥锁；
 * 2. 时间倒序分页拉取，遇到连续 10 条已在 `douban_wish_sync_items` 的条目提前终止；
 * 3. 三级匹配 TMDB → 账号级 6 表查重 → 电影获取/预定或剧集单季追踪入队；
 * 4. 遇 403/418 立即进入 6 小时冷却并调用告警回调。
 */
export async function syncDoubanWishForAccount(input: {
  accountId: string;
  config: DoubanWishConfig;
  ports: DoubanSyncServicePorts;
  trigger?: "manual" | "worker" | "assistant";
  ignoreCooldown?: boolean;
}): Promise<DoubanSyncRunReport> {
  const { accountId, config, ports } = input;
  const trigger = input.trigger ?? "manual";
  const nowFn = ports.now ?? (() => new Date());
  const startedAtDate = nowFn();
  const startedAt = startedAtDate.toISOString();

  const emptySummary: DoubanSyncRunSummary = {
    scanned: 0,
    queued: 0,
    reserved: 0,
    alreadyInLibrary: 0,
    unmatched: 0,
    failed: 0,
    stoppedByConsecutiveHits: false,
  };

  if (!input.ignoreCooldown && config.cooldownUntil) {
    const cooldownMs = Date.parse(config.cooldownUntil);
    if (Number.isFinite(cooldownMs) && cooldownMs > startedAtDate.getTime()) {
      return {
        accountId,
        trigger,
        status: "cooldown",
        message: `豆瓣同步处于风控/登录冷却期（截止 ${config.cooldownUntil}）`,
        cooldownUntil: config.cooldownUntil,
        summary: emptySummary,
        queuedTitles: [],
        reservedTitles: [],
        unmatchedTitles: [],
        startedAt,
        finishedAt: nowFn().toISOString(),
      };
    }
  }

  await ports.store.ensureSchema();
  const locked = await ports.store.tryAcquireAccountSyncLock(accountId);
  if (!locked) {
    return {
      accountId,
      trigger,
      status: "already_running",
      message: "当前账号已有豆瓣同步任务正在运行，跳过重复执行",
      cooldownUntil: null,
      summary: emptySummary,
      queuedTitles: [],
      reservedTitles: [],
      unmatchedTitles: [],
      startedAt,
      finishedAt: nowFn().toISOString(),
    };
  }

  const summary: DoubanSyncRunSummary = { ...emptySummary };
  const queuedTitles: string[] = [];
  const reservedTitles: string[] = [];
  const unmatchedTitles: string[] = [];

  try {
    const useCookie = config.authMode === "cookie" && Boolean(config.cookie?.trim());
    const cookie = useCookie ? config.cookie : undefined;
    const maxItems = Math.max(1, config.firstSyncLimit || DEFAULT_DOUBAN_FIRST_SYNC_LIMIT);
    const pageSize = 50;

    let start = 0;
    let consecutiveHits = 0;
    let stopAll = false;

    while (!stopAll && summary.scanned < maxItems) {
      const count = Math.min(pageSize, maxItems - summary.scanned);
      const page = await ports.client.fetchWishPage({
        uid: config.uid,
        ...(cookie !== undefined ? { cookie } : {}),
        start,
        count,
      });

      if (page.items.length === 0) {
        break;
      }

      const existingIds = await ports.store.hasRecentSyncedDoubanIds(
        accountId,
        page.items.map((item) => item.doubanId),
      );

      for (const item of page.items) {
        if (summary.scanned >= maxItems) {
          stopAll = true;
          break;
        }
        summary.scanned += 1;

        if (existingIds.has(item.doubanId)) {
          consecutiveHits += 1;
          if (consecutiveHits >= DOUBAN_CONSECUTIVE_HIT_STOP_THRESHOLD) {
            summary.stoppedByConsecutiveHits = true;
            stopAll = true;
            break;
          }
          continue;
        }

        consecutiveHits = 0;
        const syncTimestamp = nowFn().toISOString();

        try {
          const resolved = await resolveDoubanItemToTmdb(item, {
            getCachedMap: (id) => ports.store.getTmdbMap(id),
            saveCachedMap: (record) => ports.store.upsertTmdbMap(record),
            fetchSubjectDetail: (id) =>
              ports.client.fetchSubjectDetail(id, cookie !== undefined ? { cookie } : undefined),
            metadataProvider: ports.metadataProvider,
            searchProvider: ports.searchProvider,
            ...(ports.disambiguateWithAi !== undefined
              ? { disambiguateWithAi: ports.disambiguateWithAi }
              : {}),
            now: () => nowFn().toISOString(),
          });

          if (resolved.status === "unmatched") {
            summary.unmatched += 1;
            unmatchedTitles.push(item.title);
            await ports.store.upsertSyncItem({
              accountId,
              doubanId: item.doubanId,
              title: item.title,
              year: resolved.year,
              mediaType: null,
              tmdbId: null,
              seasonNumber: resolved.seasonNumber,
              status: "unmatched",
              workflowRunId: null,
              note: resolved.reason,
              wishedAt: item.wishedAt,
              syncedAt: syncTimestamp,
            });
            continue;
          }

          const presence = await ports.store.checkLibraryPresence({
            accountId,
            mediaType: resolved.mediaType,
            tmdbId: resolved.tmdbId,
            seasonNumber: resolved.seasonNumber,
            doubanId: item.doubanId,
          });

          if (presence.exists) {
            summary.alreadyInLibrary += 1;
            await ports.store.upsertSyncItem({
              accountId,
              doubanId: item.doubanId,
              title: item.title,
              year: resolved.year,
              mediaType: resolved.mediaType,
              tmdbId: resolved.tmdbId,
              seasonNumber: resolved.seasonNumber,
              status: "already_in_library",
              workflowRunId: null,
              note: `库内已存在（命中：${presence.matchedBy.join("、")}）`,
              wishedAt: item.wishedAt,
              syncedAt: syncTimestamp,
            });
            continue;
          }

          let itemRecord: DoubanWishSyncItemRecord;
          if (resolved.mediaType === "movie") {
            const prepared = await ports.prepareMovie(resolved.tmdbId);
            const unreleased = isMovieUnreleased(prepared.title.releaseDate, syncTimestamp);
            if (unreleased) {
              const reserveRes = await ports.reserveMovie({ title: prepared.title });
              if (reserveRes.status === "reserved") {
                summary.reserved += 1;
                reservedTitles.push(prepared.title.title);
                itemRecord = {
                  accountId,
                  doubanId: item.doubanId,
                  title: item.title,
                  year: resolved.year,
                  mediaType: "movie",
                  tmdbId: resolved.tmdbId,
                  seasonNumber: null,
                  status: "reserved",
                  workflowRunId: reserveRes.workflowRunId,
                  note: `未上映电影已预定（上映日：${prepared.title.releaseDate ?? "待定"}）`,
                  wishedAt: item.wishedAt,
                  syncedAt: syncTimestamp,
                };
              } else {
                summary.alreadyInLibrary += 1;
                itemRecord = {
                  accountId,
                  doubanId: item.doubanId,
                  title: item.title,
                  year: resolved.year,
                  mediaType: "movie",
                  tmdbId: resolved.tmdbId,
                  seasonNumber: null,
                  status: "already_in_library",
                  workflowRunId: reserveRes.workflowRunId,
                  note: `电影已在追踪或获取队列中（${reserveRes.status}）`,
                  wishedAt: item.wishedAt,
                  syncedAt: syncTimestamp,
                };
              }
            } else {
              const queueRes = await ports.queueMovie({
                title: prepared.title,
                keyword: prepared.keyword,
              });
              if (queueRes.status === "queued") {
                summary.queued += 1;
                queuedTitles.push(prepared.title.title);
                itemRecord = {
                  accountId,
                  doubanId: item.doubanId,
                  title: item.title,
                  year: resolved.year,
                  mediaType: "movie",
                  tmdbId: resolved.tmdbId,
                  seasonNumber: null,
                  status: "queued",
                  workflowRunId: queueRes.workflowRunId,
                  note: "已入队获取电影",
                  wishedAt: item.wishedAt,
                  syncedAt: syncTimestamp,
                };
              } else {
                summary.alreadyInLibrary += 1;
                itemRecord = {
                  accountId,
                  doubanId: item.doubanId,
                  title: item.title,
                  year: resolved.year,
                  mediaType: "movie",
                  tmdbId: resolved.tmdbId,
                  seasonNumber: null,
                  status: "already_in_library",
                  workflowRunId: queueRes.workflowRunId,
                  note: `电影已在追踪或获取队列中（${queueRes.status}）`,
                  wishedAt: item.wishedAt,
                  syncedAt: syncTimestamp,
                };
              }
            }
          } else {
            const seasonNumber = resolved.seasonNumber ?? 1;
            const prepared = await ports.prepareTvSeason(resolved.tmdbId, seasonNumber);
            const trackRes = await ports.queueTvSeason({
              title: prepared.title,
              season: prepared.season,
              keyword: prepared.keyword,
            });
            if (trackRes.status === "queued") {
              summary.queued += 1;
              queuedTitles.push(`${prepared.title.title} 第${seasonNumber}季`);
              itemRecord = {
                accountId,
                doubanId: item.doubanId,
                title: item.title,
                year: resolved.year,
                mediaType: "tv",
                tmdbId: resolved.tmdbId,
                seasonNumber,
                status: "queued",
                workflowRunId: trackRes.workflowRunId,
                note: `已入队追更第 ${seasonNumber} 季`,
                wishedAt: item.wishedAt,
                syncedAt: syncTimestamp,
              };
            } else {
              summary.alreadyInLibrary += 1;
              itemRecord = {
                accountId,
                doubanId: item.doubanId,
                title: item.title,
                year: resolved.year,
                mediaType: "tv",
                tmdbId: resolved.tmdbId,
                seasonNumber,
                status: "already_in_library",
                workflowRunId: trackRes.workflowRunId,
                note: `剧集第 ${seasonNumber} 季已在追踪或获取队列中（${trackRes.status}）`,
                wishedAt: item.wishedAt,
                syncedAt: syncTimestamp,
              };
            }
          }

          await ports.store.upsertSyncItem(itemRecord);
        } catch (itemError) {
          if (itemError instanceof DoubanBlockedOrAuthError) {
            throw itemError;
          }
          summary.failed += 1;
          const safeMsg =
            itemError instanceof Error
              ? redactDoubanSecrets(itemError.message)
              : "处理条目时发生未知异常";
          await ports.store.upsertSyncItem({
            accountId,
            doubanId: item.doubanId,
            title: item.title,
            year: item.year,
            mediaType: null,
            tmdbId: null,
            seasonNumber: null,
            status: "failed",
            workflowRunId: null,
            note: safeMsg,
            wishedAt: item.wishedAt,
            syncedAt: syncTimestamp,
          });
        }
      }

      if (!page.hasMore) {
        break;
      }
      start = page.nextStart;
    }

    const finishedAt = nowFn().toISOString();
    const report: DoubanSyncRunReport = {
      accountId,
      trigger,
      status: "ok",
      message: `同步完成：扫描 ${summary.scanned} 条，入队获取 ${summary.queued} 条，预定 ${summary.reserved} 条，库内跳过 ${summary.alreadyInLibrary} 条，待匹配 ${summary.unmatched} 条`,
      cooldownUntil: null,
      summary,
      queuedTitles,
      reservedTitles,
      unmatchedTitles,
      startedAt,
      finishedAt,
    };
    if (ports.onSyncCompleted) {
      await ports.onSyncCompleted(report);
    }
    return report;
  } catch (error) {
    const finishedAtDate = nowFn();
    const finishedAt = finishedAtDate.toISOString();
    if (error instanceof DoubanBlockedOrAuthError) {
      const cooldownUntil = new Date(
        finishedAtDate.getTime() + DOUBAN_BLOCKED_COOLDOWN_MS,
      ).toISOString();
      const status: DoubanSyncRunReport["status"] =
        error.statusCode === 403 ? "auth_expired" : "blocked";
      if (ports.onAuthOrBlocked) {
        await ports.onAuthOrBlocked({
          accountId,
          statusCode: error.statusCode,
          cooldownUntil,
          message: error.message,
        });
      }
      return {
        accountId,
        trigger,
        status,
        message: error.message,
        cooldownUntil,
        summary,
        queuedTitles,
        reservedTitles,
        unmatchedTitles,
        startedAt,
        finishedAt,
      };
    }

    return {
      accountId,
      trigger,
      status: "error",
      message: error instanceof Error ? redactDoubanSecrets(error.message) : "豆瓣同步失败",
      cooldownUntil: null,
      summary,
      queuedTitles,
      reservedTitles,
      unmatchedTitles,
      startedAt,
      finishedAt,
    };
  } finally {
    await ports.store.releaseAccountSyncLock(accountId);
  }
}
