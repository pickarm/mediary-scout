package strm

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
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
	fanartAPIBase  = "https://webservice.fanart.tv/v3"
	omdbAPIURL     = "https://www.omdbapi.com/"
	doubanAPIBase  = "https://frodo.douban.com/api/v2"
	doubanAPIKey   = "0dad551ec0f84ed02907ff5c42e8ec70"
	doubanSecret   = "bf7dddc7c9cfe6f7"
	xmlHeaderLine  = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
	maxArtworkSize = 25 * 1024 * 1024
)

var (
	// ErrNotRenamedBeforeScrape 先重命名后刮削硬门禁拦截错误。
	ErrNotRenamedBeforeScrape = errors.New("未按模板整理重命名，已拒绝刮削（请先完成重命名整理）")

	reIMDBID         = regexp.MustCompile(`(?i)^tt\d+$`)
	reMovieTemplate  = regexp.MustCompile(`^.+ \(\d{4}\)$`)
	reTVEpTemplate   = regexp.MustCompile(`(?i)S\d{2}E\d{2}`)
	reUnorganizedTag = regexp.MustCompile(`(?i)(?:^|[\s._\-\[])(?:raw|unrenamed|temp|tmp|未整理|待整理)(?:$|[\s._\-\]])`)
	reXMLComment     = regexp.MustCompile(`<!--[\s\S]*?-->`)
	reCreatedComment = regexp.MustCompile(`(?i)^<!--\s*created on [^\n]*?-->\s*`)
	reLockdataTrue   = regexp.MustCompile(`(?i)<lockdata>\s*true\s*</lockdata>`)
	reSetBlock       = regexp.MustCompile(`(?i)<set(\s[^>]*)?>([\s\S]*?)</set>`)
	reSetName        = regexp.MustCompile(`(?i)<name>([\s\S]*?)</name>`)
	reSetOverview    = regexp.MustCompile(`(?i)<overview>([\s\S]*?)</overview>`)
	reFinishedStatus = regexp.MustCompile(`(?i)^(?:ended|canceled|cancelled|已完结|完结)$`)
	reISODate        = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	reJPEGExt        = regexp.MustCompile(`(?i)\.jpeg($|[?#])`)
)

// RenameGateInput 先重命名后刮削硬门禁校验参数。
type RenameGateInput struct {
	MediaType     string
	FilePath      string
	Renamed       bool
	OrganizedFlag bool
}

// RequireRenamedBeforeScrape 强制执行「先重命名后刮削」硬门禁，未完成模板整理一律拦截。
func RequireRenamedBeforeScrape(in RenameGateInput) error {
	if !in.Renamed && !in.OrganizedFlag {
		return ErrNotRenamedBeforeScrape
	}
	base := strings.TrimSuffix(filepath.Base(strings.TrimSpace(in.FilePath)), filepath.Ext(in.FilePath))
	if base == "" {
		return fmt.Errorf("%w：文件路径为空", ErrNotRenamedBeforeScrape)
	}
	if reUnorganizedTag.MatchString(base) {
		return fmt.Errorf("%w：文件名仍含未整理标记（%s）", ErrNotRenamedBeforeScrape, base)
	}
	mt := strings.ToLower(strings.TrimSpace(in.MediaType))
	if mt == "movie" && !reMovieTemplate.MatchString(base) {
		return fmt.Errorf("%w：电影文件名不符合「片名 (年份)」模板（%s）", ErrNotRenamedBeforeScrape, base)
	}
	if (mt == "tv" || mt == "anime") && !reTVEpTemplate.MatchString(base) {
		return fmt.Errorf("%w：剧集文件名缺少标准季集号 SxxEyy（%s）", ErrNotRenamedBeforeScrape, base)
	}
	return nil
}

// ScraperRating 单个评分源记录。
type ScraperRating struct {
	Source    string
	Value     float64
	Max       int
	Votes     int
	IsDefault bool
}

// ScraperActor 演职员信息。
type ScraperActor struct {
	ID         int
	Name       string
	Role       string
	Order      int
	ThumbURL   string
	ProfileURL string
}

// ScraperCrew 导演/编剧信息。
type ScraperCrew struct {
	ID   int
	Name string
}

// ScraperCollection 电影合集信息。
type ScraperCollection struct {
	ID       int
	Name     string
	Overview string
}

// FanartImages Fanart.tv 优选图片地址。
type FanartImages struct {
	PosterURL     string
	FanartURL     string
	ClearlogoURL  string
	ThumbURL      string
	BannerURL     string
	SeasonPosters map[int]string
}

// OMDBRatings OMDb 补全评分。
type OMDBRatings struct {
	IMDBID         string
	IMDBRating     float64
	IMDBVotes      int
	RottenTomatoes int // 0..100，-1 表示缺失
	Metacritic     int // 0..100，-1 表示缺失
}

// DoubanDetail 豆瓣详情补全数据。
type DoubanDetail struct {
	ID        string
	MediaType string
	Title     string
	Year      int
	Rating    float64
	Votes     int
	Intro     string
	Tags      []string
	IMDBID    string
	URL       string
}

// AggregatedMetadata 汇总 TMDB + Fanart + OMDb + 豆瓣后的媒体元数据。
type AggregatedMetadata struct {
	MediaType      string
	Title          string
	OriginalTitle  string
	SortTitle      string
	Plot           string
	Outline        string
	Tagline        string
	RuntimeMinutes int
	MPAA           string
	Premiered      string
	EndDate        string
	Status         string
	Year           int
	Studios        []string
	Countries      []string
	Genres         []string
	Tags           []string
	Ratings        []ScraperRating
	CriticRating   int // -1 表示无烂番茄评分
	TMDBID         int
	TVDBID         int
	IMDBID         string
	DoubanID       string
	Collection     *ScraperCollection
	Actors         []ScraperActor
	Writers        []ScraperCrew
	Directors      []ScraperCrew
	Artwork        FanartImages
}

// EpisodeMetadata 单集 NFO 生成元数据（严禁混入整剧 TMDB ID）。
type EpisodeMetadata struct {
	Title          string
	SeasonNumber   int
	EpisodeNumber  int
	EpisodeEnd     int // > EpisodeNumber 时输出 <episodenumberend>
	Aired          string
	RuntimeMinutes int
	Rating         float64
	Votes          int
	Plot           string
	Outline        string
	EpisodeTMDBID  int
	GuestStars     []ScraperActor
	Writers        []ScraperCrew
	Directors      []ScraperCrew
}

