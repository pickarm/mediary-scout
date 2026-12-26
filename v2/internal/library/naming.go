package library

import (
	"errors"
	"fmt"
	"path"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/pickarm/mediary-scout/v2/internal/engine"
)

// TemplateKind 表示命名模板的五类目标类型。
type TemplateKind string

const (
	TemplateMovieDirectory  TemplateKind = "movieDirectory"
	TemplateMovieFile       TemplateKind = "movieFile"
	TemplateTVDirectory     TemplateKind = "tvDirectory"
	TemplateSeasonDirectory TemplateKind = "seasonDirectory"
	TemplateEpisodeFile     TemplateKind = "episodeFile"
)

// NamingTemplates 保存五类相对路径命名模板。
type NamingTemplates struct {
	MovieDirectory  string `json:"movieDirectory"`
	MovieFile       string `json:"movieFile"`
	TVDirectory     string `json:"tvDirectory"`
	SeasonDirectory string `json:"seasonDirectory"`
	EpisodeFile     string `json:"episodeFile"`
}

// NamingPreset 描述内置命名模板预设方案。
type NamingPreset struct {
	ID, Name, Description string
	Templates             NamingTemplates
}

// NamingValues 表示模板渲染可用的全部变量取值。
type NamingValues struct {
	Title, OriginalTitle, EpisodeCode     string
	Resolution, VideoSource, DynamicRange string
	VideoCodec, AudioCodec, FPS           string
	Edition, ReleaseGroup, MediaTags      string
	OriginalName, Ext                     string
	Year, TMDBID, Season, Episode         int
	HasYear, HasSeason, HasEpisode        bool
}

// MediaTechTags 保存从文件名提取的画质与压制技术标签。
type MediaTechTags struct {
	Resolution, VideoSource, DynamicRange string
	VideoCodec, AudioCodec, FPS           string
	Edition, ReleaseGroup, MediaTags      string
	IsPTGroup                             bool
}

// SubtitleSuffixInfo 保存外挂字幕尾部语言与强制标记信息。
type SubtitleSuffixInfo struct {
	RawSuffix, Extension string
	Languages            []string
	Forced, Special      bool
}

// RenderedTarget 表示视频的目标相对目录、文件名与完整相对路径。
type RenderedTarget struct {
	RelativeDir, FileName, RelativePath string
}

type templateToken struct {
	isOptional, isField, pad2 bool
	value, field              string
	children                  []templateToken
}

// ParsedTemplate 为已通过静态校验的命名模板语法树。
type ParsedTemplate struct {
	raw      string
	segments [][]templateToken
}

type tagRule struct {
	label string
	re    *regexp.Regexp
}

// DefaultNamingTemplates 返回默认「完美全息版」命名模板。
func DefaultNamingTemplates() NamingTemplates {
	return NamingTemplates{
		MovieDirectory:  "{title}{{ ({year})}}{{ [tmdbid={tmdbId}]}}",
		MovieFile:       "{title}{{ ({year})}}{{ - {mediaTags}}}{{-{releaseGroup}}}{ext}",
		TVDirectory:     "{title}{{ ({year})}}{{ [tmdbid={tmdbId}]}}",
		SeasonDirectory: "Season {season:02}",
		EpisodeFile:     "{title} - {episodeCode}{{ - {mediaTags}}}{{-{releaseGroup}}}{ext}",
	}
}

// NamingPresets 返回全部内置命名模板预设。
func NamingPresets() []NamingPreset {
	return []NamingPreset{
		{ID: "perfect", Name: "完美全息版", Description: "含中文片名、年份、TMDB ID、清晰度、片源、杜比/HDR、音轨及压制组", Templates: DefaultNamingTemplates()},
		{ID: "emby-compact", Name: "Emby 精简版", Description: "保留片名、年份、TMDB ID 与核心画质/动态范围/音轨", Templates: NamingTemplates{
			MovieDirectory: "{title}{{ ({year})}}{{ [tmdbid={tmdbId}]}}", MovieFile: "{title}{{ ({year})}}{{ - {resolution}}}{{.{dynamicRange}}}{{.{audioCodec}}}{ext}",
			TVDirectory: "{title}{{ ({year})}}{{ [tmdbid={tmdbId}]}}", SeasonDirectory: "Season {season:02}",
			EpisodeFile: "{title} - {episodeCode}{{ - {resolution}}}{{.{dynamicRange}}}{{.{audioCodec}}}{ext}",
		}},
		{ID: "classic", Name: "经典纯净版", Description: "仅保留片名、年份与集号，隐藏技术标签", Templates: NamingTemplates{
			MovieDirectory: "{title}{{ ({year})}}", MovieFile: "{title}{{ ({year})}}{ext}",
			TVDirectory: "{title}{{ ({year})}}", SeasonDirectory: "Season {season:02}", EpisodeFile: "{title} - {episodeCode}{ext}",
		}},
	}
}

