package messaging

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/pickarm/mediary-scout/v2/internal/acquisition"
)

const (
	// PlatformWeixin 微信 iLink 机器人平台标识。
	PlatformWeixin = "weixin"
	// PlatformFeishu 飞书自建应用机器人平台标识。
	PlatformFeishu = "feishu"
	// PlatformTelegram Telegram Bot 平台标识。
	PlatformTelegram = "telegram"

	// WeixinSessionExpiredMsg 微信会话失效提示文案，明确引导至设置页。
	WeixinSessionExpiredMsg = "微信机器人会话已失效，请前往「设置 → 消息机器人」重新扫码登录并绑定。"
)

var (
	// ErrRehearsalBlocked 演练模式拦截外呼与直转写入时返回的统一错误。
	ErrRehearsalBlocked = errors.New("当前处于演练模式，已拦截消息机器人外呼与直转写入")
	// ErrWeixinSessionExpired 微信 iLink 会话过期或失效。
	ErrWeixinSessionExpired = errors.New(WeixinSessionExpiredMsg)
)

// WeixinBinding 微信 iLink 账号绑定配置。
type WeixinBinding struct {
	Enabled  bool
	SenderID string
	BotToken string
	BaseURL  string
}

// FeishuBinding 飞书机器人账号绑定配置。
type FeishuBinding struct {
	Enabled           bool
	SenderID          string
	AppID             string
	AppSecret         string
	VerificationToken string
	EncryptKey        string
}

// TelegramBinding Telegram 机器人账号绑定配置。
type TelegramBinding struct {
	Enabled  bool
	SenderID string
	BotToken string
}

// AccountConfig 单个账号的消息机器人配置（按账号隔离、默认关闭）。
type AccountConfig struct {
	AccountID          string
	Enabled            bool
	RehearsalMode      bool
	DefaultMagnetDrive string
	LandingDir         string
	Weixin             WeixinBinding
	Feishu             FeishuBinding
	Telegram           TelegramBinding
}

// Secrets 返回该账号所有需要脱敏的凭证原文。
func (c AccountConfig) Secrets() []string {
	return []string{
		c.Weixin.BotToken,
		c.Feishu.AppSecret,
		c.Feishu.VerificationToken,
		c.Feishu.EncryptKey,
		c.Telegram.BotToken,
	}
}

func (c AccountConfig) platformBinding(platform string) (enabled bool, senderID string) {
	switch strings.ToLower(strings.TrimSpace(platform)) {
	case PlatformWeixin:
		return c.Weixin.Enabled, strings.TrimSpace(c.Weixin.SenderID)
	case PlatformFeishu:
		return c.Feishu.Enabled, strings.TrimSpace(c.Feishu.SenderID)
	case PlatformTelegram:
		return c.Telegram.Enabled, strings.TrimSpace(c.Telegram.SenderID)
	default:
		return false, ""
	}
}

// IncomingMessage 统一入站消息结构。
type IncomingMessage struct {
	AccountID    string
	Platform     string
	ChatID       string
	ChatType     string // 仅接受 private / direct / p2p
	SenderID     string
	MessageID    string
	Text         string
	CallbackData string
}

// ReplyButton 统一交互按钮（适用于飞书卡片与 Telegram 内联键盘）。
type ReplyButton struct {
	Text string `json:"text"`
	Data string `json:"data"`
}

// ReplyMessage 统一出站回复结果。
type ReplyMessage struct {
	Text             string
	Buttons          []ReplyButton
	Silent           bool
	Reason           string
	RehearsalBlocked bool
	Action           IntentKind
}

// IntentKind 机器人意图分类。
type IntentKind string

const (
	IntentUnknown        IntentKind = "unknown"
	IntentHelp           IntentKind = "help"
	IntentSearch         IntentKind = "search"
	IntentProgress       IntentKind = "progress"
	IntentStop           IntentKind = "stop"
	IntentShareTransfer  IntentKind = "share_transfer"
	IntentMagnetTransfer IntentKind = "magnet_transfer"
)

