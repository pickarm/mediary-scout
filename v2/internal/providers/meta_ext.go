package providers

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultBangumiBaseURL 是 Bangumi v0 公开接口根地址。
	DefaultBangumiBaseURL = "https://api.bgm.tv"
	// DefaultIMDbSuggestBaseURL 是 IMDb 免 Key 联想搜索前缀。
	DefaultIMDbSuggestBaseURL = "https://v2.sg.media-imdb.com/suggestion/x"
	// DefaultIMDbGraphQLURL 是 IMDb 免 Key 批量 GraphQL 评分地址。
	DefaultIMDbGraphQLURL = "https://caching.graphql.imdb.com/"

	metaCacheTTL          = 10 * time.Minute
	metaCircuitOpenDur    = 5 * time.Minute
	metaCacheMaxEntries   = 300
	bangumiDefaultTimeout = 2500 * time.Millisecond
	imdbSuggestTimeout    = 1800 * time.Millisecond
	imdbGraphQLTimeout    = 2500 * time.Millisecond

	imdbBatchRatingsQuery = `query BatchRatings($ids: [ID!]!) {
  titles(ids: $ids) {
    id
    titleText { text }
    originalTitleText { text }
    releaseYear { year }
    titleType { id }
    ratingsSummary { aggregateRating voteCount }
  }
}`
)

var (
	reIMDbID   = regexp.MustCompile(`(?i)^tt\d+$`)
	reYearLead = regexp.MustCompile(`^(\d{4})`)

	imdbMovieTypes = map[string]bool{
		"movie":   true,
		"tvMovie": true,
	}
	imdbTVTypes = map[string]bool{
		"tvSeries":     true,
		"tvMiniSeries": true,
		"tvSpecial":    true,
		"tvShort":      true,
	}
)

// BangumiSearchItem 表示 Bangumi 番剧搜索结果条目。
type BangumiSearchItem struct {
	ID            int      `json:"id"`
	Title         string   `json:"title"`
	OriginalTitle string   `json:"originalTitle"`
	Year          *int     `json:"year,omitempty"`
	Rating        *float64 `json:"rating,omitempty"`
	RatingCount   *int     `json:"ratingCount,omitempty"`
	URL           string   `json:"url"`
}

// BangumiEpisode 表示 Bangumi 分集元数据。
type BangumiEpisode struct {
	ID            int     `json:"id"`
	Type          int     `json:"type"` // 0 本篇 | 1 SP | 2 OP | 3 ED
	Sort          float64 `json:"sort"`
	Ep            float64 `json:"ep"`
	Name          string  `json:"name"`
	NameCN        string  `json:"nameCn"`
	AirDate       string  `json:"airDate"`
	Duration      string  `json:"duration,omitempty"`
	Description   string  `json:"description,omitempty"`
	CommentCount  int     `json:"commentCount,omitempty"`
}

type bangumiCacheEntry struct {
	items     []BangumiSearchItem
	expiresAt time.Time
}

// BangumiClient 封装 Bangumi 公开番剧搜索与分集元数据客户端（免 Key，带缓存与故障熔断）。
type BangumiClient struct {
	BaseURL    string
	HTTPClient *http.Client
	Timeout    time.Duration
	Now        func() time.Time

	mu               sync.Mutex
	searchCache      map[string]bangumiCacheEntry
	circuitOpenUntil time.Time
}

// NewBangumiClient 创建 Bangumi 客户端实例。
func NewBangumiClient(baseURL string, httpClient *http.Client) *BangumiClient {
	ep := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if ep == "" {
		ep = DefaultBangumiBaseURL
	}
	if httpClient == nil {
		httpClient = &http.Client{Timeout: bangumiDefaultTimeout}
	}
	return &BangumiClient{
		BaseURL:     ep,
		HTTPClient:  httpClient,
		Timeout:     bangumiDefaultTimeout,
		Now:         time.Now,
		searchCache: make(map[string]bangumiCacheEntry),
	}
}

func (b *BangumiClient) now() time.Time {
	if b.Now != nil {
		return b.Now()
	}
	return time.Now()
}

