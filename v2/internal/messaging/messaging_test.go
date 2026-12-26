package messaging

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type fakeHandler struct {
	searchCalls   int
	progressCalls int
	stopCalls     int
	shareCalls    int
	magnetCalls   int

	lastQuery    string
	lastTaskID   string
	lastProvider string
	lastURL      string
	lastCode     string
	lastDir      string
	err          error
}

func (f *fakeHandler) SearchAndEnqueue(_ context.Context, _ string, query string) (string, error) {
	f.searchCalls++
	f.lastQuery = query
	if f.err != nil {
		return "", f.err
	}
	return "已入队搜片：" + query, nil
}

func (f *fakeHandler) QueryProgress(_ context.Context, _ string, taskID string) (string, error) {
	f.progressCalls++
	f.lastTaskID = taskID
	if f.err != nil {
		return "", f.err
	}
	return "任务进度正常：" + taskID, nil
}

func (f *fakeHandler) StopTask(_ context.Context, _ string, taskID string) (string, error) {
	f.stopCalls++
	f.lastTaskID = taskID
	if f.err != nil {
		return "", f.err
	}
	return "已停止任务：" + taskID, nil
}

func (f *fakeHandler) TransferShare(_ context.Context, _ string, provider, shareURL, shareCode, landingDir string) (string, error) {
	f.shareCalls++
	f.lastProvider = provider
	f.lastURL = shareURL
	f.lastCode = shareCode
	f.lastDir = landingDir
	if f.err != nil {
		return "", f.err
	}
	return "已转存分享：" + provider, nil
}

func (f *fakeHandler) TransferMagnet(_ context.Context, _ string, provider, magnetURL, landingDir string) (string, error) {
	f.magnetCalls++
	f.lastProvider = provider
	f.lastURL = magnetURL
	f.lastDir = landingDir
	if f.err != nil {
		return "", f.err
	}
	return "已提交磁力离线：" + provider, nil
}

func baseAccount(rehearsal bool) AccountConfig {
	return AccountConfig{
		AccountID:     "acct_owner",
		Enabled:       true,
		RehearsalMode: rehearsal,
		LandingDir:    "机器人落地区",
		Weixin: WeixinBinding{
			Enabled:  true,
			SenderID: "wx_owner_01",
			BotToken: "wx_secret_token_998877",
		},
		Feishu: FeishuBinding{
			Enabled:           true,
			SenderID:          "ou_owner_01",
			AppID:             "cli_test",
			AppSecret:         "fs_secret_value_665544",
			VerificationToken: "fs_verify_112233",
			EncryptKey:        "fs_encrypt_445566",
		},
		Telegram: TelegramBinding{
			Enabled:  true,
			SenderID: "123456789",
			BotToken: "987654321:AAFakeTelegramBotTokenSecret",
		},
	}
}

