package drives

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	// DefaultPan115LifeWebAPIBase 115 生活事件默认 WebAPI 根地址（严禁改为 proapi.115.com）。
	DefaultPan115LifeWebAPIBase = "https://webapi.115.com"
	// DefaultPan115LifeSetOptionURL 115 生活操作记录开关地址。
	DefaultPan115LifeSetOptionURL = "https://life.115.com/api/1.0/web/1.0/calendar/setoption"
	// DefaultPan115LifeUserAgent 默认请求头 User-Agent。
	DefaultPan115LifeUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

	// DefaultPan115LifePollSeconds 默认轮询间隔（秒）。
	DefaultPan115LifePollSeconds = 30
	// MinPan115LifePollSeconds 最小允许轮询间隔（秒）。
	MinPan115LifePollSeconds = 30
	// MaxPan115LifePollSeconds 最大允许轮询间隔（秒）。
	MaxPan115LifePollSeconds = 3600

	// DefaultPan115LifeDebounceSeconds 默认防抖聚合窗口（秒）。
	DefaultPan115LifeDebounceSeconds = 10
	// MinPan115LifeDebounceSeconds 最小防抖聚合窗口（秒）。
	MinPan115LifeDebounceSeconds = 3
	// MaxPan115LifeDebounceSeconds 最大防抖聚合窗口（秒）。
	MaxPan115LifeDebounceSeconds = 120

	// DefaultPan115LifeCooldown 翻页默认冷却时长。
	DefaultPan115LifeCooldown = 2 * time.Second
	// DefaultPan115LifeHTTPTimeout 默认 HTTP 超时时长。
	DefaultPan115LifeHTTPTimeout = 20 * time.Second

	// DefaultPan115LifeFirstBatchSize 增量首批次拉取条数。
	DefaultPan115LifeFirstBatchSize = 64
	// DefaultPan115LifeNextPageSize 后续翻页拉取条数。
	DefaultPan115LifeNextPageSize = 200
	// DefaultPan115LifeMaxPages 单轮增量最大翻页数。
	DefaultPan115LifeMaxPages = 10

	// DefaultPan115LifeMaxAncestorCacheSize 祖先链缓存上限。
	DefaultPan115LifeMaxAncestorCacheSize = 2000
	// DefaultPan115LifeDirMaxDepth 目录 BFS 最大深度。
	DefaultPan115LifeDirMaxDepth = 6
	// DefaultPan115LifeDirMaxDirs 目录 BFS 最大遍历目录数。
	DefaultPan115LifeDirMaxDirs = 50
	// DefaultPan115LifeDirMaxVideos 目录 BFS 最大处理视频数。
	DefaultPan115LifeDirMaxVideos = 1000

	// Pan115LifeAutoPauseThreshold 连续限流/合规校验触发自动暂停的阈值。
	Pan115LifeAutoPauseThreshold = 5
	// Pan115LifeAuthErrno 115 登录态失效错误码。
	Pan115LifeAuthErrno = 990001
	// Pan115LifeErrorMaxLength 错误消息脱敏后最大字符数。
	Pan115LifeErrorMaxLength = 300
	// pan115LifeMaxRedirects 最大允许 HTTP 重定向次数。
	pan115LifeMaxRedirects = 10
)

// Pan115LifeBackoffScheduleSeconds 连续 405/429/合规校验 退避阶梯（秒）：5m -> 15m -> 1h -> 6h。
var Pan115LifeBackoffScheduleSeconds = [...]int{300, 900, 3600, 21600}

// Pan115LifeCircuitState 115 生活事件流熔断状态。
type Pan115LifeCircuitState string

const (
	Pan115LifeCircuitClosed     Pan115LifeCircuitState = "closed"
	Pan115LifeCircuitCooldown   Pan115LifeCircuitState = "cooldown"
	Pan115LifeCircuitPaused     Pan115LifeCircuitState = "paused"
	Pan115LifeCircuitAuthFailed Pan115LifeCircuitState = "auth_failed"
)

// Pan115LifeActionKind 归一化后的事件动作类别。
type Pan115LifeActionKind string

const (
	Pan115LifeActionCreate Pan115LifeActionKind = "create"
	Pan115LifeActionMove   Pan115LifeActionKind = "move"
	Pan115LifeActionRename Pan115LifeActionKind = "rename"
	Pan115LifeActionDelete Pan115LifeActionKind = "delete"
	Pan115LifeActionIgnore Pan115LifeActionKind = "ignore"
)

// Pan115LifeEventTypeNames 115 behavior/detail 事件行为编码表。
var Pan115LifeEventTypeNames = map[int]string{
	1:  "upload_image_file",
	2:  "upload_file",
	3:  "star_image",
	4:  "star_file",
	5:  "move_image_file",
	6:  "move_file",
	7:  "browse_image",
	8:  "browse_video",
	9:  "browse_audio",
	10: "browse_document",
	14: "receive_files",
	17: "new_folder",
	18: "copy_folder",
	19: "folder_label",
	20: "folder_rename",
	22: "delete_file",
	23: "copy_file",
	24: "file_rename",
}

var (
	pan115LifeCreateTypeCodes = map[int]bool{1: true, 2: true, 14: true, 17: true, 18: true, 23: true}
	pan115LifeMoveTypeCodes   = map[int]bool{5: true, 6: true}
	pan115LifeRenameTypeCodes = map[int]bool{20: true, 24: true}
	pan115LifeDeleteTypeCodes = map[int]bool{22: true}

	// 115 生活事件接口限流/合规校验特征（仅用于 405/429、非 2xx、非 JSON WAF 页面或失败状态的错误消息）。
	pan115LifeRiskPatterns = []*regexp.Regexp{
		regexp.MustCompile(`请求.*频繁`),
		regexp.MustCompile(`访问.*阻断`),
		regexp.MustCompile(`安全威胁`),
		regexp.MustCompile(`风控`),
		regexp.MustCompile(`频控`),
		regexp.MustCompile(`合规校验`),
		regexp.MustCompile(`(?i)Method\s+Not\s+Allowed`),
		regexp.MustCompile(`(?i)rate\s*limit`),
		regexp.MustCompile(`(?i)too\s*many\s*requests`),
		regexp.MustCompile(`(?i)throttl`),
	}

	pan115LifeStagingDirPattern = regexp.MustCompile(`(?i)^staging(?:$|[-_])`)
	pan115LifeAllDigitsPattern  = regexp.MustCompile(`^\d+$`)
	pan115LifeLeadingZerosRe    = regexp.MustCompile(`^0+`)
	pan115LifeKVSecretRe        = regexp.MustCompile(`(?i)((?:^|[?&;\s"'])(?:UID|CID|SEID|KID|cookie|token|secret|password)\s*[=:]\s*)([^&#\s"',;)}\]]+)`)
	pan115LifeCookieHeaderRe    = regexp.MustCompile(`(?i)(Cookie\s*:\s*)([^\r\n]+)`)

	pan115LifeVideoExts = map[string]bool{
		".mkv": true, ".mp4": true, ".avi": true, ".mov": true, ".wmv": true,
		".flv": true, ".ts": true, ".m2ts": true, ".rmvb": true, ".webm": true,
		".iso": true, ".mpg": true, ".mpeg": true, ".m4v": true,
	}
)

// Pan115LifeRateLimitError 表示 115 生活事件接口触发 405/429/WAF/合规校验拦截。
type Pan115LifeRateLimitError struct {
	Status  int
	Code    string
	Message string
}

func (e *Pan115LifeRateLimitError) Error() string {
	return e.Message
}

// IsPan115LifeRateLimitError 判断错误是否为 115 生活事件限流/合规校验拦截错误。
func IsPan115LifeRateLimitError(err error) bool {
	var target *Pan115LifeRateLimitError
	return errors.As(err, &target)
}

// ClassifyPan115LifeEventType 将 115 事件类型码归一化为动作类别。
func ClassifyPan115LifeEventType(typeCode int) Pan115LifeActionKind {
	switch {
	case pan115LifeCreateTypeCodes[typeCode]:
		return Pan115LifeActionCreate
	case pan115LifeMoveTypeCodes[typeCode]:
		return Pan115LifeActionMove
	case pan115LifeRenameTypeCodes[typeCode]:
		return Pan115LifeActionRename
	case pan115LifeDeleteTypeCodes[typeCode]:
		return Pan115LifeActionDelete
	default:
		return Pan115LifeActionIgnore
	}
}

// ClampPan115LifePollSeconds 将轮询间隔限制在 [30, 3600] 秒。
func ClampPan115LifePollSeconds(raw int) int {
	if raw <= 0 {
		return DefaultPan115LifePollSeconds
	}
	if raw < MinPan115LifePollSeconds {
		return MinPan115LifePollSeconds
	}
	if raw > MaxPan115LifePollSeconds {
		return MaxPan115LifePollSeconds
	}
	return raw
}

// ClampPan115LifeDebounceSeconds 将防抖窗口限制在 [3, 120] 秒。
func ClampPan115LifeDebounceSeconds(raw int) int {
	if raw <= 0 {
		return DefaultPan115LifeDebounceSeconds
	}
	if raw < MinPan115LifeDebounceSeconds {
		return MinPan115LifeDebounceSeconds
	}
	if raw > MaxPan115LifeDebounceSeconds {
		return MaxPan115LifeDebounceSeconds
	}
	return raw
}

// ComputeNextBackoffSeconds 计算第 N 次（从 1 开始）连续 405/429/合规校验 的退避秒数；
// 第 5 次及以上返回 ok=false，表示进入 paused 自动暂停熔断态。
func ComputeNextBackoffSeconds(consecutive405Count int) (int, bool) {
	if consecutive405Count >= Pan115LifeAutoPauseThreshold {
		return 0, false
	}
	idx := consecutive405Count - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(Pan115LifeBackoffScheduleSeconds) {
		idx = len(Pan115LifeBackoffScheduleSeconds) - 1
	}
	return Pan115LifeBackoffScheduleSeconds[idx], true
}

// ComparePan115EventID 以长度优先字典序比较 19 位数字字符串事件 ID。
// a > b 返回 1，a < b 返回 -1，相等返回 0。
func ComparePan115EventID(a, b string) int {
	normA := normalizePan115EventID(a)
	normB := normalizePan115EventID(b)
	if normA == normB {
		return 0
	}
	if len(normA) != len(normB) {
		if len(normA) > len(normB) {
			return 1
		}
		return -1
	}
	if normA > normB {
		return 1
	}
	return -1
}

func normalizePan115EventID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if pan115LifeAllDigitsPattern.MatchString(trimmed) {
		stripped := pan115LifeLeadingZerosRe.ReplaceAllString(trimmed, "")
		if stripped == "" {
			return "0"
		}
		return stripped
	}
	return trimmed
}

// IsPan115LifeRiskSignal 判断文本是否命中限流/WAF/合规校验特征。
func IsPan115LifeRiskSignal(text string) bool {
	if text == "" {
		return false
	}
	for _, re := range pan115LifeRiskPatterns {
		if re.MatchString(text) {
			return true
		}
	}
	return false
}

// SanitizePan115LifeErrorMessage 对错误消息脱敏并按字符安全截断，避免泄露 Cookie 或凭证。
func SanitizePan115LifeErrorMessage(raw string, secrets []string, maxLen int) string {
	out := raw
	cleaned := make([]string, 0, len(secrets))
	for _, s := range secrets {
		t := strings.TrimSpace(s)
		if utf8.RuneCountInString(t) >= 2 {
			cleaned = append(cleaned, t)
		}
	}
	sort.Slice(cleaned, func(i, j int) bool {
		return len(cleaned[i]) > len(cleaned[j])
	})
	for _, sec := range cleaned {
		out = strings.ReplaceAll(out, sec, "[已脱敏]")
		enc := url.QueryEscape(sec)
		if enc != sec && len(enc) >= 4 {
			out = strings.ReplaceAll(out, enc, "[已脱敏]")
		}
	}
	out = pan115LifeKVSecretRe.ReplaceAllString(out, "${1}[已脱敏]")
	out = pan115LifeCookieHeaderRe.ReplaceAllString(out, "${1}[已脱敏]")
	out = strings.TrimSpace(out)

	if maxLen < 16 {
		maxLen = Pan115LifeErrorMaxLength
	}
	runes := []rune(out)
	if len(runes) <= maxLen {
		return out
	}
	suffix := []rune("…(已截断)")
	headLen := maxLen - len(suffix)
	if headLen < 1 {
		headLen = 1
	}
	return string(runes[:headLen]) + string(suffix)
}

// ParseJSONBigIntSafe 严格状态机扫描 JSON 文本，将引号外 >=16 位纯整数 token 包裹双引号转为字符串，
// 防止 18~19 位 115 事件 ID / file_id / parent_id 在解析时发生浮点精度丢失。
func ParseJSONBigIntSafe(raw []byte) ([]byte, error) {
	n := len(raw)
	var out bytes.Buffer
	out.Grow(n + 32)
	inString := false
	escaped := false

	for i := 0; i < n; {
		ch := raw[i]
		if inString {
			out.WriteByte(ch)
			if escaped {
				escaped = false
			} else if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inString = false
			}
			i++
			continue
		}

		if ch == '"' {
			inString = true
			out.WriteByte(ch)
			i++
			continue
		}

		if ch == '-' || (ch >= '0' && ch <= '9') {
			start := i
			cursor := i
			if raw[cursor] == '-' {
				cursor++
			}
			intStart := cursor
			for cursor < n && raw[cursor] >= '0' && raw[cursor] <= '9' {
				cursor++
			}
			intDigitLen := cursor - intStart
			if intDigitLen == 0 {
				out.WriteByte(ch)
				i++
				continue
			}

			hasDecimalOrExp := false
			if cursor < n && raw[cursor] == '.' {
				hasDecimalOrExp = true
				cursor++
				for cursor < n && raw[cursor] >= '0' && raw[cursor] <= '9' {
					cursor++
				}
			}
			if cursor < n && (raw[cursor] == 'e' || raw[cursor] == 'E') {
				hasDecimalOrExp = true
				cursor++
				if cursor < n && (raw[cursor] == '+' || raw[cursor] == '-') {
					cursor++
				}
				for cursor < n && raw[cursor] >= '0' && raw[cursor] <= '9' {
					cursor++
				}
			}

			token := raw[start:cursor]
			if !hasDecimalOrExp && intDigitLen >= 16 {
				out.WriteByte('"')
				out.Write(token)
				out.WriteByte('"')
			} else {
				out.Write(token)
			}
			i = cursor
			continue
		}

		out.WriteByte(ch)
		i++
	}

	result := out.Bytes()
	if !json.Valid(result) {
		return nil, fmt.Errorf("JSON 格式非法")
	}
	return result, nil
}

