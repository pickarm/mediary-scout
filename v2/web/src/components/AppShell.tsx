import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useSSEStatus } from "../api";
import { navigate, type RouteMatch } from "../router";
import type { NavItem } from "../types";
import { Icon } from "./Icons";

export const FALLBACK_NAV: NavItem[] = [
  { id: "search", label: "搜索", path: "/", icon: "search", group: "main", order: 10 },
  { id: "library", label: "媒体库", path: "/?tab=library", icon: "library", group: "main", order: 20 },
  { id: "library_manage", label: "库管理", path: "/library/manage", icon: "folder-cog", group: "main", order: 30 },
  { id: "library_tools", label: "片库工具", path: "/library/tools", icon: "wrench", group: "main", order: 40 },
  { id: "assistant", label: "AI 助手", path: "/assistant", icon: "sparkles", group: "main", order: 50 },
  { id: "notifications", label: "通知", path: "/notifications", icon: "bell", group: "main", order: 60 },
  { id: "activity", label: "活动", path: "/activity", icon: "activity", group: "system", order: 70 },
  { id: "system", label: "系统信息", path: "/system", icon: "cpu", group: "system", order: 80 },
  { id: "settings", label: "设置", path: "/settings", icon: "settings", group: "system", order: 90 },
];

type FarmTime = "day" | "dusk";
type FarmSeason = "spring" | "summer" | "autumn" | "winter";
const SEASONS: FarmSeason[] = ["spring", "summer", "autumn", "winter"];
const SEASON_LABELS: Record<FarmSeason, string> = {
  spring: "春",
  summer: "夏",
  autumn: "秋",
  winter: "冬",
};

function defaultFarmTime(): FarmTime {
  const saved = window.localStorage.getItem("xunying_farm_time");
  if (saved === "day" || saved === "dusk") return saved;
  const h = new Date().getHours();
  return h >= 6 && h < 18 ? "day" : "dusk";
}

function defaultFarmSeason(): FarmSeason {
  const saved = window.localStorage.getItem("xunying_farm_season");
  if (saved === "spring" || saved === "summer" || saved === "autumn" || saved === "winter") return saved;
  const m = new Date().getMonth() + 1;
  if (m >= 3 && m <= 5) return "spring";
  if (m >= 6 && m <= 8) return "summer";
  if (m >= 9 && m <= 11) return "autumn";
  return "winter";
}

export function FarmBackdrop() {
  return (
    <div class="farm-backdrop" aria-hidden="true">
      <div class="farm-stars" />
      <div class="farm-sun" />
      <div class="farm-cloud c1" />
      <div class="farm-cloud c2" />
      <div class="farm-cloud c3" />
      <div class="farm-hills" />
      <div class="farm-fence" />
      <div class="farm-ground">
        <div class="farm-flowers" />
      </div>
    </div>
  );
}

interface AppShellProps {
  route: RouteMatch;
  navItems: NavItem[];
  unreadCount: number;
  errorUnreadCount?: number;
  title: string;
  onOpenCommand: () => void;
  children: ComponentChildren;
}

function isPathActive(path: string, route: RouteMatch): boolean {
  if (path === "/?tab=library") {
    return route.name === "home" && route.query.get("tab") === "library";
  }
  if (path === "/") {
    return (route.name === "home" && route.query.get("tab") !== "library") || route.name === "workspace" || route.name === "library-demo";
  }
  return route.pathname === path || route.pathname.startsWith(path + "/");
}

