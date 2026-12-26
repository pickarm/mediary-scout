package syslog

import (
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"time"
)

// RedactedPlaceholder 脱敏后的统一占位文本。
const RedactedPlaceholder = "[已脱敏]"

const (
	defaultMaxRedactLen = 2000
	maxRedactDepth      = 4
	maxRedactSliceLen   = 20
	maxRedactMapKeys    = 20
)

// 北京时间固定时区（UTC+8），不依赖容器是否安装 tzdata。
var beijingLocation = time.FixedZone("CST", 8*3600)

var (
	sensitiveKeyRe = regexp.MustCompile(`(?i)pass(?:word)?|pwd|token|secret|cookie|csrf(?:[_-]?token)?|oauth[_-]?state|auth(?:orization)?|api[_-]?key|session|sson|device[_-]?code|user[_-]?code|credential|kps|vcode|quark[_-]?paste[_-]?url|quark[_-]?sign|(?:^|[_-])sign$`)

	connURLPassRe   = regexp.MustCompile(`(?i)((?:postgres(?:ql)?|rediss?)://[^:/\s@]+:)([^@/\s]+)(@)`)
	bearerRe        = regexp.MustCompile(`(?i)\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}`)
	mtSessionRe     = regexp.MustCompile(`(?i)(mt_session=)[^;\s&]+`)
	cookieHeaderRe  = regexp.MustCompile(`(?i)((?:set-)?cookie\s*[:=]\s*)([^\r\n;]+)`)
	encSecretRe     = regexp.MustCompile(`enc:v1:[0-9a-fA-F:]+`)
	sensitivePairRe = regexp.MustCompile(`(?i)((?:^|[\s?&;,"'{(\[])(?:password|passwd|pwd|context[_-]?token|reply[_-]?token|bot[_-]?token|access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?token|token|apikey|api[_-]?key|app[_-]?secret|client[_-]?secret|secret[_-]?key|secret|cookie|csrf(?:[_-]?token)?|state|code|sson|session(?:[_-]?key)?|authorization|devicecode|device[_-]?code|user[_-]?code|auth|key|kps|vcode|quark[_-]?paste[_-]?url|sign)["']?\s*[=:：]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^&#\s"',;)}\]，）]+)`)
)

// FormatBeijingDateKey 按北京时间（UTC+8）格式化 YYYY-MM-DD 日期键。
func FormatBeijingDateKey(t time.Time) string {
	if t.IsZero() {
		t = time.Now()
	}
	return t.In(beijingLocation).Format("2006-01-02")
}

// RedactString 对日志文本进行敏感信息脱敏（覆盖连接串密码、Bearer、mt_session、Cookie、常见敏感键、enc:v1 密文及显式传入的额外秘密）。
func RedactString(s string, extraSecrets ...string) string {
	return redactStringWithLimit(s, defaultMaxRedactLen, extraSecrets...)
}

func redactStringWithLimit(s string, maxRunes int, extraSecrets ...string) string {
	if maxRunes <= 0 {
		maxRunes = defaultMaxRedactLen
	}
	result := s

	// 先精确替换调用方显式提供的额外秘密（按长度降序避免前缀截断残留）
	if len(extraSecrets) > 0 {
		cleaned := make([]string, 0, len(extraSecrets))
		for _, sec := range extraSecrets {
			if sec != "" {
				cleaned = append(cleaned, sec)
			}
		}
		sort.Slice(cleaned, func(i, j int) bool {
			return len(cleaned[i]) > len(cleaned[j])
		})
		for _, sec := range cleaned {
			result = strings.ReplaceAll(result, sec, RedactedPlaceholder)
		}
	}

	result = connURLPassRe.ReplaceAllString(result, "${1}***${3}")
	result = encSecretRe.ReplaceAllString(result, RedactedPlaceholder)
	result = bearerRe.ReplaceAllString(result, "${1}"+RedactedPlaceholder)
	result = mtSessionRe.ReplaceAllString(result, "${1}"+RedactedPlaceholder)
	result = cookieHeaderRe.ReplaceAllString(result, "${1}"+RedactedPlaceholder)
	result = sensitivePairRe.ReplaceAllStringFunc(result, func(match string) string {
		sub := sensitivePairRe.FindStringSubmatchIndex(match)
		if len(sub) < 6 {
			return match
		}
		prefix := match[sub[2]:sub[3]]
		value := match[sub[4]:sub[5]]
		if strings.HasPrefix(value, "\"") && strings.HasSuffix(value, "\"") {
			return prefix + `"` + RedactedPlaceholder + `"`
		}
		if strings.HasPrefix(value, "'") && strings.HasSuffix(value, "'") {
			return prefix + `'` + RedactedPlaceholder + `'`
		}
		return prefix + RedactedPlaceholder
	})

	runes := []rune(result)
	if len(runes) > maxRunes {
		return string(runes[:maxRunes]) + "…(已截断)"
	}
	return result
}

