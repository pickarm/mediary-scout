package providers

import (
	"bytes"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 资源类型常量（与六盘统一注册表保持一致）。
const (
	ResourceType115     = "115"
	ResourceTypeQuark   = "quark"
	ResourceTypeUC      = "uc"
	ResourceTypeGuangYa = "guangya"
	ResourceTypeTianyi  = "tianyi"
	ResourceType123     = "123"
	ResourceTypeMagnet  = "magnet"
)

const (
	defaultProviderTimeout     = 20 * time.Second
	defaultHaiSouTimeout       = 15 * time.Second
	defaultHaiSouEndpoint      = "https://apiok.us/api/b9d1/search"
	defaultPanSouConcurrency   = 2
	defaultPanSouMaxAttempts   = 4
	defaultPanSouPollInterval  = 2500 * time.Millisecond
	haiSouCreditsExhaustedCode = 1005
	maxProviderResponseBytes   = 8 * 1024 * 1024
)

var (
	allHaiSouPlatforms = []string{
		ResourceTypeQuark,
		ResourceTypeUC,
		ResourceType115,
		ResourceTypeTianyi,
		ResourceType123,
		ResourceTypeGuangYa,
	}

	rePan115Share   = regexp.MustCompile(`^https?://(?:www\.)?115(?:cdn)?\.com/s/([A-Za-z0-9]+)(?:/?(?:\?|$))`)
	reQuarkShare    = regexp.MustCompile(`^https?://pan\.quark\.cn/s/([0-9A-Za-z]+)(?:/?(?:\?|$))`)
	reUCShare       = regexp.MustCompile(`^https?://drive\.uc\.cn/s/([0-9A-Za-z]+)(?:/?(?:\?|$))`)
	rePan123Share   = regexp.MustCompile(`^https?://(?:www\.)?123(?:684|865|912|pan)\.(?:com|cn)/s/([0-9A-Za-z_-]+)(?:/?(?:\?|$))`)
	reTianyiShareT  = regexp.MustCompile(`^https?://cloud\.189\.cn/t/([0-9A-Za-z]+)(?:/?(?:\?|$))`)
	reTianyiShareW  = regexp.MustCompile(`^https?://cloud\.189\.cn/web/share\?`)
	reGuangYaShare  = regexp.MustCompile(`^https?://(?:www\.)?guangyapan\.com/s/([0-9A-Za-z_-]+)(?:/?(?:\?|$))`)
	reMagnetBTIH    = regexp.MustCompile(`(?i)urn:btih:([0-9a-z]+)`)
	reHTMLTag       = regexp.MustCompile(`<[^>]*>`)
	reInlinePwdText = regexp.MustCompile(`(?i)(?:提取码|访问码|密码|pwd|passcode|code)\s*[:：=]?\s*([0-9A-Za-z]{4,8})`)
)

// SourceHealthStatus 描述资源源单次搜索的健康状态。
type SourceHealthStatus string

const (
	SourceHealthHealthy     SourceHealthStatus = "healthy"
	SourceHealthUnreachable SourceHealthStatus = "unreachable"
	SourceHealthProtocolErr SourceHealthStatus = "protocol_error"
	SourceHealthRequestErr  SourceHealthStatus = "request_error"
)

// SourceHealth 记录单个资源源本次搜索的结果与诊断信息。
type SourceHealth struct {
	Source     string             `json:"source"`
	Status     SourceHealthStatus `json:"status"`
	Count      int                `json:"count"`
	DurationMs int64              `json:"durationMs"`
	Error      string             `json:"error,omitempty"`
}

// ResourceCandidate 是各资源源统一输出的标准候选条目。
type ResourceCandidate struct {
	ID        string         `json:"id"`
	Title     string         `json:"title"`
	Type      string         `json:"type"`
	Source    string         `json:"source"`
	Provider  string         `json:"provider"`
	URL       string         `json:"url"`
	Password  string         `json:"password,omitempty"`
	InfoHash  string         `json:"infoHash,omitempty"`
	Datetime  string         `json:"datetime,omitempty"`
	RawType   string         `json:"rawType,omitempty"`
	Seeders   *int           `json:"seeders,omitempty"`
	SizeBytes int64          `json:"sizeBytes,omitempty"`
	FileCount int            `json:"fileCount,omitempty"`
	Extra     map[string]any `json:"extra,omitempty"`
}

// ResourceSource 是基础资源检索源统一接口。
type ResourceSource interface {
	Name() string
	Search(ctx context.Context, query string, allowedTypes []string) ([]ResourceCandidate, error)
}

// SearchAggregateResult 汇总多源并发检索的候选列表与各源健康报告。
type SearchAggregateResult struct {
	Query      string              `json:"query"`
	Candidates []ResourceCandidate `json:"candidates"`
	Health     []SourceHealth      `json:"health"`
}

// SplitShareURLAndPassword 分离分享链接与提取码（优先保留显式提取码，其次从 URL 查询参数或附加文本提取）。
func SplitShareURLAndPassword(rawURL, explicitPwd string) (cleanURL string, password string) {
	trimmed := strings.TrimSpace(rawURL)
	password = strings.TrimSpace(explicitPwd)
	if trimmed == "" {
		return "", password
	}

	// 若文本中夹带「提取码: xxxx」尾缀，先抽出密码并裁掉附加说明。
	urlPart := trimmed
	if idx := strings.IndexAny(trimmed, " \t\r\n"); idx > 0 {
		urlPart = trimmed[:idx]
		tail := trimmed[idx:]
		if password == "" {
			if m := reInlinePwdText.FindStringSubmatch(tail); len(m) == 2 {
				password = strings.TrimSpace(m[1])
			}
		}
	}

	if strings.HasPrefix(strings.ToLower(urlPart), "magnet:") {
		return urlPart, password
	}

	noFragment := strings.SplitN(urlPart, "#", 2)[0]
	parsed, err := url.Parse(noFragment)
	if err != nil {
		return noFragment, password
	}

	q := parsed.Query()
	for _, key := range []string{"pwd", "passcode", "password", "accessCode", "code"} {
		// 对天翼 web/share?code=xxx，code 是分享码而非提取码，不能删掉也不能当作密码。
		if key == "code" && strings.EqualFold(parsed.Hostname(), "cloud.189.cn") && strings.HasPrefix(parsed.Path, "/web/share") {
			continue
		}
		if val := strings.TrimSpace(q.Get(key)); val != "" {
			if password == "" {
				password = val
			}
			q.Del(key)
		}
	}
	parsed.RawQuery = q.Encode()
	return parsed.String(), password
}

// ParseShareURL 按严格域名与路径形状识别网盘链接类型与提取码，杜绝仿冒域名。
func ParseShareURL(rawURL string) (resourceType string, shareCode string, password string, ok bool) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", "", "", false
	}
	if strings.HasPrefix(strings.ToLower(trimmed), "magnet:") {
		hash := ""
		if m := reMagnetBTIH.FindStringSubmatch(trimmed); len(m) == 2 {
			hash = strings.ToLower(m[1])
		}
		return ResourceTypeMagnet, hash, "", true
	}

	noFragment := strings.SplitN(trimmed, "#", 2)[0]
	if m := rePan115Share.FindStringSubmatch(noFragment); len(m) == 2 {
		_, pwd := SplitShareURLAndPassword(noFragment, "")
		return ResourceType115, m[1], pwd, true
	}
	if m := reQuarkShare.FindStringSubmatch(noFragment); len(m) == 2 {
		_, pwd := SplitShareURLAndPassword(noFragment, "")
		return ResourceTypeQuark, m[1], pwd, true
	}
	if m := reUCShare.FindStringSubmatch(noFragment); len(m) == 2 {
		_, pwd := SplitShareURLAndPassword(noFragment, "")
		return ResourceTypeUC, m[1], pwd, true
	}
	if m := rePan123Share.FindStringSubmatch(noFragment); len(m) == 2 {
		_, pwd := SplitShareURLAndPassword(noFragment, "")
		return ResourceType123, m[1], pwd, true
	}
	if m := reTianyiShareT.FindStringSubmatch(noFragment); len(m) == 2 {
		_, pwd := SplitShareURLAndPassword(noFragment, "")
		return ResourceTypeTianyi, m[1], pwd, true
	}
	if reTianyiShareW.MatchString(noFragment) {
		if parsed, err := url.Parse(noFragment); err == nil {
			code := strings.TrimSpace(parsed.Query().Get("code"))
			if code != "" && isAlphaNum(code) {
				pwd := strings.TrimSpace(parsed.Query().Get("accessCode"))
				if pwd == "" {
					pwd = strings.TrimSpace(parsed.Query().Get("pwd"))
				}
				return ResourceTypeTianyi, code, pwd, true
			}
		}
	}
	if m := reGuangYaShare.FindStringSubmatch(noFragment); len(m) == 2 {
		_, pwd := SplitShareURLAndPassword(noFragment, "")
		return ResourceTypeGuangYa, m[1], pwd, true
	}
	return "", "", "", false
}

