"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Check,
  LoaderCircle,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import {
  DEFAULT_PAN115_LIFE_DEBOUNCE_SECONDS,
  DEFAULT_PAN115_LIFE_POLL_SECONDS,
  MAX_PAN115_LIFE_DEBOUNCE_SECONDS,
  MAX_PAN115_LIFE_POLL_SECONDS,
  MIN_PAN115_LIFE_DEBOUNCE_SECONDS,
  MIN_PAN115_LIFE_POLL_SECONDS,
  formatPan115LifeStatusLabel,
  type Pan115LifeCircuitState,
  type Pan115LifeOverviewItem,
} from "@media-track/workflow/pan115-life-config";
import { useRouter } from "../lib/use-router";

export interface Pan115LifeOverviewData {
  items: Pan115LifeOverviewItem[];
  rehearsalMode: boolean;
  autoPollDisabled: boolean;
}

type DriveDraft = {
  enabled: boolean;
  pollIntervalSeconds: string;
  debounceSeconds: string;
};

type BusyState = {
  storageId: string;
  kind: "save" | "poll_now" | "reset_circuit" | "enable_calendar";
} | null;

type Notice = {
  kind: "success" | "error";
  message: string;
  storageId?: string;
};

interface ApiResponsePayload {
  ok?: boolean;
  message?: string;
  error?: string;
  item?: Pan115LifeOverviewItem;
  items?: Pan115LifeOverviewItem[];
  rehearsalMode?: boolean;
  autoPollDisabled?: boolean;
}

function buildDraftFromItem(item: Pan115LifeOverviewItem): DriveDraft {
  return {
    enabled: item.cursor.enabled,
    pollIntervalSeconds: String(item.cursor.pollIntervalSeconds || DEFAULT_PAN115_LIFE_POLL_SECONDS),
    debounceSeconds: String(item.cursor.debounceSeconds || DEFAULT_PAN115_LIFE_DEBOUNCE_SECONDS),
  };
}

function buildDraftMap(items: readonly Pan115LifeOverviewItem[]): Record<string, DriveDraft> {
  const next: Record<string, DriveDraft> = {};
  for (const item of items) {
    next[item.connectedStorageId] = buildDraftFromItem(item);
  }
  return next;
}

function formatIsoDateTime(iso: string | null | undefined, emptyLabel = "—"): string {
  if (!iso) return emptyLabel;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function formatUnixSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "尚未记录";
  }
  const parsed = new Date(seconds * 1000);
  if (Number.isNaN(parsed.getTime())) {
    return String(seconds);
  }
  return parsed.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function circuitBadgeInfo(
  circuitState: Pan115LifeCircuitState,
  enabled: boolean,
): { label: string; toneClass: string } {
  switch (circuitState) {
    case "auth_failed":
      return { label: "登录已失效", toneClass: "tone-red" };
    case "paused":
      return { label: "风控连续熔断 · 已暂停", toneClass: "tone-red" };
    case "cooldown":
      return { label: "限流冷却中", toneClass: "tone-amber" };
    case "closed":
      return enabled
        ? { label: "增量监听中", toneClass: "tone-green" }
        : { label: "已关闭", toneClass: "tone-muted" };
  }
}

function parseStrictIntInRange(
  raw: string,
  min: number,
  max: number,
): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

/**
 * 设置页「巡检与通知」115 生活事件流增量同步面板（全简体中文）。
 * 严格仅依赖 @media-track/workflow/pan115-life-config 纯边界，绝不引入服务端运行时。
 */
