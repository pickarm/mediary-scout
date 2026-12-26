package extensions

import (
	"container/list"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultForkRepo 默认 Fork GitHub 仓库。
	DefaultForkRepo = "pickarm/mediary-scout"
	// DefaultForkRepoURL 默认 Fork 仓库主页。
	DefaultForkRepoURL = "https://github.com/" + DefaultForkRepo
	// DefaultForkImage 默认追踪镜像名。
	DefaultForkImage = "ghcr.io/pickarm/mediary-scout"
	// DefaultForkImageTag 默认追踪镜像标签。
	DefaultForkImageTag = "latest"
	// DefaultForkComposeFile 默认 Docker Compose 文件名。
	DefaultForkComposeFile = "docker-compose.fork.yml"

	// ImageCheckTotalBudget 单次镜像检查总超时预算。
	ImageCheckTotalBudget = 7500 * time.Millisecond
	// ImageCheckStepTimeout 单步请求超时。
	ImageCheckStepTimeout = 5000 * time.Millisecond
	// ImageCheckOKTTL 成功检查缓存有效期（30 分钟）。
	ImageCheckOKTTL = 30 * time.Minute
	// ImageCheckUnreachableTTL 网络不可达缓存有效期（5 分钟）。
	ImageCheckUnreachableTTL = 5 * time.Minute
	// ImageCheckConfigErrorTTL 401/404/非法引用缓存有效期（10 分钟）。
	ImageCheckConfigErrorTTL = 10 * time.Minute
	// ManualImageCheckCooldown 手动刷新检查冷却时长（15 秒）。
	ManualImageCheckCooldown = 15 * time.Second
	// MaxImageConfigCacheEntries config blob 解析结果二级 LRU 缓存上限。
	MaxImageConfigCacheEntries = 8

	// UpdateHoldMaxDuration 更新冻结期最长持续时长（40 分钟）。
	UpdateHoldMaxDuration = 40 * time.Minute

	imageCheckUserAgent      = "mediary-scout-update-check"
	maxRegistryResponseBytes = 4 * 1024 * 1024

	indexAndManifestAccept = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json"
	singleManifestAccept   = "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json"
)

// FailureReason 表示镜像更新检查失败原因。
type FailureReason string

const (
	ReasonUnauthorized           FailureReason = "unauthorized"
	ReasonNotFound               FailureReason = "not_found"
	ReasonUnreachable            FailureReason = "unreachable"
	ReasonInvalidRef             FailureReason = "invalid_ref"
	ReasonMissingLocalCommit     FailureReason = "missing_local_commit"
	ReasonMissingRemoteRevision  FailureReason = "missing_remote_revision"
)

var (
	commit40Re       = regexp.MustCompile(`^[0-9a-fA-F]{40}$`)
	controlOrSpaceRe = regexp.MustCompile(`[\x00-\x1f\x7f\s]`)
	registryHostRe   = regexp.MustCompile(`^(?:localhost|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::([1-9][0-9]{0,4}))?$`)
	repositoryRe     = regexp.MustCompile(`^[a-z0-9]+(?:[._/-][a-z0-9]+)*$`)
	imageTagRe       = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$`)
	bearerParamRe    = regexp.MustCompile(`([a-zA-Z0-9_-]+)=("([^"]*)"|([^,\s]+))`)
)

// ImageRef 表示已通过严格校验的容器镜像引用。
type ImageRef struct {
	Registry   string `json:"registry"`
	Repository string `json:"repository"`
	Tag        string `json:"tag"`
	FullRef    string `json:"fullRef"`
}

// NormalizeCommit 将 40 位十六进制提交号归一化为小写，不合法则返回空串。
func NormalizeCommit(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if commit40Re.MatchString(s) {
		return s
	}
	return ""
}

// ImageUpdateCommand 返回提示用户执行容器更新的 Docker Compose 命令。
func ImageUpdateCommand(composeFile string) string {
	f := strings.TrimSpace(composeFile)
	if f == "" {
		f = DefaultForkComposeFile
	}
	return fmt.Sprintf("docker compose -f %s pull web && docker compose -f %s up -d --force-recreate web", f, f)
}

