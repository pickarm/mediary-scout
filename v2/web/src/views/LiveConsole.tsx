import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { apiFetch, formatBytes, formatTime, formatUptime, useSSE } from "../api";
import type {
  ActivityJob,
  CheckinCalendarDay,
  CheckinCalendarView,
  CheckinLogRecord,
  LogEntry,
  NotificationItem,
  NotificationMeta,
  SSEEvent,
  SystemInfo,
} from "../types";
import { Icon } from "../components/Icons";

interface LiveConsoleProps {
  mode: "activity" | "notifications" | "library-manage" | "library-tools" | "system";
  onNotificationsChanged?: () => void;
}

export function LiveConsole({ mode, onNotificationsChanged }: LiveConsoleProps) {
  if (mode === "activity") return <ActivityPane />;
  if (mode === "notifications") return <NotificationsPane onChanged={onNotificationsChanged} />;
  if (mode === "library-manage") return <LibraryManagePane />;
  if (mode === "library-tools") return <LibraryToolsPane />;
  return <SystemPane />;
}

function summarizeActionResponse(label: string, data: unknown): string {
  if (!data || typeof data !== "object") return `已完成「${label}」`;
  const obj = data as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof obj.message === "string" && obj.message.trim()) {
    parts.push(obj.message.trim());
  }
  const jobId = obj.jobId ?? obj.taskId ?? obj.runId;
  if (typeof jobId === "string" && jobId.trim()) {
    parts.push(`任务编号 ${jobId.trim()}`);
  }
  const countHints: Array<[string, string]> = [
    ["scanned", "扫描"],
    ["matched", "匹配"],
    ["identified", "识别"],
    ["plansCount", "整理计划"],
    ["driftCount", "漂移项"],
    ["updated", "更新"],
    ["count", "处理条数"],
  ];
  for (const [key, title] of countHints) {
    if (typeof obj[key] === "number") {
      parts.push(`${title} ${obj[key]}`);
    }
  }
  if (Array.isArray(obj.plans)) parts.push(`整理计划 ${obj.plans.length} 项`);
  if (Array.isArray(obj.items)) parts.push(`返回 ${obj.items.length} 项`);
  if (Array.isArray(obj.drifts)) parts.push(`发现漂移 ${obj.drifts.length} 项`);

  return parts.length > 0 ? parts.join(" · ") : `已执行「${label}」`;
}

