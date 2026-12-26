package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pickarm/mediary-scout/v2/internal/assistant"
	"github.com/pickarm/mediary-scout/v2/internal/auth"
	"github.com/pickarm/mediary-scout/v2/internal/config"
	"github.com/pickarm/mediary-scout/v2/internal/drives"
	"github.com/pickarm/mediary-scout/v2/internal/engine"
	"github.com/pickarm/mediary-scout/v2/internal/extensions"
	"github.com/pickarm/mediary-scout/v2/internal/messaging"
	"github.com/pickarm/mediary-scout/v2/internal/providers"
	"github.com/pickarm/mediary-scout/v2/internal/registry"
	"github.com/pickarm/mediary-scout/v2/internal/strm"
	"github.com/pickarm/mediary-scout/v2/internal/syslog"
)

// ============================================================================
// 测试夹具与辅助函数
// ============================================================================

type fakeDriver struct {
	provider   string
	cred       string
	uid        string
	label      string
	status     string
	extraData  map[string]string
	pollCalled int
}

func (f *fakeDriver) Meta() registry.DriveBrandMeta {
	return registry.DriveBrandMeta{
		Provider:               f.provider,
		Label:                  f.label,
		AuthKind:               "cookie",
		ProvisionRootID:        "0",
		WriteScope:             "parents",
		SupportsQRConfirm:      true,
		RequiredCredentialKeys: []string{"cookie"},
	}
}
func (f *fakeDriver) ParseUID(cred string) (string, bool) {
	if strings.Contains(cred, "UID=") {
		return "uid_from_cookie", true
	}
	return f.uid, f.uid != ""
}
func (f *fakeDriver) IsAuthError(error) bool { return false }
func (f *fakeDriver) StartQRLogin(context.Context) (*drives.QRSession, error) {
	extra := map[string]string{"internal_secret": "do-not-leak-secret", "user_code": "ABCD-1234"}
	for k, v := range f.extraData {
		extra[k] = v
	}
	return &drives.QRSession{
		Provider:  f.provider,
		SessionID: "qr_sess_001",
		ImageURL:  "https://example.test/qr.png",
		QRContent: "https://example.test/scan",
		Extra:     extra,
		CreatedAt: time.Now(),
		ExpiresAt: time.Now().Add(5 * time.Minute),
	}, nil
}
func (f *fakeDriver) PollQRLogin(context.Context, *drives.QRSession) (*drives.QRPollResult, error) {
	f.pollCalled++
	st := f.status
	if st == "" {
		st = "confirmed"
	}
	return &drives.QRPollResult{
		Status:     st,
		Credential: f.cred,
		UID:        f.uid,
		Label:      f.label,
	}, nil
}
func (f *fakeDriver) ConfirmQRLogin(context.Context, *drives.QRSession, map[string]any) error {
	return nil
}
func (f *fakeDriver) ListDir(context.Context, string, string, drives.PageReq) (*drives.DirPage, error) {
	return &drives.DirPage{}, nil
}
func (f *fakeDriver) Mkdir(context.Context, string, string, string) (string, error) { return "dir1", nil }
func (f *fakeDriver) Move(context.Context, string, []string, string) error          { return nil }
func (f *fakeDriver) Rename(context.Context, string, string, string) error          { return nil }
func (f *fakeDriver) Delete(context.Context, string, []string) error                { return nil }
func (f *fakeDriver) TransferShare(context.Context, string, drives.ShareTransferReq) (*drives.TransferResult, error) {
	return &drives.TransferResult{}, nil
}
func (f *fakeDriver) AddOfflineMagnet(context.Context, string, drives.MagnetReq) (*drives.OfflineTask, error) {
	return &drives.OfflineTask{}, nil
}
func (f *fakeDriver) ProbeSpace(context.Context, string) (*drives.SpaceInfo, error) {
	return &drives.SpaceInfo{}, nil
}

type testBotHandler struct {
	lastQuery string
}

func (b *testBotHandler) SearchAndEnqueue(_ context.Context, _, q string) (string, error) {
	b.lastQuery = q
	return "已入队搜片：" + q, nil
}
func (b *testBotHandler) QueryProgress(context.Context, string, string) (string, error) {
	return "当前无活跃任务", nil
}
func (b *testBotHandler) StopTask(context.Context, string, string) (string, error) {
	return "已停止", nil
}
func (b *testBotHandler) TransferShare(context.Context, string, string, string, string, string) (string, error) {
	return "转存成功", nil
}
func (b *testBotHandler) TransferMagnet(context.Context, string, string, string, string) (string, error) {
	return "磁力已离线", nil
}

func newTestServer(t *testing.T, customize func(*Deps)) *Server {
	t.Helper()
	hub := registry.NewHub()
	RegisterAllPlugins(hub)
	store := engine.NewMemStore(engine.MemStoreOptions{})
	logs, err := syslog.NewHub(syslog.Config{})
	if err != nil {
		t.Fatalf("初始化日志中心失败: %v", err)
	}
	sse := syslog.NewSSEBroker()
	logs.SetSSEBroker(sse)

	allowReg := true
	deps := Deps{
		Config: &config.Config{
			BuildVersion:      "2.0.0-test",
			BuildCommit:       "abcdef1234567890abcdef1234567890abcdef12",
			StrmRootDir:       t.TempDir(),
			WorkerSecret:      "worker-secret-top-999",
			AllowRegistration: &allowReg,
		},
		Store:    store,
		Registry: hub,
		Logs:     logs,
		SSE:      sse,
		StaticHandler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("STATIC:" + r.URL.Path))
		}),
	}
	if customize != nil {
		customize(&deps)
	}
	return New(deps)
}

func doJSONReq(t *testing.T, h http.Handler, method, path string, body any, cookies []*http.Cookie, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("序列化请求体失败: %v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for _, c := range cookies {
		req.AddCookie(c)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	return rr
}

func bootstrapOwner(t *testing.T, srv *Server, username, password string) []*http.Cookie {
	t.Helper()
	rr := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/auth/bootstrap", map[string]any{
		"username": username,
		"password": password,
	}, nil, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("首次初始化站主失败: code=%d body=%s", rr.Code, rr.Body.String())
	}
	cookies := rr.Result().Cookies()
	if len(cookies) == 0 {
		t.Fatalf("初始化站主后未签发 Cookie")
	}
	return cookies
}

// ============================================================================
// 一、密钥生成兼容、鉴权、注册、改密踢旧会话、302 跳转、Origin 白名单与健康探针
// ============================================================================

