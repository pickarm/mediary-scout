package server

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"path"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/pickarm/mediary-scout/v2/internal/acquisition"
	"github.com/pickarm/mediary-scout/v2/internal/assistant"
	"github.com/pickarm/mediary-scout/v2/internal/auth"
	"github.com/pickarm/mediary-scout/v2/internal/config"
	"github.com/pickarm/mediary-scout/v2/internal/db"
	"github.com/pickarm/mediary-scout/v2/internal/drives"
	"github.com/pickarm/mediary-scout/v2/internal/engine"
	"github.com/pickarm/mediary-scout/v2/internal/extensions"
	"github.com/pickarm/mediary-scout/v2/internal/library"
	"github.com/pickarm/mediary-scout/v2/internal/messaging"
	"github.com/pickarm/mediary-scout/v2/internal/migratev1"
	"github.com/pickarm/mediary-scout/v2/internal/providers"
	"github.com/pickarm/mediary-scout/v2/internal/providers/community"
	"github.com/pickarm/mediary-scout/v2/internal/registry"
	"github.com/pickarm/mediary-scout/v2/internal/scheduler"
	"github.com/pickarm/mediary-scout/v2/internal/strm"
	"github.com/pickarm/mediary-scout/v2/internal/syslog"
)

const sessionCookieName = "mt_session"

// Deps 聚合 HTTP 网关运行所需全部核心依赖与领域服务单例。
type Deps struct {
	Config           *config.Config
	DB               *db.Pool
	Store            *engine.MemStore
	Registry         *registry.Hub
	Scheduler        *scheduler.Scheduler
	Logs             *syslog.Hub
	SSE              *syslog.SSEBroker
	Drives           *drives.Manager
	TMDB             *providers.TMDBClient
	TMDBImages       *providers.TMDBImageProxy
	Updater          *extensions.ImageUpdateChecker
	UpdateHold       *extensions.UpdateHoldController
	Assistant        *assistant.Service
	Checkin          *extensions.CheckinService
	AuditClient      *extensions.AuditClient
	AuditCoordinator *extensions.AuditEnqueueCoordinator
	Douban           *extensions.DoubanSyncService
	Pan115LifeStore  drives.Pan115LifeCursorStore
	Pan115LifeCoord  *drives.Pan115LifeSyncCoordinator
	StrmEngine       *strm.SyncEngine
	StrmStore        strm.StrmStore
	Scraper          *strm.ScraperEngine
	LibraryPlanner   *library.ScanPlanner
	LibraryIndex     *library.OrganizedIndex
	LibraryMemStore  *library.MemoryLibraryStore
	DeadLinks        *acquisition.DeadLinkTracker
	DriveMutex       *acquisition.DriveMutex
	UnlockCache      *community.UnlockCache
	MessagingRouter  *messaging.Router
	FeishuAdapter    *messaging.FeishuAdapter
	WeixinAdapter    *messaging.WeixinILinkAdapter
	TelegramAdapter  *messaging.TelegramAdapter
	HTTPClient       *http.Client
	StartedAt        time.Time
	ReloadFromDB     func(ctx context.Context) error
	StaticHandler    http.Handler
}

// Server 巡影 v2 极速 HTTP 网关。
type Server struct {
	deps     Deps
	sessions *auth.SessionCache
	throttle *auth.LoginThrottle
	router   *chi.Mux

	secretMu     sync.Mutex
	cachedSecret string
	bootstrapMu  sync.Mutex
	claimMu      sync.Mutex
	qrOwners     sync.Map // "<provider>:<sessionId>" -> qrOwnerEntry

	feishuDedupMu    sync.Mutex
	feishuDedupSet   map[string]struct{}
	feishuDedupOrder []string

	indexMu  sync.RWMutex
	driveIDs map[string]struct{}
	fileIDs  map[string]struct{}
	jobIDs   map[string]struct{}
}

const maxFeishuDedupEntries = 2048

func (s *Server) isDuplicateFeishuMessage(id string) bool {
	if id == "" {
		return false
	}
	s.feishuDedupMu.Lock()
	defer s.feishuDedupMu.Unlock()
	if s.feishuDedupSet == nil {
		s.feishuDedupSet = make(map[string]struct{}, 128)
	}
	if _, exists := s.feishuDedupSet[id]; exists {
		return true
	}
	s.feishuDedupSet[id] = struct{}{}
	s.feishuDedupOrder = append(s.feishuDedupOrder, id)
	for len(s.feishuDedupOrder) > maxFeishuDedupEntries {
		oldest := s.feishuDedupOrder[0]
		s.feishuDedupOrder = s.feishuDedupOrder[1:]
		delete(s.feishuDedupSet, oldest)
	}
	return false
}

// New 创建并完成全部核心路由注册与默认领域单例补齐。
func New(deps Deps) *Server {
	if deps.Config == nil {
		deps.Config = &config.Config{BuildVersion: "2.0.0-dev", StrmRootDir: "/app/strm"}
	}
	if deps.Store == nil {
		deps.Store = engine.NewMemStore(engine.MemStoreOptions{})
	}
	if deps.Registry == nil {
		deps.Registry = registry.NewHub()
	}
	if deps.Logs == nil {
		deps.Logs, _ = syslog.NewHub(syslog.Config{})
	}
	if deps.SSE == nil {
		deps.SSE = syslog.NewSSEBroker()
	}
	if deps.Scheduler == nil {
		deps.Scheduler = scheduler.New(scheduler.Options{RehearsalMode: deps.Config.RehearsalMode})
	}
	if deps.HTTPClient == nil {
		deps.HTTPClient = &http.Client{Timeout: 20 * time.Second}
	}
	if deps.Checkin == nil {
		deps.Checkin = extensions.NewCheckinService(extensions.CheckinServiceConfig{
			RehearsalMode: deps.Config.RehearsalMode,
			HTTPClient:    deps.HTTPClient,
		})
	}
	if deps.AuditClient == nil {
		deps.AuditClient = extensions.NewAuditClient(deps.HTTPClient, deps.Config.RehearsalMode)
	}
	if deps.AuditCoordinator == nil {
		deps.AuditCoordinator = extensions.NewAuditEnqueueCoordinator(deps.Config.RehearsalMode)
	}
	if deps.Douban == nil {
		deps.Douban = extensions.NewDoubanSyncService(deps.HTTPClient, nil)
	}
	if deps.Pan115LifeStore == nil {
		deps.Pan115LifeStore = drives.NewInMemoryPan115LifeCursorStore()
	}
	if deps.Pan115LifeCoord == nil {
		deps.Pan115LifeCoord = drives.NewPan115LifeSyncCoordinator(0)
	}
	if deps.StrmStore == nil {
		deps.StrmStore = strm.NewMemoryStrmStore()
	}
	if deps.StrmEngine == nil {
		deps.StrmEngine = strm.NewSyncEngine(strm.SyncEngineOptions{
			StrmRoot: deps.Config.StrmRootDir,
			Store:    deps.StrmStore,
		})
	}
	if deps.Scraper == nil {
		deps.Scraper = &strm.ScraperEngine{
			Fanart:     &strm.FanartClient{HTTPClient: deps.HTTPClient},
			OMDB:       &strm.OMDBClient{HTTPClient: deps.HTTPClient},
			Douban:     &strm.DoubanDetailClient{HTTPClient: deps.HTTPClient},
			HTTPClient: deps.HTTPClient,
		}
	}
	if deps.LibraryPlanner == nil {
		deps.LibraryPlanner = library.NewScanPlanner(engine.NewFingerprintCache(65536, time.Hour))
	}
	if deps.LibraryIndex == nil {
		deps.LibraryIndex = library.NewOrganizedIndex()
	}
	if deps.LibraryMemStore == nil {
		deps.LibraryMemStore = library.NewMemoryLibraryStore()
	}
	if deps.DeadLinks == nil {
		deps.DeadLinks = acquisition.NewDeadLinkTracker()
	}
	if deps.DriveMutex == nil {
		deps.DriveMutex = acquisition.NewDriveMutex()
	}
	if deps.UnlockCache == nil {
		deps.UnlockCache = community.NewUnlockCache()
	}
	if deps.StartedAt.IsZero() {
		deps.StartedAt = time.Now()
	}

	s := &Server{
		deps:     deps,
		sessions: auth.NewSessionCache(60 * time.Second),
		throttle: auth.NewLoginThrottle(),
		router:   chi.NewRouter(),
		driveIDs: make(map[string]struct{}),
		fileIDs:  make(map[string]struct{}),
		jobIDs:   make(map[string]struct{}),
	}
	s.routes()
	return s
}

