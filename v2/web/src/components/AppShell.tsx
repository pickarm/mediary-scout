import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { useSSEStatus } from "../api";
import { navigate, type RouteMatch } from "../router";
import type { NavItem } from "../types";
import { Icon } from "./Icons";

export const FALLBACK_NAV: NavItem[] = [
  { id: "search", label: "搜索", path: "/", icon: "search", group: "main", order: 10 },
  { id: "library", label: "媒体库", path: "/?tab=library", icon: "library", group: "main", order: 20 },
  { id: "activity", label: "活动", path: "/activity", icon: "activity", group: "main", order: 30 },
  { id: "notifications", label: "通知", path: "/notifications", icon: "bell", group: "main", order: 40 },
  { id: "assistant", label: "助手", path: "/assistant", icon: "sparkles", group: "main", order: 50 },
  { id: "library_manage", label: "库管理", path: "/library/manage", icon: "folder-cog", group: "tools", order: 60 },
  { id: "library_tools", label: "片库工具", path: "/library/tools", icon: "wrench", group: "tools", order: 70 },
  { id: "settings", label: "设置", path: "/settings", icon: "settings", group: "system", order: 80 },
  { id: "system", label: "系统信息", path: "/system", icon: "cpu", group: "system", order: 90 },
];

const GROUP_LABELS: Record<string, string> = {
  main: "核心导航",
  tools: "片库运维",
  system: "系统管理",
};

interface AppShellProps {
  route: RouteMatch;
  navItems: NavItem[];
  unreadCount: number;
  title: string;
  onOpenCommand: () => void;
  children: ComponentChildren;
}

function isNavActive(item: NavItem, route: RouteMatch): boolean {
  if (item.path === "/?tab=library") {
    return route.name === "home" && route.query.get("tab") === "library";
  }
  if (item.path === "/") {
    return (route.name === "home" && route.query.get("tab") !== "library") || route.name === "workspace" || route.name === "library-demo";
  }
  return route.pathname === item.path;
}

export function AppShell({ route, navItems, unreadCount, title, onOpenCommand, children }: AppShellProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const sseStatus = useSSEStatus();
  const items = navItems.length > 0 ? navItems : FALLBACK_NAV;

  const grouped = new Map<string, NavItem[]>();
  for (const item of [...items].sort((a, b) => a.order - b.order)) {
    const g = item.group || "main";
    const list = grouped.get(g) || [];
    list.push(item);
    grouped.set(g, list);
  }

  const sseLabel =
    sseStatus === "open" ? "实时已连接" : sseStatus === "connecting" ? "正在连接" : "等待重连";

  const go = (path: string) => {
    setMobileOpen(false);
    navigate(path);
  };

  return (
    <div class="shell">
      <aside class={`sidebar ${mobileOpen ? "open" : ""}`}>
        <div class="brand">
          <div class="brand-mark">影</div>
          <span class="brand-name">巡影</span>
          <span class="brand-tag">v2</span>
        </div>

        <nav class="nav-scroll">
          {[...grouped.entries()].map(([group, list]) => (
            <div key={group}>
              <div class="nav-group-label">{GROUP_LABELS[group] || "更多功能"}</div>
              <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                {list.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    class={`nav-item ${isNavActive(item, route) ? "active" : ""}`}
                    onClick={() => go(item.path)}
                  >
                    <Icon name={item.icon} />
                    <span>{item.label}</span>
                    {item.id === "notifications" && unreadCount > 0 && (
                      <span class="nav-badge">{unreadCount > 99 ? "99+" : unreadCount}</span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </nav>

        <div class="sidebar-foot">
          <span class="sse-pill">
            <span class={`dot ${sseStatus}`} />
            {sseLabel}
          </span>
          <span class="mono" style={{ fontSize: "11px" }}>Go 内嵌</span>
        </div>
      </aside>

      {mobileOpen && (
        <div
          class="drawer-backdrop"
          style={{ zIndex: 25 }}
          onClick={() => setMobileOpen(false)}
        />
      )}

      <div class="main-col">
        <header class="topbar">
          <button
            type="button"
            class="btn btn-ghost btn-icon mobile-menu-btn"
            aria-label="展开导航"
            onClick={() => setMobileOpen((v) => !v)}
          >
            <Icon name="menu" size={18} />
          </button>
          <div class="topbar-title">{title}</div>
          <button type="button" class="cmd-trigger" onClick={onOpenCommand}>
            <Icon name="search" size={14} />
            <span class="cmd-trigger-text">快搜作品或跳转页面...</span>
            <span class="kbd">Ctrl+K</span>
          </button>
        </header>

        <main class="page">{children}</main>
      </div>
    </div>
  );
}
