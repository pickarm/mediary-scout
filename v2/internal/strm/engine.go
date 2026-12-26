package strm

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	// StrmSentinelFilename STRM 根目录第一层物理防误删挂载暗哨文件名。
	StrmSentinelFilename = ".xunying-strm-mount-sentinel"
	sentinelMagic        = "xunying-strm-mount-sentinel"
	sentinelVersion      = 1

	// URLEncodingSegment 默认逐段 URL 编码。
	URLEncodingSegment = "segment"
	// URLEncodingRaw 保留原文路径。
	URLEncodingRaw = "raw"

	// ConflictKeepExisting 保留既有版本，忽略新来项。
	ConflictKeepExisting = "keep_existing"
	// ConflictReplace 使用新版本替换并清理旧文件。
	ConflictReplace = "replace"
	// ConflictKeepBoth 保留多版本共存（追加网盘标签避让）。
	ConflictKeepBoth = "keep_both"

	// DefaultDeleteBatchFuseCount 默认批量删片熔断阈值。
	DefaultDeleteBatchFuseCount = 10
	// DefaultAbortThresholdCount 默认整映射突空数量熔断阈值。
	DefaultAbortThresholdCount = 20
	// DefaultAbortThresholdRatio 默认整映射突空比例熔断阈值。
	DefaultAbortThresholdRatio = 0.5
)

var (
	videoExts = map[string]struct{}{
		".mkv": {}, ".mp4": {}, ".avi": {}, ".mov": {}, ".wmv": {},
		".flv": {}, ".m2ts": {}, ".ts": {}, ".iso": {}, ".rmvb": {},
		".webm": {}, ".mpg": {}, ".mpeg": {}, ".m4v": {},
	}
	subtitleExts = map[string]struct{}{
		".srt": {}, ".ass": {}, ".ssa": {}, ".sub": {}, ".idx": {}, ".vtt": {}, ".sup": {},
	}
	reEpisodeCode = regexp.MustCompile(`(?i)^(?:S\d+)?E?(\d+)$`)
	reQuality4K   = regexp.MustCompile(`(?i)(?:^|[\s._\-\[])(?:2160p|4k|uhd)(?:$|[\s._\-\]])`)
	reQuality1080 = regexp.MustCompile(`(?i)(?:^|[\s._\-\[])1080p(?:$|[\s._\-\]])`)
	reQuality720  = regexp.MustCompile(`(?i)(?:^|[\s._\-\[])720p(?:$|[\s._\-\]])`)
	reRemux       = regexp.MustCompile(`(?i)(?:^|[\s._\-\[])remux(?:$|[\s._\-\]])`)
	reBluRay      = regexp.MustCompile(`(?i)(?:^|[\s._\-\[])(?:bluray|blu-ray|bdrip)(?:$|[\s._\-\]])`)
	reWebDL       = regexp.MustCompile(`(?i)(?:^|[\s._\-\[])web-?dl(?:$|[\s._\-\]])`)
	reDV          = regexp.MustCompile(`(?i)(?:^|[\s._\-\[])(?:dv|dovi|dolby\.?vision)(?:$|[\s._\-\]])`)
	reHDR10Plus   = regexp.MustCompile(`(?i)(?:^|[\s._\-\[])hdr10\+(?:$|[\s._\-\]])`)
	reHDR         = regexp.MustCompile(`(?i)(?:^|[\s._\-\[])hdr(?:10)?(?:$|[\s._\-\]])`)
)

// IsVideoFileName 判断文件名是否为常见视频扩展名。
func IsVideoFileName(name string) bool {
	_, ok := videoExts[strings.ToLower(filepath.Ext(strings.TrimSpace(name)))]
	return ok
}

// IsSubtitleFileName 判断文件名是否为外挂字幕扩展名。
func IsSubtitleFileName(name string) bool {
	_, ok := subtitleExts[strings.ToLower(filepath.Ext(strings.TrimSpace(name)))]
	return ok
}

// HashStrmContent 计算 STRM 文本内容的 SHA-256 十六进制摘要。
func HashStrmContent(content string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(content)))
	return hex.EncodeToString(sum[:])
}

// ExtractQualityTag 从文件名提取常见清晰度与音画标签。
func ExtractQualityTag(fileName string) string {
	var tags []string
	switch {
	case reQuality4K.MatchString(fileName):
		tags = append(tags, "2160p")
	case reQuality1080.MatchString(fileName):
		tags = append(tags, "1080p")
	case reQuality720.MatchString(fileName):
		tags = append(tags, "720p")
	}
	switch {
	case reRemux.MatchString(fileName):
		tags = append(tags, "REMUX")
	case reBluRay.MatchString(fileName):
		tags = append(tags, "BluRay")
	case reWebDL.MatchString(fileName):
		tags = append(tags, "WEB-DL")
	}
	if reDV.MatchString(fileName) {
		tags = append(tags, "DV")
	}
	if reHDR10Plus.MatchString(fileName) {
		tags = append(tags, "HDR10+")
	} else if reHDR.MatchString(fileName) {
		tags = append(tags, "HDR")
	}
	return strings.Join(tags, " · ")
}

func normalizeForBoundary(abs string) string {
	if runtime.GOOS == "windows" {
		return strings.ToLower(abs)
	}
	return abs
}

