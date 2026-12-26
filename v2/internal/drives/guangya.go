package drives

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pickarm/mediary-scout/v2/internal/registry"
)

const (
	defaultGuangYaAuthHost    = "https://account.guangyapan.com"
	defaultGuangYaAPIHost     = "https://api.guangyapan.com"
	guangYaClientID           = "aMe-8VSlkrbQXpUR"
	guangYaDeviceGrant        = "urn:ietf:params:oauth:grant-type:device_code"
	defaultGuangYaPageSize    = 100
	defaultGuangYaMinInterval = 500 * time.Millisecond
	guangYaMaxCooldown        = 10 * time.Minute
	guangYaWritesBeforeRead   = 3
	guangYaMaxSharePages      = 50
)

var (
	guangYaAuthExpiredCodes = map[int]bool{
		110: true,
		117: true,
		118: true,
	}
	guangYaShareURLRe         = regexp.MustCompile(`^https?://(?:www\.)?guangyapan\.com/s/([0-9A-Za-z_-]+)/?(?:\?|$)`)
	guangYaTokenExpiredTextRe = regexp.MustCompile(`(?i)invalid_grant|invalid.?refresh.?token|refresh.?token.*(?:expired|invalid|revoked)|token.*(?:expired|invalid|revoked)|令牌失效|令牌过期|刷新令牌无效|重新登录`)
)

// GuangYaTokens 光鸭云盘 OAuth 凭据对及绑定设备标识。
type GuangYaTokens struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
	DeviceID     string `json:"deviceId"`
}

// GuangYaRefreshCallback 当 401/业务鉴权码触发刷新成功后，回调通知上层持久化新凭据。
type GuangYaRefreshCallback func(accountKey string, tokens GuangYaTokens)

// GuangYaDriver 光鸭云盘活插件驱动，完整保留 F07a 限速排队、F07b 写互斥与 F07c 401 刷新代次 CAS。
type GuangYaDriver struct {
	httpClient        *http.Client
	authHost          string
	apiHost           string
	minInterval       time.Duration
	onTokensRefreshed GuangYaRefreshCallback

	mu         sync.Mutex
	schedulers map[string]*guangYaScheduler
	writeLocks map[string]*guangYaWriteLock
	authStates map[string]*guangYaAuthState
}

// NewGuangYaDriver 创建光鸭云盘驱动实例。
func NewGuangYaDriver(httpClient *http.Client) *GuangYaDriver {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 20 * time.Second}
	}
	return &GuangYaDriver{
		httpClient:  httpClient,
		authHost:    defaultGuangYaAuthHost,
		apiHost:     defaultGuangYaAPIHost,
		minInterval: defaultGuangYaMinInterval,
		schedulers:  make(map[string]*guangYaScheduler),
		writeLocks:  make(map[string]*guangYaWriteLock),
		authStates:  make(map[string]*guangYaAuthState),
	}
}

// SetBaseURLs 覆盖认证与接口基地址（主要用于测试或代理网关）。
func (d *GuangYaDriver) SetBaseURLs(authHost, apiHost string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if strings.TrimSpace(authHost) != "" {
		d.authHost = strings.TrimRight(strings.TrimSpace(authHost), "/")
	}
	if strings.TrimSpace(apiHost) != "" {
		d.apiHost = strings.TrimRight(strings.TrimSpace(apiHost), "/")
	}
}

// SetMinInterval 调整 F07a 同账号最小请求间隔。
func (d *GuangYaDriver) SetMinInterval(interval time.Duration) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if interval < 0 {
		interval = 0
	}
	d.minInterval = interval
	for _, s := range d.schedulers {
		s.mu.Lock()
		s.minInterval = interval
		s.mu.Unlock()
	}
}

// SetOnTokensRefreshed 设置令牌刷新后的持久化回调。
func (d *GuangYaDriver) SetOnTokensRefreshed(cb GuangYaRefreshCallback) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.onTokensRefreshed = cb
}

// ResetAuthTokens 供重登或换号时显式更新权威令牌并推进代次；不传 tokens 时清除该账号内存状态。
func (d *GuangYaDriver) ResetAuthTokens(accountKey string, tokens ...GuangYaTokens) {
	key := strings.TrimSpace(accountKey)
	if key == "" {
		return
	}
	var next GuangYaTokens
	hasNext := false
	if len(tokens) > 0 {
		t := tokens[0]
		t.AccessToken = strings.TrimSpace(t.AccessToken)
		t.RefreshToken = strings.TrimSpace(t.RefreshToken)
		t.DeviceID = strings.TrimSpace(t.DeviceID)
		if t.AccessToken != "" || t.RefreshToken != "" {
			if t.DeviceID == "" {
				t.DeviceID = generateGuangYaDeviceID()
			}
			next = t
			hasNext = true
		}
	}

	d.mu.Lock()
	if !hasNext {
		delete(d.authStates, key)
		d.mu.Unlock()
		return
	}
	state, ok := d.authStates[key]
	if !ok {
		d.authStates[key] = &guangYaAuthState{
			gen:     1,
			initial: next,
			tokens:  next,
		}
		d.mu.Unlock()
		return
	}
	d.mu.Unlock()

	state.mu.Lock()
	state.initial = next
	state.tokens = next
	state.gen++
	state.mu.Unlock()
}

// Meta 返回光鸭云盘品牌静态能力声明。
func (d *GuangYaDriver) Meta() registry.DriveBrandMeta {
	return registry.DriveBrandMeta{
		Provider:                   "guangya",
		Label:                      "光鸭云盘",
		AuthKind:                   "token",
		ProvisionRootID:            "",
		WriteScope:                 "listed",
		SupportsMagnet:             true,
		SupportsQRConfirm:          false,
		AssumeChineseSubsFromTitle: false,
		ResourceProviderKinds:      []string{"pansou-guangya", "pansou-magnet", "prowlarr"},
		RequiredCredentialKeys:     []string{"accessToken", "refreshToken"},
	}
}