// ParsedIntent 解析后的意图参数。
type ParsedIntent struct {
	Kind       IntentKind
	Query      string
	TaskID     string
	Provider   string
	URL        string
	ShareCode  string
	LandingDir string
}

// ActionHandler 上层注入的业务执行器。
type ActionHandler interface {
	SearchAndEnqueue(ctx context.Context, accountID, query string) (string, error)
	QueryProgress(ctx context.Context, accountID, taskID string) (string, error)
	StopTask(ctx context.Context, accountID, taskID string) (string, error)
	TransferShare(ctx context.Context, accountID, provider, shareURL, shareCode, landingDir string) (string, error)
	TransferMagnet(ctx context.Context, accountID, provider, magnetURL, landingDir string) (string, error)
}

// DropRecord 被安全策略静默拦截的入站记录。
type DropRecord struct {
	AccountID string
	Platform  string
	SenderID  string
	ChatType  string
	Reason    string
	At        time.Time
}

// TaskCompletionNotice 主动推送的任务完成通知数据。
type TaskCompletionNotice struct {
	Title     string
	Provider  string
	Action    string
	TargetDir string
	Success   bool
	Summary   string
	Detail    string
}

const (
	defaultMaxDropped  = 200
	defaultMaxSessions = 1024
	defaultSessionTTL  = 24 * time.Hour
)

type sessionState struct {
	LastAction IntentKind
	LastQuery  string
	UpdatedAt  time.Time
}

// Router 统一三平台消息机器人状态机（按账号隔离）。
type Router struct {
	mu              sync.RWMutex
	handler         ActionHandler
	rehearsalGlobal bool
	accounts        map[string]AccountConfig
	sessions        map[string]sessionState
	dropped         []DropRecord
	maxDropped      int
	maxSessions     int
	sessionTTL      time.Duration
	nowFn           func() time.Time
}

// NewRouter 创建机器人路由器。
func NewRouter(handler ActionHandler, rehearsalGlobal bool) *Router {
	return &Router{
		handler:         handler,
		rehearsalGlobal: rehearsalGlobal,
		accounts:        make(map[string]AccountConfig),
		sessions:        make(map[string]sessionState),
		maxDropped:      defaultMaxDropped,
		maxSessions:     defaultMaxSessions,
		sessionTTL:      defaultSessionTTL,
		nowFn:           time.Now,
	}
}

// SetLimits 调整拦截审计列表上限、会话表上限及会话 TTL（<=0 保持当前值）。
func (r *Router) SetLimits(maxDropped, maxSessions int, sessionTTL time.Duration) {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if maxDropped > 0 {
		r.maxDropped = maxDropped
		if len(r.dropped) > r.maxDropped {
			keep := r.maxDropped
			copy(r.dropped, r.dropped[len(r.dropped)-keep:])
			clear(r.dropped[keep:])
			r.dropped = r.dropped[:keep]
		}
	}
	if maxSessions > 0 {
		r.maxSessions = maxSessions
	}
	if sessionTTL > 0 {
		r.sessionTTL = sessionTTL
	}
	r.pruneSessionsLocked(r.nowLocked(), "")
}

// SetNowFunc 注入自定义时钟（便于单测确定性验证 TTL 淘汰）。
func (r *Router) SetNowFunc(fn func() time.Time) {
	if r == nil {
		return
	}
	r.mu.Lock()
	if fn == nil {
		r.nowFn = time.Now
	} else {
		r.nowFn = fn
	}
	r.mu.Unlock()
}

func (r *Router) nowLocked() time.Time {
	if r.nowFn != nil {
		return r.nowFn()
	}
	return time.Now()
}

