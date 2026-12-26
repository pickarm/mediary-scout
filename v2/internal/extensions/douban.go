package extensions

import (
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultDoubanFirstSyncLimit 首次同步默认扫描上限。
	DefaultDoubanFirstSyncLimit = 200
	// DoubanConsecutiveHitStopThreshold 连续命中已同步条目后的早停阈值。
	DoubanConsecutiveHitStopThreshold = 10
	// DoubanBlockedCooldown 触发 403/418 后的默认冷却时长。
	DoubanBlockedCooldown = 6 * time.Hour

	defaultFrodoBaseURL    = "https://frodo.douban.com/api/v2"
	frodoAPIKey            = "0dad551ec0f84ed02907ff5c42e8ec70"
	frodoSecretKey         = "bf7dddc7c9cfe6f7"
	frodoUserAgent         = "api-client/1 com.douban.frodo/7.22.0.beta9(231) Android/23 product/Mate 40 vendor/HUAWEI model/Mate 40 brand/HUAWEI  rom/android  network/wifi  platform/AndroidPad"
	frodoCacheTTL          = 10 * time.Minute
	frodoCacheMaxEntries   = 300
	frodoCircuitOpenWindow = 5 * time.Minute
	maxDoubanResponseBytes = 4 * 1024 * 1024
)

var (
	reDoubanSecretKV     = regexp.MustCompile(`(?i)\b(dbcl2|ck|bid)\s*=\s*"?[^";\s]+"?`)
	reDoubanCookieHeader = regexp.MustCompile(`(?i)\b(cookie|set-cookie)\s*:\s*[^\r\n]+`)
	reDoubanUID          = regexp.MustCompile(`^"?(\d+):`)
	reDoubanSubjectID    = regexp.MustCompile(`movie\.douban\.com/subject/(\d+)`)
	reDoubanYear         = regexp.MustCompile(`\b(18\d{2}|19\d{2}|20\d{2}|2100)\b`)
	reDoubanEpisodeHint  = regexp.MustCompile(`(?i)第\s*\d+\s*[季集部]|Season\s*\d+|全\s*\d+\s*集`)
	reSeasonPatterns     = []*regexp.Regexp{
		regexp.MustCompile(`(?i)[（(\[【]\s*第\s*([0-9]{1,2}|[一二三四五六七八九十两]+)\s*[季部]\s*[）)\]】]\s*$`),
		regexp.MustCompile(`(?i)[（(\[【]\s*(?:Season|S)\s*0*([0-9]{1,2})\s*[）)\]】]\s*$`),
		regexp.MustCompile(`(?i)(?:^|\s+)第\s*([0-9]{1,2}|[一二三四五六七八九十两]+)\s*[季部]\s*$`),
		regexp.MustCompile(`(?i)第\s*([0-9]{1,2}|[一二三四五六七八九十两]+)\s*[季部]\s*$`),
		regexp.MustCompile(`(?i)(?:^|\s+)Season\s*0*([0-9]{1,2})\s*$`),
		regexp.MustCompile(`(?i)(?:^|\s+)S0*([0-9]{1,2})\s*$`),
	}
	chineseDigitMap = map[rune]int{
		'零': 0, '〇': 0, '一': 1, '壹': 1, '二': 2, '两': 2, '俩': 2, '贰': 2,
		'三': 3, '叁': 3, '四': 4, '肆': 4, '五': 5, '伍': 5, '六': 6, '陆': 6,
		'七': 7, '柒': 7, '八': 8, '捌': 8, '九': 9, '玖': 9,
	}
)

// DoubanAuthMode 表示豆瓣同步鉴权方式。
type DoubanAuthMode string

const (
	DoubanAuthCookie    DoubanAuthMode = "cookie"
	DoubanAuthPublicUID DoubanAuthMode = "public_uid"
)

// DoubanCookieParts 保存解析清洗后的豆瓣 Cookie 字段。
type DoubanCookieParts struct {
	RawCookie string
	DBCL2     string
	CK        string
	BID       string
	UID       string
}

// DoubanBlockedError 表示豆瓣 403/418 受限或登录失效错误（错误信息已强制脱敏）。
type DoubanBlockedError struct {
	StatusCode int
	Endpoint   string
	Reason     string
}

func (e *DoubanBlockedError) Error() string {
	return fmt.Sprintf("豆瓣请求受限或登录失效（HTTP %d，%s）：%s", e.StatusCode, e.Endpoint, RedactDoubanSecrets(e.Reason))
}

// DoubanWishItem 表示单条豆瓣「想看」条目。
type DoubanWishItem struct {
	DoubanID      string `json:"doubanId"`
	Title         string `json:"title"`
	OriginalTitle string `json:"originalTitle,omitempty"`
	Year          int    `json:"year,omitempty"`
	MediaTypeHint string `json:"mediaTypeHint"` // movie / tv / unknown
	WishedAt      string `json:"wishedAt,omitempty"`
	URL           string `json:"url"`
	Comment       string `json:"comment,omitempty"`
	Source        string `json:"source"` // frodo / h5 / web / rss
}

