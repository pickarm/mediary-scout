package acquisition

import (
	"context"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/pickarm/mediary-scout/v2/internal/engine"
)

// SelectionPreference 通用选源偏好（与老库 selection-preference 语义对齐）。
type SelectionPreference struct {
	PreferredLanguage string `json:"preferredLanguage"` // zh | en | ja | any
	MinResolution     int    `json:"minResolution"`     // 0..5（1=480p .. 5=4320p）
	MaxResolution     int    `json:"maxResolution"`
	PreferHDR         bool   `json:"preferHdr"`
	PreferDolbyVision bool   `json:"preferDolbyVision"`
	PreferChineseSub  bool   `json:"preferChineseSub"`
	PreferPTGroup     bool   `json:"preferPtGroup"`
}

// TransferFilter 转存体积上下限与排除词硬过滤规则。
type TransferFilter struct {
	Enabled      bool     `json:"enabled"`
	MinSizeBytes int64    `json:"minSizeBytes"`
	MaxSizeBytes int64    `json:"maxSizeBytes"`
	ExcludeWords []string `json:"excludeWords"`
}

// Candidate 待评估与转存的资源候选。
type Candidate struct {
	ID         string `json:"id"`
	Title      string `json:"title"`
	DriveType  string `json:"driveType"` // 115 | quark | uc | guangya | tianyi | 123 | magnet
	URL        string `json:"url"`
	ShareCode  string `json:"shareCode,omitempty"`
	SourceName string `json:"sourceName"`
	SizeBytes  int64  `json:"sizeBytes"`
	UnlockCost int    `json:"unlockCost,omitempty"`
	NeedUnlock bool   `json:"needUnlock,omitempty"`
	// 确定性词法分析结果
	Parsed engine.ParsedMedia `json:"parsed"`
	Score  int                `json:"score"`
	Reason string             `json:"reason,omitempty"`
}

// FileFilterVerdict 单文件转存硬过滤裁决结果。
type FileFilterVerdict struct {
	Allowed bool   `json:"allowed"`
	Reason  string `json:"reason,omitempty"`
}

// FilterTransferFile 执行体积上下限与排除词硬过滤（零大模型微秒级拦截）。
func FilterTransferFile(name string, sizeBytes int64, filter TransferFilter) FileFilterVerdict {
	if !filter.Enabled {
		return FileFilterVerdict{Allowed: true}
	}
	lower := strings.ToLower(name)
	for _, w := range filter.ExcludeWords {
		tw := strings.ToLower(strings.TrimSpace(w))
		if tw != "" && strings.Contains(lower, tw) {
			return FileFilterVerdict{Allowed: false, Reason: fmt.Sprintf("命中排除词「%s」", w)}
		}
	}
	if sizeBytes > 0 {
		if filter.MinSizeBytes > 0 && sizeBytes < filter.MinSizeBytes {
			return FileFilterVerdict{Allowed: false, Reason: fmt.Sprintf("文件体积低于下限 (%d < %d)", sizeBytes, filter.MinSizeBytes)}
		}
		if filter.MaxSizeBytes > 0 && sizeBytes > filter.MaxSizeBytes {
			return FileFilterVerdict{Allowed: false, Reason: fmt.Sprintf("文件体积超出上限 (%d > %d)", sizeBytes, filter.MaxSizeBytes)}
		}
	}
	return FileFilterVerdict{Allowed: true}
}

// DeadLinkTracker 死链冷却与永久拉黑（软死链默认 24 小时 TTL）。
type DeadLinkTracker struct {
	mu      sync.RWMutex
	entries map[string]deadEntry
}

type deadEntry struct {
	reason    string
	permanent bool
	expiresAt time.Time
}

func NewDeadLinkTracker() *DeadLinkTracker {
	return &DeadLinkTracker{entries: make(map[string]deadEntry)}
}