// SearchSubjects 搜索 Bangumi 动画条目（type=2），带 10 分钟缓存与 5 分钟熔断；异常返回空列表。
func (b *BangumiClient) SearchSubjects(ctx context.Context, query string, limit int) []BangumiSearchItem {
	kw := strings.TrimSpace(query)
	if kw == "" {
		return []BangumiSearchItem{}
	}
	if limit <= 0 {
		limit = 12
	}
	if limit > 20 {
		limit = 20
	}

	cacheKey := strings.ToLower(kw) + "::" + strconv.Itoa(limit)
	now := b.now()
	b.mu.Lock()
	if now.Before(b.circuitOpenUntil) {
		b.mu.Unlock()
		return []BangumiSearchItem{}
	}
	if entry, ok := b.searchCache[cacheKey]; ok && now.Before(entry.expiresAt) {
		out := make([]BangumiSearchItem, len(entry.items))
		copy(out, entry.items)
		b.mu.Unlock()
		return out
	}
	b.mu.Unlock()

	timeout := b.Timeout
	if timeout <= 0 {
		timeout = bangumiDefaultTimeout
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	body, err := json.Marshal(map[string]any{
		"keyword": kw,
		"filter":  map[string]any{"type": []int{2}},
	})
	if err != nil {
		return []BangumiSearchItem{}
	}

	reqURL := fmt.Sprintf("%s/v0/search/subjects?limit=%d", b.BaseURL, limit)
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, reqURL, bytes.NewReader(body))
	if err != nil {
		return []BangumiSearchItem{}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "mediary-scout/2.0 (https://github.com/pickarm/mediary-scout)")

	resp, err := b.HTTPClient.Do(req)
	if err != nil {
		b.tripCircuit()
		return []BangumiSearchItem{}
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if resp.StatusCode >= 500 || resp.StatusCode == 429 {
			b.tripCircuit()
		}
		return []BangumiSearchItem{}
	}

	raw, err := readLimitedBody(resp.Body, maxProviderResponseBytes)
	if err != nil {
		return []BangumiSearchItem{}
	}

	var envelope struct {
		Data []struct {
			ID     *float64 `json:"id"`
			Name   string   `json:"name"`
			NameCN string   `json:"name_cn"`
			Date   string   `json:"date"`
			Score  *float64 `json:"score"`
			Rating *struct {
				Score *float64 `json:"score"`
				Total *float64 `json:"total"`
			} `json:"rating"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return []BangumiSearchItem{}
	}

	items := make([]BangumiSearchItem, 0, len(envelope.Data))
	for _, entry := range envelope.Data {
		if entry.ID == nil || *entry.ID <= 0 {
			continue
		}
		id := int(*entry.ID)
		orig := strings.TrimSpace(entry.Name)
		cn := strings.TrimSpace(entry.NameCN)
		title := cn
		if title == "" {
			title = orig
		}
		if title == "" {
			continue
		}
		if orig == "" {
			orig = title
		}

		var rawScore *float64
		var rawVotes *int
		if entry.Rating != nil {
			rawScore = entry.Rating.Score
			if entry.Rating.Total != nil && *entry.Rating.Total >= 0 {
				v := int(*entry.Rating.Total)
				rawVotes = &v
			}
		}
		if rawScore == nil {
			rawScore = entry.Score
		}
		var rating *float64
		if rawScore != nil && *rawScore > 0 && (rawVotes == nil || *rawVotes > 0) {
			s := *rawScore
			rating = &s
		}

		items = append(items, BangumiSearchItem{
			ID:            id,
			Title:         title,
			OriginalTitle: orig,
			Year:          parseLeadingYear(entry.Date),
			Rating:        rating,
			RatingCount:   rawVotes,
			URL:           fmt.Sprintf("https://bgm.tv/subject/%d", id),
		})
	}

	b.mu.Lock()
	if len(b.searchCache) >= metaCacheMaxEntries {
		for k := range b.searchCache {
			delete(b.searchCache, k)
			break
		}
	}
	b.searchCache[cacheKey] = bangumiCacheEntry{
		items:     items,
		expiresAt: b.now().Add(metaCacheTTL),
	}
	b.mu.Unlock()
	return items
}

// GetEpisodes 获取 Bangumi 指定番剧的分集元数据；epType < 0 表示不限类型。
func (b *BangumiClient) GetEpisodes(ctx context.Context, subjectID int, epType int, limit int, offset int) []BangumiEpisode {
	if subjectID <= 0 {
		return []BangumiEpisode{}
	}
	if limit <= 0 {
		limit = 100
	}
	if limit > 200 {
		limit = 200
	}
	if offset < 0 {
		offset = 0
	}

	b.mu.Lock()
	open := b.now().Before(b.circuitOpenUntil)
	b.mu.Unlock()
	if open {
		return []BangumiEpisode{}
	}

	timeout := b.Timeout
	if timeout <= 0 {
		timeout = bangumiDefaultTimeout
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	q := url.Values{}
	q.Set("subject_id", strconv.Itoa(subjectID))
	q.Set("limit", strconv.Itoa(limit))
	q.Set("offset", strconv.Itoa(offset))
	if epType >= 0 {
		q.Set("type", strconv.Itoa(epType))
	}

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, b.BaseURL+"/v0/episodes?"+q.Encode(), nil)
	if err != nil {
		return []BangumiEpisode{}
	}
	req.Header.Set("User-Agent", "mediary-scout/2.0 (https://github.com/pickarm/mediary-scout)")

	resp, err := b.HTTPClient.Do(req)
	if err != nil {
		b.tripCircuit()
		return []BangumiEpisode{}
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if resp.StatusCode >= 500 || resp.StatusCode == 429 {
			b.tripCircuit()
		}
		return []BangumiEpisode{}
	}

	raw, err := readLimitedBody(resp.Body, maxProviderResponseBytes)
	if err != nil {
		return []BangumiEpisode{}
	}

	var envelope struct {
		Data []struct {
			ID       int     `json:"id"`
			Type     int     `json:"type"`
			Sort     float64 `json:"sort"`
			Ep       float64 `json:"ep"`
			Name     string  `json:"name"`
			NameCN   string  `json:"name_cn"`
			AirDate  string  `json:"airdate"`
			Duration string  `json:"duration"`
			Desc     string  `json:"desc"`
			Comment  int     `json:"comment"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return []BangumiEpisode{}
	}

	out := make([]BangumiEpisode, 0, len(envelope.Data))
	for _, ep := range envelope.Data {
		if ep.ID <= 0 {
			continue
		}
		out = append(out, BangumiEpisode{
			ID:           ep.ID,
			Type:         ep.Type,
			Sort:         ep.Sort,
			Ep:           ep.Ep,
			Name:         strings.TrimSpace(ep.Name),
			NameCN:       strings.TrimSpace(ep.NameCN),
			AirDate:      strings.TrimSpace(ep.AirDate),
			Duration:     strings.TrimSpace(ep.Duration),
			Description:  strings.TrimSpace(ep.Desc),
			CommentCount: ep.Comment,
		})
	}
	return out
}

func (b *BangumiClient) tripCircuit() {
	b.mu.Lock()
	b.circuitOpenUntil = b.now().Add(metaCircuitOpenDur)
	b.mu.Unlock()
}

// IMDbRatedTitle 表示 IMDb 批量评分查询返回的作品信息。
type IMDbRatedTitle struct {
	ID            string   `json:"id"`
	Title         string   `json:"title"`
	OriginalTitle string   `json:"originalTitle"`
	Year          *int     `json:"year,omitempty"`
	MediaType     string   `json:"mediaType"` // "movie" | "tv" | "unknown"
	Rating        *float64 `json:"rating,omitempty"`
	RatingCount   *int     `json:"ratingCount,omitempty"`
	URL           string   `json:"url"`
}

type imdbRatingCacheEntry struct {
	item      *IMDbRatedTitle
	expiresAt time.Time
}

type imdbSuggestCacheEntry struct {
	ids       []string
	expiresAt time.Time
}

// IMDbClient 封装 IMDb 免 Key 联想搜索与批量 GraphQL 评分客户端。
type IMDbClient struct {
	SuggestBaseURL string
	GraphQLURL     string
	HTTPClient     *http.Client
	SuggestTimeout time.Duration
	GraphQLTimeout time.Duration
	Now            func() time.Time

	mu               sync.Mutex
	ratingCache      map[string]imdbRatingCacheEntry
	suggestionCache  map[string]imdbSuggestCacheEntry
	circuitOpenUntil time.Time
}

// NewIMDbClient 创建 IMDb 客户端实例。
func NewIMDbClient(suggestBaseURL, graphQLURL string, httpClient *http.Client) *IMDbClient {
	sug := strings.TrimRight(strings.TrimSpace(suggestBaseURL), "/")
	if sug == "" {
		sug = DefaultIMDbSuggestBaseURL
	}
	gql := strings.TrimSpace(graphQLURL)
	if gql == "" {
		gql = DefaultIMDbGraphQLURL
	}
	if httpClient == nil {
		httpClient = &http.Client{Timeout: imdbGraphQLTimeout}
	}
	return &IMDbClient{
		SuggestBaseURL:  sug,
		GraphQLURL:      gql,
		HTTPClient:      httpClient,
		SuggestTimeout:  imdbSuggestTimeout,
		GraphQLTimeout:  imdbGraphQLTimeout,
		Now:             time.Now,
		ratingCache:     make(map[string]imdbRatingCacheEntry),
		suggestionCache: make(map[string]imdbSuggestCacheEntry),
	}
}

func (c *IMDbClient) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

func (c *IMDbClient) tripCircuit() {
	c.mu.Lock()
	c.circuitOpenUntil = c.now().Add(metaCircuitOpenDur)
	c.mu.Unlock()
}

// SearchIDs 使用 IMDb 免 Key 联想接口搜索候选 tt 编号（最多 8 个）。
func (c *IMDbClient) SearchIDs(ctx context.Context, term string) []string {
	key := strings.ToLower(strings.TrimSpace(term))
	if key == "" {
		return []string{}
	}
	now := c.now()
	c.mu.Lock()
	if now.Before(c.circuitOpenUntil) {
		c.mu.Unlock()
		return []string{}
	}
	if hit, ok := c.suggestionCache[key]; ok && now.Before(hit.expiresAt) {
		out := make([]string, len(hit.ids))
		copy(out, hit.ids)
		c.mu.Unlock()
		return out
	}
	c.mu.Unlock()

	timeout := c.SuggestTimeout
	if timeout <= 0 {
		timeout = imdbSuggestTimeout
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	reqURL := fmt.Sprintf("%s/%s.json", c.SuggestBaseURL, url.PathEscape(strings.TrimSpace(term)))
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, reqURL, nil)
	if err != nil {
		return []string{}
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; mediary-scout/2.0)")
	req.Header.Set("Accept", "application/json")

	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		c.tripCircuit()
		return []string{}
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if resp.StatusCode >= 500 || resp.StatusCode == 429 {
			c.tripCircuit()
		}
		return []string{}
	}
	raw, err := readLimitedBody(resp.Body, maxProviderResponseBytes)
	if err != nil {
		return []string{}
	}

	var parsed struct {
		D []struct {
			ID string `json:"id"`
		} `json:"d"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return []string{}
	}

	ids := make([]string, 0, 8)
	for _, item := range parsed.D {
		id := strings.ToLower(strings.TrimSpace(item.ID))
		if reIMDbID.MatchString(id) {
			ids = append(ids, id)
			if len(ids) >= 8 {
				break
			}
		}
	}

	c.mu.Lock()
	if len(c.suggestionCache) >= metaCacheMaxEntries {
		for k := range c.suggestionCache {
			delete(c.suggestionCache, k)
			break
		}
	}
	c.suggestionCache[key] = imdbSuggestCacheEntry{
		ids:       ids,
		expiresAt: c.now().Add(metaCacheTTL),
	}
	c.mu.Unlock()
	return ids
}

// FetchRatingsByIDs 通过单次 IMDb GraphQL 请求批量拉取最多 24 个 tt 编号的评分与基础信息。
func (c *IMDbClient) FetchRatingsByIDs(ctx context.Context, ids []string) []IMDbRatedTitle {
	seen := make(map[string]bool)
	unique := make([]string, 0, len(ids))
	for _, raw := range ids {
		id := strings.ToLower(strings.TrimSpace(raw))
		if !reIMDbID.MatchString(id) || seen[id] {
			continue
		}
		seen[id] = true
		unique = append(unique, id)
		if len(unique) >= 24 {
			break
		}
	}
	if len(unique) == 0 {
		return []IMDbRatedTitle{}
	}

	now := c.now()
	c.mu.Lock()
	if now.Before(c.circuitOpenUntil) {
		c.mu.Unlock()
		return []IMDbRatedTitle{}
	}
	results := make([]IMDbRatedTitle, 0, len(unique))
	missing := make([]string, 0, len(unique))
	for _, id := range unique {
		if hit, ok := c.ratingCache[id]; ok && now.Before(hit.expiresAt) {
			if hit.item != nil {
				results = append(results, *hit.item)
			}
		} else {
			missing = append(missing, id)
		}
	}
	c.mu.Unlock()

	if len(missing) == 0 {
		return results
	}

	timeout := c.GraphQLTimeout
	if timeout <= 0 {
		timeout = imdbGraphQLTimeout
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	payload, err := json.Marshal(map[string]any{
		"query":     imdbBatchRatingsQuery,
		"variables": map[string]any{"ids": missing},
	})
	if err != nil {
		return results
	}

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, c.GraphQLURL, bytes.NewReader(payload))
	if err != nil {
		return results
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; mediary-scout/2.0)")
	req.Header.Set("Accept", "application/graphql+json, application/json")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-imdb-client-name", "imdb-web-next-localized")

	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		c.tripCircuit()
		return results
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if resp.StatusCode >= 500 || resp.StatusCode == 429 {
			c.tripCircuit()
		}
		return results
	}

	raw, err := readLimitedBody(resp.Body, maxProviderResponseBytes)
	if err != nil {
		return results
	}

	var gqlResp struct {
		Errors []any `json:"errors"`
		Data   *struct {
			Titles []struct {
				ID        string `json:"id"`
				TitleText *struct {
					Text string `json:"text"`
				} `json:"titleText"`
				OriginalTitleText *struct {
					Text string `json:"text"`
				} `json:"originalTitleText"`
				ReleaseYear *struct {
					Year *int `json:"year"`
				} `json:"releaseYear"`
				TitleType *struct {
					ID string `json:"id"`
				} `json:"titleType"`
				RatingsSummary *struct {
					AggregateRating *float64 `json:"aggregateRating"`
					VoteCount       *float64 `json:"voteCount"`
				} `json:"ratingsSummary"`
			} `json:"titles"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &gqlResp); err != nil || len(gqlResp.Errors) > 0 || gqlResp.Data == nil {
		return results
	}

	found := make(map[string]bool)
	c.mu.Lock()
	for _, entry := range gqlResp.Data.Titles {
		id := strings.ToLower(strings.TrimSpace(entry.ID))
		if !reIMDbID.MatchString(id) {
			continue
		}
		title := ""
		if entry.TitleText != nil {
			title = strings.TrimSpace(entry.TitleText.Text)
		}
		orig := ""
		if entry.OriginalTitleText != nil {
			orig = strings.TrimSpace(entry.OriginalTitleText.Text)
		}
		if title == "" {
			title = orig
		}
		if orig == "" {
			orig = title
		}
		var year *int
		if entry.ReleaseYear != nil && entry.ReleaseYear.Year != nil {
			y := *entry.ReleaseYear.Year
			year = &y
		}
		mediaType := "unknown"
		if entry.TitleType != nil {
			if imdbMovieTypes[entry.TitleType.ID] {
				mediaType = "movie"
			} else if imdbTVTypes[entry.TitleType.ID] {
				mediaType = "tv"
			}
		}
		var rating *float64
		var count *int
		if entry.RatingsSummary != nil {
			if entry.RatingsSummary.VoteCount != nil && *entry.RatingsSummary.VoteCount >= 0 {
				v := int(*entry.RatingsSummary.VoteCount)
				count = &v
			}
			if entry.RatingsSummary.AggregateRating != nil && *entry.RatingsSummary.AggregateRating > 0 && (count == nil || *count > 0) {
				r := *entry.RatingsSummary.AggregateRating
				rating = &r
			}
		}

		item := IMDbRatedTitle{
			ID:            id,
			Title:         title,
			OriginalTitle: orig,
			Year:          year,
			MediaType:     mediaType,
			Rating:        rating,
			RatingCount:   count,
			URL:           fmt.Sprintf("https://www.imdb.com/title/%s/", id),
		}
		found[id] = true
		results = append(results, item)
		copyItem := item
		writeIMDbRatingCache(c.ratingCache, id, &copyItem, c.now().Add(metaCacheTTL))
	}
	for _, id := range missing {
		if !found[id] {
			writeIMDbRatingCache(c.ratingCache, id, nil, c.now().Add(metaCacheTTL))
		}
	}
	c.mu.Unlock()
	return results
}

