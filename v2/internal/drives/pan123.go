package drives

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"math/rand"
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
	defaultPan123APIHost   = "https://yun.123pan.com/b/api"
	defaultPan123LoginHost = "https://login.123pan.com"
	pan123RootFolderID     = "0"
	pan123SignTable        = "adefghlmyijnopkqrstubcvwsz"
	pan123NumericHoldPref  = "\x00pan123-numeric-id:"
)

var (
	pan123BigIntFieldRe = regexp.MustCompile(`"(FileId|fileId|ShareId|shareId|file_id|parent_file_id|task_id|resource_id|id)"\s*:\s*(\d{16,})`)
	pan123NumericIDRe   = regexp.MustCompile(`^(?:0|[1-9]\d*)$`)
	pan123ShareURLRe    = regexp.MustCompile(`https?://(?:www\.)?123(?:684|865|912|pan)\.(?:com|cn)/s/([0-9A-Za-z_-]+)`)
	pan123AuthCodes     = map[int64]bool{
		401:   true,
		20101: true,
	}
)

type pan123ItemMeta struct {
	Name     string
	IsFolder bool
}

// Pan123Driver 123网盘活插件驱动（支持分享转存、原生离线下载与扫码登录）。
type Pan123Driver struct {
	httpClient *http.Client
	apiHost    string
	loginHost  string

	mu        sync.Mutex
	itemCache map[string]pan123ItemMeta
}

// NewPan123Driver 创建 123网盘驱动实例。
func NewPan123Driver(httpClient *http.Client) *Pan123Driver {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 20 * time.Second}
	}
	return &Pan123Driver{
		httpClient: httpClient,
		apiHost:    defaultPan123APIHost,
		loginHost:  defaultPan123LoginHost,
		itemCache:  make(map[string]pan123ItemMeta),
	}
}

// SetBaseURLs 覆盖 123 网盘 API 与扫码基地址（主要用于测试或代理）。
func (d *Pan123Driver) SetBaseURLs(apiHost, loginHost string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if strings.TrimSpace(apiHost) != "" {
		d.apiHost = strings.TrimRight(strings.TrimSpace(apiHost), "/")
	}
	if strings.TrimSpace(loginHost) != "" {
		d.loginHost = strings.TrimRight(strings.TrimSpace(loginHost), "/")
	}
}

// Meta 返回 123 网盘品牌静态能力声明。
func (d *Pan123Driver) Meta() registry.DriveBrandMeta {
	return registry.DriveBrandMeta{
		Provider:               "pan123",
		Label:                  "123网盘",
		AuthKind:               "token",
		ProvisionRootID:        pan123RootFolderID,
		WriteScope:             "listed",
		SupportsMagnet:         true,
		SupportsQRConfirm:      true,
		ResourceProviderKinds:  []string{"pansou-123", "prowlarr"},
		RequiredCredentialKeys: []string{"token"},
	}
}

// ParseUID 从 JSON 凭据 token 或裸 JWT 的 payload.id 提取 123 用户唯一标识。
func (d *Pan123Driver) ParseUID(credential string) (string, bool) {
	token := extractPan123Token(credential)
	parts := strings.Split(token, ".")
	if len(parts) < 2 || parts[1] == "" {
		return "", false
	}
	seg := strings.ReplaceAll(strings.ReplaceAll(parts[1], "-", "+"), "_", "/")
	if rem := len(seg) % 4; rem != 0 {
		seg += strings.Repeat("=", 4-rem)
	}
	decoded, err := base64.StdEncoding.DecodeString(seg)
	if err != nil {
		return "", false
	}
	var payload map[string]any
	if err := json.Unmarshal(decoded, &payload); err != nil {
		return "", false
	}
	id := guangYaString(payload["id"])
	if id == "" {
		return "", false
	}
	return id, true
}

// IsAuthError 判断是否为 123 网盘令牌失效错误。
func (d *Pan123Driver) IsAuthError(err error) bool {
	return errors.Is(err, ErrAuthExpired)
}

