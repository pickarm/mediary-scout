package community

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/pickarm/mediary-scout/v2/internal/providers"
)

// ============================================================================
// 一、NullbrProvider（TMDB 驱动 115 / 磁力检索）
// ============================================================================

const (
	DefaultNullbrBaseURL = "https://api.nullbr.eu.org"
	maxNullbrSeasons     = 5
)

// NullbrConfig 描述 Nullbr 接入配置。
type NullbrConfig struct {
	AppID   string
	APIKey  string
	BaseURL string
}

// NullbrProvider 实现基于 TMDB ID 与关键词回退的 Nullbr 资源源。
type NullbrProvider struct {
	appID   string
	apiKey  string
	baseURL string
	http    *declarativeHTTP
	sleep   func(ctx context.Context, d time.Duration) error
}

// NewNullbrProvider 创建 Nullbr 搜索源实例。
func NewNullbrProvider(cfg NullbrConfig, httpClient *http.Client) (*NullbrProvider, error) {
	rawBase := strings.TrimSpace(cfg.BaseURL)
	if rawBase == "" {
		rawBase = DefaultNullbrBaseURL
	}
	base, err := validateServiceURL(rawBase, urlValidateOptions{
		label:            "Nullbr 服务地址",
		allowNonLoopback: false,
	})
	if err != nil {
		return nil, err
	}
	p := &NullbrProvider{
		appID:   strings.TrimSpace(cfg.AppID),
		apiKey:  strings.TrimSpace(cfg.APIKey),
		baseURL: base,
		sleep:   sleepWithContext,
	}
	p.http = newDeclarativeHTTP(httpClient, 15*time.Second, true, func() []string {
		return []string{p.appID, p.apiKey}
	})
	return p, nil
}

// Name 返回资源源标识。
func (p *NullbrProvider) Name() string { return SourceNullbr }

// Search 实现 providers.ResourceSource 接口（仅关键词回退检索）。
func (p *NullbrProvider) Search(ctx context.Context, query string, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	return p.SearchWithContext(ctx, SearchRequest{Keyword: query}, allowedTypes)
}

// SearchWithContext 支持按 TMDB ID / 剧集季号精确查询并自动回退关键词检索。
func (p *NullbrProvider) SearchWithContext(ctx context.Context, req SearchRequest, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	if isRehearsalMode() {
		return []providers.ResourceCandidate{}, nil
	}
	allowed := buildAllowedTypeSet(allowedTypes)
	can115 := allowed == nil || allowed[providers.ResourceType115]
	canMag := allowed == nil || allowed[providers.ResourceTypeMagnet]
	if p.appID == "" || p.apiKey == "" || (!can115 && !canMag) {
		return []providers.ResourceCandidate{}, nil
	}

	kw := strings.TrimSpace(req.Keyword)
	tmdbID := 0
	if req.Media != nil && req.Media.TMDBID > 0 {
		tmdbID = req.Media.TMDBID
	}
	if tmdbID == 0 && kw == "" {
		return []providers.ResourceCandidate{}, nil
	}

	var mu sync.Mutex
	seen := make(map[string]bool)
	out := make([]providers.ResourceCandidate, 0)
	var firstErr error
	hasHealthy := false
	sawAuthErr := false

	recordErr := func(err error) {
		if err == nil {
			return
		}
		mu.Lock()
		defer mu.Unlock()
		if firstErr == nil {
			firstErr = err
		}
		if strings.Contains(err.Error(), "鉴权失败") {
			sawAuthErr = true
		}
	}
	appendCands := func(items []providers.ResourceCandidate) {
		mu.Lock()
		defer mu.Unlock()
		for _, c := range items {
			if c.Type == providers.ResourceType115 && !can115 {
				continue
			}
			if c.Type == providers.ResourceTypeMagnet && !canMag {
				continue
			}
			dk := c.URL
			if c.Type == providers.ResourceTypeMagnet && c.InfoHash != "" {
				dk = "magnet:" + c.InfoHash
			}
			if seen[dk] {
				continue
			}
			seen[dk] = true
			c.ID = candidateID(SourceNullbr, kw, dk, len(out))
			out = append(out, c)
		}
	}

	if tmdbID > 0 {
		isTV := req.Media != nil && (req.Media.MediaType == "tv" || req.Media.MediaType == "anime" || req.Media.SeasonNumber > 0 || len(req.Media.Seasons) > 0)
		if !isTV {
			var wg sync.WaitGroup
			if can115 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					data, notFound, err := p.fetchJSON(ctx, fmt.Sprintf("/movie/%d/115", tmdbID))
					if err != nil {
						recordErr(err)
						return
					}
					if !notFound {
						mu.Lock()
						hasHealthy = true
						mu.Unlock()
					}
					appendCands(parseNullbr115List(data))
				}()
			}
			if canMag {
				wg.Add(1)
				go func() {
					defer wg.Done()
					data, notFound, err := p.fetchJSON(ctx, fmt.Sprintf("/movie/%d/magnet", tmdbID))
					if err != nil {
						recordErr(err)
						return
					}
					if !notFound {
						mu.Lock()
						hasHealthy = true
						mu.Unlock()
					}
					appendCands(parseNullbrMagnetList(data))
				}()
			}
			wg.Wait()
		} else if can115 {
			cands, healthy, err := p.queryTV115(ctx, tmdbID, req.Media)
			if err != nil {
				recordErr(err)
			} else {
				if healthy {
					hasHealthy = true
				}
				appendCands(cands)
			}
		}
	}

	if len(out) == 0 && kw != "" && !sawAuthErr {
		data, notFound, err := p.fetchJSON(ctx, "/search?query="+url.QueryEscape(kw))
		if err != nil {
			recordErr(err)
		} else {
			if !notFound {
				hasHealthy = true
			}
			mixed := append(parseNullbr115List(data), parseNullbrMagnetList(data)...)
			if len(mixed) > 0 {
				appendCands(mixed)
			} else if tmdbID == 0 {
				if matchedID, matchedType := findNullbrSearchMatch(data, req.Media); matchedID > 0 {
					if matchedType == "tv" && can115 {
						cands, _, err := p.queryTV115(ctx, matchedID, req.Media)
						if err == nil {
							appendCands(cands)
						}
					} else {
						if can115 {
							if d, _, e := p.fetchJSON(ctx, fmt.Sprintf("/movie/%d/115", matchedID)); e == nil {
								appendCands(parseNullbr115List(d))
							}
						}
						if canMag {
							if d, _, e := p.fetchJSON(ctx, fmt.Sprintf("/movie/%d/magnet", matchedID)); e == nil {
								appendCands(parseNullbrMagnetList(d))
							}
						}
					}
				}
			}
		}
	}

	if len(out) == 0 && !hasHealthy && firstErr != nil {
		return nil, firstErr
	}
	return out, nil
}

func (p *NullbrProvider) queryTV115(ctx context.Context, tmdbID int, media *MediaContext) ([]providers.ResourceCandidate, bool, error) {
	data, notFound, err := p.fetchJSON(ctx, fmt.Sprintf("/tv/%d/115", tmdbID))
	if err != nil {
		return nil, false, err
	}
	targetSeasons := make(map[int]bool)
	if media != nil {
		if media.SeasonNumber > 0 {
			targetSeasons[media.SeasonNumber] = true
		}
		for _, s := range media.Seasons {
			if s >= 0 {
				targetSeasons[s] = true
			}
		}
	}

	var out []providers.ResourceCandidate
	var availSeasons []int
	seenSeason := make(map[int]bool)
	if obj, ok := data.(map[string]any); ok {
		seasonList := collectArray(obj, "season_list", "seasons")
		for _, entry := range seasonList {
			switch se := entry.(type) {
			case float64:
				sn := int(se)
				if sn >= 0 && !seenSeason[sn] {
					seenSeason[sn] = true
					availSeasons = append(availSeasons, sn)
				}
			case map[string]any:
				sn := readIntField(se, "season_number", "seasonNumber", "season", "number")
				if sn >= 0 && !seenSeason[sn] {
					seenSeason[sn] = true
					availSeasons = append(availSeasons, sn)
				}
				if len(targetSeasons) == 0 || targetSeasons[sn] {
					out = append(out, parseNullbr115List(se)...)
					if c, ok := parseNullbr115Item(se); ok {
						out = append(out, c)
					}
				}
			}
		}
	}
	if len(out) == 0 {
		out = append(out, parseNullbr115List(data)...)
	}
	if len(out) > 0 {
		return out, !notFound, nil
	}

	// 二次跟进 /tv/{id}/season/{n}/115
	follow := make([]int, 0, maxNullbrSeasons)
	if len(availSeasons) > 0 {
		for _, s := range availSeasons {
			if len(targetSeasons) == 0 || targetSeasons[s] {
				follow = append(follow, s)
			}
		}
	} else {
		for s := range targetSeasons {
			follow = append(follow, s)
		}
		sort.Ints(follow)
	}
	if len(follow) > maxNullbrSeasons {
		follow = follow[:maxNullbrSeasons]
	}
	for _, s := range follow {
		sd, sNotFound, sErr := p.fetchJSON(ctx, fmt.Sprintf("/tv/%d/season/%d/115", tmdbID, s))
		if sErr == nil {
			if !sNotFound {
				notFound = false
			}
			out = append(out, parseNullbr115List(sd)...)
		}
	}
	return out, !notFound, nil
}

func (p *NullbrProvider) fetchJSON(ctx context.Context, pathWithQuery string) (any, bool, error) {
	currentURL := p.baseURL + pathWithQuery
	headers := map[string]string{
		"X-APP-ID":   p.appID,
		"X-API-KEY":  p.apiKey,
		"Accept":     "application/json",
		"User-Agent": "mediary-scout/2.0",
	}

	doWithManualRedirect := func(u string) (*httpResponse, error) {
		cur := u
		for hop := 0; hop <= maxRedirectHops; hop++ {
			resp, err := p.http.do(ctx, http.MethodGet, cur, headers, nil, "Nullbr")
			if err != nil {
				return nil, err
			}
			if !isRedirectStatus(resp.Status) {
				return resp, nil
			}
			loc := strings.TrimSpace(resp.Headers["location"])
			if loc == "" {
				return nil, errors.New("Nullbr 重定向响应缺少 Location 头")
			}
			if !isSameOrigin(cur, loc) {
				return nil, errors.New("Nullbr 拒绝跨源重定向，防止凭证泄露")
			}
			cur = resolveURL(cur, loc)
		}
		return nil, errors.New("Nullbr 重定向次数超过上限")
	}

	resp, err := doWithManualRedirect(currentURL)
	if err != nil {
		return nil, false, err
	}
	if resp.Status == http.StatusTooManyRequests {
		delay := time.Second
		if sec, err := strconv.ParseFloat(strings.TrimSpace(resp.Headers["retry-after"]), 64); err == nil && sec > 0 {
			delay = time.Duration(sec * float64(time.Second))
			if delay < 50*time.Millisecond {
				delay = 50 * time.Millisecond
			}
			if delay > 2*time.Second {
				delay = 2 * time.Second
			}
		}
		if err := p.sleep(ctx, delay); err != nil {
			return nil, false, err
		}
		resp, err = doWithManualRedirect(currentURL)
		if err != nil {
			return nil, false, err
		}
	}
	if resp.Status == http.StatusNotFound {
		return nil, true, nil
	}
	if resp.Status == http.StatusUnauthorized || resp.Status == http.StatusForbidden {
		return nil, false, fmt.Errorf("Nullbr 鉴权失败（HTTP %d）", resp.Status)
	}
	if !resp.OK() {
		return nil, false, fmt.Errorf("Nullbr 请求失败（HTTP %d）", resp.Status)
	}
	var data any
	if err := json.Unmarshal(resp.Body, &data); err != nil {
		return nil, false, fmt.Errorf("Nullbr 返回非 JSON 响应：%s", p.http.redact(err.Error()))
	}
	return data, false, nil
}

func parseNullbr115List(data any) []providers.ResourceCandidate {
	items := collectArray(data, "115", "shares", "items", "data", "results", "list")
	out := make([]providers.ResourceCandidate, 0, len(items))
	for _, raw := range items {
		if m, ok := raw.(map[string]any); ok {
			if c, ok := parseNullbr115Item(m); ok {
				out = append(out, c)
			}
		}
	}
	return out
}

func parseNullbr115Item(m map[string]any) (providers.ResourceCandidate, bool) {
	rawURL := readStringField(m, "share_link", "shareLink", "share_url", "shareUrl", "url", "link")
	if rawURL == "" || strings.HasPrefix(strings.ToLower(rawURL), "magnet:") {
		return providers.ResourceCandidate{}, false
	}
	resType, code, urlPwd, ok := providers.ParseShareURL(rawURL)
	if !ok || resType != providers.ResourceType115 {
		return providers.ResourceCandidate{}, false
	}
	pwd := firstNonEmpty(readStringField(m, "password", "pwd", "receive_code", "receiveCode", "access_code", "accessCode"), urlPwd)
	if pwd == "" {
		sc := readStringField(m, "share_code", "shareCode")
		if sc != "" && sc != code {
			pwd = sc
		}
	}
	cleanURL, _ := providers.SplitShareURLAndPassword(rawURL, pwd)
	title := firstNonEmpty(readStringField(m, "title", "name", "resource_name"), fmt.Sprintf("115 分享 (%s)", code))
	extra := map[string]any{}
	if res := readStringField(m, "resolution", "quality"); res != "" {
		extra["resolution"] = res
	}
	return providers.ResourceCandidate{
		Title:     title,
		Type:      providers.ResourceType115,
		Source:    SourceNullbr,
		Provider:  SourceNullbr,
		URL:       cleanURL,
		Password:  pwd,
		SizeBytes: parseAnySizeBytes(firstNonNil(m["size_bytes"], m["sizeBytes"], m["size"])),
		RawType:   "115",
		Extra:     nilIfEmptyMap(extra),
	}, true
}

func parseNullbrMagnetList(data any) []providers.ResourceCandidate {
	items := collectArray(data, "magnet", "magnets", "items", "data", "results", "list")
	out := make([]providers.ResourceCandidate, 0, len(items))
	for _, raw := range items {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		rawURL := readStringField(m, "magnet", "magnet_uri", "magnetUri", "url", "link")
		rawHash := readStringField(m, "info_hash", "infoHash", "hash")
		hash := ""
		mag := ""
		if strings.HasPrefix(strings.ToLower(rawURL), "magnet:") {
			hash = extractInfoHash(rawURL)
			if hash == "" {
				continue
			}
			mag = rawURL
		} else if h := extractInfoHash(rawHash); h != "" {
			hash = h
			mag = "magnet:?xt=urn:btih:" + h
		} else {
			continue
		}
		title := firstNonEmpty(readStringField(m, "name", "title", "resource_name"), "Magnet ("+hash[:8]+")")
		extra := map[string]any{}
		if res := readStringField(m, "resolution", "quality"); res != "" {
			extra["resolution"] = res
		}
		out = append(out, providers.ResourceCandidate{
			Title:     title,
			Type:      providers.ResourceTypeMagnet,
			Source:    SourceNullbr,
			Provider:  SourceNullbr,
			URL:       mag,
			InfoHash:  hash,
			SizeBytes: parseAnySizeBytes(firstNonNil(m["size_bytes"], m["sizeBytes"], m["size"])),
			RawType:   "magnet",
			Extra:     nilIfEmptyMap(extra),
		})
	}
	return out
}

