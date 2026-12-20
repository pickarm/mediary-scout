import type { NextRequest } from "next/server";
import { libraryAccount, readJson } from "../../../../../lib/library-api";
import {
  autoAlignStrmMappings,
  strmApiErrorResponse,
  type StrmAutoAlignInput,
} from "../../../../../lib/strm-runtime";

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const body = (await readJson(request, 32_000)) as unknown as StrmAutoAlignInput;
    const result = await autoAlignStrmMappings(accountId, body);
    return Response.json(result);
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
