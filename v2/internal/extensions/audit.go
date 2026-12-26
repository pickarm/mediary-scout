package extensions

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// MediaServerAuditKind 表示被审计的媒体服务器类型。
type MediaServerAuditKind string

const (
	AuditServerEmby     MediaServerAuditKind = "emby"
	AuditServerJellyfin MediaServerAuditKind = "jellyfin"
)

const (
	defaultAuditAirDateBufferDays = 2
	defaultAuditMaxEnqueuePerRun  = 10
	defaultAuditUpgradeMinRank    = 4 // 2160p
	defaultAuditPageSize          = 100
	maxAuditPages                 = 200
	maxAuditResponseBytes         = 8 * 1024 * 1024
	maxAuditErrorLength           = 300
)

// AuditError 表示带 HTTP 状态语义的审计错误（如演练模式返回 403）。
type AuditError struct {
	Status  int
	Message string
}

func (e *AuditError) Error() string {
	return e.Message
}

var (
	// ErrAuditRehearsalForbidden 演练模式硬拦截错误（403 语义）。
	ErrAuditRehearsalForbidden = &AuditError{
		Status:  http.StatusForbidden,
		Message: "演练模式（MEDIA_TRACK_REHEARSAL=1）禁止媒体库缺集回扫与洗版入队操作。",
	}
	// ErrShowsMissingBlocked 物理拦截 /Shows/Missing 接口错误。
	ErrShowsMissingBlocked = errors.New("安全拦截：严禁调用 /Shows/Missing（TMDB 抓取器下该接口恒为空）")

	// 大小写不敏感正则，发送请求前对归一化路径物理拦截 /Shows/Missing。
	reShowsMissingPath = regexp.MustCompile(`(?i)(?:^|/)shows/missing(?:/|$)`)

	reAuditBearerSecret = regexp.MustCompile(`(?i)((?:^|[?&;\s"'])authorization\s*[=:]\s*bearer\s+)([^&#\s"',;)}\]]+)`)
	reAuditKVSecret     = regexp.MustCompile(`(?i)((?:^|[?&;\s"'])(?:api_?key|x-emby-token|x-mediabrowser-token|token|authorization)\s*[=:]\s*)([^&#\s"',;)}\]]+)`)

	reSpecialSubExt     = regexp.MustCompile(`(?i)\.(ass|ssa)$`)
	reSpecialSubKeyword = regexp.MustCompile(`特效字幕|内封特效|简繁特效|双语特效|简日特效|繁日特效|简英特效|多语特效|特效`)
	reSpecialSubTag     = regexp.MustCompile(`(?i)(?:^|[\s._\-\[({【+&_])(ass|ssa)(?:$|[\s._\-}\])】+&_])`)
	rePTExplicit        = regexp.MustCompile(`(?i)PT站|PT资源|(?:^|[\s._\-\[({【/\\])PT(?:$|[\s._\-}\])】/\\])`)

	reRes4320 = regexp.MustCompile(`(?i)(?:^|[\s._\-\[({【x×])(?:4320p|8k|7680[x×]4320)(?:$|[\s._\-}\])】])`)
	reRes2160 = regexp.MustCompile(`(?i)(?:^|[\s._\-\[({【])(?:2160p|4k|uhd|3840[x×]2160p?)(?:$|[\s._\-}\])】])`)
	reRes1440 = regexp.MustCompile(`(?i)(?:^|[\s._\-\[({【])(?:1440p|2k|2560[x×]1440p?)(?:$|[\s._\-}\])】])`)
	reRes1080 = regexp.MustCompile(`(?i)(?:^|[\s._\-\[({【])(?:1080p|1080i|1920[x×]1080p?)(?:$|[\s._\-}\])】])`)
	reRes720  = regexp.MustCompile(`(?i)(?:^|[\s._\-\[({【])(?:720p|1280[x×]720p?)(?:$|[\s._\-}\])】])`)
	reRes480  = regexp.MustCompile(`(?i)(?:^|[\s._\-\[({【])(?:576p|480p|sd)(?:$|[\s._\-}\])】])`)

	ptOfficialGroups = []string{
		"CHD", "CHDBits", "CMCT", "CMCTV", "FRDS", "keepfrds", "MTeam", "TTG",
		"WiKi", "HDSky", "HDS", "HDSPad", "HDSWeb", "HDChina", "HDCTV", "HDHome",
		"HDH", "BeiTai", "PTer", "PTerWEB", "PTerMV", "OurBits", "ADE", "ADWeb",
		"QHstudIo", "HHWEB", "ZmWeb", "ZmPT", "UBits", "UBWEB", "Audies", "RLWeb",
		"DreamHD", "LeagueHD", "LeagueWEB", "LemonHD", "PTHome", "PTH", "PTHweb",
		"PuTao", "TJUPT", "NGB", "TLF", "beAst", "TnP", "Hares", "HaresWEB", "Ying",
		"RedLeaves", "AGSV", "AGSVPT", "CyanBug", "PandaQT", "PigGo", "HDFans",
		"HDTime", "HDArea", "HDZone", "DiscFan", "SpringSunday", "MiniHD", "NYPAD",
		"NTb", "FLUX", "FraMeSToR", "EPSiLON", "BHDStudio", "CtrlHD", "DON", "EbP",
		"ZQ", "TayTO", "playBD", "playWEB", "VCB-Studio", "VCB-S", "DBD-Raws",
		"ANK-Raws", "Snow-Raws", "ReinForce", "Moozzi2", "Beatrice-Raws",
		"A.I.R.nesSub", "LoliHouse", "SweetSub", "Sakurato", "Kirara Fantasia",
		"Lilith-Raws", "DMG",
	}

	ptGroupMatchers = buildPTGroupMatchers()
)

type ptGroupMatcher struct {
	label string
	re    *regexp.Regexp
}

func buildPTGroupMatchers() []ptGroupMatcher {
	groups := make([]string, len(ptOfficialGroups))
	copy(groups, ptOfficialGroups)
	sort.Slice(groups, func(i, j int) bool {
		return len(groups[i]) > len(groups[j])
	})
	matchers := make([]ptGroupMatcher, 0, len(groups))
	for _, g := range groups {
		pattern := fmt.Sprintf(`(?i)(?:^|[\s._\-\[({【@&/\\])%s(?:$|[\s._\-}\])】@&/\\])`, regexp.QuoteMeta(g))
		matchers = append(matchers, ptGroupMatcher{
			label: g,
			re:    regexp.MustCompile(pattern),
		})
	}
	return matchers
}

// MediaServerAuditConfig 描述媒体库缺集回扫与画质洗版配置。
type MediaServerAuditConfig struct {
	Enabled                   bool                   `json:"enabled"`
	Servers                   []MediaServerAuditKind `json:"servers"`
	LibraryIDs                []string               `json:"libraryIds"`
	AirDateBufferDays         int                    `json:"airDateBufferDays"`
	IncludeSpecials           bool                   `json:"includeSpecials"`
	IncludeFullSeasonMissing  bool                   `json:"includeFullSeasonMissing"`
	MaxEnqueuePerRun          int                    `json:"maxEnqueuePerRun"`
	AutoEnqueueMissing        bool                   `json:"autoEnqueueMissing"`
	UpgradeEnabled            bool                   `json:"upgradeEnabled"`
	UpgradeTargetMinRank      int                    `json:"upgradeTargetMinRank"`
	UpgradeAutoEnqueue        bool                   `json:"upgradeAutoEnqueue"`
	UpgradeDeleteOldOnSuccess bool                   `json:"upgradeDeleteOldOnSuccess"`
}

