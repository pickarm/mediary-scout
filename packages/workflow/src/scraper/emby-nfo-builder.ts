/**
 * 100% 吸收 TMM 官方 Emby 连接器精华的 NFO XML 构建与原子安全落盘引擎。
 * 核心规范：
 * 1. 支持 4 种标准 NFO：<movie>、<tvshow>、<season>、<episodedetails>；
 * 2. TMM Issue #2780：<actor> 块严格排在 <credits>（编剧）与 <director>（导演）之前；
 * 3. 多源 <ratings>（TMDB 必用 name="themoviedb"）+ Emby 红番茄 <criticrating> + 10 分制兜底 <rating>；
 * 4. <uniqueid> 规范 + 单集防覆盖铁律（单集只写自身 episodeTmdbId，绝不误写整剧 ID）；
 * 5. <set tmdbcolid="..."> 与保留已有 NFO 中无 tmdbcolid 的用户自定义 <set>（自动跳过注释块）；
 * 6. 完结剧集 <enddate>、多集单文件 <episodenumberend>（TMM Issue #1444）、精炼 <outline>；
 * 7. 无变动免重写（去除头部时间戳注释比对，不破坏 mtime）、<lockdata>true</lockdata> 锁定保护与符号链接 realpath 越界防护。
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertRealPathWithinStrmRoot } from "./artwork-downloader.js";
import {
  DEFAULT_RATING_PRIORITY,
  type AggregatedMediaMetadata,
  type NfoWriteResult,
  type ScrapedEpisodeMetadata,
  type ScrapedSeasonMetadata,
  type ScraperActor,
  type ScraperCollection,
  type ScraperCrewMember,
  type ScraperRatingEntry,
  type ScraperRatingSource,
} from "./types.js";

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const GENERATED_COMMENT_RE = /^<!--\s*created on [^\n]*?-->\s*/i;
const XML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const LOCKDATA_TRUE_RE = /<lockdata>\s*true\s*<\/lockdata>/i;
export const FINISHED_STATUS_RE = /^(?:ended|canceled|cancelled|已完结|完结)$/i;
export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// XML 1.0 非法控制字符（保留 \t 0x09、\n 0x0A、\r 0x0D）
const XML_INVALID_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const ENGLISH_ABBREV_RE = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|No|Vol|Eq)\.$/i;

export interface BuildNfoOptions {
  /** 已有 NFO 原文（用于电影保留无 tmdbcolid 的用户自定义 <set>）。 */
  existingNfoXml?: string | null;
  /** 是否在输出中写入 <lockdata>true</lockdata>（默认 false）。 */
  writeLockdata?: boolean;
  /** 可选覆盖评分优先级顺序，用于决定默认主评分。 */
  ratingPriority?: readonly string[];
  /** 生成时间戳（用于头部注释，比对内容变更时自动忽略）。 */
  generatedAt?: Date;
}

export interface WriteNfoOptions {
  /** 可选安全根目录：设置后强校验目标路径（含符号链接 realpath）必须落在该目录之内，严禁路径穿越。 */
  strmRoot?: string;
  /** 尊重现有文件中的 <lockdata>true</lockdata>（默认 true）。 */
  respectExistingLockdata?: boolean;
  /** 强制覆盖（忽略 lockdata 与内容无变动跳过，默认 false）。 */
  forceOverwrite?: boolean;
}