// DoubanWishPage 表示豆瓣「想看」分页结果。
type DoubanWishPage struct {
	Items     []DoubanWishItem `json:"items"`
	Total     int              `json:"total"`
	HasMore   bool             `json:"hasMore"`
	NextStart int              `json:"nextStart"`
	Source    string           `json:"source"`
}

// DoubanFrodoSearchItem 表示豆瓣 Frodo 搜索结果条目。
type DoubanFrodoSearchItem struct {
	ID           string  `json:"id"`
	MediaType    string  `json:"mediaType"` // movie / tv
	Title        string  `json:"title"`
	CleanTitle   string  `json:"cleanTitle"`
	SeasonNumber int     `json:"seasonNumber,omitempty"`
	Year         int     `json:"year,omitempty"`
	Rating       float64 `json:"rating,omitempty"`
	RatingCount  int     `json:"ratingCount,omitempty"`
	Subtitle     string  `json:"subtitle,omitempty"`
	URL          string  `json:"url"`
}

// DoubanTMDBMapRecord 表示 douban_tmdb_map 缓存映射记录。
type DoubanTMDBMapRecord struct {
	DoubanID     string `json:"doubanId"`
	IMDbID       string `json:"imdbId,omitempty"`
	MediaType    string `json:"mediaType"` // movie / tv
	TMDBID       int    `json:"tmdbId"`
	SeasonNumber int    `json:"seasonNumber,omitempty"`
	Title        string `json:"title"`
	Year         int    `json:"year,omitempty"`
	Confidence   string `json:"confidence"` // cache / imdb / exact / high / frodo
	UpdatedAt    string `json:"updatedAt"`
}

// DoubanSyncStatus 表示单条想看条目的同步状态。
type DoubanSyncStatus string

const (
	DoubanSyncQueued           DoubanSyncStatus = "queued"
	DoubanSyncReserved         DoubanSyncStatus = "reserved"
	DoubanSyncAlreadyInLibrary DoubanSyncStatus = "already_in_library"
	DoubanSyncUnmatched        DoubanSyncStatus = "unmatched"
	DoubanSyncFailed           DoubanSyncStatus = "failed"
	DoubanSyncSkippedRehearsal DoubanSyncStatus = "skipped_rehearsal"
)

// DoubanWishSyncRecord 表示账号维度的豆瓣想看同步记录。
type DoubanWishSyncRecord struct {
	AccountID     string           `json:"accountId"`
	DoubanID      string           `json:"doubanId"`
	Title         string           `json:"title"`
	Year          int              `json:"year,omitempty"`
	MediaType     string           `json:"mediaType,omitempty"`
	TMDBID        int              `json:"tmdbId,omitempty"`
	SeasonNumber  int              `json:"seasonNumber,omitempty"`
	Status        DoubanSyncStatus `json:"status"`
	WorkflowRunID string           `json:"workflowRunId,omitempty"`
	Note          string           `json:"note,omitempty"`
	WishedAt      string           `json:"wishedAt,omitempty"`
	SyncedAt      string           `json:"syncedAt"`
}

// DoubanSyncSummary 汇总一轮豆瓣想看增量同步的结果。
type DoubanSyncSummary struct {
	Scanned                  int `json:"scanned"`
	CacheHits                int `json:"cacheHits"`
	Queued                   int `json:"queued"`
	Reserved                 int `json:"reserved"`
	AlreadyInLibrary         int `json:"alreadyInLibrary"`
	Unmatched                int `json:"unmatched"`
	Failed                   int `json:"failed"`
	SkippedDuplicate         int `json:"skippedDuplicate"`
	SkippedRehearsal         int `json:"skippedRehearsal"`
	StoppedByConsecutiveHits bool `json:"stoppedByConsecutiveHits"`
}

// DoubanTMDBResolver 根据豆瓣想看条目解析 TMDB 目标，未匹配返回 nil, nil。
type DoubanTMDBResolver func(ctx context.Context, item DoubanWishItem) (*DoubanTMDBMapRecord, error)

// DoubanEnqueueFunc 将已匹配的 TMDB 目标入队追更或获取，返回状态与运行 ID。
type DoubanEnqueueFunc func(ctx context.Context, accountID string, mapped DoubanTMDBMapRecord, item DoubanWishItem) (DoubanSyncStatus, string, error)

// DoubanSyncOptions 控制同步行为。
type DoubanSyncOptions struct {
	RehearsalMode             bool
	MaxItems                  int
	ConsecutiveHitStopEnabled bool
	StopThreshold             int
	ResolveTMDB               DoubanTMDBResolver
	Enqueue                   DoubanEnqueueFunc
}

// DoubanWishFetchOptions 控制豆瓣想看列表拉取参数。
type DoubanWishFetchOptions struct {
	BaseURL  string // 仅测试覆盖用，留空默认使用 Frodo/豆瓣官方地址
	UID      string
	Cookie   string
	Start    int
	Count    int
	AuthMode DoubanAuthMode
}