export function AppShell({
  route,
  unreadCount,
  errorUnreadCount = 0,
  title,
  onOpenCommand,
  children,
}: AppShellProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [farmTime, setFarmTime] = useState<FarmTime>(() => defaultFarmTime());
  const [farmSeason, setFarmSeason] = useState<FarmSeason>(() => defaultFarmSeason());
  const sseStatus = useSSEStatus();

  useEffect(() => {
    document.documentElement.setAttribute("data-farm-time", farmTime);
    window.localStorage.setItem("xunying_farm_time", farmTime);
  }, [farmTime]);

  useEffect(() => {
    document.documentElement.setAttribute("data-farm-season", farmSeason);
    window.localStorage.setItem("xunying_farm_season", farmSeason);
  }, [farmSeason]);

  const sseLabel =
    sseStatus === "open" ? "实时已连" : sseStatus === "connecting" ? "连接中" : "等待重连";

  const go = (path: string) => {
    setMobileOpen(false);
    navigate(path);
  };

  const mainNav = [
    { id: "search", label: "搜索", path: "/", icon: "search" },
    { id: "library", label: "媒体库", path: "/?tab=library", icon: "library" },
    { id: "library_manage", label: "库管理", path: "/library/manage", icon: "folder-cog" },
    { id: "library_tools", label: "片库工具", path: "/library/tools", icon: "wrench" },
    { id: "assistant", label: "AI 助手", path: "/assistant", icon: "sparkles" },
    { id: "notifications", label: "通知", path: "/notifications", icon: "bell" },
  ];

  const cycleSeason = () => {
    const idx = SEASONS.indexOf(farmSeason);
    setFarmSeason(SEASONS[(idx + 1) % SEASONS.length]);
  };

  return (
    <>
      <FarmBackdrop />
      <div class="shell">
        <aside class={`sidebar ${mobileOpen ? "open" : ""}`}>
          <div class="brand">
            <div class="brand-mark">影</div>
            <div class="brand-copy">
              <span class="brand-name">巡影 · Mediary</span>
              <span class="brand-sub">多网盘媒体庄园</span>
            </div>
          </div>

          <div class="sidebar-search-slot">
            <button type="button" class="sidebar-search-btn" onClick={onOpenCommand}>
              <Icon name="search" size={14} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>快搜作品或页面...</span>
              <span class="kbd">Ctrl+K</span>
            </button>
          </div>

          <nav class="nav-scroll" aria-label="主导航">
            {mainNav.map((item) => (
              <button
                key={item.id}
                type="button"
                class={`nav-item ${isPathActive(item.path, route) ? "active" : ""}`}
                onClick={() => go(item.path)}
              >
                <Icon name={item.icon} />
                <span>{item.label}</span>
                {item.id === "notifications" && unreadCount > 0 && (
                  <span class="nav-badge">{unreadCount > 99 ? "99+" : unreadCount}</span>
                )}
              </button>
            ))}
          </nav>

          <div class="sidebar-footer">
            <button
              type="button"
              class={`nav-item nav-secondary ${isPathActive("/activity", route) ? "active" : ""}`}
              onClick={() => go("/activity")}
            >
              <Icon name="activity" size={15} />
              <span>活动</span>
            </button>
            <button
              type="button"
              class={`nav-item nav-secondary ${isPathActive("/system", route) ? "active" : ""}`}
              onClick={() => go("/system")}
            >
              <Icon name="cpu" size={15} />
              <span>系统信息</span>
              {errorUnreadCount > 0 && (
                <span class="nav-badge">{errorUnreadCount > 99 ? "99+" : errorUnreadCount}</span>
              )}
            </button>

            <button
              type="button"
              class={`settings-card-link ${isPathActive("/settings", route) ? "active" : ""}`}
              onClick={() => go("/settings")}
            >
              <span class="settings-card-icon">
                <Icon name="settings" size={16} />
              </span>
              <span class="settings-card-copy">
                <strong>设置</strong>
                <span>网盘 · 偏好 · 更新</span>
              </span>
            </button>

            <div class="sidebar-foot-meta">
              <span class="sse-pill">
                <span class={`dot ${sseStatus}`} />
                {sseLabel}
              </span>
              <div class="theme-toggle-group">
                <button
                  type="button"
                  class="theme-mini-btn"
                  title="切换星露谷昼/夕模式"
                  onClick={() => setFarmTime((t) => (t === "day" ? "dusk" : "day"))}
                >
                  {farmTime === "day" ? "昼" : "夕"}
                </button>
                <button
                  type="button"
                  class="theme-mini-btn"
                  title="切换庄园季节"
                  onClick={cycleSeason}
                >
                  {SEASON_LABELS[farmSeason]}
                </button>
              </div>
            </div>
          </div>
        </aside>

        {mobileOpen && (
          <div class="drawer-backdrop" style={{ zIndex: 25 }} onClick={() => setMobileOpen(false)} />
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
    </>
  );
}
