package engine

import (
	"slices"
	"strings"
	"unicode/utf8"
)

// 分辨率枚举档位常量。
const (
	ResUnknown = 0
	Res480p    = 1
	Res720p    = 2
	Res1080p   = 3
	Res2160p   = 4 // 4K / UHD
	Res4320p   = 5 // 8K
)

const maxLexTokens = 64

// ParsedMedia 保存单遍词法扫描提取的媒体文件名结构化元数据。
type ParsedMedia struct {
	Raw            string
	Title          string
	Year           int
	Season         int
	Episodes       []int
	Resolution     int
	HDR            bool
	DolbyVision    bool
	VideoCodec     string   // "HEVC" / "H264" / "AV1" / ""
	SubLangs       []string // "chs" / "cht" / "eng" / "jpn" / "bilingual"
	ForcedSub      bool
	SpecialSub     bool
	ReleaseGroup   string
	IsPTGroup      bool
	IsSubtitleFile bool
	IsVideoFile    bool
}

type lexToken struct {
	start       int
	end         int
	delimBefore byte
	bracket     bool
	isMeta      bool
	isLeadGroup bool
}

var ptOfficialGroups = map[string]struct{}{
	"cmct":         {},
	"wiki":         {},
	"frds":         {},
	"chd":          {},
	"ttg":          {},
	"mteam":        {},
	"ourbits":      {},
	"hdsky":        {},
	"pter":         {},
	"lemonhd":      {},
	"beast":        {},
	"hdhome":       {},
	"hdchina":      {},
	"hdc":          {},
	"audiences":    {},
	"ade":          {},
	"adweb":        {},
	"cmctv":        {},
	"hds":          {},
	"chdbits":      {},
	"ubits":        {},
	"hhweb":        {},
	"hhd":          {},
	"mweb":         {},
	"npuer":        {},
	"tjupt":        {},
	"springsunday": {},
	"ssd":          {},
	"keepfrds":     {},
	"qhstudio":     {},
	"beasthd":      {},
	"zmweb":        {},
	"agsvweb":      {},
}