// SeasonMetadata 季 NFO 生成元数据。
type SeasonMetadata struct {
	SeasonNumber int
	Name         string
	Overview     string
	AirDate      string
	TMDBID       int
}

// GetSeasonPosterFilename 返回 Emby 标准季海报文件名（0 季为特别篇）。
func GetSeasonPosterFilename(season int) string {
	if season <= 0 {
		return "season-specials-poster.jpg"
	}
	return fmt.Sprintf("season%02d-poster.jpg", season)
}

// FanartClient Fanart.tv v3 客户端（严格防串剧铁律）。
type FanartClient struct {
	BaseURL    string
	HTTPClient *http.Client
	Timeout    time.Duration
}

// BuildFanartURL 按防串剧铁律构造 Fanart 请求地址：剧集缺 tvdbId 时必须带 ?source=tmdb。
func (f *FanartClient) BuildFanartURL(mediaType string, tmdbID, tvdbID int, apiKey string) string {
	key := strings.TrimSpace(apiKey)
	if key == "" {
		return ""
	}
	base := strings.TrimRight(f.BaseURL, "/")
	if base == "" {
		base = fanartAPIBase
	}
	qs := url.Values{}
	qs.Set("api_key", key)
	if strings.ToLower(mediaType) == "movie" {
		if tmdbID <= 0 {
			return ""
		}
		return fmt.Sprintf("%s/movies/%d?%s", base, tmdbID, qs.Encode())
	}
	if tvdbID > 0 {
		return fmt.Sprintf("%s/tv/%d?%s", base, tvdbID, qs.Encode())
	}
	if tmdbID > 0 {
		qs.Set("source", "tmdb")
		return fmt.Sprintf("%s/tv/%d?%s", base, tmdbID, qs.Encode())
	}
	return ""
}

type fanartRawItem struct {
	URL    string `json:"url"`
	Lang   string `json:"lang"`
	Likes  any    `json:"likes"`
	Season any    `json:"season"`
}

func fanartLangRank(lang string) int {
	switch strings.ToLower(strings.TrimSpace(lang)) {
	case "zh", "zh-cn", "zh-tw", "cn":
		return 0
	case "en":
		return 1
	default:
		return 2
	}
}

func parseLikes(v any) int {
	switch t := v.(type) {
	case float64:
		return int(t)
	case string:
		n, _ := strconv.Atoi(strings.TrimSpace(t))
		return n
	default:
		return 0
	}
}

func pickBestFanart(lists ...[]fanartRawItem) string {
	for _, list := range lists {
		if len(list) == 0 {
			continue
		}
		sorted := append([]fanartRawItem(nil), list...)
		sort.Slice(sorted, func(i, j int) bool {
			ri, rj := fanartLangRank(sorted[i].Lang), fanartLangRank(sorted[j].Lang)
			if ri != rj {
				return ri < rj
			}
			return parseLikes(sorted[i].Likes) > parseLikes(sorted[j].Likes)
		})
		for _, it := range sorted {
			u := strings.TrimSpace(it.URL)
			if isHTTPURL(u) {
				return reJPEGExt.ReplaceAllString(u, ".jpg$1")
			}
		}
	}
	return ""
}

// FetchImages 拉取 Fanart 优选 6 图 URL；异常静默返回 nil 不阻断主流程。
func (f *FanartClient) FetchImages(ctx context.Context, mediaType string, tmdbID, tvdbID int, apiKey string) *FanartImages {
	target := f.BuildFanartURL(mediaType, tmdbID, tvdbID, apiKey)
	if target == "" {
		return nil
	}
	client := f.httpClient()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil
	}
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		if resp != nil {
			_ = resp.Body.Close()
		}
		return nil
	}
	defer resp.Body.Close()
	var raw map[string][]fanartRawItem
	if json.NewDecoder(io.LimitReader(resp.Body, 4*1024*1024)).Decode(&raw) != nil {
		return nil
	}
	out := &FanartImages{SeasonPosters: make(map[int]string)}
	if strings.ToLower(mediaType) == "movie" {
		out.PosterURL = pickBestFanart(raw["movieposter"])
		out.FanartURL = pickBestFanart(raw["moviebackground"])
		out.ClearlogoURL = pickBestFanart(raw["hdmovielogo"], raw["movielogo"])
		out.ThumbURL = pickBestFanart(raw["moviethumb"])
		out.BannerURL = pickBestFanart(raw["moviebanner"])
		return out
	}
	out.PosterURL = pickBestFanart(raw["tvposter"])
	out.FanartURL = pickBestFanart(raw["showbackground"])
	out.ClearlogoURL = pickBestFanart(raw["hdtvlogo"], raw["clearlogo"])
	out.ThumbURL = pickBestFanart(raw["tvthumb"])
	out.BannerURL = pickBestFanart(raw["tvbanner"])
	grouped := make(map[int][]fanartRawItem)
	for _, it := range raw["seasonposter"] {
		sStr := strings.TrimSpace(fmt.Sprint(it.Season))
		sn, err := strconv.Atoi(sStr)
		if err == nil && sn >= 0 {
			grouped[sn] = append(grouped[sn], it)
		}
	}
	for sn, bucket := range grouped {
		if u := pickBestFanart(bucket); u != "" {
			out.SeasonPosters[sn] = u
		}
	}
	return out
}

func (f *FanartClient) httpClient() *http.Client {
	if f.HTTPClient != nil {
		return f.HTTPClient
	}
	to := f.Timeout
	if to <= 0 {
		to = 5 * time.Second
	}
	return &http.Client{Timeout: to}
}

// OMDBClient OMDb 评分补全客户端，支持按 API Key 哈希隔离 401 熔断。
type OMDBClient struct {
	BaseURL    string
	HTTPClient *http.Client
	Timeout    time.Duration
	Now        func() time.Time

	mu           sync.Mutex
	keyCircuitAt map[string]time.Time
}

func hashKey(k string) string {
	sum := sha256.Sum256([]byte(k))
	return hex.EncodeToString(sum[:8])
}

