import { generateText, type LanguageModel } from "ai";
import type { EpisodeState, MediaTitle, MediaType, TrackedSeason } from "../domain.js";
import { createEpisodeStates, episodeCode, movieAnchorSeason } from "../domain.js";
import { classifyMediaType } from "../media-classification.js";
import type { MediaSearchCandidate, MediaSearchProvider } from "../search-view.js";
import type { TmdbMetadataProvider } from "../tmdb-provider.js";
import { VIDEO_EXTENSIONS_WITHOUT_DOT } from "../video-extensions.js";
import type { ExistingMediaFile } from "./types.js";

export type IdentificationStatus = "confirmed" | "pending" | "ignored";
export interface IdentityEvidence { kind: string; value: string; source: "filename" | "directory" | "metadata" | "ai" }
export interface IdentityCandidate { tmdbId: number; mediaType: MediaType; title: string; originalTitle: string; year: number; reason: string }
export interface IdentificationResult {
  status: IdentificationStatus; fileId: string; reason: string; evidence: IdentityEvidence[]; candidates: IdentityCandidate[];
  title?: MediaTitle; season?: TrackedSeason; episodes: EpisodeState[]; existingMediaFiles: ExistingMediaFile[];
  autoAcquire: false; directoryExclusive: false;
}
/** Structural ScanFileFact contract: scan facts enter as JSON-compatible values only. */
export interface ScanFileFactInput { fileId: string; parentDirectoryId: string; name: string; path: string; sizeBytes: number | null; modifiedAt: string | null; isDirectory: boolean }
export type IdentificationMediaKind = "movie" | "tv" | "mixed";
export interface IdentificationTitleDetails {
  id: number; mediaType: "movie" | "tv" | "anime"; title: string; originalTitle: string; year: number;
  releaseDate?: string | null; overview: string; posterPath: string | null; backdropPath: string | null;
  originCountries: string[]; genreIds: number[]; seasons: Array<{ seasonNumber: number; episodeCount: number }>;
}
export interface IdentificationEpisodeGroupSummary {
  id: string;
  name?: string;
  type?: number;
  episodeCount?: number;
  groupCount?: number;
}
export interface IdentificationEpisodeGroupEpisode {
  order?: number;
  seasonNumber?: number;
  episodeNumber?: number;
  name?: string | null;
  airDate?: string | null;
}
export interface IdentificationEpisodeGroupSubgroup {
  name: string;
  order?: number;
  episodes: IdentificationEpisodeGroupEpisode[];
}
export interface IdentificationEpisodeGroupDetail {
  id?: string;
  name?: string;
  type?: number;
  groups: IdentificationEpisodeGroupSubgroup[];
}
export interface IdentificationTmdbPort {
  search(query: string, mediaKind: IdentificationMediaKind): Promise<IdentityCandidate[]>;
  getTitle(tmdbId: number, mediaType: "movie" | "tv"): Promise<IdentificationTitleDetails>;
  getSeason(tmdbId: number, seasonNumber: number): Promise<Array<{ episodeNumber: number; airDate: string | null; title: string }>>;
  getTvEpisodeGroups?(tmdbId: number): Promise<IdentificationEpisodeGroupSummary[]>;
  getTvEpisodeGroupDetail?(groupId: string): Promise<IdentificationEpisodeGroupDetail | null>;
}
export interface IdentitySuggestion {
  title: string;
  year?: number;
  tmdbId?: number;
  mediaType?: "movie" | "tv" | "anime";
  seasonNumber?: number;
  episodeNumbers?: number[];
  confidence?: "high" | "low";
}
export interface IdentitySuggesterInput {
  filename: string;
  path?: string;
  directoryName: string;
  ancestorDirectoryNames?: readonly string[];
  siblingVideoFilenames?: readonly string[];
  candidateSeasonsSummary?: readonly string[];
  parsedEpisodeHint?: string;
  mediaKind: IdentificationMediaKind;
  year?: number;
  candidates?: readonly IdentityCandidate[];
}
export type IdentitySuggester = (input: IdentitySuggesterInput) => Promise<IdentitySuggestion | null>;
export interface IdentifyScanFileInput {
  file: ScanFileFactInput; parentDirectoryName?: string; ancestorDirectoryNames?: readonly string[];
  siblingVideoFilenames?: readonly string[];
  mediaKind: IdentificationMediaKind; existingTmdbId?: number;
  existingMediaTitle?: MediaTitle; qualityPreference?: string; now?: Date;
}
export interface IdentifyScanFileDependencies { tmdb: IdentificationTmdbPort; suggester?: IdentitySuggester }

