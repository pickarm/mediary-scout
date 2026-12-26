// 巡影 v2 前端共享数据结构定义（与 Go 后端 JSON 契约保持严格一致）

export interface ConfigFieldSchema {
  key: string;
  label: string;
  type: "string" | "secret" | "bool" | "number" | "select" | "url" | "json" | "list" | string;
  default?: unknown;
  required?: boolean;
  options?: string[];
  group: string;
  description?: string;
  secret?: boolean;
}

export interface DriveBrandMeta {
  provider: string;
  label: string;
  authKind: string;
  provisionRootId: string;
  writeScope: string;
  supportsMagnet: boolean;
  supportsQrConfirm: boolean;
  assumeChineseSubsFromTitle: boolean;
  resourceProviderKinds: string[];
  requiredCredentialKeys?: string[];
  configSchema?: ConfigFieldSchema[];
}

export interface BoundDriveInfo {
  id?: string;
  provider: string;
  providerUid?: string;
  label?: string;
  uid?: string;
  status?: string;
  bound?: boolean;
  configured?: boolean;
  hasCredential?: boolean;
  frozenReason?: string;
  rootCid?: string;
  spaceTotal?: number | null;
  spaceUsed?: number | null;
  spaceProbedAt?: string | null;
  updatedAt?: string;
}

export interface SettingsValuesResponse {
  values?: Record<string, unknown>;
  drives?: BoundDriveInfo[] | Record<string, BoundDriveInfo>;
}

export interface QRSessionResponse {
  provider?: string;
  sessionId?: string;
  uid?: string;
  imageUrl?: string;
  imageData?: string;
  qrContent?: string;
  userCode?: string;
  verificationUrl?: string;
  expiresAt?: string;
  message?: string;
}

export interface QRPollResponse {
  status: "waiting" | "scanned" | "confirmed" | "expired" | "error" | string;
  uid?: string;
  label?: string;
  message?: string;
  bound?: boolean;
  error?: string;
}

export interface PluginMeta {
  id: string;
  kind: string;
  label: string;
  description?: string;
  defaultOn: boolean;
  redactedKeys?: string[];
  rehearsalOk: boolean;
  configSchema?: ConfigFieldSchema[];
}

export interface JobMeta {
  kind: string;
  label: string;
  trigger: string;
  defaultSeconds?: number;
  maxConcurrency: number;
  rehearsalOk: boolean;
}

export interface ActionSpec {
  name: string;
  title: string;
  description: string;
  method: string;
  paths: string[];
  authLevel: string;
  rehearsalOk: boolean;
  exposeAs: string[];
  params?: ConfigFieldSchema[];
}

export interface NavItem {
  id: string;
  label: string;
  path: string;
  icon: string;
  group: string;
  order: number;
}

export interface RegistrySnapshot {
  drives: DriveBrandMeta[];
  plugins: PluginMeta[];
  jobs: JobMeta[];
  actions: ActionSpec[];
  nav: NavItem[];
}

export interface BootstrapInfo {
  needsBootstrap: boolean;
  multiUser: boolean;
  allowRegistration: boolean;
  disableWebBootstrap: boolean;
}

export interface MigrateStatus {
  detected: boolean;
  alreadyMigrated?: boolean;
  v2Empty?: boolean;
  hasOwnerPassword?: boolean;
  summaryText?: string;
  reason?: string;
  envSummary?: Record<string, unknown>;
}

export interface MigrateReport {
  detected: boolean;
  alreadyMigrated: boolean;
  v2Empty: boolean;
  hasOwnerPassword: boolean;
  ownerUsernames: string[];
  tableCounts: Record<string, number>;
  missingOptionalTables: string[];
  detectedAt: string;
  envSummary?: Record<string, unknown>;
  summaryText: string;
}

export interface MigrateResult {
  importedTables: number;
  rowsByTarget: Record<string, number>;
  warnings?: string[];
  migratedAt: string;
  durationMs: number;
}

export interface WorkItem {
  id: string;
  accountId: string;
  driveId: string;
  mediaType: string;
  tmdbId: number;
  title: string;
  originalTitle?: string;
  year?: number;
  posterPath?: string;
  releaseDate?: string;
  autoAcquire?: boolean;
  status: string;
  seasons?: unknown;
  episodes?: unknown;
  copies?: unknown;
  sources?: unknown;
  extra?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
}

export interface WallResult {
  items: WorkItem[];
  total: number;
  page: number;
  pageSize: number;
  etag?: string;
}

export interface TMDBSeasonSummary {
  seasonNumber: number;
  episodeCount: number;
  latestAiredEpisode?: number;
}

export interface TMDBCastMember {
  id?: number;
  name: string;
  character?: string;
  profilePath?: string;
}

export interface TMDBEpisodePointer {
  seasonNumber: number;
  episodeNumber: number;
}

export interface TMDBShowDetail {
  id?: number;
  tmdbId?: number;
  mediaType?: string;
  name?: string;
  title?: string;
  originalName?: string;
  originalTitle?: string;
  firstAirDate?: string;
  releaseDate?: string;
  year?: number;
  numberOfEpisodes?: number;
  overview?: string;
  posterPath?: string;
  backdropPath?: string;
  lastEpisodeToAir?: TMDBEpisodePointer | null;
  seasons?: TMDBSeasonSummary[];
  genres?: number[];
  genreNames?: string[];
  originCountry?: string[];
  voteAverage?: number | null;
  runtime?: number | null;
  cast?: TMDBCastMember[];
  creators?: string[];
}

