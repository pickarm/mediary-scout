import type { NextRequest } from "next/server";
import { libraryAccount, readJson } from "../../../../lib/library-api";
import {
  createStrmMapping,
  strmApiErrorResponse,
  type StrmMappingCreateInput,
} from "../../../../lib/strm-runtime";

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const body = (await readJson(request, 32_000)) as unknown as StrmMappingCreateInput;
    const mapping = await createStrmMapping(accountId, body);
    return Response.json({ ok: true, mapping }, { status: 201 });
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
