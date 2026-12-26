package migratev1

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// MigrateOptions 配置一键无损迁移的行为。
type MigrateOptions struct {
	OperatorAccountID string
	SourceLabel       string
	Force             bool
	VerifyPassword    func(plain, stored string) bool
}

// MigrateResult 汇总一次无损迁移的统计结果与中文告警。
type MigrateResult struct {
	ImportedTables int              `json:"importedTables"`
	RowsByTarget   map[string]int64 `json:"rowsByTarget"`
	Warnings       []string         `json:"warnings"`
	MigratedAt     time.Time        `json:"migratedAt"`
	DurationMs     int64            `json:"durationMs"`
}

type migrator struct {
	tx      pgx.Tx
	now     time.Time
	tables  map[string]bool
	cols    map[string]map[string]bool
	result  *MigrateResult
	opts    MigrateOptions

	// 内存关联索引（用于跨表无损聚合与孤儿容错）
	knownAccounts    map[string]bool
	driveAlias       map[string]string // old connected_storage_id -> actual xunying_v2.drives.id
	driveAccount     map[string]string // drive_id -> account_id
	mediaTitleByID   map[string]legacyMediaTitle
	seasonToWork     map[string]string // seasonID + "\x00" + driveID -> workID
	seasonOnlyToWork map[string]string // seasonID -> workID（回退）
	titleDriveToWork map[string]string // accountID + "\x00" + driveID + "\x00" + mediaTitleID -> workID
	titleOnlyToWork  map[string]string // mediaTitleID -> workID（回退）
	runMetaByID      map[string]legacyRunMeta
}

type legacyMediaTitle struct {
	id            string
	tmdbID        int
	mediaType     string
	title         string
	originalTitle string
	year          int
	releaseDate   string
	posterPath    string
	backdropPath  string
	overview      string
	aliases       any
	originCountry any
	raw           []byte
}

type legacyRunMeta struct {
	id        string
	accountID string
	driveID   string
	workID    string
	seasonID  string
	startedAt time.Time
	raw       []byte
}

// Run 在单个 PostgreSQL 事务中（加顾问锁防并发重入）将 public.* 59 张老表无损幂等迁入 xunying_v2.*。
// 全程严格只对 public.* 执行 SELECT，不修改任何老表。
func Run(ctx context.Context, pool *pgxpool.Pool, opts MigrateOptions) (*MigrateResult, error) {
	if pool == nil {
		return nil, errors.New("数据库连接池未初始化，无法执行老库迁移")
	}
	start := time.Now()
	now := start.UTC()

	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("开启迁移事务失败: %w", err)
	}
	defer func() {
		_ = tx.Rollback(ctx)
	}()

	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", MigrationAdvisoryLockKey); err != nil {
		return nil, fmt.Errorf("获取老库迁移顾问锁失败: %w", err)
	}

	tables, err := listSchemaTables(ctx, tx, "public")
	if err != nil {
		return nil, fmt.Errorf("读取 public 架构表清单失败: %w", err)
	}
	cols, err := listPublicColumns(ctx, tx)
	if err != nil {
		return nil, fmt.Errorf("读取 public 架构列清单失败: %w", err)
	}

	m := &migrator{
		tx:               tx,
		now:              now,
		tables:           tables,
		cols:             cols,
		opts:             opts,
		result: &MigrateResult{
			RowsByTarget: map[string]int64{
				"accounts":     0,
				"drives":       0,
				"works":        0,
				"files":        0,
				"jobs":         0,
				"events":       0,
				"messages":     0,
				"kv_cache":     0,
				"xiaoya_index": 0,
			},
			Warnings:   []string{},
			MigratedAt: now,
		},
		knownAccounts:    map[string]bool{},
		driveAlias:       map[string]string{},
		driveAccount:     map[string]string{},
		mediaTitleByID:   map[string]legacyMediaTitle{},
		seasonToWork:     map[string]string{},
		seasonOnlyToWork: map[string]string{},
		titleDriveToWork: map[string]string{},
		titleOnlyToWork:  map[string]string{},
		runMetaByID:      map[string]legacyRunMeta{},
	}

	steps := []struct {
		name string
		fn   func(context.Context) error
	}{
		{"账号", m.migrateAccounts},
		{"账号设置", m.migrateAccountSettings},
		{"会话", m.migrateSessions},
		{"全局设置", m.migrateAppSettings},
		{"网盘连接", m.migrateDrives},
		{"网盘容量缓存", m.migrateDriveSpaceCache},
		{"作品与季集副本来源", m.migrateWorksGroup},
		{"工作流与审计链", m.migrateWorkflowRunsGroup},
		{"通知事件", m.migrateNotifications},
		{"死链记录", m.migrateDeadLinks},
		{"换源留言", m.migrateUserMessages},
		{"待替换记录", m.migratePendingReplacements},
		{"拒绝资源记录", m.migrateRejectedResources},
		{"代理记忆", m.migrateAgentMemories},
		{"TMDB 搜索缓存", m.migrateTMDBSearchCache},
		{"豆瓣映射", m.migrateDoubanMap},
		{"豆瓣想看同步", m.migrateDoubanWishItems},
		{"AI 管家会话", m.migrateChatSessions},
		{"AI 管家消息", m.migrateChatMessages},
		{"机器人消息任务", m.migrateMessagingJobs},
		{"已有库 18 表", m.migrateLibraryTables},
		{"STRM 7 表", m.migrateSTRMTables},
		{"小雅挂载与索引", m.migrateXiaoyaTables},
		{"社区解锁缓存", m.migrateCommunityUnlockCache},
		{"签到记录", m.migrateCheckinLogs},
		{"115 生活事件游标", m.migratePan115LifeCursors},
		{"媒体服务器审计状态", m.migrateMediaServerAuditState},
	}

	for _, step := range steps {
		if err := step.fn(ctx); err != nil {
			return nil, fmt.Errorf("迁移「%s」失败: %w", step.name, err)
		}
	}

	m.result.DurationMs = time.Since(start).Milliseconds()

	// 写入迁移完成摘要标记（幂等覆盖）。
	marker := mustMarshalJSON(map[string]any{
		"migratedAt":        m.result.MigratedAt.Format(time.RFC3339Nano),
		"importedTables":    m.result.ImportedTables,
		"rowsByTarget":      m.result.RowsByTarget,
		"warningCount":      len(m.result.Warnings),
		"durationMs":        m.result.DurationMs,
		"operatorAccountId": opts.OperatorAccountID,
		"sourceLabel":       opts.SourceLabel,
	})
	if err := m.putKV(ctx, "migration", "", "v1_imported", marker, nil); err != nil {
		return nil, fmt.Errorf("写入迁移完成标记失败: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("提交老库迁移事务失败: %w", err)
	}
	return m.result, nil
}

func (m *migrator) hasTable(name string) bool { return m.tables[name] }

func (m *migrator) hasCol(table, col string) bool {
	cols, ok := m.cols[table]
	return ok && cols[col]
}

func (m *migrator) warn(format string, args ...any) {
	m.result.Warnings = append(m.result.Warnings, fmt.Sprintf(format, args...))
}

func (m *migrator) addCount(target string, delta int64) {
	if delta > 0 {
		m.result.RowsByTarget[target] += delta
	}
}

func (m *migrator) markTableImported() {
	m.result.ImportedTables++
}

func (m *migrator) resolveDrive(raw string) (string, bool) {
	id := strings.TrimSpace(raw)
	if id == "" || id == "__unscoped__" {
		return "", false
	}
	if mapped, ok := m.driveAlias[id]; ok {
		return mapped, true
	}
	return "", false
}

func (m *migrator) putKV(ctx context.Context, ns, accountID, key string, val []byte, expiresAt *time.Time) error {
	cleanVal, ok := safeJSONBytes(val, "{}")
	if !ok {
		m.warn("KV %s/%s/%s 存在损坏 JSON，已降级为空对象", ns, accountID, key)
	}
	_, err := m.tx.Exec(ctx, `
		INSERT INTO xunying_v2.kv_cache (ns, account_id, k, val, expires_at, version, updated_at)
		VALUES ($1, $2, $3, $4::jsonb, $5, 1, now())
		ON CONFLICT (ns, account_id, k)
		DO UPDATE SET
			val = EXCLUDED.val,
			expires_at = EXCLUDED.expires_at,
			version = xunying_v2.kv_cache.version + 1,
			updated_at = now()
	`, ns, accountID, key, cleanVal, expiresAt)
	if err != nil {
		return err
	}
	m.addCount("kv_cache", 1)
	return nil
}

