package server

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/pickarm/mediary-scout/v2/internal/assistant"
	"github.com/pickarm/mediary-scout/v2/internal/auth"
	"github.com/pickarm/mediary-scout/v2/internal/drives"
	"github.com/pickarm/mediary-scout/v2/internal/engine"
	"github.com/pickarm/mediary-scout/v2/internal/messaging"
	"github.com/pickarm/mediary-scout/v2/internal/strm"
	"github.com/pickarm/mediary-scout/v2/internal/syslog"
)

// 注册无需浏览器登录态的自守/Webhook 路由（各自独立密钥或签名鉴权）。
func (s *Server) registerFullCompatRoutes(r *chi.Mux, _ chi.Router) {
	r.Post("/api/strm/emby-webhook", s.handleStrmEmbyWebhook)
	r.Post("/api/messaging/feishu/webhook", s.handleFeishuWebhook)
	r.Post("/api/workflows/run-next", s.handleAgentGuard(s.handleWorkflowRunNext))
	r.Post("/api/workflows/run-type3", s.handleAgentGuard(s.handleWorkflowRunType3))
	r.Post("/api/agent/acquire", s.handleAgentGuard(s.handleAgentAcquire))
	r.Get("/api/agent/activity", s.handleAgentGuard(s.handleActivity))
	r.Get("/api/agent/config", s.handleAgentGuard(s.handleAgentConfig))
	r.Get("/api/agent/library", s.handleAgentGuard(s.handleLibraryMedia))
	r.Post("/api/agent/patrol", s.handleAgentGuard(s.handleWorkflowRunType3))
}

// 注册需登录态保护的全部兼容与新版 API 路由。
func (s *Server) registerFullCompatAuthedRoutes(pr chi.Router) {
	// 活动控制
	pr.Post("/api/activity/cancel", s.handleActivityAction("cancelled"))
	pr.Post("/api/activity/retry", s.handleActivityAction("queued"))

	// 设置与注意项
	pr.Get("/api/settings/attention", s.handleSettingsAttention)
	pr.Post("/api/settings/attention/dismiss", s.handleSettingsAttentionDismiss)
	pr.Get("/api/settings/strm-root", s.handleStrmRootGet)
	pr.Post("/api/settings/strm-root", s.handleStrmRootSave)
	pr.Put("/api/settings/strm-root", s.handleStrmRootSave)
	pr.Get("/api/settings/values", s.handleAccountSettingsGet)
	pr.Post("/api/settings/values", s.handleAccountSettingsSave)
	pr.Post("/api/settings/drive/{provider}", s.handleSettingsDriveSave)
	pr.Post("/api/settings/plugin/{id}", s.handleSettingsPluginSave)
	pr.Post("/api/plugins/{id}/test", s.handlePluginTest)
	pr.Get("/api/douban/wish", s.handleDoubanWishGet)

	// 三平台消息机器人状态
	pr.Get("/api/messaging/status", s.handleMessagingStatus)

	// 115 生活事件流
	pr.Get("/api/115/life", s.handlePan115LifeGet)
	pr.Post("/api/115/life", s.handlePan115LifeSave)
	pr.Post("/api/tools/pan115-life/sync", s.handlePan115LifeSyncNow)

	// 签到中心（115 严守零外呼硬红线）
	pr.Get("/api/checkin/calendar", s.handleCheckinCalendar)
	pr.Post("/api/checkin/run", s.handleCheckinRun)
	pr.Post("/api/tools/checkin/pan115-confirm", s.handleCheckinPan115Confirm)

	// 社区源与过盾网关
	pr.Post("/api/community/cloud-solver/test", s.handleCloudSolverTest)
	pr.Get("/api/community/hdhive/oauth/start", s.handleHDHiveOAuthStart)
	pr.Get("/api/community/hdhive/oauth/callback", s.handleHDHiveOAuthCallback)

	// Emby / Jellyfin 真实库存审计（演练模式双重 403 拦截）
	pr.Get("/api/media-server/audit", s.handleAuditGet)
	pr.Post("/api/media-server/audit", s.handleAuditRun)
	pr.Post("/api/tools/media-audit/run", s.handleAuditRun)

	// AI 助手与永久软归档
	pr.Get("/api/assistant/sessions", s.handleAssistantSessions)
	pr.Get("/api/assistant/archive", s.handleAssistantArchiveGet)
	pr.Post("/api/assistant/archive", s.handleAssistantArchivePost)
	pr.Post("/api/assistant/chat", s.handleAssistantChat)

	// 已有库管理全量端点 + 新前端路径别名
	pr.Get("/api/library/activity", s.handleActivity)
	pr.Get("/api/library/manage/summary", s.handleLibraryManageSummary)
	pr.Get("/api/library/configurations", s.handleLibraryConfigGet)
	pr.Post("/api/library/configurations", s.handleLibraryConfigSave)
	pr.Get("/api/library/template", s.handleLibraryTemplateGet)
	pr.Post("/api/library/template", s.handleLibraryTemplateSave)
	pr.Get("/api/library/directories", s.handleLibraryDirectories)
	pr.Get("/api/library/execution-stream", s.handleEventsSSE)
	pr.Get("/api/library/missing-episodes", s.handleLibraryMissingEpisodes)
	pr.Get("/api/library/organization-history", s.handleLibraryOrgHistory)
	pr.Get("/api/library/organized-index", s.handleLibraryOrganizedIndexGet)
	pr.Post("/api/library/organized-index", s.handleLibraryOrganizedIndexPost)
	pr.Post("/api/library/drift/check", s.handleLibraryDriftCheck)
	pr.Get("/api/library/pending-identifications", s.handleLibraryPendingIdentifications)
	pr.Get("/api/library/progress", s.handleEventsSSE)
	pr.Get("/api/library/quality-duplicates", s.handleLibraryQualityDuplicates)
	pr.Get("/api/library/scans", s.handleLibraryScansList)
	pr.Post("/api/library/scans", s.handleLibraryScanStart)
	pr.Post("/api/library/scan", s.handleLibraryScanStart)
	pr.Post("/api/library/identify", s.handleLibraryIdentifyRun)
	pr.Post("/api/library/organize/preview", s.handleLibraryOrganizePreview)
	pr.Get("/api/library/scans/{taskId}", s.handleScanTaskItem)
	pr.Get("/api/library/scans/{taskId}/files", s.handleScanTaskFiles)
	pr.Get("/api/library/scans/{taskId}/identifications", s.handleScanTaskIdentifications)
	pr.Patch("/api/library/scans/{taskId}/identifications/{fileId}", s.handleScanTaskIdentificationPatch)
	pr.Get("/api/library/scans/{taskId}/organization", s.handleScanTaskOrgGet)
	pr.Post("/api/library/scans/{taskId}/organization", s.handleScanTaskOrgRun)
	pr.Get("/api/library/scans/{taskId}/organization/{operationKey}", s.handleScanTaskOrgOpGet)
	pr.Post("/api/library/scans/{taskId}/organization/{operationKey}", s.handleScanTaskOrgOpRun)
	pr.Get("/api/library/tracking", s.handleLibraryMedia)
	pr.Post("/api/library/tracking", s.handleLibraryTrackingSave)

	// STRM 与刮削全量端点 + 新前端路径别名
	pr.Get("/api/strm/overview", s.handleStrmOverview)
	pr.Get("/api/strm/settings", s.handleStrmSettingsGet)
	pr.Post("/api/strm/settings", s.handleStrmSettingsSave)
	pr.Put("/api/strm/settings", s.handleStrmSettingsSave)
	pr.Get("/api/strm/mappings", s.handleStrmMappingsGet)
	pr.Post("/api/strm/mappings", s.handleStrmMappingCreate)
	pr.Put("/api/strm/mappings/{id}", s.handleStrmMappingUpdate)
	pr.Delete("/api/strm/mappings/{id}", s.handleStrmMappingDelete)
	pr.Post("/api/strm/mappings/auto-align", s.handleStrmMappingsAutoAlign)
	pr.Get("/api/strm/conflicts", s.handleStrmConflictsGet)
	pr.Post("/api/strm/conflicts/{id}/resolve", s.handleStrmConflictResolve)
	pr.Get("/api/strm/delete-events", s.handleStrmDeleteEventsGet)
	pr.Post("/api/strm/delete-events/{id}/action", s.handleStrmDeleteEventAction)
	pr.Get("/api/strm/logs/stream", s.handleEventsSSE)
	pr.Get("/api/strm/openlist/browse", s.handleStrmOpenListBrowse)
	pr.Post("/api/strm/openlist/test", s.handleStrmOpenListTest)
	pr.Post("/api/strm/path-sync", s.handleStrmPathSync)
	pr.Post("/api/strm/run", s.handleStrmRunSync)
	pr.Post("/api/tools/strm/sync", s.handleStrmRunSync)
	pr.Post("/api/tools/scrape/run", s.handleScrapeRun)
}