func isWithinRoot(rootAbs, candAbs string) bool {
	rel, err := filepath.Rel(normalizeForBoundary(rootAbs), normalizeForBoundary(candAbs))
	if err != nil {
		return false
	}
	if rel == "." || rel == "" {
		return true
	}
	if filepath.IsAbs(rel) || rel == ".." {
		return false
	}
	return !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func isStrictlyInside(boundaryAbs, candAbs string) bool {
	if normalizeForBoundary(boundaryAbs) == normalizeForBoundary(candAbs) {
		return false
	}
	return isWithinRoot(boundaryAbs, candAbs)
}

func isInjectedAbsolute(seg string) bool {
	if filepath.IsAbs(seg) || strings.HasPrefix(seg, "/") || strings.HasPrefix(seg, "\\") {
		return true
	}
	if len(seg) >= 2 && ((seg[0] >= 'a' && seg[0] <= 'z') || (seg[0] >= 'A' && seg[0] <= 'Z')) && seg[1] == ':' {
		return true
	}
	return false
}

// ResolveSafeStrmPath 安全解析严格落在 strmRoot 内的路径，防穿越、绝对注入与符号链接逃逸。
func ResolveSafeStrmPath(strmRoot string, segments ...string) (string, error) {
	trimmedRoot := strings.TrimSpace(strmRoot)
	if trimmedRoot == "" || strings.ContainsRune(trimmedRoot, '\x00') || strings.ContainsAny(trimmedRoot, "\r\n") {
		return "", errors.New("STRM 根目录路径为空或包含非法字符")
	}
	rootAbs, err := filepath.Abs(trimmedRoot)
	if err != nil {
		return "", fmt.Errorf("解析 STRM 根目录失败：%w", err)
	}
	parts := make([]string, 0, len(segments))
	for _, raw := range segments {
		if strings.ContainsRune(raw, '\x00') || strings.ContainsAny(raw, "\r\n") {
			return "", errors.New("目标路径段包含非法控制字符")
		}
		if raw == "" {
			continue
		}
		if isInjectedAbsolute(raw) {
			return "", fmt.Errorf("检测到非法绝对路径注入：%s", raw)
		}
		for _, sub := range strings.FieldsFunc(raw, func(r rune) bool { return r == '/' || r == '\\' }) {
			if sub == "" || sub == "." {
				continue
			}
			if sub == ".." {
				return "", fmt.Errorf("检测到目录穿越路径段（..）：%s", raw)
			}
			if strings.Contains(sub, ":") {
				return "", fmt.Errorf("检测到非法冒号或盘符路径段：%s", raw)
			}
			parts = append(parts, sub)
		}
	}
	targetAbs := filepath.Join(append([]string{rootAbs}, parts...)...)
	if !isWithinRoot(rootAbs, targetAbs) {
		return "", fmt.Errorf("目标路径越出 STRM 根目录范围：%s", targetAbs)
	}
	if err := verifySymlinkContainment(rootAbs, targetAbs); err != nil {
		return "", err
	}
	return targetAbs, nil
}

func resolveEffectiveRealPath(p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	var suffix []string
	cursor := abs
	for {
		real, err := filepath.EvalSymlinks(cursor)
		if err == nil {
			for i := len(suffix) - 1; i >= 0; i-- {
				real = filepath.Join(real, suffix[i])
			}
			return real, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			// 若是悬空符号链接，手动读取链接目标检测越界
			if info, lErr := os.Lstat(cursor); lErr == nil && info.Mode()&os.ModeSymlink != 0 {
				linkTarget, rErr := os.Readlink(cursor)
				if rErr != nil {
					return "", rErr
				}
				parentReal, pErr := resolveEffectiveRealPath(filepath.Dir(cursor))
				if pErr != nil {
					return "", pErr
				}
				resolved := linkTarget
				if !filepath.IsAbs(resolved) {
					resolved = filepath.Join(parentReal, resolved)
				}
				resolved = filepath.Clean(resolved)
				for i := len(suffix) - 1; i >= 0; i-- {
					resolved = filepath.Join(resolved, suffix[i])
				}
				return resolved, nil
			}
			return "", err
		}
		parent := filepath.Dir(cursor)
		if parent == cursor {
			return abs, nil
		}
		suffix = append(suffix, filepath.Base(cursor))
		cursor = parent
	}
}

func verifySymlinkContainment(rootAbs, targetAbs string) error {
	realRoot, err := filepath.EvalSymlinks(rootAbs)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	realTarget, err := resolveEffectiveRealPath(targetAbs)
	if err != nil {
		return err
	}
	if !isWithinRoot(realRoot, realTarget) {
		return errors.New("检测到符号链接指向 STRM 根目录之外，已拦截")
	}
	return nil
}

// StrmURLOptions 定义 `.strm` 播放链接构造参数。
type StrmURLOptions struct {
	BaseURL       string
	PlayURLPrefix string
	OpenListPath  string
	EncodingMode  string // "segment" 或 "raw"
	Sign          string
}

// BuildStrmURL 构造 OpenList `.strm` 播放链接。
func BuildStrmURL(opts StrmURLOptions) (string, error) {
	normPath, err := NormalizeOpenListPath(opts.OpenListPath)
	if err != nil {
		return "", err
	}
	if normPath == "/" {
		return "", errors.New("OpenList 媒体文件路径不能为空或仅指向根目录")
	}
	var prefix, preservedQuery string
	if trimmed := strings.TrimSpace(opts.PlayURLPrefix); trimmed != "" {
		u, err := validatePlayPrefixURL(trimmed, "播放地址前缀")
		if err != nil {
			return "", err
		}
		cleanPath := strings.TrimRight(u.Path, "/")
		if cleanPath == "" {
			prefix = u.Scheme + "://" + u.Host + "/d"
		} else {
			prefix = u.Scheme + "://" + u.Host + cleanPath
		}
		preservedQuery = u.RawQuery
	} else {
		u, err := validatePlayPrefixURL(strings.TrimSpace(opts.BaseURL), "OpenList 服务地址")
		if err != nil {
			return "", err
		}
		cleanPath := strings.TrimRight(u.Path, "/")
		if strings.HasSuffix(cleanPath, "/d") {
			prefix = u.Scheme + "://" + u.Host + cleanPath
		} else {
			prefix = u.Scheme + "://" + u.Host + cleanPath + "/d"
		}
		preservedQuery = u.RawQuery
	}

	segs := strings.Split(strings.TrimPrefix(normPath, "/"), "/")
	mode := strings.ToLower(strings.TrimSpace(opts.EncodingMode))
	if mode == "" {
		mode = URLEncodingSegment
	}
	if mode == URLEncodingSegment {
		for i, seg := range segs {
			segs[i] = url.PathEscape(seg)
		}
	}
	playURL := prefix + "/" + strings.Join(segs, "/")
	if preservedQuery != "" {
		playURL += "?" + preservedQuery
	}
	if sign := strings.TrimSpace(opts.Sign); sign != "" {
		sep := "?"
		if strings.Contains(playURL, "?") {
			sep = "&"
		}
		playURL += sep + "sign=" + url.QueryEscape(sign)
	}
	return playURL, nil
}

func validatePlayPrefixURL(raw, label string) (*url.URL, error) {
	if raw == "" {
		return nil, fmt.Errorf("%s不能为空", label)
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("%s格式不正确，需以 http:// 或 https:// 开头", label)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("%s仅支持 http:// 或 https:// 协议", label)
	}
	if u.User != nil {
		return nil, fmt.Errorf("%s禁止内嵌账号密码", label)
	}
	if u.Fragment != "" {
		return nil, fmt.Errorf("%s请勿包含 # 片段", label)
	}
	return u, nil
}

// WriteFileAtomic 通过同目录临时文件 + Rename 原子写入文件。
func WriteFileAtomic(targetPath string, data []byte) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("创建目标目录失败：%w", err)
	}
	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	tmpPath := fmt.Sprintf("%s.%d.%s.tmp", targetPath, os.Getpid(), hex.EncodeToString(rnd[:]))
	if err := os.WriteFile(tmpPath, data, 0o644); err != nil {
		return fmt.Errorf("写入临时文件失败：%w", err)
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("原子替换目标文件失败：%w", err)
	}
	return nil
}

// WriteStrmFileAtomic 原子写入 `.strm` 文件；内容 SHA-256 一致时零冗余跳过不改 mtime。
func WriteStrmFileAtomic(localAbsPath, strmURL string) (written bool, shaHex string, err error) {
	content := strings.TrimSpace(strmURL)
	nextHash := HashStrmContent(content)
	if existing, rErr := os.ReadFile(localAbsPath); rErr == nil {
		if HashStrmContent(string(existing)) == nextHash {
			return false, nextHash, nil
		}
	} else if !errors.Is(rErr, os.ErrNotExist) {
		return false, "", rErr
	}
	if err := WriteFileAtomic(localAbsPath, []byte(content)); err != nil {
		return false, "", err
	}
	return true, nextHash, nil
}

// CleanupDeletedStrmArtifacts 删除失效 `.strm` 及同名附属文件，并按需向上清理空片目目录（严禁越界与触碰暗哨）。
// 可选参数 cleanupEmptyDirs 默认 true；传 false 时仅删除目标 `.strm` 文件，绝不向上清理目录。
func CleanupDeletedStrmArtifacts(strmRoot, mappingLocalSubpath, localStrmRelPath string, removeStrmItself bool, cleanupEmptyDirs ...bool) (removedFiles []string, removedDirs []string, err error) {
	shouldCleanupDirs := true
	if len(cleanupEmptyDirs) > 0 {
		shouldCleanupDirs = cleanupEmptyDirs[0]
	}
	rootAbs, err := filepath.Abs(strmRoot)
	if err != nil {
		return nil, nil, err
	}
	var mappingRootAbs string
	if shouldCleanupDirs {
		mappingRootAbs, err = ResolveSafeStrmPath(rootAbs, mappingLocalSubpath)
		if err != nil {
			return nil, nil, err
		}
	}
	strmAbs, err := ResolveSafeStrmPath(rootAbs, localStrmRelPath)
	if err != nil {
		return nil, nil, err
	}
	if removeStrmItself {
		if err := os.Remove(strmAbs); err == nil {
			removedFiles = append(removedFiles, strmAbs)
		} else if !errors.Is(err, os.ErrNotExist) {
			return removedFiles, removedDirs, err
		}
	}
	if !shouldCleanupDirs {
		return removedFiles, removedDirs, nil
	}
	parentDir := filepath.Dir(strmAbs)
	baseName := filepath.Base(strmAbs)
	stemLower := strings.ToLower(strings.TrimSuffix(baseName, filepath.Ext(baseName)))
	if entries, rErr := os.ReadDir(parentDir); rErr == nil {
		for _, e := range entries {
			if e.IsDir() || e.Name() == StrmSentinelFilename {
				continue
			}
			low := strings.ToLower(e.Name())
			if low == stemLower+".nfo" ||
				low == stemLower+"-thumb.jpg" || low == stemLower+"-thumb.png" ||
				(IsSubtitleFileName(e.Name()) && (strings.TrimSuffix(low, filepath.Ext(low)) == stemLower || strings.HasPrefix(low, stemLower+"."))) {
				p := filepath.Join(parentDir, e.Name())
				if os.Remove(p) == nil {
					removedFiles = append(removedFiles, p)
				}
			}
		}
	}
	cur := parentDir
	for isStrictlyInside(rootAbs, cur) && isStrictlyInside(mappingRootAbs, cur) {
		if dirHasStrm(cur) {
			break
		}
		entries, rErr := os.ReadDir(cur)
		if rErr != nil {
			break
		}
		for _, e := range entries {
			if e.Name() == StrmSentinelFilename || e.IsDir() {
				continue
			}
			ext := strings.ToLower(filepath.Ext(e.Name()))
			if ext == ".nfo" || ext == ".jpg" || ext == ".jpeg" || ext == ".png" || ext == ".webp" || IsSubtitleFileName(e.Name()) {
				p := filepath.Join(cur, e.Name())
				if os.Remove(p) == nil {
					removedFiles = append(removedFiles, p)
				}
			}
		}
		rem, rErr := os.ReadDir(cur)
		if rErr != nil || len(rem) > 0 {
			break
		}
		if os.Remove(cur) != nil {
			break
		}
		removedDirs = append(removedDirs, cur)
		cur = filepath.Dir(cur)
	}
	return removedFiles, removedDirs, nil
}

