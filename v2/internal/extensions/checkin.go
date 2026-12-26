package extensions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// CheckinChannelID 表示签到渠道标识。
type CheckinChannelID string

const (
	ChannelHDHive  CheckinChannelID = "hdhive"
	ChannelJuYing  CheckinChannelID = "juying"
	ChannelQuark   CheckinChannelID = "quark"
	ChannelHDHaven CheckinChannelID = "hdhaven"
	ChannelDian115 CheckinChannelID = "dian115"
	ChannelWoniu   CheckinChannelID = "woniu"
	ChannelPan115  CheckinChannelID = "pan115"
)

// AllCheckinChannels 固定按界面展示顺序列出全部签到渠道。
var AllCheckinChannels = []CheckinChannelID{
	ChannelHDHive,
	ChannelJuYing,
	ChannelQuark,
	ChannelHDHaven,
	ChannelDian115,
	ChannelWoniu,
	ChannelPan115,
}

// CheckinStatus 表示单条签到记录状态。
type CheckinStatus string

const (
	CheckinStatusRunning          CheckinStatus = "running"
	CheckinStatusSuccess          CheckinStatus = "success"
	CheckinStatusAlreadyCheckedIn CheckinStatus = "already_checked_in"
	CheckinStatusFailed           CheckinStatus = "failed"
	CheckinStatusSkipped          CheckinStatus = "skipped"
	CheckinStatusManualConfirmed  CheckinStatus = "manual_confirmed"
)

// CheckinAutomationPolicy 表示渠道自动化风控策略。
type CheckinAutomationPolicy string

const (
	CheckinPolicySafeAuto       CheckinAutomationPolicy = "safe_auto"
	CheckinPolicyPausedHighRisk CheckinAutomationPolicy = "paused_high_risk"
)

const (
	// DefaultCheckinTimeZone 默认签到时区。
	DefaultCheckinTimeZone = "Asia/Shanghai"
	// Pan115CheckinOfficialURL 115 官方手动签到外链。
	Pan115CheckinOfficialURL = "https://115.com/"
	// Pan115CheckinRiskReason 115 枫叶签到熔断原因说明。
	Pan115CheckinRiskReason = "115 枫叶签到因客户端动态签名校验与 405/掉 Cookie 强风控已暂停自动调用，为保护主网盘免遭冻结，请使用下方手动官网外链或等待后续安全方案"
	// CheckinErrorMaxLength 签到错误信息脱敏后最大长度（字符数）。
	CheckinErrorMaxLength = 300

	defaultQuarkDriveBaseURL = "https://drive-m.quark.cn"
	quarkGrowthInfoPath      = "/1/clouddrive/capacity/growth/info"
	quarkGrowthSignPath      = "/1/clouddrive/capacity/growth/sign"
	quarkBrowserUserAgent    = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
	checkinRequestTimeout    = 15 * time.Second
	maxCheckinResponseBytes  = 2 * 1024 * 1024
)

