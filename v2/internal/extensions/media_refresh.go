package extensions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultMediaServerDelaySeconds 默认等待 FUSE/挂载目录缓存稳定的延迟秒数。
	DefaultMediaServerDelaySeconds = 5
	// MaxMediaServerDelaySeconds 延迟上限（秒）。
	MaxMediaServerDelaySeconds = 120
	// MediaServerRequestTimeout 单个媒体服务器请求超时。
	MediaServerRequestTimeout = 15 * time.Second
	maxMediaServerBodyBytes   = 4 * 1024 * 1024
)

var (
	rePlexXMLKey = regexp.MustCompile(`<Directory\b[^>]*?\bkey="([A-Za-z0-9_-]+)"`)
	rePlexKeyOK  = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
)

// LandedMediaEvent 表示一条真正新落盘或被替换的媒体事件。
type LandedMediaEvent struct {
	TitleName     string   `json:"titleName"`
	SeasonLabel   string   `json:"seasonLabel,omitempty"`
	MediaType     string   `json:"mediaType,omitempty"`
	TMDBID        int      `json:"tmdbId,omitempty"`
	Year          int      `json:"year,omitempty"`
	NewlyObtained []string `json:"newlyObtained,omitempty"`
	LandingDir    string   `json:"landingDir,omitempty"`
	DriveLabels   []string `json:"driveLabels,omitempty"`
	EmbyPaths     []string `json:"embyPaths,omitempty"`
	JellyfinPaths []string `json:"jellyfinPaths,omitempty"`
}

// MediaServerEndpoint 描述需要鉴权密钥的媒体服务器配置。
type MediaServerEndpoint struct {
	URL    string `json:"url"`
	APIKey string `json:"apiKey"`
}

// MediaServerConfig 汇总已配置的四个入库刷新通道。
type MediaServerConfig struct {
	Emby         *MediaServerEndpoint `json:"emby,omitempty"`
	Jellyfin     *MediaServerEndpoint `json:"jellyfin,omitempty"`
	Plex         *MediaServerEndpoint `json:"plex,omitempty"`
	WebhookURL   string               `json:"webhookUrl,omitempty"`
	DelaySeconds int                  `json:"delaySeconds,omitempty"`
}

// RefreshOptions 控制刷新行为（演练模式、测试标记、显式延时与自定义 HTTP 客户端）。
type RefreshOptions struct {
	RehearsalMode bool
	Test          bool
	Delay         *time.Duration
	HTTPClient    *http.Client
	Now           func() time.Time
}

// ServerRefreshFailure 记录单个媒体服务器刷新失败的脱敏信息。
type ServerRefreshFailure struct {
	Server string `json:"server"`
	Error  string `json:"error"`
}

// RefreshSummary 汇总本轮并发入库刷新的结果。
type RefreshSummary struct {
	Refreshed        []string               `json:"refreshed"`
	Failures         []ServerRefreshFailure `json:"failures"`
	ModeByServer     map[string]string      `json:"modeByServer,omitempty"`
	SkippedRehearsal bool                   `json:"skippedRehearsal,omitempty"`
}

// ValidateMediaServerURL 校验并归一化媒体服务器地址。
// 仅允许 http/https，禁止内嵌账密、禁止片段 #，默认禁止查询参数 ?（Webhook 可通过 allowQuery 开启）。
func ValidateMediaServerURL(raw string, allowQuery bool) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("服务地址不能为空")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return "", errors.New("服务地址格式不正确，需以 http:// 或 https:// 开头")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", errors.New("服务地址仅支持 http:// 或 https://")
	}
	if parsed.User != nil {
		return "", errors.New("请勿在 URL 中内嵌账号密码，凭证请填在密钥栏")
	}
	if parsed.Fragment != "" || (!allowQuery && parsed.RawQuery != "") {
		return "", errors.New("服务地址请勿包含 ? 参数或 # 片段，只需填到端口或反代路径")
	}

	cleanPath := strings.TrimRight(parsed.Path, "/")
	out := scheme + "://" + parsed.Host + cleanPath
	if allowQuery && parsed.RawQuery != "" {
		out += "?" + parsed.RawQuery
	}
	return out, nil
}

// ScrubMediaServerSecrets 对错误信息中的 API Key、Token 与 Webhook 地址做原文及 URL 编码脱敏。
func ScrubMediaServerSecrets(msg string, secrets ...string) string {
	out := msg
	for _, raw := range secrets {
		clean := strings.TrimSpace(raw)
		if len(clean) < 4 {
			continue
		}
		out = strings.ReplaceAll(out, clean, "***")
		if enc := url.QueryEscape(clean); enc != clean {
			out = strings.ReplaceAll(out, enc, "***")
		}
	}
	return out
}

