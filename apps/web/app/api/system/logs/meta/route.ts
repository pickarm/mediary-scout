import { connection, NextResponse } from "next/server";
import { isDemoMode } from "../../../../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../../../../lib/settings-attention-server";
import {
  getSystemErrorMeta,
  SYSTEM_ERRORS_LAST_SEEN_KEY,
} from "../../../../../lib/system-log-store";
import {
  getCurrentAccountId,
  getWorkflowRepository,
  hasLoginPassword,
  isMultiUserEnabled,
  requireAuthenticatedAccountId,
  UnauthenticatedAccountError,
} from "../../../../../lib/workflow-runtime";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };
const FUTURE_SKEW_TOLERANCE_MS = 60_000;
const markSeenLocks = new Map<string, Promise<void>>();

const DEMO_PAYLOAD = {
  unreadCount: 0,
  latestAt: null,
  latestSummary: null,
  lastSeenAt: null,
  totalRecentErrors: 0,
};

function parseValidIso(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : null;
}

function clampSeenForRead(lastSeenAt: string | null, nowMs: number): string | null {
  if (!lastSeenAt) return null;
  const ms = Date.parse(lastSeenAt);
  if (!Number.isFinite(ms)) return null;
  const maxAllowedMs = nowMs + FUTURE_SKEW_TOLERANCE_MS;
  return ms > maxAllowedMs ? new Date(maxAllowedMs).toISOString() : lastSeenAt;
}

function computeNextLastSeen(
  prevRaw: string | null | undefined,
  latestAt: string | null | undefined,
  nowMs: number,
): { lastSeenAt: string; shouldWrite: boolean } {
  const maxAllowedMs = nowMs + FUTURE_SKEW_TOLERANCE_MS;
  const latestValid = parseValidIso(latestAt);
  const latestMs = latestValid ? Date.parse(latestValid) : NaN;
  const clampedLatestMs = Number.isFinite(latestMs) ? Math.min(latestMs, maxAllowedMs) : NaN;
  const targetMs = Number.isFinite(clampedLatestMs)
    ? Math.min(maxAllowedMs, Math.max(nowMs, clampedLatestMs))
    : nowMs;

  const prevValid = parseValidIso(prevRaw);
  const prevMs = prevValid ? Date.parse(prevValid) : NaN;

  // 若既有水位超出合理未来上限，说明曾被未来时间中毒，主动修正回夹紧水位
  if (Number.isFinite(prevMs) && prevMs > maxAllowedMs) {
    return { lastSeenAt: new Date(targetMs).toISOString(), shouldWrite: true };
  }
  // 严格单调递增：仅在新水位大于既有合法水位时写入，避免并发请求回退水位
  if (Number.isFinite(prevMs) && prevMs >= targetMs) {
    return { lastSeenAt: new Date(prevMs).toISOString(), shouldWrite: false };
  }
  return { lastSeenAt: new Date(targetMs).toISOString(), shouldWrite: true };
}

async function withAccountMarkSeenLock<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
  const previous = markSeenLocks.get(accountId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => gate, () => gate);
  markSeenLocks.set(accountId, chained);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (markSeenLocks.get(accountId) === chained) {
      markSeenLocks.delete(accountId);
    }
  }
}

async function authorizeOwnerOrDemo(): Promise<
  | { kind: "response"; response: NextResponse }
  | { kind: "demo" }
  | { kind: "owner"; accountId: string }
> {
  await connection();
  if (!isDemoMode() && !isMultiUserEnabled() && process.env.MEDIA_TRACK_DESKTOP !== "1") {
    if ((await hasLoginPassword()) !== true) {
      return {
        kind: "response",
        response: NextResponse.json({ error: "未设置访问密码，请先完成初始化。" }, { status: 401 }),
      };
    }
  }

  try {
    await requireAuthenticatedAccountId();
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) {
      return {
        kind: "response",
        response: NextResponse.json({ error: error.message }, { status: 401 }),
      };
    }
    throw error;
  }

  if (isDemoMode()) {
    return { kind: "demo" };
  }

  const isOwner = await resolveCurrentIsOwner();
  if (!isOwner) {
    return {
      kind: "response",
      response: NextResponse.json({ error: "系统错误日志提醒仅限站主查看与操作。" }, { status: 403 }),
    };
  }

  const accountId = await getCurrentAccountId();
  return { kind: "owner", accountId };
}

/** 仅限站主查询近期未读系统错误元数据（侧栏红点与系统页角标）。 */
export async function GET() {
  const auth = await authorizeOwnerOrDemo();
  if (auth.kind === "response") return auth.response;
  if (auth.kind === "demo") {
    return NextResponse.json(DEMO_PAYLOAD, { headers: NO_STORE_HEADERS });
  }

  const repository = getWorkflowRepository();
  const lastSeenRaw = await repository.getAccountSetting(auth.accountId, SYSTEM_ERRORS_LAST_SEEN_KEY);
  const lastSeenAt = clampSeenForRead(parseValidIso(lastSeenRaw), Date.now());
  const meta = await getSystemErrorMeta(lastSeenAt);

  return NextResponse.json(
    {
      unreadCount: meta.unreadCount,
      latestAt: meta.latestAt,
      latestSummary: meta.latestSummary,
      lastSeenAt,
      totalRecentErrors: meta.totalRecentErrors,
    },
    { headers: NO_STORE_HEADERS },
  );
}

/** 仅限站主将当前系统错误全部标记为已读，更新水位并清零侧栏红点。 */
export async function POST() {
  const auth = await authorizeOwnerOrDemo();
  if (auth.kind === "response") return auth.response;
  if (auth.kind === "demo") {
    return NextResponse.json(DEMO_PAYLOAD, { headers: NO_STORE_HEADERS });
  }

  const repository = getWorkflowRepository();
  const { meta, lastSeenAt } = await withAccountMarkSeenLock(auth.accountId, async () => {
    const [lastSeenRaw, currentMeta] = await Promise.all([
      repository.getAccountSetting(auth.accountId, SYSTEM_ERRORS_LAST_SEEN_KEY),
      getSystemErrorMeta(null),
    ]);
    const decision = computeNextLastSeen(lastSeenRaw, currentMeta.latestAt, Date.now());
    if (decision.shouldWrite) {
      await repository.setAccountSetting(
        auth.accountId,
        SYSTEM_ERRORS_LAST_SEEN_KEY,
        decision.lastSeenAt,
      );
    }
    return { meta: currentMeta, lastSeenAt: decision.lastSeenAt };
  });

  return NextResponse.json(
    {
      unreadCount: 0,
      latestAt: meta.latestAt,
      latestSummary: meta.latestSummary,
      lastSeenAt,
      totalRecentErrors: meta.totalRecentErrors,
    },
    { headers: NO_STORE_HEADERS },
  );
}