// ParseUID 从 JSON 凭据或裸 JWT 的 payload.sub 中提取光鸭用户唯一标识。
func (d *GuangYaDriver) ParseUID(credential string) (string, bool) {
	raw := strings.TrimSpace(credential)
	if raw == "" {
		return "", false
	}
	accessToken := raw
	if tokens, err := parseGuangYaTokens(raw); err == nil && tokens.AccessToken != "" {
		accessToken = tokens.AccessToken
	}
	parts := strings.Split(accessToken, ".")
	if len(parts) < 2 || parts[1] == "" {
		return "", false
	}
	decoded, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return "", false
	}
	var payload map[string]any
	if err := json.Unmarshal(decoded, &payload); err != nil {
		return "", false
	}
	sub := guangYaString(payload["sub"])
	if sub == "" {
		return "", false
	}
	return sub, true
}

// IsAuthError 判断是否为光鸭登录凭证失效错误。
func (d *GuangYaDriver) IsAuthError(err error) bool {
	return errors.Is(err, ErrAuthExpired)
}

// StartQRLogin 发起光鸭 RFC 8628 设备码扫码登录（绝不发送 scope 字段，避免服务端 permission_denied）。
func (d *GuangYaDriver) StartQRLogin(ctx context.Context) (*QRSession, error) {
	bodyBytes, _ := json.Marshal(map[string]string{
		"client_id": guangYaClientID,
	})
	authHost := d.getAuthHost()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, authHost+"/v1/auth/device/code", bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, fmt.Errorf("构造光鸭设备码请求失败: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := d.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求光鸭设备码接口失败: %w", err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("读取光鸭设备码响应失败: %w", err)
	}
	var body map[string]any
	if err := json.Unmarshal(raw, &body); err != nil {
		return nil, fmt.Errorf("光鸭设备码响应不是合法 JSON（状态码 %d）", resp.StatusCode)
	}
	deviceCode := guangYaString(body["device_code"])
	userCode := guangYaString(body["user_code"])
	verificationURL := guangYaString(body["verification_url"])
	verificationURIComplete := guangYaString(body["verification_uri_complete"])
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || deviceCode == "" || userCode == "" || verificationURL == "" {
		msg := guangYaString(body["error_description"])
		if msg == "" {
			msg = guangYaString(body["error"])
		}
		if msg == "" {
			msg = fmt.Sprintf("HTTP %d", resp.StatusCode)
		}
		return nil, fmt.Errorf("光鸭获取登录二维码失败: %s", msg)
	}

	expiresIn := guangYaInt64(body["expires_in"])
	if expiresIn <= 0 {
		expiresIn = 120
	}
	interval := guangYaInt64(body["interval"])
	if interval <= 0 {
		interval = 2
	}
	qrContent := verificationURIComplete
	if qrContent == "" {
		qrContent = verificationURL
	}
	now := time.Now()
	return &QRSession{
		Provider:  "guangya",
		SessionID: deviceCode,
		QRContent: qrContent,
		ImageURL:  qrContent,
		Extra: map[string]string{
			"userCode":        userCode,
			"verificationUrl": verificationURL,
			"interval":        strconv.FormatInt(interval, 10),
		},
		CreatedAt: now,
		ExpiresAt: now.Add(time.Duration(expiresIn) * time.Second),
	}, nil
}

// PollQRLogin 轮询光鸭设备码授权状态。
func (d *GuangYaDriver) PollQRLogin(ctx context.Context, sess *QRSession) (*QRPollResult, error) {
	if sess == nil || strings.TrimSpace(sess.SessionID) == "" {
		return nil, fmt.Errorf("光鸭扫码会话无效")
	}
	bodyBytes, _ := json.Marshal(map[string]string{
		"client_id":   guangYaClientID,
		"grant_type":  guangYaDeviceGrant,
		"device_code": strings.TrimSpace(sess.SessionID),
	})
	authHost := d.getAuthHost()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, authHost+"/v1/auth/token", bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, fmt.Errorf("构造光鸭轮询请求失败: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := d.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求光鸭扫码状态失败: %w", err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("读取光鸭扫码状态响应失败: %w", err)
	}
	var body map[string]any
	if err := json.Unmarshal(raw, &body); err != nil {
		return nil, fmt.Errorf("光鸭扫码状态响应不是合法 JSON（状态码 %d）", resp.StatusCode)
	}

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		accessToken := guangYaString(body["access_token"])
		refreshToken := guangYaString(body["refresh_token"])
		if accessToken == "" || refreshToken == "" {
			return nil, fmt.Errorf("光鸭扫码确认成功但缺少令牌字段")
		}
		tokens := GuangYaTokens{
			AccessToken:  accessToken,
			RefreshToken: refreshToken,
			DeviceID:     generateGuangYaDeviceID(),
		}
		credBytes, _ := json.Marshal(tokens)
		uid, _ := d.ParseUID(string(credBytes))
		return &QRPollResult{
			Status:     "confirmed",
			Credential: string(credBytes),
			UID:        uid,
			Label:      uid,
			Message:    "光鸭云盘登录成功",
		}, nil
	}

	errCode := guangYaString(body["error"])
	switch errCode {
	case "authorization_pending", "slow_down":
		return &QRPollResult{Status: "waiting", Message: "等待手机确认授权"}, nil
	case "expired_token", "access_denied":
		return &QRPollResult{Status: "expired", Message: "二维码已过期或已拒绝授权"}, nil
	default:
		msg := guangYaString(body["error_description"])
		if msg == "" {
			msg = errCode
		}
		if msg == "" {
			msg = fmt.Sprintf("HTTP %d", resp.StatusCode)
		}
		return &QRPollResult{Status: "error", Message: fmt.Sprintf("光鸭扫码失败: %s", msg)}, nil
	}
}

