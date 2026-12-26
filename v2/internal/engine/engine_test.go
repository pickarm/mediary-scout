package engine

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// ---------------------------------------------------------------------------
// RCUSnapshot & RCUStore 测试
// ---------------------------------------------------------------------------

func TestRCUSnapshotHTTPNegotiation(t *testing.T) {
	snap := NewRCUSnapshot()
	// 空快照应返回 false
	rec := httptest.NewRecorder()
	if snap.WriteHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil)) {
		t.Fatalf("空快照不应写入 HTTP 响应")
	}

	payload := map[string]any{"title": "三体", "count": 42}
	if err := snap.Store("v1", payload); err != nil {
		t.Fatalf("发布快照失败: %v", err)
	}

	// 1. 普通 JSON 响应
	rec = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/wall", nil)
	if !snap.WriteHTTP(rec, req) {
		t.Fatalf("预期命中快照")
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("预期 200，实际 %d", rec.Code)
	}
	if got := rec.Header().Get("ETag"); got != `"v1"` {
		t.Fatalf("预期 ETag=\"v1\"，实际 %q", got)
	}
	if got := rec.Header().Get("Content-Encoding"); got != "" {
		t.Fatalf("无 gzip 请求头时不应返回 Content-Encoding，实际 %q", got)
	}
	var decoded map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("JSON 解析失败: %v", err)
	}
	if decoded["title"] != "三体" {
		t.Fatalf("标题不匹配: %#v", decoded["title"])
	}

	// 2. Gzip 响应
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/wall", nil)
	req.Header.Set("Accept-Encoding", "br, gzip;q=0.8")
	if !snap.WriteHTTP(rec, req) {
		t.Fatalf("预期命中快照")
	}
	if rec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("预期 gzip 编码，实际 %q", rec.Header().Get("Content-Encoding"))
	}
	zr, err := gzip.NewReader(bytes.NewReader(rec.Body.Bytes()))
	if err != nil {
		t.Fatalf("gzip 解压失败: %v", err)
	}
	unzipped, err := io.ReadAll(zr)
	_ = zr.Close()
	if err != nil {
		t.Fatalf("读取解压流失败: %v", err)
	}
	if !bytes.Equal(unzipped, snap.Load().JSON) {
		t.Fatalf("gzip 解压结果与原 JSON 不一致")
	}

	// 3. gzip;q=0 不应返回 gzip
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/wall", nil)
	req.Header.Set("Accept-Encoding", "gzip;q=0")
	_ = snap.WriteHTTP(rec, req)
	if rec.Header().Get("Content-Encoding") == "gzip" {
		t.Fatalf("gzip;q=0 时不应返回 gzip")
	}

	// 4. 304 协商（强 ETag、弱 ETag、多 ETag 列表）
	for _, header := range []string{`"v1"`, `W/"v1"`, `"other", "v1"`} {
		rec = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodGet, "/wall", nil)
		req.Header.Set("If-None-Match", header)
		if !snap.WriteHTTP(rec, req) {
			t.Fatalf("预期命中快照")
		}
		if rec.Code != http.StatusNotModified {
			t.Fatalf("If-None-Match=%q 预期 304，实际 %d", header, rec.Code)
		}
	}

	// 5. StoreRaw 应拷贝字节，防止外部修改污染快照
	raw := []byte(`{"ok":true}`)
	if err := snap.StoreRaw("v2", raw); err != nil {
		t.Fatalf("StoreRaw 失败: %v", err)
	}
	raw[0] = 'X'
	if snap.Load().JSON[0] != '{' {
		t.Fatalf("外部修改污染了快照内容")
	}
}

func TestRCUStoreSingleflightAndInvalidate(t *testing.T) {
	store := NewRCUStore()
	var builds atomic.Int32
	gate := make(chan struct{})

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			snap, err := store.GetOrBuild("wall:home", func() (string, any, error) {
				builds.Add(1)
				<-gate
				return "e1", map[string]int{"n": 1}, nil
			})
			if err != nil || snap == nil {
				t.Errorf("GetOrBuild 失败: snap=%v err=%v", snap, err)
			}
		}()
	}

	time.Sleep(15 * time.Millisecond)
	close(gate)
	wg.Wait()

	if got := builds.Load(); got != 1 {
		t.Fatalf("singleflight 预期仅构建 1 次，实际 %d 次", got)
	}
	if store.Len() != 1 {
		t.Fatalf("预期缓存长度为 1，实际 %d", store.Len())
	}

	// 前缀失效
	_ = store.Store("wall:movie", "e2", map[string]int{"n": 2})
	_ = store.Store("stats:top", "e3", map[string]int{"n": 3})
	store.InvalidatePrefix("wall:")
	if store.Get("wall:home") != nil || store.Get("wall:movie") != nil {
		t.Fatalf("wall: 前缀应全部失效")
	}
	if store.Get("stats:top") == nil {
		t.Fatalf("stats:top 不应受 wall: 前缀失效影响")
	}

	// 验证在途构建期间发生 Invalidate 时不会回填旧值
	entered := make(chan struct{})
	release := make(chan struct{})
	var staleDone sync.WaitGroup
	staleDone.Add(1)
	go func() {
		defer staleDone.Done()
		_, _ = store.GetOrBuild("wall:stale", func() (string, any, error) {
			close(entered)
			<-release
			return "old", map[string]string{"v": "old"}, nil
		})
	}()
	<-entered
	store.Invalidate("wall:stale")
	close(release)
	staleDone.Wait()

	if store.Get("wall:stale") != nil {
		t.Fatalf("失效前的在途构建结果不应回填缓存")
	}
}

