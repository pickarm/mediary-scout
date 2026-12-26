package providers

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	// DefaultAssrtBaseURL 是伪射手官方免费 API 根地址。
	DefaultAssrtBaseURL = "https://api.assrt.net/v1"
	// AssrtDefaultTimeout 是单次字幕请求超时。
	AssrtDefaultTimeout = 15 * time.Second
)

var (
	reForcedTag = regexp.MustCompile(`(?i)(?:^|[.\s_\-\[\]()【】])(?:forced|frc|强制|强迫)(?:$|[.\s_\-\[\]()【】])`)
	reLangSplit = regexp.MustCompile(`[\s/,，、;；·+]+`)
)

// AssrtCandidate 表示伪射手搜索返回的一条字幕候选。
type AssrtCandidate struct {
	ID          int      `json:"id"`
	Title       string   `json:"title"`
	Lang        string   `json:"lang"`
	Languages   []string `json:"languages,omitempty"`
	IsForced    bool     `json:"isForced,omitempty"`
	VoteScore   *float64 `json:"voteScore,omitempty"`
	ReleaseSite string   `json:"releaseSite,omitempty"`
	UploadTime  string   `json:"uploadTime,omitempty"`
}

// AssrtSubtitleFile 表示字幕包中的单个可下载文件。
type AssrtSubtitleFile struct {
	Filename  string   `json:"filename"`
	URL       string   `json:"url"`
	Languages []string `json:"languages,omitempty"`
	IsForced  bool     `json:"isForced,omitempty"`
}

// AssrtClient 封装伪射手（assrt.net）两段式字幕检索客户端。
// 遵循容错不抛错策略：任何配额超限（30900）、令牌失效（20001）、HTTP 或网络异常均返回空列表，绝不暴露令牌原文。
type AssrtClient struct {
	Token      string
	BaseURL    string
	HTTPClient *http.Client
	Timeout    time.Duration
}

// NewAssrtClient 创建伪射手客户端。
func NewAssrtClient(token string, baseURL string, httpClient *http.Client) *AssrtClient {
	ep := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if ep == "" {
		ep = DefaultAssrtBaseURL
	}
	if httpClient == nil {
		httpClient = &http.Client{Timeout: AssrtDefaultTimeout}
	}
	return &AssrtClient{
		Token:      strings.TrimSpace(token),
		BaseURL:    ep,
		HTTPClient: httpClient,
		Timeout:    AssrtDefaultTimeout,
	}
}

// ScrubAssrtToken 脱敏文案中可能出现的伪射手令牌（含 URL 编码形式）。
func ScrubAssrtToken(msg, token string) string {
	return scrubProviderSecrets(msg, token)
}

// ParseSubtitleLangAndForced 解析语言标签与文件名中的规范语言代码及 forced 标记。
func ParseSubtitleLangAndForced(langDesc, titleOrFilename string) (languages []string, isForced bool) {
	combined := strings.TrimSpace(langDesc) + " " + strings.TrimSpace(titleOrFilename)
	isForced = reForcedTag.MatchString(combined)

	seen := make(map[string]bool)
	add := func(code string) {
		if !seen[code] {
			seen[code] = true
			languages = append(languages, code)
		}
	}

	// 优先基于语言描述与常见标记归一化。
	lowerDesc := strings.ToLower(langDesc)
	if strings.Contains(lowerDesc, "双语") || strings.Contains(lowerDesc, "bilingual") {
		add("zh")
		add("en")
	}
	for _, tok := range reLangSplit.Split(strings.ToLower(langDesc), -1) {
		switch tok {
		case "简", "简体", "chs", "sc", "gb", "zh-cn", "zh-hans", "zh-sg":
			add("zh-Hans")
		case "繁", "繁体", "cht", "tc", "big5", "zh-tw", "zh-hant", "zh-hk":
			add("zh-Hant")
		case "中", "中文", "zh", "chi", "zho":
			add("zh")
		case "英", "英文", "eng", "en", "en-us", "en-gb":
			add("en")
		case "日", "日文", "jpn", "ja", "jp":
			add("ja")
		case "韩", "韩文", "kor", "ko", "kr":
			add("ko")
		case "法", "法文", "fra", "fre", "fr":
			add("fr")
		case "德", "德文", "deu", "ger", "de":
			add("de")
		case "俄", "俄文", "rus", "ru":
			add("ru")
		}
	}

	if len(languages) == 0 {
		lowerName := strings.ToLower(titleOrFilename)
		switch {
		case strings.Contains(lowerName, ".chs.") || strings.Contains(lowerName, ".sc.") || strings.Contains(lowerName, ".zh-hans.") || strings.Contains(lowerName, ".zh-cn."):
			add("zh-Hans")
		case strings.Contains(lowerName, ".cht.") || strings.Contains(lowerName, ".tc.") || strings.Contains(lowerName, ".zh-hant.") || strings.Contains(lowerName, ".zh-tw."):
			add("zh-Hant")
		case strings.Contains(lowerName, ".eng.") || strings.Contains(lowerName, ".en."):
			add("en")
		case strings.Contains(lowerName, ".jpn.") || strings.Contains(lowerName, ".ja."):
			add("ja")
		case strings.Contains(lowerName, ".kor.") || strings.Contains(lowerName, ".ko."):
			add("ko")
		}
	}
	return languages, isForced
}

