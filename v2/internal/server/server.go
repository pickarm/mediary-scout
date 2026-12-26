package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"runtime"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/pickarm/mediary-scout/v2/internal/auth"
	"github.com/pickarm/mediary-scout/v2/internal/config"
	"github.com/pickarm/mediary-scout/v2/internal/db"
	"github.com/pickarm/mediary-scout/v2/internal/drives"
	"github.com/pickarm/mediary-scout/v2/internal/engine"
	"github.com/pickarm/mediary-scout/v2/internal/extensions"
	"github.com/pickarm/mediary-scout/v2/internal/migratev1"
	"github.com/pickarm/mediary-scout/v2/internal/providers"
	"github.com/pickarm/mediary-scout/v2/internal/registry"
	"github.com/pickarm/mediary-scout/v2/internal/scheduler"
	"github.com/pickarm/mediary-scout/v2/internal/syslog"
)

const sessionCookieName = "mt_session"

// Deps 聚合 HTTP 网关运行所需全部核心依赖。
type Deps struct {
	Config        *config.Config
	DB            *db.Pool
	Store         *engine.MemStore
	Registry      *registry.Hub
	Scheduler     *scheduler.Scheduler
	Logs          *syslog.Hub
	SSE           *syslog.SSEBroker
	Drives        *drives.Manager
	TMDB          *providers.TMDBClient
	TMDBImages    *providers.TMDBImageProxy
	Updater       *extensions.ImageUpdateChecker
	UpdateHold    *extensions.UpdateHoldController
	StartedAt     time.Time
	ReloadFromDB  func(ctx context.Context) error
	StaticHandler http.Handler
}

// Server 巡影 v2 极速 HTTP 网关。
type Server struct {
	deps      Deps
	sessions  *auth.SessionCache
	throttle  *auth.LoginThrottle
	wallCache *engine.RCUStore
	router    *chi.Mux
}

// New 创建并完成全部核心路由注册。
func New(deps Deps) *Server {
	s := &Server{
		deps:      deps,
		sessions:  auth.NewSessionCache(60 * time.Second),
		throttle:  auth.NewLoginThrottle(),
		wallCache: engine.NewRCUStore(),
		router:    chi.NewRouter(),
	}
	s.routes()
	return s
}

func (s *Server) Handler() http.Handler { return s.router }

func (s *Server) routes() {
	r := s.router
	r.Use(middleware.Recoverer)
	r.Use(s.auditMiddleware)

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
		r.NotFound(s.deps.StaticHandler.ServeHTTP)
	}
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

