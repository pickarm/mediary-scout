package drives

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pickarm/mediary-scout/v2/internal/registry"
)

const (
	defaultTianyiWebHost  = "https://cloud.189.cn"
	defaultTianyiAPIHost  = "https://api.cloud.189.cn"
	defaultTianyiAuthHost = "https://open.e.189.cn"
	tianyiRootFolderID    = "-11"
	tianyiAppID           = "8025431004"
	tianyiQRClientType    = "10020"
	tianyiPCClientType    = "TELEPC"
	tianyiPCVersion       = "6.2"
	tianyiChannelID       = "web_cloud.189.cn"
	tianyiReturnURL       = "https://m.cloud.189.cn/zhuanti/2020/loginErrorPc/index.html"
	tianyiUserAgent       = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.88 Safari/537.36"
	tianyiMaxRedirectHops = 6
)

var (
	tianyiBigIntFieldRe = regexp.MustCompile(`"(id|fileId|shareId|taskId|targetFolderId|parentId|pId|shareDirFileId)"\s*:\s*(\d{16,})`)
	tianyiSessionDeadRe = regexp.MustCompile(`(?i)userSessionBO is null|InvalidSessionKey|会话失效|sessionKey invalid|check ip error`)
	tianyiLTRe          = regexp.MustCompile(`lt = "(.+?)"`)
	tianyiParamIDRe     = regexp.MustCompile(`paramId = "(.+?)"`)
	tianyiReqIDRe       = regexp.MustCompile(`reqId = "(.+?)"`)
	tianyiShareShortRe  = regexp.MustCompile(`cloud\.189\.cn/t/([0-9a-zA-Z]+)`)
	tianyiShareWebRe    = regexp.MustCompile(`cloud\.189\.cn/web/share\?[^#]*\bcode=([0-9a-zA-Z]+)`)
)

// TianyiCredential 天翼云盘会话凭据。
type TianyiCredential struct {
	SessionKey       string `json:"sessionKey"`
	AccessToken      string `json:"accessToken"`
	RefreshToken     string `json:"refreshToken"`
	FamilySessionKey string `json:"familySessionKey,omitempty"`
	LoginName        string `json:"loginName,omitempty"`
}

// TianyiRefreshCallback 天翼会话自愈后回调通知上层持久化新凭据。
type TianyiRefreshCallback func(uid string, creds TianyiCredential)

type tianyiItemMeta struct {
	Name     string
	IsFolder bool
}

type tianyiQRState struct {
	UUID      string     `json:"uuid"`
	EncryUUID string     `json:"encryuuid"`
	ParamID   string     `json:"paramId"`
	ReqID     string     `json:"reqId"`
	LT        string     `json:"lt"`
	AppID     string     `json:"appId"`
	Cookies   [][]string `json:"cookies"`
}

// TianyiDriver 天翼云盘活插件驱动（支持分享转存与扫码登录，不支持磁力离线）。
type TianyiDriver struct {
	httpClient          *http.Client
	webHost             string
	apiHost             string
	authHost            string
	noCachSeq           atomic.Uint64
	onCredentialRefresh TianyiRefreshCallback

	mu         sync.Mutex
	credStates map[string]*TianyiCredential
	itemCache  map[string]tianyiItemMeta
}

// NewTianyiDriver 创建天翼云盘驱动实例。
func NewTianyiDriver(httpClient *http.Client) *TianyiDriver {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 20 * time.Second}
	}
	return &TianyiDriver{
		httpClient: httpClient,
		webHost:    defaultTianyiWebHost,
		apiHost:    defaultTianyiAPIHost,
		authHost:   defaultTianyiAuthHost,
		credStates: make(map[string]*TianyiCredential),
		itemCache:  make(map[string]tianyiItemMeta),
	}
}

// SetBaseURLs 覆盖天翼各服务基地址（主要用于测试或代理）。
func (d *TianyiDriver) SetBaseURLs(webHost, apiHost, authHost string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if strings.TrimSpace(webHost) != "" {
		d.webHost = strings.TrimRight(strings.TrimSpace(webHost), "/")
	}
	if strings.TrimSpace(apiHost) != "" {
		d.apiHost = strings.TrimRight(strings.TrimSpace(apiHost), "/")
	}
	if strings.TrimSpace(authHost) != "" {
		d.authHost = strings.TrimRight(strings.TrimSpace(authHost), "/")
	}
}

// SetOnCredentialRefresh 设置会话自愈后持久化回调。
func (d *TianyiDriver) SetOnCredentialRefresh(cb TianyiRefreshCallback) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.onCredentialRefresh = cb
}

