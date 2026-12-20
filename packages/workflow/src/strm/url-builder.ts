import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isVideoFileName } from "../video-extensions.js";
import type { StrmEngineMapping, StrmUrlEncodingMode } from "./engine-ports.js";

/**
 * 吸收 cloudstrm 的常见网盘与 NAS 垃圾/回收站目录忽略清单（不区分大小写）。
 * 同时忽略所有以 `.` 开头的隐藏文件或目录。
 */
export const IGNORED_STRM_ENTRY_NAMES: ReadonlySet<string> = new Set([
  "@recycle",
  "#recycle",
  "@eadir",
]);

/** 第一层物理防误删保险丝：STRM 根目录挂载暗哨文件名（全模块唯一真源）。 */
export const STRM_SENTINEL_FILENAME = ".xunying-strm-mount-sentinel";

export const SUBTITLE_EXTENSION_NAMES = [
  "srt",
  "ass",
  "ssa",
  "sub",
  "idx",
  "vtt",
  "sup",
] as const;

export const SUBTITLE_EXTENSIONS_WITH_DOT: ReadonlySet<string> = new Set(
  SUBTITLE_EXTENSION_NAMES.map((ext) => `.${ext}`),
);

export const RESIDUAL_METADATA_EXTENSIONS_WITH_DOT: ReadonlySet<string> = new Set([
  ".nfo",
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".tbn",
  ...SUBTITLE_EXTENSIONS_WITH_DOT,
]);

export { isVideoFileName };

/** 判断单个文件或目录名是否应被 STRM 引擎忽略（回收站、NAS 索引目录或隐藏项）。 */
export function isIgnoredStrmEntryName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith(".")) return true;
  return IGNORED_STRM_ENTRY_NAMES.has(trimmed.toLowerCase());
}

/** 判断相对路径或远端路径中是否包含应被忽略的回收站/隐藏段。 */
export function hasIgnoredStrmPathSegment(rawPath: string): boolean {
  const parts = rawPath.split(/[\\/]+/).filter(Boolean);
  return parts.some((part) => isIgnoredStrmEntryName(part));
}

export function isSubtitleFileName(name: string): boolean {
  const dot = name.lastIndexOf(".");
  return dot > 0 && SUBTITLE_EXTENSIONS_WITH_DOT.has(name.slice(dot).toLowerCase());
}

export function isResidualMetadataFileName(name: string): boolean {
  const dot = name.lastIndexOf(".");
  return dot > 0 && RESIDUAL_METADATA_EXTENSIONS_WITH_DOT.has(name.slice(dot).toLowerCase());
}

/** 将视频文件名替换为同名 `.strm` 文件名。 */
export function replaceVideoExtensionWithStrm(fileName: string): string {
  const trimmed = fileName.trim();
  if (!trimmed) {
    throw new Error("视频文件名不能为空");
  }
  const dot = trimmed.lastIndexOf(".");
  const stem = dot > 0 ? trimmed.slice(0, dot) : trimmed;
  return `${stem}.strm`;
}