// ============================================================================
// 自动化守卫、工作流与外部 Agent 真接线
// ============================================================================

func (s *Server) handleAgentGuard(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if _, ok := s.currentSession(r); ok {
			next(w, r)
			return
		}
		if s.hasValidWorkerSecret(r) {
			next(w, r)
			return
		}
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "缺少有效会话或自动化密钥"})
	}
}

func (s *Server) handleAgentConfig(w http.ResponseWriter, _ *http.Request) {
	snap := s.deps.Registry.Snapshot()
	writeJSON(w, http.StatusOK, map[string]any{
		"engine":    "xunying-v2-go",
		"rehearsal": s.deps.Config.RehearsalMode,
		"demoMode":  s.deps.Config.DemoMode,
		"drives":    len(snap.Drives),
		"plugins":   len(snap.Plugins),
		"jobs":      len(snap.Jobs),
	})
}

func (s *Server) handleWorkflowRunNext(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用自动队列执行"})
		return
	}
	s.claimMu.Lock()
	defer s.claimMu.Unlock()
	acctID := ""
	if sess, ok := s.currentSession(r); ok {
		acctID = sess.AccountID
	}
	active := s.deps.Store.ListActiveJobs(acctID, "")
	var claimed *engine.Job
	for _, j := range active {
		if j.Status == "queued" {
			claimed = j
			break
		}
	}
	if claimed == nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "claimed": false})
		return
	}
	now := time.Now()
	claimed.Status = "running"
	claimed.Attempts++
	claimed.UpdatedAt = now
	claimed.Progress = json.RawMessage(`{"percent":10,"label":"已由调度器检出执行"}`)
	if err := s.persistJob(r.Context(), claimed); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "检出任务落库失败: " + err.Error()})
		return
	}
	if s.deps.Scheduler != nil {
		s.deps.Scheduler.Wake("acquisition_patrol")
	}
	if s.deps.SSE != nil {
		s.deps.SSE.Publish(syslog.Event{
			Type:      "job",
			AccountID: claimed.AccountID,
			Payload:   map[string]any{"event": "job_claimed", "jobId": claimed.ID, "kind": claimed.Kind, "status": claimed.Status},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "claimed": true, "job": claimed})
}

func (s *Server) handleWorkflowRunType3(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用自动巡检"})
		return
	}
	acctID := s.effectiveAccountID(r)
	wall := s.deps.Store.ListWorksWall(engine.WallQuery{AccountID: acctID, Page: 1, PageSize: 5000})
	patrolled := 0
	var createdIDs []string
	now := time.Now()
	for _, wk := range wall.Items {
		if wk.AutoAcquire == nil || !*wk.AutoAcquire {
			continue
		}
		patrolled++
		pl, _ := json.Marshal(map[string]any{"workId": wk.ID, "tmdbId": wk.TMDBID, "title": wk.Title, "mediaType": wk.MediaType})
		job := &engine.Job{
			ID:        newServerID("patrol"),
			AccountID: wk.AccountID,
			DriveID:   wk.DriveID,
			WorkID:    wk.ID,
			Kind:      "patrol",
			Status:    "queued",
			Priority:  5,
			Progress:  json.RawMessage(`{"percent":0,"label":"等待缺集与追更巡检"}`),
			Payload:   pl,
			StartedAt: now,
			UpdatedAt: now,
		}
		if err := s.persistJob(r.Context(), job); err == nil {
			createdIDs = append(createdIDs, job.ID)
		}
	}
	if patrolled == 0 {
		job := &engine.Job{
			ID:        newServerID("patrol"),
			AccountID: acctID,
			Kind:      "patrol",
			Status:    "succeeded",
			Progress:  json.RawMessage(`{"percent":100,"label":"当前无开启自动追更的作品"}`),
			Payload:   json.RawMessage(`{"scope":"all"}`),
			Result:    json.RawMessage(`{"patrolled":0}`),
			StartedAt: now,
			UpdatedAt: now,
		}
		fin := now
		job.FinishedAt = &fin
		_ = s.persistJob(r.Context(), job)
		createdIDs = append(createdIDs, job.ID)
	}
	if s.deps.SSE != nil {
		s.deps.SSE.Publish(syslog.Event{
			Type:      "job",
			AccountID: acctID,
			Payload:   map[string]any{"event": "patrol_triggered", "patrolled": patrolled, "jobIds": createdIDs},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "patrolled": patrolled, "jobIds": createdIDs})
}

func (s *Server) handleAgentAcquire(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已拦截自动化资源获取写入"})
		return
	}
	var body map[string]any
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	if body == nil {
		body = map[string]any{}
	}
	acctID := s.effectiveAccountID(r)
	driveID := firstStrField(body, "driveId", "storageId")
	workID := firstStrField(body, "workId")
	title := firstStrField(body, "title", "query", "name")
	now := time.Now()
	pl, _ := json.Marshal(body)
	job := &engine.Job{
		ID:        newServerID("acq"),
		AccountID: acctID,
		DriveID:   driveID,
		WorkID:    workID,
		Kind:      "acquire",
		Status:    "queued",
		Priority:  10,
		Progress:  json.RawMessage(`{"percent":0,"label":"已加入资源获取队列"}`),
		Payload:   pl,
		StartedAt: now,
		UpdatedAt: now,
	}
	if err := s.persistJob(r.Context(), job); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "创建获取任务失败: " + err.Error()})
		return
	}
	if s.deps.SSE != nil {
		s.deps.SSE.Publish(syslog.Event{
			Type:      "job",
			AccountID: acctID,
			Payload:   map[string]any{"event": "acquire_queued", "jobId": job.ID, "title": title},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "action": "acquire", "jobId": job.ID, "job": job})
}