// StartQRLogin 发起 123 网盘扫码登录（无状态 GET generate）。
func (d *Pan123Driver) StartQRLogin(ctx context.Context) (*QRSession, error) {
	_, loginHost := d.getHosts()
	envelope, err := d.qrGetJSON(ctx, loginHost+"/api/user/qr-code/generate")
	if err != nil {
		return nil, err
	}
	data := guangYaMap(envelope["data"])
	uniID := guangYaString(data["uniID"])
	rawURL := guangYaString(data["url"])
	if guangYaInt64(envelope["code"]) != 0 || uniID == "" || rawURL == "" {
		return nil, fmt.Errorf("123网盘生成登录二维码失败（code=%s）", guangYaString(envelope["code"]))
	}
	qrContent := fmt.Sprintf("%s?env=production&uniID=%s&source=123pan&type=login", rawURL, uniID)
	now := time.Now()
	return &QRSession{
		Provider:  "pan123",
		SessionID: uniID,
		QRContent: qrContent,
		ImageURL:  qrContent,
		CreatedAt: now,
		ExpiresAt: now.Add(3 * time.Minute),
	}, nil
}

// PollQRLogin 轮询 123 网盘扫码状态（非空 token 为最高优先级确认信号）。
func (d *Pan123Driver) PollQRLogin(ctx context.Context, sess *QRSession) (*QRPollResult, error) {
	if sess == nil || strings.TrimSpace(sess.SessionID) == "" {
		return nil, fmt.Errorf("123网盘扫码会话无效")
	}
	_, loginHost := d.getHosts()
	envelope, err := d.qrGetJSON(ctx, loginHost+"/api/user/qr-code/result?uniID="+url.QueryEscape(sess.SessionID))
	if err != nil {
		return nil, err
	}
	data := guangYaMap(envelope["data"])
	token := guangYaString(data["token"])
	if token != "" {
		credBytes, _ := json.Marshal(map[string]string{"token": token})
		uid, _ := d.ParseUID(string(credBytes))
		return &QRPollResult{
			Status:     "confirmed",
			Credential: string(credBytes),
			UID:        uid,
			Label:      uid,
			Message:    "123网盘登录成功",
		}, nil
	}
	rawStatus, exists := data["loginStatus"]
	if !exists || rawStatus == nil {
		if guangYaInt64(envelope["code"]) != 0 {
			return &QRPollResult{Status: "expired", Message: "二维码已失效，请刷新重试"}, nil
		}
		return &QRPollResult{Status: "waiting", Message: "等待扫码"}, nil
	}
	switch guangYaInt64(rawStatus) {
	case 0:
		return &QRPollResult{Status: "waiting", Message: "等待扫码"}, nil
	case 1:
		return &QRPollResult{Status: "scanned", Message: "已扫码，请在手机端确认登录"}, nil
	case 3:
		return &QRPollResult{Status: "confirmed", Message: "已确认登录"}, nil
	case 2, 4:
		return &QRPollResult{Status: "expired", Message: "二维码已取消或失效"}, nil
	default:
		return &QRPollResult{Status: "waiting", Message: "等待扫码"}, nil
	}
}

// ConfirmQRLogin 123 网盘扫码在轮询拿到 token 后已完成，无需二次调用。
func (d *Pan123Driver) ConfirmQRLogin(_ context.Context, _ *QRSession, _ map[string]any) error {
	return nil
}

// ListDir 分页列出 123 网盘目录内容。
func (d *Pan123Driver) ListDir(ctx context.Context, cred string, dirID string, page PageReq) (*DirPage, error) {
	parentFileID := strings.TrimSpace(dirID)
	if parentFileID == "" {
		parentFileID = pan123RootFolderID
	}
	limit := page.Limit
	if limit <= 0 || limit > 100 {
		limit = 100
	}
	cursor := strings.TrimSpace(page.Cursor)
	if cursor == "" {
		cursor = "0"
	}

	resp, err := d.signed(ctx, cred, http.MethodGet, "/file/list/new", map[string]string{
		"driveId":        "0",
		"limit":          strconv.Itoa(limit),
		"next":           cursor,
		"orderBy":        "file_id",
		"orderDirection": "desc",
		"parentFileId":   parentFileID,
		"trashed":        "false",
		"Page":           "1",
	}, nil, "")
	if err != nil {
		return nil, err
	}
	data := guangYaMap(resp["data"])
	rawList := guangYaSlice(data["InfoList"])
	items := make([]Entry, 0, len(rawList))
	for _, raw := range rawList {
		items = append(items, mapPan123Entry(raw, parentFileID))
	}
	d.rememberItems(items)

	nextRaw := data["Next"]
	hasMore := !isPan123StopCursor(nextRaw)
	nextCursor := ""
	if hasMore {
		nextCursor = guangYaString(nextRaw)
	}
	return &DirPage{
		Items:      items,
		Total:      len(items),
		HasMore:    hasMore,
		NextCursor: nextCursor,
	}, nil
}

