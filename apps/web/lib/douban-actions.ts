"use server";

import { revalidatePath } from "next/cache";
import QRCode from "qrcode";
import {
  isMaskedDoubanCookieInput,
  redactDoubanSecrets,
  type DoubanAuthMode,
  type DoubanConnectionTestResult,
  type DoubanSyncRunReport,
  type DoubanWishConfigPatch,
  type DoubanWishSyncItemRecord,
  type DoubanWishSyncStatus,
} from "@media-track/workflow/douban";
import { assertNotDemo } from "./demo-mode";
import {
  beginDoubanQrLoginForAccount,
  bindDoubanUnmatchedItemForAccount,
  getDoubanWishConfigView,
  listDoubanSyncItemsForAccount,
  pollDoubanQrLoginForAccount,
  resetDoubanSyncItemForAccount,
  saveDoubanWishConfigForAccount,
  syncDoubanWishForAccount,
  testDoubanConnectionForAccount,
  type DoubanBindUnmatchedResult,
  type DoubanQrLoginBeginResult,
  type DoubanQrLoginPollViewResult,
  type DoubanWishConfigRuntimeView,
} from "./douban-runtime";
import { requireAuthenticatedAccountId } from "./workflow-runtime";

// 禁止在 "use server" 模块中再导出类型：Next.js 16 Turbopack 会将无来源的
// export type { ... } 编入 ensureServerEntryExports 运行时数组，导致加载动作块时报 ReferenceError。
// 外部类型统一从 ./douban-types 导入。

const VALID_SYNC_STATUSES: ReadonlySet<DoubanWishSyncStatus> = new Set([
  "queued",
  "reserved",
  "already_in_library",
  "unmatched",
  "failed",
  "skipped",
]);

function isValidSyncStatus(value: unknown): value is DoubanWishSyncStatus {
  return typeof value === "string" && VALID_SYNC_STATUSES.has(value as DoubanWishSyncStatus);
}

function sanitizeDoubanActionError(error: unknown, rawSecret?: string): string {
  let message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : String(error);

  const secret = rawSecret?.trim();
  if (secret && secret.length >= 4 && !isMaskedDoubanCookieInput(secret)) {
    message = message.split(secret).join("[已脱敏]");
  }

  return redactDoubanSecrets(message).slice(0, 300) || "操作失败，请稍后重试。";
}

function safeRevalidateSettings(): void {
  try {
    revalidatePath("/settings");
  } catch {
    // 非 Next 请求上下文（如单元测试）忽略缓存刷新异常
  }
}

function normalizeSyncItemsQueryInput(input?: {
  status?: DoubanWishSyncStatus;
  limit?: number;
}):
  | {
      ok: true;
      query?: { status?: DoubanWishSyncStatus; limit?: number };
    }
  | { ok: false; message: string } {
  if (input === undefined) {
    return { ok: true };
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, message: "同步记录查询参数格式无效。" };
  }
  if (input.status !== undefined && !isValidSyncStatus(input.status)) {
    return { ok: false, message: "无效的同步记录状态筛选条件。" };
  }
  if (input.limit !== undefined) {
    if (
      typeof input.limit !== "number" ||
      !Number.isInteger(input.limit) ||
      input.limit <= 0
    ) {
      return { ok: false, message: "同步记录查询条数必须为正整数。" };
    }
  }
  const clampedLimit = input.limit !== undefined ? Math.min(500, input.limit) : undefined;
  return {
    ok: true,
    query: {
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(clampedLimit !== undefined ? { limit: clampedLimit } : {}),
    },
  };
}

/** 读取当前账号的豆瓣同步脱敏配置与近期同步记录。 */
export async function getDoubanWishStateAction(input?: {
  status?: DoubanWishSyncStatus;
  limit?: number;
}): Promise<{
  success: boolean;
  message: string;
  config?: DoubanWishConfigRuntimeView;
  items?: DoubanWishSyncItemRecord[];
}> {
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();
    const validated = normalizeSyncItemsQueryInput(input);
    if (!validated.ok) {
      return { success: false, message: validated.message };
    }
    const [config, items] = await Promise.all([
      getDoubanWishConfigView(accountId),
      listDoubanSyncItemsForAccount(accountId, validated.query),
    ]);
    return {
      success: true,
      message: "已加载豆瓣同步配置与记录。",
      config,
      items,
    };
  } catch (error) {
    return { success: false, message: sanitizeDoubanActionError(error) };
  }
}

