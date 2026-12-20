import type { NextRequest } from "next/server";
import { libraryAccount, LibraryApiError, readJson } from "../../../../../lib/library-api";
import { browseOpenListDirectory, strmApiErrorResponse } from "../../../../../lib/strm-runtime";

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const body = await readJson(request, 16_000);
    const rawPath = body.path === undefined ? "/" : body.path;
    if (typeof rawPath !== "string" || rawPath.length > 1000) {
      throw new LibraryApiError(400, "OpenList 目录路径无效。");
    }
    const refresh = body.refresh === true;
    const result = await browseOpenListDirectory(accountId, rawPath, { refresh });
    return Response.json(result);
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