// Handler 返回完整路由的 HTTP 处理器。
func (s *Server) Handler() http.Handler { return s.router }

// RegisterTrackedDriveID 登记内存已知的网盘 ID（供开机从数据库装载后调用）。
func (s *Server) RegisterTrackedDriveID(id string) {
	if t := strings.TrimSpace(id); t != "" {
		s.indexMu.Lock()
		s.driveIDs[t] = struct{}{}
		s.indexMu.Unlock()
	}
}

// RegisterTrackedFileID 登记内存已知的文件节点 ID。
func (s *Server) RegisterTrackedFileID(id string) {
	if t := strings.TrimSpace(id); t != "" {
		s.indexMu.Lock()
		s.fileIDs[t] = struct{}{}
		s.indexMu.Unlock()
	}
}

// RegisterTrackedJobID 登记内存已知的任务 ID。
func (s *Server) RegisterTrackedJobID(id string) {
	if t := strings.TrimSpace(id); t != "" {
		s.indexMu.Lock()
		s.jobIDs[t] = struct{}{}
		s.indexMu.Unlock()
	}
}

// VerifyWorkerSecret 使用常量时间校验自动化 WorkerSecret，严格区分 X-Worker-Secret 与 Bearer 前缀。
func VerifyWorkerSecret(r *http.Request, expected string) bool {
	sec := strings.TrimSpace(expected)
	if sec == "" || r == nil {
		return false
	}
	if hdr := strings.TrimSpace(r.Header.Get("X-Worker-Secret")); hdr != "" {
		if len(hdr) == len(sec) && subtle.ConstantTimeCompare([]byte(hdr), []byte(sec)) == 1 {
			return true
		}
	}
	if authHdr := r.Header.Get("Authorization"); strings.HasPrefix(authHdr, "Bearer ") {
		tok := strings.TrimSpace(strings.TrimPrefix(authHdr, "Bearer "))
		if tok != "" && len(tok) == len(sec) && subtle.ConstantTimeCompare([]byte(tok), []byte(sec)) == 1 {
			return true
		}
	}
	return false
}

func (s *Server) hasValidWorkerSecret(r *http.Request) bool {
	return VerifyWorkerSecret(r, s.deps.Config.WorkerSecret)
}

func (s *Server) routes() {
	r := s.router
	r.Use(middleware.Recoverer)
	r.Use(s.auditMiddleware)
	if len(s.deps.Config.AllowedOrigins) > 0 {
		r.Use(s.originCheckMiddleware)
	}

	// 公共免登端点
	r.Get("/api/health", s.handleHealth)
	r.Get("/api/meta/registry", s.handleRegistryMeta)
	r.Get("/api/auth/bootstrap", s.handleAuthBootstrap)
	r.Post("/api/auth/bootstrap", s.handleAuthBootstrapCreate)
	r.Post("/api/auth/login", s.handleAuthLogin)
	r.Post("/api/auth/logout", s.handleAuthLogout)
	r.Post("/api/auth/register", s.handleAuthRegister)

	// v1 老库自动探测与站主鉴权一键迁移端点
	r.Get("/api/migrate/v1/status", s.handleMigrateStatus)
	r.Post("/api/migrate/v1/preview", s.handleMigratePreview)
	r.Post("/api/migrate/v1/execute", s.handleMigrateExecute)
	r.Post("/api/migrate/v1/skip", s.handleMigrateSkip)
	s.registerStage2Routes(r)
	s.registerFullCompatRoutes(r, nil)

	// 需登录态保护的 API 组（全环境 Fail-Closed）
	r.Group(func(pr chi.Router) {
		pr.Use(s.requireAuth)
		pr.Post("/api/auth/password", s.handleAuthPassword)
		pr.Get("/api/events", s.handleEventsSSE)
		pr.Get("/api/system/info", s.handleSystemInfo)
		pr.Get("/api/system/logs", s.handleSystemLogs)
		pr.Get("/api/system/logs/meta", s.handleSystemLogsMeta)
		pr.Post("/api/system/logs/client", s.handleSystemLogsClient)
		pr.Get("/api/library/media", s.handleLibraryMedia)
		pr.Get("/api/activity", s.handleActivity)
		pr.Get("/api/notifications", s.handleNotificationsList)
		pr.Get("/api/notifications/meta", s.handleNotificationsMeta)
		pr.Post("/api/notifications/read-all", s.handleNotificationsReadAll)
		s.registerStage2AuthedRoutes(pr)
		s.registerDriveQRRoutes(pr)
		s.registerFullCompatAuthedRoutes(pr)
	})

	// 动态注册全部 ActionRegistry 端点
	for _, a := range s.deps.Registry.ActionsByExpose("http") {
		s.mountAction(r, a)
	}

	if s.deps.StaticHandler != nil {
		r.NotFound(s.wrapStaticHandler(s.deps.StaticHandler))
	}
}

func (s *Server) wrapStaticHandler(next http.Handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.deps.Config.DemoMode && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
			if shouldRedirectUnauthedPage(r.URL.Path) {
				if _, ok := s.currentSession(r); !ok {
					http.Redirect(w, r, "/login", http.StatusFound)
					return
				}
			}
		}
		next.ServeHTTP(w, r)
	}
}

func shouldRedirectUnauthedPage(rawPath string) bool {
	p := strings.TrimSpace(rawPath)
	if p == "" {
		p = "/"
	}
	lower := strings.ToLower(p)
	if lower == "/login" || strings.HasPrefix(lower, "/login/") ||
		lower == "/demo" || strings.HasPrefix(lower, "/demo/") ||
		lower == "/api" || strings.HasPrefix(lower, "/api/") ||
		strings.HasPrefix(lower, "/assets/") ||
		strings.HasPrefix(lower, "/favicon") ||
		strings.HasPrefix(lower, "/manifest") {
		return false
	}
	ext := strings.ToLower(path.Ext(lower))
	switch ext {
	case ".js", ".mjs", ".css", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".woff", ".woff2", ".ttf", ".map", ".json", ".txt", ".xml":
		return false
	}
	return true
}

