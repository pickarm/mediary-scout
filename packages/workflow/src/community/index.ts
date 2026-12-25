export {
  DEFAULT_COMMUNITY_UNLOCK_BUDGET,
  DEFAULT_HDHIVE_BASE_URL,
  HDHIVE_OFFICIAL_HOSTS,
  buildCommunityTitleKey,
  isCommunitySourceId,
  isDeferredUnlockCandidate,
  normalizeCommunityUnlockBudget,
  parseCommunityUnlockBudgetSetting,
  readCommunityCandidatePayload,
  validateHdhiveBaseUrl,
  validateHdhiveOAuthBrokerUrl,
  validateJuyingBaseUrl,
  type CommunityCandidatePayload,
  type CommunitySourceId,
  type CommunityUnlockBudgetConfig,
  type HdhiveAuthMode,
  type HdhiveConfig,
  type JuyingConfig,
} from "./types.js";

export {
  COMMUNITY_UNLOCK_PENDING_LEASE_MS,
  COMMUNITY_UNLOCK_SCHEMA_ADVISORY_LOCK_KEY,
  DEFAULT_COMMUNITY_UNLOCK_CACHE_TTL_MS,
  InMemoryCommunityUnlockStore,
  PostgresCommunityUnlockStore,
  createPostgresCommunityUnlockStore,
  type BeginOrReuseUnlockInput,
  type BeginOrReuseUnlockResult,
  type CommunityUnlockBlockCode,
  type CommunityUnlockCacheRecord,
  type CommunityUnlockQueryablePool,
  type CommunityUnlockStatus,
  type CommunityUnlockStore,
  type MarkUnlockFailedInput,
  type MarkUnlockSucceededInput,
} from "./unlock-cache-store.js";

export {
  HDHIVE_TOKEN_REFRESH_WINDOW_MS,
  HdhiveAuthError,
  HdhiveAuthManager,
  InMemoryHdhiveTokenStore,
  buildHdhiveAuthBucketKey,
  buildHdhiveOAuthAuthorizeUrl,
  createHdhiveAuthCoordinator,
  exchangeHdhiveOAuthCode,
  getHdhiveAuthCoordinator,
  isHdhiveAuthError,
  parseManualHdhiveTokenInput,
  redactSecretValues,
  type BuildHdhiveOAuthAuthorizeUrlInput,
  type ExchangeHdhiveOAuthCodeInput,
  type HdhiveAuthCoordinator,
  type HdhiveAuthOptions,
  type HdhiveFetchFn,
  type HdhiveHttpResponseLike,
  type HdhiveTokenBundle,
  type HdhiveTokenStore,
} from "./hdhive-auth.js";

export {
  HdhiveClient,
  HdhiveProtocolError,
  HdhiveRequestError,
  normalizeDriveBrand,
  normalizeDriveBrand as normalizeHdhiveDriveBrand,
  type HdhiveClientOptions,
  type HdhiveResourceItem,
  type HdhiveSearchParams,
  type HdhiveUnlockInput,
  type HdhiveUnlockResult,
} from "./hdhive-client.js";

export {
  HdhiveResourceProvider,
  type HdhiveResourceProviderOptions,
} from "./hdhive-provider.js";

export {
  JuyingAuthError,
  JuyingClient,
  JuyingProtocolError,
  JuyingRequestError,
  normalizeJuyingDriveBrand,
  type JuyingAccessResourceResult,
  type JuyingClientOptions,
  type JuyingFetchFn,
  type JuyingMovieMatch,
  type JuyingMovieSearchInput,
  type JuyingResourceItem,
  type JuyingResponseLike,
} from "./juying-client.js";

export {
  JuyingResourceProvider,
  type JuyingResourceProviderOptions,
} from "./juying-provider.js";