func listPublicColumns(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}) (map[string]map[string]bool, error) {
	rows, err := q.Query(ctx, `
		SELECT table_name, column_name
		FROM information_schema.columns
		WHERE table_schema = 'public'
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := map[string]map[string]bool{}
	for rows.Next() {
		var t, c string
		if err := rows.Scan(&t, &c); err != nil {
			return nil, err
		}
		if out[t] == nil {
			out[t] = map[string]bool{}
		}
		out[t][c] = true
	}
	return out, rows.Err()
}

// -----------------------------------------------------------------------------
// 账号、设置与网盘（6 张）
// -----------------------------------------------------------------------------

func (m *migrator) migrateAccounts(ctx context.Context) error {
	if !m.hasTable("accounts") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT id, username, password_hash, group_id, is_owner, created_at
		FROM public.accounts
		ORDER BY created_at ASC, id ASC
	`)
	if err != nil {
		return err
	}
	type acctRow struct {
		id           string
		username     string
		passwordHash string
		groupID      *string
		isOwner      bool
		createdAt    string
	}
	var list []acctRow
	for rows.Next() {
		var r acctRow
		if err := rows.Scan(&r.id, &r.username, &r.passwordHash, &r.groupID, &r.isOwner, &r.createdAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		// 检查是否存在不同 id 占用同一 username 的冲突。
		var existingID string
		err := m.tx.QueryRow(ctx, `SELECT id FROM xunying_v2.accounts WHERE username = $1`, r.username).Scan(&existingID)
		if err == nil && existingID != r.id {
			m.warn("账号 %s（用户名 %s）与目标库既有账号 %s 冲突，已保留备份至 kv_cache", r.id, r.username, existingID)
			if err := m.putKV(ctx, "orphan_account", r.id, r.id, mustMarshalJSON(map[string]any{
				"id": r.id, "username": r.username, "groupId": r.groupID, "isOwner": r.isOwner, "createdAt": r.createdAt,
			}), nil); err != nil {
				return err
			}
			continue
		} else if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}

		createdAt := parseTimeOrNow(r.createdAt, m.now)
		_, err = m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.accounts (id, username, password_hash, group_id, is_owner, created_at, updated_at)
			VALUES ($1, $2, $3, $4, $5, $6, now())
			ON CONFLICT (id)
			DO UPDATE SET
				username = EXCLUDED.username,
				password_hash = EXCLUDED.password_hash,
				group_id = EXCLUDED.group_id,
				is_owner = EXCLUDED.is_owner,
				updated_at = now()
		`, r.id, r.username, r.passwordHash, r.groupID, r.isOwner, createdAt)
		if err != nil {
			return err
		}
		m.knownAccounts[r.id] = true
		m.addCount("accounts", 1)
	}
	return nil
}

func (m *migrator) migrateAccountSettings(ctx context.Context) error {
	if !m.hasTable("account_settings") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `SELECT account_id, key, value FROM public.account_settings`)
	if err != nil {
		return err
	}
	grouped := map[string]map[string]any{}
	for rows.Next() {
		var acctID, k, v string
		if err := rows.Scan(&acctID, &k, &v); err != nil {
			rows.Close()
			return err
		}
		if grouped[acctID] == nil {
			grouped[acctID] = map[string]any{}
		}
		grouped[acctID][k] = encodeSettingValue(v)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for acctID, settings := range grouped {
		raw := mustMarshalJSON(settings)
		if !m.knownAccounts[acctID] {
			m.warn("账号设置归属账号 %s 不存在，已隔离保存至 kv_cache(orphan_account_setting)", acctID)
			if err := m.putKV(ctx, "orphan_account_setting", acctID, "settings", raw, nil); err != nil {
				return err
			}
			continue
		}
		_, err := m.tx.Exec(ctx, `
			UPDATE xunying_v2.accounts
			SET settings = COALESCE(settings, '{}'::jsonb) || $2::jsonb,
			    updated_at = now()
			WHERE id = $1
		`, acctID, raw)
		if err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateSessions(ctx context.Context) error {
	if !m.hasTable("sessions") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `SELECT id, account_id, expires_at, created_at FROM public.sessions`)
	if err != nil {
		return err
	}
	type sessRow struct {
		id, accountID, expiresAt, createdAt string
	}
	var list []sessRow
	for rows.Next() {
		var r sessRow
		if err := rows.Scan(&r.id, &r.accountID, &r.expiresAt, &r.createdAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	// 统一将老库会话写入 kv_cache(ns='session', account_id='', k=<sessionId>)，
	// 与网关按 sessionID 查会话的 KVGet("session", "", sid) 契约保持 100% 一致。
	for _, r := range list {
		var expPtr *time.Time
		if t, ok := parseTimeFlexible(r.expiresAt); ok {
			expPtr = &t
		}
		val := mustMarshalJSON(map[string]any{
			"id":        r.id,
			"sessionId": r.id,
			"accountId": r.accountID,
			"expiresAt": r.expiresAt,
			"createdAt": r.createdAt,
		})
		if err := m.putKV(ctx, "session", "", r.id, val, expPtr); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateAppSettings(ctx context.Context) error {
	if !m.hasTable("app_settings") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `SELECT key, value FROM public.app_settings`)
	if err != nil {
		return err
	}
	type kvRow struct{ k, v string }
	var list []kvRow
	for rows.Next() {
		var r kvRow
		if err := rows.Scan(&r.k, &r.v); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	// 逐字节保留原始字符串（特别是 session_secret），绝不经 JSON 二次解释改动字节。
	// 统一以 {"value": "<原文>"} 结构落入 kv_cache(ns='app_setting', account_id='', k=<key>)，
	// 保持读取契约清晰规范且与既有查询/测试 100% 向后兼容。
	for _, r := range list {
		val := mustMarshalJSON(map[string]string{"value": r.v})
		if err := m.putKV(ctx, "app_setting", "", r.k, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateDrives(ctx context.Context) error {
	if !m.hasTable("connected_storages") {
		return nil
	}
	m.markTableImported()

	statusCol := `'active'`
	if m.hasCol("connected_storages", "status") {
		statusCol = `COALESCE(NULLIF(status, ''), 'active')`
	}
	frozenReasonCol := `NULL::text`
	if m.hasCol("connected_storages", "frozen_reason") {
		frozenReasonCol = `frozen_reason`
	}
	frozenAtCol := `NULL::text`
	if m.hasCol("connected_storages", "frozen_at") {
		frozenAtCol = `frozen_at::text`
	}

	query := fmt.Sprintf(`
		SELECT id, account_id, provider, provider_uid, label, payload::text,
		       root_cid, movies_cid, tv_cid, anime_cid, %s, %s, %s, created_at::text
		FROM public.connected_storages
		ORDER BY account_id ASC, created_at ASC, id ASC
	`, statusCol, frozenReasonCol, frozenAtCol)

	rows, err := m.tx.Query(ctx, query)
	if err != nil {
		return err
	}
	type driveRow struct {
		id, accountID, provider, providerUID string
		label                                *string
		payloadText                          string
		rootCID, moviesCID, tvCID, animeCID  *string
		status                               string
		frozenReason, frozenAt               *string
		createdAt                            string
	}
	var list []driveRow
	for rows.Next() {
		var r driveRow
		if err := rows.Scan(
			&r.id, &r.accountID, &r.provider, &r.providerUID, &r.label, &r.payloadText,
			&r.rootCID, &r.moviesCID, &r.tvCID, &r.animeCID, &r.status, &r.frozenReason, &r.frozenAt, &r.createdAt,
		); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	orderByAcct := map[string]int{}
	for _, r := range list {
		if !m.knownAccounts[r.accountID] {
			m.warn("网盘 %s（%s/%s）归属账号 %s 不存在，已备份至 kv_cache(orphan_connected_storage)", r.id, r.provider, r.providerUID, r.accountID)
			if err := m.putKV(ctx, "orphan_connected_storage", r.accountID, r.id, mustMarshalJSON(map[string]any{
				"id": r.id, "accountId": r.accountID, "provider": r.provider, "providerUid": r.providerUID,
				"label": r.label, "credentialsEnc": r.payloadText, "rootCid": r.rootCID,
				"moviesCid": r.moviesCID, "tvCid": r.tvCID, "animeCid": r.animeCID, "createdAt": r.createdAt,
			}), nil); err != nil {
				return err
			}
			continue
		}

		// 若同一 (provider, provider_uid) 已存在不同 id 的记录，复用目标 id 并记录警告。
		targetID := r.id
		var existingID string
		err := m.tx.QueryRow(ctx, `SELECT id FROM xunying_v2.drives WHERE provider = $1 AND provider_uid = $2`, r.provider, r.providerUID).Scan(&existingID)
		if err == nil && existingID != r.id {
			m.warn("网盘 %s 与既有网盘 %s 拥有相同的 %s/%s，已映射关联至 %s", r.id, existingID, r.provider, r.providerUID, existingID)
			targetID = existingID
		} else if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}

		catCIDs := map[string]string{}
		if r.moviesCID != nil && *r.moviesCID != "" {
			catCIDs["movies"] = *r.moviesCID
		}
		if r.tvCID != nil && *r.tvCID != "" {
			catCIDs["tv"] = *r.tvCID
		}
		if r.animeCID != nil && *r.animeCID != "" {
			catCIDs["anime"] = *r.animeCID
		}
		sortOrder := orderByAcct[r.accountID]
		orderByAcct[r.accountID] = sortOrder + 1
		createdAt := parseTimeOrNow(r.createdAt, m.now)
		frozenAt := parseTimePtr(r.frozenAt)

		_, err = m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.drives (
				id, account_id, provider, provider_uid, label, credentials_enc,
				root_cid, category_cids, status, frozen_reason, frozen_at,
				sort_order, created_at, updated_at
			)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, now())
			ON CONFLICT (id)
			DO UPDATE SET
				account_id = EXCLUDED.account_id,
				provider = EXCLUDED.provider,
				provider_uid = EXCLUDED.provider_uid,
				label = EXCLUDED.label,
				credentials_enc = EXCLUDED.credentials_enc,
				root_cid = EXCLUDED.root_cid,
				category_cids = EXCLUDED.category_cids,
				status = EXCLUDED.status,
				frozen_reason = EXCLUDED.frozen_reason,
				frozen_at = EXCLUDED.frozen_at,
				sort_order = EXCLUDED.sort_order,
				updated_at = now()
		`, targetID, r.accountID, r.provider, r.providerUID, r.label, r.payloadText,
			r.rootCID, mustMarshalJSON(catCIDs), r.status, r.frozenReason, frozenAt,
			sortOrder, createdAt)
		if err != nil {
			return err
		}
		m.driveAlias[r.id] = targetID
		m.driveAccount[targetID] = r.accountID
		m.addCount("drives", 1)
	}
	return nil
}

