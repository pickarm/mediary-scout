package messaging

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

func defaultHTTPClient(c *http.Client) *http.Client {
	if c != nil {
		return c
	}
	return &http.Client{Timeout: 30 * time.Second}
}

func doJSON(ctx context.Context, client *http.Client, method, endpoint string, headers map[string]string, body any, out any, secrets ...string) (int, []byte, error) {
	var reader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return 0, nil, fmt.Errorf("编码请求体失败：%s", RedactText(err.Error(), secrets...))
		}
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, reader)
	if err != nil {
		return 0, nil, fmt.Errorf("创建请求失败：%s", RedactText(err.Error(), secrets...))
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := defaultHTTPClient(client).Do(req)
	if err != nil {
		return 0, nil, fmt.Errorf("请求失败：%s", RedactText(err.Error(), secrets...))
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return resp.StatusCode, nil, fmt.Errorf("读取响应失败：%s", RedactText(err.Error(), secrets...))
	}
	if out != nil && len(data) > 0 && resp.StatusCode >= 200 && resp.StatusCode < 300 {
		if err := json.Unmarshal(data, out); err != nil {
			return resp.StatusCode, data, fmt.Errorf("解析响应 JSON 失败：%s", RedactText(err.Error(), secrets...))
		}
	}
	return resp.StatusCode, data, nil
}

// WeixinQRCode 微信 iLink 扫码登录二维码信息。
type WeixinQRCode struct {
	QRCode    string `json:"qrcode"`
	QRCodeURL string `json:"qrcode_img_content"`
	SessionID string `json:"session_id,omitempty"`
}

// WeixinQRStatus 微信 iLink 扫码/PIN 状态。
type WeixinQRStatus struct {
	Status       string `json:"status"` // wait / scaned / need_pin / confirmed / expired
	BotToken     string `json:"bot_token,omitempty"`
	ILinkBotID   string `json:"ilink_bot_id,omitempty"`
	ILinkUserID  string `json:"ilink_user_id,omitempty"`
	BaseURL      string `json:"baseurl,omitempty"`
	ErrorMessage string `json:"errmsg,omitempty"`
}

// WeixinUpdateMessage 微信 iLink 拉取到的单条消息。
type WeixinUpdateMessage struct {
	MessageID    string `json:"message_id"`
	FromUserID   string `json:"from_user_id"`
	ToUserID     string `json:"to_user_id"`
	ChatType     string `json:"chat_type"`
	ContextToken string `json:"context_token"`
	Text         string `json:"text"`
}

// WeixinUpdatesResult 微信 iLink 长轮询结果。
type WeixinUpdatesResult struct {
	Ret        int                   `json:"ret"`
	ErrCode    int                   `json:"errcode"`
	ErrMsg     string                `json:"errmsg"`
	Cursor     string                `json:"get_updates_buf"`
	Messages   []WeixinUpdateMessage `json:"msgs"`
	NeedRelogin bool                 `json:"-"`
}

const (
	defaultDedupCapacity = 2048
	defaultFeishuMaxSkew = 5 * time.Minute
)

// boundedDedup 线程安全的有界环形幂等去重集，防网络重试导致重复执行且内存严格有界。
type boundedDedup struct {
	mu    sync.Mutex
	cap   int
	ring  []string
	head  int
	count int
	seen  map[string]struct{}
}

func (d *boundedDedup) seenOrAdd(key string, capHint int) bool {
	key = strings.TrimSpace(key)
	if key == "" {
		return false
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.seen == nil {
		c := capHint
		if c <= 0 {
			c = defaultDedupCapacity
		}
		d.cap = c
		d.ring = make([]string, c)
		d.seen = make(map[string]struct{}, c)
	}
	if _, exists := d.seen[key]; exists {
		return true
	}
	if d.count < d.cap {
		idx := (d.head + d.count) % d.cap
		d.ring[idx] = key
		d.count++
	} else {
		evicted := d.ring[d.head]
		delete(d.seen, evicted)
		d.ring[d.head] = key
		d.head = (d.head + 1) % d.cap
	}
	d.seen[key] = struct{}{}
	return false
}

func (d *boundedDedup) len() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.seen)
}

