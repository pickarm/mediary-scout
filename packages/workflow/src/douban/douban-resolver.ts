/**
 * 豆瓣到 TMDB 三级匹配解析器：
 * 1. 分季标题解析（如《怪奇物语 第四季》→ cleanTitle="怪奇物语", seasonNumber=4）
 * 2. 一级：查 `douban_tmdb_map` 本地缓存
 * 3. 二级：抓取豆瓣详情页提取 IMDb ID，调 `findByImdbId` 反查 TMDB
 * 4. 三级：清洗标题 + 年份 + 类型调用 TMDB 搜索加权评分；存在歧义时调用可选 AI 消歧；
 *    仍无法确认则标记为 `unmatched`，绝不盲目入队错片。
 */
import { generateText, type LanguageModel } from "ai";
import { z } from "zod";
import type { MediaSearchProvider } from "../search-view.js";
import type {
  TmdbFindByImdbIdResult,
  TmdbMetadataProvider,
  TmdbSearchCandidate,
} from "../tmdb-provider.js";
import {
  DoubanBlockedOrAuthError,
  type DoubanSubjectDetail,
  type DoubanWishItem,
} from "./douban-client.js";
import type { DoubanTmdbMapRecord } from "./douban-sync-store.js";

export interface ParsedDoubanSeasonTitle {
  cleanTitle: string;
  seasonNumber: number | null;
  hasExplicitSeason: boolean;
}

export type DoubanResolveConfidence = "cache" | "imdb" | "exact" | "high" | "ai";

export type DoubanResolveResult =
  | {
      status: "matched";
      doubanId: string;
      tmdbId: number;
      mediaType: "movie" | "tv";
      seasonNumber: number | null;
      title: string;
      year: number | null;
      imdbId: string | null;
      confidence: DoubanResolveConfidence;
      candidate?: TmdbSearchCandidate;
      fromCache: boolean;
    }
  | {
      status: "unmatched";
      doubanId: string;
      title: string;
      year: number | null;
      imdbId: string | null;
      seasonNumber: number | null;
      reason: string;
      candidates: TmdbSearchCandidate[];
    };

export type DoubanAiDisambiguator = (input: {
  doubanTitle: string;
  cleanTitle: string;
  originalTitle?: string | null;
  aliases?: string[];
  year: number | null;
  seasonNumber: number | null;
  mediaTypeHint: "movie" | "tv" | "unknown";
  candidates: readonly TmdbSearchCandidate[];
}) => Promise<{ tmdbId: number; mediaType: "movie" | "tv" } | null>;

export interface DoubanResolverPorts {
  getCachedMap: (doubanId: string) => Promise<DoubanTmdbMapRecord | null>;
  saveCachedMap: (record: DoubanTmdbMapRecord) => Promise<void>;
  fetchSubjectDetail: (doubanId: string) => Promise<DoubanSubjectDetail>;
  metadataProvider: Pick<TmdbMetadataProvider, "findByImdbId">;
  searchProvider: Pick<MediaSearchProvider, "searchMedia">;
  disambiguateWithAi?: DoubanAiDisambiguator;
  now?: () => string;
}

const CHINESE_DIGIT_MAP: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  壹: 1,
  二: 2,
  两: 2,
  俩: 2,
  贰: 2,
  三: 3,
  叁: 3,
  四: 4,
  肆: 4,
  五: 5,
  伍: 5,
  六: 6,
  陆: 6,
  七: 7,
  柒: 7,
  八: 8,
  捌: 8,
  九: 9,
  玖: 9,
};

/** 将中文数字（一~九十九）或阿拉伯数字解析为正整数。 */
export function parseSeasonNumberToken(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isInteger(n) && n > 0 && n <= 100 ? n : null;
  }

  if (trimmed === "十" || trimmed === "拾") {
    return 10;
  }

  const tenIdx = trimmed.indexOf("十");
  if (tenIdx !== -1) {
    const left = trimmed.slice(0, tenIdx);
    const right = trimmed.slice(tenIdx + 1);
    const tens = left ? CHINESE_DIGIT_MAP[left] : 1;
    const ones = right ? CHINESE_DIGIT_MAP[right] : 0;
    if (tens !== undefined && ones !== undefined) {
      const value = tens * 10 + ones;
      return value > 0 && value <= 100 ? value : null;
    }
    return null;
  }

  if (trimmed.length === 1) {
    const digit = CHINESE_DIGIT_MAP[trimmed];
    return digit !== undefined && digit > 0 ? digit : null;
  }

  return null;
}

