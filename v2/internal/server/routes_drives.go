package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/pickarm/mediary-scout/v2/internal/auth"
	"github.com/pickarm/mediary-scout/v2/internal/drives"
	"github.com/pickarm/mediary-scout/v2/internal/engine"
	"github.com/pickarm/mediary-scout/v2/internal/syslog"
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

func qrOwnerKey(provider, sessionID string) string {
	return strings.TrimSpace(provider) + ":" + strings.TrimSpace(sessionID)
}

type qrOwnerEntry struct {
	accountID string
	expiresAt time.Time
}

func (s *Server) pruneExpiredQROwners(now time.Time) {
	s.qrOwners.Range(func(k, v any) bool {
		if ent, ok := v.(qrOwnerEntry); ok && !ent.expiresAt.IsZero() && now.After(ent.expiresAt) {
			s.qrOwners.Delete(k)
		}
		return true
	})
}

func (s *Server) verifyQROwner(provider, sessionID, accountID string) bool {
	now := time.Now()
	val, ok := s.qrOwners.Load(qrOwnerKey(provider, sessionID))
	if !ok {
		return false
	}
	ent, ok := val.(qrOwnerEntry)
	if !ok {
		return false
	}
	if !ent.expiresAt.IsZero() && now.After(ent.expiresAt) {
		s.qrOwners.Delete(qrOwnerKey(provider, sessionID))
		return false
	}
	return ent.accountID == accountID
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
		acctID := s.effectiveAccountID(r)
		qrSess, err := drv.StartQRLogin(r.Context())
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
			return
		}
		s.deps.Drives.SaveQR(qrSess)
		now := time.Now()
		s.pruneExpiredQROwners(now)
		exp := qrSess.ExpiresAt
		if exp.IsZero() {
			exp = now.Add(10 * time.Minute)
		}
		s.qrOwners.Store(qrOwnerKey(provider, qrSess.SessionID), qrOwnerEntry{
			accountID: acctID,
			expiresAt: exp,
		})

		// 仅返回前端展示所需的干净字段，严禁透传 Extra 内部会话态与密钥
		out := map[string]any{
			"provider":  qrSess.Provider,
			"sessionId": qrSess.SessionID,
			"imageUrl":  qrSess.ImageURL,
			"imageData": qrSess.ImageData,
			"qrContent": qrSess.QRContent,
			"expiresAt": qrSess.ExpiresAt,
		}
		if qrSess.Extra != nil {
			if uc := strings.TrimSpace(qrSess.Extra["userCode"]); uc != "" {
				out["userCode"] = uc
			} else if uc := strings.TrimSpace(qrSess.Extra["user_code"]); uc != "" {
				out["userCode"] = uc
			}
		}
		writeJSON(w, http.StatusOK, out)
	}
}

func (s *Server) handleQRStatusFor(provider string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.deps.Config.RehearsalMode {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "当前处于演练模式，已禁用网盘扫码轮询"})
			return
		}
		sid := strings.TrimSpace(r.URL.Query().Get("sessionId"))
		if sid == "" {
			sid = strings.TrimSpace(r.URL.Query().Get("uid"))
		}
		qrSess, ok := s.deps.Drives.LoadQR(provider, sid)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "扫码会话不存在或已过期"})
			return
		}
		acctID := s.effectiveAccountID(r)
		if !s.verifyQROwner(provider, sid, acctID) {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "无权查询其他账号创建的扫码会话"})
			return
		}
		drv, ok := s.deps.Drives.Get(provider)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "未注册的网盘类型"})
			return
		}
		res, err := drv.PollQRLogin(r.Context(), qrSess)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
			return
		}
		// 凭证仅加密落盘，绝不回传浏览器
		out := map[string]any{
			"status":  res.Status,
			"uid":     res.UID,
			"label":   res.Label,
			"message": res.Message,
		}
		if res.Status == "confirmed" && strings.TrimSpace(res.Credential) != "" {
			boundDrv, bindErr := s.bindDriveCredential(r.Context(), acctID, provider, drv, res.Credential, res.UID, res.Label, "")
			if bindErr != nil {
				writeJSON(w, http.StatusInternalServerError, map[string]any{"error": fmt.Sprintf("网盘凭据加密落库失败: %v", bindErr)})
				return
			}
			s.deps.Drives.DeleteQR(provider, sid)
			s.qrOwners.Delete(qrOwnerKey(provider, sid))
			out["bound"] = true
			out["driveId"] = boundDrv.ID
			out["uid"] = boundDrv.ProviderUID
			out["label"] = boundDrv.Label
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
		qrSess, ok := s.deps.Drives.LoadQR(provider, sid)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "扫码会话不存在或已过期"})
			return
		}
		acctID := s.effectiveAccountID(r)
		if !s.verifyQROwner(provider, sid, acctID) {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "无权访问其他账号创建的扫码二维码"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"provider":  provider,
			"sessionId": qrSess.SessionID,
			"imageUrl":  qrSess.ImageURL,
			"imageData": qrSess.ImageData,
			"qrContent": qrSess.QRContent,
			"expiresAt": qrSess.ExpiresAt,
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
		sid = strings.TrimSpace(sid)
		qrSess, ok := s.deps.Drives.LoadQR(provider, sid)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "扫码会话不存在或已过期"})
			return
		}
		acctID := s.effectiveAccountID(r)
		if !s.verifyQROwner(provider, sid, acctID) {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "无权确认其他账号创建的扫码会话"})
			return
		}
		drv, ok := s.deps.Drives.Get(provider)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "未注册的网盘类型"})
			return
		}
		if err := drv.ConfirmQRLogin(r.Context(), qrSess, body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}

		// 若 ConfirmQRLogin 已直接产出凭据（或紧接着轮询已完成确认），立即加密落库并清理会话
		var cred, uid, label string
		if qrSess.Extra != nil && strings.TrimSpace(qrSess.Extra["credential"]) != "" {
			cred = qrSess.Extra["credential"]
			uid = qrSess.Extra["uid"]
			label = qrSess.Extra["label"]
		} else if pollRes, pErr := drv.PollQRLogin(r.Context(), qrSess); pErr == nil && pollRes != nil && pollRes.Status == "confirmed" && strings.TrimSpace(pollRes.Credential) != "" {
			cred = pollRes.Credential
			uid = pollRes.UID
			label = pollRes.Label
		}
		if cred != "" {
			boundDrv, bindErr := s.bindDriveCredential(r.Context(), acctID, provider, drv, cred, uid, label, "")
			if bindErr != nil {
				writeJSON(w, http.StatusInternalServerError, map[string]any{"error": fmt.Sprintf("网盘凭据加密落库失败: %v", bindErr)})
				return
			}
			s.deps.Drives.DeleteQR(provider, sid)
			s.qrOwners.Delete(qrOwnerKey(provider, sid))
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":      true,
				"bound":   true,
				"driveId": boundDrv.ID,
				"uid":     boundDrv.ProviderUID,
				"label":   boundDrv.Label,
			})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "bound": false})
	}
}

