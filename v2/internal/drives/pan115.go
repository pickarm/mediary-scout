package drives

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/pickarm/mediary-scout/v2/internal/registry"
)

const (
	defaultPan115WebAPIBase     = "https://webapi.115.com"
	defaultPan115CDNWebAPIBase  = "https://115cdn.com/webapi"
	defaultPan115LixianSSPURL   = "https://lixian.115.com/lixianssp/"
	defaultPan115LixianWebURL   = "https://lixian.115.com/lixian/"
	defaultPan115QRCodeAPIBase  = "https://qrcodeapi.115.com"
	defaultPan115PassportBase   = "https://passportapi.115.com"
	defaultPan115UserAgent      = "media-track/0.1"
	defaultPan115QRUserAgent    = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
	defaultPan115AndroidUA      = "Mozilla/5.0 115disk/99.99.99.99 115Browser/99.99.99.99 115wangpan_android/99.99.99.99"
	defaultPan115App            = "alipaymini"
	defaultPan115ListLimit      = 200
	defaultPan115MaxListLimit   = 1000
	defaultPan115HTTPTimeout    = 20 * time.Second
	pan115AuthErrnoLegacy       = 99
	pan115AuthErrnoTimeout      = 990001
	pan115OfflineTaskExistsCode = 10008
)

var (
	pan115UIDRegex          = regexp.MustCompile(`(?:^|;|\s)UID=(\d+)`)
	pan115ShareURLRegex     = regexp.MustCompile(`(?i)^\s*(?:https?://)?(?:www\.)?(?:115\.com|115cdn\.com|anxia\.com)/s/([A-Za-z0-9]+)(?:\?([^#]+))?`)
	pan115AuthErrnoTextRe   = regexp.MustCompile(`(?i)\b(?:errno|errcode|code)[=:]\s*(?:99|990001)\b`)
	pan115AuthMsgRe         = regexp.MustCompile(`(?i)登录|登陆|未登录|重新登录|relogin|not.?login`)
	pan115MagnetInfoHashRe  = regexp.MustCompile(`(?i)xt=urn:btih:([A-Za-z0-9]+)`)
	pan115ValidQRLoginApps  = map[string]bool{"alipaymini": true, "wechatmini": true, "tv": true, "android": true, "ios": true, "web": true}
	pan115LixianRSAModulus  *big.Int
	pan115LixianRSAExponent = big.NewInt(0x10001)
	pan115LixianRSAKey      = []byte{0x8d, 0xa5, 0xa5, 0x8d}
	pan115LixianGKeyL       = []byte{0x78, 0x06, 0xad, 0x4c, 0x33, 0x86, 0x5d, 0x18, 0x4c, 0x01, 0x3f, 0x46}
)

func init() {
	n, ok := new(big.Int).SetString(
		"8686980c0f5a24c4b9d43020cd2c22703ff3f450756529058b1cf88f09b8602136477198a6e2683149659bd122c33592fdb5ad47944ad1ea4d36c6b172aad6338c3bb6ac6227502d010993ac967d1aef00f0c8e038de2e4d3bc2ec368af2e9f10a6f1eda4f7262f136420c07c331b871bf139f74f3010e3c4fe57df3afb71683",
		16,
	)
	if !ok {
		panic("初始化 115 离线 RSA 模数失败")
	}
	pan115LixianRSAModulus = n
}

// Pan115AuthError 表示 115 网盘凭证已失效（errno 99 / 990001 或登录超时）。
type Pan115AuthError struct {
	Errno   int
	Message string
}

func (e *Pan115AuthError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("115 网盘凭证失效（errno=%d）：%s", e.Errno, e.Message)
	}
	return fmt.Sprintf("115 网盘凭证失效（errno=%d）", e.Errno)
}

func (e *Pan115AuthError) Unwrap() error {
	return ErrAuthExpired
}

// Pan115Driver 115 网盘活插件驱动实现。
// 所有出站 HTTP 请求与重定向都会经过 Guard115Host 物理拦截 proapi.115.com。
type Pan115Driver struct {
	httpClient *http.Client

	// 以下地址字段允许在测试中覆盖为 httptest.Server 地址。
	WebAPIBaseURL    string
	CDNWebAPIBaseURL string
	LixianSSPURL     string
	LixianWebURL     string
	QRCodeAPIBaseURL string
	PassportBaseURL  string

	UserAgent   string
	QRUserAgent string
	DefaultApp  string
}