var (
	// ErrPan115RiskBlocked 115 签到零外呼硬红线拦截错误。
	ErrPan115RiskBlocked = errors.New(Pan115CheckinRiskReason)
	// ErrCheckinRehearsalBlocked 演练模式禁用外呼签到错误。
	ErrCheckinRehearsalBlocked = errors.New("演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用外网签到请求")

	reAlreadyCheckedIn = regexp.MustCompile(`(?i)今日已签到|已签到|重复签到|already[\s_-]*(?:checked|signed|checkin)|checked[\s_-]*in`)
	reQuarkAuthExpired = regexp.MustCompile(`(?i)失效|过期|未登录|登录|身份|鉴权|invalid|expired|unauthoriz|forbidden|sign|kps`)
	reCheckinForbidden = regexp.MustCompile(`[\s\x00-\x1f\x7f]`)
	reValidQuarkFR     = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,32}$`)
	reBearerSecret     = regexp.MustCompile(`(?i)(Bearer\s+)[A-Za-z0-9._~+/=-]+`)
	reKVSecret         = regexp.MustCompile(`(?i)((?:^|[?&;\s"'])(?:kps|vcode|password|passwd|pwd|access_token|refresh_token|api_key|apikey|token|secret|cookie|sign)\s*[=:]\s*)([^&#\s"',;)}\]]+)`)
)

// CheckinChannelDescriptor 描述单个签到渠道的静态信息与策略。
type CheckinChannelDescriptor struct {
	ID                CheckinChannelID        `json:"id"`
	Label             string                  `json:"label"`
	Description       string                  `json:"description"`
	AutomationPolicy  CheckinAutomationPolicy `json:"automationPolicy"`
	RiskNotice        string                  `json:"riskNotice,omitempty"`
	ManualExternalURL string                  `json:"manualExternalUrl,omitempty"`
}

// CheckinChannelDescriptors 提供全部渠道的静态说明。
var CheckinChannelDescriptors = map[CheckinChannelID]CheckinChannelDescriptor{
	ChannelHDHive: {
		ID:               ChannelHDHive,
		Label:            "HDHive 影巢",
		Description:      "通过 OpenAPI 自动完成每日签到获取积分奖励",
		AutomationPolicy: CheckinPolicySafeAuto,
	},
	ChannelJuYing: {
		ID:               ChannelJuYing,
		Label:            "聚影 JuYing",
		Description:      "自动执行每日签到，并可选尝试幸运奖池抽取额外积分",
		AutomationPolicy: CheckinPolicySafeAuto,
	},
	ChannelQuark: {
		ID:               ChannelQuark,
		Label:            "夸克网盘空间",
		Description:      "使用独立的抓包成长参数每日领取空间容量奖励，不触碰主网盘 Cookie",
		AutomationPolicy: CheckinPolicySafeAuto,
	},
	ChannelHDHaven: {
		ID:               ChannelHDHaven,
		Label:            "HDHaven",
		Description:      "通过外部云端人机验证登录后自动完成每日签到获取积分",
		AutomationPolicy: CheckinPolicySafeAuto,
	},
	ChannelDian115: {
		ID:               ChannelDian115,
		Label:            "Dian115",
		Description:      "使用原生 P-256 签名与外部人机验证登录后自动完成每日签到",
		AutomationPolicy: CheckinPolicySafeAuto,
	},
	ChannelWoniu: {
		ID:               ChannelWoniu,
		Label:            "蜗牛（Woniu）",
		Description:      "复用蜗牛登录会话自动完成每日签到获取积分",
		AutomationPolicy: CheckinPolicySafeAuto,
	},
	ChannelPan115: {
		ID:                ChannelPan115,
		Label:             "115 网盘枫叶",
		Description:       "受 115 客户端动态签名与强风控保护，仅支持外链手动签到与本地打卡标记",
		AutomationPolicy:  CheckinPolicyPausedHighRisk,
		RiskNotice:        Pan115CheckinRiskReason,
		ManualExternalURL: Pan115CheckinOfficialURL,
	},
}

// CheckinLogRecord 表示单账号单渠道单日的签到记录。
type CheckinLogRecord struct {
	ID                  string           `json:"id"`
	AccountID           string           `json:"accountId"`
	Channel             CheckinChannelID `json:"channel"`
	CheckinDate         string           `json:"checkinDate"`
	Status              CheckinStatus    `json:"status"`
	TriggerSource       string           `json:"triggerSource"`
	RewardSummary       string           `json:"rewardSummary"`
	ErrorMessage        string           `json:"errorMessage,omitempty"`
	ManualExternalURL   string           `json:"manualExternalUrl,omitempty"`
	BlockedByRiskPolicy bool             `json:"blockedByRiskPolicy,omitempty"`
	AttemptCount        int              `json:"attemptCount"`
	Details             map[string]any   `json:"details,omitempty"`
	StartedAt           string           `json:"startedAt"`
	FinishedAt          string           `json:"finishedAt,omitempty"`
	UpdatedAt           string           `json:"updatedAt"`
}

// CheckinChannelMeta 表示日历视图中单个渠道的元数据与当日状态。
type CheckinChannelMeta struct {
	ID                CheckinChannelID        `json:"id"`
	Label             string                  `json:"label"`
	Description       string                  `json:"description"`
	AutomationPolicy  CheckinAutomationPolicy `json:"automationPolicy"`
	Enabled           bool                    `json:"enabled"`
	Configured        bool                    `json:"configured"`
	TodayStatus       CheckinStatus           `json:"todayStatus,omitempty"`
	RiskNotice        string                  `json:"riskNotice,omitempty"`
	ManualExternalURL string                  `json:"manualExternalUrl,omitempty"`
}

// CheckinCalendarDay 表示日历视图中的单日全部渠道记录。
type CheckinCalendarDay struct {
	Date    string                                `json:"date"`
	Entries map[CheckinChannelID]*CheckinLogRecord `json:"entries"`
}

// CheckinCalendarSummary 汇总当日完成数、启用渠道数与各渠道连续签到天数。
type CheckinCalendarSummary struct {
	TotalSuccessToday   int                      `json:"totalSuccessToday"`
	EnabledCount        int                      `json:"enabledCount"`
	StreakDaysByChannel map[CheckinChannelID]int `json:"streakDaysByChannel"`
}

// CheckinCalendarView 表示签到中心 14 天打卡日历视图。
type CheckinCalendarView struct {
	Days      int                    `json:"days"`
	TimeZone  string                 `json:"timeZone"`
	TodayDate string                 `json:"todayDate"`
	Channels  []CheckinChannelMeta   `json:"channels"`
	Dates     []CheckinCalendarDay   `json:"dates"`
	Summary   CheckinCalendarSummary `json:"summary"`
}

// HDHiveCheckinConfig 描述 HDHive 签到所需配置。
type HDHiveCheckinConfig struct {
	Enabled     bool
	BaseURL     string
	AccessToken string
	APIKey      string
}

// JuYingCheckinConfig 描述聚影签到所需配置。
type JuYingCheckinConfig struct {
	Enabled      bool
	BaseURL      string
	Username     string
	Password     string
	IncludeLucky bool
}

// QuarkCheckinParams 描述夸克成长空间签到抓包参数。
type QuarkCheckinParams struct {
	KPS   string `json:"kps"`
	Sign  string `json:"sign"`
	VCode string `json:"vcode"`
	FR    string `json:"fr,omitempty"`
}

// QuarkCheckinConfig 描述夸克签到所需配置。
type QuarkCheckinConfig struct {
	Enabled bool
	BaseURL string // 仅测试覆盖用，留空默认使用 drive-m.quark.cn
	Params  QuarkCheckinParams
}

// CheckinServiceConfig 汇总签到服务配置与依赖。
type CheckinServiceConfig struct {
	TimeZone      string
	RehearsalMode bool
	HTTPClient    *http.Client
	Now           func() time.Time

	HDHive *HDHiveCheckinConfig
	JuYing *JuYingCheckinConfig
	Quark  *QuarkCheckinConfig

	EnabledChannels map[CheckinChannelID]bool
}

// CheckinService 提供自动签到执行、115 手动打卡与 14 天打卡日历生成能力。
type CheckinService struct {
	cfg CheckinServiceConfig

	mu      sync.Mutex
	records map[string]map[string]map[CheckinChannelID]CheckinLogRecord // accountID -> date -> channel
	seq     int64
}

// NewCheckinService 创建签到服务实例。
func NewCheckinService(cfg CheckinServiceConfig) *CheckinService {
	if strings.TrimSpace(cfg.TimeZone) == "" {
		cfg.TimeZone = DefaultCheckinTimeZone
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &CheckinService{
		cfg:     cfg,
		records: make(map[string]map[string]map[CheckinChannelID]CheckinLogRecord),
	}
}

func (s *CheckinService) isRehearsal() bool {
	return s.cfg.RehearsalMode || os.Getenv("MEDIA_TRACK_REHEARSAL") == "1"
}

func (s *CheckinService) loadLocation() *time.Location {
	loc, err := time.LoadLocation(strings.TrimSpace(s.cfg.TimeZone))
	if err != nil {
		if fallback, ferr := time.LoadLocation(DefaultCheckinTimeZone); ferr == nil {
			return fallback
		}
		return time.FixedZone("CST", 8*3600)
	}
	return loc
}

func (s *CheckinService) todayDate(now time.Time) string {
	return now.In(s.loadLocation()).Format("2006-01-02")
}

func (s *CheckinService) nextID(accountID string, channel CheckinChannelID, date string) string {
	s.seq++
	return fmt.Sprintf("chk_%s_%s_%s_%d", accountID, channel, date, s.seq)
}

func (s *CheckinService) httpClient(withCookieJar bool) *http.Client {
	base := s.cfg.HTTPClient
	var transport http.RoundTripper
	timeout := checkinRequestTimeout
	if base != nil {
		transport = base.Transport
		if base.Timeout > 0 {
			timeout = base.Timeout
		}
	}
	client := &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			// 禁止跟随重定向，防止携带 Authorization / Token / 参数跳转到不可信地址。
			return http.ErrUseLastResponse
		},
	}
	if withCookieJar {
		if jar, err := cookiejar.New(nil); err == nil {
			client.Jar = jar
		}
	}
	return client
}

func (s *CheckinService) saveRecord(rec CheckinLogRecord) CheckinLogRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	byDate, ok := s.records[rec.AccountID]
	if !ok {
		byDate = make(map[string]map[CheckinChannelID]CheckinLogRecord)
		s.records[rec.AccountID] = byDate
	}
	byCh, ok := byDate[rec.CheckinDate]
	if !ok {
		byCh = make(map[CheckinChannelID]CheckinLogRecord)
		byDate[rec.CheckinDate] = byCh
	}
	if existing, exists := byCh[rec.Channel]; exists {
		rec.AttemptCount = existing.AttemptCount + 1
		if rec.ID == "" {
			rec.ID = existing.ID
		}
	} else {
		rec.AttemptCount = 1
		if rec.ID == "" {
			rec.ID = s.nextID(rec.AccountID, rec.Channel, rec.CheckinDate)
		}
	}
	byCh[rec.Channel] = rec
	return rec
}