func dirHasStrm(dir string) bool {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(strings.ToLower(e.Name()), ".strm") {
			return true
		}
		if e.IsDir() && !strings.HasPrefix(e.Name(), ".") && dirHasStrm(filepath.Join(dir, e.Name())) {
			return true
		}
	}
	return false
}

// MountSentinelPayload 第一层物理防误删暗哨文件内容。
type MountSentinelPayload struct {
	Magic      string `json:"magic"`
	Version    int    `json:"version"`
	InstanceID string `json:"instanceId"`
	CreatedAt  string `json:"createdAt"`
}

// EnsureMountSentinel 确保 STRM 根目录存在有效的挂载暗哨文件。
func EnsureMountSentinel(strmRoot string, now time.Time) (string, bool, error) {
	rootAbs, err := filepath.Abs(strmRoot)
	if err != nil {
		return "", false, err
	}
	if err := os.MkdirAll(rootAbs, 0o755); err != nil {
		return "", false, err
	}
	p, err := ResolveSafeStrmPath(rootAbs, StrmSentinelFilename)
	if err != nil {
		return "", false, err
	}
	if healthy, _ := VerifyMountSentinel(rootAbs); healthy {
		return p, false, nil
	}
	var id [16]byte
	_, _ = rand.Read(id[:])
	payload := MountSentinelPayload{
		Magic:      sentinelMagic,
		Version:    sentinelVersion,
		InstanceID: hex.EncodeToString(id[:]),
		CreatedAt:  now.UTC().Format(time.RFC3339),
	}
	raw, _ := json.MarshalIndent(payload, "", "  ")
	if err := WriteFileAtomic(p, append(raw, '\n')); err != nil {
		return "", false, err
	}
	return p, true, nil
}

// VerifyMountSentinel 校验 STRM 根目录暗哨文件是否存在、为普通文件且格式有效。
func VerifyMountSentinel(strmRoot string) (bool, string) {
	rootAbs, err := filepath.Abs(strmRoot)
	if err != nil {
		return false, "STRM 根目录路径无效"
	}
	p, err := ResolveSafeStrmPath(rootAbs, StrmSentinelFilename)
	if err != nil {
		return false, err.Error()
	}
	st, err := os.Stat(rootAbs)
	if err != nil || !st.IsDir() {
		return false, "STRM 根目录不存在或挂载已断开"
	}
	fi, err := os.Lstat(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, fmt.Sprintf("挂载暗哨文件 %s 不存在，疑似挂载掉落或目录错配", StrmSentinelFilename)
		}
		return false, "读取挂载暗哨状态失败：" + err.Error()
	}
	if !fi.Mode().IsRegular() {
		return false, "挂载暗哨不是普通文件，拒绝放行"
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return false, "读取挂载暗哨失败：" + err.Error()
	}
	var payload MountSentinelPayload
	if err := json.Unmarshal(raw, &payload); err != nil {
		return false, "挂载暗哨内容损坏，拒绝放行"
	}
	if payload.Magic != sentinelMagic || payload.Version != sentinelVersion || strings.TrimSpace(payload.InstanceID) == "" {
		return false, "挂载暗哨校验标识不匹配，拒绝放行"
	}
	return true, ""
}

// DeleteSafetyAction 定义三层防误删闸门的最终动作。
type DeleteSafetyAction string

const (
	// DeleteActionAllow 安全放行执行删片/清理。
	DeleteActionAllow DeleteSafetyAction = "allow"
	// DeleteActionSuspendApproval 触发第二层批量阈值熔断，挂起待人工确认。
	DeleteActionSuspendApproval DeleteSafetyAction = "suspend_approval"
	// DeleteActionFuseAbort 触发第一层暗哨或第三层整映射突空熔断，立即中止。
	DeleteActionFuseAbort DeleteSafetyAction = "fuse_abort"
)

// DeleteSafetyInput 三层防误删安全闸门判定输入。
type DeleteSafetyInput struct {
	StrmRoot             string
	RootUnreachable      bool
	RootReturnedEmpty    bool
	TotalActive          int
	MissingCount         int
	RecentDeletedCount   int
	DeleteBatchFuseCount int
	AbortThresholdCount  int
	AbortThresholdRatio  float64
	SkipSentinelCheck    bool
}

// DeleteSafetyDecision 三层防误删安全闸门判定结论。
type DeleteSafetyDecision struct {
	Action       DeleteSafetyAction `json:"action"`
	TrippedLayer string             `json:"trippedLayer,omitempty"` // mount_sentinel | batch_threshold | mapping_empty_ratio
	Reason       string             `json:"reason,omitempty"`
	MissingRatio float64            `json:"missingRatio"`
}

// EvaluateDeleteSafety 执行三层防误删双向删片安全闸门判定：
// 1. 挂载暗哨校验（暗哨异常、根不可达或返回空直接熔断）；
// 2. 批量删片阈值熔断（超过 DeleteBatchFuseCount 挂起待人工确认）；
// 3. 整映射突空熔断（缺失数量超过 AbortThresholdCount 或比例超过 AbortThresholdRatio 立即中止同步）。
func EvaluateDeleteSafety(in DeleteSafetyInput) DeleteSafetyDecision {
	ratio := 0.0
	if in.TotalActive > 0 {
		ratio = float64(in.MissingCount) / float64(in.TotalActive)
	}

	// 第一层：挂载暗哨与根目录可达/非空校验
	if in.RootUnreachable {
		return DeleteSafetyDecision{
			Action:       DeleteActionFuseAbort,
			TrippedLayer: "mount_sentinel",
			Reason:       "第一层暗哨熔断：根目录不可达，疑似网盘或挂载中断，已拒绝删片",
			MissingRatio: ratio,
		}
	}
	if in.RootReturnedEmpty && in.TotalActive > 0 {
		return DeleteSafetyDecision{
			Action:       DeleteActionFuseAbort,
			TrippedLayer: "mount_sentinel",
			Reason:       "第一层暗哨熔断：根目录返回空列表但账本仍有活跃文件，已拒绝删片",
			MissingRatio: ratio,
		}
	}
	if !in.SkipSentinelCheck && strings.TrimSpace(in.StrmRoot) != "" {
		if healthy, reason := VerifyMountSentinel(in.StrmRoot); !healthy {
			return DeleteSafetyDecision{
				Action:       DeleteActionFuseAbort,
				TrippedLayer: "mount_sentinel",
				Reason:       "第一层暗哨熔断：" + reason,
				MissingRatio: ratio,
			}
		}
	}

	// 第三层：整映射突空熔断（优先拦截大规模异常消失，防止误挂起人工逐条误点）
	abortCount := in.AbortThresholdCount
	if abortCount <= 0 {
		abortCount = DefaultAbortThresholdCount
	}
	abortRatio := in.AbortThresholdRatio
	if abortRatio <= 0 {
		abortRatio = DefaultAbortThresholdRatio
	}
	if in.TotalActive > 0 && (in.MissingCount >= abortCount || ratio >= abortRatio) {
		return DeleteSafetyDecision{
			Action:       DeleteActionFuseAbort,
			TrippedLayer: "mapping_empty_ratio",
			Reason: fmt.Sprintf(
				"第三层突空熔断：缺失 %d/%d（%.1f%%）达到或超过阈值（数量>=%d 或比例>=%.0f%%），已立即中止同步",
				in.MissingCount, in.TotalActive, ratio*100, abortCount, abortRatio*100,
			),
			MissingRatio: ratio,
		}
	}

	// 第二层：批量删片阈值熔断（达到或超过 DeleteBatchFuseCount 挂起待人工确认）
	batchLimit := in.DeleteBatchFuseCount
	if batchLimit <= 0 {
		batchLimit = DefaultDeleteBatchFuseCount
	}
	pendingTotal := in.MissingCount + in.RecentDeletedCount
	if pendingTotal >= batchLimit {
		return DeleteSafetyDecision{
			Action:       DeleteActionSuspendApproval,
			TrippedLayer: "batch_threshold",
			Reason: fmt.Sprintf(
				"第二层批量熔断：待删数量 %d 达到或超过阈值 %d，已挂起等待人工确认",
				pendingTotal, batchLimit,
			),
			MissingRatio: ratio,
		}
	}

	return DeleteSafetyDecision{
		Action:       DeleteActionAllow,
		MissingRatio: ratio,
	}
}