// Meta 返回天翼云盘品牌静态能力声明。
func (d *TianyiDriver) Meta() registry.DriveBrandMeta {
	return registry.DriveBrandMeta{
		Provider:               "tianyi",
		Label:                  "天翼云盘",
		AuthKind:               "token",
		ProvisionRootID:        tianyiRootFolderID,
		WriteScope:             "listed",
		SupportsMagnet:         false,
		SupportsQRConfirm:      true,
		ResourceProviderKinds:  []string{"pansou-tianyi"},
		RequiredCredentialKeys: []string{"sessionKey", "accessToken", "refreshToken"},
	}
}

// ParseUID 从 JSON 凭据 loginName 或裸账号标识提取天翼用户唯一标识。
func (d *TianyiDriver) ParseUID(credential string) (string, bool) {
	raw := strings.TrimSpace(credential)
	if raw == "" {
		return "", false
	}
	if strings.HasPrefix(raw, "{") {
		creds, err := parseTianyiCredential(raw)
		if err != nil {
			return "", false
		}
		if creds.LoginName != "" {
			return creds.LoginName, true
		}
		return "", false
	}
	return raw, true
}

// IsAuthError 判断是否为天翼会话失效错误。
func (d *TianyiDriver) IsAuthError(err error) bool {
	return errors.Is(err, ErrAuthExpired)
}

// StartQRLogin 发起天翼云盘 logbox OAuth2 扫码登录。
func (d *TianyiDriver) StartQRLogin(ctx context.Context) (*QRSession, error) {
	jar := make(map[string]string)
	q := url.Values{
		"appId":      {tianyiAppID},
		"clientType": {tianyiQRClientType},
		"returnURL":  {tianyiReturnURL},
		"timeStamp":  {strconv.FormatInt(time.Now().UnixMilli(), 10)},
	}
	webHost, _, authHost := d.getHosts()
	pageText, err := d.qrFollowGet(ctx, webHost+"/api/portal/unifyLoginForPC.action?"+q.Encode(), jar)
	if err != nil {
		return nil, err
	}
	lt := regexFirstGroup(pageText, tianyiLTRe)
	paramID := regexFirstGroup(pageText, tianyiParamIDRe)
	reqID := regexFirstGroup(pageText, tianyiReqIDRe)
	if lt == "" || paramID == "" || reqID == "" {
		return nil, fmt.Errorf("天翼扫码初始化失败：未解析到 lt/reqId/paramId")
	}

	form := url.Values{"appId": {tianyiAppID}}.Encode()
	_, raw, err := d.qrRequest(ctx, http.MethodPost, authHost+"/api/logbox/oauth2/getUUID.do", map[string]string{
		"Content-Type": "application/x-www-form-urlencoded",
	}, form, jar)
	if err != nil {
		return nil, fmt.Errorf("天翼获取扫码 UUID 失败: %w", err)
	}
	var uuidData map[string]any
	if err := json.Unmarshal(raw, &uuidData); err != nil {
		return nil, fmt.Errorf("天翼 getUUID 响应不是合法 JSON")
	}
	uuidStr := guangYaString(uuidData["uuid"])
	if uuidStr == "" {
		return nil, fmt.Errorf("天翼 getUUID 响应缺少 uuid 字段")
	}
	encryUUID := guangYaString(uuidData["encryuuid"])

	state := tianyiQRState{
		UUID:      uuidStr,
		EncryUUID: encryUUID,
		ParamID:   paramID,
		ReqID:     reqID,
		LT:        lt,
		AppID:     tianyiAppID,
		Cookies:   jarToSlice(jar),
	}
	stateJSON, _ := json.Marshal(state)
	now := time.Now()
	return &QRSession{
		Provider:  "tianyi",
		SessionID: uuidStr,
		QRContent: uuidStr,
		ImageURL:  uuidStr,
		Extra: map[string]string{
			"state": string(stateJSON),
		},
		CreatedAt: now,
		ExpiresAt: now.Add(3 * time.Minute),
	}, nil
}

