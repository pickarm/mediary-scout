"use client";

import Image from "next/image";
import {
  Check,
  Link2,
  LoaderCircle,
  Play,
  QrCode,
  RefreshCw,
  RotateCcw,
  Trash2,
  Wifi,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  beginDoubanQrLoginAction,
  bindDoubanUnmatchedAction,
  listDoubanSyncItemsAction,
  pollDoubanQrLoginAction,
  resetDoubanSyncItemAction,
  saveDoubanWishConfigAction,
  syncDoubanWishNowAction,
  testDoubanConnectionAction,
} from "../lib/douban-actions";
import type {
  DoubanAuthMode,
  DoubanWishConfigPatch,
  DoubanWishConfigRuntimeView,
  DoubanWishSyncItemRecord,
  DoubanWishSyncStatus,
} from "../lib/douban-types";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";

type AccessTrack = "qr" | "cookie" | "public_uid";
type QrPhase = "idle" | "starting" | "waiting" | "scanned" | "confirmed" | "expired" | "error";
type Notice = { kind: "success" | "error"; message: string };
type StatusFilter = "all" | DoubanWishSyncStatus;

const POLL_INTERVAL_MS = 2_000;

const STATUS_FILTERS: readonly { value: StatusFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "unmatched", label: "待手动绑定" },
  { value: "queued", label: "已入队" },
  { value: "reserved", label: "已预定" },
  { value: "already_in_library", label: "已在库" },
  { value: "failed", label: "失败" },
  { value: "skipped", label: "已跳过" },
];

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "尚未同步";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function accountStatusDisplay(config: DoubanWishConfigRuntimeView): {
  label: string;
  tone: string;
} {
  if (config.authExpired || config.lastStatus === "auth_expired") {
    return { label: "登录已失效", tone: "tone-amber" };
  }
  switch (config.lastStatus) {
    case "ok":
      return { label: "上次同步正常", tone: "tone-green" };
    case "blocked":
      return { label: "风控冷却中", tone: "tone-red" };
    case "error":
      return { label: "同步出错", tone: "tone-red" };
    default:
      return { label: config.enabled ? "待首次同步" : "未开启", tone: "tone-muted" };
  }
}

function itemStatusDisplay(status: DoubanWishSyncStatus): {
  label: string;
  tone: string;
} {
  switch (status) {
    case "queued":
      return { label: "已入队", tone: "tone-green" };
    case "reserved":
      return { label: "已预定", tone: "tone-blue" };
    case "already_in_library":
      return { label: "已在库", tone: "tone-indigo" };
    case "unmatched":
      return { label: "待手动绑定", tone: "tone-amber" };
    case "failed":
      return { label: "失败", tone: "tone-red" };
    case "skipped":
      return { label: "已跳过", tone: "tone-muted" };
  }
}

function resolveInitialTrack(config: DoubanWishConfigRuntimeView): AccessTrack {
  if (config.authMode === "public_uid") return "public_uid";
  if (config.hasCookie) return "cookie";
  return "qr";
}