// IsKeyCircuitOpen 检查指定 API Key 是否处于 401 隔离熔断状态。
func (o *OMDBClient) IsKeyCircuitOpen(apiKey string) bool {
	if apiKey == "" {
		return false
	}
	nowFn := o.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	until, ok := o.keyCircuitAt[hashKey(apiKey)]
	if !ok {
		return false
	}
	if !nowFn().Before(until) {
		delete(o.keyCircuitAt, hashKey(apiKey))
		return false
	}
	return true
}

// FetchRatings 查询 OMDb 获取烂番茄、Metacritic 与 IMDb 评分。
func (o *OMDBClient) FetchRatings(ctx context.Context, imdbID, apiKey string) *OMDBRatings {
	id := strings.ToLower(strings.TrimSpace(imdbID))
	key := strings.TrimSpace(apiKey)
	if !reIMDBID.MatchString(id) || key == "" || o.IsKeyCircuitOpen(key) {
		return nil
	}
	base := o.BaseURL
	if base == "" {
		base = omdbAPIURL
	}
	client := o.HTTPClient
	if client == nil {
		to := o.Timeout
		if to <= 0 {
			to = 4 * time.Second
		}
		client = &http.Client{Timeout: to}
	}
	qs := url.Values{"i": {id}, "apikey": {key}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"?"+qs.Encode(), nil)
	if err != nil {
		return nil
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized {
		nowFn := o.Now
		if nowFn == nil {
			nowFn = time.Now
		}
		o.mu.Lock()
		if o.keyCircuitAt == nil {
			o.keyCircuitAt = make(map[string]time.Time)
		}
		o.keyCircuitAt[hashKey(key)] = nowFn().Add(5 * time.Minute)
		o.mu.Unlock()
		return nil
	}
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	var raw struct {
		Response   string `json:"Response"`
		IMDBID     string `json:"imdbID"`
		IMDBRating string `json:"imdbRating"`
		IMDBVotes  string `json:"imdbVotes"`
		Metascore  string `json:"Metascore"`
		Ratings    []struct {
			Source string `json:"Source"`
			Value  string `json:"Value"`
		} `json:"Ratings"`
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 1024*1024)).Decode(&raw) != nil {
		return nil
	}
	if strings.EqualFold(raw.Response, "false") {
		return nil
	}
	out := &OMDBRatings{IMDBID: id, RottenTomatoes: -1, Metacritic: -1}
	for _, r := range raw.Ratings {
		src := strings.ToLower(strings.TrimSpace(r.Source))
		if src == "rotten tomatoes" {
			if n, err := strconv.Atoi(strings.TrimSuffix(strings.TrimSpace(r.Value), "%")); err == nil && n >= 0 && n <= 100 {
				out.RottenTomatoes = n
			}
		} else if src == "metacritic" {
			parts := strings.Split(strings.TrimSpace(r.Value), "/")
			if n, err := strconv.Atoi(strings.TrimSpace(parts[0])); err == nil && n >= 0 && n <= 100 {
				out.Metacritic = n
			}
		}
	}
	if out.Metacritic < 0 {
		if n, err := strconv.Atoi(strings.TrimSpace(raw.Metascore)); err == nil && n >= 0 && n <= 100 {
			out.Metacritic = n
		}
	}
	if v, err := strconv.ParseFloat(strings.TrimSpace(raw.IMDBRating), 64); err == nil && v > 0 && v <= 10 {
		out.IMDBRating = v
	}
	if n, err := strconv.Atoi(strings.ReplaceAll(strings.TrimSpace(raw.IMDBVotes), ",", "")); err == nil && n >= 0 {
		out.IMDBVotes = n
	}
	if out.RottenTomatoes < 0 && out.Metacritic < 0 && out.IMDBRating <= 0 {
		return nil
	}
	return out
}

// DoubanDetailClient 豆瓣 Frodo 详情补全客户端（含 403/418/429 风控 5 分钟熔断）。
type DoubanDetailClient struct {
	BaseURL    string
	HTTPClient *http.Client
	Timeout    time.Duration
	Now        func() time.Time

	mu          sync.Mutex
	circuitOpen time.Time
}

// BuildSignedDoubanURL 按 Frodo 算法构造 HMAC-SHA1 签名 URL。
func (d *DoubanDetailClient) BuildSignedDoubanURL(apiPath string, params map[string]string, now time.Time) string {
	base := strings.TrimRight(d.BaseURL, "/")
	if base == "" {
		base = doubanAPIBase
	}
	if !strings.HasPrefix(apiPath, "/") {
		apiPath = "/" + apiPath
	}
	ts := now.UTC().Format("20060102")
	rawSign := "GET&" + url.QueryEscape("/api/v2"+apiPath) + "&" + ts
	mac := hmac.New(sha1.New, []byte(doubanSecret))
	_, _ = mac.Write([]byte(rawSign))
	sig := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	qs := url.Values{}
	for k, v := range params {
		qs.Set(k, v)
	}
	qs.Set("os_rom", "android")
	qs.Set("apiKey", doubanAPIKey)
	qs.Set("_ts", ts)
	qs.Set("_sig", sig)
	return base + apiPath + "?" + qs.Encode()
}