var _ Driver = (*Pan115Driver)(nil)

// NewPan115Driver 创建 115 网盘驱动实例。
func NewPan115Driver(httpClient *http.Client) *Pan115Driver {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: defaultPan115HTTPTimeout}
	}
	return &Pan115Driver{
		httpClient:       httpClient,
		WebAPIBaseURL:    defaultPan115WebAPIBase,
		CDNWebAPIBaseURL: defaultPan115CDNWebAPIBase,
		LixianSSPURL:     defaultPan115LixianSSPURL,
		LixianWebURL:     defaultPan115LixianWebURL,
		QRCodeAPIBaseURL: defaultPan115QRCodeAPIBase,
		PassportBaseURL:  defaultPan115PassportBase,
		UserAgent:        defaultPan115UserAgent,
		QRUserAgent:      defaultPan115QRUserAgent,
		DefaultApp:       defaultPan115App,
	}
}

func (d *Pan115Driver) Meta() registry.DriveBrandMeta {
	return registry.DriveBrandMeta{
		Provider:                   "pan115",
		Label:                      "115 网盘",
		AuthKind:                   "cookie",
		ProvisionRootID:            "0",
		WriteScope:                 "parents",
		SupportsMagnet:             true,
		SupportsQRConfirm:          true,
		AssumeChineseSubsFromTitle: true,
		ResourceProviderKinds:      []string{"pansou-115", "prowlarr"},
	}
}

func (d *Pan115Driver) ParseUID(credential string) (string, bool) {
	cookie := normalizePan115Cookie(credential)
	m := pan115UIDRegex.FindStringSubmatch(cookie)
	if len(m) < 2 || m[1] == "" {
		return "", false
	}
	return m[1], true
}

func (d *Pan115Driver) IsAuthError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrAuthExpired) {
		return true
	}
	var authErr *Pan115AuthError
	if errors.As(err, &authErr) {
		return true
	}
	return pan115AuthErrnoTextRe.MatchString(err.Error())
}

func (d *Pan115Driver) StartQRLogin(ctx context.Context) (*QRSession, error) {
	endpoint := strings.TrimRight(d.QRCodeAPIBaseURL, "/") + "/api/1.0/web/1.0/token/"
	resp, err := d.doJSON(ctx, http.MethodGet, endpoint, d.qrHeaders(), nil)
	if err != nil {
		return nil, fmt.Errorf("获取 115 扫码令牌失败：%w", err)
	}
	data := asMap(resp["data"])
	uid := jsonString(data["uid"])
	if uid == "" {
		return nil, fmt.Errorf("获取 115 扫码令牌失败：响应缺少 uid")
	}
	qrContent := jsonString(data["qrcode"])
	if qrContent == "" {
		qrContent = "https://115.com/scan/dg-" + uid
	}
	app := d.DefaultApp
	if app == "" {
		app = defaultPan115App
	}
	now := time.Now()
	return &QRSession{
		Provider:  "pan115",
		SessionID: uid,
		UID:       uid,
		QRContent: qrContent,
		Extra: map[string]string{
			"uid":  uid,
			"time": jsonString(data["time"]),
			"sign": jsonString(data["sign"]),
			"app":  app,
		},
		CreatedAt: now,
		ExpiresAt: now.Add(5 * time.Minute),
	}, nil
}

func (d *Pan115Driver) PollQRLogin(ctx context.Context, sess *QRSession) (*QRPollResult, error) {
	if sess == nil {
		return nil, fmt.Errorf("115 扫码会话为空")
	}
	uid := sess.Extra["uid"]
	if uid == "" {
		uid = sess.UID
	}
	if uid == "" {
		uid = sess.SessionID
	}
	params := url.Values{}
	params.Set("uid", uid)
	params.Set("time", sess.Extra["time"])
	params.Set("sign", sess.Extra["sign"])
	params.Set("_", strconv.FormatInt(time.Now().UnixMilli(), 10))
	endpoint := strings.TrimRight(d.QRCodeAPIBaseURL, "/") + "/get/status/?" + params.Encode()

	resp, err := d.doJSON(ctx, http.MethodGet, endpoint, d.qrHeaders(), nil)
	if err != nil {
		return nil, fmt.Errorf("轮询 115 扫码状态失败：%w", err)
	}
	data := asMap(resp["data"])
	statusVal, hasStatus := jsonInt(data["status"])
	if !hasStatus {
		return &QRPollResult{Status: "waiting", Message: "等待手机扫码"}, nil
	}
	switch statusVal {
	case 1:
		return &QRPollResult{Status: "scanned", Message: "已扫码，请在手机端确认登录"}, nil
	case 2:
		app := sess.Extra["app"]
		if !pan115ValidQRLoginApps[app] {
			app = defaultPan115App
		}
		return d.exchangeQRCookie(ctx, uid, app)
	case -1:
		return &QRPollResult{Status: "expired", Message: "二维码已过期，请重新获取"}, nil
	case -2:
		return &QRPollResult{Status: "expired", Message: "已在手机端取消登录"}, nil
	default:
		return &QRPollResult{Status: "waiting", Message: "等待手机扫码"}, nil
	}
}

