"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { LibraryMissingEpisodes } from "./library-missing-episodes";
import { LibraryQualityDuplicates } from "./library-quality-duplicates";
import { LibraryStrmPanel } from "./library-strm-panel";
import type { SafeLibraryStorage } from "./library-scan-client";
import styles from "./library-management.module.css";

export type LibraryToolsTab = "strm" | "missing" | "duplicates";

const TOOLS_TABS: readonly { id: LibraryToolsTab; label: string }[] = [
  { id: "strm", label: "STRM 与刮削" },
  { id: "missing", label: "剧集补缺" },
  { id: "duplicates", label: "画质去重" },
];

export function resolveLibraryToolsTab(raw: string | null | undefined): LibraryToolsTab {
  if (raw === "missing" || raw === "duplicates" || raw === "strm") {
    return raw;
  }
  return "strm";
}

export function LibraryToolsWorkspace({
  storages,
  settingsHref = "/settings",
}: {
  storages: readonly SafeLibraryStorage[];
  settingsHref?: string;
}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const urlTab = resolveLibraryToolsTab(searchParams.get("tab"));

  const initialStorage = storages.find((item) => item.status === "active") ?? storages[0] ?? null;
  const [selectedStorageId, setSelectedStorageId] = useState<string | null>(initialStorage?.id ?? null);
  const [activeTab, setActiveTab] = useState<LibraryToolsTab>(urlTab);
  const [missingRefreshTrigger, setMissingRefreshTrigger] = useState(0);
  const [duplicatesRefreshTrigger, setDuplicatesRefreshTrigger] = useState(0);
  const [duplicateCount, setDuplicateCount] = useState(0);
  const [strmBadgeCount, setStrmBadgeCount] = useState(0);

  useEffect(() => {
    setActiveTab(urlTab);
  }, [urlTab]);

  const handleStrmBadgeChange = useCallback(
    (counts: { pendingConflicts: number; pendingDeletes: number }) => {
      setStrmBadgeCount(counts.pendingConflicts + counts.pendingDeletes);
    },
    [],
  );

  const changeStorage = useCallback((id: string) => {
    setSelectedStorageId((current) => {
      if (current === id) return current;
      setDuplicateCount(0);
      return id;
    });
  }, []);

  const selectTab = useCallback(
    (tab: LibraryToolsTab) => {
      setActiveTab(tab);
      if (tab === "missing") setMissingRefreshTrigger((c) => c + 1);
      if (tab === "duplicates") setDuplicatesRefreshTrigger((c) => c + 1);
      if (typeof window !== "undefined") {
        const nextParams = new URLSearchParams(searchParams.toString());
        if (tab === "strm") nextParams.delete("tab");
        else nextParams.set("tab", tab);
        const query = nextParams.toString();
        window.history.replaceState(null, "", query ? `${pathname}?${query}` : pathname);
      }
    },
    [pathname, searchParams],
  );

  const storage = storages.find((item) => item.id === selectedStorageId) ?? initialStorage;
  const activeStorageId = storage?.id ?? null;
  const frozen = storage?.status === "frozen";
  const showStoragePills = activeTab !== "strm" && storages.length > 0;

  return (
    <div className="library-management-stack">
      <header className={styles.workspaceHeader}>
        <nav className={styles.tabsBar} role="tablist" aria-label="片库工具分区">
          {TOOLS_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              data-testid={`tab-${tab.id}`}
              aria-selected={activeTab === tab.id}
              className={`${styles.tabButton} ${activeTab === tab.id ? styles.tabButtonActive : ""}`}
              onClick={() => selectTab(tab.id)}
            >
              <span>{tab.label}</span>
              {tab.id === "strm" && strmBadgeCount > 0 && (
                <span className={styles.tabBadge} data-testid="tab-strm-badge">
                  {strmBadgeCount}
                </span>
              )}
              {tab.id === "duplicates" && duplicateCount > 0 && (
                <span className={styles.tabBadge} data-testid="tab-duplicates-badge">
                  {duplicateCount}
                </span>
              )}
            </button>
          ))}
        </nav>

        {showStoragePills && (
          <div className={styles.storagePills} role="group" aria-label="当前网盘">
            {storages.map((item) => (
              <button
                key={item.id}
                type="button"
                data-testid={`storage-pill-${item.id}`}
                aria-pressed={item.id === activeStorageId}
                className={`${styles.storagePill} ${item.id === activeStorageId ? styles.storagePillActive : ""}`}
                onClick={() => changeStorage(item.id)}
              >
                <span>{item.label}</span>
                {item.status === "frozen" && <span className={styles.pillFrozen}>已冻结</span>}
              </button>
            ))}
          </div>
        )}
      </header>

      {activeTab === "strm" && (
        <LibraryStrmPanel
          storages={storages}
          onBadgeChange={handleStrmBadgeChange}
        />
      )}

      {activeTab !== "strm" && storages.length === 0 && (
        <section className="panel" style={{ maxWidth: 720 }}>
          <h2 className="panel-title">还没有连接可用网盘</h2>
          <p className="panel-note" style={{ marginTop: 6 }}>
            连接网盘并完成片库扫描后，即可在这里查看剧集补缺状态或清理同片低画质重复文件。
          </p>
          <div style={{ marginTop: 14 }}>
            <Link className="primary-button" href={settingsHref}>
              前往设置连接网盘
            </Link>
          </div>
        </section>
      )}

      {activeTab === "missing" && storages.length > 0 && (
        <LibraryMissingEpisodes
          storageId={activeStorageId}
          frozen={frozen}
          refreshTrigger={missingRefreshTrigger}
        />
      )}

      {activeTab === "duplicates" && storages.length > 0 && (
        <LibraryQualityDuplicates
          storageId={activeStorageId}
          frozen={frozen}
          refreshTrigger={duplicatesRefreshTrigger}
          onDeleted={() => setDuplicatesRefreshTrigger((c) => c + 1)}
          onCountsChange={setDuplicateCount}
        />
      )}
    </div>
  );
}