// ---------------------------------------------------------------------------
// TrigramIndex 测试
// ---------------------------------------------------------------------------

func TestTrigramIndexCRUDAndSearch(t *testing.T) {
	idx := NewTrigramIndex()
	idx.Upsert("w1", 210615, "三体", "Three-Body")
	idx.Upsert("w2", 842675, "流浪地球2", "The Wandering Earth II")
	idx.Upsert("w3", 157336, "星际穿越", "Interstellar")
	idx.Upsert("w4", 693134, "沙丘2", "Dune Part Two")

	if idx.Size() != 4 {
		t.Fatalf("预期索引数量为 4，实际 %d", idx.Size())
	}

	// 中文 2-gram 搜索
	if got := idx.Search("三体", 10); !slices.Equal(got, []string{"w1"}) {
		t.Fatalf("搜索 '三体' 失败: %v", got)
	}
	// 中文 1-gram 搜索
	if got := idx.Search("沙", 10); !slices.Equal(got, []string{"w4"}) {
		t.Fatalf("搜索单字 '沙' 失败: %v", got)
	}
	// 跨脚本搜索（汉字 + 数字）
	if got := idx.Search("地球2", 10); !slices.Equal(got, []string{"w2"}) {
		t.Fatalf("搜索 '地球2' 失败: %v", got)
	}
	// 英文 3-gram 大小写不敏感搜索
	if got := idx.Search("interstel", 10); !slices.Equal(got, []string{"w3"}) {
		t.Fatalf("搜索 'interstel' 失败: %v", got)
	}
	// 英文 2-gram 短词搜索
	if got := idx.Search("du", 10); !slices.Equal(got, []string{"w4"}) {
		t.Fatalf("搜索短词 'du' 失败: %v", got)
	}
	// TMDB ID 精确匹配
	if got := idx.Search("157336", 10); !slices.Equal(got, []string{"w3"}) {
		t.Fatalf("按 TMDB ID 搜索失败: %v", got)
	}

	// 更新覆盖旧词条
	idx.Upsert("w1", 999999, "黑暗森林", "The Dark Forest")
	if got := idx.Search("三体", 10); len(got) != 0 {
		t.Fatalf("更新后旧关键词 '三体' 不应再命中: %v", got)
	}
	if got := idx.Search("210615", 10); len(got) != 0 {
		t.Fatalf("更新后旧 TMDB ID 不应再命中: %v", got)
	}
	if got := idx.Search("黑暗森林", 10); !slices.Equal(got, []string{"w1"}) {
		t.Fatalf("更新后新关键词 '黑暗森林' 应命中: %v", got)
	}
	if got := idx.Search("999999", 10); !slices.Equal(got, []string{"w1"}) {
		t.Fatalf("更新后新 TMDB ID 应命中: %v", got)
	}

	// 删除
	idx.Delete("w2")
	if idx.Size() != 3 {
		t.Fatalf("删除后预期数量为 3，实际 %d", idx.Size())
	}
	if got := idx.Search("流浪地球", 10); len(got) != 0 {
		t.Fatalf("删除后不应再命中: %v", got)
	}
}

func TestTrigramIndexConcurrentRace(t *testing.T) {
	idx := NewTrigramIndex()
	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := 0; i < 150; i++ {
				id := fmt.Sprintf("w-%d-%d", worker, i)
				idx.Upsert(id, 10000+worker*1000+i, fmt.Sprintf("三体 第%d部", i), fmt.Sprintf("Movie%d", i))
				if i%3 == 0 {
					_ = idx.Search("三体", 20)
				}
				if i%5 == 0 {
					idx.Delete(id)
				}
			}
		}(g)
	}
	wg.Wait()
}

// ---------------------------------------------------------------------------
// Lexer & QualityScore 测试
// ---------------------------------------------------------------------------

