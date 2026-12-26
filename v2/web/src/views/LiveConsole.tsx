import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { apiFetch, formatBytes, formatTime, formatUptime, useSSE } from "../api";
import type { ActivityJob, LogEntry, NotificationItem, NotificationMeta, SSEEvent, SystemInfo } from "../types";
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
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [mRes, lRes] = await Promise.all([
      apiFetch<NotificationMeta>("/api/notifications/meta"),
      apiFetch<{ items?: NotificationItem[] }>("/api/notifications"),
    ]);
    if (mRes.ok && mRes.data) setMeta(mRes.data);
    if (lRes.ok && lRes.data?.items) setItems(lRes.data.items);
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
      setMsg(res.error || "一键已读失败");
      return;
    }
    setMsg(`已将 ${res.data?.updated ?? 0} 条通知标记为已读`);
    await load();
    onChanged?.();
  };

  return (
    <div class="col" style={{ gap: "16px" }}>
      <div class="panel-head" style={{ marginBottom: 0 }}>
        <div class="row">
          <h1 class="h1">通知中心</h1>
          <span class="tag tag-accent">未读 {meta?.unreadCount ?? 0}</span>
          <span class="tag">累计 {meta?.total ?? 0}</span>
        </div>
        <button type="button" class="btn btn-primary btn-sm" disabled={busy} onClick={() => void markAllRead()}>
          一键全部已读
        </button>
      </div>

      {msg && <div class="alert alert-ok">{msg}</div>}

      {items.length === 0 ? (
        <div class="empty">
          <div class="empty-title">暂无通知明细列表</div>
          <div class="empty-desc">
            当前未读统计为 {meta?.unreadCount ?? 0} 条；完整历史通知分页流将在后续阶段接入。右上角按钮可立即清零未读角标。
          </div>
        </div>
      ) : (
        <div class="col">
          {items.map((n) => (
            <div class="card row" key={n.id} style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
              <div>
                <div class="row">
                  <span class="h3">{n.title || n.kind || "系统通知"}</span>
                  {!n.read && <span class="tag tag-accent">未读</span>}
                </div>
                <div class="muted mt-1" style={{ fontSize: "13px" }}>{n.message || "—"}</div>
              </div>
              <span class="dim mono" style={{ fontSize: "11.5px" }}>{formatTime(n.createdAt)}</span>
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
  const [feedback, setFeedback] = useState<string | null>(null);
  const [template, setTemplate] = useState("{title} ({year})/Season {season:02}/{title}.S{season:02}E{episode:02}.{quality}{ext}");

  const trigger = async (actionPath: string, label: string) => {
    setFeedback(null);
    const res = await apiFetch(actionPath, { method: "POST" });
    setFeedback(
      res.ok
        ? `已下发「${label}」任务`
        : res.notReady ? `「${label}」执行接口将在后续阶段接入` : res.error || `触发「${label}」失败`,
    );
  };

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
            <button key={k} type="button" class={`tab ${active === k ? "active" : ""}`} onClick={() => setActive(k)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {feedback && <div class="alert alert-warn">{feedback}</div>}

      {active === "scan" && (
        <section class="card col">
          <div class="row" style={{ justifyContent: "space-between" }}>
            <h2 class="h2">增量目录指纹扫描</h2>
            <button type="button" class="btn btn-primary btn-sm" onClick={() => void trigger("/api/library/scan", "目录扫描")}>
              启动扫描
            </button>
          </div>
          <p class="muted" style={{ margin: 0, fontSize: "13px" }}>
            基于 O(1) 目录指纹哈希短路跳过未变动目录，仅增量拉取变更文件节点并落入 PostgreSQL。
          </p>
        </section>
      )}
      {active === "identify" && (
        <section class="card col">
          <div class="row" style={{ justifyContent: "space-between" }}>
            <h2 class="h2">TMDB / AI 智能识别</h2>
            <button type="button" class="btn btn-primary btn-sm" onClick={() => void trigger("/api/library/identify", "智能识别")}>
              批量识别待匹配项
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
            <button type="button" class="btn btn-primary btn-sm" onClick={() => void trigger("/api/library/template", "保存命名模板")}>
              保存模板
            </button>
          </div>
        </section>
      )}
      {active === "organize" && (
        <section class="card col">
          <div class="row" style={{ justifyContent: "space-between" }}>
            <h2 class="h2">非破坏性安全整理</h2>
            <button type="button" class="btn btn-primary btn-sm" onClick={() => void trigger("/api/library/organize/preview", "生成整理预览")}>
              生成预览计划
            </button>
          </div>
          <p class="muted" style={{ margin: 0, fontSize: "13px" }}>
            全程不删除视频、不覆盖多版本；保留字幕语言与 forced 标记，写超时前先执行回读核实。
          </p>
        </section>
      )}
      {active === "drift" && (
        <section class="card col">
          <div class="row" style={{ justifyContent: "space-between" }}>
            <h2 class="h2">漂移索引核对</h2>
            <button type="button" class="btn btn-sm" onClick={() => void trigger("/api/library/drift/check", "核对漂移索引")}>
              检查本地与网盘差异
            </button>
          </div>
          <div class="empty">
            <div class="empty-title">暂无待处理漂移项</div>
            <div class="empty-desc">检测到云端手动移动、删档或改名产生的路径漂移时，将在此列出修复建议。</div>
          </div>
        </section>
      )}
    </div>
  );
}

// ============================================================
// /library/tools STRM / 刮削 / 14 天签到 / Emby 审计 / 115 生活事件
// ============================================================
function LibraryToolsPane() {
  const [feedback, setFeedback] = useState<string | null>(null);
  const days = useMemo(() => {
    const out: string[] = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400_000);
      out.push(`${d.getMonth() + 1}/${d.getDate()}`);
    }
    return out;
  }, []);

  const runTool = async (path: string, label: string) => {
    setFeedback(null);
    const res = await apiFetch(path, { method: "POST" });
    setFeedback(
      res.ok ? `已执行「${label}」` : res.notReady ? `「${label}」接口将在后续阶段接入` : res.error || `执行失败`,
    );
  };

  return (
    <div class="col" style={{ gap: "18px" }}>
      <div class="panel-head" style={{ marginBottom: 0 }}>
        <div>
          <h1 class="h1">片库工具台</h1>
          <div class="dim" style={{ fontSize: "12.5px" }}>STRM 聚合、刮削增强、14 天签到日历、Emby 审计与 115 生活事件流</div>
        </div>
      </div>

      {feedback && <div class="alert alert-warn">{feedback}</div>}

      <div class="form-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))" }}>
        <section class="card col">
          <h2 class="h2">STRM 聚合生成</h2>
          <p class="muted" style={{ margin: 0, fontSize: "13px" }}>按统一规则为已入库多网盘视频生成轻量 STRM 索引与目录结构。</p>
          <div><button type="button" class="btn btn-sm" onClick={() => void runTool("/api/tools/strm/sync", "STRM 聚合")}>立即同步</button></div>
        </section>

        <section class="card col">
          <h2 class="h2">元信息刮削与海报补全</h2>
          <p class="muted" style={{ margin: 0, fontSize: "13px" }}>补齐缺失的 NFO、封面与分集简介，供 Emby / Jellyfin / Plex 秒扫。</p>
          <div><button type="button" class="btn btn-sm" onClick={() => void runTool("/api/tools/scrape/run", "元信息刮削")}>开始补全</button></div>
        </section>

        <section class="card col">
          <h2 class="h2">Emby / Jellyfin 缺集与洗版审计</h2>
          <p class="muted" style={{ margin: 0, fontSize: "13px" }}>核对媒体服务器实际可播放集数与网盘事实库差异。</p>
          <div><button type="button" class="btn btn-sm" onClick={() => void runTool("/api/tools/media-audit/run", "媒体审计")}>发起审计</button></div>
        </section>

        <section class="card col">
          <h2 class="h2">115 生活事件流</h2>
          <p class="muted" style={{ margin: 0, fontSize: "13px" }}>基于游标增量同步云端新增/移动/删除事件，快速触发局部刷新。</p>
          <div><button type="button" class="btn btn-sm" onClick={() => void runTool("/api/tools/pan115-life/sync", "115 生活事件同步")}>查看与同步</button></div>
        </section>
      </div>

      <section class="card col">
        <div class="row" style={{ justifyContent: "space-between" }}>
          <div>
            <h2 class="h2">近 14 天签到日历</h2>
            <div class="dim" style={{ fontSize: "12px", marginTop: "2px" }}>
              说明：<strong style={{ color: "var(--amber)" }}>115 网盘仅支持手动确认签到</strong>，不执行自动静默签到。
            </div>
          </div>
          <button type="button" class="btn btn-primary btn-sm" onClick={() => void runTool("/api/tools/checkin/pan115-confirm", "115 手动签到确认")}>
            手动确认 115 今日已签
          </button>
        </div>
        <div class="checkin-grid">
          {days.map((d, idx) => (
            <div key={d} class={`checkin-day ${idx === 13 ? "" : ""}`}>
              <div class="mono" style={{ fontWeight: 600 }}>{d}</div>
              <div class="dim" style={{ fontSize: "11px", marginTop: "2px" }}>待同步</div>
            </div>
          ))}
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
    const ordered = [...(res.data || [])].reverse();
    setLogs(ordered);
    setSelected((prev) => prev || ordered[ordered.length - 1] || null);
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
        const normalized: LogEntry = {
          id: entry.id || `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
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
        setLogs((prev) => [...prev.slice(-299), normalized]);
      },
      [scope, level],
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
