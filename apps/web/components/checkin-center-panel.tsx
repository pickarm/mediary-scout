"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CalendarClock,
  Check,
  ExternalLink,
  LoaderCircle,
  Play,
  RefreshCw,
  ShieldCheck,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import {
  CHECKIN_CHANNEL_DESCRIPTORS,
  CHECKIN_CHANNEL_IDS,
  DEFAULT_CHECKIN_TIME_ZONE,
  PAN115_CHECKIN_OFFICIAL_URL,
  PAN115_CHECKIN_RISK_REASON,
  containsMaskedPlaceholder,
  isCheckinSuccessStatus,
  maskCheckinSecret,
  normalizeCheckinTimeZone,
  parseQuarkCheckinInput,
  type CheckinCalendarView,
  type CheckinChannelId,
  type CheckinChannelMeta,
  type CheckinLogRecord,
  type CheckinScheduleConfig,
  type CheckinStatus,
} from "@media-track/workflow/checkin-config";
import {
  confirmPan115ManualCheckinAction,
  loadCheckinOverviewAction,
  runCheckinAction,
  saveCheckinConfigAction,
} from "../lib/checkin-actions";
import type { CheckinOverviewData, QuarkCredentialStatus } from "../lib/checkin-runtime";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";

type Notice = { kind: "success" | "error"; message: string };
type BusyKind =
  | "save"
  | "clear_quark"
  | "run_all"
  | "confirm_115"
  | "switch_days"
  | `run_${CheckinChannelId}`
  | null;

const TIME_ZONE_OPTIONS: readonly { value: string; label: string }[] = [
  { value: "Asia/Shanghai", label: "Asia/Shanghai（北京时间 UTC+8）" },
  { value: "Asia/Hong_Kong", label: "Asia/Hong_Kong（香港时间 UTC+8）" },
  { value: "Asia/Taipei", label: "Asia/Taipei（台北时间 UTC+8）" },
  { value: "Asia/Singapore", label: "Asia/Singapore（新加坡 UTC+8）" },
  { value: "Asia/Tokyo", label: "Asia/Tokyo（东京 UTC+9）" },
  { value: "UTC", label: "UTC（协调世界时）" },
];

const START_HOUR_OPTIONS = Array.from({ length: 24 }, (_, hour) => hour);
const END_HOUR_OPTIONS = Array.from({ length: 24 }, (_, idx) => idx + 1);

