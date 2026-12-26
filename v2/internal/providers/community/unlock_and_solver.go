package community

import (
	"bytes"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pickarm/mediary-scout/v2/internal/providers"
)

// 社区资源源标识常量。
const (
	SourceNullbr     = "nullbr"
	SourceOnlineDocs = "online_docs"
	SourceAnime      = "anime-sources"
	SourceXiaoya     = "xiaoya"
	SourceHDHive     = "hdhive"
	SourceJuying     = "juying"
	SourceDian115    = "dian115"
	SourceHDHaven    = "hdhaven"
	SourcePianku     = "pianku"
	SourceSeedHub    = "seedhub"
	SourceWoniu      = "woniu"
)

// 解锁缓存与死链冷却默认时间常量。
const (
	DefaultPendingLeaseDuration = 60 * time.Second
	DefaultDeadLinkCooldown     = 24 * time.Hour
	DefaultUnlockCacheTTL       = 7 * 24 * time.Hour
	DefaultProviderTimeout      = 20 * time.Second
	DefaultMaxResponseBytes     = 8 * 1024 * 1024
	DefaultUserAgent            = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"
	maxRedirectHops             = 4
)

// 解锁阻断原因码。
const (
	BlockCodeInProgress       = "COMMUNITY_UNLOCK_IN_PROGRESS"
	BlockCodeDeadCooldown     = "COMMUNITY_UNLOCK_DEAD_COOLDOWN"
	BlockCodeDisabled         = "COMMUNITY_UNLOCK_DISABLED"
	BlockCodeItemCapExceeded  = "COMMUNITY_UNLOCK_ITEM_CAP_EXCEEDED"
	BlockCodeTitleCapExceeded = "COMMUNITY_UNLOCK_TITLE_CAP_EXCEEDED"
)

// MediaContext 描述检索请求的 TMDB 与作品上下文。
type MediaContext struct {
	TMDBID        int
	DoubanID      string
	MediaType     string // "movie" | "tv" | "anime"
	Title         string
	OriginalTitle string
	Aliases       []string
	Year          int
	SeasonNumber  int
	Seasons       []int
}

// SearchRequest 封装带作品上下文的统一检索入参。
type SearchRequest struct {
	Keyword       string
	WorkflowRunID string
	Media         *MediaContext
}

// UnlockResult 统一描述社区资源按需解锁/取链结果。
type UnlockResult struct {
	OK         bool   `json:"ok"`
	URL        string `json:"url,omitempty"`
	Password   string `json:"password,omitempty"`
	DriveBrand string `json:"driveBrand,omitempty"`
	ExpiresAt  string `json:"expiresAt,omitempty"`
	DeadLink   bool   `json:"deadLink,omitempty"`
	NotCharged bool   `json:"notCharged,omitempty"`
	Reason     string `json:"reason,omitempty"`
}

// CheckinResult 统一描述社区站点每日签到结果。
type CheckinResult struct {
	Status           string `json:"status"` // "success" | "already_checked_in" | "failed" | "skipped"
	AlreadyCheckedIn bool   `json:"alreadyCheckedIn"`
	RewardSummary    string `json:"rewardSummary,omitempty"`
	PointsDelta      int    `json:"pointsDelta,omitempty"`
	Message          string `json:"message,omitempty"`
	LuckyStatus      string `json:"luckyStatus,omitempty"`
	LuckySummary     string `json:"luckySummary,omitempty"`
}

// SessionState 表示站点可持久化的登录态快照。
type SessionState struct {
	Identity     string    `json:"identity"`
	Token        string    `json:"token,omitempty"`
	CookieHeader string    `json:"cookieHeader,omitempty"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

// SessionStore 抽象社区站点会话持久化回调。
type SessionStore interface {
	Read(ctx context.Context) (*SessionState, error)
	Write(ctx context.Context, state *SessionState) error
}

// MemorySessionStore 是线程安全的内存会话存储实现。
type MemorySessionStore struct {
	mu    sync.RWMutex
	state *SessionState
}

func (m *MemorySessionStore) Read(_ context.Context) (*SessionState, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.state == nil {
		return nil, nil
	}
	cp := *m.state
	return &cp, nil
}

func (m *MemorySessionStore) Write(_ context.Context, state *SessionState) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if state == nil {
		m.state = nil
		return nil
	}
	cp := *state
	m.state = &cp
	return nil
}

func isRehearsalMode() bool {
	return os.Getenv("MEDIA_TRACK_REHEARSAL") == "1"
}

// ============================================================================
// 一、错误脱敏与安全 URL 校验
// ============================================================================

var (
	reBearerSecret = regexp.MustCompile(`(?i)\b(authorization\s*[:=]\s*bearer\s+|bearer\s+)([A-Za-z0-9._~+/=-]{4,})`)
	reKeyValueSec  = regexp.MustCompile(`(?i)((?:^|[?&;\s"'])(?:api_?key|client_?key|client_?secret|x-api-key|x-broker-secret|token|key|cf_clearance|cookie|password|pwd|secret|portal_token|hdh_session|user_check)\s*[=:]\s*)([^&#\s"',;)}\]]+)`)
	reConnURLPass  = regexp.MustCompile(`(?i)((?:postgres(?:ql)?|rediss?)://[^:/\s@]+:)([^@/\s]+)(@)`)
)

// ScrubSecrets 脱敏错误或诊断文本中的显式秘密与常见凭证字段，并截断超长内容。
func ScrubSecrets(raw string, secrets ...string) string {
	out := raw
	cleaned := make([]string, 0, len(secrets))
	for _, s := range secrets {
		t := strings.TrimSpace(s)
		if len(t) >= 3 {
			cleaned = append(cleaned, t)
		}
	}
	// 按长度降序替换，防止短前缀先命中造成尾部残留。
	sort.Slice(cleaned, func(i, j int) bool {
		return len(cleaned[i]) > len(cleaned[j])
	})
	for _, s := range cleaned {
		out = strings.ReplaceAll(out, s, "[已脱敏]")
		if enc := url.QueryEscape(s); enc != s && len(enc) >= 4 {
			out = strings.ReplaceAll(out, enc, "[已脱敏]")
		}
	}
	out = reConnURLPass.ReplaceAllString(out, "${1}***${3}")
	out = reBearerSecret.ReplaceAllString(out, "${1}[已脱敏]")
	out = reKeyValueSec.ReplaceAllString(out, "${1}[已脱敏]")
	out = strings.Join(strings.Fields(out), " ")
	runes := []rune(out)
	if len(runes) > 280 {
		return string(runes[:274]) + "…(已截断)"
	}
	return out
}

type urlValidateOptions struct {
	label            string
	requireOrigin    bool
	allowQuery       bool
	allowNonLoopback bool // 允许内网/容器 HTTP（如 FlareSolverr / 自建 Turnstile 网关）
	disallowLoopback bool // 显式禁止回环地址（默认 false 以保留本地代理与 httptest 兼容）
	officialHTTPS    map[string]bool
}

// SSRFCheckOptions 控制 SSRF 主机校验的可选策略。
type SSRFCheckOptions struct {
	AllowLoopback bool
	AllowPrivate  bool // 允许 RFC1918 私网与 Tailscale/CGNAT（仅限自建 Docker/局域网过盾网关，仍严禁云元数据）
}

var (
	ssrfMetadataHosts = map[string]struct{}{
		"metadata":                  {},
		"metadata.google.internal":  {},
		"metadata.goog":             {},
		"instance-data":             {},
		"instance-data.ec2.internal": {},
		"metadata.azure.com":        {},
		"metadata.nic.internal":     {},
		"metadata.tencentyun.com":   {},
		"metadata.aliyun.com":       {},
		"metadata.packet.net":       {},
	}
	ssrfCGNATPrefix      = netip.MustParsePrefix("100.64.0.0/10")      // 含阿里云元数据 100.100.100.200
	ssrfAliyunMetaPrefix = netip.MustParsePrefix("100.100.100.200/32") // 阿里云实例元数据精确地址（无论 AllowPrivate 均严禁）
	ssrfLookupIP         = defaultSSRFLookupIP
)

func defaultSSRFLookupIP(ctx context.Context, host string) ([]net.IP, error) {
	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, err
	}
	ips := make([]net.IP, 0, len(addrs))
	for _, a := range addrs {
		if a.IP != nil {
			ips = append(ips, a.IP)
		}
	}
	return ips, nil
}

func isLoopbackHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.Trim(strings.TrimSpace(host), "[]"), "."))
	if h == "localhost" || h == "127.0.0.1" || h == "::1" || h == "0:0:0:0:0:0:0:1" {
		return true
	}
	if addr, err := netip.ParseAddr(h); err == nil {
		return !addr.Is4In6() && addr.IsLoopback()
	}
	return false
}

func isMetadataDomain(host string) bool {
	if _, blocked := ssrfMetadataHosts[host]; blocked {
		return true
	}
	if strings.HasSuffix(host, ".metadata.google.internal") ||
		strings.HasSuffix(host, ".metadata.goog") {
		return true
	}
	return false
}

func isForbiddenSSRFAddr(addr netip.Addr, opts SSRFCheckOptions) bool {
	if !addr.IsValid() {
		return true
	}
	// 严禁任何 IPv4-mapped IPv6（::ffff:*）绕过校验。
	if addr.Is4In6() {
		return true
	}
	unmapped := addr.Unmap()
	if unmapped.IsUnspecified() ||
		unmapped.IsLinkLocalUnicast() ||
		unmapped.IsLinkLocalMulticast() ||
		unmapped.IsMulticast() {
		return true
	}
	if unmapped.Is4() && ssrfAliyunMetaPrefix.Contains(unmapped) {
		return true
	}
	if unmapped.IsLoopback() {
		return !opts.AllowLoopback
	}
	if unmapped.IsPrivate() {
		return !opts.AllowPrivate
	}
	if unmapped.Is4() && ssrfCGNATPrefix.Contains(unmapped) {
		return !opts.AllowPrivate
	}
	return false
}

func isForbiddenSSRFIP(ip net.IP, opts SSRFCheckOptions) bool {
	if ip == nil {
		return true
	}
	if ip4 := ip.To4(); ip4 != nil {
		addr, ok := netip.AddrFromSlice(ip4)
		if !ok {
			return true
		}
		return isForbiddenSSRFAddr(addr, opts)
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return true
	}
	return isForbiddenSSRFAddr(addr, opts)
}

func isForbiddenSSRFHost(host string) bool {
	return isForbiddenSSRFHostWithOptions(host, SSRFCheckOptions{AllowLoopback: false})
}