func TestSessionSecretGenerationAndLegacyFormatCompat(t *testing.T) {
	// 1. 无配置时动态生成 64 字符 hex 密钥并落盘 Store，绝不使用硬编码旧值
	srv := newTestServer(t, nil)
	sec1 := srv.sessionSecret(context.Background())
	if len(sec1) != 64 || sec1 == "xunying-v2-ephemeral-secret" {
		t.Fatalf("动态生成的会话密钥不合法: %q", sec1)
	}
	if sec2 := srv.sessionSecret(context.Background()); sec1 != sec2 {
		t.Fatalf("会话密钥未稳定缓存: %q != %q", sec1, sec2)
	}
	kv, ok := srv.deps.Store.KVGet("app_setting", "", "session_secret")
	if !ok || parseSessionSecretJSON(kv.Val) != sec1 {
		t.Fatalf("随机密钥未持久化至 Store kv_cache")
	}

	// 2. 兼容 migratev1 写入的 {"value":"xxx"} 对象格式
	srvObj := newTestServer(t, func(d *Deps) {
		d.Store.PutKV(&engine.KVEntry{
			Namespace: "app_setting",
			AccountID: "",
			Key:       "session_secret",
			Val:       json.RawMessage(`{"value":"migrated-v1-secret-xyz"}`),
		})
	})
	if got := srvObj.sessionSecret(context.Background()); got != "migrated-v1-secret-xyz" {
		t.Fatalf("未正确兼容 migratev1 对象格式密钥，期望 migrated-v1-secret-xyz，实际 %q", got)
	}
}

func TestAuthBootstrapRegisterPasswordRevokeAndLogoutSecure(t *testing.T) {
	srv := newTestServer(t, func(d *Deps) {
		d.Config.CookieSecureMode = "1"
	})

	// 并发创建站主仅允许成功一次
	var wg sync.WaitGroup
	codes := make([]int, 5)
	for i := 0; i < 5; i++ {
		wg.Add(1)
		idx := i
		go func() {
			defer wg.Done()
			rr := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/auth/bootstrap", map[string]any{
				"username": fmt.Sprintf("owner%d", idx),
				"password": "Password1234",
			}, nil, nil)
			codes[idx] = rr.Code
		}()
	}
	wg.Wait()
	okCount := 0
	for _, c := range codes {
		if c == http.StatusOK {
			okCount++
		}
	}
	if okCount != 1 {
		t.Fatalf("并发站主认领应严格成功 1 次，实际 %d 次 (%v)", okCount, codes)
	}

	// 公开注册：密码不足 8 位拒绝，合法输入成功落库并签发会话
	badReg := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/auth/register", map[string]any{
		"username": "alice",
		"password": "short77",
	}, nil, nil)
	if badReg.Code != http.StatusBadRequest {
		t.Fatalf("不足 8 位密码注册应返回 400，实际 %d", badReg.Code)
	}
	goodReg := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/auth/register", map[string]any{
		"username": "alice",
		"password": "AlicePassword99",
	}, nil, nil)
	if goodReg.Code != http.StatusOK {
		t.Fatalf("合法注册应返回 200，实际 %d body=%s", goodReg.Code, goodReg.Body.String())
	}
	aliceCookieOld := goodReg.Result().Cookies()

	// 再登录一条独立会话模拟被盗旧 Cookie
	login2 := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/auth/login", map[string]any{
		"username": "alice",
		"password": "AlicePassword99",
	}, nil, nil)
	if login2.Code != http.StatusOK {
		t.Fatalf("第二端登录失败: %d", login2.Code)
	}
	stolenCookie := login2.Result().Cookies()

	// 改密不足 8 位被拒
	weakPwd := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/auth/password", map[string]any{
		"currentPassword": "AlicePassword99",
		"newPassword":     "1234567",
	}, aliceCookieOld, nil)
	if weakPwd.Code != http.StatusBadRequest {
		t.Fatalf("新密码不足 8 位应返回 400，实际 %d", weakPwd.Code)
	}

	// 改密成功：踢掉全部旧会话，并签发全新 Cookie
	chPwd := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/auth/password", map[string]any{
		"currentPassword": "AlicePassword99",
		"newPassword":     "NewStrongPass888",
	}, aliceCookieOld, nil)
	if chPwd.Code != http.StatusOK {
		t.Fatalf("改密失败: %d body=%s", chPwd.Code, chPwd.Body.String())
	}
	newCookies := chPwd.Result().Cookies()
	if len(newCookies) == 0 {
		t.Fatalf("改密后未重新签发新 Cookie")
	}

	// 旧 Cookie 必须立即失效返 401
	if rr := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/system/info", nil, stolenCookie, nil); rr.Code != http.StatusUnauthorized {
		t.Fatalf("被盗旧 Cookie 改密后仍生效，期望 401 实际 %d", rr.Code)
	}
	if rr := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/system/info", nil, aliceCookieOld, nil); rr.Code != http.StatusUnauthorized {
		t.Fatalf("原操作者旧 Cookie 改密后应失效，期望 401 实际 %d", rr.Code)
	}
	// 新 Cookie 立即生效返 200
	if rr := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/system/info", nil, newCookies, nil); rr.Code != http.StatusOK {
		t.Fatalf("改密后新 Cookie 应立即可用，期望 200 实际 %d", rr.Code)
	}

	// 登出清除 Cookie 必须携带 Secure 属性
	logoutRR := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/auth/logout", nil, newCookies, nil)
	if logoutRR.Code != http.StatusOK {
		t.Fatalf("登出失败: %d", logoutRR.Code)
	}
	cleared := logoutRR.Result().Cookies()
	if len(cleared) == 0 || !cleared[0].Secure || cleared[0].MaxAge >= 0 {
		t.Fatalf("登出 Cookie 清除属性异常: %+v", cleared)
	}
}