export function escapeXmlText(value: string): string {
  return value
    .replace(XML_INVALID_CTRL_RE, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function escapeXmlAttr(value: string): string {
  return escapeXmlText(value)
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function stripXmlComments(xml: string): string {
  return xml.replace(XML_COMMENT_RE, "");
}

function unescapeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (full, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    })
    .replace(/&#(\d+);/g, (full, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

/** 还原可能包含普通文本与分段 CDATA（如 `]]]]><![CDATA[>`）的 XML 节点内容。 */
function decodeXmlNodeText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.includes("<![CDATA[")) {
    return unescapeXmlEntities(trimmed).trim();
  }
  let out = "";
  let cursor = 0;
  const cdataRe = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let match: RegExpExecArray | null;
  while ((match = cdataRe.exec(trimmed)) !== null) {
    if (match.index > cursor) {
      out += unescapeXmlEntities(trimmed.slice(cursor, match.index));
    }
    out += match[1] ?? "";
    cursor = match.index + match[0].length;
  }
  if (cursor < trimmed.length) {
    out += unescapeXmlEntities(trimmed.slice(cursor));
  }
  return out.trim();
}

/**
 * 精炼 <outline>：优先采用已有短纲，否则按 TMM 规则从 <plot> 截取第一句（至少 20 字，支持中英文句号）。
 */
export function buildOutlineFromPlot(
  plot: string | null | undefined,
  existingOutline?: string | null,
): string {
  const manual = existingOutline?.trim();
  if (manual) return manual;
  const text = (plot ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (text.length <= 20) return text;

  const minLength = 20;
  const maxLength = 240;

  for (let i = minLength - 1; i < Math.min(text.length, maxLength); i++) {
    const ch = text[i]!;
    if (ch === "。" || ch === "！" || ch === "？") {
      return text.slice(0, i + 1).trim();
    }
    if (ch === "." || ch === "!" || ch === "?") {
      const next = text[i + 1];
      if (next === undefined || /\s/.test(next)) {
        const prefix = text.slice(0, i + 1);
        if (ch === "." && ENGLISH_ABBREV_RE.test(prefix)) {
          continue;
        }
        return prefix.trim();
      }
    }
  }

  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, maxLength).trimEnd()}…`;
}

/**
 * 解析已有电影 NFO 中无 `tmdbcolid` 属性的用户自定义 `<set>` 合集块（自动忽略 XML 注释内内容）。
 */
export function extractCustomSetsFromExistingNfo(
  existingNfoXml: string | null | undefined,
): ScraperCollection[] {
  if (!existingNfoXml || !existingNfoXml.includes("<set")) {
    return [];
  }
  const activeXml = stripXmlComments(existingNfoXml);
  const sets: ScraperCollection[] = [];
  const seenNames = new Set<string>();
  const setBlockRe = /<set(\s[^>]*)?>([\s\S]*?)<\/set>/gi;
  let match: RegExpExecArray | null;

  while ((match = setBlockRe.exec(activeXml)) !== null) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    // 含 tmdbcolid 属性的由当前 TMDB 元数据托管，仅保留用户自定义无 tmdbcolid 的合集
    if (/\btmdbcolid\s*=/i.test(attrs)) {
      continue;
    }

    const nameMatch = /<name>([\s\S]*?)<\/name>/i.exec(body);
    const overviewMatch = /<overview>([\s\S]*?)<\/overview>/i.exec(body);

    // 兼容极简旧格式 `<set>自定义合集名</set>`
    const rawName = nameMatch?.[1] !== undefined
      ? decodeXmlNodeText(nameMatch[1])
      : !/<[a-z]/i.test(body)
        ? decodeXmlNodeText(body)
        : "";
    if (!rawName) continue;

    const key = rawName.toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);

    const overview = overviewMatch?.[1] !== undefined ? decodeXmlNodeText(overviewMatch[1]) || null : null;
    sets.push({
      id: null,
      name: rawName,
      overview,
    });
  }

  return sets;
}

export function hasLockdataEnabled(nfoXml: string | null | undefined): boolean {
  if (!nfoXml) return false;
  return LOCKDATA_TRUE_RE.test(stripXmlComments(nfoXml));
}

/** 剥离头部自动生成的时间戳注释并归一化换行符，用于内容无变动比对。 */
export function stripVolatileNfoComments(xml: string): string {
  const normalized = xml.replace(/\r\n?/g, "\n").trim();
  const afterHeader = normalized.startsWith(XML_HEADER)
    ? normalized.slice(XML_HEADER.length).trimStart()
    : normalized;
  const withoutComment = afterHeader.replace(GENERATED_COMMENT_RE, "").trim();
  return `${XML_HEADER}\n${withoutComment}`;
}

function normalizeRatingSourceName(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return lower === "tmdb" ? "themoviedb" : lower;
}

function resolveOrderedRatings(
  ratings: readonly ScraperRatingEntry[],
  priorityOverride?: readonly string[],
): ScraperRatingEntry[] {
  const deduped: ScraperRatingEntry[] = [];
  const seenSources = new Set<string>();

  for (const r of ratings) {
    if (!Number.isFinite(r.value) || !Number.isFinite(r.max) || r.max <= 0) continue;
    const isHundredScale = r.max >= 100;
    // 百分制（如烂番茄/Metacritic）合法支持 0 分；10 分制过滤无效 0 分
    if (isHundredScale ? r.value < 0 || r.value > r.max : r.value <= 0 || r.value > r.max) {
      continue;
    }
    const sourceKey = normalizeRatingSourceName(r.source);
    if (seenSources.has(sourceKey)) continue;
    seenSources.add(sourceKey);
    deduped.push({
      ...r,
      source: sourceKey as ScraperRatingSource,
    });
  }

  if (deduped.length === 0) return [];

  const priorityList = (priorityOverride && priorityOverride.length > 0
    ? priorityOverride
    : DEFAULT_RATING_PRIORITY
  ).map(normalizeRatingSourceName);

  const rankOf = (source: string): number => {
    const idx = priorityList.indexOf(normalizeRatingSourceName(source));
    return idx === -1 ? priorityList.length + 100 : idx;
  };

  const sorted = [...deduped].sort((a, b) => rankOf(a.source) - rankOf(b.source));

  let defaultIdx = -1;
  if (!priorityOverride) {
    defaultIdx = sorted.findIndex((item) => item.isDefault);
  }
  if (defaultIdx === -1) {
    defaultIdx = 0;
  }

  return sorted.map((item, idx) => ({
    ...item,
    isDefault: idx === defaultIdx,
  }));
}

function toTenScaleRating(entry: ScraperRatingEntry): number {
  if (entry.max === 10) return entry.value;
  return (entry.value / entry.max) * 10;
}

function renderTag(tag: string, value: string | number | null | undefined, indent = "  "): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  const str = typeof value === "number" ? String(value) : value.trim();
  if (!str) return null;
  return `${indent}<${tag}>${escapeXmlText(str)}</${tag}>`;
}

function renderRatingsLines(
  ratings: readonly ScraperRatingEntry[],
  criticRating: number | null,
  priorityOverride?: readonly string[],
): string[] {
  const lines: string[] = [];
  const ordered = resolveOrderedRatings(ratings, priorityOverride);
  const primary = ordered.find((r) => r.isDefault) ?? ordered[0] ?? null;

  if (ordered.length > 0) {
    lines.push("  <ratings>");
    for (const r of ordered) {
      const defAttr = r.isDefault ? "true" : "false";
      lines.push(
        `    <rating name="${escapeXmlAttr(r.source)}" max="${Math.trunc(r.max)}" default="${defAttr}">`,
      );
      lines.push(`      <value>${r.value.toFixed(1)}</value>`);
      if (r.votes !== null && Number.isFinite(r.votes) && r.votes >= 0) {
        lines.push(`      <votes>${Math.trunc(r.votes)}</votes>`);
      }
      lines.push("    </rating>");
    }
    lines.push("  </ratings>");
  }

  if (primary) {
    lines.push(`  <rating>${toTenScaleRating(primary).toFixed(1)}</rating>`);
  }

  const rtRating = ordered.find((r) => r.source === "rottentomatoes");
  const resolvedCritic =
    criticRating !== null && Number.isFinite(criticRating)
      ? Math.round(criticRating)
      : rtRating
        ? Math.round(rtRating.value)
        : null;
  if (resolvedCritic !== null && resolvedCritic >= 0 && resolvedCritic <= 100) {
    lines.push(`  <criticrating>${resolvedCritic}</criticrating>`);
  }

  return lines;
}

function renderExternalIdLines(ids: AggregatedMediaMetadata["externalIds"]): string[] {
  const lines: string[] = [];
  const hasImdb = Boolean(ids.imdbId && /^tt\d+$/i.test(ids.imdbId));
  const tmdbStr = String(ids.tmdbId);
  const validTvdb = ids.tvdbId !== null && Number.isInteger(ids.tvdbId) && ids.tvdbId > 0 ? ids.tvdbId : null;

  if (hasImdb && ids.imdbId) {
    lines.push(`  <uniqueid type="imdb" default="true">${escapeXmlText(ids.imdbId)}</uniqueid>`);
    lines.push(`  <uniqueid type="tmdb" default="false">${escapeXmlText(tmdbStr)}</uniqueid>`);
  } else {
    lines.push(`  <uniqueid type="tmdb" default="true">${escapeXmlText(tmdbStr)}</uniqueid>`);
  }

  if (validTvdb !== null) {
    lines.push(`  <uniqueid type="tvdb" default="false">${validTvdb}</uniqueid>`);
  }
  if (ids.doubanId) {
    lines.push(`  <uniqueid type="douban" default="false">${escapeXmlText(ids.doubanId)}</uniqueid>`);
  }
  if (ids.bangumiId) {
    lines.push(`  <uniqueid type="bangumi" default="false">${escapeXmlText(ids.bangumiId)}</uniqueid>`);
  }

  lines.push(`  <tmdbid>${escapeXmlText(tmdbStr)}</tmdbid>`);
  if (hasImdb && ids.imdbId) {
    lines.push(`  <imdbid>${escapeXmlText(ids.imdbId)}</imdbid>`);
  }
  if (validTvdb !== null) {
    lines.push(`  <tvdbid>${validTvdb}</tvdbid>`);
  }
  return lines;
}

/**
 * 严格遵守 TMM Issue #2780（Emby 专属演职员顺序）：
 * `<actor>` 块必须严格排在 `<credits>`（编剧）与 `<director>`（导演）之前！
 */
function renderPeopleLines(
  actors: readonly ScraperActor[],
  writers: readonly ScraperCrewMember[],
  directors: readonly ScraperCrewMember[],
): string[] {
  const lines: string[] = [];

  for (const actor of actors) {
    const name = actor.name.trim();
    if (!name) continue;
    lines.push("  <actor>");
    lines.push(`    <name>${escapeXmlText(name)}</name>`);
    lines.push("    <type>Actor</type>");
    if (actor.role.trim()) {
      lines.push(`    <role>${escapeXmlText(actor.role.trim())}</role>`);
    }
    const order = Number.isFinite(actor.order) ? Math.max(0, Math.trunc(actor.order)) : 0;
    lines.push(`    <order>${order}</order>`);
    if (actor.thumbUrl) {
      lines.push(`    <thumb>${escapeXmlText(actor.thumbUrl)}</thumb>`);
    }
    if (actor.profileUrl) {
      lines.push(`    <profile>${escapeXmlText(actor.profileUrl)}</profile>`);
    }
    if (actor.id !== null && Number.isInteger(actor.id) && actor.id > 0) {
      lines.push(`    <tmdbid>${actor.id}</tmdbid>`);
    }
    lines.push("  </actor>");
  }

  for (const writer of writers) {
    const name = writer.name.trim();
    if (!name) continue;
    const attr = writer.id !== null && Number.isInteger(writer.id) && writer.id > 0 ? ` tmdbid="${writer.id}"` : "";
    lines.push(`  <credits${attr}>${escapeXmlText(name)}</credits>`);
  }

  for (const director of directors) {
    const name = director.name.trim();
    if (!name) continue;
    const attr =
      director.id !== null && Number.isInteger(director.id) && director.id > 0 ? ` tmdbid="${director.id}"` : "";
    lines.push(`  <director${attr}>${escapeXmlText(name)}</director>`);
  }

  return lines;
}

function renderSetLines(
  collection: ScraperCollection | null,
  existingNfoXml?: string | null,
): string[] {
  const lines: string[] = [];
  const emittedNames = new Set<string>();

  if (collection && collection.name.trim()) {
    const colName = collection.name.trim();
    emittedNames.add(colName.toLowerCase());
    const attr =
      collection.id !== null && Number.isInteger(collection.id) && collection.id > 0
        ? ` tmdbcolid="${collection.id}"`
        : "";
    lines.push(`  <set${attr}>`);
    lines.push(`    <name>${escapeXmlText(colName)}</name>`);
    if (collection.overview?.trim()) {
      lines.push(`    <overview>${escapeXmlText(collection.overview.trim())}</overview>`);
    }
    lines.push("  </set>");
  }

  // 合并保留已有 NFO 中无 tmdbcolid 的用户自定义合集
  for (const custom of extractCustomSetsFromExistingNfo(existingNfoXml)) {
    const key = custom.name.toLowerCase();
    if (emittedNames.has(key)) continue;
    emittedNames.add(key);
    lines.push("  <set>");
    lines.push(`    <name>${escapeXmlText(custom.name)}</name>`);
    if (custom.overview?.trim()) {
      lines.push(`    <overview>${escapeXmlText(custom.overview.trim())}</overview>`);
    }
    lines.push("  </set>");
  }

  return lines;
}

function renderHeader(generatedAt?: Date): string[] {
  const stamp = (generatedAt ?? new Date()).toISOString().replace("T", " ").slice(0, 19);
  return [XML_HEADER, `<!-- created on ${stamp} - 巡影 TMM 刮削引擎 -->`];
}

function pushNonNull(target: string[], item: string | null): void {
  if (item !== null) target.push(item);
}

/** 构建 Emby 标准电影 NFO（`<movie>`）。 */
export function buildMovieNfoXml(
  metadata: AggregatedMediaMetadata,
  options: BuildNfoOptions = {},
): string {
  const lines: string[] = [...renderHeader(options.generatedAt), "<movie>"];

  pushNonNull(lines, renderTag("title", metadata.title));
  pushNonNull(lines, renderTag("originaltitle", metadata.originalTitle));
  pushNonNull(lines, renderTag("sorttitle", metadata.sortTitle || metadata.title));

  lines.push(...renderRatingsLines(metadata.ratings, metadata.criticRating, options.ratingPriority));

  pushNonNull(lines, renderTag("plot", metadata.plot));
  const outline = buildOutlineFromPlot(metadata.plot, metadata.outline);
  pushNonNull(lines, renderTag("outline", outline));
  pushNonNull(lines, renderTag("tagline", metadata.tagline));
  pushNonNull(lines, renderTag("runtime", metadata.runtimeMinutes));
  pushNonNull(lines, renderTag("mpaa", metadata.mpaa));
  pushNonNull(lines, renderTag("premiered", metadata.premiered));
  pushNonNull(lines, renderTag("releasedate", metadata.premiered));
  pushNonNull(lines, renderTag("year", metadata.year));

  for (const studio of metadata.studios) {
    pushNonNull(lines, renderTag("studio", studio));
  }
  for (const country of metadata.countries) {
    pushNonNull(lines, renderTag("country", country));
  }
  for (const genre of metadata.genres) {
    pushNonNull(lines, renderTag("genre", genre));
  }
  for (const tag of metadata.tags) {
    pushNonNull(lines, renderTag("tag", tag));
  }

  lines.push(...renderSetLines(metadata.collection, options.existingNfoXml));
  lines.push(...renderExternalIdLines(metadata.externalIds));
  lines.push(...renderPeopleLines(metadata.actors, metadata.writers, metadata.directors));
  lines.push(`  <lockdata>${options.writeLockdata ? "true" : "false"}</lockdata>`);
  lines.push("</movie>");

  return `${lines.join("\n")}\n`;
}

/** 构建 Emby 标准剧集根目录 NFO（`<tvshow>`）。 */
export function buildTvShowNfoXml(
  metadata: AggregatedMediaMetadata,
  options: BuildNfoOptions = {},
): string {
  const lines: string[] = [...renderHeader(options.generatedAt), "<tvshow>"];

  pushNonNull(lines, renderTag("title", metadata.title));
  pushNonNull(lines, renderTag("originaltitle", metadata.originalTitle));
  pushNonNull(lines, renderTag("sorttitle", metadata.sortTitle || metadata.title));

  lines.push(...renderRatingsLines(metadata.ratings, metadata.criticRating, options.ratingPriority));

  pushNonNull(lines, renderTag("plot", metadata.plot));
  const outline = buildOutlineFromPlot(metadata.plot, metadata.outline);
  pushNonNull(lines, renderTag("outline", outline));
  pushNonNull(lines, renderTag("tagline", metadata.tagline));
  pushNonNull(lines, renderTag("runtime", metadata.runtimeMinutes));
  pushNonNull(lines, renderTag("mpaa", metadata.mpaa));
  pushNonNull(lines, renderTag("premiered", metadata.premiered));
  pushNonNull(lines, renderTag("year", metadata.year));
  pushNonNull(lines, renderTag("status", metadata.status));

  // 完结剧集写 <enddate>yyyy-MM-dd</enddate>
  if (
    metadata.status &&
    FINISHED_STATUS_RE.test(metadata.status.trim()) &&
    metadata.endDate &&
    ISO_DATE_RE.test(metadata.endDate.trim())
  ) {
    lines.push(`  <enddate>${escapeXmlText(metadata.endDate.trim())}</enddate>`);
  }

  for (const studio of metadata.studios) {
    pushNonNull(lines, renderTag("studio", studio));
  }
  for (const country of metadata.countries) {
    pushNonNull(lines, renderTag("country", country));
  }
  for (const genre of metadata.genres) {
    pushNonNull(lines, renderTag("genre", genre));
  }
  for (const tag of metadata.tags) {
    pushNonNull(lines, renderTag("tag", tag));
  }

  lines.push(...renderExternalIdLines(metadata.externalIds));
  lines.push(...renderPeopleLines(metadata.actors, metadata.writers, metadata.directors));
  lines.push(`  <lockdata>${options.writeLockdata ? "true" : "false"}</lockdata>`);
  lines.push("</tvshow>");

  return `${lines.join("\n")}\n`;
}

/** 构建 Emby 标准季 NFO（`<season>`）。 */
export function buildSeasonNfoXml(
  season: ScrapedSeasonMetadata,
  options: BuildNfoOptions = {},
): string {
  const lines: string[] = [...renderHeader(options.generatedAt), "<season>"];

  const safeSeasonNum = Number.isFinite(season.seasonNumber) ? Math.max(0, Math.trunc(season.seasonNumber)) : 0;
  const title = season.name.trim() || (safeSeasonNum === 0 ? "特别篇" : `第 ${safeSeasonNum} 季`);
  pushNonNull(lines, renderTag("title", title));
  pushNonNull(lines, renderTag("plot", season.overview));
  const outline = buildOutlineFromPlot(season.overview, season.outline);
  pushNonNull(lines, renderTag("outline", outline));
  pushNonNull(lines, renderTag("premiered", season.airDate));
  const year = season.airDate && /^\d{4}/.test(season.airDate) ? Number(season.airDate.slice(0, 4)) : null;
  pushNonNull(lines, renderTag("year", year));
  lines.push(`  <seasonnumber>${safeSeasonNum}</seasonnumber>`);

  if (season.id !== null && Number.isInteger(season.id) && season.id > 0) {
    lines.push(`  <uniqueid type="tmdb" default="true">${season.id}</uniqueid>`);
    lines.push(`  <tmdbid>${season.id}</tmdbid>`);
  }

  lines.push(`  <lockdata>${options.writeLockdata ? "true" : "false"}</lockdata>`);
  lines.push("</season>");

  return `${lines.join("\n")}\n`;
}

/**
 * 构建 Emby 标准单集 NFO（`<episodedetails>`）。
 * 严格遵守：
 * 1. 单集 `<uniqueid type="tmdb">` 与 `<tmdbid>` 仅写单集自身的 `episodeTmdbId`，绝不误写整剧 ID；
 * 2. 多集单文件（`episodeNumbers` 含多个有效集号）写入 `<episode>` 与 `<episodenumberend>`（TMM Issue #1444）；
 * 3. `<actor>`（客串演员）严格排在 `<credits>` 与 `<director>` 之前（TMM Issue #2780）。
 */
export function buildEpisodeNfoXml(
  episode: ScrapedEpisodeMetadata,
  options: BuildNfoOptions = {},
): string {
  const lines: string[] = [...renderHeader(options.generatedAt), "<episodedetails>"];

  const fallbackEpNum =
    Number.isFinite(episode.episodeNumber) && episode.episodeNumber >= 0
      ? Math.trunc(episode.episodeNumber)
      : 0;
  const validMultiNumbers =
    episode.episodeNumbers && episode.episodeNumbers.length > 0
      ? [
          ...new Set(
            episode.episodeNumbers
              .filter((n) => Number.isFinite(n) && n >= 0)
              .map((n) => Math.trunc(n)),
          ),
        ].sort((a, b) => a - b)
      : [];
  const multiNumbers = validMultiNumbers.length > 0 ? validMultiNumbers : [fallbackEpNum];
  const startEpisode = multiNumbers[0] ?? fallbackEpNum;
  const endEpisode = multiNumbers.length > 1 ? multiNumbers[multiNumbers.length - 1] ?? null : null;
  const safeSeasonNum =
    Number.isFinite(episode.seasonNumber) && episode.seasonNumber >= 0
      ? Math.trunc(episode.seasonNumber)
      : 0;

  pushNonNull(lines, renderTag("title", episode.title || `第 ${startEpisode} 集`));
  lines.push(`  <season>${safeSeasonNum}</season>`);
  lines.push(`  <episode>${startEpisode}</episode>`);
  if (endEpisode !== null && endEpisode > startEpisode) {
    lines.push(`  <episodenumberend>${endEpisode}</episodenumberend>`);
  }
  pushNonNull(lines, renderTag("aired", episode.airDate));
  pushNonNull(lines, renderTag("runtime", episode.runtimeMinutes));

  if (episode.rating !== null && Number.isFinite(episode.rating) && episode.rating > 0) {
    const epRating: ScraperRatingEntry[] = [
      {
        source: "themoviedb",
        value: episode.rating,
        max: 10,
        votes: episode.votes,
        isDefault: true,
      },
    ];
    lines.push(...renderRatingsLines(epRating, null));
  }

  pushNonNull(lines, renderTag("plot", episode.overview));
  const outline = buildOutlineFromPlot(episode.overview, episode.outline);
  pushNonNull(lines, renderTag("outline", outline));

  // 单集防覆盖铁律：仅允许写入单集自身 episodeTmdbId
  if (episode.episodeTmdbId !== null && Number.isInteger(episode.episodeTmdbId) && episode.episodeTmdbId > 0) {
    lines.push(`  <uniqueid type="tmdb" default="true">${episode.episodeTmdbId}</uniqueid>`);
    lines.push(`  <tmdbid>${episode.episodeTmdbId}</tmdbid>`);
  }

  lines.push(...renderPeopleLines(episode.guestStars, episode.writers, episode.directors));
  lines.push(`  <lockdata>${options.writeLockdata ? "true" : "false"}</lockdata>`);
  lines.push("</episodedetails>");

  return `${lines.join("\n")}\n`;
}

async function resolveSafeNfoTargetPath(filePath: string, strmRoot?: string): Promise<string> {
  if (!filePath || filePath.includes("\0")) {
    throw new Error("非法 NFO 文件路径：包含空字符");
  }
  if (strmRoot) {
    return assertRealPathWithinStrmRoot(strmRoot, filePath, { expectFile: true });
  }
  return path.resolve(filePath);
}

/**
 * 原子安全写入 NFO：
 * - 强校验路径与符号链接 realpath 必须落在 `strmRoot`（如提供）之内；
 * - 若现有文件含有效 `<lockdata>true</lockdata>`（忽略注释）且未开启强制覆盖，返回 `locked_skipped`；
 * - 去除头部时间戳注释比对无实际变更时返回 `unchanged`，绝不改写文件 mtime 惊动 Emby；
 * - 有变动时先写同目录 `.tmp` 再 `rename` 原子落盘。
 */
export async function writeNfoIfChanged(
  filePath: string,
  nextXml: string,
  options: WriteNfoOptions = {},
): Promise<NfoWriteResult> {
  const resolvedTarget = await resolveSafeNfoTargetPath(filePath, options.strmRoot);
  const respectLock = options.respectExistingLockdata ?? true;
  const forceOverwrite = options.forceOverwrite ?? false;

  let existingXml: string | null = null;
  try {
    existingXml = await readFile(resolvedTarget, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      throw error;
    }
  }

  if (existingXml !== null && !forceOverwrite) {
    if (respectLock && hasLockdataEnabled(existingXml)) {
      return {
        status: "locked_skipped",
        filePath: resolvedTarget,
        bytesWritten: 0,
      };
    }
    if (stripVolatileNfoComments(existingXml) === stripVolatileNfoComments(nextXml)) {
      return {
        status: "unchanged",
        filePath: resolvedTarget,
        bytesWritten: 0,
      };
    }
  }

  await mkdir(path.dirname(resolvedTarget), { recursive: true });
  if (options.strmRoot) {
    await assertRealPathWithinStrmRoot(options.strmRoot, resolvedTarget, { expectFile: true });
  }

  const tempPath = `${resolvedTarget}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const payload = Buffer.from(nextXml, "utf8");
  try {
    await writeFile(tempPath, payload);
    await rename(tempPath, resolvedTarget);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }

  return {
    status: "written",
    filePath: resolvedTarget,
    bytesWritten: payload.byteLength,
  };
}