// ClassifyResourceURL 仅根据 URL 形状返回受支持的资源类型（不信任上游自报类型）。
func ClassifyResourceURL(_ string, rawURL string) string {
	t, _, _, ok := ParseShareURL(rawURL)
	if !ok {
		return ""
	}
	return t
}

func isAlphaNum(s string) bool {
	for _, r := range s {
		if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z')) {
			return false
		}
	}
	return len(s) > 0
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

// scrubProviderSecrets 将错误文案中可能出现的敏感密钥（原文与 URL 编码形式）替换为 ***。
func scrubProviderSecrets(msg string, secrets ...string) string {
	out := msg
	for _, raw := range secrets {
		clean := strings.TrimSpace(raw)
		if len(clean) < 4 {
			continue
		}
		out = strings.ReplaceAll(out, clean, "***")
		if enc := url.QueryEscape(clean); enc != clean {
			out = strings.ReplaceAll(out, enc, "***")
		}
	}
	return out
}

func readLimitedBody(r io.Reader, limit int64) ([]byte, error) {
	if limit <= 0 {
		limit = maxProviderResponseBytes
	}
	lr := io.LimitReader(r, limit+1)
	data, err := io.ReadAll(lr)
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("上游响应体超过上限 %d 字节", limit)
	}
	return data, nil
}

