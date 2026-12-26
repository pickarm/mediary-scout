"use client";

import { useState, useTransition } from "react";
import { Check, LoaderCircle } from "lucide-react";
import { saveProtectedSiteConfigAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";

export interface ProtectedSiteFormProps {
  site: "seedhub" | "hdhaven" | "dian115" | "pianku" | "woniu";
  label: string;
  initialEnabled: boolean;
  initialBaseUrl: string;
  defaultBaseUrl: string;
  initialUsername?: string;
  initialEmail?: string;
  passwordSet?: boolean;
  initialMagnetEnabled?: boolean;
  initialResultLimit: number;
  initialTimeoutSeconds: number;
}

export function ProtectedSiteConfigForm({
  site,
  label,
  initialEnabled,
  initialBaseUrl,
  defaultBaseUrl,
  initialUsername = "",
  initialEmail = "",
  passwordSet = false,
  initialMagnetEnabled = false,
  initialResultLimit,
  initialTimeoutSeconds,
}: ProtectedSiteFormProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl || defaultBaseUrl);
  const [username, setUsername] = useState(initialUsername);
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState("");
  const [hasPassword, setHasPassword] = useState(passwordSet);
  const [magnetEnabled, setMagnetEnabled] = useState(initialMagnetEnabled);
  const [resultLimit, setResultLimit] = useState(String(initialResultLimit));
  const [timeoutSeconds, setTimeoutSeconds] = useState(String(initialTimeoutSeconds));
  const [notice, setNotice] = useState<string | null>(null);

  const needsUsername = site === "hdhaven" || site === "woniu";
  const needsEmail = site === "dian115";
  const needsPassword = needsUsername || needsEmail;

  const handleSave = () => {
    const parsedLimit = Number(resultLimit);
    const parsedTimeout = Number(timeoutSeconds);
    startTransition(async () => {
      setNotice(null);
      const hadNewPassword = Boolean(password.trim());
      const r = await runAction(
        () =>
          saveProtectedSiteConfigAction({
            site,
            enabled,
            baseUrl: baseUrl.trim() || defaultBaseUrl,
            ...(needsUsername ? { username: username.trim() } : {}),
            ...(needsEmail ? { email: email.trim() } : {}),
            ...(needsPassword && hadNewPassword ? { password: password.trim() } : {}),
            ...(site === "hdhaven" ? { magnetEnabled } : {}),
            resultLimit: Number.isFinite(parsedLimit) ? Math.max(1, Math.min(80, Math.trunc(parsedLimit))) : 10,
            timeoutSeconds: Number.isFinite(parsedTimeout) ? Math.max(10, Math.min(120, Math.trunc(parsedTimeout))) : 45,
          }),
        (msg) => setNotice(`❌ ${msg}`),
      );
      if (!r.ok) return;
      if (r.value.success) {
        if (hadNewPassword) setHasPassword(true);
        setPassword("");
        setNotice(`✅ ${label}配置已保存`);
        router.refresh();
      } else {
        setNotice(`❌ ${r.value.message ?? "保存失败"}`);
      }
    });
  };

  return (
    <div className="push-form">
      <label className="service-toggle">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          disabled={isPending}
        />
        启用 {label}
      </label>

      <div className="push-field">
        <label className="push-label" htmlFor={`${site}-base-url`}>
          站点地址
        </label>
        <input
          id={`${site}-base-url`}
          type="text"
          className="setting-control"
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          placeholder={defaultBaseUrl}
          disabled={isPending}
        />
      </div>

      {needsUsername ? (
        <div className="push-field">
          <label className="push-label" htmlFor={`${site}-username`}>
            登录用户名
          </label>
          <input
            id={`${site}-username`}
            type="text"
            className="setting-control"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            disabled={isPending}
          />
        </div>
      ) : null}

      {needsEmail ? (
        <div className="push-field">
          <label className="push-label" htmlFor={`${site}-email`}>
            登录邮箱
          </label>
          <input
            id={`${site}-email`}
            type="email"
            className="setting-control"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={isPending}
          />
        </div>
      ) : null}

      {needsPassword ? (
        <div className="push-field">
          <label className="push-label" htmlFor={`${site}-password`}>
            登录密码 {hasPassword ? "（已保存，留空不修改）" : ""}
          </label>
          <input
            id={`${site}-password`}
            type="password"
            className="setting-control"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={hasPassword ? "已保存，留空保持原密码" : "填入站点密码"}
            disabled={isPending}
          />
        </div>
      ) : null}

      {site === "hdhaven" ? (
        <label className="service-toggle">
          <input
            type="checkbox"
            checked={magnetEnabled}
            onChange={(e) => setMagnetEnabled(e.target.checked)}
            disabled={isPending}
          />
          同时检索 HDHaven 原生磁力资源
        </label>
      ) : null}

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
        <div className="push-field">
          <label className="push-label" htmlFor={`${site}-limit`}>
            单次候选上限
          </label>
          <input
            id={`${site}-limit`}
            type="number"
            min={1}
            max={site === "seedhub" || site === "pianku" ? 80 : 20}
            className="setting-control"
            value={resultLimit}
            onChange={(e) => setResultLimit(e.target.value)}
            disabled={isPending}
          />
        </div>
        <div className="push-field">
          <label className="push-label" htmlFor={`${site}-timeout`}>
            请求超时（秒）
          </label>
          <input
            id={`${site}-timeout`}
            type="number"
            min={10}
            max={120}
            className="setting-control"
            value={timeoutSeconds}
            onChange={(e) => setTimeoutSeconds(e.target.value)}
            disabled={isPending}
          />
        </div>
      </div>

      <div className="service-actions">
        <button
          type="button"
          className="primary-button"
          disabled={isPending}
          onClick={handleSave}
        >
          {isPending ? <LoaderCircle size={14} className="spin" aria-hidden /> : <Check size={14} aria-hidden />}
          保存 {label} 配置
        </button>
      </div>

      {notice ? (
        <p className="panel-note" style={{ marginTop: 8 }}>
          {notice}
        </p>
      ) : null}
    </div>
  );
}