type assrtSearchEnvelope struct {
	Status *int `json:"status"`
	Sub    *struct {
		Subs json.RawMessage `json:"subs"`
	} `json:"sub"`
}

type assrtSubItem struct {
	ID          *int    `json:"id"`
	NativeName  string  `json:"native_name"`
	VideoName   string  `json:"videoname"`
	VoteScore   *float64 `json:"vote_score"`
	ReleaseSite string  `json:"release_site"`
	UploadTime  string  `json:"upload_time"`
	Lang        *struct {
		Desc string `json:"desc"`
	} `json:"lang"`
}

type assrtDetailItem struct {
	Filename string `json:"filename"`
	URL      string `json:"url"`
	Filelist []struct {
		F   string `json:"f"`
		URL string `json:"url"`
	} `json:"filelist"`
}

// Search 按关键词检索伪射手字幕候选（出错时静默返回空切片，绝不暴露 Token）。
func (c *AssrtClient) Search(ctx context.Context, keyword string) []AssrtCandidate {
	cands, _ := c.SearchWithError(ctx, keyword)
	return cands
}

// SearchWithError 执行检索并在失败时返回已脱敏的中文错误信息（供调试与观测）。
func (c *AssrtClient) SearchWithError(ctx context.Context, keyword string) ([]AssrtCandidate, error) {
	kw := strings.TrimSpace(keyword)
	if kw == "" || c.Token == "" {
		return []AssrtCandidate{}, nil
	}

	reqURL := fmt.Sprintf("%s/sub/search?token=%s&q=%s&cnt=15", c.BaseURL, url.QueryEscape(c.Token), url.QueryEscape(kw))
	body, err := c.doGet(ctx, reqURL)
	if err != nil {
		return []AssrtCandidate{}, err
	}

	var env assrtSearchEnvelope
	if err := json.Unmarshal(body, &env); err != nil {
		return []AssrtCandidate{}, fmt.Errorf("伪射手搜索响应解析失败")
	}
	if env.Status == nil || *env.Status != 0 {
		code := -1
		if env.Status != nil {
			code = *env.Status
		}
		return []AssrtCandidate{}, fmt.Errorf("伪射手搜索返回状态码 %d", code)
	}
	if env.Sub == nil {
		return []AssrtCandidate{}, nil
	}
	// 伪射手无结果时会把 subs 序列化成空对象 {} 而非数组 []，必须先判断首字节。
	subsRaw := bytes.TrimSpace(env.Sub.Subs)
	if len(subsRaw) == 0 || subsRaw[0] != '[' {
		return []AssrtCandidate{}, nil
	}
	var entries []assrtSubItem
	if err := json.Unmarshal(subsRaw, &entries); err != nil {
		return []AssrtCandidate{}, nil
	}

	out := make([]AssrtCandidate, 0, len(entries))
	for _, entry := range entries {
		if entry.ID == nil {
			continue
		}
		nativeName := strings.TrimSpace(entry.NativeName)
		videoName := strings.TrimSpace(entry.VideoName)
		var parts []string
		if nativeName != "" {
			parts = append(parts, nativeName)
		}
		if videoName != "" {
			parts = append(parts, videoName)
		}
		title := strings.Join(parts, " · ")
		if title == "" {
			title = fmt.Sprintf("assrt #%d", *entry.ID)
		}
		lang := ""
		if entry.Lang != nil {
			lang = strings.TrimSpace(entry.Lang.Desc)
		}
		langs, forced := ParseSubtitleLangAndForced(lang, title)
		out = append(out, AssrtCandidate{
			ID:          *entry.ID,
			Title:       title,
			Lang:        lang,
			Languages:   langs,
			IsForced:    forced,
			VoteScore:   entry.VoteScore,
			ReleaseSite: strings.TrimSpace(entry.ReleaseSite),
			UploadTime:  strings.TrimSpace(entry.UploadTime),
		})
	}
	return out, nil
}