// StrmSettings 定义 STRM 同步引擎账号级参数。
type StrmSettings struct {
	AccountID            string  `json:"accountId,omitempty"`
	OpenListBaseURL      string  `json:"openlistBaseUrl,omitempty"`
	PlayURLPrefix        string  `json:"playUrlPrefix,omitempty"`
	URLEncodingMode      string  `json:"urlEncodingMode,omitempty"`
	WebhookSecret        string  `json:"webhookSecret,omitempty"`
	DeleteBatchFuseCount int     `json:"deleteBatchFuseCount,omitempty"`
	AbortThresholdCount  int     `json:"abortThresholdCount,omitempty"`
	AbortThresholdRatio  float64 `json:"abortThresholdRatio,omitempty"`
}

// StrmMapping 定义单条云端目录与本地 STRM 子目录映射规则。
type StrmMapping struct {
	ID                   string `json:"id"`
	ConnectedStorageID   string `json:"connectedStorageId,omitempty"`
	StorageLabel         string `json:"storageLabel,omitempty"`
	MediaKind            string `json:"mediaKind,omitempty"`
	RemoteRootID         string `json:"remoteRootId,omitempty"`
	RemoteRootPath       string `json:"remoteRootPath,omitempty"`
	OpenListPath         string `json:"openlistPath"`
	LocalSubpath         string `json:"localSubpath"`
	EmbyPathPrefix       string `json:"embyPathPrefix,omitempty"`
	CopySubtitles        bool   `json:"copySubtitles,omitempty"`
	UploadScrapedToCloud bool   `json:"uploadScrapedToCloud,omitempty"`
	Enabled              bool   `json:"enabled"`
	CreatedAt            string `json:"createdAt,omitempty"`
	UpdatedAt            string `json:"updatedAt,omitempty"`
}

// StrmEntry 记录一条本地 `.strm` 文件与远端视频的对应关系。
type StrmEntry struct {
	ID                 string    `json:"id"`
	AccountID          string    `json:"accountId,omitempty"`
	MappingID          string    `json:"mappingId,omitempty"`
	ConnectedStorageID string    `json:"connectedStorageId,omitempty"`
	RemoteFileID       string    `json:"remoteFileId,omitempty"`
	OpenListPath       string    `json:"openlistPath"`
	LocalStrmPath      string    `json:"localStrmPath"`
	FileSizeBytes      int64     `json:"fileSizeBytes,omitempty"`
	MediaType          string    `json:"mediaType,omitempty"`
	TMDBID             int       `json:"tmdbId,omitempty"`
	Title              string    `json:"title,omitempty"`
	Year               int       `json:"year,omitempty"`
	SeasonNumber       int       `json:"seasonNumber,omitempty"`
	EpisodeCode        string    `json:"episodeCode,omitempty"`
	StrmHash           string    `json:"strmHash,omitempty"`
	Status             string    `json:"status,omitempty"` // active | deleted_cloud | deleted_local
	LastSeenAt         time.Time `json:"lastSeenAt,omitempty"`
}

// ConflictSide 记录跨盘冲突中单侧文件详情。
type ConflictSide struct {
	ConnectedStorageID string `json:"connectedStorageId"`
	StorageLabel       string `json:"storageLabel"`
	MappingID          string `json:"mappingId"`
	RemoteFileID       string `json:"remoteFileId,omitempty"`
	OpenListPath       string `json:"openlistPath"`
	FileName           string `json:"fileName"`
	FileSizeBytes      int64  `json:"fileSizeBytes"`
	QualityTag         string `json:"qualityTag,omitempty"`
}

// StrmConflict 表示一条待裁决或已裁决的跨盘冲突记录。
type StrmConflict struct {
	ID           string       `json:"id"`
	AccountID    string       `json:"accountId"`
	IdentityKey  string       `json:"identityKey"`
	ExistingSide ConflictSide `json:"existingSide"`
	IncomingSide ConflictSide `json:"incomingSide"`
	Status       string       `json:"status"` // pending | keep_existing | replace | keep_both
	UpdatedAt    time.Time    `json:"updatedAt"`
}

// SyncItemInput 单条视频同步输入。
type SyncItemInput struct {
	Mapping       StrmMapping   `json:"mapping"`
	KnownMappings []StrmMapping `json:"knownMappings,omitempty"`
	OpenListPath  string        `json:"openlistPath"`
	RemoteFileID  string        `json:"remoteFileId,omitempty"`
	FileName      string        `json:"fileName,omitempty"`
	FileSizeBytes int64         `json:"fileSizeBytes,omitempty"`
	Sign          string        `json:"sign,omitempty"`
	LocalRelPath  string        `json:"localRelPath,omitempty"`
	MediaType     string        `json:"mediaType,omitempty"`
	TMDBID        int           `json:"tmdbId,omitempty"`
	Title         string        `json:"title,omitempty"`
	Year          int           `json:"year,omitempty"`
	SeasonNumber  int           `json:"seasonNumber,omitempty"`
	EpisodeCode   string        `json:"episodeCode,omitempty"`
}

// SyncItemResult 单条视频同步结果。
type SyncItemResult struct {
	Outcome      string        `json:"outcome"` // written | unchanged | relocated | conflict_suspended | skipped_resolution | skipped_ignored
	Entry        *StrmEntry    `json:"entry,omitempty"`
	Conflict     *StrmConflict `json:"conflict,omitempty"`
	LocalAbsPath string        `json:"localAbsPath,omitempty"`
	EmbyPath     string        `json:"embyPath,omitempty"`
}

// ReconcileResult 单映射对账结果。
type ReconcileResult struct {
	MappingID            string               `json:"mappingId"`
	ScannedVideos        int                  `json:"scannedVideos"`
	WrittenCount         int                  `json:"writtenCount"`
	UnchangedCount       int                  `json:"unchangedCount"`
	RelocatedCount       int                  `json:"relocatedCount"`
	ConflictsSuspended   int                  `json:"conflictsSuspended"`
	DeletedCount         int                  `json:"deletedCount"`
	PendingApprovalCount int                  `json:"pendingApprovalCount"`
	IndexedDirsReused    int                  `json:"indexedDirsReused"`
	RemoteDirsListed     int                  `json:"remoteDirsListed"`
	Decision             DeleteSafetyDecision `json:"decision"`
	ListErrors           []string             `json:"listErrors,omitempty"`
	AffectedEmbyPaths    []string             `json:"affectedEmbyPaths,omitempty"`
}

// BuildConflictIdentityKey 生成电影/剧集跨盘冲突身份键。
func BuildConflictIdentityKey(mediaType string, tmdbID, season int, episodeCode string) string {
	if tmdbID <= 0 {
		return ""
	}
	mt := strings.ToLower(strings.TrimSpace(mediaType))
	if mt == "movie" {
		return fmt.Sprintf("movie:%d", tmdbID)
	}
	if mt == "tv" || mt == "anime" {
		ep := normalizeEpisodeNum(episodeCode)
		if ep == "" {
			return ""
		}
		return fmt.Sprintf("tv:%d:S%02d:E%s", tmdbID, season, ep)
	}
	return ""
}

func normalizeEpisodeNum(raw string) string {
	trimmed := strings.ToUpper(strings.TrimSpace(raw))
	m := reEpisodeCode.FindStringSubmatch(trimmed)
	if len(m) != 2 {
		return ""
	}
	if len(m[1]) == 1 {
		return "0" + m[1]
	}
	return m[1]
}

