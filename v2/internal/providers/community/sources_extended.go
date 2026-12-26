package community

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pickarm/mediary-scout/v2/internal/providers"
)

// 波次 6 五大扩展社区源默认站点地址。
const (
	DefaultDian115BaseURL = "https://m.dian115.com"
	DefaultHDHavenBaseURL = "https://hdhaven.com"
	DefaultPiankuBaseURL  = "https://4k.pianku.online"
	DefaultSeedHubBaseURL = "https://www.seedhub.cc"
	DefaultWoniuBaseURL   = "https://www.wn4k.com"
)

// ExtendedSiteConfig 是波次 6 五大扩展社区源的统一配置结构。
type ExtendedSiteConfig struct {
	Enabled        bool
	BaseURL        string
	Username       string // Dian115 传邮箱；HDHaven / Woniu 传用户名
	Password       string
	MagnetEnabled  bool // HDHaven 是否同步检索磁力
	ResultLimit    int
	TimeoutSeconds int
	CloudSolver    *CloudSolverClient
	SessionStore   SessionStore
	HTTPClient     *http.Client
	Sleep          func(ctx context.Context, d time.Duration) error
}

// ============================================================================
// 声明式扩展社区源统一底座（消除 5 站点重复样板代码）
// ============================================================================

type extendedSiteBase struct {
	sourceID    string
	label       string
	enabled     bool
	baseURL     string
	resultLimit int
	cloudSolver *CloudSolverClient
	sessions    SessionStore
	http        *declarativeHTTP
	sleep       func(ctx context.Context, d time.Duration) error

	mu            sync.Mutex
	cookies       map[string]string
	userAgent     string
	sessionLoaded bool
}

func newExtendedSiteBase(sourceID, label, defaultBase string, requireOrigin bool, cfg ExtendedSiteConfig, extraSecrets func() []string) (*extendedSiteBase, error) {
	rawBase := firstNonEmpty(cfg.BaseURL, defaultBase)
	baseURL, err := validateServiceURL(rawBase, urlValidateOptions{
		label:         label + " 服务地址",
		requireOrigin: requireOrigin,
	})
	if err != nil {
		return nil, err
	}
	limit := cfg.ResultLimit
	if limit <= 0 {
		limit = 20
	} else if limit > 80 {
		limit = 80
	}
	timeoutSec := cfg.TimeoutSeconds
	if timeoutSec < 5 {
		timeoutSec = 45
	} else if timeoutSec > 120 {
		timeoutSec = 120
	}
	sleepFn := cfg.Sleep
	if sleepFn == nil {
		sleepFn = sleepWithContext
	}
	b := &extendedSiteBase{
		sourceID:    sourceID,
		label:       label,
		enabled:     cfg.Enabled,
		baseURL:     baseURL,
		resultLimit: limit,
		cloudSolver: cfg.CloudSolver,
		sessions:    cfg.SessionStore,
		sleep:       sleepFn,
		cookies:     make(map[string]string),
	}
	if cfg.CloudSolver != nil {
		if ck, ua := cfg.CloudSolver.GetStaticClearanceHeaders(); ck != "" || ua != "" {
			if ck != "" {
				mergeCookies(b.cookies, parseCookieHeader(ck))
			}
			if ua != "" {
				b.userAgent = ua
			}
		}
	}
	b.http = newDeclarativeHTTP(cfg.HTTPClient, time.Duration(timeoutSec)*time.Second, true, func() []string {
		var s []string
		if extraSecrets != nil {
			s = append(s, extraSecrets()...)
		}
		if cfg.CloudSolver != nil {
			s = append(s, cfg.CloudSolver.secrets()...)
		}
		return s
	})
	return b, nil
}

func (b *extendedSiteBase) loadSession(ctx context.Context, identity string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.sessionLoaded {
		return
	}
	b.sessionLoaded = true
	if b.sessions == nil {
		return
	}
	st, err := b.sessions.Read(ctx)
	if err != nil || st == nil {
		return
	}
	if identity != "" && !strings.EqualFold(st.Identity, identity) {
		return
	}
	if st.CookieHeader != "" {
		// 保留静态预置 Cookie，同时补充持久化会话 Cookie
		merged := parseCookieHeader(st.CookieHeader)
		mergeCookies(merged, b.cookies)
		b.cookies = merged
	}
	if st.Token != "" {
		b.cookies["portal_token"] = st.Token
		b.cookies["__Host-portal_token"] = st.Token
	}
}

func (b *extendedSiteBase) saveSession(ctx context.Context, identity, token string) {
	if b.sessions == nil {
		return
	}
	b.mu.Lock()
	ck := formatCookieHeader(b.cookies)
	b.mu.Unlock()
	_ = b.sessions.Write(ctx, &SessionState{
		Identity:     identity,
		Token:        token,
		CookieHeader: ck,
		UpdatedAt:    time.Now().UTC(),
	})
}

func (b *extendedSiteBase) clearSession(ctx context.Context) {
	b.mu.Lock()
	b.cookies = make(map[string]string)
	b.mu.Unlock()
	if b.sessions != nil {
		_ = b.sessions.Write(ctx, nil)
	}
}

func (b *extendedSiteBase) cookieValue(name string) string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.cookies[name]
}

func (b *extendedSiteBase) setCookie(name, val string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.cookies[name] = val
}

func (b *extendedSiteBase) headers(referer string, extra map[string]string) map[string]string {
	b.mu.Lock()
	ua := b.userAgent
	ck := formatCookieHeader(b.cookies)
	b.mu.Unlock()
	if ua == "" {
		ua = DefaultUserAgent
	}
	if referer == "" {
		referer = b.baseURL + "/"
	}
	out := map[string]string{
		"User-Agent":      ua,
		"Accept":          "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
		"Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
		"Referer":         referer,
	}
	if ck != "" {
		out["Cookie"] = ck
	}
	for k, v := range extra {
		out[k] = v
	}
	return out
}

func (b *extendedSiteBase) doRequest(ctx context.Context, method, targetURL, referer string, extra map[string]string, body []byte, allowRedirect bool) (*httpResponse, error) {
	hdrs := b.headers(referer, extra)
	cur := targetURL
	for hop := 0; hop <= maxRedirectHops; hop++ {
		var resp *httpResponse
		var err error
		if body != nil {
			resp, err = b.http.do(ctx, method, cur, hdrs, bytes.NewReader(body), b.label)
		} else {
			resp, err = b.http.do(ctx, method, cur, hdrs, nil, b.label)
		}
		if err != nil {
			return nil, err
		}
		if len(resp.SetCookies) > 0 {
			b.mu.Lock()
			mergeCookies(b.cookies, resp.SetCookies)
			b.mu.Unlock()
		}
		if !allowRedirect || !isRedirectStatus(resp.Status) {
			return resp, nil
		}
		loc := strings.TrimSpace(resp.Headers["location"])
		if loc == "" {
			return resp, nil
		}
		cur = resolveURL(cur, loc)
		method = http.MethodGet
		body = nil
	}
	return nil, fmt.Errorf("%s 重定向次数超过上限", b.label)
}