func (d *Pan115Driver) exchangeQRCookie(ctx context.Context, uid, app string) (*QRPollResult, error) {
	form := url.Values{}
	form.Set("account", uid)
	form.Set("app", app)
	endpoint := fmt.Sprintf("%s/app/1.0/%s/1.0/login/qrcode/", strings.TrimRight(d.PassportBaseURL, "/"), url.PathEscape(app))
	headers := d.qrHeaders()
	headers["Content-Type"] = "application/x-www-form-urlencoded;charset=UTF-8"

	resp, err := d.doJSON(ctx, http.MethodPost, endpoint, headers, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, fmt.Errorf("换取 115 登录凭证失败：%w", err)
	}
	data := asMap(resp["data"])
	cookieObj := asMap(data["cookie"])
	keys := []string{"UID", "CID", "SEID", "KID"}
	var pairs []string
	hasUID := false
	for _, k := range keys {
		if v := jsonString(cookieObj[k]); v != "" {
			pairs = append(pairs, k+"="+v)
			if k == "UID" {
				hasUID = true
			}
		}
	}
	if !hasUID {
		msg := pan115RespMessage(resp)
		if msg == "" {
			msg = "响应中缺少 UID Cookie"
		}
		return nil, fmt.Errorf("换取 115 登录凭证失败：%s", msg)
	}
	cookie := strings.Join(pairs, "; ")
	parsedUID, _ := d.ParseUID(cookie)
	if parsedUID == "" {
		parsedUID = jsonString(data["user_id"])
	}
	return &QRPollResult{
		Status:     "confirmed",
		Credential: cookie,
		UID:        parsedUID,
		Label:      jsonString(data["user_name"]),
		Message:    "115 网盘扫码登录成功",
	}, nil
}

func (d *Pan115Driver) ConfirmQRLogin(_ context.Context, sess *QRSession, input map[string]any) error {
	if sess == nil {
		return fmt.Errorf("115 扫码会话为空")
	}
	if sess.Extra == nil {
		sess.Extra = make(map[string]string)
	}
	if rawApp, ok := input["app"]; ok {
		app := strings.TrimSpace(fmt.Sprint(rawApp))
		if app == "" || !pan115ValidQRLoginApps[app] {
			return fmt.Errorf("不支持的 115 登录客户端类型：%s", app)
		}
		sess.Extra["app"] = app
	}
	return nil
}