// StrmStore 定义 STRM 同步账本存储接口。
type StrmStore interface {
	ListActiveEntries(accountID, mappingID string) []StrmEntry
	FindEntryByLocalPath(accountID, localRelPath string) *StrmEntry
	FindEntryBySource(accountID, storageID, remoteFileID, openlistPath string) *StrmEntry
	FindEntriesByIdentity(accountID, mediaType string, tmdbID, season int, episodeCode string) []StrmEntry
	UpsertEntry(e StrmEntry) StrmEntry
	MarkEntriesStatus(accountID string, ids []string, status string)
	ListConflicts(accountID, identityKey string) []StrmConflict
	UpsertConflict(c StrmConflict) StrmConflict
	GetConflict(accountID, conflictID string) *StrmConflict
}

// MemoryStrmStore 提供线程安全的默认内存账本实现。
type MemoryStrmStore struct {
	mu        sync.RWMutex
	entries   map[string]StrmEntry
	conflicts map[string]StrmConflict
	seq       int
}

// NewMemoryStrmStore 创建内存版 STRM 账本。
func NewMemoryStrmStore() *MemoryStrmStore {
	return &MemoryStrmStore{
		entries:   make(map[string]StrmEntry),
		conflicts: make(map[string]StrmConflict),
	}
}

func (m *MemoryStrmStore) ListActiveEntries(accountID, mappingID string) []StrmEntry {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var out []StrmEntry
	for _, e := range m.entries {
		if e.AccountID == accountID && e.Status == "active" && (mappingID == "" || e.MappingID == mappingID) {
			out = append(out, e)
		}
	}
	return out
}

func (m *MemoryStrmStore) FindEntryByLocalPath(accountID, localRelPath string) *StrmEntry {
	target := strings.ToLower(strings.TrimPrefix(strings.ReplaceAll(localRelPath, "\\", "/"), "/"))
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, e := range m.entries {
		if e.AccountID == accountID && e.Status == "active" && strings.ToLower(strings.ReplaceAll(e.LocalStrmPath, "\\", "/")) == target {
			cp := e
			return &cp
		}
	}
	return nil
}

func (m *MemoryStrmStore) FindEntryBySource(accountID, storageID, remoteFileID, openlistPath string) *StrmEntry {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, e := range m.entries {
		if e.AccountID != accountID || e.Status != "active" || e.ConnectedStorageID != storageID {
			continue
		}
		if remoteFileID != "" && e.RemoteFileID == remoteFileID {
			cp := e
			return &cp
		}
		if e.OpenListPath == openlistPath {
			cp := e
			return &cp
		}
	}
	return nil
}