// MergeTemplates 将非空自定义模板覆盖到默认模板之上。
func MergeTemplates(o NamingTemplates) NamingTemplates {
	b := DefaultNamingTemplates()
	assign := func(dst *string, src string) {
		if v := strings.TrimSpace(src); v != "" {
			*dst = v
		}
	}
	assign(&b.MovieDirectory, o.MovieDirectory)
	assign(&b.MovieFile, o.MovieFile)
	assign(&b.TVDirectory, o.TVDirectory)
	assign(&b.SeasonDirectory, o.SeasonDirectory)
	assign(&b.EpisodeFile, o.EpisodeFile)
	return b
}

// TemplateFingerprintHash 使用 FNV-1a 64 位算法计算五类模板的环境特征哈希。
func TemplateFingerprintHash(t NamingTemplates) uint64 {
	m := MergeTemplates(t)
	return engine.Fingerprint64("naming-tpl-v1", m.MovieDirectory, m.MovieFile, m.TVDirectory, m.SeasonDirectory, m.EpisodeFile)
}

// TemplateFingerprint 返回规范化模板的十六进制环境特征指纹。
func TemplateFingerprint(t NamingTemplates) string {
	return fmt.Sprintf("%016x", TemplateFingerprintHash(t))
}

var (
	supportedFields = map[string]struct{}{
		"title": {}, "originalTitle": {}, "year": {}, "tmdbId": {}, "season": {}, "episode": {}, "episodeCode": {},
		"resolution": {}, "videoSource": {}, "dynamicRange": {}, "videoCodec": {}, "audioCodec": {}, "fps": {},
		"edition": {}, "releaseGroup": {}, "group": {}, "mediaTags": {}, "originalName": {}, "ext": {},
	}
	videoExtSet = map[string]struct{}{
		".mkv": {}, ".mp4": {}, ".avi": {}, ".ts": {}, ".m2ts": {}, ".mov": {}, ".wmv": {},
		".flv": {}, ".webm": {}, ".iso": {}, ".rmvb": {}, ".mpg": {}, ".mpeg": {}, ".strm": {},
	}
	subtitleExtSet = map[string]struct{}{".srt": {}, ".ass": {}, ".ssa": {}, ".vtt": {}, ".sup": {}, ".sub": {}, ".idx": {}}
	noiseGroupSet  = map[string]struct{}{
		"dl": {}, "rip": {}, "hd": {}, "ma": {}, "x264": {}, "x265": {}, "h264": {}, "h265": {}, "hevc": {},
		"avc": {}, "av1": {}, "vp9": {}, "atmos": {}, "remux": {}, "bluray": {}, "10bit": {}, "8bit": {},
		"60fps": {}, "120fps": {}, "web": {}, "dts": {}, "hdr": {}, "hdr10": {}, "dv": {}, "ac3": {},
		"aac": {}, "ddp": {}, "truehd": {}, "flac": {},
	}

	reWinDevice  = regexp.MustCompile(`(?i)^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$`)
	reFieldBody  = regexp.MustCompile(`^([A-Za-z][A-Za-z0-9]*)(?::(02))?$`)
	reExtValid   = regexp.MustCompile(`^\.[A-Za-z0-9][A-Za-z0-9._-]*$`)
	reGroupTail  = regexp.MustCompile(`-([A-Za-z0-9][A-Za-z0-9_@]{1,20})$`)
	reFPS        = regexp.MustCompile(`(?i)\b(60|120)fps\b`)
	reDV         = regexp.MustCompile(`(?i)(?:^|[.\s_\-[({])(dv|dovi|dolby[.\s_]?vision)(?:$|[.\s_\-}\])])`)
	reTrueHD     = regexp.MustCompile(`(?i)truehd`)
	reDDP        = regexp.MustCompile(`(?i)\b(ddp|dd\+|eac3|e-ac-3)\b|ddp\s*5\.1|ddp\s*7\.1`)
	reAtmos      = regexp.MustCompile(`(?i)atmos`)
	reDTSHDMA    = regexp.MustCompile(`(?i)dts[-.\s_]?hd[-.\s_]?ma`)
	reDTSHD      = regexp.MustCompile(`(?i)dts[-.\s_]?hd`)
	reDTSX       = regexp.MustCompile(`(?i)dts[-.\s_]?x\b`)
	reDTS        = regexp.MustCompile(`(?i)\bdts\b`)
	reAC3        = regexp.MustCompile(`(?i)\b(ac3|dd5\.1)\b`)
	reFLAC       = regexp.MustCompile(`(?i)\bflac\b`)
	reAAC        = regexp.MustCompile(`(?i)\baac\b`)
	rePTExplicit = regexp.MustCompile(`(?i)PT站|PT资源|(?:^|[\s._\-[({【/\\])PT(?:$|[\s._\-}\])】/\\])`)
	reSpecSubKW  = regexp.MustCompile(`特效字幕|内封特效|简繁特效|双语特效|简日特效|繁日特效|简英特效|多语特效|特效`)
	reSpecSubTag = regexp.MustCompile(`(?i)(?:^|[\s._\-[({【+&_])(ass|ssa)(?:$|[\s._\-}\])】+&_])`)

	resRules = []struct {
		label string
		rank  int
		re    *regexp.Regexp
	}{
		{"4320p", engine.Res4320p, regexp.MustCompile(`(?i)(?:^|[.\s_\-[({【x×])(4320p|8k|7680[x×]4320)(?:$|[.\s_\-}\])】])`)},
		{"2160p", engine.Res2160p, regexp.MustCompile(`(?i)(?:^|[.\s_\-[({【])(2160p|4k|uhd|3840[x×]2160p?)(?:$|[.\s_\-}\])】])`)},
		{"1440p", engine.Res1080p, regexp.MustCompile(`(?i)(?:^|[.\s_\-[({【])(1440p|2k|2560[x×]1440p?)(?:$|[.\s_\-}\])】])`)},
		{"1080p", engine.Res1080p, regexp.MustCompile(`(?i)(?:^|[.\s_\-[({【])(1080p|1080i|1920[x×]1080p?)(?:$|[.\s_\-}\])】])`)},
		{"720p", engine.Res720p, regexp.MustCompile(`(?i)(?:^|[.\s_\-[({【])(720p|1280[x×]720p?)(?:$|[.\s_\-}\])】])`)},
		{"480p", engine.Res480p, regexp.MustCompile(`(?i)(?:^|[.\s_\-[({【])(576p|480p|sd)(?:$|[.\s_\-}\])】])`)},
	}
	sourceRules = []tagRule{
		{"REMUX", regexp.MustCompile(`(?i)\bremux\b`)},
		{"WEB-DL", regexp.MustCompile(`(?i)\bweb[-.\s_]?dl\b`)},
		{"WEBRip", regexp.MustCompile(`(?i)\bweb[-.\s_]?rip\b`)},
		{"BluRay", regexp.MustCompile(`(?i)\bblu[-.\s_]?ray\b|\bbdrip\b`)},
		{"HDTV", regexp.MustCompile(`(?i)\bhdtv\b`)},
	}
	hdrRules = []tagRule{
		{"HDR10+", regexp.MustCompile(`(?i)hdr10\+|hdr10plus`)},
		{"HDR10", regexp.MustCompile(`(?i)hdr10`)},
		{"HDR", regexp.MustCompile(`(?i)\bhdr\b`)},
		{"HLG", regexp.MustCompile(`(?i)\bhlg\b`)},
	}
	codecRules = []tagRule{
		{"HEVC", regexp.MustCompile(`(?i)\b(hevc|h[.\s_]?265|x265)\b`)},
		{"AVC", regexp.MustCompile(`(?i)\b(avc|h[.\s_]?264|x264)\b`)},
		{"AV1", regexp.MustCompile(`(?i)\bav1\b`)},
		{"VP9", regexp.MustCompile(`(?i)\bvp9\b`)},
	}
	editionRules = []tagRule{
		{"IMAX", regexp.MustCompile(`(?i)\bimax\b`)},
		{"Director's Cut", regexp.MustCompile(`(?i)director'?s[.\s_]?cut`)},
		{"Extended", regexp.MustCompile(`(?i)\bextended\b`)},
		{"Remastered", regexp.MustCompile(`(?i)\bremastered\b`)},
	}
)