const VIDEO_EXTENSIONS = VIDEO_EXTENSIONS_WITHOUT_DOT;
const SUBTITLE_EXTENSIONS = new Set(["srt", "ass", "ssa", "vtt", "sub", "idx", "sup"]);
const NOISE = /\b(?:2160p|1080p|720p|480p|4k|8k|uhd|hdr10?(?:\+)?|dolby[ .-]?vision|dv|dvd(?:rip|remux|scr)?|web[ ._-]?(?:dl|rip)|blu[ .-]?ray|brrip|bdrip|hdrip|webrip|hdtv|remux|x26[45]|h[ .]?26[45]|hevc|avc|av1|vp9|vc-?1|aac\d?(?:[ .]\d)?|ddp(?:\d[ .]\d)?|ac3|eac3|flac|opus|dts(?:-hd(?:\.?ma)?|-x)?|truehd|atmos|dual[ .-]?audio|multi[ .-]?subs?|chs|cht|gb|big5|hi10p|ma10p|10bit|8bit|60fps|120fps|proper|repack|extended|uncut|中字|双语|国语|粤语|简体|繁体)(?:-[A-Za-z0-9_@]{1,20})?\b/gi;
interface ParsedName { title: string; year?: number; season?: number; eps: number[]; standaloneEps: number[]; leadingSpaceEps: number[]; special: boolean; specialFromKeywordOnly?: boolean; marker?: { type?: "movie" | "tv"; id: number } }
const EP_BOUNDARY_PREFIX = "(?:^|(?<=[\\s._\\-[({【]))";
const EPISODE_PATTERNS = [
  new RegExp(`${EP_BOUNDARY_PREFIX}S(\\d{1,2})\\s*E(\\d{1,3})((?:\\s*E\\d{1,3})+)(?![\\dA-Za-z])`, "i"),
  new RegExp(`${EP_BOUNDARY_PREFIX}S(\\d{1,2})\\s*E(\\d{1,3})(?:\\s*[-+&～~至]\\s*(?:S\\d{1,2}\\s*)?E?(\\d{1,3})(?![\\dA-Za-z]))?`, "i"),
  new RegExp(`${EP_BOUNDARY_PREFIX}(\\d{1,2})x(\\d{1,3})(?:\\s*[-+&～~]\\s*(?:\\d{1,2}x)?(\\d{1,3})(?![\\dA-Za-z]))?`, "i"),
  /第\s*(\d{1,2})\s*季\s*(?:第\s*)?(\d{1,3})(?:\s*[-+&～~至]\s*(?:第\s*)?(\d{1,3}))?\s*(?:集|话|話)?/,
  new RegExp(`${EP_BOUNDARY_PREFIX}Season\\s*(\\d{1,2})\\s*(?:Episode|Ep\\.?|E)\\s*(\\d{1,3})(?:\\s*[-+&～~]\\s*(?:Episode|Ep\\.?|E)?\\s*(\\d{1,3})(?![\\dA-Za-z]))?`, "i"),
];
const DISC_SPLIT_HINT_RE = /\b(?:dvd(?:rip|remux|scr)?|bd(?:rip)?|bluray|blu-ray)\b/i;
const MOVIE_DIR_NAMES = new Set(["电影", "movie", "movies", "film", "films", "剧场版", "劇場版"]);
const MAX_EXTENDED_EPISODE_OVERFLOW = 6;
const MAX_EPISODE_GROUP_FETCHES = 5;
const MAX_TITLE_MATCH_SEASONS = 8;
function expandEpisodeRange(startRaw: string, endRaw?: string): number[] {
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 1 || start > 2000) return [];
  if (start >= 1900 && start <= 2099 && !endRaw) return [];
  if (!endRaw) return [start];
  const end = Number(endRaw);
  if (!Number.isSafeInteger(end) || end < start || end > 2000 || end - start > 10) return [];
  if (start >= 1900 && start <= 2099 && end >= 1900 && end <= 2099) return [];
  const nums: number[] = [];
  for (let n = start; n <= end; n += 1) nums.push(n);
  return nums;
}
function extractStandaloneEpisodes(raw: string): number[] {
  const trimmed = raw.trim();
  const bareRange = /^0*(\d{1,4})\s*[-~～]\s*0*(\d{1,4})$/.exec(trimmed);
  if (bareRange?.[1] && bareRange[2]) {
    return expandEpisodeRange(bareRange[1], bareRange[2]);
  }
  const chineseEp = /第\s*0*(\d{1,4})(?:\s*[-+&～~至]\s*0*(\d{1,4}))?\s*(?:集|话|話)/u.exec(raw);
  if (chineseEp?.[1]) {
    const eps = expandEpisodeRange(chineseEp[1], chineseEp[2]);
    if (eps.length > 0) return eps;
  }
  const explicitEp = /(?:^|[\s._\-[({【])(?:EP|Ep)\.?\s*0*(\d{1,4})(?:\s*[-+&～~]\s*(?:EP|Ep)?\.?\s*0*(\d{1,4}))?(?=$|[\s._\-}\])】])/u.exec(raw);
  if (explicitEp?.[1]) {
    const eps = expandEpisodeRange(explicitEp[1], explicitEp[2]);
    if (eps.length > 0) return eps;
  }
  const hashEp = /(?:^|[\s._\-[({【])#\s*0*(\d{1,4})(?:v\d)?(?:\s*[-~～]\s*#?\s*0*(\d{1,4}))?(?=$|[\s._\-}\])(【])/u.exec(raw);
  if (hashEp?.[1]) {
    const eps = expandEpisodeRange(hashEp[1], hashEp[2]);
    if (eps.length > 0) return eps;
  }
  const bracketRe = /[\[【]\s*0*(\d{1,4})(?:v\d+|\s*END|\s*完结)?(?:\s*[-~～]\s*0*(\d{1,4})(?:v\d+|\s*END|\s*完结)?)?\s*[\]】]/giu;
  let bracketMatch: RegExpExecArray | null;
  while ((bracketMatch = bracketRe.exec(raw)) !== null) {
    if (!bracketMatch[1]) continue;
    const eps = expandEpisodeRange(bracketMatch[1], bracketMatch[2]);
    if (eps.length > 0) return eps;
  }
  const dashEp = /(?:\s[-–—]\s+)0*(\d{1,4})(?:v\d)?(?:\s*[-~～]\s*0*(\d{1,4}))?(?=\s*(?:[\[(【]|$))/u.exec(raw);
  if (dashEp?.[1]) {
    const eps = expandEpisodeRange(dashEp[1], dashEp[2]);
    if (eps.length > 0) return eps;
  }
  const trailingSpaceEp = /\s+0*(\d{1,3})(?:v\d)?(?:\s*[-~～]\s*0*(\d{1,3}))?\s*(?=[\[(【](?!\s*(?:19|20)\d{2}\s*[\])】]))/u.exec(raw);
  if (trailingSpaceEp?.[1]) {
    const eps = expandEpisodeRange(trailingSpaceEp[1], trailingSpaceEp[2]);
    if (eps.length > 0) return eps;
  }
  const leadingDotDashEp = /^0*(\d{1,3})(?:\s*[-~～]\s*0*(\d{1,3}))?\s*[.\-]\s+(?!\d)/u.exec(trimmed);
  if (leadingDotDashEp?.[1]) {
    const eps = expandEpisodeRange(leadingDotDashEp[1], leadingDotDashEp[2]);
    if (eps.length > 0) return eps;
  }
  return [];
}
function extractLeadingSpaceEpisodes(raw: string): number[] {
  const trimmed = raw.trim();
  const match = /^0*(\d{1,3})(?:\s*[-~～]\s*0*(\d{1,3}))?\s+(?!\d)(?!(?:19|20)\d{2}\b)([^\s].*)$/u.exec(trimmed);
  if (!match?.[1]) return [];
  const rest = match[3] ?? "";
  // 排除常见电影/时间/规格单位词，避免在无明显集号语境下误伤片名。
  if (/^(?:year|years|年|days?|天|hours?|小时|min|mins|minutes?|分钟|sec|seconds?|秒|th|st|nd|rd|p|k|fps|bit|%|号|个|人|位|次|space|odyssey|rise)\b/i.test(rest)) {
    return [];
  }
  const hasLeadingZero = /^0\d/.test(trimmed);
  const start = Number(match[1]);
  if (!hasLeadingZero && start > 200) return [];
  return expandEpisodeRange(match[1], match[2]);
}
function stripNoise(value: string): string {
  return value.replace(/\[[^\]]*\]/g, " ").replace(/\([^)]*(?:1080|720|2160|x26[45]|web.?dl|bluray|dvdrip)[^)]*\)/gi, " ")
    .replace(/[._]+/g, " ").replace(NOISE, " ").replace(/\b(?:字幕组|压制组|内封|外挂|特效字幕)\b/gi, " ")
    .replace(/\s+/g, " ").replace(/^[\s\-–—:：]+|[\s\-–—:：]+$/g, "").trim();
}
function parseName(raw: string): ParsedName {
  const m = /tmdb[_ -]?(movie|tv)[_ :\-]?(\d+)/i.exec(raw);
  const generic = /\{tmdb-(\d+)\}|[\[{]\s*tmdbid\s*[=:\-_]\s*(\d+)\s*[\]}]|tmdb(?:id)?[：:=_\-\s](\d+)/i.exec(raw);
  const marker = m ? { type: m[1]?.toLowerCase() === "tv" ? "tv" as const : "movie" as const, id: Number(m[2]) }
    : generic ? { id: Number(generic[1] ?? generic[2] ?? generic[3]) } : undefined;
  let season: number | undefined; let eps: number[] = []; let used: RegExp | undefined;
  for (const [patternIndex, pattern] of EPISODE_PATTERNS.entries()) {
    const hit = pattern.exec(raw);
    if (!hit) continue;
    season = Number(hit[1]);
    if (patternIndex === 0 && hit[3]) {
      const extraEps = [...hit[3].matchAll(/E(\d{1,3})/gi)].map((part) => Number(part[1]));
      eps = [Number(hit[2]), ...extraEps].filter((n) => Number.isSafeInteger(n) && n >= 1 && n <= 2000);
    } else if (hit[3]) {
      eps = expandEpisodeRange(hit[2]!, hit[3]);
      if (eps.length === 0) eps = [Number(hit[2]), Number(hit[3])];
    } else {
      eps = [Number(hit[2])];
    }
    used = pattern;
    break;
  }
  if (season === undefined) {
    const ordinalSeason = /\b(\d{1,2})(?:st|nd|rd|th)\s+Season\b/i.exec(raw);
    const seasonOnly = /(?:\bSeason\s*(\d{1,2})\b|\bS(\d{1,2})\b|第\s*(\d{1,2})\s*季)/i.exec(raw);
    if (ordinalSeason?.[1]) season = Number(ordinalSeason[1]);
    else if (seasonOnly) season = Number(seasonOnly[1] ?? seasonOnly[2] ?? seasonOnly[3]);
  }
  const specialMatch = new RegExp(`${EP_BOUNDARY_PREFIX}S00E(\\d{1,3})(?:\\s*[-+&～~]E?(\\d{1,3}))?`, "i").exec(raw);
  let special = false;
  if (!used && specialMatch) {
    season = 0;
    eps = specialMatch[2] ? expandEpisodeRange(specialMatch[1]!, specialMatch[2]) : [Number(specialMatch[1])];
    special = true;
  }
  const specialCheckTarget = raw.replace(/\bSubs?\s*\([^)]*\)/gi, " ");
  const specialLabel = /(?:\b(?:specials?|ova|oad|sp)\b|特典|特別篇|特别篇|番外篇)/i.test(specialCheckTarget);
  let specialFromKeywordOnly = false;
  if (season === 0 || (!used && specialLabel)) {
    special = true;
    if (season === undefined) {
      season = 0;
      eps = [Number(/(?:OVA|OAD|SP|特典|特別篇|特别篇|番外篇)\s*0*(\d{1,3})/i.exec(specialCheckTarget)?.[1] ?? 1)];
      specialFromKeywordOnly = true;
    }
  }
  const standaloneEps = eps.length === 0 ? extractStandaloneEpisodes(raw) : [];
  const leadingSpaceEps = eps.length === 0 && standaloneEps.length === 0 ? extractLeadingSpaceEpisodes(raw) : [];
  const markerless = raw.replace(/(?:tmdb[_ -]?(?:movie|tv)[_ :\-]?\d+|\{tmdb-\d+\}|[\[{]\s*tmdbid\s*[=:\-_]\s*\d+\s*[\]}]|tmdb(?:id)?[：:=_\-\s]\d+)/ig, " ");
  const yearSource = markerless
    .replace(/(?<!\d)\d{3,4}\s*[xX×*]\s*\d{3,4}(?!\d)/g, " ")
    .replace(/[\[(【][0-9A-Fa-f]{8}[\])】]/g, " ");
  const maxValidYear = Math.max(2035, new Date().getUTCFullYear() + 2);
  const bracketYearRe = /[\[(（]\s*((?:19|20)\d{2})\s*[\])）]/g;
  let year: number | undefined;
  let bracketYearMatch: RegExpExecArray | null;
  while ((bracketYearMatch = bracketYearRe.exec(yearSource)) !== null) {
    const candidateYear = Number(bracketYearMatch[1]);
    if (candidateYear >= 1900 && candidateYear <= maxValidYear) {
      year = candidateYear;
    }
  }
  if (year === undefined) {
    const yearRe = /(?:^|[^\dA-Za-z])((?:19|20)\d{2})(?=$|[^\dA-Za-z])/g;
    let yearMatch: RegExpExecArray | null;
    while ((yearMatch = yearRe.exec(yearSource)) !== null) {
      const candidateYear = Number(yearMatch[1]);
      if (candidateYear >= 1900 && candidateYear <= maxValidYear) {
        year = candidateYear;
        break;
      }
    }
  }
  let title = markerless;
  if (used) title = title.replace(used, " ");
  title = title.replace(/\b\d{1,2}(?:st|nd|rd|th)\s+Season\b|\bSeason\s*\d{1,2}\b|\bS\d{1,2}\b|第\s*\d{1,2}\s*季/gi, " ");
  if (special) {
    title = title.replace(/(?:\b(?:specials?|ova|oad|sp)\b|特典|特別篇|特别篇|番外篇).*$/i, " ");
  }
  if (year !== undefined) title = title.replace(String(year), " ");
  title = title.replace(/\(\s*\)|\[\s*\]/g, " ");
  title = stripNoise(title);
  return { title, ...(year === undefined ? {} : { year }), ...(season === undefined ? {} : { season }), eps: [...new Set(eps)], standaloneEps: [...new Set(standaloneEps)], leadingSpaceEps: [...new Set(leadingSpaceEps)], special, ...(specialFromKeywordOnly ? { specialFromKeywordOnly: true } : {}), ...(marker ? { marker } : {}) };
}
function identity(c: MediaSearchCandidate): IdentityCandidate { return { tmdbId: c.tmdbId, mediaType: c.mediaType, title: c.title, originalTitle: c.originalTitle, year: c.year, reason: "TMDB 搜索候选" }; }
function norm(s: string): string { return s.toLocaleLowerCase().normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, ""); }
function meaningfulDirectoryTitle(name: string, parsedTitle: string): boolean {
  return parsedTitle.length > 1 && !new Set(["电影", "电视剧", "动漫", "movies", "movie", "tv", "series", "anime", "video", "videos", "library"]).has(norm(name));
}
function exactTitle(c: IdentityCandidate, q: string): boolean { const n = norm(q); return n.length >= 2 && [c.title, c.originalTitle].some((v) => norm(v) === n); }
function candidateNamespaceKey(c: Pick<IdentityCandidate, "mediaType" | "tmdbId">): string {
  return (c.mediaType === "movie" ? "movie" : "tv") + ":" + c.tmdbId;
}
function dedupeCandidates(list: readonly IdentityCandidate[]): IdentityCandidate[] { return [...new Map(list.map((c) => [candidateNamespaceKey(c), c])).values()]; }
function searchType(kind: IdentificationMediaKind, c: MediaSearchCandidate): boolean { return kind === "mixed" || (kind === "movie" ? c.mediaType === "movie" : c.mediaType === "tv"); }
function base(fileId: string, status: IdentificationStatus, reason: string, evidence: IdentityEvidence[] = [], candidates: IdentityCandidate[] = []): IdentificationResult {
  return { status, fileId, reason, evidence, candidates, episodes: [], existingMediaFiles: [], autoAcquire: false, directoryExclusive: false };
}