// PanSouProtocolError 表示上游返回内容不符合 PanSou 协议格式（例如填错了非 PanSou 地址）。
type PanSouProtocolError struct {
	Message string
}

func (e *PanSouProtocolError) Error() string {
	return e.Message
}

// PanSouRequestError 表示上游确实是 PanSou 协议，但返回了非零业务错误码。
type PanSouRequestError struct {
	Code    int
	Message string
}

func (e *PanSouRequestError) Error() string {
	return e.Message
}

// PanSouProvider 实现 PanSou 聚合网盘搜索源。
type PanSouProvider struct {
	BaseURL        string
	HTTPClient     *http.Client
	MaxAttempts    int
	PollInterval   time.Duration
	RequestTimeout time.Duration
	Concurrency    int
	Now            func() time.Time

	semMu sync.Mutex
	sem   chan struct{}
}

// PanSouOption 用于配置 PanSouProvider。
type PanSouOption func(*PanSouProvider)

// NewPanSouProvider 创建 PanSou 搜索源实例。
func NewPanSouProvider(baseURL string, opts ...PanSouOption) *PanSouProvider {
	p := &PanSouProvider{
		BaseURL:        strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		HTTPClient:     &http.Client{Timeout: defaultProviderTimeout},
		MaxAttempts:    defaultPanSouMaxAttempts,
		PollInterval:   defaultPanSouPollInterval,
		RequestTimeout: defaultProviderTimeout,
		Concurrency:    defaultPanSouConcurrency,
		Now:            time.Now,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(p)
		}
	}
	if p.MaxAttempts < 1 {
		p.MaxAttempts = 1
	}
	if p.Concurrency < 1 {
		p.Concurrency = 1
	}
	if p.Concurrency > 10 {
		p.Concurrency = 10
	}
	if p.HTTPClient == nil {
		p.HTTPClient = &http.Client{Timeout: p.RequestTimeout}
	}
	if p.Now == nil {
		p.Now = time.Now
	}
	return p
}

// Name 返回资源源标识。
func (p *PanSouProvider) Name() string { return "pansou" }

