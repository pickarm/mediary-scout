import type { NextRequest } from "next/server";
import { libraryAccount, LibraryApiError, readJson } from "../../../../../lib/library-api";
import {
  deleteStrmMapping,
  strmApiErrorResponse,
  updateStrmMapping,
  type StrmMappingUpdateInput,
} from "../../../../../lib/strm-runtime";

function requireIdParam(raw: string | undefined): string {
  const value = raw?.trim() ?? "";
  if (!value || value.length > 200 || /[\u0000-\u001f]/u.test(value)) {
    throw new LibraryApiError(400, "目录映射标识无效。");
  }
  return value;
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const { id } = await context.params;
    const mappingId = requireIdParam(id);
    const body = (await readJson(request, 32_000)) as unknown as StrmMappingUpdateInput;
    const mapping = await updateStrmMapping(accountId, mappingId, body);
    return Response.json({ ok: true, mapping });
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const { id } = await context.params;
    const mappingId = requireIdParam(id);
    await deleteStrmMapping(accountId, mappingId);
    return Response.json({ ok: true });
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