func (m *migrator) migrateDriveSpaceCache(ctx context.Context) error {
	if !m.hasTable("drive_space_cache") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `SELECT storage_id, total_bytes, used_bytes, probed_at::text FROM public.drive_space_cache`)
	if err != nil {
		return err
	}
	type spaceRow struct {
		storageID        string
		total, used      int64
		probedAt         string
	}
	var list []spaceRow
	for rows.Next() {
		var r spaceRow
		if err := rows.Scan(&r.storageID, &r.total, &r.used, &r.probedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		driveID, ok := m.resolveDrive(r.storageID)
		if !ok {
			m.warn("网盘容量缓存 %s 找不到对应网盘记录，已保留至 kv_cache(orphan_drive_space)", r.storageID)
			if err := m.putKV(ctx, "orphan_drive_space", "", r.storageID, mustMarshalJSON(map[string]any{
				"storageId": r.storageID, "totalBytes": r.total, "usedBytes": r.used, "probedAt": r.probedAt,
			}), nil); err != nil {
				return err
			}
			continue
		}
		probedAt := parseTimePtr(&r.probedAt)
		_, err := m.tx.Exec(ctx, `
			UPDATE xunying_v2.drives
			SET space_total = $2, space_used = $3, space_probed_at = $4, updated_at = now()
			WHERE id = $1
		`, driveID, r.total, r.used, probedAt)
		if err != nil {
			return err
		}
	}
	return nil
}

// -----------------------------------------------------------------------------
// 作品、分季集、跨盘副本与来源（5 张）
// -----------------------------------------------------------------------------