// DefaultMediaServerAuditConfig 返回安全默认审计配置（播出缓冲 2 天，整季缺失默认不自动入队，删旧默认关闭）。
func DefaultMediaServerAuditConfig() MediaServerAuditConfig {
	return MediaServerAuditConfig{
		AirDateBufferDays:         defaultAuditAirDateBufferDays,
		IncludeSpecials:           false,
		IncludeFullSeasonMissing:  false,
		MaxEnqueuePerRun:          defaultAuditMaxEnqueuePerRun,
		AutoEnqueueMissing:        false,
		UpgradeEnabled:            false,
		UpgradeTargetMinRank:      defaultAuditUpgradeMinRank,
		UpgradeAutoEnqueue:        false,
		UpgradeDeleteOldOnSuccess: false,
	}
}

// MediaProtectionResult 汇总文件 PT 官组与特效字幕保护判定。
type MediaProtectionResult struct {
	Protected          bool     `json:"protected"`
	IsPT               bool     `json:"isPt"`
	HasSpecialSubtitle bool     `json:"hasSpecialSubtitle"`
	Reasons            []string `json:"reasons"`
}

// MediaServerMediaQuality 描述单个电影或剧集单集的画质与保护标记。
type MediaServerMediaQuality struct {
	ResolutionLabel    string   `json:"resolutionLabel"`
	ResolutionRank     int      `json:"resolutionRank"`
	Width              int      `json:"width,omitempty"`
	Height             int      `json:"height,omitempty"`
	Codec              string   `json:"codec,omitempty"`
	VideoRange         string   `json:"videoRange,omitempty"`
	SizeBytes          int64    `json:"sizeBytes,omitempty"`
	HasSize            bool     `json:"hasSize"`
	Protected          bool     `json:"protected"`
	IsPT               bool     `json:"isPt"`
	HasSpecialSubtitle bool     `json:"hasSpecialSubtitle"`
	ProtectionReasons  []string `json:"protectionReasons"`
}

// MediaServerEpisodeEntry 描述真实存在的剧集单集。
type MediaServerEpisodeEntry struct {
	ItemID        string                  `json:"itemId"`
	SeasonNumber  int                     `json:"seasonNumber"`
	EpisodeNumber int                     `json:"episodeNumber"`
	Path          string                  `json:"path,omitempty"`
	Quality       MediaServerMediaQuality `json:"quality"`
}

// MediaServerSeriesInventory 描述单部剧集的真实库存。
type MediaServerSeriesInventory struct {
	ServerKind MediaServerAuditKind      `json:"serverKind"`
	ItemID     string                    `json:"itemId"`
	Title      string                    `json:"title"`
	Year       int                       `json:"year,omitempty"`
	TMDBID     int                       `json:"tmdbId"`
	Path       string                    `json:"path,omitempty"`
	Episodes   []MediaServerEpisodeEntry `json:"episodes"`
}

// MediaServerMovieInventory 描述单部电影的真实库存。
type MediaServerMovieInventory struct {
	ServerKind MediaServerAuditKind    `json:"serverKind"`
	ItemID     string                  `json:"itemId"`
	Title      string                  `json:"title"`
	Year       int                     `json:"year,omitempty"`
	TMDBID     int                     `json:"tmdbId"`
	Path       string                  `json:"path,omitempty"`
	Quality    MediaServerMediaQuality `json:"quality"`
}

// MediaServerInventorySnapshot 描述单台媒体服务器的完整真实库存快照。
type MediaServerInventorySnapshot struct {
	ServerKind   MediaServerAuditKind         `json:"serverKind"`
	ScannedAt    string                       `json:"scannedAt"`
	SeriesCount  int                          `json:"seriesCount"`
	EpisodeCount int                          `json:"episodeCount"`
	MovieCount   int                          `json:"movieCount"`
	Series       []MediaServerSeriesInventory `json:"series"`
	Movies       []MediaServerMovieInventory  `json:"movies"`
}

// TMDBEpisodeFact 表示 TMDB 单集播出事实。
type TMDBEpisodeFact struct {
	EpisodeNumber int    `json:"episodeNumber"`
	AirDate       string `json:"airDate"`
}

// TMDBSeasonFact 表示 TMDB 单季播出事实。
type TMDBSeasonFact struct {
	SeasonNumber int               `json:"seasonNumber"`
	Episodes     []TMDBEpisodeFact `json:"episodes"`
}

// AuditExistingState 表示持久化或内存中的历史签名处理状态。
type AuditExistingState struct {
	Signature         string `json:"signature"`
	Status            string `json:"status"` // pending / enqueued / skipped / failed
	LastWorkflowRunID string `json:"lastWorkflowRunId,omitempty"`
	Note              string `json:"note,omitempty"`
}

// MissingSeasonFinding 表示某季真实缺失集数的审计结果。
type MissingSeasonFinding struct {
	ItemKey                string               `json:"itemKey"`
	ServerKind             MediaServerAuditKind `json:"serverKind"`
	MediaType              string               `json:"mediaType"`
	TMDBID                 int                  `json:"tmdbId"`
	Title                  string               `json:"title"`
	Year                   int                  `json:"year,omitempty"`
	SeasonNumber           int                  `json:"seasonNumber"`
	AiredEpisodes          []int                `json:"airedEpisodes"`
	PresentEpisodes        []int                `json:"presentEpisodes"`
	MissingEpisodes        []int                `json:"missingEpisodes"`
	IsFullSeasonMissing    bool                 `json:"isFullSeasonMissing"`
	Signature              string               `json:"signature"`
	AlreadyProcessed       bool                 `json:"alreadyProcessed"`
	EligibleForAutoEnqueue bool                 `json:"eligibleForAutoEnqueue"`
	Status                 string               `json:"status"`
	LastWorkflowRunID      string               `json:"lastWorkflowRunId,omitempty"`
	Note                   string               `json:"note,omitempty"`
}

// QualityUpgradeFinding 表示低于目标最低画质的洗版候选。
type QualityUpgradeFinding struct {
	ItemKey                string               `json:"itemKey"`
	ServerKind             MediaServerAuditKind `json:"serverKind"`
	MediaType              string               `json:"mediaType"`
	TMDBID                 int                  `json:"tmdbId"`
	Title                  string               `json:"title"`
	Year                   int                  `json:"year,omitempty"`
	SeasonNumber           int                  `json:"seasonNumber,omitempty"`
	EpisodeCodes           []string             `json:"episodeCodes"`
	CurrentMinResolution   string               `json:"currentMinResolution"`
	CurrentMinRank         int                  `json:"currentMinRank"`
	TargetMinResolution    string               `json:"targetMinResolution"`
	TargetMinRank          int                  `json:"targetMinRank"`
	TotalSizeBytes         int64                `json:"totalSizeBytes,omitempty"`
	Protected              bool                 `json:"protected"`
	ProtectionReasons      []string             `json:"protectionReasons"`
	AllowAutoDeleteOld     bool                 `json:"allowAutoDeleteOld"`
	Signature              string               `json:"signature"`
	AlreadyProcessed       bool                 `json:"alreadyProcessed"`
	EligibleForAutoEnqueue bool                 `json:"eligibleForAutoEnqueue"`
	Status                 string               `json:"status"`
	LastWorkflowRunID      string               `json:"lastWorkflowRunId,omitempty"`
	Note                   string               `json:"note,omitempty"`
}