/** 保存当前账号的豆瓣「想看」同步配置，严格拒绝脱敏占位符覆盖真实 Cookie。 */
export async function saveDoubanWishConfigAction(
  input: DoubanWishConfigPatch,
): Promise<{
  success: boolean;
  message: string;
  config?: DoubanWishConfigRuntimeView;
}> {
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();

    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { success: false, message: "配置参数格式无效。" };
    }
    if (input.cookie !== undefined && isMaskedDoubanCookieInput(input.cookie)) {
      return {
        success: false,
        message: "检测到脱敏占位符，已取消保存；如需更换凭证请粘贴完整 Cookie，或留空保留原凭证。",
      };
    }
    if (
      input.authMode !== undefined &&
      input.authMode !== "cookie" &&
      input.authMode !== "public_uid"
    ) {
      return { success: false, message: "无效的豆瓣接入方式，仅支持 Cookie 或公开 UID。" };
    }
    if (
      input.firstSyncLimit !== undefined &&
      (!Number.isInteger(input.firstSyncLimit) || input.firstSyncLimit <= 0)
    ) {
      return { success: false, message: "首次全量同步上限必须为正整数（建议 10～2000）。" };
    }
    if (
      input.syncIntervalHours !== undefined &&
      (!Number.isInteger(input.syncIntervalHours) || input.syncIntervalHours <= 0)
    ) {
      return { success: false, message: "同步间隔小时数必须为正整数（建议 1～168）。" };
    }

    const { targetStorageId: _legacyTargetStorageId, ...sanitizedPatch } = input;
    void _legacyTargetStorageId;
    const config = await saveDoubanWishConfigForAccount(accountId, sanitizedPatch);
    safeRevalidateSettings();
    return {
      success: true,
      message: input.clearCookie ? "已清除豆瓣 Cookie 凭证并保存配置。" : "豆瓣同步配置已保存。",
      config,
    };
  } catch (error) {
    return {
      success: false,
      message: sanitizeDoubanActionError(error, input?.cookie),
    };
  }
}

/** 测试当前账号的豆瓣连接可用性（支持临时传入未保存的表单参数）。 */
export async function testDoubanConnectionAction(input?: {
  cookie?: string;
  uid?: string;
  authMode?: DoubanAuthMode;
}): Promise<{
  success: boolean;
  message: string;
  result?: DoubanConnectionTestResult;
}> {
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();

    if (input !== undefined && (!input || typeof input !== "object" || Array.isArray(input))) {
      return { success: false, message: "连接测试参数格式无效。" };
    }
    if (
      input?.authMode !== undefined &&
      input.authMode !== "cookie" &&
      input.authMode !== "public_uid"
    ) {
      return { success: false, message: "接入模式无效。" };
    }
    if (input?.cookie !== undefined && isMaskedDoubanCookieInput(input.cookie)) {
      return {
        success: false,
        message: "请勿使用脱敏占位符测试连接，请留空沿用已保存凭证或粘贴完整 Cookie。",
      };
    }

    const result = await testDoubanConnectionForAccount(accountId, input);
    const safeMessage = redactDoubanSecrets(result.message).slice(0, 300);
    return {
      success: result.ok,
      message: safeMessage,
      result: {
        ...result,
        message: safeMessage,
      },
    };
  } catch (error) {
    return {
      success: false,
      message: sanitizeDoubanActionError(error, input?.cookie),
    };
  }
}

/** 发起豆瓣 App 扫码登录并生成本地 DataURL 二维码图片。 */
export async function beginDoubanQrLoginAction(): Promise<{
  success: boolean;
  message: string;
  token?: string;
  qrUrl?: string;
  qrcodeDataUrl?: string;
  expiresAt?: string;
}> {
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();
    const qr = await beginDoubanQrLoginForAccount(accountId);

    let qrcodeDataUrl = "";
    try {
      qrcodeDataUrl = (await QRCode.toDataURL(qr.qrUrl)).trim();
    } catch {
      qrcodeDataUrl = (qr.qrImageUrl ?? "").trim();
    }

    if (!qrcodeDataUrl) {
      qrcodeDataUrl = (qr.qrImageUrl ?? "").trim();
    }

    if (!qrcodeDataUrl) {
      return {
        success: false,
        message: "生成豆瓣登录二维码失败，请稍后重试或改用手动粘贴 Cookie。",
      };
    }

    return {
      success: true,
      message: "请使用豆瓣 App 扫描二维码完成登录。",
      token: qr.token,
      qrUrl: qr.qrUrl,
      qrcodeDataUrl,
      expiresAt: qr.expiresAt,
    };
  } catch (error) {
    return { success: false, message: sanitizeDoubanActionError(error) };
  }
}

/** 轮询豆瓣 App 扫码登录状态；确认成功后在服务端保存凭证并刷新设置页缓存。 */
export async function pollDoubanQrLoginAction(token: string): Promise<{
  success: boolean;
  status: DoubanQrLoginPollViewResult["status"];
  message: string;
  config?: DoubanWishConfigRuntimeView;
}> {
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();
    const cleanToken = typeof token === "string" ? token.trim() : "";
    if (!cleanToken) {
      return {
        success: false,
        status: "error",
        message: "缺少二维码会话标识，请重新生成二维码。",
      };
    }

    const result = await pollDoubanQrLoginForAccount(accountId, cleanToken);
    const safeMessage = redactDoubanSecrets(result.message).slice(0, 300);
    if (result.status === "confirmed") {
      safeRevalidateSettings();
    }

    return {
      success: result.status !== "error",
      status: result.status,
      message: safeMessage,
      ...(result.config !== undefined ? { config: result.config } : {}),
    };
  } catch (error) {
    return {
      success: false,
      status: "error",
      message: sanitizeDoubanActionError(error),
    };
  }
}

