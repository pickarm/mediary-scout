package server

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/pickarm/mediary-scout/v2/internal/extensions"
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
	if s.deps.TMDB == nil {
		writeJSON(w, http.StatusOK, map[string]any{"state": "empty", "query": "", "candidates": []any{}})
		return
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if q == "" {
		writeJSON(w, http.StatusOK, map[string]any{"state": "empty", "query": "", "candidates": []any{}})
		return
	}
	cands, err := s.deps.TMDB.SearchMulti(r.Context(), q, 40)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"state": "provider_error", "query": q, "candidates": []any{}, "providerError": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"state": "ok", "query": q, "candidates": cands})
}

func (s *Server) handleTMDBTrending(w http.ResponseWriter, r *http.Request) {
	if s.deps.TMDB == nil {
		writeJSON(w, http.StatusOK, map[string]any{"items": []any{}})
		return
	}
	kind := r.URL.Query().Get("kind")
	if kind == "" {
		kind = "movie"
	}
	items, err := s.deps.TMDB.Trending(r.Context(), kind)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"items": []any{}, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"kind": kind, "items": items})
}

func (s *Server) handleShowDetail(w http.ResponseWriter, r *http.Request) {
	idStr := chi.URLParam(r, "tmdbId")
	tmdbID, err := strconv.Atoi(idStr)
	if err != nil || tmdbID <= 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "tmdbId 参数无效"})
		return
	}
	if s.deps.TMDB == nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "TMDB 服务未初始化"})
		return
	}
	detail, err := s.deps.TMDB.TVDetails(r.Context(), tmdbID)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"tmdbId": tmdbID, "detail": nil, "warning": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"tmdbId": tmdbID, "detail": detail})
}
