package migratev1

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/scrypt"

	"github.com/pickarm/mediary-scout/v2/internal/db"
)

func testPGAdminURL() string {
	if v := strings.TrimSpace(os.Getenv("XUNYING_TEST_PG_URL")); v != "" {
		return v
	}
	return "postgres://postgres:postgres@127.0.0.1:55440/postgres"
}

func makeScryptHash(t *testing.T, plain string) string {
	t.Helper()
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		t.Fatalf("生成随机盐失败: %v", err)
	}
	key, err := scrypt.Key([]byte(plain), salt, scryptN, scryptR, scryptP, scryptKeyLen)
	if err != nil {
		t.Fatalf("生成 scrypt 摘要失败: %v", err)
	}
	return fmt.Sprintf("scrypt:%s:%s", hex.EncodeToString(salt), hex.EncodeToString(key))
}

func newIsolatedTestDB(t *testing.T) (*pgxpool.Pool, func()) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, testPGAdminURL())
	if err != nil {
		t.Fatalf("连接测试 PostgreSQL 管理库失败: %v", err)
	}
	if err := adminPool.Ping(ctx); err != nil {
		adminPool.Close()
		t.Fatalf("测试 PostgreSQL 管理库不可达（%s）: %v", testPGAdminURL(), err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	dbName := fmt.Sprintf("xunying_mig_test_%s", hex.EncodeToString(rnd[:]))

	if _, err := adminPool.Exec(ctx, "CREATE DATABASE "+quoteIdent(dbName)); err != nil {
		adminPool.Close()
		t.Fatalf("创建临时隔离测试库 %s 失败: %v", dbName, err)
	}

	cfg, err := pgxpool.ParseConfig(testPGAdminURL())
	if err != nil {
		adminPool.Close()
		t.Fatalf("解析测试 DSN 失败: %v", err)
	}
	cfg.ConnConfig.Database = dbName
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		_, _ = adminPool.Exec(context.Background(), "DROP DATABASE IF EXISTS "+quoteIdent(dbName))
		adminPool.Close()
		t.Fatalf("连接临时隔离测试库 %s 失败: %v", dbName, err)
	}

	// 初始化 xunying_v2 目标架构
	wrapped := &db.Pool{Pool: pool}
	if err := wrapped.EnsureSchema(ctx); err != nil {
		pool.Close()
		_, _ = adminPool.Exec(context.Background(), "DROP DATABASE IF EXISTS "+quoteIdent(dbName))
		adminPool.Close()
		t.Fatalf("初始化 xunying_v2 架构失败: %v", err)
	}

	cleanup := func() {
		pool.Close()
		dropCtx, dropCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer dropCancel()
		_, _ = adminPool.Exec(dropCtx, `
			SELECT pg_terminate_backend(pid)
			FROM pg_stat_activity
			WHERE datname = $1 AND pid <> pg_backend_pid()
		`, dbName)
		if _, err := adminPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+quoteIdent(dbName)); err != nil {
			t.Errorf("清理临时测试库 %s 失败: %v", dbName, err)
		}
		adminPool.Close()
	}
	return pool, cleanup
}

