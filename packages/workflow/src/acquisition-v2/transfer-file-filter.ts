import {
  normalizeTransferFileFilterConfig,
  type TransferFileFilterConfig,
} from "../transfer-filter-config.js";
import type { SimTreeFile } from "./storage-115-simulator.js";

const BYTES_PER_MB = 1024 * 1024;
const PURE_ASCII_PATTERN = /^[\x20-\x7E]+$/;
const PURE_ASCII_LETTERS_PATTERN = /^[A-Za-z]+$/;
const ASCII_ALNUM_START_PATTERN = /^[A-Za-z0-9]/;
const ASCII_ALNUM_END_PATTERN = /[A-Za-z0-9]$/;

export interface FilteredTransferFile {
  file: SimTreeFile;
  reason: string;
}

export interface TransferFileFilterEvaluation {
  keptVideos: SimTreeFile[];
  filteredVideos: FilteredTransferFile[];
  /** true 表示本次落地的视频全部被过滤，无有效正片 */
  allVideosFilteredOut: boolean;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function englishPluralSuffix(keyword: string): string {
  // 仅对至少 2 个英文字母结尾的关键词开放常见复数后缀（如 Trailers / Samples / Teasers / PVs / Bonuses）
  if (!/[A-Za-z]{2,}$/.test(keyword)) {
    return "";
  }
  return /(?:s|x|z|ch|sh)$/i.test(keyword) ? "(?:es)?" : "s?";
}

function compileKeywordMatcher(keyword: string): (segment: string) => boolean {
  const trimmed = keyword.trim();
  if (!trimmed) return () => false;

  if (!PURE_ASCII_PATTERN.test(trimmed)) {
    const lowerKeyword = trimmed.toLowerCase();
    return (segment: string) => segment.toLowerCase().includes(lowerKeyword);
  }

  const escaped = escapeRegExp(trimmed);
  const pluralSuffix = englishPluralSuffix(trimmed);
  if (PURE_ASCII_LETTERS_PATTERN.test(trimmed)) {
    // 纯英文词允许常见复数后缀及紧邻数字编号（如 PV01 / Trailers / CM2），但禁止前后接其他英文字母（避免误伤 Avatar/PVC/ACM/CMCT）
    const regex = new RegExp(`(?<![A-Za-z])${escaped}${pluralSuffix}(?![A-Za-z])`, "i");
    return (segment: string) => regex.test(segment);
  }

  const leftBoundary = ASCII_ALNUM_START_PATTERN.test(trimmed) ? "(?<![A-Za-z0-9])" : "";
  const rightBoundary = ASCII_ALNUM_END_PATTERN.test(trimmed) ? "(?![A-Za-z0-9])" : "";
  const regex = new RegExp(`${leftBoundary}${escaped}${pluralSuffix}${rightBoundary}`, "i");
  return (segment: string) => regex.test(segment);
}

function pathSegmentsForKeywordCheck(filePath: string): string[] {
  const segments = filePath.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length === 0) return [filePath];
  const lastIndex = segments.length - 1;
  const filename = segments[lastIndex]!;
  // 去掉最后一个扩展名，避免扩展名干扰短词边界判断
  const stem = filename.replace(/\.[^.]+$/, "");
  segments[lastIndex] = stem || filename;
  return segments;
}

function formatSizeMb(sizeBytes: number): string {
  return (sizeBytes / BYTES_PER_MB).toFixed(1);
}

/**
 * 对本次落地文件列表执行硬过滤判定：
 * - 仅检查 `file.isVideo && file.sizeBytes > 0`；
 * - 按排除词与体积边界返回保留视频、被过滤视频及是否整包拦截。
 */
export function evaluateTransferFileFilter(
  files: readonly SimTreeFile[],
  mediaKind: "movie" | "tv",
  config: TransferFileFilterConfig,
): TransferFileFilterEvaluation {
  const normalizedConfig = normalizeTransferFileFilterConfig(config);
  const keywordMatchers = normalizedConfig.excludeKeywords
    .map((keyword) => ({ keyword, match: compileKeywordMatcher(keyword) }));

  const keptVideos: SimTreeFile[] = [];
  const filteredVideos: FilteredTransferFile[] = [];

  for (const file of files) {
    if (!file.isVideo || file.sizeBytes <= 0) {
      continue;
    }

    const segments = pathSegmentsForKeywordCheck(file.path);
    const matchedKeyword = keywordMatchers.find(({ match }) =>
      segments.some((segment) => match(segment)),
    );
    if (matchedKeyword) {
      filteredVideos.push({
        file,
        reason: `文件名命中排除词「${matchedKeyword.keyword}」`,
      });
      continue;
    }

    if (mediaKind === "movie") {
      if (normalizedConfig.movieMinSizeMb > 0) {
        const minBytes = normalizedConfig.movieMinSizeMb * BYTES_PER_MB;
        if (file.sizeBytes < minBytes) {
          filteredVideos.push({
            file,
            reason: `文件体积 ${formatSizeMb(file.sizeBytes)} MB 小于电影最小体积限制 ${normalizedConfig.movieMinSizeMb} MB`,
          });
          continue;
        }
      }
    } else {
      if (normalizedConfig.episodeMinSizeMb > 0) {
        const minBytes = normalizedConfig.episodeMinSizeMb * BYTES_PER_MB;
        if (file.sizeBytes < minBytes) {
          filteredVideos.push({
            file,
            reason: `文件体积 ${formatSizeMb(file.sizeBytes)} MB 小于剧集最小体积限制 ${normalizedConfig.episodeMinSizeMb} MB`,
          });
          continue;
        }
      }
      if (normalizedConfig.episodeMaxSizeMb > 0) {
        const maxBytes = normalizedConfig.episodeMaxSizeMb * BYTES_PER_MB;
        if (file.sizeBytes > maxBytes) {
          filteredVideos.push({
            file,
            reason: `文件体积 ${formatSizeMb(file.sizeBytes)} MB 超过剧集最大体积限制 ${normalizedConfig.episodeMaxSizeMb} MB`,
          });
          continue;
        }
      }
    }

    keptVideos.push(file);
  }

  return {
    keptVideos,
    filteredVideos,
    allVideosFilteredOut: filteredVideos.length > 0 && keptVideos.length === 0,
  };
}