func (s *Server) originCheckMiddleware(next http.Handler) http.Handler {
	allowedOrigins := make(map[string]struct{}, len(s.deps.Config.AllowedOrigins))
	allowedHosts := make(map[string]struct{}, len(s.deps.Config.AllowedOrigins))
	for _, raw := range s.deps.Config.AllowedOrigins {
		t := strings.TrimRight(strings.TrimSpace(raw), "/")
		if t == "" {
			continue
		}
		if strings.Contains(t, "://") {
			if norm := normalizeOriginValue(t); norm != "" {
				allowedOrigins[norm] = struct{}{}
			}
			if u, err := url.Parse(t); err == nil && u.Host != "" {
				allowedHosts[strings.ToLower(u.Host)] = struct{}{}
			}
		} else {
			// 兼容老版 MEDIA_TRACK_ALLOWED_ORIGINS=media.example.com 裸主机名配置
			allowedHosts[strings.ToLower(t)] = struct{}{}
		}
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(allowedOrigins) == 0 && len(allowedHosts) == 0 {
			next.ServeHTTP(w, r)
			return
		}
		switch r.Method {
		case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		default:
			next.ServeHTTP(w, r)
			return
		}
		// 排除第三方 Webhook/Bot 回调与带合法 WorkerSecret 的自动化调用
		p := r.URL.Path
		if p == "/api/strm/emby-webhook" || p == "/api/messaging/feishu/webhook" || s.hasValidWorkerSecret(r) {
			next.ServeHTTP(w, r)
			return
		}
		origin := strings.TrimSpace(r.Header.Get("Origin"))
		if origin == "" {
			if ref := strings.TrimSpace(r.Header.Get("Referer")); ref != "" {
				if u, err := url.Parse(ref); err == nil && u.Scheme != "" && u.Host != "" {
					origin = u.Scheme + "://" + u.Host
				}
			}
		}
		if origin != "" {
			norm := normalizeOriginValue(origin)
			ok := false
			if _, hit := allowedOrigins[norm]; hit {
				ok = true
			}
			if !ok {
				if u, err := url.Parse(origin); err == nil && u.Host != "" {
					host := strings.ToLower(u.Host)
					hostname := strings.ToLower(u.Hostname())
					if _, hit := allowedHosts[host]; hit {
						ok = true
					} else if _, hit := allowedHosts[hostname]; hit {
						ok = true
					} else {
						// 反代或直连同源请求始终放行
						reqHost := strings.ToLower(strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-Host"), ",")[0]))
						if reqHost == "" {
							reqHost = strings.ToLower(strings.TrimSpace(r.Host))
						}
						if reqHost != "" && (host == reqHost || hostname == reqHost) {
							ok = true
						}
					}
				}
			}
			if !ok {
				writeJSON(w, http.StatusForbidden, map[string]any{"error": "请求来源 Origin 不在允许白名单内"})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func normalizeOriginValue(raw string) string {
	s := strings.TrimRight(strings.TrimSpace(raw), "/")
	if s == "" {
		return ""
	}
	u, err := url.Parse(s)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return strings.ToLower(s)
	}
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
}

func (s *Server) mountAction(r *chi.Mux, spec registry.ActionSpec) {
	handler := func(w http.ResponseWriter, req *http.Request) {
		if s.deps.Config.RehearsalMode && !spec.RehearsalOK {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "当前处于演练模式，已拦截此写入/外呼操作"})
			return
		}
		var ac registry.ActionContext
		ac.Rehearsal = s.deps.Config.RehearsalMode
		ac.DemoMode = s.deps.Config.DemoMode
		ac.Channel = "http"
		ac.RemoteIP = req.RemoteAddr
		if sess, ok := s.currentSession(req); ok {
			ac.AccountID = sess.AccountID
			ac.Username = sess.Username
			ac.IsOwner = sess.Role == "owner"
		} else if spec.AuthLevel != "public" {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "请先登录"})
			return
		}
		if spec.AuthLevel == "owner" && !ac.IsOwner {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "仅站主可执行此操作"})
			return
		}
		input := map[string]any{}
		if req.Body != nil && req.ContentLength != 0 {
			_ = json.NewDecoder(req.Body).Decode(&input)
		}
		for k, vals := range req.URL.Query() {
			if len(vals) > 0 {
				input[k] = vals[0]
			}
		}
		out, err := spec.Handler(req.Context(), ac, input)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, out)
	}
	method := strings.ToUpper(spec.Method)
	if method == "" {
		method = http.MethodPost
	}
	for _, p := range spec.Paths {
		r.MethodFunc(method, p, handler)
	}
}

func (s *Server) auditMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		ww := middleware.NewWrapResponseWriter(w, r.ProtoMajor)
		next.ServeHTTP(ww, r)
		if r.Method != http.MethodGet && r.Method != http.MethodHead && !strings.HasPrefix(r.URL.Path, "/api/system/logs") {
			lvl := "info"
			if ww.Status() >= 500 {
				lvl = "error"
			} else if ww.Status() >= 400 {
				lvl = "warn"
			}
			s.deps.Logs.Record(syslog.Entry{
				Level:      lvl,
				Category:   "system",
				Source:     "server",
				Action:     fmt.Sprintf("%s %s", r.Method, r.URL.Path),
				Message:    fmt.Sprintf("HTTP %d (%dms)", ww.Status(), time.Since(start).Milliseconds()),
				Method:     r.Method,
				Path:       syslog.SanitizePath(r.URL.RequestURI()),
				StatusCode: ww.Status(),
				DurationMs: time.Since(start).Milliseconds(),
			})
		}
	})
}

func parseSessionSecretJSON(raw []byte) string {
	if len(raw) == 0 {
		return ""
	}
	var bare string
	if json.Unmarshal(raw, &bare) == nil && strings.TrimSpace(bare) != "" {
		return strings.TrimSpace(bare)
	}
	var obj struct {
		Value string `json:"value"`
	}
	if json.Unmarshal(raw, &obj) == nil && strings.TrimSpace(obj.Value) != "" {
		return strings.TrimSpace(obj.Value)
	}
	return ""
}

func (s *Server) invalidateCachedSecret() {
	s.secretMu.Lock()
	s.cachedSecret = ""
	s.secretMu.Unlock()
}

func (s *Server) sessionSecret(ctx context.Context) string {
	if v := strings.TrimSpace(s.deps.Config.SessionSecret); v != "" {
		return v
	}
	s.secretMu.Lock()
	defer s.secretMu.Unlock()
	if s.cachedSecret != "" {
		return s.cachedSecret
	}
	if kv, ok := s.deps.Store.KVGet("app_setting", "", "session_secret"); ok {
		if sec := parseSessionSecretJSON(kv.Val); sec != "" {
			s.cachedSecret = sec
			return sec
		}
	}
	if s.deps.DB != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		var dbVal []byte
		if err := s.deps.DB.QueryRow(ctx, `SELECT val FROM xunying_v2.kv_cache WHERE ns='app_setting' AND account_id='' AND k='session_secret'`).Scan(&dbVal); err == nil {
			if sec := parseSessionSecretJSON(dbVal); sec != "" {
				s.cachedSecret = sec
				s.deps.Store.PutKV(&engine.KVEntry{
					Namespace: "app_setting",
					AccountID: "",
					Key:       "session_secret",
					Val:       dbVal,
					Version:   1,
					UpdatedAt: time.Now(),
				})
				return sec
			}
		}
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		panic(fmt.Errorf("生成随机会话签名密钥失败: %w", err))
	}
	generated := hex.EncodeToString(buf)
	raw, _ := json.Marshal(generated)
	now := time.Now()
	if s.deps.DB != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		tag, err := s.deps.DB.Exec(ctx,
			`INSERT INTO xunying_v2.kv_cache (ns, account_id, k, val, version, updated_at)
			 VALUES ('app_setting', '', 'session_secret', $1::jsonb, 1, now())
			 ON CONFLICT (ns, account_id, k) DO NOTHING`,
			raw,
		)
		if err == nil && tag.RowsAffected() == 0 {
			var existing []byte
			if qerr := s.deps.DB.QueryRow(ctx, `SELECT val FROM xunying_v2.kv_cache WHERE ns='app_setting' AND account_id='' AND k='session_secret'`).Scan(&existing); qerr == nil {
				if sec := parseSessionSecretJSON(existing); sec != "" {
					generated = sec
					raw = existing
				}
			}
		}
	}
	s.deps.Store.PutKV(&engine.KVEntry{
		Namespace: "app_setting",
		AccountID: "",
		Key:       "session_secret",
		Val:       raw,
		Version:   1,
		UpdatedAt: now,
	})
	s.cachedSecret = generated
	return generated
}

// masterSecret 按 MEDIA_TRACK_SECRET_KEY -> MEDIA_TRACK_SESSION_SECRET -> sessionSecret 优先级返回加密主密钥。
func (s *Server) masterSecret(ctx context.Context) string {
	if v := strings.TrimSpace(s.deps.Config.SecretKey); v != "" {
		return v
	}
	if v := strings.TrimSpace(s.deps.Config.SessionSecret); v != "" {
		return v
	}
	return s.sessionSecret(ctx)
}

func (s *Server) issueSessionCookie(w http.ResponseWriter, r *http.Request, acc *engine.Account) string {
	now := time.Now()
	sid := auth.GenerateSessionID()
	exp := now.Add(30 * 24 * time.Hour)
	val, _ := json.Marshal(map[string]any{"accountId": acc.ID, "createdAt": now.UTC().Format(time.RFC3339)})
	s.deps.Store.PutKV(&engine.KVEntry{
		Namespace: "session",
		AccountID: "",
		Key:       sid,
		Val:       val,
		ExpiresAt: &exp,
		Version:   1,
		UpdatedAt: now,
	})
	if s.deps.DB != nil {
		_, _ = s.deps.DB.Exec(r.Context(),
			`INSERT INTO xunying_v2.kv_cache (ns, account_id, k, val, expires_at, version, updated_at)
			 VALUES ('session', '', $1, $2::jsonb, $3, 1, now())
			 ON CONFLICT (ns, account_id, k) DO UPDATE SET val=EXCLUDED.val, expires_at=EXCLUDED.expires_at, updated_at=now()`,
			sid, val, exp,
		)
	}
	cookieVal := auth.SignSession(sid, s.sessionSecret(r.Context()))
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    cookieVal,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   auth.IsCookieSecure(r, s.deps.Config.CookieSecureMode),
		MaxAge:   30 * 24 * 3600,
	})
	return sid
}

