package providers

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func makeSearchPage(page, totalPages int, items []map[string]any) map[string]any {
	return map[string]any{
		"page":        page,
		"total_pages": totalPages,
		"results":     items,
	}
}

func makeMovieRow(id int, title string) map[string]any {
	return map[string]any{
		"id":           id,
		"media_type":   "movie",
		"title":        title,
		"release_date": "2024-05-01",
		"overview":     "测试简介",
		"poster_path":  fmt.Sprintf("/poster_%d.jpg", id),
	}
}

func makeTVRow(id int, name string) map[string]any {
	return map[string]any{
		"id":             id,
		"media_type":     "tv",
		"name":           name,
		"first_air_date": "2023-03-01",
		"overview":       "测试剧集",
		"poster_path":    fmt.Sprintf("/tv_%d.jpg", id),
	}
}

func TestSearchMultiConcurrentPagination40Results(t *testing.T) {
	var extraPageInFlight atomic.Int32
	var maxExtraInFlight atomic.Int32
	var pageCalls [5]atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/search/multi" {
			http.NotFound(w, r)
			return
		}
		page, _ := strconv.Atoi(r.URL.Query().Get("page"))
		if page >= 1 && page <= 4 {
			pageCalls[page].Add(1)
		}
		if page >= 2 {
			cur := extraPageInFlight.Add(1)
			for {
				prev := maxExtraInFlight.Load()
				if cur <= prev || maxExtraInFlight.CompareAndSwap(prev, cur) {
					break
				}
			}
			time.Sleep(40 * time.Millisecond)
			extraPageInFlight.Add(-1)
		}

		items := make([]map[string]any, 0, 20)
		switch page {
		case 1:
			for i := 1; i <= 20; i++ {
				items = append(items, makeMovieRow(i, fmt.Sprintf("电影-%d", i)))
			}
		case 2:
			// 前 2 条与第 1 页重复，验证合并去重与保序
			items = append(items, makeMovieRow(1, "电影-1-重复"))
			items = append(items, makeMovieRow(2, "电影-2-重复"))
			for i := 21; i <= 38; i++ {
				items = append(items, makeMovieRow(i, fmt.Sprintf("电影-%d", i)))
			}
		case 3:
			for i := 39; i <= 50; i++ {
				items = append(items, makeMovieRow(i, fmt.Sprintf("电影-%d", i)))
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(makeSearchPage(page, 5, items))
	}))
	defer srv.Close()

	client, err := NewTMDBClient(TMDBClientOptions{
		ReadToken:  "test-bearer-token",
		BaseURL:    srv.URL,
		HTTPClient: srv.Client(),
	})
	if err != nil {
		t.Fatalf("创建客户端失败: %v", err)
	}

	got, err := client.SearchMulti(context.Background(), "测试", 0)
	if err != nil {
		t.Fatalf("SearchMulti 失败: %v", err)
	}
	if len(got) != 40 {
		t.Fatalf("期望返回 40 条结果，实际为 %d", len(got))
	}
	for i := 0; i < 40; i++ {
		wantID := i + 1
		if got[i].TMDBID != wantID {
			t.Fatalf("第 %d 条顺序或去重异常: 期望 TMDBID=%d，实际=%d", i, wantID, got[i].TMDBID)
		}
	}
	if pageCalls[1].Load() != 1 || pageCalls[2].Load() != 1 || pageCalls[3].Load() != 1 {
		t.Fatalf("期望只请求第 1~3 页各一次，实际=%d,%d,%d", pageCalls[1].Load(), pageCalls[2].Load(), pageCalls[3].Load())
	}
	if pageCalls[4].Load() != 0 {
		t.Fatalf("超过 MAX_SEARCH_PAGES=3 不应请求第 4 页，实际=%d", pageCalls[4].Load())
	}
	if maxExtraInFlight.Load() < 2 {
		t.Fatalf("期望第 2、3 页并发请求，实际最大并发=%d", maxExtraInFlight.Load())
	}
}

