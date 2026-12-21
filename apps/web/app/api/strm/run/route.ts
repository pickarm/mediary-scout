import type { NextRequest } from "next/server";
import { libraryAccount, LibraryApiError, readJson } from "../../../../lib/library-api";
import {
  startStrmJob,
  strmApiErrorResponse,
  type StrmRunAction,
} from "../../../../lib/strm-runtime";

const VALID_ACTIONS = new Set<StrmRunAction>([
  "full_sync_and_scrape",
  "scrape_missing",
  "force_rescrape",
  "reconcile",
  "stop",
]);

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const body = await readJson(request, 16_000);
    const action = typeof body.action === "string" ? body.action.trim() : "";
    if (!VALID_ACTIONS.has(action as StrmRunAction)) {
      throw new LibraryApiError(400, "不支持的 STRM 任务操作类型。");
    }
    let mappingId: string | undefined;
    if (body.mappingId !== undefined && body.mappingId !== null && body.mappingId !== "") {
      if (typeof body.mappingId !== "string" || body.mappingId.length > 200) {
        throw new LibraryApiError(400, "目录映射标识无效。");
      }
      mappingId = body.mappingId.trim();
    }
    const forceRefreshIndex = body.forceRefreshIndex === true;
    const result = await startStrmJob(accountId, {
      action: action as StrmRunAction,
      ...(mappingId ? { mappingId } : {}),
      ...(forceRefreshIndex ? { forceRefreshIndex: true } : {}),
    });
    return Response.json(result);
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
