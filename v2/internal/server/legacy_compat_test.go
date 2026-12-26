package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/pickarm/mediary-scout/v2/internal/assistant"
	"github.com/pickarm/mediary-scout/v2/internal/auth"
	"github.com/pickarm/mediary-scout/v2/internal/config"
	"github.com/pickarm/mediary-scout/v2/internal/drives"
	"github.com/pickarm/mediary-scout/v2/internal/engine"
	"github.com/pickarm/mediary-scout/v2/internal/messaging"
	"github.com/pickarm/mediary-scout/v2/internal/registry"
)

func TestLegacyCompatSTRMMappingsAndSecrets(t *testing.T) {
	store := engine.NewMemStore(engine.MemStoreOptions{})
	hub := registry.NewHub()
	RegisterAllPlugins(hub)
	cfg := &config.Config{
		BuildVersion: "2.0.0-test",
		SecretKey:    "unit-test-master-secret-key",
		StrmRootDir:  "/default/strm",
		DemoMode:     true,
	}
	srv := New(Deps{Config: cfg, Store: store, Registry: hub})

	tokEnc, err := auth.EncryptSecret("openlist-real-token-123", cfg.SecretKey)
	if err != nil {
		t.Fatalf("加密测试 token 失败: %v", err)
	}
	whEnc, err := auth.EncryptSecret("emby-wh-secret-456", cfg.SecretKey)
	if err != nil {
		t.Fatalf("加密测试 webhook 密钥失败: %v", err)
	}

	store.KVSet("app_setting", "", "strm_local_root_dir", json.RawMessage(`{"value":"/custom/strm-root"}`), nil)
	store.KVSet("strm_settings", "acct_demo", "default", json.RawMessage(`{
		"enabled": true,
		"openlistBaseUrl": "http://1Panel-openlist-vJoh:5244",
		"openlistAuthMode": "token",
		"openlistTokenEncrypted": "`+tokEnc+`",
		"embyWebhookSecretEncrypted": "`+whEnc+`",
		"playUrlPrefix": "http://1Panel-openlist-vJoh:5244/d",
		"cloudMissingAbortThresholdCount": 30,
		"cloudMissingAbortThresholdRatio": 0.4
	}`), nil)
	store.KVSet("strm_mapping", "acct_demo", "strmm_1", json.RawMessage(`{"id":"strmm_1","openlistPath":"/Movies","localSubpath":"Movies","enabled":true}`), nil)
	store.KVSet("strm_entry", "acct_demo", "e1", json.RawMessage(`{"id":"e1","title":"Movie 1"}`), nil)
	store.KVSet("strm_conflict", "acct_demo", "c1", json.RawMessage(`{"id":"c1","status":"pending","title":"Dup"}`), nil)
	store.KVSet("strm_scrape", "acct_demo", "s1", json.RawMessage(`{"id":"s1"}`), nil)

	// 服务端内部可正常解密
	doc := srv.loadStrmSettingsDoc("acct_demo")
	if doc.StrmRootDir != "/custom/strm-root" {
		t.Fatalf("未读取包装后的 app_setting strm_local_root_dir，实际=%q", doc.StrmRootDir)
	}
	if doc.OpenListToken != "openlist-real-token-123" || doc.WebhookSecret != "emby-wh-secret-456" {
		t.Fatalf("enc:v1: 密文解密失败")
	}
	if doc.AbortThresholdCount != 30 {
		t.Fatalf("cloudMissingAbortThresholdCount 兼容失败，实际=%d", doc.AbortThresholdCount)
	}

	// 对外接口严格脱敏，绝不回传明文或 enc:v1: 密文
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/strm/settings", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/strm/settings 状态异常: %d", rec.Code)
	}
	body := rec.Body.String()
	if bytes.Contains([]byte(body), []byte("openlist-real-token-123")) || bytes.Contains([]byte(body), []byte("enc:v1:")) {
		t.Fatalf("/api/strm/settings 泄露了明文或密文: %s", body)
	}

	// 概览统计正确聚合老命名空间
	rec2 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, "/api/strm/overview", nil))
	var ov map[string]any
	if err := json.Unmarshal(rec2.Body.Bytes(), &ov); err != nil {
		t.Fatalf("解析 overview 失败: %v", err)
	}
	if int(ov["entries"].(float64)) != 1 || int(ov["mappings"].(float64)) != 1 || int(ov["conflicts"].(float64)) != 1 || int(ov["scrapeCount"].(float64)) != 1 {
		t.Fatalf("STRM 概览统计异常: %+v", ov)
	}

	// 验证 /api/settings/strm-root 正确读取 app_setting 包装值并返回完整字段
	recRoot := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recRoot, httptest.NewRequest(http.MethodGet, "/api/settings/strm-root", nil))
	if recRoot.Code != http.StatusOK {
		t.Fatalf("GET /api/settings/strm-root 状态异常: %d", recRoot.Code)
	}
	var rootResp map[string]any
	if err := json.Unmarshal(recRoot.Body.Bytes(), &rootResp); err != nil {
		t.Fatalf("解析 strm-root 失败: %v", err)
	}
	if rootResp["ok"] != true || rootResp["strmRootDir"] != "/custom/strm-root" || rootResp["strmRoot"] != "/custom/strm-root" || rootResp["strmRootSource"] != "setting" {
		t.Fatalf("GET /api/settings/strm-root 返回不符合预期: %+v", rootResp)
	}

	// 验证 /api/strm/mappings 输出小驼峰 JSON 字段而非 PascalCase
	recMaps := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recMaps, httptest.NewRequest(http.MethodGet, "/api/strm/mappings", nil))
	if recMaps.Code != http.StatusOK {
		t.Fatalf("GET /api/strm/mappings 状态异常: %d", recMaps.Code)
	}
	mapsBody := recMaps.Body.String()
	if !bytes.Contains([]byte(mapsBody), []byte(`"openlistPath":"/Movies"`)) || !bytes.Contains([]byte(mapsBody), []byte(`"localSubpath":"Movies"`)) {
		t.Fatalf("/api/strm/mappings 缺少小驼峰路径字段: %s", mapsBody)
	}
	if bytes.Contains([]byte(mapsBody), []byte(`"OpenListPath"`)) || bytes.Contains([]byte(mapsBody), []byte(`"LocalSubpath"`)) {
		t.Fatalf("/api/strm/mappings 不应输出大写 PascalCase 字段: %s", mapsBody)
	}

	// 验证 PUT /api/settings/strm-root 保存与清空恢复默认
	reqPut := httptest.NewRequest(http.MethodPut, "/api/settings/strm-root", bytes.NewBufferString(`{"strmRootDir":"/media/strm"}`))
	recPut := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recPut, reqPut)
	if recPut.Code != http.StatusOK {
		t.Fatalf("PUT /api/settings/strm-root 失败: %d %s", recPut.Code, recPut.Body.String())
	}
	recRoot2 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recRoot2, httptest.NewRequest(http.MethodGet, "/api/settings/strm-root", nil))
	var rootResp2 map[string]any
	_ = json.Unmarshal(recRoot2.Body.Bytes(), &rootResp2)
	if rootResp2["strmRootDir"] != "/media/strm" {
		t.Fatalf("保存后读取 STRM 根目录失败: %+v", rootResp2)
	}

	reqReset := httptest.NewRequest(http.MethodPut, "/api/settings/strm-root", bytes.NewBufferString(`{"strmRootDir":""}`))
	recReset := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recReset, reqReset)
	if recReset.Code != http.StatusOK {
		t.Fatalf("恢复默认 STRM 根目录失败: %d %s", recReset.Code, recReset.Body.String())
	}
	recRoot3 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recRoot3, httptest.NewRequest(http.MethodGet, "/api/settings/strm-root", nil))
	var rootResp3 map[string]any
	_ = json.Unmarshal(recRoot3.Body.Bytes(), &rootResp3)
	if rootResp3["strmRootDir"] != "/default/strm" {
		t.Fatalf("恢复默认后 STRM 根目录不正确: %+v", rootResp3)
	}
}