// newNoRedirectClient 克隆或构建禁用自动重定向的 HTTP 客户端，防止带密钥请求被 3xx 跳转到第三方。
func newNoRedirectClient(base *http.Client) *http.Client {
	if base == nil {
		return &http.Client{
			Timeout: MediaServerRequestTimeout,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	cloned := *base
	if cloned.Timeout == 0 {
		cloned.Timeout = MediaServerRequestTimeout
	}
	cloned.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &cloned
}

// RefreshEmbyOrJellyfinTargeted 对 Emby/Jellyfin 执行三级精准刷新：
// 1. 若传入 paths，优先调用 POST /Library/Media/Updated；
// 2. 失败或不支持时查询 GET /Library/VirtualFolders 匹配所属媒体库 ID 并调用 POST /Items/{id}/Refresh；
// 3. 若未传路径或精准刷新不可用，无缝回退 POST /Library/Refresh 全库刷新。
func RefreshEmbyOrJellyfinTargeted(ctx context.Context, kind, baseURL, apiKey string, paths []string, client *http.Client) (string, error) {
	validURL, err := ValidateMediaServerURL(baseURL, false)
	if err != nil {
		return "", err
	}
	token := strings.TrimSpace(apiKey)
	if token == "" {
		return "", fmt.Errorf("%s 未配置访问密钥", mediaLabel(kind))
	}
	httpClient := newNoRedirectClient(client)
	cleanPaths := dedupeNonEmptyPaths(paths)

	if len(cleanPaths) == 0 {
		if err := refreshEmbyOrJellyfinFull(ctx, kind, validURL, token, httpClient); err != nil {
			return "", err
		}
		return "full_refresh", nil
	}

	// 第一级：按路径精准通知。
	updates := make([]map[string]string, 0, len(cleanPaths))
	for _, p := range cleanPaths {
		updates = append(updates, map[string]string{"Path": p, "UpdateType": "Modified"})
	}
	if body, mErr := json.Marshal(map[string]any{"Updates": updates}); mErr == nil {
		req, rErr := http.NewRequestWithContext(ctx, http.MethodPost, validURL+"/Library/Media/Updated", bytes.NewReader(body))
		if rErr == nil {
			req.Header.Set("X-Emby-Token", token)
			req.Header.Set("Content-Type", "application/json")
			if resp, dErr := httpClient.Do(req); dErr == nil {
				_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
				resp.Body.Close()
				if resp.StatusCode >= 200 && resp.StatusCode < 300 {
					return "path_updated", nil
				}
			}
		}
	}

	// 第二级：匹配 VirtualFolders 局部刷新。
	req, rErr := http.NewRequestWithContext(ctx, http.MethodGet, validURL+"/Library/VirtualFolders", nil)
	if rErr == nil {
		req.Header.Set("X-Emby-Token", token)
		req.Header.Set("Accept", "application/json")
		if resp, dErr := httpClient.Do(req); dErr == nil {
			raw, _ := io.ReadAll(io.LimitReader(resp.Body, maxMediaServerBodyBytes))
			resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				folderIDs := parseVirtualFolderIDs(raw, cleanPaths)
				if len(folderIDs) > 0 {
					allOK := true
					for _, fid := range folderIDs {
						u := fmt.Sprintf("%s/Items/%s/Refresh?Recursive=true&MetadataRefreshMode=Default&ImageRefreshMode=Default", validURL, url.PathEscape(fid))
						fReq, fErr := http.NewRequestWithContext(ctx, http.MethodPost, u, nil)
						if fErr != nil {
							allOK = false
							break
						}
						fReq.Header.Set("X-Emby-Token", token)
						fResp, fDoErr := httpClient.Do(fReq)
						if fDoErr != nil {
							allOK = false
							break
						}
						_, _ = io.Copy(io.Discard, io.LimitReader(fResp.Body, 1024))
						fResp.Body.Close()
						if fResp.StatusCode < 200 || fResp.StatusCode >= 300 {
							allOK = false
							break
						}
					}
					if allOK {
						return "virtual_folder_refresh", nil
					}
				}
			}
		}
	}

	// 第三级：回退全库刷新。
	if err := refreshEmbyOrJellyfinFull(ctx, kind, validURL, token, httpClient); err != nil {
		return "", err
	}
	return "full_refresh", nil
}

func refreshEmbyOrJellyfinFull(ctx context.Context, kind, validURL, token string, httpClient *http.Client) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, validURL+"/Library/Refresh", nil)
	if err != nil {
		return fmt.Errorf("构造 %s 刷新请求失败: %s", mediaLabel(kind), ScrubMediaServerSecrets(err.Error(), token))
	}
	req.Header.Set("X-Emby-Token", token)
	resp, err := httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("请求 %s 失败: %s", mediaLabel(kind), ScrubMediaServerSecrets(err.Error(), token))
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("%s 返回 HTTP %d", mediaLabel(kind), resp.StatusCode)
	}
	return nil
}

