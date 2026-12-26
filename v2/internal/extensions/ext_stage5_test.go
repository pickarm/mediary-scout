package extensions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type roundTripFunc func(req *http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func TestPan115ZeroOutboundAndManualConfirm(t *testing.T) {
	var httpCalls atomic.Int32
	client := &http.Client{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			httpCalls.Add(1)
			return nil, errors.New("严禁发起任何 115 外呼请求")
		}),
	}
	fixedNow := time.Date(2026, 12, 26, 1, 30, 0, 0, time.UTC) // 上海时间 09:30
	svc := NewCheckinService(CheckinServiceConfig{
		TimeZone:   "Asia/Shanghai",
		HTTPClient: client,
		Now:        func() time.Time { return fixedNow },
		EnabledChannels: map[CheckinChannelID]bool{
			ChannelPan115: true, // 即便外部误传 true，也必须强制禁用
		},
	})

	rec, err := svc.RunCheckin(context.Background(), "acct_1", ChannelPan115)
	if !errors.Is(err, ErrPan115RiskBlocked) {
		t.Fatalf("期望返回 ErrPan115RiskBlocked，实际: %v", err)
	}
	if httpCalls.Load() != 0 {
		t.Fatalf("115 自动签到触发了 %d 次 HTTP 请求，违反零外呼硬红线", httpCalls.Load())
	}
	if rec.Status != CheckinStatusSkipped || !rec.BlockedByRiskPolicy {
		t.Fatalf("115 记录状态异常: %+v", rec)
	}
	if rec.ManualExternalURL != Pan115CheckinOfficialURL {
		t.Fatalf("115 应返回官方签到链接，实际: %q", rec.ManualExternalURL)
	}

	manual := svc.ConfirmManual115("acct_1", "已领取 115 枫叶")
	if httpCalls.Load() != 0 {
		t.Fatalf("115 手动确认触发了 %d 次 HTTP 请求，违反零外呼硬红线", httpCalls.Load())
	}
	if manual.Status != CheckinStatusManualConfirmed {
		t.Fatalf("手动确认状态应为 manual_confirmed，实际: %s", manual.Status)
	}
	if manual.ManualExternalURL != Pan115CheckinOfficialURL {
		t.Fatalf("手动确认应返回官方链接，实际: %q", manual.ManualExternalURL)
	}

	cal := svc.BuildCalendar("acct_1", 14)
	for _, ch := range cal.Channels {
		if ch.ID == ChannelPan115 && ch.Enabled {
			t.Fatalf("115 渠道在日历元数据中必须强制 Enabled=false")
		}
	}
	if cal.Summary.TotalSuccessToday != 1 {
		t.Fatalf("手动确认后今日成功数应为 1，实际: %d", cal.Summary.TotalSuccessToday)
	}
}