// AuditEvaluationResult 汇总缺集与画质洗版评估结果及建议入队列表。
type AuditEvaluationResult struct {
	ServersScanned        []MediaServerAuditKind  `json:"serversScanned"`
	SeriesScanned         int                     `json:"seriesScanned"`
	EpisodesScanned       int                     `json:"episodesScanned"`
	MoviesScanned         int                     `json:"moviesScanned"`
	MissingFindings       []MissingSeasonFinding  `json:"missingFindings"`
	UpgradeFindings       []QualityUpgradeFinding `json:"upgradeFindings"`
	SuggestedMissingQueue []MissingSeasonFinding  `json:"suggestedMissingQueue"`
	SuggestedUpgradeQueue []QualityUpgradeFinding `json:"suggestedUpgradeQueue"`
}

// SanitizeAuditError 对审计外呼错误做 API Key（原文与 URL 编码）及常见认证字段脱敏，并截断至 300 字符。
func SanitizeAuditError(err error, apiKey string) string {
	if err == nil {
		return ""
	}
	out := ScrubMediaServerSecrets(err.Error(), apiKey)
	out = reAuditBearerSecret.ReplaceAllString(out, "${1}[已脱敏]")
	out = reAuditKVSecret.ReplaceAllString(out, "${1}[已脱敏]")
	out = strings.TrimSpace(out)
	runes := []rune(out)
	if len(runes) <= maxAuditErrorLength {
		return out
	}
	suffix := []rune("…(已截断)")
	return string(runes[:maxAuditErrorLength-len(suffix)]) + string(suffix)
}

// ResolutionLabelForRank 返回审计分辨率等级（1..5）对应标签。
func ResolutionLabelForRank(rank int) string {
	switch rank {
	case 1:
		return "480p"
	case 2:
		return "720p"
	case 3:
		return "1080p"
	case 4:
		return "2160p"
	case 5:
		return "4320p"
	default:
		return "未知"
	}
}

// MapPolicyResolutionToAuditRank 将文件名画质策略等级（0..5）显式映射到审计等级（1..5）。
func MapPolicyResolutionToAuditRank(policyRank int) (string, int) {
	switch policyRank {
	case 0:
		return "480p", 1
	case 1:
		return "720p", 2
	case 2:
		return "1080p", 3
	case 3:
		return "1440p", 3
	case 4:
		return "2160p", 4
	case 5:
		return "4320p", 5
	default:
		return "未知", 0
	}
}

// ParseMediaResolutionFromText 从文件名或路径文本提取画质策略等级（0..5）。
func ParseMediaResolutionFromText(text string) (string, int, bool) {
	if strings.TrimSpace(text) == "" {
		return "", 0, false
	}
	switch {
	case reRes4320.MatchString(text):
		return "4320p", 5, true
	case reRes2160.MatchString(text):
		return "2160p", 4, true
	case reRes1440.MatchString(text):
		return "1440p", 3, true
	case reRes1080.MatchString(text):
		return "1080p", 2, true
	case reRes720.MatchString(text):
		return "720p", 1, true
	case reRes480.MatchString(text):
		return "480p", 0, true
	default:
		return "", 0, false
	}
}

func rankFromVideoDimensions(width, height int) (string, int, bool) {
	if width <= 0 && height <= 0 {
		return "", 0, false
	}
	switch {
	case width >= 7000 || height >= 3800:
		return "4320p", 5, true
	case width >= 3200 || height >= 1800:
		return "2160p", 4, true
	case width >= 1600 || height >= 900:
		return "1080p", 3, true
	case width >= 1000 || height >= 600:
		return "720p", 2, true
	default:
		return "480p", 1, true
	}
}