// WeixinILinkAdapter 微信 iLink 极简传输适配器。
type WeixinILinkAdapter struct {
	BaseURL       string
	BotToken      string
	HTTPClient    *http.Client
	RehearsalMode bool
	DedupCapacity int

	dedup boundedDedup
}

// SeenMessage 检查并登记微信 MessageID，返回 true 表示该消息为重复投递。
func (a *WeixinILinkAdapter) SeenMessage(messageID string) bool {
	return a.dedup.seenOrAdd(messageID, a.DedupCapacity)
}

// DedupCount 返回当前微信幂等去重集已记录的条目数。
func (a *WeixinILinkAdapter) DedupCount() int {
	return a.dedup.len()
}

func (a *WeixinILinkAdapter) endpoint(path string) string {
	base := strings.TrimRight(strings.TrimSpace(a.BaseURL), "/")
	if base == "" {
		base = "https://ilinkai.weixin.qq.com"
	}
	return base + path
}

func (a *WeixinILinkAdapter) authHeaders() map[string]string {
	h := map[string]string{"AuthorizationType": "ilink_bot_token"}
	if strings.TrimSpace(a.BotToken) != "" {
		h["Authorization"] = "Bearer " + strings.TrimSpace(a.BotToken)
	}
	return h
}

func isWeixinSessionExpired(status int, ret, errCode int, msg string) bool {
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return true
	}
	if ret == -14 || errCode == -14 || errCode == 40001 || errCode == 40002 {
		return true
	}
	lower := strings.ToLower(msg)
	return strings.Contains(lower, "session expired") || strings.Contains(lower, "invalid token") || strings.Contains(lower, "relogin") || strings.Contains(msg, "会话失效") || strings.Contains(msg, "过期")
}

// FetchQRCode 获取微信 iLink 扫码登录二维码。
func (a *WeixinILinkAdapter) FetchQRCode(ctx context.Context) (WeixinQRCode, error) {
	if a.RehearsalMode {
		return WeixinQRCode{}, ErrRehearsalBlocked
	}
	var res WeixinQRCode
	status, raw, err := doJSON(ctx, a.HTTPClient, http.MethodGet, a.endpoint("/ilink/bot/get_bot_qrcode"), nil, nil, &res, a.BotToken)
	if err != nil {
		return WeixinQRCode{}, err
	}
	if status >= 400 {
		return WeixinQRCode{}, fmt.Errorf("获取微信二维码失败（HTTP %d）：%s", status, RedactText(string(raw), a.BotToken))
	}
	return res, nil
}

// PollQRCodeStatus 轮询扫码登录状态。
func (a *WeixinILinkAdapter) PollQRCodeStatus(ctx context.Context, qrcode string) (WeixinQRStatus, error) {
	if a.RehearsalMode {
		return WeixinQRStatus{}, ErrRehearsalBlocked
	}
	var res WeixinQRStatus
	ep := a.endpoint("/ilink/bot/get_qrcode_status?qrcode=" + url.QueryEscape(qrcode))
	status, raw, err := doJSON(ctx, a.HTTPClient, http.MethodGet, ep, nil, nil, &res, a.BotToken)
	if err != nil {
		return WeixinQRStatus{}, err
	}
	if status >= 400 {
		return WeixinQRStatus{}, fmt.Errorf("查询微信扫码状态失败（HTTP %d）：%s", status, RedactText(string(raw), a.BotToken))
	}
	res.ErrorMessage = RedactText(res.ErrorMessage, a.BotToken, res.BotToken)
	return res, nil
}

// VerifyPIN 提交微信 iLink PIN 登录校验码。
func (a *WeixinILinkAdapter) VerifyPIN(ctx context.Context, sessionID, pin string) (WeixinQRStatus, error) {
	if a.RehearsalMode {
		return WeixinQRStatus{}, ErrRehearsalBlocked
	}
	var res WeixinQRStatus
	payload := map[string]string{"session_id": sessionID, "pin": pin}
	status, raw, err := doJSON(ctx, a.HTTPClient, http.MethodPost, a.endpoint("/ilink/bot/verify_pin"), nil, payload, &res, a.BotToken, pin)
	if err != nil {
		return WeixinQRStatus{}, err
	}
	if status >= 400 {
		return WeixinQRStatus{}, fmt.Errorf("微信 PIN 校验失败（HTTP %d）：%s", status, RedactText(string(raw), a.BotToken, pin))
	}
	return res, nil
}

