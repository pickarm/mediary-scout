package auth

import (
	"errors"
	"hash/fnv"
	"math"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultSessionCacheTTL    = 60 * time.Second
	defaultSessionCacheShards = 64
)

// SessionEntry 缓存中的会话条目。
type SessionEntry struct {
	SessionID string
	AccountID string
	Username  string
	Role      string
	ExpiresAt time.Time
	cachedAt  time.Time
}

type sessionShard struct {
	mu      sync.RWMutex
	entries map[string]SessionEntry
}

// SessionCache 60s 短 TTL 分片内存会话缓存，降低每次请求的数据库查询开销。
type SessionCache struct {
	shards []sessionShard
	ttl    time.Duration
	nowFn  func() time.Time
}

// NewSessionCache 创建分片内存会话缓存（ttl <= 0 时默认为 60 秒）。
func NewSessionCache(ttl time.Duration) *SessionCache {
	if ttl <= 0 {
		ttl = defaultSessionCacheTTL
	}
	shards := make([]sessionShard, defaultSessionCacheShards)
	for i := range shards {
		shards[i].entries = make(map[string]SessionEntry)
	}
	return &SessionCache{
		shards: shards,
		ttl:    ttl,
		nowFn:  time.Now,
	}
}

func (c *SessionCache) shardFor(sessionID string) *sessionShard {
	h := fnv.New32a()
	_, _ = h.Write([]byte(sessionID))
	return &c.shards[h.Sum32()%uint32(len(c.shards))]
}

// Get 读取有效会话缓存；若不存在或已超过本地 TTL / 会话过期时间则返回 false。
func (c *SessionCache) Get(sessionID string) (SessionEntry, bool) {
	if sessionID == "" {
		return SessionEntry{}, false
	}
	now := c.nowFn()
	sh := c.shardFor(sessionID)
	sh.mu.RLock()
	entry, ok := sh.entries[sessionID]
	sh.mu.RUnlock()
	if !ok {
		return SessionEntry{}, false
	}
	if !entry.ExpiresAt.IsZero() && !now.Before(entry.ExpiresAt) {
		c.Invalidate(sessionID)
		return SessionEntry{}, false
	}
	if now.Sub(entry.cachedAt) >= c.ttl {
		c.Invalidate(sessionID)
		return SessionEntry{}, false
	}
	return entry, true
}

// Set 写入或刷新会话缓存条目。
func (c *SessionCache) Set(entry SessionEntry) {
	if entry.SessionID == "" {
		return
	}
	now := c.nowFn()
	if !entry.ExpiresAt.IsZero() && !now.Before(entry.ExpiresAt) {
		c.Invalidate(entry.SessionID)
		return
	}
	entry.cachedAt = now
	sh := c.shardFor(entry.SessionID)
	sh.mu.Lock()
	sh.entries[entry.SessionID] = entry
	sh.mu.Unlock()
}

// Invalidate 立即失效指定会话缓存。
func (c *SessionCache) Invalidate(sessionID string) {
	if sessionID == "" {
		return
	}
	sh := c.shardFor(sessionID)
	sh.mu.Lock()
	delete(sh.entries, sessionID)
	sh.mu.Unlock()
}

// InvalidateAccount 立即失效指定账号名下的全部缓存会话（改密、停用账号等场景）。
func (c *SessionCache) InvalidateAccount(accountID string) {
	if accountID == "" {
		return
	}
	for i := range c.shards {
		sh := &c.shards[i]
		sh.mu.Lock()
		for k, v := range sh.entries {
			if v.AccountID == accountID {
				delete(sh.entries, k)
			}
		}
		sh.mu.Unlock()
	}
}

// Clear 并发安全地清空全部分片中的会话缓存（用于老库迁移重载或密钥轮换等场景）。
func (c *SessionCache) Clear() {
	if c == nil {
		return
	}
	for i := range c.shards {
		sh := &c.shards[i]
		sh.mu.Lock()
		sh.entries = make(map[string]SessionEntry)
		sh.mu.Unlock()
	}
}

// PurgeExpired 清理所有已过期或超 TTL 的缓存条目，返回清理数量。
func (c *SessionCache) PurgeExpired(now time.Time) int {
	removed := 0
	for i := range c.shards {
		sh := &c.shards[i]
		sh.mu.Lock()
		for k, v := range sh.entries {
			expiredBySession := !v.ExpiresAt.IsZero() && !now.Before(v.ExpiresAt)
			expiredByTTL := now.Sub(v.cachedAt) >= c.ttl
			if expiredBySession || expiredByTTL {
				delete(sh.entries, k)
				removed++
			}
		}
		sh.mu.Unlock()
	}
	return removed
}