func TestTMDBClientCircuitBreaker5MinFallback(t *testing.T) {
	var directCalls atomic.Int32
	var proxyCalls atomic.Int32
	var directFail atomic.Bool
	directFail.Store(true)

	var currentNow = time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	var nowMu sync.Mutex
	nowFn := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return currentNow
	}
	advance := func(d time.Duration) {
		nowMu.Lock()
		currentNow = currentNow.Add(d)
		nowMu.Unlock()
	}

	directSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		directCalls.Add(1)
		if directFail.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"results": []map[string]any{makeMovieRow(101, "直连成功")}})
	}))
	defer directSrv.Close()

	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyCalls.Add(1)
		if r.Header.Get("Authorization") != "" {
			t.Errorf("代理线路不应转发用户 Authorization 头")
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"results": []map[string]any{makeMovieRow(202, "代理回退成功")}})
	}))
	defer proxySrv.Close()

	client, err := NewTMDBClient(TMDBClientOptions{
		ReadToken:    "abcdef0123456789abcdef0123456789", // 32位 v3 api_key
		BaseURL:      directSrv.URL,
		ProxyBaseURL: proxySrv.URL,
		Now:          nowFn,
	})
	if err != nil {
		t.Fatalf("创建客户端失败: %v", err)
	}

	// 第 1 次：直连失败 → 触发熔断 → 回退代理成功
	res1, err := client.Trending(context.Background(), "movie")
	if err != nil {
		t.Fatalf("第 1 次 Trending 失败: %v", err)
	}
	if len(res1) != 1 || res1[0].TMDBID != 202 {
		t.Fatalf("第 1 次应走代理返回 202，实际: %+v", res1)
	}
	if directCalls.Load() != 1 || proxyCalls.Load() != 1 {
		t.Fatalf("第 1 次调用次数异常: direct=%d proxy=%d", directCalls.Load(), proxyCalls.Load())
	}

	// 推进 4 分钟：仍在 5 分钟熔断期内，应直接跳过直连
	advance(4 * time.Minute)
	res2, err := client.Trending(context.Background(), "movie")
	if err != nil {
		t.Fatalf("第 2 次 Trending 失败: %v", err)
	}
	if len(res2) != 1 || res2[0].TMDBID != 202 {
		t.Fatalf("第 2 次应继续走代理返回 202")
	}
	if directCalls.Load() != 1 || proxyCalls.Load() != 2 {
		t.Fatalf("熔断期内不应再次请求直连: direct=%d proxy=%d", directCalls.Load(), proxyCalls.Load())
	}

	// 再推进 2 分钟（累计 6 分钟）：熔断过期，直连已恢复
	directFail.Store(false)
	advance(2 * time.Minute)
	res3, err := client.Trending(context.Background(), "movie")
	if err != nil {
		t.Fatalf("第 3 次 Trending 失败: %v", err)
	}
	if len(res3) != 1 || res3[0].TMDBID != 101 {
		t.Fatalf("熔断过期后应恢复直连返回 101，实际: %+v", res3)
	}
	if directCalls.Load() != 2 || proxyCalls.Load() != 2 {
		t.Fatalf("恢复后调用次数异常: direct=%d proxy=%d", directCalls.Load(), proxyCalls.Load())
	}
}

func TestTMDBClient404DoesNotTripBreakerAndAnimeQuery(t *testing.T) {
	var calls atomic.Int32
	var gotAnimeQuery string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		switch r.URL.Path {
		case "/tv/999":
			w.WriteHeader(http.StatusNotFound)
		case "/discover/tv":
			gotAnimeQuery = r.URL.RawQuery
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"results": []map[string]any{makeTVRow(88, "热门番剧")}})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	fixedNow := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)
	client, _ := NewTMDBClient(TMDBClientOptions{
		ReadToken: "v4-token",
		BaseURL:   srv.URL,
		Now:       func() time.Time { return fixedNow },
	})

	_, err := client.TVDetails(context.Background(), 999)
	var nf *TMDBNotFoundError
	if err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("期望返回 404 错误，实际=%v", err)
	}
	_ = nf

	anime, err := client.Trending(context.Background(), "anime")
	if err != nil {
		t.Fatalf("Trending anime 失败: %v", err)
	}
	if len(anime) != 1 || anime[0].MediaType != "tv" || anime[0].TMDBID != 88 {
		t.Fatalf("anime 结果异常: %+v", anime)
	}
	if !strings.Contains(gotAnimeQuery, "with_genres=16") ||
		!strings.Contains(gotAnimeQuery, "with_original_language=ja") ||
		!strings.Contains(gotAnimeQuery, "first_air_date.gte=2025-01-01") {
		t.Fatalf("anime 查询参数不完整: %s", gotAnimeQuery)
	}
}

