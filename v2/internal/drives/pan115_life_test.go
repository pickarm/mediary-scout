package drives

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// ==================== 红线 1：仅走 WebAPI 且物理拦截 proapi.115.com + 默认关闭 30s ====================

func TestPan115LifeRedline1GuardProapiAndDefaults(t *testing.T) {
	// 默认游标状态：enabled=false，轮询间隔 30s
	def := DefaultPan115LifeCursorRecord("acct_1", "st_1", time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC))
	if def.Enabled {
		t.Fatal("默认 Enabled 必须为 false")
	}
	if def.PollIntervalSeconds != 30 {
		t.Fatalf("默认 PollIntervalSeconds 必须为 30，实际=%d", def.PollIntervalSeconds)
	}
	if def.CircuitState != Pan115LifeCircuitClosed {
		t.Fatalf("默认 CircuitState 必须为 closed，实际=%s", def.CircuitState)
	}

	// 直连 proapi.115.com（含大写、尾点、子域名）必须物理拦截
	blockedBases := []string{
		"https://proapi.115.com",
		"https://PROAPI.115.COM",
		"https://proapi.115.com.",
		"https://edge.proapi.115.com.",
	}
	for _, base := range blockedBases {
		cli, err := NewPan115LifeClient(Pan115LifeClientOptions{
			Cookie:      "UID=123_A1_1; CID=1; SEID=abc",
			WebAPIBase:  base,
			CooldownSet: true,
			Cooldown:    0,
		})
		if err != nil {
			t.Fatalf("构造客户端失败：%v", err)
		}
		_, err = cli.PullEvents(context.Background(), Pan115LifePullInput{})
		if err == nil || !strings.Contains(err.Error(), "proapi.115.com") {
			t.Fatalf("期望拦截 %s，实际 err=%v", base, err)
		}
	}

	// HTTP 重定向至 proapi.115.com. 同样必须物理拦截
	redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://proapi.115.com./behavior/detail?limit=1", http.StatusFound)
	}))
	defer redirSrv.Close()

	cli, err := NewPan115LifeClient(Pan115LifeClientOptions{
		Cookie:      "UID=123_A1_1; CID=1; SEID=abc",
		WebAPIBase:  redirSrv.URL,
		CooldownSet: true,
		Cooldown:    0,
	})
	if err != nil {
		t.Fatalf("构造客户端失败：%v", err)
	}
	if _, err := cli.PullEvents(context.Background(), Pan115LifePullInput{}); err == nil || !strings.Contains(err.Error(), "proapi.115.com") {
		t.Fatalf("期望重定向至 proapi.115.com. 被物理拦截，实际 err=%v", err)
	}

	// 演练模式禁止一切外网请求
	rehearsalCli, _ := NewPan115LifeClient(Pan115LifeClientOptions{
		Cookie:      "UID=123_A1_1",
		WebAPIBase:  redirSrv.URL,
		Rehearsal:   true,
		CooldownSet: true,
	})
	if _, err := rehearsalCli.PullEvents(context.Background(), Pan115LifePullInput{}); err == nil || !strings.Contains(err.Error(), "演练模式") {
		t.Fatalf("演练模式应拦截请求，实际 err=%v", err)
	}
}

// ==================== 红线 2：首轮无游标仅锚定 limit=1&offset=0 + 19 位精度 ====================

func TestPan115LifeRedline2BaselineOnlyAnchoring(t *testing.T) {
	var callCount int32
	var gotLimit, gotOffset string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&callCount, 1)
		gotLimit = r.URL.Query().Get("limit")
		gotOffset = r.URL.Query().Get("offset")
		w.Header().Set("Content-Type", "application/json")
		// 故意使用无引号 19 位整数校验 ParseJSONBigIntSafe 精度保护
		_, _ = fmt.Fprint(w, `{"state":true,"data":{"list":[{"id":3219876543210987654,"file_id":2987654321098765432,"parent_id":1122334455667788990,"file_name":"锚点电影.mkv","type":2,"update_time":1760000100}]}}`)
	}))
	defer srv.Close()

	cli, err := NewPan115LifeClient(Pan115LifeClientOptions{
		Cookie:      "UID=123_A1_1; CID=1",
		WebAPIBase:  srv.URL,
		CooldownSet: true,
		Cooldown:    0,
	})
	if err != nil {
		t.Fatalf("构造客户端失败：%v", err)
	}

	res, err := cli.PullEvents(context.Background(), Pan115LifePullInput{})
	if err != nil {
		t.Fatalf("首轮基线拉取失败：%v", err)
	}
	if atomic.LoadInt32(&callCount) != 1 {
		t.Fatalf("首轮无游标必须严格只发 1 次请求，实际=%d", callCount)
	}
	if gotLimit != "1" || gotOffset != "0" {
		t.Fatalf("首轮必须请求 limit=1&offset=0，实际 limit=%s offset=%s", gotLimit, gotOffset)
	}
	if !res.BaselineOnly {
		t.Fatal("首轮结果 BaselineOnly 必须为 true")
	}
	if len(res.Events) != 0 {
		t.Fatalf("首轮仅锚定水位，不得返回历史事件，实际=%d", len(res.Events))
	}
	if res.LatestEventID != "3219876543210987654" {
		t.Fatalf("19 位事件 ID 精度丢失：got=%s", res.LatestEventID)
	}
	if res.LatestEventTime != 1760000100 {
		t.Fatalf("锚点时间戳不符：got=%d", res.LatestEventTime)
	}
	if res.PagesFetched != 1 {
		t.Fatalf("PagesFetched 必须为 1，实际=%d", res.PagesFetched)
	}
}

// ==================== 红线 3：HTTP 200 JSON 正常文件名绝不误触发合规校验熔断 ====================