func (b *extendedSiteBase) getWithCloudSolver(ctx context.Context, targetURL, referer string) (string, int, error) {
	resp, err := b.doRequest(ctx, http.MethodGet, targetURL, referer, nil, nil, true)
	if err != nil {
		return "", 0, err
	}
	text := resp.Text()
	if IsCloudflareChallenge(text, resp.Status, resp.Headers) {
		if b.cloudSolver == nil || !b.cloudSolver.HasPageSolver() {
			return "", resp.Status, fmt.Errorf("%s 触发 Cloudflare 质询，请先在设置中配置云浏览器 / 页面过盾服务", b.label)
		}
		solved, sErr := b.cloudSolver.SolvePage(ctx, targetURL, http.MethodGet, nil, "")
		if sErr != nil {
			return "", resp.Status, fmt.Errorf("%s 云端过盾失败：%s", b.label, b.http.redact(sErr.Error()))
		}
		if solved.HTML == "" || IsCloudflareChallenge(solved.HTML, solved.Status, nil) {
			return "", solved.Status, fmt.Errorf("%s 经云端过盾后仍未通过 Cloudflare 验证", b.label)
		}
		if ck := BuildCookieHeaderForHost(solved.Cookies, b.baseURL); ck != "" {
			b.mu.Lock()
			mergeCookies(b.cookies, parseCookieHeader(ck))
			b.mu.Unlock()
		}
		if solved.UserAgent != "" {
			b.mu.Lock()
			b.userAgent = solved.UserAgent
			b.mu.Unlock()
		}
		return solved.HTML, solved.Status, nil
	}
	return text, resp.Status, nil
}

func (b *extendedSiteBase) solveTurnstile(ctx context.Context, pageURL, siteKey, action string) (string, error) {
	if b.cloudSolver == nil || !b.cloudSolver.HasTurnstileSolver() {
		return "", fmt.Errorf("%s 验证需要 Turnstile 令牌，请先在「设置 → 云端过盾与人机验证服务」中配置", b.label)
	}
	tok, err := b.cloudSolver.SolveTurnstile(ctx, pageURL, siteKey, action)
	if err != nil {
		return "", fmt.Errorf("%s Turnstile 求解失败：%s", b.label, b.http.redact(err.Error()))
	}
	return tok, nil
}

func finalizeExtendedCandidates(sourceID, keyword string, raw []providers.ResourceCandidate, allowedTypes []string, limit int) []providers.ResourceCandidate {
	allowed := buildAllowedTypeSet(allowedTypes)
	seen := make(map[string]bool)
	out := make([]providers.ResourceCandidate, 0, len(raw))
	for _, c := range raw {
		if allowed != nil && c.Type != "" && !allowed[c.Type] {
			continue
		}
		dk := firstNonEmpty(c.URL, c.InfoHash, fmt.Sprint(c.Extra["communitySlug"]))
		if dk == "" || seen[dk] {
			continue
		}
		seen[dk] = true
		c.Source = sourceID
		c.Provider = sourceID
		c.ID = candidateID(sourceID, keyword, dk, len(out))
		out = append(out, c)
		if limit > 0 && len(out) >= limit {
			break
		}
	}
	return out
}

func decodeJSONObject(raw []byte) map[string]any {
	var obj map[string]any
	if json.Unmarshal(raw, &obj) != nil {
		return nil
	}
	return obj
}

// ============================================================================
// 一、Dian115Provider（原生 P-256 ECDSA-SHA256 P1363 签名 + XOR Key + Turnstile）
// ============================================================================

var dian115XORMask = [4]byte{55, 161, 92, 233}

// EncodeDian115ResourceKey 执行与门户一致的 XOR Base64URL 资源键编码。
func EncodeDian115ResourceKey(source, mediaType string, resourceID, season int) string {
	raw := []byte(fmt.Sprintf("1|%s|%s|%d|%d",
		strings.ToLower(strings.TrimSpace(source)),
		strings.ToLower(strings.TrimSpace(mediaType)),
		resourceID, season))
	masked := make([]byte, len(raw))
	for i := range raw {
		masked[i] = raw[i] ^ dian115XORMask[i%len(dian115XORMask)]
	}
	return base64.RawURLEncoding.EncodeToString(masked)
}

// Dian115Provider 接入 Dian115 门户检索、按需解锁与签到。
type Dian115Provider struct {
	base       *extendedSiteBase
	email      string
	password   string
	privKey    *ecdsa.PrivateKey
	pubJWK     map[string]string
	proofVal   string
	proofExp   time.Time
	sessExp    time.Time
	timeOffset time.Duration
	authMu     sync.Mutex
}

// NewDian115Provider 创建 Dian115 社区源实例。
func NewDian115Provider(cfg ExtendedSiteConfig) (*Dian115Provider, error) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("生成 Dian115 P-256 密钥对失败：%w", err)
	}
	p := &Dian115Provider{
		email:    strings.TrimSpace(cfg.Username),
		password: cfg.Password,
		privKey:  priv,
		pubJWK: map[string]string{
			"kty": "EC",
			"crv": "P-256",
			"x":   base64.RawURLEncoding.EncodeToString(priv.PublicKey.X.FillBytes(make([]byte, 32))),
			"y":   base64.RawURLEncoding.EncodeToString(priv.PublicKey.Y.FillBytes(make([]byte, 32))),
		},
	}
	base, err := newExtendedSiteBase(SourceDian115, "Dian115", DefaultDian115BaseURL, false, cfg, func() []string {
		return []string{p.password, p.base.cookieValue("portal_token")}
	})
	if err != nil {
		return nil, err
	}
	p.base = base
	return p, nil
}

func (p *Dian115Provider) Name() string { return SourceDian115 }

func (p *Dian115Provider) signRequest(method, apiPath string) map[string]string {
	ts := strconv.FormatInt(time.Now().Add(p.timeOffset).UnixMilli(), 10)
	nonceBuf := make([]byte, 24)
	_, _ = rand.Read(nonceBuf)
	nonce := base64.RawURLEncoding.EncodeToString(nonceBuf)
	pathname := strings.SplitN(apiPath, "?", 2)[0]
	if pathname == "" {
		pathname = "/"
	}
	canonical := fmt.Sprintf("portal-browser-request/v1\n%s\n%s\n%s\n%s", strings.ToUpper(method), pathname, ts, nonce)
	digest := sha256.Sum256([]byte(canonical))
	r, s, _ := ecdsa.Sign(rand.Reader, p.privKey, digest[:])
	// IEEE P1363 定长 64 字节签名（r||s 各 32 字节）
	rawSig := make([]byte, 64)
	r.FillBytes(rawSig[:32])
	s.FillBytes(rawSig[32:])
	return map[string]string{
		"x-portal-browser-ts":    ts,
		"x-portal-browser-nonce": nonce,
		"x-portal-browser-sig":   base64.RawURLEncoding.EncodeToString(rawSig),
	}
}

func (p *Dian115Provider) portalToken() string {
	if tok := p.base.cookieValue("portal_token"); tok != "" {
		return tok
	}
	return p.base.cookieValue("__Host-portal_token")
}

func (p *Dian115Provider) ensureHandshake(ctx context.Context, currentPath string) (string, error) {
	if p.proofVal == "" || time.Until(p.proofExp) < 15*time.Second {
		resp, err := p.base.doRequest(ctx, http.MethodGet, p.base.baseURL+"/api/portal/auth/browser-challenge", p.base.baseURL+currentPath, map[string]string{"x-requested-with": "XMLHttpRequest"}, nil, false)
		if err != nil {
			return "", err
		}
		obj := decodeJSONObject(resp.Body)
		proof := readStringField(obj, "proof")
		if resp.Status != http.StatusOK || proof == "" {
			return "", fmt.Errorf("Dian115 获取 browser-challenge 失败（HTTP %d）", resp.Status)
		}
		ttl := readIntField(obj, "ttl")
		if ttl < 30 {
			ttl = 600
		}
		p.proofVal = proof
		p.proofExp = time.Now().Add(time.Duration(ttl) * time.Second)
	}
	if time.Until(p.sessExp) < 15*time.Second {
		body, _ := json.Marshal(map[string]any{"public_jwk": p.pubJWK})
		resp, err := p.base.doRequest(ctx, http.MethodPost, p.base.baseURL+"/api/portal/auth/browser-session", p.base.baseURL+currentPath, map[string]string{
			"Content-Type":           "application/json",
			"x-requested-with":       "XMLHttpRequest",
			"x-portal-browser-proof": p.proofVal,
		}, body, false)
		if err != nil {
			return "", err
		}
		if resp.Status != http.StatusOK {
			return "", fmt.Errorf("Dian115 browser-session 握手失败（HTTP %d）", resp.Status)
		}
		obj := decodeJSONObject(resp.Body)
		if srvMs := int64(readIntField(obj, "server_time_ms")); srvMs > 0 {
			p.timeOffset = time.Duration(srvMs-time.Now().UnixMilli()) * time.Millisecond
		}
		ttl := readIntField(obj, "ttl")
		if ttl < 60 {
			ttl = 1800
		}
		p.sessExp = time.Now().Add(time.Duration(ttl) * time.Second)
	}
	return p.proofVal, nil
}

