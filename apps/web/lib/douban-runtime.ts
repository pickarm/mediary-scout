/**
 * 豆瓣「想看」Web 服务端运行时封装（纯服务端模块，严禁被 `"use client"` 组件导入）。
 *
 * 约束与安全红线：
 * 1. 所有对外函数均显式接收 `accountId`，严禁调用 `getCurrentAccountId()` / `requireAuthenticatedAccountId()`；
 * 2. 严禁返回、抛出或打印任何明文 Cookie / `dbcl2` / `ck` / `bid`；
 * 3. PG 连接统一复用 `getLibraryDatabasePool()`（已挂 `pool.on("error")`），绝不自行 `new Pool(...)`；
 * 4. 通知发送采用 `appendStandaloneNotification` 幂等去重 + `sendPushNotifications` / `sendMessagingNotifications` 并发推送。
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  DEFAULT_ACCOUNT_ID,
  createTmdbMetadataProvider,
  createTmdbSearchProvider,
  isFreeLlmPreset,
  isMovieUnreleased,
  llmConfigError,
  queueMovieAcquisition,
  queueTrackingInitialization,
  reserveMovie,
  sendPushNotifications,
  type NotificationEvent,
} from "@media-track/workflow";
import {
  DoubanClient,
  PostgresDoubanSyncStore,
  createAiDoubanDisambiguator,
  createDefaultDoubanWishConfig,
  isMaskedDoubanCookieInput,
  maskDoubanConfig,
  mergeDoubanConfigInput,
  parseDoubanCookie,
  redactDoubanSecrets,
  syncDoubanWishForAccount as runDoubanWishSync,
  type DoubanAiDisambiguator,
  type DoubanAuthMode,
  type DoubanConnectionTestResult,
  type DoubanQrLoginStatus,
  type DoubanSyncAccountStatus,
  type DoubanSyncRunReport,
  type DoubanSyncRunSummary,
  type DoubanSyncServicePorts,
  type DoubanWishConfig,
  type DoubanWishConfigPatch,
  type DoubanWishConfigView,
  type DoubanWishSyncItemRecord,
  type DoubanWishSyncStatus,
} from "@media-track/workflow/douban";
import { getLibraryDatabasePool } from "./library-database";
import { sendMessagingNotifications } from "./messaging/proactive-notify";
import {
  UNAUTHENTICATED_ACCOUNT_ID,
  frozenDriveMessage,
  getAccountScopedSettings,
  getAgentModel,
  getAgentModelForSearch,
  getTmdbAccesses,
  getWorkflowRepository,
  prepareMovieTarget,
  prepareTrackingTarget,
  resolveAgentModelConfig,
  resolveQueueStorage,
} from "./workflow-runtime";

export const DOUBAN_WISH_CONFIG_SETTING_KEY = "douban_wish_config";

const QR_SESSION_TTL_MS = 10 * 60 * 1000;

export interface DoubanWishConfigRuntimeView extends DoubanWishConfigView {
  cookieMasked: string | null;
  authExpired: boolean;
}

export interface DoubanQrLoginBeginResult {
  token: string;
  qrUrl: string;
  qrcodeUrl: string;
  qrImageUrl?: string;
  expiresAt: string;
}

export interface DoubanQrLoginPollViewResult {
  status: DoubanQrLoginStatus;
  message: string;
  config?: DoubanWishConfigRuntimeView;
}

export interface DoubanBindUnmatchedResult {
  status: "queued" | "reserved" | "already_in_library";
  item: DoubanWishSyncItemRecord;
  workflowRunId: string | null;
  message: string;
}

interface DoubanQrSessionEntry {
  accountId: string;
  doubanToken: string;
  createdAt: number;
  expiresAt: number;
}

const globalForDouban = globalThis as unknown as {
  __mediaryDoubanQrSessions?: Map<string, DoubanQrSessionEntry>;
};

function getQrSessionMap(): Map<string, DoubanQrSessionEntry> {
  if (!globalForDouban.__mediaryDoubanQrSessions) {
    globalForDouban.__mediaryDoubanQrSessions = new Map<string, DoubanQrSessionEntry>();
  }
  const now = Date.now();
  for (const [key, entry] of globalForDouban.__mediaryDoubanQrSessions.entries()) {
    if (entry.expiresAt <= now) {
      globalForDouban.__mediaryDoubanQrSessions.delete(key);
    }
  }
  return globalForDouban.__mediaryDoubanQrSessions;
}

function assertValidAccountId(accountId: string): string {
  const clean = accountId.trim();
  if (!clean || clean === UNAUTHENTICATED_ACCOUNT_ID) {
    throw new Error("缺少有效的账号标识，无法操作豆瓣配置。");
  }
  return clean;
}

function getDoubanSyncStore(): PostgresDoubanSyncStore {
  return new PostgresDoubanSyncStore(getLibraryDatabasePool());
}

function maskCookieTail(rawCookie: string | undefined): string | null {
  const parsed = rawCookie ? parseDoubanCookie(rawCookie) : { rawCookie: "" };
  if (!parsed.rawCookie) {
    return null;
  }
  const source = parsed.dbcl2 || parsed.rawCookie;
  return source.length > 8 ? `***${source.slice(-4)}` : "***";
}

function toRuntimeView(config: DoubanWishConfig): DoubanWishConfigRuntimeView {
  const baseView = maskDoubanConfig(config);
  return {
    ...baseView,
    cookieMasked: maskCookieTail(config.cookie),
    authExpired: config.lastStatus === "auth_expired",
  };
}

function parseStoredDoubanConfig(raw: string | null): DoubanWishConfig {
  const defaults = createDefaultDoubanWishConfig();
  if (!raw || !raw.trim()) {
    return defaults;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return defaults;
    }
    const authMode: DoubanAuthMode =
      parsed["authMode"] === "public_uid" ? "public_uid" : "cookie";
    const lastStatus = normalizeSyncAccountStatus(parsed["lastStatus"]);
    const cookieValue =
      typeof parsed["cookie"] === "string" && parsed["cookie"].trim()
        ? parsed["cookie"].trim()
        : undefined;
    const nicknameValue =
      typeof parsed["nickname"] === "string" && parsed["nickname"].trim()
        ? parsed["nickname"].trim()
        : undefined;
    const firstSyncLimit =
      typeof parsed["firstSyncLimit"] === "number" && Number.isFinite(parsed["firstSyncLimit"])
        ? Math.max(10, Math.min(2000, Math.trunc(parsed["firstSyncLimit"])))
        : defaults.firstSyncLimit;
    const syncIntervalHours =
      typeof parsed["syncIntervalHours"] === "number" && Number.isFinite(parsed["syncIntervalHours"])
        ? Math.max(1, Math.min(168, Math.trunc(parsed["syncIntervalHours"])))
        : defaults.syncIntervalHours;

    return {
      ...defaults,
      enabled: Boolean(parsed["enabled"]),
      authMode,
      uid: typeof parsed["uid"] === "string" ? parsed["uid"].trim() : "",
      ...(nicknameValue !== undefined ? { nickname: nicknameValue } : {}),
      ...(cookieValue !== undefined ? { cookie: cookieValue } : {}),
      targetStorageId:
        typeof parsed["targetStorageId"] === "string" && parsed["targetStorageId"].trim()
          ? parsed["targetStorageId"].trim()
          : null,
      firstSyncLimit,
      syncIntervalHours,
      lastSyncedAt:
        typeof parsed["lastSyncedAt"] === "string" ? parsed["lastSyncedAt"] : null,
      lastStatus,
      lastMessage:
        typeof parsed["lastMessage"] === "string"
          ? redactDoubanSecrets(parsed["lastMessage"])
          : null,
      cooldownUntil:
        typeof parsed["cooldownUntil"] === "string" ? parsed["cooldownUntil"] : null,
      lastSummary:
        parsed["lastSummary"] && typeof parsed["lastSummary"] === "object"
          ? (parsed["lastSummary"] as DoubanSyncRunSummary)
          : null,
    };
  } catch {
    return defaults;
  }
}

function normalizeSyncAccountStatus(value: unknown): DoubanSyncAccountStatus {
  if (
    value === "idle" ||
    value === "ok" ||
    value === "blocked" ||
    value === "auth_expired" ||
    value === "error"
  ) {
    return value;
  }
  return "idle";
}

async function readDoubanWishConfig(accountId: string): Promise<DoubanWishConfig> {
  const repository = getWorkflowRepository();
  const raw = await repository.getAccountSetting(accountId, DOUBAN_WISH_CONFIG_SETTING_KEY);
  return parseStoredDoubanConfig(raw);
}

async function writeDoubanWishConfig(accountId: string, config: DoubanWishConfig): Promise<void> {
  const repository = getWorkflowRepository();
  await repository.setAccountSetting(
    accountId,
    DOUBAN_WISH_CONFIG_SETTING_KEY,
    JSON.stringify(config),
  );
}

async function resolveOptionalAiDisambiguator(
  scopedSettings: ReturnType<typeof getAccountScopedSettings>,
): Promise<DoubanAiDisambiguator | undefined> {
  try {
    const searchModel = await getAgentModelForSearch(scopedSettings);
    if (searchModel) {
      return createAiDoubanDisambiguator(searchModel);
    }
    if (process.env.MEDIA_TRACK_AGENT_ADAPTER === "vercel-ai") {
      const resolved = await resolveAgentModelConfig(scopedSettings);
      if (!isFreeLlmPreset(resolved) && resolved.source !== "free-preset" && !llmConfigError(resolved)) {
        const { model } = await getAgentModel(scopedSettings);
        return createAiDoubanDisambiguator(model);
      }
    }
  } catch (error) {
    console.warn(
      `[douban-runtime] 装配 AI 消歧模型失败，将降级为规则匹配：${redactDoubanSecrets(error instanceof Error ? error.message : String(error))}`,
    );
  }
  return undefined;
}

async function dispatchStandaloneDoubanNotification(input: {
  accountId: string;
  connectedStorageId: string | null;
  notification: NotificationEvent;
}): Promise<void> {
  const repository = getWorkflowRepository();
  if (!repository.appendStandaloneNotification) {
    return;
  }
  const inserted = await repository.appendStandaloneNotification({
    accountId: input.accountId,
    connectedStorageId: input.connectedStorageId,
    notification: input.notification,
  });
  if (!inserted) {
    return;
  }
  const scopedSettings = getAccountScopedSettings(input.accountId, repository);
  await Promise.allSettled([
    sendPushNotifications({ repository: scopedSettings, notification: input.notification }),
    sendMessagingNotifications({
      accountId: input.accountId,
      title: input.notification.title,
      text: input.notification.body,
    }),
  ]);
}

/** 读取指定账号的豆瓣「想看」配置脱敏视图（绝不返回明文 Cookie）。 */
export async function getDoubanWishConfigView(
  accountId: string,
): Promise<DoubanWishConfigRuntimeView> {
  const validAccountId = assertValidAccountId(accountId);
  const config = await readDoubanWishConfig(validAccountId);
  return toRuntimeView(config);
}

