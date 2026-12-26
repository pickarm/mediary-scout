package strm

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
	"strings"
	"sync"
	"time"
)

const (
	// AuthModeToken 使用静态令牌鉴权。
	AuthModeToken = "token"
	// AuthModePassword 使用用户名和密码换取 JWT。
	AuthModePassword = "password"

	// DefaultOpenListDownloadMaxBytes 默认文件下载上限：30 MiB。
	DefaultOpenListDownloadMaxBytes int64 = 30 * 1024 * 1024
	defaultOpenListTimeout                = 20 * time.Second
	defaultOpenListDownloadTimeout        = 60 * time.Second
	maxOpenListRedirects                  = 5
	maxErrorSnippetRunes                  = 240
	defaultDirIndexTTL                    = 24 * time.Hour
	defaultDirIndexNoModifiedTTL          = 10 * time.Minute
)

var ignoredOpenListEntryNames = map[string]struct{}{
	"@recycle": {},
	"#recycle": {},
	"@eadir":   {},
}

// OpenListError 表示脱敏后的 OpenList 请求错误，同时保留 HTTP 与业务错误码。
type OpenListError struct {
	Code       string
	Message    string
	StatusCode int
	APICode    int
}

func (e *OpenListError) Error() string {
	return e.Message
}

// OpenListConfig 定义 OpenList 客户端配置。
type OpenListConfig struct {
	BaseURL         string
	AuthMode        string // "token" 或 "password"
	Token           string
	Username        string
	Password        string
	Timeout         time.Duration
	DownloadTimeout time.Duration
	HTTPClient      *http.Client
}

// OpenListFileItem 表示目录项元数据。
type OpenListFileItem struct {
	Name     string `json:"name"`
	IsDir    bool   `json:"isDir"`
	Size     int64  `json:"size"`
	Modified string `json:"modified"`
	Sign     string `json:"sign"`
}

// OpenListFileInfo 表示单文件完整元数据。
type OpenListFileInfo struct {
	OpenListFileItem
	RawURL   string `json:"rawUrl,omitempty"`
	Provider string `json:"provider,omitempty"`
}

// OpenListListOptions 控制目录浏览参数。
type OpenListListOptions struct {
	Page     int
	PerPage  int
	Refresh  bool
	Password string
}

// OpenListListResult 表示单页目录浏览结果。
type OpenListListResult struct {
	Path     string             `json:"path"`
	Items    []OpenListFileItem `json:"items"`
	Total    int                `json:"total"`
	Page     int                `json:"page"`
	PerPage  int                `json:"perPage"`
	Provider string             `json:"provider,omitempty"`
}

// OpenListTestResult 表示连通性测试结果。
type OpenListTestResult struct {
	OK        bool   `json:"ok"`
	Message   string `json:"message"`
	Username  string `json:"username,omitempty"`
	RootCount int    `json:"rootCount"`
}

// OpenListDownloadResult 表示文件下载结果。
type OpenListDownloadResult struct {
	Data        []byte
	Size        int64
	ContentType string
	FileName    string
}

type openListEnvelope struct {
	Code    *int            `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data"`
}

type rawOpenListEntry struct {
	Name     string `json:"name"`
	IsDir    bool   `json:"is_dir"`
	Size     int64  `json:"size"`
	Modified string `json:"modified"`
	Sign     string `json:"sign"`
	RawURL   string `json:"raw_url"`
	Provider string `json:"provider"`
}

type rawOpenListListData struct {
	Content  []rawOpenListEntry `json:"content"`
	Total    int                `json:"total"`
	Provider string             `json:"provider"`
}

// ValidateOpenListBaseURL 校验并规范化 OpenList 服务根地址。
func ValidateOpenListBaseURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", &OpenListError{Code: "INVALID_URL", Message: "OpenList 服务地址不能为空"}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return "", &OpenListError{Code: "INVALID_URL", Message: "OpenList 服务地址格式无效，请填写完整的 http:// 或 https:// 地址"}
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", &OpenListError{Code: "INVALID_URL", Message: "OpenList 服务地址仅支持 http:// 或 https:// 协议"}
	}
	if parsed.User != nil {
		return "", &OpenListError{Code: "INVALID_URL", Message: "OpenList 服务地址禁止内嵌账号密码，请通过鉴权配置字段单独填写"}
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", &OpenListError{Code: "INVALID_URL", Message: "OpenList 服务地址不能包含查询参数或锚点片段"}
	}
	cleanPath := strings.TrimRight(parsed.Path, "/")
	return parsed.Scheme + "://" + parsed.Host + cleanPath, nil
}