func (s *Server) handleActivityAction(nextStatus string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			RunID string `json:"runId"`
			ID    string `json:"id"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		id := strings.TrimSpace(body.RunID)
		if id == "" {
			id = strings.TrimSpace(body.ID)
		}
		acctID := s.effectiveAccountID(r)
		if id != "" {
			if j, ok := s.deps.Store.GetJob(id); ok && (j.AccountID == acctID || acctID == "") {
				now := time.Now()
				j.Status = nextStatus
				j.UpdatedAt = now
				if nextStatus == "cancelled" {
					j.FinishedAt = &now
				} else if nextStatus == "queued" {
					j.FinishedAt = nil
				}
				_ = s.persistJob(r.Context(), j)
				if s.deps.SSE != nil {
					s.deps.SSE.Publish(syslog.Event{
						Type:      "job",
						AccountID: acctID,
						Payload:   map[string]any{"event": "job_" + nextStatus, "jobId": j.ID, "status": nextStatus},
					})
				}
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "status": nextStatus})
	}
}

// ============================================================================
// 设置脱敏读取、掩码保护写入、网盘与插件配置保存、注意项
// ============================================================================

func (s *Server) collectRedactedKeySet() map[string]struct{} {
	set := make(map[string]struct{})
	if s.deps.Registry != nil {
		snap := s.deps.Registry.Snapshot()
		for _, p := range snap.Plugins {
			for _, k := range p.RedactedKeys {
				set[strings.ToLower(strings.TrimSpace(k))] = struct{}{}
			}
			for _, f := range p.ConfigSchema {
				if f.Secret || strings.EqualFold(f.Type, "secret") {
					set[strings.ToLower(strings.TrimSpace(f.Key))] = struct{}{}
				}
			}
		}
		for _, d := range snap.Drives {
			for _, k := range d.RequiredCredentialKeys {
				set[strings.ToLower(strings.TrimSpace(k))] = struct{}{}
			}
			for _, f := range d.ConfigSchema {
				if f.Secret || strings.EqualFold(f.Type, "secret") {
					set[strings.ToLower(strings.TrimSpace(f.Key))] = struct{}{}
				}
			}
		}
	}
	return set
}

func isSensitiveSettingKey(key string, explicit map[string]struct{}) bool {
	low := strings.ToLower(strings.TrimSpace(key))
	if low == "" {
		return false
	}
	if _, ok := explicit[low]; ok {
		return true
	}
	// 精细敏感词匹配，避免裸 "key" 误脱敏 sortKey / groupKey 等非敏感字段。
	for _, kw := range []string{
		"cookie", "token", "secret", "password", "passwd",
		"apikey", "api_key", "encryptkey", "encrypt_key",
		"privatekey", "private_key", "accesskey", "access_key",
		"authkey", "auth_key", "signingkey", "signing_key",
	} {
		if strings.Contains(low, kw) {
			return true
		}
	}
	return false
}

func redactSettingsAny(v any, explicit map[string]struct{}) any {
	switch tv := v.(type) {
	case map[string]any:
		return redactSettingsMap(tv, explicit)
	case []any:
		out := make([]any, len(tv))
		for i, elem := range tv {
			out[i] = redactSettingsAny(elem, explicit)
		}
		return out
	default:
		return v
	}
}

func redactSettingsMap(in map[string]any, explicit map[string]struct{}) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		switch tv := v.(type) {
		case string:
			if isSensitiveSettingKey(k, explicit) && strings.TrimSpace(tv) != "" {
				out[k] = auth.MaskSecret(tv)
			} else {
				out[k] = tv
			}
		case map[string]any:
			out[k] = redactSettingsMap(tv, explicit)
		case []any:
			out[k] = redactSettingsAny(tv, explicit)
		default:
			out[k] = v
		}
	}
	return out
}

func mergeSliceWithMaskGuard(dst, src []any) []any {
	out := make([]any, len(src))
	for i, sv := range src {
		var dv any
		if i < len(dst) {
			dv = dst[i]
		}
		switch tv := sv.(type) {
		case string:
			if auth.IsMaskedPlaceholder(tv) && dv != nil {
				out[i] = dv
			} else {
				out[i] = tv
			}
		case map[string]any:
			curSub, _ := dv.(map[string]any)
			cp := make(map[string]any, len(curSub))
			for mk, mv := range curSub {
				cp[mk] = mv
			}
			mergeSettingsWithMaskGuard(cp, tv)
			out[i] = cp
		case []any:
			curSlice, _ := dv.([]any)
			out[i] = mergeSliceWithMaskGuard(curSlice, tv)
		default:
			out[i] = sv
		}
	}
	return out
}

func mergeSettingsWithMaskGuard(dst, src map[string]any) {
	for k, v := range src {
		switch tv := v.(type) {
		case string:
			if auth.IsMaskedPlaceholder(tv) {
				continue
			}
			dst[k] = tv
		case map[string]any:
			curSub, _ := dst[k].(map[string]any)
			if curSub == nil {
				curSub = make(map[string]any)
			}
			mergeSettingsWithMaskGuard(curSub, tv)
			dst[k] = curSub
		case []any:
			curSlice, _ := dst[k].([]any)
			dst[k] = mergeSliceWithMaskGuard(curSlice, tv)
		default:
			dst[k] = v
		}
	}
}

func (s *Server) handleAccountSettingsGet(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	merged := map[string]any{}
	if acc, ok := s.deps.Store.GetAccount(acctID); ok && len(acc.Settings) > 0 {
		_ = json.Unmarshal(acc.Settings, &merged)
	}
	if kv, ok := s.deps.Store.KVGet("account_setting", acctID, "strm_local_root_dir"); ok {
		if custom := parseSessionSecretJSON(kv.Val); custom != "" {
			merged["strm_local_root_dir"] = custom
		}
	} else if kv, ok := s.deps.Store.KVGet("app_setting", "", "strm_local_root_dir"); ok {
		if custom := parseSessionSecretJSON(kv.Val); custom != "" {
			merged["strm_local_root_dir"] = custom
		}
	}
	if _, has := merged["strm_local_root_dir"]; !has && s.deps.Config.StrmRootDir != "" {
		merged["strm_local_root_dir"] = s.deps.Config.StrmRootDir
	}
	for _, sk := range []string{"setup_strm_root", "setup_openlist", "setup_mappings", "setup_strm_rules", "setup_media_server", "setup_core_services"} {
		if kv, ok := s.deps.Store.KVGet("account_setting", acctID, sk); ok && len(kv.Val) > 0 {
			var v any
			if json.Unmarshal(kv.Val, &v) == nil {
				merged[sk] = v
			}
		}
	}

	explicit := s.collectRedactedKeySet()
	safeValues := redactSettingsMap(merged, explicit)

	// 附带已绑定网盘概览（严禁返回 credentialsEnc 或任何明文凭证）
	drvs := s.listAccountDrives(r.Context(), acctID)
	driveSummaries := make([]map[string]any, 0, len(drvs))
	for _, d := range drvs {
		bound := strings.TrimSpace(d.CredentialsEnc) != ""
		driveSummaries = append(driveSummaries, map[string]any{
			"id":            d.ID,
			"provider":      d.Provider,
			"providerUid":   d.ProviderUID,
			"uid":           d.ProviderUID,
			"label":         d.Label,
			"status":        d.Status,
			"frozenReason":  d.FrozenReason,
			"rootCid":       d.RootCID,
			"configured":    bound,
			"bound":         bound,
			"hasCredential": bound,
			"spaceTotal":    d.SpaceTotal,
			"spaceUsed":     d.SpaceUsed,
			"spaceProbedAt": d.SpaceProbedAt,
			"updatedAt":     d.UpdatedAt,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"values": safeValues,
		"drives": driveSummaries,
	})
}

func (s *Server) handleAccountSettingsSave(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	var raw map[string]any
	if err := json.NewDecoder(r.Body).Decode(&raw); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求无效"})
		return
	}
	values := raw
	if inner, ok := raw["values"].(map[string]any); ok {
		values = inner
	}
	acc, ok := s.deps.Store.GetAccount(acctID)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未找到当前账号"})
		return
	}
	cur := map[string]any{}
	if len(acc.Settings) > 0 {
		_ = json.Unmarshal(acc.Settings, &cur)
	}
	mergeSettingsWithMaskGuard(cur, values)
	encoded, err := json.Marshal(cur)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "序列化设置失败"})
		return
	}
	acc.Settings = encoded
	if err := s.persistAccountSettings(r.Context(), acc); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "保存账号设置落库失败: " + err.Error()})
		return
	}
	s.syncAccountMessagingConfig(acctID, cur)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleSettingsDriveSave(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "当前处于演练模式，已拦截网盘凭证保存"})
		return
	}
	provider := strings.TrimSpace(chi.URLParam(r, "provider"))
	if provider == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少网盘 provider 参数"})
		return
	}
	var drv drives.Driver
	if s.deps.Drives != nil {
		d, ok := s.deps.Drives.Get(provider)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "未注册的网盘类型: " + provider})
			return
		}
		drv = d
	}
	var body map[string]any
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效"})
		return
	}
	acctID := s.effectiveAccountID(r)
	label := firstStrField(body, "label", "name")
	rootCID := firstStrField(body, "rootCid", "root_cid")
	explicitUID := firstStrField(body, "uid", "providerUid")

	// 提取用户提交的明文凭证（屏蔽前端回显的脱敏掩码占位符）
	rawCred := ""
	for _, key := range []string{"credential", "credentials", "cookie", "token", "accessToken", "access_token"} {
		if sv, ok := body[key].(string); ok {
			sv = strings.TrimSpace(sv)
			if sv != "" && !auth.IsMaskedPlaceholder(sv) {
				rawCred = sv
				break
			}
		}
	}
	// 多字段凭证回退打包为 JSON
	if rawCred == "" {
		credMap := map[string]any{}
		for k, v := range body {
			if k == "label" || k == "name" || k == "rootCid" || k == "root_cid" || k == "uid" || k == "providerUid" {
				continue
			}
			if sv, ok := v.(string); ok {
				sv = strings.TrimSpace(sv)
				if sv == "" || auth.IsMaskedPlaceholder(sv) {
					continue
				}
				credMap[k] = sv
			}
		}
		if len(credMap) > 0 {
			b, _ := json.Marshal(credMap)
			rawCred = string(b)
		}
	}

	if rawCred == "" {
		// 仅更新已有网盘的非敏感信息，不覆盖原有密文
		for _, existing := range s.listAccountDrives(r.Context(), acctID) {
			if existing.Provider == provider {
				if label != "" {
					existing.Label = label
				}
				if rootCID != "" {
					existing.RootCID = rootCID
				}
				if err := s.persistDrive(r.Context(), existing); err != nil {
					writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "更新网盘配置失败: " + err.Error()})
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{"ok": true, "driveId": existing.ID, "preservedCredential": true})
				return
			}
		}
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请填写有效的网盘访问凭证"})
		return
	}

	bound, err := s.bindDriveCredential(r.Context(), acctID, provider, drv, rawCred, explicitUID, label, rootCID)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "保存网盘凭证失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"driveId":  bound.ID,
		"provider": bound.Provider,
		"uid":      bound.ProviderUID,
		"label":    bound.Label,
	})
}

func (s *Server) handleSettingsPluginSave(w http.ResponseWriter, r *http.Request) {
	pluginID := strings.TrimSpace(chi.URLParam(r, "id"))
	if pluginID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少插件 ID"})
		return
	}
	var raw map[string]any
	if err := json.NewDecoder(r.Body).Decode(&raw); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效"})
		return
	}
	values := raw
	if inner, ok := raw["values"].(map[string]any); ok {
		values = inner
	}
	acctID := s.effectiveAccountID(r)
	acc, ok := s.deps.Store.GetAccount(acctID)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未找到当前账号"})
		return
	}
	cur := map[string]any{}
	if len(acc.Settings) > 0 {
		_ = json.Unmarshal(acc.Settings, &cur)
	}
	// 同时保存命名空间槽位与顶层扁平键，确保所有模块与脱敏回显一致读取
	mergeSettingsWithMaskGuard(cur, values)
	pluginBucket, _ := cur["plugin:"+pluginID].(map[string]any)
	if pluginBucket == nil {
		pluginBucket = make(map[string]any)
	}
	mergeSettingsWithMaskGuard(pluginBucket, values)
	cur["plugin:"+pluginID] = pluginBucket

	encoded, err := json.Marshal(cur)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "序列化插件配置失败"})
		return
	}
	acc.Settings = encoded
	if err := s.persistAccountSettings(r.Context(), acc); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "保存插件配置失败: " + err.Error()})
		return
	}
	if pluginID == "messaging_bots" {
		s.syncAccountMessagingConfig(acctID, cur)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "pluginId": pluginID})
}

func (s *Server) resolveStrmRootState(acctID string) map[string]any {
	configured := ""
	source := ""
	if kv, ok := s.deps.Store.KVGet("account_setting", acctID, "strm_local_root_dir"); ok {
		if custom := parseSessionSecretJSON(kv.Val); custom != "" {
			configured = custom
			source = "setting"
		}
	}
	if configured == "" {
		if kv, ok := s.deps.Store.KVGet("app_setting", "", "strm_local_root_dir"); ok {
			if custom := parseSessionSecretJSON(kv.Val); custom != "" {
				configured = custom
				source = "setting"
			}
		}
	}
	effective := configured
	if effective == "" {
		effective = strings.TrimSpace(s.deps.Config.StrmRootDir)
		if strings.TrimSpace(os.Getenv("MEDIA_TRACK_STRM_ROOT")) != "" || strings.TrimSpace(os.Getenv("STRM_ROOT_DIR")) != "" {
			source = "env"
		} else {
			source = "default"
		}
	}
	sentinelHealthy := false
	sentinelMessage := "尚未配置本地 STRM 根目录。"
	if effective != "" {
		if st, err := os.Stat(effective); err == nil && st.IsDir() {
			sentinelHealthy = true
			sentinelMessage = "目录已存在并可正常访问，STRM 写入与巡检就绪。"
		} else if err != nil && os.IsNotExist(err) {
			sentinelMessage = "当前容器内尚未看到该目录，请确认 docker-compose 挂载路径或点击保存后自动创建。"
		} else if err != nil {
			sentinelMessage = "检查目录状态失败：" + err.Error()
		} else {
			sentinelMessage = "该路径存在但不是文件夹，请更换为有效的目录路径。"
		}
	}
	return map[string]any{
		"ok":                 true,
		"strmRootDir":        effective,
		"strmRoot":           effective,
		"configuredRoot":     configured,
		"strmRootSource":     source,
		"envDefaultStrmRoot": s.deps.Config.StrmRootDir,
		"sentinelHealthy":    sentinelHealthy,
		"sentinelMessage":    sentinelMessage,
		"canEdit":            true,
	}
}

func isSafeAbsoluteStrmRoot(raw string) bool {
	if raw == "" {
		return true
	}
	if strings.ContainsRune(raw, 0) {
		return false
	}
	for _, seg := range strings.FieldsFunc(raw, func(r rune) bool { return r == '/' || r == '\\' }) {
		if seg == ".." {
			return false
		}
	}
	if strings.HasPrefix(raw, "/") {
		return true
	}
	// 兼容 Windows 盘符绝对路径（如 D:\media）
	if len(raw) >= 3 && ((raw[0] >= 'a' && raw[0] <= 'z') || (raw[0] >= 'A' && raw[0] <= 'Z')) && raw[1] == ':' && (raw[2] == '\\' || raw[2] == '/') {
		return true
	}
	return false
}

func (s *Server) handleStrmRootGet(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	writeJSON(w, http.StatusOK, s.resolveStrmRootState(acctID))
}

func (s *Server) handleStrmRootSave(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	var body struct {
		StrmRootDir string `json:"strmRootDir"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求无效"})
		return
	}
	root := strings.TrimSpace(body.StrmRootDir)
	if !isSafeAbsoluteStrmRoot(root) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "STRM 根目录必须是安全的绝对路径（例如 /media），且不能包含 .."})
		return
	}
	if err := s.persistKV(r.Context(), "account_setting", acctID, "strm_local_root_dir", root, nil); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "保存 STRM 根目录失败: " + err.Error()})
		return
	}
	_ = s.persistKV(r.Context(), "app_setting", "", "strm_local_root_dir", map[string]string{"value": root}, nil)
	if kv, ok := s.deps.Store.KVGet("strm_settings", acctID, "default"); ok && len(kv.Val) > 0 {
		doc := s.loadStrmSettingsDoc(acctID)
		if root != "" {
			doc.StrmRootDir = root
		} else {
			doc.StrmRootDir = s.deps.Config.StrmRootDir
		}
		_ = s.persistKV(r.Context(), "strm_settings", acctID, "default", doc, nil)
	}
	writeJSON(w, http.StatusOK, s.resolveStrmRootState(acctID))
}

