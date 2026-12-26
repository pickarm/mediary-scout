package drives

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/pickarm/mediary-scout/v2/internal/registry"
)

// ErrAuthExpired 网盘凭证失效统一信号（上层据此冻结驱动并提示重登）。
var ErrAuthExpired = errors.New("网盘登录凭证已失效，请重新扫码绑定")

// ErrUnsupported 品牌不支持某项能力（如 UC/夸克/天翼不支持磁力离线）。
var ErrUnsupported = errors.New("当前网盘不支持该操作")

// ErrWriteScopeViolation 写操作越出授权写范围。
var ErrWriteScopeViolation = errors.New("目标目录不在授权写范围内，已拦截")

// Entry 网盘文件或目录统一项。
type Entry struct {
	FileID     string `json:"fileId"`
	ParentID   string `json:"parentId"`
	Name       string `json:"name"`
	IsDir      bool   `json:"isDir"`
	SizeBytes  int64  `json:"sizeBytes"`
	ModifiedAt string `json:"modifiedAt,omitempty"`
	PickCode   string `json:"pickCode,omitempty"`
}

// PageReq 目录分页请求。
type PageReq struct {
	Offset int
	Limit  int
	Cursor string
}

// DirPage 目录分页响应。
type DirPage struct {
	Items      []Entry `json:"items"`
	Total      int     `json:"total"`
	HasMore    bool    `json:"hasMore"`
	NextCursor string  `json:"nextCursor,omitempty"`
}

// QRSession 扫码登录会话。
type QRSession struct {
	Provider  string            `json:"provider"`
	SessionID string            `json:"sessionId"`
	UID       string            `json:"uid,omitempty"`
	ImageURL  string            `json:"imageUrl,omitempty"`
	ImageData string            `json:"imageData,omitempty"` // data:image/png;base64,... 或二维码内容
	QRContent string            `json:"qrContent,omitempty"`
	Extra     map[string]string `json:"-"`
	CreatedAt time.Time         `json:"createdAt"`
	ExpiresAt time.Time         `json:"expiresAt"`
}

// QRPollResult 扫码状态轮询结果。
type QRPollResult struct {
	Status     string `json:"status"` // waiting | scanned | confirmed | expired | error
	Credential string `json:"-"`      // 仅确认成功后返回原始 cookie 或 JSON token，绝不回传前端
	UID        string `json:"uid,omitempty"`
	Label      string `json:"label,omitempty"`
	Message    string `json:"message,omitempty"`
}

// ShareTransferReq 分享链转存请求。
type ShareTransferReq struct {
	ShareURL    string `json:"shareUrl"`
	ShareCode   string `json:"shareCode,omitempty"`
	Password    string `json:"password,omitempty"`
	TargetDirID string `json:"targetDirId"`
}

// TransferResult 转存结果。
type TransferResult struct {
	TaskID   string   `json:"taskId,omitempty"`
	FileIDs  []string `json:"fileIds,omitempty"`
	DirIDs   []string `json:"dirIds,omitempty"`
	Message  string   `json:"message,omitempty"`
	RawState string   `json:"rawState,omitempty"`
}

// MagnetReq 磁力/ed2k 离线下载请求。
type MagnetReq struct {
	URL         string `json:"url"`
	TargetDirID string `json:"targetDirId"`
}

// OfflineTask 离线任务结果。
type OfflineTask struct {
	TaskID  string `json:"taskId"`
	Status  string `json:"status"` // queued | downloading | completed | failed
	Message string `json:"message,omitempty"`
}

// SpaceInfo 网盘容量快照。
type SpaceInfo struct {
	TotalBytes int64 `json:"totalBytes"`
	UsedBytes  int64 `json:"usedBytes"`
}

