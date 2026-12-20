import type { NextRequest } from "next/server";
import { libraryAccount, LibraryApiError, readJson } from "../../../../../../lib/library-api";
import {
  resolveStrmConflict,
  strmApiErrorResponse,
  type StrmConflictResolution,
} from "../../../../../../lib/strm-runtime";

const VALID_RESOLUTIONS = new Set<StrmConflictResolution>([
  "keep_existing",
  "keep_incoming",
  "keep_both",
  "ignore",
]);

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const { id } = await context.params;
    const conflictId = id?.trim() ?? "";
    if (!conflictId || conflictId.length > 200 || /[\u0000-\u001f]/u.test(conflictId)) {
      throw new LibraryApiError(400, "冲突记录标识无效。");
    }
    const body = await readJson(request, 16_000);
    const resolution = typeof body.resolution === "string" ? body.resolution.trim() : "";
    if (!VALID_RESOLUTIONS.has(resolution as StrmConflictResolution)) {
      throw new LibraryApiError(400, "不支持的冲突裁决动作。");
    }
    const deleteDiscardedCloud = body.deleteDiscardedCloud === true;
    const result = await resolveStrmConflict(accountId, conflictId, {
      resolution: resolution as StrmConflictResolution,
      deleteDiscardedCloud,
    });
    return Response.json(result);
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