func (m *MemoryStrmStore) FindEntriesByIdentity(accountID, mediaType string, tmdbID, season int, episodeCode string) []StrmEntry {
	wantKey := BuildConflictIdentityKey(mediaType, tmdbID, season, episodeCode)
	if wantKey == "" {
		return nil
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	var out []StrmEntry
	for _, e := range m.entries {
		if e.AccountID != accountID || e.Status != "active" {
			continue
		}
		if BuildConflictIdentityKey(e.MediaType, e.TMDBID, e.SeasonNumber, e.EpisodeCode) == wantKey {
			out = append(out, e)
		}
	}
	return out
}

func (m *MemoryStrmStore) UpsertEntry(e StrmEntry) StrmEntry {
	m.mu.Lock()
	defer m.mu.Unlock()
	if e.ID == "" {
		m.seq++
		e.ID = fmt.Sprintf("strm_%d", m.seq)
	}
	m.entries[e.ID] = e
	return e
}

func (m *MemoryStrmStore) MarkEntriesStatus(accountID string, ids []string, status string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, id := range ids {
		if e, ok := m.entries[id]; ok && e.AccountID == accountID {
			e.Status = status
			m.entries[id] = e
		}
	}
}

func (m *MemoryStrmStore) ListConflicts(accountID, identityKey string) []StrmConflict {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var out []StrmConflict
	for _, c := range m.conflicts {
		if c.AccountID == accountID && (identityKey == "" || c.IdentityKey == identityKey) {
			out = append(out, c)
		}
	}
	return out
}

func (m *MemoryStrmStore) UpsertConflict(c StrmConflict) StrmConflict {
	m.mu.Lock()
	defer m.mu.Unlock()
	if c.ID == "" {
		m.seq++
		c.ID = fmt.Sprintf("conf_%d", m.seq)
	}
	c.UpdatedAt = time.Now().UTC()
	m.conflicts[c.ID] = c
	return c
}

func (m *MemoryStrmStore) GetConflict(accountID, conflictID string) *StrmConflict {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if c, ok := m.conflicts[conflictID]; ok && c.AccountID == accountID {
		cp := c
		return &cp
	}
	return nil
}

// SyncEngine 统筹 OpenList 目录浏览、STRM 文件生成、冲突裁决、三层安全删片与 Emby Webhook 联动。
type SyncEngine struct {
	strmRoot     string
	store        StrmStore
	openlist     *OpenListClient
	dirCache     *DirIndexCache
	onRefresh    func(ctx context.Context, embyPaths []string)
	now          func() time.Time
	listPageSize int

	mappingsMu sync.RWMutex
	mappings   map[string]StrmMapping
}

// SyncEngineOptions 配置 STRM 同步引擎依赖。
type SyncEngineOptions struct {
	StrmRoot     string
	Store        StrmStore
	OpenList     *OpenListClient
	DirCache     *DirIndexCache
	Mappings     []StrmMapping
	OnRefresh    func(ctx context.Context, embyPaths []string)
	Now          func() time.Time
	ListPageSize int
}

// NewSyncEngine 创建 STRM 同步引擎。
func NewSyncEngine(opts SyncEngineOptions) *SyncEngine {
	store := opts.Store
	if store == nil {
		store = NewMemoryStrmStore()
	}
	dirCache := opts.DirCache
	if dirCache == nil {
		dirCache = NewDirIndexCache(defaultDirIndexTTL, defaultDirIndexNoModifiedTTL)
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	pageSize := opts.ListPageSize
	if pageSize <= 0 {
		pageSize = 200
	}
	eng := &SyncEngine{
		strmRoot:     opts.StrmRoot,
		store:        store,
		openlist:     opts.OpenList,
		dirCache:     dirCache,
		onRefresh:    opts.OnRefresh,
		now:          nowFn,
		listPageSize: pageSize,
		mappings:     make(map[string]StrmMapping, len(opts.Mappings)),
	}
	eng.RegisterMappings(opts.Mappings...)
	return eng
}

// RegisterMappings 注册或更新已知的 STRM 映射，供跨映射清理与 Webhook 判定查询边界。
func (s *SyncEngine) RegisterMappings(mappings ...StrmMapping) {
	if len(mappings) == 0 {
		return
	}
	s.mappingsMu.Lock()
	defer s.mappingsMu.Unlock()
	if s.mappings == nil {
		s.mappings = make(map[string]StrmMapping, len(mappings))
	}
	for _, m := range mappings {
		if id := strings.TrimSpace(m.ID); id != "" {
			s.mappings[id] = m
		}
	}
}

func (s *SyncEngine) resolveMappingForID(mappingID string, current StrmMapping, extra []StrmMapping) (StrmMapping, bool) {
	id := strings.TrimSpace(mappingID)
	if id == "" {
		return StrmMapping{}, false
	}
	for _, m := range extra {
		if m.ID == id {
			return m, true
		}
	}
	if current.ID == id {
		return current, true
	}
	s.mappingsMu.RLock()
	m, ok := s.mappings[id]
	s.mappingsMu.RUnlock()
	return m, ok
}

func deriveLocalRelPath(mapping StrmMapping, openlistPath string) (string, error) {
	normRoot, err := NormalizeOpenListPath(mapping.OpenListPath)
	if err != nil {
		return "", err
	}
	normFile, err := NormalizeOpenListPath(openlistPath)
	if err != nil {
		return "", err
	}
	rel := strings.TrimPrefix(normFile, "/")
	if normRoot != "/" && strings.HasPrefix(normFile, normRoot+"/") {
		rel = strings.TrimPrefix(normFile, normRoot+"/")
	}
	parts := strings.Split(rel, "/")
	if len(parts) == 0 || parts[len(parts)-1] == "" {
		return "", fmt.Errorf("无法从路径提取文件名：%s", openlistPath)
	}
	rawName := parts[len(parts)-1]
	ext := filepath.Ext(rawName)
	strmName := strings.TrimSuffix(rawName, ext) + ".strm"
	parts[len(parts)-1] = strmName
	sub := strings.Trim(strings.ReplaceAll(mapping.LocalSubpath, "\\", "/"), "/")
	if sub != "" && sub != "." {
		parts = append(strings.Split(sub, "/"), parts...)
	}
	return strings.Join(parts, "/"), nil
}

func mapLocalToEmbyPath(localRel string, m StrmMapping) string {
	prefix := strings.TrimRight(strings.ReplaceAll(strings.TrimSpace(m.EmbyPathPrefix), "\\", "/"), "/")
	if prefix == "" {
		return ""
	}
	cleanRel := strings.TrimPrefix(strings.ReplaceAll(localRel, "\\", "/"), "/")
	cleanSub := strings.Trim(strings.ReplaceAll(m.LocalSubpath, "\\", "/"), "/")
	suffix := cleanRel
	if cleanSub != "" {
		if cleanRel == cleanSub {
			suffix = ""
		} else if strings.HasPrefix(cleanRel, cleanSub+"/") {
			suffix = strings.TrimPrefix(cleanRel, cleanSub+"/")
		} else {
			return ""
		}
	}
	if suffix == "" {
		return prefix
	}
	return prefix + "/" + suffix
}

func appendConflictTag(localRel, tag string) string {
	safe := strings.Map(func(r rune) rune {
		if strings.ContainsRune(`<>:"/\|?*`+"\x00", r) {
			return '_'
		}
		return r
	}, strings.TrimSpace(tag))
	if safe == "" {
		safe = "alt"
	}
	if strings.HasSuffix(strings.ToLower(localRel), ".strm") {
		return localRel[:len(localRel)-5] + " [" + safe + "].strm"
	}
	return localRel + " [" + safe + "].strm"
}

func isSameSource(e StrmEntry, storageID, remoteFileID, openlistPath string) bool {
	if e.ConnectedStorageID != storageID {
		return false
	}
	if e.RemoteFileID != "" && remoteFileID != "" {
		return e.RemoteFileID == remoteFileID
	}
	return e.OpenListPath == openlistPath
}

func conflictSideMatches(s ConflictSide, storageID, remoteFileID, openlistPath string) bool {
	if s.ConnectedStorageID != storageID {
		return false
	}
	if s.RemoteFileID != "" && remoteFileID != "" {
		return s.RemoteFileID == remoteFileID
	}
	return s.OpenListPath == openlistPath
}

// SyncMediaItem 同步单条视频：检测跨盘冲突、无损路径迁移、原子写盘（哈希一致零冗余写入）。
func (s *SyncEngine) SyncMediaItem(settings StrmSettings, in SyncItemInput) (SyncItemResult, error) {
	s.RegisterMappings(in.Mapping)
	s.RegisterMappings(in.KnownMappings...)
	normPath, err := NormalizeOpenListPath(in.OpenListPath)
	if err != nil {
		return SyncItemResult{}, err
	}
	if ShouldIgnoreOpenListEntry(in.FileName) {
		return SyncItemResult{Outcome: "skipped_ignored"}, nil
	}
	targetRel := strings.TrimPrefix(strings.ReplaceAll(in.LocalRelPath, "\\", "/"), "/")
	if targetRel == "" {
		targetRel, err = deriveLocalRelPath(in.Mapping, normPath)
		if err != nil {
			return SyncItemResult{}, err
		}
	}
	targetAbs, err := ResolveSafeStrmPath(s.strmRoot, targetRel)
	if err != nil {
		return SyncItemResult{}, err
	}

	// 检查同一来源（connectedStorageId + remoteFileId）是否发生路径变更，以便无损同步
	var relocatedOld *StrmEntry
	if in.RemoteFileID != "" {
		if prev := s.store.FindEntryBySource(settings.AccountID, in.Mapping.ConnectedStorageID, in.RemoteFileID, normPath); prev != nil {
			if prev.LocalStrmPath != targetRel || prev.OpenListPath != normPath {
				relocatedOld = prev
			}
		}
	}

	// 收集跨盘/同路径冲突候选
	var displaced []StrmEntry
	idKey := BuildConflictIdentityKey(in.MediaType, in.TMDBID, in.SeasonNumber, in.EpisodeCode)
	var candidates []StrmEntry
	if idKey != "" {
		candidates = append(candidates, s.store.FindEntriesByIdentity(settings.AccountID, in.MediaType, in.TMDBID, in.SeasonNumber, in.EpisodeCode)...)
	}
	if occ := s.store.FindEntryByLocalPath(settings.AccountID, targetRel); occ != nil {
		exists := false
		for _, c := range candidates {
			if c.ID == occ.ID {
				exists = true
				break
			}
		}
		if !exists {
			candidates = append(candidates, *occ)
		}
	}

	for _, existing := range candidates {
		if isSameSource(existing, in.Mapping.ConnectedStorageID, in.RemoteFileID, normPath) {
			continue
		}
		key := idKey
		if key == "" {
			key = "path:" + strings.ToLower(targetRel)
		}
		var prior *StrmConflict
		for _, pc := range s.store.ListConflicts(settings.AccountID, key) {
			if (conflictSideMatches(pc.ExistingSide, existing.ConnectedStorageID, existing.RemoteFileID, existing.OpenListPath) &&
				conflictSideMatches(pc.IncomingSide, in.Mapping.ConnectedStorageID, in.RemoteFileID, normPath)) ||
				(conflictSideMatches(pc.IncomingSide, existing.ConnectedStorageID, existing.RemoteFileID, existing.OpenListPath) &&
					conflictSideMatches(pc.ExistingSide, in.Mapping.ConnectedStorageID, in.RemoteFileID, normPath)) {
				cp := pc
				prior = &cp
				break
			}
		}
		if prior != nil {
			switch prior.Status {
			case ConflictKeepExisting:
				return SyncItemResult{Outcome: "skipped_resolution"}, nil
			case ConflictReplace:
				displaced = append(displaced, existing)
				continue
			case ConflictKeepBoth:
				if strings.EqualFold(existing.LocalStrmPath, targetRel) {
					tag := in.Mapping.StorageLabel
					if existing.ConnectedStorageID == in.Mapping.ConnectedStorageID {
						tag += "-" + HashStrmContent(normPath)[:6]
					}
					targetRel = appendConflictTag(targetRel, tag)
					targetAbs, err = ResolveSafeStrmPath(s.strmRoot, targetRel)
					if err != nil {
						return SyncItemResult{}, err
					}
				}
				continue
			}
		}
		// 未裁决冲突一律挂起，绝不覆盖原文件
		conflict := s.store.UpsertConflict(StrmConflict{
			AccountID:   settings.AccountID,
			IdentityKey: key,
			ExistingSide: ConflictSide{
				ConnectedStorageID: existing.ConnectedStorageID,
				StorageLabel:       existing.MappingID,
				MappingID:          existing.MappingID,
				RemoteFileID:       existing.RemoteFileID,
				OpenListPath:       existing.OpenListPath,
				FileName:           path.Base(existing.OpenListPath),
				FileSizeBytes:      existing.FileSizeBytes,
				QualityTag:         ExtractQualityTag(path.Base(existing.OpenListPath)),
			},
			IncomingSide: ConflictSide{
				ConnectedStorageID: in.Mapping.ConnectedStorageID,
				StorageLabel:       in.Mapping.StorageLabel,
				MappingID:          in.Mapping.ID,
				RemoteFileID:       in.RemoteFileID,
				OpenListPath:       normPath,
				FileName:           in.FileName,
				FileSizeBytes:      in.FileSizeBytes,
				QualityTag:         ExtractQualityTag(in.FileName),
			},
			Status: "pending",
		})
		return SyncItemResult{Outcome: "conflict_suspended", Conflict: &conflict}, nil
	}

	strmURL, err := BuildStrmURL(StrmURLOptions{
		BaseURL:       settings.OpenListBaseURL,
		PlayURLPrefix: settings.PlayURLPrefix,
		OpenListPath:  normPath,
		EncodingMode:  settings.URLEncodingMode,
		Sign:          in.Sign,
	})
	if err != nil {
		return SyncItemResult{}, err
	}
	written, shaHex, err := WriteStrmFileAtomic(targetAbs, strmURL)
	if err != nil {
		return SyncItemResult{}, err
	}

	entryID := ""
	if relocatedOld != nil {
		entryID = relocatedOld.ID
	}
	oldLocalRel := ""
	if relocatedOld != nil && !strings.EqualFold(relocatedOld.LocalStrmPath, targetRel) {
		oldLocalRel = relocatedOld.LocalStrmPath
	}

	saved := s.store.UpsertEntry(StrmEntry{
		ID:                 entryID,
		AccountID:          settings.AccountID,
		MappingID:          in.Mapping.ID,
		ConnectedStorageID: in.Mapping.ConnectedStorageID,
		RemoteFileID:       in.RemoteFileID,
		OpenListPath:       normPath,
		LocalStrmPath:      targetRel,
		FileSizeBytes:      in.FileSizeBytes,
		MediaType:          in.MediaType,
		TMDBID:             in.TMDBID,
		Title:              in.Title,
		Year:               in.Year,
		SeasonNumber:       in.SeasonNumber,
		EpisodeCode:        in.EpisodeCode,
		StrmHash:           shaHex,
		Status:             "active",
		LastSeenAt:         s.now().UTC(),
	})

	// 路径变更无损同步：清理旧 `.strm` 残余（按旧映射查找边界，缺失旧映射时仅删目标文件不删空目录）
	if oldLocalRel != "" {
		if oldMap, ok := s.resolveMappingForID(relocatedOld.MappingID, in.Mapping, in.KnownMappings); ok {
			_, _, _ = CleanupDeletedStrmArtifacts(s.strmRoot, oldMap.LocalSubpath, oldLocalRel, true, true)
		} else {
			_, _, _ = CleanupDeletedStrmArtifacts(s.strmRoot, "", oldLocalRel, true, false)
		}
	}
	// replace 裁决：停用并清理被替换的旧 `.strm`（按 old.MappingID 查找旧映射 LocalSubpath，防跨映射越界清理）
	for _, old := range displaced {
		if old.ID == saved.ID {
			continue
		}
		if !strings.EqualFold(old.LocalStrmPath, targetRel) {
			if oldMap, ok := s.resolveMappingForID(old.MappingID, in.Mapping, in.KnownMappings); ok {
				_, _, _ = CleanupDeletedStrmArtifacts(s.strmRoot, oldMap.LocalSubpath, old.LocalStrmPath, true, true)
			} else {
				_, _, _ = CleanupDeletedStrmArtifacts(s.strmRoot, "", old.LocalStrmPath, true, false)
			}
		}
		s.store.MarkEntriesStatus(settings.AccountID, []string{old.ID}, "deleted_local")
	}

	outcome := "unchanged"
	if relocatedOld != nil {
		outcome = "relocated"
	} else if written {
		outcome = "written"
	}
	return SyncItemResult{
		Outcome:      outcome,
		Entry:        &saved,
		LocalAbsPath: targetAbs,
		EmbyPath:     mapLocalToEmbyPath(targetRel, in.Mapping),
	}, nil
}

// ResolveConflict 裁决挂起的跨盘冲突（keep_existing / replace / keep_both）。
func (s *SyncEngine) ResolveConflict(accountID, conflictID, resolution string) (*StrmConflict, error) {
	if resolution != ConflictKeepExisting && resolution != ConflictReplace && resolution != ConflictKeepBoth {
		return nil, fmt.Errorf("不支持的冲突裁决动作：%s", resolution)
	}
	c := s.store.GetConflict(accountID, conflictID)
	if c == nil {
		return nil, errors.New("未找到指定的跨盘冲突记录")
	}
	c.Status = resolution
	updated := s.store.UpsertConflict(*c)
	return &updated, nil
}

// ReconcileMapping 执行单映射全量/增量扫描，集成目录环境特征跳过与三层防误删闸门。
func (s *SyncEngine) ReconcileMapping(ctx context.Context, settings StrmSettings, mapping StrmMapping, forceRefresh bool) ReconcileResult {
	s.RegisterMappings(mapping)
	res := ReconcileResult{MappingID: mapping.ID}
	startDir, err := NormalizeOpenListPath(mapping.OpenListPath)
	if err != nil {
		res.ListErrors = append(res.ListErrors, err.Error())
		res.Decision = EvaluateDeleteSafety(DeleteSafetyInput{StrmRoot: s.strmRoot, RootUnreachable: true})
		return res
	}
	activeEntries := s.store.ListActiveEntries(settings.AccountID, mapping.ID)

	type dirNode struct {
		dir            string
		depth          int
		parentModified string
	}
	queue := []dirNode{{dir: startDir, depth: 0}}
	visited := make(map[string]struct{})
	seenPaths := make(map[string]struct{})
	var discovered []struct {
		path string
		item OpenListFileItem
	}
	rootReturnedEmpty := false

	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		if _, ok := visited[cur.dir]; ok || cur.depth > 32 {
			continue
		}
		visited[cur.dir] = struct{}{}

		var items []OpenListFileItem
		if cur.depth > 0 {
			if rec, hit := s.dirCache.Lookup(mapping.ID, cur.dir, cur.parentModified, s.now(), forceRefresh); hit {
				res.IndexedDirsReused++
				items = rec.Entries
			}
		}
		if items == nil {
			listed, lErr := s.listAllInDir(ctx, cur.dir, forceRefresh)
			if lErr != nil {
				res.ListErrors = append(res.ListErrors, cur.dir+": "+lErr.Error())
				res.Decision = EvaluateDeleteSafety(DeleteSafetyInput{
					StrmRoot:        s.strmRoot,
					RootUnreachable: true,
					TotalActive:     len(activeEntries),
				})
				return res
			}
			res.RemoteDirsListed++
			items = listed
			s.dirCache.Put(mapping.ID, DirIndexRecord{
				DirPath:     cur.dir,
				DirModified: cur.parentModified,
				Entries:     items,
				IndexedAt:   s.now(),
			})
		}
		if cur.depth == 0 && len(items) == 0 {
			rootReturnedEmpty = true
		}
		for _, it := range items {
			if ShouldIgnoreOpenListEntry(it.Name) {
				continue
			}
			child, jErr := JoinOpenListPath(cur.dir, it.Name)
			if jErr != nil {
				continue
			}
			if it.IsDir {
				queue = append(queue, dirNode{dir: child, depth: cur.depth + 1, parentModified: it.Modified})
			} else if IsVideoFileName(it.Name) {
				seenPaths[child] = struct{}{}
				discovered = append(discovered, struct {
					path string
					item OpenListFileItem
				}{path: child, item: it})
			}
		}
	}

	res.ScannedVideos = len(discovered)
	embySet := make(map[string]struct{})
	for _, d := range discovered {
		out, sErr := s.SyncMediaItem(settings, SyncItemInput{
			Mapping:       mapping,
			OpenListPath:  d.path,
			FileName:      d.item.Name,
			FileSizeBytes: d.item.Size,
			Sign:          d.item.Sign,
		})
		if sErr != nil {
			res.ListErrors = append(res.ListErrors, d.path+": "+sErr.Error())
			continue
		}
		switch out.Outcome {
		case "written":
			res.WrittenCount++
			if out.EmbyPath != "" {
				embySet[out.EmbyPath] = struct{}{}
			}
		case "relocated":
			res.RelocatedCount++
			if out.EmbyPath != "" {
				embySet[out.EmbyPath] = struct{}{}
			}
		case "unchanged":
			res.UnchangedCount++
		case "conflict_suspended":
			res.ConflictsSuspended++
		}
	}

	var missing []StrmEntry
	for _, e := range activeEntries {
		if _, ok := seenPaths[e.OpenListPath]; !ok {
			missing = append(missing, e)
		}
	}

	// 若根目录返回空或存在缺失项，强制过三层防误删闸门
	res.Decision = EvaluateDeleteSafety(DeleteSafetyInput{
		StrmRoot:             s.strmRoot,
		RootReturnedEmpty:    rootReturnedEmpty,
		TotalActive:          len(activeEntries),
		MissingCount:         len(missing),
		DeleteBatchFuseCount: settings.DeleteBatchFuseCount,
		AbortThresholdCount:  settings.AbortThresholdCount,
		AbortThresholdRatio:  settings.AbortThresholdRatio,
	})
	if res.Decision.Action == DeleteActionSuspendApproval {
		res.PendingApprovalCount = len(missing)
	} else if res.Decision.Action == DeleteActionAllow && len(missing) > 0 {
		var delIDs []string
		for _, m := range missing {
			_, _, _ = CleanupDeletedStrmArtifacts(s.strmRoot, mapping.LocalSubpath, m.LocalStrmPath, true)
			delIDs = append(delIDs, m.ID)
			if ep := mapLocalToEmbyPath(m.LocalStrmPath, mapping); ep != "" {
				embySet[ep] = struct{}{}
			}
		}
		s.store.MarkEntriesStatus(settings.AccountID, delIDs, "deleted_cloud")
		res.DeletedCount = len(delIDs)
	}

	for ep := range embySet {
		res.AffectedEmbyPaths = append(res.AffectedEmbyPaths, ep)
	}
	if len(res.AffectedEmbyPaths) > 0 && s.onRefresh != nil {
		s.onRefresh(ctx, res.AffectedEmbyPaths)
	}
	return res
}

func (s *SyncEngine) listAllInDir(ctx context.Context, dir string, refresh bool) ([]OpenListFileItem, error) {
	var all []OpenListFileItem
	for page := 1; page <= 1000; page++ {
		res, err := s.openlist.ListDirectory(ctx, dir, OpenListListOptions{
			Page:    page,
			PerPage: s.listPageSize,
			Refresh: refresh,
		})
		if err != nil {
			return nil, err
		}
		all = append(all, res.Items...)
		if len(res.Items) == 0 || (res.Total > 0 && len(all) >= res.Total) || len(res.Items) < s.listPageSize {
			return all, nil
		}
	}
	return nil, fmt.Errorf("目录「%s」分页超出上限，已中止遍历以防截断误删", dir)
}

// ExtractWebhookSecret 按请求头与查询参数优先级提取 Emby Webhook 密钥。
func ExtractWebhookSecret(r *http.Request) string {
	if v := strings.TrimSpace(r.Header.Get("X-Strm-Webhook-Secret")); v != "" {
		return v
	}
	if v := strings.TrimSpace(r.Header.Get("X-Webhook-Secret")); v != "" {
		return v
	}
	return strings.TrimSpace(r.URL.Query().Get("secret"))
}

// VerifyWebhookSecret 使用常量时间比对校验 Webhook 密钥，空密钥一律拒绝。
func VerifyWebhookSecret(expected, provided string) bool {
	exp := strings.TrimSpace(expected)
	got := strings.TrimSpace(provided)
	if exp == "" || got == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(exp), []byte(got)) == 1
}