func (s *Server) handleSettingsAttention(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	dismissed := make(map[string]bool)
	if kv, ok := s.deps.Store.KVGet("attention_dismissed", acctID, "ids"); ok && len(kv.Val) > 0 {
		var list []string
		if json.Unmarshal(kv.Val, &list) == nil {
			for _, id := range list {
				dismissed[id] = true
			}
		}
	}
	items := make([]map[string]any, 0)
	addItem := func(id, level, title, msg string) {
		if dismissed[id] {
			return
		}
		items = append(items, map[string]any{
			"id":      id,
			"level":   level,
			"title":   title,
			"message": msg,
		})
	}
	drvs := s.listAccountDrives(r.Context(), acctID)
	if len(drvs) == 0 {
		addItem("no_drive_bound", "warn", "尚未绑定网盘", "请先在「设置 → 网盘连接」扫码或填写凭证绑定至少一个网盘。")
	}
	for _, d := range drvs {
		if d.Status == "frozen" {
			reason := d.FrozenReason
			if reason == "" {
				reason = "凭证已失效或触发风控，请重新扫码绑定"
			}
			addItem("drive_frozen:"+d.ID, "error", fmt.Sprintf("网盘「%s」已冻结", d.Label), reason)
		}
	}
	for _, ev := range s.deps.Store.ListRecentEvents(acctID, "", 100) {
		if !ev.Read && (ev.Level == "warn" || ev.Level == "error") {
			addItem("event:"+ev.ID, ev.Level, ev.Title, ev.Message)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "count": len(items)})
}

