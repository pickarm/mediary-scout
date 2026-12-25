"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Check, LoaderCircle, RotateCcw } from "lucide-react";
import {
  DEFAULT_TRANSFER_EXCLUDE_KEYWORDS,
  DEFAULT_TRANSFER_FILE_FILTER_CONFIG,
  normalizeTransferFileFilterConfig,
  type TransferFileFilterConfig,
} from "@media-track/workflow/transfer-filter";
import { saveTransferFileFilterAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";

export interface TransferFilterFormProps {
  initialConfig: TransferFileFilterConfig;
}

/**
 * 转存文件硬过滤规则表单：控制电影/剧集单集体积上下限及文件名排除词。
 */
export function TransferFilterForm({ initialConfig }: TransferFilterFormProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [movieMinSizeMb, setMovieMinSizeMb] = useState(String(initialConfig.movieMinSizeMb));
  const [episodeMinSizeMb, setEpisodeMinSizeMb] = useState(String(initialConfig.episodeMinSizeMb));
  const [episodeMaxSizeMb, setEpisodeMaxSizeMb] = useState(String(initialConfig.episodeMaxSizeMb));
  const [excludeKeywordsText, setExcludeKeywordsText] = useState(
    initialConfig.excludeKeywords.join(", "),
  );
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    setMovieMinSizeMb(String(initialConfig.movieMinSizeMb));
    setEpisodeMinSizeMb(String(initialConfig.episodeMinSizeMb));
    setEpisodeMaxSizeMb(String(initialConfig.episodeMaxSizeMb));
    setExcludeKeywordsText(initialConfig.excludeKeywords.join(", "));
  }, [initialConfig]);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);
  const showResult = useCallback(
    (message: string, durationMs = 4000) => {
      clearTimer();
      setResult(message);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setResult(null);
      }, durationMs);
    },
    [clearTimer],
  );
  useEffect(() => clearTimer, [clearTimer]);

  const handleResetKeywords = () => {
    setExcludeKeywordsText(DEFAULT_TRANSFER_EXCLUDE_KEYWORDS.join(", "));
    setResult(null);
  };

  const handleSave = () => {
    const normalized = normalizeTransferFileFilterConfig({
      movieMinSizeMb,
      episodeMinSizeMb,
      episodeMaxSizeMb,
      excludeKeywords: excludeKeywordsText.split(/[\r\n,，]+/),
    });

    startTransition(async () => {
      const r = await runAction(
        () => saveTransferFileFilterAction(normalized),
        (msg) => showResult(`❌ ${msg}`),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.success) {
        setMovieMinSizeMb(String(normalized.movieMinSizeMb));
        setEpisodeMinSizeMb(String(normalized.episodeMinSizeMb));
        setEpisodeMaxSizeMb(String(normalized.episodeMaxSizeMb));
        setExcludeKeywordsText(normalized.excludeKeywords.join(", "));
        showResult(`✅ ${res.message ?? "转存过滤规则已保存"}`);
        router.refresh();
      } else {
        showResult(`❌ ${res.message ?? "保存失败"}`);
      }
    });
  };

  return (
    <div className="push-form">
      <div className="push-field">
        <label className="push-label" htmlFor="transfer-filter-movie-min">
          电影最小体积（MB，默认 {DEFAULT_TRANSFER_FILE_FILTER_CONFIG.movieMinSizeMb}，0 表示不限）
        </label>
        <input
          id="transfer-filter-movie-min"
          type="number"
          min={0}
          step={1}
          className="setting-control"
          value={movieMinSizeMb}
          onChange={(event) => setMovieMinSizeMb(event.target.value)}
          aria-label="电影最小体积（MB）"
          disabled={isPending}
        />
      </div>

      <div className="push-field">
        <label className="push-label" htmlFor="transfer-filter-episode-min">
          剧集 / 动漫单集最小体积（MB，默认 {DEFAULT_TRANSFER_FILE_FILTER_CONFIG.episodeMinSizeMb}，0 表示不限）
        </label>
        <input
          id="transfer-filter-episode-min"
          type="number"
          min={0}
          step={1}
          className="setting-control"
          value={episodeMinSizeMb}
          onChange={(event) => setEpisodeMinSizeMb(event.target.value)}
          aria-label="剧集单集最小体积（MB）"
          disabled={isPending}
        />
      </div>

      <div className="push-field">
        <label className="push-label" htmlFor="transfer-filter-episode-max">
          剧集 / 动漫单集最大体积（MB，默认 {DEFAULT_TRANSFER_FILE_FILTER_CONFIG.episodeMaxSizeMb}，0 表示不限）
        </label>
        <input
          id="transfer-filter-episode-max"
          type="number"
          min={0}
          step={1}
          className="setting-control"
          value={episodeMaxSizeMb}
          onChange={(event) => setEpisodeMaxSizeMb(event.target.value)}
          aria-label="剧集单集最大体积（MB）"
          disabled={isPending}
        />
      </div>

      <div className="push-field">
        <div className="service-actions" style={{ justifyContent: "space-between", marginTop: 0 }}>
          <label className="push-label" htmlFor="transfer-filter-exclude-keywords">
            文件名排除词（大小写不敏感，支持英文逗号、中文逗号或换行分隔）
          </label>
          <button
            type="button"
            className="selection-pref-reset"
            onClick={handleResetKeywords}
            disabled={isPending}
          >
            <RotateCcw size={12} aria-hidden />
            恢复默认排除词
          </button>
        </div>
        <textarea
          id="transfer-filter-exclude-keywords"
          rows={3}
          className="setting-textarea"
          value={excludeKeywordsText}
          onChange={(event) => setExcludeKeywordsText(event.target.value)}
          placeholder={DEFAULT_TRANSFER_EXCLUDE_KEYWORDS.join(", ")}
          aria-label="文件名排除词"
          disabled={isPending}
        />
      </div>

      <div className="service-actions">
        <button type="button" className="primary-button" onClick={handleSave} disabled={isPending}>
          {isPending ? <LoaderCircle size={14} className="spin" aria-hidden /> : <Check size={14} aria-hidden />}
          保存
        </button>
        {result ? <span className="panel-note">{result}</span> : null}
      </div>
    </div>
  );
}