func TestParseMediaNameCases(t *testing.T) {
	cases := []struct {
		name     string
		input    string
		want     func(t *testing.T, p ParsedMedia)
	}{
		{
			name:  "标准4K杜比HDR PT官组",
			input: "Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX.DV.HDR10+.HEVC.TrueHD.7.1.Atmos-FRDS.mkv",
			want: func(t *testing.T, p ParsedMedia) {
				if p.Title != "Dune Part Two" || p.Year != 2024 {
					t.Fatalf("标题/年份错误: %q %d", p.Title, p.Year)
				}
				if p.Resolution != Res2160p || !p.DolbyVision || !p.HDR || p.VideoCodec != "HEVC" {
					t.Fatalf("画质解析错误: %+v", p)
				}
				if p.ReleaseGroup != "FRDS" || !p.IsPTGroup || !p.IsVideoFile {
					t.Fatalf("发布组/类型错误: %+v", p)
				}
			},
		},
		{
			name:  "中文连续季集范围 S01E01-E05",
			input: "三体.2023.S01E01-E05.1080p.WEB-DL.H264.AAC-OurBits.mkv",
			want: func(t *testing.T, p ParsedMedia) {
				if p.Title != "三体" || p.Year != 2023 || p.Season != 1 {
					t.Fatalf("基础信息错误: %+v", p)
				}
				if !slices.Equal(p.Episodes, []int{1, 2, 3, 4, 5}) {
					t.Fatalf("集号错误: %v", p.Episodes)
				}
				if p.Resolution != Res1080p || p.VideoCodec != "H264" || p.ReleaseGroup != "OurBits" || !p.IsPTGroup {
					t.Fatalf("参数错误: %+v", p)
				}
			},
		},
		{
			name:  "双集连写 S01E01E02",
			input: "庆余年.S01E01E02.2160p.H.265-MTeam.mp4",
			want: func(t *testing.T, p ParsedMedia) {
				if p.Title != "庆余年" || p.Season != 1 || !slices.Equal(p.Episodes, []int{1, 2}) {
					t.Fatalf("季集错误: %+v", p)
				}
				if p.Resolution != Res2160p || p.VideoCodec != "HEVC" || p.ReleaseGroup != "MTeam" || !p.IsPTGroup {
					t.Fatalf("参数错误: %+v", p)
				}
			},
		},
		{
			name:  "EP05 与 8K AV1",
			input: "星球大战.EP05.4320p.AV1-WiKi.mkv",
			want: func(t *testing.T, p ParsedMedia) {
				if p.Title != "星球大战" || !slices.Equal(p.Episodes, []int{5}) {
					t.Fatalf("标题/集号错误: %+v", p)
				}
				if p.Resolution != Res4320p || p.VideoCodec != "AV1" || p.ReleaseGroup != "WiKi" || !p.IsPTGroup {
					t.Fatalf("参数错误: %+v", p)
				}
			},
		},
		{
			name:  "中文第3集与简中特效字幕",
			input: "进击的巨人.第3集.720p.简中特效.rmvb",
			want: func(t *testing.T, p ParsedMedia) {
				if p.Title != "进击的巨人" || !slices.Equal(p.Episodes, []int{3}) {
					t.Fatalf("标题/集号错误: %+v", p)
				}
				if p.Resolution != Res720p || !p.SpecialSub || !slices.Contains(p.SubLangs, "chs") || !p.IsVideoFile {
					t.Fatalf("参数错误: %+v", p)
				}
			},
		},
		{
			name:  "动漫片头组与括号集号",
			input: "[VCB-Studio] 葬送的芙莉莲 [01][Ma10p_1080p][x265_flac].mkv",
			want: func(t *testing.T, p ParsedMedia) {
				if p.ReleaseGroup != "VCB-Studio" || p.Title != "葬送的芙莉莲" {
					t.Fatalf("片头组/标题错误: %+v", p)
				}
				if !slices.Equal(p.Episodes, []int{1}) || p.Resolution != Res1080p || p.VideoCodec != "HEVC" {
					t.Fatalf("参数错误: %+v", p)
				}
			},
		},
		{
			name:  "连续数字范围与字幕文件",
			input: "星际穿越.Interstellar.2014.1080p.BluRay.x264-CMCT.chs&eng.forced.ass",
			want: func(t *testing.T, p ParsedMedia) {
				if p.Title != "星际穿越 Interstellar" || p.Year != 2014 {
					t.Fatalf("标题/年份错误: %+v", p)
				}
				if !p.IsSubtitleFile || p.IsVideoFile || !p.SpecialSub || !p.ForcedSub {
					t.Fatalf("字幕标志错误: %+v", p)
				}
				if !slices.Contains(p.SubLangs, "chs") || !slices.Contains(p.SubLangs, "eng") || !slices.Contains(p.SubLangs, "bilingual") {
					t.Fatalf("字幕语言错误: %v", p.SubLangs)
				}
				if p.ReleaseGroup != "CMCT" || !p.IsPTGroup {
					t.Fatalf("发布组错误: %+v", p)
				}
			},
		},
		{
			name:  "01-12 连续集范围与 PT 组大小写",
			input: "某番剧.01-12.480p.H264-beAst.ts",
			want: func(t *testing.T, p ParsedMedia) {
				if len(p.Episodes) != 12 || p.Episodes[0] != 1 || p.Episodes[11] != 12 {
					t.Fatalf("连续集错误: %v", p.Episodes)
				}
				if p.Resolution != Res480p || p.ReleaseGroup != "beAst" || !p.IsPTGroup || !p.IsVideoFile {
					t.Fatalf("参数错误: %+v", p)
				}
			},
		},
		{
			name:  "片名本身是年份 1917",
			input: "1917.2019.2160p.HEVC-LemonHD.mkv",
			want: func(t *testing.T, p ParsedMedia) {
				if p.Title != "1917" || p.Year != 2019 || !p.IsPTGroup || p.ReleaseGroup != "LemonHD" {
					t.Fatalf("年份片名解析错误: %+v", p)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := ParseMediaName(tc.input)
			tc.want(t, p)
		})
	}

	// 验证全部要求列出的 PT 官组均被识别
	groups := []string{"CMCT", "WiKi", "FRDS", "CHD", "TTG", "MTeam", "OurBits", "HDSky", "PTer", "LemonHD", "beAst"}
	for _, g := range groups {
		p := ParseMediaName("Test.2024.1080p.HEVC-" + g + ".mkv")
		if !p.IsPTGroup {
			t.Fatalf("官组 %s 未被识别: %+v", g, p)
		}
	}

	// 验证画质评分单调性
	low := ParseMediaName("Movie.2024.720p.H264.mp4")
	mid := ParseMediaName("Movie.2024.1080p.HEVC-WiKi.mkv")
	high := ParseMediaName("Movie.2024.2160p.DV.HDR.HEVC-FRDS.chs.ass")
	if !(QualityScore(low) < QualityScore(mid) && QualityScore(mid) < QualityScore(high)) {
		t.Fatalf("评分顺序不符合预期: low=%d mid=%d high=%d", QualityScore(low), QualityScore(mid), QualityScore(high))
	}
}

// ---------------------------------------------------------------------------
// Fingerprint64 & FingerprintCache 测试
// ---------------------------------------------------------------------------

func TestFingerprintAndCache(t *testing.T) {
	if Fingerprint64("ab", "c") == Fingerprint64("a", "bc") {
		t.Fatalf("不同分段边界应产生不同指纹")
	}
	if Fingerprint64("dir", "100") != Fingerprint64("dir", "100") {
		t.Fatalf("相同输入指纹必须确定一致")
	}

	cache := NewFingerprintCache(128, time.Minute)
	now := time.Now()
	cache.nowFn = func() time.Time { return now }

	h := Fingerprint64("env", "v1")
	if cache.Seen("k1", h) {
		t.Fatalf("未写入前不应命中")
	}
	cache.Put("k1", h, 10*time.Second)
	if !cache.Seen("k1", h) {
		t.Fatalf("写入后应命中")
	}
	if cache.Seen("k1", h+1) {
		t.Fatalf("哈希不匹配不应命中")
	}

	// TTL 过期
	now = now.Add(11 * time.Second)
	if cache.Seen("k1", h) {
		t.Fatalf("过期后不应命中")
	}

	// 容量淘汰验证
	small := NewFingerprintCache(fpShardCount, time.Hour) // 每分片上限 1 条
	for i := 0; i < fpShardCount*4; i++ {
		key := fmt.Sprintf("item-%d", i)
		small.Put(key, Fingerprint64(key), time.Hour)
	}
	if small.Len() > fpShardCount {
		t.Fatalf("超出容量上限: got=%d max=%d", small.Len(), fpShardCount)
	}

	// 失效
	cache.Put("k2", h, time.Minute)
	cache.Invalidate("k2")
	if cache.Seen("k2", h) {
		t.Fatalf("失效后不应命中")
	}
}

// ---------------------------------------------------------------------------
// MemStore 集成与并发测试
// ---------------------------------------------------------------------------

func TestMemStoreCoreAndAsyncFlush(t *testing.T) {
	var flushedWorks atomic.Int32
	var flushedKVs atomic.Int32
	var latestKVVer atomic.Int64
	var failOnce atomic.Bool
	failOnce.Store(true)
	var changes atomic.Int32

	ms := NewMemStore(MemStoreOptions{
		FlushInterval: 200 * time.Millisecond,
		OnChange: func(entity, id string) {
			changes.Add(1)
		},
		FlushFunc: func(ctx context.Context, batch DirtyBatch) error {
			if failOnce.Swap(false) {
				return errors.New("模拟数据库瞬时抖动")
			}
			flushedWorks.Add(int32(len(batch.Works)))
			flushedKVs.Add(int32(len(batch.KVs)))
			for _, kv := range batch.KVs {
				if kv.Version > latestKVVer.Load() {
					latestKVVer.Store(kv.Version)
				}
			}
			return nil
		},
	})
	defer func() {
		_ = ms.Close(context.Background())
	}()

	ms.UpsertAccount(&Account{ID: "acct1", Username: "owner", IsOwner: true})
	ms.UpsertDrive(&Drive{ID: "drv1", AccountID: "acct1", Provider: "pan115", ProviderUID: "u1", Status: "active"})
	ms.UpsertWork(&Work{ID: "w1", AccountID: "acct1", DriveID: "drv1", MediaType: "tv", TMDBID: 210615, Title: "三体", Year: 2023, Status: "tracking"})
	ms.UpsertWork(&Work{ID: "w2", AccountID: "acct1", DriveID: "drv1", MediaType: "movie", TMDBID: 157336, Title: "星际穿越", Year: 2014, Status: "completed"})
	ms.UpsertFile(&FileNode{ID: "f1", AccountID: "acct1", DriveID: "drv1", FileID: "fid1", Name: "S01E01.mkv", Path: "/三体/S01E01.mkv", SizeBytes: 1024})
	ms.UpsertMessage(&Message{ID: "m1", AccountID: "acct1", Channel: "telegram", ConversationID: "c1", Role: "user", Content: "帮我找三体"})

	// 海报墙筛选 + RCU 快照失效
	snap1, err := ms.GetWallSnapshot(WallQuery{AccountID: "acct1", DriveID: "drv1", MediaType: "tv", Page: 1, PageSize: 20})
	if err != nil || snap1 == nil {
		t.Fatalf("获取海报墙快照失败: %v", err)
	}
	wall := ms.ListWorksWall(WallQuery{AccountID: "acct1", DriveID: "drv1", Query: "三体", Page: 1, PageSize: 20})
	if wall.Total != 1 || wall.Items[0].ID != "w1" {
		t.Fatalf("海报墙中文搜索结果错误: %+v", wall)
	}
	// 更新作品后 RCU ETag 应变化
	ms.UpsertWork(&Work{ID: "w3", AccountID: "acct1", DriveID: "drv1", MediaType: "tv", TMDBID: 1396, Title: "绝命毒师", Year: 2008, Status: "tracking"})
	snap2, err := ms.GetWallSnapshot(WallQuery{AccountID: "acct1", DriveID: "drv1", MediaType: "tv", Page: 1, PageSize: 20})
	if err != nil {
		t.Fatalf("获取更新后快照失败: %v", err)
	}
	if snap1.ETag == snap2.ETag {
		t.Fatalf("新增作品后快照 ETag 应刷新: %s", snap1.ETag)
	}

	// 活跃任务索引
	ms.UpsertJob(&Job{ID: "j1", AccountID: "acct1", DriveID: "drv1", Kind: "acquire", Status: "queued", Priority: 1})
	ms.UpsertJob(&Job{ID: "j2", AccountID: "acct1", DriveID: "drv1", Kind: "acquire", Status: "running", Priority: 10})
	ms.UpsertJob(&Job{ID: "j3", AccountID: "acct1", DriveID: "drv1", Kind: "acquire", Status: "done", Priority: 99})
	active := ms.ListActiveJobs("acct1", "drv1")
	if len(active) != 2 || active[0].ID != "j2" || active[1].ID != "j1" {
		t.Fatalf("活跃任务排序/筛选错误: %+v", active)
	}
	// 完成后应即时移出活跃索引
	ms.UpsertJob(&Job{ID: "j2", AccountID: "acct1", DriveID: "drv1", Kind: "acquire", Status: "done", Priority: 10})
	active = ms.ListActiveJobs("acct1", "drv1")
	if len(active) != 1 || active[0].ID != "j1" {
		t.Fatalf("任务完成后未从活跃索引移除: %+v", active)
	}

	// 近期事件
	base := time.Now()
	ms.AppendEvent(&Event{ID: "e1", AccountID: "acct1", Category: "notify", Kind: "info", Title: "旧通知", CreatedAt: base.Add(-2 * time.Minute)})
	ms.AppendEvent(&Event{ID: "e2", AccountID: "acct1", Category: "checkin", Kind: "ok", Title: "签到成功", CreatedAt: base.Add(-1 * time.Minute)})
	ms.AppendEvent(&Event{ID: "e3", AccountID: "acct1", Category: "notify", Kind: "ok", Title: "新通知", CreatedAt: base})
	evts := ms.ListRecentEvents("acct1", "notify", 10)
	if len(evts) != 2 || evts[0].ID != "e3" || evts[1].ID != "e1" {
		t.Fatalf("近期事件顺序或过滤错误: %+v", evts)
	}

	// KV CAS 并发竞态验证
	if ver, ok := ms.KVCAS("budget", "acct1", "daily", 1, json.RawMessage(`{"n":1}`), nil); ok || ver != 0 {
		t.Fatalf("不存在键预期 expectedVer=1 失败，实际 ver=%d ok=%v", ver, ok)
	}
	if ver, ok := ms.KVCAS("budget", "acct1", "daily", 0, json.RawMessage(`{"n":1}`), nil); !ok || ver != 1 {
		t.Fatalf("新建键预期 ver=1 ok=true，实际 ver=%d ok=%v", ver, ok)
	}
	var wins atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			if _, ok := ms.KVCAS("budget", "acct1", "daily", 1, json.RawMessage(fmt.Sprintf(`{"w":%d}`, id)), nil); ok {
				wins.Add(1)
			}
		}(i)
	}
	wg.Wait()
	if wins.Load() != 1 {
		t.Fatalf("CAS 竞争预期仅 1 个协程成功，实际 %d 个", wins.Load())
	}

	// 触发一次失败后再次 FlushNow，确认脏数据被保留重试且不丢失
	_ = ms.FlushNow(context.Background())
	if err := ms.FlushNow(context.Background()); err != nil {
		t.Fatalf("第二次 FlushNow 应成功: %v", err)
	}
	if flushedWorks.Load() != 3 {
		t.Fatalf("预期冲刷 3 条作品（失败重试不得丢失），实际 %d", flushedWorks.Load())
	}
	if flushedKVs.Load() != 1 || latestKVVer.Load() != 2 {
		t.Fatalf("同一主键 KV 失败回滚合并后应去重保留最新版本 2（共 1 条），实际 count=%d ver=%d", flushedKVs.Load(), latestKVVer.Load())
	}
	if changes.Load() == 0 {
		t.Fatalf("预期触发同步 OnChange 回调")
	}
}

