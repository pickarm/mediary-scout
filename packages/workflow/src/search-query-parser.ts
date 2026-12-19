/**
 * 搜索词智能拆解与跨源标题归一化工具（纯函数，无 Node 或外部依赖）。
 */

export interface ParsedSearchQuery {
  rawQuery: string;
  /** 剥离显式季号、年份与媒体类型修饰后的核心关键词（供 TMDB/豆瓣/Bangumi 检索）。 */
  coreQuery: string;
  /** 识别到的精确 IMDb ID（如 "tt0903747"），若非 IMDb ID 查询则为 null。 */
  imdbId: string | null;
  /** 显式年份提示（仅提取位于末尾或括号内且不把纯年份片名如 "2012"、"1917" 掏空的 1900–2099 年份）。 */
  yearHint: number | null;
  /** 显式季号提示（如 "庆余年 第二季" → 2，"怪奇物语 S04" → 4）。 */
  seasonHint: number | null;
  /** 显式媒体类型提示（如结尾带 "电影" / "剧集" / "电视剧" / "美剧" / "日剧" / "韩剧" / "动漫"）。 */
  mediaTypeHint: "movie" | "tv" | null;
}

const IMDB_ID_EXACT_RE = /^tt(\d{6,10})$/i;

const CN_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  壹: 1,
  二: 2,
  两: 2,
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

function parseSeasonToken(raw: string): number | null {
  const token = raw.trim();
  if (!token) return null;
  if (/^\d+$/.test(token)) {
    const n = Number(token);
    return Number.isInteger(n) && n > 0 && n <= 100 ? n : null;
  }
  if (token === "十" || token === "拾") return 10;
  const tenIdx = token.indexOf("十");
  if (tenIdx !== -1) {
    const left = token.slice(0, tenIdx);
    const right = token.slice(tenIdx + 1);
    const tens = left ? CN_DIGITS[left] : 1;
    const ones = right ? CN_DIGITS[right] : 0;
    if (tens !== undefined && ones !== undefined) {
      const value = tens * 10 + ones;
      return value > 0 && value <= 100 ? value : null;
    }
    return null;
  }
  if (token.length === 1) {
    const digit = CN_DIGITS[token];
    return digit !== undefined && digit > 0 ? digit : null;
  }
  return null;
}

