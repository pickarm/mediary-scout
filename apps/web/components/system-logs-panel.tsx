"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Copy, Download, FileText, RefreshCw } from "lucide-react";
import type {
  SystemLogCategory,
  SystemLogEntry,
  SystemLogFileInfo,
  SystemLogLevel,
  SystemLogStats,
} from "../lib/system-log-redact";
import styles from "./system-logs-panel.module.css";

interface LogsApiResponse {
  stats: SystemLogStats;
  files: SystemLogFileInfo[];
  entries: SystemLogEntry[];
}

const CATEGORY_LABELS: Record<SystemLogCategory, string> = {
  auth: "登录账号",
  drive: "网盘连接",
  library: "库管理",
  acquire: "资源获取",
  settings: "系统设置",
  messaging: "消息机器人",
  client: "前端页面",
  system: "系统后台",
};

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

export function SystemLogsPanel() {
  const [scope, setScope] = useState<"errors" | "all">("errors");
  const [date, setDate] = useState("");
  const [category, setCategory] = useState("");
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [data, setData] = useState<LogsApiResponse | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());

  const loadLogs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ scope, limit: "100" });
      if (date) params.set("date", date);
      if (category) params.set("category", category);
      if (keyword.trim()) params.set("q", keyword.trim());
      const response = await fetch(`/api/system/logs?${params.toString()}`, { cache: "no-store" });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `加载日志失败（HTTP ${response.status}）`);
      }
      const next = (await response.json()) as LogsApiResponse;
      setData(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载系统日志失败，请稍后重试。");
    } finally {
      setLoading(false);
    }
  }, [scope, date, category, keyword]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  const availableDates = useMemo(() => {
    const dates = new Set<string>();
    for (const file of data?.files ?? []) {
      dates.add(file.dateKey);
    }
    return [...dates].sort((a, b) => b.localeCompare(a));
  }, [data?.files]);

  const latestErrorFile = useMemo(
    () => (data?.files ?? []).find((file) => file.kind === "errors" && !file.isRotated) ?? null,
    [data?.files],
  );
  const latestOperationFile = useMemo(
    () => (data?.files ?? []).find((file) => file.kind === "operations" && !file.isRotated) ?? null,
    [data?.files],
  );

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const copyRecentErrors = async () => {
    const entries = data?.entries ?? [];
    if (entries.length === 0) {
      setCopyNotice("当前筛选下没有可复制的日志");
      return;
    }
    const text = entries
      .slice(0, 20)
      .map((item) => {
        const parts = [
          `[${formatTime(item.timestamp)}] [${LEVEL_META[item.level].label}] [${CATEGORY_LABELS[item.category]}] ${item.action}`,
          item.method || item.path ? `${item.method ?? ""} ${item.path ?? ""}${item.statusCode ? ` -> HTTP ${item.statusCode}` : ""}`.trim() : "",
          item.message,
          item.errorDigest ? `digest: ${item.errorDigest}` : "",
        ].filter(Boolean);
        return parts.join(" | ");
      })
      .join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopyNotice("已复制最近日志摘要，直接粘贴发送即可排查");
      window.setTimeout(() => setCopyNotice(null), 3_000);
    } catch {
      setCopyNotice("复制失败，请手动选中或直接点击下载日志文件");
    }
  };

  const triggerDownload = (fileName: string) => {
    window.location.href = `/api/system/logs?download=${encodeURIComponent(fileName)}`;
  };

  const stats = data?.stats;
  const entries = data?.entries ?? [];

  return (
    <section className={`panel ${styles.panel}`} aria-label="系统操作与错误日志">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <FileText size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            系统操作与错误日志
          </h2>
          <p className="panel-note">
            自动记录全系统操作，错误与警告同时单独保存到本地磁盘（已自动脱敏密码与令牌，仅站主可见）
          </p>
        </div>
        <button
          type="button"
          className="secondary-button"
          onClick={() => {
            void loadLogs();
          }}
          disabled={loading}
        >
          <RefreshCw size={14} className={loading ? "spin" : undefined} aria-hidden />
          {loading ? "刷新中…" : "刷新日志"}
        </button>
      </div>

      {stats ? (
        <div className={styles.statsRow}>
          <div className={styles.statBox}>
            <span className={styles.statLabel}>本地保存目录</span>
            <span className={`${styles.statValue} ${styles.statValueMono}`}>
              {stats.diskEnabled ? (stats.logDir ?? "已启用") : "仅内存（测试模式）"}
            </span>
          </div>
          <div className={styles.statBox}>
            <span className={styles.statLabel}>今日错误 / 警告</span>
            <span className={styles.statValue}>{stats.todayErrorCount} 条</span>
          </div>
          <div className={styles.statBox}>
            <span className={styles.statLabel}>今日记录总数</span>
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
        <div className={styles.scopeTabs} role="tablist" aria-label="日志范围">
          <button
            type="button"
            role="tab"
            aria-selected={scope === "errors"}
            className={`${styles.scopeTab} ${scope === "errors" ? styles.scopeTabActive : ""}`}
            onClick={() => setScope("errors")}
          >
            仅看错误日志
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === "all"}
            className={`${styles.scopeTab} ${scope === "all" ? styles.scopeTabActive : ""}`}
            onClick={() => setScope("all")}
          >
            全部操作日志
          </button>
        </div>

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

        <input
          className={styles.searchInput}
          type="search"
          aria-label="搜索日志关键词"
          placeholder="搜索路径、操作或报错关键词…"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
      </div>

      <div className={styles.actionRow}>
        <div className={styles.buttonGroup}>
          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              void copyRecentErrors();
            }}
          >
            <Copy size={14} aria-hidden />
            复制最近日志摘要
          </button>
          {latestErrorFile ? (
            <button
              type="button"
              className="secondary-button"
              onClick={() => triggerDownload(latestErrorFile.fileName)}
            >
              <Download size={14} aria-hidden />
              下载错误日志（{latestErrorFile.dateKey}）
            </button>
          ) : null}
          {latestOperationFile ? (
            <button
              type="button"
              className="secondary-button"
              onClick={() => triggerDownload(latestOperationFile.fileName)}
            >
              <Download size={14} aria-hidden />
              下载操作日志（{latestOperationFile.dateKey}）
            </button>
          ) : null}
        </div>
        {copyNotice ? (
          <span className={styles.copyNotice}>{copyNotice}</span>
        ) : (
          <span className={styles.hintText}>当前展示最近 {entries.length} 条记录（最多 100 条）</span>
        )}
      </div>

      {error ? (
        <p className={styles.errorNote} role="alert">
          {error}
        </p>
      ) : null}

      {entries.length === 0 ? (
        <div className={styles.emptyState}>
          {loading
            ? "正在读取系统日志…"
            : scope === "errors"
              ? "当前没有捕获到错误或警告日志。"
              : "当前筛选条件下暂无操作日志。"}
        </div>
      ) : (
        <div className={styles.list}>
          {entries.map((entry) => {
            const levelMeta = LEVEL_META[entry.level];
            const hasDetails = Boolean(entry.stack || entry.context || entry.errorDigest);
            const expanded = expandedIds.has(entry.id);
            const cardTone = entry.level === "error"
              ? styles.entryError
              : entry.level === "warn"
                ? styles.entryWarn
                : "";
            return (
              <article key={entry.id} className={`${styles.entryCard} ${cardTone}`}>
                <div className={styles.entryHead}>
                  <span className={`hub-badge ${levelMeta.tone}`}>{levelMeta.label}</span>
                  <span className="hub-badge tone-muted">{CATEGORY_LABELS[entry.category]}</span>
                  <span className={styles.entryAction}>{entry.action}</span>
                  <span className={styles.entryTime}>{formatTime(entry.timestamp)}</span>
                </div>
                {(entry.method || entry.path || entry.statusCode !== undefined || entry.durationMs !== undefined) ? (
                  <div className={styles.entryMeta}>
                    {entry.method || entry.path ? (
                      <span>{`${entry.method ?? ""} ${entry.path ?? ""}`.trim()}</span>
                    ) : null}
                    {entry.statusCode !== undefined ? <span>HTTP {entry.statusCode}</span> : null}
                    {entry.durationMs !== undefined ? <span>{entry.durationMs} ms</span> : null}
                    {entry.errorName ? <span>{entry.errorName}</span> : null}
                  </div>
                ) : null}
                <p className={styles.entryMessage}>{entry.message}</p>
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
