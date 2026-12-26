package migratev1

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// LegacyReport 记录对巡影 v1 老库的只读探测结果（不包含任何密钥或密码哈希）。
type LegacyReport struct {
	Detected              bool             `json:"detected"`
	AlreadyMigrated       bool             `json:"alreadyMigrated"`
	V2Empty               bool             `json:"v2Empty"`
	HasOwnerPassword      bool             `json:"hasOwnerPassword"`
	OwnerUsernames        []string         `json:"ownerUsernames"`
	TableCounts           map[string]int64 `json:"tableCounts"`
	MissingOptionalTables []string         `json:"missingOptionalTables"`
	DetectedAt            time.Time        `json:"detectedAt"`
	EnvSummary            map[string]any   `json:"envSummary"`
	SummaryText           string           `json:"summaryText"`
}

// Detect 以严格只读方式探测 public.* 下的巡影 v1 老表与 xunying_v2 当前状态。
func Detect(ctx context.Context, pool *pgxpool.Pool, envSummary map[string]any) (*LegacyReport, error) {
	if pool == nil {
		return nil, errors.New("数据库连接池未初始化，无法探测老库")
	}

	report := &LegacyReport{
		OwnerUsernames:        []string{},
		TableCounts:           map[string]int64{},
		MissingOptionalTables: []string{},
		DetectedAt:            time.Now().UTC(),
		EnvSummary:            cloneStringMap(envSummary),
	}

	publicTables, err := listSchemaTables(ctx, pool, "public")
	if err != nil {
		return nil, fmt.Errorf("探测 public 架构数据表失败: %w", err)
	}

	var existingRequired int
	var totalRows int64
	for _, spec := range legacyTables {
		if !publicTables[spec.Name] {
			if !spec.Required {
				report.MissingOptionalTables = append(report.MissingOptionalTables, spec.Name)
			}
			continue
		}
		if spec.Required {
			existingRequired++
		}
		var cnt int64
		query := fmt.Sprintf("SELECT count(*) FROM public.%s", quoteIdent(spec.Name))
		if err := pool.QueryRow(ctx, query).Scan(&cnt); err != nil {
			return nil, fmt.Errorf("统计老表 public.%s 行数失败: %w", spec.Name, err)
		}
		report.TableCounts[spec.Name] = cnt
		totalRows += cnt
	}

	// 只要发现任意核心表（accounts / media_titles / connected_storages）或至少一张老表有数据，即判定为检测到 v1 老库。
	if publicTables["accounts"] || publicTables["media_titles"] || publicTables["connected_storages"] || existingRequired > 0 || totalRows > 0 {
		report.Detected = true
	}

	// 只读检查站主账号是否存在非空密码。
	if publicTables["accounts"] {
		rows, err := pool.Query(ctx, `
			SELECT username, password_hash
			FROM public.accounts
			WHERE is_owner = true
			ORDER BY created_at ASC, id ASC
		`)
		if err != nil {
			return nil, fmt.Errorf("只读检查老库站主账号失败: %w", err)
		}
		for rows.Next() {
			var username, passwordHash string
			if err := rows.Scan(&username, &passwordHash); err != nil {
				rows.Close()
				return nil, fmt.Errorf("读取老库站主账号字段失败: %w", err)
			}
			report.OwnerUsernames = append(report.OwnerUsernames, username)
			if strings.TrimSpace(passwordHash) != "" {
				report.HasOwnerPassword = true
			}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, fmt.Errorf("遍历老库站主账号失败: %w", err)
		}
		rows.Close()
	}

	// 检查 xunying_v2 目标架构是否为空以及是否已有迁移完成标记。
	v2Tables, err := listSchemaTables(ctx, pool, "xunying_v2")
	if err != nil {
		return nil, fmt.Errorf("探测 xunying_v2 架构数据表失败: %w", err)
	}
	if v2Tables["accounts"] {
		var acctCount int64
		if err := pool.QueryRow(ctx, "SELECT count(*) FROM xunying_v2.accounts").Scan(&acctCount); err != nil {
			return nil, fmt.Errorf("统计 xunying_v2.accounts 行数失败: %w", err)
		}
		report.V2Empty = acctCount == 0
	} else {
		report.V2Empty = true
	}

	if v2Tables["kv_cache"] {
		var exists int
		err := pool.QueryRow(ctx, `
			SELECT 1
			FROM xunying_v2.kv_cache
			WHERE ns = 'migration' AND account_id = '' AND k = 'v1_imported'
			LIMIT 1
		`).Scan(&exists)
		if err == nil {
			report.AlreadyMigrated = true
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("检查老库迁移标记失败: %w", err)
		}
	}

	report.SummaryText = buildLegacySummary(report)
	return report, nil
}

