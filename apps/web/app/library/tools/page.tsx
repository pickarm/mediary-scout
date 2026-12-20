import { connection } from "next/server";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { AppSidebar } from "../../../components/app-sidebar";
import { LibraryToolsWorkspace } from "../../../components/library-tools-workspace";
import { libraryStorageChoices } from "../../../lib/library-storage-choices";
import { isDemoMode } from "../../../lib/demo-mode";
import {
  getWorkflowRepository,
  hasLoginPassword,
  isMultiUserEnabled,
  requireAuthenticatedAccountId,
  UnauthenticatedAccountError,
} from "../../../lib/workflow-runtime";

export default function LibraryToolsPage() {
  return (
    <Suspense fallback={<ToolsShell busy />}>
      <ToolsSurface />
    </Suspense>
  );
}

function ToolsShell({ busy = false }: { busy?: boolean }) {
  return (
    <div className="app-shell">
      <AppSidebar active="library-tools" />
      <main className="main product-main" aria-busy={busy}>
        <div className="section-heading library-heading">
          <div>
            <h1>片库工具</h1>
            <p>跨盘聚合 STRM 与 TMM 级刮削、剧集补缺巡查以及同片多画质去重清理</p>
          </div>
        </div>
      </main>
    </div>
  );
}

async function ToolsSurface() {
  await connection();
  if (!isDemoMode() && !isMultiUserEnabled() && process.env.MEDIA_TRACK_DESKTOP !== "1") {
    if ((await hasLoginPassword()) !== true) {
      redirect("/login");
    }
  }
  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId();
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) {
      redirect("/login");
    }
    throw error;
  }
  const rows = await getWorkflowRepository().listConnectedStorages(accountId);
  const storages = libraryStorageChoices(rows);

  return (
    <div className="app-shell">
      <AppSidebar active="library-tools" />
      <main className="main product-main">
        <div className="section-heading library-heading">
          <div>
            <h1>片库工具</h1>
            <p>跨盘聚合 STRM 与 TMM 级刮削、剧集补缺巡查以及同片多画质去重清理</p>
          </div>
        </div>
        <Suspense fallback={<div className="skeleton skeleton-heading" />}>
          <LibraryToolsWorkspace storages={storages} settingsHref="/settings" />
        </Suspense>
      </main>
    </div>
  );
}