func TestLegacyCompatMessagingArrayAndDouban(t *testing.T) {
	raw := []any{
		map[string]any{
			"enabled":          true,
			"platform":         "weixin",
			"senderId":         "wx_user_1",
			"defaultStorageId": "cs_guangya_1",
			"credentials": map[string]any{
				"token":   "wx-secret-token",
				"baseUrl": "https://ilink.example",
			},
		},
	}
	mc, ok := ParseMessagingAccountConfig("acct_demo", raw)
	if !ok || !mc.Enabled || !mc.Weixin.Enabled || mc.Weixin.BotToken != "wx-secret-token" || mc.DefaultMagnetDrive != "cs_guangya_1" {
		t.Fatalf("老库机器人数组解析失败: ok=%v cfg=%+v", ok, mc)
	}
	if mc.AccountID != "acct_demo" || mc.Weixin.SenderID != "wx_user_1" {
		t.Fatalf("机器人账号字段异常: %+v", mc)
	}
	_ = messaging.PlatformWeixin

	store := engine.NewMemStore(engine.MemStoreOptions{})
	store.UpsertAccount(&engine.Account{
		ID:       "acct_demo",
		Username: "demo",
		IsOwner:  true,
		Settings: json.RawMessage(`{
			"media_server_emby_url": "http://emby:8096",
			"media_server_emby_api_key": "emby-secret-key-999",
			"douban_wish_config": {"enabled": true, "uid": "12345", "cookie": "db-secret-cookie-888"}
		}`),
	})
	store.KVSet("douban_wish", "acct_demo", "w1", json.RawMessage(`{"title":"沙丘","status":"tracked"}`), nil)
	srv := New(Deps{Config: &config.Config{DemoMode: true}, Store: store})

	kind, baseURL, apiKey, configured := srv.resolveMediaServerCreds("acct_demo", "")
	if kind != "emby" || baseURL != "http://emby:8096" || apiKey != "emby-secret-key-999" || len(configured) != 1 {
		t.Fatalf("Emby 老键解析失败: %v %s %s %+v", kind, baseURL, apiKey, configured)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/douban/wish", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/douban/wish 异常: %d", rec.Code)
	}
	if bytes.Contains(rec.Body.Bytes(), []byte("db-secret-cookie-888")) {
		t.Fatalf("/api/douban/wish 泄露了豆瓣 Cookie")
	}
	var dbResp map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &dbResp)
	if int(dbResp["total"].(float64)) != 1 {
		t.Fatalf("豆瓣想看数量异常: %+v", dbResp)
	}
}

