import type { ResourceType } from "../domain.js";
import { brandOfUrl } from "../acquisition-v2/resource-link.js";

export function decodeHtmlEntities(input: string): string {
  return String(input ?? "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, num: string) => {
      const code = Number(num);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    });
}

export function stripHtmlTags(input: string): string {
  return decodeHtmlEntities(String(input ?? "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function detectDriveBrandFromUrl(rawUrl: string): ResourceType | null {
  const url = String(rawUrl ?? "").trim();
  if (!url) return null;
  if (/^magnet:\?/i.test(url)) return "magnet";
  const fromBrand = brandOfUrl(url);
  if (fromBrand) return fromBrand;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.includes("115.com") || host.includes("115cdn.com") || host.includes("anxia.com")) {
      return "115";
    }
    if (host.includes("quark.cn")) return "quark";
    if (host.includes("uc.cn")) return "uc";
    if (host.includes("189.cn")) return "tianyi";
    if (host.includes("123pan") || host.includes("123684.com") || host.includes("123865.com") || host.includes("123912.com")) {
      return "123";
    }
    if (host.includes("guangyapan.com") || host.includes("guangya")) return "guangya";
  } catch {
    return null;
  }
  return null;
}

export function detectDriveBrandFromHint(hint: string): ResourceType | null {
  const raw = String(hint ?? "").trim().toLowerCase();
  if (!raw) return null;
  if (raw === "115" || raw.includes("115")) return "115";
  if (raw === "quark" || raw.includes("夸克")) return "quark";
  if (raw === "uc" || raw === "uc盘") return "uc";
  if (raw === "tianyi" || raw === "189" || raw.includes("天翼")) return "tianyi";
  if (raw === "123" || raw === "pan123" || raw.includes("123")) return "123";
  if (raw === "guangya" || raw.includes("光鸭")) return "guangya";
  if (raw === "magnet" || raw.includes("磁力") || raw.includes("bt")) return "magnet";
  return null;
}

export function extractSharePassword(url: string, text = ""): string {
  try {
    const parsed = new URL(url);
    for (const key of ["password", "pwd", "code", "receive_code"]) {
      const value = parsed.searchParams.get(key)?.trim();
      if (value) return value;
    }
  } catch {
    // 忽略非标准 URL
  }
  const match = /(?:提取码|密码|访问码|code)\s*[:：]?\s*([A-Za-z0-9]{4,12})/i.exec(text);
  return match?.[1]?.trim() ?? "";
}

export function appendPasswordToShareUrl(
  rawUrl: string,
  password: string,
  brand: ResourceType | null,
): string {
  const cleanUrl = rawUrl.trim();
  const cleanPwd = password.trim();
  if (!cleanUrl || !cleanPwd || brand === "magnet") return cleanUrl;
  try {
    const parsed = new URL(cleanUrl);
    if (!parsed.searchParams.has("password") && !parsed.searchParams.has("pwd")) {
      parsed.searchParams.set(brand === "115" ? "password" : "pwd", cleanPwd);
      return parsed.toString();
    }
  } catch {
    return cleanUrl;
  }
  return cleanUrl;
}

export function parseHumanSizeToBytes(raw: string): number | null {
  const match = /([\d.]+)\s*(TB|TiB|GB|GiB|MB|MiB|KB|KiB|B)\b/i.exec(String(raw ?? ""));
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = (match[2] ?? "B").toUpperCase();
  const factor =
    unit === "TB" || unit === "TIB"
      ? 1024 ** 4
      : unit === "GB" || unit === "GIB"
        ? 1024 ** 3
        : unit === "MB" || unit === "MIB"
          ? 1024 ** 2
          : unit === "KB" || unit === "KIB"
            ? 1024
            : 1;
  return Math.round(num * factor);
}

export function extractYearFromText(text: string): number | null {
  const match = /\b(19\d{2}|20\d{2})\b/.exec(String(text ?? ""));
  if (!match) return null;
  const year = Number(match[1]);
  return Number.isInteger(year) && year >= 1900 && year <= 2100 ? year : null;
}

export function extractResolutionLabel(text: string): string {
  const lower = String(text ?? "").toLowerCase();
  if (/(4320p|8k)/i.test(lower)) return "4320p";
  if (/(2160p|4k|uhd)/i.test(lower)) return "2160p";
  if (/(1080p|1080i|fhd)/i.test(lower)) return "1080p";
  if (/720p/i.test(lower)) return "720p";
  if (/(480p|576p)/i.test(lower)) return "480p";
  return "";
}

export function readResponseHeadersMap(
  headers?: { get(name: string): string | null; forEach?: (cb: (value: string, key: string) => void) => void },
): Record<string, string> {
  const map: Record<string, string> = {};
  if (!headers) return map;
  if (typeof headers.forEach === "function") {
    headers.forEach((value, key) => {
      map[key.toLowerCase()] = value;
    });
    return map;
  }
  for (const name of ["content-type", "server", "cf-mitigated", "location", "set-cookie"]) {
    const val = headers.get(name);
    if (val !== null && val !== undefined) {
      map[name] = val;
    }
  }
  return map;
}

export function parseSetCookies(
  headers?: { get(name: string): string | null; getSetCookie?: () => string[] },
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  const list =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : (() => {
          const single = headers.get("set-cookie");
          return single ? [single] : [];
        })();
  for (const line of list) {
    const first = line.split(";")[0]?.trim() ?? "";
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (name) {
      out[name] = value;
    }
  }
  return out;
}

export function formatCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .filter(([k, v]) => k.trim() !== "" && v !== undefined)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

export function parseCookieHeader(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(raw ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name) out[name] = value;
  }
  return out;
}

export function extractResponseCookieSet(resp: { headers?: Headers }): Record<string, string> {
  if (!resp.headers) return {};
  return parseSetCookies(resp.headers);
}

export function assertProtectedSiteNotRehearsal(siteLabel: string): void {
  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    throw new Error(`演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用 ${siteLabel} 外网请求`);
  }
}

export function titleMatchesKeyword(candidateTitle: string, keywords: readonly string[]): boolean {
  const normCandidate = candidateTitle.toLowerCase().replace(/[\s·:：\-—_.,!！?？'"]/g, "");
  if (!normCandidate) return false;
  return keywords.some((kw) => {
    const normKw = kw.toLowerCase().replace(/[\s·:：\-—_.,!！?？'"]/g, "");
    return normKw.length > 0 && (normCandidate.includes(normKw) || normKw.includes(normCandidate));
  });
}

export function isRecordObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function readStr(rec: Record<string, unknown>, key: string): string {
  const v = rec[key];
  return typeof v === "string" ? v.trim() : "";
}

export function readNum(rec: Record<string, unknown>, key: string): number {
  const v = rec[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}