func TestPan115LifeRedline3ValidJSONFilenameNeverFalsePositive(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"state": true,
			"data": map[string]any{
				"list": []map[string]any{
					{
						"id":          "2000000000000000002",
						"file_id":     "9000000000000000002",
						"parent_id":   "1000000000000000001",
						"file_name":   "合规校验风暴.mkv",
						"type":        2,
						"update_time": 1760000200,
					},
					{
						"id":          "2000000000000000001",
						"file_id":     "9000000000000000001",
						"parent_id":   "1000000000000000001",
						"file_name":   "风控访问阻断 rate limit too many requests.mp4",
						"type":        2,
						"update_time": 1760000199,
					},
				},
			},
		})
	}))
	defer srv.Close()

	cli, _ := NewPan115LifeClient(Pan115LifeClientOptions{
		Cookie:      "UID=123_A1_1",
		WebAPIBase:  srv.URL,
		CooldownSet: true,
		Cooldown:    0,
	})

	res, err := cli.PullEvents(context.Background(), Pan115LifePullInput{
		LastEventID: "1999999999999999999",
	})
	if err != nil {
		t.Fatalf("合法 HTTP 200 JSON 含敏感片名绝不能误触发熔断，实际 err=%v", err)
	}
	if len(res.Events) != 2 {
		t.Fatalf("期望返回 2 条正常事件，实际=%d", len(res.Events))
	}
	// 验证反转为时间正序
	if res.Events[1].FileName != "合规校验风暴.mkv" {
		t.Fatalf("事件顺序或文件名异常：%+v", res.Events)
	}

	// 对比：非 JSON 的 WAF/HTML 拦截页（哪怕 HTTP 200）必须拦截
	wafSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.WriteHeader(http.StatusOK)
		_, _ = fmt.Fprint(w, "<html><body>系统检测到请求过于频繁，请稍后再试</body></html>")
	}))
	defer wafSrv.Close()
	wafCli, _ := NewPan115LifeClient(Pan115LifeClientOptions{
		Cookie:      "UID=123_A1_1; SEID=SECRETVAL999",
		WebAPIBase:  wafSrv.URL,
		CooldownSet: true,
		Cooldown:    0,
	})
	_, err = wafCli.PullEvents(context.Background(), Pan115LifePullInput{LastEventID: "1"})
	if !IsPan115LifeRateLimitError(err) {
		t.Fatalf("非 JSON WAF HTML 页应触发 Pan115LifeRateLimitError，实际 err=%v", err)
	}
	if strings.Contains(err.Error(), "SECRETVAL999") {
		t.Fatalf("错误消息必须脱敏 Cookie，实际=%s", err.Error())
	}

	// 对比：HTTP 405 / 429 直接触发限流错误
	for _, code := range []int{http.StatusMethodNotAllowed, http.StatusTooManyRequests} {
		rlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(code)
			_, _ = fmt.Fprint(w, "Method Not Allowed")
		}))
		rlCli, _ := NewPan115LifeClient(Pan115LifeClientOptions{
			Cookie:      "UID=123_A1_1",
			WebAPIBase:  rlSrv.URL,
			CooldownSet: true,
		})
		_, err = rlCli.PullEvents(context.Background(), Pan115LifePullInput{LastEventID: "1"})
		rlSrv.Close()
		if !IsPan115LifeRateLimitError(err) {
			t.Fatalf("HTTP %d 应触发 Pan115LifeRateLimitError，实际 err=%v", code, err)
		}
	}
}

// ==================== 红线 4：阶梯退避 5m→15m→1h→6h→第5次paused + errno 990001 + Flush不覆盖告警态 ====================

func TestPan115LifeRedline4BackoffCircuitAuthAndFlushPreserve(t *testing.T) {
	ctx := context.Background()
	store := NewInMemoryPan115LifeCursorStore()
	enabled := true
	baseNow := time.Date(2026, 12, 26, 1, 0, 0, 0, time.UTC)

	_, err := store.UpsertSettings(ctx, "acct_1", "st_1", Pan115LifeSettingsPatch{
		Enabled: &enabled,
		Now:     baseNow,
	})
	if err != nil {
		t.Fatalf("初始化设置失败：%v", err)
	}

	expectedBackoffs := []time.Duration{
		5 * time.Minute,
		15 * time.Minute,
		1 * time.Hour,
		6 * time.Hour,
	}
	for i, wantDur := range expectedBackoffs {
		rec, err := store.RecordRateLimitFailure(ctx, "acct_1", "st_1", Pan115LifeFailureInput{
			ErrorMessage: fmt.Sprintf("HTTP 429 第 %d 次", i+1),
			Now:          baseNow,
		})
		if err != nil {
			t.Fatalf("记录第 %d 次限流失败：%v", i+1, err)
		}
		if rec.CircuitState != Pan115LifeCircuitCooldown {
			t.Fatalf("第 %d 次应为 cooldown，实际=%s", i+1, rec.CircuitState)
		}
		if !rec.Enabled {
			t.Fatalf("第 %d 次冷却期间 Enabled 应保持 true", i+1)
		}
		if rec.CooldownUntil == nil || rec.CooldownUntil.Sub(baseNow) != wantDur {
			t.Fatalf("第 %d 次退避时长不符：want=%v got=%v", i+1, wantDur, rec.CooldownUntil)
		}
	}

	// 第 5 次触发自动暂停熔断并关闭 Enabled
	paused, err := store.RecordRateLimitFailure(ctx, "acct_1", "st_1", Pan115LifeFailureInput{
		ErrorMessage: "HTTP 405 第 5 次",
		Now:          baseNow,
	})
	if err != nil {
		t.Fatalf("记录第 5 次限流失败：%v", err)
	}
	if paused.CircuitState != Pan115LifeCircuitPaused || paused.Enabled || paused.CooldownUntil != nil {
		t.Fatalf("第 5 次必须置 paused 且关闭 Enabled：%+v", paused)
	}
	if paused.Consecutive405Count != 5 {
		t.Fatalf("连续计数应为 5，实际=%d", paused.Consecutive405Count)
	}

	// 延后防抖冲刷 Flush 成功绝不能抹掉既有 paused 告警态
	afterFlush, err := store.RecordPullSuccess(ctx, "acct_1", "st_1", Pan115LifePullSuccessInput{
		LastEventID:   "3000000000000000001",
		LastEventTime: 1760000500,
		EventCount:    2,
		AdvanceCursor: true,
		Now:           baseNow.Add(30 * time.Second),
	})
	if err != nil {
		t.Fatalf("延后冲刷记录成功报错：%v", err)
	}
	if afterFlush.CircuitState != Pan115LifeCircuitPaused || afterFlush.Enabled || afterFlush.Consecutive405Count != 5 || afterFlush.LastError == "" {
		t.Fatalf("延后 Flush 绝不能覆盖抹掉 paused 告警态：%+v", afterFlush)
	}
	if afterFlush.LastEventID != "3000000000000000001" {
		t.Fatalf("游标仍应安全推进：got=%s", afterFlush.LastEventID)
	}

	// 测试 errno 990001 立即停拉置 auth_failed，且后续 Flush 也不抹掉
	authSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"state": false,
			"errno": 990001,
			"error": "登录超时，请重新登录",
		})
	}))
	defer authSrv.Close()

	_, _ = store.UpsertSettings(ctx, "acct_2", "st_2", Pan115LifeSettingsPatch{
		Enabled: &enabled,
		Now:     baseNow,
	})
	authCli, _ := NewPan115LifeClient(Pan115LifeClientOptions{
		Cookie:      "UID=123_A1_1; SEID=TOPSECRET",
		WebAPIBase:  authSrv.URL,
		CooldownSet: true,
	})
	coord := NewPan115LifeSyncCoordinator(0)
	_, _, pollErr := coord.PollOnce(ctx, authCli, store, Pan115LifeSyncDeps{
		AccountID:          "acct_2",
		ConnectedStorageID: "st_2",
		Now:                func() time.Time { return baseNow },
	}, "default")
	var authErr *Pan115AuthError
	if !errors.As(pollErr, &authErr) || authErr.Errno != 990001 {
		t.Fatalf("期望返回 Pan115AuthError(990001)，实际=%v", pollErr)
	}
	authRec, _ := store.GetCursor(ctx, "acct_2", "st_2")
	if authRec.CircuitState != Pan115LifeCircuitAuthFailed || authRec.Enabled {
		t.Fatalf("errno 990001 必须立即置 auth_failed 并关闭 Enabled：%+v", authRec)
	}
	if strings.Contains(authRec.LastError, "TOPSECRET") {
		t.Fatalf("auth_failed 错误文案不得泄露 Cookie：%s", authRec.LastError)
	}

	afterAuthFlush, _ := store.RecordPullSuccess(ctx, "acct_2", "st_2", Pan115LifePullSuccessInput{
		LastEventID:   "3000000000000000009",
		LastEventTime: 1760000600,
		EventCount:    1,
		AdvanceCursor: true,
		Now:           baseNow.Add(10 * time.Second),
	})
	if afterAuthFlush.CircuitState != Pan115LifeCircuitAuthFailed || afterAuthFlush.Enabled || afterAuthFlush.LastError == "" {
		t.Fatalf("延后 Flush 绝不能覆盖抹掉 auth_failed 告警态：%+v", afterAuthFlush)
	}
}