func TestMemStoreDirtyBatchDedupAndCap(t *testing.T) {
	older := DirtyBatch{
		Accounts:       []*Account{{ID: "a1", Username: "old"}, {ID: "a2", Username: "keep"}},
		Works:          []*Work{{ID: "w1", Title: "old"}, {ID: "w2", Title: "to_delete"}},
		DeletedWorkIDs: []string{"w3"},
		KVs: []*KVEntry{
			{Namespace: "ns", AccountID: "", Key: "k1", Val: json.RawMessage(`1`), Version: 1},
			{Namespace: "ns", AccountID: "", Key: "k2", Val: json.RawMessage(`2`), Version: 1},
		},
	}
	newer := DirtyBatch{
		Accounts:       []*Account{{ID: "a1", Username: "new"}},
		Works:          []*Work{{ID: "w1", Title: "new"}, {ID: "w3", Title: "recreated"}},
		DeletedWorkIDs: []string{"w2"},
		KVs: []*KVEntry{
			{Namespace: "ns", AccountID: "", Key: "k1", Val: json.RawMessage(`9`), Version: 2},
		},
		DeletedKVKeys: []KVKey{{Namespace: "ns", AccountID: "", Key: "k2"}},
	}

	merged := mergeDirtyBatchesWithCap(older, newer, 100)
	if len(merged.Accounts) != 2 || merged.Accounts[1].ID != "a1" || merged.Accounts[1].Username != "new" {
		t.Fatalf("账号去重合并未保留最新值: %+v", merged.Accounts)
	}
	if len(merged.Works) != 2 || merged.Works[0].ID != "w1" || merged.Works[0].Title != "new" || merged.Works[1].ID != "w3" {
		t.Fatalf("作品去重及删除消解结果异常: %+v", merged.Works)
	}
	if !slices.Equal(merged.DeletedWorkIDs, []string{"w2"}) {
		t.Fatalf("被重建的 w3 不应保留在 DeletedWorkIDs，实际: %v", merged.DeletedWorkIDs)
	}
	if len(merged.KVs) != 1 || merged.KVs[0].Key != "k1" || merged.KVs[0].Version != 2 {
		t.Fatalf("KV 去重及删除消解结果异常: %+v", merged.KVs)
	}
	if len(merged.DeletedKVKeys) != 1 || merged.DeletedKVKeys[0].Key != "k2" {
		t.Fatalf("DeletedKVKeys 应保留 k2，实际: %+v", merged.DeletedKVKeys)
	}

	// 验证超过安全上限时自动保留最新记录，防止 OOM
	var many []*Work
	for i := 0; i < 20; i++ {
		many = append(many, &Work{ID: fmt.Sprintf("w-%02d", i), Title: fmt.Sprintf("T%d", i)})
	}
	capped := mergeDirtyBatchesWithCap(DirtyBatch{Works: many[:10]}, DirtyBatch{Works: many[10:]}, 5)
	if len(capped.Works) != 5 || capped.Works[0].ID != "w-15" || capped.Works[4].ID != "w-19" {
		t.Fatalf("安全上限裁剪不符合预期: %+v", capped.Works)
	}
}

