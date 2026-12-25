/**
 * Dead-link identity + detection. A "dead link" is a resource (115 share or
 * magnet) we have PROVEN cannot give us the file — so PanSou results matching a
 * dead key are filtered out before the agent ever sees them, and we never burn a
 * transfer on them again. Recording must be CONSERVATIVE: a false positive hides
 * a real resource forever, so we only record on deterministic death signals.
 */

import type { CommunitySourceId } from "../community/types.js";
import { parseGuangYaShareUrl } from "../guangya-client.js";
import { parsePan115ShareUrl } from "../storage-115-executor.js";

export type DeadLinkKind = "pan115" | "magnet" | "guangya" | "community";

/** 社区资源软死链冷却时间（24 小时），防止冷却期内重复扣分试错 */
export const COMMUNITY_DEAD_LINK_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * How long a SOFT (magnet) dead-link is honored before it resurrects (becomes
 * retriable again). A magnet's deadness is time-variable — 115 may cache a new
 * resource later, a dead torrent may regain seeders, or a clean magnet for the
 * same infohash may appear — so we never poison it forever; we just skip it for
 * a while to avoid re-transferring it on every run. 115-share deaths are
 * PERMANENT (that share is gone for good) and ignore this. Tunable.
 */
export const MAGNET_DEAD_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * A longer soft TTL for a magnet 115 could NOT resolve at all — the offline task
 * name came back as the raw infohash (no dn, no metadata, no peers), i.e. a fake
 * or thoroughly-dead torrent. Still soft (never permanent: a real torrent could
 * regain seeders), but skipped much longer so we don't re-transfer obvious junk.
 */
export const UNRESOLVED_MAGNET_DEAD_LINK_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

export interface DeadLink {
  /** Stable identity (115:<sharecode> or magnet:<infohash>) — see deadLinkKey. */
  key: string;
  kind: DeadLinkKind;
  reason: string;
  /** true = never resurrect (115 share is gone); false = soft, expires at expiresAt. */
  permanent: boolean;
  recordedAt: string;
  /** When a soft link becomes retriable again (recordedAt + its TTL). null = permanent. */
  expiresAt: string | null;
}

/** The DB-backed store of known-dead links (a narrow view of WorkflowRepository). */
export interface DeadLinkStore {
  recordDeadLink(input: {
    key: string;
    kind: DeadLinkKind;
    reason: string;
    permanent: boolean;
    /** Soft-link lifetime; defaults to MAGNET_DEAD_LINK_TTL_MS. Ignored if permanent. */
    ttlMs?: number;
    now?: string;
  }): Promise<void>;
  /** The keys to filter out of a search RIGHT NOW: every permanent dead-link plus
   *  every soft one still within its TTL. Expired soft links are omitted (the
   *  resource gets another chance). */
  listDeadLinkKeys(options?: { now?: string }): Promise<string[]>;
}

/** 光鸭 share death, from the EXECUTOR's loud messages (guangya-storage-executor):
 *  dead/cancelled/malformed link, or the share opens but lists nothing. Deliberately
 *  NOT matched: GUANGYA_RESTORE_TIMEOUT (still running), GUANGYA_RESTORE_FAILED (a
 *  task error, not the link), 参数错误 (ambiguous), no-video (the share is alive). */
const GUANGYA_DEATH_MESSAGE = /分享已失效|分享链接错误|分享不存在|GUANGYA_SHARE_EMPTY/;

/** How long a 光鸭 share death is honored. SOFT: an unlistable share (restricted by
 *  its owner, content under review) can become usable again. */
export const GUANGYA_DEAD_LINK_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const MAGNET_BTIH = /btih:([0-9a-fA-F]{40})/;

/**
 * The stable identity for a resource url, used BOTH to record a dead link and to
 * match candidates against the dead set. A 115 share is keyed by its share code
 * (host / password / #fragment are irrelevant); a magnet by its lowercased 40-hex
 * infohash (junk PanSou glues on, e.g. a trailing "2160P", is ignored by the
 * fixed-width match). Returns null for anything we cannot identify — we never key
 * the unknown.
 */
export function deadLinkKey(url: string): { key: string; kind: DeadLinkKind } | null {
  const share = parsePan115ShareUrl(url);
  if (share) {
    return { key: `115:${share.shareCode.toLowerCase()}`, kind: "pan115" };
  }
  const magnet = url.match(MAGNET_BTIH);
  if (magnet) {
    return { key: `magnet:${magnet[1]!.toLowerCase()}`, kind: "magnet" };
  }
  // Same parser the executor transfers with — the whole path segment is the id.
  const guangya = parseGuangYaShareUrl(url);
  if (guangya) {
    return { key: `guangya:${guangya.shareId}`, kind: "guangya" };
  }
  return null;
}

/** The known fail-loud death messages 115 returns for a dead share/magnet. */
const DEATH_MESSAGE = /链接已过期|分享已取消|访问码错误|错误的链接/;

/**
 * Decide whether a finished transfer attempt PROVES the link is dead, returning
 * the reason to record (or null to leave it alone). Conservative on purpose:
 * - any known 115 death message (share OR magnet reject) → dead;
 * - a magnet that returned no_target_change (ok but nothing 秒传-landed) → dead
 *   for us (we never wait on a slow download) — EXCEPT 任务已存在 (errcode 10008),
 *   which is a prior GOOD task, never a dead link;
 * - an unknown/transient "failed" (e.g. a network blip) → NOT recorded, so a real
 *   resource is never poisoned by a one-off error.
 */