// Mkdir 在父目录下查找或新建文件夹。
func (d *Pan123Driver) Mkdir(ctx context.Context, cred string, parentID, name string) (string, error) {
	parentFileID := strings.TrimSpace(parentID)
	if parentFileID == "" {
		parentFileID = pan123RootFolderID
	}
	cursor := "0"
	for guard := 0; guard < 20; guard++ {
		dp, err := d.ListDir(ctx, cred, parentFileID, PageReq{Limit: 100, Cursor: cursor})
		if err != nil {
			return "", err
		}
		for _, it := range dp.Items {
			if it.IsDir && it.Name == name && it.FileID != "" {
				return it.FileID, nil
			}
		}
		if !dp.HasMore || dp.NextCursor == "" {
			break
		}
		cursor = dp.NextCursor
	}

	resp, err := d.signed(ctx, cred, http.MethodPost, "/file/upload_request", nil, map[string]any{
		"driveId":      0,
		"etag":         "",
		"fileName":     name,
		"parentFileId": parentFileID,
		"size":         0,
		"type":         1,
	}, "")
	if err != nil {
		return "", err
	}
	data := guangYaMap(resp["data"])
	info := guangYaMap(data["Info"])
	id := guangYaString(info["FileId"])
	if id == "" {
		id = guangYaString(data["FileId"])
	}
	if id == "" {
		return "", fmt.Errorf("123网盘创建目录失败：响应缺少 FileId")
	}
	d.rememberItems([]Entry{{FileID: id, ParentID: parentFileID, Name: name, IsDir: true}})
	return id, nil
}

// Move 批量移动文件到目标目录。
func (d *Pan123Driver) Move(ctx context.Context, cred string, fileIDs []string, targetDirID string) error {
	if len(fileIDs) == 0 {
		return nil
	}
	list := make([]map[string]any, 0, len(fileIDs))
	for _, id := range fileIDs {
		if tid := strings.TrimSpace(id); tid != "" {
			list = append(list, map[string]any{"FileId": tid})
		}
	}
	_, err := d.signed(ctx, cred, http.MethodPost, "/file/mod_pid", nil, map[string]any{
		"fileIdList":   list,
		"parentFileId": strings.TrimSpace(targetDirID),
		"event":        "fileMove",
	}, "")
	return err
}

// Rename 重命名文件或目录。
func (d *Pan123Driver) Rename(ctx context.Context, cred string, fileID, newName string) error {
	_, err := d.signed(ctx, cred, http.MethodPost, "/file/rename", nil, map[string]any{
		"FileId":    strings.TrimSpace(fileID),
		"fileName":  newName,
		"driveId":   0,
		"duplicate": 0,
		"event":     "fileRename",
	}, "")
	return err
}

