import type { NextRequest } from "next/server";
import { libraryAccount, LibraryApiError, readJson } from "../../../../../../lib/library-api";
import {
  actOnStrmDeleteEvent,
  strmApiErrorResponse,
  type StrmDeleteEventAction,
} from "../../../../../../lib/strm-runtime";

const VALID_ACTIONS = new Set<StrmDeleteEventAction>([
  "approve_delete_cloud",
  "reject_restore_local",
]);

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const { id } = await context.params;
    const eventId = id?.trim() ?? "";
    if (!eventId || eventId.length > 200 || /[\u0000-\u001f]/u.test(eventId)) {
      throw new LibraryApiError(400, "删片审批记录标识无效。");
    }
    const body = await readJson(request, 16_000);
    const action = typeof body.action === "string" ? body.action.trim() : "";
    if (!VALID_ACTIONS.has(action as StrmDeleteEventAction)) {
      throw new LibraryApiError(400, "不支持的删片审批操作。");
    }
    const result = await actOnStrmDeleteEvent(accountId, eventId, action as StrmDeleteEventAction);
    return Response.json(result);
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