export function deadLinkReason(
  attempt: { status: "succeeded" | "failed" | "no_target_change"; providerMessage: string },
  kind: DeadLinkKind,
): string | null {
  if (attempt.status === "succeeded") {
    return null;
  }
  const message = attempt.providerMessage ?? "";
  if (kind === "guangya") {
    return attempt.status === "failed" && GUANGYA_DEATH_MESSAGE.test(message) ? message : null;
  }
  if (kind === "community") {
    return isCommunityShareDeathMessage(attempt, "community") ? message : null;
  }
  if (DEATH_MESSAGE.test(message)) {
    return message;
  }
  if (
    kind === "magnet" &&
    attempt.status === "no_target_change" &&
    // 任务已存在 = a prior GOOD task (errcode 10008); 下载成功 = the executor
    // CONFIRMED a 秒传 whose file listing merely lagged — both are ALIVE, never dead.
    !/任务已存在|下载成功/.test(message)
  ) {
    return message || "magnet did not 秒传 (no target materialized)";
  }
  return null;
}

const VALID_COMMUNITY_SOURCES = new Set<CommunitySourceId>(["hdhive", "juying"]);

/**
 * 构造社区资源的稳定死链键：`community:<source>:<slug>`。
 */
export function communityDeadLinkKey(
  payload: Record<string, unknown> | undefined | null,
): { key: string; kind: "community" } | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const source = payload["communitySource"];
  if (typeof source !== "string" || !VALID_COMMUNITY_SOURCES.has(source as CommunitySourceId)) {
    return null;
  }
  const rawSlug = payload["communitySlug"];
  const slug = typeof rawSlug === "string" ? rawSlug.trim() : "";
  if (!slug) {
    return null;
  }
  return { key: `community:${source}:${slug}`, kind: "community" };
}

/** 严禁误判为社区死链的瞬态/鉴权/风控/跨盘信号 */
const COMMUNITY_NON_DEATH_EXCLUSION =
  /\b401\b|UNAUTHORIZED|NOT_LOGGED_IN|AUTH_FAILED|COOKIE_EXPIRED|SESSION_EXPIRED|NEED_LOGIN|AUTH_EXPIRED|会话失效|登录已过期|请重新登录|账号未登录|InvalidSessionKey|userSessionBO is null|check ip error|\b429\b|RATE_LIMIT|TOO_MANY_REQUESTS|请求频繁|操作频繁|触发风控|风控|RISK_CONTROL|captcha|需要验证码|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|RESTORE_TIMEOUT|POLL_TIMEOUT|network\s*(?:error|timeout)|网络超时|网络异常|连接超时|请求超时|\b502\b|\b503\b|\b504\b|SANDBOX_NO_COMPATIBLE_DRIVE|SANDBOX_DRIVE_OUT_OF_SPACE|空间不足|容量不足|CROSS_DRIVE|WRONG_DRIVE|盘型不匹配|WRITE_SCOPE|PROTECTED_DIR/i;

/** 覆盖全品牌（夸克/UC/天翼/123/115/光鸭/社区接口）的确定性分享失效判据 */
const COMMUNITY_SHARE_DEATH_PATTERN =
  /分享已失效|分享链接已失效|分享链接错误|分享不存在|分享已删除|分享已取消|分享为空|分享已经?过期|链接已过期|链接不存在|链接已失效|错误的链接|提取码错误|访问码错误|提取码不正确|访问码不正确|文件已取消分享|来晚了.*分享|抱歉.*分享.*取消|QUARK_SHARE_INVALID|QUARK_SHARE_NOT_FOUND|UC_SHARE_INVALID|UC_SHARE_NOT_FOUND|TIANYI_SHARE_NOT_FOUND|TIANYI_SHARE_INVALID|PAN123_SHARE_INVALID|PAN123_SHARE_NOT_FOUND|GUANGYA_SHARE_EMPTY|COMMUNITY_RESOURCE_DEAD|COMMUNITY_RESOURCE_NOT_FOUND|\b41027\b|\b41028\b|share empty \/ dead|share has no transferable files/i;

/**
 * 判断一次失败的转存或取链尝试是否证明社区资源对应的分享链接已明确失效。
 * 严格排除网络超时、401 账号掉线、风控、跨盘、系统限流等非链接本身的问题，防止误杀健康资源。
 */
export function isCommunityShareDeathMessage(
  attempt: { status: "succeeded" | "failed" | "no_target_change"; providerMessage: string },
  kind?: DeadLinkKind,
): boolean {
  if (attempt.status === "succeeded") {
    return false;
  }
  const message = attempt.providerMessage ?? "";
  if (!message.trim()) {
    return false;
  }
  if (COMMUNITY_NON_DEATH_EXCLUSION.test(message)) {
    return false;
  }
  if (kind === "pan115" || kind === "magnet" || kind === "guangya") {
    if (deadLinkReason(attempt, kind) !== null) {
      return true;
    }
  }
  if (attempt.status === "no_target_change" && /任务已存在|下载成功/.test(message)) {
    return false;
  }
  return COMMUNITY_SHARE_DEATH_PATTERN.test(message);
}