// RefreshPlexLibrary 查询 Plex 全部媒体库分库并逐一触发刷新（兼容 JSON 与 XML 响应）。
func RefreshPlexLibrary(ctx context.Context, baseURL, token string, client *http.Client) (int, error) {
	validURL, err := ValidateMediaServerURL(baseURL, false)
	if err != nil {
		return 0, err
	}
	cleanToken := strings.TrimSpace(token)
	if cleanToken == "" {
		return 0, errors.New("Plex 未配置访问令牌")
	}
	httpClient := newNoRedirectClient(client)

	listReq, err := http.NewRequestWithContext(ctx, http.MethodGet, validURL+"/library/sections", nil)
	if err != nil {
		return 0, fmt.Errorf("构造 Plex 分库查询请求失败: %s", ScrubMediaServerSecrets(err.Error(), cleanToken))
	}
	listReq.Header.Set("X-Plex-Token", cleanToken)
	listReq.Header.Set("Accept", "application/json")

	listResp, err := httpClient.Do(listReq)
	if err != nil {
		return 0, fmt.Errorf("请求 Plex 分库列表失败: %s", ScrubMediaServerSecrets(err.Error(), cleanToken))
	}
	raw, _ := io.ReadAll(io.LimitReader(listResp.Body, maxMediaServerBodyBytes))
	listResp.Body.Close()
	if listResp.StatusCode < 200 || listResp.StatusCode >= 300 {
		return 0, fmt.Errorf("Plex 获取媒体库列表返回 HTTP %d", listResp.StatusCode)
	}

	keys := parsePlexSectionKeys(string(raw))
	if len(keys) == 0 {
		return 0, errors.New("Plex 未返回任何媒体库（请检查地址是否指向 Plex 服务器）")
	}

	var failed []string
	for _, key := range keys {
		refURL := fmt.Sprintf("%s/library/sections/%s/refresh", validURL, url.PathEscape(key))
		rReq, rErr := http.NewRequestWithContext(ctx, http.MethodGet, refURL, nil)
		if rErr != nil {
			failed = append(failed, key)
			continue
		}
		rReq.Header.Set("X-Plex-Token", cleanToken)
		rReq.Header.Set("Accept", "application/json")
		rResp, dErr := httpClient.Do(rReq)
		if dErr != nil {
			failed = append(failed, key)
			continue
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(rResp.Body, 1024))
		rResp.Body.Close()
		if rResp.StatusCode < 200 || rResp.StatusCode >= 300 {
			failed = append(failed, fmt.Sprintf("%s (HTTP %d)", key, rResp.StatusCode))
		}
	}
	if len(failed) > 0 {
		return len(keys) - len(failed), fmt.Errorf("Plex 刷新分库失败：%s", strings.Join(failed, "、"))
	}
	return len(keys), nil
}