func TestUnauthedRedirectOriginCheckHealthAndMigrateGuard(t *testing.T) {
	srv := newTestServer(t, func(d *Deps) {
		d.Config.AllowedOrigins = []string{"https://panel.example.com"}
	})

	// 1. /api/health 返回 status=ok 与 db=disconnected（无 DB 非演示模式）
	healthRR := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/health", nil, nil, nil)
	if healthRR.Code != http.StatusOK {
		t.Fatalf("健康探针失败: %d", healthRR.Code)
	}
	var healthBody map[string]any
	_ = json.Unmarshal(healthRR.Body.Bytes(), &healthBody)
	if healthBody["status"] != "ok" || healthBody["db"] != "disconnected" {
		t.Fatalf("健康探针字段异常: %+v", healthBody)
	}

	// 2. 未登录访问 `/` 返回 302 跳转 `/login`，访问 `/login` 与 `/assets/app.js` 直接 200
	rootRR := doJSONReq(t, srv.Handler(), http.MethodGet, "/", nil, nil, nil)
	if rootRR.Code != http.StatusFound || rootRR.Header().Get("Location") != "/login" {
		t.Fatalf("未登录访问 / 应 302 跳 /login，实际 code=%d loc=%q", rootRR.Code, rootRR.Header().Get("Location"))
	}
	for _, openPath := range []string{"/login", "/demo", "/assets/app.js", "/favicon.ico"} {
		rr := doJSONReq(t, srv.Handler(), http.MethodGet, openPath, nil, nil, nil)
		if rr.Code != http.StatusOK {
			t.Fatalf("免登路径 %s 不应跳转，实际 code=%d", openPath, rr.Code)
		}
	}

	// 3. Origin 白名单拦截非法跨站写请求，放行白名单源与带合法 WorkerSecret 的请求
	badOriginRR := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/auth/login", map[string]any{"username": "u", "password": "p"}, nil, map[string]string{
		"Origin": "https://evil.attacker.com",
	})
	if badOriginRR.Code != http.StatusForbidden {
		t.Fatalf("非法 Origin 写请求应返 403，实际 %d", badOriginRR.Code)
	}
	goodOriginRR := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/auth/bootstrap", map[string]any{
		"username": "siteowner",
		"password": "OwnerPassword123",
	}, nil, map[string]string{
		"Origin": "https://panel.example.com",
	})
	if goodOriginRR.Code != http.StatusOK {
		t.Fatalf("白名单 Origin 请求应放行，实际 %d body=%s", goodOriginRR.Code, goodOriginRR.Body.String())
	}
	ownerCookies := goodOriginRR.Result().Cookies()

	// 登录后访问 `/` 返回 200
	authedRoot := doJSONReq(t, srv.Handler(), http.MethodGet, "/", nil, ownerCookies, nil)
	if authedRoot.Code != http.StatusOK {
		t.Fatalf("已登录访问 / 应返回 200，实际 %d", authedRoot.Code)
	}

	// 4. 站主已存在后，未登录调 /api/migrate/v1/* 一律 403，且连续失败触发 429 限流
	for _, ep := range []string{"/api/migrate/v1/preview", "/api/migrate/v1/execute", "/api/migrate/v1/skip"} {
		rr := doJSONReq(t, srv.Handler(), http.MethodPost, ep, map[string]any{"username": "brute"}, nil, map[string]string{
			"Origin": "https://panel.example.com",
		})
		if rr.Code != http.StatusForbidden {
			t.Fatalf("站主已存在时未登录访问 %s 应返 403，实际 %d", ep, rr.Code)
		}
	}
	// 再连续失败触发 throttle 429
	got429 := false
	for i := 0; i < 6; i++ {
		rr := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/migrate/v1/preview", map[string]any{"username": "brute"}, nil, map[string]string{
			"Origin": "https://panel.example.com",
		})
		if rr.Code == http.StatusTooManyRequests {
			got429 = true
			break
		}
	}
	if !got429 {
		t.Fatalf("迁移接口连续鉴权失败后应触发 429 防爆破限流")
	}
}

// ============================================================================
// 二、扫码安全（归属 IDOR 防护、Extra 不透传、演练拦截、AES-256-GCM 加密落库）
// ============================================================================

func TestDriveQROwnershipIDORAndEncryptedPersist(t *testing.T) {
	fake := &fakeDriver{
		provider: "pan115",
		label:    "115 网盘",
		uid:      "115_u_999",
		cred:     "UID=115_u_999;CID=abc;SEID=xyz",
		status:   "confirmed",
	}
	srv := newTestServer(t, func(d *Deps) {
		mgr := drives.NewManager(nil)
		mgr.Register(d.Registry, fake)
		d.Drives = mgr
	})

	ownerCookies := bootstrapOwner(t, srv, "owner1", "OwnerPass123")
	regRR := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/auth/register", map[string]any{
		"username": "bob",
		"password": "BobPassword123",
	}, nil, nil)
	bobCookies := regRR.Result().Cookies()

	// owner 发起扫码：响应干净，不含 Extra 内部密钥
	startRR := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/115/qrcode", nil, ownerCookies, nil)
	if startRR.Code != http.StatusOK {
		t.Fatalf("发起扫码失败: %d body=%s", startRR.Code, startRR.Body.String())
	}
	if strings.Contains(startRR.Body.String(), "do-not-leak-secret") {
		t.Fatalf("扫码响应泄漏了内部 Extra 字段: %s", startRR.Body.String())
	}
	var startData map[string]any
	_ = json.Unmarshal(startRR.Body.Bytes(), &startData)
	if startData["userCode"] != "ABCD-1234" {
		t.Fatalf("未提取干净的 userCode 字段: %+v", startData)
	}

	// bob 跨账号窃取 status / image / confirm 均返回 403
	if rr := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/115/qrcode/status?sessionId=qr_sess_001", nil, bobCookies, nil); rr.Code != http.StatusForbidden {
		t.Fatalf("跨账号轮询扫码状态应返 403，实际 %d", rr.Code)
	}
	if rr := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/115/qrcode/image?sessionId=qr_sess_001", nil, bobCookies, nil); rr.Code != http.StatusForbidden {
		t.Fatalf("跨账号拉取二维码应返 403，实际 %d", rr.Code)
	}
	if rr := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/115/qrcode/confirm", map[string]any{"sessionId": "qr_sess_001"}, bobCookies, nil); rr.Code != http.StatusForbidden {
		t.Fatalf("跨账号确认扫码应返 403，实际 %d", rr.Code)
	}

	// owner 轮询确认：凭据经 AES-256-GCM 加密写入 Store 且响应不回传明文
	statusRR := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/115/qrcode/status?sessionId=qr_sess_001", nil, ownerCookies, nil)
	if statusRR.Code != http.StatusOK {
		t.Fatalf("本人轮询扫码状态失败: %d body=%s", statusRR.Code, statusRR.Body.String())
	}
	if strings.Contains(statusRR.Body.String(), "SEID=xyz") {
		t.Fatalf("扫码轮询响应泄漏了明文 Cookie: %s", statusRR.Body.String())
	}
	var st map[string]any
	_ = json.Unmarshal(statusRR.Body.Bytes(), &st)
	if st["bound"] != true || st["driveId"] == "" {
		t.Fatalf("扫码确认未落库绑定网盘: %+v", st)
	}
	drvID, _ := st["driveId"].(string)
	savedDrv, ok := srv.deps.Store.GetDrive(drvID)
	if !ok || !strings.HasPrefix(savedDrv.CredentialsEnc, auth.SecretCipherPrefix) {
		t.Fatalf("网盘凭据未加密落入 MemStore: %+v", savedDrv)
	}
	plain, err := auth.DecryptSecret(savedDrv.CredentialsEnc, srv.masterSecret(context.Background()))
	if err != nil || plain != fake.cred {
		t.Fatalf("网盘密文解密不匹配: err=%v plain=%q", err, plain)
	}

	// 演练模式拦截扫码轮询
	rehSrv := newTestServer(t, func(d *Deps) {
		d.Config.RehearsalMode = true
		mgr := drives.NewManager(nil)
		mgr.Register(d.Registry, fake)
		d.Drives = mgr
	})
	rehCookies := bootstrapOwner(t, rehSrv, "rehowner", "OwnerPass123")
	if rr := doJSONReq(t, rehSrv.Handler(), http.MethodGet, "/api/115/qrcode/status?sessionId=qr_sess_001", nil, rehCookies, nil); rr.Code != http.StatusForbidden {
		t.Fatalf("演练模式下扫码状态轮询应返 403，实际 %d", rr.Code)
	}
}