// SeedRecord 注入历史或外部加载的签到记录（供持久化恢复或测试使用）。
func (s *CheckinService) SeedRecord(rec CheckinLogRecord) {
	s.mu.Lock()
	defer s.mu.Unlock()
	byDate, ok := s.records[rec.AccountID]
	if !ok {
		byDate = make(map[string]map[CheckinChannelID]CheckinLogRecord)
		s.records[rec.AccountID] = byDate
	}
	byCh, ok := byDate[rec.CheckinDate]
	if !ok {
		byCh = make(map[CheckinChannelID]CheckinLogRecord)
		byDate[rec.CheckinDate] = byCh
	}
	byCh[rec.Channel] = rec
}

// IsCheckinSuccessStatus 判断状态是否计入成功打卡与连签统计。
func IsCheckinSuccessStatus(status CheckinStatus) bool {
	return status == CheckinStatusSuccess ||
		status == CheckinStatusAlreadyCheckedIn ||
		status == CheckinStatusManualConfirmed
}

// RunCheckin 执行指定渠道签到。
// 硬红线：pan115 任何情况下严禁发起 HTTP 请求；演练模式严禁发起任何外网签到请求。
func (s *CheckinService) RunCheckin(ctx context.Context, accountID string, channel CheckinChannelID) (CheckinLogRecord, error) {
	acc := strings.TrimSpace(accountID)
	if acc == "" {
		acc = "acct_default"
	}
	now := s.cfg.Now()
	nowISO := now.UTC().Format(time.RFC3339)
	dateKey := s.todayDate(now)

	// 115 零外呼硬红线：无论任何配置、客户端或触发源，直接返回熔断结果，绝不构造 HTTP 请求。
	if channel == ChannelPan115 {
		rec := CheckinLogRecord{
			AccountID:           acc,
			Channel:             ChannelPan115,
			CheckinDate:         dateKey,
			Status:              CheckinStatusSkipped,
			TriggerSource:       "manual",
			RewardSummary:       "",
			ErrorMessage:        Pan115CheckinRiskReason,
			ManualExternalURL:   Pan115CheckinOfficialURL,
			BlockedByRiskPolicy: true,
			Details: map[string]any{
				"channel":             string(ChannelPan115),
				"automationPolicy":    string(CheckinPolicyPausedHighRisk),
				"blockedByRiskPolicy": true,
				"manualExternalUrl":   Pan115CheckinOfficialURL,
			},
			StartedAt:  nowISO,
			FinishedAt: nowISO,
			UpdatedAt:  nowISO,
		}
		return s.saveRecord(rec), ErrPan115RiskBlocked
	}

	// 演练模式总拦截：禁用全部外网签到请求。
	if s.isRehearsal() {
		rec := CheckinLogRecord{
			AccountID:     acc,
			Channel:       channel,
			CheckinDate:   dateKey,
			Status:        CheckinStatusSkipped,
			TriggerSource: "manual",
			ErrorMessage:  ErrCheckinRehearsalBlocked.Error(),
			Details: map[string]any{
				"channel":          string(channel),
				"rehearsalBlocked": true,
			},
			StartedAt:  nowISO,
			FinishedAt: nowISO,
			UpdatedAt:  nowISO,
		}
		return s.saveRecord(rec), ErrCheckinRehearsalBlocked
	}

	var outcome checkinOutcome
	switch channel {
	case ChannelHDHive:
		outcome = s.runHDHive(ctx)
	case ChannelJuYing:
		outcome = s.runJuYing(ctx)
	case ChannelQuark:
		outcome = s.runQuark(ctx)
	default:
		outcome = checkinOutcome{
			status:       CheckinStatusSkipped,
			errorMessage: fmt.Sprintf("渠道 %s 尚未配置自动执行器，已跳过", channel),
			details:      map[string]any{"channel": string(channel)},
		}
	}

	finishedISO := s.cfg.Now().UTC().Format(time.RFC3339)
	rec := CheckinLogRecord{
		AccountID:     acc,
		Channel:       channel,
		CheckinDate:   dateKey,
		Status:        outcome.status,
		TriggerSource: "manual",
		RewardSummary: outcome.rewardSummary,
		ErrorMessage:  outcome.errorMessage,
		Details:       outcome.details,
		StartedAt:     nowISO,
		FinishedAt:    finishedISO,
		UpdatedAt:     finishedISO,
	}
	saved := s.saveRecord(rec)
	return saved, nil
}

// ConfirmManual115 记录 115 手动官网签到后的本地打卡确认（零外呼），并返回官方签到链接。
func (s *CheckinService) ConfirmManual115(accountID string, rewardSummary string) CheckinLogRecord {
	acc := strings.TrimSpace(accountID)
	if acc == "" {
		acc = "acct_default"
	}
	now := s.cfg.Now()
	nowISO := now.UTC().Format(time.RFC3339)
	dateKey := s.todayDate(now)
	summary := strings.TrimSpace(rewardSummary)
	if summary == "" {
		summary = "已手动确认 115 官网签到"
	}
	rec := CheckinLogRecord{
		AccountID:         acc,
		Channel:           ChannelPan115,
		CheckinDate:       dateKey,
		Status:            CheckinStatusManualConfirmed,
		TriggerSource:     "manual",
		RewardSummary:     summary,
		ManualExternalURL: Pan115CheckinOfficialURL,
		Details: map[string]any{
			"automationPolicy":  string(CheckinPolicyPausedHighRisk),
			"manualExternalUrl": Pan115CheckinOfficialURL,
			"manualConfirmed":   true,
		},
		StartedAt:  nowISO,
		FinishedAt: nowISO,
		UpdatedAt:  nowISO,
	}
	return s.saveRecord(rec)
}

func (s *CheckinService) isChannelConfigured(ch CheckinChannelID) bool {
	switch ch {
	case ChannelHDHive:
		return s.cfg.HDHive != nil && strings.TrimSpace(s.cfg.HDHive.BaseURL) != "" && strings.TrimSpace(s.cfg.HDHive.AccessToken) != ""
	case ChannelJuYing:
		return s.cfg.JuYing != nil && strings.TrimSpace(s.cfg.JuYing.BaseURL) != "" && strings.TrimSpace(s.cfg.JuYing.Username) != "" && s.cfg.JuYing.Password != ""
	case ChannelQuark:
		return s.cfg.Quark != nil && s.cfg.Quark.Params.KPS != "" && s.cfg.Quark.Params.Sign != "" && s.cfg.Quark.Params.VCode != ""
	default:
		return false
	}
}

