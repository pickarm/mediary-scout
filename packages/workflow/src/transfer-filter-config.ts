/**
 * 转存文件硬过滤配置与纯逻辑归一化工具。
 * 注意：本模块严禁导入 `pg` 或任何 Node.js 内置模块，供 Web 客户端组件安全复用。
 */

export interface TransferFileFilterConfig {
  /** 电影最小体积（MB），默认 500；0 表示不限 */
  movieMinSizeMb: number;
  /** 剧集/动漫单集最小体积（MB），默认 0（不限） */
  episodeMinSizeMb: number;
  /** 剧集/动漫单集最大体积（MB），默认 0（不限） */
  episodeMaxSizeMb: number;
  /** 文件名排除词（大小写不敏感匹配） */
  excludeKeywords: string[];
}

export const DEFAULT_TRANSFER_EXCLUDE_KEYWORDS = [
  "预告",
  "Trailer",
  "Teaser",
  "Sample",
  "PV",
  "CM",
] as const;

export const DEFAULT_TRANSFER_FILE_FILTER_CONFIG: TransferFileFilterConfig = {
  movieMinSizeMb: 500,
  episodeMinSizeMb: 0,
  episodeMaxSizeMb: 0,
  excludeKeywords: [...DEFAULT_TRANSFER_EXCLUDE_KEYWORDS],
};

const MAX_FILTER_SIZE_MB = 10_000_000;

function normalizeNonNegativeMb(value: unknown, fallback: number): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return fallback;
    return Math.min(value, MAX_FILTER_SIZE_MB);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return fallback;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return fallback;
    return Math.min(parsed, MAX_FILTER_SIZE_MB);
  }
  return fallback;
}

function normalizeExcludeKeywords(value: unknown): string[] {
  if (value === undefined) {
    return [...DEFAULT_TRANSFER_EXCLUDE_KEYWORDS];
  }
  let rawItems: string[];
  if (Array.isArray(value)) {
    rawItems = value.filter((item): item is string => typeof item === "string");
  } else if (typeof value === "string") {
    rawItems = value.split(/[\r\n,，]+/);
  } else {
    return [...DEFAULT_TRANSFER_EXCLUDE_KEYWORDS];
  }

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of rawItems) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const dedupKey = trimmed.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    normalized.push(trimmed);
  }
  return normalized;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 将任意外部输入归一化为安全的转存文件硬过滤配置。 */
export function normalizeTransferFileFilterConfig(raw: unknown): TransferFileFilterConfig {
  if (!isPlainRecord(raw)) {
    return {
      movieMinSizeMb: DEFAULT_TRANSFER_FILE_FILTER_CONFIG.movieMinSizeMb,
      episodeMinSizeMb: DEFAULT_TRANSFER_FILE_FILTER_CONFIG.episodeMinSizeMb,
      episodeMaxSizeMb: DEFAULT_TRANSFER_FILE_FILTER_CONFIG.episodeMaxSizeMb,
      excludeKeywords: [...DEFAULT_TRANSFER_EXCLUDE_KEYWORDS],
    };
  }

  return {
    movieMinSizeMb: normalizeNonNegativeMb(
      raw.movieMinSizeMb,
      DEFAULT_TRANSFER_FILE_FILTER_CONFIG.movieMinSizeMb,
    ),
    episodeMinSizeMb: normalizeNonNegativeMb(
      raw.episodeMinSizeMb,
      DEFAULT_TRANSFER_FILE_FILTER_CONFIG.episodeMinSizeMb,
    ),
    episodeMaxSizeMb: normalizeNonNegativeMb(
      raw.episodeMaxSizeMb,
      DEFAULT_TRANSFER_FILE_FILTER_CONFIG.episodeMaxSizeMb,
    ),
    excludeKeywords: normalizeExcludeKeywords(raw.excludeKeywords),
  };
}

/** 从配置表字符串安全解析转存文件硬过滤配置；损坏或空值时回落默认配置。 */
export function parseTransferFileFilterSetting(
  raw: string | null | undefined,
): TransferFileFilterConfig {
  if (!raw || raw.trim() === "") {
    return normalizeTransferFileFilterConfig(undefined);
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return normalizeTransferFileFilterConfig(parsed);
  } catch {
    return normalizeTransferFileFilterConfig(undefined);
  }
}