function checkIgnorableScanFile(file: ScanFileFactInput, ancestorDirectoryNames?: readonly string[]): string | null {
  if (file.isDirectory) return "目录由遍历上下文处理";
  if (
    /(?:^|[\\/])(?:BDMV|VIDEO_TS)(?:[\\/]|$)/i.test(file.path)
    || (ancestorDirectoryNames ?? []).some((dir) => /^(?:BDMV|VIDEO_TS)$/i.test(dir.trim()))
  ) {
    return "蓝光/DVD 原盘目录内部流文件不作为独立单文件导入";
  }
  const ext = file.name.split(".").at(-1)?.toLowerCase() ?? "";
  if (SUBTITLE_EXTENSIONS.has(ext)) return "字幕文件不是视频资源";
  if (!VIDEO_EXTENSIONS.has(ext)) return "不支持的媒体文件扩展名";
  if (/(?:sample|trailer|preview|teaser|featurette|幕前花絮|预告|預告|样片|樣片)/i.test(file.name)) return "样片或预告片不作为正片导入";
  return null;
}

export interface ReusableIdentityCandidate {
  readonly mediaType: MediaType;
  readonly tmdbId: number;
  readonly seasonNumber: number;
  readonly episodeCodes: readonly string[];
}

export type ReuseCompatibilityCheckResult =
  | { readonly action: "ignore"; readonly reason: string }
  | { readonly action: "reuse" }
  | { readonly action: "conflict"; readonly reason: string };

/** 纯本地零网络体检：判断扫描文件是否可安全直接复用库中既有身份绑定。 */
export function inspectFilenameForReuse(input: {
  file: ScanFileFactInput;
  parentDirectoryName?: string;
  ancestorDirectoryNames?: readonly string[];
  mediaKind: IdentificationMediaKind;
  candidate: ReusableIdentityCandidate;
}): ReuseCompatibilityCheckResult {
  const ignored = checkIgnorableScanFile(input.file, input.ancestorDirectoryNames);
  if (ignored) return { action: "ignore", reason: ignored };

  const { candidate } = input;
  if (input.mediaKind === "movie" && candidate.mediaType !== "movie") {
    return { action: "conflict", reason: "已有绑定为剧集，与当前电影扫描类型不一致" };
  }
  if (input.mediaKind === "tv" && candidate.mediaType === "movie") {
    return { action: "conflict", reason: "已有绑定为电影，与当前剧集扫描类型不一致" };
  }

  const fileParsed = parseName(input.file.name.replace(/\.[^.]+$/, ""));
  const fallbackParent = input.parentDirectoryName ?? input.file.path.split(/[\\/]/).filter(Boolean).at(-2) ?? "";
  const directoryNames = [...new Set([...(fallbackParent ? [fallbackParent] : []), ...(input.ancestorDirectoryNames ?? [])])];
  const directories = directoryNames.map((name) => ({ name, parsed: parseName(name) }));
  const markers = [fileParsed.marker, ...directories.map(({ parsed }) => parsed.marker)]
    .filter((value): value is NonNullable<typeof value> => value !== undefined);
  for (const marker of markers) {
    if (marker.id !== candidate.tmdbId) {
      return { action: "conflict", reason: "文件中的 TMDB 标记与已有库绑定 ID 不一致" };
    }
    if (marker.type !== undefined && ((marker.type === "movie") !== (candidate.mediaType === "movie"))) {
      return { action: "conflict", reason: "文件中的 TMDB 标记类型与已有库绑定不一致" };
    }
  }

  const directorySeason = directories.find(({ parsed }) => parsed.season !== undefined)?.parsed;
  const fileHasNumberOnly = /^\d{1,3}$/.test(fileParsed.title);
  const explicitFileEpisodes = fileParsed.eps.length > 0
    ? { season: fileParsed.season ?? directorySeason?.season, eps: fileParsed.eps }
    : fileParsed.standaloneEps.length > 0 && input.mediaKind !== "movie" && (fileParsed.season ?? directorySeason?.season) !== undefined
      ? { season: fileParsed.season ?? directorySeason?.season, eps: fileParsed.standaloneEps }
      : fileParsed.leadingSpaceEps.length > 0 && input.mediaKind !== "movie" && (fileParsed.season ?? directorySeason?.season) !== undefined
        ? { season: fileParsed.season ?? directorySeason?.season, eps: fileParsed.leadingSpaceEps }
        : fileHasNumberOnly && input.mediaKind !== "movie" && directorySeason?.season !== undefined
          ? { season: directorySeason.season, eps: [Number(fileParsed.title)] }
          : null;

  if (candidate.mediaType === "movie") {
    if (explicitFileEpisodes && explicitFileEpisodes.eps.length > 0) {
      return { action: "conflict", reason: "已有绑定为电影，但文件名含剧集季集号" };
    }
    return { action: "reuse" };
  }

  if (explicitFileEpisodes && explicitFileEpisodes.season !== undefined && explicitFileEpisodes.eps.length > 0) {
    const parsedCodes = [...new Set(explicitFileEpisodes.eps.map((epNo) => episodeCode(explicitFileEpisodes.season!, epNo)))].sort();
    const boundCodes = [...new Set(candidate.episodeCodes)].sort();
    if (JSON.stringify(parsedCodes) !== JSON.stringify(boundCodes)) {
      return { action: "conflict", reason: "文件名解析季集号与已有库绑定集号不一致" };
    }
  }

  return { action: "reuse" };
}

