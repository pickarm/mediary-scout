package community

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pickarm/mediary-scout/v2/internal/providers"
)

// ============================================================================
// 1. 解锁预算 CAS 并发防双扣与 24h 死链冷却
// ============================================================================

func TestUnlockCacheCASAndDeadLinkCooldown(t *testing.T) {
	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	cache := NewUnlockCache(func() time.Time { return now })
	budget := UnlockBudgetConfig{
		AutoUnlockEnabled: true,
		MaxCostPerItem:    10,
		MaxCostPerTitle:   15,
	}

	// 默认关闭预算阻断
	disabled := cache.BeginOrReuseUnlock(BeginUnlockInput{
		AccountID:  "acct_1",
		Source:     SourceHDHive,
		Slug:       "item-disabled",
		TitleKey:   "movie:100",
		UnlockCost: 5,
		Budget:     DefaultUnlockBudget(),
	})
	if disabled.Kind != "blocked" || disabled.Code != BlockCodeDisabled {
		t.Fatalf("期望默认关闭自动解锁阻断，实际 %+v", disabled)
	}

	// 20 路并发争夺同一资源，必须严格只有 1 路 proceed，其余全部 in_progress
	const workers = 20
	var proceedCount, inProgressCount int32
	var winningVersion int64
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			dec := cache.BeginOrReuseUnlock(BeginUnlockInput{
				AccountID:  "acct_1",
				Source:     SourceHDHive,
				Slug:       "slug-race",
				TitleKey:   "movie:200",
				UnlockCost: 8,
				Budget:     budget,
			})
			switch dec.Kind {
			case "proceed":
				atomic.AddInt32(&proceedCount, 1)
				atomic.StoreInt64(&winningVersion, dec.LeaseVersion)
			case "in_progress":
				atomic.AddInt32(&inProgressCount, 1)
			default:
				t.Errorf("并发抢锁出现非预期结果: %+v", dec)
			}
		}()
	}
	close(start)
	wg.Wait()
	if proceedCount != 1 || inProgressCount != workers-1 {
		t.Fatalf("期望 1 路 proceed 与 %d 路 in_progress，实际 %d / %d", workers-1, proceedCount, inProgressCount)
	}

	// 陈旧 CAS 版本提交必须被拒绝
	if _, ok := cache.MarkSucceeded("acct_1", SourceHDHive, "slug-race", winningVersion+99, "https://115.com/s/bad", "115", nil, 0); ok {
		t.Fatal("陈旧 CAS 版本不应允许提交成功")
	}

	// 正确 CAS 版本提交成功并零积分复用
	cost := 8
	if _, ok := cache.MarkSucceeded("acct_1", SourceHDHive, "slug-race", winningVersion, "https://115.com/s/abc123", "115", &cost, 0); !ok {
		t.Fatal("正确 CAS 版本应提交成功")
	}
	reused := cache.BeginOrReuseUnlock(BeginUnlockInput{
		AccountID:  "acct_1",
		Source:     SourceHDHive,
		Slug:       "slug-race",
		TitleKey:   "movie:200",
		UnlockCost: 8,
		Budget:     budget,
	})
	if reused.Kind != "cached" || reused.CostCharged != 0 || reused.URL != "https://115.com/s/abc123" {
		t.Fatalf("期望命中缓存零积分复用，实际 %+v", reused)
	}

	// 同作品累计预算上限拦截（已花 8，再花 8 > 15）
	capped := cache.BeginOrReuseUnlock(BeginUnlockInput{
		AccountID:  "acct_1",
		Source:     SourceHDHive,
		Slug:       "slug-second",
		TitleKey:   "movie:200",
		UnlockCost: 8,
		Budget:     budget,
	})
	if capped.Kind != "blocked" || capped.Code != BlockCodeTitleCapExceeded {
		t.Fatalf("期望触发单作品上限拦截，实际 %+v", capped)
	}

	// 死链失败登记 24 小时冷却（键 community:<source>:<slug>）
	deadDec := cache.BeginOrReuseUnlock(BeginUnlockInput{
		AccountID:  "acct_1",
		Source:     SourceJuying,
		Slug:       "dead-99",
		TitleKey:   "movie:300",
		UnlockCost: 3,
		Budget:     budget,
	})
	if deadDec.Kind != "proceed" {
		t.Fatalf("期望获取租约，实际 %+v", deadDec)
	}
	if _, ok := cache.MarkFailed("acct_1", SourceJuying, "dead-99", deadDec.LeaseVersion, "分享链接已失效", true, true); !ok {
		t.Fatal("MarkFailed 提交失败")
	}
	if cache.GetSpentCostForTitle("acct_1", "movie:300") != 0 {
		t.Fatal("resetCost=true 应释放未扣分额度")
	}
	if got := DeadLinkKey(SourceJuying, "dead-99"); got != "community:juying:dead-99" {
		t.Fatalf("死链键格式不符: %s", got)
	}
	blockedDead := cache.BeginOrReuseUnlock(BeginUnlockInput{
		AccountID:  "acct_1",
		Source:     SourceJuying,
		Slug:       "dead-99",
		TitleKey:   "movie:300",
		UnlockCost: 3,
		Budget:     budget,
	})
	if blockedDead.Kind != "dead_cooldown" || blockedDead.Code != BlockCodeDeadCooldown {
		t.Fatalf("期望处于 24h 死链冷却，实际 %+v", blockedDead)
	}
	// 24 小时后自动解除冷却
	now = now.Add(24*time.Hour + time.Second)
	if isDead, _ := cache.IsDeadLink(SourceJuying, "dead-99"); isDead {
		t.Fatal("超过 24 小时后死链冷却应失效")
	}
}

// ============================================================================
// 2. CloudSolverClient 测试、密钥脱敏与演练拦截
// ============================================================================