func TestRouterSecurityGuards(t *testing.T) {
	h := &fakeHandler{}
	r := NewRouter(h, false)
	cfg := baseAccount(false)
	r.RegisterAccount(cfg)

	// 1. 默认未启用账号应静默忽略
	disabled := AccountConfig{AccountID: "acct_off"}
	r.RegisterAccount(disabled)
	res, err := r.HandleMessage(context.Background(), IncomingMessage{
		AccountID: "acct_off",
		Platform:  PlatformTelegram,
		ChatType:  "private",
		SenderID:  "123456789",
		Text:      "搜片 流浪地球",
	})
	if err != nil || !res.Silent || !strings.Contains(res.Reason, "未启用") {
		t.Fatalf("未启用账号应静默拦截，实际：silent=%v reason=%q err=%v", res.Silent, res.Reason, err)
	}

	// 2. 群聊 / 超级群 / 频道一律静默拦截
	for _, chatType := range []string{"group", "supergroup", "channel", ""} {
		res, err = r.HandleMessage(context.Background(), IncomingMessage{
			AccountID: cfg.AccountID,
			Platform:  PlatformTelegram,
			ChatType:  chatType,
			SenderID:  cfg.Telegram.SenderID,
			Text:      "搜片 沙丘",
		})
		if err != nil || !res.Silent || !strings.Contains(res.Reason, "非私聊") {
			t.Fatalf("chatType=%q 应被拦截，实际：silent=%v reason=%q err=%v", chatType, res.Silent, res.Reason, err)
		}
	}

	// 3. 非绑定本人私聊一律静默拦截
	res, err = r.HandleMessage(context.Background(), IncomingMessage{
		AccountID: cfg.AccountID,
		Platform:  PlatformWeixin,
		ChatType:  "private",
		SenderID:  "wx_stranger_99",
		Text:      "搜片 三体",
	})
	if err != nil || !res.Silent || !strings.Contains(res.Reason, "非绑定本人") {
		t.Fatalf("非本人私聊应被拦截，实际：silent=%v reason=%q err=%v", res.Silent, res.Reason, err)
	}

	if h.searchCalls != 0 {
		t.Fatalf("拦截场景不得调用业务 handler，实际 searchCalls=%d", h.searchCalls)
	}
	if got := len(r.DroppedRecords("")); got != 6 {
		t.Fatalf("应记录 6 条拦截记录，实际 %d", got)
	}
}

func TestRouterRehearsalModeBlocksWrites(t *testing.T) {
	h := &fakeHandler{}
	r := NewRouter(h, false)
	cfg := baseAccount(true)
	r.RegisterAccount(cfg)

	cases := []string{
		"搜片 流浪地球",
		"停止 task_42",
		"https://pan.quark.cn/s/abcdef123456 提取码: ab12",
		"magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
	}
	for _, text := range cases {
		res, err := r.HandleMessage(context.Background(), IncomingMessage{
			AccountID: cfg.AccountID,
			Platform:  PlatformFeishu,
			ChatType:  "p2p",
			SenderID:  cfg.Feishu.SenderID,
			Text:      text,
		})
		if !errors.Is(err, ErrRehearsalBlocked) || !res.RehearsalBlocked {
			t.Fatalf("演练模式应拦截 %q，实际：blocked=%v err=%v", text, res.RehearsalBlocked, err)
		}
	}
	if h.searchCalls != 0 || h.stopCalls != 0 || h.shareCalls != 0 || h.magnetCalls != 0 {
		t.Fatalf("演练模式不得触发任何写回调：%#v", h)
	}
}