// Pan115LifeEventItem 单条归一化后的 115 生活事件。
type Pan115LifeEventItem struct {
	ID            string               `json:"id"`
	FileID        string               `json:"fileId"`
	ParentID      string               `json:"parentId"`
	FileName      string               `json:"fileName"`
	IsDirectory   bool                 `json:"isDirectory"`
	FileSizeBytes int64                `json:"fileSizeBytes"`
	HasFileSize   bool                 `json:"hasFileSize"`
	UpdateTime    int64                `json:"updateTime"`
	TypeCode      int                  `json:"typeCode"`
	ActionKind    Pan115LifeActionKind `json:"actionKind"`
	SHA1          string               `json:"sha1,omitempty"`
	PickCode      string               `json:"pickCode,omitempty"`
}

// Pan115LifeDirectoryAncestor 115 目录祖先链节点。
type Pan115LifeDirectoryAncestor struct {
	CID  string `json:"cid"`
	Name string `json:"name"`
}

// Pan115LifePullInput 事件拉取入参。
type Pan115LifePullInput struct {
	LastEventID    string
	LastEventTime  int64
	MaxPages       int
	FirstBatchSize int
}

// Pan115LifePullResult 单轮事件拉取结果。
type Pan115LifePullResult struct {
	BaselineOnly    bool
	Events          []Pan115LifeEventItem
	LatestEventID   string
	LatestEventTime int64
	RawEventCount   int
	PagesFetched    int
}

// Pan115LifeClientOptions 客户端配置选项。
type Pan115LifeClientOptions struct {
	Cookie       string
	HTTPClient   *http.Client
	WebAPIBase   string
	SetOptionURL string
	UserAgent    string
	Cooldown     time.Duration
	CooldownSet  bool // 若为 true 则允许显式传入 0 禁用翻页冷却（供单测使用）
	Rehearsal    bool
	SleepFunc    func(ctx context.Context, d time.Duration) error
}

// Pan115LifeClient 115 生活事件流 HTTP 客户端。
// 严禁调用 proapi.115.com，每次请求与重定向均经过 Guard115Host 物理拦截。
type Pan115LifeClient struct {
	cookie       string
	httpClient   *http.Client
	webAPIBase   string
	setOptionURL string
	userAgent    string
	cooldown     time.Duration
	rehearsal    bool
	sleepFunc    func(ctx context.Context, d time.Duration) error
}

// NewPan115LifeClient 创建 115 生活事件流客户端。
func NewPan115LifeClient(opts Pan115LifeClientOptions) (*Pan115LifeClient, error) {
	cookie := normalizePan115Cookie(opts.Cookie)
	if cookie == "" {
		return nil, fmt.Errorf("创建 115 生活事件客户端失败：缺少有效 Cookie")
	}

	baseClient := opts.HTTPClient
	if baseClient == nil {
		baseClient = &http.Client{Timeout: DefaultPan115LifeHTTPTimeout}
	}
	guardedClient := wrapGuarded115Client(baseClient)

	webAPIBase := strings.TrimRight(strings.TrimSpace(opts.WebAPIBase), "/")
	if webAPIBase == "" {
		webAPIBase = DefaultPan115LifeWebAPIBase
	}
	setOptionURL := strings.TrimSpace(opts.SetOptionURL)
	if setOptionURL == "" {
		setOptionURL = DefaultPan115LifeSetOptionURL
	}
	ua := strings.TrimSpace(opts.UserAgent)
	if ua == "" {
		ua = DefaultPan115LifeUserAgent
	}

	cooldown := DefaultPan115LifeCooldown
	if opts.CooldownSet && opts.Cooldown >= 0 {
		cooldown = opts.Cooldown
	} else if opts.Cooldown > 0 {
		cooldown = opts.Cooldown
	}

	sleepFn := opts.SleepFunc
	if sleepFn == nil {
		sleepFn = defaultPan115LifeSleep
	}

	return &Pan115LifeClient{
		cookie:       cookie,
		httpClient:   guardedClient,
		webAPIBase:   webAPIBase,
		setOptionURL: setOptionURL,
		userAgent:    ua,
		cooldown:     cooldown,
		rehearsal:    opts.Rehearsal,
		sleepFunc:    sleepFn,
	}, nil
}

// wrapGuarded115Client 复制 http.Client 并注入 Guard115Host 重定向拦截钩子。
func wrapGuarded115Client(base *http.Client) *http.Client {
	cp := *base
	prevCheck := base.CheckRedirect
	cp.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if err := Guard115Request(req); err != nil {
			return err
		}
		if prevCheck != nil {
			return prevCheck(req, via)
		}
		if len(via) >= pan115LifeMaxRedirects {
			return fmt.Errorf("115 生活事件请求重定向次数超过上限（%d）", pan115LifeMaxRedirects)
		}
		return nil
	}
	return &cp
}