// SessionCount 返回当前内存中活跃会话状态数量。
func (r *Router) SessionCount() int {
	if r == nil {
		return 0
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	return len(r.sessions)
}

// PruneSessions 主动清理超时及超出上限的会话状态，返回清理数量。
func (r *Router) PruneSessions(now time.Time) int {
	if r == nil {
		return 0
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.pruneSessionsLocked(now, "")
}

func (r *Router) pruneSessionsLocked(now time.Time, incomingKey string) int {
	removed := 0
	ttl := r.sessionTTL
	if ttl <= 0 {
		ttl = defaultSessionTTL
	}
	for k, st := range r.sessions {
		if !now.Before(st.UpdatedAt.Add(ttl)) {
			delete(r.sessions, k)
			removed++
		}
	}
	maxSess := r.maxSessions
	if maxSess <= 0 {
		maxSess = defaultMaxSessions
	}
	targetCap := maxSess
	if incomingKey != "" {
		if _, exists := r.sessions[incomingKey]; !exists && targetCap > 0 {
			targetCap = maxSess - 1
		}
	}
	for len(r.sessions) > targetCap {
		var oldestKey string
		var oldestTime time.Time
		first := true
		for k, st := range r.sessions {
			if first || st.UpdatedAt.Before(oldestTime) {
				oldestKey = k
				oldestTime = st.UpdatedAt
				first = false
			}
		}
		if oldestKey == "" {
			break
		}
		delete(r.sessions, oldestKey)
		removed++
	}
	return removed
}

// RegisterAccount 注册或更新某个账号的机器人配置。
func (r *Router) RegisterAccount(cfg AccountConfig) {
	if r == nil || strings.TrimSpace(cfg.AccountID) == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if strings.TrimSpace(cfg.LandingDir) == "" {
		cfg.LandingDir = "机器人落地区"
	}
	if strings.TrimSpace(cfg.DefaultMagnetDrive) == "" {
		cfg.DefaultMagnetDrive = "pan115"
	}
	r.accounts[cfg.AccountID] = cfg
}

// GetAccount 读取指定账号的机器人配置。
func (r *Router) GetAccount(accountID string) (AccountConfig, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	cfg, ok := r.accounts[accountID]
	return cfg, ok
}

// DroppedRecords 查询指定账号被拦截的入站记录（accountID 为空则返回全部）。
func (r *Router) DroppedRecords(accountID string) []DropRecord {
	r.mu.RLock()
	defer r.mu.RUnlock()
	var out []DropRecord
	for _, rec := range r.dropped {
		if accountID == "" || rec.AccountID == accountID {
			out = append(out, rec)
		}
	}
	return out
}

func (r *Router) recordDrop(msg IncomingMessage, reason string) ReplyMessage {
	r.mu.Lock()
	maxDrop := r.maxDropped
	if maxDrop <= 0 {
		maxDrop = defaultMaxDropped
	}
	if len(r.dropped) >= maxDrop {
		keep := maxDrop - 1
		if keep > 0 {
			copy(r.dropped, r.dropped[len(r.dropped)-keep:])
			clear(r.dropped[keep:])
			r.dropped = r.dropped[:keep]
		} else {
			clear(r.dropped)
			r.dropped = r.dropped[:0]
		}
	}
	r.dropped = append(r.dropped, DropRecord{
		AccountID: msg.AccountID,
		Platform:  msg.Platform,
		SenderID:  msg.SenderID,
		ChatType:  msg.ChatType,
		Reason:    reason,
		At:        r.nowLocked(),
	})
	r.mu.Unlock()
	return ReplyMessage{Silent: true, Reason: reason}
}

func isPrivateChatType(chatType string) bool {
	switch strings.ToLower(strings.TrimSpace(chatType)) {
	case "private", "direct", "p2p":
		return true
	default:
		return false
	}
}

// HandleMessage 校验私聊白名单与演练模式后分发至具体意图处理逻辑。
func (r *Router) HandleMessage(ctx context.Context, msg IncomingMessage) (ReplyMessage, error) {
	if r == nil {
		return ReplyMessage{Silent: true, Reason: "路由器未初始化"}, nil
	}
	r.mu.RLock()
	cfg, ok := r.accounts[msg.AccountID]
	rehearsal := r.rehearsalGlobal || cfg.RehearsalMode
	handler := r.handler
	r.mu.RUnlock()

	if !ok || !cfg.Enabled {
		return r.recordDrop(msg, "账号机器人未启用"), nil
	}
	platformEnabled, boundSender := cfg.platformBinding(msg.Platform)
	if !platformEnabled {
		return r.recordDrop(msg, "对应平台机器人未启用"), nil
	}
	if !isPrivateChatType(msg.ChatType) {
		return r.recordDrop(msg, "拒绝非私聊消息（仅响应本人私聊）"), nil
	}
	if boundSender == "" || strings.TrimSpace(msg.SenderID) != boundSender {
		return r.recordDrop(msg, "拒绝非绑定本人消息"), nil
	}

	raw := strings.TrimSpace(msg.CallbackData)
	if raw == "" {
		raw = strings.TrimSpace(msg.Text)
	}
	intent := ParseIntent(raw, cfg.DefaultMagnetDrive, cfg.LandingDir)
	sessionKey := cfg.AccountID + ":" + strings.ToLower(msg.Platform) + ":" + boundSender
	r.mu.Lock()
	now := r.nowLocked()
	r.pruneSessionsLocked(now, sessionKey)
	r.sessions[sessionKey] = sessionState{
		LastAction: intent.Kind,
		LastQuery:  intent.Query,
		UpdatedAt:  now,
	}
	r.mu.Unlock()

	secrets := cfg.Secrets()
	reply := func(text string, buttons ...ReplyButton) ReplyMessage {
		return ReplyMessage{
			Text:    RedactText(text, secrets...),
			Buttons: buttons,
			Action:  intent.Kind,
		}
	}

	if intent.Kind == IntentHelp || intent.Kind == IntentUnknown {
		return reply(
			"支持的指令：\n• 搜片：<片名>（或直接发送想看的片名）\n• 进度 [任务编号]：查看当前任务进度\n• 停止 <任务编号>：停止指定任务\n• 直接发送 115/夸克/UC/光鸭/天翼/123 分享链（可附带提取码）\n• 直接发送 magnet: 磁力链接（仅支持 115/光鸭/123 离线至落地区）",
			ReplyButton{Text: "查看进度", Data: "进度"},
			ReplyButton{Text: "帮助", Data: "帮助"},
		), nil
	}

	if intent.Kind == IntentMagnetTransfer && !SupportsMagnetDrive(intent.Provider) {
		return reply(fmt.Sprintf("网盘 %s 不支持磁力离线，仅支持 115（pan115）、光鸭（guangya）与 123（pan123）。", driveLabel(intent.Provider))), nil
	}

	// 演练模式硬拦截所有写操作与外部入队/直转。
	if rehearsal && intent.Kind != IntentProgress {
		return ReplyMessage{
			Text:             "演练模式已启用，已拦截本次外呼与直转写入操作。",
			RehearsalBlocked: true,
			Action:           intent.Kind,
		}, ErrRehearsalBlocked
	}
	if handler == nil {
		return reply("机器人业务处理器尚未挂载，请稍后重试。"), nil
	}

	var (
		res string
		err error
	)
	switch intent.Kind {
	case IntentSearch:
		if intent.Query == "" {
			return reply("请补充要搜索的片名，例如：搜片 流浪地球"), nil
		}
		res, err = handler.SearchAndEnqueue(ctx, cfg.AccountID, intent.Query)
	case IntentProgress:
		res, err = handler.QueryProgress(ctx, cfg.AccountID, intent.TaskID)
	case IntentStop:
		res, err = handler.StopTask(ctx, cfg.AccountID, intent.TaskID)
	case IntentShareTransfer:
		res, err = handler.TransferShare(ctx, cfg.AccountID, intent.Provider, intent.URL, intent.ShareCode, intent.LandingDir)
	case IntentMagnetTransfer:
		res, err = handler.TransferMagnet(ctx, cfg.AccountID, intent.Provider, intent.URL, intent.LandingDir)
	}
	if err != nil {
		safeErr := RedactText(err.Error(), secrets...)
		return reply("操作失败：" + safeErr), errors.New(safeErr)
	}
	return reply(res), nil
}

// SupportsMagnetDrive 判断网盘是否支持磁力离线。
func SupportsMagnetDrive(provider string) bool {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "pan115", "guangya", "pan123":
		return true
	default:
		return false
	}
}

func driveLabel(provider string) string {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "pan115":
		return "115"
	case "quark":
		return "夸克"
	case "uc":
		return "UC"
	case "guangya":
		return "光鸭"
	case "tianyi":
		return "天翼"
	case "pan123":
		return "123"
	default:
		return provider
	}
}