func TestMemStoreMarkAllEventsReadAndPutKVNoDrop(t *testing.T) {
	var mu sync.Mutex
	var flushedEvents []*Event
	ms := NewMemStore(MemStoreOptions{
		FlushInterval: time.Hour,
		FlushFunc: func(ctx context.Context, batch DirtyBatch) error {
			mu.Lock()
			flushedEvents = append(flushedEvents, batch.Events...)
			mu.Unlock()
			return nil
		},
	})
	defer func() { _ = ms.Close(context.Background()) }()

	ms.AppendEvent(&Event{ID: "e1", AccountID: "acct1", Category: "notify", Title: "消息1", Read: false})
	ms.AppendEvent(&Event{ID: "e2", AccountID: "acct1", Category: "checkin", Title: "签到", Read: false})
	if err := ms.FlushNow(context.Background()); err != nil {
		t.Fatalf("首次 FlushNow 失败: %v", err)
	}
	mu.Lock()
	flushedEvents = nil
	mu.Unlock()

	if n := ms.MarkAllEventsRead("acct1", "notify"); n != 1 {
		t.Fatalf("预期标记 1 条已读，实际 %d", n)
	}
	if err := ms.FlushNow(context.Background()); err != nil {
		t.Fatalf("标记已读后 FlushNow 失败: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(flushedEvents) != 1 || flushedEvents[0].ID != "e1" || !flushedEvents[0].Read {
		t.Fatalf("MarkAllEventsRead 未将已读事件同步进入脏队列: %+v", flushedEvents)
	}

	// 高并发 PutKV 写入同一键，验证最终版本号严格等于总写次数（零丢写）
	const writers = 16
	const perWriter = 25
	var wg sync.WaitGroup
	for g := 0; g < writers; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < perWriter; i++ {
				ms.PutKV(&KVEntry{
					Namespace: "hot",
					AccountID: "acct1",
					Key:       "counter",
					Val:       json.RawMessage(fmt.Sprintf(`{"g":%d,"i":%d}`, id, i)),
				})
			}
		}(g)
	}
	wg.Wait()
	kv, ok := ms.KVGet("hot", "acct1", "counter")
	if !ok || kv.Version != int64(writers*perWriter) {
		t.Fatalf("高并发 PutKV 存在丢写：ok=%v ver=%d want=%d", ok, kv.Version, writers*perWriter)
	}
}