/** 计算 `.strm` 文件内容的 SHA-256 十六进制摘要，用于无变动免重写校验。 */
export function hashStrmContent(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function assertNoControlChars(value: string, label: string, forbidNewline = false): void {
  if (value.includes("\0")) {
    throw new Error(`${label}包含非法空字节，已拒绝访问`);
  }
  if (forbidNewline && (value.includes("\r") || value.includes("\n"))) {
    throw new Error(`${label}包含非法换行字符，已拒绝访问`);
  }
}

function normalizeForBoundaryCompare(absPath: string): string {
  return process.platform === "win32" ? absPath.toLowerCase() : absPath;
}

export function isRelativeWithinRoot(rootPath: string, candidatePath: string): boolean {
  const normRoot = normalizeForBoundaryCompare(rootPath);
  const normCandidate = normalizeForBoundaryCompare(candidatePath);
  const rel = path.relative(normRoot, normCandidate);
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  if (rel === "..") return false;
  if (rel.startsWith(`..${path.sep}`) || rel.startsWith("../") || rel.startsWith("..\\")) {
    return false;
  }
  return true;
}

/** 校验 `candidateAbs` 是否严格位于 `boundaryAbs` 内部（不包含边界自身）。 */
export function isStrictlyInsideBoundary(boundaryAbs: string, candidateAbs: string): boolean {
  const normBoundary = normalizeForBoundaryCompare(boundaryAbs);
  const normCandidate = normalizeForBoundaryCompare(candidateAbs);
  if (normBoundary === normCandidate) return false;
  return isRelativeWithinRoot(normBoundary, normCandidate);
}

function isInjectedAbsoluteSegment(segment: string): boolean {
  if (path.isAbsolute(segment)) return true;
  if (segment.startsWith("/") || segment.startsWith("\\")) return true;
  if (/^[a-zA-Z]:/.test(segment)) return true;
  return false;
}

function verifySymlinkContainment(resolvedRoot: string, resolvedTarget: string): void {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return;
    }
    throw err;
  }

  // 从目标路径逐级向上定位最近的已存在路径节点，拦截有效或悬空符号链接越界
  const pendingSuffix: string[] = [];
  let cursor = resolvedTarget;
  while (true) {
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        throw err;
      }
    }

    if (stat !== null) {
      if (stat.isSymbolicLink()) {
        try {
          const realCursor = fs.realpathSync(cursor);
          const projected = pendingSuffix.length > 0
            ? path.resolve(realCursor, ...pendingSuffix.reverse())
            : realCursor;
          if (!isRelativeWithinRoot(realRoot, projected)) {
            throw new Error("检测到符号链接指向 STRM 根目录之外，已拦截");
          }
          return;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code === "ENOENT") {
            const linkTarget = fs.readlinkSync(cursor);
            const parentReal = fs.realpathSync(path.dirname(cursor));
            const resolvedLink = path.resolve(parentReal, linkTarget);
            const projected = pendingSuffix.length > 0
              ? path.resolve(resolvedLink, ...pendingSuffix.reverse())
              : resolvedLink;
            if (!isRelativeWithinRoot(realRoot, projected)) {
              throw new Error("检测到悬空符号链接指向 STRM 根目录之外，已拦截");
            }
            return;
          }
          throw err;
        }
      }

      const realCursor = fs.realpathSync(cursor);
      const projected = pendingSuffix.length > 0
        ? path.resolve(realCursor, ...pendingSuffix.reverse())
        : realCursor;
      if (!isRelativeWithinRoot(realRoot, projected)) {
        throw new Error("解析后的真实路径越过 STRM 根目录边界，已拦截");
      }
      return;
    }

    if (cursor === resolvedRoot) {
      return;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return;
    }
    pendingSuffix.push(path.basename(cursor));
    cursor = parent;
  }
}

/**
 * 安全解析位于 `strmRoot` 之内的本地路径：
 * 1. 强拦截空字节 `\0`、绝对路径注入、`..` 目录穿越；
 * 2. 通过 `path.resolve` + `path.relative` 保证结果严格落在 `strmRoot` 内；
 * 3. 若根目录已落盘，进一步检查符号链接（含悬空符号链接）防止逃逸。
 */
export function resolveSafeStrmPath(strmRoot: string, ...segments: string[]): string {
  const trimmedRoot = strmRoot.trim();
  if (!trimmedRoot) {
    throw new Error("STRM 根目录路径不能为空");
  }
  assertNoControlChars(trimmedRoot, "STRM 根目录", true);

  const resolvedRoot = path.resolve(trimmedRoot);
  const safeParts: string[] = [];

  for (const rawSegment of segments) {
    assertNoControlChars(rawSegment, "目标路径段", true);
    if (rawSegment === "") continue;
    if (isInjectedAbsoluteSegment(rawSegment)) {
      throw new Error(`检测到非法绝对路径注入：${rawSegment}`);
    }
    const subParts = rawSegment.split(/[\\/]+/);
    for (const part of subParts) {
      if (!part || part === ".") continue;
      if (part === "..") {
        throw new Error(`检测到目录穿越路径段（..）：${rawSegment}`);
      }
      if (part.includes(":")) {
        throw new Error(`检测到非法冒号/盘符/备用数据流路径段：${rawSegment}`);
      }
      safeParts.push(part);
    }
  }

  const resolvedTarget = path.resolve(resolvedRoot, ...safeParts);
  if (!isRelativeWithinRoot(resolvedRoot, resolvedTarget)) {
    throw new Error(`目标路径越出 STRM 根目录范围：${resolvedTarget}`);
  }

  verifySymlinkContainment(resolvedRoot, resolvedTarget);
  return resolvedTarget;
}

/** 将绝对路径转换为相对 `strmRoot` 的 POSIX 风格相对路径（供账本存储与跨平台匹配）。 */
export function toRelativePosixPath(strmRoot: string, absTargetPath: string): string {
  const resolvedRoot = path.resolve(strmRoot);
  const resolvedTarget = path.resolve(absTargetPath);
  if (!isRelativeWithinRoot(resolvedRoot, resolvedTarget)) {
    throw new Error(`路径不在 STRM 根目录内：${absTargetPath}`);
  }
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel.split(path.sep).filter(Boolean).join("/");
}