// createLegacySchema 创建覆盖全部 59 张 public.* 老表的 DDL（支持跳过指定可选表以测试容错）。
func createLegacySchema(t *testing.T, ctx context.Context, pool *pgxpool.Pool, skip map[string]bool) {
	t.Helper()
	ddls := map[string]string{
		"accounts": `CREATE TABLE public.accounts (
			id text PRIMARY KEY, username text UNIQUE NOT NULL, password_hash text NOT NULL DEFAULT '',
			group_id text, is_owner boolean NOT NULL DEFAULT false, created_at text NOT NULL
		)`,
		"sessions": `CREATE TABLE public.sessions (
			id text PRIMARY KEY, account_id text NOT NULL, expires_at text NOT NULL, created_at text NOT NULL
		)`,
		"app_settings": `CREATE TABLE public.app_settings (
			key text PRIMARY KEY, value text NOT NULL
		)`,
		"account_settings": `CREATE TABLE public.account_settings (
			account_id text NOT NULL, key text NOT NULL, value text NOT NULL, PRIMARY KEY (account_id, key)
		)`,
		"connected_storages": `CREATE TABLE public.connected_storages (
			id text PRIMARY KEY, account_id text NOT NULL, provider text NOT NULL, provider_uid text NOT NULL,
			label text, payload jsonb NOT NULL, root_cid text, movies_cid text, tv_cid text, anime_cid text,
			status text NOT NULL DEFAULT 'active', frozen_reason text, frozen_at text, created_at text NOT NULL,
			UNIQUE (provider, provider_uid)
		)`,
		"drive_space_cache": `CREATE TABLE public.drive_space_cache (
			storage_id text PRIMARY KEY, total_bytes bigint NOT NULL, used_bytes bigint NOT NULL, probed_at text NOT NULL
		)`,
		"media_titles": `CREATE TABLE public.media_titles (
			id text PRIMARY KEY, payload jsonb NOT NULL
		)`,
		"tracked_seasons": `CREATE TABLE public.tracked_seasons (
			id text NOT NULL, media_title_id text NOT NULL, account_id text NOT NULL DEFAULT 'acct_default',
			connected_storage_id text NOT NULL, payload jsonb NOT NULL, PRIMARY KEY (id, connected_storage_id)
		)`,
		"episode_states": `CREATE TABLE public.episode_states (
			tracked_season_id text NOT NULL, connected_storage_id text NOT NULL, episode_code text NOT NULL,
			payload jsonb NOT NULL, PRIMARY KEY (tracked_season_id, connected_storage_id, episode_code)
		)`,
		"episode_copies": `CREATE TABLE public.episode_copies (
			tracked_season_id text NOT NULL, episode_code text NOT NULL, storage_id text NOT NULL,
			file_ids jsonb NOT NULL, size_bytes bigint, quality text, run_id text NOT NULL, recorded_at text NOT NULL,
			PRIMARY KEY (tracked_season_id, episode_code, storage_id)
		)`,
		"episode_sources": `CREATE TABLE public.episode_sources (
			account_id text NOT NULL, drive text NOT NULL DEFAULT '', title_key text NOT NULL, episode text NOT NULL,
			link_key text, label text NOT NULL, size_bytes bigint, run_id text NOT NULL, recorded_at text NOT NULL,
			PRIMARY KEY (account_id, drive, title_key, episode)
		)`,
		"workflow_runs": `CREATE TABLE public.workflow_runs (
			id text PRIMARY KEY, tracked_season_id text NOT NULL, account_id text NOT NULL DEFAULT 'acct_default',
			connected_storage_id text, payload jsonb NOT NULL
		)`,
		"resource_snapshots": `CREATE TABLE public.resource_snapshots (
			id text PRIMARY KEY, workflow_run_id text NOT NULL, ordinal int NOT NULL, payload jsonb NOT NULL
		)`,
		"agent_decisions": `CREATE TABLE public.agent_decisions (
			workflow_run_id text NOT NULL, ordinal int NOT NULL, snapshot_id text NOT NULL, payload jsonb NOT NULL,
			PRIMARY KEY (workflow_run_id, ordinal)
		)`,
		"agent_steps": `CREATE TABLE public.agent_steps (
			workflow_run_id text NOT NULL, ordinal int NOT NULL, payload jsonb NOT NULL,
			PRIMARY KEY (workflow_run_id, ordinal)
		)`,
		"transfer_attempts": `CREATE TABLE public.transfer_attempts (
			id text PRIMARY KEY, workflow_run_id text NOT NULL, ordinal int NOT NULL, candidate_id text NOT NULL,
			payload jsonb NOT NULL
		)`,
		"notifications": `CREATE TABLE public.notifications (
			id text PRIMARY KEY, workflow_run_id text NOT NULL, ordinal int NOT NULL, payload jsonb NOT NULL
		)`,
		"dead_links": `CREATE TABLE public.dead_links (
			key text PRIMARY KEY, kind text NOT NULL, reason text NOT NULL, permanent boolean NOT NULL DEFAULT true,
			expires_at text, recorded_at text NOT NULL
		)`,
		"user_messages": `CREATE TABLE public.user_messages (
			id text PRIMARY KEY, account_id text NOT NULL, drive text NOT NULL DEFAULT '', title_key text NOT NULL,
			body text NOT NULL, episode_tags text NOT NULL DEFAULT '[]', status text NOT NULL, urgent boolean NOT NULL DEFAULT false,
			delete_old_on_success boolean NOT NULL DEFAULT false, run_id text, reply text,
			created_at text NOT NULL, updated_at text NOT NULL, processed_at text
		)`,
		"pending_replacements": `CREATE TABLE public.pending_replacements (
			account_id text NOT NULL, drive text NOT NULL DEFAULT '', title_key text NOT NULL, episode text NOT NULL,
			message_id text NOT NULL, requested_at text NOT NULL, PRIMARY KEY (account_id, drive, title_key, episode)
		)`,
		"rejected_resources": `CREATE TABLE public.rejected_resources (
			id text PRIMARY KEY, account_id text NOT NULL, title_key text NOT NULL, episode text NOT NULL,
			link_key text, label text NOT NULL, size_bytes bigint, reason text NOT NULL, message_id text, created_at text NOT NULL
		)`,
		"agent_memories": `CREATE TABLE public.agent_memories (
			id text PRIMARY KEY, account_id text NOT NULL, scope text NOT NULL, title_key text NOT NULL DEFAULT '',
			name text NOT NULL, description text NOT NULL, kind text NOT NULL, body text NOT NULL, provider text,
			created_at text NOT NULL, updated_at text NOT NULL, last_used_at text, source_run_id text
		)`,
		"tmdb_search_cache": `CREATE TABLE public.tmdb_search_cache (
			cache_key text PRIMARY KEY, payload jsonb NOT NULL, expires_at timestamptz NOT NULL
		)`,
		"douban_tmdb_map": `CREATE TABLE public.douban_tmdb_map (
			douban_id text PRIMARY KEY, imdb_id text, media_type text NOT NULL, tmdb_id integer NOT NULL,
			season_number integer, title text NOT NULL, year integer, confidence text NOT NULL, updated_at text NOT NULL
		)`,
		"douban_wish_sync_items": `CREATE TABLE public.douban_wish_sync_items (
			account_id text NOT NULL, douban_id text NOT NULL, title text NOT NULL, year integer, media_type text,
			tmdb_id integer, season_number integer, status text NOT NULL, workflow_run_id text, note text,
			wished_at text, synced_at text NOT NULL, PRIMARY KEY (account_id, douban_id)
		)`,
		"agent_chat_sessions": `CREATE TABLE public.agent_chat_sessions (
			id text PRIMARY KEY, account_id text NOT NULL, channel text NOT NULL, conversation_id text NOT NULL,
			summary text, created_at text NOT NULL, updated_at text NOT NULL
		)`,
		"agent_chat_messages": `CREATE TABLE public.agent_chat_messages (
			id text PRIMARY KEY, session_id text NOT NULL, account_id text NOT NULL, role text NOT NULL,
			content text NOT NULL, tool_calls jsonb, archived boolean NOT NULL DEFAULT false, created_at text NOT NULL
		)`,
		"messaging_jobs": `CREATE TABLE public.messaging_jobs (
			id text PRIMARY KEY, connection_id text NOT NULL, platform_message_id text NOT NULL, account_id text NOT NULL,
			platform text NOT NULL, conversation_id text NOT NULL, sender_id text NOT NULL, text text NOT NULL,
			callback_data text, reply_token text, input_kind text NOT NULL, phase text NOT NULL,
			candidates jsonb NOT NULL DEFAULT '[]'::jsonb, selected_candidate_index integer, workflow_run_id text,
			scan_task_id text, organization_key text, landing_storage_id text, landing_directory_id text,
			receipt jsonb, result jsonb, error text, send_status text NOT NULL, stop_requested boolean NOT NULL DEFAULT false,
			received_seq bigint GENERATED ALWAYS AS IDENTITY, created_at text NOT NULL, updated_at text NOT NULL
		)`,
		"library_scan_configs": `CREATE TABLE public.library_scan_configs (
			account_id text NOT NULL, connected_storage_id text NOT NULL, config_id text NOT NULL,
			configuration jsonb NOT NULL, updated_at text NOT NULL, PRIMARY KEY (account_id, connected_storage_id, config_id)
		)`,
		"library_scan_tasks": `CREATE TABLE public.library_scan_tasks (
			account_id text NOT NULL, connected_storage_id text NOT NULL, task_id text NOT NULL, config_id text NOT NULL,
			status text NOT NULL, lease_id text, lease_expires_at text, directories_done integer NOT NULL DEFAULT 0,
			files_discovered integer NOT NULL DEFAULT 0, directories_discovered integer NOT NULL DEFAULT 0,
			created_at text NOT NULL, updated_at text NOT NULL, PRIMARY KEY (account_id, connected_storage_id, task_id)
		)`,
		"library_scan_directories": `CREATE TABLE public.library_scan_directories (
			account_id text NOT NULL, connected_storage_id text NOT NULL, task_id text NOT NULL, directory_id text NOT NULL,
			parent_directory_id text, path text NOT NULL, next_page integer NOT NULL DEFAULT 0, next_cursor text, status text NOT NULL,
			PRIMARY KEY (account_id, connected_storage_id, task_id, directory_id)
		)`,
		"library_scan_files": `CREATE TABLE public.library_scan_files (
			account_id text NOT NULL, connected_storage_id text NOT NULL, file_id text NOT NULL, parent_directory_id text NOT NULL,
			name text NOT NULL, is_directory boolean NOT NULL, size_bytes bigint, path text NOT NULL, modified_at text,
			PRIMARY KEY (account_id, connected_storage_id, file_id)
		)`,
		"library_scan_task_files": `CREATE TABLE public.library_scan_task_files (
			account_id text NOT NULL, connected_storage_id text NOT NULL, task_id text NOT NULL, file_id text NOT NULL,
			parent_directory_id text NOT NULL, name text NOT NULL, is_directory boolean NOT NULL, size_bytes bigint,
			path text NOT NULL, modified_at text, PRIMARY KEY (account_id, connected_storage_id, task_id, file_id)
		)`,
		"library_scan_failures": `CREATE TABLE public.library_scan_failures (
			account_id text NOT NULL, connected_storage_id text NOT NULL, task_id text NOT NULL, sequence bigserial NOT NULL,
			directory_id text NOT NULL, page integer NOT NULL, message text NOT NULL, created_at text NOT NULL, resolved_at text,
			PRIMARY KEY (account_id, connected_storage_id, task_id, sequence)
		)`,
		"library_identification_jobs": `CREATE TABLE public.library_identification_jobs (
			account_id text NOT NULL, connected_storage_id text NOT NULL, task_id text NOT NULL, status text NOT NULL,
			lease_id text, lease_expires_at text, after_file_id text, attempts integer NOT NULL DEFAULT 0,
			last_error text, created_at text NOT NULL, updated_at text NOT NULL,
			PRIMARY KEY (account_id, connected_storage_id, task_id)
		)`,
		"library_scan_identifications": `CREATE TABLE public.library_scan_identifications (
			account_id text NOT NULL, connected_storage_id text NOT NULL, task_id text NOT NULL, file_id text NOT NULL,
			status text NOT NULL, reason text NOT NULL, evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
			candidates jsonb NOT NULL DEFAULT '[]'::jsonb, media_type text, tmdb_id integer, season_number integer,
			episode_codes jsonb NOT NULL DEFAULT '[]'::jsonb, import_status text NOT NULL, manual boolean NOT NULL DEFAULT false,
			updated_at text NOT NULL, PRIMARY KEY (account_id, connected_storage_id, task_id, file_id)
		)`,
		"library_directory_bindings": `CREATE TABLE public.library_directory_bindings (
			account_id text NOT NULL, connected_storage_id text NOT NULL, directory_id text NOT NULL, parent_directory_id text,
			media_title_id text NOT NULL, tracked_season_id text NOT NULL, media_type text NOT NULL, tmdb_id integer NOT NULL,
			season_number integer NOT NULL, exclusive boolean NOT NULL DEFAULT false, bound_at text NOT NULL,
			PRIMARY KEY (account_id, connected_storage_id, directory_id, media_title_id, tracked_season_id)
		)`,
		"library_file_bindings": `CREATE TABLE public.library_file_bindings (
			account_id text NOT NULL, connected_storage_id text NOT NULL, file_id text NOT NULL, parent_directory_id text NOT NULL,
			media_title_id text NOT NULL, tracked_season_id text NOT NULL, media_type text NOT NULL, tmdb_id integer NOT NULL,
			episode_codes jsonb NOT NULL, size_bytes bigint, quality text, bound_at text NOT NULL,
			PRIMARY KEY (account_id, connected_storage_id, file_id)
		)`,
		"library_organization_plans": `CREATE TABLE public.library_organization_plans (
			account_id text NOT NULL, connected_storage_id text NOT NULL, task_id text NOT NULL, operation_key text NOT NULL,
			source_root_ids jsonb NOT NULL, target_root_ids jsonb NOT NULL, target_roots_by_media_type jsonb NOT NULL DEFAULT '{}'::jsonb,
			status text NOT NULL, skipped_files jsonb NOT NULL DEFAULT '[]'::jsonb, lease_id text, lease_expires_at timestamptz,
			execute_requested boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
			PRIMARY KEY (account_id, connected_storage_id, task_id, operation_key)
		)`,
		"library_organization_operations": `CREATE TABLE public.library_organization_operations (
			account_id text NOT NULL, connected_storage_id text NOT NULL, task_id text NOT NULL, operation_key text NOT NULL,
			operation_id text NOT NULL, file_id text NOT NULL, original_parent_id text NOT NULL, original_name text NOT NULL,
			target_root_id text NOT NULL, target_relative_path text NOT NULL, target_parent_id text, target_name text NOT NULL,
			identity jsonb, paired_file_id text, paired_video_target_path text, status text NOT NULL, error text,
			updated_at timestamptz NOT NULL, PRIMARY KEY (account_id, connected_storage_id, task_id, operation_key, operation_id)
		)`,
		"library_preparation_jobs": `CREATE TABLE public.library_preparation_jobs (
			account_id text NOT NULL, connected_storage_id text NOT NULL DEFAULT '__unscoped__', workflow_run_id text NOT NULL,
			media_type text NOT NULL, tmdb_id integer NOT NULL, descriptor jsonb NOT NULL, search_config_fingerprint text NOT NULL,
			status text NOT NULL, attempts integer NOT NULL DEFAULT 0, lease_id text, lease_expires_at timestamptz,
			created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
			result jsonb, error_code text, PRIMARY KEY (account_id, connected_storage_id, workflow_run_id)
		)`,
		"library_auto_organization_tasks": `CREATE TABLE public.library_auto_organization_tasks (
			account_id text NOT NULL, connected_storage_id text NOT NULL, task_id text NOT NULL, config_id text NOT NULL,
			status text NOT NULL, batch_id text, operation_key text, file_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
			attempts integer NOT NULL DEFAULT 0, last_error text, next_attempt_at timestamptz, lease_id text,
			lease_expires_at timestamptz, last_checked_at timestamptz, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
			PRIMARY KEY (account_id, connected_storage_id, task_id)
		)`,
		"library_auto_organization_items": `CREATE TABLE public.library_auto_organization_items (
			account_id text NOT NULL, connected_storage_id text NOT NULL, task_id text NOT NULL, file_id text NOT NULL,
			batch_id text NOT NULL, status text NOT NULL, updated_at timestamptz NOT NULL,
			PRIMARY KEY (account_id, connected_storage_id, task_id, file_id)
		)`,
		"library_acquisition_naming_directories": `CREATE TABLE public.library_acquisition_naming_directories (
			account_id text NOT NULL, connected_storage_id text NOT NULL, media_type text NOT NULL, tmdb_id integer NOT NULL,
			directory_key text NOT NULL, root_directory_id text NOT NULL, relative_path text NOT NULL, directory_id text,
			status text NOT NULL, updated_at timestamptz NOT NULL,
			PRIMARY KEY (account_id, connected_storage_id, media_type, tmdb_id, directory_key)
		)`,
		"library_acquisition_naming_files": `CREATE TABLE public.library_acquisition_naming_files (
			account_id text NOT NULL, connected_storage_id text NOT NULL, media_type text NOT NULL, tmdb_id integer NOT NULL,
			workflow_run_id text NOT NULL, file_id text NOT NULL, attempt_id text NOT NULL, kind text NOT NULL,
			original_directory_id text NOT NULL, original_name text NOT NULL, target_directory_id text NOT NULL,
			target_name text NOT NULL, episode_codes jsonb NOT NULL, status text NOT NULL, reason text, updated_at timestamptz NOT NULL,
			PRIMARY KEY (account_id, connected_storage_id, media_type, tmdb_id, workflow_run_id, file_id)
		)`,
		"library_organized_index": `CREATE TABLE public.library_organized_index (
			account_id text NOT NULL, connected_storage_id text NOT NULL, file_id text NOT NULL, parent_directory_id text NOT NULL,
			target_root_id text NOT NULL, organized_name text NOT NULL, organized_relative_path text NOT NULL,
			template_fingerprint text NOT NULL, source text NOT NULL, media_title_id text NOT NULL, tracked_season_id text NOT NULL,
			identity jsonb NOT NULL, drift_status text NOT NULL DEFAULT 'clean', drift_reason text,
			observed_task_id text, observed_parent_directory_id text, observed_name text, observed_relative_path text,
			expected_name text, expected_relative_path text, expected_template_fingerprint text,
			ignored_name text, ignored_parent_directory_id text, ignored_template_fingerprint text, ignored_at timestamptz,
			organized_at timestamptz NOT NULL, last_seen_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
			PRIMARY KEY (account_id, connected_storage_id, file_id)
		)`,
		"strm_settings": `CREATE TABLE public.strm_settings (
			account_id text PRIMARY KEY, enabled boolean NOT NULL DEFAULT false, openlist_base_url text NOT NULL DEFAULT '',
			openlist_auth_mode text NOT NULL DEFAULT 'token', openlist_username text NOT NULL DEFAULT '',
			openlist_token_encrypted text, openlist_password_encrypted text, play_url_prefix text NOT NULL DEFAULT '',
			url_encoding_mode text NOT NULL DEFAULT 'segment', daily_reconcile_enabled boolean NOT NULL DEFAULT true,
			daily_reconcile_hour integer NOT NULL DEFAULT 4, cloud_missing_abort_threshold_count integer NOT NULL DEFAULT 10,
			cloud_missing_abort_threshold_ratio double precision NOT NULL DEFAULT 0.15,
			delete_sync_mode text NOT NULL DEFAULT 'approval', delete_batch_fuse_count integer NOT NULL DEFAULT 10,
			delete_delay_seconds integer NOT NULL DEFAULT 15, emby_webhook_secret_encrypted text,
			scraper_config jsonb NOT NULL DEFAULT '{}'::jsonb, updated_at text NOT NULL
		)`,
		"strm_directory_mappings": `CREATE TABLE public.strm_directory_mappings (
			id text PRIMARY KEY, account_id text NOT NULL, connected_storage_id text NOT NULL, storage_label text NOT NULL DEFAULT '',
			remote_root_id text, remote_root_path text NOT NULL DEFAULT '', openlist_path text NOT NULL, local_subpath text NOT NULL,
			emby_path_prefix text NOT NULL DEFAULT '', media_kind text NOT NULL DEFAULT 'mixed', copy_subtitles boolean NOT NULL DEFAULT true,
			upload_scraped_to_cloud boolean NOT NULL DEFAULT false, enabled boolean NOT NULL DEFAULT true,
			created_at text NOT NULL, updated_at text NOT NULL
		)`,
		"strm_entries": `CREATE TABLE public.strm_entries (
			id text PRIMARY KEY, account_id text NOT NULL, mapping_id text NOT NULL, connected_storage_id text NOT NULL,
			remote_file_id text, remote_path text NOT NULL, openlist_path text NOT NULL, local_strm_path text NOT NULL,
			file_size_bytes bigint, tmdb_id integer, media_type text, title text, year integer, season_number integer,
			episode_codes jsonb NOT NULL DEFAULT '[]'::jsonb, strm_hash text NOT NULL, scrape_status text NOT NULL DEFAULT 'pending',
			cloud_upload_status text NOT NULL DEFAULT 'none', status text NOT NULL DEFAULT 'active',
			last_seen_at text NOT NULL, created_at text NOT NULL, updated_at text NOT NULL
		)`,
		"strm_scrape_records": `CREATE TABLE public.strm_scrape_records (
			account_id text NOT NULL, media_type text NOT NULL, tmdb_id integer NOT NULL,
			metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb, ratings_json jsonb NOT NULL DEFAULT '{}'::jsonb,
			external_ids_json jsonb NOT NULL DEFAULT '{}'::jsonb, written_files jsonb NOT NULL DEFAULT '[]'::jsonb,
			updated_at text NOT NULL, PRIMARY KEY (account_id, media_type, tmdb_id)
		)`,
		"strm_conflicts": `CREATE TABLE public.strm_conflicts (
			id text PRIMARY KEY, account_id text NOT NULL, identity_key text NOT NULL, media_type text NOT NULL,
			tmdb_id integer, title text NOT NULL, year integer, season_number integer, episode_code text,
			existing_side jsonb NOT NULL, incoming_side jsonb NOT NULL, status text NOT NULL DEFAULT 'pending',
			resolved_at text, created_at text NOT NULL, updated_at text NOT NULL
		)`,
		"strm_delete_events": `CREATE TABLE public.strm_delete_events (
			id text PRIMARY KEY, account_id text NOT NULL, entry_id text, source text NOT NULL, local_strm_path text NOT NULL,
			connected_storage_id text NOT NULL, remote_file_id text, remote_path text NOT NULL, openlist_path text NOT NULL,
			media_title text, status text NOT NULL, fuse_reason text, error_message text,
			detected_at text NOT NULL, resolved_at text, updated_at text NOT NULL
		)`,
		"strm_directory_index": `CREATE TABLE public.strm_directory_index (
			account_id text NOT NULL, mapping_id text NOT NULL, dir_path text NOT NULL, dir_modified text NOT NULL DEFAULT '',
			entries_json jsonb NOT NULL DEFAULT '[]'::jsonb, indexed_at text NOT NULL, PRIMARY KEY (account_id, mapping_id, dir_path)
		)`,
		"xiaoya_share_mounts": `CREATE TABLE public.xiaoya_share_mounts (
			mount_path text PRIMARY KEY, share_kind text NOT NULL, share_id text NOT NULL,
			share_pwd text NOT NULL DEFAULT '', folder_id text NOT NULL DEFAULT '', source_file text NOT NULL,
			synced_at timestamptz NOT NULL
		)`,
		"xiaoya_index_entries": `CREATE TABLE public.xiaoya_index_entries (
			entry_key text PRIMARY KEY, raw_title text NOT NULL, normalized_title text NOT NULL, douban_id text,
			media_type text, year integer, share_kind text NOT NULL, mount_path text NOT NULL, share_id text NOT NULL,
			share_pwd text NOT NULL DEFAULT '', folder_id text NOT NULL DEFAULT '', entry_path text NOT NULL,
			file_size_bytes bigint, updated_at timestamptz NOT NULL
		)`,
		"community_unlock_cache": `CREATE TABLE public.community_unlock_cache (
			account_id text NOT NULL, source text NOT NULL, slug text NOT NULL, tmdb_id integer, media_type text,
			title_key text NOT NULL DEFAULT '', unlock_cost integer NOT NULL DEFAULT 0, status text NOT NULL,
			unlocked_url text, drive_brand text, provider_payload jsonb NOT NULL DEFAULT '{}'::jsonb, error_message text,
			unlocked_at text, expires_at text, created_at text NOT NULL, updated_at text NOT NULL,
			PRIMARY KEY (account_id, source, slug)
		)`,
		"checkin_logs": `CREATE TABLE public.checkin_logs (
			id text PRIMARY KEY, account_id text NOT NULL, channel text NOT NULL, checkin_date text NOT NULL,
			status text NOT NULL, trigger_source text NOT NULL, reward_summary text NOT NULL DEFAULT '', error_message text,
			attempt_count integer NOT NULL DEFAULT 1, details jsonb NOT NULL DEFAULT '{}'::jsonb,
			started_at text NOT NULL, finished_at text, updated_at text NOT NULL
		)`,
		"pan115_life_cursors": `CREATE TABLE public.pan115_life_cursors (
			account_id text NOT NULL, connected_storage_id text NOT NULL, enabled boolean NOT NULL DEFAULT false,
			poll_interval_seconds integer NOT NULL DEFAULT 30, debounce_seconds integer NOT NULL DEFAULT 10,
			last_event_id text, last_event_time bigint NOT NULL DEFAULT 0, consecutive_405_count integer NOT NULL DEFAULT 0,
			cooldown_until text, circuit_state text NOT NULL DEFAULT 'closed', last_error text, last_error_code text,
			last_polled_at text, last_success_at text, last_event_count integer NOT NULL DEFAULT 0, updated_at text NOT NULL,
			PRIMARY KEY (account_id, connected_storage_id)
		)`,
		"media_server_audit_state": `CREATE TABLE public.media_server_audit_state (
			account_id text NOT NULL, server_kind text NOT NULL, item_key text NOT NULL, audit_kind text NOT NULL,
			media_type text, tmdb_id integer, season_number integer, signature text NOT NULL, status text NOT NULL DEFAULT 'pending',
			last_enqueued_at text, last_workflow_run_id text, payload jsonb NOT NULL DEFAULT '{}'::jsonb, updated_at text NOT NULL,
			PRIMARY KEY (account_id, server_kind, item_key)
		)`,
	}

	if len(ddls) != len(legacyTables) {
		t.Fatalf("测试 DDL 表数量(%d) 与 legacyTables(%d) 不一致", len(ddls), len(legacyTables))
	}
	for _, spec := range legacyTables {
		if skip[spec.Name] {
			continue
		}
		if _, err := pool.Exec(ctx, ddls[spec.Name]); err != nil {
			t.Fatalf("创建老表 public.%s 失败: %v", spec.Name, err)
		}
	}
}