func TestLegacyCompatAssistantHistoryAndMemories(t *testing.T) {
	store := engine.NewMemStore(engine.MemStoreOptions{})
	hub := registry.NewHub()
	now := time.Now()
	store.HydrateMessage(&engine.Message{
		ID:             "m1",
		AccountID:      "acct_demo",
		Channel:        "ai_chat",
		ConversationID: "conv_old",
		Role:           "user",
		Content:        "你好老历史",
		CreatedAt:      now,
		UpdatedAt:      now,
	})
	store.KVSet("agent_memory", "acct_demo", "mem_1", json.RawMessage(`{
		"name": "画质偏好",
		"description": "优先4K",
		"body": "尽量选择2160p HDR版本",
		"kind": "preference",
		"scope": "global"
	}`), nil)
	aiSvc, err := assistant.NewService(hub, store, assistant.NewLLMClient(assistant.LLMConfig{RehearsalMode: true}), assistant.ServiceHooks{})
	if err != nil {
		t.Fatalf("初始化 AI 助手失败: %v", err)
	}
	msgs := aiSvc.ListMessages("acct_demo", "web", "", false, 20)
	if len(msgs) != 1 || msgs[0].Content != "你好老历史" {
		t.Fatalf("未能读取老库 ai_chat 历史消息: %+v", msgs)
	}
	if aiSvc.CountMemories("acct_demo") != 1 {
		t.Fatalf("未能统计老库独立 agent_memory 条目")
	}
	mems := aiSvc.ListMemories("acct_demo", "4K")
	if len(mems) != 1 || mems[0].Key != "画质偏好" {
		t.Fatalf("未能解析老库独立 agent_memory 条目: %+v", mems)
	}
}

func TestDecryptDriveCredentialLegacyJSON(t *testing.T) {
	srv := New(Deps{Config: &config.Config{SecretKey: "k", DemoMode: true}, Drives: drives.NewManager(nil)})
	quark := &engine.Drive{Provider: "quark", CredentialsEnc: `{"meta":{"connectedAt":"2026-01-01"},"cookie":"__pus=abc;__uid=123"}`}
	cred, err := srv.decryptDriveCredential(context.Background(), quark)
	if err != nil || cred != "__pus=abc;__uid=123" {
		t.Fatalf("夸克老 JSON cookie 提取失败: err=%v cred=%q", err, cred)
	}
	guangya := &engine.Drive{Provider: "guangya", CredentialsEnc: `{"meta":{},"deviceId":"d1","accessToken":"a1","refreshToken":"r1"}`}
	gCred, err := srv.decryptDriveCredential(context.Background(), guangya)
	if err != nil || gCred != guangya.CredentialsEnc {
		t.Fatalf("光鸭老 JSON 凭据应原样保留: err=%v cred=%q", err, gCred)
	}
}

func TestBareHostOriginWhitelistAndSingleUserLogin(t *testing.T) {
	store := engine.NewMemStore(engine.MemStoreOptions{})
	hash, err := auth.HashPassword("my-secret-pass-99")
	if err != nil {
		t.Fatalf("生成密码哈希失败: %v", err)
	}
	store.UpsertAccount(&engine.Account{
		ID:           "acct_default",
		Username:     "default",
		PasswordHash: hash,
		IsOwner:      true,
	})
	srv := New(Deps{
		Config: &config.Config{
			MultiUser:      false,
			AllowedOrigins: []string{"media.95278848.xyz"},
			SessionSecret:  "test-session-secret",
		},
		Store: store,
	})

	reqOK := httptest.NewRequest(http.MethodPost, "/api/auth/login", bytes.NewBufferString(`{"username":"","password":"my-secret-pass-99"}`))
	reqOK.Header.Set("Origin", "https://media.95278848.xyz")
	recOK := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusOK {
		t.Fatalf("单用户免填用户名 + 裸域名白名单应成功登录，实际 status=%d body=%s", recOK.Code, recOK.Body.String())
	}

	reqBad := httptest.NewRequest(http.MethodPost, "/api/auth/login", bytes.NewBufferString(`{"username":"","password":"my-secret-pass-99"}`))
	reqBad.Header.Set("Origin", "https://evil.example.com")
	recBad := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recBad, reqBad)
	if recBad.Code != http.StatusForbidden {
		t.Fatalf("非法跨站 Origin 应被 403 拦截，实际 status=%d", recBad.Code)
	}

	if auth.IsCookieSecure(nil, "false") || !auth.IsCookieSecure(nil, "true") {
		t.Fatalf("IsCookieSecure 兼容 false/true 失败")
	}
}
