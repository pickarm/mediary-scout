import {
  type HdhiveAuthManager,
  type HdhiveFetchFn,
  type HdhiveTokenStore,
} from "../community/hdhive-auth.js";
import { type JuyingFetchFn } from "../community/juying-client.js";
import { type HdhiveConfig, type JuyingConfig } from "../community/types.js";
import {
  executeCheckinProvider,
  type CheckinFetchFn,
  type CheckinProviderResult,
} from "./checkin-providers.js";
import {
  type CheckinStore,
  type ConfirmManualCheckinResult,
} from "./checkin-store.js";
import {
  PAN115_CHECKIN_RISK_REASON,
  formatDateKeyInTimeZone,
  isCheckinSuccessStatus,
  normalizeCheckinTimeZone,
  type CheckinChannelId,
  type CheckinLogRecord,
  type CheckinStatus,
  type CheckinTriggerSource,
  type QuarkCheckinParams,
} from "./types.js";

export interface ExecuteChannelCheckinInput {
  store: CheckinStore;
  accountId: string;
  channel: CheckinChannelId;
  triggerSource: CheckinTriggerSource;
  timeZone?: string;
  checkinDate?: string;
  now?: string;
  hdhiveConfig?: HdhiveConfig | null;
  hdhiveTokenStore?: HdhiveTokenStore;
  hdhiveAuthManager?: HdhiveAuthManager;
  hdhiveFetchFn?: HdhiveFetchFn;
  juyingConfig?: JuyingConfig | null;
  juyingLuckyEnabled?: boolean;
  juyingFetchFn?: JuyingFetchFn;
  quarkEnabled?: boolean;
  quarkParams?: Partial<QuarkCheckinParams> | null;
  quarkFetchFn?: CheckinFetchFn;
  customRunner?: () => Promise<CheckinProviderResult>;
  requestTimeoutMs?: number;
  nowMs?: () => number;
  leaseMs?: number;
  cooldownMs?: number;
}

export type ExecuteChannelCheckinOutcome =
  | "executed"
  | "already_done"
  | "in_progress"
  | "already_skipped"
  | "cooldown"
  | "blocked_by_risk_policy"
  | "rehearsal_blocked"
  | "cas_conflict";

export interface ExecuteChannelCheckinResult {
  outcome: ExecuteChannelCheckinOutcome;
  channel: CheckinChannelId;
  checkinDate: string;
  status: CheckinStatus;
  rewardSummary: string;
  errorMessage: string | null;
  blockedByRiskPolicy: boolean;
  record: CheckinLogRecord | null;
}

export interface ConfirmManualChannelCheckinInput {
  store: CheckinStore;
  accountId: string;
  channel: CheckinChannelId;
  timeZone?: string;
  checkinDate?: string;
  rewardSummary?: string;
  now?: string;
  leaseMs?: number;
  details?: Record<string, unknown>;
}

function resolveCheckinDate(
  explicitDate: string | undefined,
  now: string | undefined,
  timeZone: string | undefined,
): string {
  if (explicitDate && explicitDate.trim()) {
    return explicitDate.trim();
  }
  const safeTz = normalizeCheckinTimeZone(timeZone);
  return formatDateKeyInTimeZone(now ? new Date(now) : new Date(), safeTz);
}

/**
 * 协调并发抢占锁与真实渠道执行器完成单渠道签到。
 */
