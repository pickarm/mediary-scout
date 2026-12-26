package extensions

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	testOldCommit = "1111111111111111111111111111111111111111"
	testNewCommit = "abcdef0123456789abcdef0123456789abcdef01"
	testCfgDigest = "sha256:cfg0000000000000000000000000000000000000"
	testAmdDigest = "sha256:amd6400000000000000000000000000000000000"
)

type rewriteHostTransport struct {
	targets map[string]string
	base    http.RoundTripper
}

func (t *rewriteHostTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	if target, ok := t.targets[req.URL.Host]; ok {
		u, _ := url.Parse(target)
		clone.URL.Scheme = u.Scheme
		clone.URL.Host = u.Host
	}
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	return base.RoundTrip(clone)
}

func TestParseImageRefAndCommand(t *testing.T) {
	ref, err := ParseImageRef("", "")
	if err != nil {
		t.Fatalf("默认镜像解析失败: %v", err)
	}
	if ref.Registry != "ghcr.io" || ref.Repository != "pickarm/mediary-scout" || ref.Tag != "latest" {
		t.Fatalf("默认镜像引用不符合预期: %+v", ref)
	}

	refPort, err := ParseImageRef("localhost:5000/Team/App:v1.2.3", "ignored")
	if err != nil {
		t.Fatalf("带端口镜像解析失败: %v", err)
	}
	if refPort.Registry != "localhost:5000" || refPort.Repository != "team/app" || refPort.Tag != "v1.2.3" {
		t.Fatalf("带端口镜像引用异常: %+v", refPort)
	}

	for _, bad := range []string{"../evil", "https://ghcr.io/a/b", "ghcr.io/a/b@sha256:123", "ghcr.io/a/b:bad tag", "ghcr.io/"} {
		if _, err := ParseImageRef(bad, "latest"); err == nil {
			t.Errorf("非法镜像引用 %q 应被拒绝", bad)
		}
	}

	wantCmd := "docker compose -f docker-compose.fork.yml pull web && docker compose -f docker-compose.fork.yml up -d --force-recreate web"
	if got := ImageUpdateCommand(""); got != wantCmd {
		t.Fatalf("更新命令不匹配:\n期望: %s\n实际: %s", wantCmd, got)
	}
}

func TestGHCRMultiArchAnd307RedirectStripsAuthorization(t *testing.T) {
	var cdnGotAuth string
	var registryBlobGotAuth string
	var cdnCalls atomic.Int32
	var tokenCalls atomic.Int32

	cdnSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cdnCalls.Add(1)
		cdnGotAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"created": "2026-12-26T01:00:00Z",
			"config": map[string]any{
				"Labels": map[string]string{
					"org.opencontainers.image.revision": strings.ToUpper(testNewCommit),
					"org.opencontainers.image.version":  "v2.0.1",
					"org.opencontainers.image.created":  "2026-12-26T02:00:00Z",
					"org.opencontainers.image.source":   "https://github.com/pickarm/mediary-scout",
				},
			},
		})
	}))
	defer cdnSrv.Close()

	registrySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/token":
			tokenCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"token": "secret-ghcr-token"})
		case r.URL.Path == "/v2/pickarm/mediary-scout/manifests/latest":
			if r.Header.Get("Authorization") != "Bearer secret-ghcr-token" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/vnd.oci.image.index.v1+json")
			w.Header().Set("Docker-Content-Digest", "sha256:indexdigest")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"manifests": []map[string]any{
					{
						"digest":      "sha256:attestation",
						"platform":    map[string]string{"os": "unknown", "architecture": "unknown"},
						"annotations": map[string]string{"vnd.docker.reference.type": "attestation-manifest"},
					},
					{
						"digest":   "sha256:arm64digest",
						"platform": map[string]string{"os": "linux", "architecture": "arm64"},
					},
					{
						"digest":   testAmdDigest,
						"platform": map[string]string{"os": "linux", "architecture": "amd64"},
					},
				},
			})
		case r.URL.Path == "/v2/pickarm/mediary-scout/manifests/"+testAmdDigest:
			w.Header().Set("Content-Type", "application/vnd.oci.image.manifest.v1+json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"config": map[string]string{"digest": testCfgDigest},
			})
		case r.URL.Path == "/v2/pickarm/mediary-scout/blobs/"+testCfgDigest:
			registryBlobGotAuth = r.Header.Get("Authorization")
			// 模拟 GHCR 307 跨源重定向至 CDN 对象存储
			w.Header().Set("Location", cdnSrv.URL+"/blob/config.json")
			w.WriteHeader(http.StatusTemporaryRedirect)
		default:
			http.NotFound(w, r)
		}
	}))
	defer registrySrv.Close()

	checker := NewImageUpdateChecker(ImageUpdateCheckerOptions{
		BuildCommit:       testOldCommit,
		BuildVersion:      "v2.0.0",
		AllowInsecureHTTP: true,
		RegistryScheme:    "http",
		HTTPClient: &http.Client{
			Transport: &rewriteHostTransport{
				targets: map[string]string{
					"ghcr.io": registrySrv.URL,
				},
			},
		},
	})

	report := checker.CheckReport(context.Background(), CheckOptions{})
	if !report.Remote.OK {
		t.Fatalf("镜像检测应成功，实际失败原因=%s status=%d", report.Remote.Reason, report.Remote.StatusCode)
	}
	if report.Status != "available" {
		t.Fatalf("期望 status=available，实际=%s", report.Status)
	}
	if report.RemoteCommit != testNewCommit || report.RemoteVersion != "v2.0.1" {
		t.Fatalf("提取的 OCI labels 不符: commit=%s version=%s", report.RemoteCommit, report.RemoteVersion)
	}
	if report.Message != "检测到新镜像，请更新容器" {
		t.Fatalf("提示文案不符: %s", report.Message)
	}
	if tokenCalls.Load() != 1 || cdnCalls.Load() != 1 {
		t.Fatalf("请求次数异常: token=%d cdn=%d", tokenCalls.Load(), cdnCalls.Load())
	}
	if registryBlobGotAuth != "Bearer secret-ghcr-token" {
		t.Fatalf("向 Registry 请求 blob 时应携带 Bearer Token，实际=%q", registryBlobGotAuth)
	}
	if cdnGotAuth != "" {
		t.Fatalf("307 跨源重定向至 CDN 必须剥离 Authorization 头，实际泄漏了 %q", cdnGotAuth)
	}
}