func TestRouterSixDriveShareAndMagnetRouting(t *testing.T) {
	h := &fakeHandler{}
	r := NewRouter(h, false)
	cfg := baseAccount(false)
	r.RegisterAccount(cfg)

	shareCases := []struct {
		text     string
		provider string
		code     string
	}{
		{"https://115.com/s/sw3test01 密码: 1a2b", "pan115", "1a2b"},
		{"https://pan.quark.cn/s/qk998877 提取码：qwer", "quark", "qwer"},
		{"https://drive.uc.cn/s/uc112233 访问码: 5566", "uc", "5566"},
		{"https://pan.guangya.cn/s/gy445566?pwd=gy88", "guangya", "gy88"},
		{"https://cloud.189.cn/web/share?code=ty7788 提取码: 9z8y", "tianyi", "9z8y"},
		{"https://www.123pan.com/s/123abc-xyz.html 提取码: 7788", "pan123", "7788"},
	}

	for _, tc := range shareCases {
		res, err := r.HandleMessage(context.Background(), IncomingMessage{
			AccountID: cfg.AccountID,
			Platform:  PlatformTelegram,
			ChatType:  "private",
			SenderID:  cfg.Telegram.SenderID,
			Text:      tc.text,
		})
		if err != nil {
			t.Fatalf("分享链 %q 路由失败：%v", tc.text, err)
		}
		if res.Action != IntentShareTransfer || h.lastProvider != tc.provider || h.lastCode != tc.code {
			t.Fatalf("分享链 %q 解析不符：action=%s provider=%s code=%s", tc.text, res.Action, h.lastProvider, h.lastCode)
		}
		if h.lastDir != cfg.LandingDir {
			t.Fatalf("分享链应投递至独立落地区 %q，实际 %q", cfg.LandingDir, h.lastDir)
		}
	}

	// 支持磁力离线的三盘：115 / 光鸭 / 123
	magnetCases := []struct {
		text     string
		provider string
	}{
		{"magnet:?xt=urn:btih:1111111111111111111111111111111111111111", "pan115"},
		{"光鸭 magnet:?xt=urn:btih:2222222222222222222222222222222222222222", "guangya"},
		{"123 磁力 magnet:?xt=urn:btih:3333333333333333333333333333333333333333", "pan123"},
	}
	for _, tc := range magnetCases {
		_, err := r.HandleMessage(context.Background(), IncomingMessage{
			AccountID: cfg.AccountID,
			Platform:  PlatformTelegram,
			ChatType:  "private",
			SenderID:  cfg.Telegram.SenderID,
			Text:      tc.text,
		})
		if err != nil {
			t.Fatalf("磁力链 %q 路由失败：%v", tc.text, err)
		}
		if h.lastProvider != tc.provider {
			t.Fatalf("磁力链网盘不符：期望 %s，实际 %s", tc.provider, h.lastProvider)
		}
	}

	// 夸克不支持磁力离线
	before := h.magnetCalls
	res, err := r.HandleMessage(context.Background(), IncomingMessage{
		AccountID: cfg.AccountID,
		Platform:  PlatformTelegram,
		ChatType:  "private",
		SenderID:  cfg.Telegram.SenderID,
		Text:      "夸克 magnet:?xt=urn:btih:4444444444444444444444444444444444444444",
	})
	if err != nil || !strings.Contains(res.Text, "不支持磁力离线") || h.magnetCalls != before {
		t.Fatalf("不支持磁力的网盘应提示拒绝，实际：text=%q err=%v calls=%d", res.Text, err, h.magnetCalls)
	}

	// 自然语言指令与通知脱敏
	h.err = errors.New("下游错误 token=" + cfg.Telegram.BotToken)
	res, err = r.HandleMessage(context.Background(), IncomingMessage{
		AccountID: cfg.AccountID,
		Platform:  PlatformTelegram,
		ChatType:  "private",
		SenderID:  cfg.Telegram.SenderID,
		Text:      "帮我搜一下沙丘2",
	})
	if err == nil || strings.Contains(res.Text, cfg.Telegram.BotToken) || strings.Contains(err.Error(), cfg.Telegram.BotToken) {
		t.Fatalf("错误信息必须脱敏 BotToken，实际 reply=%q err=%v", res.Text, err)
	}

	notice := FormatCompletionNotice(TaskCompletionNotice{
		Title:     "沙丘2",
		Provider:  "pan115",
		Action:    "分享链直转",
		TargetDir: "机器人落地区",
		Success:   true,
		Summary:   "转存成功",
		Detail:    "Bearer " + cfg.Weixin.BotToken,
	}, cfg.Secrets()...)
	if strings.Contains(notice, cfg.Weixin.BotToken) || !strings.Contains(notice, "【巡影通知 · 已完成】") {
		t.Fatalf("完成通知格式或脱敏不正确：%s", notice)
	}
}