func (p *PanSouProvider) acquireSlot(ctx context.Context) (func(), error) {
	p.semMu.Lock()
	if p.sem == nil {
		p.sem = make(chan struct{}, p.Concurrency)
	}
	ch := p.sem
	p.semMu.Unlock()

	select {
	case ch <- struct{}{}:
		return func() { <-ch }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Search 向 PanSou 发起检索，并按允许类型过滤与去重；多轮补全直到候选数不再增长。
func (p *PanSouProvider) Search(ctx context.Context, query string, allowedTypes []string) ([]ResourceCandidate, error) {
	kw := strings.TrimSpace(query)
	if kw == "" {
		return []ResourceCandidate{}, nil
	}
	if p.BaseURL == "" {
		return nil, errors.New("未配置 PanSou 服务地址")
	}
	release, err := p.acquireSlot(ctx)
	if err != nil {
		return nil, err
	}
	defer release()

	allowed := buildAllowedTypeSet(allowedTypes)
	var best []ResourceCandidate
	var lastErr error

	for attempt := 0; attempt < p.MaxAttempts; attempt++ {
		next, err := p.fetchOnce(ctx, kw, allowed)
		if err != nil {
			lastErr = err
			break
		}
		if len(next) > len(best) {
			best = next
		} else if attempt > 0 {
			// 连续两轮候选数量稳定，提前结束轮询。
			break
		}
		if attempt < p.MaxAttempts-1 && p.PollInterval > 0 {
			timer := time.NewTimer(p.PollInterval)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
				if len(best) > 0 {
					return best, nil
				}
				return nil, ctx.Err()
			}
		}
	}

	if lastErr != nil && len(best) == 0 {
		return nil, lastErr
	}
	return best, nil
}

type panSouEnvelope struct {
	Code    *int            `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data"`
}

type panSouData struct {
	Results json.RawMessage `json:"results"`
	Total   *float64        `json:"total"`
}

type panSouResultRow struct {
	Title   string           `json:"title"`
	Channel string           `json:"channel"`
	Links   []panSouLinkItem `json:"links"`
}

type panSouLinkItem struct {
	Type     string `json:"type"`
	URL      string `json:"url"`
	Password string `json:"password"`
	Datetime string `json:"datetime"`
}

func (p *PanSouProvider) fetchOnce(ctx context.Context, keyword string, allowed map[string]bool) ([]ResourceCandidate, error) {
	reqCtx := ctx
	var cancel context.CancelFunc
	if p.RequestTimeout > 0 {
		reqCtx, cancel = context.WithTimeout(ctx, p.RequestTimeout)
		defer cancel()
	}

	payload, err := json.Marshal(map[string]string{
		"kw":  keyword,
		"res": "all",
	})
	if err != nil {
		return nil, fmt.Errorf("序列化 PanSou 请求失败: %w", err)
	}

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, p.BaseURL+"/api/search", bytes.NewReader(payload))
	if err != nil {
		return nil, fmt.Errorf("构造 PanSou 请求失败: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "mediary-scout/2.0")

	resp, err := p.HTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求 PanSou 失败: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("PanSou 搜索返回 HTTP %d", resp.StatusCode)
	}

	body, err := readLimitedBody(resp.Body, maxProviderResponseBytes)
	if err != nil {
		return nil, fmt.Errorf("读取 PanSou 响应失败: %w", err)
	}

	var env panSouEnvelope
	if err := json.Unmarshal(body, &env); err != nil {
		return nil, &PanSouProtocolError{Message: "PanSou 响应不是合法 JSON"}
	}
	if env.Code == nil {
		return nil, &PanSouProtocolError{Message: "上游响应缺少 code 字段，疑似非 PanSou 服务地址"}
	}
	if *env.Code != 0 {
		msg := strings.TrimSpace(env.Message)
		if msg == "" {
			msg = fmt.Sprintf("错误码 %d", *env.Code)
		}
		return nil, &PanSouRequestError{
			Code:    *env.Code,
			Message: fmt.Sprintf("PanSou 返回错误: %s", msg),
		}
	}

	rows, err := parsePanSouData(env.Data)
	if err != nil {
		return nil, &PanSouProtocolError{Message: err.Error()}
	}

	seen := make(map[string]bool)
	out := make([]ResourceCandidate, 0, len(rows))
	for _, row := range rows {
		for _, link := range row.Links {
			rawURL := strings.TrimSpace(link.URL)
			if rawURL == "" {
				continue
			}
			cleanURL, pwd := SplitShareURLAndPassword(rawURL, link.Password)
			resType, shareCode, urlPwd, ok := ParseShareURL(rawURL)
			if !ok {
				continue
			}
			if pwd == "" {
				pwd = urlPwd
			}
			if allowed != nil && !allowed[resType] {
				continue
			}
			dedupeKey := cleanURL
			if resType == ResourceTypeMagnet && shareCode != "" {
				dedupeKey = "magnet:" + shareCode
			}
			if seen[dedupeKey] {
				continue
			}
			seen[dedupeKey] = true

			cand := ResourceCandidate{
				ID:       candidateHashID("pansou", keyword, dedupeKey, len(out)),
				Title:    strings.TrimSpace(row.Title),
				Type:     resType,
				Source:   strings.TrimSpace(row.Channel),
				Provider: "pansou",
				URL:      cleanURL,
				Password: pwd,
				Datetime: strings.TrimSpace(link.Datetime),
				RawType:  strings.TrimSpace(link.Type),
			}
			if resType == ResourceTypeMagnet && shareCode != "" {
				cand.InfoHash = shareCode
			}
			out = append(out, cand)
		}
	}
	return out, nil
}

// parsePanSouData 严格遵循 PanSou 零命中约定：results 为 null 或省略时，若存在数值 total 则视作正常空结果。
func parsePanSouData(raw json.RawMessage) ([]panSouResultRow, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || trimmed[0] != '{' {
		return nil, errors.New("PanSou data 字段格式不合法")
	}
	var data panSouData
	if err := json.Unmarshal(trimmed, &data); err != nil {
		return nil, errors.New("PanSou data 字段解析失败")
	}
	resTrim := bytes.TrimSpace(data.Results)
	if len(resTrim) > 0 && !bytes.Equal(resTrim, []byte("null")) {
		if resTrim[0] != '[' {
			return nil, errors.New("PanSou results 字段不是数组")
		}
		var rows []panSouResultRow
		if err := json.Unmarshal(resTrim, &rows); err != nil {
			return nil, errors.New("PanSou results 条目解析失败")
		}
		return rows, nil
	}
	if data.Total != nil {
		return []panSouResultRow{}, nil
	}
	return nil, errors.New("PanSou data 既无 results 数组也无 total 字段")
}

// ProwlarrProvider 实现 Prowlarr 磁力/PT 索引源。
type ProwlarrProvider struct {
	BaseURL        string
	APIKey         string
	HTTPClient     *http.Client
	RequestTimeout time.Duration
}

// NewProwlarrProvider 创建 Prowlarr 搜索源实例。
func NewProwlarrProvider(baseURL, apiKey string, httpClient *http.Client) *ProwlarrProvider {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: defaultProviderTimeout}
	}
	return &ProwlarrProvider{
		BaseURL:        strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		APIKey:         strings.TrimSpace(apiKey),
		HTTPClient:     httpClient,
		RequestTimeout: defaultProviderTimeout,
	}
}