/** 校验两个目录是否存在相同或父子嵌套关系（吸收 cloudstrm 防死循环规则）。 */
export function areDirectoriesNested(dirA: string, dirB: string): boolean {
  const cleanA = dirA.trim();
  const cleanB = dirB.trim();
  if (!cleanA || !cleanB) return false;
  assertNoControlChars(cleanA, "源目录");
  assertNoControlChars(cleanB, "目标目录");

  const resolvedA = path.resolve(cleanA);
  const resolvedB = path.resolve(cleanB);

  const normA = process.platform === "win32" ? resolvedA.toLowerCase() : resolvedA;
  const normB = process.platform === "win32" ? resolvedB.toLowerCase() : resolvedB;

  if (normA === normB) return true;
  return isRelativeWithinRoot(normA, normB) || isRelativeWithinRoot(normB, normA);
}

/** 断言目标本地目录与源目录不互相嵌套，若嵌套则抛出明确错误。 */
export function assertNonNestedDirectories(sourceDir: string, targetDir: string): void {
  if (areDirectoriesNested(sourceDir, targetDir)) {
    throw new Error(`目标本地目录与源目录存在重叠或嵌套关系，已拒绝：${sourceDir} <-> ${targetDir}`);
  }
}

/** 归一化 OpenList 路径（始终以 `/` 开头，去除多余斜杠并拦截 `..`、`\0` 与换行符）。 */
export function normalizeOpenListPath(rawPath: string): string {
  assertNoControlChars(rawPath, "OpenList 路径", true);
  const normalizedSlashes = rawPath.replace(/\\/g, "/");
  const rawParts = normalizedSlashes.split("/");
  const cleanParts: string[] = [];
  for (const part of rawParts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      throw new Error(`OpenList 路径包含非法目录穿越（..）：${rawPath}`);
    }
    cleanParts.push(part);
  }
  return `/${cleanParts.join("/")}`;
}

/** 拆分 OpenList 路径为所在目录与文件名。 */
export function splitOpenListPath(rawPath: string): { dirPath: string; fileName: string } {
  const normalized = normalizeOpenListPath(rawPath);
  if (normalized === "/") {
    throw new Error("OpenList 文件路径不能指向根目录");
  }
  const idx = normalized.lastIndexOf("/");
  const dirPath = idx <= 0 ? "/" : normalized.slice(0, idx);
  const fileName = normalized.slice(idx + 1);
  return { dirPath, fileName };
}

/** 拼接 OpenList 基础路径与子路径段。 */
export function joinOpenListPath(basePath: string, ...subPaths: string[]): string {
  const parts: string[] = [];
  const pushClean = (raw: string): void => {
    assertNoControlChars(raw, "OpenList 路径", true);
    for (const part of raw.replace(/\\/g, "/").split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        throw new Error(`OpenList 路径包含非法目录穿越（..）：${raw}`);
      }
      parts.push(part);
    }
  };
  pushClean(basePath);
  for (const sub of subPaths) {
    pushClean(sub);
  }
  return `/${parts.join("/")}`;
}

export interface BuildOpenListStrmUrlInput {
  baseUrl: string;
  playUrlPrefix?: string | null;
  openlistPath: string;
  encodingMode?: StrmUrlEncodingMode;
  sign?: string | null;
}

function validateHttpUrl(raw: string, label: string): URL {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${label}不能为空`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label}格式不正确，需以 http:// 或 https:// 开头`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label}仅支持 http:// 或 https:// 协议`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label}中禁止内嵌账号密码`);
  }
  if (parsed.hash) {
    throw new Error(`${label}请勿包含 # 片段`);
  }
  return parsed;
}

/**
 * 构造 OpenList `.strm` 播放链接：
 * - 优先使用 `playUrlPrefix`（若仅填到域名/端口未带路径，自动补 `/d`；若已带 `/d`、`/p` 或自定义前缀则保留原前缀），
 *   否则使用 `baseUrl` 拼接 `/d/<path>`；
 * - `encodingMode === "segment"`（默认）：按 `/` 分段逐段 `encodeURIComponent`，正确编码中文、空格、`[`、`]`、`#`、`?`；
 * - `encodingMode === "raw"`：保留原文路径；
 * - 若存在 `sign`，自动附加 `?sign=...`。
 */