// ==================== 红线 5：删除与目录移改 Fail-Closed ====================

func TestPan115LifeRedline5IgnoreDoesNotShadowRealEvent(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"state": true,
			"data": map[string]any{
				"list": []map[string]any{
					// 最新一条是 ignore（浏览视频 type=8），同 file_id 紧随其后是真实 rename(type=24)
					{
						"id":          "2000000000000000010",
						"file_id":     "8888888888888888888",
						"parent_id":   "100",
						"file_name":   "新名字.mkv",
						"type":        8,
						"update_time": 1760001010,
					},
					{
						"id":          "2000000000000000009",
						"file_id":     "8888888888888888888",
						"parent_id":   "100",
						"file_name":   "新名字.mkv",
						"type":        24,
						"update_time": 1760001009,
					},
				},
			},
		})
	}))
	defer srv.Close()

	cli, _ := NewPan115LifeClient(Pan115LifeClientOptions{
		Cookie:      "UID=123_A1_1",
		WebAPIBase:  srv.URL,
		CooldownSet: true,
	})
	res, err := cli.PullEvents(context.Background(), Pan115LifePullInput{LastEventID: "2000000000000000001"})
	if err != nil {
		t.Fatalf("拉取失败：%v", err)
	}
	if len(res.Events) != 1 || res.Events[0].ActionKind != Pan115LifeActionRename {
		t.Fatalf("ignore 事件绝不能占坑吞掉同批真实变更，实际=%+v", res.Events)
	}
	if res.LatestEventID != "2000000000000000010" {
		t.Fatalf("最新水位仍应包含 ignore 事件的 id：got=%s", res.LatestEventID)
	}
}

func TestPan115LifeRedline5MissingFileIDDeleteSkipped(t *testing.T) {
	ctx := context.Background()
	coord := NewPan115LifeSyncCoordinator(0)
	gateCalled := false

	deps := Pan115LifeSyncDeps{
		AccountID:          "acct_1",
		ConnectedStorageID: "st_1",
		WatchedRoots: Pan115LifeWatchedRoots{
			StrmMappings: []Pan115LifeStrmMapping{
				{ID: "map_1", ConnectedStorageID: "st_1", Enabled: true, RemoteRootID: "100", RemoteRootPath: "/媒体库", OpenlistPath: "/115/媒体库"},
			},
		},
		AncestorFetcher: staticAncestorFetcher{
			data: map[string][]Pan115LifeDirectoryAncestor{
				"100": {{CID: "0", Name: "根目录"}, {CID: "100", Name: "媒体库"}},
			},
		},
		ListActiveEntries: func(ctx context.Context, accountID string) ([]Pan115LifeStrmEntry, error) {
			return []Pan115LifeStrmEntry{
				{ID: "e1", MappingID: "map_1", ConnectedStorageID: "st_1", RemoteFileID: "fid_1", RemotePath: "/媒体库/电影.mkv", OpenlistPath: "/115/媒体库/电影.mkv", LocalStrmPath: "电影.strm"},
			}, nil
		},
		CleanupGate: func(ctx context.Context, batch Pan115LifeCleanupBatch) (Pan115LifeCleanupDecision, error) {
			gateCalled = true
			return Pan115LifeCleanupDecision{Approved: true, CleanedCount: len(batch.Candidates)}, nil
		},
	}

	// 1. 过滤阶段跳过缺 file_id 的删除事件
	matched, err := coord.ResolveAndFilterEvents(ctx, []Pan115LifeEventItem{
		{ID: "1", FileID: "", ParentID: "100", FileName: "电影.mkv", ActionKind: Pan115LifeActionDelete, TypeCode: 22},
	}, deps)
	if err != nil {
		t.Fatalf("过滤报错：%v", err)
	}
	if len(matched) != 0 {
		t.Fatalf("缺精确 file_id 的删除事件必须被跳过，实际=%+v", matched)
	}

	// 2. 直接调用 FlushLifeSyncBatch 同样双保险跳过
	out, err := FlushLifeSyncBatch(ctx, []Pan115LifeMatchedEvent{
		{
			Event:               Pan115LifeEventItem{ID: "2", FileID: "   ", ParentID: "100", FileName: "电影.mkv", ActionKind: Pan115LifeActionDelete, TypeCode: 22},
			Ancestors:           []Pan115LifeDirectoryAncestor{{CID: "0", Name: "根目录"}, {CID: "100", Name: "媒体库"}},
			MatchedStrmMappings: deps.WatchedRoots.StrmMappings,
		},
	}, deps)
	if err != nil {
		t.Fatalf("冲刷报错：%v", err)
	}
	if gateCalled || len(out.PendingCleanups) != 0 || out.StrmCleanedCount != 0 {
		t.Fatalf("缺 file_id 删除绝不能进入清理闸门：gate=%v out=%+v", gateCalled, out)
	}
}