func (s *Server) sessionSecret(_ context.Context) string {
	if s.deps.Config.SessionSecret != "" {
		return s.deps.Config.SessionSecret
	}
	if kv, ok := s.deps.Store.KVGet("app_setting", "", "session_secret"); ok {
		var sec string
		if json.Unmarshal(kv.Val, &sec) == nil && strings.TrimSpace(sec) != "" {
			return strings.TrimSpace(sec)
		}
	}
	return "xunying-v2-ephemeral-secret"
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

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":  "ok",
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
	accs := s.deps.Store.ListAccounts()
	hasOwner := false
	for _, a := range accs {
		if a.IsOwner && a.PasswordHash != "" {
			hasOwner = true
			break
		}
	}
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
	for _, a := range s.deps.Store.ListAccounts() {
		if a.IsOwner && a.PasswordHash != "" {
			writeJSON(w, http.StatusConflict, map[string]any{"error": "实例已完成站主初始化"})
			return
		}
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
	if len(body.Username) < 2 || len(body.Username) > 40 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "用户名长度须在 2～40 字符之间"})
		return
	}
	if len(body.Password) < 8 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "站主密码长度至少 8 位"})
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
		_, err = s.deps.DB.Exec(r.Context(),
			`INSERT INTO xunying_v2.accounts (id, username, password_hash, is_owner, settings, extra, created_at, updated_at)
			 VALUES ($1,$2,$3,true,'{}'::jsonb,'{}'::jsonb,$4,$4)
			 ON CONFLICT (id) DO UPDATE SET username=EXCLUDED.username, password_hash=EXCLUDED.password_hash, is_owner=true, updated_at=EXCLUDED.updated_at`,
			acc.ID, acc.Username, acc.PasswordHash, now,
		)
		if err != nil {
			writeJSON(w, http.StatusConflict, map[string]any{"error": "创建站主账号失败，用户名可能已存在"})
			return
		}
	}
	s.deps.Store.UpsertAccount(acc)
	sid := auth.GenerateSessionID()
	exp := now.Add(30 * 24 * time.Hour)
	val, _ := json.Marshal(map[string]any{"accountId": acc.ID, "createdAt": now.UTC().Format(time.RFC3339)})
	s.deps.Store.PutKV(&engine.KVEntry{Namespace: "session", AccountID: "", Key: sid, Val: val, ExpiresAt: &exp, Version: 1, UpdatedAt: now})
	if s.deps.DB != nil {
		_, _ = s.deps.DB.Exec(r.Context(), `INSERT INTO xunying_v2.kv_cache (ns, account_id, k, val, expires_at, version, updated_at) VALUES ('session','',$1,$2,$3,1,now()) ON CONFLICT (ns,account_id,k) DO UPDATE SET val=EXCLUDED.val, expires_at=EXCLUDED.expires_at`, sid, val, exp)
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
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "account": map[string]any{"id": acc.ID, "username": acc.Username, "isOwner": true}})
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
	key := auth.BuildThrottleKey(r, body.Username)
	if verdict := s.throttle.Check(key, now); !verdict.Allowed {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": fmt.Sprintf("尝试次数过多，请 %d 秒后重试", verdict.RetryAfterSec)})
		return
	}
	acc, ok := s.deps.Store.FindAccountByUsername(body.Username)
	if !ok || acc.PasswordHash == "" || !auth.VerifyPassword(body.Password, acc.PasswordHash) {
		s.throttle.RecordFailure(key, now)
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "用户名或密码错误"})
		return
	}
	s.throttle.RecordSuccess(key)
	sid := auth.GenerateSessionID()
	exp := time.Now().Add(30 * 24 * time.Hour)
	val, _ := json.Marshal(map[string]any{"accountId": acc.ID, "createdAt": time.Now().UTC().Format(time.RFC3339)})
	kv := &engine.KVEntry{Namespace: "session", AccountID: "", Key: sid, Val: val, ExpiresAt: &exp, Version: 1, UpdatedAt: time.Now()}
	s.deps.Store.PutKV(kv)
	if s.deps.DB != nil {
		_, _ = s.deps.DB.Exec(r.Context(), `INSERT INTO xunying_v2.kv_cache (ns, account_id, k, val, expires_at, version, updated_at) VALUES ('session','',$1,$2,$3,1,now()) ON CONFLICT (ns,account_id,k) DO UPDATE SET val=EXCLUDED.val, expires_at=EXCLUDED.expires_at`, sid, val, exp)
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
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "account": map[string]any{"id": acc.ID, "username": acc.Username, "isOwner": acc.IsOwner}})
}

func (s *Server) handleAuthLogout(w http.ResponseWriter, r *http.Request) {
	if sess, ok := s.currentSession(r); ok {
		s.sessions.Invalidate(sess.SessionID)
		s.deps.Store.KVDelete("session", "", sess.SessionID)
		if s.deps.DB != nil {
			_, _ = s.deps.DB.Exec(r.Context(), `DELETE FROM xunying_v2.kv_cache WHERE ns='session' AND account_id='' AND k=$1`, sess.SessionID)
		}
	}
	http.SetCookie(w, &http.Cookie{Name: sessionCookieName, Value: "", Path: "/", MaxAge: -1, HttpOnly: true, SameSite: http.SameSiteLaxMode})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAuthRegister(w http.ResponseWriter, _ *http.Request) {
	if s.deps.Config.AllowRegistration == nil || !*s.deps.Config.AllowRegistration {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "当前实例未开放公开注册"})
		return
	}
	writeJSON(w, http.StatusNotImplemented, map[string]any{"error": "注册功能将在阶段 2 接入完整账号流"})
}