// Delete 批量移入回收站（FileId 必须以裸 JSON 数字发出，并校验 InfoList 回显防静默漏删）。
func (d *Pan123Driver) Delete(ctx context.Context, cred string, fileIDs []string) error {
	if len(fileIDs) == 0 {
		return nil
	}
	d.mu.Lock()
	trashList := make([]map[string]any, 0, len(fileIDs))
	validIDs := make([]string, 0, len(fileIDs))
	for _, id := range fileIDs {
		tid := strings.TrimSpace(id)
		if tid == "" {
			continue
		}
		if !pan123NumericIDRe.MatchString(tid) {
			d.mu.Unlock()
			return fmt.Errorf("123网盘删除失败：非法数字文件 ID %q", tid)
		}
		meta := d.itemCache[tid]
		itemType := 0
		if meta.IsFolder {
			itemType = 1
		}
		entry := map[string]any{
			"FileId": pan123NumericHoldPref + tid,
			"Type":   itemType,
		}
		if meta.Name != "" {
			entry["FileName"] = meta.Name
		}
		trashList = append(trashList, entry)
		validIDs = append(validIDs, tid)
	}
	d.mu.Unlock()

	if len(validIDs) == 0 {
		return nil
	}
	rawBody, err := rawJSONWithNumericIDs(map[string]any{
		"driveId":           0,
		"event":             "intoRecycle",
		"operation":         true,
		"fileTrashInfoList": trashList,
	}, validIDs)
	if err != nil {
		return err
	}
	resp, err := d.signed(ctx, cred, http.MethodPost, "/file/trash", nil, nil, rawBody)
	if err != nil {
		return err
	}
	data := guangYaMap(resp["data"])
	echoed := make(map[string]bool)
	for _, raw := range guangYaSlice(data["InfoList"]) {
		if fid := guangYaString(guangYaMap(raw)["FileId"]); fid != "" {
			echoed[fid] = true
		}
	}
	var missing []string
	for _, id := range validIDs {
		if !echoed[id] {
			missing = append(missing, id)
		}
	}
	if len(missing) > 0 {
		return fmt.Errorf("123网盘删除未生效：服务端未回显文件 ID（%s）", strings.Join(missing, ","))
	}
	return nil
}

// TransferShare 列出 123 分享顶层文件并提交异步转存。
func (d *Pan123Driver) TransferShare(ctx context.Context, cred string, req ShareTransferReq) (*TransferResult, error) {
	shareKey, urlPwd, ok := parsePan123ShareURL(req.ShareURL)
	if !ok {
		if strings.TrimSpace(req.ShareCode) != "" {
			shareKey = strings.TrimSpace(req.ShareCode)
		} else {
			return nil, fmt.Errorf("123网盘分享链接格式无效：%s", req.ShareURL)
		}
	}
	sharePwd := strings.TrimSpace(req.Password)
	if sharePwd == "" {
		sharePwd = urlPwd
	}

	var items []Entry
	next := "0"
	completed := false
	for guard := 0; guard < 100; guard++ {
		resp, err := d.signed(ctx, cred, http.MethodGet, "/share/get", map[string]string{
			"ShareKey":       shareKey,
			"SharePwd":       sharePwd,
			"parentFileId":   "0",
			"Page":           "1",
			"limit":          "100",
			"next":           next,
			"orderBy":        "file_name",
			"orderDirection": "asc",
			"event":          "homeListFile",
		}, nil, "")
		if err != nil {
			return nil, err
		}
		data := guangYaMap(resp["data"])
		for _, raw := range guangYaSlice(data["InfoList"]) {
			items = append(items, mapPan123Entry(raw, ""))
		}
		nextRaw := data["Next"]
		if isPan123StopCursor(nextRaw) {
			completed = true
			break
		}
		next = guangYaString(nextRaw)
	}
	if !completed {
		return nil, fmt.Errorf("123网盘分享分页超过上限（100 页）且仍有下一页（next=%s），已拒绝不完整转存", next)
	}
	if len(items) == 0 {
		return nil, fmt.Errorf("123网盘分享为空或已失效")
	}

	targetParentID := strings.TrimSpace(req.TargetDirID)
	fileList := make([]map[string]any, 0, len(items))
	fileIDs := make([]string, 0, len(items))
	for _, it := range items {
		t := 0
		if it.IsDir {
			t = 1
		}
		fileList = append(fileList, map[string]any{
			"file_id":        it.FileID,
			"file_name":      it.Name,
			"etag":           it.PickCode,
			"size":           it.SizeBytes,
			"parent_file_id": targetParentID,
			"drive_id":       0,
			"type":           t,
		})
		fileIDs = append(fileIDs, it.FileID)
	}

	_, err := d.signed(ctx, cred, http.MethodPost, "/file/copy/async", nil, map[string]any{
		"share_key":     shareKey,
		"share_pwd":     sharePwd,
		"current_level": 1,
		"event":         "transfer",
		"file_list":     fileList,
	}, "")
	if err != nil {
		return nil, err
	}
	return &TransferResult{
		FileIDs:  fileIDs,
		Message:  "123网盘分享转存已提交",
		RawState: "running",
	}, nil
}

