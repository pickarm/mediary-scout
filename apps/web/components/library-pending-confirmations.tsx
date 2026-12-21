"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCheck, CircleAlert, LoaderCircle, RefreshCw, Sparkles } from "lucide-react";
import { IdentificationCard } from "./library-identification-results";
import {
  confirmIdentity,
  extractInitialSeasonEpisode,
  isExtendedEpisodeReason,
  loadPendingConfirmations,
  parseIdentityCandidate,
  retryPendingConfirmationsWithAi,
  validateEpisodeNumbers,
  type ConfirmIdentityInput,
  type PendingConfirmationItem,
  type PendingConfirmationPage,
} from "./library-identification-client";
import styles from "./library-identification-results.module.css";

function resolveAutoConfirmPayload(item: PendingConfirmationItem): ConfirmIdentityInput | null {
  if (item.status !== "pending") return null;
  const top = parseIdentityCandidate(item.candidates[0]);
  if (!top) return null;
  if (top.mediaType === "movie") {
    return { tmdbId: top.tmdbId, mediaType: "movie" };
  }
  const initial = extractInitialSeasonEpisode(item);
  const seasonNumber = Number(initial.season);
  if (!Number.isSafeInteger(seasonNumber) || seasonNumber < 0) return null;
  const validated = validateEpisodeNumbers(initial.episodes);
  if (validated.error || !validated.numbers || validated.numbers.length === 0) return null;
  return {
    tmdbId: top.tmdbId,
    mediaType: top.mediaType,
    seasonNumber,
    episodeNumbers: validated.numbers,
    ...(isExtendedEpisodeReason(item.reason) ? { allowExtendedEpisodes: true } : {}),
  };
}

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
  onAiRetryStarted,
}: {
  storageId: string | null;
  frozen: boolean;
  refreshTrigger?: number;
  onConfirmed?: () => void;
  onCountsChange?: (pendingTotal: number) => void;
  onAiRetryStarted?: () => void;
}) {
  const [filter, setFilter] = useState<PendingFilter>("pending");
  const [page, setPage] = useState<PendingConfirmationPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [retryingAi, setRetryingAi] = useState(false);
  const [batchConfirming, setBatchConfirming] = useState(false);
  const [confirmBatchOpen, setConfirmBatchOpen] = useState(false);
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
    setConfirmBatchOpen(false);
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
    input: { tmdbId: number; mediaType: "movie" | "tv" | "anime"; seasonNumber?: number; episodeNumbers?: number[]; allowExtendedEpisodes?: boolean },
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
    const scopeGen = generation.current;
    const signal = controllerRef.current?.signal;
    const baselineTotal = page?.counts.total ?? 0;
    setRetryingAi(true);
    setError(null);
    setNotice(null);
    try {
      const result = await retryPendingConfirmationsWithAi(storageId, undefined, signal);
      if (result.resetFiles === 0) {
        setNotice("当前没有可重新提交 AI 识别的待确认或失败文件。");
        return;
      }
      setNotice(`已提交 ${result.resetFiles} 个文件交由规则与 AI 重新识别，正在后台处理并自动刷新…`);
      onAiRetryStarted?.();
      if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current);

      let attempts = 0;
      let sawActive = false;
      const poll = async () => {
        if (generation.current !== scopeGen || signal?.aborted) return;
        attempts += 1;
        try {
          const next = await loadPendingConfirmations(storageId, { limit: 30, status: filter }, signal);
          if (generation.current !== scopeGen || signal?.aborted) return;
          setPage(next);
          onCountsChange?.(next.counts.total);
          sawActive = sawActive || Boolean(next.reidentifying);
          if (next.reidentifying) {
            if (attempts >= 120) {
              setNotice(`后台重新识别仍在进行（共提交 ${result.resetFiles} 个文件，当前已回流待确认 ${next.counts.total} 个），请稍后点击「刷新」查看最新结果。`);
              return;
            }
            setNotice(`正在后台重新识别（共提交 ${result.resetFiles} 个文件，当前已回流待确认 ${next.counts.total} 个）…`);
          } else if (sawActive || attempts >= 2) {
            const resolved = Math.max(0, baselineTotal - next.counts.total);
            if (resolved > 0) {
              setNotice(`重新识别已完成：共自动处理 ${resolved} 个文件，剩余 ${next.counts.total} 个待手动确认。`);
              onConfirmed?.();
            } else {
              setNotice(`重新识别已完成：剩余 ${next.counts.total} 个文件仍存在季集或年份歧义，需手动核对。`);
            }
            return;
          } else {
            setNotice(`已提交 ${result.resetFiles} 个文件重新识别，正在等待后台结果…`);
          }
        } catch {
          if (attempts >= 120) return;
        }
        pollTimerRef.current = window.setTimeout(() => {
          void poll();
        }, 3_000);
      };

      pollTimerRef.current = window.setTimeout(() => {
        void poll();
      }, 3_000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "提交 AI 重新识别失败。");
    } finally {
      setRetryingAi(false);
    }
  };

  const batchConfirmTargets = useMemo(() => {
    if (!page) return [];
    const list: { item: PendingConfirmationItem; payload: ConfirmIdentityInput }[] = [];
    for (const item of page.items) {
      const payload = resolveAutoConfirmPayload(item);
      if (payload) list.push({ item, payload });
    }
    return list;
  }, [page]);

  const handleBatchConfirm = async () => {
    if (!storageId || frozen || batchConfirming || batchConfirmTargets.length === 0) return;
    const targets = [...batchConfirmTargets];
    const scopeGen = generation.current;
    const signal = controllerRef.current?.signal;

    setConfirmBatchOpen(false);
    setBatchConfirming(true);
    setError(null);
    setNotice(`正在按首选推荐批量确认 0 / ${targets.length}…`);

    let succeeded = 0;
    let failed = 0;
    let firstError: string | null = null;

    for (let i = 0; i < targets.length; i += 1) {
      if (generation.current !== scopeGen || signal?.aborted) break;
      const { item, payload } = targets[i]!;
      try {
        await confirmIdentity(storageId, item.taskId, item.fileId, payload, signal);
        succeeded += 1;
      } catch (cause) {
        failed += 1;
        if (!firstError) firstError = cause instanceof Error ? cause.message : "未知错误";
      }
      if (generation.current === scopeGen && !signal?.aborted) {
        setNotice(`正在按首选推荐批量确认 ${i + 1} / ${targets.length}…`);
      }
    }

    if (generation.current !== scopeGen || signal?.aborted) {
      setBatchConfirming(false);
      return;
    }

    setBatchConfirming(false);
    if (succeeded > 0) onConfirmed?.();
    await loadFirst(storageId, filter);
    if (failed > 0) {
      setError(`批量确认完成：成功 ${succeeded} 项，失败 ${failed} 项（首个原因：${firstError}）。`);
    }
    if (succeeded > 0) {
      setNotice(`已按首选推荐批量确认 ${succeeded} 项并导入媒体库；开启自动整理时将自动按模板归档。`);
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
              className="primary-button"
              type="button"
              data-testid="btn-batch-confirm-recommended"
              onClick={() => setConfirmBatchOpen(true)}
              disabled={
                frozen
                || retryingAi
                || batchConfirming
                || loading
                || batchConfirmTargets.length === 0
              }
              style={{ minHeight: 32, padding: "5px 12px", fontSize: 11.5 }}
            >
              <CheckCheck size={14} />
              {batchConfirming
                ? "批量确认中…"
                : `一键按推荐批量确认（${batchConfirmTargets.length} 项）`}
            </button>
            <button
              className="secondary-button"
              type="button"
              data-testid="btn-ai-reidentify"
              onClick={() => void handleAiRetry()}
              disabled={frozen || retryingAi || batchConfirming || loading || Boolean(page?.reidentifying) || (page?.counts.total ?? 0) === 0}
            >
              <Sparkles size={14} />
              {retryingAi ? "提交中…" : page?.reidentifying ? "后台识别中…" : "让 AI 重新识别"}
            </button>
            <button
              className="secondary-button"
              type="button"
              data-testid="btn-refresh-pending"
              onClick={() => storageId && void loadFirst(storageId, filter)}
              disabled={loading || batchConfirming}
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

          {confirmBatchOpen && batchConfirmTargets.length > 0 && (
            <div className={styles.confirmBar} role="alert" data-testid="batch-confirm-bar">
              <span>
                确认按各自的首选推荐一键导入以下{" "}
                <strong>{batchConfirmTargets.length}</strong> 项？仅包含有明确推荐候选与有效季集号的待确认项：
                {batchConfirmTargets
                  .slice(0, 3)
                  .map(({ item }) => `《${item.file?.name ?? item.fileId}》`)
                  .join("、")}
                {batchConfirmTargets.length > 3 ? ` 等` : ""}。
              </span>
              <div className={styles.actions}>
                <button
                  type="button"
                  className="ghost-button"
                  onClick={() => setConfirmBatchOpen(false)}
                  disabled={batchConfirming}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="primary-button"
                  data-testid="btn-batch-confirm-submit"
                  onClick={() => void handleBatchConfirm()}
                  disabled={batchConfirming}
                  style={{ minHeight: 32, padding: "5px 12px", fontSize: 11.5 }}
                >
                  <CheckCheck size={14} />
                  确认批量导入
                </button>
              </div>
            </div>
          )}

          {notice ? (
            <p className={styles.notice} role="status">{notice}</p>
          ) : page?.reidentifying ? (
            <p className={styles.notice} role="status">后台正在识别扫描文件，完成后可点击「刷新」查看最新待确认数量。</p>
          ) : null}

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
                    busy={batchConfirming || busyFileIds.has(item.fileId)}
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
