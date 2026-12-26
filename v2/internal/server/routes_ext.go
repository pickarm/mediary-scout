package server

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/pickarm/mediary-scout/v2/internal/engine"
	"github.com/pickarm/mediary-scout/v2/internal/extensions"
	"github.com/pickarm/mediary-scout/v2/internal/providers"
	"github.com/pickarm/mediary-scout/v2/internal/syslog"
)

func (s *Server) registerStage2Routes(r *chi.Mux) {
	// GHCR 更新检测与更新暂停闸门
	r.Get("/api/update/status", s.handleUpdateStatus)
	if s.deps.UpdateHold != nil {
		r.Get("/api/update/busy", s.deps.UpdateHold.HandleBusy)
		r.Post("/api/update/hold", s.deps.UpdateHold.HandleHold)
	}
	// 内置 TMDB 图片代理（免登录以便 <img> 直接加载，严格白名单防穿越）
	if s.deps.TMDBImages != nil {
		r.Get("/api/tmdb/image/{size}/{path}", s.deps.TMDBImages.ServeHTTP)
	}
}

func (s *Server) registerStage2AuthedRoutes(pr chi.Router) {
	pr.Get("/api/search", s.handleTMDBSearch)
	pr.Get("/api/trending", s.handleTMDBTrending)
	pr.Get("/api/show/{tmdbId}", s.handleShowDetail)
	pr.Post("/api/show/{tmdbId}/auto-acquire", s.handleShowAutoAcquire)
	pr.Post("/api/show/{tmdbId}/feedback", s.handleShowFeedback)
	pr.Get("/api/foreign-work/{id}", s.handleForeignWorkGet)
	pr.Post("/api/foreign-work/{id}/confirm", s.handleForeignWorkDecision("confirm"))
	pr.Post("/api/foreign-work/{id}/reject", s.handleForeignWorkDecision("reject"))
}

func (s *Server) handleUpdateStatus(w http.ResponseWriter, r *http.Request) {
	if s.deps.Updater == nil {
		writeJSON(w, http.StatusOK, map[string]any{"state": "disabled", "currentVersion": s.deps.Config.BuildVersion})
		return
	}
	force := r.URL.Query().Get("force") == "1" || r.URL.Query().Get("refresh") == "1"
	if force {
		if allowed, retry := s.deps.Updater.AcquireManualCheckSlot(); !allowed {
			writeJSON(w, http.StatusTooManyRequests, map[string]any{
				"error":        "检查过于频繁，请稍后再试",
				"retryAfterMs": retry.Milliseconds(),
			})
			return
		}
	}
	report := s.deps.Updater.CheckReport(r.Context(), extensions.CheckOptions{
		AllowStale: !force,
		Force:      force,
	})
	writeJSON(w, http.StatusOK, report)
}

func (s *Server) handleTMDBSearch(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Get("trending") == "1" || strings.EqualFold(r.URL.Query().Get("trending"), "true") {
		s.handleTMDBTrending(w, r)
		return
	}
	if s.deps.TMDB == nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"state":      "empty",
			"query":      "",
			"candidates": []any{},
			"items":      []any{},
			"results":    []any{},
		})
		return
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if q == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"state":      "empty",
			"query":      "",
			"candidates": []any{},
			"items":      []any{},
			"results":    []any{},
		})
		return
	}
	cands, err := s.deps.TMDB.SearchMulti(r.Context(), q, 40)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"state":         "provider_error",
			"query":         q,
			"candidates":    []any{},
			"items":         []any{},
			"results":       []any{},
			"providerError": err.Error(),
		})
		return
	}
	if cands == nil {
		cands = []providers.TMDBCandidate{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"state":      "ok",
		"query":      q,
		"candidates": cands,
		"items":      cands,
		"results":    cands,
	})
}

func (s *Server) handleTMDBTrending(w http.ResponseWriter, r *http.Request) {
	kind := strings.TrimSpace(r.URL.Query().Get("kind"))
	if kind == "" {
		kind = strings.TrimSpace(r.URL.Query().Get("type"))
	}
	if kind == "" {
		kind = "movie"
	}
	if s.deps.TMDB == nil {
		writeJSON(w, http.StatusOK, map[string]any{"kind": kind, "items": []any{}})
		return
	}
	items, err := s.deps.TMDB.Trending(r.Context(), kind)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"kind": kind, "items": []any{}, "error": err.Error()})
		return
	}
	if items == nil {
		items = []providers.TMDBCandidate{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"kind": kind, "items": items})
}