func firstTagMatch(rules []tagRule, s string) string {
	for _, r := range rules {
		if r.re.MatchString(s) {
			return r.label
		}
	}
	return ""
}

// ParseTemplate 解析并静态校验相对路径命名模板，支持 `{field}`、`:02` 与可选片段 `{{...}}`。
func ParseTemplate(source string) (*ParsedTemplate, error) {
	if source == "" {
		return nil, errors.New("模板不能为空")
	}
	if strings.HasPrefix(source, "/") || strings.HasPrefix(source, `\`) || isWindowsDrivePath(source) {
		return nil, errors.New("模板必须是相对路径")
	}
	if strings.Contains(source, `\`) {
		return nil, errors.New("模板不能包含反斜杠")
	}
	rawSegs := strings.Split(source, "/")
	segs := make([][]templateToken, 0, len(rawSegs))
	for _, seg := range rawSegs {
		if seg == "" {
			return nil, errors.New("模板不能包含空路径段")
		}
		if seg == "." || seg == ".." {
			return nil, errors.New("模板不能包含 . 或 .. 路径段")
		}
		toks, err := parseTemplateSegment(seg)
		if err != nil {
			return nil, err
		}
		segs = append(segs, toks)
	}
	return &ParsedTemplate{raw: source, segments: segs}, nil
}

func parseTemplateSegment(seg string) ([]templateToken, error) {
	var out []templateToken
	pushLit := func(dst *[]templateToken, lit string) error {
		if lit == "" {
			return nil
		}
		if err := validateLiteral(lit); err != nil {
			return err
		}
		*dst = append(*dst, templateToken{value: lit})
		return nil
	}
	for i := 0; i < len(seg); {
		if strings.HasPrefix(seg[i:], "{{") {
			i += 2
			var inner []templateToken
			litStart, closed := i, false
			for i < len(seg) {
				if strings.HasPrefix(seg[i:], "}}") {
					if err := pushLit(&inner, seg[litStart:i]); err != nil {
						return nil, err
					}
					i += 2
					closed = true
					break
				}
				if strings.HasPrefix(seg[i:], "{{") {
					return nil, errors.New("可选片段不能嵌套")
				}
				if seg[i] == '}' {
					return nil, errors.New("模板包含未配对的 }")
				}
				if seg[i] == '{' {
					if err := pushLit(&inner, seg[litStart:i]); err != nil {
						return nil, err
					}
					tok, next, err := parseFieldToken(seg, i)
					if err != nil {
						return nil, err
					}
					inner, i, litStart = append(inner, tok), next, next
					continue
				}
				i++
			}
			if !closed {
				return nil, errors.New("模板包含未配对的 {{")
			}
			hasField := false
			for _, tk := range inner {
				if tk.isField {
					hasField = true
					break
				}
			}
			if !hasField {
				return nil, errors.New("可选片段必须至少包含一个模板字段")
			}
			out = append(out, templateToken{isOptional: true, children: inner})
			continue
		}
		if seg[i] == '}' {
			return nil, errors.New("模板包含未配对的 }")
		}
		if seg[i] == '{' {
			tok, next, err := parseFieldToken(seg, i)
			if err != nil {
				return nil, err
			}
			out, i = append(out, tok), next
			continue
		}
		j := i
		for j < len(seg) && seg[j] != '{' && seg[j] != '}' {
			j++
		}
		if err := pushLit(&out, seg[i:j]); err != nil {
			return nil, err
		}
		i = j
	}
	return out, nil
}

func parseFieldToken(seg string, open int) (templateToken, int, error) {
	relClose := strings.IndexByte(seg[open+1:], '}')
	if relClose < 0 {
		return templateToken{}, 0, errors.New("模板包含未配对的 {")
	}
	closeIdx := open + 1 + relClose
	body := seg[open+1 : closeIdx]
	if strings.ContainsRune(body, '{') {
		return templateToken{}, 0, errors.New("模板字段不能嵌套")
	}
	m := reFieldBody.FindStringSubmatch(body)
	if m == nil {
		return templateToken{}, 0, fmt.Errorf("未知或非法模板字段：{%s}", body)
	}
	field, pad2 := m[1], m[2] == "02"
	if _, ok := supportedFields[field]; !ok {
		return templateToken{}, 0, fmt.Errorf("不支持的模板字段：{%s}", field)
	}
	if pad2 && field != "season" && field != "episode" {
		return templateToken{}, 0, fmt.Errorf("字段 %s 不支持 :02 补零格式", field)
	}
	return templateToken{isField: true, field: field, pad2: pad2}, closeIdx + 1, nil
}

// Render 按变量渲染模板为安全的 `/` 分隔相对路径。
func (t *ParsedTemplate) Render(v NamingValues) (string, error) {
	parts := make([]string, 0, len(t.segments))
	for _, segTokens := range t.segments {
		var b strings.Builder
		for _, tok := range segTokens {
			s, err := renderToken(tok, v)
			if err != nil {
				return "", err
			}
			b.WriteString(s)
		}
		seg := SanitizeRenderedSegment(b.String())
		if err := ValidateRenderedSegment(seg); err != nil {
			return "", err
		}
		parts = append(parts, seg)
	}
	return strings.Join(parts, "/"), nil
}

func renderToken(tok templateToken, v NamingValues) (string, error) {
	if !tok.isOptional {
		if tok.isField {
			return lookupFieldValue(tok, v)
		}
		return tok.value, nil
	}
	var b strings.Builder
	hasVal := false
	for _, ch := range tok.children {
		s, err := renderToken(ch, v)
		if err != nil {
			return "", err
		}
		if ch.isField && s != "" {
			hasVal = true
		}
		b.WriteString(s)
	}
	if !hasVal {
		return "", nil
	}
	return b.String(), nil
}

func fmtInt(n int, has, pad2 bool) string {
	if !has && n <= 0 {
		return ""
	}
	if pad2 {
		return fmt.Sprintf("%02d", n)
	}
	return strconv.Itoa(n)
}

func lookupFieldValue(tok templateToken, v NamingValues) (string, error) {
	switch tok.field {
	case "year":
		return fmtInt(v.Year, v.HasYear, false), nil
	case "tmdbId":
		return fmtInt(v.TMDBID, false, false), nil
	case "season":
		return fmtInt(v.Season, v.HasSeason, tok.pad2), nil
	case "episode":
		return fmtInt(v.Episode, v.HasEpisode, tok.pad2), nil
	case "ext":
		if v.Ext != "" && !reExtValid.MatchString(v.Ext) {
			return "", fmt.Errorf("扩展名格式非法：%s", v.Ext)
		}
		return v.Ext, nil
	}
	m := map[string]string{
		"title": v.Title, "originalTitle": v.OriginalTitle, "episodeCode": v.EpisodeCode,
		"resolution": v.Resolution, "videoSource": v.VideoSource, "dynamicRange": v.DynamicRange,
		"videoCodec": v.VideoCodec, "audioCodec": v.AudioCodec, "fps": v.FPS, "edition": v.Edition,
		"releaseGroup": v.ReleaseGroup, "group": v.ReleaseGroup, "mediaTags": v.MediaTags, "originalName": v.OriginalName,
	}
	return SanitizePathSegment(m[tok.field]), nil
}

// PreviewTemplate 纯函数预览模板渲染结果。
func PreviewTemplate(source string, values NamingValues) (string, error) {
	tpl, err := ParseTemplate(source)
	if err != nil {
		return "", err
	}
	return tpl.Render(values)
}

// SanitizePathSegment 清洗单个变量或路径段：去除路径穿越片段、Windows 非法字符与保留设备名。
func SanitizePathSegment(s string) string {
	if s = strings.TrimSpace(s); s == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r < 0x20 || strings.ContainsRune(`<>:"|?*\/`, r) {
			b.WriteByte(' ')
		} else {
			b.WriteRune(r)
		}
	}
	cleaned := strings.Join(strings.Fields(b.String()), " ")
	for strings.Contains(cleaned, "..") {
		cleaned = strings.ReplaceAll(cleaned, "..", ".")
	}
	cleaned = strings.Trim(cleaned, ". ")
	if cleaned != "" && reWinDevice.MatchString(cleaned) {
		return "_" + cleaned
	}
	return cleaned
}

