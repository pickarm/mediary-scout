"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, LoaderCircle, RefreshCw, ShieldAlert, Trash2 } from "lucide-react";
import {
  deleteQualityDuplicates,
  loadQualityDuplicates,
  type QualityDuplicateFileView,
  type QualityDuplicateReportView,
} from "./library-organization-client";
import styles from "./library-quality-duplicates.module.css";

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return "未知大小";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(2)} ${units[index]}`;
}

const INCLUDE_SUBTITLES_PREF_KEY = "mediary.library.duplicates.includeSubtitles";

function readStoredIncludeSubtitles(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(INCLUDE_SUBTITLES_PREF_KEY);
    if (raw === "false") return false;
    if (raw === "true") return true;
  } catch {
    // 隐私模式或存储受限时静默回退默认值
  }
  return true;
}

function writeStoredIncludeSubtitles(value: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(INCLUDE_SUBTITLES_PREF_KEY, value ? "true" : "false");
  } catch {
    // 隐私模式或存储受限时忽略持久化失败
  }
}

export function LibraryQualityDuplicates({
  storageId,
  frozen,
  refreshTrigger = 0,
  onDeleted,
  onCountsChange,
}: {
  storageId: string | null;
  frozen: boolean;
  refreshTrigger?: number;
  onDeleted?: () => void;
  onCountsChange?: (redundantCount: number) => void;
}) {
  const [report, setReport] = useState<QualityDuplicateReportView | null>(null);
  const [loading, setLoading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [includeSubtitles, setIncludeSubtitles] = useState(true);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setIncludeSubtitles(readStoredIncludeSubtitles());
  }, []);

  const generationRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const fetchReport = useCallback(async (targetStorageId: string) => {
    const gen = ++generationRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setError(null);
    setConfirming(false);
    try {
      const next = await loadQualityDuplicates(targetStorageId, controller.signal);
      if (generationRef.current !== gen || controller.signal.aborted) return;
      setReport(next);
      onCountsChange?.(next.summary.redundantFileCount);
      // 默认不勾选受保护文件（PT / 特效字幕），仅保留当前列表中仍有效的勾选状态
      const validIds = new Set(
        next.groups.flatMap((group) => group.redundantFiles.map((file) => file.fileId)),
      );
      setSelectedIds((prev) => {
        const filtered = new Set<string>();
        for (const id of prev) {
          if (validIds.has(id)) filtered.add(id);
        }
        return filtered;
      });
    } catch (cause) {
      if (generationRef.current !== gen || controller.signal.aborted) return;
      setError(cause instanceof Error ? cause.message : "检测低分辨率冗余文件失败。");
    } finally {
      if (generationRef.current === gen && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [onCountsChange]);

  useEffect(() => {
    setReport(null);
    setSelectedIds(new Set());
    setConfirming(false);
    setError(null);
    setNotice(null);
    if (storageId) void fetchReport(storageId);
    return () => {
      controllerRef.current?.abort();
    };
  }, [storageId, refreshTrigger, fetchReport]);

  const allRedundant = useMemo<QualityDuplicateFileView[]>(
    () => (report ? report.groups.flatMap((group) => group.redundantFiles) : []),
    [report],
  );

  const selectedBytes = useMemo(() => {
    let total = 0;
    for (const file of allRedundant) {
      if (!selectedIds.has(file.fileId)) continue;
      total += file.sizeBytes ?? 0;
      if (includeSubtitles) {
        for (const sub of file.companionSubtitles) total += sub.sizeBytes ?? 0;
      }
    }
    return total;
  }, [allRedundant, selectedIds, includeSubtitles]);

  const toggleFile = (fileId: string) => {
    setConfirming(false);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(fileId)) next.delete(fileId);
      else next.add(fileId);
      return next;
    });
  };

  const selectAllUnprotected = () => {
    setConfirming(false);
    setSelectedIds(
      new Set(allRedundant.filter((file) => !file.protected).map((file) => file.fileId)),
    );
  };

  const clearSelection = () => {
    setConfirming(false);
    setSelectedIds(new Set());
  };

  const handleConfirmDelete = async () => {
    if (!storageId || frozen || deleting || selectedIds.size === 0) return;
    setDeleting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await deleteQualityDuplicates(storageId, {
        fileIds: [...selectedIds],
        includeCompanionSubtitles: includeSubtitles,
      });
      const subText = res.deletedSubtitleIds.length > 0 ? `及 ${res.deletedSubtitleIds.length} 个关联外挂字幕` : "";
      const failText = res.failed.length > 0 ? `；另有 ${res.failed.length} 项未删除（${res.failed[0]?.reason ?? "未知原因"}）` : "";
      setNotice(
        `已删除 ${res.deletedFileIds.length} 个低分辨率文件${subText}，释放约 ${formatBytes(res.reclaimedBytes)}${failText}。`,
      );
      setConfirming(false);
      setSelectedIds(new Set());
      onDeleted?.();
      await fetchReport(storageId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "删除所选文件失败。");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <section className={`panel ${styles.panel}`} aria-labelledby="quality-dup-title" data-testid="duplicates-panel">
      <div className={styles.header}>
        <div>
          <h2 id="quality-dup-title">画质去重（低分辨率清理）</h2>
          <p>自动检测同一部电影或同一集存在更高分辨率版本时的低画质副本；须你确认后才会从网盘删除并同步清理索引。</p>
        </div>
        {storageId && (
          <div className={styles.actions}>
            <button
              type="button"
              className="secondary-button"
              data-testid="btn-detect-duplicates"
              onClick={() => void fetchReport(storageId)}
              disabled={loading || deleting}
            >
              <RefreshCw size={14} className={loading ? styles.spin : ""} />
              重新检测
            </button>
            <button
              type="button"
              className="ghost-button"
              data-testid="btn-select-unprotected-duplicates"
              onClick={selectAllUnprotected}
              disabled={loading || deleting || allRedundant.length === 0}
            >
              全选非保护项
            </button>
            <button
              type="button"
              className="ghost-button"
              onClick={clearSelection}
              disabled={loading || deleting || selectedIds.size === 0}
            >
              取消全选
            </button>
            <button
              type="button"
              className="primary-button"
              data-testid="btn-delete-duplicates"
              onClick={() => setConfirming(true)}
              disabled={frozen || loading || deleting || selectedIds.size === 0}
            >
              <Trash2 size={14} />
              删除所选（{selectedIds.size}）
            </button>
          </div>
        )}
      </div>

      {frozen && storageId && (
        <div className={styles.notice}>该网盘连接已冻结，仅可浏览检测结果，无法删除文件。</div>
      )}

      {!storageId ? (
        <div className={styles.empty}>请先选择网盘连接。</div>
      ) : (
        <>
          {report && report.summary.redundantFileCount > 0 && (
            <div className={styles.toolbar}>
              <div className={styles.summary}>
                <span className={styles.summaryBadge}>共 {report.summary.groupCount} 组</span>
                <span>可清理 {report.summary.redundantFileCount} 个低分辨率文件</span>
                {report.summary.protectedFileCount > 0 && (
                  <span className={styles.protectedBadge}>
                    <ShieldAlert size={13} />
                    其中 {report.summary.protectedFileCount} 个命中 PT / 特效字幕保护
                  </span>
                )}
                <span>预计可释放约 {formatBytes(report.summary.reclaimableBytes)}</span>
              </div>
              <label className={styles.subtitleToggle}>
                <input
                  type="checkbox"
                  checked={includeSubtitles}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setIncludeSubtitles(checked);
                    writeStoredIncludeSubtitles(checked);
                  }}
                />
                同时删除对应低画质外挂字幕
              </label>
            </div>
          )}

          {confirming && selectedIds.size > 0 && (
            <div className={styles.confirmBar} role="alert" data-testid="duplicates-confirm-bar">
              <span>
                <AlertTriangle size={14} style={{ verticalAlign: "middle", marginRight: 6 }} />
                确认从网盘永久删除选中的 <strong>{selectedIds.size}</strong> 个低分辨率文件（预计释放约 {formatBytes(selectedBytes)}）？此操作将同步清理媒体库索引。
              </span>
              <div className={styles.actions}>
                <button
                  type="button"
                  className="ghost-button"
                  onClick={() => setConfirming(false)}
                  disabled={deleting}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="primary-button"
                  data-testid="btn-confirm-delete-duplicates"
                  onClick={() => void handleConfirmDelete()}
                  disabled={deleting}
                >
                  {deleting ? <LoaderCircle size={14} className={styles.spin} /> : <Trash2 size={14} />}
                  {deleting ? "删除中…" : "确认删除"}
                </button>
              </div>
            </div>
          )}

          {error && (
            <div className={styles.error} role="alert">
              <AlertTriangle size={16} />
              <span>{error}</span>
            </div>
          )}

          {notice && (
            <div className={styles.notice} role="status">{notice}</div>
          )}

          {loading && !report ? (
            <div className={styles.loading}>
              <LoaderCircle size={18} className={styles.spin} />
              正在扫描已有库画质副本…
            </div>
          ) : !report || report.groups.length === 0 ? (
            <div className={styles.empty}>
              <CheckCircle2 size={18} />
              当前网盘没有检测到可清理的低分辨率重复文件。
            </div>
          ) : (
            <div className={styles.groupList}>
              {report.groups.map((group) => (
                <article key={group.groupKey} className={styles.groupCard}>
                  <div className={styles.groupHeader}>
                    <div className={styles.groupTitle}>
                      <span>{group.title}{group.year ? ` (${group.year})` : ""}</span>
                      <span className={styles.episodeTag}>
                        {group.mediaType === "movie" ? "电影" : group.episodeCode ?? `S${String(group.seasonNumber ?? 1).padStart(2, "0")}`}
                      </span>
                    </div>
                    <span className={styles.summaryBadge}>
                      保留 {group.bestResolution} · 可删 {group.redundantFiles.length} 项
                    </span>
                  </div>

                  {group.bestFiles.map((best) => (
                    <div key={best.fileId} className={`${styles.fileRow} ${styles.bestRow}`}>
                      <div className={styles.fileBody}>
                        <div className={styles.fileTopLine}>
                          <span className={styles.keepLabel}>保留</span>
                          <span className={styles.resBadge}>{best.resolution}</span>
                          <span className={styles.fileName}>{best.name}</span>
                        </div>
                        <div className={styles.fileMeta}>
                          {formatBytes(best.sizeBytes)} · {best.path}
                        </div>
                      </div>
                    </div>
                  ))}

                  {group.redundantFiles.map((file) => {
                    const checked = selectedIds.has(file.fileId);
                    return (
                      <label key={file.fileId} className={`${styles.fileRow} ${styles.redundantRow}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleFile(file.fileId)}
                          disabled={frozen || deleting}
                        />
                        <div className={styles.fileBody}>
                          <div className={styles.fileTopLine}>
                            <span className={styles.resBadge}>{file.resolution}</span>
                            <span className={styles.fileName}>{file.name}</span>
                            {file.protected && (
                              <span className={styles.protectedBadge}>
                                <ShieldAlert size={12} />
                                {file.protectionReasons.join(" · ")}
                              </span>
                            )}
                          </div>
                          <div className={styles.fileMeta}>
                            {formatBytes(file.sizeBytes)}
                            {file.companionSubtitles.length > 0 ? ` · 含 ${file.companionSubtitles.length} 个外挂字幕` : ""}
                            {" · "}
                            {file.path}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </article>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