func TestCheckinRehearsalAndProviders(t *testing.T) {
	var rehearsalCalls atomic.Int32
	rehearsalClient := &http.Client{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			rehearsalCalls.Add(1)
			return nil, errors.New("演练模式禁止外呼")
		}),
	}
	rehearsalSvc := NewCheckinService(CheckinServiceConfig{
		RehearsalMode: true,
		HTTPClient:    rehearsalClient,
		HDHive: &HDHiveCheckinConfig{
			Enabled:     true,
			BaseURL:     "https://hdhive.example.test",
			AccessToken: "secret-tok",
		},
	})
	rec, err := rehearsalSvc.RunCheckin(context.Background(), "acct_r", ChannelHDHive)
	if !errors.Is(err, ErrCheckinRehearsalBlocked) {
		t.Fatalf("演练模式应返回 ErrCheckinRehearsalBlocked，实际: %v", err)
	}
	if rehearsalCalls.Load() != 0 || rec.Status != CheckinStatusSkipped {
		t.Fatalf("演练模式拦截失败: calls=%d status=%s", rehearsalCalls.Load(), rec.Status)
	}

	// 启动模拟服务器测试 HDHive、聚影（含幸运奖池）与夸克签到
	var mu sync.Mutex
	var hits []string
	var quarkSignCalled atomic.Int32
	quarkAlready := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits = append(hits, r.Method+" "+r.URL.Path)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/open/checkin":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{"points": 15, "streak": 7},
			})
		case "/api/csrf/":
			_ = json.NewEncoder(w).Encode(map[string]any{"csrfToken": "csrf123"})
		case "/api/app/login/":
			_ = json.NewEncoder(w).Encode(map[string]any{"token": "jy-tok"})
		case "/api/app/checkin/do/":
			_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"points": 10}})
		case "/api/app/checkin/lucky/":
			_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"points": 5}})
		case "/1/clouddrive/capacity/growth/info":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"cap_sign": map[string]any{
						"sign_daily":        quarkAlready,
						"sign_daily_reward": 104857600,
					},
				},
			})
		case "/1/clouddrive/capacity/growth/sign":
			quarkSignCalled.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"sign_daily_reward": 209715200,
					"sign_progress":     3,
					"sign_target":       7,
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// 验证夸克抓包参数解析保留 Base64 '+'
	qp, err := ParseQuarkCheckinInput("https://drive-m.quark.cn/1/clouddrive/capacity/growth/info?kps=abc+def==&sign=sig/1+2&vcode=vc99&fr=pc")
	if err != nil {
		t.Fatalf("夸克参数解析失败: %v", err)
	}
	if qp.KPS != "abc+def==" || qp.Sign != "sig/1+2" {
		t.Fatalf("夸克 Base64 字符被破坏: %+v", qp)
	}

	svc := NewCheckinService(CheckinServiceConfig{
		TimeZone:   "Asia/Shanghai",
		HTTPClient: srv.Client(),
		HDHive: &HDHiveCheckinConfig{
			Enabled:     true,
			BaseURL:     srv.URL,
			AccessToken: "hd-secret",
		},
		JuYing: &JuYingCheckinConfig{
			Enabled:      true,
			BaseURL:      srv.URL,
			Username:     "tester",
			Password:     "jy-pass",
			IncludeLucky: true,
		},
		Quark: &QuarkCheckinConfig{
			Enabled: true,
			BaseURL: srv.URL,
			Params:  qp,
		},
	})

	hd, err := svc.RunCheckin(context.Background(), "u1", ChannelHDHive)
	if err != nil || hd.Status != CheckinStatusSuccess || !strings.Contains(hd.RewardSummary, "+15 积分") {
		t.Fatalf("HDHive 签到异常: err=%v rec=%+v", err, hd)
	}
	jy, err := svc.RunCheckin(context.Background(), "u1", ChannelJuYing)
	if err != nil || jy.Status != CheckinStatusSuccess || !strings.Contains(jy.RewardSummary, "+10 积分") || !strings.Contains(jy.RewardSummary, "幸运奖池 +5 积分") {
		t.Fatalf("聚影签到异常: err=%v rec=%+v", err, jy)
	}
	qk, err := svc.RunCheckin(context.Background(), "u1", ChannelQuark)
	if err != nil || qk.Status != CheckinStatusSuccess || !strings.Contains(qk.RewardSummary, "+200 MB") || quarkSignCalled.Load() != 1 {
		t.Fatalf("夸克签到异常: err=%v rec=%+v signCalls=%d", err, qk, quarkSignCalled.Load())
	}

	// 已签到短路
	quarkAlready = true
	qk2, _ := svc.RunCheckin(context.Background(), "u1", ChannelQuark)
	if qk2.Status != CheckinStatusAlreadyCheckedIn || quarkSignCalled.Load() != 1 {
		t.Fatalf("夸克已签到短路失败: rec=%+v signCalls=%d", qk2, quarkSignCalled.Load())
	}
}

