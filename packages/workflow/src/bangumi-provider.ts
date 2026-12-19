/**
 * Bangumi 公开番剧搜索客户端（免 Key，专注日漫/动画中文名与评分补充）。
 * 内置 10 分钟内存缓存与 5 分钟故障熔断器；任何异常静默返回空数组。
 */

export interface BangumiSearchItem {
  id: number;
  title: string;
  originalTitle: string;
  year: number | null;
  rating: number | null;
  ratingCount: number | null;
  url: string;
}

const BANGUMI_SEARCH_URL = "https://api.bgm.tv/v0/search/subjects";
const DEFAULT_TIMEOUT_MS = 2200;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 300;
const CIRCUIT_OPEN_MS = 5 * 60 * 1000;

const cache = new Map<string, { items: BangumiSearchItem[]; expiresAt: number }>();
let circuitOpenUntil = 0;

export function resetBangumiSearchStateForTests(): void {
  cache.clear();
  circuitOpenUntil = 0;
}

function parseYear(dateStr: unknown): number | null {
  if (typeof dateStr !== "string") return null;
  const match = /^(\d{4})/.exec(dateStr.trim());
  return match ? Number(match[1]) : null;
}

function writeCache(key: string, items: BangumiSearchItem[]): void {
  if (cache.size >= CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { items, expiresAt: Date.now() + CACHE_TTL_MS });
}

function parseBangumiItems(payload: unknown): BangumiSearchItem[] {
  if (!payload || typeof payload !== "object") return [];
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];

  const parsed: BangumiSearchItem[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const id = typeof record["id"] === "number" && Number.isFinite(record["id"]) ? Math.trunc(record["id"]) : 0;
    const orig = typeof record["name"] === "string" ? record["name"].trim() : "";
    const cn = typeof record["name_cn"] === "string" ? record["name_cn"].trim() : "";
    const title = cn || orig;
    if (id <= 0 || !title) continue;

    const ratingObj =
      record["rating"] && typeof record["rating"] === "object"
        ? (record["rating"] as Record<string, unknown>)
        : null;
    const rawScore =
      typeof ratingObj?.["score"] === "number" && Number.isFinite(ratingObj["score"])
        ? ratingObj["score"]
        : typeof record["score"] === "number" && Number.isFinite(record["score"])
          ? record["score"]
          : null;
    const rawVotes =
      typeof ratingObj?.["total"] === "number" && Number.isFinite(ratingObj["total"])
        ? Math.trunc(ratingObj["total"])
        : null;
    const rating = rawScore !== null && rawScore > 0 && (rawVotes === null || rawVotes > 0)
      ? rawScore
      : null;

    parsed.push({
      id,
      title,
      originalTitle: orig || title,
      year: parseYear(record["date"]),
      rating,
      ratingCount: rawVotes !== null && rawVotes >= 0 ? rawVotes : null,
      url: `https://bgm.tv/subject/${id}`,
    });
  }
  return parsed;
}

/**
 * 调用 Bangumi v0 搜索接口拉取动画（type=2）评分与译名。
 * 单测传入 `fetchImpl` 时隔离全局缓存与熔断器。
 */
export async function searchBangumiSubjects(input: {
  query: string;
  limit?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<BangumiSearchItem[]> {
  const query = input.query.trim();
  if (!query) return [];

  const isCustomFetch = input.fetchImpl !== undefined;
  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const limit = Math.min(20, Math.max(1, input.limit ?? 12));
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cacheKey = `${query.toLowerCase()}::${limit}`;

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
    const response = await fetchFn(`${BANGUMI_SEARCH_URL}?limit=${limit}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "mediary-scout/1.0 (https://github.com/pickarm/mediary-scout)",
      },
      body: JSON.stringify({ keyword: query, filter: { type: [2] } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      if (response.status >= 500 || response.status === 429) {
        if (!isCustomFetch) circuitOpenUntil = Date.now() + CIRCUIT_OPEN_MS;
      }
      return [];
    }
    const data: unknown = await response.json();
    const items = parseBangumiItems(data);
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
