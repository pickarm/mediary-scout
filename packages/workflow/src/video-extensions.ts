/**
 * 全仓统一的可播放视频扩展名权威注册表，避免识别、索引、整理与各网盘执行器之间产生清单漂移。
 */
export const VIDEO_EXTENSION_NAMES = [
  "mkv",
  "mp4",
  "m4v",
  "avi",
  "mov",
  "wmv",
  "flv",
  "f4v",
  "ts",
  "m2ts",
  "mpg",
  "mpeg",
  "webm",
  "3gp",
  "rmvb",
  "rm",
  "vob",
] as const;

export const VIDEO_EXTENSIONS_WITHOUT_DOT: ReadonlySet<string> = new Set<string>(
  VIDEO_EXTENSION_NAMES,
);

export const DEFAULT_VIDEO_EXTENSIONS: readonly string[] = VIDEO_EXTENSION_NAMES.map(
  (ext) => `.${ext}`,
);

export const VIDEO_EXTENSIONS_WITH_DOT: ReadonlySet<string> = new Set<string>(
  DEFAULT_VIDEO_EXTENSIONS,
);

export const VIDEO_EXTENSION_REGEX = new RegExp(
  `\\.(?:${VIDEO_EXTENSION_NAMES.join("|")})$`,
  "i",
);

export function isVideoFileName(name: string): boolean {
  const dot = name.lastIndexOf(".");
  return dot > 0 && VIDEO_EXTENSIONS_WITH_DOT.has(name.slice(dot).toLowerCase());
}