// SanitizeRenderedSegment 清理渲染后路径段尾部非法句点/空格并防护保留设备名。
func SanitizeRenderedSegment(seg string) string {
	seg = strings.TrimRight(seg, ". ")
	if seg != "" && reWinDevice.MatchString(seg) {
		return "_" + seg
	}
	return seg
}

func validateLiteral(val string) error {
	if strings.Contains(val, "..") {
		return errors.New("模板文字不能包含 ..")
	}
	if hasInvalidWinChar(val) {
		return errors.New("模板文字包含 Windows 文件名非法字符")
	}
	return nil
}

// ValidateRenderedSegment 严格校验单个渲染后路径段是否安全。
func ValidateRenderedSegment(seg string) error {
	if seg == "" {
		return errors.New("路径段不能为空")
	}
	if seg == "." || seg == ".." || strings.Contains(seg, "..") {
		return errors.New("路径段包含不安全的相对跳转")
	}
	if hasInvalidWinChar(seg) {
		return errors.New("路径段包含 Windows 非法字符")
	}
	if last, _ := utf8.DecodeLastRuneInString(seg); last == '.' || last == ' ' {
		return errors.New("文件名不能以句点或空格结尾")
	}
	if reWinDevice.MatchString(seg) {
		return errors.New("文件名不能使用 Windows 保留设备名")
	}
	return nil
}