// RedactMap 递归深拷贝并脱敏映射表，避免泄露嵌套凭据字段。
func RedactMap(m map[string]any, extraSecrets ...string) map[string]any {
	if m == nil {
		return nil
	}
	out, _ := redactValue(m, 0, extraSecrets).(map[string]any)
	return out
}

func redactValue(val any, depth int, extraSecrets []string) any {
	if val == nil {
		return nil
	}
	switch v := val.(type) {
	case string:
		return RedactString(v, extraSecrets...)
	case bool, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32, float64:
		return v
	case error:
		return redactStringWithLimit(v.Error(), 1000, extraSecrets...)
	case time.Time:
		if v.IsZero() {
			return ""
		}
		return v.UTC().Format(time.RFC3339Nano)
	case []any:
		if depth >= maxRedactDepth {
			return "[层级已截断]"
		}
		limit := len(v)
		truncated := false
		if limit > maxRedactSliceLen {
			limit = maxRedactSliceLen
			truncated = true
		}
		out := make([]any, 0, limit+1)
		for i := 0; i < limit; i++ {
			out = append(out, redactValue(v[i], depth+1, extraSecrets))
		}
		if truncated {
			out = append(out, fmt.Sprintf("…(其余 %d 项已省略)", len(v)-limit))
		}
		return out
	case []string:
		if depth >= maxRedactDepth {
			return "[层级已截断]"
		}
		limit := len(v)
		truncated := false
		if limit > maxRedactSliceLen {
			limit = maxRedactSliceLen
			truncated = true
		}
		out := make([]string, 0, limit+1)
		for i := 0; i < limit; i++ {
			out = append(out, RedactString(v[i], extraSecrets...))
		}
		if truncated {
			out = append(out, fmt.Sprintf("…(其余 %d 项已省略)", len(v)-limit))
		}
		return out
	case map[string]any:
		if depth >= maxRedactDepth {
			return "[层级已截断]"
		}
		keys := make([]string, 0, len(v))
		for k := range v {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		limit := len(keys)
		omitted := 0
		if limit > maxRedactMapKeys {
			omitted = limit - maxRedactMapKeys
			limit = maxRedactMapKeys
		}
		out := make(map[string]any, limit+1)
		for i := 0; i < limit; i++ {
			k := keys[i]
			if sensitiveKeyRe.MatchString(k) {
				out[k] = RedactedPlaceholder
			} else {
				out[k] = redactValue(v[k], depth+1, extraSecrets)
			}
		}
		if omitted > 0 {
			out["__omittedKeys"] = omitted
		}
		return out
	case map[string]string:
		if depth >= maxRedactDepth {
			return "[层级已截断]"
		}
		keys := make([]string, 0, len(v))
		for k := range v {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		limit := len(keys)
		omitted := 0
		if limit > maxRedactMapKeys {
			omitted = limit - maxRedactMapKeys
			limit = maxRedactMapKeys
		}
		out := make(map[string]any, limit+1)
		for i := 0; i < limit; i++ {
			k := keys[i]
			if sensitiveKeyRe.MatchString(k) {
				out[k] = RedactedPlaceholder
			} else {
				out[k] = RedactString(v[k], extraSecrets...)
			}
		}
		if omitted > 0 {
			out["__omittedKeys"] = omitted
		}
		return out
	default:
		return RedactString(fmt.Sprint(val), extraSecrets...)
	}
}

// SanitizePath 提取并脱敏 URL 或路径中的查询参数。
func SanitizePath(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "/"
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return redactStringWithLimit(trimmed, 500)
	}
	combined := u.Path
	if u.RawQuery != "" {
		combined += "?" + u.RawQuery
	}
	if combined == "" {
		combined = trimmed
	}
	return redactStringWithLimit(combined, 500)
}