/**
 * 解析豆瓣片名中的季号标记，并还原可用于 TMDB 检索的主剧名。
 * 例如：《怪奇物语 第四季》 → cleanTitle="怪奇物语", seasonNumber=4, hasExplicitSeason=true
 */
export function parseDoubanSeasonTitle(rawTitle: string): ParsedDoubanSeasonTitle {
  const strippedQuotes = rawTitle.trim().replace(/^[《「『]+|[》」』]+$/g, "").trim();
  if (!strippedQuotes) {
    return { cleanTitle: "", seasonNumber: null, hasExplicitSeason: false };
  }

  const patterns: RegExp[] = [
    // 括号包裹的季号：怪奇物语（第四季） / 怪奇物语 (Season 2)
    /[（(\[【]\s*第\s*([0-9]{1,2}|[一二三四五六七八九十两]+)\s*[季部](?:\s*Part(?:\s*\d+|\s+[IVX]{1,4}))?\s*[）)\]】]\s*$/iu,
    /[（(\[【]\s*(?:Season|S)\s*0*([0-9]{1,2})(?:\s*Part(?:\s*\d+|\s+[IVX]{1,4}))?\s*[）)\]】]\s*$/iu,
    // 尾部标准中文季/部（可附带 Part N / Part II）：怪奇物语 第四季 / 黑袍纠察队 第4季 / 某剧 第二部 / 某剧 第四季 Part 2 / 某剧 第二季 Part II
    /(?:^|\s+)第\s*([0-9]{1,2}|[一二三四五六七八九十两]+)\s*[季部](?:\s*Part(?:\s*\d+|\s+[IVX]{1,4}))?\s*$/iu,
    // 紧贴中文片名无空格的 第X季/第X部（例如 怪奇物语第四季）
    /第\s*([0-9]{1,2}|[一二三四五六七八九十两]+)\s*[季部](?:\s*Part(?:\s*\d+|\s+[IVX]{1,4}))?\s*$/iu,
    // 尾部 Season N / S0N（空白分隔，大小写不敏感）
    /(?:^|\s+)Season\s*0*([0-9]{1,2})(?:\s*Part(?:\s*\d+|\s+[IVX]{1,4}))?\s*$/iu,
    /(?:^|\s+)S0*([0-9]{1,2})(?:\s*Part(?:\s*\d+|\s+[IVX]{1,4}))?\s*$/iu,
    // 仅允许 CJK 字符或冒号/连字符后紧跟 S0N/s0N（严禁截断 PS4、PS5、MS08、IOS18 等全 ASCII 缩写词）
    /([\u4e00-\u9fa5:：\-—])S0*([0-9]{1,2})(?:\s*Part(?:\s*\d+|\s+[IVX]{1,4}))?\s*$/iu,
  ];

  for (let idx = 0; idx < patterns.length; idx += 1) {
    const pattern = patterns[idx]!;
    const match = pattern.exec(strippedQuotes);
    if (!match) continue;

    // 最后一个模式捕获了前导字符和季号两个分组
    const isAttachedS = idx === patterns.length - 1;
    const token = isAttachedS ? match[2] : match[1];
    if (!token) continue;
    const seasonNumber = parseSeasonNumberToken(token);
    if (seasonNumber === null) continue;

    const sliceEnd =
      isAttachedS && /[\u4e00-\u9fa5]/u.test(match[1] ?? "")
        ? match.index + 1
        : match.index;
    const cleanTitle = strippedQuotes.slice(0, sliceEnd).replace(/[:：\-\s]+$/u, "").trim();

    if (!cleanTitle) {
      continue;
    }
    return {
      cleanTitle,
      seasonNumber,
      hasExplicitSeason: true,
    };
  }

  // 无明确季号但带“最终季 / Final Season（含可选 Part N）”尾缀时剥离尾缀以便检索主剧名，seasonNumber 保持 null
  const finalSeasonPatterns: RegExp[] = [
    /[（(\[【]\s*(?:最终季|Final\s*Season)(?:\s*Part\s*[0-9IVX]+)?\s*[）)\]】]\s*$/iu,
    /(?:^|\s+)(?:最终季|Final\s*Season)(?:\s*Part\s*[0-9IVX]+)?\s*$/iu,
    /(?<=[\u4e00-\u9fa5])最终季(?:\s*Part\s*[0-9IVX]+)?\s*$/iu,
  ];
  for (const pattern of finalSeasonPatterns) {
    const match = pattern.exec(strippedQuotes);
    if (!match) continue;
    const cleanTitle = strippedQuotes.slice(0, match.index).replace(/[:：\-\s]+$/u, "").trim();
    if (cleanTitle) {
      return {
        cleanTitle,
        seasonNumber: null,
        hasExplicitSeason: false,
      };
    }
  }

  return {
    cleanTitle: strippedQuotes,
    seasonNumber: null,
    hasExplicitSeason: false,
  };
}