// NormalizeOpenListPath 统一为 `/` 开头的 POSIX 路径，拦截空字节、换行与目录穿越。
func NormalizeOpenListPath(input string) (string, error) {
	if strings.ContainsRune(input, '\x00') || strings.ContainsAny(input, "\r\n") {
		return "", &OpenListError{Code: "INVALID_PATH", Message: "OpenList 路径包含非法控制字符"}
	}
	unified := strings.ReplaceAll(strings.TrimSpace(input), "\\", "/")
	if unified == "" || unified == "/" {
		return "/", nil
	}
	parts := strings.Split(unified, "/")
	clean := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" {
			continue
		}
		if seg == "." || seg == ".." {
			return "", &OpenListError{Code: "INVALID_PATH", Message: "OpenList 路径不能包含 . 或 .. 目录穿越段"}
		}
		clean = append(clean, seg)
	}
	if len(clean) == 0 {
		return "/", nil
	}
	return "/" + strings.Join(clean, "/"), nil
}

// JoinOpenListPath 安全拼接 OpenList 基础路径与子路径段。
func JoinOpenListPath(base string, subs ...string) (string, error) {
	parts := make([]string, 0, len(subs)+4)
	push := func(raw string) error {
		if strings.ContainsRune(raw, '\x00') || strings.ContainsAny(raw, "\r\n") {
			return &OpenListError{Code: "INVALID_PATH", Message: "OpenList 路径包含非法控制字符"}
		}
		for _, seg := range strings.Split(strings.ReplaceAll(raw, "\\", "/"), "/") {
			if seg == "" || seg == "." {
				continue
			}
			if seg == ".." {
				return &OpenListError{Code: "INVALID_PATH", Message: fmt.Sprintf("OpenList 路径包含非法目录穿越（..）：%s", raw)}
			}
			parts = append(parts, seg)
		}
		return nil
	}
	if err := push(base); err != nil {
		return "", err
	}
	for _, sub := range subs {
		if err := push(sub); err != nil {
			return "", err
		}
	}
	return "/" + strings.Join(parts, "/"), nil
}

// SplitOpenListPath 将 OpenList 文件路径拆分为目录路径与文件名。
func SplitOpenListPath(raw string) (dirPath, fileName string, err error) {
	norm, err := NormalizeOpenListPath(raw)
	if err != nil {
		return "", "", err
	}
	if norm == "/" {
		return "", "", &OpenListError{Code: "INVALID_PATH", Message: "OpenList 文件路径不能指向根目录"}
	}
	idx := strings.LastIndex(norm, "/")
	if idx <= 0 {
		return "/", norm[1:], nil
	}
	return norm[:idx], norm[idx+1:], nil
}

// AlignOpenListPath 智能对齐 OpenList 挂载根与网盘相对/绝对路径，自动消除重复挂载前缀。
func AlignOpenListPath(mountPath, remotePath string) (string, error) {
	normMount, err := NormalizeOpenListPath(mountPath)
	if err != nil {
		return "", err
	}
	normRemote, err := NormalizeOpenListPath(remotePath)
	if err != nil {
		return "", err
	}
	if normMount == "/" {
		return normRemote, nil
	}
	if normRemote == "/" {
		return normMount, nil
	}
	if normRemote == normMount || strings.HasPrefix(normRemote, normMount+"/") {
		return normRemote, nil
	}
	mountSegs := strings.Split(strings.TrimPrefix(normMount, "/"), "/")
	remoteSegs := strings.Split(strings.TrimPrefix(normRemote, "/"), "/")
	// 检查远端路径开头是否与挂载路径尾部存在重叠段，避免拼接出 /115/媒体/媒体/电影
	maxOverlap := len(mountSegs)
	if len(remoteSegs) < maxOverlap {
		maxOverlap = len(remoteSegs)
	}
	for overlap := maxOverlap; overlap > 0; overlap-- {
		matched := true
		for i := 0; i < overlap; i++ {
			if !strings.EqualFold(mountSegs[len(mountSegs)-overlap+i], remoteSegs[i]) {
				matched = false
				break
			}
		}
		if matched {
			merged := append(append([]string{}, mountSegs...), remoteSegs[overlap:]...)
			return "/" + strings.Join(merged, "/"), nil
		}
	}
	return normMount + normRemote, nil
}

// ShouldIgnoreOpenListEntry 判断是否属于隐藏项或回收站/NAS 索引目录。
func ShouldIgnoreOpenListEntry(name string) bool {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || strings.HasPrefix(trimmed, ".") {
		return true
	}
	_, ignored := ignoredOpenListEntryNames[strings.ToLower(trimmed)]
	return ignored
}

