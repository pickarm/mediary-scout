package providers

import (
	"container/list"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// TMDBDirectBaseURL 是 TMDB 官方直连 API 根地址。
	TMDBDirectBaseURL = "https://api.themoviedb.org/3"
	// TMDBDirectImageOrigin 是 TMDB 官方图片源站根地址。
	TMDBDirectImageOrigin = "https://image.tmdb.org"

	// DefaultSearchMaxResults 默认并发分页搜索最大返回条数。
	DefaultSearchMaxResults = 40
	// MaxSearchPages 搜索最多并发拉取页数。
	MaxSearchPages = 3
	// DefaultTVDetailsLimit 默认搜索结果预取剧集详情的数量上限。
	DefaultTVDetailsLimit = 8
	// TVDetailsConcurrency 剧集详情并发加载上限。
	TVDetailsConcurrency = 6
	// MaxCastMembers 详情页演职员返回数量上限。
	MaxCastMembers = 10

	// DeadAccessTTL 失效线路熔断冷却时长（5 分钟）。
	DeadAccessTTL = 5 * time.Minute
	// TMDBDirectTimeout 直连 API 单跳超时（快速失败以便切换代理）。
	TMDBDirectTimeout = 4500 * time.Millisecond
	// TMDBProxyTimeout 代理 API 单跳超时。
	TMDBProxyTimeout = 12 * time.Second

	// ImageDirectTimeout 图片直连单跳超时。
	ImageDirectTimeout = 4500 * time.Millisecond
	// ImageProxyTimeout 图片代理单跳超时。
	ImageProxyTimeout = 8000 * time.Millisecond
	// ImageDirectCooldown 图片直连失败后的进程级冷却时长（5 分钟）。
	ImageDirectCooldown = 5 * time.Minute
	// ImageNotFoundCooldown 404 负缓存冷却时长（5 分钟）。
	ImageNotFoundCooldown = 5 * time.Minute
	// MaxImageNotFoundEntries 404 负缓存最大条目数。
	MaxImageNotFoundEntries = 2000

	// MaxTMDBImageBytes 单张图片最大允许体积（8 MiB）。
	MaxTMDBImageBytes = 8 * 1024 * 1024
	// DefaultImageMemCacheEntries 内存 LRU 默认最大条目数。
	DefaultImageMemCacheEntries = 128
	// DefaultImageMemCacheBytes 内存 LRU 默认最大容量（24 MiB）。
	DefaultImageMemCacheBytes = 24 * 1024 * 1024
	// DefaultImageDiskCacheBytes 临时磁盘缓存默认上限（500 MiB）。
	DefaultImageDiskCacheBytes = 500 * 1024 * 1024
	// MaxDiskMetaBytes 磁盘缓存头部元数据 JSON 最大字节数。
	MaxDiskMetaBytes = 1024

	maxJSONResponseBytes = 8 * 1024 * 1024
	diskEvictHighWater   = 0.85
	diskEvictEveryWrites = 40
	diskMtimeTouchGap    = time.Hour
	abandonedTmpMaxAge   = 5 * time.Minute
)

var (
	tmdbV3APIKeyRe       = regexp.MustCompile(`^[a-fA-F0-9]{32}$`)
	tmdbAPIKeyRedactRe   = regexp.MustCompile(`(?i)api_key=[^&\s]+`)
	tmdbImageFilenameRe  = regexp.MustCompile(`^[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp)$`)
	tmdbYearPrefixRe     = regexp.MustCompile(`^(\d{4})`)
	pngMagicBytes        = []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}
	allowedTMDBImageSize = map[string]struct{}{
		"w92":      {},
		"w154":     {},
		"w185":     {},
		"w342":     {},
		"w500":     {},
		"w780":     {},
		"w1280":    {},
		"original": {},
	}
)

// TMDBHTTPError 表示 TMDB 上游返回非 2xx HTTP 状态码。
type TMDBHTTPError struct {
	Status  int
	Message string
}

func (e *TMDBHTTPError) Error() string {
	return e.Message
}

// TMDBNotFoundError 表示所有可用 TMDB 线路均返回 404。
type TMDBNotFoundError struct {
	Message string
}

func (e *TMDBNotFoundError) Error() string {
	return e.Message
}

// TMDBAccess 描述一条 TMDB 访问线路（直连或代理）。
type TMDBAccess struct {
	BaseURL   string
	ReadToken string
	HasToken  bool
	IsProxy   bool
}

// TMDBSeasonSummary 描述搜索结果中的精简季信息。
type TMDBSeasonSummary struct {
	SeasonNumber       int `json:"seasonNumber"`
	EpisodeCount       int `json:"episodeCount"`
	LatestAiredEpisode int `json:"latestAiredEpisode"`
}

// TMDBCandidate 描述搜索或热门榜单中的影视候选条目。
type TMDBCandidate struct {
	TMDBID        int                 `json:"tmdbId"`
	MediaType     string              `json:"mediaType"` // "movie" | "tv"
	Title         string              `json:"title"`
	OriginalTitle string              `json:"originalTitle"`
	Year          int                 `json:"year"`
	ReleaseDate   string              `json:"releaseDate,omitempty"`
	Overview      string              `json:"overview"`
	PosterPath    string              `json:"posterPath,omitempty"`
	BackdropPath  string              `json:"backdropPath,omitempty"`
	VoteAverage   *float64            `json:"voteAverage,omitempty"`
	VoteCount     *int                `json:"voteCount,omitempty"`
	Seasons       []TMDBSeasonSummary `json:"seasons"`
}

// TMDBCastMember 描述作品演职员条目。
type TMDBCastMember struct {
	ID          int    `json:"id"`
	Name        string `json:"name"`
	Character   string `json:"character"`
	ProfilePath string `json:"profilePath,omitempty"`
}

// TMDBEpisodePointer 描述剧集最近播出集指针。
type TMDBEpisodePointer struct {
	SeasonNumber  int `json:"seasonNumber"`
	EpisodeNumber int `json:"episodeNumber"`
}

// TMDBDetailSeason 描述剧集详情中的季摘要。
type TMDBDetailSeason struct {
	SeasonNumber int `json:"seasonNumber"`
	EpisodeCount int `json:"episodeCount"`
}

// TMDBShowDetail 描述 TMDB 剧集详情。
type TMDBShowDetail struct {
	ID               int                 `json:"id"`
	Name             string              `json:"name"`
	OriginalName     string              `json:"originalName"`
	FirstAirDate     string              `json:"firstAirDate"`
	NumberOfEpisodes int                 `json:"numberOfEpisodes"`
	Overview         string              `json:"overview"`
	PosterPath       string              `json:"posterPath,omitempty"`
	BackdropPath     string              `json:"backdropPath,omitempty"`
	LastEpisodeToAir *TMDBEpisodePointer `json:"lastEpisodeToAir,omitempty"`
	Seasons          []TMDBDetailSeason  `json:"seasons"`
	Genres           []int               `json:"genres"`
	GenreNames       []string            `json:"genreNames"`
	OriginCountry    []string            `json:"originCountry"`
	VoteAverage      *float64            `json:"voteAverage,omitempty"`
	Runtime          *int                `json:"runtime,omitempty"`
	Cast             []TMDBCastMember    `json:"cast"`
	Creators         []string            `json:"creators"`
}

// TMDBClientOptions 用于初始化 TMDBClient。
type TMDBClientOptions struct {
	// ReadToken 用户或环境变量配置的 TMDB 读取令牌（支持 v4 Bearer 或 32 位 v3 api_key）。
	ReadToken string
	// BaseURL 直连 API 根地址，默认 https://api.themoviedb.org/3。
	BaseURL string
	// ProxyBaseURL 单个内置/自建代理根地址（省略 Token）。
	ProxyBaseURL string
	// ProxyBaseURLs 多个代理根地址（按顺序回退）。
	ProxyBaseURLs []string
	// Accesses 显式指定的完整访问链；若非空则优先使用。
	Accesses []TMDBAccess
	// Language 返回语言，默认 zh-CN。
	Language string
	// HTTPClient 自定义 HTTP 客户端（便于注入代理或测试）。
	HTTPClient *http.Client
	// DirectTimeout 直连超时（默认 4500ms）。
	DirectTimeout time.Duration
	// ProxyTimeout 代理超时（默认 12s）。
	ProxyTimeout time.Duration
	// DeadAccessTTL 熔断冷却时长（默认 5m）。
	DeadAccessTTL time.Duration
	// TVDetailsLimit 搜索结果默认预取剧集详情上限（默认 8）。
	TVDetailsLimit int
	// Now 时钟函数（便于单元测试精确验证熔断 TTL）。
	Now func() time.Time
}