func TestMemStoreDeleteKVPrefixAndSessionsByAccount(t *testing.T) {
	var deletedKeys []KVKey
	ms := NewMemStore(MemStoreOptions{
		FlushInterval: time.Hour,
		FlushFunc: func(ctx context.Context, batch DirtyBatch) error {
			deletedKeys = append(deletedKeys, batch.DeletedKVKeys...)
			return nil
		},
	})
	defer func() { _ = ms.Close(context.Background()) }()

	// 写入前缀 KV 与多账号会话
	ms.PutKV(&KVEntry{Namespace: "cache", AccountID: "acct1", Key: "tmp_a", Val: json.RawMessage(`1`)})
	ms.PutKV(&KVEntry{Namespace: "cache", AccountID: "acct1", Key: "tmp_b", Val: json.RawMessage(`2`)})
	ms.PutKV(&KVEntry{Namespace: "cache", AccountID: "acct1", Key: "keep_c", Val: json.RawMessage(`3`)})

	ms.PutKV(&KVEntry{Namespace: "session", AccountID: "", Key: "sess_1", Val: json.RawMessage(`{"accountId":"acct1","sessionId":"sess_1"}`)})
	ms.PutKV(&KVEntry{Namespace: "session", AccountID: "", Key: "sess_2", Val: json.RawMessage(`{"accountId":"acct1","sessionId":"sess_2"}`)})
	ms.PutKV(&KVEntry{Namespace: "session", AccountID: "", Key: "sess_other", Val: json.RawMessage(`{"accountId":"acct2","sessionId":"sess_other"}`)})

	if !ms.DeleteKV("cache", "acct1", "tmp_a") {
		t.Fatal("DeleteKV 删除 tmp_a 失败")
	}
	if n := ms.DeleteKVByPrefix("cache", "acct1", "tmp_"); n != 1 {
		t.Fatalf("DeleteKVByPrefix 预期删除剩余 1 条 tmp_b，实际 %d", n)
	}
	if _, ok := ms.KVGet("cache", "acct1", "keep_c"); !ok {
		t.Fatal("非匹配前缀 keep_c 不应被误删")
	}

	if n := ms.DeleteSessionsByAccount("acct1"); n != 2 {
		t.Fatalf("DeleteSessionsByAccount 预期清除 acct1 的 2 条会话，实际 %d", n)
	}
	if _, ok := ms.KVGet("session", "", "sess_1"); ok {
		t.Fatal("sess_1 应已被删除")
	}
	if _, ok := ms.KVGet("session", "", "sess_other"); !ok {
		t.Fatal("其他账号会话 sess_other 不应受影响")
	}

	if err := ms.FlushNow(context.Background()); err != nil {
		t.Fatalf("FlushNow 失败: %v", err)
	}
	if len(deletedKeys) != 4 {
		t.Fatalf("脏删除队列应包含 4 条待同步删 PG 的 KVKey，实际 %d: %+v", len(deletedKeys), deletedKeys)
	}
}

