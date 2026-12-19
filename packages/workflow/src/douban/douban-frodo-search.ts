/**
 * 豆瓣 Frodo 免登录极速影视搜索客户端（借鉴 MoviePilot 签名机制）。
 * 内置 10 分钟内存缓存（上限 300 条）与 5 分钟风控熔断器；任何异常静默返回空数组，
 * 绝不拖慢或打断主搜索流程。
 */
import { createHmac } from "node:crypto";
import { parseDoubanSeasonTitle } from "./douban-resolver.js";

export interface DoubanFrodoSearchItem {
  id: string;
  mediaType: "movie" | "tv";
  title: string;
  cleanTitle: string;
  seasonNumber: number | null;
  year: number | null;
  rating: number | null;
  ratingCount: number | null;
  subtitle: string | null;
  url: string;
}

const FRODO_BASE_URL = "https://frodo.douban.com/api/v2";
const FRODO_API_KEY = "0dad551ec0f84ed02907ff5c42e8ec70";
const FRODO_SECRET_KEY = "bf7dddc7c9cfe6f7";
const FRODO_USER_AGENTS = [
  "api-client/1 com.douban.frodo/7.22.0.beta9(231) Android/23 product/Mate 40 vendor/HUAWEI model/Mate 40 brand/HUAWEI  rom/android  network/wifi  platform/AndroidPad",
  "api-client/1 com.douban.frodo/7.18.0(230) Android/22 product/MI 9 vendor/Xiaomi model/MI 9 brand/Android  rom/miui6  network/wifi  platform/mobile nd/1",
  "api-client/1 com.douban.frodo/7.3.0(207) Android/22 product/MI 9 vendor/Xiaomi model/MI 9 brand/Android  rom/miui6  network/wifi platform/mobile nd/1",
];

const DEFAULT_TIMEOUT_MS = 2500;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 300;
const CIRCUIT_OPEN_MS = 5 * 60 * 1000;

const cache = new Map<string, { items: DoubanFrodoSearchItem[]; expiresAt: number }>();
let circuitOpenUntil = 0;

export function resetDoubanFrodoSearchStateForTests(): void {
  cache.clear();
  circuitOpenUntil = 0;
}

function buildSignedFrodoUrl(path: string, params: Record<string, string>, now: Date): string {
  const ts = now.toISOString().slice(0, 10).replace(/-/g, "");
  const rawSign = ["GET", encodeURIComponent(`/api/v2${path}`), ts].join("&");
  const sig = createHmac("sha1", FRODO_SECRET_KEY).update(rawSign).digest("base64");
  const qs = new URLSearchParams({
    ...params,
    os_rom: "android",
    apiKey: FRODO_API_KEY,
    _ts: ts,
    _sig: sig,
  });
  return `${FRODO_BASE_URL}${path}?${qs.toString()}`;
}

function pickUserAgent(): string {
  return FRODO_USER_AGENTS[Math.floor(Math.random() * FRODO_USER_AGENTS.length)] ?? FRODO_USER_AGENTS[0]!;
}

function parseYear(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1880 && raw <= 2100) {
    return Math.trunc(raw);
  }
  if (typeof raw === "string") {
    const match = /\b(18\d{2}|19\d{2}|20\d{2}|2100)\b/.exec(raw);
    if (match) return Number(match[1]);
  }
  return null;
}

function writeCache(key: string, items: DoubanFrodoSearchItem[]): void {
  if (cache.size >= CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { items, expiresAt: Date.now() + CACHE_TTL_MS });
}