func (s *Server) currentSession(r *http.Request) (auth.SessionEntry, bool) {
	c, err := r.Cookie(sessionCookieName)
	if err != nil || c.Value == "" {
		return auth.SessionEntry{}, false
	}
	secret := s.sessionSecret(r.Context())
	sid, ok := auth.VerifySession(c.Value, secret)
	if !ok {
		return auth.SessionEntry{}, false
	}
	if cached, hit := s.sessions.Get(sid); hit {
		return cached, true
	}
	kv, ok := s.deps.Store.KVGet("session", "", sid)
	if !ok {
		return auth.SessionEntry{}, false
	}
	if kv.ExpiresAt != nil && kv.ExpiresAt.Before(time.Now()) {
		return auth.SessionEntry{}, false
	}
	var payload struct {
		AccountID string `json:"accountId"`
	}
	if err := json.Unmarshal(kv.Val, &payload); err != nil || payload.AccountID == "" {
		return auth.SessionEntry{}, false
	}
	acc, ok := s.deps.Store.GetAccount(payload.AccountID)
	if !ok || acc.PasswordHash == "" {
		return auth.SessionEntry{}, false
	}
	role := "user"
	if acc.IsOwner {
		role = "owner"
	}
	cs := auth.SessionEntry{
		SessionID: sid,
		AccountID: acc.ID,
		Username:  acc.Username,
		Role:      role,
		ExpiresAt: time.Now().Add(60 * time.Second),
	}
	s.sessions.Set(cs)
	return cs, true
}

func (s *Server) effectiveAccountID(r *http.Request) string {
	if sess, ok := s.currentSession(r); ok && sess.AccountID != "" {
		return sess.AccountID
	}
	if s.deps.Config.DemoMode {
		return "acct_demo"
	}
	for _, a := range s.deps.Store.ListAccounts() {
		if a.IsOwner {
			return a.ID
		}
	}
	return "acct_default"
}

func (s *Server) hasOwnerAccount() bool {
	for _, a := range s.deps.Store.ListAccounts() {
		if a.IsOwner && strings.TrimSpace(a.PasswordHash) != "" {
			return true
		}
	}
	return false
}

func (s *Server) hasAnyAccount() bool {
	return len(s.deps.Store.ListAccounts()) > 0
}

func (s *Server) requireAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.deps.Config.DemoMode {
			next.ServeHTTP(w, r)
			return
		}
		if _, ok := s.currentSession(r); !ok {
			if strings.HasPrefix(r.URL.Path, "/api/") {
				writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未登录或会话已失效"})
				return
			}
			http.Redirect(w, r, "/login", http.StatusFound)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	dbState := "disconnected"
	if s.deps.Config.DemoMode {
		dbState = "demo"
	} else if s.deps.DB != nil {
		pingCtx, cancel := context.WithTimeout(r.Context(), time.Second)
		if err := s.deps.DB.Ping(pingCtx); err == nil {
			dbState = "connected"
		}
		cancel()
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status":  "ok",
		"db":      dbState,
		"version": s.deps.Config.BuildVersion,
		"commit":  s.deps.Config.BuildCommit,
		"engine":  "xunying-v2-go",
	})
}

func (s *Server) handleRegistryMeta(w http.ResponseWriter, _ *http.Request) {
	raw, err := s.deps.Registry.SnapshotJSON()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "序列化注册表失败"})
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, _ = w.Write(raw)
}

func (s *Server) handleAuthBootstrap(w http.ResponseWriter, _ *http.Request) {
	hasOwner := s.hasOwnerAccount()
	writeJSON(w, http.StatusOK, map[string]any{
		"needsBootstrap":      !hasOwner && !s.deps.Config.DisableWebBootstrap,
		"multiUser":           s.deps.Config.MultiUser,
		"allowRegistration":   s.deps.Config.AllowRegistration != nil && *s.deps.Config.AllowRegistration,
		"disableWebBootstrap": s.deps.Config.DisableWebBootstrap,
	})
}

func (s *Server) handleAuthBootstrapCreate(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.DisableWebBootstrap {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "当前实例已禁用网页端首次认领"})
		return
	}
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效"})
		return
	}
	body.Username = strings.TrimSpace(body.Username)
	nameLen := len([]rune(body.Username))
	if nameLen < 2 || nameLen > 40 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "用户名长度须在 2～40 字符之间"})
		return
	}
	if len(body.Password) < 8 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "站主密码长度至少 8 位"})
		return
	}

	s.bootstrapMu.Lock()
	defer s.bootstrapMu.Unlock()

	if s.hasOwnerAccount() {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "实例已完成站主初始化"})
		return
	}
	if _, exists := s.deps.Store.FindAccountByUsername(body.Username); exists {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "用户名已存在"})
		return
	}
	hash, err := auth.HashPassword(body.Password)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "密码加密失败"})
		return
	}
	now := time.Now()
	acc := &engine.Account{
		ID:           "acct_default",
		Username:     body.Username,
		PasswordHash: hash,
		IsOwner:      true,
		Settings:     json.RawMessage(`{}`),
		Extra:        json.RawMessage(`{}`),
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	if s.deps.DB != nil {
		tag, err := s.deps.DB.Exec(r.Context(),
			`INSERT INTO xunying_v2.accounts (id, username, password_hash, is_owner, settings, extra, created_at, updated_at)
			 VALUES ($1,$2,$3,true,'{}'::jsonb,'{}'::jsonb,$4,$4)
			 ON CONFLICT (id) DO NOTHING`,
			acc.ID, acc.Username, acc.PasswordHash, now,
		)
		if err != nil {
			writeJSON(w, http.StatusConflict, map[string]any{"error": "创建站主账号失败，用户名可能已存在"})
			return
		}
		if tag.RowsAffected() != 1 {
			writeJSON(w, http.StatusConflict, map[string]any{"error": "实例已完成站主初始化"})
			return
		}
	}
	s.deps.Store.UpsertAccount(acc)
	s.issueSessionCookie(w, r, acc)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"account": map[string]any{"id": acc.ID, "username": acc.Username, "isOwner": true},
	})
}

func (s *Server) handleAuthLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效"})
		return
	}
	body.Username = strings.TrimSpace(body.Username)
	now := time.Now()
	lookupUser := body.Username
	var acc *engine.Account
	var ok bool
	if lookupUser != "" {
		acc, ok = s.deps.Store.FindAccountByUsername(lookupUser)
	} else if !s.deps.Config.MultiUser {
		// 单用户模式免填用户名：默认定位内置站主（优先 default 或唯一站主）
		if defAcc, found := s.deps.Store.FindAccountByUsername("default"); found && defAcc.IsOwner {
			acc, ok = defAcc, true
			lookupUser = defAcc.Username
		} else {
			for _, candidate := range s.listAccountsDeterministic() {
				if candidate.IsOwner && strings.TrimSpace(candidate.PasswordHash) != "" {
					acc, ok = candidate, true
					lookupUser = candidate.Username
					break
				}
			}
		}
	}
	key := auth.BuildThrottleKey(r, lookupUser)
	if verdict := s.throttle.Check(key, now); !verdict.Allowed {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": fmt.Sprintf("尝试次数过多，请 %d 秒后重试", verdict.RetryAfterSec)})
		return
	}
	if !ok || acc.PasswordHash == "" || !auth.VerifyPassword(body.Password, acc.PasswordHash) {
		s.throttle.RecordFailure(key, now)
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "用户名或密码错误"})
		return
	}
	s.throttle.RecordSuccess(key)
	s.issueSessionCookie(w, r, acc)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"account": map[string]any{"id": acc.ID, "username": acc.Username, "isOwner": acc.IsOwner},
	})
}