func TestPan115LifeRedline5FlushingKeysBlocksCursorAdvance(t *testing.T) {
	ctx := context.Background()
	store := NewInMemoryPan115LifeCursorStore()
	coord := NewPan115LifeSyncCoordinator(0)
	baseNow := time.Date(2026, 12, 26, 2, 0, 0, 0, time.UTC)

	_, _ = store.RecordPullSuccess(ctx, "acct_1", "st_1", Pan115LifePullSuccessInput{
		LastEventID:   "1000000000000000000",
		LastEventTime: 1760000000,
		AdvanceCursor: true,
		Now:           baseNow,
	})

	started := make(chan struct{})
	release := make(chan struct{})

	deps := Pan115LifeSyncDeps{
		AccountID:          "acct_1",
		ConnectedStorageID: "st_1",
		WatchedRoots: Pan115LifeWatchedRoots{
			StrmMappings: []Pan115LifeStrmMapping{
				{ID: "map_1", ConnectedStorageID: "st_1", Enabled: true, RemoteRootID: "100", RemoteRootPath: "/电影", OpenlistPath: "/115/电影"},
			},
		},
		AncestorFetcher: staticAncestorFetcher{
			data: map[string][]Pan115LifeDirectoryAncestor{
				"100": {{CID: "0", Name: "根目录"}, {CID: "100", Name: "电影"}},
			},
		},
		SyncVideoItem: func(ctx context.Context, m Pan115LifeStrmMapping, openlistPath, remotePath, remoteFileID, fileName string, fileSize int64) (Pan115LifeSyncResult, error) {
			close(started)
			<-release
			return Pan115LifeSyncResult{Outcome: "written", LocalStrmPath: "a.strm"}, nil
		},
		Now: func() time.Time { return baseNow },
	}

	// 入队第一批命中事件
	n, err := coord.EnqueuePollResult(ctx, deps, &Pan115LifePullResult{
		Events: []Pan115LifeEventItem{
			{ID: "1000000000000000005", FileID: "fid_a", ParentID: "100", FileName: "a.mkv", ActionKind: Pan115LifeActionCreate, UpdateTime: 1760000005},
		},
		LatestEventID:   "1000000000000000005",
		LatestEventTime: 1760000005,
	}, store, 10, "default")
	if err != nil || n != 1 {
		t.Fatalf("入队失败：n=%d err=%v", n, err)
	}

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = coord.FlushAll(ctx, baseNow.Add(15*time.Second))
	}()

	// 等待第一批进入在途冲刷（flushingKeys）
	<-started
	if !coord.IsFlushing("acct_1", "st_1", "default") {
		t.Fatal("预期 flushingKeys 已标记 default 桶在途")
	}

	// 在途冲刷期间，另一路空匹配轮询抵达更高水位，绝不能提前推进持久化游标
	_, err = coord.EnqueuePollResult(ctx, deps, &Pan115LifePullResult{
		Events:          nil,
		LatestEventID:   "1000000000000000020",
		LatestEventTime: 1760000020,
	}, store, 10, "default")
	if err != nil {
		t.Fatalf("空批入队报错：%v", err)
	}
	midCur, _ := store.GetCursor(ctx, "acct_1", "st_1")
	if midCur.LastEventID != "1000000000000000000" {
		t.Fatalf("flushingKeys 在途期间严禁提前推进游标，实际=%s", midCur.LastEventID)
	}

	// 放行在途冲刷完成后，游标才统一推进到最高水位
	close(release)
	wg.Wait()

	finalCur, _ := store.GetCursor(ctx, "acct_1", "st_1")
	if finalCur.LastEventID != "1000000000000000020" {
		t.Fatalf("冲刷完成后应合并推进至高水位 1000000000000000020，实际=%s", finalCur.LastEventID)
	}
}

