"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, LoaderCircle, Play, RefreshCw, RotateCcw, ShieldAlert, Sparkles } from "lucide-react";
import type {
  MediaServerAuditConfig,
  MediaServerAuditOverview,
  MediaServerLibraryOption,
} from "@media-track/workflow/media-server-audit-config";

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) return "未知";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(0)} MB`;
}

function serverLabel(kind: string): string {
  return kind === "jellyfin" ? "Jellyfin" : "Emby";
}

export function MediaServerAuditPanel({
  initialOverview,
}: {
  initialOverview: MediaServerAuditOverview;
}) {
  const [overview, setOverview] = useState<MediaServerAuditOverview>(initialOverview);
  const [draft, setDraft] = useState<MediaServerAuditConfig>(initialOverview.config);
  const [libraries, setLibraries] = useState<MediaServerLibraryOption[]>(initialOverview.libraries);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const isRunning = overview.isRunning || overview.snapshot.status === "running";
  const pollInFlightRef = useRef(false);

  const refreshOverview = useCallback(async (signal?: AbortSignal) => {
    if (pollInFlightRef.current) return;
    pollInFlightRef.current = true;
    try {
      const res = await fetch(
        "/api/media-server/audit",
        signal ? { cache: "no-store", signal } : { cache: "no-store" },
      );
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        overview?: MediaServerAuditOverview;
      } | null;
      if (signal?.aborted) return;
      if (res.ok && data?.ok && data.overview) {
        setOverview(data.overview);
        if (data.overview.libraries.length > 0) {
          setLibraries(data.overview.libraries);
        }
      }
    } catch {
      // 轮询期间网络抖动或组件卸载中止时静默忽略，等待下一拍重试
    } finally {
      pollInFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!isRunning) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      void refreshOverview(controller.signal);
    }, 2500);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [isRunning, refreshOverview]);

  const callAction = async (
    action: string,
    payload: Record<string, unknown> = {},
  ): Promise<{ ok: boolean; message?: string; overview?: MediaServerAuditOverview; libraries?: MediaServerLibraryOption[] }> => {
    setBusyAction(action);
    setNotice(null);
    try {
      const res = await fetch("/api/media-server/audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...payload }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        message?: string;
        overview?: MediaServerAuditOverview;
        libraries?: MediaServerLibraryOption[];
      } | null;
      if (!res.ok || !data?.ok) {
        setNotice(`❌ ${data?.message ?? `操作失败（HTTP ${res.status}）`}`);
        return { ok: false, ...(data?.message !== undefined ? { message: data.message } : {}) };
      }
      if (data.overview) {
        setOverview(data.overview);
      }
      if (data.libraries) {
        setLibraries(data.libraries);
      }
      if (data.message) {
        setNotice(`✅ ${data.message}`);
      }
      return { ok: true, ...data };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setNotice(`❌ 网络请求失败：${msg}`);
      return { ok: false, message: msg };
    } finally {
      setBusyAction(null);
    }
  };

  const toggleLibraryId = (libraryId: string) => {
    setDraft((prev) => {
      const exists = prev.libraryIds.includes(libraryId);
      const next = exists
        ? prev.libraryIds.filter((id) => id !== libraryId)
        : [...prev.libraryIds, libraryId];
      return { ...prev, libraryIds: next };
    });
  };

  const hasServers = overview.configuredServers.length > 0;
  const statusBadge =
    !hasServers
      ? { tone: "tone-muted", text: "未配置 Emby/Jellyfin" }
      : isRunning
        ? { tone: "tone-amber", text: "后台扫描中…" }
        : overview.snapshot.status === "failed"
          ? { tone: "tone-red", text: "上次扫描出错" }
          : draft.enabled
            ? { tone: "tone-green", text: "定时回扫已启用" }
            : { tone: "tone-muted", text: "手动预览模式" };

  return (
    <section className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Sparkles size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            Emby / Jellyfin 缺集回扫与画质洗版
          </h2>
          <p className="panel-note">
            直接读取真实单集库存（不依赖 /Shows/Missing），与 TMDB 已播出集求差集；命中 PT 或 ASS/SSA 特效字幕的文件永不自动删除。
          </p>
        </div>
        <span className={`hub-badge ${statusBadge.tone}`}>{statusBadge.text}</span>
      </div>

      {!hasServers ? (
        <p className="panel-note" style={{ marginBottom: 12 }}>
          请先在上方「影视服务器入库刷新」中配置 Emby 或 Jellyfin 的地址与 API Key，即可启用缺集回扫与画质洗版。
        </p>
      ) : null}

      <div className="push-form">
        <label className="setting-checkbox" style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => setDraft((prev) => ({ ...prev, enabled: e.target.checked }))}
          />
          <span>开启后台定时缺集回扫（默认关闭）</span>
        </label>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 12 }}>
          <div className="push-field">
            <label className="push-label">播出缓冲天数</label>
            <input
              type="number"
              className="setting-control"
              min={0}
              max={30}
              value={draft.airDateBufferDays}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, airDateBufferDays: Number(e.target.value) || 0 }))
              }
            />
          </div>
          <div className="push-field">
            <label className="push-label">单轮入队上限</label>
            <input
              type="number"
              className="setting-control"
              min={1}
              max={50}
              value={draft.maxEnqueuePerRun}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, maxEnqueuePerRun: Number(e.target.value) || 10 }))
              }
            />
          </div>
          <div className="push-field">
            <label className="push-label">定时扫描间隔（小时）</label>
            <input
              type="number"
              className="setting-control"
              min={6}
              max={168}
              value={draft.scanIntervalHours}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, scanIntervalHours: Number(e.target.value) || 24 }))
              }
            />
          </div>
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 16 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input
              type="checkbox"
              checked={draft.includeFullSeasonMissing}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, includeFullSeasonMissing: e.target.checked }))
              }
            />
            <span>整季缺失也允许入队</span>
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input
              type="checkbox"
              checked={draft.includeSpecials}
              onChange={(e) => setDraft((prev) => ({ ...prev, includeSpecials: e.target.checked }))}
            />
            <span>包含第 0 季特别篇</span>
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input
              type="checkbox"
              checked={draft.autoEnqueueMissing}
              onChange={(e) => setDraft((prev) => ({ ...prev, autoEnqueueMissing: e.target.checked }))}
            />
            <span>扫描后自动入队缺集</span>
          </label>
        </div>

        <div style={{ borderTop: "1px solid #2a2a2a", paddingTop: 12, marginTop: 4 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
            <input
              type="checkbox"
              checked={draft.upgradeEnabled}
              onChange={(e) => setDraft((prev) => ({ ...prev, upgradeEnabled: e.target.checked }))}
            />
            <span>启用画质洗版检测（低于目标分辨率时生成升级候选）</span>
          </label>

          {draft.upgradeEnabled ? (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12 }}>
              <div className="push-field">
                <label className="push-label">目标最低分辨率</label>
                <select
                  className="setting-control"
                  value={draft.upgradeTargetMinRank}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, upgradeTargetMinRank: Number(e.target.value) || 4 }))
                  }
                >
                  <option value={3}>1080p</option>
                  <option value={4}>2160p（4K）</option>
                  <option value={5}>4320p（8K）</option>
                </select>
              </div>
              <div className="push-field">
                <label className="push-label">同档体积倍率（预留，当前按分辨率阈值判定）</label>
                <input
                  type="number"
                  className="setting-control"
                  min={0}
                  max={5}
                  step={0.1}
                  value={draft.upgradeSameRankMinSizeRatio}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      upgradeSameRankMinSizeRatio: Number(e.target.value) || 0,
                    }))
                  }
                />
              </div>
              <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", gap: 6 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={draft.upgradeAutoEnqueue}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, upgradeAutoEnqueue: e.target.checked }))
                    }
                  />
                  <span>自动入队洗版换源</span>
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={draft.upgradeDeleteOldOnSuccess}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        upgradeDeleteOldOnSuccess: e.target.checked,
                      }))
                    }
                  />
                  <span>验证通过后清理未受保护旧文件</span>
                </label>
              </div>
            </div>
          ) : null}
        </div>

        {libraries.length > 0 ? (
          <div style={{ borderTop: "1px solid #2a2a2a", paddingTop: 12 }}>
            <div className="push-label" style={{ marginBottom: 6 }}>
              限定扫描的媒体库（不勾选表示扫描全部）
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
              {libraries.map((lib) => (
                <label key={`${lib.serverKind}:${lib.libraryId}`} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={draft.libraryIds.includes(lib.libraryId)}
                    onChange={() => toggleLibraryId(lib.libraryId)}
                  />
                  <span>
                    {lib.name}（{serverLabel(lib.serverKind)}）
                  </span>
                </label>
              ))}
            </div>
          </div>
        ) : null}

        <div className="service-actions" style={{ flexWrap: "wrap", gap: 8 }}>
          <button
            type="button"
            className="primary-button"
            disabled={busyAction !== null}
            onClick={() => void callAction("save_config", { config: draft })}
          >
            {busyAction === "save_config" ? <LoaderCircle size={14} className="spin" aria-hidden /> : <Check size={14} aria-hidden />}
            保存配置
          </button>
          <button
            type="button"
            className="secondary-button"
            disabled={busyAction !== null || !hasServers}
            onClick={() => void callAction("list_libraries")}
          >
            {busyAction === "list_libraries" ? <LoaderCircle size={14} className="spin" aria-hidden /> : <RefreshCw size={14} aria-hidden />}
            拉取媒体库
          </button>
          <button
            type="button"
            className="secondary-button"
            disabled={busyAction !== null || !hasServers || isRunning}
            onClick={() => void callAction("scan")}
          >
            {isRunning || busyAction === "scan" ? <LoaderCircle size={14} className="spin" aria-hidden /> : <Play size={14} aria-hidden />}
            {isRunning ? "扫描中…" : "立即扫描"}
          </button>
          <button
            type="button"
            className="secondary-button"
            disabled={busyAction !== null || !hasServers || isRunning}
            onClick={() => void callAction("enqueue")}
          >
            一键入队符合条件项
          </button>
          <button
            type="button"
            className="secondary-button"
            disabled={busyAction !== null}
            onClick={() => void callAction("reset_signatures")}
          >
            <RotateCcw size={14} aria-hidden />
            重置去重签名
          </button>
        </div>

        {notice ? <p className="panel-note">{notice}</p> : null}

        {overview.snapshot.summaryMessage ? (
          <p className="panel-note">
            最近结果：{overview.snapshot.summaryMessage}
          </p>
        ) : null}

        {overview.snapshot.missingFindings.length > 0 ? (
          <div style={{ borderTop: "1px solid #2a2a2a", paddingTop: 12 }}>
            <div className="push-label" style={{ marginBottom: 6 }}>
              检出的缺失季（{overview.snapshot.missingFindings.length} 项）
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {overview.snapshot.missingFindings.map((item) => (
                <div
                  key={item.itemKey}
                  style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, fontSize: 13 }}
                >
                  <span>
                    {item.title} S{String(item.seasonNumber).padStart(2, "0")}（缺 {item.missingEpisodes.length} 集：{item.missingEpisodes.slice(0, 8).join(", ")}
                    {item.missingEpisodes.length > 8 ? "…" : ""}）
                    {item.isFullSeasonMissing ? " · 整季缺失" : ""}
                    {item.alreadyProcessed ? " · 已入队" : ""}
                  </span>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={busyAction !== null || item.alreadyProcessed}
                    onClick={() => void callAction("enqueue", { itemKeys: [item.itemKey] })}
                  >
                    {item.alreadyProcessed ? "已处理" : "入队"}
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {overview.snapshot.upgradeFindings.length > 0 ? (
          <div style={{ borderTop: "1px solid #2a2a2a", paddingTop: 12 }}>
            <div className="push-label" style={{ marginBottom: 6 }}>
              检出的可洗版候选（{overview.snapshot.upgradeFindings.length} 项）
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {overview.snapshot.upgradeFindings.map((item) => (
                <div
                  key={item.itemKey}
                  style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, fontSize: 13 }}
                >
                  <span>
                    {item.title}
                    {item.seasonNumber !== null ? ` S${String(item.seasonNumber).padStart(2, "0")}` : ""} · {item.currentMinResolution} → {item.targetMinResolution} · {formatBytes(item.totalSizeBytes)}
                    {item.protected ? (
                      <span className="tone-amber-text" style={{ marginLeft: 6 }}>
                        <ShieldAlert size={12} aria-hidden style={{ verticalAlign: "-2px", marginRight: 2 }} />
                        受保护（{item.protectionReasons.join("、") || "PT/特效字幕"}）
                      </span>
                    ) : null}
                  </span>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={busyAction !== null || item.alreadyProcessed}
                    onClick={() => void callAction("enqueue", { itemKeys: [item.itemKey] })}
                  >
                    {item.alreadyProcessed ? "已入队" : "洗版"}
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
