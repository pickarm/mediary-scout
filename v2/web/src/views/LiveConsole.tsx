import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { apiFetch, formatBytes, formatTime, formatUptime, useSSE } from "../api";
import { navigate } from "../router";
import type {
  ActivityJob,
  CheckinCalendarDay,
  CheckinCalendarView,
  CheckinLogRecord,
  LogEntry,
  NotificationItem,
  NotificationMeta,
  SSEEvent,
  StrmMappingItem,
  StrmRootResponse,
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

function joinLocalSubpath(rootDir: string, subpath: string): string {
  const r = (rootDir || "").replace(/\/+$/, "");
  const s = (subpath || "").replace(/^\/+/, "");
  if (!r) return s ? `/${s}` : "/";
  if (!s) return r;
  return `${r}/${s}`;
}

function renderHighlight(text: string, keyword: string) {
  const q = keyword.trim();
  if (!q) return text;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const parts: Array<string | preact.JSX.Element> = [];
  let cursor = 0;
  let idx = lower.indexOf(needle, cursor);
  while (idx !== -1) {
    if (idx > cursor) parts.push(text.slice(cursor, idx));
    parts.push(
      <mark key={`${idx}_${needle.length}`} class="log-hl">
        {text.slice(idx, idx + needle.length)}
      </mark>,
    );
    cursor = idx + needle.length;
    idx = lower.indexOf(needle, cursor);
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts.length > 0 ? parts : text;
}

interface SmartLogStreamProps {
  scope: "all" | "errors";
  compact?: boolean;
  onMetaHint?: () => void;
}

function SmartLogStream({ scope, compact = false }: SmartLogStreamProps) {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [level, setLevel] = useState("");
  const [query, setQuery] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [selected, setSelected] = useState<LogEntry | null>(null);
  const [autoPin, setAutoPin] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [logErr, setLogErr] = useState<string | null>(null);
  const streamRef = useRef<HTMLDivElement>(null);

  const loadLogs = useCallback(async () => {
    const params = new URLSearchParams();
    params.set("scope", scope);
    if (level) params.set("level", level);
    if (query.trim()) params.set("q", query.trim());
    const res = await apiFetch<LogEntry[]>(`/api/system/logs?${params.toString()}`);
    if (!res.ok) {
      setLogErr(res.error || "读取日志失败");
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
    void loadLogs();
  }, [loadLogs]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void loadLogs();
      }
    }, 5000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, loadLogs]);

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
          if (prev.some((item) => item.id === normalized.id)) return prev;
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

  const jumpToBottom = () => {
    setAutoPin(true);
    if (streamRef.current) {
      streamRef.current.scrollTop = streamRef.current.scrollHeight;
    }
  };

  const copySelected = async () => {
    if (!selected) return;
    const payload = JSON.stringify(selected, null, 2);
    try {
      await navigator.clipboard?.writeText(payload);
      setCopiedId(selected.id);
      window.setTimeout(() => setCopiedId((cur) => (cur === selected.id ? null : cur)), 1600);
    } catch {
      // 忽略禁用剪贴板
    }
  };

  return (
    <div class="col" style={{ gap: "8px" }}>
      {logErr && <div class="alert alert-err">{logErr}</div>}
      <div class={compact ? "log-console-compact" : "log-console"}>
        <div class="log-pane">
          <div class="log-toolbar">
            {!compact && (
              <select class="select" value={level} onChange={(e) => setLevel((e.target as HTMLSelectElement).value)}>
                <option value="">全部级别</option>
                <option value="info">信息 info</option>
                <option value="warn">警告 warn</option>
                <option value="error">错误 error</option>
              </select>
            )}
            <input
              class="input"
              style={{ flex: 1, minWidth: "140px" }}
              placeholder={compact ? "筛选实时日志..." : "搜索日志关键字、路径或动作..."}
              value={query}
              onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            />
            <button
              type="button"
              class={`btn btn-sm ${autoRefresh ? "btn-primary" : ""}`}
              onClick={() => setAutoRefresh((v) => !v)}
            >
              {autoRefresh ? "5s 自动刷新" : "已暂停刷新"}
            </button>
            <button type="button" class="btn btn-sm" onClick={() => void loadLogs()}>
              刷新
            </button>
          </div>
          <div class="log-stream-wrap">
            <div class="log-stream" ref={streamRef} onScroll={handleScroll}>
              {logs.length === 0 ? (
                <div style={{ padding: "26px", textAlign: "center", color: "#c9b38c" }}>
                  {scope === "errors" ? "太棒了，当前没有匹配到错误或警告日志。" : "暂无匹配日志记录"}
                </div>
              ) : (
                logs.map((entry) => {
                  const t = entry.timestamp.includes("T") ? entry.timestamp.split("T")[1].slice(0, 8) : entry.timestamp;
                  const lineText = `[${entry.category}] ${entry.action} · ${entry.message}`;
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      class={`log-line ${selected?.id === entry.id ? "selected" : ""}`}
                      onClick={() => setSelected(entry)}
                    >
                      <span style={{ color: "#a88f6a" }}>{t}</span>
                      <span class={`log-lvl-${entry.level}`}>{entry.level.toUpperCase()}</span>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {renderHighlight(lineText, query)}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
            {!autoPin && (
              <button type="button" class="log-jump-bottom" onClick={jumpToBottom}>
                ↓ 回到底部查看最新日志
              </button>
            )}
          </div>
        </div>

        {!compact && (
          <div class="log-pane log-pane-right">
            <div class="row" style={{ justifyContent: "space-between", marginBottom: "8px" }}>
              <div class="h3" style={{ color: "#f7e6c4" }}>日志详情</div>
              {selected && (
                <button type="button" class="btn btn-sm" onClick={() => void copySelected()}>
                  {copiedId === selected.id ? "已复制" : "复制"}
                </button>
              )}
            </div>
            {!selected ? (
              <div style={{ fontSize: "12.5px", color: "#c9b38c" }}>点击左侧任意日志行查看脱敏上下文。</div>
            ) : (
              <div class="col" style={{ gap: "8px", fontSize: "12px" }}>
                <div class="row">
                  <span class={`tag ${selected.level === "error" ? "tag-err" : selected.level === "warn" ? "tag-warn" : "tag-ok"}`}>
                    {selected.level.toUpperCase()}
                  </span>
                  <span class="tag">{selected.category}</span>
                </div>
                <div style={{ fontWeight: 700, color: "#fff8e7" }}>{selected.action}</div>
                <div style={{ wordBreak: "break-word", color: "#e9d7b5" }}>{selected.message}</div>
                <div class="mono" style={{ color: "#c4a87e" }}>时间：{formatTime(selected.timestamp)}</div>
                {selected.path && <div class="mono" style={{ color: "#c4a87e" }}>路径：{selected.method || ""} {selected.path}</div>}
                {selected.statusCode ? <div class="mono" style={{ color: "#c4a87e" }}>状态：{selected.statusCode}（{selected.durationMs ?? 0} ms）</div> : null}
                {selected.stack && <pre class="log-pre">{selected.stack}</pre>}
                {selected.context && <pre class="log-pre">{JSON.stringify(selected.context, null, 2)}</pre>}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

interface OpenListEntry {
  name: string;
  isDir?: boolean;
  path?: string;
}

function LibraryToolsPane() {
  const [mainTab, setMainTab] = useState<"strm" | "missing" | "duplicates">("strm");
  const [strmTab, setStrmTab] = useState<"mappings" | "enhance" | "conflicts" | "deletes">("mappings");
  const [showLogsDrawer, setShowLogsDrawer] = useState(true);

  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [strmRoot, setStrmRoot] = useState<StrmRootResponse | null>(null);
  const [strmOverview, setStrmOverview] = useState<Record<string, unknown> | null>(null);
  const [strmSettings, setStrmSettings] = useState<Record<string, unknown>>({});
  const [strmMappings, setStrmMappings] = useState<StrmMappingItem[]>([]);
  const [strmConflicts, setStrmConflicts] = useState<{ total: number; items: Array<Record<string, unknown>> }>({ total: 0, items: [] });
  const [deleteEvents, setDeleteEvents] = useState<Array<Record<string, unknown>>>([]);
  const [auditInfo, setAuditInfo] = useState<{ configuredServers: Array<{ kind: string; baseUrl: string; configured: boolean }>; total: number } | null>(null);
  const [doubanInfo, setDoubanInfo] = useState<{ total: number; items: Array<Record<string, unknown>> } | null>(null);
  const [lifeStatus, setLifeStatus] = useState<Record<string, unknown> | null>(null);
  const [calendar, setCalendar] = useState<CheckinCalendarView | null>(null);
  const [calLoading, setCalLoading] = useState(true);

  // 缺集与画质重复
  const [missingItems, setMissingItems] = useState<Array<Record<string, unknown>>>([]);
  const [dupData, setDupData] = useState<{ total: number; redundantFileCount: number; reclaimableBytes: number; groups: Array<Record<string, unknown>> } | null>(null);

  // 映射编辑状态
  const [editingMap, setEditingMap] = useState<Partial<StrmMappingItem> | null>(null);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [browsePath, setBrowsePath] = useState("/");
  const [browseEntries, setBrowseEntries] = useState<OpenListEntry[]>([]);
  const [browseLoading, setBrowseLoading] = useState(false);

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
    if (res.ok && res.data) setCalendar(res.data);
  }, []);

  const loadAll = useCallback(async () => {
    const [rootRes, ovRes, setRes, mapRes, cfRes, delRes, audRes, dbRes, lifeRes] = await Promise.all([
      apiFetch<StrmRootResponse>("/api/settings/strm-root"),
      apiFetch<Record<string, unknown>>("/api/strm/overview"),
      apiFetch<Record<string, unknown>>("/api/strm/settings"),
      apiFetch<{ mappings?: StrmMappingItem[] }>("/api/strm/mappings"),
      apiFetch<{ conflicts?: Array<Record<string, unknown>>; total?: number }>("/api/strm/conflicts?limit=50"),
      apiFetch<{ events?: Array<Record<string, unknown>> }>("/api/strm/delete-events"),
      apiFetch<{ configuredServers?: Array<{ kind: string; baseUrl: string; configured: boolean }>; total?: number }>("/api/media-server/audit"),
      apiFetch<{ total?: number; items?: Array<Record<string, unknown>> }>("/api/douban/wish?limit=8"),
      apiFetch<{ cursor?: Record<string, unknown> }>("/api/115/life"),
    ]);
    if (rootRes.ok && rootRes.data) setStrmRoot(rootRes.data);
    if (ovRes.ok && ovRes.data) setStrmOverview(ovRes.data);
    if (setRes.ok && setRes.data) setStrmSettings(setRes.data);
    if (mapRes.ok && mapRes.data?.mappings) setStrmMappings(mapRes.data.mappings);
    if (cfRes.ok && cfRes.data) {
      setStrmConflicts({
        total: Number(cfRes.data.total ?? 0),
        items: Array.isArray(cfRes.data.conflicts) ? cfRes.data.conflicts : [],
      });
    }
    if (delRes.ok && delRes.data?.events) setDeleteEvents(delRes.data.events);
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
    if (lifeRes.ok && lifeRes.data?.cursor) setLifeStatus(lifeRes.data.cursor);
  }, []);

  const loadMissing = useCallback(async () => {
    const res = await apiFetch<{ items?: Array<Record<string, unknown>> }>("/api/library/missing-episodes");
    if (res.ok && res.data?.items) setMissingItems(res.data.items);
  }, []);

  const loadDuplicates = useCallback(async () => {
    const res = await apiFetch<{ total?: number; redundantFileCount?: number; reclaimableBytes?: number; groups?: Array<Record<string, unknown>> }>("/api/library/quality-duplicates");
    if (res.ok && res.data) {
      setDupData({
        total: Number(res.data.total ?? 0),
        redundantFileCount: Number(res.data.redundantFileCount ?? 0),
        reclaimableBytes: Number(res.data.reclaimableBytes ?? 0),
        groups: Array.isArray(res.data.groups) ? res.data.groups : [],
      });
    }
  }, []);

  useEffect(() => {
    void loadAll();
    void loadCalendar();
  }, [loadAll, loadCalendar]);

  useEffect(() => {
    if (mainTab === "missing") void loadMissing();
    if (mainTab === "duplicates") void loadDuplicates();
  }, [mainTab, loadMissing, loadDuplicates]);

  const runTool = async (path: string, label: string, payload?: unknown, refreshCalendarAfter = false) => {
    setBusyPath(path);
    setFeedback(null);
    const res = await apiFetch<Record<string, unknown>>(path, { method: "POST", json: payload });
    setBusyPath(null);
    if (res.ok) {
      setFeedback({ kind: "ok", text: summarizeActionResponse(label, res.data) });
      await loadAll();
      if (refreshCalendarAfter) await loadCalendar();
    } else {
      setFeedback({ kind: "err", text: res.error || `执行「${label}」失败` });
    }
  };

  const saveStrmSettings = async () => {
    setBusyPath("/api/strm/settings");
    setFeedback(null);
    const res = await apiFetch("/api/strm/settings", { method: "PUT", json: strmSettings });
    setBusyPath(null);
    if (res.ok) {
      setFeedback({ kind: "ok", text: "OpenList 与 STRM 同步参数已保存" });
      await loadAll();
    } else {
      setFeedback({ kind: "err", text: res.error || "保存 STRM 设置失败" });
    }
  };

  const saveMapping = async () => {
    if (!editingMap) return;
    if (!editingMap.openlistPath?.trim() || !editingMap.localSubpath?.trim()) {
      setFeedback({ kind: "err", text: "请同时填写 OpenList 路径和本地子目录" });
      return;
    }
    const isEdit = Boolean(editingMap.id);
    const url = isEdit ? `/api/strm/mappings/${encodeURIComponent(editingMap.id!)}` : "/api/strm/mappings";
    setBusyPath(url);
    const res = await apiFetch(url, {
      method: isEdit ? "PUT" : "POST",
      json: {
        ...editingMap,
        openlistPath: editingMap.openlistPath.trim(),
        localSubpath: editingMap.localSubpath.trim(),
        enabled: editingMap.enabled !== false,
      },
    });
    setBusyPath(null);
    if (res.ok) {
      setEditingMap(null);
      setFeedback({ kind: "ok", text: isEdit ? "挂载映射已更新" : "新增挂载映射成功" });
      await loadAll();
    } else {
      setFeedback({ kind: "err", text: res.error || "保存映射失败" });
    }
  };

  const deleteMapping = async (id: string) => {
    const res = await apiFetch(`/api/strm/mappings/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (res.ok) {
      setFeedback({ kind: "ok", text: "已移除该条挂载映射" });
      await loadAll();
    } else {
      setFeedback({ kind: "err", text: res.error || "删除映射失败" });
    }
  };

  const openBrowseModal = async (targetPath: string) => {
    setBrowseOpen(true);
    setBrowseLoading(true);
    setBrowsePath(targetPath || "/");
    const res = await apiFetch<{ path?: string; entries?: OpenListEntry[] }>(
      `/api/strm/openlist/browse?path=${encodeURIComponent(targetPath || "/")}`,
    );
    setBrowseLoading(false);
    if (res.ok && res.data) {
      setBrowsePath(res.data.path || targetPath || "/");
      setBrowseEntries(Array.isArray(res.data.entries) ? res.data.entries : []);
    } else {
      setBrowseEntries([]);
    }
  };

  const resolveConflict = async (id: string, resolution: "keep_existing" | "replace" | "keep_both") => {
    const res = await apiFetch(`/api/strm/conflicts/${encodeURIComponent(id)}/resolve`, {
      method: "POST",
      json: { resolution },
    });
    if (res.ok) {
      setFeedback({ kind: "ok", text: "冲突裁决已保存" });
      await loadAll();
    } else {
      setFeedback({ kind: "err", text: res.error || "处理冲突失败" });
    }
  };

  const handleDeleteEvent = async (id: string, action: "approve" | "dismiss") => {
    const res = await apiFetch(`/api/strm/delete-events/${encodeURIComponent(id)}/action`, {
      method: "POST",
      json: { action },
    });
    if (res.ok) {
      setFeedback({ kind: "ok", text: action === "approve" ? "已批准删片事件" : "已忽略该删片事件" });
      await loadAll();
    } else {
      setFeedback({ kind: "err", text: res.error || "操作失败" });
    }
  };

  const effectiveRoot = strmRoot?.strmRootDir || String(strmOverview?.strmRootDir || "/media");
  const displayDates = calendar?.dates && calendar.dates.length > 0 ? calendar.dates : fallbackDates;
  const todayDate = calendar?.todayDate || fallbackDates[fallbackDates.length - 1]?.date;

  return (
    <div class="col" style={{ gap: "16px" }}>
      <div class="panel-head" style={{ marginBottom: 0 }}>
        <div class="tabs">
          <button type="button" class={`tab ${mainTab === "strm" ? "active" : ""}`} onClick={() => setMainTab("strm")}>
            STRM 与刮削
          </button>
          <button type="button" class={`tab ${mainTab === "missing" ? "active" : ""}`} onClick={() => setMainTab("missing")}>
            剧集补缺
          </button>
          <button type="button" class={`tab ${mainTab === "duplicates" ? "active" : ""}`} onClick={() => setMainTab("duplicates")}>
            画质去重
          </button>
        </div>
        <button type="button" class="btn btn-sm" onClick={() => void loadAll()}>
          <Icon name="refresh" size={14} /> 刷新数据
        </button>
      </div>

      {feedback && (
        <div class={`alert ${feedback.kind === "ok" ? "alert-ok" : "alert-err"}`}>{feedback.text}</div>
      )}

      {mainTab === "strm" && (
        <div class="col" style={{ gap: "16px" }}>
          <div class="stat-grid">
            <div class="stat-card">
              <div class="stat-label">STRM 文件条目</div>
              <div class="stat-value">{Number(strmOverview?.entries ?? 0).toLocaleString()}</div>
              <div class="stat-sub">目录索引 {Number(strmOverview?.dirIndexCount ?? 0).toLocaleString()} 条</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">挂载映射数量</div>
              <div class="stat-value">{strmMappings.length}</div>
              <div class="stat-sub mono">{effectiveRoot}</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">待裁决冲突</div>
              <div class="stat-value">{strmConflicts.total}</div>
              <div class="stat-sub">跨盘同名/多版本保护</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">累计刮削记录</div>
              <div class="stat-value">{Number(strmOverview?.scrapeCount ?? 0).toLocaleString()}</div>
              <div class="stat-sub">删片事件 {deleteEvents.length} 条</div>
            </div>
          </div>

          <div class="tabs">
            <button type="button" class={`tab ${strmTab === "mappings" ? "active" : ""}`} onClick={() => setStrmTab("mappings")}>
              挂载映射与 OpenList
            </button>
            <button type="button" class={`tab ${strmTab === "enhance" ? "active" : ""}`} onClick={() => setStrmTab("enhance")}>
              刮削 · 审计 · 签到
            </button>
            <button type="button" class={`tab ${strmTab === "conflicts" ? "active" : ""}`} onClick={() => setStrmTab("conflicts")}>
              冲突处理（{strmConflicts.total}）
            </button>
            <button type="button" class={`tab ${strmTab === "deletes" ? "active" : ""}`} onClick={() => setStrmTab("deletes")}>
              删片安全事件（{deleteEvents.length}）
            </button>
          </div>

          {strmTab === "mappings" && (
            <div class="col" style={{ gap: "16px" }}>
              <div class="card row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                <div>
                  <div style={{ fontWeight: 700, fontSize: "13.5px" }}>
                    当前生效本地 STRM 根目录：
                    <code class="mono" style={{ padding: "2px 7px", borderRadius: "4px", background: "var(--bg-sunken)", marginLeft: "4px" }}>
                      {effectiveRoot}
                    </code>
                  </div>
                  <div class="dim" style={{ fontSize: "12px", marginTop: "3px" }}>
                    {strmRoot?.sentinelMessage || "请确保该目录已正确挂载至宿主机对应位置。"}
                  </div>
                </div>
                <button type="button" class="btn btn-sm" onClick={() => navigate("/settings#strm-root")}>
                  修改根目录 →
                </button>
              </div>

              <section class="card col">
                <div class="row" style={{ justifyContent: "space-between" }}>
                  <h2 class="h2">STRM 挂载映射（{strmMappings.length}）</h2>
                  <div class="row" style={{ gap: "8px" }}>
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() =>
                        setEditingMap({
                          openlistPath: "/",
                          localSubpath: "",
                          embyPathPrefix: "",
                          mediaKind: "movie",
                          enabled: true,
                        })
                      }
                    >
                      + 新增映射
                    </button>
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      disabled={busyPath === "/api/tools/strm/sync"}
                      onClick={() => void runTool("/api/tools/strm/sync", "STRM 全量同步")}
                    >
                      {busyPath === "/api/tools/strm/sync" ? "同步中..." : "立即同步"}
                    </button>
                  </div>
                </div>

                {editingMap && (
                  <div class="card col" style={{ background: "var(--bg-elevated)", gap: "10px" }}>
                    <div class="row" style={{ justifyContent: "space-between" }}>
                      <h3 class="h3">{editingMap.id ? "编辑挂载映射" : "新增挂载映射"}</h3>
                      <button type="button" class="btn btn-ghost btn-sm" onClick={() => setEditingMap(null)}>取消</button>
                    </div>
                    <div class="form-grid">
                      <div class="field">
                        <label class="field-label">OpenList 远端路径</label>
                        <div class="row" style={{ gap: "6px" }}>
                          <input
                            class="input mono"
                            style={{ flex: 1 }}
                            placeholder="/quark/电影"
                            value={editingMap.openlistPath || ""}
                            onInput={(e) => setEditingMap({ ...editingMap, openlistPath: (e.target as HTMLInputElement).value })}
                          />
                          <button type="button" class="btn btn-sm" onClick={() => void openBrowseModal(editingMap.openlistPath || "/")}>
                            浏览
                          </button>
                        </div>
                      </div>
                      <div class="field">
                        <label class="field-label">本地子目录（相对 {effectiveRoot}）</label>
                        <input
                          class="input mono"
                          placeholder="Movies/夸克"
                          value={editingMap.localSubpath || ""}
                          onInput={(e) => setEditingMap({ ...editingMap, localSubpath: (e.target as HTMLInputElement).value })}
                        />
                      </div>
                      <div class="field">
                        <label class="field-label">Emby 路径前缀（可选）</label>
                        <input
                          class="input mono"
                          placeholder="/media/Movies"
                          value={editingMap.embyPathPrefix || ""}
                          onInput={(e) => setEditingMap({ ...editingMap, embyPathPrefix: (e.target as HTMLInputElement).value })}
                        />
                      </div>
                      <div class="field">
                        <label class="field-label">媒体类型</label>
                        <select
                          class="select"
                          value={editingMap.mediaKind || "mixed"}
                          onChange={(e) => setEditingMap({ ...editingMap, mediaKind: (e.target as HTMLSelectElement).value })}
                        >
                          <option value="movie">电影</option>
                          <option value="tv">剧集</option>
                          <option value="anime">动漫</option>
                          <option value="mixed">混合</option>
                        </select>
                      </div>
                    </div>
                    <div class="row" style={{ justifyContent: "flex-end" }}>
                      <button type="button" class="btn btn-primary btn-sm" onClick={() => void saveMapping()}>
                        保存映射
                      </button>
                    </div>
                  </div>
                )}

                {strmMappings.length === 0 ? (
                  <div class="empty">
                    <div class="empty-title">暂无 STRM 挂载映射</div>
                    <div class="empty-desc">点击右上角「+ 新增映射」关联 OpenList 云盘目录与本地 {effectiveRoot} 子目录。</div>
                  </div>
                ) : (
                  <div class="table-wrap">
                    <table class="table">
                      <thead>
                        <tr>
                          <th>网盘 / 标签</th>
                          <th>OpenList 路径</th>
                          <th>本地完整路径</th>
                          <th>Emby 前缀</th>
                          <th>类型</th>
                          <th>状态</th>
                          <th>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {strmMappings.map((m) => (
                          <tr key={m.id}>
                            <td style={{ fontWeight: 650 }}>{m.storageLabel || m.connectedStorageId || "默认"}</td>
                            <td class="mono" style={{ wordBreak: "break-all" }}>{m.openlistPath || "/"}</td>
                            <td class="mono" style={{ wordBreak: "break-all" }}>{joinLocalSubpath(effectiveRoot, m.localSubpath)}</td>
                            <td class="mono dim">{m.embyPathPrefix || "—"}</td>
                            <td>{m.mediaKind || "混合"}</td>
                            <td>
                              <span class={`tag ${m.enabled === false ? "" : "tag-ok"}`}>
                                {m.enabled === false ? "停用" : "启用"}
                              </span>
                            </td>
                            <td>
                              <div class="row" style={{ gap: "6px", flexWrap: "nowrap" }}>
                                <button type="button" class="btn btn-sm" onClick={() => setEditingMap({ ...m })}>
                                  编辑
                                </button>
                                <button type="button" class="btn btn-danger btn-sm" onClick={() => void deleteMapping(m.id)}>
                                  删除
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              <section class="card col">
                <div class="row" style={{ justifyContent: "space-between" }}>
                  <h2 class="h2">OpenList 连接与防删阈值设置</h2>
                  <div class="row" style={{ gap: "8px" }}>
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={busyPath === "/api/strm/openlist/test"}
                      onClick={() => void runTool("/api/strm/openlist/test", "OpenList 连通测试")}
                    >
                      {busyPath === "/api/strm/openlist/test" ? "测试中..." : "测试连通"}
                    </button>
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      disabled={busyPath === "/api/strm/settings"}
                      onClick={() => void saveStrmSettings()}
                    >
                      保存设置
                    </button>
                  </div>
                </div>
                <div class="form-grid">
                  <div class="field">
                    <label class="field-label">OpenList 服务地址</label>
                    <input
                      class="input mono"
                      placeholder="http://openlist:5244"
                      value={String(strmSettings.openlistBaseUrl ?? "")}
                      onInput={(e) => setStrmSettings({ ...strmSettings, openlistBaseUrl: (e.target as HTMLInputElement).value })}
                    />
                  </div>
                  <div class="field">
                    <label class="field-label">播放地址前缀</label>
                    <input
                      class="input mono"
                      placeholder="http://openlist:5244/d"
                      value={String(strmSettings.playUrlPrefix ?? "")}
                      onInput={(e) => setStrmSettings({ ...strmSettings, playUrlPrefix: (e.target as HTMLInputElement).value })}
                    />
                  </div>
                  <div class="field">
                    <label class="field-label">OpenList Token（已脱敏保护）</label>
                    <input
                      class="input"
                      type="password"
                      placeholder={strmSettings.hasOpenListToken ? "••••••••（已配置，留空保持不变）" : "请输入 Token"}
                      value=""
                      onInput={(e) => setStrmSettings({ ...strmSettings, openlistToken: (e.target as HTMLInputElement).value })}
                    />
                  </div>
                  <div class="field">
                    <label class="field-label">批量删片熔断阈值</label>
                    <input
                      class="input"
                      type="number"
                      value={String(strmSettings.deleteBatchFuseCount ?? 20)}
                      onInput={(e) => setStrmSettings({ ...strmSettings, deleteBatchFuseCount: Number((e.target as HTMLInputElement).value) })}
                    />
                  </div>
                </div>
              </section>
            </div>
          )}

          {strmTab === "enhance" && (
            <div class="col" style={{ gap: "16px" }}>
              <div class="form-grid">
                <section class="card col">
                  <h2 class="h2">元信息刮削与海报补全</h2>
                  <p class="muted" style={{ margin: 0, fontSize: "13px" }}>
                    补齐缺失的 NFO、封面与分集简介（严格先重命名后刮削门禁）。
                  </p>
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={busyPath === "/api/tools/scrape/run"}
                    onClick={() => void runTool("/api/tools/scrape/run", "元信息刮削")}
                  >
                    {busyPath === "/api/tools/scrape/run" ? "刮削中..." : "开始补全"}
                  </button>
                </section>

                <section class="card col">
                  <div class="row" style={{ justifyContent: "space-between" }}>
                    <h2 class="h2">Emby / Jellyfin 只读审计</h2>
                    {auditInfo && auditInfo.configuredServers.length > 0 && <span class="tag tag-ok">已配置</span>}
                  </div>
                  {auditInfo && auditInfo.configuredServers.length > 0 && (
                    <div class="dim mono" style={{ fontSize: "11.5px", wordBreak: "break-all" }}>
                      {auditInfo.configuredServers.map((s) => `${s.kind.toUpperCase()}: ${s.baseUrl}`).join(" · ")}
                    </div>
                  )}
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={busyPath === "/api/tools/media-audit/run"}
                    onClick={() => void runTool("/api/tools/media-audit/run", "媒体审计")}
                  >
                    {busyPath === "/api/tools/media-audit/run" ? "审计中..." : "发起只读审计"}
                  </button>
                </section>

                <section class="card col">
                  <h2 class="h2">豆瓣想看与 115 生活事件流</h2>
                  <div class="row" style={{ gap: "6px", flexWrap: "wrap" }}>
                    {doubanInfo && <span class="tag tag-cyan">豆瓣想看 {doubanInfo.total} 部</span>}
                    {lifeStatus && (
                      <span class={`tag ${lifeStatus.enabled ? "tag-ok" : ""}`}>
                        115 生活流：{lifeStatus.enabled ? "已开启" : "未开启"}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={busyPath === "/api/tools/pan115-life/sync"}
                    onClick={() => void runTool("/api/tools/pan115-life/sync", "115 生活事件同步")}
                  >
                    {busyPath === "/api/tools/pan115-life/sync" ? "同步中..." : "检查 115 生活流"}
                  </button>
                </section>
              </div>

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
                      115 网盘严守零外呼红线，仅支持本地手动确认签到。
                    </div>
                  </div>
                  <div class="row" style={{ gap: "8px" }}>
                    <button type="button" class="btn btn-sm" disabled={calLoading} onClick={() => void loadCalendar()}>
                      刷新日历
                    </button>
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      disabled={busyPath === "/api/tools/checkin/pan115-confirm"}
                      onClick={() =>
                        void runTool("/api/tools/checkin/pan115-confirm", "115 手动签到确认", { channel: "pan115", manual: true }, true)
                      }
                    >
                      手动确认 115 今日已签
                    </button>
                  </div>
                </div>
                <div class="checkin-grid">
                  {displayDates.slice(-14).map((day) => {
                    const summary = summarizeDayCell(day);
                    const isToday = day.date === todayDate;
                    return (
                      <div key={day.date} class={checkinDayClass(summary.status, isToday)} title={summary.tooltip}>
                        <div class="mono" style={{ fontWeight: 700 }}>
                          {formatShortDate(day.date)}{isToday ? " · 今日" : ""}
                        </div>
                        <div style={{ fontSize: "11px", marginTop: "3px" }}>
                          {calLoading && !calendar ? "同步中..." : checkinStatusLabel(summary.status)}
                        </div>
                        {summary.badges.length > 0 && (
                          <div class="checkin-channels">
                            {summary.badges.slice(0, 3).map((b) => (
                              <span key={b.ch} class="checkin-ch-pill">{b.label}</span>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            </div>
          )}

          {strmTab === "conflicts" && (
            <section class="card col">
              <h2 class="h2">跨盘同名与多版本冲突（共 {strmConflicts.total} 项）</h2>
              {strmConflicts.items.length === 0 ? (
                <div class="empty"><div class="empty-title">当前没有待处理的 STRM 冲突</div></div>
              ) : (
                <div class="table-wrap">
                  <table class="table">
                    <thead>
                      <tr>
                        <th>识别键 / 影片</th>
                        <th>状态</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {strmConflicts.items.slice(0, 40).map((c, idx) => {
                        const cid = String(c.id ?? idx);
                        return (
                          <tr key={cid}>
                            <td class="mono" style={{ wordBreak: "break-all" }}>
                              {String(c.identityKey ?? c.title ?? `冲突 #${idx + 1}`)}
                            </td>
                            <td>
                              <span class={`tag ${String(c.status) === "resolved" ? "tag-ok" : "tag-warn"}`}>
                                {String(c.status ?? "pending")}
                              </span>
                            </td>
                            <td>
                              <div class="row" style={{ gap: "5px", flexWrap: "nowrap" }}>
                                <button type="button" class="btn btn-sm" onClick={() => void resolveConflict(cid, "keep_existing")}>保留现有</button>
                                <button type="button" class="btn btn-sm" onClick={() => void resolveConflict(cid, "replace")}>替换为新</button>
                                <button type="button" class="btn btn-sm" onClick={() => void resolveConflict(cid, "keep_both")}>保留两者</button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {strmTab === "deletes" && (
            <section class="card col">
              <h2 class="h2">三层防误删安全事件（{deleteEvents.length}）</h2>
              {deleteEvents.length === 0 ? (
                <div class="empty"><div class="empty-title">当前没有触发熔断的删片事件</div></div>
              ) : (
                <div class="col" style={{ gap: "8px" }}>
                  {deleteEvents.map((ev, idx) => {
                    const eid = String(ev.id ?? idx);
                    return (
                      <div key={eid} class="switch-row">
                        <div style={{ fontSize: "12.5px" }}>
                          <div style={{ fontWeight: 700 }}>{String(ev.reason ?? ev.action ?? "删片熔断事件")}</div>
                          <div class="dim mono" style={{ fontSize: "11.5px" }}>{String(ev.createdAt ?? "")} · 状态：{String(ev.status ?? "pending")}</div>
                        </div>
                        <div class="row" style={{ gap: "6px" }}>
                          <button type="button" class="btn btn-sm" onClick={() => void handleDeleteEvent(eid, "dismiss")}>忽略</button>
                          <button type="button" class="btn btn-danger btn-sm" onClick={() => void handleDeleteEvent(eid, "approve")}>确认删除</button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          <section class="col" style={{ gap: "6px" }}>
            <div class="row" style={{ justifyContent: "space-between" }}>
              <h3 class="h3">实时 STRM 与任务滚动日志</h3>
              <button type="button" class="btn btn-sm" onClick={() => setShowLogsDrawer((v) => !v)}>
                {showLogsDrawer ? "折叠日志" : "展开日志"}
              </button>
            </div>
            {showLogsDrawer && <SmartLogStream scope="all" compact />}
          </section>
        </div>
      )}

      {mainTab === "missing" && (
        <section class="card col">
          <h2 class="h2">剧集补缺清单（{missingItems.length}）</h2>
          {missingItems.length === 0 ? (
            <div class="empty"><div class="empty-title">暂未检测到缺集剧集</div></div>
          ) : (
            <div class="table-wrap">
              <table class="table">
                <thead>
                  <tr>
                    <th>剧集标题</th>
                    <th>缺集详情</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {missingItems.map((it, idx) => (
                    <tr key={idx}>
                      <td style={{ fontWeight: 700 }}>{String(it.title ?? `剧集 #${idx + 1}`)}</td>
                      <td class="mono">{String(it.missingEpisodes ?? it.missingCount ?? "—")}</td>
                      <td>
                        {it.tmdbId ? (
                          <button type="button" class="btn btn-sm" onClick={() => navigate(`/show/${String(it.tmdbId)}?type=tv`)}>
                            查看详情
                          </button>
                        ) : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {mainTab === "duplicates" && (
        <section class="card col">
          <h2 class="h2">画质去重分析</h2>
          {dupData && (
            <div class="row" style={{ gap: "8px", flexWrap: "wrap" }}>
              <span class="tag tag-cyan">重复组 {dupData.total}</span>
              <span class="tag">冗余文件 {dupData.redundantFileCount} 项</span>
              <span class="tag tag-warn">预计可释放 {formatBytes(dupData.reclaimableBytes)}</span>
            </div>
          )}
          {!dupData || dupData.groups.length === 0 ? (
            <div class="empty"><div class="empty-title">暂未发现可合并去重的重复视频组</div></div>
          ) : (
            <div class="col" style={{ gap: "8px" }}>
              {dupData.groups.slice(0, 30).map((g, idx) => (
                <div key={idx} class="switch-row">
                  <div style={{ fontSize: "12.5px" }}>
                    <strong>{String(g.title ?? g.identityKey ?? `重复组 #${idx + 1}`)}</strong>
                    <div class="dim mono" style={{ fontSize: "11.5px" }}>{String(g.count ?? "")} 份版本</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {browseOpen && (
        <div class="modal-backdrop" onClick={() => setBrowseOpen(false)}>
          <div class="modal-box" onClick={(e) => e.stopPropagation()} style={{ padding: "16px" }}>
            <div class="row" style={{ justifyContent: "space-between", marginBottom: "10px" }}>
              <h3 class="h2">浏览 OpenList 目录</h3>
              <button type="button" class="btn btn-sm" onClick={() => setBrowseOpen(false)}>关闭</button>
            </div>
            <div class="row" style={{ marginBottom: "10px" }}>
              <code class="mono" style={{ flex: 1, padding: "4px 8px", borderRadius: "4px", background: "var(--bg-sunken)" }}>
                {browsePath}
              </code>
              <button
                type="button"
                class="btn btn-primary btn-sm"
                onClick={() => {
                  if (editingMap) setEditingMap({ ...editingMap, openlistPath: browsePath });
                  setBrowseOpen(false);
                }}
              >
                选择当前目录
              </button>
            </div>
            <div style={{ maxHeight: "340px", overflowY: "auto", border: "2px solid var(--border)", borderRadius: "6px" }}>
              {browseLoading ? (
                <div style={{ padding: "20px", textAlign: "center" }} class="muted">正在读取 OpenList 目录...</div>
              ) : browseEntries.length === 0 ? (
                <div style={{ padding: "20px", textAlign: "center" }} class="muted">当前目录为空或无法连接 OpenList</div>
              ) : (
                browseEntries.map((ent, idx) => (
                  <button
                    key={idx}
                    type="button"
                    class="modal-item"
                    onClick={() => {
                      const next = browsePath.replace(/\/+$/, "") + "/" + ent.name;
                      void openBrowseModal(next);
                    }}
                  >
                    <span class="mono">{ent.isDir === false ? "📄 " : "📁 "}{ent.name}</span>
                    <span class="dim" style={{ fontSize: "11.5px" }}>进入</span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// /system 原版三分栏：系统概览 / 运行日志 / 错误日志（带智能吸底滚动）
// ============================================================
function SystemPane() {
  const [tab, setTab] = useState<"overview" | "runtime" | "errors">("overview");
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [errorUnread, setErrorUnread] = useState(0);

  const loadInfo = useCallback(async () => {
    const [infoRes, metaRes] = await Promise.all([
      apiFetch<SystemInfo>("/api/system/info"),
      apiFetch<{ unreadCount?: number }>("/api/system/logs/meta", { skipAuthRedirect: true }),
    ]);
    if (infoRes.ok && infoRes.data) setInfo(infoRes.data);
    if (metaRes.ok && metaRes.data) setErrorUnread(metaRes.data.unreadCount || 0);
  }, []);

  useEffect(() => {
    void loadInfo();
  }, [loadInfo]);

  return (
    <div class="col" style={{ gap: "16px" }}>
      <div class="panel-head" style={{ marginBottom: 0 }}>
        <div class="tabs">
          <button type="button" class={`tab ${tab === "overview" ? "active" : ""}`} onClick={() => setTab("overview")}>
            系统概览
          </button>
          <button type="button" class={`tab ${tab === "runtime" ? "active" : ""}`} onClick={() => setTab("runtime")}>
            运行日志
          </button>
          <button type="button" class={`tab ${tab === "errors" ? "active" : ""}`} onClick={() => setTab("errors")}>
            错误日志 {errorUnread > 0 ? `(${errorUnread})` : ""}
          </button>
        </div>
        <button type="button" class="btn btn-sm" onClick={() => void loadInfo()}>
          <Icon name="refresh" size={14} /> 刷新状态
        </button>
      </div>

      {tab === "overview" && (
        <div class="col" style={{ gap: "16px" }}>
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
              <div class="stat-sub">今日操作 {info?.todayLog?.todayOperationCount ?? 0} · 错误 {info?.todayLog?.todayErrorCount ?? 0}</div>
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
        </div>
      )}

      {tab === "runtime" && <SmartLogStream scope="all" />}
      {tab === "errors" && <SmartLogStream scope="errors" />}
    </div>
  );
}