// GetUpdates 长轮询拉取微信消息并检测会话失效。
func (a *WeixinILinkAdapter) GetUpdates(ctx context.Context, cursor string) (WeixinUpdatesResult, error) {
	if a.RehearsalMode {
		return WeixinUpdatesResult{}, ErrRehearsalBlocked
	}
	var res WeixinUpdatesResult
	payload := map[string]string{"get_updates_buf": cursor}
	status, raw, err := doJSON(ctx, a.HTTPClient, http.MethodPost, a.endpoint("/ilink/bot/getupdates"), a.authHeaders(), payload, &res, a.BotToken)
	if err != nil {
		return WeixinUpdatesResult{}, err
	}
	if isWeixinSessionExpired(status, res.Ret, res.ErrCode, res.ErrMsg) {
		res.NeedRelogin = true
		return res, ErrWeixinSessionExpired
	}
	if status >= 400 {
		return WeixinUpdatesResult{}, fmt.Errorf("拉取微信消息失败（HTTP %d）：%s", status, RedactText(string(raw), a.BotToken))
	}
	if res.Ret != 0 || res.ErrCode != 0 {
		return res, fmt.Errorf("拉取微信消息异常（%d/%d）：%s", res.Ret, res.ErrCode, RedactText(res.ErrMsg, a.BotToken))
	}
	if len(res.Messages) > 0 {
		filtered := make([]WeixinUpdateMessage, 0, len(res.Messages))
		for _, m := range res.Messages {
			if m.MessageID != "" && a.dedup.seenOrAdd(m.MessageID, a.DedupCapacity) {
				continue
			}
			filtered = append(filtered, m)
		}
		res.Messages = filtered
	}
	return res, nil
}

// SendText 通过微信 iLink 发送文本回复并检测会话失效。
func (a *WeixinILinkAdapter) SendText(ctx context.Context, toUserID, contextToken, text string) error {
	if a.RehearsalMode {
		return ErrRehearsalBlocked
	}
	var res struct {
		Ret     int    `json:"ret"`
		ErrCode int    `json:"errcode"`
		ErrMsg  string `json:"errmsg"`
	}
	payload := map[string]any{
		"msg": map[string]any{
			"to_user_id":    toUserID,
			"context_token": contextToken,
			"text":          text,
		},
	}
	status, raw, err := doJSON(ctx, a.HTTPClient, http.MethodPost, a.endpoint("/ilink/bot/sendmessage"), a.authHeaders(), payload, &res, a.BotToken)
	if err != nil {
		return err
	}
	if isWeixinSessionExpired(status, res.Ret, res.ErrCode, res.ErrMsg) {
		return ErrWeixinSessionExpired
	}
	if status >= 400 {
		return fmt.Errorf("发送微信消息失败（HTTP %d）：%s", status, RedactText(string(raw), a.BotToken))
	}
	if res.Ret != 0 || res.ErrCode != 0 {
		return fmt.Errorf("发送微信消息异常（%d/%d）：%s", res.Ret, res.ErrCode, RedactText(res.ErrMsg, a.BotToken))
	}
	return nil
}

// FeishuAdapter 飞书自建应用极简传输适配器。
type FeishuAdapter struct {
	BaseURL           string
	AppID             string
	AppSecret         string
	VerificationToken string
	EncryptKey        string
	HTTPClient        *http.Client
	RehearsalMode     bool
	NowFn             func() time.Time
	MaxSignatureSkew  time.Duration

	mu          sync.Mutex
	cachedToken string
	tokenExpiry time.Time
}

func (a *FeishuAdapter) now() time.Time {
	if a.NowFn != nil {
		return a.NowFn()
	}
	return time.Now()
}

func (a *FeishuAdapter) endpoint(path string) string {
	base := strings.TrimRight(strings.TrimSpace(a.BaseURL), "/")
	if base == "" {
		base = "https://open.feishu.cn"
	}
	return base + path
}

func (a *FeishuAdapter) secrets(extra ...string) []string {
	list := []string{a.AppSecret, a.VerificationToken, a.EncryptKey, a.cachedToken}
	return append(list, extra...)
}

