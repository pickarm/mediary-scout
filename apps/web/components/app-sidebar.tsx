import { Suspense } from "react";
import Link from "next/link";
import { Activity, Aperture, Bell, Bot, Library, Server, Settings, Wrench } from "lucide-react";
import { resolveIsDesktop } from "../lib/workflow-runtime";
import { globalNavHref } from "@media-track/workflow";
import { SearchNavLink } from "./search-memory";
import { ActivityNavBadge } from "./activity-nav-badge";
import { NotificationsNavBadge } from "./notifications-nav-badge";
import { SettingsAttentionBadge } from "./settings-attention-badge";
import { SystemErrorNavBadge } from "./system-error-nav-badge";
import { AccountIdentityLoader } from "./account-identity-loader";
import { GlobalQuickSearch } from "./global-quick-search";
import styles from "./app-sidebar.module.css";

async function OwnerSystemErrorBadge({ visibleWhen }: { visibleWhen: "mobile" | "desktop" }) {
  try {
    const [{ connection }, { isDemoMode }, { resolveCurrentIsOwner }] = await Promise.all([
      import("next/server"),
      import("../lib/demo-mode"),
      import("../lib/settings-attention-server"),
    ]);
    await connection();
    if (isDemoMode()) return null;
    const isOwner = await resolveCurrentIsOwner();
    if (!isOwner) return null;
    return <SystemErrorNavBadge visibleWhen={visibleWhen} />;
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) {
      throw error;
    }
    return null;
  }
}

export function AppSidebar({
  active,
  searchQuery = "",
  basePath = "/",
  activeStorageId,
}: {
  active:
    | "search"
    | "library"
    | "library-manage"
    | "library-tools"
    | "assistant"
    | "notifications"
    | "activity"
    | "system"
    | "settings"
    | "none";
  searchQuery?: string;
  /** Tree model: the active workspace path ("/w/<id>" or "/") so the search/library
   *  tabs keep you in the workspace you're viewing. */
  basePath?: string;
  /** The active non-primary drive id (undefined = primary). Global links
   *  (通知/活动/设置) carry it as `?w` so leaving a workspace keeps the drive. */
  activeStorageId?: string | undefined;
}) {
  return (
    <aside className="sidebar">
      <style>{`
        @media (max-width: 860px) {
          .sidebar > nav .nav-list {
            overflow-x: auto;
            scrollbar-width: none;
            justify-content: space-between;
          }
          .sidebar > nav .nav-list::-webkit-scrollbar {
            display: none;
          }
          .sidebar > nav .nav-item {
            min-width: 44px;
            padding: 4px;
            font-size: 10px;
          }
        }
      `}</style>
      <div className="brand">
        <span className="brand-mark">
          <Aperture size={18} aria-hidden />
        </span>
        <span className="brand-copy">
          <strong>巡影 · Mediary Scout</strong>
          <span>多网盘媒体 agent</span>
        </span>
      </div>

      {/* Account identity — mobile top-bar copy (desktop keeps the footer one).
          Single-user/demo → AccountIdentityLoader returns null → empty. */}
      <Suspense fallback={null}>
        <div className="sidebar-top-identity">
          <AccountIdentityLoader />
        </div>
      </Suspense>

      <div className={styles.quickSearchSlot}>
        <GlobalQuickSearch storageId={activeStorageId} basePath={basePath} />
      </div>

      <nav aria-label="主导航">
        <ul className="nav-list">
          <li>
            <SearchNavLink active={active === "search"} knownQuery={searchQuery} basePath={basePath} />
          </li>
          <li>
            <Link
              className={`nav-item ${active === "library" ? "is-active" : ""}`}
              href={`${basePath}?tab=library`}
            >
              <Library size={16} aria-hidden />
              媒体库
            </Link>
          </li>
          <li>
            <Link
              className={`nav-item ${active === "library-manage" ? "is-active" : ""}`}
              href="/library/manage"
            >
              <Library size={16} aria-hidden />
              库管理
            </Link>
          </li>
          <li>
            <Link
              className={`nav-item ${active === "library-tools" ? "is-active" : ""}`}
              href="/library/tools"
            >
              <Wrench size={16} aria-hidden />
              片库工具
            </Link>
          </li>
          <li>
            <Link
              className={`nav-item ${active === "assistant" ? "is-active" : ""}`}
              href={globalNavHref("/assistant", activeStorageId)}
            >
              <Bot size={16} aria-hidden />
              AI 助手
            </Link>
          </li>
          <li>
            <Link
              className={`nav-item ${active === "notifications" ? "is-active" : ""}`}
              href={globalNavHref("/notifications", activeStorageId)}
            >
              <Bell size={16} aria-hidden />
              通知
              <NotificationsNavBadge storageId={activeStorageId} />
            </Link>
          </li>
          {/* 活动 + 设置 are secondary: on desktop they live in the footer; on the
              mobile top bar (footer hidden) they surface as nav items here. */}
          <li className="nav-activity-item">
            <Link
              className={`nav-item ${active === "activity" ? "is-active" : ""}`}
              href={globalNavHref("/activity", activeStorageId)}
            >
              <Activity size={16} aria-hidden />
              活动
              <ActivityNavBadge storageId={activeStorageId} />
            </Link>
          </li>
          <li className="nav-system-item">
            <Link
              className={`nav-item ${active === "system" ? "is-active" : ""}`}
              href={globalNavHref("/system", activeStorageId)}
            >
              <Server size={16} aria-hidden />
              系统信息
              <Suspense fallback={null}>
                <OwnerSystemErrorBadge visibleWhen="mobile" />
              </Suspense>
            </Link>
          </li>
          <li className="nav-settings-item">
            <Link
              className={`nav-item ${active === "settings" ? "is-active" : ""}`}
              href={globalNavHref("/settings", activeStorageId)}
            >
              <Settings size={16} aria-hidden />
              设置
              <SettingsAttentionBadge storageId={activeStorageId} visibleWhen="mobile" />
            </Link>
          </li>
        </ul>
      </nav>

      <div className="sidebar-footer">
        {/* Account identity (multi-user only) — who am I + 改密码/登出/账号管理. In
            Suspense so its DB read never blocks the shell. */}
        <Suspense fallback={null}>
          <AccountIdentityLoader />
        </Suspense>
        <Link
          className={`nav-item nav-secondary ${active === "activity" ? "is-active" : ""}`}
          href={globalNavHref("/activity", activeStorageId)}
        >
          <Activity size={16} aria-hidden />
          活动
          <ActivityNavBadge storageId={activeStorageId} />
        </Link>
        <Link
          className={`nav-item nav-secondary ${active === "system" ? "is-active" : ""}`}
          href={globalNavHref("/system", activeStorageId)}
        >
          <Server size={16} aria-hidden />
          系统信息
          <Suspense fallback={null}>
            <OwnerSystemErrorBadge visibleWhen="desktop" />
          </Suspense>
        </Link>
        <Link className="health-card" href={globalNavHref("/settings", activeStorageId)} style={{ textDecoration: "none", color: "inherit" }}>
          <span className="health-icon">
            <Settings size={16} aria-hidden />
          </span>
          <span>
            <strong>设置</strong>
            <span>{resolveIsDesktop() ? "网盘 · 偏好 · 设置" : "网盘 · 偏好 · 更新"}</span>
          </span>
          <SettingsAttentionBadge storageId={activeStorageId} visibleWhen="desktop" />
        </Link>
      </div>
    </aside>
  );
}