// Len 返回当前缓存中的会话条目总数。
func (c *SessionCache) Len() int {
	total := 0
	for i := range c.shards {
		sh := &c.shards[i]
		sh.mu.RLock()
		total += len(sh.entries)
		sh.mu.RUnlock()
	}
	return total
}

// 与老库 apps/web/lib/login-throttle.ts 严格对齐的防爆破参数。
const (
	defaultThrottleWindow     = 15 * time.Minute
	defaultThrottleMaxFails   = 5
	defaultThrottleBaseLock   = time.Minute
	defaultThrottleMaxLock    = 30 * time.Minute
	defaultThrottleMaxBuckets = 10_000
	maxThrottleKeyPart        = 64
)

// LoginVerdict 登录限流判断结果。
type LoginVerdict struct {
	Allowed       bool
	RetryAfterSec int
}

type throttleBucket struct {
	failures    int
	windowStart time.Time
	lockedUntil time.Time
	lockCount   int
}

// ThrottleOption 自定义防爆破限流器参数。
type ThrottleOption func(*LoginThrottle)

// WithMaxBuckets 设置内存桶上限（用于防轮换键攻击护栏与测试）。
func WithMaxBuckets(n int) ThrottleOption {
	return func(t *LoginThrottle) {
		if n >= 1 {
			t.maxBuckets = n
		}
	}
}

// WithWindow 设置固定统计窗口时长。
func WithWindow(d time.Duration) ThrottleOption {
	return func(t *LoginThrottle) {
		if d > 0 {
			t.window = d
		}
	}
}

// WithMaxFailures 设置窗口内触发锁定的连续失败次数阈值。
func WithMaxFailures(n int) ThrottleOption {
	return func(t *LoginThrottle) {
		if n >= 1 {
			t.maxFailures = n
		}
	}
}

// WithLockBounds 设置首次锁定时长与退避锁定上限。
func WithLockBounds(base, max time.Duration) ThrottleOption {
	return func(t *LoginThrottle) {
		if base > 0 {
			t.baseLock = base
		}
		if max > 0 {
			t.maxLock = max
		}
		if t.maxLock < t.baseLock {
			t.maxLock = t.baseLock
		}
	}
}

// LoginThrottle 按用户名+IP 维度的防爆破内存限流器（固定窗口 + 指数退避锁定 + 容量饱和护栏）。
type LoginThrottle struct {
	mu          sync.Mutex
	buckets     map[string]*throttleBucket
	window      time.Duration
	maxFailures int
	baseLock    time.Duration
	maxLock     time.Duration
	maxBuckets  int
}

// NewLoginThrottle 创建登录防爆破限流器。
func NewLoginThrottle(opts ...ThrottleOption) *LoginThrottle {
	t := &LoginThrottle{
		buckets:     make(map[string]*throttleBucket),
		window:      defaultThrottleWindow,
		maxFailures: defaultThrottleMaxFails,
		baseLock:    defaultThrottleBaseLock,
		maxLock:     defaultThrottleMaxLock,
		maxBuckets:  defaultThrottleMaxBuckets,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(t)
		}
	}
	return t
}

func (t *LoginThrottle) sweepDeadLocked(now time.Time) {
	for k, b := range t.buckets {
		if !now.Before(b.lockedUntil) && now.Sub(b.windowStart) > t.window {
			delete(t.buckets, k)
		}
	}
}

func (t *LoginThrottle) makeRoomLocked(now time.Time) bool {
	if len(t.buckets) < t.maxBuckets {
		return true
	}
	t.sweepDeadLocked(now)
	if len(t.buckets) < t.maxBuckets {
		return true
	}
	// 仅驱逐未锁定条目，防止攻击者用海量新键冲掉活跃锁定
	for k, b := range t.buckets {
		if now.Before(b.lockedUntil) {
			continue
		}
		delete(t.buckets, k)
		return true
	}
	return false
}

func (t *LoginThrottle) isSaturatedLocked(now time.Time) bool {
	if len(t.buckets) < t.maxBuckets {
		return false
	}
	for _, b := range t.buckets {
		if !now.Before(b.lockedUntil) {
			return false
		}
	}
	return true
}

