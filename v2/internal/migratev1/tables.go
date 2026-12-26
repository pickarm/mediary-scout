package migratev1

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/scrypt"
)

// MigrationAdvisoryLockKey 串行化一键迁移事务，防止并发重入。
const MigrationAdvisoryLockKey int64 = 4_011_989_201

// LegacyTableSpec 描述一张巡影 v1 老表的元数据。
type LegacyTableSpec struct {
	Name     string
	Group    string
	Required bool
}

// legacyTables 列出巡影 v1 的全部 59 张 public.* 表，顺序与迁移依赖保持一致。
var legacyTables = []LegacyTableSpec{
	// 账号与设置（6）
	{Name: "accounts", Group: "connections", Required: true},
	{Name: "sessions", Group: "connections", Required: false},
	{Name: "app_settings", Group: "settings", Required: true},
	{Name: "account_settings", Group: "settings", Required: true},
	{Name: "connected_storages", Group: "connections", Required: true},
	{Name: "drive_space_cache", Group: "connections", Required: false},

	// 作品与任务（15）
	{Name: "media_titles", Group: "works", Required: true},
	{Name: "tracked_seasons", Group: "tracking", Required: true},
	{Name: "episode_states", Group: "tracking", Required: true},
	{Name: "episode_copies", Group: "tracking", Required: true},
	{Name: "episode_sources", Group: "tasks", Required: true},
	{Name: "workflow_runs", Group: "tasks", Required: true},
	{Name: "resource_snapshots", Group: "tasks", Required: true},
	{Name: "agent_decisions", Group: "tasks", Required: true},
	{Name: "agent_steps", Group: "tasks", Required: true},
	{Name: "transfer_attempts", Group: "tasks", Required: true},
	{Name: "notifications", Group: "tasks", Required: true},
	{Name: "dead_links", Group: "tasks", Required: true},
	{Name: "user_messages", Group: "tasks", Required: true},
	{Name: "pending_replacements", Group: "tasks", Required: true},
	{Name: "rejected_resources", Group: "tasks", Required: true},

	// 记忆 / 豆瓣 / AI 管家 / 机器人（7）
	{Name: "agent_memories", Group: "settings", Required: true},
	{Name: "tmdb_search_cache", Group: "cache", Required: false},
	{Name: "douban_tmdb_map", Group: "douban", Required: false},
	{Name: "douban_wish_sync_items", Group: "douban", Required: false},
	{Name: "agent_chat_sessions", Group: "assistant", Required: false},
	{Name: "agent_chat_messages", Group: "assistant", Required: false},
	{Name: "messaging_jobs", Group: "messaging", Required: false},

	// 已有库扫描、识别、绑定、整理与准备（18）
	{Name: "library_scan_configs", Group: "library", Required: false},
	{Name: "library_scan_tasks", Group: "library", Required: false},
	{Name: "library_scan_directories", Group: "library", Required: false},
	{Name: "library_scan_files", Group: "library", Required: false},
	{Name: "library_scan_task_files", Group: "library", Required: false},
	{Name: "library_scan_failures", Group: "library", Required: false},
	{Name: "library_identification_jobs", Group: "library", Required: false},
	{Name: "library_scan_identifications", Group: "library", Required: false},
	{Name: "library_directory_bindings", Group: "library", Required: false},
	{Name: "library_file_bindings", Group: "library", Required: false},
	{Name: "library_organization_plans", Group: "library", Required: false},
	{Name: "library_organization_operations", Group: "library", Required: false},
	{Name: "library_preparation_jobs", Group: "library", Required: false},
	{Name: "library_auto_organization_tasks", Group: "library", Required: false},
	{Name: "library_auto_organization_items", Group: "library", Required: false},
	{Name: "library_acquisition_naming_directories", Group: "library", Required: false},
	{Name: "library_acquisition_naming_files", Group: "library", Required: false},
	{Name: "library_organized_index", Group: "library", Required: false},

	// STRM / 小雅 / 社区 / 签到 / 115 生活流 / 媒体服务器审计（13）
	{Name: "strm_settings", Group: "strm", Required: false},
	{Name: "strm_directory_mappings", Group: "strm", Required: false},
	{Name: "strm_entries", Group: "strm", Required: false},
	{Name: "strm_scrape_records", Group: "strm", Required: false},
	{Name: "strm_conflicts", Group: "strm", Required: false},
	{Name: "strm_delete_events", Group: "strm", Required: false},
	{Name: "strm_directory_index", Group: "strm", Required: false},
	{Name: "xiaoya_share_mounts", Group: "community", Required: false},
	{Name: "xiaoya_index_entries", Group: "community", Required: false},
	{Name: "community_unlock_cache", Group: "community", Required: false},
	{Name: "checkin_logs", Group: "community", Required: false},
	{Name: "pan115_life_cursors", Group: "pan115-life", Required: false},
	{Name: "media_server_audit_state", Group: "media-server-audit", Required: false},
}