func (d *Pan115Driver) ListDir(ctx context.Context, cred string, dirID string, page PageReq) (*DirPage, error) {
	cookie, err := requirePan115Cookie(cred)
	if err != nil {
		return nil, err
	}
	cid := strings.TrimSpace(dirID)
	if cid == "" {
		cid = "0"
	}
	offset := page.Offset
	if strings.TrimSpace(page.Cursor) != "" {
		parsed, convErr := strconv.Atoi(strings.TrimSpace(page.Cursor))
		if convErr != nil || parsed < 0 {
			return nil, fmt.Errorf("115 目录分页游标非法：%s", page.Cursor)
		}
		offset = parsed
	}
	if offset < 0 {
		offset = 0
	}
	limit := page.Limit
	if limit <= 0 {
		limit = defaultPan115ListLimit
	}
	if limit > defaultPan115MaxListLimit {
		limit = defaultPan115MaxListLimit
	}

	params := url.Values{}
	params.Set("aid", "1")
	params.Set("cid", cid)
	params.Set("o", "user_ptime")
	params.Set("asc", "1")
	params.Set("offset", strconv.Itoa(offset))
	params.Set("show_dir", "1")
	params.Set("limit", strconv.Itoa(limit))
	params.Set("snap", "0")
	params.Set("natsort", "0")
	params.Set("record_open_time", "1")
	params.Set("format", "json")
	params.Set("fc_mix", "0")

	endpoint := strings.TrimRight(d.WebAPIBaseURL, "/") + "/files?" + params.Encode()
	resp, err := d.doJSON(ctx, http.MethodGet, endpoint, d.apiHeaders(cookie, nil), nil)
	if err != nil {
		return nil, fmt.Errorf("读取 115 目录列表失败：%w", err)
	}
	if !pan115RespState(resp) {
		return nil, pan115FailureError(resp, "读取 115 目录列表失败")
	}
	// 115 会把已删除或无效的 cid 静默回退到根目录，必须核对响应返回的 cid。
	if cid != "0" {
		resolvedCID := jsonString(resp["cid"])
		if resolvedCID != cid {
			return nil, fmt.Errorf("115 目录不存在或已被删除：请求 cid=%s，实际返回 cid=%s", cid, resolvedCID)
		}
	}

	rawItems := asSlice(resp["data"])
	items := make([]Entry, 0, len(rawItems))
	for _, raw := range rawItems {
		item := asMap(raw)
		if len(item) == 0 {
			continue
		}
		isDir := pan115IsDirItem(item)
		var fileID string
		if isDir {
			fileID = firstNonEmpty(jsonString(item["cid"]), jsonString(item["id"]))
		} else {
			fileID = firstNonEmpty(jsonString(item["fid"]), jsonString(item["file_id"]), jsonString(item["id"]))
		}
		name := firstNonEmpty(jsonString(item["n"]), jsonString(item["name"]))
		if fileID == "" || name == "" {
			continue
		}
		size, _ := jsonInt64(item["s"])
		if size == 0 {
			size, _ = jsonInt64(item["size"])
		}
		items = append(items, Entry{
			FileID:     fileID,
			ParentID:   cid,
			Name:       name,
			IsDir:      isDir,
			SizeBytes:  size,
			ModifiedAt: firstNonEmpty(jsonString(item["t"]), jsonString(item["te"]), jsonString(item["tp"])),
			PickCode:   jsonString(item["pc"]),
		})
	}
	total, _ := jsonInt(resp["count"])
	nextOffset := offset + len(items)
	hasMore := len(items) > 0 && nextOffset < total
	dp := &DirPage{
		Items:   items,
		Total:   total,
		HasMore: hasMore,
	}
	if hasMore {
		dp.NextCursor = strconv.Itoa(nextOffset)
	}
	return dp, nil
}

func (d *Pan115Driver) Mkdir(ctx context.Context, cred string, parentID, name string) (string, error) {
	cookie, err := requirePan115Cookie(cred)
	if err != nil {
		return "", err
	}
	pid := strings.TrimSpace(parentID)
	if pid == "" {
		pid = "0"
	}
	form := url.Values{}
	form.Set("pid", pid)
	form.Set("cname", name)
	endpoint := strings.TrimRight(d.WebAPIBaseURL, "/") + "/files/add"
	resp, err := d.postForm(ctx, endpoint, cookie, form, nil)
	if err != nil {
		return "", fmt.Errorf("创建 115 目录失败：%w", err)
	}
	if !pan115RespState(resp) {
		return "", pan115FailureError(resp, "创建 115 目录失败")
	}
	data := asMap(resp["data"])
	dirID := firstNonEmpty(jsonString(resp["cid"]), jsonString(data["cid"]), jsonString(resp["file_id"]))
	if dirID == "" {
		return "", fmt.Errorf("创建 115 目录失败：响应缺少 cid")
	}
	return dirID, nil
}

func (d *Pan115Driver) Move(ctx context.Context, cred string, fileIDs []string, targetDirID string) error {
	if len(fileIDs) == 0 {
		return nil
	}
	cookie, err := requirePan115Cookie(cred)
	if err != nil {
		return err
	}
	form := url.Values{}
	form.Set("pid", strings.TrimSpace(targetDirID))
	for i, id := range fileIDs {
		form.Set(fmt.Sprintf("fid[%d]", i), id)
	}
	endpoint := strings.TrimRight(d.WebAPIBaseURL, "/") + "/files/move"
	resp, err := d.postForm(ctx, endpoint, cookie, form, nil)
	if err != nil {
		return fmt.Errorf("移动 115 文件失败：%w", err)
	}
	if !pan115RespState(resp) {
		return pan115FailureError(resp, "移动 115 文件失败")
	}
	return nil
}