func TestPan115LifeRedline5DirMoveIncompleteBFSDoesNotCleanup(t *testing.T) {
	ctx := context.Background()
	mapping := Pan115LifeStrmMapping{
		ID: "map_1", ConnectedStorageID: "st_1", Enabled: true,
		RemoteRootID: "100", RemoteRootPath: "/剧集", OpenlistPath: "/115/剧集",
	}
	oldEntry := Pan115LifeStrmEntry{
		ID: "entry_old", MappingID: "map_1", ConnectedStorageID: "st_1",
		RemoteFileID: "fid_old", RemotePath: "/剧集/老剧名/E01.mkv",
		OpenlistPath: "/115/剧集/新剧名/E01.mkv", LocalStrmPath: "新剧名/E01.strm",
	}
	ev := Pan115LifeMatchedEvent{
		Event: Pan115LifeEventItem{
			ID: "300", FileID: "dir_1", ParentID: "100", FileName: "新剧名",
			IsDirectory: true, ActionKind: Pan115LifeActionRename, TypeCode: 20,
		},
		Ancestors:           []Pan115LifeDirectoryAncestor{{CID: "0", Name: "根目录"}, {CID: "100", Name: "剧集"}},
		MatchedStrmMappings: []Pan115LifeStrmMapping{mapping},
		MatchedScanLedgerRow: &Pan115LifeScanLedgerRow{
			FileID: "dir_1", ParentDirectoryID: "100", Path: "/剧集/老剧名",
		},
	}

	// 场景 A：分页截断（Total=5 但只返回 1 条）-> 严禁生成残余清理候选
	gateCalled := false
	outTrunc, err := FlushLifeSyncBatch(ctx, []Pan115LifeMatchedEvent{ev}, Pan115LifeSyncDeps{
		AccountID:          "acct_1",
		ConnectedStorageID: "st_1",
		ListActiveEntries: func(ctx context.Context, accountID string) ([]Pan115LifeStrmEntry, error) {
			return []Pan115LifeStrmEntry{oldEntry}, nil
		},
		ListOpenlistDir: func(ctx context.Context, openlistDir string) (*Pan115LifeDirListing, error) {
			return &Pan115LifeDirListing{
				Items:    []Pan115LifeDirItem{{Name: "E02.mkv", IsDir: false, Size: 100}},
				Total:    5,
				HasTotal: true,
			}, nil
		},
		SyncVideoItem: func(ctx context.Context, m Pan115LifeStrmMapping, openlistPath, remotePath, remoteFileID, fileName string, fileSize int64) (Pan115LifeSyncResult, error) {
			return Pan115LifeSyncResult{Outcome: "written", LocalStrmPath: "新剧名/E02.strm"}, nil
		},
		CleanupGate: func(ctx context.Context, batch Pan115LifeCleanupBatch) (Pan115LifeCleanupDecision, error) {
			gateCalled = true
			return Pan115LifeCleanupDecision{Approved: true, CleanedCount: len(batch.Candidates)}, nil
		},
	})
	if err != nil {
		t.Fatalf("截断场景报错：%v", err)
	}
	if gateCalled || len(outTrunc.PendingCleanups) != 0 || len(outTrunc.IncompleteDirs) == 0 {
		t.Fatalf("BFS 分页截断时绝不能生成残余清理候选：gate=%v out=%+v", gateCalled, outTrunc)
	}

	// 场景 B：子目录列举报错 -> 同样严禁生成残余清理候选
	gateCalled = false
	outErr, err := FlushLifeSyncBatch(ctx, []Pan115LifeMatchedEvent{ev}, Pan115LifeSyncDeps{
		AccountID:          "acct_1",
		ConnectedStorageID: "st_1",
		ListActiveEntries: func(ctx context.Context, accountID string) ([]Pan115LifeStrmEntry, error) {
			return []Pan115LifeStrmEntry{oldEntry}, nil
		},
		ListOpenlistDir: func(ctx context.Context, openlistDir string) (*Pan115LifeDirListing, error) {
			if strings.HasSuffix(openlistDir, "/S01") {
				return nil, errors.New("临时网络超时")
			}
			return &Pan115LifeDirListing{
				Items: []Pan115LifeDirItem{{Name: "S01", IsDir: true}},
			}, nil
		},
		CleanupGate: func(ctx context.Context, batch Pan115LifeCleanupBatch) (Pan115LifeCleanupDecision, error) {
			gateCalled = true
			return Pan115LifeCleanupDecision{Approved: true, CleanedCount: len(batch.Candidates)}, nil
		},
	})
	if err != nil {
		t.Fatalf("报错场景不应直接失败：%v", err)
	}
	if gateCalled || len(outErr.PendingCleanups) != 0 || len(outErr.IncompleteDirs) == 0 {
		t.Fatalf("BFS 子目录报错时绝不能生成残余清理候选：gate=%v out=%+v", gateCalled, outErr)
	}

	// 场景 C：遍历完整无报错无截断 -> 生成残余清理候选并交由 STRM 三层防误删闸门审核
	var receivedBatch Pan115LifeCleanupBatch
	outOK, err := FlushLifeSyncBatch(ctx, []Pan115LifeMatchedEvent{ev}, Pan115LifeSyncDeps{
		AccountID:          "acct_1",
		ConnectedStorageID: "st_1",
		ListActiveEntries: func(ctx context.Context, accountID string) ([]Pan115LifeStrmEntry, error) {
			return []Pan115LifeStrmEntry{oldEntry}, nil
		},
		ListOpenlistDir: func(ctx context.Context, openlistDir string) (*Pan115LifeDirListing, error) {
			if openlistDir == "/115/剧集" {
				return &Pan115LifeDirListing{Items: []Pan115LifeDirItem{{Name: "新剧名", IsDir: true}}, Total: 1, HasTotal: true}, nil
			}
			return &Pan115LifeDirListing{
				Items:    []Pan115LifeDirItem{{Name: "E02.mkv", IsDir: false, Size: 100}},
				Total:    1,
				HasTotal: true,
			}, nil
		},
		SyncVideoItem: func(ctx context.Context, m Pan115LifeStrmMapping, openlistPath, remotePath, remoteFileID, fileName string, fileSize int64) (Pan115LifeSyncResult, error) {
			return Pan115LifeSyncResult{Outcome: "written", LocalStrmPath: "新剧名/E02.strm"}, nil
		},
		CleanupGate: func(ctx context.Context, batch Pan115LifeCleanupBatch) (Pan115LifeCleanupDecision, error) {
			receivedBatch = batch
			return Pan115LifeCleanupDecision{Approved: false, FuseTripped: true, FuseReason: "暗哨校验熔断"}, nil
		},
	})
	if err != nil {
		t.Fatalf("完整遍历场景报错：%v", err)
	}
	if len(receivedBatch.Candidates) != 1 || receivedBatch.Candidates[0].Entry.ID != "entry_old" {
		t.Fatalf("完整遍历后应将残余候选交由闸门审核，实际=%+v", receivedBatch.Candidates)
	}
	if !outOK.FuseTripped || outOK.StrmCleanedCount != 0 {
		t.Fatalf("闸门触发熔断时不得计为已清理：%+v", outOK)
	}
}

