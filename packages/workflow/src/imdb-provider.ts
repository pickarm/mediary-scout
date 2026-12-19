/**
 * IMDb 免 Key 极速搜索与批量 GraphQL 评分客户端（借鉴 MoviePilot 免 Key 方案）。
 * 内置 10 分钟内存缓存与 5 分钟故障熔断器；任何异常静默返回空数组。
 */

export interface ImdbRatedTitle {
  id: string;
  title: string;
  originalTitle: string;
  year: number | null;
  mediaType: "movie" | "tv" | "unknown";
  rating: number | null;
  ratingCount: number | null;
  url: string;
}

const IMDB_SUGGESTION_BASE = "https://v2.sg.media-imdb.com/suggestion/x";
const IMDB_GRAPHQL_URL = "https://caching.graphql.imdb.com/";
const IMDB_ID_RE = /^tt\d+$/i;
const MOVIE_TYPES = new Set(["movie", "tvMovie"]);
const TV_TYPES = new Set(["tvSeries", "tvMiniSeries", "tvSpecial", "tvShort"]);

const BATCH_RATINGS_QUERY = `query BatchRatings($ids: [ID!]!) {
  titles(ids: $ids) {
    id
    titleText { text }
    originalTitleText { text }
    releaseYear { year }
    titleType { id }
    ratingsSummary { aggregateRating voteCount }
  }
}`;

const DEFAULT_SUGGEST_TIMEOUT_MS = 1800;
const DEFAULT_GQL_TIMEOUT_MS = 2500;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 300;
const CIRCUIT_OPEN_MS = 5 * 60 * 1000;

const ratingCache = new Map<string, { item: ImdbRatedTitle | null; expiresAt: number }>();
const suggestionCache = new Map<string, { ids: string[]; expiresAt: number }>();
let circuitOpenUntil = 0;

export function resetImdbSearchStateForTests(): void {
  ratingCache.clear();
  suggestionCache.clear();
  circuitOpenUntil = 0;
}

function writeLimitedCache<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.size >= CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function parseMediaType(typeId: unknown): ImdbRatedTitle["mediaType"] {
  if (typeof typeId !== "string") return "unknown";
  if (MOVIE_TYPES.has(typeId)) return "movie";
  if (TV_TYPES.has(typeId)) return "tv";
  return "unknown";
}

function parseGraphqlTitle(entry: unknown): ImdbRatedTitle | null {
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  const id = typeof record["id"] === "string" ? record["id"].trim().toLowerCase() : "";
  if (!IMDB_ID_RE.test(id)) return null;

  const titleText =
    record["titleText"] && typeof record["titleText"] === "object"
      ? (record["titleText"] as Record<string, unknown>)["text"]
      : null;
  const originalTitleText =
    record["originalTitleText"] && typeof record["originalTitleText"] === "object"
      ? (record["originalTitleText"] as Record<string, unknown>)["text"]
      : null;
  const title = typeof titleText === "string" ? titleText.trim() : "";
  const originalTitle = typeof originalTitleText === "string" ? originalTitleText.trim() : title;

  const releaseYear =
    record["releaseYear"] && typeof record["releaseYear"] === "object"
      ? (record["releaseYear"] as Record<string, unknown>)["year"]
      : null;
  const year = typeof releaseYear === "number" && Number.isFinite(releaseYear) ? Math.trunc(releaseYear) : null;

  const titleTypeId =
    record["titleType"] && typeof record["titleType"] === "object"
      ? (record["titleType"] as Record<string, unknown>)["id"]
      : null;

  const summary =
    record["ratingsSummary"] && typeof record["ratingsSummary"] === "object"
      ? (record["ratingsSummary"] as Record<string, unknown>)
      : null;
  const rawRating =
    typeof summary?.["aggregateRating"] === "number" && Number.isFinite(summary["aggregateRating"])
      ? summary["aggregateRating"]
      : null;
  const rawCount =
    typeof summary?.["voteCount"] === "number" && Number.isFinite(summary["voteCount"])
      ? Math.trunc(summary["voteCount"])
      : null;
  const rating = rawRating !== null && rawRating > 0 && (rawCount === null || rawCount > 0)
    ? rawRating
    : null;

  return {
    id,
    title: title || originalTitle,
    originalTitle: originalTitle || title,
    year,
    mediaType: parseMediaType(titleTypeId),
    rating,
    ratingCount: rawCount !== null && rawCount >= 0 ? rawCount : null,
    url: `https://www.imdb.com/title/${id}/`,
  };
}

