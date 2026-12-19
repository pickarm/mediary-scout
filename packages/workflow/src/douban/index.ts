export {
  DoubanBlockedOrAuthError,
  DoubanClient,
  DoubanClientError,
  parseDoubanCookie,
  parseDoubanRssXml,
  parseSubjectDetailHtml,
  parseWebWishHtml,
  redactDoubanSecrets,
  type DoubanAuthMode,
  type DoubanClientOptions,
  type DoubanConnectionTestResult,
  type DoubanCookieParts,
  type DoubanQrLoginPollResult,
  type DoubanQrLoginSession,
  type DoubanQrLoginStatus,
  type DoubanSubjectDetail,
  type DoubanWishItem,
  type DoubanWishPageResult,
} from "./douban-client.js";

export {
  createAiDoubanDisambiguator,
  parseDoubanSeasonTitle,
  parseSeasonNumberToken,
  resolveDoubanItemToTmdb,
  type DoubanAiDisambiguator,
  type DoubanResolveConfidence,
  type DoubanResolveResult,
  type DoubanResolverPorts,
  type ParsedDoubanSeasonTitle,
} from "./douban-resolver.js";

export {
  DOUBAN_SYNC_SCHEMA_ADVISORY_LOCK_KEY,
  PostgresDoubanSyncStore,
  createPostgresDoubanSyncStore,
  type DoubanSyncStore,
  type DoubanTmdbMapRecord,
  type DoubanWishSyncItemRecord,
  type DoubanWishSyncStatus,
  type LibraryPresenceCheckInput,
  type LibraryPresenceMatchedSource,
  type LibraryPresenceResult,
  type QueryablePool,
} from "./douban-sync-store.js";

export {
  DEFAULT_DOUBAN_FIRST_SYNC_LIMIT,
  DEFAULT_DOUBAN_SYNC_INTERVAL_HOURS,
  DOUBAN_BLOCKED_COOLDOWN_MS,
  DOUBAN_CONSECUTIVE_HIT_STOP_THRESHOLD,
  createDefaultDoubanWishConfig,
  isMaskedDoubanCookieInput,
  maskDoubanConfig,
  mergeDoubanConfigInput,
  syncDoubanWishForAccount,
  type DoubanSyncAccountStatus,
  type DoubanSyncRunReport,
  type DoubanSyncRunSummary,
  type DoubanSyncServicePorts,
  type DoubanWishConfig,
  type DoubanWishConfigPatch,
  type DoubanWishConfigView,
} from "./douban-sync-service.js";

export {
  resetDoubanFrodoSearchStateForTests,
  searchDoubanFrodoMedia,
  type DoubanFrodoSearchItem,
} from "./douban-frodo-search.js";