func (p *Dian115Provider) resolveTurnstileIfNeeded(ctx context.Context, action string) (string, error) {
	proof, err := p.ensureHandshake(ctx, "/login")
	if err != nil {
		return "", err
	}
	extra := map[string]string{"x-requested-with": "XMLHttpRequest", "x-portal-browser-proof": proof}
	for k, v := range p.signRequest(http.MethodGet, "/api/portal/auth/policy") {
		extra[k] = v
	}
	resp, err := p.base.doRequest(ctx, http.MethodGet, p.base.baseURL+"/api/portal/auth/policy", p.base.baseURL+"/login", extra, nil, false)
	if err != nil {
		return "", err
	}
	obj := decodeJSONObject(resp.Body)
	if enabled, ok := obj["turnstile_enabled"].(bool); ok && !enabled {
		return "", nil
	}
	siteKey := readStringField(obj, "turnstile_site_key")
	if siteKey == "" {
		return "", errors.New("Dian115 未返回 turnstile_site_key")
	}
	return p.base.solveTurnstile(ctx, p.base.baseURL+"/login", siteKey, action)
}

func (p *Dian115Provider) login(ctx context.Context, force bool) error {
	p.authMu.Lock()
	defer p.authMu.Unlock()
	p.base.loadSession(ctx, p.email)
	if !force && p.portalToken() != "" {
		return nil
	}
	if p.email == "" || p.password == "" {
		return errors.New("Dian115 未配置邮箱或密码")
	}
	cfTok, err := p.resolveTurnstileIfNeeded(ctx, "portal_login")
	if err != nil {
		return err
	}
	proof, err := p.ensureHandshake(ctx, "/login")
	if err != nil {
		return err
	}
	payload := map[string]any{"email": p.email, "password": p.password}
	if cfTok != "" {
		payload["turnstile_token"] = cfTok
	}
	body, _ := json.Marshal(payload)
	extra := map[string]string{"Content-Type": "application/json", "x-requested-with": "XMLHttpRequest", "x-portal-browser-proof": proof}
	for k, v := range p.signRequest(http.MethodPost, "/api/portal/auth/login") {
		extra[k] = v
	}
	resp, err := p.base.doRequest(ctx, http.MethodPost, p.base.baseURL+"/api/portal/auth/login", p.base.baseURL+"/login", extra, body, false)
	if err != nil {
		return err
	}
	obj := decodeJSONObject(resp.Body)
	nested, _ := obj["data"].(map[string]any)
	tok := firstNonEmpty(p.portalToken(), readStringField(obj, "token", "portal_token"), readStringField(nested, "token", "portal_token"))
	if resp.Status != http.StatusOK || tok == "" {
		msg := firstNonEmpty(readStringField(obj, "msg", "message"), fmt.Sprintf("HTTP %d", resp.Status))
		return fmt.Errorf("Dian115 登录失败：%s", p.base.http.redact(msg))
	}
	p.base.setCookie("portal_token", tok)
	p.base.setCookie("__Host-portal_token", tok)
	p.base.saveSession(ctx, p.email, tok)
	return nil
}

func (p *Dian115Provider) requestAuthed(ctx context.Context, method, apiPath, currentPath string, body map[string]any, turnstileAction string, retryLogin bool) (*httpResponse, error) {
	if err := p.login(ctx, false); err != nil {
		return nil, err
	}
	proof, err := p.ensureHandshake(ctx, currentPath)
	if err != nil {
		return nil, err
	}
	var bodyBytes []byte
	extra := map[string]string{"x-requested-with": "XMLHttpRequest", "x-portal-browser-proof": proof}
	if body != nil {
		copied := make(map[string]any, len(body)+1)
		for k, v := range body {
			copied[k] = v
		}
		if turnstileAction != "" {
			cfTok, err := p.resolveTurnstileIfNeeded(ctx, turnstileAction)
			if err != nil {
				return nil, err
			}
			if cfTok != "" {
				copied["turnstile_token"] = cfTok
			}
		}
		bodyBytes, _ = json.Marshal(copied)
		extra["Content-Type"] = "application/json"
	}
	for k, v := range p.signRequest(method, apiPath) {
		extra[k] = v
	}
	resp, err := p.base.doRequest(ctx, method, p.base.baseURL+apiPath, p.base.baseURL+currentPath, extra, bodyBytes, false)
	if err != nil {
		return nil, err
	}
	if resp.Status == http.StatusUnauthorized && retryLogin {
		p.base.clearSession(ctx)
		if err := p.login(ctx, true); err != nil {
			return nil, err
		}
		return p.requestAuthed(ctx, method, apiPath, currentPath, body, turnstileAction, false)
	}
	return resp, nil
}

func (p *Dian115Provider) Search(ctx context.Context, query string, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	return p.SearchWithContext(ctx, SearchRequest{Keyword: query}, allowedTypes)
}

func (p *Dian115Provider) SearchWithContext(ctx context.Context, req SearchRequest, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	if isRehearsalMode() || !p.base.enabled || req.Media == nil || req.Media.TMDBID <= 0 {
		return []providers.ResourceCandidate{}, nil
	}
	mt := "movie"
	season := 0
	if req.Media.MediaType == "tv" || req.Media.MediaType == "anime" {
		mt = "tv"
		season = req.Media.SeasonNumber
		if season < 1 {
			season = 1
		}
	}
	key := EncodeDian115ResourceKey("tmdb", mt, req.Media.TMDBID, season)
	resp, err := p.requestAuthed(ctx, http.MethodGet, "/api/portal/resource-detail?key="+url.QueryEscape(key), "/r/"+key, nil, "", true)
	if err != nil {
		return nil, err
	}
	if resp.Status >= 400 {
		return nil, fmt.Errorf("Dian115 资源详情请求失败（HTTP %d）", resp.Status)
	}
	obj := decodeJSONObject(resp.Body)
	rawShares := collectArray(obj, "shares")
	resObj, _ := obj["resource"].(map[string]any)
	baseTitle := firstNonEmpty(readStringField(resObj, "title"), fmt.Sprintf("TMDB %d", req.Media.TMDBID))
	resID := readIntField(resObj, "id")
	if resID == 0 {
		resID = readIntField(obj, "resource_id")
	}
	var cands []providers.ResourceCandidate
	for _, raw := range rawShares {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		shareID := readIntField(m, "id", "share_id")
		if shareID <= 0 {
			continue
		}
		rawURL := readStringField(m, "share_url", "url", "link")
		pwd := readStringField(m, "receive_code", "password", "pwd")
		brand := firstNonEmpty(detectDriveBrandFromURL(rawURL), providers.ResourceType115)
		finalURL := appendPasswordToShareURL(rawURL, pwd, brand)
		cost := readIntField(m, "cost_points", "points")
		unlocked := readBoolField(m, "is_unlocked", "already") || finalURL != ""
		cands = append(cands, providers.ResourceCandidate{
			Title:     firstNonEmpty(readStringField(m, "title", "name"), baseTitle),
			Type:      brand,
			URL:       finalURL,
			Password:  pwd,
			SizeBytes: parseAnySizeBytes(firstNonNil(m["size_bytes"], m["size"])),
			Extra: map[string]any{
				"communitySource": SourceDian115,
				"communitySlug":   strconv.Itoa(shareID),
				"resourceId":      resID,
				"requiresUnlock":  !unlocked,
				"unlockCost":      cost,
			},
		})
	}
	return finalizeExtendedCandidates(SourceDian115, req.Keyword, cands, allowedTypes, p.base.resultLimit), nil
}