func isForbiddenSSRFHostWithOptions(host string, opts SSRFCheckOptions) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(strings.Trim(host, "[]")), "."))
	if h == "" {
		return true
	}
	if zoneIdx := strings.IndexByte(h, '%'); zoneIdx >= 0 {
		h = h[:zoneIdx]
		if h == "" {
			return true
		}
	}
	if isMetadataDomain(h) {
		return true
	}
	if addr, err := netip.ParseAddr(h); err == nil {
		return isForbiddenSSRFAddr(addr, opts)
	}
	if ip := net.ParseIP(h); ip != nil {
		return isForbiddenSSRFIP(ip, opts)
	}
	if h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return !(opts.AllowLoopback && h == "localhost")
	}
	// 非字面 IP 域名执行 DNS 解析校验：透传完整策略 opts，始终严禁云元数据/链路本地/IPv4-mapped IPv6/未指定地址。
	if ssrfLookupIP != nil {
		lookupCtx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
		ips, err := ssrfLookupIP(lookupCtx, h)
		cancel()
		if err == nil {
			for _, ip := range ips {
				if isForbiddenSSRFIP(ip, opts) {
					return true
				}
			}
		}
	}
	return false
}

func validateServiceURL(raw string, opts urlValidateOptions) (string, error) {
	label := opts.label
	if label == "" {
		label = "服务地址"
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("%s不能为空", label)
	}
	if strings.ContainsAny(trimmed, "\r\n\t\x00 ") {
		return "", fmt.Errorf("%s包含非法空白或控制字符", label)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("%s格式无效，请提供合法的 http:// 或 https:// 地址", label)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("%s仅支持 http:// 或 https:// 协议", label)
	}
	if parsed.User != nil {
		return "", fmt.Errorf("%s禁止包含用户名或密码信息", label)
	}
	if parsed.Fragment != "" {
		return "", fmt.Errorf("%s不允许携带锚点片段", label)
	}
	if !opts.allowQuery && parsed.RawQuery != "" {
		return "", fmt.Errorf("%s不允许携带查询参数", label)
	}
	host := strings.ToLower(strings.TrimSuffix(parsed.Hostname(), "."))
	if isForbiddenSSRFHostWithOptions(host, SSRFCheckOptions{
		AllowLoopback: !opts.disallowLoopback,
		AllowPrivate:  opts.allowNonLoopback,
	}) {
		return "", fmt.Errorf("%s指向受限私网、通配或云元数据地址，已被安全策略拦截", label)
	}
	if opts.requireOrigin && parsed.Path != "" && parsed.Path != "/" {
		return "", fmt.Errorf("%s仅允许填写根源地址，不能包含子路径", label)
	}
	if opts.officialHTTPS != nil && opts.officialHTTPS[host] && scheme != "https" {
		return "", fmt.Errorf("%s使用官方站点时必须启用 https://", label)
	}
	if scheme == "http" && !opts.allowNonLoopback && !isLoopbackHost(host) {
		return "", fmt.Errorf("%s仅允许 localhost、127.0.0.1 或 ::1 使用 http://，其余站点必须使用 https://", label)
	}
	origin := scheme + "://" + parsed.Host
	if parsed.Path == "" || parsed.Path == "/" {
		return origin, nil
	}
	return origin + strings.TrimRight(parsed.Path, "/"), nil
}

// ============================================================================
// 二、解锁预算与防重缓存（CAS 租约锁 + 24h 死链冷却）
// ============================================================================

// UnlockStatus 表示解锁记录状态。
type UnlockStatus string

const (
	UnlockStatusPending  UnlockStatus = "pending"
	UnlockStatusUnlocked UnlockStatus = "unlocked"
	UnlockStatusFailed   UnlockStatus = "failed"
)

// UnlockBudgetConfig 描述社区按需解锁积分预算策略。
type UnlockBudgetConfig struct {
	AutoUnlockEnabled bool `json:"autoUnlockEnabled"`
	MaxCostPerItem    int  `json:"maxCostPerItem"`
	MaxCostPerTitle   int  `json:"maxCostPerTitle"`
}

// DefaultUnlockBudget 返回安全默认预算（默认关闭自动扣分）。
func DefaultUnlockBudget() UnlockBudgetConfig {
	return UnlockBudgetConfig{
		AutoUnlockEnabled: false,
		MaxCostPerItem:    10,
		MaxCostPerTitle:   20,
	}
}

// Normalize 规范化预算数值，防止负值绕过上限。
func (b UnlockBudgetConfig) Normalize() UnlockBudgetConfig {
	if b.MaxCostPerItem < 0 {
		b.MaxCostPerItem = 0
	}
	if b.MaxCostPerTitle < 0 {
		b.MaxCostPerTitle = 0
	}
	return b
}

// DeadLinkKey 生成统一死链冷却键 `community:<source>:<slug>`。
func DeadLinkKey(source, slug string) string {
	return fmt.Sprintf("community:%s:%s", strings.ToLower(strings.TrimSpace(source)), strings.TrimSpace(slug))
}

// BuildCommunityTitleKey 生成作品累计预算账本键。
func BuildCommunityTitleKey(mediaType string, tmdbID int, fallbackTitle string) string {
	if tmdbID > 0 {
		mt := strings.ToLower(strings.TrimSpace(mediaType))
		if mt != "movie" && mt != "tv" && mt != "anime" {
			mt = "unknown"
		}
		return fmt.Sprintf("%s:%d", mt, tmdbID)
	}
	fb := strings.ToLower(strings.TrimSpace(fallbackTitle))
	if fb != "" {
		return "title:" + fb
	}
	return ""
}

// UnlockCacheRecord 表示单条解锁缓存与 CAS 版本状态。
type UnlockCacheRecord struct {
	AccountID    string       `json:"accountId"`
	Source       string       `json:"source"`
	Slug         string       `json:"slug"`
	TMDBID       int          `json:"tmdbId,omitempty"`
	MediaType    string       `json:"mediaType,omitempty"`
	TitleKey     string       `json:"titleKey"`
	UnlockCost   int          `json:"unlockCost"`
	Status       UnlockStatus `json:"status"`
	UnlockedURL  string       `json:"unlockedUrl,omitempty"`
	DriveBrand   string       `json:"driveBrand,omitempty"`
	ErrorMessage string       `json:"errorMessage,omitempty"`
	Version      int64        `json:"version"`
	UnlockedAt   *time.Time   `json:"unlockedAt,omitempty"`
	ExpiresAt    *time.Time   `json:"expiresAt,omitempty"`
	CreatedAt    time.Time    `json:"createdAt"`
	UpdatedAt    time.Time    `json:"updatedAt"`
}

// BeginUnlockInput 描述申请解锁租约的参数。
type BeginUnlockInput struct {
	AccountID  string
	Source     string
	Slug       string
	TMDBID     int
	MediaType  string
	TitleKey   string
	UnlockCost int
	Budget     UnlockBudgetConfig
	Lease      time.Duration
}

// BeginUnlockDecision 描述 CAS 占位后的执行决策。
type BeginUnlockDecision struct {
	Kind          string             `json:"kind"` // "cached" | "in_progress" | "dead_cooldown" | "blocked" | "proceed"
	Code          string             `json:"code,omitempty"`
	Reason        string             `json:"reason,omitempty"`
	URL           string             `json:"url,omitempty"`
	CostCharged   int                `json:"costCharged"`
	SpentForTitle int                `json:"spentForTitle,omitempty"`
	LeaseVersion  int64              `json:"leaseVersion,omitempty"`
	Record        *UnlockCacheRecord `json:"record,omitempty"`
}

type deadLinkEntry struct {
	reason    string
	expiresAt time.Time
}

// UnlockCache 是线程安全的社区解锁预算账本与 CAS 防重缓存。
// 同一账号+作品维度的预算核验与租约占位严格串行化，防止并发重复扣分；
// 死链键按 `community:<source>:<slug>` 冷却 24 小时。
type UnlockCache struct {
	mu               sync.Mutex
	records          map[string]*UnlockCacheRecord
	deadLinks        map[string]deadLinkEntry
	now              func() time.Time
	defaultLease     time.Duration
	defaultDeadTTL   time.Duration
	defaultRecordTTL time.Duration
}

// NewUnlockCache 创建社区解锁缓存与预算账本实例。
func NewUnlockCache(nowFn ...func() time.Time) *UnlockCache {
	fn := time.Now
	if len(nowFn) > 0 && nowFn[0] != nil {
		fn = nowFn[0]
	}
	return &UnlockCache{
		records:          make(map[string]*UnlockCacheRecord),
		deadLinks:        make(map[string]deadLinkEntry),
		now:              fn,
		defaultLease:     DefaultPendingLeaseDuration,
		defaultDeadTTL:   DefaultDeadLinkCooldown,
		defaultRecordTTL: DefaultUnlockCacheTTL,
	}
}

func unlockRecordKey(accountID, source, slug string) string {
	return strings.TrimSpace(accountID) + "::" + strings.ToLower(strings.TrimSpace(source)) + "::" + strings.TrimSpace(slug)
}

func cloneUnlockRecord(r *UnlockCacheRecord) *UnlockCacheRecord {
	if r == nil {
		return nil
	}
	cp := *r
	if r.UnlockedAt != nil {
		t := *r.UnlockedAt
		cp.UnlockedAt = &t
	}
	if r.ExpiresAt != nil {
		t := *r.ExpiresAt
		cp.ExpiresAt = &t
	}
	return &cp
}

// IsDeadLink 检查 `community:<source>:<slug>` 是否处于死链冷却期内。
func (c *UnlockCache) IsDeadLink(source, slug string) (bool, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	key := DeadLinkKey(source, slug)
	entry, ok := c.deadLinks[key]
	if !ok {
		return false, ""
	}
	if !c.now().Before(entry.expiresAt) {
		delete(c.deadLinks, key)
		return false, ""
	}
	return true, entry.reason
}

// MarkDeadLink 手动或自动登记死链冷却（默认 24 小时）。
func (c *UnlockCache) MarkDeadLink(source, slug, reason string, ttl time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if ttl <= 0 {
		ttl = c.defaultDeadTTL
	}
	c.deadLinks[DeadLinkKey(source, slug)] = deadLinkEntry{
		reason:    strings.TrimSpace(reason),
		expiresAt: c.now().Add(ttl),
	}
}

