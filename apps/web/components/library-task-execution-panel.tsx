"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  CircleAlert,
  Loader2,
  Pause,
  Play,
  Square,
  Trash2,
} from "lucide-react";
import {
  buildExecutionStreamUrl,
  loadLibraryExecutionSnapshot,
  type LibraryExecutionPhaseProgress,
  type LibraryExecutionSnapshot,
  type LibraryLiveActivity,
  type LibraryTaskLogEntry,
  type LibraryTaskStage,
} from "./library-execution-client";
import { useSmartLogScroll } from "./use-smart-log-scroll";
import { stopOrganizations } from "./library-organization-client";
import styles from "./library-task-execution-panel.module.css";

type LogFilter = "all" | "scan" | "identify" | "organize" | "error";

const MAX_VISIBLE_LOGS = 400;
const FALLBACK_POLL_MS = 3_000;
const SSE_RETRY_MS = 15_000;

const LOG_FILTERS: readonly { id: LogFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "scan", label: "扫描" },
  { id: "identify", label: "识别" },
  { id: "organize", label: "整理" },
  { id: "error", label: "异常" },
];

const STAGE_LABELS: Record<LibraryTaskStage, string> = {
  scan: "扫描",
  identify: "识别",
  organize: "整理",
  system: "系统",
};

function mergeLogs(
  existing: readonly LibraryTaskLogEntry[],
  incoming: readonly LibraryTaskLogEntry[],
  clearedSeq: number,
): LibraryTaskLogEntry[] {
  if (incoming.length === 0) return existing as LibraryTaskLogEntry[];
  const bySeq = new Map<number, LibraryTaskLogEntry>();
  for (const item of existing) {
    bySeq.set(item.seq, item);
  }
  let changed = false;
  for (const item of incoming) {
    if (item.seq > 0 && item.seq <= clearedSeq) continue;
    if (!bySeq.has(item.seq)) {
      bySeq.set(item.seq, item);
      changed = true;
    }
  }
  if (!changed) return existing as LibraryTaskLogEntry[];
  const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return sorted.length > MAX_VISIBLE_LOGS ? sorted.slice(sorted.length - MAX_VISIBLE_LOGS) : sorted;
}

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

function phaseCountLabel(phase: LibraryExecutionPhaseProgress, unit: string): string {
  if (phase.status === "idle" && phase.total === 0) return "待命";
  return `${phase.done} / ${phase.total} ${unit}`;
}