func (d *Pan115Driver) Rename(ctx context.Context, cred string, fileID, newName string) error {
	cookie, err := requirePan115Cookie(cred)
	if err != nil {
		return err
	}
	form := url.Values{}
	form.Set(fmt.Sprintf("files_new_name[%s]", fileID), newName)
	endpoint := strings.TrimRight(d.WebAPIBaseURL, "/") + "/files/batch_rename"
	resp, err := d.postForm(ctx, endpoint, cookie, form, nil)
	if err != nil {
		return fmt.Errorf("重命名 115 文件失败：%w", err)
	}
	if !pan115RespState(resp) {
		return pan115FailureError(resp, "重命名 115 文件失败")
	}
	return nil
}

func (d *Pan115Driver) Delete(ctx context.Context, cred string, fileIDs []string) error {
	if len(fileIDs) == 0 {
		return nil
	}
	cookie, err := requirePan115Cookie(cred)
	if err != nil {
		return err
	}
	form := url.Values{}
	for i, id := range fileIDs {
		form.Set(fmt.Sprintf("fid[%d]", i), id)
	}
	endpoint := strings.TrimRight(d.WebAPIBaseURL, "/") + "/rb/delete"
	resp, err := d.postForm(ctx, endpoint, cookie, form, nil)
	if err != nil {
		return fmt.Errorf("删除 115 文件失败：%w", err)
	}
	if !pan115RespState(resp) {
		return pan115FailureError(resp, "删除 115 文件失败")
	}
	return nil
}

func (d *Pan115Driver) TransferShare(ctx context.Context, cred string, req ShareTransferReq) (*TransferResult, error) {
	cookie, err := requirePan115Cookie(cred)
	if err != nil {
		return nil, err
	}
	shareCode := strings.TrimSpace(req.ShareCode)
	receiveCode := strings.TrimSpace(req.Password)
	if shareCode == "" && strings.TrimSpace(req.ShareURL) != "" {
		parsedCode, parsedPwd, ok := parsePan115ShareURL(req.ShareURL)
		if !ok {
			return nil, fmt.Errorf("无法解析 115 分享链接：%s", req.ShareURL)
		}
		shareCode = parsedCode
		if receiveCode == "" {
			receiveCode = parsedPwd
		}
	}
	if shareCode == "" {
		return nil, fmt.Errorf("115 分享转存缺少分享码")
	}
	targetDirID := strings.TrimSpace(req.TargetDirID)
	if targetDirID == "" {
		targetDirID = "0"
	}

	form := url.Values{}
	form.Set("share_code", shareCode)
	form.Set("receive_code", receiveCode)
	form.Set("cid", targetDirID)
	extraHeaders := map[string]string{
		"Referer": fmt.Sprintf("https://115cdn.com/s/%s?password=%s&", url.PathEscape(shareCode), url.QueryEscape(receiveCode)),
		"Origin":  "https://115.com",
	}
	endpoint := strings.TrimRight(d.CDNWebAPIBaseURL, "/") + "/share/receive"
	resp, err := d.postForm(ctx, endpoint, cookie, form, extraHeaders)
	if err != nil {
		return nil, fmt.Errorf("转存 115 分享失败：%w", err)
	}
	if !pan115RespState(resp) {
		return nil, pan115FailureError(resp, "转存 115 分享失败")
	}
	msg := pan115RespMessage(resp)
	if msg == "" {
		msg = "115 分享转存成功"
	}
	return &TransferResult{
		Message:  msg,
		RawState: "completed",
	}, nil
}

