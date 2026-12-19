/**
 * 媒体画质分级、PT 站来源识别、特效字幕识别与同名覆盖保护策略（纯函数模块，无 Node/pg 依赖）。
 */

export interface MediaResolutionInfo {
  readonly label: string;
  readonly rank: number;
}

export interface MediaProtectionSignal {
  readonly matched: boolean;
  readonly label: string | null;
}

export interface MediaProtectionResult {
  readonly protected: boolean;
  readonly isPt: boolean;
  readonly hasSpecialSubtitle: boolean;
  readonly reasons: string[];
}

export type SameNameOverwriteDecision =
  | { readonly action: "keep_existing"; readonly reason: string; readonly protected: boolean }
  | { readonly action: "overwrite"; readonly reason: string }
  | { readonly action: "conflict"; readonly reason: string };

const SUBTITLE_EXT_RE = /\.(srt|ass|ssa|vtt|sub|idx|sup)$/iu;
const SPECIAL_SUBTITLE_EXT_RE = /\.(ass|ssa)$/iu;

const SPECIAL_SUBTITLE_KEYWORD_RE =
  /特效字幕|内封特效|简繁特效|双语特效|简日特效|繁日特效|简英特效|多语特效|特效/u;

const SPECIAL_SUBTITLE_TAG_RE =
  /(?:^|[\s._\-[({【+&_])(ass|ssa)(?=$|[\s._\-}\])】+&_])/iu;

const PT_EXPLICIT_RE =
  /PT站|PT资源|(?:^|[\s._\-[({【/\\])PT(?=$|[\s._\-}\])】/\\])/iu;

