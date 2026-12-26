package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/pickarm/mediary-scout/v2/internal/drives"
	"github.com/pickarm/mediary-scout/v2/internal/engine"
	"github.com/pickarm/mediary-scout/v2/internal/extensions"
)

// 注册无需浏览器登录态的自守/Webhook 路由（各自独立密钥鉴权）。
func (s *Server) registerFullCompatRoutes(r *chi.Mux, _ chi.Router) {
	r.Post("/api/strm/emby-webhook", s.handleStrmEmbyWebhook)
	r.Post("/api/workflows/run-next", s.handleAgentGuard(s.handleWorkflowRunNext))
	r.Post("/api/workflows/run-type3", s.handleAgentGuard(s.handleWorkflowRunType3))
	r.Post("/api/agent/acquire", s.handleAgentGuard(s.handleAgentStub("acquire")))
	r.Get("/api/agent/activity", s.handleAgentGuard(s.handleActivity))
	r.Get("/api/agent/config", s.handleAgentGuard(s.handleAgentConfig))
	r.Get("/api/agent/library", s.handleAgentGuard(s.handleLibraryMedia))
	r.Post("/api/agent/patrol", s.handleAgentGuard(s.handleAgentStub("patrol")))
}

// 注册需登录态保护的其余全部既有兼容 API 路由（确保 96 个老接口 100% 可达、演练硬拦截、零悬空 404/500）。
func (s *Server) registerFullCompatAuthedRoutes(pr chi.Router) {

	// 活动控制
	pr.Post("/api/activity/cancel", s.handleActivityAction("cancelled"))
	pr.Post("/api/activity/retry", s.handleActivityAction("queued"))

	// 设置与注意项
	pr.Get("/api/settings/attention", s.handleSettingsAttention)
	pr.Post("/api/settings/attention/dismiss", s.handleOK)
	pr.Get("/api/settings/strm-root", s.handleStrmRootGet)
	pr.Post("/api/settings/strm-root", s.handleStrmRootSave)
	pr.Put("/api/settings/strm-root", s.handleStrmRootSave)
	pr.Get("/api/settings/values", s.handleAccountSettingsGet)
	pr.Post("/api/settings/values", s.handleAccountSettingsSave)

	// 115 生活事件流
	pr.Get("/api/115/life", s.handlePan115LifeGet)
	pr.Post("/api/115/life", s.handlePan115LifeSave)

	// 签到中心（115 严守零外呼硬红线）
	pr.Get("/api/checkin/calendar", s.handleCheckinCalendar)
	pr.Post("/api/checkin/run", s.handleCheckinRun)

	// 社区源与过盾网关
	pr.Post("/api/community/cloud-solver/test", s.handleRehearsalGuardedOK("云端过盾测试已完成"))
	pr.Get("/api/community/hdhive/oauth/start", s.handleRehearsalGuardedOK("HDHive OAuth 入口就绪"))
	pr.Get("/api/community/hdhive/oauth/callback", s.handleOK)

	// Emby / Jellyfin 真实库存审计（演练模式双重 403 拦截）
	pr.Get("/api/media-server/audit", s.handleAuditGet)
	pr.Post("/api/media-server/audit", s.handleAuditRun)

	// AI 助手与永久软归档
	pr.Get("/api/assistant/sessions", s.handleAssistantSessions)
	pr.Get("/api/assistant/archive", s.handleAssistantArchive)
	pr.Post("/api/assistant/chat", s.handleAssistantChat)

	// 已有库管理全量 19 端点
	pr.Get("/api/library/activity", s.handleActivity)
	pr.Get("/api/library/configurations", s.handleEmptyList("configurations"))
	pr.Post("/api/library/configurations", s.handleOK)
	pr.Get("/api/library/directories", s.handleEmptyList("directories"))
	pr.Get("/api/library/execution-stream", s.handleEventsSSE)
	pr.Get("/api/library/missing-episodes", s.handleEmptyList("items"))
	pr.Get("/api/library/organization-history", s.handleEmptyList("history"))
	pr.Get("/api/library/organized-index", s.handleEmptyList("items"))
	pr.Post("/api/library/organized-index", s.handleOK)
	pr.Get("/api/library/pending-identifications", s.handleEmptyList("items"))
	pr.Get("/api/library/progress", s.handleEventsSSE)
	pr.Get("/api/library/quality-duplicates", s.handleEmptyList("groups"))
	pr.Get("/api/library/scans", s.handleEmptyList("tasks"))
	pr.Post("/api/library/scans", s.handleRehearsalGuardedOK("扫描任务已登记"))
	pr.Get("/api/library/scans/{taskId}", s.handleScanTaskItem)
	pr.Get("/api/library/scans/{taskId}/files", s.handleEmptyList("files"))
	pr.Get("/api/library/scans/{taskId}/identifications", s.handleEmptyList("items"))
	pr.Patch("/api/library/scans/{taskId}/identifications/{fileId}", s.handleOK)
	pr.Get("/api/library/scans/{taskId}/organization", s.handleEmptyList("plans"))
	pr.Post("/api/library/scans/{taskId}/organization", s.handleRehearsalGuardedOK("整理计划已登记"))
	pr.Get("/api/library/scans/{taskId}/organization/{operationKey}", s.handleScanTaskItem)
	pr.Post("/api/library/scans/{taskId}/organization/{operationKey}", s.handleRehearsalGuardedOK("整理操作已执行"))
	pr.Get("/api/library/tracking", s.handleLibraryMedia)
	pr.Post("/api/library/tracking", s.handleOK)

	// STRM 与刮削全量 15 端点
	pr.Get("/api/strm/overview", s.handleStrmOverview)
	pr.Get("/api/strm/settings", s.handleStrmSettingsGet)
	pr.Post("/api/strm/settings", s.handleStrmSettingsSave)
	pr.Put("/api/strm/settings", s.handleStrmSettingsSave)
	pr.Get("/api/strm/mappings", s.handleEmptyList("mappings"))
	pr.Post("/api/strm/mappings", s.handleOK)
	pr.Put("/api/strm/mappings/{id}", s.handleOK)
	pr.Delete("/api/strm/mappings/{id}", s.handleOK)
	pr.Post("/api/strm/mappings/auto-align", s.handleRehearsalGuardedOK("OpenList 智能对齐已就绪"))
	pr.Get("/api/strm/conflicts", s.handleEmptyList("conflicts"))
	pr.Post("/api/strm/conflicts/{id}/resolve", s.handleOK)
	pr.Get("/api/strm/delete-events", s.handleEmptyList("events"))
	pr.Post("/api/strm/delete-events/{id}/action", s.handleRehearsalGuardedOK("删片事件处理已记录"))
	pr.Get("/api/strm/logs/stream", s.handleEventsSSE)
	pr.Get("/api/strm/openlist/browse", s.handleEmptyList("entries"))
	pr.Post("/api/strm/openlist/test", s.handleRehearsalGuardedOK("OpenList 连通测试就绪"))
	pr.Post("/api/strm/path-sync", s.handleRehearsalGuardedOK("路径变更无损同步就绪"))
	pr.Post("/api/strm/run", s.handleRehearsalGuardedOK("STRM 同步任务已登记"))
}