func (m *migrator) migrateWorksGroup(ctx context.Context) error {
	// 1) 读取 media_titles
	if m.hasTable("media_titles") {
		m.markTableImported()
		rows, err := m.tx.Query(ctx, `SELECT id, payload FROM public.media_titles`)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			var raw []byte
			if err := rows.Scan(&id, &raw); err != nil {
				rows.Close()
				return err
			}
			obj, ok := parseJSONMap(raw)
			if !ok {
				m.warn("media_titles/%s 包含损坏 JSON，已使用空元数据回退", id)
			}
			tmdbID, _ := intFromMap(obj, "tmdbId")
			mediaType := strFromMap(obj, "type")
			if mediaType == "" {
				mediaType = "tv"
			}
			year, _ := intFromMap(obj, "year")
			m.mediaTitleByID[id] = legacyMediaTitle{
				id:            id,
				tmdbID:        tmdbID,
				mediaType:     mediaType,
				title:         strFromMap(obj, "title"),
				originalTitle: strFromMap(obj, "originalTitle"),
				year:          year,
				releaseDate:   strFromMap(obj, "releaseDate"),
				posterPath:    strFromMap(obj, "posterPath"),
				backdropPath:  strFromMap(obj, "backdropPath"),
				overview:      strFromMap(obj, "overview"),
				aliases:       obj["aliases"],
				originCountry: obj["originCountries"],
				raw:           raw,
			}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()
	}

	type workAgg struct {
		id              string
		accountID       string
		driveID         string
		mediaType       string
		tmdbID          int
		title           string
		originalTitle   string
		year            int
		posterPath      string
		releaseDate     string
		autoAcquireSet  bool
		autoAcquireAny  bool
		autoAcquireAllF bool
		status          string
		seasons         []map[string]any
		episodes        map[string]any
		copies          map[string]any
		sources         map[string]any
		extra           map[string]any
		legacyTitleID   string
		seasonIDs       []string
	}
	works := map[string]*workAgg{}
	seasonKeyToAgg := map[string]*workAgg{}
	titleKeyToAgg := map[string]*workAgg{}

	ensureWork := func(accountID, driveID string, mt legacyMediaTitle) *workAgg {
		key := accountID + "\x00" + driveID + "\x00" + mt.mediaType + "\x00" + fmt.Sprintf("%d", mt.tmdbID)
		if w, ok := works[key]; ok {
			return w
		}
		id := deterministicID("wrk", accountID, driveID, mt.mediaType, fmt.Sprintf("%d", mt.tmdbID))
		extra := map[string]any{
			"legacyMediaTitleId": mt.id,
		}
		if mt.backdropPath != "" {
			extra["backdropPath"] = mt.backdropPath
		}
		if mt.overview != "" {
			extra["overview"] = mt.overview
		}
		if mt.aliases != nil {
			extra["aliases"] = mt.aliases
		}
		if mt.originCountry != nil {
			extra["originCountries"] = mt.originCountry
		}
		w := &workAgg{
			id:              id,
			accountID:       accountID,
			driveID:         driveID,
			mediaType:       mt.mediaType,
			tmdbID:          mt.tmdbID,
			title:           mt.title,
			originalTitle:   mt.originalTitle,
			year:            mt.year,
			posterPath:      mt.posterPath,
			releaseDate:     mt.releaseDate,
			autoAcquireAllF: true,
			status:          "tracking",
			seasons:         []map[string]any{},
			episodes:        map[string]any{},
			copies:          map[string]any{},
			sources:         map[string]any{},
			extra:           extra,
			legacyTitleID:   mt.id,
		}
		works[key] = w
		m.titleDriveToWork[accountID+"\x00"+driveID+"\x00"+mt.id] = id
		if _, exists := m.titleOnlyToWork[mt.id]; !exists {
			m.titleOnlyToWork[mt.id] = id
		}
		titleKeyToAgg[accountID+"\x00"+driveID+"\x00"+mt.mediaType+":"+fmt.Sprintf("%d", mt.tmdbID)] = w
		titleKeyToAgg[accountID+"\x00"+driveID+"\x00"+mt.id] = w
		return w
	}

	// 2) tracked_seasons
	seasonDriveRaw := map[string]string{} // seasonID -> raw connected_storage_id
	if m.hasTable("tracked_seasons") {
		m.markTableImported()
		acctCol := `'acct_default'`
		if m.hasCol("tracked_seasons", "account_id") {
			acctCol = `COALESCE(NULLIF(account_id, ''), 'acct_default')`
		}
		storageCol := `'__unscoped__'`
		if m.hasCol("tracked_seasons", "connected_storage_id") {
			storageCol = `COALESCE(NULLIF(connected_storage_id, ''), '__unscoped__')`
		}
		q := fmt.Sprintf(`SELECT id, media_title_id, %s, %s, payload FROM public.tracked_seasons ORDER BY id ASC`, acctCol, storageCol)
		rows, err := m.tx.Query(ctx, q)
		if err != nil {
			return err
		}
		type tsRow struct {
			seasonID, titleID, acctID, rawStorage string
			raw                                   []byte
		}
		var tsList []tsRow
		for rows.Next() {
			var r tsRow
			if err := rows.Scan(&r.seasonID, &r.titleID, &r.acctID, &r.rawStorage, &r.raw); err != nil {
				rows.Close()
				return err
			}
			tsList = append(tsList, r)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()

		for _, r := range tsList {
			seasonID, titleID, acctID, rawStorage, raw := r.seasonID, r.titleID, r.acctID, r.rawStorage, r.raw
			mt, ok := m.mediaTitleByID[titleID]
			if !ok {
				m.warn("tracked_seasons/%s 引用了不存在的 media_title_id=%s，已保留至 kv_cache", seasonID, titleID)
				if err := m.putKV(ctx, "orphan_tracked_season", acctID, seasonID+":"+rawStorage, raw, nil); err != nil {
					return err
				}
				continue
			}
			driveID := rawStorage
			if mapped, found := m.resolveDrive(rawStorage); found {
				driveID = mapped
			}
			w := ensureWork(acctID, driveID, mt)
			obj, valid := parseJSONMap(raw)
			if !valid {
				m.warn("tracked_seasons/%s 包含损坏 JSON", seasonID)
			}
			obj["legacySeasonId"] = seasonID
			obj["legacyStorageId"] = rawStorage
			w.seasons = append(w.seasons, obj)
			w.seasonIDs = append(w.seasonIDs, seasonID)
			if st := strFromMap(obj, "status"); st != "" {
				w.status = st
			}
			if aa, has := boolFromMap(obj, "autoAcquire"); has {
				w.autoAcquireSet = true
				if aa {
					w.autoAcquireAny = true
					w.autoAcquireAllF = false
				}
			}
			seasonKeyToAgg[seasonID+"\x00"+rawStorage] = w
			seasonKeyToAgg[seasonID+"\x00"+driveID] = w
			if _, exists := seasonKeyToAgg[seasonID]; !exists {
				seasonKeyToAgg[seasonID] = w
			}
			m.seasonToWork[seasonID+"\x00"+rawStorage] = w.id
			m.seasonToWork[seasonID+"\x00"+driveID] = w.id
			if _, exists := m.seasonOnlyToWork[seasonID]; !exists {
				m.seasonOnlyToWork[seasonID] = w.id
			}
			seasonDriveRaw[seasonID] = driveID
		}
	}

	// 确保即使没有 tracked_seasons 的 media_titles 也不会丢失（落盘至 __unscoped__）。
	for _, mt := range m.mediaTitleByID {
		if _, has := m.titleOnlyToWork[mt.id]; !has {
			ensureWork("acct_default", "__unscoped__", mt)
		}
	}

	// 3) episode_states
	if m.hasTable("episode_states") {
		m.markTableImported()
		storageCol := `'__unscoped__'`
		if m.hasCol("episode_states", "connected_storage_id") {
			storageCol = `COALESCE(NULLIF(connected_storage_id, ''), '__unscoped__')`
		}
		q := fmt.Sprintf(`SELECT tracked_season_id, %s, episode_code, payload FROM public.episode_states`, storageCol)
		rows, err := m.tx.Query(ctx, q)
		if err != nil {
			return err
		}
		type esRow struct {
			seasonID, rawStorage, epCode string
			raw                          []byte
		}
		var esList []esRow
		for rows.Next() {
			var r esRow
			if err := rows.Scan(&r.seasonID, &r.rawStorage, &r.epCode, &r.raw); err != nil {
				rows.Close()
				return err
			}
			esList = append(esList, r)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()

		for _, r := range esList {
			seasonID, rawStorage, epCode, raw := r.seasonID, r.rawStorage, r.epCode, r.raw
			w := seasonKeyToAgg[seasonID+"\x00"+rawStorage]
			if w == nil {
				if mapped, ok := m.resolveDrive(rawStorage); ok {
					w = seasonKeyToAgg[seasonID+"\x00"+mapped]
				}
			}
			if w == nil {
				w = seasonKeyToAgg[seasonID]
			}
			if w == nil {
				m.warn("episode_states/%s/%s 找不到对应 tracked_season，已保留至 kv_cache", seasonID, epCode)
				if err := m.putKV(ctx, "orphan_episode_state", "", seasonID+":"+rawStorage+":"+epCode, raw, nil); err != nil {
					return err
				}
				continue
			}
			obj, ok := parseJSONMap(raw)
			if !ok {
				m.warn("episode_states/%s/%s 包含损坏 JSON", seasonID, epCode)
			}
			obj["trackedSeasonId"] = seasonID
			obj["episodeCode"] = epCode
			w.episodes[epCode] = obj
		}
	}

	// 4) episode_copies（跨盘副本保真）
	if m.hasTable("episode_copies") {
		m.markTableImported()
		rows, err := m.tx.Query(ctx, `
			SELECT tracked_season_id, episode_code, storage_id, file_ids::text, size_bytes, quality, run_id, recorded_at::text
			FROM public.episode_copies
			ORDER BY tracked_season_id, episode_code, storage_id
		`)
		if err != nil {
			return err
		}
		type ecRow struct {
			seasonID, epCode, storageID, fileIDsText, runID, recordedAt string
			sizeBytes                                                   *int64
			quality                                                     *string
		}
		var ecList []ecRow
		for rows.Next() {
			var r ecRow
			if err := rows.Scan(&r.seasonID, &r.epCode, &r.storageID, &r.fileIDsText, &r.sizeBytes, &r.quality, &r.runID, &r.recordedAt); err != nil {
				rows.Close()
				return err
			}
			ecList = append(ecList, r)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()

		for _, r := range ecList {
			seasonID, epCode, storageID, fileIDsText, runID, recordedAt := r.seasonID, r.epCode, r.storageID, r.fileIDsText, r.runID, r.recordedAt
			var fileIDs any
			if json.Valid([]byte(fileIDsText)) {
				fileIDs = json.RawMessage(fileIDsText)
			} else {
				fileIDs = []string{}
			}
			entry := map[string]any{
				"storageId":  storageID,
				"fileIds":    fileIDs,
				"sizeBytes":  r.sizeBytes,
				"quality":    r.quality,
				"runId":      runID,
				"recordedAt": recordedAt,
			}
			w := seasonKeyToAgg[seasonID+"\x00"+storageID]
			if w == nil {
				if mapped, ok := m.resolveDrive(storageID); ok {
					w = seasonKeyToAgg[seasonID+"\x00"+mapped]
				}
			}
			if w == nil {
				w = seasonKeyToAgg[seasonID]
			}
			if w == nil {
				m.warn("episode_copies/%s/%s/%s 找不到对应 tracked_season，已保留至 kv_cache", seasonID, epCode, storageID)
				if err := m.putKV(ctx, "orphan_episode_copy", "", seasonID+":"+epCode+":"+storageID, mustMarshalJSON(entry), nil); err != nil {
					return err
				}
				continue
			}
			epMap, _ := w.copies[epCode].(map[string]any)
			if epMap == nil {
				epMap = map[string]any{}
				w.copies[epCode] = epMap
			}
			epMap[storageID] = entry
		}
	}

	// 5) episode_sources
	if m.hasTable("episode_sources") {
		m.markTableImported()
		rows, err := m.tx.Query(ctx, `
			SELECT account_id, drive, title_key, episode, link_key, label, size_bytes, run_id, recorded_at::text
			FROM public.episode_sources
		`)
		if err != nil {
			return err
		}
		type esrcRow struct {
			acctID, drive, titleKey, episode, label, runID, recordedAt string
			linkKey                                                    *string
			sizeBytes                                                  *int64
		}
		var esrcList []esrcRow
		for rows.Next() {
			var r esrcRow
			if err := rows.Scan(&r.acctID, &r.drive, &r.titleKey, &r.episode, &r.linkKey, &r.label, &r.sizeBytes, &r.runID, &r.recordedAt); err != nil {
				rows.Close()
				return err
			}
			esrcList = append(esrcList, r)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()

		for _, r := range esrcList {
			acctID, drive, titleKey, episode := r.acctID, r.drive, r.titleKey, r.episode
			entry := map[string]any{
				"accountId":  acctID,
				"drive":      drive,
				"titleKey":   titleKey,
				"episode":    episode,
				"linkKey":    r.linkKey,
				"label":      r.label,
				"sizeBytes":  r.sizeBytes,
				"runId":      r.runID,
				"recordedAt": r.recordedAt,
			}
			driveID := drive
			if mapped, ok := m.resolveDrive(drive); ok {
				driveID = mapped
			}
			w := titleKeyToAgg[acctID+"\x00"+driveID+"\x00"+titleKey]
			if w == nil {
				// 尝试按 account + titleKey 在任意盘上匹配（兼容老数据 drive=''）
				for _, cand := range works {
					if cand.accountID == acctID && (cand.legacyTitleID == titleKey || fmt.Sprintf("%s:%d", cand.mediaType, cand.tmdbID) == titleKey) {
						w = cand
						break
					}
				}
			}
			if w == nil {
				m.warn("episode_sources/%s/%s/%s 找不到对应作品，已保留至 kv_cache", acctID, titleKey, episode)
				if err := m.putKV(ctx, "orphan_episode_source", acctID, drive+":"+titleKey+":"+episode, mustMarshalJSON(entry), nil); err != nil {
					return err
				}
				continue
			}
			srcKey := episode
			if drive != "" {
				srcKey = episode + "@" + drive
			}
			w.sources[srcKey] = entry
		}
	}

	// 按确定顺序 upsert 全部 works
	keys := make([]string, 0, len(works))
	for k := range works {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		w := works[k]
		var autoAcquire *bool
		if w.autoAcquireSet {
			val := w.autoAcquireAny && !w.autoAcquireAllF
			autoAcquire = &val
		}
		if len(w.seasonIDs) > 0 {
			w.extra["legacySeasonIds"] = w.seasonIDs
		}
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.works (
				id, account_id, drive_id, media_type, tmdb_id,
				title, original_title, year, poster_path, release_date,
				auto_acquire, status, seasons, episodes, copies, sources, extra,
				created_at, updated_at
			)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb, $15::jsonb, $16::jsonb, $17::jsonb, now(), now())
			ON CONFLICT (account_id, drive_id, media_type, tmdb_id)
			DO UPDATE SET
				title = EXCLUDED.title,
				original_title = EXCLUDED.original_title,
				year = EXCLUDED.year,
				poster_path = EXCLUDED.poster_path,
				release_date = EXCLUDED.release_date,
				auto_acquire = EXCLUDED.auto_acquire,
				status = EXCLUDED.status,
				seasons = EXCLUDED.seasons,
				episodes = EXCLUDED.episodes,
				copies = EXCLUDED.copies,
				sources = EXCLUDED.sources,
				extra = EXCLUDED.extra,
				updated_at = now()
		`, w.id, w.accountID, w.driveID, w.mediaType, w.tmdbID,
			w.title, w.originalTitle, w.year, nilIfEmpty(w.posterPath), nilIfEmpty(w.releaseDate),
			autoAcquire, w.status, mustMarshalJSON(w.seasons), mustMarshalJSON(w.episodes),
			mustMarshalJSON(w.copies), mustMarshalJSON(w.sources), mustMarshalJSON(w.extra))
		if err != nil {
			return err
		}
		m.addCount("works", 1)
	}
	_ = seasonDriveRaw
	return nil
}

// -----------------------------------------------------------------------------
// 工作流与审计链（5 张）
// -----------------------------------------------------------------------------

func (m *migrator) migrateWorkflowRunsGroup(ctx context.Context) error {
	snapshotsByRun := map[string][]map[string]any{}
	decisionsByRun := map[string][]map[string]any{}
	stepsByRun := map[string][]map[string]any{}
	attemptsByRun := map[string][]map[string]any{}

	// 先读取 workflow_runs 主表
	if m.hasTable("workflow_runs") {
		m.markTableImported()
		acctCol := `'acct_default'`
		if m.hasCol("workflow_runs", "account_id") {
			acctCol = `COALESCE(NULLIF(account_id, ''), 'acct_default')`
		}
		storageCol := `'__unscoped__'`
		if m.hasCol("workflow_runs", "connected_storage_id") {
			storageCol = `COALESCE(NULLIF(connected_storage_id, ''), '__unscoped__')`
		}
		q := fmt.Sprintf(`SELECT id, tracked_season_id, %s, %s, payload FROM public.workflow_runs ORDER BY id ASC`, acctCol, storageCol)
		rows, err := m.tx.Query(ctx, q)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id, seasonID, acctID, rawStorage string
			var raw []byte
			if err := rows.Scan(&id, &seasonID, &acctID, &rawStorage, &raw); err != nil {
				rows.Close()
				return err
			}
			driveID := ""
			if mapped, ok := m.resolveDrive(rawStorage); ok {
				driveID = mapped
			} else if rawStorage != "" && rawStorage != "__unscoped__" {
				driveID = rawStorage
			}
			workID := m.seasonToWork[seasonID+"\x00"+rawStorage]
			if workID == "" && driveID != "" {
				workID = m.seasonToWork[seasonID+"\x00"+driveID]
			}
			if workID == "" {
				workID = m.seasonOnlyToWork[seasonID]
			}
			obj, _ := parseJSONMap(raw)
			startedAt := parseTimeOrNow(strFromMap(obj, "startedAt"), m.now)
			m.runMetaByID[id] = legacyRunMeta{
				id:        id,
				accountID: acctID,
				driveID:   driveID,
				workID:    workID,
				seasonID:  seasonID,
				startedAt: startedAt,
				raw:       raw,
			}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()
	}

	// 读取 4 张子审计表；遇孤儿任务写入 kv_cache 并记 warning，绝不崩溃。
	loadChild := func(table, idExpr, query, bucketName string, dst map[string][]map[string]any) error {
		if !m.hasTable(table) {
			return nil
		}
		m.markTableImported()
		rows, err := m.tx.Query(ctx, query)
		if err != nil {
			return err
		}
		type childRow struct {
			extraID string
			runID   string
			ordinal int
			raw     []byte
		}
		var list []childRow
		for rows.Next() {
			var r childRow
			if idExpr != "" {
				if err := rows.Scan(&r.extraID, &r.runID, &r.ordinal, &r.raw); err != nil {
					rows.Close()
					return err
				}
			} else {
				if err := rows.Scan(&r.runID, &r.ordinal, &r.raw); err != nil {
					rows.Close()
					return err
				}
			}
			list = append(list, r)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()

		for _, r := range list {
			obj, valid := parseJSONMap(r.raw)
			if !valid {
				m.warn("%s/%s#%d 包含损坏 JSON", table, r.runID, r.ordinal)
			}
			obj["_ordinal"] = r.ordinal
			if r.extraID != "" {
				obj["_id"] = r.extraID
			}
			if _, ok := m.runMetaByID[r.runID]; !ok {
				m.warn("%s 记录归属的 workflow_run %s 不存在，已隔离保存至 kv_cache", table, r.runID)
				k := fmt.Sprintf("%s:%s:%d:%s", table, r.runID, r.ordinal, r.extraID)
				if err := m.putKV(ctx, "orphan_workflow_child", "", k, mustMarshalJSON(map[string]any{
					"table": table, "workflowRunId": r.runID, "ordinal": r.ordinal, "data": obj,
				}), nil); err != nil {
					return err
				}
				continue
			}
			dst[r.runID] = append(dst[r.runID], obj)
		}
		_ = bucketName
		return nil
	}

	if err := loadChild("resource_snapshots", "id",
		`SELECT id, workflow_run_id, ordinal, payload FROM public.resource_snapshots ORDER BY workflow_run_id, ordinal`,
		"snapshots", snapshotsByRun); err != nil {
		return err
	}
	if err := loadChild("agent_decisions", "",
		`SELECT workflow_run_id, ordinal, payload FROM public.agent_decisions ORDER BY workflow_run_id, ordinal`,
		"decisions", decisionsByRun); err != nil {
		return err
	}
	if err := loadChild("agent_steps", "",
		`SELECT workflow_run_id, ordinal, payload FROM public.agent_steps ORDER BY workflow_run_id, ordinal`,
		"steps", stepsByRun); err != nil {
		return err
	}
	if err := loadChild("transfer_attempts", "id",
		`SELECT id, workflow_run_id, ordinal, payload FROM public.transfer_attempts ORDER BY workflow_run_id, ordinal`,
		"attempts", attemptsByRun); err != nil {
		return err
	}

	// 写入 xunying_v2.jobs
	runIDs := make([]string, 0, len(m.runMetaByID))
	for id := range m.runMetaByID {
		runIDs = append(runIDs, id)
	}
	sort.Strings(runIDs)
	for _, id := range runIDs {
		meta := m.runMetaByID[id]
		obj, _ := parseJSONMap(meta.raw)
		kind := strFromMap(obj, "kind")
		if kind == "" {
			kind = "workflow_run"
		}
		status := strFromMap(obj, "status")
		if status == "" {
			status = "unknown"
		}
		attempts, _ := intFromMap(obj, "autoRequeueCount")
		var nextAttempt *time.Time
		if raw := strFromMap(obj, "nextAttemptAt"); raw != "" {
			if t, ok := parseTimeFlexible(raw); ok {
				nextAttempt = &t
			}
		}
		var finishedAt *time.Time
		if raw := strFromMap(obj, "finishedAt"); raw != "" {
			if t, ok := parseTimeFlexible(raw); ok {
				finishedAt = &t
			}
		}
		progress := []byte("{}")
		if p, ok := obj["progress"]; ok && p != nil {
			progress = mustMarshalJSON(p)
		}
		steps := []byte("[]")
		if s := stepsByRun[id]; len(s) > 0 {
			steps = mustMarshalJSON(s)
		}
		payload := map[string]any{
			"legacyRun":       obj,
			"trackedSeasonId": meta.seasonID,
		}
		if sn := snapshotsByRun[id]; len(sn) > 0 {
			payload["snapshots"] = sn
		}
		if dc := decisionsByRun[id]; len(dc) > 0 {
			payload["decisions"] = dc
		}
		if ta := attemptsByRun[id]; len(ta) > 0 {
			payload["transferAttempts"] = ta
		}
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.jobs (
				id, account_id, drive_id, work_id, kind, status, priority,
				progress, payload, result, steps, attempts, next_attempt_at,
				started_at, finished_at, updated_at
			)
			VALUES ($1, $2, $3, $4, $5, $6, 0, $7::jsonb, $8::jsonb, '{}'::jsonb, $9::jsonb, $10, $11, $12, $13, now())
			ON CONFLICT (id)
			DO UPDATE SET
				account_id = EXCLUDED.account_id,
				drive_id = EXCLUDED.drive_id,
				work_id = EXCLUDED.work_id,
				kind = EXCLUDED.kind,
				status = EXCLUDED.status,
				progress = EXCLUDED.progress,
				payload = EXCLUDED.payload,
				steps = EXCLUDED.steps,
				attempts = EXCLUDED.attempts,
				next_attempt_at = EXCLUDED.next_attempt_at,
				finished_at = EXCLUDED.finished_at,
				updated_at = now()
		`, id, meta.accountID, nilIfEmpty(meta.driveID), nilIfEmpty(meta.workID), kind, status,
			progress, mustMarshalJSON(payload), steps, attempts, nextAttempt, meta.startedAt, finishedAt)
		if err != nil {
			return err
		}
		m.addCount("jobs", 1)
	}
	return nil
}

func (m *migrator) migrateNotifications(ctx context.Context) error {
	if !m.hasTable("notifications") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `SELECT id, workflow_run_id, ordinal, payload FROM public.notifications ORDER BY workflow_run_id, ordinal`)
	if err != nil {
		return err
	}
	type nRow struct {
		id, runID string
		ordinal   int
		raw       []byte
	}
	var list []nRow
	for rows.Next() {
		var r nRow
		if err := rows.Scan(&r.id, &r.runID, &r.ordinal, &r.raw); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		obj, ok := parseJSONMap(r.raw)
		if !ok {
			m.warn("notifications/%s 包含损坏 JSON", r.id)
		}
		acctID := strFromMap(obj, "accountId")
		driveID := strFromMap(obj, "connectedStorageId")
		workID := ""
		if run, exists := m.runMetaByID[r.runID]; exists {
			if acctID == "" {
				acctID = run.accountID
			}
			if driveID == "" {
				driveID = run.driveID
			}
			workID = run.workID
		}
		if acctID == "" {
			acctID = "acct_default"
		}
		if mapped, found := m.resolveDrive(driveID); found {
			driveID = mapped
		}
		kind := strFromMap(obj, "kind")
		if kind == "" {
			kind = "notification"
		}
		createdAt := parseTimeOrNow(strFromMap(obj, "createdAt"), m.now)
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.events (
				id, account_id, drive_id, work_id, job_id, category, kind, level, read, title, message, payload, created_at
			)
			VALUES ($1, $2, $3, $4, $5, 'notification', $6, 'info', false, $7, $8, $9::jsonb, $10)
			ON CONFLICT (id)
			DO UPDATE SET
				account_id = EXCLUDED.account_id,
				drive_id = EXCLUDED.drive_id,
				work_id = EXCLUDED.work_id,
				job_id = EXCLUDED.job_id,
				kind = EXCLUDED.kind,
				title = EXCLUDED.title,
				message = EXCLUDED.message,
				payload = EXCLUDED.payload
		`, r.id, acctID, nilIfEmpty(driveID), nilIfEmpty(workID), nilIfEmpty(r.runID),
			kind, strFromMap(obj, "title"), strFromMap(obj, "body"), mustMarshalJSON(obj), createdAt)
		if err != nil {
			return err
		}
		m.addCount("events", 1)
	}
	return nil
}

func (m *migrator) migrateDeadLinks(ctx context.Context) error {
	if !m.hasTable("dead_links") {
		return nil
	}
	m.markTableImported()

	permCol := `true`
	if m.hasCol("dead_links", "permanent") {
		permCol = `COALESCE(permanent, true)`
	}
	expCol := `NULL::text`
	if m.hasCol("dead_links", "expires_at") {
		expCol = `expires_at::text`
	}
	q := fmt.Sprintf(`SELECT key, kind, reason, %s, %s, recorded_at::text FROM public.dead_links`, permCol, expCol)
	rows, err := m.tx.Query(ctx, q)
	if err != nil {
		return err
	}
	type dlRow struct {
		key, kind, reason string
		permanent         bool
		expiresAt         *string
		recordedAt        string
	}
	var list []dlRow
	for rows.Next() {
		var r dlRow
		if err := rows.Scan(&r.key, &r.kind, &r.reason, &r.permanent, &r.expiresAt, &r.recordedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"key": r.key, "kind": r.kind, "reason": r.reason,
			"permanent": r.permanent, "expiresAt": r.expiresAt, "recordedAt": r.recordedAt,
		})
		if err := m.putKV(ctx, "dead_link", "", r.key, val, parseTimePtr(r.expiresAt)); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateUserMessages(ctx context.Context) error {
	if !m.hasTable("user_messages") {
		return nil
	}
	m.markTableImported()

	delCol := `false`
	if m.hasCol("user_messages", "delete_old_on_success") {
		delCol = `COALESCE(delete_old_on_success, false)`
	}
	q := fmt.Sprintf(`
		SELECT id, account_id, drive, title_key, body, episode_tags, status, urgent,
		       run_id, reply, created_at::text, updated_at::text, processed_at::text, %s
		FROM public.user_messages
	`, delCol)
	rows, err := m.tx.Query(ctx, q)
	if err != nil {
		return err
	}
	type umRow struct {
		id, acctID, drive, titleKey, body, episodeTags, status string
		urgent, deleteOld                                      bool
		runID, reply, processedAt                              *string
		createdAt, updatedAt                                   string
	}
	var list []umRow
	for rows.Next() {
		var r umRow
		if err := rows.Scan(&r.id, &r.acctID, &r.drive, &r.titleKey, &r.body, &r.episodeTags, &r.status, &r.urgent,
			&r.runID, &r.reply, &r.createdAt, &r.updatedAt, &r.processedAt, &r.deleteOld); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		driveID := r.drive
		if mapped, ok := m.resolveDrive(r.drive); ok {
			driveID = mapped
		}
		workID := m.titleDriveToWork[r.acctID+"\x00"+driveID+"\x00"+r.titleKey]
		if workID == "" {
			workID = m.titleOnlyToWork[r.titleKey]
		}
		var tags any = []string{}
		if json.Valid([]byte(r.episodeTags)) {
			tags = json.RawMessage(r.episodeTags)
		}
		meta := mustMarshalJSON(map[string]any{
			"episodeTags":        tags,
			"runId":              r.runID,
			"reply":              r.reply,
			"processedAt":        r.processedAt,
			"deleteOldOnSuccess": r.deleteOld,
			"rawDrive":           r.drive,
		})
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.messages (
				id, account_id, channel, conversation_id, drive_id, work_id,
				role, status, urgent, archived, content, meta, created_at, updated_at
			)
			VALUES ($1, $2, 'work_replace', $3, $4, $5, 'user', $6, $7, false, $8, $9::jsonb, $10, $11)
			ON CONFLICT (id)
			DO UPDATE SET
				account_id = EXCLUDED.account_id,
				conversation_id = EXCLUDED.conversation_id,
				drive_id = EXCLUDED.drive_id,
				work_id = EXCLUDED.work_id,
				status = EXCLUDED.status,
				urgent = EXCLUDED.urgent,
				content = EXCLUDED.content,
				meta = EXCLUDED.meta,
				updated_at = EXCLUDED.updated_at
		`, r.id, r.acctID, r.titleKey, nilIfEmpty(driveID), nilIfEmpty(workID),
			r.status, r.urgent, r.body, meta, parseTimeOrNow(r.createdAt, m.now), parseTimeOrNow(r.updatedAt, m.now))
		if err != nil {
			return err
		}
		m.addCount("messages", 1)
	}
	return nil
}