// AddOfflineMagnet 提交 123 原生离线下载任务（磁力/ed2k/http）。
func (d *Pan123Driver) AddOfflineMagnet(ctx context.Context, cred string, req MagnetReq) (*OfflineTask, error) {
	rawURL := strings.TrimSpace(req.URL)
	if rawURL == "" {
		return nil, fmt.Errorf("离线下载链接不能为空")
	}
	resolveResp, err := d.signed(ctx, cred, http.MethodPost, "/v2/offline_download/task/resolve", nil, map[string]any{
		"urls": rawURL,
	}, "")
	if err != nil {
		return nil, err
	}
	resList := guangYaSlice(guangYaMap(resolveResp["data"])["list"])
	if len(resList) == 0 {
		return nil, fmt.Errorf("123网盘离线解析失败：返回列表为空")
	}
	first := guangYaMap(resList[0])
	if guangYaInt64(first["result"]) != 0 {
		msg := guangYaString(first["err_msg"])
		if msg == "" {
			msg = "解析失败"
		}
		return nil, fmt.Errorf("123网盘离线解析失败：%s", msg)
	}
	resourceID := guangYaString(first["id"])
	if resourceID == "" {
		return nil, fmt.Errorf("123网盘离线解析失败：缺少资源 ID")
	}
	var fileIDs []string
	for _, f := range guangYaSlice(first["files"]) {
		fid := guangYaString(guangYaMap(f)["id"])
		if fid != "" && fid != "0" {
			fileIDs = append(fileIDs, fid)
		}
	}
	if len(fileIDs) == 0 {
		return nil, fmt.Errorf("123网盘离线解析失败：可下载文件列表为空")
	}

	submitResp, err := d.signed(ctx, cred, http.MethodPost, "/v2/offline_download/task/submit", nil, map[string]any{
		"resource_list": []map[string]any{
			{
				"resource_id":    toSafeJSONNumberOrString(resourceID),
				"select_file_id": toSafeJSONNumberSlice(fileIDs),
			},
		},
		"upload_dir": toSafeJSONNumberOrString(strings.TrimSpace(req.TargetDirID)),
	}, "")
	if err != nil {
		return nil, err
	}
	taskList := guangYaSlice(guangYaMap(submitResp["data"])["task_list"])
	if len(taskList) == 0 {
		return nil, fmt.Errorf("123网盘离线提交失败：返回任务列表为空")
	}
	firstTask := guangYaMap(taskList[0])
	if guangYaInt64(firstTask["result"]) != 0 {
		msg := guangYaString(firstTask["err_msg"])
		if msg == "" {
			msg = "服务端拒绝提交"
		}
		return nil, fmt.Errorf("123网盘离线提交失败：%s", msg)
	}
	taskID := guangYaString(firstTask["task_id"])
	if taskID == "" {
		return nil, fmt.Errorf("123网盘离线提交失败：缺少 task_id")
	}
	return &OfflineTask{
		TaskID:  taskID,
		Status:  "queued",
		Message: "123网盘离线任务已提交",
	}, nil
}

// ProbeSpace 查询 123 网盘总容量与已用容量。
func (d *Pan123Driver) ProbeSpace(ctx context.Context, cred string) (*SpaceInfo, error) {
	resp, err := d.signed(ctx, cred, http.MethodGet, "/user/info", nil, nil, "")
	if err != nil {
		return nil, err
	}
	data := guangYaMap(resp["data"])
	total := guangYaInt64(data["SpacePermanent"])
	used := guangYaInt64(data["SpaceUsed"])
	if total <= 0 {
		return nil, fmt.Errorf("123网盘容量响应无效：SpacePermanent=%d", total)
	}
	return &SpaceInfo{
		TotalBytes: total,
		UsedBytes:  used,
	}, nil
}

// ── 内部签名请求与辅助函数 ─────────────────────────────────────────────────────

func (d *Pan123Driver) getHosts() (apiHost, loginHost string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.apiHost, d.loginHost
}