/** 常见影视标题繁体 → 简体映射表（轻量覆盖高频词，零大词表开销）。 */
const TRAD_TO_SIMP: Record<string, string> = {
  絕: "绝",
  師: "师",
  奧: "奥",
  進: "进",
  擊: "击",
  狂: "狂",
  飆: "飙",
  慶: "庆",
  餘: "余",
  華: "华",
  馳: "驰",
  星: "星",
  長: "长",
  江: "江",
  七: "七",
  號: "号",
  話: "话",
  遊: "游",
  聖: "圣",
  親: "亲",
  無: "无",
  雙: "双",
  間: "间",
  道: "道",
  殺: "杀",
  手: "手",
  愛: "爱",
  情: "情",
  戰: "战",
  爭: "争",
  醫: "医",
  生: "生",
  國: "国",
  傳: "传",
  記: "记",
  風: "风",
  雲: "云",
  變: "变",
  幻: "幻",
  異: "异",
  界: "界",
  偵: "侦",
  探: "探",
  懸: "悬",
  疑: "疑",
  驚: "惊",
  悚: "悚",
  動: "动",
  畫: "画",
  電: "电",
  視: "视",
  劇: "剧",
  集: "集",
  歲: "岁",
  夢: "梦",
  飛: "飞",
  車: "车",
  鐵: "铁",
  血: "血",
  銀: "银",
  河: "河",
  護: "护",
  衛: "卫",
  隊: "队",
  復: "复",
  仇: "仇",
  者: "者",
  聯: "联",
  盟: "盟",
  黑: "黑",
  暗: "暗",
  騎: "骑",
  士: "士",
  終: "终",
  結: "结",
  局: "局",
  篇: "篇",
  場: "场",
  版: "版",
  孤: "孤",
  獨: "独",
  搖: "摇",
  滾: "滚",
  千: "千",
  尋: "寻",
  與: "与",
  龍: "龙",
  貓: "猫",
  時: "时",
  代: "代",
  語: "语",
  錄: "录",
  讓: "让",
  彈: "弹",
  殼: "壳",
  機: "机",
  靈: "灵",
  鬼: "鬼",
  滅: "灭",
  刃: "刃",
  咒: "咒",
  術: "术",
  迴: "回",
  過: "过",
  家: "家",
  戀: "恋",
  空: "空",
  逃: "逃",
  避: "避",
  雖: "虽",
  恥: "耻",
  勝: "胜",
  義: "义",
  鐮: "镰",
  倉: "仓",
  這: "这",
  個: "个",
  樣: "样",
  們: "们",
  來: "来",
  後: "后",
  裏: "里",
  發: "发",
  東: "东",
  西: "西",
  樂: "乐",
  學: "学",
  園: "园",
  開: "开",
  關: "关",
  點: "点",
  線: "线",
  面: "面",
  頭: "头",
  體: "体",
  聲: "声",
  響: "响",
  聽: "听",
  說: "说",
  見: "见",
  覺: "觉",
  紅: "红",
  藍: "蓝",
  綠: "绿",
  黃: "黄",
  金: "金",
  萬: "万",
  億: "亿",
  實: "实",
  驗: "验",
  總: "总",
  統: "统",
  警: "警",
  察: "察",
  故: "故",
  事: "事",
  邊: "边",
  緣: "缘",
  遺: "遗",
  落: "落",
  境: "境",
  鋼: "钢",
  煉: "炼",
  俠: "侠",
  盜: "盗",
  歷: "历",
  險: "险",
  島: "岛",
  嶼: "屿",
  鳥: "鸟",
  魚: "鱼",
  獸: "兽",
  蟲: "虫",
  雨: "雨",
  雪: "雪",
  霜: "霜",
  雷: "雷",
  霧: "雾",
  宮: "宫",
  崎: "崎",
  駿: "骏",
  偉: "伟",
  劉: "刘",
  德: "德",
  張: "张",
  譯: "译",
  頌: "颂",
  文: "文",
  梁: "梁",
  朝: "朝",
  沈: "沈",
  騰: "腾",
  胡: "胡",
  歌: "歌",
  湯: "汤",
  姆: "姆",
  克: "克",
  魯: "鲁",
  斯: "斯",
  成: "成",
  衣: "衣",
  垣: "垣",
  新: "新",
  周: "周",
};

function toSimplifiedLight(input: string): string {
  let out = "";
  for (const ch of input) {
    out += TRAD_TO_SIMP[ch] ?? ch;
  }
  return out;
}

const SEASON_SUFFIX_PATTERNS: readonly RegExp[] = [
  /[（(\[【]\s*第\s*([0-9]{1,2}|[一二三四五六七八九十两]+)\s*[季部篇](?:\s*Part(?:\s*\d+|\s+[IVX]{1,4}))?\s*[）)\]】]\s*$/iu,
  /[（(\[【]\s*(?:Season|S)\s*0*([0-9]{1,2})(?:\s*Part(?:\s*\d+|\s+[IVX]{1,4}))?\s*[）)\]】]\s*$/iu,
  /(?:^|\s+)第\s*([0-9]{1,2}|[一二三四五六七八九十两]+)\s*[季部篇](?:\s*Part(?:\s*\d+|\s+[IVX]{1,4}))?\s*$/iu,
  /第\s*([0-9]{1,2}|[一二三四五六七八九十两]+)\s*[季部篇](?:\s*Part(?:\s*\d+|\s+[IVX]{1,4}))?\s*$/iu,
  /(?:^|\s+)Season\s*0*([0-9]{1,2})(?:\s*Part(?:\s*\d+|\s+[IVX]{1,4}))?\s*$/iu,
  /(?:^|\s+)S0*([0-9]{1,2})(?:\s*Part(?:\s*\d+|\s+[IVX]{1,4}))?\s*$/iu,
];

function stripTrailingSeason(input: string): { text: string; season: number | null } {
  for (const pattern of SEASON_SUFFIX_PATTERNS) {
    const match = pattern.exec(input);
    if (!match) continue;
    const season = parseSeasonToken(match[1] ?? "");
    const stripped = input.slice(0, match.index).trim();
    if (stripped.length >= 1) {
      return { text: stripped, season };
    }
  }
  return { text: input, season: null };
}