/** 立即触发当前账号的豆瓣「想看」同步，并返回最新配置与同步记录。 */
export async function syncDoubanWishNowAction(opts?: {
  ignoreCooldown?: boolean;
}): Promise<{
  success: boolean;
  message: string;
  report?: DoubanSyncRunReport;
  config?: DoubanWishConfigRuntimeView;
  items?: DoubanWishSyncItemRecord[];
}> {
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();
    const report = await syncDoubanWishForAccount(accountId, {
      trigger: "manual",
      ...(opts?.ignoreCooldown !== undefined ? { ignoreCooldown: opts.ignoreCooldown } : {}),
    });

    const [config, items] = await Promise.all([
      getDoubanWishConfigView(accountId),
      listDoubanSyncItemsForAccount(accountId, { limit: 100 }),
    ]);

    safeRevalidateSettings();
    const safeMessage = redactDoubanSecrets(report.message).slice(0, 300);
    return {
      success: report.status === "ok",
      message: safeMessage,
      report: {
        ...report,
        message: safeMessage,
      },
      config,
      items,
    };
  } catch (error) {
    return { success: false, message: sanitizeDoubanActionError(error) };
  }
}

/** 查询当前账号的豆瓣同步记录列表（支持按状态筛选）。 */
export async function listDoubanSyncItemsAction(input?: {
  status?: DoubanWishSyncStatus;
  limit?: number;
}): Promise<{
  success: boolean;
  message: string;
  items?: DoubanWishSyncItemRecord[];
}> {
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();
    const validated = normalizeSyncItemsQueryInput(input);
    if (!validated.ok) {
      return { success: false, message: validated.message };
    }
    const items = await listDoubanSyncItemsForAccount(accountId, validated.query);
    return {
      success: true,
      message: `已获取 ${items.length} 条同步记录。`,
      items,
    };
  } catch (error) {
    return { success: false, message: sanitizeDoubanActionError(error) };
  }
}

/** 手动将未匹配条目绑定到指定 TMDB 作品与季号，并立即查重与入队/预定。 */
export async function bindDoubanUnmatchedAction(input: {
  doubanId: string;
  tmdbId: number;
  mediaType: "movie" | "tv";
  seasonNumber?: number | null;
}): Promise<{
  success: boolean;
  message: string;
  result?: DoubanBindUnmatchedResult;
  items?: DoubanWishSyncItemRecord[];
}> {
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();

    const cleanDoubanId = typeof input?.doubanId === "string" ? input.doubanId.trim() : "";
    if (!cleanDoubanId) {
      return { success: false, message: "豆瓣条目 ID 不能为空。" };
    }
    if (!Number.isInteger(input?.tmdbId) || input.tmdbId <= 0) {
      return { success: false, message: "请输入有效的正整数 TMDB ID。" };
    }
    if (input?.mediaType !== "movie" && input?.mediaType !== "tv") {
      return { success: false, message: "媒体类型仅支持电影（movie）或剧集（tv）。" };
    }
    if (
      input.mediaType === "tv" &&
      input.seasonNumber !== undefined &&
      input.seasonNumber !== null &&
      (!Number.isInteger(input.seasonNumber) || input.seasonNumber <= 0)
    ) {
      return { success: false, message: "剧集季号必须为正整数。" };
    }

    const result = await bindDoubanUnmatchedItemForAccount(accountId, {
      doubanId: cleanDoubanId,
      tmdbId: input.tmdbId,
      mediaType: input.mediaType,
      ...(input.mediaType === "tv"
        ? { seasonNumber: input.seasonNumber ?? 1 }
        : { seasonNumber: null }),
    });

    const items = await listDoubanSyncItemsForAccount(accountId, { limit: 100 });
    safeRevalidateSettings();

    const safeMessage = redactDoubanSecrets(result.message).slice(0, 300);
    return {
      success: true,
      message: safeMessage,
      result: {
        ...result,
        message: safeMessage,
      },
      items,
    };
  } catch (error) {
    return { success: false, message: sanitizeDoubanActionError(error) };
  }
}

/** 重置单条豆瓣同步记录，使其在下次同步时重新匹配并查重入队。 */
export async function resetDoubanSyncItemAction(doubanId: string): Promise<{
  success: boolean;
  removed?: boolean;
  message: string;
  items?: DoubanWishSyncItemRecord[];
}> {
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();
    const cleanDoubanId = typeof doubanId === "string" ? doubanId.trim() : "";
    if (!cleanDoubanId) {
      return { success: false, message: "豆瓣条目 ID 不能为空。" };
    }

    const removed = await resetDoubanSyncItemForAccount(accountId, cleanDoubanId);
    const items = await listDoubanSyncItemsForAccount(accountId, { limit: 100 });
    safeRevalidateSettings();

    return {
      success: removed,
      removed,
      message: removed
        ? "已重置该条同步记录，下次同步时将重新匹配与查重。"
        : "未找到对应的豆瓣同步记录，可能已被清理。",
      items,
    };
  } catch (error) {
    return { success: false, message: sanitizeDoubanActionError(error) };
  }
}
