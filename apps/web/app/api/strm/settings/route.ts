import type { NextRequest } from "next/server";
import { libraryAccount, readJson } from "../../../../lib/library-api";
import {
  saveStrmSettings,
  strmApiErrorResponse,
  type StrmSettingsUpdateInput,
} from "../../../../lib/strm-runtime";

export async function PUT(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const body = (await readJson(request, 64_000)) as StrmSettingsUpdateInput;
    const settings = await saveStrmSettings(accountId, body);
    return Response.json({ ok: true, settings });
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