// PollQRLogin 轮询天翼二维码状态，确认后自动兑换完整会话凭据。
func (d *TianyiDriver) PollQRLogin(ctx context.Context, sess *QRSession) (*QRPollResult, error) {
	if sess == nil || sess.Extra == nil || sess.Extra["state"] == "" {
		return nil, fmt.Errorf("天翼扫码会话无效")
	}
	var state tianyiQRState
	if err := json.Unmarshal([]byte(sess.Extra["state"]), &state); err != nil {
		return nil, fmt.Errorf("天翼扫码会话状态损坏: %w", err)
	}
	jar := sliceToJar(state.Cookies)
	_, _, authHost := d.getHosts()
	form := url.Values{
		"appId":      {state.AppID},
		"clientType": {tianyiQRClientType},
		"returnUrl":  {tianyiReturnURL},
		"paramId":    {state.ParamID},
		"uuid":       {state.UUID},
		"encryuuid":  {state.EncryUUID},
		"date":       {formatTianyiDate(time.Now())},
		"timeStamp":  {strconv.FormatInt(time.Now().UnixMilli(), 10)},
	}.Encode()
	_, raw, err := d.qrRequest(ctx, http.MethodPost, authHost+"/api/logbox/oauth2/qrcodeLoginState.do", map[string]string{
		"Content-Type": "application/x-www-form-urlencoded",
		"Referer":      authHost,
		"Reqid":        state.ReqID,
		"lt":           state.LT,
	}, form, jar)
	if err != nil {
		return nil, fmt.Errorf("请求天翼扫码状态失败: %w", err)
	}
	state.Cookies = jarToSlice(jar)
	if stateBytes, mErr := json.Marshal(state); mErr == nil {
		sess.Extra["state"] = string(stateBytes)
	}

	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return &QRPollResult{Status: "waiting", Message: "等待扫码"}, nil
	}
	statusCode := int(guangYaInt64(parsed["status"]))
	switch statusCode {
	case 0:
		redirectURL := guangYaString(parsed["redirectUrl"])
		if redirectURL == "" {
			return &QRPollResult{Status: "waiting", Message: "等待扫码确认"}, nil
		}
		creds, exErr := d.exchangeQRSession(ctx, redirectURL, jar)
		if exErr != nil {
			return &QRPollResult{Status: "error", Message: exErr.Error()}, nil
		}
		credBytes, _ := json.Marshal(creds)
		return &QRPollResult{
			Status:     "confirmed",
			Credential: string(credBytes),
			UID:        creds.LoginName,
			Label:      creds.LoginName,
			Message:    "天翼云盘登录成功",
		}, nil
	case -11002:
		return &QRPollResult{Status: "scanned", Message: "已扫码，请在手机端确认登录"}, nil
	case -11001:
		return &QRPollResult{Status: "expired", Message: "二维码已过期，请刷新重试"}, nil
	default:
		return &QRPollResult{Status: "waiting", Message: "等待扫码"}, nil
	}
}

// ConfirmQRLogin 天翼扫码在轮询确认后已完成会话兑换，如需人工确认可透传无副作用。
func (d *TianyiDriver) ConfirmQRLogin(_ context.Context, _ *QRSession, _ map[string]any) error {
	return nil
}

// ListDir 分页列出天翼云盘目录内容。
func (d *TianyiDriver) ListDir(ctx context.Context, cred string, dirID string, page PageReq) (*DirPage, error) {
	folderID := strings.TrimSpace(dirID)
	if folderID == "" {
		folderID = tianyiRootFolderID
	}
	pageSize := page.Limit
	if pageSize <= 0 {
		pageSize = 100
	}
	if pageSize > 1000 {
		pageSize = 1000
	}
	pageNum := 1
	if page.Cursor != "" {
		if parsed, err := strconv.Atoi(page.Cursor); err == nil && parsed >= 1 {
			pageNum = parsed
		}
	} else if page.Offset > 0 {
		pageNum = (page.Offset / pageSize) + 1
	}

	params := url.Values{
		"folderId":   {folderID},
		"mediaType":  {"0"},
		"orderBy":    {"lastOpTime"},
		"descending": {"true"},
		"pageNum":    {strconv.Itoa(pageNum)},
		"pageSize":   {strconv.Itoa(pageSize)},
		"iconOption": {"0"},
	}
	data, err := d.webGet(ctx, cred, "/api/open/file/listFiles.action", params)
	if err != nil {
		return nil, err
	}
	items := mergeTianyiListing(data["fileListAO"], folderID)
	d.rememberItems(items)
	hasMore := len(items) >= pageSize
	nextCursor := ""
	if hasMore {
		nextCursor = strconv.Itoa(pageNum + 1)
	}
	return &DirPage{
		Items:      items,
		Total:      len(items),
		HasMore:    hasMore,
		NextCursor: nextCursor,
	}, nil
}

// Mkdir 在父目录下查找或新建目录。
func (d *TianyiDriver) Mkdir(ctx context.Context, cred string, parentID, name string) (string, error) {
	folderID := strings.TrimSpace(parentID)
	if folderID == "" {
		folderID = tianyiRootFolderID
	}
	// 先查重防重复建目录
	dp, err := d.ListDir(ctx, cred, folderID, PageReq{Limit: 1000})
	if err != nil {
		return "", err
	}
	for _, it := range dp.Items {
		if it.IsDir && it.Name == name && it.FileID != "" {
			return it.FileID, nil
		}
	}

	data, err := d.webPost(ctx, cred, "/api/open/file/createFolder.action", url.Values{
		"parentFolderId": {folderID},
		"folderName":     {name},
	})
	if err != nil {
		return "", err
	}
	id := guangYaString(data["id"])
	if id == "" {
		id = guangYaString(data["fileId"])
	}
	if id == "" {
		return "", fmt.Errorf("天翼创建目录失败：响应缺少 id")
	}
	d.rememberItems([]Entry{{FileID: id, ParentID: folderID, Name: name, IsDir: true}})
	return id, nil
}

