import { useCallback, useEffect, useState } from "preact/hooks";
import { apiFetch, mediaTypeLabel, posterUrl, workStatusLabel } from "../api";
import { navigate } from "../router";
import type { TMDBCastMember, TMDBEpisodePointer, TMDBSeasonSummary, TMDBShowDetail, WorkItem } from "../types";
import { Icon } from "../components/Icons";

interface ShowDetailProps {
  mode: "show" | "foreign";
  tmdbId?: string;
  workflowRunId?: string;
  mediaTypeHint?: string;
}

interface EpisodeEntry {
  season?: number;
  seasonNumber?: number;
  episode?: number;
  episodeNumber?: number;
  code?: string;
  title?: string;
  name?: string;
  ready?: boolean;
  status?: string;
}

interface CopyEntry {
  driveId?: string;
  label?: string;
  status?: string;
  path?: string;
}

interface NormalizedShowView {
  tmdbId: number;
  workId?: string;
  driveId?: string;
  mediaType: string;
  title: string;
  originalTitle?: string;
  year?: number;
  releaseDate?: string;
  posterPath?: string;
  overview?: string;
  voteAverage?: number;
  runtime?: number;
  genreNames: string[];
  creators: string[];
  cast: TMDBCastMember[];
  seasons: TMDBSeasonSummary[];
  episodes: EpisodeEntry[];
  copies: CopyEntry[];
  numberOfEpisodes?: number;
  lastEpisodeToAir?: TMDBEpisodePointer | null;
  status: string;
  autoAcquire: boolean;
  inLibrary: boolean;
  warning?: string;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function asString(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const s = val.trim();
  return s ? s : undefined;
}

function asNumber(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function parseYear(val?: unknown): number | undefined {
  const n = asNumber(val);
  if (n && n > 1800 && n < 3000) return Math.trunc(n);
  const s = asString(val);
  if (!s) return undefined;
  const m = s.match(/^(\d{4})/);
  return m ? Number(m[1]) : undefined;
}

function normalizeArray<T>(raw: unknown): T[] {
  return Array.isArray(raw) ? (raw as T[]) : [];
}

function normalizeSeasons(raw: unknown): TMDBSeasonSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: TMDBSeasonSummary[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const seasonNumber = asNumber(rec.seasonNumber ?? rec.season_number ?? rec.season);
    if (seasonNumber === undefined) continue;
    const episodeCount = asNumber(rec.episodeCount ?? rec.episode_count ?? rec.episodes) ?? 0;
    const latestAiredEpisode = asNumber(rec.latestAiredEpisode ?? rec.latest_aired_episode);
    out.push({
      seasonNumber: Math.trunc(seasonNumber),
      episodeCount: Math.max(0, Math.trunc(episodeCount)),
      latestAiredEpisode: latestAiredEpisode !== undefined ? Math.trunc(latestAiredEpisode) : undefined,
    });
  }
  return out.sort((a, b) => a.seasonNumber - b.seasonNumber);
}

function normalizeCast(raw: unknown): TMDBCastMember[] {
  if (!Array.isArray(raw)) return [];
  const out: TMDBCastMember[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const name = asString(rec.name);
    if (!name) continue;
    out.push({
      id: asNumber(rec.id),
      name,
      character: asString(rec.character),
      profilePath: asString(rec.profilePath ?? rec.profile_path),
    });
  }
  return out;
}

function normalizeShowResponse(
  raw: unknown,
  fallbackTmdbId?: string,
  mediaTypeHint?: string,
): NormalizedShowView | null {
  const root = asRecord(raw);
  if (!root) return null;

  const workObj = (asRecord(root.work) as WorkItem | null) || null;
  const detailObj = (asRecord(root.detail) as TMDBShowDetail | null) || null;
  const workExtra = asRecord(workObj?.extra ?? root.extra);

  // 兼容平铺（直接返回 WorkItem 或 TMDBShowDetail）和嵌套 { tmdbId, detail, work }
  const effectiveWork = workObj || ("accountId" in root || "driveId" in root || "autoAcquire" in root ? (root as unknown as WorkItem) : null);
  const effectiveDetail = detailObj || ("cast" in root || "firstAirDate" in root || "overview" in root || "seasons" in root ? (root as unknown as TMDBShowDetail) : null);

  const resolvedTmdbId =
    Math.trunc(
      asNumber(effectiveWork?.tmdbId) ??
        asNumber(root.tmdbId) ??
        asNumber(effectiveDetail?.tmdbId) ??
        asNumber(effectiveDetail?.id) ??
        asNumber(fallbackTmdbId) ??
        0,
    );

  const releaseDate =
    asString(effectiveWork?.releaseDate) ||
    asString(effectiveDetail?.releaseDate ?? effectiveDetail?.firstAirDate) ||
    asString(root.releaseDate ?? root.firstAirDate);

  const year =
    parseYear(effectiveWork?.year) ??
    parseYear(effectiveDetail?.year) ??
    parseYear(root.year) ??
    parseYear(releaseDate);

  const seasons = normalizeSeasons(effectiveDetail?.seasons ?? root.seasons ?? effectiveWork?.seasons);
  const episodes = normalizeArray<EpisodeEntry>(effectiveWork?.episodes ?? root.episodes);
  const copies = normalizeArray<CopyEntry>(effectiveWork?.copies ?? root.copies);
  const cast = normalizeCast(effectiveDetail?.cast ?? root.cast);
  const genreNames = normalizeArray<string>(effectiveDetail?.genreNames ?? root.genreNames).filter(
    (g) => typeof g === "string" && g.trim().length > 0,
  );
  const creators = normalizeArray<string>(effectiveDetail?.creators ?? root.creators).filter(
    (c) => typeof c === "string" && c.trim().length > 0,
  );

  const rawMediaType =
    asString(effectiveWork?.mediaType) ||
    asString(root.mediaType) ||
    asString(effectiveDetail?.mediaType) ||
    asString(mediaTypeHint);

  const mediaType =
    rawMediaType ||
    (seasons.length > 0 || episodes.length > 0 || Boolean(effectiveDetail?.firstAirDate) ? "tv" : "movie");

  const title =
    asString(effectiveWork?.title) ||
    asString(effectiveDetail?.title ?? effectiveDetail?.name) ||
    asString(root.title ?? root.name) ||
    (resolvedTmdbId > 0 ? `TMDB #${resolvedTmdbId}` : "未知作品");

  const originalTitle =
    asString(effectiveWork?.originalTitle) ||
    asString(effectiveDetail?.originalTitle ?? effectiveDetail?.originalName) ||
    asString(root.originalTitle ?? root.originalName);

  const posterPath =
    asString(effectiveWork?.posterPath) ||
    asString(effectiveDetail?.posterPath) ||
    asString(root.posterPath);

  const overview =
    asString(effectiveDetail?.overview) ||
    asString(root.overview) ||
    asString(workExtra?.overview);

  const voteRaw =
    asNumber(effectiveDetail?.voteAverage) ??
    asNumber(root.voteAverage) ??
    asNumber(workExtra?.voteAverage);
  const voteAverage = voteRaw !== undefined && voteRaw > 0 ? voteRaw : undefined;

  const runtimeRaw = asNumber(effectiveDetail?.runtime) ?? asNumber(root.runtime);
  const runtime = runtimeRaw !== undefined && runtimeRaw > 0 ? Math.trunc(runtimeRaw) : undefined;

  const lastEpRaw = asRecord(effectiveDetail?.lastEpisodeToAir ?? root.lastEpisodeToAir);
  const lastEpisodeToAir: TMDBEpisodePointer | null = lastEpRaw
    ? {
        seasonNumber: Math.trunc(asNumber(lastEpRaw.seasonNumber) ?? 0),
        episodeNumber: Math.trunc(asNumber(lastEpRaw.episodeNumber) ?? 0),
      }
    : null;

  const inLibrary = Boolean(effectiveWork?.id || effectiveWork?.driveId || effectiveWork?.status);
  const status = asString(effectiveWork?.status) || (inLibrary ? "library" : "metadata");

  return {
    tmdbId: resolvedTmdbId,
    workId: asString(effectiveWork?.id),
    driveId: asString(effectiveWork?.driveId),
    mediaType,
    title,
    originalTitle: originalTitle && originalTitle !== title ? originalTitle : undefined,
    year,
    releaseDate,
    posterPath,
    overview,
    voteAverage,
    runtime,
    genreNames,
    creators,
    cast,
    seasons,
    episodes,
    copies,
    numberOfEpisodes: asNumber(effectiveDetail?.numberOfEpisodes ?? root.numberOfEpisodes),
    lastEpisodeToAir,
    status,
    autoAcquire: Boolean(effectiveWork?.autoAcquire),
    inLibrary,
    warning: asString(root.warning),
  };
}

export function ShowDetail({ mode, tmdbId, workflowRunId, mediaTypeHint }: ShowDetailProps) {
  const [view, setView] = useState<NormalizedShowView | null>(null);
  const [loading, setLoading] = useState(true);
  const [hint, setHint] = useState<string | null>(null);
  const [selectedSeason, setSelectedSeason] = useState<number>(1);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [imgFailed, setImgFailed] = useState(false);

  const pickDefaultSeason = (v: NormalizedShowView) => {
    const epSeasons = Array.from(
      new Set(v.episodes.map((e) => e.season ?? e.seasonNumber ?? 1)),
    ).sort((a, b) => a - b);
    const metaSeasons = v.seasons.map((s) => s.seasonNumber).sort((a, b) => a - b);
    const all = Array.from(new Set([...epSeasons, ...metaSeasons])).sort((a, b) => a - b);
    const preferred = all.find((n) => n > 0) ?? all[0] ?? 1;
    setSelectedSeason(preferred);
  };

  const loadData = useCallback(async () => {
    setLoading(true);
    setHint(null);
    if (mode === "foreign") {
      const res = await apiFetch<unknown>(`/api/foreign-work/${encodeURIComponent(workflowRunId || "")}`);
      setLoading(false);
      const parsed = res.ok ? normalizeShowResponse(res.data, undefined, mediaTypeHint) : null;
      if (parsed) {
        setView(parsed);
        pickDefaultSeason(parsed);
      } else {
        setView(null);
        setHint(res.error || "暂未找到该异作品确认任务");
      }
      return;
    }

    const res = await apiFetch<unknown>(
      `/api/show/${encodeURIComponent(tmdbId || "")}${mediaTypeHint ? `?type=${encodeURIComponent(mediaTypeHint)}` : ""}`,
    );
    if (res.ok && res.data) {
      const parsed = normalizeShowResponse(res.data, tmdbId, mediaTypeHint);
      if (parsed) {
        setView(parsed);
        pickDefaultSeason(parsed);
        if (parsed.warning) setHint(`元信息提示：${parsed.warning}`);
        setLoading(false);
        return;
      }
    }

    // 降级：从已入库海报墙索引中按 TMDB 编号查找本地作品事实
    const wallRes = await apiFetch<{ items: WorkItem[] }>(
      `/api/library/media?search=${encodeURIComponent(tmdbId || "")}&pageSize=20`,
    );
    const hit = wallRes.ok
      ? wallRes.data?.items?.find((it) => String(it.tmdbId) === String(tmdbId))
      : undefined;
    if (hit) {
      const parsed = normalizeShowResponse({ work: hit }, tmdbId, mediaTypeHint);
      setView(parsed);
      if (parsed) pickDefaultSeason(parsed);
    } else {
      setView(null);
      setHint(res.error || "未能获取到该作品详情信息");
    }
    setLoading(false);
  }, [mode, tmdbId, workflowRunId, mediaTypeHint]);

  useEffect(() => {
    setImgFailed(false);
    setFeedback(null);
    void loadData();
  }, [loadData]);

  const toggleAutoAcquire = async () => {
    if (!view) return;
    setSaving(true);
    setFeedback(null);
    const next = !view.autoAcquire;
    const targetId = view.tmdbId || Number(tmdbId) || 0;
    const res = await apiFetch<{ ok?: boolean; autoAcquire?: boolean; workId?: string; message?: string }>(
      `/api/show/${targetId}/auto-acquire`,
      {
        method: "POST",
        json: {
          autoAcquire: next,
          workId: view.workId,
          mediaType: view.mediaType,
          title: view.title,
        },
      },
    );
    setSaving(false);
    if (res.ok) {
      const actual = typeof res.data?.autoAcquire === "boolean" ? res.data.autoAcquire : next;
      setView({
        ...view,
        autoAcquire: actual,
        workId: res.data?.workId || view.workId,
        inLibrary: true,
        status: actual ? "tracking" : view.status === "metadata" ? "library" : view.status,
      });
      setFeedback({
        kind: "ok",
        text: res.data?.message || (actual ? "已开启自动追更" : "已关闭自动追更"),
      });
    } else {
      setFeedback({ kind: "err", text: res.error || "更新追更状态失败" });
    }
  };

  const submitNote = async (e: Event) => {
    e.preventDefault();
    if (!note.trim()) return;
    setSaving(true);
    setFeedback(null);
    const res = await apiFetch<{ ok?: boolean; message?: string }>(
      `/api/show/${tmdbId || view?.tmdbId || ""}/feedback`,
      {
        method: "POST",
        json: { note: note.trim(), workId: view?.workId },
      },
    );
    setSaving(false);
    if (res.ok) {
      setNote("");
      setFeedback({ kind: "ok", text: res.data?.message || "已提交换源留言" });
    } else {
      setFeedback({ kind: "err", text: res.error || "提交换源留言失败" });
    }
  };

  const handleForeignDecision = async (action: "confirm" | "reject") => {
    setSaving(true);
    setFeedback(null);
    const res = await apiFetch<{ message?: string }>(
      `/api/foreign-work/${encodeURIComponent(workflowRunId || "")}/${action}`,
      { method: "POST" },
    );
    setSaving(false);
    if (res.ok) {
      setFeedback({
        kind: "ok",
        text: res.data?.message || (action === "confirm" ? "已确认绑定此异作品" : "已忽略该候选"),
      });
    } else {
      setFeedback({ kind: "err", text: res.error || "处理异作品确认失败" });
    }
  };

  const episodes = view?.episodes || [];
  const metaSeasons = view?.seasons || [];
  const copies = view?.copies || [];
  const cast = view?.cast || [];

  const epSeasonNums = Array.from(
    new Set(episodes.map((e) => e.season ?? e.seasonNumber ?? 1)),
  );
  const metaSeasonNums = metaSeasons.map((s) => s.seasonNumber);
  const allSeasonNums = Array.from(new Set([...epSeasonNums, ...metaSeasonNums])).sort((a, b) => a - b);

  const activeMetaSeason = metaSeasons.find((s) => s.seasonNumber === selectedSeason);
  const visibleEps = allSeasonNums.length > 0
    ? episodes.filter((e) => (e.season ?? e.seasonNumber ?? 1) === selectedSeason)
    : episodes;

  // 若本地暂无分集进度但 TMDB 提供了该季总集数，则生成可视化分集占位网格
  const placeholderEpCount = visibleEps.length === 0 && activeMetaSeason ? Math.min(activeMetaSeason.episodeCount, 120) : 0;
  const isMovieLike = (view?.mediaType || mediaTypeHint) === "movie" && allSeasonNums.length === 0 && episodes.length === 0;
  const poster = !imgFailed ? posterUrl(view?.posterPath) : null;
  const displayStatus =
    view?.status === "metadata" ? "TMDB 元数据" : view ? workStatusLabel(view.status) : "未找到记录";

  return (
    <div class="col" style={{ gap: "18px" }}>
      <div class="row">
        <button type="button" class="btn btn-sm" onClick={() => navigate("/")}>
          <Icon name="back" size={14} /> 返回列表
        </button>
        {mode === "foreign" && <span class="tag tag-warn">异作品确认任务：{workflowRunId}</span>}
      </div>

      {hint && <div class="alert alert-warn">{hint}</div>}
      {feedback && (
        <div class={`alert ${feedback.kind === "ok" ? "alert-ok" : "alert-err"}`}>{feedback.text}</div>
      )}

      {loading ? (
        <div class="empty"><div class="empty-title">正在加载作品详情...</div></div>
      ) : (
        <>
          <section class="detail-hero">
            <div class="poster-art" style={{ borderRadius: "12px", border: "1px solid var(--border)" }}>
              {poster ? (
                <img src={poster} alt={view?.title || ""} onError={() => setImgFailed(true)} />
              ) : (
                <div class="poster-fallback-title">{view?.title || `作品 ${tmdbId || workflowRunId || ""}`}</div>
              )}
            </div>

            <div class="col" style={{ justifyContent: "space-between", gap: "14px" }}>
              <div>
                <div class="row" style={{ marginBottom: "8px" }}>
                  <span class="tag tag-accent">{mediaTypeLabel(view?.mediaType || mediaTypeHint)}</span>
                  <span class={`tag ${view?.inLibrary ? "tag-ok" : ""}`}>{displayStatus}</span>
                  {(view?.tmdbId || tmdbId) && <span class="tag mono">TMDB {view?.tmdbId || tmdbId}</span>}
                  {view?.voteAverage !== undefined && (
                    <span class="tag tag-accent">★ {view.voteAverage.toFixed(1)}</span>
                  )}
                </div>
                <h1 class="h1" style={{ fontSize: "26px" }}>
                  {view?.title || `TMDB #${tmdbId || workflowRunId || "未知"}`}
                </h1>
                {view?.originalTitle && <div class="muted mt-1">{view.originalTitle}</div>}
                <div class="row muted mt-2" style={{ fontSize: "13px" }}>
                  <span>发行年份：{view?.year || "—"}</span>
                  <span>{isMovieLike ? "上映日期" : "首播日期"}：{view?.releaseDate || "—"}</span>
                  {view?.runtime ? <span>片长：{view.runtime} 分钟</span> : null}
                  {view?.numberOfEpisodes ? <span>总集数：{view.numberOfEpisodes} 集</span> : null}
                  <span>主网盘：{view?.driveId || "尚未入库"}</span>
                </div>

                {view && (view.genreNames.length > 0 || view.creators.length > 0) && (
                  <div class="row mt-2" style={{ gap: "6px" }}>
                    {view.genreNames.map((g) => (
                      <span key={g} class="tag">{g}</span>
                    ))}
                    {view.creators.length > 0 && (
                      <span class="dim" style={{ fontSize: "12px" }}>
                        主创：{view.creators.join(" / ")}
                      </span>
                    )}
                  </div>
                )}

                {view?.overview && (
                  <p class="muted mt-2" style={{ margin: "10px 0 0", fontSize: "13.5px", lineHeight: 1.65 }}>
                    {view.overview}
                  </p>
                )}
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
                  <button
                    type="button"
                    class={`btn ${view?.autoAcquire ? "btn-primary" : ""}`}
                    disabled={saving || !view}
                    onClick={() => void toggleAutoAcquire()}
                  >
                    {view?.autoAcquire ? "追更已开启（点击暂停）" : "开启自动追更"}
                  </button>
                )}
                {view?.lastEpisodeToAir && view.lastEpisodeToAir.episodeNumber > 0 && (
                  <span class="tag tag-cyan">
                    已播至 S{String(view.lastEpisodeToAir.seasonNumber).padStart(2, "0")}E
                    {String(view.lastEpisodeToAir.episodeNumber).padStart(2, "0")}
                  </span>
                )}
              </div>
            </div>
          </section>

          <div class="form-grid">
            <section class="card">
              <div class="panel-head">
                <h2 class="h2">{isMovieLike ? "影片入库状态" : "分季与剧集状态"}</h2>
                {allSeasonNums.length > 0 && (
                  <div class="tabs">
                    {allSeasonNums.map((s) => (
                      <button
                        key={s}
                        type="button"
                        class={`tab ${selectedSeason === s ? "active" : ""}`}
                        onClick={() => setSelectedSeason(s)}
                      >
                        {s === 0 ? "特别篇" : `第 ${s} 季`}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {isMovieLike ? (
                <div class="col" style={{ gap: "8px" }}>
                  <div class="switch-row">
                    <div>
                      <div style={{ fontWeight: 600 }}>{view?.title}</div>
                      <div class="dim" style={{ fontSize: "12px" }}>
                        {view?.releaseDate ? `上映日期 ${view.releaseDate}` : "电影单体作品"}
                        {view?.runtime ? ` · 片长 ${view.runtime} 分钟` : ""}
                      </div>
                    </div>
                    <span class={`tag ${view?.inLibrary ? "tag-ok" : "tag-cyan"}`}>
                      {view?.inLibrary ? workStatusLabel(view.status) : "待入库"}
                    </span>
                  </div>
                </div>
              ) : visibleEps.length > 0 ? (
                <div class="ep-grid">
                  {visibleEps.map((ep, idx) => {
                    const epNum = ep.episode ?? ep.episodeNumber ?? idx + 1;
                    const code = ep.code || `E${String(epNum).padStart(2, "0")}`;
                    const isReady = Boolean(ep.ready || ep.status === "ready" || ep.status === "library");
                    return (
                      <div key={`${code}_${idx}`} class={`ep-cell ${isReady ? "ready" : ""}`} title={ep.title || ep.name || code}>
                        <div style={{ fontWeight: 650 }}>{code}</div>
                        <div class="dim" style={{ fontSize: "11.5px", marginTop: "2px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {ep.title || ep.name || (isReady ? "已就绪" : ep.status || "待获取")}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : placeholderEpCount > 0 ? (
                <div class="col" style={{ gap: "10px" }}>
                  <div class="dim" style={{ fontSize: "12.5px" }}>
                    TMDB 记录本季共 {activeMetaSeason?.episodeCount || placeholderEpCount} 集
                    {activeMetaSeason?.latestAiredEpisode
                      ? `（已播出至第 ${activeMetaSeason.latestAiredEpisode} 集）`
                      : ""}
                    ，入库或追更后将自动点亮对应集数。
                  </div>
                  <div class="ep-grid">
                    {Array.from({ length: placeholderEpCount }, (_, idx) => {
                      const epNum = idx + 1;
                      const aired =
                        activeMetaSeason?.latestAiredEpisode !== undefined
                          ? epNum <= activeMetaSeason.latestAiredEpisode
                          : undefined;
                      return (
                        <div key={epNum} class="ep-cell">
                          <div style={{ fontWeight: 650 }}>E{String(epNum).padStart(2, "0")}</div>
                          <div class="dim" style={{ fontSize: "11.5px", marginTop: "2px" }}>
                            {aired === false ? "未播出" : "待获取"}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div class="muted" style={{ fontSize: "13px" }}>
                  暂无分集进度数据（扫描或开启追更后会自动更新）。
                </div>
              )}
            </section>

            <section class="card col">
              <h2 class="h2">跨盘副本与状态</h2>
              {copies.length === 0 ? (
                <div class="muted" style={{ fontSize: "13px" }}>
                  {view?.driveId ? `当前仅记录主盘 ${view.driveId}，暂无跨盘副本。` : "当前作品尚未入库，暂无跨盘副本记录。"}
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

          {cast.length > 0 && (
            <section class="card col">
              <h2 class="h2">演职员阵容</h2>
              <div class="cast-grid">
                {cast.slice(0, 12).map((member, idx) => (
                  <CastCard key={`${member.id || member.name}_${idx}`} member={member} />
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

function CastCard({ member }: { member: TMDBCastMember }) {
  const [imgErr, setImgErr] = useState(false);
  const avatar = !imgErr ? posterUrl(member.profilePath, "w185") : null;
  const initial = member.name.slice(0, 1);

  return (
    <div class="cast-card">
      <div class="cast-avatar">
        {avatar ? (
          <img src={avatar} alt={member.name} loading="lazy" onError={() => setImgErr(true)} />
        ) : (
          <span>{initial}</span>
        )}
      </div>
      <div style={{ minWidth: 0 }}>
        <div class="cast-name" title={member.name}>{member.name}</div>
        {member.character && (
          <div class="dim cast-role" title={member.character}>饰 {member.character}</div>
        )}
      </div>
    </div>
  );
}
