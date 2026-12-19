import {
  createTmdbSearchProvider,
  getSearchPageView,
  InMemoryMediaSearchCache,
  MultiSourceSearchProvider,
  resolveTitles,
  type MediaSearchCache,
  type MediaSearchCandidate,
  type MediaSearchProvider,
  type SearchInterpretationCache,
  type SearchPageView,
} from "@media-track/workflow";
import { demoMediaSearchProvider } from "./demo-candidates";
import { InMemoryJsonCache, PostgresMediaSearchCache, SearchInterpretationCacheAdapter } from "./tmdb-cache";
import {
  ensureDemoSeeded,
  getAccountScopedSettings,
  getActiveWorkspaceScope,
  getAgentModelForSearch,
  getCurrentAccountId,
  getTmdbAccesses,
  getWorkflowRepository,
  postgresConnectionString,
  resolveTitleResearchOptions,
} from "./workflow-runtime";

const L1_SEARCH_CACHE_MAX_ENTRIES = 200;
const L1_SEARCH_CACHE_TTL_MS = 10 * 60 * 1000; // 10 min

/**
 * L1 进程内 LRU 缓存 + Singleflight 并发读合并，外包 L2 Postgres 持久缓存（6h）。
 * 二次搜索与获取中 5 秒轮询直接内存毫秒级命中。
 */
class TieredMediaSearchCache implements MediaSearchCache {
  private readonly l1 = new Map<string, { value: MediaSearchCandidate[]; expiresAt: number }>();
  private readonly inflight = new Map<string, Promise<MediaSearchCandidate[] | null>>();

  constructor(private readonly l2: MediaSearchCache) {}

  private normalizeKey(query: string): string {
    return query.trim().toLowerCase();
  }

  async get(query: string): Promise<MediaSearchCandidate[] | null> {
    const key = this.normalizeKey(query);
    const hit = this.l1.get(key);
    if (hit) {
      if (hit.expiresAt > Date.now()) {
        // 刷新 LRU 顺序
        this.l1.delete(key);
        this.l1.set(key, hit);
        return structuredClone(hit.value);
      }
      this.l1.delete(key);
    }

    const pending = this.inflight.get(key);
    if (pending) {
      const value = await pending;
      return value ? structuredClone(value) : null;
    }

    const load = this.l2.get(query).then((value) => {
      if (value) {
        this.writeL1(key, value);
      }
      return value;
    });
    this.inflight.set(key, load);
    try {
      const result = await load;
      return result ? structuredClone(result) : null;
    } finally {
      this.inflight.delete(key);
    }
  }

  async set(query: string, candidates: MediaSearchCandidate[]): Promise<void> {
    const key = this.normalizeKey(query);
    this.writeL1(key, candidates);
    await this.l2.set(query, candidates);
  }

  private writeL1(key: string, candidates: MediaSearchCandidate[]): void {
    this.l1.delete(key);
    if (this.l1.size >= L1_SEARCH_CACHE_MAX_ENTRIES) {
      const oldestKey = this.l1.keys().next().value;
      if (oldestKey !== undefined) {
        this.l1.delete(oldestKey);
      }
    }
    this.l1.set(key, {
      value: structuredClone(candidates),
      expiresAt: Date.now() + L1_SEARCH_CACHE_TTL_MS,
    });
  }
}

let demoSearchCache: InMemoryMediaSearchCache | null = null;
let durableSearchCache: PostgresMediaSearchCache | null = null;
let tieredSearchCache: TieredMediaSearchCache | null = null;
// Desktop (SQLite) build: no Postgres, so the durable cache degrades to in-memory
// (a lost cache on restart is fine — a 2nd SQLite schema isn't worth it).
let sqliteSearchCache: InMemoryMediaSearchCache | null = null;
// Description → title memory (see SearchInterpretationCache): the search page
// re-renders every 5s while an acquisition runs, so this must outlive one render.
let interpretationCache: SearchInterpretationCache | null = null;
// 相同查询词冷启动并发搜片合并，防止同时触发多组四源请求穿透外部接口。
const inflightSearches = new Map<string, Promise<MediaSearchCandidate[]>>();