// ValidateRelativePath 校验相对路径是否安全无穿越。
func ValidateRelativePath(rel string) error {
	if rel == "" || strings.HasPrefix(rel, "/") || strings.HasPrefix(rel, `\`) || isWindowsDrivePath(rel) || strings.Contains(rel, `\`) {
		return errors.New("路径必须是安全的相对路径")
	}
	for _, seg := range strings.Split(rel, "/") {
		if err := ValidateRenderedSegment(seg); err != nil {
			return err
		}
	}
	return nil
}

func hasInvalidWinChar(s string) bool {
	for _, r := range s {
		if r < 0x20 || strings.ContainsRune(`<>:"|?*\/`, r) {
			return true
		}
	}
	return false
}

func isWindowsDrivePath(s string) bool {
	return len(s) >= 2 && unicode.IsLetter(rune(s[0])) && s[1] == ':'
}

func splitParentAndName(p string) (parent, name string) {
	if idx := strings.LastIndexByte(p, '/'); idx >= 0 {
		return p[:idx+1], p[idx+1:]
	}
	return "", p
}

func splitStemAndExt(name string) (stem, ext string) {
	if dot := strings.LastIndexByte(name, '.'); dot > 0 {
		return name[:dot], name[dot:]
	}
	return name, ""
}

// ExtractMediaTechTags 复用 engine.ParseMediaName 并补充片源/动态范围/音轨/帧率/版本/压制组标签。
func ExtractMediaTechTags(filename, overrideRes, overrideEdition string) MediaTechTags {
	_, leaf := splitParentAndName(strings.TrimSpace(filename))
	stem, _ := splitStemAndExt(leaf)
	parsed := engine.ParseMediaName(leaf)

	res := strings.TrimSpace(overrideRes)
	if res == "" {
		if res = ResolutionLabel(parsed.Resolution); res == "" {
			res = ParseResolutionLabel(stem)
		}
	}
	videoSource := firstTagMatch(sourceRules, stem)
	var dr []string
	if parsed.DolbyVision || reDV.MatchString(stem) {
		dr = append(dr, "DV")
	}
	if h := firstTagMatch(hdrRules, stem); h != "" {
		dr = append(dr, h)
	} else if parsed.HDR {
		dr = append(dr, "HDR")
	}
	dynamicRange := strings.Join(dr, ".")

	videoCodec := parsed.VideoCodec
	if videoCodec == "H264" {
		videoCodec = "AVC"
	} else if videoCodec == "" {
		videoCodec = firstTagMatch(codecRules, stem)
	}

	hasTrueHD, hasDDP, hasAtmos := reTrueHD.MatchString(stem), reDDP.MatchString(stem), reAtmos.MatchString(stem)
	hasDTSHDMA := reDTSHDMA.MatchString(stem)
	audioCodec := ""
	switch {
	case hasTrueHD && hasAtmos:
		audioCodec = "TrueHD.Atmos"
	case hasDDP && hasAtmos:
		audioCodec = "DDP.Atmos"
	case hasAtmos:
		audioCodec = "Atmos"
	case hasTrueHD:
		audioCodec = "TrueHD"
	case hasDTSHDMA:
		audioCodec = "DTS-HD.MA"
	case reDTSHD.MatchString(stem):
		audioCodec = "DTS-HD"
	case reDTSX.MatchString(stem):
		audioCodec = "DTS-X"
	case reDTS.MatchString(stem):
		audioCodec = "DTS"
	case hasDDP:
		audioCodec = "DDP"
	case reAC3.MatchString(stem):
		audioCodec = "AC3"
	case reFLAC.MatchString(stem):
		audioCodec = "FLAC"
	case reAAC.MatchString(stem):
		audioCodec = "AAC"
	}

	fps := ""
	if m := reFPS.FindStringSubmatch(stem); len(m) == 2 {
		fps = m[1] + "fps"
	}
	edition := strings.TrimSpace(overrideEdition)
	if edition == "" {
		edition = firstTagMatch(editionRules, stem)
	}
	group := parsed.ReleaseGroup
	if group == "" {
		if m := reGroupTail.FindStringSubmatch(stem); len(m) == 2 && !hasInvalidWinChar(m[1]) && !reWinDevice.MatchString(m[1]) {
			group = m[1]
		}
	}
	if _, isNoise := noiseGroupSet[strings.ToLower(group)]; isNoise {
		group = ""
	}

	seen := make(map[string]struct{}, 7)
	var ordered []string
	for _, tag := range []string{res, edition, videoSource, dynamicRange, videoCodec, audioCodec, fps} {
		if tag == "" {
			continue
		}
		if _, ok := seen[tag]; !ok {
			seen[tag] = struct{}{}
			ordered = append(ordered, tag)
		}
	}
	return MediaTechTags{
		Resolution: res, VideoSource: videoSource, DynamicRange: dynamicRange, VideoCodec: videoCodec,
		AudioCodec: audioCodec, FPS: fps, Edition: edition, ReleaseGroup: group,
		MediaTags: strings.Join(ordered, "."), IsPTGroup: parsed.IsPTGroup,
	}
}

