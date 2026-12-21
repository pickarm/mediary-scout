import { connection } from "next/server";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { AppSidebar } from "../../components/app-sidebar";
import { AssistantChat } from "../../components/assistant-chat";
import { isDemoMode } from "../../lib/demo-mode";
import {
  hasLoginPassword,
  isMultiUserEnabled,
  resolveGlobalWorkspace,
  UNAUTHENTICATED_ACCOUNT_ID,
} from "../../lib/workflow-runtime";

export default function AssistantPage({
  searchParams,
}: {
  searchParams: Promise<{ w?: string }>;
}) {
  return (
    <Suspense fallback={<AssistantShell />}>
      <AssistantSurface searchParams={searchParams} />
    </Suspense>
  );
}

function AssistantShell() {
  return (
    <div className="app-shell">
      <AppSidebar active="assistant" />
      <main className="main product-main" aria-busy="true" />
    </div>
  );
}

async function AssistantSurface({ searchParams }: { searchParams: Promise<{ w?: string }> }) {
  await connection();
  if (!isDemoMode() && !isMultiUserEnabled() && process.env.MEDIA_TRACK_DESKTOP !== "1") {
    if ((await hasLoginPassword()) !== true) {
      redirect("/login");
    }
  }
  const { w } = await searchParams;
  const workspace = await resolveGlobalWorkspace(w);
  if (!isDemoMode() && isMultiUserEnabled() && workspace.accountId === UNAUTHENTICATED_ACCOUNT_ID) {
    redirect("/login");
  }

  return (
    <div className="app-shell">
      <AppSidebar
        active="assistant"
        basePath={workspace.basePath}
        activeStorageId={workspace.activeStorageId}
      />
      <main className="main product-main">
        <div className="section-heading library-heading">
          <div>
            <h1>AI 助手</h1>
            <p>统一智能体对话工作台：查库补缺、追更搜片、任务排障、链接直转与专职 AI 配置管家</p>
          </div>
        </div>
        <AssistantChat />
      </main>
    </div>
  );
}