// ConfirmQRLogin 光鸭设备码登录无需二次确认，直接返回 nil。
func (d *GuangYaDriver) ConfirmQRLogin(_ context.Context, _ *QRSession, _ map[string]any) error {
	return nil
}

// ListDir 分页列出光鸭目录内容（走 F07a 共享限速队列，scan-read 优先级）。
func (d *GuangYaDriver) ListDir(ctx context.Context, cred string, dirID string, page PageReq) (*DirPage, error) {
	pageSize := page.Limit
	if pageSize <= 0 {
		pageSize = defaultGuangYaPageSize
	}
	if pageSize > 500 {
		pageSize = 500
	}
	pageIndex := 0
	if page.Cursor != "" {
		if parsed, err := strconv.Atoi(page.Cursor); err == nil && parsed >= 0 {
			pageIndex = parsed
		}
	} else if page.Offset > 0 {
		pageIndex = page.Offset / pageSize
	}

	data, err := d.postAPI(ctx, cred, "/userres/v1/file/get_file_list", map[string]any{
		"parentId":  strings.TrimSpace(dirID),
		"page":      pageIndex,
		"pageSize":  pageSize,
		"orderBy":   3,
		"sortType":  1,
		"fileTypes": []any{},
	}, guangYaPriorityScanRead)
	if err != nil {
		return nil, err
	}

	list := guangYaSlice(guangYaMap(data)["list"])
	items := make([]Entry, 0, len(list))
	for _, raw := range list {
		m := guangYaMap(raw)
		if m == nil {
			continue
		}
		items = append(items, Entry{
			FileID:    guangYaString(m["fileId"]),
			ParentID:  guangYaString(m["parentId"]),
			Name:      guangYaString(m["fileName"]),
			IsDir:     guangYaInt64(m["resType"]) == 2,
			SizeBytes: guangYaInt64(m["fileSize"]),
		})
	}
	hasMore := len(list) >= pageSize
	nextCursor := ""
	if hasMore {
		nextCursor = strconv.Itoa(pageIndex + 1)
	}
	return &DirPage{
		Items:      items,
		Total:      len(items),
		HasMore:    hasMore,
		NextCursor: nextCursor,
	}, nil
}

// Mkdir 在指定父目录下查找或新建目录（受 F07b 同账号写互斥锁保护）。
func (d *GuangYaDriver) Mkdir(ctx context.Context, cred string, parentID, name string) (string, error) {
	accountKey, _, err := d.resolveAccount(cred)
	if err != nil {
		return "", err
	}
	var createdID string
	err = d.withAccountWriteLock(ctx, accountKey, func(lockCtx context.Context) error {
		// 先查重，避免同父目录下产生重复同名文件夹
		cursor := ""
		for guard := 0; guard < 20; guard++ {
			dp, listErr := d.ListDir(lockCtx, cred, parentID, PageReq{Limit: defaultGuangYaPageSize, Cursor: cursor})
			if listErr != nil {
				return listErr
			}
			for _, it := range dp.Items {
				if it.IsDir && it.Name == name && it.FileID != "" {
					createdID = it.FileID
					return nil
				}
			}
			if !dp.HasMore || dp.NextCursor == "" {
				break
			}
			cursor = dp.NextCursor
		}

		data, apiErr := d.postAPI(lockCtx, cred, "/nd.bizuserres.s/v1/file/create_dir", map[string]any{
			"parentId": strings.TrimSpace(parentID),
			"dirName":  name,
		}, guangYaPriorityWrite)
		if apiErr != nil {
			return apiErr
		}
		fileID := guangYaString(guangYaMap(data)["fileId"])
		if fileID == "" {
			return fmt.Errorf("光鸭创建目录失败：响应缺少 data.fileId")
		}
		createdID = fileID
		return nil
	})
	return createdID, err
}

// Move 批量移动文件至目标目录（受 F07b 同账号写互斥锁保护）。
func (d *GuangYaDriver) Move(ctx context.Context, cred string, fileIDs []string, targetDirID string) error {
	if len(fileIDs) == 0 {
		return nil
	}
	accountKey, _, err := d.resolveAccount(cred)
	if err != nil {
		return err
	}
	return d.withAccountWriteLock(ctx, accountKey, func(lockCtx context.Context) error {
		_, apiErr := d.postAPI(lockCtx, cred, "/nd.bizuserres.s/v1/file/move_file", map[string]any{
			"fileIds":  fileIDs,
			"parentId": strings.TrimSpace(targetDirID),
		}, guangYaPriorityWrite)
		return apiErr
	})
}

// Rename 重命名文件或目录（受 F07b 同账号写互斥锁保护）。
func (d *GuangYaDriver) Rename(ctx context.Context, cred string, fileID, newName string) error {
	accountKey, _, err := d.resolveAccount(cred)
	if err != nil {
		return err
	}
	return d.withAccountWriteLock(ctx, accountKey, func(lockCtx context.Context) error {
		_, apiErr := d.postAPI(lockCtx, cred, "/nd.bizuserres.s/v1/file/rename", map[string]any{
			"fileId":  strings.TrimSpace(fileID),
			"newName": newName,
		}, guangYaPriorityWrite)
		return apiErr
	})
}

// Delete 批量删除文件或目录（受 F07b 同账号写互斥锁保护）。
func (d *GuangYaDriver) Delete(ctx context.Context, cred string, fileIDs []string) error {
	if len(fileIDs) == 0 {
		return nil
	}
	accountKey, _, err := d.resolveAccount(cred)
	if err != nil {
		return err
	}
	return d.withAccountWriteLock(ctx, accountKey, func(lockCtx context.Context) error {
		_, apiErr := d.postAPI(lockCtx, cred, "/nd.bizuserres.s/v1/file/delete_file", map[string]any{
			"fileIds": fileIDs,
		}, guangYaPriorityWrite)
		return apiErr
	})
}