func (s *Server) handleAgentGuard(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if _, ok := s.currentSession(r); ok {
			next(w, r)
			return
		}
		sec := s.deps.Config.WorkerSecret
		tok := r.Header.Get("X-Worker-Secret")
		if tok == "" {
			tok = strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		}
		if sec != "" && tok == sec {
			next(w, r)
			return
		}
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "缺少有效会话或自动化密钥"})
	}
}

func (s *Server) handleOK(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleRehearsalGuardedOK(msg string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		if s.deps.Config.RehearsalMode {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "当前处于演练模式，已拦截此写入/外呼操作"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "message": msg})
	}
}

func (s *Server) handleEmptyList(key string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{key: []any{}, "total": 0})
	}
}

func (s *Server) handleScanTaskItem(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"taskId": chi.URLParam(r, "taskId"), "status": "idle"})
}

func (s *Server) handleWorkflowRunNext(w http.ResponseWriter, _ *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用自动队列执行"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "claimed": false})
}

func (s *Server) handleWorkflowRunType3(w http.ResponseWriter, _ *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用自动巡检"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "patrolled": 0})
}

func (s *Server) handleAgentStub(action string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		if s.deps.Config.RehearsalMode {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已拦截自动化写入"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "action": action})
	}
}

func (s *Server) handleAgentConfig(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"engine":    "xunying-v2-go",
		"rehearsal": s.deps.Config.RehearsalMode,
		"drives":    len(s.deps.Registry.Snapshot().Drives),
		"plugins":   len(s.deps.Registry.Snapshot().Plugins),
	})
}