func defaultPan115LifeSleep(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (c *Pan115LifeClient) headers() map[string]string {
	return map[string]string{
		"Cookie":     c.cookie,
		"User-Agent": c.userAgent,
		"Referer":    "https://115.com/",
		"Accept":     "application/json, text/plain, */*",
	}
}

func (c *Pan115LifeClient) assertNotRehearsal(action string) error {
	if c.rehearsal {
		return fmt.Errorf("演练模式已启用，禁止执行外网请求（%s）", action)
	}
	return nil
}

// EnsureLifeCalendarEnabled 前置确认开启「115 生活」操作记录开关。
func (c *Pan115LifeClient) EnsureLifeCalendarEnabled(ctx context.Context) (bool, string, error) {
	if err := c.assertNotRehearsal("开启 115 生活记录开关"); err != nil {
		return false, "", err
	}
	hdrs := c.headers()
	hdrs["Content-Type"] = "application/x-www-form-urlencoded;charset=UTF-8"
	payload, err := c.requestAndParse(ctx, http.MethodPost, c.setOptionURL, hdrs, strings.NewReader("locus=1&open_life=1"))
	if err != nil {
		return false, "", err
	}
	if lifeResponseState(payload) {
		msg := lifeResponseMessage(payload)
		if msg == "" {
			msg = "已确认开启 115 生活记录"
		}
		return true, msg, nil
	}
	msg := lifeResponseMessage(payload)
	if msg == "" {
		msg = "开启 115 生活记录返回失败状态"
	}
	return false, SanitizePan115LifeErrorMessage(msg, []string{c.cookie}, Pan115LifeErrorMaxLength), nil
}

// PullEvents 拉取 115 生活事件流：
// - 无游标首轮严格只请求 limit=1&offset=0 锚定水位，绝不回翻历史；
// - 增量模式按逆序翻页直至命中游标或达到 maxPages，ignore 事件绝不占坑去重，最后反转为时间正序。
func (c *Pan115LifeClient) PullEvents(ctx context.Context, input Pan115LifePullInput) (*Pan115LifePullResult, error) {
	if err := c.assertNotRehearsal("拉取 115 生活事件流"); err != nil {
		return nil, err
	}

	lastID := strings.TrimSpace(input.LastEventID)
	isBaseline := lastID == "" && input.LastEventTime <= 0
	if isBaseline {
		endpoint := c.webAPIBase + "/behavior/detail?type=&limit=1&offset=0"
		payload, err := c.requestAndParse(ctx, http.MethodGet, endpoint, c.headers(), nil)
		if err != nil {
			return nil, err
		}
		if !lifeResponseState(payload) {
			msg := lifeResponseMessage(payload)
			if msg == "" {
				msg = "未知错误"
			}
			return nil, fmt.Errorf("%s", SanitizePan115LifeErrorMessage("115 生活事件基线拉取失败："+msg, []string{c.cookie}, Pan115LifeErrorMaxLength))
		}
		rawItems := extractLifeBehaviorList(payload)
		res := &Pan115LifePullResult{
			BaselineOnly:  true,
			RawEventCount: len(rawItems),
			PagesFetched:  1,
		}
		if len(rawItems) > 0 {
			if parsed, ok := parseLifeBehaviorEvent(rawItems[0]); ok {
				res.LatestEventID = parsed.ID
				res.LatestEventTime = parsed.UpdateTime
			}
		}
		return res, nil
	}

	maxPages := input.MaxPages
	if maxPages <= 0 {
		maxPages = DefaultPan115LifeMaxPages
	}
	if maxPages > 50 {
		maxPages = 50
	}
	firstBatch := input.FirstBatchSize
	if firstBatch <= 0 {
		firstBatch = DefaultPan115LifeFirstBatchSize
	}
	if firstBatch > 200 {
		firstBatch = 200
	}

	offset := 0
	pagesFetched := 0
	latestID := ""
	var latestTime int64
	rawCount := 0
	seenFileIDs := make(map[string]bool)
	collectedNewestFirst := make([]Pan115LifeEventItem, 0)

	for page := 0; page < maxPages; page++ {
		if page > 0 && c.cooldown > 0 {
			if err := c.sleepFunc(ctx, c.cooldown); err != nil {
				return nil, err
			}
		}
		limit := firstBatch
		if page > 0 {
			limit = DefaultPan115LifeNextPageSize
		}
		endpoint := fmt.Sprintf("%s/behavior/detail?type=&limit=%d&offset=%d", c.webAPIBase, limit, offset)
		payload, err := c.requestAndParse(ctx, http.MethodGet, endpoint, c.headers(), nil)
		if err != nil {
			return nil, err
		}
		pagesFetched++

		if !lifeResponseState(payload) {
			msg := lifeResponseMessage(payload)
			if msg == "" {
				msg = "未知错误"
			}
			return nil, fmt.Errorf("%s", SanitizePan115LifeErrorMessage("115 生活事件拉取失败："+msg, []string{c.cookie}, Pan115LifeErrorMaxLength))
		}

		rawItems := extractLifeBehaviorList(payload)
		if len(rawItems) == 0 {
			break
		}

		hitCursor := false
		for _, rawItem := range rawItems {
			parsed, ok := parseLifeBehaviorEvent(rawItem)
			if !ok {
				continue
			}
			if lastID != "" && ComparePan115EventID(parsed.ID, lastID) <= 0 {
				hitCursor = true
				break
			}
			if input.LastEventTime > 0 && parsed.UpdateTime > 0 && parsed.UpdateTime < input.LastEventTime {
				hitCursor = true
				break
			}

			rawCount++
			if latestID == "" {
				latestID = parsed.ID
				latestTime = parsed.UpdateTime
			}

			// ignore 类事件（预览、标星等）绝不占坑去重，防止吞掉同批同 file_id 的有效变更事件
			if parsed.ActionKind == Pan115LifeActionIgnore {
				continue
			}

			dedupKey := parsed.FileID
			if dedupKey == "" {
				dedupKey = "ev:" + parsed.ID
			}
			if seenFileIDs[dedupKey] {
				continue
			}
			seenFileIDs[dedupKey] = true
			collectedNewestFirst = append(collectedNewestFirst, parsed)
		}

		if hitCursor || len(rawItems) < limit {
			break
		}
		offset += len(rawItems)
	}

	// 反转为时间正序
	for i, j := 0, len(collectedNewestFirst)-1; i < j; i, j = i+1, j-1 {
		collectedNewestFirst[i], collectedNewestFirst[j] = collectedNewestFirst[j], collectedNewestFirst[i]
	}

	return &Pan115LifePullResult{
		BaselineOnly:    false,
		Events:          collectedNewestFirst,
		LatestEventID:   latestID,
		LatestEventTime: latestTime,
		RawEventCount:   rawCount,
		PagesFetched:    pagesFetched,
	}, nil
}

// GetDirectoryAncestors 查询目录祖先链（复用 WebAPI /files）。
// 强制校验响应 cid 等于请求的 directoryID（"0" 除外），防止目录被删后 115 静默回退根目录。
func (c *Pan115LifeClient) GetDirectoryAncestors(ctx context.Context, directoryID string) ([]Pan115LifeDirectoryAncestor, error) {
	if err := c.assertNotRehearsal("查询 115 目录祖先链"); err != nil {
		return nil, err
	}
	targetCID := strings.TrimSpace(directoryID)
	if targetCID == "" {
		return nil, nil
	}
	q := url.Values{}
	q.Set("aid", "1")
	q.Set("cid", targetCID)
	q.Set("limit", "1")
	q.Set("offset", "0")
	q.Set("show_dir", "1")
	q.Set("format", "json")
	endpoint := c.webAPIBase + "/files?" + q.Encode()

	payload, err := c.requestAndParse(ctx, http.MethodGet, endpoint, c.headers(), nil)
	if err != nil {
		return nil, err
	}
	if !lifeResponseState(payload) {
		return nil, nil
	}
	resolvedCID := strings.TrimSpace(jsonString(payload["cid"]))
	if targetCID != "0" && resolvedCID != targetCID {
		return nil, nil
	}

	rawPath := asSlice(payload["path"])
	ancestors := make([]Pan115LifeDirectoryAncestor, 0, len(rawPath))
	for _, entry := range rawPath {
		m := asMap(entry)
		cid := strings.TrimSpace(jsonString(m["cid"]))
		name := jsonString(m["name"])
		if cid != "" || name != "" {
			ancestors = append(ancestors, Pan115LifeDirectoryAncestor{CID: cid, Name: name})
		}
	}
	if len(ancestors) == 0 && targetCID == "0" {
		ancestors = append(ancestors, Pan115LifeDirectoryAncestor{CID: "0", Name: "根目录"})
	}
	return ancestors, nil
}

func (c *Pan115LifeClient) requestAndParse(
	ctx context.Context,
	method string,
	rawURL string,
	headers map[string]string,
	body io.Reader,
) (map[string]any, error) {
	// 红线 1：每次请求前物理拦截 proapi.115.com（含尾点规范化）
	if err := Guard115Host(rawURL); err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, method, rawURL, body)
	if err != nil {
		return nil, fmt.Errorf("构造 115 生活事件请求失败：%w", err)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	if err := Guard115Request(req); err != nil {
		return nil, err
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	// 二次确认最终响应请求（防御某些自定义 RoundTripper 跳过 CheckRedirect 或重写 Host）
	if resp.Request != nil {
		if guardErr := Guard115Request(resp.Request); guardErr != nil {
			return nil, guardErr
		}
	}

	bodyBytes, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return nil, fmt.Errorf("读取 115 生活事件响应失败：%w", err)
	}
	bodyText := string(bodyBytes)
	is2xx := resp.StatusCode >= 200 && resp.StatusCode < 300

	// 红线 3：仅在 HTTP 405/429 或非 2xx 错误响应命中合规校验特征时提前拦截，
	// 严禁扫描合法 HTTP 200 JSON 响应体中的正常文件名。
	if resp.StatusCode == http.StatusMethodNotAllowed ||
		resp.StatusCode == http.StatusTooManyRequests ||
		(!is2xx && IsPan115LifeRiskSignal(bodyText)) {
		snippet := bodyText
		if snippet == "" {
			snippet = fmt.Sprintf("HTTP %d", resp.StatusCode)
		}
		safe := SanitizePan115LifeErrorMessage(snippet, []string{c.cookie}, 180)
		return nil, &Pan115LifeRateLimitError{
			Status:  resp.StatusCode,
			Code:    "PAN115_LIFE_RATE_LIMITED",
			Message: fmt.Sprintf("115 生活接口触发限流或合规校验拦截（HTTP %d）：%s", resp.StatusCode, safe),
		}
	}

	safeJSON, jsonErr := ParseJSONBigIntSafe(bodyBytes)
	if jsonErr != nil {
		// 非 JSON 的 WAF/HTML 页面（如 200/403/503 返回风控页）仍按合规校验拦截处理
		if IsPan115LifeRiskSignal(bodyText) {
			safe := SanitizePan115LifeErrorMessage(bodyText, []string{c.cookie}, 180)
			status := resp.StatusCode
			if status == 0 {
				status = http.StatusTooManyRequests
			}
			return nil, &Pan115LifeRateLimitError{
				Status:  status,
				Code:    "PAN115_LIFE_RATE_LIMITED",
				Message: fmt.Sprintf("115 生活接口触发限流或合规校验拦截（HTTP %d）：%s", resp.StatusCode, safe),
			}
		}
		if !is2xx {
			return nil, fmt.Errorf("%s", SanitizePan115LifeErrorMessage(
				fmt.Sprintf("115 生活接口请求失败（HTTP %d）", resp.StatusCode),
				[]string{c.cookie},
				Pan115LifeErrorMaxLength,
			))
		}
		snippet := bodyText
		if utf8.RuneCountInString(snippet) > 120 {
			snippet = string([]rune(snippet)[:120])
		}
		return nil, fmt.Errorf("%s", SanitizePan115LifeErrorMessage(
			"115 生活接口返回非 JSON 响应："+snippet,
			[]string{c.cookie},
			Pan115LifeErrorMaxLength,
		))
	}

	var parsed map[string]any
	if err := json.Unmarshal(safeJSON, &parsed); err != nil || parsed == nil {
		if IsPan115LifeRiskSignal(bodyText) {
			safe := SanitizePan115LifeErrorMessage(bodyText, []string{c.cookie}, 180)
			return nil, &Pan115LifeRateLimitError{
				Status:  resp.StatusCode,
				Code:    "PAN115_LIFE_RATE_LIMITED",
				Message: fmt.Sprintf("115 生活接口触发限流或合规校验拦截（HTTP %d）：%s", resp.StatusCode, safe),
			}
		}
		return nil, fmt.Errorf("115 生活接口返回非对象 JSON 响应")
	}

	// 红线 4：鉴权失效检测（含 errno 990001 / 99 与登录超时文案）
	if isLifeAuthFailure(parsed) {
		errnoVal := Pan115LifeAuthErrno
		if n, ok := extractLifeErrno(parsed); ok {
			errnoVal = n
		}
		msg := lifeResponseMessage(parsed)
		if msg == "" {
			msg = "登录超时，请重新登录"
		}
		safeMsg := SanitizePan115LifeErrorMessage(msg, []string{c.cookie}, Pan115LifeErrorMaxLength)
		return nil, &Pan115AuthError{Errno: errnoVal, Message: safeMsg}
	}

	// 仅在响应 state 为 false 时检测错误消息字段是否包含合规校验特征，绝不触碰成功数据字段
	if !lifeResponseState(parsed) {
		errText := lifeResponseMessage(parsed)
		if IsPan115LifeRiskSignal(errText) {
			status := resp.StatusCode
			if status == 0 {
				status = http.StatusMethodNotAllowed
			}
			return nil, &Pan115LifeRateLimitError{
				Status:  status,
				Code:    "PAN115_LIFE_RATE_LIMITED",
				Message: SanitizePan115LifeErrorMessage("115 生活接口合规校验拦截："+errText, []string{c.cookie}, Pan115LifeErrorMaxLength),
			}
		}
	}

	return parsed, nil
}

func extractLifeBehaviorList(payload map[string]any) []any {
	if payload == nil {
		return nil
	}
	if list, ok := payload["data"].([]any); ok {
		return list
	}
	if dataMap, ok := payload["data"].(map[string]any); ok {
		if list, ok := dataMap["list"].([]any); ok {
			return list
		}
	}
	if list, ok := payload["list"].([]any); ok {
		return list
	}
	return nil
}

func parseLifeBehaviorEvent(raw any) (Pan115LifeEventItem, bool) {
	m, ok := raw.(map[string]any)
	if !ok || m == nil {
		return Pan115LifeEventItem{}, false
	}
	id := strings.TrimSpace(firstNonEmpty(jsonString(m["id"]), jsonString(m["event_id"])))
	if id == "" {
		return Pan115LifeEventItem{}, false
	}
	fileID := strings.TrimSpace(firstNonEmpty(jsonString(m["file_id"]), jsonString(m["fid"]), jsonString(m["cid"])))
	parentID := strings.TrimSpace(firstNonEmpty(jsonString(m["parent_id"]), jsonString(m["pid"])))
	fileName := firstNonEmpty(jsonString(m["file_name"]), jsonString(m["name"]))
	typeCode, _ := jsonInt(m["type"])
	updateTime, _ := jsonInt64(m["update_time"])
	if updateTime == 0 {
		updateTime, _ = jsonInt64(m["create_time"])
	}
	fileSize, hasSize := jsonInt64(m["file_size"])
	if !hasSize {
		fileSize, hasSize = jsonInt64(m["size"])
	}

	isDirExplicit := false
	if b, ok := m["is_dir"].(bool); ok && b {
		isDirExplicit = true
	}
	if b, ok := m["is_directory"].(bool); ok && b {
		isDirExplicit = true
	}
	category, hasCategory := jsonInt(m["file_category"])
	isDir := isDirExplicit || (hasCategory && category == 0) || typeCode == 17 || typeCode == 18 || typeCode == 20

	return Pan115LifeEventItem{
		ID:            id,
		FileID:        fileID,
		ParentID:      parentID,
		FileName:      fileName,
		IsDirectory:   isDir,
		FileSizeBytes: fileSize,
		HasFileSize:   hasSize,
		UpdateTime:    updateTime,
		TypeCode:      typeCode,
		ActionKind:    ClassifyPan115LifeEventType(typeCode),
		SHA1:          strings.TrimSpace(jsonString(m["sha1"])),
		PickCode:      strings.TrimSpace(jsonString(m["pick_code"])),
	}, true
}

func lifeResponseState(resp map[string]any) bool {
	if resp == nil {
		return false
	}
	switch v := resp["state"].(type) {
	case bool:
		return v
	case float64:
		return int(v) == 1
	case int:
		return v == 1
	case int64:
		return v == 1
	case json.Number:
		return v.String() == "1"
	case string:
		return v == "1" || strings.EqualFold(v, "true")
	default:
		return false
	}
}

func lifeResponseMessage(resp map[string]any) string {
	if resp == nil {
		return ""
	}
	return firstNonEmpty(
		jsonString(resp["msg"]),
		jsonString(resp["message"]),
		jsonString(resp["error_msg"]),
		jsonString(resp["error"]),
		jsonString(resp["errtype"]),
	)
}

func extractLifeErrno(resp map[string]any) (int, bool) {
	for _, k := range []string{"errno", "errNo", "errcode"} {
		if v, exists := resp[k]; exists && v != nil {
			if n, ok := jsonInt(v); ok {
				return n, true
			}
		}
	}
	return 0, false
}

func isLifeAuthFailure(resp map[string]any) bool {
	if lifeResponseState(resp) {
		return false
	}
	if n, ok := extractLifeErrno(resp); ok && (n == Pan115LifeAuthErrno || n == pan115AuthErrnoLegacy) {
		return true
	}
	return pan115AuthMsgRe.MatchString(lifeResponseMessage(resp))
}

// ========================= 游标持久化与熔断状态机 =========================

// Pan115LifeCursorRecord 115 生活事件流游标与熔断状态记录。
type Pan115LifeCursorRecord struct {
	AccountID           string                 `json:"accountId"`
	ConnectedStorageID  string                 `json:"connectedStorageId"`
	Enabled             bool                   `json:"enabled"`
	PollIntervalSeconds int                    `json:"pollIntervalSeconds"`
	DebounceSeconds     int                    `json:"debounceSeconds"`
	LastEventID         string                 `json:"lastEventId,omitempty"`
	LastEventTime       int64                  `json:"lastEventTime"`
	Consecutive405Count int                    `json:"consecutive405Count"`
	CooldownUntil       *time.Time             `json:"cooldownUntil,omitempty"`
	CircuitState        Pan115LifeCircuitState `json:"circuitState"`
	LastError           string                 `json:"lastError,omitempty"`
	LastErrorCode       string                 `json:"lastErrorCode,omitempty"`
	LastPolledAt        *time.Time             `json:"lastPolledAt,omitempty"`
	LastSuccessAt       *time.Time             `json:"lastSuccessAt,omitempty"`
	LastEventCount      int                    `json:"lastEventCount"`
	UpdatedAt           time.Time              `json:"updatedAt"`
}

// DefaultPan115LifeCursorRecord 创建默认游标记录（默认 enabled=false，轮询间隔 30s）。
func DefaultPan115LifeCursorRecord(accountID, connectedStorageID string, now time.Time) Pan115LifeCursorRecord {
	return Pan115LifeCursorRecord{
		AccountID:           accountID,
		ConnectedStorageID:  connectedStorageID,
		Enabled:             false,
		PollIntervalSeconds: DefaultPan115LifePollSeconds,
		DebounceSeconds:     DefaultPan115LifeDebounceSeconds,
		CircuitState:        Pan115LifeCircuitClosed,
		UpdatedAt:           now.UTC(),
	}
}

// Pan115LifeSettingsPatch 更新轮询配置补丁。
type Pan115LifeSettingsPatch struct {
	Enabled             *bool
	PollIntervalSeconds *int
	DebounceSeconds     *int
	Now                 time.Time
}

// Pan115LifePullSuccessInput 记录拉取成功的入参。
type Pan115LifePullSuccessInput struct {
	LastEventID   string
	LastEventTime int64
	EventCount    int
	AdvanceCursor bool
	Now           time.Time
}

// Pan115LifeFailureInput 记录限流或鉴权失败的入参。
type Pan115LifeFailureInput struct {
	ErrorMessage string
	ErrorCode    string
	Now          time.Time
}

// Pan115LifeCursorStore 115 生活事件游标存储接口。
type Pan115LifeCursorStore interface {
	GetCursor(ctx context.Context, accountID, connectedStorageID string) (*Pan115LifeCursorRecord, error)
	UpsertSettings(ctx context.Context, accountID, connectedStorageID string, patch Pan115LifeSettingsPatch) (*Pan115LifeCursorRecord, error)
	RecordPullSuccess(ctx context.Context, accountID, connectedStorageID string, input Pan115LifePullSuccessInput) (*Pan115LifeCursorRecord, error)
	RecordRateLimitFailure(ctx context.Context, accountID, connectedStorageID string, input Pan115LifeFailureInput) (*Pan115LifeCursorRecord, error)
	RecordAuthFailure(ctx context.Context, accountID, connectedStorageID string, input Pan115LifeFailureInput) (*Pan115LifeCursorRecord, error)
	ResetCircuit(ctx context.Context, accountID, connectedStorageID string, now time.Time) (*Pan115LifeCursorRecord, error)
}

// InMemoryPan115LifeCursorStore 并发安全的内存游标存储（可作测试或默认实现）。
type InMemoryPan115LifeCursorStore struct {
	mu      sync.Mutex
	records map[string]Pan115LifeCursorRecord
}

// NewInMemoryPan115LifeCursorStore 创建内存游标存储。
func NewInMemoryPan115LifeCursorStore() *InMemoryPan115LifeCursorStore {
	return &InMemoryPan115LifeCursorStore{
		records: make(map[string]Pan115LifeCursorRecord),
	}
}

func cursorStoreKey(accountID, storageID string) string {
	return accountID + "::" + storageID
}

func cloneCursorRecord(r Pan115LifeCursorRecord) *Pan115LifeCursorRecord {
	cp := r
	if r.CooldownUntil != nil {
		t := *r.CooldownUntil
		cp.CooldownUntil = &t
	}
	if r.LastPolledAt != nil {
		t := *r.LastPolledAt
		cp.LastPolledAt = &t
	}
	if r.LastSuccessAt != nil {
		t := *r.LastSuccessAt
		cp.LastSuccessAt = &t
	}
	return &cp
}

func resolveEffectiveNow(t time.Time) time.Time {
	if t.IsZero() {
		return time.Now().UTC()
	}
	return t.UTC()
}

func mergeMonotonicCursor(curID string, curTime int64, nextID string, nextTime int64) (string, int64) {
	if curTime < 0 {
		curTime = 0
	}
	if nextTime < 0 {
		nextTime = 0
	}
	resolvedID := strings.TrimSpace(curID)
	trimmedNext := strings.TrimSpace(nextID)
	if trimmedNext != "" {
		if resolvedID == "" || ComparePan115EventID(trimmedNext, resolvedID) > 0 {
			resolvedID = trimmedNext
		}
	}
	resolvedTime := curTime
	if nextTime > resolvedTime {
		resolvedTime = nextTime
	}
	return resolvedID, resolvedTime
}

func (s *InMemoryPan115LifeCursorStore) GetCursor(_ context.Context, accountID, connectedStorageID string) (*Pan115LifeCursorRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.records[cursorStoreKey(accountID, connectedStorageID)]
	if !ok {
		return nil, nil
	}
	return cloneCursorRecord(r), nil
}

func (s *InMemoryPan115LifeCursorStore) UpsertSettings(_ context.Context, accountID, connectedStorageID string, patch Pan115LifeSettingsPatch) (*Pan115LifeCursorRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := resolveEffectiveNow(patch.Now)
	k := cursorStoreKey(accountID, connectedStorageID)
	base, ok := s.records[k]
	if !ok {
		base = DefaultPan115LifeCursorRecord(accountID, connectedStorageID, now)
	}
	shouldClearCircuit := false
	if patch.Enabled != nil {
		base.Enabled = *patch.Enabled
		if *patch.Enabled {
			shouldClearCircuit = true
		}
	}
	if patch.PollIntervalSeconds != nil {
		base.PollIntervalSeconds = ClampPan115LifePollSeconds(*patch.PollIntervalSeconds)
	}
	if patch.DebounceSeconds != nil {
		base.DebounceSeconds = ClampPan115LifeDebounceSeconds(*patch.DebounceSeconds)
	}
	if shouldClearCircuit {
		base.Consecutive405Count = 0
		base.CooldownUntil = nil
		base.CircuitState = Pan115LifeCircuitClosed
		base.LastError = ""
		base.LastErrorCode = ""
	}
	base.UpdatedAt = now
	s.records[k] = base
	return cloneCursorRecord(base), nil
}

func (s *InMemoryPan115LifeCursorStore) RecordPullSuccess(_ context.Context, accountID, connectedStorageID string, input Pan115LifePullSuccessInput) (*Pan115LifeCursorRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := resolveEffectiveNow(input.Now)
	k := cursorStoreKey(accountID, connectedStorageID)
	base, ok := s.records[k]
	if !ok {
		base = DefaultPan115LifeCursorRecord(accountID, connectedStorageID, now)
	}

	if input.AdvanceCursor {
		base.LastEventID, base.LastEventTime = mergeMonotonicCursor(
			base.LastEventID, base.LastEventTime, input.LastEventID, input.LastEventTime,
		)
		base.LastSuccessAt = &now
		if input.EventCount < 0 {
			base.LastEventCount = 0
		} else {
			base.LastEventCount = input.EventCount
		}
	}

	// 红线 4：延后防抖冲刷（Flush）绝不能覆盖抹掉既有 paused / auth_failed 告警态
	preserveTripped := base.CircuitState == Pan115LifeCircuitPaused || base.CircuitState == Pan115LifeCircuitAuthFailed
	if !preserveTripped {
		base.Consecutive405Count = 0
		base.CooldownUntil = nil
		base.CircuitState = Pan115LifeCircuitClosed
		base.LastError = ""
		base.LastErrorCode = ""
	}
	base.LastPolledAt = &now
	base.UpdatedAt = now
	s.records[k] = base
	return cloneCursorRecord(base), nil
}

func (s *InMemoryPan115LifeCursorStore) RecordRateLimitFailure(_ context.Context, accountID, connectedStorageID string, input Pan115LifeFailureInput) (*Pan115LifeCursorRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := resolveEffectiveNow(input.Now)
	k := cursorStoreKey(accountID, connectedStorageID)
	base, ok := s.records[k]
	if !ok {
		base = DefaultPan115LifeCursorRecord(accountID, connectedStorageID, now)
	}

	if base.Consecutive405Count < 0 {
		base.Consecutive405Count = 0
	}
	base.Consecutive405Count++
	backoffSec, keepCooling := ComputeNextBackoffSeconds(base.Consecutive405Count)
	if !keepCooling {
		base.Enabled = false
		base.CooldownUntil = nil
		base.CircuitState = Pan115LifeCircuitPaused
	} else {
		until := now.Add(time.Duration(backoffSec) * time.Second)
		base.CooldownUntil = &until
		base.CircuitState = Pan115LifeCircuitCooldown
	}
	base.LastError = SanitizePan115LifeErrorMessage(input.ErrorMessage, nil, Pan115LifeErrorMaxLength)
	code := strings.TrimSpace(input.ErrorCode)
	if code == "" {
		code = "RATE_LIMITED"
	}
	base.LastErrorCode = code
	base.LastPolledAt = &now
	base.UpdatedAt = now
	s.records[k] = base
	return cloneCursorRecord(base), nil
}

func (s *InMemoryPan115LifeCursorStore) RecordAuthFailure(_ context.Context, accountID, connectedStorageID string, input Pan115LifeFailureInput) (*Pan115LifeCursorRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := resolveEffectiveNow(input.Now)
	k := cursorStoreKey(accountID, connectedStorageID)
	base, ok := s.records[k]
	if !ok {
		base = DefaultPan115LifeCursorRecord(accountID, connectedStorageID, now)
	}

	base.Enabled = false
	base.CooldownUntil = nil
	base.CircuitState = Pan115LifeCircuitAuthFailed
	base.LastError = SanitizePan115LifeErrorMessage(input.ErrorMessage, nil, Pan115LifeErrorMaxLength)
	code := strings.TrimSpace(input.ErrorCode)
	if code == "" {
		code = "AUTH_FAILED"
	}
	base.LastErrorCode = code
	base.LastPolledAt = &now
	base.UpdatedAt = now
	s.records[k] = base
	return cloneCursorRecord(base), nil
}

func (s *InMemoryPan115LifeCursorStore) ResetCircuit(_ context.Context, accountID, connectedStorageID string, now time.Time) (*Pan115LifeCursorRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := cursorStoreKey(accountID, connectedStorageID)
	base, ok := s.records[k]
	if !ok {
		return nil, nil
	}
	base.Consecutive405Count = 0
	base.CooldownUntil = nil
	base.CircuitState = Pan115LifeCircuitClosed
	base.LastError = ""
	base.LastErrorCode = ""
	base.UpdatedAt = resolveEffectiveNow(now)
	s.records[k] = base
	return cloneCursorRecord(base), nil
}

// ========================= 增量同步协调器与防误删闸门 =========================

// Pan115LifeStrmMapping 监控的 STRM 目录映射元数据。
type Pan115LifeStrmMapping struct {
	ID                 string
	ConnectedStorageID string
	Enabled            bool
	RemoteRootID       string
	RemoteRootPath     string
	OpenlistPath       string
	LocalSubpath       string
}

// Pan115LifeStrmEntry 本地活跃 STRM 账本条目。
type Pan115LifeStrmEntry struct {
	ID                 string
	MappingID          string
	ConnectedStorageID string
	RemoteFileID       string
	RemotePath         string
	OpenlistPath       string
	LocalStrmPath      string
}

// Pan115LifeScanRoot 已有库扫描源根目录。
type Pan115LifeScanRoot struct {
	DirectoryID string
	Name        string
}

// Pan115LifeScanConfig 已有库扫描配置。
type Pan115LifeScanConfig struct {
	ConfigID           string
	AccountID          string
	ConnectedStorageID string
	SourceRoots        []Pan115LifeScanRoot
}

// Pan115LifeScanLedgerRow 已有库扫描账本记录。
type Pan115LifeScanLedgerRow struct {
	FileID            string
	ParentDirectoryID string
	Path              string
}

// Pan115LifeScanMatch 命中的扫描源根。
type Pan115LifeScanMatch struct {
	Config         Pan115LifeScanConfig
	AnchorRootID   string
	AnchorRootName string
}

// Pan115LifeDirItem 目录列举返回的单条项（供 BFS 递归遍历与残余核对）。
type Pan115LifeDirItem struct {
	Name  string
	IsDir bool
	Size  int64
}

// Pan115LifeDirListing 目录列举响应；HasTotal 为 true 时用于检测分页截断。
type Pan115LifeDirListing struct {
	Items    []Pan115LifeDirItem
	Total    int
	HasTotal bool
}

// Pan115LifeCleanupCandidate 待交由 STRM 三层防误删闸门审核的清理候选。
type Pan115LifeCleanupCandidate struct {
	Entry      Pan115LifeStrmEntry
	NextStatus string // deleted_cloud | deleted_local
	Reason     string
}

// Pan115LifeCleanupBatch 清理审核批次（含整目录突空熔断所需的映射活跃数与本批新增数）。
type Pan115LifeCleanupBatch struct {
	AccountID             string
	ConnectedStorageID    string
	Candidates            []Pan115LifeCleanupCandidate
	ActiveCountByMapping  map[string]int
	NewlyAddedByMapping   map[string]int
	DeleteBatchFuseCount  int
}

// Pan115LifeCleanupDecision STRM 三层防误删闸门审核结果。
type Pan115LifeCleanupDecision struct {
	Approved     bool
	FuseTripped  bool
	FuseReason   string
	CleanedCount int
}

// Pan115LifeSyncResult 单个视频增量同步结果。
type Pan115LifeSyncResult struct {
	Outcome       string // written | unchanged | skipped
	LocalStrmPath string
	EmbyPath      string
}

// Pan115LifeAncestorFetcher 祖先链查询接口（可由 *Pan115LifeClient 实现）。
type Pan115LifeAncestorFetcher interface {
	GetDirectoryAncestors(ctx context.Context, directoryID string) ([]Pan115LifeDirectoryAncestor, error)
}

// Pan115LifeMatchedEvent 经双路前置过滤后命中的事件。
type Pan115LifeMatchedEvent struct {
	Event                    Pan115LifeEventItem
	Ancestors                []Pan115LifeDirectoryAncestor
	MatchedStrmMappings      []Pan115LifeStrmMapping
	MatchedScanConfigs       []Pan115LifeScanMatch
	MatchedAcquisitionTarget bool
	MatchedByExistingLedger  bool
	MatchedLedgerEntries     []Pan115LifeStrmEntry
	MatchedScanLedgerRow     *Pan115LifeScanLedgerRow
}

// Pan115LifeDerivedPaths 祖先链推导出的 OpenList 与远端路径。
type Pan115LifeDerivedPaths struct {
	OpenlistPath      string
	ParentOpenlistDir string
	RemotePath        string
	RelativeSegments  []string
}

// Pan115LifeWatchedRoots 监控根集合。
type Pan115LifeWatchedRoots struct {
	StrmMappings             []Pan115LifeStrmMapping
	ScanConfigs              []Pan115LifeScanConfig
	AcquisitionTargetRootIDs []string
}

// Pan115LifeSyncDeps 增量同步协调器执行依赖。
type Pan115LifeSyncDeps struct {
	AccountID          string
	ConnectedStorageID string
	AncestorFetcher    Pan115LifeAncestorFetcher
	WatchedRoots       Pan115LifeWatchedRoots
	DeleteBatchFuse    int
	ListActiveEntries  func(ctx context.Context, accountID string) ([]Pan115LifeStrmEntry, error)
	FindScanFileByID   func(ctx context.Context, fileID string) (*Pan115LifeScanLedgerRow, error)
	ListOpenlistDir    func(ctx context.Context, openlistDir string) (*Pan115LifeDirListing, error)
	SyncVideoItem      func(ctx context.Context, mapping Pan115LifeStrmMapping, openlistPath, remotePath, remoteFileID, fileName string, fileSize int64) (Pan115LifeSyncResult, error)
	// CleanupGate STRM 三层防误删闸门回调；所有云端删除与目录移改残余清理候选必须经此审核。
	// 若未提供（nil），则按 Fail-Closed 策略不执行任何删除，仅将候选留在 Outcome.PendingCleanups。
	CleanupGate        func(ctx context.Context, batch Pan115LifeCleanupBatch) (Pan115LifeCleanupDecision, error)
	QueuePartialScan   func(ctx context.Context, cfg Pan115LifeScanConfig, dirID, dirName, anchorRootID string) (string, error)
	RefreshMediaServer func(ctx context.Context, embyPaths []string) error
	Now                func() time.Time
}

// Pan115LifeBatchOutcome 单批冲刷统计结果。
type Pan115LifeBatchOutcome struct {
	ProcessedEvents    int
	StrmWrittenCount   int
	StrmUnchangedCount int
	StrmCleanedCount   int
	FuseTripped        bool
	FuseReason         string
	TouchedMappingIDs  []string
	QueuedScanTaskIDs  []string
	AffectedEmbyPaths  []string
	PendingCleanups    []Pan115LifeCleanupCandidate
	IncompleteDirs     []string
}

// Pan115LifeFlushResult 防抖桶冲刷结果。
type Pan115LifeFlushResult struct {
	AccountID          string
	ConnectedStorageID string
	ScopeKey           string
	FlushedEvents      int
	CursorAdvanced     bool
	HighWaterID        string
	HighWaterTime      int64
	Outcome            Pan115LifeBatchOutcome
}

// Pan115LifeHighWater 内存高水位游标。
type Pan115LifeHighWater struct {
	LastEventID   string
	LastEventTime int64
}

type pan115LifeDebounceBucket struct {
	key               string
	accountID         string
	connectedStorage  string
	scopeKey          string
	deps              Pan115LifeSyncDeps
	cursorStore       Pan115LifeCursorStore
	firstQueuedAt     time.Time
	dueAt             time.Time
	orderedKeys       []string
	eventsByKey       map[string]Pan115LifeMatchedEvent
	batchHighWater    Pan115LifeHighWater
}

// Pan115LifeSyncCoordinator 115 生活事件增量同步协调器。
// 维护有界祖先链缓存、双路前置匹配、防抖聚合、在途冲刷保护（flushingKeys）以及 Fail-Closed 清理审核。
type Pan115LifeSyncCoordinator struct {
	mu                   sync.Mutex
	ancestorCache        map[string][]Pan115LifeDirectoryAncestor
	ancestorCacheOrder   []string
	maxAncestorCacheSize int
	buckets              map[string]*pan115LifeDebounceBucket
	pendingHighWater     map[string]Pan115LifeHighWater
	flushingKeys         map[string]bool
}

// NewPan115LifeSyncCoordinator 创建同步协调器。
func NewPan115LifeSyncCoordinator(maxAncestorCacheSize int) *Pan115LifeSyncCoordinator {
	if maxAncestorCacheSize <= 0 {
		maxAncestorCacheSize = DefaultPan115LifeMaxAncestorCacheSize
	}
	return &Pan115LifeSyncCoordinator{
		ancestorCache:        make(map[string][]Pan115LifeDirectoryAncestor),
		maxAncestorCacheSize: maxAncestorCacheSize,
		buckets:              make(map[string]*pan115LifeDebounceBucket),
		pendingHighWater:     make(map[string]Pan115LifeHighWater),
		flushingKeys:         make(map[string]bool),
	}
}

func acctStorageKey(accountID, storageID string) string {
	return accountID + "::" + storageID
}

func bucketKey(accountID, storageID, scopeKey string) string {
	return accountID + "::" + storageID + "::" + scopeKey
}

// InvalidateAncestorCache 失效指定目录及其所有已缓存子孙目录的祖先链缓存。
func (c *Pan115LifeSyncCoordinator) InvalidateAncestorCache(directoryID string) {
	targetID := strings.TrimSpace(directoryID)
	if targetID == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()

	toDelete := make(map[string]bool)
	toDelete[targetID] = true
	for cid, anc := range c.ancestorCache {
		if cid == targetID {
			toDelete[cid] = true
			continue
		}
		for _, a := range anc {
			if a.CID == targetID {
				toDelete[cid] = true
				break
			}
		}
	}
	if len(toDelete) == 0 {
		return
	}
	for cid := range toDelete {
		delete(c.ancestorCache, cid)
	}
	filtered := c.ancestorCacheOrder[:0]
	for _, cid := range c.ancestorCacheOrder {
		if !toDelete[cid] {
			filtered = append(filtered, cid)
		}
	}
	c.ancestorCacheOrder = filtered
}

func (c *Pan115LifeSyncCoordinator) getCachedAncestors(dirID string) ([]Pan115LifeDirectoryAncestor, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	val, ok := c.ancestorCache[dirID]
	if !ok {
		return nil, false
	}
	if val == nil {
		return nil, true
	}
	cp := make([]Pan115LifeDirectoryAncestor, len(val))
	copy(cp, val)
	return cp, true
}

func (c *Pan115LifeSyncCoordinator) setCachedAncestors(dirID string, anc []Pan115LifeDirectoryAncestor) {
	if len(anc) == 0 {
		// 严禁把空/nil 结果写入永久负缓存或覆盖已有正常路径
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.ancestorCache[dirID]; !exists {
		if len(c.ancestorCache) >= c.maxAncestorCacheSize && len(c.ancestorCacheOrder) > 0 {
			oldest := c.ancestorCacheOrder[0]
			c.ancestorCacheOrder = c.ancestorCacheOrder[1:]
			delete(c.ancestorCache, oldest)
		}
		c.ancestorCacheOrder = append(c.ancestorCacheOrder, dirID)
	}
	cp := make([]Pan115LifeDirectoryAncestor, len(anc))
	copy(cp, anc)
	c.ancestorCache[dirID] = cp
}

func (c *Pan115LifeSyncCoordinator) resolveAncestors(ctx context.Context, parentID string, fetcher Pan115LifeAncestorFetcher) ([]Pan115LifeDirectoryAncestor, error) {
	trimmed := strings.TrimSpace(parentID)
	if trimmed == "" {
		return nil, nil
	}
	if trimmed == "0" {
		return []Pan115LifeDirectoryAncestor{{CID: "0", Name: "根目录"}}, nil
	}
	if cached, ok := c.getCachedAncestors(trimmed); ok {
		return cached, nil
	}
	if fetcher == nil {
		return nil, nil
	}
	fetched, err := fetcher.GetDirectoryAncestors(ctx, trimmed)
	if err != nil {
		return nil, err
	}
	if len(fetched) == 0 {
		// 瞬时失败或接口返回 state:false 时不得写入永久负缓存
		return nil, nil
	}
	c.setCachedAncestors(trimmed, fetched)
	return fetched, nil
}

// GetPendingHighWaterCursor 获取尚未持久化推进的内存高水位游标。
func (c *Pan115LifeSyncCoordinator) GetPendingHighWaterCursor(accountID, storageID string) (Pan115LifeHighWater, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	hw, ok := c.pendingHighWater[acctStorageKey(accountID, storageID)]
	return hw, ok
}

func (c *Pan115LifeSyncCoordinator) hasAnyPendingBucketLocked(accountID, storageID, excludeFlushingKey string) bool {
	for _, b := range c.buckets {
		if b.accountID == accountID && b.connectedStorage == storageID {
			return true
		}
	}
	prefix := accountID + "::" + storageID + "::"
	for fk := range c.flushingKeys {
		if fk == excludeFlushingKey {
			continue
		}
		if strings.HasPrefix(fk, prefix) {
			return true
		}
	}
	return false
}

// IsFlushing 判断指定防抖桶是否正在冲刷（供诊断与测试校验）。
func (c *Pan115LifeSyncCoordinator) IsFlushing(accountID, storageID, scopeKey string) bool {
	if strings.TrimSpace(scopeKey) == "" {
		scopeKey = "default"
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.flushingKeys[bucketKey(accountID, storageID, scopeKey)]
}

// ResolveAndFilterEvents 执行双路前置过滤：
// 1. 同批遇目录 rename/move/delete 先失效其自身及子孙祖先缓存；
// 2. 第一路：通过祖先链命中监控根目录；
// 3. 第二路：移出/重命名/删除事件未命中监控根时，以精确 file_id 反查本地账本。
func (c *Pan115LifeSyncCoordinator) ResolveAndFilterEvents(
	ctx context.Context,
	events []Pan115LifeEventItem,
	deps Pan115LifeSyncDeps,
) ([]Pan115LifeMatchedEvent, error) {
	if len(events) == 0 {
		return nil, nil
	}

	strmMappings := make([]Pan115LifeStrmMapping, 0)
	for _, m := range deps.WatchedRoots.StrmMappings {
		if isWatchedStrmMapping(m, deps.ConnectedStorageID) {
			strmMappings = append(strmMappings, m)
		}
	}
	scanConfigs := make([]Pan115LifeScanConfig, 0)
	for _, sc := range deps.WatchedRoots.ScanConfigs {
		if sc.AccountID != deps.AccountID || sc.ConnectedStorageID != deps.ConnectedStorageID {
			continue
		}
		hasValid := false
		for _, r := range sc.SourceRoots {
			if isValidNonRootID(r.DirectoryID) {
				hasValid = true
				break
			}
		}
		if hasValid {
			scanConfigs = append(scanConfigs, sc)
		}
	}
	acqTargets := make(map[string]bool)
	for _, id := range deps.WatchedRoots.AcquisitionTargetRootIDs {
		if isValidNonRootID(id) {
			acqTargets[strings.TrimSpace(id)] = true
		}
	}

	var activeByFileID map[string][]Pan115LifeStrmEntry
	loadActiveByFileID := func() (map[string][]Pan115LifeStrmEntry, error) {
		if activeByFileID != nil {
			return activeByFileID, nil
		}
		activeByFileID = make(map[string][]Pan115LifeStrmEntry)
		if deps.ListActiveEntries == nil {
			return activeByFileID, nil
		}
		entries, err := deps.ListActiveEntries(ctx, deps.AccountID)
		if err != nil {
			return nil, err
		}
		for _, e := range entries {
			if e.ConnectedStorageID != deps.ConnectedStorageID {
				continue
			}
			fid := strings.TrimSpace(e.RemoteFileID)
			if fid != "" {
				activeByFileID[fid] = append(activeByFileID[fid], e)
			}
		}
		return activeByFileID, nil
	}

	matched := make([]Pan115LifeMatchedEvent, 0)
	for _, ev := range events {
		if ev.IsDirectory && (ev.ActionKind == Pan115LifeActionRename || ev.ActionKind == Pan115LifeActionMove || ev.ActionKind == Pan115LifeActionDelete) {
			c.InvalidateAncestorCache(ev.FileID)
		}
		if ev.ActionKind == Pan115LifeActionIgnore {
			continue
		}

		// 红线 5：删除事件缺少精确 file_id 一律跳过，严禁按名字或前缀猜测误删
		if ev.ActionKind == Pan115LifeActionDelete && strings.TrimSpace(ev.FileID) == "" {
			continue
		}

		var ancestors []Pan115LifeDirectoryAncestor
		if ev.ParentID != "" {
			fetched, err := c.resolveAncestors(ctx, ev.ParentID, deps.AncestorFetcher)
			if err != nil {
				return nil, err
			}
			ancestors = fetched
		}
		if hasIgnoredLifeAncestor(ancestors, ev.FileName) {
			continue
		}

		var hitMappings []Pan115LifeStrmMapping
		var hitScans []Pan115LifeScanMatch
		hitAcq := false
		if len(ancestors) > 0 {
			for _, m := range strmMappings {
				if matchStrmMappingByAncestors(ancestors, ev, m) {
					hitMappings = append(hitMappings, m)
				}
			}
			hitScans = matchScanConfigsByAncestors(ancestors, ev, scanConfigs)
			if ev.IsDirectory && acqTargets[ev.FileID] {
				hitAcq = true
			} else {
				for _, a := range ancestors {
					if acqTargets[a.CID] {
						hitAcq = true
						break
					}
				}
			}
		}

		firstPathHit := len(hitMappings) > 0 || len(hitScans) > 0 || hitAcq
		hitLedger := false
		var ledgerEntries []Pan115LifeStrmEntry
		var scanLedgerRow *Pan115LifeScanLedgerRow

		if !firstPathHit && ev.FileID != "" &&
			(ev.ActionKind == Pan115LifeActionMove || ev.ActionKind == Pan115LifeActionRename || ev.ActionKind == Pan115LifeActionDelete) {
			byFile, err := loadActiveByFileID()
			if err != nil {
				return nil, err
			}
			if entries := byFile[ev.FileID]; len(entries) > 0 {
				hitLedger = true
				ledgerEntries = entries
			}
			if deps.FindScanFileByID != nil {
				row, err := deps.FindScanFileByID(ctx, ev.FileID)
				if err != nil {
					return nil, err
				}
				if row != nil {
					hitLedger = true
					scanLedgerRow = row
				}
			}
		} else if firstPathHit && ev.IsDirectory &&
			(ev.ActionKind == Pan115LifeActionMove || ev.ActionKind == Pan115LifeActionRename) &&
			deps.FindScanFileByID != nil && ev.FileID != "" {
			row, err := deps.FindScanFileByID(ctx, ev.FileID)
			if err == nil && row != nil {
				scanLedgerRow = row
			}
		}

		if !firstPathHit && !hitLedger {
			continue
		}

		matched = append(matched, Pan115LifeMatchedEvent{
			Event:                    ev,
			Ancestors:                ancestors,
			MatchedStrmMappings:      hitMappings,
			MatchedScanConfigs:       hitScans,
			MatchedAcquisitionTarget: hitAcq,
			MatchedByExistingLedger:  hitLedger,
			MatchedLedgerEntries:     ledgerEntries,
			MatchedScanLedgerRow:     scanLedgerRow,
		})
	}

	return matched, nil
}

// EnqueuePollResult 接管一次 PullEvents 结果：
// - 基线锚定模式直接推进水位；
// - 无匹配事件但仍有未决桶或正在冲刷中的桶（flushingKeys）时，严禁提前推进持久化游标；
// - 命中事件进入防抖桶时只更新内存高水位，等待 Flush 成功后才持久化游标。
func (c *Pan115LifeSyncCoordinator) EnqueuePollResult(
	ctx context.Context,
	deps Pan115LifeSyncDeps,
	pullResult *Pan115LifePullResult,
	cursorStore Pan115LifeCursorStore,
	debounceSeconds int,
	scopeKey string,
) (int, error) {
	if pullResult == nil {
		return 0, nil
	}
	now := time.Now().UTC()
	if deps.Now != nil {
		now = deps.Now().UTC()
	}

	if pullResult.BaselineOnly {
		_, err := cursorStore.RecordPullSuccess(ctx, deps.AccountID, deps.ConnectedStorageID, Pan115LifePullSuccessInput{
			LastEventID:   pullResult.LatestEventID,
			LastEventTime: pullResult.LatestEventTime,
			EventCount:    0,
			AdvanceCursor: true,
			Now:           now,
		})
		return 0, err
	}

	matched, err := c.ResolveAndFilterEvents(ctx, pullResult.Events, deps)
	if err != nil {
		return 0, err
	}

	asKey := acctStorageKey(deps.AccountID, deps.ConnectedStorageID)
	if len(matched) == 0 {
		hasNewWater := strings.TrimSpace(pullResult.LatestEventID) != "" || pullResult.LatestEventTime > 0

		c.mu.Lock()
		hasPending := c.hasAnyPendingBucketLocked(deps.AccountID, deps.ConnectedStorageID, "")
		if hasPending && hasNewWater {
			cur := c.pendingHighWater[asKey]
			nextID, nextTime := mergeMonotonicCursor(cur.LastEventID, cur.LastEventTime, pullResult.LatestEventID, pullResult.LatestEventTime)
			c.pendingHighWater[asKey] = Pan115LifeHighWater{LastEventID: nextID, LastEventTime: nextTime}
			for _, b := range c.buckets {
				if b.accountID == deps.AccountID && b.connectedStorage == deps.ConnectedStorageID {
					bid, btime := mergeMonotonicCursor(b.batchHighWater.LastEventID, b.batchHighWater.LastEventTime, pullResult.LatestEventID, pullResult.LatestEventTime)
					b.batchHighWater = Pan115LifeHighWater{LastEventID: bid, LastEventTime: btime}
				}
			}
		}
		c.mu.Unlock()

		// 关键：存在在途冲刷（flushingKeys）或待冲刷桶时，严禁提前推进游标
		advance := hasNewWater && !hasPending
		_, err := cursorStore.RecordPullSuccess(ctx, deps.AccountID, deps.ConnectedStorageID, Pan115LifePullSuccessInput{
			LastEventID:   pullResult.LatestEventID,
			LastEventTime: pullResult.LatestEventTime,
			EventCount:    0,
			AdvanceCursor: advance,
			Now:           now,
		})
		return 0, err
	}

	if strings.TrimSpace(scopeKey) == "" {
		scopeKey = "default"
	}
	bKey := bucketKey(deps.AccountID, deps.ConnectedStorageID, scopeKey)
	debounceDur := time.Duration(ClampPan115LifeDebounceSeconds(debounceSeconds)) * time.Second
	maxWaitDur := debounceDur * 3
	if maxWaitDur < 30*time.Second {
		maxWaitDur = 30 * time.Second
	}
	if maxWaitDur > 180*time.Second {
		maxWaitDur = 180 * time.Second
	}

	batchMax := matched[len(matched)-1].Event
	candID := strings.TrimSpace(pullResult.LatestEventID)
	if candID == "" {
		candID = batchMax.ID
	}
	candTime := pullResult.LatestEventTime
	if candTime <= 0 {
		candTime = batchMax.UpdateTime
	}

	c.mu.Lock()
	b, ok := c.buckets[bKey]
	if !ok {
		due := now.Add(debounceDur)
		hardDue := now.Add(maxWaitDur)
		if hardDue.Before(due) {
			due = hardDue
		}
		b = &pan115LifeDebounceBucket{
			key:              bKey,
			accountID:        deps.AccountID,
			connectedStorage: deps.ConnectedStorageID,
			scopeKey:         scopeKey,
			deps:             deps,
			cursorStore:      cursorStore,
			firstQueuedAt:    now,
			dueAt:            due,
			eventsByKey:      make(map[string]Pan115LifeMatchedEvent),
		}
		c.buckets[bKey] = b
	} else {
		b.deps = deps
		b.cursorStore = cursorStore
		due := now.Add(debounceDur)
		hardDue := b.firstQueuedAt.Add(maxWaitDur)
		if hardDue.Before(due) {
			due = hardDue
		}
		b.dueAt = due
	}

	for _, item := range matched {
		dedupKey := item.Event.FileID
		if dedupKey == "" {
			dedupKey = "ev:" + item.Event.ID
		}
		if prev, exists := b.eventsByKey[dedupKey]; exists {
			b.eventsByKey[dedupKey] = mergeMatchedLifeEvent(prev, item)
		} else {
			b.orderedKeys = append(b.orderedKeys, dedupKey)
			b.eventsByKey[dedupKey] = item
		}
	}

	bid, btime := mergeMonotonicCursor(b.batchHighWater.LastEventID, b.batchHighWater.LastEventTime, candID, candTime)
	b.batchHighWater = Pan115LifeHighWater{LastEventID: bid, LastEventTime: btime}
	cur := c.pendingHighWater[asKey]
	pid, ptime := mergeMonotonicCursor(cur.LastEventID, cur.LastEventTime, candID, candTime)
	c.pendingHighWater[asKey] = Pan115LifeHighWater{LastEventID: pid, LastEventTime: ptime}
	c.mu.Unlock()

	_, err = cursorStore.RecordPullSuccess(ctx, deps.AccountID, deps.ConnectedStorageID, Pan115LifePullSuccessInput{
		LastEventID:   candID,
		LastEventTime: candTime,
		EventCount:    len(matched),
		AdvanceCursor: false,
		Now:           now,
	})
	return len(matched), err
}

// FlushDueBatches 冲刷所有已到期防抖桶。
func (c *Pan115LifeSyncCoordinator) FlushDueBatches(ctx context.Context, now time.Time) ([]Pan115LifeFlushResult, error) {
	ref := resolveEffectiveNow(now)
	c.mu.Lock()
	due := make([]*pan115LifeDebounceBucket, 0)
	for _, b := range c.buckets {
		if !b.dueAt.After(ref) && !c.flushingKeys[b.key] {
			due = append(due, b)
		}
	}
	c.mu.Unlock()

	var results []Pan115LifeFlushResult
	var firstErr error
	for _, b := range due {
		res, err := c.flushBucket(ctx, b, ref)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if res != nil {
			results = append(results, *res)
		}
	}
	return results, firstErr
}

// FlushAll 立即冲刷全部待处理防抖桶。
func (c *Pan115LifeSyncCoordinator) FlushAll(ctx context.Context, now time.Time) ([]Pan115LifeFlushResult, error) {
	ref := resolveEffectiveNow(now)
	c.mu.Lock()
	all := make([]*pan115LifeDebounceBucket, 0, len(c.buckets))
	for _, b := range c.buckets {
		if !c.flushingKeys[b.key] {
			all = append(all, b)
		}
	}
	c.mu.Unlock()

	var results []Pan115LifeFlushResult
	var firstErr error
	for _, b := range all {
		res, err := c.flushBucket(ctx, b, ref)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if res != nil {
			results = append(results, *res)
		}
	}
	return results, firstErr
}

func (c *Pan115LifeSyncCoordinator) flushBucket(ctx context.Context, b *pan115LifeDebounceBucket, ref time.Time) (*Pan115LifeFlushResult, error) {
	c.mu.Lock()
	if c.flushingKeys[b.key] {
		c.mu.Unlock()
		return nil, nil
	}
	c.flushingKeys[b.key] = true
	if c.buckets[b.key] == b {
		delete(c.buckets, b.key)
	}
	events := make([]Pan115LifeMatchedEvent, 0, len(b.orderedKeys))
	for _, k := range b.orderedKeys {
		if item, ok := b.eventsByKey[k]; ok {
			events = append(events, item)
		}
	}
	hw := b.batchHighWater
	c.mu.Unlock()

	defer func() {
		c.mu.Lock()
		delete(c.flushingKeys, b.key)
		c.mu.Unlock()
	}()

	outcome, err := FlushLifeSyncBatch(ctx, events, b.deps)
	if err != nil {
		// 冲刷失败回滚事件到桶内，严禁推进游标
		c.mu.Lock()
		existing, exists := c.buckets[b.key]
		if !exists {
			c.buckets[b.key] = b
		} else {
			prepended := make([]string, 0, len(b.orderedKeys))
			for _, k := range b.orderedKeys {
				oldEv, hasOld := b.eventsByKey[k]
				if !hasOld {
					continue
				}
				if curEv, dup := existing.eventsByKey[k]; dup {
					existing.eventsByKey[k] = mergeMatchedLifeEvent(oldEv, curEv)
				} else {
					existing.eventsByKey[k] = oldEv
					prepended = append(prepended, k)
				}
			}
			existing.orderedKeys = append(prepended, existing.orderedKeys...)
			if b.firstQueuedAt.Before(existing.firstQueuedAt) {
				existing.firstQueuedAt = b.firstQueuedAt
			}
			nid, ntime := mergeMonotonicCursor(existing.batchHighWater.LastEventID, existing.batchHighWater.LastEventTime, hw.LastEventID, hw.LastEventTime)
			existing.batchHighWater = Pan115LifeHighWater{LastEventID: nid, LastEventTime: ntime}
		}
		c.mu.Unlock()
		return nil, err
	}

	asKey := acctStorageKey(b.accountID, b.connectedStorage)
	c.mu.Lock()
	remaining := c.hasAnyPendingBucketLocked(b.accountID, b.connectedStorage, b.key)
	var finalHW Pan115LifeHighWater
	if !remaining {
		pending := c.pendingHighWater[asKey]
		finalHW.LastEventID, finalHW.LastEventTime = mergeMonotonicCursor(pending.LastEventID, pending.LastEventTime, hw.LastEventID, hw.LastEventTime)
	}
	c.mu.Unlock()

	cursorAdvanced := false
	if !remaining && (finalHW.LastEventID != "" || finalHW.LastEventTime > 0) {
		_, err := b.cursorStore.RecordPullSuccess(ctx, b.accountID, b.connectedStorage, Pan115LifePullSuccessInput{
			LastEventID:   finalHW.LastEventID,
			LastEventTime: finalHW.LastEventTime,
			EventCount:    outcome.ProcessedEvents,
			AdvanceCursor: true,
			Now:           ref,
		})
		if err != nil {
			return nil, err
		}
		c.mu.Lock()
		// 若写入期间未出现新待决桶，则清理内存高水位
		if !c.hasAnyPendingBucketLocked(b.accountID, b.connectedStorage, b.key) {
			delete(c.pendingHighWater, asKey)
		}
		c.mu.Unlock()
		cursorAdvanced = true
	}

	return &Pan115LifeFlushResult{
		AccountID:          b.accountID,
		ConnectedStorageID: b.connectedStorage,
		ScopeKey:           b.scopeKey,
		FlushedEvents:      len(events),
		CursorAdvanced:     cursorAdvanced,
		HighWaterID:        hw.LastEventID,
		HighWaterTime:      hw.LastEventTime,
		Outcome:            outcome,
	}, nil
}

// PollOnce 执行单轮端到端拉取编排（含熔断冷却跳过、405/429 阶梯退避、errno 990001 停拉）。
func (c *Pan115LifeSyncCoordinator) PollOnce(
	ctx context.Context,
	client *Pan115LifeClient,
	cursorStore Pan115LifeCursorStore,
	deps Pan115LifeSyncDeps,
	scopeKey string,
) (*Pan115LifePullResult, int, error) {
	now := time.Now().UTC()
	if deps.Now != nil {
		now = deps.Now().UTC()
	}

	cur, err := cursorStore.GetCursor(ctx, deps.AccountID, deps.ConnectedStorageID)
	if err != nil {
		return nil, 0, err
	}
	if cur == nil {
		// 默认 enabled=false，未显式开启时绝不主动轮询
		return nil, 0, nil
	}
	if !cur.Enabled || cur.CircuitState == Pan115LifeCircuitPaused || cur.CircuitState == Pan115LifeCircuitAuthFailed {
		return nil, 0, nil
	}
	if cur.CircuitState == Pan115LifeCircuitCooldown && cur.CooldownUntil != nil && now.Before(*cur.CooldownUntil) {
		return nil, 0, nil
	}

	pullRes, err := client.PullEvents(ctx, Pan115LifePullInput{
		LastEventID:   cur.LastEventID,
		LastEventTime: cur.LastEventTime,
	})
	if err != nil {
		var authErr *Pan115AuthError
		if errors.As(err, &authErr) {
			_, _ = cursorStore.RecordAuthFailure(ctx, deps.AccountID, deps.ConnectedStorageID, Pan115LifeFailureInput{
				ErrorMessage: authErr.Error(),
				ErrorCode:    strconv.Itoa(authErr.Errno),
				Now:          now,
			})
			return nil, 0, err
		}
		var rlErr *Pan115LifeRateLimitError
		if errors.As(err, &rlErr) {
			_, _ = cursorStore.RecordRateLimitFailure(ctx, deps.AccountID, deps.ConnectedStorageID, Pan115LifeFailureInput{
				ErrorMessage: rlErr.Error(),
				ErrorCode:    rlErr.Code,
				Now:          now,
			})
			return nil, 0, err
		}
		return nil, 0, err
	}

	enqueued, err := c.EnqueuePollResult(ctx, deps, pullRes, cursorStore, cur.DebounceSeconds, scopeKey)
	if err != nil {
		return pullRes, 0, err
	}
	return pullRes, enqueued, nil
}

// FlushLifeSyncBatch 执行单批已匹配 115 生活事件的三端增量联动。
// 严格遵守红线 5：缺精确 file_id 的删除跳过；目录移改仅在 BFS 遍历完整无报错、无截断时才生成残余清理候选；
// 全部清理候选统一交由 deps.CleanupGate（STRM 三层防误删闸门）审核执行。
func FlushLifeSyncBatch(
	ctx context.Context,
	matchedEvents []Pan115LifeMatchedEvent,
	deps Pan115LifeSyncDeps,
) (Pan115LifeBatchOutcome, error) {
	outcome := Pan115LifeBatchOutcome{
		ProcessedEvents: len(matchedEvents),
	}
	if len(matchedEvents) == 0 {
		return outcome, nil
	}

	touchedMappings := make(map[string]bool)
	affectedEmby := make(map[string]bool)
	activeByFileID := make(map[string][]Pan115LifeStrmEntry)
	activeByMappingID := make(map[string][]Pan115LifeStrmEntry)
	newlyAddedByMapping := make(map[string]map[string]bool)

	if deps.ListActiveEntries != nil {
		entries, err := deps.ListActiveEntries(ctx, deps.AccountID)
		if err != nil {
			return outcome, err
		}
		for _, e := range entries {
			if e.ConnectedStorageID != deps.ConnectedStorageID {
				continue
			}
			if fid := strings.TrimSpace(e.RemoteFileID); fid != "" {
				activeByFileID[fid] = append(activeByFileID[fid], e)
			}
			activeByMappingID[e.MappingID] = append(activeByMappingID[e.MappingID], e)
		}
	}

	dirCache := make(map[string]*Pan115LifeDirListing)
	listDirCached := func(openlistDir string) (*Pan115LifeDirListing, error) {
		norm := normalizeLifePath(openlistDir)
		if cached, ok := dirCache[norm]; ok {
			return cached, nil
		}
		if deps.ListOpenlistDir == nil {
			return nil, fmt.Errorf("未配置目录列举回调")
		}
		res, err := deps.ListOpenlistDir(ctx, norm)
		if err != nil {
			return nil, err
		}
		dirCache[norm] = res
		return res, nil
	}

	pendingCloudDeletions := make(map[string]Pan115LifeStrmEntry)
	pendingLocalStales := make(map[string]Pan115LifeStrmEntry)

	recordSynced := func(mappingID string, res Pan115LifeSyncResult) {
		switch res.Outcome {
		case "written":
			outcome.StrmWrittenCount++
			touchedMappings[mappingID] = true
		case "unchanged":
			outcome.StrmUnchangedCount++
		}
		if res.LocalStrmPath != "" {
			set := newlyAddedByMapping[mappingID]
			if set == nil {
				set = make(map[string]bool)
				newlyAddedByMapping[mappingID] = set
			}
			set[strings.ToLower(res.LocalStrmPath)] = true
		}
		if res.EmbyPath != "" {
			affectedEmby[res.EmbyPath] = true
		}
	}

	pendingScans := make(map[string]struct {
		cfg      Pan115LifeScanConfig
		dirID    string
		dirName  string
		anchorID string
	})

	for _, matched := range matchedEvents {
		ev := matched.Event
		if ev.ActionKind == Pan115LifeActionDelete {
			// 红线 5：缺少精确 file_id 一律跳过
			if strings.TrimSpace(ev.FileID) == "" {
				continue
			}
			for _, e := range matched.MatchedLedgerEntries {
				pendingCloudDeletions[e.ID] = e
			}
			for _, e := range activeByFileID[ev.FileID] {
				pendingCloudDeletions[e.ID] = e
			}
			if ev.IsDirectory {
				if len(matched.Ancestors) > 0 {
					for _, m := range matched.MatchedStrmMappings {
						derived, ok := DeriveOpenlistPathsFor115Event(matched.Ancestors, ev.FileName, m)
						if !ok {
							continue
						}
						normDerivedOpen := normalizeLifePath(derived.OpenlistPath)
						normDerivedRemote := normalizeLifePath(derived.RemotePath)
						if normDerivedOpen == "/" || normDerivedRemote == "/" {
							continue
						}
						openPrefix := normDerivedOpen + "/"
						remotePrefix := normDerivedRemote + "/"
						for _, e := range activeByMappingID[m.ID] {
							eOpen := normalizeLifePath(e.OpenlistPath)
							eRemote := normalizeLifePath(e.RemotePath)
							if eOpen == normDerivedOpen ||
								strings.HasPrefix(eOpen, openPrefix) ||
								eRemote == normDerivedRemote ||
								strings.HasPrefix(eRemote, remotePrefix) {
								pendingCloudDeletions[e.ID] = e
							}
						}
					}
				}
				if matched.MatchedScanLedgerRow != nil && strings.TrimSpace(matched.MatchedScanLedgerRow.Path) != "" {
					scanPath := normalizeLifePath(matched.MatchedScanLedgerRow.Path)
					if scanPath != "/" {
						scanPrefix := scanPath + "/"
						for _, entries := range activeByMappingID {
							for _, e := range entries {
								eRemote := normalizeLifePath(e.RemotePath)
								if eRemote == scanPath || strings.HasPrefix(eRemote, scanPrefix) {
									pendingCloudDeletions[e.ID] = e
								}
							}
						}
					}
				}
			}
		} else if !ev.IsDirectory {
			if len(matched.MatchedStrmMappings) > 0 && len(matched.Ancestors) > 0 && isLifeVideoFile(ev.FileName) {
				for _, m := range matched.MatchedStrmMappings {
					derived, ok := DeriveOpenlistPathsFor115Event(matched.Ancestors, ev.FileName, m)
					if !ok || deps.SyncVideoItem == nil {
						continue
					}
					res, err := deps.SyncVideoItem(ctx, m, derived.OpenlistPath, derived.RemotePath, ev.FileID, ev.FileName, ev.FileSizeBytes)
					if err != nil {
						return outcome, err
					}
					recordSynced(m.ID, res)
					if ev.ActionKind == Pan115LifeActionMove || ev.ActionKind == Pan115LifeActionRename {
						for _, oldEntry := range activeByFileID[ev.FileID] {
							if res.LocalStrmPath != "" && !strings.EqualFold(oldEntry.LocalStrmPath, res.LocalStrmPath) {
								pendingLocalStales[oldEntry.ID] = oldEntry
							}
						}
					}
				}
			} else if matched.MatchedByExistingLedger && (ev.ActionKind == Pan115LifeActionMove || ev.ActionKind == Pan115LifeActionRename) {
				for _, e := range matched.MatchedLedgerEntries {
					pendingCloudDeletions[e.ID] = e
				}
			}
		} else {
			// 目录级 create / move / rename：有限 BFS 遍历，仅完整无报错无截断时生成残余清理候选
			if len(matched.MatchedStrmMappings) > 0 && len(matched.Ancestors) > 0 {
				for _, m := range matched.MatchedStrmMappings {
					isSelfRoot := isValidNonRootID(m.RemoteRootID) && ev.FileID == m.RemoteRootID
					var dirPaths Pan115LifeDerivedPaths
					var ok bool
					if isSelfRoot {
						remotePath := ""
						if strings.TrimSpace(m.RemoteRootPath) != "" {
							remotePath = normalizeLifePath(m.RemoteRootPath)
						} else if isSafeLifePathSegment(ev.FileName) {
							remotePath = "/" + strings.TrimSpace(ev.FileName)
						}
						if remotePath != "" && remotePath != "/" {
							dirPaths = Pan115LifeDerivedPaths{
								OpenlistPath:      normalizeLifePath(m.OpenlistPath),
								ParentOpenlistDir: normalizeLifePath(m.OpenlistPath),
								RemotePath:        remotePath,
							}
							ok = true
						}
					} else {
						dirPaths, ok = DeriveOpenlistPathsFor115Event(matched.Ancestors, ev.FileName, m)
					}
					if !ok {
						continue
					}

					mappingBase := normalizeLifePath(m.OpenlistPath)
					if !isWithinLifeBasePath(mappingBase, dirPaths.OpenlistPath) {
						continue
					}

					touchedMappings[m.ID] = true
					syncedOpenPaths := make(map[string]bool)
					syncedLocalLower := make(map[string]bool)

					type bfsNode struct {
						openlistDir string
						remoteDir   string
						depth       int
					}
					queue := []bfsNode{{openlistDir: dirPaths.OpenlistPath, remoteDir: dirPaths.RemotePath, depth: 0}}
					visitedDirs := 0
					syncedVideos := 0
					traversalComplete := true

					for len(queue) > 0 && visitedDirs < DefaultPan115LifeDirMaxDirs && syncedVideos < DefaultPan115LifeDirMaxVideos {
						cur := queue[0]
						queue = queue[1:]
						visitedDirs++

						listing, err := listDirCached(cur.openlistDir)
						if err != nil || listing == nil {
							traversalComplete = false
							continue
						}
						if listing.HasTotal && len(listing.Items) < listing.Total {
							traversalComplete = false
						}

						for _, it := range listing.Items {
							if !isSafeLifePathSegment(it.Name) {
								// OpenList 返回非法或含穿越片段的名称时立即拒绝，并置遍历不完整防止触发清理
								traversalComplete = false
								continue
							}
							safeName := strings.TrimSpace(it.Name)
							if it.IsDir {
								if isIgnoredLifeEntryName(safeName) {
									continue
								}
								childOpen := joinLifePath(cur.openlistDir, safeName)
								if !isWithinLifeBasePath(mappingBase, childOpen) {
									traversalComplete = false
									continue
								}
								if cur.depth < DefaultPan115LifeDirMaxDepth {
									queue = append(queue, bfsNode{
										openlistDir: childOpen,
										remoteDir:   strings.TrimRight(cur.remoteDir, "/") + "/" + safeName,
										depth:       cur.depth + 1,
									})
								} else {
									traversalComplete = false
								}
								continue
							}
							if isIgnoredLifeEntryName(safeName) || !isLifeVideoFile(safeName) {
								continue
							}
							if syncedVideos >= DefaultPan115LifeDirMaxVideos {
								traversalComplete = false
								break
							}
							videoOpen := joinLifePath(cur.openlistDir, safeName)
							if !isWithinLifeBasePath(mappingBase, videoOpen) {
								traversalComplete = false
								continue
							}
							videoRemote := strings.TrimRight(cur.remoteDir, "/") + "/" + safeName
							if deps.SyncVideoItem != nil {
								res, err := deps.SyncVideoItem(ctx, m, videoOpen, videoRemote, "", safeName, it.Size)
								if err != nil {
									return outcome, err
								}
								recordSynced(m.ID, res)
								if res.LocalStrmPath != "" {
									syncedLocalLower[strings.ToLower(res.LocalStrmPath)] = true
								}
							}
							syncedVideos++
							syncedOpenPaths[normalizeLifePath(videoOpen)] = true
						}
					}
					if len(queue) > 0 {
						traversalComplete = false
					}

					if !traversalComplete {
						outcome.IncompleteDirs = append(outcome.IncompleteDirs, dirPaths.OpenlistPath)
					}

					// 红线 5：仅在 BFS 完整无报错、无截断时才生成残余旧条目清理候选
					if traversalComplete && (ev.ActionKind == Pan115LifeActionMove || ev.ActionKind == Pan115LifeActionRename) {
						mappingEntries := activeByMappingID[m.ID]
						newPrefix := normalizeLifePath(dirPaths.OpenlistPath) + "/"
						for _, e := range mappingEntries {
							eOpen := normalizeLifePath(e.OpenlistPath)
							if strings.HasPrefix(eOpen, newPrefix) &&
								!syncedOpenPaths[eOpen] &&
								!syncedLocalLower[strings.ToLower(e.LocalStrmPath)] {
								pendingLocalStales[e.ID] = e
							}
						}

						if matched.MatchedScanLedgerRow != nil && matched.MatchedScanLedgerRow.Path != "" {
							oldScan := normalizeLifePath(matched.MatchedScanLedgerRow.Path)
							newRemote := normalizeLifePath(dirPaths.RemotePath)
							if oldScan != "/" && oldScan != newRemote {
								oldPrefix := oldScan + "/"
								for _, entries := range activeByMappingID {
									for _, e := range entries {
										eRemote := normalizeLifePath(e.RemotePath)
										if (eRemote == oldScan || strings.HasPrefix(eRemote, oldPrefix)) &&
											!syncedLocalLower[strings.ToLower(e.LocalStrmPath)] {
											pendingLocalStales[e.ID] = e
										}
									}
								}
							}
						}

						if ev.ActionKind == Pan115LifeActionRename && !isSelfRoot {
							parentListing, err := listDirCached(dirPaths.ParentOpenlistDir)
							if err == nil && parentListing != nil && (!parentListing.HasTotal || len(parentListing.Items) >= parentListing.Total) {
								existingSubdirs := make(map[string]bool)
								for _, it := range parentListing.Items {
									if it.IsDir && isSafeLifePathSegment(it.Name) {
										existingSubdirs[strings.TrimSpace(it.Name)] = true
									}
								}
								parentNorm := normalizeLifePath(dirPaths.ParentOpenlistDir)
								parentPrefix := parentNorm + "/"
								if parentNorm == "/" {
									parentPrefix = "/"
								}
								for _, e := range mappingEntries {
									eOpen := normalizeLifePath(e.OpenlistPath)
									if !strings.HasPrefix(eOpen, parentPrefix) {
										continue
									}
									rel := strings.TrimPrefix(eOpen, parentPrefix)
									slashIdx := strings.IndexByte(rel, '/')
									if slashIdx <= 0 {
										continue
									}
									firstSeg := rel[:slashIdx]
									if !existingSubdirs[firstSeg] && !syncedLocalLower[strings.ToLower(e.LocalStrmPath)] {
										pendingLocalStales[e.ID] = e
									}
								}
							}
						}
					}
				}
			} else if matched.MatchedByExistingLedger && (ev.ActionKind == Pan115LifeActionMove || ev.ActionKind == Pan115LifeActionRename) {
				for _, e := range matched.MatchedLedgerEntries {
					pendingCloudDeletions[e.ID] = e
				}
			}
		}

		for _, sm := range matched.MatchedScanConfigs {
			dirID := sm.AnchorRootID
			dirName := sm.AnchorRootName
			if ev.ActionKind != Pan115LifeActionDelete {
				if ev.IsDirectory && isValidNonRootID(ev.FileID) {
					dirID = ev.FileID
					if ev.FileName != "" {
						dirName = ev.FileName
					}
				} else if isValidNonRootID(ev.ParentID) {
					dirID = ev.ParentID
					for _, a := range matched.Ancestors {
						if a.CID == ev.ParentID && a.Name != "" {
							dirName = a.Name
							break
						}
					}
				}
			}
			key := sm.Config.ConfigID + "::" + dirID
			pendingScans[key] = struct {
				cfg      Pan115LifeScanConfig
				dirID    string
				dirName  string
				anchorID string
			}{cfg: sm.Config, dirID: dirID, dirName: dirName, anchorID: sm.AnchorRootID}
		}
	}

	// 红线 5：全部清理候选统一交由 STRM 三层防误删闸门审核，严禁绕过闸门直接删文件
	if len(pendingCloudDeletions) > 0 || len(pendingLocalStales) > 0 {
		candidates := make([]Pan115LifeCleanupCandidate, 0, len(pendingCloudDeletions)+len(pendingLocalStales))
		for _, e := range pendingCloudDeletions {
			candidates = append(candidates, Pan115LifeCleanupCandidate{
				Entry:      e,
				NextStatus: "deleted_cloud",
				Reason:     "云端删除或移出监控根目录",
			})
		}
		for id, e := range pendingLocalStales {
			if _, exists := pendingCloudDeletions[id]; exists {
				continue
			}
			candidates = append(candidates, Pan115LifeCleanupCandidate{
				Entry:      e,
				NextStatus: "deleted_local",
				Reason:     "目录移动或重命名后残余旧路径条目",
			})
		}
		sort.Slice(candidates, func(i, j int) bool {
			return candidates[i].Entry.ID < candidates[j].Entry.ID
		})

		outcome.PendingCleanups = candidates

		if deps.CleanupGate != nil {
			activeCount := make(map[string]int, len(activeByMappingID))
			for mid, list := range activeByMappingID {
				activeCount[mid] = len(list)
			}
			newlyCount := make(map[string]int, len(newlyAddedByMapping))
			for mid, newSet := range newlyAddedByMapping {
				existing := make(map[string]bool)
				for _, e := range activeByMappingID[mid] {
					existing[strings.ToLower(e.LocalStrmPath)] = true
				}
				added := 0
				for p := range newSet {
					if !existing[p] {
						added++
					}
				}
				newlyCount[mid] = added
			}
			fuseLimit := deps.DeleteBatchFuse
			if fuseLimit <= 0 {
				fuseLimit = 20
			}
			decision, err := deps.CleanupGate(ctx, Pan115LifeCleanupBatch{
				AccountID:            deps.AccountID,
				ConnectedStorageID:   deps.ConnectedStorageID,
				Candidates:           candidates,
				ActiveCountByMapping: activeCount,
				NewlyAddedByMapping:  newlyCount,
				DeleteBatchFuseCount: fuseLimit,
			})
			if err != nil {
				return outcome, err
			}
			if decision.FuseTripped {
				outcome.FuseTripped = true
				outcome.FuseReason = decision.FuseReason
			} else if decision.Approved {
				outcome.StrmCleanedCount += decision.CleanedCount
				for _, c := range candidates {
					touchedMappings[c.Entry.MappingID] = true
				}
			}
		}
	}

	if deps.QueuePartialScan != nil && len(pendingScans) > 0 {
		for _, ps := range pendingScans {
			taskID, err := deps.QueuePartialScan(ctx, ps.cfg, ps.dirID, ps.dirName, ps.anchorID)
			if err != nil {
				return outcome, err
			}
			if taskID != "" {
				outcome.QueuedScanTaskIDs = append(outcome.QueuedScanTaskIDs, taskID)
			}
		}
	}

	if len(affectedEmby) > 0 {
		paths := make([]string, 0, len(affectedEmby))
		for p := range affectedEmby {
			paths = append(paths, p)
		}
		sort.Strings(paths)
		outcome.AffectedEmbyPaths = paths
		if deps.RefreshMediaServer != nil {
			if err := deps.RefreshMediaServer(ctx, paths); err != nil {
				safe := SanitizePan115LifeErrorMessage(err.Error(), nil, Pan115LifeErrorMaxLength)
				return outcome, fmt.Errorf("媒体服务器精准刷新失败：%s", safe)
			}
		}
	}

	for mid := range touchedMappings {
		outcome.TouchedMappingIDs = append(outcome.TouchedMappingIDs, mid)
	}
	sort.Strings(outcome.TouchedMappingIDs)
	return outcome, nil
}

// isSafeLifePathSegment 统一校验单个目录/文件名段，严防空串、当前/上级目录及分隔符/NUL 注入。
func isSafeLifePathSegment(name string) bool {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || trimmed == "." || trimmed == ".." {
		return false
	}
	return !strings.ContainsAny(trimmed, "/\\\x00")
}

// isWithinLifeBasePath 校验目标路径是否严格位于基准前缀路径之下（含自身），严防跳出映射根目录。
func isWithinLifeBasePath(basePath, candidatePath string) bool {
	normBase := normalizeLifePath(basePath)
	normCand := normalizeLifePath(candidatePath)
	if normBase == "/" {
		return strings.HasPrefix(normCand, "/")
	}
	return normCand == normBase || strings.HasPrefix(normCand, normBase+"/")
}

// DeriveOpenlistPathsFor115Event 根据 115 祖先链推导 OpenList 路径与远端路径，严防路径穿越。
func DeriveOpenlistPathsFor115Event(
	ancestors []Pan115LifeDirectoryAncestor,
	fileName string,
	mapping Pan115LifeStrmMapping,
) (Pan115LifeDerivedPaths, bool) {
	if !isSafeLifePathSegment(fileName) {
		return Pan115LifeDerivedPaths{}, false
	}
	trimmed := strings.TrimSpace(fileName)

	withoutRoot := ancestors
	if len(ancestors) > 0 && ancestors[0].CID == "0" {
		withoutRoot = ancestors[1:]
	}
	for _, a := range withoutRoot {
		if !isSafeLifePathSegment(a.Name) {
			return Pan115LifeDerivedPaths{}, false
		}
	}

	remoteRootID := strings.TrimSpace(mapping.RemoteRootID)
	var subDirs []string
	foundByID := false
	if isValidNonRootID(remoteRootID) {
		for i, a := range ancestors {
			if a.CID == remoteRootID {
				foundByID = true
				for _, seg := range ancestors[i+1:] {
					if !isSafeLifePathSegment(seg.Name) {
						return Pan115LifeDerivedPaths{}, false
					}
					subDirs = append(subDirs, strings.TrimSpace(seg.Name))
				}
				break
			}
		}
	}

	if !foundByID {
		cloudNames := make([]string, 0, len(withoutRoot))
		for _, a := range withoutRoot {
			cloudNames = append(cloudNames, strings.TrimSpace(a.Name))
		}
		cloudDir := "/"
		if len(cloudNames) > 0 {
			cloudDir = "/" + strings.Join(cloudNames, "/")
		}
		rawRootPath := strings.TrimSpace(mapping.RemoteRootPath)
		if rawRootPath == "" {
			return Pan115LifeDerivedPaths{}, false
		}
		normRoot := normalizeLifePath(rawRootPath)
		if normRoot == "/" {
			return Pan115LifeDerivedPaths{}, false
		}
		if cloudDir == normRoot {
			subDirs = nil
		} else if strings.HasPrefix(cloudDir, normRoot+"/") {
			rest := strings.TrimPrefix(cloudDir, normRoot+"/")
			for _, seg := range strings.Split(rest, "/") {
				if seg == "" {
					continue
				}
				if !isSafeLifePathSegment(seg) {
					return Pan115LifeDerivedPaths{}, false
				}
				subDirs = append(subDirs, seg)
			}
		} else {
			return Pan115LifeDerivedPaths{}, false
		}
	}

	parentRemoteSegs := make([]string, 0, len(withoutRoot)+1)
	for _, a := range withoutRoot {
		parentRemoteSegs = append(parentRemoteSegs, strings.TrimSpace(a.Name))
	}
	parentRemoteSegs = append(parentRemoteSegs, trimmed)
	remotePath := "/" + strings.Join(parentRemoteSegs, "/")

	parentOpenlist := joinLifePath(mapping.OpenlistPath, subDirs...)
	openlistPath := joinLifePath(parentOpenlist, trimmed)
	if !isWithinLifeBasePath(mapping.OpenlistPath, parentOpenlist) || !isWithinLifeBasePath(mapping.OpenlistPath, openlistPath) {
		return Pan115LifeDerivedPaths{}, false
	}
	rel := append(append([]string(nil), subDirs...), trimmed)

	return Pan115LifeDerivedPaths{
		OpenlistPath:      openlistPath,
		ParentOpenlistDir: parentOpenlist,
		RemotePath:        remotePath,
		RelativeSegments:  rel,
	}, true
}

func mergeMatchedLifeEvent(prev, next Pan115LifeMatchedEvent) Pan115LifeMatchedEvent {
	mergedLedger := make(map[string]Pan115LifeStrmEntry)
	for _, e := range prev.MatchedLedgerEntries {
		mergedLedger[e.ID] = e
	}
	for _, e := range next.MatchedLedgerEntries {
		mergedLedger[e.ID] = e
	}
	ledgerList := make([]Pan115LifeStrmEntry, 0, len(mergedLedger))
	for _, e := range mergedLedger {
		ledgerList = append(ledgerList, e)
	}

	anc := next.Ancestors
	if len(anc) == 0 {
		anc = prev.Ancestors
	}
	mappings := next.MatchedStrmMappings
	if len(mappings) == 0 {
		mappings = prev.MatchedStrmMappings
	}
	scans := next.MatchedScanConfigs
	if len(scans) == 0 {
		scans = prev.MatchedScanConfigs
	}
	scanRow := prev.MatchedScanLedgerRow
	if scanRow == nil {
		scanRow = next.MatchedScanLedgerRow
	}

	return Pan115LifeMatchedEvent{
		Event:                    next.Event,
		Ancestors:                anc,
		MatchedStrmMappings:      mappings,
		MatchedScanConfigs:       scans,
		MatchedAcquisitionTarget: next.MatchedAcquisitionTarget || prev.MatchedAcquisitionTarget,
		MatchedByExistingLedger:  next.MatchedByExistingLedger || prev.MatchedByExistingLedger,
		MatchedLedgerEntries:     ledgerList,
		MatchedScanLedgerRow:     scanRow,
	}
}

func isValidNonRootID(id string) bool {
	t := strings.TrimSpace(id)
	return t != "" && t != "0"
}

func isWatchedStrmMapping(m Pan115LifeStrmMapping, connectedStorageID string) bool {
	if !m.Enabled || m.ConnectedStorageID != connectedStorageID {
		return false
	}
	if isValidNonRootID(m.RemoteRootID) {
		return true
	}
	rawPath := strings.TrimSpace(m.RemoteRootPath)
	return rawPath != "" && normalizeLifePath(rawPath) != "/"
}

func matchStrmMappingByAncestors(ancestors []Pan115LifeDirectoryAncestor, ev Pan115LifeEventItem, m Pan115LifeStrmMapping) bool {
	rootID := strings.TrimSpace(m.RemoteRootID)
	if isValidNonRootID(rootID) {
		if ev.IsDirectory && ev.FileID == rootID {
			return true
		}
		for _, a := range ancestors {
			if a.CID == rootID {
				return true
			}
		}
	}
	rawRootPath := strings.TrimSpace(m.RemoteRootPath)
	if rawRootPath != "" {
		normRoot := normalizeLifePath(rawRootPath)
		if normRoot != "/" {
			withoutRoot := ancestors
			if len(ancestors) > 0 && ancestors[0].CID == "0" {
				withoutRoot = ancestors[1:]
			}
			names := make([]string, 0, len(withoutRoot))
			for _, a := range withoutRoot {
				if name := strings.TrimSpace(a.Name); name != "" {
					names = append(names, name)
				}
			}
			cloudDir := "/"
			if len(names) > 0 {
				cloudDir = "/" + strings.Join(names, "/")
			}
			if cloudDir == normRoot || strings.HasPrefix(cloudDir, normRoot+"/") {
				return true
			}
			if ev.IsDirectory {
				selfPath := "/" + strings.TrimSpace(ev.FileName)
				if len(names) > 0 {
					selfPath = "/" + strings.Join(append(names, strings.TrimSpace(ev.FileName)), "/")
				}
				if selfPath == normRoot {
					return true
				}
			}
		}
	}
	return false
}

func matchScanConfigsByAncestors(ancestors []Pan115LifeDirectoryAncestor, ev Pan115LifeEventItem, configs []Pan115LifeScanConfig) []Pan115LifeScanMatch {
	ancIDs := make(map[string]bool, len(ancestors))
	for _, a := range ancestors {
		if isValidNonRootID(a.CID) {
			ancIDs[a.CID] = true
		}
	}
	var matches []Pan115LifeScanMatch
	for _, cfg := range configs {
		for _, r := range cfg.SourceRoots {
			if !isValidNonRootID(r.DirectoryID) {
				continue
			}
			hitSelf := ev.IsDirectory && ev.FileID == r.DirectoryID
			if hitSelf || ancIDs[r.DirectoryID] {
				matches = append(matches, Pan115LifeScanMatch{
					Config:         cfg,
					AnchorRootID:   r.DirectoryID,
					AnchorRootName: r.Name,
				})
				break
			}
		}
	}
	return matches
}

func isIgnoredLifeEntryName(name string) bool {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return false
	}
	if strings.HasPrefix(trimmed, ".") || strings.EqualFold(trimmed, "@eaDir") || strings.EqualFold(trimmed, "#recycle") {
		return true
	}
	return pan115LifeStagingDirPattern.MatchString(trimmed)
}

func hasIgnoredLifeAncestor(ancestors []Pan115LifeDirectoryAncestor, fileName string) bool {
	if isIgnoredLifeEntryName(fileName) {
		return true
	}
	for _, seg := range ancestors {
		if seg.CID == "0" {
			continue
		}
		if isIgnoredLifeEntryName(seg.Name) {
			return true
		}
	}
	return false
}

func isLifeVideoFile(name string) bool {
	return pan115LifeVideoExts[strings.ToLower(path.Ext(strings.TrimSpace(name)))]
}

func normalizeLifePath(raw string) string {
	cleaned := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	if cleaned == "" {
		return "/"
	}
	if !strings.HasPrefix(cleaned, "/") {
		cleaned = "/" + cleaned
	}
	p := path.Clean(cleaned)
	if p == "." {
		return "/"
	}
	return p
}

func joinLifePath(base string, segs ...string) string {
	parts := []string{strings.TrimRight(normalizeLifePath(base), "/")}
	for _, s := range segs {
		t := strings.Trim(strings.TrimSpace(s), "/")
		if t != "" {
			parts = append(parts, t)
		}
	}
	joined := strings.Join(parts, "/")
	if joined == "" {
		return "/"
	}
	return normalizeLifePath(joined)
}