func (s *Server) findAccountWork(accountID, workID string, tmdbID int, mediaType string) *engine.Work {
	if wid := strings.TrimSpace(workID); wid != "" {
		if w, ok := s.deps.Store.GetWork(wid); ok && w.AccountID == accountID {
			return w
		}
	}
	if tmdbID <= 0 {
		return nil
	}
	wall := s.deps.Store.ListWorksWall(engine.WallQuery{
		AccountID: accountID,
		Page:      1,
		PageSize:  5000,
	})
	var fallback *engine.Work
	wantType := strings.ToLower(strings.TrimSpace(mediaType))
	for _, w := range wall.Items {
		if w.TMDBID != tmdbID {
			continue
		}
		if wantType == "" || strings.EqualFold(w.MediaType, wantType) {
			return w
		}
		if fallback == nil {
			fallback = w
		}
	}
	return fallback
}

func (s *Server) handleShowDetail(w http.ResponseWriter, r *http.Request) {
	idStr := chi.URLParam(r, "tmdbId")
	tmdbID, err := strconv.Atoi(idStr)
	if err != nil || tmdbID <= 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "tmdbId 参数无效"})
		return
	}
	mediaType := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("type")))
	workID := strings.TrimSpace(r.URL.Query().Get("workId"))
	acctID := s.effectiveAccountID(r)

	localWork := s.findAccountWork(acctID, workID, tmdbID, mediaType)
	if mediaType == "" && localWork != nil && localWork.MediaType != "" {
		mediaType = strings.ToLower(localWork.MediaType)
	}
	if mediaType == "" {
		mediaType = "tv"
	}

	var detail *providers.TMDBShowDetail
	var warnMsg string
	if s.deps.TMDB != nil {
		var derr error
		if mediaType == "movie" {
			detail, derr = s.deps.TMDB.MovieDetails(r.Context(), tmdbID)
		} else {
			detail, derr = s.deps.TMDB.TVDetails(r.Context(), tmdbID)
		}
		if derr != nil {
			warnMsg = derr.Error()
		}
	}

	out := map[string]any{
		"tmdbId":    tmdbID,
		"mediaType": mediaType,
		"detail":    detail,
		"work":      localWork,
	}
	if warnMsg != "" {
		out["warning"] = warnMsg
	}

	// 平铺核心展示字段，同时兼容 ShowDetail.tsx 与结构化 {tmdbId, detail, work} 契约
	if detail != nil {
		out["title"] = detail.Name
		out["originalTitle"] = detail.OriginalName
		out["releaseDate"] = detail.FirstAirDate
		out["year"] = extractYearPrefix(detail.FirstAirDate)
		out["posterPath"] = detail.PosterPath
		out["backdropPath"] = detail.BackdropPath
		out["overview"] = detail.Overview
		out["voteAverage"] = detail.VoteAverage
		out["runtime"] = detail.Runtime
		out["genres"] = detail.Genres
		out["genreNames"] = detail.GenreNames
		out["cast"] = detail.Cast
		out["creators"] = detail.Creators
		out["seasons"] = detail.Seasons
	}
	if localWork != nil {
		out["id"] = localWork.ID
		out["driveId"] = localWork.DriveID
		out["status"] = localWork.Status
		if localWork.AutoAcquire != nil {
			out["autoAcquire"] = *localWork.AutoAcquire
		} else {
			out["autoAcquire"] = false
		}
		if localWork.Title != "" {
			out["title"] = localWork.Title
		}
		if localWork.OriginalTitle != "" {
			out["originalTitle"] = localWork.OriginalTitle
		}
		if localWork.Year > 0 {
			out["year"] = localWork.Year
		}
		if localWork.ReleaseDate != "" {
			out["releaseDate"] = localWork.ReleaseDate
		}
		if localWork.PosterPath != "" {
			out["posterPath"] = localWork.PosterPath
		}
		if localWork.MediaType != "" {
			out["mediaType"] = localWork.MediaType
		}
		if len(localWork.Seasons) > 0 {
			var parsed any
			if json.Unmarshal(localWork.Seasons, &parsed) == nil {
				out["seasons"] = parsed
			}
		}
		if len(localWork.Episodes) > 0 {
			var parsed any
			if json.Unmarshal(localWork.Episodes, &parsed) == nil {
				out["episodes"] = parsed
			}
		}
		if len(localWork.Copies) > 0 {
			var parsed any
			if json.Unmarshal(localWork.Copies, &parsed) == nil {
				out["copies"] = parsed
			}
		}
		if len(localWork.Sources) > 0 {
			var parsed any
			if json.Unmarshal(localWork.Sources, &parsed) == nil {
				out["sources"] = parsed
			}
		}
	} else {
		out["status"] = "discover"
		out["autoAcquire"] = false
	}
	writeJSON(w, http.StatusOK, out)
}