func TestWeixinILinkAdapter(t *testing.T) {
	var expireMode atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/ilink/bot/get_bot_qrcode":
			_ = json.NewEncoder(w).Encode(WeixinQRCode{QRCode: "qr_01", QRCodeURL: "https://example.local/qr", SessionID: "sess_01"})
		case "/ilink/bot/get_qrcode_status":
			_ = json.NewEncoder(w).Encode(WeixinQRStatus{Status: "need_pin"})
		case "/ilink/bot/verify_pin":
			_ = json.NewEncoder(w).Encode(WeixinQRStatus{Status: "confirmed", BotToken: "wx_new_tok", ILinkUserID: "wx_owner_01"})
		case "/ilink/bot/getupdates":
			if expireMode.Load() {
				_ = json.NewEncoder(w).Encode(map[string]any{"ret": -14, "errmsg": "session expired wx_secret_token_998877"})
				return
			}
			_ = json.NewEncoder(w).Encode(WeixinUpdatesResult{
				Cursor: "cur_2",
				Messages: []WeixinUpdateMessage{
					{MessageID: "m1", FromUserID: "wx_owner_01", ChatType: "private", ContextToken: "ctx_1", Text: "进度"},
				},
			})
		case "/ilink/bot/sendmessage":
			if expireMode.Load() {
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{"errmsg": "invalid token wx_secret_token_998877"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ret": 0})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	adapter := &WeixinILinkAdapter{BaseURL: srv.URL, BotToken: "wx_secret_token_998877", HTTPClient: srv.Client()}
	qr, err := adapter.FetchQRCode(context.Background())
	if err != nil || qr.QRCode != "qr_01" {
		t.Fatalf("获取二维码失败：%v %#v", err, qr)
	}
	st, err := adapter.PollQRCodeStatus(context.Background(), qr.QRCode)
	if err != nil || st.Status != "need_pin" {
		t.Fatalf("轮询扫码状态失败：%v %#v", err, st)
	}
	st, err = adapter.VerifyPIN(context.Background(), qr.SessionID, "246810")
	if err != nil || st.Status != "confirmed" {
		t.Fatalf("PIN 校验失败：%v %#v", err, st)
	}
	up, err := adapter.GetUpdates(context.Background(), "cur_1")
	if err != nil || len(up.Messages) != 1 || up.Cursor != "cur_2" {
		t.Fatalf("拉取微信消息失败：%v %#v", err, up)
	}
	if err := adapter.SendText(context.Background(), "wx_owner_01", "ctx_1", "收到"); err != nil {
		t.Fatalf("发送微信消息失败：%v", err)
	}

	expireMode.Store(true)
	up, err = adapter.GetUpdates(context.Background(), "cur_2")
	if !errors.Is(err, ErrWeixinSessionExpired) || !up.NeedRelogin || !strings.Contains(err.Error(), "设置 → 消息机器人") {
		t.Fatalf("微信会话失效检测或提示文案不正确：%v", err)
	}
	err = adapter.SendText(context.Background(), "wx_owner_01", "ctx_1", "再次发送")
	if !errors.Is(err, ErrWeixinSessionExpired) || strings.Contains(err.Error(), adapter.BotToken) {
		t.Fatalf("微信发送会话失效或脱敏不正确：%v", err)
	}

	adapter.RehearsalMode = true
	if err := adapter.SendText(context.Background(), "wx_owner_01", "ctx_1", "演练"); !errors.Is(err, ErrRehearsalBlocked) {
		t.Fatalf("微信适配器演练模式应拦截发送：%v", err)
	}
}

func TestFeishuAdapter(t *testing.T) {
	var tokenHits atomic.Int32
	var gotAuth, gotMsgType string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/open-apis/auth/v3/tenant_access_token/internal":
			tokenHits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":                0,
				"tenant_access_token": "t-feishu-fake-token",
				"expire":              7200,
			})
		case "/open-apis/im/v1/messages":
			gotAuth = r.Header.Get("Authorization")
			b, _ := io.ReadAll(r.Body)
			var payload map[string]string
			_ = json.Unmarshal(b, &payload)
			gotMsgType = payload["msg_type"]
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "msg": "ok"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	fixedNow := time.Unix(1700000000, 0)
	adapter := &FeishuAdapter{
		BaseURL:           srv.URL,
		AppID:             "cli_test",
		AppSecret:         "fs_secret_value_665544",
		VerificationToken: "fs_verify_112233",
		EncryptKey:        "fs_encrypt_445566",
		HTTPClient:        srv.Client(),
		NowFn:             func() time.Time { return fixedNow },
	}

	// 验证回调签名、防重放时间戳窗口（±5 分钟）与 token
	body := []byte(`{"event":{"text":"hi"}}`)
	sign := func(ts string) string {
		sum := sha256.Sum256([]byte(ts + "nonce1" + adapter.EncryptKey + string(body)))
		return hex.EncodeToString(sum[:])
	}
	sig := sign("1700000000")
	if !adapter.VerifyEventSignature("1700000000", "nonce1", body, sig) {
		t.Fatal("正确的飞书回调签名校验失败")
	}
	if !adapter.VerifyEventSignature(strconv.FormatInt(1700000000-299, 10), "nonce1", body, sign(strconv.FormatInt(1700000000-299, 10))) {
		t.Fatal("时间窗口内（-4m59s）的飞书回调签名应通过")
	}
	if !adapter.VerifyEventSignature(strconv.FormatInt(1700000000+299, 10), "nonce1", body, sign(strconv.FormatInt(1700000000+299, 10))) {
		t.Fatal("时间窗口内（+4m59s）的飞书回调签名应通过")
	}
	if adapter.VerifyEventSignature(strconv.FormatInt(1700000000-301, 10), "nonce1", body, sign(strconv.FormatInt(1700000000-301, 10))) {
		t.Fatal("超时重放（-5m01s）的飞书回调即使签名匹配也必须拒绝")
	}
	if adapter.VerifyEventSignature(strconv.FormatInt(1700000000+301, 10), "nonce1", body, sign(strconv.FormatInt(1700000000+301, 10))) {
		t.Fatal("未来超窗（+5m01s）的飞书回调必须拒绝")
	}
	if adapter.VerifyEventSignature("not-a-timestamp", "nonce1", body, sign("not-a-timestamp")) {
		t.Fatal("非法时间戳必须拒绝")
	}
	if adapter.VerifyEventSignature("1700000000", "nonce1", body, "bad-sig") {
		t.Fatal("错误的飞书回调签名不应通过")
	}
	if !adapter.VerifyEventToken("fs_verify_112233") || adapter.VerifyEventToken("wrong") {
		t.Fatal("飞书 VerificationToken 校验不符合预期")
	}

	// 换取并缓存 tenant_access_token + 发送交互式卡片
	if err := adapter.SendCard(context.Background(), "open_id", "ou_owner_01", "巡影通知", "任务已完成", []ReplyButton{{Text: "查看进度", Data: "进度"}}); err != nil {
		t.Fatalf("发送飞书卡片失败：%v", err)
	}
	if _, err := adapter.GetTenantAccessToken(context.Background()); err != nil {
		t.Fatalf("读取缓存飞书令牌失败：%v", err)
	}
	if tokenHits.Load() != 1 || gotAuth != "Bearer t-feishu-fake-token" || gotMsgType != "interactive" {
		t.Fatalf("飞书令牌缓存或卡片请求不符：hits=%d auth=%q msgType=%q", tokenHits.Load(), gotAuth, gotMsgType)
	}

	adapter.RehearsalMode = true
	if err := adapter.SendCard(context.Background(), "open_id", "ou_owner_01", "标题", "内容", nil); !errors.Is(err, ErrRehearsalBlocked) {
		t.Fatalf("飞书适配器演练模式应拦截：%v", err)
	}
}