// ResolutionLabel 将 engine 分辨率档位转换为标准文本标签。
func ResolutionLabel(rank int) string {
	switch rank {
	case engine.Res4320p:
		return "4320p"
	case engine.Res2160p:
		return "2160p"
	case engine.Res1080p:
		return "1080p"
	case engine.Res720p:
		return "720p"
	case engine.Res480p:
		return "480p"
	default:
		return ""
	}
}

// ParseResolutionRank 解析文本中的分辨率等级（未知返回 -1）。
func ParseResolutionRank(text string) int {
	if text == "" {
		return -1
	}
	if r := engine.ParseMediaName(text).Resolution; r > engine.ResUnknown {
		return r
	}
	for _, rule := range resRules {
		if rule.re.MatchString(text) {
			return rule.rank
		}
	}
	return -1
}

// ParseResolutionLabel 解析文本中的标准分辨率标签。
func ParseResolutionLabel(text string) string {
	for _, rule := range resRules {
		if rule.re.MatchString(text) {
			return rule.label
		}
	}
	return ""
}

// RenderExpectedVideoTarget 根据确认身份与源文件名渲染目标相对路径，强制保留源扩展名及大小写。
func RenderExpectedVideoTarget(identity MediaIdentity, sourceFilename string, templates NamingTemplates, tagSourceName string) (RenderedTarget, error) {
	m := MergeTemplates(templates)
	parse := func(kind, src string) (*ParsedTemplate, error) {
		p, err := ParseTemplate(src)
		if err != nil {
			return nil, fmt.Errorf("%s模板无效：%w", kind, err)
		}
		return p, nil
	}
	pMovieDir, err := parse("电影目录", m.MovieDirectory)
	if err != nil {
		return RenderedTarget{}, err
	}
	pMovieFile, err := parse("电影文件", m.MovieFile)
	if err != nil {
		return RenderedTarget{}, err
	}
	pTVDir, err := parse("剧集目录", m.TVDirectory)
	if err != nil {
		return RenderedTarget{}, err
	}
	pSeasonDir, err := parse("季目录", m.SeasonDirectory)
	if err != nil {
		return RenderedTarget{}, err
	}
	pEpFile, err := parse("分集文件", m.EpisodeFile)
	if err != nil {
		return RenderedTarget{}, err
	}

	_, leaf := splitParentAndName(sourceFilename)
	stem, ext := splitStemAndExt(leaf)
	tech := ExtractMediaTechTags(leaf, identity.Resolution, identity.Edition)
	if tagSourceName != "" {
		fb := ExtractMediaTechTags(tagSourceName, identity.Resolution, identity.Edition)
		pick := func(dst *string, src string) {
			if *dst == "" {
				*dst = src
			}
		}
		pick(&tech.Resolution, fb.Resolution)
		pick(&tech.VideoSource, fb.VideoSource)
		pick(&tech.DynamicRange, fb.DynamicRange)
		pick(&tech.VideoCodec, fb.VideoCodec)
		pick(&tech.AudioCodec, fb.AudioCodec)
		pick(&tech.FPS, fb.FPS)
		pick(&tech.Edition, fb.Edition)
		pick(&tech.ReleaseGroup, fb.ReleaseGroup)
		pick(&tech.MediaTags, fb.MediaTags)
	}
	origTitle := identity.OriginalTitle
	if origTitle == "" {
		origTitle = identity.Title
	}
	vals := NamingValues{
		Title: identity.Title, OriginalTitle: origTitle, Year: identity.Year, HasYear: identity.Year > 0,
		TMDBID: identity.TMDBID, Season: identity.Season, HasSeason: identity.HasSeason || identity.Season > 0,
		Episode: identity.Episode, HasEpisode: identity.HasEpisode || identity.Episode > 0, EpisodeCode: identity.EpisodeCode,
		Resolution: tech.Resolution, VideoSource: tech.VideoSource, DynamicRange: tech.DynamicRange,
		VideoCodec: tech.VideoCodec, AudioCodec: tech.AudioCodec, FPS: tech.FPS, Edition: tech.Edition,
		ReleaseGroup: tech.ReleaseGroup, MediaTags: tech.MediaTags, OriginalName: stem, Ext: ext,
	}

	var relDir, fileName string
	if identity.MediaType == MediaMovie {
		if relDir, err = pMovieDir.Render(vals); err != nil {
			return RenderedTarget{}, err
		}
		if fileName, err = pMovieFile.Render(vals); err != nil {
			return RenderedTarget{}, err
		}
	} else {
		showDir, rerr := pTVDir.Render(vals)
		if rerr != nil {
			return RenderedTarget{}, rerr
		}
		seasonDir, rerr := pSeasonDir.Render(vals)
		if rerr != nil {
			return RenderedTarget{}, rerr
		}
		relDir = path.Join(showDir, seasonDir)
		if fileName, err = pEpFile.Render(vals); err != nil {
			return RenderedTarget{}, err
		}
	}
	if strings.Contains(fileName, "/") {
		return RenderedTarget{}, errors.New("文件模板只能渲染单个文件名，不能包含目录层级")
	}
	if _, targetExt := splitStemAndExt(fileName); targetExt != ext {
		return RenderedTarget{}, errors.New("模板必须保留原文件扩展名及大小写")
	}
	return RenderedTarget{RelativeDir: relDir, FileName: fileName, RelativePath: relDir + "/" + fileName}, nil
}