// GetTenantAccessToken 使用应用凭证换取并缓存 tenant_access_token。
func (a *FeishuAdapter) GetTenantAccessToken(ctx context.Context) (string, error) {
	if a.RehearsalMode {
		return "", ErrRehearsalBlocked
	}
	a.mu.Lock()
	if a.cachedToken != "" && time.Now().Before(a.tokenExpiry) {
		tok := a.cachedToken
		a.mu.Unlock()
		return tok, nil
	}
	a.mu.Unlock()

	var res struct {
		Code              int    `json:"code"`
		Msg               string `json:"msg"`
		TenantAccessToken string `json:"tenant_access_token"`
		Expire            int    `json:"expire"`
	}
	payload := map[string]string{
		"app_id":     a.AppID,
		"app_secret": a.AppSecret,
	}
	status, raw, err := doJSON(ctx, a.HTTPClient, http.MethodPost, a.endpoint("/open-apis/auth/v3/tenant_access_token/internal"), nil, payload, &res, a.secrets()...)
	if err != nil {
		return "", err
	}
	if status >= 400 || res.Code != 0 || res.TenantAccessToken == "" {
		msg := RedactText(res.Msg, a.secrets(res.TenantAccessToken)...)
		if msg == "" {
			msg = RedactText(string(raw), a.secrets(res.TenantAccessToken)...)
		}
		return "", fmt.Errorf("获取飞书 tenant_access_token 失败（HTTP %d / code %d）：%s", status, res.Code, msg)
	}
	ttl := time.Duration(res.Expire-60) * time.Second
	if ttl < 30*time.Second {
		ttl = 30 * time.Second
	}
	a.mu.Lock()
	a.cachedToken = res.TenantAccessToken
	a.tokenExpiry = time.Now().Add(ttl)
	a.mu.Unlock()
	return res.TenantAccessToken, nil
}

// VerifyEventSignature 校验飞书事件回调时间戳窗口（默认 ±5 分钟防重放）与 SHA256 签名（timestamp + nonce + encryptKey + body）。
func (a *FeishuAdapter) VerifyEventSignature(timestamp, nonce string, body []byte, signature string) bool {
	tsStr := strings.TrimSpace(timestamp)
	if strings.TrimSpace(a.EncryptKey) == "" || strings.TrimSpace(signature) == "" || tsStr == "" {
		return false
	}
	tsSec, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil || tsSec <= 0 {
		return false
	}
	maxSkew := a.MaxSignatureSkew
	if maxSkew <= 0 {
		maxSkew = defaultFeishuMaxSkew
	}
	skew := a.now().Sub(time.Unix(tsSec, 0))
	if skew < 0 {
		skew = -skew
	}
	if skew > maxSkew {
		return false
	}
	h := sha256.New()
	h.Write([]byte(tsStr))
	h.Write([]byte(nonce))
	h.Write([]byte(a.EncryptKey))
	h.Write(body)
	expected := hex.EncodeToString(h.Sum(nil))
	return hmac.Equal([]byte(strings.ToLower(strings.TrimSpace(signature))), []byte(expected))
}

// VerifyEventToken 使用常量时间比对校验飞书 Verification Token。
func (a *FeishuAdapter) VerifyEventToken(token string) bool {
	if strings.TrimSpace(a.VerificationToken) == "" || strings.TrimSpace(token) == "" {
		return false
	}
	return hmac.Equal([]byte(strings.TrimSpace(token)), []byte(strings.TrimSpace(a.VerificationToken)))
}