func TestTMDBClientTVDetailsConcurrencyAndCastLimit(t *testing.T) {
	var inFlight atomic.Int32
	var maxInFlight atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := inFlight.Add(1)
		for {
			prev := maxInFlight.Load()
			if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		time.Sleep(25 * time.Millisecond)
		inFlight.Add(-1)

		cast := make([]map[string]any, 0, 15)
		for i := 1; i <= 15; i++ {
			cast = append(cast, map[string]any{
				"id":        i,
				"name":      fmt.Sprintf("演员-%d", i),
				"character": fmt.Sprintf("角色-%d", i),
			})
		}
		idStr := strings.TrimPrefix(r.URL.Path, "/tv/")
		id, _ := strconv.Atoi(idStr)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":            id,
			"name":          fmt.Sprintf("剧集-%d", id),
			"original_name": fmt.Sprintf("Show-%d", id),
			"genres":        []map[string]any{{"id": 18, "name": "剧情"}},
			"credits":       map[string]any{"cast": cast},
			"created_by":    []map[string]any{{"name": "主创A"}, {"name": "主创A"}},
			"seasons":       []map[string]any{{"season_number": 1, "episode_count": 12}},
		})
	}))
	defer srv.Close()

	client, _ := NewTMDBClient(TMDBClientOptions{
		ReadToken: "token",
		BaseURL:   srv.URL,
	})

	ids := make([]int, 12)
	for i := range ids {
		ids[i] = i + 1
	}
	details, err := client.TVDetailsBatch(context.Background(), ids)
	if err != nil {
		t.Fatalf("TVDetailsBatch 失败: %v", err)
	}
	if len(details) != 12 {
		t.Fatalf("期望返回 12 部剧集详情，实际=%d", len(details))
	}
	if maxInFlight.Load() > TVDetailsConcurrency {
		t.Fatalf("剧集详情并发度超过上限 %d，实际=%d", TVDetailsConcurrency, maxInFlight.Load())
	}
	if maxInFlight.Load() < 2 {
		t.Fatalf("剧集详情未体现并发加载，实际最大并发=%d", maxInFlight.Load())
	}
	if len(details[1].Cast) != MaxCastMembers {
		t.Fatalf("演职员数量应被限制为 %d，实际=%d", MaxCastMembers, len(details[1].Cast))
	}
	if len(details[1].Creators) != 1 {
		t.Fatalf("主创应去重为 1 人，实际=%v", details[1].Creators)
	}
}

func sampleJPEG() []byte {
	return []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01, 0x02, 0x03}
}

func samplePNG() []byte {
	return []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d}
}

func TestTMDBImageProxyPathTraversalBlocked(t *testing.T) {
	proxy := NewTMDBImageProxy(TMDBImageProxyOptions{
		DirectOrigin: "http://127.0.0.1:1",
	})

	badPaths := []string{
		"/api/tmdb/image/w342/../secret.jpg",
		"/api/tmdb/image/w342/%2e%2e/secret.jpg",
		"/api/tmdb/image/w342/%2e%2e%2fsecret.jpg",
		"/api/tmdb/image/w342/a/b.jpg",
		"/api/tmdb/image/w342/evil\\file.jpg",
		"/api/tmdb/image/w999/poster.jpg",
		"/api/tmdb/image/w342/poster.svg",
		"/api/tmdb/image/w342/poster.html",
		"/api/tmdb/image/w342/poster.jpg%00.png",
	}

	for _, p := range badPaths {
		req := httptest.NewRequest(http.MethodGet, "http://example.local"+p, nil)
		rec := httptest.NewRecorder()
		proxy.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("路径 %q 应被拦截返回 400，实际=%d", p, rec.Code)
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Errorf("错误响应应为 no-store，实际=%q", cc)
		}
	}
}

