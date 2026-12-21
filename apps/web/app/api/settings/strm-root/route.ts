import type { NextRequest } from "next/server";
import { isDemoMode } from "../../../../lib/demo-mode";
import { libraryAccount, readJson } from "../../../../lib/library-api";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import {
  StrmRuntimeError,
  getStrmRootSettingStatus,
  saveStrmRootDirSetting,
  strmApiErrorResponse,
} from "../../../../lib/strm-runtime";

export async function GET(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, false);
    const [status, isOwner] = await Promise.all([
      getStrmRootSettingStatus({ accountId }),
      isDemoMode() ? Promise.resolve(false) : resolveCurrentIsOwner(),
    ]);
    return Response.json({
      ok: true,
      strmRoot: status.strmRoot,
      strmRootSource: status.source,
      configuredRoot: status.configuredRoot,
      envDefaultStrmRoot: status.envDefaultStrmRoot,
      sentinelHealthy: status.sentinelHealthy,
      sentinelMessage: status.sentinelMessage,
      canEdit: !isDemoMode() && isOwner,
    });
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}

export async function PUT(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const isOwner = await resolveCurrentIsOwner();
    if (!isOwner) {
      throw new StrmRuntimeError(403, "仅站主可以修改全局本地 STRM 根目录。");
    }
    const body = await readJson(request, 8_000);
    const rawDir = body.strmRootDir;
    if (typeof rawDir !== "string") {
      throw new StrmRuntimeError(400, "缺少有效的 strmRootDir 字符串参数。");
    }
    const status = await saveStrmRootDirSetting(rawDir, { accountId });
    return Response.json({
      ok: true,
      strmRoot: status.strmRoot,
      strmRootSource: status.source,
      configuredRoot: status.configuredRoot,
      envDefaultStrmRoot: status.envDefaultStrmRoot,
      sentinelHealthy: status.sentinelHealthy,
      sentinelMessage: status.sentinelMessage,
      ...(status.pathChangeOffer ? { pathChangeOffer: status.pathChangeOffer } : {}),
      canEdit: true,
    });
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
