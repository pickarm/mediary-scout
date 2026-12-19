"use client";

import Link from "next/link";
import { useState } from "react";
import { Star, TriangleAlert } from "lucide-react";
import { showHref } from "@media-track/workflow/scope";
import type {
  MediaPlatformRatings,
  PlatformRating,
  SearchCandidateCard,
  SearchMatchedPerson,
  SearchSortMode,
} from "@media-track/workflow/search-view";
import { tmdbImageUrl } from "../lib/tmdb-image";
import { AcquireProgressBadge } from "./acquire-progress-badge";
import { RequestTrackButton } from "./request-track-button";
import { SeasonRequestMenu } from "./season-request-menu";

export type SearchMediaFilter = "all" | "movie" | "tv";

export interface SearchResultCardItem {
  candidate: SearchCandidateCard;
  acquiring: boolean;
  trackedLabel: string | null;
  trackedSeasonNumbers: number[];
}

const SOURCE_LABELS: Record<string, string> = {
  douban: "豆瓣",
  imdb: "IMDb",
  bangumi: "Bangumi",
  tmdb: "TMDB",
};

const SOURCE_ORDER = ["douban", "imdb", "tmdb", "bangumi"] as const;

const COMPOSITE_WEIGHTS: Record<keyof MediaPlatformRatings, number> = {
  douban: 1.25,
  imdb: 1.15,
  bangumi: 1.1,
  tmdb: 1.0,
};

function sanitizePlatformRating(rating?: PlatformRating | null): PlatformRating | null {
  if (!rating || typeof rating.score !== "number" || !Number.isFinite(rating.score) || rating.score <= 0) {
    return null;
  }
  if (typeof rating.votes === "number" && Number.isFinite(rating.votes) && rating.votes <= 0) {
    return null;
  }
  return rating;
}

function resolveCardRatings(candidate: SearchCandidateCard): MediaPlatformRatings {
  const tmdbRaw = sanitizePlatformRating(candidate.ratings?.tmdb);
  const tmdbFallback =
    tmdbRaw ??
    (formatTmdbRating(candidate.voteAverage, candidate.voteCount) !== null
      ? {
          score: candidate.voteAverage as number,
          ...(typeof candidate.voteCount === "number" && candidate.voteCount > 0
            ? { votes: Math.trunc(candidate.voteCount) }
            : {}),
        }
      : null);
  const douban = sanitizePlatformRating(candidate.ratings?.douban);
  const imdb = sanitizePlatformRating(candidate.ratings?.imdb);
  const bangumi = sanitizePlatformRating(candidate.ratings?.bangumi);
  return {
    ...(tmdbFallback ? { tmdb: tmdbFallback } : {}),
    ...(douban ? { douban } : {}),
    ...(imdb ? { imdb } : {}),
    ...(bangumi ? { bangumi } : {}),
  };
}

function formatVotesText(votes?: number | null): string | null {
  if (typeof votes !== "number" || !Number.isFinite(votes) || votes <= 0) {
    return null;
  }
  if (votes >= 10_000) {
    return `${(votes / 10_000).toFixed(1)} 万人评分`;
  }
  return `${Math.trunc(votes)} 人评分`;
}

function ratingTooltip(label: string, score: number, votes?: number | null): string {
  const voteText = formatVotesText(votes);
  return voteText ? `${label} ${score.toFixed(1)} · ${voteText}` : `${label} ${score.toFixed(1)}`;
}

function dampedScore(rating: PlatformRating): number {
  if (typeof rating.votes === "number" && Number.isFinite(rating.votes) && rating.votes > 0 && rating.votes < 20) {
    return (rating.votes * rating.score + 10 * 6.5) / (rating.votes + 10);
  }
  return rating.score;
}

function computeCardCompositeScore(candidate: SearchCandidateCard): number | null {
  const ratings = resolveCardRatings(candidate);
  let weightedSum = 0;
  let totalWeight = 0;
  for (const key of ["douban", "imdb", "bangumi", "tmdb"] as const) {
    const r = ratings[key];
    if (!r) continue;
    const w = COMPOSITE_WEIGHTS[key];
    weightedSum += dampedScore(r) * w;
    totalWeight += w;
  }
  return totalWeight > 0 ? weightedSum / totalWeight : null;
}