// BeginOrReuseUnlock 原子检查死链冷却、缓存复用、进行中租约与积分预算上限，
// 通过后递增 CAS Version 并写入 pending 租约，确保并发请求只有一个执行真实解锁。
func (c *UnlockCache) BeginOrReuseUnlock(in BeginUnlockInput) BeginUnlockDecision {
	c.mu.Lock()
	defer c.mu.Unlock()

	now := c.now()
	source := strings.ToLower(strings.TrimSpace(in.Source))
	slug := strings.TrimSpace(in.Slug)
	accountID := strings.TrimSpace(in.AccountID)
	titleKey := strings.TrimSpace(in.TitleKey)
	cost := in.UnlockCost
	if cost < 0 {
		cost = 0
	}
	lease := in.Lease
	if lease <= 0 {
		lease = c.defaultLease
	}
	budget := in.Budget.Normalize()

	// 1. 检查 24 小时死链冷却
	dKey := DeadLinkKey(source, slug)
	if dl, ok := c.deadLinks[dKey]; ok {
		if now.Before(dl.expiresAt) {
			reason := dl.reason
			if reason == "" {
				reason = "该资源近期已被判定失效，处于 24 小时冷却期"
			}
			return BeginUnlockDecision{
				Kind:   "dead_cooldown",
				Code:   BlockCodeDeadCooldown,
				Reason: reason,
			}
		}
		delete(c.deadLinks, dKey)
	}

	rKey := unlockRecordKey(accountID, source, slug)
	existing := c.records[rKey]

	// 2. 命中有效已解锁缓存，零积分复用
	if existing != nil && existing.Status == UnlockStatusUnlocked && strings.TrimSpace(existing.UnlockedURL) != "" {
		if existing.ExpiresAt == nil || now.Before(*existing.ExpiresAt) {
			return BeginUnlockDecision{
				Kind:        "cached",
				URL:         existing.UnlockedURL,
				CostCharged: 0,
				Record:      cloneUnlockRecord(existing),
			}
		}
	}

	// 3. 命中活跃 pending 租约，阻止并发重复解锁与双扣积分
	if existing != nil && existing.Status == UnlockStatusPending && now.Sub(existing.UpdatedAt) < lease {
		return BeginUnlockDecision{
			Kind:   "in_progress",
			Code:   BlockCodeInProgress,
			Reason: "该资源正在由其他请求解锁中，已拦截并发重复扣分",
			Record: cloneUnlockRecord(existing),
		}
	}

	// 4. 积分预算门禁核验（仅付费资源受限，免费延迟取链放行）
	if cost > 0 {
		if !budget.AutoUnlockEnabled {
			return BeginUnlockDecision{
				Kind:   "blocked",
				Code:   BlockCodeDisabled,
				Reason: "默认关闭自动积分解锁，未消耗积分",
			}
		}
		if cost > budget.MaxCostPerItem {
			return BeginUnlockDecision{
				Kind:   "blocked",
				Code:   BlockCodeItemCapExceeded,
				Reason: fmt.Sprintf("单次解锁需要 %d 积分，超出单次上限 %d", cost, budget.MaxCostPerItem),
			}
		}
		spentOther := 0
		if titleKey != "" {
			for k, rec := range c.records {
				if k == rKey {
					continue
				}
				if rec.AccountID == accountID && rec.TitleKey == titleKey && rec.UnlockCost > 0 {
					spentOther += rec.UnlockCost
				}
			}
		}
		if spentOther+cost > budget.MaxCostPerTitle {
			return BeginUnlockDecision{
				Kind:          "blocked",
				Code:          BlockCodeTitleCapExceeded,
				Reason:        fmt.Sprintf("本作品已消耗 %d 积分，加上本次 %d 将超出单作品上限 %d", spentOther, cost, budget.MaxCostPerTitle),
				SpentForTitle: spentOther,
			}
		}
	}

	// 5. 原子抢占租约并递增 CAS 版本号
	var nextVer int64 = 1
	createdAt := now
	if existing != nil {
		nextVer = existing.Version + 1
		createdAt = existing.CreatedAt
	}
	next := &UnlockCacheRecord{
		AccountID:  accountID,
		Source:     source,
		Slug:       slug,
		TMDBID:     in.TMDBID,
		MediaType:  in.MediaType,
		TitleKey:   titleKey,
		UnlockCost: cost,
		Status:     UnlockStatusPending,
		Version:    nextVer,
		CreatedAt:  createdAt,
		UpdatedAt:  now,
	}
	c.records[rKey] = next
	return BeginUnlockDecision{
		Kind:         "proceed",
		LeaseVersion: nextVer,
		Record:       cloneUnlockRecord(next),
	}
}

// MarkSucceeded 在 CAS 版本与 pending 状态匹配时原子提交解锁成功结果。
func (c *UnlockCache) MarkSucceeded(accountID, source, slug string, expectedVersion int64, unlockedURL, driveBrand string, actualCost *int, ttl time.Duration) (*UnlockCacheRecord, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	rKey := unlockRecordKey(accountID, source, slug)
	rec, ok := c.records[rKey]
	if !ok || rec.Status != UnlockStatusPending {
		return nil, false
	}
	if expectedVersion > 0 && rec.Version != expectedVersion {
		return nil, false
	}
	now := c.now()
	if ttl <= 0 {
		ttl = c.defaultRecordTTL
	}
	exp := now.Add(ttl)
	rec.Status = UnlockStatusUnlocked
	rec.UnlockedURL = strings.TrimSpace(unlockedURL)
	if driveBrand != "" {
		rec.DriveBrand = driveBrand
	}
	if actualCost != nil {
		if *actualCost < 0 {
			rec.UnlockCost = 0
		} else {
			rec.UnlockCost = *actualCost
		}
	}
	rec.ErrorMessage = ""
	rec.UnlockedAt = &now
	rec.ExpiresAt = &exp
	rec.UpdatedAt = now
	rec.Version++
	// 成功后清除旧死链标记
	delete(c.deadLinks, DeadLinkKey(source, slug))
	return cloneUnlockRecord(rec), true
}

// MarkFailed 在 CAS 版本与 pending 状态匹配时原子提交失败结果；
// resetCost=true 时释放未扣分额度，deadLink=true 时自动写入 24h 死链冷却。
func (c *UnlockCache) MarkFailed(accountID, source, slug string, expectedVersion int64, reason string, resetCost, deadLink bool) (*UnlockCacheRecord, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	rKey := unlockRecordKey(accountID, source, slug)
	rec, ok := c.records[rKey]
	if !ok || rec.Status != UnlockStatusPending {
		return nil, false
	}
	if expectedVersion > 0 && rec.Version != expectedVersion {
		return nil, false
	}
	now := c.now()
	rec.Status = UnlockStatusFailed
	rec.UnlockedURL = ""
	if resetCost {
		rec.UnlockCost = 0
	}
	rec.ErrorMessage = strings.TrimSpace(reason)
	rec.UpdatedAt = now
	rec.Version++
	if deadLink {
		c.deadLinks[DeadLinkKey(source, slug)] = deadLinkEntry{
			reason:    rec.ErrorMessage,
			expiresAt: now.Add(c.defaultDeadTTL),
		}
	}
	return cloneUnlockRecord(rec), true
}

// InvalidateCache 使已有解锁缓存失效（可选同时写入死链冷却）。
func (c *UnlockCache) InvalidateCache(accountID, source, slug, reason string, markDead bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	rKey := unlockRecordKey(accountID, source, slug)
	if rec, ok := c.records[rKey]; ok {
		rec.Status = UnlockStatusFailed
		rec.UnlockedURL = ""
		rec.ErrorMessage = strings.TrimSpace(reason)
		rec.UpdatedAt = c.now()
		rec.Version++
	}
	if markDead {
		c.deadLinks[DeadLinkKey(source, slug)] = deadLinkEntry{
			reason:    strings.TrimSpace(reason),
			expiresAt: c.now().Add(c.defaultDeadTTL),
		}
	}
}

// GetRecord 返回指定记录副本。
func (c *UnlockCache) GetRecord(accountID, source, slug string) (*UnlockCacheRecord, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	rec, ok := c.records[unlockRecordKey(accountID, source, slug)]
	if !ok {
		return nil, false
	}
	return cloneUnlockRecord(rec), true
}

// GetSpentCostForTitle 统计某账号在指定作品下已占用/消耗的积分总数。
func (c *UnlockCache) GetSpentCostForTitle(accountID, titleKey string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	acc := strings.TrimSpace(accountID)
	tk := strings.TrimSpace(titleKey)
	total := 0
	for _, rec := range c.records {
		if rec.AccountID == acc && rec.TitleKey == tk && rec.UnlockCost > 0 {
			total += rec.UnlockCost
		}
	}
	return total
}

// ============================================================================
// 三、波次 6 云端过盾与人机验证网关客户端
// ============================================================================

// TurnstileSolverMode 定义 Turnstile 求解服务模式。
type TurnstileSolverMode string

const (
	TurnstileModeAuto        TurnstileSolverMode = "auto"
	TurnstileModeSyncGateway TurnstileSolverMode = "sync_gateway"
	TurnstileModeCapSolver   TurnstileSolverMode = "capsolver"
	TurnstileModeYesCaptcha  TurnstileSolverMode = "yescaptcha"
	TurnstileModeTwoCaptcha  TurnstileSolverMode = "twocaptcha"
	TurnstileModeManualToken TurnstileSolverMode = "manual_token"
)

// PageSolverMode 定义云端页面过盾服务模式。
type PageSolverMode string

const (
	PageSolverFlareSolverr PageSolverMode = "flaresolverr"
	PageSolverBrowserless  PageSolverMode = "browserless"
	PageSolverCustomHTTP   PageSolverMode = "custom_http"
)

// CloudSolverConfig 描述波次 6 云端过盾与人机验证网关配置。
type CloudSolverConfig struct {
	TurnstileEnabled     bool                `json:"turnstileEnabled"`
	TurnstileMode        TurnstileSolverMode `json:"turnstileMode"`
	TurnstileEndpoint    string              `json:"turnstileEndpoint"`
	TurnstileAPIKey      string              `json:"turnstileApiKey"`
	TurnstileTaskType    string              `json:"turnstileTaskType"`
	ManualTurnstileToken string              `json:"manualTurnstileToken"`
	PageSolverEnabled    bool                `json:"pageSolverEnabled"`
	PageSolverMode       PageSolverMode      `json:"pageSolverMode"`
	PageSolverEndpoint   string              `json:"pageSolverEndpoint"`
	PageSolverAPIKey     string              `json:"pageSolverApiKey"`
	PageSolverProxy      string              `json:"pageSolverProxy"`
	CFClearanceCookie    string              `json:"cfClearanceCookie"`
	CFUserAgent          string              `json:"cfUserAgent"`
	TimeoutSeconds       int                 `json:"timeoutSeconds"`
}