// ParseImageRef 解析并严格校验镜像引用（<registry>/<repository>[:<tag>]）。
func ParseImageRef(rawImage, rawTag string) (ImageRef, error) {
	img := strings.TrimSpace(rawImage)
	if img == "" {
		img = DefaultForkImage
	}
	tag := strings.TrimSpace(rawTag)
	if tag == "" {
		tag = DefaultForkImageTag
	}

	if controlOrSpaceRe.MatchString(img) ||
		controlOrSpaceRe.MatchString(tag) ||
		strings.Contains(img, "..") ||
		strings.Contains(tag, "..") ||
		strings.Contains(img, "://") ||
		strings.Contains(img, "@") ||
		strings.Contains(img, "?") ||
		strings.Contains(img, "#") {
		return ImageRef{}, errors.New("镜像引用包含非法字符或不支持的语法")
	}

	slashIdx := strings.IndexByte(img, '/')
	if slashIdx <= 0 || slashIdx == len(img)-1 {
		return ImageRef{}, errors.New("镜像引用必须包含有效的 registry 与 repository")
	}

	registry := strings.ToLower(img[:slashIdx])
	rest := img[slashIdx+1:]
	if !isValidRegistryHost(registry) {
		return ImageRef{}, fmt.Errorf("无效的镜像仓库域名: %q", registry)
	}

	repoRaw := rest
	if colonIdx := strings.LastIndexByte(rest, ':'); colonIdx != -1 {
		repoRaw = rest[:colonIdx]
		embeddedTag := rest[colonIdx+1:]
		if embeddedTag == "" {
			return ImageRef{}, errors.New("镜像引用中的标签不能为空")
		}
		tag = embeddedTag
	}

	repo := strings.ToLower(repoRaw)
	if !repositoryRe.MatchString(repo) || !imageTagRe.MatchString(tag) {
		return ImageRef{}, errors.New("镜像 repository 或 tag 格式不合法")
	}

	return ImageRef{
		Registry:   registry,
		Repository: repo,
		Tag:        tag,
		FullRef:    fmt.Sprintf("%s/%s:%s", registry, repo, tag),
	}, nil
}

func isValidRegistryHost(registry string) bool {
	m := registryHostRe.FindStringSubmatch(registry)
	if m == nil {
		return false
	}
	if len(m) > 1 && m[1] != "" {
		port, err := strconv.Atoi(m[1])
		return err == nil && port >= 1 && port <= 65535
	}
	return true
}

// RemoteImageStatus 表示从 OCI/GHCR Registry v2 获取的远端镜像状态。
type RemoteImageStatus struct {
	OK             bool          `json:"ok"`
	Reason         FailureReason `json:"reason,omitempty"`
	StatusCode     int           `json:"statusCode,omitempty"`
	Registry       string        `json:"registry,omitempty"`
	Repository     string        `json:"repository,omitempty"`
	Tag            string        `json:"tag,omitempty"`
	FullRef        string        `json:"fullRef,omitempty"`
	ManifestDigest string        `json:"manifestDigest,omitempty"`
	ConfigDigest   string        `json:"configDigest,omitempty"`
	Commit         string        `json:"commit,omitempty"`
	Version        string        `json:"version,omitempty"`
	CreatedAt      string        `json:"createdAt,omitempty"`
	SourceURL      string        `json:"sourceUrl,omitempty"`
	CheckedAt      string        `json:"checkedAt"`
}

// ImageUpdateReport 汇总本地版本与远端镜像比对结论及更新命令提示。
type ImageUpdateReport struct {
	Status          string            `json:"status"` // "available" | "latest" | "unknown" | "offline"
	Message         string            `json:"message"`
	UpdateCommand   string            `json:"updateCommand"`
	CurrentCommit   string            `json:"currentCommit,omitempty"`
	CurrentVersion  string            `json:"currentVersion,omitempty"`
	RemoteCommit    string            `json:"remoteCommit,omitempty"`
	RemoteVersion   string            `json:"remoteVersion,omitempty"`
	RemoteCreatedAt string            `json:"remoteCreatedAt,omitempty"`
	ManifestDigest  string            `json:"manifestDigest,omitempty"`
	CompareURL      string            `json:"compareUrl,omitempty"`
	Reason          FailureReason     `json:"reason,omitempty"`
	Remote          RemoteImageStatus `json:"remote"`
}

// CheckOptions 控制单次 Check 调用行为。
type CheckOptions struct {
	// AllowStale 为 true 时，若缓存存在但已过期，立即返回旧数据并在后台触发刷新（SWR）。
	AllowStale bool
	// Force 为 true 时强制绕过缓存并递增代次。
	Force bool
}

// ImageUpdateCheckerOptions 用于配置 ImageUpdateChecker。
type ImageUpdateCheckerOptions struct {
	Image             string
	Tag               string
	BuildCommit       string
	BuildVersion      string
	ComposeFile       string
	HTTPClient        *http.Client
	Now               func() time.Time
	AllowInsecureHTTP bool
	// RegistryScheme 仅测试时覆盖为 "http"（需配合 AllowInsecureHTTP=true）。
	RegistryScheme string
	// TotalBudget 总超时预算（默认 7500ms）。
	TotalBudget time.Duration
	// StepTimeout 单步超时（默认 5000ms）。
	StepTimeout time.Duration
}

type parsedImageConfig struct {
	commit    string
	version   string
	createdAt string
	sourceURL string
}