func TestCloudSolverClientAndRedaction(t *testing.T) {
	const turnstileKey = "ts_super_secret_key_9988"
	const pageKey = "pg_super_secret_token_7766"

	var taskPolls int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "solver": "turnstile"})
		case "/solve":
			if r.Header.Get("X-API-Key") != turnstileKey {
				http.Error(w, "bad key "+turnstileKey, http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"token": "cf-turnstile-token-ok"})
		case "/createTask":
			_ = json.NewEncoder(w).Encode(map[string]any{"errorId": 0, "taskId": "task-123"})
		case "/getTaskResult":
			if atomic.AddInt32(&taskPolls, 1) == 1 {
				_ = json.NewEncoder(w).Encode(map[string]any{"errorId": 0, "status": "processing"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"errorId": 0, "status": "ready", "solution": map[string]any{"token": "capsolver-tok-ok"}})
		case "/v1":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "ok",
				"solution": map[string]any{
					"status":    200,
					"response":  "<html><body>正常业务页面</body></html>",
					"userAgent": "SolverUA/1.0",
					"cookies":   []map[string]string{{"name": "cf_clearance", "value": "cleared123", "domain": ".example.com"}},
				},
			})
		case "/fail/health":
			http.Error(w, "fatal api_key="+pageKey+" Bearer "+turnstileKey, http.StatusInternalServerError)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// auto 模式探测到同步网关
	gw := NewCloudSolverClient(CloudSolverConfig{
		TurnstileEnabled:   true,
		TurnstileMode:      TurnstileModeAuto,
		TurnstileEndpoint:  srv.URL,
		TurnstileAPIKey:    turnstileKey,
		PageSolverEnabled:  true,
		PageSolverMode:     PageSolverFlareSolverr,
		PageSolverEndpoint: srv.URL,
		PageSolverAPIKey:   pageKey,
		TimeoutSeconds:     20,
	}, srv.Client())
	gw.PollInterval = time.Millisecond

	tok, err := gw.SolveTurnstile(context.Background(), "https://example.com/login", "0xSiteKey", "login")
	if err != nil || tok != "cf-turnstile-token-ok" {
		t.Fatalf("同步 Turnstile 求解失败: tok=%q err=%v", tok, err)
	}
	probe := gw.TestTurnstileConnectivity(context.Background())
	if !probe.OK || probe.DetectedFlavor != "turnstile_sync" {
		t.Fatalf("Turnstile 探测异常: %+v", probe)
	}

	// CapSolver 任务 API 轮询
	gwTask := NewCloudSolverClient(CloudSolverConfig{
		TurnstileEnabled:  true,
		TurnstileMode:     TurnstileModeCapSolver,
		TurnstileEndpoint: srv.URL,
		TurnstileAPIKey:   turnstileKey,
		TimeoutSeconds:    20,
	}, srv.Client())
	gwTask.PollInterval = time.Millisecond
	capTok, err := gwTask.SolveTurnstile(context.Background(), "https://example.com/login", "0xSiteKey", "")
	if err != nil || capTok != "capsolver-tok-ok" {
		t.Fatalf("CapSolver 任务 API 求解失败: tok=%q err=%v", capTok, err)
	}

	// FlareSolverr 页面过盾
	pageRes, err := gw.SolvePage(context.Background(), "https://example.com/s/test/", http.MethodGet, nil, "")
	if err != nil || !strings.Contains(pageRes.HTML, "正常业务页面") || pageRes.UserAgent != "SolverUA/1.0" {
		t.Fatalf("FlareSolverr 过盾失败: %+v err=%v", pageRes, err)
	}
	if ck := BuildCookieHeaderForHost(pageRes.Cookies, "https://www.example.com/"); ck != "cf_clearance=cleared123" {
		t.Fatalf("Cookie 域名拼接错误: %q", ck)
	}

	// 脱敏校验：绝不泄漏密钥
	redacted := ScrubSecrets("error api_key="+pageKey+" Bearer "+turnstileKey, pageKey, turnstileKey)
	if strings.Contains(redacted, pageKey) || strings.Contains(redacted, turnstileKey) {
		t.Fatalf("脱敏失败，仍残留敏感凭证: %s", redacted)
	}

	// 质询检测
	if !IsCloudflareChallenge("<title>Just a moment...</title>", 403, nil) {
		t.Fatal("应识别 Cloudflare 质询页")
	}
	if IsCloudflareChallenge(`{"code":0,"message":"ok"}`, 200, map[string]string{"content-type": "application/json"}) {
		t.Fatal("合法 JSON 响应不应误判为 Cloudflare 质询")
	}

	// 演练模式硬拦截
	t.Setenv("MEDIA_TRACK_REHEARSAL", "1")
	if _, err := gw.SolveTurnstile(context.Background(), "https://example.com", "k", ""); err == nil || !strings.Contains(err.Error(), "演练模式") {
		t.Fatalf("演练模式应拦截 Turnstile 请求，实际 %v", err)
	}
}