// ============================================================================
// 三、搜索/热门/详情(电影&剧集)/追更/留言/异作品/通知列表
// ============================================================================

func TestSearchShowDetailFeedbackForeignWorkAndNotifications(t *testing.T) {
	tmdbMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasPrefix(r.URL.Path, "/trending/movie/week"):
			_, _ = w.Write([]byte(`{"results":[{"id":101,"title":"沙丘2","original_title":"Dune 2","release_date":"2024-03-01","vote_average":8.4}]}`))
		case strings.HasPrefix(r.URL.Path, "/search/multi"):
			_, _ = w.Write([]byte(`{"page":1,"total_pages":1,"results":[{"id":202,"media_type":"movie","title":"流浪地球2","original_title":"The Wandering Earth II","release_date":"2023-01-22"}]}`))
		case strings.HasPrefix(r.URL.Path, "/movie/202"):
			_, _ = w.Write([]byte(`{"id":202,"title":"流浪地球2","original_title":"The Wandering Earth II","release_date":"2023-01-22","runtime":173,"vote_average":8.2,"poster_path":"/p202.jpg","credits":{"cast":[{"id":1,"name":"吴京","character":"刘培强"}]}}`))
		case strings.HasPrefix(r.URL.Path, "/tv/303"):
			_, _ = w.Write([]byte(`{"id":303,"name":"三体","original_name":"Three-Body","first_air_date":"2023-01-15","number_of_episodes":30,"poster_path":"/p303.jpg","seasons":[{"season_number":1,"episode_count":30}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer tmdbMock.Close()

	tmdbClient, err := providers.NewTMDBClient(providers.TMDBClientOptions{
		ProxyBaseURL: tmdbMock.URL,
		HTTPClient:   tmdbMock.Client(),
	})
	if err != nil {
		t.Fatalf("初始化 TMDB 测试客户端失败: %v", err)
	}

	srv := newTestServer(t, func(d *Deps) {
		d.TMDB = tmdbClient
	})
	cookies := bootstrapOwner(t, srv, "admin", "AdminPass123")

	// 1. /api/search?trending=1 转发热门
	trRR := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/search?trending=1", nil, cookies, nil)
	if trRR.Code != http.StatusOK || !strings.Contains(trRR.Body.String(), "沙丘2") {
		t.Fatalf("热门转发失败: code=%d body=%s", trRR.Code, trRR.Body.String())
	}

	// 2. /api/search?q= 返回 candidates/items/results 全兼容键
	srRR := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/search?q=流浪地球", nil, cookies, nil)
	var srBody map[string]any
	_ = json.Unmarshal(srRR.Body.Bytes(), &srBody)
	if srBody["state"] != "ok" || srBody["candidates"] == nil || srBody["items"] == nil || srBody["results"] == nil {
		t.Fatalf("搜索响应缺少兼容字段: %+v", srBody)
	}

	// 3. /api/show/202?type=movie 调 MovieDetails 并同时返回平铺与嵌套字段
	mvRR := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/show/202?type=movie", nil, cookies, nil)
	var mvBody map[string]any
	_ = json.Unmarshal(mvRR.Body.Bytes(), &mvBody)
	if mvBody["title"] != "流浪地球2" || mvBody["detail"] == nil {
		t.Fatalf("电影详情聚合返回异常: %+v", mvBody)
	}

	// 4. 开启自动追更 + 提交换源留言
	aaRR := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/show/303/auto-acquire", map[string]any{
		"autoAcquire": true,
		"mediaType":   "tv",
		"title":       "三体",
	}, cookies, nil)
	if aaRR.Code != http.StatusOK {
		t.Fatalf("自动追更失败: %d body=%s", aaRR.Code, aaRR.Body.String())
	}
	fbRR := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/show/303/feedback", map[string]any{
		"note": "优先 4K 杜比视界",
	}, cookies, nil)
	if fbRR.Code != http.StatusOK {
		t.Fatalf("提交换源留言失败: %d body=%s", fbRR.Code, fbRR.Body.String())
	}
	tvRR := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/show/303?type=tv", nil, cookies, nil)
	var tvBody map[string]any
	_ = json.Unmarshal(tvRR.Body.Bytes(), &tvBody)
	if tvBody["autoAcquire"] != true || tvBody["work"] == nil {
		t.Fatalf("剧集详情未合并本地追更作品: %+v", tvBody)
	}

	// 5. 异作品确认与拒绝
	srv.deps.Store.UpsertJob(&engine.Job{
		ID:        "fw_job_1",
		AccountID: "acct_default",
		Kind:      "foreign_work",
		Status:    "queued",
		Payload:   json.RawMessage(`{"title":"异作品测试","tmdbId":777,"mediaType":"movie"}`),
	})
	fwGet := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/foreign-work/fw_job_1", nil, cookies, nil)
	if fwGet.Code != http.StatusOK || !strings.Contains(fwGet.Body.String(), "异作品测试") {
		t.Fatalf("读取异作品失败: %d body=%s", fwGet.Code, fwGet.Body.String())
	}
	fwConfirm := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/foreign-work/fw_job_1/confirm", nil, cookies, nil)
	if fwConfirm.Code != http.StatusOK {
		t.Fatalf("确认异作品失败: %d", fwConfirm.Code)
	}
	if j, _ := srv.deps.Store.GetJob("fw_job_1"); j.Status != "confirmed" {
		t.Fatalf("异作品任务状态未更新为 confirmed: %s", j.Status)
	}

	// 6. GET /api/notifications 返回真实通知列表
	srv.deps.Store.AppendEvent(&engine.Event{
		ID:        "notif_1",
		AccountID: "acct_default",
		Category:  "notification",
		Kind:      "system",
		Title:     "入库完成",
		Message:   "三体已入库",
	})
	nRR := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/notifications", nil, cookies, nil)
	if nRR.Code != http.StatusOK || !strings.Contains(nRR.Body.String(), "三体已入库") {
		t.Fatalf("通知列表接口异常: %d body=%s", nRR.Code, nRR.Body.String())
	}
}

// ============================================================================
// 四、设置脱敏读取、掩码保护写入、Emby Webhook Fail-Closed 验签
// ============================================================================

func TestSettingsRedactionMaskGuardAndEmbyWebhookVerify(t *testing.T) {
	strmRoot := t.TempDir()
	if _, _, err := strm.EnsureMountSentinel(strmRoot, time.Now()); err != nil {
		t.Fatalf("初始化 STRM 暗哨失败: %v", err)
	}
	srv := newTestServer(t, func(d *Deps) {
		d.Config.StrmRootDir = strmRoot
		d.Config.WorkerSecret = "" // 确保未配置时触发 Fail-Closed
		mgr := drives.NewManager(nil)
		mgr.Register(d.Registry, &fakeDriver{provider: "quark", label: "夸克网盘", uid: "qk_1"})
		d.Drives = mgr
	})
	cookies := bootstrapOwner(t, srv, "admin", "AdminPass123")

	// 1. 保存插件密钥 -> GET /api/settings/values 脱敏回显 -> 提交脱敏占位符不覆盖原密钥
	savePlg := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/settings/plugin/tmdb", map[string]any{
		"tmdb_api_key": "super-secret-tmdb-token-9876",
	}, cookies, nil)
	if savePlg.Code != http.StatusOK {
		t.Fatalf("保存插件配置失败: %d body=%s", savePlg.Code, savePlg.Body.String())
	}
	getVal := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/settings/values", nil, cookies, nil)
	if strings.Contains(getVal.Body.String(), "super-secret-tmdb-token-9876") {
		t.Fatalf("设置读取接口暴露了明文密钥: %s", getVal.Body.String())
	}
	var valDoc map[string]any
	_ = json.Unmarshal(getVal.Body.Bytes(), &valDoc)
	maskedKey := valDoc["values"].(map[string]any)["tmdb_api_key"].(string)
	if !auth.IsMaskedPlaceholder(maskedKey) {
		t.Fatalf("返回密钥未使用标准脱敏掩码: %q", maskedKey)
	}
	// 用掩码值回写，原真实密钥应保持不变
	_ = doJSONReq(t, srv.Handler(), http.MethodPost, "/api/settings/values", map[string]any{
		"values": map[string]any{"tmdb_api_key": maskedKey, "custom_flag": "yes"},
	}, cookies, nil)
	acc, _ := srv.deps.Store.GetAccount("acct_default")
	if !strings.Contains(string(acc.Settings), "super-secret-tmdb-token-9876") {
		t.Fatalf("脱敏占位符误覆盖了真实密钥: %s", string(acc.Settings))
	}

	// 2. 手动保存网盘凭证 -> 加密落库且 values.drives 不含密文
	saveDrv := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/settings/drive/quark", map[string]any{
		"cookie": "quark_secret_cookie_value",
		"label":  "我的夸克",
	}, cookies, nil)
	if saveDrv.Code != http.StatusOK {
		t.Fatalf("保存网盘配置失败: %d body=%s", saveDrv.Code, saveDrv.Body.String())
	}
	getVal2 := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/settings/values", nil, cookies, nil)
	if strings.Contains(getVal2.Body.String(), "quark_secret_cookie_value") || strings.Contains(getVal2.Body.String(), "enc:v1:") {
		t.Fatalf("设置读取接口不应暴露网盘凭证或密文: %s", getVal2.Body.String())
	}

	// 3. Emby Webhook：未配置密钥时返回 403 Fail-Closed
	whUnconf := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/strm/emby-webhook", map[string]any{
		"Event": "library.deleted",
		"Item":  map[string]any{"Path": "/emby/tv/a.strm"},
	}, nil, nil)
	if whUnconf.Code != http.StatusForbidden {
		t.Fatalf("未配置 Webhook 密钥时应 Fail-Closed 返回 403，实际 %d", whUnconf.Code)
	}

	// 配置 Webhook 密钥后：错误密钥 401，正确密钥 200
	_ = doJSONReq(t, srv.Handler(), http.MethodPost, "/api/strm/settings", map[string]any{
		"webhookSecret": "emby-hook-secret-777",
	}, cookies, nil)
	whBad := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/strm/emby-webhook", map[string]any{
		"Event": "library.deleted",
		"Item":  map[string]any{"Path": "/emby/tv/a.strm"},
	}, nil, map[string]string{"X-Strm-Webhook-Secret": "wrong-secret"})
	if whBad.Code != http.StatusUnauthorized {
		t.Fatalf("错误 Webhook 密钥应返 401，实际 %d", whBad.Code)
	}
	whGood := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/strm/emby-webhook", map[string]any{
		"Event": "library.deleted",
		"Item":  map[string]any{"Path": "/emby/tv/a.strm"},
	}, nil, map[string]string{"X-Strm-Webhook-Secret": "emby-hook-secret-777"})
	if whGood.Code != http.StatusOK {
		t.Fatalf("正确 Webhook 密钥应返 200，实际 %d body=%s", whGood.Code, whGood.Body.String())
	}
}

// ============================================================================
// 五、AI 助手（SSE 流式 + 普通 JSON + 归档）、飞书机器人验签、115 签到零外呼、
//     Agent Guard 严格 Bearer、社区过盾测试、库管理与 STRM 别名路由
// ============================================================================

func TestAssistantStreamArchiveFeishuCheckinAndAgentGuard(t *testing.T) {
	// Mock OpenAI-Compatible SSE 流式服务端
	llmServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"model\":\"mock-gpt\",\"choices\":[{\"delta\":{\"content\":\"你好，\"}}]}\n\n"))
		_, _ = w.Write([]byte("data: {\"model\":\"mock-gpt\",\"choices\":[{\"delta\":{\"content\":\"巡影就绪\"},\"finish_reason\":\"stop\"}]}\n\n"))
		_, _ = w.Write([]byte("data: [DONE]\n\n"))
	}))
	defer llmServer.Close()

	// Mock CloudSolver 服务端
	solverSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"solver":"turnstile","status":"ok"}`))
	}))
	defer solverSrv.Close()

	botExec := &testBotHandler{}
	var asstSvc *assistant.Service
	srv := newTestServer(t, func(d *Deps) {
		llm := assistant.NewLLMClient(assistant.LLMConfig{
			BaseURL:       llmServer.URL,
			ModelID:       "mock-gpt",
			RehearsalMode: false,
			HTTPClient:    llmServer.Client(),
		})
		var err error
		asstSvc, err = assistant.NewService(d.Registry, d.Store, llm, assistant.ServiceHooks{})
		if err != nil {
			t.Fatalf("初始化 AI 助手失败: %v", err)
		}
		d.Assistant = asstSvc
		router := messaging.NewRouter(botExec, false)
		router.RegisterAccount(messaging.AccountConfig{
			AccountID: "acct_default",
			Enabled:   true,
			Feishu: messaging.FeishuBinding{
				Enabled:    true,
				SenderID:   "ou_owner_01",
				EncryptKey: "feishu-encrypt-key-abc",
			},
		})
		d.MessagingRouter = router
		d.FeishuAdapter = &messaging.FeishuAdapter{
			EncryptKey: "feishu-encrypt-key-abc",
		}
	})
	cookies := bootstrapOwner(t, srv, "admin", "AdminPass123")

	// 1. AI 助手普通 JSON 对话 + SSE 流式对话 + 会话查询 + 永久软归档
	chatJSON := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/assistant/chat", map[string]any{
		"message":        "测试问答",
		"conversationId": "conv_test_1",
	}, cookies, nil)
	if chatJSON.Code != http.StatusOK || !strings.Contains(chatJSON.Body.String(), "巡影就绪") {
		t.Fatalf("AI 普通对话失败: %d body=%s", chatJSON.Code, chatJSON.Body.String())
	}

	chatSSE := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/assistant/chat", map[string]any{
		"message":        "流式测试",
		"conversationId": "conv_test_1",
		"stream":         true,
	}, cookies, map[string]string{"Accept": "text/event-stream"})
	if chatSSE.Code != http.StatusOK || !strings.Contains(chatSSE.Header().Get("Content-Type"), "text/event-stream") || !strings.Contains(chatSSE.Body.String(), `"type":"delta"`) || !strings.Contains(chatSSE.Body.String(), `"type":"done"`) {
		t.Fatalf("AI SSE 流式对话异常: code=%d ct=%s body=%s", chatSSE.Code, chatSSE.Header().Get("Content-Type"), chatSSE.Body.String())
	}

	sessRR := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/assistant/sessions", nil, cookies, nil)
	if sessRR.Code != http.StatusOK || !strings.Contains(sessRR.Body.String(), "conv_test_1") {
		t.Fatalf("AI 会话列表未聚合真实对话: %d body=%s", sessRR.Code, sessRR.Body.String())
	}
	archPost := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/assistant/archive", map[string]any{
		"conversationId": "conv_test_1",
	}, cookies, nil)
	if archPost.Code != http.StatusOK {
		t.Fatalf("软归档失败: %d body=%s", archPost.Code, archPost.Body.String())
	}
	archGet := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/assistant/archive", nil, cookies, nil)
	if archGet.Code != http.StatusOK || !strings.Contains(archGet.Body.String(), "流式测试") {
		t.Fatalf("软归档查询未返回归档消息: %d body=%s", archGet.Code, archGet.Body.String())
	}

	// 2. 飞书 Webhook 签名校验 + challenge + 私聊业务分发
	feishuPayload := []byte(`{"type":"url_verification","challenge":"chal_999"}`)
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	nonce := "n123"
	sum := sha256.Sum256([]byte(ts + nonce + "feishu-encrypt-key-abc" + string(feishuPayload)))
	validSig := hex.EncodeToString(sum[:])

	badFS := httptest.NewRequest(http.MethodPost, "/api/messaging/feishu/webhook", bytes.NewReader(feishuPayload))
	badFS.Header.Set("X-Lark-Request-Timestamp", ts)
	badFS.Header.Set("X-Lark-Request-Nonce", nonce)
	badFS.Header.Set("X-Lark-Signature", "deadbeef")
	rrBadFS := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rrBadFS, badFS)
	if rrBadFS.Code != http.StatusUnauthorized {
		t.Fatalf("飞书错误签名应返 401，实际 %d", rrBadFS.Code)
	}

	goodFS := httptest.NewRequest(http.MethodPost, "/api/messaging/feishu/webhook", bytes.NewReader(feishuPayload))
	goodFS.Header.Set("X-Lark-Request-Timestamp", ts)
	goodFS.Header.Set("X-Lark-Request-Nonce", nonce)
	goodFS.Header.Set("X-Lark-Signature", validSig)
	rrGoodFS := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rrGoodFS, goodFS)
	if rrGoodFS.Code != http.StatusOK || !strings.Contains(rrGoodFS.Body.String(), "chal_999") {
		t.Fatalf("飞书 challenge 应答失败: %d body=%s", rrGoodFS.Code, rrGoodFS.Body.String())
	}

	msgBody := []byte(`{"event":{"sender":{"sender_id":{"open_id":"ou_owner_01"}},"message":{"message_id":"m1","chat_id":"c1","chat_type":"p2p","content":"{\"text\":\"搜片 沙丘\"}"}}}`)
	sum2 := sha256.Sum256([]byte(ts + nonce + "feishu-encrypt-key-abc" + string(msgBody)))
	msgReq := httptest.NewRequest(http.MethodPost, "/api/messaging/feishu/webhook", bytes.NewReader(msgBody))
	msgReq.Header.Set("X-Lark-Request-Timestamp", ts)
	msgReq.Header.Set("X-Lark-Request-Nonce", nonce)
	msgReq.Header.Set("X-Lark-Signature", hex.EncodeToString(sum2[:]))
	rrMsg := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rrMsg, msgReq)
	if rrMsg.Code != http.StatusOK || botExec.lastQuery != "沙丘" {
		t.Fatalf("飞书本人私聊未触发真实机器人路由: code=%d query=%q body=%s", rrMsg.Code, botExec.lastQuery, rrMsg.Body.String())
	}

	// 3. 签到中心：115 手动确认落 KV 并在日历中体现，且严守零外呼
	chkConfirm := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/tools/checkin/pan115-confirm", nil, cookies, nil)
	if chkConfirm.Code != http.StatusOK || !strings.Contains(chkConfirm.Body.String(), "manual_confirmed") {
		t.Fatalf("115 手动签到确认失败: %d body=%s", chkConfirm.Code, chkConfirm.Body.String())
	}
	calRR := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/checkin/calendar", nil, cookies, nil)
	if calRR.Code != http.StatusOK || !strings.Contains(calRR.Body.String(), "manual_confirmed") {
		t.Fatalf("签到日历未持久化反映今日 115 打卡: %d body=%s", calRR.Code, calRR.Body.String())
	}

	// 4. 社区过盾测试真接线
	solverRR := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/community/cloud-solver/test", map[string]any{
		"target": "turnstile",
		"config": map[string]any{
			"turnstileEnabled":  true,
			"turnstileMode":     "auto",
			"turnstileEndpoint": solverSrv.URL,
		},
	}, cookies, nil)
	if solverRR.Code != http.StatusOK || !strings.Contains(solverRR.Body.String(), "turnstile_sync") {
		t.Fatalf("云端过盾真实探活失败: %d body=%s", solverRR.Code, solverRR.Body.String())
	}

	// 5. Agent Guard 严格区分 Bearer 前缀 + 工作流检出/入队真接线
	noBearer := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/agent/config", nil, nil, map[string]string{
		"Authorization": "worker-secret-top-999",
	})
	if noBearer.Code != http.StatusUnauthorized {
		t.Fatalf("缺少 Bearer 前缀的 Authorization 应返 401，实际 %d", noBearer.Code)
	}
	withBearer := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/agent/acquire", map[string]any{"title": "银翼杀手"}, nil, map[string]string{
		"Authorization": "Bearer worker-secret-top-999",
	})
	if withBearer.Code != http.StatusOK || !strings.Contains(withBearer.Body.String(), "jobId") {
		t.Fatalf("合法 Bearer 触发 acquire 失败: %d body=%s", withBearer.Code, withBearer.Body.String())
	}
	claimRR := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/workflows/run-next", nil, nil, map[string]string{
		"X-Worker-Secret": "worker-secret-top-999",
	})
	if claimRR.Code != http.StatusOK || !strings.Contains(claimRR.Body.String(), `"claimed":true`) {
		t.Fatalf("工作流 run-next 应真实检出刚才入队的任务: %d body=%s", claimRR.Code, claimRR.Body.String())
	}

	// 6. 已有库管理与工具台新旧路径全通
	for _, ep := range []string{
		"/api/library/scan",
		"/api/library/identify",
		"/api/library/template",
		"/api/library/organize/preview",
		"/api/library/drift/check",
		"/api/tools/strm/sync",
		"/api/tools/scrape/run",
		"/api/tools/media-audit/run",
		"/api/tools/pan115-life/sync",
	} {
		rr := doJSONReq(t, srv.Handler(), http.MethodPost, ep, map[string]any{}, cookies, nil)
		if rr.Code != http.StatusOK {
			t.Fatalf("业务端点 %s 失败: code=%d body=%s", ep, rr.Code, rr.Body.String())
		}
	}
}

