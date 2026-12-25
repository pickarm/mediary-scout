import { connection, NextResponse, type NextRequest } from "next/server";
import {
  MAX_PAN115_LIFE_DEBOUNCE_SECONDS,
  MAX_PAN115_LIFE_POLL_SECONDS,
  MIN_PAN115_LIFE_DEBOUNCE_SECONDS,
  MIN_PAN115_LIFE_POLL_SECONDS,
} from "@media-track/workflow/pan115-life-config";
import { DemoReadOnlyError, assertNotDemo, isDemoMode } from "../../../../lib/demo-mode";
import {
  Pan115LifeRuntimeError,
  enablePan115LifeCalendar,
  getPan115LifeOverviewForAccount,
  resetPan115LifeCircuit,
  savePan115LifeSettingsForAccount,
  triggerPan115LifePollNow,
} from "../../../../lib/pan115-life-runtime";
import {
  UnauthenticatedAccountError,
  requireAuthenticatedAccountId,
} from "../../../../lib/workflow-runtime";

interface PatchLifeBody {
  connectedStorageId?: unknown;
  enabled?: unknown;
  pollIntervalSeconds?: unknown;
  debounceSeconds?: unknown;
}

interface PostLifeBody {
  connectedStorageId?: unknown;
  action?: unknown;
  enableCalendarFirst?: unknown;
}

async function authenticateRequestAccount(): Promise<string> {
  try {
    return await requireAuthenticatedAccountId();
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) {
      throw new Pan115LifeRuntimeError(401, error.message);
    }
    throw error;
  }
}

function mapErrorResponse(error: unknown): NextResponse {
  if (error instanceof DemoReadOnlyError) {
    return NextResponse.json({ ok: false, message: error.message }, { status: 403 });
  }
  if (error instanceof UnauthenticatedAccountError) {
    return NextResponse.json({ ok: false, message: error.message }, { status: 401 });
  }
  if (error instanceof Pan115LifeRuntimeError) {
    return NextResponse.json({ ok: false, message: error.message }, { status: error.status });
  }
  throw error;
}

/**
 * 读取当前登录账号下全部已连接 115 网盘的生活事件同步总览与状态。
 */
export async function GET(): Promise<NextResponse> {
  await connection();

  if (isDemoMode()) {
    return NextResponse.json(
      { ok: false, message: "demo 模式禁止读取 115 生活事件同步状态" },
      { status: 403 },
    );
  }

  try {
    const accountId = await authenticateRequestAccount();
    const overview = await getPan115LifeOverviewForAccount(accountId);
    return NextResponse.json({
      ok: true,
      items: overview.items,
      rehearsalMode: overview.rehearsalMode,
      autoPollDisabled: overview.autoPollDisabled,
    });
  } catch (error) {
    return mapErrorResponse(error);
  }
}

/**
 * 更新指定 115 网盘的生活事件流同步开关、轮询间隔与防抖窗口。
 */