func TestCloudSolverBlocksRedirectAndSSRFMetadataHosts(t *testing.T) {
	// 1. 302 跳转必须拦截，严禁向跳转目标发送 Authorization / X-API-Key
	var evilHits atomic.Int32
	var leakedAuth, leakedKey atomic.Value
	evilSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		evilHits.Add(1)
		leakedAuth.Store(r.Header.Get("Authorization"))
		leakedKey.Store(r.Header.Get("X-API-Key"))
		w.WriteHeader(http.StatusOK)
	}))
	defer evilSrv.Close()

	redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, evilSrv.URL+"/metadata", http.StatusFound)
	}))
	defer redirSrv.Close()

	gw := NewCloudSolverClient(CloudSolverConfig{
		TurnstileEnabled:  true,
		TurnstileMode:     TurnstileModeSyncGateway,
		TurnstileEndpoint: redirSrv.URL,
		TurnstileAPIKey:   "super-secret-solver-key",
		TimeoutSeconds:    10,
	}, redirSrv.Client())
	if _, err := gw.SolveTurnstile(context.Background(), "https://example.com", "site-key", ""); err == nil {
		t.Fatal("CloudSolverClient.doJSON 遇到 302 重定向必须拒绝")
	}
	if evilHits.Load() != 0 {
		t.Fatalf("302 重定向目标竟收到 %d 次请求（auth=%v key=%v）", evilHits.Load(), leakedAuth.Load(), leakedKey.Load())
	}

	// 2. 云元数据域名与私网/链路本地/未指定/IPv4-mapped IPv6 全部拦截
	blockedURLs := []string{
		"http://metadata.google.internal/computeMetadata/v1/",
		"https://metadata.google.internal",
		"http://metadata.goog",
		"http://metadata",
		"http://instance-data",
		"http://169.254.169.254/latest/meta-data/",
		"http://[::ffff:169.254.169.254]/latest/meta-data/",
		"http://[::ffff:a9fe:a9fe]/latest/meta-data/",
		"http://[fe80::1]/",
		"http://0.0.0.0:8191",
		"http://[::]:8191",
		"http://100.100.100.200/latest/meta-data/",
		"http://[::ffff:127.0.0.1]:8191",
	}
	for _, raw := range blockedURLs {
		if _, err := validateServiceURL(raw, urlValidateOptions{
			label:            "测试服务地址",
			allowNonLoopback: true,
			allowQuery:       true,
		}); err == nil {
			t.Errorf("危险 SSRF 地址 %q 未被拦截", raw)
		}
	}
	// 公网模式下仍严禁 RFC1918 私网
	for _, priv := range []string{"10.0.0.1", "172.16.0.5", "192.168.1.10", "fc00::1"} {
		if !isForbiddenSSRFHostWithOptions(priv, SSRFCheckOptions{AllowLoopback: false, AllowPrivate: false}) {
			t.Errorf("公网模式（AllowPrivate=false）必须拦截私网地址 %q", priv)
		}
	}

	// 校验默认 isForbiddenSSRFHost 拦截 127.0.0.1，但 AllowLoopback 显式开启时放行 127.0.0.1 且仍拦截元数据域名
	if !isForbiddenSSRFHost("127.0.0.1") {
		t.Fatal("默认 isForbiddenSSRFHost 应拦截 127.0.0.1")
	}
	if isForbiddenSSRFHostWithOptions("127.0.0.1", SSRFCheckOptions{AllowLoopback: true}) {
		t.Fatal("AllowLoopback=true 时应放行显式 127.0.0.1")
	}
	if !isForbiddenSSRFHostWithOptions("metadata.google.internal", SSRFCheckOptions{AllowLoopback: true}) {
		t.Fatal("即使 AllowLoopback=true 也必须拦截 metadata.google.internal")
	}

	// 3. 非字面 IP 域名 DNS 解析结果落入私网/回环/元数据即拦截，公网 IP 放行
	origLookup := ssrfLookupIP
	defer func() { ssrfLookupIP = origLookup }()
	ssrfLookupIP = func(_ context.Context, host string) ([]net.IP, error) {
		switch host {
		case "rebind-private.example.test":
			return []net.IP{net.ParseIP("10.0.0.8")}, nil
		case "rebind-loopback.example.test":
			return []net.IP{net.ParseIP("127.0.0.1")}, nil
		case "rebind-meta.example.test":
			return []net.IP{net.ParseIP("169.254.169.254")}, nil
		case "public-solver.example.test":
			return []net.IP{net.ParseIP("93.184.216.34")}, nil
		default:
			return nil, fmt.Errorf("nxdomain: %s", host)
		}
	}
	for _, badHost := range []string{"rebind-private.example.test", "rebind-meta.example.test"} {
		if _, err := validateServiceURL("https://"+badHost, urlValidateOptions{label: "DNS测试"}); err == nil {
			t.Errorf("解析到受限 IP 的域名 %q 未被拦截", badHost)
		}
	}
	if _, err := validateServiceURL("https://rebind-loopback.example.test", urlValidateOptions{label: "DNS测试", disallowLoopback: true}); err == nil {
		t.Errorf("显式禁止回环时解析到 127.0.0.1 的域名未被拦截")
	}
	if _, err := validateServiceURL("https://public-solver.example.test", urlValidateOptions{label: "DNS测试"}); err != nil {
		t.Fatalf("解析到公网 IP 的域名应放行，实际报错: %v", err)
	}
}

// ============================================================================
// 3. HDHive OAuth 防开放重定向、3 模式与只读检索/按需解锁
// ============================================================================