func TestTelegramAdapterAndRedaction(t *testing.T) {
	const botToken = "987654321:AAFakeTelegramBotTokenSecret"
	var gotMarkup bool
	var gotCallbackAck bool
	var failErr atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if failErr.Load() {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "description": "Unauthorized for /bot" + botToken + "/sendMessage"})
			return
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/getUpdates"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok": true,
				"result": []map[string]any{
					{
						"update_id": 1001,
						"message": map[string]any{
							"message_id": 55,
							"text":       "搜片 沙丘",
							"from":       map[string]any{"id": 123456789},
							"chat":       map[string]any{"id": 123456789, "type": "private"},
						},
					},
				},
			})
		case strings.HasSuffix(r.URL.Path, "/sendMessage"):
			b, _ := io.ReadAll(r.Body)
			gotMarkup = strings.Contains(string(b), "inline_keyboard")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		case strings.HasSuffix(r.URL.Path, "/answerCallbackQuery"):
			gotCallbackAck = true
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	adapter := &TelegramAdapter{BaseURL: srv.URL, BotToken: botToken, HTTPClient: srv.Client()}
	updates, err := adapter.GetUpdates(context.Background(), 0, 5)
	if err != nil || len(updates) != 1 {
		t.Fatalf("拉取 Telegram 更新失败：%v %#v", err, updates)
	}
	inc, ok := updates[0].ToIncoming("acct_owner")
	if !ok || inc.ChatType != "private" || inc.SenderID != "123456789" {
		t.Fatalf("Telegram 更新转换失败：%v %#v", ok, inc)
	}
	if err := adapter.SendMessage(context.Background(), "123456789", "请选择", []ReplyButton{{Text: "进度", Data: "进度"}}); err != nil || !gotMarkup {
		t.Fatalf("发送 Telegram 内联按钮消息失败：err=%v markup=%v", err, gotMarkup)
	}
	if err := adapter.AnswerCallbackQuery(context.Background(), "cb_1", "已收到"); err != nil || !gotCallbackAck {
		t.Fatalf("应答 Telegram 回调失败：err=%v ack=%v", err, gotCallbackAck)
	}

	failErr.Store(true)
	err = adapter.SendMessage(context.Background(), "123456789", "test", nil)
	if err == nil || strings.Contains(err.Error(), botToken) {
		t.Fatalf("Telegram 报错必须脱敏 botToken，实际：%v", err)
	}

	adapter.RehearsalMode = true
	if _, err := adapter.GetUpdates(context.Background(), 0, 1); !errors.Is(err, ErrRehearsalBlocked) {
		t.Fatalf("Telegram 适配器演练模式应拦截：%v", err)
	}
}

