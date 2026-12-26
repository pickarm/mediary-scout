"use client";

import { useState, useTransition } from "react";
import { Check, LoaderCircle, PlugZap } from "lucide-react";
import type {
  PageSolverMode,
  TurnstileSolverMode,
} from "@media-track/workflow/cloud-solver-config";
import { saveCloudSolverConfigAction } from "../app/actions";
import type { CloudSolverConfigView } from "../lib/cloud-solver-runtime";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";

const TURNSTILE_MODE_LABELS: Readonly<Record<TurnstileSolverMode, string>> = {
  auto: "自动探测（兼容同步 /solve 与任务 API）",
  sync_gateway: "同步 Turnstile 网关（POST /solve）",
  capsolver: "CapSolver（createTask / getTaskResult）",
  yescaptcha: "YesCaptcha（createTask / getTaskResult）",
  twocaptcha: "2Captcha（JSON v2 或 in.php）",
  manual_token: "手动预置 Cloudflare 令牌",
};

const PAGE_MODE_LABELS: Readonly<Record<PageSolverMode, string>> = {
  flaresolverr: "FlareSolverr / Byparr（POST /v1）",
  browserless: "Browserless 云浏览器（POST /content）",
  custom_http: "自定义 HTTP 云端抓取代理",
};

export function CloudSolverConfigForm({
  initialView,
}: {
  initialView: CloudSolverConfigView;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [turnstileEnabled, setTurnstileEnabled] = useState(initialView.turnstileEnabled);
  const [turnstileMode, setTurnstileMode] = useState<TurnstileSolverMode>(initialView.turnstileMode);
  const [turnstileEndpoint, setTurnstileEndpoint] = useState(initialView.turnstileEndpoint);
  const [turnstileApiKey, setTurnstileApiKey] = useState("");
  const [turnstileTaskType, setTurnstileTaskType] = useState(initialView.turnstileTaskType);
  const [manualTurnstileToken, setManualTurnstileToken] = useState("");

  const [pageSolverEnabled, setPageSolverEnabled] = useState(initialView.pageSolverEnabled);
  const [pageSolverMode, setPageSolverMode] = useState<PageSolverMode>(initialView.pageSolverMode);
  const [pageSolverEndpoint, setPageSolverEndpoint] = useState(initialView.pageSolverEndpoint);
  const [pageSolverApiKey, setPageSolverApiKey] = useState("");
  const [pageSolverProxy, setPageSolverProxy] = useState("");

  const [cfClearanceCookie, setCfClearanceCookie] = useState("");
  const [cfUserAgent, setCfUserAgent] = useState(initialView.cfUserAgent);
  const [timeoutSeconds, setTimeoutSeconds] = useState(String(initialView.timeoutSeconds));

  const [notice, setNotice] = useState<string | null>(null);
  const [testingTarget, setTestingTarget] = useState<"turnstile" | "page" | null>(null);

  const handleSave = () => {
    const parsedTimeout = Number(timeoutSeconds);
    const safeTimeout = Number.isFinite(parsedTimeout) ? Math.max(15, Math.min(120, Math.trunc(parsedTimeout))) : 60;
    startTransition(async () => {
      setNotice(null);
      const r = await runAction(
        () =>
          saveCloudSolverConfigAction({
            turnstileEnabled,
            turnstileMode,
            turnstileEndpoint: turnstileEndpoint.trim(),
            ...(turnstileApiKey.trim() ? { turnstileApiKey: turnstileApiKey.trim() } : {}),
            turnstileTaskType: turnstileTaskType.trim(),
            ...(manualTurnstileToken.trim()
              ? { manualTurnstileToken: manualTurnstileToken.trim() }
              : {}),
            pageSolverEnabled,
            pageSolverMode,
            pageSolverEndpoint: pageSolverEndpoint.trim(),
            ...(pageSolverApiKey.trim() ? { pageSolverApiKey: pageSolverApiKey.trim() } : {}),
            ...(pageSolverProxy.trim() ? { pageSolverProxy: pageSolverProxy.trim() } : {}),
            ...(cfClearanceCookie.trim() ? { cfClearanceCookie: cfClearanceCookie.trim() } : {}),
            cfUserAgent: cfUserAgent.trim(),
            timeoutSeconds: safeTimeout,
          }),
        (msg) => setNotice(`❌ ${msg}`),
      );
      if (!r.ok) return;
      if (r.value.success) {
        setTurnstileApiKey("");
        setManualTurnstileToken("");
        setPageSolverApiKey("");
        setPageSolverProxy("");
        setCfClearanceCookie("");
        setNotice(`✅ ${r.value.message ?? "配置已保存"}`);
        router.refresh();
      } else {
        setNotice(`❌ ${r.value.message ?? "保存失败"}`);
      }
    });
  };

  const handleTest = async (target: "turnstile" | "page") => {
    setTestingTarget(target);
    setNotice(null);
    try {
      const res = await fetch("/api/community/cloud-solver/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; message?: string } | null;
      if (data?.ok) {
        setNotice(`✅ ${data.message ?? "连通正常"}`);
      } else {
        setNotice(`❌ ${data?.message ?? `测试失败（HTTP ${res.status}）`}`);
      }
    } catch (error) {
      setNotice(`❌ 测试请求异常：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setTestingTarget(null);
    }
  };

  return (
    <div className="push-form">
      <p className="panel-note">
        容器内零无头浏览器，所有验证与页面渲染均通过标准 HTTP 转发至你配置的外部云端服务。敏感令牌留空提交会保留原值，绝不在界面回显明文。
      </p>

      <div style={{ borderTop: "1px solid #2a2a2a", paddingTop: 12 }}>
        <label className="service-toggle">
          <input
            type="checkbox"
            checked={turnstileEnabled}
            onChange={(e) => setTurnstileEnabled(e.target.checked)}
            disabled={isPending}
          />
          启用外部人机验证服务（供 HDHaven / Dian115 / 片库使用）
        </label>

        <div className="push-field">
          <label className="push-label" htmlFor="cloud-turnstile-mode">
            验证协议模式
          </label>
          <select
            id="cloud-turnstile-mode"
            className="setting-control"
            value={turnstileMode}
            onChange={(e) => setTurnstileMode(e.target.value as TurnstileSolverMode)}
            disabled={isPending}
          >
            {(Object.keys(TURNSTILE_MODE_LABELS) as TurnstileSolverMode[]).map((mode) => (
              <option key={mode} value={mode}>
                {TURNSTILE_MODE_LABELS[mode]}
              </option>
            ))}
          </select>
        </div>

        {turnstileMode !== "manual_token" ? (
          <>
            <div className="push-field">
              <label className="push-label" htmlFor="cloud-turnstile-endpoint">
                人机验证服务地址
              </label>
              <input
                id="cloud-turnstile-endpoint"
                type="text"
                className="setting-control"
                value={turnstileEndpoint}
                onChange={(e) => setTurnstileEndpoint(e.target.value)}
                placeholder="https://api.capsolver.com 或 http://turnstile:8000"
                disabled={isPending}
              />
            </div>

            <div className="push-field">
              <label className="push-label" htmlFor="cloud-turnstile-key">
                API Key / Client Key {initialView.turnstileApiKeySet ? "（已配置，留空保持）" : ""}
              </label>
              <input
                id="cloud-turnstile-key"
                type="password"
                className="setting-control"
                value={turnstileApiKey}
                onChange={(e) => setTurnstileApiKey(e.target.value)}
                placeholder={initialView.turnstileApiKeySet ? "已保存，留空不修改" : "填入服务商 API Key"}
                disabled={isPending}
              />
            </div>

            <div className="push-field">
              <label className="push-label" htmlFor="cloud-turnstile-task-type">
                自定义任务类型（可选，默认按协议自动选择）
              </label>
              <input
                id="cloud-turnstile-task-type"
                type="text"
                className="setting-control"
                value={turnstileTaskType}
                onChange={(e) => setTurnstileTaskType(e.target.value)}
                placeholder="AntiTurnstileTaskProxyLess / TurnstileTaskProxyless"
                disabled={isPending}
              />
            </div>
          </>
        ) : null}

        <div className="push-field">
          <label className="push-label" htmlFor="cloud-manual-token">
            手动 Cloudflare 令牌（可选 {initialView.manualTurnstileTokenSet ? "，已保存" : ""}）
          </label>
          <input
            id="cloud-manual-token"
            type="password"
            className="setting-control"
            value={manualTurnstileToken}
            onChange={(e) => setManualTurnstileToken(e.target.value)}
            placeholder={initialView.manualTurnstileTokenSet ? "已保存，留空不修改" : "直接填写预置令牌"}
            disabled={isPending}
          />
        </div>
      </div>

      <div style={{ borderTop: "1px solid #2a2a2a", paddingTop: 12 }}>
        <label className="service-toggle">
          <input
            type="checkbox"
            checked={pageSolverEnabled}
            onChange={(e) => setPageSolverEnabled(e.target.checked)}
            disabled={isPending}
          />
          启用外部云浏览器 / 页面过盾服务（供 SeedHub / 片库 / 蜗牛使用）
        </label>

        <div className="push-field">
          <label className="push-label" htmlFor="cloud-page-mode">
            云端过盾 / 浏览器服务类型
          </label>
          <select
            id="cloud-page-mode"
            className="setting-control"
            value={pageSolverMode}
            onChange={(e) => setPageSolverMode(e.target.value as PageSolverMode)}
            disabled={isPending}
          >
            {(Object.keys(PAGE_MODE_LABELS) as PageSolverMode[]).map((mode) => (
              <option key={mode} value={mode}>
                {PAGE_MODE_LABELS[mode]}
              </option>
            ))}
          </select>
        </div>

        <div className="push-field">
          <label className="push-label" htmlFor="cloud-page-endpoint">
            云端服务地址
          </label>
          <input
            id="cloud-page-endpoint"
            type="text"
            className="setting-control"
            value={pageSolverEndpoint}
            onChange={(e) => setPageSolverEndpoint(e.target.value)}
            placeholder="http://flaresolverr:8191 或 https://chrome.browserless.io"
            disabled={isPending}
          />
        </div>

        <div className="push-field">
          <label className="push-label" htmlFor="cloud-page-key">
            服务令牌（可选 {initialView.pageSolverApiKeySet ? "，已保存" : ""}）
          </label>
          <input
            id="cloud-page-key"
            type="password"
            className="setting-control"
            value={pageSolverApiKey}
            onChange={(e) => setPageSolverApiKey(e.target.value)}
            placeholder={initialView.pageSolverApiKeySet ? "已保存，留空不修改" : "Browserless Token 或网关 Key"}
            disabled={isPending}
          />
        </div>

        <div className="push-field">
          <label className="push-label" htmlFor="cloud-page-proxy">
            透传代理地址（可选，供 FlareSolverr/Byparr 使用 {initialView.pageSolverProxySet ? "，已保存" : ""}）
          </label>
          <input
            id="cloud-page-proxy"
            type="text"
            className="setting-control"
            value={pageSolverProxy}
            onChange={(e) => setPageSolverProxy(e.target.value)}
            placeholder="http://host:port"
            disabled={isPending}
          />
        </div>
      </div>

      <div style={{ borderTop: "1px solid #2a2a2a", paddingTop: 12 }}>
        <div className="push-field">
          <label className="push-label" htmlFor="cloud-cf-cookie">
            预配 cf_clearance / Cookie（可选 {initialView.cfClearanceCookieSet ? "，已保存" : ""}）
          </label>
          <input
            id="cloud-cf-cookie"
            type="password"
            className="setting-control"
            value={cfClearanceCookie}
            onChange={(e) => setCfClearanceCookie(e.target.value)}
            placeholder={initialView.cfClearanceCookieSet ? "已保存，留空不修改" : "cf_clearance=..."}
            disabled={isPending}
          />
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 140px", gap: 12 }}>
          <div className="push-field">
            <label className="push-label" htmlFor="cloud-cf-ua">
              配套 User-Agent（可选）
            </label>
            <input
              id="cloud-cf-ua"
              type="text"
              className="setting-control"
              value={cfUserAgent}
              onChange={(e) => setCfUserAgent(e.target.value)}
              placeholder="与 cf_clearance 保持一致的 UA"
              disabled={isPending}
            />
          </div>
          <div className="push-field">
            <label className="push-label" htmlFor="cloud-timeout">
              求解超时（秒）
            </label>
            <input
              id="cloud-timeout"
              type="number"
              min={15}
              max={120}
              className="setting-control"
              value={timeoutSeconds}
              onChange={(e) => setTimeoutSeconds(e.target.value)}
              disabled={isPending}
            />
          </div>
        </div>
      </div>

      <div className="service-actions" style={{ flexWrap: "wrap", gap: 8 }}>
        <button
          type="button"
          className="primary-button"
          disabled={isPending}
          onClick={handleSave}
        >
          {isPending ? <LoaderCircle size={14} className="spin" aria-hidden /> : <Check size={14} aria-hidden />}
          保存云端服务配置
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={isPending || testingTarget !== null}
          onClick={() => void handleTest("turnstile")}
        >
          {testingTarget === "turnstile" ? (
            <LoaderCircle size={14} className="spin" aria-hidden />
          ) : (
            <PlugZap size={14} aria-hidden />
          )}
          测试人机验证连通
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={isPending || testingTarget !== null}
          onClick={() => void handleTest("page")}
        >
          {testingTarget === "page" ? (
            <LoaderCircle size={14} className="spin" aria-hidden />
          ) : (
            <PlugZap size={14} aria-hidden />
          )}
          测试云浏览器连通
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