// SendCard 发送飞书交互式卡片消息。
func (a *FeishuAdapter) SendCard(ctx context.Context, receiveIDType, receiveID, title, content string, buttons []ReplyButton) error {
	if a.RehearsalMode {
		return ErrRehearsalBlocked
	}
	tok, err := a.GetTenantAccessToken(ctx)
	if err != nil {
		return err
	}
	if strings.TrimSpace(receiveIDType) == "" {
		receiveIDType = "open_id"
	}
	elements := []map[string]any{
		{
			"tag": "div",
			"text": map[string]string{
				"tag":     "lark_md",
				"content": content,
			},
		},
	}
	if len(buttons) > 0 {
		actions := make([]map[string]any, 0, len(buttons))
		for _, btn := range buttons {
			actions = append(actions, map[string]any{
				"tag": "button",
				"text": map[string]string{
					"tag":     "plain_text",
					"content": btn.Text,
				},
				"type":  "default",
				"value": map[string]string{"action": btn.Data},
			})
		}
		elements = append(elements, map[string]any{
			"tag":     "action",
			"actions": actions,
		})
	}
	card := map[string]any{
		"header": map[string]any{
			"title": map[string]string{
				"tag":     "plain_text",
				"content": title,
			},
		},
		"elements": elements,
	}
	cardJSON, err := json.Marshal(card)
	if err != nil {
		return fmt.Errorf("序列化飞书卡片失败：%s", RedactText(err.Error(), a.secrets(tok)...))
	}
	payload := map[string]string{
		"receive_id": receiveID,
		"msg_type":   "interactive",
		"content":    string(cardJSON),
	}
	var res struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
	}
	ep := a.endpoint("/open-apis/im/v1/messages?receive_id_type=" + url.QueryEscape(receiveIDType))
	headers := map[string]string{"Authorization": "Bearer " + tok}
	status, raw, err := doJSON(ctx, a.HTTPClient, http.MethodPost, ep, headers, payload, &res, a.secrets(tok)...)
	if err != nil {
		return err
	}
	if status >= 400 || res.Code != 0 {
		msg := RedactText(res.Msg, a.secrets(tok)...)
		if msg == "" {
			msg = RedactText(string(raw), a.secrets(tok)...)
		}
		return fmt.Errorf("发送飞书卡片失败（HTTP %d / code %d）：%s", status, res.Code, msg)
	}
	return nil
}

// TelegramUpdate Telegram getUpdates 返回的精简更新结构。
type TelegramUpdate struct {
	UpdateID int64 `json:"update_id"`
	Message  *struct {
		MessageID int64  `json:"message_id"`
		Text      string `json:"text"`
		From      struct {
			ID int64 `json:"id"`
		} `json:"from"`
		Chat struct {
			ID   int64  `json:"id"`
			Type string `json:"type"`
		} `json:"chat"`
	} `json:"message,omitempty"`
	CallbackQuery *struct {
		ID   string `json:"id"`
		Data string `json:"data"`
		From struct {
			ID int64 `json:"id"`
		} `json:"from"`
		Message *struct {
			MessageID int64 `json:"message_id"`
			Chat      struct {
				ID   int64  `json:"id"`
				Type string `json:"type"`
			} `json:"chat"`
		} `json:"message,omitempty"`
	} `json:"callback_query,omitempty"`
}

// ToIncoming 将 Telegram 更新转换为统一的 IncomingMessage。
func (u TelegramUpdate) ToIncoming(accountID string) (IncomingMessage, bool) {
	if u.CallbackQuery != nil && u.CallbackQuery.Message != nil {
		return IncomingMessage{
			AccountID:    accountID,
			Platform:     PlatformTelegram,
			ChatID:       strconv.FormatInt(u.CallbackQuery.Message.Chat.ID, 10),
			ChatType:     u.CallbackQuery.Message.Chat.Type,
			SenderID:     strconv.FormatInt(u.CallbackQuery.From.ID, 10),
			MessageID:    strconv.FormatInt(u.CallbackQuery.Message.MessageID, 10),
			CallbackData: u.CallbackQuery.Data,
		}, true
	}
	if u.Message != nil {
		return IncomingMessage{
			AccountID: accountID,
			Platform:  PlatformTelegram,
			ChatID:    strconv.FormatInt(u.Message.Chat.ID, 10),
			ChatType:  u.Message.Chat.Type,
			SenderID:  strconv.FormatInt(u.Message.From.ID, 10),
			MessageID: strconv.FormatInt(u.Message.MessageID, 10),
			Text:      u.Message.Text,
		}, true
	}
	return IncomingMessage{}, false
}

// TelegramAdapter 纯标准库 HTTP 的 Telegram Bot 极简传输适配器。
type TelegramAdapter struct {
	BaseURL       string
	BotToken      string
	HTTPClient    *http.Client
	RehearsalMode bool
	DedupCapacity int

	dedup boundedDedup
}

// SeenUpdate 检查并登记 Telegram UpdateID，返回 true 表示该更新为重复投递。
func (a *TelegramAdapter) SeenUpdate(updateID int64) bool {
	if updateID == 0 {
		return false
	}
	return a.dedup.seenOrAdd(strconv.FormatInt(updateID, 10), a.DedupCapacity)
}