func (s *CheckinService) isChannelEnabled(ch CheckinChannelID) bool {
	// 115 枫叶签到严禁启用自动签到。
	if ch == ChannelPan115 {
		return false
	}
	if s.cfg.EnabledChannels != nil {
		if v, ok := s.cfg.EnabledChannels[ch]; ok {
			return v
		}
	}
	switch ch {
	case ChannelHDHive:
		return s.cfg.HDHive != nil && s.cfg.HDHive.Enabled
	case ChannelJuYing:
		return s.cfg.JuYing != nil && s.cfg.JuYing.Enabled
	case ChannelQuark:
		return s.cfg.Quark != nil && s.cfg.Quark.Enabled
	default:
		return false
	}
}

// BuildCalendar 生成包含最近 days 天（默认 14 天，范围 1..31）的签到打卡日历与统计汇总。
func (s *CheckinService) BuildCalendar(accountID string, days int) CheckinCalendarView {
	acc := strings.TrimSpace(accountID)
	if acc == "" {
		acc = "acct_default"
	}
	if days <= 0 {
		days = 14
	}
	if days > 31 {
		days = 31
	}
	now := s.cfg.Now()
	loc := s.loadLocation()
	today := now.In(loc)
	todayKey := today.Format("2006-01-02")

	s.mu.Lock()
	accountMap := s.records[acc]
	snapshot := make(map[string]map[CheckinChannelID]CheckinLogRecord, len(accountMap))
	for d, chMap := range accountMap {
		copied := make(map[CheckinChannelID]CheckinLogRecord, len(chMap))
		for ch, rec := range chMap {
			copied[ch] = rec
		}
		snapshot[d] = copied
	}
	s.mu.Unlock()

	dates := make([]CheckinCalendarDay, 0, days)
	for i := days - 1; i >= 0; i-- {
		dateKey := today.AddDate(0, 0, -i).Format("2006-01-02")
		entries := make(map[CheckinChannelID]*CheckinLogRecord, len(AllCheckinChannels))
		dayRecs := snapshot[dateKey]
		for _, ch := range AllCheckinChannels {
			if rec, ok := dayRecs[ch]; ok {
				cp := rec
				entries[ch] = &cp
			} else {
				entries[ch] = nil
			}
		}
		dates = append(dates, CheckinCalendarDay{
			Date:    dateKey,
			Entries: entries,
		})
	}

	channels := make([]CheckinChannelMeta, 0, len(AllCheckinChannels))
	enabledCount := 0
	totalSuccessToday := 0
	streaks := make(map[CheckinChannelID]int, len(AllCheckinChannels))

	for _, ch := range AllCheckinChannels {
		desc := CheckinChannelDescriptors[ch]
		enabled := s.isChannelEnabled(ch)
		if enabled {
			enabledCount++
		}
		var todayStatus CheckinStatus
		if rec, ok := snapshot[todayKey][ch]; ok {
			todayStatus = rec.Status
			if IsCheckinSuccessStatus(rec.Status) {
				totalSuccessToday++
			}
		}

		// 连签天数：当日未达成功终态时以昨日作为锚点向前累计。
		cursor := today
		if !IsCheckinSuccessStatus(todayStatus) {
			cursor = today.AddDate(0, 0, -1)
		}
		streak := 0
		for step := 0; step < 3660; step++ {
			ck := cursor.Format("2006-01-02")
			rec, ok := snapshot[ck][ch]
			if !ok || !IsCheckinSuccessStatus(rec.Status) {
				break
			}
			streak++
			cursor = cursor.AddDate(0, 0, -1)
		}
		streaks[ch] = streak

		channels = append(channels, CheckinChannelMeta{
			ID:                ch,
			Label:             desc.Label,
			Description:       desc.Description,
			AutomationPolicy:  desc.AutomationPolicy,
			Enabled:           enabled,
			Configured:        s.isChannelConfigured(ch),
			TodayStatus:       todayStatus,
			RiskNotice:        desc.RiskNotice,
			ManualExternalURL: desc.ManualExternalURL,
		})
	}

	return CheckinCalendarView{
		Days:      days,
		TimeZone:  s.cfg.TimeZone,
		TodayDate: todayKey,
		Channels:  channels,
		Dates:     dates,
		Summary: CheckinCalendarSummary{
			TotalSuccessToday:   totalSuccessToday,
			EnabledCount:        enabledCount,
			StreakDaysByChannel: streaks,
		},
	}
}

type checkinOutcome struct {
	status        CheckinStatus
	rewardSummary string
	errorMessage  string
	details       map[string]any
}

func (s *CheckinService) runHDHive(ctx context.Context) checkinOutcome {
	cfg := s.cfg.HDHive
	if cfg == nil || !cfg.Enabled {
		return checkinOutcome{
			status:       CheckinStatusSkipped,
			errorMessage: "HDHive 签到未启用，跳过签到",
			details:      map[string]any{"reason": "not_enabled"},
		}
	}
	baseURL := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	token := strings.TrimSpace(cfg.AccessToken)
	apiKey := strings.TrimSpace(cfg.APIKey)
	if baseURL == "" || token == "" {
		return checkinOutcome{
			status:       CheckinStatusSkipped,
			errorMessage: "HDHive 未配置完整地址或访问令牌，跳过签到",
			details:      map[string]any{"reason": "not_configured"},
		}
	}
	secrets := []string{token, apiKey}

	endpoint := baseURL + "/api/open/checkin"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader([]byte("{}")))
	if err != nil {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError("HDHive 签到请求构建失败："+err.Error(), CheckinErrorMaxLength, secrets...),
			details:      map[string]any{"phase": "config"},
		}
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "mediary-scout/2.0")
	if apiKey != "" {
		req.Header.Set("X-API-Key", apiKey)
	}

	resp, err := s.httpClient(false).Do(req)
	if err != nil {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError("HDHive 签到请求异常："+err.Error(), CheckinErrorMaxLength, secrets...),
			details:      map[string]any{"phase": "network"},
		}
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: fmt.Sprintf("HDHive 签到拒绝重定向响应（HTTP %d），防止凭证泄露", resp.StatusCode),
			details:      map[string]any{"httpStatus": resp.StatusCode},
		}
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxCheckinResponseBytes))
	if err != nil {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError("读取 HDHive 签到响应失败："+err.Error(), CheckinErrorMaxLength, secrets...),
			details:      map[string]any{"httpStatus": resp.StatusCode},
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		detail := extractResponseErrorMessage(body, secrets...)
		msg := fmt.Sprintf("HDHive 签到失败（HTTP %d）", resp.StatusCode)
		if detail != "" {
			msg += "：" + detail
		}
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError(msg, CheckinErrorMaxLength, secrets...),
			details:      map[string]any{"httpStatus": resp.StatusCode},
		}
	}

	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError("HDHive 签到返回非 JSON 响应："+err.Error(), CheckinErrorMaxLength, secrets...),
			details:      map[string]any{"httpStatus": resp.StatusCode, "phase": "json"},
		}
	}
	return parseHDHivePayload(payload, secrets...)
}