// Move 批量移动文件到目标目录。
func (d *TianyiDriver) Move(ctx context.Context, cred string, fileIDs []string, targetDirID string) error {
	if len(fileIDs) == 0 {
		return nil
	}
	taskInfos := d.buildBatchTaskInfos(fileIDs)
	data, err := d.webPost(ctx, cred, "/api/open/batch/createBatchTask.action", url.Values{
		"type":           {"MOVE"},
		"taskInfos":      {taskInfos},
		"targetFolderId": {strings.TrimSpace(targetDirID)},
	})
	if err != nil {
		return err
	}
	if guangYaString(data["taskId"]) == "" {
		return fmt.Errorf("天翼移动文件失败：createBatchTask 未返回 taskId")
	}
	return nil
}

// Rename 重命名文件或目录。
func (d *TianyiDriver) Rename(ctx context.Context, cred string, fileID, newName string) error {
	_, err := d.webPost(ctx, cred, "/api/open/file/renameFile.action", url.Values{
		"fileId":       {strings.TrimSpace(fileID)},
		"destFileName": {newName},
	})
	return err
}

// Delete 批量删除文件或目录。
func (d *TianyiDriver) Delete(ctx context.Context, cred string, fileIDs []string) error {
	if len(fileIDs) == 0 {
		return nil
	}
	taskInfos := d.buildBatchTaskInfos(fileIDs)
	data, err := d.webPost(ctx, cred, "/api/open/batch/createBatchTask.action", url.Values{
		"type":      {"DELETE"},
		"taskInfos": {taskInfos},
	})
	if err != nil {
		return err
	}
	if guangYaString(data["taskId"]) == "" {
		return fmt.Errorf("天翼删除文件失败：createBatchTask 未返回 taskId")
	}
	return nil
}

// TransferShare 解析天翼分享链并提交 SHARE_SAVE 批量转存任务。
func (d *TianyiDriver) TransferShare(ctx context.Context, cred string, req ShareTransferReq) (*TransferResult, error) {
	shareCode, urlAccessCode, ok := parseTianyiShareURL(req.ShareURL)
	if !ok {
		if strings.TrimSpace(req.ShareCode) != "" {
			shareCode = strings.TrimSpace(req.ShareCode)
		} else {
			return nil, fmt.Errorf("天翼分享链接格式无效：%s", req.ShareURL)
		}
	}
	accessCode := strings.TrimSpace(req.Password)
	if accessCode == "" {
		accessCode = urlAccessCode
	}

	info, err := d.webGet(ctx, cred, "/api/open/share/getShareInfoByCodeV2.action", url.Values{
		"shareCode": {shareCode},
	})
	if err != nil {
		return nil, err
	}
	shareID := guangYaString(info["shareId"])
	fileID := guangYaString(info["fileId"])
	shareMode := guangYaString(info["shareMode"])
	if shareMode == "" {
		shareMode = "1"
	}

	dirData, err := d.webGet(ctx, cred, "/api/open/share/listShareDir.action", url.Values{
		"shareId":    {shareID},
		"fileId":     {fileID},
		"isFolder":   {"true"},
		"shareMode":  {shareMode},
		"accessCode": {accessCode},
		"orderBy":    {"lastOpTime"},
		"descending": {"true"},
		"pageNum":    {"1"},
		"pageSize":   {"1000"},
		"iconOption": {"0"},
	})
	if err != nil {
		return nil, err
	}
	items := mergeTianyiListing(dirData["fileListAO"], "")
	if len(items) == 0 {
		return nil, fmt.Errorf("天翼分享为空或已失效")
	}

	taskEntries := make([]map[string]any, 0, len(items))
	fileIDs := make([]string, 0, len(items))
	for _, it := range items {
		isFolder := 0
		if it.IsDir {
			isFolder = 1
		}
		entry := map[string]any{
			"fileId":   it.FileID,
			"fileName": it.Name,
			"isFolder": isFolder,
		}
		if it.PickCode != "" {
			entry["md5"] = it.PickCode
		}
		taskEntries = append(taskEntries, entry)
		fileIDs = append(fileIDs, it.FileID)
	}
	taskInfosBytes, _ := json.Marshal(taskEntries)
	created, err := d.webPost(ctx, cred, "/api/open/batch/createBatchTask.action", url.Values{
		"type":           {"SHARE_SAVE"},
		"taskInfos":      {string(taskInfosBytes)},
		"targetFolderId": {strings.TrimSpace(req.TargetDirID)},
		"shareId":        {shareID},
	})
	if err != nil {
		return nil, err
	}
	taskID := guangYaString(created["taskId"])
	if taskID == "" {
		return nil, fmt.Errorf("天翼 SHARE_SAVE 未返回 taskId（可能转存槽占用）")
	}
	return &TransferResult{
		TaskID:   taskID,
		FileIDs:  fileIDs,
		Message:  "天翼分享转存任务已提交",
		RawState: "running",
	}, nil
}