// TransferShare 转存光鸭分享链到目标目录（受 F07b 同账号写互斥锁保护）。
func (d *GuangYaDriver) TransferShare(ctx context.Context, cred string, req ShareTransferReq) (*TransferResult, error) {
	shareID, urlCode, ok := parseGuangYaShareURL(req.ShareURL)
	if !ok {
		if strings.TrimSpace(req.ShareCode) != "" {
			shareID = strings.TrimSpace(req.ShareCode)
		} else {
			return nil, fmt.Errorf("光鸭分享链接格式无效：%s", req.ShareURL)
		}
	}
	code := strings.TrimSpace(req.Password)
	if code == "" {
		code = urlCode
	}

	accountKey, _, err := d.resolveAccount(cred)
	if err != nil {
		return nil, err
	}

	var result *TransferResult
	err = d.withAccountWriteLock(ctx, accountKey, func(lockCtx context.Context) error {
		tokenData, top, apiErr := d.postAPIWithEnvelope(lockCtx, cred, "/userres/v1/get_share_access_token", map[string]any{
			"shareId": shareID,
			"code":    code,
		}, guangYaPriorityRead)
		if apiErr != nil {
			return apiErr
		}
		shareToken := guangYaString(guangYaMap(tokenData)["accessToken"])
		if shareToken == "" {
			shareToken = guangYaString(top["access_token"])
		}
		if shareToken == "" {
			return fmt.Errorf("光鸭获取分享令牌失败：响应缺少 data.accessToken")
		}

		// 游标翻页列全分享根目录
		var fileIDs []string
		var cursor int64
		hasCursor := false
		for page := 0; page < guangYaMaxSharePages; page++ {
			body := map[string]any{
				"pageSize":    defaultGuangYaPageSize,
				"accessToken": shareToken,
				"orderBy":     0,
				"sortType":    0,
				"parentId":    "",
			}
			if hasCursor {
				body["cursor"] = cursor
			}
			listData, listErr := d.postAPI(lockCtx, cred, "/userres/v1/get_share_page_files_list", body, guangYaPriorityRead)
			if listErr != nil {
				return listErr
			}
			listMap := guangYaMap(listData)
			list := guangYaSlice(listMap["list"])
			for _, raw := range list {
				if id := guangYaString(guangYaMap(raw)["fileId"]); id != "" {
					fileIDs = append(fileIDs, id)
				}
			}
			nextCursor := guangYaInt64(listMap["cursor"])
			hasMoreVal, hasMoreExists := listMap["hasMore"].(bool)
			if len(list) == 0 || nextCursor <= 0 || (hasCursor && nextCursor == cursor) || (hasMoreExists && !hasMoreVal) {
				break
			}
			if page == guangYaMaxSharePages-1 {
				return fmt.Errorf("光鸭分享目录超过 %d 页仍未列完，拒绝只转存一部分", guangYaMaxSharePages)
			}
			cursor = nextCursor
			hasCursor = true
		}

		if len(fileIDs) == 0 {
			return fmt.Errorf("光鸭分享当前没有可见文件，可能需后台审核完成或已失效")
		}

		restoreData, restoreErr := d.postAPI(lockCtx, cred, "/userres/v1/restore_share", map[string]any{
			"accessToken": shareToken,
			"fileIds":     fileIDs,
			"parentId":    strings.TrimSpace(req.TargetDirID),
		}, guangYaPriorityWrite)
		if restoreErr != nil {
			return restoreErr
		}
		taskID := guangYaString(guangYaMap(restoreData)["taskId"])
		if taskID == "" {
			return fmt.Errorf("光鸭转存分享失败：响应缺少 data.taskId")
		}
		result = &TransferResult{
			TaskID:   taskID,
			FileIDs:  fileIDs,
			Message:  "光鸭分享转存任务已提交",
			RawState: "running",
		}
		return nil
	})
	return result, err
}

// AddOfflineMagnet 提交光鸭磁力/ed2k 离线下载任务（受 F07b 同账号写互斥锁保护）。
func (d *GuangYaDriver) AddOfflineMagnet(ctx context.Context, cred string, req MagnetReq) (*OfflineTask, error) {
	rawURL := strings.TrimSpace(req.URL)
	if rawURL == "" {
		return nil, fmt.Errorf("离线下载链接不能为空")
	}
	accountKey, _, err := d.resolveAccount(cred)
	if err != nil {
		return nil, err
	}

	var task *OfflineTask
	err = d.withAccountWriteLock(ctx, accountKey, func(lockCtx context.Context) error {
		resolved, resErr := d.postAPI(lockCtx, cred, "/cloudcollection/v1/resolve_res", map[string]any{
			"url": rawURL,
		}, guangYaPriorityRead)
		if resErr != nil {
			return resErr
		}
		resMap := guangYaMap(resolved)
		targetURL := guangYaString(resMap["url"])
		if targetURL == "" {
			targetURL = rawURL
		}
		newName := "offline"
		var fileIndexes []int
		if bt := guangYaMap(resMap["btResInfo"]); bt != nil {
			if name := guangYaString(bt["fileName"]); name != "" {
				newName = name
			}
			excluded := make(map[int]bool)
			for _, ex := range guangYaSlice(bt["excludeIndices"]) {
				excluded[int(guangYaInt64(ex))] = true
			}
			seen := make(map[int]bool)
			for _, idx := range flattenGuangYaBTIndexes(guangYaSlice(bt["subfiles"]), 1) {
				if excluded[idx] || seen[idx] {
					continue
				}
				seen[idx] = true
				fileIndexes = append(fileIndexes, idx)
			}
		}

		payload := map[string]any{
			"url":      targetURL,
			"parentId": strings.TrimSpace(req.TargetDirID),
			"newName":  newName,
		}
		if len(fileIndexes) > 0 {
			payload["fileIndexes"] = fileIndexes
		}
		created, createErr := d.postAPI(lockCtx, cred, "/cloudcollection/v1/create_task", payload, guangYaPriorityWrite)
		if createErr != nil {
			return createErr
		}
		taskID := guangYaString(guangYaMap(created)["taskId"])
		if taskID == "" {
			return fmt.Errorf("光鸭创建离线任务失败：响应缺少 data.taskId")
		}
		task = &OfflineTask{
			TaskID:  taskID,
			Status:  "queued",
			Message: "光鸭离线任务已提交",
		}
		return nil
	})
	return task, err
}