func findNullbrSearchMatch(data any, media *MediaContext) (int, string) {
	items := collectArray(data, "items", "data", "results", "list")
	wantType := ""
	if media != nil {
		if media.MediaType == "movie" {
			wantType = "movie"
		} else if media.MediaType == "tv" || media.MediaType == "anime" {
			wantType = "tv"
		}
	}
	fbID := 0
	fbType := ""
	for _, raw := range items {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id := readIntField(m, "tmdbid", "tmdb_id", "tmdbId")
		if id <= 0 {
			continue
		}
		mtRaw := strings.ToLower(readStringField(m, "media_type", "mediaType", "type"))
		mt := "movie"
		if mtRaw == "tv" || mtRaw == "anime" || mtRaw == "series" {
			mt = "tv"
		}
		if wantType == "" || wantType == mt {
			return id, mt
		}
		if fbID == 0 {
			fbID = id
			fbType = mt
		}
	}
	return fbID, fbType
}

// ============================================================================
// 二、OnlineDocsProvider（腾讯文档 / 金山文档公开分享链解析）
// ============================================================================

// OnlineDocSourceItem 描述单个已配置的在线文档来源。
type OnlineDocSourceItem struct {
	ID             string
	Label          string
	ProviderType   string // "qq_doc" | "kdocs"
	URL            string
	Enabled        bool
	DriveProviders []string // "pan115" | "quark" | "uc" | "guangya" | "tianyi" | "pan123"
}

type parsedDocLink struct {
	URL          string
	Password     string
	ResourceType string
}

type parsedDocRow struct {
	Title           string
	NormalizedTitle string
	Links           []parsedDocLink
}

type cachedDocEntry struct {
	rows      []parsedDocRow
	expiresAt time.Time
}

// OnlineDocsProvider 解析腾讯/金山公开表格文档并按片名检索六盘分享链接。
type OnlineDocsProvider struct {
	sources     []OnlineDocSourceItem
	cacheTTL    time.Duration
	maxCached   int
	maxRows     int
	allowTestEP bool // 仅用于单元测试重定向本地 httptest 服务
	http        *declarativeHTTP
	now         func() time.Time

	cacheMu sync.Mutex
	cache   map[string]cachedDocEntry
}

// NewOnlineDocsProvider 创建在线文档解析源实例。
func NewOnlineDocsProvider(sources []OnlineDocSourceItem, httpClient *http.Client) *OnlineDocsProvider {
	return &OnlineDocsProvider{
		sources:   sources,
		cacheTTL:  10 * time.Minute,
		maxCached: 20,
		maxRows:   5000,
		http:      newDeclarativeHTTP(httpClient, 15*time.Second, true, nil),
		now:       time.Now,
		cache:     make(map[string]cachedDocEntry),
	}
}

// ValidateOnlineDocURL 执行严格的 SSRF 白名单校验：
// 仅允许 HTTPS、默认端口、非内网/IP，qq_doc 仅限 docs.qq.com，kdocs 仅限 kdocs.cn/www.kdocs.cn。
func ValidateOnlineDocURL(rawURL, expectedType string) (string, string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || strings.ContainsAny(trimmed, " \t\r\n\x00") {
		return "", "", errors.New("文档链接不能为空或包含空白控制字符")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", "", errors.New("文档链接格式无效")
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return "", "", errors.New("仅允许使用 HTTPS 协议的在线文档链接")
	}
	if u.User != nil {
		return "", "", errors.New("文档链接不允许包含用户名或密码")
	}
	if u.Port() != "" {
		return "", "", errors.New("文档链接不允许指定非默认端口")
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if isForbiddenSSRFHost(host) || host == "localhost" || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return "", "", errors.New("拒绝访问内网或受限地址")
	}
	detected := ""
	switch host {
	case "docs.qq.com":
		detected = "qq_doc"
	case "kdocs.cn", "www.kdocs.cn":
		detected = "kdocs"
	default:
		return "", "", errors.New("仅允许腾讯文档（docs.qq.com）或金山文档（kdocs.cn / www.kdocs.cn）链接")
	}
	if expectedType != "" && detected != expectedType {
		return "", "", fmt.Errorf("文档类型不匹配，期望 %s 但链接属于 %s", expectedType, detected)
	}
	if u.Path == "" || u.Path == "/" {
		return "", "", errors.New("文档链接缺少具体路径")
	}
	u.Fragment = ""
	return u.String(), detected, nil
}

// Name 返回资源源标识。
func (p *OnlineDocsProvider) Name() string { return SourceOnlineDocs }

// Search 实现 providers.ResourceSource 接口。
func (p *OnlineDocsProvider) Search(ctx context.Context, query string, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	return p.SearchWithContext(ctx, SearchRequest{Keyword: query}, allowedTypes)
}

// SearchWithContext 并发解析全部有效文档，单表失败隔离降级。
func (p *OnlineDocsProvider) SearchWithContext(ctx context.Context, req SearchRequest, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	if isRehearsalMode() {
		return []providers.ResourceCandidate{}, nil
	}
	terms := buildDocSearchTerms(req)
	if len(terms) == 0 {
		return []providers.ResourceCandidate{}, nil
	}
	allowed := buildAllowedTypeSet(allowedTypes)

	active := make([]OnlineDocSourceItem, 0, len(p.sources))
	for _, src := range p.sources {
		if !src.Enabled {
			continue
		}
		if !p.allowTestEP {
			normURL, _, err := ValidateOnlineDocURL(src.URL, src.ProviderType)
			if err != nil {
				continue
			}
			src.URL = normURL
		}
		docTypes := driveProvidersToResourceTypes(src.DriveProviders)
		if len(docTypes) == 0 {
			continue
		}
		if allowed != nil {
			matched := false
			for t := range docTypes {
				if allowed[t] {
					matched = true
					break
				}
			}
			if !matched {
				continue
			}
		}
		active = append(active, src)
	}
	if len(active) == 0 {
		return []providers.ResourceCandidate{}, nil
	}

	type docOutcome struct {
		src  OnlineDocSourceItem
		rows []parsedDocRow
		err  error
	}
	outcomes := make([]docOutcome, len(active))
	var wg sync.WaitGroup
	for i, src := range active {
		wg.Add(1)
		go func(idx int, s OnlineDocSourceItem) {
			defer wg.Done()
			rows, err := p.loadDocRows(ctx, s)
			outcomes[idx] = docOutcome{src: s, rows: rows, err: err}
		}(i, src)
	}
	wg.Wait()

	okCount := 0
	var firstErr error
	seen := make(map[string]bool)
	out := make([]providers.ResourceCandidate, 0)
	for _, oc := range outcomes {
		if oc.err != nil {
			if firstErr == nil {
				firstErr = oc.err
			}
			continue
		}
		okCount++
		docTypes := driveProvidersToResourceTypes(oc.src.DriveProviders)
		label := firstNonEmpty(oc.src.Label, oc.src.ProviderType)
		for _, row := range oc.rows {
			if !docRowMatchesTerms(row, terms) {
				continue
			}
			for _, lk := range row.Links {
				if !docTypes[lk.ResourceType] {
					continue
				}
				if allowed != nil && !allowed[lk.ResourceType] {
					continue
				}
				dk := lk.ResourceType + "::" + lk.URL + "::" + lk.Password
				if seen[dk] {
					continue
				}
				seen[dk] = true
				out = append(out, providers.ResourceCandidate{
					ID:       candidateID(SourceOnlineDocs, req.Keyword, dk, len(out)),
					Title:    firstNonEmpty(row.Title, req.Keyword),
					Type:     lk.ResourceType,
					Source:   "online_docs:" + label,
					Provider: SourceOnlineDocs,
					URL:      lk.URL,
					Password: lk.Password,
				})
			}
		}
	}
	if okCount == 0 && firstErr != nil {
		return nil, firstErr
	}
	return out, nil
}

func (p *OnlineDocsProvider) loadDocRows(ctx context.Context, src OnlineDocSourceItem) ([]parsedDocRow, error) {
	now := p.now()
	p.cacheMu.Lock()
	if ent, ok := p.cache[src.URL]; ok && now.Before(ent.expiresAt) {
		p.cacheMu.Unlock()
		return ent.rows, nil
	}
	p.cacheMu.Unlock()

	var rows []parsedDocRow
	var err error
	if src.ProviderType == "qq_doc" {
		rows, err = p.fetchQQDoc(ctx, src.URL)
	} else {
		rows, err = p.fetchKdocs(ctx, src.URL)
	}
	if err != nil {
		return nil, err
	}
	if len(rows) > p.maxRows {
		rows = rows[:p.maxRows]
	}

	p.cacheMu.Lock()
	if len(p.cache) >= p.maxCached {
		for k := range p.cache {
			delete(p.cache, k)
			break
		}
	}
	p.cache[src.URL] = cachedDocEntry{rows: rows, expiresAt: now.Add(p.cacheTTL)}
	p.cacheMu.Unlock()
	return rows, nil
}

func (p *OnlineDocsProvider) docSafeGet(ctx context.Context, targetURL, expectedType, referer string) (*httpResponse, error) {
	cur := targetURL
	for hop := 0; hop <= maxRedirectHops; hop++ {
		if !p.allowTestEP {
			norm, _, err := ValidateOnlineDocURL(cur, expectedType)
			if err != nil {
				return nil, fmt.Errorf("SSRF_BLOCKED: %s", err.Error())
			}
			cur = norm
		}
		hdrs := map[string]string{
			"User-Agent": "Mozilla/5.0 (compatible; mediary-scout/2.0)",
			"Accept":     "application/json, text/plain, text/html, */*",
		}
		if referer != "" {
			hdrs["Referer"] = referer
		}
		resp, err := p.http.do(ctx, http.MethodGet, cur, hdrs, nil, "在线文档")
		if err != nil {
			return nil, err
		}
		if !isRedirectStatus(resp.Status) {
			return resp, nil
		}
		loc := strings.TrimSpace(resp.Headers["location"])
		if loc == "" {
			return nil, fmt.Errorf("文档跳转响应 %d 缺少 Location 头", resp.Status)
		}
		cur = resolveURL(cur, loc)
	}
	return nil, errors.New("在线文档跳转次数过多")
}

func (p *OnlineDocsProvider) fetchQQDoc(ctx context.Context, docURL string) ([]parsedDocRow, error) {
	u, err := url.Parse(docURL)
	if err != nil {
		return nil, errors.New("腾讯文档链接无效")
	}
	docID := extractQQDocID(u)
	if docID == "" {
		return nil, errors.New("无法从腾讯文档链接中提取文档 ID")
	}
	origin := "https://docs.qq.com"
	if p.allowTestEP {
		origin = u.Scheme + "://" + u.Host
	}
	openResp, err := p.docSafeGet(ctx, origin+"/dop-api/opendoc?id="+url.QueryEscape(docID)+"&normal=1", "qq_doc", origin+"/")
	if err != nil {
		return nil, err
	}
	if !openResp.OK() {
		return nil, fmt.Errorf("腾讯文档 opendoc 请求失败：HTTP %d", openResp.Status)
	}
	openData := parseLooseJSON(openResp.Text())
	padID, subIDs := extractQQSheetMeta(openData, docID)
	rows := parseDocTablePayload(openData)
	if len(subIDs) == 0 {
		subIDs = []string{""}
	}
	if len(subIDs) > 5 {
		subIDs = subIDs[:5]
	}
	okSheet := false
	var lastErr error
	for _, sid := range subIDs {
		q := url.Values{"padId": {padID}, "normal": {"1"}, "outformat": {"1"}}
		if sid != "" {
			q.Set("subId", sid)
		}
		sResp, sErr := p.docSafeGet(ctx, origin+"/dop-api/get/sheet?"+q.Encode(), "qq_doc", docURL)
		if sErr != nil {
			lastErr = sErr
			continue
		}
		if !sResp.OK() {
			lastErr = fmt.Errorf("腾讯文档 get/sheet 请求失败：HTTP %d", sResp.Status)
			continue
		}
		sData := parseLooseJSON(sResp.Text())
		if sData == nil && strings.HasPrefix(strings.TrimSpace(sResp.Text()), "<") {
			lastErr = errors.New("腾讯文档返回非 JSON 页面（可能需要登录或链接未公开）")
			continue
		}
		okSheet = true
		if sData != nil {
			rows = append(rows, parseDocTablePayload(sData)...)
		} else {
			rows = append(rows, parseDocTablePayload(sResp.Text())...)
		}
	}
	if !okSheet && len(rows) == 0 {
		if lastErr != nil {
			return nil, lastErr
		}
		return nil, errors.New("腾讯文档未返回有效的表格数据")
	}
	return rows, nil
}

func (p *OnlineDocsProvider) fetchKdocs(ctx context.Context, docURL string) ([]parsedDocRow, error) {
	u, err := url.Parse(docURL)
	if err != nil {
		return nil, errors.New("金山文档链接无效")
	}
	origin := "https://www.kdocs.cn"
	if p.allowTestEP {
		origin = u.Scheme + "://" + u.Host
	}
	fileID := extractDirectKdocsFileID(u)
	if fileID == "" {
		resp, err := p.docSafeGet(ctx, docURL, "kdocs", origin+"/")
		if err != nil {
			return nil, err
		}
		if !resp.OK() {
			return nil, fmt.Errorf("金山文档短链解析失败：HTTP %d", resp.Status)
		}
		if data := parseLooseJSON(resp.Text()); data != nil {
			if m, ok := data.(map[string]any); ok {
				fileID = firstNonEmpty(readStringField(m, "fileId", "file_id"))
				if nested, ok := m["data"].(map[string]any); ok && fileID == "" {
					fileID = readStringField(nested, "fileId", "file_id")
				}
			}
			if fileID == "" {
				if directRows := parseDocTablePayload(data); len(directRows) > 0 {
					return directRows, nil
				}
			}
		}
		if fileID == "" {
			fileID = extractKdocsFileIDFromHTML(resp.Text())
		}
	}
	if fileID == "" {
		return nil, errors.New("无法从金山文档链接解析 fileId（短链可能失效或未公开）")
	}
	sResp, err := p.docSafeGet(ctx, origin+"/api/v3/office/file/"+url.PathEscape(fileID)+"/open/sheet", "kdocs", origin+"/")
	if err != nil {
		return nil, err
	}
	if !sResp.OK() {
		return nil, fmt.Errorf("金山文档表格接口请求失败：HTTP %d", sResp.Status)
	}
	data := parseLooseJSON(sResp.Text())
	if data == nil && strings.HasPrefix(strings.TrimSpace(sResp.Text()), "<") {
		return nil, errors.New("金山文档返回非 JSON 页面（可能需要登录或链接未公开）")
	}
	if data != nil {
		return parseDocTablePayload(data), nil
	}
	return parseDocTablePayload(sResp.Text()), nil
}

var (
	reQQDocPath     = regexp.MustCompile(`(?i)^/(?:sheet|smartsheet|doc|aio)/([A-Za-z0-9_-]{4,64})`)
	reQQDocFallback = regexp.MustCompile(`/([A-Za-z0-9_-]{8,64})(?:/|$)`)
	reKdocsPath     = regexp.MustCompile(`(?i)^/(?:office/(?:d|file)|p|wo/s|view/l|api/v3/office/file)/([A-Za-z0-9_-]{4,64})`)
	reKdocsHTMLID   = regexp.MustCompile(`(?i)["']file_?id["']\s*:\s*["']([A-Za-z0-9_-]{4,64})["']|/office/d/([A-Za-z0-9_-]{4,64})\b`)
	reDocURLExtract = regexp.MustCompile(`(?i)https?://[^\s<>"'` + "`" + `，,;；（）()【】\[\]]+`)
)