func (p *Dian115Provider) UnlockShare(ctx context.Context, shareID, resourceID int) UnlockResult {
	if isRehearsalMode() {
		return UnlockResult{NotCharged: true, Reason: "演练模式已禁用 Dian115 解锁请求"}
	}
	if shareID <= 0 {
		return UnlockResult{NotCharged: true, Reason: "Dian115 分享 ID 无效"}
	}
	body := map[string]any{"share_id": shareID}
	if resourceID > 0 {
		body["resource_id"] = resourceID
	}
	path := "/s/" + EncodeDian115ResourceKey("share", "other", shareID, 0)
	resp, err := p.requestAuthed(ctx, http.MethodPost, "/api/portal/unlock", path, body, "portal_unlock", true)
	if err != nil {
		return UnlockResult{NotCharged: true, Reason: p.base.http.redact(err.Error())}
	}
	obj := decodeJSONObject(resp.Body)
	code := readStringField(obj, "code")
	if resp.Status != http.StatusOK || (code != "" && code != "ok" && code != "0") {
		msg := firstNonEmpty(readStringField(obj, "msg", "message"), fmt.Sprintf("HTTP %d", resp.Status))
		return UnlockResult{DeadLink: resp.Status == http.StatusNotFound, NotCharged: true, Reason: "Dian115 解锁失败：" + p.base.http.redact(msg)}
	}
	shObj, _ := obj["share"].(map[string]any)
	rawURL := firstNonEmpty(readStringField(shObj, "share_url", "url"), readStringField(obj, "share_url", "url"))
	if rawURL == "" {
		return UnlockResult{DeadLink: true, Reason: "Dian115 解锁响应缺少分享链接"}
	}
	pwd := firstNonEmpty(readStringField(shObj, "receive_code", "password"), readStringField(obj, "receive_code"))
	brand := firstNonEmpty(detectDriveBrandFromURL(rawURL), providers.ResourceType115)
	return UnlockResult{OK: true, URL: appendPasswordToShareURL(rawURL, pwd, brand), Password: pwd, DriveBrand: brand}
}

func (p *Dian115Provider) Checkin(ctx context.Context, mode string) CheckinResult {
	if isRehearsalMode() {
		return CheckinResult{Status: "skipped", Message: "演练模式已禁用 Dian115 签到"}
	}
	if mode == "" {
		mode = "normal"
	}
	resp, err := p.requestAuthed(ctx, http.MethodPost, "/api/portal/signin", "/me/signin", map[string]any{"mode": mode}, "", false)
	if err != nil {
		return CheckinResult{Status: "failed", Message: p.base.http.redact(err.Error())}
	}
	obj := decodeJSONObject(resp.Body)
	code := readStringField(obj, "code")
	if code == "already_signed" {
		return CheckinResult{Status: "already_checked_in", AlreadyCheckedIn: true, Message: "今日已签到，无需重复签到"}
	}
	if resp.Status != http.StatusOK || (code != "" && code != "ok" && code != "0") {
		msg := firstNonEmpty(readStringField(obj, "msg", "message"), fmt.Sprintf("HTTP %d", resp.Status))
		return CheckinResult{Status: "failed", Message: "Dian115 签到失败：" + p.base.http.redact(msg)}
	}
	award := readIntField(obj, "award")
	msg := firstNonEmpty(readStringField(obj, "message"), fmt.Sprintf("签到成功（+%d 积分）", award))
	return CheckinResult{Status: "success", PointsDelta: award, Message: msg, RewardSummary: msg}
}

// ============================================================================
// 二、HDHavenProvider（Turnstile 登录 + TMDB 资源/磁力 + 按需解锁 + 签到）
// ============================================================================

// HDHavenProvider 接入 HDHaven 社区源。
type HDHavenProvider struct {
	base          *extendedSiteBase
	username      string
	password      string
	magnetEnabled bool
	authMu        sync.Mutex
}

// NewHDHavenProvider 创建 HDHaven 社区源实例。
func NewHDHavenProvider(cfg ExtendedSiteConfig) (*HDHavenProvider, error) {
	p := &HDHavenProvider{
		username:      strings.TrimSpace(cfg.Username),
		password:      cfg.Password,
		magnetEnabled: cfg.MagnetEnabled,
	}
	base, err := newExtendedSiteBase(SourceHDHaven, "HDHaven", DefaultHDHavenBaseURL, true, cfg, func() []string {
		return []string{p.password, p.base.cookieValue("hdh_session")}
	})
	if err != nil {
		return nil, err
	}
	p.base = base
	return p, nil
}

func (p *HDHavenProvider) Name() string { return SourceHDHaven }

func (p *HDHavenProvider) login(ctx context.Context, force bool) error {
	p.authMu.Lock()
	defer p.authMu.Unlock()
	p.base.loadSession(ctx, p.username)
	if !force && p.base.cookieValue("hdh_session") != "" {
		return nil
	}
	if p.username == "" || p.password == "" {
		return errors.New("HDHaven 未配置用户名或密码")
	}
	confResp, err := p.base.doRequest(ctx, http.MethodGet, p.base.baseURL+"/api/auth/registration-config", "", nil, nil, false)
	if err != nil {
		return err
	}
	confObj := decodeJSONObject(confResp.Body)
	confData, _ := confObj["data"].(map[string]any)
	siteKey := readStringField(confData, "turnstile_site_key")
	if siteKey == "" {
		return errors.New("HDHaven registration-config 未返回 turnstile_site_key")
	}
	cfTok, err := p.base.solveTurnstile(ctx, p.base.baseURL+"/login", siteKey, "login")
	if err != nil {
		return err
	}
	body, _ := json.Marshal(map[string]string{
		"username":        p.username,
		"password":        p.password,
		"turnstile_token": cfTok,
	})
	loginResp, err := p.base.doRequest(ctx, http.MethodPost, p.base.baseURL+"/api/auth/login", "", map[string]string{
		"Content-Type": "application/json",
		"Origin":       p.base.baseURL,
	}, body, false)
	if err != nil {
		return err
	}
	lObj := decodeJSONObject(loginResp.Body)
	if !loginResp.OK() || !readBoolField(lObj, "success") {
		msg := firstNonEmpty(readStringField(lObj, "message"), fmt.Sprintf("HTTP %d", loginResp.Status))
		return fmt.Errorf("HDHaven 登录失败：%s", p.base.http.redact(msg))
	}
	p.base.saveSession(ctx, p.username, "")
	return nil
}