// ---------------------------------------------------------------------------
// 微基准测试（Benchmarks）
// ---------------------------------------------------------------------------

func build10kMemStore() *MemStore {
	ms := NewMemStore(MemStoreOptions{})
	base := time.Now()
	for i := 0; i < 10000; i++ {
		title := fmt.Sprintf("测试影片-%d", i)
		orig := fmt.Sprintf("Test Movie %d", i)
		if i%500 == 0 {
			title = fmt.Sprintf("三体 第%d部", i/500+1)
			orig = fmt.Sprintf("Three-Body Part %d", i/500+1)
		} else if i%200 == 0 {
			title = fmt.Sprintf("流浪地球 %d", i/200+1)
			orig = "The Wandering Earth"
		}
		mediaType := "movie"
		if i%3 == 0 {
			mediaType = "tv"
		}
		ms.UpsertWork(&Work{
			ID:            "w-" + strconv.Itoa(i),
			AccountID:     "acct1",
			DriveID:       "drv1",
			MediaType:     mediaType,
			TMDBID:        100000 + i,
			Title:         title,
			OriginalTitle: orig,
			Year:          1990 + (i % 36),
			Status:        "tracking",
			UpdatedAt:     base.Add(-time.Duration(i) * time.Second),
		})
	}
	return ms
}

func BenchmarkWall10kPagination(b *testing.B) {
	ms := build10kMemStore()
	q := WallQuery{AccountID: "acct1", DriveID: "drv1", MediaType: "movie", Page: 2, PageSize: 40}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res := ms.ListWorksWall(q)
		if len(res.Items) != 40 {
			b.Fatalf("分页数量异常: %d", len(res.Items))
		}
	}
}

func BenchmarkTrigramSearch10kSanTi(b *testing.B) {
	ms := build10kMemStore()
	p := ms.getOrCreatePartition(AccountDriveKey{AccountID: "acct1", DriveID: "drv1"})
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		hits := p.trigram.Search("三体", 40)
		if len(hits) == 0 {
			b.Fatalf("预期命中 '三体'")
		}
	}
}