// TMDBClient 是零第三方依赖的 TMDB 元数据与搜索客户端。
type TMDBClient struct {
	accesses       []TMDBAccess
	language       string
	httpClient     *http.Client
	directTimeout  time.Duration
	proxyTimeout   time.Duration
	deadAccessTTL  time.Duration
	tvDetailsLimit int
	now            func() time.Time

	deadMu       sync.Mutex
	deadAccesses map[string]time.Time
}

// NewTMDBClient 创建并校验 TMDBClient。
func NewTMDBClient(opts TMDBClientOptions) (*TMDBClient, error) {
	accesses := resolveTMDBAccesses(opts)
	if len(accesses) == 0 {
		return nil, errors.New("未配置任何可用的 TMDB 访问线路（需要 ReadToken、ProxyBaseURL 或 Accesses）")
	}

	lang := strings.TrimSpace(opts.Language)
	if lang == "" {
		lang = "zh-CN"
	}
	client := opts.HTTPClient
	if client == nil {
		client = &http.Client{}
	}
	directTimeout := opts.DirectTimeout
	if directTimeout <= 0 {
		directTimeout = TMDBDirectTimeout
	}
	proxyTimeout := opts.ProxyTimeout
	if proxyTimeout <= 0 {
		proxyTimeout = TMDBProxyTimeout
	}
	deadTTL := opts.DeadAccessTTL
	if deadTTL <= 0 {
		deadTTL = DeadAccessTTL
	}
	tvLimit := opts.TVDetailsLimit
	if tvLimit < 0 {
		tvLimit = 0
	} else if tvLimit == 0 {
		tvLimit = DefaultTVDetailsLimit
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	return &TMDBClient{
		accesses:       accesses,
		language:       lang,
		httpClient:     client,
		directTimeout:  directTimeout,
		proxyTimeout:   proxyTimeout,
		deadAccessTTL:  deadTTL,
		tvDetailsLimit: tvLimit,
		now:            nowFn,
		deadAccesses:   make(map[string]time.Time),
	}, nil
}

func resolveTMDBAccesses(opts TMDBClientOptions) []TMDBAccess {
	out := make([]TMDBAccess, 0, 4)
	seen := make(map[string]struct{})
	appendUnique := func(a TMDBAccess) {
		a.BaseURL = strings.TrimRight(strings.TrimSpace(a.BaseURL), "/")
		if a.BaseURL == "" {
			return
		}
		if a.ReadToken != "" {
			a.HasToken = true
		}
		key := accessCacheKey(a)
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		out = append(out, a)
	}

	if len(opts.Accesses) > 0 {
		for _, a := range opts.Accesses {
			isProxy := a.IsProxy
			if !a.HasToken && a.ReadToken == "" && strings.TrimRight(strings.TrimSpace(a.BaseURL), "/") != TMDBDirectBaseURL {
				isProxy = true
			}
			a.IsProxy = isProxy
			appendUnique(a)
		}
		return out
	}

	token := strings.TrimSpace(opts.ReadToken)
	if token != "" {
		base := strings.TrimSpace(opts.BaseURL)
		if base == "" {
			base = TMDBDirectBaseURL
		}
		appendUnique(TMDBAccess{
			BaseURL:   base,
			ReadToken: token,
			HasToken:  true,
			IsProxy:   false,
		})
	}

	proxyBases := make([]string, 0, 1+len(opts.ProxyBaseURLs))
	if strings.TrimSpace(opts.ProxyBaseURL) != "" {
		proxyBases = append(proxyBases, opts.ProxyBaseURL)
	}
	proxyBases = append(proxyBases, opts.ProxyBaseURLs...)
	for _, p := range proxyBases {
		if strings.TrimSpace(p) == "" {
			continue
		}
		appendUnique(TMDBAccess{
			BaseURL: p,
			IsProxy: true,
		})
	}
	return out
}

// accessCacheKey 使用 NUL 哨兵区分“未携带令牌”与“空字符串令牌”，避免两条线路碰撞。
func accessCacheKey(a TMDBAccess) string {
	tokenPart := "\x00"
	if a.HasToken {
		tokenPart = a.ReadToken
	}
	return a.BaseURL + "\n" + tokenPart
}

func sanitizeTMDBError(text string) string {
	return tmdbAPIKeyRedactRe.ReplaceAllString(text, "api_key=***")
}

func (c *TMDBClient) isDeadAccess(key string, now time.Time) bool {
	c.deadMu.Lock()
	defer c.deadMu.Unlock()
	exp, ok := c.deadAccesses[key]
	if !ok {
		return false
	}
	if !exp.After(now) {
		delete(c.deadAccesses, key)
		return false
	}
	return true
}

func (c *TMDBClient) markDeadAccess(key string, now time.Time) {
	c.deadMu.Lock()
	defer c.deadMu.Unlock()
	c.deadAccesses[key] = now.Add(c.deadAccessTTL)
}

func (c *TMDBClient) clearDeadAccess(key string) {
	c.deadMu.Lock()
	defer c.deadMu.Unlock()
	delete(c.deadAccesses, key)
}

func (c *TMDBClient) getJSON(ctx context.Context, path string, query url.Values) (map[string]any, error) {
	now := c.now()
	live := make([]TMDBAccess, 0, len(c.accesses))
	for _, a := range c.accesses {
		if !c.isDeadAccess(accessCacheKey(a), now) {
			live = append(live, a)
		}
	}
	// 当全部线路都处于熔断状态时，保留全部线路做一次试探性重试，避免永久死锁。
	candidates := live
	if len(candidates) == 0 {
		candidates = c.accesses
	}

	var lastErr error = errors.New("未配置 TMDB 访问线路")
	sawTimeout := false
	allNotFound := len(candidates) > 0

	tryOnce := func(list []TMDBAccess) (map[string]any, bool) {
		for _, a := range list {
			reqQuery := url.Values{}
			for k, vs := range query {
				for _, v := range vs {
					reqQuery.Add(k, v)
				}
			}
			headers := http.Header{}
			headers.Set("Content-Type", "application/json;charset=utf-8")
			if a.HasToken && a.ReadToken != "" {
				if tmdbV3APIKeyRe.MatchString(a.ReadToken) {
					reqQuery.Set("api_key", a.ReadToken)
				} else {
					headers.Set("Authorization", "Bearer "+a.ReadToken)
				}
			}

			endpoint := a.BaseURL + "/" + strings.TrimLeft(path, "/")
			if encoded := reqQuery.Encode(); encoded != "" {
				endpoint += "?" + encoded
			}

			timeout := c.proxyTimeout
			if !a.IsProxy || strings.Contains(a.BaseURL, "api.themoviedb.org") {
				timeout = c.directTimeout
			}

			hopCtx, cancel := context.WithTimeout(ctx, timeout)
			req, err := http.NewRequestWithContext(hopCtx, http.MethodGet, endpoint, nil)
			if err != nil {
				cancel()
				lastErr = fmt.Errorf("构造 TMDB 请求失败: %w", err)
				allNotFound = false
				c.markDeadAccess(accessCacheKey(a), c.now())
				continue
			}
			req.Header = headers

			resp, err := c.httpClient.Do(req)
			if err != nil {
				cancel()
				if ctx.Err() != nil {
					lastErr = ctx.Err()
					allNotFound = false
					return nil, false
				}
				isTimeout := errors.Is(err, context.DeadlineExceeded) || strings.Contains(strings.ToLower(err.Error()), "timeout")
				if isTimeout {
					sawTimeout = true
				}
				allNotFound = false
				lastErr = fmt.Errorf("请求 TMDB 失败: %s", sanitizeTMDBError(err.Error()))
				c.markDeadAccess(accessCacheKey(a), c.now())
				continue
			}

			body, readErr := readBoundedBody(resp.Body, maxJSONResponseBytes)
			resp.Body.Close()
			cancel()

			if resp.StatusCode == http.StatusNotFound {
				// 404 表示资源本身不存在，不代表线路不可达，不计入熔断。
				lastErr = &TMDBHTTPError{Status: http.StatusNotFound, Message: "TMDB 资源不存在（HTTP 404）"}
				continue
			}
			allNotFound = false
			if resp.StatusCode < 200 || resp.StatusCode >= 300 {
				lastErr = &TMDBHTTPError{
					Status:  resp.StatusCode,
					Message: fmt.Sprintf("TMDB 请求失败（HTTP %d）", resp.StatusCode),
				}
				c.markDeadAccess(accessCacheKey(a), c.now())
				continue
			}
			if readErr != nil {
				lastErr = fmt.Errorf("读取 TMDB 响应失败: %w", readErr)
				c.markDeadAccess(accessCacheKey(a), c.now())
				continue
			}

			var parsed map[string]any
			if err := json.Unmarshal(body, &parsed); err != nil {
				lastErr = fmt.Errorf("解析 TMDB JSON 失败: %w", err)
				c.markDeadAccess(accessCacheKey(a), c.now())
				continue
			}

			// 线路恢复正常，立即清除旧熔断标记。
			c.clearDeadAccess(accessCacheKey(a))
			return parsed, true
		}
		return nil, false
	}

	if val, ok := tryOnce(candidates); ok {
		return val, nil
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	// 瞬时超时时对完整访问链再补试一轮，降低网络抖动与冷启动误报。
	if sawTimeout {
		if val, ok := tryOnce(c.accesses); ok {
			return val, nil
		}
	}
	if allNotFound {
		return nil, &TMDBNotFoundError{
			Message: fmt.Sprintf("全部 %d 条 TMDB 访问线路均返回 HTTP 404", len(candidates)),
		}
	}
	return nil, fmt.Errorf("全部 %d 条 TMDB 访问线路均失败: %s", len(candidates), sanitizeTMDBError(lastErr.Error()))
}

// SearchMulti 并发分页搜索影视（最多拉取 3 页、合并去重保序，默认上限 40 条）。
func (c *TMDBClient) SearchMulti(ctx context.Context, query string, maxResults int) ([]TMDBCandidate, error) {
	trimmed := strings.TrimSpace(query)
	if trimmed == "" {
		return []TMDBCandidate{}, nil
	}
	if maxResults <= 0 {
		maxResults = DefaultSearchMaxResults
	}

	firstParams := url.Values{
		"query":         {trimmed},
		"include_adult": {"false"},
		"language":      {c.language},
		"page":          {"1"},
	}
	firstPage, err := c.getJSON(ctx, "search/multi", firstParams)
	if err != nil {
		return nil, err
	}

	firstItems := parseSearchResults(firstPage)
	totalPages := parseTotalPages(firstPage)
	deduped := dedupeSearchResults(firstItems)

	if len(deduped) < maxResults && totalPages > 1 {
		lastPage := totalPages
		if lastPage > MaxSearchPages {
			lastPage = MaxSearchPages
		}
		extraCount := lastPage - 1
		pageResults := make([][]rawSearchResult, extraCount)

		var wg sync.WaitGroup
		for i := 0; i < extraCount; i++ {
			pageNum := i + 2
			idx := i
			wg.Add(1)
			go func() {
				defer wg.Done()
				params := url.Values{
					"query":         {trimmed},
					"include_adult": {"false"},
					"language":      {c.language},
					"page":          {strconv.Itoa(pageNum)},
				}
				pageJSON, pageErr := c.getJSON(ctx, "search/multi", params)
				if pageErr == nil {
					pageResults[idx] = parseSearchResults(pageJSON)
				}
			}()
		}
		wg.Wait()

		merged := make([]rawSearchResult, 0, len(firstItems)+extraCount*20)
		merged = append(merged, firstItems...)
		for _, rows := range pageResults {
			merged = append(merged, rows...)
		}
		deduped = dedupeSearchResults(merged)
	}

	if len(deduped) > maxResults {
		deduped = deduped[:maxResults]
	}

	tvIDs := make([]int, 0, c.tvDetailsLimit)
	for _, r := range deduped {
		if r.mediaType == "tv" && len(tvIDs) < c.tvDetailsLimit {
			tvIDs = append(tvIDs, r.id)
		}
	}
	detailsByID := make(map[int]*TMDBShowDetail, len(tvIDs))
	if len(tvIDs) > 0 {
		loaded, _ := c.TVDetailsBatch(ctx, tvIDs)
		detailsByID = loaded
	}

	out := make([]TMDBCandidate, 0, len(deduped))
	for _, r := range deduped {
		if r.mediaType == "movie" {
			out = append(out, movieCandidate(r))
		} else {
			out = append(out, tvCandidate(r, detailsByID[r.id]))
		}
	}
	return out, nil
}

// Trending 获取热门榜单，支持 movie / tv / anime 三类。
func (c *TMDBClient) Trending(ctx context.Context, kind string) ([]TMDBCandidate, error) {
	var path string
	var mediaType string
	query := url.Values{}

	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "movie":
		path = "trending/movie/week"
		mediaType = "movie"
		query.Set("language", c.language)
	case "tv":
		path = "trending/tv/week"
		mediaType = "tv"
		query.Set("language", c.language)
	case "anime":
		path = "discover/tv"
		mediaType = "tv"
		floor := fmt.Sprintf("%d-01-01", c.now().UTC().Year()-1)
		query.Set("include_adult", "false")
		query.Set("language", c.language)
		query.Set("sort_by", "popularity.desc")
		query.Set("vote_count.gte", "50")
		query.Set("with_genres", "16")
		query.Set("with_original_language", "ja")
		query.Set("first_air_date.gte", floor)
	default:
		return nil, fmt.Errorf("不支持的热门榜单类型: %q（仅支持 movie、tv、anime）", kind)
	}

	raw, err := c.getJSON(ctx, path, query)
	if err != nil {
		return nil, err
	}
	rows, ok := raw["results"].([]any)
	if !ok {
		return []TMDBCandidate{}, nil
	}

	out := make([]TMDBCandidate, 0, len(rows))
	for _, item := range rows {
		rec, ok := item.(map[string]any)
		if !ok {
			continue
		}
		id := asInt(rec["id"])
		title := asString(rec["title"])
		if title == "" {
			title = asString(rec["name"])
		}
		title = strings.TrimSpace(title)
		if id <= 0 || title == "" {
			continue
		}
		origTitle := strings.TrimSpace(asString(rec["original_title"]))
		if origTitle == "" {
			origTitle = strings.TrimSpace(asString(rec["original_name"]))
		}
		if origTitle == "" {
			origTitle = title
		}
		releaseDate := asString(rec["release_date"])
		if releaseDate == "" {
			releaseDate = asString(rec["first_air_date"])
		}
		out = append(out, TMDBCandidate{
			TMDBID:        id,
			MediaType:     mediaType,
			Title:         title,
			OriginalTitle: origTitle,
			Year:          yearFromDate(releaseDate),
			ReleaseDate:   releaseDate,
			Overview:      asString(rec["overview"]),
			PosterPath:    asString(rec["poster_path"]),
			BackdropPath:  asString(rec["backdrop_path"]),
			VoteAverage:   asOptFloat(rec["vote_average"]),
			VoteCount:     asOptInt(rec["vote_count"]),
			Seasons:       []TMDBSeasonSummary{},
		})
	}
	return out, nil
}

// TVDetails 拉取单部剧集详情（含 credits，演职员上限 10 人）。
func (c *TMDBClient) TVDetails(ctx context.Context, tmdbID int) (*TMDBShowDetail, error) {
	if tmdbID <= 0 {
		return nil, fmt.Errorf("无效的 TMDB 剧集 ID: %d", tmdbID)
	}
	query := url.Values{
		"language":           {c.language},
		"append_to_response": {"credits"},
	}
	raw, err := c.getJSON(ctx, fmt.Sprintf("tv/%d", tmdbID), query)
	if err != nil {
		return nil, err
	}
	return parseShowDetail(raw), nil
}

// MovieDetails 拉取单部电影详情（含 credits，演职员上限 10 人），返回与 TMDBShowDetail 对齐的统一结构。
func (c *TMDBClient) MovieDetails(ctx context.Context, tmdbID int) (*TMDBShowDetail, error) {
	if tmdbID <= 0 {
		return nil, fmt.Errorf("无效的 TMDB 电影 ID: %d", tmdbID)
	}
	query := url.Values{
		"language":           {c.language},
		"append_to_response": {"credits"},
	}
	raw, err := c.getJSON(ctx, fmt.Sprintf("movie/%d", tmdbID), query)
	if err != nil {
		return nil, err
	}
	return parseMovieDetail(raw), nil
}

// TVDetailsBatch 按并发上限 6 批量拉取剧集详情；单部失败不影响其他剧集返回。
func (c *TMDBClient) TVDetailsBatch(ctx context.Context, tmdbIDs []int) (map[int]*TMDBShowDetail, error) {
	result := make(map[int]*TMDBShowDetail, len(tmdbIDs))
	if len(tmdbIDs) == 0 {
		return result, nil
	}

	unique := make([]int, 0, len(tmdbIDs))
	seen := make(map[int]struct{}, len(tmdbIDs))
	for _, id := range tmdbIDs {
		if id <= 0 {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	if len(unique) == 0 {
		return result, nil
	}

	workers := TVDetailsConcurrency
	if workers > len(unique) {
		workers = len(unique)
	}

	jobs := make(chan int, len(unique))
	for _, id := range unique {
		jobs <- id
	}
	close(jobs)

	var mu sync.Mutex
	var firstErr error
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for id := range jobs {
				detail, err := c.TVDetails(ctx, id)
				mu.Lock()
				if err != nil {
					if firstErr == nil {
						firstErr = err
					}
					result[id] = nil
				} else {
					result[id] = detail
				}
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	return result, firstErr
}

type rawSearchResult struct {
	id           int
	mediaType    string
	title        string
	origTitle    string
	releaseDate  string
	overview     string
	posterPath   string
	backdropPath string
	voteAverage  *float64
	voteCount    *int
}

func parseSearchResults(raw map[string]any) []rawSearchResult {
	rows, ok := raw["results"].([]any)
	if !ok {
		return nil
	}
	out := make([]rawSearchResult, 0, len(rows))
	for _, item := range rows {
		rec, ok := item.(map[string]any)
		if !ok {
			continue
		}
		mediaType := asString(rec["media_type"])
		id := asInt(rec["id"])
		if id <= 0 {
			continue
		}
		switch mediaType {
		case "movie":
			title := strings.TrimSpace(asString(rec["title"]))
			if title == "" {
				continue
			}
			out = append(out, rawSearchResult{
				id:           id,
				mediaType:    "movie",
				title:        title,
				origTitle:    asString(rec["original_title"]),
				releaseDate:  asString(rec["release_date"]),
				overview:     asString(rec["overview"]),
				posterPath:   asString(rec["poster_path"]),
				backdropPath: asString(rec["backdrop_path"]),
				voteAverage:  asOptFloat(rec["vote_average"]),
				voteCount:    asOptInt(rec["vote_count"]),
			})
		case "tv":
			name := strings.TrimSpace(asString(rec["name"]))
			if name == "" {
				continue
			}
			out = append(out, rawSearchResult{
				id:           id,
				mediaType:    "tv",
				title:        name,
				origTitle:    asString(rec["original_name"]),
				releaseDate:  asString(rec["first_air_date"]),
				overview:     asString(rec["overview"]),
				posterPath:   asString(rec["poster_path"]),
				backdropPath: asString(rec["backdrop_path"]),
				voteAverage:  asOptFloat(rec["vote_average"]),
				voteCount:    asOptInt(rec["vote_count"]),
			})
		}
	}
	return out
}

func dedupeSearchResults(items []rawSearchResult) []rawSearchResult {
	seen := make(map[string]struct{}, len(items))
	out := make([]rawSearchResult, 0, len(items))
	for _, item := range items {
		key := fmt.Sprintf("%s:%d", item.mediaType, item.id)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, item)
	}
	return out
}

func parseTotalPages(raw map[string]any) int {
	n := asInt(raw["total_pages"])
	if n > 1 {
		return n
	}
	return 1
}

func movieCandidate(r rawSearchResult) TMDBCandidate {
	orig := strings.TrimSpace(r.origTitle)
	if orig == "" {
		orig = r.title
	}
	return TMDBCandidate{
		TMDBID:        r.id,
		MediaType:     "movie",
		Title:         r.title,
		OriginalTitle: orig,
		Year:          yearFromDate(r.releaseDate),
		ReleaseDate:   r.releaseDate,
		Overview:      r.overview,
		PosterPath:    r.posterPath,
		BackdropPath:  r.backdropPath,
		VoteAverage:   r.voteAverage,
		VoteCount:     r.voteCount,
		Seasons:       []TMDBSeasonSummary{},
	}
}

func tvCandidate(r rawSearchResult, detail *TMDBShowDetail) TMDBCandidate {
	orig := strings.TrimSpace(r.origTitle)
	if orig == "" {
		orig = r.title
	}
	vote := r.voteAverage
	if (vote == nil || *vote <= 0) && detail != nil && detail.VoteAverage != nil && *detail.VoteAverage > 0 {
		vote = detail.VoteAverage
	}
	seasons := []TMDBSeasonSummary{}
	if detail != nil {
		for _, s := range detail.Seasons {
			if s.SeasonNumber <= 0 || s.EpisodeCount <= 0 {
				continue
			}
			latest := s.EpisodeCount
			if detail.LastEpisodeToAir != nil && detail.LastEpisodeToAir.SeasonNumber == s.SeasonNumber {
				if detail.LastEpisodeToAir.EpisodeNumber < latest {
					latest = detail.LastEpisodeToAir.EpisodeNumber
				}
			}
			seasons = append(seasons, TMDBSeasonSummary{
				SeasonNumber:       s.SeasonNumber,
				EpisodeCount:       s.EpisodeCount,
				LatestAiredEpisode: latest,
			})
		}
	}
	return TMDBCandidate{
		TMDBID:        r.id,
		MediaType:     "tv",
		Title:         r.title,
		OriginalTitle: orig,
		Year:          yearFromDate(r.releaseDate),
		ReleaseDate:   r.releaseDate,
		Overview:      r.overview,
		PosterPath:    r.posterPath,
		BackdropPath:  r.backdropPath,
		VoteAverage:   vote,
		VoteCount:     r.voteCount,
		Seasons:       seasons,
	}
}

func parseShowDetail(raw map[string]any) *TMDBShowDetail {
	detail := &TMDBShowDetail{
		ID:               asInt(raw["id"]),
		Name:             asString(raw["name"]),
		OriginalName:     asString(raw["original_name"]),
		FirstAirDate:     asString(raw["first_air_date"]),
		NumberOfEpisodes: asInt(raw["number_of_episodes"]),
		Overview:         asString(raw["overview"]),
		PosterPath:       asString(raw["poster_path"]),
		BackdropPath:     asString(raw["backdrop_path"]),
		VoteAverage:      asOptFloat(raw["vote_average"]),
		Seasons:          []TMDBDetailSeason{},
		Genres:           []int{},
		GenreNames:       []string{},
		OriginCountry:    []string{},
		Cast:             []TMDBCastMember{},
		Creators:         []string{},
	}

	if lep, ok := raw["last_episode_to_air"].(map[string]any); ok {
		detail.LastEpisodeToAir = &TMDBEpisodePointer{
			SeasonNumber:  asInt(lep["season_number"]),
			EpisodeNumber: asInt(lep["episode_number"]),
		}
	}

	if seasons, ok := raw["seasons"].([]any); ok {
		for _, item := range seasons {
			rec, ok := item.(map[string]any)
			if !ok {
				continue
			}
			detail.Seasons = append(detail.Seasons, TMDBDetailSeason{
				SeasonNumber: asInt(rec["season_number"]),
				EpisodeCount: asInt(rec["episode_count"]),
			})
		}
	}

	if genres, ok := raw["genres"].([]any); ok {
		for _, item := range genres {
			rec, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if id := asInt(rec["id"]); id > 0 {
				detail.Genres = append(detail.Genres, id)
			}
			if name := strings.TrimSpace(asString(rec["name"])); name != "" {
				detail.GenreNames = append(detail.GenreNames, name)
			}
		}
	}

	if countries, ok := raw["origin_country"].([]any); ok {
		for _, c := range countries {
			if s, ok := c.(string); ok && s != "" {
				detail.OriginCountry = append(detail.OriginCountry, s)
			}
		}
	}

	detail.Runtime = parseTVRuntime(raw)
	detail.Cast = parseCast(raw["credits"])
	detail.Creators = parseCreators(raw["created_by"])
	return detail
}

func parseMovieDetail(raw map[string]any) *TMDBShowDetail {
	name := strings.TrimSpace(asString(raw["title"]))
	if name == "" {
		name = strings.TrimSpace(asString(raw["name"]))
	}
	origName := strings.TrimSpace(asString(raw["original_title"]))
	if origName == "" {
		origName = strings.TrimSpace(asString(raw["original_name"]))
	}
	releaseDate := asString(raw["release_date"])
	if releaseDate == "" {
		releaseDate = asString(raw["first_air_date"])
	}
	detail := &TMDBShowDetail{
		ID:            asInt(raw["id"]),
		Name:          name,
		OriginalName:  origName,
		FirstAirDate:  releaseDate,
		Overview:      asString(raw["overview"]),
		PosterPath:    asString(raw["poster_path"]),
		BackdropPath:  asString(raw["backdrop_path"]),
		VoteAverage:   asOptFloat(raw["vote_average"]),
		Seasons:       []TMDBDetailSeason{},
		Genres:        []int{},
		GenreNames:    []string{},
		OriginCountry: []string{},
		Cast:          []TMDBCastMember{},
		Creators:      []string{},
	}

	if genres, ok := raw["genres"].([]any); ok {
		for _, item := range genres {
			rec, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if id := asInt(rec["id"]); id > 0 {
				detail.Genres = append(detail.Genres, id)
			}
			if gName := strings.TrimSpace(asString(rec["name"])); gName != "" {
				detail.GenreNames = append(detail.GenreNames, gName)
			}
		}
	}

	if countries, ok := raw["origin_country"].([]any); ok {
		for _, c := range countries {
			if s, ok := c.(string); ok && s != "" {
				detail.OriginCountry = append(detail.OriginCountry, s)
			}
		}
	}
	if len(detail.OriginCountry) == 0 {
		if prodCountries, ok := raw["production_countries"].([]any); ok {
			for _, item := range prodCountries {
				rec, ok := item.(map[string]any)
				if !ok {
					continue
				}
				if code := strings.TrimSpace(asString(rec["iso_3166_1"])); code != "" {
					detail.OriginCountry = append(detail.OriginCountry, code)
				}
			}
		}
	}

	if rt := asOptInt(raw["runtime"]); rt != nil && *rt > 0 {
		detail.Runtime = rt
	}
	detail.Cast = parseCast(raw["credits"])
	detail.Creators = parseDirectors(raw["credits"])
	return detail
}

func parseDirectors(credits any) []string {
	rec, ok := credits.(map[string]any)
	if !ok {
		return []string{}
	}
	crew, ok := rec["crew"].([]any)
	if !ok {
		return []string{}
	}
	out := make([]string, 0)
	seen := make(map[string]struct{})
	for _, item := range crew {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if !strings.EqualFold(strings.TrimSpace(asString(m["job"])), "Director") {
			continue
		}
		name := strings.TrimSpace(asString(m["name"]))
		if name == "" {
			continue
		}
		if _, exists := seen[name]; exists {
			continue
		}
		seen[name] = struct{}{}
		out = append(out, name)
	}
	return out
}

func parseTVRuntime(raw map[string]any) *int {
	if r := asOptInt(raw["runtime"]); r != nil && *r > 0 {
		return r
	}
	if arr, ok := raw["episode_run_time"].([]any); ok {
		for _, item := range arr {
			if r := asOptInt(item); r != nil && *r > 0 {
				return r
			}
		}
	}
	if lep, ok := raw["last_episode_to_air"].(map[string]any); ok {
		if r := asOptInt(lep["runtime"]); r != nil && *r > 0 {
			return r
		}
	}
	return nil
}

func parseCast(credits any) []TMDBCastMember {
	rec, ok := credits.(map[string]any)
	if !ok {
		return []TMDBCastMember{}
	}
	cast, ok := rec["cast"].([]any)
	if !ok {
		return []TMDBCastMember{}
	}
	out := make([]TMDBCastMember, 0, MaxCastMembers)
	for _, item := range cast {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		id := asInt(m["id"])
		name := strings.TrimSpace(asString(m["name"]))
		if id <= 0 || name == "" {
			continue
		}
		out = append(out, TMDBCastMember{
			ID:          id,
			Name:        name,
			Character:   strings.TrimSpace(asString(m["character"])),
			ProfilePath: asString(m["profile_path"]),
		})
		if len(out) >= MaxCastMembers {
			break
		}
	}
	return out
}

func parseCreators(createdBy any) []string {
	arr, ok := createdBy.([]any)
	if !ok {
		return []string{}
	}
	out := make([]string, 0, len(arr))
	seen := make(map[string]struct{}, len(arr))
	for _, item := range arr {
		rec, ok := item.(map[string]any)
		if !ok {
			continue
		}
		name := strings.TrimSpace(asString(rec["name"]))
		if name == "" {
			continue
		}
		if _, exists := seen[name]; exists {
			continue
		}
		seen[name] = struct{}{}
		out = append(out, name)
	}
	return out
}

// ============================================================================
// TMDB 图片代理（内存 LRU + 可选临时磁盘缓存 + 直连 5 分钟冷却回退）
// ============================================================================

// CachedTMDBImage 表示经魔数校验后的图片字节与真实 MIME 类型。
type CachedTMDBImage struct {
	Bytes       []byte
	ContentType string
}

// IsAllowedTMDBImageSize 校验尺寸是否在白名单内。
func IsAllowedTMDBImageSize(size string) bool {
	_, ok := allowedTMDBImageSize[size]
	return ok
}

// IsValidTMDBImageFilename 校验单段文件名是否合法（防路径穿越与非法扩展名）。
func IsValidTMDBImageFilename(filename string) bool {
	return tmdbImageFilenameRe.MatchString(filename)
}

// MapSizeForTMDBProxy 将站内尺寸映射至 workers/tmdb-proxy 放行尺寸。
func MapSizeForTMDBProxy(size string) string {
	switch size {
	case "w92":
		return "w154"
	case "w780", "original":
		return "w1280"
	default:
		return size
	}
}

// DetectImageContentType 通过文件头魔数识别真实图片类型（JPEG/PNG/WebP）。
func DetectImageContentType(data []byte) string {
	if len(data) >= 3 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff {
		return "image/jpeg"
	}
	if len(data) >= 8 {
		match := true
		for i := range pngMagicBytes {
			if data[i] != pngMagicBytes[i] {
				match = false
				break
			}
		}
		if match {
			return "image/png"
		}
	}
	if len(data) >= 12 &&
		data[0] == 'R' && data[1] == 'I' && data[2] == 'F' && data[3] == 'F' &&
		data[8] == 'W' && data[9] == 'E' && data[10] == 'B' && data[11] == 'P' {
		return "image/webp"
	}
	return ""
}

// TMDBImageProxyOptions 用于配置 TMDBImageProxy。
type TMDBImageProxyOptions struct {
	// CustomBaseURL 对应 TMDB_IMAGE_BASE_URL，若设置则优先使用。
	CustomBaseURL string
	// DirectOrigin 直连图片源站，默认 https://image.tmdb.org。
	DirectOrigin string
	// ProxyBaseURLs 代理回退源站列表（按顺序请求 <proxy>/img/t/p/<mappedSize>/<filename>）。
	ProxyBaseURLs []string
	// DiskCacheDir 可选临时磁盘缓存目录，留空则仅使用内存 LRU。
	DiskCacheDir string
	// DiskCacheMaxBytes 磁盘缓存上限字节数（默认 500 MiB）。
	DiskCacheMaxBytes int64
	// MemCacheMaxEntries 内存 LRU 最大条目数（默认 128）。
	MemCacheMaxEntries int
	// MemCacheMaxBytes 内存 LRU 最大字节数（默认 24 MiB）。
	MemCacheMaxBytes int
	// DirectTimeout 直连图片超时（默认 4500ms）。
	DirectTimeout time.Duration
	// ProxyTimeout 代理图片超时（默认 8000ms）。
	ProxyTimeout time.Duration
	// DirectCooldown 直连失败冷却时长（默认 5m）。
	DirectCooldown time.Duration
	// NotFoundCooldown 404 负缓存冷却时长（默认 5m）。
	NotFoundCooldown time.Duration
	// HTTPClient 自定义 HTTP 客户端。
	HTTPClient *http.Client
	// Now 时钟函数（便于单元测试）。
	Now func() time.Time
}

type imageLRUEntry struct {
	key   string
	image CachedTMDBImage
}

type imageFetchResult struct {
	image  CachedTMDBImage
	status int
}

type imageFlight struct {
	done chan struct{}
	res  imageFetchResult
}

type imageDiskMeta struct {
	ContentType string `json:"contentType"`
}

// TMDBImageProxy 实现 /api/tmdb/image/{size}/{path...} 图片代理处理器。
type TMDBImageProxy struct {
	customBaseURL      string
	directOrigin       string
	proxyBaseURLs      []string
	diskCacheDir       string
	diskCacheMaxBytes  int64
	memCacheMaxEntries int
	memCacheMaxBytes   int
	directTimeout      time.Duration
	proxyTimeout       time.Duration
	directCooldown     time.Duration
	notFoundCooldown   time.Duration
	httpClient         *http.Client
	now                func() time.Time

	lruMu    sync.Mutex
	lruList  *list.List
	lruMap   map[string]*list.Element
	lruBytes int

	cooldownMu          sync.Mutex
	directCooldownUntil time.Time

	nfMu       sync.Mutex
	nfEntries  map[string]time.Time
	nfOrder    []string

	flightMu sync.Mutex
	flights  map[string]*imageFlight

	diskMu             sync.Mutex
	diskWritesSinceEv  int
	diskEvictInProcess bool
}

// NewTMDBImageProxy 创建图片代理处理器。
func NewTMDBImageProxy(opts TMDBImageProxyOptions) *TMDBImageProxy {
	directOrigin := strings.TrimRight(strings.TrimSpace(opts.DirectOrigin), "/")
	if directOrigin == "" {
		directOrigin = TMDBDirectImageOrigin
	}
	proxies := make([]string, 0, len(opts.ProxyBaseURLs))
	seen := make(map[string]struct{})
	for _, p := range opts.ProxyBaseURLs {
		t := strings.TrimRight(strings.TrimSpace(p), "/")
		if t == "" {
			continue
		}
		if _, ok := seen[t]; ok {
			continue
		}
		seen[t] = struct{}{}
		proxies = append(proxies, t)
	}

	memEntries := opts.MemCacheMaxEntries
	if memEntries <= 0 {
		memEntries = DefaultImageMemCacheEntries
	}
	memBytes := opts.MemCacheMaxBytes
	if memBytes <= 0 {
		memBytes = DefaultImageMemCacheBytes
	}
	diskBytes := opts.DiskCacheMaxBytes
	if diskBytes <= 0 {
		diskBytes = DefaultImageDiskCacheBytes
	}
	directTimeout := opts.DirectTimeout
	if directTimeout <= 0 {
		directTimeout = ImageDirectTimeout
	}
	proxyTimeout := opts.ProxyTimeout
	if proxyTimeout <= 0 {
		proxyTimeout = ImageProxyTimeout
	}
	directCooldown := opts.DirectCooldown
	if directCooldown <= 0 {
		directCooldown = ImageDirectCooldown
	}
	nfCooldown := opts.NotFoundCooldown
	if nfCooldown <= 0 {
		nfCooldown = ImageNotFoundCooldown
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	var baseTransport http.RoundTripper
	if opts.HTTPClient != nil {
		baseTransport = opts.HTTPClient.Transport
	}
	// 图片请求禁止跟随重定向，防止恶意重定向造成 SSRF。
	client := &http.Client{
		Transport: baseTransport,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	return &TMDBImageProxy{
		customBaseURL:      strings.TrimRight(strings.TrimSpace(opts.CustomBaseURL), "/"),
		directOrigin:       directOrigin,
		proxyBaseURLs:      proxies,
		diskCacheDir:       strings.TrimSpace(opts.DiskCacheDir),
		diskCacheMaxBytes:  diskBytes,
		memCacheMaxEntries: memEntries,
		memCacheMaxBytes:   memBytes,
		directTimeout:      directTimeout,
		proxyTimeout:       proxyTimeout,
		directCooldown:     directCooldown,
		notFoundCooldown:   nfCooldown,
		httpClient:         client,
		now:                nowFn,
		lruList:            list.New(),
		lruMap:             make(map[string]*list.Element),
		nfEntries:          make(map[string]time.Time),
		flights:            make(map[string]*imageFlight),
	}
}

// ServeHTTP 处理 GET /api/tmdb/image/{size}/{filename} 请求。
func (p *TMDBImageProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeImageError(w, http.StatusMethodNotAllowed, "不支持的请求方法")
		return
	}

	size, filename, ok := parseTMDBImageRoute(r)
	if !ok {
		writeImageError(w, http.StatusBadRequest, "非法的图片尺寸或文件名")
		return
	}

	cacheKey := size + "/" + filename
	if cached, hit := p.getMemCache(cacheKey); hit {
		writeImageOK(w, r, cached)
		return
	}

	p.flightMu.Lock()
	f, exists := p.flights[cacheKey]
	if !exists {
		f = &imageFlight{done: make(chan struct{})}
		p.flights[cacheKey] = f
		bgCtx := context.WithoutCancel(r.Context())
		go func() {
			res := imageFetchResult{status: http.StatusBadGateway}
			defer func() {
				if rec := recover(); rec != nil {
					res = imageFetchResult{status: http.StatusBadGateway}
				}
				f.res = res
				p.flightMu.Lock()
				if cur, ok := p.flights[cacheKey]; ok && cur == f {
					delete(p.flights, cacheKey)
				}
				p.flightMu.Unlock()
				close(f.done)
			}()
			res = p.loadImage(bgCtx, size, filename, cacheKey)
		}()
	}
	p.flightMu.Unlock()

	select {
	case <-f.done:
		if f.res.status != http.StatusOK {
			writeImageError(w, f.res.status, imageStatusText(f.res.status))
			return
		}
		writeImageOK(w, r, f.res.image)
	case <-r.Context().Done():
		return
	}
}

func parseTMDBImageRoute(r *http.Request) (size, filename string, ok bool) {
	// 严格检查原始编码路径，拦截 %2e / %2f / %5c / .. 等路径穿越变形。
	rawTarget := r.URL.EscapedPath()
	lowerRaw := strings.ToLower(rawTarget)
	if strings.Contains(lowerRaw, "..") ||
		strings.Contains(lowerRaw, "\\") ||
		strings.Contains(lowerRaw, "%2e") ||
		strings.Contains(lowerRaw, "%2f") ||
		strings.Contains(lowerRaw, "%5c") ||
		strings.Contains(rawTarget, "\x00") {
		return "", "", false
	}

	if pvSize := r.PathValue("size"); pvSize != "" {
		pvPath := r.PathValue("path")
		if pvPath == "" || strings.Contains(pvPath, "/") {
			return "", "", false
		}
		if !IsAllowedTMDBImageSize(pvSize) || !IsValidTMDBImageFilename(pvPath) {
			return "", "", false
		}
		return pvSize, pvPath, true
	}

	const prefix = "/api/tmdb/image/"
	if !strings.HasPrefix(r.URL.Path, prefix) {
		return "", "", false
	}
	rest := strings.TrimPrefix(r.URL.Path, prefix)
	parts := strings.Split(rest, "/")
	if len(parts) != 2 {
		return "", "", false
	}
	size, filename = parts[0], parts[1]
	if !IsAllowedTMDBImageSize(size) || !IsValidTMDBImageFilename(filename) {
		return "", "", false
	}
	return size, filename, true
}

func (p *TMDBImageProxy) loadImage(ctx context.Context, size, filename, cacheKey string) imageFetchResult {
	if diskHit, ok := p.readDiskCache(size, filename); ok {
		p.setMemCache(cacheKey, diskHit)
		return imageFetchResult{image: diskHit, status: http.StatusOK}
	}
	if p.isNotFoundCached(cacheKey) {
		return imageFetchResult{status: http.StatusNotFound}
	}

	sawNotFound := false
	sawDirectOrCustomErr := false

	if p.customBaseURL != "" {
		target := buildCustomTMDBImageURL(p.customBaseURL, size, filename)
		kind, img := p.fetchSingleImage(ctx, target, p.directTimeout)
		switch kind {
		case fetchImgOK:
			p.setMemCache(cacheKey, img)
			p.writeDiskCache(size, filename, img)
			return imageFetchResult{image: img, status: http.StatusOK}
		case fetchImgRejected:
			return imageFetchResult{status: http.StatusBadGateway}
		case fetchImgNotFound:
			sawNotFound = true
		default:
			sawDirectOrCustomErr = true
		}
	} else if !p.isDirectInCooldown() {
		directURL := fmt.Sprintf("%s/t/p/%s/%s", p.directOrigin, size, filename)
		kind, img := p.fetchSingleImage(ctx, directURL, p.directTimeout)
		switch kind {
		case fetchImgOK:
			p.clearDirectCooldown()
			p.setMemCache(cacheKey, img)
			p.writeDiskCache(size, filename, img)
			return imageFetchResult{image: img, status: http.StatusOK}
		case fetchImgNotFound:
			p.recordNotFound(cacheKey)
			return imageFetchResult{status: http.StatusNotFound}
		case fetchImgRejected:
			return imageFetchResult{status: http.StatusBadGateway}
		default:
			sawDirectOrCustomErr = true
			p.tripDirectCooldown()
		}
	}

	proxySize := MapSizeForTMDBProxy(size)
	for _, proxyBase := range p.proxyBaseURLs {
		proxyURL := fmt.Sprintf("%s/img/t/p/%s/%s", proxyBase, proxySize, filename)
		kind, img := p.fetchSingleImage(ctx, proxyURL, p.proxyTimeout)
		switch kind {
		case fetchImgOK:
			p.setMemCache(cacheKey, img)
			p.writeDiskCache(size, filename, img)
			return imageFetchResult{image: img, status: http.StatusOK}
		case fetchImgRejected:
			return imageFetchResult{status: http.StatusBadGateway}
		case fetchImgNotFound:
			sawNotFound = true
		}
	}

	if sawNotFound && !sawDirectOrCustomErr {
		p.recordNotFound(cacheKey)
		return imageFetchResult{status: http.StatusNotFound}
	}
	return imageFetchResult{status: http.StatusBadGateway}
}

func buildCustomTMDBImageURL(baseURL, size, filename string) string {
	normalized := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if strings.HasSuffix(normalized, "/t/p") {
		return fmt.Sprintf("%s/%s/%s", normalized, size, filename)
	}
	return fmt.Sprintf("%s/t/p/%s/%s", normalized, size, filename)
}

type fetchImgKind int

const (
	fetchImgOK fetchImgKind = iota
	fetchImgNotFound
	fetchImgRejected
	fetchImgError
)

func (p *TMDBImageProxy) fetchSingleImage(ctx context.Context, targetURL string, timeout time.Duration) (fetchImgKind, CachedTMDBImage) {
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, targetURL, nil)
	if err != nil {
		return fetchImgError, CachedTMDBImage{}
	}
	resp, err := p.httpClient.Do(req)
	if err != nil {
		return fetchImgError, CachedTMDBImage{}
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return fetchImgNotFound, CachedTMDBImage{}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fetchImgError, CachedTMDBImage{}
	}

	ct := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "image/svg") {
		return fetchImgError, CachedTMDBImage{}
	}
	isDeclaredImage := strings.HasPrefix(ct, "image/")
	if ct != "" && !isDeclaredImage && !strings.HasPrefix(ct, "application/octet-stream") {
		return fetchImgError, CachedTMDBImage{}
	}

	if rawLen := strings.TrimSpace(resp.Header.Get("Content-Length")); rawLen != "" {
		if declared, convErr := strconv.ParseInt(rawLen, 10, 64); convErr == nil {
			if declared <= 0 || declared > MaxTMDBImageBytes {
				if isDeclaredImage {
					return fetchImgRejected, CachedTMDBImage{}
				}
				return fetchImgError, CachedTMDBImage{}
			}
		}
	}

	data, err := readBoundedBody(resp.Body, MaxTMDBImageBytes)
	if err != nil || len(data) == 0 {
		if errors.Is(err, errBodyTooLarge) && isDeclaredImage {
			return fetchImgRejected, CachedTMDBImage{}
		}
		return fetchImgError, CachedTMDBImage{}
	}

	detected := DetectImageContentType(data)
	if detected == "" {
		// 拒绝 HTML 劫持页或损坏内容，触发直连冷却与代理回退。
		return fetchImgError, CachedTMDBImage{}
	}
	return fetchImgOK, CachedTMDBImage{
		Bytes:       data,
		ContentType: detected,
	}
}

func (p *TMDBImageProxy) isDirectInCooldown() bool {
	p.cooldownMu.Lock()
	defer p.cooldownMu.Unlock()
	return p.now().Before(p.directCooldownUntil)
}

func (p *TMDBImageProxy) tripDirectCooldown() {
	p.cooldownMu.Lock()
	defer p.cooldownMu.Unlock()
	p.directCooldownUntil = p.now().Add(p.directCooldown)
}

func (p *TMDBImageProxy) clearDirectCooldown() {
	p.cooldownMu.Lock()
	defer p.cooldownMu.Unlock()
	p.directCooldownUntil = time.Time{}
}

func (p *TMDBImageProxy) isNotFoundCached(key string) bool {
	p.nfMu.Lock()
	defer p.nfMu.Unlock()
	exp, ok := p.nfEntries[key]
	if !ok {
		return false
	}
	if p.now().Before(exp) {
		return true
	}
	delete(p.nfEntries, key)
	return false
}

func (p *TMDBImageProxy) recordNotFound(key string) {
	p.nfMu.Lock()
	defer p.nfMu.Unlock()
	if _, exists := p.nfEntries[key]; !exists {
		for len(p.nfEntries) >= MaxImageNotFoundEntries && len(p.nfOrder) > 0 {
			oldest := p.nfOrder[0]
			p.nfOrder = p.nfOrder[1:]
			delete(p.nfEntries, oldest)
		}
		p.nfOrder = append(p.nfOrder, key)
	}
	p.nfEntries[key] = p.now().Add(p.notFoundCooldown)
}

func (p *TMDBImageProxy) getMemCache(key string) (CachedTMDBImage, bool) {
	p.lruMu.Lock()
	defer p.lruMu.Unlock()
	elem, ok := p.lruMap[key]
	if !ok {
		return CachedTMDBImage{}, false
	}
	p.lruList.MoveToFront(elem)
	return elem.Value.(*imageLRUEntry).image, true
}

func (p *TMDBImageProxy) setMemCache(key string, img CachedTMDBImage) {
	size := len(img.Bytes)
	if size == 0 || size > MaxTMDBImageBytes || size > p.memCacheMaxBytes {
		return
	}
	p.lruMu.Lock()
	defer p.lruMu.Unlock()
	if elem, ok := p.lruMap[key]; ok {
		old := elem.Value.(*imageLRUEntry)
		p.lruBytes -= len(old.image.Bytes)
		old.image = img
		p.lruBytes += size
		p.lruList.MoveToFront(elem)
		return
	}
	for p.lruList.Len() > 0 && (p.lruList.Len() >= p.memCacheMaxEntries || p.lruBytes+size > p.memCacheMaxBytes) {
		back := p.lruList.Back()
		if back == nil {
			break
		}
		p.lruList.Remove(back)
		entry := back.Value.(*imageLRUEntry)
		delete(p.lruMap, entry.key)
		p.lruBytes -= len(entry.image.Bytes)
	}
	elem := p.lruList.PushFront(&imageLRUEntry{key: key, image: img})
	p.lruMap[key] = elem
	p.lruBytes += size
}

func (p *TMDBImageProxy) resolveDiskFilePath(size, filename string) (string, string, error) {
	if !IsAllowedTMDBImageSize(size) || !IsValidTMDBImageFilename(filename) {
		return "", "", errors.New("非法的磁盘缓存键")
	}
	rootAbs, err := filepath.Abs(p.diskCacheDir)
	if err != nil {
		return "", "", err
	}
	target := filepath.Join(rootAbs, fmt.Sprintf("%s__%s.cache", size, filename))
	prefix := rootAbs + string(os.PathSeparator)
	if !strings.HasPrefix(target, prefix) {
		return "", "", errors.New("磁盘缓存路径越界")
	}
	return rootAbs, target, nil
}

func (p *TMDBImageProxy) readDiskCache(size, filename string) (CachedTMDBImage, bool) {
	if p.diskCacheDir == "" {
		return CachedTMDBImage{}, false
	}
	_, target, err := p.resolveDiskFilePath(size, filename)
	if err != nil {
		return CachedTMDBImage{}, false
	}
	info, err := os.Stat(target)
	if err != nil || !info.Mode().IsRegular() {
		return CachedTMDBImage{}, false
	}
	const maxFileSize = 4 + MaxDiskMetaBytes + MaxTMDBImageBytes
	if info.Size() < 6 || info.Size() > maxFileSize {
		_ = os.Remove(target)
		return CachedTMDBImage{}, false
	}

	raw, err := os.ReadFile(target)
	if err != nil || len(raw) < 6 {
		return CachedTMDBImage{}, false
	}
	metaLen := int(binary.BigEndian.Uint32(raw[:4]))
	if metaLen <= 0 || metaLen > MaxDiskMetaBytes || 4+metaLen >= len(raw) {
		_ = os.Remove(target)
		return CachedTMDBImage{}, false
	}
	var meta imageDiskMeta
	if err := json.Unmarshal(raw[4:4+metaLen], &meta); err != nil || !strings.HasPrefix(strings.ToLower(meta.ContentType), "image/") {
		_ = os.Remove(target)
		return CachedTMDBImage{}, false
	}
	imgBytes := raw[4+metaLen:]
	detected := DetectImageContentType(imgBytes)
	if detected == "" || len(imgBytes) > MaxTMDBImageBytes {
		_ = os.Remove(target)
		return CachedTMDBImage{}, false
	}
	now := p.now()
	if now.Sub(info.ModTime()) >= diskMtimeTouchGap {
		go func(path string, t time.Time) {
			_ = os.Chtimes(path, t, t)
		}(target, now)
	}
	return CachedTMDBImage{
		Bytes:       imgBytes,
		ContentType: detected,
	}, true
}

func (p *TMDBImageProxy) writeDiskCache(size, filename string, img CachedTMDBImage) {
	if p.diskCacheDir == "" || len(img.Bytes) == 0 || len(img.Bytes) > MaxTMDBImageBytes {
		return
	}
	detected := DetectImageContentType(img.Bytes)
	if detected == "" {
		return
	}
	rootAbs, target, err := p.resolveDiskFilePath(size, filename)
	if err != nil {
		return
	}
	metaBytes, err := json.Marshal(imageDiskMeta{ContentType: detected})
	if err != nil || len(metaBytes) == 0 || len(metaBytes) > MaxDiskMetaBytes {
		return
	}
	if err := os.MkdirAll(rootAbs, 0o755); err != nil {
		return
	}

	payload := make([]byte, 4+len(metaBytes)+len(img.Bytes))
	binary.BigEndian.PutUint32(payload[:4], uint32(len(metaBytes)))
	copy(payload[4:4+len(metaBytes)], metaBytes)
	copy(payload[4+len(metaBytes):], img.Bytes)

	var randBuf [6]byte
	_, _ = rand.Read(randBuf[:])
	tmpPath := fmt.Sprintf("%s.%d.%s.tmp", target, os.Getpid(), hex.EncodeToString(randBuf[:]))
	if err := os.WriteFile(tmpPath, payload, 0o644); err != nil {
		_ = os.Remove(tmpPath)
		return
	}
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return
	}

	p.diskMu.Lock()
	p.diskWritesSinceEv++
	shouldEvict := p.diskWritesSinceEv >= diskEvictEveryWrites && !p.diskEvictInProcess
	if shouldEvict {
		p.diskWritesSinceEv = 0
		p.diskEvictInProcess = true
	}
	p.diskMu.Unlock()

	if shouldEvict {
		go func() {
			defer func() {
				p.diskMu.Lock()
				p.diskEvictInProcess = false
				p.diskMu.Unlock()
			}()
			p.evictDiskCache(rootAbs)
		}()
	}
}

func (p *TMDBImageProxy) evictDiskCache(rootAbs string) {
	entries, err := os.ReadDir(rootAbs)
	if err != nil {
		return
	}
	type fileEntry struct {
		path    string
		size    int64
		modTime time.Time
	}
	now := p.now()
	var files []fileEntry
	var totalBytes int64
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		fullPath := filepath.Join(rootAbs, entry.Name())
		if strings.HasSuffix(entry.Name(), ".tmp") {
			if now.Sub(info.ModTime()) >= abandonedTmpMaxAge {
				_ = os.Remove(fullPath)
			}
			continue
		}
		files = append(files, fileEntry{path: fullPath, size: info.Size(), modTime: info.ModTime()})
		totalBytes += info.Size()
	}
	if totalBytes <= p.diskCacheMaxBytes {
		return
	}
	targetBytes := int64(float64(p.diskCacheMaxBytes) * diskEvictHighWater)
	sort.Slice(files, func(i, j int) bool {
		return files[i].modTime.Before(files[j].modTime)
	})
	for _, f := range files {
		if totalBytes <= targetBytes {
			break
		}
		if err := os.Remove(f.path); err == nil {
			totalBytes -= f.size
		}
	}
}

