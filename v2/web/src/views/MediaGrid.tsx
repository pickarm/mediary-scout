import { useCallback, useEffect, useState } from "preact/hooks";
import { apiFetch, mediaTypeLabel, posterUrl, useSSE, workStatusLabel } from "../api";
import { navigate } from "../router";
import type { SearchResultItem, WallResult, WorkItem } from "../types";

interface MediaGridProps {
  mode: "home" | "workspace" | "demo";
  storageId?: string;
  initialTab?: string;
}

export function MediaGrid({ mode, storageId, initialTab }: MediaGridProps) {
  const [tab, setTab] = useState<"discover" | "library">(
    mode === "workspace" || mode === "demo" || initialTab === "library" ? "library" : "discover",
  );

  // 搜索发现状态
  const [searchText, setSearchText] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<SearchResultItem[] | null>(null);
  const [searchHint, setSearchHint] = useState<string | null>(null);
  const [trending, setTrending] = useState<SearchResultItem[]>([]);

  // 媒体库海报墙状态
  const [mediaType, setMediaType] = useState("");
  const [status, setStatus] = useState("");
  const [sortBy, setSortBy] = useState("updated_at");
  const [libFilter, setLibFilter] = useState("");
  const [page, setPage] = useState(1);
  const [wall, setWall] = useState<WallResult | null>(null);
  const [wallLoading, setWallLoading] = useState(false);
  const [wallErr, setWallErr] = useState<string | null>(null);

  useEffect(() => {
    if (mode === "workspace" || mode === "demo") {
      setTab("library");
    } else if (initialTab === "library") {
      setTab("library");
    } else if (initialTab !== undefined) {
      setTab("discover");
    }
  }, [mode, initialTab]);

  const loadTrending = useCallback(async () => {
    const res = await apiFetch<SearchResultItem[] | { items?: SearchResultItem[]; results?: SearchResultItem[] }>(
      "/api/search?trending=1",
    );
    if (res.ok && res.data) {
      const list = Array.isArray(res.data) ? res.data : res.data.items || res.data.results || [];
      setTrending(list.slice(0, 18));
    }
  }, []);

  const loadWall = useCallback(async () => {
    setWallLoading(true);
    setWallErr(null);
    const params = new URLSearchParams();
    if (storageId) params.set("storageId", storageId);
    if (mediaType) params.set("type", mediaType);
    if (status) params.set("state", status);
    if (libFilter.trim()) params.set("search", libFilter.trim());
    params.set("sort", sortBy);
    params.set("direction", sortBy === "title" ? "asc" : "desc");
    params.set("page", String(page));
    params.set("pageSize", "48");

    const res = await apiFetch<WallResult>(`/api/library/media?${params.toString()}`);
    setWallLoading(false);
    if (!res.ok) {
      setWallErr(res.error || "加载媒体库失败");
      return;
    }
    setWall(res.data || { items: [], total: 0, page: 1, pageSize: 48 });
  }, [storageId, mediaType, status, libFilter, sortBy, page]);

  useEffect(() => {
    if (tab === "library") {
      void loadWall();
    } else {
      void loadTrending();
    }
  }, [tab, loadWall, loadTrending]);

  useSSE(
    useCallback(() => {
      if (tab === "library") void loadWall();
    }, [tab, loadWall]),
    ["library"],
  );

  const runSearch = async (e?: Event) => {
    e?.preventDefault();
    const q = searchText.trim();
    if (!q) {
      setSearchResults(null);
      setSearchHint(null);
      return;
    }
    setSearching(true);
    setSearchHint(null);
    const res = await apiFetch<SearchResultItem[] | { items?: SearchResultItem[]; results?: SearchResultItem[] }>(
      `/api/search?q=${encodeURIComponent(q)}`,
    );
    setSearching(false);
    if (!res.ok) {
      setSearchResults([]);
      setSearchHint(res.notReady ? "全网搜索接口将在后续阶段接入，当前可先切换「媒体库」浏览已入库作品。" : res.error);
      return;
    }
    const list = Array.isArray(res.data)
      ? res.data
      : res.data?.items || res.data?.results || [];
    setSearchResults(list);
    if (list.length === 0) setSearchHint("未检索到匹配作品，换个关键词或年份试试。");
  };

  const totalPages = wall ? Math.max(1, Math.ceil(wall.total / (wall.pageSize || 48))) : 1;

  return (
    <div class="col" style={{ gap: "18px" }}>
      <div class="panel-head" style={{ marginBottom: 0 }}>
        <div class="row">
          <div class="tabs">
            <button type="button" class={`tab ${tab === "discover" ? "active" : ""}`} onClick={() => setTab("discover")}>
              搜索与发现
            </button>
            <button type="button" class={`tab ${tab === "library" ? "active" : ""}`} onClick={() => setTab("library")}>
              媒体库海报墙
            </button>
          </div>
          {storageId && <span class="tag tag-cyan">网盘工作区：{storageId}</span>}
          {mode === "demo" && <span class="tag tag-accent">演示海报墙</span>}
        </div>
        {tab === "library" && wall && (
          <span class="muted" style={{ fontSize: "12.5px" }}>共 {wall.total} 部作品</span>
        )}
      </div>

      {tab === "discover" ? (
        <>
          <section class="hero-search">
            <h1 class="h1">搜片、追更、一键归档</h1>
            <p class="muted" style={{ margin: "6px 0 0", fontSize: "13.5px" }}>
              回车检索全网 TMDB 影片与剧集，或按 <span class="mono">Ctrl+K</span> 全局快搜直达。
            </p>
            <form class="search-bar" onSubmit={runSearch}>
              <input
                class="input"
                placeholder="输入片名、剧名或英文原名（如：三体 / 沙丘）"
                value={searchText}
                onInput={(e) => setSearchText((e.target as HTMLInputElement).value)}
              />
              <button type="submit" class="btn btn-primary" style={{ height: "42px", padding: "0 20px" }} disabled={searching}>
                {searching ? "搜索中..." : "搜索"}
              </button>
            </form>
          </section>

          {searchHint && <div class="alert alert-warn">{searchHint}</div>}

          {searchResults !== null ? (
            <section class="col">
              <div class="row" style={{ justifyContent: "space-between" }}>
                <h2 class="h2">搜索结果（{searchResults.length}）</h2>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  onClick={() => {
                    setSearchResults(null);
                    setSearchHint(null);
                    setSearchText("");
                  }}
                >
                  清除结果
                </button>
              </div>
              {searchResults.length > 0 && (
                <div class="poster-grid">
                  {searchResults.map((item) => (
                    <PosterCard
                      key={`${item.mediaType}_${item.tmdbId}`}
                      title={item.title}
                      year={item.year}
                      mediaType={item.mediaType}
                      posterPath={item.posterPath}
                      badge={item.inLibrary ? "已在库" : item.voteAverage ? item.voteAverage.toFixed(1) : undefined}
                      accentBadge={!item.inLibrary && Boolean(item.voteAverage)}
                      subText={`TMDB ${item.tmdbId}`}
                      onClick={() => navigate(`/show/${item.tmdbId}?type=${item.mediaType}`)}
                    />
                  ))}
                </div>
              )}
            </section>
          ) : (
            <section class="col">
              <div class="row" style={{ justifyContent: "space-between" }}>
                <h2 class="h2">热门榜单</h2>
                <button type="button" class="btn btn-ghost btn-sm" onClick={() => setTab("library")}>
                  前往媒体库 →
                </button>
              </div>
              {trending.length === 0 ? (
                <div class="empty">
                  <div class="empty-title">暂无热门榜单数据</div>
                  <div class="empty-desc">
                    TMDB 热门榜单接口将在后续阶段接入。你现在可以先切换到「媒体库海报墙」查看已入库影视，或在上方输入片名试搜。
                  </div>
                </div>
              ) : (
                <div class="poster-grid">
                  {trending.map((item) => (
                    <PosterCard
                      key={`${item.mediaType}_${item.tmdbId}`}
                      title={item.title}
                      year={item.year}
                      mediaType={item.mediaType}
                      posterPath={item.posterPath}
                      badge={item.voteAverage ? item.voteAverage.toFixed(1) : undefined}
                      accentBadge
                      subText={mediaTypeLabel(item.mediaType)}
                      onClick={() => navigate(`/show/${item.tmdbId}?type=${item.mediaType}`)}
                    />
                  ))}
                </div>
              )}
            </section>
          )}
        </>
      ) : (
        <section class="col">
          <div class="card" style={{ padding: "12px 14px" }}>
            <div class="row">
              <input
                class="input"
                style={{ minWidth: "200px", flex: 1 }}
                placeholder="筛选已入库作品标题..."
                value={libFilter}
                onInput={(e) => {
                  setLibFilter((e.target as HTMLInputElement).value);
                  setPage(1);
                }}
              />
              <select
                class="select"
                value={mediaType}
                onChange={(e) => {
                  setMediaType((e.target as HTMLSelectElement).value);
                  setPage(1);
                }}
              >
                <option value="">全部类型</option>
                <option value="movie">电影</option>
                <option value="tv">剧集</option>
                <option value="anime">动漫</option>
              </select>
              <select
                class="select"
                value={status}
                onChange={(e) => {
                  setStatus((e.target as HTMLSelectElement).value);
                  setPage(1);
                }}
              >
                <option value="">全部状态</option>
                <option value="tracking">追更中</option>
                <option value="library">已在库</option>
                <option value="completed">已完结</option>
                <option value="missing">缺集</option>
              </select>
              <select
                class="select"
                value={sortBy}
                onChange={(e) => {
                  setSortBy((e.target as HTMLSelectElement).value);
                  setPage(1);
                }}
              >
                <option value="updated_at">按最近更新</option>
                <option value="year">按发行年份</option>
                <option value="title">按片名排序</option>
                <option value="tmdb_id">按 TMDB 编号</option>
              </select>
              <button type="button" class="btn" onClick={() => void loadWall()}>
                刷新
              </button>
            </div>
          </div>

          {wallErr && <div class="alert alert-err">{wallErr}</div>}

          {wallLoading && !wall ? (
            <div class="empty">
              <div class="empty-title">正在加载海报墙...</div>
            </div>
          ) : !wall || wall.items.length === 0 ? (
            <div class="empty">
              <div class="empty-title">媒体库暂无匹配作品</div>
              <div class="empty-desc">
                {libFilter || mediaType || status
                  ? "当前筛选条件下没有结果，请尝试清空筛选条件。"
                  : "完成网盘连接与库扫描，或在搜索页添加追更作品后，这里会自动展示高清海报墙。"}
              </div>
            </div>
          ) : (
            <>
              <div class="poster-grid">
                {wall.items.map((w: WorkItem) => (
                  <PosterCard
                    key={w.id}
                    title={w.title}
                    year={w.year}
                    mediaType={w.mediaType}
                    posterPath={w.posterPath}
                    badge={workStatusLabel(w.status)}
                    accentBadge={w.status === "tracking"}
                    subText={w.autoAcquire ? "自动追更" : mediaTypeLabel(w.mediaType)}
                    onClick={() => navigate(`/show/${w.tmdbId}?type=${w.mediaType}&workId=${encodeURIComponent(w.id)}`)}
                  />
                ))}
              </div>

              {totalPages > 1 && (
                <div class="row" style={{ justifyContent: "center", marginTop: "8px" }}>
                  <button type="button" class="btn btn-sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                    上一页
                  </button>
                  <span class="muted" style={{ fontSize: "12.5px" }}>
                    第 {page} / {totalPages} 页
                  </span>
                  <button type="button" class="btn btn-sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
                    下一页
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}

interface PosterCardProps {
  title: string;
  year?: number;
  mediaType?: string;
  posterPath?: string;
  badge?: string;
  accentBadge?: boolean;
  subText?: string;
  onClick: () => void;
}

function PosterCard({ title, year, mediaType, posterPath, badge, accentBadge, subText, onClick }: PosterCardProps) {
  const [imgFailed, setImgFailed] = useState(false);
  const src = imgFailed ? null : posterUrl(posterPath);

  return (
    <button type="button" class="poster-card" onClick={onClick}>
      <div class="poster-art">
        <div class="poster-top-tags">
          <span class="poster-pill">{mediaTypeLabel(mediaType)}</span>
          {badge && <span class={`poster-pill ${accentBadge ? "poster-pill-accent" : ""}`}>{badge}</span>}
        </div>
        {src ? (
          <img src={src} alt={title} loading="lazy" onError={() => setImgFailed(true)} />
        ) : (
          <div class="poster-fallback-title">{title}</div>
        )}
      </div>
      <div class="poster-body">
        <div class="poster-title" title={title}>{title}</div>
        <div class="poster-meta">
          <span>{year || "年份未知"}</span>
          <span>{subText || ""}</span>
        </div>
      </div>
    </button>
  );
}