// AddStableCollisionSuffix 在检测到多版本或同名碰撞时，于扩展名前追加稳定哈希后缀。
func AddStableCollisionSuffix(relPath, stableKey string) (string, error) {
	if stableKey == "" {
		return "", errors.New("stableKey 不能为空")
	}
	if err := ValidateRelativePath(relPath); err != nil {
		return "", err
	}
	parent, name := splitParentAndName(relPath)
	stem, ext := splitStemAndExt(name)
	if stem == "" {
		return "", errors.New("目标文件名不能为空")
	}
	return fmt.Sprintf("%s%s (%08x)%s", parent, stem, uint32(engine.Fingerprint64(stableKey)), ext), nil
}

// DeriveSubtitlePath 为伴随外挂字幕生成目标路径，完整保留语言、forced 标记与原扩展名大小写。
func DeriveSubtitlePath(sourceVideoPath, sourceSubtitlePath, targetVideoPath string) (string, bool, error) {
	for _, p := range []string{sourceVideoPath, sourceSubtitlePath, targetVideoPath} {
		if err := ValidateRelativePath(p); err != nil {
			return "", false, err
		}
	}
	svParent, svName := splitParentAndName(sourceVideoPath)
	ssParent, ssName := splitParentAndName(sourceSubtitlePath)
	tvParent, tvName := splitParentAndName(targetVideoPath)
	svStem, _ := splitStemAndExt(svName)
	ssStem, ssExt := splitStemAndExt(ssName)
	tvStem, _ := splitStemAndExt(tvName)
	if svStem == "" || ssStem == "" || tvStem == "" || ssExt == "" || svParent != ssParent {
		return "", false, nil
	}
	if !strings.HasPrefix(strings.ToLower(ssStem), strings.ToLower(svStem)) {
		return "", false, nil
	}
	tail := ssStem[len(svStem):]
	if tail != "" && !strings.ContainsRune("._ -", rune(tail[0])) {
		return "", false, nil
	}
	if strings.Contains(tail, "..") || hasInvalidWinChar(tail) {
		return "", false, errors.New("字幕后缀包含非法字符或路径穿越")
	}
	result := tvParent + tvStem + tail + ssExt
	_, resultName := splitParentAndName(result)
	if err := ValidateRenderedSegment(resultName); err != nil {
		return "", false, err
	}
	return result, true, nil
}