var (
	httpURLRe = regexp.MustCompile(`https?://[^\s<>'"，。；、]+`)
	magnetRe  = regexp.MustCompile(`(?i)magnet:\?xt=urn:btih:[a-zA-Z0-9]+[^\s<>'"]*`)
	taskIDRe  = regexp.MustCompile(`([a-zA-Z0-9_-]{2,40})`)
)

// DetectShareLink 自动识别六盘分享链并复用 acquisition.ExtractShareCode 提取提取码。
func DetectShareLink(text string) (provider, shareURL, shareCode string, ok bool) {
	u := httpURLRe.FindString(text)
	if u == "" {
		return "", "", "", false
	}
	lower := strings.ToLower(u)
	switch {
	case strings.Contains(lower, "115.com/s/") || strings.Contains(lower, "115cdn.com/s/") || strings.Contains(lower, "anxia.com/s/"):
		provider = "pan115"
	case strings.Contains(lower, "pan.quark.cn/s/"):
		provider = "quark"
	case strings.Contains(lower, "drive.uc.cn/s/"):
		provider = "uc"
	case strings.Contains(lower, "guangya.cn/") || strings.Contains(lower, "guangyapan.com/") || strings.Contains(lower, "pan.guangya"):
		provider = "guangya"
	case strings.Contains(lower, "cloud.189.cn/"):
		provider = "tianyi"
	case strings.Contains(lower, "123pan.com/s/") || strings.Contains(lower, "123684.com/s/") || strings.Contains(lower, "123865.com/s/") || strings.Contains(lower, "123912.com/s/") || strings.Contains(lower, "123pan.cn/s/"):
		provider = "pan123"
	default:
		return "", "", "", false
	}
	shareCode = acquisition.ExtractShareCode(text)
	return provider, u, shareCode, true
}