// Check 检查指定键当前是否允许尝试登录。
func (t *LoginThrottle) Check(key string, now time.Time) LoginVerdict {
	norm := NormalizeThrottleKey(key)
	t.mu.Lock()
	defer t.mu.Unlock()

	if b, ok := t.buckets[norm]; ok {
		if now.Before(b.lockedUntil) {
			retry := int(math.Ceil(b.lockedUntil.Sub(now).Seconds()))
			if retry < 1 {
				retry = 1
			}
			return LoginVerdict{Allowed: false, RetryAfterSec: retry}
		}
		return LoginVerdict{Allowed: true}
	}

	// 容量全被活跃锁占满时统一快速拒绝，避免未知键绕过限流放大 scrypt CPU 开销
	if t.isSaturatedLocked(now) {
		var soonest time.Time
		for _, b := range t.buckets {
			if soonest.IsZero() || b.lockedUntil.Before(soonest) {
				soonest = b.lockedUntil
			}
		}
		retry := int(math.Ceil(soonest.Sub(now).Seconds()))
		if retry < 1 {
			retry = 1
		}
		return LoginVerdict{Allowed: false, RetryAfterSec: retry}
	}
	return LoginVerdict{Allowed: true}
}

// RecordFailure 记录一次登录失败并在达阈值时升级阶梯冷却锁定。
func (t *LoginThrottle) RecordFailure(key string, now time.Time) {
	norm := NormalizeThrottleKey(key)
	t.mu.Lock()
	defer t.mu.Unlock()

	b, exists := t.buckets[norm]
	if !exists && !t.makeRoomLocked(now) {
		return
	}
	if !exists || now.Sub(b.windowStart) > t.window {
		nb := &throttleBucket{
			failures:    0,
			windowStart: now,
		}
		if exists {
			nb.lockedUntil = b.lockedUntil
			nb.lockCount = b.lockCount
		}
		b = nb
		t.buckets[norm] = b
	}
	b.failures++
	if b.failures >= t.maxFailures {
		b.lockCount++
		shift := b.lockCount - 1
		if shift > 20 {
			shift = 20
		}
		lockDur := t.baseLock * time.Duration(1<<shift)
		if lockDur > t.maxLock || lockDur <= 0 {
			lockDur = t.maxLock
		}
		b.lockedUntil = now.Add(lockDur)
		b.failures = 0
		b.windowStart = now
	}
}

// RecordSuccess 登录成功后立即清零对应键的失败计数与锁定状态。
func (t *LoginThrottle) RecordSuccess(key string) {
	norm := NormalizeThrottleKey(key)
	t.mu.Lock()
	delete(t.buckets, norm)
	t.mu.Unlock()
}

// BucketCount 返回当前限流桶总数。
func (t *LoginThrottle) BucketCount() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.buckets)
}

func boundedThrottlePart(raw string) string {
	runes := []rune(raw)
	if len(runes) <= maxThrottleKeyPart {
		return raw
	}
	lengthMarker := strconv.Itoa(len(runes))
	const tailLen = 16
	headLen := maxThrottleKeyPart - tailLen - len(lengthMarker) - 2
	if headLen <= 0 {
		out := lengthMarker + "~" + string(runes[len(runes)-tailLen:])
		if len(out) > maxThrottleKeyPart {
			return out[:maxThrottleKeyPart]
		}
		return out
	}
	return string(runes[:headLen]) + "~" + lengthMarker + "~" + string(runes[len(runes)-tailLen:])
}

// NormalizeThrottleKey 将任意限流键按 "|" 分段并严格裁剪至有界长度，防止超长键放大内存。
func NormalizeThrottleKey(key string) string {
	trimmed := strings.TrimSpace(key)
	if trimmed == "" {
		return "unknown"
	}
	sep := strings.LastIndexByte(trimmed, '|')
	if sep == -1 {
		return boundedThrottlePart(trimmed)
	}
	return boundedThrottlePart(trimmed[:sep]) + "|" + boundedThrottlePart(trimmed[sep+1:])
}

func extractRemoteIP(remoteAddr string) (string, netip.Addr, bool) {
	ra := strings.TrimSpace(remoteAddr)
	if ra == "" {
		return "unknown", netip.Addr{}, false
	}
	host := ra
	if h, _, err := net.SplitHostPort(ra); err == nil {
		host = h
	} else {
		host = strings.Trim(ra, "[]")
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		u := addr.Unmap()
		return u.String(), u, true
	}
	return host, netip.Addr{}, false
}

func isTrustedProxyAddr(addr netip.Addr, valid bool) bool {
	if !valid {
		return false
	}
	return addr.IsLoopback() || addr.IsPrivate() || addr.IsLinkLocalUnicast()
}