func (d *DeadLinkTracker) Record(key, reason string, permanent bool, ttl time.Duration, now time.Time) {
	if key == "" {
		return
	}
	if !permanent && ttl <= 0 {
		ttl = 24 * time.Hour
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if cur, ok := d.entries[key]; ok {
		if cur.permanent || (!cur.expiresAt.IsZero() && now.Before(cur.expiresAt)) {
			return // 永久或未过期的软死链保持幂等
		}
	}
	e := deadEntry{reason: reason, permanent: permanent}
	if !permanent {
		e.expiresAt = now.Add(ttl)
	}
	d.entries[key] = e
}

func (d *DeadLinkTracker) IsDead(key string, now time.Time) (bool, string) {
	d.mu.RLock()
	e, ok := d.entries[key]
	d.mu.RUnlock()
	if !ok {
		return false, ""
	}
	if e.permanent || now.Before(e.expiresAt) {
		return true, e.reason
	}
	return false, ""
}

// RankCandidates 确定性规则引擎前置评分（利用单遍零分配词法器，90%+ 常规候选零大模型 < 1ms 秒判）。
// 返回排好序的候选列表，以及是否需要唤醒 AI 大模型兜底判定。
func RankCandidates(
	candidates []Candidate,
	targetSeason int,
	targetEpisodes []int,
	pref SelectionPreference,
	dead *DeadLinkTracker,
	now time.Time,
	assumeChineseSubs bool,
) (ranked []Candidate, needAI bool) {
	wantEp := make(map[int]bool, len(targetEpisodes))
	for _, ep := range targetEpisodes {
		wantEp[ep] = true
	}

	out := make([]Candidate, 0, len(candidates))
	for _, c := range candidates {
		if dead != nil {
			if isDead, _ := dead.IsDead(c.URL, now); isDead {
				continue
			}
		}
		p := engine.ParseMediaName(c.Title)
		c.Parsed = p
		score := engine.QualityScore(p)

		// 分辨率偏好
		if pref.MinResolution > 0 && p.Resolution > 0 && p.Resolution < pref.MinResolution {
			score -= 80
		}
		if pref.MaxResolution > 0 && p.Resolution > pref.MaxResolution {
			score -= 40
		}
		if pref.PreferHDR && p.HDR {
			score += 30
		}
		if pref.PreferDolbyVision && p.DolbyVision {
			score += 35
		}
		if pref.PreferPTGroup && p.IsPTGroup {
			score += 45
		}
		hasZH := false
		for _, l := range p.SubLangs {
			if l == "chs" || l == "cht" || l == "bilingual" {
				hasZH = true
				break
			}
		}
		if pref.PreferChineseSub && (hasZH || (assumeChineseSubs && hasChineseRune(c.Title))) {
			score += 35
		}

		// 季集匹配度加权
		if targetSeason > 0 && p.Season > 0 {
			if p.Season == targetSeason {
				score += 100
			} else {
				score -= 200
			}
		}
		if len(wantEp) > 0 && len(p.Episodes) > 0 {
			matched := 0
			for _, ep := range p.Episodes {
				if wantEp[ep] {
					matched++
				}
			}
			score += matched * 40
		}

		// 免费免解锁资源略优于需扣积分资源
		if !c.NeedUnlock || c.UnlockCost == 0 {
			score += 15
		} else {
			score -= c.UnlockCost
		}

		c.Score = score
		c.Reason = fmt.Sprintf("规则分=%d(画质=%d,HDR=%v,PT=%v)", score, p.Resolution, p.HDR, p.IsPTGroup)
		out = append(out, c)
	}

	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Score != out[j].Score {
			return out[i].Score > out[j].Score
		}
		return out[i].SizeBytes > out[j].SizeBytes
	})

	// 若最高分明显领先且画质/季集确定，零大模型直接拍板；否则唤醒 AI 兜底。
	if len(out) == 0 {
		return out, false
	}
	if len(out) == 1 && out[0].Score >= 80 {
		return out, false
	}
	if len(out) >= 2 && out[0].Score >= 120 && out[0].Score-out[1].Score >= 30 {
		return out, false
	}
	return out, true
}

// DriveMutex 保证同一网盘账号同一时刻仅执行一个写任务（非网盘准备任务可自由并发），并支持等待期间响应上下文取消。
type DriveMutex struct {
	mu    sync.Mutex
	locks map[string]chan struct{}
}

func NewDriveMutex() *DriveMutex {
	return &DriveMutex{locks: make(map[string]chan struct{})}
}

func (dm *DriveMutex) WithLock(ctx context.Context, driveID string, fn func() error) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	dm.mu.Lock()
	ch, ok := dm.locks[driveID]
	if !ok {
		ch = make(chan struct{}, 1)
		dm.locks[driveID] = ch
	}
	dm.mu.Unlock()

	select {
	case ch <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() { <-ch }()

	if err := ctx.Err(); err != nil {
		return err
	}
	return fn()
}

var specialSubFormatRe = regexp.MustCompile(`(?i)\b(?:ass|ssa)\b`)

// ShouldProtectOldVersion 洗版时严格保护 PT 官组、ASS/SSA 与特效字幕旧文件，绝不自动删除。
func ShouldProtectOldVersion(fileName string, subtitleTitles []string) (protected bool, reason string) {
	p := engine.ParseMediaName(fileName)
	if p.IsPTGroup {
		return true, fmt.Sprintf("命中 PT 官组（%s），禁止自动删旧", p.ReleaseGroup)
	}
	if p.SpecialSub {
		return true, "包含 ASS/SSA/特效字幕特征，禁止自动删旧"
	}
	lowerName := strings.ToLower(fileName)
	if strings.Contains(lowerName, ".ass") || strings.Contains(lowerName, ".ssa") || strings.Contains(fileName, "特效") {
		return true, "包含 ASS/SSA 或特效字幕，禁止自动删旧"
	}
	for _, st := range subtitleTitles {
		if specialSubFormatRe.MatchString(st) || strings.Contains(st, "特效") {
			return true, "媒体流含特效/ASS/SSA 字幕，禁止自动删旧"
		}
	}
	return false, ""
}

// ExtractShareCode 从分享文本中自动提取网盘提取码（兼容“提取码: abcd”/“密码 abcd”/?pwd=abcd）。
var shareCodeRe = regexp.MustCompile(`(?i)(?:提取码|访问码|密码|pwd|pass(?:word)?)\s*[:：=]?\s*([a-zA-Z0-9]{4,8})`)

func ExtractShareCode(text string) string {
	m := shareCodeRe.FindStringSubmatch(text)
	if len(m) >= 2 {
		return m[1]
	}
	return ""
}

func hasChineseRune(s string) bool {
	for _, r := range s {
		if r >= 0x4E00 && r <= 0x9FFF {
			return true
		}
	}
	return false
}