export async function identifyScanFile(input: IdentifyScanFileInput, deps: IdentifyScanFileDependencies): Promise<IdentificationResult> {
  const f = input.file;
  const ignored = checkIgnorableScanFile(f, input.ancestorDirectoryNames);
  if (ignored) return base(f.fileId, "ignored", ignored);

  const fileParsed = parseName(f.name.replace(/\.[^.]+$/, ""));
  const fallbackParent = input.parentDirectoryName ?? f.path.split(/[\\/]/).filter(Boolean).at(-2) ?? "";
  const directoryNames = [...new Set([...(fallbackParent ? [fallbackParent] : []), ...(input.ancestorDirectoryNames ?? [])])];
  const directories = directoryNames.map((name) => ({ name, parsed: parseName(name) }));
  const usefulDirectories = directories.filter(({ name, parsed }) => meaningfulDirectoryTitle(name, parsed.title));
  const fileHasNumberOnly = /^\d{1,3}$/.test(fileParsed.title);
  const hasFileTitle = fileParsed.title.length > 1 && !fileHasNumberOnly;
  const titleDirectory = usefulDirectories[0];
  const directorySeason = directories.find(({ parsed }) => parsed.season !== undefined)?.parsed;
  const fileEpisodeEvidence = fileParsed.eps.length > 0;
  let usedLeadingSpaceEps = false;
  let ep: ParsedName = fileEpisodeEvidence ? fileParsed : directorySeason ?? fileParsed;
  if (!fileEpisodeEvidence && input.mediaKind !== "movie") {
    const resolvedSeason = fileParsed.season ?? directorySeason?.season;
    if (fileParsed.standaloneEps.length > 0 && resolvedSeason !== undefined) {
      ep = { ...fileParsed, season: resolvedSeason, eps: fileParsed.standaloneEps };
    } else if (fileParsed.leadingSpaceEps.length > 0 && resolvedSeason !== undefined) {
      ep = { ...fileParsed, season: resolvedSeason, eps: fileParsed.leadingSpaceEps };
      usedLeadingSpaceEps = true;
    } else if (fileHasNumberOnly && directorySeason?.season !== undefined) {
      ep = { ...directorySeason, eps: [Number(fileParsed.title)] };
    }
  }
  const titleQuery = usedLeadingSpaceEps && titleDirectory
    ? titleDirectory.parsed.title
    : hasFileTitle ? fileParsed.title : titleDirectory?.parsed.title ?? "";
  const titleEvidence = [...new Set([...(hasFileTitle && !usedLeadingSpaceEps ? [fileParsed.title] : []), ...(titleDirectory ? [titleDirectory.parsed.title] : [])])];
  const years = [fileParsed.year, ...directories.map(({ parsed }) => parsed.year)].filter((value): value is number => value !== undefined);
  const year = fileParsed.year ?? directories.find(({ parsed }) => parsed.year !== undefined)?.parsed.year;
  const evidence: IdentityEvidence[] = [];
  if (fileParsed.title.length > 1) evidence.push({ kind: "filename_title", value: fileParsed.title, source: "filename" });
  for (const { parsed } of usefulDirectories) {
    if (parsed.title !== fileParsed.title) evidence.push({ kind: "directory_title", value: parsed.title, source: "directory" });
  }
  for (const [index, currentYear] of years.entries()) evidence.push({ kind: "year", value: String(currentYear), source: index === 0 && fileParsed.year !== undefined ? "filename" : "directory" });
  if (ep.eps.length && ep.season !== undefined) evidence.push({ kind: ep.special ? "special" : "episode_code", value: "S" + String(ep.season).padStart(2, "0") + "E" + ep.eps.map((n) => String(n).padStart(2, "0")).join("+E"), source: fileParsed.eps.length || fileParsed.standaloneEps.length || usedLeadingSpaceEps ? "filename" : "directory" });
  const markers = [fileParsed.marker, ...directories.map(({ parsed }) => parsed.marker)].filter((value): value is NonNullable<typeof value> => value !== undefined);
  const marker = markers[0];
  for (const [index, current] of markers.entries()) evidence.push({ kind: "tmdb_marker", value: (current.type ?? "generic") + ":" + current.id, source: index === 0 && current === fileParsed.marker ? "filename" : "directory" });
  if (markers.some((current) => current.id !== marker?.id || (current.type !== undefined && marker.type !== undefined && current.type !== marker.type))) return base(f.fileId, "pending", "文件名与祖先目录中的 TMDB 标记冲突", evidence);
  if (marker?.type && input.mediaKind !== "mixed" && ((input.mediaKind === "movie") !== (marker.type === "movie"))) return base(f.fileId, "pending", "TMDB 标记类型与扫描媒体类型冲突", evidence);
  const uniqueYears = [...new Set(years)];
  const yearsWithinTolerance = uniqueYears.length <= 1
    || (Boolean(marker) && Math.max(...uniqueYears) - Math.min(...uniqueYears) <= 1);
  if (!yearsWithinTolerance) return base(f.fileId, "pending", "文件名与祖先目录年份冲突", evidence);
  if (!titleQuery || (/^\d+$/.test(titleQuery) && !(input.mediaKind === "movie" && year !== undefined && /^(?:19|20)\d{2}$/.test(titleQuery)))) return base(f.fileId, "pending", "文件名缺少可用于唯一识别的作品标题", evidence);
  const isInMovieDirectoryContext = input.mediaKind === "movie"
    || directoryNames.some((dirName) => MOVIE_DIR_NAMES.has(norm(dirName)));
  const canExemptMovieSpecial = isInMovieDirectoryContext
    && Boolean(marker)
    && directorySeason?.season === undefined
    && (ep.specialFromKeywordOnly === true || ep.season === 0);
  if ((input.mediaKind === "movie" && ((ep.eps.length > 0 && !canExemptMovieSpecial) || directorySeason?.season !== undefined)) || (input.mediaKind === "tv" && !ep.eps.length)) {
    return base(f.fileId, "pending", input.mediaKind === "movie" ? "扫描类型为电影，但文件或祖先目录含剧集季集证据" : "剧集文件缺少明确季集号", evidence);
  }
  if (input.existingMediaTitle && input.existingTmdbId !== undefined && input.existingMediaTitle.tmdbId !== input.existingTmdbId) return base(f.fileId, "pending", "已有 TMDB 标记与关联作品 ID 不一致", evidence);

  let candidates: IdentityCandidate[];
  let verifiedMarkerCandidate: IdentityCandidate | undefined;
  const kindsForMarker = (): Array<"movie" | "tv"> => {
    if (marker?.type) return [marker.type];
    if (canExemptMovieSpecial) return input.mediaKind === "movie" ? ["movie"] : ["movie", "tv"];
    if (input.mediaKind === "movie") return ["movie"];
    if (input.mediaKind === "tv") return ["tv"];
    return ep.eps.length > 0 || directorySeason?.season !== undefined ? ["tv", "movie"] : ["movie", "tv"];
  };
  try {
    if (input.existingTmdbId !== undefined && !input.existingMediaTitle && (input.mediaKind !== "mixed" || marker?.type !== undefined)) {
      const d = await deps.tmdb.getTitle(input.existingTmdbId, marker?.type ?? (input.mediaKind === "tv" ? "tv" : "movie"));
      candidates = [{ tmdbId: d.id, mediaType: d.mediaType, title: d.title, originalTitle: d.originalTitle, year: d.year, reason: "TMDB 详情校验" }];
      if (d.id !== input.existingTmdbId) return base(f.fileId, "pending", "TMDB 详情 ID 与已有标记不一致", evidence, candidates);
    } else {
      candidates = [];
      // 路径或文件名中带有明确 TMDB 标记时，先按 ID 直查详情，避免简称/压制标签导致搜索漏掉正确作品。
      if (marker) {
        for (const kind of kindsForMarker()) {
          try {
            const d = await deps.tmdb.getTitle(marker.id, kind);
            if (d.id === marker.id) {
              verifiedMarkerCandidate = { tmdbId: d.id, mediaType: kind, title: d.title, originalTitle: d.originalTitle, year: d.year, reason: "TMDB 标记直查" };
              candidates.push(verifiedMarkerCandidate);
              break;
            }
          } catch { /* 直查失败时继续按名称搜索 */ }
        }
      }
      const searchKinds = (query: string) => deps.tmdb.search(query, input.mediaKind).then((list) => list.filter((c) => input.mediaKind === "mixed" || (input.mediaKind === "movie" ? c.mediaType === "movie" : c.mediaType !== "movie")));
      try {
        candidates = dedupeCandidates([...candidates, ...(await searchKinds(titleQuery))]);
      } catch (searchError) {
        if (!verifiedMarkerCandidate) throw searchError;
      }
      const directoryTitle = titleDirectory?.parsed.title;
      if (directoryTitle && norm(directoryTitle) !== norm(titleQuery)) {
        try { candidates = dedupeCandidates([...candidates, ...(await searchKinds(directoryTitle))]); } catch { /* 目录标题搜索失败不影响主搜索结果 */ }
      }
    }
  } catch { return base(f.fileId, "pending", "TMDB 元数据暂不可用，保留文件待确认", evidence); }
  if (input.existingTmdbId !== undefined && markers.some((current) => current.id !== input.existingTmdbId)) return base(f.fileId, "pending", "文件名 TMDB 标记与已有作品 ID 不一致", evidence, candidates);
  if (markers.some((current) => !candidates.some((c) => c.tmdbId === current.id && (current.type === undefined || (current.type === "movie" ? c.mediaType === "movie" : c.mediaType !== "movie"))))) return base(f.fileId, "pending", "文件中的 TMDB 标记与真实 TMDB 搜索结果不一致", evidence, candidates);
  if (
    verifiedMarkerCandidate
    && hasFileTitle
    && !usedLeadingSpaceEps
    && !directoryMatchesCandidate(usefulDirectories.map((entry) => entry.parsed.title), verifiedMarkerCandidate)
    && hasConflictingFileTitleAgainstMarker(fileParsed.title, verifiedMarkerCandidate, candidates)
  ) {
    return base(f.fileId, "pending", "文件中的 TMDB 标记与真实 TMDB 搜索结果不一致", evidence, candidates);
  }
  const yearOk = (c: IdentityCandidate): boolean => {
    if (year === undefined) return true;
    if (c.year === year) return true;
    return Boolean(marker && c.tmdbId === marker.id && years.every((y) => Math.abs(c.year - y) <= 1));
  };
  const pickByTiers = (): IdentityCandidate[] => {
    // 1) 明确 TMDB 标记且在候选中唯一命中；2) 目录标题 + 年份；3) 文件名标题 + 年份；4) 任一标题证据 + 年份
    if (marker) {
      const byMarker = candidates.filter((c) => c.tmdbId === marker.id && yearOk(c));
      if (byMarker.length === 1) return byMarker;
    }
    const tiers: string[][] = [
      ...(titleDirectory ? [[titleDirectory.parsed.title]] : []),
      ...(hasFileTitle && !usedLeadingSpaceEps ? [[fileParsed.title]] : []),
      titleEvidence,
    ];
    for (const names of tiers) {
      const hit = candidates.filter((c) => names.some((name) => exactTitle(c, name)) && yearOk(c));
      if (hit.length === 1) return hit;
    }
    return [];
  };
  let matches = pickByTiers();
  if (input.existingTmdbId !== undefined) matches = matches.filter((c) => c.tmdbId === input.existingTmdbId);
  let aiConfirmed = false;
  if (matches.length !== 1 && deps.suggester) {
    try {
      const suggestion = await deps.suggester({
        filename: f.name, path: f.path, directoryName: directoryNames[0] ?? "", ancestorDirectoryNames: directoryNames,
        ...(input.siblingVideoFilenames?.length ? { siblingVideoFilenames: input.siblingVideoFilenames.slice(0, 20) } : {}),
        mediaKind: input.mediaKind, ...(year === undefined ? {} : { year }), candidates,
      });
      if (suggestion && (suggestion.title.trim() || suggestion.tmdbId !== undefined)) {
        evidence.push({ kind: "ai_suggestion", value: suggestion.title.trim() || String(suggestion.tmdbId), source: "ai" });
        const aiSearched = suggestion.title.trim()
          ? (await deps.tmdb.search(suggestion.title, input.mediaKind)).filter((c) => input.mediaKind === "mixed" || (input.mediaKind === "movie" ? c.mediaType === "movie" : c.mediaType !== "movie"))
          : [];
        let aiVerified: IdentityCandidate | undefined;
        if (suggestion.tmdbId !== undefined && Number.isSafeInteger(suggestion.tmdbId) && suggestion.tmdbId > 0) {
          const aiKinds: Array<"movie" | "tv"> = suggestion.mediaType === "movie" ? ["movie"] : suggestion.mediaType === "tv" || suggestion.mediaType === "anime" ? ["tv"]
            : input.mediaKind === "movie" ? ["movie"] : input.mediaKind === "tv" ? ["tv"] : ["tv", "movie"];
          for (const kind of aiKinds) {
            try {
              const d = await deps.tmdb.getTitle(suggestion.tmdbId, kind);
              if (d.id === suggestion.tmdbId) { aiVerified = { tmdbId: d.id, mediaType: kind, title: d.title, originalTitle: d.originalTitle, year: d.year, reason: "AI 建议并经 TMDB 详情核实" }; break; }
            } catch { /* AI 给出的 ID 无法核实则忽略 */ }
          }
        }
        // AI 推荐排在候选最前，方便人工确认时直接选择。
        candidates = dedupeCandidates([...(aiVerified ? [aiVerified] : []), ...aiSearched, ...candidates]);
        const aiYear = suggestion.year ?? year;
        if (aiYear !== undefined && (year === undefined || year === aiYear)) {
          const aiMatches = candidates.filter((c) => c.year === aiYear && ((aiVerified && c.tmdbId === aiVerified.tmdbId) || (suggestion.title.trim() && exactTitle(c, suggestion.title))));
          const unique = [...new Map(aiMatches.map((c) => [candidateNamespaceKey(c), c])).values()];
          if (unique.length === 1 && (input.existingTmdbId === undefined || unique[0]!.tmdbId === input.existingTmdbId)) {
            matches = unique;
            aiConfirmed = true;
            evidence.push({ kind: "ai_confirmed", value: unique[0]!.mediaType + ":" + unique[0]!.tmdbId, source: "ai" });
          }
        }
      }
    } catch { /* AI or TMDB errors cannot raise confidence. */ }
  }
  if (matches.length !== 1) return base(f.fileId, "pending", matches.length > 1 ? "存在多个可匹配作品" : year === undefined ? "同名作品缺少年份，无法唯一判断" : "没有与名称和年份一致的 TMDB 作品", evidence, candidates);
  const c = matches[0]!;
  if (input.existingMediaTitle && input.existingMediaTitle.tmdbId !== c.tmdbId) return base(f.fileId, "pending", "识别结果与已有作品 ID 不一致", evidence, candidates);
  let d: IdentificationTitleDetails;
  try { d = await deps.tmdb.getTitle(c.tmdbId, c.mediaType === "movie" ? "movie" : "tv"); }
  catch { return base(f.fileId, "pending", "无法读取 TMDB 详情，保留文件待确认", evidence, candidates); }
  const markerMatched = Boolean(marker && d.id === marker.id);
  const detailsYearOk = year === undefined
    || d.year === year
    || (markerMatched && years.every((y) => Math.abs(d.year - y) <= 1));
  if (d.id !== c.tmdbId || d.year < 1800 || d.year !== c.year || !detailsYearOk || !(aiConfirmed || markerMatched || titleEvidence.some((name) => exactTitle(c, name)))) return base(f.fileId, "pending", "TMDB 详情未能验证名称、ID 与年份", evidence, candidates);
  if (markerMatched && years.some((y) => y !== d.year)) {
    evidence.push({ kind: "year_tolerance", value: `年份容差匹配（文件/目录:${uniqueYears.join("/")}，TMDB:${d.year}）`, source: "metadata" });
  }
  evidence.push({ kind: "tmdb_match", value: d.mediaType + ":" + d.id + ":" + d.year, source: "metadata" });
  const type = d.mediaType === "movie" ? "movie" : classifyMediaType({ baseType: "tv", genreIds: d.genreIds, originCountries: d.originCountries });
  const exemptMovieSpecialOnMarkedMovie = type === "movie"
    && canExemptMovieSpecial
    && markerMatched;
  if (type === "movie" && ep.eps.length && !exemptMovieSpecialOnMarkedMovie) return base(f.fileId, "pending", "TMDB 识别为电影，但文件或祖先目录提供了剧集季集证据", evidence, candidates);
  if (exemptMovieSpecialOnMarkedMovie) {
    evidence.push({ kind: "movie_special_exempt", value: "电影目录下带明确 TMDB 标记，已豁免 OVA/SP/S00 标识", source: "metadata" });
  }
  if (input.existingMediaTitle && (input.existingMediaTitle.tmdbId !== d.id || input.existingMediaTitle.type !== type)) return base(f.fileId, "pending", "识别结果与已有作品的 TMDB ID 或媒体类型不一致", evidence, candidates);
  const titleId = (type === "movie" ? "tmdb_movie_" : "tmdb_tv_") + d.id;
  const title: MediaTitle = { id: titleId, tmdbId: d.id, type, title: d.title, originalTitle: d.originalTitle || d.title, year: d.year,
    aliases: [...new Set([d.title, d.originalTitle].filter(Boolean))], originCountries: d.originCountries,
    ...(d.releaseDate === undefined ? {} : { releaseDate: d.releaseDate }), posterPath: d.posterPath, backdropPath: d.backdropPath, overview: d.overview };
  if (type === "movie") {
    const season = movieAnchorSeason({ titleId, qualityPreference: input.qualityPreference ?? "", storageDirectoryId: f.parentDirectoryId });
    const episodes = createEpisodeStates({ trackedSeasonId: season.id, seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1 });
    return confirmed(f, title, season, episodes, [1], evidence, candidates);
  }
  let aiEpisodeTried = false;
  let loadedGroups: LoadedEpisodeGroup[] | undefined;
  const ensureEpisodeGroups = async (): Promise<LoadedEpisodeGroup[]> => {
    if (!loadedGroups) loadedGroups = await loadEpisodeGroupsSafely(deps.tmdb, d.id);
    return loadedGroups;
  };
  const showTitleHints = [d.title, d.originalTitle, ...usefulDirectories.map((entry) => entry.parsed.title)];
  const episodeTitleHint = extractEpisodeTitleHint(f.name.replace(/\.[^.]+$/, ""), showTitleHints);
  const tryAiEpisodeResolution = async (parsedHint?: string): Promise<boolean> => {
    if (aiEpisodeTried || !deps.suggester) return false;
    aiEpisodeTried = true;
    try {
      const groups = await ensureEpisodeGroups();
      const candidateSeasonsSummary = await buildCandidateSeasonsSummary({
        tmdb: deps.tmdb,
        details: d,
        focusSeason: ep.season,
        episodeGroups: groups,
      });
      const epSuggestion = await deps.suggester({
        filename: f.name,
        path: f.path,
        directoryName: directoryNames[0] ?? "",
        ancestorDirectoryNames: directoryNames,
        ...(input.siblingVideoFilenames?.length ? { siblingVideoFilenames: input.siblingVideoFilenames.slice(0, 20) } : {}),
        ...(candidateSeasonsSummary.length > 0 ? { candidateSeasonsSummary } : {}),
        ...(parsedHint ? { parsedEpisodeHint: parsedHint } : {}),
        mediaKind: input.mediaKind,
        year: d.year,
        candidates: [{ tmdbId: d.id, mediaType: type, title: d.title, originalTitle: d.originalTitle, year: d.year, reason: "已匹配作品" }],
      });
      if (
        epSuggestion?.seasonNumber !== undefined
        && Number.isInteger(epSuggestion.seasonNumber)
        && epSuggestion.seasonNumber >= 0
        && epSuggestion.episodeNumbers
        && epSuggestion.episodeNumbers.length > 0
      ) {
        const nextSeason = epSuggestion.seasonNumber;
        const nextEps = [...new Set(epSuggestion.episodeNumbers)].filter((n) => Number.isInteger(n) && n >= 1);
        if (nextEps.length > 0) {
          ep = { ...ep, season: nextSeason, eps: nextEps };
          evidence.push({
            kind: "ai_episode_hint",
            value: `S${String(nextSeason).padStart(2, "0")}E${nextEps.map((n) => String(n).padStart(2, "0")).join("+E")}`,
            source: "ai",
          });
          return true;
        }
      }
    } catch { /* AI 季集解析失败时保持 pending 等待人工确认 */ }
    return false;
  };

  if (ep.season === undefined || ep.eps.length === 0) {
    if (episodeTitleHint) {
      const titleHit = await resolveEpisodeViaTitleMatch({
        tmdb: deps.tmdb,
        tmdbId: d.id,
        seasons: d.seasons,
        episodeTitleHint,
        ...(ep.season === undefined ? {} : { preferredSeason: ep.season }),
      });
      if (titleHit) {
        ep = { ...ep, season: titleHit.seasonNumber, eps: [titleHit.episodeNumber] };
        evidence.push({
          kind: "episode_title_matched",
          value: `单集标题匹配:${titleHit.title}->${episodeCode(titleHit.seasonNumber, titleHit.episodeNumber)}`,
          source: "metadata",
        });
      }
    }
    if (ep.season === undefined || ep.eps.length === 0) {
      await tryAiEpisodeResolution();
    }
  }
  if (ep.season === undefined || ep.eps.length === 0) return base(f.fileId, "pending", "剧集季号或集号无法解析", evidence, candidates);

  const nowDate = (input.now ?? new Date()).toISOString().slice(0, 10);
  const discSplitHint = DISC_SPLIT_HINT_RE.test(f.name);
  const resolveSeasonState = async (
    seasonNo: number,
    eps: number[],
    overrideMetadata?: Array<{ episodeNumber: number; airDate: string | null; title: string }>,
    overrideTotal?: number,
  ) => {
    const seasonInfo = d.seasons.find((s) => s.seasonNumber === seasonNo);
    let metadata: Array<{ episodeNumber: number; airDate: string | null; title: string }> = overrideMetadata ?? [];
    if (!overrideMetadata) {
      try { metadata = await deps.tmdb.getSeason(d.id, seasonNo); } catch { /* use the season episode count */ }
    }
    const listedCount = overrideTotal ?? seasonInfo?.episodeCount ?? 0;
    const metadataNumbers = metadata.map((item) => item.episodeNumber);
    const metadataRangeIsVerifiable = metadataNumbers.length > 0
      && metadataNumbers.every((number, index) => Number.isInteger(number) && number > 0 && number === index + 1);
    const metadataCount = metadataRangeIsVerifiable ? metadataNumbers.length : 0;
    const total = listedCount > 0 ? listedCount : metadataCount;
    return { seasonInfo, metadata, total };
  };

  let activeSeasonNo = ep.season;
  let activeEps = ep.eps;
  let overrideMetadata: Array<{ episodeNumber: number; airDate: string | null; title: string }> | undefined;
  let overrideTotal: number | undefined;
  let state = await resolveSeasonState(activeSeasonNo, activeEps);
  let seasonMissing = !state.seasonInfo && activeSeasonNo !== 0;
  let outOfRange = !seasonMissing && state.total >= 1 && activeEps.some((n) => !Number.isInteger(n) || n < 1 || n > state.total);
  const allowExtendedTail = (): boolean =>
    !seasonMissing
    && activeSeasonNo > 0
    && state.total >= 1
    && activeEps.every((n) => Number.isInteger(n) && n >= 1 && n <= state.total + MAX_EXTENDED_EPISODE_OVERFLOW)
    && activeEps.some((n) => n > state.total)
    && (markerMatched || discSplitHint);

  if (seasonMissing || outOfRange) {
    const origCode = `S${String(activeSeasonNo).padStart(2, "0")}E${activeEps.map((n) => String(n).padStart(2, "0")).join("+E")}`;
    // 步骤 A：优先通过 TMDB 剧集组（按季/播出/DVD/绝对顺序）映射
    const groups = await ensureEpisodeGroups();
    const groupHit = resolveEpisodeViaEpisodeGroups({
      groups,
      targetSeason: activeSeasonNo,
      targetEps: activeEps,
      seasons: d.seasons,
    });
    if (groupHit) {
      activeSeasonNo = groupHit.seasonNumber;
      activeEps = groupHit.episodeNumbers;
      overrideMetadata = groupHit.useDefaultSeason ? undefined : groupHit.metadata;
      overrideTotal = groupHit.useDefaultSeason ? undefined : groupHit.totalEpisodes;
      state = await resolveSeasonState(activeSeasonNo, activeEps, overrideMetadata, overrideTotal);
      seasonMissing = !state.seasonInfo && overrideTotal === undefined && activeSeasonNo !== 0;
      outOfRange = !seasonMissing && state.total >= 1 && activeEps.some((n) => !Number.isInteger(n) || n < 1 || n > state.total);
      const mappedCode = `S${String(activeSeasonNo).padStart(2, "0")}E${activeEps.map((n) => String(n).padStart(2, "0")).join("+E")}`;
      evidence.push({
        kind: "episode_group_mapped",
        value: `剧集组:${groupHit.groupName} ${origCode}->${mappedCode}`,
        source: "metadata",
      });
    } else if (
      markerMatched
      && !allowExtendedTail()
      && !discSplitHint
      && activeSeasonNo === 1
      && directorySeason?.season !== 1
      && activeEps.every((n) => Number.isInteger(n) && n >= 1)
    ) {
      const cumHit = mapAbsoluteBySeasonCounts(d.seasons, activeEps);
      if (cumHit) {
        activeSeasonNo = cumHit.seasonNumber;
        activeEps = cumHit.episodeNumbers;
        state = await resolveSeasonState(activeSeasonNo, activeEps);
        seasonMissing = !state.seasonInfo && activeSeasonNo !== 0;
        outOfRange = !seasonMissing && state.total >= 1 && activeEps.some((n) => !Number.isInteger(n) || n < 1 || n > state.total);
        const mappedCode = `S${String(activeSeasonNo).padStart(2, "0")}E${activeEps.map((n) => String(n).padStart(2, "0")).join("+E")}`;
        evidence.push({
          kind: "episode_group_mapped",
          value: `跨季连续集换算:${origCode}->${mappedCode}`,
          source: "metadata",
        });
      }
    }

    // 步骤 B：单集标题精确匹配 TMDB 各季集名（仅限单集）
    if ((seasonMissing || outOfRange) && activeEps.length === 1 && episodeTitleHint) {
      const titleHit = await resolveEpisodeViaTitleMatch({
        tmdb: deps.tmdb,
        tmdbId: d.id,
        seasons: d.seasons,
        episodeTitleHint,
      });
      if (titleHit) {
        activeSeasonNo = titleHit.seasonNumber;
        activeEps = [titleHit.episodeNumber];
        overrideMetadata = undefined;
        overrideTotal = undefined;
        state = await resolveSeasonState(activeSeasonNo, activeEps);
        seasonMissing = !state.seasonInfo && activeSeasonNo !== 0;
        outOfRange = !seasonMissing && state.total >= 1 && activeEps.some((n) => !Number.isInteger(n) || n < 1 || n > state.total);
        evidence.push({
          kind: "episode_title_matched",
          value: `单集标题匹配:${titleHit.title}->${episodeCode(activeSeasonNo, activeEps[0]!)}`,
          source: "metadata",
        });
      }
    }

    // 步骤 C：若仍无法映射且不符合安全尾部扩展条件，则交由带上下文的 AI 连续集识别并回源 TMDB 核实
    if ((seasonMissing || outOfRange) && !allowExtendedTail() && !aiEpisodeTried && deps.suggester) {
      const prevSeason = activeSeasonNo;
      const prevEps = activeEps;
      const aiUpdated = await tryAiEpisodeResolution(origCode);
      if (aiUpdated && (ep.season !== prevSeason || JSON.stringify(ep.eps) !== JSON.stringify(prevEps))) {
        activeSeasonNo = ep.season!;
        activeEps = ep.eps;
        overrideMetadata = undefined;
        overrideTotal = undefined;
        state = await resolveSeasonState(activeSeasonNo, activeEps);
        seasonMissing = !state.seasonInfo && activeSeasonNo !== 0;
        outOfRange = !seasonMissing && state.total >= 1 && activeEps.some((n) => !Number.isInteger(n) || n < 1 || n > state.total);
      }
    }
  }

  if (seasonMissing) return base(f.fileId, "pending", "TMDB 未列出该季", evidence, candidates);
  if (state.total < 1) return base(f.fileId, "pending", "TMDB 未提供可验证的季集范围", evidence, candidates);

  let effectiveTotal = state.total;
  let customReason: string | undefined;
  if (outOfRange) {
    if (allowExtendedTail()) {
      effectiveTotal = Math.max(state.total, ...activeEps);
      const extendedNote = `超出 TMDB 默认收录集数（TMDB 收录至第 ${state.total} 集），已按实际集号扩展归档`;
      evidence.push({ kind: "extended_episode_range", value: extendedNote, source: "metadata" });
      customReason = extendedNote;
    } else {
      return base(f.fileId, "pending", "集号超出 TMDB 季集范围", evidence, candidates);
    }
  }
  const seasonId = titleId + "_s" + activeSeasonNo;
  const aired = state.metadata.filter((x) => !x.airDate || x.airDate <= nowDate).map((x) => x.episodeNumber);
  const baseLatestAired = state.metadata.length ? Math.max(0, ...aired) : state.total;
  const latestAiredEpisode = effectiveTotal > state.total && baseLatestAired >= state.total
    ? effectiveTotal
    : baseLatestAired;
  const season: TrackedSeason = { id: seasonId, mediaTitleId: titleId, seasonNumber: activeSeasonNo, status: "active", qualityPreference: input.qualityPreference ?? "",
    storageDirectoryId: f.parentDirectoryId, totalEpisodes: effectiveTotal, latestAiredEpisode,
    latestAiredSource: state.metadata.length ? "metadata" : "unknown", autoAcquire: false };
  const episodes = createEpisodeStates({ trackedSeasonId: seasonId, seasonNumber: activeSeasonNo, totalEpisodes: effectiveTotal, latestAiredEpisode: season.latestAiredEpisode })
    .map((epState) => { const no = Number(epState.episodeCode.match(/E(\d+)$/)?.[1]); const m = state.metadata.find((x) => x.episodeNumber === no); return m ? { ...epState, airDate: m.airDate, title: m.title || epState.title } : epState; });
  return confirmed(f, title, season, episodes, activeEps, evidence, candidates, customReason);
}
function confirmed(f: ScanFileFactInput, title: MediaTitle, season: TrackedSeason, episodes: EpisodeState[], numbers: number[], evidence: IdentityEvidence[], candidates: IdentityCandidate[], reason = "作品名称、年份与 TMDB 详情唯一匹配"): IdentificationResult {
  return { status: "confirmed", fileId: f.fileId, reason, evidence, candidates, title, season, episodes,
    existingMediaFiles: numbers.map((n) => ({ fileId: f.fileId, parentDirectoryId: f.parentDirectoryId, episodeCode: episodeCode(season.seasonNumber, n), sizeBytes: f.sizeBytes, quality: null })),
    autoAcquire: false, directoryExclusive: false };
}