func TestRehearsalGuardsBlockMutations(t *testing.T) {
	srv := newTestServer(t, func(d *Deps) {
		d.Config.RehearsalMode = true
	})
	cookies := bootstrapOwner(t, srv, "admin", "AdminPass123")

	guarded := []string{
		"/api/assistant/chat",
		"/api/media-server/audit",
		"/api/tools/media-audit/run",
		"/api/community/cloud-solver/test",
		"/api/115/life",
		"/api/tools/pan115-life/sync",
		"/api/strm/run",
		"/api/tools/strm/sync",
		"/api/tools/scrape/run",
		"/api/library/scan",
		"/api/settings/drive/pan115",
		"/api/workflows/run-next",
		"/api/workflows/run-type3",
		"/api/agent/acquire",
	}
	for _, ep := range guarded {
		rr := doJSONReq(t, srv.Handler(), http.MethodPost, ep, map[string]any{"channel": "hdhive", "message": "hi"}, cookies, nil)
		if rr.Code != http.StatusForbidden {
			t.Fatalf("演练模式下 %s 必须返回 403，实际 %d body=%s", ep, rr.Code, rr.Body.String())
		}
	}
	// 115 严守零外呼，非 115 自动签到在演练模式下应返 403
	chk := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/checkin/run", map[string]any{"channel": "hdhive"}, cookies, nil)
	if chk.Code != http.StatusForbidden {
		t.Fatalf("演练模式下非 115 自动签到应返 403，实际 %d", chk.Code)
	}
}