/** 批量通过 IMDb GraphQL 一次拉取最多 24 个 tt 编号的评分与基础信息。 */
export async function fetchImdbRatingsByIds(input: {
  ids: readonly string[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<ImdbRatedTitle[]> {
  const isCustomFetch = input.fetchImpl !== undefined;
  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_GQL_TIMEOUT_MS;

  const uniqueIds = [
    ...new Set(
      input.ids
        .map((id) => id.trim().toLowerCase())
        .filter((id) => IMDB_ID_RE.test(id)),
    ),
  ].slice(0, 24);
  if (uniqueIds.length === 0) return [];

  if (!isCustomFetch && Date.now() < circuitOpenUntil) {
    return [];
  }

  const results: ImdbRatedTitle[] = [];
  const missingIds: string[] = [];
  const now = Date.now();

  if (!isCustomFetch) {
    for (const id of uniqueIds) {
      const hit = ratingCache.get(id);
      if (hit && hit.expiresAt > now) {
        if (hit.item) results.push(hit.item);
      } else {
        missingIds.push(id);
      }
    }
  } else {
    missingIds.push(...uniqueIds);
  }

  if (missingIds.length === 0) {
    return results;
  }

  try {
    const response = await fetchFn(IMDB_GRAPHQL_URL, {
      method: "POST",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; mediary-scout/1.0)",
        Accept: "application/graphql+json, application/json",
        "Content-Type": "application/json",
        "x-imdb-client-name": "imdb-web-next-localized",
      },
      body: JSON.stringify({
        query: BATCH_RATINGS_QUERY,
        variables: { ids: missingIds },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      if (response.status >= 500 || response.status === 429) {
        if (!isCustomFetch) circuitOpenUntil = Date.now() + CIRCUIT_OPEN_MS;
      }
      return results;
    }
    const payload: unknown = await response.json();
    if (!payload || typeof payload !== "object") return results;
    const errors = (payload as { errors?: unknown }).errors;
    if (Array.isArray(errors) && errors.length > 0) {
      return results;
    }
    const titles = (payload as { data?: { titles?: unknown } }).data?.titles;
    if (!Array.isArray(titles)) return results;

    const seen = new Set<string>();
    for (const entry of titles) {
      const parsed = parseGraphqlTitle(entry);
      if (!parsed) continue;
      seen.add(parsed.id);
      results.push(parsed);
      if (!isCustomFetch) {
        writeLimitedCache(ratingCache, parsed.id, { item: parsed, expiresAt: Date.now() + CACHE_TTL_MS });
      }
    }
    if (!isCustomFetch) {
      for (const id of missingIds) {
        if (!seen.has(id)) {
          writeLimitedCache(ratingCache, id, { item: null, expiresAt: Date.now() + CACHE_TTL_MS });
        }
      }
    }
    return results;
  } catch {
    if (!isCustomFetch) {
      circuitOpenUntil = Date.now() + CIRCUIT_OPEN_MS;
    }
    return results;
  }
}

async function fetchSuggestionIds(
  term: string,
  timeoutMs: number,
  fetchFn: typeof fetch,
  isCustomFetch: boolean,
): Promise<string[]> {
  const key = term.trim().toLowerCase();
  if (!key) return [];
  if (!isCustomFetch) {
    const cached = suggestionCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.ids;
    }
  }
  const response = await fetchFn(`${IMDB_SUGGESTION_BASE}/${encodeURIComponent(term.trim())}.json`, {
    method: "GET",
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; mediary-scout/1.0)",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) return [];
  const data: unknown = await response.json();
  const list = data && typeof data === "object" ? (data as { d?: unknown }).d : null;
  if (!Array.isArray(list)) return [];
  const ids: string[] = [];
  for (const item of list.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const rawId = (item as { id?: unknown }).id;
    if (typeof rawId === "string" && IMDB_ID_RE.test(rawId.trim())) {
      ids.push(rawId.trim().toLowerCase());
    }
  }
  if (!isCustomFetch) {
    writeLimitedCache(suggestionCache, key, { ids, expiresAt: Date.now() + CACHE_TTL_MS });
  }
  return ids;
}

/** 并发通过多个搜索词获取候选 IMDb ID，再用 1 次 GraphQL 请求批量拉取评分。 */
export async function searchImdbRatingsByTerms(input: {
  terms: readonly string[];
  maxTerms?: number;
  maxIds?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<ImdbRatedTitle[]> {
  const isCustomFetch = input.fetchImpl !== undefined;
  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  if (!isCustomFetch && Date.now() < circuitOpenUntil) {
    return [];
  }

  const maxTerms = Math.max(1, Math.min(8, input.maxTerms ?? 5));
  const maxIds = Math.max(1, Math.min(24, input.maxIds ?? 20));
  const seenTerms = new Set<string>();
  const uniqueTerms: string[] = [];
  for (const raw of input.terms) {
    const trimmed = raw.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seenTerms.has(key)) continue;
    seenTerms.add(key);
    uniqueTerms.push(trimmed);
    if (uniqueTerms.length >= maxTerms) break;
  }
  if (uniqueTerms.length === 0) return [];

  const suggestTimeout = Math.min(DEFAULT_SUGGEST_TIMEOUT_MS, input.timeoutMs ?? DEFAULT_SUGGEST_TIMEOUT_MS);
  const outcomes = await Promise.allSettled(
    uniqueTerms.map((term) => fetchSuggestionIds(term, suggestTimeout, fetchFn, isCustomFetch)),
  );
  const idSet = new Set<string>();
  for (const outcome of outcomes) {
    if (outcome.status !== "fulfilled") continue;
    for (const id of outcome.value) {
      idSet.add(id);
      if (idSet.size >= maxIds) break;
    }
    if (idSet.size >= maxIds) break;
  }
  if (idSet.size === 0) return [];

  return fetchImdbRatingsByIds({
    ids: [...idSet],
    timeoutMs: input.timeoutMs ?? DEFAULT_GQL_TIMEOUT_MS,
    ...(isCustomFetch ? { fetchImpl: fetchFn } : {}),
  });
}