func TestHDHiveOAuthOpenRedirectAndUnlock(t *testing.T) {
	// 防开放重定向校验
	if err := ValidateOAuthCallbackURL("https://scout.example.com/api/hdhive/callback", "https://evil.example.com/steal", "st123", "st123"); err == nil {
		t.Fatal("应拦截跨源回调地址")
	}
	if err := ValidateOAuthCallbackURL("https://scout.example.com/api/hdhive/callback", "//evil.example.com/x", "st123", "st123"); err == nil {
		t.Fatal("应拦截协议相对开放重定向")
	}
	if err := ValidateOAuthCallbackURL("https://scout.example.com/api/hdhive/callback", "https://scout.example.com/api/hdhive/callback", "st123", "st_wrong"); err == nil {
		t.Fatal("应拦截 state 不一致的伪造回调")
	}
	if err := ValidateOAuthCallbackURL("https://scout.example.com/api/hdhive/callback", "https://scout.example.com/api/hdhive/callback", "st123", "st123"); err != nil {
		t.Fatalf("合法同源回调应放行，实际 %v", err)
	}

	// 构造授权跳转地址
	authURL, err := (HDHiveConfig{
		AuthMode: HDHiveAuthOwnOpenAPI,
		ClientID: "cli_1",
	}).BuildOAuthAuthorizeURL("https://scout.example.com/cb", "state_xyz", "read")
	if err != nil || !strings.Contains(authURL, "https://hdhive.com/oauth/authorize") {
		t.Fatalf("构造 own_openapi 授权地址失败: %s err=%v", authURL, err)
	}
	if _, err := (HDHiveConfig{
		AuthMode:       HDHiveAuthOAuthBroker,
		OAuthBrokerURL: "http://evil-broker.com",
	}).BuildOAuthAuthorizeURL("https://scout.example.com/cb", "state_xyz", ""); err == nil {
		t.Fatal("非回环 HTTP broker 地址应被拦截")
	}

	var unlockCalls int32
	var refreshCalls int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/open/oauth/token":
			atomic.AddInt32(&refreshCalls, 1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  "fresh-access-tok",
				"refresh_token": "fresh-refresh-tok",
				"expires_in":    3600,
			})
		case "/api/open/resources":
			if r.Header.Get("Authorization") != "Bearer fresh-access-tok" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"resources": []map[string]any{
					{
						"slug":        "free-1",
						"title":       "流浪地球 4K",
						"share_url":   "https://115.com/s/free123",
						"is_unlocked": true,
					},
					{
						"slug":        "paid-2",
						"unlock_ref":  "ref-2",
						"title":       "流浪地球 REMUX",
						"drive_brand": "115",
						"unlock_cost": 5,
					},
				},
			})
		case "/api/open/resources/ref-2/unlock":
			atomic.AddInt32(&unlockCalls, 1)
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 404, "message": "资源不存在或已失效"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	store := NewInMemoryHDHiveTokenStore(&HDHiveTokenBundle{
		AccessToken:  "old-tok",
		RefreshToken: "ref-tok",
		UpdatedAt:    time.Now(),
	})
	p, err := NewHDHiveProvider(HDHiveConfig{
		Enabled:    true,
		AuthMode:   HDHiveAuthOwnOpenAPI,
		BaseURL:    srv.URL,
		ClientID:   "cid",
		APIKey:     "key-secret",
		TokenStore: store,
	}, srv.Client())
	if err != nil {
		t.Fatalf("创建 HDHiveProvider 失败: %v", err)
	}
	cands, err := p.SearchWithContext(context.Background(), SearchRequest{
		Keyword: "流浪地球",
		Media:   &MediaContext{TMDBID: 535167, MediaType: "movie"},
	}, []string{"115"})
	if err != nil || len(cands) != 2 {
		t.Fatalf("HDHive 检索失败: len=%d err=%v", len(cands), err)
	}
	if refreshCalls != 1 {
		t.Fatalf("401 后应触发单次令牌刷新，实际 %d", refreshCalls)
	}
	if unlockCalls != 0 {
		t.Fatal("Search 阶段严禁调用解锁接口扣积分")
	}
	if cands[1].Extra["requiresUnlock"] != true || cands[1].Extra["unlockCost"] != 5 {
		t.Fatalf("付费候选应构造延迟取链占位，实际 %+v", cands[1].Extra)
	}
	res := p.UnlockResource(context.Background(), "paid-2", "ref-2")
	if res.OK || !res.DeadLink || !res.NotCharged {
		t.Fatalf("期望识别死链且未扣分，实际 %+v", res)
	}
}

// ============================================================================
// 4. Nullbr、在线文档、动漫聚合、小雅 PG 接口与聚影
// ============================================================================

