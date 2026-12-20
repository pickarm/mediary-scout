"use client";

import { useCallback, useState } from "react";
import { LibraryScanSettings, type LibraryWorkspaceTab } from "./library-scan-settings";
import { LibraryPendingConfirmations } from "./library-pending-confirmations";
import { LibraryMissingEpisodes } from "./library-missing-episodes";
import { LibraryQualityDuplicates } from "./library-quality-duplicates";
import { LibraryOrganizationHistory } from "./library-organization-history";
import { LibraryOrganizedDriftPanel } from "./library-organized-drift-panel";
import { LibraryTaskExecutionPanel } from "./library-task-execution-panel";
import { LibraryStrmPanel } from "./library-strm-panel";
import type { SafeLibraryStorage } from "./library-scan-client";
import type { NamingTemplateKind } from "@media-track/workflow/library";
import styles from "./library-management.module.css";

type Selection = { storageId: string | null; configId: string | null; taskId: string | null; dirty: boolean };
type TemplateSet = Readonly<Record<NamingTemplateKind, string>>;

const WORKSPACE_TABS: readonly { id: LibraryWorkspaceTab; label: string }[] = [
  { id: "organize", label: "库整理" },
  { id: "confirm", label: "待手动确认" },
  { id: "missing", label: "剧集补缺" },
  { id: "duplicates", label: "画质去重" },
  { id: "strm", label: "STRM 与刮削" },
];