/**
 * 保存指定账号的豆瓣「想看」配置：
 * - 显式拒绝包含 `"***"` 的脱敏占位符；
 * - 未传或空串时保留数据库已有旧 Cookie（除非显式传 `clearCookie: true`）；
 * - 返回保存后的脱敏视图。
 */
export async function saveDoubanWishConfigForAccount(
  accountId: string,
  input: DoubanWishConfigPatch,
): Promise<DoubanWishConfigRuntimeView> {
  const validAccountId = assertValidAccountId(accountId);
  if (input.cookie !== undefined && isMaskedDoubanCookieInput(input.cookie)) {
    throw new Error("请勿提交脱敏占位符，如需更新请粘贴完整豆瓣 Cookie 或留空保留原凭证。");
  }

  const existing = await readDoubanWishConfig(validAccountId);
  const hasNewCookie =
    input.clearCookie !== true &&
    input.cookie !== undefined &&
    input.cookie.trim().length > 0;
  const merged = mergeDoubanConfigInput(existing, input);

  const nextConfig: DoubanWishConfig = {
    ...merged,
    ...(hasNewCookie || input.clearCookie === true
      ? {
          cooldownUntil: null,
          lastStatus:
            merged.lastStatus === "auth_expired" || merged.lastStatus === "blocked"
              ? "idle"
              : (merged.lastStatus ?? "idle"),
          lastMessage: input.clearCookie ? "已清除豆瓣登录 Cookie" : "已更新豆瓣凭证",
        }
      : {}),
  };

  await writeDoubanWishConfig(validAccountId, nextConfig);
  return toRuntimeView(nextConfig);
}