func TestNullbrOnlineDocsAnimeXiaoyaJuying(t *testing.T) {
	// --- Nullbr ---
	var nullbrHits int32
	nullbrSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/movie/123/115":
			if atomic.AddInt32(&nullbrHits, 1) == 1 {
				w.Header().Set("Retry-After", "0.05")
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"115": []map[string]any{{"title": "沙丘 115", "share_link": "https://115.com/s/dune115?password=abcd", "size": "20GB"}},
			})
		case "/movie/123/magnet":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"magnet": []map[string]any{{"name": "沙丘 BT", "info_hash": "0123456789abcdef0123456789abcdef01234567"}},
			})
		case "/tv/456/115":
			_ = json.NewEncoder(w).Encode(map[string]any{"season_list": []map[string]any{{"season_number": 1}}})
		case "/tv/456/season/1/115":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"115": []map[string]any{{"title": "剧集 S01", "share_link": "https://115.com/s/tvs01"}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer nullbrSrv.Close()

	np, err := NewNullbrProvider(NullbrConfig{AppID: "app1", APIKey: "key1", BaseURL: nullbrSrv.URL}, nullbrSrv.Client())
	if err != nil {
		t.Fatalf("创建 NullbrProvider 失败: %v", err)
	}
	mc, err := np.SearchWithContext(context.Background(), SearchRequest{Keyword: "沙丘", Media: &MediaContext{TMDBID: 123, MediaType: "movie"}}, nil)
	if err != nil || len(mc) != 2 {
		t.Fatalf("Nullbr 电影检索异常: len=%d err=%v", len(mc), err)
	}
	tc, err := np.SearchWithContext(context.Background(), SearchRequest{Keyword: "剧集", Media: &MediaContext{TMDBID: 456, MediaType: "tv", SeasonNumber: 1}}, []string{"115"})
	if err != nil || len(tc) != 1 {
		t.Fatalf("Nullbr 剧集季号跟进异常: len=%d err=%v", len(tc), err)
	}

	// --- OnlineDocs SSRF 校验 + 腾讯/金山解析 ---
	if _, _, err := ValidateOnlineDocURL("http://docs.qq.com/sheet/abc", "qq_doc"); err == nil {
		t.Fatal("应拒绝非 HTTPS 在线文档链接")
	}
	if _, _, err := ValidateOnlineDocURL("https://evil.com/sheet/abc", "qq_doc"); err == nil {
		t.Fatal("应拒绝非白名单域名")
	}
	docSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/dop-api/opendoc":
			_ = json.NewEncoder(w).Encode(map[string]any{"padId": "pad123", "tabs": []map[string]string{{"id": "sub1"}}})
		case "/dop-api/get/sheet":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": [][]string{
					{"片名", "链接", "提取码"},
					{"奥本海默", "https://pan.quark.cn/s/opp123", "9527"},
				},
			})
		case "/l/shortslug":
			_, _ = w.Write([]byte(`<script>window.__DATA__ = {"file_id":"kf9876"};</script>`))
		case "/api/v3/office/file/kf9876/open/sheet":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"rows": []map[string]string{
					{"片名": "奥本海默", "链接": "https://www.123pan.com/s/kdoc123?pwd=xy12"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer docSrv.Close()

	odp := NewOnlineDocsProvider([]OnlineDocSourceItem{
		{ID: "d1", Label: "腾讯表", ProviderType: "qq_doc", URL: docSrv.URL + "/sheet/ABCD1234", Enabled: true, DriveProviders: []string{"quark"}},
		{ID: "d2", Label: "金山表", ProviderType: "kdocs", URL: docSrv.URL + "/l/shortslug", Enabled: true, DriveProviders: []string{"pan123"}},
	}, docSrv.Client())
	odp.allowTestEP = true
	docCands, err := odp.Search(context.Background(), "奥本海默", nil)
	if err != nil || len(docCands) != 2 {
		t.Fatalf("在线文档解析异常: len=%d err=%v", len(docCands), err)
	}

	// --- AnimeSource (AnimeGarden + Mikan 容错) ---
	animeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/resources":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"resources": []map[string]any{
					{"title": "[字幕组] 芙莉莲 01", "hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "size": "500MB", "fansubName": "LoliHouse"},
				},
			})
		case "/RSS/Search":
			_, _ = w.Write([]byte(`<rss><channel><item><title><![CDATA[[Mikan] 芙莉莲 01]]></title><guid>bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb</guid><enclosure url="https://mikan.test/x.torrent" length="600MB"/></item></channel></rss>`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer animeSrv.Close()

	ap := &AnimeSourceProvider{
		enabled:      true,
		gardenURL:    animeSrv.URL + "/resources",
		mikanBaseURL: animeSrv.URL,
		http:         newDeclarativeHTTP(animeSrv.Client(), 5*time.Second, false, nil),
	}
	ac, err := ap.Search(context.Background(), "芙莉莲", []string{"magnet"})
	if err != nil || len(ac) != 2 {
		t.Fatalf("动漫双源聚合异常: len=%d err=%v", len(ac), err)
	}

	// --- Xiaoya (纯 PG pg_trgm SQL 断言 + 内存实现) ---
	capRunner := &capturingSQLRunner{}
	pgStore := NewPostgresXiaoyaStore(capRunner)
	_, _ = pgStore.UpsertBatch(context.Background(), []XiaoyaIndexEntry{
		{EntryKey: "k1", RawTitle: "星际穿越 (2014)", ShareKind: "115", MountPath: "/电影", ShareID: "sh115", EntryPath: "/电影/星际穿越"},
	}, 10)
	_, _ = pgStore.FindEntries(context.Background(), XiaoyaSearchQuery{
		DoubanIDs:        []string{"1889243"},
		NormalizedTitles: []string{NormalizeXiaoyaTitle("星际穿越 (2014)")},
		ShareKinds:       []string{"115"},
	})
	if !strings.Contains(capRunner.lastQuery, "xunying_v2.xiaoya_index") || !strings.Contains(capRunner.lastQuery, "similarity(") {
		t.Fatalf("PostgresXiaoyaStore 未正确使用 xunying_v2.xiaoya_index 与 pg_trgm: %s", capRunner.lastQuery)
	}

	memXiaoya := NewInMemoryXiaoyaStore()
	_, _ = memXiaoya.UpsertBatch(context.Background(), []XiaoyaIndexEntry{
		{EntryKey: "x1", RawTitle: "星际穿越 (2014) {douban-1889243}", DoubanID: "1889243", ShareKind: "quark", MountPath: "/电影", ShareID: "qk123", SharePwd: "8888", EntryPath: "/电影/星际穿越"},
	}, 10)
	xp := NewXiaoyaProvider(memXiaoya, nil)
	xc, err := xp.SearchWithContext(context.Background(), SearchRequest{Keyword: "星际穿越", Media: &MediaContext{DoubanID: "1889243"}}, nil)
	if err != nil || len(xc) != 1 || xc[0].Type != "quark" || xc[0].Password != "8888" {
		t.Fatalf("XiaoyaProvider 检索异常: %+v err=%v", xc, err)
	}

	// --- Juying ---
	var jyAccessCalls int32
	jySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/csrf/":
			http.SetCookie(w, &http.Cookie{Name: "csrftoken", Value: "csrf123"})
			_ = json.NewEncoder(w).Encode(map[string]string{"csrf_token": "csrf123"})
		case "/api/app/login/":
			_ = json.NewEncoder(w).Encode(map[string]string{"token": "jy-tok"})
		case "/api/app/movies/":
			_ = json.NewEncoder(w).Encode(map[string]any{"results": []map[string]any{{"id": "mv-1", "tmdb_id": 777, "title": "周处除三害"}}})
		case "/api/app/movie/mv-1/resources/":
			_ = json.NewEncoder(w).Encode(map[string]any{"resources": []map[string]any{{"id": "res-9", "title": "4K 115", "drive_brand": "115", "unlock_cost": 2}}})
		case "/api/app/resource/res-9/access/":
			atomic.AddInt32(&jyAccessCalls, 1)
			if r.Method == http.MethodPost {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"share_url": "https://115.com/s/jy999", "password": "pass"})
		case "/api/app/checkin/do/":
			_ = json.NewEncoder(w).Encode(map[string]any{"points": 5, "message": "签到成功"})
		case "/api/app/checkin/lucky/":
			_ = json.NewEncoder(w).Encode(map[string]any{"points": 3})
		default:
			http.NotFound(w, r)
		}
	}))
	defer jySrv.Close()

	jp, err := NewJuyingProvider(JuyingConfig{Enabled: true, BaseURL: jySrv.URL, Username: "u", Password: "p"}, jySrv.Client())
	if err != nil {
		t.Fatalf("创建 JuyingProvider 失败: %v", err)
	}
	jc, err := jp.SearchWithContext(context.Background(), SearchRequest{Keyword: "周处除三害", Media: &MediaContext{TMDBID: 777}}, nil)
	if err != nil || len(jc) != 1 || jyAccessCalls != 0 {
		t.Fatalf("聚影检索异常或误触发取链: len=%d access=%d err=%v", len(jc), jyAccessCalls, err)
	}
	acc := jp.AccessResource(context.Background(), "res-9")
	if !acc.OK || acc.URL != "https://115.com/s/jy999" || jyAccessCalls != 2 {
		t.Fatalf("聚影 405 GET 回退取链失败: %+v calls=%d", acc, jyAccessCalls)
	}
	ck := jp.Checkin(context.Background(), true)
	if ck.Status != "success" || ck.PointsDelta != 5 || ck.LuckyStatus != "won" {
		t.Fatalf("聚影签到异常: %+v", ck)
	}
}

