"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Check, ExternalLink, KeyRound, LoaderCircle, Trash2 } from "lucide-react";
import {
  DEFAULT_HDHIVE_BASE_URL,
  type HdhiveAuthMode,
} from "@media-track/workflow/community-config";
import {
  clearHdhiveConfigAction,
  clearHdhiveTokensAction,
  saveHdhiveConfigAction,
} from "../app/actions";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";

export interface HdhiveConfigFormProps {
  initialEnabled: boolean;
  initialAuthMode: "own_openapi" | "oauth_broker" | "manual_token";
  initialBaseUrl: string;
  initialClientId: string;
  clientSecretSet: boolean;
  apiKeySet: boolean;
  initialOauthBrokerUrl: string;
  oauthBrokerSecretSet: boolean;
  accessTokenSet: boolean;
  refreshTokenSet: boolean;
  tokenExpiresAt: string | null;
  oauthCallbackStatus?: string | null;
}

interface AuthModeOption {
  mode: HdhiveAuthMode;
  label: string;
  hint: string;
}

const DEFAULT_AUTH_MODE_OPTION: AuthModeOption = {
  mode: "own_openapi",
  label: "自有 OpenAPI 应用",
  hint: "使用你在 HDHive 控制台申请的 Client ID、Client Secret 与 X-API-Key 直连授权。",
};

const AUTH_MODE_OPTIONS: ReadonlyArray<AuthModeOption> = [
  DEFAULT_AUTH_MODE_OPTION,
  {
    mode: "oauth_broker",
    label: "自定义 OAuth Broker 中转",
    hint: "通过自建 OAuth Broker 中转服务完成授权码换密与令牌刷新。",
  },
  {
    mode: "manual_token",
    label: "手动导入 Token",
    hint: "直接粘贴裸 JWT、Bearer Token 或含 access_token / refresh_token 的令牌 JSON。",
  },
];

function formatTokenExpiresAt(value: string | null): string {
  if (!value) {
    return "未记录过期时间";
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    return value;
  }
  const formatted = new Date(ms).toLocaleString("zh-CN", { hour12: false });
  return ms <= Date.now() ? `${formatted}（已过期）` : formatted;
}

function formatOauthCallbackMessage(status: string | null | undefined): string | null {
  const trimmed = status?.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed === "success" || trimmed === "ok") {
    return "✅ HDHive OAuth 授权登录成功，访问令牌已保存。";
  }
  if (trimmed === "error" || trimmed === "failed") {
    return "❌ HDHive OAuth 授权回调失败，请检查应用配置并重试。";
  }
  if (trimmed === "state_mismatch") {
    return "❌ HDHive OAuth 授权校验失败（state 不匹配或已过期），请重新发起授权。";
  }
  return trimmed;
}

/**
 * HDHive（影巢）OpenAPI 接入配置表单：
 * 支持三种无冲突接入模式切换（切换时仅折叠/展开对应表单区，不丢失输入草稿）、
 * OAuth 授权引导、当前会话令牌状态展示与敏感输入清敏。
 */