func (d *Pan115Driver) AddOfflineMagnet(ctx context.Context, cred string, req MagnetReq) (*OfflineTask, error) {
	cookie, err := requirePan115Cookie(cred)
	if err != nil {
		return nil, err
	}
	rawURL := strings.TrimSpace(req.URL)
	if rawURL == "" {
		return nil, fmt.Errorf("115 离线任务 URL 不能为空")
	}
	targetDirID := strings.TrimSpace(req.TargetDirID)
	if targetDirID == "" {
		targetDirID = "0"
	}
	payloadBytes, err := json.Marshal(map[string]string{
		"url":        rawURL,
		"wp_path_id": targetDirID,
		"ac":         "add_task_url",
		"app_ver":    "99.99.99.99",
	})
	if err != nil {
		return nil, fmt.Errorf("序列化 115 离线请求失败：%w", err)
	}
	encrypted := lixianRSAEncrypt(payloadBytes)
	form := url.Values{}
	form.Set("data", encrypted)
	resp, err := d.postForm(ctx, d.LixianSSPURL, cookie, form, map[string]string{
		"User-Agent": defaultPan115AndroidUA,
	})
	if err != nil {
		return nil, fmt.Errorf("提交 115 离线任务失败：%w", err)
	}
	infoHash := extractMagnetInfoHash(rawURL)
	taskID := firstNonEmpty(jsonString(resp["info_hash"]), jsonString(asMap(resp["data"])["info_hash"]), infoHash)

	if isPan115OfflineExists(resp) {
		msg := pan115RespMessage(resp)
		if msg == "" {
			msg = "任务已存在"
		}
		return &OfflineTask{
			TaskID:  taskID,
			Status:  "queued",
			Message: msg,
		}, nil
	}
	if !pan115RespState(resp) {
		return nil, pan115FailureError(resp, "提交 115 离线任务失败")
	}
	msg := pan115RespMessage(resp)
	if msg == "" {
		msg = "离线任务已提交"
	}
	return &OfflineTask{
		TaskID:  taskID,
		Status:  "queued",
		Message: msg,
	}, nil
}

func (d *Pan115Driver) ProbeSpace(ctx context.Context, cred string) (*SpaceInfo, error) {
	cookie, err := requirePan115Cookie(cred)
	if err != nil {
		return nil, err
	}
	endpoint := strings.TrimRight(d.WebAPIBaseURL, "/") + "/user/space"
	resp, err := d.doJSON(ctx, http.MethodGet, endpoint, d.apiHeaders(cookie, map[string]string{
		"Referer": "https://115.com/",
	}), nil)
	if err != nil {
		return nil, fmt.Errorf("查询 115 网盘容量失败：%w", err)
	}
	if !pan115RespState(resp) {
		return nil, pan115FailureError(resp, "查询 115 网盘容量失败")
	}
	data := asMap(resp["data"])
	totalBytes, _ := jsonInt64(asMap(data["all_total"])["size"])
	usedBytes, _ := jsonInt64(asMap(data["all_use"])["size"])
	if totalBytes <= 0 {
		return nil, fmt.Errorf("查询 115 网盘容量失败：总容量无效")
	}
	return &SpaceInfo{
		TotalBytes: totalBytes,
		UsedBytes:  usedBytes,
	}, nil
}

func (d *Pan115Driver) postForm(
	ctx context.Context,
	rawURL string,
	cookie string,
	form url.Values,
	extra map[string]string,
) (map[string]any, error) {
	headers := d.apiHeaders(cookie, extra)
	headers["Content-Type"] = "application/x-www-form-urlencoded;charset=UTF-8"
	return d.doJSON(ctx, http.MethodPost, rawURL, headers, strings.NewReader(form.Encode()))
}

func (d *Pan115Driver) apiHeaders(cookie string, extra map[string]string) map[string]string {
	ua := d.UserAgent
	if ua == "" {
		ua = defaultPan115UserAgent
	}
	h := map[string]string{
		"Cookie":     cookie,
		"User-Agent": ua,
		"Accept":     "application/json, text/plain, */*",
	}
	for k, v := range extra {
		h[k] = v
	}
	return h
}

func (d *Pan115Driver) qrHeaders() map[string]string {
	ua := d.QRUserAgent
	if ua == "" {
		ua = defaultPan115QRUserAgent
	}
	return map[string]string{
		"User-Agent": ua,
		"Referer":    "https://115.com/",
		"Accept":     "application/json, text/plain, */*",
	}
}

// doJSON 所有 115 出站请求的唯一出口：发送前与重定向期间均强制执行 Guard115Host。
func (d *Pan115Driver) doJSON(
	ctx context.Context,
	method string,
	rawURL string,
	headers map[string]string,
	body io.Reader,
) (map[string]any, error) {
	if err := Guard115Host(rawURL); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, method, rawURL, body)
	if err != nil {
		return nil, fmt.Errorf("构造 115 请求失败：%w", err)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	if err := Guard115Request(req); err != nil {
		return nil, err
	}
	client := d.safeClient()
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("115 接口返回异常 HTTP 状态：%d", resp.StatusCode)
	}
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("读取 115 响应体失败：%w", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("解析 115 响应 JSON 失败：%w", err)
	}
	return parsed, nil
}