function maxCardScore(candidate: SearchCandidateCard): number | null {
  const ratings = resolveCardRatings(candidate);
  let best: number | null = null;
  for (const key of ["douban", "imdb", "bangumi", "tmdb"] as const) {
    const r = ratings[key];
    if (r && (best === null || r.score > best)) {
      best = r.score;
    }
  }
  return best;
}

/** 格式化 TMDB 评分（保留 1 位小数）；无效、0 分或 0 票时返回 null。 */
export function formatTmdbRating(
  voteAverage?: number | null,
  voteCount?: number | null,
): string | null {
  if (
    typeof voteAverage !== "number" ||
    !Number.isFinite(voteAverage) ||
    voteAverage <= 0
  ) {
    return null;
  }
  if (
    typeof voteCount === "number" &&
    Number.isFinite(voteCount) &&
    voteCount <= 0
  ) {
    return null;
  }
  return voteAverage.toFixed(1);
}

/** 按类型与高分条件筛选搜索结果（纯函数，第 3 参数可选保持向后兼容）。 */
export function filterSearchResultItems(
  items: readonly SearchResultCardItem[],
  filter: SearchMediaFilter,
  highRatedOnly = false,
): SearchResultCardItem[] {
  return items.filter((item) => {
    if (filter !== "all" && item.candidate.mediaType !== filter) {
      return false;
    }
    if (highRatedOnly) {
      const score = maxCardScore(item.candidate);
      return score !== null && score >= 8;
    }
    return true;
  });
}

/** 按选定维度对搜索结果排序（纯函数，不修改原数组）。 */
export function sortSearchResultItems(
  items: readonly SearchResultCardItem[],
  sortMode: SearchSortMode = "composite",
): SearchResultCardItem[] {
  if (sortMode === "composite") {
    return [...items];
  }
  const indexed = items.map((item, idx) => ({ item, idx }));
  const compareScore = (a: PlatformRating | null | undefined, b: PlatformRating | null | undefined, idxA: number, idxB: number) => {
    const sa = a?.score ?? null;
    const sb = b?.score ?? null;
    if (sa !== null && sb === null) return -1;
    if (sa === null && sb !== null) return 1;
    if (sa !== null && sb !== null) {
      if (sb !== sa) return sb - sa;
      const va = a?.votes ?? 0;
      const vb = b?.votes ?? 0;
      if (vb !== va) return vb - va;
    }
    return idxA - idxB;
  };

  indexed.sort((left, right) => {
    if (sortMode === "relevance") {
      const ra = left.item.candidate.relevanceRank ?? left.idx;
      const rb = right.item.candidate.relevanceRank ?? right.idx;
      if (ra !== rb) return ra - rb;
      return left.idx - right.idx;
    }
    if (sortMode === "year") {
      const ya = left.item.candidate.year || 0;
      const yb = right.item.candidate.year || 0;
      if (ya > 0 && yb === 0) return -1;
      if (ya === 0 && yb > 0) return 1;
      if (yb !== ya) return yb - ya;
      const ca = computeCardCompositeScore(left.item.candidate) ?? -1;
      const cb = computeCardCompositeScore(right.item.candidate) ?? -1;
      if (cb !== ca) return cb - ca;
      return left.idx - right.idx;
    }
    const rA = resolveCardRatings(left.item.candidate)[sortMode];
    const rB = resolveCardRatings(right.item.candidate)[sortMode];
    return compareScore(rA, rB, left.idx, right.idx);
  });

  return indexed.map((entry) => entry.item);
}

/**
 * 搜索结果客户端视图：展示命中总数、多源评分聚合状态、
 * 零延迟排序与类型/高分筛选胶囊，并支持演员作品标识。
 */