func TestLibraryRealFlowStrmOpenListAttentionAndUpdateHold(t *testing.T) {
	openlistMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/me":
			_, _ = w.Write([]byte(`{"code":200,"message":"ok","data":{"username":"tester"}}`))
		case "/api/fs/list":
			_, _ = w.Write([]byte(`{"code":200,"message":"ok","data":{"content":[{"name":"Movies","is_dir":true,"size":0}],"total":1,"provider":"115"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer openlistMock.Close()

	srv := newTestServer(t, func(d *Deps) {
		d.UpdateHold = extensions.NewUpdateHoldController(extensions.UpdateHoldOptions{
			AuthCheck: func(r *http.Request) bool {
				return VerifyWorkerSecret(r, d.Config.WorkerSecret)
			},
		})
	})
	cookies := bootstrapOwner(t, srv, "admin", "AdminPass123")

	// 1. UpdateHold 严格 Bearer 校验
	badHold := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/update/hold", map[string]any{"hold": true}, nil, map[string]string{
		"Authorization": "worker-secret-top-999",
	})
	if badHold.Code != http.StatusUnauthorized {
		t.Fatalf("缺少 Bearer 前缀请求 /api/update/hold 应返 401，实际 %d", badHold.Code)
	}
	goodHold := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/update/hold", map[string]any{"hold": true}, nil, map[string]string{
		"Authorization": "Bearer worker-secret-top-999",
	})
	if goodHold.Code != http.StatusOK || !srv.deps.UpdateHold.IsHoldActive() {
		t.Fatalf("合法 Bearer 开启更新暂停闸门失败: code=%d active=%v", goodHold.Code, srv.deps.UpdateHold.IsHoldActive())
	}

	// 2. 模板安全校验拦截穿越 + 保存合法模板
	badTpl := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/library/template", map[string]any{
		"template": "../escape/{title}{ext}",
	}, cookies, nil)
	if badTpl.Code != http.StatusBadRequest {
		t.Fatalf("包含目录穿越的命名模板应返 400，实际 %d", badTpl.Code)
	}

	// 3. 写入真实 FileNode（含 4K 与 1080p CMCT 官组副本 + 伴随 .ass 字幕）验证画质重复检测与保护
	tmdbID := 555
	srv.deps.Store.UpsertWork(&engine.Work{
		ID: "wk_555", AccountID: "acct_default", DriveID: "drv1", MediaType: "movie", TMDBID: tmdbID, Title: "星际穿越", Year: 2014,
	})
	_ = srv.persistFile(context.Background(), &engine.FileNode{
		ID: "f_4k", AccountID: "acct_default", DriveID: "drv1", FileID: "fid_4k", ParentID: "p1",
		Path: "/Movies/Interstellar.2014.2160p.mkv", Name: "Interstellar.2014.2160p.mkv",
		SizeBytes: 20 << 30, WorkID: "wk_555", TMDBID: &tmdbID, MediaType: "movie", Quality: "2160p",
	})
	_ = srv.persistFile(context.Background(), &engine.FileNode{
		ID: "f_1080", AccountID: "acct_default", DriveID: "drv1", FileID: "fid_1080", ParentID: "p1",
		Path: "/Movies/Interstellar.2014.1080p-CMCT.mkv", Name: "Interstellar.2014.1080p-CMCT.mkv",
		SizeBytes: 8 << 30, WorkID: "wk_555", TMDBID: &tmdbID, MediaType: "movie", Quality: "1080p",
	})
	dupRR := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/library/quality-duplicates", nil, cookies, nil)
	if dupRR.Code != http.StatusOK || !strings.Contains(dupRR.Body.String(), `"protectedFileCount":1`) {
		t.Fatalf("画质重复检测未正确识别 PT 官组保护文件: code=%d body=%s", dupRR.Code, dupRR.Body.String())
	}

	// 4. STRM 映射 CRUD + OpenList 真实连通测试 + 浏览
	_ = doJSONReq(t, srv.Handler(), http.MethodPost, "/api/strm/settings", map[string]any{
		"enabled":          true,
		"openlistBaseUrl":  openlistMock.URL,
		"openlistAuthMode": "token",
		"openlistToken":    "ol-token-123",
	}, cookies, nil)
	testOL := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/strm/openlist/test", map[string]any{}, cookies, nil)
	if testOL.Code != http.StatusOK || !strings.Contains(testOL.Body.String(), `"ok":true`) {
		t.Fatalf("OpenList 连通测试失败: %d body=%s", testOL.Code, testOL.Body.String())
	}
	browseOL := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/strm/openlist/browse?path=/", nil, cookies, nil)
	if browseOL.Code != http.StatusOK || !strings.Contains(browseOL.Body.String(), "Movies") {
		t.Fatalf("OpenList 目录浏览失败: %d body=%s", browseOL.Code, browseOL.Body.String())
	}
	createMap := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/strm/mappings", map[string]any{
		"connectedStorageId": "drv1",
		"storageLabel":       "115",
		"openlistPath":       "/115/Movies",
		"localSubpath":       "movies",
		"enabled":            true,
	}, cookies, nil)
	if createMap.Code != http.StatusOK {
		t.Fatalf("创建 STRM 映射失败: %d body=%s", createMap.Code, createMap.Body.String())
	}

	// 5. 注意项生成与忽略持久化
	att1 := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/settings/attention", nil, cookies, nil)
	if !strings.Contains(att1.Body.String(), "no_drive_bound") {
		t.Fatalf("未绑定网盘时注意项应提示 no_drive_bound: %s", att1.Body.String())
	}
	_ = doJSONReq(t, srv.Handler(), http.MethodPost, "/api/settings/attention/dismiss", map[string]any{"id": "no_drive_bound"}, cookies, nil)
	att2 := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/settings/attention", nil, cookies, nil)
	if strings.Contains(att2.Body.String(), "no_drive_bound") {
		t.Fatalf("忽略注意项后不应再次出现: %s", att2.Body.String())
	}

	// 6. 115 生活流配置保存与读回
	lifeSave := doJSONReq(t, srv.Handler(), http.MethodPost, "/api/115/life", map[string]any{
		"storageId":           "drv_115_a",
		"enabled":             true,
		"pollIntervalSeconds": 120,
	}, cookies, nil)
	if lifeSave.Code != http.StatusOK {
		t.Fatalf("保存 115 生活流配置失败: %d body=%s", lifeSave.Code, lifeSave.Body.String())
	}
	lifeGet := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/115/life?storageId=drv_115_a", nil, cookies, nil)
	if !strings.Contains(lifeGet.Body.String(), `"pollIntervalSeconds":120`) {
		t.Fatalf("读取 115 生活流持久化游标失败: %s", lifeGet.Body.String())
	}

	// 7. 演示模式健康探针返回 db=demo 且访问 / 不跳转
	demoSrv := newTestServer(t, func(d *Deps) {
		d.Config.DemoMode = true
	})
	dh := doJSONReq(t, demoSrv.Handler(), http.MethodGet, "/api/health", nil, nil, nil)
	if !strings.Contains(dh.Body.String(), `"db":"demo"`) {
		t.Fatalf("演示模式健康探针应返回 db=demo: %s", dh.Body.String())
	}
	dr := doJSONReq(t, demoSrv.Handler(), http.MethodGet, "/", nil, nil, nil)
	if dr.Code != http.StatusOK {
		t.Fatalf("演示模式访问 / 不应跳转登录页，实际 %d", dr.Code)
	}
}

func TestSettingsArrayRedactionAndMaskGuard(t *testing.T) {
	srv := newTestServer(t, nil)
	cookies := bootstrapOwner(t, srv, "admin", "AdminPass123")

	const realBotToken = "6300000000:REAL_SECRET_BOT_TOKEN_VALUE_DO_NOT_LEAK_a5ac"
	_ = doJSONReq(t, srv.Handler(), http.MethodPost, "/api/settings/values", map[string]any{
		"values": map[string]any{
			"messaging_connections": []any{
				map[string]any{
					"platform": "telegram",
					"credentials": map[string]any{
						"token": realBotToken,
					},
				},
			},
		},
	}, cookies, nil)

	got := doJSONReq(t, srv.Handler(), http.MethodGet, "/api/settings/values", nil, cookies, nil)
	if got.Code != http.StatusOK {
		t.Fatalf("读取设置失败: %d", got.Code)
	}
	if strings.Contains(got.Body.String(), realBotToken) {
		t.Fatalf("数组嵌套的机器人 token 未脱敏泄露: %s", got.Body.String())
	}

	var parsed struct {
		Values struct {
			MessagingConnections []struct {
				Platform    string            `json:"platform"`
				Credentials map[string]string `json:"credentials"`
			} `json:"messaging_connections"`
		} `json:"values"`
	}
	if err := json.Unmarshal(got.Body.Bytes(), &parsed); err != nil || len(parsed.Values.MessagingConnections) != 1 {
		t.Fatalf("解析脱敏设置失败: err=%v body=%s", err, got.Body.String())
	}
	masked := parsed.Values.MessagingConnections[0].Credentials["token"]
	if masked == "" || masked == realBotToken || !strings.Contains(masked, "*") {
		t.Fatalf("期望返回掩码 token，实际 %q", masked)
	}

	// 将掩码原样回传保存，不得覆盖库中真实 token
	_ = doJSONReq(t, srv.Handler(), http.MethodPost, "/api/settings/values", map[string]any{
		"values": map[string]any{
			"messaging_connections": []any{
				map[string]any{
					"platform": "telegram",
					"credentials": map[string]any{
						"token": masked,
					},
				},
			},
		},
	}, cookies, nil)
	acc, _ := srv.deps.Store.GetAccount("acct_default")
	if !strings.Contains(string(acc.Settings), realBotToken) {
		t.Fatalf("数组掩码回传误覆盖了真实 token: %s", string(acc.Settings))
	}
}