// RedactOpenListSecrets 对文本中的明文令牌、密码与敏感头/字段执行严格脱敏。
func RedactOpenListSecrets(text string, secrets []string) string {
	out := text
	seen := make(map[string]struct{}, len(secrets)*2)
	cands := make([]string, 0, len(secrets)*2)
	addCand := func(s string) {
		s = strings.TrimSpace(s)
		if s == "" {
			return
		}
		if _, ok := seen[s]; !ok {
			seen[s] = struct{}{}
			cands = append(cands, s)
		}
		enc := url.QueryEscape(s)
		if enc != "" && enc != s {
			if _, ok := seen[enc]; !ok {
				seen[enc] = struct{}{}
				cands = append(cands, enc)
			}
		}
	}
	for _, s := range secrets {
		addCand(s)
	}
	sort.Slice(cands, func(i, j int) bool { return len(cands[i]) > len(cands[j]) })
	for _, s := range cands {
		out = strings.ReplaceAll(out, s, "[REDACTED]")
	}
	return redactCommonAuthPatterns(out)
}

var reOpenListBearer = regexp.MustCompile(`(?i)(bearer\s+)([^\s"';,}\]]+)`)

func redactCommonAuthPatterns(s string) string {
	// 循环脱敏文本中全部 Bearer 令牌以及查询参数中的敏感字段。
	s = reOpenListBearer.ReplaceAllString(s, "${1}[REDACTED]")
	for _, key := range []string{"token=", "password=", "pwd=", "access_token=", "secret="} {
		offset := 0
		for offset < len(s) {
			l := strings.ToLower(s[offset:])
			rel := strings.Index(l, key)
			if rel < 0 {
				break
			}
			pos := offset + rel
			valStart := pos + len(key)
			if strings.HasPrefix(s[valStart:], "[REDACTED]") {
				offset = valStart + len("[REDACTED]")
				continue
			}
			valEnd := valStart
			for valEnd < len(s) && !strings.ContainsRune("&# \t\r\n,;'\"}]", rune(s[valEnd])) {
				valEnd++
			}
			if valEnd == valStart {
				offset = valStart
				continue
			}
			s = s[:valStart] + "[REDACTED]" + s[valEnd:]
			offset = valStart + len("[REDACTED]")
		}
	}
	return s
}

func snippetRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max])
}

func urlOrigin(u *url.URL) string {
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
}

func validateDownloadURL(raw, baseHref string) (*url.URL, error) {
	base, err := url.Parse(baseHref)
	if err != nil {
		return nil, &OpenListError{Code: "INVALID_URL", Message: "OpenList 基础地址无效"}
	}
	rel, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return nil, &OpenListError{Code: "INVALID_URL", Message: "OpenList 返回的下载地址无效"}
	}
	resolved := base.ResolveReference(rel)
	scheme := strings.ToLower(resolved.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, &OpenListError{Code: "INVALID_URL", Message: "OpenList 下载地址仅允许 http:// 或 https:// 协议"}
	}
	if resolved.User != nil {
		return nil, &OpenListError{Code: "INVALID_URL", Message: "OpenList 下载地址不允许内嵌账号密码"}
	}
	return resolved, nil
}

// OpenListClient 实现 OpenList v3/v4（兼容 AList v3）安全 REST 客户端。
type OpenListClient struct {
	baseURL         string
	baseOrigin      string
	authMode        string
	staticToken     string
	username        string
	password        string
	timeout         time.Duration
	downloadTimeout time.Duration
	transport       http.RoundTripper

	mu          sync.Mutex
	cachedJWT   string
	knownJWTs   []string
	loginFlight *loginCall
}

type loginCall struct {
	done  chan struct{}
	token string
	err   error
}

// NewOpenListClient 创建 OpenList 客户端，构造时即校验服务地址合法性。
func NewOpenListClient(cfg OpenListConfig) (*OpenListClient, error) {
	baseURL, err := ValidateOpenListBaseURL(cfg.BaseURL)
	if err != nil {
		return nil, err
	}
	parsed, _ := url.Parse(baseURL)
	mode := strings.ToLower(strings.TrimSpace(cfg.AuthMode))
	if mode == "" {
		if strings.TrimSpace(cfg.Token) != "" {
			mode = AuthModeToken
		} else {
			mode = AuthModePassword
		}
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = defaultOpenListTimeout
	}
	dlTimeout := cfg.DownloadTimeout
	if dlTimeout <= 0 {
		dlTimeout = defaultOpenListDownloadTimeout
	}
	var tr http.RoundTripper = http.DefaultTransport
	if cfg.HTTPClient != nil && cfg.HTTPClient.Transport != nil {
		tr = cfg.HTTPClient.Transport
	}
	return &OpenListClient{
		baseURL:         baseURL,
		baseOrigin:      urlOrigin(parsed),
		authMode:        mode,
		staticToken:     strings.TrimSpace(cfg.Token),
		username:        strings.TrimSpace(cfg.Username),
		password:        cfg.Password,
		timeout:         timeout,
		downloadTimeout: dlTimeout,
		transport:       tr,
	}, nil
}