// bindDriveCredential 使用 AES-256-GCM 加密凭据并真实落库 PostgreSQL + MemStore，同时广播 SSE library 事件。
func (s *Server) bindDriveCredential(ctx context.Context, accountID, provider string, drv drives.Driver, rawCred, explicitUID, explicitLabel, rootCID string) (*engine.Drive, error) {
	cred := strings.TrimSpace(rawCred)
	if cred == "" {
		return nil, fmt.Errorf("网盘凭证为空")
	}
	enc, err := auth.EncryptSecret(cred, s.masterSecret(ctx))
	if err != nil {
		return nil, err
	}
	uid := strings.TrimSpace(explicitUID)
	if uid == "" && drv != nil {
		if parsed, ok := drv.ParseUID(cred); ok && strings.TrimSpace(parsed) != "" {
			uid = strings.TrimSpace(parsed)
		}
	}
	if uid == "" {
		var rnd [4]byte
		_, _ = rand.Read(rnd[:])
		uid = hex.EncodeToString(rnd[:])
	}
	label := strings.TrimSpace(explicitLabel)
	if label == "" && drv != nil {
		label = drv.Meta().Label
	}
	if label == "" {
		label = provider
	}

	var target *engine.Drive
	for _, existing := range s.listAccountDrives(ctx, accountID) {
		if existing.Provider == provider && existing.ProviderUID == uid {
			target = existing
			break
		}
	}
	now := time.Now()
	if target == nil {
		target = &engine.Drive{
			ID:           fmt.Sprintf("drv_%s_%s", provider, sanitizeIDPart(uid)),
			AccountID:    accountID,
			Provider:     provider,
			ProviderUID:  uid,
			Label:        label,
			RootCID:      strings.TrimSpace(rootCID),
			CategoryCIDs: json.RawMessage(`{}`),
			Status:       "active",
			LifeCursor:   json.RawMessage(`{}`),
			Extra:        json.RawMessage(`{}`),
			CreatedAt:    now,
		}
		if target.RootCID == "" && drv != nil {
			target.RootCID = drv.Meta().ProvisionRootID
		}
	}
	target.CredentialsEnc = enc
	target.Status = "active"
	target.FrozenReason = ""
	target.FrozenAt = nil
	if explicitLabel != "" {
		target.Label = label
	}
	if strings.TrimSpace(rootCID) != "" {
		target.RootCID = strings.TrimSpace(rootCID)
	}
	target.UpdatedAt = now

	if err := s.persistDrive(ctx, target); err != nil {
		return nil, err
	}
	if s.deps.SSE != nil {
		s.deps.SSE.Publish(syslog.Event{
			Type:      "library",
			AccountID: accountID,
			Payload: map[string]any{
				"event":    "drive_bound",
				"driveId":  target.ID,
				"provider": provider,
				"label":    target.Label,
			},
		})
	}
	return target, nil
}

func sanitizeIDPart(raw string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := b.String()
	if out == "" {
		return "default"
	}
	if len(out) > 48 {
		return out[:48]
	}
	return out
}

var _ drives.Driver