// ExtractSubtitleSuffixInfo 解析字幕文件相对视频主干的语言标记、forced 标记与特效属性。
func ExtractSubtitleSuffixInfo(videoName, subtitleName string) SubtitleSuffixInfo {
	_, vLeaf := splitParentAndName(videoName)
	_, sLeaf := splitParentAndName(subtitleName)
	vStem, _ := splitStemAndExt(vLeaf)
	sStem, sExt := splitStemAndExt(sLeaf)
	info := SubtitleSuffixInfo{Extension: sExt}
	if vStem != "" && strings.HasPrefix(strings.ToLower(sStem), strings.ToLower(vStem)) {
		if tail := sStem[len(vStem):]; tail == "" || strings.ContainsRune("._ -", rune(tail[0])) {
			info.RawSuffix = tail
		}
	}
	parsed := engine.ParseMediaName(sLeaf)
	info.Languages = append([]string(nil), parsed.SubLangs...)
	info.Forced = parsed.ForcedSub || strings.Contains(strings.ToLower(info.RawSuffix), "forced")
	info.Special = parsed.SpecialSub || strings.EqualFold(sExt, ".ass") || strings.EqualFold(sExt, ".ssa")
	return info
}

// IsVideoFilename 判断文件名是否为支持的视频文件。
func IsVideoFilename(name string) bool {
	_, ext := splitStemAndExt(strings.TrimSpace(name))
	_, ok := videoExtSet[strings.ToLower(ext)]
	return ok
}

// IsSubtitleFilename 判断文件名是否为支持的外挂字幕文件。
func IsSubtitleFilename(name string) bool {
	_, ext := splitStemAndExt(strings.TrimSpace(name))
	_, ok := subtitleExtSet[strings.ToLower(ext)]
	return ok
}

// MatchesCompanionSubtitle 判断候选字幕是否与指定视频主干名严格配对。
func MatchesCompanionSubtitle(videoName, subtitleName string) bool {
	if !IsSubtitleFilename(subtitleName) {
		return false
	}
	_, vLeaf := splitParentAndName(strings.TrimSpace(videoName))
	_, sLeaf := splitParentAndName(strings.TrimSpace(subtitleName))
	vStem, _ := splitStemAndExt(vLeaf)
	sStem, _ := splitStemAndExt(sLeaf)
	if vStem == "" || sStem == "" {
		return false
	}
	lv, ls := strings.ToLower(vStem), strings.ToLower(sStem)
	return ls == lv || (strings.HasPrefix(ls, lv) && strings.ContainsRune("._ -", rune(ls[len(lv)])))
}

// IsPTRelease 判断文件名列表是否命中 PT 站压制组或显式 PT 标记。
func IsPTRelease(names []string) (bool, string) {
	for _, raw := range names {
		if raw == "" {
			continue
		}
		if p := engine.ParseMediaName(raw); p.IsPTGroup {
			if p.ReleaseGroup != "" {
				return true, fmt.Sprintf("PT来源（%s）", p.ReleaseGroup)
			}
			return true, "PT来源（PT官组）"
		}
		if rePTExplicit.MatchString(raw) {
			return true, "PT来源（PT）"
		}
	}
	return false, ""
}

// IsSpecialSubtitle 判断文件名或伴随字幕是否包含特效字幕。
func IsSpecialSubtitle(names, companionSubtitles []string) (bool, string) {
	for _, sub := range companionSubtitles {
		if _, ext := splitStemAndExt(strings.TrimSpace(sub)); strings.EqualFold(ext, ".ass") || strings.EqualFold(ext, ".ssa") {
			return true, "含特效字幕（ASS/SSA）"
		}
	}
	for _, raw := range names {
		if raw == "" {
			continue
		}
		stem, ext := splitStemAndExt(strings.TrimSpace(raw))
		if strings.EqualFold(ext, ".ass") || strings.EqualFold(ext, ".ssa") || reSpecSubTag.MatchString(stem) {
			return true, "含特效字幕（ASS/SSA）"
		}
		if reSpecSubKW.MatchString(raw) {
			return true, "含特效字幕"
		}
	}
	return false, ""
}