func (s *Server) handleSettingsAttentionDismiss(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	var body struct {
		ID  string   `json:"id"`
		IDs []string `json:"ids"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	set := make(map[string]struct{})
	if kv, ok := s.deps.Store.KVGet("attention_dismissed", acctID, "ids"); ok && len(kv.Val) > 0 {
		var old []string
		if json.Unmarshal(kv.Val, &old) == nil {
			for _, id := range old {
				if t := strings.TrimSpace(id); t != "" {
					set[t] = struct{}{}
				}
			}
		}
	}
	if t := strings.TrimSpace(body.ID); t != "" {
		set[t] = struct{}{}
	}
	for _, id := range body.IDs {
		if t := strings.TrimSpace(id); t != "" {
			set[t] = struct{}{}
		}
	}
	merged := make([]string, 0, len(set))
	for id := range set {
		merged = append(merged, id)
	}
	sort.Strings(merged)
	if err := s.persistKV(r.Context(), "attention_dismissed", acctID, "ids", merged, nil); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "保存忽略列表失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "dismissed": merged})
}

// ============================================================================
// Emby Webhook 真验签与三层安全删片联动
// ============================================================================

func (s *Server) listAccountsDeterministic() []*engine.Account {
	accs := s.deps.Store.ListAccounts()
	sort.Slice(accs, func(i, j int) bool {
		if accs[i].IsOwner != accs[j].IsOwner {
			return accs[i].IsOwner
		}
		return accs[i].ID < accs[j].ID
	})
	return accs
}

func (s *Server) resolveWebhookExpectedSecret(r *http.Request) (accountID string, secret string) {
	// 1. 按确定顺序（站主优先、ID 升序）检索最新网页配置中的 Webhook 密钥
	for _, acc := range s.listAccountsDeterministic() {
		if kv, ok := s.deps.Store.KVGet("strm_settings", acc.ID, "default"); ok && len(kv.Val) > 0 {
			var cfg map[string]any
			if json.Unmarshal(kv.Val, &cfg) == nil {
				if sec := firstStrField(cfg, "webhookSecret", "strm_webhook_secret"); sec != "" {
					return acc.ID, s.decryptStoredSecret(r.Context(), sec)
				}
				if enc := firstStrField(cfg, "embyWebhookSecretEncrypted"); enc != "" {
					if dec := s.decryptStoredSecret(r.Context(), enc); dec != "" {
						return acc.ID, dec
					}
				}
			}
		}
		if len(acc.Settings) > 0 {
			var m map[string]any
			if json.Unmarshal(acc.Settings, &m) == nil {
				if sec := firstStrField(m, "strm_webhook_secret", "webhookSecret"); sec != "" {
					return acc.ID, sec
				}
			}
		}
	}
	// 2. 检索全局环境变量或 WorkerSecret
	if envSec := strings.TrimSpace(os.Getenv("STRM_WEBHOOK_SECRET")); envSec != "" {
		return s.effectiveAccountID(r), envSec
	}
	if ws := strings.TrimSpace(s.deps.Config.WorkerSecret); ws != "" {
		return s.effectiveAccountID(r), ws
	}
	return "", ""
}

func (s *Server) handleStrmEmbyWebhook(w http.ResponseWriter, r *http.Request) {
	acctID, expected := s.resolveWebhookExpectedSecret(r)
	if expected == "" {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "未配置 Emby Webhook 密钥，已按 Fail-Closed 拒绝接入"})
		return
	}
	provided := strm.ExtractWebhookSecret(r)
	if provided == "" || len(provided) != len(expected) || subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) != 1 {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "Emby Webhook 密钥校验失败"})
		return
	}

	settings := s.loadStrmSettings(acctID)
	settings.WebhookSecret = expected
	mappings := s.loadStrmMappings(acctID)

	status, decision, err := s.deps.StrmEngine.HandleEmbyWebhook(r.Context(), settings, mappings, r)
	if err != nil {
		if status == 0 {
			status = http.StatusBadRequest
		}
		writeJSON(w, status, map[string]any{"error": err.Error(), "decision": decision})
		return
	}

	// 记录 Webhook 删片同步事件并广播 SSE
	now := time.Now()
	delEvents := s.loadStrmDeleteEvents(acctID)
	delEv := map[string]any{
		"id":           newServerID("del"),
		"action":       string(decision.Action),
		"trippedLayer": decision.TrippedLayer,
		"reason":       decision.Reason,
		"status":       "recorded",
		"createdAt":    now.UTC().Format(time.RFC3339),
	}
	delEvents = append([]map[string]any{delEv}, delEvents...)
	if len(delEvents) > 200 {
		delEvents = delEvents[:200]
	}
	_ = s.persistKV(r.Context(), "strm_delete_events", acctID, "list", delEvents, nil)

	pl, _ := json.Marshal(delEv)
	_ = s.persistEvent(r.Context(), &engine.Event{
		ID:        newServerID("evt"),
		AccountID: acctID,
		Category:  "strm",
		Kind:      "emby_webhook",
		Level:     "info",
		Title:     "收到 Emby Webhook 同步事件",
		Message:   fmt.Sprintf("安全闸门裁决：%s", decision.Action),
		Payload:   pl,
		CreatedAt: now,
	})
	if s.deps.SSE != nil {
		s.deps.SSE.Publish(syslog.Event{
			Type:      "library",
			AccountID: acctID,
			Payload:   map[string]any{"event": "emby_webhook", "decision": decision},
		})
	}
	writeJSON(w, status, map[string]any{"ok": true, "decision": decision})
}

// ============================================================================
// AI 助手真接线（SSE 流式 + 普通 JSON + 会话聚合 + 永久软归档）
// ============================================================================

func (s *Server) handleAssistantChat(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用 AI 外呼请求"})
		return
	}
	if s.deps.Assistant == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "AI 助手服务未初始化"})
		return
	}
	var body struct {
		Mode           string `json:"mode"`
		Message        string `json:"message"`
		UserMessage    string `json:"userMessage"`
		ConversationID string `json:"conversationId"`
		DriveID        string `json:"driveId"`
		Stream         bool   `json:"stream"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效"})
		return
	}
	userMsg := strings.TrimSpace(body.Message)
	if userMsg == "" {
		userMsg = strings.TrimSpace(body.UserMessage)
	}
	if userMsg == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "消息内容不能为空"})
		return
	}
	sess, _ := s.currentSession(r)
	acctID := s.effectiveAccountID(r)
	wantStream := body.Stream || strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/event-stream")

	req := assistant.ChatRequest{
		AccountID:      acctID,
		DriveID:        strings.TrimSpace(body.DriveID),
		Username:       sess.Username,
		IsOwner:        sess.Role == "owner",
		Channel:        "web",
		ConversationID: strings.TrimSpace(body.ConversationID),
		Mode:           body.Mode,
		UserMessage:    userMsg,
	}
	if acc, ok := s.deps.Store.GetAccount(acctID); ok && len(acc.Settings) > 0 {
		var m map[string]any
		if json.Unmarshal(acc.Settings, &m) == nil {
			baseURL := firstStrField(m, "llm_base_url")
			modelID := firstStrField(m, "llm_model_id")
			apiKey := firstStrField(m, "llm_api_key")
			if baseURL != "" {
				if modelID == "" {
					modelID = s.deps.Config.AgentModelID
				}
				if apiKey == "" {
					apiKey = s.deps.Config.AgentModelAPIKey
				}
				req.LLMOverride = &assistant.LLMConfig{
					BaseURL: baseURL,
					ModelID: modelID,
					APIKey:  apiKey,
				}
			}
		}
	}

	if wantStream {
		flusher, ok := w.(http.Flusher)
		if !ok {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "当前连接不支持流式 SSE 输出"})
			return
		}
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache, no-transform")
		w.Header().Set("Connection", "keep-alive")
		w.Header().Set("X-Accel-Buffering", "no")

		writeSSE := func(payload map[string]any) {
			raw, err := json.Marshal(payload)
			if err != nil {
				return
			}
			_, _ = fmt.Fprintf(w, "data: %s\n\n", raw)
			flusher.Flush()
		}
		req.OnDelta = func(delta string) {
			if delta != "" {
				writeSSE(map[string]any{"type": "delta", "delta": delta})
			}
		}
		res, err := s.deps.Assistant.Chat(r.Context(), req)
		if err != nil {
			writeSSE(map[string]any{"type": "error", "error": err.Error()})
			return
		}
		if len(res.ToolCallsExecuted) > 0 {
			writeSSE(map[string]any{"type": "tool", "toolCalls": res.ToolCallsExecuted})
		}
		writeSSE(map[string]any{
			"type":           "done",
			"reply":          res.Reply,
			"conversationId": res.ConversationID,
			"mode":           res.Mode,
			"steps":          res.Steps,
			"model":          res.Model,
		})
		return
	}

	res, err := s.deps.Assistant.Chat(r.Context(), req)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                true,
		"reply":             res.Reply,
		"content":           res.Reply,
		"conversationId":    res.ConversationID,
		"mode":              res.Mode,
		"steps":             res.Steps,
		"toolCallsExecuted": res.ToolCallsExecuted,
		"model":             res.Model,
	})
}

