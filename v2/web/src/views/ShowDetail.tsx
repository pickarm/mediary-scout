import { useCallback, useEffect, useState } from "preact/hooks";
import { apiFetch, mediaTypeLabel, posterUrl, workStatusLabel } from "../api";
import { navigate } from "../router";
import type { WorkItem } from "../types";
import { Icon } from "../components/Icons";

interface ShowDetailProps {
  mode: "show" | "foreign";
  tmdbId?: string;
  workflowRunId?: string;
  mediaTypeHint?: string;
}

interface EpisodeEntry {
  season?: number;
  episode?: number;
  code?: string;
  title?: string;
  ready?: boolean;
  status?: string;
}

interface CopyEntry {
  driveId?: string;
  label?: string;
  status?: string;
  path?: string;
}

function normalizeArray<T>(raw: unknown): T[] {
  return Array.isArray(raw) ? (raw as T[]) : [];
}

export function ShowDetail({ mode, tmdbId, workflowRunId, mediaTypeHint }: ShowDetailProps) {
  const [work, setWork] = useState<WorkItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [hint, setHint] = useState<string | null>(null);
  const [selectedSeason, setSelectedSeason] = useState<number>(1);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [imgFailed, setImgFailed] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setHint(null);
    if (mode === "foreign") {
      const res = await apiFetch<WorkItem>(`/api/foreign-work/${encodeURIComponent(workflowRunId || "")}`);
      setLoading(false);
      if (res.ok && res.data) {
        setWork(res.data);
      } else {
        setWork(null);
        setHint(res.notReady ? "异作品确认接口将在后续阶段接入" : res.error);
      }
      return;
    }

    const res = await apiFetch<WorkItem>(
      `/api/show/${encodeURIComponent(tmdbId || "")}${mediaTypeHint ? `?type=${encodeURIComponent(mediaTypeHint)}` : ""}`,
    );
    if (res.ok && res.data) {
      setWork(res.data);
      setLoading(false);
      return;
    }

    // 降级：从已入库海报墙索引中按 TMDB 编号查找本地作品事实
    const wallRes = await apiFetch<{ items: WorkItem[] }>(`/api/library/media?search=${encodeURIComponent(tmdbId || "")}&pageSize=20`);
    const hit = wallRes.ok
      ? wallRes.data?.items?.find((it) => String(it.tmdbId) === String(tmdbId))
      : undefined;
    if (hit) {
      setWork(hit);
    } else {
      setWork(null);
      setHint(res.notReady ? "作品详情聚合接口将在后续阶段接入，当前仅展示已入库作品信息。" : res.error);
    }
    setLoading(false);
  }, [mode, tmdbId, workflowRunId, mediaTypeHint]);

  useEffect(() => {
    setImgFailed(false);
    void loadData();
  }, [loadData]);

  const toggleAutoAcquire = async () => {
    if (!work) return;
    setSaving(true);
    setFeedback(null);
    const next = !work.autoAcquire;
    const res = await apiFetch(`/api/show/${work.tmdbId}/auto-acquire`, {
      method: "POST",
      json: { autoAcquire: next, workId: work.id },
    });
    setSaving(false);
    if (res.ok) {
      setWork({ ...work, autoAcquire: next });
      setFeedback(next ? "已开启自动追更" : "已关闭自动追更");
    } else {
      setFeedback(res.notReady ? "追更开关写入接口将在后续阶段接入" : res.error || "更新追更状态失败");
    }
  };

  const submitNote = async (e: Event) => {
    e.preventDefault();
    if (!note.trim()) return;
    setSaving(true);
    setFeedback(null);
    const res = await apiFetch(`/api/show/${tmdbId || work?.tmdbId || ""}/feedback`, {
      method: "POST",
      json: { note: note.trim(), workId: work?.id },
    });
    setSaving(false);
    if (res.ok) {
      setNote("");
      setFeedback("已提交换源留言");
    } else {
      setFeedback(res.notReady ? "换源留言接口将在后续阶段接入" : res.error || "提交失败");
    }
  };

  const handleForeignDecision = async (action: "confirm" | "reject") => {
    setSaving(true);
    setFeedback(null);
    const res = await apiFetch(`/api/foreign-work/${encodeURIComponent(workflowRunId || "")}/${action}`, {
      method: "POST",
    });
    setSaving(false);
    setFeedback(
      res.ok
        ? action === "confirm" ? "已确认绑定此异作品" : "已忽略该候选"
        : res.notReady ? "异作品确认操作将在后续阶段接入" : res.error || "操作失败",
    );
  };

  const episodes = normalizeArray<EpisodeEntry>(work?.episodes);
  const copies = normalizeArray<CopyEntry>(work?.copies);
  const seasons = Array.from(new Set(episodes.map((e) => e.season || 1))).sort((a, b) => a - b);
  const visibleEps = seasons.length > 0 ? episodes.filter((e) => (e.season || 1) === selectedSeason) : episodes;
  const poster = !imgFailed ? posterUrl(work?.posterPath) : null;

  return (
    <div class="col" style={{ gap: "18px" }}>
      <div class="row">
        <button type="button" class="btn btn-sm" onClick={() => navigate("/")}>
          <Icon name="back" size={14} /> 返回列表
        </button>
        {mode === "foreign" && <span class="tag tag-warn">异作品确认任务：{workflowRunId}</span>}
      </div>

      {hint && <div class="alert alert-warn">{hint}</div>}
      {feedback && <div class="alert alert-ok">{feedback}</div>}

      {loading ? (
        <div class="empty"><div class="empty-title">正在加载作品信息...</div></div>
      ) : (
        <>
          <section class="detail-hero">
            <div class="poster-art" style={{ borderRadius: "12px", border: "1px solid var(--border)" }}>
              {poster ? (
                <img src={poster} alt={work?.title || ""} onError={() => setImgFailed(true)} />
              ) : (
                <div class="poster-fallback-title">{work?.title || `作品 ${tmdbId || workflowRunId || ""}`}</div>
              )}
            </div>

            <div class="col" style={{ justifyContent: "space-between" }}>
              <div>
                <div class="row" style={{ marginBottom: "8px" }}>
                  <span class="tag tag-accent">{mediaTypeLabel(work?.mediaType || mediaTypeHint)}</span>
                  <span class="tag">{work ? workStatusLabel(work.status) : "待获取详情"}</span>
                  {(work?.tmdbId || tmdbId) && <span class="tag mono">TMDB {work?.tmdbId || tmdbId}</span>}
                </div>
                <h1 class="h1" style={{ fontSize: "26px" }}>{work?.title || `TMDB #${tmdbId || workflowRunId || "未知"}`}</h1>
                {work?.originalTitle && <div class="muted mt-1">{work.originalTitle}</div>}
                <div class="row muted mt-2" style={{ fontSize: "13px" }}>
                  <span>发行年份：{work?.year || "—"}</span>
                  <span>首播日期：{work?.releaseDate || "—"}</span>
                  <span>主网盘：{work?.driveId || "—"}</span>
                </div>
              </div>

              <div class="row">
                {mode === "foreign" ? (
                  <>
                    <button type="button" class="btn btn-primary" disabled={saving} onClick={() => void handleForeignDecision("confirm")}>
                      确认关联此作品
                    </button>
                    <button type="button" class="btn btn-danger" disabled={saving} onClick={() => void handleForeignDecision("reject")}>
                      忽略并拒绝
                    </button>
                  </>
                ) : (
                  <button type="button" class={`btn ${work?.autoAcquire ? "btn-primary" : ""}`} disabled={saving || !work} onClick={() => void toggleAutoAcquire()}>
                    {work?.autoAcquire ? "追更已开启（点击暂停）" : "开启自动追更"}
                  </button>
                )}
              </div>
            </div>
          </section>

          <div class="form-grid">
            <section class="card">
              <div class="panel-head">
                <h2 class="h2">分季与剧集状态</h2>
                {seasons.length > 0 && (
                  <div class="tabs">
                    {seasons.map((s) => (
                      <button
                        key={s}
                        type="button"
                        class={`tab ${selectedSeason === s ? "active" : ""}`}
                        onClick={() => setSelectedSeason(s)}
                      >
                        第 {s} 季
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {visibleEps.length === 0 ? (
                <div class="muted" style={{ fontSize: "13px" }}>暂无分集进度数据（扫描或获取后自动展示）。</div>
              ) : (
                <div class="ep-grid">
                  {visibleEps.map((ep, idx) => (
                    <div key={`${ep.code || idx}`} class={`ep-cell ${ep.ready || ep.status === "ready" ? "ready" : ""}`}>
                      <div style={{ fontWeight: 650 }}>{ep.code || `E${String(ep.episode || idx + 1).padStart(2, "0")}`}</div>
                      <div class="dim" style={{ fontSize: "11.5px", marginTop: "2px" }}>
                        {ep.ready || ep.status === "ready" ? "已就绪" : ep.status || "待获取"}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section class="card col">
              <h2 class="h2">跨盘副本与状态</h2>
              {copies.length === 0 ? (
                <div class="muted" style={{ fontSize: "13px" }}>
                  {work?.driveId ? `当前仅记录主盘 ${work.driveId}，暂无跨盘副本。` : "暂无跨盘副本信息。"}
                </div>
              ) : (
                copies.map((c, idx) => (
                  <div class="switch-row" key={`${c.driveId || idx}`}>
                    <div>
                      <div style={{ fontWeight: 600 }}>{c.label || c.driveId || `副本 ${idx + 1}`}</div>
                      <div class="dim mono" style={{ fontSize: "11.5px" }}>{c.path || "未记录路径"}</div>
                    </div>
                    <span class="tag tag-ok">{c.status || "正常"}</span>
                  </div>
                ))
              )}

              <form class="col mt-2" onSubmit={submitNote}>
                <label class="field-label">换源留言 / 选源偏好说明</label>
                <textarea
                  class="textarea"
                  placeholder="例如：优先 4K 杜比视界中字版，跳过枪版或国语配音..."
                  value={note}
                  onInput={(e) => setNote((e.target as HTMLTextAreaElement).value)}
                />
                <div class="row" style={{ justifyContent: "flex-end" }}>
                  <button type="submit" class="btn btn-sm" disabled={saving || !note.trim()}>
                    提交留言
                  </button>
                </div>
              </form>
            </section>
          </div>
        </>
      )}
    </div>
  );
}