const PT_GROUPS: readonly string[] = [
  "CHD",
  "CHDBits",
  "CMCT",
  "CMCTV",
  "FRDS",
  "keepfrds",
  "MTeam",
  "TTG",
  "WiKi",
  "HDSky",
  "HDS",
  "HDSPad",
  "HDSWeb",
  "HDChina",
  "HDCTV",
  "HDHome",
  "HDH",
  "BeiTai",
  "PTer",
  "PTerWEB",
  "PTerMV",
  "OurBits",
  "ADE",
  "ADWeb",
  "QHstudIo",
  "HHWEB",
  "ZmWeb",
  "ZmPT",
  "UBits",
  "UBWEB",
  "Audies",
  "RLWeb",
  "DreamHD",
  "LeagueHD",
  "LeagueWEB",
  "LemonHD",
  "PTHome",
  "PTH",
  "PTHweb",
  "PuTao",
  "TJUPT",
  "NGB",
  "TLF",
  "beAst",
  "TnP",
  "Hares",
  "HaresWEB",
  "Ying",
  "RedLeaves",
  "AGSV",
  "AGSVPT",
  "CyanBug",
  "PandaQT",
  "PigGo",
  "HDFans",
  "HDTime",
  "HDArea",
  "HDZone",
  "DiscFan",
  "SpringSunday",
  "MiniHD",
  "NYPAD",
  "NTb",
  "FLUX",
  "FraMeSToR",
  "EPSiLON",
  "BHDStudio",
  "CtrlHD",
  "DON",
  "EbP",
  "ZQ",
  "TayTO",
  "playBD",
  "playWEB",
  "VCB-Studio",
  "VCB-S",
  "DBD-Raws",
  "ANK-Raws",
  "Snow-Raws",
  "ReinForce",
  "Moozzi2",
  "Beatrice-Raws",
  "A.I.R.nesSub",
  "LoliHouse",
  "SweetSub",
  "Sakurato",
  "Kirara Fantasia",
  "Lilith-Raws",
  "DMG",
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const PT_GROUP_MATCHERS: readonly { label: string; regex: RegExp }[] = [...PT_GROUPS]
  .sort((a, b) => b.length - a.length)
  .map((group) => ({
    label: group,
    // 支持 -Group / @Group / [Group] / 【Group】 / &Group 或独立边界
    regex: new RegExp(
      `(?:^|[\\s._\\-[({【@&/\\\\])${escapeRegExp(group)}(?=$|[\\s._\\-}\\]）】@&/\\\\])`,
      "iu",
    ),
  }));

function stripFileExtension(name: string): string {
  const leaf = name.split(/[\\/]/).at(-1) ?? name;
  return leaf.replace(/\.[^.]+$/, "");
}

/** 解析分辨率标签与等级（未知分辨率返回 null，避免误删）。 */
export function parseMediaResolution(text: string): MediaResolutionInfo | null {
  if (!text) return null;
  if (/(?:^|[\s._\-[({【x×])(?:4320p|8k|7680[x×]4320)(?=$|[\s._\-}\])】])/iu.test(text)) {
    return { label: "4320p", rank: 5 };
  }
  if (/(?:^|[\s._\-[({【])(?:2160p|4k|uhd|3840[x×]2160p?)(?=$|[\s._\-}\])】])/iu.test(text)) {
    return { label: "2160p", rank: 4 };
  }
  if (/(?:^|[\s._\-[({【])(?:1440p|2k|2560[x×]1440p?)(?=$|[\s._\-}\])】])/iu.test(text)) {
    return { label: "1440p", rank: 3 };
  }
  if (/(?:^|[\s._\-[({【])(?:1080p|1080i|1920[x×]1080p?)(?=$|[\s._\-}\])】])/iu.test(text)) {
    return { label: "1080p", rank: 2 };
  }
  if (/(?:^|[\s._\-[({【])(?:720p|1280[x×]720p?)(?=$|[\s._\-}\])】])/iu.test(text)) {
    return { label: "720p", rank: 1 };
  }
  if (/(?:^|[\s._\-[({【])(?:576p|480p|sd)(?=$|[\s._\-}\])】])/iu.test(text)) {
    return { label: "480p", rank: 0 };
  }
  return null;
}

/** 识别是否来自 PT 站官组/知名压制组或显式 PT 标记。 */
export function detectPtRelease(names: readonly string[]): MediaProtectionSignal {
  for (const raw of names) {
    if (!raw) continue;
    const stem = stripFileExtension(raw);
    for (const matcher of PT_GROUP_MATCHERS) {
      if (matcher.regex.test(stem) || matcher.regex.test(raw)) {
        return { matched: true, label: `PT来源（${matcher.label}）` };
      }
    }
    if (PT_EXPLICIT_RE.test(raw)) {
      return { matched: true, label: "PT来源（PT）" };
    }
  }
  return { matched: false, label: null };
}

/** 识别是否包含特效字幕（关键字、独立 ASS/SSA 标签，或伴随外挂 .ass/.ssa 字幕）。 */
export function detectSpecialEffectsSubtitle(
  names: readonly string[],
  companionSubtitleNames: readonly string[] = [],
): MediaProtectionSignal {
  for (const subName of companionSubtitleNames) {
    if (SPECIAL_SUBTITLE_EXT_RE.test(subName.trim())) {
      return { matched: true, label: "含特效字幕（ASS/SSA）" };
    }
  }
  for (const raw of names) {
    if (!raw) continue;
    if (SPECIAL_SUBTITLE_EXT_RE.test(raw.trim())) {
      return { matched: true, label: "含特效字幕（ASS/SSA）" };
    }
    if (SPECIAL_SUBTITLE_KEYWORD_RE.test(raw)) {
      return { matched: true, label: "含特效字幕" };
    }
    const stem = stripFileExtension(raw);
    if (SPECIAL_SUBTITLE_TAG_RE.test(stem)) {
      return { matched: true, label: "含特效字幕（ASS/SSA）" };
    }
  }
  return { matched: false, label: null };
}

/** 汇总文件是否命中覆盖/清理保护策略（PT 站或特效字幕）。 */
export function evaluateMediaProtection(input: {
  names: readonly string[];
  companionSubtitleNames?: readonly string[];
}): MediaProtectionResult {
  const pt = detectPtRelease(input.names);
  const specialSub = detectSpecialEffectsSubtitle(input.names, input.companionSubtitleNames);
  const reasons: string[] = [];
  if (pt.matched && pt.label) reasons.push(pt.label);
  if (specialSub.matched && specialSub.label) reasons.push(specialSub.label);
  return {
    protected: reasons.length > 0,
    isPt: pt.matched,
    hasSpecialSubtitle: specialSub.matched,
    reasons,
  };
}

/** 格式化文件字节数为人类可读字符串。 */
export function formatMediaBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return "未知大小";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(2)} ${units[idx]}`;
}

/** 判断同名目标碰撞时应覆盖、保留现有版本还是报冲突。 */
export function decideSameNameOverwrite(input: {
  existingNames: readonly string[];
  existingCompanionSubtitles?: readonly string[];
  existingSizeBytes: number | null;
  incomingSizeBytes: number | null;
  supportsDelete: boolean;
}): SameNameOverwriteDecision {
  const protection = evaluateMediaProtection({
    names: input.existingNames,
    ...(input.existingCompanionSubtitles ? { companionSubtitleNames: input.existingCompanionSubtitles } : {}),
  });
  if (protection.protected) {
    return {
      action: "keep_existing",
      protected: true,
      reason: `目标已有文件受保护（${protection.reasons.join("、")}），未覆盖`,
    };
  }
  if (input.existingSizeBytes === null || input.incomingSizeBytes === null) {
    return {
      action: "conflict",
      reason: "目标文件名已被其他provider ID占用，且缺少文件大小信息，无法安全判断覆盖",
    };
  }
  if (!input.supportsDelete) {
    return {
      action: "conflict",
      reason: "目标文件名已被其他provider ID占用，且当前存储适配器不支持覆盖删除",
    };
  }
  if (input.incomingSizeBytes > input.existingSizeBytes) {
    return {
      action: "overwrite",
      reason: `新文件（${formatMediaBytes(input.incomingSizeBytes)}）大于目标已有文件（${formatMediaBytes(input.existingSizeBytes)}），已覆盖替换`,
    };
  }
  return {
    action: "keep_existing",
    protected: false,
    reason: `目标已有文件（${formatMediaBytes(input.existingSizeBytes)}）不小于待整理文件（${formatMediaBytes(input.incomingSizeBytes)}），已保留现有版本`,
  };
}

/** 判断文件名是否为外挂字幕文件。 */
export function isCompanionSubtitleName(name: string): boolean {
  return SUBTITLE_EXT_RE.test(name.trim());
}

/** 判断字幕文件名是否为与指定视频主干名严格对应的伴随外挂字幕。 */
export function matchesVideoCompanionSubtitle(videoName: string, candidateName: string): boolean {
  if (!isCompanionSubtitleName(candidateName)) return false;
  const videoStem = stripFileExtension(videoName).toLocaleLowerCase("en-US");
  const subLeaf = (candidateName.split(/[\\/]/).at(-1) ?? candidateName).toLocaleLowerCase("en-US");
  if (!videoStem) return false;
  if (!subLeaf.startsWith(videoStem)) return false;
  const rest = subLeaf.slice(videoStem.length);
  return rest.startsWith(".") || rest.startsWith("-") || rest.startsWith("_") || rest.startsWith(" ");
}