// BaseURL 返回校验归一化后的 OpenList 服务根地址。
func (c *OpenListClient) BaseURL() string {
	return c.baseURL
}

func (c *OpenListClient) sanitize(text string) string {
	c.mu.Lock()
	secrets := make([]string, 0, len(c.knownJWTs)+3)
	if c.staticToken != "" {
		secrets = append(secrets, c.staticToken)
	}
	if c.password != "" {
		secrets = append(secrets, c.password)
	}
	if c.cachedJWT != "" {
		secrets = append(secrets, c.cachedJWT)
	}
	secrets = append(secrets, c.knownJWTs...)
	c.mu.Unlock()
	return RedactOpenListSecrets(text, secrets)
}

func (c *OpenListClient) rememberJWT(tok string) {
	if tok == "" {
		return
	}
	if len(c.knownJWTs) >= 16 {
		c.knownJWTs = c.knownJWTs[1:]
	}
	c.knownJWTs = append(c.knownJWTs, tok)
}

// newNoFollowClient 构建不自动跟跳转的 HTTP 客户端，统一防止 3xx 泄露 Authorization。
func (c *OpenListClient) newNoFollowClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Transport: c.transport,
		Timeout:   timeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func (c *OpenListClient) resolveToken(ctx context.Context, failedToken string) (string, error) {
	if c.authMode == AuthModeToken {
		if c.staticToken == "" {
			return "", &OpenListError{Code: "AUTH_FAILED", Message: "未配置 OpenList 访问令牌"}
		}
		return c.staticToken, nil
	}

	c.mu.Lock()
	if failedToken != "" {
		if c.cachedJWT != "" && c.cachedJWT != failedToken {
			tok := c.cachedJWT
			c.mu.Unlock()
			return tok, nil
		}
		if c.cachedJWT == failedToken {
			c.cachedJWT = ""
		}
	} else if c.cachedJWT != "" {
		tok := c.cachedJWT
		c.mu.Unlock()
		return tok, nil
	}
	if c.username == "" || c.password == "" {
		c.mu.Unlock()
		return "", &OpenListError{Code: "AUTH_FAILED", Message: "账号密码模式下必须填写 OpenList 用户名与密码"}
	}
	if c.loginFlight != nil {
		flight := c.loginFlight
		c.mu.Unlock()
		select {
		case <-flight.done:
			return flight.token, flight.err
		case <-ctx.Done():
			return "", &OpenListError{Code: "TIMEOUT", Message: "等待 OpenList 登录超时"}
		}
	}
	flight := &loginCall{done: make(chan struct{})}
	c.loginFlight = flight
	c.mu.Unlock()

	tok, err := c.loginWithPassword(ctx)

	c.mu.Lock()
	if err == nil && tok != "" {
		c.cachedJWT = tok
		c.rememberJWT(tok)
	}
	flight.token = tok
	flight.err = err
	close(flight.done)
	if c.loginFlight == flight {
		c.loginFlight = nil
	}
	c.mu.Unlock()
	return tok, err
}

func (c *OpenListClient) loginWithPassword(ctx context.Context) (string, error) {
	payload, _ := json.Marshal(map[string]string{
		"username": c.username,
		"password": c.password,
	})
	env, err := c.rawJSONRequest(ctx, http.MethodPost, "/api/auth/login", payload, "")
	if err != nil {
		return "", err
	}
	var data struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(env.Data, &data); err != nil || strings.TrimSpace(data.Token) == "" {
		return "", &OpenListError{Code: "AUTH_FAILED", Message: "OpenList 登录响应未返回有效 JWT 令牌"}
	}
	return strings.TrimSpace(data.Token), nil
}

