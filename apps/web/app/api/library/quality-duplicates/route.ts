import type { NextRequest } from "next/server";
import {
  apiErrorResponse,
  LibraryApiError,
  libraryAccount,
  readJson,
  requireString,
} from "../../../../lib/library-api";
import {
  deleteQualityDuplicatesForStorage,
  listQualityDuplicatesForStorage,
} from "../../../../lib/library-quality-duplicates-runtime";

const ALLOWED_POST_KEYS = new Set(["storageId", "action", "fileIds", "includeCompanionSubtitles"]);

export async function GET(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request);
    const storageId = requireString(request.nextUrl.searchParams.get("storageId"), "网盘");
    const report = await listQualityDuplicatesForStorage({
      accountId,
      connectedStorageId: storageId,
    });
    return Response.json(report);
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const body = await readJson(request);
    if (Object.keys(body).some((key) => !ALLOWED_POST_KEYS.has(key))) {
      throw new LibraryApiError(400, "请求包含不支持的字段。");
    }
    const storageId = requireString(body.storageId, "网盘");
    if (body.action !== "delete") {
      throw new LibraryApiError(400, "画质去重操作类型无效。");
    }
    if (
      !Array.isArray(body.fileIds)
      || body.fileIds.length < 1
      || body.fileIds.length > 200
      || body.fileIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 300)
    ) {
      throw new LibraryApiError(400, "待删除文件 ID 列表无效（须为 1 至 200 项）。");
    }
    if (body.includeCompanionSubtitles !== undefined && typeof body.includeCompanionSubtitles !== "boolean") {
      throw new LibraryApiError(400, "外挂字幕清理选项无效。");
    }
    const result = await deleteQualityDuplicatesForStorage(
      { accountId, connectedStorageId: storageId },
      {
        fileIds: body.fileIds.map((id) => (id as string).trim()),
        includeCompanionSubtitles: body.includeCompanionSubtitles ?? true,
      },
    );
    return Response.json(result);
  } catch (error) {
    return apiErrorResponse(error);
  }
}