// DefaultCloudSolverConfig 返回默认云端过盾配置。
func DefaultCloudSolverConfig() CloudSolverConfig {
	return CloudSolverConfig{
		TurnstileMode:  TurnstileModeAuto,
		PageSolverMode: PageSolverFlareSolverr,
		TimeoutSeconds: 60,
	}
}

// Normalize 规范化云端过盾配置。
func (cfg CloudSolverConfig) Normalize() CloudSolverConfig {
	out := cfg
	out.TurnstileEndpoint = strings.TrimSpace(out.TurnstileEndpoint)
	out.TurnstileAPIKey = strings.TrimSpace(out.TurnstileAPIKey)
	out.TurnstileTaskType = strings.TrimSpace(out.TurnstileTaskType)
	out.ManualTurnstileToken = strings.TrimSpace(out.ManualTurnstileToken)
	out.PageSolverEndpoint = strings.TrimSpace(out.PageSolverEndpoint)
	out.PageSolverAPIKey = strings.TrimSpace(out.PageSolverAPIKey)
	out.PageSolverProxy = strings.TrimSpace(out.PageSolverProxy)
	out.CFClearanceCookie = strings.TrimSpace(out.CFClearanceCookie)
	out.CFUserAgent = strings.TrimSpace(out.CFUserAgent)
	switch TurnstileSolverMode(strings.ToLower(string(out.TurnstileMode))) {
	case TurnstileModeSyncGateway, TurnstileModeCapSolver, TurnstileModeYesCaptcha, TurnstileModeTwoCaptcha, TurnstileModeManualToken:
		out.TurnstileMode = TurnstileSolverMode(strings.ToLower(string(out.TurnstileMode)))
	default:
		out.TurnstileMode = TurnstileModeAuto
	}
	switch PageSolverMode(strings.ToLower(string(out.PageSolverMode))) {
	case PageSolverBrowserless, PageSolverCustomHTTP:
		out.PageSolverMode = PageSolverMode(strings.ToLower(string(out.PageSolverMode)))
	default:
		out.PageSolverMode = PageSolverFlareSolverr
	}
	if out.TimeoutSeconds < 15 {
		out.TimeoutSeconds = 60
	} else if out.TimeoutSeconds > 120 {
		out.TimeoutSeconds = 120
	}
	return out
}

func defaultTurnstileEndpoint(mode TurnstileSolverMode) string {
	switch mode {
	case TurnstileModeCapSolver:
		return "https://api.capsolver.com"
	case TurnstileModeYesCaptcha:
		return "https://api.yescaptcha.com"
	case TurnstileModeTwoCaptcha:
		return "https://api.2captcha.com"
	default:
		return ""
	}
}

func defaultTurnstileTaskType(mode TurnstileSolverMode) string {
	if mode == TurnstileModeCapSolver {
		return "AntiTurnstileTaskProxyLess"
	}
	return "TurnstileTaskProxyless"
}

// CloudSolverCookie 表示过盾服务返回的 Cookie 条目。
type CloudSolverCookie struct {
	Name   string `json:"name"`
	Value  string `json:"value"`
	Domain string `json:"domain,omitempty"`
}

// CloudPageSolveResult 表示页面过盾渲染结果。
type CloudPageSolveResult struct {
	HTML      string              `json:"html"`
	Cookies   []CloudSolverCookie `json:"cookies"`
	UserAgent string              `json:"userAgent"`
	Status    int                 `json:"status"`
}

// CloudSolverProbeResult 表示云端过盾服务连通性探测结果。
type CloudSolverProbeResult struct {
	OK             bool   `json:"ok"`
	Target         string `json:"target"` // "turnstile" | "page"
	Mode           string `json:"mode"`
	DetectedFlavor string `json:"detectedFlavor,omitempty"`
	Message        string `json:"message"`
}

var (
	cfStrongMarkers = []string{
		"cf-chl-", "challenges.cloudflare.com", "cf-browser-verification",
		"enable javascript and cookies", "<title>just a moment",
		"verify you are human", "checking your browser",
	}
	cfWeakMarkers  = []string{"cdn-cgi/challenge-platform"}
	cfBlockMarkers = []string{"cloudflare", "attention required", "error 1020", "ray id:", "access denied"}
)

// IsCloudflareChallenge 判断 HTTP 响应是否命中 Cloudflare 质询拦截页。
func IsCloudflareChallenge(text string, statusCode int, headers map[string]string) bool {
	norm := make(map[string]string, len(headers))
	for k, v := range headers {
		norm[strings.ToLower(k)] = strings.ToLower(v)
	}
	if norm["cf-mitigated"] == "challenge" {
		return true
	}
	lower := strings.ToLower(text)
	for _, m := range cfStrongMarkers {
		if strings.Contains(lower, m) {
			return true
		}
	}
	trimmed := strings.TrimSpace(lower)
	if strings.Contains(norm["content-type"], "json") || (strings.HasPrefix(trimmed, "{") && strings.HasSuffix(trimmed, "}")) {
		return false
	}
	if statusCode == http.StatusForbidden || statusCode == http.StatusServiceUnavailable {
		for _, m := range cfWeakMarkers {
			if strings.Contains(lower, m) {
				return true
			}
		}
		if strings.Contains(norm["server"], "cloudflare") {
			for _, m := range cfBlockMarkers {
				if strings.Contains(lower, m) {
					return true
				}
			}
		}
	}
	return false
}

// BuildCookieHeaderForHost 按目标域名过滤并拼接 Cookie Header。
func BuildCookieHeaderForHost(cookies []CloudSolverCookie, targetURL string) string {
	host := ""
	if u, err := url.Parse(targetURL); err == nil {
		host = strings.ToLower(u.Hostname())
	}
	parts := make([]string, 0, len(cookies))
	for _, ck := range cookies {
		name := strings.TrimSpace(ck.Name)
		if name == "" {
			continue
		}
		domain := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ck.Domain), "."))
		if domain != "" && host != "" && host != domain && !strings.HasSuffix(host, "."+domain) {
			continue
		}
		parts = append(parts, name+"="+ck.Value)
	}
	return strings.Join(parts, "; ")
}

// CloudSolverClient 是零无头浏览器的纯 HTTP 云端过盾与人机验证网关客户端。
type CloudSolverClient struct {
	Config       CloudSolverConfig
	HTTPClient   *http.Client
	PollInterval time.Duration
	Sleep        func(ctx context.Context, d time.Duration) error

	flavorMu    sync.Mutex
	flavorCache map[string]string
}

// NewCloudSolverClient 创建云端过盾网关客户端。
func NewCloudSolverClient(cfg CloudSolverConfig, httpClient *http.Client) *CloudSolverClient {
	c := cfg.Normalize()
	if httpClient == nil {
		httpClient = &http.Client{Timeout: time.Duration(c.TimeoutSeconds+15) * time.Second}
	}
	return &CloudSolverClient{
		Config:       c,
		HTTPClient:   httpClient,
		PollInterval: 3 * time.Second,
		Sleep:        sleepWithContext,
		flavorCache:  make(map[string]string),
	}
}

func (g *CloudSolverClient) secrets() []string {
	return []string{
		g.Config.TurnstileAPIKey,
		g.Config.ManualTurnstileToken,
		g.Config.PageSolverAPIKey,
		g.Config.PageSolverProxy,
		g.Config.CFClearanceCookie,
	}
}

func (g *CloudSolverClient) sanitize(raw string) string {
	return ScrubSecrets(raw, g.secrets()...)
}

// HasTurnstileSolver 判断是否已可用 Turnstile 求解能力。
func (g *CloudSolverClient) HasTurnstileSolver() bool {
	if g == nil {
		return false
	}
	if g.Config.TurnstileMode == TurnstileModeManualToken {
		return g.Config.ManualTurnstileToken != ""
	}
	if !g.Config.TurnstileEnabled {
		return g.Config.ManualTurnstileToken != ""
	}
	ep := g.Config.TurnstileEndpoint
	if ep == "" {
		ep = defaultTurnstileEndpoint(g.Config.TurnstileMode)
	}
	return ep != "" || g.Config.ManualTurnstileToken != ""
}

// HasPageSolver 判断是否已启用云浏览器 / 页面过盾服务。
func (g *CloudSolverClient) HasPageSolver() bool {
	return g != nil && g.Config.PageSolverEnabled && g.Config.PageSolverEndpoint != ""
}

// GetStaticClearanceHeaders 返回预置的静态 cf_clearance Cookie 与 User-Agent。
func (g *CloudSolverClient) GetStaticClearanceHeaders() (cookie, userAgent string) {
	if g == nil {
		return "", ""
	}
	return g.Config.CFClearanceCookie, g.Config.CFUserAgent
}

func joinEndpointPath(base, suffix string) string {
	clean := strings.TrimRight(base, "/")
	if !strings.HasPrefix(suffix, "/") {
		suffix = "/" + suffix
	}
	if strings.HasSuffix(strings.ToLower(clean), strings.ToLower(suffix)) {
		return clean
	}
	return clean + suffix
}