func (c *OpenListClient) rawJSONRequest(ctx context.Context, method, apiPath string, body []byte, token string) (*openListEnvelope, error) {
	var bodyReader io.Reader
	if len(body) > 0 {
		bodyReader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+apiPath, bodyReader)
	if err != nil {
		return nil, &OpenListError{Code: "INVALID_URL", Message: "构造 OpenList 请求失败：" + c.sanitize(err.Error())}
	}
	if len(body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", token)
	}
	client := c.newNoFollowClient(c.timeout)
	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, &OpenListError{Code: "TIMEOUT", Message: fmt.Sprintf("请求 OpenList 超时（%s）", c.timeout)}
		}
		return nil, &OpenListError{Code: "NETWORK_ERROR", Message: "请求 OpenList 网络失败：" + c.sanitize(err.Error())}
	}
	defer resp.Body.Close()

	// 防 3xx 泄露 Token：API 接口不跟随重定向，真实透传重定向状态与脱敏 Location
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		loc := c.sanitize(resp.Header.Get("Location"))
		if loc == "" {
			return nil, &OpenListError{
				Code:       "HTTP_ERROR",
				Message:    fmt.Sprintf("OpenList 接口返回重定向（HTTP %d），已拒绝跟随以防泄露令牌", resp.StatusCode),
				StatusCode: resp.StatusCode,
			}
		}
		return nil, &OpenListError{
			Code:       "HTTP_ERROR",
			Message:    fmt.Sprintf("OpenList 接口返回重定向（HTTP %d -> %s），已拒绝跟随以防泄露令牌", resp.StatusCode, loc),
			StatusCode: resp.StatusCode,
		}
	}

	rawBytes, err := io.ReadAll(io.LimitReader(resp.Body, 8*1024*1024))
	if err != nil {
		return nil, &OpenListError{Code: "NETWORK_ERROR", Message: "读取 OpenList 响应失败：" + c.sanitize(err.Error())}
	}
	rawText := string(rawBytes)
	snippet := snippetRunes(c.sanitize(strings.TrimSpace(rawText)), maxErrorSnippetRunes)

	var env openListEnvelope
	hasJSON := len(strings.TrimSpace(rawText)) > 0 && json.Unmarshal(rawBytes, &env) == nil

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		apiCode := 0
		if hasJSON && env.Code != nil {
			apiCode = *env.Code
		}
		msg := snippet
		if hasJSON && strings.TrimSpace(env.Message) != "" {
			msg = c.sanitize(strings.TrimSpace(env.Message))
		}
		if msg == "" {
			msg = resp.Status
		}
		code := "HTTP_ERROR"
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden || apiCode == 401 || apiCode == 403 {
			code = "AUTH_FAILED"
		}
		return nil, &OpenListError{
			Code:       code,
			Message:    fmt.Sprintf("OpenList 接口请求失败（HTTP %d）：%s", resp.StatusCode, msg),
			StatusCode: resp.StatusCode,
			APICode:    apiCode,
		}
	}

	if !hasJSON {
		if snippet == "" {
			snippet = "(空响应)"
		}
		return nil, &OpenListError{
			Code:       "INVALID_RESPONSE",
			Message:    "OpenList 返回了无法解析的非 JSON 响应：" + snippet,
			StatusCode: resp.StatusCode,
		}
	}

	apiCode := 200
	if env.Code != nil {
		apiCode = *env.Code
	}
	if apiCode != 200 {
		msg := c.sanitize(strings.TrimSpace(env.Message))
		if msg == "" {
			msg = fmt.Sprintf("错误码 %d", apiCode)
		}
		code := "API_ERROR"
		if apiCode == 401 || apiCode == 403 {
			code = "AUTH_FAILED"
		}
		return nil, &OpenListError{
			Code:       code,
			Message:    fmt.Sprintf("OpenList 接口返回错误（code=%d）：%s", apiCode, msg),
			StatusCode: resp.StatusCode,
			APICode:    apiCode,
		}
	}
	return &env, nil
}

func (c *OpenListClient) authJSONRequest(ctx context.Context, method, apiPath string, body []byte) (*openListEnvelope, error) {
	tok, err := c.resolveToken(ctx, "")
	if err != nil {
		return nil, err
	}
	env, err := c.rawJSONRequest(ctx, method, apiPath, body, tok)
	if err == nil {
		return env, nil
	}
	var olErr *OpenListError
	if c.authMode == AuthModePassword && errors.As(err, &olErr) && olErr.Code == "AUTH_FAILED" && (olErr.StatusCode == 401 || olErr.APICode == 401) {
		fresh, rErr := c.resolveToken(ctx, tok)
		if rErr != nil {
			return nil, rErr
		}
		return c.rawJSONRequest(ctx, method, apiPath, body, fresh)
	}
	return nil, err
}