export async function getSearchView(query: string, storageId?: string): Promise<SearchPageView> {
  const repository = getWorkflowRepository();
  await ensureDemoSeeded(repository);
  // Tree model: scope a movie's 已获取/获取 state to the active drive — obtained on
  // one drive must stay acquirable on another's workspace.
  const scope = await getActiveWorkspaceScope(storageId);
  const liveTmdb = process.env.MEDIA_TRACK_SEARCH_PROVIDER === "tmdb";
  const settings = liveTmdb ? getAccountScopedSettings(await getCurrentAccountId()) : null;
  const searchModel = settings ? await getAgentModelForSearch(settings) : null;
  return getSearchPageView({
    query,
    provider: await getMediaSearchProvider(),
    cache: getSearchCache(),
    repository,
    scope,
    // Only pass resolveTitles when the account actually has a BYO model
    // configured — otherwise an unconfigured search would cache `{ title: null }`
    // and block resolution even after the user configures a model.
    ...(liveTmdb
      ? {
          interpretations: getInterpretationCache(),
          ...(searchModel && settings
            ? { resolveTitles: (descriptive: string) => resolveSearchTitlesWithModel(descriptive, searchModel, settings) }
            : {}),
        }
      : {}),
  });
}

/** Postgres-backed in production, in-memory on the desktop (SQLite) build/demo. */
function getInterpretationCache(): SearchInterpretationCache {
  if (interpretationCache) return interpretationCache;
  const store =
    process.env.MEDIA_TRACK_SQLITE_PATH?.trim() || process.env.MEDIA_TRACK_SEARCH_PROVIDER !== "tmdb"
      ? new InMemoryJsonCache()
      : (durableSearchCache ??= new PostgresMediaSearchCache({ connectionString: postgresConnectionString() }));
  interpretationCache = new SearchInterpretationCacheAdapter(store);
  return interpretationCache;
}

/**
 * Turn "男主带小绿瓶修仙的国漫" / "咒术回战 死灭回游" into real titles with the
 * ACCOUNT'S OWN model (Settings → AI 模型), plus web search that routes to
 * DeepSeek's own engine when that is their endpoint. Best-effort: a missing
 * model, a timeout or a bad answer just means "no extra titles".
 */
async function resolveSearchTitlesWithModel(
  query: string,
  model: NonNullable<Awaited<ReturnType<typeof getAgentModelForSearch>>>,
  settings: ReturnType<typeof getAccountScopedSettings>,
): Promise<string[]> {
  const web = await resolveTitleResearchOptions(settings);
  // 15s covers one web search (12s) plus the model call. The page is already
  // inside Suspense, and only a zero-result search pays this at all.
  return resolveTitles({ query, model, web: web.web, timeoutMs: 15_000 });
}

function getSearchCache(): MediaSearchCache {
  // Live TMDB searches use L1 in-memory LRU (10m) + L2 durable Postgres (6h) so
  // repeated browsing and 5s polling answer in <1ms without an API storm; desktop
  // (SQLite) and demo stay in-memory.
  if (process.env.MEDIA_TRACK_SEARCH_PROVIDER === "tmdb") {
    // Desktop (SQLite) build has no Postgres — calling postgresConnectionString()
    // would throw, so degrade the durable cache to in-memory instead.
    if (process.env.MEDIA_TRACK_SQLITE_PATH?.trim()) {
      return (sqliteSearchCache ??= new InMemoryMediaSearchCache());
    }
    durableSearchCache ??= new PostgresMediaSearchCache({ connectionString: postgresConnectionString() });
    tieredSearchCache ??= new TieredMediaSearchCache(durableSearchCache);
    return tieredSearchCache;
  }
  demoSearchCache ??= new InMemoryMediaSearchCache();
  return demoSearchCache;
}

async function getMediaSearchProvider(): Promise<MediaSearchProvider> {
  if (process.env.MEDIA_TRACK_SEARCH_PROVIDER !== "tmdb") {
    return demoMediaSearchProvider;
  }
  // Built per-call scoped to the current account (its TMDB key → global → proxy),
  // not module-cached — a singleton would lock to the first account's key.
  const accountId = await getCurrentAccountId();
  const accesses = await getTmdbAccesses(getAccountScopedSettings(accountId));
  const multiSource = new MultiSourceSearchProvider({
    tmdbProvider: createTmdbSearchProvider(accesses, { maxResults: 60, tvDetailsLimit: 8 }),
    maxResults: 60,
  });
  return {
    searchMedia: (input) => multiSource.searchMedia(input),
    searchMediaWithPeople: async (input) => {
      const key = `${accountId}:${input.query.trim().toLowerCase()}`;
      const pending = inflightSearches.get(key);
      if (pending) {
        return structuredClone(await pending);
      }
      const run = multiSource.searchMediaWithPeople(input);
      inflightSearches.set(key, run);
      try {
        return structuredClone(await run);
      } finally {
        inflightSearches.delete(key);
      }
    },
  };
}