export async function executeChannelCheckin(
  input: ExecuteChannelCheckinInput,
): Promise<ExecuteChannelCheckinResult> {
  const checkinDate = resolveCheckinDate(input.checkinDate, input.now, input.timeZone);

  // 115 枫叶签到高危风控红线：严禁发外网请求
  if (input.channel === "pan115") {
    const existing = await input.store.getRecord(
      input.accountId,
      "pan115",
      checkinDate,
    );
    if (existing && isCheckinSuccessStatus(existing.status)) {
      return {
        outcome: "already_done",
        channel: "pan115",
        checkinDate,
        status: existing.status,
        rewardSummary: existing.rewardSummary,
        errorMessage: existing.errorMessage,
        blockedByRiskPolicy: false,
        record: existing,
      };
    }

    if (input.triggerSource === "manual") {
      return {
        outcome: "blocked_by_risk_policy",
        channel: "pan115",
        checkinDate,
        status: existing?.status ?? "skipped",
        rewardSummary: existing?.rewardSummary ?? "",
        errorMessage: PAN115_CHECKIN_RISK_REASON,
        blockedByRiskPolicy: true,
        record: existing,
      };
    }

    // scheduler 触发时，通过状态机占位并记录一次 skipped，后续 tick 自动返回 already_skipped
    const claim = await input.store.beginCheckinAttempt({
      accountId: input.accountId,
      channel: "pan115",
      checkinDate,
      triggerSource: "scheduler",
      ...(input.now !== undefined ? { now: input.now } : {}),
      ...(input.leaseMs !== undefined ? { leaseMs: input.leaseMs } : {}),
      ...(input.cooldownMs !== undefined ? { cooldownMs: input.cooldownMs } : {}),
    });
    if (claim.kind !== "proceed") {
      return {
        outcome: claim.kind,
        channel: "pan115",
        checkinDate,
        status: claim.record.status,
        rewardSummary: claim.record.rewardSummary,
        errorMessage: claim.record.errorMessage,
        blockedByRiskPolicy: claim.record.status === "skipped",
        record: claim.record,
      };
    }
    const saved = await input.store.finishCheckinAttempt({
      accountId: input.accountId,
      channel: "pan115",
      checkinDate,
      claimAttemptCount: claim.claimAttemptCount,
      claimToken: claim.claimToken,
      status: "skipped",
      rewardSummary: "",
      errorMessage: PAN115_CHECKIN_RISK_REASON,
      details: {
        automationPolicy: "paused_high_risk",
        blockedByRiskPolicy: true,
      },
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
    return {
      outcome: "blocked_by_risk_policy",
      channel: "pan115",
      checkinDate,
      status: "skipped",
      rewardSummary: "",
      errorMessage: PAN115_CHECKIN_RISK_REASON,
      blockedByRiskPolicy: true,
      record: saved,
    };
  }

  // 演练模式 Fail-Closed 总拦截
  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    return {
      outcome: "rehearsal_blocked",
      channel: input.channel,
      checkinDate,
      status: "skipped",
      rewardSummary: "",
      errorMessage: "演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用外网签到请求",
      blockedByRiskPolicy: false,
      record: null,
    };
  }

  const claim = await input.store.beginCheckinAttempt({
    accountId: input.accountId,
    channel: input.channel,
    checkinDate,
    triggerSource: input.triggerSource,
    ...(input.now !== undefined ? { now: input.now } : {}),
    ...(input.leaseMs !== undefined ? { leaseMs: input.leaseMs } : {}),
    ...(input.cooldownMs !== undefined ? { cooldownMs: input.cooldownMs } : {}),
  });

  if (claim.kind !== "proceed") {
    return {
      outcome: claim.kind,
      channel: input.channel,
      checkinDate,
      status: claim.record.status,
      rewardSummary: claim.record.rewardSummary,
      errorMessage: claim.record.errorMessage,
      blockedByRiskPolicy: false,
      record: claim.record,
    };
  }

  let providerResult: CheckinProviderResult;
  try {
    providerResult = await executeCheckinProvider({
      accountId: input.accountId,
      channel: input.channel,
      ...(input.hdhiveConfig !== undefined ? { hdhiveConfig: input.hdhiveConfig } : {}),
      ...(input.hdhiveTokenStore ? { hdhiveTokenStore: input.hdhiveTokenStore } : {}),
      ...(input.hdhiveAuthManager ? { hdhiveAuthManager: input.hdhiveAuthManager } : {}),
      ...(input.hdhiveFetchFn ? { hdhiveFetchFn: input.hdhiveFetchFn } : {}),
      ...(input.juyingConfig !== undefined ? { juyingConfig: input.juyingConfig } : {}),
      ...(input.juyingLuckyEnabled !== undefined
        ? { juyingLuckyEnabled: input.juyingLuckyEnabled }
        : {}),
      ...(input.juyingFetchFn ? { juyingFetchFn: input.juyingFetchFn } : {}),
      ...(input.quarkEnabled !== undefined ? { quarkEnabled: input.quarkEnabled } : {}),
      ...(input.quarkParams !== undefined ? { quarkParams: input.quarkParams } : {}),
      ...(input.quarkFetchFn ? { quarkFetchFn: input.quarkFetchFn } : {}),
      ...(input.customRunner ? { customRunner: input.customRunner } : {}),
      ...(input.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: input.requestTimeoutMs }
        : {}),
      ...(input.nowMs ? { nowMs: input.nowMs } : {}),
    });
  } catch (error) {
    providerResult = {
      status: "failed",
      rewardSummary: "",
      errorMessage: error instanceof Error ? error.message : String(error),
      details: { phase: "unexpected_exception" },
    };
  }

  const finishNow =
    input.now !== undefined
      ? input.now
      : input.nowMs
        ? new Date(input.nowMs()).toISOString()
        : undefined;

  const saved = await input.store.finishCheckinAttempt({
    accountId: input.accountId,
    channel: input.channel,
    checkinDate,
    claimAttemptCount: claim.claimAttemptCount,
    claimToken: claim.claimToken,
    status: providerResult.status,
    rewardSummary: providerResult.rewardSummary,
    errorMessage: providerResult.errorMessage ?? null,
    details: providerResult.details,
    ...(providerResult.secretsToRedact
      ? { secretsToRedact: providerResult.secretsToRedact }
      : {}),
    ...(finishNow !== undefined ? { now: finishNow } : {}),
  });

  if (!saved) {
    const latest = await input.store.getRecord(
      input.accountId,
      input.channel,
      checkinDate,
    );
    return {
      outcome: "cas_conflict",
      channel: input.channel,
      checkinDate,
      status: latest?.status ?? providerResult.status,
      rewardSummary: latest?.rewardSummary ?? providerResult.rewardSummary,
      errorMessage: latest?.errorMessage ?? providerResult.errorMessage ?? null,
      blockedByRiskPolicy: false,
      record: latest,
    };
  }

  return {
    outcome: "executed",
    channel: input.channel,
    checkinDate,
    status: saved.status,
    rewardSummary: saved.rewardSummary,
    errorMessage: saved.errorMessage,
    blockedByRiskPolicy: false,
    record: saved,
  };
}

/**
 * 独立原子手动打卡标记（主要供 115 枫叶外链手动签到后确认打卡使用）。
 */
export async function confirmManualChannelCheckin(
  input: ConfirmManualChannelCheckinInput,
): Promise<ConfirmManualCheckinResult> {
  const checkinDate = resolveCheckinDate(input.checkinDate, input.now, input.timeZone);
  return input.store.confirmManualCheckin({
    accountId: input.accountId,
    channel: input.channel,
    checkinDate,
    ...(input.rewardSummary !== undefined ? { rewardSummary: input.rewardSummary } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
    ...(input.leaseMs !== undefined ? { leaseMs: input.leaseMs } : {}),
    ...(input.details !== undefined ? { details: input.details } : {}),
  });
}