export function Pan115LifePanel({
  initialOverview,
}: {
  initialOverview: Pan115LifeOverviewData;
}) {
  const router = useRouter();

  const [items, setItems] = useState<Pan115LifeOverviewItem[]>(initialOverview.items);
  const [rehearsalMode, setRehearsalMode] = useState<boolean>(initialOverview.rehearsalMode);
  const [autoPollDisabled, setAutoPollDisabled] = useState<boolean>(
    initialOverview.autoPollDisabled,
  );
  const [drafts, setDrafts] = useState<Record<string, DriveDraft>>(() =>
    buildDraftMap(initialOverview.items),
  );
  const [busy, setBusy] = useState<BusyState>(null);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const dirtyStorageIdsRef = useRef<Set<string>>(new Set());
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearNoticeTimer = useCallback(() => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
  }, []);

  const showNotice = useCallback(
    (next: Notice, durationMs = 6000) => {
      clearNoticeTimer();
      setNotice(next);
      noticeTimerRef.current = setTimeout(() => {
        noticeTimerRef.current = null;
        setNotice(null);
      }, durationMs);
    },
    [clearNoticeTimer],
  );

  useEffect(() => clearNoticeTimer, [clearNoticeTimer]);

  const syncFromItems = useCallback((nextItems: Pan115LifeOverviewItem[]) => {
    setItems(nextItems);
    setDrafts((prev) => {
      const next: Record<string, DriveDraft> = {};
      for (const item of nextItems) {
        const id = item.connectedStorageId;
        if (dirtyStorageIdsRef.current.has(id) && prev[id]) {
          next[id] = prev[id];
        } else {
          next[id] = buildDraftFromItem(item);
        }
      }
      return next;
    });
  }, []);

  useEffect(() => {
    setRehearsalMode(initialOverview.rehearsalMode);
    setAutoPollDisabled(initialOverview.autoPollDisabled);
    syncFromItems(initialOverview.items);
  }, [initialOverview, syncFromItems]);

  const applyServerItems = useCallback(
    (
      payload: ApiResponsePayload,
      targetStorageId?: string,
      clearDirtyForTarget = false,
    ) => {
      if (typeof payload.rehearsalMode === "boolean") {
        setRehearsalMode(payload.rehearsalMode);
      }
      if (typeof payload.autoPollDisabled === "boolean") {
        setAutoPollDisabled(payload.autoPollDisabled);
      }
      if (clearDirtyForTarget && targetStorageId) {
        dirtyStorageIdsRef.current.delete(targetStorageId);
      }
      if (Array.isArray(payload.items)) {
        syncFromItems(payload.items);
        return;
      }
      if (payload.item) {
        const updatedItem = payload.item;
        setItems((prev) => {
          const exists = prev.some(
            (entry) => entry.connectedStorageId === updatedItem.connectedStorageId,
          );
          const merged = exists
            ? prev.map((entry) =>
                entry.connectedStorageId === updatedItem.connectedStorageId
                  ? updatedItem
                  : entry,
              )
            : [...prev, updatedItem];
          setDrafts((prevDrafts) => {
            const id = updatedItem.connectedStorageId;
            if (dirtyStorageIdsRef.current.has(id) && prevDrafts[id]) {
              return prevDrafts;
            }
            return { ...prevDrafts, [id]: buildDraftFromItem(updatedItem) };
          });
          return merged;
        });
      }
    },
    [syncFromItems],
  );

  const handleRefreshOverview = async () => {
    if (busy !== null || refreshing) return;
    setRefreshing(true);
    try {
      const response = await fetch("/api/115/life", {
        method: "GET",
        cache: "no-store",
      });
      const payload = (await response.json().catch(() => null)) as ApiResponsePayload | null;
      if (!response.ok || !payload || !Array.isArray(payload.items)) {
        showNotice({
          kind: "error",
          message: payload?.message || payload?.error || "刷新 115 生活事件状态失败，请稍后重试。",
        });
        return;
      }
      applyServerItems(payload);
      showNotice({ kind: "success", message: "已刷新最新游标与冷却状态。" }, 3000);
    } catch {
      showNotice({ kind: "error", message: "网络异常，暂时无法刷新 115 生活事件状态。" });
    } finally {
      setRefreshing(false);
    }
  };

  const updateDraft = (
    storageId: string,
    updater: (current: DriveDraft) => DriveDraft,
  ) => {
    dirtyStorageIdsRef.current.add(storageId);
    setDrafts((prev) => {
      const fallbackItem = items.find((item) => item.connectedStorageId === storageId);
      const base: DriveDraft =
        prev[storageId] ??
        (fallbackItem
          ? buildDraftFromItem(fallbackItem)
          : {
              enabled: false,
              pollIntervalSeconds: String(DEFAULT_PAN115_LIFE_POLL_SECONDS),
              debounceSeconds: String(DEFAULT_PAN115_LIFE_DEBOUNCE_SECONDS),
            });
      return {
        ...prev,
        [storageId]: updater(base),
      };
    });
  };

  const handleSave = async (item: Pan115LifeOverviewItem) => {
    const storageId = item.connectedStorageId;
    if (busy !== null) return;
    if (rehearsalMode) {
      showNotice({
        kind: "error",
        storageId,
        message: "当前处于演练模式（MEDIA_TRACK_REHEARSAL=1），已禁用修改与外网操作。",
      });
      return;
    }

    const draft = drafts[storageId] ?? buildDraftFromItem(item);
    const pollSeconds = parseStrictIntInRange(
      draft.pollIntervalSeconds,
      MIN_PAN115_LIFE_POLL_SECONDS,
      MAX_PAN115_LIFE_POLL_SECONDS,
    );
    if (pollSeconds === null) {
      showNotice({
        kind: "error",
        storageId,
        message: `轮询间隔须为 ${MIN_PAN115_LIFE_POLL_SECONDS} ~ ${MAX_PAN115_LIFE_POLL_SECONDS} 之间的整数秒。`,
      });
      return;
    }

    const debounceSeconds = parseStrictIntInRange(
      draft.debounceSeconds,
      MIN_PAN115_LIFE_DEBOUNCE_SECONDS,
      MAX_PAN115_LIFE_DEBOUNCE_SECONDS,
    );
    if (debounceSeconds === null) {
      showNotice({
        kind: "error",
        storageId,
        message: `防抖窗口须为 ${MIN_PAN115_LIFE_DEBOUNCE_SECONDS} ~ ${MAX_PAN115_LIFE_DEBOUNCE_SECONDS} 之间的整数秒。`,
      });
      return;
    }

    setBusy({ storageId, kind: "save" });
    try {
      const response = await fetch("/api/115/life", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          connectedStorageId: storageId,
          ...(autoPollDisabled ? {} : { enabled: draft.enabled }),
          pollIntervalSeconds: pollSeconds,
          debounceSeconds,
        }),
      });
      const payload = (await response.json().catch(() => null)) as ApiResponsePayload | null;
      if (!response.ok || !payload?.ok) {
        showNotice({
          kind: "error",
          storageId,
          message: payload?.message || payload?.error || "保存 115 生活事件配置失败，请重试。",
        });
        return;
      }

      applyServerItems(payload, storageId, true);
      showNotice({
        kind: "success",
        storageId,
        message: payload.message || `已保存「${item.storageLabel}」的 115 生活事件同步设置。`,
      });
      router.refresh();
    } catch {
      showNotice({
        kind: "error",
        storageId,
        message: "网络异常，保存 115 生活事件设置失败。",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleAction = async (
    item: Pan115LifeOverviewItem,
    action: "poll_now" | "reset_circuit" | "enable_calendar",
  ) => {
    const storageId = item.connectedStorageId;
    if (busy !== null) return;
    if (rehearsalMode) {
      showNotice({
        kind: "error",
        storageId,
        message: "当前处于演练模式（MEDIA_TRACK_REHEARSAL=1），已禁用外网检测与状态恢复操作。",
      });
      return;
    }

    setBusy({ storageId, kind: action });
    try {
      const response = await fetch("/api/115/life", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          connectedStorageId: storageId,
          action,
        }),
      });
      const payload = (await response.json().catch(() => null)) as ApiResponsePayload | null;
      if (!response.ok || !payload) {
        showNotice({
          kind: "error",
          storageId,
          message: payload?.message || payload?.error || "执行 115 生活事件操作失败，请稍后重试。",
        });
        return;
      }

      applyServerItems(payload, storageId, action === "reset_circuit");
      showNotice({
        kind: payload.ok ? "success" : "error",
        storageId,
        message:
          payload.message ||
          payload.error ||
          (payload.ok ? "操作已完成。" : "操作未能完成，请检查网盘状态或冷却时间。"),
      });
      if (payload.ok) {
        router.refresh();
      }
    } catch {
      showNotice({
        kind: "error",
        storageId,
        message: "网络异常，请求 115 生活事件接口失败。",
      });
    } finally {
      setBusy(null);
    }
  };

  const activeCount = items.filter(
    (entry) => entry.cursor.enabled && entry.cursor.circuitState === "closed",
  ).length;
  const hasCircuitIssue = items.some(
    (entry) =>
      entry.cursor.circuitState === "paused" || entry.cursor.circuitState === "auth_failed",
  );

  return (
    <section id="pan115-life" className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Activity
              size={16}
              aria-hidden
              style={{ verticalAlign: "-2px", marginRight: 8 }}
            />
            115 生活事件流增量同步
          </h2>
          <p className="panel-note">
            基于 115 WebAPI 近实时感知目录与文件变动，经 10 秒防抖合并后增量触发 STRM 更新、局部扫库与媒体服务器刷新
          </p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {rehearsalMode ? (
            <span className="hub-badge tone-amber">演练模式 · 已禁用外网请求</span>
          ) : null}
          {autoPollDisabled ? (
            <span className="hub-badge tone-amber">手动按需模式</span>
          ) : null}
          {items.length === 0 ? (
            <span className="hub-badge tone-muted">未连接 115</span>
          ) : hasCircuitIssue ? (
            <span className="hub-badge tone-red">
              <ShieldAlert size={12} aria-hidden />
              存在熔断或掉线
            </span>
          ) : activeCount > 0 ? (
            <span className="hub-badge tone-green">
              <ShieldCheck size={12} aria-hidden />
              已开启 {activeCount} 块 115 盘
            </span>
          ) : (
            <span className="hub-badge tone-muted">默认已关闭</span>
          )}
          {items.length > 0 ? (
            <button
              type="button"
              className="secondary-button"
              style={{ padding: "4px 10px", fontSize: 12 }}
              onClick={() => void handleRefreshOverview()}
              disabled={busy !== null || refreshing}
              title="从服务器重新读取最新游标与冷却状态"
            >
              {refreshing ? (
                <LoaderCircle size={12} className="spin" aria-hidden />
              ) : (
                <RefreshCw size={12} aria-hidden />
              )}
              刷新状态
            </button>
          ) : null}
        </div>
      </div>

      {/* 通俗说明与防风控红线提示 */}
      <div className="selection-pref-caution" role="note" style={{ marginBottom: 16 }}>
        <TriangleAlert size={14} aria-hidden className="selection-pref-caution-icon" />
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span>
            <strong>安全与防风控说明：</strong>
            本功能<strong>默认关闭、按需开启</strong>，仅使用较安全的 115 WebAPI 通道（绝不请求高风险 App 端接口）。
            首次启用时只锚定当前最新事件水位，不会翻页回溯历史记录。
          </span>
          <span>
            一旦遇到 405 限流或风控拦截，系统会自动按 <strong>5 分钟 → 15 分钟 → 1 小时 → 6 小时</strong> 指数退避冷却，
            连续 5 次自动停机熔断（遇登录失效也会立即停止），保护主网盘正常转存；
            已知盲区（例如从 115 回收站还原文件不产生生活事件）仍由每日全量校对与库扫描兜底。
          </span>
          {autoPollDisabled ? (
            <span style={{ color: "var(--warning)" }}>
              当前已启用手动按需增量同步模式（已禁用后台周期轮询），您仍可使用下方「立即检测并拉取一次」触发防抖与增量联动。
            </span>
          ) : null}
          {rehearsalMode ? (
            <span style={{ color: "var(--warning)" }}>
              演练模式（MEDIA_TRACK_REHEARSAL=1）已开启：为防止触发外网请求，所有设置保存与即时拉取按钮均已锁定禁用。
            </span>
          ) : null}
        </div>
      </div>

      {notice && !notice.storageId ? (
        <div
          role="status"
          style={{
            marginBottom: 16,
            padding: "10px 14px",
            borderRadius: 8,
            background:
              notice.kind === "success"
                ? "rgba(30, 215, 96, 0.1)"
                : "rgba(243, 114, 127, 0.12)",
            border:
              notice.kind === "success"
                ? "1px solid rgba(30, 215, 96, 0.35)"
                : "1px solid rgba(243, 114, 127, 0.4)",
            color: notice.kind === "success" ? "var(--accent)" : "var(--negative)",
            fontSize: 13,
            lineHeight: 1.5,
          }}
        >
          {notice.message}
        </div>
      ) : null}

      {items.length === 0 ? (
        <div className="service-block">
          <div className="service-block-head">
            <h3 className="service-block-name">尚未连接 115 网盘</h3>
            <span className="service-pill is-off">待绑定</span>
          </div>
          <p className="service-block-summary">
            当前账号还没有可用的 115 网盘连接。请先前往「网盘连接」标签页扫码绑定 115 账号后，再回来按需开启生活事件流增量同步。
          </p>
          <div className="service-actions">
            <a
              href="/settings?tab=drives"
              className="secondary-button"
              onClick={(event) => {
                const tabBtn = document.getElementById("settings-tab-drives");
                if (tabBtn) {
                  event.preventDefault();
                  tabBtn.click();
                }
              }}
            >
              前往「网盘连接」绑定 115
            </a>
          </div>
        </div>
      ) : (
        items.map((item) => {
          const storageId = item.connectedStorageId;
          const cursor = item.cursor;
          const draft = drafts[storageId] ?? buildDraftFromItem(item);
          const badge = circuitBadgeInfo(cursor.circuitState, cursor.enabled);
          const isStorageBusy = busy?.storageId === storageId;
          const isAnyBusy = busy !== null;
          const statusSummary = formatPan115LifeStatusLabel(cursor);
          const totalWatched =
            item.watchedSummary.strmMappingCount +
            item.watchedSummary.scanRootCount +
            item.watchedSummary.acquisitionTargetCount;
          const itemNotice = notice?.storageId === storageId ? notice : null;

          return (
            <div key={storageId} className="service-block">
              <div className="service-block-head">
                <h3 className="service-block-name">{item.storageLabel}</h3>
                {item.storageStatus !== "active" ? (
                  <span className="service-pill is-warn">
                    网盘状态：{item.storageStatus === "frozen" ? "掉线（请重绑 115）" : item.storageStatus}
                  </span>
                ) : null}
                <span className={`hub-badge ${badge.toneClass}`}>{badge.label}</span>
              </div>

              <p className="service-block-summary">
                当前状态：{statusSummary}
                {cursor.cooldownUntil
                  ? ` · 冷却恢复时间：${formatIsoDateTime(cursor.cooldownUntil)}`
                  : ""}
                {cursor.consecutive405Count > 0
                  ? ` · 连续限流计数：${cursor.consecutive405Count} / 5`
                  : ""}
              </p>

              {/* 监控范围统计 */}
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: 8,
                  marginBottom: 10,
                }}
              >
                <span
                  className={`service-pill ${
                    item.watchedSummary.strmMappingCount > 0 ? "is-on" : "is-off"
                  }`}
                >
                  STRM 映射：{item.watchedSummary.strmMappingCount} 个
                </span>
                <span
                  className={`service-pill ${
                    item.watchedSummary.scanRootCount > 0 ? "is-on" : "is-off"
                  }`}
                >
                  扫描根目录：{item.watchedSummary.scanRootCount} 个
                </span>
                <span
                  className={`service-pill ${
                    item.watchedSummary.acquisitionTargetCount > 0 ? "is-on" : "is-off"
                  }`}
                >
                  落地感知目录：{item.watchedSummary.acquisitionTargetCount} 个
                </span>
              </div>

              {totalWatched === 0 ? (
                <p className="panel-note" style={{ marginBottom: 10 }}>
                  提示：当前此 115 盘暂未配置启用的 STRM 映射或已有库扫描根目录，开启后仅会记录游标水位，待配置对应目录后即会自动联动增量更新。
                </p>
              ) : null}

              {/* 游标水位与最近检测遥测 */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                  gap: "8px 14px",
                  padding: "10px 12px",
                  borderRadius: 8,
                  background: "var(--bg-raised)",
                  border: "1px solid var(--divider)",
                  fontSize: 12,
                  color: "var(--text-soft)",
                  marginBottom: 12,
                }}
              >
                <div>
                  <span style={{ color: "var(--text-muted)" }}>事件游标 ID：</span>
                  <span style={{ fontVariantNumeric: "tabular-nums" }}>
                    {cursor.lastEventId ?? "未建立（首次仅锚定基线）"}
                  </span>
                </div>
                <div>
                  <span style={{ color: "var(--text-muted)" }}>最新事件时间：</span>
                  <span>{formatUnixSeconds(cursor.lastEventTime)}</span>
                </div>
                <div>
                  <span style={{ color: "var(--text-muted)" }}>上次检测拉取：</span>
                  <span>{formatIsoDateTime(cursor.lastPolledAt, "尚未检测")}</span>
                </div>
                <div>
                  <span style={{ color: "var(--text-muted)" }}>上次成功同步：</span>
                  <span>
                    {cursor.lastSuccessAt
                      ? `${formatIsoDateTime(cursor.lastSuccessAt)}（本批 ${cursor.lastEventCount} 条）`
                      : "暂无有效变更"}
                  </span>
                </div>
              </div>

              {cursor.lastError ? (
                <div
                  role="alert"
                  style={{
                    marginBottom: 12,
                    padding: "8px 12px",
                    borderRadius: 6,
                    background: "rgba(243, 114, 127, 0.1)",
                    border: "1px solid rgba(243, 114, 127, 0.35)",
                    color: "var(--negative)",
                    fontSize: 12,
                    lineHeight: 1.5,
                  }}
                >
                  最近异常{cursor.lastErrorCode ? `（${cursor.lastErrorCode}）` : ""}：
                  {cursor.lastError}
                </div>
              ) : null}

              {itemNotice ? (
                <div
                  role="status"
                  style={{
                    marginBottom: 12,
                    padding: "8px 12px",
                    borderRadius: 6,
                    background:
                      itemNotice.kind === "success"
                        ? "rgba(30, 215, 96, 0.1)"
                        : "rgba(243, 114, 127, 0.12)",
                    border:
                      itemNotice.kind === "success"
                        ? "1px solid rgba(30, 215, 96, 0.35)"
                        : "1px solid rgba(243, 114, 127, 0.4)",
                    color:
                      itemNotice.kind === "success" ? "var(--accent)" : "var(--negative)",
                    fontSize: 12.5,
                    lineHeight: 1.5,
                  }}
                >
                  {itemNotice.message}
                </div>
              ) : null}

              {/* 参数表单 */}
              <div className="push-form">
                {!autoPollDisabled ? (
                  <label className="service-toggle">
                    <input
                      type="checkbox"
                      checked={draft.enabled}
                      onChange={(event) =>
                        updateDraft(storageId, (cur) => ({
                          ...cur,
                          enabled: event.target.checked,
                        }))
                      }
                      disabled={isAnyBusy || rehearsalMode}
                      aria-label={`开启 ${item.storageLabel} 115 生活事件流自动轮询`}
                    />
                    <span>开启后台增量轮询（默认关闭；重新开启会自动清除历史冷却计数）</span>
                  </label>
                ) : null}

                <div className="media-server-pair">
                  <label className="push-field">
                    <span className="push-label">
                      轮询间隔秒数（{MIN_PAN115_LIFE_POLL_SECONDS} ~ {MAX_PAN115_LIFE_POLL_SECONDS}，默认 {DEFAULT_PAN115_LIFE_POLL_SECONDS}）
                    </span>
                    <input
                      type="number"
                      className="setting-control"
                      min={MIN_PAN115_LIFE_POLL_SECONDS}
                      max={MAX_PAN115_LIFE_POLL_SECONDS}
                      step={1}
                      value={draft.pollIntervalSeconds}
                      onChange={(event) =>
                        updateDraft(storageId, (cur) => ({
                          ...cur,
                          pollIntervalSeconds: event.target.value,
                        }))
                      }
                      disabled={isAnyBusy || rehearsalMode}
                      aria-label={`${item.storageLabel} 轮询间隔秒数`}
                    />
                  </label>

                  <label className="push-field">
                    <span className="push-label">
                      防抖合并窗口秒数（{MIN_PAN115_LIFE_DEBOUNCE_SECONDS} ~ {MAX_PAN115_LIFE_DEBOUNCE_SECONDS}，默认 {DEFAULT_PAN115_LIFE_DEBOUNCE_SECONDS}）
                    </span>
                    <input
                      type="number"
                      className="setting-control"
                      min={MIN_PAN115_LIFE_DEBOUNCE_SECONDS}
                      max={MAX_PAN115_LIFE_DEBOUNCE_SECONDS}
                      step={1}
                      value={draft.debounceSeconds}
                      onChange={(event) =>
                        updateDraft(storageId, (cur) => ({
                          ...cur,
                          debounceSeconds: event.target.value,
                        }))
                      }
                      disabled={isAnyBusy || rehearsalMode}
                      aria-label={`${item.storageLabel} 防抖合并窗口秒数`}
                    />
                  </label>
                </div>

                <div className="service-actions">
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => void handleSave(item)}
                    disabled={isAnyBusy || rehearsalMode}
                  >
                    {isStorageBusy && busy?.kind === "save" ? (
                      <LoaderCircle size={14} className="spin" aria-hidden />
                    ) : (
                      <Check size={14} aria-hidden />
                    )}
                    保存设置
                  </button>

                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => void handleAction(item, "poll_now")}
                    disabled={isAnyBusy || rehearsalMode}
                  >
                    {isStorageBusy && busy?.kind === "poll_now" ? (
                      <LoaderCircle size={14} className="spin" aria-hidden />
                    ) : (
                      <Play size={14} aria-hidden />
                    )}
                    立即检测并拉取一次
                  </button>

                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => void handleAction(item, "enable_calendar")}
                    disabled={isAnyBusy || rehearsalMode}
                    title="向 115 发送开启生活记录开关请求（若在 115 官网曾关闭操作记录会导致列表长期为空）"
                  >
                    {isStorageBusy && busy?.kind === "enable_calendar" ? (
                      <LoaderCircle size={14} className="spin" aria-hidden />
                    ) : (
                      <Sparkles size={14} aria-hidden />
                    )}
                    开启 115 生活开关
                  </button>

                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => void handleAction(item, "reset_circuit")}
                    disabled={isAnyBusy || rehearsalMode}
                  >
                    {isStorageBusy && busy?.kind === "reset_circuit" ? (
                      <LoaderCircle size={14} className="spin" aria-hidden />
                    ) : (
                      <RotateCcw size={14} aria-hidden />
                    )}
                    解除冷却恢复
                  </button>
                </div>
              </div>
            </div>
          );
        })
      )}
    </section>
  );
}
