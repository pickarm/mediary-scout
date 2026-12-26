package server

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/pickarm/mediary-scout/v2/internal/drives"
)

// 注册六盘统一扫码路由及全部既有兼容别名（/api/{115,quark,uc,guangya,tianyi,pan123}/qrcode*）。
func (s *Server) registerDriveQRRoutes(pr chi.Router) {
	if s.deps.Drives == nil {
		return
	}
	// 统一动态路由
	pr.Post("/api/drives/{provider}/qrcode", s.handleQRStart)
	pr.Get("/api/drives/{provider}/qrcode/status", s.handleQRStatus)
	pr.Get("/api/drives/{provider}/qrcode/image", s.handleQRImage)
	pr.Post("/api/drives/{provider}/qrcode/confirm", s.handleQRConfirm)

	// 兼容旧前端/外部调用的 6 盘固定别名
	aliases := map[string]string{
		"115":     "pan115",
		"quark":   "quark",
		"uc":      "uc",
		"guangya": "guangya",
		"tianyi":  "tianyi",
		"pan123":  "pan123",
	}
	for slug, provider := range aliases {
		p := provider
		pr.Post("/api/"+slug+"/qrcode", s.handleQRStartFor(p))
		pr.Get("/api/"+slug+"/qrcode/status", s.handleQRStatusFor(p))
		pr.Get("/api/"+slug+"/qrcode/image", s.handleQRImageFor(p))
		if p != "guangya" {
			pr.Post("/api/"+slug+"/qrcode/confirm", s.handleQRConfirmFor(p))
		}
	}
}

func (s *Server) handleQRStart(w http.ResponseWriter, r *http.Request) {
	s.handleQRStartFor(chi.URLParam(r, "provider"))(w, r)
}

func (s *Server) handleQRStatus(w http.ResponseWriter, r *http.Request) {
	s.handleQRStatusFor(chi.URLParam(r, "provider"))(w, r)
}

func (s *Server) handleQRImage(w http.ResponseWriter, r *http.Request) {
	s.handleQRImageFor(chi.URLParam(r, "provider"))(w, r)
}

func (s *Server) handleQRConfirm(w http.ResponseWriter, r *http.Request) {
	s.handleQRConfirmFor(chi.URLParam(r, "provider"))(w, r)
}

func (s *Server) handleQRStartFor(provider string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.deps.Config.RehearsalMode {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "当前处于演练模式，已禁用网盘扫码登录"})
			return
		}
		drv, ok := s.deps.Drives.Get(provider)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "未注册的网盘类型: " + provider})
			return
		}
		sess, err := drv.StartQRLogin(r.Context())
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
			return
		}
		s.deps.Drives.SaveQR(sess)
		writeJSON(w, http.StatusOK, sess)
	}
}

func (s *Server) handleQRStatusFor(provider string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sid := strings.TrimSpace(r.URL.Query().Get("sessionId"))
		if sid == "" {
			sid = strings.TrimSpace(r.URL.Query().Get("uid"))
		}
		sess, ok := s.deps.Drives.LoadQR(provider, sid)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "扫码会话不存在或已过期"})
			return
		}
		drv, ok := s.deps.Drives.Get(provider)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "未注册的网盘类型"})
			return
		}
		res, err := drv.PollQRLogin(r.Context(), sess)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
			return
		}
		// 凭证仅落盘不回传浏览器
		out := map[string]any{
			"status":  res.Status,
			"uid":     res.UID,
			"label":   res.Label,
			"message": res.Message,
		}
		if res.Status == "confirmed" && res.Credential != "" {
			s.deps.Drives.DeleteQR(provider, sid)
			out["bound"] = true
		}
		writeJSON(w, http.StatusOK, out)
	}
}

func (s *Server) handleQRImageFor(provider string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sid := strings.TrimSpace(r.URL.Query().Get("sessionId"))
		if sid == "" {
			sid = strings.TrimSpace(r.URL.Query().Get("uid"))
		}
		sess, ok := s.deps.Drives.LoadQR(provider, sid)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "扫码会话不存在或已过期"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"provider":  provider,
			"sessionId": sess.SessionID,
			"imageUrl":  sess.ImageURL,
			"imageData": sess.ImageData,
			"qrContent": sess.QRContent,
		})
	}
}

func (s *Server) handleQRConfirmFor(provider string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.deps.Config.RehearsalMode {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "当前处于演练模式，已禁用网盘扫码确认"})
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		sid, _ := body["sessionId"].(string)
		if sid == "" {
			sid, _ = body["uid"].(string)
		}
		sess, ok := s.deps.Drives.LoadQR(provider, sid)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "扫码会话不存在或已过期"})
			return
		}
		drv, ok := s.deps.Drives.Get(provider)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "未注册的网盘类型"})
			return
		}
		if err := drv.ConfirmQRLogin(r.Context(), sess, body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		s.deps.Drives.DeleteQR(provider, sid)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	}
}

var _ drives.Driver