func TestGHCRSingleflightSWRTieredTTLAndManualCooldown(t *testing.T) {
	var upstreamCalls atomic.Int32
	var commitToServe atomic.Value
	commitToServe.Store(testOldCommit)
	var failMode atomic.Int32 // 0=ok, 1=500 unreachable, 2=404 not_found

	currentNow := time.Date(2026, 12, 26, 8, 0, 0, 0, time.UTC)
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

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"token": "tok"})
		case "/v2/pickarm/mediary-scout/manifests/latest":
			upstreamCalls.Add(1)
			time.Sleep(35 * time.Millisecond)
			switch failMode.Load() {
			case 1:
				w.WriteHeader(http.StatusBadGateway)
				return
			case 2:
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Type", "application/vnd.oci.image.manifest.v1+json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"config": map[string]string{"digest": "sha256:" + commitToServe.Load().(string)},
			})
		default:
			if strings.HasPrefix(r.URL.Path, "/v2/pickarm/mediary-scout/blobs/sha256:") {
				commit := strings.TrimPrefix(r.URL.Path, "/v2/pickarm/mediary-scout/blobs/sha256:")
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"config": map[string]any{
						"Labels": map[string]string{
							"org.opencontainers.image.revision": commit,
						},
					},
				})
				return
			}
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	checker := NewImageUpdateChecker(ImageUpdateCheckerOptions{
		BuildCommit:       testOldCommit,
		AllowInsecureHTTP: true,
		RegistryScheme:    "http",
		Now:               nowFn,
		HTTPClient: &http.Client{
			Transport: &rewriteHostTransport{
				targets: map[string]string{"ghcr.io": srv.URL},
			},
		},
	})

	// 1. Singleflight：10 个并发请求只打 1 次上游 manifest
	var wg sync.WaitGroup
	results := make([]RemoteImageStatus, 10)
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			results[idx] = checker.Check(context.Background(), CheckOptions{})
		}(i)
	}
	wg.Wait()
	if upstreamCalls.Load() != 1 {
		t.Fatalf("Singleflight 失效: 10 个并发请求期望只打 1 次上游，实际=%d", upstreamCalls.Load())
	}
	for i, r := range results {
		if !r.OK || r.Commit != testOldCommit {
			t.Fatalf("并发结果[%d]异常: %+v", i, r)
		}
	}

	// 2. 成功 TTL 30 分钟内命中缓存
	advance(20 * time.Minute)
	_ = checker.Check(context.Background(), CheckOptions{})
	if upstreamCalls.Load() != 1 {
		t.Fatalf("30 分钟缓存期内不应重查上游，实际=%d", upstreamCalls.Load())
	}

	// 3. 超过 30 分钟后配合 AllowStale (SWR)：立即返回旧值并在后台刷新为新提交
	commitToServe.Store(testNewCommit)
	advance(11 * time.Minute)
	staleRes := checker.Check(context.Background(), CheckOptions{AllowStale: true})
	if staleRes.Commit != testOldCommit {
		t.Fatalf("SWR 应立即返回旧缓存值，实际=%s", staleRes.Commit)
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if upstreamCalls.Load() >= 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	// 等待后台刷新写入完成
	time.Sleep(80 * time.Millisecond)
	freshRes := checker.Check(context.Background(), CheckOptions{})
	if freshRes.Commit != testNewCommit {
		t.Fatalf("SWR 后台刷新后应得到新提交，实际=%s", freshRes.Commit)
	}

	// 4. unreachable 缓存 5 分钟
	failMode.Store(1)
	unreach := checker.Check(context.Background(), CheckOptions{Force: true})
	if unreach.OK || unreach.Reason != ReasonUnreachable {
		t.Fatalf("期望 unreachable，实际=%+v", unreach)
	}
	beforeUnreach := upstreamCalls.Load()
	advance(4 * time.Minute)
	_ = checker.Check(context.Background(), CheckOptions{})
	if upstreamCalls.Load() != beforeUnreach {
		t.Fatalf("unreachable 5 分钟内应命中负缓存")
	}

	// 5. 404 缓存 10 分钟
	failMode.Store(2)
	notFound := checker.Check(context.Background(), CheckOptions{Force: true})
	if notFound.OK || notFound.Reason != ReasonNotFound {
		t.Fatalf("期望 not_found，实际=%+v", notFound)
	}
	beforeNF := upstreamCalls.Load()
	advance(9 * time.Minute)
	_ = checker.Check(context.Background(), CheckOptions{})
	if upstreamCalls.Load() != beforeNF {
		t.Fatalf("404 10 分钟内应命中负缓存")
	}

	// 6. 15 秒手动刷新冷却
	if allowed, _ := checker.AcquireManualCheckSlot(); !allowed {
		t.Fatalf("第 1 次手动检查应放行")
	}
	advance(10 * time.Second)
	if allowed, retryAfter := checker.AcquireManualCheckSlot(); allowed || retryAfter != 5*time.Second {
		t.Fatalf("10 秒内二次手动检查应被拒绝且 retryAfter=5s，实际 allowed=%v retryAfter=%v", allowed, retryAfter)
	}
	advance(5 * time.Second)
	if allowed, _ := checker.AcquireManualCheckSlot(); !allowed {
		t.Fatalf("满 15 秒后手动检查应再次放行")
	}
}

