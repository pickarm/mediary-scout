import { connection, NextResponse, type NextRequest } from "next/server";
import { getCheckinOverviewForAccount } from "../../../../lib/checkin-runtime";
import { isDemoMode } from "../../../../lib/demo-mode";
import {
  UnauthenticatedAccountError,
  requireAuthenticatedAccountId,
} from "../../../../lib/workflow-runtime";

function parseDaysParam(raw: string | null): number {
  if (!raw || !raw.trim()) {
    return 14;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) {
    return 14;
  }
  return Math.max(1, Math.min(31, Math.trunc(parsed)));
}

/**
 * 读取当前登录账号的自动签到配置、夸克脱敏状态与 7~14 天打卡日历。
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  await connection();

  if (isDemoMode()) {
    return NextResponse.json(
      { ok: false, message: "demo 模式禁止读取账号配置与执行签到" },
      { status: 403 },
    );
  }

  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId();
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) {
      return NextResponse.json({ ok: false, message: error.message }, { status: 401 });
    }
    throw error;
  }

  const days = parseDaysParam(request.nextUrl.searchParams.get("days"));
  const overview = await getCheckinOverviewForAccount(accountId, { days });
  return NextResponse.json(overview);
}