function parseFrodoItems(payload: unknown): DoubanFrodoSearchItem[] {
  if (!payload || typeof payload !== "object") return [];
  const rawItems = (payload as { items?: unknown }).items;
  if (!Array.isArray(rawItems)) return [];

  const parsed: DoubanFrodoSearchItem[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const target = record["target"];
    if (!target || typeof target !== "object") continue;
    const t = target as Record<string, unknown>;

    const typeName = typeof record["type_name"] === "string" ? record["type_name"].trim() : "";
    const targetType = typeof t["type"] === "string" ? t["type"].trim().toLowerCase() : "";
    let mediaType: "movie" | "tv" | null = null;
    if (typeName === "电影" || targetType === "movie") {
      mediaType = "movie";
    } else if (typeName === "电视剧" || targetType === "tv") {
      mediaType = "tv";
    }
    if (!mediaType) continue;

    const id = typeof t["id"] === "string" || typeof t["id"] === "number" ? String(t["id"]).trim() : "";
    const title = typeof t["title"] === "string" ? t["title"].trim() : "";
    if (!id || !title) continue;

    const seasonParsed = parseDoubanSeasonTitle(title);
    const ratingObj = t["rating"] && typeof t["rating"] === "object"
      ? (t["rating"] as Record<string, unknown>)
      : null;
    const rawRating = typeof ratingObj?.["value"] === "number" && Number.isFinite(ratingObj["value"])
      ? ratingObj["value"]
      : null;
    const rawCount = typeof ratingObj?.["count"] === "number" && Number.isFinite(ratingObj["count"])
      ? Math.trunc(ratingObj["count"])
      : null;
    const rating = rawRating !== null && rawRating > 0 && (rawCount === null || rawCount > 0)
      ? rawRating
      : null;

    const year = parseYear(t["year"] ?? t["card_subtitle"]);
    const subtitleRaw = typeof t["card_subtitle"] === "string" ? t["card_subtitle"].trim() : "";
    const subtitle = subtitleRaw ? subtitleRaw.slice(0, 120) : null;
    const url =
      typeof t["url"] === "string" && /^https:\/\/(?:movie|m)\.douban\.com\//i.test(t["url"])
        ? t["url"]
        : `https://movie.douban.com/subject/${encodeURIComponent(id)}/`;

    parsed.push({
      id,
      mediaType,
      title,
      cleanTitle: seasonParsed.cleanTitle || title,
      seasonNumber: seasonParsed.seasonNumber,
      year,
      rating,
      ratingCount: rawCount !== null && rawCount >= 0 ? rawCount : null,
      subtitle,
      url,
    });
  }
  return parsed;
}

/**
 * 调用豆瓣 Frodo `/search/movie` 接口极速检索电影与电视剧及其评分。
 * 单测传入 `fetchImpl` 时隔离全局缓存与熔断器。
 */
export async function searchDoubanFrodoMedia(input: {
  query: string;
  count?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: Date;
}): Promise<DoubanFrodoSearchItem[]> {
  const query = input.query.trim();
  if (!query) return [];

  const isCustomFetch = input.fetchImpl !== undefined;
  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const count = Math.min(30, Math.max(1, input.count ?? 20));
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cacheKey = `${query.toLowerCase()}::${count}`;

  if (!isCustomFetch) {
    if (Date.now() < circuitOpenUntil) {
      return [];
    }
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.items;
    }
  }

  try {
    const url = buildSignedFrodoUrl(
      "/search/movie",
      { q: query, start: "0", count: String(count) },
      input.now ?? new Date(),
    );
    const response = await fetchFn(url, {
      method: "GET",
      headers: {
        "User-Agent": pickUserAgent(),
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 403 || response.status === 418 || response.status === 429) {
      if (!isCustomFetch) {
        circuitOpenUntil = Date.now() + CIRCUIT_OPEN_MS;
      }
      return [];
    }
    if (!response.ok) {
      return [];
    }
    const data: unknown = await response.json();
    const items = parseFrodoItems(data);
    if (!isCustomFetch) {
      writeCache(cacheKey, items);
    }
    return items;
  } catch {
    if (!isCustomFetch) {
      circuitOpenUntil = Date.now() + CIRCUIT_OPEN_MS;
    }
    return [];
  }
}