// TriggerMediaServerWebhook 发送自定义入库 Webhook 事件 JSON（允许 URL 携带鉴权查询参数）。
func TriggerMediaServerWebhook(ctx context.Context, webhookURL string, events []LandedMediaEvent, isTest bool, now time.Time, client *http.Client) error {
	validURL, err := ValidateMediaServerURL(webhookURL, true)
	if err != nil {
		return err
	}
	httpClient := newNoRedirectClient(client)
	if now.IsZero() {
		now = time.Now()
	}
	body, err := json.Marshal(map[string]any{
		"event":       "library.landed",
		"test":        isTest,
		"triggeredAt": now.UTC().Format(time.RFC3339),
		"items":       events,
	})
	if err != nil {
		return fmt.Errorf("序列化入库 Webhook 载荷失败: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, validURL, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("构造入库 Webhook 请求失败: %s", ScrubMediaServerSecrets(err.Error(), webhookURL))
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("请求入库 Webhook 失败: %s", ScrubMediaServerSecrets(err.Error(), webhookURL))
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("入库 Webhook 返回 HTTP %d", resp.StatusCode)
	}
	return nil
}

// RefreshConfiguredServers 并发通知全部已配置的媒体服务器或 Webhook。
// 演练模式（RehearsalMode=true）下强制跳过全部外呼，仅返回 SkippedRehearsal=true。
func RefreshConfiguredServers(ctx context.Context, cfg MediaServerConfig, events []LandedMediaEvent, opts RefreshOptions) RefreshSummary {
	summary := RefreshSummary{
		Refreshed:    []string{},
		Failures:     []ServerRefreshFailure{},
		ModeByServer: map[string]string{},
	}
	if opts.RehearsalMode {
		summary.SkippedRehearsal = true
		return summary
	}
	if !opts.Test && len(events) == 0 {
		return summary
	}

	hasEmby := cfg.Emby != nil && strings.TrimSpace(cfg.Emby.URL) != "" && strings.TrimSpace(cfg.Emby.APIKey) != ""
	hasJellyfin := cfg.Jellyfin != nil && strings.TrimSpace(cfg.Jellyfin.URL) != "" && strings.TrimSpace(cfg.Jellyfin.APIKey) != ""
	hasPlex := cfg.Plex != nil && strings.TrimSpace(cfg.Plex.URL) != "" && strings.TrimSpace(cfg.Plex.APIKey) != ""
	hasWebhook := strings.TrimSpace(cfg.WebhookURL) != ""
	if !hasEmby && !hasJellyfin && !hasPlex && !hasWebhook {
		return summary
	}

	var delay time.Duration
	if opts.Delay != nil {
		delay = *opts.Delay
	} else if !opts.Test {
		secs := cfg.DelaySeconds
		if secs < 0 {
			secs = DefaultMediaServerDelaySeconds
		} else if secs > MaxMediaServerDelaySeconds {
			secs = MaxMediaServerDelaySeconds
		}
		delay = time.Duration(secs) * time.Second
	}
	if delay > 0 {
		timer := time.NewTimer(delay)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			summary.Failures = append(summary.Failures, ServerRefreshFailure{
				Server: "全局",
				Error:  "等待媒体服务器刷新延迟时已取消",
			})
			return summary
		}
	}

	var secrets []string
	if hasEmby {
		secrets = append(secrets, cfg.Emby.APIKey)
	}
	if hasJellyfin {
		secrets = append(secrets, cfg.Jellyfin.APIKey)
	}
	if hasPlex {
		secrets = append(secrets, cfg.Plex.APIKey)
	}
	if hasWebhook {
		secrets = append(secrets, cfg.WebhookURL)
	}

	var embyPaths, explicitJFPaths []string
	if !opts.Test {
		for _, ev := range events {
			embyPaths = append(embyPaths, ev.EmbyPaths...)
			explicitJFPaths = append(explicitJFPaths, ev.JellyfinPaths...)
		}
	}
	embyPaths = dedupeNonEmptyPaths(embyPaths)
	jellyfinPaths := dedupeNonEmptyPaths(explicitJFPaths)
	// 同时启用 Emby 与 Jellyfin 时，避免把 Emby 挂载路径误发给目录映射不同的 Jellyfin。
	if len(jellyfinPaths) == 0 && !hasEmby {
		jellyfinPaths = embyPaths
	}

	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	type targetResult struct {
		label string
		mode  string
		err   error
	}
	var tasks []func() targetResult
	if hasEmby {
		tasks = append(tasks, func() targetResult {
			mode, err := RefreshEmbyOrJellyfinTargeted(ctx, "emby", cfg.Emby.URL, cfg.Emby.APIKey, embyPaths, opts.HTTPClient)
			return targetResult{label: "Emby", mode: mode, err: err}
		})
	}
	if hasJellyfin {
		tasks = append(tasks, func() targetResult {
			mode, err := RefreshEmbyOrJellyfinTargeted(ctx, "jellyfin", cfg.Jellyfin.URL, cfg.Jellyfin.APIKey, jellyfinPaths, opts.HTTPClient)
			return targetResult{label: "Jellyfin", mode: mode, err: err}
		})
	}
	if hasPlex {
		tasks = append(tasks, func() targetResult {
			_, err := RefreshPlexLibrary(ctx, cfg.Plex.URL, cfg.Plex.APIKey, opts.HTTPClient)
			return targetResult{label: "Plex", mode: "sections_refresh", err: err}
		})
	}
	if hasWebhook {
		tasks = append(tasks, func() targetResult {
			err := TriggerMediaServerWebhook(ctx, cfg.WebhookURL, events, opts.Test, nowFn(), opts.HTTPClient)
			return targetResult{label: "入库 Webhook", mode: "webhook", err: err}
		})
	}

	results := make([]targetResult, len(tasks))
	var wg sync.WaitGroup
	for i, fn := range tasks {
		wg.Add(1)
		go func(idx int, run func() targetResult) {
			defer wg.Done()
			results[idx] = run()
		}(i, fn)
	}
	wg.Wait()

	for _, r := range results {
		if r.err != nil {
			errMsg := ScrubMediaServerSecrets(r.err.Error(), secrets...)
			if len([]rune(errMsg)) > 200 {
				errMsg = string([]rune(errMsg)[:200])
			}
			summary.Failures = append(summary.Failures, ServerRefreshFailure{
				Server: r.label,
				Error:  errMsg,
			})
			continue
		}
		summary.Refreshed = append(summary.Refreshed, r.label)
		if r.mode != "" {
			summary.ModeByServer[r.label] = r.mode
		}
	}
	return summary
}

