package config

import (
	"bufio"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// Config 100% 兼容现有 docker-compose.fork.yml 与 .env.example 全部环境变量。
type Config struct {
	Host string
	Port int

	PostgresURL string
	RedisURL    string
	SummaryNS   string

	// 部署与更新信息
	Distribution  string
	ImageRepo     string
	ImageTag      string
	BuildCommit   string
	BuildVersion  string
	WorkerEnabled bool

	// 模式与安全硬闸
	RehearsalMode       bool
	DemoMode            bool
	DemoSeed            bool
	MultiUser           bool
	DisableWebBootstrap bool
	AllowRegistration   *bool
	AdminUsername       string
	AdminPassword       string
	CookieSecureMode    string // "" 自适应 | "1" 强制开启 | "0" 强制关闭
	AllowedOrigins      []string
	WorkerSecret        string
	SecretKey           string
	SessionSecret       string

	// 适配器与默认外部源
	SearchProvider  string
	WorkflowAdapter string
	StorageAdapter  string
	AgentAdapter    string

	TMDBReadToken     string
	TMDBImageBaseURL  string
	PanSouBaseURL     string
	ProwlarrBaseURL   string
	ProwlarrAPIKey    string
	HaiSouAPIKey      string
	JevBaseURL        string
	JevAPIKey         string
	AgentModelBaseURL string
	AgentModelID      string
	AgentModelAPIKey  string

	// 旧 115 环境变量兼容
	Pan115Cookie      string
	Pan115TestRootCID string
	Pan115WriteScopes []string
	Pan115Protected   []string
	LibraryRootDir    string
	LibraryMoviesDir  string
	LibraryTVDir      string
	LibraryAnimeDir   string

	// 目录与日志参数
	StrmRootDir      string
	LogDir           string
	LogRetentionDays int
	LogMaxFileMB     int
	LogMaxTotalMB    int
	DataDir          string

	// 代理与性能参数
	HTTPProxy         string
	HTTPSProxy        string
	NoProxy           string
	CPUBackpressurePc int
	MaxDBConns        int32
}

// LoadFromEnv 从当前进程环境（及可选上级 .env 文件）解析完整配置，不覆盖已显式设置的环境变量。
func LoadFromEnv() *Config {
	loadDotEnvIfPresent(".env")
	loadDotEnvIfPresent("../.env")

	cfg := &Config{
		Host:              envOr("HOSTNAME", "0.0.0.0"),
		Port:              envIntOr("PORT", 3000, 1, 65535),
		PostgresURL:       envTrim("MEDIA_TRACK_POSTGRES_URL"),
		RedisURL:          envTrim("REDIS_URL"),
		SummaryNS:         envOr("MEDIA_TRACK_SUMMARY_CACHE_NAMESPACE", "mediary-scout"),
		Distribution:      envOr("MEDIA_TRACK_DISTRIBUTION", "fork-image"),
		ImageRepo:         envOr("MEDIA_TRACK_IMAGE", "ghcr.io/pickarm/mediary-scout"),
		ImageTag:          envOr("MEDIA_TRACK_IMAGE_TAG", "latest"),
		BuildCommit:       readStampFile("BUILD_COMMIT", "/app/BUILD_COMMIT", "dev"),
		BuildVersion:      readStampFile("BUILD_VERSION", "/app/BUILD_VERSION", "2.0.0-dev"),
		WorkerEnabled:     envTrim("MEDIA_TRACK_INPROCESS_WORKER") != "0",
		RehearsalMode:     envTrim("MEDIA_TRACK_REHEARSAL") == "1",
		DemoMode:          envTrim("MEDIA_TRACK_DEMO_MODE") == "1",
		DemoSeed:          envTrim("MEDIA_TRACK_DEMO_SEED") == "1",
		MultiUser:         envTrim("MEDIA_TRACK_MULTI_USER") != "0",
		DisableWebBootstrap: envTrim("MEDIA_TRACK_DISABLE_WEB_BOOTSTRAP") == "1",
		AdminUsername:     envTrim("MEDIA_TRACK_ADMIN_USERNAME"),
		AdminPassword:     os.Getenv("MEDIA_TRACK_ADMIN_PASSWORD"),
		CookieSecureMode:  envTrim("MEDIA_TRACK_COOKIE_SECURE"),
		AllowedOrigins:    splitCSV(envTrim("MEDIA_TRACK_ALLOWED_ORIGINS")),
		WorkerSecret:      envTrim("MEDIA_TRACK_WORKER_SECRET"),
		SecretKey:         envTrim("MEDIA_TRACK_SECRET_KEY"),
		SessionSecret:     envTrim("MEDIA_TRACK_SESSION_SECRET"),
		SearchProvider:    envOr("MEDIA_TRACK_SEARCH_PROVIDER", "tmdb"),
		WorkflowAdapter:   envOr("MEDIA_TRACK_WORKFLOW_ADAPTER", "pansou"),
		StorageAdapter:    envOr("MEDIA_TRACK_STORAGE_ADAPTER", "115"),
		AgentAdapter:      envOr("MEDIA_TRACK_AGENT_ADAPTER", "vercel-ai"),
		TMDBReadToken:     envTrim("TMDB_READ_TOKEN"),
		TMDBImageBaseURL:  envTrim("TMDB_IMAGE_BASE_URL"),
		PanSouBaseURL:     envOr("PANSOU_BASE_URL", "https://so.252035.xyz"),
		ProwlarrBaseURL:   envTrim("PROWLARR_BASE_URL"),
		ProwlarrAPIKey:    envTrim("PROWLARR_API_KEY"),
		HaiSouAPIKey:      envTrim("HAISOU_API_KEY"),
		JevBaseURL:        envTrim("JEV_BASE_URL"),
		JevAPIKey:         envTrim("JEV_API_KEY"),
		AgentModelBaseURL: envTrim("AGENT_MODEL_BASE_URL"),
		AgentModelID:      envTrim("AGENT_MODEL_ID"),
		AgentModelAPIKey:  envTrim("AGENT_MODEL_API_KEY"),
		Pan115Cookie:      envTrim("PAN115_COOKIE"),
		Pan115TestRootCID: envTrim("MEDIA_TRACK_115_TEST_ROOT_CID"),
		Pan115WriteScopes: splitCSV(envTrim("MEDIA_TRACK_115_WRITE_SCOPE_CIDS")),
		Pan115Protected:   splitCSV(envTrim("MEDIA_TRACK_115_PROTECTED_CIDS")),
		LibraryRootDir:    envOr("MEDIA_TRACK_LIBRARY_ROOT_DIR", "Mediary Scout"),
		LibraryMoviesDir:  envOr("MEDIA_TRACK_LIBRARY_MOVIES_DIR", "Movies"),
		LibraryTVDir:      envOr("MEDIA_TRACK_LIBRARY_TV_DIR", "TV"),
		LibraryAnimeDir:   envOr("MEDIA_TRACK_LIBRARY_ANIME_DIR", "Anime"),
		StrmRootDir:       envOr("MEDIA_TRACK_STRM_ROOT", "/app/strm"),
		DataDir:           envTrim("MEDIA_TRACK_DATA_DIR"),
		LogRetentionDays:  envIntOr("MEDIA_TRACK_LOG_RETENTION_DAYS", 14, 1, 90),
		LogMaxFileMB:      envIntOr("MEDIA_TRACK_LOG_MAX_FILE_MB", 10, 1, 100),
		LogMaxTotalMB:     envIntOr("MEDIA_TRACK_LOG_MAX_TOTAL_MB", 50, 5, 500),
		HTTPProxy:         envTrim("HTTP_PROXY"),
		HTTPSProxy:        envTrim("HTTPS_PROXY"),
		NoProxy:           envTrim("NO_PROXY"),
		CPUBackpressurePc: envIntOr("MEDIA_TRACK_CPU_BACKPRESSURE_PERCENT", 90, 50, 99),
		MaxDBConns:        int32(envIntOr("MEDIA_TRACK_PG_MAX_CONNS", 16, 2, 128)),
	}

	if v := envTrim("MEDIA_TRACK_ALLOW_REGISTRATION"); v == "1" || strings.EqualFold(v, "true") {
		b := true
		cfg.AllowRegistration = &b
	} else if v == "0" || strings.EqualFold(v, "false") {
		b := false
		cfg.AllowRegistration = &b
	}

	if cfg.LogDir = envTrim("MEDIA_TRACK_LOG_DIR"); cfg.LogDir == "" {
		if cfg.DataDir != "" {
			cfg.LogDir = filepath.Join(cfg.DataDir, "logs")
		} else {
			cfg.LogDir = filepath.Join(os.TempDir(), "mediary-scout-logs")
		}
	}

	// 演练模式硬红线：强制关闭自动后台 worker 与 Redis，禁止真实外呼写入。
	if cfg.RehearsalMode {
		cfg.WorkerEnabled = false
		cfg.RedisURL = ""
	}
	return cfg
}

// Validate 对关键启动配置进行显式校验。
func (c *Config) Validate() error {
	if !c.DemoMode && strings.TrimSpace(c.PostgresURL) == "" {
		return fmt.Errorf("缺少必需环境变量 MEDIA_TRACK_POSTGRES_URL")
	}
	return nil
}

// ConfigureHTTPTransport 若配置了 HTTP_PROXY / HTTPS_PROXY，则返回兼容代理与 NO_PROXY 的 Transport。
func (c *Config) ConfigureHTTPTransport() *http.Transport {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.MaxIdleConns = 128
	tr.MaxIdleConnsPerHost = 32
	if c.HTTPProxy != "" || c.HTTPSProxy != "" {
		tr.Proxy = http.ProxyFromEnvironment
		if _, err := url.Parse(firstNonEmpty(c.HTTPSProxy, c.HTTPProxy)); err == nil {
			// 标准库 ProxyFromEnvironment 自动读取 HTTP_PROXY/HTTPS_PROXY/NO_PROXY
			tr.Proxy = http.ProxyFromEnvironment
		}
	}
	return tr
}

// LegacyEnvSnapshot 提取供老库迁移向导展示的脱敏旧环境摘要（绝不返回任何密钥原文）。
func (c *Config) LegacyEnvSnapshot() map[string]any {
	return map[string]any{
		"hasTmdbToken":       c.TMDBReadToken != "",
		"panSouBaseUrl":      c.PanSouBaseURL,
		"hasProwlarr":        c.ProwlarrBaseURL != "",
		"hasHaiSou":          c.HaiSouAPIKey != "",
		"hasJev":             c.JevAPIKey != "",
		"hasAgentModel":      c.AgentModelBaseURL != "" || c.AgentModelID != "",
		"hasPan115Cookie":    c.Pan115Cookie != "",
		"strmRootDir":        c.StrmRootDir,
		"logDir":             c.LogDir,
		"rehearsalMode":      c.RehearsalMode,
		"multiUser":          c.MultiUser,
	}
}

func envTrim(k string) string { return strings.TrimSpace(os.Getenv(k)) }

func envOr(k, fallback string) string {
	if v := envTrim(k); v != "" {
		return v
	}
	return fallback
}

func envIntOr(k string, fallback, minV, maxV int) int {
	raw := envTrim(k)
	if raw == "" {
		return fallback
	}
	n, err := strconv.Atoi(raw)
	if err != nil {
		return fallback
	}
	if n < minV {
		return minV
	}
	if n > maxV {
		return maxV
	}
	return n
}

func splitCSV(raw string) []string {
	if raw == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if t := strings.TrimSpace(p); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func readStampFile(rel, abs, fallback string) string {
	for _, p := range []string{rel, abs} {
		b, err := os.ReadFile(p)
		if err == nil {
			if s := strings.TrimSpace(string(b)); s != "" {
				return s
			}
		}
	}
	return fallback
}

func loadDotEnvIfPresent(path string) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		k := strings.TrimSpace(line[:eq])
		v := strings.TrimSpace(line[eq+1:])
		if len(v) >= 2 && ((v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'')) {
			v = v[1 : len(v)-1]
		}
		if _, exists := os.LookupEnv(k); !exists {
			_ = os.Setenv(k, v)
		}
	}
}
