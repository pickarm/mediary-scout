import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchCandidateCard } from "@media-track/workflow/search-view";

const h = vi.hoisted(() => ({
  filter: "all" as "all" | "movie" | "tv",
  sortMode: "composite" as string,
  highRatedOnly: false,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      if (initial === "all") {
        return [
          h.filter as unknown as T,
          (next: T | ((prev: T) => T)) => {
            h.filter = (
              typeof next === "function" ? (next as (p: "all" | "movie" | "tv") => "all" | "movie" | "tv")(h.filter) : next
            ) as "all" | "movie" | "tv";
          },
        ] as const;
      }
      if (initial === "composite") {
        return [
          h.sortMode as unknown as T,
          (next: T | ((prev: T) => T)) => {
            h.sortMode = (typeof next === "function" ? (next as (p: string) => string)(h.sortMode) : next) as string;
          },
        ] as const;
      }
      if (initial === false) {
        return [
          h.highRatedOnly as unknown as T,
          (next: T | ((prev: T) => T)) => {
            h.highRatedOnly = (typeof next === "function" ? (next as (p: boolean) => boolean)(h.highRatedOnly) : next) as boolean;
          },
        ] as const;
      }
      return actual.useState(initial);
    },
  };
});

vi.mock("../lib/use-router", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("../lib/use-demo-session", () => ({
  useDemoAcquiredTmdbIds: () => new Set<number>(),
  useDemoAcquisitions: () => [],
  useDemoInProgress: () => [],
}));
vi.mock("./acquire-progress-badge", () => ({
  AcquireProgressBadge: ({ tmdbId }: { tmdbId: number }) => `acquiring:${tmdbId}`,
}));

import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  filterSearchResultItems,
  formatTmdbRating,
  SearchResultsView,
  sortSearchResultItems,
  type SearchResultCardItem,
} from "./search-results-view";

function candidate(over: Partial<SearchCandidateCard> & { tmdbId: number; mediaType: "movie" | "tv"; title: string }): SearchCandidateCard {
  return {
    id: `tmdb_${over.mediaType}_${over.tmdbId}`,
    originalTitle: over.title,
    year: 2025,
    overview: "简介",
    posterPath: "/poster.jpg",
    backdropPath: null,
    selectedSeasonNumber: null,
    totalEpisodes: null,
    latestAiredEpisode: null,
    seasonNumbers: [],
    action: { state: "can_request", label: "获取", disabled: false, workflowRunId: null },
    ...over,
  };
}

function item(over: Partial<SearchCandidateCard> & { tmdbId: number; mediaType: "movie" | "tv"; title: string }): SearchResultCardItem {
  return {
    candidate: candidate(over),
    acquiring: false,
    trackedLabel: null,
    trackedSeasonNumbers: [],
  };
}

function find(node: ReactNode, match: (element: ReactElement) => boolean): ReactElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, match);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const element = node as ReactElement<{ children?: ReactNode }>;
  if (match(element)) return element;
  return find(element.props.children, match);
}

describe("formatTmdbRating", () => {
  it("将有效正数评分保留 1 位小数，无效或零票返回 null", () => {
    expect(formatTmdbRating(8.94, 14500)).toBe("8.9");
    expect(formatTmdbRating(7, undefined)).toBe("7.0");
    expect(formatTmdbRating(0, 10)).toBeNull();
    expect(formatTmdbRating(null, 10)).toBeNull();
    expect(formatTmdbRating(undefined, 10)).toBeNull();
    expect(formatTmdbRating(Number.NaN, 10)).toBeNull();
    expect(formatTmdbRating(9.5, 0)).toBeNull();
  });
});

describe("filterSearchResultItems", () => {
  const list: SearchResultCardItem[] = [
    item({ tmdbId: 1, mediaType: "movie", title: "电影甲" }),
    item({ tmdbId: 2, mediaType: "tv", title: "剧集乙", seasonNumbers: [1] }),
  ];

  it("按全部 / 电影 / 剧集过滤且不修改原数组", () => {
    expect(filterSearchResultItems(list, "all")).toHaveLength(2);
    expect(filterSearchResultItems(list, "movie").map((i) => i.candidate.tmdbId)).toEqual([1]);
    expect(filterSearchResultItems(list, "tv").map((i) => i.candidate.tmdbId)).toEqual([2]);
  });
});