func parseHDHivePayload(payload map[string]any, secrets ...string) checkinOutcome {
	nested := asStringMap(payload["data"])
	rawMsg := firstNonEmpty(
		asTrimmedString(payload["message"]),
		asTrimmedString(payload["msg"]),
		asTrimmedString(payload["error"]),
		asTrimmedString(nested["message"]),
		asTrimmedString(nested["msg"]),
	)
	codeFailed := false
	if c, ok := payload["code"]; ok && c != nil {
		cs := strings.TrimSpace(fmt.Sprint(c))
		if cs != "" && cs != "0" && cs != "200" {
			codeFailed = true
		}
	}
	statusFailed := false
	if sf, ok := parseNumber(payload["status"]); ok && sf >= 400 {
		statusFailed = true
	}
	envelopeFailed := payload["ok"] == false || payload["success"] == false || codeFailed || statusFailed

	explicitAlready := payload["already_checked_in"] == true ||
		payload["alreadyCheckedIn"] == true ||
		nested["already_checked_in"] == true ||
		nested["alreadyCheckedIn"] == true ||
		reAlreadyCheckedIn.MatchString(rawMsg)

	if envelopeFailed {
		if explicitAlready {
			return checkinOutcome{
				status:        CheckinStatusAlreadyCheckedIn,
				rewardSummary: "今日已签到",
				details:       map[string]any{"alreadyCheckedIn": true},
			}
		}
		if rawMsg == "" {
			rawMsg = "HDHive 签到接口返回失败"
		}
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError(rawMsg, CheckinErrorMaxLength, secrets...),
			details:      map[string]any{"phase": "envelope"},
		}
	}

	points, hasPoints := firstNumber(
		nested["points"], nested["credits"], nested["added_points"], nested["reward"],
		payload["points"], payload["credits"], payload["added_points"], payload["reward"],
	)
	rewardStr := ""
	if hasPoints && points > 0 {
		rewardStr = fmt.Sprintf("+%s 积分", formatCompactNumber(points))
	} else {
		rewardStr = firstNonEmpty(asTrimmedString(nested["reward"]), asTrimmedString(payload["reward"]))
	}
	streak, hasStreak := firstNumber(
		nested["streak"], nested["continuous_days"], nested["continuousDays"],
		payload["streak"], payload["continuous_days"],
	)

	status := CheckinStatusSuccess
	if explicitAlready && rewardStr == "" {
		status = CheckinStatusAlreadyCheckedIn
	}
	baseText := "已完成 HDHive 签到"
	if status == CheckinStatusAlreadyCheckedIn {
		baseText = "今日已签到"
	} else if rewardStr != "" {
		baseText = "获得 " + rewardStr
	}
	if hasStreak && streak > 0 {
		baseText += fmt.Sprintf("（连签 %s 天）", formatCompactNumber(streak))
	}

	details := map[string]any{}
	if hasPoints {
		details["points"] = points
	}
	if hasStreak {
		details["streak"] = streak
	}
	return checkinOutcome{
		status:        status,
		rewardSummary: baseText,
		details:       details,
	}
}

func (s *CheckinService) runJuYing(ctx context.Context) checkinOutcome {
	cfg := s.cfg.JuYing
	if cfg == nil || !cfg.Enabled || strings.TrimSpace(cfg.BaseURL) == "" || strings.TrimSpace(cfg.Username) == "" || cfg.Password == "" {
		return checkinOutcome{
			status:       CheckinStatusSkipped,
			errorMessage: "聚影未启用或未配置完整账号凭证，跳过签到",
			details:      map[string]any{"reason": "not_configured"},
		}
	}
	baseURL := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	secrets := []string{cfg.Password}
	client := s.httpClient(true)

	// 1. 尝试拉取 CSRF 令牌（缺失不阻断，部分部署直接返回 Cookie）。
	var csrfToken string
	if csrfReq, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/api/csrf/", nil); err == nil {
		csrfReq.Header.Set("Accept", "application/json")
		if csrfResp, err := client.Do(csrfReq); err == nil {
			body, _ := io.ReadAll(io.LimitReader(csrfResp.Body, maxCheckinResponseBytes))
			csrfResp.Body.Close()
			if csrfResp.StatusCode >= 200 && csrfResp.StatusCode < 300 {
				var m map[string]any
				if json.Unmarshal(body, &m) == nil {
					csrfToken = firstNonEmpty(asTrimmedString(m["csrfToken"]), asTrimmedString(m["csrf_token"]))
				}
			}
		}
	}

	// 2. 登录获取会话 Cookie 或 Token。
	loginPayload, _ := json.Marshal(map[string]string{
		"username": strings.TrimSpace(cfg.Username),
		"password": cfg.Password,
	})
	loginReq, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/api/app/login/", bytes.NewReader(loginPayload))
	if err != nil {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError("聚影登录请求构建失败："+err.Error(), CheckinErrorMaxLength, secrets...),
		}
	}
	loginReq.Header.Set("Content-Type", "application/json")
	loginReq.Header.Set("Accept", "application/json")
	if csrfToken != "" {
		loginReq.Header.Set("X-CSRFToken", csrfToken)
	}
	loginResp, err := client.Do(loginReq)
	if err != nil {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError("聚影登录异常："+err.Error(), CheckinErrorMaxLength, secrets...),
		}
	}
	loginBody, _ := io.ReadAll(io.LimitReader(loginResp.Body, maxCheckinResponseBytes))
	loginResp.Body.Close()
	if loginResp.StatusCode < 200 || loginResp.StatusCode >= 300 {
		detail := extractResponseErrorMessage(loginBody, secrets...)
		msg := fmt.Sprintf("聚影登录失败（HTTP %d）", loginResp.StatusCode)
		if detail != "" {
			msg += "：" + detail
		}
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError(msg, CheckinErrorMaxLength, secrets...),
			details:      map[string]any{"phase": "login", "httpStatus": loginResp.StatusCode},
		}
	}
	var loginMap map[string]any
	_ = json.Unmarshal(loginBody, &loginMap)
	loginData := asStringMap(loginMap["data"])
	bearerToken := firstNonEmpty(asTrimmedString(loginMap["token"]), asTrimmedString(loginData["token"]), asTrimmedString(loginData["access"]))
	if bearerToken != "" {
		secrets = append(secrets, bearerToken)
	}

	doJuYingReq := func(method, path string) (*http.Response, []byte, error) {
		var bodyReader io.Reader
		if method == http.MethodPost {
			bodyReader = bytes.NewReader([]byte("{}"))
		}
		req, err := http.NewRequestWithContext(ctx, method, baseURL+path, bodyReader)
		if err != nil {
			return nil, nil, err
		}
		req.Header.Set("Accept", "application/json")
		if method == http.MethodPost {
			req.Header.Set("Content-Type", "application/json")
		}
		if csrfToken != "" {
			req.Header.Set("X-CSRFToken", csrfToken)
		}
		if bearerToken != "" {
			req.Header.Set("Authorization", "Bearer "+bearerToken)
		}
		resp, err := client.Do(req)
		if err != nil {
			return nil, nil, err
		}
		defer resp.Body.Close()
		raw, rerr := io.ReadAll(io.LimitReader(resp.Body, maxCheckinResponseBytes))
		return resp, raw, rerr
	}

	// 3. 主签到：POST /api/app/checkin/do/（405 回退 GET）。
	checkinResp, checkinBody, err := doJuYingReq(http.MethodPost, "/api/app/checkin/do/")
	if err == nil && checkinResp.StatusCode == http.StatusMethodNotAllowed {
		checkinResp, checkinBody, err = doJuYingReq(http.MethodGet, "/api/app/checkin/do/")
	}
	if err != nil {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError("聚影签到请求异常："+err.Error(), CheckinErrorMaxLength, secrets...),
		}
	}
	if checkinResp.StatusCode < 200 || checkinResp.StatusCode >= 300 {
		detail := extractResponseErrorMessage(checkinBody, secrets...)
		msg := fmt.Sprintf("聚影签到失败（HTTP %d）", checkinResp.StatusCode)
		if detail != "" {
			msg += "：" + detail
		}
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError(msg, CheckinErrorMaxLength, secrets...),
			details:      map[string]any{"httpStatus": checkinResp.StatusCode},
		}
	}
	var payload map[string]any
	if err := json.Unmarshal(checkinBody, &payload); err != nil {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError("聚影签到返回非 JSON 响应："+err.Error(), CheckinErrorMaxLength, secrets...),
		}
	}
	nested := asStringMap(payload["data"])
	rawMsg := firstNonEmpty(asTrimmedString(payload["message"]), asTrimmedString(payload["msg"]), asTrimmedString(nested["message"]))
	points, hasPoints := firstNumber(
		nested["points"], nested["reward"], nested["added_points"], nested["credit"],
		payload["points"], payload["reward"], payload["added_points"],
	)
	already := payload["already_checked_in"] == true || nested["already_checked_in"] == true || reAlreadyCheckedIn.MatchString(rawMsg)
	status := CheckinStatusSuccess
	rewardSummary := "已完成聚影签到"
	if already {
		status = CheckinStatusAlreadyCheckedIn
		rewardSummary = "今日已签到"
	} else if hasPoints && points > 0 {
		rewardSummary = fmt.Sprintf("获得 +%s 积分", formatCompactNumber(points))
	} else if rawMsg != "" {
		rewardSummary = rawMsg
	}

	details := map[string]any{}
	if hasPoints {
		details["points"] = points
	}

	// 4. 可选幸运奖池：404/405 温降级，绝不覆盖主签到成功。
	if cfg.IncludeLucky {
		luckyResp, luckyBody, lerr := doJuYingReq(http.MethodPost, "/api/app/checkin/lucky/")
		if lerr == nil && luckyResp.StatusCode >= 200 && luckyResp.StatusCode < 300 {
			var lm map[string]any
			if json.Unmarshal(luckyBody, &lm) == nil {
				ldata := asStringMap(lm["data"])
				lPoints, hasLPoints := firstNumber(ldata["points"], ldata["reward"], lm["points"], lm["reward"])
				if hasLPoints && lPoints > 0 {
					luckyText := fmt.Sprintf("幸运奖池 +%s 积分", formatCompactNumber(lPoints))
					rewardSummary += " · " + luckyText
					details["lucky"] = map[string]any{"status": "won", "points": lPoints}
				}
			}
		} else if lerr == nil && (luckyResp.StatusCode == http.StatusNotFound || luckyResp.StatusCode == http.StatusMethodNotAllowed) {
			details["lucky"] = map[string]any{"status": "unavailable"}
		}
	}

	return checkinOutcome{
		status:        status,
		rewardSummary: rewardSummary,
		details:       details,
	}
}