// DoubanSyncService 提供 Frodo 搜索、想看解析、douban_tmdb_map 缓存与增量追更同步。
type DoubanSyncService struct {
	httpClient   *http.Client
	frodoBaseURL string
	now          func() time.Time

	mu               sync.Mutex
	tmdbMap          map[string]DoubanTMDBMapRecord                  // douban_id -> mapping
	syncedItems      map[string]map[string]DoubanWishSyncRecord      // accountID -> douban_id -> record
	frodoCache       map[string]frodoCacheEntry
	frodoCircuitOpen time.Time
}

type frodoCacheEntry struct {
	items     []DoubanFrodoSearchItem
	expiresAt time.Time
}

// NewDoubanSyncService 创建豆瓣同步服务实例。
func NewDoubanSyncService(httpClient *http.Client, now func() time.Time) *DoubanSyncService {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 10 * time.Second}
	}
	if now == nil {
		now = time.Now
	}
	return &DoubanSyncService{
		httpClient:   httpClient,
		frodoBaseURL: defaultFrodoBaseURL,
		now:          now,
		tmdbMap:      make(map[string]DoubanTMDBMapRecord),
		syncedItems:  make(map[string]map[string]DoubanWishSyncRecord),
		frodoCache:   make(map[string]frodoCacheEntry),
	}
}

// SetFrodoBaseURLForTest 允许单元测试覆盖 Frodo 基础地址。
func (s *DoubanSyncService) SetFrodoBaseURLForTest(baseURL string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if strings.TrimSpace(baseURL) == "" {
		s.frodoBaseURL = defaultFrodoBaseURL
		return
	}
	s.frodoBaseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
}

// RedactDoubanSecrets 脱敏文本中的 dbcl2/ck/bid 与 Cookie/Set-Cookie 头。
func RedactDoubanSecrets(text string) string {
	out := reDoubanSecretKV.ReplaceAllString(text, "$1=[已脱敏]")
	out = reDoubanCookieHeader.ReplaceAllString(out, "$1: [已脱敏]")
	return out
}

// ParseDoubanCookie 清洗并解析用户粘贴或扫码得到的豆瓣 Cookie。
func ParseDoubanCookie(raw string) DoubanCookieParts {
	cleaned := strings.NewReplacer("\r", " ", "\n", " ", "\t", " ").Replace(raw)
	cleaned = strings.TrimSpace(cleaned)
	if strings.HasPrefix(strings.ToLower(cleaned), "cookie:") {
		cleaned = strings.TrimSpace(cleaned[len("cookie:"):])
	}
	if cleaned == "" {
		return DoubanCookieParts{}
	}
	pairs := make(map[string]string)
	segments := make([]string, 0)
	for _, part := range strings.Split(cleaned, ";") {
		seg := strings.TrimSpace(part)
		if seg == "" {
			continue
		}
		eq := strings.IndexByte(seg, '=')
		if eq <= 0 {
			continue
		}
		k := strings.TrimSpace(seg[:eq])
		v := strings.TrimSpace(seg[eq+1:])
		if k == "" || v == "" {
			continue
		}
		pairs[strings.ToLower(k)] = v
		segments = append(segments, k+"="+v)
	}
	out := DoubanCookieParts{
		RawCookie: strings.Join(segments, "; "),
		DBCL2:     pairs["dbcl2"],
		CK:        pairs["ck"],
		BID:       pairs["bid"],
	}
	if m := reDoubanUID.FindStringSubmatch(out.DBCL2); len(m) == 2 {
		out.UID = m[1]
	}
	return out
}

// ParseDoubanSeasonTitle 解析豆瓣标题中的季号，返回清洗后的主剧名、季号与是否显式包含季号。
func ParseDoubanSeasonTitle(raw string) (string, int, bool) {
	title := strings.TrimSpace(raw)
	title = strings.Trim(title, "《「『》」』")
	title = strings.TrimSpace(title)
	if title == "" {
		return "", 0, false
	}
	for _, re := range reSeasonPatterns {
		loc := re.FindStringSubmatchIndex(title)
		if len(loc) < 4 {
			continue
		}
		token := title[loc[2]:loc[3]]
		seasonNum := parseSeasonNumberToken(token)
		if seasonNum <= 0 {
			continue
		}
		clean := strings.TrimRight(title[:loc[0]], ":：-— \t")
		clean = strings.TrimSpace(clean)
		if clean == "" {
			continue
		}
		return clean, seasonNum, true
	}
	return title, 0, false
}