// ProbeSpace 查询光鸭云盘总容量与已用容量。
func (d *GuangYaDriver) ProbeSpace(ctx context.Context, cred string) (*SpaceInfo, error) {
	data, err := d.postAPI(ctx, cred, "/assets/v1/get_assets", map[string]any{}, guangYaPriorityRead)
	if err != nil {
		return nil, err
	}
	m := guangYaMap(data)
	total := guangYaInt64(m["totalSpaceSize"])
	used := guangYaInt64(m["usedSpaceSize"])
	if total <= 0 {
		return nil, fmt.Errorf("光鸭容量响应无效：totalSpaceSize=%d", total)
	}
	return &SpaceInfo{
		TotalBytes: total,
		UsedBytes:  used,
	}, nil
}

// WithAccountWriteLock 暴露 F07b 同账号写互斥锁供上层编排与并发测试直接调用。
func (d *GuangYaDriver) WithAccountWriteLock(ctx context.Context, accountKey string, fn func(context.Context) error) error {
	return d.withAccountWriteLock(ctx, accountKey, fn)
}

// ── F07a 请求限速排队 / F07b 写互斥 / F07c 401 刷新代次 CAS ─────────────────────

type guangYaPriority int

const (
	guangYaPriorityWrite guangYaPriority = iota
	guangYaPriorityRead
	guangYaPriorityScanRead
)

type guangYaWriteLockContextKey struct{}

type guangYaWriteLock struct {
	ch chan struct{}
}

func (d *GuangYaDriver) getWriteLock(accountKey string) *guangYaWriteLock {
	d.mu.Lock()
	defer d.mu.Unlock()
	l, ok := d.writeLocks[accountKey]
	if !ok {
		l = &guangYaWriteLock{ch: make(chan struct{}, 1)}
		d.writeLocks[accountKey] = l
	}
	return l
}

// withAccountWriteLock F07b：确保同一光鸭账号的写任务严格串行，支持重入与 ctx 取消。
func (d *GuangYaDriver) withAccountWriteLock(ctx context.Context, accountKey string, fn func(context.Context) error) error {
	key := strings.TrimSpace(accountKey)
	if key == "" {
		return fmt.Errorf("光鸭写互斥锁缺少账号标识")
	}
	if held, _ := ctx.Value(guangYaWriteLockContextKey{}).(map[string]bool); held != nil && held[key] {
		return fn(ctx)
	}
	lock := d.getWriteLock(key)
	select {
	case lock.ch <- struct{}{}:
		defer func() { <-lock.ch }()
	case <-ctx.Done():
		return fmt.Errorf("等待光鸭账号写互斥锁超时或被取消: %w", ctx.Err())
	}

	nextHeld := make(map[string]bool)
	if held, _ := ctx.Value(guangYaWriteLockContextKey{}).(map[string]bool); held != nil {
		for k, v := range held {
			nextHeld[k] = v
		}
	}
	nextHeld[key] = true
	return fn(context.WithValue(ctx, guangYaWriteLockContextKey{}, nextHeld))
}

type guangYaQueuedReq struct {
	priority guangYaPriority
	ctx      context.Context
	run      func()
	granted  chan error
}

type guangYaScheduler struct {
	mu              sync.Mutex
	queue           []*guangYaQueuedReq
	running         bool
	lastStartedAt   time.Time
	cooldownUntil   time.Time
	writesSinceScan int
	minInterval     time.Duration
}

func (d *GuangYaDriver) getScheduler(accountKey string) *guangYaScheduler {
	d.mu.Lock()
	defer d.mu.Unlock()
	s, ok := d.schedulers[accountKey]
	if !ok {
		s = &guangYaScheduler{minInterval: d.minInterval}
		d.schedulers[accountKey] = s
	}
	return s
}

// scheduleRequest F07a：同账号共享限速队列，写优先但每 3 次写让出 1 次读防饿死，429 自动退避。
func (d *GuangYaDriver) scheduleRequest(ctx context.Context, accountKey string, priority guangYaPriority, op func() (*http.Response, []byte, error)) (*http.Response, []byte, error) {
	s := d.getScheduler(accountKey)
	item := &guangYaQueuedReq{
		priority: priority,
		ctx:      ctx,
		granted:  make(chan error, 1),
	}
	var (
		resp *http.Response
		body []byte
		err  error
	)
	done := make(chan struct{})
	item.run = func() {
		defer close(done)
		resp, body, err = op()
		if resp != nil && resp.StatusCode == http.StatusTooManyRequests {
			cooldown := parseGuangYaRetryAfter(resp.Header.Get("Retry-After"))
			s.mu.Lock()
			if cooldown <= 0 {
				cooldown = s.minInterval
			}
			until := time.Now().Add(cooldown)
			if until.After(s.cooldownUntil) {
				s.cooldownUntil = until
			}
			s.mu.Unlock()
		}
	}

	s.mu.Lock()
	s.queue = append(s.queue, item)
	shouldStart := !s.running
	if shouldStart {
		s.running = true
		go s.drain()
	}
	s.mu.Unlock()

	select {
	case grantErr := <-item.granted:
		if grantErr != nil {
			return nil, nil, grantErr
		}
		<-done
		return resp, body, err
	case <-ctx.Done():
		return nil, nil, fmt.Errorf("光鸭限速队列等待被取消: %w", ctx.Err())
	}
}