func TestCheckinCalendar14DaysAndStreak(t *testing.T) {
	now := time.Date(2026, 12, 26, 2, 0, 0, 0, time.UTC) // 上海 2026-12-26
	svc := NewCheckinService(CheckinServiceConfig{
		TimeZone: "Asia/Shanghai",
		Now:      func() time.Time { return now },
	})
	// 连续 3 天（23、24、25），今日尚未打卡 → 锚点为昨日，连签应为 3
	for _, d := range []string{"2026-12-23", "2026-12-24", "2026-12-25"} {
		svc.SeedRecord(CheckinLogRecord{
			ID:          "seed_" + d,
			AccountID:   "acct_cal",
			Channel:     ChannelHDHive,
			CheckinDate: d,
			Status:      CheckinStatusSuccess,
		})
	}
	cal := svc.BuildCalendar("acct_cal", 14)
	if cal.Days != 14 || len(cal.Dates) != 14 {
		t.Fatalf("日历天数应为 14，实际: %d/%d", cal.Days, len(cal.Dates))
	}
	if cal.Dates[0].Date != "2026-12-13" || cal.Dates[13].Date != "2026-12-26" {
		t.Fatalf("14 天窗口起止日期错误: %s .. %s", cal.Dates[0].Date, cal.Dates[13].Date)
	}
	if cal.Summary.StreakDaysByChannel[ChannelHDHive] != 3 {
		t.Fatalf("HDHive 锚点昨日连签应为 3，实际: %d", cal.Summary.StreakDaysByChannel[ChannelHDHive])
	}
}

func TestDoubanFrodoMapCacheDedupAndRehearsal(t *testing.T) {
	var frodoCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		frodoCalls.Add(1)
		if r.URL.Query().Get("_sig") == "" || r.URL.Query().Get("apiKey") == "" {
			t.Errorf("Frodo 请求缺少签名参数: %s", r.URL.RawQuery)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"items": []any{
				map[string]any{
					"type_name": "电视剧",
					"target": map[string]any{
						"id":            "35789123",
						"type":          "tv",
						"title":         "怪奇物语 第四季",
						"year":          "2022",
						"card_subtitle": "2022 / 美国 / 科幻",
						"rating":        map[string]any{"value": 9.2, "count": 1000},
					},
				},
			},
		})
	}))
	defer srv.Close()

	now := time.Date(2026, 12, 26, 2, 0, 0, 0, time.UTC)
	svc := NewDoubanSyncService(srv.Client(), func() time.Time { return now })
	svc.SetFrodoBaseURLForTest(srv.URL)

	res1, _ := svc.SearchFrodo(context.Background(), "怪奇物语", 10)
	res2, _ := svc.SearchFrodo(context.Background(), "怪奇物语", 10)
	if len(res1) != 1 || len(res2) != 1 || frodoCalls.Load() != 1 {
		t.Fatalf("Frodo 搜索缓存未生效: len1=%d len2=%d calls=%d", len(res1), len(res2), frodoCalls.Load())
	}
	if res1[0].CleanTitle != "怪奇物语" || res1[0].SeasonNumber != 4 {
		t.Fatalf("分季标题解析错误: %+v", res1[0])
	}

	// RSS 解析
	rss := []byte(`<rss><channel><item><title>想看 三体</title><link>https://movie.douban.com/subject/26647087/</link><pubDate>Sat, 26 Dec 2026 00:00:00 GMT</pubDate><description>2023 全30集</description></item></channel></rss>`)
	rssItems, err := ParseDoubanWishRSS(rss)
	if err != nil || len(rssItems) != 1 || rssItems[0].DoubanID != "26647087" || rssItems[0].MediaTypeHint != "tv" {
		t.Fatalf("RSS 解析异常: err=%v items=%+v", err, rssItems)
	}

	// douban_tmdb_map 缓存命中与跨账号去重
	var resolveCalls, enqueueCalls atomic.Int32
	items := []DoubanWishItem{
		{DoubanID: "26647087", Title: "三体", Year: 2023, MediaTypeHint: "tv"},
		{DoubanID: "35789123", Title: "怪奇物语 第四季", Year: 2022, MediaTypeHint: "tv"},
	}
	sum1, err := svc.SyncWishItems(context.Background(), "acct_a", items, DoubanSyncOptions{
		ResolveTMDB: func(ctx context.Context, item DoubanWishItem) (*DoubanTMDBMapRecord, error) {
			resolveCalls.Add(1)
			return &DoubanTMDBMapRecord{
				DoubanID:  item.DoubanID,
				MediaType: "tv",
				TMDBID:    10000 + int(resolveCalls.Load()),
				Title:     item.Title,
			}, nil
		},
		Enqueue: func(ctx context.Context, accountID string, mapped DoubanTMDBMapRecord, item DoubanWishItem) (DoubanSyncStatus, string, error) {
			enqueueCalls.Add(1)
			return DoubanSyncQueued, "run_1", nil
		},
	})
	if err != nil || sum1.Queued != 2 || resolveCalls.Load() != 2 || enqueueCalls.Load() != 2 {
		t.Fatalf("首次同步异常: err=%v sum=%+v resolve=%d enqueue=%d", err, sum1, resolveCalls.Load(), enqueueCalls.Load())
	}

	// 同账号重复同步全部去重
	sumDup, _ := svc.SyncWishItems(context.Background(), "acct_a", items, DoubanSyncOptions{})
	if sumDup.SkippedDuplicate != 2 || sumDup.Queued != 0 {
		t.Fatalf("同账号去重失败: %+v", sumDup)
	}

	// 另一账号演练模式同步：命中 douban_tmdb_map 缓存（resolve 不再增加），且跳过真实入队写入
	sumReh, _ := svc.SyncWishItems(context.Background(), "acct_b", items, DoubanSyncOptions{
		RehearsalMode: true,
		ResolveTMDB: func(ctx context.Context, item DoubanWishItem) (*DoubanTMDBMapRecord, error) {
			resolveCalls.Add(1)
			return nil, errors.New("不应重复调用解析器")
		},
		Enqueue: func(ctx context.Context, accountID string, mapped DoubanTMDBMapRecord, item DoubanWishItem) (DoubanSyncStatus, string, error) {
			enqueueCalls.Add(1)
			return DoubanSyncQueued, "run_bad", nil
		},
	})
	if sumReh.CacheHits != 2 || sumReh.SkippedRehearsal != 2 || resolveCalls.Load() != 2 || enqueueCalls.Load() != 2 {
		t.Fatalf("缓存命中或演练拦截失败: sum=%+v resolve=%d enqueue=%d", sumReh, resolveCalls.Load(), enqueueCalls.Load())
	}
}