// Driver 所有网盘品牌统一实现的插件接口。
type Driver interface {
	Meta() registry.DriveBrandMeta
	ParseUID(credential string) (string, bool)
	IsAuthError(err error) bool
	StartQRLogin(ctx context.Context) (*QRSession, error)
	PollQRLogin(ctx context.Context, sess *QRSession) (*QRPollResult, error)
	ConfirmQRLogin(ctx context.Context, sess *QRSession, input map[string]any) error
	ListDir(ctx context.Context, cred string, dirID string, page PageReq) (*DirPage, error)
	Mkdir(ctx context.Context, cred string, parentID, name string) (string, error)
	Move(ctx context.Context, cred string, fileIDs []string, targetDirID string) error
	Rename(ctx context.Context, cred string, fileID, newName string) error
	Delete(ctx context.Context, cred string, fileIDs []string) error
	TransferShare(ctx context.Context, cred string, req ShareTransferReq) (*TransferResult, error)
	AddOfflineMagnet(ctx context.Context, cred string, req MagnetReq) (*OfflineTask, error)
	ProbeSpace(ctx context.Context, cred string) (*SpaceInfo, error)
}

// SafeExecutor 包装任意 Driver，强制执行写范围保护（parents / listed）与演练模式拦截。
type SafeExecutor struct {
	Driver      Driver
	Rehearsal   bool
	AllowedRoot map[string]bool
	ListedDirs  map[string]bool
	mu          sync.RWMutex
}

// NewSafeExecutor 创建带写保护边界的网盘执行器。
func NewSafeExecutor(d Driver, rehearsal bool, allowedRoots ...string) *SafeExecutor {
	roots := make(map[string]bool, len(allowedRoots))
	for _, r := range allowedRoots {
		if t := strings.TrimSpace(r); t != "" {
			roots[t] = true
		}
	}
	return &SafeExecutor{
		Driver:      d,
		Rehearsal:   rehearsal,
		AllowedRoot: roots,
		ListedDirs:  make(map[string]bool),
	}
}

func (e *SafeExecutor) AllowDir(dirID string) {
	if t := strings.TrimSpace(dirID); t != "" {
		e.mu.Lock()
		e.ListedDirs[t] = true
		e.mu.Unlock()
	}
}

func (e *SafeExecutor) checkWriteAllowed(targetDirID string) error {
	if e.Rehearsal {
		return fmt.Errorf("当前处于演练模式，已拦截网盘写入操作")
	}
	if len(e.AllowedRoot) == 0 {
		return nil
	}
	e.mu.RLock()
	ok := e.AllowedRoot[targetDirID] || e.ListedDirs[targetDirID]
	e.mu.RUnlock()
	if !ok {
		return fmt.Errorf("%w: %s", ErrWriteScopeViolation, targetDirID)
	}
	return nil
}

func (e *SafeExecutor) ListDir(ctx context.Context, cred, dirID string, page PageReq) (*DirPage, error) {
	dp, err := e.Driver.ListDir(ctx, cred, dirID, page)
	if err != nil {
		return nil, err
	}
	e.mu.RLock()
	parentAllowed := len(e.AllowedRoot) == 0 || e.AllowedRoot[dirID] || e.ListedDirs[dirID]
	e.mu.RUnlock()
	if parentAllowed {
		e.mu.Lock()
		for _, item := range dp.Items {
			if item.IsDir {
				e.ListedDirs[item.FileID] = true
			}
		}
		e.mu.Unlock()
	}
	return dp, nil
}

func (e *SafeExecutor) Mkdir(ctx context.Context, cred, parentID, name string) (string, error) {
	if err := e.checkWriteAllowed(parentID); err != nil {
		return "", err
	}
	id, err := e.Driver.Mkdir(ctx, cred, parentID, name)
	if err == nil && id != "" {
		e.AllowDir(id)
	}
	return id, err
}

func (e *SafeExecutor) Move(ctx context.Context, cred string, fileIDs []string, targetDirID string) error {
	if err := e.checkWriteAllowed(targetDirID); err != nil {
		return err
	}
	return e.Driver.Move(ctx, cred, fileIDs, targetDirID)
}