func parseSeasonNumberToken(raw string) int {
	t := strings.TrimSpace(raw)
	if t == "" {
		return 0
	}
	if n, err := strconv.Atoi(t); err == nil {
		if n > 0 && n <= 100 {
			return n
		}
		return 0
	}
	if t == "十" || t == "拾" {
		return 10
	}
	runes := []rune(t)
	tenIdx := -1
	for i, r := range runes {
		if r == '十' {
			tenIdx = i
			break
		}
	}
	if tenIdx >= 0 {
		tens := 1
		if tenIdx > 0 {
			v, ok := chineseDigitMap[runes[0]]
			if !ok {
				return 0
			}
			tens = v
		}
		ones := 0
		if tenIdx < len(runes)-1 {
			v, ok := chineseDigitMap[runes[tenIdx+1]]
			if !ok {
				return 0
			}
			ones = v
		}
		val := tens*10 + ones
		if val > 0 && val <= 100 {
			return val
		}
		return 0
	}
	if len(runes) == 1 {
		if v, ok := chineseDigitMap[runes[0]]; ok && v > 0 {
			return v
		}
	}
	return 0
}

// BuildSignedFrodoURL 按 Frodo HMAC-SHA1 签名协议构建请求地址。
func BuildSignedFrodoURL(baseURL string, path string, params map[string]string, now time.Time) string {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		base = defaultFrodoBaseURL
	}
	ts := now.UTC().Format("20060102")
	rawSign := strings.Join([]string{"GET", url.QueryEscape("/api/v2" + path), ts}, "&")
	mac := hmac.New(sha1.New, []byte(frodoSecretKey))
	_, _ = mac.Write([]byte(rawSign))
	sig := base64.StdEncoding.EncodeToString(mac.Sum(nil))

	q := url.Values{}
	for k, v := range params {
		q.Set(k, v)
	}
	q.Set("os_rom", "android")
	q.Set("apiKey", frodoAPIKey)
	q.Set("_ts", ts)
	q.Set("_sig", sig)
	return base + path + "?" + q.Encode()
}