// EmbyWebhookEvent 表示解析后的 Emby 删片事件。
type EmbyWebhookEvent struct {
	Event    string
	ItemPath string
	ItemType string
	ItemName string
}

// ParseEmbyWebhookEvent 解析 JSON / multipart / form-urlencoded 双格式 Emby 删片事件。
func ParseEmbyWebhookEvent(contentType string, body []byte) (*EmbyWebhookEvent, error) {
	jsonText := extractWebhookJSON(contentType, body)
	if jsonText == "" {
		return nil, errors.New("未识别到有效的 Emby Webhook JSON 载荷")
	}
	var raw struct {
		Event string `json:"Event"`
		Evt   string `json:"event"`
		Item  struct {
			Path string `json:"Path"`
			P    string `json:"path"`
			Type string `json:"Type"`
			T    string `json:"type"`
			Name string `json:"Name"`
			N    string `json:"name"`
		} `json:"Item"`
	}
	if err := json.Unmarshal([]byte(jsonText), &raw); err != nil {
		return nil, fmt.Errorf("解析 Emby Webhook 载荷失败：%w", err)
	}
	ev := strings.ToLower(strings.TrimSpace(raw.Event))
	if ev == "" {
		ev = strings.ToLower(strings.TrimSpace(raw.Evt))
	}
	if ev != "library.deleted" && ev != "item.deleted" {
		return nil, nil
	}
	itemPath := strings.TrimSpace(raw.Item.Path)
	if itemPath == "" {
		itemPath = strings.TrimSpace(raw.Item.P)
	}
	if itemPath == "" || strings.ContainsRune(itemPath, '\x00') || strings.Contains(itemPath, "..") {
		return nil, errors.New("Emby Webhook 路径为空或包含非法穿越段")
	}
	itemType := strings.TrimSpace(raw.Item.Type)
	if itemType == "" {
		itemType = strings.TrimSpace(raw.Item.T)
	}
	itemName := strings.TrimSpace(raw.Item.Name)
	if itemName == "" {
		itemName = strings.TrimSpace(raw.Item.N)
	}
	return &EmbyWebhookEvent{
		Event:    ev,
		ItemPath: itemPath,
		ItemType: itemType,
		ItemName: itemName,
	}, nil
}

