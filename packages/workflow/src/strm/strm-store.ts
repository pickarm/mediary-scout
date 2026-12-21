/**
 * 巡影「STRM 与刮削」PostgreSQL 6 张核心表持久化与敏感字段对称加密模块。
 *
 * - 使用独立事务锁常量 `STRM_SCHEMA_ADVISORY_LOCK_KEY = 4_011_989_153`（严禁复用 4_011_989_141..152）
 * - 所有新建 `pg.Pool` 强制挂载 `pool.on("error", () => {})`
 * - 6 张核心表：`strm_settings`、`strm_directory_mappings`、`strm_entries`、
 *   `strm_scrape_records`、`strm_conflicts`、`strm_delete_events`
 * - 敏感凭据采用 AES-256-GCM 认证加密，密钥优先派生自 `MEDIA_TRACK_SECRET_KEY`，
 *   次选 `MEDIA_TRACK_SESSION_SECRET` 或 `app_settings.session_secret`（与会话密钥同源）。
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import pg, { type Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import { initializeWorkflowPostgresSchema } from "../postgres.js";
import {
  DEFAULT_STRM_RATING_PRIORITY,
  createDefaultStrmArtworkOptions,
  createDefaultStrmScraperConfig,
  createDefaultStrmSettings,
  type StrmArtworkOptions,
  type StrmConflictRecord,
  type StrmConflictSide,
  type StrmConflictStatus,
  type StrmDeleteEventRecord,
  type StrmDeleteEventSource,
  type StrmDeleteEventStatus,
  type StrmDeleteSyncMode,
  type StrmDirectoryIndexEntry,
  type StrmDirectoryIndexRecord,
  type StrmDirectoryMapping,
  type StrmEntryCloudUploadStatus,
  type StrmEntryRecord,
  type StrmEntryScrapeStatus,
  type StrmEntryStatus,
  type StrmMediaKind,
  type StrmMediaType,
  type StrmOpenListAuthMode,
  type StrmOverviewCounts,
  type StrmScrapeExternalIds,
  type StrmScrapeRatingEntry,
  type StrmScrapeRecord,
  type StrmScraperConfig,
  type StrmSettingsRecord,
  type StrmSettingsView,
  type StrmUrlEncodingMode,
} from "./types.js";

/** STRM 建表专用 PostgreSQL 事务级咨询锁常量。 */
export const STRM_SCHEMA_ADVISORY_LOCK_KEY = 4_011_989_153;

const SESSION_SECRET_SETTING_KEY = "session_secret";
const SECRET_CIPHER_PREFIX = "enc:v1:";
const SECRET_KEY_DERIVATION_DOMAIN = "xunying:strm-secret:v1:";
const AES_GCM_IV_BYTES = 12;
const AES_GCM_AUTH_TAG_BYTES = 16;

export interface StrmQueryExecutor {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<R>>;
}

export interface StrmPoolLike extends StrmQueryExecutor {
  connect(): Promise<PoolClient>;
  end?: () => Promise<void>;
}

export type StrmQueryable = StrmQueryExecutor;

function isConnectablePool(db: StrmQueryable): db is StrmPoolLike {
  return (
    !("release" in db) &&
    "connect" in db &&
    typeof (db as { connect?: unknown }).connect === "function"
  );
}

export interface StrmEntryListOptions {
  mappingId?: string;
  connectedStorageId?: string;
  status?: StrmEntryStatus;
  scrapeStatus?: StrmEntryScrapeStatus;
  cloudUploadStatus?: StrmEntryCloudUploadStatus;
  mediaType?: StrmMediaType;
  tmdbId?: number;
  limit?: number;
  offset?: number;
}

export interface StrmEntryStatusPatch {
  status?: StrmEntryStatus;
  scrapeStatus?: StrmEntryScrapeStatus;
  cloudUploadStatus?: StrmEntryCloudUploadStatus;
  strmHash?: string;
  lastSeenAt?: string;
  updatedAt?: string;
}

export interface StrmDeleteEventStatusPatch {
  status: StrmDeleteEventStatus;
  expectedStatus?: StrmDeleteEventStatus | readonly StrmDeleteEventStatus[];
  fuseReason?: string | null;
  errorMessage?: string | null;
  resolvedAt?: string | null;
  updatedAt?: string;
}

export interface StrmStore {
  ensureSchema(): Promise<void>;
  withTransaction<T>(fn: (txStore: StrmStore) => Promise<T>): Promise<T>;
  resolveMasterSecret(): Promise<string>;
  close(): Promise<void>;

  // strm_settings
  findSettings(accountId: string): Promise<StrmSettingsRecord | null>;
  getSettings(accountId: string): Promise<StrmSettingsRecord>;
  upsertSettings(record: StrmSettingsRecord): Promise<StrmSettingsRecord>;
  getSettingsView(accountId: string): Promise<StrmSettingsView>;

  // strm_directory_mappings
  listMappings(
    accountId: string,
    opts?: { enabledOnly?: boolean; connectedStorageId?: string },
  ): Promise<StrmDirectoryMapping[]>;
  getMapping(accountId: string, mappingId: string): Promise<StrmDirectoryMapping | null>;
  upsertMapping(mapping: StrmDirectoryMapping): Promise<StrmDirectoryMapping>;
  deleteMapping(accountId: string, mappingId: string): Promise<boolean>;

  // strm_entries
  getEntry(accountId: string, entryId: string): Promise<StrmEntryRecord | null>;
  getEntryByLocalPath(accountId: string, localStrmPath: string): Promise<StrmEntryRecord | null>;
  listEntries(accountId: string, opts?: StrmEntryListOptions): Promise<StrmEntryRecord[]>;
  findEntriesByMedia(
    accountId: string,
    mediaType: StrmMediaType,
    tmdbId: number,
    opts?: { seasonNumber?: number | null; status?: StrmEntryStatus },
  ): Promise<StrmEntryRecord[]>;
  upsertEntry(entry: StrmEntryRecord): Promise<StrmEntryRecord>;
  relocateEntry?(
    accountId: string,
    entryId: string,
    patch: {
      localStrmPath: string;
      openlistPath: string;
      strmHash: string;
      updatedAt?: string;
    },
  ): Promise<StrmEntryRecord | null>;
  updateEntryStatus(
    accountId: string,
    entryId: string,
    patch: StrmEntryStatusPatch,
  ): Promise<StrmEntryRecord | null>;
  markEntriesStatusByIds(
    accountId: string,
    entryIds: readonly string[],
    status: StrmEntryStatus,
    updatedAt?: string,
  ): Promise<number>;
  touchEntriesLastSeen?(
    accountId: string,
    entryIds: readonly string[],
    lastSeenAt: string,
  ): Promise<number>;
  listDirectoryIndex?(
    accountId: string,
    mappingId: string,
  ): Promise<StrmDirectoryIndexRecord[]>;
  upsertDirectoryIndexBatch?(
    accountId: string,
    mappingId: string,
    records: readonly Omit<StrmDirectoryIndexRecord, "accountId" | "mappingId">[],
  ): Promise<void>;
  deleteDirectoryIndexByMapping?(
    accountId: string,
    mappingId: string,
  ): Promise<number>;
  deleteEntry(accountId: string, entryId: string): Promise<boolean>;

  // strm_scrape_records
  getScrapeRecord(
    accountId: string,
    mediaType: StrmMediaType,
    tmdbId: number,
  ): Promise<StrmScrapeRecord | null>;
  upsertScrapeRecord(record: StrmScrapeRecord): Promise<StrmScrapeRecord>;
  deleteScrapeRecord(
    accountId: string,
    mediaType: StrmMediaType,
    tmdbId: number,
  ): Promise<boolean>;

  // strm_conflicts
  getConflict(accountId: string, conflictId: string): Promise<StrmConflictRecord | null>;
  findPendingConflictByIdentity(
    accountId: string,
    identityKey: string,
  ): Promise<StrmConflictRecord | null>;
  listConflicts(
    accountId: string,
    opts?: { status?: StrmConflictStatus | "all"; limit?: number },
  ): Promise<StrmConflictRecord[]>;
  upsertConflict(conflict: StrmConflictRecord): Promise<StrmConflictRecord>;
  resolveConflict(
    accountId: string,
    conflictId: string,
    status: Exclude<StrmConflictStatus, "pending">,
    resolvedAt?: string,
  ): Promise<StrmConflictRecord | null>;

  // strm_delete_events
  getDeleteEvent(accountId: string, eventId: string): Promise<StrmDeleteEventRecord | null>;
  findActiveDeleteEventByPath(
    accountId: string,
    localStrmPath: string,
  ): Promise<StrmDeleteEventRecord | null>;
  listDeleteEvents(
    accountId: string,
    opts?: {
      status?: StrmDeleteEventStatus | readonly StrmDeleteEventStatus[] | "pending" | "all";
      limit?: number;
    },
  ): Promise<StrmDeleteEventRecord[]>;
  countRecentDeleteEvents(accountId: string, sinceIso: string): Promise<number>;
  createDeleteEvent(event: StrmDeleteEventRecord): Promise<StrmDeleteEventRecord>;
  updateDeleteEventStatus(
    accountId: string,
    eventId: string,
    patch: StrmDeleteEventStatusPatch,
  ): Promise<StrmDeleteEventRecord | null>;

  // 概览统计
  getOverviewCounts(accountId: string): Promise<StrmOverviewCounts>;
}