func (s *Server) handleAuthLogout(w http.ResponseWriter, r *http.Request) {
	if sess, ok := s.currentSession(r); ok {
		s.sessions.Invalidate(sess.SessionID)
		s.deps.Store.KVDelete("session", "", sess.SessionID)
		if s.deps.DB != nil {
			_, _ = s.deps.DB.Exec(r.Context(), `DELETE FROM xunying_v2.kv_cache WHERE ns='session' AND account_id='' AND k=$1`, sess.SessionID)
		}
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   auth.IsCookieSecure(r, s.deps.Config.CookieSecureMode),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAuthRegister(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.AllowRegistration == nil || !*s.deps.Config.AllowRegistration {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "当前实例未开放公开注册"})
		return
	}
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效"})
		return
	}
	body.Username = strings.TrimSpace(body.Username)
	nameLen := len([]rune(body.Username))
	if nameLen < 2 || nameLen > 40 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "用户名长度须在 2～40 字符之间"})
		return
	}
	if len(body.Password) < 8 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "密码长度至少 8 位"})
		return
	}

	s.bootstrapMu.Lock()
	defer s.bootstrapMu.Unlock()

	if _, exists := s.deps.Store.FindAccountByUsername(body.Username); exists {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "用户名已被注册"})
		return
	}
	hash, err := auth.HashPassword(body.Password)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "密码加密失败"})
		return
	}
	var rnd [8]byte
	_, _ = rand.Read(rnd[:])
	now := time.Now()
	acc := &engine.Account{
		ID:           "acct_" + hex.EncodeToString(rnd[:]),
		Username:     body.Username,
		PasswordHash: hash,
		IsOwner:      false,
		Settings:     json.RawMessage(`{}`),
		Extra:        json.RawMessage(`{}`),
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	if s.deps.DB != nil {
		_, err = s.deps.DB.Exec(r.Context(),
			`INSERT INTO xunying_v2.accounts (id, username, password_hash, is_owner, settings, extra, created_at, updated_at)
			 VALUES ($1,$2,$3,false,'{}'::jsonb,'{}'::jsonb,$4,$4)`,
			acc.ID, acc.Username, acc.PasswordHash, now,
		)
		if err != nil {
			writeJSON(w, http.StatusConflict, map[string]any{"error": "注册账号失败，用户名可能已存在"})
			return
		}
	}
	s.deps.Store.UpsertAccount(acc)
	s.issueSessionCookie(w, r, acc)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"account": map[string]any{"id": acc.ID, "username": acc.Username, "isOwner": false},
	})
}

func (s *Server) handleAuthPassword(w http.ResponseWriter, r *http.Request) {
	sess, ok := s.currentSession(r)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未登录或会话已失效"})
		return
	}
	var body struct {
		CurrentPassword string `json:"currentPassword"`
		NewPassword     string `json:"newPassword"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效"})
		return
	}
	if len(body.NewPassword) < 8 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "新密码长度至少 8 位"})
		return
	}
	acc, ok := s.deps.Store.GetAccount(sess.AccountID)
	if !ok || !auth.VerifyPassword(body.CurrentPassword, acc.PasswordHash) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "原密码不正确"})
		return
	}
	hash, err := auth.HashPassword(body.NewPassword)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "密码加密失败"})
		return
	}
	acc.PasswordHash = hash
	acc.UpdatedAt = time.Now()
	if s.deps.DB != nil {
		if _, err := s.deps.DB.Exec(r.Context(), `UPDATE xunying_v2.accounts SET password_hash=$1, updated_at=now() WHERE id=$2`, hash, acc.ID); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "写入新密码失败"})
			return
		}
	}
	s.deps.Store.UpsertAccount(acc)

	// 踢掉该账号名下全部旧会话（内存缓存 + MemStore KV + PostgreSQL）
	s.sessions.InvalidateAccount(acc.ID)
	s.deps.Store.DeleteSessionsByAccount(acc.ID)
	if s.deps.DB != nil {
		_, _ = s.deps.DB.Exec(r.Context(), `DELETE FROM xunying_v2.kv_cache WHERE ns='session' AND val->>'accountId'=$1`, acc.ID)
	}
	// 为当前操作者签发全新会话，旧 Cookie 立即失效
	s.issueSessionCookie(w, r, acc)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleMigrateStatus(w http.ResponseWriter, r *http.Request) {
	if s.deps.DB == nil {
		writeJSON(w, http.StatusOK, map[string]any{"detected": false, "reason": "demo_mode"})
		return
	}
	rep, err := migratev1.Detect(r.Context(), s.deps.DB.Pool, s.deps.Config.LegacyEnvSnapshot())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": fmt.Sprintf("探测老库失败: %v", err)})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"detected":         rep.Detected,
		"alreadyMigrated":  rep.AlreadyMigrated,
		"v2Empty":          rep.V2Empty,
		"hasOwnerPassword": rep.HasOwnerPassword,
		"summaryText":      rep.SummaryText,
		"envSummary":       rep.EnvSummary,
	})
}

func (s *Server) handleMigratePreview(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	now := time.Now()
	throttleKey := auth.BuildThrottleKey(r, "migrate:"+strings.TrimSpace(body.Username))
	if verdict := s.throttle.Check(throttleKey, now); !verdict.Allowed {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": fmt.Sprintf("迁移校验尝试过多，请 %d 秒后重试", verdict.RetryAfterSec)})
		return
	}
	if s.hasOwnerAccount() {
		if sess, ok := s.currentSession(r); !ok || sess.Role != "owner" {
			s.throttle.RecordFailure(throttleKey, now)
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "实例已初始化站主，仅已登录站主可预览老库迁移"})
			return
		}
	}
	if s.deps.DB == nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "演示模式下不支持老库迁移"})
		return
	}
	rep, err := migratev1.Detect(r.Context(), s.deps.DB.Pool, s.deps.Config.LegacyEnvSnapshot())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	if rep.AlreadyMigrated || s.hasOwnerAccount() {
		if sess, ok := s.currentSession(r); !ok || sess.Role != "owner" {
			s.throttle.RecordFailure(throttleKey, now)
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "老库已迁移或站主已存在，仅已登录站主可执行此操作"})
			return
		}
	} else if s.hasAnyAccount() {
		if sess, ok := s.currentSession(r); !ok || sess.Role != "owner" {
			s.throttle.RecordFailure(throttleKey, now)
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "v2 已存在账号，仅已登录站主可预览老库"})
			return
		}
	}
	// 全新空库首次挂载老库时，直接允许只读盘点预览（老表全程只读，不泄露任何密码/密钥）。
	s.throttle.RecordSuccess(throttleKey)
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) handleMigrateExecute(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Username               string `json:"username"`
		Password               string `json:"password"`
		NewPassword            string `json:"newPassword"`
		ConfirmWithoutPassword bool   `json:"confirmWithoutPassword"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	now := time.Now()
	throttleKey := auth.BuildThrottleKey(r, "migrate:"+strings.TrimSpace(body.Username))
	if verdict := s.throttle.Check(throttleKey, now); !verdict.Allowed {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": fmt.Sprintf("迁移校验尝试过多，请 %d 秒后重试", verdict.RetryAfterSec)})
		return
	}
	if s.hasOwnerAccount() {
		if sess, ok := s.currentSession(r); !ok || sess.Role != "owner" {
			s.throttle.RecordFailure(throttleKey, now)
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "实例已初始化站主，仅已登录站主可执行老库迁移"})
			return
		}
	}
	if s.deps.DB == nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "演示模式下不支持老库迁移"})
		return
	}
	if strings.TrimSpace(body.NewPassword) != "" && len(body.NewPassword) < 8 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "重设站主新密码长度至少 8 位"})
		return
	}
	rep, err := migratev1.Detect(r.Context(), s.deps.DB.Pool, s.deps.Config.LegacyEnvSnapshot())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	if rep.AlreadyMigrated || s.hasOwnerAccount() {
		if sess, ok := s.currentSession(r); !ok || sess.Role != "owner" {
			s.throttle.RecordFailure(throttleKey, now)
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "老库已迁移或站主已存在，仅已登录站主可再次执行迁移"})
			return
		}
	} else if s.hasAnyAccount() {
		if sess, ok := s.currentSession(r); !ok || sess.Role != "owner" {
			s.throttle.RecordFailure(throttleKey, now)
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "v2 已存在账号，仅已登录站主可执行老库迁移"})
			return
		}
	}
	// 全新空库首次检测到老库时直接一键只读导入；迁完仍严格由原站主密码或有效会话把守。
	s.throttle.RecordSuccess(throttleKey)

	res, err := migratev1.Run(r.Context(), s.deps.DB.Pool, migratev1.MigrateOptions{
		SourceLabel:    "web-wizard",
		VerifyPassword: auth.VerifyPassword,
	})
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": fmt.Sprintf("执行迁移失败: %v", err)})
		return
	}
	if strings.TrimSpace(body.NewPassword) != "" {
		if hash, herr := auth.HashPassword(body.NewPassword); herr == nil {
			_, _ = s.deps.DB.Exec(r.Context(),
				`UPDATE xunying_v2.accounts SET password_hash=$1, updated_at=now() WHERE is_owner=true AND (password_hash='' OR username=$2)`,
				hash, strings.TrimSpace(body.Username),
			)
		}
	}
	if s.deps.ReloadFromDB != nil {
		if rerr := s.deps.ReloadFromDB(r.Context()); rerr != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": fmt.Sprintf("迁移已落库但热重载内存失败: %v", rerr)})
			return
		}
	}
	s.sessions.Clear()
	s.invalidateCachedSecret()
	_, authed := s.currentSession(r)
	writeJSON(w, http.StatusOK, map[string]any{
		"importedTables": res.ImportedTables,
		"rowsByTarget":   res.RowsByTarget,
		"warnings":       res.Warnings,
		"migratedAt":     res.MigratedAt,
		"durationMs":     res.DurationMs,
		"authed":         authed,
	})
}