export function HdhiveConfigForm({
  initialEnabled,
  initialAuthMode,
  initialBaseUrl,
  initialClientId,
  clientSecretSet,
  apiKeySet,
  initialOauthBrokerUrl,
  oauthBrokerSecretSet,
  accessTokenSet,
  refreshTokenSet,
  tokenExpiresAt,
  oauthCallbackStatus,
}: HdhiveConfigFormProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();

  const [enabled, setEnabled] = useState(initialEnabled);
  const [authMode, setAuthMode] = useState<HdhiveAuthMode>(initialAuthMode);
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl);

  // 各模式独立状态保留在顶层，切换接入模式时绝不清空其他模式输入草稿
  const [clientId, setClientId] = useState(initialClientId);
  const [clientSecret, setClientSecret] = useState("");
  const [hasClientSecret, setHasClientSecret] = useState(clientSecretSet);
  const [apiKey, setApiKey] = useState("");
  const [hasApiKey, setHasApiKey] = useState(apiKeySet);

  const [oauthBrokerUrl, setOauthBrokerUrl] = useState(initialOauthBrokerUrl);
  const [oauthBrokerSecret, setOauthBrokerSecret] = useState("");
  const [hasOauthBrokerSecret, setHasOauthBrokerSecret] = useState(oauthBrokerSecretSet);

  const [manualTokenInput, setManualTokenInput] = useState("");

  const [hasAccessToken, setHasAccessToken] = useState(accessTokenSet);
  const [hasRefreshToken, setHasRefreshToken] = useState(refreshTokenSet);
  const [expiresAt, setExpiresAt] = useState<string | null>(tokenExpiresAt);
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    setEnabled(initialEnabled);
  }, [initialEnabled]);

  useEffect(() => {
    setAuthMode(initialAuthMode);
  }, [initialAuthMode]);

  useEffect(() => {
    setBaseUrl(initialBaseUrl);
  }, [initialBaseUrl]);

  useEffect(() => {
    setClientId(initialClientId);
  }, [initialClientId]);

  useEffect(() => {
    setHasClientSecret(clientSecretSet);
  }, [clientSecretSet]);

  useEffect(() => {
    setHasApiKey(apiKeySet);
  }, [apiKeySet]);

  useEffect(() => {
    setOauthBrokerUrl(initialOauthBrokerUrl);
  }, [initialOauthBrokerUrl]);

  useEffect(() => {
    setHasOauthBrokerSecret(oauthBrokerSecretSet);
  }, [oauthBrokerSecretSet]);

  useEffect(() => {
    setHasAccessToken(accessTokenSet);
  }, [accessTokenSet]);

  useEffect(() => {
    setHasRefreshToken(refreshTokenSet);
  }, [refreshTokenSet]);

  useEffect(() => {
    setExpiresAt(tokenExpiresAt);
  }, [tokenExpiresAt]);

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

  const handleSave = () => {
    const trimmedBaseUrl = baseUrl.trim();
    const trimmedClientId = clientId.trim();
    const trimmedBrokerUrl = oauthBrokerUrl.trim();
    const hadNewClientSecret = Boolean(clientSecret.trim());
    const hadNewApiKey = Boolean(apiKey.trim());
    const hadNewBrokerSecret = Boolean(oauthBrokerSecret.trim());
    const hadNewManualToken = Boolean(manualTokenInput.trim());

    startTransition(async () => {
      const r = await runAction(
        () =>
          saveHdhiveConfigAction({
            enabled,
            authMode,
            baseUrl: trimmedBaseUrl,
            clientId: trimmedClientId,
            clientSecret,
            apiKey,
            oauthBrokerUrl: trimmedBrokerUrl,
            oauthBrokerSecret,
            manualTokenInput,
          }),
        (msg) => showResult(`❌ ${msg}`),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.success) {
        if (hadNewClientSecret) setHasClientSecret(true);
        if (hadNewApiKey) setHasApiKey(true);
        if (hadNewBrokerSecret) setHasOauthBrokerSecret(true);
        if (hadNewManualToken) setHasAccessToken(true);
        setClientSecret("");
        setApiKey("");
        setOauthBrokerSecret("");
        setManualTokenInput("");
        showResult(`✅ ${res.message ?? "HDHive 配置已保存"}`);
        router.refresh();
      } else {
        showResult(`❌ ${res.message ?? "保存失败"}`);
      }
    });
  };

  const handleClearTokens = () => {
    startTransition(async () => {
      const r = await runAction(
        () => clearHdhiveTokensAction(),
        (msg) => showResult(`❌ ${msg}`),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.success) {
        setHasAccessToken(false);
        setHasRefreshToken(false);
        setExpiresAt(null);
        setManualTokenInput("");
        showResult(`✅ ${res.message ?? "已清空 HDHive 会话令牌"}`, 3500);
        router.refresh();
      } else {
        showResult(`❌ ${res.message ?? "清空令牌失败"}`);
      }
    });
  };

  const handleClearConfig = () => {
    startTransition(async () => {
      const r = await runAction(
        () => clearHdhiveConfigAction(),
        (msg) => showResult(`❌ ${msg}`),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.success) {
        setEnabled(false);
        setBaseUrl("");
        setClientId("");
        setClientSecret("");
        setHasClientSecret(false);
        setApiKey("");
        setHasApiKey(false);
        setOauthBrokerUrl("");
        setOauthBrokerSecret("");
        setHasOauthBrokerSecret(false);
        setManualTokenInput("");
        setHasAccessToken(false);
        setHasRefreshToken(false);
        setExpiresAt(null);
        showResult(`✅ ${res.message ?? "已清除全部 HDHive 配置"}`, 3500);
        router.refresh();
      } else {
        showResult(`❌ ${res.message ?? "清除失败"}`);
      }
    });
  };

  const activeModeOption =
    AUTH_MODE_OPTIONS.find((item) => item.mode === authMode) ?? DEFAULT_AUTH_MODE_OPTION;
  const callbackNotice = formatOauthCallbackMessage(oauthCallbackStatus);
  const canClearTokens = hasAccessToken || hasRefreshToken;
  const canClearAll =
    enabled ||
    Boolean(baseUrl.trim()) ||
    Boolean(clientId.trim()) ||
    hasClientSecret ||
    hasApiKey ||
    Boolean(oauthBrokerUrl.trim()) ||
    hasOauthBrokerSecret ||
    canClearTokens;

  return (
    <div className="push-form">
      <label className="service-toggle">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
          disabled={isPending}
          aria-label="启用 HDHive 影巢资源搜索源"
        />
        启用 HDHive 影巢资源搜索源
      </label>

      <div className="push-field">
        <span className="push-label">当前授权状态</span>
        <div className="service-actions" style={{ marginTop: 0, gap: 8 }}>
          <span className={`service-pill ${hasAccessToken ? "is-on" : "is-off"}`}>
            {hasAccessToken ? "AccessToken 已持有" : "AccessToken 未持有"}
          </span>
          <span className={`service-pill ${hasRefreshToken ? "is-on" : "is-off"}`}>
            {hasRefreshToken ? "RefreshToken 已持有" : "RefreshToken 未持有"}
          </span>
          <span className="panel-note">过期时间：{formatTokenExpiresAt(expiresAt)}</span>
        </div>
        {callbackNotice ? (
          <p className="panel-note" role="status">
            {callbackNotice}
          </p>
        ) : null}
      </div>

      <div className="push-field">
        <span className="push-label">接入模式（三种模式互不冲突，切换仅折叠对应参数区）</span>
        <div className="selection-pref-presets" role="group" aria-label="HDHive 接入模式">
          {AUTH_MODE_OPTIONS.map((item) => {
            const active = authMode === item.mode;
            return (
              <button
                key={item.mode}
                type="button"
                className={`selection-pref-chip${active ? " is-active" : ""}`}
                onClick={() => setAuthMode(item.mode)}
                disabled={isPending}
                aria-pressed={active}
              >
                {item.label}
              </button>
            );
          })}
        </div>
        <p className="panel-note">{activeModeOption.hint}</p>
      </div>

      <div className="push-field">
        <label className="push-label" htmlFor="hdhive-base-url">
          HDHive 服务地址（留空默认 {DEFAULT_HDHIVE_BASE_URL}）
        </label>
        <input
          id="hdhive-base-url"
          type="text"
          className="setting-control"
          value={baseUrl}
          onChange={(event) => setBaseUrl(event.target.value)}
          placeholder={DEFAULT_HDHIVE_BASE_URL}
          aria-label="HDHive 服务地址"
          disabled={isPending}
        />
      </div>

      <div hidden={authMode !== "own_openapi"} className="push-form" style={{ gap: 14 }}>
        <div className="push-field">
          <label className="push-label" htmlFor="hdhive-client-id">
            Client ID
          </label>
          <input
            id="hdhive-client-id"
            type="text"
            className="setting-control"
            value={clientId}
            onChange={(event) => setClientId(event.target.value)}
            placeholder="填写 HDHive OpenAPI Client ID"
            aria-label="HDHive Client ID"
            autoComplete="off"
            disabled={isPending}
          />
        </div>

        <div className="push-field">
          <label className="push-label" htmlFor="hdhive-client-secret">
            Client Secret（可选，按应用配置填写）
          </label>
          <input
            id="hdhive-client-secret"
            type="password"
            className="setting-control"
            value={clientSecret}
            onChange={(event) => setClientSecret(event.target.value)}
            placeholder={
              hasClientSecret
                ? "已设置（留空保留原值，填入可替换）"
                : "填写 HDHive Client Secret"
            }
            aria-label="HDHive Client Secret"
            autoComplete="off"
            disabled={isPending}
          />
        </div>

        <div className="push-field">
          <label className="push-label" htmlFor="hdhive-api-key">
            X-API-Key
          </label>
          <input
            id="hdhive-api-key"
            type="password"
            className="setting-control"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            placeholder={
              hasApiKey
                ? "已设置（留空保留原值，填入可替换）"
                : "粘贴 HDHive OpenAPI X-API-Key"
            }
            aria-label="HDHive X-API-Key"
            autoComplete="off"
            disabled={isPending}
          />
        </div>
      </div>

      <div hidden={authMode !== "oauth_broker"} className="push-form" style={{ gap: 14 }}>
        <div className="push-field">
          <label className="push-label" htmlFor="hdhive-oauth-broker-url">
            OAuth Broker 中转地址
          </label>
          <input
            id="hdhive-oauth-broker-url"
            type="text"
            className="setting-control"
            value={oauthBrokerUrl}
            onChange={(event) => setOauthBrokerUrl(event.target.value)}
            placeholder="https://broker.example.com"
            aria-label="HDHive OAuth Broker 地址"
            disabled={isPending}
          />
        </div>

        <div className="push-field">
          <label className="push-label" htmlFor="hdhive-oauth-broker-secret">
            OAuth Broker 密钥（可选，请求头 X-Broker-Secret）
          </label>
          <input
            id="hdhive-oauth-broker-secret"
            type="password"
            className="setting-control"
            value={oauthBrokerSecret}
            onChange={(event) => setOauthBrokerSecret(event.target.value)}
            placeholder={
              hasOauthBrokerSecret
                ? "已设置（留空保留原值，填入可替换）"
                : "填写 Broker 密钥（无鉴权可留空）"
            }
            aria-label="HDHive OAuth Broker 密钥"
            autoComplete="off"
            disabled={isPending}
          />
        </div>

        <div className="push-field">
          <label className="push-label" htmlFor="hdhive-broker-client-id">
            Client ID（可选，中转服务需要时填写）
          </label>
          <input
            id="hdhive-broker-client-id"
            type="text"
            className="setting-control"
            value={clientId}
            onChange={(event) => setClientId(event.target.value)}
            placeholder="可选填，透传给 OAuth Broker"
            aria-label="OAuth Broker Client ID"
            autoComplete="off"
            disabled={isPending}
          />
        </div>
      </div>

      <div hidden={authMode !== "manual_token"} className="push-form" style={{ gap: 14 }}>
        <div className="push-field">
          <label className="push-label" htmlFor="hdhive-manual-token">
            手动导入 Token（支持裸 JWT、Bearer Token 或令牌 JSON）
          </label>
          <input
            id="hdhive-manual-token"
            type="password"
            className="setting-control"
            value={manualTokenInput}
            onChange={(event) => setManualTokenInput(event.target.value)}
            placeholder={
              hasAccessToken
                ? "已持有令牌（留空保留原值，粘贴新 Token 可覆盖）"
                : "粘贴 Bearer Token 或包含 access_token 的 JSON"
            }
            aria-label="HDHive 手动 Token"
            autoComplete="off"
            disabled={isPending}
          />
        </div>
      </div>

      {authMode === "own_openapi" || authMode === "oauth_broker" ? (
        <div className="push-field">
          <div className="service-actions" style={{ marginTop: 0 }}>
            <a
              href="/api/community/hdhive/oauth/start"
              className="secondary-button"
              aria-disabled={isPending}
            >
              <ExternalLink size={14} aria-hidden />
              前往 HDHive 授权登录
            </a>
            <span className="panel-note">请先点击「保存」固化上方配置，再点击授权登录</span>
          </div>
        </div>
      ) : null}

      <div className="service-actions">
        <button type="button" className="primary-button" onClick={handleSave} disabled={isPending}>
          {isPending ? <LoaderCircle size={14} className="spin" aria-hidden /> : <Check size={14} aria-hidden />}
          保存
        </button>
        {canClearTokens ? (
          <button
            type="button"
            className="secondary-button"
            onClick={handleClearTokens}
            disabled={isPending}
          >
            <KeyRound size={14} aria-hidden />
            清空令牌
          </button>
        ) : null}
        {canClearAll ? (
          <button
            type="button"
            className="secondary-button"
            onClick={handleClearConfig}
            disabled={isPending}
          >
            <Trash2 size={14} aria-hidden />
            清除配置
          </button>
        ) : null}
        {result ? <span className="panel-note">{result}</span> : null}
      </div>
    </div>
  );
}