func TestTMDBImageProxyDirectCooldownFallbackAndCache(t *testing.T) {
	var directCalls atomic.Int32
	var proxyCalls atomic.Int32
	var directHealthy atomic.Bool
	var lastProxyPath string
	var pathMu sync.Mutex

	currentNow := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	var nowMu sync.Mutex
	nowFn := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return currentNow
	}
	advance := func(d time.Duration) {
		nowMu.Lock()
		currentNow = currentNow.Add(d)
		nowMu.Unlock()
	}

	directSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		directCalls.Add(1)
		if !directHealthy.Load() {
			// 返回伪装成 image/jpeg 的 HTML 劫持页，必须触发冷却与回退
			w.Header().Set("Content-Type", "image/jpeg")
			_, _ = io.WriteString(w, "<html>hijacked</html>")
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(samplePNG())
	}))
	defer directSrv.Close()

	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyCalls.Add(1)
		pathMu.Lock()
		lastProxyPath = r.URL.Path
		pathMu.Unlock()
		w.Header().Set("Content-Type", "image/jpeg")
		_, _ = w.Write(sampleJPEG())
	}))
	defer proxySrv.Close()

	diskDir := t.TempDir()
	proxy := NewTMDBImageProxy(TMDBImageProxyOptions{
		DirectOrigin:  directSrv.URL,
		ProxyBaseURLs: []string{proxySrv.URL},
		DiskCacheDir:  diskDir,
		Now:           nowFn,
	})

	// 1. 请求 w92：直连返回 HTML 劫持页 → 冷却 → 回退代理并映射尺寸为 w154
	req1 := httptest.NewRequest(http.MethodGet, "/api/tmdb/image/w92/poster1.jpg", nil)
	rec1 := httptest.NewRecorder()
	proxy.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusOK || rec1.Header().Get("Content-Type") != "image/jpeg" {
		t.Fatalf("第 1 次图片请求应回退成功: code=%d ct=%s", rec1.Code, rec1.Header().Get("Content-Type"))
	}
	if !strings.Contains(rec1.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("成功图片应带 immutable Cache-Control，实际=%q", rec1.Header().Get("Cache-Control"))
	}
	pathMu.Lock()
	gotPath1 := lastProxyPath
	pathMu.Unlock()
	if gotPath1 != "/img/t/p/w154/poster1.jpg" {
		t.Fatalf("w92 应映射为 w154，实际代理路径=%s", gotPath1)
	}
	if directCalls.Load() != 1 || proxyCalls.Load() != 1 {
		t.Fatalf("第 1 次调用次数异常: direct=%d proxy=%d", directCalls.Load(), proxyCalls.Load())
	}

	// 验证磁盘缓存文件已写入
	diskFiles, err := os.ReadDir(diskDir)
	if err != nil || len(diskFiles) != 1 {
		t.Fatalf("期望写入 1 个磁盘缓存文件，实际=%d err=%v", len(diskFiles), err)
	}

	// 2. 同图二次请求命中内存 LRU，零上游请求
	rec1b := httptest.NewRecorder()
	proxy.ServeHTTP(rec1b, httptest.NewRequest(http.MethodGet, "/api/tmdb/image/w92/poster1.jpg", nil))
	if rec1b.Code != http.StatusOK || directCalls.Load() != 1 || proxyCalls.Load() != 1 {
		t.Fatalf("内存 LRU 命中不应再请求上游: code=%d direct=%d proxy=%d", rec1b.Code, directCalls.Load(), proxyCalls.Load())
	}

	// 3. 推进 3 分钟，新图片 original 应在冷却期内直接跳过直连并映射为 w1280
	advance(3 * time.Minute)
	rec2 := httptest.NewRecorder()
	proxy.ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, "/api/tmdb/image/original/poster2.jpg", nil))
	if rec2.Code != http.StatusOK {
		t.Fatalf("第 2 次图片请求失败: code=%d", rec2.Code)
	}
	pathMu.Lock()
	gotPath2 := lastProxyPath
	pathMu.Unlock()
	if gotPath2 != "/img/t/p/w1280/poster2.jpg" {
		t.Fatalf("original 应映射为 w1280，实际代理路径=%s", gotPath2)
	}
	if directCalls.Load() != 1 || proxyCalls.Load() != 2 {
		t.Fatalf("冷却期内不应再次请求直连: direct=%d proxy=%d", directCalls.Load(), proxyCalls.Load())
	}

	// 4. 再推进 3 分钟（累计 6 分钟）：冷却过期，新图片重新走直连成功
	directHealthy.Store(true)
	advance(3 * time.Minute)
	rec3 := httptest.NewRecorder()
	proxy.ServeHTTP(rec3, httptest.NewRequest(http.MethodGet, "/api/tmdb/image/w342/poster3.png", nil))
	if rec3.Code != http.StatusOK || rec3.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("冷却过期后直连应恢复成功: code=%d ct=%s", rec3.Code, rec3.Header().Get("Content-Type"))
	}
	if directCalls.Load() != 2 || proxyCalls.Load() != 2 {
		t.Fatalf("冷却过期恢复后调用次数异常: direct=%d proxy=%d", directCalls.Load(), proxyCalls.Load())
	}

	// 5. 新实例无内存缓存但指向同一磁盘目录，应命中磁盘缓存
	proxy2 := NewTMDBImageProxy(TMDBImageProxyOptions{
		DirectOrigin: "http://127.0.0.1:1",
		DiskCacheDir: filepath.Clean(diskDir),
		Now:          nowFn,
	})
	recDisk := httptest.NewRecorder()
	proxy2.ServeHTTP(recDisk, httptest.NewRequest(http.MethodGet, "/api/tmdb/image/w92/poster1.jpg", nil))
	if recDisk.Code != http.StatusOK || recDisk.Header().Get("Content-Type") != "image/jpeg" {
		t.Fatalf("磁盘缓存命中失败: code=%d ct=%s", recDisk.Code, recDisk.Header().Get("Content-Type"))
	}
}