export async function PATCH(request: NextRequest): Promise<NextResponse> {
  await connection();

  try {
    assertNotDemo();
    const accountId = await authenticateRequestAccount();

    if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
      return NextResponse.json(
        { ok: false, message: "演练模式（MEDIA_TRACK_REHEARSAL=1）禁止修改 115 生活事件同步配置" },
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

    const body = rawBody as PatchLifeBody;
    if (typeof body.connectedStorageId !== "string" || !body.connectedStorageId.trim()) {
      return NextResponse.json({ ok: false, message: "缺少有效的 connectedStorageId" }, { status: 400 });
    }

    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      return NextResponse.json({ ok: false, message: "enabled 必须为布尔值" }, { status: 400 });
    }

    if (
      body.pollIntervalSeconds !== undefined &&
      (typeof body.pollIntervalSeconds !== "number" ||
        !Number.isInteger(body.pollIntervalSeconds) ||
        body.pollIntervalSeconds < MIN_PAN115_LIFE_POLL_SECONDS ||
        body.pollIntervalSeconds > MAX_PAN115_LIFE_POLL_SECONDS)
    ) {
      return NextResponse.json(
        {
          ok: false,
          message: `pollIntervalSeconds 必须为 ${MIN_PAN115_LIFE_POLL_SECONDS}~${MAX_PAN115_LIFE_POLL_SECONDS} 之间的整数`,
        },
        { status: 400 },
      );
    }

    if (
      body.debounceSeconds !== undefined &&
      (typeof body.debounceSeconds !== "number" ||
        !Number.isInteger(body.debounceSeconds) ||
        body.debounceSeconds < MIN_PAN115_LIFE_DEBOUNCE_SECONDS ||
        body.debounceSeconds > MAX_PAN115_LIFE_DEBOUNCE_SECONDS)
    ) {
      return NextResponse.json(
        {
          ok: false,
          message: `debounceSeconds 必须为 ${MIN_PAN115_LIFE_DEBOUNCE_SECONDS}~${MAX_PAN115_LIFE_DEBOUNCE_SECONDS} 之间的整数`,
        },
        { status: 400 },
      );
    }

    const item = await savePan115LifeSettingsForAccount(accountId, {
      connectedStorageId: body.connectedStorageId.trim(),
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      ...(body.pollIntervalSeconds !== undefined
        ? { pollIntervalSeconds: body.pollIntervalSeconds }
        : {}),
      ...(body.debounceSeconds !== undefined ? { debounceSeconds: body.debounceSeconds } : {}),
    });
    const overview = await getPan115LifeOverviewForAccount(accountId);

    return NextResponse.json({
      ok: true,
      item,
      items: overview.items,
    });
  } catch (error) {
    return mapErrorResponse(error);
  }
}

/**
 * 触发 115 生活事件手动拉取、解除冷却熔断或开启生活记录开关。
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  await connection();

  try {
    assertNotDemo();
    const accountId = await authenticateRequestAccount();

    if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
      return NextResponse.json(
        { ok: false, message: "演练模式（MEDIA_TRACK_REHEARSAL=1）禁止执行 115 生活事件外网请求" },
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

    const body = rawBody as PostLifeBody;
    if (typeof body.connectedStorageId !== "string" || !body.connectedStorageId.trim()) {
      return NextResponse.json({ ok: false, message: "缺少有效的 connectedStorageId" }, { status: 400 });
    }
    const connectedStorageId = body.connectedStorageId.trim();

    if (
      body.action !== "poll_now" &&
      body.action !== "reset_circuit" &&
      body.action !== "enable_calendar"
    ) {
      return NextResponse.json(
        { ok: false, message: "action 仅支持 poll_now、reset_circuit 或 enable_calendar" },
        { status: 400 },
      );
    }

    if (
      body.enableCalendarFirst !== undefined &&
      typeof body.enableCalendarFirst !== "boolean"
    ) {
      return NextResponse.json(
        { ok: false, message: "enableCalendarFirst 必须为布尔值" },
        { status: 400 },
      );
    }

    let resultOk = true;
    let message = "";
    let item;

    if (body.action === "poll_now") {
      const res = await triggerPan115LifePollNow(accountId, {
        connectedStorageId,
        ...(body.enableCalendarFirst !== undefined
          ? { enableCalendarFirst: body.enableCalendarFirst }
          : {}),
      });
      resultOk = res.ok;
      message = res.message;
      item = res.item;
    } else if (body.action === "reset_circuit") {
      item = await resetPan115LifeCircuit(accountId, connectedStorageId);
      resultOk = true;
      message = "已解除风控冷却熔断，恢复为待命状态（需手动开启开关或触发一次同步）。";
    } else {
      const res = await enablePan115LifeCalendar(accountId, connectedStorageId);
      resultOk = res.ok;
      message = res.message;
      item = res.item;
    }

    const overview = await getPan115LifeOverviewForAccount(accountId);
    return NextResponse.json({
      ok: resultOk,
      message,
      item,
      items: overview.items,
    });
  } catch (error) {
    return mapErrorResponse(error);
  }
}