// Name 返回资源源标识。
func (p *ProwlarrProvider) Name() string { return "prowlarr" }

type prowlarrRelease struct {
	Title       string   `json:"title"`
	Indexer     string   `json:"indexer"`
	Protocol    string   `json:"protocol"`
	InfoHash    string   `json:"infoHash"`
	DownloadURL string   `json:"downloadUrl"`
	Seeders     *float64 `json:"seeders"`
	Size        *float64 `json:"size"`
}

// Search 向 Prowlarr 查询 torrent 磁力候选。
func (p *ProwlarrProvider) Search(ctx context.Context, query string, allowedTypes []string) ([]ResourceCandidate, error) {
	kw := strings.TrimSpace(query)
	if kw == "" {
		return []ResourceCandidate{}, nil
	}
	allowed := buildAllowedTypeSet(allowedTypes)
	if allowed != nil && !allowed[ResourceTypeMagnet] {
		return []ResourceCandidate{}, nil
	}
	if p.BaseURL == "" || p.APIKey == "" {
		return nil, errors.New("未完整配置 Prowlarr 服务地址或 API Key")
	}

	reqCtx := ctx
	var cancel context.CancelFunc
	if p.RequestTimeout > 0 {
		reqCtx, cancel = context.WithTimeout(ctx, p.RequestTimeout)
		defer cancel()
	}

	endpoint := fmt.Sprintf("%s/api/v1/search?query=%s&type=search", p.BaseURL, url.QueryEscape(kw))
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("构造 Prowlarr 请求失败: %s", scrubProviderSecrets(err.Error(), p.APIKey))
	}
	req.Header.Set("X-Api-Key", p.APIKey)
	req.Header.Set("Accept", "application/json")

	resp, err := p.HTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求 Prowlarr 失败: %s", scrubProviderSecrets(err.Error(), p.APIKey))
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("Prowlarr 搜索返回 HTTP %d", resp.StatusCode)
	}

	body, err := readLimitedBody(resp.Body, maxProviderResponseBytes)
	if err != nil {
		return nil, fmt.Errorf("读取 Prowlarr 响应失败: %w", err)
	}

	var releases []prowlarrRelease
	if err := json.Unmarshal(body, &releases); err != nil {
		return nil, errors.New("Prowlarr 响应不是合法结果数组")
	}

	seen := make(map[string]bool)
	out := make([]ResourceCandidate, 0, len(releases))
	for _, rel := range releases {
		if !strings.EqualFold(strings.TrimSpace(rel.Protocol), "torrent") {
			continue
		}
		downloadURL := strings.TrimSpace(rel.DownloadURL)
		infoHash := strings.ToLower(strings.TrimSpace(rel.InfoHash))
		var magnet string
		if infoHash != "" {
			magnet = "magnet:?xt=urn:btih:" + infoHash
		} else if strings.HasPrefix(strings.ToLower(downloadURL), "magnet:") {
			magnet = downloadURL
			if m := reMagnetBTIH.FindStringSubmatch(downloadURL); len(m) == 2 {
				infoHash = strings.ToLower(m[1])
			}
		} else {
			// 仅含 .torrent HTTP 下载地址且无 hash，无法直接用于网盘离线。
			continue
		}

		dedupeKey := infoHash
		if dedupeKey == "" {
			dedupeKey = magnet
		}
		if seen[dedupeKey] {
			continue
		}
		seen[dedupeKey] = true

		cand := ResourceCandidate{
			ID:       candidateHashID("prowlarr", kw, dedupeKey, len(out)),
			Title:    strings.TrimSpace(rel.Title),
			Type:     ResourceTypeMagnet,
			Source:   strings.TrimSpace(rel.Indexer),
			Provider: "prowlarr",
			URL:      magnet,
			InfoHash: infoHash,
		}
		if rel.Seeders != nil {
			s := int(*rel.Seeders)
			cand.Seeders = &s
		}
		if rel.Size != nil && *rel.Size >= 0 {
			cand.SizeBytes = int64(*rel.Size)
		}
		if downloadURL != "" {
			cand.Extra = map[string]any{"downloadUrl": downloadURL, "indexer": cand.Source}
		}
		out = append(out, cand)
	}
	return out, nil
}