func (s *Server) handleAssistantSessions(w http.ResponseWriter, r *http.Request) {
	if s.deps.Assistant == nil {
		writeJSON(w, http.StatusOK, map[string]any{"sessions": []any{}, "messages": []any{}, "memoryCount": 0})
		return
	}
	acctID := s.effectiveAccountID(r)
	q := r.URL.Query()
	rawMsgs := s.deps.Assistant.ListMessages(acctID, q.Get("channel"), q.Get("conversationId"), false, 200)
	msgs := make([]*engine.Message, 0, len(rawMsgs))
	filterCh := strings.TrimSpace(q.Get("channel"))
	for _, m := range rawMsgs {
		if filterCh == "" && m.Channel != "web" && m.Channel != "ai_chat" {
			continue
		}
		msgs = append(msgs, m)
	}
	type convAgg struct {
		ConversationID string            `json:"conversationId"`
		Channel        string            `json:"channel"`
		MessageCount   int               `json:"messageCount"`
		LastMessage    string            `json:"lastMessage"`
		UpdatedAt      time.Time         `json:"updatedAt"`
		Messages       []*engine.Message `json:"messages"`
	}
	byConv := make(map[string]*convAgg)
	for _, m := range msgs {
		c, ok := byConv[m.ConversationID]
		if !ok {
			c = &convAgg{
				ConversationID: m.ConversationID,
				Channel:        m.Channel,
			}
			byConv[m.ConversationID] = c
		}
		c.Messages = append(c.Messages, m)
		c.MessageCount++
		c.LastMessage = m.Content
		if m.UpdatedAt.After(c.UpdatedAt) {
			c.UpdatedAt = m.UpdatedAt
		}
	}
	sessions := make([]*convAgg, 0, len(byConv))
	for _, c := range byConv {
		sessions = append(sessions, c)
	}
	sort.Slice(sessions, func(i, j int) bool {
		return sessions[i].UpdatedAt.After(sessions[j].UpdatedAt)
	})

	llmConfigured := strings.TrimSpace(s.deps.Config.AgentModelBaseURL) != ""
	llmModel := strings.TrimSpace(s.deps.Config.AgentModelID)
	if acc, ok := s.deps.Store.GetAccount(acctID); ok && len(acc.Settings) > 0 {
		var m map[string]any
		if json.Unmarshal(acc.Settings, &m) == nil {
			if u := firstStrField(m, "llm_base_url"); u != "" {
				llmConfigured = true
			}
			if mid := firstStrField(m, "llm_model_id"); mid != "" {
				llmModel = mid
			}
		}
	}
	allMems := s.deps.Assistant.ListMemories(acctID, "")
	recentMems := make([]map[string]any, 0, min(8, len(allMems)))
	for i := 0; i < len(allMems) && i < 8; i++ {
		val := allMems[i].Value
		runes := []rune(val)
		if len(runes) > 120 {
			val = string(runes[:120]) + "…"
		}
		recentMems = append(recentMems, map[string]any{
			"key":       allMems[i].Key,
			"value":     val,
			"tags":      allMems[i].Tags,
			"updatedAt": allMems[i].UpdatedAt,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"sessions":       sessions,
		"messages":       msgs,
		"memoryCount":    s.deps.Assistant.CountMemories(acctID),
		"recentMemories": recentMems,
		"llmConfigured":  llmConfigured,
		"llmModel":       llmModel,
	})
}

func (s *Server) handleAssistantArchiveGet(w http.ResponseWriter, r *http.Request) {
	if s.deps.Assistant == nil {
		writeJSON(w, http.StatusOK, map[string]any{"items": []any{}, "total": 0})
		return
	}
	acctID := s.effectiveAccountID(r)
	q := r.URL.Query()
	items := s.deps.Assistant.ListArchive(acctID, q.Get("channel"), q.Get("q"), 100)
	if items == nil {
		items = []assistant.ArchivedMessage{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
}

func (s *Server) handleAssistantArchivePost(w http.ResponseWriter, r *http.Request) {
	if s.deps.Assistant == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "AI 助手服务未初始化"})
		return
	}
	acctID := s.effectiveAccountID(r)
	var body struct {
		ConversationID string `json:"conversationId"`
		Channel        string `json:"channel"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	convID := strings.TrimSpace(body.ConversationID)
	ch := strings.TrimSpace(body.Channel)
	if convID == "" {
		// 若未指定会话 ID，自动软归档该账号全部未归档会话
		msgs := s.deps.Assistant.ListMessages(acctID, ch, "", false, 500)
		seen := make(map[string]struct{})
		total := 0
		for _, m := range msgs {
			if _, ok := seen[m.ConversationID]; ok {
				continue
			}
			seen[m.ConversationID] = struct{}{}
			if n, err := s.deps.Assistant.ArchiveSession(acctID, ch, m.ConversationID); err == nil {
				total += n
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "archivedCount": total})
		return
	}
	cnt, err := s.deps.Assistant.ArchiveSession(acctID, ch, convID)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "conversationId": convID, "archivedCount": cnt})
}

// ============================================================================
// 三平台消息机器人（飞书 Webhook 验签 + 运行状态查询）
// ============================================================================

// ParseMessagingAccountConfig 同时兼容新版对象与老库 messaging_connections 数组格式。
func ParseMessagingAccountConfig(accountID string, raw any) (messaging.AccountConfig, bool) {
	if raw == nil {
		return messaging.AccountConfig{}, false
	}
	var data []byte
	switch tv := raw.(type) {
	case string:
		data = []byte(strings.TrimSpace(tv))
	default:
		data, _ = json.Marshal(tv)
	}
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		return messaging.AccountConfig{}, false
	}

	// 老库数组格式：[{id, botId, enabled, platform, senderId, defaultStorageId, credentials: {...}}]
	if strings.HasPrefix(trimmed, "[") {
		var arr []struct {
			Enabled          bool           `json:"enabled"`
			Platform         string         `json:"platform"`
			SenderID         string         `json:"senderId"`
			DefaultStorageID string         `json:"defaultStorageId"`
			Credentials      map[string]any `json:"credentials"`
		}
		if json.Unmarshal(data, &arr) != nil || len(arr) == 0 {
			return messaging.AccountConfig{}, false
		}
		cfg := messaging.AccountConfig{AccountID: accountID}
		for _, item := range arr {
			if item.Enabled {
				cfg.Enabled = true
			}
			if cfg.DefaultMagnetDrive == "" && strings.TrimSpace(item.DefaultStorageID) != "" {
				cfg.DefaultMagnetDrive = strings.TrimSpace(item.DefaultStorageID)
			}
			creds := item.Credentials
			switch strings.ToLower(strings.TrimSpace(item.Platform)) {
			case messaging.PlatformWeixin, "wechat", "ilink":
				cfg.Weixin = messaging.WeixinBinding{
					Enabled:  item.Enabled,
					SenderID: strings.TrimSpace(item.SenderID),
					BotToken: firstStrField(creds, "token", "botToken"),
					BaseURL:  firstStrField(creds, "baseUrl", "base_url"),
				}
			case messaging.PlatformFeishu, "lark":
				cfg.Feishu = messaging.FeishuBinding{
					Enabled:           item.Enabled,
					SenderID:          strings.TrimSpace(item.SenderID),
					AppID:             firstStrField(creds, "appId", "app_id"),
					AppSecret:         firstStrField(creds, "appSecret", "app_secret"),
					VerificationToken: firstStrField(creds, "verificationToken", "verification_token"),
					EncryptKey:        firstStrField(creds, "encryptKey", "encrypt_key"),
				}
			case messaging.PlatformTelegram, "tg":
				cfg.Telegram = messaging.TelegramBinding{
					Enabled:  item.Enabled,
					SenderID: strings.TrimSpace(item.SenderID),
					BotToken: firstStrField(creds, "token", "botToken", "bot_token"),
				}
			}
		}
		return cfg, true
	}

	var cfg messaging.AccountConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		return messaging.AccountConfig{}, false
	}
	cfg.AccountID = accountID
	return cfg, true
}

func (s *Server) syncAccountMessagingConfig(accountID string, settings map[string]any) {
	if s.deps.MessagingRouter == nil || settings == nil {
		return
	}
	if cfg, ok := ParseMessagingAccountConfig(accountID, settings["messaging_connections"]); ok {
		s.deps.MessagingRouter.RegisterAccount(cfg)
	}
}

func (s *Server) resolveFeishuAdapterForWebhook(r *http.Request) (accountID string, adapter *messaging.FeishuAdapter) {
	// 1. 优先读取网页端最新热配置（站主优先、ID 升序），确保轮换密钥后立即生效
	if s.deps.MessagingRouter != nil {
		for _, acc := range s.listAccountsDeterministic() {
			if cfg, ok := s.deps.MessagingRouter.GetAccount(acc.ID); ok && cfg.Feishu.Enabled {
				if strings.TrimSpace(cfg.Feishu.EncryptKey) != "" || strings.TrimSpace(cfg.Feishu.VerificationToken) != "" {
					return acc.ID, &messaging.FeishuAdapter{
						AppID:             cfg.Feishu.AppID,
						AppSecret:         cfg.Feishu.AppSecret,
						VerificationToken: cfg.Feishu.VerificationToken,
						EncryptKey:        cfg.Feishu.EncryptKey,
						HTTPClient:        s.deps.HTTPClient,
						RehearsalMode:     s.deps.Config.RehearsalMode,
					}
				}
			}
		}
	}
	// 2. 回退启动期注入的静态适配器
	if s.deps.FeishuAdapter != nil && (strings.TrimSpace(s.deps.FeishuAdapter.EncryptKey) != "" || strings.TrimSpace(s.deps.FeishuAdapter.VerificationToken) != "") {
		return s.effectiveAccountID(r), s.deps.FeishuAdapter
	}
	return "", nil
}

func (s *Server) handleFeishuWebhook(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "读取飞书回调请求体失败"})
		return
	}
	acctID, adapter := s.resolveFeishuAdapterForWebhook(r)
	if adapter == nil {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "飞书机器人尚未配置验签密钥，已拒绝回调"})
		return
	}

	var envelope struct {
		Type      string `json:"type"`
		Token     string `json:"token"`
		Challenge string `json:"challenge"`
		Header    struct {
			EventType string `json:"event_type"`
			Token     string `json:"token"`
		} `json:"header"`
		Event struct {
			Sender struct {
				SenderID struct {
					OpenID string `json:"open_id"`
					UserID string `json:"user_id"`
				} `json:"sender_id"`
			} `json:"sender"`
			Message struct {
				MessageID string `json:"message_id"`
				ChatID    string `json:"chat_id"`
				ChatType  string `json:"chat_type"`
				Content   string `json:"content"`
			} `json:"message"`
		} `json:"event"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "飞书事件 JSON 格式无效"})
		return
	}

	// 优先执行 SHA256 事件签名校验；未配 EncryptKey 时校验 VerificationToken
	if strings.TrimSpace(adapter.EncryptKey) != "" {
		ts := r.Header.Get("X-Lark-Request-Timestamp")
		nonce := r.Header.Get("X-Lark-Request-Nonce")
		sig := r.Header.Get("X-Lark-Signature")
		if !adapter.VerifyEventSignature(ts, nonce, body, sig) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "飞书事件签名校验失败"})
			return
		}
	} else {
		tok := envelope.Header.Token
		if tok == "" {
			tok = envelope.Token
		}
		if !adapter.VerifyEventToken(tok) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "飞书 Verification Token 校验失败"})
			return
		}
	}

	if envelope.Type == "url_verification" && envelope.Challenge != "" {
		writeJSON(w, http.StatusOK, map[string]any{"challenge": envelope.Challenge})
		return
	}

	if s.deps.MessagingRouter == nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "silent": true, "reason": "消息路由器未挂载"})
		return
	}

	text := strings.TrimSpace(envelope.Event.Message.Content)
	if strings.HasPrefix(text, "{") {
		var contentObj struct {
			Text string `json:"text"`
		}
		if json.Unmarshal([]byte(text), &contentObj) == nil && contentObj.Text != "" {
			text = contentObj.Text
		}
	}
	senderID := strings.TrimSpace(envelope.Event.Sender.SenderID.OpenID)
	if senderID == "" {
		senderID = strings.TrimSpace(envelope.Event.Sender.SenderID.UserID)
	}
	msgID := strings.TrimSpace(envelope.Event.Message.MessageID)
	if msgID != "" && s.isDuplicateFeishuMessage(msgID) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "duplicate": true})
		return
	}
	incoming := messaging.IncomingMessage{
		AccountID: acctID,
		Platform:  messaging.PlatformFeishu,
		ChatID:    strings.TrimSpace(envelope.Event.Message.ChatID),
		ChatType:  strings.TrimSpace(envelope.Event.Message.ChatType),
		SenderID:  senderID,
		MessageID: msgID,
		Text:      text,
	}
	reply, hErr := s.deps.MessagingRouter.HandleMessage(r.Context(), incoming)
	if !reply.Silent && reply.Text != "" && !s.deps.Config.RehearsalMode && adapter.AppID != "" && adapter.AppSecret != "" && senderID != "" {
		go func(ctx context.Context) {
			sendCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
			defer cancel()
			_ = adapter.SendCard(sendCtx, "open_id", senderID, "巡影助手回复", reply.Text, reply.Buttons)
		}(context.Background())
	}
	out := map[string]any{
		"ok":               hErr == nil,
		"silent":           reply.Silent,
		"reason":           reply.Reason,
		"reply":            reply.Text,
		"rehearsalBlocked": reply.RehearsalBlocked,
	}
	if hErr != nil {
		out["error"] = hErr.Error()
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleMessagingStatus(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	status := map[string]any{
		"routerMounted": s.deps.MessagingRouter != nil,
		"rehearsal":     s.deps.Config.RehearsalMode,
		"enabled":       false,
		"platforms": map[string]any{
			"weixin":   map[string]any{"enabled": false, "configured": false},
			"feishu":   map[string]any{"enabled": false, "configured": false},
			"telegram": map[string]any{"enabled": false, "configured": false},
		},
		"activeSessions": 0,
		"droppedCount":   0,
	}
	if s.deps.MessagingRouter != nil {
		status["activeSessions"] = s.deps.MessagingRouter.SessionCount()
		status["droppedCount"] = len(s.deps.MessagingRouter.DroppedRecords(acctID))
		if cfg, ok := s.deps.MessagingRouter.GetAccount(acctID); ok {
			status["enabled"] = cfg.Enabled
			status["defaultMagnetDrive"] = cfg.DefaultMagnetDrive
			status["landingDir"] = cfg.LandingDir
			status["platforms"] = map[string]any{
				"weixin": map[string]any{
					"enabled":    cfg.Weixin.Enabled,
					"configured": strings.TrimSpace(cfg.Weixin.BotToken) != "",
					"boundUser":  cfg.Weixin.SenderID != "",
				},
				"feishu": map[string]any{
					"enabled":    cfg.Feishu.Enabled,
					"configured": strings.TrimSpace(cfg.Feishu.AppID) != "" && strings.TrimSpace(cfg.Feishu.AppSecret) != "",
					"boundUser":  cfg.Feishu.SenderID != "",
				},
				"telegram": map[string]any{
					"enabled":    cfg.Telegram.Enabled,
					"configured": strings.TrimSpace(cfg.Telegram.BotToken) != "",
					"boundUser":  cfg.Telegram.SenderID != "",
				},
			}
		}
	}
	writeJSON(w, http.StatusOK, status)
}
