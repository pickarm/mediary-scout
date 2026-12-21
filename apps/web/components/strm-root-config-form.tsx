"use client";

import { useEffect, useState } from "react";
import { Check, FolderCog, LoaderCircle, RotateCcw, ShieldAlert, ShieldCheck } from "lucide-react";
import { useRouter } from "../lib/use-router";

interface StrmPathChangeOffer {
  kind: "root_change" | "mapping_local_change" | "openlist_url_change" | "emby_prefix_change";
  title: string;
  summary: string;
  fromPath?: string;
  toPath?: string;
}

interface StrmRootApiResponse {
  ok: boolean;
  error?: string;
  strmRoot?: string;
  strmRootSource?: "setting" | "env" | "default";
  configuredRoot?: string;
  envDefaultStrmRoot?: string;
  sentinelHealthy?: boolean;
  sentinelMessage?: string;
  pathChangeOffer?: StrmPathChangeOffer | null;
  canEdit?: boolean;
}

const SOURCE_LABELS: Record<"setting" | "env" | "default", string> = {
  setting: "自定义目录",
  env: "环境变量",
  default: "内置默认",
};

export function StrmRootConfigForm({
  initialStrmRoot,
  initialConfiguredRoot,
  initialSource,
  envDefaultStrmRoot,
  initialSentinelHealthy,
  initialSentinelMessage,
  canEdit,
}: {
  initialStrmRoot: string;
  initialConfiguredRoot: string;
  initialSource: "setting" | "env" | "default";
  envDefaultStrmRoot: string;
  initialSentinelHealthy: boolean;
  initialSentinelMessage: string;
  canEdit: boolean;
}) {
  const router = useRouter();
  const [inputValue, setInputValue] = useState(initialConfiguredRoot);
  const [effectiveRoot, setEffectiveRoot] = useState(initialStrmRoot);
  const [source, setSource] = useState<"setting" | "env" | "default">(initialSource);
  const [defaultRoot, setDefaultRoot] = useState(envDefaultStrmRoot);
  const [sentinelHealthy, setSentinelHealthy] = useState(initialSentinelHealthy);
  const [sentinelMessage, setSentinelMessage] = useState(initialSentinelMessage);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [pathOffer, setPathOffer] = useState<StrmPathChangeOffer | null>(null);
  const [syncingOffer, setSyncingOffer] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setInputValue(initialConfiguredRoot);
    setEffectiveRoot(initialStrmRoot);
    setSource(initialSource);
    setDefaultRoot(envDefaultStrmRoot);
    setSentinelHealthy(initialSentinelHealthy);
    setSentinelMessage(initialSentinelMessage);
  }, [
    initialConfiguredRoot,
    initialStrmRoot,
    initialSource,
    envDefaultStrmRoot,
    initialSentinelHealthy,
    initialSentinelMessage,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const scrollIfTargeted = () => {
      if (window.location.hash !== "#strm-root") return;
      window.requestAnimationFrame(() => {
        document.getElementById("strm-root")?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    };
    scrollIfTargeted();
    window.addEventListener("hashchange", scrollIfTargeted);
    return () => window.removeEventListener("hashchange", scrollIfTargeted);
  }, []);

  const submitRoot = async (nextDir: string, isReset: boolean) => {
    if (!canEdit || saving || resetting) return;
    if (isReset) setResetting(true);
    else setSaving(true);
    setNotice(null);
    setError(null);
    setPathOffer(null);

    try {
      const res = await fetch("/api/settings/strm-root", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ strmRootDir: nextDir }),
      });
      const data = (await res.json().catch(() => ({}))) as StrmRootApiResponse;
      if (!res.ok || !data.ok) {
        setError(data.error || "保存本地 STRM 根目录失败，请检查路径与权限后重试。");
        return;
      }
      if (data.strmRoot) setEffectiveRoot(data.strmRoot);
      if (data.strmRootSource) setSource(data.strmRootSource);
      if (typeof data.configuredRoot === "string") setInputValue(data.configuredRoot);
      if (data.envDefaultStrmRoot) setDefaultRoot(data.envDefaultStrmRoot);
      if (typeof data.sentinelHealthy === "boolean") setSentinelHealthy(data.sentinelHealthy);
      if (typeof data.sentinelMessage === "string") setSentinelMessage(data.sentinelMessage);
      if (data.pathChangeOffer && data.pathChangeOffer.fromPath) {
        setPathOffer(data.pathChangeOffer);
      }
      setNotice(
        isReset
          ? `已恢复默认目录（${data.strmRoot || defaultRoot}），后续 STRM 生成与巡检将立即生效。`
          : `本地 STRM 根目录已保存为 ${data.strmRoot || nextDir}，全链路已即时生效。`,
      );
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "网络异常，保存目录失败。");
    } finally {
      setSaving(false);
      setResetting(false);
    }
  };

  const handleConfirmRootSync = async () => {
    if (!pathOffer?.fromPath || syncingOffer) return;
    setSyncingOffer(true);
    setError(null);
    try {
      const res = await fetch("/api/strm/path-sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "migrate_root",
          fromPath: pathOffer.fromPath,
          toPath: pathOffer.toPath || effectiveRoot,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        summary?: string;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setError(data.error || "同步复制旧目录文件失败，请检查目录读写权限后重试。");
        return;
      }
      setPathOffer(null);
      setNotice(data.summary || "旧目录中的刮削与 STRM 文件已同步复制到新目录。");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "网络异常，同步文件失败。");
    } finally {
      setSyncingOffer(false);
    }
  };

  return (
    <div className="push-form" data-testid="strm-root-config-form">
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          padding: "10px 12px",
          borderRadius: 10,
          border: "1px solid var(--divider)",
          background: "var(--bg-raised)",
          marginBottom: 14,
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", gap: 8, minWidth: 0, flex: 1 }}>
          {sentinelHealthy ? (
            <ShieldCheck size={16} style={{ color: "var(--accent)", flex: "none", marginTop: 2 }} aria-hidden />
          ) : (
            <ShieldAlert size={16} style={{ color: "var(--negative)", flex: "none", marginTop: 2 }} aria-hidden />
          )}
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: "var(--text)" }}>
              当前生效目录：
              <code
                data-testid="strm-root-effective-value"
                style={{
                  marginLeft: 6,
                  padding: "1px 6px",
                  borderRadius: 5,
                  background: "var(--bg-base)",
                  border: "1px solid var(--divider)",
                  fontSize: 12,
                }}
              >
                {effectiveRoot}
              </code>
              <span
                style={{
                  marginLeft: 8,
                  fontSize: 11,
                  fontWeight: 600,
                  color: "var(--text-muted)",
                }}
              >
                （来源：{SOURCE_LABELS[source]}）
              </span>
            </div>
            <div style={{ marginTop: 4, fontSize: 12, color: "var(--text-muted)", wordBreak: "break-all" }}>
              {sentinelMessage}
            </div>
          </div>
        </div>
      </div>

      <div className="push-field">
        <label className="push-label" htmlFor="strm-root-dir-input">
          <FolderCog size={14} aria-hidden style={{ verticalAlign: "-2px", marginRight: 6 }} />
          自定义本地 STRM 根目录（容器内路径）
        </label>
        <div className="setting-row">
          <input
            id="strm-root-dir-input"
            type="text"
            className="setting-control"
            data-testid="input-strm-root-dir"
            value={inputValue}
            onChange={(event) => setInputValue(event.target.value)}
            placeholder={`留空默认使用 ${defaultRoot}，例如 /mnt/strm 或 /data/strm`}
            aria-label="本地 STRM 根目录"
            disabled={!canEdit || saving || resetting}
          />
          <button
            type="button"
            className="primary-button"
            data-testid="btn-save-strm-root"
            onClick={() => void submitRoot(inputValue, false)}
            disabled={!canEdit || saving || resetting}
          >
            {saving ? <LoaderCircle size={14} className="spin" aria-hidden /> : <Check size={14} aria-hidden />}
            保存目录
          </button>
          <button
            type="button"
            className="secondary-button"
            data-testid="btn-reset-strm-root"
            onClick={() => void submitRoot("", true)}
            disabled={!canEdit || saving || resetting || source !== "setting"}
            title={source === "setting" ? `清除自定义设置，恢复默认目录 ${defaultRoot}` : "当前已在使用默认目录"}
          >
            {resetting ? <LoaderCircle size={14} className="spin" aria-hidden /> : <RotateCcw size={14} aria-hidden />}
            恢复默认
          </button>
        </div>
        <p className="panel-note" style={{ marginTop: 8 }}>
          Docker 部署时，把宿主机共享文件夹同时挂载到巡影的这个目录和 Emby 媒体库目录，Emby 就能秒级扫描并直连播放。
        </p>
        {!canEdit ? (
          <p className="panel-note" style={{ marginTop: 6, color: "var(--warning)" }}>
            当前账号不是站主，仅可查看全局本地 STRM 根目录；如需修改请联系站主操作。
          </p>
        ) : null}
      </div>

      {pathOffer ? (
        <div
          role="status"
          data-testid="strm-root-path-offer"
          style={{
            marginTop: 12,
            padding: "12px 14px",
            borderRadius: 10,
            border: "1px solid rgba(255, 164, 43, 0.45)",
            background: "rgba(255, 164, 43, 0.08)",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div>
            <strong style={{ fontSize: 13.5, color: "var(--warning)" }}>{pathOffer.title}</strong>
            <p className="panel-note" style={{ marginTop: 4, color: "var(--text-soft)" }}>
              {pathOffer.summary}
            </p>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <button
              type="button"
              className="primary-button"
              data-testid="btn-strm-root-sync-confirm"
              disabled={syncingOffer}
              onClick={() => void handleConfirmRootSync()}
            >
              {syncingOffer ? (
                <LoaderCircle size={14} className="spin" aria-hidden />
              ) : (
                <Check size={14} aria-hidden />
              )}
              {syncingOffer ? "正在安全复制…" : "一键同步复制到新目录"}
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={syncingOffer}
              onClick={() => setPathOffer(null)}
            >
              暂不同步
            </button>
          </div>
        </div>
      ) : null}

      {notice ? (
        <p className="panel-note" role="status" style={{ marginTop: 10, color: "var(--accent)" }}>
          {notice}
        </p>
      ) : null}
      {error ? (
        <p className="panel-note" role="alert" style={{ marginTop: 10, color: "var(--negative)" }}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