// AddOfflineMagnet 天翼云盘不支持磁力/ed2k 离线下载。
func (d *TianyiDriver) AddOfflineMagnet(_ context.Context, _ string, _ MagnetReq) (*OfflineTask, error) {
	return nil, ErrUnsupported
}

// ProbeSpace 查询天翼云盘容量信息（available 为负表示超配额，used = capacity - available）。
func (d *TianyiDriver) ProbeSpace(ctx context.Context, cred string) (*SpaceInfo, error) {
	data, err := d.webGet(ctx, cred, "/api/open/user/getUserInfo.action", url.Values{})
	if err != nil {
		return nil, err
	}
	total := guangYaInt64(data["capacity"])
	available := guangYaInt64(data["available"])
	if total <= 0 {
		return nil, fmt.Errorf("天翼容量响应无效：capacity=%d", total)
	}
	return &SpaceInfo{
		TotalBytes: total,
		UsedBytes:  total - available,
	}, nil
}

// ── 内部传输与会话自愈 ──────────────────────────────────────────────────────────

func (d *TianyiDriver) getHosts() (webHost, apiHost, authHost string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.webHost, d.apiHost, d.authHost
}

func (d *TianyiDriver) nextNoCach() string {
	return fmt.Sprintf("%d-%d", time.Now().UnixMilli(), d.noCachSeq.Add(1))
}