interface LoadedEpisodeGroup {
  summary: IdentificationEpisodeGroupSummary;
  detail: IdentificationEpisodeGroupDetail;
}

const EPISODE_GROUP_TYPE_PRIORITY: Record<number, number> = {
  6: 1, // 制作顺序
  1: 2, // 原始播出
  7: 3, // 电视播出
  3: 4, // DVD 顺序
  4: 5, // 数字发行
  5: 6, // 篇章
  2: 7, // 绝对集数
};

function directoryMatchesCandidate(directoryTitles: readonly string[], candidate: IdentityCandidate): boolean {
  const targetNorms = [candidate.title, candidate.originalTitle].map(norm).filter((value) => value.length >= 2);
  return directoryTitles.some((dirTitle) => {
    const dirNorm = norm(dirTitle);
    if (dirNorm.length < 2) return false;
    return targetNorms.some((t) => dirNorm === t || (dirNorm.length >= 3 && t.includes(dirNorm)) || (t.length >= 3 && dirNorm.includes(t)));
  });
}

function hasConflictingFileTitleAgainstMarker(
  fileTitle: string,
  markerCandidate: IdentityCandidate,
  candidates: readonly IdentityCandidate[],
): boolean {
  const fileNorm = norm(fileTitle);
  if (fileNorm.length < 2) return false;
  const markerNorms = [markerCandidate.title, markerCandidate.originalTitle].map(norm).filter((value) => value.length >= 2);
  if (markerNorms.some((t) => fileNorm === t || fileNorm.includes(t) || t.includes(fileNorm))) return false;
  const fileTokens = new Set(fileTitle.toLocaleLowerCase().split(/[\s\-:：·]+/).filter((token) => token.length >= 2));
  const markerTokens = new Set(
    `${markerCandidate.title} ${markerCandidate.originalTitle}`.toLocaleLowerCase().split(/[\s\-:：·]+/).filter((token) => token.length >= 2),
  );
  for (const token of fileTokens) {
    if (markerTokens.has(token)) return false;
  }
  return candidates.some((c) => c.tmdbId !== markerCandidate.tmdbId && exactTitle(c, fileTitle));
}