// DetectMagnetLink 提取文本中的 magnet 磁力链接。
func DetectMagnetLink(text string) (string, bool) {
	m := magnetRe.FindString(text)
	if m == "" {
		return "", false
	}
	return m, true
}

func detectMagnetProviderHint(text, defaultDrive string) string {
	lower := strings.ToLower(text)
	switch {
	case strings.Contains(lower, "光鸭") || strings.Contains(lower, "guangya"):
		return "guangya"
	case strings.Contains(lower, "123") || strings.Contains(lower, "pan123"):
		return "pan123"
	case strings.Contains(lower, "115") || strings.Contains(lower, "pan115"):
		return "pan115"
	case strings.Contains(lower, "夸克") || strings.Contains(lower, "quark"):
		return "quark"
	case strings.Contains(lower, "uc"):
		return "uc"
	case strings.Contains(lower, "天翼") || strings.Contains(lower, "tianyi"):
		return "tianyi"
	default:
		if strings.TrimSpace(defaultDrive) == "" {
			return "pan115"
		}
		return strings.ToLower(strings.TrimSpace(defaultDrive))
	}
}

// ParseIntent 解析命令与自然语言意图。
func ParseIntent(text, defaultMagnetDrive, landingDir string) ParsedIntent {
	s := strings.TrimSpace(text)
	if s == "" {
		return ParsedIntent{Kind: IntentUnknown}
	}
	if provider, u, code, ok := DetectShareLink(s); ok {
		return ParsedIntent{
			Kind:       IntentShareTransfer,
			Provider:   provider,
			URL:        u,
			ShareCode:  code,
			LandingDir: landingDir,
		}
	}
	if mag, ok := DetectMagnetLink(s); ok {
		return ParsedIntent{
			Kind:       IntentMagnetTransfer,
			Provider:   detectMagnetProviderHint(s, defaultMagnetDrive),
			URL:        mag,
			LandingDir: landingDir,
		}
	}

	lower := strings.ToLower(s)
	if lower == "/help" || lower == "help" || lower == "帮助" || lower == "指令" {
		return ParsedIntent{Kind: IntentHelp}
	}

	for _, prefix := range []string{"/progress", "/status", "进度", "查进度", "查看进度", "查一下进度", "状态"} {
		if strings.HasPrefix(lower, prefix) {
			rest := strings.TrimSpace(s[len(prefix):])
			return ParsedIntent{Kind: IntentProgress, TaskID: extractTaskID(rest)}
		}
	}
	for _, prefix := range []string{"/stop", "/cancel", "停止任务", "停止", "取消任务", "取消"} {
		if strings.HasPrefix(lower, prefix) {
			rest := strings.TrimSpace(s[len(prefix):])
			return ParsedIntent{Kind: IntentStop, TaskID: extractTaskID(rest)}
		}
	}
	for _, prefix := range []string{"/search", "/find", "搜片", "搜索", "帮我搜一下", "帮我搜", "找片", "搜一下"} {
		if strings.HasPrefix(lower, prefix) {
			rest := strings.TrimLeft(strings.TrimSpace(s[len(prefix):]), ":： ")
			return ParsedIntent{Kind: IntentSearch, Query: strings.TrimSpace(rest)}
		}
	}
	return ParsedIntent{Kind: IntentSearch, Query: s}
}

