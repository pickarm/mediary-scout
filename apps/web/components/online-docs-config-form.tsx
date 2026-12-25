"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Check, LoaderCircle, Plus, Trash2 } from "lucide-react";
import { saveOnlineDocsConfigAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";

export type OnlineDocDriveProvider = "pan115" | "quark" | "uc" | "guangya" | "tianyi" | "pan123";

export interface OnlineDocSourceFormItem {
  id: string;
  label: string;
  providerType: "qq_doc" | "kdocs";
  url: string;
  enabled: boolean;
  driveProviders: OnlineDocDriveProvider[];
}

export interface OnlineDocsConfigFormProps {
  initialSources: OnlineDocSourceFormItem[];
}

const DRIVE_PROVIDER_OPTIONS: ReadonlyArray<{ value: OnlineDocDriveProvider; label: string }> = [
  { value: "pan115", label: "115网盘" },
  { value: "quark", label: "夸克网盘" },
  { value: "uc", label: "UC网盘" },
  { value: "guangya", label: "光鸭云盘" },
  { value: "tianyi", label: "天翼云盘" },
  { value: "pan123", label: "123云盘" },
];

const DOC_PROVIDER_OPTIONS: ReadonlyArray<{
  value: OnlineDocSourceFormItem["providerType"];
  label: string;
  placeholder: string;
}> = [
  { value: "qq_doc", label: "腾讯文档（docs.qq.com）", placeholder: "https://docs.qq.com/sheet/..." },
  { value: "kdocs", label: "金山文档（kdocs.cn）", placeholder: "https://www.kdocs.cn/l/..." },
];

/**
 * 在线共享文档检索源配置表单（腾讯文档 / 金山文档）：
 * 支持动态增删条目、启用开关与六大网盘生效范围多选。
 */
export function OnlineDocsConfigForm({ initialSources }: OnlineDocsConfigFormProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [sources, setSources] = useState<OnlineDocSourceFormItem[]>(initialSources);
  const [result, setResult] = useState<string | null>(null);
  const seqRef = useRef(1);

  useEffect(() => {
    setSources(initialSources);
  }, [initialSources]);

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

  const handleAdd = () => {
    const seq = seqRef.current;
    seqRef.current += 1;
    setSources((prev) => [
      ...prev,
      {
        id: `doc_${Date.now()}_${seq}`,
        label: "",
        providerType: "qq_doc",
        url: "",
        enabled: true,
        driveProviders: DRIVE_PROVIDER_OPTIONS.map((item) => item.value),
      },
    ]);
  };

  const handleRemove = (id: string) => {
    setSources((prev) => prev.filter((item) => item.id !== id));
  };

  const updateItem = (id: string, patch: Partial<OnlineDocSourceFormItem>) => {
    setSources((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };

  const toggleDriveProvider = (id: string, provider: OnlineDocDriveProvider) => {
    setSources((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        const exists = item.driveProviders.includes(provider);
        const nextProviders = exists
          ? item.driveProviders.filter((p) => p !== provider)
          : [...item.driveProviders, provider];
        return { ...item, driveProviders: nextProviders };
      }),
    );
  };

  const handleSave = () => {
    const cleaned = sources.map((item) => ({
      ...item,
      label: item.label.trim(),
      url: item.url.trim(),
    }));
    startTransition(async () => {
      const r = await runAction(
        () => saveOnlineDocsConfigAction({ sources: cleaned }),
        (msg) => showResult(`❌ ${msg}`),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.success) {
        setSources(cleaned);
        showResult(`✅ ${res.message ?? "在线文档配置已保存"}`);
        router.refresh();
      } else {
        showResult(`❌ ${res.message ?? "保存失败"}`);
      }
    });
  };

  return (
    <div className="push-form">
      {sources.length === 0 ? (
        <p className="panel-note">尚未添加在线共享文档，点击下方「添加文档源」即可新增。</p>
      ) : null}

      {sources.map((item, index) => {
        const urlPlaceholder =
          DOC_PROVIDER_OPTIONS.find((opt) => opt.value === item.providerType)?.placeholder ??
          "https://docs.qq.com/sheet/...";
        return (
          <div
            key={item.id}
            className="push-form"
            style={{
              padding: "14px 16px",
              borderRadius: "var(--radius-card, 10px)",
              border: "1px solid var(--border-subtle, rgba(255, 255, 255, 0.08))",
              gap: 14,
            }}
          >
            <div className="service-actions" style={{ justifyContent: "space-between", marginTop: 0 }}>
              <label className="service-toggle">
                <input
                  type="checkbox"
                  checked={item.enabled}
                  onChange={(event) => updateItem(item.id, { enabled: event.target.checked })}
                  disabled={isPending}
                  aria-label={`启用文档源 ${item.label || index + 1}`}
                />
                <strong>文档源 #{index + 1}（启用）</strong>
              </label>
              <button
                type="button"
                className="secondary-button"
                onClick={() => handleRemove(item.id)}
                disabled={isPending}
                aria-label={`删除文档源 ${item.label || index + 1}`}
              >
                <Trash2 size={14} aria-hidden />
                删除
              </button>
            </div>

            <div className="push-field">
              <label className="push-label" htmlFor={`online-doc-label-${item.id}`}>
                文档名称（便于识别）
              </label>
              <input
                id={`online-doc-label-${item.id}`}
                type="text"
                className="setting-control"
                value={item.label}
                onChange={(event) => updateItem(item.id, { label: event.target.value })}
                placeholder="例如：4K 电影分享合集"
                disabled={isPending}
              />
            </div>

            <div className="push-field">
              <label className="push-label" htmlFor={`online-doc-type-${item.id}`}>
                文档平台
              </label>
              <select
                id={`online-doc-type-${item.id}`}
                className="setting-control"
                value={item.providerType}
                onChange={(event) =>
                  updateItem(item.id, {
                    providerType: event.target.value === "kdocs" ? "kdocs" : "qq_doc",
                  })
                }
                disabled={isPending}
              >
                {DOC_PROVIDER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="push-field">
              <label className="push-label" htmlFor={`online-doc-url-${item.id}`}>
                文档链接
              </label>
              <input
                id={`online-doc-url-${item.id}`}
                type="text"
                className="setting-control"
                value={item.url}
                onChange={(event) => updateItem(item.id, { url: event.target.value })}
                placeholder={urlPlaceholder}
                disabled={isPending}
              />
            </div>

            <div className="push-field">
              <span className="push-label">生效网盘（多选，仅在这些网盘存在该文档对应分享时参与检索）</span>
              <div className="selection-pref-presets" role="group" aria-label={`文档源 ${index + 1} 生效网盘`}>
                {DRIVE_PROVIDER_OPTIONS.map((drive) => {
                  const active = item.driveProviders.includes(drive.value);
                  return (
                    <button
                      key={drive.value}
                      type="button"
                      className={`selection-pref-chip${active ? " is-active" : ""}`}
                      aria-pressed={active}
                      onClick={() => toggleDriveProvider(item.id, drive.value)}
                      disabled={isPending}
                    >
                      {drive.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        );
      })}

      <div className="service-actions">
        <button type="button" className="secondary-button" onClick={handleAdd} disabled={isPending}>
          <Plus size={14} aria-hidden />
          添加文档源
        </button>
        <button type="button" className="primary-button" onClick={handleSave} disabled={isPending}>
          {isPending ? <LoaderCircle size={14} className="spin" aria-hidden /> : <Check size={14} aria-hidden />}
          保存
        </button>
        {result ? <span className="panel-note">{result}</span> : null}
      </div>
    </div>
  );
}