func (s *Server) handleAuthPassword(w http.ResponseWriter, r *http.Request) {
	sess, _ := s.currentSession(r)
	var body struct {
		CurrentPassword string `json:"currentPassword"`
		NewPassword     string `json:"newPassword"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.NewPassword) < 6 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "新密码长度至少 6 位"})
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
	s.deps.Store.UpsertAccount(acc)
	if s.deps.DB != nil {
		_, _ = s.deps.DB.Exec(r.Context(), `UPDATE xunying_v2.accounts SET password_hash=$1, updated_at=now() WHERE id=$2`, hash, acc.ID)
	}
	s.sessions.InvalidateAccount(acc.ID)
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
	if s.deps.DB == nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "演示模式下不支持老库迁移"})
		return
	}
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	rep, err := migratev1.Detect(r.Context(), s.deps.DB.Pool, s.deps.Config.LegacyEnvSnapshot())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	if rep.HasOwnerPassword {
		ok, _, err := migratev1.VerifyLegacyOwner(r.Context(), s.deps.DB.Pool, body.Username, body.Password)
		if err != nil || !ok {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "老库站主账号或密码校验失败"})
			return
		}
	}
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) handleMigrateExecute(w http.ResponseWriter, r *http.Request) {
	if s.deps.DB == nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "演示模式下不支持老库迁移"})
		return
	}
	var body struct {
		Username    string `json:"username"`
		Password    string `json:"password"`
		NewPassword string `json:"newPassword"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	rep, err := migratev1.Detect(r.Context(), s.deps.DB.Pool, s.deps.Config.LegacyEnvSnapshot())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	if rep.HasOwnerPassword {
		ok, _, err := migratev1.VerifyLegacyOwner(r.Context(), s.deps.DB.Pool, body.Username, body.Password)
		if err != nil || !ok {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "老库站主账号或密码校验失败，已拒绝迁移"})
			return
		}
	}
	res, err := migratev1.Run(r.Context(), s.deps.DB.Pool, migratev1.MigrateOptions{
		SourceLabel:    "web-wizard",
		VerifyPassword: auth.VerifyPassword,
	})
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": fmt.Sprintf("执行迁移失败: %v", err)})
		return
	}
	if strings.TrimSpace(body.NewPassword) != "" && len(body.NewPassword) >= 6 {
		if hash, herr := auth.HashPassword(body.NewPassword); herr == nil {
			_, _ = s.deps.DB.Exec(r.Context(), `UPDATE xunying_v2.accounts SET password_hash=$1, updated_at=now() WHERE is_owner=true AND (password_hash='' OR username=$2)`, hash, strings.TrimSpace(body.Username))
		}
	}
	if s.deps.ReloadFromDB != nil {
		if rerr := s.deps.ReloadFromDB(r.Context()); rerr != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": fmt.Sprintf("迁移已落库但热重载内存失败: %v", rerr)})
			return
		}
	}
	s.sessions = auth.NewSessionCache(60 * time.Second)
	s.wallCache.Clear()
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleMigrateSkip(w http.ResponseWriter, r *http.Request) {
	if s.deps.DB != nil {
		if err := migratev1.MarkSkipped(r.Context(), s.deps.DB.Pool); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleEventsSSE(w http.ResponseWriter, r *http.Request) {
	sess, _ := s.currentSession(r)
	s.deps.SSE.ServeHTTP(w, r, sess.AccountID)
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
	sess, _ := s.currentSession(r)
	q := r.URL.Query()
	wq := engine.WallQuery{
		AccountID: sess.AccountID,
		DriveID:   q.Get("storageId"),
		MediaType: q.Get("type"),
		Status:    q.Get("state"),
		Query:     q.Get("search"),
		SortBy:    q.Get("sort"),
		SortDesc:  q.Get("direction") == "desc",
		Page:      parseIntOr(q.Get("page"), 1),
		PageSize:  parseIntOr(q.Get("pageSize"), 48),
	}
	// 高频无筛选默认请求优先走 RCU 预编码 + 预压 Gzip 零拷贝直写（微秒级响应）
	if snap, err := s.deps.Store.GetWallSnapshot(wq); err == nil && snap != nil {
		if snap.WriteHTTP(w, r) {
			return
		}
	}
	writeJSON(w, http.StatusOK, s.deps.Store.ListWorksWall(wq))
}

func (s *Server) handleActivity(w http.ResponseWriter, r *http.Request) {
	sess, _ := s.currentSession(r)
	writeJSON(w, http.StatusOK, map[string]any{
		"active": s.deps.Store.ListActiveJobs(sess.AccountID, r.URL.Query().Get("storageId")),
	})
}

func (s *Server) handleNotificationsMeta(w http.ResponseWriter, r *http.Request) {
	sess, _ := s.currentSession(r)
	events := s.deps.Store.ListRecentEvents(sess.AccountID, "notification", 500)
	unread := 0
	for _, e := range events {
		if !e.Read {
			unread++
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"unreadCount": unread, "total": len(events)})
}

func (s *Server) handleNotificationsReadAll(w http.ResponseWriter, r *http.Request) {
	sess, _ := s.currentSession(r)
	n := s.deps.Store.MarkAllEventsRead(sess.AccountID, "notification")
	if s.deps.DB != nil {
		_, _ = s.deps.DB.Exec(r.Context(), `UPDATE xunying_v2.events SET read=true WHERE account_id=$1 AND category='notification' AND read=false`, sess.AccountID)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "updated": n})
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