func (s *guangYaScheduler) drain() {
	for {
		s.mu.Lock()
		if len(s.queue) == 0 {
			s.running = false
			s.mu.Unlock()
			return
		}
		req := s.takeNextLocked()
		readyAt := s.cooldownUntil
		if !s.lastStartedAt.IsZero() {
			nextSlot := s.lastStartedAt.Add(s.minInterval)
			if nextSlot.After(readyAt) {
				readyAt = nextSlot
			}
		}
		s.mu.Unlock()

		if req.ctx.Err() != nil {
			req.granted <- req.ctx.Err()
			continue
		}

		if wait := time.Until(readyAt); wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-timer.C:
			case <-req.ctx.Done():
				timer.Stop()
				req.granted <- req.ctx.Err()
				continue
			}
		}

		// 等待期间可能被其他并发请求写入新的 cooldown，再检查一次
		s.mu.Lock()
		extra := time.Until(s.cooldownUntil)
		if extra <= 0 {
			s.lastStartedAt = time.Now()
		}
		s.mu.Unlock()
		if extra > 0 {
			timer := time.NewTimer(extra)
			select {
			case <-timer.C:
			case <-req.ctx.Done():
				timer.Stop()
				req.granted <- req.ctx.Err()
				continue
			}
			s.mu.Lock()
			s.lastStartedAt = time.Now()
			s.mu.Unlock()
		}

		req.granted <- nil
		req.run()
	}
}

func (s *guangYaScheduler) takeNextLocked() *guangYaQueuedReq {
	writeIdx := -1
	readIdx := -1
	for i, r := range s.queue {
		if r.priority == guangYaPriorityWrite && writeIdx == -1 {
			writeIdx = i
		}
		if r.priority != guangYaPriorityWrite && readIdx == -1 {
			readIdx = i
		}
	}
	pick := 0
	if readIdx != -1 && (writeIdx == -1 || s.writesSinceScan >= guangYaWritesBeforeRead) {
		pick = readIdx
		s.writesSinceScan = 0
	} else if writeIdx != -1 {
		pick = writeIdx
		s.writesSinceScan++
	} else {
		pick = readIdx
		s.writesSinceScan = 0
	}
	selected := s.queue[pick]
	s.queue = append(s.queue[:pick], s.queue[pick+1:]...)
	return selected
}

func parseGuangYaRetryAfter(raw string) time.Duration {
	v := strings.TrimSpace(raw)
	if v == "" {
		return 0
	}
	if sec, err := strconv.ParseFloat(v, 64); err == nil && !math.IsNaN(sec) && sec > 0 {
		d := time.Duration(sec * float64(time.Second))
		if d > guangYaMaxCooldown {
			return guangYaMaxCooldown
		}
		return d
	}
	if ts, err := http.ParseTime(v); err == nil {
		if d := time.Until(ts); d > 0 {
			if d > guangYaMaxCooldown {
				return guangYaMaxCooldown
			}
			return d
		}
	}
	return 0
}

type guangYaAuthState struct {
	mu      sync.Mutex
	gen     uint64
	initial GuangYaTokens
	tokens  GuangYaTokens
}

func (d *GuangYaDriver) resolveAccount(cred string) (string, GuangYaTokens, error) {
	tokens, err := parseGuangYaTokens(cred)
	if err != nil {
		return "", GuangYaTokens{}, err
	}
	if tokens.AccessToken == "" && tokens.RefreshToken == "" {
		return "", GuangYaTokens{}, fmt.Errorf("%w: 缺少光鸭访问令牌与刷新令牌", ErrAuthExpired)
	}
	if tokens.DeviceID == "" {
		tokens.DeviceID = generateGuangYaDeviceID()
	}
	if uid, ok := d.ParseUID(cred); ok {
		return uid, tokens, nil
	}
	sum := sha256.Sum256([]byte(tokens.RefreshToken + "|" + tokens.AccessToken))
	return "gy_" + hex.EncodeToString(sum[:8]), tokens, nil
}

func (d *GuangYaDriver) currentAuthTokens(accountKey string, supplied GuangYaTokens) (GuangYaTokens, uint64) {
	d.mu.Lock()
	state, ok := d.authStates[accountKey]
	if !ok {
		state = &guangYaAuthState{
			gen:     1,
			initial: supplied,
			tokens:  supplied,
		}
		d.authStates[accountKey] = state
		d.mu.Unlock()
		return supplied, 1
	}
	d.mu.Unlock()

	state.mu.Lock()
	defer state.mu.Unlock()
	// 始终以内存权威最新令牌为准，禁止普通调用方凭历史旧令牌（如 v1->v2->v3 中的 v2）反向覆盖回退；
	// 重登/换号需显式调用 ResetAuthTokens。
	return state.tokens, state.gen
}

// refreshTokensCAS F07c：同账号 401 刷新互斥 + 代次 CAS，并发过期请求仅触发 1 次刷新。
func (d *GuangYaDriver) refreshTokensCAS(ctx context.Context, accountKey string, usedGen uint64, usedTokens GuangYaTokens) (GuangYaTokens, uint64, error) {
	d.mu.Lock()
	state, ok := d.authStates[accountKey]
	if !ok {
		state = &guangYaAuthState{gen: usedGen, initial: usedTokens, tokens: usedTokens}
		d.authStates[accountKey] = state
	}
	d.mu.Unlock()

	state.mu.Lock()
	// 代次已推进或令牌已变更，说明其他并发请求已完成刷新，直接复用最新令牌
	if state.gen != usedGen || !sameGuangYaTokens(state.tokens, usedTokens) {
		curTokens := state.tokens
		curGen := state.gen
		state.mu.Unlock()
		return curTokens, curGen, nil
	}
	if strings.TrimSpace(state.tokens.RefreshToken) == "" {
		curGen := state.gen
		state.mu.Unlock()
		return GuangYaTokens{}, curGen, fmt.Errorf("%w: 光鸭缺少 refreshToken，无法续期", ErrAuthExpired)
	}

	refreshed, err := d.exchangeRefreshToken(ctx, accountKey, state.tokens)
	if err != nil {
		curGen := state.gen
		state.mu.Unlock()
		return GuangYaTokens{}, curGen, err
	}
	state.tokens = refreshed
	state.gen++
	newGen := state.gen
	state.mu.Unlock()

	d.mu.Lock()
	cb := d.onTokensRefreshed
	d.mu.Unlock()
	if cb != nil {
		cb(accountKey, refreshed)
	}
	return refreshed, newGen, nil
}