// FetchDetail 按豆瓣 ID、IMDb ID 或片名拉取豆瓣评分、中文长简介与标签。
func (d *DoubanDetailClient) FetchDetail(ctx context.Context, mediaType, doubanID, imdbID, title string, year int) *DoubanDetail {
	nowFn := d.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	d.mu.Lock()
	if nowFn().Before(d.circuitOpen) {
		d.mu.Unlock()
		return nil
	}
	d.mu.Unlock()

	doubanType := strings.ToLower(strings.TrimSpace(mediaType))
	if doubanType == "anime" {
		doubanType = "tv"
	}
	if doubanType != "movie" && doubanType != "tv" {
		doubanType = "movie"
	}

	targetID := strings.TrimSpace(doubanID)
	if targetID == "" {
		query := strings.TrimSpace(imdbID)
		if !reIMDBID.MatchString(query) {
			query = strings.TrimSpace(title)
			if query != "" && year > 0 {
				query = fmt.Sprintf("%s %d", query, year)
			}
		}
		if query == "" {
			return nil
		}
		rawSearch := d.getJSON(ctx, "/search/movie", map[string]string{"q": query, "start": "0", "count": "10"})
		if rawSearch == nil {
			return nil
		}
		var sr struct {
			Items []struct {
				Target struct {
					ID    any    `json:"id"`
					Type  string `json:"type"`
					Title string `json:"title"`
				} `json:"target"`
			} `json:"items"`
		}
		if json.Unmarshal(rawSearch, &sr) != nil {
			return nil
		}
		for _, it := range sr.Items {
			if strings.EqualFold(it.Target.Type, doubanType) {
				targetID = strings.TrimSpace(fmt.Sprint(it.Target.ID))
				break
			}
		}
	}
	if targetID == "" {
		return nil
	}
	rawDetail := d.getJSON(ctx, "/"+doubanType+"/"+url.PathEscape(targetID), nil)
	if rawDetail == nil {
		return nil
	}
	var dt struct {
		ID     any    `json:"id"`
		Title  string `json:"title"`
		Year   any    `json:"year"`
		Intro  string `json:"intro"`
		IMDB   string `json:"imdb"`
		URL    string `json:"url"`
		Rating struct {
			Value float64 `json:"value"`
			Count int     `json:"count"`
		} `json:"rating"`
		Tags []any `json:"tags"`
	}
	if json.Unmarshal(rawDetail, &dt) != nil {
		return nil
	}
	yr, _ := strconv.Atoi(strings.TrimSpace(fmt.Sprint(dt.Year)))
	var tags []string
	for _, t := range dt.Tags {
		switch tv := t.(type) {
		case string:
			if s := strings.TrimSpace(tv); s != "" {
				tags = append(tags, s)
			}
		case map[string]any:
			if s, ok := tv["name"].(string); ok && strings.TrimSpace(s) != "" {
				tags = append(tags, strings.TrimSpace(s))
			}
		}
	}
	return &DoubanDetail{
		ID:        strings.TrimSpace(fmt.Sprint(dt.ID)),
		MediaType: mediaType,
		Title:     strings.TrimSpace(dt.Title),
		Year:      yr,
		Rating:    dt.Rating.Value,
		Votes:     dt.Rating.Count,
		Intro:     strings.TrimSpace(dt.Intro),
		Tags:      tags,
		IMDBID:    strings.ToLower(strings.TrimSpace(dt.IMDB)),
		URL:       dt.URL,
	}
}

func (d *DoubanDetailClient) getJSON(ctx context.Context, apiPath string, params map[string]string) []byte {
	nowFn := d.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	target := d.BuildSignedDoubanURL(apiPath, params, nowFn())
	client := d.HTTPClient
	if client == nil {
		to := d.Timeout
		if to <= 0 {
			to = 4 * time.Second
		}
		client = &http.Client{Timeout: to}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil
	}
	req.Header.Set("User-Agent", "api-client/1 com.douban.frodo/7.22.0.beta9(231) Android/23")
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode == 403 || resp.StatusCode == 418 || resp.StatusCode == 429 {
		d.mu.Lock()
		d.circuitOpen = nowFn().Add(5 * time.Minute)
		d.mu.Unlock()
		return nil
	}
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	if err != nil {
		return nil
	}
	return b
}

// AggregateMetadata 合并 TMDB 基础元数据与 Fanart / OMDb / 豆瓣多源补全结果。
func AggregateMetadata(base AggregatedMetadata, fanart *FanartImages, omdb *OMDBRatings, douban *DoubanDetail) AggregatedMetadata {
	out := base
	if out.CriticRating == 0 && omdb == nil {
		out.CriticRating = -1
	}
	if fanart != nil {
		if fanart.PosterURL != "" {
			out.Artwork.PosterURL = fanart.PosterURL
		}
		if fanart.FanartURL != "" {
			out.Artwork.FanartURL = fanart.FanartURL
		}
		if fanart.ClearlogoURL != "" {
			out.Artwork.ClearlogoURL = fanart.ClearlogoURL
		}
		if fanart.ThumbURL != "" {
			out.Artwork.ThumbURL = fanart.ThumbURL
		}
		if fanart.BannerURL != "" {
			out.Artwork.BannerURL = fanart.BannerURL
		}
		if len(fanart.SeasonPosters) > 0 {
			if out.Artwork.SeasonPosters == nil {
				out.Artwork.SeasonPosters = make(map[int]string)
			}
			for sn, u := range fanart.SeasonPosters {
				out.Artwork.SeasonPosters[sn] = u
			}
		}
	}
	if omdb != nil {
		if omdb.RottenTomatoes >= 0 {
			out.CriticRating = omdb.RottenTomatoes
			out.Ratings = append(out.Ratings, ScraperRating{Source: "rottentomatoes", Value: float64(omdb.RottenTomatoes), Max: 100})
		}
		if omdb.Metacritic >= 0 {
			out.Ratings = append(out.Ratings, ScraperRating{Source: "metacritic", Value: float64(omdb.Metacritic), Max: 100})
		}
		if omdb.IMDBRating > 0 {
			out.Ratings = append(out.Ratings, ScraperRating{Source: "imdb", Value: omdb.IMDBRating, Max: 10, Votes: omdb.IMDBVotes})
		}
	}
	if douban != nil {
		if douban.ID != "" && out.DoubanID == "" {
			out.DoubanID = douban.ID
		}
		if douban.Intro != "" && strings.TrimSpace(out.Plot) == "" {
			out.Plot = douban.Intro
		}
		if douban.Rating > 0 {
			out.Ratings = append(out.Ratings, ScraperRating{Source: "douban", Value: douban.Rating, Max: 10, Votes: douban.Votes})
		}
		out.Tags = appendUniqueTags(out.Tags, douban.Tags)
	}
	return out
}

func appendUniqueTags(dst, src []string) []string {
	seen := make(map[string]struct{}, len(dst))
	for _, s := range dst {
		seen[strings.ToLower(s)] = struct{}{}
	}
	for _, s := range src {
		k := strings.ToLower(strings.TrimSpace(s))
		if k == "" {
			continue
		}
		if _, ok := seen[k]; !ok {
			seen[k] = struct{}{}
			dst = append(dst, strings.TrimSpace(s))
		}
	}
	return dst
}

