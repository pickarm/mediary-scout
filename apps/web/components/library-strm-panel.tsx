"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  CircleAlert,
  FolderCog,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
} from "lucide-react";
import { useSmartLogScroll } from "./use-smart-log-scroll";
import type { SafeLibraryStorage } from "./library-scan-client";
import {
  MAX_VISIBLE_STRM_LOGS,
  STRM_RUN_MODE_LABELS,
  buildStrmLogStreamUrl,
  getErrorMessage,
  loadStrmOverview,
  mergeStrmLogs,
  runStrmAction,
  type StrmLiveActivity,
  type StrmLogEntry,
  type StrmOverviewResponse,
  type StrmRunAction,
  type StrmRunningJobView,
  type StrmSettingsView,
  type StrmStreamSnapshotEvent,
  type StrmTaskStage,
} from "./library-strm-client";
import { LibraryStrmConflicts } from "./library-strm-conflicts";
import { LibraryStrmMappings } from "./library-strm-mappings";
import { LibraryStrmScraperConfig } from "./library-strm-scraper-config";
import styles from "./library-strm-panel.module.css";

export interface LibraryStrmPanelProps {
  storages: readonly SafeLibraryStorage[];
  onBadgeChange?: (counts: { pendingConflicts: number; pendingDeletes: number }) => void;
}

type StrmSubTab = "mappings" | "config" | "conflicts" | "deletes";
type StrmLogFilter = "all" | "strm" | "scrape" | "sync" | "delete" | "error";

const FALLBACK_POLL_MS = 4_000;
const SSE_RETRY_MS = 10_000;

const LOG_FILTERS: readonly { id: StrmLogFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "strm", label: "STRM" },
  { id: "scrape", label: "刮削" },
  { id: "sync", label: "同步" },
  { id: "delete", label: "删片" },
  { id: "error", label: "异常" },
];

const STAGE_LABELS: Record<StrmTaskStage, string> = {
  strm: "STRM",
  scrape: "刮削",
  sync: "同步",
  delete: "删片",
  system: "系统",
};