func (s *Server) handleMigrateSkip(w http.ResponseWriter, r *http.Request) {
	if s.hasOwnerAccount() || len(s.deps.Store.ListAccounts()) > 0 {
		if sess, ok := s.currentSession(r); !ok || sess.Role != "owner" {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "实例已存在账号，仅已登录站主可跳过老库迁移"})
			return
		}
	}
	if s.deps.DB != nil {
		if rep, err := migratev1.Detect(r.Context(), s.deps.DB.Pool, s.deps.Config.LegacyEnvSnapshot()); err == nil {
			if rep.AlreadyMigrated || s.hasOwnerAccount() {
				if sess, ok := s.currentSession(r); !ok || sess.Role != "owner" {
					writeJSON(w, http.StatusForbidden, map[string]any{"error": "老库已迁移或站主已存在，仅已登录站主可执行此操作"})
					return
				}
			}
		}
		if err := migratev1.MarkSkipped(r.Context(), s.deps.DB.Pool); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleEventsSSE(w http.ResponseWriter, r *http.Request) {
	s.deps.SSE.ServeHTTP(w, r, s.effectiveAccountID(r))
}

func (s *Server) handleSystemInfo(w http.ResponseWriter, _ *http.Request) {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	writeJSON(w, http.StatusOK, map[string]any{
		"version":    s.deps.Config.BuildVersion,
		"commit":     s.deps.Config.BuildCommit,
		"goVersion":  runtime.Version(),
		"uptimeSec":  int64(time.Since(s.deps.StartedAt).Seconds()),
		"rssMB":      float64(m.Sys) / 1024.0 / 1024.0,
		"allocMB":    float64(m.Alloc) / 1024.0 / 1024.0,
		"goroutines": runtime.NumGoroutine(),
		"rehearsal":  s.deps.Config.RehearsalMode,
		"demoMode":   s.deps.Config.DemoMode,
		"jobs":       s.deps.Scheduler.Status(),
		"storeStats": s.deps.Store.Stats(),
		"todayLog":   s.deps.Logs.TodayStats(),
	})
}

func (s *Server) handleSystemLogs(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	res, err := s.deps.Logs.Query(syslog.QueryOptions{
		Scope:    q.Get("scope"),
		Date:     q.Get("date"),
		Level:    q.Get("level"),
		Category: q.Get("category"),
		Query:    q.Get("q"),
		Limit:    200,
	})
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSystemLogsMeta(w http.ResponseWriter, _ *http.Request) {
	meta, err := s.deps.Logs.ErrorMeta("")
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, meta)
}

func (s *Server) handleSystemLogsClient(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Level   string `json:"level"`
		Message string `json:"message"`
		Path    string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求无效"})
		return
	}
	lvl := body.Level
	if lvl != "info" && lvl != "warn" && lvl != "error" {
		lvl = "info"
	}
	s.deps.Logs.Record(syslog.Entry{
		Level:    lvl,
		Category: "client",
		Source:   "browser",
		Action:   "前端运行日志",
		Message:  syslog.RedactString(body.Message),
		Path:     syslog.SanitizePath(body.Path),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleLibraryMedia(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	q := r.URL.Query()
	wq := engine.WallQuery{
		AccountID: acctID,
		DriveID:   q.Get("storageId"),
		MediaType: q.Get("type"),
		Status:    q.Get("state"),
		Query:     q.Get("search"),
		SortBy:    q.Get("sort"),
		SortDesc:  q.Get("direction") == "desc",
		Page:      parseIntOr(q.Get("page"), 1),
		PageSize:  parseIntOr(q.Get("pageSize"), 48),
	}
	if snap, err := s.deps.Store.GetWallSnapshot(wq); err == nil && snap != nil {
		if snap.WriteHTTP(w, r) {
			return
		}
	}
	writeJSON(w, http.StatusOK, s.deps.Store.ListWorksWall(wq))
}

func (s *Server) handleActivity(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	active := s.deps.Store.ListActiveJobs(acctID, r.URL.Query().Get("storageId"))
	if active == nil {
		active = []*engine.Job{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"active": active,
	})
}

func (s *Server) handleNotificationsList(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	items := s.deps.Store.ListRecentEvents(acctID, "notification", 200)
	if items == nil {
		items = []*engine.Event{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items": items,
		"total": len(items),
	})
}

func (s *Server) handleNotificationsMeta(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	events := s.deps.Store.ListRecentEvents(acctID, "notification", 500)
	unread := 0
	for _, e := range events {
		if !e.Read {
			unread++
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"unreadCount": unread, "total": len(events)})
}

func (s *Server) handleNotificationsReadAll(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	n := s.deps.Store.MarkAllEventsRead(acctID, "notification")
	if s.deps.DB != nil {
		_, _ = s.deps.DB.Exec(r.Context(), `UPDATE xunying_v2.events SET read=true WHERE account_id=$1 AND category='notification' AND read=false`, acctID)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "updated": n})
}

// ============================================================================
// 通用持久化与索引辅助方法（同步写 PostgreSQL + MemStore + 内存索引）
// ============================================================================

func (s *Server) persistKV(ctx context.Context, ns, accountID, key string, value any, expiresAt *time.Time) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	now := time.Now()
	if s.deps.DB != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		_, err = s.deps.DB.Exec(ctx,
			`INSERT INTO xunying_v2.kv_cache (ns, account_id, k, val, expires_at, version, updated_at)
			 VALUES ($1, $2, $3, $4::jsonb, $5, 1, now())
			 ON CONFLICT (ns, account_id, k) DO UPDATE
			 SET val = EXCLUDED.val, expires_at = EXCLUDED.expires_at, version = xunying_v2.kv_cache.version + 1, updated_at = now()`,
			ns, accountID, key, raw, expiresAt,
		)
		if err != nil {
			return err
		}
	}
	s.deps.Store.PutKV(&engine.KVEntry{
		Namespace: ns,
		AccountID: accountID,
		Key:       key,
		Val:       raw,
		ExpiresAt: expiresAt,
		Version:   1,
		UpdatedAt: now,
	})
	return nil
}

func (s *Server) persistAccountSettings(ctx context.Context, acc *engine.Account) error {
	if acc == nil {
		return nil
	}
	if len(acc.Settings) == 0 {
		acc.Settings = json.RawMessage(`{}`)
	}
	acc.UpdatedAt = time.Now()
	if s.deps.DB != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		_, err := s.deps.DB.Exec(ctx,
			`UPDATE xunying_v2.accounts SET settings=$1::jsonb, updated_at=now() WHERE id=$2`,
			acc.Settings, acc.ID,
		)
		if err != nil {
			return err
		}
	}
	s.deps.Store.UpsertAccount(acc)
	return nil
}