// fingerprintPublicSchema 计算 public.* 全部表与行内容的确定性 SHA-256 指纹，验证零写操作。
func fingerprintPublicSchema(t *testing.T, ctx context.Context, pool *pgxpool.Pool) string {
	t.Helper()
	tables, err := listSchemaTables(ctx, pool, "public")
	if err != nil {
		t.Fatalf("枚举 public 表失败: %v", err)
	}
	names := make([]string, 0, len(tables))
	for n := range tables {
		names = append(names, n)
	}
	sort.Strings(names)

	h := sha256.New()
	for _, n := range names {
		h.Write([]byte("TABLE:" + n + "\n"))
		rows, err := pool.Query(ctx, fmt.Sprintf("SELECT row_to_json(t)::text FROM public.%s t ORDER BY 1", quoteIdent(n)))
		if err != nil {
			t.Fatalf("计算表 public.%s 指纹失败: %v", n, err)
		}
		for rows.Next() {
			var line string
			if err := rows.Scan(&line); err != nil {
				rows.Close()
				t.Fatalf("读取表 public.%s 指纹行失败: %v", n, err)
			}
			h.Write([]byte(line + "\n"))
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			t.Fatalf("遍历表 public.%s 指纹失败: %v", n, err)
		}
		rows.Close()
	}
	return hex.EncodeToString(h.Sum(nil))
}