func (g *CloudSolverClient) doJSON(ctx context.Context, method, targetURL string, headers map[string]string, payload any, timeout time.Duration) (int, []byte, error) {
	reqCtx := ctx
	var cancel context.CancelFunc
	if timeout > 0 {
		reqCtx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	var body io.Reader
	if payload != nil {
		buf, err := json.Marshal(payload)
		if err != nil {
			return 0, nil, fmt.Errorf("序列化云端过盾请求失败: %s", g.sanitize(err.Error()))
		}
		body = bytes.NewReader(buf)
	}
	req, err := http.NewRequestWithContext(reqCtx, method, targetURL, body)
	if err != nil {
		return 0, nil, fmt.Errorf("构造云端过盾请求失败: %s", g.sanitize(err.Error()))
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	baseClient := g.HTTPClient
	if baseClient == nil {
		baseClient = &http.Client{}
	}
	// 浅拷贝客户端并严禁自动重定向，防止 302 跳转到内网/云元数据并泄露 Authorization / X-API-Key。
	noRedirectClient := *baseClient
	noRedirectClient.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}
	resp, err := noRedirectClient.Do(req)
	if err != nil {
		return 0, nil, fmt.Errorf("请求云端过盾服务失败: %s", g.sanitize(err.Error()))
	}
	defer resp.Body.Close()
	if isRedirectStatus(resp.StatusCode) {
		return resp.StatusCode, nil, fmt.Errorf("云端过盾服务拒绝跟随重定向（HTTP %d）", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, DefaultMaxResponseBytes))
	if err != nil {
		return resp.StatusCode, nil, fmt.Errorf("读取云端过盾响应失败: %s", g.sanitize(err.Error()))
	}
	return resp.StatusCode, data, nil
}

func (g *CloudSolverClient) turnstileAuthHeaders() map[string]string {
	h := map[string]string{"Content-Type": "application/json"}
	if g.Config.TurnstileAPIKey != "" {
		h["X-API-Key"] = g.Config.TurnstileAPIKey
		h["Authorization"] = "Bearer " + g.Config.TurnstileAPIKey
	}
	return h
}

// SolveTurnstile 调用外部云端服务铸造一次性 Cloudflare Turnstile 令牌。
func (g *CloudSolverClient) SolveTurnstile(ctx context.Context, pageURL, siteKey, action string) (string, error) {
	if isRehearsalMode() {
		return "", errors.New("演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用云端 Turnstile 人机验证请求")
	}
	pageURL = strings.TrimSpace(pageURL)
	siteKey = strings.TrimSpace(siteKey)
	if pageURL == "" || siteKey == "" {
		return "", errors.New("Turnstile 求解缺少 pageUrl 或 siteKey")
	}
	if g.Config.TurnstileMode == TurnstileModeManualToken {
		if g.Config.ManualTurnstileToken == "" {
			return "", errors.New("已选择手动 Cloudflare 令牌模式，但未填写令牌内容")
		}
		return g.Config.ManualTurnstileToken, nil
	}
	if !g.Config.TurnstileEnabled {
		if g.Config.ManualTurnstileToken != "" {
			return g.Config.ManualTurnstileToken, nil
		}
		return "", errors.New("尚未启用云端人机验证（Turnstile）服务，请在设置中配置")
	}
	rawEp := g.Config.TurnstileEndpoint
	if rawEp == "" {
		rawEp = defaultTurnstileEndpoint(g.Config.TurnstileMode)
	}
	ep, err := validateServiceURL(rawEp, urlValidateOptions{
		label:            "人机验证服务地址",
		allowNonLoopback: true,
		allowQuery:       true,
	})
	if err != nil {
		return "", errors.New(g.sanitize(err.Error()))
	}
	timeout := time.Duration(g.Config.TimeoutSeconds) * time.Second

	switch g.Config.TurnstileMode {
	case TurnstileModeSyncGateway:
		return g.solveTurnstileSync(ctx, ep, pageURL, siteKey, action, timeout)
	case TurnstileModeTwoCaptcha:
		if strings.Contains(strings.ToLower(ep), ".php") {
			return g.solveTurnstileClassic2Captcha(ctx, ep, pageURL, siteKey, timeout)
		}
		return g.solveTurnstileTaskAPI(ctx, ep, pageURL, siteKey, action, timeout)
	case TurnstileModeCapSolver, TurnstileModeYesCaptcha:
		return g.solveTurnstileTaskAPI(ctx, ep, pageURL, siteKey, action, timeout)
	default:
		flavor := g.detectTurnstileFlavor(ctx, ep)
		if flavor == "turnstile_sync" {
			return g.solveTurnstileSync(ctx, ep, pageURL, siteKey, action, timeout)
		}
		return g.solveTurnstileTaskAPI(ctx, ep, pageURL, siteKey, action, timeout)
	}
}

func (g *CloudSolverClient) detectTurnstileFlavor(ctx context.Context, endpoint string) string {
	g.flavorMu.Lock()
	if cached, ok := g.flavorCache[endpoint]; ok {
		g.flavorMu.Unlock()
		return cached
	}
	g.flavorMu.Unlock()

	flavor := "task_api"
	status, body, err := g.doJSON(ctx, http.MethodGet, joinEndpointPath(endpoint, "/health"), g.turnstileAuthHeaders(), nil, 8*time.Second)
	if err == nil && status >= 200 && status < 300 {
		var obj map[string]any
		if json.Unmarshal(body, &obj) == nil {
			if _, hasSolver := obj["solver"]; hasSolver {
				flavor = "turnstile_sync"
			}
		}
	}
	g.flavorMu.Lock()
	g.flavorCache[endpoint] = flavor
	g.flavorMu.Unlock()
	return flavor
}

func (g *CloudSolverClient) solveTurnstileSync(ctx context.Context, endpoint, pageURL, siteKey, action string, timeout time.Duration) (string, error) {
	payload := map[string]any{
		"url":     pageURL,
		"sitekey": siteKey,
		"timeout": int(timeout.Seconds()),
	}
	if strings.TrimSpace(action) != "" {
		payload["action"] = strings.TrimSpace(action)
	}
	status, body, err := g.doJSON(ctx, http.MethodPost, joinEndpointPath(endpoint, "/solve"), g.turnstileAuthHeaders(), payload, timeout+10*time.Second)
	if err != nil {
		return "", err
	}
	var obj map[string]any
	_ = json.Unmarshal(body, &obj)
	token := readStringField(obj, "token")
	if status < 200 || status >= 300 || token == "" {
		detail := readStringField(obj, "message")
		if detail == "" {
			detail = readStringField(obj, "code")
		}
		if detail == "" {
			detail = fmt.Sprintf("HTTP %d", status)
		}
		return "", fmt.Errorf("同步 Turnstile 网关未返回令牌：%s", g.sanitize(detail))
	}
	return token, nil
}

func (g *CloudSolverClient) solveTurnstileTaskAPI(ctx context.Context, endpoint, pageURL, siteKey, action string, timeout time.Duration) (string, error) {
	taskType := g.Config.TurnstileTaskType
	if taskType == "" {
		taskType = defaultTurnstileTaskType(g.Config.TurnstileMode)
	}
	task := map[string]any{
		"type":       taskType,
		"websiteURL": pageURL,
		"websiteKey": siteKey,
	}
	if strings.TrimSpace(action) != "" {
		task["action"] = strings.TrimSpace(action)
	}
	status, body, err := g.doJSON(ctx, http.MethodPost, joinEndpointPath(endpoint, "/createTask"), map[string]string{"Content-Type": "application/json"}, map[string]any{
		"clientKey": g.Config.TurnstileAPIKey,
		"task":      task,
	}, 20*time.Second)
	if err != nil {
		return "", err
	}
	var created map[string]any
	_ = json.Unmarshal(body, &created)
	taskID := readStringField(created, "taskId")
	if taskID == "" {
		taskID = readStringField(created, "task_id")
	}
	if status < 200 || status >= 300 || taskID == "" {
		detail := firstNonEmpty(readStringField(created, "errorDescription"), readStringField(created, "errorCode"), readStringField(created, "message"), fmt.Sprintf("HTTP %d", status))
		return "", fmt.Errorf("创建 Turnstile 验证任务失败：%s", g.sanitize(detail))
	}

	deadline := time.Now().Add(timeout)
	pollURL := joinEndpointPath(endpoint, "/getTaskResult")
	for time.Now().Before(deadline) {
		if err := g.Sleep(ctx, g.PollInterval); err != nil {
			return "", err
		}
		_, pBody, pErr := g.doJSON(ctx, http.MethodPost, pollURL, map[string]string{"Content-Type": "application/json"}, map[string]any{
			"clientKey": g.Config.TurnstileAPIKey,
			"taskId":    taskID,
		}, 15*time.Second)
		if pErr != nil {
			continue
		}
		var res map[string]any
		if json.Unmarshal(pBody, &res) != nil {
			continue
		}
		if errID := readIntField(res, "errorId"); errID != 0 {
			detail := firstNonEmpty(readStringField(res, "errorDescription"), readStringField(res, "errorCode"), "验证任务失败")
			return "", fmt.Errorf("Turnstile 验证任务失败：%s", g.sanitize(detail))
		}
		if strings.EqualFold(readStringField(res, "status"), "ready") {
			token := ""
			switch sol := res["solution"].(type) {
			case map[string]any:
				token = firstNonEmpty(readStringField(sol, "token"), readStringField(sol, "gRecaptchaResponse"))
			case string:
				token = strings.TrimSpace(sol)
			}
			if token == "" {
				return "", errors.New("Turnstile 验证任务已就绪但未返回 token")
			}
			return token, nil
		}
	}
	return "", fmt.Errorf("Turnstile 云端验证超过 %d 秒未完成", int(timeout.Seconds()))
}

func (g *CloudSolverClient) solveTurnstileClassic2Captcha(ctx context.Context, inEndpoint, pageURL, siteKey string, timeout time.Duration) (string, error) {
	inURL, err := url.Parse(inEndpoint)
	if err != nil {
		return "", fmt.Errorf("2Captcha 地址无效：%s", g.sanitize(err.Error()))
	}
	q := inURL.Query()
	q.Set("key", g.Config.TurnstileAPIKey)
	q.Set("method", "turnstile")
	q.Set("sitekey", siteKey)
	q.Set("pageurl", pageURL)
	q.Set("json", "1")
	inURL.RawQuery = q.Encode()

	status, body, err := g.doJSON(ctx, http.MethodGet, inURL.String(), nil, nil, 20*time.Second)
	if err != nil {
		return "", err
	}
	var created map[string]any
	_ = json.Unmarshal(body, &created)
	taskID := readStringField(created, "request")
	if status < 200 || status >= 300 || readIntField(created, "status") != 1 || taskID == "" {
		return "", fmt.Errorf("2Captcha 提交失败：%s", g.sanitize(firstNonEmpty(taskID, fmt.Sprintf("HTTP %d", status))))
	}

	resURLStr := regexp.MustCompile(`(?i)in\.php$`).ReplaceAllString(inEndpoint, "res.php")
	resURL, _ := url.Parse(resURLStr)
	rq := resURL.Query()
	rq.Set("key", g.Config.TurnstileAPIKey)
	rq.Set("action", "get")
	rq.Set("id", taskID)
	rq.Set("json", "1")
	resURL.RawQuery = rq.Encode()

	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if err := g.Sleep(ctx, g.PollInterval); err != nil {
			return "", err
		}
		_, pBody, pErr := g.doJSON(ctx, http.MethodGet, resURL.String(), nil, nil, 15*time.Second)
		if pErr != nil {
			continue
		}
		var res map[string]any
		if json.Unmarshal(pBody, &res) != nil {
			continue
		}
		reqText := readStringField(res, "request")
		if readIntField(res, "status") == 1 && reqText != "" {
			return reqText, nil
		}
		if reqText != "" && reqText != "CAPCHA_NOT_READY" {
			return "", fmt.Errorf("2Captcha 求解失败：%s", g.sanitize(reqText))
		}
	}
	return "", fmt.Errorf("2Captcha 验证超过 %d 秒未完成", int(timeout.Seconds()))
}