type capturingSQLRunner struct {
	lastQuery string
}

func (c *capturingSQLRunner) Query(_ context.Context, sql string, _ ...any) (XiaoyaSQLRows, error) {
	c.lastQuery = sql
	return &emptyRows{}, nil
}

func (c *capturingSQLRunner) Exec(_ context.Context, sql string, _ ...any) error {
	c.lastQuery = sql
	return nil
}

type emptyRows struct{}

func (e *emptyRows) Next() bool        { return false }
func (e *emptyRows) Scan(...any) error { return nil }
func (e *emptyRows) Err() error        { return nil }
func (e *emptyRows) Close()            {}

// ============================================================================
// 5. 波次 6 五大扩展社区源与单源故障隔离
// ============================================================================

func TestExtendedFiveCommunitySourcesAndIsolation(t *testing.T) {
	// 共享 Mock 云端过盾网关（同步 Turnstile + FlareSolverr）
	solverSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/solve":
			_ = json.NewEncoder(w).Encode(map[string]any{"token": "mock-turnstile-tok"})
		case "/v1":
			var req struct {
				URL string `json:"url"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			respHTML := "<html></html>"
			if strings.Contains(req.URL, "vodsearch") {
				respHTML = `<a href="/voddetail/101.html" title="测试电影"><span>测试电影</span></a>`
			} else if strings.Contains(req.URL, "/s/") {
				respHTML = `<div class="cover"><a title="测试电影" href="/movies/202/"></a></div><li><h2><a href="/movies/202/"></a> 测试电影</h2></li>`
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":   "ok",
				"solution": map[string]any{"status": 200, "response": respHTML, "userAgent": "CFUA/1", "cookies": []map[string]string{{"name": "cf_clearance", "value": "ok"}}},
			})
		}
	}))
	defer solverSrv.Close()
	gw := NewCloudSolverClient(CloudSolverConfig{
		TurnstileEnabled:   true,
		TurnstileMode:      TurnstileModeSyncGateway,
		TurnstileEndpoint:  solverSrv.URL,
		PageSolverEnabled:  true,
		PageSolverMode:     PageSolverFlareSolverr,
		PageSolverEndpoint: solverSrv.URL,
		TimeoutSeconds:     20,
	}, solverSrv.Client())

	// 1. Dian115（验签 P-256 IEEE P1363！）
	var capturedPub *ecdsa.PublicKey
	dianSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		verifySig := func() bool {
			if capturedPub == nil {
				return false
			}
			sigBytes, err := base64.RawURLEncoding.DecodeString(r.Header.Get("x-portal-browser-sig"))
			if err != nil || len(sigBytes) != 64 {
				return false
			}
			canonical := fmt.Sprintf("portal-browser-request/v1\n%s\n%s\n%s\n%s",
				r.Method, r.URL.Path, r.Header.Get("x-portal-browser-ts"), r.Header.Get("x-portal-browser-nonce"))
			h := sha256.Sum256([]byte(canonical))
			return ecdsa.Verify(capturedPub, h[:], new(big.Int).SetBytes(sigBytes[:32]), new(big.Int).SetBytes(sigBytes[32:]))
		}
		switch r.URL.Path {
		case "/api/portal/auth/browser-challenge":
			_ = json.NewEncoder(w).Encode(map[string]any{"proof": "proof-1", "ttl": 600})
		case "/api/portal/auth/browser-session":
			var body struct {
				PublicJWK map[string]string `json:"public_jwk"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			xb, _ := base64.RawURLEncoding.DecodeString(body.PublicJWK["x"])
			yb, _ := base64.RawURLEncoding.DecodeString(body.PublicJWK["y"])
			capturedPub = &ecdsa.PublicKey{Curve: elliptic.P256(), X: new(big.Int).SetBytes(xb), Y: new(big.Int).SetBytes(yb)}
			_ = json.NewEncoder(w).Encode(map[string]any{"server_time_ms": time.Now().UnixMilli(), "ttl": 1800})
		case "/api/portal/auth/policy":
			if !verifySig() {
				http.Error(w, "invalid sig", http.StatusForbidden)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"turnstile_enabled": true, "turnstile_site_key": "sk1"})
		case "/api/portal/auth/login":
			if !verifySig() {
				http.Error(w, "invalid sig", http.StatusForbidden)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"token": "ptok-1"})
		case "/api/portal/resource-detail":
			if !verifySig() {
				http.Error(w, "invalid sig", http.StatusForbidden)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"resource": map[string]any{"id": 55, "title": "测试电影"},
				"shares":   []map[string]any{{"id": 88, "title": "测试电影 115", "share_url": "https://115.com/s/d115abc", "receive_code": "1234"}},
			})
		case "/api/portal/signin":
			_ = json.NewEncoder(w).Encode(map[string]any{"code": "ok", "award": 6})
		default:
			http.NotFound(w, r)
		}
	}))
	defer dianSrv.Close()
	dian, err := NewDian115Provider(ExtendedSiteConfig{Enabled: true, BaseURL: dianSrv.URL, Username: "a@b.com", Password: "pw", CloudSolver: gw, HTTPClient: dianSrv.Client()})
	if err != nil {
		t.Fatalf("创建 Dian115 失败: %v", err)
	}
	dc, err := dian.SearchWithContext(context.Background(), SearchRequest{Keyword: "测试电影", Media: &MediaContext{TMDBID: 10, MediaType: "movie"}}, nil)
	if err != nil || len(dc) != 1 {
		t.Fatalf("Dian115 检索失败: len=%d err=%v", len(dc), err)
	}
	if ck := dian.Checkin(context.Background(), "normal"); ck.Status != "success" || ck.PointsDelta != 6 {
		t.Fatalf("Dian115 签到异常: %+v", ck)
	}

	// 2. HDHaven
	hdhSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/auth/registration-config":
			_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]string{"turnstile_site_key": "hdh-sk"}})
		case "/api/auth/login":
			http.SetCookie(w, &http.Cookie{Name: "hdh_session", Value: "sess-ok"})
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true})
		case "/api/resources/movie/10":
			_ = json.NewEncoder(w).Encode(map[string]any{"data": []map[string]any{{"slug": "00112233445566778899aabbccddeeff", "pan_type": "quark", "title": "测试电影 夸克", "is_unlocked": false, "unlock_points": 3}}})
		case "/api/magnets/movie/10":
			_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"results": []map[string]any{{"title": "测试电影 磁力", "magnet": "magnet:?xt=urn:btih:1111111111111111111111111111111111111111"}}}})
		case "/api/resources/unlock":
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": map[string]string{"url": "https://pan.quark.cn/s/hdh123", "access_code": "qwer"}})
		case "/api/account/checkin":
			w.WriteHeader(http.StatusConflict)
		default:
			http.NotFound(w, r)
		}
	}))
	defer hdhSrv.Close()
	hdh, err := NewHDHavenProvider(ExtendedSiteConfig{Enabled: true, BaseURL: hdhSrv.URL, Username: "u", Password: "p", MagnetEnabled: true, CloudSolver: gw, HTTPClient: hdhSrv.Client()})
	if err != nil {
		t.Fatalf("创建 HDHaven 失败: %v", err)
	}
	hc, err := hdh.SearchWithContext(context.Background(), SearchRequest{Keyword: "测试电影", Media: &MediaContext{TMDBID: 10, MediaType: "movie"}}, nil)
	if err != nil || len(hc) != 2 {
		t.Fatalf("HDHaven 检索失败: len=%d err=%v", len(hc), err)
	}
	if uRes := hdh.UnlockResource(context.Background(), "00112233445566778899aabbccddeeff"); !uRes.OK || uRes.DriveBrand != "quark" {
		t.Fatalf("HDHaven 解锁失败: %+v", uRes)
	}
	if ck := hdh.Checkin(context.Background(), "normal"); !ck.AlreadyCheckedIn {
		t.Fatalf("HDHaven 409 应识别已签到: %+v", ck)
	}

	// 3. Pianku（CF 盾 -> SolvePage + Turnstile 门控 + SSE + 302 跳转）
	var gateVerified bool
	pkSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/vodsearch/"):
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte("<title>Just a moment...</title>"))
		case r.URL.Path == "/openapi/resources/turnstile_gate.php":
			if r.Method == http.MethodPost {
				gateVerified = true
				_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"verified": gateVerified, "sitekey": "pk-sk"})
		case r.URL.Path == "/openapi/resources/fetch.php":
			_, _ = w.Write([]byte("data: {\"item\":{\"link\":\"/open.php?id=1\",\"title\":\"测试电影 115\",\"platform\":\"115\",\"password\":\"abcd\"}}\ndata: [DONE]\n"))
		case r.URL.Path == "/open.php":
			w.Header().Set("Location", "https://115.com/s/pk12345")
			w.WriteHeader(http.StatusFound)
		default:
			http.NotFound(w, r)
		}
	}))
	defer pkSrv.Close()
	pk, err := NewPiankuProvider(ExtendedSiteConfig{Enabled: true, BaseURL: pkSrv.URL, CloudSolver: gw, HTTPClient: pkSrv.Client()})
	if err != nil {
		t.Fatalf("创建 Pianku 失败: %v", err)
	}
	pc, err := pk.Search(context.Background(), "测试电影", nil)
	if err != nil || len(pc) != 1 || !strings.Contains(pc[0].URL, "https://115.com/s/pk12345") {
		t.Fatalf("Pianku 检索失败: %+v err=%v", pc, err)
	}

	// 4. SeedHub（CF 盾 -> SolvePage + Base64 磁力 + 网盘）
	magB64 := base64.StdEncoding.EncodeToString([]byte("magnet:?xt=urn:btih:2222222222222222222222222222222222222222"))
	shSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/s/" + "测试电影" + "/":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte("<title>Just a moment...</title>"))
		case "/movies/202/":
			_, _ = w.Write([]byte(`<li><a href="/link_start/?seed_id=9" title="测试电影 1080p">测试电影 1080p</a> / <code class="size">4.2GB</code></li><a href="/redirect/?redirect_to=pan_id_1" data-link="pan.quark.cn" title="测试电影 夸克">夸克</a>`))
		case "/link_start/":
			_, _ = w.Write([]byte(`<script>const data = "` + magB64 + `";</script>`))
		case "/redirect/":
			_, _ = w.Write([]byte(`<a class="direct-pan" href="https://pan.quark.cn/s/sh123?pwd=ab12">前往</a>`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer shSrv.Close()
	sh, err := NewSeedHubProvider(ExtendedSiteConfig{Enabled: true, BaseURL: shSrv.URL, CloudSolver: gw, HTTPClient: shSrv.Client()})
	if err != nil {
		t.Fatalf("创建 SeedHub 失败: %v", err)
	}
	sc, err := sh.Search(context.Background(), "测试电影", nil)
	if err != nil || len(sc) != 2 {
		t.Fatalf("SeedHub 检索失败: len=%d err=%v", len(sc), err)
	}

	// 5. Woniu（频控跳转重试 + 登录 + 网盘解析 + 签到）
	var woniuSearchHits int32
	wnSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/vodsearch/"):
			if atomic.AddInt32(&woniuSearchHits, 1) == 1 {
				_, _ = w.Write([]byte("跳转提示：请不要频繁操作，搜索时间间隔 3 秒"))
				return
			}
			_, _ = w.Write([]byte(`<a class="video-card" href="/voddetail/303/"><div class="video-title">测试电影</div></a>`))
		case r.URL.Path == "/user/login.html":
			http.SetCookie(w, &http.Cookie{Name: "user_id", Value: "1"})
			http.SetCookie(w, &http.Cookie{Name: "user_check", Value: "chk"})
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 1, "msg": "登录成功"})
		case r.URL.Path == "/voddetail/303/":
			_, _ = w.Write([]byte(`<div class="pan-link-item"><span class="pan-link-title">测试电影 115</span><a class="pan-link-btn" href="https://115.com/s/wn123?password=wxyz">打开</a></div>`))
		case r.URL.Path == "/user/checkin.html":
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 1, "info": map[string]int{"points": 10}})
		default:
			http.NotFound(w, r)
		}
	}))
	defer wnSrv.Close()
	wn, err := NewWoniuProvider(ExtendedSiteConfig{
		Enabled:    true,
		BaseURL:    wnSrv.URL,
		Username:   "u",
		Password:   "p",
		HTTPClient: wnSrv.Client(),
		Sleep:      func(context.Context, time.Duration) error { return nil },
	})
	if err != nil {
		t.Fatalf("创建 Woniu 失败: %v", err)
	}
	wc, err := wn.Search(context.Background(), "测试电影", nil)
	if err != nil || len(wc) != 1 || woniuSearchHits != 2 {
		t.Fatalf("Woniu 检索或频控重试失败: len=%d hits=%d err=%v", len(wc), woniuSearchHits, err)
	}
	if ck := wn.Checkin(context.Background()); ck.Status != "success" || ck.PointsDelta != 10 {
		t.Fatalf("Woniu 签到异常: %+v", ck)
	}

	// 单源故障隔离：把一个必然失败的源与正常源并发扇出，整体不失败且正常候选完整保留
	badSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "boom", http.StatusBadGateway)
	}))
	defer badSrv.Close()
	badWoniu, _ := NewWoniuProvider(ExtendedSiteConfig{Enabled: true, BaseURL: badSrv.URL, Username: "u", Password: "p", HTTPClient: badSrv.Client()})
	agg := providers.SearchAllSources(context.Background(), []providers.ResourceSource{badWoniu, pk, sh, wn}, "测试电影", nil)
	if len(agg.Candidates) < 4 {
		t.Fatalf("单源故障不应影响其他健康源结果，实际 %d 条", len(agg.Candidates))
	}
	if agg.Health[0].Status != providers.SourceHealthUnreachable {
		t.Fatalf("故障源健康状态应为 unreachable，实际 %+v", agg.Health[0])
	}
}