func extractYearPrefix(dateStr string) int {
	if len(dateStr) < 4 {
		return 0
	}
	y, err := strconv.Atoi(dateStr[:4])
	if err != nil || y < 1800 || y > 2200 {
		return 0
	}
	return y
}

func (s *Server) handleShowAutoAcquire(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "当前处于演练模式，已拦截自动追更状态写入"})
		return
	}
	tmdbID, err := strconv.Atoi(chi.URLParam(r, "tmdbId"))
	if err != nil || tmdbID <= 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "tmdbId 参数无效"})
		return
	}
	var body struct {
		AutoAcquire bool   `json:"autoAcquire"`
		WorkID      string `json:"workId"`
		MediaType   string `json:"mediaType"`
		Title       string `json:"title"`
		DriveID     string `json:"driveId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效"})
		return
	}
	acctID := s.effectiveAccountID(r)
	work := s.findAccountWork(acctID, body.WorkID, tmdbID, body.MediaType)
	val := body.AutoAcquire
	if work == nil {
		mt := strings.ToLower(strings.TrimSpace(body.MediaType))
		if mt == "" {
			mt = "tv"
		}
		title := strings.TrimSpace(body.Title)
		if title == "" {
			title = "TMDB #" + strconv.Itoa(tmdbID)
		}
		driveID := strings.TrimSpace(body.DriveID)
		if driveID == "" {
			if drvs := s.listAccountDrives(r.Context(), acctID); len(drvs) > 0 {
				driveID = drvs[0].ID
			} else {
				driveID = "default"
			}
		}
		work = &engine.Work{
			ID:          newServerID("wrk"),
			AccountID:   acctID,
			DriveID:     driveID,
			MediaType:   mt,
			TMDBID:      tmdbID,
			Title:       title,
			AutoAcquire: &val,
			Status:      "tracking",
			CreatedAt:   time.Now(),
		}
	} else {
		work.AutoAcquire = &val
		if val && (work.Status == "" || work.Status == "discover") {
			work.Status = "tracking"
		}
	}
	if err := s.persistWork(r.Context(), work); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "保存自动追更状态失败: " + err.Error()})
		return
	}
	if s.deps.SSE != nil {
		s.deps.SSE.Publish(syslog.Event{
			Type:      "library",
			AccountID: acctID,
			Payload:   map[string]any{"event": "work_updated", "workId": work.ID, "tmdbId": tmdbID, "autoAcquire": val},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "workId": work.ID, "tmdbId": tmdbID, "autoAcquire": val, "work": work})
}

func (s *Server) handleShowFeedback(w http.ResponseWriter, r *http.Request) {
	tmdbID, err := strconv.Atoi(chi.URLParam(r, "tmdbId"))
	if err != nil || tmdbID <= 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "tmdbId 参数无效"})
		return
	}
	var body struct {
		Note      string `json:"note"`
		Message   string `json:"message"`
		WorkID    string `json:"workId"`
		MediaType string `json:"mediaType"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效"})
		return
	}
	note := strings.TrimSpace(body.Note)
	if note == "" {
		note = strings.TrimSpace(body.Message)
	}
	if note == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "换源留言内容不能为空"})
		return
	}
	acctID := s.effectiveAccountID(r)
	now := time.Now()
	work := s.findAccountWork(acctID, body.WorkID, tmdbID, body.MediaType)
	workID := ""
	driveID := ""
	if work != nil {
		workID = work.ID
		driveID = work.DriveID
		extra := map[string]any{}
		if len(work.Extra) > 0 {
			_ = json.Unmarshal(work.Extra, &extra)
		}
		var list []any
		if rawList, ok := extra["feedbacks"].([]any); ok {
			list = rawList
		}
		list = append(list, map[string]any{
			"note":      note,
			"createdAt": now.UTC().Format(time.RFC3339),
		})
		extra["feedbacks"] = list
		extra["latestFeedback"] = note
		if raw, merr := json.Marshal(extra); merr == nil {
			work.Extra = raw
			_ = s.persistWork(r.Context(), work)
		}
	}
	payloadRaw, _ := json.Marshal(map[string]any{
		"tmdbId":    tmdbID,
		"workId":    workID,
		"mediaType": body.MediaType,
		"note":      note,
	})
	evt := &engine.Event{
		ID:        newServerID("fb"),
		AccountID: acctID,
		DriveID:   driveID,
		WorkID:    workID,
		Category:  "feedback",
		Kind:      "source_feedback",
		Level:     "info",
		Title:     "作品换源留言",
		Message:   note,
		Payload:   payloadRaw,
		CreatedAt: now,
	}
	if err := s.persistEvent(r.Context(), evt); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "保存换源留言失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "eventId": evt.ID, "workId": workID, "tmdbId": tmdbID})
}