// TestConnection 执行连通性验证：优先 /api/me，404/405 回退 /api/fs/list，报错真实透传。
func (c *OpenListClient) TestConnection(ctx context.Context) OpenListTestResult {
	var username string
	meVerified := false
	env, err := c.authJSONRequest(ctx, http.MethodGet, "/api/me", nil)
	if err == nil {
		meVerified = true
		var me struct {
			Username string `json:"username"`
		}
		if json.Unmarshal(env.Data, &me) == nil {
			username = strings.TrimSpace(me.Username)
		}
	} else {
		var olErr *OpenListError
		canFallback := errors.As(err, &olErr) && (olErr.StatusCode == 404 || olErr.StatusCode == 405 || olErr.APICode == 404 || olErr.APICode == 405)
		if !canFallback {
			return OpenListTestResult{OK: false, Message: c.sanitize(err.Error())}
		}
	}

	rootList, err := c.ListDirectory(ctx, "/", OpenListListOptions{Page: 1, PerPage: 20})
	if err != nil {
		return OpenListTestResult{OK: false, Message: c.sanitize(err.Error())}
	}
	msg := fmt.Sprintf("连接 OpenList 成功（目录列表验证通过），根目录发现 %d 个可见项", len(rootList.Items))
	if meVerified {
		msg = fmt.Sprintf("连接 OpenList 成功，根目录发现 %d 个可见项", len(rootList.Items))
	}
	return OpenListTestResult{
		OK:        true,
		Message:   msg,
		Username:  username,
		RootCount: len(rootList.Items),
	}
}

// ListDirectory 浏览指定目录的一页内容，自动过滤隐藏项与回收站目录。
func (c *OpenListClient) ListDirectory(ctx context.Context, dirPath string, opts OpenListListOptions) (*OpenListListResult, error) {
	normPath, err := NormalizeOpenListPath(dirPath)
	if err != nil {
		return nil, err
	}
	page := opts.Page
	if page < 1 {
		page = 1
	}
	perPage := opts.PerPage
	if perPage < 1 {
		perPage = 100
	} else if perPage > 1000 {
		perPage = 1000
	}
	body, _ := json.Marshal(map[string]any{
		"path":     normPath,
		"password": opts.Password,
		"page":     page,
		"per_page": perPage,
		"refresh":  opts.Refresh,
	})
	env, err := c.authJSONRequest(ctx, http.MethodPost, "/api/fs/list", body)
	if err != nil {
		return nil, err
	}
	var data rawOpenListListData
	if len(env.Data) > 0 && string(env.Data) != "null" {
		if err := json.Unmarshal(env.Data, &data); err != nil {
			return nil, &OpenListError{Code: "INVALID_RESPONSE", Message: "解析 OpenList 目录列表响应失败：" + c.sanitize(err.Error())}
		}
	}
	items := make([]OpenListFileItem, 0, len(data.Content))
	for _, r := range data.Content {
		if ShouldIgnoreOpenListEntry(r.Name) {
			continue
		}
		sz := r.Size
		if sz < 0 {
			sz = 0
		}
		items = append(items, OpenListFileItem{
			Name:     r.Name,
			IsDir:    r.IsDir,
			Size:     sz,
			Modified: r.Modified,
			Sign:     r.Sign,
		})
	}
	total := data.Total
	if total < 0 {
		total = len(items)
	}
	return &OpenListListResult{
		Path:     normPath,
		Items:    items,
		Total:    total,
		Page:     page,
		PerPage:  perPage,
		Provider: data.Provider,
	}, nil
}

// GetFileInfo 查询单个文件或目录元数据。
func (c *OpenListClient) GetFileInfo(ctx context.Context, filePath, password string) (*OpenListFileInfo, error) {
	normPath, err := NormalizeOpenListPath(filePath)
	if err != nil {
		return nil, err
	}
	body, _ := json.Marshal(map[string]string{
		"path":     normPath,
		"password": password,
	})
	env, err := c.authJSONRequest(ctx, http.MethodPost, "/api/fs/get", body)
	if err != nil {
		return nil, err
	}
	var r rawOpenListEntry
	if err := json.Unmarshal(env.Data, &r); err != nil || r.Name == "" {
		return nil, &OpenListError{Code: "INVALID_RESPONSE", Message: "OpenList /api/fs/get 未返回有效文件元数据"}
	}
	sz := r.Size
	if sz < 0 {
		sz = 0
	}
	return &OpenListFileInfo{
		OpenListFileItem: OpenListFileItem{
			Name:     r.Name,
			IsDir:    r.IsDir,
			Size:     sz,
			Modified: r.Modified,
			Sign:     r.Sign,
		},
		RawURL:   strings.TrimSpace(r.RawURL),
		Provider: r.Provider,
	}, nil
}