func escapeXML(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r == 0x09 || r == 0x0A || r == 0x0D || (r >= 0x20 && r != 0xFFFE && r != 0xFFFF) {
			switch r {
			case '&':
				b.WriteString("&amp;")
			case '<':
				b.WriteString("&lt;")
			case '>':
				b.WriteString("&gt;")
			case '"':
				b.WriteString("&quot;")
			case '\'':
				b.WriteString("&apos;")
			default:
				b.WriteRune(r)
			}
		}
	}
	return b.String()
}

func buildOutline(plot, manual string) string {
	if m := strings.TrimSpace(manual); m != "" {
		return m
	}
	text := strings.Join(strings.Fields(plot), " ")
	runes := []rune(text)
	if len(runes) <= 20 {
		return text
	}
	limit := 240
	if len(runes) < limit {
		limit = len(runes)
	}
	for i := 19; i < limit; i++ {
		if runes[i] == '。' || runes[i] == '！' || runes[i] == '？' {
			return string(runes[:i+1])
		}
	}
	if len(runes) <= 240 {
		return text
	}
	return string(runes[:240]) + "…"
}

func writeTag(b *strings.Builder, tag, val string) {
	v := strings.TrimSpace(val)
	if v == "" {
		return
	}
	fmt.Fprintf(b, "  <%s>%s</%s>\n", tag, escapeXML(v), tag)
}

func writeRatings(b *strings.Builder, ratings []ScraperRating, critic int) {
	seen := make(map[string]struct{})
	var valid []ScraperRating
	for _, r := range ratings {
		src := strings.ToLower(strings.TrimSpace(r.Source))
		if src == "tmdb" {
			src = "themoviedb"
		}
		if r.Max <= 0 {
			continue
		}
		if r.Max >= 100 && (r.Value < 0 || r.Value > float64(r.Max)) {
			continue
		}
		if r.Max < 100 && (r.Value <= 0 || r.Value > float64(r.Max)) {
			continue
		}
		if _, ok := seen[src]; ok {
			continue
		}
		seen[src] = struct{}{}
		r.Source = src
		valid = append(valid, r)
	}
	if len(valid) > 0 {
		defIdx := 0
		for i, r := range valid {
			if r.IsDefault {
				defIdx = i
				break
			}
		}
		b.WriteString("  <ratings>\n")
		for i, r := range valid {
			def := "false"
			if i == defIdx {
				def = "true"
			}
			fmt.Fprintf(b, "    <rating name=\"%s\" max=\"%d\" default=\"%s\">\n", escapeXML(r.Source), r.Max, def)
			fmt.Fprintf(b, "      <value>%.1f</value>\n", r.Value)
			if r.Votes > 0 {
				fmt.Fprintf(b, "      <votes>%d</votes>\n", r.Votes)
			}
			b.WriteString("    </rating>\n")
		}
		b.WriteString("  </ratings>\n")
		p := valid[defIdx]
		ten := p.Value
		if p.Max != 10 {
			ten = (p.Value / float64(p.Max)) * 10
		}
		fmt.Fprintf(b, "  <rating>%.1f</rating>\n", ten)
	}
	if critic >= 0 && critic <= 100 {
		fmt.Fprintf(b, "  <criticrating>%d</criticrating>\n", critic)
	}
}

// writePeople 严格遵守 TMM Issue #2780：<actor> 块必须排在 <credits> 与 <director> 之前。
func writePeople(b *strings.Builder, actors []ScraperActor, writers, directors []ScraperCrew) {
	for _, a := range actors {
		if strings.TrimSpace(a.Name) == "" {
			continue
		}
		b.WriteString("  <actor>\n")
		fmt.Fprintf(b, "    <name>%s</name>\n", escapeXML(strings.TrimSpace(a.Name)))
		b.WriteString("    <type>Actor</type>\n")
		if r := strings.TrimSpace(a.Role); r != "" {
			fmt.Fprintf(b, "    <role>%s</role>\n", escapeXML(r))
		}
		fmt.Fprintf(b, "    <order>%d</order>\n", a.Order)
		if a.ThumbURL != "" {
			fmt.Fprintf(b, "    <thumb>%s</thumb>\n", escapeXML(a.ThumbURL))
		}
		if a.ID > 0 {
			fmt.Fprintf(b, "    <tmdbid>%d</tmdbid>\n", a.ID)
		}
		b.WriteString("  </actor>\n")
	}
	for _, w := range writers {
		if strings.TrimSpace(w.Name) == "" {
			continue
		}
		attr := ""
		if w.ID > 0 {
			attr = fmt.Sprintf(` tmdbid="%d"`, w.ID)
		}
		fmt.Fprintf(b, "  <credits%s>%s</credits>\n", attr, escapeXML(strings.TrimSpace(w.Name)))
	}
	for _, d := range directors {
		if strings.TrimSpace(d.Name) == "" {
			continue
		}
		attr := ""
		if d.ID > 0 {
			attr = fmt.Sprintf(` tmdbid="%d"`, d.ID)
		}
		fmt.Fprintf(b, "  <director%s>%s</director>\n", attr, escapeXML(strings.TrimSpace(d.Name)))
	}
}

func extractCustomSets(existingXML string) []ScraperCollection {
	if !strings.Contains(existingXML, "<set") {
		return nil
	}
	active := reXMLComment.ReplaceAllString(existingXML, "")
	var out []ScraperCollection
	for _, m := range reSetBlock.FindAllStringSubmatch(active, -1) {
		if strings.Contains(strings.ToLower(m[1]), "tmdbcolid=") {
			continue
		}
		nm := reSetName.FindStringSubmatch(m[2])
		if len(nm) != 2 || strings.TrimSpace(nm[1]) == "" {
			continue
		}
		ov := ""
		if om := reSetOverview.FindStringSubmatch(m[2]); len(om) == 2 {
			ov = strings.TrimSpace(om[1])
		}
		out = append(out, ScraperCollection{Name: strings.TrimSpace(nm[1]), Overview: ov})
	}
	return out
}

func writeHeader(b *strings.Builder, rootTag string, now time.Time) {
	b.WriteString(xmlHeaderLine + "\n")
	fmt.Fprintf(b, "<!-- created on %s - 巡影 TMM 刮削引擎 -->\n", now.UTC().Format("2006-01-02 15:04:05"))
	fmt.Fprintf(b, "<%s>\n", rootTag)
}