func TestAuditShowsMissingBlockAndRehearsalAndSanitize(t *testing.T) {
	var httpCalls atomic.Int32
	client := NewAuditClient(&http.Client{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			httpCalls.Add(1)
			return nil, errors.New("不应该发出请求")
		}),
	}, false)

	for _, bad := range []string{
		"/Shows/Missing",
		"/shows/missing?UserId=1",
		"/emby/SHOWS/MISSING/",
		"/Shows/%4dissing",
		"/%53hows/Missing",
		"/Shows//Missing",
		"/Shows/%254dissing",
		"/Shows/foo/../Missing",
		"/Shows/%ZZissing",
		"/Shows/Missing?a=1#frag",
	} {
		_, err := client.RequestJSON(context.Background(), AuditServerEmby, "http://127.0.0.1:8096", "super-secret-api-key", bad)
		if !errors.Is(err, ErrShowsMissingBlocked) {
			t.Fatalf("路径 %s 必须物理拦截并返回 ErrShowsMissingBlocked，实际: %v", bad, err)
		}
	}
	if httpCalls.Load() != 0 {
		t.Fatalf("/Shows/Missing 物理拦截失败，竟发出 %d 次请求", httpCalls.Load())
	}

	// 演练模式返回 403 语义
	rehClient := NewAuditClient(client.HTTPClient, true)
	_, err := rehClient.RequestJSON(context.Background(), AuditServerJellyfin, "http://127.0.0.1:8096", "k12345", "/Items")
	var auditErr *AuditError
	if !errors.As(err, &auditErr) || auditErr.Status != http.StatusForbidden {
		t.Fatalf("演练模式应返回 403 AuditError，实际: %v", err)
	}

	// apiKey 强制脱敏（含 URL 编码与请求头风格）
	rawKey := "emby+key/987654"
	dirtyErr := errors.New("GET failed api_key=" + rawKey + " enc=" + url.QueryEscape(rawKey) + " X-Emby-Token: tok999 Authorization: Bearer bbb123")
	clean := SanitizeAuditError(dirtyErr, rawKey)
	for _, leak := range []string{rawKey, url.QueryEscape(rawKey), "tok999", "bbb123"} {
		if strings.Contains(clean, leak) {
			t.Fatalf("脱敏失败，残留敏感串 %q，输出: %s", leak, clean)
		}
	}
}