// DedupCount 返回当前 Telegram 幂等去重集已记录的条目数。
func (a *TelegramAdapter) DedupCount() int {
	return a.dedup.len()
}

func (a *TelegramAdapter) endpoint(method string) string {
	base := strings.TrimRight(strings.TrimSpace(a.BaseURL), "/")
	if base == "" {
		base = "https://api.telegram.org"
	}
	return base + "/bot" + strings.TrimSpace(a.BotToken) + "/" + method
}

// GetUpdates 拉取 Telegram Bot 更新列表。
func (a *TelegramAdapter) GetUpdates(ctx context.Context, offset int64, timeoutSec int) ([]TelegramUpdate, error) {
	if a.RehearsalMode {
		return nil, ErrRehearsalBlocked
	}
	payload := map[string]any{
		"offset":  offset,
		"timeout": timeoutSec,
	}
	var res struct {
		OK          bool             `json:"ok"`
		Result      []TelegramUpdate `json:"result"`
		Description string           `json:"description"`
	}
	status, raw, err := doJSON(ctx, a.HTTPClient, http.MethodPost, a.endpoint("getUpdates"), nil, payload, &res, a.BotToken)
	if err != nil {
		return nil, err
	}
	if status >= 400 || !res.OK {
		msg := RedactText(res.Description, a.BotToken)
		if msg == "" {
			msg = RedactText(string(raw), a.BotToken)
		}
		return nil, fmt.Errorf("拉取 Telegram 消息失败（HTTP %d）：%s", status, msg)
	}
	if len(res.Result) > 0 {
		filtered := make([]TelegramUpdate, 0, len(res.Result))
		for _, u := range res.Result {
			if u.UpdateID != 0 && a.dedup.seenOrAdd(strconv.FormatInt(u.UpdateID, 10), a.DedupCapacity) {
				continue
			}
			filtered = append(filtered, u)
		}
		res.Result = filtered
	}
	return res.Result, nil
}

// SendMessage 发送 Telegram 消息（支持可选内联回调按钮）。
func (a *TelegramAdapter) SendMessage(ctx context.Context, chatID, text string, buttons []ReplyButton) error {
	if a.RehearsalMode {
		return ErrRehearsalBlocked
	}
	payload := map[string]any{
		"chat_id": chatID,
		"text":    text,
	}
	if len(buttons) > 0 {
		row := make([]map[string]string, 0, len(buttons))
		for _, btn := range buttons {
			row = append(row, map[string]string{
				"text":          btn.Text,
				"callback_data": btn.Data,
			})
		}
		payload["reply_markup"] = map[string]any{
			"inline_keyboard": [][]map[string]string{row},
		}
	}
	var res struct {
		OK          bool   `json:"ok"`
		Description string `json:"description"`
	}
	status, raw, err := doJSON(ctx, a.HTTPClient, http.MethodPost, a.endpoint("sendMessage"), nil, payload, &res, a.BotToken)
	if err != nil {
		return err
	}
	if status >= 400 || !res.OK {
		msg := RedactText(res.Description, a.BotToken)
		if msg == "" {
			msg = RedactText(string(raw), a.BotToken)
		}
		return fmt.Errorf("发送 Telegram 消息失败（HTTP %d）：%s", status, msg)
	}
	return nil
}

// AnswerCallbackQuery 应答 Telegram 内联按钮回调。
func (a *TelegramAdapter) AnswerCallbackQuery(ctx context.Context, callbackQueryID, text string) error {
	if a.RehearsalMode {
		return ErrRehearsalBlocked
	}
	payload := map[string]string{
		"callback_query_id": callbackQueryID,
		"text":              text,
	}
	var res struct {
		OK          bool   `json:"ok"`
		Description string `json:"description"`
	}
	status, raw, err := doJSON(ctx, a.HTTPClient, http.MethodPost, a.endpoint("answerCallbackQuery"), nil, payload, &res, a.BotToken)
	if err != nil {
		return err
	}
	if status >= 400 || !res.OK {
		msg := RedactText(res.Description, a.BotToken)
		if msg == "" {
			msg = RedactText(string(raw), a.BotToken)
		}
		return fmt.Errorf("应答 Telegram 回调失败（HTTP %d）：%s", status, msg)
	}
	return nil
}
