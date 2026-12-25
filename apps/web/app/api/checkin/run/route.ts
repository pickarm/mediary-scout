import { connection, NextResponse, type NextRequest } from "next/server";
import { isCheckinChannelId, type CheckinChannelId } from "@media-track/workflow/checkin-config";
import { runManualCheckinForAccount } from "../../../../lib/checkin-runtime";
import { DemoReadOnlyError, assertNotDemo } from "../../../../lib/demo-mode";
import {
  UnauthenticatedAccountError,
  requireAuthenticatedAccountId,
} from "../../../../lib/workflow-runtime";

interface RunCheckinRequestBody {
  channel?: unknown;
  action?: unknown;
  days?: unknown;
}

/**
 * 触发当前登录账号的手动补签，或对 115 枫叶执行本地手动打卡确认。
 * 演示模式与演练模式（MEDIA_TRACK_REHEARSAL=1）下均执行 Fail-Closed 拦截返回 403。
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  await connection();

  try {
    assertNotDemo();
  } catch (error) {
    if (error instanceof DemoReadOnlyError) {
      return NextResponse.json({ ok: false, message: error.message }, { status: 403 });
    }
    throw error;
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

  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    return NextResponse.json(
      { ok: false, message: "演练模式已禁用外网签到请求" },
      { status: 403 },
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ ok: false, message: "请求体必须是合法的 JSON" }, { status: 400 });
  }

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return NextResponse.json({ ok: false, message: "请求体格式无效" }, { status: 400 });
  }

  const body = rawBody as RunCheckinRequestBody;
  let channel: CheckinChannelId | "all" = "all";
  if (body.channel !== undefined) {
    if (body.channel === "all" || isCheckinChannelId(body.channel)) {
      channel = body.channel;
    } else {
      return NextResponse.json({ ok: false, message: "无效的签到渠道参数" }, { status: 400 });
    }
  }

  let action: "run" | "confirm_manual" = "run";
  if (body.action !== undefined) {
    if (body.action === "run" || body.action === "confirm_manual") {
      action = body.action;
    } else {
      return NextResponse.json({ ok: false, message: "无效的签到动作参数" }, { status: 400 });
    }
  }

  let days: number | undefined;
  if (body.days !== undefined) {
    if (typeof body.days !== "number" || !Number.isFinite(body.days)) {
      return NextResponse.json({ ok: false, message: "days 参数必须为数字" }, { status: 400 });
    }
    days = Math.max(1, Math.min(31, Math.trunc(body.days)));
  }

  const result = await runManualCheckinForAccount(accountId, {
    channel,
    action,
    ...(days !== undefined ? { days } : {}),
  });
  return NextResponse.json(result);
}