func TestCloudSolverSSRFAllowsPrivateDockerAndBlocksMetadata(t *testing.T) {
	origLookup := ssrfLookupIP
	defer func() { ssrfLookupIP = origLookup }()
	ssrfLookupIP = func(_ context.Context, host string) ([]net.IP, error) {
		switch host {
		case "flaresolverr", "byparr":
			return []net.IP{net.ParseIP("172.18.0.3")}, nil
		case "evil-meta.example":
			return []net.IP{net.ParseIP("169.254.169.254")}, nil
		case "evil-aliyun.example":
			return []net.IP{net.ParseIP("100.100.100.200")}, nil
		default:
			return []net.IP{net.ParseIP("93.184.216.34")}, nil
		}
	}

	opts := urlValidateOptions{label: "过盾网关", allowNonLoopback: true}
	allowed := []string{
		"http://192.168.1.10:8191",
		"http://172.17.0.5:8191",
		"http://flaresolverr:8191",
		"http://byparr:8191",
	}
	for _, u := range allowed {
		if _, err := validateServiceURL(u, opts); err != nil {
			t.Fatalf("自建过盾私网/容器地址 %s 应放行，实际报错: %v", u, err)
		}
	}

	blocked := []string{
		"http://169.254.169.254/latest/meta-data/",
		"http://100.100.100.200/latest/meta-data/",
		"http://metadata.google.internal/computeMetadata/v1/",
		"http://[::ffff:169.254.169.254]/",
		"http://evil-meta.example/",
		"http://evil-aliyun.example/",
	}
	for _, u := range blocked {
		if _, err := validateServiceURL(u, opts); err == nil {
			t.Fatalf("云元数据地址 %s 必须始终被拦截", u)
		}
	}
}