export function DoubanWishSettings({
  initialConfig,
  initialItems,
  storages,
}: {
  initialConfig: DoubanWishConfigRuntimeView;
  initialItems: DoubanWishSyncItemRecord[];
  storages: readonly { id: string; label: string }[];
}) {
  const router = useRouter();
  const [config, setConfig] = useState<DoubanWishConfigRuntimeView>(initialConfig);
  const [items, setItems] = useState<DoubanWishSyncItemRecord[]>(initialItems);
  const [enabled, setEnabled] = useState<boolean>(initialConfig.enabled);
  const [track, setTrack] = useState<AccessTrack>(() => resolveInitialTrack(initialConfig));
  const [uid, setUid] = useState<string>(initialConfig.uid);
  const [cookieInput, setCookieInput] = useState<string>("");
  const [targetStorageId, setTargetStorageId] = useState<string>(
    initialConfig.targetStorageId ?? "",
  );
  const [firstSyncLimit, setFirstSyncLimit] = useState<string>(
    String(initialConfig.firstSyncLimit),
  );
  const [syncIntervalHours, setSyncIntervalHours] = useState<string>(
    String(initialConfig.syncIntervalHours),
  );

  const [busy, setBusy] = useState<
    "save" | "clear_cookie" | "test" | "sync" | "refresh_items" | null
  >(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const [qrPhase, setQrPhase] = useState<QrPhase>("idle");
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const pollGeneration = useRef(0);
  const formDirtyRef = useRef(false);

  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const statusFilterRef = useRef<StatusFilter>("all");
  const itemsRequestGenRef = useRef(0);
  const [bindingDoubanId, setBindingDoubanId] = useState<string | null>(null);
  const [bindTmdbId, setBindTmdbId] = useState<string>("");
  const [bindMediaType, setBindMediaType] = useState<"movie" | "tv">("movie");
  const [bindSeason, setBindSeason] = useState<string>("1");
  const [itemBusyId, setItemBusyId] = useState<string | null>(null);
  const [itemNotice, setItemNotice] = useState<Notice | null>(null);

  useEffect(() => {
    setConfig(initialConfig);
    if (!formDirtyRef.current) {
      setEnabled(initialConfig.enabled);
      setTrack(resolveInitialTrack(initialConfig));
      setUid(initialConfig.uid);
      setTargetStorageId(initialConfig.targetStorageId ?? "");
      setFirstSyncLimit(String(initialConfig.firstSyncLimit));
      setSyncIntervalHours(String(initialConfig.syncIntervalHours));
    }
  }, [initialConfig]);

  useEffect(() => {
    if (statusFilterRef.current === "all") {
      itemsRequestGenRef.current += 1;
      setItems(initialItems);
    }
  }, [initialItems]);

  useEffect(() => () => {
    pollGeneration.current += 1;
  }, []);

  const stopQrPolling = (nextPhase: QrPhase = "idle") => {
    pollGeneration.current += 1;
    setQrDataUrl(null);
    setQrPhase(nextPhase);
  };

  const applyConfig = (next: DoubanWishConfigRuntimeView) => {
    setConfig(next);
    setEnabled(next.enabled);
    setUid(next.uid);
    setTargetStorageId(next.targetStorageId ?? "");
    setFirstSyncLimit(String(next.firstSyncLimit));
    setSyncIntervalHours(String(next.syncIntervalHours));
  };

  const reloadFilteredItems = async (
    activeFilter: StatusFilter,
    fallbackItems?: DoubanWishSyncItemRecord[],
  ): Promise<void> => {
    if (activeFilter === "all") {
      if (fallbackItems) {
        itemsRequestGenRef.current += 1;
        setItems(fallbackItems);
      }
      return;
    }

    const reqGen = ++itemsRequestGenRef.current;
    const filteredOutcome = await runAction(
      () => listDoubanSyncItemsAction({ status: activeFilter, limit: 100 }),
      (msg) => setItemNotice({ kind: "error", message: msg }),
    );
    if (itemsRequestGenRef.current !== reqGen) return;

    if (filteredOutcome.ok && filteredOutcome.value.success && filteredOutcome.value.items) {
      setItems(filteredOutcome.value.items);
      return;
    }

    if (fallbackItems) {
      setItems(fallbackItems.filter((item) => item.status === activeFilter));
    }
  };

  const handleTrackChange = (nextTrack: AccessTrack) => {
    if (busy !== null || itemBusyId !== null) return;
    if (nextTrack !== track) {
      formDirtyRef.current = true;
    }
    setTrack(nextTrack);
    if (nextTrack !== "qr" && qrPhase !== "idle") {
      stopQrPolling();
    }
  };

  const resolvedAuthMode = (): DoubanAuthMode =>
    track === "public_uid" ? "public_uid" : "cookie";

  const saveConfig = async () => {
    if (busy !== null || itemBusyId !== null) return;
    const parsedLimit = Number(firstSyncLimit);
    if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
      setNotice({ kind: "error", message: "首次全量同步上限必须为正整数（建议 10～2000）。" });
      return;
    }
    const parsedInterval = Number(syncIntervalHours);
    if (!Number.isInteger(parsedInterval) || parsedInterval <= 0) {
      setNotice({ kind: "error", message: "同步间隔小时数必须为正整数（建议 1～168）。" });
      return;
    }

    setBusy("save");
    setNotice(null);

    const authMode = resolvedAuthMode();
    const patch: DoubanWishConfigPatch = {
      enabled,
      authMode,
      uid: uid.trim(),
      targetStorageId: targetStorageId || null,
      firstSyncLimit: parsedLimit,
      syncIntervalHours: parsedInterval,
      ...(authMode === "cookie" && cookieInput.trim() ? { cookie: cookieInput.trim() } : {}),
    };

    const outcome = await runAction(
      () => saveDoubanWishConfigAction(patch),
      (msg) => setNotice({ kind: "error", message: msg }),
    );
    setBusy(null);
    if (!outcome.ok) return;

    if (!outcome.value.success || !outcome.value.config) {
      setNotice({ kind: "error", message: outcome.value.message });
      return;
    }

    formDirtyRef.current = false;
    applyConfig(outcome.value.config);
    setCookieInput("");
    setNotice({ kind: "success", message: outcome.value.message });
    router.refresh();
  };

  const clearCookie = async () => {
    if (busy !== null || itemBusyId !== null) return;
    setBusy("clear_cookie");
    setNotice(null);

    const outcome = await runAction(
      () => saveDoubanWishConfigAction({ clearCookie: true }),
      (msg) => setNotice({ kind: "error", message: msg }),
    );
    setBusy(null);
    if (!outcome.ok) return;

    if (!outcome.value.success || !outcome.value.config) {
      setNotice({ kind: "error", message: outcome.value.message });
      return;
    }

    formDirtyRef.current = false;
    applyConfig(outcome.value.config);
    setCookieInput("");
    setNotice({ kind: "success", message: outcome.value.message });
    router.refresh();
  };

  const testConnection = async () => {
    if (busy !== null || itemBusyId !== null) return;
    setBusy("test");
    setNotice(null);

    const authMode = resolvedAuthMode();
    const outcome = await runAction(
      () =>
        testDoubanConnectionAction({
          authMode,
          ...(uid.trim() ? { uid: uid.trim() } : {}),
          ...(authMode === "cookie" && cookieInput.trim() ? { cookie: cookieInput.trim() } : {}),
        }),
      (msg) => setNotice({ kind: "error", message: msg }),
    );
    setBusy(null);
    if (!outcome.ok) return;

    setNotice({
      kind: outcome.value.success ? "success" : "error",
      message: outcome.value.message,
    });
  };

  const beginQrLogin = async () => {
    if (busy !== null || itemBusyId !== null || qrPhase === "starting") return;
    const generation = (pollGeneration.current += 1);
    setQrDataUrl(null);
    setQrPhase("starting");
    setNotice(null);

    const outcome = await runAction(
      () => beginDoubanQrLoginAction(),
      (msg) => setNotice({ kind: "error", message: msg }),
    );
    if (pollGeneration.current !== generation) return;
    if (!outcome.ok) {
      setQrDataUrl(null);
      setQrPhase("error");
      return;
    }
    if (!outcome.value.success || !outcome.value.token || !outcome.value.qrcodeDataUrl) {
      setQrDataUrl(null);
      setQrPhase("error");
      setNotice({
        kind: "error",
        message:
          outcome.value.message || "生成豆瓣登录二维码失败，请稍后重试或改用手动粘贴 Cookie。",
      });
      return;
    }

    const sessionToken = outcome.value.token;
    setQrDataUrl(outcome.value.qrcodeDataUrl);
    setQrPhase("waiting");

    while (pollGeneration.current === generation) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      if (pollGeneration.current !== generation) return;

      const pollOutcome = await runAction(
        () => pollDoubanQrLoginAction(sessionToken),
        (msg) => setNotice({ kind: "error", message: msg }),
      );
      if (pollGeneration.current !== generation) return;
      if (!pollOutcome.ok) {
        stopQrPolling("error");
        return;
      }

      const poll = pollOutcome.value;
      if (poll.status === "waiting") continue;
      if (poll.status === "scanned") {
        setQrPhase("scanned");
        continue;
      }
      if (poll.status === "confirmed") {
        stopQrPolling("confirmed");
        formDirtyRef.current = false;
        if (poll.config) {
          applyConfig(poll.config);
        }
        setCookieInput("");
        setNotice({ kind: "success", message: poll.message });
        router.refresh();
        return;
      }
      if (poll.status === "expired") {
        stopQrPolling("expired");
        setNotice({ kind: "error", message: poll.message });
        return;
      }
      stopQrPolling("error");
      setNotice({ kind: "error", message: poll.message });
      return;
    }
  };

  const syncNow = async (ignoreCooldown = false) => {
    if (busy !== null || itemBusyId !== null) return;
    setBusy("sync");
    setNotice(null);

    const outcome = await runAction(
      () => syncDoubanWishNowAction(ignoreCooldown ? { ignoreCooldown: true } : undefined),
      (msg) => setNotice({ kind: "error", message: msg }),
    );
    if (!outcome.ok) {
      setBusy(null);
      return;
    }

    if (outcome.value.config) {
      if (formDirtyRef.current) {
        setConfig(outcome.value.config);
      } else {
        applyConfig(outcome.value.config);
      }
    }

    await reloadFilteredItems(statusFilterRef.current, outcome.value.items);
    setBusy(null);

    setNotice({
      kind: outcome.value.success ? "success" : "error",
      message: outcome.value.message,
    });
    router.refresh();
  };

  const refreshItems = async (nextFilter: StatusFilter = statusFilterRef.current) => {
    if (busy !== null || itemBusyId !== null) return;
    const reqGen = ++itemsRequestGenRef.current;
    setBusy("refresh_items");
    setItemNotice(null);

    const outcome = await runAction(
      () =>
        listDoubanSyncItemsAction({
          ...(nextFilter !== "all" ? { status: nextFilter } : {}),
          limit: 100,
        }),
      (msg) => setItemNotice({ kind: "error", message: msg }),
    );
    setBusy(null);
    if (!outcome.ok || itemsRequestGenRef.current !== reqGen) return;

    if (!outcome.value.success || !outcome.value.items) {
      setItemNotice({ kind: "error", message: outcome.value.message });
      return;
    }
    setItems(outcome.value.items);
  };

  const handleFilterClick = (nextFilter: StatusFilter) => {
    if (busy !== null || itemBusyId !== null) return;
    statusFilterRef.current = nextFilter;
    setStatusFilter(nextFilter);
    void refreshItems(nextFilter);
  };

  const openBindForm = (item: DoubanWishSyncItemRecord) => {
    if (busy !== null || itemBusyId !== null) return;
    setBindingDoubanId(item.doubanId);
    setBindTmdbId(item.tmdbId ? String(item.tmdbId) : "");
    setBindMediaType(item.mediaType ?? "movie");
    setBindSeason(item.seasonNumber ? String(item.seasonNumber) : "1");
    setItemNotice(null);
  };

  const submitManualBind = async (doubanId: string) => {
    if (busy !== null || itemBusyId !== null) return;
    const parsedTmdbId = Number(bindTmdbId.trim());
    if (!Number.isInteger(parsedTmdbId) || parsedTmdbId <= 0) {
      setItemNotice({ kind: "error", message: "请输入有效的正整数 TMDB ID。" });
      return;
    }
    let parsedSeason: number | null = null;
    if (bindMediaType === "tv") {
      const s = Number(bindSeason.trim() || "1");
      if (!Number.isInteger(s) || s <= 0) {
        setItemNotice({ kind: "error", message: "剧集季号必须为正整数。" });
        return;
      }
      parsedSeason = s;
    }

    setItemBusyId(doubanId);
    setItemNotice(null);
    const outcome = await runAction(
      () =>
        bindDoubanUnmatchedAction({
          doubanId,
          tmdbId: parsedTmdbId,
          mediaType: bindMediaType,
          ...(bindMediaType === "tv" ? { seasonNumber: parsedSeason } : {}),
        }),
      (msg) => setItemNotice({ kind: "error", message: msg }),
    );
    if (!outcome.ok) {
      setItemBusyId(null);
      return;
    }

    if (!outcome.value.success) {
      setItemBusyId(null);
      setItemNotice({ kind: "error", message: outcome.value.message });
      return;
    }

    await reloadFilteredItems(statusFilterRef.current, outcome.value.items);
    setItemBusyId(null);
    setBindingDoubanId(null);
    setBindTmdbId("");
    setItemNotice({ kind: "success", message: outcome.value.message });
    router.refresh();
  };

  const resetSyncItem = async (doubanId: string) => {
    if (busy !== null || itemBusyId !== null) return;
    setItemBusyId(doubanId);
    setItemNotice(null);

    const outcome = await runAction(
      () => resetDoubanSyncItemAction(doubanId),
      (msg) => setItemNotice({ kind: "error", message: msg }),
    );
    if (!outcome.ok) {
      setItemBusyId(null);
      return;
    }

    if (!outcome.value.success) {
      setItemBusyId(null);
      setItemNotice({ kind: "error", message: outcome.value.message });
      return;
    }

    await reloadFilteredItems(statusFilterRef.current, outcome.value.items);
    setItemBusyId(null);
    if (bindingDoubanId === doubanId) {
      setBindingDoubanId(null);
    }
    setItemNotice({ kind: "success", message: outcome.value.message });
    router.refresh();
  };

  const isAnyBusy = busy !== null || itemBusyId !== null;

  const statusBadge = accountStatusDisplay(config);
  const cooldownActive =
    Boolean(config.cooldownUntil) && Date.parse(config.cooldownUntil ?? "") > Date.now();
  const visibleItems =
    statusFilter === "all"
      ? items
      : items.filter((item) => item.status === statusFilter);

  return (
    <div className="push-form">
      <div
        style={{
          padding: "12px 14px",
          borderRadius: 10,
          background: "var(--bg-raised)",
          border: "1px solid var(--divider)",
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <span style={{ fontSize: 13, color: "var(--text-soft)" }}>
            当前凭证：{config.hasCookie ? (config.cookieHint ?? "已保存 Cookie") : config.uid ? `公开 UID（${config.uid}）` : "尚未配置"}
            {config.nickname ? ` · ${config.nickname}` : ""}
          </span>
          <span className={`hub-badge ${statusBadge.tone}`}>{statusBadge.label}</span>
        </div>
        <div style={{ fontSize: 12, color: "var(--text-muted)", display: "flex", flexWrap: "wrap", gap: 12 }}>
          <span>上次同步：{formatDateTime(config.lastSyncedAt)}</span>
          {config.lastSummary ? (
            <span>
              扫描 {config.lastSummary.scanned} · 入队 {config.lastSummary.queued} · 预定{" "}
              {config.lastSummary.reserved} · 已在库 {config.lastSummary.alreadyInLibrary} · 待绑定{" "}
              {config.lastSummary.unmatched}
              {config.lastSummary.failed > 0 ? ` · 失败 ${config.lastSummary.failed}` : ""}
            </span>
          ) : null}
        </div>
        {config.lastMessage ? (
          <p
            className="panel-note"
            style={{
              margin: 0,
              color:
                config.authExpired || config.lastStatus === "blocked" || config.lastStatus === "error"
                  ? "var(--warning)"
                  : "var(--text-muted)",
            }}
          >
            {config.lastMessage}
          </p>
        ) : null}
        {cooldownActive && config.cooldownUntil ? (
          <p className="panel-note" style={{ margin: 0, color: "var(--negative)" }}>
            触发风控冷却，预计冷却截止：{formatDateTime(config.cooldownUntil)}
          </p>
        ) : null}
      </div>

      <label className="service-toggle">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => {
            formDirtyRef.current = true;
            setEnabled(event.target.checked);
          }}
          disabled={isAnyBusy}
        />
        <span>启用豆瓣「想看」定时自动同步（默认每 {config.syncIntervalHours} 小时巡检一次）</span>
      </label>

      <div className="push-field">
        <span className="push-label">接入方式</span>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <button
            type="button"
            className={`filter-pill ${track === "qr" ? "is-active" : ""}`}
            onClick={() => handleTrackChange("qr")}
            disabled={isAnyBusy}
          >
            豆瓣 App 扫码登录
          </button>
          <button
            type="button"
            className={`filter-pill ${track === "cookie" ? "is-active" : ""}`}
            onClick={() => handleTrackChange("cookie")}
            disabled={isAnyBusy}
          >
            手动粘贴 Cookie
          </button>
          <button
            type="button"
            className={`filter-pill ${track === "public_uid" ? "is-active" : ""}`}
            onClick={() => handleTrackChange("public_uid")}
            disabled={isAnyBusy}
          >
            仅填公开 UID（RSS 兜底）
          </button>
        </div>
      </div>

      {track === "qr" ? (
        <div className="qr-connect">
          <div className="qr-connect-controls">
            <button
              type="button"
              className="primary-button"
              onClick={() => void beginQrLogin()}
              disabled={isAnyBusy || qrPhase === "starting"}
            >
              {qrPhase === "starting" ? (
                <LoaderCircle size={14} className="spin" aria-hidden />
              ) : qrDataUrl ? (
                <RefreshCw size={14} aria-hidden />
              ) : (
                <QrCode size={14} aria-hidden />
              )}
              {qrPhase === "starting" ? "获取中…" : qrDataUrl ? "重新生成二维码" : "生成登录二维码"}
            </button>
            {config.hasCookie ? (
              <button
                type="button"
                className="secondary-button"
                onClick={() => void clearCookie()}
                disabled={isAnyBusy}
              >
                {busy === "clear_cookie" ? (
                  <LoaderCircle size={14} className="spin" aria-hidden />
                ) : (
                  <Trash2 size={14} aria-hidden />
                )}
                清除已存 Cookie
              </button>
            ) : null}
          </div>
          <p className="qr-hint">
            使用豆瓣 App 扫码登录，确认后仅在服务端加密保存 Cookie（{config.cookieMasked ?? "未保存"}），不会向页面回传明文凭证。
          </p>
          {qrDataUrl ? (
            <div className="qr-frame">
              <Image
                src={qrDataUrl}
                alt="豆瓣 App 登录二维码"
                width={180}
                height={180}
                unoptimized
              />
              <span className={`qr-status ${qrPhase === "scanned" ? "scanned" : ""}`}>
                {qrPhase === "scanned"
                  ? "已扫码，请在豆瓣 App 中确认登录"
                  : "请使用豆瓣 App 扫描二维码"}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      {track === "cookie" ? (
        <div className="push-field">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <span className="push-label">
              豆瓣登录 Cookie {config.cookieMasked ? `（当前已保存：${config.cookieMasked}）` : ""}
            </span>
            {config.hasCookie ? (
              <button
                type="button"
                className="secondary-button"
                onClick={() => void clearCookie()}
                disabled={isAnyBusy}
              >
                {busy === "clear_cookie" ? (
                  <LoaderCircle size={14} className="spin" aria-hidden />
                ) : (
                  <Trash2 size={14} aria-hidden />
                )}
                清除 Cookie
              </button>
            ) : null}
          </div>
          <textarea
            className="setting-textarea"
            aria-label="豆瓣登录 Cookie"
            value={cookieInput}
            onChange={(event) => {
              formDirtyRef.current = true;
              setCookieInput(event.target.value);
            }}
            placeholder={
              config.hasCookie
                ? `已保存凭证（${config.cookieMasked ?? "已脱敏"}），留空保留原凭证；如需更换请粘贴完整 Cookie`
                : "粘贴浏览器请求头中的 Cookie（含 dbcl2=...; ck=...; bid=...）"
            }
            disabled={isAnyBusy}
          />
        </div>
      ) : null}

      <div className="media-server-pair">
        <label className="push-field">
          <span className="push-label">豆瓣 UID（公开主页标识）</span>
          <input
            className="setting-control"
            type="text"
            aria-label="豆瓣 UID"
            autoComplete="off"
            value={uid}
            onChange={(event) => {
              formDirtyRef.current = true;
              setUid(event.target.value);
            }}
            placeholder={
              track === "public_uid"
                ? "必填：数字 UID 或个性域名（仅抓取公开可见想看）"
                : "可选：Cookie 含 dbcl2 时可自动提取"
            }
            disabled={isAnyBusy}
          />
        </label>

        <label className="push-field">
          <span className="push-label">自动入队目标网盘</span>
          <select
            className="setting-control"
            aria-label="自动入队目标网盘"
            value={targetStorageId}
            onChange={(event) => {
              formDirtyRef.current = true;
              setTargetStorageId(event.target.value);
            }}
            disabled={isAnyBusy}
          >
            <option value="">自动使用主活跃网盘</option>
            {storages.map((storage) => (
              <option key={storage.id} value={storage.id}>
                {storage.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="media-server-pair">
        <label className="push-field">
          <span className="push-label">首次全量同步上限（10～2000 条）</span>
          <input
            className="setting-control"
            type="number"
            min={10}
            max={2000}
            aria-label="首次全量同步上限"
            value={firstSyncLimit}
            onChange={(event) => {
              formDirtyRef.current = true;
              setFirstSyncLimit(event.target.value);
            }}
            disabled={isAnyBusy}
          />
        </label>

        <label className="push-field">
          <span className="push-label">自动同步间隔（1～168 小时）</span>
          <input
            className="setting-control"
            type="number"
            min={1}
            max={168}
            aria-label="自动同步间隔小时"
            value={syncIntervalHours}
            onChange={(event) => {
              formDirtyRef.current = true;
              setSyncIntervalHours(event.target.value);
            }}
            disabled={isAnyBusy}
          />
        </label>
      </div>

      <div className="service-actions">
        <button
          type="button"
          className="primary-button"
          onClick={() => void saveConfig()}
          disabled={isAnyBusy}
        >
          {busy === "save" ? (
            <LoaderCircle size={14} className="spin" aria-hidden />
          ) : (
            <Check size={14} aria-hidden />
          )}
          {busy === "save" ? "保存中…" : "保存配置"}
        </button>

        <button
          type="button"
          className="secondary-button"
          onClick={() => void testConnection()}
          disabled={isAnyBusy}
        >
          {busy === "test" ? (
            <LoaderCircle size={14} className="spin" aria-hidden />
          ) : (
            <Wifi size={14} aria-hidden />
          )}
          {busy === "test" ? "测试中…" : "测试连接"}
        </button>

        <button
          type="button"
          className="secondary-button"
          onClick={() => void syncNow(false)}
          disabled={isAnyBusy}
        >
          {busy === "sync" ? (
            <LoaderCircle size={14} className="spin" aria-hidden />
          ) : (
            <Play size={14} aria-hidden />
          )}
          {busy === "sync" ? "同步中…" : "立即同步"}
        </button>

        {cooldownActive ? (
          <button
            type="button"
            className="ghost-button"
            onClick={() => void syncNow(true)}
            disabled={isAnyBusy}
          >
            忽略冷却重试
          </button>
        ) : null}

        {notice ? (
          <p
            className="panel-note"
            role={notice.kind === "error" ? "alert" : "status"}
            style={{
              width: "100%",
              margin: "4px 0 0",
              color: notice.kind === "error" ? "var(--negative)" : "var(--accent)",
            }}
          >
            {notice.message}
          </p>
        ) : null}
      </div>

      <div className="service-block">
        <div className="service-block-head">
          <div>
            <h3 className="service-block-name">同步记录与待手动绑定（{visibleItems.length} 条）</h3>
            <p className="panel-note">
              连续遇到 10 条已记录条目会自动提前停止；未能确认的片源会列在此处等待手动绑定 TMDB。
            </p>
          </div>
          <button
            type="button"
            className="ghost-button"
            onClick={() => void refreshItems(statusFilter)}
            disabled={isAnyBusy}
          >
            {busy === "refresh_items" ? (
              <LoaderCircle size={14} className="spin" aria-hidden />
            ) : (
              <RefreshCw size={14} aria-hidden />
            )}
            刷新
          </button>
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10, marginBottom: 12 }}>
          {STATUS_FILTERS.map((filter) => (
            <button
              key={filter.value}
              type="button"
              className={`filter-pill ${statusFilter === filter.value ? "is-active" : ""}`}
              onClick={() => handleFilterClick(filter.value)}
              disabled={isAnyBusy}
            >
              {filter.label}
            </button>
          ))}
        </div>

        {itemNotice ? (
          <p
            className="panel-note"
            role={itemNotice.kind === "error" ? "alert" : "status"}
            style={{
              marginBottom: 10,
              color: itemNotice.kind === "error" ? "var(--negative)" : "var(--accent)",
            }}
          >
            {itemNotice.message}
          </p>
        ) : null}

        {visibleItems.length === 0 ? (
          <p className="panel-note" style={{ margin: "8px 0" }}>
            暂无符合条件的豆瓣同步记录。
          </p>
        ) : (
          <div className="account-admin">
            {visibleItems.map((item) => {
              const badge = itemStatusDisplay(item.status);
              const isBinding = bindingDoubanId === item.doubanId;
              const isItemBusy = itemBusyId === item.doubanId;
              const isRowDisabled = isItemBusy || isAnyBusy;
              return (
                <div key={item.doubanId} className="account-admin-row">
                  <div className="account-admin-info" style={{ minWidth: 0, flex: "1 1 280px" }}>
                    <span className="account-admin-name">
                      {item.title}
                      {item.year ? ` (${item.year})` : ""}
                    </span>
                    <span className="account-admin-meta">
                      豆瓣 #{item.doubanId}
                      {item.tmdbId
                        ? ` · TMDB #${item.tmdbId}（${
                            item.mediaType === "tv"
                              ? `剧集 第 ${item.seasonNumber ?? 1} 季`
                              : "电影"
                          }）`
                        : ""}
                      {item.workflowRunId ? ` · 任务 ${item.workflowRunId}` : ""}
                      {` · ${formatDateTime(item.syncedAt)}`}
                    </span>
                    {item.note ? (
                      <p className="panel-note" style={{ margin: "2px 0 0", width: "100%" }}>
                        {item.note}
                      </p>
                    ) : null}
                  </div>

                  <div
                    className="account-admin-action"
                    style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
                  >
                    <span className={`hub-badge ${badge.tone}`}>{badge.label}</span>
                    {item.status === "unmatched" ? (
                      <button
                        type="button"
                        className="ghost-button"
                        onClick={() =>
                          isBinding ? setBindingDoubanId(null) : openBindForm(item)
                        }
                        disabled={isRowDisabled}
                      >
                        <Link2 size={13} aria-hidden />
                        {isBinding ? "收起" : "手动绑定"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="ghost-button"
                      onClick={() => void resetSyncItem(item.doubanId)}
                      disabled={isRowDisabled}
                    >
                      {isItemBusy ? (
                        <LoaderCircle size={13} className="spin" aria-hidden />
                      ) : (
                        <RotateCcw size={13} aria-hidden />
                      )}
                      重置重试
                    </button>
                  </div>

                  {isBinding ? (
                    <div
                      style={{
                        width: "100%",
                        marginTop: 8,
                        paddingTop: 8,
                        borderTop: "1px solid var(--divider)",
                        display: "flex",
                        flexWrap: "wrap",
                        gap: 8,
                        alignItems: "center",
                      }}
                    >
                      <input
                        className="setting-control"
                        type="number"
                        min={1}
                        aria-label={`${item.title} 的 TMDB ID`}
                        placeholder="TMDB ID（如 27205）"
                        value={bindTmdbId}
                        onChange={(event) => setBindTmdbId(event.target.value)}
                        style={{ width: 170 }}
                        disabled={isRowDisabled}
                      />
                      <select
                        className="setting-control"
                        aria-label={`${item.title} 的媒体类型`}
                        value={bindMediaType}
                        onChange={(event) =>
                          setBindMediaType(event.target.value === "tv" ? "tv" : "movie")
                        }
                        style={{ width: 120 }}
                        disabled={isRowDisabled}
                      >
                        <option value="movie">电影</option>
                        <option value="tv">剧集</option>
                      </select>
                      {bindMediaType === "tv" ? (
                        <input
                          className="setting-control"
                          type="number"
                          min={1}
                          aria-label={`${item.title} 的季号`}
                          placeholder="季号"
                          value={bindSeason}
                          onChange={(event) => setBindSeason(event.target.value)}
                          style={{ width: 96 }}
                          disabled={isRowDisabled}
                        />
                      ) : null}
                      <button
                        type="button"
                        className="primary-button"
                        onClick={() => void submitManualBind(item.doubanId)}
                        disabled={isRowDisabled}
                      >
                        {isItemBusy ? (
                          <LoaderCircle size={14} className="spin" aria-hidden />
                        ) : (
                          "确认绑定并入队"
                        )}
                      </button>
                      <button
                        type="button"
                        className="ghost-button"
                        onClick={() => setBindingDoubanId(null)}
                        disabled={isRowDisabled}
                      >
                        取消
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