const aiPickSchema = z.object({
  tmdbId: z.number().int().positive().nullable(),
  mediaType: z.enum(["movie", "tv"]).nullable().optional(),
});

/** 构建基于 AI SDK `generateText` 的可选歧义消除器（超时或解析失败自动回退 null）。 */
export function createAiDoubanDisambiguator(
  model: LanguageModel,
  opts: { timeoutMs?: number } = {},
): DoubanAiDisambiguator {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  return async (input) => {
    if (input.candidates.length === 0) {
      return null;
    }
    const candidateLines = input.candidates.slice(0, 8).map((c, idx) =>
      `${idx + 1}. tmdbId=${c.tmdbId}, type=${c.mediaType}, title="${c.title}", original="${c.originalTitle}", year=${c.year}, overview="${c.overview.slice(0, 100)}"`,
    );
    const prompt = [
      `豆瓣想看条目：片名="${input.doubanTitle}"，清洗后片名="${input.cleanTitle}"`,
      input.originalTitle ? `原名="${input.originalTitle}"` : "",
      input.aliases && input.aliases.length > 0 ? `别名=${input.aliases.join(" / ")}` : "",
      `年份=${input.year ?? "未知"}，解析季号=${input.seasonNumber ?? "无"}，类型提示=${input.mediaTypeHint}`,
      "",
      "TMDB 候选列表：",
      ...candidateLines,
      "",
      '请选出唯一匹配的候选，严格输出 JSON：{"tmdbId": 数字或null, "mediaType": "movie"|"tv"|null}。无法确定时返回 {"tmdbId": null, "mediaType": null}。',
    ]
      .filter(Boolean)
      .join("\n");

    try {
      const response = await generateText({
        model,
        system:
          "你是影视元数据匹配助手。仅从给定 TMDB 候选中选择完全匹配的作品；绝不捏造 ID；不确定就返回 null。",
        prompt,
        abortSignal: AbortSignal.timeout(timeoutMs),
      });
      const jsonMatch = /\{[\s\S]*\}/.exec(response.text);
      if (!jsonMatch) return null;
      const parsed = aiPickSchema.safeParse(JSON.parse(jsonMatch[0]));
      if (!parsed.success || parsed.data.tmdbId === null) {
        return null;
      }
      const matched = input.candidates.find((c) => c.tmdbId === parsed.data.tmdbId);
      if (!matched) {
        return null;
      }
      return {
        tmdbId: matched.tmdbId,
        mediaType: parsed.data.mediaType ?? matched.mediaType,
      };
    } catch {
      return null;
    }
  };
}

/**
 * 三级匹配漏斗：
 * 1) 查 `douban_tmdb_map` 本地缓存；
 * 2) 抓取豆瓣详情页提取 IMDb ID 反查 TMDB `/3/find`；
 * 3) TMDB 搜索 + 多维加权评分（必要时 AI 消歧）；仍不确定则返回 `unmatched`。
 */