func v2TableCounts(t *testing.T, ctx context.Context, pool *pgxpool.Pool) map[string]int64 {
	t.Helper()
	wrapped := &db.Pool{Pool: pool}
	stats, err := wrapped.SchemaStats(ctx)
	if err != nil {
		t.Fatalf("统计 xunying_v2 表行数失败: %v", err)
	}
	return stats
}

func TestLegacyTableCountIs59(t *testing.T) {
	names := LegacyTableNames()
	if len(names) != 59 {
		t.Fatalf("期望 59 张老表定义，实际 %d", len(names))
	}
}

func TestSingleUserEmptyPasswordDetection(t *testing.T) {
	pool, cleanup := newIsolatedTestDB(t)
	defer cleanup()
	ctx := context.Background()

	createLegacySchema(t, ctx, pool, map[string]bool{
		"xiaoya_index_entries": true,
		"xiaoya_share_mounts":  true,
	})
	if _, err := pool.Exec(ctx, `
		INSERT INTO public.accounts (id, username, password_hash, is_owner, created_at)
		VALUES ('acct_default', 'default', '', true, '2026-01-01T00:00:00Z')
	`); err != nil {
		t.Fatalf("插入单用户空密码站主失败: %v", err)
	}

	report, err := Detect(ctx, pool, map[string]any{"multiUser": false})
	if err != nil {
		t.Fatalf("探测失败: %v", err)
	}
	if !report.Detected {
		t.Fatalf("期望 Detected=true")
	}
	if report.HasOwnerPassword {
		t.Fatalf("空密码站主应识别为 HasOwnerPassword=false")
	}
	if report.AlreadyMigrated {
		t.Fatalf("初始状态下不应标记 AlreadyMigrated")
	}
	if !report.V2Empty {
		t.Fatalf("初始状态下 V2Empty 应为 true")
	}
	if len(report.MissingOptionalTables) != 2 {
		t.Fatalf("期望缺失 2 张可选表，实际: %v", report.MissingOptionalTables)
	}
	// 空密码站主也应拒绝登录校验
	ok, _, err := VerifyLegacyOwner(ctx, pool, "default", "")
	if err != nil || ok {
		t.Fatalf("空密码校验应返回 false, nil，实际 ok=%v err=%v", ok, err)
	}
	// MarkSkipped 测试
	if err := MarkSkipped(ctx, pool); err != nil {
		t.Fatalf("MarkSkipped 失败: %v", err)
	}
	var skipped int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM xunying_v2.kv_cache WHERE ns='migration' AND account_id='' AND k='v1_skipped'`).Scan(&skipped); err != nil || skipped != 1 {
		t.Fatalf("期望写入 v1_skipped 标记，实际 skipped=%d err=%v", skipped, err)
	}
}

func TestFullEndToEndMigrationAndReadOnlyGuarantee(t *testing.T) {
	pool, cleanup := newIsolatedTestDB(t)
	defer cleanup()
	ctx := context.Background()

	// 场景 6：故意省略可选表 douban_tmdb_map 以验证缺可选表容错
	createLegacySchema(t, ctx, pool, map[string]bool{
		"douban_tmdb_map": true,
	})

	ownerPass := "OwnerStrong#2026!"
	userPass := "RegularUser#2026!"
	ownerHash := makeScryptHash(t, ownerPass)
	userHash := makeScryptHash(t, userPass)

	nowISO := "2026-11-20T08:00:00Z"
	// 1) 多用户账号（站主 + 普通用户）
	_, err := pool.Exec(ctx, `
		INSERT INTO public.accounts (id, username, password_hash, group_id, is_owner, created_at) VALUES
		('acct_owner', 'admin', $1, 'grp_1', true, $3),
		('acct_user',  'alice', $2, 'grp_2', false, $3)
	`, ownerHash, userHash, nowISO)
	if err != nil {
		t.Fatalf("插入账号失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.sessions (id, account_id, expires_at, created_at) VALUES
		('sess_v1_01', 'acct_owner', '2026-12-31T00:00:00Z', $1)
	`, nowISO)
	if err != nil {
		t.Fatalf("插入 sessions 失败: %v", err)
	}

	// 全局设置（验证 session_secret 逐字节保留）
	const sessionSecret = "v1-raw-session-secret-0011223344==\nwith-special-bytes"
	_, err = pool.Exec(ctx, `
		INSERT INTO public.app_settings (key, value) VALUES
		('session_secret', $1),
		('tmdb_region', 'CN')
	`, sessionSecret)
	if err != nil {
		t.Fatalf("插入 app_settings 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.account_settings (account_id, key, value) VALUES
		('acct_owner', 'theme', 'dark'),
		('acct_owner', 'prefs', '{"minQuality":"4K","preferHDR":true}'),
		('acct_ghost', 'stale', '1')
	`)
	if err != nil {
		t.Fatalf("插入 account_settings 失败: %v", err)
	}

	// 场景 3：6 盘混合凭据 + 1 条孤儿账号网盘
	sixDrives := []struct {
		id, provider, uid, payload string
	}{
		{"drv_115", "pan115", "u115", `{"cookie":"UID=115_RAW; CID=abc","refreshToken":"rt_115_enc"}`},
		{"drv_115_b", "pan115", "u115_b", `{"cookie":"UID=115_B; CID=def","refreshToken":"rt_115_b"}`},
		{"drv_quark", "quark", "uquark", `{"cookie":"__pus=quark_secret_enc"}`},
		{"drv_uc", "uc", "uuc", `{"cookie":"__uc=uc_secret_enc"}`},
		{"drv_guangya", "guangya", "ugy", `{"accessToken":"gy_access_enc","refreshToken":"gy_refresh_enc"}`},
		{"drv_tianyi", "tianyi", "uty", `{"sessionKey":"ty_sk_enc","sessionSecret":"ty_ss_enc"}`},
		{"drv_pan123", "pan123", "u123", `{"accessToken":"123_tok_enc"}`},
	}
	origDriveCreds := map[string]string{}
	for _, d := range sixDrives {
		_, err := pool.Exec(ctx, `
			INSERT INTO public.connected_storages (id, account_id, provider, provider_uid, label, payload, root_cid, movies_cid, tv_cid, anime_cid, status, created_at)
			VALUES ($1, 'acct_owner', $2, $3, $4, $5::jsonb, 'root', 'mov', 'tv', 'ani', 'active', $6)
		`, d.id, d.provider, d.uid, "标签_"+d.id, d.payload, nowISO)
		if err != nil {
			t.Fatalf("插入网盘 %s 失败: %v", d.id, err)
		}
		var canonical string
		if err := pool.QueryRow(ctx, `SELECT payload::text FROM public.connected_storages WHERE id=$1`, d.id).Scan(&canonical); err != nil {
			t.Fatalf("回读网盘 %s 原文失败: %v", d.id, err)
		}
		origDriveCreds[d.id] = canonical
	}
	// 孤儿账号网盘
	_, err = pool.Exec(ctx, `
		INSERT INTO public.connected_storages (id, account_id, provider, provider_uid, label, payload, created_at)
		VALUES ('drv_orphan', 'acct_missing', 'quark', 'u_missing', '孤儿', '{"cookie":"x"}'::jsonb, $1)
	`, nowISO)
	if err != nil {
		t.Fatalf("插入孤儿网盘失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.drive_space_cache (storage_id, total_bytes, used_bytes, probed_at)
		VALUES ('drv_115', 1000000, 250000, $1)
	`, nowISO)
	if err != nil {
		t.Fatalf("插入网盘容量缓存失败: %v", err)
	}

	// 场景 4：pan115_life_cursors 保留游标与 paused / auth_failed 熔断态
	_, err = pool.Exec(ctx, `
		INSERT INTO public.pan115_life_cursors (
			account_id, connected_storage_id, enabled, poll_interval_seconds, debounce_seconds,
			last_event_id, last_event_time, consecutive_405_count, cooldown_until, circuit_state,
			last_error, last_error_code, last_polled_at, last_success_at, last_event_count, updated_at
		) VALUES
		('acct_owner', 'drv_115',   true, 45, 12, 'evt_99988', 1732000123, 3, '2026-11-20T09:00:00Z', 'paused',      '触发405限流', 'HTTP_405', $1, $1, 7, $1),
		('acct_owner', 'drv_115_b', true, 30, 10, 'evt_77766', 1732000456, 0, NULL,                   'auth_failed', '登录已过期',  'AUTH_401', $1, $1, 2, $1)
	`, nowISO)
	if err != nil {
		t.Fatalf("插入 pan115_life_cursors 失败: %v", err)
	}

	// 场景 3：strm_settings 原密文字节保留
	const (
		encToken   = "enc:v1:aesgcm:OPENLIST_TOKEN_AABBCCDDEEFF=="
		encPass    = "enc:v1:aesgcm:OPENLIST_PASS_112233445566=="
		encWebhook = "enc:v1:aesgcm:EMBY_WEBHOOK_998877665544=="
	)
	_, err = pool.Exec(ctx, `
		INSERT INTO public.strm_settings (
			account_id, enabled, openlist_base_url, openlist_token_encrypted, openlist_password_encrypted,
			emby_webhook_secret_encrypted, scraper_config, updated_at
		) VALUES ('acct_owner', true, 'https://openlist.local', $1, $2, $3, '{"lang":"zh-CN"}'::jsonb, $4)
	`, encToken, encPass, encWebhook, nowISO)
	if err != nil {
		t.Fatalf("插入 strm_settings 失败: %v", err)
	}

	// 场景 5：作品、跨盘副本、换源留言、整理漂移忽略快照、AI 永久软归档、115 manual_confirmed 签到、小雅索引
	_, err = pool.Exec(ctx, `
		INSERT INTO public.media_titles (id, payload) VALUES
		('mt_1', '{"id":"mt_1","tmdbId":1396,"type":"tv","title":"绝命毒师","originalTitle":"Breaking Bad","year":2008,"posterPath":"/p.jpg"}'::jsonb)
	`)
	if err != nil {
		t.Fatalf("插入 media_titles 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.tracked_seasons (id, media_title_id, account_id, connected_storage_id, payload) VALUES
		('ts_1', 'mt_1', 'acct_owner', 'drv_115', '{"id":"ts_1","mediaTitleId":"mt_1","seasonNumber":1,"status":"tracking","autoAcquire":false}'::jsonb)
	`)
	if err != nil {
		t.Fatalf("插入 tracked_seasons 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.episode_states (tracked_season_id, connected_storage_id, episode_code, payload) VALUES
		('ts_1', 'drv_115', 'S01E01', '{"obtained":true,"verifiedFileIds":["f_1"]}'::jsonb)
	`)
	if err != nil {
		t.Fatalf("插入 episode_states 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.episode_copies (tracked_season_id, episode_code, storage_id, file_ids, size_bytes, quality, run_id, recorded_at) VALUES
		('ts_1', 'S01E01', 'drv_115',   '["f_115_1"]'::jsonb,   2147483648, '4K',    'run_1', $1),
		('ts_1', 'S01E01', 'drv_quark', '["f_quark_1"]'::jsonb, 1073741824, '1080p', 'run_1', $1)
	`, nowISO)
	if err != nil {
		t.Fatalf("插入 episode_copies 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.episode_sources (account_id, drive, title_key, episode, link_key, label, size_bytes, run_id, recorded_at) VALUES
		('acct_owner', 'drv_115', 'mt_1', 'S01E01', 'lk_1', '4K HDR', 2147483648, 'run_1', $1)
	`, nowISO)
	if err != nil {
		t.Fatalf("插入 episode_sources 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.workflow_runs (id, tracked_season_id, account_id, connected_storage_id, payload) VALUES
		('run_1', 'ts_1', 'acct_owner', 'drv_115', '{"id":"run_1","kind":"acquire","status":"completed","startedAt":"2026-11-20T08:00:00Z","finishedAt":"2026-11-20T08:05:00Z"}'::jsonb)
	`)
	if err != nil {
		t.Fatalf("插入 workflow_runs 失败: %v", err)
	}
	// 正常子审计 + 孤儿任务子审计（场景 6）
	_, err = pool.Exec(ctx, `
		INSERT INTO public.resource_snapshots (id, workflow_run_id, ordinal, payload) VALUES
		('snap_1',      'run_1',       0, '{"provider":"pansou","keyword":"Breaking Bad"}'::jsonb),
		('snap_orphan', 'run_missing', 0, '{"provider":"pansou","keyword":"ghost"}'::jsonb)
	`)
	if err != nil {
		t.Fatalf("插入 resource_snapshots 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.agent_steps (workflow_run_id, ordinal, payload) VALUES
		('run_1', 0, '{"toolName":"search","phase":"search","activity":"搜索中"}'::jsonb)
	`)
	if err != nil {
		t.Fatalf("插入 agent_steps 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.transfer_attempts (id, workflow_run_id, ordinal, candidate_id, payload) VALUES
		('ta_orphan', 'run_missing', 0, 'cand_1', '{"status":"failed"}'::jsonb)
	`)
	if err != nil {
		t.Fatalf("插入孤儿 transfer_attempts 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.notifications (id, workflow_run_id, ordinal, payload) VALUES
		('notif_1', 'run_1', 0, '{"kind":"acquired","title":"已入库","body":"S01E01 完成","createdAt":"2026-11-20T08:05:00Z"}'::jsonb)
	`)
	if err != nil {
		t.Fatalf("插入 notifications 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.user_messages (id, account_id, drive, title_key, body, episode_tags, status, urgent, delete_old_on_success, created_at, updated_at) VALUES
		('msg_rep_1', 'acct_owner', 'drv_115', 'mt_1', '请换一个双语字幕版', '["S01E01"]', 'pending', true, true, $1, $1)
	`, nowISO)
	if err != nil {
		t.Fatalf("插入 user_messages 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.agent_chat_sessions (id, account_id, channel, conversation_id, summary, created_at, updated_at) VALUES
		('cs_1', 'acct_owner', 'web', 'conv_1', '历史对话摘要', $1, $1)
	`, nowISO)
	if err != nil {
		t.Fatalf("插入 agent_chat_sessions 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.agent_chat_messages (id, session_id, account_id, role, content, tool_calls, archived, created_at) VALUES
		('acm_active',   'cs_1', 'acct_owner', 'user',      '帮我找电影', NULL,                           false, $1),
		('acm_archived', 'cs_1', 'acct_owner', 'assistant', '已归档消息', '[{"name":"search"}]'::jsonb,   true,  $1)
	`, nowISO)
	if err != nil {
		t.Fatalf("插入 agent_chat_messages 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.library_scan_files (account_id, connected_storage_id, file_id, parent_directory_id, name, is_directory, size_bytes, path, modified_at) VALUES
		('acct_owner', 'drv_115', 'f_115_1', 'dir_s1', 'Breaking Bad S01E01.mkv', false, 2147483648, '/TV/Breaking Bad/S01/Breaking Bad S01E01.mkv', $1)
	`, nowISO)
	if err != nil {
		t.Fatalf("插入 library_scan_files 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.library_organized_index (
			account_id, connected_storage_id, file_id, parent_directory_id, target_root_id,
			organized_name, organized_relative_path, template_fingerprint, source,
			media_title_id, tracked_season_id, identity, drift_status, drift_reason,
			ignored_name, ignored_parent_directory_id, ignored_template_fingerprint, ignored_at,
			organized_at, last_seen_at, updated_at
		) VALUES (
			'acct_owner', 'drv_115', 'f_115_1', 'dir_s1', 'tv_root',
			'Breaking Bad S01E01.mkv', 'Breaking Bad/S01/Breaking Bad S01E01.mkv', 'fp_v1', 'organization',
			'mt_1', 'ts_1', '{"tmdbId":1396,"mediaType":"tv"}'::jsonb, 'ignored', '用户手动改名',
			'Custom Name S01E01.mkv', 'dir_custom', 'fp_ignored_v2', $1::timestamptz,
			$1::timestamptz, $1::timestamptz, $1::timestamptz
		)
	`, nowISO)
	if err != nil {
		t.Fatalf("插入 library_organized_index 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.checkin_logs (id, account_id, channel, checkin_date, status, trigger_source, reward_summary, details, started_at, finished_at, updated_at) VALUES
		('chk_115', 'acct_owner', 'pan115', '2026-11-20', 'manual_confirmed', 'manual', '已人工确认签到领 500MB', '{"note":"manual"}'::jsonb, $1, $1, $1)
	`, nowISO)
	if err != nil {
		t.Fatalf("插入 checkin_logs 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.xiaoya_share_mounts (mount_path, share_kind, share_id, share_pwd, folder_id, source_file, synced_at) VALUES
		('/电影/豆瓣', 'aliyun', 'share_abc', '1234', 'root', 'tv.txt', $1::timestamptz)
	`, nowISO)
	if err != nil {
		t.Fatalf("插入 xiaoya_share_mounts 失败: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.xiaoya_index_entries (
			entry_key, raw_title, normalized_title, douban_id, media_type, year,
			share_kind, mount_path, share_id, share_pwd, folder_id, entry_path, file_size_bytes, updated_at
		) VALUES
		('xy_1', '绝命毒师.4K', '绝命毒师 4k', '2373195', 'tv', 2008, 'aliyun', '/美剧', 'sh_1', 'pw', 'fd_1', '/美剧/绝命毒师', 9876543210, $1::timestamptz),
		('xy_2', '盗梦空间.BluRay', '盗梦空间 bluray', '3541415', 'movie', 2010, 'aliyun', '/电影', 'sh_2', '', 'fd_2', '/电影/盗梦空间', 5432109876, $1::timestamptz)
	`, nowISO)
	if err != nil {
		t.Fatalf("插入 xiaoya_index_entries 失败: %v", err)
	}

	// 场景 8：记录迁移前 public.* 全表 SHA-256 指纹
	fpBefore := fingerprintPublicSchema(t, ctx, pool)

	// 探测验证
	report, err := Detect(ctx, pool, map[string]any{"multiUser": true})
	if err != nil {
		t.Fatalf("Detect 失败: %v", err)
	}
	if !report.Detected || !report.HasOwnerPassword || report.AlreadyMigrated || !report.V2Empty {
		t.Fatalf("探测状态异常: %+v", report)
	}

	// 场景 1：多用户站主密码验证放行、普通用户密码拒绝
	ok, acctID, err := VerifyLegacyOwner(ctx, pool, "admin", ownerPass)
	if err != nil || !ok || acctID != "acct_owner" {
		t.Fatalf("站主正确密码应放行，实际 ok=%v acctID=%s err=%v", ok, acctID, err)
	}
	ok, _, err = VerifyLegacyOwner(ctx, pool, "admin", "WrongPassword")
	if err != nil || ok {
		t.Fatalf("站主错误密码应拒绝")
	}
	ok, _, err = VerifyLegacyOwner(ctx, pool, "alice", userPass)
	if err != nil || ok {
		t.Fatalf("普通用户（非站主）密码应拒绝")
	}

	// 第一次执行一键迁移
	res1, err := Run(ctx, pool, MigrateOptions{OperatorAccountID: "acct_owner", SourceLabel: "pg-test-1"})
	if err != nil {
		t.Fatalf("首次迁移失败: %v", err)
	}
	if res1.ImportedTables != 58 {
		t.Fatalf("期望导入 58 张存在的老表（缺 douban_tmdb_map），实际 %d", res1.ImportedTables)
	}
	if len(res1.Warnings) == 0 {
		t.Fatalf("期望存在孤儿数据中文告警，实际为空")
	}

	// 校验 session 统一写入 account_id='' 且保留全部关键字段
	var gotSessAcct, gotSessID, gotSessExp string
	if err := pool.QueryRow(ctx, `
		SELECT val->>'accountId', val->>'sessionId', val->>'expiresAt'
		FROM xunying_v2.kv_cache
		WHERE ns='session' AND account_id='' AND k='sess_v1_01'
	`).Scan(&gotSessAcct, &gotSessID, &gotSessExp); err != nil {
		t.Fatalf("查询迁移后 session 失败: %v", err)
	}
	if gotSessAcct != "acct_owner" || gotSessID != "sess_v1_01" || gotSessExp != "2026-12-31T00:00:00Z" {
		t.Fatalf("迁移后 session 字段不符: acct=%q sid=%q exp=%q", gotSessAcct, gotSessID, gotSessExp)
	}

	// 校验 session_secret 逐字节一致
	var gotSecret string
	if err := pool.QueryRow(ctx, `SELECT val->>'value' FROM xunying_v2.kv_cache WHERE ns='app_setting' AND account_id='' AND k='session_secret'`).Scan(&gotSecret); err != nil {
		t.Fatalf("查询 session_secret 失败: %v", err)
	}
	if gotSecret != sessionSecret {
		t.Fatalf("session_secret 字节不一致: got=%q want=%q", gotSecret, sessionSecret)
	}

	// 校验 6 盘凭据原文逐字节一致
	for id, want := range origDriveCreds {
		var got string
		if err := pool.QueryRow(ctx, `SELECT credentials_enc FROM xunying_v2.drives WHERE id=$1`, id).Scan(&got); err != nil {
			t.Fatalf("查询网盘 %s 凭据失败: %v", id, err)
		}
		if got != want {
			t.Fatalf("网盘 %s 凭据不一致:\ngot = %s\nwant= %s", id, got, want)
		}
	}

	// 校验 strm_settings 原密文逐字节一致
	var gotTok, gotPass, gotWh string
	if err := pool.QueryRow(ctx, `
		SELECT val->>'openlistTokenEncrypted', val->>'openlistPasswordEncrypted', val->>'embyWebhookSecretEncrypted'
		FROM xunying_v2.kv_cache WHERE ns='strm_settings' AND account_id='acct_owner' AND k='default'
	`).Scan(&gotTok, &gotPass, &gotWh); err != nil {
		t.Fatalf("查询 strm_settings 密文失败: %v", err)
	}
	if gotTok != encToken || gotPass != encPass || gotWh != encWebhook {
		t.Fatalf("strm_settings 密文未原样保留: tok=%q pass=%q wh=%q", gotTok, gotPass, gotWh)
	}

	// 校验 115 生活事件游标与 paused / auth_failed 熔断态
	var c1Raw, c2Raw []byte
	if err := pool.QueryRow(ctx, `SELECT life_cursor FROM xunying_v2.drives WHERE id='drv_115'`).Scan(&c1Raw); err != nil {
		t.Fatalf("查询 drv_115 life_cursor 失败: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT life_cursor FROM xunying_v2.drives WHERE id='drv_115_b'`).Scan(&c2Raw); err != nil {
		t.Fatalf("查询 drv_115_b life_cursor 失败: %v", err)
	}
	var c1, c2 map[string]any
	_ = json.Unmarshal(c1Raw, &c1)
	_ = json.Unmarshal(c2Raw, &c2)
	if c1["circuitState"] != "paused" || c1["lastEventId"] != "evt_99988" || int(c1["consecutive405Count"].(float64)) != 3 {
		t.Fatalf("drv_115 生活事件游标或 paused 熔断态丢失: %+v", c1)
	}
	if c2["circuitState"] != "auth_failed" || c2["lastEventId"] != "evt_77766" {
		t.Fatalf("drv_115_b 生活事件 auth_failed 熔断态丢失: %+v", c2)
	}

	// 校验跨盘副本
	var copiesRaw []byte
	if err := pool.QueryRow(ctx, `SELECT copies FROM xunying_v2.works WHERE account_id='acct_owner' AND drive_id='drv_115' AND tmdb_id=1396`).Scan(&copiesRaw); err != nil {
		t.Fatalf("查询 works.copies 失败: %v", err)
	}
	var copies map[string]map[string]any
	_ = json.Unmarshal(copiesRaw, &copies)
	if _, ok := copies["S01E01"]["drv_115"]; !ok {
		t.Fatalf("缺少 drv_115 副本: %+v", copies)
	}
	if _, ok := copies["S01E01"]["drv_quark"]; !ok {
		t.Fatalf("缺少 drv_quark 跨盘副本: %+v", copies)
	}

	// 校验整理漂移忽略快照
	var orgRaw []byte
	if err := pool.QueryRow(ctx, `SELECT organized_state FROM xunying_v2.files WHERE account_id='acct_owner' AND drive_id='drv_115' AND file_id='f_115_1'`).Scan(&orgRaw); err != nil {
		t.Fatalf("查询 organized_state 失败: %v", err)
	}
	var org map[string]any
	_ = json.Unmarshal(orgRaw, &org)
	if org["driftStatus"] != "ignored" || org["ignoredName"] != "Custom Name S01E01.mkv" || org["ignoredTemplateFingerprint"] != "fp_ignored_v2" {
		t.Fatalf("整理漂移忽略快照未无损保留: %+v", org)
	}

	// 校验 AI 永久软归档 archived=true
	var archActive, archDone bool
	if err := pool.QueryRow(ctx, `SELECT archived FROM xunying_v2.messages WHERE id='acm_active'`).Scan(&archActive); err != nil {
		t.Fatalf("查询 acm_active 失败: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT archived FROM xunying_v2.messages WHERE id='acm_archived'`).Scan(&archDone); err != nil {
		t.Fatalf("查询 acm_archived 失败: %v", err)
	}
	if archActive || !archDone {
		t.Fatalf("AI 聊天归档标志异常: active=%v archived=%v", archActive, archDone)
	}

	// 校验 115 manual_confirmed 签到
	var chkStatus string
	if err := pool.QueryRow(ctx, `SELECT payload->>'status' FROM xunying_v2.events WHERE id='chk_115' AND category='checkin'`).Scan(&chkStatus); err != nil {
		t.Fatalf("查询 115 签到记录失败: %v", err)
	}
	if chkStatus != "manual_confirmed" {
		t.Fatalf("期望 115 签到状态为 manual_confirmed，实际 %q", chkStatus)
	}

	// 校验换源留言
	var repUrgent bool
	if err := pool.QueryRow(ctx, `SELECT urgent FROM xunying_v2.messages WHERE id='msg_rep_1' AND channel='work_replace'`).Scan(&repUrgent); err != nil || !repUrgent {
		t.Fatalf("换源留言未正确迁入: urgent=%v err=%v", repUrgent, err)
	}

	// 校验小雅索引
	var xyCnt int64
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM xunying_v2.xiaoya_index`).Scan(&xyCnt); err != nil || xyCnt != 2 {
		t.Fatalf("期望小雅索引 2 条，实际 %d err=%v", xyCnt, err)
	}

	// 校验再次探测 AlreadyMigrated=true
	reportAfter, err := Detect(ctx, pool, nil)
	if err != nil || !reportAfter.AlreadyMigrated || reportAfter.V2Empty {
		t.Fatalf("迁移后探测状态异常: %+v err=%v", reportAfter, err)
	}

	// 场景 7：连续执行第二次一键迁移幂等性校验
	counts1 := v2TableCounts(t, ctx, pool)
	if _, err := Run(ctx, pool, MigrateOptions{OperatorAccountID: "acct_owner", SourceLabel: "pg-test-2"}); err != nil {
		t.Fatalf("第二次幂等迁移失败: %v", err)
	}
	counts2 := v2TableCounts(t, ctx, pool)
	for tbl, c1Val := range counts1 {
		if counts2[tbl] != c1Val {
			t.Fatalf("二次迁移不幂等：表 xunying_v2.%s 首次=%d 二次=%d", tbl, c1Val, counts2[tbl])
		}
	}

	// 场景 8：全表 SHA-256 指纹断言 public.* 100% 字节未变
	fpAfter := fingerprintPublicSchema(t, ctx, pool)
	if fpAfter != fpBefore {
		t.Fatalf("违反只读老库铁律！public.* 指纹变化: before=%s after=%s", fpBefore, fpAfter)
	}
}
