import type { NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import { libraryAccount, LibraryApiError } from "../../../../lib/library-api";
import { listStrmDeleteEvents, strmApiErrorResponse } from "../../../../lib/strm-runtime";

export async function GET(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, false);
    const statusParam = (request.nextUrl.searchParams.get("status") ?? "pending").trim();
    if (statusParam !== "pending" && statusParam !== "all") {
      throw new LibraryApiError(400, "status 参数仅支持 pending 或 all。");
    }
    if (isDemoMode()) {
      return Response.json({ ok: true, items: [] });
    }
    const items = await listStrmDeleteEvents(accountId, statusParam);
    return Response.json({ ok: true, items });
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