// SolvePage 调用外部云浏览器 / 页面过盾服务获取渲染后 HTML 与 Cookie/UA。
func (g *CloudSolverClient) SolvePage(ctx context.Context, targetURL, method string, cookies []CloudSolverCookie, waitForSelector string) (CloudPageSolveResult, error) {
	if isRehearsalMode() {
		return CloudPageSolveResult{}, errors.New("演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用外部云浏览器 / 页面过盾服务请求")
	}
	if !g.HasPageSolver() {
		return CloudPageSolveResult{}, errors.New("尚未启用云浏览器 / 页面过盾服务（FlareSolverr / Byparr / Browserless），请在设置中配置")
	}
	ep, err := validateServiceURL(g.Config.PageSolverEndpoint, urlValidateOptions{
		label:            "页面过盾服务地址",
		allowNonLoopback: true,
		allowQuery:       true,
	})
	if err != nil {
		return CloudPageSolveResult{}, errors.New(g.sanitize(err.Error()))
	}
	timeout := time.Duration(g.Config.TimeoutSeconds) * time.Second
	if method == "" {
		method = http.MethodGet
	}

	switch g.Config.PageSolverMode {
	case PageSolverBrowserless:
		u, _ := url.Parse(joinEndpointPath(ep, "/content"))
		if g.Config.PageSolverAPIKey != "" {
			q := u.Query()
			q.Set("token", g.Config.PageSolverAPIKey)
			u.RawQuery = q.Encode()
		}
		payload := map[string]any{
			"url": targetURL,
			"gotoOptions": map[string]any{
				"waitUntil": "networkidle2",
				"timeout":   int(timeout.Milliseconds()),
			},
		}
		if waitForSelector != "" {
			payload["waitForSelector"] = waitForSelector
		}
		if len(cookies) > 0 {
			cks := make([]map[string]string, 0, len(cookies))
			for _, c := range cookies {
				item := map[string]string{"name": c.Name, "value": c.Value}
				if c.Domain != "" {
					item["domain"] = c.Domain
				} else {
					item["url"] = targetURL
				}
				cks = append(cks, item)
			}
			payload["cookies"] = cks
		}
		headers := map[string]string{"Content-Type": "application/json"}
		if g.Config.PageSolverAPIKey != "" {
			headers["Authorization"] = "Bearer " + g.Config.PageSolverAPIKey
		}
		status, body, err := g.doJSON(ctx, http.MethodPost, u.String(), headers, payload, timeout+15*time.Second)
		if err != nil {
			return CloudPageSolveResult{}, err
		}
		text := string(body)
		if status < 200 || status >= 300 {
			return CloudPageSolveResult{}, fmt.Errorf("Browserless 云浏览器渲染失败（HTTP %d）：%s", status, g.sanitize(text))
		}
		if IsCloudflareChallenge(text, status, nil) {
			return CloudPageSolveResult{}, errors.New("Browserless 返回页面仍包含 Cloudflare 验证质询")
		}
		return CloudPageSolveResult{HTML: text, UserAgent: g.Config.CFUserAgent, Status: status}, nil

	case PageSolverCustomHTTP:
		headers := map[string]string{"Content-Type": "application/json"}
		if g.Config.PageSolverAPIKey != "" {
			headers["X-API-Key"] = g.Config.PageSolverAPIKey
			headers["Authorization"] = "Bearer " + g.Config.PageSolverAPIKey
		}
		payload := map[string]any{
			"url":             targetURL,
			"method":          method,
			"cookies":         cookies,
			"waitForSelector": waitForSelector,
			"timeout":         int(timeout.Seconds()),
		}
		status, body, err := g.doJSON(ctx, http.MethodPost, ep, headers, payload, timeout+15*time.Second)
		if err != nil {
			return CloudPageSolveResult{}, err
		}
		text := string(body)
		if status < 200 || status >= 300 {
			return CloudPageSolveResult{}, fmt.Errorf("自定义云端抓取服务失败（HTTP %d）：%s", status, g.sanitize(text))
		}
		var obj map[string]any
		if json.Unmarshal(body, &obj) == nil {
			pageHTML := firstNonEmpty(readStringField(obj, "html"), readStringField(obj, "response"), readStringField(obj, "content"))
			if IsCloudflareChallenge(pageHTML, http.StatusOK, nil) {
				return CloudPageSolveResult{}, errors.New("自定义抓取服务返回内容仍包含 Cloudflare 质询")
			}
			ua := firstNonEmpty(readStringField(obj, "userAgent"), readStringField(obj, "user_agent"))
			retStatus := readIntField(obj, "status")
			if retStatus == 0 {
				retStatus = status
			}
			return CloudPageSolveResult{
				HTML:      pageHTML,
				Cookies:   decodeSolverCookies(obj["cookies"]),
				UserAgent: ua,
				Status:    retStatus,
			}, nil
		}
		if IsCloudflareChallenge(text, status, nil) {
			return CloudPageSolveResult{}, errors.New("自定义抓取服务返回内容仍包含 Cloudflare 质询")
		}
		return CloudPageSolveResult{HTML: text, Status: status}, nil

	default: // FlareSolverr / Byparr
		cmd := "request.get"
		if strings.EqualFold(method, http.MethodPost) {
			cmd = "request.post"
		}
		payload := map[string]any{
			"cmd":        cmd,
			"url":        targetURL,
			"maxTimeout": int(timeout.Milliseconds()),
		}
		if g.Config.PageSolverProxy != "" {
			payload["proxy"] = map[string]string{"url": g.Config.PageSolverProxy}
		}
		if len(cookies) > 0 {
			payload["cookies"] = cookies
		}
		headers := map[string]string{"Content-Type": "application/json"}
		if g.Config.PageSolverAPIKey != "" {
			headers["X-API-Key"] = g.Config.PageSolverAPIKey
			headers["Authorization"] = "Bearer " + g.Config.PageSolverAPIKey
		}
		status, body, err := g.doJSON(ctx, http.MethodPost, joinEndpointPath(ep, "/v1"), headers, payload, timeout+15*time.Second)
		if err != nil {
			return CloudPageSolveResult{}, err
		}
		var obj map[string]any
		_ = json.Unmarshal(body, &obj)
		sol, _ := obj["solution"].(map[string]any)
		if status < 200 || status >= 300 || !strings.EqualFold(readStringField(obj, "status"), "ok") || sol == nil {
			detail := firstNonEmpty(readStringField(obj, "message"), readStringField(obj, "status"), fmt.Sprintf("HTTP %d", status))
			return CloudPageSolveResult{}, fmt.Errorf("FlareSolverr 过盾失败：%s", g.sanitize(detail))
		}
		pageHTML, _ := sol["response"].(string)
		solStatus := readIntField(sol, "status")
		if solStatus == 0 {
			solStatus = http.StatusOK
		}
		hdrs := make(map[string]string)
		if rawHdrs, ok := sol["headers"].(map[string]any); ok {
			for k, v := range rawHdrs {
				if sv, ok := v.(string); ok {
					hdrs[k] = sv
				}
			}
		}
		if IsCloudflareChallenge(pageHTML, solStatus, hdrs) {
			return CloudPageSolveResult{}, errors.New("FlareSolverr 返回内容仍处于 Cloudflare 验证页")
		}
		return CloudPageSolveResult{
			HTML:      pageHTML,
			Cookies:   decodeSolverCookies(sol["cookies"]),
			UserAgent: readStringField(sol, "userAgent"),
			Status:    solStatus,
		}, nil
	}
}

func decodeSolverCookies(raw any) []CloudSolverCookie {
	arr, ok := raw.([]any)
	if !ok {
		return nil
	}
	out := make([]CloudSolverCookie, 0, len(arr))
	for _, item := range arr {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		name := readStringField(m, "name")
		if name == "" {
			continue
		}
		val := ""
		if m["value"] != nil {
			val = fmt.Sprint(m["value"])
		}
		out = append(out, CloudSolverCookie{
			Name:   name,
			Value:  val,
			Domain: readStringField(m, "domain"),
		})
	}
	return out
}

