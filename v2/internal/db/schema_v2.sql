CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE SCHEMA IF NOT EXISTS xunying_v2;

CREATE TABLE IF NOT EXISTS xunying_v2.accounts (
  id            text PRIMARY KEY,
  username      text UNIQUE NOT NULL,
  password_hash text NOT NULL DEFAULT '',
  group_id      text,
  is_owner      boolean NOT NULL DEFAULT false,
  settings      jsonb NOT NULL DEFAULT '{}'::jsonb,
  extra         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS xunying_v2.drives (
  id              text PRIMARY KEY,
  account_id      text NOT NULL REFERENCES xunying_v2.accounts(id) ON DELETE CASCADE,
  provider        text NOT NULL,
  provider_uid    text NOT NULL,
  label           text,
  credentials_enc text NOT NULL DEFAULT '',
  root_cid        text,
  category_cids   jsonb NOT NULL DEFAULT '{}'::jsonb,
  status          text NOT NULL DEFAULT 'active',
  frozen_reason   text,
  frozen_at       timestamptz,
  space_total     bigint,
  space_used      bigint,
  space_probed_at timestamptz,
  life_cursor     jsonb NOT NULL DEFAULT '{}'::jsonb,
  extra           jsonb NOT NULL DEFAULT '{}'::jsonb,
  sort_order      int NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_uid)
);
CREATE INDEX IF NOT EXISTS idx_v2_drives_account ON xunying_v2.drives (account_id, sort_order);

CREATE TABLE IF NOT EXISTS xunying_v2.works (
  id             text PRIMARY KEY,
  account_id     text NOT NULL,
  drive_id       text NOT NULL,
  media_type     text NOT NULL,
  tmdb_id        int NOT NULL,
  title          text NOT NULL,
  original_title text NOT NULL DEFAULT '',
  year           int NOT NULL DEFAULT 0,
  poster_path    text,
  release_date   text,
  auto_acquire   boolean,
  status         text NOT NULL DEFAULT 'tracking',
  seasons        jsonb NOT NULL DEFAULT '[]'::jsonb,
  episodes       jsonb NOT NULL DEFAULT '{}'::jsonb,
  copies         jsonb NOT NULL DEFAULT '{}'::jsonb,
  sources        jsonb NOT NULL DEFAULT '{}'::jsonb,
  extra          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, drive_id, media_type, tmdb_id)
);
CREATE INDEX IF NOT EXISTS idx_v2_works_wall ON xunying_v2.works (account_id, drive_id, media_type, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS xunying_v2.files (
  id              text PRIMARY KEY,
  account_id      text NOT NULL,
  drive_id        text NOT NULL,
  file_id         text NOT NULL,
  parent_id       text,
  path            text NOT NULL DEFAULT '',
  name            text NOT NULL,
  is_dir          boolean NOT NULL DEFAULT false,
  size_bytes      bigint NOT NULL DEFAULT 0,
  modified_at     timestamptz,
  work_id         text,
  tmdb_id         int,
  media_type      text,
  season_number   int,
  episode_codes   text[] NOT NULL DEFAULT '{}'::text[],
  quality         text,
  organized_state jsonb NOT NULL DEFAULT '{}'::jsonb,
  strm_state      jsonb NOT NULL DEFAULT '{}'::jsonb,
  scrape_state    jsonb NOT NULL DEFAULT '{}'::jsonb,
  content_hash    text,
  extra           jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, drive_id, file_id)
);
CREATE INDEX IF NOT EXISTS idx_v2_files_parent ON xunying_v2.files (account_id, drive_id, parent_id);
CREATE INDEX IF NOT EXISTS idx_v2_files_work ON xunying_v2.files (work_id) WHERE work_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS xunying_v2.jobs (
  id               text PRIMARY KEY,
  account_id       text NOT NULL,
  drive_id         text,
  work_id          text,
  kind             text NOT NULL,
  status           text NOT NULL,
  priority         int NOT NULL DEFAULT 0,
  progress         jsonb NOT NULL DEFAULT '{}'::jsonb,
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  result           jsonb NOT NULL DEFAULT '{}'::jsonb,
  steps            jsonb NOT NULL DEFAULT '[]'::jsonb,
  attempts         int NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz,
  lease_id         text,
  lease_expires_at timestamptz,
  started_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_v2_jobs_active ON xunying_v2.jobs (kind, priority DESC, started_at ASC) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS idx_v2_jobs_account ON xunying_v2.jobs (account_id, started_at DESC);

CREATE TABLE IF NOT EXISTS xunying_v2.events (
  id         text PRIMARY KEY,
  account_id text NOT NULL,
  drive_id   text,
  work_id    text,
  job_id     text,
  category   text NOT NULL,
  kind       text NOT NULL,
  level      text NOT NULL DEFAULT 'info',
  read       boolean NOT NULL DEFAULT false,
  title      text NOT NULL DEFAULT '',
  message    text NOT NULL DEFAULT '',
  payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_v2_events_feed ON xunying_v2.events (account_id, category, created_at DESC);

CREATE TABLE IF NOT EXISTS xunying_v2.messages (
  id              text PRIMARY KEY,
  account_id      text NOT NULL,
  channel         text NOT NULL,
  conversation_id text NOT NULL,
  drive_id        text,
  work_id         text,
  role            text NOT NULL,
  status          text NOT NULL DEFAULT 'done',
  urgent          boolean NOT NULL DEFAULT false,
  archived        boolean NOT NULL DEFAULT false,
  content         text NOT NULL DEFAULT '',
  meta            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_v2_messages_conv ON xunying_v2.messages (account_id, channel, conversation_id, archived, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_v2_messages_pending ON xunying_v2.messages (status, urgent) WHERE status IN ('pending', 'processing');

CREATE TABLE IF NOT EXISTS xunying_v2.kv_cache (
  ns         text NOT NULL,
  account_id text NOT NULL DEFAULT '',
  k          text NOT NULL,
  val        jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at timestamptz,
  version    bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ns, account_id, k)
);
CREATE INDEX IF NOT EXISTS idx_v2_kv_exp ON xunying_v2.kv_cache (expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS xunying_v2.xiaoya_index (
  entry_key        text PRIMARY KEY,
  raw_title        text NOT NULL,
  normalized_title text NOT NULL,
  douban_id        text,
  media_type       text,
  year             int,
  share_kind       text NOT NULL,
  mount_path       text NOT NULL,
  share_id         text,
  share_pwd        text,
  folder_id        text,
  entry_path       text NOT NULL,
  file_size_bytes  bigint,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_v2_xiaoya_trgm ON xunying_v2.xiaoya_index USING gin (normalized_title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_v2_xiaoya_douban ON xunying_v2.xiaoya_index (douban_id) WHERE douban_id IS NOT NULL;