func isGuangYaRefreshAuthExpired(statusCode int, body map[string]any) bool {
	if statusCode != http.StatusBadRequest && statusCode != http.StatusUnauthorized && statusCode != http.StatusForbidden {
		return false
	}
	errCode := strings.ToLower(strings.TrimSpace(guangYaString(body["error"])))
	switch errCode {
	case "invalid_grant", "invalid_token", "expired_token", "unauthorized", "unauthorized_client":
		return true
	}
	if envCode, hasCode := parseGuangYaEnvelopeCode(body["code"]); hasCode && guangYaAuthExpiredCodes[envCode] {
		return true
	}
	desc := guangYaString(body["error_description"])
	msg := guangYaString(body["msg"])
	return guangYaTokenExpiredTextRe.MatchString(desc) || guangYaTokenExpiredTextRe.MatchString(msg)
}

func (d *GuangYaDriver) exchangeRefreshToken(ctx context.Context, accountKey string, current GuangYaTokens) (GuangYaTokens, error) {
	payload, _ := json.Marshal(map[string]string{
		"client_id":     guangYaClientID,
		"grant_type":    "refresh_token",
		"refresh_token": current.RefreshToken,
	})
	authHost := d.getAuthHost()
	resp, raw, err := d.scheduleRequest(ctx, accountKey, guangYaPriorityWrite, func() (*http.Response, []byte, error) {
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, authHost+"/v1/auth/token", bytes.NewReader(payload))
		if reqErr != nil {
			return nil, nil, reqErr
		}
		req.Header.Set("Content-Type", "application/json")
		r, doErr := d.httpClient.Do(req)
		if doErr != nil {
			return nil, nil, doErr
		}
		defer r.Body.Close()
		b, readErr := io.ReadAll(r.Body)
		return r, b, readErr
	})
	if err != nil {
		return GuangYaTokens{}, fmt.Errorf("光鸭刷新令牌网络失败: %w", err)
	}

	var body map[string]any
	if err := json.Unmarshal(raw, &body); err != nil {
		// 非 JSON 响应（如 5xx/429/HTML 网关错误页）属于临时故障，绝不包装 ErrAuthExpired 误冻结账号
		return GuangYaTokens{}, fmt.Errorf("光鸭刷新响应不是合法 JSON（HTTP %d），请稍后重试", resp.StatusCode)
	}
	accessToken := guangYaString(body["access_token"])
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || accessToken == "" {
		errMsg := guangYaString(body["error"])
		desc := guangYaString(body["error_description"])
		if isGuangYaRefreshAuthExpired(resp.StatusCode, body) {
			return GuangYaTokens{}, fmt.Errorf("%w: 光鸭刷新令牌失败（HTTP %d %s %s）", ErrAuthExpired, resp.StatusCode, errMsg, desc)
		}
		return GuangYaTokens{}, fmt.Errorf("光鸭刷新令牌临时失败（HTTP %d %s %s）", resp.StatusCode, errMsg, desc)
	}
	nextRefresh := guangYaString(body["refresh_token"])
	if nextRefresh == "" {
		nextRefresh = current.RefreshToken
	}
	return GuangYaTokens{
		AccessToken:  accessToken,
		RefreshToken: nextRefresh,
		DeviceID:     current.DeviceID,
	}, nil
}

// ── HTTP 请求封装 ──────────────────────────────────────────────────────────────

func (d *GuangYaDriver) postAPI(ctx context.Context, cred, path string, body map[string]any, priority guangYaPriority) (any, error) {
	data, _, err := d.postAPIWithEnvelope(ctx, cred, path, body, priority)
	return data, err
}

func (d *GuangYaDriver) postAPIWithEnvelope(ctx context.Context, cred, path string, body map[string]any, priority guangYaPriority) (any, map[string]any, error) {
	accountKey, supplied, err := d.resolveAccount(cred)
	if err != nil {
		return nil, nil, err
	}
	tokens, gen := d.currentAuthTokens(accountKey, supplied)
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, nil, fmt.Errorf("序列化光鸭请求体失败: %w", err)
	}

	for attempt := 0; attempt < 2; attempt++ {
		usedTokens := tokens
		usedGen := gen
		apiHost := d.getAPIHost()
		resp, raw, reqErr := d.scheduleRequest(ctx, accountKey, priority, func() (*http.Response, []byte, error) {
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, apiHost+path, bytes.NewReader(payload))
			if err != nil {
				return nil, nil, err
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+usedTokens.AccessToken)
			req.Header.Set("Did", usedTokens.DeviceID)
			req.Header.Set("Dt", "4")
			r, doErr := d.httpClient.Do(req)
			if doErr != nil {
				return nil, nil, doErr
			}
			defer r.Body.Close()
			b, readErr := io.ReadAll(r.Body)
			return r, b, readErr
		})
		if reqErr != nil {
			return nil, nil, fmt.Errorf("请求光鸭接口 %s 失败: %w", path, reqErr)
		}

		var top map[string]any
		_ = json.Unmarshal(raw, &top)
		if top == nil {
			top = map[string]any{}
		}
		code, hasCode := parseGuangYaEnvelopeCode(top["code"])
		isOKHTTP := resp.StatusCode >= 200 && resp.StatusCode < 300
		authExpired := resp.StatusCode == http.StatusUnauthorized || (isOKHTTP && hasCode && guangYaAuthExpiredCodes[code])
		if authExpired {
			if attempt == 1 {
				return nil, top, fmt.Errorf("%w: 光鸭接口 %s 刷新后仍返回鉴权失效", ErrAuthExpired, path)
			}
			nextTokens, nextGen, refreshErr := d.refreshTokensCAS(ctx, accountKey, usedGen, usedTokens)
			if refreshErr != nil {
				return nil, top, refreshErr
			}
			tokens = nextTokens
			gen = nextGen
			continue
		}

		msg := guangYaString(top["msg"])
		if isOKHTTP && (!hasCode || code == 0) && (msg == "" || strings.EqualFold(msg, "success") || strings.EqualFold(msg, "ok")) {
			return top["data"], top, nil
		}
		if hasCode && code != 0 {
			return nil, top, fmt.Errorf("光鸭接口 %s 返回错误（HTTP %d，错误码 %d）：%s", path, resp.StatusCode, code, msg)
		}
		return nil, top, fmt.Errorf("光鸭接口 %s 返回错误（HTTP %d）：%s", path, resp.StatusCode, msg)
	}
	return nil, nil, fmt.Errorf("%w: 光鸭接口 %s 鉴权失败", ErrAuthExpired, path)
}

