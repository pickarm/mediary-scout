"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Check, LoaderCircle, Trash2 } from "lucide-react";
import { clearJuyingConfigAction, saveJuyingConfigAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";

export interface JuyingConfigFormProps {
  initialEnabled: boolean;
  initialBaseUrl: string;
  initialUsername: string;
  passwordSet: boolean;
}

/**
 * 聚影（JuYing）社区资源配置表单：
 * 维护启用开关、站点服务地址、登录用户名与密码（密码框不在界面回显明文，保存后清敏）。
 */
export function JuyingConfigForm({
  initialEnabled,
  initialBaseUrl,
  initialUsername,
  passwordSet,
}: JuyingConfigFormProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl);
  const [username, setUsername] = useState(initialUsername);
  const [password, setPassword] = useState("");
  const [hasPassword, setHasPassword] = useState(passwordSet);
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    setEnabled(initialEnabled);
  }, [initialEnabled]);

  useEffect(() => {
    setBaseUrl(initialBaseUrl);
  }, [initialBaseUrl]);

  useEffect(() => {
    setUsername(initialUsername);
  }, [initialUsername]);

  useEffect(() => {
    setHasPassword(passwordSet);
  }, [passwordSet]);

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
    const trimmedBaseUrl = baseUrl.trim();
    const trimmedUsername = username.trim();
    const hadNewPassword = Boolean(password.trim());

    startTransition(async () => {
      const r = await runAction(
        () =>
          saveJuyingConfigAction({
            enabled,
            baseUrl: trimmedBaseUrl,
            username: trimmedUsername,
            password,
          }),
        (msg) => showResult(`❌ ${msg}`),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.success) {
        setBaseUrl(trimmedBaseUrl);
        setUsername(trimmedUsername);
        if (hadNewPassword) setHasPassword(true);
        setPassword("");
        showResult(`✅ ${res.message ?? "聚影配置已保存"}`);
        router.refresh();
      } else {
        showResult(`❌ ${res.message ?? "保存失败"}`);
      }
    });
  };

  const handleClear = () => {
    startTransition(async () => {
      const r = await runAction(
        () => clearJuyingConfigAction(),
        (msg) => showResult(`❌ ${msg}`),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.success) {
        setEnabled(false);
        setBaseUrl("");
        setUsername("");
        setPassword("");
        setHasPassword(false);
        showResult(`✅ ${res.message ?? "已清除聚影配置"}`, 3500);
        router.refresh();
      } else {
        showResult(`❌ ${res.message ?? "清除失败"}`);
      }
    });
  };

  const canClear = enabled || Boolean(baseUrl.trim()) || Boolean(username.trim()) || hasPassword;

  return (
    <div className="push-form">
      <label className="service-toggle">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
          disabled={isPending}
          aria-label="启用聚影资源搜索源"
        />
        启用聚影（JuYing）资源搜索源
      </label>

      <div className="push-field">
        <label className="push-label" htmlFor="juying-base-url">
          聚影服务地址
        </label>
        <input
          id="juying-base-url"
          type="text"
          className="setting-control"
          value={baseUrl}
          onChange={(event) => setBaseUrl(event.target.value)}
          placeholder="https://..."
          aria-label="聚影服务地址"
          disabled={isPending}
        />
      </div>

      <div className="push-field">
        <label className="push-label" htmlFor="juying-username">
          用户名
        </label>
        <input
          id="juying-username"
          type="text"
          className="setting-control"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          placeholder="填写聚影登录用户名"
          aria-label="聚影用户名"
          autoComplete="off"
          disabled={isPending}
        />
      </div>

      <div className="push-field">
        <label className="push-label" htmlFor="juying-password">
          密码
        </label>
        <input
          id="juying-password"
          type="password"
          className="setting-control"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          placeholder={
            hasPassword
              ? "已设置（留空保留原值，填入可替换）"
              : "输入聚影登录密码"
          }
          aria-label="聚影密码"
          autoComplete="off"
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
