"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CircleAlert, LoaderCircle, RefreshCw, Sparkles } from "lucide-react";
import { IdentificationCard } from "./library-identification-results";
import {
  confirmIdentity,
  loadPendingConfirmations,
  retryPendingConfirmationsWithAi,
  type PendingConfirmationItem,
  type PendingConfirmationPage,
} from "./library-identification-client";
import styles from "./library-identification-results.module.css";

type PendingFilter = "pending" | "failed" | "ignored" | "all";

const FILTERS: readonly { value: PendingFilter; label: string }[] = [
  { value: "pending", label: "待确认" },
  { value: "failed", label: "识别失败" },
  { value: "ignored", label: "已忽略" },
  { value: "all", label: "全部" },
];

export function LibraryPendingConfirmations({
  storageId,
  frozen,
  refreshTrigger = 0,
  onConfirmed,
  onCountsChange,
}: {
  storageId: string | null;
  frozen: boolean;
  refreshTrigger?: number;
  onConfirmed?: () => void;
  onCountsChange?: (pendingTotal: number) => void;
}) {
  const [filter, setFilter] = useState<PendingFilter>("pending");
  const [page, setPage] = useState<PendingConfirmationPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [retryingAi, setRetryingAi] = useState(false);
  const [busyFileIds, setBusyFileIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const generation = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const loadFirst = useCallback(async (targetStorageId: string, nextFilter: PendingFilter) => {
    const scopeGen = ++generation.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const next = await loadPendingConfirmations(targetStorageId, { limit: 30, status: nextFilter }, controller.signal);
      if (generation.current !== scopeGen || controller.signal.aborted) return;
      setPage(next);
      onCountsChange?.(next.counts.total);
    } catch (cause) {
      if (generation.current !== scopeGen || controller.signal.aborted) return;
      setError(cause instanceof Error ? cause.message : "读取待确认文件列表失败。");
    } finally {
      if (generation.current === scopeGen && !controller.signal.aborted) setLoading(false);
    }
  }, [onCountsChange]);

  useEffect(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    setPage(null);
    setError(null);
    setNotice(null);
    setBusyFileIds(new Set());
    if (storageId) void loadFirst(storageId, filter);
    return () => {
      controllerRef.current?.abort();
      if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current);
    };
  }, [storageId, filter, refreshTrigger, loadFirst]);

  const loadMore = async () => {
    if (!storageId || !page?.nextCursor || loadingMore) return;
    const scopeGen = generation.current;
    const signal = controllerRef.current?.signal;
    setLoadingMore(true);
    setError(null);
    try {
      const next = await loadPendingConfirmations(storageId, { limit: 30, cursor: page.nextCursor, status: filter }, signal);
      if (generation.current !== scopeGen || signal?.aborted) return;
      setPage((current) => (current ? { ...next, items: [...current.items, ...next.items] } : next));
    } catch (cause) {
      if (generation.current === scopeGen && !signal?.aborted) {
        setError(cause instanceof Error ? cause.message : "读取更多待确认文件失败。");
      }
    } finally {
      if (generation.current === scopeGen) setLoadingMore(false);
    }
  };

  const handleConfirm = async (
    item: PendingConfirmationItem,
    input: { tmdbId: number; mediaType: "movie" | "tv" | "anime"; seasonNumber?: number; episodeNumbers?: number[] },
  ) => {
    if (!storageId || frozen || busyFileIds.has(item.fileId)) return;
    const signal = controllerRef.current?.signal;
    setBusyFileIds((prev) => new Set(prev).add(item.fileId));
    setError(null);
    setNotice(null);
    try {
      await confirmIdentity(storageId, item.taskId, item.fileId, input, signal);
      setNotice("已确认文件身份并导入媒体库；开启自动整理时将自动按模板归档。");
      onConfirmed?.();
      await loadFirst(storageId, filter);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "确认文件身份失败。");
    } finally {
      setBusyFileIds((prev) => {
        const next = new Set(prev);
        next.delete(item.fileId);
        return next;
      });
    }
  };

  const handleAiRetry = async () => {
    if (!storageId || frozen || retryingAi) return;
    const signal = controllerRef.current?.signal;
    setRetryingAi(true);
    setError(null);
    setNotice(null);
    try {
      const result = await retryPendingConfirmationsWithAi(storageId, undefined, signal);
      if (result.resetFiles === 0) {
        setNotice("当前没有可重新提交 AI 识别的待确认或失败文件。");
      } else {
        setNotice(`已将 ${result.resetFiles} 个文件重新交由规则与 AI 识别，稍后自动刷新结果…`);
        if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = window.setTimeout(() => {
          void loadFirst(storageId, filter);
        }, 3_000);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "提交 AI 重新识别失败。");
    } finally {
      setRetryingAi(false);
    }
  };

  const countLabel = (value: PendingFilter): number => {
    if (!page) return 0;
    if (value === "all") return page.counts.pending + page.counts.failed + page.counts.ignored;
    return page.counts[value];
  };

  return (
    <section className={`panel ${styles.panel}`} aria-labelledby="pending-confirm-title" data-testid="confirm-panel">
      <div className={styles.header}>
        <div>
          <h2 id="pending-confirm-title">待手动确认</h2>
          <p>规则匹配与 AI 介入后仍有异议的文件会汇总在这里；确认身份后会自动进入整理队列。</p>
        </div>
        {storageId && (
          <div className={styles.actions}>
            <button
              className="secondary-button"
              type="button"
              data-testid="btn-ai-reidentify"
              onClick={() => void handleAiRetry()}
              disabled={frozen || retryingAi || loading || (page?.counts.total ?? 0) === 0}
            >
              <Sparkles size={14} />
              {retryingAi ? "提交中…" : "让 AI 重新识别"}
            </button>
            <button
              className="secondary-button"
              type="button"
              data-testid="btn-refresh-pending"
              onClick={() => storageId && void loadFirst(storageId, filter)}
              disabled={loading}
            >
              <RefreshCw size={14} className={loading ? styles.spin : ""} />
              刷新
            </button>
          </div>
        )}
      </div>

      {frozen && storageId && <div className={styles.notice}>该网盘连接已冻结，仅可浏览待确认记录。</div>}

      {!storageId ? (
        <div className={styles.empty}>请先选择网盘连接。</div>
      ) : (
        <>
          <div className={styles.filters} role="group" aria-label="待确认状态筛选">
            {FILTERS.map((entry) => (
              <button
                key={entry.value}
                type="button"
                data-testid={`pending-filter-${entry.value}`}
                className={filter === entry.value ? styles.activeFilter : ""}
                aria-pressed={filter === entry.value}
                onClick={() => setFilter(entry.value)}
              >
                {entry.label} {page ? `(${countLabel(entry.value)})` : ""}
              </button>
            ))}
          </div>

          {error && (
            <div className={styles.error} role="alert">
              <CircleAlert size={16} />
              <span>{error}</span>
            </div>
          )}

          {notice && (
            <p className={styles.notice} role="status">{notice}</p>
          )}

          {loading && !page ? (
            <div className={styles.loading}>
              <LoaderCircle size={18} className={styles.spin} />
              正在汇总待手动确认文件…
            </div>
          ) : !page || page.items.length === 0 ? (
            <div className={styles.empty}>
              {filter === "pending"
                ? "太棒了，当前网盘没有需要手动确认的文件。"
                : "当前筛选条件下没有记录。"}
            </div>
          ) : (
            <>
              <div className={styles.results}>
                {page.items.map((item) => (
                  <IdentificationCard
                    key={`${item.taskId}:${item.fileId}`}
                    item={item}
                    frozen={frozen}
                    busy={busyFileIds.has(item.fileId)}
                    onConfirm={(_, payload) => handleConfirm(item, payload)}
                  />
                ))}
              </div>
              {page.hasMore && (
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => void loadMore()}
                  disabled={loadingMore}
                >
                  {loadingMore ? "读取中…" : "加载更多待确认项"}
                </button>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
