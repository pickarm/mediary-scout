"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, CircleAlert, LoaderCircle, Pause, Play, RefreshCw, Square } from "lucide-react";
import { extractMediaTechTags } from "@media-track/workflow/naming";
import {
  loadOrganizationHistory,
  retryFailedOrganizations,
  stopOrganizations,
  type OrganizationHistoryItem,
  type OrganizationHistoryPage,
  type OrganizationHistoryStatusFilter,
} from "./library-organization-client";
import styles from "./library-organization-history.module.css";

const ACTIVE_POLL_MS = 3_000;
const IDLE_POLL_MS = 12_000;

const STATUS_TABS: readonly { id: OrganizationHistoryStatusFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "active", label: "进行中" },
  { id: "verified", label: "已整理" },
  { id: "failed", label: "失败" },
];

export function LibraryOrganizationHistory({
  storageId,
  refreshTrigger = 0,
  frozen = false,
  onActiveWorkChange,
  onActiveSummaryChange,
}: {
  storageId: string | null;
  refreshTrigger?: number;
  frozen?: boolean;
  onActiveWorkChange?: (active: boolean) => void;
  onActiveSummaryChange?: (summary: { hasActiveWork: boolean; pendingConfirmCount: number }) => void;
}) {
  const [status, setStatus] = useState<OrganizationHistoryStatusFilter>("all");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [liveRefresh, setLiveRefresh] = useState(true);
  const [data, setData] = useState<OrganizationHistoryPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const lastTriggerRef = useRef(refreshTrigger);

  const fetchHistory = useCallback(async (
    targetStorageId: string,
    nextPage: number,
    nextPageSize: number,
    nextStatus: OrganizationHistoryStatusFilter,
    background: boolean,
  ) => {
    const scopeGen = generation.current;
    if (!background) {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      setLoading(true);
    }
    const signal = controllerRef.current?.signal;
    try {
      const result = await loadOrganizationHistory(
        targetStorageId,
        { page: nextPage, pageSize: nextPageSize, status: nextStatus },
        signal,
      );
      if (generation.current !== scopeGen || signal?.aborted) return;
      setData(result);
      setError(null);
      if (result.totalPages > 0 && nextPage > result.totalPages) {
        setPage(result.totalPages);
      }
    } catch (cause) {
      if (signal?.aborted || generation.current !== scopeGen) return;
      setError(cause instanceof Error ? cause.message : "读取整理记录失败。");
    } finally {
      if (generation.current === scopeGen && !background) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    generation.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = new AbortController();
    setPage(1);
    setData(null);
    setError(null);
    setActionNotice(null);
    setRetrying(false);
    if (storageId) {
      void fetchHistory(storageId, 1, pageSize, status, false);
    }
    return () => {
      controllerRef.current?.abort();
    };
  }, [storageId, pageSize, status, fetchHistory]);

  useEffect(() => {
    if (!storageId) return;
    if (refreshTrigger !== lastTriggerRef.current) {
      lastTriggerRef.current = refreshTrigger;
      setPage(1);
      void fetchHistory(storageId, 1, pageSize, status, false);
      return;
    }
    void fetchHistory(storageId, page, pageSize, status, false);
  }, [storageId, page, pageSize, status, refreshTrigger, fetchHistory]);

  const hasActiveWork = data?.activeSummary.hasActiveWork ?? false;
  const haltNotice = data?.activeSummary.haltNotice ?? null;
  const pendingConfirmCount = data?.activeSummary.pendingConfirmCount ?? 0;

  useEffect(() => {
    onActiveWorkChange?.(hasActiveWork);
    onActiveSummaryChange?.({ hasActiveWork, pendingConfirmCount });
  }, [hasActiveWork, pendingConfirmCount, onActiveWorkChange, onActiveSummaryChange]);

  useEffect(() => {
    if (!storageId || !liveRefresh) return;
    const intervalMs = hasActiveWork ? ACTIVE_POLL_MS : IDLE_POLL_MS;
    const poll = () => {
      if (document.visibilityState === "hidden") return;
      void fetchHistory(storageId, page, pageSize, status, true);
    };
    const timer = window.setInterval(poll, intervalMs);
    const onVisible = () => {
      if (document.visibilityState === "visible") poll();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [storageId, liveRefresh, hasActiveWork, page, pageSize, status, fetchHistory]);

  const totalPages = data?.totalPages ?? 1;
  const pageNumbers = useMemo(() => visiblePageNumbers(page, totalPages), [page, totalPages]);

  const countFor = (id: OrganizationHistoryStatusFilter): number => {
    if (!data) return 0;
    if (id === "all") return data.counts.all;
    if (id === "active") return data.counts.running + data.counts.planned;
    return data.counts[id];
  };

  const handleRetryFailed = async () => {
    if (!storageId || frozen || retrying || loading) return;
    setRetrying(true);
    setError(null);
    setActionNotice(null);
    try {
      const result = await retryFailedOrganizations(storageId, controllerRef.current?.signal);
      const skipped = result.skippedStalePlans ?? 0;
      setActionNotice(
        result.retriedPlans > 0 && skipped > 0
          ? `已重新提交 ${result.retriedPlans} 个失败整理清单（同时跳过 ${skipped} 个已过时的历史清单），后台正在实时重试…`
          : result.retriedPlans > 0
            ? `已重新提交 ${result.retriedPlans} 个失败整理清单，后台正在实时重试…`
            : skipped > 0
              ? `检测到 ${skipped} 个历史失败清单已过时（原文件位置或识别记录已变更），已自动跳过；请点击「开始单次整理」重新扫描处理。`
              : "未发现可重试的存量整理失败清单（新片入库历史失败请在媒体库或活动页重试）。",
      );
      setLiveRefresh(true);
      await fetchHistory(storageId, page, pageSize, status, false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "提交失败项重试失败。");
    } finally {
      setRetrying(false);
    }
  };

  const handleStop = async () => {
    if (!storageId || stopping || !hasActiveWork) return;
    const scopeGen = ++generation.current;
    controllerRef.current?.abort();
    const stopController = new AbortController();
    controllerRef.current = stopController;
    setStopping(true);
    setError(null);
    setActionNotice(null);
    try {
      await stopOrganizations(storageId, stopController.signal);
      if (generation.current !== scopeGen || stopController.signal.aborted) return;
      if (controllerRef.current === stopController) {
        controllerRef.current = null;
      }
      setData((current) =>
        current
          ? {
              ...current,
              activeSummary: {
                ...current.activeSummary,
                hasActiveWork: false,
                stage: "idle",
              },
            }
          : current,
      );
      onActiveWorkChange?.(false);
      onActiveSummaryChange?.({ hasActiveWork: false, pendingConfirmCount });
      await fetchHistory(storageId, page, pageSize, status, false);
      if (generation.current === scopeGen) {
        setActionNotice("已停止当前网盘的扫描与整理任务。");
      }
    } catch (cause) {
      if (!stopController.signal.aborted && generation.current === scopeGen) {
        setError(cause instanceof Error ? cause.message : "停止整理失败。");
      }
    } finally {
      if (generation.current === scopeGen) {
        setStopping(false);
      }
    }
  };

  if (!storageId) return null;

  const latestScan = data?.activeSummary.latestScanTask ?? null;
  const stage = data?.activeSummary.stage ?? "idle";
  const scanRunning = Boolean(latestScan && ["queued", "running", "cancelling"].includes(latestScan.status));

  return (
    <section className={`panel ${styles.panel}`} aria-label="整理记录" data-testid="history-panel">
      <div className={styles.header}>
        <div>
          <div className={styles.headerTitle}>
            <h2>整理记录</h2>
            <span className={`${styles.liveBadge} ${liveRefresh ? "" : styles.liveBadgeIdle}`}>
              <i className={styles.liveDot} />
              {liveRefresh
                ? (hasActiveWork ? "实时刷新中（每 3 秒）" : "自动刷新中（空闲每 12 秒）")
                : "自动刷新已暂停"}
            </span>
          </div>
          <p>按最近更新倒序展示当前网盘的重命名与归档明细，支持翻页与实时跟踪执行进度。</p>
        </div>
        <div className={styles.headerControls}>
          {hasActiveWork && (
            <button
              type="button"
              className={styles.dangerButton}
              data-testid="btn-stop-organize-history"
              onClick={() => void handleStop()}
              disabled={stopping || loading}
            >
              <Square size={13} />
              {stopping ? "正在停止…" : "停止整理"}
            </button>
          )}
          {(data?.counts.failed ?? 0) > 0 && !frozen && (
            <button
              type="button"
              className="secondary-button"
              data-testid="btn-retry-failed"
              onClick={() => void handleRetryFailed()}
              disabled={retrying || loading}
            >
              <RefreshCw size={13} className={retrying ? styles.spin : ""} />
              {retrying ? "正在重试…" : `重试失败项（${data?.counts.failed ?? 0}）`}
            </button>
          )}
          <button
            type="button"
            className="secondary-button"
            data-testid="btn-toggle-live-refresh"
            onClick={() => setLiveRefresh((current) => !current)}
          >
            {liveRefresh ? <><Pause size={13} />暂停刷新</> : <><Play size={13} />开启实时刷新</>}
          </button>
          <button
            type="button"
            className="secondary-button"
            data-testid="btn-refresh-history"
            onClick={() => void fetchHistory(storageId, page, pageSize, status, false)}
            disabled={loading}
          >
            <RefreshCw size={13} className={loading ? styles.spin : ""} />刷新
          </button>
        </div>
      </div>

      {haltNotice && (
        <div className={styles.haltBanner} role="alert" data-testid="halt-banner">
          <div className={styles.haltBody}>
            <CircleAlert size={17} className={styles.haltIcon} />
            <div>
              <div className={styles.haltTitle}>连续失败过多，已自动停止整理</div>
              <div className={styles.haltDesc}>
                连续失败 {haltNotice.consecutiveFailures} 项，剩余 {haltNotice.remainingPlanned} 项待处理已暂停；最近失败原因：{haltNotice.lastError || "未知错误"}
              </div>
            </div>
          </div>
          {!frozen && (
            <button
              type="button"
              className="secondary-button"
              onClick={() => void handleRetryFailed()}
              disabled={retrying || loading}
            >
              <RefreshCw size={13} className={retrying ? styles.spin : ""} />
              {retrying ? "正在重试…" : "重试失败项"}
            </button>
          )}
        </div>
      )}

      {actionNotice && (
        <div className={styles.activeBanner} role="status">
          <span>{actionNotice}</span>
        </div>
      )}

      {hasActiveWork && (
        <div className={styles.activeBanner} role="status">
          <div className={styles.activeStats}>
            {scanRunning && latestScan && (
              <span>
                正在扫描目录：<strong>{latestScan.directoriesDone}</strong> / {latestScan.directoriesDiscovered} · 已发现文件 <strong>{latestScan.filesDiscovered}</strong>
              </span>
            )}
            {stage === "identifying" && (
              <span>
                目录扫描已完成，正在进行规则与 AI 介入识别…
              </span>
            )}
            {data && (data.activeSummary.activePlanCount > 0 || data.counts.running > 0) && (
              <span>
                正在并发整理：处理中 <strong>{data.counts.running}</strong> · 排队中 <strong>{data.counts.planned}</strong>
              </span>
            )}
          </div>
          <div className={styles.headerControls}>
            <span>系统自动完成扫描 → 复用数据库身份 → 并发重命名归档</span>
            <button
              type="button"
              className={styles.dangerButton}
              onClick={() => void handleStop()}
              disabled={stopping || loading}
            >
              <Square size={12} />
              {stopping ? "正在停止…" : "停止整理"}
            </button>
          </div>
        </div>
      )}

      <div className={styles.filtersBar}>
        <div className={styles.filterPills} role="group" aria-label="记录状态筛选">
          {STATUS_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              data-testid={`history-filter-${tab.id}`}
              className={`${styles.filterPill} ${status === tab.id ? styles.filterPillActive : ""}`}
              onClick={() => {
                setStatus(tab.id);
                setPage(1);
              }}
            >
              <span>{tab.label}</span>
              <span>{countFor(tab.id)}</span>
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className={styles.errorAlert} role="alert">
          <CircleAlert size={16} />
          <span>{error}</span>
        </div>
      )}

      {loading && !data ? (
        <div className={styles.empty}>
          <LoaderCircle size={18} className={styles.spin} /> 正在读取整理记录…
        </div>
      ) : !data || data.items.length === 0 ? (
        <div className={styles.empty}>
          {status === "all"
            ? "当前网盘还没有整理记录。勾选上方目录并点击「开始单次整理」或新增入库后，记录会实时显示在这里。"
            : "当前筛选条件下没有整理记录。"}
        </div>
      ) : (
        <div className={styles.list}>
          {data.items.map((item) => (
            <HistoryRow key={`${item.source ?? "organization"}:${item.taskId}:${item.operationKey}:${item.operationId}`} item={item} />
          ))}
        </div>
      )}

      <div className={styles.pagination}>
        <div className={styles.pageInfo}>
          <span>共 {data?.total ?? 0} 条 · 第 {page} / {totalPages} 页</span>
          <label>
            每页{" "}
            <select
              aria-label="每页记录数"
              className={styles.pageSizeSelect}
              value={pageSize}
              onChange={(event) => {
                setPageSize(Number(event.target.value));
                setPage(1);
              }}
            >
              <option value={20}>20 条</option>
              <option value={50}>50 条</option>
            </select>
          </label>
        </div>

        <div className={styles.pageControls} aria-label="整理记录分页">
          <button
            type="button"
            className="secondary-button"
            data-testid="history-page-prev"
            onClick={() => setPage((current) => Math.max(1, current - 1))}
            disabled={page <= 1 || loading}
          >
            <ChevronLeft size={14} />上一页
          </button>
          {pageNumbers.map((entry, index) => (
            entry === "ellipsis"
              ? <span key={`ellipsis-${index}`} className={styles.ellipsis}>…</span>
              : (
                <button
                  key={entry}
                  type="button"
                  className={`${styles.pageNumber} ${entry === page ? styles.pageNumberActive : ""}`}
                  onClick={() => setPage(entry)}
                  disabled={loading}
                  aria-current={entry === page ? "page" : undefined}
                >
                  {entry}
                </button>
              )
          ))}
          <button
            type="button"
            className="secondary-button"
            data-testid="history-page-next"
            onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
            disabled={page >= totalPages || loading}
          >
            下一页<ChevronRight size={14} />
          </button>
        </div>
      </div>
    </section>
  );
}

function HistoryRow({ item }: { item: OrganizationHistoryItem }) {
  const tech = extractMediaTechTags(item.originalName);
  const badges = [tech.resolution, tech.videoSource, tech.dynamicRange, tech.videoCodec, tech.audioCodec, tech.fps, tech.releaseGroup].filter(Boolean);
  const isSubtitle = item.pairedFileId !== item.fileId;
  const identityLabel = item.identity
    ? `${item.identity.title}${item.identity.year ? ` (${item.identity.year})` : ""}${item.identity.mediaType !== "movie" && item.identity.episodeCode ? ` · ${item.identity.episodeCode}` : ""}`
    : item.targetName;

  return (
    <article className={styles.row}>
      <div className={styles.rowTop}>
        <div className={styles.rowTitleGroup}>
          <span className={`${styles.statusBadge} ${styles[`status_${item.status}`] ?? ""}`}>
            {statusLabel(item.status)}
          </span>
          {item.source === "acquisition" && <span className={styles.acquisitionTag}>新片入库</span>}
          <strong>{identityLabel}</strong>
          {isSubtitle && <span className={styles.subtitleTag}>随行字幕</span>}
        </div>
        <span className={styles.rowTime}>{formatDateTime(item.updatedAt)}</span>
      </div>

      {badges.length > 0 && (
        <div className={styles.techRow}>
          {badges.map((badge) => (
            <span key={badge} className={styles.techChip}>{badge}</span>
          ))}
        </div>
      )}

      <div className={styles.pathBox}>
        <span className={styles.pathOld}>原文件：{item.originalName}</span>
        <span className={styles.pathNew}>目标路径：{item.targetRelativePath}</span>
      </div>

      {item.error && <div className={styles.errorBox}>失败原因：{item.error}</div>}
    </article>
  );
}

function statusLabel(status: OrganizationHistoryItem["status"]): string {
  const labels: Record<OrganizationHistoryItem["status"], string> = {
    planned: "排队中",
    running: "处理中",
    verified: "已整理",
    failed: "失败",
  };
  return labels[status];
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }).format(date);
}

function visiblePageNumbers(current: number, total: number): Array<number | "ellipsis"> {
  if (total <= 7) {
    return Array.from({ length: total }, (_, index) => index + 1);
  }
  const pages = new Set<number>([1, total, current - 1, current, current + 1]);
  const sorted = [...pages].filter((n) => n >= 1 && n <= total).sort((a, b) => a - b);
  const result: Array<number | "ellipsis"> = [];
  for (let index = 0; index < sorted.length; index += 1) {
    const value = sorted[index]!;
    if (index > 0 && value - sorted[index - 1]! > 1) {
      result.push("ellipsis");
    }
    result.push(value);
  }
  return result;
}