// VerifyLegacyOwner 严格只读 public.accounts 核验站主用户名与 scrypt 密码（拒绝普通用户与空密码）。
// 单用户模式下 username 可留空，自动按 is_owner=true 的站主逐一核验 scrypt 密码。
func VerifyLegacyOwner(ctx context.Context, pool *pgxpool.Pool, username, password string) (bool, string, error) {
	if pool == nil {
		return false, "", errors.New("数据库连接池未初始化，无法校验站主密码")
	}
	trimmedUser := strings.TrimSpace(username)
	if password == "" {
		return false, "", nil
	}

	publicTables, err := listSchemaTables(ctx, pool, "public")
	if err != nil {
		return false, "", fmt.Errorf("检查老库 accounts 表是否存在失败: %w", err)
	}
	if !publicTables["accounts"] {
		return false, "", nil
	}

	if trimmedUser == "" {
		rows, err := pool.Query(ctx, `
			SELECT id, password_hash
			FROM public.accounts
			WHERE is_owner = true
			ORDER BY created_at ASC, id ASC
		`)
		if err != nil {
			return false, "", fmt.Errorf("查询老库站主账号失败: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var accountID, passwordHash string
			if err := rows.Scan(&accountID, &passwordHash); err != nil {
				return false, "", fmt.Errorf("读取老库站主密码字段失败: %w", err)
			}
			if strings.TrimSpace(passwordHash) == "" {
				continue
			}
			if VerifyScryptPassword(password, passwordHash) {
				return true, accountID, nil
			}
		}
		if err := rows.Err(); err != nil {
			return false, "", fmt.Errorf("遍历老库站主账号失败: %w", err)
		}
		return false, "", nil
	}

	var accountID, passwordHash string
	var isOwner bool
	err = pool.QueryRow(ctx, `
		SELECT id, password_hash, is_owner
		FROM public.accounts
		WHERE username = $1
		LIMIT 1
	`, trimmedUser).Scan(&accountID, &passwordHash, &isOwner)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return false, "", nil
		}
		return false, "", fmt.Errorf("查询老库站主账号失败: %w", err)
	}
	if !isOwner || strings.TrimSpace(passwordHash) == "" {
		return false, "", nil
	}
	if !VerifyScryptPassword(password, passwordHash) {
		return false, "", nil
	}
	return true, accountID, nil
}

// MarkSkipped 在 xunying_v2.kv_cache 记录用户跳过本次老库迁移向导的标记（不触碰 public.*）。
func MarkSkipped(ctx context.Context, pool *pgxpool.Pool) error {
	if pool == nil {
		return errors.New("数据库连接池未初始化，无法写入跳过标记")
	}
	val, err := json.Marshal(map[string]any{
		"skipped":   true,
		"skippedAt": time.Now().UTC().Format(time.RFC3339Nano),
	})
	if err != nil {
		return fmt.Errorf("序列化迁移跳过标记失败: %w", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO xunying_v2.kv_cache (ns, account_id, k, val, version, updated_at)
		VALUES ('migration', '', 'v1_skipped', $1::jsonb, 1, now())
		ON CONFLICT (ns, account_id, k)
		DO UPDATE SET val = EXCLUDED.val, version = xunying_v2.kv_cache.version + 1, updated_at = now()
	`, val)
	if err != nil {
		return fmt.Errorf("写入老库迁移跳过标记失败: %w", err)
	}
	return nil
}

func listSchemaTables(ctx context.Context, pool interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, schema string) (map[string]bool, error) {
	rows, err := pool.Query(ctx, `
		SELECT table_name
		FROM information_schema.tables
		WHERE table_schema = $1 AND table_type = 'BASE TABLE'
	`, schema)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := map[string]bool{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		out[name] = true
	}
	return out, rows.Err()
}

func buildLegacySummary(r *LegacyReport) string {
	if !r.Detected {
		return "未检测到巡影 v1 老库数据，可以直接初始化全新巡影 v2。"
	}
	if r.AlreadyMigrated {
		return fmt.Sprintf("检测到 %d 张巡影 v1 老表，且已完成过无损导入（老库保持只读，可随时切回旧版）。", len(r.TableCounts))
	}
	if !r.HasOwnerPassword {
		return fmt.Sprintf("检测到 %d 张巡影 v1 老表（账号 %d 个、网盘 %d 个、作品 %d 部、任务 %d 条），当前老库站主尚未设置密码，请在首次引导中确认身份后迁移。",
			len(r.TableCounts), r.TableCounts["accounts"], r.TableCounts["connected_storages"], r.TableCounts["media_titles"], r.TableCounts["workflow_runs"])
	}
	return fmt.Sprintf("检测到 %d 张巡影 v1 老表（账号 %d 个、网盘 %d 个、作品 %d 部、任务 %d 条），可验证站主密码后一键无损迁入巡影 v2（全程只读老库）。",
		len(r.TableCounts), r.TableCounts["accounts"], r.TableCounts["connected_storages"], r.TableCounts["media_titles"], r.TableCounts["workflow_runs"])
}