// DownloadFile 下载文件并强制执行字节上限与跨源重定向剥离 Authorization 头。
func (c *OpenListClient) DownloadFile(ctx context.Context, filePath string, maxBytes int64, password string) (*OpenListDownloadResult, error) {
	normPath, err := NormalizeOpenListPath(filePath)
	if err != nil {
		return nil, err
	}
	if normPath == "/" {
		return nil, &OpenListError{Code: "INVALID_PATH", Message: "不能直接下载根目录"}
	}
	if maxBytes <= 0 {
		maxBytes = DefaultOpenListDownloadMaxBytes
	}
	info, err := c.GetFileInfo(ctx, normPath, password)
	if err != nil {
		return nil, err
	}
	if info.IsDir {
		return nil, &OpenListError{Code: "INVALID_PATH", Message: "目标路径是目录而非文件：" + normPath}
	}
	if info.Size > maxBytes {
		return nil, &OpenListError{Code: "DOWNLOAD_TOO_LARGE", Message: fmt.Sprintf("文件体积（%d 字节）超出安全下载上限（%d 字节）", info.Size, maxBytes)}
	}
	rawTarget := info.RawURL
	if rawTarget == "" {
		segs := strings.Split(strings.TrimPrefix(normPath, "/"), "/")
		for i, seg := range segs {
			segs[i] = url.PathEscape(seg)
		}
		rawTarget = c.baseURL + "/d/" + strings.Join(segs, "/")
		if info.Sign != "" {
			rawTarget += "?sign=" + url.QueryEscape(info.Sign)
		}
	}
	curURL, err := validateDownloadURL(rawTarget, c.baseURL+"/")
	if err != nil {
		return nil, err
	}
	tok, err := c.resolveToken(ctx, "")
	if err != nil {
		return nil, err
	}

	dlCtx, cancel := context.WithTimeout(ctx, c.downloadTimeout)
	defer cancel()
	client := c.newNoFollowClient(c.downloadTimeout)

	var resp *http.Response
	for i := 0; i <= maxOpenListRedirects; i++ {
		req, rErr := http.NewRequestWithContext(dlCtx, http.MethodGet, curURL.String(), nil)
		if rErr != nil {
			return nil, &OpenListError{Code: "INVALID_URL", Message: "构造下载地址失败：" + c.sanitize(rErr.Error())}
		}
		// 仅同源请求附带 Authorization 头，跨源重定向绝不泄露令牌。
		if urlOrigin(curURL) == c.baseOrigin {
			req.Header.Set("Authorization", tok)
		}
		resp, err = client.Do(req)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) || errors.Is(dlCtx.Err(), context.DeadlineExceeded) {
				return nil, &OpenListError{Code: "TIMEOUT", Message: fmt.Sprintf("下载 OpenList 文件超时（%s）", c.downloadTimeout)}
			}
			return nil, &OpenListError{Code: "NETWORK_ERROR", Message: "下载 OpenList 文件网络失败：" + c.sanitize(err.Error())}
		}
		if resp.StatusCode == 301 || resp.StatusCode == 302 || resp.StatusCode == 303 || resp.StatusCode == 307 || resp.StatusCode == 308 {
			loc := resp.Header.Get("Location")
			_ = resp.Body.Close()
			if loc == "" {
				return nil, &OpenListError{Code: "INVALID_RESPONSE", Message: "OpenList 下载重定向缺少 Location 响应头", StatusCode: resp.StatusCode}
			}
			if i == maxOpenListRedirects {
				return nil, &OpenListError{Code: "HTTP_ERROR", Message: "OpenList 下载重定向次数过多", StatusCode: resp.StatusCode}
			}
			curURL, err = validateDownloadURL(loc, curURL.String())
			if err != nil {
				return nil, err
			}
			continue
		}
		break
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		code := "HTTP_ERROR"
		if resp.StatusCode == 401 || resp.StatusCode == 403 {
			code = "AUTH_FAILED"
		}
		snippet := snippetRunes(c.sanitize(strings.TrimSpace(string(errBody))), maxErrorSnippetRunes)
		if snippet == "" {
			snippet = resp.Status
		}
		return nil, &OpenListError{
			Code:       code,
			Message:    fmt.Sprintf("下载 OpenList 文件失败（HTTP %d）：%s", resp.StatusCode, snippet),
			StatusCode: resp.StatusCode,
		}
	}
	if resp.ContentLength > maxBytes {
		return nil, &OpenListError{Code: "DOWNLOAD_TOO_LARGE", Message: fmt.Sprintf("下载响应大小（%d 字节）超出安全上限（%d 字节）", resp.ContentLength, maxBytes)}
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil {
		return nil, &OpenListError{Code: "NETWORK_ERROR", Message: "读取下载流失败：" + c.sanitize(err.Error())}
	}
	if int64(len(data)) > maxBytes {
		return nil, &OpenListError{Code: "DOWNLOAD_TOO_LARGE", Message: fmt.Sprintf("下载文件实际大小超出安全上限（%d 字节）", maxBytes)}
	}
	fileName := info.Name
	if fileName == "" {
		fileName = path.Base(normPath)
	}
	return &OpenListDownloadResult{
		Data:        data,
		Size:        int64(len(data)),
		ContentType: resp.Header.Get("Content-Type"),
		FileName:    fileName,
	}, nil
}

