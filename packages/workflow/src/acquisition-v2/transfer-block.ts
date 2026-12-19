import type { TransferAttempt } from "../domain.js";

/**
 * Systemic transfer-block detection. A magnet must be materialized via 115 云下载/
 * 离线下载 (or a quark 转存) — if that is blocked at the ACCOUNT level (quota
 * exhausted, login expired, not-VIP) then EVERY candidate fails for the same
 * reason, even though the resources exist. Reporting that as "no_coverage / 暂未
 * 找到资源" blames the resource for an account problem (别甩锅). This classifier
 * distinguishes "account is blocked" from "these particular links are dead", so the
 * report can say "转存失败:配额不足" (actionable: top up / re-login) instead.
 *
 * Returns the block reason when: NOTHING landed (no succeeded attempt) AND at least
 * one failure carries a SYSTEMIC message (quota / auth / VIP). Dead-link messages
 * (过期/取消/错误的链接/不存在) are NOT systemic — they don't trigger a block.
 */
const DRIVE_HARD_BLOCK_PATTERNS: RegExp[] = [
  /配额|额度|quota/i,
  // Native offline resource failures are candidate-local. Only an explicit
  // cleanup failure is systemic because continuing could allow a late task to
  // land alongside another candidate.
  /PAN123_OFFLINE_CLEANUP_FAILED/,
  /(?:云下载|离线下载).*(?:配额|额度)|(?:配额|额度).*(?:云下载|离线下载)/i,
  /登录|重新登陆|未登录|登陆超时|登录超时/,
  /PAN115_AUTH|AUTH_FAILED|未授权|鉴权/i,
  // Storage full ("网盘容量不足"/"容量已满"): the drive itself is out of space —
  // every further save fails identically. Real scenario: multi-account free-tier
  // drives (123's 15GB 级小号) fill up. Anchored on 不足/已满 so a PER-FILE
  // size-limit error ("单文件容量超过上限") is NOT misread as an account-level
  // block — smaller candidates can still succeed there, iteration must continue.
  /容量不足|容量已满/,
  // Whole-drive rate-limit / risk-control / maintenance signals.
  /风控|限流|访问频繁|操作频繁|频率限制|请求过于频繁|系统维护|维护中|服务暂不可用/,
];

// Single-candidate VIP / upgrade prompts (e.g. a single oversized share requiring
// VIP) must NOT permanently block an otherwise healthy drive in multi-drive mode.
const CANDIDATE_VIP_LIMIT_PATTERNS: RegExp[] = [
  /VIP|会员|升级/i,
];

// Explicit per-file / per-share restriction guards: never treat as whole-drive hard block.
const PER_CANDIDATE_RESTRICTION_RE =
  /(?:单文件|单个文件|该文件|当前文件|单次|当前分享|此分享|该分享).*(?:超限|超过上限|超出限制|需(?:要)?(?:开通|升级)?(?:VIP|会员)|仅限(?:VIP|会员))/i;

const SYSTEMIC_PATTERNS: RegExp[] = [
  ...DRIVE_HARD_BLOCK_PATTERNS,
  ...CANDIDATE_VIP_LIMIT_PATTERNS,
];

/**
 * 判定是否为整盘级硬阻塞（未登录、凭证失效、整盘配额耗尽、整盘容量已满、
 * 整盘风控限流或系统维护）。多盘模式下仅命中此判定时才允许将该盘加入
 * blockedDriveKeys；单链需 VIP/会员升级或单文件超限不会拉黑整块健康盘。
 */
export function isDriveHardBlockMessage(message: string | null | undefined): boolean {
  const normalized = (message ?? "").trim();
  if (normalized.length === 0) {
    return false;
  }
  if (
    PER_CANDIDATE_RESTRICTION_RE.test(normalized) &&
    !/登录|重新登陆|未登录|登陆超时|登录超时|PAN115_AUTH|AUTH_FAILED|未授权|鉴权|容量不足|容量已满|PAN123_OFFLINE_CLEANUP_FAILED|风控|限流|访问频繁|操作频繁|频率限制|请求过于频繁|系统维护|维护中|服务暂不可用/i.test(
      normalized,
    )
  ) {
    return false;
  }
  return DRIVE_HARD_BLOCK_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * Per-message predicate: is this providerMessage a SYSTEMIC account-level block
 * (quota / auth / VIP) rather than an ordinary dead link? The agent stops grinding
 * on a systemic block (every candidate will fail); it iterates to the next on a
 * dead link. Reused by classifyTransferBlock and single-drive sandbox flows.
 */
export function isSystemicTransferBlockMessage(message: string | null | undefined): boolean {
  const normalized = (message ?? "").trim();
  return normalized.length > 0 && SYSTEMIC_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function classifyTransferBlock(
  attempts: TransferAttempt[],
): { reason: string } | null {
  if (attempts.length === 0) {
    return null;
  }
  // Something landed → not a systemic block (the account can transfer).
  if (attempts.some((a) => a.status === "succeeded")) {
    return null;
  }
  for (const attempt of attempts) {
    // Only a genuine FAILED transfer signals a block — a no_target_change (115 has
    // no cached copy / nothing new) can carry an incidental message that must NOT
    // be misread as an account-level block.
    if (attempt.status !== "failed") {
      continue;
    }
    if (isSystemicTransferBlockMessage(attempt.providerMessage)) {
      return { reason: attempt.providerMessage.trim() };
    }
  }
  return null;
}
