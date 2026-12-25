"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Check, LoaderCircle, Trash2 } from "lucide-react";
import { clearNullbrConfigAction, saveNullbrConfigAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";

export interface NullbrConfigFormProps {
  appIdSet: boolean;
  apiKeySet: boolean;
  initialBaseUrl: string;
}

/**
 * Nullbr 资源检索配置表单：App ID、API Key 与可选自建 Base URL。
 * 敏感凭证不在界面回显明文，保存成功后清空敏感输入框并刷新服务端状态。
 */
export function NullbrConfigForm({ appIdSet, apiKeySet, initialBaseUrl }: NullbrConfigFormProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [appId, setAppId] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl);
  const [hasAppId, setHasAppId] = useState(appIdSet);
  const [hasApiKey, setHasApiKey] = useState(apiKeySet);
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    setHasAppId(appIdSet);
  }, [appIdSet]);

  useEffect(() => {
    setHasApiKey(apiKeySet);
  }, [apiKeySet]);

  useEffect(() => {
    setBaseUrl(initialBaseUrl);
  }, [initialBaseUrl]);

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

  const handleSave = () => {
    startTransition(async () => {
      const r = await runAction(
        () => saveNullbrConfigAction({ appId, apiKey, baseUrl }),
        (msg) => showResult(`❌ ${msg}`),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.success) {
        if (appId.trim()) setHasAppId(true);
        if (apiKey.trim()) setHasApiKey(true);
        setAppId("");
        setApiKey("");
        showResult(`✅ ${res.message ?? "保存成功"}`);
        router.refresh();
      } else {
        showResult(`❌ ${res.message ?? "保存失败"}`);
      }
    });
  };

  const handleClear = () => {
    startTransition(async () => {
      const r = await runAction(
        () => clearNullbrConfigAction(),
        (msg) => showResult(`❌ ${msg}`),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.success) {
        setAppId("");
        setApiKey("");
        setBaseUrl("");
        setHasAppId(false);
        setHasApiKey(false);
        showResult(`✅ ${res.message ?? "已清除 Nullbr 配置"}`, 3500);
        router.refresh();
      } else {
        showResult(`❌ ${res.message ?? "清除失败"}`);
      }
    });
  };

  const canClear = hasAppId || hasApiKey || Boolean(baseUrl.trim());

  return (
    <div className="push-form">
      <div className="push-field">
        <label className="push-label" htmlFor="nullbr-app-id">
          App ID
        </label>
        <input
          id="nullbr-app-id"
          type="password"
          className="setting-control"
          value={appId}
          onChange={(event) => setAppId(event.target.value)}
          placeholder={hasAppId ? "已设置（留空保留原值，填入可替换）" : "粘贴 Nullbr App ID"}
          aria-label="Nullbr App ID"
          autoComplete="off"
          disabled={isPending}
        />
      </div>

      <div className="push-field">
        <label className="push-label" htmlFor="nullbr-api-key">
          API Key
        </label>
        <input
          id="nullbr-api-key"
          type="password"
          className="setting-control"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder={hasApiKey ? "已设置（留空保留原值，填入可替换）" : "粘贴 Nullbr API Key"}
          aria-label="Nullbr API Key"
          autoComplete="off"
          disabled={isPending}
        />
      </div>

      <div className="push-field">
        <label className="push-label" htmlFor="nullbr-base-url">
          服务地址（可选，留空使用官方默认地址）
        </label>
        <input
          id="nullbr-base-url"
          type="text"
          className="setting-control"
          value={baseUrl}
          onChange={(event) => setBaseUrl(event.target.value)}
          placeholder="https://api.nullbr.eu.org"
          aria-label="Nullbr Base URL"
          disabled={isPending}
        />
      </div>

      <div className="service-actions">
        <button type="button" className="primary-button" onClick={handleSave} disabled={isPending}>
          {isPending ? <LoaderCircle size={14} className="spin" aria-hidden /> : <Check size={14} aria-hidden />}
          保存
        </button>
        {canClear ? (
          <button type="button" className="secondary-button" onClick={handleClear} disabled={isPending}>
            <Trash2 size={14} aria-hidden />
            清除
          </button>
        ) : null}
        {result ? <span className="panel-note">{result}</span> : null}
      </div>
    </div>
  );
}