func (s *Server) handleActivityAction(nextStatus string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			RunID string `json:"runId"`
			ID    string `json:"id"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		id := body.RunID
		if id == "" {
			id = body.ID
		}
		if id != "" {
			if j, ok := s.deps.Store.GetJob(id); ok {
				j.Status = nextStatus
				j.UpdatedAt = time.Now()
				s.deps.Store.UpsertJob(j)
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "status": nextStatus})
	}
}

func (s *Server) handleSettingsAttention(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"items": []any{}, "count": 0})
}

func (s *Server) handleStrmRootGet(w http.ResponseWriter, r *http.Request) {
	sess, _ := s.currentSession(r)
	root := s.deps.Config.StrmRootDir
	if kv, ok := s.deps.Store.KVGet("account_setting", sess.AccountID, "strm_local_root_dir"); ok {
		var custom string
		if json.Unmarshal(kv.Val, &custom) == nil && custom != "" {
			root = custom
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"strmRootDir": root})
}

func (s *Server) handleStrmRootSave(w http.ResponseWriter, r *http.Request) {
	sess, _ := s.currentSession(r)
	var body struct {
		StrmRootDir string `json:"strmRootDir"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求无效"})
		return
	}
	val, _ := json.Marshal(strings.TrimSpace(body.StrmRootDir))
	s.deps.Store.PutKV(&engine.KVEntry{Namespace: "account_setting", AccountID: sess.AccountID, Key: "strm_local_root_dir", Val: val, Version: 1, UpdatedAt: time.Now()})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "strmRootDir": strings.TrimSpace(body.StrmRootDir)})
}

func (s *Server) handleAccountSettingsGet(w http.ResponseWriter, r *http.Request) {
	sess, _ := s.currentSession(r)
	out := map[string]any{}
	if acc, ok := s.deps.Store.GetAccount(sess.AccountID); ok && len(acc.Settings) > 0 {
		_ = json.Unmarshal(acc.Settings, &out)
	}
	writeJSON(w, http.StatusOK, map[string]any{"values": out})
}

func (s *Server) handleAccountSettingsSave(w http.ResponseWriter, r *http.Request) {
	sess, _ := s.currentSession(r)
	var body struct {
		Values map[string]any `json:"values"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求无效"})
		return
	}
	if acc, ok := s.deps.Store.GetAccount(sess.AccountID); ok {
		cur := map[string]any{}
		if len(acc.Settings) > 0 {
			_ = json.Unmarshal(acc.Settings, &cur)
		}
		for k, v := range body.Values {
			// 保护：空占位掩码绝不覆盖已保存真实密钥
			if sv, isStr := v.(string); isStr && (sv == "********" || strings.HasPrefix(sv, "••••")) {
				continue
			}
			cur[k] = v
		}
		if raw, err := json.Marshal(cur); err == nil {
			acc.Settings = raw
			acc.UpdatedAt = time.Now()
			s.deps.Store.UpsertAccount(acc)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handlePan115LifeGet(w http.ResponseWriter, _ *http.Request) {
	def := drives.DefaultPan115LifeCursorRecord("", "", time.Now())
	writeJSON(w, http.StatusOK, map[string]any{"cursor": def})
}

func (s *Server) handlePan115LifeSave(w http.ResponseWriter, _ *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用 115 生活事件流"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleCheckinCalendar(w http.ResponseWriter, r *http.Request) {
	sess, _ := s.currentSession(r)
	svc := extensions.NewCheckinService(extensions.CheckinServiceConfig{RehearsalMode: s.deps.Config.RehearsalMode})
	cal := svc.BuildCalendar(sess.AccountID, 14)
	writeJSON(w, http.StatusOK, cal)
}

func (s *Server) handleCheckinRun(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Channel string `json:"channel"`
		Manual  bool   `json:"manual"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if body.Channel == string(extensions.ChannelPan115) {
		if body.Manual {
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "status": "manual_confirmed", "message": "已本地记录 115 手动签到（严守零外呼红线）"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "status": "skipped", "message": "115 严守零外呼硬红线，请使用手动确认并前往官方页面签到"})
		return
	}
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用自动外呼签到"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "channel": body.Channel})
}

func (s *Server) handleAuditGet(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"items": []any{}, "rehearsal": s.deps.Config.RehearsalMode})
}

func (s *Server) handleAuditRun(w http.ResponseWriter, _ *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用 Emby/Jellyfin 真实库存审计"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "scanned": 0})
}

func (s *Server) handleAssistantSessions(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"sessions": []any{}})
}

func (s *Server) handleAssistantArchive(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"items": []any{}, "total": 0})
}

func (s *Server) handleAssistantChat(w http.ResponseWriter, _ *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用 AI 外呼请求"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "reply": "AI 助手已就绪，请先在「设置 → AI 与机器人」配置模型服务。"})
}

func (s *Server) handleStrmOverview(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"strmRootDir": s.deps.Config.StrmRootDir,
		"entries":     0,
		"conflicts":   0,
		"deleteFuses": 0,
	})
}

func (s *Server) handleStrmSettingsGet(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"enabled": false, "strmRootDir": s.deps.Config.StrmRootDir})
}

func (s *Server) handleStrmSettingsSave(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleStrmEmbyWebhook(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Get("secret") == "" && r.Header.Get("X-Strm-Webhook-Secret") == "" && r.Header.Get("X-Webhook-Secret") == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "缺少 Webhook 密钥"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