func (d *TianyiDriver) resolveCred(raw string) (string, TianyiCredential, error) {
	creds, err := parseTianyiCredential(raw)
	if err != nil {
		return "", TianyiCredential{}, err
	}
	key := creds.LoginName
	if key == "" {
		key = creds.RefreshToken
	}
	if key == "" {
		key = creds.SessionKey
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if cached, ok := d.credStates[key]; ok {
		return key, *cached, nil
	}
	copied := creds
	d.credStates[key] = &copied
	return key, copied, nil
}

func (d *TianyiDriver) webGet(ctx context.Context, rawCred, path string, params url.Values) (map[string]any, error) {
	return d.webCall(ctx, rawCred, http.MethodGet, path, params, nil)
}

func (d *TianyiDriver) webPost(ctx context.Context, rawCred, path string, form url.Values) (map[string]any, error) {
	return d.webCall(ctx, rawCred, http.MethodPost, path, url.Values{}, form)
}

func (d *TianyiDriver) webCall(ctx context.Context, rawCred, method, path string, query url.Values, form url.Values) (map[string]any, error) {
	key, creds, err := d.resolveCred(rawCred)
	if err != nil {
		return nil, err
	}
	webHost, _, _ := d.getHosts()

	for attempt := 0; attempt < 2; attempt++ {
		q := url.Values{}
		for k, vals := range query {
			for _, v := range vals {
				q.Add(k, v)
			}
		}
		q.Set("noCach", d.nextNoCach())
		q.Set("sessionKey", creds.SessionKey)

		var bodyReader io.Reader
		if method == http.MethodPost && form != nil {
			bodyReader = strings.NewReader(form.Encode())
		}
		req, reqErr := http.NewRequestWithContext(ctx, method, webHost+path+"?"+q.Encode(), bodyReader)
		if reqErr != nil {
			return nil, fmt.Errorf("构造天翼请求失败: %w", reqErr)
		}
		req.Header.Set("User-Agent", tianyiUserAgent)
		req.Header.Set("Accept", "application/json;charset=UTF-8")
		req.Header.Set("Referer", webHost+"/web/main/")
		if method == http.MethodPost {
			req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		}

		resp, doErr := d.httpClient.Do(req)
		if doErr != nil {
			return nil, fmt.Errorf("请求天翼接口 %s 失败: %w", path, doErr)
		}
		raw, readErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if readErr != nil {
			return nil, fmt.Errorf("读取天翼接口 %s 响应失败: %w", path, readErr)
		}

		data, parseErr := parseTianyiJSON(raw)
		if parseErr != nil {
			return nil, fmt.Errorf("天翼接口 %s 返回非 JSON 响应（HTTP %d）", path, resp.StatusCode)
		}
		code := data["res_code"]
		if code == nil {
			code = data["errorCode"]
		}
		msg := guangYaString(data["res_message"])
		if msg == "" {
			msg = guangYaString(data["errorMsg"])
		}
		if isTianyiSessionDead(code, msg) {
			if attempt == 1 {
				return nil, fmt.Errorf("%w: 天翼会话续期后仍失效（%s）", ErrAuthExpired, msg)
			}
			renewed, renewErr := d.renewSession(ctx, key, creds)
			if renewErr != nil {
				return nil, renewErr
			}
			creds = renewed
			continue
		}
		if resp.StatusCode >= 400 && code == nil {
			return nil, fmt.Errorf("天翼接口 %s 请求失败（HTTP %d）：%s", path, resp.StatusCode, msg)
		}
		if code != nil {
			codeStr := strings.TrimSpace(fmt.Sprint(code))
			if codeStr != "" && codeStr != "0" {
				return nil, fmt.Errorf("天翼接口 %s 返回错误（code=%s）：%s", path, codeStr, msg)
			}
		}
		return data, nil
	}
	return nil, fmt.Errorf("%w: 天翼会话已失效", ErrAuthExpired)
}

func (d *TianyiDriver) renewSession(ctx context.Context, key string, creds TianyiCredential) (TianyiCredential, error) {
	session, ok := d.exchangeAccessTokenForSession(ctx, creds.AccessToken)
	if !ok && creds.RefreshToken != "" {
		if refreshedAT, refreshedRT, rOK := d.refreshAccessToken(ctx, creds.RefreshToken); rOK {
			creds.AccessToken = refreshedAT
			if refreshedRT != "" {
				creds.RefreshToken = refreshedRT
			}
			session, ok = d.exchangeAccessTokenForSession(ctx, creds.AccessToken)
		}
	}
	if !ok {
		return TianyiCredential{}, fmt.Errorf("%w: 天翼会话续期失败，请重新扫码登录", ErrAuthExpired)
	}
	creds.SessionKey = session.SessionKey
	if session.AccessToken != "" {
		creds.AccessToken = session.AccessToken
	}
	if session.RefreshToken != "" {
		creds.RefreshToken = session.RefreshToken
	}
	if session.FamilySessionKey != "" {
		creds.FamilySessionKey = session.FamilySessionKey
	}
	if session.LoginName != "" {
		creds.LoginName = session.LoginName
	}

	d.mu.Lock()
	copied := creds
	d.credStates[key] = &copied
	cb := d.onCredentialRefresh
	d.mu.Unlock()
	if cb != nil {
		cb(creds.LoginName, creds)
	}
	return creds, nil
}

func (d *TianyiDriver) exchangeAccessTokenForSession(ctx context.Context, accessToken string) (TianyiCredential, bool) {
	if strings.TrimSpace(accessToken) == "" {
		return TianyiCredential{}, false
	}
	_, apiHost, _ := d.getHosts()
	q := url.Values{
		"appId":       {tianyiAppID},
		"clientType":  {tianyiPCClientType},
		"version":     {tianyiPCVersion},
		"channelId":   {tianyiChannelID},
		"rand":        {strconv.FormatInt(time.Now().UnixMilli(), 10)},
		"accessToken": {accessToken},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, apiHost+"/getSessionForPC.action?"+q.Encode(), nil)
	if err != nil {
		return TianyiCredential{}, false
	}
	req.Header.Set("User-Agent", tianyiUserAgent)
	req.Header.Set("Accept", "application/json;charset=UTF-8")
	resp, err := d.httpClient.Do(req)
	if err != nil {
		return TianyiCredential{}, false
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return TianyiCredential{}, false
	}
	data, err := parseTianyiJSON(raw)
	if err != nil {
		return TianyiCredential{}, false
	}
	sk := guangYaString(data["sessionKey"])
	if sk == "" {
		return TianyiCredential{}, false
	}
	return TianyiCredential{
		SessionKey:       sk,
		AccessToken:      guangYaString(data["accessToken"]),
		RefreshToken:     guangYaString(data["refreshToken"]),
		FamilySessionKey: guangYaString(data["familySessionKey"]),
		LoginName:        guangYaString(data["loginName"]),
	}, true
}

func (d *TianyiDriver) refreshAccessToken(ctx context.Context, refreshToken string) (string, string, bool) {
	_, _, authHost := d.getHosts()
	form := url.Values{
		"clientId":     {tianyiAppID},
		"refreshToken": {refreshToken},
		"grantType":    {"refresh_token"},
		"format":       {"json"},
	}.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, authHost+"/api/oauth2/refreshToken.do", strings.NewReader(form))
	if err != nil {
		return "", "", false
	}
	req.Header.Set("User-Agent", tianyiUserAgent)
	req.Header.Set("Accept", "application/json;charset=UTF-8")
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := d.httpClient.Do(req)
	if err != nil {
		return "", "", false
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", "", false
	}
	data, err := parseTianyiJSON(raw)
	if err != nil {
		return "", "", false
	}
	at := guangYaString(data["accessToken"])
	if at == "" {
		return "", "", false
	}
	return at, guangYaString(data["refreshToken"]), true
}