func writeImageOK(w http.ResponseWriter, r *http.Request, img CachedTMDBImage) {
	w.Header().Set("Content-Type", img.ContentType)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Length", strconv.Itoa(len(img.Bytes)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(img.Bytes)
	}
}

func writeImageError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, msg)
}

func imageStatusText(status int) string {
	switch status {
	case http.StatusNotFound:
		return "图片不存在"
	case http.StatusBadGateway:
		return "图片上游暂不可用"
	default:
		return "图片代理请求失败"
	}
}

// ============================================================================
// 通用辅助函数
// ============================================================================

var errBodyTooLarge = errors.New("响应体超过允许上限")

func readBoundedBody(r io.Reader, maxBytes int64) ([]byte, error) {
	limited := io.LimitReader(r, maxBytes+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, errBodyTooLarge
	}
	return data, nil
}

func yearFromDate(s string) int {
	m := tmdbYearPrefixRe.FindStringSubmatch(strings.TrimSpace(s))
	if len(m) < 2 {
		return 0
	}
	y, err := strconv.Atoi(m[1])
	if err != nil {
		return 0
	}
	return y
}

func asString(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

func asInt(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	case int64:
		return int(n)
	case json.Number:
		i, _ := n.Int64()
		return int(i)
	default:
		return 0
	}
}

func asOptInt(v any) *int {
	switch n := v.(type) {
	case float64:
		i := int(n)
		return &i
	case int:
		i := n
		return &i
	case int64:
		i := int(n)
		return &i
	default:
		return nil
	}
}

func asOptFloat(v any) *float64 {
	switch n := v.(type) {
	case float64:
		f := n
		return &f
	case int:
		f := float64(n)
		return &f
	default:
		return nil
	}
}