func TestWeixinAndTelegramBoundedDedup(t *testing.T) {
	// 1. 微信按 MessageID 幂等去重 + 环形容量上限淘汰
	var wxCall atomic.Int32
	wxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch wxCall.Add(1) {
		case 1:
			_ = json.NewEncoder(w).Encode(WeixinUpdatesResult{
				Cursor: "c1",
				Messages: []WeixinUpdateMessage{
					{MessageID: "m1", Text: "进度"},
					{MessageID: "m2", Text: "帮助"},
				},
			})
		case 2:
			// 网络重试导致 m2 重复返回，同时携带 m3、m4
			_ = json.NewEncoder(w).Encode(WeixinUpdatesResult{
				Cursor: "c2",
				Messages: []WeixinUpdateMessage{
					{MessageID: "m2", Text: "帮助"},
					{MessageID: "m3", Text: "搜片 沙丘"},
					{MessageID: "m4", Text: "搜片 三体"},
				},
			})
		}
	}))
	defer wxSrv.Close()

	wx := &WeixinILinkAdapter{BaseURL: wxSrv.URL, BotToken: "tok", HTTPClient: wxSrv.Client(), DedupCapacity: 3}
	u1, err := wx.GetUpdates(context.Background(), "")
	if err != nil || len(u1.Messages) != 2 {
		t.Fatalf("微信首轮拉取失败: len=%d err=%v", len(u1.Messages), err)
	}
	u2, err := wx.GetUpdates(context.Background(), "c1")
	if err != nil || len(u2.Messages) != 2 || u2.Messages[0].MessageID != "m3" || u2.Messages[1].MessageID != "m4" {
		t.Fatalf("微信幂等去重未过滤重复消息 m2: msgs=%+v err=%v", u2.Messages, err)
	}
	if wx.DedupCount() != 3 {
		t.Fatalf("微信去重集未遵守容量上限 3，实际 %d", wx.DedupCount())
	}

	// 2. Telegram 按 UpdateID 幂等去重 + 容量上限淘汰
	var tgCall atomic.Int32
	tgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch tgCall.Add(1) {
		case 1:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok": true,
				"result": []map[string]any{
					{"update_id": 101},
					{"update_id": 102},
				},
			})
		case 2:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok": true,
				"result": []map[string]any{
					{"update_id": 102},
					{"update_id": 103},
					{"update_id": 104},
				},
			})
		}
	}))
	defer tgSrv.Close()

	tg := &TelegramAdapter{BaseURL: tgSrv.URL, BotToken: "123:tok", HTTPClient: tgSrv.Client(), DedupCapacity: 3}
	t1, err := tg.GetUpdates(context.Background(), 0, 1)
	if err != nil || len(t1) != 2 {
		t.Fatalf("Telegram 首轮拉取失败: len=%d err=%v", len(t1), err)
	}
	t2, err := tg.GetUpdates(context.Background(), 103, 1)
	if err != nil || len(t2) != 2 || t2[0].UpdateID != 103 || t2[1].UpdateID != 104 {
		t.Fatalf("Telegram 幂等去重未过滤重复 update_id=102: updates=%+v err=%v", t2, err)
	}
	if tg.DedupCount() != 3 {
		t.Fatalf("Telegram 去重集未遵守容量上限 3，实际 %d", tg.DedupCount())
	}
}