func (d *Pan115Driver) safeClient() *http.Client {
	base := d.httpClient
	if base == nil {
		base = &http.Client{Timeout: defaultPan115HTTPTimeout}
	}
	copied := *base
	prevCheck := base.CheckRedirect
	copied.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if err := Guard115Request(req); err != nil {
			return err
		}
		if prevCheck != nil {
			return prevCheck(req, via)
		}
		if len(via) >= 10 {
			return fmt.Errorf("重定向次数超过限制")
		}
		return nil
	}
	return &copied
}

func requirePan115Cookie(cred string) (string, error) {
	c := normalizePan115Cookie(cred)
	if c == "" {
		return "", fmt.Errorf("115 Cookie 凭证不能为空")
	}
	return c, nil
}

func normalizePan115Cookie(cookie string) string {
	trimmed := strings.TrimSpace(cookie)
	if len(trimmed) >= 2 && strings.HasPrefix(trimmed, `"`) && strings.HasSuffix(trimmed, `"`) {
		return strings.TrimSpace(trimmed[1 : len(trimmed)-1])
	}
	return trimmed
}

func pan115RespState(resp map[string]any) bool {
	if resp == nil {
		return false
	}
	switch v := resp["state"].(type) {
	case bool:
		return v
	case float64:
		return v == 1
	case string:
		return v == "1" || strings.EqualFold(v, "true")
	default:
		return false
	}
}

func pan115RespMessage(resp map[string]any) string {
	for _, k := range []string{"msg", "message", "error_msg", "error", "errtype"} {
		if s := jsonString(resp[k]); s != "" {
			return s
		}
	}
	return ""
}

func pan115RespErrno(resp map[string]any) (int, bool) {
	for _, k := range []string{"errno", "errNo", "errcode"} {
		if n, ok := jsonInt(resp[k]); ok {
			return n, true
		}
	}
	return 0, false
}

func isPan115OfflineExists(resp map[string]any) bool {
	for _, k := range []string{"errcode", "errno", "code"} {
		if n, ok := jsonInt(resp[k]); ok && n == pan115OfflineTaskExistsCode {
			return true
		}
	}
	return strings.Contains(pan115RespMessage(resp), "已存在")
}

func pan115FailureError(resp map[string]any, prefix string) error {
	msg := pan115RespMessage(resp)
	errno, hasErrno := pan115RespErrno(resp)
	if (hasErrno && (errno == pan115AuthErrnoLegacy || errno == pan115AuthErrnoTimeout)) || pan115AuthMsgRe.MatchString(msg) {
		return &Pan115AuthError{Errno: errno, Message: msg}
	}
	if hasErrno {
		return fmt.Errorf("%s：errno=%d %s", prefix, errno, msg)
	}
	if msg != "" {
		return fmt.Errorf("%s：%s", prefix, msg)
	}
	return fmt.Errorf("%s：接口返回失败状态", prefix)
}

func pan115IsDirItem(item map[string]any) bool {
	if b, ok := item["isDirectory"].(bool); ok {
		return b
	}
	if fc, ok := jsonInt(item["fc"]); ok && fc == 0 {
		return true
	}
	_, hasCID := item["cid"]
	_, hasFID := item["fid"]
	_, hasFileID := item["file_id"]
	return hasCID && !hasFID && !hasFileID
}

func parsePan115ShareURL(raw string) (shareCode, receiveCode string, ok bool) {
	m := pan115ShareURLRegex.FindStringSubmatch(raw)
	if len(m) < 2 || m[1] == "" {
		return "", "", false
	}
	shareCode = m[1]
	if len(m) >= 3 && m[2] != "" {
		if q, err := url.ParseQuery(m[2]); err == nil {
			receiveCode = firstNonEmpty(q.Get("password"), q.Get("pwd"))
		}
	}
	return shareCode, receiveCode, true
}

