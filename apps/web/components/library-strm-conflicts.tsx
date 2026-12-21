"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  HardDrive,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  actOnStrmDeleteEvent,
  formatStrmBytes,
  formatStrmTimestamp,
  getErrorMessage,
  loadStrmConflicts,
  loadStrmDeleteEvents,
  resolveStrmConflict,
  type StrmConflictRecord,
  type StrmConflictResolution,
  type StrmConflictSide,
  type StrmConflictStatus,
  type StrmDeleteEventRecord,
  type StrmDeleteEventStatus,
} from "./library-strm-client";
import { pickBetterConflictResolution } from "./library-strm-conflict-helpers";
import styles from "./library-strm-panel.module.css";

export type StrmConflictsSection = "conflicts" | "deletes";

export interface LibraryStrmConflictsProps {
  activeSection: StrmConflictsSection;
  refreshTrigger?: number;
  sentinelHealthy: boolean;
  onCountsMutated?: () => Promise<void> | void;
}

const DELETE_DISCARDED_PREF_KEY = "mediary.strm.conflict.deleteDiscardedCloud";
const SKIP_SINGLE_CONFIRM_PREF_KEY = "mediary.strm.conflict.skipSingleConfirm";

type BatchConflictMode = "smart" | StrmConflictResolution;
type BatchDeleteAction = "approve_delete_cloud" | "reject_restore_local";

const BATCH_CONFLICT_LABEL: Record<BatchConflictMode, string> = {
  smart: "智能一键全部留优",
  keep_existing: "全部保留已有版本",
  keep_incoming: "全部换用新版本",
  keep_both: "全部双版本共存",
  ignore: "全部忽略",
};

const CONFLICT_STATUS_META: Record<StrmConflictStatus, { label: string; className: string }> = {
  pending: { label: "待裁决", className: styles.tagWarn ?? "" },
  kept_existing: { label: "已保留已有版本", className: styles.tagAccent ?? "" },
  kept_incoming: { label: "已换用新版本", className: styles.tagInfo ?? "" },
  kept_both: { label: "已保留双版本共存", className: styles.tagAccent ?? "" },
  ignored: { label: "已忽略", className: "" },
};

const DELETE_STATUS_META: Record<StrmDeleteEventStatus, { label: string; className: string }> = {
  observing: { label: "观察复核中", className: styles.tagInfo ?? "" },
  pending_approval: { label: "待人工审批", className: styles.tagDanger ?? "" },
  deleted_cloud: { label: "已删云端原文件", className: styles.tagWarn ?? "" },
  rejected_restored: { label: "已驳回并恢复本地", className: styles.tagAccent ?? "" },
  tripped: { label: "已触发防误删熔断", className: styles.tagDanger ?? "" },
  failed: { label: "执行失败", className: styles.tagDanger ?? "" },
};

function readStoredBoolean(key: string, fallback: boolean): boolean {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // 隐私模式或存储受限时静默回退默认值
  }
  return fallback;
}

function writeStoredBoolean(key: string, value: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value ? "true" : "false");
  } catch {
    // 隐私模式或存储受限时忽略持久化失败
  }
}

function isActionableDeleteStatus(status: StrmDeleteEventStatus): boolean {
  return status === "pending_approval" || status === "tripped" || status === "failed";
}

function formatMediaTitle(record: StrmConflictRecord): string {
  const yearPart = record.year ? ` (${record.year})` : "";
  if (record.mediaType === "tv") {
    const ep =
      record.episodeCode
      ?? (record.seasonNumber !== null ? `第 ${record.seasonNumber} 季` : null);
    return ep ? `${record.title}${yearPart} · ${ep}` : `${record.title}${yearPart}`;
  }
  return `${record.title}${yearPart}`;
}

function formatTitlePreview(titles: readonly string[]): string {
  const head = titles.slice(0, 3).map((title) => `《${title}》`).join("、");
  return titles.length > 3 ? `${head} 等共 ${titles.length} 条` : `${head}（共 ${titles.length} 条）`;
}