func writeExternalIDs(b *strings.Builder, m AggregatedMetadata) {
	hasIMDB := reIMDBID.MatchString(m.IMDBID)
	if hasIMDB {
		fmt.Fprintf(b, "  <uniqueid type=\"imdb\" default=\"true\">%s</uniqueid>\n", escapeXML(m.IMDBID))
		fmt.Fprintf(b, "  <uniqueid type=\"tmdb\" default=\"false\">%d</uniqueid>\n", m.TMDBID)
	} else if m.TMDBID > 0 {
		fmt.Fprintf(b, "  <uniqueid type=\"tmdb\" default=\"true\">%d</uniqueid>\n", m.TMDBID)
	}
	if m.TVDBID > 0 {
		fmt.Fprintf(b, "  <uniqueid type=\"tvdb\" default=\"false\">%d</uniqueid>\n", m.TVDBID)
	}
	if m.DoubanID != "" {
		fmt.Fprintf(b, "  <uniqueid type=\"douban\" default=\"false\">%s</uniqueid>\n", escapeXML(m.DoubanID))
	}
	if m.TMDBID > 0 {
		fmt.Fprintf(b, "  <tmdbid>%d</tmdbid>\n", m.TMDBID)
	}
	if hasIMDB {
		fmt.Fprintf(b, "  <imdbid>%s</imdbid>\n", escapeXML(m.IMDBID))
	}
	if m.TVDBID > 0 {
		fmt.Fprintf(b, "  <tvdbid>%d</tvdbid>\n", m.TVDBID)
	}
}

// BuildMovieNFO 构建 Emby 标准电影 `.nfo` XML。
func BuildMovieNFO(m AggregatedMetadata, existingXML string, now time.Time) string {
	var b strings.Builder
	writeHeader(&b, "movie", now)
	writeTag(&b, "title", m.Title)
	writeTag(&b, "originaltitle", m.OriginalTitle)
	sortTitle := m.SortTitle
	if sortTitle == "" {
		sortTitle = m.Title
	}
	writeTag(&b, "sorttitle", sortTitle)
	writeRatings(&b, m.Ratings, m.CriticRating)
	writeTag(&b, "plot", m.Plot)
	writeTag(&b, "outline", buildOutline(m.Plot, m.Outline))
	writeTag(&b, "tagline", m.Tagline)
	if m.RuntimeMinutes > 0 {
		writeTag(&b, "runtime", strconv.Itoa(m.RuntimeMinutes))
	}
	writeTag(&b, "mpaa", m.MPAA)
	writeTag(&b, "premiered", m.Premiered)
	writeTag(&b, "releasedate", m.Premiered)
	if m.Year > 0 {
		writeTag(&b, "year", strconv.Itoa(m.Year))
	}
	for _, s := range m.Studios {
		writeTag(&b, "studio", s)
	}
	for _, c := range m.Countries {
		writeTag(&b, "country", c)
	}
	for _, g := range m.Genres {
		writeTag(&b, "genre", g)
	}
	for _, t := range m.Tags {
		writeTag(&b, "tag", t)
	}
	emitted := make(map[string]struct{})
	if m.Collection != nil && strings.TrimSpace(m.Collection.Name) != "" {
		emitted[strings.ToLower(m.Collection.Name)] = struct{}{}
		attr := ""
		if m.Collection.ID > 0 {
			attr = fmt.Sprintf(` tmdbcolid="%d"`, m.Collection.ID)
		}
		fmt.Fprintf(&b, "  <set%s>\n", attr)
		fmt.Fprintf(&b, "    <name>%s</name>\n", escapeXML(strings.TrimSpace(m.Collection.Name)))
		if ov := strings.TrimSpace(m.Collection.Overview); ov != "" {
			fmt.Fprintf(&b, "    <overview>%s</overview>\n", escapeXML(ov))
		}
		b.WriteString("  </set>\n")
	}
	for _, cs := range extractCustomSets(existingXML) {
		k := strings.ToLower(cs.Name)
		if _, ok := emitted[k]; ok {
			continue
		}
		b.WriteString("  <set>\n")
		fmt.Fprintf(&b, "    <name>%s</name>\n", escapeXML(cs.Name))
		if cs.Overview != "" {
			fmt.Fprintf(&b, "    <overview>%s</overview>\n", escapeXML(cs.Overview))
		}
		b.WriteString("  </set>\n")
	}
	writeExternalIDs(&b, m)
	writePeople(&b, m.Actors, m.Writers, m.Directors)
	b.WriteString("  <lockdata>false</lockdata>\n</movie>\n")
	return b.String()
}

// BuildTVShowNFO 构建 Emby 标准剧集 `tvshow.nfo` XML。
func BuildTVShowNFO(m AggregatedMetadata, now time.Time) string {
	var b strings.Builder
	writeHeader(&b, "tvshow", now)
	writeTag(&b, "title", m.Title)
	writeTag(&b, "originaltitle", m.OriginalTitle)
	sortTitle := m.SortTitle
	if sortTitle == "" {
		sortTitle = m.Title
	}
	writeTag(&b, "sorttitle", sortTitle)
	writeRatings(&b, m.Ratings, m.CriticRating)
	writeTag(&b, "plot", m.Plot)
	writeTag(&b, "outline", buildOutline(m.Plot, m.Outline))
	writeTag(&b, "tagline", m.Tagline)
	if m.RuntimeMinutes > 0 {
		writeTag(&b, "runtime", strconv.Itoa(m.RuntimeMinutes))
	}
	writeTag(&b, "mpaa", m.MPAA)
	writeTag(&b, "premiered", m.Premiered)
	if m.Year > 0 {
		writeTag(&b, "year", strconv.Itoa(m.Year))
	}
	writeTag(&b, "status", m.Status)
	if reFinishedStatus.MatchString(strings.TrimSpace(m.Status)) && reISODate.MatchString(strings.TrimSpace(m.EndDate)) {
		writeTag(&b, "enddate", m.EndDate)
	}
	for _, g := range m.Genres {
		writeTag(&b, "genre", g)
	}
	for _, t := range m.Tags {
		writeTag(&b, "tag", t)
	}
	writeExternalIDs(&b, m)
	writePeople(&b, m.Actors, m.Writers, m.Directors)
	b.WriteString("  <lockdata>false</lockdata>\n</tvshow>\n")
	return b.String()
}