async function loadEpisodeGroupsSafely(tmdb: IdentificationTmdbPort, tmdbId: number): Promise<LoadedEpisodeGroup[]> {
  if (!tmdb.getTvEpisodeGroups || !tmdb.getTvEpisodeGroupDetail) return [];
  let summaries: IdentificationEpisodeGroupSummary[];
  try {
    summaries = await tmdb.getTvEpisodeGroups(tmdbId);
  } catch {
    return [];
  }
  if (!Array.isArray(summaries) || summaries.length === 0) return [];
  const ranked = [...summaries]
    .sort((left, right) => {
      const leftRank = EPISODE_GROUP_TYPE_PRIORITY[left.type ?? 0] ?? 99;
      const rightRank = EPISODE_GROUP_TYPE_PRIORITY[right.type ?? 0] ?? 99;
      if (leftRank !== rightRank) return leftRank - rightRank;
      return (right.groupCount ?? 0) - (left.groupCount ?? 0);
    })
    .slice(0, MAX_EPISODE_GROUP_FETCHES);
  const loaded: LoadedEpisodeGroup[] = [];
  for (const summary of ranked) {
    try {
      const detail = await tmdb.getTvEpisodeGroupDetail(summary.id);
      if (detail && detail.groups.length > 0) loaded.push({ summary, detail });
    } catch { /* 单个剧集组详情异常不影响其它组 */ }
  }
  return loaded;
}