func (d *TianyiDriver) exchangeQRSession(ctx context.Context, redirectURL string, jar map[string]string) (TianyiCredential, error) {
	_, apiHost, _ := d.getHosts()
	// 实测 getSessionForPC 的 redirectURL 变体不传 appId
	q := url.Values{
		"clientType":  {tianyiPCClientType},
		"version":     {tianyiPCVersion},
		"channelId":   {tianyiChannelID},
		"rand":        {strconv.FormatInt(time.Now().UnixMilli(), 10)},
		"redirectURL": {redirectURL},
	}
	_, raw, err := d.qrRequest(ctx, http.MethodPost, apiHost+"/getSessionForPC.action?"+q.Encode(), map[string]string{
		"Accept": "application/json;charset=UTF-8",
	}, "", jar)
	if err != nil {
		return TianyiCredential{}, fmt.Errorf("天翼兑换会话失败: %w", err)
	}
	data, err := parseTianyiJSON(raw)
	if err != nil {
		return TianyiCredential{}, fmt.Errorf("天翼 getSessionForPC 响应不是合法 JSON")
	}
	sk := guangYaString(data["sessionKey"])
	if sk == "" {
		return TianyiCredential{}, fmt.Errorf("天翼 getSessionForPC 未返回 sessionKey: %s", guangYaString(data["res_message"]))
	}
	return TianyiCredential{
		SessionKey:       sk,
		AccessToken:      guangYaString(data["accessToken"]),
		RefreshToken:     guangYaString(data["refreshToken"]),
		FamilySessionKey: guangYaString(data["familySessionKey"]),
		LoginName:        guangYaString(data["loginName"]),
	}, nil
}

func (d *TianyiDriver) qrFollowGet(ctx context.Context, startURL string, jar map[string]string) (string, error) {
	client := *d.httpClient
	client.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}
	current := startURL
	for hop := 0; hop <= tianyiMaxRedirectHops; hop++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, current, nil)
		if err != nil {
			return "", fmt.Errorf("构造天翼登录初始化请求失败: %w", err)
		}
		req.Header.Set("User-Agent", tianyiUserAgent)
		req.Header.Set("Accept", "application/json;charset=UTF-8, text/plain, */*")
		if cookie := formatCookieJar(jar); cookie != "" {
			req.Header.Set("Cookie", cookie)
		}
		resp, err := client.Do(req)
		if err != nil {
			return "", fmt.Errorf("请求天翼登录初始化页失败: %w", err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		harvestSetCookies(resp.Header.Values("Set-Cookie"), jar)

		if resp.StatusCode >= 300 && resp.StatusCode < 400 {
			loc := resp.Header.Get("Location")
			if loc == "" {
				return string(raw), nil
			}
			base, err := url.Parse(current)
			if err == nil {
				if next, err := url.Parse(loc); err == nil {
					current = base.ResolveReference(next).String()
					continue
				}
			}
			current = loc
			continue
		}
		return string(raw), nil
	}
	return "", fmt.Errorf("天翼登录初始化重定向次数过多")
}

func (d *TianyiDriver) qrRequest(ctx context.Context, method, targetURL string, headers map[string]string, body string, jar map[string]string) (*http.Response, []byte, error) {
	var bodyReader io.Reader
	if body != "" {
		bodyReader = strings.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, targetURL, bodyReader)
	if err != nil {
		return nil, nil, err
	}
	req.Header.Set("User-Agent", tianyiUserAgent)
	req.Header.Set("Accept", "application/json;charset=UTF-8, text/plain, */*")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	if cookie := formatCookieJar(jar); cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	resp, err := d.httpClient.Do(req)
	if err != nil {
		return nil, nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	harvestSetCookies(resp.Header.Values("Set-Cookie"), jar)
	return resp, raw, err
}

func (d *TianyiDriver) rememberItems(items []Entry) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, it := range items {
		if it.FileID != "" {
			d.itemCache[it.FileID] = tianyiItemMeta{Name: it.Name, IsFolder: it.IsDir}
		}
	}
}

func (d *TianyiDriver) buildBatchTaskInfos(fileIDs []string) string {
	d.mu.Lock()
	defer d.mu.Unlock()
	entries := make([]map[string]any, 0, len(fileIDs))
	for _, id := range fileIDs {
		tid := strings.TrimSpace(id)
		if tid == "" {
			continue
		}
		meta := d.itemCache[tid]
		isFolder := 0
		if meta.IsFolder {
			isFolder = 1
		}
		item := map[string]any{
			"fileId":   tid,
			"isFolder": isFolder,
		}
		if meta.Name != "" {
			item["fileName"] = meta.Name
		}
		entries = append(entries, item)
	}
	raw, _ := json.Marshal(entries)
	return string(raw)
}

// ── 辅助函数 ──────────────────────────────────────────────────────────────────

