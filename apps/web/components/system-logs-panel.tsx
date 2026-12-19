"use client";

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCheck,
  Copy,
  Download,
  FileText,
  RefreshCw,
  Search,
  Terminal,
  X,
} from "lucide-react";
import {
  SYSTEM_LOG_CATEGORY_LABELS,
  type SystemLogCategory,
  type SystemLogEntry,
  type SystemLogFileInfo,
  type SystemLogLevel,
  type SystemLogStats,
} from "../lib/system-log-redact";
import {
  SYSTEM_ERRORS_SEEN_EVENT,
  type SystemErrorMetaResponse,
} from "./system-error-nav-badge";
import styles from "./system-logs-panel.module.css";

export type SystemPageTab = "overview" | "runtime" | "errors";

interface LogsApiResponse {
  stats: SystemLogStats;
  files: SystemLogFileInfo[];
  entries: SystemLogEntry[];
}

const AUTO_REFRESH_INTERVAL_MS = 5_000;
const META_REFRESH_INTERVAL_MS = 15_000;
const META_POLL_DEDUPE_MS = 10_000;
const SEARCH_DEBOUNCE_MS = 250;
const NEAR_BOTTOM_THRESHOLD_PX = 48;

const CATEGORY_LABELS = SYSTEM_LOG_CATEGORY_LABELS;

const LEVEL_META: Record<SystemLogLevel, { label: string; tone: string }> = {
  error: { label: "错误", tone: "tone-red" },
  warn: { label: "警告", tone: "tone-amber" },
  info: { label: "操作", tone: "tone-green" },
};

function formatTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date(ts));
  } catch {
    return iso;
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function entryMatchesKeyword(entry: SystemLogEntry, normalizedKeyword: string): boolean {
  if (!normalizedKeyword) return true;
  const haystack = [
    typeof entry.action === "string" ? entry.action : "",
    typeof entry.message === "string" ? entry.message : "",
    entry.path ?? "",
    entry.method ?? "",
    entry.errorName ?? "",
    entry.errorDigest ?? "",
    entry.category,
    CATEGORY_LABELS[entry.category] ?? "",
    entry.source,
    entry.statusCode !== undefined ? String(entry.statusCode) : "",
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(normalizedKeyword);
}

function renderHighlightedText(text: string, query: string): ReactNode {
  const needle = query.trim();
  if (!needle) return text;
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let matchIndex = lowerText.indexOf(lowerNeedle, cursor);
  while (matchIndex !== -1) {
    if (matchIndex > cursor) {
      parts.push(text.slice(cursor, matchIndex));
    }
    parts.push(
      <mark key={`${matchIndex}-${needle.length}`} className={styles.highlight}>
        {text.slice(matchIndex, matchIndex + needle.length)}
      </mark>,
    );
    cursor = matchIndex + needle.length;
    matchIndex = lowerText.indexOf(lowerNeedle, cursor);
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return parts.length > 0 ? parts : text;
}

function buildUrlWithTab(nextTab: SystemPageTab): string {
  const url = new URL(window.location.href);
  url.searchParams.set("tab", nextTab);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function SystemWorkspace({
  overviewContent,
  canViewLogs,
  isDemo,
  initialTab = "overview",
  initialErrorMeta = null,
}: {
  overviewContent: ReactNode;
  canViewLogs: boolean;
  isDemo: boolean;
  initialTab?: SystemPageTab | undefined;
  initialErrorMeta?: SystemErrorMetaResponse | null | undefined;
}) {
  const [activeTab, setActiveTab] = useState<SystemPageTab>(initialTab);
  const [errorMeta, setErrorMeta] = useState<SystemErrorMetaResponse | null>(initialErrorMeta);
  const metaEpochRef = useRef(0);
  const metaAbortRef = useRef<AbortController | null>(null);
  const metaPausedRef = useRef(false);
  const lastMetaSyncAtRef = useRef(0);
  const lastInitialMetaRef = useRef(initialErrorMeta);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (lastInitialMetaRef.current === initialErrorMeta) return;
    lastInitialMetaRef.current = initialErrorMeta;
    metaEpochRef.current += 1;
    metaAbortRef.current?.abort();
    lastMetaSyncAtRef.current = Date.now();
    setErrorMeta(initialErrorMeta);
  }, [initialErrorMeta]);

  const handlePanelErrorMetaChange = useCallback(
    (next: SystemErrorMetaResponse, options?: { authoritative?: boolean }) => {
      if (options?.authoritative) {
        metaEpochRef.current += 1;
        metaAbortRef.current?.abort();
        metaPausedRef.current = false;
      }
      lastMetaSyncAtRef.current = Date.now();
      setErrorMeta(next);
    },
    [],
  );

  const refreshMeta = useCallback(async () => {
    if (!canViewLogs || metaPausedRef.current) return;
    const epochAtStart = metaEpochRef.current;
    metaAbortRef.current?.abort();
    const controller = new AbortController();
    metaAbortRef.current = controller;
    try {
      const response = await fetch("/api/system/logs/meta", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        metaPausedRef.current = true;
        return;
      }
      if (!response.ok) return;
      const next = (await response.json()) as SystemErrorMetaResponse;
      if (controller.signal.aborted || metaEpochRef.current !== epochAtStart) return;
      lastMetaSyncAtRef.current = Date.now();
      setErrorMeta(next);
    } catch {
      // 忽略瞬时网络抖动或主动取消，等待下一次刷新
    } finally {
      if (metaAbortRef.current === controller) {
        metaAbortRef.current = null;
      }
    }
  }, [canViewLogs]);

  useEffect(() => {
    if (!canViewLogs) return;
    let alive = true;
    const handleSeen = (event: Event) => {
      metaEpochRef.current += 1;
      metaAbortRef.current?.abort();
      lastMetaSyncAtRef.current = Date.now();
      const detail = (event as CustomEvent<Partial<SystemErrorMetaResponse>>).detail;
      setErrorMeta((prev) => ({
        unreadCount: 0,
        latestAt: detail?.latestAt ?? prev?.latestAt ?? null,
        latestSummary: detail?.latestSummary ?? prev?.latestSummary ?? null,
        lastSeenAt: detail?.lastSeenAt ?? new Date().toISOString(),
        totalRecentErrors: detail?.totalRecentErrors ?? prev?.totalRecentErrors ?? 0,
      }));
    };

    const timer = window.setInterval(() => {
      if (!alive || metaPausedRef.current || document.visibilityState === "hidden") return;
      // 子面板近期刚同步过元信息时跳过重复轮询，避免多定时器叠加请求
      if (Date.now() - lastMetaSyncAtRef.current < META_POLL_DEDUPE_MS) return;
      void refreshMeta();
    }, META_REFRESH_INTERVAL_MS);

    const handleVisibility = () => {
      if (alive && !metaPausedRef.current && document.visibilityState === "visible") {
        if (Date.now() - lastMetaSyncAtRef.current < META_POLL_DEDUPE_MS) return;
        void refreshMeta();
      }
    };

    window.addEventListener(SYSTEM_ERRORS_SEEN_EVENT, handleSeen);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      alive = false;
      metaAbortRef.current?.abort();
      window.clearInterval(timer);
      window.removeEventListener(SYSTEM_ERRORS_SEEN_EVENT, handleSeen);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [canViewLogs, refreshMeta]);

  const switchTab = (nextTab: SystemPageTab) => {
    setActiveTab(nextTab);
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", buildUrlWithTab(nextTab));
    }
  };

  const unreadCount = errorMeta?.unreadCount ?? 0;
  const totalRecentErrors = errorMeta?.totalRecentErrors ?? 0;

  return (
    <div className={styles.workspace}>
      <div className={styles.topTabsBar}>
        <div className={styles.topTabs} role="tablist" aria-label="系统信息分栏">
          <button
            type="button"
            role="tab"
            id="system-tab-overview"
            aria-controls="system-panel-overview"
            aria-selected={activeTab === "overview"}
            className={`${styles.topTab} ${activeTab === "overview" ? styles.topTabActive : ""}`}
            onClick={() => switchTab("overview")}
          >
            <Activity size={15} aria-hidden />
            系统概览
          </button>
          <button
            type="button"
            role="tab"
            id="system-tab-runtime"
            aria-controls="system-panel-runtime"
            aria-selected={activeTab === "runtime"}
            className={`${styles.topTab} ${activeTab === "runtime" ? styles.topTabActive : ""}`}
            onClick={() => switchTab("runtime")}
          >
            <Terminal size={15} aria-hidden />
            运行日志
          </button>
          <button
            type="button"
            role="tab"
            id="system-tab-errors"
            aria-controls="system-panel-errors"
            aria-selected={activeTab === "errors"}
            className={`${styles.topTab} ${
              activeTab === "errors"
                ? `${styles.topTabActive} ${unreadCount > 0 ? styles.topTabErrorActive : ""}`
                : ""
            }`}
            onClick={() => switchTab("errors")}
          >
            <AlertTriangle size={15} aria-hidden />
            错误日志
            {unreadCount > 0 ? (
              <span
                className={styles.tabBadgeAlert}
                data-testid="system-tab-errors-unread"
                aria-label={`${unreadCount} 条未读新报错`}
              >
                {unreadCount > 99 ? "99+" : unreadCount}
              </span>
            ) : totalRecentErrors > 0 ? (
              <span
                className={styles.tabBadgeMuted}
                data-testid="system-tab-errors-total"
                aria-label={`近期共 ${totalRecentErrors} 条错误或警告`}
              >
                {totalRecentErrors > 999 ? "999+" : totalRecentErrors}
              </span>
            ) : null}
          </button>
        </div>

        {canViewLogs ? (
          <div className={styles.topTabMeta}>
            {unreadCount > 0 ? (
              <>
                <span className={styles.unreadDot} aria-hidden />
                <span>发现 {unreadCount} 条未读新报错</span>
              </>
            ) : (
              <span>暂无未读新报错</span>
            )}
          </div>
        ) : null}
      </div>

      <div
        id="system-panel-overview"
        role="tabpanel"
        aria-labelledby="system-tab-overview"
        className={styles.tabPanel}
        hidden={activeTab !== "overview"}
      >
        {activeTab === "overview" ? overviewContent : null}
      </div>

      <div
        id="system-panel-runtime"
        role="tabpanel"
        aria-labelledby="system-tab-runtime"
        className={styles.tabPanel}
        hidden={activeTab !== "runtime"}
      >
        {activeTab === "runtime" ? (
          canViewLogs ? (
            <SystemLogsPanel
              fixedScope="all"
              initialErrorMeta={errorMeta}
              onErrorMetaChange={handlePanelErrorMetaChange}
            />
          ) : (
            <section className={`panel ${styles.restrictedPanel}`}>
              <h2 className="panel-title">运行日志</h2>
              <p className="panel-note">
                {isDemo
                  ? "演示模式不开放系统操作日志查看与下载。"
                  : "系统操作与错误日志仅限站主查看与下载。"}
              </p>
            </section>
          )
        ) : null}
      </div>

      <div
        id="system-panel-errors"
        role="tabpanel"
        aria-labelledby="system-tab-errors"
        className={styles.tabPanel}
        hidden={activeTab !== "errors"}
      >
        {activeTab === "errors" ? (
          canViewLogs ? (
            <SystemLogsPanel
              fixedScope="errors"
              initialErrorMeta={errorMeta}
              onErrorMetaChange={handlePanelErrorMetaChange}
            />
          ) : (
            <section className={`panel ${styles.restrictedPanel}`}>
              <h2 className="panel-title">错误日志</h2>
              <p className="panel-note">
                {isDemo
                  ? "演示模式不开放系统错误日志查看与下载。"
                  : "系统操作与错误日志仅限站主查看与下载。"}
              </p>
            </section>
          )
        ) : null}
      </div>
    </div>
  );
}

export function SystemLogsPanel({
  fixedScope,
  initialErrorMeta = null,
  onErrorMetaChange,
}: {
  fixedScope?: "all" | "errors" | undefined;
  initialErrorMeta?: SystemErrorMetaResponse | null | undefined;
  onErrorMetaChange?:
    | ((meta: SystemErrorMetaResponse, options?: { authoritative?: boolean }) => void)
    | undefined;
} = {}) {
  const [internalScope, setInternalScope] = useState<"errors" | "all">("errors");
  const scope = fixedScope ?? internalScope;

  const [date, setDate] = useState("");
  const [category, setCategory] = useState("");
  const [levelFilter, setLevelFilter] = useState<"" | SystemLogLevel>("");
  const [keyword, setKeyword] = useState("");
  const [debouncedKeyword, setDebouncedKeyword] = useState("");
  const [autoScroll, setAutoScroll] = useState(false);
  const [selectedDownloadFile, setSelectedDownloadFile] = useState("");

  const [loading, setLoading] = useState(true);
  const [markingRead, setMarkingRead] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [data, setData] = useState<LogsApiResponse | null>(null);
  const [errorMeta, setErrorMeta] = useState<SystemErrorMetaResponse | null>(initialErrorMeta);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);
  const [hasUnseenBelow, setHasUnseenBelow] = useState(false);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const logsRequestSeqRef = useRef(0);
  const logsAbortRef = useRef<AbortController | null>(null);
  const metaEpochRef = useRef(0);
  const metaAbortRef = useRef<AbortController | null>(null);
  const isNearBottomRef = useRef(true);
  const prevFingerprintRef = useRef("");
  const prevAutoScrollRef = useRef(false);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    setErrorMeta(initialErrorMeta);
  }, [initialErrorMeta]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedKeyword(keyword.trim());
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [keyword]);

  useEffect(() => {
    const handleSeen = (event: Event) => {
      metaEpochRef.current += 1;
      metaAbortRef.current?.abort();
      const detail = (event as CustomEvent<Partial<SystemErrorMetaResponse>>).detail;
      setErrorMeta((prev) => ({
        unreadCount: 0,
        latestAt: detail?.latestAt ?? prev?.latestAt ?? null,
        latestSummary: detail?.latestSummary ?? prev?.latestSummary ?? null,
        lastSeenAt: detail?.lastSeenAt ?? new Date().toISOString(),
        totalRecentErrors: detail?.totalRecentErrors ?? prev?.totalRecentErrors ?? 0,
      }));
    };
    window.addEventListener(SYSTEM_ERRORS_SEEN_EVENT, handleSeen);
    return () => {
      window.removeEventListener(SYSTEM_ERRORS_SEEN_EVENT, handleSeen);
      logsAbortRef.current?.abort();
      metaAbortRef.current?.abort();
      if (noticeTimerRef.current !== undefined) {
        clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const flashNotice = useCallback((message: string, durationMs = 3_000) => {
    if (noticeTimerRef.current !== undefined) {
      clearTimeout(noticeTimerRef.current);
    }
    setNotice(message);
    if (durationMs > 0) {
      noticeTimerRef.current = setTimeout(() => {
        setNotice(null);
        noticeTimerRef.current = undefined;
      }, durationMs);
    }
  }, []);

  const updateMeta = useCallback(
    (next: SystemErrorMetaResponse, authoritative = false) => {
      setErrorMeta(next);
      onErrorMetaChange?.(next, authoritative ? { authoritative: true } : undefined);
    },
    [onErrorMetaChange],
  );

  const loadLogs = useCallback(
    async (options?: { silent?: boolean; withMeta?: boolean }) => {
      const seq = logsRequestSeqRef.current + 1;
      logsRequestSeqRef.current = seq;
      logsAbortRef.current?.abort();
      const logsController = new AbortController();
      logsAbortRef.current = logsController;

      let metaEpochAtStart = metaEpochRef.current;
      let metaController: AbortController | null = null;
      if (options?.withMeta) {
        metaAbortRef.current?.abort();
        metaController = new AbortController();
        metaAbortRef.current = metaController;
        metaEpochAtStart = metaEpochRef.current;
      }

      if (!options?.silent) {
        setLoading(true);
      }
      setError(null);
      try {
        const params = new URLSearchParams({ scope, limit: "200" });
        if (date) params.set("date", date);
        if (category) params.set("category", category);
        if (scope === "all" && levelFilter) params.set("level", levelFilter);
        if (debouncedKeyword) params.set("q", debouncedKeyword);

        const logsPromise = fetch(`/api/system/logs?${params.toString()}`, {
          cache: "no-store",
          signal: logsController.signal,
        });
        const metaPromise = metaController
          ? fetch("/api/system/logs/meta", {
              cache: "no-store",
              signal: metaController.signal,
            }).catch(() => null)
          : null;

        const response = await logsPromise;
        if (!response.ok) {
          if (response.status === 401 || response.status === 403) {
            setAutoScroll(false);
          }
          const body = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? `加载日志失败（HTTP ${response.status}）`);
        }
        const next = (await response.json()) as LogsApiResponse;
        if (logsController.signal.aborted || logsRequestSeqRef.current !== seq) return;
        setData(next);
        setLastUpdatedAt(new Date().toISOString());

        if (metaPromise && metaController) {
          const metaRes = await metaPromise;
          if (
            metaRes?.ok &&
            !metaController.signal.aborted &&
            metaEpochRef.current === metaEpochAtStart
          ) {
            const nextMeta = (await metaRes.json()) as SystemErrorMetaResponse;
            if (!metaController.signal.aborted && metaEpochRef.current === metaEpochAtStart) {
              updateMeta(nextMeta);
            }
          }
        }
      } catch (err) {
        if (
          logsController.signal.aborted ||
          logsRequestSeqRef.current !== seq ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          return;
        }
        setError(err instanceof Error ? err.message : "加载系统日志失败，请稍后重试。");
      } finally {
        if (logsAbortRef.current === logsController) {
          logsAbortRef.current = null;
        }
        if (metaController && metaAbortRef.current === metaController) {
          metaAbortRef.current = null;
        }
        if (logsRequestSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [scope, date, category, levelFilter, debouncedKeyword, updateMeta],
  );

  useEffect(() => {
    void loadLogs({ withMeta: true });
  }, [loadLogs]);

  // 自动滚动刷新：开启后每 5 秒静默拉取并自动滚动到底部查看最新条目
  useEffect(() => {
    if (!autoScroll) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") {
        void loadLogs({ silent: true, withMeta: true });
      }
    }, AUTO_REFRESH_INTERVAL_MS);
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        void loadLogs({ silent: true, withMeta: true });
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [autoScroll, loadLogs]);

  const availableDates = useMemo(() => {
    const dates = new Set<string>();
    for (const file of data?.files ?? []) {
      dates.add(file.dateKey);
    }
    return [...dates].sort((a, b) => b.localeCompare(a));
  }, [data?.files]);

  const relevantFiles = useMemo(() => {
    const files = data?.files ?? [];
    if (scope === "errors") {
      return files.filter((file) => file.kind === "errors");
    }
    return files;
  }, [data?.files, scope]);

  const latestErrorFile = useMemo(
    () => (data?.files ?? []).find((file) => file.kind === "errors" && !file.isRotated) ?? null,
    [data?.files],
  );
  const latestOperationFile = useMemo(
    () => (data?.files ?? []).find((file) => file.kind === "operations" && !file.isRotated) ?? null,
    [data?.files],
  );

  useEffect(() => {
    if (relevantFiles.length === 0) {
      setSelectedDownloadFile("");
      return;
    }
    if (!relevantFiles.some((file) => file.fileName === selectedDownloadFile)) {
      const preferred = scope === "errors" ? latestErrorFile : latestOperationFile;
      setSelectedDownloadFile(preferred?.fileName ?? relevantFiles[0]!.fileName);
    }
  }, [relevantFiles, selectedDownloadFile, scope, latestErrorFile, latestOperationFile]);

  const normalizedKeyword = keyword.trim().toLowerCase();
  const visibleEntries = useMemo(() => {
    const list = (data?.entries ?? []).filter((entry) => entryMatchesKeyword(entry, normalizedKeyword));
    if (!autoScroll) {
      return list;
    }
    // 开启自动滚动刷新时按时间正序（旧 → 新）排列，自动滚到底部即可实时盯最新日志
    return [...list].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  }, [data?.entries, normalizedKeyword, autoScroll]);

  const listFingerprint = useMemo(() => {
    if (visibleEntries.length === 0) return "0";
    const firstId = visibleEntries[0]!.id;
    const lastId = visibleEntries[visibleEntries.length - 1]!.id;
    return `${visibleEntries.length}:${firstId}:${lastId}`;
  }, [visibleEntries]);

  const scrollToBottom = useCallback(() => {
    const node = viewportRef.current;
    if (!node) return;
    isNearBottomRef.current = true;
    setHasUnseenBelow(false);
    node.scrollTop = node.scrollHeight;
  }, []);

  const handleViewportScroll = useCallback(() => {
    const node = viewportRef.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    const nearBottom = distance <= NEAR_BOTTOM_THRESHOLD_PX;
    isNearBottomRef.current = nearBottom;
    if (nearBottom) {
      setHasUnseenBelow(false);
    }
  }, []);

  useEffect(() => {
    const justEnabled = autoScroll && !prevAutoScrollRef.current;
    prevAutoScrollRef.current = autoScroll;
    if (!autoScroll) {
      prevFingerprintRef.current = listFingerprint;
      setHasUnseenBelow(false);
      return;
    }

    const fingerprintChanged = listFingerprint !== prevFingerprintRef.current;
    prevFingerprintRef.current = listFingerprint;
    if (!justEnabled && !fingerprintChanged) return;

    const node = viewportRef.current;
    if (!node) return;

    if (justEnabled) {
      isNearBottomRef.current = true;
      setHasUnseenBelow(false);
      const frame = window.requestAnimationFrame(() => {
        node.scrollTop = node.scrollHeight;
      });
      return () => window.cancelAnimationFrame(frame);
    }

    if (isNearBottomRef.current) {
      setHasUnseenBelow(false);
      const frame = window.requestAnimationFrame(() => {
        node.scrollTop = node.scrollHeight;
      });
      return () => window.cancelAnimationFrame(frame);
    }

    setHasUnseenBelow(true);
  }, [autoScroll, listFingerprint]);

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleMarkErrorsRead = async () => {
    if (markingRead) return;
    // 发起已读请求前即推进代次并取消飞行中的旧元信息查询，杜绝旧响应覆盖清零结果
    metaEpochRef.current += 1;
    metaAbortRef.current?.abort();
    setMarkingRead(true);
    setError(null);
    try {
      const response = await fetch("/api/system/logs/meta", {
        method: "POST",
        cache: "no-store",
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `标记已读失败（HTTP ${response.status}）`);
      }
      const nextMeta = (await response.json()) as SystemErrorMetaResponse;
      metaEpochRef.current += 1;
      metaAbortRef.current?.abort();
      updateMeta(nextMeta, true);
      window.dispatchEvent(new CustomEvent(SYSTEM_ERRORS_SEEN_EVENT, { detail: nextMeta }));
      flashNotice("已标为已读，侧栏红点已清零");
    } catch (err) {
      setError(err instanceof Error ? err.message : "标记已读失败，请稍后重试。");
    } finally {
      setMarkingRead(false);
    }
  };

  const copySummary = async () => {
    if (visibleEntries.length === 0) {
      flashNotice("当前筛选下没有可复制的日志");
      return;
    }
    const targetList = autoScroll ? [...visibleEntries].reverse() : visibleEntries;
    const text = targetList
      .slice(0, 50)
      .map((item) => {
        const parts = [
          `[${formatTime(item.timestamp)}] [${LEVEL_META[item.level].label}] [${CATEGORY_LABELS[item.category]}] ${item.action}`,
          item.method || item.path
            ? `${item.method ?? ""} ${item.path ?? ""}${item.statusCode !== undefined ? ` -> HTTP ${item.statusCode}` : ""}`.trim()
            : "",
          item.message,
          item.errorDigest ? `digest: ${item.errorDigest}` : "",
        ].filter(Boolean);
        return parts.join(" | ");
      })
      .join("\n");
    try {
      await navigator.clipboard.writeText(text);
      flashNotice(`已复制 ${Math.min(50, targetList.length)} 条${scope === "errors" ? "错误" : ""}日志摘要`);
    } catch {
      flashNotice("复制失败，请手动选中或直接下载原始日志文件", 4_000);
    }
  };

  const triggerDownload = (fileName: string) => {
    if (!fileName) return;
    window.location.href = `/api/system/logs?download=${encodeURIComponent(fileName)}`;
  };

  const stats = data?.stats;
  const unreadCount = errorMeta?.unreadCount ?? 0;
  const lastSeenMs = errorMeta?.lastSeenAt ? Date.parse(errorMeta.lastSeenAt) : NaN;
  const panelTitle = scope === "errors" ? "错误日志" : "运行日志";
  const panelDesc =
    scope === "errors"
      ? "集中查看全系统错误与警告，已自动脱敏密码与令牌，支持一键标为已读并清零侧栏红点"
      : "查看全系统操作记录、接口调用与警告/错误事件，支持实时滚动刷新与关键词筛选";

  return (
    <section className={`panel ${styles.panel}`} aria-label={panelTitle}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            {scope === "errors" ? (
              <AlertTriangle size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8, color: "var(--negative)" }} />
            ) : (
              <FileText size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            )}
            {panelTitle}
          </h2>
          <p className="panel-note">{panelDesc}</p>
        </div>

        <div className={styles.headerActions}>
          <button
            type="button"
            className={`${styles.autoScrollBtn} ${autoScroll ? styles.autoScrollBtnActive : ""}`}
            aria-pressed={autoScroll}
            onClick={() => {
              const next = !autoScroll;
              setAutoScroll(next);
              if (next) {
                isNearBottomRef.current = true;
                setHasUnseenBelow(false);
                void loadLogs({ silent: true, withMeta: true });
                flashNotice("已开启自动滚动刷新（每 5 秒同步并仅在底部时跟随）");
              }
            }}
          >
            <span className={`${styles.liveDot} ${autoScroll ? styles.liveDotActive : ""}`} aria-hidden />
            {autoScroll ? "自动滚动刷新：开" : "自动滚动刷新：关"}
          </button>

          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              void loadLogs({ withMeta: true });
            }}
            disabled={loading}
          >
            <RefreshCw size={14} className={loading ? "spin" : undefined} aria-hidden />
            {loading ? "刷新中…" : "立即刷新"}
          </button>
        </div>
      </div>

      {stats ? (
        <div className={styles.statsRow}>
          <div className={`${styles.statBox} ${unreadCount > 0 ? styles.statBoxAlert : ""}`}>
            <span className={styles.statLabel}>未读新报错</span>
            <span className={`${styles.statValue} ${unreadCount > 0 ? styles.statValueAlert : ""}`}>
              {unreadCount} 条
            </span>
          </div>
          <div className={styles.statBox}>
            <span className={styles.statLabel}>今日错误 / 警告</span>
            <span className={styles.statValue}>{stats.todayErrorCount} 条</span>
          </div>
          <div className={styles.statBox}>
            <span className={styles.statLabel}>今日操作总数</span>
            <span className={styles.statValue}>{stats.todayOperationCount} 条</span>
          </div>
          <div className={styles.statBox}>
            <span className={styles.statLabel}>日志占用上限（保留 {stats.retentionDays} 天）</span>
            <span className={styles.statValue}>
              {stats.fileCount} 个 · {formatBytes(stats.totalSizeBytes)} / {formatBytes(stats.maxTotalBytes)}
            </span>
          </div>
        </div>
      ) : null}

      {stats?.lastWriteError ? (
        <p className={styles.errorNote} role="alert">
          本地日志落盘出现异常（当前已降级保存于内存）：{stats.lastWriteError}
        </p>
      ) : null}

      <div className={styles.controls}>
        {!fixedScope ? (
          <div className={styles.scopeTabs} role="tablist" aria-label="日志范围">
            <button
              type="button"
              role="tab"
              aria-selected={scope === "errors"}
              className={`${styles.scopeTab} ${scope === "errors" ? styles.scopeTabActive : ""}`}
              onClick={() => setInternalScope("errors")}
            >
              仅看错误日志
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scope === "all"}
              className={`${styles.scopeTab} ${scope === "all" ? styles.scopeTabActive : ""}`}
              onClick={() => setInternalScope("all")}
            >
              全部操作日志
            </button>
          </div>
        ) : null}

        <select
          className={styles.select}
          aria-label="按日期筛选"
          value={date}
          onChange={(event) => setDate(event.target.value)}
        >
          <option value="">最新汇总</option>
          {availableDates.map((item) => (
            <option key={item} value={item}>
              {item}
            </option>
          ))}
        </select>

        <select
          className={styles.select}
          aria-label="按模块筛选"
          value={category}
          onChange={(event) => setCategory(event.target.value)}
        >
          <option value="">全部模块</option>
          {(Object.keys(CATEGORY_LABELS) as SystemLogCategory[]).map((key) => (
            <option key={key} value={key}>
              {CATEGORY_LABELS[key]}
            </option>
          ))}
        </select>

        {scope === "all" ? (
          <select
            className={styles.select}
            aria-label="按日志级别筛选"
            value={levelFilter}
            onChange={(event) => setLevelFilter(event.target.value as "" | SystemLogLevel)}
          >
            <option value="">全部级别</option>
            <option value="info">仅操作</option>
            <option value="warn">仅警告</option>
            <option value="error">仅错误</option>
          </select>
        ) : null}

        <div className={styles.searchWrap}>
          <Search size={14} className={styles.searchIcon} aria-hidden />
          <input
            className={styles.searchInput}
            type="search"
            aria-label="行级关键词筛选"
            placeholder="筛选路径、操作、状态码或报错关键词…"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
          />
          {keyword ? (
            <button
              type="button"
              className={styles.clearBtn}
              aria-label="清空关键词"
              onClick={() => {
                setKeyword("");
                setDebouncedKeyword("");
              }}
            >
              <X size={13} aria-hidden />
            </button>
          ) : null}
        </div>
      </div>

      <div className={styles.actionRow}>
        <div className={styles.buttonGroup}>
          <button
            type="button"
            className="secondary-button"
            data-testid="btn-mark-system-errors-read"
            onClick={() => {
              void handleMarkErrorsRead();
            }}
            disabled={markingRead || unreadCount === 0}
          >
            <CheckCheck size={14} aria-hidden />
            {markingRead ? "处理中…" : unreadCount > 0 ? "一键标为已读" : "已全部已读"}
          </button>

          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              void copySummary();
            }}
          >
            <Copy size={14} aria-hidden />
            {scope === "errors" ? "复制错误摘要" : "复制日志摘要"}
          </button>

          {scope === "errors" && latestErrorFile ? (
            <button
              type="button"
              className="secondary-button"
              onClick={() => triggerDownload(latestErrorFile.fileName)}
            >
              <Download size={14} aria-hidden />
              下载完整错误日志（{latestErrorFile.dateKey}）
            </button>
          ) : null}

          {scope === "all" && latestOperationFile ? (
            <button
              type="button"
              className="secondary-button"
              onClick={() => triggerDownload(latestOperationFile.fileName)}
            >
              <Download size={14} aria-hidden />
              下载完整运行日志（{latestOperationFile.dateKey}）
            </button>
          ) : null}

          {relevantFiles.length > 1 ? (
            <div className={styles.fileDownloadGroup}>
              <select
                className={`${styles.select} ${styles.fileSelect}`}
                aria-label="选择历史原始日志文件"
                value={selectedDownloadFile}
                onChange={(event) => setSelectedDownloadFile(event.target.value)}
              >
                {relevantFiles.map((file) => (
                  <option key={file.fileName} value={file.fileName}>
                    {file.fileName}（{formatBytes(file.sizeBytes)}）
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="secondary-button"
                onClick={() => triggerDownload(selectedDownloadFile)}
                disabled={!selectedDownloadFile}
              >
                <Download size={14} aria-hidden />
                下载所选
              </button>
            </div>
          ) : null}
        </div>

        {notice ? (
          <span className={styles.copyNotice} role="status">{notice}</span>
        ) : (
          <span className={styles.hintText}>
            当前展示 {visibleEntries.length} 条记录
            {lastUpdatedAt ? ` · 更新于 ${formatTime(lastUpdatedAt)}` : ""}
          </span>
        )}
      </div>

      {stats?.diskEnabled && stats.logDir ? (
        <span className={`${styles.hintText} ${styles.statValueMono}`}>
          本地日志目录：{stats.logDir}
        </span>
      ) : null}

      {error ? (
        <p className={styles.errorNote} role="alert">
          {error}
        </p>
      ) : null}

      {autoScroll ? (
        <div className={styles.streamBanner} role="status">
          <span>
            {hasUnseenBelow
              ? "已暂停自动滚底，底部有新日志待查看"
              : "实时滚动模式：按时间正序排列，靠近底部时每 5 秒自动跟随最新条目"}
          </span>
          {hasUnseenBelow ? (
            <button
              type="button"
              className={styles.jumpBottomBtn}
              onClick={scrollToBottom}
            >
              有新日志 · 回到底部
            </button>
          ) : (
            <span>最新条目在最下方 ↓</span>
          )}
        </div>
      ) : null}

      {visibleEntries.length === 0 ? (
        <div className={styles.emptyState}>
          {loading
            ? "正在读取系统日志…"
            : normalizedKeyword
              ? `未找到包含「${keyword.trim()}」的日志记录。`
              : scope === "errors"
                ? "当前没有捕获到错误或警告日志。"
                : "当前筛选条件下暂无操作日志。"}
        </div>
      ) : (
        <div
          ref={viewportRef}
          className={styles.streamViewport}
          data-testid="system-logs-viewport"
          onScroll={handleViewportScroll}
        >
          {visibleEntries.map((entry) => {
            const levelMeta = LEVEL_META[entry.level] ?? LEVEL_META.info;
            const categoryLabel = CATEGORY_LABELS[entry.category] ?? String(entry.category ?? "系统后台");
            const safeAction = typeof entry.action === "string" ? entry.action : "";
            const safeMessage = typeof entry.message === "string" ? entry.message : "";
            const hasDetails = Boolean(entry.stack || entry.context || entry.errorDigest);
            const expanded = expandedIds.has(entry.id);
            const entryTs = Date.parse(entry.timestamp);
            const isUnreadError =
              (entry.level === "error" || entry.level === "warn") &&
              unreadCount > 0 &&
              (!Number.isFinite(lastSeenMs) || (Number.isFinite(entryTs) && entryTs > lastSeenMs));
            const cardTone =
              entry.level === "error"
                ? styles.entryError
                : entry.level === "warn"
                  ? styles.entryWarn
                  : "";
            return (
              <article
                key={entry.id}
                className={`${styles.entryCard} ${cardTone} ${isUnreadError ? styles.entryUnread : ""}`}
              >
                <div className={styles.entryHead}>
                  <span className={`hub-badge ${levelMeta.tone}`}>{levelMeta.label}</span>
                  <span className="hub-badge tone-muted">{categoryLabel}</span>
                  {isUnreadError ? <span className={styles.unreadPill}>新</span> : null}
                  <span className={styles.entryAction}>
                    {renderHighlightedText(safeAction, keyword)}
                  </span>
                  <span className={styles.entryTime}>{formatTime(entry.timestamp)}</span>
                </div>
                {(entry.method || entry.path || entry.statusCode !== undefined || entry.durationMs !== undefined) ? (
                  <div className={styles.entryMeta}>
                    {entry.method || entry.path ? (
                      <span>
                        {renderHighlightedText(`${entry.method ?? ""} ${entry.path ?? ""}`.trim(), keyword)}
                      </span>
                    ) : null}
                    {entry.statusCode !== undefined ? <span>HTTP {entry.statusCode}</span> : null}
                    {entry.durationMs !== undefined ? <span>{entry.durationMs} ms</span> : null}
                    {entry.errorName ? (
                      <span>{renderHighlightedText(entry.errorName, keyword)}</span>
                    ) : null}
                  </div>
                ) : null}
                <p className={styles.entryMessage}>{renderHighlightedText(safeMessage, keyword)}</p>
                {hasDetails ? (
                  <>
                    <button
                      type="button"
                      className={styles.detailToggle}
                      onClick={() => toggleExpand(entry.id)}
                    >
                      {expanded ? "收起诊断详情" : "展开诊断详情"}
                    </button>
                    {expanded ? (
                      <pre className={styles.detailPre}>
                        {[
                          entry.errorDigest ? `digest: ${entry.errorDigest}` : "",
                          entry.stack ?? "",
                          entry.context ? JSON.stringify(entry.context, null, 2) : "",
                        ]
                          .filter(Boolean)
                          .join("\n\n")}
                      </pre>
                    ) : null}
                  </>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