describe("SearchResultsView", () => {
  beforeEach(() => {
    h.filter = "all";
    h.sortMode = "composite";
    h.highRatedOnly = false;
  });

  it("展示搜索命中总数、筛选胶囊、站内图片代理与无预取分季剧集的查看详情按钮", () => {
    const items: SearchResultCardItem[] = [
      item({ tmdbId: 101, mediaType: "movie", title: "星际穿越", posterPath: "/m101.jpg" }),
      item({ tmdbId: 202, mediaType: "tv", title: "未预取详情剧集", posterPath: "/tv202.jpg", seasonNumbers: [] }),
      item({ tmdbId: 203, mediaType: "tv", title: "已预取详情剧集", posterPath: "/tv203.jpg", seasonNumbers: [1, 2] }),
    ];

    const markup = renderToStaticMarkup(
      createElement(SearchResultsView, {
        query: "星际",
        cacheStatus: "hit",
        items,
        storageId: "cs_2",
      }),
    );

    expect(markup).toContain("共找到 3 条结果");
    expect(markup).toContain("来自缓存");
    expect(markup).toContain("全部 (3)");
    expect(markup).toContain("电影 (1)");
    expect(markup).toContain("剧集 (2)");
    expect(markup).toContain("/api/tmdb/image/w342/m101.jpg");
    expect(markup).not.toContain("image.tmdb.org");
    expect(markup).toContain('href="/show/202?from=search&amp;w=cs_2&amp;t=tv"');
    expect(markup).toContain("查看详情");

    // 切换为仅看电影
    const props = { query: "星际", cacheStatus: "hit" as const, items, storageId: "cs_2" };
    const moviePill = find(
      SearchResultsView(props),
      (el) => el.type === "button" && String((el.props as { children?: ReactNode }).children).includes("电影"),
    );
    expect(moviePill).not.toBeNull();
    (moviePill!.props as { onClick: () => void }).onClick();

    const filteredMarkup = renderToStaticMarkup(createElement(SearchResultsView, props));
    expect(filteredMarkup).toContain("星际穿越");
    expect(filteredMarkup).not.toContain("未预取详情剧集");
    expect(filteredMarkup).not.toContain("已预取详情剧集");
  });

  it("筛选结果为空时提供一键切回全部", () => {
    h.filter = "tv";
    const items: SearchResultCardItem[] = [item({ tmdbId: 101, mediaType: "movie", title: "纯电影" })];
    const markup = renderToStaticMarkup(
      createElement(SearchResultsView, {
        query: "纯电影",
        cacheStatus: "miss",
        items,
      }),
    );
    expect(markup).toContain("当前筛选下没有剧集结果");
    expect(markup).toContain("查看全部 (1)");
  });

  it("展示按 TMDB 评分排序提示、星标评分徽章与暂无评分，并在筛选后维持顺序", () => {
    const items: SearchResultCardItem[] = [
      item({ tmdbId: 1396, mediaType: "tv", title: "绝命毒师", voteAverage: 8.9, voteCount: 14500, seasonNumbers: [1] }),
      item({ tmdbId: 1311031, mediaType: "movie", title: "我的僵尸女儿", voteAverage: 7.4, voteCount: 120 }),
      item({ tmdbId: 289271, mediaType: "tv", title: "翘楚", voteAverage: null, voteCount: 0, seasonNumbers: [1] }),
    ];

    const markup = renderToStaticMarkup(
      createElement(SearchResultsView, {
        query: "20",
        cacheStatus: "miss",
        items,
      }),
    );

    expect(markup).toContain("按 TMDB 评分排序");
    expect(markup).toContain("TMDB 8.9");
    expect(markup).toContain("TMDB 7.4");
    expect(markup).toContain("暂无评分");
    expect(markup.indexOf("绝命毒师")).toBeLessThan(markup.indexOf("我的僵尸女儿"));
    expect(markup.indexOf("我的僵尸女儿")).toBeLessThan(markup.indexOf("翘楚"));

    h.filter = "tv";
    const tvMarkup = renderToStaticMarkup(
      createElement(SearchResultsView, {
        query: "20",
        cacheStatus: "miss",
        items,
      }),
    );
    expect(tvMarkup.indexOf("绝命毒师")).toBeLessThan(tvMarkup.indexOf("翘楚"));
    expect(tvMarkup).not.toContain("我的僵尸女儿");
  });

  it("展示匹配演员胶囊（走站内代理头像）、角色名标签与导演标签", () => {
    const zxc = {
      id: 57607,
      name: "周星驰",
      originalName: "周星馳",
      knownForDepartment: "Acting",
      profilePath: "/zxc.jpg",
    };
    const miyazaki = {
      id: 608,
      name: "宫崎骏",
      originalName: "宮崎駿",
      knownForDepartment: "Directing",
      profilePath: null,
    };
    const items: SearchResultCardItem[] = [
      item({
        tmdbId: 21835,
        mediaType: "movie",
        title: "大话西游之大圣娶亲",
        voteAverage: 7.8,
        voteCount: 280,
        matchedPerson: zxc,
        characterName: "至尊宝",
        creditRole: "cast",
      }),
      item({
        tmdbId: 129,
        mediaType: "movie",
        title: "千与千寻",
        voteAverage: 8.5,
        voteCount: 16000,
        matchedPerson: miyazaki,
        creditRole: "director",
      }),
    ];

    const markup = renderToStaticMarkup(
      createElement(SearchResultsView, {
        query: "周星驰",
        cacheStatus: "miss",
        matchedPeople: [zxc, miyazaki],
        items,
      }),
    );

    expect(markup).toContain("匹配演职员");
    expect(markup).toContain("/api/tmdb/image/w185/zxc.jpg");
    expect(markup).not.toContain("image.tmdb.org");
    expect(markup).toContain("演员作品");
    expect(markup).toContain("导演作品");
    expect(markup).toContain("饰 至尊宝");
    expect(markup).toContain("导演 · 宫崎骏");
  });

  it("展示豆瓣/IMDb/Bangumi/TMDB 四平台彩色评分徽章、汇总文案与简介补位", () => {
    const items: SearchResultCardItem[] = [
      item({
        tmdbId: 1396,
        mediaType: "tv",
        title: "绝命毒师",
        year: 2008,
        overview: "",
        doubanSubtitle: "2008 / 美国 / 犯罪 剧情 / 文斯·吉里根",
        voteAverage: 8.9,
        voteCount: 14500,
        relevanceRank: 1,
        ratings: {
          tmdb: { score: 8.9, votes: 14500 },
          douban: { score: 9.7, votes: 266262 },
          imdb: { score: 9.5, votes: 2716889 },
        },
        seasonNumbers: [1, 2, 3, 4, 5],
      }),
      item({
        tmdbId: 1429,
        mediaType: "tv",
        title: "进击的巨人",
        year: 2013,
        voteAverage: 8.7,
        voteCount: 6500,
        relevanceRank: 0,
        ratings: {
          tmdb: { score: 8.7, votes: 6500 },
          douban: { score: 9.4, votes: 198000 },
          imdb: { score: 9.1, votes: 540000 },
          bangumi: { score: 8.2, votes: 32454 },
        },
        seasonNumbers: [1, 2, 3, 4],
      }),
    ];

    const markup = renderToStaticMarkup(
      createElement(SearchResultsView, {
        query: "神作",
        cacheStatus: "miss",
        activeSources: ["tmdb", "douban", "imdb", "bangumi"],
        items,
      }),
    );

    expect(markup).toContain("已聚合 豆瓣 / IMDb / TMDB / Bangumi 评分");
    expect(markup).toContain("豆瓣 9.7");
    expect(markup).toContain("IMDb 9.5");
    expect(markup).toContain("BGM 8.2");
    expect(markup).toContain("TMDB 8.9");
    expect(markup).toContain("rating-badge-douban");
    expect(markup).toContain("rating-badge-imdb");
    expect(markup).toContain("rating-badge-bgm");
    expect(markup).toContain("2008 / 美国 / 犯罪 剧情 / 文斯·吉里根");
    expect(markup).toContain("8分以上 (2)");
    expect(markup).toContain("豆瓣分");
    expect(markup).toContain("IMDb 分");
    expect(markup).toContain("Bangumi 分");
  });

  it("支持多维度纯函数排序（豆瓣/IMDb/TMDB/Bangumi/年份/相关度）与 8 分以上高分筛选", () => {
    const list: SearchResultCardItem[] = [
      item({
        tmdbId: 1,
        mediaType: "movie",
        title: "片甲",
        year: 2010,
        relevanceRank: 2,
        voteAverage: 7.2,
        voteCount: 300,
        ratings: {
          tmdb: { score: 7.2, votes: 300 },
          douban: { score: 9.3, votes: 500000 },
          imdb: { score: 8.1, votes: 200000 },
        },
      }),
      item({
        tmdbId: 2,
        mediaType: "tv",
        title: "番剧乙",
        year: 2024,
        relevanceRank: 0,
        voteAverage: 8.8,
        voteCount: 4000,
        ratings: {
          tmdb: { score: 8.8, votes: 4000 },
          douban: { score: 8.5, votes: 80000 },
          imdb: { score: 8.9, votes: 150000 },
          bangumi: { score: 8.6, votes: 20000 },
        },
      }),
      item({
        tmdbId: 3,
        mediaType: "movie",
        title: "普通片",
        year: 2025,
        relevanceRank: 1,
        voteAverage: 6.4,
        voteCount: 150,
        ratings: {
          tmdb: { score: 6.4, votes: 150 },
        },
      }),
    ];

    expect(sortSearchResultItems(list, "douban").map((x) => x.candidate.tmdbId)).toEqual([1, 2, 3]);
    expect(sortSearchResultItems(list, "imdb").map((x) => x.candidate.tmdbId)).toEqual([2, 1, 3]);
    expect(sortSearchResultItems(list, "tmdb").map((x) => x.candidate.tmdbId)).toEqual([2, 1, 3]);
    expect(sortSearchResultItems(list, "bangumi").map((x) => x.candidate.tmdbId)).toEqual([2, 1, 3]);
    expect(sortSearchResultItems(list, "year").map((x) => x.candidate.tmdbId)).toEqual([3, 2, 1]);
    expect(sortSearchResultItems(list, "relevance").map((x) => x.candidate.tmdbId)).toEqual([2, 3, 1]);
    expect(filterSearchResultItems(list, "all", true).map((x) => x.candidate.tmdbId)).toEqual([1, 2]);
    expect(filterSearchResultItems(list, "movie", true).map((x) => x.candidate.tmdbId)).toEqual([1]);
    // 2 参数兼容调用不受影响
    expect(filterSearchResultItems(list, "movie").map((x) => x.candidate.tmdbId)).toEqual([1, 3]);
  });
});