export interface SearchResultItem {
  tmdbId: number;
  mediaType: string;
  title: string;
  originalTitle?: string;
  year?: number;
  releaseDate?: string;
  overview?: string;
  posterPath?: string;
  backdropPath?: string;
  voteAverage?: number;
  voteCount?: number;
  inLibrary?: boolean;
  seasons?: TMDBSeasonSummary[];
}

export interface ActivityJob {
  id: string;
  accountId: string;
  driveId?: string;
  workId?: string;
  kind: string;
  status: string;
  priority: number;
  progress?: { percent?: number; label?: string; current?: number; total?: number };
  result?: Record<string, unknown>;
  attempts: number;
  startedAt: string;
  finishedAt?: string;
  updatedAt: string;
}

export interface NotificationMeta {
  unreadCount: number;
  total: number;
}

export interface NotificationItem {
  id: string;
  title?: string;
  message?: string;
  content?: string;
  level?: string;
  kind?: string;
  category?: string;
  read?: boolean;
  createdAt?: string;
}

export interface SchedulerJobStatus {
  kind: string;
  mode: string;
  running: number;
  runCount: number;
  failCount: number;
  skipCount: number;
  wakeCount: number;
  lastRunAt?: string;
  lastDoneAt?: string;
  lastDurationMs: number;
  lastError?: string;
  lastSkipReason?: string;
}

export interface LogEntry {
  id: string;
  timestamp: string;
  dateKey: string;
  level: "info" | "warn" | "error" | string;
  category: string;
  source: string;
  action: string;
  message: string;
  method?: string;
  path?: string;
  statusCode?: number;
  durationMs?: number;
  errorName?: string;
  errorDigest?: string;
  stack?: string;
  context?: Record<string, unknown>;
}

export interface LogStats {
  logDir: string;
  diskEnabled: boolean;
  retentionDays: number;
  todayDateKey: string;
  todayOperationCount: number;
  todayErrorCount: number;
  fileCount: number;
  totalSizeBytes: number;
  maxTotalBytes: number;
  maxFileBytes: number;
  lastWriteError: string;
}

export interface SystemInfo {
  version: string;
  commit: string;
  goVersion: string;
  uptimeSec: number;
  rssMB: number;
  allocMB: number;
  goroutines: number;
  rehearsal: boolean;
  demoMode: boolean;
  jobs?: SchedulerJobStatus[] | null;
  storeStats?: Record<string, unknown>;
  todayLog?: LogStats;
}

export interface SSEEvent {
  id?: string;
  type: string;
  accountId?: string;
  payload?: unknown;
  timestamp?: string;
}

export interface UpdateStatus {
  status?: "available" | "latest" | "unknown" | "offline" | "disabled" | "unreachable" | string;
  state?: string;
  currentVersion?: string;
  currentCommit?: string;
  remoteVersion?: string;
  remoteCommit?: string;
  remoteDigest?: string;
  manifestDigest?: string;
  remoteCreatedAt?: string;
  updateCommand?: string;
  compareUrl?: string;
  reason?: string;
  checkedAt?: string;
  message?: string;
  remote?: {
    ok?: boolean;
    checkedAt?: string;
    version?: string;
    commit?: string;
    manifestDigest?: string;
    fullRef?: string;
  };
  // 向后兼容字段
  hasUpdate?: boolean;
  latestVersion?: string;
  latestCommit?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  mode: "normal" | "setup";
  content: string;
  createdAt: string;
  archived?: boolean;
  conversationId?: string;
  toolHint?: string;
}

export interface CheckinLogRecord {
  id?: string;
  channel: string;
  checkinDate?: string;
  status: string;
  rewardSummary?: string;
  errorMessage?: string;
  manualExternalUrl?: string;
  blockedByRiskPolicy?: boolean;
}

export interface CheckinChannelMeta {
  id: string;
  label: string;
  description?: string;
  automationPolicy?: string;
  enabled?: boolean;
  configured?: boolean;
  todayStatus?: string;
  riskNotice?: string;
  manualExternalUrl?: string;
}

export interface CheckinCalendarDay {
  date: string;
  entries?: Record<string, CheckinLogRecord | null>;
  status?: string;
  channels?: string[];
  label?: string;
}

export interface CheckinCalendarView {
  days?: number;
  timeZone?: string;
  todayDate?: string;
  channels?: CheckinChannelMeta[];
  dates?: CheckinCalendarDay[];
  summary?: {
    totalSuccessToday?: number;
    enabledCount?: number;
    streakDaysByChannel?: Record<string, number>;
  };
}

export interface StrmRootResponse {
  ok: boolean;
  strmRootDir: string;
  strmRoot?: string;
  configuredRoot?: string;
  strmRootSource?: "setting" | "env" | "default";
  envDefaultStrmRoot?: string;
  sentinelHealthy?: boolean;
  sentinelMessage?: string;
  canEdit?: boolean;
  error?: string;
}

export interface StrmMappingItem {
  id: string;
  connectedStorageId?: string;
  storageLabel?: string;
  mediaKind?: string;
  remoteRootId?: string;
  remoteRootPath?: string;
  openlistPath: string;
  localSubpath: string;
  embyPathPrefix?: string;
  copySubtitles?: boolean;
  uploadScrapedToCloud?: boolean;
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface SystemLogMeta {
  unreadCount: number;
  latestAt?: string | null;
  latestSummary?: string | null;
  totalRecentErrors?: number;
}