func TestUpdateHoldControllerEndpoints(t *testing.T) {
	ctrl := NewUpdateHoldController(UpdateHoldOptions{
		AuthCheck: func(r *http.Request) bool {
			return r.Header.Get("Authorization") == "Bearer updater-secret"
		},
	})

	// 未授权拦截
	recUnauth := httptest.NewRecorder()
	ctrl.HandleBusy(recUnauth, httptest.NewRequest(http.MethodGet, "/api/update/busy", nil))
	if recUnauth.Code != http.StatusUnauthorized {
		t.Fatalf("未授权应返回 401，实际=%d", recUnauth.Code)
	}

	// 非法 JSON 返回 400
	badReq := httptest.NewRequest(http.MethodPost, "/api/update/hold", bytes.NewBufferString(`{"hold":"yes"}`))
	badReq.Header.Set("Authorization", "Bearer updater-secret")
	recBad := httptest.NewRecorder()
	ctrl.HandleHold(recBad, badReq)
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("非法 hold 参数应返回 400，实际=%d", recBad.Code)
	}

	// 开启冻结
	holdReq := httptest.NewRequest(http.MethodPost, "/api/update/hold", bytes.NewBufferString(`{"hold":true}`))
	holdReq.Header.Set("Authorization", "Bearer updater-secret")
	recHold := httptest.NewRecorder()
	ctrl.HandleHold(recHold, holdReq)
	if recHold.Code != http.StatusOK || !ctrl.IsHoldActive() {
		t.Fatalf("开启 hold 失败: code=%d active=%v", recHold.Code, ctrl.IsHoldActive())
	}

	// 在途任务计数驱动 busy=true
	done := ctrl.BeginInFlight()
	busyReq := httptest.NewRequest(http.MethodGet, "/api/update/busy", nil)
	busyReq.Header.Set("Authorization", "Bearer updater-secret")
	recBusy := httptest.NewRecorder()
	ctrl.HandleBusy(recBusy, busyReq)
	if !strings.Contains(recBusy.Body.String(), `"busy":true`) {
		t.Fatalf("在途任务期间应返回 busy:true，实际=%s", recBusy.Body.String())
	}
	done()

	recIdle := httptest.NewRecorder()
	ctrl.HandleBusy(recIdle, busyReq)
	if !strings.Contains(recIdle.Body.String(), `"busy":false`) {
		t.Fatalf("任务完成后应返回 busy:false，实际=%s", recIdle.Body.String())
	}

	// 解除冻结
	releaseReq := httptest.NewRequest(http.MethodPost, "/api/update/hold", bytes.NewBufferString(`{"hold":false}`))
	releaseReq.Header.Set("Authorization", "Bearer updater-secret")
	recRel := httptest.NewRecorder()
	ctrl.HandleHold(recRel, releaseReq)
	if recRel.Code != http.StatusOK || ctrl.IsHoldActive() {
		t.Fatalf("解除 hold 失败: code=%d active=%v", recRel.Code, ctrl.IsHoldActive())
	}
}