func writeIMDbRatingCache(m map[string]imdbRatingCacheEntry, id string, item *IMDbRatedTitle, expiresAt time.Time) {
	if len(m) >= metaCacheMaxEntries {
		for k := range m {
			delete(m, k)
			break
		}
	}
	m[id] = imdbRatingCacheEntry{item: item, expiresAt: expiresAt}
}

// SearchRatingsByTerms 并发按多个关键词搜集候选 ID，再单次批量拉取 IMDb 评分。
func (c *IMDbClient) SearchRatingsByTerms(ctx context.Context, terms []string, maxTerms, maxIDs int) []IMDbRatedTitle {
	if maxTerms <= 0 {
		maxTerms = 5
	}
	if maxTerms > 8 {
		maxTerms = 8
	}
	if maxIDs <= 0 {
		maxIDs = 20
	}
	if maxIDs > 24 {
		maxIDs = 24
	}

	seenTerms := make(map[string]bool)
	uniqueTerms := make([]string, 0, maxTerms)
	for _, raw := range terms {
		t := strings.TrimSpace(raw)
		key := strings.ToLower(t)
		if t == "" || seenTerms[key] {
			continue
		}
		seenTerms[key] = true
		uniqueTerms = append(uniqueTerms, t)
		if len(uniqueTerms) >= maxTerms {
			break
		}
	}
	if len(uniqueTerms) == 0 {
		return []IMDbRatedTitle{}
	}

	buckets := make([][]string, len(uniqueTerms))
	var wg sync.WaitGroup
	for i, term := range uniqueTerms {
		wg.Add(1)
		go func(idx int, kw string) {
			defer wg.Done()
			buckets[idx] = c.SearchIDs(ctx, kw)
		}(i, term)
	}
	wg.Wait()

	idSet := make(map[string]bool)
	ids := make([]string, 0, maxIDs)
	for _, list := range buckets {
		for _, id := range list {
			if idSet[id] {
				continue
			}
			idSet[id] = true
			ids = append(ids, id)
			if len(ids) >= maxIDs {
				return c.FetchRatingsByIDs(ctx, ids)
			}
		}
	}
	if len(ids) == 0 {
		return []IMDbRatedTitle{}
	}
	return c.FetchRatingsByIDs(ctx, ids)
}