// HaiSouProvider 实现海搜官方开放 API 多网盘搜索源。
type HaiSouProvider struct {
	APIKey         string
	Endpoint       string
	HTTPClient     *http.Client
	RequestTimeout time.Duration
	Now            func() time.Time

	mu          sync.Mutex
	exhaustedOn string
}

// NewHaiSouProvider 创建海搜搜索源实例。
func NewHaiSouProvider(apiKey string, endpoint string, httpClient *http.Client) *HaiSouProvider {
	ep := strings.TrimSpace(endpoint)
	if ep == "" {
		ep = defaultHaiSouEndpoint
	}
	if httpClient == nil {
		httpClient = &http.Client{Timeout: defaultHaiSouTimeout}
	}
	return &HaiSouProvider{
		APIKey:         strings.TrimSpace(apiKey),
		Endpoint:       ep,
		HTTPClient:     httpClient,
		RequestTimeout: defaultHaiSouTimeout,
		Now:            time.Now,
	}
}

// Name 返回资源源标识。
func (h *HaiSouProvider) Name() string { return "haisou" }

type haiSouEnvelope struct {
	Code   *int `json:"code"`
	Result struct {
		Items []haiSouItem `json:"items"`
	} `json:"result"`
}

type haiSouItem struct {
	Platform         string  `json:"platform"`
	ShareURL         string  `json:"shareUrl"`
	SharePwd         string  `json:"sharePwd"`
	Title            string  `json:"title"`
	HighlightedTitle string  `json:"highlightedTitle"`
	FileCount        float64 `json:"fileCount"`
	SizeBytes        float64 `json:"sizeBytes"`
}

