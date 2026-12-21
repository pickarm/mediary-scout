import type { NextRequest } from "next/server";
import { libraryAccount, readJson } from "../../../../lib/library-api";
import { resolveCurrentIsOwner } from "../../../../lib/settings-attention-server";
import {
  StrmRuntimeError,
  detectSettingsPathChangeOffer,
  getStrmRootSettingStatus,
  getStrmStore,
  saveStrmSettings,
  strmApiErrorResponse,
  type StrmSettingsUpdateInput,
} from "../../../../lib/strm-runtime";

export async function PUT(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const body = (await readJson(request, 64_000)) as StrmSettingsUpdateInput;
    if (body && typeof body === "object" && "strmRootDir" in body && body.strmRootDir !== undefined) {
      const isOwner = await resolveCurrentIsOwner();
      if (!isOwner) {
        throw new StrmRuntimeError(403, "仅站主可以修改全局本地 STRM 根目录。");
      }
    }
    const store = getStrmStore();
    const beforeSettings = await store.getSettings(accountId);
    const settings = await saveStrmSettings(accountId, body);
    const afterSettings = await store.getSettings(accountId);
    const [rootStatus, pathChangeOffer] = await Promise.all([
      getStrmRootSettingStatus({ accountId }),
      detectSettingsPathChangeOffer(accountId, beforeSettings, afterSettings, { store }).catch(() => null),
    ]);
    return Response.json({
      ok: true,
      settings,
      strmRoot: rootStatus.strmRoot,
      strmRootSource: rootStatus.source,
      envDefaultStrmRoot: rootStatus.envDefaultStrmRoot,
      sentinelHealthy: rootStatus.sentinelHealthy,
      sentinelMessage: rootStatus.sentinelMessage,
      ...(pathChangeOffer ? { pathChangeOffer } : {}),
    });
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
