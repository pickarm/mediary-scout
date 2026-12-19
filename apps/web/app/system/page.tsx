import { connection } from "next/server";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { globalNavHref } from "@media-track/workflow";
import { AppSidebar } from "../../components/app-sidebar";
import { GitHubNameplate } from "../../components/github-nameplate";
import { SystemInfoPanel } from "../../components/system-info-panel";
import { SystemWorkspace, type SystemPageTab } from "../../components/system-logs-panel";
import type { SystemErrorMetaResponse } from "../../components/system-error-nav-badge";
import { isDemoMode } from "../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../lib/settings-attention-server";
import { collectSystemInfo } from "../../lib/system-info-server";
import { getSystemErrorMeta, SYSTEM_ERRORS_LAST_SEEN_KEY } from "../../lib/system-log-store";
import {
  getWorkflowRepository,
  hasLoginPassword,
  isMultiUserEnabled,
  resolveGlobalWorkspace,
  UNAUTHENTICATED_ACCOUNT_ID,
} from "../../lib/workflow-runtime";

function parseInitialTab(raw: string | undefined): SystemPageTab {
  if (raw === "runtime") return "runtime";
  if (raw === "errors") return "errors";
  return "overview";
}

export default function SystemPage({
  searchParams,
}: {
  searchParams: Promise<{ w?: string; tab?: string }>;
}) {
  return (
    <Suspense fallback={<SystemShell />}>
      <SystemSurface searchParams={searchParams} />
    </Suspense>
  );
}

function SystemShell() {
  return (
    <div className="app-shell">
      <AppSidebar active="system" />
      <main className="main product-main" aria-busy="true" />
    </div>
  );
}

async function SystemSurface({
  searchParams,
}: {
  searchParams: Promise<{ w?: string; tab?: string }>;
}) {
  await connection();
  if (!isDemoMode() && !isMultiUserEnabled() && process.env.MEDIA_TRACK_DESKTOP !== "1") {
    if ((await hasLoginPassword()) !== true) {
      redirect("/login");
    }
  }
  const { w, tab } = await searchParams;
  const workspace = await resolveGlobalWorkspace(w);
  if (!isDemoMode() && workspace.accountId === UNAUTHENTICATED_ACCOUNT_ID) {
    redirect("/login");
  }

  const demo = isDemoMode();
  const canViewInfraDetails = demo ? false : await resolveCurrentIsOwner();
  const [snapshot, initialErrorMeta] = await Promise.all([
    collectSystemInfo({
      accountId: workspace.accountId,
      canViewInfraDetails,
    }),
    canViewInfraDetails
      ? (async (): Promise<SystemErrorMetaResponse | null> => {
          try {
            const repository = getWorkflowRepository();
            const lastSeenRaw = await repository.getAccountSetting(
              workspace.accountId,
              SYSTEM_ERRORS_LAST_SEEN_KEY,
            );
            const lastSeenAt =
              lastSeenRaw && Number.isFinite(Date.parse(lastSeenRaw)) ? lastSeenRaw : null;
            const meta = await getSystemErrorMeta(lastSeenAt);
            return {
              unreadCount: meta.unreadCount,
              latestAt: meta.latestAt,
              latestSummary: meta.latestSummary,
              lastSeenAt,
              totalRecentErrors: meta.totalRecentErrors,
            };
          } catch {
            // 磁盘日志异常或瞬时 IO 故障时降级为 null，不拖垮整个系统信息页 SSR
            return null;
          }
        })()
      : Promise.resolve(null),
  ]);

  const libraryHref = workspace.basePath === "/" ? "/?tab=library" : `${workspace.basePath}?tab=library`;
  const settingsBase = globalNavHref("/settings", workspace.activeStorageId);
  const settingsUpdateHref = `${settingsBase}${settingsBase.includes("?") ? "&" : "?"}tab=update`;
  const initialTab = parseInitialTab(tab);

  return (
    <div className="app-shell">
      <AppSidebar active="system" basePath={workspace.basePath} activeStorageId={workspace.activeStorageId} />
      <main className="main product-main">
        <div className="section-heading library-heading">
          <div>
            <h1>系统信息</h1>
            <p>查看数据库连接、Redis 缓存、系统版本、运行时间、入库统计与运行/错误日志</p>
          </div>
        </div>
        <SystemWorkspace
          initialTab={initialTab}
          canViewLogs={canViewInfraDetails}
          isDemo={demo}
          initialErrorMeta={initialErrorMeta}
          overviewContent={
            <SystemInfoPanel
              initial={snapshot}
              libraryHref={libraryHref}
              settingsUpdateHref={settingsUpdateHref}
            />
          }
        />
        <GitHubNameplate />
      </main>
    </div>
  );
}