function seasonGroupMatchesNumber(name: string, seasonNumber: number): boolean {
  const trimmed = name.trim();
  return new RegExp(`^season\\s*0*${seasonNumber}$`, "i").test(trimmed)
    || new RegExp(`^第\\s*0*${seasonNumber}\\s*(?:季|期)$`).test(trimmed)
    || new RegExp(`^S0*${seasonNumber}$`, "i").test(trimmed)
    || new RegExp(`^part\\s*0*${seasonNumber}$`, "i").test(trimmed);
}

function isSpecialSubgroupName(name: string): boolean {
  return /^(?:specials?|ova|oad|extra|bonus|特典|特别篇|特別篇|番外)/i.test(name.trim());
}

function sortedGroupEpisodes(episodes: readonly IdentificationEpisodeGroupEpisode[]): IdentificationEpisodeGroupEpisode[] {
  return [...episodes].sort((left, right) => (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER));
}

function resolveEpisodeViaEpisodeGroups(input: {
  groups: readonly LoadedEpisodeGroup[];
  targetSeason: number;
  targetEps: readonly number[];
  seasons: readonly { seasonNumber: number; episodeCount: number }[];
}): {
  groupName: string;
  seasonNumber: number;
  episodeNumbers: number[];
  useDefaultSeason: boolean;
  totalEpisodes: number;
  metadata: Array<{ episodeNumber: number; airDate: string | null; title: string }>;
} | null {
  const { groups, targetSeason, targetEps } = input;
  if (groups.length === 0 || targetEps.some((n) => !Number.isInteger(n) || n < 1)) return null;

  // 1) 按季/播出/DVD 分组定位
  for (const { summary, detail } of groups) {
    const groupType = detail.type ?? summary.type ?? 0;
    if (groupType === 2) continue;
    const groupName = detail.name ?? summary.name ?? `group-${summary.id}`;
    const orderedGroups = [...detail.groups].sort((left, right) => (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER));
    let matchedGroup = orderedGroups.find((group) => seasonGroupMatchesNumber(group.name, targetSeason));
    if (!matchedGroup && targetSeason >= 1) {
      const regularGroups = orderedGroups.filter((group) => !isSpecialSubgroupName(group.name));
      if (regularGroups.length >= targetSeason && regularGroups.length > 1) {
        matchedGroup = regularGroups[targetSeason - 1];
      }
    }
    if (!matchedGroup || matchedGroup.episodes.length === 0) continue;
    const orderedEps = sortedGroupEpisodes(matchedGroup.episodes);
    if (targetEps.some((n) => n < 1 || n > orderedEps.length)) continue;
    const picked = targetEps.map((n) => orderedEps[n - 1]!);
    const mappedSeasons = picked.map((epItem) => epItem.seasonNumber);
    const mappedEpisodes = picked.map((epItem) => epItem.episodeNumber);
    if (
      mappedSeasons.every((s): s is number => typeof s === "number" && Number.isInteger(s) && s >= 0)
      && mappedEpisodes.every((e): e is number => typeof e === "number" && Number.isInteger(e) && e >= 1)
      && new Set(mappedSeasons).size === 1
    ) {
      const defaultSeasonNo = mappedSeasons[0]!;
      const defaultSeasonExists = input.seasons.some((s) => s.seasonNumber === defaultSeasonNo) || defaultSeasonNo === 0;
      if (defaultSeasonExists) {
        return {
          groupName,
          seasonNumber: defaultSeasonNo,
          episodeNumbers: [...new Set(mappedEpisodes)],
          useDefaultSeason: true,
          totalEpisodes: orderedEps.length,
          metadata: [],
        };
      }
    }
    return {
      groupName,
      seasonNumber: targetSeason,
      episodeNumbers: [...new Set(targetEps)],
      useDefaultSeason: false,
      totalEpisodes: orderedEps.length,
      metadata: orderedEps.map((episode, index) => ({
        episodeNumber: index + 1,
        airDate: episode.airDate ?? null,
        title: episode.name?.trim() || `Episode ${index + 1}`,
      })),
    };
  }

  // 2) 绝对集数剧集组（type === 2）换算回 TMDB 默认季/集
  for (const { summary, detail } of groups) {
    const groupType = detail.type ?? summary.type ?? 0;
    if (groupType !== 2) continue;
    const groupName = detail.name ?? summary.name ?? `abs-${summary.id}`;
    const orderedGroups = [...detail.groups].sort((left, right) => (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER));
    const flattened = orderedGroups.flatMap((group) => sortedGroupEpisodes(group.episodes));
    if (flattened.length === 0 || targetEps.some((n) => n < 1 || n > flattened.length)) continue;
    const picked = targetEps.map((n) => flattened[n - 1]!);
    const mappedSeasons = picked.map((epItem) => epItem.seasonNumber);
    const mappedEpisodes = picked.map((epItem) => epItem.episodeNumber);
    if (
      mappedSeasons.every((s): s is number => typeof s === "number" && Number.isInteger(s) && s >= 0)
      && mappedEpisodes.every((e): e is number => typeof e === "number" && Number.isInteger(e) && e >= 1)
      && new Set(mappedSeasons).size === 1
    ) {
      return {
        groupName,
        seasonNumber: mappedSeasons[0]!,
        episodeNumbers: [...new Set(mappedEpisodes)],
        useDefaultSeason: true,
        totalEpisodes: flattened.length,
        metadata: [],
      };
    }
  }
  return null;
}

function mapAbsoluteBySeasonCounts(
  seasons: readonly { seasonNumber: number; episodeCount: number }[],
  absEps: readonly number[],
): { seasonNumber: number; episodeNumbers: number[] } | null {
  const regular = [...seasons]
    .filter((season) => season.seasonNumber > 0 && season.episodeCount > 0)
    .sort((left, right) => left.seasonNumber - right.seasonNumber);
  if (regular.length <= 1) return null;
  if (regular.some((season, index) => season.seasonNumber !== index + 1)) return null;
  const mapped: Array<{ seasonNumber: number; episodeNumber: number }> = [];
  for (const absNo of absEps) {
    let offset = 0;
    let found: { seasonNumber: number; episodeNumber: number } | undefined;
    for (const season of regular) {
      if (absNo <= offset + season.episodeCount) {
        found = { seasonNumber: season.seasonNumber, episodeNumber: absNo - offset };
        break;
      }
      offset += season.episodeCount;
    }
    if (!found) return null;
    mapped.push(found);
  }
  if (new Set(mapped.map((item) => item.seasonNumber)).size !== 1) return null;
  return {
    seasonNumber: mapped[0]!.seasonNumber,
    episodeNumbers: [...new Set(mapped.map((item) => item.episodeNumber))],
  };
}

function isPlaceholderEpisodeTitle(title: string): boolean {
  const trimmed = title.trim();
  if (!trimmed) return true;
  return /^(?:episode|ep\.?)\s*\d+$/i.test(trimmed) || /^第\s*\d+\s*(?:集|话|話)$/.test(trimmed);
}

function extractEpisodeTitleHint(rawName: string, showTitles: readonly string[]): string | null {
  const quoted = /[「『]([^」』]{2,60})[」』]/.exec(rawName);
  if (quoted?.[1]) {
    const cleaned = quoted[1].trim();
    if (cleaned.length >= 2) return cleaned;
  }
  let cleaned = rawName.replace(/\[[^\]]*\]|【[^】]*】/g, " ");
  for (const pattern of EPISODE_PATTERNS) cleaned = cleaned.replace(pattern, " ");
  cleaned = cleaned
    .replace(/^0*\d{1,3}(?:\s*[-~～.]\s*0*\d{1,3})?\s*[.\-–—]?\s+/, " ")
    .replace(/(?:第\s*0*\d{1,4}\s*(?:集|话|話)|\b(?:EP|Ep)\.?\s*0*\d{1,4}\b)/g, " ")
    .replace(/\((?:19|20)\d{2}\)/g, " ");
  cleaned = stripNoise(cleaned);
  for (const showTitle of showTitles) {
    const normShow = norm(showTitle);
    if (!normShow || normShow.length < 2) continue;
    if (norm(cleaned) === normShow) return null;
    const escaped = showTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    cleaned = cleaned.replace(new RegExp(escaped, "ig"), " ").replace(/^[\s\-–—:：]+|[\s\-–—:：]+$/g, "").trim();
  }
  const normalized = norm(cleaned);
  const hasCjk = /[\u4e00-\u9fff\u3040-\u30ff]/.test(cleaned);
  if ((hasCjk && normalized.length >= 2) || (!hasCjk && normalized.length >= 4)) {
    return cleaned.slice(0, 80);
  }
  return null;
}

async function resolveEpisodeViaTitleMatch(input: {
  tmdb: IdentificationTmdbPort;
  tmdbId: number;
  seasons: readonly { seasonNumber: number; episodeCount: number }[];
  episodeTitleHint: string;
  preferredSeason?: number;
}): Promise<{ seasonNumber: number; episodeNumber: number; title: string } | null> {
  const hintNorm = norm(input.episodeTitleHint);
  if (hintNorm.length < 2) return null;
  const targetSeasons = [...input.seasons]
    .filter((season) => season.seasonNumber > 0 && season.episodeCount > 0)
    .sort((left, right) => {
      if (input.preferredSeason !== undefined) {
        if (left.seasonNumber === input.preferredSeason) return -1;
        if (right.seasonNumber === input.preferredSeason) return 1;
      }
      return left.seasonNumber - right.seasonNumber;
    })
    .slice(0, MAX_TITLE_MATCH_SEASONS);
  const exactHits: Array<{ seasonNumber: number; episodeNumber: number; title: string }> = [];
  const partialHits: Array<{ seasonNumber: number; episodeNumber: number; title: string }> = [];
  for (const season of targetSeasons) {
    let episodes: Array<{ episodeNumber: number; airDate: string | null; title: string }>;
    try {
      episodes = await input.tmdb.getSeason(input.tmdbId, season.seasonNumber);
    } catch {
      continue;
    }
    for (const episode of episodes) {
      if (isPlaceholderEpisodeTitle(episode.title)) continue;
      const epNorm = norm(episode.title);
      if (epNorm.length < 2) continue;
      if (epNorm === hintNorm) {
        exactHits.push({ seasonNumber: season.seasonNumber, episodeNumber: episode.episodeNumber, title: episode.title });
      } else if (hintNorm.length >= 4 && epNorm.length >= 4 && (epNorm.includes(hintNorm) || hintNorm.includes(epNorm))) {
        partialHits.push({ seasonNumber: season.seasonNumber, episodeNumber: episode.episodeNumber, title: episode.title });
      }
    }
  }
  if (exactHits.length === 1) return exactHits[0]!;
  if (exactHits.length === 0 && partialHits.length === 1) return partialHits[0]!;
  return null;
}