func (d *GuangYaDriver) getAuthHost() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.authHost
}

func (d *GuangYaDriver) getAPIHost() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.apiHost
}

// ── 辅助函数 ──────────────────────────────────────────────────────────────────

func parseGuangYaTokens(raw string) (GuangYaTokens, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return GuangYaTokens{}, fmt.Errorf("%w: 光鸭凭据为空", ErrAuthExpired)
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(trimmed), &m); err != nil {
		return GuangYaTokens{}, fmt.Errorf("光鸭凭据不是合法 JSON")
	}
	accessToken := guangYaString(m["accessToken"])
	if accessToken == "" {
		accessToken = guangYaString(m["access_token"])
	}
	refreshToken := guangYaString(m["refreshToken"])
	if refreshToken == "" {
		refreshToken = guangYaString(m["refresh_token"])
	}
	deviceID := guangYaString(m["deviceId"])
	if deviceID == "" {
		deviceID = guangYaString(m["device_id"])
	}
	return GuangYaTokens{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
		DeviceID:     deviceID,
	}, nil
}

func sameGuangYaTokens(a, b GuangYaTokens) bool {
	return a.AccessToken == b.AccessToken && a.RefreshToken == b.RefreshToken && a.DeviceID == b.DeviceID
}

func generateGuangYaDeviceID() string {
	buf := make([]byte, 16)
	_, _ = rand.Read(buf)
	return hex.EncodeToString(buf)
}

func parseGuangYaShareURL(raw string) (shareID string, code string, ok bool) {
	noFrag := strings.Split(strings.TrimSpace(raw), "#")[0]
	match := guangYaShareURLRe.FindStringSubmatch(noFrag)
	if len(match) < 2 || match[1] == "" {
		return "", "", false
	}
	shareID = match[1]
	if idx := strings.IndexByte(noFrag, '?'); idx >= 0 {
		q, err := url.ParseQuery(noFrag[idx+1:])
		if err == nil {
			code = q.Get("pwd")
			if code == "" {
				code = q.Get("code")
			}
			if code == "" {
				code = q.Get("password")
			}
		}
	}
	return shareID, code, true
}

func parseGuangYaEnvelopeCode(v any) (int, bool) {
	switch val := v.(type) {
	case float64:
		return int(val), true
	case int:
		return val, true
	case string:
		t := strings.TrimSpace(val)
		if t == "" {
			return 0, false
		}
		n, err := strconv.Atoi(t)
		if err != nil {
			return 0, false
		}
		return n, true
	default:
		return 0, false
	}
}

func flattenGuangYaBTIndexes(subfiles []any, depth int) []int {
	if depth > 6 {
		return nil
	}
	var indexes []int
	for _, raw := range subfiles {
		m := guangYaMap(raw)
		if m == nil {
			continue
		}
		isDir := m["isDir"] == true || guangYaInt64(m["isDir"]) == 1
		children := guangYaSlice(m["subfiles"])
		if isDir || len(children) > 0 {
			indexes = append(indexes, flattenGuangYaBTIndexes(children, depth+1)...)
			continue
		}
		// protobuf JSON 可能省略 uint32 的零值，缺省 fileIndex 按 0 处理
		idx := 0
		if v, exists := m["fileIndex"]; exists && v != nil {
			parsed := guangYaInt64(v)
			if parsed < 0 {
				continue
			}
			idx = int(parsed)
		}
		indexes = append(indexes, idx)
	}
	return indexes
}

func guangYaMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func guangYaSlice(v any) []any {
	s, _ := v.([]any)
	return s
}

func guangYaString(v any) string {
	switch val := v.(type) {
	case string:
		return strings.TrimSpace(val)
	case float64:
		if math.IsNaN(val) || math.IsInf(val, 0) {
			return ""
		}
		return strconv.FormatInt(int64(val), 10)
	case json.Number:
		return strings.TrimSpace(val.String())
	case int:
		return strconv.Itoa(val)
	case int64:
		return strconv.FormatInt(val, 10)
	default:
		return ""
	}
}

func guangYaInt64(v any) int64 {
	switch val := v.(type) {
	case float64:
		if math.IsNaN(val) || math.IsInf(val, 0) {
			return 0
		}
		return int64(val)
	case int:
		return int64(val)
	case int64:
		return val
	case json.Number:
		if n, err := val.Int64(); err == nil {
			return n
		}
		if f, err := val.Float64(); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
			return int64(f)
		}
		return 0
	case string:
		t := strings.TrimSpace(val)
		if t == "" {
			return 0
		}
		if n, err := strconv.ParseInt(t, 10, 64); err == nil {
			return n
		}
		if f, err := strconv.ParseFloat(t, 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
			return int64(f)
		}
		return 0
	default:
		return 0
	}
}