func (m *migrator) migratePendingReplacements(ctx context.Context) error {
	if !m.hasTable("pending_replacements") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `SELECT account_id, drive, title_key, episode, message_id, requested_at::text FROM public.pending_replacements`)
	if err != nil {
		return err
	}
	type prRow struct{ acctID, drive, titleKey, ep, msgID, reqAt string }
	var list []prRow
	for rows.Next() {
		var r prRow
		if err := rows.Scan(&r.acctID, &r.drive, &r.titleKey, &r.ep, &r.msgID, &r.reqAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		k := r.drive + ":" + r.titleKey + ":" + r.ep
		val := mustMarshalJSON(map[string]any{
			"accountId": r.acctID, "drive": r.drive, "titleKey": r.titleKey,
			"episode": r.ep, "messageId": r.msgID, "requestedAt": r.reqAt,
		})
		if err := m.putKV(ctx, "pending_replacement", r.acctID, k, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateRejectedResources(ctx context.Context) error {
	if !m.hasTable("rejected_resources") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT id, account_id, title_key, episode, link_key, label, size_bytes, reason, message_id, created_at::text
		FROM public.rejected_resources
	`)
	if err != nil {
		return err
	}
	type rrRow struct {
		id, acctID, titleKey, ep, label, reason, createdAt string
		linkKey, messageID                                 *string
		sizeBytes                                          *int64
	}
	var list []rrRow
	for rows.Next() {
		var r rrRow
		if err := rows.Scan(&r.id, &r.acctID, &r.titleKey, &r.ep, &r.linkKey, &r.label, &r.sizeBytes, &r.reason, &r.messageID, &r.createdAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		workID := m.titleOnlyToWork[r.titleKey]
		payload := mustMarshalJSON(map[string]any{
			"titleKey": r.titleKey, "episode": r.ep, "linkKey": r.linkKey,
			"label": r.label, "sizeBytes": r.sizeBytes, "reason": r.reason, "messageId": r.messageID,
		})
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.events (
				id, account_id, work_id, category, kind, level, read, title, message, payload, created_at
			)
			VALUES ($1, $2, $3, 'rejected_resource', 'rejected_resource', 'info', true, $4, $5, $6::jsonb, $7)
			ON CONFLICT (id)
			DO UPDATE SET title = EXCLUDED.title, message = EXCLUDED.message, payload = EXCLUDED.payload
		`, r.id, r.acctID, nilIfEmpty(workID), r.label, r.reason, payload, parseTimeOrNow(r.createdAt, m.now))
		if err != nil {
			return err
		}
		m.addCount("events", 1)
	}
	return nil
}

// -----------------------------------------------------------------------------
// 记忆 / 豆瓣 / AI 管家 / 机器人（7 张）
// -----------------------------------------------------------------------------

func (m *migrator) migrateAgentMemories(ctx context.Context) error {
	if !m.hasTable("agent_memories") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT id, account_id, scope, title_key, name, description, kind, body,
		       provider, created_at::text, updated_at::text, last_used_at::text, source_run_id
		FROM public.agent_memories
	`)
	if err != nil {
		return err
	}
	type amRow struct {
		id, acctID, scope, titleKey, name, desc, kind, body, createdAt, updatedAt string
		provider, lastUsedAt, sourceRunID                                         *string
	}
	var list []amRow
	for rows.Next() {
		var r amRow
		if err := rows.Scan(&r.id, &r.acctID, &r.scope, &r.titleKey, &r.name, &r.desc, &r.kind, &r.body,
			&r.provider, &r.createdAt, &r.updatedAt, &r.lastUsedAt, &r.sourceRunID); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"id": r.id, "accountId": r.acctID, "scope": r.scope, "titleKey": r.titleKey,
			"name": r.name, "description": r.desc, "kind": r.kind, "body": r.body,
			"provider": r.provider, "createdAt": r.createdAt, "updatedAt": r.updatedAt,
			"lastUsedAt": r.lastUsedAt, "sourceRunId": r.sourceRunID,
		})
		if err := m.putKV(ctx, "agent_memory", r.acctID, r.id, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateTMDBSearchCache(ctx context.Context) error {
	if !m.hasTable("tmdb_search_cache") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `SELECT cache_key, payload, expires_at::text FROM public.tmdb_search_cache`)
	if err != nil {
		return err
	}
	type cRow struct {
		key       string
		payload   []byte
		expiresAt string
	}
	var list []cRow
	for rows.Next() {
		var r cRow
		if err := rows.Scan(&r.key, &r.payload, &r.expiresAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		if err := m.putKV(ctx, "tmdb_cache", "", r.key, r.payload, parseTimePtr(&r.expiresAt)); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateDoubanMap(ctx context.Context) error {
	if !m.hasTable("douban_tmdb_map") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT douban_id, imdb_id, media_type, tmdb_id, season_number, title, year, confidence, updated_at::text
		FROM public.douban_tmdb_map
	`)
	if err != nil {
		return err
	}
	type dmRow struct {
		doubanID, mediaType, title, confidence, updatedAt string
		imdbID                                            *string
		tmdbID                                            int
		seasonNumber, year                                *int
	}
	var list []dmRow
	for rows.Next() {
		var r dmRow
		if err := rows.Scan(&r.doubanID, &r.imdbID, &r.mediaType, &r.tmdbID, &r.seasonNumber, &r.title, &r.year, &r.confidence, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"doubanId": r.doubanID, "imdbId": r.imdbID, "mediaType": r.mediaType, "tmdbId": r.tmdbID,
			"seasonNumber": r.seasonNumber, "title": r.title, "year": r.year, "confidence": r.confidence, "updatedAt": r.updatedAt,
		})
		if err := m.putKV(ctx, "douban_map", "", r.doubanID, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateDoubanWishItems(ctx context.Context) error {
	if !m.hasTable("douban_wish_sync_items") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, douban_id, title, year, media_type, tmdb_id, season_number,
		       status, workflow_run_id, note, wished_at::text, synced_at::text
		FROM public.douban_wish_sync_items
	`)
	if err != nil {
		return err
	}
	type dwRow struct {
		acctID, doubanID, title, status, syncedAt string
		year, tmdbID, seasonNumber                *int
		mediaType, runID, note, wishedAt          *string
	}
	var list []dwRow
	for rows.Next() {
		var r dwRow
		if err := rows.Scan(&r.acctID, &r.doubanID, &r.title, &r.year, &r.mediaType, &r.tmdbID, &r.seasonNumber,
			&r.status, &r.runID, &r.note, &r.wishedAt, &r.syncedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"accountId": r.acctID, "doubanId": r.doubanID, "title": r.title, "year": r.year,
			"mediaType": r.mediaType, "tmdbId": r.tmdbID, "seasonNumber": r.seasonNumber,
			"status": r.status, "workflowRunId": r.runID, "note": r.note, "wishedAt": r.wishedAt, "syncedAt": r.syncedAt,
		})
		if err := m.putKV(ctx, "douban_wish", r.acctID, r.doubanID, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateChatSessions(ctx context.Context) error {
	if !m.hasTable("agent_chat_sessions") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT id, account_id, channel, conversation_id, summary, created_at::text, updated_at::text
		FROM public.agent_chat_sessions
	`)
	if err != nil {
		return err
	}
	type csRow struct {
		id, acctID, channel, convID, createdAt, updatedAt string
		summary                                           *string
	}
	var list []csRow
	for rows.Next() {
		var r csRow
		if err := rows.Scan(&r.id, &r.acctID, &r.channel, &r.convID, &r.summary, &r.createdAt, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"id": r.id, "accountId": r.acctID, "channel": r.channel, "conversationId": r.convID,
			"summary": r.summary, "createdAt": r.createdAt, "updatedAt": r.updatedAt,
		})
		if err := m.putKV(ctx, "chat_session", r.acctID, r.id, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateChatMessages(ctx context.Context) error {
	if !m.hasTable("agent_chat_messages") {
		return nil
	}
	m.markTableImported()

	archCol := `false`
	if m.hasCol("agent_chat_messages", "archived") {
		archCol = `COALESCE(archived, false)`
	}
	q := fmt.Sprintf(`
		SELECT id, session_id, account_id, role, content, tool_calls::text, %s, created_at::text
		FROM public.agent_chat_messages
		ORDER BY created_at ASC, id ASC
	`, archCol)
	rows, err := m.tx.Query(ctx, q)
	if err != nil {
		return err
	}
	type cmRow struct {
		id, sessionID, acctID, role, content, createdAt string
		toolCalls                                       *string
		archived                                        bool
	}
	var list []cmRow
	for rows.Next() {
		var r cmRow
		if err := rows.Scan(&r.id, &r.sessionID, &r.acctID, &r.role, &r.content, &r.toolCalls, &r.archived, &r.createdAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		metaMap := map[string]any{}
		if r.toolCalls != nil && strings.TrimSpace(*r.toolCalls) != "" && json.Valid([]byte(*r.toolCalls)) {
			metaMap["toolCalls"] = json.RawMessage(*r.toolCalls)
		}
		createdAt := parseTimeOrNow(r.createdAt, m.now)
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.messages (
				id, account_id, channel, conversation_id, role, status, urgent, archived, content, meta, created_at, updated_at
			)
			VALUES ($1, $2, 'ai_chat', $3, $4, 'done', false, $5, $6, $7::jsonb, $8, $8)
			ON CONFLICT (id)
			DO UPDATE SET
				account_id = EXCLUDED.account_id,
				conversation_id = EXCLUDED.conversation_id,
				role = EXCLUDED.role,
				archived = EXCLUDED.archived,
				content = EXCLUDED.content,
				meta = EXCLUDED.meta,
				updated_at = EXCLUDED.updated_at
		`, r.id, r.acctID, r.sessionID, r.role, r.archived, r.content, mustMarshalJSON(metaMap), createdAt)
		if err != nil {
			return err
		}
		m.addCount("messages", 1)
	}
	return nil
}

func (m *migrator) migrateMessagingJobs(ctx context.Context) error {
	if !m.hasTable("messaging_jobs") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT id, connection_id, platform_message_id, account_id, platform, conversation_id, sender_id,
		       text, callback_data, reply_token, input_kind, phase, candidates::text,
		       selected_candidate_index, workflow_run_id, scan_task_id, organization_key,
		       landing_storage_id, landing_directory_id, receipt::text, result::text, error,
		       send_status, stop_requested, received_seq, created_at::text, updated_at::text
		FROM public.messaging_jobs
	`)
	if err != nil {
		return err
	}
	type mjRow struct {
		id, connID, platMsgID, acctID, platform, convID, senderID, text, inputKind, phase, candidates, sendStatus string
		callbackData, replyToken, runID, scanTaskID, orgKey, landingStorageID, landingDirID                       *string
		receipt, result, errText                                                                                  *string
		selectedIdx                                                                                               *int
		stopReq                                                                                                   bool
		receivedSeq                                                                                               int64
		createdAt, updatedAt                                                                                      string
	}
	var list []mjRow
	for rows.Next() {
		var r mjRow
		if err := rows.Scan(
			&r.id, &r.connID, &r.platMsgID, &r.acctID, &r.platform, &r.convID, &r.senderID,
			&r.text, &r.callbackData, &r.replyToken, &r.inputKind, &r.phase, &r.candidates,
			&r.selectedIdx, &r.runID, &r.scanTaskID, &r.orgKey,
			&r.landingStorageID, &r.landingDirID, &r.receipt, &r.result, &r.errText,
			&r.sendStatus, &r.stopReq, &r.receivedSeq, &r.createdAt, &r.updatedAt,
		); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		driveID := ""
		if mapped, ok := m.resolveDrive(strPtrVal(r.landingStorageID)); ok {
			driveID = mapped
		} else {
			driveID = strPtrVal(r.landingStorageID)
		}
		var candRaw any = []any{}
		if json.Valid([]byte(r.candidates)) {
			candRaw = json.RawMessage(r.candidates)
		}
		var receiptRaw any
		if r.receipt != nil && json.Valid([]byte(*r.receipt)) {
			receiptRaw = json.RawMessage(*r.receipt)
		}
		resultJSON := []byte("{}")
		if r.result != nil && json.Valid([]byte(*r.result)) {
			resultJSON = []byte(*r.result)
		}
		payload := mustMarshalJSON(map[string]any{
			"connectionId": r.connID, "platformMessageId": r.platMsgID, "platform": r.platform,
			"conversationId": r.convID, "senderId": r.senderID, "text": r.text,
			"callbackData": r.callbackData, "replyToken": r.replyToken, "inputKind": r.inputKind,
			"phase": r.phase, "candidates": candRaw, "selectedCandidateIndex": r.selectedIdx,
			"workflowRunId": r.runID, "scanTaskId": r.scanTaskID, "organizationKey": r.orgKey,
			"landingStorageId": r.landingStorageID, "landingDirectoryId": r.landingDirID,
			"receipt": receiptRaw, "error": r.errText, "sendStatus": r.sendStatus,
			"stopRequested": r.stopReq, "receivedSeq": r.receivedSeq,
		})
		startedAt := parseTimeOrNow(r.createdAt, m.now)
		updatedAt := parseTimeOrNow(r.updatedAt, startedAt)
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.jobs (
				id, account_id, drive_id, kind, status, priority, payload, result, started_at, updated_at
			)
			VALUES ($1, $2, $3, 'messaging_job', $4, 0, $5::jsonb, $6::jsonb, $7, $8)
			ON CONFLICT (id)
			DO UPDATE SET
				account_id = EXCLUDED.account_id,
				drive_id = EXCLUDED.drive_id,
				status = EXCLUDED.status,
				payload = EXCLUDED.payload,
				result = EXCLUDED.result,
				updated_at = EXCLUDED.updated_at
		`, r.id, r.acctID, nilIfEmpty(driveID), r.phase, payload, resultJSON, startedAt, updatedAt)
		if err != nil {
			return err
		}
		m.addCount("jobs", 1)
	}
	return nil
}
