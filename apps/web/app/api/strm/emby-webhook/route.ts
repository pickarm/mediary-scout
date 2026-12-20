import type { NextRequest } from "next/server";
import {
  handleEmbyDeleteWebhookRequest,
  strmApiErrorResponse,
} from "../../../../lib/strm-runtime";

/**
 * Emby 删片 Webhook 回调端点（免 Cookie 登录，由 `handleEmbyDeleteWebhookRequest`
 * 强校验 `?secret=` 或 `X-Strm-Webhook-Secret` / `X-Webhook-Secret`，支持 JSON、
 * `multipart/form-data` 与 `application/x-www-form-urlencoded` 载荷）。
 */
export async function POST(request: NextRequest): Promise<Response> {
  try {
    const outcome = await handleEmbyDeleteWebhookRequest(request);
    return Response.json(outcome.body, { status: outcome.status });
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