func (p *HDHavenProvider) requestAuthed(ctx context.Context, method, path string, body map[string]any) (*httpResponse, error) {
	if err := p.login(ctx, false); err != nil {
		return nil, err
	}
	var buf []byte
	var extra map[string]string
	if body != nil {
		buf, _ = json.Marshal(body)
		extra = map[string]string{"Content-Type": "application/json"}
	}
	resp, err := p.base.doRequest(ctx, method, p.base.baseURL+path, "", extra, buf, false)
	if err != nil {
		return nil, err
	}
	if resp.Status == http.StatusUnauthorized || (resp.Status == http.StatusForbidden && !strings.Contains(resp.Text(), "BROWSER_REQUIRED")) {
		p.base.clearSession(ctx)
		if err := p.login(ctx, true); err != nil {
			return nil, err
		}
		return p.base.doRequest(ctx, method, p.base.baseURL+path, "", extra, buf, false)
	}
	return resp, nil
}

func (p *HDHavenProvider) Search(ctx context.Context, query string, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	return p.SearchWithContext(ctx, SearchRequest{Keyword: query}, allowedTypes)
}

func (p *HDHavenProvider) SearchWithContext(ctx context.Context, req SearchRequest, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	if isRehearsalMode() || !p.base.enabled || req.Media == nil || req.Media.TMDBID <= 0 {
		return []providers.ResourceCandidate{}, nil
	}
	typePath := "movie"
	if req.Media.MediaType == "tv" || req.Media.MediaType == "anime" {
		typePath = "tv"
	}
	resp, err := p.requestAuthed(ctx, http.MethodGet, fmt.Sprintf("/api/resources/%s/%d", typePath, req.Media.TMDBID), nil)
	if err != nil {
		return nil, err
	}
	if resp.Status >= 400 {
		return nil, fmt.Errorf("HDHaven 资源检索失败（HTTP %d）", resp.Status)
	}
	obj := decodeJSONObject(resp.Body)
	rawList := collectArray(obj, "data", "items", "resources")
	var cands []providers.ResourceCandidate
	for _, raw := range rawList {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		rawURL := readStringField(m, "share_url", "link", "url")
		pwd := readStringField(m, "access_code", "code", "pwd", "share_code")
		brand := firstNonEmpty(detectDriveBrandFromURL(rawURL), detectDriveBrandFromHint(readStringField(m, "pan_type", "storage", "type")))
		slug := readStringField(m, "slug", "id")
		if brand == "" || slug == "" {
			continue
		}
		finalURL := appendPasswordToShareURL(rawURL, pwd, brand)
		unlocked := readBoolField(m, "is_unlocked") || finalURL != ""
		cost := readIntField(m, "unlock_points", "points", "cost")
		title := readStringField(m, "remark")
		if len([]rune(title)) < 6 {
			title = firstNonEmpty(readStringField(m, "title", "name"), title)
		}
		cands = append(cands, providers.ResourceCandidate{
			Title:     title,
			Type:      brand,
			URL:       finalURL,
			Password:  pwd,
			SizeBytes: parseAnySizeBytes(firstNonNil(m["size_bytes"], m["share_size"], m["size"])),
			Extra: map[string]any{
				"communitySource": SourceHDHaven,
				"communitySlug":   slug,
				"requiresUnlock":  !unlocked,
				"unlockCost":      cost,
				"resolution":      readStringField(m, "resolution"),
			},
		})
	}
	if p.magnetEnabled {
		mResp, mErr := p.requestAuthed(ctx, http.MethodGet, fmt.Sprintf("/api/magnets/%s/%d", typePath, req.Media.TMDBID), nil)
		if mErr == nil && mResp.Status == http.StatusOK {
			mObj := decodeJSONObject(mResp.Body)
			for _, raw := range collectArray(mObj, "results", "list", "data") {
				m, ok := raw.(map[string]any)
				if !ok {
					continue
				}
				mag := readStringField(m, "magnet", "url")
				if !strings.HasPrefix(strings.ToLower(mag), "magnet:?") {
					continue
				}
				cands = append(cands, providers.ResourceCandidate{
					Title:     readStringField(m, "title"),
					Type:      providers.ResourceTypeMagnet,
					URL:       mag,
					InfoHash:  extractInfoHash(firstNonEmpty(readStringField(m, "info_hash"), mag)),
					SizeBytes: parseAnySizeBytes(firstNonNil(m["size_bytes"], m["size"])),
				})
			}
		}
	}
	return finalizeExtendedCandidates(SourceHDHaven, req.Keyword, cands, allowedTypes, p.base.resultLimit), nil
}

func (p *HDHavenProvider) UnlockResource(ctx context.Context, slug string) UnlockResult {
	if isRehearsalMode() {
		return UnlockResult{NotCharged: true, Reason: "演练模式已禁用 HDHaven 解锁请求"}
	}
	clean := strings.ReplaceAll(strings.TrimSpace(slug), "-", "")
	if len(clean) == 32 && regexp.MustCompile(`(?i)^[0-9a-f]{32}$`).MatchString(clean) {
		slug = fmt.Sprintf("%s-%s-%s-%s-%s", clean[:8], clean[8:12], clean[12:16], clean[16:20], clean[20:])
	}
	resp, err := p.requestAuthed(ctx, http.MethodPost, "/api/resources/unlock", map[string]any{"slug": slug})
	if err != nil {
		return UnlockResult{NotCharged: true, Reason: p.base.http.redact(err.Error())}
	}
	if resp.Status == http.StatusNotFound {
		return UnlockResult{DeadLink: true, NotCharged: true, Reason: "HDHaven 资源不存在或已失效"}
	}
	obj := decodeJSONObject(resp.Body)
	if !resp.OK() || !readBoolField(obj, "success") {
		return UnlockResult{NotCharged: true, Reason: firstNonEmpty(p.base.http.redact(readStringField(obj, "message")), fmt.Sprintf("HDHaven 解锁失败（HTTP %d）", resp.Status))}
	}
	data, _ := obj["data"].(map[string]any)
	rawURL := readStringField(data, "url", "share_url")
	if rawURL == "" {
		return UnlockResult{DeadLink: true, Reason: "HDHaven 解锁未返回分享链接"}
	}
	pwd := readStringField(data, "access_code", "code", "pwd")
	brand := detectDriveBrandFromURL(rawURL)
	return UnlockResult{OK: true, URL: appendPasswordToShareURL(rawURL, pwd, brand), Password: pwd, DriveBrand: brand}
}

func (p *HDHavenProvider) Checkin(ctx context.Context, mode string) CheckinResult {
	if isRehearsalMode() {
		return CheckinResult{Status: "skipped", Message: "演练模式已禁用 HDHaven 签到"}
	}
	ep := "/api/account/checkin"
	if mode == "gambler" {
		ep = "/api/account/checkin/gamble"
	}
	resp, err := p.requestAuthed(ctx, http.MethodPost, ep, nil)
	if err != nil {
		return CheckinResult{Status: "failed", Message: p.base.http.redact(err.Error())}
	}
	if resp.Status == http.StatusConflict {
		return CheckinResult{Status: "already_checked_in", AlreadyCheckedIn: true, Message: "今日已签到，无需重复签到"}
	}
	obj := decodeJSONObject(resp.Body)
	if !resp.OK() || !readBoolField(obj, "success") {
		return CheckinResult{Status: "failed", Message: "HDHaven 签到失败：" + firstNonEmpty(p.base.http.redact(readStringField(obj, "message")), fmt.Sprintf("HTTP %d", resp.Status))}
	}
	data, _ := obj["data"].(map[string]any)
	delta := readIntField(data, "points_change", "award", "points")
	msg := firstNonEmpty(readStringField(obj, "message"), fmt.Sprintf("签到成功（%+d 积分）", delta))
	return CheckinResult{Status: "success", PointsDelta: delta, Message: msg, RewardSummary: msg}
}