/**
 * 测试指定账号的豆瓣连接（Cookie 模式或公开 UID 模式）：
 * - 支持传入临时覆盖表单值（若 Cookie 留空则合并已有保存的 Cookie）；
 * - 拒绝脱敏占位符；返回脱敏检测结果。
 */
export async function testDoubanConnectionForAccount(
  accountId: string,
  overrideInput?: {
    cookie?: string;
    uid?: string;
    authMode?: DoubanAuthMode;
  },
): Promise<DoubanConnectionTestResult> {
  const validAccountId = assertValidAccountId(accountId);
  const existing = await readDoubanWishConfig(validAccountId);

  if (overrideInput?.cookie !== undefined && isMaskedDoubanCookieInput(overrideInput.cookie)) {
    return {
      ok: false,
      mode: overrideInput.authMode ?? existing.authMode,
      uid: existing.uid || null,
      nickname: existing.nickname ?? null,
      sampleCount: 0,
      message: "请勿使用脱敏占位符测试连接，请留空沿用已保存凭证或粘贴完整 Cookie。",
    };
  }

  const targetMode: DoubanAuthMode = overrideInput?.authMode ?? existing.authMode;
  const candidateCookie =
    targetMode === "public_uid"
      ? undefined
      : (overrideInput?.cookie?.trim() || existing.cookie || undefined);
  const candidateUid = overrideInput?.uid?.trim() || existing.uid || undefined;

  const client = new DoubanClient();
  const result = await client.testConnection({
    ...(candidateCookie !== undefined ? { cookie: candidateCookie } : {}),
    ...(candidateUid !== undefined ? { uid: candidateUid } : {}),
  });

  return {
    ...result,
    message: redactDoubanSecrets(result.message),
  };
}