func extractQQDocID(u *url.URL) string {
	if q := firstNonEmpty(u.Query().Get("id"), u.Query().Get("padId")); len(q) >= 4 {
		return q
	}
	if m := reQQDocPath.FindStringSubmatch(u.Path); len(m) == 2 {
		return m[1]
	}
	if m := reQQDocFallback.FindStringSubmatch(u.Path); len(m) == 2 {
		return m[1]
	}
	return ""
}

func extractDirectKdocsFileID(u *url.URL) string {
	if q := firstNonEmpty(u.Query().Get("fileId"), u.Query().Get("file_id")); len(q) >= 4 {
		return q
	}
	if m := reKdocsPath.FindStringSubmatch(u.Path); len(m) == 2 {
		return m[1]
	}
	return ""
}

func extractKdocsFileIDFromHTML(body string) string {
	m := reKdocsHTMLID.FindStringSubmatch(body)
	if len(m) >= 3 {
		return firstNonEmpty(m[1], m[2])
	}
	return ""
}

func extractQQSheetMeta(data any, fallbackID string) (string, []string) {
	padID := fallbackID
	var subIDs []string
	seen := make(map[string]bool)
	var visit func(node any, depth int)
	visit = func(node any, depth int) {
		if depth > 5 || node == nil {
			return
		}
		if arr, ok := node.([]any); ok {
			for i, item := range arr {
				if i >= 50 {
					break
				}
				visit(item, depth+1)
			}
			return
		}
		m, ok := node.(map[string]any)
		if !ok {
			return
		}
		if cand := readStringField(m, "padId", "pad_id"); len(cand) >= 4 {
			padID = cand
		}
		for _, k := range []string{"tabs", "sheetList", "sheets"} {
			if list, ok := m[k].([]any); ok {
				for _, tab := range list {
					if tm, ok := tab.(map[string]any); ok {
						sid := readStringField(tm, "id", "subId", "sheetId")
						if sid != "" && !seen[sid] {
							seen[sid] = true
							subIDs = append(subIDs, sid)
						}
					}
				}
			}
		}
		for _, ck := range []string{"clientVars", "collab_client_vars", "data", "body"} {
			if child, ok := m[ck]; ok {
				visit(child, depth+1)
			}
		}
	}
	visit(data, 0)
	return padID, subIDs
}

func parseDocTablePayload(data any) []parsedDocRow {
	var tables [][][]string
	collectDocTables(data, &tables, 0)
	var rows []parsedDocRow
	for _, tbl := range tables {
		if len(tbl) == 0 {
			continue
		}
		start := 0
		pwdCols := make(map[int]bool)
		hasURLInFirst := false
		for _, c := range tbl[0] {
			if strings.Contains(strings.ToLower(c), "http") {
				hasURLInFirst = true
				break
			}
		}
		if !hasURLInFirst {
			signals := 0
			for idx, rawCell := range tbl[0] {
				cell := strings.ToLower(strings.TrimSpace(rawCell))
				if strings.Contains(cell, "提取码") || strings.Contains(cell, "访问码") || strings.Contains(cell, "密码") || cell == "pwd" || cell == "password" {
					pwdCols[idx] = true
					signals++
				} else if strings.Contains(cell, "片名") || strings.Contains(cell, "剧名") || strings.Contains(cell, "标题") || strings.Contains(cell, "名称") || strings.Contains(cell, "链接") || strings.Contains(cell, "地址") {
					signals++
				}
			}
			if signals > 0 {
				start = 1
			}
		}
		for i := start; i < len(tbl); i++ {
			if r, ok := parseDocRowCells(tbl[i], pwdCols); ok {
				rows = append(rows, r)
			}
		}
	}
	return rows
}

func collectDocTables(node any, out *[][][]string, depth int) {
	if depth > 8 || node == nil {
		return
	}
	switch v := node.(type) {
	case string:
		lines := strings.Split(v, "\n")
		var rows [][]string
		hasURL := false
		for _, line := range lines {
			t := strings.TrimSpace(line)
			if t == "" {
				continue
			}
			if strings.Contains(strings.ToLower(t), "http") {
				hasURL = true
			}
			rows = append(rows, splitDocLine(t))
		}
		if hasURL {
			*out = append(*out, rows)
		}
	case []any:
		if len(v) == 0 {
			return
		}
		if _, is2D := v[0].([]any); is2D {
			var mat [][]string
			for _, rawRow := range v {
				arr, ok := rawRow.([]any)
				if !ok {
					continue
				}
				cells := make([]string, 0, len(arr))
				for _, c := range arr {
					if s := docCellToString(c); s != "" {
						cells = append(cells, s)
					}
				}
				if len(cells) > 0 {
					mat = append(mat, cells)
				}
			}
			if len(mat) > 0 {
				*out = append(*out, mat)
			}
			return
		}
		if firstMap, isObj := v[0].(map[string]any); isObj {
			hasCellsKey := false
			for _, k := range []string{"cells", "values", "row", "cols"} {
				if _, ok := firstMap[k]; ok {
					hasCellsKey = true
					break
				}
			}
			if hasCellsKey {
				var mat [][]string
				for _, rawRow := range v {
					rm, ok := rawRow.(map[string]any)
					if !ok {
						continue
					}
					rc := firstNonNil(rm["cells"], rm["values"], rm["row"], rm["cols"])
					if arr, ok := rc.([]any); ok {
						var cells []string
						for _, c := range arr {
							if s := docCellToString(c); s != "" {
								cells = append(cells, s)
							}
						}
						if len(cells) > 0 {
							mat = append(mat, cells)
						}
					}
				}
				if len(mat) > 0 {
					*out = append(*out, mat)
					return
				}
			}
			// 扁平行对象数组（如 [{片名, 链接, 提取码}]）
			hasURLVal := false
			for _, val := range firstMap {
				if s, ok := val.(string); ok && strings.Contains(strings.ToLower(s), "http") {
					hasURLVal = true
					break
				}
			}
			if hasURLVal {
				keys := make([]string, 0, len(firstMap))
				for k := range firstMap {
					keys = append(keys, k)
				}
				sort.Strings(keys)
				mat := [][]string{keys}
				for _, rawRow := range v {
					rm, ok := rawRow.(map[string]any)
					if !ok {
						continue
					}
					cells := make([]string, len(keys))
					nonEmpty := false
					for i, k := range keys {
						cells[i] = docCellToString(rm[k])
						if cells[i] != "" {
							nonEmpty = true
						}
					}
					if nonEmpty {
						mat = append(mat, cells)
					}
				}
				*out = append(*out, mat)
				return
			}
			for _, item := range v {
				collectDocTables(item, out, depth+1)
			}
			return
		}
		if _, isStr := v[0].(string); isStr {
			var rows [][]string
			hasURL := false
			for _, raw := range v {
				if s, ok := raw.(string); ok {
					for _, line := range strings.Split(s, "\n") {
						t := strings.TrimSpace(line)
						if t == "" {
							continue
						}
						if strings.Contains(strings.ToLower(t), "http") {
							hasURL = true
						}
						rows = append(rows, splitDocLine(t))
					}
				}
			}
			if hasURL {
				*out = append(*out, rows)
			}
		}
	case map[string]any:
		for _, k := range []string{"rows", "sheets", "data", "body", "result", "initialAttributedText", "text", "cells", "clientVars", "collab_client_vars", "related_sheet"} {
			if child, ok := v[k]; ok {
				collectDocTables(child, out, depth+1)
			}
		}
	}
}

func docCellToString(cell any) string {
	switch v := cell.(type) {
	case string:
		return strings.TrimSpace(v)
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	case []any:
		var parts []string
		for _, item := range v {
			if s := docCellToString(item); s != "" {
				parts = append(parts, s)
			}
		}
		return strings.Join(parts, " ")
	case map[string]any:
		for _, k := range []string{"value", "formattedValue", "text", "v", "2", "1", "0", "url", "link"} {
			if child, ok := v[k]; ok {
				if s := docCellToString(child); s != "" {
					return s
				}
			}
		}
	}
	return ""
}

func splitDocLine(line string) []string {
	sep := ""
	switch {
	case strings.Contains(line, "\t"):
		sep = "\t"
	case strings.Contains(line, "|"):
		sep = "|"
	case strings.Contains(line, ","):
		sep = ","
	default:
		return []string{line}
	}
	parts := strings.Split(line, sep)
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if t := strings.TrimSpace(p); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func parseDocRowCells(cells []string, pwdCols map[int]bool) (parsedDocRow, bool) {
	var links []parsedDocLink
	var titleParts []string
	rowPwd := ""
	for idx, raw := range cells {
		cell := strings.TrimSpace(raw)
		if cell == "" {
			continue
		}
		matches := reDocURLExtract.FindAllString(cell, -1)
		stripped := cell
		for _, rawURL := range matches {
			cleaned := strings.TrimRight(rawURL, ".,;!?'\"]）)>")
			rType, _, urlPwd, ok := providers.ParseShareURL(cleaned)
			if !ok {
				continue
			}
			cleanURL, splitPwd := providers.SplitShareURLAndPassword(cleaned, urlPwd)
			inlinePwd := ""
			if m := reSharePwdText.FindStringSubmatch(cell); len(m) == 2 {
				inlinePwd = m[1]
			}
			links = append(links, parsedDocLink{
				URL:          cleanURL,
				Password:     firstNonEmpty(splitPwd, inlinePwd),
				ResourceType: rType,
			})
			stripped = strings.ReplaceAll(stripped, rawURL, " ")
		}
		if len(matches) == 0 && pwdCols[idx] {
			rowPwd = cell
			continue
		}
		if len(matches) == 0 {
			if m := reSharePwdText.FindStringSubmatch(cell); len(m) == 2 {
				rowPwd = m[1]
				stripped = reSharePwdText.ReplaceAllString(stripped, " ")
			}
		}
		part := strings.TrimSpace(reMultiSpace.ReplaceAllString(stripped, " "))
		if part != "" {
			titleParts = append(titleParts, part)
		}
	}
	if len(links) == 0 {
		return parsedDocRow{}, false
	}
	for i := range links {
		if links[i].Password == "" && rowPwd != "" {
			links[i].Password = rowPwd
		}
	}
	title := strings.TrimSpace(strings.Join(titleParts, " "))
	return parsedDocRow{
		Title:           title,
		NormalizedTitle: normalizeCompactTitle(title),
		Links:           links,
	}, true
}

func driveProvidersToResourceTypes(list []string) map[string]bool {
	out := make(map[string]bool)
	for _, p := range list {
		switch strings.ToLower(strings.TrimSpace(p)) {
		case "pan115", "115":
			out[providers.ResourceType115] = true
		case "quark":
			out[providers.ResourceTypeQuark] = true
		case "uc":
			out[providers.ResourceTypeUC] = true
		case "guangya":
			out[providers.ResourceTypeGuangYa] = true
		case "tianyi":
			out[providers.ResourceTypeTianyi] = true
		case "pan123", "123":
			out[providers.ResourceType123] = true
		}
	}
	return out
}

func buildDocSearchTerms(req SearchRequest) []string {
	cands := []string{req.Keyword}
	if req.Media != nil {
		cands = append(cands, req.Media.Title, req.Media.OriginalTitle)
		cands = append(cands, req.Media.Aliases...)
	}
	seen := make(map[string]bool)
	var out []string
	for _, raw := range cands {
		n := normalizeCompactTitle(raw)
		if n != "" && !seen[n] {
			seen[n] = true
			out = append(out, n)
		}
	}
	return out
}

func docRowMatchesTerms(row parsedDocRow, terms []string) bool {
	if row.NormalizedTitle == "" {
		return false
	}
	for _, t := range terms {
		if len(t) == 1 {
			if row.NormalizedTitle == t {
				return true
			}
			continue
		}
		if strings.Contains(row.NormalizedTitle, t) || (len(row.NormalizedTitle) >= 2 && strings.Contains(t, row.NormalizedTitle)) {
			return true
		}
	}
	return false
}

// ============================================================================
// 三、AnimeSourceProvider（AnimeGarden + Mikan 聚合检索）
// ============================================================================

const (
	DefaultAnimeGardenBaseURL = "https://api.animes.garden/resources"
	DefaultMikanBaseURL       = "https://mikanani.me"
	maxMikanBangumiFollowups  = 2
)

// AnimeSourceConfig 描述动漫双源聚合配置。
type AnimeSourceConfig struct {
	Enabled            bool
	AnimeGardenBaseURL string
	MikanBaseURL       string
}

// AnimeSourceProvider 聚合 AnimeGarden JSON 与 Mikan RSS XML。
type AnimeSourceProvider struct {
	enabled      bool
	gardenURL    string
	mikanBaseURL string
	http         *declarativeHTTP
}

// NewAnimeSourceProvider 创建动漫聚合源实例。
func NewAnimeSourceProvider(cfg AnimeSourceConfig, httpClient *http.Client) (*AnimeSourceProvider, error) {
	gRaw := firstNonEmpty(cfg.AnimeGardenBaseURL, DefaultAnimeGardenBaseURL)
	gURL, err := validateServiceURL(gRaw, urlValidateOptions{label: "AnimeGarden 服务地址", allowQuery: true})
	if err != nil {
		return nil, err
	}
	mRaw := firstNonEmpty(cfg.MikanBaseURL, DefaultMikanBaseURL)
	mURL, err := validateServiceURL(mRaw, urlValidateOptions{label: "Mikan 服务地址"})
	if err != nil {
		return nil, err
	}
	return &AnimeSourceProvider{
		enabled:      cfg.Enabled,
		gardenURL:    gURL,
		mikanBaseURL: mURL,
		http:         newDeclarativeHTTP(httpClient, 15*time.Second, false, nil),
	}, nil
}

// Name 返回资源源标识。
func (p *AnimeSourceProvider) Name() string { return SourceAnime }

// Search 实现 providers.ResourceSource 接口（仅允许 magnet 且启用时触发请求）。
func (p *AnimeSourceProvider) Search(ctx context.Context, query string, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	kw := strings.TrimSpace(query)
	if isRehearsalMode() || !p.enabled || kw == "" {
		return []providers.ResourceCandidate{}, nil
	}
	allowed := buildAllowedTypeSet(allowedTypes)
	if allowed != nil && !allowed[providers.ResourceTypeMagnet] {
		return []providers.ResourceCandidate{}, nil
	}

	var gCands, mCands []providers.ResourceCandidate
	var gErr, mErr error
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		gCands, gErr = p.fetchAnimeGarden(ctx, kw)
	}()
	go func() {
		defer wg.Done()
		mCands, mErr = p.fetchMikan(ctx, kw)
	}()
	wg.Wait()

	if gErr != nil && mErr != nil {
		return nil, fmt.Errorf("AnimeGarden 与 Mikan 均失败：%v；%v", gErr, mErr)
	}

	seen := make(map[string]bool)
	out := make([]providers.ResourceCandidate, 0, len(gCands)+len(mCands))
	for _, c := range append(gCands, mCands...) {
		k := strings.ToLower(c.InfoHash)
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		c.ID = candidateID(SourceAnime, kw, k, len(out))
		out = append(out, c)
	}
	return out, nil
}

