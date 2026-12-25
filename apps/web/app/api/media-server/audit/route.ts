import { connection, NextResponse, type NextRequest } from "next/server";
import { DemoReadOnlyError, assertNotDemo, isDemoMode } from "../../../../lib/demo-mode";
import {
  MediaServerAuditRuntimeError,
  enqueueMediaServerAuditItems,
  getMediaServerAuditOverview,
  listAvailableMediaServerLibraries,
  resetMediaServerAuditSignatures,
  saveMediaServerAuditConfig,
  triggerMediaServerAuditScan,
} from "../../../../lib/media-server-audit-runtime";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import { redactSensitiveString } from "../../../../lib/system-log-redact";
import {
  UnauthenticatedAccountError,
  requireAuthenticatedAccountId,
} from "../../../../lib/workflow-runtime";

async function authorizeOwner(): Promise<string> {
  if (isDemoMode()) {
    throw new DemoReadOnlyError();
  }
  const accountId = await requireAuthenticatedAccountId();
  if (!(await resolveCurrentIsOwner())) {
    throw new MediaServerAuditRuntimeError(403, "只有站主可以管理媒体服务器缺集回扫与画质洗版。");
  }
  return accountId;
}

function mapErrorResponse(error: unknown): NextResponse {
  if (error instanceof DemoReadOnlyError) {
    return NextResponse.json({ ok: false, message: error.message }, { status: 403 });
  }
  if (error instanceof UnauthenticatedAccountError) {
    return NextResponse.json({ ok: false, message: error.message }, { status: 401 });
  }
  if (error instanceof MediaServerAuditRuntimeError) {
    return NextResponse.json({ ok: false, message: error.message }, { status: error.status });
  }
  const message = error instanceof Error ? error.message : String(error);
  const safeMessage = redactSensitiveString(message, 260);
  console.error(`[media-server-audit] 请求处理异常：${safeMessage}`);
  return NextResponse.json(
    { ok: false, message: "媒体服务器审计服务处理失败，请稍后重试或查看系统日志。" },
    { status: 500 },
  );
}

export async function GET(): Promise<NextResponse> {
  await connection();
  try {
    const accountId = await authorizeOwner();
    const overview = await getMediaServerAuditOverview(accountId);
    return NextResponse.json({ ok: true, overview });
  } catch (error) {
    return mapErrorResponse(error);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  await connection();
  try {
    assertNotDemo();
    const accountId = await authorizeOwner();
    if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
      return NextResponse.json(
        { ok: false, message: "演练模式（MEDIA_TRACK_REHEARSAL=1）禁止修改或触发媒体服务器缺集回扫与画质洗版。" },
        { status: 403 },
      );
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const action = typeof body?.["action"] === "string" ? body["action"].trim() : "";

    if (action === "save_config") {
      const configPatch =
        body?.["config"] && typeof body["config"] === "object"
          ? (body["config"] as Record<string, unknown>)
          : {};
      await saveMediaServerAuditConfig(accountId, configPatch);
      const overview = await getMediaServerAuditOverview(accountId);
      return NextResponse.json({ ok: true, overview, message: "已保存缺集回扫与画质洗版配置。" });
    }

    if (action === "list_libraries") {
      const libraries = await listAvailableMediaServerLibraries(accountId, { forceRefresh: true });
      const overview = await getMediaServerAuditOverview(accountId);
      return NextResponse.json({
        ok: true,
        libraries,
        overview: { ...overview, libraries },
        message: `已获取 ${libraries.length} 个媒体库。`,
      });
    }

    if (action === "scan") {
      const started = await triggerMediaServerAuditScan(accountId, { trigger: "manual" });
      const overview = await getMediaServerAuditOverview(accountId);
      return NextResponse.json({
        ok: true,
        started: started.started,
        alreadyRunning: started.alreadyRunning,
        overview,
        message: started.alreadyRunning
          ? "当前已有扫描任务正在后台运行中，请稍候查看进度。"
          : "已启动后台异步扫描，页面将自动刷新结果。",
      });
    }

    if (action === "enqueue") {
      const rawKeys = body?.["itemKeys"];
      const itemKeys = Array.isArray(rawKeys)
        ? rawKeys.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : undefined;
      const result = await enqueueMediaServerAuditItems(accountId, itemKeys ? { itemKeys } : undefined);
      const overview = await getMediaServerAuditOverview(accountId);
      return NextResponse.json({
        ok: true,
        result,
        overview,
        message: `已入队 ${result.enqueued.length} 项，跳过 ${result.skipped.length} 项，失败 ${result.failed.length} 项。`,
      });
    }

    if (action === "reset_signatures") {
      const cleared = await resetMediaServerAuditSignatures(accountId);
      const overview = await getMediaServerAuditOverview(accountId);
      return NextResponse.json({
        ok: true,
        cleared,
        overview,
        message: `已重置 ${cleared} 条去重签名记录，下次扫描将重新评估。`,
      });
    }

    return NextResponse.json({ ok: false, message: `不支持的操作：${action || "空"}` }, { status: 400 });
  } catch (error) {
    return mapErrorResponse(error);
  }
}