// LegacyTableNames 返回全部 59 张老表名称副本（供测试或审计只读使用）。
func LegacyTableNames() []string {
	out := make([]string, len(legacyTables))
	for i, t := range legacyTables {
		out[i] = t.Name
	}
	return out
}

const (
	scryptN      = 16384
	scryptR      = 8
	scryptP      = 1
	scryptKeyLen = 64
)

// VerifyScryptPassword 校验巡影 v1 标准 `scrypt:<saltHex>:<keyHex>` 密码摘要（N=16384, r=8, p=1, keyLen=64）。
func VerifyScryptPassword(plain, stored string) bool {
	if stored == "" {
		return false
	}
	parts := strings.Split(stored, ":")
	if len(parts) != 3 || parts[0] != "scrypt" {
		return false
	}
	salt, err := hex.DecodeString(parts[1])
	if err != nil || len(salt) == 0 {
		return false
	}
	expected, err := hex.DecodeString(parts[2])
	if err != nil || len(expected) != scryptKeyLen {
		return false
	}
	actual, err := scrypt.Key([]byte(plain), salt, scryptN, scryptR, scryptP, scryptKeyLen)
	if err != nil || len(actual) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare(actual, expected) == 1
}

// deterministicID 生成稳定确定性 ID，保障重复迁移时主键完全一致、幂等更新。
func deterministicID(prefix string, parts ...string) string {
	h := sha256.New()
	for i, p := range parts {
		if i > 0 {
			h.Write([]byte{0})
		}
		h.Write([]byte(p))
	}
	sum := h.Sum(nil)
	return prefix + "_" + hex.EncodeToString(sum[:12])
}

// parseTimeFlexible 解析老库 text / timestamptz 字符串；失败时返回零值与 false。
func parseTimeFlexible(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, false
	}
	layouts := []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02 15:04:05.999999999Z07:00",
		"2006-01-02 15:04:05.999999-07:00",
		"2006-01-02 15:04:05.999999-07",
		"2006-01-02 15:04:05-07:00",
		"2006-01-02 15:04:05-07",
		"2006-01-02 15:04:05.999999",
		"2006-01-02 15:04:05",
		"2006-01-02",
	}
	for _, layout := range layouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

func parseTimeOrNow(raw string, fallback time.Time) time.Time {
	if t, ok := parseTimeFlexible(raw); ok {
		return t
	}
	return fallback
}

func parseTimePtr(raw *string) *time.Time {
	if raw == nil {
		return nil
	}
	if t, ok := parseTimeFlexible(*raw); ok {
		return &t
	}
	return nil
}

// safeJSONBytes 校验原始 JSON 字节；若为空或坏 JSON 则返回 fallback 并通过 ok=false 告知上层记 warning。
func safeJSONBytes(raw []byte, fallback string) ([]byte, bool) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return []byte(fallback), true
	}
	if json.Valid([]byte(trimmed)) {
		return []byte(trimmed), true
	}
	return []byte(fallback), false
}

// parseJSONMap 安全解析 JSON 对象，坏 JSON 时返回空 map 和 false。
func parseJSONMap(raw []byte) (map[string]any, bool) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return map[string]any{}, true
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(trimmed), &m); err != nil {
		return map[string]any{}, false
	}
	if m == nil {
		return map[string]any{}, true
	}
	return m, true
}

func mustMarshalJSON(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		return []byte("{}")
	}
	return b
}

func strFromMap(m map[string]any, key string) string {
	v, ok := m[key]
	if !ok || v == nil {
		return ""
	}
	switch x := v.(type) {
	case string:
		return x
	case json.Number:
		return x.String()
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case bool:
		return strconv.FormatBool(x)
	default:
		return fmt.Sprintf("%v", x)
	}
}

func intFromMap(m map[string]any, key string) (int, bool) {
	v, ok := m[key]
	if !ok || v == nil {
		return 0, false
	}
	switch x := v.(type) {
	case float64:
		return int(x), true
	case int:
		return x, true
	case int64:
		return int(x), true
	case json.Number:
		n, err := x.Int64()
		return int(n), err == nil
	case string:
		n, err := strconv.Atoi(strings.TrimSpace(x))
		return n, err == nil
	default:
		return 0, false
	}
}

func boolFromMap(m map[string]any, key string) (bool, bool) {
	v, ok := m[key]
	if !ok || v == nil {
		return false, false
	}
	b, ok := v.(bool)
	return b, ok
}

func strPtrVal(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func nilIfEmpty(s string) *string {
	if s == "" {
		return nil
	}
	v := s
	return &v
}

func cloneStringMap(in map[string]any) map[string]any {
	if in == nil {
		return nil
	}
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func encodeSettingValue(raw string) any {
	trimmed := strings.TrimSpace(raw)
	if trimmed != "" && json.Valid([]byte(trimmed)) {
		return json.RawMessage(trimmed)
	}
	return raw
}

func quoteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}