function formatClock(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  return new Intl.DateTimeFormat("zh-CN", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

export function LibraryStrmPanel({ storages, onBadgeChange }: LibraryStrmPanelProps) {
  const [overview, setOverview] = useState<StrmOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [subTab, setSubTab] = useState<StrmSubTab>("mappings");
  const [conflictsRefreshTrigger, setConflictsRefreshTrigger] = useState(0);

  const [runningJob, setRunningJob] = useState<StrmRunningJobView | null>(null);
  const [liveActivity, setLiveActivity] = useState<StrmLiveActivity | null>(null);
  const [logs, setLogs] = useState<StrmLogEntry[]>([]);
  const [connectionMode, setConnectionMode] = useState<"connecting" | "sse" | "polling">(
    "connecting",
  );
  const [logFilter, setLogFilter] = useState<StrmLogFilter>("all");
  const [logsCollapsed, setLogsCollapsed] = useState(false);

  const [pendingAction, setPendingAction] = useState<StrmRunAction | null>(null);
  const [confirmForceRescrape, setConfirmForceRescrape] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const lastSeqRef = useRef(0);
  const clearedSeqRef = useRef(0);
  const wasActiveRef = useRef(false);
  const overviewControllerRef = useRef<AbortController | null>(null);
  const lastBadgeRef = useRef<{ pendingConflicts: number; pendingDeletes: number } | null>(null);
  const onBadgeChangeRef = useRef(onBadgeChange);
  onBadgeChangeRef.current = onBadgeChange;

  const notifyBadges = useCallback((pendingConflicts: number, pendingDeletes: number) => {
    const prev = lastBadgeRef.current;
    if (
      prev
      && prev.pendingConflicts === pendingConflicts
      && prev.pendingDeletes === pendingDeletes
    ) {
      return;
    }
    lastBadgeRef.current = { pendingConflicts, pendingDeletes };
    onBadgeChangeRef.current?.({ pendingConflicts, pendingDeletes });
  }, []);

  const refreshOverview = useCallback(
    async (options: { silent?: boolean } = {}) => {
      overviewControllerRef.current?.abort();
      const controller = new AbortController();
      overviewControllerRef.current = controller;
      if (!options.silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const next = await loadStrmOverview(controller.signal);
        if (controller.signal.aborted) return;
        const prevActive = wasActiveRef.current;
        const nextActive = Boolean(next.runningJob?.active);
        setOverview(next);
        setRunningJob(next.runningJob);
        wasActiveRef.current = nextActive;
        if (prevActive && !nextActive) {
          setLiveActivity(null);
          setConflictsRefreshTrigger((c) => c + 1);
        }
        notifyBadges(next.counts.pendingConflicts, next.counts.pendingDeletes);
        setLoadError(null);
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (!options.silent) {
          setLoadError(getErrorMessage(cause, "加载 STRM 控制台概览失败，请稍后重试。"));
        }
      } finally {
        if (!controller.signal.aborted && !options.silent) {
          setLoading(false);
        }
      }
    },
    [notifyBadges],
  );

  useEffect(() => {
    void refreshOverview();
    return () => {
      overviewControllerRef.current?.abort();
    };
  }, [refreshOverview]);

  // 实时 SSE 日志与进度流（断线自动重连 + 轮询兜底）
  useEffect(() => {
    let disposed = false;
    let source: EventSource | null = null;
    let pollTimer: number | null = null;
    let retryTimer: number | null = null;

    const clearTimers = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const closeSource = () => {
      if (source) {
        source.close();
        source = null;
      }
    };

    const handleJobTransition = (nextActive: boolean) => {
      const prev = wasActiveRef.current;
      wasActiveRef.current = nextActive;
      if (prev && !nextActive) {
        setLiveActivity(null);
        void refreshOverview({ silent: true });
        setConflictsRefreshTrigger((c) => c + 1);
      }
    };

    const startPollingFallback = () => {
      if (disposed || pollTimer !== null) return;
      setConnectionMode("polling");
      pollTimer = window.setInterval(() => {
        if (disposed || document.visibilityState === "hidden") return;
        void refreshOverview({ silent: true });
      }, FALLBACK_POLL_MS);
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (!disposed) connectSse();
      }, SSE_RETRY_MS);
    };

    const connectSse = () => {
      if (disposed) return;
      closeSource();
      if (typeof EventSource === "undefined") {
        startPollingFallback();
        return;
      }
      setConnectionMode("connecting");
      const url = buildStrmLogStreamUrl(
        lastSeqRef.current > 0 ? lastSeqRef.current : undefined,
      );
      const es = new EventSource(url);
      source = es;

      es.addEventListener("open", () => {
        if (disposed || source !== es) return;
        clearTimers();
        setConnectionMode("sse");
      });

      es.addEventListener("snapshot", (event) => {
        if (disposed || source !== es) return;
        try {
          const data = JSON.parse((event as MessageEvent<string>).data) as StrmStreamSnapshotEvent;
          setConnectionMode("sse");
          if (typeof data.lastSeq === "number" && data.lastSeq > lastSeqRef.current) {
            lastSeqRef.current = data.lastSeq;
          }
          if (Array.isArray(data.logs) && data.logs.length > 0) {
            for (const entry of data.logs) {
              if (entry.seq > lastSeqRef.current) lastSeqRef.current = entry.seq;
            }
            setLogs((current) =>
              mergeStrmLogs(current, data.logs ?? [], clearedSeqRef.current, MAX_VISIBLE_STRM_LOGS),
            );
          }
          if (data.activity !== undefined) {
            setLiveActivity(data.activity);
          }
          if (data.runningJob !== undefined) {
            setRunningJob(data.runningJob);
            handleJobTransition(Boolean(data.runningJob?.active));
          } else if (typeof data.active === "boolean") {
            setRunningJob((prev) => ({
              active: data.active ?? false,
              mode: data.mode ?? prev?.mode ?? null,
              done: data.activity?.done ?? prev?.done ?? 0,
              total: data.activity?.total ?? prev?.total ?? 0,
              currentItem: data.activity?.activeFile ?? prev?.currentItem ?? null,
            }));
            handleJobTransition(data.active);
          }
        } catch {
          // 忽略异常 SSE 帧
        }
      });

      es.addEventListener("log", (event) => {
        if (disposed || source !== es) return;
        try {
          const entry = JSON.parse((event as MessageEvent<string>).data) as StrmLogEntry;
          if (entry.seq > lastSeqRef.current) lastSeqRef.current = entry.seq;
          setLogs((current) =>
            mergeStrmLogs(current, [entry], clearedSeqRef.current, MAX_VISIBLE_STRM_LOGS),
          );
          if (entry.progress) {
            const { done, total } = entry.progress;
            setRunningJob((prev) =>
              prev
                ? {
                    ...prev,
                    done: Math.max(prev.done, done),
                    total: Math.max(prev.total, total, done),
                    currentItem: entry.fileName ?? prev.currentItem,
                  }
                : prev,
            );
            setLiveActivity((prev) => ({
              stage: entry.stage,
              activeFile: entry.fileName ?? prev?.activeFile ?? null,
              actionText: entry.message,
              done,
              total: Math.max(total, done),
              updatedAt: entry.timestamp,
            }));
          }
        } catch {
          // 忽略异常日志帧
        }
      });

      es.addEventListener("activity", (event) => {
        if (disposed || source !== es) return;
        try {
          const activity = JSON.parse((event as MessageEvent<string>).data) as StrmLiveActivity;
          setLiveActivity(activity);
          const nextActive = activity.stage !== "idle";
          setRunningJob((prev) => ({
            active: nextActive,
            mode: nextActive ? prev?.mode ?? activity.stage : null,
            done: activity.done ?? prev?.done ?? 0,
            total: activity.total ?? prev?.total ?? 0,
            currentItem: activity.activeFile,
          }));
          handleJobTransition(nextActive);
        } catch {
          // 忽略异常活动帧
        }
      });

      es.onerror = () => {
        if (disposed || source !== es) return;
        closeSource();
        startPollingFallback();
      };
    };

    connectSse();

    return () => {
      disposed = true;
      closeSource();
      clearTimers();
    };
  }, [refreshOverview]);

  const filteredLogs = useMemo(() => {
    if (logFilter === "all") return logs;
    if (logFilter === "error") {
      return logs.filter((entry) => entry.level === "error" || entry.level === "warn");
    }
    return logs.filter((entry) => entry.stage === logFilter);
  }, [logs, logFilter]);

  const filterCounts = useMemo(() => {
    const counts = {
      all: logs.length,
      strm: 0,
      scrape: 0,
      sync: 0,
      delete: 0,
      error: 0,
    };
    for (const entry of logs) {
      if (entry.stage === "strm") counts.strm += 1;
      else if (entry.stage === "scrape") counts.scrape += 1;
      else if (entry.stage === "sync") counts.sync += 1;
      else if (entry.stage === "delete") counts.delete += 1;
      if (entry.level === "error" || entry.level === "warn") counts.error += 1;
    }
    return counts;
  }, [logs]);

  const lastVisibleLogSeq = filteredLogs[filteredLogs.length - 1]?.seq ?? 0;

  const {
    containerRef: terminalRef,
    isFollowing: autoScroll,
    unreadCount: unreadLogCount,
    setFollowing: setAutoScroll,
    handleScroll: handleTerminalScroll,
    jumpToBottom,
  } = useSmartLogScroll<HTMLDivElement>({
    latestKey: lastVisibleLogSeq,
    totalCount: filteredLogs.length,
    enabled: !logsCollapsed,
    defaultFollowing: true,
    resetKey: logFilter,
  });

  const handleClearLogs = () => {
    clearedSeqRef.current = Math.max(clearedSeqRef.current, lastSeqRef.current);
    setLogs([]);
  };

  const triggerRunAction = useCallback(
    async (
      action: StrmRunAction,
      mappingId?: string,
      options?: { forceRefreshIndex?: boolean },
    ) => {
      setPendingAction(action);
      setActionError(null);
      setActionNotice(null);
      setConfirmForceRescrape(false);
      if (action !== "stop") {
        setLogsCollapsed(false);
        setLiveActivity(null);
      }
      try {
        const result = await runStrmAction(action, {
          ...(mappingId ? { mappingId } : {}),
          ...(options?.forceRefreshIndex ? { forceRefreshIndex: true } : {}),
        });
        if (result.runningJob !== undefined) {
          setRunningJob(result.runningJob);
          wasActiveRef.current = Boolean(result.runningJob?.active);
        }
        setActionNotice(
          result.message
            || (action === "stop"
              ? "已发送停止指令，当前步骤收尾后将安全停止。"
              : `已启动「${STRM_RUN_MODE_LABELS[action] ?? action}」，下方实况框将实时滚动展示进度。`),
        );
        void refreshOverview({ silent: true });
      } catch (cause) {
        setActionError(getErrorMessage(cause, "触发 STRM 任务失败，请检查配置后重试。"));
      } finally {
        setPendingAction(null);
      }
    },
    [refreshOverview],
  );

  const handleSettingsSaved = useCallback((nextSettings: StrmSettingsView) => {
    setOverview((prev) => (prev ? { ...prev, settings: nextSettings } : prev));
  }, []);

  const handleCountsOrMappingsMutated = useCallback(async () => {
    await refreshOverview({ silent: true });
  }, [refreshOverview]);

  const isJobActive = Boolean(runningJob?.active);
  const doneCount = liveActivity?.done ?? runningJob?.done ?? 0;
  const totalCount = liveActivity?.total ?? runningJob?.total ?? 0;
  const progressPercent =
    totalCount > 0 ? Math.max(0, Math.min(100, Math.round((doneCount / totalCount) * 100))) : 0;
  const activeModeLabel = runningJob?.mode
    ? STRM_RUN_MODE_LABELS[runningJob.mode] ?? runningJob.mode
    : null;
  const progressHeadline = isJobActive
    ? `正在执行：${activeModeLabel ?? "后台同步与刮削任务"}`
    : logs.length > 0
      ? "当前空闲 · 随时可一键启动同步或刮削"
      : "待命中 · 点击上方「一键存量生成与补缺刮削」立刻查看实时滚动日志";
  const tickerText =
    liveActivity?.actionText
    || (liveActivity?.activeFile ? `正在处理：${liveActivity.activeFile}` : null)
    || (runningJob?.currentItem ? `正在处理：${runningJob.currentItem}` : null)
    || (connectionMode === "sse"
      ? "实时日志通道已连接，任务每处理一部影片都会立刻刷新。"
      : connectionMode === "polling"
        ? "实时流暂不可用，已自动切换为定时同步并等待重连…"
        : "正在建立实时日志连接…");

  const badgeClass = isJobActive
    ? styles.badgeActive
    : connectionMode === "sse"
      ? styles.badgeConnected
      : connectionMode === "polling"
        ? styles.badgePolling
        : "";
  const badgeText = isJobActive
    ? connectionMode === "sse"
      ? "运行中 · 实时流"
      : "运行中 · 轮询同步"
    : connectionMode === "sse"
      ? "空闲 · 已连接"
      : connectionMode === "polling"
        ? "轮询同步中"
        : "正在连接…";

  const scrapedRate =
    overview && overview.counts.entriesTotal > 0
      ? Math.round((overview.counts.scrapedDone / overview.counts.entriesTotal) * 100)
      : 0;

  return (
    <div className={styles.root} data-testid="strm-console">
      {/* 顶部总控概览与一键操作 */}
      <section className={styles.panel} aria-labelledby="strm-console-heading">
        <div className={styles.sectionHeader}>
          <div>
            <h2 id="strm-console-heading">STRM 聚合与 TMM 级刮削控制台</h2>
            <p>
              把多个网盘的电影剧集汇入统一本地 STRM 目录，自动配齐多源评分 NFO 与实用 6 图，让 Emby 与爆米花秒级扫描直连播放。
            </p>
          </div>
          <div className={styles.headerActions}>
            <button
              type="button"
              className="secondary-button"
              data-testid="btn-strm-refresh-overview"
              onClick={() => void refreshOverview()}
              disabled={loading}
            >
              <RefreshCw size={13} className={loading ? styles.spin : ""} />
              刷新状态
            </button>
          </div>
        </div>

        {loadError && (
          <div className={styles.noticeError} role="alert">
            <AlertTriangle size={16} />
            <span>{loadError}</span>
          </div>
        )}

        {loading && !overview ? (
          <div className={styles.loadingBox}>
            <Loader2 size={18} className={styles.spin} />
            <span>正在加载 STRM 与刮削控制台…</span>
          </div>
        ) : overview ? (
          <>
            {/* 挂载健康状态条 */}
            <div
              className={`${styles.sentinelBar} ${
                overview.sentinelHealthy ? "" : styles.sentinelBarDanger
              }`}
              data-testid="strm-sentinel-bar"
              role="status"
            >
              <div className={styles.sentinelLeft}>
                {overview.sentinelHealthy ? (
                  <ShieldCheck size={18} className={styles.sentinelIconOk} />
                ) : (
                  <ShieldAlert size={18} className={styles.sentinelIconDanger} />
                )}
                <div>
                  <div className={styles.sentinelTitle}>
                    {overview.sentinelHealthy
                      ? "本地 STRM 根目录挂载健康（暗哨校验通过）"
                      : "本地 STRM 根目录挂载异常，反向云端删片已自动锁死保护"}
                  </div>
                  <div className={styles.sentinelDesc}>
                    {overview.sentinelMessage
                      || (overview.sentinelHealthy
                        ? "暗哨文件读写正常，可安全执行 STRM 生成、刮削与联动校验。"
                        : "请检查容器宿主机挂载目录与权限后刷新重试。")}
                  </div>
                </div>
              </div>
              <div className={styles.headerActions}>
                <code className={styles.pathCode}>{overview.strmRoot}</code>
                <Link
                  href="/settings?tab=services#strm-root"
                  className="secondary-button"
                  data-testid="link-strm-root-settings"
                >
                  <FolderCog size={13} aria-hidden />
                  去设置修改目录
                </Link>
              </div>
            </div>

            {/* 5 个概览指标卡 */}
            <div className={styles.metricsGrid}>
              <button
                type="button"
                className={`${styles.metricCard} ${styles.metricCardClickable}`}
                onClick={() => setSubTab("mappings")}
              >
                <span className={styles.metricLabel}>已启用目录映射</span>
                <strong className={styles.metricValue}>{overview.counts.mappingsEnabled}</strong>
                <span className={styles.metricHint}>共配置 {overview.mappings.length} 条映射</span>
              </button>

              <div className={styles.metricCard}>
                <span className={styles.metricLabel}>已生成 STRM</span>
                <strong className={styles.metricValue}>{overview.counts.entriesTotal}</strong>
                <span className={styles.metricHint}>本地有效可播条目</span>
              </div>

              <div className={styles.metricCard}>
                <span className={styles.metricLabel}>已完成刮削</span>
                <strong className={styles.metricValue}>{overview.counts.scrapedDone}</strong>
                <span className={styles.metricHint}>
                  {overview.counts.entriesTotal > 0 ? `完成率 ${scrapedRate}%` : "等待首次同步"}
                </span>
              </div>

              <button
                type="button"
                data-testid="strm-metric-conflicts"
                className={`${styles.metricCard} ${styles.metricCardClickable} ${
                  overview.counts.pendingConflicts > 0 ? styles.metricCardWarn : ""
                }`}
                onClick={() => setSubTab("conflicts")}
              >
                <span className={styles.metricLabel}>跨盘撞车待处理</span>
                <strong
                  className={`${styles.metricValue} ${
                    overview.counts.pendingConflicts > 0 ? styles.metricValueWarn : ""
                  }`}
                >
                  {overview.counts.pendingConflicts}
                </strong>
                <span className={styles.metricHint}>
                  {overview.counts.pendingConflicts > 0 ? "点击前往左右对比裁决" : "暂无撞车冲突"}
                </span>
              </button>

              <button
                type="button"
                data-testid="strm-metric-deletes"
                className={`${styles.metricCard} ${styles.metricCardClickable} ${
                  overview.counts.pendingDeletes > 0 ? styles.metricCardDanger : ""
                }`}
                onClick={() => setSubTab("deletes")}
              >
                <span className={styles.metricLabel}>删片待审批</span>
                <strong
                  className={`${styles.metricValue} ${
                    overview.counts.pendingDeletes > 0 ? styles.metricValueDanger : ""
                  }`}
                >
                  {overview.counts.pendingDeletes}
                </strong>
                <span className={styles.metricHint}>
                  {overview.counts.pendingDeletes > 0 ? "点击审核删云端或恢复" : "暂无待审删片"}
                </span>
              </button>
            </div>

            {/* 顺序保护引导条 */}
            <div className={styles.noticeInfo} role="status" data-testid="strm-rename-order-notice">
              <ShieldCheck size={16} style={{ flex: "none", marginTop: 2 }} />
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  flex: 1,
                  minWidth: 0,
                }}
              >
                <span>
                  顺序保护已开启：所有文件须先在「库管理」完成识别与规范重命名（或经搜片自动命名入库），片库工具才会执行刮削；未重命名的文件会自动跳过，避免产生错名 NFO 与配图。
                </span>
                <Link
                  href="/library/manage"
                  className="secondary-button"
                  style={{ flex: "none" }}
                  data-testid="link-library-manage-rename"
                >
                  前往库管理重命名
                </Link>
              </div>
            </div>

            {/* 一键操作按钮栏 */}
            <div className={styles.actionBar}>
              <button
                type="button"
                className={`primary-button ${styles.compactButton}`}
                data-testid="btn-strm-run-full"
                onClick={() => void triggerRunAction("full_sync_and_scrape")}
                disabled={isJobActive || pendingAction !== null || overview.counts.mappingsEnabled === 0}
                title={
                  overview.counts.mappingsEnabled === 0
                    ? "请先在下方新增并启用至少一条网盘目录映射"
                    : "扫描全部已启用映射目录，生成缺失 STRM 并自动补齐 NFO 和实用 6 图"
                }
              >
                {pendingAction === "full_sync_and_scrape" ? (
                  <Loader2 size={14} className={styles.spin} />
                ) : (
                  <Sparkles size={14} />
                )}
                一键存量生成与补缺刮削
              </button>

              <button
                type="button"
                className="secondary-button"
                data-testid="btn-strm-run-scrape-missing"
                onClick={() => void triggerRunAction("scrape_missing")}
                disabled={isJobActive || pendingAction !== null}
              >
                <Play size={13} />
                仅补缺刮削
              </button>

              <button
                type="button"
                className="secondary-button"
                data-testid="btn-strm-run-reconcile"
                onClick={() => void triggerRunAction("reconcile")}
                disabled={isJobActive || pendingAction !== null || overview.counts.mappingsEnabled === 0}
                title="默认复用本地目录索引极速跳过未变动目录，仅穿透检查有变动的目录"
              >
                <RefreshCw size={13} />
                校对云端变动
              </button>

              <button
                type="button"
                className="secondary-button"
                data-testid="btn-strm-run-force-reconcile"
                onClick={() => void triggerRunAction("reconcile", undefined, { forceRefreshIndex: true })}
                disabled={isJobActive || pendingAction !== null || overview.counts.mappingsEnabled === 0}
                title="跳过本地目录索引，强制穿透 OpenList 重查全部目录（仅当怀疑网盘变动未同步时使用）"
              >
                <RefreshCw size={13} />
                穿透重扫目录
              </button>

              <button
                type="button"
                className="ghost-button"
                data-testid="btn-strm-run-force-rescrape"
                onClick={() => setConfirmForceRescrape(true)}
                disabled={isJobActive || pendingAction !== null || overview.counts.entriesTotal === 0}
              >
                强制重刮全部
              </button>

              {isJobActive && (
                <button
                  type="button"
                  className={styles.dangerButton}
                  data-testid="btn-strm-stop"
                  onClick={() => void triggerRunAction("stop")}
                  disabled={pendingAction === "stop"}
                >
                  <Square size={12} />
                  {pendingAction === "stop" ? "正在停止…" : "停止当前任务"}
                </button>
              )}
            </div>

            {confirmForceRescrape && (
              <div className={styles.confirmBar} role="alert">
                <span>
                  确认要重新拉取全部已有条目的多源评分、NFO 与配图吗？（已开启「尊重 Emby 手动锁定」的作品仍会受保护，耗时取决于片库数量）
                </span>
                <div className={styles.headerActions}>
                  <button
                    type="button"
                    className="ghost-button"
                    onClick={() => setConfirmForceRescrape(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className={`primary-button ${styles.compactButton}`}
                    onClick={() => void triggerRunAction("force_rescrape")}
                  >
                    确认开始重刮
                  </button>
                </div>
              </div>
            )}

            {actionNotice && (
              <div className={styles.noticeOk} role="status">
                <CheckCircle2 size={16} />
                <span>{actionNotice}</span>
              </div>
            )}

            {actionError && (
              <div className={styles.noticeError} role="alert">
                <AlertTriangle size={16} />
                <span>{actionError}</span>
              </div>
            )}
          </>
        ) : null}
      </section>

      {/* 最醒目的实时任务进度条与刷刷滚动日志框 */}
      <section
        className={`${styles.panel} ${isJobActive ? styles.panelActive : ""}`}
        aria-label="STRM 与刮削实时执行实况"
        data-testid="strm-live-execution-panel"
      >
        <div className={styles.sectionHeader}>
          <div className={styles.titleGroup}>
            <h3>实时执行实况与滚动日志</h3>
            <span className={`${styles.statusBadge} ${badgeClass}`} data-testid="strm-sse-badge">
              <i className={styles.statusDot} />
              {badgeText}
            </span>
          </div>

          <div className={styles.headerActions}>
            {isJobActive && (
              <button
                type="button"
                className={styles.dangerButton}
                onClick={() => void triggerRunAction("stop")}
                disabled={pendingAction === "stop"}
              >
                <Square size={12} />
                停止任务
              </button>
            )}
            <button
              type="button"
              className="secondary-button"
              data-testid="btn-strm-log-autoscroll"
              onClick={() => (autoScroll ? setAutoScroll(false) : jumpToBottom())}
            >
              {autoScroll ? (
                <>
                  <Pause size={12} />
                  自动滚动
                </>
              ) : (
                <>
                  <Play size={12} />
                  已暂停滚动
                </>
              )}
            </button>
            <button
              type="button"
              className="secondary-button"
              data-testid="btn-strm-log-clear"
              onClick={handleClearLogs}
              disabled={logs.length === 0}
            >
              <Trash2 size={12} />
              清空视图
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => setLogsCollapsed((v) => !v)}
            >
              {logsCollapsed ? (
                <>
                  <ChevronDown size={13} />
                  展开日志
                </>
              ) : (
                <>
                  <ChevronUp size={13} />
                  收起日志
                </>
              )}
            </button>
          </div>
        </div>

        <div className={styles.progressBlock}>
          <div className={styles.progressHead}>
            <span className={styles.progressHeadline}>{progressHeadline}</span>
            <span className={styles.progressFraction}>
              {totalCount > 0 ? `${progressPercent}% · ${doneCount} / ${totalCount} 项` : isJobActive ? "处理中…" : "待命"}
            </span>
          </div>

          <div
            className={styles.track}
            role="progressbar"
            aria-valuenow={progressPercent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className={`${styles.fill} ${
                isJobActive
                  ? styles.fillActive
                  : progressPercent === 100
                    ? styles.fillDone
                    : ""
              }`}
              style={{
                width: `${isJobActive ? Math.max(4, progressPercent) : progressPercent}%`,
              }}
            />
          </div>

          <div className={styles.tickerRow}>
            {isJobActive ? (
              <Loader2 size={14} className={styles.iconRunning} aria-hidden />
            ) : (
              <Circle size={12} className={styles.iconIdle} aria-hidden />
            )}
            <span className={styles.tickerText} title={tickerText}>
              {tickerText}
            </span>
          </div>
        </div>

        {!logsCollapsed && (
          <div className={styles.logSection}>
            <div className={styles.logToolbar}>
              <div className={styles.filterGroup} role="group" aria-label="日志分类筛选">
                {LOG_FILTERS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`${styles.filterButton} ${
                      logFilter === item.id ? styles.filterButtonActive : ""
                    }`}
                    onClick={() => setLogFilter(item.id)}
                  >
                    <span>{item.label}</span>
                    <span>{filterCounts[item.id]}</span>
                  </button>
                ))}
              </div>

              <div className={styles.logToolbarRight}>
                {!autoScroll && (
                  <button
                    type="button"
                    className={styles.jumpBottomButton}
                    onClick={jumpToBottom}
                  >
                    <ArrowDown size={12} />
                    回到底部
                  </button>
                )}
                <span>已显示 {filteredLogs.length} 条</span>
              </div>
            </div>

            <div className={styles.terminalWrap}>
              <div
                ref={terminalRef}
                className={styles.terminal}
                onScroll={handleTerminalScroll}
                data-testid="strm-log-terminal"
                role="log"
                aria-live="polite"
              >
                {filteredLogs.length === 0 ? (
                  <div className={styles.terminalEmpty}>
                    暂无匹配日志；点击「一键存量生成与补缺刮削」或触发同步、刮削、反向删片后，这里会实时刷出每一步细节。
                  </div>
                ) : (
                  filteredLogs.map((entry) => (
                    <div key={entry.seq} className={styles.logRow}>
                      <span className={styles.logTime}>[{formatClock(entry.timestamp)}]</span>
                      <span className={`${styles.logStage} ${styles[`stage_${entry.stage}`] ?? ""}`}>
                        {STAGE_LABELS[entry.stage]}
                      </span>
                      <LogLevelIcon level={entry.level} />
                      <span
                        className={`${styles.logMessage} ${styles[`level_${entry.level}`] ?? ""}`}
                        title={
                          entry.fileName ? `${entry.fileName} — ${entry.message}` : entry.message
                        }
                      >
                        {entry.fileName ? `[${entry.fileName}] ${entry.message}` : entry.message}
                      </span>
                    </div>
                  ))
                )}
              </div>
              {!autoScroll && filteredLogs.length > 0 && (
                <button
                  type="button"
                  className={styles.floatingJumpBottom}
                  data-testid="btn-strm-floating-bottom"
                  onClick={jumpToBottom}
                >
                  <ArrowDown size={13} />
                  回到底部
                  {unreadLogCount > 0 ? `（+${unreadLogCount > 99 ? "99+" : unreadLogCount} 条新日志）` : ""}
                </button>
              )}
            </div>
          </div>
        )}
      </section>

      {/* 子视图导航 */}
      {overview && (
        <>
          <nav className={styles.subNav} role="tablist" aria-label="STRM 与刮削配置分区">
            <button
              type="button"
              role="tab"
              aria-selected={subTab === "mappings"}
              data-testid="strm-subtab-mappings"
              className={`${styles.subTabButton} ${
                subTab === "mappings" ? styles.subTabButtonActive : ""
              }`}
              onClick={() => setSubTab("mappings")}
            >
              <span>OpenList 与目录映射</span>
              <span className={styles.badgeCount}>{overview.mappings.length}</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={subTab === "config"}
              data-testid="strm-subtab-config"
              className={`${styles.subTabButton} ${
                subTab === "config" ? styles.subTabButtonActive : ""
              }`}
              onClick={() => setSubTab("config")}
            >
              <span>刮削规则与防误删保护</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={subTab === "conflicts"}
              data-testid="strm-subtab-conflicts"
              className={`${styles.subTabButton} ${
                subTab === "conflicts" ? styles.subTabButtonActive : ""
              }`}
              onClick={() => {
                setSubTab("conflicts");
                setConflictsRefreshTrigger((c) => c + 1);
              }}
            >
              <span>跨盘冲突裁决</span>
              {overview.counts.pendingConflicts > 0 && (
                <span className={styles.badgeCount} data-testid="strm-badge-conflicts">
                  {overview.counts.pendingConflicts}
                </span>
              )}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={subTab === "deletes"}
              data-testid="strm-subtab-deletes"
              className={`${styles.subTabButton} ${
                subTab === "deletes" ? styles.subTabButtonActive : ""
              }`}
              onClick={() => {
                setSubTab("deletes");
                setConflictsRefreshTrigger((c) => c + 1);
              }}
            >
              <span>删片审批与审计</span>
              {overview.counts.pendingDeletes > 0 && (
                <span
                  className={`${styles.badgeCount} ${styles.badgeCountDanger}`}
                  data-testid="strm-badge-deletes"
                >
                  {overview.counts.pendingDeletes}
                </span>
              )}
            </button>
          </nav>

          {subTab === "mappings" && (
            <LibraryStrmMappings
              strmRoot={overview.strmRoot}
              settings={overview.settings}
              mappings={overview.mappings}
              storages={storages}
              busy={isJobActive || pendingAction !== null}
              onSettingsSaved={handleSettingsSaved}
              onMappingsMutated={handleCountsOrMappingsMutated}
              onRunMapping={(mappingId) => void triggerRunAction("full_sync_and_scrape", mappingId)}
            />
          )}

          {subTab === "config" && (
            <LibraryStrmScraperConfig
              settings={overview.settings}
              onSettingsSaved={handleSettingsSaved}
            />
          )}

          {(subTab === "conflicts" || subTab === "deletes") && (
            <LibraryStrmConflicts
              activeSection={subTab}
              refreshTrigger={conflictsRefreshTrigger}
              sentinelHealthy={overview.sentinelHealthy}
              onCountsMutated={handleCountsOrMappingsMutated}
            />
          )}
        </>
      )}
    </div>
  );
}

function LogLevelIcon({ level }: { level: StrmLogEntry["level"] }) {
  if (level === "success") return <CheckCircle2 size={12} className={styles.iconDone} aria-hidden />;
  if (level === "error") return <CircleAlert size={12} className={styles.iconError} aria-hidden />;
  if (level === "warn") return <CircleAlert size={12} className={styles.iconWarn} aria-hidden />;
  return <Circle size={10} className={styles.iconIdle} aria-hidden />;
}
