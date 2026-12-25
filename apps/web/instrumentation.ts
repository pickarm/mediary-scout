import type { Instrumentation } from "next";

/**
 * Next.js instrumentation: runs once when the server process starts. We use it
 * to start the in-process queue worker so that a browser "获取" click actually
 * runs the workflow end-to-end (claim → run → persist → UI updates) without any
 * external poke. Node runtime only — the Edge runtime can't run the workflow.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") {
    return;
  }
  const { installSystemLogCapture } = await import("./lib/system-log-capture");
  installSystemLogCapture();
  const { recordSystemLog } = await import("./lib/system-log-store");

  // Opt-in outbound proxy: Node's built-in fetch (undici) ignores HTTP_PROXY /
  // HTTPS_PROXY on its own, so a self-hoster behind the GFW who sets them in
  // docker-compose still couldn't reach api.themoviedb.org directly (#68).
  // Install the env-driven dispatcher FIRST (before any outbound fetch) so TMDB /
  // PanSou / Prowlarr calls honor the proxy. No proxy env → installs nothing.
  const { configureHttpProxyFromEnv } = await import("./lib/http-proxy");
  const proxy = configureHttpProxyFromEnv();
  if (proxy.enabled) {
    console.log(`[instrumentation] outbound proxy enabled via env (${proxy.proxyDisplay})`);
  }
  // Fail fast + loud on a runtime misconfig (e.g. MEDIA_TRACK_AGENT_ADAPTER=real)
  // instead of booting a worker that can never drain the queue. Throwing here
  // aborts startup with a clear reason.
  const { validateRuntimeConfig } = await import("@media-track/workflow");
  validateRuntimeConfig(process.env);

  console.log("[instrumentation] register() — running startup migrations + worker");
  const { runStartupMigrations } = await import("./lib/workflow-runtime");
  await runStartupMigrations();
  const { startBackgroundWorker } = await import("./lib/background-worker");
  startBackgroundWorker();
  // Scan recovery has its own bounded timer so a long acquisition drain cannot starve it.
  const { startLibraryScanWorker } = await import("./lib/library-scan-worker");
  startLibraryScanWorker();
  const { startLibraryOrganizationWorker } = await import("./lib/library-organization-worker");
  startLibraryOrganizationWorker();
  const { startLibraryAutoOrganizationWorker } = await import("./lib/library-auto-organization-worker");
  startLibraryAutoOrganizationWorker();
  const { startLibraryPreparationWorker } = await import("./lib/library-preparation-worker");
  startLibraryPreparationWorker();
  const { startMessagingWorker } = await import("./lib/messaging/worker");
  startMessagingWorker();
  const { startDoubanSyncWorker } = await import("./lib/douban-sync-worker");
  startDoubanSyncWorker();
  const { startStrmWorker } = await import("./lib/strm-worker");
  startStrmWorker();
  const { startMediaServerAuditWorker } = await import("./lib/media-server-audit-worker");
  startMediaServerAuditWorker();
  const { startCommunityMaintenanceWorker } = await import("./lib/community-maintenance-worker");
  startCommunityMaintenanceWorker();
  const { startPan115LifeWorker } = await import("./lib/pan115-life-worker");
  startPan115LifeWorker();

  recordSystemLog({
    level: "info",
    category: "system",
    source: "server",
    action: "系统服务启动完成",
    message: proxy.enabled
      ? `已完成启动迁移并拉起全部后台工作线程（已启用出站代理：${proxy.proxyDisplay}）。`
      : "已完成启动迁移并拉起全部后台工作线程。",
  });
}

export const onRequestError: Instrumentation.onRequestError = async (
  error,
  request,
  context,
): Promise<void> => {
  if (process.env.NEXT_RUNTIME !== "nodejs") {
    return;
  }
  try {
    const { recordSystemLog } = await import("./lib/system-log-store");
    const { describeOperationFromRequest } = await import("./lib/system-log-redact");
    const err = error instanceof Error ? error : null;
    const digest =
      error && typeof error === "object" && "digest" in error && typeof error.digest === "string"
        ? error.digest
        : undefined;
    const described = describeOperationFromRequest(
      request.method,
      request.path,
      context.routeType === "action",
    );
    recordSystemLog({
      level: "error",
      category: described.category,
      source: "request-error",
      action: `${described.action}出错`,
      message: err?.message || String(error ?? "服务端请求异常"),
      method: request.method,
      path: request.path,
      ...(err?.name ? { errorName: err.name } : {}),
      ...(digest ? { errorDigest: digest } : {}),
      ...(err?.stack ? { stack: err.stack } : {}),
      context: {
        routerKind: context.routerKind,
        routePath: context.routePath,
        routeType: context.routeType,
        ...(context.renderSource ? { renderSource: context.renderSource } : {}),
      },
    });
  } catch {
    // 错误记录自身失败不得干扰 Next.js 默认错误处理
  }
};