func extractWebhookJSON(contentType string, body []byte) string {
	ct := strings.ToLower(contentType)
	trimmed := strings.TrimSpace(string(body))
	if strings.Contains(ct, "multipart/form-data") {
		_, params, err := mime.ParseMediaType(contentType)
		if err == nil && params["boundary"] != "" {
			mr := multipart.NewReader(strings.NewReader(string(body)), params["boundary"])
			for {
				p, err := mr.NextPart()
				if err != nil {
					break
				}
				if p.FormName() == "data" {
					b, _ := io.ReadAll(io.LimitReader(p, 1024*1024))
					return strings.TrimSpace(string(b))
				}
			}
		}
		return ""
	}
	if strings.Contains(ct, "application/x-www-form-urlencoded") {
		vals, err := url.ParseQuery(trimmed)
		if err == nil {
			if d := strings.TrimSpace(vals.Get("data")); d != "" {
				return d
			}
		}
		return ""
	}
	if strings.HasPrefix(trimmed, "{") {
		return trimmed
	}
	return ""
}

// HandleEmbyWebhook 校验密钥、解析删片载荷并触发安全闸门与精准刷新回调。
func (s *SyncEngine) HandleEmbyWebhook(ctx context.Context, settings StrmSettings, mappings []StrmMapping, r *http.Request) (status int, decision DeleteSafetyDecision, err error) {
	if !VerifyWebhookSecret(settings.WebhookSecret, ExtractWebhookSecret(r)) {
		return http.StatusUnauthorized, DeleteSafetyDecision{}, errors.New("Emby Webhook 密钥校验失败")
	}
	body, rErr := io.ReadAll(io.LimitReader(r.Body, 2*1024*1024))
	if rErr != nil {
		return http.StatusBadRequest, DeleteSafetyDecision{}, fmt.Errorf("读取 Webhook 请求体失败：%w", rErr)
	}
	ev, pErr := ParseEmbyWebhookEvent(r.Header.Get("Content-Type"), body)
	if pErr != nil {
		return http.StatusBadRequest, DeleteSafetyDecision{}, pErr
	}
	if ev == nil {
		return http.StatusOK, DeleteSafetyDecision{Action: DeleteActionAllow}, nil
	}
	s.RegisterMappings(mappings...)
	matchedMappingID := ""
	normItemPath := strings.ReplaceAll(strings.TrimSpace(ev.ItemPath), "\\", "/")
	for _, m := range mappings {
		prefix := strings.TrimRight(strings.ReplaceAll(strings.TrimSpace(m.EmbyPathPrefix), "\\", "/"), "/")
		if prefix != "" && (normItemPath == prefix || strings.HasPrefix(normItemPath, prefix+"/")) {
			matchedMappingID = m.ID
			break
		}
	}
	decision = EvaluateDeleteSafety(DeleteSafetyInput{
		StrmRoot:             s.strmRoot,
		TotalActive:          len(s.store.ListActiveEntries(settings.AccountID, matchedMappingID)),
		MissingCount:         1,
		DeleteBatchFuseCount: settings.DeleteBatchFuseCount,
		AbortThresholdCount:  settings.AbortThresholdCount,
		AbortThresholdRatio:  settings.AbortThresholdRatio,
	})
	if decision.Action == DeleteActionFuseAbort {
		return http.StatusConflict, decision, errors.New(decision.Reason)
	}
	if s.onRefresh != nil {
		s.onRefresh(ctx, []string{ev.ItemPath})
	}
	return http.StatusOK, decision, nil
}