// TestTurnstileConnectivity 探测人机验证服务连通性（错误消息全脱敏）。
func (g *CloudSolverClient) TestTurnstileConnectivity(ctx context.Context) CloudSolverProbeResult {
	mode := string(g.Config.TurnstileMode)
	if isRehearsalMode() {
		return CloudSolverProbeResult{OK: false, Target: "turnstile", Mode: mode, Message: "演练模式已禁用人机验证服务连通测试"}
	}
	if g.Config.TurnstileMode == TurnstileModeManualToken {
		if g.Config.ManualTurnstileToken != "" {
			return CloudSolverProbeResult{OK: true, Target: "turnstile", Mode: mode, Message: "已配置手动 Cloudflare 令牌（将在验证时直接透传）"}
		}
		return CloudSolverProbeResult{OK: false, Target: "turnstile", Mode: mode, Message: "手动令牌为空，请先填写令牌内容"}
	}
	rawEp := g.Config.TurnstileEndpoint
	if rawEp == "" {
		rawEp = defaultTurnstileEndpoint(g.Config.TurnstileMode)
	}
	if rawEp == "" {
		return CloudSolverProbeResult{OK: false, Target: "turnstile", Mode: mode, Message: "尚未填写人机验证服务地址"}
	}
	ep, err := validateServiceURL(rawEp, urlValidateOptions{label: "人机验证服务地址", allowNonLoopback: true, allowQuery: true})
	if err != nil {
		return CloudSolverProbeResult{OK: false, Target: "turnstile", Mode: mode, Message: g.sanitize(err.Error())}
	}
	if g.Config.TurnstileMode == TurnstileModeCapSolver || g.Config.TurnstileMode == TurnstileModeYesCaptcha || g.Config.TurnstileMode == TurnstileModeTwoCaptcha {
		status, body, err := g.doJSON(ctx, http.MethodPost, joinEndpointPath(ep, "/getBalance"), map[string]string{"Content-Type": "application/json"}, map[string]any{"clientKey": g.Config.TurnstileAPIKey}, 12*time.Second)
		if err != nil {
			return CloudSolverProbeResult{OK: false, Target: "turnstile", Mode: mode, Message: "连接失败：" + g.sanitize(err.Error())}
		}
		var data map[string]any
		_ = json.Unmarshal(body, &data)
		if status < 200 || status >= 300 || readIntField(data, "errorId") != 0 {
			detail := firstNonEmpty(readStringField(data, "errorDescription"), readStringField(data, "errorCode"), fmt.Sprintf("HTTP %d", status))
			return CloudSolverProbeResult{OK: false, Target: "turnstile", Mode: mode, Message: "服务返回错误：" + g.sanitize(detail)}
		}
		msg := "连通正常（任务 API 可达）"
		if bal, ok := data["balance"]; ok && bal != nil {
			msg = fmt.Sprintf("连通正常（余额：%v）", bal)
		}
		return CloudSolverProbeResult{OK: true, Target: "turnstile", Mode: mode, DetectedFlavor: "task_api", Message: msg}
	}

	status, body, err := g.doJSON(ctx, http.MethodGet, joinEndpointPath(ep, "/health"), g.turnstileAuthHeaders(), nil, 10*time.Second)
	if err != nil {
		return CloudSolverProbeResult{OK: false, Target: "turnstile", Mode: mode, Message: "连接失败：" + g.sanitize(err.Error())}
	}
	if status < 200 || status >= 300 {
		return CloudSolverProbeResult{OK: false, Target: "turnstile", Mode: mode, Message: fmt.Sprintf("健康检查失败（HTTP %d）", status)}
	}
	var data map[string]any
	_ = json.Unmarshal(body, &data)
	flavor := "http_reachable"
	msg := "服务地址可达（将在求解时自动协商协议）"
	if _, hasSolver := data["solver"]; hasSolver {
		flavor = "turnstile_sync"
		msg = "连通正常（已识别同步 Turnstile 求解网关）"
	}
	return CloudSolverProbeResult{OK: true, Target: "turnstile", Mode: mode, DetectedFlavor: flavor, Message: msg}
}

// TestPageSolverConnectivity 探测页面过盾服务连通性（错误消息全脱敏）。
func (g *CloudSolverClient) TestPageSolverConnectivity(ctx context.Context) CloudSolverProbeResult {
	mode := string(g.Config.PageSolverMode)
	if isRehearsalMode() {
		return CloudSolverProbeResult{OK: false, Target: "page", Mode: mode, Message: "演练模式已禁用页面过盾服务连通测试"}
	}
	if g.Config.PageSolverEndpoint == "" {
		return CloudSolverProbeResult{OK: false, Target: "page", Mode: mode, Message: "尚未填写云浏览器 / 页面过盾服务地址"}
	}
	ep, err := validateServiceURL(g.Config.PageSolverEndpoint, urlValidateOptions{label: "页面过盾服务地址", allowNonLoopback: true, allowQuery: true})
	if err != nil {
		return CloudSolverProbeResult{OK: false, Target: "page", Mode: mode, Message: g.sanitize(err.Error())}
	}
	probePath := "/"
	switch g.Config.PageSolverMode {
	case PageSolverFlareSolverr:
		probePath = "/health"
	case PageSolverBrowserless:
		probePath = "/pressure"
	}
	u, _ := url.Parse(joinEndpointPath(ep, probePath))
	if g.Config.PageSolverMode == PageSolverBrowserless && g.Config.PageSolverAPIKey != "" {
		q := u.Query()
		q.Set("token", g.Config.PageSolverAPIKey)
		u.RawQuery = q.Encode()
	}
	headers := map[string]string{}
	if g.Config.PageSolverAPIKey != "" {
		headers["Authorization"] = "Bearer " + g.Config.PageSolverAPIKey
		headers["X-API-Key"] = g.Config.PageSolverAPIKey
	}
	status, _, err := g.doJSON(ctx, http.MethodGet, u.String(), headers, nil, 10*time.Second)
	if err != nil {
		return CloudSolverProbeResult{OK: false, Target: "page", Mode: mode, Message: "连接失败：" + g.sanitize(err.Error())}
	}
	if status >= 500 {
		return CloudSolverProbeResult{OK: false, Target: "page", Mode: mode, Message: fmt.Sprintf("服务端异常（HTTP %d）", status)}
	}
	ok := (status >= 200 && status < 300) || (g.Config.PageSolverMode == PageSolverCustomHTTP && status < 500)
	msg := fmt.Sprintf("服务已响应（HTTP %d），请确认鉴权令牌或路径", status)
	if status >= 200 && status < 300 {
		msg = fmt.Sprintf("连通正常（HTTP %d）", status)
	}
	return CloudSolverProbeResult{OK: ok, Target: "page", Mode: mode, Message: msg}
}

// ============================================================================
// 四、声明式共享 HTTP 底座与通用解析工具
// ============================================================================

type httpResponse struct {
	Status     int
	URL        string
	Headers    map[string]string
	SetCookies map[string]string
	Body       []byte
}

func (r *httpResponse) Text() string {
	return string(r.Body)
}

func (r *httpResponse) OK() bool {
	return r.Status >= 200 && r.Status < 300
}

type declarativeHTTP struct {
	client     *http.Client
	timeout    time.Duration
	maxBytes   int64
	noRedirect bool
	secretsFn  func() []string
}

func newDeclarativeHTTP(client *http.Client, timeout time.Duration, noRedirect bool, secretsFn func() []string) *declarativeHTTP {
	if timeout <= 0 {
		timeout = DefaultProviderTimeout
	}
	if client == nil {
		client = &http.Client{Timeout: timeout}
	}
	// 复制 Client 配置并挂载手动重定向策略，不修改调用方传入的 *http.Client。
	cloned := *client
	if noRedirect {
		cloned.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		}
	}
	return &declarativeHTTP{
		client:     &cloned,
		timeout:    timeout,
		maxBytes:   DefaultMaxResponseBytes,
		noRedirect: noRedirect,
		secretsFn:  secretsFn,
	}
}

func (d *declarativeHTTP) redact(msg string) string {
	if d.secretsFn != nil {
		return ScrubSecrets(msg, d.secretsFn()...)
	}
	return ScrubSecrets(msg)
}