func (s *CheckinService) runQuark(ctx context.Context) checkinOutcome {
	cfg := s.cfg.Quark
	if cfg == nil || !cfg.Enabled {
		return checkinOutcome{
			status:       CheckinStatusSkipped,
			errorMessage: "夸克空间签到未启用，跳过签到",
			details:      map[string]any{"reason": "not_enabled"},
		}
	}
	kps := strings.TrimSpace(cfg.Params.KPS)
	sign := strings.TrimSpace(cfg.Params.Sign)
	vcode := strings.TrimSpace(cfg.Params.VCode)
	fr := strings.TrimSpace(cfg.Params.FR)
	if fr == "" {
		fr = "pc"
	}
	if kps == "" || sign == "" || vcode == "" {
		return checkinOutcome{
			status:       CheckinStatusSkipped,
			errorMessage: "夸克签到缺少 kps/sign/vcode 参数，请先粘贴抓包链接保存后再签到",
			details:      map[string]any{"reason": "not_configured"},
		}
	}
	secrets := []string{kps, sign, vcode}
	if strings.Contains(kps, "***") || strings.Contains(sign, "***") || strings.Contains(vcode, "***") ||
		reCheckinForbidden.MatchString(kps) || reCheckinForbidden.MatchString(sign) || reCheckinForbidden.MatchString(vcode) {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: "夸克签到参数格式无效或包含脱敏占位符，请重新抓包粘贴链接更新",
			details:      map[string]any{"phase": "validate"},
		}
	}

	baseURL := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if baseURL == "" {
		baseURL = defaultQuarkDriveBaseURL
	}
	client := s.httpClient(false)

	buildURL := func(path string) (string, error) {
		u, err := url.Parse(baseURL + path)
		if err != nil {
			return "", err
		}
		q := u.Query()
		q.Set("pr", "ucpro")
		q.Set("fr", fr)
		q.Set("uc_param_str", "")
		q.Set("kps", kps)
		q.Set("sign", sign)
		q.Set("vcode", vcode)
		u.RawQuery = q.Encode()
		return u.String(), nil
	}

	// 1. 查询今日成长签到状态。
	infoURL, err := buildURL(quarkGrowthInfoPath)
	if err != nil {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError("夸克成长接口地址无效："+err.Error(), CheckinErrorMaxLength, secrets...),
		}
	}
	infoReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, infoURL, nil)
	infoReq.Header.Set("Accept", "application/json, text/plain, */*")
	infoReq.Header.Set("Origin", "https://pan.quark.cn")
	infoReq.Header.Set("Referer", "https://pan.quark.cn/")
	infoReq.Header.Set("User-Agent", quarkBrowserUserAgent)

	infoResp, err := client.Do(infoReq)
	if err != nil {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError("夸克成长信息查询异常："+err.Error(), CheckinErrorMaxLength, secrets...),
			details:      map[string]any{"phase": "info_network"},
		}
	}
	infoBody, _ := io.ReadAll(io.LimitReader(infoResp.Body, maxCheckinResponseBytes))
	infoResp.Body.Close()

	if infoResp.StatusCode == http.StatusUnauthorized || infoResp.StatusCode == http.StatusForbidden {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: "夸克签到参数（kps/sign/vcode）已失效，请重新抓包粘贴链接更新",
			details:      map[string]any{"phase": "info_http", "httpStatus": infoResp.StatusCode},
		}
	}
	if infoResp.StatusCode >= 300 && infoResp.StatusCode < 400 {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: fmt.Sprintf("夸克成长接口返回重定向（HTTP %d），已拒绝", infoResp.StatusCode),
			details:      map[string]any{"phase": "info_http", "httpStatus": infoResp.StatusCode},
		}
	}
	if infoResp.StatusCode < 200 || infoResp.StatusCode >= 300 {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError(fmt.Sprintf("夸克成长信息查询失败（HTTP %d）", infoResp.StatusCode), CheckinErrorMaxLength, secrets...),
			details:      map[string]any{"phase": "info_http", "httpStatus": infoResp.StatusCode},
		}
	}

	var infoMap map[string]any
	if err := json.Unmarshal(infoBody, &infoMap); err != nil {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError("夸克成长信息返回非 JSON 响应："+err.Error(), CheckinErrorMaxLength, secrets...),
		}
	}
	infoData, rawErrMsg, ok := validateQuarkEnvelope(infoMap, secrets...)
	if !ok {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: rawErrMsg,
			details:      map[string]any{"phase": "info_envelope"},
		}
	}
	capSign := asStringMap(infoData["cap_sign"])
	if capSign["sign_daily"] == true || infoData["sign_daily"] == true {
		rewardBytes, hasReward := firstNumber(capSign["sign_daily_reward"], infoData["sign_daily_reward"])
		rewardText := "今日已签到"
		details := map[string]any{"phase": "info_short_circuit"}
		if hasReward && rewardBytes > 0 {
			rewardText = fmt.Sprintf("今日已签到（已获 +%s 容量）", formatQuarkBytesToMB(rewardBytes))
			details["rewardBytes"] = rewardBytes
		}
		return checkinOutcome{
			status:        CheckinStatusAlreadyCheckedIn,
			rewardSummary: rewardText,
			details:       details,
		}
	}

	// 2. 执行签到 POST /1/clouddrive/capacity/growth/sign。
	signURL, err := buildURL(quarkGrowthSignPath)
	if err != nil {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError("夸克签到接口地址无效："+err.Error(), CheckinErrorMaxLength, secrets...),
		}
	}
	signReq, _ := http.NewRequestWithContext(ctx, http.MethodPost, signURL, bytes.NewReader([]byte(`{"sign_cyclic":true}`)))
	signReq.Header.Set("Accept", "application/json, text/plain, */*")
	signReq.Header.Set("Content-Type", "application/json")
	signReq.Header.Set("Origin", "https://pan.quark.cn")
	signReq.Header.Set("Referer", "https://pan.quark.cn/")
	signReq.Header.Set("User-Agent", quarkBrowserUserAgent)

	signResp, err := client.Do(signReq)
	if err != nil {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError("夸克签到请求异常："+err.Error(), CheckinErrorMaxLength, secrets...),
			details:      map[string]any{"phase": "sign_network"},
		}
	}
	signBody, _ := io.ReadAll(io.LimitReader(signResp.Body, maxCheckinResponseBytes))
	signResp.Body.Close()

	if signResp.StatusCode == http.StatusUnauthorized || signResp.StatusCode == http.StatusForbidden {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: "夸克签到参数（kps/sign/vcode）已失效，请重新抓包粘贴链接更新",
			details:      map[string]any{"phase": "sign_http", "httpStatus": signResp.StatusCode},
		}
	}
	if signResp.StatusCode < 200 || signResp.StatusCode >= 300 {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError(fmt.Sprintf("夸克签到失败（HTTP %d）", signResp.StatusCode), CheckinErrorMaxLength, secrets...),
			details:      map[string]any{"phase": "sign_http", "httpStatus": signResp.StatusCode},
		}
	}

	var signMap map[string]any
	if err := json.Unmarshal(signBody, &signMap); err != nil {
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: TruncateCheckinError("夸克签到返回非 JSON 响应："+err.Error(), CheckinErrorMaxLength, secrets...),
		}
	}
	signData, signErrMsg, ok := validateQuarkEnvelope(signMap, secrets...)
	if !ok {
		if reAlreadyCheckedIn.MatchString(signErrMsg) {
			return checkinOutcome{
				status:        CheckinStatusAlreadyCheckedIn,
				rewardSummary: "今日已签到",
				details:       map[string]any{"phase": "sign_idempotent"},
			}
		}
		return checkinOutcome{
			status:       CheckinStatusFailed,
			errorMessage: signErrMsg,
			details:      map[string]any{"phase": "sign_envelope"},
		}
	}
	rewardBytes, hasReward := firstNumber(signData["sign_daily_reward"])
	progress, hasProgress := firstNumber(signData["sign_progress"])
	target, hasTarget := firstNumber(signData["sign_target"])

	summary := "已完成夸克空间签到"
	if hasReward && rewardBytes > 0 {
		summary = fmt.Sprintf("获得 +%s 容量", formatQuarkBytesToMB(rewardBytes))
	}
	if hasProgress && hasTarget && target > 0 {
		summary += fmt.Sprintf("（连签进度 %s/%s）", formatCompactNumber(progress), formatCompactNumber(target))
	}
	details := map[string]any{}
	if hasReward {
		details["rewardBytes"] = rewardBytes
	}
	if hasProgress {
		details["signProgress"] = progress
	}
	if hasTarget {
		details["signTarget"] = target
	}
	return checkinOutcome{
		status:        CheckinStatusSuccess,
		rewardSummary: summary,
		details:       details,
	}
}