// BuildSeasonNFO 构建 Emby 标准季 `season.nfo` XML。
func BuildSeasonNFO(s SeasonMetadata, now time.Time) string {
	var b strings.Builder
	writeHeader(&b, "season", now)
	name := strings.TrimSpace(s.Name)
	if name == "" {
		if s.SeasonNumber <= 0 {
			name = "特别篇"
		} else {
			name = fmt.Sprintf("第 %d 季", s.SeasonNumber)
		}
	}
	writeTag(&b, "title", name)
	writeTag(&b, "plot", s.Overview)
	writeTag(&b, "outline", buildOutline(s.Overview, ""))
	writeTag(&b, "premiered", s.AirDate)
	fmt.Fprintf(&b, "  <seasonnumber>%d</seasonnumber>\n", s.SeasonNumber)
	if s.TMDBID > 0 {
		fmt.Fprintf(&b, "  <uniqueid type=\"tmdb\" default=\"true\">%d</uniqueid>\n", s.TMDBID)
		fmt.Fprintf(&b, "  <tmdbid>%d</tmdbid>\n", s.TMDBID)
	}
	b.WriteString("  <lockdata>false</lockdata>\n</season>\n")
	return b.String()
}

// BuildEpisodeNFO 构建 Emby 标准单集 `.nfo` XML（严格只写单集自身 episodeTmdbId）。
func BuildEpisodeNFO(ep EpisodeMetadata, now time.Time) string {
	var b strings.Builder
	writeHeader(&b, "episodedetails", now)
	title := strings.TrimSpace(ep.Title)
	if title == "" {
		title = fmt.Sprintf("第 %d 集", ep.EpisodeNumber)
	}
	writeTag(&b, "title", title)
	fmt.Fprintf(&b, "  <season>%d</season>\n", ep.SeasonNumber)
	fmt.Fprintf(&b, "  <episode>%d</episode>\n", ep.EpisodeNumber)
	if ep.EpisodeEnd > ep.EpisodeNumber {
		fmt.Fprintf(&b, "  <episodenumberend>%d</episodenumberend>\n", ep.EpisodeEnd)
	}
	writeTag(&b, "aired", ep.Aired)
	if ep.RuntimeMinutes > 0 {
		writeTag(&b, "runtime", strconv.Itoa(ep.RuntimeMinutes))
	}
	if ep.Rating > 0 {
		writeRatings(&b, []ScraperRating{{Source: "themoviedb", Value: ep.Rating, Max: 10, Votes: ep.Votes, IsDefault: true}}, -1)
	}
	writeTag(&b, "plot", ep.Plot)
	writeTag(&b, "outline", buildOutline(ep.Plot, ep.Outline))
	if ep.EpisodeTMDBID > 0 {
		fmt.Fprintf(&b, "  <uniqueid type=\"tmdb\" default=\"true\">%d</uniqueid>\n", ep.EpisodeTMDBID)
		fmt.Fprintf(&b, "  <tmdbid>%d</tmdbid>\n", ep.EpisodeTMDBID)
	}
	writePeople(&b, ep.GuestStars, ep.Writers, ep.Directors)
	b.WriteString("  <lockdata>false</lockdata>\n</episodedetails>\n")
	return b.String()
}

// WriteNFOIfChanged 尊重 <lockdata>true</lockdata> 与内容无变动免重写（忽略时间戳注释），原子落盘。
func WriteNFOIfChanged(strmRoot, filePath, nextXML string) (status string, err error) {
	if strmRoot != "" {
		rel, rErr := filepath.Rel(strmRoot, filePath)
		if rErr != nil {
			return "", rErr
		}
		filePath, err = ResolveSafeStrmPath(strmRoot, rel)
		if err != nil {
			return "", err
		}
	}
	if raw, rErr := os.ReadFile(filePath); rErr == nil {
		existing := string(raw)
		if reLockdataTrue.MatchString(reXMLComment.ReplaceAllString(existing, "")) {
			return "locked_skipped", nil
		}
		if stripVolatileNFOComment(existing) == stripVolatileNFOComment(nextXML) {
			return "unchanged", nil
		}
	} else if !errors.Is(rErr, os.ErrNotExist) {
		return "", rErr
	}
	if err := WriteFileAtomic(filePath, []byte(nextXML)); err != nil {
		return "", err
	}
	return "written", nil
}

func stripVolatileNFOComment(xml string) string {
	norm := strings.TrimSpace(strings.ReplaceAll(xml, "\r\n", "\n"))
	if strings.HasPrefix(norm, xmlHeaderLine) {
		norm = strings.TrimSpace(strings.TrimPrefix(norm, xmlHeaderLine))
	}
	norm = strings.TrimSpace(reCreatedComment.ReplaceAllString(norm, ""))
	return xmlHeaderLine + "\n" + norm
}

// ArtworkTask 描述单张待下载刮削图片的完整计划项。
type ArtworkTask struct {
	Kind       string `json:"kind"` // poster | fanart | clearlogo | thumb | banner | season
	FileName   string `json:"fileName"`
	TargetPath string `json:"targetPath"`
	SourceURL  string `json:"sourceUrl"`
}

// BuildArtworkPlan 生成 Emby 实用 6 图（poster/fanart/clearlogo/thumb/banner/season）下载计划。
func BuildArtworkPlan(mediaDir string, m AggregatedMetadata) []ArtworkTask {
	var tasks []ArtworkTask
	add := func(kind, fileName, src string) {
		if !isHTTPURL(src) {
			return
		}
		tasks = append(tasks, ArtworkTask{
			Kind:       kind,
			FileName:   fileName,
			TargetPath: filepath.Join(mediaDir, fileName),
			SourceURL:  src,
		})
	}
	add("poster", "poster.jpg", m.Artwork.PosterURL)
	add("fanart", "fanart.jpg", m.Artwork.FanartURL)
	add("clearlogo", "clearlogo.png", m.Artwork.ClearlogoURL)
	add("thumb", "thumb.jpg", m.Artwork.ThumbURL)
	add("banner", "banner.jpg", m.Artwork.BannerURL)
	if len(m.Artwork.SeasonPosters) > 0 {
		seasons := make([]int, 0, len(m.Artwork.SeasonPosters))
		for sn := range m.Artwork.SeasonPosters {
			seasons = append(seasons, sn)
		}
		sort.Ints(seasons)
		for _, sn := range seasons {
			add("season", GetSeasonPosterFilename(sn), m.Artwork.SeasonPosters[sn])
		}
	}
	return tasks
}

