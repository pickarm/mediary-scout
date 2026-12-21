"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { CircleAlert, Film, LoaderCircle, RefreshCw } from "lucide-react";
import {
  loadMissingEpisodes,
  setSeasonAutoAcquire,
  type MissingEpisodeSeasonItem,
  type MissingEpisodesPage,
} from "./library-identification-client";
import styles from "./library-missing-episodes.module.css";

type MissingFilter = "all" | "missing" | "auto";

const FILTERS: readonly { value: MissingFilter; label: string }[] = [
  { value: "all", label: "全部剧季" },
  { value: "missing", label: "仅有缺集" },
  { value: "auto", label: "已开启自动补缺" },
];

export function LibraryMissingEpisodes({
  storageId,
  frozen,
  refreshTrigger = 0,
}: {
  storageId: string | null;
  frozen: boolean;
  refreshTrigger?: number;
}) {
  const [filter, setFilter] = useState<MissingFilter>("all");
  const [data, setData] = useState<MissingEpisodesPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [batchRunning, setBatchRunning] = useState(false);
  const generation = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(async (targetStorageId: string, nextFilter: MissingFilter) => {
    const scopeGen = ++generation.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const next = await loadMissingEpisodes(targetStorageId, nextFilter, controller.signal);
      if (generation.current !== scopeGen || controller.signal.aborted) return;
      setData(next);
    } catch (cause) {
      if (generation.current !== scopeGen || controller.signal.aborted) return;
      setError(cause instanceof Error ? cause.message : "读取剧集补缺状态失败。");
    } finally {
      if (generation.current === scopeGen && !controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setData(null);
    setError(null);
    setNotice(null);
    if (storageId) void load(storageId, filter);
    return () => controllerRef.current?.abort();
  }, [storageId, filter, refreshTrigger, load]);

  const toggleAutoAcquire = async (item: MissingEpisodeSeasonItem, nextValue: boolean) => {
    if (!storageId || frozen || batchRunning || busyIds.has(item.trackedSeasonId)) return;
    setBusyIds((prev) => new Set(prev).add(item.trackedSeasonId));
    setError(null);
    setNotice(null);
    try {
      await setSeasonAutoAcquire(storageId, item.trackedSeasonId, nextValue, controllerRef.current?.signal);
      setData((current) => {
        if (!current) return current;
        const items = current.items.map((entry) =>
          entry.trackedSeasonId === item.trackedSeasonId ? { ...entry, autoAcquire: nextValue } : entry,
        );
        const autoAcquireSeasons = Math.max(0, current.summary.autoAcquireSeasons + (nextValue ? 1 : -1));
        return {
          ...current,
          items: filter === "auto" && !nextValue ? items.filter((entry) => entry.trackedSeasonId !== item.trackedSeasonId) : items,
          summary: { ...current.summary, autoAcquireSeasons },
        };
      });
      setNotice(`已${nextValue ? "开启" : "关闭"}「${item.title} 第 ${item.seasonNumber} 季」自动补缺。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存自动补缺开关失败。");
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(item.trackedSeasonId);
        return next;
      });
    }
  };

  const handleBatchAutoAcquire = async (nextValue: boolean) => {
    if (!storageId || frozen || batchRunning || !data) return;
    const targets = data.items.filter((entry) => entry.autoAcquire !== nextValue);
    if (targets.length === 0) return;
    const scopeGen = generation.current;
    const signal = controllerRef.current?.signal;
    const actionLabel = nextValue ? "开启" : "关闭";

    setBatchRunning(true);
    setError(null);
    setNotice(`正在批量${actionLabel}自动补缺 0 / ${targets.length}…`);

    let succeeded = 0;
    let failed = 0;
    let firstError: string | null = null;

    for (let i = 0; i < targets.length; i += 1) {
      if (generation.current !== scopeGen || signal?.aborted) break;
      const item = targets[i]!;
      try {
        await setSeasonAutoAcquire(storageId, item.trackedSeasonId, nextValue, signal);
        succeeded += 1;
      } catch (cause) {
        failed += 1;
        if (!firstError) firstError = cause instanceof Error ? cause.message : "未知错误";
      }
      if (generation.current === scopeGen && !signal?.aborted) {
        setNotice(`正在批量${actionLabel}自动补缺 ${i + 1} / ${targets.length}…`);
      }
    }

    if (generation.current !== scopeGen || signal?.aborted) {
      setBatchRunning(false);
      return;
    }

    setBatchRunning(false);
    await load(storageId, filter);
    if (failed > 0) {
      setError(`批量${actionLabel}自动补缺完成：成功 ${succeeded} 季，失败 ${failed} 季（首个原因：${firstError}）。`);
    }
    if (succeeded > 0) {
      setNotice(`已批量${actionLabel} ${succeeded} 季的自动补缺。`);
    }
  };

  const offItemsCount = data ? data.items.filter((entry) => !entry.autoAcquire).length : 0;
  const onItemsCount = data ? data.items.filter((entry) => entry.autoAcquire).length : 0;

  return (
    <section className={`panel ${styles.panel}`} aria-labelledby="missing-episodes-title" data-testid="missing-panel">
      <div className={styles.header}>
        <div>
          <h2 id="missing-episodes-title">剧集补缺</h2>
          <p>按剧季集中查看已拥有集数与已播缺集；可单季一键开关自动补缺，巡检会自动补齐缺失剧集。</p>
        </div>
        {storageId && (
          <div className={styles.actions}>
            <button
              type="button"
              className="secondary-button"
              data-testid="btn-refresh-missing"
              onClick={() => void load(storageId, filter)}
              disabled={loading}
            >
              <RefreshCw size={14} className={loading ? styles.spin : ""} />
              刷新
            </button>
          </div>
        )}
      </div>

      {!storageId ? (
        <div className={styles.empty}>请先选择网盘连接。</div>
      ) : (
        <>
          <div className={styles.toolbar}>
            <div className={styles.filters} role="group" aria-label="剧集补缺筛选">
              {FILTERS.map((entry) => (
                <button
                  key={entry.value}
                  type="button"
                  data-testid={`missing-filter-${entry.value}`}
                  className={filter === entry.value ? styles.filterActive : ""}
                  aria-pressed={filter === entry.value}
                  onClick={() => setFilter(entry.value)}
                  disabled={batchRunning}
                >
                  {entry.label}
                  {data && entry.value === "all" ? ` (${data.summary.totalSeasons})` : ""}
                  {data && entry.value === "missing" ? ` (${data.summary.missingSeasons})` : ""}
                  {data && entry.value === "auto" ? ` (${data.summary.autoAcquireSeasons})` : ""}
                </button>
              ))}
            </div>
            {data && data.items.length > 0 && (
              <div className={styles.batchActions}>
                <button
                  type="button"
                  className="secondary-button"
                  data-testid="btn-missing-batch-enable"
                  onClick={() => void handleBatchAutoAcquire(true)}
                  disabled={frozen || batchRunning || loading || offItemsCount === 0}
                >
                  全部开启自动补缺（{offItemsCount} 季）
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  data-testid="btn-missing-batch-disable"
                  onClick={() => void handleBatchAutoAcquire(false)}
                  disabled={frozen || batchRunning || loading || onItemsCount === 0}
                >
                  全部关闭自动补缺（{onItemsCount} 季）
                </button>
              </div>
            )}
          </div>

          {error && (
            <div className={styles.error} role="alert">
              <CircleAlert size={16} />
              <span>{error}</span>
            </div>
          )}

          {notice && <p className={styles.notice} role="status">{notice}</p>}

          {loading && !data ? (
            <div className={styles.loading}>
              <LoaderCircle size={18} className={styles.spin} />
              正在加载当前网盘剧集与缺集状态…
            </div>
          ) : !data || data.items.length === 0 ? (
            <div className={styles.empty}>
              {filter === "missing"
                ? "当前网盘已入库剧集暂无已播缺集。"
                : filter === "auto"
                  ? "还没有开启自动补缺的剧季。"
                  : "当前网盘还没有已入库的剧集或动画记录。"}
            </div>
          ) : (
            <div className={styles.list}>
              {data.items.map((item) => {
                const isBusy = busyIds.has(item.trackedSeasonId);
                const visibleMissing = item.missingEpisodes.slice(0, 12);
                const hiddenCount = item.missingEpisodes.length - visibleMissing.length;
                return (
                  <article className={styles.row} key={item.trackedSeasonId} data-testid={`missing-row-${item.trackedSeasonId}`}>
                    <div className={styles.posterBox}>
                      {item.posterPath ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={`/api/tmdb/image/w185${item.posterPath}`}
                          alt={item.title}
                          className={styles.posterImg}
                        />
                      ) : (
                        <Film size={20} aria-hidden />
                      )}
                    </div>

                    <div className={styles.rowMain}>
                      <div className={styles.titleLine}>
                        <strong>{item.title}{item.year ? ` (${item.year})` : ""}</strong>
                        <span className={styles.seasonBadge}>
                          {item.seasonNumber === 0 ? "特别篇" : `第 ${item.seasonNumber} 季`}
                        </span>
                        <span className={item.missingEpisodes.length > 0 ? styles.missingBadge : styles.completeBadge}>
                          {item.missingEpisodes.length > 0 ? `缺 ${item.missingEpisodes.length} 集` : "已齐集"}
                        </span>
                      </div>

                      <div className={styles.progressText}>
                        已拥有 {item.obtainedAiredCount} / {item.airedCount} 已播集（全季共 {item.totalEpisodes} 集）
                      </div>

                      {item.missingEpisodes.length > 0 && (
                        <div className={styles.missingChips}>
                          {visibleMissing.map((code) => (
                            <span key={code} className={styles.episodeChip}>{code}</span>
                          ))}
                          {hiddenCount > 0 && <span className={styles.episodeChip}>+{hiddenCount} 集</span>}
                        </div>
                      )}
                    </div>

                    <div className={styles.rowControls}>
                      <label className={styles.switchLabel}>
                        <input
                          type="checkbox"
                          data-testid={`toggle-missing-auto-${item.trackedSeasonId}`}
                          checked={item.autoAcquire}
                          disabled={frozen || batchRunning || isBusy}
                          onChange={(event) => void toggleAutoAcquire(item, event.target.checked)}
                        />
                        <span>自动补缺</span>
                        {isBusy && <LoaderCircle size={13} className={styles.spin} />}
                      </label>
                      <Link className="secondary-button" href={`/show/${item.tmdbId}`}>
                        查看详情
                      </Link>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}