export async function resolveDoubanItemToTmdb(
  item: DoubanWishItem,
  ports: DoubanResolverPorts,
): Promise<DoubanResolveResult> {
  const nowIso = (ports.now ?? (() => new Date().toISOString()))();
  const parsedFromItem = parseDoubanSeasonTitle(item.title);

  // 一级：本地映射表缓存
  const cached = await ports.getCachedMap(item.doubanId);
  if (cached) {
    const resolvedSeason =
      cached.mediaType === "tv"
        ? parsedFromItem.seasonNumber ?? cached.seasonNumber ?? 1
        : null;
    return {
      status: "matched",
      doubanId: item.doubanId,
      tmdbId: cached.tmdbId,
      mediaType: cached.mediaType,
      seasonNumber: resolvedSeason,
      title: cached.title,
      year: cached.year,
      imdbId: cached.imdbId,
      confidence: "cache",
      fromCache: true,
    };
  }

  // 二级：抓取详情页提取 IMDb ID 反查 TMDB
  let detail: DoubanSubjectDetail | null = null;
  try {
    detail = await ports.fetchSubjectDetail(item.doubanId);
  } catch (error) {
    if (error instanceof DoubanBlockedOrAuthError) {
      throw error;
    }
    detail = null;
  }

  const parsedFromDetail = detail ? parseDoubanSeasonTitle(detail.title) : null;
  const parsedDetailOriginal = detail?.originalTitle
    ? parseDoubanSeasonTitle(detail.originalTitle)
    : null;
  const parsedItemOriginal = item.originalTitle
    ? parseDoubanSeasonTitle(item.originalTitle)
    : null;

  const cleanTitle =
    parsedFromItem.cleanTitle || parsedFromDetail?.cleanTitle || item.title.trim();
  const seasonNumber =
    parsedFromDetail?.seasonNumber ??
    parsedFromItem.seasonNumber ??
    parsedDetailOriginal?.seasonNumber ??
    parsedItemOriginal?.seasonNumber ??
    null;
  const year = detail?.year ?? item.year;
  const imdbId = detail?.imdbId ?? null;
  const hasExplicitSeason =
    (parsedFromDetail?.hasExplicitSeason ?? false) ||
    parsedFromItem.hasExplicitSeason ||
    (parsedDetailOriginal?.hasExplicitSeason ?? false) ||
    (parsedItemOriginal?.hasExplicitSeason ?? false);
  const effectiveMediaHint: "movie" | "tv" | "unknown" =
    hasExplicitSeason
      ? "tv"
      : detail && detail.mediaTypeHint !== "unknown"
        ? detail.mediaTypeHint
        : item.mediaTypeHint;

  if (imdbId) {
    const findRes = await ports.metadataProvider.findByImdbId(imdbId);
    const chosenFromImdb = pickFromImdbFindResult(findRes, effectiveMediaHint, seasonNumber);
    if (chosenFromImdb) {
      const resolvedSeason =
        chosenFromImdb.mediaType === "tv" ? seasonNumber ?? 1 : null;
      await ports.saveCachedMap({
        doubanId: item.doubanId,
        imdbId,
        mediaType: chosenFromImdb.mediaType,
        tmdbId: chosenFromImdb.tmdbId,
        seasonNumber: resolvedSeason,
        title: chosenFromImdb.title,
        year: chosenFromImdb.year || year,
        confidence: "imdb",
        updatedAt: nowIso,
      });
      return {
        status: "matched",
        doubanId: item.doubanId,
        tmdbId: chosenFromImdb.tmdbId,
        mediaType: chosenFromImdb.mediaType,
        seasonNumber: resolvedSeason,
        title: chosenFromImdb.title,
        year: chosenFromImdb.year || year,
        imdbId,
        confidence: "imdb",
        candidate: chosenFromImdb,
        fromCache: false,
      };
    }
  }

  // 三级：以列表页干净片名、详情页清洗片名及原名（均剥离季号）调 TMDB 搜索并加权评分
  const queries = Array.from(
    new Set(
      [
        parsedFromItem.cleanTitle,
        parsedFromDetail?.cleanTitle ?? "",
        parsedDetailOriginal?.cleanTitle ?? "",
        parsedItemOriginal?.cleanTitle ?? "",
      ]
        .map((q) => q.trim())
        .filter((q) => q.length > 0),
    ),
  );

  const candidateMap = new Map<string, TmdbSearchCandidate>();
  for (const query of queries) {
    const found = await ports.searchProvider.searchMedia({ query });
    for (const candidate of found) {
      const key = `${candidate.mediaType}:${candidate.tmdbId}`;
      if (!candidateMap.has(key)) {
        candidateMap.set(key, candidate);
      }
    }
    if (candidateMap.size >= 10) break;
  }

  const candidates = Array.from(candidateMap.values());
  if (candidates.length === 0) {
    return {
      status: "unmatched",
      doubanId: item.doubanId,
      title: item.title,
      year,
      imdbId,
      seasonNumber,
      reason: "TMDB 未检索到任何候选作品",
      candidates: [],
    };
  }

  const allDoubanTitles = Array.from(
    new Set(
      [
        parsedFromItem.cleanTitle,
        parsedFromDetail?.cleanTitle ?? "",
        item.title.trim(),
        detail?.title.trim() ?? "",
        parsedDetailOriginal?.cleanTitle ?? "",
        detail?.originalTitle ?? "",
        parsedItemOriginal?.cleanTitle ?? "",
        item.originalTitle ?? "",
        ...(detail?.aliases ?? []),
      ].filter(Boolean),
    ),
  );

  const scored = candidates
    .map((candidate) => ({
      candidate,
      score: scoreTmdbCandidate({
        candidate,
        doubanTitles: allDoubanTitles,
        year,
        mediaTypeHint: effectiveMediaHint,
        hasExplicitSeason,
      }),
    }))
    .sort((a, b) => b.score.total - a.score.total);

  const top = scored[0]!;
  const runnerUp = scored[1];
  const scoreMargin = runnerUp ? top.score.total - runnerUp.score.total : top.score.total;
  const yearGapTooLarge =
    year !== null && top.candidate.year > 0 && Math.abs(year - top.candidate.year) >= 3;

  if (!yearGapTooLarge && top.score.total >= 75 && (scoreMargin >= 15 || !runnerUp)) {
    const confidence: DoubanResolveConfidence = top.score.exactTitleMatch ? "exact" : "high";
    const resolvedSeason =
      top.candidate.mediaType === "tv" ? seasonNumber ?? 1 : null;
    await ports.saveCachedMap({
      doubanId: item.doubanId,
      imdbId,
      mediaType: top.candidate.mediaType,
      tmdbId: top.candidate.tmdbId,
      seasonNumber: resolvedSeason,
      title: top.candidate.title,
      year: top.candidate.year || year,
      confidence,
      updatedAt: nowIso,
    });
    return {
      status: "matched",
      doubanId: item.doubanId,
      tmdbId: top.candidate.tmdbId,
      mediaType: top.candidate.mediaType,
      seasonNumber: resolvedSeason,
      title: top.candidate.title,
      year: top.candidate.year || year,
      imdbId,
      confidence,
      candidate: top.candidate,
      fromCache: false,
    };
  }

  // 存在多候选歧义或中高不确定性时，若配置了 AI 消歧器则辅助判定（任何异常安全降级为 unmatched）
  if (ports.disambiguateWithAi && top.score.total >= 35) {
    let aiChoice: { tmdbId: number; mediaType: "movie" | "tv" } | null = null;
    try {
      aiChoice = await ports.disambiguateWithAi({
        doubanTitle: item.title,
        cleanTitle,
        originalTitle: detail?.originalTitle ?? item.originalTitle ?? null,
        aliases: detail?.aliases ?? [],
        year,
        seasonNumber,
        mediaTypeHint: effectiveMediaHint,
        candidates: scored.slice(0, 8).map((s) => s.candidate),
      });
    } catch {
      aiChoice = null;
    }
    if (aiChoice) {
      const picked = candidates.find(
        (c) => c.tmdbId === aiChoice.tmdbId && c.mediaType === aiChoice.mediaType,
      );
      if (picked) {
        const resolvedSeason = picked.mediaType === "tv" ? seasonNumber ?? 1 : null;
        await ports.saveCachedMap({
          doubanId: item.doubanId,
          imdbId,
          mediaType: picked.mediaType,
          tmdbId: picked.tmdbId,
          seasonNumber: resolvedSeason,
          title: picked.title,
          year: picked.year || year,
          confidence: "ai",
          updatedAt: nowIso,
        });
        return {
          status: "matched",
          doubanId: item.doubanId,
          tmdbId: picked.tmdbId,
          mediaType: picked.mediaType,
          seasonNumber: resolvedSeason,
          title: picked.title,
          year: picked.year || year,
          imdbId,
          confidence: "ai",
          candidate: picked,
          fromCache: false,
        };
      }
    }
  }

  return {
    status: "unmatched",
    doubanId: item.doubanId,
    title: item.title,
    year,
    imdbId,
    seasonNumber,
    reason: yearGapTooLarge
      ? `候选年份与豆瓣条目偏差过大（${year} vs ${top.candidate.year}），需手动确认绑定`
      : runnerUp && scoreMargin < 15
        ? "存在多个相近 TMDB 候选，需手动确认绑定"
        : `最高匹配分（${top.score.total}）未达自动入队置信度`,
    candidates: scored.slice(0, 6).map((s) => s.candidate),
  };
}