// ScrapeRequest 汇总一次受硬门禁保护的刮削请求。
type ScrapeRequest struct {
	StrmRoot  string
	MediaDir  string
	FilePath  string
	Renamed   bool
	Organized bool
	Metadata  AggregatedMetadata
	FanartKey string
	OMDBKey   string
}

// ScrapeResult 刮削结果汇总。
type ScrapeResult struct {
	NFOPath     string
	NFOStatus   string
	ArtworkPlan []ArtworkTask
	Downloaded  []string
	Metadata    AggregatedMetadata
}

// ScraperEngine TMM 级多源刮削引擎。
type ScraperEngine struct {
	Fanart     *FanartClient
	OMDB       *OMDBClient
	Douban     *DoubanDetailClient
	HTTPClient *http.Client
	Now        func() time.Time
}

// Scrape 执行刮削：入口强制经过先重命名后刮削硬门禁，未整理文件一律拦截拒绝。
func (e *ScraperEngine) Scrape(ctx context.Context, req ScrapeRequest) (*ScrapeResult, error) {
	if err := RequireRenamedBeforeScrape(RenameGateInput{
		MediaType:     req.Metadata.MediaType,
		FilePath:      req.FilePath,
		Renamed:       req.Renamed,
		OrganizedFlag: req.Organized,
	}); err != nil {
		return nil, err
	}
	nowFn := e.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	var fanart *FanartImages
	if e.Fanart != nil && req.FanartKey != "" {
		fanart = e.Fanart.FetchImages(ctx, req.Metadata.MediaType, req.Metadata.TMDBID, req.Metadata.TVDBID, req.FanartKey)
	}
	var omdb *OMDBRatings
	if e.OMDB != nil && req.OMDBKey != "" && req.Metadata.IMDBID != "" {
		omdb = e.OMDB.FetchRatings(ctx, req.Metadata.IMDBID, req.OMDBKey)
	}
	var douban *DoubanDetail
	if e.Douban != nil {
		douban = e.Douban.FetchDetail(ctx, req.Metadata.MediaType, req.Metadata.DoubanID, req.Metadata.IMDBID, req.Metadata.Title, req.Metadata.Year)
	}
	merged := AggregateMetadata(req.Metadata, fanart, omdb, douban)

	var nfoPath, nfoXML string
	if strings.ToLower(merged.MediaType) == "movie" {
		stem := strings.TrimSuffix(req.FilePath, filepath.Ext(req.FilePath))
		nfoPath = stem + ".nfo"
		if req.StrmRoot != "" {
			var safeNFO string
			var rErr error
			if filepath.IsAbs(nfoPath) {
				rootAbs, aErr := filepath.Abs(req.StrmRoot)
				if aErr != nil {
					return nil, aErr
				}
				rel, relErr := filepath.Rel(rootAbs, nfoPath)
				if relErr != nil {
					return nil, relErr
				}
				safeNFO, rErr = ResolveSafeStrmPath(rootAbs, rel)
			} else {
				safeNFO, rErr = ResolveSafeStrmPath(req.StrmRoot, nfoPath)
			}
			if rErr != nil {
				return nil, rErr
			}
			nfoPath = safeNFO
		}
		existing := ""
		if b, err := os.ReadFile(nfoPath); err == nil {
			existing = string(b)
		}
		nfoXML = BuildMovieNFO(merged, existing, nowFn())
	} else {
		nfoPath = filepath.Join(req.MediaDir, "tvshow.nfo")
		nfoXML = BuildTVShowNFO(merged, nowFn())
	}
	status, err := WriteNFOIfChanged(req.StrmRoot, nfoPath, nfoXML)
	if err != nil {
		return nil, err
	}
	plan := BuildArtworkPlan(req.MediaDir, merged)
	return &ScrapeResult{
		NFOPath:     nfoPath,
		NFOStatus:   status,
		ArtworkPlan: plan,
		Metadata:    merged,
	}, nil
}

// DownloadArtwork 下载计划中的图片（跳过已存在非空文件、限字节、防越界、单图失败不阻断）。
func (e *ScraperEngine) DownloadArtwork(ctx context.Context, strmRoot string, plan []ArtworkTask) []string {
	client := e.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 12 * time.Second}
	}
	var done []string
	for _, task := range plan {
		if !isHTTPURL(task.SourceURL) {
			continue
		}
		target := task.TargetPath
		if strmRoot != "" {
			rel, err := filepath.Rel(strmRoot, target)
			if err != nil {
				continue
			}
			safe, err := ResolveSafeStrmPath(strmRoot, rel)
			if err != nil {
				continue
			}
			target = safe
		}
		if fi, err := os.Stat(target); err == nil && fi.Size() > 0 {
			continue
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, task.SourceURL, nil)
		if err != nil {
			continue
		}
		resp, err := client.Do(req)
		if err != nil || resp.StatusCode != http.StatusOK {
			if resp != nil {
				_ = resp.Body.Close()
			}
			continue
		}
		data, rErr := io.ReadAll(io.LimitReader(resp.Body, maxArtworkSize+1))
		_ = resp.Body.Close()
		if rErr != nil || len(data) == 0 || len(data) > maxArtworkSize {
			continue
		}
		trimmedLower := bytes.ToLower(bytes.TrimSpace(data))
		if bytes.HasPrefix(trimmedLower, []byte("<!doctype")) || bytes.HasPrefix(trimmedLower, []byte("<html")) {
			continue
		}
		if WriteFileAtomic(target, data) == nil {
			done = append(done, target)
		}
	}
	return done
}

func isHTTPURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return false
	}
	s := strings.ToLower(u.Scheme)
	return s == "http" || s == "https"
}