func TestGHCRSingleflightCallerCancelAndPanicRecovery(t *testing.T) {
	// 1. 首个请求取消不得连累共享同一 Singleflight 的后续并发等待者
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"token": "tok"})
		case "/v2/pickarm/mediary-scout/manifests/latest":
			select {
			case entered <- struct{}{}:
			default:
			}
			<-release
			w.Header().Set("Content-Type", "application/vnd.oci.image.manifest.v1+json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"config": map[string]string{"digest": testCfgDigest},
			})
		case "/v2/pickarm/mediary-scout/blobs/" + testCfgDigest:
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"config": map[string]any{
					"Labels": map[string]string{"org.opencontainers.image.revision": testNewCommit},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	checker := NewImageUpdateChecker(ImageUpdateCheckerOptions{
		BuildCommit:       testOldCommit,
		AllowInsecureHTTP: true,
		RegistryScheme:    "http",
		TotalBudget:       5 * time.Second,
		HTTPClient: &http.Client{
			Transport: &rewriteHostTransport{targets: map[string]string{"ghcr.io": srv.URL}},
		},
	})

	ctx1, cancel1 := context.WithCancel(context.Background())
	res1Ch := make(chan RemoteImageStatus, 1)
	res2Ch := make(chan RemoteImageStatus, 1)

	go func() { res1Ch <- checker.Check(ctx1, CheckOptions{Force: true}) }()
	<-entered
	go func() { res2Ch <- checker.Check(context.Background(), CheckOptions{}) }()
	time.Sleep(15 * time.Millisecond)

	// 取消首个调用方
	cancel1()
	res1 := <-res1Ch
	if res1.OK {
		t.Fatalf("已取消的首个调用方不应返回成功: %+v", res1)
	}
	close(release)
	res2 := <-res2Ch
	if !res2.OK || res2.Commit != testNewCommit {
		t.Fatalf("首个调用方取消不应连累并发等待者，期望拿到 %s，实际: %+v", testNewCommit, res2)
	}

	// 2. 后台协程发生 panic 时必须释放 inFlight 并关闭 done，绝不死锁
	var shouldPanic atomic.Bool
	shouldPanic.Store(true)
	panicChecker := NewImageUpdateChecker(ImageUpdateCheckerOptions{
		BuildCommit:       testOldCommit,
		AllowInsecureHTTP: true,
		RegistryScheme:    "http",
		TotalBudget:       3 * time.Second,
		HTTPClient: &http.Client{
			Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if shouldPanic.Load() {
					panic("simulated transport panic")
				}
				return (&rewriteHostTransport{targets: map[string]string{"ghcr.io": srv.URL}}).RoundTrip(req)
			}),
		},
	})

	doneCh := make(chan RemoteImageStatus, 1)
	go func() {
		doneCh <- panicChecker.Check(context.Background(), CheckOptions{Force: true})
	}()
	select {
	case r := <-doneCh:
		if r.OK {
			t.Fatalf("panic 场景应返回失败状态，实际: %+v", r)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Singleflight 发生 panic 后未关闭 done 导致永久死锁")
	}

	// 恢复正常传输后再次检查应立即成功，证明 inFlight 已被清理
	shouldPanic.Store(false)
	okRes := panicChecker.Check(context.Background(), CheckOptions{Force: true})
	if !okRes.OK || okRes.Commit != testNewCommit {
		t.Fatalf("panic 恢复后再次查询失败: %+v", okRes)
	}
}