func TestPan115LifeAncestorInvalidationAndPathTraversalGuard(t *testing.T) {
	// 路径穿越拦截
	m := Pan115LifeStrmMapping{ID: "m1", RemoteRootID: "100", RemoteRootPath: "/电影", OpenlistPath: "/115/电影"}
	anc := []Pan115LifeDirectoryAncestor{{CID: "0", Name: "根目录"}, {CID: "100", Name: "电影"}}
	if _, ok := DeriveOpenlistPathsFor115Event(anc, "../evil.mkv", m); ok {
		t.Fatal("包含斜杠与 .. 的文件名必须被拦截")
	}
	if _, ok := DeriveOpenlistPathsFor115Event(anc, "..", m); ok {
		t.Fatal(".. 必须被拦截")
	}
	derived, ok := DeriveOpenlistPathsFor115Event(anc, "好电影.mkv", m)
	if !ok || derived.OpenlistPath != "/115/电影/好电影.mkv" || derived.RemotePath != "/电影/好电影.mkv" {
		t.Fatalf("正常路径推导不符：ok=%v derived=%+v", ok, derived)
	}

	// 同批目录 rename 必须失效自身与子孙祖先缓存
	fetcher := &countingAncestorFetcher{
		data: map[string][]Pan115LifeDirectoryAncestor{
			"200": {{CID: "0", Name: "根目录"}, {CID: "100", Name: "剧集"}, {CID: "200", Name: "旧名"}},
			"201": {{CID: "0", Name: "根目录"}, {CID: "100", Name: "剧集"}, {CID: "200", Name: "旧名"}, {CID: "201", Name: "S01"}},
		},
	}
	coord := NewPan115LifeSyncCoordinator(0)
	deps := Pan115LifeSyncDeps{
		AccountID:          "acct_1",
		ConnectedStorageID: "st_1",
		AncestorFetcher:    fetcher,
		WatchedRoots: Pan115LifeWatchedRoots{
			StrmMappings: []Pan115LifeStrmMapping{
				{ID: "m1", ConnectedStorageID: "st_1", Enabled: true, RemoteRootID: "100", RemoteRootPath: "/剧集", OpenlistPath: "/115/剧集"},
			},
		},
	}
	// 先预热子孙目录缓存
	_, err := coord.ResolveAndFilterEvents(context.Background(), []Pan115LifeEventItem{
		{ID: "1", FileID: "f1", ParentID: "201", FileName: "E01.mkv", ActionKind: Pan115LifeActionCreate},
	}, deps)
	if err != nil {
		t.Fatalf("预热缓存失败：%v", err)
	}
	if fetcher.calls["201"] != 1 {
		t.Fatalf("预期查询 201 一次，实际=%d", fetcher.calls["201"])
	}

	// 发生父目录 200 重命名后再来子目录 201 事件，必须重新查询 201
	fetcher.data["201"] = []Pan115LifeDirectoryAncestor{{CID: "0", Name: "根目录"}, {CID: "100", Name: "剧集"}, {CID: "200", Name: "新名"}, {CID: "201", Name: "S01"}}
	matched, err := coord.ResolveAndFilterEvents(context.Background(), []Pan115LifeEventItem{
		{ID: "2", FileID: "200", ParentID: "100", FileName: "新名", IsDirectory: true, ActionKind: Pan115LifeActionRename},
		{ID: "3", FileID: "f2", ParentID: "201", FileName: "E02.mkv", ActionKind: Pan115LifeActionCreate},
	}, deps)
	if err != nil {
		t.Fatalf("重命名批次过滤失败：%v", err)
	}
	if fetcher.calls["201"] != 2 {
		t.Fatalf("父目录重命名后必须失效子孙目录 201 缓存并重查，实际=%d", fetcher.calls["201"])
	}
	if len(matched) == 0 || matched[len(matched)-1].Ancestors[2].Name != "新名" {
		t.Fatalf("后续事件应拿到更新后的祖先链名，实际=%+v", matched)
	}
}

type staticAncestorFetcher struct {
	data map[string][]Pan115LifeDirectoryAncestor
}

func (f staticAncestorFetcher) GetDirectoryAncestors(_ context.Context, directoryID string) ([]Pan115LifeDirectoryAncestor, error) {
	return f.data[directoryID], nil
}

type countingAncestorFetcher struct {
	mu    sync.Mutex
	data  map[string][]Pan115LifeDirectoryAncestor
	calls map[string]int
}

func (f *countingAncestorFetcher) GetDirectoryAncestors(_ context.Context, directoryID string) ([]Pan115LifeDirectoryAncestor, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.calls == nil {
		f.calls = make(map[string]int)
	}
	f.calls[directoryID]++
	src := f.data[directoryID]
	cp := make([]Pan115LifeDirectoryAncestor, len(src))
	copy(cp, src)
	return cp, nil
}

func TestPan115LifePathTraversalAncestorsAndOpenlistBFS(t *testing.T) {
	m := Pan115LifeStrmMapping{ID: "m1", ConnectedStorageID: "st_1", Enabled: true, RemoteRootID: "100", RemoteRootPath: "/电影", OpenlistPath: "/115/电影"}

	// 1. ancestors 任一非根段含 .. / . / 斜杠 / 反斜杠 / 空串均必须拦截
	badAncestors := [][]Pan115LifeDirectoryAncestor{
		{{CID: "0", Name: "根目录"}, {CID: "100", Name: "电影"}, {CID: "200", Name: ".."}},
		{{CID: "0", Name: "根目录"}, {CID: "100", Name: "电影"}, {CID: "200", Name: "a/b"}},
		{{CID: "0", Name: "根目录"}, {CID: "100", Name: "电影"}, {CID: "200", Name: `a\b`}},
		{{CID: "0", Name: "根目录"}, {CID: "100", Name: "电影"}, {CID: "200", Name: "bad\x00name"}},
		{{CID: "0", Name: "根目录"}, {CID: "100", Name: ".."}, {CID: "200", Name: "sub"}},
	}
	for i, anc := range badAncestors {
		if got, ok := DeriveOpenlistPathsFor115Event(anc, "good.mkv", m); ok {
			t.Fatalf("用例 %d: 非法祖先链必须被拦截，实际返回 %+v", i, got)
		}
	}

	// 2. BFS 遍历 OpenList 子项含 ../../etc 或 ../evil.mkv 时必须拦截跳过，绝不跳出 mapping.OpenlistPath，且严禁触发清理
	var listedDirs []string
	var syncedPaths []string
	gateCalled := false

	ev := Pan115LifeMatchedEvent{
		Event: Pan115LifeEventItem{
			ID: "901", FileID: "dir_x", ParentID: "100", FileName: "新目录",
			IsDirectory: true, ActionKind: Pan115LifeActionRename, TypeCode: 20,
		},
		Ancestors:           []Pan115LifeDirectoryAncestor{{CID: "0", Name: "根目录"}, {CID: "100", Name: "电影"}},
		MatchedStrmMappings: []Pan115LifeStrmMapping{m},
	}
	oldEntry := Pan115LifeStrmEntry{
		ID: "e1", MappingID: "m1", ConnectedStorageID: "st_1",
		RemoteFileID: "f_old", RemotePath: "/电影/新目录/old.mkv",
		OpenlistPath: "/115/电影/新目录/old.mkv", LocalStrmPath: "新目录/old.strm",
	}

	out, err := FlushLifeSyncBatch(context.Background(), []Pan115LifeMatchedEvent{ev}, Pan115LifeSyncDeps{
		AccountID:          "acct_1",
		ConnectedStorageID: "st_1",
		ListActiveEntries: func(ctx context.Context, accountID string) ([]Pan115LifeStrmEntry, error) {
			return []Pan115LifeStrmEntry{oldEntry}, nil
		},
		ListOpenlistDir: func(ctx context.Context, openlistDir string) (*Pan115LifeDirListing, error) {
			listedDirs = append(listedDirs, openlistDir)
			return &Pan115LifeDirListing{
				Items: []Pan115LifeDirItem{
					{Name: "../../etc", IsDir: true},
					{Name: "..", IsDir: true},
					{Name: "../escape.mkv", IsDir: false, Size: 100},
					{Name: "safe.mkv", IsDir: false, Size: 200},
				},
				Total:    4,
				HasTotal: true,
			}, nil
		},
		SyncVideoItem: func(ctx context.Context, m Pan115LifeStrmMapping, openlistPath, remotePath, remoteFileID, fileName string, fileSize int64) (Pan115LifeSyncResult, error) {
			syncedPaths = append(syncedPaths, openlistPath)
			return Pan115LifeSyncResult{Outcome: "written", LocalStrmPath: "新目录/" + fileName + ".strm"}, nil
		},
		CleanupGate: func(ctx context.Context, batch Pan115LifeCleanupBatch) (Pan115LifeCleanupDecision, error) {
			gateCalled = true
			return Pan115LifeCleanupDecision{Approved: true}, nil
		},
	})
	if err != nil {
		t.Fatalf("BFS 穿越拦截测试意外报错：%v", err)
	}
	for _, d := range listedDirs {
		if !isWithinLifeBasePath(m.OpenlistPath, d) {
			t.Fatalf("BFS 访问目录跳出映射前缀：%q", d)
		}
	}
	if len(syncedPaths) != 1 || syncedPaths[0] != "/115/电影/新目录/safe.mkv" {
		t.Fatalf("仅应同步安全视频，实际同步列表=%v", syncedPaths)
	}
	if gateCalled || len(out.IncompleteDirs) == 0 {
		t.Fatalf("命中非法子项时应标记遍历不完整且禁止触发清理：gate=%v out=%+v", gateCalled, out)
	}
}