// Detail 获取指定字幕包的可下载文件列表；优先单集 filelist，否则回退整包压缩文件。
func (c *AssrtClient) Detail(ctx context.Context, id int) []AssrtSubtitleFile {
	files, _ := c.DetailWithError(ctx, id)
	return files
}

// DetailWithError 获取字幕包详情并在出错时返回已脱敏错误。
func (c *AssrtClient) DetailWithError(ctx context.Context, id int) ([]AssrtSubtitleFile, error) {
	if id <= 0 || c.Token == "" {
		return []AssrtSubtitleFile{}, nil
	}
	reqURL := fmt.Sprintf("%s/sub/detail?token=%s&id=%s", c.BaseURL, url.QueryEscape(c.Token), strconv.Itoa(id))
	body, err := c.doGet(ctx, reqURL)
	if err != nil {
		return []AssrtSubtitleFile{}, err
	}

	var env assrtSearchEnvelope
	if err := json.Unmarshal(body, &env); err != nil {
		return []AssrtSubtitleFile{}, fmt.Errorf("伪射手详情响应解析失败")
	}
	if env.Status == nil || *env.Status != 0 || env.Sub == nil {
		return []AssrtSubtitleFile{}, nil
	}
	subsRaw := bytes.TrimSpace(env.Sub.Subs)
	if len(subsRaw) == 0 || subsRaw[0] != '[' {
		return []AssrtSubtitleFile{}, nil
	}
	var details []assrtDetailItem
	if err := json.Unmarshal(subsRaw, &details); err != nil || len(details) == 0 {
		return []AssrtSubtitleFile{}, nil
	}

	first := details[0]
	if len(first.Filelist) > 0 {
		files := make([]AssrtSubtitleFile, 0, len(first.Filelist))
		for _, item := range first.Filelist {
			name := strings.TrimSpace(item.F)
			fileURL := strings.TrimSpace(item.URL)
			if name == "" || fileURL == "" {
				continue
			}
			langs, forced := ParseSubtitleLangAndForced("", name)
			files = append(files, AssrtSubtitleFile{
				Filename:  name,
				URL:       fileURL,
				Languages: langs,
				IsForced:  forced,
			})
		}
		if len(files) > 0 {
			return files, nil
		}
	}

	zipName := strings.TrimSpace(first.Filename)
	zipURL := strings.TrimSpace(first.URL)
	if zipName != "" && zipURL != "" {
		langs, forced := ParseSubtitleLangAndForced("", zipName)
		return []AssrtSubtitleFile{{
			Filename:  zipName,
			URL:       zipURL,
			Languages: langs,
			IsForced:  forced,
		}}, nil
	}
	return []AssrtSubtitleFile{}, nil
}

func (c *AssrtClient) doGet(ctx context.Context, rawURL string) ([]byte, error) {
	timeout := c.Timeout
	if timeout <= 0 {
		timeout = AssrtDefaultTimeout
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, fmt.Errorf("构造伪射手请求失败: %s", ScrubAssrtToken(err.Error(), c.Token))
	}
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求伪射手失败: %s", ScrubAssrtToken(err.Error(), c.Token))
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("伪射手返回 HTTP %d", resp.StatusCode)
	}
	body, err := readLimitedBody(resp.Body, maxProviderResponseBytes)
	if err != nil {
		return nil, fmt.Errorf("读取伪射手响应失败: %s", ScrubAssrtToken(err.Error(), c.Token))
	}
	return body, nil
}