func (s *Server) persistWork(ctx context.Context, w *engine.Work) error {
	if w == nil {
		return nil
	}
	now := time.Now()
	if w.CreatedAt.IsZero() {
		w.CreatedAt = now
	}
	w.UpdatedAt = now
	seasons := ensureJSONRaw(w.Seasons, "[]")
	episodes := ensureJSONRaw(w.Episodes, "{}")
	copies := ensureJSONRaw(w.Copies, "{}")
	sources := ensureJSONRaw(w.Sources, "{}")
	extra := ensureJSONRaw(w.Extra, "{}")
	if s.deps.DB != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		_, err := s.deps.DB.Exec(ctx,
			`INSERT INTO xunying_v2.works (id, account_id, drive_id, media_type, tmdb_id, title, original_title, year, poster_path, release_date, auto_acquire, status, seasons, episodes, copies, sources, extra, created_at, updated_at)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,$17::jsonb,$18,$19)
			 ON CONFLICT (id) DO UPDATE SET
			   drive_id=EXCLUDED.drive_id, title=EXCLUDED.title, original_title=EXCLUDED.original_title,
			   year=EXCLUDED.year, poster_path=EXCLUDED.poster_path, release_date=EXCLUDED.release_date,
			   auto_acquire=EXCLUDED.auto_acquire, status=EXCLUDED.status,
			   seasons=EXCLUDED.seasons, episodes=EXCLUDED.episodes, copies=EXCLUDED.copies,
			   sources=EXCLUDED.sources, extra=EXCLUDED.extra, updated_at=EXCLUDED.updated_at`,
			w.ID, w.AccountID, w.DriveID, w.MediaType, w.TMDBID, w.Title, w.OriginalTitle, w.Year,
			w.PosterPath, w.ReleaseDate, w.AutoAcquire, w.Status,
			seasons, episodes, copies, sources, extra, w.CreatedAt, w.UpdatedAt,
		)
		if err != nil {
			return err
		}
	}
	w.Seasons, w.Episodes, w.Copies, w.Sources, w.Extra = seasons, episodes, copies, sources, extra
	s.deps.Store.UpsertWork(w)
	return nil
}

func nullIfEmptyStr(s string) any {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	return s
}

func (s *Server) persistDrive(ctx context.Context, d *engine.Drive) error {
	if d == nil {
		return nil
	}
	now := time.Now()
	if d.CreatedAt.IsZero() {
		d.CreatedAt = now
	}
	d.UpdatedAt = now
	if d.Status == "" {
		d.Status = "active"
	}
	cat := ensureJSONRaw(d.CategoryCIDs, "{}")
	cur := ensureJSONRaw(d.LifeCursor, "{}")
	ext := ensureJSONRaw(d.Extra, "{}")
	if s.deps.DB != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		_, err := s.deps.DB.Exec(ctx,
			`INSERT INTO xunying_v2.drives (id, account_id, provider, provider_uid, label, credentials_enc, root_cid, category_cids, status, frozen_reason, frozen_at, space_total, space_used, space_probed_at, life_cursor, extra, sort_order, created_at, updated_at)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,$17,$18,$19)
			 ON CONFLICT (id) DO UPDATE SET
			   provider_uid=EXCLUDED.provider_uid, label=EXCLUDED.label, credentials_enc=EXCLUDED.credentials_enc,
			   root_cid=EXCLUDED.root_cid, category_cids=EXCLUDED.category_cids, status=EXCLUDED.status,
			   frozen_reason=EXCLUDED.frozen_reason, frozen_at=EXCLUDED.frozen_at,
			   space_total=EXCLUDED.space_total, space_used=EXCLUDED.space_used, space_probed_at=EXCLUDED.space_probed_at,
			   life_cursor=EXCLUDED.life_cursor, extra=EXCLUDED.extra, sort_order=EXCLUDED.sort_order, updated_at=EXCLUDED.updated_at`,
			d.ID, d.AccountID, d.Provider, d.ProviderUID, d.Label, d.CredentialsEnc, nullIfEmptyStr(d.RootCID),
			cat, d.Status, nullIfEmptyStr(d.FrozenReason), d.FrozenAt, d.SpaceTotal, d.SpaceUsed, d.SpaceProbedAt,
			cur, ext, d.SortOrder, d.CreatedAt, d.UpdatedAt,
		)
		if err != nil {
			return err
		}
	}
	d.CategoryCIDs, d.LifeCursor, d.Extra = cat, cur, ext
	s.deps.Store.UpsertDrive(d)
	s.RegisterTrackedDriveID(d.ID)
	s.appendKVIndex(ctx, "drive_ids", d.AccountID, d.ID)
	return nil
}

func (s *Server) persistJob(ctx context.Context, j *engine.Job) error {
	if j == nil {
		return nil
	}
	now := time.Now()
	if j.StartedAt.IsZero() {
		j.StartedAt = now
	}
	j.UpdatedAt = now
	prog := ensureJSONRaw(j.Progress, "{}")
	pl := ensureJSONRaw(j.Payload, "{}")
	res := ensureJSONRaw(j.Result, "{}")
	steps := ensureJSONRaw(j.Steps, "[]")
	if s.deps.DB != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		_, err := s.deps.DB.Exec(ctx,
			`INSERT INTO xunying_v2.jobs (id, account_id, drive_id, work_id, kind, status, priority, progress, payload, result, steps, attempts, next_attempt_at, lease_id, lease_expires_at, started_at, finished_at, updated_at)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16,$17,$18)
			 ON CONFLICT (id) DO UPDATE SET
			   drive_id=EXCLUDED.drive_id, work_id=EXCLUDED.work_id, status=EXCLUDED.status, priority=EXCLUDED.priority,
			   progress=EXCLUDED.progress, payload=EXCLUDED.payload, result=EXCLUDED.result, steps=EXCLUDED.steps,
			   attempts=EXCLUDED.attempts, next_attempt_at=EXCLUDED.next_attempt_at,
			   finished_at=EXCLUDED.finished_at, updated_at=EXCLUDED.updated_at`,
			j.ID, j.AccountID, nullIfEmptyStr(j.DriveID), nullIfEmptyStr(j.WorkID), j.Kind, j.Status, j.Priority,
			prog, pl, res, steps, j.Attempts, j.NextAttemptAt, nullIfEmptyStr(j.LeaseID), j.LeaseExpiresAt,
			j.StartedAt, j.FinishedAt, j.UpdatedAt,
		)
		if err != nil {
			return err
		}
	}
	j.Progress, j.Payload, j.Result, j.Steps = prog, pl, res, steps
	s.deps.Store.UpsertJob(j)
	s.RegisterTrackedJobID(j.ID)
	s.appendKVIndex(ctx, "job_ids", j.AccountID, j.ID)
	return nil
}