export function LibraryManagement({ storages, defaultTemplates, settingsHref }: {
  storages: readonly SafeLibraryStorage[];
  defaultTemplates: TemplateSet;
  settingsHref: string;
}) {
  const initialStorage = storages.find((item) => item.status === "active") ?? storages[0] ?? null;
  const [selectedStorageId, setSelectedStorageId] = useState<string | null>(initialStorage?.id ?? null);
  const [selection, setSelection] = useState<Selection>({ storageId: initialStorage?.id ?? null, configId: null, taskId: null, dirty: false });
  const [activeTab, setActiveTab] = useState<LibraryWorkspaceTab>("organize");
  const [historyRefreshTrigger, setHistoryRefreshTrigger] = useState(0);
  const [confirmRefreshTrigger, setConfirmRefreshTrigger] = useState(0);
  const [missingRefreshTrigger, setMissingRefreshTrigger] = useState(0);
  const [duplicatesRefreshTrigger, setDuplicatesRefreshTrigger] = useState(0);
  const [hasActiveWork, setHasActiveWork] = useState(false);
  const [executionActive, setExecutionActive] = useState(false);
  const [executionFocusTrigger, setExecutionFocusTrigger] = useState(0);
  const [pendingConfirmCount, setPendingConfirmCount] = useState(0);
  const [duplicateCount, setDuplicateCount] = useState(0);
  const [strmBadgeCount, setStrmBadgeCount] = useState(0);

  const handleStrmBadgeChange = useCallback(
    (counts: { pendingConflicts: number; pendingDeletes: number }) => {
      setStrmBadgeCount(counts.pendingConflicts + counts.pendingDeletes);
    },
    [],
  );

  const changeStorage = useCallback((id: string) => {
    setSelectedStorageId((current) => {
      if (current === id) return current;
      setHasActiveWork(false);
      setExecutionActive(false);
      setPendingConfirmCount(0);
      setDuplicateCount(0);
      return id;
    });
  }, []);

  const onSelectionChange = useCallback((next: Selection) => {
    setSelection((current) => {
      if (current.storageId !== next.storageId) {
        setHasActiveWork(false);
        setExecutionActive(false);
        setPendingConfirmCount(0);
        setDuplicateCount(0);
      }
      return next;
    });
  }, []);

  const onScanStarted = useCallback(() => {
    setHistoryRefreshTrigger((count) => count + 1);
    setExecutionFocusTrigger((count) => count + 1);
  }, []);

  const onStopWork = useCallback(() => {
    setHasActiveWork(false);
    setExecutionActive(false);
    setHistoryRefreshTrigger((count) => count + 1);
  }, []);

  const onActiveSummaryChange = useCallback((summary: { hasActiveWork: boolean; pendingConfirmCount: number }) => {
    setHasActiveWork(summary.hasActiveWork);
    setPendingConfirmCount(summary.pendingConfirmCount);
  }, []);

  const onExecutionFinished = useCallback(() => {
    setHistoryRefreshTrigger((count) => count + 1);
    setConfirmRefreshTrigger((count) => count + 1);
  }, []);

  const onAiRetryStarted = useCallback(() => {
    setExecutionFocusTrigger((count) => count + 1);
  }, []);

  const onManualConfirmed = useCallback(() => {
    setHistoryRefreshTrigger((count) => count + 1);
    setMissingRefreshTrigger((count) => count + 1);
  }, []);

  const activeStorageId = selectedStorageId ?? selection.storageId;
  const storage = storages.find((item) => item.id === activeStorageId) ?? null;
  const frozen = storage?.status === "frozen";

  return (
    <div className="library-management-stack">
      {storages.length > 0 && (
        <header className={styles.workspaceHeader}>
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

          <nav className={styles.tabsBar} role="tablist" aria-label="库管理工作区">
            {WORKSPACE_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                data-testid={`tab-${tab.id}`}
                aria-selected={activeTab === tab.id}
                className={`${styles.tabButton} ${activeTab === tab.id ? styles.tabButtonActive : ""}`}
                onClick={() => {
                  setActiveTab(tab.id);
                  if (tab.id === "confirm") setConfirmRefreshTrigger((c) => c + 1);
                  if (tab.id === "missing") setMissingRefreshTrigger((c) => c + 1);
                  if (tab.id === "duplicates") setDuplicatesRefreshTrigger((c) => c + 1);
                }}
              >
                <span>{tab.label}</span>
                {tab.id === "confirm" && pendingConfirmCount > 0 && (
                  <span className={styles.tabBadge} data-testid="tab-confirm-badge">{pendingConfirmCount}</span>
                )}
                {tab.id === "duplicates" && duplicateCount > 0 && (
                  <span className={styles.tabBadge} data-testid="tab-duplicates-badge">{duplicateCount}</span>
                )}
                {tab.id === "strm" && strmBadgeCount > 0 && (
                  <span className={styles.tabBadge} data-testid="tab-strm-badge">{strmBadgeCount}</span>
                )}
              </button>
            ))}
          </nav>
        </header>
      )}

      {storages.length > 0 && activeTab !== "strm" && (activeTab === "organize" || activeTab === "confirm" || executionActive) && (
        <LibraryTaskExecutionPanel
          storageId={activeStorageId}
          frozen={frozen}
          focusTrigger={executionFocusTrigger}
          onActiveChange={setExecutionActive}
          onTaskFinished={onExecutionFinished}
          onStopWork={onStopWork}
        />
      )}

      <div className={activeTab === "organize" ? undefined : styles.hiddenPanel}>
        <LibraryScanSettings
          storages={storages}
          defaultTemplates={defaultTemplates}
          settingsHref={settingsHref}
          activeTab={activeTab}
          controlledStorageId={activeStorageId}
          hideStoragePills
          hasActiveWork={hasActiveWork || executionActive}
          onStopWork={onStopWork}
          onSwitchTab={setActiveTab}
          onScanStarted={onScanStarted}
          onSelectionChange={onSelectionChange}
        />

        {storages.length > 0 && (
          <>
            <div style={{ marginTop: 16 }}>
              <LibraryOrganizedDriftPanel
                storageId={activeStorageId}
                refreshTrigger={historyRefreshTrigger}
                frozen={frozen}
                onReorganized={onScanStarted}
              />
            </div>
            <div style={{ marginTop: 16 }}>
              <LibraryOrganizationHistory
                storageId={activeStorageId}
                refreshTrigger={historyRefreshTrigger}
                frozen={frozen}
                onActiveSummaryChange={onActiveSummaryChange}
              />
            </div>
          </>
        )}
      </div>

      {activeTab === "confirm" && (
        <LibraryPendingConfirmations
          storageId={activeStorageId}
          frozen={frozen}
          refreshTrigger={confirmRefreshTrigger}
          onConfirmed={onManualConfirmed}
          onCountsChange={setPendingConfirmCount}
          onAiRetryStarted={onAiRetryStarted}
        />
      )}

      {activeTab === "missing" && (
        <LibraryMissingEpisodes
          storageId={activeStorageId}
          frozen={frozen}
          refreshTrigger={missingRefreshTrigger}
        />
      )}

      {activeTab === "duplicates" && (
        <LibraryQualityDuplicates
          storageId={activeStorageId}
          frozen={frozen}
          refreshTrigger={duplicatesRefreshTrigger}
          onDeleted={onScanStarted}
          onCountsChange={setDuplicateCount}
        />
      )}

      {activeTab === "strm" && (
        <LibraryStrmPanel
          storages={storages}
          onBadgeChange={handleStrmBadgeChange}
        />
      )}
    </div>
  );
}