func stripFileExt(name string) string {
	leaf := name
	if idx := strings.LastIndexAny(name, `/\`); idx >= 0 {
		leaf = name[idx+1:]
	}
	if dot := strings.LastIndexByte(leaf, '.'); dot > 0 {
		return leaf[:dot]
	}
	return leaf
}

// EvaluateMediaProtection 识别 PT 官组来源及 ASS/SSA/“特效”字幕保护信号。
func EvaluateMediaProtection(names []string, companionSubtitles []string) MediaProtectionResult {
	isPT := false
	ptReason := ""
	for _, raw := range names {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		stem := stripFileExt(raw)
		for _, m := range ptGroupMatchers {
			if m.re.MatchString(stem) || m.re.MatchString(raw) {
				isPT = true
				ptReason = fmt.Sprintf("PT来源（%s）", m.label)
				break
			}
		}
		if isPT {
			break
		}
		if rePTExplicit.MatchString(raw) {
			isPT = true
			ptReason = "PT来源（PT）"
			break
		}
	}

	hasSpecialSub := false
	subReason := ""
	for _, sub := range companionSubtitles {
		if reSpecialSubExt.MatchString(strings.TrimSpace(sub)) {
			hasSpecialSub = true
			subReason = "含特效字幕（ASS/SSA）"
			break
		}
	}
	if !hasSpecialSub {
		for _, raw := range names {
			trimmed := strings.TrimSpace(raw)
			if trimmed == "" {
				continue
			}
			if reSpecialSubExt.MatchString(trimmed) {
				hasSpecialSub = true
				subReason = "含特效字幕（ASS/SSA）"
				break
			}
			if reSpecialSubKeyword.MatchString(trimmed) {
				hasSpecialSub = true
				subReason = "含特效字幕"
				break
			}
			if reSpecialSubTag.MatchString(stripFileExt(trimmed)) {
				hasSpecialSub = true
				subReason = "含特效字幕（ASS/SSA）"
				break
			}
		}
	}

	reasons := make([]string, 0, 2)
	if isPT && ptReason != "" {
		reasons = append(reasons, ptReason)
	}
	if hasSpecialSub && subReason != "" {
		reasons = append(reasons, subReason)
	}
	return MediaProtectionResult{
		Protected:          len(reasons) > 0,
		IsPT:               isPT,
		HasSpecialSubtitle: hasSpecialSub,
		Reasons:            reasons,
	}
}

// ExtractQualityFromMediaItem 遍历全部 MediaSources 取最高分辨率与最大体积，并识别 PT/ASS/SSA/特效字幕保护。
func ExtractQualityFromMediaItem(item map[string]any) MediaServerMediaQuality {
	itemPath := asTrimmedString(item["Path"])
	itemName := asTrimmedString(item["Name"])
	nameHints := make([]string, 0, 8)
	if itemPath != "" {
		nameHints = append(nameHints, itemPath)
	}
	if itemName != "" {
		nameHints = append(nameHints, itemName)
	}
	embeddedSpecialSubs := make([]string, 0)

	var maxSize int64
	hasSize := false
	if sz, ok := parseInt64Value(item["Size"]); ok && sz >= 0 {
		maxSize = sz
		hasSize = true
	}

	bestLabel := ""
	bestRank := 0
	bestWidth := 0
	bestHeight := 0
	bestCodec := ""
	bestVideoRange := ""

	if rawSources, ok := item["MediaSources"].([]any); ok {
		for _, rs := range rawSources {
			src, ok := rs.(map[string]any)
			if !ok {
				continue
			}
			if sp := asTrimmedString(src["Path"]); sp != "" {
				nameHints = append(nameHints, sp)
			}
			if sn := asTrimmedString(src["Name"]); sn != "" {
				nameHints = append(nameHints, sn)
			}
			if sz, ok := parseInt64Value(src["Size"]); ok && sz >= 0 && (!hasSize || sz > maxSize) {
				maxSize = sz
				hasSize = true
			}
			rawStreams, ok := src["MediaStreams"].([]any)
			if !ok {
				continue
			}
			for _, st := range rawStreams {
				stream, ok := st.(map[string]any)
				if !ok {
					continue
				}
				streamType := strings.ToLower(asTrimmedString(stream["Type"]))
				switch streamType {
				case "video":
					sw, _ := parseIntValue(stream["Width"])
					sh, _ := parseIntValue(stream["Height"])
					if label, rank, ok := rankFromVideoDimensions(sw, sh); ok {
						if rank > bestRank {
							bestLabel = label
							bestRank = rank
							bestWidth = sw
							bestHeight = sh
							bestCodec = asTrimmedString(stream["Codec"])
							bestVideoRange = firstNonEmpty(
								asTrimmedString(stream["VideoRangeType"]),
								asTrimmedString(stream["VideoRange"]),
							)
						}
					} else if bestWidth == 0 && bestHeight == 0 && (sw > 0 || sh > 0) {
						bestWidth = sw
						bestHeight = sh
						bestCodec = asTrimmedString(stream["Codec"])
						bestVideoRange = firstNonEmpty(
							asTrimmedString(stream["VideoRangeType"]),
							asTrimmedString(stream["VideoRange"]),
						)
					}
				case "subtitle":
					subCodec := strings.ToLower(asTrimmedString(stream["Codec"]))
					subTitle := firstNonEmpty(asTrimmedString(stream["DisplayTitle"]), asTrimmedString(stream["Title"]))
					if subCodec == "ass" || subCodec == "ssa" {
						if subTitle != "" {
							embeddedSpecialSubs = append(embeddedSpecialSubs, subTitle+"."+subCodec)
						} else {
							embeddedSpecialSubs = append(embeddedSpecialSubs, "embedded."+subCodec)
						}
					} else if subTitle != "" && strings.Contains(subTitle, "特效") {
						nameHints = append(nameHints, subTitle)
					}
				}
			}
		}
	}

	// 若视频流尺寸缺失，回退文件名/路径解析并显式执行 0..5 -> 1..5 映射，取所有来源最高档位。
	if bestRank == 0 {
		for _, hint := range nameHints {
			if _, pRank, ok := ParseMediaResolutionFromText(hint); ok {
				mappedLabel, mappedRank := MapPolicyResolutionToAuditRank(pRank)
				if mappedRank > bestRank {
					bestLabel = mappedLabel
					bestRank = mappedRank
				}
			}
		}
	}
	if bestLabel == "" {
		bestLabel = "未知"
	}

	prot := EvaluateMediaProtection(nameHints, embeddedSpecialSubs)
	return MediaServerMediaQuality{
		ResolutionLabel:    bestLabel,
		ResolutionRank:     bestRank,
		Width:              bestWidth,
		Height:             bestHeight,
		Codec:              bestCodec,
		VideoRange:         bestVideoRange,
		SizeBytes:          maxSize,
		HasSize:            hasSize,
		Protected:          prot.Protected,
		IsPT:               prot.IsPT,
		HasSpecialSubtitle: prot.HasSpecialSubtitle,
		ProtectionReasons:  prot.Reasons,
	}
}

// AuditClient 负责安全请求 Emby/Jellyfin 真实库存接口。
type AuditClient struct {
	RehearsalMode bool
	HTTPClient    *http.Client
	Now           func() time.Time
	PageSize      int
}

// NewAuditClient 创建审计 HTTP 客户端。
func NewAuditClient(httpClient *http.Client, rehearsalMode bool) *AuditClient {
	return &AuditClient{
		RehearsalMode: rehearsalMode,
		HTTPClient:    httpClient,
		Now:           time.Now,
		PageSize:      defaultAuditPageSize,
	}
}

func (c *AuditClient) isRehearsal() bool {
	return c.RehearsalMode || os.Getenv("MEDIA_TRACK_REHEARSAL") == "1"
}

func (c *AuditClient) client() *http.Client {
	var transport http.RoundTripper
	timeout := 20 * time.Second
	if c.HTTPClient != nil {
		transport = c.HTTPClient.Transport
		if c.HTTPClient.Timeout > 0 {
			timeout = c.HTTPClient.Timeout
		}
	}
	return &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			// 禁止重定向，防止 X-Emby-Token 泄露到未授信目标。
			return http.ErrUseLastResponse
		},
	}
}

// isShowsMissingBlockedPath 对路径去除查询串与锚点后循环解码（最多 3 轮直至稳定）并归一化，
// 若解码失败则按 Fail-Closed 拦截，彻底防绕过物理阻断 /Shows/Missing。
func isShowsMissingBlockedPath(pathWithQuery string) bool {
	rawPath := pathWithQuery
	if idx := strings.IndexAny(rawPath, "?#"); idx >= 0 {
		rawPath = rawPath[:idx]
	}
	decoded := strings.ReplaceAll(rawPath, "\\", "/")
	if reShowsMissingPath.MatchString(path.Clean(decoded)) {
		return true
	}
	for i := 0; i < 3; i++ {
		unescaped, err := url.PathUnescape(decoded)
		if err != nil {
			// 非法百分号编码按 Fail-Closed 直接拦截拒绝。
			return true
		}
		unescaped = strings.ReplaceAll(unescaped, "\\", "/")
		if reShowsMissingPath.MatchString(path.Clean(unescaped)) {
			return true
		}
		if unescaped == decoded {
			break
		}
		decoded = unescaped
	}
	return reShowsMissingPath.MatchString(path.Clean(decoded))
}

// RequestJSON 发送 GET 请求至 Emby/Jellyfin，物理拦截 /Shows/Missing 与演练模式，并脱敏所有错误。
func (c *AuditClient) RequestJSON(ctx context.Context, kind MediaServerAuditKind, baseURL string, apiKey string, pathWithQuery string) (any, error) {
	if c.isRehearsal() {
		return nil, ErrAuditRehearsalForbidden
	}
	// 硬红线：发送前先分离 Path、多轮解码并归一化后物理拦截 /Shows/Missing。
	if isShowsMissingBlockedPath(pathWithQuery) {
		return nil, ErrShowsMissingBlocked
	}
	cleanBase, err := ValidateMediaServerURL(baseURL, false)
	if err != nil {
		return nil, fmt.Errorf("%s 地址无效：%w", serverLabel(kind), err)
	}
	key := strings.TrimSpace(apiKey)
	if key == "" {
		return nil, fmt.Errorf("%s 未配置 API Key", serverLabel(kind))
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, cleanBase+pathWithQuery, nil)
	if err != nil {
		return nil, errors.New(SanitizeAuditError(err, key))
	}
	req.Header.Set("X-Emby-Token", key)
	req.Header.Set("Accept", "application/json")

	resp, err := c.client().Do(req)
	if err != nil {
		return nil, fmt.Errorf("%s 请求失败：%s", serverLabel(kind), SanitizeAuditError(err, key))
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return nil, fmt.Errorf("%s 接口拒绝重定向（HTTP %d）", serverLabel(kind), resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxAuditResponseBytes))
	if err != nil {
		return nil, fmt.Errorf("%s 读取响应失败：%s", serverLabel(kind), SanitizeAuditError(err, key))
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("%s 接口返回 HTTP %d：%s", serverLabel(kind), resp.StatusCode, SanitizeAuditError(errors.New(string(body)), key))
	}
	var out any
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, fmt.Errorf("%s 响应不是合法 JSON（%s）", serverLabel(kind), pathWithQuery)
	}
	return out, nil
}

func (c *AuditClient) fetchPagedItems(ctx context.Context, kind MediaServerAuditKind, baseURL, apiKey string, baseQuery url.Values) ([]map[string]any, error) {
	pageSize := c.PageSize
	if pageSize <= 0 {
		pageSize = defaultAuditPageSize
	}
	out := make([]map[string]any, 0)
	startIndex := 0
	for page := 0; page < maxAuditPages; page++ {
		q := make(url.Values, len(baseQuery)+2)
		for k, v := range baseQuery {
			q[k] = append([]string(nil), v...)
		}
		q.Set("StartIndex", strconv.Itoa(startIndex))
		q.Set("Limit", strconv.Itoa(pageSize))
		raw, err := c.RequestJSON(ctx, kind, baseURL, apiKey, "/Items?"+q.Encode())
		if err != nil {
			return nil, err
		}
		var rawItems []any
		total := -1
		if m, ok := raw.(map[string]any); ok {
			if arr, ok := m["Items"].([]any); ok {
				rawItems = arr
			}
			if t, ok := parseIntValue(m["TotalRecordCount"]); ok {
				total = t
			}
		} else if arr, ok := raw.([]any); ok {
			rawItems = arr
		}
		fetched := 0
		for _, it := range rawItems {
			if obj, ok := it.(map[string]any); ok {
				out = append(out, obj)
				fetched++
			}
		}
		startIndex += len(rawItems)
		if len(rawItems) == 0 || fetched == 0 {
			break
		}
		if total >= 0 && startIndex >= total {
			break
		}
		if total < 0 && len(rawItems) < pageSize {
			break
		}
	}
	return out, nil
}

// IsVirtualOrMissingItem 硬过滤 Virtual 占位或 IsMissing 条目。
func IsVirtualOrMissingItem(item map[string]any) bool {
	if strings.EqualFold(asTrimmedString(item["LocationType"]), "Virtual") {
		return true
	}
	if b, ok := item["IsMissing"].(bool); ok && b {
		return true
	}
	return false
}

// ExtractTMDBIDFromProviderIds 大小写不敏感地从 ProviderIds 中提取正整数 TMDB ID。
func ExtractTMDBIDFromProviderIds(raw any) int {
	m, ok := raw.(map[string]any)
	if !ok {
		return 0
	}
	for k, v := range m {
		if !strings.EqualFold(k, "tmdb") {
			continue
		}
		if id, ok := parseIntValue(v); ok && id > 0 {
			return id
		}
	}
	return 0
}

// ScanInventory 分页扫描 Emby/Jellyfin 真实 Series、Episode 与 Movie 库存。
// Episode 与 Movie 查询均强制携带 IsVirtualItem=false，并硬过滤 LocationType=="Virtual" 与 IsMissing==true。
func (c *AuditClient) ScanInventory(ctx context.Context, kind MediaServerAuditKind, baseURL, apiKey string, libraryIDs []string) (MediaServerInventorySnapshot, error) {
	if c.isRehearsal() {
		return MediaServerInventorySnapshot{}, ErrAuditRehearsalForbidden
	}
	scopes := []string{""}
	if len(libraryIDs) > 0 {
		scopes = libraryIDs
	}

	seriesByID := make(map[string]*MediaServerSeriesInventory)
	moviesByID := make(map[string]MediaServerMovieInventory)
	seenEpisodes := make(map[string]struct{})
	episodeCount := 0

	for _, parentID := range scopes {
		// 1. 拉取 Series。
		sq := url.Values{}
		sq.Set("IncludeItemTypes", "Series")
		sq.Set("Recursive", "true")
		sq.Set("Fields", "ProviderIds,Path,ProductionYear")
		if parentID != "" {
			sq.Set("ParentId", parentID)
		}
		seriesItems, err := c.fetchPagedItems(ctx, kind, baseURL, apiKey, sq)
		if err != nil {
			return MediaServerInventorySnapshot{}, err
		}
		for _, item := range seriesItems {
			itemID := asTrimmedString(item["Id"])
			tmdbID := ExtractTMDBIDFromProviderIds(item["ProviderIds"])
			if itemID == "" || tmdbID <= 0 {
				continue
			}
			year, _ := parseIntValue(item["ProductionYear"])
			if _, exists := seriesByID[itemID]; !exists {
				seriesByID[itemID] = &MediaServerSeriesInventory{
					ServerKind: kind,
					ItemID:     itemID,
					Title:      asTrimmedString(item["Name"]),
					Year:       year,
					TMDBID:     tmdbID,
					Path:       asTrimmedString(item["Path"]),
					Episodes:   []MediaServerEpisodeEntry{},
				}
			}
		}

		// 2. 拉取 Episode（强制 IsVirtualItem=false 并硬过滤 Virtual / IsMissing）。
		eq := url.Values{}
		eq.Set("IncludeItemTypes", "Episode")
		eq.Set("Recursive", "true")
		eq.Set("IsVirtualItem", "false")
		eq.Set("Fields", "ProviderIds,Path,MediaSources,MediaStreams,ParentIndexNumber,IndexNumber,SeriesId,LocationType,IsMissing,Size")
		if parentID != "" {
			eq.Set("ParentId", parentID)
		}
		episodeItems, err := c.fetchPagedItems(ctx, kind, baseURL, apiKey, eq)
		if err != nil {
			return MediaServerInventorySnapshot{}, err
		}
		for _, ep := range episodeItems {
			if IsVirtualOrMissingItem(ep) {
				continue
			}
			seriesID := asTrimmedString(ep["SeriesId"])
			series, ok := seriesByID[seriesID]
			if !ok {
				continue
			}
			seasonNum, okS := parseIntValue(ep["ParentIndexNumber"])
			epNum, okE := parseIntValue(ep["IndexNumber"])
			if !okS || !okE || epNum <= 0 {
				continue
			}
			itemID := asTrimmedString(ep["Id"])
			if itemID != "" {
				if _, dup := seenEpisodes[itemID]; dup {
					continue
				}
				seenEpisodes[itemID] = struct{}{}
			}
			series.Episodes = append(series.Episodes, MediaServerEpisodeEntry{
				ItemID:        itemID,
				SeasonNumber:  seasonNum,
				EpisodeNumber: epNum,
				Path:          asTrimmedString(ep["Path"]),
				Quality:       ExtractQualityFromMediaItem(ep),
			})
			episodeCount++
		}

		// 3. 拉取 Movie（强制 IsVirtualItem=false 并硬过滤 Virtual / IsMissing）。
		mq := url.Values{}
		mq.Set("IncludeItemTypes", "Movie")
		mq.Set("Recursive", "true")
		mq.Set("IsVirtualItem", "false")
		mq.Set("Fields", "ProviderIds,Path,MediaSources,MediaStreams,ProductionYear,LocationType,IsMissing,Size")
		if parentID != "" {
			mq.Set("ParentId", parentID)
		}
		movieItems, err := c.fetchPagedItems(ctx, kind, baseURL, apiKey, mq)
		if err != nil {
			return MediaServerInventorySnapshot{}, err
		}
		for _, mv := range movieItems {
			if IsVirtualOrMissingItem(mv) {
				continue
			}
			itemID := asTrimmedString(mv["Id"])
			tmdbID := ExtractTMDBIDFromProviderIds(mv["ProviderIds"])
			if itemID == "" || tmdbID <= 0 {
				continue
			}
			year, _ := parseIntValue(mv["ProductionYear"])
			moviesByID[itemID] = MediaServerMovieInventory{
				ServerKind: kind,
				ItemID:     itemID,
				Title:      asTrimmedString(mv["Name"]),
				Year:       year,
				TMDBID:     tmdbID,
				Path:       asTrimmedString(mv["Path"]),
				Quality:    ExtractQualityFromMediaItem(mv),
			}
		}
	}

	seriesList := make([]MediaServerSeriesInventory, 0, len(seriesByID))
	for _, s := range seriesByID {
		seriesList = append(seriesList, *s)
	}
	movieList := make([]MediaServerMovieInventory, 0, len(moviesByID))
	for _, m := range moviesByID {
		movieList = append(movieList, m)
	}

	now := time.Now()
	if c.Now != nil {
		now = c.Now()
	}
	return MediaServerInventorySnapshot{
		ServerKind:   kind,
		ScannedAt:    now.UTC().Format(time.RFC3339),
		SeriesCount:  len(seriesList),
		EpisodeCount: episodeCount,
		MovieCount:   len(movieList),
		Series:       seriesList,
		Movies:       movieList,
	}, nil
}

// EvaluateAudit 执行真实库存缺集差集计算与画质洗版评估。
func EvaluateAudit(
	cfg MediaServerAuditConfig,
	inventories []MediaServerInventorySnapshot,
	fetchSeasons func(tmdbID int) ([]TMDBSeasonFact, error),
	existingStates map[string]AuditExistingState,
	now time.Time,
) AuditEvaluationResult {
	bufferDays := cfg.AirDateBufferDays
	if bufferDays < 0 {
		bufferDays = 0
	}
	cutoff := now.Add(-time.Duration(bufferDays) * 24 * time.Hour)
	maxCap := cfg.MaxEnqueuePerRun
	if maxCap <= 0 {
		maxCap = defaultAuditMaxEnqueuePerRun
	}
	targetMinRank := cfg.UpgradeTargetMinRank
	if targetMinRank <= 0 {
		targetMinRank = defaultAuditUpgradeMinRank
	}

	tmdbCache := make(map[int][]TMDBSeasonFact)
	loadSeasons := func(tmdbID int) []TMDBSeasonFact {
		if cached, ok := tmdbCache[tmdbID]; ok {
			return cached
		}
		if fetchSeasons == nil {
			return nil
		}
		loaded, err := fetchSeasons(tmdbID)
		if err != nil {
			tmdbCache[tmdbID] = nil
			return nil
		}
		tmdbCache[tmdbID] = loaded
		return loaded
	}

	res := AuditEvaluationResult{
		ServersScanned:        []MediaServerAuditKind{},
		MissingFindings:       []MissingSeasonFinding{},
		UpgradeFindings:       []QualityUpgradeFinding{},
		SuggestedMissingQueue: []MissingSeasonFinding{},
		SuggestedUpgradeQueue: []QualityUpgradeFinding{},
	}
	seenServer := make(map[MediaServerAuditKind]bool)

	for _, inv := range inventories {
		if !seenServer[inv.ServerKind] {
			seenServer[inv.ServerKind] = true
			res.ServersScanned = append(res.ServersScanned, inv.ServerKind)
		}
		res.SeriesScanned += inv.SeriesCount
		res.EpisodesScanned += inv.EpisodeCount
		res.MoviesScanned += inv.MovieCount

		for _, show := range inv.Series {
			presentBySeason := make(map[int][]MediaServerEpisodeEntry)
			for _, ep := range show.Episodes {
				if !cfg.IncludeSpecials && ep.SeasonNumber == 0 {
					continue
				}
				presentBySeason[ep.SeasonNumber] = append(presentBySeason[ep.SeasonNumber], ep)
			}

			// 1. 缺集差集计算。
			for _, sf := range loadSeasons(show.TMDBID) {
				if sf.SeasonNumber < 0 || (!cfg.IncludeSpecials && sf.SeasonNumber == 0) {
					continue
				}
				airedSet := make(map[int]bool)
				for _, ep := range sf.Episodes {
					if ep.EpisodeNumber <= 0 {
						continue
					}
					airTime, ok := parseAirDateUTC(ep.AirDate)
					if !ok || airTime.After(cutoff) {
						continue
					}
					airedSet[ep.EpisodeNumber] = true
				}
				if len(airedSet) == 0 {
					continue
				}
				aired := sortedKeys(airedSet)
				presentEntries := presentBySeason[sf.SeasonNumber]
				presentSet := make(map[int]bool, len(presentEntries))
				for _, pe := range presentEntries {
					presentSet[pe.EpisodeNumber] = true
				}
				present := make([]int, 0)
				missing := make([]int, 0)
				for _, num := range aired {
					if presentSet[num] {
						present = append(present, num)
					} else {
						missing = append(missing, num)
					}
				}
				if len(missing) == 0 {
					continue
				}
				isFullMissing := len(presentEntries) == 0
				itemKey := fmt.Sprintf("%s:missing:tv:%d:S%02d", inv.ServerKind, show.TMDBID, sf.SeasonNumber)
				sig := auditSHA256Hex(itemKey + ":" + joinInts(aired))
				prior, hasPrior := existingStates[itemKey]
				alreadyProcessed := hasPrior && prior.Signature == sig && prior.Status == "enqueued"
				eligible := !alreadyProcessed && (!isFullMissing || cfg.IncludeFullSeasonMissing)
				note := ""
				if isFullMissing && !cfg.IncludeFullSeasonMissing {
					note = "整季缺失（默认仅记录，不自动入队）"
				}
				status := "pending"
				if alreadyProcessed {
					status = "enqueued"
				}
				res.MissingFindings = append(res.MissingFindings, MissingSeasonFinding{
					ItemKey:                itemKey,
					ServerKind:             inv.ServerKind,
					MediaType:              "tv",
					TMDBID:                 show.TMDBID,
					Title:                  show.Title,
					Year:                   show.Year,
					SeasonNumber:           sf.SeasonNumber,
					AiredEpisodes:          aired,
					PresentEpisodes:        present,
					MissingEpisodes:        missing,
					IsFullSeasonMissing:    isFullMissing,
					Signature:              sig,
					AlreadyProcessed:       alreadyProcessed,
					EligibleForAutoEnqueue: eligible,
					Status:                 status,
					LastWorkflowRunID:      prior.LastWorkflowRunID,
					Note:                   note,
				})
			}

			// 2. 剧集画质洗版检测。
			if cfg.UpgradeEnabled {
				seasonNums := make([]int, 0, len(presentBySeason))
				for sn := range presentBySeason {
					seasonNums = append(seasonNums, sn)
				}
				sort.Ints(seasonNums)
				for _, sn := range seasonNums {
					entries := presentBySeason[sn]
					low := make([]MediaServerEpisodeEntry, 0)
					minRank := 0
					var totalSize int64
					reasonSet := make(map[string]bool)
					isProtected := false
					for _, ep := range entries {
						if ep.Quality.ResolutionRank > 0 && ep.Quality.ResolutionRank < targetMinRank {
							low = append(low, ep)
							if minRank == 0 || ep.Quality.ResolutionRank < minRank {
								minRank = ep.Quality.ResolutionRank
							}
							totalSize += ep.Quality.SizeBytes
							if ep.Quality.Protected {
								isProtected = true
							}
							for _, r := range ep.Quality.ProtectionReasons {
								reasonSet[r] = true
							}
						}
					}
					if len(low) == 0 {
						continue
					}
					codeSet := make(map[string]bool, len(low))
					for _, ep := range low {
						codeSet[fmt.Sprintf("S%02dE%02d", sn, ep.EpisodeNumber)] = true
					}
					codes := sortedStringKeys(codeSet)
					reasons := sortedStringKeys(reasonSet)
					itemKey := fmt.Sprintf("%s:upgrade:tv:%d:S%02d", inv.ServerKind, show.TMDBID, sn)
					sig := auditSHA256Hex(fmt.Sprintf("%s:%d->%d:%s", itemKey, minRank, targetMinRank, strings.Join(codes, ",")))
					prior, hasPrior := existingStates[itemKey]
					alreadyProcessed := hasPrior && prior.Signature == sig && prior.Status == "enqueued"
					allowDeleteOld := !isProtected && cfg.UpgradeDeleteOldOnSuccess
					note := ""
					if isProtected {
						note = fmt.Sprintf("命中保护（%s），永不自动删除旧文件", strings.Join(reasons, "、"))
					}
					status := "pending"
					if alreadyProcessed {
						status = "enqueued"
					}
					res.UpgradeFindings = append(res.UpgradeFindings, QualityUpgradeFinding{
						ItemKey:                itemKey,
						ServerKind:             inv.ServerKind,
						MediaType:              "tv",
						TMDBID:                 show.TMDBID,
						Title:                  show.Title,
						Year:                   show.Year,
						SeasonNumber:           sn,
						EpisodeCodes:           codes,
						CurrentMinResolution:   ResolutionLabelForRank(minRank),
						CurrentMinRank:         minRank,
						TargetMinResolution:    ResolutionLabelForRank(targetMinRank),
						TargetMinRank:          targetMinRank,
						TotalSizeBytes:         totalSize,
						Protected:              isProtected,
						ProtectionReasons:      reasons,
						AllowAutoDeleteOld:     allowDeleteOld,
						Signature:              sig,
						AlreadyProcessed:       alreadyProcessed,
						EligibleForAutoEnqueue: !alreadyProcessed,
						Status:                 status,
						LastWorkflowRunID:      prior.LastWorkflowRunID,
						Note:                   note,
					})
				}
			}
		}

		// 3. 电影画质洗版检测。
		if cfg.UpgradeEnabled {
			for _, mv := range inv.Movies {
				rank := mv.Quality.ResolutionRank
				if rank <= 0 || rank >= targetMinRank {
					continue
				}
				itemKey := fmt.Sprintf("%s:upgrade:movie:%d", inv.ServerKind, mv.TMDBID)
				sig := auditSHA256Hex(fmt.Sprintf("%s:%d->%d:%d", itemKey, rank, targetMinRank, mv.Quality.SizeBytes))
				prior, hasPrior := existingStates[itemKey]
				alreadyProcessed := hasPrior && prior.Signature == sig && prior.Status == "enqueued"
				allowDeleteOld := !mv.Quality.Protected && cfg.UpgradeDeleteOldOnSuccess
				note := ""
				if mv.Quality.Protected {
					note = fmt.Sprintf("命中保护（%s），永不自动删除旧文件", strings.Join(mv.Quality.ProtectionReasons, "、"))
				}
				status := "pending"
				if alreadyProcessed {
					status = "enqueued"
				}
				res.UpgradeFindings = append(res.UpgradeFindings, QualityUpgradeFinding{
					ItemKey:                itemKey,
					ServerKind:             inv.ServerKind,
					MediaType:              "movie",
					TMDBID:                 mv.TMDBID,
					Title:                  mv.Title,
					Year:                   mv.Year,
					EpisodeCodes:           []string{"MOVIE"},
					CurrentMinResolution:   ResolutionLabelForRank(rank),
					CurrentMinRank:         rank,
					TargetMinResolution:    ResolutionLabelForRank(targetMinRank),
					TargetMinRank:          targetMinRank,
					TotalSizeBytes:         mv.Quality.SizeBytes,
					Protected:              mv.Quality.Protected,
					ProtectionReasons:      mv.Quality.ProtectionReasons,
					AllowAutoDeleteOld:     allowDeleteOld,
					Signature:              sig,
					AlreadyProcessed:       alreadyProcessed,
					EligibleForAutoEnqueue: !alreadyProcessed,
					Status:                 status,
					LastWorkflowRunID:      prior.LastWorkflowRunID,
					Note:                   note,
				})
			}
		}
	}

	sort.Slice(res.MissingFindings, func(i, j int) bool {
		if res.MissingFindings[i].IsFullSeasonMissing != res.MissingFindings[j].IsFullSeasonMissing {
			return !res.MissingFindings[i].IsFullSeasonMissing
		}
		if res.MissingFindings[i].Title != res.MissingFindings[j].Title {
			return res.MissingFindings[i].Title < res.MissingFindings[j].Title
		}
		return res.MissingFindings[i].SeasonNumber < res.MissingFindings[j].SeasonNumber
	})

	sort.Slice(res.UpgradeFindings, func(i, j int) bool {
		if res.UpgradeFindings[i].Protected != res.UpgradeFindings[j].Protected {
			return !res.UpgradeFindings[i].Protected
		}
		if res.UpgradeFindings[i].CurrentMinRank != res.UpgradeFindings[j].CurrentMinRank {
			return res.UpgradeFindings[i].CurrentMinRank < res.UpgradeFindings[j].CurrentMinRank
		}
		return res.UpgradeFindings[i].Title < res.UpgradeFindings[j].Title
	})

	for _, mf := range res.MissingFindings {
		if mf.EligibleForAutoEnqueue && len(res.SuggestedMissingQueue) < maxCap {
			res.SuggestedMissingQueue = append(res.SuggestedMissingQueue, mf)
		}
	}
	remaining := maxCap - len(res.SuggestedMissingQueue)
	if remaining < 0 {
		remaining = 0
	}
	for _, uf := range res.UpgradeFindings {
		if uf.EligibleForAutoEnqueue && len(res.SuggestedUpgradeQueue) < remaining {
			res.SuggestedUpgradeQueue = append(res.SuggestedUpgradeQueue, uf)
		}
	}
	return res
}

// AuditEnqueueItemOutcome 表示单条审计任务入队结果。
type AuditEnqueueItemOutcome struct {
	ItemKey       string `json:"itemKey"`
	Kind          string `json:"kind"` // missing / upgrade
	Title         string `json:"title"`
	WorkflowRunID string `json:"workflowRunId,omitempty"`
	Reason        string `json:"reason,omitempty"`
}

// AuditEnqueueResult 汇总本轮入队结果。
type AuditEnqueueResult struct {
	Enqueued []AuditEnqueueItemOutcome `json:"enqueued"`
	Skipped  []AuditEnqueueItemOutcome `json:"skipped"`
	Failed   []AuditEnqueueItemOutcome `json:"failed"`
}

// AuditUpgradeHooks 注入画质洗版入队时的留言创建、队列投递与跳过撤回回调。
type AuditUpgradeHooks struct {
	CreateMessage func(ctx context.Context, accountID string, item QualityUpgradeFinding, deleteOldOnSuccess bool) (messageID string, err error)
	QueueReplace  func(ctx context.Context, accountID string, item QualityUpgradeFinding) (queued bool, workflowRunID string, skipReason string, err error)
	// OnSkipWithdrawMessage 当洗版被跳过时回调，用于撤回刚创建的孤立留言。
	OnSkipWithdrawMessage func(ctx context.Context, accountID string, messageID string) error
}

// AuditEnqueueCoordinator 提供账号级入队互斥锁、签名去重、单轮上限与跳过撤回留言保护。
type AuditEnqueueCoordinator struct {
	RehearsalMode bool

	mu         sync.Mutex
	accountMu  map[string]*sync.Mutex
	signatures map[string]map[string]AuditExistingState // accountID -> itemKey -> state
}

// NewAuditEnqueueCoordinator 创建审计入队协调器。
func NewAuditEnqueueCoordinator(rehearsalMode bool) *AuditEnqueueCoordinator {
	return &AuditEnqueueCoordinator{
		RehearsalMode: rehearsalMode,
		accountMu:     make(map[string]*sync.Mutex),
		signatures:    make(map[string]map[string]AuditExistingState),
	}
}

func (c *AuditEnqueueCoordinator) lockAccount(accountID string) func() {
	c.mu.Lock()
	m, ok := c.accountMu[accountID]
	if !ok {
		m = &sync.Mutex{}
		c.accountMu[accountID] = m
	}
	c.mu.Unlock()
	m.Lock()
	return m.Unlock
}

// EnqueueUpgrades 在账号级互斥锁下批量投递画质洗版任务。
// 跳过时必定调用 OnSkipWithdrawMessage 撤回孤立留言；PT/ASS/特效字幕强制禁止删旧。
func (c *AuditEnqueueCoordinator) EnqueueUpgrades(
	ctx context.Context,
	accountID string,
	cfg MediaServerAuditConfig,
	items []QualityUpgradeFinding,
	hooks AuditUpgradeHooks,
) (AuditEnqueueResult, error) {
	if c.RehearsalMode || os.Getenv("MEDIA_TRACK_REHEARSAL") == "1" {
		return AuditEnqueueResult{}, ErrAuditRehearsalForbidden
	}
	acc := strings.TrimSpace(accountID)
	if acc == "" {
		acc = "acct_default"
	}
	unlock := c.lockAccount(acc)
	defer unlock()

	maxPerRun := cfg.MaxEnqueuePerRun
	if maxPerRun <= 0 {
		maxPerRun = defaultAuditMaxEnqueuePerRun
	}
	budget := maxPerRun
	result := AuditEnqueueResult{
		Enqueued: []AuditEnqueueItemOutcome{},
		Skipped:  []AuditEnqueueItemOutcome{},
		Failed:   []AuditEnqueueItemOutcome{},
	}

	for _, item := range items {
		c.mu.Lock()
		prior := c.signatures[acc][item.ItemKey]
		c.mu.Unlock()
		if item.AlreadyProcessed || (prior.Signature == item.Signature && prior.Status == "enqueued") {
			result.Skipped = append(result.Skipped, AuditEnqueueItemOutcome{
				ItemKey: item.ItemKey,
				Kind:    "upgrade",
				Title:   item.Title,
				Reason:  "该洗版签名已入队过，跳过重复入队",
			})
			continue
		}
		if budget <= 0 {
			result.Skipped = append(result.Skipped, AuditEnqueueItemOutcome{
				ItemKey: item.ItemKey,
				Kind:    "upgrade",
				Title:   item.Title,
				Reason:  fmt.Sprintf("已达到单轮入队上限（%d）", maxPerRun),
			})
			continue
		}

		// 安全铁律：PT 或 ASS/SSA 特效字幕受保护文件强制禁止自动删除旧文件。
		deleteOldOnSuccess := cfg.UpgradeDeleteOldOnSuccess && item.AllowAutoDeleteOld && !item.Protected
		messageID := ""
		if hooks.CreateMessage != nil {
			mid, err := hooks.CreateMessage(ctx, acc, item, deleteOldOnSuccess)
			if err != nil {
				result.Failed = append(result.Failed, AuditEnqueueItemOutcome{
					ItemKey: item.ItemKey,
					Kind:    "upgrade",
					Title:   item.Title,
					Reason:  err.Error(),
				})
				continue
			}
			messageID = mid
		}

		if hooks.QueueReplace == nil {
			if messageID != "" && hooks.OnSkipWithdrawMessage != nil {
				_ = hooks.OnSkipWithdrawMessage(ctx, acc, messageID)
			}
			result.Skipped = append(result.Skipped, AuditEnqueueItemOutcome{
				ItemKey: item.ItemKey,
				Kind:    "upgrade",
				Title:   item.Title,
				Reason:  "未注入洗版入队执行器",
			})
			continue
		}

		queued, runID, skipReason, err := hooks.QueueReplace(ctx, acc, item)
		if err != nil {
			if messageID != "" && hooks.OnSkipWithdrawMessage != nil {
				_ = hooks.OnSkipWithdrawMessage(ctx, acc, messageID)
			}
			result.Failed = append(result.Failed, AuditEnqueueItemOutcome{
				ItemKey: item.ItemKey,
				Kind:    "upgrade",
				Title:   item.Title,
				Reason:  err.Error(),
			})
			continue
		}
		if !queued {
			if messageID != "" && hooks.OnSkipWithdrawMessage != nil {
				_ = hooks.OnSkipWithdrawMessage(ctx, acc, messageID)
			}
			if skipReason == "" {
				skipReason = "当前作品已有活跃任务或未在追踪队列中"
			}
			result.Skipped = append(result.Skipped, AuditEnqueueItemOutcome{
				ItemKey: item.ItemKey,
				Kind:    "upgrade",
				Title:   item.Title,
				Reason:  skipReason,
			})
			continue
		}

		c.mu.Lock()
		if c.signatures[acc] == nil {
			c.signatures[acc] = make(map[string]AuditExistingState)
		}
		c.signatures[acc][item.ItemKey] = AuditExistingState{
			Signature:         item.Signature,
			Status:            "enqueued",
			LastWorkflowRunID: runID,
		}
		c.mu.Unlock()
		budget--
		result.Enqueued = append(result.Enqueued, AuditEnqueueItemOutcome{
			ItemKey:       item.ItemKey,
			Kind:          "upgrade",
			Title:         item.Title,
			WorkflowRunID: runID,
		})
	}
	return result, nil
}

func serverLabel(kind MediaServerAuditKind) string {
	if kind == AuditServerJellyfin {
		return "Jellyfin"
	}
	return "Emby"
}

func parseAirDateUTC(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if len(s) < 10 {
		return time.Time{}, false
	}
	t, err := time.Parse("2006-01-02", s[:10])
	if err != nil {
		return time.Time{}, false
	}
	return t.UTC(), true
}

func auditSHA256Hex(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func joinInts(nums []int) string {
	parts := make([]string, len(nums))
	for i, n := range nums {
		parts[i] = strconv.Itoa(n)
	}
	return strings.Join(parts, ",")
}

func sortedKeys(m map[int]bool) []int {
	out := make([]int, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Ints(out)
	return out
}

func sortedStringKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func parseIntValue(v any) (int, bool) {
	n, ok := parseInt64Value(v)
	if !ok {
		return 0, false
	}
	return int(n), true
}

func parseInt64Value(v any) (int64, bool) {
	switch x := v.(type) {
	case int:
		return int64(x), true
	case int64:
		return x, true
	case float64:
		return int64(x), true
	case string:
		s := strings.TrimSpace(x)
		if s == "" {
			return 0, false
		}
		n, err := strconv.ParseInt(s, 10, 64)
		if err != nil {
			return 0, false
		}
		return n, true
	default:
		return 0, false
	}
}
