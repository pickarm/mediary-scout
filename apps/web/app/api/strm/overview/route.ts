import type { NextRequest } from "next/server";
import { createDefaultStrmSettings } from "@media-track/workflow/strm";
import { isDemoMode } from "../../../../lib/demo-mode";
import { libraryAccount } from "../../../../lib/library-api";
import {
  buildApiStrmSettingsView,
  getStrmOverview,
  resolveEnvDefaultStrmRoot,
  strmApiErrorResponse,
} from "../../../../lib/strm-runtime";

export async function GET(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, false);
    if (isDemoMode()) {
      const envDefault = resolveEnvDefaultStrmRoot();
      const source = process.env.MEDIA_TRACK_STRM_ROOT?.trim() ? "env" : "default";
      return Response.json({
        ok: true,
        strmRoot: envDefault,
        strmRootSource: source,
        envDefaultStrmRoot: envDefault,
        sentinelHealthy: true,
        sentinelMessage: "演示模式只读预览（不读写宿主机本地目录）。",
        counts: {
          mappingsEnabled: 0,
          entriesTotal: 0,
          scrapedDone: 0,
          pendingConflicts: 0,
          pendingDeletes: 0,
        },
        runningJob: null,
        settings: buildApiStrmSettingsView(createDefaultStrmSettings(accountId)),
        mappings: [],
      });
    }
    const overview = await getStrmOverview(accountId);
    return Response.json(overview);
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