func (p *AnimeSourceProvider) fetchAnimeGarden(ctx context.Context, kw string) ([]providers.ResourceCandidate, error) {
	u, _ := url.Parse(p.gardenURL)
	q := u.Query()
	q.Set("search", kw)
	q.Set("pageSize", "50")
	u.RawQuery = q.Encode()

	resp, err := p.http.do(ctx, http.MethodGet, u.String(), map[string]string{
		"Accept":     "application/json",
		"User-Agent": "mediary-scout/2.0",
	}, nil, "AnimeGarden")
	if err != nil {
		return nil, err
	}
	if !resp.OK() {
		return nil, fmt.Errorf("AnimeGarden 请求失败（HTTP %d）", resp.Status)
	}
	var data any
	if err := json.Unmarshal(resp.Body, &data); err != nil {
		return nil, errors.New("AnimeGarden 返回非 JSON 响应")
	}
	rows := collectArray(data, "resources", "items", "data")
	out := make([]providers.ResourceCandidate, 0, len(rows))
	for _, raw := range rows {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		rawMag := readStringField(m, "magnet", "magnetUri", "magnet_uri", "url")
		rawHash := readStringField(m, "hash", "infoHash", "info_hash")
		hash := firstNonEmpty(extractInfoHash(rawMag), extractInfoHash(rawHash))
		if hash == "" {
			continue
		}
		mag := rawMag
		if !strings.HasPrefix(strings.ToLower(mag), "magnet:") {
			mag = "magnet:?xt=urn:btih:" + hash
		}
		extra := map[string]any{}
		if fansub := extractAnimeFansub(m); fansub != "" {
			extra["fansub"] = fansub
		}
		out = append(out, providers.ResourceCandidate{
			Title:     firstNonEmpty(readStringField(m, "title", "name"), "AnimeGarden ("+hash[:8]+")"),
			Type:      providers.ResourceTypeMagnet,
			Source:    "animegarden",
			Provider:  SourceAnime,
			URL:       mag,
			InfoHash:  hash,
			Datetime:  readStringField(m, "publishedAt", "publishAt", "createdAt", "datetime"),
			SizeBytes: parseAnySizeBytes(firstNonNil(m["size"], m["sizeBytes"], m["fileSize"])),
			RawType:   "magnet",
			Extra:     nilIfEmptyMap(extra),
		})
	}
	return out, nil
}

func extractAnimeFansub(m map[string]any) string {
	for _, k := range []string{"fansubName", "team", "fansub", "publisher"} {
		switch v := m[k].(type) {
		case string:
			if t := strings.TrimSpace(v); t != "" {
				return t
			}
		case map[string]any:
			if n := readStringField(v, "name", "title"); n != "" {
				return n
			}
		}
	}
	return ""
}

var (
	reXMLItem      = regexp.MustCompile(`(?is)<item\b[^>]*>(.*?)</item>`)
	reXMLEnclosure = regexp.MustCompile(`(?is)<enclosure\b([^>]*?)/?>`)
	reBangumiHref  = regexp.MustCompile(`(?i)/Home/Bangumi/(\d+)`)
)

func (p *AnimeSourceProvider) fetchMikan(ctx context.Context, kw string) ([]providers.ResourceCandidate, error) {
	searchURL := p.mikanBaseURL + "/RSS/Search?searchstr=" + url.QueryEscape(kw)
	resp, err := p.http.do(ctx, http.MethodGet, searchURL, map[string]string{
		"Accept":     "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
		"User-Agent": "mediary-scout/2.0",
	}, nil, "Mikan")
	if err != nil {
		return nil, err
	}
	if !resp.OK() {
		return nil, fmt.Errorf("Mikan RSS 请求失败（HTTP %d）", resp.Status)
	}
	xmlText := resp.Text()
	lower := strings.ToLower(xmlText)
	if !strings.Contains(lower, "<rss") && !strings.Contains(lower, "<channel") && !strings.Contains(lower, "<item") {
		return nil, errors.New("Mikan RSS 返回非有效 XML 响应")
	}
	direct := parseMikanRSS(xmlText)
	if len(direct) > 0 {
		return direct, nil
	}

	// 回退：通过 /Home/Search 提取最多 2 个 bangumiId 拉取 /RSS/Bangumi
	homeResp, err := p.http.do(ctx, http.MethodGet, p.mikanBaseURL+"/Home/Search?searchstr="+url.QueryEscape(kw), map[string]string{
		"Accept":     "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
		"User-Agent": "mediary-scout/2.0",
	}, nil, "Mikan")
	if err != nil || !homeResp.OK() {
		return []providers.ResourceCandidate{}, nil
	}
	matches := reBangumiHref.FindAllStringSubmatch(homeResp.Text(), -1)
	seenID := make(map[string]bool)
	var ids []string
	for _, m := range matches {
		if len(m) == 2 && !seenID[m[1]] {
			seenID[m[1]] = true
			ids = append(ids, m[1])
			if len(ids) >= maxMikanBangumiFollowups {
				break
			}
		}
	}
	var out []providers.ResourceCandidate
	for _, bid := range ids {
		bResp, bErr := p.http.do(ctx, http.MethodGet, p.mikanBaseURL+"/RSS/Bangumi?bangumiId="+url.QueryEscape(bid), map[string]string{
			"Accept":     "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
			"User-Agent": "mediary-scout/2.0",
		}, nil, "Mikan")
		if bErr == nil && bResp.OK() {
			out = append(out, parseMikanRSS(bResp.Text())...)
		}
	}
	return out, nil
}

func parseMikanRSS(xmlText string) []providers.ResourceCandidate {
	items := reXMLItem.FindAllStringSubmatch(xmlText, -1)
	out := make([]providers.ResourceCandidate, 0, len(items))
	for _, m := range items {
		block := m[1]
		title := xmlTagText(block, "title")
		guid := xmlTagText(block, "guid")
		link := xmlTagText(block, "link")
		torrentBlock := xmlTagRaw(block, "torrent")
		torrentLink := xmlTagText(torrentBlock, "link")
		torrentLen := xmlTagText(torrentBlock, "contentLength")
		torrentDate := xmlTagText(torrentBlock, "pubDate")
		itemDate := xmlTagText(regexp.MustCompile(`(?is)<torrent\b.*?</torrent>`).ReplaceAllString(block, ""), "pubDate")

		encURL, encLen := "", ""
		if em := reXMLEnclosure.FindStringSubmatch(block); len(em) == 2 {
			encURL = decodeHTMLEntities(xmlAttrValue(em[1], "url"))
			encLen = xmlAttrValue(em[1], "length")
		}
		hash := firstNonEmpty(
			extractInfoHash(torrentLink),
			extractInfoHash(unwrapXMLValue(torrentBlock)),
			extractInfoHash(guid),
			extractInfoHash(encURL),
			extractInfoHash(link),
		)
		if hash == "" {
			continue
		}
		sz := parseHumanSizeBytes(encLen)
		if sz == 0 {
			sz = parseHumanSizeBytes(torrentLen)
		}
		out = append(out, providers.ResourceCandidate{
			Title:     firstNonEmpty(title, "Mikan ("+hash[:8]+")"),
			Type:      providers.ResourceTypeMagnet,
			Source:    "mikan",
			Provider:  SourceAnime,
			URL:       "magnet:?xt=urn:btih:" + hash,
			InfoHash:  hash,
			Datetime:  firstNonEmpty(itemDate, torrentDate),
			SizeBytes: sz,
			RawType:   "magnet",
		})
	}
	return out
}

func xmlTagRaw(xmlText, tag string) string {
	re := regexp.MustCompile(`(?is)<` + tag + `\b[^>]*>(.*?)</` + tag + `>`)
	m := re.FindStringSubmatch(xmlText)
	if len(m) == 2 {
		return m[1]
	}
	return ""
}

func xmlTagText(xmlText, tag string) string {
	return unwrapXMLValue(xmlTagRaw(xmlText, tag))
}

func unwrapXMLValue(raw string) string {
	re := regexp.MustCompile(`(?s)<!\[CDATA\[(.*?)\]\]>`)
	return strings.TrimSpace(decodeHTMLEntities(re.ReplaceAllString(raw, "$1")))
}

func xmlAttrValue(attrs, name string) string {
	re := regexp.MustCompile(`(?i)\b` + name + `\s*=\s*(?:"([^"]*)"|'([^']*)')`)
	m := re.FindStringSubmatch(attrs)
	if len(m) == 3 {
		return strings.TrimSpace(firstNonEmpty(m[1], m[2]))
	}
	return ""
}

// ============================================================================
// 四、XiaoyaProvider（纯 PostgreSQL xunying_v2.xiaoya_index pg_trgm，严禁 SQLite）
// ============================================================================