func mediaLabel(kind string) string {
	if strings.EqualFold(kind, "jellyfin") {
		return "Jellyfin"
	}
	return "Emby"
}

func dedupeNonEmptyPaths(paths []string) []string {
	seen := make(map[string]bool, len(paths))
	out := make([]string, 0, len(paths))
	for _, raw := range paths {
		p := strings.TrimSpace(raw)
		if p == "" || seen[p] {
			continue
		}
		seen[p] = true
		out = append(out, p)
	}
	return out
}

func normalizeMediaPath(raw string) string {
	p := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	if p == "/" {
		return "/"
	}
	return strings.TrimRight(p, "/")
}

func pathMatchesLocation(itemPath, locPath string) bool {
	a := normalizeMediaPath(itemPath)
	b := normalizeMediaPath(locPath)
	if a == "" || b == "" {
		return false
	}
	// Windows 盘符路径做大小写不敏感匹配。
	if (len(a) >= 2 && a[1] == ':') || (len(b) >= 2 && b[1] == ':') {
		a = strings.ToLower(a)
		b = strings.ToLower(b)
	}
	if b == "/" {
		return strings.HasPrefix(a, "/")
	}
	return a == b || strings.HasPrefix(a, b+"/")
}

func parseVirtualFolderIDs(body []byte, paths []string) []string {
	var folders []struct {
		ItemID    json.RawMessage `json:"ItemId"`
		ID        json.RawMessage `json:"Id"`
		Locations []string        `json:"Locations"`
	}
	if err := json.Unmarshal(body, &folders); err != nil {
		return nil
	}

	readID := func(raw json.RawMessage) string {
		trimmed := strings.TrimSpace(string(raw))
		if trimmed == "" || trimmed == "null" {
			return ""
		}
		var s string
		if json.Unmarshal(raw, &s) == nil {
			return strings.TrimSpace(s)
		}
		return trimmed
	}

	type candidate struct {
		id        string
		locations []string
	}
	var cands []candidate
	for _, f := range folders {
		id := readID(f.ItemID)
		if id == "" {
			id = readID(f.ID)
		}
		if id == "" || len(f.Locations) == 0 {
			continue
		}
		cands = append(cands, candidate{id: id, locations: f.Locations})
	}

	seen := make(map[string]bool)
	var out []string
	for _, target := range paths {
		bestID := ""
		bestLen := -1
		for _, c := range cands {
			for _, loc := range c.locations {
				if !pathMatchesLocation(target, loc) {
					continue
				}
				if l := len(normalizeMediaPath(loc)); l > bestLen {
					bestLen = l
					bestID = c.id
				}
			}
		}
		if bestID != "" && !seen[bestID] {
			seen[bestID] = true
			out = append(out, bestID)
		}
	}
	return out
}

func parsePlexSectionKeys(body string) []string {
	trimmed := strings.TrimSpace(body)
	if trimmed == "" {
		return nil
	}
	var parsed struct {
		MediaContainer struct {
			Directory []struct {
				Key json.RawMessage `json:"key"`
			} `json:"Directory"`
		} `json:"MediaContainer"`
	}
	if err := json.Unmarshal([]byte(trimmed), &parsed); err == nil && len(parsed.MediaContainer.Directory) > 0 {
		seen := make(map[string]bool)
		var out []string
		for _, d := range parsed.MediaContainer.Directory {
			rawKey := strings.TrimSpace(string(d.Key))
			var key string
			if json.Unmarshal(d.Key, &key) != nil {
				key = rawKey
			}
			key = strings.TrimSpace(key)
			if rePlexKeyOK.MatchString(key) && !seen[key] {
				seen[key] = true
				out = append(out, key)
			}
		}
		if len(out) > 0 {
			return out
		}
	}

	seen := make(map[string]bool)
	var out []string
	for _, m := range rePlexXMLKey.FindAllStringSubmatch(trimmed, -1) {
		if len(m) == 2 && !seen[m[1]] {
			seen[m[1]] = true
			out = append(out, m[1])
		}
	}
	return out
}