func TestRouterDroppedCapAndSessionTTLEviction(t *testing.T) {
	h := &fakeHandler{}
	r := NewRouter(h, false)
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	r.SetNowFunc(func() time.Time { return now })
	r.SetLimits(5, 3, 10*time.Minute)

	// 1. 触发 12 次拦截，dropped 列表应严格裁剪在上限 5 且保留最新记录
	for i := 0; i < 12; i++ {
		_, _ = r.HandleMessage(context.Background(), IncomingMessage{
			AccountID: "acct_missing",
			Platform:  PlatformTelegram,
			ChatType:  "private",
			SenderID:  "sender_" + strconv.Itoa(i),
			Text:      "hi",
		})
	}
	drops := r.DroppedRecords("")
	if len(drops) != 5 || drops[0].SenderID != "sender_7" || drops[4].SenderID != "sender_11" {
		t.Fatalf("dropped 上限裁剪结果异常: len=%d drops=%+v", len(drops), drops)
	}

	// 2. 注册 5 个账号并产生会话，上限 3 应自动淘汰最旧会话
	for i := 0; i < 5; i++ {
		aid := "acct_" + strconv.Itoa(i)
		sid := "u_" + strconv.Itoa(i)
		r.RegisterAccount(AccountConfig{
			AccountID: aid,
			Enabled:   true,
			Telegram:  TelegramBinding{Enabled: true, SenderID: sid},
		})
		now = now.Add(time.Minute)
		if _, err := r.HandleMessage(context.Background(), IncomingMessage{
			AccountID: aid,
			Platform:  PlatformTelegram,
			ChatType:  "private",
			SenderID:  sid,
			Text:      "进度",
		}); err != nil {
			t.Fatalf("处理账号 %s 消息失败: %v", aid, err)
		}
	}
	if got := r.SessionCount(); got != 3 {
		t.Fatalf("会话表未按上限 3 淘汰，实际 %d", got)
	}

	// 3. 超过 TTL 后应全部淘汰
	now = now.Add(15 * time.Minute)
	removed := r.PruneSessions(now)
	if removed != 3 || r.SessionCount() != 0 {
		t.Fatalf("会话 TTL 淘汰异常: removed=%d remain=%d", removed, r.SessionCount())
	}
}