// ParseFrodoSearchItems 解析 Frodo `/search/movie` 响应 JSON。
func ParseFrodoSearchItems(body []byte) ([]DoubanFrodoSearchItem, error) {
	var envelope struct {
		Items []struct {
			TypeName string `json:"type_name"`
			Target   struct {
				ID           any    `json:"id"`
				Type         string `json:"type"`
				Title        string `json:"title"`
				Year         any    `json:"year"`
				CardSubtitle string `json:"card_subtitle"`
				URL          string `json:"url"`
				Rating       *struct {
					Value float64 `json:"value"`
					Count int     `json:"count"`
				} `json:"rating"`
			} `json:"target"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return nil, fmt.Errorf("解析豆瓣 Frodo 搜索响应失败：%w", err)
	}
	out := make([]DoubanFrodoSearchItem, 0, len(envelope.Items))
	for _, entry := range envelope.Items {
		typeName := strings.TrimSpace(entry.TypeName)
		targetType := strings.ToLower(strings.TrimSpace(entry.Target.Type))
		mediaType := ""
		if typeName == "电影" || targetType == "movie" {
			mediaType = "movie"
		} else if typeName == "电视剧" || targetType == "tv" {
			mediaType = "tv"
		}
		if mediaType == "" {
			continue
		}
		id := strings.TrimSpace(fmt.Sprint(entry.Target.ID))
		if id == "" || id == "<nil>" {
			continue
		}
		title := strings.TrimSpace(entry.Target.Title)
		if title == "" {
			continue
		}
		cleanTitle, seasonNum, _ := ParseDoubanSeasonTitle(title)
		if cleanTitle == "" {
			cleanTitle = title
		}
		year := parseDoubanYear(entry.Target.Year)
		if year == 0 {
			year = parseDoubanYear(entry.Target.CardSubtitle)
		}
		rating := 0.0
		ratingCount := 0
		if entry.Target.Rating != nil {
			ratingCount = entry.Target.Rating.Count
			if entry.Target.Rating.Value > 0 && ratingCount >= 0 {
				rating = entry.Target.Rating.Value
			}
		}
		itemURL := strings.TrimSpace(entry.Target.URL)
		if !strings.HasPrefix(strings.ToLower(itemURL), "https://movie.douban.com/") &&
			!strings.HasPrefix(strings.ToLower(itemURL), "https://m.douban.com/") {
			itemURL = "https://movie.douban.com/subject/" + url.PathEscape(id) + "/"
		}
		sub := strings.TrimSpace(entry.Target.CardSubtitle)
		if r := []rune(sub); len(r) > 120 {
			sub = string(r[:120])
		}
		out = append(out, DoubanFrodoSearchItem{
			ID:           id,
			MediaType:    mediaType,
			Title:        title,
			CleanTitle:   cleanTitle,
			SeasonNumber: seasonNum,
			Year:         year,
			Rating:       rating,
			RatingCount:  ratingCount,
			Subtitle:     sub,
			URL:          itemURL,
		})
	}
	return out, nil
}

// ParseDoubanWishJSON 解析 Frodo/H5 想看列表 JSON。
func ParseDoubanWishJSON(body []byte) (DoubanWishPage, error) {
	var envelope struct {
		Count     int `json:"count"`
		Start     int `json:"start"`
		Total     int `json:"total"`
		Interests []struct {
			CreateTime string `json:"create_time"`
			Comment    string `json:"comment"`
			Subject    struct {
				ID            any    `json:"id"`
				Title         string `json:"title"`
				OriginalTitle string `json:"original_title"`
				Type          string `json:"type"`
				Year          any    `json:"year"`
				CardSubtitle  string `json:"card_subtitle"`
				URL           string `json:"url"`
			} `json:"subject"`
		} `json:"interests"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return DoubanWishPage{}, fmt.Errorf("解析豆瓣想看 JSON 失败：%w", err)
	}
	items := make([]DoubanWishItem, 0, len(envelope.Interests))
	for _, entry := range envelope.Interests {
		id := strings.TrimSpace(fmt.Sprint(entry.Subject.ID))
		title := strings.TrimSpace(entry.Subject.Title)
		if id == "" || id == "<nil>" || title == "" {
			continue
		}
		mediaTypeHint := "unknown"
		switch strings.ToLower(strings.TrimSpace(entry.Subject.Type)) {
		case "movie":
			mediaTypeHint = "movie"
		case "tv":
			mediaTypeHint = "tv"
		default:
			if reDoubanEpisodeHint.MatchString(title) || reDoubanEpisodeHint.MatchString(entry.Subject.CardSubtitle) {
				mediaTypeHint = "tv"
			}
		}
		year := parseDoubanYear(entry.Subject.Year)
		if year == 0 {
			year = parseDoubanYear(entry.Subject.CardSubtitle)
		}
		itemURL := strings.TrimSpace(entry.Subject.URL)
		if itemURL == "" {
			itemURL = "https://movie.douban.com/subject/" + url.PathEscape(id) + "/"
		}
		items = append(items, DoubanWishItem{
			DoubanID:      id,
			Title:         title,
			OriginalTitle: strings.TrimSpace(entry.Subject.OriginalTitle),
			Year:          year,
			MediaTypeHint: mediaTypeHint,
			WishedAt:      strings.TrimSpace(entry.CreateTime),
			URL:           itemURL,
			Comment:       strings.TrimSpace(entry.Comment),
			Source:        "h5",
		})
	}
	nextStart := envelope.Start + len(items)
	hasMore := envelope.Total > 0 && nextStart < envelope.Total
	return DoubanWishPage{
		Items:     items,
		Total:     envelope.Total,
		HasMore:   hasMore,
		NextStart: nextStart,
		Source:    "h5",
	}, nil
}

// ParseDoubanWishRSS 解析公开 UID 的豆瓣想看 RSS XML。
func ParseDoubanWishRSS(xmlBody []byte) ([]DoubanWishItem, error) {
	var feed struct {
		Channel struct {
			Items []struct {
				Title       string `xml:"title"`
				Link        string `xml:"link"`
				PubDate     string `xml:"pubDate"`
				Description string `xml:"description"`
			} `xml:"item"`
		} `xml:"channel"`
	}
	if err := xml.Unmarshal(xmlBody, &feed); err != nil {
		return nil, fmt.Errorf("解析豆瓣想看 RSS 失败：%w", err)
	}
	out := make([]DoubanWishItem, 0, len(feed.Channel.Items))
	for _, it := range feed.Channel.Items {
		m := reDoubanSubjectID.FindStringSubmatch(it.Link)
		if len(m) < 2 {
			continue
		}
		doubanID := m[1]
		title := strings.TrimSpace(it.Title)
		for _, prefix := range []string{"想看", "在看", "看过"} {
			title = strings.TrimSpace(strings.TrimPrefix(title, prefix))
		}
		if title == "" {
			continue
		}
		mediaTypeHint := "unknown"
		if reDoubanEpisodeHint.MatchString(title) || reDoubanEpisodeHint.MatchString(it.Description) {
			mediaTypeHint = "tv"
		}
		out = append(out, DoubanWishItem{
			DoubanID:      doubanID,
			Title:         title,
			Year:          parseDoubanYear(title + " " + it.Description),
			MediaTypeHint: mediaTypeHint,
			WishedAt:      strings.TrimSpace(it.PubDate),
			URL:           strings.TrimSpace(it.Link),
			Source:        "rss",
		})
	}
	return out, nil
}

// SearchFrodo 调用豆瓣 Frodo 接口搜索影视，带 10 分钟内存缓存与 5 分钟风控熔断。
func (s *DoubanSyncService) SearchFrodo(ctx context.Context, query string, count int) ([]DoubanFrodoSearchItem, error) {
	q := strings.TrimSpace(query)
	if q == "" {
		return nil, nil
	}
	if count <= 0 {
		count = 20
	}
	if count > 30 {
		count = 30
	}
	now := s.now()
	cacheKey := fmt.Sprintf("%s::%d", strings.ToLower(q), count)

	s.mu.Lock()
	if now.Before(s.frodoCircuitOpen) {
		s.mu.Unlock()
		return nil, nil
	}
	if entry, ok := s.frodoCache[cacheKey]; ok && now.Before(entry.expiresAt) {
		copied := make([]DoubanFrodoSearchItem, len(entry.items))
		copy(copied, entry.items)
		s.mu.Unlock()
		return copied, nil
	}
	baseURL := s.frodoBaseURL
	s.mu.Unlock()

	targetURL := BuildSignedFrodoURL(baseURL, "/search/movie", map[string]string{
		"q":     q,
		"start": "0",
		"count": strconv.Itoa(count),
	}, now)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", frodoUserAgent)
	req.Header.Set("Accept", "application/json")

	resp, err := s.httpClient.Do(req)
	if err != nil {
		s.mu.Lock()
		s.frodoCircuitOpen = now.Add(frodoCircuitOpenWindow)
		s.mu.Unlock()
		return nil, nil
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusForbidden || resp.StatusCode == 418 || resp.StatusCode == http.StatusTooManyRequests {
		s.mu.Lock()
		s.frodoCircuitOpen = now.Add(frodoCircuitOpenWindow)
		s.mu.Unlock()
		return nil, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, nil
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxDoubanResponseBytes))
	if err != nil {
		return nil, nil
	}
	items, err := ParseFrodoSearchItems(body)
	if err != nil {
		return nil, nil
	}

	s.mu.Lock()
	if len(s.frodoCache) >= frodoCacheMaxEntries {
		for k := range s.frodoCache {
			delete(s.frodoCache, k)
			break
		}
	}
	s.frodoCache[cacheKey] = frodoCacheEntry{
		items:     items,
		expiresAt: now.Add(frodoCacheTTL),
	}
	s.mu.Unlock()

	copied := make([]DoubanFrodoSearchItem, len(items))
	copy(copied, items)
	return copied, nil
}

// FetchWishList 拉取豆瓣想看列表（支持 Frodo/H5 JSON 与公开 UID RSS 模式）。
func (s *DoubanSyncService) FetchWishList(ctx context.Context, opts DoubanWishFetchOptions) (DoubanWishPage, error) {
	parsedCookie := ParseDoubanCookie(opts.Cookie)
	uid := strings.TrimSpace(opts.UID)
	if uid == "" {
		uid = parsedCookie.UID
	}
	if uid == "" {
		return DoubanWishPage{}, errors.New("缺少豆瓣用户 UID，无法拉取想看列表")
	}
	if opts.AuthMode == DoubanAuthPublicUID || parsedCookie.RawCookie == "" {
		base := strings.TrimRight(strings.TrimSpace(opts.BaseURL), "/")
		if base == "" {
			base = "https://www.douban.com"
		}
		target := fmt.Sprintf("%s/feed/people/%s/interests", base, url.PathEscape(uid))
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
		if err != nil {
			return DoubanWishPage{}, err
		}
		req.Header.Set("Accept", "application/rss+xml, application/xml, text/xml")
		resp, err := s.httpClient.Do(req)
		if err != nil {
			return DoubanWishPage{}, errors.New(RedactDoubanSecrets("拉取豆瓣 RSS 失败：" + err.Error()))
		}
		defer resp.Body.Close()
		if resp.StatusCode == http.StatusForbidden || resp.StatusCode == 418 {
			return DoubanWishPage{}, &DoubanBlockedError{
				StatusCode: resp.StatusCode,
				Endpoint:   "rss_interests",
				Reason:     "触发豆瓣风控或受限访问",
			}
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return DoubanWishPage{}, fmt.Errorf("豆瓣 RSS 返回 HTTP %d", resp.StatusCode)
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, maxDoubanResponseBytes))
		if err != nil {
			return DoubanWishPage{}, err
		}
		items, err := ParseDoubanWishRSS(body)
		if err != nil {
			return DoubanWishPage{}, err
		}
		return DoubanWishPage{
			Items:     items,
			Total:     len(items),
			HasMore:   false,
			NextStart: len(items),
			Source:    "rss",
		}, nil
	}

	count := opts.Count
	if count <= 0 || count > 50 {
		count = 50
	}
	base := strings.TrimRight(strings.TrimSpace(opts.BaseURL), "/")
	if base == "" {
		base = "https://m.douban.com"
	}
	q := url.Values{}
	q.Set("type", "movie")
	q.Set("status", "mark")
	q.Set("start", strconv.Itoa(max(0, opts.Start)))
	q.Set("count", strconv.Itoa(count))
	q.Set("for_mobile", "1")
	target := fmt.Sprintf("%s/rexxar/api/v2/user/%s/interests?%s", base, url.PathEscape(uid), q.Encode())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return DoubanWishPage{}, err
	}
	req.Header.Set("Cookie", parsedCookie.RawCookie)
	req.Header.Set("Referer", fmt.Sprintf("https://m.douban.com/people/%s/", url.PathEscape(uid)))
	req.Header.Set("Accept", "application/json")

	baseClient := s.httpClient
	if baseClient == nil {
		baseClient = &http.Client{Timeout: 15 * time.Second}
	}
	// 附带登录 Cookie（含 dbcl2）时禁止自动跟随重定向，防止凭据泄露给跳转目标。
	noRedirectClient := *baseClient
	noRedirectClient.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}

	resp, err := noRedirectClient.Do(req)
	if err != nil {
		return DoubanWishPage{}, errors.New(RedactDoubanSecrets("拉取豆瓣想看列表失败：" + err.Error()))
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return DoubanWishPage{}, fmt.Errorf("豆瓣想看接口拒绝跟随重定向（HTTP %d）", resp.StatusCode)
	}
	if resp.StatusCode == http.StatusForbidden || resp.StatusCode == 418 {
		return DoubanWishPage{}, &DoubanBlockedError{
			StatusCode: resp.StatusCode,
			Endpoint:   "h5_interests",
			Reason:     "访问被拒绝或登录 Cookie 已失效",
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return DoubanWishPage{}, fmt.Errorf("豆瓣想看接口返回 HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxDoubanResponseBytes))
	if err != nil {
		return DoubanWishPage{}, err
	}
	return ParseDoubanWishJSON(body)
}

// GetTMDBMap 读取 douban_tmdb_map 缓存映射。
func (s *DoubanSyncService) GetTMDBMap(doubanID string) (DoubanTMDBMapRecord, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rec, ok := s.tmdbMap[strings.TrimSpace(doubanID)]
	return rec, ok
}

// UpsertTMDBMap 写入或更新 douban_tmdb_map 缓存映射。
func (s *DoubanSyncService) UpsertTMDBMap(rec DoubanTMDBMapRecord) {
	id := strings.TrimSpace(rec.DoubanID)
	if id == "" || rec.TMDBID <= 0 {
		return
	}
	rec.DoubanID = id
	if strings.TrimSpace(rec.UpdatedAt) == "" {
		rec.UpdatedAt = s.now().UTC().Format(time.RFC3339)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tmdbMap[id] = rec
}

// GetSyncRecord 查询指定账号下某个豆瓣条目的同步记录。
func (s *DoubanSyncService) GetSyncRecord(accountID, doubanID string) (DoubanWishSyncRecord, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	acc := s.syncedItems[strings.TrimSpace(accountID)]
	if acc == nil {
		return DoubanWishSyncRecord{}, false
	}
	rec, ok := acc[strings.TrimSpace(doubanID)]
	return rec, ok
}

// SyncWishItems 执行增量想看同步：
// 1. 优先命中 douban_tmdb_map 缓存，避免重复检索 TMDB/Frodo；
// 2. 按 (accountID, doubanID) 去重，可选连续命中早停（默认阈值 10）；
// 3. 演练模式（opts.RehearsalMode 或 MEDIA_TRACK_REHEARSAL=1）跳过真实入队写入。
func (s *DoubanSyncService) SyncWishItems(ctx context.Context, accountID string, items []DoubanWishItem, opts DoubanSyncOptions) (DoubanSyncSummary, error) {
	acc := strings.TrimSpace(accountID)
	if acc == "" {
		acc = "acct_default"
	}
	rehearsal := opts.RehearsalMode || os.Getenv("MEDIA_TRACK_REHEARSAL") == "1"
	maxItems := opts.MaxItems
	if maxItems <= 0 {
		maxItems = DefaultDoubanFirstSyncLimit
	}
	stopThreshold := opts.StopThreshold
	if stopThreshold <= 0 {
		stopThreshold = DoubanConsecutiveHitStopThreshold
	}

	var summary DoubanSyncSummary
	consecutiveHits := 0

	for _, item := range items {
		if summary.Scanned >= maxItems {
			break
		}
		doubanID := strings.TrimSpace(item.DoubanID)
		if doubanID == "" {
			continue
		}
		summary.Scanned++

		if _, exists := s.GetSyncRecord(acc, doubanID); exists {
			summary.SkippedDuplicate++
			consecutiveHits++
			if opts.ConsecutiveHitStopEnabled && consecutiveHits >= stopThreshold {
				summary.StoppedByConsecutiveHits = true
				break
			}
			continue
		}
		consecutiveHits = 0

		var mapped DoubanTMDBMapRecord
		cached, hit := s.GetTMDBMap(doubanID)
		if hit {
			mapped = cached
			summary.CacheHits++
		} else {
			if opts.ResolveTMDB == nil {
				summary.Unmatched++
				s.putSyncRecord(DoubanWishSyncRecord{
					AccountID: acc,
					DoubanID:  doubanID,
					Title:     item.Title,
					Year:      item.Year,
					Status:    DoubanSyncUnmatched,
					Note:      "未配置 TMDB 映射解析器",
					WishedAt:  item.WishedAt,
					SyncedAt:  s.now().UTC().Format(time.RFC3339),
				})
				continue
			}
			resolved, err := opts.ResolveTMDB(ctx, item)
			if err != nil {
				summary.Failed++
				s.putSyncRecord(DoubanWishSyncRecord{
					AccountID: acc,
					DoubanID:  doubanID,
					Title:     item.Title,
					Year:      item.Year,
					Status:    DoubanSyncFailed,
					Note:      RedactDoubanSecrets(err.Error()),
					WishedAt:  item.WishedAt,
					SyncedAt:  s.now().UTC().Format(time.RFC3339),
				})
				continue
			}
			if resolved == nil || resolved.TMDBID <= 0 {
				summary.Unmatched++
				s.putSyncRecord(DoubanWishSyncRecord{
					AccountID: acc,
					DoubanID:  doubanID,
					Title:     item.Title,
					Year:      item.Year,
					Status:    DoubanSyncUnmatched,
					Note:      "未匹配到可靠的 TMDB 条目",
					WishedAt:  item.WishedAt,
					SyncedAt:  s.now().UTC().Format(time.RFC3339),
				})
				continue
			}
			mapped = *resolved
			mapped.DoubanID = doubanID
			if mapped.UpdatedAt == "" {
				mapped.UpdatedAt = s.now().UTC().Format(time.RFC3339)
			}
			s.UpsertTMDBMap(mapped)
		}

		// 演练模式：跳过真实入队写入。
		if rehearsal {
			summary.SkippedRehearsal++
			s.putSyncRecord(DoubanWishSyncRecord{
				AccountID:    acc,
				DoubanID:     doubanID,
				Title:        item.Title,
				Year:         item.Year,
				MediaType:    mapped.MediaType,
				TMDBID:       mapped.TMDBID,
				SeasonNumber: mapped.SeasonNumber,
				Status:       DoubanSyncSkippedRehearsal,
				Note:         "演练模式已跳过真实入队写入",
				WishedAt:     item.WishedAt,
				SyncedAt:     s.now().UTC().Format(time.RFC3339),
			})
			continue
		}

		if opts.Enqueue == nil {
			summary.AlreadyInLibrary++
			s.putSyncRecord(DoubanWishSyncRecord{
				AccountID:    acc,
				DoubanID:     doubanID,
				Title:        item.Title,
				Year:         item.Year,
				MediaType:    mapped.MediaType,
				TMDBID:       mapped.TMDBID,
				SeasonNumber: mapped.SeasonNumber,
				Status:       DoubanSyncAlreadyInLibrary,
				WishedAt:     item.WishedAt,
				SyncedAt:     s.now().UTC().Format(time.RFC3339),
			})
			continue
		}

		st, runID, err := opts.Enqueue(ctx, acc, mapped, item)
		if err != nil {
			summary.Failed++
			s.putSyncRecord(DoubanWishSyncRecord{
				AccountID:    acc,
				DoubanID:     doubanID,
				Title:        item.Title,
				Year:         item.Year,
				MediaType:    mapped.MediaType,
				TMDBID:       mapped.TMDBID,
				SeasonNumber: mapped.SeasonNumber,
				Status:       DoubanSyncFailed,
				Note:         RedactDoubanSecrets(err.Error()),
				WishedAt:     item.WishedAt,
				SyncedAt:     s.now().UTC().Format(time.RFC3339),
			})
			continue
		}
		switch st {
		case DoubanSyncQueued:
			summary.Queued++
		case DoubanSyncReserved:
			summary.Reserved++
		case DoubanSyncAlreadyInLibrary:
			summary.AlreadyInLibrary++
		default:
			summary.Queued++
		}
		s.putSyncRecord(DoubanWishSyncRecord{
			AccountID:     acc,
			DoubanID:      doubanID,
			Title:         item.Title,
			Year:          item.Year,
			MediaType:     mapped.MediaType,
			TMDBID:        mapped.TMDBID,
			SeasonNumber:  mapped.SeasonNumber,
			Status:        st,
			WorkflowRunID: runID,
			WishedAt:      item.WishedAt,
			SyncedAt:      s.now().UTC().Format(time.RFC3339),
		})
	}
	return summary, nil
}

func (s *DoubanSyncService) putSyncRecord(rec DoubanWishSyncRecord) {
	s.mu.Lock()
	defer s.mu.Unlock()
	byDouban, ok := s.syncedItems[rec.AccountID]
	if !ok {
		byDouban = make(map[string]DoubanWishSyncRecord)
		s.syncedItems[rec.AccountID] = byDouban
	}
	byDouban[rec.DoubanID] = rec
}

func parseDoubanYear(v any) int {
	switch val := v.(type) {
	case int:
		if val >= 1880 && val <= 2100 {
			return val
		}
	case float64:
		n := int(val)
		if n >= 1880 && n <= 2100 {
			return n
		}
	case string:
		if m := reDoubanYear.FindStringSubmatch(val); len(m) == 2 {
			if n, err := strconv.Atoi(m[1]); err == nil {
				return n
			}
		}
	}
	return 0
}