type flakyNilAncestorFetcher struct {
	mu    sync.Mutex
	calls int
	resp  [][]Pan115LifeDirectoryAncestor
}

func (f *flakyNilAncestorFetcher) GetDirectoryAncestors(_ context.Context, _ string) ([]Pan115LifeDirectoryAncestor, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	idx := f.calls
	f.calls++
	if idx >= len(f.resp) {
		return nil, nil
	}
	return f.resp[idx], nil
}

func TestPan115LifeResolveAncestorsDoesNotCacheTransientNil(t *testing.T) {
	fetcher := &flakyNilAncestorFetcher{
		resp: [][]Pan115LifeDirectoryAncestor{
			nil, // 第 1 次模拟 state:false 瞬时返回 nil, nil
			{{CID: "0", Name: "根目录"}, {CID: "100", Name: "剧集"}}, // 第 2 次恢复正常
		},
	}
	coord := NewPan115LifeSyncCoordinator(0)
	anc1, err := coord.resolveAncestors(context.Background(), "100", fetcher)
	if err != nil || anc1 != nil {
		t.Fatalf("第 1 次应返回 nil,nil：anc=%+v err=%v", anc1, err)
	}
	// 第 2 次必须重新调用 fetcher，绝不能命中永久负缓存
	anc2, err := coord.resolveAncestors(context.Background(), "100", fetcher)
	if err != nil || len(anc2) != 2 || anc2[1].Name != "剧集" {
		t.Fatalf("第 2 次恢复正常应重新查到真实祖先链：anc=%+v err=%v", anc2, err)
	}
	if fetcher.calls != 2 {
		t.Fatalf("预期 fetcher 被调用 2 次，实际=%d", fetcher.calls)
	}
	// 第 3 次命中正常缓存，不再调 fetcher；且 setCachedAncestors(nil) 不得覆盖正常缓存
	coord.setCachedAncestors("100", nil)
	anc3, err := coord.resolveAncestors(context.Background(), "100", fetcher)
	if err != nil || len(anc3) != 2 || fetcher.calls != 2 {
		t.Fatalf("正常缓存不应被 nil 覆盖：anc=%+v calls=%d err=%v", anc3, fetcher.calls, err)
	}
}

