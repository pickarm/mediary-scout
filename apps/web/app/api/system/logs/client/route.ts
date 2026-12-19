import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../../lib/demo-mode";
import type { SystemLogCategory, SystemLogLevel } from "../../../../../lib/system-log-redact";
import { recordSystemLog } from "../../../../../lib/system-log-store";
import {
  requireAuthenticatedAccountId,
  UnauthenticatedAccountError,
} from "../../../../../lib/workflow-runtime";

const MAX_BODY_BYTES = 8192;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 60;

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

const GLOBAL_RATE_KEY = "__mediaryClientLogRate_v1" as const;

function allowAccount(accountId: string): boolean {
  const host = globalThis as typeof globalThis & {
    [GLOBAL_RATE_KEY]?: Map<string, { start: number; count: number }>;
  };
  if (!host[GLOBAL_RATE_KEY]) {
    host[GLOBAL_RATE_KEY] = new Map<string, { start: number; count: number }>();
  }
  const buckets = host[GLOBAL_RATE_KEY]!;
  const now = Date.now();
  const current = buckets.get(accountId);
  if (!current || now - current.start >= RATE_LIMIT_WINDOW_MS) {
    buckets.set(accountId, { start: now, count: 1 });
    return true;
  }
  if (current.count >= RATE_LIMIT_MAX) {
    return false;
  }
  current.count += 1;
  return true;
}

/** 接收已登录浏览器上报的页面报错、裂图、接口异常及关键交互操作。 */
export async function POST(request: NextRequest) {
  await connection();
  if (isDemoMode()) {
    return new NextResponse(null, { status: 204 });
  }

  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId();
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) {
      return NextResponse.json({ error: error.message }, { status: 401 });
    }
    throw error;
  }

  if (!allowAccount(accountId)) {
    return NextResponse.json({ error: "日志上报过于频繁，请稍后再试。" }, { status: 429 });
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return NextResponse.json({ error: "读取上报内容失败。" }, { status: 400 });
  }
  if (!rawBody || Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "上报内容为空或超过大小限制。" }, { status: 400 });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "上报内容不是合法 JSON。" }, { status: 400 });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return NextResponse.json({ error: "上报内容格式无效。" }, { status: 400 });
  }

  const body = parsed as Record<string, unknown>;
  const level = typeof body.level === "string" && ALLOWED_LEVELS.has(body.level as SystemLogLevel)
    ? (body.level as SystemLogLevel)
    : null;
  const category =
    typeof body.category === "string" && ALLOWED_CATEGORIES.has(body.category as SystemLogCategory)
      ? (body.category as SystemLogCategory)
      : null;
  const action = typeof body.action === "string" ? body.action.trim() : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";

  if (!level || !category || !action || !message) {
    return NextResponse.json({ error: "缺少必要的日志字段。" }, { status: 400 });
  }

  const extraContext: Record<string, unknown> = {};
  if (body.context && typeof body.context === "object" && !Array.isArray(body.context)) {
    Object.assign(extraContext, body.context as Record<string, unknown>);
  }
  if (typeof body.pagePath === "string" && body.pagePath.trim()) {
    extraContext.pagePath = body.pagePath.trim().slice(0, 300);
  }

  const entry = recordSystemLog({
    level,
    category,
    source: "client",
    action,
    message,
    accountId,
    ...(typeof body.method === "string" && body.method.trim() ? { method: body.method.trim() } : {}),
    ...(typeof body.path === "string" && body.path.trim() ? { path: body.path.trim() } : {}),
    ...(typeof body.statusCode === "number" && Number.isFinite(body.statusCode)
      ? { statusCode: body.statusCode }
      : {}),
    ...(typeof body.durationMs === "number" && Number.isFinite(body.durationMs)
      ? { durationMs: body.durationMs }
      : {}),
    ...(typeof body.errorName === "string" && body.errorName.trim()
      ? { errorName: body.errorName.trim() }
      : {}),
    ...(typeof body.errorDigest === "string" && body.errorDigest.trim()
      ? { errorDigest: body.errorDigest.trim() }
      : {}),
    ...(typeof body.stack === "string" && body.stack.trim() ? { stack: body.stack.trim() } : {}),
    ...(Object.keys(extraContext).length > 0 ? { context: extraContext } : {}),
  });

  return NextResponse.json(
    { ok: true, id: entry.id },
    { headers: { "Cache-Control": "no-store" } },
  );
}