function pickFromImdbFindResult(
  res: TmdbFindByImdbIdResult,
  mediaTypeHint: "movie" | "tv" | "unknown",
  seasonNumber: number | null,
): TmdbSearchCandidate | null {
  const preferTv = mediaTypeHint === "tv" || seasonNumber !== null;
  if (preferTv && res.tvResults.length > 0) {
    return res.tvResults[0] ?? null;
  }
  if (mediaTypeHint === "movie" && res.movieResults.length > 0) {
    return res.movieResults[0] ?? null;
  }
  if (res.movieResults.length === 1 && res.tvResults.length === 0) {
    return res.movieResults[0] ?? null;
  }
  if (res.tvResults.length === 1 && res.movieResults.length === 0) {
    return res.tvResults[0] ?? null;
  }
  return res.tvResults[0] ?? res.movieResults[0] ?? null;
}

function scoreTmdbCandidate(input: {
  candidate: TmdbSearchCandidate;
  doubanTitles: readonly string[];
  year: number | null;
  mediaTypeHint: "movie" | "tv" | "unknown";
  hasExplicitSeason: boolean;
}): { total: number; exactTitleMatch: boolean } {
  const candidateTitles = [input.candidate.title, input.candidate.originalTitle]
    .map(normalizeForMatch)
    .filter(Boolean);
  const queryTitles = input.doubanTitles.map(normalizeForMatch).filter(Boolean);

  let titleScore = 0;
  let exactTitleMatch = false;

  for (const qt of queryTitles) {
    for (const ct of candidateTitles) {
      if (qt === ct) {
        titleScore = Math.max(titleScore, 65);
        exactTitleMatch = true;
      } else if (ct.includes(qt) || qt.includes(ct)) {
        const ratio = Math.min(qt.length, ct.length) / Math.max(qt.length, ct.length);
        if (ratio >= 0.5) {
          titleScore = Math.max(titleScore, Math.round(35 + ratio * 20));
        }
      } else {
        const sim = diceBigramSimilarity(qt, ct);
        titleScore = Math.max(titleScore, Math.round(sim * 40));
      }
    }
  }

  let yearScore = 0;
  if (input.year !== null && input.candidate.year > 0) {
    const diff = Math.abs(input.year - input.candidate.year);
    if (diff === 0) yearScore = 25;
    else if (diff === 1) yearScore = 15;
    else if (diff === 2) yearScore = 5;
    else if (diff >= 3) yearScore = -25;
  }

  let typeScore = 0;
  if (input.hasExplicitSeason || input.mediaTypeHint === "tv") {
    typeScore = input.candidate.mediaType === "tv" ? 20 : -20;
  } else if (input.mediaTypeHint === "movie") {
    typeScore = input.candidate.mediaType === "movie" ? 20 : -15;
  }

  return {
    total: titleScore + yearScore + typeScore,
    exactTitleMatch,
  };
}

function normalizeForMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s·•・:：\-—_'"“”‘’《》「」『』()（）\[\]【】,.，。!！?？]+/gu, "")
    .trim();
}

function diceBigramSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length === 1 || b.length === 1) {
    return a.includes(b) || b.includes(a) ? 0.5 : 0;
  }
  const bigramsA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i += 1) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) ?? 0) + 1);
  }
  let matches = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const bg = b.slice(i, i + 2);
    const count = bigramsA.get(bg) ?? 0;
    if (count > 0) {
      matches += 1;
      bigramsA.set(bg, count - 1);
    }
  }
  return (2 * matches) / (a.length - 1 + (b.length - 1));
}