func TestPan115LifeFlushBucketRollbackMergesDuplicateKey(t *testing.T) {
	coord := NewPan115LifeSyncCoordinator(0)
	store := NewInMemoryPan115LifeCursorStore()
	baseNow := time.Date(2026, 4, 1, 12, 0, 0, 0, time.UTC)
	_, _ = store.RecordPullSuccess(context.Background(), "acct_1", "st_1", Pan115LifePullSuccessInput{
		LastEventID: "100", LastEventTime: 1000, AdvanceCursor: true, Now: baseNow,
	})

	started := make(chan struct{})
	release := make(chan struct{})
	oldLedger := Pan115LifeStrmEntry{ID: "ledger_old", MappingID: "m1", RemoteFileID: "fid_dup", LocalStrmPath: "old.strm"}
	oldScanRow := &Pan115LifeScanLedgerRow{FileID: "fid_dup", Path: "/剧集/老路径"}

	key := bucketKey("acct_1", "st_1", "default")
	b1 := &pan115LifeDebounceBucket{
		key:              key,
		accountID:        "acct_1",
		connectedStorage: "st_1",
		scopeKey:         "default",
		firstQueuedAt:    baseNow,
		dueAt:            baseNow.Add(10 * time.Second),
		orderedKeys:      []string{"file:fid_dup"},
		eventsByKey: map[string]Pan115LifeMatchedEvent{
			"file:fid_dup": {
				Event:                    Pan115LifeEventItem{ID: "101", FileID: "fid_dup", FileName: "old.mkv", ActionKind: Pan115LifeActionMove},
				MatchedByExistingLedger:  true,
				MatchedAcquisitionTarget: true,
				MatchedLedgerEntries:     []Pan115LifeStrmEntry{oldLedger},
				MatchedScanLedgerRow:     oldScanRow,
			},
		},
		batchHighWater: Pan115LifeHighWater{LastEventID: "101", LastEventTime: 1001},
		cursorStore:    store,
		deps: Pan115LifeSyncDeps{
			AccountID:          "acct_1",
			ConnectedStorageID: "st_1",
			ListActiveEntries: func(ctx context.Context, accountID string) ([]Pan115LifeStrmEntry, error) {
				close(started)
				<-release
				return nil, errors.New("模拟冲刷期数据库瞬断")
			},
		},
	}
	coord.mu.Lock()
	coord.buckets[key] = b1
	coord.mu.Unlock()

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = coord.FlushAll(context.Background(), baseNow.Add(15*time.Second))
	}()

	<-started
	// 冲刷在途期间，同 dedupKey 的新事件落入新桶 existing
	newLedger := Pan115LifeStrmEntry{ID: "ledger_new", MappingID: "m1", RemoteFileID: "fid_dup", LocalStrmPath: "new.strm"}
	coord.mu.Lock()
	coord.buckets[key] = &pan115LifeDebounceBucket{
		key:              key,
		accountID:        "acct_1",
		connectedStorage: "st_1",
		scopeKey:         "default",
		firstQueuedAt:    baseNow.Add(5 * time.Second),
		dueAt:            baseNow.Add(15 * time.Second),
		orderedKeys:      []string{"file:fid_dup"},
		eventsByKey: map[string]Pan115LifeMatchedEvent{
			"file:fid_dup": {
				Event:                Pan115LifeEventItem{ID: "102", FileID: "fid_dup", FileName: "new.mkv", ActionKind: Pan115LifeActionRename},
				MatchedLedgerEntries: []Pan115LifeStrmEntry{newLedger},
			},
		},
		batchHighWater: Pan115LifeHighWater{LastEventID: "102", LastEventTime: 1002},
		cursorStore:    store,
	}
	coord.mu.Unlock()

	close(release)
	wg.Wait()

	coord.mu.Lock()
	mergedBucket := coord.buckets[key]
	coord.mu.Unlock()
	if mergedBucket == nil {
		t.Fatal("回滚后应保留合并后的桶")
	}
	mergedEv, ok := mergedBucket.eventsByKey["file:fid_dup"]
	if !ok {
		t.Fatal("合并后桶内缺少 file:fid_dup")
	}
	if mergedEv.Event.ID != "102" {
		t.Fatalf("应保留较新的事件本体 ID=102，实际=%s", mergedEv.Event.ID)
	}
	if !mergedEv.MatchedByExistingLedger || !mergedEv.MatchedAcquisitionTarget {
		t.Fatalf("合并回滚后丢失旧事件布尔元数据：%+v", mergedEv)
	}
	if mergedEv.MatchedScanLedgerRow == nil || mergedEv.MatchedScanLedgerRow.Path != "/剧集/老路径" {
		t.Fatalf("合并回滚后丢失旧事件扫描行路径：%+v", mergedEv.MatchedScanLedgerRow)
	}
	if len(mergedEv.MatchedLedgerEntries) != 2 {
		t.Fatalf("合并回滚后应保留新旧 2 条账本记录，实际=%+v", mergedEv.MatchedLedgerEntries)
	}
}

func TestPan115LifeDeleteDirNormalizesAndGuardsRootScanPath(t *testing.T) {
	allEntries := []Pan115LifeStrmEntry{
		{ID: "e_keep", MappingID: "m1", ConnectedStorageID: "st_1", RemotePath: "/电影/保留.mkv", OpenlistPath: "/115/电影/保留.mkv", LocalStrmPath: "保留.strm"},
		{ID: "e_del", MappingID: "m1", ConnectedStorageID: "st_1", RemotePath: "/剧集/老剧/E01.mkv", OpenlistPath: "/115/剧集/老剧/E01.mkv", LocalStrmPath: "老剧/E01.strm"},
	}

	// 1. 扫描行路径为 "/" 或 "///" 时必须拒绝进入清理候选，严防全库误删
	for _, rootPath := range []string{"/", "///", "  /  ", `\` } {
		ev := Pan115LifeMatchedEvent{
			Event: Pan115LifeEventItem{
				ID: "d1", FileID: "dir_root", FileName: "root", IsDirectory: true, ActionKind: Pan115LifeActionDelete,
			},
			MatchedScanLedgerRow: &Pan115LifeScanLedgerRow{FileID: "dir_root", Path: rootPath},
		}
		out, err := FlushLifeSyncBatch(context.Background(), []Pan115LifeMatchedEvent{ev}, Pan115LifeSyncDeps{
			AccountID:          "acct_1",
			ConnectedStorageID: "st_1",
			ListActiveEntries: func(ctx context.Context, accountID string) ([]Pan115LifeStrmEntry, error) {
				return allEntries, nil
			},
		})
		if err != nil {
			t.Fatalf("根目录删除守卫报错：%v", err)
		}
		if len(out.PendingCleanups) != 0 {
			t.Fatalf("scanPath=%q 规范化为根路径时严禁生成批量清理候选，实际=%+v", rootPath, out.PendingCleanups)
		}
	}

	// 2. 含尾斜杠/反斜杠的非根路径规范化后应精准命中该目录下条目，不伤及 /电影/保留.mkv
	evNormal := Pan115LifeMatchedEvent{
		Event: Pan115LifeEventItem{
			ID: "d2", FileID: "dir_show", FileName: "老剧", IsDirectory: true, ActionKind: Pan115LifeActionDelete,
		},
		MatchedScanLedgerRow: &Pan115LifeScanLedgerRow{FileID: "dir_show", Path: `\剧集\老剧\`},
	}
	out, err := FlushLifeSyncBatch(context.Background(), []Pan115LifeMatchedEvent{evNormal}, Pan115LifeSyncDeps{
		AccountID:          "acct_1",
		ConnectedStorageID: "st_1",
		ListActiveEntries: func(ctx context.Context, accountID string) ([]Pan115LifeStrmEntry, error) {
			return allEntries, nil
		},
	})
	if err != nil {
		t.Fatalf("正常目录删除报错：%v", err)
	}
	if len(out.PendingCleanups) != 1 || out.PendingCleanups[0].Entry.ID != "e_del" {
		t.Fatalf("规范化 scanPath 后应仅精准命中 e_del，实际=%+v", out.PendingCleanups)
	}
}
