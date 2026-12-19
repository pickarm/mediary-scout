import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import type { SystemLogCategory, SystemLogLevel } from "../../../../lib/system-log-redact";
import {
  getSystemLogStats,
  listSystemLogFiles,
  querySystemLogs,
  readSystemLogFileForDownload,
} from "../../../../lib/system-log-store";
import {
  hasLoginPassword,
  isMultiUserEnabled,
  requireAuthenticatedAccountId,
  UnauthenticatedAccountError,
} from "../../../../lib/workflow-runtime";

const ALLOWED_LEVELS = new Set<SystemLogLevel>(["info", "warn", "error"]);
const ALLOWED_CATEGORIES = new Set<SystemLogCategory>([
  "auth",
  "drive",
  "library",
  "acquire",
  "settings",
  "messaging",
  "client",
  "system",
]);

/** 仅限站主查询与下载本地操作日志及错误日志。 */
export async function GET(request: NextRequest) {
  await connection();
  if (!isDemoMode() && !isMultiUserEnabled() && process.env.MEDIA_TRACK_DESKTOP !== "1") {
    if ((await hasLoginPassword()) !== true) {
      return NextResponse.json({ error: "未设置访问密码，请先完成初始化。" }, { status: 401 });
    }
  }

  try {
    await requireAuthenticatedAccountId();
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) {
      return NextResponse.json({ error: error.message }, { status: 401 });
    }
    throw error;
  }

  if (isDemoMode()) {
    return NextResponse.json({ error: "演示模式不开放系统日志下载与查看。" }, { status: 403 });
  }
  const isOwner = await resolveCurrentIsOwner();
  if (!isOwner) {
    return NextResponse.json({ error: "系统操作与错误日志仅限站主查看与下载。" }, { status: 403 });
  }

  const downloadFile = request.nextUrl.searchParams.get("download")?.trim();
  if (downloadFile) {
    try {
      const payload = await readSystemLogFileForDownload(downloadFile);
      if (!payload) {
        return NextResponse.json({ error: "未找到指定的日志文件。" }, { status: 404 });
      }
      return new NextResponse(payload.content, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Disposition": `attachment; filename="${payload.fileName}"`,
          "Cache-Control": "no-store",
        },
      });
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "非法日志文件名。" },
        { status: 400 },
      );
    }
  }

  const rawScope = request.nextUrl.searchParams.get("scope");
  const scope = rawScope === "all" ? "all" : "errors";
  const date = request.nextUrl.searchParams.get("date")?.trim() || undefined;
  const rawLevel = request.nextUrl.searchParams.get("level")?.trim() as SystemLogLevel | undefined;
  const level = rawLevel && ALLOWED_LEVELS.has(rawLevel) ? rawLevel : undefined;
  const rawCategory = request.nextUrl.searchParams.get("category")?.trim() as SystemLogCategory | undefined;
  const category = rawCategory && ALLOWED_CATEGORIES.has(rawCategory) ? rawCategory : undefined;
  const q = request.nextUrl.searchParams.get("q")?.trim() || undefined;
  const rawLimit = Number(request.nextUrl.searchParams.get("limit") ?? "100");
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.floor(rawLimit))) : 100;

  const [stats, files, entries] = await Promise.all([
    getSystemLogStats(),
    listSystemLogFiles(),
    querySystemLogs({
      scope,
      ...(date ? { date } : {}),
      ...(level ? { level } : {}),
      ...(category ? { category } : {}),
      ...(q ? { q } : {}),
      limit,
    }),
  ]);

  return NextResponse.json(
    { stats, files, entries },
    { headers: { "Cache-Control": "no-store" } },
  );
}