/** 拆解用户搜索词，提取 IMDb ID、显式季号、年份与媒体类型提示。 */
export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const rawQuery = raw.trim().replace(/\s+/g, " ");
  if (!rawQuery) {
    return {
      rawQuery: "",
      coreQuery: "",
      imdbId: null,
      yearHint: null,
      seasonHint: null,
      mediaTypeHint: null,
    };
  }

  const imdbMatch = IMDB_ID_EXACT_RE.exec(rawQuery);
  if (imdbMatch) {
    return {
      rawQuery,
      coreQuery: rawQuery.toLowerCase(),
      imdbId: rawQuery.toLowerCase(),
      yearHint: null,
      seasonHint: null,
      mediaTypeHint: null,
    };
  }

  let working = rawQuery;
  let mediaTypeHint: "movie" | "tv" | null = null;
  let yearHint: number | null = null;
  let seasonHint: number | null = null;

  // 1. 提取尾部显式媒体类型词（要求前面有空白分隔，避免误伤片名本身如《电影之神》）
  const typeMatch = /\s+(电影|电视剧|剧集|连续剧|美剧|日剧|韩剧|国剧|港剧|动漫|番剧)$/u.exec(working);
  if (typeMatch) {
    const candidate = working.slice(0, typeMatch.index).trim();
    if (candidate.length >= 2) {
      const token = typeMatch[1] ?? "";
      mediaTypeHint = token === "电影" ? "movie" : "tv";
      working = candidate;
    }
  }

  // 2. 提取尾部空格分隔或括号内的 4 位年份（1900–2099），不掏空纯年份片名（如 2012/1917）
  const yearParenMatch = /\s*[（(\[【](19\d{2}|20\d{2})[）)\]】]\s*$/u.exec(working);
  const yearSpaceMatch = yearParenMatch ? null : /\s+(19\d{2}|20\d{2})\s*$/u.exec(working);
  const yearMatch = yearParenMatch ?? yearSpaceMatch;
  if (yearMatch) {
    const candidate = working.slice(0, yearMatch.index).trim();
    if (candidate.length >= 2) {
      yearHint = Number(yearMatch[1]);
      working = candidate;
    }
  }

  // 3. 提取尾部显式季号（如 庆余年 第二季 / 怪奇物语 S04）
  const seasonResult = stripTrailingSeason(working);
  if (seasonResult.season !== null && seasonResult.text.length >= 1) {
    seasonHint = seasonResult.season;
    working = seasonResult.text;
  }

  // 4. 若季号与年份顺序颠倒（如 庆余年 第二季 2024 已被第 2 步先剥年份，这里已处理），再检查一遍括号年份
  if (yearHint === null) {
    const secondYearMatch = /\s*[（(\[【](19\d{2}|20\d{2})[）)\]】]\s*$/u.exec(working)
      ?? /\s+(19\d{2}|20\d{2})\s*$/u.exec(working);
    if (secondYearMatch) {
      const candidate = working.slice(0, secondYearMatch.index).trim();
      if (candidate.length >= 2) {
        yearHint = Number(secondYearMatch[1]);
        working = candidate;
      }
    }
  }

  return {
    rawQuery,
    coreQuery: working.trim() || rawQuery,
    imdbId: null,
    yearHint,
    seasonHint,
    mediaTypeHint,
  };
}

/** 生成用于跨平台去重融合的归一化标题键（简繁统一、去季号、去标点空白与小写）。 */
export function normalizeMediaMatchTitle(title: string | null | undefined): string {
  if (!title) return "";
  const trimmed = title.trim();
  if (!trimmed) return "";
  const { text: withoutSeason } = stripTrailingSeason(trimmed);
  const simplified = toSimplifiedLight(withoutSeason);
  return simplified
    .toLowerCase()
    .replace(/[《》「」『』()（）\[\]【】]/g, "")
    .replace(/[\s·・•:：,，.。!！?？\-—_'’"/\\&+]+/g, "")
    .trim();
}