// ============================================================================
// 三、PiankuProvider（CF 过盾搜索 + Turnstile 门控 + SSE 流 + 跳转直链）
// ============================================================================

var (
	rePiankuItem     = regexp.MustCompile(`(?is)<a[^>]+href="(?:https?://[^"]*)?/voddetail/(\d+)\.html"[^>]*title="([^"]*)"[^>]*>(.*?)</a>`)
	rePiankuRedirect = regexp.MustCompile(`(?i)location\.href\s*=\s*["']([^"']+)["']`)
)

// PiankuProvider 接入片库社区源。
type PiankuProvider struct {
	base          *extendedSiteBase
	verifiedUntil time.Time
	gateMu        sync.Mutex
}

// NewPiankuProvider 创建片库社区源实例。
func NewPiankuProvider(cfg ExtendedSiteConfig) (*PiankuProvider, error) {
	base, err := newExtendedSiteBase(SourcePianku, "片库", DefaultPiankuBaseURL, false, cfg, nil)
	if err != nil {
		return nil, err
	}
	return &PiankuProvider{base: base}, nil
}

func (p *PiankuProvider) Name() string { return SourcePianku }

func (p *PiankuProvider) ensureGate(ctx context.Context) error {
	p.gateMu.Lock()
	defer p.gateMu.Unlock()
	if time.Now().Before(p.verifiedUntil) {
		return nil
	}
	gateURL := p.base.baseURL + "/openapi/resources/turnstile_gate.php"
	resp, err := p.base.doRequest(ctx, http.MethodGet, gateURL, "", nil, nil, false)
	if err != nil {
		return err
	}
	obj := decodeJSONObject(resp.Body)
	if !readBoolField(obj, "verified") {
		siteKey := readStringField(obj, "sitekey")
		action := readStringField(obj, "action")
		if siteKey == "" {
			return errors.New("片库人机验证门控未返回 sitekey")
		}
		tok, err := p.base.solveTurnstile(ctx, p.base.baseURL+"/__gate", siteKey, action)
		if err != nil {
			return err
		}
		body, _ := json.Marshal(map[string]string{"token": tok})
		if _, err := p.base.doRequest(ctx, http.MethodPost, gateURL, "", map[string]string{"Content-Type": "application/json"}, body, false); err != nil {
			return err
		}
		recheck, err := p.base.doRequest(ctx, http.MethodGet, gateURL, "", nil, nil, false)
		if err != nil {
			return err
		}
		if !readBoolField(decodeJSONObject(recheck.Body), "verified") {
			return errors.New("片库人机验证提交后未通过校验")
		}
	}
	p.verifiedUntil = time.Now().Add(10 * time.Minute)
	return nil
}

func (p *PiankuProvider) Search(ctx context.Context, query string, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	return p.SearchWithContext(ctx, SearchRequest{Keyword: query}, allowedTypes)
}

func (p *PiankuProvider) SearchWithContext(ctx context.Context, req SearchRequest, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	kw := strings.TrimSpace(req.Keyword)
	if req.Media != nil && strings.TrimSpace(req.Media.Title) != "" {
		kw = strings.TrimSpace(req.Media.Title)
	}
	if isRehearsalMode() || !p.base.enabled || kw == "" {
		return []providers.ResourceCandidate{}, nil
	}
	searchURL := p.base.baseURL + "/vodsearch/" + url.PathEscape(kw) + "----------1---.html"
	pageHTML, status, err := p.base.getWithCloudSolver(ctx, searchURL, p.base.baseURL+"/")
	if err != nil {
		return nil, err
	}
	if status >= 400 {
		return nil, fmt.Errorf("片库搜索失败（HTTP %d）", status)
	}
	matches := rePiankuItem.FindAllStringSubmatch(pageHTML, -1)
	if len(matches) == 0 {
		return []providers.ResourceCandidate{}, nil
	}
	if err := p.ensureGate(ctx); err != nil {
		return nil, err
	}
	allowed := buildAllowedTypeSet(allowedTypes)
	var cands []providers.ResourceCandidate
	seenVod := make(map[string]bool)
	checked := 0
	for _, m := range matches {
		vodID := strings.TrimSpace(m[1])
		title := stripHTMLTags(m[2])
		if vodID == "" || seenVod[vodID] {
			continue
		}
		if !titleMatchesKeywords(title, []string{kw, req.Keyword}) && len(matches) > 1 {
			continue
		}
		seenVod[vodID] = true
		checked++
		if checked > 2 || len(cands) >= p.base.resultLimit {
			break
		}
		sseURL := p.base.baseURL + "/openapi/resources/fetch.php?vod_id=" + url.QueryEscape(vodID)
		sseResp, sErr := p.base.doRequest(ctx, http.MethodGet, sseURL, p.base.baseURL+"/voddetail/"+vodID+".html", map[string]string{"Accept": "text/event-stream"}, nil, false)
		if sErr != nil {
			continue
		}
		for _, rawLine := range strings.Split(sseResp.Text(), "\n") {
			line := strings.TrimSpace(rawLine)
			if !strings.HasPrefix(line, "data:") {
				continue
			}
			payload := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			if payload == "" || payload == "[DONE]" {
				continue
			}
			var ev map[string]any
			if json.Unmarshal([]byte(payload), &ev) != nil {
				continue
			}
			if readStringField(ev, "type") == "error" {
				p.gateMu.Lock()
				p.verifiedUntil = time.Time{}
				p.gateMu.Unlock()
				return nil, errors.New(firstNonEmpty(readStringField(ev, "message"), "片库人机验证已失效"))
			}
			item, _ := ev["item"].(map[string]any)
			link := readStringField(item, "link")
			itemTitle := readStringField(item, "title")
			if link == "" || itemTitle == "" {
				continue
			}
			hintBrand := detectDriveBrandFromHint(readStringField(item, "platform"))
			if hintBrand != "" && allowed != nil && !allowed[hintBrand] {
				continue
			}
			href := resolveURL(p.base.baseURL+"/", link)
			rResp, rErr := p.base.doRequest(ctx, http.MethodGet, href, p.base.baseURL+"/", nil, nil, false)
			if rErr != nil {
				continue
			}
			target := ""
			if isRedirectStatus(rResp.Status) && rResp.Headers["location"] != "" {
				target = resolveURL(href, rResp.Headers["location"])
			} else if jm := rePiankuRedirect.FindStringSubmatch(rResp.Text()); len(jm) == 2 {
				target = resolveURL(href, decodeHTMLEntities(jm[1]))
			}
			if target == "" {
				continue
			}
			brand := firstNonEmpty(detectDriveBrandFromURL(target), hintBrand)
			if brand == "" {
				continue
			}
			pwd := firstNonEmpty(readStringField(item, "password"), extractSharePassword(target, itemTitle))
			cands = append(cands, providers.ResourceCandidate{
				Title:    itemTitle,
				Type:     brand,
				URL:      appendPasswordToShareURL(target, pwd, brand),
				Password: pwd,
				Extra:    nilIfEmptyMap(map[string]any{"resolution": extractResolutionLabel(itemTitle)}),
			})
		}
	}
	return finalizeExtendedCandidates(SourcePianku, kw, cands, allowedTypes, p.base.resultLimit), nil
}

// ============================================================================
// 四、SeedHubProvider（直连优先 + 云端过盾兜底 + 磁力 Base64 解码）
// ============================================================================