// MapTitleToIMDbID 按片名、年份与媒体类型映射最匹配的 IMDb 作品信息。
func (c *IMDbClient) MapTitleToIMDbID(ctx context.Context, title string, year int, mediaType string) (*IMDbRatedTitle, bool) {
	items := c.SearchRatingsByTerms(ctx, []string{title}, 1, 8)
	if len(items) == 0 {
		return nil, false
	}
	wantNorm := NormalizeTitleForContainment(title)
	wantType := strings.ToLower(strings.TrimSpace(mediaType))

	var best *IMDbRatedTitle
	bestScore := -1
	for i := range items {
		item := items[i]
		score := 0
		if wantType != "" && item.MediaType == wantType {
			score += 4
		}
		if year > 0 && item.Year != nil {
			diff := *item.Year - year
			if diff < 0 {
				diff = -diff
			}
			if diff == 0 {
				score += 5
			} else if diff == 1 {
				score += 2
			}
		}
		tNorm := NormalizeTitleForContainment(item.Title)
		oNorm := NormalizeTitleForContainment(item.OriginalTitle)
		if wantNorm != "" && (tNorm == wantNorm || oNorm == wantNorm) {
			score += 6
		} else if wantNorm != "" && (strings.Contains(tNorm, wantNorm) || strings.Contains(oNorm, wantNorm)) {
			score += 2
		}
		if score > bestScore {
			bestScore = score
			cp := item
			best = &cp
		}
	}
	if best == nil || bestScore <= 0 {
		return nil, false
	}
	return best, true
}

func parseLeadingYear(raw string) *int {
	m := reYearLead.FindStringSubmatch(strings.TrimSpace(raw))
	if len(m) != 2 {
		return nil
	}
	y, err := strconv.Atoi(m[1])
	if err != nil {
		return nil
	}
	return &y
}