const STRM_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS strm_settings (
    account_id text PRIMARY KEY,
    enabled boolean NOT NULL DEFAULT false,
    openlist_base_url text NOT NULL DEFAULT '',
    openlist_auth_mode text NOT NULL DEFAULT 'token',
    openlist_username text NOT NULL DEFAULT '',
    openlist_token_encrypted text,
    openlist_password_encrypted text,
    play_url_prefix text NOT NULL DEFAULT '',
    url_encoding_mode text NOT NULL DEFAULT 'segment',
    daily_reconcile_enabled boolean NOT NULL DEFAULT true,
    daily_reconcile_hour integer NOT NULL DEFAULT 4,
    cloud_missing_abort_threshold_count integer NOT NULL DEFAULT 10,
    cloud_missing_abort_threshold_ratio double precision NOT NULL DEFAULT 0.15,
    delete_sync_mode text NOT NULL DEFAULT 'approval',
    delete_batch_fuse_count integer NOT NULL DEFAULT 10,
    delete_delay_seconds integer NOT NULL DEFAULT 15,
    emby_webhook_secret_encrypted text,
    scraper_config jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at text NOT NULL
  );

  CREATE TABLE IF NOT EXISTS strm_directory_mappings (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    connected_storage_id text NOT NULL,
    storage_label text NOT NULL DEFAULT '',
    remote_root_id text,
    remote_root_path text NOT NULL DEFAULT '',
    openlist_path text NOT NULL,
    local_subpath text NOT NULL,
    emby_path_prefix text NOT NULL DEFAULT '',
    media_kind text NOT NULL DEFAULT 'mixed',
    copy_subtitles boolean NOT NULL DEFAULT true,
    upload_scraped_to_cloud boolean NOT NULL DEFAULT false,
    enabled boolean NOT NULL DEFAULT true,
    created_at text NOT NULL,
    updated_at text NOT NULL,
    UNIQUE (account_id, local_subpath)
  );
  CREATE INDEX IF NOT EXISTS idx_strm_directory_mappings_account
    ON strm_directory_mappings (account_id, enabled, created_at);
  CREATE INDEX IF NOT EXISTS idx_strm_directory_mappings_storage
    ON strm_directory_mappings (account_id, connected_storage_id);

  CREATE TABLE IF NOT EXISTS strm_entries (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    mapping_id text NOT NULL,
    connected_storage_id text NOT NULL,
    remote_file_id text,
    remote_path text NOT NULL,
    openlist_path text NOT NULL,
    local_strm_path text NOT NULL,
    file_size_bytes bigint,
    tmdb_id integer,
    media_type text,
    title text,
    year integer,
    season_number integer,
    episode_codes jsonb NOT NULL DEFAULT '[]'::jsonb,
    strm_hash text NOT NULL,
    scrape_status text NOT NULL DEFAULT 'pending',
    cloud_upload_status text NOT NULL DEFAULT 'none',
    status text NOT NULL DEFAULT 'active',
    last_seen_at text NOT NULL,
    created_at text NOT NULL,
    updated_at text NOT NULL,
    UNIQUE (account_id, local_strm_path)
  );
  CREATE INDEX IF NOT EXISTS idx_strm_entries_account_mapping_status
    ON strm_entries (account_id, mapping_id, status);
  CREATE INDEX IF NOT EXISTS idx_strm_entries_account_media
    ON strm_entries (account_id, media_type, tmdb_id, season_number);
  CREATE INDEX IF NOT EXISTS idx_strm_entries_account_storage_file
    ON strm_entries (account_id, connected_storage_id, remote_file_id);
  CREATE INDEX IF NOT EXISTS idx_strm_entries_account_scrape
    ON strm_entries (account_id, status, scrape_status);

  CREATE TABLE IF NOT EXISTS strm_scrape_records (
    account_id text NOT NULL,
    media_type text NOT NULL,
    tmdb_id integer NOT NULL,
    metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    ratings_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    external_ids_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    written_files jsonb NOT NULL DEFAULT '[]'::jsonb,
    updated_at text NOT NULL,
    PRIMARY KEY (account_id, media_type, tmdb_id)
  );
  CREATE INDEX IF NOT EXISTS idx_strm_scrape_records_account_updated
    ON strm_scrape_records (account_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS strm_conflicts (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    identity_key text NOT NULL,
    media_type text NOT NULL,
    tmdb_id integer,
    title text NOT NULL,
    year integer,
    season_number integer,
    episode_code text,
    existing_side jsonb NOT NULL,
    incoming_side jsonb NOT NULL,
    status text NOT NULL DEFAULT 'pending',
    resolved_at text,
    created_at text NOT NULL,
    updated_at text NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_strm_conflicts_account_identity_pending
    ON strm_conflicts (account_id, identity_key)
    WHERE status = 'pending';
  CREATE INDEX IF NOT EXISTS idx_strm_conflicts_account_status
    ON strm_conflicts (account_id, status, updated_at DESC);

  CREATE TABLE IF NOT EXISTS strm_delete_events (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    entry_id text,
    source text NOT NULL,
    local_strm_path text NOT NULL,
    connected_storage_id text NOT NULL,
    remote_file_id text,
    remote_path text NOT NULL,
    openlist_path text NOT NULL,
    media_title text,
    status text NOT NULL,
    fuse_reason text,
    error_message text,
    detected_at text NOT NULL,
    resolved_at text,
    updated_at text NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_strm_delete_events_account_status
    ON strm_delete_events (account_id, status, detected_at DESC);
  CREATE INDEX IF NOT EXISTS idx_strm_delete_events_account_entry
    ON strm_delete_events (account_id, entry_id);
  CREATE INDEX IF NOT EXISTS idx_strm_delete_events_account_path
    ON strm_delete_events (account_id, local_strm_path, status);

  CREATE TABLE IF NOT EXISTS strm_directory_index (
    account_id text NOT NULL,
    mapping_id text NOT NULL,
    dir_path text NOT NULL,
    dir_modified text NOT NULL DEFAULT '',
    entries_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    indexed_at text NOT NULL,
    PRIMARY KEY (account_id, mapping_id, dir_path)
  );
  CREATE INDEX IF NOT EXISTS idx_strm_directory_index_mapping
    ON strm_directory_index (account_id, mapping_id, indexed_at DESC);
`;

function resolveEnvMasterSecret(explicitMasterSecret?: string): string {
  const candidate =
    explicitMasterSecret?.trim() ||
    process.env.MEDIA_TRACK_SECRET_KEY?.trim() ||
    process.env.MEDIA_TRACK_SESSION_SECRET?.trim() ||
    "";
  if (!candidate) {
    throw new Error(
      "缺少敏感凭据加解密主密钥：请配置 MEDIA_TRACK_SECRET_KEY 或通过 StrmStore.resolveMasterSecret() 获取数据库同源密钥。",
    );
  }
  return candidate;
}

function deriveAes256Key(masterSecret: string): Buffer {
  return createHash("sha256")
    .update(SECRET_KEY_DERIVATION_DOMAIN)
    .update(masterSecret)
    .digest();
}

/**
 * 使用 AES-256-GCM 对敏感凭据（令牌/密码/API Key/Webhook 密钥）对称加密。
 * 密文格式：`enc:v1:<ivHex>:<authTagHex>:<cipherHex>`。
 */
export function encryptStrmSecret(plaintext: string, masterSecret?: string): string {
  const key = deriveAes256Key(resolveEnvMasterSecret(masterSecret));
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${SECRET_CIPHER_PREFIX}${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

const SETTINGS_SELECT_COLUMNS = `account_id, enabled, openlist_base_url, openlist_auth_mode, openlist_username,
  openlist_token_encrypted, openlist_password_encrypted, play_url_prefix,
  url_encoding_mode, daily_reconcile_enabled, daily_reconcile_hour,
  cloud_missing_abort_threshold_count, cloud_missing_abort_threshold_ratio,
  delete_sync_mode, delete_batch_fuse_count, delete_delay_seconds,
  emby_webhook_secret_encrypted, scraper_config, updated_at`;

const MAPPING_SELECT_COLUMNS = `id, account_id, connected_storage_id, storage_label, remote_root_id,
  remote_root_path, openlist_path, local_subpath, emby_path_prefix,
  media_kind, copy_subtitles, upload_scraped_to_cloud, enabled,
  created_at, updated_at`;

const ENTRY_SELECT_COLUMNS = `id, account_id, mapping_id, connected_storage_id, remote_file_id,
  remote_path, openlist_path, local_strm_path, file_size_bytes,
  tmdb_id, media_type, title, year, season_number, episode_codes,
  strm_hash, scrape_status, cloud_upload_status, status,
  last_seen_at, created_at, updated_at`;

const SCRAPE_SELECT_COLUMNS = `account_id, media_type, tmdb_id, metadata_json, ratings_json,
  external_ids_json, written_files, updated_at`;

const CONFLICT_SELECT_COLUMNS = `id, account_id, identity_key, media_type, tmdb_id, title, year,
  season_number, episode_code, existing_side, incoming_side, status,
  resolved_at, created_at, updated_at`;

const DELETE_EVENT_SELECT_COLUMNS = `id, account_id, entry_id, source, local_strm_path, connected_storage_id,
  remote_file_id, remote_path, openlist_path, media_title, status,
  fuse_reason, error_message, detected_at, resolved_at, updated_at`;

function isValidHexString(value: string, allowEmpty = false): boolean {
  if (value.length === 0) {
    return allowEmpty;
  }
  return value.length % 2 === 0 && /^[0-9a-f]+$/i.test(value);
}

/**
 * 解密由 `encryptStrmSecret` 生成的 AES-256-GCM 密文。
 */
export function decryptStrmSecret(ciphertext: string, masterSecret?: string): string {
  if (!ciphertext.startsWith(SECRET_CIPHER_PREFIX)) {
    throw new Error("STRM 敏感凭据密文格式无效。");
  }
  const rest = ciphertext.slice(SECRET_CIPHER_PREFIX.length);
  const parts = rest.split(":");
  if (parts.length !== 3) {
    throw new Error("STRM 敏感凭据密文分段损坏。");
  }
  const [ivHex, authTagHex, payloadHex] = parts;
  if (
    !ivHex ||
    !authTagHex ||
    payloadHex === undefined ||
    !isValidHexString(ivHex, false) ||
    !isValidHexString(authTagHex, false) ||
    !isValidHexString(payloadHex, true)
  ) {
    throw new Error("STRM 敏感凭据密文十六进制编码损坏。");
  }
  const iv = Buffer.from(ivHex, "hex");
  const authTag = Buffer.from(authTagHex, "hex");
  const payload = Buffer.from(payloadHex, "hex");
  if (iv.byteLength !== AES_GCM_IV_BYTES || authTag.byteLength !== AES_GCM_AUTH_TAG_BYTES) {
    throw new Error("STRM 敏感凭据密文校验参数长度异常。");
  }
  const key = deriveAes256Key(resolveEnvMasterSecret(masterSecret));
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(payload), decipher.final()]);
  return decrypted.toString("utf8");
}

/**
 * 生成安全的脱敏掩码用于界面回显，严禁暴露完整凭据。
 */
export function maskStrmSecret(plaintextOrNull: string | null | undefined): string | null {
  if (!plaintextOrNull) {
    return null;
  }
  const value = plaintextOrNull.trim();
  if (!value) {
    return null;
  }
  if (value.length <= 4) {
    return "****";
  }
  if (value.length <= 8) {
    return `${value.slice(0, 1)}****${value.slice(-1)}`;
  }
  return `${value.slice(0, 2)}****${value.slice(-4)}`;
}

/**
 * 检测用户输入是否为脱敏占位符（防止前端误将掩码提交覆盖原密钥）。
 * 覆盖纯掩码（如 `***` / `****` / `•••1234`）以及 `maskStrmSecret` 产出的含任意可见字符首尾掩码（如 `p@****rd!#`）。
 */
export function isMaskedStrmSecretPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }
  return (
    /^(\*{3,}|•{3,})[^*•\s]{0,4}$/.test(trimmed) ||
    /^[^\s]{1,2}\*{4}[^\s]{1,4}$/.test(trimmed)
  );
}

function maskEncryptedSecretForView(
  encrypted: string | null,
  masterSecret?: string,
): { has: boolean; mask: string | null } {
  if (!encrypted || !encrypted.trim()) {
    return { has: false, mask: null };
  }
  try {
    const plain = decryptStrmSecret(encrypted, masterSecret);
    return { has: true, mask: maskStrmSecret(plain) ?? "****" };
  } catch {
    return { has: true, mask: "****" };
  }
}

/**
 * 将 `StrmSettingsRecord` 转换为面向前端/API 的脱敏安全视图。
 */
export function buildStrmSettingsView(
  record: StrmSettingsRecord,
  masterSecret?: string,
): StrmSettingsView {
  const openlistToken = maskEncryptedSecretForView(record.openlistTokenEncrypted, masterSecret);
  const openlistPassword = maskEncryptedSecretForView(
    record.openlistPasswordEncrypted,
    masterSecret,
  );
  const embyWebhookSecret = maskEncryptedSecretForView(
    record.embyWebhookSecretEncrypted,
    masterSecret,
  );
  const omdbApiKey = maskEncryptedSecretForView(
    record.scraper.omdbApiKeyEncrypted,
    masterSecret,
  );
  const fanartApiKey = maskEncryptedSecretForView(
    record.scraper.fanartApiKeyEncrypted,
    masterSecret,
  );

  return {
    accountId: record.accountId,
    enabled: record.enabled,
    openlistBaseUrl: record.openlistBaseUrl,
    openlistAuthMode: record.openlistAuthMode,
    openlistUsername: record.openlistUsername,
    hasOpenlistToken: openlistToken.has,
    openlistTokenMask: openlistToken.mask,
    hasOpenlistPassword: openlistPassword.has,
    openlistPasswordMask: openlistPassword.mask,
    playUrlPrefix: record.playUrlPrefix,
    urlEncodingMode: record.urlEncodingMode,
    dailyReconcileEnabled: record.dailyReconcileEnabled,
    dailyReconcileHour: record.dailyReconcileHour,
    cloudMissingAbortThresholdCount: record.cloudMissingAbortThresholdCount,
    cloudMissingAbortThresholdRatio: record.cloudMissingAbortThresholdRatio,
    deleteSyncMode: record.deleteSyncMode,
    deleteBatchFuseCount: record.deleteBatchFuseCount,
    deleteDelaySeconds: record.deleteDelaySeconds,
    hasEmbyWebhookSecret: embyWebhookSecret.has,
    embyWebhookSecretMask: embyWebhookSecret.mask,
    scraper: {
      enabled: record.scraper.enabled,
      enableTmdb: record.scraper.enableTmdb,
      enableDouban: record.scraper.enableDouban,
      enableImdb: record.scraper.enableImdb,
      enableBangumi: record.scraper.enableBangumi,
      enableOmdb: record.scraper.enableOmdb,
      hasOmdbApiKey: omdbApiKey.has,
      omdbApiKeyMask: omdbApiKey.mask,
      enableFanart: record.scraper.enableFanart,
      hasFanartApiKey: fanartApiKey.has,
      fanartApiKeyMask: fanartApiKey.mask,
      ratingPriority: [...record.scraper.ratingPriority],
      writeLockdata: record.scraper.writeLockdata,
      respectExistingLockdata: record.scraper.respectExistingLockdata,
      forceOverwrite: record.scraper.forceOverwrite,
      artwork: { ...record.scraper.artwork },
    },
    updatedAt: record.updatedAt,
  };
}

export interface CreatePostgresStrmStoreOptions {
  connectionString: string;
  secretKey?: string;
}

export function createPostgresStrmStore(
  options: CreatePostgresStrmStoreOptions,
): PostgresStrmStore {
  const pool = new pg.Pool({ connectionString: options.connectionString });
  pool.on("error", () => {});
  return new PostgresStrmStore(pool, {
    ownsPool: true,
    ...(options.secretKey !== undefined ? { secretKey: options.secretKey } : {}),
  });
}

interface PostgresStrmStoreInternalOptions {
  ownsPool?: boolean;
  secretKey?: string;
  schemaAlreadyEnsured?: boolean;
  inTransaction?: boolean;
  savepointCounter?: { value: number };
}

export class PostgresStrmStore implements StrmStore {
  private readonly db: StrmQueryable;
  private readonly ownsPool: boolean;
  private readonly explicitSecretKey: string | undefined;
  private readonly inTransaction: boolean;
  private readonly savepointCounter: { value: number };
  private schemaReady: Promise<void> | undefined;
  private cachedMasterSecret: string | null = null;

  constructor(db: StrmQueryable, options: PostgresStrmStoreInternalOptions = {}) {
    this.db = db;
    this.ownsPool = Boolean(options.ownsPool);
    this.explicitSecretKey = options.secretKey?.trim() || undefined;
    this.inTransaction = Boolean(options.inTransaction);
    this.savepointCounter = options.savepointCounter ?? { value: 0 };
    if (options.schemaAlreadyEnsured) {
      this.schemaReady = Promise.resolve();
    }
  }

  async close(): Promise<void> {
    if (this.ownsPool && "end" in this.db && typeof this.db.end === "function") {
      await this.db.end();
    }
  }

  async ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.runSchemaInit().catch((error) => {
        this.schemaReady = undefined;
        throw error;
      });
    }
    return this.schemaReady;
  }

  private async runSchemaInit(): Promise<void> {
    if (!this.inTransaction && isConnectablePool(this.db)) {
      await initializeWorkflowPostgresSchema(this.db as Pool);
      const client = await this.db.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock($1)", [STRM_SCHEMA_ADVISORY_LOCK_KEY]);
        await client.query(STRM_SCHEMA_DDL);
        await client.query("COMMIT");
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // 保留原始 DDL 错误
        }
        throw error;
      } finally {
        client.release();
      }
      return;
    }

    if (this.inTransaction) {
      await this.db.query("SELECT pg_advisory_xact_lock($1)", [STRM_SCHEMA_ADVISORY_LOCK_KEY]);
      await this.db.query(STRM_SCHEMA_DDL);
      return;
    }

    // 外部直接传入独立客户端（无 connect 池接口）时同样包事务 + 咨询锁保证并发 DDL 安全
    await this.db.query("BEGIN");
    try {
      await this.db.query("SELECT pg_advisory_xact_lock($1)", [STRM_SCHEMA_ADVISORY_LOCK_KEY]);
      await this.db.query(STRM_SCHEMA_DDL);
      await this.db.query("COMMIT");
    } catch (error) {
      try {
        await this.db.query("ROLLBACK");
      } catch {
        // 保留原始 DDL 错误
      }
      throw error;
    }
  }

  async withTransaction<T>(fn: (txStore: StrmStore) => Promise<T>): Promise<T> {
    await this.ensureSchema();

    if (this.inTransaction) {
      this.savepointCounter.value += 1;
      const spName = `strm_sp_${this.savepointCounter.value}`;
      await this.db.query(`SAVEPOINT ${spName}`);
      try {
        const result = await fn(this);
        await this.db.query(`RELEASE SAVEPOINT ${spName}`);
        return result;
      } catch (error) {
        try {
          await this.db.query(`ROLLBACK TO SAVEPOINT ${spName}`);
        } catch {
          // 保留业务原始异常
        }
        throw error;
      }
    }

    if (!isConnectablePool(this.db)) {
      return fn(this);
    }

    const client = await this.db.connect();
    const txStore = new PostgresStrmStore(client, {
      ownsPool: false,
      ...(this.explicitSecretKey !== undefined ? { secretKey: this.explicitSecretKey } : {}),
      schemaAlreadyEnsured: true,
      inTransaction: true,
      savepointCounter: { value: 0 },
    });
    if (this.cachedMasterSecret) {
      txStore.cachedMasterSecret = this.cachedMasterSecret;
    }

    try {
      await client.query("BEGIN");
      const result = await fn(txStore);
      await client.query("COMMIT");
      if (!this.cachedMasterSecret && txStore.cachedMasterSecret) {
        this.cachedMasterSecret = txStore.cachedMasterSecret;
      }
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // 保留业务原始异常
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async resolveMasterSecret(): Promise<string> {
    if (this.explicitSecretKey) {
      return this.explicitSecretKey;
    }
    const envSecret =
      process.env.MEDIA_TRACK_SECRET_KEY?.trim() || process.env.MEDIA_TRACK_SESSION_SECRET?.trim();
    if (envSecret) {
      return envSecret;
    }
    if (this.cachedMasterSecret) {
      return this.cachedMasterSecret;
    }

    await this.ensureSchema();
    const existing = await this.db.query<{ value: string }>(
      `SELECT value FROM app_settings WHERE key = $1`,
      [SESSION_SECRET_SETTING_KEY],
    );
    const stored = existing.rows[0]?.value?.trim();
    if (stored) {
      this.cachedMasterSecret = stored;
      return stored;
    }

    const generated = randomBytes(32).toString("hex");
    await this.db.query(
      `INSERT INTO app_settings (key, value)
       VALUES ($1, $2)
       ON CONFLICT (key) DO NOTHING`,
      [SESSION_SECRET_SETTING_KEY, generated],
    );
    const reread = await this.db.query<{ value: string }>(
      `SELECT value FROM app_settings WHERE key = $1`,
      [SESSION_SECRET_SETTING_KEY],
    );
    const resolved = reread.rows[0]?.value?.trim() || generated;
    this.cachedMasterSecret = resolved;
    return resolved;
  }

  // ==================== strm_settings ====================

  async findSettings(accountId: string): Promise<StrmSettingsRecord | null> {
    await this.ensureSchema();
    const res = await this.db.query<StrmSettingsRow>(
      `SELECT ${SETTINGS_SELECT_COLUMNS}
       FROM strm_settings
       WHERE account_id = $1`,
      [accountId],
    );
    const row = res.rows[0];
    return row ? mapSettingsRow(row) : null;
  }

  async getSettings(accountId: string): Promise<StrmSettingsRecord> {
    const found = await this.findSettings(accountId);
    return found ?? createDefaultStrmSettings(accountId);
  }

  async upsertSettings(record: StrmSettingsRecord): Promise<StrmSettingsRecord> {
    await this.ensureSchema();
    const res = await this.db.query<StrmSettingsRow>(
      `INSERT INTO strm_settings (
         account_id, enabled, openlist_base_url, openlist_auth_mode, openlist_username,
         openlist_token_encrypted, openlist_password_encrypted, play_url_prefix,
         url_encoding_mode, daily_reconcile_enabled, daily_reconcile_hour,
         cloud_missing_abort_threshold_count, cloud_missing_abort_threshold_ratio,
         delete_sync_mode, delete_batch_fuse_count, delete_delay_seconds,
         emby_webhook_secret_encrypted, scraper_config, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8,
         $9, $10, $11,
         $12, $13,
         $14, $15, $16,
         $17, $18::jsonb, $19
       )
       ON CONFLICT (account_id) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         openlist_base_url = EXCLUDED.openlist_base_url,
         openlist_auth_mode = EXCLUDED.openlist_auth_mode,
         openlist_username = EXCLUDED.openlist_username,
         openlist_token_encrypted = EXCLUDED.openlist_token_encrypted,
         openlist_password_encrypted = EXCLUDED.openlist_password_encrypted,
         play_url_prefix = EXCLUDED.play_url_prefix,
         url_encoding_mode = EXCLUDED.url_encoding_mode,
         daily_reconcile_enabled = EXCLUDED.daily_reconcile_enabled,
         daily_reconcile_hour = EXCLUDED.daily_reconcile_hour,
         cloud_missing_abort_threshold_count = EXCLUDED.cloud_missing_abort_threshold_count,
         cloud_missing_abort_threshold_ratio = EXCLUDED.cloud_missing_abort_threshold_ratio,
         delete_sync_mode = EXCLUDED.delete_sync_mode,
         delete_batch_fuse_count = EXCLUDED.delete_batch_fuse_count,
         delete_delay_seconds = EXCLUDED.delete_delay_seconds,
         emby_webhook_secret_encrypted = EXCLUDED.emby_webhook_secret_encrypted,
         scraper_config = EXCLUDED.scraper_config,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        record.accountId,
        record.enabled,
        record.openlistBaseUrl,
        record.openlistAuthMode,
        record.openlistUsername,
        record.openlistTokenEncrypted,
        record.openlistPasswordEncrypted,
        record.playUrlPrefix,
        record.urlEncodingMode,
        record.dailyReconcileEnabled,
        record.dailyReconcileHour,
        record.cloudMissingAbortThresholdCount,
        record.cloudMissingAbortThresholdRatio,
        record.deleteSyncMode,
        record.deleteBatchFuseCount,
        record.deleteDelaySeconds,
        record.embyWebhookSecretEncrypted,
        JSON.stringify(record.scraper),
        record.updatedAt,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error("保存 STRM 配置后未返回数据行。");
    }
    return mapSettingsRow(row);
  }

  async getSettingsView(accountId: string): Promise<StrmSettingsView> {
    const record = await this.getSettings(accountId);
    const hasAnyEncrypted = Boolean(
      record.openlistTokenEncrypted ||
        record.openlistPasswordEncrypted ||
        record.embyWebhookSecretEncrypted ||
        record.scraper.omdbApiKeyEncrypted ||
        record.scraper.fanartApiKeyEncrypted,
    );
    const masterSecret = hasAnyEncrypted ? await this.resolveMasterSecret() : undefined;
    return buildStrmSettingsView(record, masterSecret);
  }

  // ==================== strm_directory_mappings ====================

  async listMappings(
    accountId: string,
    opts: { enabledOnly?: boolean; connectedStorageId?: string } = {},
  ): Promise<StrmDirectoryMapping[]> {
    await this.ensureSchema();
    const conditions: string[] = ["account_id = $1"];
    const params: unknown[] = [accountId];
    if (opts.enabledOnly) {
      conditions.push("enabled = true");
    }
    if (opts.connectedStorageId !== undefined) {
      params.push(opts.connectedStorageId);
      conditions.push(`connected_storage_id = $${params.length}`);
    }
    const res = await this.db.query<StrmDirectoryMappingRow>(
      `SELECT ${MAPPING_SELECT_COLUMNS}
       FROM strm_directory_mappings
       WHERE ${conditions.join(" AND ")}
       ORDER BY created_at ASC, id ASC`,
      params,
    );
    return res.rows.map(mapMappingRow);
  }

  async getMapping(accountId: string, mappingId: string): Promise<StrmDirectoryMapping | null> {
    await this.ensureSchema();
    const res = await this.db.query<StrmDirectoryMappingRow>(
      `SELECT ${MAPPING_SELECT_COLUMNS}
       FROM strm_directory_mappings
       WHERE account_id = $1 AND id = $2`,
      [accountId, mappingId],
    );
    const row = res.rows[0];
    return row ? mapMappingRow(row) : null;
  }

  async upsertMapping(mapping: StrmDirectoryMapping): Promise<StrmDirectoryMapping> {
    await this.ensureSchema();
    const res = await this.db.query<StrmDirectoryMappingRow>(
      `INSERT INTO strm_directory_mappings (
         id, account_id, connected_storage_id, storage_label, remote_root_id,
         remote_root_path, openlist_path, local_subpath, emby_path_prefix,
         media_kind, copy_subtitles, upload_scraped_to_cloud, enabled,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         $10, $11, $12, $13,
         $14, $15
       )
       ON CONFLICT (id) DO UPDATE SET
         connected_storage_id = EXCLUDED.connected_storage_id,
         storage_label = EXCLUDED.storage_label,
         remote_root_id = EXCLUDED.remote_root_id,
         remote_root_path = EXCLUDED.remote_root_path,
         openlist_path = EXCLUDED.openlist_path,
         local_subpath = EXCLUDED.local_subpath,
         emby_path_prefix = EXCLUDED.emby_path_prefix,
         media_kind = EXCLUDED.media_kind,
         copy_subtitles = EXCLUDED.copy_subtitles,
         upload_scraped_to_cloud = EXCLUDED.upload_scraped_to_cloud,
         enabled = EXCLUDED.enabled,
         updated_at = EXCLUDED.updated_at
       WHERE strm_directory_mappings.account_id = EXCLUDED.account_id
       RETURNING *`,
      [
        mapping.id,
        mapping.accountId,
        mapping.connectedStorageId,
        mapping.storageLabel,
        mapping.remoteRootId,
        mapping.remoteRootPath,
        mapping.openlistPath,
        mapping.localSubpath,
        mapping.embyPathPrefix,
        mapping.mediaKind,
        mapping.copySubtitles,
        mapping.uploadScrapedToCloud,
        mapping.enabled,
        mapping.createdAt,
        mapping.updatedAt,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error("保存目录映射失败：目标映射 ID 属于其他账号，已拒绝跨账号修改。");
    }
    return mapMappingRow(row);
  }

  async deleteMapping(accountId: string, mappingId: string): Promise<boolean> {
    await this.ensureSchema();
    const res = await this.db.query(
      `DELETE FROM strm_directory_mappings
       WHERE account_id = $1 AND id = $2`,
      [accountId, mappingId],
    );
    const deleted = (res.rowCount ?? 0) > 0;
    if (deleted) {
      await this.deleteDirectoryIndexByMapping(accountId, mappingId).catch(() => 0);
    }
    return deleted;
  }

  // ==================== strm_entries ====================

  async getEntry(accountId: string, entryId: string): Promise<StrmEntryRecord | null> {
    await this.ensureSchema();
    const res = await this.db.query<StrmEntryRow>(
      `SELECT ${ENTRY_SELECT_COLUMNS}
       FROM strm_entries
       WHERE account_id = $1 AND id = $2`,
      [accountId, entryId],
    );
    const row = res.rows[0];
    return row ? mapEntryRow(row) : null;
  }

  async getEntryByLocalPath(
    accountId: string,
    localStrmPath: string,
  ): Promise<StrmEntryRecord | null> {
    await this.ensureSchema();
    const res = await this.db.query<StrmEntryRow>(
      `SELECT ${ENTRY_SELECT_COLUMNS}
       FROM strm_entries
       WHERE account_id = $1 AND local_strm_path = $2`,
      [accountId, localStrmPath],
    );
    const row = res.rows[0];
    return row ? mapEntryRow(row) : null;
  }

  async listEntries(
    accountId: string,
    opts: StrmEntryListOptions = {},
  ): Promise<StrmEntryRecord[]> {
    await this.ensureSchema();
    const conditions: string[] = ["account_id = $1"];
    const params: unknown[] = [accountId];

    if (opts.mappingId !== undefined) {
      params.push(opts.mappingId);
      conditions.push(`mapping_id = $${params.length}`);
    }
    if (opts.connectedStorageId !== undefined) {
      params.push(opts.connectedStorageId);
      conditions.push(`connected_storage_id = $${params.length}`);
    }
    if (opts.status !== undefined) {
      params.push(opts.status);
      conditions.push(`status = $${params.length}`);
    }
    if (opts.scrapeStatus !== undefined) {
      params.push(opts.scrapeStatus);
      conditions.push(`scrape_status = $${params.length}`);
    }
    if (opts.cloudUploadStatus !== undefined) {
      params.push(opts.cloudUploadStatus);
      conditions.push(`cloud_upload_status = $${params.length}`);
    }
    if (opts.mediaType !== undefined) {
      params.push(opts.mediaType);
      conditions.push(`media_type = $${params.length}`);
    }
    if (opts.tmdbId !== undefined) {
      params.push(opts.tmdbId);
      conditions.push(`tmdb_id = $${params.length}`);
    }

    const limit = Math.max(1, Math.min(5_000, Math.trunc(opts.limit ?? 1_000)));
    const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
    params.push(limit, offset);

    const res = await this.db.query<StrmEntryRow>(
      `SELECT ${ENTRY_SELECT_COLUMNS}
       FROM strm_entries
       WHERE ${conditions.join(" AND ")}
       ORDER BY updated_at DESC, id ASC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return res.rows.map(mapEntryRow);
  }

  async findEntriesByMedia(
    accountId: string,
    mediaType: StrmMediaType,
    tmdbId: number,
    opts: { seasonNumber?: number | null; status?: StrmEntryStatus } = {},
  ): Promise<StrmEntryRecord[]> {
    await this.ensureSchema();
    const conditions: string[] = ["account_id = $1", "media_type = $2", "tmdb_id = $3"];
    const params: unknown[] = [accountId, mediaType, tmdbId];
    if (opts.seasonNumber !== undefined) {
      if (opts.seasonNumber === null) {
        conditions.push("season_number IS NULL");
      } else {
        params.push(opts.seasonNumber);
        conditions.push(`season_number = $${params.length}`);
      }
    }
    if (opts.status !== undefined) {
      params.push(opts.status);
      conditions.push(`status = $${params.length}`);
    }

    const res = await this.db.query<StrmEntryRow>(
      `SELECT ${ENTRY_SELECT_COLUMNS}
       FROM strm_entries
       WHERE ${conditions.join(" AND ")}
       ORDER BY season_number ASC NULLS FIRST, local_strm_path ASC`,
      params,
    );
    return res.rows.map(mapEntryRow);
  }

  async upsertEntry(entry: StrmEntryRecord): Promise<StrmEntryRecord> {
    await this.ensureSchema();
    const res = await this.db.query<StrmEntryRow>(
      `INSERT INTO strm_entries (
         id, account_id, mapping_id, connected_storage_id, remote_file_id,
         remote_path, openlist_path, local_strm_path, file_size_bytes,
         tmdb_id, media_type, title, year, season_number, episode_codes,
         strm_hash, scrape_status, cloud_upload_status, status,
         last_seen_at, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         $10, $11, $12, $13, $14, $15::jsonb,
         $16, $17, $18, $19,
         $20, $21, $22
       )
       ON CONFLICT (account_id, local_strm_path) DO UPDATE SET
         mapping_id = EXCLUDED.mapping_id,
         connected_storage_id = EXCLUDED.connected_storage_id,
         remote_file_id = EXCLUDED.remote_file_id,
         remote_path = EXCLUDED.remote_path,
         openlist_path = EXCLUDED.openlist_path,
         file_size_bytes = EXCLUDED.file_size_bytes,
         tmdb_id = EXCLUDED.tmdb_id,
         media_type = EXCLUDED.media_type,
         title = EXCLUDED.title,
         year = EXCLUDED.year,
         season_number = EXCLUDED.season_number,
         episode_codes = EXCLUDED.episode_codes,
         strm_hash = EXCLUDED.strm_hash,
         scrape_status = EXCLUDED.scrape_status,
         cloud_upload_status = EXCLUDED.cloud_upload_status,
         status = EXCLUDED.status,
         last_seen_at = EXCLUDED.last_seen_at,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        entry.id,
        entry.accountId,
        entry.mappingId,
        entry.connectedStorageId,
        entry.remoteFileId,
        entry.remotePath,
        entry.openlistPath,
        entry.localStrmPath,
        entry.fileSizeBytes,
        entry.tmdbId,
        entry.mediaType,
        entry.title,
        entry.year,
        entry.seasonNumber,
        JSON.stringify(entry.episodeCodes),
        entry.strmHash,
        entry.scrapeStatus,
        entry.cloudUploadStatus,
        entry.status,
        entry.lastSeenAt,
        entry.createdAt,
        entry.updatedAt,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error("保存 STRM 账本条目后未返回数据行。");
    }
    return mapEntryRow(row);
  }

  async relocateEntry(
    accountId: string,
    entryId: string,
    patch: {
      localStrmPath: string;
      openlistPath: string;
      strmHash: string;
      updatedAt?: string;
    },
  ): Promise<StrmEntryRecord | null> {
    await this.ensureSchema();
    const res = await this.db.query<StrmEntryRow>(
      `UPDATE strm_entries
       SET local_strm_path = $3,
           openlist_path = $4,
           strm_hash = $5,
           updated_at = $6
       WHERE account_id = $1 AND id = $2
       RETURNING *`,
      [
        accountId,
        entryId,
        patch.localStrmPath,
        patch.openlistPath,
        patch.strmHash,
        patch.updatedAt ?? new Date().toISOString(),
      ],
    );
    const row = res.rows[0];
    return row ? mapEntryRow(row) : null;
  }

  async updateEntryStatus(
    accountId: string,
    entryId: string,
    patch: StrmEntryStatusPatch,
  ): Promise<StrmEntryRecord | null> {
    await this.ensureSchema();
    const sets: string[] = [];
    const params: unknown[] = [accountId, entryId];

    if (patch.status !== undefined) {
      params.push(patch.status);
      sets.push(`status = $${params.length}`);
    }
    if (patch.scrapeStatus !== undefined) {
      params.push(patch.scrapeStatus);
      sets.push(`scrape_status = $${params.length}`);
    }
    if (patch.cloudUploadStatus !== undefined) {
      params.push(patch.cloudUploadStatus);
      sets.push(`cloud_upload_status = $${params.length}`);
    }
    if (patch.strmHash !== undefined) {
      params.push(patch.strmHash);
      sets.push(`strm_hash = $${params.length}`);
    }
    if (patch.lastSeenAt !== undefined) {
      params.push(patch.lastSeenAt);
      sets.push(`last_seen_at = $${params.length}`);
    }
    params.push(patch.updatedAt ?? new Date().toISOString());
    sets.push(`updated_at = $${params.length}`);

    const res = await this.db.query<StrmEntryRow>(
      `UPDATE strm_entries
       SET ${sets.join(", ")}
       WHERE account_id = $1 AND id = $2
       RETURNING *`,
      params,
    );
    const row = res.rows[0];
    return row ? mapEntryRow(row) : null;
  }

  async markEntriesStatusByIds(
    accountId: string,
    entryIds: readonly string[],
    status: StrmEntryStatus,
    updatedAt = new Date().toISOString(),
  ): Promise<number> {
    await this.ensureSchema();
    if (entryIds.length === 0) {
      return 0;
    }
    const res = await this.db.query(
      `UPDATE strm_entries
       SET status = $3, updated_at = $4
       WHERE account_id = $1 AND id = ANY($2::text[])`,
      [accountId, [...entryIds], status, updatedAt],
    );
    return res.rowCount ?? 0;
  }

  async touchEntriesLastSeen(
    accountId: string,
    entryIds: readonly string[],
    lastSeenAt: string,
  ): Promise<number> {
    await this.ensureSchema();
    if (entryIds.length === 0) {
      return 0;
    }
    let updated = 0;
    const chunkSize = 1_000;
    for (let i = 0; i < entryIds.length; i += chunkSize) {
      const chunk = entryIds.slice(i, i + chunkSize);
      const res = await this.db.query(
        `UPDATE strm_entries
         SET last_seen_at = $3, updated_at = $3
         WHERE account_id = $1 AND id = ANY($2::text[])`,
        [accountId, chunk, lastSeenAt],
      );
      updated += res.rowCount ?? 0;
    }
    return updated;
  }

  // ==================== strm_directory_index ====================

  async listDirectoryIndex(
    accountId: string,
    mappingId: string,
  ): Promise<StrmDirectoryIndexRecord[]> {
    await this.ensureSchema();
    const res = await this.db.query<{
      account_id: string;
      mapping_id: string;
      dir_path: string;
      dir_modified: string;
      entries_json: unknown;
      indexed_at: string;
    }>(
      `SELECT account_id, mapping_id, dir_path, dir_modified, entries_json, indexed_at
       FROM strm_directory_index
       WHERE account_id = $1 AND mapping_id = $2`,
      [accountId, mappingId],
    );
    return res.rows.map((row) => ({
      accountId: row.account_id,
      mappingId: row.mapping_id,
      dirPath: row.dir_path,
      dirModified: row.dir_modified,
      entries: parseDirectoryIndexEntries(row.entries_json),
      indexedAt: row.indexed_at,
    }));
  }

  async upsertDirectoryIndexBatch(
    accountId: string,
    mappingId: string,
    records: readonly Omit<StrmDirectoryIndexRecord, "accountId" | "mappingId">[],
  ): Promise<void> {
    await this.ensureSchema();
    if (records.length === 0) return;
    const batchSize = 200;
    for (let offset = 0; offset < records.length; offset += batchSize) {
      const slice = records.slice(offset, offset + batchSize);
      const valuesSql: string[] = [];
      const params: unknown[] = [];
      for (const rec of slice) {
        const base = params.length;
        valuesSql.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::jsonb, $${base + 6})`,
        );
        params.push(
          accountId,
          mappingId,
          rec.dirPath,
          rec.dirModified,
          JSON.stringify(rec.entries),
          rec.indexedAt,
        );
      }
      await this.db.query(
        `INSERT INTO strm_directory_index (
           account_id, mapping_id, dir_path, dir_modified, entries_json, indexed_at
         ) VALUES ${valuesSql.join(", ")}
         ON CONFLICT (account_id, mapping_id, dir_path) DO UPDATE SET
           dir_modified = EXCLUDED.dir_modified,
           entries_json = EXCLUDED.entries_json,
           indexed_at = EXCLUDED.indexed_at`,
        params,
      );
    }
  }

  async deleteDirectoryIndexByMapping(accountId: string, mappingId: string): Promise<number> {
    await this.ensureSchema();
    const res = await this.db.query(
      `DELETE FROM strm_directory_index
       WHERE account_id = $1 AND mapping_id = $2`,
      [accountId, mappingId],
    );
    return res.rowCount ?? 0;
  }

  async deleteEntry(accountId: string, entryId: string): Promise<boolean> {
    await this.ensureSchema();
    const res = await this.db.query(
      `DELETE FROM strm_entries
       WHERE account_id = $1 AND id = $2`,
      [accountId, entryId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  // ==================== strm_scrape_records ====================

  async getScrapeRecord(
    accountId: string,
    mediaType: StrmMediaType,
    tmdbId: number,
  ): Promise<StrmScrapeRecord | null> {
    await this.ensureSchema();
    const res = await this.db.query<StrmScrapeRow>(
      `SELECT ${SCRAPE_SELECT_COLUMNS}
       FROM strm_scrape_records
       WHERE account_id = $1 AND media_type = $2 AND tmdb_id = $3`,
      [accountId, mediaType, tmdbId],
    );
    const row = res.rows[0];
    return row ? mapScrapeRow(row) : null;
  }

  async upsertScrapeRecord(record: StrmScrapeRecord): Promise<StrmScrapeRecord> {
    await this.ensureSchema();
    const res = await this.db.query<StrmScrapeRow>(
      `INSERT INTO strm_scrape_records (
         account_id, media_type, tmdb_id, metadata_json, ratings_json,
         external_ids_json, written_files, updated_at
       ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8)
       ON CONFLICT (account_id, media_type, tmdb_id) DO UPDATE SET
         metadata_json = EXCLUDED.metadata_json,
         ratings_json = EXCLUDED.ratings_json,
         external_ids_json = EXCLUDED.external_ids_json,
         written_files = EXCLUDED.written_files,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        record.accountId,
        record.mediaType,
        record.tmdbId,
        JSON.stringify(record.metadataJson),
        JSON.stringify(record.ratingsJson),
        JSON.stringify(record.externalIdsJson),
        JSON.stringify(record.writtenFiles),
        record.updatedAt,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error("保存刮削缓存记录后未返回数据行。");
    }
    return mapScrapeRow(row);
  }

  async deleteScrapeRecord(
    accountId: string,
    mediaType: StrmMediaType,
    tmdbId: number,
  ): Promise<boolean> {
    await this.ensureSchema();
    const res = await this.db.query(
      `DELETE FROM strm_scrape_records
       WHERE account_id = $1 AND media_type = $2 AND tmdb_id = $3`,
      [accountId, mediaType, tmdbId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  // ==================== strm_conflicts ====================

  async getConflict(accountId: string, conflictId: string): Promise<StrmConflictRecord | null> {
    await this.ensureSchema();
    const res = await this.db.query<StrmConflictRow>(
      `SELECT ${CONFLICT_SELECT_COLUMNS}
       FROM strm_conflicts
       WHERE account_id = $1 AND id = $2`,
      [accountId, conflictId],
    );
    const row = res.rows[0];
    return row ? mapConflictRow(row) : null;
  }

  async findPendingConflictByIdentity(
    accountId: string,
    identityKey: string,
  ): Promise<StrmConflictRecord | null> {
    await this.ensureSchema();
    const res = await this.db.query<StrmConflictRow>(
      `SELECT ${CONFLICT_SELECT_COLUMNS}
       FROM strm_conflicts
       WHERE account_id = $1 AND identity_key = $2 AND status = 'pending'`,
      [accountId, identityKey],
    );
    const row = res.rows[0];
    return row ? mapConflictRow(row) : null;
  }

  async listConflicts(
    accountId: string,
    opts: { status?: StrmConflictStatus | "all"; limit?: number } = {},
  ): Promise<StrmConflictRecord[]> {
    await this.ensureSchema();
    const limit = Math.max(1, Math.min(500, Math.trunc(opts.limit ?? 100)));
    const statusFilter = opts.status;
    if (statusFilter && statusFilter !== "all") {
      const res = await this.db.query<StrmConflictRow>(
        `SELECT ${CONFLICT_SELECT_COLUMNS}
         FROM strm_conflicts
         WHERE account_id = $1 AND status = $2
         ORDER BY updated_at DESC, id DESC
         LIMIT $3`,
        [accountId, statusFilter, limit],
      );
      return res.rows.map(mapConflictRow);
    }

    const res = await this.db.query<StrmConflictRow>(
      `SELECT ${CONFLICT_SELECT_COLUMNS}
       FROM strm_conflicts
       WHERE account_id = $1
       ORDER BY (CASE WHEN status = 'pending' THEN 0 ELSE 1 END) ASC, updated_at DESC, id DESC
       LIMIT $2`,
      [accountId, limit],
    );
    return res.rows.map(mapConflictRow);
  }

  async upsertConflict(conflict: StrmConflictRecord): Promise<StrmConflictRecord> {
    await this.ensureSchema();
    const conflictClause =
      conflict.status === "pending"
        ? `ON CONFLICT (account_id, identity_key) WHERE status = 'pending' DO UPDATE SET
             media_type = EXCLUDED.media_type,
             tmdb_id = EXCLUDED.tmdb_id,
             title = EXCLUDED.title,
             year = EXCLUDED.year,
             season_number = EXCLUDED.season_number,
             episode_code = EXCLUDED.episode_code,
             existing_side = EXCLUDED.existing_side,
             incoming_side = EXCLUDED.incoming_side,
             updated_at = EXCLUDED.updated_at`
        : `ON CONFLICT (id) DO UPDATE SET
             existing_side = EXCLUDED.existing_side,
             incoming_side = EXCLUDED.incoming_side,
             status = EXCLUDED.status,
             resolved_at = EXCLUDED.resolved_at,
             updated_at = EXCLUDED.updated_at
           WHERE strm_conflicts.account_id = EXCLUDED.account_id`;

    const res = await this.db.query<StrmConflictRow>(
      `INSERT INTO strm_conflicts (
         id, account_id, identity_key, media_type, tmdb_id, title, year,
         season_number, episode_code, existing_side, incoming_side, status,
         resolved_at, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, $10::jsonb, $11::jsonb, $12,
         $13, $14, $15
       )
       ${conflictClause}
       RETURNING *`,
      [
        conflict.id,
        conflict.accountId,
        conflict.identityKey,
        conflict.mediaType,
        conflict.tmdbId,
        conflict.title,
        conflict.year,
        conflict.seasonNumber,
        conflict.episodeCode,
        JSON.stringify(conflict.existingSide),
        JSON.stringify(conflict.incomingSide),
        conflict.status,
        conflict.resolvedAt,
        conflict.createdAt,
        conflict.updatedAt,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error("保存冲突记录失败：目标冲突 ID 属于其他账号或状态约束未命中。");
    }
    return mapConflictRow(row);
  }

  async resolveConflict(
    accountId: string,
    conflictId: string,
    status: Exclude<StrmConflictStatus, "pending">,
    resolvedAt = new Date().toISOString(),
  ): Promise<StrmConflictRecord | null> {
    await this.ensureSchema();
    const res = await this.db.query<StrmConflictRow>(
      `UPDATE strm_conflicts
       SET status = $3, resolved_at = $4, updated_at = $4
       WHERE account_id = $1 AND id = $2 AND status = 'pending'
       RETURNING *`,
      [accountId, conflictId, status, resolvedAt],
    );
    const row = res.rows[0];
    return row ? mapConflictRow(row) : null;
  }

  // ==================== strm_delete_events ====================

  async getDeleteEvent(
    accountId: string,
    eventId: string,
  ): Promise<StrmDeleteEventRecord | null> {
    await this.ensureSchema();
    const res = await this.db.query<StrmDeleteEventRow>(
      `SELECT ${DELETE_EVENT_SELECT_COLUMNS}
       FROM strm_delete_events
       WHERE account_id = $1 AND id = $2`,
      [accountId, eventId],
    );
    const row = res.rows[0];
    return row ? mapDeleteEventRow(row) : null;
  }

  async findActiveDeleteEventByPath(
    accountId: string,
    localStrmPath: string,
  ): Promise<StrmDeleteEventRecord | null> {
    await this.ensureSchema();
    const res = await this.db.query<StrmDeleteEventRow>(
      `SELECT ${DELETE_EVENT_SELECT_COLUMNS}
       FROM strm_delete_events
       WHERE account_id = $1
         AND local_strm_path = $2
         AND status IN ('observing', 'pending_approval', 'tripped')
       ORDER BY detected_at DESC, id DESC
       LIMIT 1`,
      [accountId, localStrmPath],
    );
    const row = res.rows[0];
    return row ? mapDeleteEventRow(row) : null;
  }

  async listDeleteEvents(
    accountId: string,
    opts: {
      status?: StrmDeleteEventStatus | readonly StrmDeleteEventStatus[] | "pending" | "all";
      limit?: number;
    } = {},
  ): Promise<StrmDeleteEventRecord[]> {
    await this.ensureSchema();
    const limit = Math.max(1, Math.min(500, Math.trunc(opts.limit ?? 100)));
    const statusOpt = opts.status;

    let statuses: StrmDeleteEventStatus[] | null = null;
    if (statusOpt === "pending") {
      statuses = ["observing", "pending_approval", "tripped"];
    } else if (Array.isArray(statusOpt)) {
      statuses = [...statusOpt];
    } else if (typeof statusOpt === "string" && statusOpt !== "all") {
      statuses = [statusOpt];
    }

    if (statuses && statuses.length > 0) {
      const res = await this.db.query<StrmDeleteEventRow>(
        `SELECT ${DELETE_EVENT_SELECT_COLUMNS}
         FROM strm_delete_events
         WHERE account_id = $1 AND status = ANY($2::text[])
         ORDER BY detected_at DESC, id DESC
         LIMIT $3`,
        [accountId, statuses, limit],
      );
      return res.rows.map(mapDeleteEventRow);
    }

    const res = await this.db.query<StrmDeleteEventRow>(
      `SELECT ${DELETE_EVENT_SELECT_COLUMNS}
       FROM strm_delete_events
       WHERE account_id = $1
       ORDER BY detected_at DESC, id DESC
       LIMIT $2`,
      [accountId, limit],
    );
    return res.rows.map(mapDeleteEventRow);
  }

  async countRecentDeleteEvents(accountId: string, sinceIso: string): Promise<number> {
    await this.ensureSchema();
    const res = await this.db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM strm_delete_events
       WHERE account_id = $1 AND detected_at >= $2`,
      [accountId, sinceIso],
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async createDeleteEvent(event: StrmDeleteEventRecord): Promise<StrmDeleteEventRecord> {
    await this.ensureSchema();
    const res = await this.db.query<StrmDeleteEventRow>(
      `INSERT INTO strm_delete_events (
         id, account_id, entry_id, source, local_strm_path, connected_storage_id,
         remote_file_id, remote_path, openlist_path, media_title, status,
         fuse_reason, error_message, detected_at, resolved_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10, $11,
         $12, $13, $14, $15, $16
       )
       RETURNING *`,
      [
        event.id,
        event.accountId,
        event.entryId,
        event.source,
        event.localStrmPath,
        event.connectedStorageId,
        event.remoteFileId,
        event.remotePath,
        event.openlistPath,
        event.mediaTitle,
        event.status,
        event.fuseReason,
        event.errorMessage,
        event.detectedAt,
        event.resolvedAt,
        event.updatedAt,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error("创建反向删片事件后未返回数据行。");
    }
    return mapDeleteEventRow(row);
  }

  async updateDeleteEventStatus(
    accountId: string,
    eventId: string,
    patch: StrmDeleteEventStatusPatch,
  ): Promise<StrmDeleteEventRecord | null> {
    await this.ensureSchema();
    const sets: string[] = ["status = $3"];
    const params: unknown[] = [accountId, eventId, patch.status];

    if (patch.fuseReason !== undefined) {
      params.push(patch.fuseReason);
      sets.push(`fuse_reason = $${params.length}`);
    }
    if (patch.errorMessage !== undefined) {
      params.push(patch.errorMessage);
      sets.push(`error_message = $${params.length}`);
    }
    if (patch.resolvedAt !== undefined) {
      params.push(patch.resolvedAt);
      sets.push(`resolved_at = $${params.length}`);
    }
    params.push(patch.updatedAt ?? new Date().toISOString());
    sets.push(`updated_at = $${params.length}`);

    const whereParts: string[] = ["account_id = $1", "id = $2"];
    if (patch.expectedStatus !== undefined) {
      const expectedList = Array.isArray(patch.expectedStatus)
        ? [...patch.expectedStatus]
        : [patch.expectedStatus];
      params.push(expectedList);
      whereParts.push(`status = ANY($${params.length}::text[])`);
    }

    const res = await this.db.query<StrmDeleteEventRow>(
      `UPDATE strm_delete_events
       SET ${sets.join(", ")}
       WHERE ${whereParts.join(" AND ")}
       RETURNING *`,
      params,
    );
    const row = res.rows[0];
    return row ? mapDeleteEventRow(row) : null;
  }

  // ==================== 概览计数 ====================

  async getOverviewCounts(accountId: string): Promise<StrmOverviewCounts> {
    await this.ensureSchema();
    const res = await this.db.query<{
      mappings_enabled: string;
      entries_total: string;
      entries_active: string;
      scraped_done: string;
      pending_conflicts: string;
      pending_deletes: string;
    }>(
      `SELECT
        (SELECT COUNT(*)::text FROM strm_directory_mappings WHERE account_id = $1 AND enabled = true) AS mappings_enabled,
        (SELECT COUNT(*)::text FROM strm_entries WHERE account_id = $1) AS entries_total,
        (SELECT COUNT(*)::text FROM strm_entries WHERE account_id = $1 AND status = 'active') AS entries_active,
        (SELECT COUNT(*)::text FROM strm_entries WHERE account_id = $1 AND status = 'active' AND scrape_status = 'done') AS scraped_done,
        (SELECT COUNT(*)::text FROM strm_conflicts WHERE account_id = $1 AND status = 'pending') AS pending_conflicts,
        (SELECT COUNT(*)::text FROM strm_delete_events WHERE account_id = $1 AND status IN ('pending_approval', 'tripped')) AS pending_deletes`,
      [accountId],
    );
    const row = res.rows[0];
    return {
      mappingsEnabled: Number(row?.mappings_enabled ?? 0),
      entriesTotal: Number(row?.entries_total ?? 0),
      entriesActive: Number(row?.entries_active ?? 0),
      scrapedDone: Number(row?.scraped_done ?? 0),
      pendingConflicts: Number(row?.pending_conflicts ?? 0),
      pendingDeletes: Number(row?.pending_deletes ?? 0),
    };
  }
}

// ==================== Row 类型与反序列化 ====================

interface StrmSettingsRow {
  account_id: string;
  enabled: boolean;
  openlist_base_url: string;
  openlist_auth_mode: StrmOpenListAuthMode;
  openlist_username: string;
  openlist_token_encrypted: string | null;
  openlist_password_encrypted: string | null;
  play_url_prefix: string;
  url_encoding_mode: StrmUrlEncodingMode;
  daily_reconcile_enabled: boolean;
  daily_reconcile_hour: number;
  cloud_missing_abort_threshold_count: number;
  cloud_missing_abort_threshold_ratio: number;
  delete_sync_mode: StrmDeleteSyncMode;
  delete_batch_fuse_count: number;
  delete_delay_seconds: number;
  emby_webhook_secret_encrypted: string | null;
  scraper_config: unknown;
  updated_at: string;
}

interface StrmDirectoryMappingRow {
  id: string;
  account_id: string;
  connected_storage_id: string;
  storage_label: string;
  remote_root_id: string | null;
  remote_root_path: string;
  openlist_path: string;
  local_subpath: string;
  emby_path_prefix: string;
  media_kind: StrmMediaKind;
  copy_subtitles: boolean;
  upload_scraped_to_cloud: boolean;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

interface StrmEntryRow {
  id: string;
  account_id: string;
  mapping_id: string;
  connected_storage_id: string;
  remote_file_id: string | null;
  remote_path: string;
  openlist_path: string;
  local_strm_path: string;
  file_size_bytes: string | number | null;
  tmdb_id: number | null;
  media_type: StrmMediaType | null;
  title: string | null;
  year: number | null;
  season_number: number | null;
  episode_codes: unknown;
  strm_hash: string;
  scrape_status: StrmEntryScrapeStatus;
  cloud_upload_status: StrmEntryCloudUploadStatus;
  status: StrmEntryStatus;
  last_seen_at: string;
  created_at: string;
  updated_at: string;
}

interface StrmScrapeRow {
  account_id: string;
  media_type: StrmMediaType;
  tmdb_id: number;
  metadata_json: unknown;
  ratings_json: unknown;
  external_ids_json: unknown;
  written_files: unknown;
  updated_at: string;
}

interface StrmConflictRow {
  id: string;
  account_id: string;
  identity_key: string;
  media_type: StrmMediaType;
  tmdb_id: number | null;
  title: string;
  year: number | null;
  season_number: number | null;
  episode_code: string | null;
  existing_side: unknown;
  incoming_side: unknown;
  status: StrmConflictStatus;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

interface StrmDeleteEventRow {
  id: string;
  account_id: string;
  entry_id: string | null;
  source: StrmDeleteEventSource;
  local_strm_path: string;
  connected_storage_id: string;
  remote_file_id: string | null;
  remote_path: string;
  openlist_path: string;
  media_title: string | null;
  status: StrmDeleteEventStatus;
  fuse_reason: string | null;
  error_message: string | null;
  detected_at: string;
  resolved_at: string | null;
  updated_at: string;
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // 忽略畸形 JSON，回退空对象
    }
  }
  return {};
}

function parseDirectoryIndexEntries(raw: unknown): StrmDirectoryIndexEntry[] {
  let value: unknown = raw;
  if (typeof value === "string" && value.trim()) {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const entries: StrmDirectoryIndexEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.name !== "string" || !obj.name) continue;
    const sizeNum = Number(obj.size ?? 0);
    const entry: StrmDirectoryIndexEntry = {
      name: obj.name,
      isDir: Boolean(obj.isDir),
      size: Number.isFinite(sizeNum) && sizeNum >= 0 ? sizeNum : 0,
    };
    if (typeof obj.modified === "string" && obj.modified) entry.modified = obj.modified;
    if (typeof obj.sign === "string" && obj.sign) entry.sign = obj.sign;
    entries.push(entry);
  }
  return entries;
}

function parseStringArray(raw: unknown): string[] {
  let value: unknown = raw;
  if (typeof value === "string" && value.trim()) {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string");
}

function normalizeArtworkOptions(raw: unknown): StrmArtworkOptions {
  const defaults = createDefaultStrmArtworkOptions();
  const obj = parseJsonObject(raw);
  const extraCount = Number(obj.extraFanartCount);
  return {
    poster: typeof obj.poster === "boolean" ? obj.poster : defaults.poster,
    fanart: typeof obj.fanart === "boolean" ? obj.fanart : defaults.fanart,
    clearlogo: typeof obj.clearlogo === "boolean" ? obj.clearlogo : defaults.clearlogo,
    thumb: typeof obj.thumb === "boolean" ? obj.thumb : defaults.thumb,
    seasonPoster: typeof obj.seasonPoster === "boolean" ? obj.seasonPoster : defaults.seasonPoster,
    episodeThumb: typeof obj.episodeThumb === "boolean" ? obj.episodeThumb : defaults.episodeThumb,
    banner: typeof obj.banner === "boolean" ? obj.banner : defaults.banner,
    disc: typeof obj.disc === "boolean" ? obj.disc : defaults.disc,
    extraFanartCount:
      Number.isFinite(extraCount) && extraCount >= 0
        ? Math.trunc(extraCount)
        : defaults.extraFanartCount,
    downloadActors:
      typeof obj.downloadActors === "boolean" ? obj.downloadActors : defaults.downloadActors,
  };
}

function normalizeScraperConfig(raw: unknown): StrmScraperConfig {
  const defaults = createDefaultStrmScraperConfig();
  const obj = parseJsonObject(raw);
  const ratingPriority = parseStringArray(obj.ratingPriority);
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : defaults.enabled,
    enableTmdb: typeof obj.enableTmdb === "boolean" ? obj.enableTmdb : defaults.enableTmdb,
    enableDouban: typeof obj.enableDouban === "boolean" ? obj.enableDouban : defaults.enableDouban,
    enableImdb: typeof obj.enableImdb === "boolean" ? obj.enableImdb : defaults.enableImdb,
    enableBangumi:
      typeof obj.enableBangumi === "boolean" ? obj.enableBangumi : defaults.enableBangumi,
    enableOmdb: typeof obj.enableOmdb === "boolean" ? obj.enableOmdb : defaults.enableOmdb,
    omdbApiKeyEncrypted:
      typeof obj.omdbApiKeyEncrypted === "string" ? obj.omdbApiKeyEncrypted : null,
    enableFanart: typeof obj.enableFanart === "boolean" ? obj.enableFanart : defaults.enableFanart,
    fanartApiKeyEncrypted:
      typeof obj.fanartApiKeyEncrypted === "string" ? obj.fanartApiKeyEncrypted : null,
    ratingPriority:
      ratingPriority.length > 0 ? ratingPriority : [...DEFAULT_STRM_RATING_PRIORITY],
    writeLockdata:
      typeof obj.writeLockdata === "boolean" ? obj.writeLockdata : defaults.writeLockdata,
    respectExistingLockdata:
      typeof obj.respectExistingLockdata === "boolean"
        ? obj.respectExistingLockdata
        : defaults.respectExistingLockdata,
    forceOverwrite:
      typeof obj.forceOverwrite === "boolean" ? obj.forceOverwrite : defaults.forceOverwrite,
    artwork: normalizeArtworkOptions(obj.artwork),
  };
}

function mapSettingsRow(row: StrmSettingsRow): StrmSettingsRecord {
  return {
    accountId: row.account_id,
    enabled: Boolean(row.enabled),
    openlistBaseUrl: row.openlist_base_url,
    openlistAuthMode: row.openlist_auth_mode,
    openlistUsername: row.openlist_username,
    openlistTokenEncrypted: row.openlist_token_encrypted,
    openlistPasswordEncrypted: row.openlist_password_encrypted,
    playUrlPrefix: row.play_url_prefix,
    urlEncodingMode: row.url_encoding_mode,
    dailyReconcileEnabled: Boolean(row.daily_reconcile_enabled),
    dailyReconcileHour: Number(row.daily_reconcile_hour),
    cloudMissingAbortThresholdCount: Number(row.cloud_missing_abort_threshold_count),
    cloudMissingAbortThresholdRatio: Number(row.cloud_missing_abort_threshold_ratio),
    deleteSyncMode: row.delete_sync_mode,
    deleteBatchFuseCount: Number(row.delete_batch_fuse_count),
    deleteDelaySeconds: Number(row.delete_delay_seconds),
    embyWebhookSecretEncrypted: row.emby_webhook_secret_encrypted,
    scraper: normalizeScraperConfig(row.scraper_config),
    updatedAt: row.updated_at,
  };
}

function mapMappingRow(row: StrmDirectoryMappingRow): StrmDirectoryMapping {
  return {
    id: row.id,
    accountId: row.account_id,
    connectedStorageId: row.connected_storage_id,
    storageLabel: row.storage_label,
    remoteRootId: row.remote_root_id,
    remoteRootPath: row.remote_root_path,
    openlistPath: row.openlist_path,
    localSubpath: row.local_subpath,
    embyPathPrefix: row.emby_path_prefix,
    mediaKind: row.media_kind,
    copySubtitles: Boolean(row.copy_subtitles),
    uploadScrapedToCloud: Boolean(row.upload_scraped_to_cloud),
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEntryRow(row: StrmEntryRow): StrmEntryRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    mappingId: row.mapping_id,
    connectedStorageId: row.connected_storage_id,
    remoteFileId: row.remote_file_id,
    remotePath: row.remote_path,
    openlistPath: row.openlist_path,
    localStrmPath: row.local_strm_path,
    fileSizeBytes: row.file_size_bytes === null ? null : Number(row.file_size_bytes),
    tmdbId: row.tmdb_id === null ? null : Number(row.tmdb_id),
    mediaType: row.media_type,
    title: row.title,
    year: row.year === null ? null : Number(row.year),
    seasonNumber: row.season_number === null ? null : Number(row.season_number),
    episodeCodes: parseStringArray(row.episode_codes),
    strmHash: row.strm_hash,
    scrapeStatus: row.scrape_status,
    cloudUploadStatus: row.cloud_upload_status,
    status: row.status,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapScrapeRow(row: StrmScrapeRow): StrmScrapeRecord {
  return {
    accountId: row.account_id,
    mediaType: row.media_type,
    tmdbId: Number(row.tmdb_id),
    metadataJson: parseJsonObject(row.metadata_json),
    ratingsJson: parseJsonObject(row.ratings_json) as Record<string, StrmScrapeRatingEntry>,
    externalIdsJson: parseJsonObject(row.external_ids_json) as StrmScrapeExternalIds,
    writtenFiles: parseStringArray(row.written_files),
    updatedAt: row.updated_at,
  };
}

function parseOptionalFiniteNumber(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function mapConflictSide(raw: unknown): StrmConflictSide {
  const obj = parseJsonObject(raw);
  return {
    connectedStorageId: typeof obj.connectedStorageId === "string" ? obj.connectedStorageId : "",
    storageLabel: typeof obj.storageLabel === "string" ? obj.storageLabel : "",
    mappingId: typeof obj.mappingId === "string" ? obj.mappingId : "",
    remoteFileId: typeof obj.remoteFileId === "string" ? obj.remoteFileId : null,
    remotePath: typeof obj.remotePath === "string" ? obj.remotePath : "",
    openlistPath: typeof obj.openlistPath === "string" ? obj.openlistPath : "",
    fileName: typeof obj.fileName === "string" ? obj.fileName : "",
    fileSizeBytes: parseOptionalFiniteNumber(obj.fileSizeBytes),
    qualityTag: typeof obj.qualityTag === "string" ? obj.qualityTag : null,
  };
}

function mapConflictRow(row: StrmConflictRow): StrmConflictRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    identityKey: row.identity_key,
    mediaType: row.media_type,
    tmdbId: row.tmdb_id === null ? null : Number(row.tmdb_id),
    title: row.title,
    year: row.year === null ? null : Number(row.year),
    seasonNumber: row.season_number === null ? null : Number(row.season_number),
    episodeCode: row.episode_code,
    existingSide: mapConflictSide(row.existing_side),
    incomingSide: mapConflictSide(row.incoming_side),
    status: row.status,
    resolvedAt: row.resolved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapDeleteEventRow(row: StrmDeleteEventRow): StrmDeleteEventRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    entryId: row.entry_id,
    source: row.source,
    localStrmPath: row.local_strm_path,
    connectedStorageId: row.connected_storage_id,
    remoteFileId: row.remote_file_id,
    remotePath: row.remote_path,
    openlistPath: row.openlist_path,
    mediaTitle: row.media_title,
    status: row.status,
    fuseReason: row.fuse_reason,
    errorMessage: row.error_message,
    detectedAt: row.detected_at,
    resolvedAt: row.resolved_at,
    updatedAt: row.updated_at,
  };
}