var (
	reSeedHubSearch = regexp.MustCompile(`(?is)<div class="cover">.*?title="([^"]*)"[^>]*href="/movies/(\d+)/".*?<li><h2><a[^>]+href="/movies/\d+/"[^>]*>.*?</a>\s*(.*?)</h2></li>`)
	reSeedHubMagnet = regexp.MustCompile(`(?is)<li>\s*(<a[^>]+href="/link_start/\?seed_id=(\d+)[^"]*"[^>]*>.*?</a>)\s*/\s*<code class="size">([^<]*)</code>`)
	reSeedHubPan    = regexp.MustCompile(`(?is)<a[^>]+href="([^"]*redirect_to=pan_id_[^"]*)"([^>]*)>(.*?)</a>`)
	reSeedHubDirect = regexp.MustCompile(`(?i)<a[^>]+class="[^"]*direct-pan[^"]*"[^>]+href="([^"]+)"`)
	reSeedHubB64    = regexp.MustCompile(`const\s+data\s*=\s*"([A-Za-z0-9+/=]+)"`)
)

// SeedHubProvider 接入 SeedHub 公开资源站。
type SeedHubProvider struct {
	base *extendedSiteBase
}

// NewSeedHubProvider 创建 SeedHub 社区源实例。
func NewSeedHubProvider(cfg ExtendedSiteConfig) (*SeedHubProvider, error) {
	base, err := newExtendedSiteBase(SourceSeedHub, "SeedHub", DefaultSeedHubBaseURL, false, cfg, nil)
	if err != nil {
		return nil, err
	}
	return &SeedHubProvider{base: base}, nil
}

func (p *SeedHubProvider) Name() string { return SourceSeedHub }

func (p *SeedHubProvider) Search(ctx context.Context, query string, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	return p.SearchWithContext(ctx, SearchRequest{Keyword: query}, allowedTypes)
}

func (p *SeedHubProvider) SearchWithContext(ctx context.Context, req SearchRequest, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	kw := strings.TrimSpace(req.Keyword)
	if req.Media != nil && strings.TrimSpace(req.Media.Title) != "" {
		kw = strings.TrimSpace(req.Media.Title)
	}
	if isRehearsalMode() || !p.base.enabled || kw == "" {
		return []providers.ResourceCandidate{}, nil
	}
	searchHTML, status, err := p.base.getWithCloudSolver(ctx, p.base.baseURL+"/s/"+url.PathEscape(kw)+"/", p.base.baseURL+"/")
	if err != nil {
		return nil, err
	}
	if status >= 400 {
		return nil, fmt.Errorf("SeedHub 搜索失败（HTTP %d）", status)
	}
	matches := reSeedHubSearch.FindAllStringSubmatch(searchHTML, -1)
	if len(matches) == 0 {
		return []providers.ResourceCandidate{}, nil
	}
	allowed := buildAllowedTypeSet(allowedTypes)
	var cands []providers.ResourceCandidate
	seenID := make(map[string]bool)
	checked := 0
	for _, m := range matches {
		movieID := strings.TrimSpace(m[2])
		title := firstNonEmpty(stripHTMLTags(m[3]), stripHTMLTags(m[1]))
		if movieID == "" || seenID[movieID] {
			continue
		}
		if !titleMatchesKeywords(title, []string{kw, req.Keyword}) && len(matches) > 1 {
			continue
		}
		seenID[movieID] = true
		checked++
		if checked > 2 || len(cands) >= p.base.resultLimit {
			break
		}
		detailHTML, dStatus, dErr := p.base.getWithCloudSolver(ctx, p.base.baseURL+"/movies/"+movieID+"/", p.base.baseURL+"/")
		if dErr != nil || dStatus >= 400 {
			continue
		}
		// 1. 磁力条目
		if allowed == nil || allowed[providers.ResourceTypeMagnet] {
			for _, mm := range reSeedHubMagnet.FindAllStringSubmatch(detailHTML, -1) {
				if len(cands) >= p.base.resultLimit {
					break
				}
				seedID := strings.TrimSpace(mm[2])
				entryTitle := stripHTMLTags(mm[1])
				sizeBytes := parseHumanSizeBytes(stripHTMLTags(mm[3]))
				lkHTML, lStatus, lErr := p.base.getWithCloudSolver(ctx, p.base.baseURL+"/link_start/?seed_id="+url.QueryEscape(seedID)+"&movie_title=seedhub", p.base.baseURL+"/")
				if lErr != nil || lStatus >= 400 {
					continue
				}
				if bm := reSeedHubB64.FindStringSubmatch(lkHTML); len(bm) == 2 {
					if decoded, err := base64.StdEncoding.DecodeString(bm[1]); err == nil {
						mag := strings.TrimSpace(string(decoded))
						if strings.HasPrefix(strings.ToLower(mag), "magnet:?") {
							cands = append(cands, providers.ResourceCandidate{
								Title:     firstNonEmpty(entryTitle, title),
								Type:      providers.ResourceTypeMagnet,
								URL:       mag,
								InfoHash:  extractInfoHash(mag),
								SizeBytes: sizeBytes,
							})
						}
					}
				}
			}
		}
		// 2. 网盘条目
		for _, pm := range reSeedHubPan.FindAllStringSubmatch(detailHTML, -1) {
			if len(cands) >= p.base.resultLimit {
				break
			}
			href := decodeHTMLEntities(pm[1])
			entryTitle := stripHTMLTags(pm[3])
			pHTML, pStatus, pErr := p.base.getWithCloudSolver(ctx, resolveURL(p.base.baseURL+"/", href), p.base.baseURL+"/")
			if pErr != nil || pStatus >= 400 {
				continue
			}
			if dm := reSeedHubDirect.FindStringSubmatch(pHTML); len(dm) == 2 {
				rawURL := decodeHTMLEntities(dm[1])
				brand := detectDriveBrandFromURL(rawURL)
				if brand == "" {
					continue
				}
				pwd := extractSharePassword(rawURL, entryTitle)
				cands = append(cands, providers.ResourceCandidate{
					Title:    firstNonEmpty(entryTitle, title),
					Type:     brand,
					URL:      appendPasswordToShareURL(rawURL, pwd, brand),
					Password: pwd,
				})
			}
		}
	}
	return finalizeExtendedCandidates(SourceSeedHub, kw, cands, allowedTypes, p.base.resultLimit), nil
}

// ============================================================================
// 五、WoniuProvider（账号登录 + 频控降速重试 + 封禁熔断 + 签到）
// ============================================================================

var (
	reWoniuCard    = regexp.MustCompile(`(?is)<a[^>]+class="[^"]*video-card[^"]*"[^>]+href="([^"]*?/voddetail/(\d+)/[^"]*)"[^>]*>(.*?)</a>`)
	reWoniuTitle   = regexp.MustCompile(`(?is)class="[^"]*video-title[^"]*"[^>]*>(.*?)</[a-z]+>`)
	reWoniuPanItem = regexp.MustCompile(`(?is)<div[^>]+class="[^"]*pan-link-item[^"]*"[^>]*>(.*?)</div>`)
	reWoniuPanTit  = regexp.MustCompile(`(?is)class="[^"]*pan-link-title[^"]*"[^>]*>(.*?)</[a-z]+>`)
	reWoniuPanHref = regexp.MustCompile(`(?i)<a[^>]+class="[^"]*pan-link-btn[^"]*"[^>]+href="([^"]+)"`)
)

// WoniuProvider 接入蜗牛社区源。
type WoniuProvider struct {
	base     *extendedSiteBase
	username string
	password string
	banned   bool
	authMu   sync.Mutex
}