export function LibraryStrmConflicts({
  activeSection,
  refreshTrigger = 0,
  sentinelHealthy,
  onCountsMutated,
}: LibraryStrmConflictsProps) {
  const [conflictFilter, setConflictFilter] = useState<"pending" | "all">("pending");
  const [deleteFilter, setDeleteFilter] = useState<"pending" | "all">("pending");

  const [conflicts, setConflicts] = useState<StrmConflictRecord[]>([]);
  const [deleteEvents, setDeleteEvents] = useState<StrmDeleteEventRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 全局跨盘冲突策略（SSR 初始 false，客户端挂载后再读取 localStorage 防止水合不一致）
  const [deleteDiscardedPref, setDeleteDiscardedPref] = useState(false);
  const [skipSingleConfirm, setSkipSingleConfirm] = useState(false);

  const [confirmConflict, setConfirmConflict] = useState<{
    id: string;
    resolution: "keep_existing" | "keep_incoming";
    discardedSide: StrmConflictSide;
  } | null>(null);
  const [confirmBatchConflict, setConfirmBatchConflict] = useState<BatchConflictMode | null>(null);

  const [selectedDeleteIds, setSelectedDeleteIds] = useState<Set<string>>(() => new Set());
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState<BatchDeleteAction | null>(null);

  const [actingIds, setActingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    done: number;
    total: number;
    label: string;
  } | null>(null);

  const genRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    setDeleteDiscardedPref(readStoredBoolean(DELETE_DISCARDED_PREF_KEY, false));
    setSkipSingleConfirm(readStoredBoolean(SKIP_SINGLE_CONFIRM_PREF_KEY, false));
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const effectiveGlobalDelete = deleteDiscardedPref && sentinelHealthy;

  const pendingConflicts = useMemo(
    () => conflicts.filter((item) => item.status === "pending"),
    [conflicts],
  );

  const smartBreakdown = useMemo(() => {
    let keepExisting = 0;
    let keepIncoming = 0;
    for (const conflict of pendingConflicts) {
      if (pickBetterConflictResolution(conflict) === "keep_incoming") keepIncoming += 1;
      else keepExisting += 1;
    }
    return { keepExisting, keepIncoming };
  }, [pendingConflicts]);

  const actionableDeletes = useMemo(
    () => deleteEvents.filter((event) => isActionableDeleteStatus(event.status)),
    [deleteEvents],
  );

  const batchDeleteTargets = useMemo(() => {
    if (selectedDeleteIds.size === 0) return actionableDeletes;
    return actionableDeletes.filter((event) => selectedDeleteIds.has(event.id));
  }, [actionableDeletes, selectedDeleteIds]);

  const markActing = (id: string, active: boolean) => {
    setActingIds((prev) => {
      const next = new Set(prev);
      if (active) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const fetchCurrentList = useCallback(async () => {
    const gen = ++genRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;

    setLoading(true);
    setError(null);
    setConfirmConflict(null);
    setConfirmBatchConflict(null);
    setConfirmDeleteId(null);
    setConfirmBatchDelete(null);

    try {
      if (activeSection === "conflicts") {
        const list = await loadStrmConflicts(conflictFilter, controller.signal);
        if (genRef.current !== gen || controller.signal.aborted) return;
        setConflicts(list);
      } else {
        const list = await loadStrmDeleteEvents(deleteFilter, controller.signal);
        if (genRef.current !== gen || controller.signal.aborted) return;
        setDeleteEvents(list);
        const validIds = new Set(
          list.filter((item) => isActionableDeleteStatus(item.status)).map((item) => item.id),
        );
        setSelectedDeleteIds((prev) => {
          const next = new Set<string>();
          for (const id of prev) {
            if (validIds.has(id)) next.add(id);
          }
          return next;
        });
      }
    } catch (cause) {
      if (genRef.current !== gen || controller.signal.aborted) return;
      setError(
        getErrorMessage(
          cause,
          activeSection === "conflicts" ? "加载跨盘冲突列表失败。" : "加载删片审批列表失败。",
        ),
      );
    } finally {
      if (genRef.current === gen && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [activeSection, conflictFilter, deleteFilter]);

  useEffect(() => {
    setNotice(null);
    setSelectedDeleteIds(new Set());
  }, [activeSection, conflictFilter, deleteFilter]);

  useEffect(() => {
    void fetchCurrentList();
    return () => {
      controllerRef.current?.abort();
    };
  }, [fetchCurrentList, refreshTrigger]);

  const handleToggleGlobalDelete = (checked: boolean) => {
    setDeleteDiscardedPref(checked);
    writeStoredBoolean(DELETE_DISCARDED_PREF_KEY, checked);
    setConfirmBatchConflict(null);
    if (!checked) setConfirmConflict(null);
  };

  const handleToggleSkipSingleConfirm = (checked: boolean) => {
    setSkipSingleConfirm(checked);
    writeStoredBoolean(SKIP_SINGLE_CONFIRM_PREF_KEY, checked);
    if (checked) setConfirmConflict(null);
  };

  const executeResolveConflict = async (
    conflict: StrmConflictRecord,
    resolution: StrmConflictResolution,
    deleteDiscardedCloud: boolean,
  ) => {
    markActing(conflict.id, true);
    setError(null);
    setNotice(null);
    try {
      const res = await resolveStrmConflict(conflict.id, {
        resolution,
        deleteDiscardedCloud,
      });
      setConfirmConflict(null);
      const resolutionLabel: Record<StrmConflictResolution, string> = {
        keep_existing: "已保留已有版本",
        keep_incoming: "已切换为新版本",
        keep_both: "已改为多版本共存",
        ignore: "已忽略本次冲突",
      };
      setNotice(
        res.message
          || `《${conflict.title}》${resolutionLabel[resolution]}${deleteDiscardedCloud ? "，并已请求将舍弃版本的云端原文件移入回收站" : ""}。`,
      );
      await fetchCurrentList();
      await onCountsMutated?.();
    } catch (cause) {
      setError(getErrorMessage(cause, "提交冲突裁决失败，请重试。"));
    } finally {
      markActing(conflict.id, false);
    }
  };

  const handleClickResolve = (conflict: StrmConflictRecord, resolution: StrmConflictResolution) => {
    if (batchBusy) return;
    const isSingleKeep = resolution === "keep_existing" || resolution === "keep_incoming";
    const wantsCloudDelete = effectiveGlobalDelete && isSingleKeep;
    if (wantsCloudDelete && !skipSingleConfirm) {
      const discardedSide =
        resolution === "keep_existing" ? conflict.incomingSide : conflict.existingSide;
      setConfirmConflict({ id: conflict.id, resolution, discardedSide });
      return;
    }
    void executeResolveConflict(conflict, resolution, wantsCloudDelete);
  };

  const executeBatchResolveConflicts = async (mode: BatchConflictMode) => {
    if (batchBusy || pendingConflicts.length === 0) return;
    const targets = [...pendingConflicts];
    const isSingleKeepMode = mode === "smart" || mode === "keep_existing" || mode === "keep_incoming";
    const deleteCloud = effectiveGlobalDelete && isSingleKeepMode;
    const label = BATCH_CONFLICT_LABEL[mode];

    setConfirmBatchConflict(null);
    setConfirmConflict(null);
    setBatchBusy(true);
    setError(null);
    setNotice(null);
    setBatchProgress({ done: 0, total: targets.length, label });

    let succeeded = 0;
    let failed = 0;
    let keptExistingCount = 0;
    let keptIncomingCount = 0;
    let firstError: string | null = null;

    for (let i = 0; i < targets.length; i += 1) {
      if (!mountedRef.current) break;
      const conflict = targets[i]!;
      const resolution: StrmConflictResolution =
        mode === "smart" ? pickBetterConflictResolution(conflict) : mode;
      try {
        await resolveStrmConflict(conflict.id, {
          resolution,
          deleteDiscardedCloud: deleteCloud,
        });
        succeeded += 1;
        if (resolution === "keep_existing") keptExistingCount += 1;
        else if (resolution === "keep_incoming") keptIncomingCount += 1;
      } catch (cause) {
        failed += 1;
        if (!firstError) firstError = getErrorMessage(cause, "未知错误");
      }
      if (mountedRef.current) {
        setBatchProgress({ done: i + 1, total: targets.length, label });
      }
    }

    if (!mountedRef.current) return;
    setBatchBusy(false);
    setBatchProgress(null);
    await fetchCurrentList();
    await onCountsMutated?.();

    const detail =
      mode === "smart"
        ? `（保留已有 ${keptExistingCount} 条、换用新版 ${keptIncomingCount} 条）`
        : "";
    const cloudHint = deleteCloud ? "，已顺带请求将舍弃版移入网盘回收站" : "";
    if (failed > 0) {
      setError(`批量裁决完成：成功 ${succeeded} 条，失败 ${failed} 条（首个原因：${firstError}）。`);
    }
    if (succeeded > 0) {
      setNotice(`已${label}：成功处理 ${succeeded} 条${detail}${cloudHint}。`);
    }
  };

  const handleDeleteEventAction = async (
    event: StrmDeleteEventRecord,
    action: BatchDeleteAction,
  ) => {
    if (batchBusy) return;
    markActing(event.id, true);
    setError(null);
    setNotice(null);
    try {
      const res = await actOnStrmDeleteEvent(event.id, action);
      setConfirmDeleteId(null);
      setNotice(
        res.message
          || (action === "approve_delete_cloud"
            ? `已批准删除《${event.mediaTitle}》的网盘原文件。`
            : `已驳回删片并重新生成《${event.mediaTitle}》的本地 STRM 文件。`),
      );
      await fetchCurrentList();
      await onCountsMutated?.();
    } catch (cause) {
      setError(
        getErrorMessage(
          cause,
          action === "approve_delete_cloud"
            ? "批准删除云端原文件失败。"
            : "驳回并恢复本地 STRM 失败。",
        ),
      );
    } finally {
      markActing(event.id, false);
    }
  };

  const executeBatchDeleteAction = async (action: BatchDeleteAction) => {
    if (batchBusy || batchDeleteTargets.length === 0) return;
    if (action === "approve_delete_cloud" && !sentinelHealthy) return;
    const targets = [...batchDeleteTargets];
    const label =
      action === "approve_delete_cloud" ? "批量批准删云端" : "批量驳回并恢复本地 STRM";

    setConfirmBatchDelete(null);
    setConfirmDeleteId(null);
    setBatchBusy(true);
    setError(null);
    setNotice(null);
    setBatchProgress({ done: 0, total: targets.length, label });

    let succeeded = 0;
    let failed = 0;
    let firstError: string | null = null;

    for (let i = 0; i < targets.length; i += 1) {
      if (!mountedRef.current) break;
      const event = targets[i]!;
      try {
        await actOnStrmDeleteEvent(event.id, action);
        succeeded += 1;
      } catch (cause) {
        failed += 1;
        if (!firstError) firstError = getErrorMessage(cause, "未知错误");
      }
      if (mountedRef.current) {
        setBatchProgress({ done: i + 1, total: targets.length, label });
      }
    }

    if (!mountedRef.current) return;
    setBatchBusy(false);
    setBatchProgress(null);
    setSelectedDeleteIds(new Set());
    await fetchCurrentList();
    await onCountsMutated?.();

    if (failed > 0) {
      setError(`${label}完成：成功 ${succeeded} 条，失败 ${failed} 条（首个原因：${firstError}）。`);
    }
    if (succeeded > 0) {
      setNotice(
        action === "approve_delete_cloud"
          ? `已批量批准删除 ${succeeded} 条网盘原文件（移入回收站）。`
          : `已批量驳回并恢复 ${succeeded} 条本地 STRM 文件。`,
      );
    }
  };

  const toggleDeleteSelection = (eventId: string) => {
    setConfirmBatchDelete(null);
    setSelectedDeleteIds((prev) => {
      const next = new Set(prev);
      if (next.has(eventId)) next.delete(eventId);
      else next.add(eventId);
      return next;
    });
  };

  const selectAllActionableDeletes = () => {
    setConfirmBatchDelete(null);
    setSelectedDeleteIds(new Set(actionableDeletes.map((event) => event.id)));
  };

  const clearDeleteSelection = () => {
    setConfirmBatchDelete(null);
    setSelectedDeleteIds(new Set());
  };

  const deleteScopeLabel =
    selectedDeleteIds.size > 0
      ? `已选 ${batchDeleteTargets.length} 条`
      : `全部 ${batchDeleteTargets.length} 条`;

  const isAnyBusy = batchBusy || actingIds.size > 0;
  const batchConflictDeletesCloud =
    effectiveGlobalDelete
    && (confirmBatchConflict === "smart"
      || confirmBatchConflict === "keep_existing"
      || confirmBatchConflict === "keep_incoming");

  return (
    <section className={styles.panel} aria-labelledby="strm-conflicts-title">
      <div className={styles.sectionHeader}>
        <div>
          <h3 id="strm-conflicts-title">
            {activeSection === "conflicts"
              ? "跨盘撞车「冲突待处理」左右对比裁决"
              : "Emby 反向删片「待审批与审计历史」"}
          </h3>
          <p>
            {activeSection === "conflicts"
              ? "不同网盘里同时存了同一部电影或同一集时，巡影绝不盲目覆盖。先在上方设好全局策略，即可一键全部留优或批量裁决。"
              : "查看本地目录巡检与 Emby Webhook 捕捉到的删片记录；支持勾选或一键批量批准删云端，手滑误删可一键全部恢复本地 STRM。"}
          </p>
        </div>

        <div className={styles.headerActions}>
          {activeSection === "conflicts" ? (
            <div className={styles.filterGroup} role="group" aria-label="冲突状态筛选">
              <button
                type="button"
                data-testid="strm-conflict-filter-pending"
                className={`${styles.filterButton} ${conflictFilter === "pending" ? styles.filterButtonActive : ""}`}
                onClick={() => setConflictFilter("pending")}
                disabled={batchBusy}
              >
                仅待处理
              </button>
              <button
                type="button"
                data-testid="strm-conflict-filter-all"
                className={`${styles.filterButton} ${conflictFilter === "all" ? styles.filterButtonActive : ""}`}
                onClick={() => setConflictFilter("all")}
                disabled={batchBusy}
              >
                全部记录
              </button>
            </div>
          ) : (
            <div className={styles.filterGroup} role="group" aria-label="删片状态筛选">
              <button
                type="button"
                data-testid="strm-delete-filter-pending"
                className={`${styles.filterButton} ${deleteFilter === "pending" ? styles.filterButtonActive : ""}`}
                onClick={() => setDeleteFilter("pending")}
                disabled={batchBusy}
              >
                仅待审批
              </button>
              <button
                type="button"
                data-testid="strm-delete-filter-all"
                className={`${styles.filterButton} ${deleteFilter === "all" ? styles.filterButtonActive : ""}`}
                onClick={() => setDeleteFilter("all")}
                disabled={batchBusy}
              >
                全部审计历史
              </button>
            </div>
          )}

          <button
            type="button"
            className="secondary-button"
            onClick={() => void fetchCurrentList()}
            disabled={loading || batchBusy}
          >
            <RefreshCw size={13} className={loading ? styles.spin : ""} />
            刷新
          </button>
        </div>
      </div>

      {activeSection === "deletes" && !sentinelHealthy && (
        <div className={styles.noticeError} role="alert">
          <ShieldAlert size={16} />
          <span>
            当前本地 STRM 根目录暗哨校验异常，为防止误删网盘原片，云端删除已自动锁死。请先排查挂载路径后再批准删云端（驳回并恢复本地不受影响）。
          </span>
        </div>
      )}

      {activeSection === "conflicts" && (
        <div className={styles.globalPolicyBar} data-testid="strm-conflict-global-policy">
          <div className={styles.globalPolicyRow}>
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                data-testid="strm-conflict-global-delete-toggle"
                checked={effectiveGlobalDelete}
                onChange={(event) => handleToggleGlobalDelete(event.target.checked)}
                disabled={!sentinelHealthy || batchBusy}
              />
              <div className={styles.checkboxCopy}>
                <strong>全局策略：裁决只留一版时，顺便把舍弃的那一版从网盘移入回收站</strong>
                <span>
                  {sentinelHealthy
                    ? "开关会自动记住，对下面所有冲突和一键批量裁决统一生效，无需几十条逐一勾选；关闭时只改本地 STRM，不动网盘原文件。"
                    : "当前本地挂载暗哨异常，已临时锁死顺带删除云端原文件，仅支持切换本地 STRM 版本。"}
                </span>
              </div>
            </label>

            {effectiveGlobalDelete && (
              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  data-testid="strm-conflict-skip-single-confirm"
                  checked={skipSingleConfirm}
                  onChange={(event) => handleToggleSkipSingleConfirm(event.target.checked)}
                  disabled={batchBusy}
                />
                <div className={styles.checkboxCopy}>
                  <strong>单条顺带删云端时跳过二次弹窗确认（快速连点模式）</strong>
                  <span>
                    开启后点击单条「保留左侧已有版本」或「换用右侧新版本」会直接执行并把舍弃版移入回收站；上方一键批量裁决仍会汇总确认一次。
                  </span>
                </div>
              </label>
            )}
          </div>

          {pendingConflicts.length > 0 && (
            <div className={styles.batchToolbar} data-testid="strm-conflict-batch-toolbar">
              <span className={styles.batchSummary}>
                批量处理当前 {pendingConflicts.length} 条待裁决冲突：
              </span>
              <div className={styles.headerActions}>
                <button
                  type="button"
                  data-testid="strm-conflict-batch-smart"
                  className={`primary-button ${styles.compactButton}`}
                  onClick={() => setConfirmBatchConflict("smart")}
                  disabled={isAnyBusy}
                >
                  <Sparkles size={13} />
                  智能一键全部留优（{pendingConflicts.length} 条）
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setConfirmBatchConflict("keep_existing")}
                  disabled={isAnyBusy}
                >
                  全部保留已有
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setConfirmBatchConflict("keep_incoming")}
                  disabled={isAnyBusy}
                >
                  全部换用新版
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setConfirmBatchConflict("keep_both")}
                  disabled={isAnyBusy}
                >
                  全部双版本共存
                </button>
                <button
                  type="button"
                  className="ghost-button"
                  onClick={() => setConfirmBatchConflict("ignore")}
                  disabled={isAnyBusy}
                >
                  全部忽略
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {activeSection === "deletes" && actionableDeletes.length > 0 && (
        <div className={styles.globalPolicyBar} data-testid="strm-delete-batch-toolbar">
          <div className={styles.batchToolbar} style={{ paddingTop: 0, borderTop: 0 }}>
            <div className={styles.headerActions}>
              <button
                type="button"
                className="secondary-button"
                onClick={selectAllActionableDeletes}
                disabled={isAnyBusy}
              >
                全选待审批（{actionableDeletes.length}）
              </button>
              {selectedDeleteIds.size > 0 && (
                <button
                  type="button"
                  className="ghost-button"
                  onClick={clearDeleteSelection}
                  disabled={isAnyBusy}
                >
                  取消全选（已选 {selectedDeleteIds.size}）
                </button>
              )}
            </div>
            <div className={styles.headerActions}>
              <button
                type="button"
                data-testid="strm-delete-batch-approve"
                className={styles.dangerButton}
                onClick={() => setConfirmBatchDelete("approve_delete_cloud")}
                disabled={isAnyBusy || !sentinelHealthy}
                title={sentinelHealthy ? "批量将网盘原文件移入回收站" : "挂载暗哨异常，已禁止云端删除"}
              >
                <Trash2 size={13} />
                批量批准删云端（{deleteScopeLabel}）
              </button>
              <button
                type="button"
                data-testid="strm-delete-batch-reject"
                className={`primary-button ${styles.compactButton}`}
                onClick={() => setConfirmBatchDelete("reject_restore_local")}
                disabled={isAnyBusy}
              >
                <RotateCcw size={13} />
                批量驳回并恢复本地 STRM（{deleteScopeLabel}）
              </button>
            </div>
          </div>
        </div>
      )}

      {activeSection === "conflicts" && confirmBatchConflict && pendingConflicts.length > 0 && (
        <div
          className={`${styles.confirmBar} ${batchConflictDeletesCloud ? styles.confirmBarDanger : ""}`}
          role="alert"
          data-testid="strm-conflict-batch-confirm"
        >
          <span>
            确认执行「<strong>{BATCH_CONFLICT_LABEL[confirmBatchConflict]}</strong>」：
            {formatTitlePreview(pendingConflicts.map((item) => item.title))}
            {confirmBatchConflict === "smart"
              ? `（预计保留已有 ${smartBreakdown.keepExisting} 条、换用新版 ${smartBreakdown.keepIncoming} 条）`
              : ""}
            {batchConflictDeletesCloud
              ? "，并顺带把舍弃的那一版从网盘移入回收站。"
              : "，仅修改本地 STRM，不动网盘原文件。"}
          </span>
          <div className={styles.headerActions}>
            <button
              type="button"
              className="ghost-button"
              onClick={() => setConfirmBatchConflict(null)}
              disabled={batchBusy}
            >
              取消
            </button>
            <button
              type="button"
              data-testid="strm-conflict-batch-confirm-submit"
              className={
                batchConflictDeletesCloud
                  ? styles.dangerButton
                  : `primary-button ${styles.compactButton}`
              }
              onClick={() => void executeBatchResolveConflicts(confirmBatchConflict)}
              disabled={batchBusy}
            >
              {batchConflictDeletesCloud ? <Trash2 size={13} /> : <CheckCircle2 size={13} />}
              确认批量执行
            </button>
          </div>
        </div>
      )}

      {activeSection === "deletes" && confirmBatchDelete && batchDeleteTargets.length > 0 && (
        <div
          className={`${styles.confirmBar} ${confirmBatchDelete === "approve_delete_cloud" ? styles.confirmBarDanger : ""}`}
          role="alert"
          data-testid="strm-delete-batch-confirm"
        >
          <span>
            {confirmBatchDelete === "approve_delete_cloud"
              ? "确认批量批准删除以下网盘原文件（移入回收站）："
              : "确认批量驳回删片并重新生成以下本地 STRM 文件："}
            {formatTitlePreview(batchDeleteTargets.map((item) => item.mediaTitle))}
          </span>
          <div className={styles.headerActions}>
            <button
              type="button"
              className="ghost-button"
              onClick={() => setConfirmBatchDelete(null)}
              disabled={batchBusy}
            >
              取消
            </button>
            <button
              type="button"
              data-testid="strm-delete-batch-confirm-submit"
              className={
                confirmBatchDelete === "approve_delete_cloud"
                  ? styles.dangerButton
                  : `primary-button ${styles.compactButton}`
              }
              onClick={() => void executeBatchDeleteAction(confirmBatchDelete)}
              disabled={batchBusy || (confirmBatchDelete === "approve_delete_cloud" && !sentinelHealthy)}
            >
              {confirmBatchDelete === "approve_delete_cloud" ? (
                <Trash2 size={13} />
              ) : (
                <RotateCcw size={13} />
              )}
              确认批量执行
            </button>
          </div>
        </div>
      )}

      {batchProgress && (
        <div className={styles.batchProgressBar} role="status">
          <Loader2 size={15} className={styles.spin} />
          <span>
            正在{batchProgress.label} {batchProgress.done} / {batchProgress.total}…
          </span>
        </div>
      )}

      {notice && (
        <div className={styles.noticeOk} role="status">
          <CheckCircle2 size={16} />
          <span>{notice}</span>
        </div>
      )}

      {error && (
        <div className={styles.noticeError} role="alert">
          <AlertTriangle size={16} />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className={styles.loadingBox}>
          <Loader2 size={17} className={styles.spin} />
          <span>正在读取{activeSection === "conflicts" ? "跨盘冲突" : "删片审批"}记录…</span>
        </div>
      ) : activeSection === "conflicts" ? (
        conflicts.length === 0 ? (
          <div className={styles.emptyState}>
            <CheckCircle2 size={24} className={styles.iconDone} />
            <strong>
              {conflictFilter === "pending" ? "当前没有待处理的跨盘撞车冲突" : "暂无冲突记录"}
            </strong>
            <span>不同网盘里发现同片或同集时，会自动挂起到这里供你对比画质后裁决。</span>
          </div>
        ) : (
          <div className={styles.cardList} data-testid="strm-conflicts-list">
            {conflicts.map((conflict) => {
              const statusMeta = CONFLICT_STATUS_META[conflict.status];
              const isPending = conflict.status === "pending";
              const isActing = actingIds.has(conflict.id) || batchBusy;
              const recommended = isPending ? pickBetterConflictResolution(conflict) : null;
              return (
                <article
                  key={conflict.id}
                  className={`${styles.conflictCard} ${isPending ? styles.conflictCardPending : ""}`}
                >
                  <div className={styles.mappingTop}>
                    <div className={styles.mappingTags}>
                      <strong>{formatMediaTitle(conflict)}</strong>
                      <span className={`${styles.tag} ${statusMeta.className}`}>
                        {statusMeta.label}
                      </span>
                      <span className={styles.tag}>
                        {conflict.mediaType === "tv" ? "剧集" : "电影"}
                      </span>
                    </div>
                    <span className={styles.fieldHint}>
                      发现于 {formatStrmTimestamp(conflict.createdAt)}
                      {conflict.resolvedAt
                        ? ` · 处理于 ${formatStrmTimestamp(conflict.resolvedAt)}`
                        : ""}
                    </span>
                  </div>

                  <div className={styles.conflictCompareGrid}>
                    <ConflictSideCard
                      badge="已有版本（当前生效）"
                      side={conflict.existingSide}
                      variant="existing"
                      recommended={recommended === "keep_existing"}
                    />
                    <ConflictSideCard
                      badge="新发现版本（跨盘撞车）"
                      side={conflict.incomingSide}
                      variant="incoming"
                      recommended={recommended === "keep_incoming"}
                    />
                  </div>

                  {isPending && (
                    <div className={styles.conflictFooter}>
                      <div className={styles.policyHintLine}>
                        {!sentinelHealthy
                          ? "挂载暗哨异常，已临时锁死顺带删除云端原文件，当前仅切换本地 STRM。"
                          : effectiveGlobalDelete
                            ? `当前全局策略：只留一版时将顺带把舍弃版移入网盘回收站${skipSingleConfirm ? "（快速连点模式，点击直接执行）" : "（点击后会二次确认）"}。`
                            : "当前全局策略：仅切换本地 STRM，不动网盘原文件（可在上方全局开关中修改）。"}
                      </div>

                      {confirmConflict && confirmConflict.id === conflict.id && (
                        <div
                          className={`${styles.confirmBar} ${styles.confirmBarDanger}`}
                          role="alert"
                        >
                          <span>
                            确认将【{confirmConflict.discardedSide.storageLabel}】中的{" "}
                            <strong>{confirmConflict.discardedSide.fileName}</strong>{" "}
                            移入网盘回收站并完成裁决吗？
                          </span>
                          <div className={styles.headerActions}>
                            <button
                              type="button"
                              className="ghost-button"
                              onClick={() => setConfirmConflict(null)}
                              disabled={isActing}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className={styles.dangerButton}
                              onClick={() =>
                                void executeResolveConflict(
                                  conflict,
                                  confirmConflict.resolution,
                                  true,
                                )
                              }
                              disabled={isActing}
                            >
                              {isActing ? (
                                <Loader2 size={13} className={styles.spin} />
                              ) : (
                                <Trash2 size={13} />
                              )}
                              确认裁决并删云端旧版
                            </button>
                          </div>
                        </div>
                      )}

                      <div className={styles.headerActions}>
                        <button
                          type="button"
                          className="secondary-button"
                          onClick={() => handleClickResolve(conflict, "keep_existing")}
                          disabled={isActing}
                        >
                          保留左侧已有版本
                        </button>
                        <button
                          type="button"
                          className={`primary-button ${styles.compactButton}`}
                          onClick={() => handleClickResolve(conflict, "keep_incoming")}
                          disabled={isActing}
                        >
                          换用右侧新版本
                        </button>
                        <button
                          type="button"
                          className="secondary-button"
                          onClick={() => handleClickResolve(conflict, "keep_both")}
                          disabled={isActing}
                        >
                          两个都保留（多版本共存）
                        </button>
                        <button
                          type="button"
                          className="ghost-button"
                          onClick={() => handleClickResolve(conflict, "ignore")}
                          disabled={isActing}
                        >
                          暂不处理 / 忽略
                        </button>
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )
      ) : deleteEvents.length === 0 ? (
        <div className={styles.emptyState}>
          <CheckCircle2 size={24} className={styles.iconDone} />
          <strong>
            {deleteFilter === "pending" ? "当前没有待审批的删片请求" : "暂无删片审计记录"}
          </strong>
          <span>你在 Emby 删除影片或触发防误删熔断时，相关记录都会完整留痕在这里。</span>
        </div>
      ) : (
        <div className={styles.cardList} data-testid="strm-delete-events-list">
          {deleteEvents.map((event) => {
            const statusMeta = DELETE_STATUS_META[event.status];
            const isActionable = isActionableDeleteStatus(event.status);
            const isActing = actingIds.has(event.id) || batchBusy;
            const checked = selectedDeleteIds.has(event.id);
            return (
              <article
                key={event.id}
                className={`${styles.deleteCard} ${isActionable ? styles.deleteCardPending : ""}`}
              >
                <div className={styles.mappingTop}>
                  <div className={styles.mappingTags}>
                    {isActionable && (
                      <input
                        type="checkbox"
                        className={styles.selectCheck}
                        aria-label={`选择《${event.mediaTitle}》`}
                        checked={checked}
                        onChange={() => toggleDeleteSelection(event.id)}
                        disabled={isActing}
                      />
                    )}
                    <strong>{event.mediaTitle}</strong>
                    <span className={`${styles.tag} ${statusMeta.className}`}>
                      {statusMeta.label}
                    </span>
                    <span className={styles.tag}>
                      {event.source === "emby_webhook" ? "Emby Webhook 推送" : "本地目录巡检"}
                    </span>
                    {event.storageLabel && (
                      <span className={`${styles.tag} ${styles.tagInfo}`}>
                        <HardDrive size={12} />
                        {event.storageLabel}
                      </span>
                    )}
                  </div>
                  <span className={styles.fieldHint}>
                    检测于 {formatStrmTimestamp(event.detectedAt)}
                    {event.resolvedAt ? ` · 处理于 ${formatStrmTimestamp(event.resolvedAt)}` : ""}
                  </span>
                </div>

                <div className={styles.deleteMetaGrid}>
                  <div className={styles.deleteMetaItem}>
                    <span>已删除的本地 STRM 路径</span>
                    <code className={styles.pathCode}>{event.localStrmPath || "—"}</code>
                  </div>
                  <div className={styles.deleteMetaItem}>
                    <span>对应网盘原文件路径</span>
                    <code className={styles.pathCode}>
                      {event.remotePath || event.openlistPath || "—"}
                    </code>
                  </div>
                </div>

                {event.fuseReason && (
                  <div className={styles.noticeWarn} role="status">
                    <ShieldAlert size={15} />
                    <span>防误删熔断说明：{event.fuseReason}</span>
                  </div>
                )}

                {event.errorMessage && (
                  <div className={styles.noticeError} role="alert">
                    <AlertTriangle size={15} />
                    <span>上次执行失败原因：{event.errorMessage}</span>
                  </div>
                )}

                {isActionable && confirmDeleteId === event.id && (
                  <div className={`${styles.confirmBar} ${styles.confirmBarDanger}`} role="alert">
                    <span>
                      确认批准把《<strong>{event.mediaTitle}</strong>》对应的网盘原文件移入回收站吗？
                    </span>
                    <div className={styles.headerActions}>
                      <button
                        type="button"
                        className="ghost-button"
                        onClick={() => setConfirmDeleteId(null)}
                        disabled={isActing}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className={styles.dangerButton}
                        onClick={() => void handleDeleteEventAction(event, "approve_delete_cloud")}
                        disabled={isActing || !sentinelHealthy}
                      >
                        {isActing ? (
                          <Loader2 size={13} className={styles.spin} />
                        ) : (
                          <Trash2 size={13} />
                        )}
                        确认删除云端原文件
                      </button>
                    </div>
                  </div>
                )}

                {isActionable && (
                  <div className={styles.headerActions}>
                    <button
                      type="button"
                      className={styles.dangerButton}
                      onClick={() => setConfirmDeleteId(event.id)}
                      disabled={isActing || !sentinelHealthy}
                      title={
                        sentinelHealthy
                          ? "批准把网盘原文件移入回收站"
                          : "挂载暗哨异常，已禁止云端删除"
                      }
                    >
                      <Trash2 size={13} />
                      批准删除云端原文件
                    </button>
                    <button
                      type="button"
                      className={`primary-button ${styles.compactButton}`}
                      onClick={() => void handleDeleteEventAction(event, "reject_restore_local")}
                      disabled={isActing}
                    >
                      {isActing ? (
                        <Loader2 size={13} className={styles.spin} />
                      ) : (
                        <RotateCcw size={13} />
                      )}
                      驳回并恢复本地 STRM
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

function ConflictSideCard({
  badge,
  side,
  variant,
  recommended = false,
}: {
  badge: string;
  side: StrmConflictSide;
  variant: "existing" | "incoming";
  recommended?: boolean;
}) {
  return (
    <div
      className={`${styles.conflictSideCard} ${
        variant === "existing" ? styles.conflictSideExisting : styles.conflictSideIncoming
      }`}
    >
      <div className={styles.conflictSideTitle}>
        <div className={styles.mappingTags}>
          <span className={`${styles.tag} ${variant === "existing" ? styles.tagAccent : styles.tagInfo}`}>
            {badge}
          </span>
          {recommended && <span className={`${styles.tag} ${styles.tagAccent}`}>推荐保留</span>}
        </div>
        <span className={styles.tag}>
          <HardDrive size={11} />
          {side.storageLabel}
        </span>
      </div>
      <div className={styles.conflictFileName}>{side.fileName}</div>
      <div className={styles.mappingTags}>
        <span className={styles.tag}>{formatStrmBytes(side.fileSizeBytes)}</span>
        {side.qualityTag && <span className={`${styles.tag} ${styles.tagInfo}`}>{side.qualityTag}</span>}
      </div>
      <div className={styles.conflictPathLine}>
        路径：{side.openlistPath || side.remotePath || "—"}
      </div>
    </div>
  );
}