func (s *Server) persistFile(ctx context.Context, f *engine.FileNode) error {
	if f == nil {
		return nil
	}
	f.UpdatedAt = time.Now()
	if f.EpisodeCodes == nil {
		f.EpisodeCodes = []string{}
	}
	org := ensureJSONRaw(f.OrganizedState, "{}")
	st := ensureJSONRaw(f.StrmState, "{}")
	sc := ensureJSONRaw(f.ScrapeState, "{}")
	ext := ensureJSONRaw(f.Extra, "{}")
	if s.deps.DB != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		_, err := s.deps.DB.Exec(ctx,
			`INSERT INTO xunying_v2.files (id, account_id, drive_id, file_id, parent_id, path, name, is_dir, size_bytes, modified_at, work_id, tmdb_id, media_type, season_number, episode_codes, quality, organized_state, strm_state, scrape_state, content_hash, extra, updated_at)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb,$19::jsonb,$20,$21::jsonb,$22)
			 ON CONFLICT (id) DO UPDATE SET
			   parent_id=EXCLUDED.parent_id, path=EXCLUDED.path, name=EXCLUDED.name, is_dir=EXCLUDED.is_dir,
			   size_bytes=EXCLUDED.size_bytes, modified_at=EXCLUDED.modified_at, work_id=EXCLUDED.work_id,
			   tmdb_id=EXCLUDED.tmdb_id, media_type=EXCLUDED.media_type, season_number=EXCLUDED.season_number,
			   episode_codes=EXCLUDED.episode_codes, quality=EXCLUDED.quality, organized_state=EXCLUDED.organized_state,
			   strm_state=EXCLUDED.strm_state, scrape_state=EXCLUDED.scrape_state, content_hash=EXCLUDED.content_hash,
			   extra=EXCLUDED.extra, updated_at=EXCLUDED.updated_at`,
			f.ID, f.AccountID, f.DriveID, f.FileID, nullIfEmptyStr(f.ParentID), f.Path, f.Name, f.IsDir, f.SizeBytes,
			f.ModifiedAt, nullIfEmptyStr(f.WorkID), f.TMDBID, nullIfEmptyStr(f.MediaType), f.SeasonNumber, f.EpisodeCodes, nullIfEmptyStr(f.Quality),
			org, st, sc, nullIfEmptyStr(f.ContentHash), ext, f.UpdatedAt,
		)
		if err != nil {
			return err
		}
	}
	f.OrganizedState, f.StrmState, f.ScrapeState, f.Extra = org, st, sc, ext
	s.deps.Store.UpsertFile(f)
	s.RegisterTrackedFileID(f.ID)
	s.appendKVIndex(ctx, "file_ids", f.AccountID, f.ID)
	return nil
}

func (s *Server) persistEvent(ctx context.Context, e *engine.Event) error {
	if e == nil {
		return nil
	}
	if e.ID == "" {
		e.ID = newServerID("evt")
	}
	if e.CreatedAt.IsZero() {
		e.CreatedAt = time.Now()
	}
	if e.Level == "" {
		e.Level = "info"
	}
	pl := ensureJSONRaw(e.Payload, "{}")
	if s.deps.DB != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		_, err := s.deps.DB.Exec(ctx,
			`INSERT INTO xunying_v2.events (id, account_id, drive_id, work_id, job_id, category, kind, level, read, title, message, payload, created_at)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)
			 ON CONFLICT (id) DO UPDATE SET read=EXCLUDED.read, message=EXCLUDED.message, payload=EXCLUDED.payload`,
			e.ID, e.AccountID, nullIfEmptyStr(e.DriveID), nullIfEmptyStr(e.WorkID), nullIfEmptyStr(e.JobID), e.Category, e.Kind, e.Level, e.Read,
			e.Title, e.Message, pl, e.CreatedAt,
		)
		if err != nil {
			return err
		}
	}
	e.Payload = pl
	s.deps.Store.AppendEvent(e)
	return nil
}

func (s *Server) appendKVIndex(ctx context.Context, key, accountID, id string) {
	if id == "" {
		return
	}
	var ids []string
	if kv, ok := s.deps.Store.KVGet("sys_index", accountID, key); ok && len(kv.Val) > 0 {
		_ = json.Unmarshal(kv.Val, &ids)
	}
	for _, existing := range ids {
		if existing == id {
			return
		}
	}
	ids = append(ids, id)
	if len(ids) > 5000 {
		ids = ids[len(ids)-5000:]
	}
	raw, _ := json.Marshal(ids)
	s.deps.Store.PutKV(&engine.KVEntry{
		Namespace: "sys_index",
		AccountID: accountID,
		Key:       key,
		Val:       raw,
		Version:   1,
		UpdatedAt: time.Now(),
	})
	_ = ctx
}

func (s *Server) listAccountDrives(ctx context.Context, accountID string) []*engine.Drive {
	idSet := make(map[string]struct{})
	s.indexMu.RLock()
	for id := range s.driveIDs {
		idSet[id] = struct{}{}
	}
	s.indexMu.RUnlock()
	if kv, ok := s.deps.Store.KVGet("sys_index", accountID, "drive_ids"); ok && len(kv.Val) > 0 {
		var ids []string
		if json.Unmarshal(kv.Val, &ids) == nil {
			for _, id := range ids {
				idSet[id] = struct{}{}
			}
		}
	}
	if s.deps.DB != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		if rows, err := s.deps.DB.Query(ctx, `SELECT id FROM xunying_v2.drives WHERE account_id=$1`, accountID); err == nil {
			for rows.Next() {
				var id string
				if rows.Scan(&id) == nil {
					idSet[id] = struct{}{}
				}
			}
			rows.Close()
		}
	}
	out := make([]*engine.Drive, 0, len(idSet))
	for id := range idSet {
		if d, ok := s.deps.Store.GetDrive(id); ok && (accountID == "" || d.AccountID == accountID) {
			out = append(out, d)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].SortOrder != out[j].SortOrder {
			return out[i].SortOrder < out[j].SortOrder
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func (s *Server) listAccountFiles(ctx context.Context, accountID, driveID string) []*engine.FileNode {
	idSet := make(map[string]struct{})
	s.indexMu.RLock()
	for id := range s.fileIDs {
		idSet[id] = struct{}{}
	}
	s.indexMu.RUnlock()
	if kv, ok := s.deps.Store.KVGet("sys_index", accountID, "file_ids"); ok && len(kv.Val) > 0 {
		var ids []string
		if json.Unmarshal(kv.Val, &ids) == nil {
			for _, id := range ids {
				idSet[id] = struct{}{}
			}
		}
	}
	if s.deps.DB != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		if rows, err := s.deps.DB.Query(ctx, `SELECT id FROM xunying_v2.files WHERE account_id=$1 LIMIT 5000`, accountID); err == nil {
			for rows.Next() {
				var id string
				if rows.Scan(&id) == nil {
					idSet[id] = struct{}{}
				}
			}
			rows.Close()
		}
	}
	out := make([]*engine.FileNode, 0, len(idSet))
	for id := range idSet {
		if f, ok := s.deps.Store.GetFile(id); ok && (accountID == "" || f.AccountID == accountID) {
			if driveID != "" && f.DriveID != driveID {
				continue
			}
			out = append(out, f)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].UpdatedAt.After(out[j].UpdatedAt)
	})
	return out
}

func (s *Server) listAccountJobs(ctx context.Context, accountID, kind string) []*engine.Job {
	idSet := make(map[string]struct{})
	for _, j := range s.deps.Store.ListActiveJobs(accountID, "") {
		idSet[j.ID] = struct{}{}
	}
	s.indexMu.RLock()
	for id := range s.jobIDs {
		idSet[id] = struct{}{}
	}
	s.indexMu.RUnlock()
	if kv, ok := s.deps.Store.KVGet("sys_index", accountID, "job_ids"); ok && len(kv.Val) > 0 {
		var ids []string
		if json.Unmarshal(kv.Val, &ids) == nil {
			for _, id := range ids {
				idSet[id] = struct{}{}
			}
		}
	}
	if s.deps.DB != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		if rows, err := s.deps.DB.Query(ctx, `SELECT id FROM xunying_v2.jobs WHERE account_id=$1 ORDER BY started_at DESC LIMIT 500`, accountID); err == nil {
			for rows.Next() {
				var id string
				if rows.Scan(&id) == nil {
					idSet[id] = struct{}{}
				}
			}
			rows.Close()
		}
	}
	out := make([]*engine.Job, 0, len(idSet))
	for id := range idSet {
		if j, ok := s.deps.Store.GetJob(id); ok && (accountID == "" || j.AccountID == accountID) {
			if kind != "" && j.Kind != kind {
				continue
			}
			out = append(out, j)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].StartedAt.After(out[j].StartedAt)
	})
	return out
}

func ensureJSONRaw(raw json.RawMessage, fallback string) json.RawMessage {
	if len(strings.TrimSpace(string(raw))) == 0 {
		return json.RawMessage(fallback)
	}
	return raw
}

func newServerID(prefix string) string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%s_%d_%s", prefix, time.Now().UnixMilli(), hex.EncodeToString(b[:]))
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func parseIntOr(s string, fallback int) int {
	if s == "" {
		return fallback
	}
	var n int
	if _, err := fmt.Sscanf(s, "%d", &n); err != nil || n < 1 {
		return fallback
	}
	return n
}