func (s *Server) handleForeignWorkGet(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少异作品任务 ID"})
		return
	}
	acctID := s.effectiveAccountID(r)
	job, ok := s.deps.Store.GetJob(id)
	if !ok || job.AccountID != acctID {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未找到对应的异作品确认任务"})
		return
	}
	payload := map[string]any{}
	if len(job.Payload) > 0 {
		_ = json.Unmarshal(job.Payload, &payload)
	}
	var linkedWork *engine.Work
	if job.WorkID != "" {
		if wk, wOK := s.deps.Store.GetWork(job.WorkID); wOK && wk.AccountID == acctID {
			linkedWork = wk
		}
	}
	out := map[string]any{
		"id":            job.ID,
		"workflowRunId": job.ID,
		"driveId":       job.DriveID,
		"workId":        job.WorkID,
		"status":        job.Status,
		"kind":          job.Kind,
		"title":         firstStrField(payload, "title", "candidateTitle"),
		"originalTitle": firstStrField(payload, "originalTitle"),
		"mediaType":     firstStrField(payload, "mediaType"),
		"posterPath":    firstStrField(payload, "posterPath"),
		"releaseDate":   firstStrField(payload, "releaseDate"),
		"tmdbId":        intFromAny(payload["tmdbId"]),
		"year":          intFromAny(payload["year"]),
		"payload":       payload,
		"job":           job,
		"work":          linkedWork,
	}
	if linkedWork != nil {
		if out["title"] == "" {
			out["title"] = linkedWork.Title
		}
		if out["mediaType"] == "" {
			out["mediaType"] = linkedWork.MediaType
		}
		if out["tmdbId"] == 0 {
			out["tmdbId"] = linkedWork.TMDBID
		}
		if out["year"] == 0 {
			out["year"] = linkedWork.Year
		}
		if out["posterPath"] == "" {
			out["posterPath"] = linkedWork.PosterPath
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleForeignWorkDecision(action string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.deps.Config.RehearsalMode {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已拦截异作品确认状态写入"})
			return
		}
		id := strings.TrimSpace(chi.URLParam(r, "id"))
		if id == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少异作品任务 ID"})
			return
		}
		acctID := s.effectiveAccountID(r)
		job, ok := s.deps.Store.GetJob(id)
		if !ok || job.AccountID != acctID {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "未找到对应的异作品确认任务"})
			return
		}
		now := time.Now()
		nextStatus := "confirmed"
		if action == "reject" {
			nextStatus = "rejected"
		}
		job.Status = nextStatus
		job.FinishedAt = &now
		job.UpdatedAt = now
		resRaw, _ := json.Marshal(map[string]any{
			"decision":  action,
			"decidedAt": now.UTC().Format(time.RFC3339),
			"decidedBy": acctID,
		})
		job.Result = resRaw

		if err := s.persistJob(r.Context(), job); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "更新异作品任务状态失败: " + err.Error()})
			return
		}
		if action == "confirm" && job.WorkID != "" {
			if wk, wOK := s.deps.Store.GetWork(job.WorkID); wOK && wk.AccountID == acctID {
				wk.Status = "tracking"
				_ = s.persistWork(r.Context(), wk)
			}
		}
		if s.deps.SSE != nil {
			s.deps.SSE.Publish(syslog.Event{
				Type:      "job",
				AccountID: acctID,
				Payload:   map[string]any{"event": "foreign_work_" + action, "jobId": job.ID, "status": job.Status},
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": job.ID, "action": action, "status": job.Status})
	}
}

func firstStrField(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func intFromAny(v any) int {
	switch x := v.(type) {
	case int:
		return x
	case int64:
		return int(x)
	case float64:
		return int(x)
	case string:
		n, _ := strconv.Atoi(strings.TrimSpace(x))
		return n
	default:
		return 0
	}
}