func (d *Pan123Driver) rememberItems(items []Entry) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, it := range items {
		if it.FileID != "" {
			d.itemCache[it.FileID] = pan123ItemMeta{Name: it.Name, IsFolder: it.IsDir}
		}
	}
}

func (d *Pan123Driver) signed(ctx context.Context, cred, method, path string, query map[string]string, body any, rawBody string) (map[string]any, error) {
	token := extractPan123Token(cred)
	if token == "" {
		return nil, fmt.Errorf("%w: 缺少 123网盘登录令牌", ErrAuthExpired)
	}
	apiHost, _ := d.getHosts()
	parsedURL, err := url.Parse(apiHost + path)
	if err != nil {
		return nil, fmt.Errorf("构造 123网盘 URL 失败: %w", err)
	}
	q := parsedURL.Query()
	for k, v := range query {
		q.Set(k, v)
	}
	sk, sv := signPan123Path(parsedURL.Path)
	q.Set(sk, sv)
	parsedURL.RawQuery = q.Encode()

	var bodyReader io.Reader
	if rawBody != "" {
		bodyReader = strings.NewReader(rawBody)
	} else if body != nil {
		b, mErr := json.Marshal(body)
		if mErr != nil {
			return nil, fmt.Errorf("序列化 123网盘请求体失败: %w", mErr)
		}
		bodyReader = bytes.NewReader(b)
	}

	req, err := http.NewRequestWithContext(ctx, method, parsedURL.String(), bodyReader)
	if err != nil {
		return nil, fmt.Errorf("构造 123网盘请求失败: %w", err)
	}
	req.Header.Set("authorization", "Bearer "+token)
	req.Header.Set("platform", "web")
	req.Header.Set("app-version", "3")
	req.Header.Set("content-type", "application/json;charset=UTF-8")
	req.Header.Set("origin", "https://yun.123pan.com")
	req.Header.Set("referer", "https://yun.123pan.com/")
	req.Header.Set("user-agent", "Mozilla/5.0")

	resp, err := d.httpClient.Do(req)
	if err != nil {
		msg := maskPan123Token(err.Error(), token)
		return nil, fmt.Errorf("请求 123网盘接口 %s 失败: %s", path, msg)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("读取 123网盘接口 %s 响应失败: %w", path, err)
	}

	data, err := parsePan123JSON(raw)
	if err != nil {
		return nil, fmt.Errorf("123网盘接口 %s 返回非 JSON 响应（HTTP %d）", path, resp.StatusCode)
	}
	codeRaw, hasCode := data["code"]
	if !hasCode || codeRaw == nil {
		return nil, fmt.Errorf("123网盘接口 %s 响应缺少 code 字段（HTTP %d）", path, resp.StatusCode)
	}
	code := guangYaInt64(codeRaw)
	if pan123AuthCodes[code] {
		return nil, fmt.Errorf("%w: 123网盘鉴权失效（code=%d）%s", ErrAuthExpired, code, guangYaString(data["message"]))
	}
	if code != 0 {
		return nil, fmt.Errorf("123网盘接口 %s 返回错误（code=%d）：%s", path, code, guangYaString(data["message"]))
	}
	return data, nil
}

func (d *Pan123Driver) qrGetJSON(ctx context.Context, targetURL string) (map[string]any, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, fmt.Errorf("构造 123网盘扫码请求失败: %w", err)
	}
	req.Header.Set("content-type", "application/json;charset=UTF-8")
	req.Header.Set("platform", "web")
	req.Header.Set("app-version", "3")
	req.Header.Set("origin", "https://login.123pan.com")
	req.Header.Set("referer", "https://login.123pan.com/")
	req.Header.Set("user-agent", "Mozilla/5.0")

	resp, err := d.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求 123网盘扫码接口失败: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("读取 123网盘扫码响应失败: %w", err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("123网盘扫码响应不是合法 JSON（HTTP %d）", resp.StatusCode)
	}
	return out, nil
}