async function buildCandidateSeasonsSummary(input: {
  tmdb: IdentificationTmdbPort;
  details: IdentificationTitleDetails;
  focusSeason?: number | undefined;
  episodeGroups: readonly LoadedEpisodeGroup[];
}): Promise<string[]> {
  const summaries: string[] = [];
  const sorted = [...input.details.seasons]
    .filter((season) => season.episodeCount > 0)
    .sort((left, right) => left.seasonNumber - right.seasonNumber);
  const picked = sorted.length <= 12 ? sorted : [...sorted.slice(0, 6), ...sorted.slice(-6)];
  for (const season of picked) {
    let sampleTitles = "";
    try {
      const episodes = await input.tmdb.getSeason(input.details.id, season.seasonNumber);
      const meaningful = episodes.filter((epItem) => !isPlaceholderEpisodeTitle(epItem.title));
      if (meaningful.length > 0) {
        const chosenIndexes = [...new Set([
          0,
          Math.floor(meaningful.length / 2),
          Math.max(0, meaningful.length - 2),
          meaningful.length - 1,
        ])];
        sampleTitles = ` (${chosenIndexes.map((idx) => {
          const item = meaningful[idx]!;
          return `E${String(item.episodeNumber).padStart(2, "0")}:${item.title.slice(0, 24)}`;
        }).join(", ")})`;
      }
    } catch { /* 摘要加载失败不影响 AI 调用 */ }
    const focusTag = input.focusSeason === season.seasonNumber ? "*" : "";
    summaries.push(`S${String(season.seasonNumber).padStart(2, "0")}${focusTag}: ${season.episodeCount}集${sampleTitles}`);
  }
  for (const { summary, detail } of input.episodeGroups.slice(0, 2)) {
    const label = detail.name ?? summary.name ?? `剧集组${summary.id}`;
    const dist = detail.groups.slice(0, 8).map((g) => `${g.name}(${g.episodes.length}集)`).join(", ");
    if (dist) summaries.push(`剧集组[${label}]: ${dist}`);
  }
  return summaries;
}

/** Reuses the existing authenticated/fallback-aware TMDB providers, without owning credentials. */
export function createTmdbIdentificationAdapter(searchProvider: MediaSearchProvider, metadataProvider: TmdbMetadataProvider): IdentificationTmdbPort {
  return {
    async search(query, kind) { return (await searchProvider.searchMedia({ query })).filter((c) => searchType(kind, c)).map(identity); },
    async getTitle(id, mediaType) {
      if (mediaType === "movie") {
        const d = await metadataProvider.getMovieDetails(id);
        const year = Number(d.release_date.slice(0, 4)) || 0;
        return { id: d.id, mediaType: "movie", title: d.title, originalTitle: d.original_title, year, releaseDate: d.release_date || null,
          overview: d.overview, posterPath: d.poster_path, backdropPath: d.backdrop_path, originCountries: d.origin_country, genreIds: d.genres, seasons: [] };
      }
      const d = await metadataProvider.getTvDetails(id);
      return { id: d.id, mediaType: classifyMediaType({ baseType: "tv", genreIds: d.genres, originCountries: d.origin_country }), title: d.name,
        originalTitle: d.original_name, year: Number(d.first_air_date.slice(0, 4)) || 0, overview: d.overview, posterPath: d.poster_path,
        backdropPath: d.backdrop_path, originCountries: d.origin_country, genreIds: d.genres,
        seasons: (d.seasons ?? []).map((s) => ({ seasonNumber: s.season_number ?? 0, episodeCount: s.episode_count ?? 0 })) };
    },
    async getSeason(id, seasonNumber) {
      const d = await metadataProvider.getTvSeason(id, seasonNumber);
      return (d.episodes ?? []).flatMap((e, index) => typeof e.episode_number === "number"
        ? [{ episodeNumber: e.episode_number, airDate: e.air_date ?? null, title: e.name?.trim() || "Episode " + (e.episode_number || index + 1) }] : []);
    },
    async getTvEpisodeGroups(id) {
      try {
        const groups = await metadataProvider.getTvEpisodeGroups(id);
        return groups.map((group) => ({
          id: group.id,
          ...(group.name === undefined ? {} : { name: group.name }),
          ...(group.type === undefined ? {} : { type: group.type }),
          ...(group.episode_count === undefined ? {} : { episodeCount: group.episode_count }),
          ...(group.group_count === undefined ? {} : { groupCount: group.group_count }),
        }));
      } catch {
        return [];
      }
    },
    async getTvEpisodeGroupDetail(groupId) {
      try {
        const detail = await metadataProvider.getTvEpisodeGroupDetail(groupId);
        if (!detail) return null;
        return {
          ...(detail.id === undefined ? {} : { id: detail.id }),
          ...(detail.name === undefined ? {} : { name: detail.name }),
          ...(detail.type === undefined ? {} : { type: detail.type }),
          groups: detail.groups.map((subgroup) => ({
            name: subgroup.name,
            ...(subgroup.order === undefined ? {} : { order: subgroup.order }),
            episodes: subgroup.episodes.map((episode) => ({
              ...(episode.order === undefined ? {} : { order: episode.order }),
              ...(episode.season_number === undefined ? {} : { seasonNumber: episode.season_number }),
              ...(episode.episode_number === undefined ? {} : { episodeNumber: episode.episode_number }),
              ...(episode.name === undefined ? {} : { name: episode.name }),
              ...(episode.air_date === undefined ? {} : { airDate: episode.air_date }),
            })),
          })),
        };
      } catch {
        return null;
      }
    },
  };
}

/** AI suggestions remain untrusted and can only narrow real TMDB search candidates. */
export function createAiIdentitySuggester(model: LanguageModel): IdentitySuggester {
  return async ({ filename, path, directoryName, ancestorDirectoryNames, siblingVideoFilenames, candidateSeasonsSummary, parsedEpisodeHint, mediaKind, year, candidates }) => {
    const candidateText = (candidates ?? []).slice(0, 8).map((c) => `- tmdbId=${c.tmdbId} 类型=${c.mediaType} 名称=${c.title}/${c.originalTitle} 年份=${c.year}`).join("\n");
    const siblingsText = (siblingVideoFilenames ?? []).slice(0, 20).map((name) => `- ${name}`).join("\n");
    const seasonsText = (candidateSeasonsSummary ?? []).slice(0, 14).map((line) => `- ${line}`).join("\n");
    const prompt = "你是影视文件识别助手。根据完整路径、文件名、同目录兄弟视频样本与候选 TMDB 各季集数分布及关键集名，判断该文件对应的作品、默认 TMDB 季号（seasonNumber）与集号（episodeNumbers）。"
      + "重点能力：处理跨季绝对集换算（如 S04E08 对应 TMDB 分季的 S02E08）、单季长连载、中英日混合剧名、[01] 或「01 标题」开头编号、以及 DVD 多集连播拆集。"
      + "只输出 JSON：{\"title\":string,\"year\"?:number,\"tmdbId\"?:number,\"mediaType\"?:\"movie\"|\"tv\"|\"anime\",\"seasonNumber\"?:number,\"episodeNumbers\"?:number[],\"confidence\"?:\"high\"|\"low\"}。优先从候选中选择并给出其 tmdbId；不确定的字段省略，不要虚构。"
      + "\n类型：" + mediaKind
      + "\n完整路径：" + (path ?? filename)
      + "\n文件名：" + filename
      + (parsedEpisodeHint ? "\n初解析季集：" + parsedEpisodeHint : "")
      + "\n父目录：" + directoryName
      + "\n祖先目录：" + (ancestorDirectoryNames ?? []).join(" / ")
      + (year === undefined ? "" : "\n已知年份：" + year)
      + (siblingsText ? "\n同目录兄弟视频样本（最多20个）：\n" + siblingsText : "")
      + (seasonsText ? "\n候选 TMDB 各季集数分布与关键集名摘要：\n" + seasonsText : "")
      + (candidateText ? "\n已有候选：\n" + candidateText : "");
    const { text } = await generateText({ model, maxRetries: 0, prompt });
    try {
      const value: unknown = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim());
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const r = value as Record<string, unknown>;
      const title = typeof r.title === "string" ? r.title.trim() : "";
      if (title.length > 160 || (!title && !(typeof r.tmdbId === "number"))) return null;
      const seasonNumber = typeof r.seasonNumber === "number" && Number.isInteger(r.seasonNumber) && r.seasonNumber >= 0 && r.seasonNumber <= 99
        ? r.seasonNumber
        : undefined;
      const episodeNumbers = Array.isArray(r.episodeNumbers)
        ? [...new Set(r.episodeNumbers.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 2000))].slice(0, 10)
        : undefined;
      return { title, ...(typeof r.year === "number" && Number.isInteger(r.year) ? { year: r.year } : {}),
        ...(typeof r.tmdbId === "number" && Number.isInteger(r.tmdbId) && r.tmdbId > 0 ? { tmdbId: r.tmdbId } : {}),
        ...(r.mediaType === "movie" || r.mediaType === "tv" || r.mediaType === "anime" ? { mediaType: r.mediaType } : {}),
        ...(seasonNumber === undefined ? {} : { seasonNumber }),
        ...(episodeNumbers && episodeNumbers.length > 0 ? { episodeNumbers } : {}),
        ...(r.confidence === "high" || r.confidence === "low" ? { confidence: r.confidence } : {}) };
    } catch { return null; }
  };
}