func BenchmarkRCUHTTPWrite(b *testing.B) {
	ms := build10kMemStore()
	snap, err := ms.GetWallSnapshot(WallQuery{AccountID: "acct1", DriveID: "drv1", Page: 1, PageSize: 40})
	if err != nil {
		b.Fatalf("构建快照失败: %v", err)
	}
	reqJSON := httptest.NewRequest(http.MethodGet, "/api/library/wall", nil)
	reqGzip := httptest.NewRequest(http.MethodGet, "/api/library/wall", nil)
	reqGzip.Header.Set("Accept-Encoding", "gzip")
	req304 := httptest.NewRequest(http.MethodGet, "/api/library/wall", nil)
	req304.Header.Set("If-None-Match", snap.ETag)

	b.Run("JSON", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			rec := httptest.NewRecorder()
			snap.WriteHTTP(rec, reqJSON)
		}
	})
	b.Run("Gzip", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			rec := httptest.NewRecorder()
			snap.WriteHTTP(rec, reqGzip)
		}
	})
	b.Run("304", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			rec := httptest.NewRecorder()
			snap.WriteHTTP(rec, req304)
		}
	})
}

func BenchmarkParseMediaName(b *testing.B) {
	const sample = "Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX.DV.HDR10+.HEVC.TrueHD.7.1.Atmos-FRDS.mkv"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		p := ParseMediaName(sample)
		if p.Resolution != Res2160p {
			b.Fatalf("解析异常: %+v", p)
		}
	}
}

func BenchmarkFingerprintShortCircuit(b *testing.B) {
	cache := NewFingerprintCache(65536, time.Minute)
	h := Fingerprint64("acct1", "drv1", "dir_1001", "2026-12-26")
	cache.Put("dir_1001", h, time.Minute)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		cur := Fingerprint64("acct1", "drv1", "dir_1001", "2026-12-26")
		if !cache.Seen("dir_1001", cur) {
			b.Fatalf("预期命中短路缓存")
		}
	}
}

func TestMemStoreHydrateProducesNoDirtyAndKeepsConcurrentWrites(t *testing.T) {
	var flushed []DirtyBatch
	ms := NewMemStore(MemStoreOptions{
		FlushInterval: 10 * time.Second,
		FlushFunc: func(_ context.Context, b DirtyBatch) error {
			flushed = append(flushed, b)
			return nil
		},
	})
	defer func() { _ = ms.Close(context.Background()) }()

	now := time.Now()
	ms.HydrateAccount(&Account{ID: "a_hyd", Username: "u_hyd", CreatedAt: now, UpdatedAt: now})
	ms.HydrateDrive(&Drive{ID: "d_hyd", AccountID: "a_hyd", Provider: "pan115", ProviderUID: "1", CreatedAt: now, UpdatedAt: now})
	ms.HydrateWork(&Work{ID: "w_hyd", AccountID: "a_hyd", DriveID: "d_hyd", MediaType: "tv", TMDBID: 100, Title: "三体", CreatedAt: now, UpdatedAt: now})
	ms.HydrateFile(&FileNode{ID: "f_hyd", AccountID: "a_hyd", DriveID: "d_hyd", FileID: "fid1", Path: "/a.mkv", Name: "a.mkv", UpdatedAt: now})
	ms.HydrateJob(&Job{ID: "j_hyd", AccountID: "a_hyd", Kind: "scan", Status: "queued", StartedAt: now, UpdatedAt: now})
	ms.HydrateEvent(&Event{ID: "e_hyd", AccountID: "a_hyd", Category: "notification", Kind: "info", CreatedAt: now})
	ms.HydrateMessage(&Message{ID: "m_hyd", AccountID: "a_hyd", Channel: "assistant", ConversationID: "c1", Role: "user", Content: "hi", CreatedAt: now, UpdatedAt: now})
	ms.HydrateKV(&KVEntry{Namespace: "app_setting", AccountID: "", Key: "k_hyd", Val: json.RawMessage(`"v"`), Version: 3, UpdatedAt: now})

	if err := ms.FlushNow(context.Background()); err != nil {
		t.Fatalf("FlushNow 失败: %v", err)
	}
	if len(flushed) != 0 {
		t.Fatalf("Hydrate* 不应产生任何脏批次，实际刷盘 %d 次", len(flushed))
	}
	if kv, ok := ms.KVGet("app_setting", "", "k_hyd"); !ok || kv.Version != 3 {
		t.Fatalf("HydrateKV 未保留版本或未加载: ok=%v kv=%+v", ok, kv)
	}
	ms.UpsertAccount(&Account{ID: "a_live", Username: "u_live", CreatedAt: now, UpdatedAt: now})
	ms.HydrateAccount(&Account{ID: "a_hyd2", Username: "u_hyd2", CreatedAt: now, UpdatedAt: now})
	if err := ms.FlushNow(context.Background()); err != nil {
		t.Fatalf("FlushNow 失败: %v", err)
	}
	if len(flushed) != 1 || len(flushed[0].Accounts) != 1 || flushed[0].Accounts[0].ID != "a_live" {
		t.Fatalf("Hydrate 不得吞掉并发业务脏写入，实际: %+v", flushed)
	}
}