func extractMagnetInfoHash(rawURL string) string {
	m := pan115MagnetInfoHashRe.FindStringSubmatch(rawURL)
	if len(m) < 2 {
		return ""
	}
	raw := m[1]
	if len(raw) == 40 {
		if _, err := hex.DecodeString(raw); err == nil {
			return strings.ToLower(raw)
		}
	}
	if len(raw) == 32 {
		if decoded, err := base32ToHex(raw); err == nil {
			return decoded
		}
	}
	return ""
}

func base32ToHex(input string) (string, error) {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
	upper := strings.ToUpper(input)
	var bits strings.Builder
	for i := 0; i < len(upper); i++ {
		idx := strings.IndexByte(alphabet, upper[i])
		if idx < 0 {
			return "", fmt.Errorf("非法 base32 字符")
		}
		bits.WriteString(fmt.Sprintf("%05b", idx))
	}
	bitStr := bits.String()
	var out strings.Builder
	for i := 0; i+8 <= len(bitStr); i += 8 {
		v, err := strconv.ParseUint(bitStr[i:i+8], 2, 8)
		if err != nil {
			return "", err
		}
		out.WriteString(fmt.Sprintf("%02x", v))
	}
	return out.String(), nil
}

// xor115 忠实复刻 115 lixianssp 请求体异或规则。
func xor115(src, key []byte) []byte {
	out := make([]byte, len(src))
	head := len(src) % 4
	for k := 0; k < head; k++ {
		out[k] = src[k] ^ key[k]
	}
	for a := head; a < len(src); a += len(key) {
		size := len(key)
		if len(src)-a < size {
			size = len(src) - a
		}
		for k := 0; k < size; k++ {
			out[a+k] = src[a+k] ^ key[k]
		}
	}
	return out
}

func lixianRSAEncrypt(data []byte) string {
	reversed := xor115(data, pan115LixianRSAKey)
	for i, j := 0, len(reversed)-1; i < j; i, j = i+1, j-1 {
		reversed[i], reversed[j] = reversed[j], reversed[i]
	}
	xorData := make([]byte, 16+len(reversed))
	copy(xorData[16:], xor115(reversed, pan115LixianGKeyL))

	var cipherBuf bytes.Buffer
	for offset := 0; offset < len(xorData); offset += 117 {
		end := offset + 117
		if end > len(xorData) {
			end = len(xorData)
		}
		chunk := xorData[offset:end]
		block := make([]byte, 128)
		fill := 126 - len(chunk)
		for k := 0; k < fill; k++ {
			block[1+k] = 0x02
		}
		copy(block[2+fill:], chunk)
		c := new(big.Int).Exp(new(big.Int).SetBytes(block), pan115LixianRSAExponent, pan115LixianRSAModulus)
		padded := make([]byte, 128)
		cBytes := c.Bytes()
		copy(padded[128-len(cBytes):], cBytes)
		cipherBuf.Write(padded)
	}
	return base64.StdEncoding.EncodeToString(cipherBuf.Bytes())
}

// randomHexToken 生成随机十六进制请求标识（供阿里系扫码等复用）。
func randomHexToken(byteLen int) string {
	buf := make([]byte, byteLen)
	if _, err := rand.Read(buf); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 16)
	}
	return hex.EncodeToString(buf)
}

func asMap(v any) map[string]any {
	if m, ok := v.(map[string]any); ok && m != nil {
		return m
	}
	return map[string]any{}
}

func asSlice(v any) []any {
	if s, ok := v.([]any); ok {
		return s
	}
	return nil
}

func jsonString(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case float64:
		return strconv.FormatInt(int64(t), 10)
	case json.Number:
		return t.String()
	case bool:
		return strconv.FormatBool(t)
	default:
		return ""
	}
}

func jsonInt(v any) (int, bool) {
	n, ok := jsonInt64(v)
	return int(n), ok
}

func jsonInt64(v any) (int64, bool) {
	switch t := v.(type) {
	case float64:
		return int64(t), true
	case int:
		return int64(t), true
	case int64:
		return t, true
	case string:
		s := strings.TrimSpace(t)
		if s == "" {
			return 0, false
		}
		if n, err := strconv.ParseInt(s, 10, 64); err == nil {
			return n, true
		}
		if f, err := strconv.ParseFloat(s, 64); err == nil {
			return int64(f), true
		}
		return 0, false
	case json.Number:
		n, err := t.Int64()
		return n, err == nil
	default:
		return 0, false
	}
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}