func validateQuarkEnvelope(payload map[string]any, secrets ...string) (map[string]any, string, bool) {
	rawMsg := firstNonEmpty(
		asTrimmedString(payload["message"]),
		asTrimmedString(payload["msg"]),
		asTrimmedString(payload["error"]),
	)
	codeFailed := false
	codeText := ""
	if c, ok := payload["code"]; ok && c != nil {
		codeText = strings.TrimSpace(fmt.Sprint(c))
		if codeText != "" && codeText != "0" {
			codeFailed = true
		}
	}
	statusFailed := false
	if sf, ok := parseNumber(payload["status"]); ok && sf >= 400 {
		statusFailed = true
	}
	if codeFailed || statusFailed || payload["success"] == false || payload["ok"] == false {
		if codeText == "31001" || codeText == "401" || codeText == "403" || reQuarkAuthExpired.MatchString(rawMsg) {
			return nil, "夸克签到参数（kps/sign/vcode）已失效，请重新抓包粘贴链接更新", false
		}
		if rawMsg != "" {
			return nil, TruncateCheckinError("夸克签到接口返回错误："+rawMsg, CheckinErrorMaxLength, secrets...), false
		}
		return nil, TruncateCheckinError(fmt.Sprintf("夸克签到接口返回失败（code=%s）", codeText), CheckinErrorMaxLength, secrets...), false
	}
	return asStringMap(payload["data"]), "", true
}

