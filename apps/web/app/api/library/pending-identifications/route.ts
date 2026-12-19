import type { NextRequest } from "next/server";
import { emitLibraryTaskLog, type PendingConfirmationFilter } from "@media-track/workflow/library";
import { apiErrorResponse, decodeCursor, encodeCursor, LibraryApiError, libraryAccount, parseLimit, readJson, requireString } from "../../../../lib/library-api";
import {
  drainLibraryIdentifications,
  getLibraryIdentificationService,
  getLibraryReadIdentificationService,
} from "../../../../lib/library-identification-runtime";

const ALLOWED_FILTERS = new Set<PendingConfirmationFilter>(["all", "pending", "failed", "ignored"]);

export async function GET(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request);
    const params = request.nextUrl.searchParams;
    const storageId = requireString(params.get("storageId"), "网盘");
    const limit = parseLimit(params.get("limit"), 30, 100);
    const cursor = decodeCursor(params.get("cursor"));
    const statusRaw = (params.get("status") ?? "pending").trim();
    if (!ALLOWED_FILTERS.has(statusRaw as PendingConfirmationFilter)) {
      throw new LibraryApiError(400, "识别状态筛选值无效。");
    }
    const scope = { accountId, connectedStorageId: storageId };
    const service = await getLibraryReadIdentificationService(scope);
    const page = await service.identificationStore.listPendingConfirmations(scope, {
      limit,
      status: statusRaw as PendingConfirmationFilter,
      ...(cursor === undefined ? {} : { cursor }),
    });
    return Response.json({
      items: page.items,
      counts: page.counts,
      latestTaskId: page.latestTaskId,
      reidentifying: page.reidentifying,
      nextCursor: encodeCursor(page.nextCursor),
      hasMore: page.hasMore,
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const body = await readJson(request);
    if (Object.keys(body).some((key) => !["storageId", "action", "fileIds"].includes(key))) {
      throw new LibraryApiError(400, "请求包含不支持的字段。");
    }
    const storageId = requireString(body.storageId, "网盘");
    if (body.action !== "ai_retry") {
      throw new LibraryApiError(400, "待确认识别操作无效。");
    }
    let fileIds: string[] | undefined;
    if (body.fileIds !== undefined) {
      if (!Array.isArray(body.fileIds) || body.fileIds.length > 200 || body.fileIds.some((id) => typeof id !== "string" || !id.trim())) {
        throw new LibraryApiError(400, "文件 ID 列表无效。");
      }
      fileIds = body.fileIds.map((id) => id.trim());
    }
    const scope = { accountId, connectedStorageId: storageId };
    const service = await getLibraryIdentificationService(scope);
    const reset = await service.identificationStore.requeuePendingWithAi(scope, new Date().toISOString(), fileIds);
    if (reset.resetFiles > 0) {
      emitLibraryTaskLog({
        accountId: scope.accountId,
        connectedStorageId: scope.connectedStorageId,
        stage: "identify",
        level: "info",
        message: `已提交 ${reset.resetFiles} 个待确认文件重新识别（规则 + AI）…`,
      });
      void drainLibraryIdentifications(scope, 10).catch(() => undefined);
    }
    return Response.json({ ...reset, accepted: reset.resetFiles > 0 }, { status: 202 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