// ============================================================
// /activity 实时任务活动与队列
// ============================================================
function ActivityPane() {
  const [jobs, setJobs] = useState<ActivityJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await apiFetch<{ active?: ActivityJob[] }>("/api/activity");
    setLoading(false);
    if (!res.ok) {
      setErr(res.error || "获取活动队列失败");
      return;
    }
    setErr(null);
    setJobs(res.data?.active || []);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useSSE(
    useCallback(() => {
      void load();
    }, [load]),
    ["job", "activity"],
  );

  return (
    <div class="col" style={{ gap: "16px" }}>
      <div class="panel-head" style={{ marginBottom: 0 }}>
        <div>
          <h1 class="h1">活动与任务队列</h1>
          <div class="dim" style={{ fontSize: "12.5px" }}>通过全局 SSE 长连接实时刷新，零高频轮询</div>
        </div>
        <button type="button" class="btn btn-sm" onClick={() => void load()}>
          <Icon name="refresh" size={14} /> 刷新
        </button>
      </div>

      {err && <div class="alert alert-err">{err}</div>}

      {loading ? (
        <div class="empty"><div class="empty-title">正在读取活跃任务...</div></div>
      ) : jobs.length === 0 ? (
        <div class="empty">
          <div class="empty-title">当前没有正在运行的任务</div>
          <div class="empty-desc">搜片入队、扫描识别、整理或离线转存任务启动后，这里会实时展示进度条与阶段状态。</div>
        </div>
      ) : (
        <div class="col">
          {jobs.map((j) => {
            const pct = typeof j.progress?.percent === "number" ? Math.max(0, Math.min(100, j.progress.percent)) : 0;
            return (
              <div class="card col" key={j.id} style={{ gap: "8px" }}>
                <div class="row" style={{ justifyContent: "space-between" }}>
                  <div class="row">
                    <span class="h3">{j.kind}</span>
                    <span class={`tag ${j.status === "running" ? "tag-cyan" : j.status === "failed" ? "tag-err" : "tag-accent"}`}>
                      {j.status}
                    </span>
                  </div>
                  <span class="dim mono" style={{ fontSize: "11.5px" }}>
                    {j.driveId || "全局"} · 重试 {j.attempts} 次
                  </span>
                </div>
                <div class="progress-bar"><span style={{ width: `${pct || 18}%` }} /></div>
                <div class="row muted" style={{ justifyContent: "space-between", fontSize: "12px" }}>
                  <span>{j.progress?.label || "执行中..."}</span>
                  <span>开始于 {formatTime(j.startedAt)}</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ============================================================
// /notifications 通知中心
// ============================================================
function NotificationsPane({ onChanged }: { onChanged?: () => void }) {
  const [meta, setMeta] = useState<NotificationMeta | null>(null);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const load = useCallback(async () => {
    const [mRes, lRes] = await Promise.all([
      apiFetch<NotificationMeta>("/api/notifications/meta"),
      apiFetch<NotificationItem[] | { items?: NotificationItem[] }>("/api/notifications"),
    ]);
    setLoading(false);
    if (mRes.ok && mRes.data) setMeta(mRes.data);
    if (lRes.ok && lRes.data) {
      const list = Array.isArray(lRes.data) ? lRes.data : lRes.data.items || [];
      setItems(list);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useSSE(
    useCallback(() => {
      void load();
    }, [load]),
    ["notification"],
  );

  const markAllRead = async () => {
    setBusy(true);
    setMsg(null);
    const res = await apiFetch<{ updated?: number }>("/api/notifications/read-all", { method: "POST" });
    setBusy(false);
    if (!res.ok) {
      setMsg({ kind: "err", text: res.error || "一键已读失败" });
      return;
    }
    setMsg({ kind: "ok", text: `已将 ${res.data?.updated ?? 0} 条通知标记为已读` });
    await load();
    onChanged?.();
  };

  return (
    <div class="col" style={{ gap: "16px" }}>
      <div class="panel-head" style={{ marginBottom: 0 }}>
        <div class="row">
          <h1 class="h1">通知中心</h1>
          <span class="tag tag-accent">未读 {meta?.unreadCount ?? 0}</span>
          <span class="tag">累计 {meta?.total ?? items.length}</span>
        </div>
        <div class="row">
          <button type="button" class="btn btn-sm" onClick={() => void load()}>
            <Icon name="refresh" size={14} /> 刷新
          </button>
          <button type="button" class="btn btn-primary btn-sm" disabled={busy} onClick={() => void markAllRead()}>
            一键全部已读
          </button>
        </div>
      </div>

      {msg && <div class={`alert ${msg.kind === "ok" ? "alert-ok" : "alert-err"}`}>{msg.text}</div>}

      {loading ? (
        <div class="empty"><div class="empty-title">正在读取通知列表...</div></div>
      ) : items.length === 0 ? (
        <div class="empty">
          <div class="empty-title">暂无通知记录</div>
          <div class="empty-desc">
            追更入库、网盘登录失效预警、整理完成或签到提醒等系统消息都会实时出现在这里。
          </div>
        </div>
      ) : (
        <div class="col">
          {items.map((n) => (
            <div class="card row" key={n.id} style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div class="row">
                  <span class="h3">{n.title || n.kind || n.category || "系统通知"}</span>
                  {n.level && (
                    <span
                      class={`tag ${
                        n.level === "error" ? "tag-err" : n.level === "warn" ? "tag-warn" : "tag-cyan"
                      }`}
                    >
                      {n.level}
                    </span>
                  )}
                  {!n.read && <span class="tag tag-accent">未读</span>}
                </div>
                <div class="muted mt-1" style={{ fontSize: "13px", wordBreak: "break-word" }}>
                  {n.message || n.content || "—"}
                </div>
              </div>
              <span class="dim mono" style={{ fontSize: "11.5px", flexShrink: 0 }}>{formatTime(n.createdAt)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ============================================================
// /library/manage 已有库扫描 / 识别 / 模板 / 整理 / 漂移索引
// ============================================================
function LibraryManagePane() {
  const [active, setActive] = useState<"scan" | "identify" | "template" | "organize" | "drift">("scan");
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [lastResult, setLastResult] = useState<Record<string, unknown> | null>(null);
  const [template, setTemplate] = useState("{title} ({year})/Season {season:02}/{title}.S{season:02}E{episode:02}{ext}");
  const [summary, setSummary] = useState<{
    configCount: number;
    scanTaskCount: number;
    fileCount: number;
    identificationCount: number;
    orgOpCount: number;
    autoOrgCount: number;
    configurations: Array<Record<string, unknown>>;
    recentScans: Array<Record<string, unknown>>;
  } | null>(null);
  const [dupSummary, setDupSummary] = useState<{ total: number; redundantFileCount: number; reclaimableBytes: number } | null>(null);

  const loadSummary = useCallback(async () => {
    const [sumRes, tplRes, dupRes] = await Promise.all([
      apiFetch<Record<string, unknown>>("/api/library/manage/summary"),
      apiFetch<{ templates?: { episodeFile?: string } }>("/api/library/template"),
      apiFetch<{ total?: number; redundantFileCount?: number; reclaimableBytes?: number }>("/api/library/quality-duplicates"),
    ]);
    if (sumRes.ok && sumRes.data) {
      setSummary({
        configCount: Number(sumRes.data.configCount ?? 0),
        scanTaskCount: Number(sumRes.data.scanTaskCount ?? 0),
        fileCount: Number(sumRes.data.fileCount ?? 0),
        identificationCount: Number(sumRes.data.identificationCount ?? 0),
        orgOpCount: Number(sumRes.data.orgOpCount ?? 0),
        autoOrgCount: Number(sumRes.data.autoOrgCount ?? 0),
        configurations: Array.isArray(sumRes.data.configurations)
          ? (sumRes.data.configurations as Array<Record<string, unknown>>)
          : [],
        recentScans: Array.isArray(sumRes.data.recentScans)
          ? (sumRes.data.recentScans as Array<Record<string, unknown>>)
          : [],
      });
    }
    if (tplRes.ok && tplRes.data?.templates?.episodeFile) {
      setTemplate(tplRes.data.templates.episodeFile);
    }
    if (dupRes.ok && dupRes.data) {
      setDupSummary({
        total: Number(dupRes.data.total ?? 0),
        redundantFileCount: Number(dupRes.data.redundantFileCount ?? 0),
        reclaimableBytes: Number(dupRes.data.reclaimableBytes ?? 0),
      });
    }
  }, []);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  const trigger = async (actionPath: string, label: string, payload?: unknown) => {
    setBusyPath(actionPath);
    setFeedback(null);
    const res = await apiFetch<Record<string, unknown>>(actionPath, {
      method: "POST",
      json: payload,
    });
    setBusyPath(null);
    if (res.ok) {
      setLastResult(res.data && typeof res.data === "object" ? res.data : null);
      setFeedback({ kind: "ok", text: summarizeActionResponse(label, res.data) });
    } else {
      setFeedback({ kind: "err", text: res.error || `触发「${label}」失败` });
    }
  };

  const driftItems =
    active === "drift" && lastResult && Array.isArray(lastResult.items ?? lastResult.drifts)
      ? ((lastResult.items ?? lastResult.drifts) as Array<Record<string, unknown>>)
      : [];
  const organizePlans =
    active === "organize" && lastResult && Array.isArray(lastResult.plans ?? lastResult.items)
      ? ((lastResult.plans ?? lastResult.items) as Array<Record<string, unknown>>)
      : [];

  return (
    <div class="col" style={{ gap: "16px" }}>
      <div class="panel-head" style={{ marginBottom: 0 }}>
        <div>
          <h1 class="h1">片库扫描与整理控制台</h1>
          <div class="dim" style={{ fontSize: "12.5px" }}>统一管理扫描、识别、命名模板、安全整理与漂移索引</div>
        </div>
        <div class="tabs">
          {([
            ["scan", "目录扫描"],
            ["identify", "识别匹配"],
            ["template", "命名模板"],
            ["organize", "安全整理"],
            ["drift", "漂移索引"],
          ] as const).map(([k, label]) => (
            <button
              key={k}
              type="button"
              class={`tab ${active === k ? "active" : ""}`}
              onClick={() => {
                setActive(k);
                setLastResult(null);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {feedback && (
        <div class={`alert ${feedback.kind === "ok" ? "alert-ok" : "alert-err"}`}>{feedback.text}</div>
      )}

      {summary && (
        <div class="stat-grid">
          <div class="stat-card">
            <div class="stat-label">扫描配置 / 任务</div>
            <div class="stat-value">{summary.configCount} / {summary.scanTaskCount}</div>
            <div class="stat-sub">已迁移全部历史配置</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">索引文件节点</div>
            <div class="stat-value">{summary.fileCount.toLocaleString()}</div>
            <div class="stat-sub">跨盘统一去重视图</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">识别匹配记录</div>
            <div class="stat-value">{summary.identificationCount.toLocaleString()}</div>
            <div class="stat-sub">自动整理操作 {summary.orgOpCount.toLocaleString()} 条</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">画质重复组</div>
            <div class="stat-value">{dupSummary ? dupSummary.total : "—"}</div>
            <div class="stat-sub">
              {dupSummary ? `冗余 ${dupSummary.redundantFileCount} 项 · 可释放 ${formatBytes(dupSummary.reclaimableBytes)}` : "统计中..."}
            </div>
          </div>
        </div>
      )}

      {active === "scan" && (
        <section class="card col">
          <div class="row" style={{ justifyContent: "space-between" }}>
            <h2 class="h2">增量目录指纹扫描</h2>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              disabled={busyPath === "/api/library/scan"}
              onClick={() => void trigger("/api/library/scan", "目录扫描")}
            >
              {busyPath === "/api/library/scan" ? "扫描中..." : "启动扫描"}
            </button>
          </div>
          <p class="muted" style={{ margin: 0, fontSize: "13px" }}>
            基于 O(1) 目录指纹哈希短路跳过未变动目录，仅增量拉取变更文件节点并落入 PostgreSQL。
          </p>
          {summary && summary.configurations.length > 0 && (
            <div class="col" style={{ gap: "6px", marginTop: "6px" }}>
              <div class="field-label">已配置的扫描任务（{summary.configurations.length}）</div>
              {summary.configurations.map((c, idx) => (
                <div key={idx} class="switch-row">
                  <div class="mono" style={{ fontSize: "12px" }}>
                    {String(c.connectedStorageId ?? c.rawStorageId ?? "默认网盘")} · 配置 {String(c.configId ?? c.id ?? idx + 1).slice(0, 16)}
                  </div>
                  <span class="tag tag-ok">已加载</span>
                </div>
              ))}
            </div>
          )}
          {summary && summary.recentScans.length > 0 && (
            <div class="col" style={{ gap: "6px", marginTop: "6px" }}>
              <div class="field-label">近期扫描历史（{summary.recentScans.length}）</div>
              {summary.recentScans.slice(0, 6).map((j, idx) => (
                <div key={idx} class="switch-row">
                  <div class="mono" style={{ fontSize: "12px" }}>
                    {String(j.id ?? "").slice(0, 22)} · {String(j.driveId ?? "")}
                  </div>
                  <span class={`tag ${String(j.status) === "completed" || String(j.status) === "succeeded" ? "tag-ok" : "tag-cyan"}`}>
                    {String(j.status ?? "unknown")}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
      {active === "identify" && (
        <section class="card col">
          <div class="row" style={{ justifyContent: "space-between" }}>
            <h2 class="h2">TMDB / AI 智能识别</h2>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              disabled={busyPath === "/api/library/identify"}
              onClick={() => void trigger("/api/library/identify", "智能识别")}
            >
              {busyPath === "/api/library/identify" ? "识别中..." : "批量识别待匹配项"}
            </button>
          </div>
          <p class="muted" style={{ margin: 0, fontSize: "13px" }}>
            复用单遍词法解析提取片名、年份、季集与官组标签，未命中项可一键转交 AI 复核。
          </p>
        </section>
      )}
      {active === "template" && (
        <section class="card col">
          <h2 class="h2">命名与归档模板</h2>
          <input class="input mono" value={template} onInput={(e) => setTemplate((e.target as HTMLInputElement).value)} />
          <div class="row" style={{ justifyContent: "flex-end" }}>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              disabled={busyPath === "/api/library/template" || !template.trim()}
              onClick={() => void trigger("/api/library/template", "保存命名模板", { template: template.trim() })}
            >
              {busyPath === "/api/library/template" ? "保存中..." : "保存模板"}
            </button>
          </div>
        </section>
      )}
      {active === "organize" && (
        <section class="card col">
          <div class="row" style={{ justifyContent: "space-between" }}>
            <h2 class="h2">非破坏性安全整理</h2>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              disabled={busyPath === "/api/library/organize/preview"}
              onClick={() => void trigger("/api/library/organize/preview", "生成整理预览")}
            >
              {busyPath === "/api/library/organize/preview" ? "生成中..." : "生成预览计划"}
            </button>
          </div>
          <p class="muted" style={{ margin: 0, fontSize: "13px" }}>
            全程不删除视频、不覆盖多版本；保留字幕语言与 forced 标记，写超时前先执行回读核实。
          </p>
          {organizePlans.length > 0 && (
            <div class="col" style={{ gap: "6px" }}>
              {organizePlans.slice(0, 20).map((p, idx) => (
                <div key={idx} class="switch-row">
                  <div class="mono" style={{ fontSize: "12px", wordBreak: "break-all" }}>
                    {String(p.sourcePath ?? p.originalPath ?? p.source ?? p.from ?? p.originalName ?? "未知源路径")} → {String(p.targetPath ?? p.targetRelPath ?? p.target ?? p.to ?? p.targetName ?? "未知目标路径")}
                  </div>
                  <span class="tag tag-cyan">{String(p.action ?? p.status ?? "待整理")}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
      {active === "drift" && (
        <section class="card col">
          <div class="row" style={{ justifyContent: "space-between" }}>
            <h2 class="h2">漂移索引核对</h2>
            <button
              type="button"
              class="btn btn-sm"
              disabled={busyPath === "/api/library/drift/check"}
              onClick={() => void trigger("/api/library/drift/check", "核对漂移索引")}
            >
              {busyPath === "/api/library/drift/check" ? "核对中..." : "检查本地与网盘差异"}
            </button>
          </div>
          {lastResult && lastResult.summary && typeof lastResult.summary === "object" && (
            <div class="row" style={{ gap: "8px", flexWrap: "wrap" }}>
              <span class="tag">已检查 {String((lastResult.summary as Record<string, unknown>).checked ?? (lastResult.summary as Record<string, unknown>).total ?? 0)} 项</span>
              <span class="tag tag-ok">正常 {String((lastResult.summary as Record<string, unknown>).healthy ?? (lastResult.summary as Record<string, unknown>).matched ?? 0)} 项</span>
              <span class={`tag ${driftItems.length > 0 ? "tag-warn" : "tag-ok"}`}>
                漂移 {String((lastResult.summary as Record<string, unknown>).drifted ?? driftItems.length)} 项
              </span>
            </div>
          )}
          {driftItems.length === 0 ? (
            <div class="empty">
              <div class="empty-title">{lastResult ? "已完成核对，未发现路径漂移" : "暂无待处理漂移项"}</div>
              <div class="empty-desc">检测到云端手动移动、删档或改名产生的路径漂移时，将在此列出修复建议。</div>
            </div>
          ) : (
            <div class="col" style={{ gap: "6px" }}>
              {driftItems.slice(0, 20).map((d, idx) => (
                <div key={idx} class="switch-row">
                  <div class="mono" style={{ fontSize: "12px", wordBreak: "break-all" }}>
                    {String(d.path ?? d.title ?? d.fileId ?? `漂移项 #${idx + 1}`)}
                  </div>
                  <span class="tag tag-warn">{String(d.reason ?? d.status ?? "路径漂移")}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

// ============================================================
// /library/tools STRM / 刮削 / 14 天签到 / Emby 审计 / 115 生活事件
// ============================================================

const CHANNEL_SHORT_LABELS: Record<string, string> = {
  pan115: "115",
  quark: "夸克",
  hdhive: "影巢",
  juying: "聚影",
  hdhaven: "HDH",
  dian115: "点115",
  woniu: "蜗牛",
};

function checkinStatusLabel(status?: string): string {
  switch (status) {
    case "success":
    case "already_checked_in":
    case "checked_in":
      return "已签到";
    case "manual_confirmed":
      return "手动已签";
    case "failed":
      return "失败";
    case "skipped":
      return "已跳过";
    case "running":
      return "进行中";
    default:
      return "待签到";
  }
}

function checkinDayClass(status: string, isToday: boolean): string {
  const parts = ["checkin-day"];
  if (status === "checked_in" || status === "success" || status === "already_checked_in" || status === "manual_confirmed") {
    parts.push("done");
  } else if (status === "failed") {
    parts.push("failed");
  } else if (status === "skipped") {
    parts.push("skipped");
  }
  if (isToday) parts.push("today");
  return parts.join(" ");
}

function summarizeDayCell(day: CheckinCalendarDay): {
  status: string;
  badges: Array<{ ch: string; label: string; status: string }>;
  tooltip: string;
} {
  const entries = day.entries || {};
  const records = Object.entries(entries).filter(([, rec]) => Boolean(rec)) as Array<[string, CheckinLogRecord]>;

  if (records.length === 0) {
    const st = day.status || "pending";
    const badges = (day.channels || []).map((ch) => ({
      ch,
      label: CHANNEL_SHORT_LABELS[ch] || ch,
      status: st,
    }));
    return {
      status: st,
      badges,
      tooltip: `${day.date} · ${day.label || checkinStatusLabel(st)}`,
    };
  }

  let hasManual = false;
  let hasChecked = false;
  let hasFailed = false;
  let hasSkipped = false;
  const badges: Array<{ ch: string; label: string; status: string }> = [];
  const tipLines: string[] = [day.date];

  for (const [ch, rec] of records) {
    const st = rec.status || "pending";
    if (st === "manual_confirmed") hasManual = true;
    else if (st === "checked_in" || st === "success" || st === "already_checked_in") hasChecked = true;
    else if (st === "failed") hasFailed = true;
    else if (st === "skipped") hasSkipped = true;

    const shortName = CHANNEL_SHORT_LABELS[ch] || ch;
    badges.push({ ch, label: shortName, status: st });
    const extra = rec.rewardSummary || rec.errorMessage || "";
    tipLines.push(`${shortName}：${checkinStatusLabel(st)}${extra ? `（${extra}）` : ""}`);
  }

  const overall = hasChecked
    ? "checked_in"
    : hasManual
      ? "manual_confirmed"
      : hasFailed
        ? "failed"
        : hasSkipped
          ? "skipped"
          : "pending";

  return { status: overall, badges, tooltip: tipLines.join("\n") };
}

function formatShortDate(dateStr: string): string {
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateStr;
  return `${Number(m[2])}/${Number(m[3])}`;
}

function LibraryToolsPane() {
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [calendar, setCalendar] = useState<CheckinCalendarView | null>(null);
  const [calLoading, setCalLoading] = useState(true);
  const [strmOverview, setStrmOverview] = useState<Record<string, unknown> | null>(null);
  const [strmMappings, setStrmMappings] = useState<Array<Record<string, unknown>>>([]);
  const [strmConflicts, setStrmConflicts] = useState<{ total: number; items: Array<Record<string, unknown>> }>({ total: 0, items: [] });
  const [auditInfo, setAuditInfo] = useState<{ configuredServers: Array<{ kind: string; baseUrl: string; configured: boolean }>; total: number } | null>(null);
  const [doubanInfo, setDoubanInfo] = useState<{ total: number; items: Array<Record<string, unknown>> } | null>(null);
  const [lifeStatus, setLifeStatus] = useState<Record<string, unknown> | null>(null);

  const fallbackDates = useMemo<CheckinCalendarDay[]>(() => {
    const out: CheckinCalendarDay[] = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400_000);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      out.push({ date: `${y}-${m}-${day}`, entries: {} });
    }
    return out;
  }, []);

  const loadCalendar = useCallback(async () => {
    setCalLoading(true);
    const res = await apiFetch<CheckinCalendarView>("/api/checkin/calendar");
    setCalLoading(false);
    if (res.ok && res.data) {
      setCalendar(res.data);
    }
  }, []);

  const loadOverviewData = useCallback(async () => {
    const [ovRes, mapRes, cfRes, audRes, dbRes, lifeRes] = await Promise.all([
      apiFetch<Record<string, unknown>>("/api/strm/overview"),
      apiFetch<{ mappings?: Array<Record<string, unknown>> }>("/api/strm/mappings"),
      apiFetch<{ conflicts?: Array<Record<string, unknown>>; total?: number }>("/api/strm/conflicts?limit=15"),
      apiFetch<{ configuredServers?: Array<{ kind: string; baseUrl: string; configured: boolean }>; total?: number }>("/api/media-server/audit"),
      apiFetch<{ total?: number; items?: Array<Record<string, unknown>> }>("/api/douban/wish?limit=8"),
      apiFetch<{ cursor?: Record<string, unknown> }>("/api/115/life"),
    ]);
    if (ovRes.ok && ovRes.data) setStrmOverview(ovRes.data);
    if (mapRes.ok && mapRes.data?.mappings) setStrmMappings(mapRes.data.mappings);
    if (cfRes.ok && cfRes.data) {
      setStrmConflicts({
        total: Number(cfRes.data.total ?? 0),
        items: Array.isArray(cfRes.data.conflicts) ? cfRes.data.conflicts : [],
      });
    }
    if (audRes.ok && audRes.data) {
      setAuditInfo({
        configuredServers: Array.isArray(audRes.data.configuredServers) ? audRes.data.configuredServers : [],
        total: Number(audRes.data.total ?? 0),
      });
    }
    if (dbRes.ok && dbRes.data) {
      setDoubanInfo({
        total: Number(dbRes.data.total ?? 0),
        items: Array.isArray(dbRes.data.items) ? dbRes.data.items : [],
      });
    }
    if (lifeRes.ok && lifeRes.data?.cursor) {
      setLifeStatus(lifeRes.data.cursor);
    }
  }, []);

  useEffect(() => {
    void loadCalendar();
    void loadOverviewData();
  }, [loadCalendar, loadOverviewData]);

  const runTool = async (path: string, label: string, payload?: unknown, refreshCalendarAfter = false) => {
    setBusyPath(path);
    setFeedback(null);
    const res = await apiFetch<Record<string, unknown>>(path, {
      method: "POST",
      json: payload,
    });
    setBusyPath(null);
    if (res.ok) {
      setFeedback({ kind: "ok", text: summarizeActionResponse(label, res.data) });
      if (refreshCalendarAfter) {
        await loadCalendar();
      }
    } else {
      setFeedback({ kind: "err", text: res.error || `执行「${label}」失败` });
    }
  };

  const displayDates =
    calendar?.dates && calendar.dates.length > 0 ? calendar.dates : fallbackDates;
  const todayDate = calendar?.todayDate || fallbackDates[fallbackDates.length - 1]?.date;

  return (
    <div class="col" style={{ gap: "18px" }}>
      <div class="panel-head" style={{ marginBottom: 0 }}>
        <div>
          <h1 class="h1">片库工具台</h1>
          <div class="dim" style={{ fontSize: "12.5px" }}>STRM 聚合、刮削增强、14 天签到日历、Emby 审计与 115 生活事件流</div>
        </div>
      </div>

      {feedback && (
        <div class={`alert ${feedback.kind === "ok" ? "alert-ok" : "alert-err"}`}>{feedback.text}</div>
      )}

      <div class="form-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))" }}>
        <section class="card col">
          <div class="row" style={{ justifyContent: "space-between" }}>
            <h2 class="h2">STRM 聚合生成</h2>
            {strmOverview && (
              <span class={`tag ${strmOverview.enabled ? "tag-ok" : ""}`}>
                {strmOverview.enabled ? "已启用" : "待启用"}
              </span>
            )}
          </div>
          {strmOverview ? (
            <div class="col" style={{ gap: "6px", fontSize: "12.5px" }}>
              <div class="row" style={{ gap: "6px", flexWrap: "wrap" }}>
                <span class="tag tag-cyan">STRM {Number(strmOverview.entries ?? 0).toLocaleString()} 条</span>
                <span class="tag">映射 {Number(strmOverview.mappings ?? 0)}</span>
                <span class={`tag ${Number(strmOverview.totalConflicts ?? 0) > 0 ? "tag-warn" : "tag-ok"}`}>
                  冲突 {Number(strmOverview.totalConflicts ?? 0)}
                </span>
                <span class="tag">刮削 {Number(strmOverview.scrapeCount ?? 0)}</span>
              </div>
              <div class="dim mono" style={{ fontSize: "11.5px", wordBreak: "break-all" }}>
                OpenList：{String(strmOverview.openlistBaseUrl || "未配置")}
                {strmOverview.hasOpenListToken ? " · Token 已加密保存" : ""}
              </div>
              <div class="dim mono" style={{ fontSize: "11.5px", wordBreak: "break-all" }}>
                根目录：{String(strmOverview.strmRootDir || "—")}
              </div>
            </div>
          ) : (
            <p class="muted" style={{ margin: 0, fontSize: "13px" }}>按统一规则为已入库多网盘视频生成轻量 STRM 索引与目录结构。</p>
          )}
          <div class="row" style={{ gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              class="btn btn-sm"
              disabled={busyPath === "/api/strm/openlist/test"}
              onClick={() => void runTool("/api/strm/openlist/test", "OpenList 连通测试")}
            >
              {busyPath === "/api/strm/openlist/test" ? "测试中..." : "测试 OpenList 连通"}
            </button>
            <button
              type="button"
              class="btn btn-sm"
              disabled={busyPath === "/api/tools/strm/sync"}
              onClick={() => void runTool("/api/tools/strm/sync", "STRM 聚合")}
            >
              {busyPath === "/api/tools/strm/sync" ? "同步中..." : "立即同步"}
            </button>
          </div>
        </section>

        <section class="card col">
          <h2 class="h2">元信息刮削与海报补全</h2>
          <p class="muted" style={{ margin: 0, fontSize: "13px" }}>
            补齐缺失的 NFO、封面与分集简介，供 Emby / Jellyfin / Plex 秒扫（遵守先重命名后刮削门禁）。
          </p>
          {strmOverview && (
            <div class="dim" style={{ fontSize: "12px" }}>
              已累计刮削记录 {Number(strmOverview.scrapeCount ?? 0).toLocaleString()} 条 · 目录索引 {Number(strmOverview.dirIndexCount ?? 0).toLocaleString()} 条
            </div>
          )}
          <div>
            <button
              type="button"
              class="btn btn-sm"
              disabled={busyPath === "/api/tools/scrape/run"}
              onClick={() => void runTool("/api/tools/scrape/run", "元信息刮削")}
            >
              {busyPath === "/api/tools/scrape/run" ? "刮削中..." : "开始补全"}
            </button>
          </div>
        </section>

        <section class="card col">
          <div class="row" style={{ justifyContent: "space-between" }}>
            <h2 class="h2">Emby / Jellyfin 真实库存审计</h2>
            {auditInfo && auditInfo.configuredServers.length > 0 && (
              <span class="tag tag-ok">已配置</span>
            )}
          </div>
          {auditInfo && auditInfo.configuredServers.length > 0 ? (
            <div class="col" style={{ gap: "4px", fontSize: "12px" }}>
              {auditInfo.configuredServers.map((sv, idx) => (
                <div key={idx} class="dim mono" style={{ wordBreak: "break-all" }}>
                  {sv.kind.toUpperCase()}：{sv.baseUrl} {sv.configured ? "（密钥已保护）" : "（缺密钥）"}
                </div>
              ))}
              <div class="dim">最近审计发现：{auditInfo.total} 项</div>
            </div>
          ) : (
            <p class="muted" style={{ margin: 0, fontSize: "13px" }}>核对媒体服务器实际可播放集数与网盘事实库差异（物理拦截 /Shows/Missing）。</p>
          )}
          <div>
            <button
              type="button"
              class="btn btn-sm"
              disabled={busyPath === "/api/tools/media-audit/run"}
              onClick={() => void runTool("/api/tools/media-audit/run", "媒体审计")}
            >
              {busyPath === "/api/tools/media-audit/run" ? "审计中..." : "发起只读审计"}
            </button>
          </div>
        </section>

        <section class="card col">
          <h2 class="h2">豆瓣想看与 115 生活事件流</h2>
          <div class="col" style={{ gap: "6px", fontSize: "12.5px" }}>
            <div class="row" style={{ gap: "6px", flexWrap: "wrap" }}>
              {doubanInfo && <span class="tag tag-cyan">豆瓣想看 {doubanInfo.total} 部</span>}
              {lifeStatus && (
                <span class={`tag ${lifeStatus.enabled ? "tag-ok" : ""}`}>
                  115 生活流：{lifeStatus.enabled ? "已开启" : "未开启"}
                </span>
              )}
            </div>
            {doubanInfo && doubanInfo.items.length > 0 && (
              <div class="dim" style={{ fontSize: "12px" }}>
                近期想看：{doubanInfo.items.slice(0, 4).map((it) => String(it.title ?? "")).filter(Boolean).join("、")}
              </div>
            )}
          </div>
          <div>
            <button
              type="button"
              class="btn btn-sm"
              disabled={busyPath === "/api/tools/pan115-life/sync"}
              onClick={() => void runTool("/api/tools/pan115-life/sync", "115 生活事件同步")}
            >
              {busyPath === "/api/tools/pan115-life/sync" ? "同步中..." : "检查 115 生活流"}
            </button>
          </div>
        </section>
      </div>

      {(strmMappings.length > 0 || strmConflicts.total > 0) && (
        <div class="form-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))" }}>
          {strmMappings.length > 0 && (
            <section class="card col" style={{ gap: "8px" }}>
              <h3 class="h3">STRM 挂载映射（{strmMappings.length}）</h3>
              {strmMappings.map((m, idx) => (
                <div key={idx} class="switch-row">
                  <div class="mono" style={{ fontSize: "12px", wordBreak: "break-all" }}>
                    {String(m.openlistPath ?? "/")} → {String(m.localSubpath ?? "")}
                  </div>
                  <span class={`tag ${m.enabled === false ? "" : "tag-ok"}`}>
                    {String(m.storageLabel || m.mediaKind || "已启用")}
                  </span>
                </div>
              ))}
            </section>
          )}
          {strmConflicts.total > 0 && (
            <section class="card col" style={{ gap: "8px" }}>
              <h3 class="h3">STRM 冲突待处理样本（共 {strmConflicts.total} 项）</h3>
              {strmConflicts.items.slice(0, 6).map((c, idx) => (
                <div key={idx} class="switch-row">
                  <div style={{ fontSize: "12.5px" }}>
                    {String(c.title ?? c.identityKey ?? `冲突 #${idx + 1}`)}
                    {c.episodeCode ? ` · ${String(c.episodeCode)}` : ""}
                  </div>
                  <span class={`tag ${String(c.status) === "resolved" ? "tag-ok" : "tag-warn"}`}>
                    {String(c.status ?? "pending")}
                  </span>
                </div>
              ))}
            </section>
          )}
        </div>
      )}

      <section class="card col">
        <div class="row" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
          <div>
            <div class="row" style={{ gap: "8px" }}>
              <h2 class="h2">近 14 天签到日历</h2>
              {calendar?.summary && (
                <span class="tag tag-cyan">
                  今日已签 {calendar.summary.totalSuccessToday ?? 0} / 启用 {calendar.summary.enabledCount ?? 0}
                </span>
              )}
            </div>
            <div class="dim" style={{ fontSize: "12px", marginTop: "4px" }}>
              说明：<strong style={{ color: "var(--amber)" }}>115 网盘严守零外呼红线，仅支持本地手动确认签到</strong>，不执行自动静默签到。
            </div>
          </div>
          <div class="row" style={{ gap: "8px" }}>
            <button type="button" class="btn btn-sm" disabled={calLoading} onClick={() => void loadCalendar()}>
              <Icon name="refresh" size={14} /> 刷新日历
            </button>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              disabled={busyPath === "/api/tools/checkin/pan115-confirm"}
              onClick={() =>
                void runTool(
                  "/api/tools/checkin/pan115-confirm",
                  "115 手动签到确认",
                  { channel: "pan115", manual: true },
                  true,
                )
              }
            >
              {busyPath === "/api/tools/checkin/pan115-confirm" ? "确认中..." : "手动确认 115 今日已签"}
            </button>
          </div>
        </div>

        <div class="checkin-grid">
          {displayDates.slice(-14).map((day) => {
            const summary = summarizeDayCell(day);
            const isToday = day.date === todayDate;
            return (
              <div
                key={day.date}
                class={checkinDayClass(summary.status, isToday)}
                title={summary.tooltip}
              >
                <div class="mono" style={{ fontWeight: 600 }}>
                  {formatShortDate(day.date)}
                  {isToday ? " · 今日" : ""}
                </div>
                <div style={{ fontSize: "11px", marginTop: "3px", opacity: summary.status === "pending" ? 0.65 : 1 }}>
                  {calLoading && !calendar ? "同步中..." : checkinStatusLabel(summary.status)}
                </div>
                {summary.badges.length > 0 && (
                  <div class="checkin-channels">
                    {summary.badges.slice(0, 3).map((b) => (
                      <span key={b.ch} class="checkin-ch-pill">
                        {b.label}
                      </span>
                    ))}
                    {summary.badges.length > 3 && (
                      <span class="checkin-ch-pill">+{summary.badges.length - 3}</span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

// ============================================================
// /system 系统运行状态 + 三分栏实时智能吸底日志控制台
// ============================================================
function SystemPane() {
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [scope, setScope] = useState<"errors" | "all">("all");
  const [level, setLevel] = useState("");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<LogEntry | null>(null);
  const [autoPin, setAutoPin] = useState(true);
  const [logErr, setLogErr] = useState<string | null>(null);
  const streamRef = useRef<HTMLDivElement>(null);

  const loadInfo = useCallback(async () => {
    const res = await apiFetch<SystemInfo>("/api/system/info");
    if (res.ok && res.data) setInfo(res.data);
  }, []);

  const loadLogs = useCallback(async () => {
    const params = new URLSearchParams();
    params.set("scope", scope);
    if (level) params.set("level", level);
    if (query.trim()) params.set("q", query.trim());
    const res = await apiFetch<LogEntry[]>(`/api/system/logs?${params.toString()}`);
    if (!res.ok) {
      setLogErr(res.error || "读取系统日志失败");
      return;
    }
    setLogErr(null);
    const seen = new Set<string>();
    const deduped: LogEntry[] = [];
    for (const item of [...(res.data || [])].reverse()) {
      if (!item || !item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      deduped.push(item);
    }
    setLogs(deduped);
    setSelected((prev) => prev || deduped[deduped.length - 1] || null);
  }, [scope, level, query]);

  useEffect(() => {
    void loadInfo();
  }, [loadInfo]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  // 智能吸底：仅在用户未向上滚离底部时自动追踪最新日志
  useEffect(() => {
    const el = streamRef.current;
    if (el && autoPin) {
      el.scrollTop = el.scrollHeight;
    }
  }, [logs, autoPin]);

  useSSE(
    useCallback(
      (evt: SSEEvent) => {
        const entry = evt.payload as Partial<LogEntry> | undefined;
        if (!entry || !entry.message) return;
        const lvl = entry.level || "info";
        if (scope === "errors" && lvl === "info") return;
        if (level && lvl !== level) return;
        const q = query.trim().toLowerCase();
        if (q) {
          const hay = `${entry.category || ""} ${entry.action || ""} ${entry.message || ""} ${entry.path || ""}`.toLowerCase();
          if (!hay.includes(q)) return;
        }
        const entryId = entry.id || evt.id || `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const normalized: LogEntry = {
          id: entryId,
          timestamp: entry.timestamp || evt.timestamp || new Date().toISOString(),
          dateKey: entry.dateKey || new Date().toISOString().slice(0, 10),
          level: lvl,
          category: entry.category || "system",
          source: entry.source || "sse",
          action: entry.action || "实时事件",
          message: entry.message,
          path: entry.path,
          statusCode: entry.statusCode,
          durationMs: entry.durationMs,
          stack: entry.stack,
          context: entry.context,
        };
        setLogs((prev) => {
          // 严格按 entry.id 去重，防止初次拉取与 SSE 并发到达出现重复行
          if (prev.some((item) => item.id === normalized.id)) {
            return prev;
          }
          return [...prev.slice(-299), normalized];
        });
      },
      [scope, level, query],
    ),
    ["log"],
  );

  const handleScroll = () => {
    const el = streamRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    setAutoPin(nearBottom);
  };

  return (
    <div class="col" style={{ gap: "18px" }}>
      <div class="panel-head" style={{ marginBottom: 0 }}>
        <div class="row">
          <h1 class="h1">系统信息与实时日志</h1>
          {info?.rehearsal && <span class="tag tag-warn">演练模式</span>}
          {info?.demoMode && <span class="tag tag-cyan">演示模式</span>}
        </div>
        <button
          type="button"
          class="btn btn-sm"
          onClick={() => {
            void loadInfo();
            void loadLogs();
          }}
        >
          <Icon name="refresh" size={14} /> 刷新状态
        </button>
      </div>

      <div class="stat-grid">
        <div class="stat-card">
          <div class="stat-label">版本与提交</div>
          <div class="stat-value mono" style={{ fontSize: "17px" }}>{info?.version || "—"}</div>
          <div class="stat-sub mono">{info?.commit ? info.commit.slice(0, 12) : "本地构建"}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">运行环境</div>
          <div class="stat-value mono" style={{ fontSize: "17px" }}>{info?.goVersion || "—"}</div>
          <div class="stat-sub">运行时长 {formatUptime(info?.uptimeSec)}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">内存占用</div>
          <div class="stat-value">{info ? `${info.rssMB.toFixed(1)} MB` : "—"}</div>
          <div class="stat-sub">{info ? `堆分配 ${info.allocMB.toFixed(1)} MB` : "—"}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">并发协程</div>
          <div class="stat-value">{info?.goroutines ?? "—"}</div>
          <div class="stat-sub">今日日志 {info?.todayLog?.todayOperationCount ?? 0} 条</div>
        </div>
      </div>

      {info?.jobs && info.jobs.length > 0 && (
        <section class="card col" style={{ gap: "10px" }}>
          <h2 class="h2">后台任务调度状态</h2>
          <div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>任务类型</th>
                  <th>触发方式</th>
                  <th>运行中</th>
                  <th>成功 / 失败</th>
                  <th>最近耗时</th>
                  <th>最近错误</th>
                </tr>
              </thead>
              <tbody>
                {info.jobs.map((j) => (
                  <tr key={j.kind}>
                    <td class="mono">{j.kind}</td>
                    <td>{j.mode}</td>
                    <td>{j.running}</td>
                    <td>{j.runCount} / <span style={{ color: j.failCount > 0 ? "var(--rose)" : undefined }}>{j.failCount}</span></td>
                    <td class="mono">{j.lastDurationMs} ms</td>
                    <td class="dim">{j.lastError || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section class="col" style={{ gap: "8px" }}>
        <div class="row" style={{ justifyContent: "space-between" }}>
          <h2 class="h2">实时日志控制台</h2>
          <span class="dim" style={{ fontSize: "12px" }}>
            {autoPin ? "已智能吸底追踪最新输出" : "已暂停吸底（滚回底部恢复）"}
          </span>
        </div>

        {logErr && <div class="alert alert-err">{logErr}</div>}

        <div class="log-console">
          {/* 左栏：日志统计与范围 */}
          <div class="log-pane log-pane-left">
            <div>
              <div class="field-label" style={{ marginBottom: "6px" }}>视图范围</div>
              <div class="col" style={{ gap: "4px" }}>
                <button type="button" class={`nav-item ${scope === "all" ? "active" : ""}`} onClick={() => setScope("all")}>
                  全部日志
                </button>
                <button type="button" class={`nav-item ${scope === "errors" ? "active" : ""}`} onClick={() => setScope("errors")}>
                  仅错误 / 警告
                </button>
              </div>
            </div>
            <div style={{ borderTop: "1px solid var(--border)", paddingTop: "10px", fontSize: "12px" }} class="col">
              <div class="row" style={{ justifyContent: "space-between" }}>
                <span class="dim">今日操作</span>
                <span class="mono">{info?.todayLog?.todayOperationCount ?? 0}</span>
              </div>
              <div class="row" style={{ justifyContent: "space-between" }}>
                <span class="dim">今日错误</span>
                <span class="mono" style={{ color: "var(--rose)" }}>{info?.todayLog?.todayErrorCount ?? 0}</span>
              </div>
              <div class="row" style={{ justifyContent: "space-between" }}>
                <span class="dim">磁盘占用</span>
                <span class="mono">{formatBytes(info?.todayLog?.totalSizeBytes)}</span>
              </div>
              <div class="row" style={{ justifyContent: "space-between" }}>
                <span class="dim">保留天数</span>
                <span class="mono">{info?.todayLog?.retentionDays ?? 14} 天</span>
              </div>
            </div>
          </div>

          {/* 中栏：过滤工具栏与实时滚动流 */}
          <div class="log-pane">
            <div class="log-toolbar">
              <select class="select" style={{ height: "30px" }} value={level} onChange={(e) => setLevel((e.target as HTMLSelectElement).value)}>
                <option value="">全部级别</option>
                <option value="info">信息 info</option>
                <option value="warn">警告 warn</option>
                <option value="error">错误 error</option>
              </select>
              <input
                class="input"
                style={{ height: "30px", flex: 1, minWidth: "140px" }}
                placeholder="搜索日志关键字、路径或动作..."
                value={query}
                onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
              />
              <button
                type="button"
                class={`btn btn-sm ${autoPin ? "btn-primary" : ""}`}
                onClick={() => {
                  setAutoPin(true);
                  if (streamRef.current) streamRef.current.scrollTop = streamRef.current.scrollHeight;
                }}
              >
                吸底
              </button>
            </div>
            <div class="log-stream" ref={streamRef} onScroll={handleScroll}>
              {logs.length === 0 ? (
                <div class="muted" style={{ padding: "28px", textAlign: "center" }}>暂无匹配日志记录</div>
              ) : (
                logs.map((entry) => {
                  const t = entry.timestamp.includes("T") ? entry.timestamp.split("T")[1].slice(0, 8) : entry.timestamp;
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      class={`log-line ${selected?.id === entry.id ? "selected" : ""}`}
                      onClick={() => setSelected(entry)}
                    >
                      <span class="dim">{t}</span>
                      <span class={`log-lvl-${entry.level}`}>{entry.level.toUpperCase()}</span>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        [{entry.category}] {entry.action} · {entry.message}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* 右栏：选中日志详情与脱敏堆栈 */}
          <div class="log-pane log-pane-right">
            <div class="h3" style={{ marginBottom: "8px" }}>日志详情</div>
            {!selected ? (
              <div class="dim" style={{ fontSize: "12.5px" }}>点击中间任意日志行查看完整上下文。</div>
            ) : (
              <div class="col" style={{ gap: "8px", fontSize: "12px" }}>
                <div class="row">
                  <span class={`tag ${selected.level === "error" ? "tag-err" : selected.level === "warn" ? "tag-warn" : "tag-cyan"}`}>
                    {selected.level.toUpperCase()}
                  </span>
                  <span class="tag">{selected.category}</span>
                </div>
                <div style={{ fontWeight: 600 }}>{selected.action}</div>
                <div class="muted" style={{ wordBreak: "break-word" }}>{selected.message}</div>
                <div class="dim mono">时间：{formatTime(selected.timestamp)}</div>
                {selected.path && <div class="dim mono">路径：{selected.method || ""} {selected.path}</div>}
                {selected.statusCode ? <div class="dim mono">状态：{selected.statusCode}（{selected.durationMs ?? 0} ms）</div> : null}
                {selected.stack && <pre class="log-pre">{selected.stack}</pre>}
                {selected.context && (
                  <pre class="log-pre">{JSON.stringify(selected.context, null, 2)}</pre>
                )}
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