func extractForwardedIP(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	if comma := strings.IndexByte(s, ','); comma >= 0 {
		s = strings.TrimSpace(s[:comma])
	}
	if s == "" {
		return "", false
	}
	host := s
	if h, _, err := net.SplitHostPort(s); err == nil {
		host = h
	} else {
		host = strings.Trim(s, "[]")
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		return addr.Unmap().String(), true
	}
	return "", false
}

// BuildThrottleKey 从 HTTP 请求与用户名组装限流键（username|ip，保留用户名大小写语义）。
// 仅当 r.RemoteAddr 为回环或私网/链路本地反代地址时才采信转发头，公网直连强制忽略伪造的转发头。
func BuildThrottleKey(r *http.Request, identity string) string {
	return BuildThrottleKeyWithTrust(r, identity, false)
}

// BuildThrottleKeyWithTrust 根据可信代理开关从 HTTP 请求与用户名组装限流键。
// 当 trustProxy 为 true 或 r.RemoteAddr 属于回环/私网地址时采信 CF-Connecting-IP / X-Forwarded-For，否则固定使用 RemoteAddr 的 IP。
func BuildThrottleKeyWithTrust(r *http.Request, identity string, trustProxy bool) string {
	ip := "unknown"
	if r != nil {
		remoteIP, parsedAddr, ok := extractRemoteIP(r.RemoteAddr)
		ip = remoteIP
		if trustProxy || isTrustedProxyAddr(parsedAddr, ok) {
			if cf, valid := extractForwardedIP(r.Header.Get("cf-connecting-ip")); valid {
				ip = cf
			} else if xff, valid := extractForwardedIP(r.Header.Get("x-forwarded-for")); valid {
				ip = xff
			}
		}
	}
	return boundedThrottlePart(strings.TrimSpace(identity)) + "|" + boundedThrottlePart(ip)
}

// IsCookieSecure 根据配置模式与请求协议判定会话 Cookie 是否携带 Secure 标记。
// mode: "1"/"true" 强制开启 | "0"/"false" 强制关闭 | "" 按 X-Forwarded-Proto 与 r.TLS 自适应。
func IsCookieSecure(r *http.Request, mode string) bool {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "0", "false":
		return false
	case "1", "true":
		return true
	}
	if r == nil {
		return false
	}
	normalizeScheme := func(raw string) string {
		s := strings.ToLower(strings.TrimSpace(raw))
		return strings.TrimSuffix(s, ":")
	}
	if forwarded := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")); forwarded != "" {
		first := strings.Split(forwarded, ",")[0]
		return normalizeScheme(first) == "https"
	}
	if r.TLS != nil {
		return true
	}
	if r.URL != nil {
		return normalizeScheme(r.URL.Scheme) == "https"
	}
	return false
}

// ResolveSafeNextPath 校验登录后的站内回跳路径，防止开放重定向及跳回认证/API 端点。
func ResolveSafeNextPath(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "/"
	}
	if !strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, "//") || strings.Contains(trimmed, "\\") {
		return "/"
	}
	for _, r := range trimmed {
		if r <= 0x1f || r == 0x7f {
			return "/"
		}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "" || parsed.Host != "" || parsed.Opaque != "" {
		return "/"
	}
	// 与 WHATWG URL 一致地解析点段路径，拦截 /./login、/foo/../api/auth 等绕过形式
	resolved := (&url.URL{Scheme: "http", Host: "localhost"}).ResolveReference(parsed)
	if resolved.Scheme != "http" || resolved.Host != "localhost" {
		return "/"
	}
	p := resolved.Path
	if p == "/login" || strings.HasPrefix(p, "/login/") || p == "/api" || strings.HasPrefix(p, "/api/") {
		return "/"
	}
	return trimmed
}

// ResolveMasterSecret 严格按 MEDIA_TRACK_SECRET_KEY -> MEDIA_TRACK_SESSION_SECRET -> DB session_secret 优先级解析主密钥。
func ResolveMasterSecret(secretKey, sessionSecret, dbSecret string) (string, error) {
	for _, candidate := range []string{secretKey, sessionSecret, dbSecret} {
		if v := strings.TrimSpace(candidate); v != "" {
			return v, nil
		}
	}
	return "", errors.New("缺少敏感凭据加解密主密钥：请配置 MEDIA_TRACK_SECRET_KEY、MEDIA_TRACK_SESSION_SECRET 或初始化数据库 session_secret")
}