// RemoveFiles 调用 OpenList /api/fs/remove 删除指定目录下的单层文件名。
func (c *OpenListClient) RemoveFiles(ctx context.Context, dirPath string, names []string) error {
	normDir, err := NormalizeOpenListPath(dirPath)
	if err != nil {
		return err
	}
	if len(names) == 0 {
		return nil
	}
	clean := make([]string, 0, len(names))
	for _, raw := range names {
		name := strings.TrimSpace(raw)
		if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\\x00") {
			return &OpenListError{Code: "INVALID_PATH", Message: "待删除文件名非法，已拒绝执行：" + c.sanitize(raw)}
		}
		clean = append(clean, name)
	}
	body, _ := json.Marshal(map[string]any{
		"dir":   normDir,
		"names": clean,
	})
	_, err = c.authJSONRequest(ctx, http.MethodPost, "/api/fs/remove", body)
	return err
}

// DirIndexRecord 保存单个子目录的索引快照，供同步扫描跳过未变更目录。
type DirIndexRecord struct {
	DirPath     string             `json:"dirPath"`
	DirModified string             `json:"dirModified"`
	Entries     []OpenListFileItem `json:"entries"`
	IndexedAt   time.Time          `json:"indexedAt"`
}

// DirIndexCache 线程安全的目录环境特征缓存，基于 dir_modified 与 TTL 跳过未变更子目录。
type DirIndexCache struct {
	mu            sync.RWMutex
	ttl           time.Duration
	noModifiedTTL time.Duration
	records       map[string]DirIndexRecord // key = mappingID + "\x00" + normDir
}

// NewDirIndexCache 创建目录索引缓存。
func NewDirIndexCache(ttl, noModifiedTTL time.Duration) *DirIndexCache {
	if ttl <= 0 {
		ttl = defaultDirIndexTTL
	}
	if noModifiedTTL <= 0 {
		noModifiedTTL = defaultDirIndexNoModifiedTTL
	}
	return &DirIndexCache{
		ttl:           ttl,
		noModifiedTTL: noModifiedTTL,
		records:       make(map[string]DirIndexRecord),
	}
}

func dirIndexKey(mappingID, dirPath string) string {
	return mappingID + "\x00" + dirPath
}

// Lookup 判断子目录是否可安全复用本地索引；命中返回副本与 true。
func (d *DirIndexCache) Lookup(mappingID, dirPath, parentModified string, now time.Time, forceRefresh bool) (DirIndexRecord, bool) {
	if d == nil || forceRefresh {
		return DirIndexRecord{}, false
	}
	norm, err := NormalizeOpenListPath(dirPath)
	if err != nil {
		return DirIndexRecord{}, false
	}
	d.mu.RLock()
	rec, ok := d.records[dirIndexKey(mappingID, norm)]
	d.mu.RUnlock()
	if !ok {
		return DirIndexRecord{}, false
	}
	age := now.Sub(rec.IndexedAt)
	if age < 0 {
		return DirIndexRecord{}, false
	}
	pm := strings.TrimSpace(parentModified)
	if pm != "" {
		if rec.DirModified == pm && age < d.ttl {
			return cloneDirRecord(rec), true
		}
		return DirIndexRecord{}, false
	}
	if age < d.noModifiedTTL {
		return cloneDirRecord(rec), true
	}
	return DirIndexRecord{}, false
}

// Put 写入或更新子目录索引快照。
func (d *DirIndexCache) Put(mappingID string, rec DirIndexRecord) {
	if d == nil {
		return
	}
	norm, err := NormalizeOpenListPath(rec.DirPath)
	if err != nil {
		return
	}
	rec.DirPath = norm
	rec.DirModified = strings.TrimSpace(rec.DirModified)
	d.mu.Lock()
	d.records[dirIndexKey(mappingID, norm)] = cloneDirRecord(rec)
	d.mu.Unlock()
}

func cloneDirRecord(r DirIndexRecord) DirIndexRecord {
	entries := make([]OpenListFileItem, len(r.Entries))
	copy(entries, r.Entries)
	r.Entries = entries
	return r
}