export function SearchResultsView({
  query,
  interpretedQuery,
  cacheStatus,
  activeSources,
  matchedPeople,
  items,
  storageId,
}: {
  query: string;
  interpretedQuery?: string | undefined;
  cacheStatus: "none" | "hit" | "miss";
  activeSources?: string[] | undefined;
  matchedPeople?: SearchMatchedPerson[] | undefined;
  items: SearchResultCardItem[];
  storageId?: string | undefined;
}) {
  const [filter, setFilter] = useState<SearchMediaFilter>("all");
  const [sortMode, setSortMode] = useState<SearchSortMode>("composite");
  const [highRatedOnly, setHighRatedOnly] = useState(false);

  const movieCount = items.filter((item) => item.candidate.mediaType === "movie").length;
  const tvCount = items.filter((item) => item.candidate.mediaType === "tv").length;
  const highRatedCount = items.filter((item) => {
    const s = maxCardScore(item.candidate);
    return s !== null && s >= 8;
  }).length;

  const hasDouban = items.some((item) => Boolean(resolveCardRatings(item.candidate).douban));
  const hasImdb = items.some((item) => Boolean(resolveCardRatings(item.candidate).imdb));
  const hasTmdb = items.some((item) => Boolean(resolveCardRatings(item.candidate).tmdb));
  const hasBangumi = items.some((item) => Boolean(resolveCardRatings(item.candidate).bangumi));

  const derivedSources = new Set<string>(activeSources ?? []);
  if (hasDouban) derivedSources.add("douban");
  if (hasImdb) derivedSources.add("imdb");
  if (hasTmdb) derivedSources.add("tmdb");
  if (hasBangumi) derivedSources.add("bangumi");
  const orderedSourceLabels = SOURCE_ORDER.filter((s) => derivedSources.has(s)).map((s) => SOURCE_LABELS[s]);
  const hasMultiSource = derivedSources.has("douban") || derivedSources.has("imdb") || derivedSources.has("bangumi");

  const filteredItems = filterSearchResultItems(items, filter, highRatedOnly);
  const visibleItems = sortSearchResultItems(filteredItems, sortMode);

  const sortOptions: Array<{ id: SearchSortMode; label: string }> = [
    { id: "composite", label: "综合评分" },
    ...(hasDouban ? [{ id: "douban" as const, label: "豆瓣分" }] : []),
    ...(hasImdb ? [{ id: "imdb" as const, label: "IMDb 分" }] : []),
    ...(hasTmdb ? [{ id: "tmdb" as const, label: "TMDB 分" }] : []),
    ...(hasBangumi ? [{ id: "bangumi" as const, label: "Bangumi 分" }] : []),
    { id: "year", label: "最新上映" },
    { id: "relevance", label: "相关度" },
  ];

  return (
    <section className="search-results" aria-label="搜索结果">
      <div className="section-heading search-results-heading">
        <div>
          <h2>结果</h2>
          <p>
            共找到 {items.length} 条结果
            {items.length > 0 && hasMultiSource && orderedSourceLabels.length > 0
              ? ` · 已聚合 ${orderedSourceLabels.join(" / ")} 评分`
              : items.length > 1
                ? " · 按 TMDB 评分排序"
                : ""}
            {cacheStatus === "hit" ? " · 来自缓存" : ""}
          </p>
          {interpretedQuery ? (
            <p className="panel-note">
              「{query}」像是描述而不是片名 —— 已按「{interpretedQuery}」搜索。
            </p>
          ) : null}
        </div>
        {items.length > 0 ? (
          <div className="search-toolbar">
            <div className="search-filter-pills" role="group" aria-label="按类型筛选">
              <button
                type="button"
                className={`filter-pill ${filter === "all" && !highRatedOnly ? "is-active" : ""}`}
                aria-pressed={filter === "all"}
                onClick={() => setFilter("all")}
              >
                全部 ({items.length})
              </button>
              <button
                type="button"
                className={`filter-pill ${filter === "movie" ? "is-active" : ""}`}
                aria-pressed={filter === "movie"}
                onClick={() => setFilter("movie")}
              >
                电影 ({movieCount})
              </button>
              <button
                type="button"
                className={`filter-pill ${filter === "tv" ? "is-active" : ""}`}
                aria-pressed={filter === "tv"}
                onClick={() => setFilter("tv")}
              >
                剧集 ({tvCount})
              </button>
              {highRatedCount > 0 ? (
                <button
                  type="button"
                  className={`filter-pill filter-pill-high-rated ${highRatedOnly ? "is-active" : ""}`}
                  aria-pressed={highRatedOnly}
                  onClick={() => setHighRatedOnly((prev) => !prev)}
                >
                  8分以上 ({highRatedCount})
                </button>
              ) : null}
            </div>
            {items.length > 1 ? (
              <div className="search-sort-bar" role="group" aria-label="结果排序方式">
                {sortOptions.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    className={`sort-pill ${sortMode === option.id ? "is-active" : ""}`}
                    aria-pressed={sortMode === option.id}
                    onClick={() => setSortMode(option.id)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      {matchedPeople && matchedPeople.length > 0 ? (
        <div className="search-matched-people" aria-label="匹配演职员">
          {matchedPeople.map((person) => {
            const avatarUrl = tmdbImageUrl(person.profilePath, "w185");
            const roleLabel = person.knownForDepartment === "Directing" ? "导演作品" : "演员作品";
            return (
              <div className="search-person-chip" key={person.id}>
                <span className="search-person-avatar" aria-hidden>
                  {avatarUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={avatarUrl} alt="" loading="lazy" />
                  ) : (
                    person.name.slice(0, 1)
                  )}
                </span>
                <span className="search-person-name">{person.name}</span>
                <span className="search-person-tag">{roleLabel}</span>
              </div>
            );
          })}
        </div>
      ) : null}
      {items.length === 0 ? (
        <div className="quiet-state compact">
          <TriangleAlert size={22} aria-hidden />
          <strong>没有匹配结果</strong>
          <span>{query}</span>
          <span className="panel-note">
            可以试试剧情描述（如「男主带着小绿瓶修仙的国漫」），或去掉「第几季／篇章名」只搜作品名。
          </span>
        </div>
      ) : visibleItems.length === 0 ? (
        <div className="quiet-state compact">
          <strong>
            当前筛选下没有{highRatedOnly ? " 8 分以上" : ""}
            {filter === "movie" ? "电影" : filter === "tv" ? "剧集" : ""}结果
          </strong>
          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              setFilter("all");
              setHighRatedOnly(false);
            }}
          >
            查看全部 ({items.length})
          </button>
        </div>
      ) : (
        <div className="candidate-grid">
          {visibleItems.map((item) => (
            <CandidateCard
              key={`${item.candidate.mediaType}_${item.candidate.tmdbId}`}
              candidate={item.candidate}
              acquiring={item.acquiring}
              trackedLabel={item.trackedLabel}
              trackedSeasonNumbers={item.trackedSeasonNumbers}
              storageId={storageId}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function CandidateCard({
  candidate,
  acquiring,
  trackedLabel,
  trackedSeasonNumbers,
  storageId,
}: {
  candidate: SearchCandidateCard;
  acquiring: boolean;
  trackedLabel: string | null;
  trackedSeasonNumbers: number[];
  storageId?: string | undefined;
}) {
  const isTv = candidate.mediaType === "tv";
  const trackedSet = new Set(trackedSeasonNumbers);
  const untrackedSeasons = candidate.seasonNumbers.filter(
    (seasonNumber) => !trackedSet.has(seasonNumber),
  );
  const detailHref = showHref(candidate.tmdbId, "search", storageId, candidate.mediaType);
  const posterUrl = tmdbImageUrl(candidate.posterPath, "w342");
  const ratings = resolveCardRatings(candidate);
  const douban = ratings.douban ?? null;
  const imdb = ratings.imdb ?? null;
  const bangumi = ratings.bangumi ?? null;
  const tmdb = ratings.tmdb ?? null;
  const hasAnyRating = Boolean(douban || imdb || bangumi || tmdb);
  const summaryText = candidate.overview?.trim() || candidate.doubanSubtitle?.trim() || "";
  const rawCharacter = candidate.characterName?.trim() ?? "";
  const characterLabel =
    rawCharacter.length > 24 ? `${rawCharacter.slice(0, 24)}…` : rawCharacter;
  const showDetailButton =
    !acquiring &&
    isTv &&
    (candidate.seasonNumbers.length === 0 || (trackedLabel !== null && untrackedSeasons.length === 0));

  return (
    <article className="candidate-card">
      <Link className="candidate-poster" href={detailHref} aria-hidden tabIndex={-1}>
        {posterUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={posterUrl} alt="" loading="lazy" />
        ) : (
          <span>{candidate.title.slice(0, 4)}</span>
        )}
      </Link>
      <div className="candidate-body">
        <div className="candidate-title-row">
          <div>
            <h3>
              <Link href={detailHref}>{candidate.title}</Link>
            </h3>
            <p>
              {candidate.year} · {isTv ? "剧集" : "电影"}
            </p>
          </div>
          <div className="candidate-actions">
            {acquiring ? (
              <AcquireProgressBadge
                tmdbId={candidate.tmdbId}
                seasonNumber={null}
                storageId={storageId}
                mediaType={candidate.mediaType}
                title="后台正在获取——点查看进度（活动）"
              />
            ) : null}
            {!acquiring && isTv && untrackedSeasons.length > 0 ? (
              <SeasonRequestMenu
                tmdbId={candidate.tmdbId}
                mediaType={candidate.mediaType}
                seasonNumbers={untrackedSeasons}
                totalSeasonCount={candidate.seasonNumbers.length}
                allLabel={
                  trackedLabel !== null ? `获取剩余 ${untrackedSeasons.length} 季` : "获取所有季"
                }
                storageId={storageId}
                demoEntry={{
                  tmdbId: candidate.tmdbId,
                  title: candidate.title,
                  year: candidate.year,
                  type: candidate.mediaType,
                  posterPath: candidate.posterPath,
                }}
              />
            ) : null}
            {showDetailButton ? (
              <Link className="primary-button" href={detailHref}>
                查看详情
              </Link>
            ) : null}
            {!acquiring && !isTv && trackedLabel === null ? (
              <RequestTrackButton
                candidateId={candidate.id}
                tmdbId={candidate.tmdbId}
                mediaType={candidate.mediaType}
                actionState={candidate.action.state}
                disabled={candidate.action.disabled}
                label={candidate.action.label}
                storageId={storageId}
                demoEntry={{
                  tmdbId: candidate.tmdbId,
                  title: candidate.title,
                  year: candidate.year,
                  type: candidate.mediaType,
                  posterPath: candidate.posterPath,
                }}
              />
            ) : null}
          </div>
        </div>
        {summaryText ? <p className="candidate-overview">{summaryText}</p> : null}
        <div className="candidate-meta">
          {hasAnyRating ? (
            <>
              {douban ? (
                <span
                  className="hub-badge rating-badge-douban"
                  title={ratingTooltip("豆瓣", douban.score, douban.votes)}
                  aria-label={`豆瓣评分 ${douban.score.toFixed(1)}`}
                >
                  豆瓣 {douban.score.toFixed(1)}
                </span>
              ) : null}
              {imdb ? (
                <span
                  className="hub-badge rating-badge-imdb"
                  title={ratingTooltip("IMDb", imdb.score, imdb.votes)}
                  aria-label={`IMDb 评分 ${imdb.score.toFixed(1)}`}
                >
                  IMDb {imdb.score.toFixed(1)}
                </span>
              ) : null}
              {bangumi ? (
                <span
                  className="hub-badge rating-badge-bgm"
                  title={ratingTooltip("Bangumi", bangumi.score, bangumi.votes)}
                  aria-label={`Bangumi 评分 ${bangumi.score.toFixed(1)}`}
                >
                  BGM {bangumi.score.toFixed(1)}
                </span>
              ) : null}
              {tmdb ? (
                <span
                  className="hub-badge hub-rating-badge"
                  title={ratingTooltip("TMDB", tmdb.score, tmdb.votes)}
                  aria-label={`TMDB 评分 ${tmdb.score.toFixed(1)}`}
                >
                  <Star size={11} aria-hidden /> TMDB {tmdb.score.toFixed(1)}
                </span>
              ) : null}
            </>
          ) : (
            <span className="candidate-rating-empty">暂无评分</span>
          )}
          {characterLabel ? (
            <span className="candidate-character-tag" title={`饰演 ${rawCharacter}`}>
              饰 {characterLabel}
            </span>
          ) : candidate.creditRole === "director" && candidate.matchedPerson ? (
            <span className="candidate-character-tag">
              导演 · {candidate.matchedPerson.name}
            </span>
          ) : null}
          {isTv && candidate.seasonNumbers.length > 0 ? (
            <span>共 {candidate.seasonNumbers.length} 季</span>
          ) : null}
          {!acquiring && trackedLabel !== null ? (
            <span className="hub-badge tone-green">{trackedLabel}</span>
          ) : null}
        </div>
      </div>
    </article>
  );
}