/** 发起豆瓣 App 扫码登录，生成仅绑定当前账号的服务端不透明会话 token。 */
export async function beginDoubanQrLoginForAccount(
  accountId: string,
): Promise<DoubanQrLoginBeginResult> {
  const validAccountId = assertValidAccountId(accountId);
  const client = new DoubanClient();
  const qr = await client.beginQrLogin();

  const sessions = getQrSessionMap();
  const sessionToken = randomBytes(24).toString("hex");
  const now = Date.now();
  const expiresAtMs = now + QR_SESSION_TTL_MS;

  sessions.set(sessionToken, {
    accountId: validAccountId,
    doubanToken: qr.token,
    createdAt: now,
    expiresAt: expiresAtMs,
  });

  return {
    token: sessionToken,
    qrUrl: qr.qrUrl,
    qrcodeUrl: qr.qrUrl,
    ...(qr.qrImageUrl !== undefined ? { qrImageUrl: qr.qrImageUrl } : {}),
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

/**
 * 轮询豆瓣 App 扫码状态：
 * - 校验 token 归属 `entry.accountId === accountId` 与有效期；
 * - 扫码确认成功后仅在服务端将 Cookie/UID/昵称写入配置并清除失效冷却标志，绝不向调用方回传明文 Cookie。
 */
export async function pollDoubanQrLoginForAccount(
  accountId: string,
  token: string,
): Promise<DoubanQrLoginPollViewResult> {
  const validAccountId = assertValidAccountId(accountId);
  const cleanToken = token.trim();
  if (!cleanToken) {
    return { status: "error", message: "缺少二维码会话标识。" };
  }

  const sessions = getQrSessionMap();
  const entry = sessions.get(cleanToken);
  if (!entry || entry.expiresAt <= Date.now()) {
    sessions.delete(cleanToken);
    return { status: "expired", message: "二维码会话已失效或已过期，请刷新重试。" };
  }
  if (entry.accountId !== validAccountId) {
    return { status: "error", message: "无权访问该扫码登录会话。" };
  }

  const client = new DoubanClient();
  const poll = await client.pollQrLogin(entry.doubanToken);

  if (poll.status === "expired") {
    sessions.delete(cleanToken);
    return { status: "expired", message: redactDoubanSecrets(poll.message) };
  }

  if (poll.status === "waiting" || poll.status === "scanned") {
    return { status: poll.status, message: redactDoubanSecrets(poll.message) };
  }

  if (poll.status === "confirmed" && poll.cookie) {
    const existing = await readDoubanWishConfig(validAccountId);
    const parsedCookie = parseDoubanCookie(poll.cookie);
    const merged = mergeDoubanConfigInput(existing, {
      authMode: "cookie",
      cookie: poll.cookie,
      ...(poll.uid ?? parsedCookie.uid ? { uid: poll.uid ?? parsedCookie.uid } : {}),
      ...(poll.nickname ? { nickname: poll.nickname } : {}),
    });
    const nextConfig: DoubanWishConfig = {
      ...merged,
      cooldownUntil: null,
      lastStatus: "idle",
      lastMessage: "豆瓣扫码登录成功",
    };
    await writeDoubanWishConfig(validAccountId, nextConfig);
    sessions.delete(cleanToken);

    return {
      status: "confirmed",
      message: "豆瓣扫码登录成功",
      config: toRuntimeView(nextConfig),
    };
  }

  return {
    status: "error",
    message: redactDoubanSecrets(poll.message),
  };
}

/** 为指定账号执行豆瓣「想看」全链路同步（三级 TMDB 匹配 + 6 表查重 + 自动入队/预定 + 通知推送）。 */
export async function syncDoubanWishForAccount(
  accountId: string,
  opts?: {
    trigger?: "manual" | "worker" | "assistant";
    ignoreCooldown?: boolean;
  },
): Promise<DoubanSyncRunReport> {
  const validAccountId = assertValidAccountId(accountId);
  const trigger = opts?.trigger ?? "manual";
  const store = getDoubanSyncStore();
  await store.ensureSchema();

  const startedAt = new Date().toISOString();
  const emptySummary: DoubanSyncRunReport["summary"] = {
    scanned: 0,
    queued: 0,
    reserved: 0,
    alreadyInLibrary: 0,
    unmatched: 0,
    failed: 0,
    stoppedByConsecutiveHits: false,
  };

  const config = await readDoubanWishConfig(validAccountId);
  if (!config.cookie?.trim() && !config.uid.trim()) {
    const finishedAt = new Date().toISOString();
    const message = "尚未配置豆瓣登录 Cookie 或公开 UID，无法执行同步。";
    await writeDoubanWishConfig(validAccountId, {
      ...config,
      lastSyncedAt: finishedAt,
      lastStatus: "error",
      lastMessage: message,
    });
    return {
      accountId: validAccountId,
      trigger,
      status: "error",
      message,
      cooldownUntil: null,
      summary: emptySummary,
      queuedTitles: [],
      reservedTitles: [],
      unmatchedTitles: [],
      startedAt,
      finishedAt,
    };
  }

  const workspace = await resolveQueueStorage(validAccountId, config.targetStorageId);
  if (workspace.unknown || workspace.frozen || !workspace.id) {
    const finishedAt = new Date().toISOString();
    const message = workspace.unknown
      ? "豆瓣同步目标网盘不可用（未找到或暂时无法访问），请检查网盘设置。"
      : workspace.frozen
        ? frozenDriveMessage(workspace.provider, "获取")
        : "当前账号尚未绑定可用网盘，请先绑定网盘后再同步豆瓣想看。";
    await writeDoubanWishConfig(validAccountId, {
      ...config,
      lastSyncedAt: finishedAt,
      lastStatus: "error",
      lastMessage: message,
    });
    return {
      accountId: validAccountId,
      trigger,
      status: "error",
      message,
      cooldownUntil: null,
      summary: emptySummary,
      queuedTitles: [],
      reservedTitles: [],
      unmatchedTitles: [],
      startedAt,
      finishedAt,
    };
  }

  const repository = getWorkflowRepository();
  const scopedSettings = getAccountScopedSettings(validAccountId, repository);
  const tmdbAccesses = await getTmdbAccesses(scopedSettings);
  const metadataProvider = createTmdbMetadataProvider(tmdbAccesses);
  const searchProvider = createTmdbSearchProvider(tmdbAccesses);
  const aiDisambiguator = await resolveOptionalAiDisambiguator(scopedSettings);
  const targetStorageId = workspace.id;

  const ports: DoubanSyncServicePorts = {
    client: new DoubanClient(),
    store,
    metadataProvider,
    searchProvider,
    ...(aiDisambiguator !== undefined ? { disambiguateWithAi: aiDisambiguator } : {}),
    prepareMovie: (tmdbId) =>
      prepareMovieTarget({
        tmdbId,
        qualityPreference: "4K",
        metadataProvider,
      }),
    prepareTvSeason: (tmdbId, seasonNumber) =>
      prepareTrackingTarget({
        tmdbId,
        mediaType: "tv",
        seasonNumber,
        qualityPreference: "4K",
        storageDirectoryId: "",
        metadataProvider,
      }),
    queueMovie: ({ title, keyword }) =>
      queueMovieAcquisition({
        title,
        keyword,
        repository,
        accountId: validAccountId,
        connectedStorageId: targetStorageId,
      }),
    reserveMovie: ({ title }) =>
      reserveMovie({
        title,
        repository,
        accountId: validAccountId,
        connectedStorageId: targetStorageId,
      }),
    queueTvSeason: ({ title, season, keyword }) =>
      queueTrackingInitialization({
        title,
        season,
        keyword,
        repository,
        accountId: validAccountId,
        connectedStorageId: targetStorageId,
      }),
    onAuthOrBlocked: async (event) => {
      const latest = await readDoubanWishConfig(validAccountId);
      const nextStatus = event.statusCode === 403 ? "auth_expired" : "blocked";
      const safeMessage = redactDoubanSecrets(event.message);
      await writeDoubanWishConfig(validAccountId, {
        ...latest,
        lastSyncedAt: new Date().toISOString(),
        lastStatus: nextStatus,
        lastMessage: safeMessage,
        cooldownUntil: event.cooldownUntil,
      });

      const cooldownBucket = event.cooldownUntil.slice(0, 13);
      const notification: NotificationEvent = {
        id: `douban_blocked_${validAccountId}_${event.statusCode}_${cooldownBucket}`,
        workflowRunId: `douban_wish_${validAccountId}`,
        kind: event.statusCode === 403 ? "douban_auth_expired" : "douban_rate_limited",
        title: event.statusCode === 403 ? "豆瓣登录态已失效" : "豆瓣抓取触发风控冷却",
        body: `${safeMessage}；已暂停同步并进入冷却（截止 ${event.cooldownUntil}），请前往「设置 → 巡检与通知」更新凭证或稍后重试。`,
        createdAt: new Date().toISOString(),
        trigger: trigger === "worker" ? "scheduled" : "user",
        accountId: validAccountId,
        connectedStorageId: targetStorageId,
      };
      await dispatchStandaloneDoubanNotification({
        accountId: validAccountId,
        connectedStorageId: targetStorageId,
        notification,
      });
    },
    onSyncCompleted: async (report) => {
      const latest = await readDoubanWishConfig(validAccountId);
      await writeDoubanWishConfig(validAccountId, {
        ...latest,
        lastSyncedAt: report.finishedAt,
        lastStatus: "ok",
        lastMessage: redactDoubanSecrets(report.message),
        cooldownUntil: null,
        lastSummary: report.summary,
      });

      const totalAdded = report.summary.queued + report.summary.reserved;
      if (totalAdded > 0) {
        const previewTitles = [...report.queuedTitles, ...report.reservedTitles].slice(0, 5);
        const suffix =
          totalAdded > previewTitles.length
            ? `等共 ${totalAdded} 部`
            : `（共 ${totalAdded} 部）`;
        const parts = [`新增入队/预定：${previewTitles.join("、")}${suffix}`];
        if (report.summary.alreadyInLibrary > 0) {
          parts.push(`库内跳过 ${report.summary.alreadyInLibrary} 部`);
        }
        if (report.summary.unmatched > 0) {
          parts.push(`待手动绑定 ${report.summary.unmatched} 部`);
        }
        const notification: NotificationEvent = {
          id: `douban_synced_${validAccountId}_${randomUUID()}`,
          workflowRunId: `douban_wish_${validAccountId}`,
          kind: "douban_wish_synced",
          title: "豆瓣「想看」已自动入队",
          body: parts.join("；"),
          createdAt: report.finishedAt,
          trigger: trigger === "worker" ? "scheduled" : "user",
          accountId: validAccountId,
          connectedStorageId: targetStorageId,
        };
        await dispatchStandaloneDoubanNotification({
          accountId: validAccountId,
          connectedStorageId: targetStorageId,
          notification,
        });
      }
    },
  };

  const report = await runDoubanWishSync({
    accountId: validAccountId,
    config,
    ports,
    trigger,
    ...(opts?.ignoreCooldown !== undefined ? { ignoreCooldown: opts.ignoreCooldown } : {}),
  });

  if (report.status === "error") {
    const latest = await readDoubanWishConfig(validAccountId);
    await writeDoubanWishConfig(validAccountId, {
      ...latest,
      lastSyncedAt: report.finishedAt,
      lastStatus: "error",
      lastMessage: redactDoubanSecrets(report.message),
    });
  }

  return report;
}

/** 查询指定账号的豆瓣同步历史与 `unmatched` 待绑定列表。 */
export async function listDoubanSyncItemsForAccount(
  accountId: string,
  opts?: { status?: DoubanWishSyncStatus; limit?: number },
): Promise<DoubanWishSyncItemRecord[]> {
  const validAccountId = assertValidAccountId(accountId);
  const store = getDoubanSyncStore();
  await store.ensureSchema();
  return store.listSyncItems(validAccountId, opts);
}

/**
 * 手动绑定未匹配条目至指定 TMDB 作品与季号：
 * 1. 更新 `douban_tmdb_map` 为高置信度手动映射；
 * 2. 执行账号级全网盘 6 表查重；
 * 3. 若库内缺失则按配置的目标网盘立即投递电影获取/预定或剧集单季追踪，并回写同步记录。
 */
export async function bindDoubanUnmatchedItemForAccount(
  accountId: string,
  input: {
    doubanId: string;
    tmdbId: number;
    mediaType: "movie" | "tv";
    seasonNumber?: number | null;
  },
): Promise<DoubanBindUnmatchedResult> {
  const validAccountId = assertValidAccountId(accountId);
  const cleanDoubanId = input.doubanId.trim();
  if (!cleanDoubanId) {
    throw new Error("豆瓣条目 ID 不能为空。");
  }
  if (!Number.isInteger(input.tmdbId) || input.tmdbId <= 0) {
    throw new Error("请提供有效的正整数 TMDB ID。");
  }
  if (input.mediaType !== "movie" && input.mediaType !== "tv") {
    throw new Error("媒体类型仅支持 movie 或 tv。");
  }

  const seasonNumber =
    input.mediaType === "tv"
      ? input.seasonNumber !== undefined &&
        input.seasonNumber !== null &&
        Number.isInteger(input.seasonNumber) &&
        input.seasonNumber > 0
        ? input.seasonNumber
        : 1
      : null;

  const store = getDoubanSyncStore();
  await store.ensureSchema();
  const existingItem = await store.getSyncItem(validAccountId, cleanDoubanId);

  const repository = getWorkflowRepository();
  const scopedSettings = getAccountScopedSettings(validAccountId, repository);
  const metadataProvider = createTmdbMetadataProvider(await getTmdbAccesses(scopedSettings));
  const nowIso = new Date().toISOString();

  let resolvedTitle = existingItem?.title ?? `TMDB ${input.tmdbId}`;
  let resolvedYear = existingItem?.year ?? null;
  let preparedMovie: Awaited<ReturnType<typeof prepareMovieTarget>> | null = null;
  let preparedTv: Awaited<ReturnType<typeof prepareTrackingTarget>> | null = null;

  if (input.mediaType === "movie") {
    preparedMovie = await prepareMovieTarget({
      tmdbId: input.tmdbId,
      qualityPreference: "4K",
      metadataProvider,
    });
    resolvedTitle = preparedMovie.title.title;
    resolvedYear = preparedMovie.title.year || resolvedYear;
  } else {
    preparedTv = await prepareTrackingTarget({
      tmdbId: input.tmdbId,
      mediaType: "tv",
      seasonNumber: seasonNumber ?? 1,
      qualityPreference: "4K",
      storageDirectoryId: "",
      metadataProvider,
    });
    resolvedTitle = preparedTv.title.title;
    resolvedYear = preparedTv.title.year || resolvedYear;
  }

  await store.upsertTmdbMap({
    doubanId: cleanDoubanId,
    imdbId: null,
    mediaType: input.mediaType,
    tmdbId: input.tmdbId,
    seasonNumber,
    title: resolvedTitle,
    year: resolvedYear,
    confidence: "manual",
    updatedAt: nowIso,
  });

  const presence = await store.checkLibraryPresence({
    accountId: validAccountId,
    mediaType: input.mediaType,
    tmdbId: input.tmdbId,
    seasonNumber,
    doubanId: cleanDoubanId,
  });

  if (presence.exists) {
    const item: DoubanWishSyncItemRecord = {
      accountId: validAccountId,
      doubanId: cleanDoubanId,
      title: existingItem?.title ?? resolvedTitle,
      year: resolvedYear,
      mediaType: input.mediaType,
      tmdbId: input.tmdbId,
      seasonNumber,
      status: "already_in_library",
      workflowRunId: null,
      note: `手动绑定成功，库内已存在（命中：${presence.matchedBy.join("、")}）`,
      wishedAt: existingItem?.wishedAt ?? null,
      syncedAt: nowIso,
    };
    await store.upsertSyncItem(item);
    return {
      status: "already_in_library",
      item,
      workflowRunId: null,
      message: item.note ?? "库内已存在该作品",
    };
  }

  const config = await readDoubanWishConfig(validAccountId);
  const workspace = await resolveQueueStorage(validAccountId, config.targetStorageId);
  if (workspace.unknown) {
    throw new Error("目标网盘工作区不可用（未找到或暂时无法访问），请检查网盘配置。");
  }
  if (workspace.frozen) {
    throw new Error(frozenDriveMessage(workspace.provider, "获取"));
  }
  if (!workspace.id) {
    throw new Error("当前账号尚未绑定可用网盘，无法自动入队，请先绑定网盘。");
  }

  if (input.mediaType === "movie" && preparedMovie) {
    if (isMovieUnreleased(preparedMovie.title.releaseDate, nowIso)) {
      const reserveRes = await reserveMovie({
        title: preparedMovie.title,
        repository,
        accountId: validAccountId,
        connectedStorageId: workspace.id,
      });
      const status = reserveRes.status === "reserved" ? "reserved" : "already_in_library";
      const note =
        reserveRes.status === "reserved"
          ? `手动绑定并预定未上映电影（上映日：${preparedMovie.title.releaseDate ?? "待定"}）`
          : `手动绑定成功，电影已在追踪或获取队列中（${reserveRes.status}）`;
      const item: DoubanWishSyncItemRecord = {
        accountId: validAccountId,
        doubanId: cleanDoubanId,
        title: existingItem?.title ?? resolvedTitle,
        year: resolvedYear,
        mediaType: "movie",
        tmdbId: input.tmdbId,
        seasonNumber: null,
        status,
        workflowRunId: reserveRes.workflowRunId,
        note,
        wishedAt: existingItem?.wishedAt ?? null,
        syncedAt: nowIso,
      };
      await store.upsertSyncItem(item);
      return { status, item, workflowRunId: reserveRes.workflowRunId, message: note };
    }

    const queueRes = await queueMovieAcquisition({
      title: preparedMovie.title,
      keyword: preparedMovie.keyword,
      repository,
      accountId: validAccountId,
      connectedStorageId: workspace.id,
    });
    const status = queueRes.status === "queued" ? "queued" : "already_in_library";
    const note =
      queueRes.status === "queued"
        ? "手动绑定成功并已入队获取电影"
        : `手动绑定成功，电影已在追踪或获取队列中（${queueRes.status}）`;
    const item: DoubanWishSyncItemRecord = {
      accountId: validAccountId,
      doubanId: cleanDoubanId,
      title: existingItem?.title ?? resolvedTitle,
      year: resolvedYear,
      mediaType: "movie",
      tmdbId: input.tmdbId,
      seasonNumber: null,
      status,
      workflowRunId: queueRes.workflowRunId,
      note,
      wishedAt: existingItem?.wishedAt ?? null,
      syncedAt: nowIso,
    };
    await store.upsertSyncItem(item);
    return { status, item, workflowRunId: queueRes.workflowRunId, message: note };
  }

  if (!preparedTv) {
    throw new Error("未能加载剧集 TMDB 元数据。");
  }
  const targetSeason = seasonNumber ?? 1;
  const trackRes = await queueTrackingInitialization({
    title: preparedTv.title,
    season: preparedTv.season,
    keyword: preparedTv.keyword,
    repository,
    accountId: validAccountId,
    connectedStorageId: workspace.id,
  });
  const status = trackRes.status === "queued" ? "queued" : "already_in_library";
  const note =
    trackRes.status === "queued"
      ? `手动绑定成功并已入队追更第 ${targetSeason} 季`
      : `手动绑定成功，剧集第 ${targetSeason} 季已在追踪或获取队列中（${trackRes.status}）`;
  const item: DoubanWishSyncItemRecord = {
    accountId: validAccountId,
    doubanId: cleanDoubanId,
    title: existingItem?.title ?? resolvedTitle,
    year: resolvedYear,
    mediaType: "tv",
    tmdbId: input.tmdbId,
    seasonNumber: targetSeason,
    status,
    workflowRunId: trackRes.workflowRunId,
    note,
    wishedAt: existingItem?.wishedAt ?? null,
    syncedAt: nowIso,
  };
  await store.upsertSyncItem(item);
  return { status, item, workflowRunId: trackRes.workflowRunId, message: note };
}

/** 重置单条豆瓣同步记录，使其可在下次同步时重新解析与查重入队。 */
export async function resetDoubanSyncItemForAccount(
  accountId: string,
  doubanId: string,
): Promise<boolean> {
  const validAccountId = assertValidAccountId(accountId);
  const cleanDoubanId = doubanId.trim();
  if (!cleanDoubanId) {
    return false;
  }
  const store = getDoubanSyncStore();
  await store.ensureSchema();
  return store.resetSyncItem(validAccountId, cleanDoubanId);
}

/** 枚举所有已开启豆瓣「想看」自动同步且具备抓取凭证或公开 UID 的账号 ID。 */
export async function listEnabledDoubanAccounts(): Promise<string[]> {
  const repository = getWorkflowRepository();
  const accounts = await repository.listAccounts();
  const candidateIds = new Set<string>([
    DEFAULT_ACCOUNT_ID,
    ...accounts.map((account) => account.id),
  ]);

  const enabledAccounts: string[] = [];
  for (const accountId of candidateIds) {
    try {
      const config = await readDoubanWishConfig(accountId);
      const hasCredential = Boolean(config.cookie?.trim()) || Boolean(config.uid.trim());
      if (config.enabled && hasCredential) {
        enabledAccounts.push(accountId);
      }
    } catch (error) {
      console.error(
        `[douban-runtime] 读取账号 ${accountId} 豆瓣配置失败：${redactDoubanSecrets(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }
  return enabledAccounts;
}