func (d *declarativeHTTP) do(ctx context.Context, method, targetURL string, headers map[string]string, body io.Reader, siteLabel string) (*httpResponse, error) {
	if isRehearsalMode() {
		return nil, fmt.Errorf("演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用 %s 外网请求", siteLabel)
	}
	reqCtx := ctx
	var cancel context.CancelFunc
	if d.timeout > 0 {
		reqCtx, cancel = context.WithTimeout(ctx, d.timeout)
		defer cancel()
	}
	req, err := http.NewRequestWithContext(reqCtx, method, targetURL, body)
	if err != nil {
		return nil, fmt.Errorf("构造 %s 请求失败：%s", siteLabel, d.redact(err.Error()))
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := d.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求 %s 失败：%s", siteLabel, d.redact(err.Error()))
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(io.LimitReader(resp.Body, d.maxBytes+1))
	if err != nil {
		return nil, fmt.Errorf("读取 %s 响应失败：%s", siteLabel, d.redact(err.Error()))
	}
	if int64(len(data)) > d.maxBytes {
		return nil, fmt.Errorf("%s 响应体超过上限 %d 字节", siteLabel, d.maxBytes)
	}
	hdrs := make(map[string]string, len(resp.Header))
	for k, vs := range resp.Header {
		if len(vs) > 0 {
			hdrs[strings.ToLower(k)] = vs[0]
		}
	}
	setCookies := parseSetCookieHeaders(resp.Header.Values("Set-Cookie"))
	finalURL := targetURL
	if resp.Request != nil && resp.Request.URL != nil {
		finalURL = resp.Request.URL.String()
	}
	return &httpResponse{
		Status:     resp.StatusCode,
		URL:        finalURL,
		Headers:    hdrs,
		SetCookies: setCookies,
		Body:       data,
	}, nil
}

func isRedirectStatus(status int) bool {
	return status == 301 || status == 302 || status == 303 || status == 307 || status == 308
}

func isSameOrigin(baseURL, location string) bool {
	base, err := url.Parse(baseURL)
	if err != nil {
		return false
	}
	next, err := url.Parse(location)
	if err != nil {
		return false
	}
	resolved := base.ResolveReference(next)
	return strings.EqualFold(base.Scheme, resolved.Scheme) && strings.EqualFold(base.Host, resolved.Host)
}

func parseSetCookieHeaders(lines []string) map[string]string {
	out := make(map[string]string)
	for _, line := range lines {
		first := strings.TrimSpace(strings.SplitN(line, ";", 2)[0])
		eq := strings.IndexByte(first, '=')
		if eq <= 0 {
			continue
		}
		name := strings.TrimSpace(first[:eq])
		val := strings.TrimSpace(first[eq+1:])
		if name != "" {
			out[name] = val
		}
	}
	return out
}

func parseCookieHeader(raw string) map[string]string {
	out := make(map[string]string)
	for _, part := range strings.Split(raw, ";") {
		eq := strings.IndexByte(part, '=')
		if eq <= 0 {
			continue
		}
		name := strings.TrimSpace(part[:eq])
		val := strings.TrimSpace(part[eq+1:])
		if name != "" {
			out[name] = val
		}
	}
	return out
}

func formatCookieHeader(cookies map[string]string) string {
	if len(cookies) == 0 {
		return ""
	}
	keys := make([]string, 0, len(cookies))
	for k := range cookies {
		if strings.TrimSpace(k) != "" {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, k+"="+cookies[k])
	}
	return strings.Join(parts, "; ")
}

func mergeCookies(dst, src map[string]string) {
	for k, v := range src {
		dst[k] = v
	}
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

var (
	reHTMLTags      = regexp.MustCompile(`<[^>]+>`)
	reMultiSpace    = regexp.MustCompile(`\s+`)
	reSharePwdText  = regexp.MustCompile(`(?i)(?:提取码|密码|访问码|口令|pwd|passcode|password|code)\s*[:：=\s]\s*([A-Za-z0-9_-]{4,12})`)
	reHumanSize     = regexp.MustCompile(`(?i)([\d.]+)\s*(TB|TiB|GB|GiB|MB|MiB|KB|KiB|B)\b`)
	reYearInText    = regexp.MustCompile(`\b(19\d{2}|20\d{2})\b`)
	reTitleNoise    = regexp.MustCompile(`[\s·:：\-—_.,!！?？'"()（）\[\]【】]`)
	reBTIH          = regexp.MustCompile(`(?i)urn:btih:([a-f0-9]{40}|[a-z2-7]{32})`)
	reHex40Hash     = regexp.MustCompile(`(?i)(?:^|[^a-f0-9])([a-f0-9]{40})(?:$|[^a-f0-9])`)
	reBase32Exact   = regexp.MustCompile(`(?i)^[a-z2-7]{32}$`)
	reBase32InPath  = regexp.MustCompile(`(?i)(?:^|[/:=])([a-z2-7]{32})(?:\.torrent\b|$|[?&#/])`)
	reJSONPWrapper  = regexp.MustCompile(`(?s)^[A-Za-z0-9_$.]+\((.*)\);?$`)
)

func decodeHTMLEntities(s string) string {
	return strings.ReplaceAll(html.UnescapeString(s), "\u00a0", " ")
}

func stripHTMLTags(s string) string {
	return strings.TrimSpace(reMultiSpace.ReplaceAllString(decodeHTMLEntities(reHTMLTags.ReplaceAllString(s, " ")), " "))
}

func detectDriveBrandFromURL(rawURL string) string {
	u := strings.TrimSpace(rawURL)
	if u == "" {
		return ""
	}
	if strings.HasPrefix(strings.ToLower(u), "magnet:") {
		return providers.ResourceTypeMagnet
	}
	if t, _, _, ok := providers.ParseShareURL(u); ok {
		return t
	}
	if parsed, err := url.Parse(u); err == nil {
		h := strings.ToLower(parsed.Hostname())
		switch {
		case strings.Contains(h, "115.com") || strings.Contains(h, "115cdn.com") || strings.Contains(h, "anxia.com"):
			return providers.ResourceType115
		case strings.Contains(h, "quark.cn"):
			return providers.ResourceTypeQuark
		case strings.Contains(h, "uc.cn"):
			return providers.ResourceTypeUC
		case strings.Contains(h, "189.cn"):
			return providers.ResourceTypeTianyi
		case strings.Contains(h, "123pan") || strings.Contains(h, "123684.com") || strings.Contains(h, "123865.com") || strings.Contains(h, "123912.com"):
			return providers.ResourceType123
		case strings.Contains(h, "guangyapan.com"):
			return providers.ResourceTypeGuangYa
		}
	}
	return ""
}

func detectDriveBrandFromHint(hint string) string {
	h := strings.ToLower(strings.TrimSpace(hint))
	switch {
	case h == "":
		return ""
	case strings.Contains(h, "115"):
		return providers.ResourceType115
	case h == "quark" || strings.Contains(h, "夸克"):
		return providers.ResourceTypeQuark
	case h == "uc" || h == "uc盘" || h == "uc网盘":
		return providers.ResourceTypeUC
	case h == "tianyi" || h == "189" || strings.Contains(h, "天翼"):
		return providers.ResourceTypeTianyi
	case h == "123" || h == "pan123" || strings.Contains(h, "123"):
		return providers.ResourceType123
	case h == "guangya" || strings.Contains(h, "光鸭"):
		return providers.ResourceTypeGuangYa
	case h == "magnet" || h == "bt" || strings.Contains(h, "磁力"):
		return providers.ResourceTypeMagnet
	default:
		return ""
	}
}

func extractSharePassword(rawURL, text string) string {
	if u, err := url.Parse(strings.TrimSpace(rawURL)); err == nil {
		q := u.Query()
		for _, k := range []string{"password", "pwd", "accessCode", "access_code", "receive_code", "passcode", "code"} {
			if k == "code" && strings.EqualFold(u.Hostname(), "cloud.189.cn") && strings.HasPrefix(u.Path, "/web/share") {
				continue
			}
			if v := strings.TrimSpace(q.Get(k)); v != "" {
				return v
			}
		}
	}
	if m := reSharePwdText.FindStringSubmatch(text); len(m) == 2 {
		return strings.TrimSpace(m[1])
	}
	return ""
}

func appendPasswordToShareURL(rawURL, pwd, brand string) string {
	cleanURL := strings.TrimSpace(rawURL)
	cleanPwd := strings.TrimSpace(pwd)
	if cleanURL == "" || cleanPwd == "" || brand == providers.ResourceTypeMagnet {
		return cleanURL
	}
	u, err := url.Parse(cleanURL)
	if err != nil {
		return cleanURL
	}
	q := u.Query()
	if q.Get("password") == "" && q.Get("pwd") == "" {
		if brand == providers.ResourceType115 {
			q.Set("password", cleanPwd)
		} else {
			q.Set("pwd", cleanPwd)
		}
		u.RawQuery = q.Encode()
		return u.String()
	}
	return cleanURL
}

func parseHumanSizeBytes(raw string) int64 {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0
	}
	if n, err := strconv.ParseInt(s, 10, 64); err == nil && n > 0 {
		return n
	}
	m := reHumanSize.FindStringSubmatch(s)
	if len(m) != 3 {
		return 0
	}
	val, err := strconv.ParseFloat(m[1], 64)
	if err != nil || val <= 0 {
		return 0
	}
	switch strings.ToUpper(m[2]) {
	case "TB", "TIB":
		return int64(val * 1024 * 1024 * 1024 * 1024)
	case "GB", "GIB":
		return int64(val * 1024 * 1024 * 1024)
	case "MB", "MIB":
		return int64(val * 1024 * 1024)
	case "KB", "KIB":
		return int64(val * 1024)
	default:
		return int64(val)
	}
}

func parseAnySizeBytes(raw any) int64 {
	switch v := raw.(type) {
	case float64:
		if v > 0 {
			return int64(v)
		}
	case int64:
		if v > 0 {
			return v
		}
	case int:
		if v > 0 {
			return int64(v)
		}
	case string:
		return parseHumanSizeBytes(v)
	}
	return 0
}

func extractResolutionLabel(text string) string {
	lower := strings.ToLower(text)
	switch {
	case strings.Contains(lower, "4320p") || strings.Contains(lower, "8k"):
		return "4320p"
	case strings.Contains(lower, "2160p") || strings.Contains(lower, "4k") || strings.Contains(lower, "uhd"):
		return "2160p"
	case strings.Contains(lower, "1080p") || strings.Contains(lower, "1080i") || strings.Contains(lower, "fhd"):
		return "1080p"
	case strings.Contains(lower, "720p"):
		return "720p"
	case strings.Contains(lower, "480p") || strings.Contains(lower, "576p"):
		return "480p"
	default:
		return ""
	}
}

func extractYearFromText(text string) int {
	m := reYearInText.FindStringSubmatch(text)
	if len(m) != 2 {
		return 0
	}
	y, _ := strconv.Atoi(m[1])
	return y
}

func normalizeCompactTitle(s string) string {
	return reTitleNoise.ReplaceAllString(strings.ToLower(strings.TrimSpace(s)), "")
}

func titleMatchesKeywords(candidate string, keywords []string) bool {
	normCand := normalizeCompactTitle(candidate)
	if normCand == "" {
		return false
	}
	for _, kw := range keywords {
		n := normalizeCompactTitle(kw)
		if n != "" && (strings.Contains(normCand, n) || strings.Contains(n, normCand)) {
			return true
		}
	}
	return false
}

func extractInfoHash(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if m := reBTIH.FindStringSubmatch(s); len(m) == 2 {
		return strings.ToLower(m[1])
	}
	if m := reHex40Hash.FindStringSubmatch(s); len(m) == 2 {
		return strings.ToLower(m[1])
	}
	if reBase32Exact.MatchString(s) {
		return strings.ToLower(s)
	}
	if m := reBase32InPath.FindStringSubmatch(s); len(m) == 2 {
		return strings.ToLower(m[1])
	}
	return ""
}

func parseLooseJSON(text string) any {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return nil
	}
	if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
		var out any
		if json.Unmarshal([]byte(trimmed), &out) == nil {
			return out
		}
		return nil
	}
	if m := reJSONPWrapper.FindStringSubmatch(trimmed); len(m) == 2 {
		var out any
		if json.Unmarshal([]byte(m[1]), &out) == nil {
			return out
		}
	}
	return nil
}

func buildAllowedTypeSet(allowedTypes []string) map[string]bool {
	if len(allowedTypes) == 0 {
		return nil
	}
	set := make(map[string]bool, len(allowedTypes))
	for _, raw := range allowedTypes {
		t := strings.ToLower(strings.TrimSpace(raw))
		if t != "" {
			set[t] = true
		}
	}
	if len(set) == 0 {
		return nil
	}
	return set
}

func candidateID(provider, keyword, key string, idx int) string {
	s1 := sha1.Sum([]byte(provider + "|" + keyword + "|" + key))
	s2 := sha256.Sum256([]byte(hex.EncodeToString(s1[:]) + "|" + strconv.Itoa(idx)))
	return provider + "_" + hex.EncodeToString(s2[:6])
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

func readStringField(m map[string]any, keys ...string) string {
	if m == nil {
		return ""
	}
	for _, k := range keys {
		switch v := m[k].(type) {
		case string:
			if t := strings.TrimSpace(v); t != "" {
				return t
			}
		case float64:
			return strconv.FormatInt(int64(v), 10)
		}
	}
	return ""
}

func readIntField(m map[string]any, keys ...string) int {
	if m == nil {
		return 0
	}
	for _, k := range keys {
		switch v := m[k].(type) {
		case float64:
			return int(v)
		case int:
			return v
		case int64:
			return int(v)
		case string:
			if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil {
				return n
			}
		}
	}
	return 0
}

func readBoolField(m map[string]any, keys ...string) bool {
	if m == nil {
		return false
	}
	for _, k := range keys {
		if b, ok := m[k].(bool); ok {
			return b
		}
	}
	return false
}

func collectArray(data any, keys ...string) []any {
	if arr, ok := data.([]any); ok {
		return arr
	}
	obj, ok := data.(map[string]any)
	if !ok {
		return nil
	}
	for _, k := range keys {
		if arr, ok := obj[k].([]any); ok {
			return arr
		}
	}
	if nested, ok := obj["data"].(map[string]any); ok {
		for _, k := range keys {
			if arr, ok := nested[k].([]any); ok {
				return arr
			}
		}
	}
	return nil
}

func resolveURL(baseStr, refStr string) string {
	base, err := url.Parse(baseStr)
	if err != nil {
		return refStr
	}
	ref, err := url.Parse(refStr)
	if err != nil {
		return refStr
	}
	return base.ResolveReference(ref).String()
}
