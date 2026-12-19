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

function maxTimestampIso(candidates: Array<string | null | undefined>, fallbackMs: number): string {
  let maxMs = fallbackMs;
  for (const candidate of candidates) {
    const valid = parseValidIso(candidate);
    if (!valid) continue;
    const ms = Date.parse(valid);
    if (Number.isFinite(ms) && ms > maxMs) {
      maxMs = ms;
    }
  }
  return new Date(maxMs).toISOString();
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
  const lastSeenAt = parseValidIso(lastSeenRaw);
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
  const [lastSeenRaw, meta] = await Promise.all([
    repository.getAccountSetting(auth.accountId, SYSTEM_ERRORS_LAST_SEEN_KEY),
    getSystemErrorMeta(null),
  ]);
  const lastSeenAt = maxTimestampIso([lastSeenRaw, meta.latestAt], Date.now());
  await repository.setAccountSetting(auth.accountId, SYSTEM_ERRORS_LAST_SEEN_KEY, lastSeenAt);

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