// ParseMediaName 使用单遍零正则词法扫描器解析媒体文件名。
// 热路径在栈上完成切分与判定，仅在构造最终标题或非空切片时产生必要分配。
func ParseMediaName(name string) ParsedMedia {
	res := ParsedMedia{Raw: name}
	base := strings.TrimSpace(name)
	if base == "" {
		return res
	}

	// 1. 剥离路径前缀，仅解析文件名主体。
	if slash := strings.LastIndexAny(base, `/\`); slash >= 0 {
		base = base[slash+1:]
	}

	// 2. 识别扩展名并区分视频/字幕文件。
	if dot := strings.LastIndexByte(base, '.'); dot > 0 && dot < len(base)-1 {
		ext := base[dot+1:]
		if len(ext) <= 5 {
			if isVideoExt(ext) {
				res.IsVideoFile = true
				base = base[:dot]
			} else if isSubtitleExt(ext) {
				res.IsSubtitleFile = true
				if eqFoldASCII(ext, "ass") || eqFoldASCII(ext, "ssa") {
					res.SpecialSub = true
				}
				base = base[:dot]
			}
		}
	}

	// 3. 单遍切分 token 到栈数组，记录前置分隔符与括号状态。
	var tokBuf [maxLexTokens]lexToken
	nTok := 0
	var lastDelim byte
	bracketDepth := 0
	i := 0
	for i < len(base) {
		r, size := utf8.DecodeRuneInString(base[i:])
		if isLexDelim(r) {
			if r == '[' || r == '【' || r == '(' || r == '（' || r == '{' {
				bracketDepth++
				if r == '[' || r == '【' {
					lastDelim = '['
				} else {
					lastDelim = '('
				}
			} else if r == ']' || r == '】' || r == ')' || r == '）' || r == '}' {
				if bracketDepth > 0 {
					bracketDepth--
				}
				lastDelim = ']'
			} else if size == 1 {
				lastDelim = byte(r)
			} else {
				lastDelim = ' '
			}
			i += size
			continue
		}

		start := i
		inBracket := bracketDepth > 0
		delim := lastDelim
		i += size
		for i < len(base) {
			nr, nsize := utf8.DecodeRuneInString(base[i:])
			if isLexDelim(nr) {
				break
			}
			i += nsize
		}
		if nTok < maxLexTokens {
			tokBuf[nTok] = lexToken{
				start:       start,
				end:         i,
				delimBefore: delim,
				bracket:     inBracket,
			}
			nTok++
		}
		lastDelim = 0
	}

	if nTok == 0 {
		return res
	}
	tokens := tokBuf[:nTok]

	// 4. 识别片头括号发布组（如 [VCB-Studio] 葬送的芙莉莲 ...）。
	firstTitleIdx := 0
	if tokens[0].bracket && tokens[0].delimBefore == '[' && nTok >= 2 {
		grpEnd := 0
		for j := 0; j < nTok-1 && tokens[j].bracket; j++ {
			if j > 0 && tokens[j].delimBefore == ']' {
				break
			}
			grpEnd = j
		}
		// 若该括号段内不是纯数字集数、年份或技术标签，则视为片头发布组。
		leadSpan := base[tokens[0].start:tokens[grpEnd].end]
		if !isPureDigits(leadSpan) && !isResolutionToken(leadSpan) && parseYearToken(leadSpan) == 0 && !isKnownMetaWord(leadSpan) {
			res.ReleaseGroup = leadSpan
			res.IsPTGroup = isPTGroup(leadSpan)
			for j := 0; j <= grpEnd; j++ {
				tokens[j].isLeadGroup = true
				tokens[j].isMeta = true
			}
			firstTitleIdx = grpEnd + 1
		}
	}

	// 5. 逐 token 识别元数据（年份、季集、分辨率、HDR/DV、编码、字幕、技术词）。
	var epStack [32]int
	epList := epStack[:0]
	var subChs, subCht, subEng, subJpn, subBi bool
	firstMetaIdx := nTok

	markMeta := func(idx int) {
		tokens[idx].isMeta = true
		if idx >= firstTitleIdx && idx < firstMetaIdx {
			firstMetaIdx = idx
		}
	}

	for idx := firstTitleIdx; idx < nTok; idx++ {
		tok := base[tokens[idx].start:tokens[idx].end]

		// 复合技术词：H.265 / H.264
		if (eqFoldASCII(tok, "h") || eqFoldASCII(tok, "x")) && idx+1 < nTok {
			next := base[tokens[idx+1].start:tokens[idx+1].end]
			if eqFoldASCII(next, "265") && tokens[idx+1].delimBefore == '.' {
				if res.VideoCodec == "" {
					res.VideoCodec = "HEVC"
				}
				markMeta(idx)
				markMeta(idx + 1)
				idx++
				continue
			}
			if eqFoldASCII(next, "264") && tokens[idx+1].delimBefore == '.' {
				if res.VideoCodec == "" {
					res.VideoCodec = "H264"
				}
				markMeta(idx)
				markMeta(idx + 1)
				idx++
				continue
			}
		}

		// 复合技术词：WEB-DL / Blu-Ray / DTS-HD / DTS-X / AC-3
		if eqFoldASCII(tok, "web") && idx+1 < nTok && eqFoldASCII(base[tokens[idx+1].start:tokens[idx+1].end], "dl") {
			markMeta(idx)
			markMeta(idx + 1)
			idx++
			continue
		}
		if eqFoldASCII(tok, "blu") && idx+1 < nTok && eqFoldASCII(base[tokens[idx+1].start:tokens[idx+1].end], "ray") {
			markMeta(idx)
			markMeta(idx + 1)
			idx++
			continue
		}
		if eqFoldASCII(tok, "dts") && idx+1 < nTok {
			next := base[tokens[idx+1].start:tokens[idx+1].end]
			if eqFoldASCII(next, "hd") || eqFoldASCII(next, "x") || eqFoldASCII(next, "ma") {
				markMeta(idx)
				markMeta(idx + 1)
				idx++
				continue
			}
		}
		if eqFoldASCII(tok, "dolby") && idx+1 < nTok && eqFoldASCII(base[tokens[idx+1].start:tokens[idx+1].end], "vision") {
			res.DolbyVision = true
			markMeta(idx)
			markMeta(idx + 1)
			idx++
			continue
		}

		// 复合字幕语言标签：zh-CN / zh-Hans / zh-TW / zh-HK / zh-Hant
		if eqFoldASCII(tok, "zh") && idx+1 < nTok && tokens[idx+1].delimBefore == '-' {
			next := base[tokens[idx+1].start:tokens[idx+1].end]
			if eqFoldASCII(next, "cn") || eqFoldASCII(next, "hans") || eqFoldASCII(next, "sg") {
				subChs = true
				markMeta(idx)
				markMeta(idx + 1)
				idx++
				continue
			}
			if eqFoldASCII(next, "tw") || eqFoldASCII(next, "hk") || eqFoldASCII(next, "hant") {
				subCht = true
				markMeta(idx)
				markMeta(idx + 1)
				idx++
				continue
			}
		}

		// Season 1
		if eqFoldASCII(tok, "season") && idx+1 < nTok {
			if s, ok := parseSmallInt(base[tokens[idx+1].start:tokens[idx+1].end], 1, 99); ok {
				if res.Season == 0 {
					res.Season = s
				}
				markMeta(idx)
				markMeta(idx + 1)
				idx++
				continue
			}
		}

		// 季集组合：S01E02 / S01E01E02 / S01E01-E05 / S01E01-05 / S01
		if s, eps, matched := parseSeasonEpToken(tok); matched {
			if s > 0 && res.Season == 0 {
				res.Season = s
			}
			epList = append(epList, eps...)
			markMeta(idx)
			// 处理紧随的 -E05 / -05 / ~05 连续集范围。
			if len(eps) > 0 && idx+1 < nTok && (tokens[idx+1].delimBefore == '-' || tokens[idx+1].delimBefore == '~') {
				next := base[tokens[idx+1].start:tokens[idx+1].end]
				if endEp, ok := parseEpSuffixNumber(next); ok {
					startEp := eps[len(eps)-1]
					if endEp > startEp && endEp-startEp <= 200 {
						for e := startEp + 1; e <= endEp; e++ {
							epList = append(epList, e)
						}
						markMeta(idx + 1)
						idx++
					}
				}
			}
			continue
		}

		// 中文季集：第1季 / 第一季 / 第3集 / 第03话 / 第1-5集
		if s, eps, ok := parseChineseSeasonEp(tok); ok {
			if s > 0 && res.Season == 0 {
				res.Season = s
			}
			epList = append(epList, eps...)
			markMeta(idx)
			continue
		}
		if tok == "第" && idx+2 < nTok && tokens[idx+1].delimBefore == 0 {
			// 处理“第1-5集”被 '-' 切开的情况：第 | 1 | 5集
			mid := base[tokens[idx+1].start:tokens[idx+1].end]
			right := base[tokens[idx+2].start:tokens[idx+2].end]
			if tokens[idx+2].delimBefore == '-' || tokens[idx+2].delimBefore == '~' {
				if startEp, ok1 := parseSmallInt(mid, 1, 999); ok1 {
					if endEp, ok2 := parseEpWithZhSuffix(right); ok2 && endEp >= startEp && endEp-startEp <= 200 {
						for e := startEp; e <= endEp; e++ {
							epList = append(epList, e)
						}
						markMeta(idx)
						markMeta(idx + 1)
						markMeta(idx + 2)
						idx += 2
						continue
					}
				}
			}
		}

		// 独立 EP05 / E05 / Ep.05
		if eps, ok := parseEpOnlyToken(tok); ok {
			epList = append(epList, eps...)
			markMeta(idx)
			if len(eps) > 0 && idx+1 < nTok && (tokens[idx+1].delimBefore == '-' || tokens[idx+1].delimBefore == '~') {
				next := base[tokens[idx+1].start:tokens[idx+1].end]
				if endEp, ok2 := parseEpSuffixNumber(next); ok2 {
					startEp := eps[len(eps)-1]
					if endEp > startEp && endEp-startEp <= 200 {
						for e := startEp + 1; e <= endEp; e++ {
							epList = append(epList, e)
						}
						markMeta(idx + 1)
						idx++
					}
				}
			}
			continue
		}
		if eqFoldASCII(tok, "ep") && idx+1 < nTok && tokens[idx+1].delimBefore == '.' {
			if ep, ok := parseSmallInt(base[tokens[idx+1].start:tokens[idx+1].end], 1, 999); ok {
				epList = append(epList, ep)
				markMeta(idx)
				markMeta(idx + 1)
				idx++
				continue
			}
		}

		// 连续集数范围：01-12 / 01~12（排除年份与分辨率）
		if idx+1 < nTok && (tokens[idx+1].delimBefore == '-' || tokens[idx+1].delimBefore == '~') {
			next := base[tokens[idx+1].start:tokens[idx+1].end]
			if isPureDigits(tok) && isPureDigits(next) && len(tok) <= 3 && len(next) <= 3 {
				startEp, ok1 := parseSmallInt(tok, 1, 999)
				endEp, ok2 := parseSmallInt(next, 1, 999)
				if ok1 && ok2 && endEp > startEp && endEp-startEp <= 200 {
					for e := startEp; e <= endEp; e++ {
						epList = append(epList, e)
					}
					markMeta(idx)
					markMeta(idx + 1)
					idx++
					continue
				}
			}
		}

		// 括号单集：[01] / 【03】
		if tokens[idx].bracket && isPureDigits(tok) && len(tok) <= 3 && idx > firstTitleIdx {
			if ep, ok := parseSmallInt(tok, 1, 999); ok {
				epList = append(epList, ep)
				markMeta(idx)
				continue
			}
		}

		// 分辨率
		if rTier := parseResolution(tok); rTier > 0 {
			if rTier > res.Resolution {
				res.Resolution = rTier
			}
			markMeta(idx)
			continue
		}

		// HDR / Dolby Vision
		if eqFoldASCII(tok, "hdr") || eqFoldASCII(tok, "hdr10") || eqFoldASCII(tok, "hdr10p") ||
			eqFoldASCII(tok, "hdr10plus") || eqFoldASCII(tok, "hlg") {
			res.HDR = true
			markMeta(idx)
			continue
		}
		if eqFoldASCII(tok, "dv") || eqFoldASCII(tok, "dovi") || eqFoldASCII(tok, "dolbyvision") {
			res.DolbyVision = true
			markMeta(idx)
			continue
		}

		// 视频编码
		if codec := parseVideoCodec(tok); codec != "" {
			if res.VideoCodec == "" {
				res.VideoCodec = codec
			}
			markMeta(idx)
			continue
		}

		// 年份（1900–2039），若影片名本身是年份（如 1917.2019），则把第一个保留为标题。
		if y := parseYearToken(tok); y > 0 {
			isTitleYear := false
			if idx == firstTitleIdx && idx+1 < nTok {
				if y2 := parseYearToken(base[tokens[idx+1].start:tokens[idx+1].end]); y2 > 0 {
					isTitleYear = true
				}
			}
			if !isTitleYear {
				if res.Year == 0 {
					res.Year = y
				}
				markMeta(idx)
				continue
			}
		}

		// 字幕语言与特效/强制标记（支持中文连写，如“简中特效”）
		if scanSubtitleToken(tok, &subChs, &subCht, &subEng, &subJpn, &subBi, &res.ForcedSub, &res.SpecialSub) {
			markMeta(idx)
			continue
		}

		// 常见发布/封装/音频技术词（用于截断标题边界）
		if isKnownMetaWord(tok) {
			markMeta(idx)
			continue
		}
	}

	// 6. 整理字幕语言列表。
	if subChs && subEng {
		subBi = true
	}
	if subCht && subEng {
		subBi = true
	}
	if subChs && subCht {
		subBi = true
	}
	if subBi || subChs || subCht || subEng || subJpn {
		langs := make([]string, 0, 5)
		if subChs {
			langs = append(langs, "chs")
		}
		if subCht {
			langs = append(langs, "cht")
		}
		if subEng {
			langs = append(langs, "eng")
		}
		if subJpn {
			langs = append(langs, "jpn")
		}
		if subBi {
			langs = append(langs, "bilingual")
		}
		res.SubLangs = langs
	}

	// 7. 去重并升序排列集号。
	if len(epList) > 0 {
		slices.Sort(epList)
		epList = slices.Compact(epList)
		out := make([]int, len(epList))
		copy(out, epList)
		res.Episodes = out
	}

	// 8. 提取片尾发布组（如 -CMCT / -MTeam / -WiKi / -FRDS / @OurBits）。
	if res.ReleaseGroup == "" {
		if grp, grpIdx := extractTrailingGroup(base, tokens, firstTitleIdx); grp != "" {
			res.ReleaseGroup = grp
			res.IsPTGroup = isPTGroup(grp)
			if grpIdx >= firstTitleIdx && grpIdx < firstMetaIdx {
				firstMetaIdx = grpIdx
			}
			if grpIdx >= 0 && grpIdx < nTok {
				tokens[grpIdx].isMeta = true
			}
		}
	}

	// 9. 拼接纯净片名（取片头组之后到首个元数据边界之间的有效 token）。
	var tb strings.Builder
	titleEnd := firstMetaIdx
	if titleEnd < firstTitleIdx {
		titleEnd = firstTitleIdx
	}
	for idx := firstTitleIdx; idx < titleEnd; idx++ {
		if tokens[idx].isMeta {
			continue
		}
		part := base[tokens[idx].start:tokens[idx].end]
		if part == "" {
			continue
		}
		if tb.Len() > 0 {
			tb.WriteByte(' ')
		}
		tb.WriteString(part)
	}
	title := strings.TrimSpace(tb.String())
	if title == "" {
		// 兜底：若所有 token 都被判定为元数据，保留首个非片头组 token。
		if firstTitleIdx < nTok {
			title = base[tokens[firstTitleIdx].start:tokens[firstTitleIdx].end]
		} else {
			title = base
		}
	}
	res.Title = title

	return res
}

// QualityScore 计算确定性画质评分，供常规资源零大模型秒判排序。
func QualityScore(p ParsedMedia) int {
	score := 0
	switch p.Resolution {
	case Res480p:
		score += 20
	case Res720p:
		score += 50
	case Res1080p:
		score += 100
	case Res2160p:
		score += 200
	case Res4320p:
		score += 240
	}

	if p.DolbyVision {
		score += 40
	}
	if p.HDR {
		score += 25
	}

	switch p.VideoCodec {
	case "AV1":
		score += 22
	case "HEVC", "H265":
		score += 20
	case "H264":
		score += 10
	}

	if p.IsPTGroup {
		score += 35
	}

	if p.SpecialSub {
		score += 15
	}
	if p.ForcedSub {
		score += 2
	}
	for _, lang := range p.SubLangs {
		switch lang {
		case "bilingual":
			score += 12
		case "chs":
			score += 10
		case "cht":
			score += 8
		case "eng", "jpn":
			score += 4
		}
	}
	return score
}

func isLexDelim(r rune) bool {
	switch r {
	case '.', '_', ' ', '\t', '[', ']', '(', ')', '{', '}', '-', '~', '&', '+', '/', '\\', '【', '】', '（', '）':
		return true
	default:
		return false
	}
}

func isVideoExt(ext string) bool {
	switch len(ext) {
	case 2:
		return eqFoldASCII(ext, "ts")
	case 3:
		return eqFoldASCII(ext, "mkv") || eqFoldASCII(ext, "mp4") || eqFoldASCII(ext, "avi") ||
			eqFoldASCII(ext, "mov") || eqFoldASCII(ext, "wmv") || eqFoldASCII(ext, "iso") ||
			eqFoldASCII(ext, "flv") || eqFoldASCII(ext, "mpg") || eqFoldASCII(ext, "m4v") ||
			eqFoldASCII(ext, "vob")
	case 4:
		return eqFoldASCII(ext, "rmvb") || eqFoldASCII(ext, "m2ts") || eqFoldASCII(ext, "webm") ||
			eqFoldASCII(ext, "mpeg")
	default:
		return false
	}
}

func isSubtitleExt(ext string) bool {
	switch len(ext) {
	case 3:
		return eqFoldASCII(ext, "srt") || eqFoldASCII(ext, "ass") || eqFoldASCII(ext, "ssa") ||
			eqFoldASCII(ext, "sub") || eqFoldASCII(ext, "idx") || eqFoldASCII(ext, "sup") ||
			eqFoldASCII(ext, "vtt")
	default:
		return false
	}
}

func eqFoldASCII(a, lowerB string) bool {
	if len(a) != len(lowerB) {
		return false
	}
	for i := 0; i < len(a); i++ {
		c := a[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != lowerB[i] {
			return false
		}
	}
	return true
}

func isPureDigits(s string) bool {
	if len(s) == 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func parseSmallInt(s string, minVal, maxVal int) (int, bool) {
	if len(s) == 0 || len(s) > 4 {
		return 0, false
	}
	v := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < '0' || c > '9' {
			return 0, false
		}
		v = v*10 + int(c-'0')
	}
	if v < minVal || v > maxVal {
		return 0, false
	}
	return v, true
}

func parseYearToken(tok string) int {
	if len(tok) != 4 {
		return 0
	}
	y, ok := parseSmallInt(tok, 1900, 2039)
	if !ok {
		return 0
	}
	return y
}

func parseResolution(tok string) int {
	if eqFoldASCII(tok, "4320p") || eqFoldASCII(tok, "8k") {
		return Res4320p
	}
	if eqFoldASCII(tok, "2160p") || eqFoldASCII(tok, "4k") || eqFoldASCII(tok, "uhd") {
		return Res2160p
	}
	if eqFoldASCII(tok, "1080p") || eqFoldASCII(tok, "1080i") || eqFoldASCII(tok, "fhd") {
		return Res1080p
	}
	if eqFoldASCII(tok, "720p") || eqFoldASCII(tok, "720i") {
		return Res720p
	}
	if eqFoldASCII(tok, "480p") || eqFoldASCII(tok, "576p") || eqFoldASCII(tok, "sd") {
		return Res480p
	}
	// 处理类似 Ma10p_1080p 之外的常见变体
	if len(tok) >= 5 {
		if hasSuffixFoldASCII(tok, "2160p") {
			return Res2160p
		}
		if hasSuffixFoldASCII(tok, "1080p") {
			return Res1080p
		}
		if hasSuffixFoldASCII(tok, "720p") {
			return Res720p
		}
	}
	return ResUnknown
}

func isResolutionToken(tok string) bool {
	return parseResolution(tok) > 0
}

func hasSuffixFoldASCII(s, lowerSuffix string) bool {
	if len(s) < len(lowerSuffix) {
		return false
	}
	return eqFoldASCII(s[len(s)-len(lowerSuffix):], lowerSuffix)
}

func parseVideoCodec(tok string) string {
	if eqFoldASCII(tok, "hevc") || eqFoldASCII(tok, "h265") || eqFoldASCII(tok, "x265") {
		return "HEVC"
	}
	if eqFoldASCII(tok, "h264") || eqFoldASCII(tok, "x264") || eqFoldASCII(tok, "avc") {
		return "H264"
	}
	if eqFoldASCII(tok, "av1") {
		return "AV1"
	}
	return ""
}

// parseSeasonEpToken 解析 S01、S01E02、S01E01E02 等形式。
func parseSeasonEpToken(tok string) (season int, eps []int, matched bool) {
	if len(tok) < 2 {
		return 0, nil, false
	}
	c0 := tok[0]
	if c0 != 's' && c0 != 'S' {
		return 0, nil, false
	}
	i := 1
	sStart := i
	for i < len(tok) && tok[i] >= '0' && tok[i] <= '9' {
		i++
	}
	if i == sStart || i-sStart > 2 {
		return 0, nil, false
	}
	sVal, ok := parseSmallInt(tok[sStart:i], 0, 99)
	if !ok {
		return 0, nil, false
	}
	if i == len(tok) {
		return sVal, nil, true
	}
	// 解析后续连续的 E01E02...
	for i < len(tok) {
		if tok[i] != 'e' && tok[i] != 'E' {
			return 0, nil, false
		}
		i++
		eStart := i
		for i < len(tok) && tok[i] >= '0' && tok[i] <= '9' {
			i++
		}
		if i == eStart || i-eStart > 3 {
			return 0, nil, false
		}
		eVal, ok2 := parseSmallInt(tok[eStart:i], 0, 999)
		if !ok2 {
			return 0, nil, false
		}
		eps = append(eps, eVal)
	}
	return sVal, eps, len(eps) > 0
}

func parseEpOnlyToken(tok string) ([]int, bool) {
	if len(tok) < 2 {
		return nil, false
	}
	i := 0
	if (tok[0] == 'e' || tok[0] == 'E') && (tok[1] == 'p' || tok[1] == 'P') {
		i = 2
	} else if tok[0] == 'e' || tok[0] == 'E' {
		i = 1
	} else {
		return nil, false
	}
	if i >= len(tok) {
		return nil, false
	}
	ep, ok := parseSmallInt(tok[i:], 0, 999)
	if !ok {
		return nil, false
	}
	return []int{ep}, true
}

func parseEpSuffixNumber(tok string) (int, bool) {
	if len(tok) == 0 {
		return 0, false
	}
	i := 0
	if (tok[0] == 'e' || tok[0] == 'E') && len(tok) > 1 {
		i = 1
		if (tok[1] == 'p' || tok[1] == 'P') && len(tok) > 2 {
			i = 2
		}
	}
	return parseSmallInt(tok[i:], 0, 999)
}

func parseChineseSeasonEp(tok string) (season int, eps []int, ok bool) {
	if !strings.HasPrefix(tok, "第") {
		return 0, nil, false
	}
	rest := tok[len("第"):]
	switch {
	case strings.HasSuffix(rest, "季"):
		numStr := strings.TrimSuffix(rest, "季")
		if v, good := parseArabicOrChineseNum(numStr); good && v >= 1 && v <= 99 {
			return v, nil, true
		}
	case strings.HasSuffix(rest, "集"):
		numStr := strings.TrimSuffix(rest, "集")
		if v, good := parseArabicOrChineseNum(numStr); good && v >= 1 && v <= 999 {
			return 0, []int{v}, true
		}
	case strings.HasSuffix(rest, "话"):
		numStr := strings.TrimSuffix(rest, "话")
		if v, good := parseArabicOrChineseNum(numStr); good && v >= 1 && v <= 999 {
			return 0, []int{v}, true
		}
	}
	return 0, nil, false
}

func parseEpWithZhSuffix(tok string) (int, bool) {
	switch {
	case strings.HasSuffix(tok, "集"):
		return parseArabicOrChineseNum(strings.TrimSuffix(tok, "集"))
	case strings.HasSuffix(tok, "话"):
		return parseArabicOrChineseNum(strings.TrimSuffix(tok, "话"))
	default:
		return 0, false
	}
}

func parseArabicOrChineseNum(s string) (int, bool) {
	if v, ok := parseSmallInt(s, 0, 999); ok {
		return v, true
	}
	if s == "" {
		return 0, false
	}
	total := 0
	curr := 0
	seen := false
	for _, r := range s {
		switch r {
		case '零', '〇':
			seen = true
		case '一':
			curr, seen = 1, true
		case '二', '两':
			curr, seen = 2, true
		case '三':
			curr, seen = 3, true
		case '四':
			curr, seen = 4, true
		case '五':
			curr, seen = 5, true
		case '六':
			curr, seen = 6, true
		case '七':
			curr, seen = 7, true
		case '八':
			curr, seen = 8, true
		case '九':
			curr, seen = 9, true
		case '十':
			seen = true
			if curr == 0 {
				curr = 1
			}
			total += curr * 10
			curr = 0
		case '百':
			seen = true
			if curr == 0 {
				curr = 1
			}
			total += curr * 100
			curr = 0
		default:
			return 0, false
		}
	}
	if !seen {
		return 0, false
	}
	return total + curr, true
}

func scanSubtitleToken(tok string, chs, cht, eng, jpn, bi, forced, special *bool) bool {
	matched := false
	switch {
	case eqFoldASCII(tok, "chs") || eqFoldASCII(tok, "sc") || eqFoldASCII(tok, "gb"):
		*chs = true
		matched = true
	case eqFoldASCII(tok, "cht") || eqFoldASCII(tok, "tc") || eqFoldASCII(tok, "big5"):
		*cht = true
		matched = true
	case eqFoldASCII(tok, "eng") || eqFoldASCII(tok, "en"):
		*eng = true
		matched = true
	case eqFoldASCII(tok, "jpn") || eqFoldASCII(tok, "ja") || eqFoldASCII(tok, "jp"):
		*jpn = true
		matched = true
	case eqFoldASCII(tok, "bilingual"):
		*bi = true
		matched = true
	case eqFoldASCII(tok, "forced"):
		*forced = true
		matched = true
	case eqFoldASCII(tok, "ass") || eqFoldASCII(tok, "ssa") || eqFoldASCII(tok, "special"):
		*special = true
		matched = true
	}
	if matched {
		return true
	}

	// 检测包含中文的字幕描述词（支持连写，例如“简中特效”、“双语强制”）。
	if strings.Contains(tok, "简中") || strings.Contains(tok, "简体") {
		*chs = true
		matched = true
	}
	if strings.Contains(tok, "繁中") || strings.Contains(tok, "繁体") {
		*cht = true
		matched = true
	}
	if strings.Contains(tok, "双语") || strings.Contains(tok, "中英") || strings.Contains(tok, "简英") ||
		strings.Contains(tok, "繁英") || strings.Contains(tok, "简繁") || strings.Contains(tok, "中日") {
		*bi = true
		matched = true
	}
	if strings.Contains(tok, "英文字幕") || strings.Contains(tok, "中英") || strings.Contains(tok, "简英") || strings.Contains(tok, "繁英") {
		*eng = true
		matched = true
	}
	if strings.Contains(tok, "日文字幕") || strings.Contains(tok, "中日") {
		*jpn = true
		matched = true
	}
	if strings.Contains(tok, "强制") || strings.Contains(tok, "强迫") {
		*forced = true
		matched = true
	}
	if strings.Contains(tok, "特效") {
		*special = true
		matched = true
	}
	return matched
}

func isKnownMetaWord(tok string) bool {
	if eqFoldASCII(tok, "bluray") || eqFoldASCII(tok, "bdrip") || eqFoldASCII(tok, "bdremux") ||
		eqFoldASCII(tok, "remux") || eqFoldASCII(tok, "webrip") || eqFoldASCII(tok, "webdl") ||
		eqFoldASCII(tok, "hdtv") || eqFoldASCII(tok, "hdrip") || eqFoldASCII(tok, "dvdrip") ||
		eqFoldASCII(tok, "truehd") || eqFoldASCII(tok, "atmos") || eqFoldASCII(tok, "flac") ||
		eqFoldASCII(tok, "aac") || eqFoldASCII(tok, "ac3") || eqFoldASCII(tok, "eac3") ||
		eqFoldASCII(tok, "ddp") || eqFoldASCII(tok, "ddp5") || eqFoldASCII(tok, "dd5") ||
		eqFoldASCII(tok, "lpcm") || eqFoldASCII(tok, "opus") || eqFoldASCII(tok, "mp3") ||
		eqFoldASCII(tok, "10bit") || eqFoldASCII(tok, "8bit") || eqFoldASCII(tok, "ma10p") ||
		eqFoldASCII(tok, "repack") || eqFoldASCII(tok, "proper") || eqFoldASCII(tok, "complete") ||
		eqFoldASCII(tok, "internal") || eqFoldASCII(tok, "imax") || eqFoldASCII(tok, "nf") ||
		eqFoldASCII(tok, "amzn") || eqFoldASCII(tok, "dsnp") || eqFoldASCII(tok, "atvp") ||
		eqFoldASCII(tok, "hmax") || eqFoldASCII(tok, "dts") || eqFoldASCII(tok, "hevc") ||
		eqFoldASCII(tok, "av1") || eqFoldASCII(tok, "sub") || eqFoldASCII(tok, "subs") ||
		eqFoldASCII(tok, "uncut") || eqFoldASCII(tok, "extended") || eqFoldASCII(tok, "directors") {
		return true
	}
	return false
}

func extractTrailingGroup(base string, tokens []lexToken, firstTitleIdx int) (string, int) {
	if len(tokens) == 0 {
		return "", -1
	}
	// 从末尾向前查找携带 '-' 或 '@' 前缀的发布组标识。
	for idx := len(tokens) - 1; idx > firstTitleIdx; idx-- {
		tok := base[tokens[idx].start:tokens[idx].end]
		if tokens[idx].delimBefore == '-' {
			if isValidGroupName(tok) {
				return tok, idx
			}
		}
		if at := strings.LastIndexByte(tok, '@'); at > 0 && at < len(tok)-1 {
			cand := tok[at+1:]
			if isValidGroupName(cand) {
				return cand, idx
			}
		}
		// 若末尾 token 已是字幕语言/技术词，允许继续向前一个位置寻找 -GROUP。
		if !tokens[idx].isMeta {
			break
		}
	}
	// 兜底：若最后一个 token 本身就是已知 PT 官组名。
	for idx := len(tokens) - 1; idx > firstTitleIdx; idx-- {
		tok := base[tokens[idx].start:tokens[idx].end]
		if isPTGroup(tok) {
			return tok, idx
		}
	}
	return "", -1
}

func isValidGroupName(tok string) bool {
	if len(tok) < 2 || len(tok) > 24 {
		return false
	}
	if isPureDigits(tok) || isResolutionToken(tok) || parseVideoCodec(tok) != "" || isKnownMetaWord(tok) {
		return false
	}
	if eqFoldASCII(tok, "dl") || eqFoldASCII(tok, "hd") || eqFoldASCII(tok, "ray") ||
		eqFoldASCII(tok, "chs") || eqFoldASCII(tok, "cht") || eqFoldASCII(tok, "eng") ||
		eqFoldASCII(tok, "jpn") || eqFoldASCII(tok, "ass") || eqFoldASCII(tok, "ssa") ||
		eqFoldASCII(tok, "srt") || eqFoldASCII(tok, "forced") || eqFoldASCII(tok, "hdr") ||
		eqFoldASCII(tok, "hdr10") || eqFoldASCII(tok, "dv") || eqFoldASCII(tok, "dovi") {
		return false
	}
	// 排除形如 E05 / S01 的剧集编号。
	if _, _, ok := parseSeasonEpToken(tok); ok {
		return false
	}
	if _, ok := parseEpOnlyToken(tok); ok {
		return false
	}
	return true
}

func isPTGroup(group string) bool {
	if group == "" {
		return false
	}
	// 支持形如 "beAst@HDHome" 的写法，分别检测主体与后缀。
	if at := strings.IndexByte(group, '@'); at > 0 {
		if _, ok := ptOfficialGroups[strings.ToLower(group[:at])]; ok {
			return true
		}
		if _, ok := ptOfficialGroups[strings.ToLower(group[at+1:])]; ok {
			return true
		}
	}
	_, ok := ptOfficialGroups[strings.ToLower(group)]
	return ok
}
