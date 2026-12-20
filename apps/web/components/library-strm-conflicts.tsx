"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  HardDrive,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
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
import styles from "./library-strm-panel.module.css";

export type StrmConflictsSection = "conflicts" | "deletes";

export interface LibraryStrmConflictsProps {
  activeSection: StrmConflictsSection;
  refreshTrigger?: number;
  sentinelHealthy: boolean;
  onCountsMutated?: () => Promise<void> | void;
}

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

  const [deleteCloudFlags, setDeleteCloudFlags] = useState<Record<string, boolean>>({});
  const [confirmConflict, setConfirmConflict] = useState<{
    id: string;
    resolution: "keep_existing" | "keep_incoming";
    discardedSide: StrmConflictSide;
  } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [actingIds, setActingIds] = useState<ReadonlySet<string>>(() => new Set());

  const genRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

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
    setConfirmDeleteId(null);

    try {
      if (activeSection === "conflicts") {
        const list = await loadStrmConflicts(conflictFilter, controller.signal);
        if (genRef.current !== gen || controller.signal.aborted) return;
        setConflicts(list);
      } else {
        const list = await loadStrmDeleteEvents(deleteFilter, controller.signal);
        if (genRef.current !== gen || controller.signal.aborted) return;
        setDeleteEvents(list);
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
  }, [activeSection, conflictFilter, deleteFilter]);

  useEffect(() => {
    void fetchCurrentList();
    return () => {
      controllerRef.current?.abort();
    };
  }, [fetchCurrentList, refreshTrigger]);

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
    const wantsCloudDelete = Boolean(deleteCloudFlags[conflict.id]) && sentinelHealthy;
    if (wantsCloudDelete && (resolution === "keep_existing" || resolution === "keep_incoming")) {
      const discardedSide =
        resolution === "keep_existing" ? conflict.incomingSide : conflict.existingSide;
      setConfirmConflict({ id: conflict.id, resolution, discardedSide });
      return;
    }
    void executeResolveConflict(conflict, resolution, false);
  };

  const handleDeleteEventAction = async (
    event: StrmDeleteEventRecord,
    action: "approve_delete_cloud" | "reject_restore_local",
  ) => {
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
              ? "不同网盘里同时存了同一部电影或同一集时，巡影绝不盲目覆盖，而是把双方画质、体积和来源并排摆出来等你拍板。"
              : "查看本地目录巡检与 Emby Webhook 捕捉到的删片记录；批准后才会把网盘原文件移入回收站，手滑误删可一键恢复本地 STRM。"}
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
              >
                仅待处理
              </button>
              <button
                type="button"
                data-testid="strm-conflict-filter-all"
                className={`${styles.filterButton} ${conflictFilter === "all" ? styles.filterButtonActive : ""}`}
                onClick={() => setConflictFilter("all")}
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
              >
                仅待审批
              </button>
              <button
                type="button"
                data-testid="strm-delete-filter-all"
                className={`${styles.filterButton} ${deleteFilter === "all" ? styles.filterButtonActive : ""}`}
                onClick={() => setDeleteFilter("all")}
              >
                全部审计历史
              </button>
            </div>
          )}

          <button
            type="button"
            className="secondary-button"
            onClick={() => void fetchCurrentList()}
            disabled={loading}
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
              const isActing = actingIds.has(conflict.id);
              const deleteCloud = Boolean(deleteCloudFlags[conflict.id]) && sentinelHealthy;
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
                    />
                    <ConflictSideCard
                      badge="新发现版本（跨盘撞车）"
                      side={conflict.incomingSide}
                      variant="incoming"
                    />
                  </div>

                  {isPending && (
                    <div className={styles.conflictFooter}>
                      <label className={styles.checkboxRow}>
                        <input
                          type="checkbox"
                          checked={deleteCloud}
                          onChange={(event) => {
                            const checked = event.target.checked;
                            setDeleteCloudFlags((prev) => ({
                              ...prev,
                              [conflict.id]: checked,
                            }));
                            if (!checked && confirmConflict?.id === conflict.id) {
                              setConfirmConflict(null);
                            }
                          }}
                          disabled={isActing || !sentinelHealthy}
                        />
                        <div className={styles.checkboxCopy}>
                          <strong>裁决只留一版时，顺便把舍弃的那一版从网盘移入回收站</strong>
                          <span>
                            {sentinelHealthy
                              ? "默认不勾选（只改本地 STRM，不动网盘原文件）。勾选后会在执行前再次让你核对要删除的文件名。"
                              : "当前本地挂载暗哨异常，已临时锁死顺带删除云端原文件，仅支持切换本地 STRM 版本。"}
                          </span>
                        </div>
                      </label>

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
            const isActionable =
              event.status === "pending_approval"
              || event.status === "tripped"
              || event.status === "failed";
            const isActing = actingIds.has(event.id);
            return (
              <article
                key={event.id}
                className={`${styles.deleteCard} ${isActionable ? styles.deleteCardPending : ""}`}
              >
                <div className={styles.mappingTop}>
                  <div className={styles.mappingTags}>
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
}: {
  badge: string;
  side: StrmConflictSide;
  variant: "existing" | "incoming";
}) {
  return (
    <div
      className={`${styles.conflictSideCard} ${
        variant === "existing" ? styles.conflictSideExisting : styles.conflictSideIncoming
      }`}
    >
      <div className={styles.conflictSideTitle}>
        <span className={`${styles.tag} ${variant === "existing" ? styles.tagAccent : styles.tagInfo}`}>
          {badge}
        </span>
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
