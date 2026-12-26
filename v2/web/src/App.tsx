import { Component, type ComponentChildren } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import { apiFetch, reportClientLog, startGlobalSSE, useSSE } from "./api";
import { navigate, useRoute } from "./router";
import type { NotificationMeta, RegistrySnapshot, SystemLogMeta } from "./types";
import { AppShell, FALLBACK_NAV, FarmBackdrop } from "./components/AppShell";
import { CommandPalette } from "./components/CommandPalette";
import { LoginView } from "./views/LoginView";
import { MediaGrid } from "./views/MediaGrid";
import { ShowDetail } from "./views/ShowDetail";
import { AutoForm } from "./views/AutoForm";
import { LiveConsole } from "./views/LiveConsole";
import { ChatDrawer } from "./views/ChatDrawer";

class ErrorBoundary extends Component<{ children: ComponentChildren }, { hasError: boolean; message: string }> {
  state = { hasError: false, message: "" };

  static getDerivedStateFromError(err: Error) {
    return { hasError: true, message: err?.message || "页面渲染发生异常" };
  }

  componentDidCatch(err: Error) {
    reportClientLog("error", `[边界捕获] ${err?.message || "未知渲染错误"}`);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div class="login-shell">
          <div class="login-card col">
            <h1 class="h1">页面遇到了一点小问题</h1>
            <div class="alert alert-err">{this.state.message}</div>
            <div class="row">
              <button
                type="button"
                class="btn btn-primary"
                onClick={() => {
                  this.setState({ hasError: false, message: "" });
                  navigate("/");
                }}
              >
                返回首页
              </button>
              <button type="button" class="btn" onClick={() => window.location.reload()}>
                刷新页面
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const ROUTE_TITLES: Record<string, string> = {
  home: "搜索与媒体库",
  workspace: "网盘工作区",
  "library-demo": "演示海报墙",
  show: "作品详情",
  "foreign-work": "异作品确认",
  settings: "系统设置",
  activity: "活动与队列",
  notifications: "通知中心",
  "library-manage": "库管理",
  "library-tools": "片库工具",
  system: "系统信息",
  assistant: "AI 助手",
};

export function App() {
  const route = useRoute();
  const [registry, setRegistry] = useState<RegistrySnapshot>({
    drives: [],
    plugins: [],
    jobs: [],
    actions: [],
    nav: [],
  });
  const [unreadCount, setUnreadCount] = useState(0);
  const [errorUnreadCount, setErrorUnreadCount] = useState(0);
  const [cmdOpen, setCmdOpen] = useState(false);

  const loadRegistry = useCallback(async () => {
    const res = await apiFetch<RegistrySnapshot>("/api/meta/registry", { skipAuthRedirect: true });
    if (res.ok && res.data) setRegistry(res.data);
  }, []);

  const loadNotificationsMeta = useCallback(async () => {
    const [nRes, eRes] = await Promise.all([
      apiFetch<NotificationMeta>("/api/notifications/meta"),
      apiFetch<SystemLogMeta>("/api/system/logs/meta", { skipAuthRedirect: true }),
    ]);
    if (nRes.ok && nRes.data) setUnreadCount(nRes.data.unreadCount || 0);
    if (eRes.ok && eRes.data) setErrorUnreadCount(eRes.data.unreadCount || 0);
  }, []);

  useEffect(() => {
    void loadRegistry();
  }, [loadRegistry]);

  useEffect(() => {
    if (route.name === "login") return;
    startGlobalSSE();
    void loadNotificationsMeta();
  }, [route.name, loadNotificationsMeta]);

  useSSE(
    useCallback(() => {
      void loadNotificationsMeta();
    }, [loadNotificationsMeta]),
    ["notification"],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (route.name !== "login") setCmdOpen((v) => !v);
      }
      if (e.key === "Escape") setCmdOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [route.name]);

  const navItems = registry.nav && registry.nav.length > 0 ? registry.nav : FALLBACK_NAV;

  if (route.name === "login") {
    return (
      <ErrorBoundary>
        <FarmBackdrop />
        <LoginView
          onAuthed={() => {
            void loadRegistry();
            void loadNotificationsMeta();
          }}
        />
      </ErrorBoundary>
    );
  }

  let view: ComponentChildren;
  switch (route.name) {
    case "home":
      view = <MediaGrid mode="home" initialTab={route.query.get("tab") || undefined} />;
      break;
    case "workspace":
      view = <MediaGrid mode="workspace" storageId={route.params.storageId} />;
      break;
    case "library-demo":
      view = <MediaGrid mode="demo" />;
      break;
    case "show":
      view = <ShowDetail mode="show" tmdbId={route.params.tmdbId} mediaTypeHint={route.query.get("type") || undefined} />;
      break;
    case "foreign-work":
      view = <ShowDetail mode="foreign" workflowRunId={route.params.workflowRunId} />;
      break;
    case "settings":
      view = <AutoForm drives={registry.drives} plugins={registry.plugins} onRefreshRegistry={() => void loadRegistry()} />;
      break;
    case "activity":
      view = <LiveConsole mode="activity" />;
      break;
    case "notifications":
      view = <LiveConsole mode="notifications" onNotificationsChanged={() => void loadNotificationsMeta()} />;
      break;
    case "library-manage":
      view = <LiveConsole mode="library-manage" />;
      break;
    case "library-tools":
      view = <LiveConsole mode="library-tools" />;
      break;
    case "system":
      view = <LiveConsole mode="system" />;
      break;
    case "assistant":
      view = <ChatDrawer />;
      break;
  }

  const topTitle =
    route.name === "home"
      ? route.query.get("tab") === "library"
        ? "媒体库"
        : "搜索与发现"
      : ROUTE_TITLES[route.name] || "巡影 v2";

  return (
    <ErrorBoundary>
      <AppShell
        route={route}
        navItems={navItems}
        unreadCount={unreadCount}
        errorUnreadCount={errorUnreadCount}
        title={topTitle}
        onOpenCommand={() => setCmdOpen(true)}
      >
        {view}
      </AppShell>
      <CommandPalette open={cmdOpen} navItems={navItems} onClose={() => setCmdOpen(false)} />
    </ErrorBoundary>
  );
}