function formatHourLabel(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

function formatShortDate(dateKey: string, todayDate: string): { top: string; sub: string } {
  const parts = dateKey.split("-");
  const mmdd = parts.length === 3 ? `${parts[1]}/${parts[2]}` : dateKey;
  return {
    top: dateKey === todayDate ? "今天" : mmdd,
    sub: dateKey === todayDate ? mmdd : "",
  };
}

function statusDisplay(status: CheckinStatus | null | undefined): {
  shortText: string;
  label: string;
  bg: string;
  border: string;
  color: string;
} {
  switch (status) {
    case "success":
      return {
        shortText: "✓",
        label: "已签到",
        bg: "rgba(30, 215, 96, 0.16)",
        border: "rgba(30, 215, 96, 0.48)",
        color: "var(--accent)",
      };
    case "already_checked_in":
      return {
        shortText: "✓",
        label: "今日已签（幂等）",
        bg: "rgba(30, 215, 96, 0.12)",
        border: "rgba(30, 215, 96, 0.36)",
        color: "var(--accent)",
      };
    case "manual_confirmed":
      return {
        shortText: "手",
        label: "已手动打卡",
        bg: "rgba(83, 157, 245, 0.18)",
        border: "rgba(83, 157, 245, 0.48)",
        color: "var(--info)",
      };
    case "failed":
      return {
        shortText: "✗",
        label: "签到失败",
        bg: "rgba(243, 114, 127, 0.18)",
        border: "rgba(243, 114, 127, 0.5)",
        color: "var(--negative)",
      };
    case "skipped":
      return {
        shortText: "跳",
        label: "已跳过 / 风控保护",
        bg: "rgba(255, 164, 43, 0.14)",
        border: "rgba(255, 164, 43, 0.42)",
        color: "var(--warning)",
      };
    case "running":
      return {
        shortText: "…",
        label: "执行中",
        bg: "rgba(83, 157, 245, 0.12)",
        border: "rgba(83, 157, 245, 0.35)",
        color: "var(--info)",
      };
    default:
      return {
        shortText: "—",
        label: "未执行",
        bg: "rgba(255, 255, 255, 0.03)",
        border: "rgba(255, 255, 255, 0.08)",
        color: "var(--text-faint)",
      };
  }
}

function buildCellTitle(
  channelLabel: string,
  date: string,
  record: CheckinLogRecord | null,
): string {
  if (!record) {
    return `${date} · ${channelLabel}：未执行`;
  }
  const st = statusDisplay(record.status).label;
  const trigger = record.triggerSource === "scheduler" ? "自动调度" : "手动操作";
  const detail = record.rewardSummary || record.errorMessage || "无附加说明";
  return `${date} · ${channelLabel}：${st}（${trigger}）· ${detail}`;
}

export interface CheckinCenterPanelProps {
  initialOverview: CheckinOverviewData;
}

/**
 * 设置页「巡检与通知」网盘与社区自动签到中心面板（全简体中文）。
 * 严格仅依赖 @media-track/workflow/checkin-config 纯边界，绝不回传或展示明文密钥。
 */
export function CheckinCenterPanel({ initialOverview }: CheckinCenterPanelProps) {
  const router = useRouter();

  const [config, setConfig] = useState<CheckinScheduleConfig>(initialOverview.config);
  const [quarkStatus, setQuarkStatus] = useState<QuarkCredentialStatus>(
    initialOverview.quarkCredentialStatus,
  );
  const [calendar, setCalendar] = useState<CheckinCalendarView>(initialOverview.calendar);
  const [rehearsalMode, setRehearsalMode] = useState<boolean>(initialOverview.rehearsalMode);
  const [calendarDays, setCalendarDays] = useState<7 | 14>(
    initialOverview.calendar.days === 7 ? 7 : 14,
  );

  // 表单草稿状态
  const [enabled, setEnabled] = useState<boolean>(initialOverview.config.enabled);
  const [timeZone, setTimeZone] = useState<string>(initialOverview.config.timeZone);
  const [windowStartHour, setWindowStartHour] = useState<number>(
    initialOverview.config.windowStartHour,
  );
  const [windowEndHour, setWindowEndHour] = useState<number>(
    initialOverview.config.windowEndHour,
  );
  const [hdhiveEnabled, setHdhiveEnabled] = useState<boolean>(
    initialOverview.config.channels.hdhive,
  );
  const [juyingEnabled, setJuyingEnabled] = useState<boolean>(
    initialOverview.config.channels.juying,
  );
  const [juyingLuckyEnabled, setJuyingLuckyEnabled] = useState<boolean>(
    initialOverview.config.juyingLuckyEnabled,
  );
  const [quarkEnabled, setQuarkEnabled] = useState<boolean>(
    initialOverview.config.channels.quark,
  );
  const [quarkPasteInput, setQuarkPasteInput] = useState<string>("");

  const [busy, setBusy] = useState<BusyKind>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [selectedCell, setSelectedCell] = useState<{
    channelLabel: string;
    date: string;
    record: CheckinLogRecord | null;
  } | null>(null);

  const formDirtyRef = useRef(false);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearNoticeTimer = useCallback(() => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
  }, []);

  const showNotice = useCallback(
    (next: Notice, durationMs = 5000) => {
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

  const syncFormFromConfig = useCallback((nextConfig: CheckinScheduleConfig) => {
    setConfig(nextConfig);
    setEnabled(nextConfig.enabled);
    setTimeZone(nextConfig.timeZone);
    setWindowStartHour(nextConfig.windowStartHour);
    setWindowEndHour(nextConfig.windowEndHour);
    setHdhiveEnabled(nextConfig.channels.hdhive);
    setJuyingEnabled(nextConfig.channels.juying);
    setJuyingLuckyEnabled(nextConfig.juyingLuckyEnabled);
    setQuarkEnabled(nextConfig.channels.quark);
  }, []);

  const applyOverview = useCallback(
    (nextOverview: CheckinOverviewData, forceSyncForm = false) => {
      setQuarkStatus(nextOverview.quarkCredentialStatus);
      setCalendar(nextOverview.calendar);
      setRehearsalMode(nextOverview.rehearsalMode);
      if (forceSyncForm || !formDirtyRef.current) {
        syncFormFromConfig(nextOverview.config);
      } else {
        setConfig(nextOverview.config);
      }
    },
    [syncFormFromConfig],
  );

  useEffect(() => {
    applyOverview(initialOverview, false);
  }, [initialOverview, applyOverview]);

  const quarkPreview = useMemo(() => {
    const trimmed = quarkPasteInput.trim();
    if (!trimmed) {
      return null;
    }
    return parseQuarkCheckinInput(trimmed);
  }, [quarkPasteInput]);

  const timeZoneOptions = useMemo(() => {
    const safeTz = normalizeCheckinTimeZone(timeZone);
    const hasCurrent = TIME_ZONE_OPTIONS.some((opt) => opt.value === safeTz);
    return hasCurrent
      ? TIME_ZONE_OPTIONS
      : [{ value: safeTz, label: `${safeTz}（当前配置）` }, ...TIME_ZONE_OPTIONS];
  }, [timeZone]);

  const channelMetaMap = useMemo(() => {
    const map = new Map<CheckinChannelId, CheckinChannelMeta>();
    for (const meta of calendar.channels) {
      map.set(meta.id, meta);
    }
    return map;
  }, [calendar.channels]);

  const todayPan115Record = useMemo(() => {
    const todayRow = calendar.dates.find((d) => d.date === calendar.todayDate);
    return todayRow?.entries.pan115 ?? null;
  }, [calendar.dates, calendar.todayDate]);

  const isPan115DoneToday = isCheckinSuccessStatus(todayPan115Record?.status);
  const isBusy = busy !== null;

  const handleStartHourChange = (nextStart: number) => {
    formDirtyRef.current = true;
    setWindowStartHour(nextStart);
    if (windowEndHour <= nextStart) {
      setWindowEndHour(Math.min(24, nextStart + 2));
    }
  };

  const handleEndHourChange = (nextEnd: number) => {
    formDirtyRef.current = true;
    setWindowEndHour(nextEnd);
  };

  const handleSaveSettings = async () => {
    if (isBusy) return;

    if (windowEndHour <= windowStartHour) {
      showNotice({ kind: "error", message: "错峰结束小时必须大于开始小时，请重新选择。" });
      return;
    }

    const trimmedPaste = quarkPasteInput.trim();
    if (trimmedPaste) {
      if (containsMaskedPlaceholder(trimmedPaste)) {
        showNotice({
          kind: "error",
          message: "检测到脱敏占位符（***），请勿提交脱敏串；留空可保留现有夸克参数。",
        });
        return;
      }
      if (quarkPreview && !quarkPreview.ok) {
        showNotice({ kind: "error", message: quarkPreview.reason });
        return;
      }
    }

    setBusy("save");
    const outcome = await runAction(
      () =>
        saveCheckinConfigAction({
          days: calendarDays,
          config: {
            enabled,
            timeZone: normalizeCheckinTimeZone(timeZone) || DEFAULT_CHECKIN_TIME_ZONE,
            windowStartHour,
            windowEndHour,
            channels: {
              ...config.channels,
              hdhive: hdhiveEnabled,
              juying: juyingEnabled,
              quark: quarkEnabled,
              pan115: false,
            },
            juyingLuckyEnabled,
          },
          ...(trimmedPaste ? { quarkPasteUrl: trimmedPaste } : {}),
        }),
      (msg) => showNotice({ kind: "error", message: msg }),
    );
    setBusy(null);
    if (!outcome.ok) return;

    if (!outcome.value.success) {
      showNotice({ kind: "error", message: outcome.value.message });
      return;
    }

    formDirtyRef.current = false;
    setQuarkPasteInput("");
    if (outcome.value.overview) {
      applyOverview(outcome.value.overview, true);
    } else {
      if (outcome.value.config) syncFormFromConfig(outcome.value.config);
      if (outcome.value.quarkCredentialStatus) {
        setQuarkStatus(outcome.value.quarkCredentialStatus);
      }
    }
    showNotice({ kind: "success", message: outcome.value.message });
    router.refresh();
  };

  const handleClearQuarkParams = async () => {
    if (isBusy) return;
    setBusy("clear_quark");
    const outcome = await runAction(
      () =>
        saveCheckinConfigAction({
          days: calendarDays,
          clearQuarkParams: true,
        }),
      (msg) => showNotice({ kind: "error", message: msg }),
    );
    setBusy(null);
    if (!outcome.ok) return;

    if (!outcome.value.success) {
      showNotice({ kind: "error", message: outcome.value.message });
      return;
    }

    setQuarkPasteInput("");
    if (outcome.value.overview) {
      applyOverview(outcome.value.overview, false);
    } else if (outcome.value.quarkCredentialStatus) {
      setQuarkStatus(outcome.value.quarkCredentialStatus);
    }
    showNotice({ kind: "success", message: outcome.value.message });
    router.refresh();
  };

  const handleSwitchDays = async (nextDays: 7 | 14) => {
    if (isBusy || nextDays === calendarDays) return;
    setBusy("switch_days");
    const outcome = await runAction(
      () => loadCheckinOverviewAction({ days: nextDays }),
      (msg) => showNotice({ kind: "error", message: msg }),
    );
    setBusy(null);
    if (!outcome.ok) return;

    if (!outcome.value.success || !outcome.value.overview) {
      showNotice({ kind: "error", message: outcome.value.message });
      return;
    }

    setCalendarDays(nextDays);
    applyOverview(outcome.value.overview, false);
    setSelectedCell(null);
  };

  const handleRunCheckin = async (channel: CheckinChannelId | "all") => {
    if (isBusy) return;
    if (rehearsalMode) {
      showNotice({
        kind: "error",
        message: "当前处于演练模式（MEDIA_TRACK_REHEARSAL=1），已禁用外网签到请求。",
      });
      return;
    }

    setBusy(channel === "all" ? "run_all" : `run_${channel}`);
    const outcome = await runAction(
      () => runCheckinAction({ channel, days: calendarDays }),
      (msg) => showNotice({ kind: "error", message: msg }),
    );
    setBusy(null);
    if (!outcome.ok) return;

    if (outcome.value.overview) {
      applyOverview(outcome.value.overview, false);
    }
    showNotice({
      kind: outcome.value.success ? "success" : "error",
      message: outcome.value.message,
    });
    if (outcome.value.success) {
      router.refresh();
    }
  };

  const handleConfirmPan115Manual = async () => {
    if (isBusy) return;
    setBusy("confirm_115");
    const outcome = await runAction(
      () => confirmPan115ManualCheckinAction({ days: calendarDays }),
      (msg) => showNotice({ kind: "error", message: msg }),
    );
    setBusy(null);
    if (!outcome.ok) return;

    if (outcome.value.overview) {
      applyOverview(outcome.value.overview, false);
    }
    showNotice({
      kind: outcome.value.success ? "success" : "error",
      message: outcome.value.message,
    });
    if (outcome.value.success) {
      router.refresh();
    }
  };

  return (
    <section id="checkin-center" className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <CalendarClock
              size={16}
              aria-hidden
              style={{ verticalAlign: "-2px", marginRight: 8 }}
            />
            网盘与社区自动签到中心
          </h2>
          <p className="panel-note">
            按账号隔离并在设定时段内确定性错峰执行每日签到，支持 7 / 14 天打卡日历与手动补签
          </p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {rehearsalMode ? (
            <span className="hub-badge tone-amber">演练模式 · 已禁用外网签到</span>
          ) : null}
          <span className={`hub-badge ${config.enabled ? "tone-green" : "tone-muted"}`}>
            {config.enabled ? (
              <ShieldCheck size={12} aria-hidden />
            ) : (
              <TriangleAlert size={12} aria-hidden />
            )}
            {config.enabled ? "已开启自动签到" : "自动签到未开启"}
          </span>
        </div>
      </div>

      {notice ? (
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

      {/* 模块一：7 / 14 天打卡日历仪表盘 */}
      <div className="service-block">
        <div className="service-block-head">
          <h3 className="service-block-name">打卡日历与今日补签</h3>
          <span className="service-pill is-on">
            今日已完成 {calendar.summary.totalSuccessToday} / {calendar.summary.enabledCount} 个安全渠道
          </span>
          <div
            className="service-block-head-action"
            style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
          >
            <button
              type="button"
              className={`filter-pill ${calendarDays === 7 ? "is-active" : ""}`}
              onClick={() => void handleSwitchDays(7)}
              disabled={isBusy}
              style={{ border: "none", cursor: isBusy ? "default" : "pointer" }}
            >
              近 7 天
            </button>
            <button
              type="button"
              className={`filter-pill ${calendarDays === 14 ? "is-active" : ""}`}
              onClick={() => void handleSwitchDays(14)}
              disabled={isBusy}
              style={{ border: "none", cursor: isBusy ? "default" : "pointer" }}
            >
              近 14 天
            </button>
          </div>
        </div>
        <p className="service-block-summary">
          当前日历时区：{calendar.timeZone}（今日 {calendar.todayDate}）。自动渠道当日已达终态不会重复触发；115 枫叶仅支持手动打卡记录。
        </p>

        {/* 连续签到摘要 */}
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 8,
            marginBottom: 12,
          }}
        >
          {CHECKIN_CHANNEL_IDS.map((ch) => {
            const desc = CHECKIN_CHANNEL_DESCRIPTORS[ch];
            const streak = calendar.summary.streakDaysByChannel[ch] ?? 0;
            return (
              <span key={ch} className="service-pill is-neutral">
                {desc.label} · 连签 {streak} 天
              </span>
            );
          })}
        </div>

        {/* 矩阵表格 */}
        <div
          style={{
            overflowX: "auto",
            borderRadius: 8,
            border: "1px solid var(--divider)",
            background: "var(--bg-raised)",
            padding: 10,
          }}
        >
          <table
            style={{
              width: "100%",
              borderCollapse: "separate",
              borderSpacing: "4px 6px",
              fontSize: 12,
            }}
          >
            <thead>
              <tr>
                <th
                  style={{
                    textAlign: "left",
                    color: "var(--text-muted)",
                    fontWeight: 600,
                    padding: "2px 6px",
                    minWidth: 148,
                  }}
                >
                  渠道
                </th>
                {calendar.dates.map((day) => {
                  const formatted = formatShortDate(day.date, calendar.todayDate);
                  return (
                    <th
                      key={day.date}
                      style={{
                        textAlign: "center",
                        color:
                          day.date === calendar.todayDate
                            ? "var(--accent)"
                            : "var(--text-faint)",
                        fontWeight: day.date === calendar.todayDate ? 700 : 500,
                        padding: "2px 2px",
                        minWidth: 34,
                        lineHeight: 1.2,
                      }}
                      title={day.date}
                    >
                      <div>{formatted.top}</div>
                      {formatted.sub ? (
                        <div style={{ fontSize: 10, opacity: 0.75 }}>{formatted.sub}</div>
                      ) : null}
                    </th>
                  );
                })}
                <th
                  style={{
                    textAlign: "right",
                    color: "var(--text-muted)",
                    fontWeight: 600,
                    padding: "2px 6px",
                    minWidth: 72,
                  }}
                >
                  操作
                </th>
              </tr>
            </thead>
            <tbody>
              {CHECKIN_CHANNEL_IDS.map((channelId) => {
                const desc = CHECKIN_CHANNEL_DESCRIPTORS[channelId];
                const meta = channelMetaMap.get(channelId);
                const isPan115 = channelId === "pan115";
                const channelBusy = busy === `run_${channelId}`;
                return (
                  <tr key={channelId}>
                    <td style={{ padding: "2px 6px", verticalAlign: "middle" }}>
                      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                        <span style={{ color: "var(--text)", fontWeight: 600 }}>
                          {desc.label}
                        </span>
                        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                          {isPan115 ? (
                            <span className="service-pill is-warn">风控暂停自动</span>
                          ) : meta?.enabled ? (
                            <span
                              className={`service-pill ${meta.configured ? "is-on" : "is-warn"}`}
                            >
                              {meta.configured ? "已启用" : "待配凭证"}
                            </span>
                          ) : (
                            <span className="service-pill is-off">未启用</span>
                          )}
                        </div>
                      </div>
                    </td>

                    {calendar.dates.map((day) => {
                      const record = day.entries[channelId] ?? null;
                      const badge = statusDisplay(record?.status);
                      const title = buildCellTitle(desc.label, day.date, record);
                      const isSelected =
                        selectedCell?.date === day.date &&
                        selectedCell?.channelLabel === desc.label;

                      return (
                        <td
                          key={`${channelId}-${day.date}`}
                          style={{ textAlign: "center", padding: 1 }}
                        >
                          <button
                            type="button"
                            title={title}
                            aria-label={title}
                            onClick={() =>
                              setSelectedCell({
                                channelLabel: desc.label,
                                date: day.date,
                                record,
                              })
                            }
                            style={{
                              width: 28,
                              height: 28,
                              borderRadius: 6,
                              border: isSelected
                                ? "1.5px solid var(--text)"
                                : `1px solid ${badge.border}`,
                              background: badge.bg,
                              color: badge.color,
                              fontSize: 12,
                              fontWeight: 700,
                              cursor: "pointer",
                              display: "inline-flex",
                              alignItems: "center",
                              justifyContent: "center",
                              padding: 0,
                            }}
                          >
                            {badge.shortText}
                          </button>
                        </td>
                      );
                    })}

                    <td style={{ textAlign: "right", padding: "2px 4px" }}>
                      {isPan115 ? (
                        <span style={{ fontSize: 11, color: "var(--text-faint)" }}>
                          仅手动打卡
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="secondary-button"
                          style={{ padding: "4px 10px", fontSize: 11.5 }}
                          onClick={() => void handleRunCheckin(channelId)}
                          disabled={isBusy || rehearsalMode}
                        >
                          {channelBusy ? (
                            <LoaderCircle size={12} className="spin" aria-hidden />
                          ) : (
                            <RefreshCw size={12} aria-hidden />
                          )}
                          补签
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* 图例与选中格详情 */}
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 10,
            marginTop: 10,
            fontSize: 11.5,
            color: "var(--text-muted)",
          }}
        >
          <span>✓ 已签到 / 今日已签</span>
          <span style={{ color: "var(--info)" }}>手 已手动打卡</span>
          <span style={{ color: "var(--negative)" }}>✗ 失败</span>
          <span style={{ color: "var(--warning)" }}>跳 跳过 / 风控保护</span>
          <span style={{ color: "var(--text-faint)" }}>— 未执行</span>
        </div>

        {selectedCell ? (
          <div
            style={{
              marginTop: 10,
              padding: "8px 12px",
              borderRadius: 6,
              background: "var(--bg-card)",
              fontSize: 12,
              color: "var(--text-soft)",
            }}
          >
            <strong>
              {selectedCell.date} · {selectedCell.channelLabel}
            </strong>
            {" — "}
            {selectedCell.record ? (
              <>
                <span>{statusDisplay(selectedCell.record.status).label}</span>
                {selectedCell.record.rewardSummary
                  ? ` · 奖励：${selectedCell.record.rewardSummary}`
                  : ""}
                {selectedCell.record.errorMessage
                  ? ` · 说明：${selectedCell.record.errorMessage}`
                  : ""}
              </>
            ) : (
              <span>当日暂无执行记录</span>
            )}
          </div>
        ) : null}

        <div className="service-actions" style={{ marginTop: 12 }}>
          <button
            type="button"
            className="primary-button"
            onClick={() => void handleRunCheckin("all")}
            disabled={isBusy || rehearsalMode}
          >
            {busy === "run_all" ? (
              <LoaderCircle size={14} className="spin" aria-hidden />
            ) : (
              <Play size={14} aria-hidden />
            )}
            立即全部补签
          </button>
          <span className="panel-note">
            {rehearsalMode
              ? "演练模式已禁用外网补签"
              : "仅触发已开启的安全自动渠道（自动跳过 115 风控渠道）"}
          </span>
        </div>
      </div>

      {/* 模块二：115 枫叶签到风控降级提示卡 */}
      <div className="service-block">
        <div className="service-block-head">
          <h3 className="service-block-name">115 网盘枫叶签到（风控降级）</h3>
          <span className="hub-badge tone-amber">高风控暂停自动</span>
          {isPan115DoneToday ? (
            <span className="hub-badge tone-green">今日已手动打卡</span>
          ) : null}
        </div>
        <div className="selection-pref-caution" role="note" style={{ marginTop: 8 }}>
          <TriangleAlert size={14} aria-hidden className="selection-pref-caution-icon" />
          <span>{PAN115_CHECKIN_RISK_REASON}</span>
        </div>
        <div className="service-actions" style={{ marginTop: 12 }}>
          <a
            href={PAN115_CHECKIN_OFFICIAL_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="secondary-button"
          >
            前往 115 官方页面手动签到
            <ExternalLink size={13} aria-hidden />
          </a>
          <button
            type="button"
            className="primary-button"
            onClick={() => void handleConfirmPan115Manual()}
            disabled={isBusy || isPan115DoneToday}
          >
            {busy === "confirm_115" ? (
              <LoaderCircle size={14} className="spin" aria-hidden />
            ) : (
              <Check size={14} aria-hidden />
            )}
            {isPan115DoneToday ? "今日已打卡记录" : "我已手动签到（打卡标记）"}
          </button>
        </div>
      </div>

      {/* 模块三：自动签到总控、错峰时段与渠道开关 */}
      <div className="service-block">
        <div className="service-block-head">
          <h3 className="service-block-name">调度时段与安全自动渠道</h3>
        </div>
        <p className="service-block-summary">
          开启后后台每分钟检查是否到达今日确定性错峰分钟数，同账号多渠道间错开执行。
        </p>

        <div className="push-form">
          <label className="service-toggle">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(event) => {
                formDirtyRef.current = true;
                setEnabled(event.target.checked);
              }}
              disabled={isBusy}
              aria-label="启用自动签到总开关"
            />
            <span>启用自动签到总开关（默认关闭）</span>
          </label>

          <div className="media-server-pair">
            <label className="push-field">
              <span className="push-label">打卡日历与错峰时区</span>
              <select
                className="setting-control"
                aria-label="打卡时区"
                value={normalizeCheckinTimeZone(timeZone)}
                onChange={(event) => {
                  formDirtyRef.current = true;
                  setTimeZone(event.target.value);
                }}
                disabled={isBusy}
              >
                {timeZoneOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <div className="push-field">
              <span className="push-label">每日错峰时段（起止小时）</span>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <select
                  className="setting-control"
                  aria-label="错峰开始小时"
                  value={windowStartHour}
                  onChange={(event) =>
                    handleStartHourChange(Number.parseInt(event.target.value, 10))
                  }
                  disabled={isBusy}
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {START_HOUR_OPTIONS.map((hour) => (
                    <option key={hour} value={hour}>
                      {formatHourLabel(hour)}
                    </option>
                  ))}
                </select>
                <span style={{ color: "var(--text-muted)" }}>至</span>
                <select
                  className="setting-control"
                  aria-label="错峰结束小时"
                  value={windowEndHour}
                  onChange={(event) =>
                    handleEndHourChange(Number.parseInt(event.target.value, 10))
                  }
                  disabled={isBusy}
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {END_HOUR_OPTIONS.map((hour) => (
                    <option
                      key={hour}
                      value={hour}
                      disabled={hour <= windowStartHour}
                    >
                      {hour === 24 ? "24:00（当天末尾）" : formatHourLabel(hour)}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 10,
              padding: "12px 14px",
              borderRadius: 8,
              background: "var(--bg-raised)",
              border: "1px solid var(--divider)",
            }}
          >
            <label className="service-toggle">
              <input
                type="checkbox"
                checked={hdhiveEnabled}
                onChange={(event) => {
                  formDirtyRef.current = true;
                  setHdhiveEnabled(event.target.checked);
                }}
                disabled={isBusy}
                aria-label="启用 HDHive 自动签到"
              />
              <span>
                <strong>HDHive 影巢</strong> — 复用「资源与服务 → HDHive」中已配置的令牌凭证
              </span>
            </label>

            <label className="service-toggle">
              <input
                type="checkbox"
                checked={juyingEnabled}
                onChange={(event) => {
                  formDirtyRef.current = true;
                  setJuyingEnabled(event.target.checked);
                }}
                disabled={isBusy}
                aria-label="启用聚影自动签到"
              />
              <span>
                <strong>聚影 JuYing</strong> — 复用「资源与服务 → 聚影」中已配置的站点与账号密码
              </span>
            </label>

            <label className="service-toggle" style={{ paddingLeft: 22 }}>
              <input
                type="checkbox"
                checked={juyingLuckyEnabled}
                onChange={(event) => {
                  formDirtyRef.current = true;
                  setJuyingLuckyEnabled(event.target.checked);
                }}
                disabled={isBusy || !juyingEnabled}
                aria-label="聚影签到后尝试幸运奖池"
              />
              <span>聚影签到成功后同步尝试幸运奖池（不支持或已抽过时不影响主签到成功）</span>
            </label>

            <label className="service-toggle">
              <input
                type="checkbox"
                checked={quarkEnabled}
                onChange={(event) => {
                  formDirtyRef.current = true;
                  setQuarkEnabled(event.target.checked);
                }}
                disabled={isBusy}
                aria-label="启用夸克空间奖励自动签到"
              />
              <span>
                <strong>夸克网盘空间</strong> — 使用下方独立的成长抓包参数领取空间容量，不触碰主网盘 Cookie
              </span>
            </label>
          </div>
        </div>
      </div>

      {/* 模块四：夸克签到抓包链接解析与脱敏状态 */}
      <div className="service-block">
        <div className="service-block-head">
          <h3 className="service-block-name">夸克空间签到参数（独立鉴权）</h3>
          <span className={`service-pill ${quarkStatus.configured ? "is-on" : "is-off"}`}>
            {quarkStatus.configured ? "已保存凭证（已脱敏）" : "尚未配置"}
          </span>
        </div>
        <p className="service-block-summary">
          粘贴夸克成长接口抓包链接（`drive-m.quark.cn/1/clouddrive/capacity/growth/...`）或裸 `kps=...&sign=...&vcode=...` 参数串即可自动提取。界面仅展示脱敏摘要，留空保存不会覆盖已有参数。
        </p>

        {quarkStatus.configured ? (
          <div
            style={{
              marginBottom: 10,
              padding: "8px 12px",
              borderRadius: 6,
              background: "var(--bg-raised)",
              border: "1px solid var(--divider)",
              fontSize: 12,
              color: "var(--text-soft)",
              display: "flex",
              flexWrap: "wrap",
              gap: 12,
            }}
          >
            <span>kps：{quarkStatus.kps ?? "—"}</span>
            <span>sign：{quarkStatus.sign ?? "—"}</span>
            <span>vcode：{quarkStatus.vcode ?? "—"}</span>
            <span>fr：{quarkStatus.fr || "pc"}</span>
          </div>
        ) : null}

        <div className="push-form">
          <label className="push-field">
            <span className="push-label">粘贴夸克抓包链接自动提取（仅用于更新参数，绝不回显明文）</span>
            <textarea
              className="setting-textarea"
              aria-label="夸克抓包链接或参数串"
              value={quarkPasteInput}
              onChange={(event) => {
                formDirtyRef.current = true;
                setQuarkPasteInput(event.target.value);
              }}
              placeholder={
                quarkStatus.configured
                  ? "已保存夸克签到参数（留空保留原凭证）；如需更新请粘贴新的完整抓包 URL 或 kps=...&sign=...&vcode=... 参数"
                  : "粘贴 https://drive-m.quark.cn/1/clouddrive/capacity/growth/info?... 或 kps=...&sign=...&vcode=..."
              }
              disabled={isBusy}
            />
          </label>

          {quarkPreview ? (
            quarkPreview.ok ? (
              <div
                style={{
                  padding: "8px 12px",
                  borderRadius: 6,
                  background: "rgba(30, 215, 96, 0.1)",
                  border: "1px solid rgba(30, 215, 96, 0.35)",
                  color: "var(--accent)",
                  fontSize: 12,
                  display: "flex",
                  flexWrap: "wrap",
                  gap: 10,
                }}
              >
                <span>✅ 解析成功（脱敏预览）：</span>
                <span>kps={maskCheckinSecret(quarkPreview.kps)}</span>
                <span>sign={maskCheckinSecret(quarkPreview.sign)}</span>
                <span>vcode={maskCheckinSecret(quarkPreview.vcode)}</span>
                <span>fr={quarkPreview.fr ?? "pc"}</span>
              </div>
            ) : (
              <div
                style={{
                  padding: "8px 12px",
                  borderRadius: 6,
                  background: "rgba(243, 114, 127, 0.12)",
                  border: "1px solid rgba(243, 114, 127, 0.4)",
                  color: "var(--negative)",
                  fontSize: 12,
                }}
              >
                ❌ {quarkPreview.reason}
              </div>
            )
          ) : null}

          <div className="service-actions">
            <button
              type="button"
              className="primary-button"
              onClick={() => void handleSaveSettings()}
              disabled={isBusy || Boolean(quarkPreview && !quarkPreview.ok)}
            >
              {busy === "save" ? (
                <LoaderCircle size={14} className="spin" aria-hidden />
              ) : (
                <Check size={14} aria-hidden />
              )}
              保存签到设置
            </button>
            {quarkStatus.configured ? (
              <button
                type="button"
                className="secondary-button"
                onClick={() => void handleClearQuarkParams()}
                disabled={isBusy}
              >
                {busy === "clear_quark" ? (
                  <LoaderCircle size={14} className="spin" aria-hidden />
                ) : (
                  <Trash2 size={14} aria-hidden />
                )}
                清除夸克参数
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}