export function LibraryTaskExecutionPanel({
  storageId,
  frozen = false,
  focusTrigger = 0,
  onActiveChange,
  onTaskFinished,
  onStopWork,
}: {
  storageId: string | null;
  frozen?: boolean;
  focusTrigger?: number;
  onActiveChange?: (active: boolean) => void;
  onTaskFinished?: () => void;
  onStopWork?: () => void;
}) {
  const [snapshot, setSnapshot] = useState<LibraryExecutionSnapshot | null>(null);
  const [logs, setLogs] = useState<LibraryTaskLogEntry[]>([]);
  const [connectionMode, setConnectionMode] = useState<"connecting" | "sse" | "polling">("connecting");
  const [filter, setFilter] = useState<LogFilter>("all");
  const [collapsed, setCollapsed] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const lastSeqRef = useRef(0);
  const clearedSeqRef = useRef(0);
  const wasActiveRef = useRef(false);
  const scopeGenRef = useRef(0);
  const onTaskFinishedRef = useRef(onTaskFinished);
  const onActiveChangeRef = useRef(onActiveChange);
  onTaskFinishedRef.current = onTaskFinished;
  onActiveChangeRef.current = onActiveChange;

  const applySnapshot = useCallback((next: LibraryExecutionSnapshot, gen: number) => {
    if (scopeGenRef.current !== gen) return;
    setSnapshot(next);
    if (next.lastSeq > lastSeqRef.current) {
      lastSeqRef.current = next.lastSeq;
    }
    if (next.logs.length > 0) {
      for (const entry of next.logs) {
        if (entry.seq > lastSeqRef.current) lastSeqRef.current = entry.seq;
      }
      setLogs((current) => mergeLogs(current, next.logs, clearedSeqRef.current));
    }
    const prevActive = wasActiveRef.current;
    wasActiveRef.current = next.hasActiveWork;
    if (prevActive !== next.hasActiveWork) {
      onActiveChangeRef.current?.(next.hasActiveWork);
    }
    if (prevActive && !next.hasActiveWork) {
      onTaskFinishedRef.current?.();
    }
  }, []);

  const applyActivity = useCallback((activity: LibraryLiveActivity, gen: number) => {
    if (scopeGenRef.current !== gen) return;
    setSnapshot((current) => {
      if (!current) return current;
      const phases = { ...current.phases };
      if (activity.stage === "scan" && activity.done !== null && activity.total !== null) {
        const done = Math.max(phases.scan.done, activity.done);
        const total = Math.max(phases.scan.total, activity.total, done);
        const percent = total > 0 ? Math.max(3, Math.min(99, Math.round((done / total) * 100))) : phases.scan.percent;
        phases.scan = { ...phases.scan, status: "running", done, total, percent };
      } else if (activity.stage === "identify" && activity.done !== null && activity.total !== null) {
        const done = Math.max(phases.identify.done, activity.done);
        const total = Math.max(phases.identify.total, activity.total, done);
        const percent = total > 0 ? Math.max(3, Math.min(99, Math.round((done / total) * 100))) : phases.identify.percent;
        phases.identify = { ...phases.identify, status: "running", done, total, percent };
      } else if (activity.stage === "organize" && activity.done !== null && activity.total !== null) {
        const done = Math.max(phases.organize.done, activity.done);
        const total = Math.max(phases.organize.total, activity.total, done);
        const percent = total > 0 ? Math.max(3, Math.min(99, Math.round((done / total) * 100))) : phases.organize.percent;
        phases.organize = { ...phases.organize, status: "running", done, total, percent };
      }
      const nextOverall = activity.stage === "scan"
        ? phases.scan.percent
        : activity.stage === "identify"
          ? phases.identify.percent
          : activity.stage === "organize"
            ? phases.organize.percent
            : current.overallPercent;
      return {
        ...current,
        activeFile: activity.activeFile,
        actionText: activity.actionText,
        overallPercent: current.hasActiveWork ? nextOverall : current.overallPercent,
        phases,
      };
    });
  }, []);

  useEffect(() => {
    if (focusTrigger > 0) {
      setCollapsed(false);
    }
  }, [focusTrigger]);

  useEffect(() => {
    const gen = ++scopeGenRef.current;
    lastSeqRef.current = 0;
    clearedSeqRef.current = 0;
    wasActiveRef.current = false;
    setSnapshot(null);
    setLogs([]);
    setActionError(null);
    setConnectionMode("connecting");
    onActiveChangeRef.current?.(false);

    if (!storageId) return;

    let disposed = false;
    let source: EventSource | null = null;
    let pollTimer: number | null = null;
    let retryTimer: number | null = null;
    let pollController: AbortController | null = null;

    const clearTimers = () => {
      if (pollTimer !== null) { window.clearInterval(pollTimer); pollTimer = null; }
      if (retryTimer !== null) { window.clearTimeout(retryTimer); retryTimer = null; }
      pollController?.abort();
      pollController = null;
    };

    const closeSource = () => {
      if (source) {
        source.close();
        source = null;
      }
    };

    const runPoll = async () => {
      if (disposed || document.visibilityState === "hidden") return;
      pollController?.abort();
      const controller = new AbortController();
      pollController = controller;
      try {
        const next = await loadLibraryExecutionSnapshot(
          storageId,
          lastSeqRef.current > 0 ? lastSeqRef.current : undefined,
          controller.signal,
        );
        if (!disposed && !controller.signal.aborted) {
          applySnapshot(next, gen);
        }
      } catch {
        // 轮询失败保持静默，等待下次重试或恢复 SSE
      }
    };

    const startPolling = () => {
      if (disposed || pollTimer !== null) return;
      setConnectionMode("polling");
      void runPoll();
      pollTimer = window.setInterval(() => {
        void runPoll();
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
        startPolling();
        return;
      }
      setConnectionMode("connecting");
      const url = buildExecutionStreamUrl(storageId, lastSeqRef.current > 0 ? lastSeqRef.current : undefined);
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
          const data = JSON.parse((event as MessageEvent<string>).data) as LibraryExecutionSnapshot;
          applySnapshot(data, gen);
          setConnectionMode("sse");
        } catch {
          // 忽略异常帧
        }
      });

      es.addEventListener("log", (event) => {
        if (disposed || source !== es) return;
        try {
          const entry = JSON.parse((event as MessageEvent<string>).data) as LibraryTaskLogEntry;
          if (entry.seq > lastSeqRef.current) lastSeqRef.current = entry.seq;
          setLogs((current) => mergeLogs(current, [entry], clearedSeqRef.current));
        } catch {
          // 忽略异常帧
        }
      });

      es.addEventListener("activity", (event) => {
        if (disposed || source !== es) return;
        try {
          const activity = JSON.parse((event as MessageEvent<string>).data) as LibraryLiveActivity;
          applyActivity(activity, gen);
        } catch {
          // 忽略异常帧
        }
      });

      es.onerror = () => {
        if (disposed || source !== es) return;
        closeSource();
        startPolling();
      };
    };

    connectSse();

    return () => {
      disposed = true;
      closeSource();
      clearTimers();
    };
  }, [storageId, applySnapshot, applyActivity]);

  const filteredLogs = useMemo(() => {
    if (filter === "all") return logs;
    if (filter === "error") return logs.filter((entry) => entry.level === "error" || entry.level === "warn");
    return logs.filter((entry) => entry.stage === filter);
  }, [logs, filter]);

  const filterCounts = useMemo(() => ({
    all: logs.length,
    scan: logs.filter((e) => e.stage === "scan").length,
    identify: logs.filter((e) => e.stage === "identify").length,
    organize: logs.filter((e) => e.stage === "organize").length,
    error: logs.filter((e) => e.level === "error" || e.level === "warn").length,
  }), [logs]);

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
    enabled: !collapsed,
    defaultFollowing: true,
    resetKey: `${storageId ?? ""}:${filter}`,
  });

  const handleClear = () => {
    clearedSeqRef.current = Math.max(clearedSeqRef.current, lastSeqRef.current);
    setLogs([]);
  };

  const handleStop = async () => {
    if (!storageId || stopping || !snapshot?.hasActiveWork) return;
    setStopping(true);
    setActionError(null);
    try {
      await stopOrganizations(storageId);
      onStopWork?.();
      const refreshed = await loadLibraryExecutionSnapshot(storageId, lastSeqRef.current > 0 ? lastSeqRef.current : undefined);
      applySnapshot(refreshed, scopeGenRef.current);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "停止任务失败。");
    } finally {
      setStopping(false);
    }
  };

  if (!storageId) return null;

  const hasActiveWork = snapshot?.hasActiveWork ?? false;
  const percent = Math.max(0, Math.min(100, snapshot?.overallPercent ?? 0));
  const isAllCompleted = !hasActiveWork && percent === 100 && snapshot?.headline.includes("已完成");
  const isFailedSummary = !hasActiveWork && Boolean(snapshot?.headline.includes("失败"));
  const tickerText = snapshot?.actionText
    ?? (snapshot?.activeFile ? `正在处理：${snapshot.activeFile}` : snapshot?.headline ?? "正在建立实时连接…");

  const badgeClass = hasActiveWork
    ? styles.badgeActive
    : connectionMode === "sse"
      ? styles.badgeConnected
      : connectionMode === "polling"
        ? styles.badgePolling
        : "";
  const badgeText = hasActiveWork
    ? (connectionMode === "sse" ? "执行中 · 实时流" : "执行中 · 轮询同步")
    : connectionMode === "sse"
      ? "空闲 · 已连接"
      : connectionMode === "polling"
        ? "轮询同步中"
        : "正在连接…";

  return (
    <section
      className={`panel ${styles.panel} ${hasActiveWork ? styles.panelActive : ""}`}
      aria-label="任务执行实况"
      data-testid="execution-panel"
    >
      <div className={styles.header}>
        <div className={styles.titleGroup}>
          <h2>任务执行实况</h2>
          <span className={`${styles.statusBadge} ${badgeClass}`} data-testid="execution-status-badge">
            <i className={styles.statusDot} />
            {badgeText}
          </span>
        </div>

        <div className={styles.controls}>
          {hasActiveWork && !frozen && (
            <button
              type="button"
              className={styles.dangerButton}
              data-testid="btn-execution-stop"
              onClick={() => void handleStop()}
              disabled={stopping}
            >
              <Square size={12} />
              {stopping ? "停止中…" : "停止任务"}
            </button>
          )}
          <button
            type="button"
            className="secondary-button"
            data-testid="btn-execution-autoscroll"
            onClick={() => (autoScroll ? setAutoScroll(false) : jumpToBottom())}
          >
            {autoScroll ? <><Pause size={12} />自动滚动</> : <><Play size={12} />已暂停滚动</>}
          </button>
          <button
            type="button"
            className="secondary-button"
            data-testid="btn-execution-clear"
            onClick={handleClear}
            disabled={logs.length === 0}
          >
            <Trash2 size={12} />
            清空显示
          </button>
          <button
            type="button"
            className="secondary-button"
            data-testid="btn-execution-toggle"
            onClick={() => setCollapsed((v) => !v)}
          >
            {collapsed ? <><ChevronDown size={13} />展开</> : <><ChevronUp size={13} />收起</>}
          </button>
        </div>
      </div>

      {actionError && (
        <div className={styles.errorBanner} role="alert">{actionError}</div>
      )}

      <div className={styles.stepsGrid}>
        <PhaseStepCard
          index={1}
          label="目录扫描"
          phase={snapshot?.phases.scan}
          unit="目录"
        />
        <PhaseStepCard
          index={2}
          label="文件识别"
          phase={snapshot?.phases.identify}
          unit="文件"
        />
        <PhaseStepCard
          index={3}
          label="归档整理"
          phase={snapshot?.phases.organize}
          unit="项"
        />
      </div>

      <div className={styles.progressBlock}>
        <div className={styles.progressHead}>
          <span className={styles.progressHeadline} data-testid="execution-headline">
            {snapshot?.headline ?? "正在读取任务执行进度…"}
          </span>
          <span className={styles.progressFraction} data-testid="execution-percent">
            {percent}%
            {snapshot && snapshot.stage === "scanning" && ` · ${snapshot.phases.scan.done} / ${snapshot.phases.scan.total} 目录`}
            {snapshot && snapshot.stage === "identifying" && ` · ${snapshot.phases.identify.done} / ${snapshot.phases.identify.total} 文件`}
            {snapshot && snapshot.stage === "organizing" && ` · ${snapshot.phases.organize.done} / ${snapshot.phases.organize.total} 项`}
          </span>
        </div>

        <div
          className={styles.track}
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className={`${styles.fill} ${hasActiveWork ? styles.fillActive : isAllCompleted ? styles.fillDone : isFailedSummary ? styles.fillError : ""}`}
            style={{ width: `${hasActiveWork ? Math.max(3, percent) : percent}%` }}
          />
        </div>

        <div className={styles.tickerRow}>
          {hasActiveWork ? (
            <Loader2 size={14} className={styles.iconRunning} aria-hidden />
          ) : isAllCompleted ? (
            <CheckCircle2 size={14} className={styles.iconDone} aria-hidden />
          ) : isFailedSummary ? (
            <CircleAlert size={14} className={styles.iconError} aria-hidden />
          ) : (
            <Circle size={12} className={styles.iconIdle} aria-hidden />
          )}
          <ExecutionTicker text={tickerText} />
        </div>
      </div>

      {!collapsed && (
        <div className={styles.logSection}>
          <div className={styles.logToolbar}>
            <div className={styles.filterGroup} role="group" aria-label="日志阶段筛选">
              {LOG_FILTERS.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  data-testid={`execution-filter-${entry.id}`}
                  className={`${styles.filterButton} ${filter === entry.id ? styles.filterButtonActive : ""}`}
                  onClick={() => setFilter(entry.id)}
                >
                  <span>{entry.label}</span>
                  <span>{filterCounts[entry.id]}</span>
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
              data-testid="execution-log-box"
              role="log"
              aria-live="polite"
            >
              {filteredLogs.length === 0 ? (
                <div className={styles.terminalEmpty}>
                  暂无匹配的执行日志，启动扫描、AI 重新识别或整理任务后会在此实时滚动显示。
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
                      title={entry.detail ? `${entry.message}\n${entry.detail}` : entry.message}
                    >
                      {entry.message}
                    </span>
                  </div>
                ))
              )}
            </div>
            {!autoScroll && filteredLogs.length > 0 && (
              <button
                type="button"
                className={styles.floatingJumpBottom}
                data-testid="btn-execution-floating-bottom"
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
  );
}

function PhaseStepCard({
  index,
  label,
  phase,
  unit,
}: {
  index: number;
  label: string;
  phase: LibraryExecutionPhaseProgress | undefined;
  unit: string;
}) {
  const status = phase?.status ?? "idle";
  const cardClass = status === "running"
    ? styles.stepRunning
    : status === "completed"
      ? styles.stepDone
      : status === "failed"
        ? styles.stepFailed
        : "";
  return (
    <div className={`${styles.stepCard} ${cardClass}`}>
      <div className={styles.stepLeft}>
        {status === "running" ? (
          <Loader2 size={14} className={styles.iconRunning} aria-hidden />
        ) : status === "completed" ? (
          <CheckCircle2 size={14} className={styles.iconDone} aria-hidden />
        ) : status === "failed" ? (
          <CircleAlert size={14} className={styles.iconError} aria-hidden />
        ) : status === "partial" || status === "paused" ? (
          <CircleAlert size={14} className={styles.iconWarn} aria-hidden />
        ) : (
          <Circle size={13} className={styles.iconIdle} aria-hidden />
        )}
        <span className={styles.stepLabel}>{index}. {label}</span>
      </div>
      <span className={styles.stepMeta} title={phase?.summary}>
        {phase ? phaseCountLabel(phase, unit) : "待命"}
      </span>
    </div>
  );
}

function LogLevelIcon({ level }: { level: LibraryTaskLogEntry["level"] }) {
  if (level === "success") return <CheckCircle2 size={12} className={styles.iconDone} aria-hidden />;
  if (level === "error") return <CircleAlert size={12} className={styles.iconError} aria-hidden />;
  if (level === "warn") return <CircleAlert size={12} className={styles.iconWarn} aria-hidden />;
  return <Circle size={10} className={styles.iconIdle} aria-hidden />;
}

function ExecutionTicker({ text }: { text: string }) {
  const idRef = useRef(0);
  const [lines, setLines] = useState<{ id: number; text: string }[]>([{ id: 0, text }]);
  const prevRef = useRef(text);

  useEffect(() => {
    if (text === prevRef.current) return;
    prevRef.current = text;
    idRef.current += 1;
    const id = idRef.current;
    setLines((current) => {
      const outgoing = current[current.length - 1];
      return outgoing ? [outgoing, { id, text }] : [{ id, text }];
    });
    const timer = window.setTimeout(() => setLines([{ id, text }]), 360);
    return () => window.clearTimeout(timer);
  }, [text]);

  return (
    <div className={styles.ticker} aria-live="polite">
      {lines.map((line, index) => (
        <div
          key={line.id}
          className={`${styles.tickerLine} ${lines.length > 1 ? (index === 0 ? styles.tickerOut : styles.tickerIn) : ""}`}
        >
          {line.text}
        </div>
      ))}
    </div>
  );
}