// NewWoniuProvider 创建蜗牛社区源实例。
func NewWoniuProvider(cfg ExtendedSiteConfig) (*WoniuProvider, error) {
	p := &WoniuProvider{
		username: strings.TrimSpace(cfg.Username),
		password: cfg.Password,
	}
	base, err := newExtendedSiteBase(SourceWoniu, "蜗牛", DefaultWoniuBaseURL, false, cfg, func() []string {
		return []string{p.password, p.base.cookieValue("user_check")}
	})
	if err != nil {
		return nil, err
	}
	p.base = base
	return p, nil
}

func (p *WoniuProvider) Name() string { return SourceWoniu }

func (p *WoniuProvider) login(ctx context.Context, force bool) error {
	p.authMu.Lock()
	defer p.authMu.Unlock()
	if p.banned {
		return errors.New("蜗牛账号已被封禁，已熔断停止请求")
	}
	p.base.loadSession(ctx, p.username)
	if !force && p.base.cookieValue("user_id") != "" && p.base.cookieValue("user_check") != "" {
		return nil
	}
	if p.username == "" || p.password == "" {
		return errors.New("蜗牛未配置账号或密码")
	}
	form := url.Values{"user_name": {p.username}, "user_pwd": {p.password}}.Encode()
	resp, err := p.base.doRequest(ctx, http.MethodPost, p.base.baseURL+"/user/login.html", p.base.baseURL+"/user/login.html", map[string]string{
		"Content-Type":     "application/x-www-form-urlencoded",
		"X-Requested-With": "XMLHttpRequest",
	}, []byte(form), false)
	if err != nil {
		return err
	}
	obj := decodeJSONObject(resp.Body)
	if readIntField(obj, "code") != 1 {
		msg := firstNonEmpty(readStringField(obj, "msg"), fmt.Sprintf("HTTP %d", resp.Status))
		lower := strings.ToLower(msg)
		for _, bm := range []string{"封禁", "禁用", "锁定", "banned", "blocked", "冻结"} {
			if strings.Contains(lower, bm) {
				p.banned = true
				return fmt.Errorf("蜗牛账号被封禁：%s", p.base.http.redact(msg))
			}
		}
		return fmt.Errorf("蜗牛登录失败：%s", p.base.http.redact(msg))
	}
	p.base.saveSession(ctx, p.username, "")
	return nil
}

func (p *WoniuProvider) fetchWithInterstitialRetry(ctx context.Context, path string) (string, error) {
	for attempt := 0; attempt < 2; attempt++ {
		body, status, err := p.base.getWithCloudSolver(ctx, p.base.baseURL+path, p.base.baseURL+"/")
		if err != nil {
			return "", err
		}
		if status >= 400 {
			return "", fmt.Errorf("蜗牛页面请求失败（HTTP %d）", status)
		}
		if strings.Contains(body, "跳转提示") || strings.Contains(body, "请不要频繁操作，搜索时间间隔") {
			if attempt == 0 {
				if err := p.base.sleep(ctx, 3200*time.Millisecond); err != nil {
					return "", err
				}
				continue
			}
			return "", errors.New("蜗牛触发搜索频控（跳转提示），降速后仍被拦截")
		}
		return body, nil
	}
	return "", nil
}

func (p *WoniuProvider) Search(ctx context.Context, query string, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	return p.SearchWithContext(ctx, SearchRequest{Keyword: query}, allowedTypes)
}

func (p *WoniuProvider) SearchWithContext(ctx context.Context, req SearchRequest, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	kw := strings.TrimSpace(req.Keyword)
	if isRehearsalMode() || !p.base.enabled || kw == "" {
		return []providers.ResourceCandidate{}, nil
	}
	htmlText, err := p.fetchWithInterstitialRetry(ctx, "/vodsearch/-------------/?wd="+url.QueryEscape(kw))
	if err != nil {
		return nil, err
	}
	cards := reWoniuCard.FindAllStringSubmatch(htmlText, -1)
	if len(cards) == 0 {
		return []providers.ResourceCandidate{}, nil
	}
	if err := p.login(ctx, false); err != nil {
		return nil, err
	}
	var cands []providers.ResourceCandidate
	seenVod := make(map[string]bool)
	for _, cm := range cards {
		vodID := strings.TrimSpace(cm[2])
		if vodID == "" || seenVod[vodID] {
			continue
		}
		seenVod[vodID] = true
		vodTitle := ""
		if tm := reWoniuTitle.FindStringSubmatch(cm[3]); len(tm) == 2 {
			vodTitle = stripHTMLTags(tm[1])
		}
		if vodTitle != "" && !titleMatchesKeywords(vodTitle, []string{kw}) && len(cards) > 1 {
			continue
		}
		detailHTML, dErr := p.fetchWithInterstitialRetry(ctx, "/voddetail/"+vodID+"/")
		if dErr != nil {
			continue
		}
		for _, pm := range reWoniuPanItem.FindAllStringSubmatch(detailHTML, -1) {
			block := pm[1]
			itemTitle := ""
			if tm := reWoniuPanTit.FindStringSubmatch(block); len(tm) == 2 {
				itemTitle = stripHTMLTags(tm[1])
			}
			hm := reWoniuPanHref.FindStringSubmatch(block)
			if len(hm) != 2 {
				continue
			}
			rawURL := decodeHTMLEntities(hm[1])
			if rawURL == "" || strings.Contains(rawURL, "登录后可见") || strings.Contains(rawURL, "已锁定") {
				continue
			}
			brand := firstNonEmpty(detectDriveBrandFromURL(rawURL), detectDriveBrandFromHint(itemTitle))
			if brand == "" {
				continue
			}
			pwd := extractSharePassword(rawURL, itemTitle)
			cands = append(cands, providers.ResourceCandidate{
				Title:    firstNonEmpty(itemTitle, vodTitle),
				Type:     brand,
				URL:      appendPasswordToShareURL(rawURL, pwd, brand),
				Password: pwd,
			})
		}
		if len(cands) >= p.base.resultLimit {
			break
		}
	}
	return finalizeExtendedCandidates(SourceWoniu, kw, cands, allowedTypes, p.base.resultLimit), nil
}

func (p *WoniuProvider) Checkin(ctx context.Context) CheckinResult {
	if isRehearsalMode() {
		return CheckinResult{Status: "skipped", Message: "演练模式已禁用蜗牛签到"}
	}
	if err := p.login(ctx, false); err != nil {
		return CheckinResult{Status: "failed", Message: err.Error()}
	}
	resp, err := p.base.doRequest(ctx, http.MethodPost, p.base.baseURL+"/user/checkin.html", p.base.baseURL+"/user/checkin.html", map[string]string{
		"X-Requested-With": "XMLHttpRequest",
	}, nil, false)
	if err != nil {
		return CheckinResult{Status: "failed", Message: p.base.http.redact(err.Error())}
	}
	obj := decodeJSONObject(resp.Body)
	if obj == nil {
		return CheckinResult{Status: "failed", Message: fmt.Sprintf("蜗牛签到响应无法解析（HTTP %d）", resp.Status)}
	}
	code := readIntField(obj, "code")
	msg := readStringField(obj, "msg")
	if code == 1001 || strings.Contains(msg, "今日已签到") || strings.Contains(msg, "已经签到") {
		return CheckinResult{Status: "already_checked_in", AlreadyCheckedIn: true, Message: "今日已签到，无需重复签到"}
	}
	if code != 1 {
		return CheckinResult{Status: "failed", Message: "蜗牛签到失败：" + firstNonEmpty(p.base.http.redact(msg), "未知错误")}
	}
	info, _ := obj["info"].(map[string]any)
	pts := readIntField(info, "points")
	if pts == 0 {
		pts = 10
	}
	summary := fmt.Sprintf("签到成功（+%d 积分）", pts)
	return CheckinResult{Status: "success", PointsDelta: pts, Message: summary, RewardSummary: summary}
}