type tmdbRoundTripFunc func(req *http.Request) (*http.Response, error)

func (f tmdbRoundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func TestTMDBClientMovieDetails(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/movie/438631" {
			http.NotFound(w, r)
			return
		}
		cast := make([]map[string]any, 0, 12)
		for i := 1; i <= 12; i++ {
			cast = append(cast, map[string]any{"id": i, "name": fmt.Sprintf("主演-%d", i), "character": "角色"})
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":                   438631,
			"title":                "沙丘",
			"original_title":       "Dune",
			"release_date":         "2021-09-15",
			"runtime":              155,
			"overview":             "厄拉科斯星球的史诗。",
			"poster_path":          "/dune.jpg",
			"backdrop_path":        "/dune_bg.jpg",
			"vote_average":         7.8,
			"genres":               []map[string]any{{"id": 878, "name": "科幻"}},
			"production_countries": []map[string]any{{"iso_3166_1": "US"}},
			"credits": map[string]any{
				"cast": cast,
				"crew": []map[string]any{
					{"job": "Director", "name": "丹尼斯·维伦纽瓦"},
					{"job": "Director", "name": "丹尼斯·维伦纽瓦"},
					{"job": "Producer", "name": "制片人"},
				},
			},
		})
	}))
	defer srv.Close()

	client, err := NewTMDBClient(TMDBClientOptions{ReadToken: "v4-token", BaseURL: srv.URL})
	if err != nil {
		t.Fatalf("创建客户端失败: %v", err)
	}
	if _, err := client.MovieDetails(context.Background(), 0); err == nil {
		t.Fatal("无效电影 ID 应返回错误")
	}
	detail, err := client.MovieDetails(context.Background(), 438631)
	if err != nil {
		t.Fatalf("MovieDetails 失败: %v", err)
	}
	if detail.ID != 438631 || detail.Name != "沙丘" || detail.OriginalName != "Dune" || detail.FirstAirDate != "2021-09-15" {
		t.Fatalf("电影基础信息解析异常: %+v", detail)
	}
	if detail.Runtime == nil || *detail.Runtime != 155 {
		t.Fatalf("电影时长解析异常: %v", detail.Runtime)
	}
	if len(detail.Cast) != MaxCastMembers || len(detail.Creators) != 1 || detail.Creators[0] != "丹尼斯·维伦纽瓦" {
		t.Fatalf("电影演职员/导演解析异常: cast=%d creators=%v", len(detail.Cast), detail.Creators)
	}
	if len(detail.OriginCountry) != 1 || detail.OriginCountry[0] != "US" {
		t.Fatalf("电影产地回退 production_countries 失败: %v", detail.OriginCountry)
	}
}