func TestAuditScanVirtualFilterAndMultiSourceQualityAndProtection(t *testing.T) {
	var seenEpisodeVirtualParam, seenMovieVirtualParam bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		itemType := q.Get("IncludeItemTypes")
		w.Header().Set("Content-Type", "application/json")
		switch itemType {
		case "Series":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"TotalRecordCount": 1,
				"Items": []any{
					map[string]any{
						"Id":             "s1",
						"Name":           "测试剧集",
						"ProductionYear": 2024,
						"ProviderIds":    map[string]any{"Tmdb": "999"},
					},
				},
			})
		case "Episode":
			seenEpisodeVirtualParam = q.Get("IsVirtualItem") == "false"
			_ = json.NewEncoder(w).Encode(map[string]any{
				"TotalRecordCount": 3,
				"Items": []any{
					// 真实存在集：无视频尺寸，靠多源文件名回退取最高档位 2160p(4→4) 与最大体积
					map[string]any{
						"Id":                "e1",
						"SeriesId":          "s1",
						"ParentIndexNumber": 1,
						"IndexNumber":       1,
						"LocationType":      "FileSystem",
						"IsMissing":         false,
						"MediaSources": []any{
							map[string]any{"Path": "/tv/Show.S01E01.720p.mkv", "Size": 1000},
							map[string]any{"Path": "/tv/Show.S01E01.2160p.FRDS.mkv", "Size": 5000},
						},
					},
					// 必须硬过滤 Virtual
					map[string]any{
						"Id":                "e2",
						"SeriesId":          "s1",
						"ParentIndexNumber": 1,
						"IndexNumber":       2,
						"LocationType":      "Virtual",
					},
					// 必须硬过滤 IsMissing
					map[string]any{
						"Id":                "e3",
						"SeriesId":          "s1",
						"ParentIndexNumber": 1,
						"IndexNumber":       3,
						"LocationType":      "FileSystem",
						"IsMissing":         true,
					},
				},
			})
		case "Movie":
			seenMovieVirtualParam = q.Get("IsVirtualItem") == "false"
			_ = json.NewEncoder(w).Encode(map[string]any{
				"TotalRecordCount": 3,
				"Items": []any{
					map[string]any{
						"Id":           "m1",
						"Name":         "普通电影.1080p",
						"ProviderIds":  map[string]any{"tmdb": "101"},
						"LocationType": "FileSystem",
						"MediaSources": []any{
							map[string]any{"Path": "/movies/Normal.1080p.mkv", "Size": 2000},
						},
					},
					// 虚拟电影必须过滤
					map[string]any{
						"Id":           "m_virt",
						"Name":         "虚拟占位电影",
						"ProviderIds":  map[string]any{"tmdb": "102"},
						"LocationType": "Virtual",
					},
					// 含特效标题字幕流（非 ass/ssa codec）必须保护
					map[string]any{
						"Id":           "m_fx",
						"Name":         "字幕保护电影.1080p",
						"ProviderIds":  map[string]any{"tmdb": "103"},
						"LocationType": "FileSystem",
						"MediaSources": []any{
							map[string]any{
								"Path": "/movies/FxSub.1080p.mkv",
								"Size": 3000,
								"MediaStreams": []any{
									map[string]any{"Type": "Subtitle", "Codec": "pgs", "DisplayTitle": "简繁特效双语"},
								},
							},
						},
					},
				},
			})
		}
	}))
	defer srv.Close()

	client := NewAuditClient(srv.Client(), false)
	snap, err := client.ScanInventory(context.Background(), AuditServerEmby, srv.URL, "secret-key", nil)
	if err != nil {
		t.Fatalf("扫描库存失败: %v", err)
	}
	if !seenEpisodeVirtualParam || !seenMovieVirtualParam {
		t.Fatalf("Episode/Movie 查询必须带 IsVirtualItem=false: ep=%v mv=%v", seenEpisodeVirtualParam, seenMovieVirtualParam)
	}
	if snap.EpisodeCount != 1 || snap.MovieCount != 2 {
		t.Fatalf("Virtual/IsMissing 过滤失败: ep=%d mv=%d", snap.EpisodeCount, snap.MovieCount)
	}
	ep1 := snap.Series[0].Episodes[0]
	if ep1.Quality.ResolutionRank != 4 || ep1.Quality.SizeBytes != 5000 || !ep1.Quality.IsPT || !ep1.Quality.Protected {
		t.Fatalf("多源最高分辨率/最大体积/PT保护判定异常: %+v", ep1.Quality)
	}

	// 显式核验文件名回退等级映射 0..5 -> 1..5
	cases := []struct {
		policy int
		want   int
	}{{0, 1}, {1, 2}, {2, 3}, {3, 3}, {4, 4}, {5, 5}}
	for _, tc := range cases {
		_, got := MapPolicyResolutionToAuditRank(tc.policy)
		if got != tc.want {
			t.Fatalf("策略等级 %d 应映射至审计等级 %d，实际 %d", tc.policy, tc.want, got)
		}
	}

	// 验证 ASS/SSA 字幕流保护
	assItem := ExtractQualityFromMediaItem(map[string]any{
		"Path": "/tv/Anime.1080p.mkv",
		"MediaSources": []any{
			map[string]any{
				"MediaStreams": []any{
					map[string]any{"Type": "Subtitle", "Codec": "ass", "Title": "CHS"},
				},
			},
		},
	})
	if !assItem.Protected || !assItem.HasSpecialSubtitle {
		t.Fatalf("ASS 字幕流必须标记为受保护: %+v", assItem)
	}

	// 评估缺集缓冲天数、整季缺失默认不入队、受保护永不自动删旧
	cfg := DefaultMediaServerAuditConfig()
	cfg.UpgradeEnabled = true
	cfg.UpgradeTargetMinRank = 4
	cfg.UpgradeDeleteOldOnSuccess = true // 即便开启删旧，受保护项目也必须为 false

	now := time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC)
	eval := EvaluateAudit(cfg, []MediaServerInventorySnapshot{snap}, func(tmdbID int) ([]TMDBSeasonFact, error) {
		return []TMDBSeasonFact{
			{
				SeasonNumber: 1,
				Episodes: []TMDBEpisodeFact{
					{EpisodeNumber: 1, AirDate: "2026-12-20"},
					{EpisodeNumber: 2, AirDate: "2026-12-22"}, // 已过 2 天缓冲 → 缺失
					{EpisodeNumber: 3, AirDate: "2026-12-25"}, // 缓冲期内 → 暂不报缺
				},
			},
			{
				SeasonNumber: 2, // 整季缺失
				Episodes:     []TMDBEpisodeFact{{EpisodeNumber: 1, AirDate: "2026-12-01"}},
			},
		}, nil
	}, nil, now)

	if len(eval.MissingFindings) != 2 {
		t.Fatalf("应检出 2 条缺集记录（S01残缺+S02整季），实际 %d", len(eval.MissingFindings))
	}
	if len(eval.MissingFindings[0].MissingEpisodes) != 1 || eval.MissingFindings[0].MissingEpisodes[0] != 2 {
		t.Fatalf("播出缓冲天数过滤异常: %+v", eval.MissingFindings[0])
	}
	if !eval.MissingFindings[1].IsFullSeasonMissing || eval.MissingFindings[1].EligibleForAutoEnqueue {
		t.Fatalf("整季缺失默认不得自动入队: %+v", eval.MissingFindings[1])
	}

	var sawFxProtected, sawNormalDeleteAllowed bool
	for _, uf := range eval.UpgradeFindings {
		if uf.TMDBID == 103 {
			sawFxProtected = uf.Protected && !uf.AllowAutoDeleteOld
		}
		if uf.TMDBID == 101 {
			sawNormalDeleteAllowed = !uf.Protected && uf.AllowAutoDeleteOld
		}
	}
	if !sawFxProtected || !sawNormalDeleteAllowed {
		t.Fatalf("洗版保护判定异常: fx=%v normal=%v findings=%+v", sawFxProtected, sawNormalDeleteAllowed, eval.UpgradeFindings)
	}

	// 验证洗版跳过回调撤回孤立留言 + 演练模式 403
	coord := NewAuditEnqueueCoordinator(false)
	var withdrawn []string
	var deleteFlags []bool
	res, err := coord.EnqueueUpgrades(context.Background(), "acct_1", cfg, eval.UpgradeFindings, AuditUpgradeHooks{
		CreateMessage: func(ctx context.Context, accountID string, item QualityUpgradeFinding, deleteOldOnSuccess bool) (string, error) {
			deleteFlags = append(deleteFlags, deleteOldOnSuccess)
			return "msg_" + item.ItemKey, nil
		},
		QueueReplace: func(ctx context.Context, accountID string, item QualityUpgradeFinding) (bool, string, string, error) {
			if item.TMDBID == 103 {
				return false, "", "已有活跃任务", nil
			}
			return true, "run_ok", "", nil
		},
		OnSkipWithdrawMessage: func(ctx context.Context, accountID string, messageID string) error {
			withdrawn = append(withdrawn, messageID)
			return nil
		},
	})
	if err != nil {
		t.Fatalf("洗版入队异常: %v", err)
	}
	if len(res.Enqueued) != 1 || len(res.Skipped) != 1 || len(withdrawn) != 1 || !strings.Contains(withdrawn[0], "103") {
		t.Fatalf("洗版跳过撤回留言异常: enqueued=%d skipped=%d withdrawn=%v", len(res.Enqueued), len(res.Skipped), withdrawn)
	}
	// 普通电影允许删旧，受保护电影（103）必须禁止删旧
	if len(deleteFlags) != 2 || deleteFlags[0] != true || deleteFlags[1] != false {
		t.Fatalf("删旧标志保护异常: %v", deleteFlags)
	}

	// 重复执行同一批升级项应被签名去重跳过
	resDup, _ := coord.EnqueueUpgrades(context.Background(), "acct_1", cfg, eval.UpgradeFindings[:1], AuditUpgradeHooks{})
	if len(resDup.Enqueued) != 0 || len(resDup.Skipped) != 1 {
		t.Fatalf("洗版签名去重失败: %+v", resDup)
	}

	// 演练模式协调器返回 403
	rehCoord := NewAuditEnqueueCoordinator(true)
	_, err = rehCoord.EnqueueUpgrades(context.Background(), "acct_1", cfg, eval.UpgradeFindings, AuditUpgradeHooks{})
	var auditErr *AuditError
	if !errors.As(err, &auditErr) || auditErr.Status != http.StatusForbidden {
		t.Fatalf("演练模式入队协调器应返回 403，实际: %v", err)
	}
}