// Search 向海搜开放接口检索多网盘链接；触发额度耗尽（code 1005）后自动熔断至 UTC 次日。
func (h *HaiSouProvider) Search(ctx context.Context, query string, allowedTypes []string) ([]ResourceCandidate, error) {
	kw := strings.TrimSpace(query)
	if kw == "" {
		return []ResourceCandidate{}, nil
	}
	if h.APIKey == "" {
		return nil, errors.New("未配置海搜 API Key")
	}

	nowFn := h.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	todayUTC := nowFn().UTC().Format("2006-01-02")
	h.mu.Lock()
	exhausted := h.exhaustedOn == todayUTC
	h.mu.Unlock()
	if exhausted {
		return nil, errors.New("海搜今日 API 额度已耗尽，已熔断跳过请求")
	}

	parsedEndpoint, err := url.Parse(h.Endpoint)
	if err != nil {
		return nil, errors.New("海搜接口地址格式不正确")
	}
	q := parsedEndpoint.Query()
	q.Set("apikey", h.APIKey)
	parsedEndpoint.RawQuery = q.Encode()

	allowed := buildAllowedTypeSet(allowedTypes)
	bodyMap := map[string]any{
		"query":    kw,
		"page":     1,
		"pageSize": 100,
	}
	if allowed != nil {
		var platforms []string
		for _, p := range allHaiSouPlatforms {
			if allowed[p] {
				platforms = append(platforms, p)
			}
		}
		if len(platforms) > 0 {
			bodyMap["platforms"] = platforms
		}
	}

	payload, err := json.Marshal(bodyMap)
	if err != nil {
		return nil, fmt.Errorf("序列化海搜请求失败: %w", err)
	}

	reqCtx := ctx
	var cancel context.CancelFunc
	if h.RequestTimeout > 0 {
		reqCtx, cancel = context.WithTimeout(ctx, h.RequestTimeout)
		defer cancel()
	}

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, parsedEndpoint.String(), bytes.NewReader(payload))
	if err != nil {
		return nil, fmt.Errorf("构造海搜请求失败: %s", scrubProviderSecrets(err.Error(), h.APIKey))
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := h.HTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求海搜失败: %s", scrubProviderSecrets(err.Error(), h.APIKey))
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("海搜接口返回 HTTP %d", resp.StatusCode)
	}

	rawBody, err := readLimitedBody(resp.Body, maxProviderResponseBytes)
	if err != nil {
		return nil, fmt.Errorf("读取海搜响应失败: %w", err)
	}

	var env haiSouEnvelope
	if err := json.Unmarshal(rawBody, &env); err != nil {
		return nil, errors.New("海搜响应不是合法 JSON")
	}
	if env.Code == nil {
		return nil, errors.New("海搜响应缺少 code 字段")
	}
	if *env.Code != 0 {
		if *env.Code == haiSouCreditsExhaustedCode {
			h.mu.Lock()
			h.exhaustedOn = todayUTC
			h.mu.Unlock()
			return nil, errors.New("海搜接口返回额度不足（code 1005），已熔断至 UTC 次日")
		}
		return nil, fmt.Errorf("海搜接口返回业务错误码 %d", *env.Code)
	}

	seen := make(map[string]bool)
	out := make([]ResourceCandidate, 0, len(env.Result.Items))
	for _, item := range env.Result.Items {
		platform := strings.ToLower(strings.TrimSpace(item.Platform))
		if !isSupportedHaiSouPlatform(platform) {
			continue
		}
		rawURL := strings.TrimSpace(item.ShareURL)
		if rawURL == "" {
			continue
		}
		cleanURL, pwd := SplitShareURLAndPassword(rawURL, item.SharePwd)
		resType, _, urlPwd, ok := ParseShareURL(rawURL)
		if !ok {
			continue
		}
		if pwd == "" {
			pwd = urlPwd
		}
		if allowed != nil && !allowed[resType] {
			continue
		}
		if seen[cleanURL] {
			continue
		}
		seen[cleanURL] = true

		title := strings.TrimSpace(item.Title)
		if title == "" {
			title = strings.TrimSpace(reHTMLTag.ReplaceAllString(item.HighlightedTitle, ""))
		} else {
			title = strings.TrimSpace(reHTMLTag.ReplaceAllString(title, ""))
		}

		cand := ResourceCandidate{
			ID:       candidateHashID("haisou", kw, cleanURL, len(out)),
			Title:    title,
			Type:     resType,
			Source:   "haisou",
			Provider: "haisou",
			URL:      cleanURL,
			Password: pwd,
			RawType:  platform,
		}
		if item.FileCount > 0 {
			cand.FileCount = int(item.FileCount)
		}
		if item.SizeBytes > 0 {
			cand.SizeBytes = int64(item.SizeBytes)
		}
		out = append(out, cand)
	}
	return out, nil
}