func extractTaskID(rest string) string {
	rest = strings.TrimLeft(strings.TrimSpace(rest), ":：# ")
	if rest == "" {
		return ""
	}
	m := taskIDRe.FindString(rest)
	return m
}

// FormatCompletionNotice 格式化主动完成推送通知，并对敏感凭证脱敏。
func FormatCompletionNotice(n TaskCompletionNotice, secrets ...string) string {
	status := "已完成"
	if !n.Success {
		status = "失败"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "【巡影通知 · %s】", status)
	if strings.TrimSpace(n.Title) != "" {
		fmt.Fprintf(&b, "\n片名：%s", strings.TrimSpace(n.Title))
	}
	if strings.TrimSpace(n.Action) != "" {
		fmt.Fprintf(&b, "\n动作：%s", strings.TrimSpace(n.Action))
	}
	if strings.TrimSpace(n.Provider) != "" {
		fmt.Fprintf(&b, "\n网盘：%s", driveLabel(n.Provider))
	}
	if strings.TrimSpace(n.TargetDir) != "" {
		fmt.Fprintf(&b, "\n目录：%s", strings.TrimSpace(n.TargetDir))
	}
	if strings.TrimSpace(n.Summary) != "" {
		fmt.Fprintf(&b, "\n结果：%s", strings.TrimSpace(n.Summary))
	}
	if strings.TrimSpace(n.Detail) != "" {
		fmt.Fprintf(&b, "\n说明：%s", strings.TrimSpace(n.Detail))
	}
	return RedactText(b.String(), secrets...)
}

// MaskSecret 对单个密钥/令牌做安全掩码处理。
func MaskSecret(s string) string {
	v := strings.TrimSpace(s)
	if v == "" {
		return ""
	}
	if len(v) <= 6 {
		return "***"
	}
	return v[:2] + "***" + v[len(v)-2:]
}

var (
	botTokenPathRe = regexp.MustCompile(`(?i)(/bot)[0-9]{5,}:[A-Za-z0-9_-]+`)
	bearerTokenRe  = regexp.MustCompile(`(?i)(bearer\s+)[A-Za-z0-9._~+/-]+=*`)
	kvSecretRe     = regexp.MustCompile(`(?i)((?:bot_?token|app_?secret|encrypt_?key|verification_?token|ilink_?bot_?token|tenant_?access_?token|access_?token|token|secret)\s*[:=]\s*["']?)[^\s"',;}]+`)
)

// RedactText 清洗文本中出现的所有显式密钥与常见令牌模式。
func RedactText(text string, secrets ...string) string {
	out := text
	for _, sec := range secrets {
		s := strings.TrimSpace(sec)
		if s != "" && len(s) >= 4 {
			out = strings.ReplaceAll(out, s, "***")
		}
	}
	out = botTokenPathRe.ReplaceAllString(out, "${1}***")
	out = bearerTokenRe.ReplaceAllString(out, "${1}***")
	out = kvSecretRe.ReplaceAllString(out, "${1}***")
	return out
}