func (e *SafeExecutor) Rename(ctx context.Context, cred, fileID, newName string) error {
	if e.Rehearsal {
		return fmt.Errorf("当前处于演练模式，已拦截网盘重命名操作")
	}
	return e.Driver.Rename(ctx, cred, fileID, newName)
}

func (e *SafeExecutor) Delete(ctx context.Context, cred string, fileIDs []string) error {
	if e.Rehearsal {
		return fmt.Errorf("当前处于演练模式，已拦截网盘删除操作")
	}
	return e.Driver.Delete(ctx, cred, fileIDs)
}

// Guard115Host 物理拦截高风控端点 proapi.115.com（含多尾点规范化与大小写归一化）。
func Guard115Host(rawURL string) error {
	u, err := url.Parse(rawURL)
	if err != nil {
		return fmt.Errorf("非法 115 URL: %w", err)
	}
	return guard115HostValue(u.Hostname())
}

// Guard115Request 对完整 HTTP 请求执行物理拦截，同时校验 URL 主机名与覆盖后的 req.Host / Host 请求头。
func Guard115Request(req *http.Request) error {
	if req == nil {
		return nil
	}
	if req.URL != nil {
		if err := Guard115Host(req.URL.String()); err != nil {
			return err
		}
	}
	if host := strings.TrimSpace(req.Host); host != "" {
		if err := guard115HostValue(host); err != nil {
			return err
		}
	}
	if hdrHost := strings.TrimSpace(req.Header.Get("Host")); hdrHost != "" {
		if err := guard115HostValue(hdrHost); err != nil {
			return err
		}
	}
	return nil
}

func guard115HostValue(rawHost string) error {
	h := strings.TrimSpace(rawHost)
	if h == "" {
		return nil
	}
	if parsedHost, _, err := net.SplitHostPort(h); err == nil {
		h = parsedHost
	} else if strings.HasPrefix(h, "[") && strings.HasSuffix(h, "]") {
		h = h[1 : len(h)-1]
	}
	host := strings.TrimRight(strings.ToLower(strings.TrimSpace(h)), ".")
	if host == "proapi.115.com" || strings.HasSuffix(host, ".proapi.115.com") {
		return fmt.Errorf("安全红线拦截：严禁访问高风控端点 proapi.115.com（%s）", host)
	}
	return nil
}

// Manager 统一管理所有已注册网盘驱动与扫码会话（活插件注册中心）。
type Manager struct {
	mu      sync.RWMutex
	drivers map[string]Driver
	qrs     map[string]*QRSession
	client  *http.Client
}

func NewManager(client *http.Client) *Manager {
	if client == nil {
		client = &http.Client{Timeout: 20 * time.Second}
	}
	return &Manager{
		drivers: make(map[string]Driver),
		qrs:     make(map[string]*QRSession),
		client:  client,
	}
}

func (m *Manager) Register(hub *registry.Hub, d Driver) {
	meta := d.Meta()
	m.mu.Lock()
	m.drivers[meta.Provider] = d
	m.mu.Unlock()
	if hub != nil {
		_ = hub.RegisterDrive(meta)
	}
}

func (m *Manager) Get(provider string) (Driver, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	d, ok := m.drivers[provider]
	return d, ok
}

func (m *Manager) List() []Driver {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]Driver, 0, len(m.drivers))
	for _, d := range m.drivers {
		out = append(out, d)
	}
	return out
}

func (m *Manager) SaveQR(sess *QRSession) {
	m.mu.Lock()
	m.qrs[sess.Provider+":"+sess.SessionID] = sess
	m.mu.Unlock()
}

func (m *Manager) LoadQR(provider, sessionID string) (*QRSession, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	s, ok := m.qrs[provider+":"+sessionID]
	if ok && !s.ExpiresAt.IsZero() && time.Now().After(s.ExpiresAt) {
		return nil, false
	}
	return s, ok
}

func (m *Manager) DeleteQR(provider, sessionID string) {
	m.mu.Lock()
	delete(m.qrs, provider+":"+sessionID)
	m.mu.Unlock()
}