func isSupportedHaiSouPlatform(p string) bool {
	for _, item := range allHaiSouPlatforms {
		if item == p {
			return true
		}
	}
	return false
}

// SearchAllSources 并发扇出检索全部资源源，单个源故障或 panic 自动隔离降级绝不阻塞整体。
func SearchAllSources(ctx context.Context, sources []ResourceSource, query string, allowedTypes []string) SearchAggregateResult {
	result := SearchAggregateResult{
		Query:      strings.TrimSpace(query),
		Candidates: []ResourceCandidate{},
		Health:     make([]SourceHealth, len(sources)),
	}
	if len(sources) == 0 || result.Query == "" {
		return result
	}

	type sourceOutcome struct {
		idx        int
		candidates []ResourceCandidate
		health     SourceHealth
	}

	outcomes := make([]sourceOutcome, len(sources))
	var wg sync.WaitGroup
	for i, src := range sources {
		if src == nil {
			outcomes[i] = sourceOutcome{
				idx: i,
				health: SourceHealth{
					Source: "unknown",
					Status: SourceHealthUnreachable,
					Error:  "资源源实例为空",
				},
			}
			continue
		}
		wg.Add(1)
		go func(idx int, s ResourceSource) {
			defer wg.Done()
			start := time.Now()
			name := s.Name()
			defer func() {
				if rec := recover(); rec != nil {
					outcomes[idx] = sourceOutcome{
						idx: idx,
						health: SourceHealth{
							Source:     name,
							Status:     SourceHealthUnreachable,
							DurationMs: time.Since(start).Milliseconds(),
							Error:      fmt.Sprintf("资源源内部异常已隔离: %v", rec),
						},
					}
				}
			}()

			cands, err := s.Search(ctx, result.Query, allowedTypes)
			elapsed := time.Since(start).Milliseconds()
			if err != nil {
				status := SourceHealthUnreachable
				var protoErr *PanSouProtocolError
				var reqErr *PanSouRequestError
				if errors.As(err, &protoErr) {
					status = SourceHealthProtocolErr
				} else if errors.As(err, &reqErr) {
					status = SourceHealthRequestErr
				}
				outcomes[idx] = sourceOutcome{
					idx: idx,
					health: SourceHealth{
						Source:     name,
						Status:     status,
						DurationMs: elapsed,
						Error:      err.Error(),
					},
				}
				return
			}
			outcomes[idx] = sourceOutcome{
				idx:        idx,
				candidates: cands,
				health: SourceHealth{
					Source:     name,
					Status:     SourceHealthHealthy,
					Count:      len(cands),
					DurationMs: elapsed,
				},
			}
		}(i, src)
	}
	wg.Wait()

	seen := make(map[string]bool)
	for i, out := range outcomes {
		result.Health[i] = out.health
		for _, c := range out.candidates {
			dedupeKey := strings.TrimSpace(c.URL)
			if c.Type == ResourceTypeMagnet && c.InfoHash != "" {
				dedupeKey = "magnet:" + strings.ToLower(c.InfoHash)
			}
			if dedupeKey == "" || seen[dedupeKey] {
				continue
			}
			seen[dedupeKey] = true
			result.Candidates = append(result.Candidates, c)
		}
	}
	return result
}

func candidateHashID(provider, keyword, key string, idx int) string {
	sum := sha1.Sum([]byte(provider + "|" + keyword + "|" + key))
	h := sha256.Sum256([]byte(hex.EncodeToString(sum[:]) + "|" + strconv.Itoa(idx)))
	return provider + "_" + hex.EncodeToString(h[:6])
}