type imageCacheEntry struct {
	at     time.Time
	ttl    time.Duration
	result RemoteImageStatus
}

type imageCheckFlight struct {
	done chan struct{}
	res  RemoteImageStatus
}

type configLRUItem struct {
	digest string
	cfg    parsedImageConfig
}

// ImageUpdateChecker 提供基于 OCI/GHCR Registry v2 的镜像更新检测（带三级 TTL、Singleflight、SWR 与手动冷却）。
type ImageUpdateChecker struct {
	rawImage          string
	rawTag            string
	buildCommit       string
	buildVersion      string
	composeFile       string
	httpClient        *http.Client
	now               func() time.Time
	allowInsecureHTTP bool
	registryScheme    string
	totalBudget       time.Duration
	stepTimeout       time.Duration

	mu                 sync.Mutex
	generation         uint64
	entries            map[string]imageCacheEntry
	inFlight           map[string]*imageCheckFlight
	lastManualCheckAt  time.Time
	configCacheList    *list.List
	configCacheMap     map[string]*list.Element
}

// NewImageUpdateChecker 创建镜像更新检测器。
func NewImageUpdateChecker(opts ImageUpdateCheckerOptions) *ImageUpdateChecker {
	scheme := strings.ToLower(strings.TrimSpace(opts.RegistryScheme))
	if scheme == "" {
		scheme = "https"
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	totalBudget := opts.TotalBudget
	if totalBudget <= 0 {
		totalBudget = ImageCheckTotalBudget
	}
	stepTimeout := opts.StepTimeout
	if stepTimeout <= 0 {
		stepTimeout = ImageCheckStepTimeout
	}

	var transport http.RoundTripper
	if opts.HTTPClient != nil {
		transport = opts.HTTPClient.Transport
	}
	// 强制禁止自动重定向，确保跨源 307/302 重定向时显式剥离 Authorization 头。
	client := &http.Client{
		Transport: transport,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	return &ImageUpdateChecker{
		rawImage:          opts.Image,
		rawTag:            opts.Tag,
		buildCommit:       NormalizeCommit(opts.BuildCommit),
		buildVersion:      strings.TrimSpace(opts.BuildVersion),
		composeFile:       opts.ComposeFile,
		httpClient:        client,
		now:               nowFn,
		allowInsecureHTTP: opts.AllowInsecureHTTP,
		registryScheme:    scheme,
		totalBudget:       totalBudget,
		stepTimeout:       stepTimeout,
		entries:           make(map[string]imageCacheEntry),
		inFlight:          make(map[string]*imageCheckFlight),
		configCacheList:   list.New(),
		configCacheMap:    make(map[string]*list.Element),
	}
}

// InvalidateCache 清空结果缓存并递增代次，防止在途旧请求回写覆盖。
func (c *ImageUpdateChecker) InvalidateCache() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.generation++
	clear(c.entries)
	clear(c.inFlight)
}

// AcquireManualCheckSlot 申请 15 秒手动检查冷却槽位。
func (c *ImageUpdateChecker) AcquireManualCheckSlot() (allowed bool, retryAfter time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	if !c.lastManualCheckAt.IsZero() {
		elapsed := now.Sub(c.lastManualCheckAt)
		if elapsed >= 0 && elapsed < ManualImageCheckCooldown {
			return false, ManualImageCheckCooldown - elapsed
		}
	}
	c.lastManualCheckAt = now
	return true, 0
}

// Check 执行远端镜像检测（支持缓存、Singleflight 与 SWR）。
func (c *ImageUpdateChecker) Check(ctx context.Context, opts CheckOptions) RemoteImageStatus {
	ref, err := ParseImageRef(c.rawImage, c.rawTag)
	if err != nil {
		return RemoteImageStatus{
			OK:        false,
			Reason:    ReasonInvalidRef,
			CheckedAt: c.now().UTC().Format(time.RFC3339),
		}
	}

	cacheKey := ref.FullRef
	var staleCopy *RemoteImageStatus

	c.mu.Lock()
	if opts.Force {
		c.generation++
		delete(c.entries, cacheKey)
		delete(c.inFlight, cacheKey)
	} else if hit, ok := c.entries[cacheKey]; ok {
		fresh := c.now().Sub(hit.at) < hit.ttl
		if fresh {
			res := hit.result
			c.mu.Unlock()
			return res
		}
		if opts.AllowStale {
			cp := hit.result
			staleCopy = &cp
		}
	}

	if staleCopy != nil {
		// 后台触发一次 Singleflight 刷新，立即返回旧数据（SWR）。
		c.startRefreshLocked(context.Background(), cacheKey, ref)
		c.mu.Unlock()
		return *staleCopy
	}

	flight := c.startRefreshLocked(ctx, cacheKey, ref)
	c.mu.Unlock()

	select {
	case <-flight.done:
		return flight.res
	case <-ctx.Done():
		return makeFailure(ref, ReasonUnreachable, 0, c.now())
	}
}

// CheckReport 执行镜像检查并生成可直接展示给前端的完整比对报告与更新命令。
func (c *ImageUpdateChecker) CheckReport(ctx context.Context, opts CheckOptions) ImageUpdateReport {
	remote := c.Check(ctx, opts)
	return c.BuildReport(remote)
}

// BuildReport 将远端检查结果与本地 BuildCommit 对比生成报告。
func (c *ImageUpdateChecker) BuildReport(remote RemoteImageStatus) ImageUpdateReport {
	report := ImageUpdateReport{
		UpdateCommand:  ImageUpdateCommand(c.composeFile),
		CurrentCommit:  c.buildCommit,
		CurrentVersion: normalizeDisplayVersion(c.buildVersion),
		RemoteCommit:   remote.Commit,
		RemoteVersion:  remote.Version,
		RemoteCreatedAt: remote.CreatedAt,
		ManifestDigest: remote.ManifestDigest,
		Remote:         remote,
	}

	switch {
	case !remote.OK:
		report.Status = "offline"
		report.Reason = remote.Reason
		report.Message = failureMessage(remote.Reason)
	case c.buildCommit == "":
		report.Status = "unknown"
		report.Reason = ReasonMissingLocalCommit
		report.Message = "当前运行环境缺少本地构建提交号，无法判断是否需要更新"
	case remote.Commit == "":
		report.Status = "unknown"
		report.Reason = ReasonMissingRemoteRevision
		report.Message = "远端镜像缺少版本提交号标签，无法直接比对"
	case remote.Commit == c.buildCommit:
		report.Status = "latest"
		report.Message = "当前已是最新镜像版本"
	default:
		report.Status = "available"
		report.Message = "检测到新镜像，请更新容器"
		compareBase := remote.SourceURL
		if compareBase == "" {
			compareBase = DefaultForkRepoURL
		}
		report.CompareURL = fmt.Sprintf("%s/compare/%s...%s", strings.TrimRight(compareBase, "/"), c.buildCommit, remote.Commit)
	}
	return report
}

func (c *ImageUpdateChecker) startRefreshLocked(ctx context.Context, cacheKey string, ref ImageRef) *imageCheckFlight {
	if existing, ok := c.inFlight[cacheKey]; ok {
		return existing
	}
	flight := &imageCheckFlight{done: make(chan struct{})}
	startedGen := c.generation
	c.inFlight[cacheKey] = flight

	if ctx == nil {
		ctx = context.Background()
	}
	// 与首个请求取消信号解耦并叠加独立超时预算，避免首个请求断开连累其他并发等待者。
	bgCtx := context.WithoutCancel(ctx)

	go func() {
		res := makeFailure(ref, ReasonUnreachable, 0, c.now())
		completed := false
		defer func() {
			if r := recover(); r != nil {
				res = makeFailure(ref, ReasonUnreachable, 0, c.now())
				completed = false
			}
			flight.res = res

			c.mu.Lock()
			if completed && c.generation == startedGen {
				c.entries[cacheKey] = imageCacheEntry{
					at:     c.now(),
					ttl:    ttlForResult(res),
					result: res,
				}
			}
			if cur, ok := c.inFlight[cacheKey]; ok && cur == flight {
				delete(c.inFlight, cacheKey)
			}
			c.mu.Unlock()
			close(flight.done)
		}()

		totalCtx, cancelTotal := context.WithTimeout(bgCtx, c.totalBudget)
		defer cancelTotal()
		res = c.loadRemoteImageStatus(totalCtx, ref)
		completed = true
	}()

	return flight
}

func (c *ImageUpdateChecker) loadRemoteImageStatus(parentCtx context.Context, ref ImageRef) RemoteImageStatus {
	totalCtx, cancelTotal := context.WithTimeout(parentCtx, c.totalBudget)
	defer cancelTotal()

	var token string
	if ref.Registry == "ghcr.io" {
		tokenURL := fmt.Sprintf("%s://ghcr.io/token?service=ghcr.io&scope=repository:%s:pull", c.registryScheme, url.QueryEscape(ref.Repository))
		tk, reason, code := c.fetchRegistryToken(totalCtx, tokenURL)
		if reason != "" {
			return makeFailure(ref, reason, code, c.now())
		}
		token = tk
	}

	baseManifestURL := fmt.Sprintf("%s://%s/v2/%s/manifests/%s", c.registryScheme, ref.Registry, ref.Repository, url.PathEscape(ref.Tag))
	manifestResp, err := c.doStepRequest(totalCtx, baseManifestURL, indexAndManifestAccept, token, false)
	if err != nil {
		return makeFailure(ref, ReasonUnreachable, 0, c.now())
	}

	if ref.Registry != "ghcr.io" && manifestResp.StatusCode == http.StatusUnauthorized {
		challenge := parseBearerChallenge(manifestResp.Header.Get("WWW-Authenticate"), c.allowInsecureHTTP)
		manifestResp.Body.Close()
		if challenge == nil {
			return makeFailure(ref, ReasonUnauthorized, http.StatusUnauthorized, c.now())
		}
		tokenURL, parseErr := url.Parse(challenge.realm)
		if parseErr != nil {
			return makeFailure(ref, ReasonUnauthorized, http.StatusUnauthorized, c.now())
		}
		q := tokenURL.Query()
		if challenge.service != "" {
			q.Set("service", challenge.service)
		}
		scope := challenge.scope
		if scope == "" {
			scope = fmt.Sprintf("repository:%s:pull", ref.Repository)
		}
		q.Set("scope", scope)
		tokenURL.RawQuery = q.Encode()

		tk, reason, code := c.fetchRegistryToken(totalCtx, tokenURL.String())
		if reason != "" {
			return makeFailure(ref, reason, code, c.now())
		}
		token = tk
		manifestResp, err = c.doStepRequest(totalCtx, baseManifestURL, indexAndManifestAccept, token, false)
		if err != nil {
			return makeFailure(ref, ReasonUnreachable, 0, c.now())
		}
	}

	if manifestResp.StatusCode < 200 || manifestResp.StatusCode >= 300 {
		status := manifestResp.StatusCode
		manifestResp.Body.Close()
		return mapHTTPError(ref, status, c.now())
	}

	manifestDigest := strings.TrimSpace(manifestResp.Header.Get("Docker-Content-Digest"))
	topRaw, readErr := readBoundedRegistryBody(manifestResp.Body)
	manifestResp.Body.Close()
	if readErr != nil {
		return makeFailure(ref, ReasonUnreachable, 0, c.now())
	}

	var topBody manifestDocument
	if err := json.Unmarshal(topRaw, &topBody); err != nil {
		return makeFailure(ref, ReasonUnreachable, 0, c.now())
	}

	configDigest := strings.TrimSpace(topBody.Config.Digest)
	if configDigest == "" && len(topBody.Manifests) > 0 {
		childDigest := selectLinuxAmd64Digest(topBody.Manifests)
		if childDigest == "" {
			return makeFailure(ref, ReasonNotFound, http.StatusNotFound, c.now())
		}
		childURL := fmt.Sprintf("%s://%s/v2/%s/manifests/%s", c.registryScheme, ref.Registry, ref.Repository, url.PathEscape(childDigest))
		childResp, childErr := c.doStepRequest(totalCtx, childURL, singleManifestAccept, token, false)
		if childErr != nil {
			return makeFailure(ref, ReasonUnreachable, 0, c.now())
		}
		if childResp.StatusCode < 200 || childResp.StatusCode >= 300 {
			status := childResp.StatusCode
			childResp.Body.Close()
			return mapHTTPError(ref, status, c.now())
		}
		if manifestDigest == "" {
			if hdr := strings.TrimSpace(childResp.Header.Get("Docker-Content-Digest")); hdr != "" {
				manifestDigest = hdr
			} else {
				manifestDigest = childDigest
			}
		}
		childRaw, childReadErr := readBoundedRegistryBody(childResp.Body)
		childResp.Body.Close()
		if childReadErr != nil {
			return makeFailure(ref, ReasonUnreachable, 0, c.now())
		}
		var childBody manifestDocument
		if err := json.Unmarshal(childRaw, &childBody); err != nil {
			return makeFailure(ref, ReasonUnreachable, 0, c.now())
		}
		configDigest = strings.TrimSpace(childBody.Config.Digest)
	}

	if configDigest == "" {
		return makeFailure(ref, ReasonUnreachable, 0, c.now())
	}

	if cached, hit := c.getConfigCache(configDigest); hit {
		return RemoteImageStatus{
			OK:             true,
			Registry:       ref.Registry,
			Repository:     ref.Repository,
			Tag:            ref.Tag,
			FullRef:        ref.FullRef,
			ManifestDigest: manifestDigest,
			ConfigDigest:   configDigest,
			Commit:         cached.commit,
			Version:        cached.version,
			CreatedAt:      cached.createdAt,
			SourceURL:      cached.sourceURL,
			CheckedAt:      c.now().UTC().Format(time.RFC3339),
		}
	}

	blobURL := fmt.Sprintf("%s://%s/v2/%s/blobs/%s", c.registryScheme, ref.Registry, ref.Repository, url.PathEscape(configDigest))
	blobResp, err := c.doStepRequest(totalCtx, blobURL, "", token, false)
	if err != nil {
		return makeFailure(ref, ReasonUnreachable, 0, c.now())
	}

	// 处理 301/302/303/307/308 重定向：强制剥离 Authorization 头防止向对象存储/CDN 泄漏凭证。
	if isRedirectStatus(blobResp.StatusCode) {
		location := strings.TrimSpace(blobResp.Header.Get("Location"))
		blobResp.Body.Close()
		if !c.isAllowedRedirectURL(location) {
			return makeFailure(ref, ReasonUnreachable, 0, c.now())
		}
		blobResp, err = c.doStepRequest(totalCtx, location, "", "", true)
		if err != nil {
			return makeFailure(ref, ReasonUnreachable, 0, c.now())
		}
	}

	if blobResp.StatusCode < 200 || blobResp.StatusCode >= 300 {
		status := blobResp.StatusCode
		blobResp.Body.Close()
		return mapHTTPError(ref, status, c.now())
	}

	blobRaw, err := readBoundedRegistryBody(blobResp.Body)
	blobResp.Body.Close()
	if err != nil {
		return makeFailure(ref, ReasonUnreachable, 0, c.now())
	}

	parsedCfg, ok := parseImageConfigJSON(blobRaw)
	if !ok {
		return makeFailure(ref, ReasonUnreachable, 0, c.now())
	}
	c.setConfigCache(configDigest, parsedCfg)

	return RemoteImageStatus{
		OK:             true,
		Registry:       ref.Registry,
		Repository:     ref.Repository,
		Tag:            ref.Tag,
		FullRef:        ref.FullRef,
		ManifestDigest: manifestDigest,
		ConfigDigest:   configDigest,
		Commit:         parsedCfg.commit,
		Version:        parsedCfg.version,
		CreatedAt:      parsedCfg.createdAt,
		SourceURL:      parsedCfg.sourceURL,
		CheckedAt:      c.now().UTC().Format(time.RFC3339),
	}
}

func (c *ImageUpdateChecker) fetchRegistryToken(totalCtx context.Context, tokenURL string) (string, FailureReason, int) {
	resp, err := c.doStepRequest(totalCtx, tokenURL, "application/json", "", false)
	if err != nil {
		return "", ReasonUnreachable, 0
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return "", ReasonUnauthorized, resp.StatusCode
	}
	if resp.StatusCode == http.StatusNotFound {
		return "", ReasonNotFound, http.StatusNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", ReasonUnreachable, resp.StatusCode
	}
	raw, err := readBoundedRegistryBody(resp.Body)
	if err != nil {
		return "", ReasonUnreachable, 0
	}
	var payload struct {
		Token       string `json:"token"`
		AccessToken string `json:"access_token"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return "", ReasonUnreachable, 0
	}
	if tk := strings.TrimSpace(payload.Token); tk != "" {
		return tk, "", 0
	}
	return strings.TrimSpace(payload.AccessToken), "", 0
}

func (c *ImageUpdateChecker) doStepRequest(totalCtx context.Context, targetURL, accept, bearerToken string, stripAuth bool) (*http.Response, error) {
	if totalCtx.Err() != nil {
		return nil, totalCtx.Err()
	}
	stepCtx, cancel := context.WithTimeout(totalCtx, c.stepTimeout)
	req, err := http.NewRequestWithContext(stepCtx, http.MethodGet, targetURL, nil)
	if err != nil {
		cancel()
		return nil, err
	}
	req.Header.Set("User-Agent", imageCheckUserAgent)
	req.Header.Set("Cache-Control", "no-store")
	if accept != "" {
		req.Header.Set("Accept", accept)
	}
	if !stripAuth && bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		cancel()
		return nil, err
	}
	resp.Body = &cancelOnCloseBody{ReadCloser: resp.Body, cancel: cancel}
	return resp, nil
}

type cancelOnCloseBody struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (b *cancelOnCloseBody) Close() error {
	err := b.ReadCloser.Close()
	b.cancel()
	return err
}

func (c *ImageUpdateChecker) isAllowedRedirectURL(raw string) bool {
	if raw == "" {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return false
	}
	if u.Scheme == "https" {
		return true
	}
	return c.allowInsecureHTTP && u.Scheme == "http"
}

func (c *ImageUpdateChecker) getConfigCache(digest string) (parsedImageConfig, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	elem, ok := c.configCacheMap[digest]
	if !ok {
		return parsedImageConfig{}, false
	}
	c.configCacheList.MoveToFront(elem)
	return elem.Value.(*configLRUItem).cfg, true
}

func (c *ImageUpdateChecker) setConfigCache(digest string, cfg parsedImageConfig) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if elem, ok := c.configCacheMap[digest]; ok {
		elem.Value.(*configLRUItem).cfg = cfg
		c.configCacheList.MoveToFront(elem)
		return
	}
	if c.configCacheList.Len() >= MaxImageConfigCacheEntries {
		back := c.configCacheList.Back()
		if back != nil {
			c.configCacheList.Remove(back)
			delete(c.configCacheMap, back.Value.(*configLRUItem).digest)
		}
	}
	elem := c.configCacheList.PushFront(&configLRUItem{digest: digest, cfg: cfg})
	c.configCacheMap[digest] = elem
}

type manifestDocument struct {
	Config struct {
		Digest string `json:"digest"`
	} `json:"config"`
	Manifests []manifestDescriptor `json:"manifests"`
}

type manifestDescriptor struct {
	Digest   string `json:"digest"`
	Platform struct {
		OS           string `json:"os"`
		Architecture string `json:"architecture"`
	} `json:"platform"`
	Annotations map[string]string `json:"annotations"`
}

func selectLinuxAmd64Digest(manifests []manifestDescriptor) string {
	for _, entry := range manifests {
		if entry.Annotations["vnd.docker.reference.type"] == "attestation-manifest" {
			continue
		}
		if entry.Platform.OS == "unknown" {
			continue
		}
		if entry.Platform.OS == "linux" && entry.Platform.Architecture == "amd64" {
			if d := strings.TrimSpace(entry.Digest); d != "" {
				return d
			}
		}
	}
	return ""
}

type bearerChallenge struct {
	realm   string
	service string
	scope   string
}

func parseBearerChallenge(header string, allowInsecureHTTP bool) *bearerChallenge {
	trimmed := strings.TrimSpace(header)
	if len(trimmed) < 7 || !strings.EqualFold(trimmed[:7], "Bearer ") {
		return nil
	}
	paramsRaw := trimmed[7:]
	params := make(map[string]string)
	for _, m := range bearerParamRe.FindAllStringSubmatch(paramsRaw, -1) {
		key := strings.ToLower(m[1])
		val := m[3]
		if val == "" {
			val = m[4]
		}
		params[key] = val
	}
	realm := params["realm"]
	u, err := url.Parse(realm)
	if err != nil || u.Host == "" {
		return nil
	}
	if u.Scheme != "https" && !(allowInsecureHTTP && u.Scheme == "http") {
		return nil
	}
	return &bearerChallenge{
		realm:   realm,
		service: params["service"],
		scope:   params["scope"],
	}
}

func parseImageConfigJSON(raw []byte) (parsedImageConfig, bool) {
	var blob struct {
		Created string `json:"created"`
		Config  *struct {
			Labels map[string]string `json:"Labels"`
		} `json:"config"`
	}
	if err := json.Unmarshal(raw, &blob); err != nil {
		return parsedImageConfig{}, false
	}
	var labels map[string]string
	if blob.Config != nil {
		labels = blob.Config.Labels
	}
	commit := NormalizeCommit(labels["org.opencontainers.image.revision"])
	version := strings.TrimSpace(labels["org.opencontainers.image.version"])
	createdAt := parseISOOrEmpty(labels["org.opencontainers.image.created"])
	if createdAt == "" {
		createdAt = parseISOOrEmpty(blob.Created)
	}
	sourceURL := parseHTTPSOrEmpty(labels["org.opencontainers.image.source"])

	return parsedImageConfig{
		commit:    commit,
		version:   version,
		createdAt: createdAt,
		sourceURL: sourceURL,
	}, true
}

func parseISOOrEmpty(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if _, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return s
	}
	if _, err := time.Parse(time.RFC3339, s); err == nil {
		return s
	}
	return ""
}

func parseHTTPSOrEmpty(raw string) string {
	s := strings.TrimSpace(raw)
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return ""
	}
	return s
}

func normalizeDisplayVersion(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || strings.EqualFold(s, "unknown") {
		return ""
	}
	return s
}

func isRedirectStatus(status int) bool {
	switch status {
	case http.StatusMovedPermanently,
		http.StatusFound,
		http.StatusSeeOther,
		http.StatusTemporaryRedirect,
		http.StatusPermanentRedirect:
		return true
	default:
		return false
	}
}

func ttlForResult(res RemoteImageStatus) time.Duration {
	if res.OK {
		return ImageCheckOKTTL
	}
	if res.Reason == ReasonUnreachable {
		return ImageCheckUnreachableTTL
	}
	return ImageCheckConfigErrorTTL
}

func makeFailure(ref ImageRef, reason FailureReason, statusCode int, now time.Time) RemoteImageStatus {
	return RemoteImageStatus{
		OK:         false,
		Reason:     reason,
		StatusCode: statusCode,
		Registry:   ref.Registry,
		Repository: ref.Repository,
		Tag:        ref.Tag,
		FullRef:    ref.FullRef,
		CheckedAt:  now.UTC().Format(time.RFC3339),
	}
}

func mapHTTPError(ref ImageRef, status int, now time.Time) RemoteImageStatus {
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return makeFailure(ref, ReasonUnauthorized, status, now)
	}
	if status == http.StatusNotFound {
		return makeFailure(ref, ReasonNotFound, http.StatusNotFound, now)
	}
	return makeFailure(ref, ReasonUnreachable, status, now)
}

func failureMessage(reason FailureReason) string {
	switch reason {
	case ReasonUnauthorized:
		return "镜像仓库鉴权失败（401/403），请检查镜像可见性"
	case ReasonNotFound:
		return "未在镜像仓库找到对应标签或平台清单（404）"
	case ReasonInvalidRef:
		return "配置的镜像引用格式不合法"
	default:
		return "暂时无法连接镜像仓库，请稍后重试"
	}
}

func readBoundedRegistryBody(r io.Reader) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, maxRegistryResponseBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxRegistryResponseBytes {
		return nil, errors.New("镜像仓库响应体积超出限制")
	}
	return data, nil
}

// ============================================================================
// UpdateHoldController（/api/update/busy 与 /api/update/hold 轻量状态控制）
// ============================================================================

// UpdateHoldController 管理进程内更新冻结期与在途任务计数。
type UpdateHoldController struct {
	mu            sync.Mutex
	holdActive    bool
	holdStartedAt time.Time
	holdUntil     time.Time
	inFlight      int
	now           func() time.Time
	authCheck     func(*http.Request) bool
	hasActiveRuns func(ctx context.Context, holdStartedAt *time.Time, now time.Time) (bool, error)
}

// UpdateHoldOptions 用于配置 UpdateHoldController。
type UpdateHoldOptions struct {
	Now           func() time.Time
	AuthCheck     func(*http.Request) bool
	HasActiveRuns func(ctx context.Context, holdStartedAt *time.Time, now time.Time) (bool, error)
}

// NewUpdateHoldController 创建更新冻结控制器。
func NewUpdateHoldController(opts UpdateHoldOptions) *UpdateHoldController {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &UpdateHoldController{
		now:           nowFn,
		authCheck:     opts.AuthCheck,
		hasActiveRuns: opts.HasActiveRuns,
	}
}

// BeginInFlight 标记一次不可在容器切换途中打断的工作开始，返回成对的结束函数。
func (h *UpdateHoldController) BeginInFlight() func() {
	h.mu.Lock()
	h.inFlight++
	h.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			h.mu.Lock()
			if h.inFlight > 0 {
				h.inFlight--
			}
			h.mu.Unlock()
		})
	}
}

// InFlightCount 返回当前正在执行中的关键任务数。
func (h *UpdateHoldController) InFlightCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.inFlight
}

// SetHold 开启或续期更新冻结期（重复调用保留最初开始时间，最长 40 分钟）。
func (h *UpdateHoldController) SetHold(duration time.Duration) {
	if duration <= 0 || duration > UpdateHoldMaxDuration {
		duration = UpdateHoldMaxDuration
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	now := h.now()
	if !h.holdActive || !h.holdUntil.After(now) {
		h.holdStartedAt = now
	}
	h.holdActive = true
	h.holdUntil = now.Add(duration)
}

// ClearHold 立即解除更新冻结期。
func (h *UpdateHoldController) ClearHold() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.holdActive = false
	h.holdStartedAt = time.Time{}
	h.holdUntil = time.Time{}
}

// IsHoldActive 判断当前是否处于更新冻结期内。
func (h *UpdateHoldController) IsHoldActive() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.holdActive && h.holdUntil.After(h.now())
}

// HoldStartedAt 若当前冻结期生效则返回其起始时间，否则返回 nil。
func (h *UpdateHoldController) HoldStartedAt() *time.Time {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.holdActive || !h.holdUntil.After(h.now()) {
		return nil
	}
	t := h.holdStartedAt
	return &t
}

// HandleBusy 处理 GET /api/update/busy 请求。
func (h *UpdateHoldController) HandleBusy(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if h.authCheck != nil && !h.authCheck(r) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	busy := h.InFlightCount() > 0
	if !busy && h.hasActiveRuns != nil {
		active, err := h.hasActiveRuns(r.Context(), h.HoldStartedAt(), h.now())
		if err != nil {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusInternalServerError)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "查询运行中任务状态失败"})
			return
		}
		busy = active
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]bool{"busy": busy})
}

// HandleHold 处理 POST /api/update/hold 请求。
func (h *UpdateHoldController) HandleHold(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if h.authCheck != nil && !h.authCheck(r) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	var payload struct {
		Hold *bool `json:"hold"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&payload); err != nil || payload.Hold == nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if *payload.Hold {
		h.SetHold(UpdateHoldMaxDuration)
	} else {
		h.ClearHold()
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]bool{"hold": *payload.Hold})
}