// parseTianyiJSON 将 16 位以上纯数字 ID 字段加引号转字符串后再反序列化，防止 JS/float64 精度丢失。
func parseTianyiJSON(raw []byte) (map[string]any, error) {
	safe := tianyiBigIntFieldRe.ReplaceAll(raw, []byte(`"$1":"$2"`))
	var out map[string]any
	if err := json.Unmarshal(safe, &out); err != nil {
		return nil, err
	}
	if out == nil {
		return nil, fmt.Errorf("天翼响应不是 JSON 对象")
	}
	return out, nil
}

func parseTianyiCredential(raw string) (TianyiCredential, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return TianyiCredential{}, fmt.Errorf("%w: 天翼凭据为空", ErrAuthExpired)
	}
	var creds TianyiCredential
	if err := json.Unmarshal([]byte(trimmed), &creds); err != nil {
		return TianyiCredential{}, fmt.Errorf("天翼凭据不是合法 JSON")
	}
	creds.SessionKey = strings.TrimSpace(creds.SessionKey)
	creds.AccessToken = strings.TrimSpace(creds.AccessToken)
	creds.RefreshToken = strings.TrimSpace(creds.RefreshToken)
	creds.FamilySessionKey = strings.TrimSpace(creds.FamilySessionKey)
	creds.LoginName = strings.TrimSpace(creds.LoginName)
	return creds, nil
}

func isTianyiSessionDead(code any, msg string) bool {
	if strings.TrimSpace(fmt.Sprint(code)) == "InvalidSessionKey" {
		return true
	}
	return tianyiSessionDeadRe.MatchString(msg)
}

func mergeTianyiListing(fileListAO any, parentID string) []Entry {
	ao := guangYaMap(fileListAO)
	if ao == nil {
		return []Entry{}
	}
	var out []Entry
	for _, raw := range guangYaSlice(ao["folderList"]) {
		m := guangYaMap(raw)
		if m == nil {
			continue
		}
		out = append(out, Entry{
			FileID:   guangYaString(m["id"]),
			ParentID: parentID,
			Name:     guangYaString(m["name"]),
			IsDir:    true,
		})
	}
	for _, raw := range guangYaSlice(ao["fileList"]) {
		m := guangYaMap(raw)
		if m == nil {
			continue
		}
		out = append(out, Entry{
			FileID:    guangYaString(m["id"]),
			ParentID:  parentID,
			Name:      guangYaString(m["name"]),
			IsDir:     false,
			SizeBytes: guangYaInt64(m["size"]),
			PickCode:  guangYaString(m["md5"]),
		})
	}
	return out
}

func parseTianyiShareURL(raw string) (shareCode, accessCode string, ok bool) {
	noFrag := strings.Split(strings.TrimSpace(raw), "#")[0]
	if m := tianyiShareShortRe.FindStringSubmatch(noFrag); len(m) >= 2 && m[1] != "" {
		shareCode = m[1]
		ok = true
	} else if m := tianyiShareWebRe.FindStringSubmatch(noFrag); len(m) >= 2 && m[1] != "" {
		shareCode = m[1]
		ok = true
	}
	if !ok {
		return "", "", false
	}
	if idx := strings.IndexByte(noFrag, '?'); idx >= 0 {
		if q, err := url.ParseQuery(noFrag[idx+1:]); err == nil {
			accessCode = q.Get("accessCode")
			if accessCode == "" {
				accessCode = q.Get("pwd")
			}
		}
	}
	return shareCode, accessCode, true
}

func formatTianyiDate(t time.Time) string {
	return fmt.Sprintf("%04d-%02d-%02d%02d:%02d:%02d.%03d",
		t.Year(), t.Month(), t.Day(),
		t.Hour(), t.Minute(), t.Second(), t.Nanosecond()/1e6)
}

func regexFirstGroup(text string, re *regexp.Regexp) string {
	m := re.FindStringSubmatch(text)
	if len(m) >= 2 {
		return m[1]
	}
	return ""
}

func harvestSetCookies(headers []string, jar map[string]string) {
	for _, line := range headers {
		pair := strings.SplitN(line, ";", 2)[0]
		eq := strings.IndexByte(pair, '=')
		if eq <= 0 {
			continue
		}
		jar[strings.TrimSpace(pair[:eq])] = strings.TrimSpace(pair[eq+1:])
	}
}

func formatCookieJar(jar map[string]string) string {
	if len(jar) == 0 {
		return ""
	}
	parts := make([]string, 0, len(jar))
	for k, v := range jar {
		parts = append(parts, k+"="+v)
	}
	return strings.Join(parts, "; ")
}

func jarToSlice(jar map[string]string) [][]string {
	out := make([][]string, 0, len(jar))
	for k, v := range jar {
		out = append(out, []string{k, v})
	}
	return out
}

func sliceToJar(items [][]string) map[string]string {
	jar := make(map[string]string, len(items))
	for _, pair := range items {
		if len(pair) == 2 && pair[0] != "" {
			jar[pair[0]] = pair[1]
		}
	}
	return jar
}