// signPan123Path 复刻 123 网盘 Web 面 IEEE CRC32 请求签名算法。
func signPan123Path(path string) (k string, v string) {
	now := time.Now()
	timestamp := strconv.FormatInt(now.Unix(), 10)
	randomStr := strconv.FormatInt(rand.Int63n(10_000_000), 10)
	cst := now.UTC().Add(8 * time.Hour)
	nowStr := fmt.Sprintf("%04d%02d%02d%02d%02d", cst.Year(), cst.Month(), cst.Day(), cst.Hour(), cst.Minute())
	mapped := make([]byte, len(nowStr))
	for i := 0; i < len(nowStr); i++ {
		digit := int(nowStr[i] - '0')
		mapped[i] = pan123SignTable[digit]
	}
	timeSign := strconv.FormatUint(uint64(crc32.ChecksumIEEE(mapped)), 10)
	data := strings.Join([]string{timestamp, randomStr, path, "web", "3", timeSign}, "|")
	dataSign := strconv.FormatUint(uint64(crc32.ChecksumIEEE([]byte(data))), 10)
	return timeSign, strings.Join([]string{timestamp, randomStr, dataSign}, "-")
}

// parsePan123JSON 将 16 位以上整数 ID 字段加引号转字符串后再反序列化，防止精度丢失。
func parsePan123JSON(raw []byte) (map[string]any, error) {
	safe := pan123BigIntFieldRe.ReplaceAll(raw, []byte(`"$1":"$2"`))
	var out map[string]any
	if err := json.Unmarshal(safe, &out); err != nil {
		return nil, err
	}
	if out == nil {
		return nil, fmt.Errorf("123网盘响应不是 JSON 对象")
	}
	return out, nil
}

// rawJSONWithNumericIDs 将占位符替换为无引号的裸数字字面量，兼容 18 位 int64。
func rawJSONWithNumericIDs(body any, ids []string) (string, error) {
	rawBytes, err := json.Marshal(body)
	if err != nil {
		return "", err
	}
	raw := string(rawBytes)
	for _, id := range ids {
		placeholderBytes, _ := json.Marshal(pan123NumericHoldPref + id)
		raw = strings.ReplaceAll(raw, string(placeholderBytes), id)
	}
	return raw, nil
}

func extractPan123Token(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(trimmed, "{") {
		var m map[string]any
		if err := json.Unmarshal([]byte(trimmed), &m); err == nil {
			return guangYaString(m["token"])
		}
		return ""
	}
	return trimmed
}

func parsePan123ShareURL(raw string) (shareKey, sharePwd string, ok bool) {
	noFrag := strings.Split(strings.TrimSpace(raw), "#")[0]
	m := pan123ShareURLRe.FindStringSubmatch(noFrag)
	if len(m) < 2 || m[1] == "" {
		return "", "", false
	}
	shareKey = m[1]
	if idx := strings.IndexByte(noFrag, '?'); idx >= 0 {
		if q, err := url.ParseQuery(noFrag[idx+1:]); err == nil {
			sharePwd = q.Get("pwd")
			if sharePwd == "" {
				sharePwd = q.Get("password")
			}
		}
	}
	return shareKey, sharePwd, true
}

func mapPan123Entry(raw any, parentID string) Entry {
	m := guangYaMap(raw)
	if m == nil {
		return Entry{}
	}
	return Entry{
		FileID:    guangYaString(m["FileId"]),
		ParentID:  parentID,
		Name:      guangYaString(m["FileName"]),
		IsDir:     guangYaInt64(m["Type"]) == 1,
		SizeBytes: guangYaInt64(m["Size"]),
		PickCode:  guangYaString(m["Etag"]),
	}
}

func isPan123StopCursor(v any) bool {
	if v == nil {
		return true
	}
	s := strings.TrimSpace(guangYaString(v))
	return s == "" || s == "-1" || s == "0"
}

func toSafeJSONNumberOrString(id string) any {
	const maxSafeJSInt = 9007199254740991
	if n, err := strconv.ParseInt(id, 10, 64); err == nil && n >= 0 && n <= maxSafeJSInt {
		return n
	}
	return id
}

func toSafeJSONNumberSlice(ids []string) []any {
	out := make([]any, 0, len(ids))
	for _, id := range ids {
		out = append(out, toSafeJSONNumberOrString(id))
	}
	return out
}

func maskPan123Token(msg, token string) string {
	if token == "" {
		return msg
	}
	return strings.ReplaceAll(msg, token, "***")
}
