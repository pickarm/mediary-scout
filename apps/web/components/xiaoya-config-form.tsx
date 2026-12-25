"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Check, LoaderCircle, RefreshCw } from "lucide-react";
import { saveXiaoyaConfigAction, triggerXiaoyaSyncAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";

export interface XiaoyaConfigFormProps {
  initialEnabled: boolean;
  initialBaseUrl: string;
  initialSyncIntervalHours: number;
  initialStatus: {
    lastSyncedAt: string | null;
    lastResult: "idle" | "synced" | "not_modified" | "failed";
    lastError: string | null;
    mountCount: number;
    entryCount: number;
  };
  canEdit: boolean;
}

const SYNC_RESULT_LABELS: Record<XiaoyaConfigFormProps["initialStatus"]["lastResult"], string> = {
  idle: "未同步",
  synced: "已同步",
  not_modified: "已是最新（304）",
  failed: "同步失败",
};

function formatSyncTime(value: string | null): string {
  if (!value) return "尚未同步";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString("zh-CN", { hour12: false });
}

/**
 * 小雅（AList / OpenList）全局索引配置与同步状态表单。
 * 非站主仅可查看同步状态与配置摘要，表单控件与同步按钮保持只读禁用。
 */
export function XiaoyaConfigForm({
  initialEnabled,
  initialBaseUrl,
  initialSyncIntervalHours,
  initialStatus,
  canEdit,
}: XiaoyaConfigFormProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl);
  const [syncIntervalHours, setSyncIntervalHours] = useState(String(initialSyncIntervalHours));
  const [status, setStatus] = useState(initialStatus);
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    setEnabled(initialEnabled);
  }, [initialEnabled]);

  useEffect(() => {
    setBaseUrl(initialBaseUrl);
  }, [initialBaseUrl]);

  useEffect(() => {
    setSyncIntervalHours(String(initialSyncIntervalHours));
  }, [initialSyncIntervalHours]);

  useEffect(() => {
    setStatus(initialStatus);
  }, [initialStatus]);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);
  const showResult = useCallback(
    (message: string, durationMs = 4500) => {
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

  const parsedInterval = (): number => {
    const num = Number.parseInt(syncIntervalHours, 10);
    if (!Number.isFinite(num) || num < 1) return 1;
    return Math.min(num, 168);
  };

  const handleSave = () => {
    if (!canEdit) return;
    const hours = parsedInterval();
    setSyncIntervalHours(String(hours));
    startTransition(async () => {
      const r = await runAction(
        () =>
          saveXiaoyaConfigAction({
            enabled,
            baseUrl: baseUrl.trim(),
            syncIntervalHours: hours,
          }),
        (msg) => showResult(`❌ ${msg}`),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.success) {
        showResult(`✅ ${res.message ?? "小雅索引配置已保存"}`);
        router.refresh();
      } else {
        showResult(`❌ ${res.message ?? "保存失败"}`);
      }
    });
  };

  const handleSync = () => {
    if (!canEdit) return;
    startTransition(async () => {
      const r = await runAction(
        () => triggerXiaoyaSyncAction(),
        (msg) => showResult(`❌ ${msg}`),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.success) {
        showResult(`✅ ${res.message ?? "增量同步已完成"}`);
        router.refresh();
      } else {
        showResult(`❌ ${res.message ?? "同步失败"}`);
        router.refresh();
      }
    });
  };

  const controlsDisabled = isPending || !canEdit;

  return (
    <div className="push-form">
      {!canEdit ? (
        <p className="panel-note" role="note">
          仅站主可修改或手动触发小雅全局索引同步
        </p>
      ) : null}

      <label className="service-toggle" style={canEdit ? undefined : { opacity: 0.7, cursor: "not-allowed" }}>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
          disabled={controlsDisabled}
          aria-label="启用小雅全局索引"
        />
        启用小雅全局索引搜索源
      </label>

      <div className="push-field">
        <label className="push-label" htmlFor="xiaoya-base-url">
          小雅服务地址（Base URL）
        </label>
        <input
          id="xiaoya-base-url"
          type="text"
          className="setting-control"
          value={baseUrl}
          onChange={(event) => setBaseUrl(event.target.value)}
          placeholder="https://ailg.ggbond.org"
          aria-label="小雅服务地址"
          disabled={controlsDisabled}
        />
      </div>

      <div className="push-field">
        <label className="push-label" htmlFor="xiaoya-sync-interval">
          增量同步周期（小时）
        </label>
        <input
          id="xiaoya-sync-interval"
          type="number"
          min={1}
          max={168}
          step={1}
          className="setting-control"
          value={syncIntervalHours}
          onChange={(event) => setSyncIntervalHours(event.target.value)}
          aria-label="小雅增量同步周期（小时）"
          disabled={controlsDisabled}
        />
      </div>

      <div className="push-field">
        <span className="push-label">当前索引状态</span>
        <div className="panel-note" style={{ display: "flex", flexWrap: "wrap", gap: "8px 16px" }}>
          <span>状态：{SYNC_RESULT_LABELS[status.lastResult]}</span>
          <span>上次同步：{formatSyncTime(status.lastSyncedAt)}</span>
          <span>挂载数：{status.mountCount}</span>
          <span>索引条目数：{status.entryCount}</span>
        </div>
        {status.lastError ? (
          <p className="panel-note" role="alert">
            最近异常：{status.lastError}
          </p>
        ) : null}
      </div>

      <div className="service-actions">
        <button type="button" className="primary-button" onClick={handleSave} disabled={controlsDisabled}>
          {isPending ? <LoaderCircle size={14} className="spin" aria-hidden /> : <Check size={14} aria-hidden />}
          保存
        </button>
        <button type="button" className="secondary-button" onClick={handleSync} disabled={controlsDisabled}>
          {isPending ? <LoaderCircle size={14} className="spin" aria-hidden /> : <RefreshCw size={14} aria-hidden />}
          立即增量同步
        </button>
        {result ? <span className="panel-note">{result}</span> : null}
      </div>
    </div>
  );
}
