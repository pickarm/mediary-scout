import type { NextRequest } from "next/server";
import { libraryAccount, readJson } from "../../../../lib/library-api";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import {
  StrmRuntimeError,
  runStrmPathSync,
  strmApiErrorResponse,
  type StrmPathSyncRequest,
} from "../../../../lib/strm-runtime";

const VALID_ACTIONS = new Set<StrmPathSyncRequest["action"]>([
  "migrate_root",
  "migrate_mapping_local",
  "rewrite_openlist_urls",
  "refresh_emby_prefix",
]);

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const body = (await readJson(request, 32_000)) as Record<string, unknown>;
    const action = typeof body.action === "string" ? body.action : "";
    if (!VALID_ACTIONS.has(action as StrmPathSyncRequest["action"])) {
      throw new StrmRuntimeError(400, "不支持的路径同步动作类型。");
    }

    if (action === "migrate_root") {
      const isOwner = await resolveCurrentIsOwner();
      if (!isOwner) {
        throw new StrmRuntimeError(403, "仅站主可以迁移全局本地 STRM 根目录文件。");
      }
      if (typeof body.fromPath !== "string" || !body.fromPath.trim()) {
        throw new StrmRuntimeError(400, "缺少有效的旧目录路径 fromPath。");
      }
    }

    if (action === "migrate_mapping_local") {
      if (
        typeof body.mappingId !== "string" ||
        !body.mappingId.trim() ||
        typeof body.fromLocalSubpath !== "string" ||
        !body.fromLocalSubpath.trim()
      ) {
        throw new StrmRuntimeError(400, "缺少有效的 mappingId 或 fromLocalSubpath。");
      }
    }

    if (action === "refresh_emby_prefix") {
      if (typeof body.mappingId !== "string" || !body.mappingId.trim()) {
        throw new StrmRuntimeError(400, "缺少有效的 mappingId。");
      }
    }

    const result = await runStrmPathSync(accountId, body as unknown as StrmPathSyncRequest);
    return Response.json(result);
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