export function buildOpenListStrmUrl(input: BuildOpenListStrmUrlInput): string {
  const trimmedPrefix = (input.playUrlPrefix ?? "").trim();
  let effectivePrefix: string;
  let preservedSearch = "";

  if (trimmedPrefix) {
    const parsedPrefix = validateHttpUrl(trimmedPrefix, "播放地址前缀");
    const cleanPath = parsedPrefix.pathname.replace(/\/+$/, "");
    effectivePrefix = cleanPath
      ? `${parsedPrefix.origin}${cleanPath}`
      : `${parsedPrefix.origin}/d`;
    preservedSearch = parsedPrefix.search;
  } else {
    const parsedBase = validateHttpUrl(input.baseUrl, "OpenList 服务地址");
    const cleanPath = parsedBase.pathname.replace(/\/+$/, "");
    effectivePrefix = cleanPath.endsWith("/d")
      ? `${parsedBase.origin}${cleanPath}`
      : `${parsedBase.origin}${cleanPath}/d`;
    preservedSearch = parsedBase.search;
  }

  const normalizedOpenListPath = normalizeOpenListPath(input.openlistPath);
  if (normalizedOpenListPath === "/") {
    throw new Error("OpenList 媒体文件路径不能为空或仅指向根目录");
  }

  const segments = normalizedOpenListPath.slice(1).split("/");
  const mode: StrmUrlEncodingMode = input.encodingMode ?? "segment";
  const encodedPath =
    mode === "raw"
      ? segments.join("/")
      : segments.map((seg) => encodeURIComponent(seg)).join("/");

  const basePlayUrl = `${effectivePrefix}/${encodedPath}${preservedSearch}`;
  const trimmedSign = (input.sign ?? "").trim();
  if (!trimmedSign) {
    return basePlayUrl;
  }
  const sep = basePlayUrl.includes("?") ? "&" : "?";
  return `${basePlayUrl}${sep}sign=${encodeURIComponent(trimmedSign)}`;
}

/** 将本地相对路径转换为 Emby 容器内路径（配置了 `embyPathPrefix` 时生效）。 */
export function mapLocalRelPathToEmbyPath(
  localRelPath: string,
  mapping: Pick<StrmEngineMapping, "localSubpath" | "embyPathPrefix">,
): string | null {
  const prefix = (mapping.embyPathPrefix ?? "").trim();
  if (!prefix) return null;

  const cleanRel = localRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const cleanSubpath = mapping.localSubpath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");

  let suffix = cleanRel;
  if (cleanSubpath) {
    if (cleanRel === cleanSubpath) {
      suffix = "";
    } else if (cleanRel.startsWith(`${cleanSubpath}/`)) {
      suffix = cleanRel.slice(cleanSubpath.length + 1);
    } else {
      return null;
    }
  }

  const normalizedPrefix = prefix.replace(/\\/g, "/").replace(/\/+$/, "");
  return suffix ? `${normalizedPrefix}/${suffix}` : normalizedPrefix;
}

/**
 * 将 Emby Webhook 传入的容器内 `Item.Path` 反向映射为巡影本地相对路径。
 * 若存在多条映射前缀包含关系，优先匹配最长前缀。
 */
export function mapEmbyPathToLocalRelPath(
  embyItemPath: string,
  mappings: readonly StrmEngineMapping[],
): { mapping: StrmEngineMapping; localRelPath: string } | null {
  if (embyItemPath.includes("\0") || embyItemPath.includes("\r") || embyItemPath.includes("\n")) {
    return null;
  }
  const rawUnified = embyItemPath.trim().replace(/\\/g, "/");
  if (!rawUnified) return null;
  const rawParts = rawUnified.split("/");
  if (rawParts.some((part) => part === "..")) {
    return null;
  }
  const normalizedItem = rawUnified.replace(/\/+/g, "/").replace(/\/+$/, "") || "/";

  let bestMatch: { mapping: StrmEngineMapping; prefixLen: number; suffix: string } | null = null;

  for (const mapping of mappings) {
    const rawPrefix = (mapping.embyPathPrefix ?? "").trim();
    if (!rawPrefix) continue;
    const normalizedPrefix = rawPrefix.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "");
    if (!normalizedPrefix) continue;

    let suffix: string | null = null;
    if (normalizedItem === normalizedPrefix) {
      suffix = "";
    } else if (normalizedItem.startsWith(`${normalizedPrefix}/`)) {
      suffix = normalizedItem.slice(normalizedPrefix.length + 1);
    }

    if (suffix === null) continue;
    if (bestMatch === null || normalizedPrefix.length > bestMatch.prefixLen) {
      bestMatch = { mapping, prefixLen: normalizedPrefix.length, suffix };
    }
  }

  if (!bestMatch) return null;

  const cleanSubpath = bestMatch.mapping.localSubpath
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  const parts = [cleanSubpath, bestMatch.suffix].filter(Boolean);
  return {
    mapping: bestMatch.mapping,
    localRelPath: parts.join("/"),
  };
}
