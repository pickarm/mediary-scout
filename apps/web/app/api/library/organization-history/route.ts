import type { NextRequest } from "next/server";
import {
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  emitLibraryTaskLog,
  OrganizationAuthorizationError,
  type OrganizationHistoryStatusFilter,
} from "@media-track/workflow/library";
import { apiErrorResponse, libraryAccount, LibraryApiError, parseLimit, readJson, requireString } from "../../../../lib/library-api";
import {
  getLibraryOrganizationService,
  getStorageActiveOrganizationWork,
  LibraryOrganizationRuntimeError,
  stopLibraryOrganizationForStorage,
} from "../../../../lib/library-organization-runtime";
import { wakeLibraryOrganizationWorker } from "../../../../lib/library-organization-worker";
import { getLibraryReadOrganizationService } from "../../../../lib/library-read-runtime";
import { getLibraryReadServices } from "../../../../lib/library-runtime";

const ALLOWED_STATUSES = new Set<OrganizationHistoryStatusFilter>(["all", "active", "planned", "running", "verified", "failed"]);

export async function GET(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request);
    const params = request.nextUrl.searchParams;
    const storageId = requireString(params.get("storageId"), "网盘");
    const pageRaw = params.get("page");
    let page = 1;
    if (pageRaw !== null && pageRaw.trim() !== "") {
      const parsed = Number(pageRaw);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 10_000) {
        throw new LibraryApiError(400, "页码须为 1 到 10000 的整数。");
      }
      page = parsed;
    }
    const pageSize = parseLimit(params.get("pageSize"), 20, 100);
    const statusRaw = (params.get("status") ?? "all").trim();
    if (!ALLOWED_STATUSES.has(statusRaw as OrganizationHistoryStatusFilter)) {
      throw new LibraryApiError(400, "整理状态筛选无效。");
    }
    const status = statusRaw as OrganizationHistoryStatusFilter;

    const [{ store, scope }, { pool }] = await Promise.all([
      getLibraryReadOrganizationService(accountId, storageId),
      getLibraryReadServices({ accountId, connectedStorageId: storageId }),
    ]);

    const [historyPage, activeWork, haltNotice] = await Promise.all([
      store.listOperationHistory(scope, { page, pageSize, status }),
      getStorageActiveOrganizationWork(pool, scope),
      store.getLatestHaltState(scope, DEFAULT_MAX_CONSECUTIVE_FAILURES),
    ]);

    const hasActiveWork = activeWork.hasActiveWork;
    const stage = activeWork.stage;

    return Response.json({
      ...historyPage,
      activeSummary: {
        hasActiveWork,
        stage,
        latestScanTask: activeWork.latestScanTask,
        activePlanCount: activeWork.activePlanCount,
        pendingConfirmCount: activeWork.pendingConfirmCount,
        haltNotice,
      },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const body = await readJson(request);
    if (Object.keys(body).some((key) => key !== "storageId" && key !== "action")) {
      throw new LibraryApiError(400, "请求包含不支持的字段。");
    }
    const storageId = requireString(body.storageId, "网盘");
    if (body.action === "stop") {
      const result = await stopLibraryOrganizationForStorage(accountId, storageId);
      return Response.json(result);
    }
    if (body.action !== "retry_failed") {
      throw new LibraryApiError(400, "整理记录操作无效。");
    }
    const service = await getLibraryOrganizationService(accountId, storageId);
    const failedPlans = await service.store.listFailedPlans(service.scope, 20);
    const now = new Date().toISOString();
    let retriedPlans = 0;
    let skippedStalePlans = 0;
    for (const plan of failedPlans) {
      const fullPlan = await service.store.get(service.scope, plan.taskId, plan.operationKey);
      if (!fullPlan) {
        skippedStalePlans += 1;
        continue;
      }
      try {
        await service.store.authorizeExecution(fullPlan);
      } catch (error) {
        if (error instanceof OrganizationAuthorizationError) {
          await service.store.abandonStalePlan(
            service.scope,
            plan.taskId,
            plan.operationKey,
            error.message,
            now,
          );
          skippedStalePlans += 1;
          continue;
        }
        throw error;
      }
      if (await service.store.requestExecution(service.scope, plan.taskId, plan.operationKey, now)) {
        retriedPlans += 1;
      }
    }
    if (retriedPlans > 0) {
      emitLibraryTaskLog({
        accountId: service.scope.accountId,
        connectedStorageId: service.scope.connectedStorageId,
        stage: "organize",
        level: "info",
        message: `已重新提交 ${retriedPlans} 个失败整理清单，开始重试…`,
      });
      wakeLibraryOrganizationWorker();
    }
    return Response.json({ retriedPlans, skippedStalePlans, accepted: retriedPlans > 0 });
  } catch (error) {
    if (error instanceof LibraryOrganizationRuntimeError) {
      return Response.json(
        { error: error.message },
        { status: error.code === "storage_not_found" ? 404 : error.code === "credentials_invalid" ? 403 : 409 },
      );
    }
    return apiErrorResponse(error);
  }
}