func TestAuditOverlapLibraryEpisodeDedupAndNormalizedBudgetMessage(t *testing.T) {
	// 多个 libraryIDs 返回同一 Series/Episode/Movie，必须全部按 ItemID 去重。
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		itemType := r.URL.Query().Get("IncludeItemTypes")
		w.Header().Set("Content-Type", "application/json")
		switch itemType {
		case "Series":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"TotalRecordCount": 1,
				"Items": []any{
					map[string]any{"Id": "s1", "Name": "重叠剧集", "ProviderIds": map[string]any{"Tmdb": "777"}},
				},
			})
		case "Episode":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"TotalRecordCount": 1,
				"Items": []any{
					map[string]any{
						"Id":                "ep_dup_1",
						"SeriesId":          "s1",
						"ParentIndexNumber": 1,
						"IndexNumber":       1,
						"LocationType":      "FileSystem",
						"IsMissing":         false,
						"Path":              "/tv/Overlap.S01E01.1080p.mkv",
					},
				},
			})
		case "Movie":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"TotalRecordCount": 1,
				"Items": []any{
					map[string]any{
						"Id":           "mv_dup_1",
						"Name":         "重叠电影",
						"ProviderIds":  map[string]any{"tmdb": "888"},
						"LocationType": "FileSystem",
						"Path":         "/movies/Overlap.1080p.mkv",
					},
				},
			})
		}
	}))
	defer srv.Close()

	client := NewAuditClient(srv.Client(), false)
	snap, err := client.ScanInventory(context.Background(), AuditServerEmby, srv.URL, "k", []string{"lib_a", "lib_b"})
	if err != nil {
		t.Fatalf("多库扫描失败: %v", err)
	}
	if snap.EpisodeCount != 1 || len(snap.Series) != 1 || len(snap.Series[0].Episodes) != 1 || snap.MovieCount != 1 {
		t.Fatalf("重叠媒体库未按 ItemID 去重: epCount=%d seriesEps=%d mvCount=%d",
			snap.EpisodeCount, len(snap.Series[0].Episodes), snap.MovieCount)
	}

	// 验证 MaxEnqueuePerRun<=0 时上限跳过文案显示归一化后的默认上限（10）而非 0。
	coord := NewAuditEnqueueCoordinator(false)
	cfg := DefaultMediaServerAuditConfig()
	cfg.MaxEnqueuePerRun = 0
	var findings []QualityUpgradeFinding
	for i := 1; i <= defaultAuditMaxEnqueuePerRun+1; i++ {
		findings = append(findings, QualityUpgradeFinding{
			ItemKey:            fmt.Sprintf("mv:%d", i),
			Signature:          fmt.Sprintf("sig:%d", i),
			Title:              fmt.Sprintf("电影-%d", i),
			AllowAutoDeleteOld: true,
		})
	}
	res, err := coord.EnqueueUpgrades(context.Background(), "acct_budget", cfg, findings, AuditUpgradeHooks{
		QueueReplace: func(ctx context.Context, accountID string, item QualityUpgradeFinding) (bool, string, string, error) {
			return true, "run_" + item.ItemKey, "", nil
		},
	})
	if err != nil {
		t.Fatalf("入队测试失败: %v", err)
	}
	if len(res.Enqueued) != defaultAuditMaxEnqueuePerRun || len(res.Skipped) != 1 {
		t.Fatalf("期望入队 %d 跳过 1，实际 enqueued=%d skipped=%d", defaultAuditMaxEnqueuePerRun, len(res.Enqueued), len(res.Skipped))
	}
	wantSub := fmt.Sprintf("（%d）", defaultAuditMaxEnqueuePerRun)
	if !strings.Contains(res.Skipped[0].Reason, wantSub) {
		t.Fatalf("上限跳过文案应显示归一化预算 %s，实际: %q", wantSub, res.Skipped[0].Reason)
	}
}

func TestDoubanFetchWishListBlocksCookieRedirectLeak(t *testing.T) {
	var evilHits atomic.Int32
	var leakedCookie atomic.Value
	evilSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		evilHits.Add(1)
		leakedCookie.Store(r.Header.Get("Cookie"))
		w.WriteHeader(http.StatusOK)
	}))
	defer evilSrv.Close()

	doubanSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, evilSrv.URL+"/steal", http.StatusFound)
	}))
	defer doubanSrv.Close()

	svc := NewDoubanSyncService(doubanSrv.Client(), time.Now)
	_, err := svc.FetchWishList(context.Background(), DoubanWishFetchOptions{
		AuthMode: DoubanAuthCookie,
		BaseURL:  doubanSrv.URL,
		Cookie:   `dbcl2="123456:secret_token_xyz"; ck=abcd`,
	})
	if err == nil {
		t.Fatal("带 Cookie 请求遇到 302 重定向必须拦截报错")
	}
	if evilHits.Load() != 0 {
		t.Fatalf("禁止跟随重定向以防 dbcl2 泄露，但第三方服务器竟收到 %d 次请求（Cookie=%v）", evilHits.Load(), leakedCookie.Load())
	}
}