// XiaoyaIndexEntry 表示 xunying_v2.xiaoya_index 表的单条索引记录。
type XiaoyaIndexEntry struct {
	EntryKey        string    `json:"entryKey"`
	RawTitle        string    `json:"rawTitle"`
	NormalizedTitle string    `json:"normalizedTitle"`
	DoubanID        string    `json:"doubanId,omitempty"`
	MediaType       string    `json:"mediaType,omitempty"`
	Year            int       `json:"year,omitempty"`
	ShareKind       string    `json:"shareKind"` // "115" | "quark" | "123"
	MountPath       string    `json:"mountPath"`
	ShareID         string    `json:"shareId"`
	SharePwd        string    `json:"sharePwd,omitempty"`
	FolderID        string    `json:"folderId,omitempty"`
	EntryPath       string    `json:"entryPath"`
	FileSizeBytes   int64     `json:"fileSizeBytes,omitempty"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

// XiaoyaMatchedEntry 在索引记录上附带命中方式与相似度。
type XiaoyaMatchedEntry struct {
	XiaoyaIndexEntry
	MatchedBy  string  `json:"matchedBy"` // "douban_id" | "exact_title" | "fuzzy_title"
	Similarity float64 `json:"similarity,omitempty"`
}

// XiaoyaSearchQuery 描述小雅索引检索参数。
type XiaoyaSearchQuery struct {
	DoubanIDs        []string
	NormalizedTitles []string
	ShareKinds       []string
	MediaType        string
	Year             int
	Limit            int
}

// XiaoyaIndexStore 抽象纯 PostgreSQL `xunying_v2.xiaoya_index` 存储与检索接口（严禁 SQLite）。
type XiaoyaIndexStore interface {
	FindEntries(ctx context.Context, q XiaoyaSearchQuery) ([]XiaoyaMatchedEntry, error)
	UpsertBatch(ctx context.Context, entries []XiaoyaIndexEntry, batchSize int) (int, error)
}

// XiaoyaSQLRows 抽象最小 SQL 行遍历接口，便于注入 pgx/database/sql 适配而零外部依赖。
type XiaoyaSQLRows interface {
	Next() bool
	Scan(dest ...any) error
	Err() error
	Close()
}

// XiaoyaSQLRunner 抽象最小 PostgreSQL 查询/执行器。
type XiaoyaSQLRunner interface {
	Query(ctx context.Context, sql string, args ...any) (XiaoyaSQLRows, error)
	Exec(ctx context.Context, sql string, args ...any) error
}

// PostgresXiaoyaStore 实现针对 `xunying_v2.xiaoya_index` 的 pg_trgm 检索与批量写入。
type PostgresXiaoyaStore struct {
	runner XiaoyaSQLRunner
}

// NewPostgresXiaoyaStore 创建基于 PostgreSQL `xunying_v2.xiaoya_index` 的小雅存储实例。
func NewPostgresXiaoyaStore(runner XiaoyaSQLRunner) *PostgresXiaoyaStore {
	return &PostgresXiaoyaStore{runner: runner}
}

// UpsertBatch 批量幂等写入 `xunying_v2.xiaoya_index`。
func (s *PostgresXiaoyaStore) UpsertBatch(ctx context.Context, entries []XiaoyaIndexEntry, batchSize int) (int, error) {
	if s.runner == nil {
		return 0, errors.New("小雅 PostgreSQL 执行器未初始化")
	}
	if len(entries) == 0 {
		return 0, nil
	}
	if batchSize <= 0 {
		batchSize = 500
	}
	dedup := make(map[string]XiaoyaIndexEntry, len(entries))
	for _, e := range entries {
		if strings.TrimSpace(e.EntryKey) == "" {
			continue
		}
		if e.NormalizedTitle == "" {
			e.NormalizedTitle = NormalizeXiaoyaTitle(e.RawTitle)
		}
		if e.UpdatedAt.IsZero() {
			e.UpdatedAt = time.Now().UTC()
		}
		dedup[e.EntryKey] = e
	}
	list := make([]XiaoyaIndexEntry, 0, len(dedup))
	for _, e := range dedup {
		list = append(list, e)
	}
	total := 0
	for start := 0; start < len(list); start += batchSize {
		end := start + batchSize
		if end > len(list) {
			end = len(list)
		}
		chunk := list[start:end]
		var sqlBuf strings.Builder
		sqlBuf.WriteString(`INSERT INTO xunying_v2.xiaoya_index (
			entry_key, raw_title, normalized_title, douban_id, media_type, year,
			share_kind, mount_path, share_id, share_pwd, folder_id, entry_path, file_size_bytes, updated_at
		) VALUES `)
		args := make([]any, 0, len(chunk)*14)
		for i, e := range chunk {
			if i > 0 {
				sqlBuf.WriteString(", ")
			}
			base := i * 14
			fmt.Fprintf(&sqlBuf, "($%d,$%d,$%d,$%d,$%d,$%d,$%d,$%d,$%d,$%d,$%d,$%d,$%d,$%d)",
				base+1, base+2, base+3, base+4, base+5, base+6, base+7,
				base+8, base+9, base+10, base+11, base+12, base+13, base+14)
			var doubanPtr, mediaPtr, pwdPtr, folderPtr any
			var yearPtr, sizePtr any
			if e.DoubanID != "" {
				doubanPtr = e.DoubanID
			}
			if e.MediaType != "" {
				mediaPtr = e.MediaType
			}
			if e.Year > 0 {
				yearPtr = e.Year
			}
			if e.SharePwd != "" {
				pwdPtr = e.SharePwd
			}
			if e.FolderID != "" {
				folderPtr = e.FolderID
			}
			if e.FileSizeBytes > 0 {
				sizePtr = e.FileSizeBytes
			}
			args = append(args,
				e.EntryKey, e.RawTitle, e.NormalizedTitle, doubanPtr, mediaPtr, yearPtr,
				e.ShareKind, e.MountPath, e.ShareID, pwdPtr, folderPtr, e.EntryPath, sizePtr, e.UpdatedAt,
			)
		}
		sqlBuf.WriteString(` ON CONFLICT (entry_key) DO UPDATE SET
			raw_title = EXCLUDED.raw_title,
			normalized_title = EXCLUDED.normalized_title,
			douban_id = EXCLUDED.douban_id,
			media_type = EXCLUDED.media_type,
			year = EXCLUDED.year,
			share_kind = EXCLUDED.share_kind,
			mount_path = EXCLUDED.mount_path,
			share_id = EXCLUDED.share_id,
			share_pwd = EXCLUDED.share_pwd,
			folder_id = EXCLUDED.folder_id,
			entry_path = EXCLUDED.entry_path,
			file_size_bytes = EXCLUDED.file_size_bytes,
			updated_at = EXCLUDED.updated_at`)
		if err := s.runner.Exec(ctx, sqlBuf.String(), args...); err != nil {
			return total, fmt.Errorf("批量写入 xunying_v2.xiaoya_index 失败：%s", ScrubSecrets(err.Error()))
		}
		total += len(chunk)
	}
	return total, nil
}

// FindEntries 使用 PostgreSQL `pg_trgm`（similarity + %）与豆瓣精确索引查询 `xunying_v2.xiaoya_index`。
func (s *PostgresXiaoyaStore) FindEntries(ctx context.Context, q XiaoyaSearchQuery) ([]XiaoyaMatchedEntry, error) {
	if s.runner == nil {
		return nil, errors.New("小雅 PostgreSQL 执行器未初始化")
	}
	limit := q.Limit
	if limit <= 0 {
		limit = 100
	}
	primaryTitle := ""
	if len(q.NormalizedTitles) > 0 {
		primaryTitle = q.NormalizedTitles[0]
	}
	var conds []string
	var args []any
	argIdx := 1

	var matchParts []string
	if len(q.DoubanIDs) > 0 {
		matchParts = append(matchParts, fmt.Sprintf("douban_id = ANY($%d::text[])", argIdx))
		args = append(args, q.DoubanIDs)
		argIdx++
	}
	if len(q.NormalizedTitles) > 0 {
		matchParts = append(matchParts, fmt.Sprintf("normalized_title = ANY($%d::text[])", argIdx))
		args = append(args, q.NormalizedTitles)
		argIdx++
	}
	simExpr := "0.0::float8"
	if primaryTitle != "" {
		matchParts = append(matchParts, fmt.Sprintf("normalized_title %% $%d", argIdx))
		simExpr = fmt.Sprintf("similarity(normalized_title, $%d)", argIdx)
		args = append(args, primaryTitle)
		argIdx++
	}
	if len(matchParts) == 0 {
		return []XiaoyaMatchedEntry{}, nil
	}
	conds = append(conds, "("+strings.Join(matchParts, " OR ")+")")
	if len(q.ShareKinds) > 0 {
		conds = append(conds, fmt.Sprintf("share_kind = ANY($%d::text[])", argIdx))
		args = append(args, q.ShareKinds)
		argIdx++
	}
	args = append(args, limit)
	sqlText := fmt.Sprintf(`SELECT
		entry_key, raw_title, normalized_title, COALESCE(douban_id, ''), COALESCE(media_type, ''), COALESCE(year, 0),
		share_kind, mount_path, COALESCE(share_id, ''), COALESCE(share_pwd, ''), COALESCE(folder_id, ''),
		entry_path, COALESCE(file_size_bytes, 0), updated_at, %s AS sim
		FROM xunying_v2.xiaoya_index
		WHERE %s
		ORDER BY (CASE WHEN douban_id IS NOT NULL AND douban_id <> '' THEN 2 ELSE 0 END) DESC, sim DESC
		LIMIT $%d`, simExpr, strings.Join(conds, " AND "), argIdx)

	rows, err := s.runner.Query(ctx, sqlText, args...)
	if err != nil {
		return nil, fmt.Errorf("检索 xunying_v2.xiaoya_index 失败：%s", ScrubSecrets(err.Error()))
	}
	defer rows.Close()

	doubanSet := make(map[string]bool, len(q.DoubanIDs))
	for _, d := range q.DoubanIDs {
		doubanSet[d] = true
	}
	titleSet := make(map[string]bool, len(q.NormalizedTitles))
	for _, t := range q.NormalizedTitles {
		titleSet[t] = true
	}

	var out []XiaoyaMatchedEntry
	for rows.Next() {
		var item XiaoyaMatchedEntry
		if err := rows.Scan(
			&item.EntryKey, &item.RawTitle, &item.NormalizedTitle, &item.DoubanID, &item.MediaType, &item.Year,
			&item.ShareKind, &item.MountPath, &item.ShareID, &item.SharePwd, &item.FolderID,
			&item.EntryPath, &item.FileSizeBytes, &item.UpdatedAt, &item.Similarity,
		); err != nil {
			return nil, fmt.Errorf("读取小雅索引行失败：%s", ScrubSecrets(err.Error()))
		}
		switch {
		case item.DoubanID != "" && doubanSet[item.DoubanID]:
			item.MatchedBy = "douban_id"
		case titleSet[item.NormalizedTitle]:
			item.MatchedBy = "exact_title"
		default:
			item.MatchedBy = "fuzzy_title"
		}
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("遍历小雅索引结果异常：%s", ScrubSecrets(err.Error()))
	}
	return out, nil
}

// InMemoryXiaoyaStore 提供内存索引与类 pg_trgm 三元组相似度检索（用于单元测试与离线预演）。
type InMemoryXiaoyaStore struct {
	mu      sync.RWMutex
	entries map[string]XiaoyaIndexEntry
}

// NewInMemoryXiaoyaStore 创建内存小雅索引存储。
func NewInMemoryXiaoyaStore() *InMemoryXiaoyaStore {
	return &InMemoryXiaoyaStore{entries: make(map[string]XiaoyaIndexEntry)}
}

func (m *InMemoryXiaoyaStore) UpsertBatch(_ context.Context, entries []XiaoyaIndexEntry, _ int) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	count := 0
	for _, e := range entries {
		if strings.TrimSpace(e.EntryKey) == "" {
			continue
		}
		if e.NormalizedTitle == "" {
			e.NormalizedTitle = NormalizeXiaoyaTitle(e.RawTitle)
		}
		m.entries[e.EntryKey] = e
		count++
	}
	return count, nil
}

func (m *InMemoryXiaoyaStore) FindEntries(_ context.Context, q XiaoyaSearchQuery) ([]XiaoyaMatchedEntry, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	doubanSet := make(map[string]bool, len(q.DoubanIDs))
	for _, d := range q.DoubanIDs {
		doubanSet[d] = true
	}
	titleSet := make(map[string]bool, len(q.NormalizedTitles))
	for _, t := range q.NormalizedTitles {
		titleSet[t] = true
	}
	kindSet := make(map[string]bool, len(q.ShareKinds))
	for _, k := range q.ShareKinds {
		kindSet[k] = true
	}
	var out []XiaoyaMatchedEntry
	for _, e := range m.entries {
		if len(kindSet) > 0 && !kindSet[e.ShareKind] {
			continue
		}
		matchedBy := ""
		sim := 0.0
		if e.DoubanID != "" && doubanSet[e.DoubanID] {
			matchedBy = "douban_id"
			sim = 1.0
		} else if titleSet[e.NormalizedTitle] {
			matchedBy = "exact_title"
			sim = 1.0
		} else {
			best := 0.0
			for _, t := range q.NormalizedTitles {
				if t == "" || e.NormalizedTitle == "" {
					continue
				}
				if strings.Contains(e.NormalizedTitle, t) || strings.Contains(t, e.NormalizedTitle) {
					if 0.8 > best {
						best = 0.8
					}
				} else if s := trigramSimilarity(e.NormalizedTitle, t); s > best {
					best = s
				}
			}
			if best >= 0.3 {
				matchedBy = "fuzzy_title"
				sim = best
			}
		}
		if matchedBy != "" {
			out = append(out, XiaoyaMatchedEntry{XiaoyaIndexEntry: e, MatchedBy: matchedBy, Similarity: sim})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		rank := func(m string) int {
			switch m {
			case "douban_id":
				return 3
			case "exact_title":
				return 2
			default:
				return 1
			}
		}
		if rank(out[i].MatchedBy) != rank(out[j].MatchedBy) {
			return rank(out[i].MatchedBy) > rank(out[j].MatchedBy)
		}
		return out[i].Similarity > out[j].Similarity
	})
	limit := q.Limit
	if limit <= 0 {
		limit = 50
	}
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func trigramSimilarity(a, b string) float64 {
	grams := func(s string) map[string]bool {
		padded := "  " + s + " "
		r := []rune(padded)
		g := make(map[string]bool)
		for i := 0; i+3 <= len(r); i++ {
			g[string(r[i:i+3])] = true
		}
		return g
	}
	ga, gb := grams(a), grams(b)
	if len(ga) == 0 || len(gb) == 0 {
		return 0
	}
	inter := 0
	for k := range ga {
		if gb[k] {
			inter++
		}
	}
	union := len(ga) + len(gb) - inter
	if union == 0 {
		return 0
	}
	return float64(inter) / float64(union)
}

var (
	reXiaoyaIDTag   = regexp.MustCompile(`(?i)\{(?:douban|tmdb|imdb)[:\-_=]?[^}]*\}|\[(?:douban|tmdb|imdb)[:\-_=]?[^\]]*\]`)
	reXiaoyaYear    = regexp.MustCompile(`[（(]\s*(?:19|20)\d{2}\s*[)）]`)
	reXiaoyaSeason  = regexp.MustCompile(`(?i)第\s*[一二三四五六七八九十百千万零两0-9]{1,4}\s*[季部辑]|(?:^|[\s._\-/])season\s*0*\d{1,2}(?:$|[\s._\-/])|(?:^|[\s._\-/])s0*\d{1,2}(?:$|[\s._\-/])|[（(]?\s*全\s*\d+\s*[集话期]\s*[)）]?`)
	reXiaoyaShareID = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
)

// NormalizeXiaoyaTitle 执行与老版一致的小雅片名归一化。
func NormalizeXiaoyaTitle(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = reXiaoyaIDTag.ReplaceAllString(s, " ")
	s = reXiaoyaYear.ReplaceAllString(s, " ")
	s = reXiaoyaSeason.ReplaceAllString(s, " ")
	s = strings.ToLower(s)
	var b strings.Builder
	for _, r := range s {
		if unicode.IsPunct(r) || unicode.IsSymbol(r) || unicode.IsSpace(r) {
			continue
		}
		b.WriteRune(r)
	}
	if b.Len() > 0 {
		return b.String()
	}
	return strings.ToLower(strings.Join(strings.Fields(raw), ""))
}

// BuildXiaoyaShareURL 拼装标准网盘分享 URL 并通过 providers.ParseShareURL 严格验证。
func BuildXiaoyaShareURL(shareKind, shareID, sharePwd string) string {
	id := strings.TrimSpace(shareID)
	if id == "" || !reXiaoyaShareID.MatchString(id) {
		return ""
	}
	pwd := strings.TrimSpace(sharePwd)
	raw := ""
	switch shareKind {
	case providers.ResourceType115:
		raw = "https://115.com/s/" + id
		if pwd != "" {
			raw += "?password=" + url.QueryEscape(pwd)
		}
	case providers.ResourceTypeQuark:
		raw = "https://pan.quark.cn/s/" + id
		if pwd != "" {
			raw += "?pwd=" + url.QueryEscape(pwd)
		}
	case providers.ResourceType123:
		raw = "https://www.123pan.com/s/" + id
		if pwd != "" {
			raw += "?pwd=" + url.QueryEscape(pwd)
		}
	default:
		return ""
	}
	t, _, _, ok := providers.ParseShareURL(raw)
	if !ok || t != shareKind {
		return ""
	}
	return raw
}

// XiaoyaProvider 是基于纯 PostgreSQL `xunying_v2.xiaoya_index` 的小雅检索源。
type XiaoyaProvider struct {
	store                   XiaoyaIndexStore
	maxResults              int
	resolveDoubanIDsByTMDB  func(ctx context.Context, tmdbID int, mediaType string) ([]string, error)
}

// NewXiaoyaProvider 创建小雅检索源实例。
func NewXiaoyaProvider(store XiaoyaIndexStore, resolveDouban func(ctx context.Context, tmdbID int, mediaType string) ([]string, error)) *XiaoyaProvider {
	return &XiaoyaProvider{
		store:                  store,
		maxResults:             50,
		resolveDoubanIDsByTMDB: resolveDouban,
	}
}

// Name 返回资源源标识。
func (p *XiaoyaProvider) Name() string { return SourceXiaoya }

// Search 实现 providers.ResourceSource 接口。
func (p *XiaoyaProvider) Search(ctx context.Context, query string, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	return p.SearchWithContext(ctx, SearchRequest{Keyword: query}, allowedTypes)
}

// SearchWithContext 支持豆瓣 ID 精确匹配与片名归一化模糊检索。
func (p *XiaoyaProvider) SearchWithContext(ctx context.Context, req SearchRequest, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	if p.store == nil {
		return []providers.ResourceCandidate{}, nil
	}
	allowed := buildAllowedTypeSet(allowedTypes)
	var kinds []string
	for _, k := range []string{providers.ResourceType115, providers.ResourceTypeQuark, providers.ResourceType123} {
		if allowed == nil || allowed[k] {
			kinds = append(kinds, k)
		}
	}
	if len(kinds) == 0 {
		return []providers.ResourceCandidate{}, nil
	}
	var doubanIDs []string
	seenDB := make(map[string]bool)
	addDouban := func(raw string) {
		var buf strings.Builder
		for _, r := range raw {
			if r >= '0' && r <= '9' {
				buf.WriteRune(r)
			}
		}
		if s := buf.String(); s != "" && !seenDB[s] {
			seenDB[s] = true
			doubanIDs = append(doubanIDs, s)
		}
	}
	if req.Media != nil {
		addDouban(req.Media.DoubanID)
		if req.Media.TMDBID > 0 && p.resolveDoubanIDsByTMDB != nil {
			if resolved, err := p.resolveDoubanIDsByTMDB(ctx, req.Media.TMDBID, req.Media.MediaType); err == nil {
				for _, id := range resolved {
					addDouban(id)
				}
			}
		}
	}
	rawTitles := []string{req.Keyword}
	if req.Media != nil {
		rawTitles = append(rawTitles, req.Media.Title, req.Media.OriginalTitle)
		rawTitles = append(rawTitles, req.Media.Aliases...)
	}
	seenT := make(map[string]bool)
	var normTitles []string
	for _, rt := range rawTitles {
		if nt := NormalizeXiaoyaTitle(rt); nt != "" && !seenT[nt] {
			seenT[nt] = true
			normTitles = append(normTitles, nt)
		}
	}
	if len(doubanIDs) == 0 && len(normTitles) == 0 {
		return []providers.ResourceCandidate{}, nil
	}

	entries, err := p.store.FindEntries(ctx, XiaoyaSearchQuery{
		DoubanIDs:        doubanIDs,
		NormalizedTitles: normTitles,
		ShareKinds:       kinds,
		Limit:            p.maxResults * 2,
	})
	if err != nil {
		return nil, err
	}
	seenURL := make(map[string]bool)
	out := make([]providers.ResourceCandidate, 0, len(entries))
	for _, ent := range entries {
		shareURL := BuildXiaoyaShareURL(ent.ShareKind, ent.ShareID, ent.SharePwd)
		if shareURL == "" {
			continue
		}
		dk := shareURL + "::" + ent.FolderID
		if seenURL[dk] {
			continue
		}
		seenURL[dk] = true
		cleanURL, _ := providers.SplitShareURLAndPassword(shareURL, ent.SharePwd)
		extra := map[string]any{
			"mountPath": ent.MountPath,
			"entryPath": ent.EntryPath,
			"matchedBy": ent.MatchedBy,
		}
		if ent.FolderID != "" {
			extra["folderId"] = ent.FolderID
		}
		if ent.DoubanID != "" {
			extra["doubanId"] = ent.DoubanID
		}
		out = append(out, providers.ResourceCandidate{
			ID:        candidateID(SourceXiaoya, req.Keyword, dk, len(out)),
			Title:     ent.RawTitle,
			Type:      ent.ShareKind,
			Source:    SourceXiaoya,
			Provider:  SourceXiaoya,
			URL:       cleanURL,
			Password:  ent.SharePwd,
			SizeBytes: ent.FileSizeBytes,
			Extra:     extra,
		})
		if len(out) >= p.maxResults {
			break
		}
	}
	return out, nil
}

// ============================================================================
// 五、HDHiveProvider（3 模式鉴权 + OAuth 防开放重定向 + 延迟解锁）
// ============================================================================

const (
	DefaultHDHiveBaseURL     = "https://hdhive.com"
	hdhiveRefreshWindow      = 120 * time.Second
	HDHiveAuthOwnOpenAPI     = "own_openapi"
	HDHiveAuthOAuthBroker    = "oauth_broker"
	HDHiveAuthManualToken    = "manual_token"
)

var hdhiveOfficialHosts = map[string]bool{
	"hdhive.com":     true,
	"www.hdhive.com": true,
	"re0.me":         true,
	"www.re0.me":     true,
}

// HDHiveTokenBundle 保存 HDHive 访问/刷新令牌。
type HDHiveTokenBundle struct {
	AccessToken  string     `json:"accessToken"`
	RefreshToken string     `json:"refreshToken,omitempty"`
	TokenType    string     `json:"tokenType,omitempty"`
	ExpiresAt    *time.Time `json:"expiresAt,omitempty"`
	UpdatedAt    time.Time  `json:"updatedAt"`
}

// HDHiveTokenStore 抽象 HDHive 令牌持久化接口。
type HDHiveTokenStore interface {
	Read(ctx context.Context) (*HDHiveTokenBundle, error)
	Write(ctx context.Context, bundle *HDHiveTokenBundle) error
}

// InMemoryHDHiveTokenStore 是线程安全的内存令牌存储。
type InMemoryHDHiveTokenStore struct {
	mu     sync.RWMutex
	bundle *HDHiveTokenBundle
}

func NewInMemoryHDHiveTokenStore(initial *HDHiveTokenBundle) *InMemoryHDHiveTokenStore {
	s := &InMemoryHDHiveTokenStore{}
	if initial != nil {
		cp := *initial
		s.bundle = &cp
	}
	return s
}

func (s *InMemoryHDHiveTokenStore) Read(_ context.Context) (*HDHiveTokenBundle, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.bundle == nil {
		return nil, nil
	}
	cp := *s.bundle
	if s.bundle.ExpiresAt != nil {
		t := *s.bundle.ExpiresAt
		cp.ExpiresAt = &t
	}
	return &cp, nil
}

func (s *InMemoryHDHiveTokenStore) Write(_ context.Context, b *HDHiveTokenBundle) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if b == nil {
		s.bundle = nil
		return nil
	}
	cp := *b
	if b.ExpiresAt != nil {
		t := *b.ExpiresAt
		cp.ExpiresAt = &t
	}
	s.bundle = &cp
	return nil
}

// ValidateHDHiveBaseURL 校验 HDHive 站点根地址。
func ValidateHDHiveBaseURL(raw string) (string, error) {
	cand := firstNonEmpty(raw, DefaultHDHiveBaseURL)
	return validateServiceURL(cand, urlValidateOptions{
		label:         "HDHive 服务地址",
		requireOrigin: true,
		officialHTTPS: hdhiveOfficialHosts,
	})
}

// ValidateHDHiveOAuthBrokerURL 校验 HDHive OAuth Broker 中转地址。
func ValidateHDHiveOAuthBrokerURL(raw string) (string, error) {
	return validateServiceURL(raw, urlValidateOptions{
		label:         "HDHive OAuth Broker 地址",
		officialHTTPS: hdhiveOfficialHosts,
	})
}

// ValidateOAuthCallbackURL 严格校验 OAuth redirect_uri 与回调参数，防止开放重定向与 CSRF 伪造。
func ValidateOAuthCallbackURL(expectedRedirectURI, candidateRedirectURI, expectedState, receivedState string) error {
	if strings.TrimSpace(expectedState) == "" || strings.TrimSpace(receivedState) == "" {
		return errors.New("OAuth 回调缺少 state 防伪参数")
	}
	if subtle.ConstantTimeCompare([]byte(expectedState), []byte(receivedState)) != 1 {
		return errors.New("OAuth state 校验失败，疑似 CSRF 或伪造回调")
	}
	if err := checkSafeOAuthRedirectURI(expectedRedirectURI); err != nil {
		return fmt.Errorf("预期回调地址不安全：%w", err)
	}
	if strings.TrimSpace(candidateRedirectURI) != "" {
		if err := checkSafeOAuthRedirectURI(candidateRedirectURI); err != nil {
			return fmt.Errorf("拒绝非安全 OAuth 重定向：%w", err)
		}
		expU, _ := url.Parse(strings.TrimSpace(expectedRedirectURI))
		candU, _ := url.Parse(strings.TrimSpace(candidateRedirectURI))
		if !strings.EqualFold(expU.Scheme, candU.Scheme) || !strings.EqualFold(expU.Host, candU.Host) || expU.Path != candU.Path {
			return errors.New("OAuth 回调地址与授权登记源或路径不一致，已拦截开放重定向")
		}
	}
	return nil
}

func checkSafeOAuthRedirectURI(raw string) error {
	t := strings.TrimSpace(raw)
	if t == "" {
		return errors.New("redirect_uri 不能为空")
	}
	if strings.HasPrefix(t, "//") || strings.Contains(t, `\`) || strings.ContainsAny(t, "\r\n\t\x00") {
		return errors.New("redirect_uri 含非法前缀或控制字符")
	}
	u, err := url.Parse(t)
	if err != nil {
		return errors.New("redirect_uri 格式无效")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return errors.New("redirect_uri 仅允许 http 或 https 协议")
	}
	if u.User != nil {
		return errors.New("redirect_uri 禁止携带用户信息")
	}
	if u.Fragment != "" {
		return errors.New("redirect_uri 禁止携带锚点片段")
	}
	if u.Host == "" {
		return errors.New("redirect_uri 缺少主机名")
	}
	if scheme == "http" && !isLoopbackHost(u.Hostname()) {
		return errors.New("非本地回环 OAuth redirect_uri 必须使用 https")
	}
	return nil
}

// ParseManualHDHiveToken 解析手动粘贴的 JWT/Bearer 或 JSON 令牌包。
func ParseManualHDHiveToken(raw string, now time.Time) (*HDHiveTokenBundle, error) {
	t := strings.TrimSpace(raw)
	if t == "" {
		return nil, errors.New("请粘贴有效的 HDHive Token 或令牌 JSON")
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if strings.HasPrefix(t, "{") {
		var obj map[string]any
		if err := json.Unmarshal([]byte(t), &obj); err != nil {
			return nil, errors.New("HDHive 令牌 JSON 格式无效")
		}
		if nested, ok := obj["data"].(map[string]any); ok {
			if readStringField(nested, "access_token", "accessToken") != "" {
				obj = nested
			}
		}
		return buildHDHiveTokenBundle(obj, now, "")
	}
	stripped := strings.TrimSpace(regexp.MustCompile(`(?i)^bearer\s+`).ReplaceAllString(t, ""))
	if stripped == "" || strings.ContainsAny(stripped, " \t\r\n") {
		return nil, errors.New("HDHive Token 格式无效，不能包含空白字符")
	}
	bundle := &HDHiveTokenBundle{
		AccessToken: stripped,
		TokenType:   "Bearer",
		ExpiresAt:   extractJWTExpiry(stripped),
		UpdatedAt:   now,
	}
	return bundle, nil
}

func extractJWTExpiry(token string) *time.Time {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil
	}
	var claims map[string]any
	if json.Unmarshal(payload, &claims) != nil {
		return nil
	}
	if exp := readIntField(claims, "exp"); exp > 0 {
		t := time.Unix(int64(exp), 0).UTC()
		return &t
	}
	return nil
}

func buildHDHiveTokenBundle(obj map[string]any, now time.Time, fallbackRefresh string) (*HDHiveTokenBundle, error) {
	access := readStringField(obj, "access_token", "accessToken")
	if access == "" {
		return nil, errors.New("HDHive 令牌响应缺少 access_token")
	}
	refresh := firstNonEmpty(readStringField(obj, "refresh_token", "refreshToken"), fallbackRefresh)
	tokType := firstNonEmpty(readStringField(obj, "token_type", "tokenType"), "Bearer")
	var exp *time.Time
	if expStr := readStringField(obj, "expires_at", "expiresAt"); expStr != "" {
		if parsed, err := time.Parse(time.RFC3339, expStr); err == nil {
			exp = &parsed
		}
	} else if expIn := readIntField(obj, "expires_in", "expiresIn"); expIn > 0 {
		t := now.Add(time.Duration(expIn) * time.Second).UTC()
		exp = &t
	} else {
		exp = extractJWTExpiry(access)
	}
	return &HDHiveTokenBundle{
		AccessToken:  access,
		RefreshToken: refresh,
		TokenType:    tokType,
		ExpiresAt:    exp,
		UpdatedAt:    now,
	}, nil
}

// HDHiveConfig 描述 HDHive 3 模式接入配置。
type HDHiveConfig struct {
	Enabled           bool
	AuthMode          string // "own_openapi" | "oauth_broker" | "manual_token"
	BaseURL           string
	ClientID          string
	ClientSecret      string
	APIKey            string
	OAuthBrokerURL    string
	OAuthBrokerSecret string
	TokenStore        HDHiveTokenStore
}

// BuildHDHiveOAuthAuthorizeURL 构造 HDHive 授权跳转地址并严格校验 redirect_uri 防开放重定向。
func (cfg HDHiveConfig) BuildOAuthAuthorizeURL(redirectURI, state, scope string) (string, error) {
	if err := checkSafeOAuthRedirectURI(redirectURI); err != nil {
		return "", fmt.Errorf("拒绝不安全的 OAuth redirect_uri：%w", err)
	}
	if strings.TrimSpace(state) == "" {
		return "", errors.New("缺少 OAuth state 防伪参数")
	}
	base, err := ValidateHDHiveBaseURL(cfg.BaseURL)
	if err != nil {
		return "", err
	}
	switch cfg.AuthMode {
	case HDHiveAuthOwnOpenAPI:
		if strings.TrimSpace(cfg.ClientID) == "" {
			return "", errors.New("own_openapi 模式缺少 client_id 配置")
		}
		u, _ := url.Parse(base + "/oauth/authorize")
		q := u.Query()
		q.Set("response_type", "code")
		q.Set("client_id", strings.TrimSpace(cfg.ClientID))
		q.Set("redirect_uri", strings.TrimSpace(redirectURI))
		q.Set("state", strings.TrimSpace(state))
		if strings.TrimSpace(scope) != "" {
			q.Set("scope", strings.TrimSpace(scope))
		}
		u.RawQuery = q.Encode()
		return u.String(), nil
	case HDHiveAuthOAuthBroker:
		broker, err := ValidateHDHiveOAuthBrokerURL(cfg.OAuthBrokerURL)
		if err != nil {
			return "", err
		}
		u, _ := url.Parse(broker)
		q := u.Query()
		q.Set("redirect_uri", strings.TrimSpace(redirectURI))
		q.Set("state", strings.TrimSpace(state))
		q.Set("target_base_url", base)
		if strings.TrimSpace(cfg.ClientID) != "" {
			q.Set("client_id", strings.TrimSpace(cfg.ClientID))
		}
		if strings.TrimSpace(scope) != "" {
			q.Set("scope", strings.TrimSpace(scope))
		}
		u.RawQuery = q.Encode()
		return u.String(), nil
	default:
		return "", errors.New("手动 Token 模式无需跳转 OAuth 授权")
	}
}

// HDHiveProvider 实现 HDHive 影巢资源检索与按需延迟解锁（Search 绝不扣积分）。
type HDHiveProvider struct {
	cfg        HDHiveConfig
	baseURL    string
	brokerURL  string
	tokenStore HDHiveTokenStore
	http       *declarativeHTTP
	now        func() time.Time
	refreshMu  sync.Mutex
}

// NewHDHiveProvider 创建 HDHive 资源源实例。
func NewHDHiveProvider(cfg HDHiveConfig, httpClient *http.Client) (*HDHiveProvider, error) {
	base, err := ValidateHDHiveBaseURL(cfg.BaseURL)
	if err != nil {
		return nil, err
	}
	broker := ""
	if cfg.AuthMode == HDHiveAuthOAuthBroker || strings.TrimSpace(cfg.OAuthBrokerURL) != "" {
		broker, err = ValidateHDHiveOAuthBrokerURL(cfg.OAuthBrokerURL)
		if err != nil {
			return nil, err
		}
	}
	store := cfg.TokenStore
	if store == nil {
		store = NewInMemoryHDHiveTokenStore(nil)
	}
	if cfg.AuthMode == "" {
		cfg.AuthMode = HDHiveAuthManualToken
	}
	p := &HDHiveProvider{
		cfg:        cfg,
		baseURL:    base,
		brokerURL:  broker,
		tokenStore: store,
		now:        time.Now,
	}
	p.http = newDeclarativeHTTP(httpClient, 15*time.Second, true, func() []string {
		return []string{p.cfg.APIKey, p.cfg.ClientSecret, p.cfg.OAuthBrokerSecret}
	})
	return p, nil
}

// Name 返回资源源标识。
func (p *HDHiveProvider) Name() string { return SourceHDHive }

// ExchangeOAuthCode 使用授权码换取令牌（禁止 30x 跳转，演练拦截）。
func (p *HDHiveProvider) ExchangeOAuthCode(ctx context.Context, code, redirectURI string) (*HDHiveTokenBundle, error) {
	if isRehearsalMode() {
		return nil, errors.New("演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用 HDHive OAuth 换密请求")
	}
	if err := checkSafeOAuthRedirectURI(redirectURI); err != nil {
		return nil, fmt.Errorf("拒绝不安全的 OAuth redirect_uri：%w", err)
	}
	if strings.TrimSpace(code) == "" {
		return nil, errors.New("缺少 OAuth 授权码 code")
	}
	endpoint := ""
	headers := map[string]string{"Content-Type": "application/json", "Accept": "application/json"}
	bodyMap := map[string]any{
		"grant_type":   "authorization_code",
		"code":         strings.TrimSpace(code),
		"redirect_uri": strings.TrimSpace(redirectURI),
	}
	switch p.cfg.AuthMode {
	case HDHiveAuthOwnOpenAPI:
		endpoint = p.baseURL + "/api/open/oauth/token"
		if p.cfg.APIKey != "" {
			headers["X-API-Key"] = p.cfg.APIKey
		}
		bodyMap["client_id"] = p.cfg.ClientID
		if p.cfg.ClientSecret != "" {
			bodyMap["client_secret"] = p.cfg.ClientSecret
		}
	case HDHiveAuthOAuthBroker:
		endpoint = strings.TrimRight(p.brokerURL, "/") + "/token"
		if p.cfg.OAuthBrokerSecret != "" {
			headers["X-Broker-Secret"] = p.cfg.OAuthBrokerSecret
			bodyMap["client_secret"] = p.cfg.OAuthBrokerSecret
		}
		bodyMap["target_base_url"] = p.baseURL
		if p.cfg.ClientID != "" {
			bodyMap["client_id"] = p.cfg.ClientID
		}
	default:
		return nil, errors.New("当前鉴权模式不支持 OAuth 换密")
	}
	buf, _ := json.Marshal(bodyMap)
	resp, err := p.http.do(ctx, http.MethodPost, endpoint, headers, bytes.NewReader(buf), "HDHive OAuth")
	if err != nil {
		return nil, err
	}
	if isRedirectStatus(resp.Status) {
		return nil, fmt.Errorf("HDHive OAuth 换密拒绝重定向响应（HTTP %d），防止凭证泄露", resp.Status)
	}
	if !resp.OK() {
		return nil, fmt.Errorf("HDHive OAuth 换密失败（HTTP %d）", resp.Status)
	}
	var obj map[string]any
	if err := json.Unmarshal(resp.Body, &obj); err != nil {
		return nil, errors.New("HDHive OAuth 令牌响应格式无效")
	}
	if nested, ok := obj["data"].(map[string]any); ok && readStringField(nested, "access_token", "accessToken") != "" {
		obj = nested
	}
	bundle, err := buildHDHiveTokenBundle(obj, p.now().UTC(), "")
	if err != nil {
		return nil, err
	}
	_ = p.tokenStore.Write(ctx, bundle)
	return bundle, nil
}

func (p *HDHiveProvider) getValidToken(ctx context.Context, failedToken string) (string, error) {
	b, _ := p.tokenStore.Read(ctx)
	now := p.now()
	if failedToken == "" && b != nil && b.AccessToken != "" && (b.ExpiresAt == nil || b.ExpiresAt.Sub(now) >= hdhiveRefreshWindow) {
		return b.AccessToken, nil
	}
	p.refreshMu.Lock()
	defer p.refreshMu.Unlock()
	b, _ = p.tokenStore.Read(ctx)
	now = p.now()
	if b != nil && b.AccessToken != "" && b.AccessToken != failedToken && (b.ExpiresAt == nil || b.ExpiresAt.Sub(now) >= hdhiveRefreshWindow) {
		return b.AccessToken, nil
	}
	if b == nil || b.RefreshToken == "" {
		if failedToken == "" && b != nil && b.AccessToken != "" && (b.ExpiresAt == nil || now.Before(*b.ExpiresAt)) {
			return b.AccessToken, nil
		}
		return "", errors.New("HDHive 访问令牌已失效且缺少 refresh_token，请重新授权或更新 Token")
	}
	endpoint := p.baseURL + "/api/open/oauth/token"
	headers := map[string]string{"Content-Type": "application/json", "Accept": "application/json"}
	bodyMap := map[string]any{"grant_type": "refresh_token", "refresh_token": b.RefreshToken}
	useBroker := p.cfg.AuthMode == HDHiveAuthOAuthBroker || (p.cfg.AuthMode == HDHiveAuthManualToken && p.brokerURL != "" && p.cfg.ClientID == "" && p.cfg.APIKey == "")
	if useBroker {
		endpoint = strings.TrimRight(p.brokerURL, "/") + "/refresh"
		if p.cfg.OAuthBrokerSecret != "" {
			headers["X-Broker-Secret"] = p.cfg.OAuthBrokerSecret
			bodyMap["client_secret"] = p.cfg.OAuthBrokerSecret
		}
		bodyMap["target_base_url"] = p.baseURL
	} else {
		if p.cfg.APIKey != "" {
			headers["X-API-Key"] = p.cfg.APIKey
		}
		if p.cfg.ClientID != "" {
			bodyMap["client_id"] = p.cfg.ClientID
		}
		if p.cfg.ClientSecret != "" {
			bodyMap["client_secret"] = p.cfg.ClientSecret
		}
	}
	buf, _ := json.Marshal(bodyMap)
	resp, err := p.http.do(ctx, http.MethodPost, endpoint, headers, bytes.NewReader(buf), "HDHive 刷新令牌")
	if err != nil {
		return "", err
	}
	if isRedirectStatus(resp.Status) {
		return "", fmt.Errorf("HDHive 刷新令牌拒绝重定向（HTTP %d）", resp.Status)
	}
	if resp.Status == 400 || resp.Status == 401 || resp.Status == 403 {
		_ = p.tokenStore.Write(ctx, &HDHiveTokenBundle{UpdatedAt: p.now().UTC()})
		return "", fmt.Errorf("HDHive 刷新令牌已失效（HTTP %d），已清空会话", resp.Status)
	}
	if !resp.OK() {
		return "", fmt.Errorf("HDHive 刷新令牌失败（HTTP %d）", resp.Status)
	}
	var obj map[string]any
	if err := json.Unmarshal(resp.Body, &obj); err != nil {
		return "", errors.New("HDHive 刷新令牌响应格式无效")
	}
	if nested, ok := obj["data"].(map[string]any); ok && readStringField(nested, "access_token", "accessToken") != "" {
		obj = nested
	}
	next, err := buildHDHiveTokenBundle(obj, p.now().UTC(), b.RefreshToken)
	if err != nil {
		return "", err
	}
	_ = p.tokenStore.Write(ctx, next)
	return next.AccessToken, nil
}

func (p *HDHiveProvider) requestWithAuth(ctx context.Context, method, pathWithQuery string, body any) (*httpResponse, error) {
	token, err := p.getValidToken(ctx, "")
	if err != nil {
		return nil, err
	}
	send := func(tok string) (*httpResponse, error) {
		headers := map[string]string{
			"Authorization": "Bearer " + tok,
			"Accept":        "application/json",
		}
		if p.cfg.APIKey != "" {
			headers["X-API-Key"] = p.cfg.APIKey
		}
		var reader *bytes.Reader
		if body != nil {
			buf, _ := json.Marshal(body)
			headers["Content-Type"] = "application/json"
			reader = bytes.NewReader(buf)
		}
		var rBody *bytes.Reader
		if reader != nil {
			rBody = reader
		}
		var resp *httpResponse
		var rErr error
		if rBody != nil {
			resp, rErr = p.http.do(ctx, method, p.baseURL+pathWithQuery, headers, rBody, "HDHive")
		} else {
			resp, rErr = p.http.do(ctx, method, p.baseURL+pathWithQuery, headers, nil, "HDHive")
		}
		if rErr != nil {
			return nil, rErr
		}
		if isRedirectStatus(resp.Status) {
			return nil, fmt.Errorf("HDHive 拒绝重定向响应（HTTP %d），防止凭证泄露", resp.Status)
		}
		return resp, nil
	}
	resp, err := send(token)
	if err != nil {
		return nil, err
	}
	if resp.Status == http.StatusUnauthorized {
		newTok, rErr := p.getValidToken(ctx, token)
		if rErr != nil {
			return nil, rErr
		}
		return send(newTok)
	}
	return resp, nil
}

// Search 实现 providers.ResourceSource 接口（只读检索，绝不扣积分）。
func (p *HDHiveProvider) Search(ctx context.Context, query string, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	return p.SearchWithContext(ctx, SearchRequest{Keyword: query}, allowedTypes)
}

// SearchWithContext 优先按 TMDB ID 检索 HDHive，未命中回退关键词检索。
func (p *HDHiveProvider) SearchWithContext(ctx context.Context, req SearchRequest, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	if isRehearsalMode() || !p.cfg.Enabled {
		return []providers.ResourceCandidate{}, nil
	}
	allowed := buildAllowedTypeSet(allowedTypes)
	kw := strings.TrimSpace(req.Keyword)
	tmdbID := 0
	mt := "movie"
	if req.Media != nil {
		tmdbID = req.Media.TMDBID
		if req.Media.MediaType == "tv" || req.Media.MediaType == "anime" {
			mt = "tv"
		}
	}
	if tmdbID <= 0 && kw == "" {
		return []providers.ResourceCandidate{}, nil
	}
	var rawItems []any
	if tmdbID > 0 {
		q := url.Values{"tmdb_id": {strconv.Itoa(tmdbID)}, "media_type": {mt}}
		if req.Media != nil && req.Media.SeasonNumber > 0 {
			q.Set("season", strconv.Itoa(req.Media.SeasonNumber))
		}
		resp, err := p.requestWithAuth(ctx, http.MethodGet, "/api/open/resources?"+q.Encode(), nil)
		if err != nil {
			return nil, err
		}
		if resp.Status != http.StatusNotFound {
			if !resp.OK() {
				return nil, fmt.Errorf("HDHive OpenAPI 请求失败（HTTP %d）", resp.Status)
			}
			var data any
			if err := json.Unmarshal(resp.Body, &data); err != nil {
				return nil, errors.New("HDHive OpenAPI 返回非 JSON 响应")
			}
			rawItems = collectArray(data, "resources", "items", "results", "list", "data")
		}
	}
	if len(rawItems) == 0 && kw != "" {
		q := url.Values{"keyword": {kw}}
		if req.Media != nil && req.Media.MediaType != "" {
			q.Set("media_type", mt)
		}
		resp, err := p.requestWithAuth(ctx, http.MethodGet, "/api/open/resources?"+q.Encode(), nil)
		if err != nil {
			return nil, err
		}
		if resp.Status != http.StatusNotFound {
			if !resp.OK() {
				return nil, fmt.Errorf("HDHive OpenAPI 请求失败（HTTP %d）", resp.Status)
			}
			var data any
			if err := json.Unmarshal(resp.Body, &data); err != nil {
				return nil, errors.New("HDHive OpenAPI 返回非 JSON 响应")
			}
			rawItems = collectArray(data, "resources", "items", "results", "list", "data")
		}
	}

	seen := make(map[string]bool)
	out := make([]providers.ResourceCandidate, 0, len(rawItems))
	for _, raw := range rawItems {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		slug := readStringField(m, "slug", "resource_slug", "resource_id", "id", "uuid")
		unlockRef := firstNonEmpty(readStringField(m, "unlock_ref", "unlockRef", "unlock_id", "resource_id"), slug)
		rawURL := readStringField(m, "share_url", "shareUrl", "share_link", "shareLink", "download_url", "downloadUrl", "url", "link")
		cost := readIntField(m, "unlock_cost", "unlockCost", "cost", "points", "price", "credits")
		if cost < 0 {
			cost = 0
		}
		isUnlocked := readBoolField(m, "is_unlocked", "isUnlocked", "unlocked")
		requiresUnlock := readBoolField(m, "requires_unlock", "requiresUnlock", "locked", "is_locked", "isLocked") || rawURL == "" || (cost > 0 && !isUnlocked)
		effSlug := firstNonEmpty(slug, unlockRef, rawURL)
		if effSlug == "" || seen[effSlug] {
			continue
		}
		brand := firstNonEmpty(detectDriveBrandFromURL(rawURL), detectDriveBrandFromHint(readStringField(m, "drive_brand", "driveBrand", "drive_type", "pan_type", "drive", "platform", "channel", "type")))
		if allowed != nil && brand != "" && !allowed[brand] {
			continue
		}
		seen[effSlug] = true
		pwd := readStringField(m, "password", "pwd", "access_code", "accessCode", "extract_code", "extractCode", "code")
		candURL := rawURL
		if requiresUnlock {
			candURL = ""
		}
		candType := brand
		if candType == "" {
			candType = "manual"
		}
		extra := map[string]any{
			"communitySource": SourceHDHive,
			"communitySlug":   effSlug,
			"requiresUnlock":  requiresUnlock,
			"unlockCost":      0,
		}
		if requiresUnlock {
			extra["unlockRef"] = unlockRef
			extra["unlockCost"] = cost
		}
		if brand != "" {
			extra["driveBrandHint"] = brand
		}
		if res := readStringField(m, "resolution", "quality"); res != "" {
			extra["resolution"] = res
		}
		out = append(out, providers.ResourceCandidate{
			ID:        candidateID(SourceHDHive, kw, effSlug, len(out)),
			Title:     firstNonEmpty(readStringField(m, "title", "name", "resource_name", "filename"), "HDHive 资源 ("+effSlug+")"),
			Type:      candType,
			Source:    SourceHDHive,
			Provider:  SourceHDHive,
			URL:       candURL,
			Password:  pwd,
			Datetime:  readStringField(m, "datetime", "updated_at", "created_at", "posted_at"),
			SizeBytes: parseAnySizeBytes(firstNonNil(m["size_bytes"], m["sizeBytes"], m["size"])),
			Extra:     extra,
		})
	}
	return out, nil
}

// UnlockResource 按需解锁 HDHive 资源（区分死链与未扣分错误语义）。
func (p *HDHiveProvider) UnlockResource(ctx context.Context, slug, unlockRef string) UnlockResult {
	if isRehearsalMode() {
		return UnlockResult{NotCharged: true, Reason: "演练模式已禁用 HDHive 外网解锁请求"}
	}
	ref := firstNonEmpty(unlockRef, slug)
	if ref == "" {
		return UnlockResult{NotCharged: true, Reason: "缺少 HDHive 资源解锁标识"}
	}
	resp, err := p.requestWithAuth(ctx, http.MethodPost, "/api/open/resources/"+url.PathEscape(ref)+"/unlock", map[string]any{
		"slug":       slug,
		"unlock_ref": ref,
	})
	if err != nil {
		return UnlockResult{NotCharged: true, Reason: p.http.redact(err.Error())}
	}
	if resp.Status == http.StatusNotFound || resp.Status == http.StatusGone {
		return UnlockResult{DeadLink: true, NotCharged: true, Reason: fmt.Sprintf("HDHive 资源不存在或已失效（HTTP %d）", resp.Status)}
	}
	if !resp.OK() {
		return UnlockResult{NotCharged: true, Reason: fmt.Sprintf("HDHive 解锁请求失败（HTTP %d）", resp.Status)}
	}
	var obj map[string]any
	if json.Unmarshal(resp.Body, &obj) != nil {
		return UnlockResult{NotCharged: true, Reason: "HDHive 解锁响应非合法 JSON"}
	}
	nested := obj
	if d, ok := obj["data"].(map[string]any); ok {
		nested = d
	}
	rawURL := firstNonEmpty(readStringField(nested, "share_url", "shareUrl", "url", "link"), readStringField(obj, "share_url", "shareUrl", "url", "link"))
	if rawURL == "" {
		reason := p.http.redact(firstNonEmpty(readStringField(obj, "message", "msg", "error"), "HDHive 解锁未返回可用网盘链接"))
		return UnlockResult{DeadLink: looksLikeDeadLinkMessage(reason), NotCharged: true, Reason: reason}
	}
	pwd := firstNonEmpty(readStringField(nested, "password", "pwd", "access_code", "code"), readStringField(obj, "password", "pwd", "access_code", "code"))
	brand := firstNonEmpty(detectDriveBrandFromURL(rawURL), detectDriveBrandFromHint(readStringField(nested, "drive_brand", "driveBrand", "pan_type", "platform")))
	return UnlockResult{
		OK:         true,
		URL:        rawURL,
		Password:   pwd,
		DriveBrand: brand,
		ExpiresAt:  firstNonEmpty(readStringField(nested, "expires_at", "expiresAt"), readStringField(obj, "expires_at")),
	}
}

// ============================================================================
// 六、JuyingProvider（聚影 WebAPI 检索、按需取链与签到辅助）
// ============================================================================

// JuyingConfig 描述聚影接入配置。
type JuyingConfig struct {
	Enabled  bool
	BaseURL  string
	Username string
	Password string
}

type juyingSession struct {
	version   int
	token     string
	csrfToken string
	cookies   map[string]string
	expiresAt time.Time
}

// JuyingProvider 实现聚影 CSRF + 登录会话管理、影片资源检索、取链与签到。
type JuyingProvider struct {
	cfg     JuyingConfig
	baseURL string
	http    *declarativeHTTP
	now     func() time.Time

	mu      sync.Mutex
	session *juyingSession
}

// NewJuyingProvider 创建聚影资源源实例。
func NewJuyingProvider(cfg JuyingConfig, httpClient *http.Client) (*JuyingProvider, error) {
	base, err := validateServiceURL(cfg.BaseURL, urlValidateOptions{label: "聚影服务地址"})
	if err != nil {
		return nil, err
	}
	p := &JuyingProvider{
		cfg:     cfg,
		baseURL: base,
		now:     time.Now,
	}
	p.http = newDeclarativeHTTP(httpClient, 15*time.Second, true, func() []string {
		return []string{p.cfg.Password}
	})
	return p, nil
}

// Name 返回资源源标识。
func (p *JuyingProvider) Name() string { return SourceJuying }

func (p *JuyingProvider) ensureSession(ctx context.Context, failedVersion int) (*juyingSession, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.session != nil && p.session.version > failedVersion && (p.session.expiresAt.IsZero() || p.session.expiresAt.Sub(p.now()) > time.Minute) {
		return p.session, nil
	}
	if strings.TrimSpace(p.cfg.Username) == "" || p.cfg.Password == "" {
		return nil, errors.New("聚影用户名或密码未配置")
	}
	// 1. CSRF
	csrfResp, err := p.http.do(ctx, http.MethodGet, p.baseURL+"/api/csrf/", map[string]string{"Accept": "application/json"}, nil, "聚影")
	if err != nil {
		return nil, err
	}
	if !csrfResp.OK() {
		return nil, fmt.Errorf("聚影获取 CSRF 失败（HTTP %d）", csrfResp.Status)
	}
	cookies := make(map[string]string)
	mergeCookies(cookies, csrfResp.SetCookies)
	csrf := firstNonEmpty(cookies["csrftoken"], cookies["csrf_token"], cookies["XSRF-TOKEN"])
	var csrfObj map[string]any
	if json.Unmarshal(csrfResp.Body, &csrfObj) == nil {
		csrf = firstNonEmpty(readStringField(csrfObj, "csrfToken", "csrf_token", "csrftoken"), csrf)
	}

	// 2. 登录
	loginHeaders := map[string]string{"Content-Type": "application/json", "Accept": "application/json"}
	if csrf != "" {
		loginHeaders["X-CSRFToken"] = csrf
	}
	if ck := formatCookieHeader(cookies); ck != "" {
		loginHeaders["Cookie"] = ck
	}
	buf, _ := json.Marshal(map[string]string{"username": p.cfg.Username, "password": p.cfg.Password})
	loginResp, err := p.http.do(ctx, http.MethodPost, p.baseURL+"/api/app/login/", loginHeaders, bytes.NewReader(buf), "聚影")
	if err != nil {
		return nil, err
	}
	if loginResp.Status == 401 || loginResp.Status == 403 {
		return nil, fmt.Errorf("聚影账号或密码错误（HTTP %d）", loginResp.Status)
	}
	if !loginResp.OK() {
		return nil, fmt.Errorf("聚影登录失败（HTTP %d）", loginResp.Status)
	}
	mergeCookies(cookies, loginResp.SetCookies)
	var loginObj map[string]any
	_ = json.Unmarshal(loginResp.Body, &loginObj)
	tok := readStringField(loginObj, "token", "access_token", "accessToken")
	if tok == "" {
		if d, ok := loginObj["data"].(map[string]any); ok {
			tok = readStringField(d, "token", "access_token", "accessToken")
		}
	}
	ver := failedVersion + 1
	if p.session != nil && p.session.version >= ver {
		ver = p.session.version + 1
	}
	sess := &juyingSession{
		version:   ver,
		token:     tok,
		csrfToken: csrf,
		cookies:   cookies,
		expiresAt: p.now().Add(30 * time.Minute),
	}
	p.session = sess
	return sess, nil
}

func (p *JuyingProvider) sendAuthed(ctx context.Context, method, pathWithQuery string, body any) (*httpResponse, error) {
	sess, err := p.ensureSession(ctx, -1)
	if err != nil {
		return nil, err
	}
	doOnce := func(s *juyingSession) (*httpResponse, error) {
		hdrs := map[string]string{"Accept": "application/json"}
		if s.token != "" {
			hdrs["Authorization"] = "Bearer " + s.token
		}
		if method != http.MethodGet && s.csrfToken != "" {
			hdrs["X-CSRFToken"] = s.csrfToken
		}
		if ck := formatCookieHeader(s.cookies); ck != "" {
			hdrs["Cookie"] = ck
		}
		if body != nil {
			buf, _ := json.Marshal(body)
			hdrs["Content-Type"] = "application/json"
			return p.http.do(ctx, method, p.baseURL+pathWithQuery, hdrs, bytes.NewReader(buf), "聚影")
		}
		return p.http.do(ctx, method, p.baseURL+pathWithQuery, hdrs, nil, "聚影")
	}
	resp, err := doOnce(sess)
	if err != nil {
		return nil, err
	}
	if resp.Status == 401 || resp.Status == 403 {
		refreshed, rErr := p.ensureSession(ctx, sess.version)
		if rErr != nil {
			return nil, rErr
		}
		return doOnce(refreshed)
	}
	return resp, nil
}

// Search 实现 providers.ResourceSource 接口（仅拉取列表，不触发 /access/）。
func (p *JuyingProvider) Search(ctx context.Context, query string, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	return p.SearchWithContext(ctx, SearchRequest{Keyword: query}, allowedTypes)
}

// SearchWithContext 优先按 tmdb_id 匹配聚影影片，未命中回退关键词检索。
func (p *JuyingProvider) SearchWithContext(ctx context.Context, req SearchRequest, allowedTypes []string) ([]providers.ResourceCandidate, error) {
	if isRehearsalMode() || !p.cfg.Enabled || p.cfg.Username == "" || p.cfg.Password == "" {
		return []providers.ResourceCandidate{}, nil
	}
	allowed := buildAllowedTypeSet(allowedTypes)
	movieID := ""
	if req.Media != nil && req.Media.TMDBID > 0 {
		resp, err := p.sendAuthed(ctx, http.MethodGet, fmt.Sprintf("/api/app/movies/?tmdb_id=%d", req.Media.TMDBID), nil)
		if err != nil {
			return nil, err
		}
		if resp.OK() {
			var data any
			if json.Unmarshal(resp.Body, &data) == nil {
				for _, raw := range collectArray(data, "results", "items", "movies", "data", "list") {
					if m, ok := raw.(map[string]any); ok {
						if readIntField(m, "tmdb_id", "tmdbId") == req.Media.TMDBID {
							movieID = readStringField(m, "id", "movie_id")
							break
						}
					}
				}
			}
		}
	}
	if movieID == "" && strings.TrimSpace(req.Keyword) != "" {
		resp, err := p.sendAuthed(ctx, http.MethodGet, "/api/app/movies/?keyword="+url.QueryEscape(strings.TrimSpace(req.Keyword)), nil)
		if err != nil {
			return nil, err
		}
		if resp.OK() {
			var data any
			if json.Unmarshal(resp.Body, &data) == nil {
				items := collectArray(data, "results", "items", "movies", "data", "list")
				for _, raw := range items {
					if m, ok := raw.(map[string]any); ok {
						title := readStringField(m, "title", "name")
						if titleMatchesKeywords(title, []string{req.Keyword}) || len(items) == 1 {
							movieID = readStringField(m, "id", "movie_id")
							break
						}
					}
				}
			}
		}
	}
	if movieID == "" {
		return []providers.ResourceCandidate{}, nil
	}

	rResp, err := p.sendAuthed(ctx, http.MethodGet, "/api/app/movie/"+url.PathEscape(movieID)+"/resources/", nil)
	if err != nil {
		return nil, err
	}
	if !rResp.OK() {
		return nil, fmt.Errorf("聚影拉取资源列表失败（HTTP %d）", rResp.Status)
	}
	var data any
	if json.Unmarshal(rResp.Body, &data) != nil {
		return nil, errors.New("聚影资源列表响应非合法 JSON")
	}
	rows := collectArray(data, "resources", "results", "items", "data", "list")
	seen := make(map[string]bool)
	out := make([]providers.ResourceCandidate, 0, len(rows))
	for _, raw := range rows {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id := readStringField(m, "id", "resource_id")
		if id == "" || seen[id] {
			continue
		}
		rawURL := readStringField(m, "share_url", "shareUrl", "url", "link")
		cost := readIntField(m, "unlock_cost", "cost", "points")
		isUnlocked := readBoolField(m, "is_unlocked", "unlocked")
		requiresUnlock := rawURL == "" || (cost > 0 && !isUnlocked) || readBoolField(m, "requires_unlock", "locked")
		brand := firstNonEmpty(detectDriveBrandFromURL(rawURL), detectDriveBrandFromHint(readStringField(m, "drive_brand", "pan_type", "platform", "type")))
		if allowed != nil && brand != "" && !allowed[brand] {
			continue
		}
		seen[id] = true
		candType := brand
		if candType == "" {
			candType = "manual"
		}
		candURL := rawURL
		if requiresUnlock {
			candURL = ""
		}
		extra := map[string]any{
			"communitySource": SourceJuying,
			"communitySlug":   id,
			"requiresUnlock":  requiresUnlock,
			"unlockCost":      cost,
		}
		if requiresUnlock {
			extra["unlockRef"] = id
		}
		if brand != "" {
			extra["driveBrandHint"] = brand
		}
		out = append(out, providers.ResourceCandidate{
			ID:        candidateID(SourceJuying, req.Keyword, id, len(out)),
			Title:     firstNonEmpty(readStringField(m, "title", "name"), "聚影资源 ("+id+")"),
			Type:      candType,
			Source:    SourceJuying,
			Provider:  SourceJuying,
			URL:       candURL,
			Password:  readStringField(m, "password", "pwd", "access_code", "code"),
			SizeBytes: parseAnySizeBytes(firstNonNil(m["size_bytes"], m["sizeBytes"], m["size"])),
			Extra:     extra,
		})
	}
	return out, nil
}

// AccessResource 按需取链（POST /api/app/resource/{id}/access/，405 自动回退 GET）。
func (p *JuyingProvider) AccessResource(ctx context.Context, resourceID string) UnlockResult {
	if isRehearsalMode() {
		return UnlockResult{NotCharged: true, Reason: "演练模式已禁用聚影外网取链请求"}
	}
	id := strings.TrimSpace(resourceID)
	if id == "" {
		return UnlockResult{NotCharged: true, Reason: "聚影资源 ID 为空"}
	}
	path := "/api/app/resource/" + url.PathEscape(id) + "/access/"
	resp, err := p.sendAuthed(ctx, http.MethodPost, path, map[string]any{})
	if err == nil && resp.Status == http.StatusMethodNotAllowed {
		resp, err = p.sendAuthed(ctx, http.MethodGet, path, nil)
	}
	if err != nil {
		return UnlockResult{NotCharged: true, Reason: p.http.redact(err.Error())}
	}
	if resp.Status == 404 || resp.Status == 410 {
		return UnlockResult{DeadLink: true, NotCharged: true, Reason: fmt.Sprintf("聚影资源不存在或已下线（HTTP %d）", resp.Status)}
	}
	if !resp.OK() {
		return UnlockResult{NotCharged: true, Reason: fmt.Sprintf("聚影取链失败（HTTP %d）", resp.Status)}
	}
	var obj map[string]any
	if json.Unmarshal(resp.Body, &obj) != nil {
		return UnlockResult{NotCharged: true, Reason: "聚影取链返回非 JSON 响应"}
	}
	nested := obj
	if d, ok := obj["data"].(map[string]any); ok {
		nested = d
	}
	rawURL := firstNonEmpty(readStringField(nested, "share_url", "shareUrl", "url", "link"), readStringField(obj, "share_url", "shareUrl", "url", "link"))
	if rawURL == "" {
		reason := p.http.redact(firstNonEmpty(readStringField(obj, "message", "msg", "error"), "聚影取链未返回分享链接"))
		return UnlockResult{DeadLink: looksLikeDeadLinkMessage(reason), NotCharged: true, Reason: reason}
	}
	pwd := firstNonEmpty(readStringField(nested, "password", "pwd", "access_code", "code"), readStringField(obj, "password", "pwd", "access_code", "code"))
	brand := detectDriveBrandFromURL(rawURL)
	return UnlockResult{OK: true, URL: rawURL, Password: pwd, DriveBrand: brand}
}

// Checkin 执行聚影每日签到（含可选幸运奖池温降级）。
func (p *JuyingProvider) Checkin(ctx context.Context, includeLucky bool) CheckinResult {
	if isRehearsalMode() {
		return CheckinResult{Status: "skipped", Message: "演练模式已禁用聚影外网签到"}
	}
	if p.cfg.Username == "" || p.cfg.Password == "" {
		return CheckinResult{Status: "skipped", Message: "聚影账号或密码未配置，跳过签到"}
	}
	resp, err := p.sendAuthed(ctx, http.MethodPost, "/api/app/checkin/do/", map[string]any{})
	if err == nil && resp.Status == http.StatusMethodNotAllowed {
		resp, err = p.sendAuthed(ctx, http.MethodGet, "/api/app/checkin/do/", nil)
	}
	if err != nil {
		return CheckinResult{Status: "failed", Message: p.http.redact(err.Error())}
	}
	if !resp.OK() {
		return CheckinResult{Status: "failed", Message: fmt.Sprintf("聚影签到失败（HTTP %d）", resp.Status)}
	}
	var obj map[string]any
	if json.Unmarshal(resp.Body, &obj) != nil {
		return CheckinResult{Status: "failed", Message: "聚影签到响应非合法 JSON"}
	}
	msg := firstNonEmpty(readStringField(obj, "message", "msg"), "签到成功")
	already := readBoolField(obj, "already_checked_in", "alreadyCheckedIn") || strings.Contains(msg, "已签到")
	pts := readIntField(obj, "points", "credits", "added_points", "reward")
	if pts == 0 {
		if d, ok := obj["data"].(map[string]any); ok {
			pts = readIntField(d, "points", "credits", "added_points", "reward")
		}
	}
	res := CheckinResult{
		Status:           "success",
		AlreadyCheckedIn: already,
		PointsDelta:      pts,
		Message:          msg,
		RewardSummary:    msg,
	}
	if already {
		res.Status = "already_checked_in"
	} else if pts > 0 {
		res.RewardSummary = fmt.Sprintf("签到 +%d 积分", pts)
	}
	if includeLucky {
		lResp, lErr := p.sendAuthed(ctx, http.MethodPost, "/api/app/checkin/lucky/", map[string]any{})
		if lErr == nil && lResp.OK() {
			var lObj map[string]any
			if json.Unmarshal(lResp.Body, &lObj) == nil {
				lp := readIntField(lObj, "points", "reward", "prize")
				res.LuckyStatus = "won"
				if lp > 0 {
					res.LuckySummary = fmt.Sprintf("幸运奖池 +%d 积分", lp)
				} else {
					res.LuckySummary = "幸运奖池已中奖"
				}
			}
		} else if lErr == nil && (lResp.Status == 404 || lResp.Status == 405) {
			res.LuckyStatus = "unavailable"
		} else {
			res.LuckyStatus = "failed"
		}
	}
	return res
}

var (
	reDeadLinkMsg   = regexp.MustCompile(`(?i)已失效|不存在|已删除|已取消|已过期|分享失效|链接失效|资源不存在|NOT_FOUND|EXPIRED|DELETED|GONE`)
	reNonDeadMsg    = regexp.MustCompile(`(?i)积分不足|余额不足|点数不足|权限不足|超出上限|频繁|限流|超时|网络|鉴权|未授权|登录|token|insufficient|credit|point|balance|quota|rate.?limit|timeout|unauthorized|forbidden`)
)

func looksLikeDeadLinkMessage(msg string) bool {
	return !reNonDeadMsg.MatchString(msg) && reDeadLinkMsg.MatchString(msg)
}

func firstNonNil(vals ...any) any {
	for _, v := range vals {
		if v != nil {
			return v
		}
	}
	return nil
}

func nilIfEmptyMap(m map[string]any) map[string]any {
	if len(m) == 0 {
		return nil
	}
	return m
}