func TestTMDBImageProxySingleflightCancelAndPanicRecovery(t *testing.T) {
	// 1. 等待方请求取消时必须立即返回，不阻塞等待 Singleflight 完成；且首个请求依然正常完成
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-release
		w.Header().Set("Content-Type", "image/jpeg")
		_, _ = w.Write(sampleJPEG())
	}))
	defer srv.Close()

	proxy := NewTMDBImageProxy(TMDBImageProxyOptions{
		DirectOrigin:  srv.URL,
		DirectTimeout: 3 * time.Second,
	})

	rec1 := httptest.NewRecorder()
	done1 := make(chan struct{})
	go func() {
		defer close(done1)
		proxy.ServeHTTP(rec1, httptest.NewRequest(http.MethodGet, "/api/tmdb/image/w342/sf_cancel.jpg", nil))
	}()
	<-entered

	ctx2, cancel2 := context.WithCancel(context.Background())
	req2 := httptest.NewRequest(http.MethodGet, "/api/tmdb/image/w342/sf_cancel.jpg", nil).WithContext(ctx2)
	rec2 := httptest.NewRecorder()
	done2 := make(chan struct{})
	go func() {
		defer close(done2)
		proxy.ServeHTTP(rec2, req2)
	}()
	time.Sleep(15 * time.Millisecond)

	cancel2()
	select {
	case <-done2:
	case <-time.After(1 * time.Second):
		t.Fatal("图片代理 Singleflight 等待方未响应 r.Context().Done() 取消")
	}

	close(release)
	select {
	case <-done1:
	case <-time.After(2 * time.Second):
		t.Fatal("图片代理主请求未正常完成")
	}
	if rec1.Code != http.StatusOK {
		t.Fatalf("主请求期望 200，实际=%d", rec1.Code)
	}

	// 2. 后台下载 panic 必须由 defer 清理 flights 并关闭 done，不死锁且后续请求可恢复
	var shouldPanic atomic.Bool
	shouldPanic.Store(true)
	panicProxy := NewTMDBImageProxy(TMDBImageProxyOptions{
		DirectOrigin: srv.URL,
		HTTPClient: &http.Client{
			Transport: tmdbRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				if shouldPanic.Load() {
					panic("simulated image fetch panic")
				}
				return http.DefaultTransport.RoundTrip(req)
			}),
		},
	})

	recPanic := httptest.NewRecorder()
	panicDone := make(chan struct{})
	go func() {
		defer close(panicDone)
		panicProxy.ServeHTTP(recPanic, httptest.NewRequest(http.MethodGet, "/api/tmdb/image/w342/sf_panic.jpg", nil))
	}()
	select {
	case <-panicDone:
	case <-time.After(2 * time.Second):
		t.Fatal("图片代理 Singleflight 发生 panic 后未关闭 done 导致永久死锁")
	}
	if recPanic.Code != http.StatusBadGateway {
		t.Fatalf("panic 后应返回 502，实际=%d", recPanic.Code)
	}

	shouldPanic.Store(false)
	recRetry := httptest.NewRecorder()
	panicProxy.ServeHTTP(recRetry, httptest.NewRequest(http.MethodGet, "/api/tmdb/image/w342/sf_panic.jpg", nil))
	if recRetry.Code != http.StatusOK {
		t.Fatalf("panic 恢复后再次请求应成功，实际=%d", recRetry.Code)
	}
}