// ParseQuarkCheckinInput 解析夸克抓包完整链接或参数串，保留 Base64 中的 +、/、=。
func ParseQuarkCheckinInput(raw string) (QuarkCheckinParams, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return QuarkCheckinParams{}, errors.New("请输入夸克抓包链接或 kps/sign/vcode 参数串")
	}
	if strings.Contains(trimmed, "***") {
		return QuarkCheckinParams{}, errors.New("不允许使用脱敏占位符（***）覆盖夸克签到参数")
	}
	querySegment := trimmed
	if strings.HasPrefix(strings.ToLower(trimmed), "http://") || strings.HasPrefix(strings.ToLower(trimmed), "https://") {
		u, err := url.Parse(trimmed)
		if err != nil {
			return QuarkCheckinParams{}, errors.New("夸克抓包链接 URL 格式无效，请检查后重新粘贴")
		}
		querySegment = u.RawQuery
	} else if idx := strings.IndexByte(trimmed, '?'); idx >= 0 {
		querySegment = trimmed[idx+1:]
	}
	if idx := strings.IndexByte(querySegment, '#'); idx >= 0 {
		querySegment = querySegment[:idx]
	}
	if strings.TrimSpace(querySegment) == "" {
		return QuarkCheckinParams{}, errors.New("未能从输入中提取到查询参数，请确认链接包含 kps、sign 和 vcode")
	}

	extracted := make(map[string]string)
	for _, part := range strings.FieldsFunc(querySegment, func(r rune) bool { return r == '&' || r == ';' }) {
		seg := strings.TrimSpace(part)
		if seg == "" {
			continue
		}
		eq := strings.IndexByte(seg, '=')
		if eq <= 0 {
			continue
		}
		rk := strings.TrimSpace(seg[:eq])
		rv := strings.TrimSpace(seg[eq+1:])
		// 故意使用 PathUnescape 而非 QueryUnescape，避免 Base64 中的 '+' 被转成空格。
		k, err := url.PathUnescape(rk)
		if err != nil {
			return QuarkCheckinParams{}, fmt.Errorf("参数 %s 解码失败", rk)
		}
		v, err := url.PathUnescape(rv)
		if err != nil {
			return QuarkCheckinParams{}, fmt.Errorf("参数 %s 解码失败", rk)
		}
		if strings.TrimSpace(k) != "" {
			extracted[strings.TrimSpace(k)] = v
		}
	}

	out := QuarkCheckinParams{
		KPS:   extracted["kps"],
		Sign:  extracted["sign"],
		VCode: extracted["vcode"],
		FR:    extracted["fr"],
	}
	for _, pair := range []struct {
		name string
		val  string
	}{{"kps", out.KPS}, {"sign", out.Sign}, {"vcode", out.VCode}} {
		if pair.val == "" {
			return QuarkCheckinParams{}, fmt.Errorf("缺少必要参数 %s，请确认复制了完整的成长接口请求参数", pair.name)
		}
		if strings.Contains(pair.val, "***") || reCheckinForbidden.MatchString(pair.val) {
			return QuarkCheckinParams{}, fmt.Errorf("参数 %s 包含非法字符或脱敏占位符", pair.name)
		}
	}
	if out.FR != "" && !reValidQuarkFR.MatchString(out.FR) {
		return QuarkCheckinParams{}, errors.New("夸克参数 fr 格式无效（仅允许 1~32 位字母、数字、下划线或连字符）")
	}
	return out, nil
}

// RedactCheckinText 对签到错误文本执行敏感凭证原文、URL 编码及常见键值脱敏。
func RedactCheckinText(text string, secrets ...string) string {
	out := text
	for _, s := range secrets {
		clean := strings.TrimSpace(s)
		if len(clean) < 2 {
			continue
		}
		out = strings.ReplaceAll(out, clean, "[已脱敏]")
		enc := url.QueryEscape(clean)
		if enc != clean && len(enc) >= 4 {
			out = strings.ReplaceAll(out, enc, "[已脱敏]")
		}
	}
	out = reBearerSecret.ReplaceAllString(out, "${1}[已脱敏]")
	out = reKVSecret.ReplaceAllString(out, "${1}[已脱敏]")
	return out
}

// TruncateCheckinError 先脱敏再按 Unicode 字符数截断签到错误信息。
func TruncateCheckinError(text string, maxLen int, secrets ...string) string {
	if maxLen < 16 {
		maxLen = 16
	}
	redacted := strings.TrimSpace(RedactCheckinText(text, secrets...))
	runes := []rune(redacted)
	if len(runes) <= maxLen {
		return redacted
	}
	suffix := []rune("…(已截断)")
	headLen := maxLen - len(suffix)
	if headLen < 1 {
		headLen = 1
	}
	return string(runes[:headLen]) + string(suffix)
}

func formatQuarkBytesToMB(b float64) string {
	mb := b / (1024 * 1024)
	if math.Abs(mb-math.Round(mb)) < 0.05 {
		return fmt.Sprintf("%.0f MB", math.Round(mb))
	}
	return fmt.Sprintf("%.1f MB", mb)
}

func formatCompactNumber(v float64) string {
	if math.Abs(v-math.Round(v)) < 1e-6 {
		return strconv.FormatInt(int64(math.Round(v)), 10)
	}
	return strconv.FormatFloat(v, 'f', -1, 64)
}

func extractResponseErrorMessage(body []byte, secrets ...string) string {
	var m map[string]any
	if json.Unmarshal(body, &m) == nil {
		msg := firstNonEmpty(
			asTrimmedString(m["message"]),
			asTrimmedString(m["msg"]),
			asTrimmedString(m["error"]),
			asTrimmedString(m["detail"]),
		)
		if msg != "" {
			return TruncateCheckinError(msg, 180, secrets...)
		}
	}
	if txt := strings.TrimSpace(string(body)); txt != "" {
		return TruncateCheckinError(txt, 180, secrets...)
	}
	return ""
}

func asStringMap(v any) map[string]any {
	if m, ok := v.(map[string]any); ok && m != nil {
		return m
	}
	return nil
}

func asTrimmedString(v any) string {
	if s, ok := v.(string); ok {
		return strings.TrimSpace(s)
	}
	return ""
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func parseNumber(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) || n < 0 {
			return 0, false
		}
		return n, true
	case int:
		if n < 0 {
			return 0, false
		}
		return float64(n), true
	case int64:
		if n < 0 {
			return 0, false
		}
		return float64(n), true
	case string:
		s := strings.TrimSpace(n)
		if s == "" {
			return 0, false
		}
		f, err := strconv.ParseFloat(s, 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f < 0 {
			return 0, false
		}
		return f, true
	default:
		return 0, false
	}
}

func firstNumber(values ...any) (float64, bool) {
	for _, v := range values {
		if f, ok := parseNumber(v); ok {
			return f, true
		}
	}
	return 0, false
}
