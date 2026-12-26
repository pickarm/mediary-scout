package drives

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/pickarm/mediary-scout/v2/internal/registry"
)

const (
	alibabaAuthCode          = 31001
	alibabaCASOKStatus       = 2000000
	alibabaCASExpiredStatus  = 50004002
	alibabaDefaultPageSize   = 50
	alibabaMaxPageSize       = 100
	alibabaDefaultPollRetry  = 12
	alibabaDefaultPollDelay  = 800 * time.Millisecond
	alibabaDefaultTimeout    = 20 * time.Second
	alibabaMaxRedirectHops   = 6
	alibabaDefaultCASBrowser = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36"
)

var (
	alibabaUIDRegex          = regexp.MustCompile(`(?:^|;|\s)__uid=([^;]+)`)
	alibabaKPSRegex          = regexp.MustCompile(`(?:^|;|\s)__kps=([^;]+)`)
	alibabaAuthCodeTextRegex = regexp.MustCompile(`(?i)\b(?:code|errno)[=:]\s*31001\b`)
	alibabaAuthMsgRegex      = regexp.MustCompile(`(?i)require login|未登录|登录|登陆|relogin`)
	alibabaQRExpiredMsgRegex = regexp.MustCompile(`(?i)expire|invalid|过期|失效`)
)

// alibabaFamilyProfile 描述阿里系同协议网盘（夸克 / UC）的差异配置，逻辑完全共享。
type alibabaFamilyProfile struct {
	provider              string
	label                 string
	errorPrefix           string
	resourceProviderKinds []string

	baseURL string
	query   string
	ua      string
	referer string
	origin  string

	casClientID     string
	casBaseURL      string
	qrContentFn     func(token, clientID string) string
	accountInfoPath string
	accountHost     string
	driveCookieKeys []string
	redirectHosts   []string
	shareURLRegex   *regexp.Regexp
}

var (
	quarkProfile = alibabaFamilyProfile{
		provider:              "quark",
		label:                 "夸克网盘",
		errorPrefix:           "QUARK",
		resourceProviderKinds: []string{"pansou-quark"},
		baseURL:               "https://drive-pc.quark.cn",
		query:                 "pr=ucpro&fr=pc&uc_param_str=",
		ua:                    alibabaDefaultCASBrowser,
		referer:               "https://pan.quark.cn/",
		origin:                "https://pan.quark.cn",
		casClientID:           "532",
		casBaseURL:            "https://uop.quark.cn/cas/ajax",
		qrContentFn: func(token, clientID string) string {
			return fmt.Sprintf("https://su.quark.cn/4_eMHBJ?token=%s&client_id=%s&v=1.2&uc_param_str=", url.QueryEscape(token), clientID)
		},
		accountInfoPath: "/account/info",
		accountHost:     "https://pan.quark.cn",
		driveCookieKeys: []string{"__pus", "__uid", "__kps", "__ktd", "__puus", "_UP_A4A_11_", "_UP_D_"},
		redirectHosts:   []string{"pan.quark.cn", "quark.cn", "uop.quark.cn"},
		shareURLRegex:   regexp.MustCompile(`^\s*(?:https?://)?pan\.quark\.cn/s/([0-9a-zA-Z]+)(?:[?#]([^#]*))?`),
	}

	ucProfile = alibabaFamilyProfile{
		provider:              "uc",
		label:                 "UC网盘",
		errorPrefix:           "UC",
		resourceProviderKinds: []string{"pansou-uc"},
		baseURL:               "https://pc-api.uc.cn",
		query:                 "pr=UCBrowser&fr=pc&sys=darwin&ve=1.8.6",
		ua:                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) uc-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch",
		referer:               "https://drive.uc.cn",
		origin:                "https://drive.uc.cn",
		casClientID:           "381",
		casBaseURL:            "https://api.open.uc.cn/cas/ajax",
		qrContentFn: func(token, clientID string) string {
			return fmt.Sprintf(
				"https://su.uc.cn/1_n0ZCv?uc_param_str=dsdnfrpfbivesscpgimibtbmnijblauputogpintnwktprchmt&token=%s&client_id=%s&uc_biz_str=S%%3Acustom%%7CC%%3Atitlebar_fix",
				url.QueryEscape(token),
				clientID,
			)
		},
		accountInfoPath: "/account/info",
		accountHost:     "https://drive.uc.cn",
		driveCookieKeys: []string{
			"__pus", "__uid", "__kps", "__ktd", "__puus",
			"_UP_A4A_11_", "_UP_D_", "_UP_F7E_8D_", "_UP_RI_", "_UP_28A_52_", "_UP_6D1_64_", "ctoken",
		},
		redirectHosts: []string{"drive.uc.cn", "uc.cn", "api.open.uc.cn"},
		shareURLRegex: regexp.MustCompile(`^\s*(?:https?://)?drive\.uc\.cn/s/([0-9a-zA-Z]+)(?:[?#]([^#]*))?`),
	}
)

// AlibabaAuthError 表示夸克或 UC 凭证失效（code=31001）。
type AlibabaAuthError struct {
	Label   string
	Code    int
	Message string
}

func (e *AlibabaAuthError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("%s凭证失效（code=%d）：%s", e.Label, e.Code, e.Message)
	}
	return fmt.Sprintf("%s凭证失效（code=%d）", e.Label, e.Code)
}

func (e *AlibabaAuthError) Unwrap() error {
	return ErrAuthExpired
}

// AlibabaDriver 夸克网盘与 UC 网盘共享的协议驱动实现。
type AlibabaDriver struct {
	profile    alibabaFamilyProfile
	httpClient *http.Client

	// 以下字段支持在测试中覆盖为 httptest.Server 地址与零延迟休眠。
	BaseURL         string
	CASBaseURL      string
	AccountInfoBase string
	PollAttempts    int
	PollDelay       time.Duration
	Sleep           func(ctx context.Context, d time.Duration) error
}

var _ Driver = (*AlibabaDriver)(nil)

func newAlibabaDriver(profile alibabaFamilyProfile, httpClient *http.Client) *AlibabaDriver {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: alibabaDefaultTimeout}
	}
	return &AlibabaDriver{
		profile:         profile,
		httpClient:      httpClient,
		BaseURL:         profile.baseURL,
		CASBaseURL:      profile.casBaseURL,
		AccountInfoBase: profile.accountHost,
		PollAttempts:    alibabaDefaultPollRetry,
		PollDelay:       alibabaDefaultPollDelay,
		Sleep:           defaultCtxSleep,
	}
}

// NewQuarkDriver 创建夸克网盘驱动实例（复用阿里系协议内核）。
func NewQuarkDriver(httpClient *http.Client) *AlibabaDriver {
	return newAlibabaDriver(quarkProfile, httpClient)
}

// NewUCDriver 创建 UC 网盘驱动实例（复用阿里系协议内核）。
func NewUCDriver(httpClient *http.Client) *AlibabaDriver {
	return newAlibabaDriver(ucProfile, httpClient)
}

func (d *AlibabaDriver) Meta() registry.DriveBrandMeta {
	return registry.DriveBrandMeta{
		Provider:                   d.profile.provider,
		Label:                      d.profile.label,
		AuthKind:                   "cookie",
		ProvisionRootID:            "0",
		WriteScope:                 "parents",
		SupportsMagnet:             false,
		SupportsQRConfirm:          false,
		AssumeChineseSubsFromTitle: true,
		ResourceProviderKinds:      append([]string(nil), d.profile.resourceProviderKinds...),
	}
}

func (d *AlibabaDriver) ParseUID(credential string) (string, bool) {
	cookie := normalizePan115Cookie(credential)
	if m := alibabaUIDRegex.FindStringSubmatch(cookie); len(m) >= 2 {
		if uid := strings.TrimSpace(m[1]); uid != "" {
			return uid, true
		}
	}
	if m := alibabaKPSRegex.FindStringSubmatch(cookie); len(m) >= 2 {
		if kps := strings.TrimSpace(m[1]); kps != "" {
			return kps, true
		}
	}
	return "", false
}

func (d *AlibabaDriver) IsAuthError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrAuthExpired) {
		return true
	}
	var authErr *AlibabaAuthError
	if errors.As(err, &authErr) {
		return true
	}
	return alibabaAuthCodeTextRegex.MatchString(err.Error())
}

func (d *AlibabaDriver) StartQRLogin(ctx context.Context) (*QRSession, error) {
	q := url.Values{}
	q.Set("client_id", d.profile.casClientID)
	q.Set("v", "1.2")
	q.Set("request_id", randomHexToken(12))
	q.Set("uc_param_str", "")
	endpoint := strings.TrimRight(d.CASBaseURL, "/") + "/getTokenForQrcodeLogin?" + q.Encode()

	resp, err := d.doJSON(ctx, http.MethodGet, endpoint, d.casHeaders(nil), nil)
	if err != nil {
		return nil, fmt.Errorf("获取%s扫码令牌失败：%w", d.profile.label, err)
	}
	members := asMap(asMap(resp["data"])["members"])
	token := jsonString(members["token"])
	if token == "" {
		return nil, fmt.Errorf("获取%s扫码令牌失败：响应缺少 token", d.profile.label)
	}
	now := time.Now()
	return &QRSession{
		Provider:  d.profile.provider,
		SessionID: token,
		QRContent: d.profile.qrContentFn(token, d.profile.casClientID),
		Extra: map[string]string{
			"token": token,
		},
		CreatedAt: now,
		ExpiresAt: now.Add(5 * time.Minute),
	}, nil
}

func (d *AlibabaDriver) PollQRLogin(ctx context.Context, sess *QRSession) (*QRPollResult, error) {
	if sess == nil {
		return nil, fmt.Errorf("%s扫码会话为空", d.profile.label)
	}
	token := sess.Extra["token"]
	if token == "" {
		token = sess.SessionID
	}
	q := url.Values{}
	q.Set("client_id", d.profile.casClientID)
	q.Set("v", "1.2")
	q.Set("request_id", randomHexToken(12))
	q.Set("token", token)
	q.Set("uc_param_str", "")
	endpoint := strings.TrimRight(d.CASBaseURL, "/") + "/getServiceTicketByQrcodeToken?" + q.Encode()

	resp, err := d.doJSON(ctx, http.MethodGet, endpoint, d.casHeaders(nil), nil)
	if err != nil {
		return nil, fmt.Errorf("轮询%s扫码状态失败：%w", d.profile.label, err)
	}
	status, _ := jsonInt(resp["status"])
	members := asMap(asMap(resp["data"])["members"])
	ticket := jsonString(members["service_ticket"])
	if status == alibabaCASOKStatus && ticket != "" {
		return d.exchangeServiceTicket(ctx, ticket)
	}
	msg := jsonString(resp["message"])
	if status == alibabaCASExpiredStatus || alibabaQRExpiredMsgRegex.MatchString(msg) {
		return &QRPollResult{Status: "expired", Message: "二维码已过期，请重新获取"}, nil
	}
	return &QRPollResult{Status: "waiting", Message: "等待手机扫码确认"}, nil
}

func (d *AlibabaDriver) exchangeServiceTicket(ctx context.Context, ticket string) (*QRPollResult, error) {
	jar := make(map[string]string)
	nextURL := fmt.Sprintf(
		"%s%s?st=%s&fr=pc&platform=pc",
		strings.TrimRight(d.AccountInfoBase, "/"),
		d.profile.accountInfoPath,
		url.QueryEscape(ticket),
	)
	client := d.noRedirectClient()
	for hop := 0; hop < alibabaMaxRedirectHops && nextURL != ""; hop++ {
		if !d.isAllowedRedirectURL(nextURL) {
			return nil, fmt.Errorf("%s换取凭证失败：重定向越出允许域名（%s）", d.profile.label, nextURL)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, nextURL, nil)
		if err != nil {
			return nil, fmt.Errorf("%s构造凭证换取请求失败：%w", d.profile.label, err)
		}
		for k, v := range d.casHeaders(jar) {
			req.Header.Set(k, v)
		}
		resp, err := client.Do(req)
		if err != nil {
			return nil, fmt.Errorf("%s换取登录凭证请求失败：%w", d.profile.label, err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()

		for _, raw := range resp.Header.Values("Set-Cookie") {
			absorbSetCookie(jar, raw)
		}
		if resp.StatusCode >= 300 && resp.StatusCode < 400 {
			loc := resp.Header.Get("Location")
			if loc != "" {
				nextURL = resolveURL(nextURL, loc)
				continue
			}
		}
		nextURL = ""
	}

	var pairs []string
	for _, k := range d.profile.driveCookieKeys {
		if v := jar[k]; v != "" {
			pairs = append(pairs, k+"="+v)
		}
	}
	cookie := strings.Join(pairs, "; ")
	uid, hasUID := d.ParseUID(cookie)
	if jar["__pus"] == "" || !hasUID {
		return nil, fmt.Errorf("%s换取登录凭证失败：缺少 __pus 或 __uid Cookie", d.profile.label)
	}
	return &QRPollResult{
		Status:     "confirmed",
		Credential: cookie,
		UID:        uid,
		Message:    d.profile.label + "扫码登录成功",
	}, nil
}

func (d *AlibabaDriver) ConfirmQRLogin(_ context.Context, _ *QRSession, _ map[string]any) error {
	return fmt.Errorf("%w：%s无需二次确认", ErrUnsupported, d.profile.label)
}

func (d *AlibabaDriver) ListDir(ctx context.Context, cred string, dirID string, page PageReq) (*DirPage, error) {
	cookie, err := d.requireCookie(cred)
	if err != nil {
		return nil, err
	}
	pdir := strings.TrimSpace(dirID)
	if pdir == "" {
		pdir = "0"
	}
	limit := page.Limit
	if limit <= 0 {
		limit = alibabaDefaultPageSize
	}
	if limit > alibabaMaxPageSize {
		limit = alibabaMaxPageSize
	}
	nativePage := 1
	if cur := strings.TrimSpace(page.Cursor); cur != "" {
		parsed, convErr := strconv.Atoi(cur)
		if convErr != nil || parsed < 1 {
			return nil, fmt.Errorf("%s目录分页游标非法：%s", d.profile.label, cur)
		}
		nativePage = parsed
	} else if page.Offset > 0 {
		nativePage = page.Offset/limit + 1
	}

	params := [][2]string{
		{"pdir_fid", pdir},
		{"_page", strconv.Itoa(nativePage)},
		{"_size", strconv.Itoa(limit)},
		{"_fetch_total", "1"},
		{"_sort", "file_type:asc,updated_at:desc"},
	}
	resp, err := d.getAPI(ctx, cookie, "/1/clouddrive/file/sort", params)
	if err != nil {
		return nil, fmt.Errorf("读取%s目录列表失败：%w", d.profile.label, err)
	}
	data, err := d.unwrap(resp, "读取目录列表失败")
	if err != nil {
		return nil, err
	}
	dataMap := asMap(data)
	rawList := asSlice(dataMap["list"])
	items := make([]Entry, 0, len(rawList))
	for _, raw := range rawList {
		item := asMap(raw)
		fid := jsonString(item["fid"])
		name := jsonString(item["file_name"])
		if fid == "" || name == "" {
			continue
		}
		size, _ := jsonInt64(item["size"])
		isDir, _ := item["dir"].(bool)
		parent := firstNonEmpty(jsonString(item["pdir_fid"]), pdir)
		items = append(items, Entry{
			FileID:     fid,
			ParentID:   parent,
			Name:       name,
			IsDir:      isDir,
			SizeBytes:  size,
			ModifiedAt: jsonString(item["updated_at"]),
		})
	}

	total, hasTotal := jsonInt(asMap(resp["metadata"])["_total"])
	if !hasTotal {
		if t, ok := jsonInt(dataMap["total"]); ok {
			total, hasTotal = t, true
		} else if t, ok := jsonInt(dataMap["total_count"]); ok {
			total, hasTotal = t, true
		}
	}
	hasMore := false
	if len(items) > 0 {
		if hasTotal {
			hasMore = nativePage*limit < total
		} else {
			hasMore = len(items) >= limit
		}
	}
	dp := &DirPage{
		Items:   items,
		Total:   total,
		HasMore: hasMore,
	}
	if hasMore {
		dp.NextCursor = strconv.Itoa(nativePage + 1)
	}
	return dp, nil
}

func (d *AlibabaDriver) Mkdir(ctx context.Context, cred string, parentID, name string) (string, error) {
	cookie, err := d.requireCookie(cred)
	if err != nil {
		return "", err
	}
	pdir := strings.TrimSpace(parentID)
	if pdir == "" {
		pdir = "0"
	}
	resp, err := d.postAPI(ctx, cookie, "/1/clouddrive/file", map[string]any{
		"pdir_fid":      pdir,
		"file_name":     name,
		"dir_path":      "",
		"dir_init_lock": false,
	})
	if err != nil {
		return "", fmt.Errorf("创建%s目录失败：%w", d.profile.label, err)
	}
	data, err := d.unwrap(resp, "创建目录失败")
	if err != nil {
		return "", err
	}
	fid := jsonString(asMap(data)["fid"])
	if fid == "" {
		return "", fmt.Errorf("创建%s目录失败：响应缺少 data.fid", d.profile.label)
	}
	return fid, nil
}

func (d *AlibabaDriver) Move(ctx context.Context, cred string, fileIDs []string, targetDirID string) error {
	if len(fileIDs) == 0 {
		return nil
	}
	cookie, err := d.requireCookie(cred)
	if err != nil {
		return err
	}
	resp, err := d.postAPI(ctx, cookie, "/1/clouddrive/file/move", map[string]any{
		"filelist":     fileIDs,
		"to_pdir_fid":  strings.TrimSpace(targetDirID),
		"exclude_fids": []string{},
		"action_type":  1,
	})
	if err != nil {
		return fmt.Errorf("移动%s文件失败：%w", d.profile.label, err)
	}
	return d.awaitTask(ctx, cookie, resp, "移动文件失败")
}

func (d *AlibabaDriver) Rename(ctx context.Context, cred string, fileID, newName string) error {
	cookie, err := d.requireCookie(cred)
	if err != nil {
		return err
	}
	resp, err := d.postAPI(ctx, cookie, "/1/clouddrive/file/rename", map[string]any{
		"fid":       fileID,
		"file_name": newName,
	})
	if err != nil {
		return fmt.Errorf("重命名%s文件失败：%w", d.profile.label, err)
	}
	_, err = d.unwrap(resp, "重命名文件失败")
	return err
}

func (d *AlibabaDriver) Delete(ctx context.Context, cred string, fileIDs []string) error {
	if len(fileIDs) == 0 {
		return nil
	}
	cookie, err := d.requireCookie(cred)
	if err != nil {
		return err
	}
	resp, err := d.postAPI(ctx, cookie, "/1/clouddrive/file/delete", map[string]any{
		"action_type":  2,
		"filelist":     fileIDs,
		"exclude_fids": []string{},
	})
	if err != nil {
		return fmt.Errorf("删除%s文件失败：%w", d.profile.label, err)
	}
	return d.awaitTask(ctx, cookie, resp, "删除文件失败")
}

func (d *AlibabaDriver) TransferShare(ctx context.Context, cred string, req ShareTransferReq) (*TransferResult, error) {
	cookie, err := d.requireCookie(cred)
	if err != nil {
		return nil, err
	}
	pwdID := strings.TrimSpace(req.ShareCode)
	passcode := strings.TrimSpace(req.Password)
	if pwdID == "" && strings.TrimSpace(req.ShareURL) != "" {
		parsedID, parsedPwd, ok := d.parseShareURL(req.ShareURL)
		if !ok {
			return nil, fmt.Errorf("无法解析%s分享链接：%s", d.profile.label, req.ShareURL)
		}
		pwdID = parsedID
		if passcode == "" {
			passcode = parsedPwd
		}
	}
	if pwdID == "" {
		return nil, fmt.Errorf("%s分享转存缺少分享码 pwd_id", d.profile.label)
	}
	targetDirID := strings.TrimSpace(req.TargetDirID)
	if targetDirID == "" {
		targetDirID = "0"
	}

	// 第 1 步：换取分享 stoken。
	tokenResp, err := d.postAPI(ctx, cookie, "/1/clouddrive/share/sharepage/token", map[string]any{
		"pwd_id":   pwdID,
		"passcode": passcode,
	})
	if err != nil {
		return nil, fmt.Errorf("获取%s分享令牌失败：%w", d.profile.label, err)
	}
	tokenData, err := d.unwrap(tokenResp, "获取分享令牌失败")
	if err != nil {
		return nil, err
	}
	stoken := jsonString(asMap(tokenData)["stoken"])
	if stoken == "" {
		return nil, fmt.Errorf("获取%s分享令牌失败：响应缺少 data.stoken", d.profile.label)
	}

	// 第 2 步：读取分享详情获取 fid 与 share_fid_token。
	detailResp, err := d.getAPI(ctx, cookie, "/1/clouddrive/share/sharepage/detail", [][2]string{
		{"pwd_id", pwdID},
		{"stoken", stoken},
		{"pdir_fid", "0"},
		{"force", "0"},
		{"_page", "1"},
		{"_size", strconv.Itoa(alibabaDefaultPageSize)},
		{"_fetch_banner", "0"},
		{"_fetch_share", "0"},
		{"_fetch_total", "1"},
		{"_sort", "file_type:asc,updated_at:desc"},
	})
	if err != nil {
		return nil, fmt.Errorf("获取%s分享详情失败：%w", d.profile.label, err)
	}
	detailData, err := d.unwrap(detailResp, "获取分享详情失败")
	if err != nil {
		return nil, err
	}
	rawItems := asSlice(asMap(detailData)["list"])
	var fidList, fidTokenList, dirIDs []string
	for _, raw := range rawItems {
		item := asMap(raw)
		fid := jsonString(item["fid"])
		if fid == "" {
			continue
		}
		fidList = append(fidList, fid)
		if tok := jsonString(item["share_fid_token"]); tok != "" {
			fidTokenList = append(fidTokenList, tok)
		}
		if isDir, _ := item["dir"].(bool); isDir {
			dirIDs = append(dirIDs, fid)
		}
	}
	if len(fidList) == 0 {
		return nil, fmt.Errorf("%s分享转存失败：分享内没有可转存的文件", d.profile.label)
	}

	// 第 3 步：提交转存任务。
	saveResp, err := d.postAPI(ctx, cookie, "/1/clouddrive/share/sharepage/save", map[string]any{
		"fid_list":       fidList,
		"fid_token_list": fidTokenList,
		"to_pdir_fid":    targetDirID,
		"pwd_id":         pwdID,
		"stoken":         stoken,
		"pdir_fid":       "0",
		"scene":          "link",
	})
	if err != nil {
		return nil, fmt.Errorf("提交%s分享转存任务失败：%w", d.profile.label, err)
	}
	saveData, err := d.unwrap(saveResp, "提交分享转存任务失败")
	if err != nil {
		return nil, err
	}
	taskID := jsonString(asMap(saveData)["task_id"])
	if taskID == "" {
		return nil, fmt.Errorf("提交%s分享转存任务失败：响应缺少 data.task_id", d.profile.label)
	}

	// 第 4 步：轮询异步任务结果。
	completed, err := d.pollTask(ctx, cookie, taskID)
	if err != nil {
		return nil, err
	}
	rawState := "running"
	msg := d.profile.label + "转存任务仍在处理中"
	if completed {
		rawState = "completed"
		msg = d.profile.label + "分享转存完成"
	}
	return &TransferResult{
		TaskID:   taskID,
		FileIDs:  fidList,
		DirIDs:   dirIDs,
		Message:  msg,
		RawState: rawState,
	}, nil
}

func (d *AlibabaDriver) AddOfflineMagnet(_ context.Context, _ string, _ MagnetReq) (*OfflineTask, error) {
	return nil, fmt.Errorf("%w：%s不支持磁力离线下载（无可用 Web API），请改用分享链", ErrUnsupported, d.profile.label)
}

func (d *AlibabaDriver) ProbeSpace(ctx context.Context, cred string) (*SpaceInfo, error) {
	cookie, err := d.requireCookie(cred)
	if err != nil {
		return nil, err
	}
	resp, err := d.getAPI(ctx, cookie, "/1/clouddrive/member", nil)
	if err != nil {
		return nil, fmt.Errorf("查询%s容量失败：%w", d.profile.label, err)
	}
	data, err := d.unwrap(resp, "查询容量失败")
	if err != nil {
		return nil, err
	}
	dataMap := asMap(data)
	totalBytes, _ := jsonInt64(dataMap["total_capacity"])
	usedBytes, _ := jsonInt64(dataMap["use_capacity"])
	if totalBytes <= 0 {
		return nil, fmt.Errorf("查询%s容量失败：总容量无效", d.profile.label)
	}
	return &SpaceInfo{
		TotalBytes: totalBytes,
		UsedBytes:  usedBytes,
	}, nil
}

func (d *AlibabaDriver) awaitTask(ctx context.Context, cookie string, resp map[string]any, prefix string) error {
	data, err := d.unwrap(resp, prefix)
	if err != nil {
		return err
	}
	taskID := jsonString(asMap(data)["task_id"])
	if taskID == "" {
		return nil
	}
	completed, err := d.pollTask(ctx, cookie, taskID)
	if err != nil {
		return err
	}
	if !completed {
		return fmt.Errorf("%s%s：异步任务超时未完成（task_id=%s）", d.profile.label, prefix, taskID)
	}
	return nil
}

func (d *AlibabaDriver) pollTask(ctx context.Context, cookie, taskID string) (bool, error) {
	attempts := d.PollAttempts
	if attempts <= 0 {
		attempts = alibabaDefaultPollRetry
	}
	sleepFn := d.Sleep
	if sleepFn == nil {
		sleepFn = defaultCtxSleep
	}
	for i := 0; i < attempts; i++ {
		resp, err := d.getAPI(ctx, cookie, "/1/clouddrive/task", [][2]string{
			{"task_id", taskID},
			{"retry_index", strconv.Itoa(i)},
		})
		if err != nil {
			return false, fmt.Errorf("轮询%s任务状态失败：%w", d.profile.label, err)
		}
		data, err := d.unwrap(resp, "轮询任务状态失败")
		if err != nil {
			return false, err
		}
		status, _ := jsonInt(asMap(data)["status"])
		if status == 2 {
			return true, nil
		}
		if status == 3 {
			return false, fmt.Errorf("%s异步任务执行失败（task_id=%s）", d.profile.label, taskID)
		}
		if i+1 < attempts && d.PollDelay > 0 {
			if err := sleepFn(ctx, d.PollDelay); err != nil {
				return false, err
			}
		}
	}
	return false, nil
}

func (d *AlibabaDriver) getAPI(ctx context.Context, cookie, path string, params [][2]string) (map[string]any, error) {
	q, err := url.ParseQuery(d.profile.query)
	if err != nil {
		return nil, err
	}
	for _, kv := range params {
		q.Set(kv[0], kv[1])
	}
	endpoint := strings.TrimRight(d.BaseURL, "/") + path + "?" + q.Encode()
	return d.doJSON(ctx, http.MethodGet, endpoint, d.apiHeaders(cookie), nil)
}

func (d *AlibabaDriver) postAPI(ctx context.Context, cookie, path string, body any) (map[string]any, error) {
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, fmt.Errorf("序列化%s请求体失败：%w", d.profile.label, err)
	}
	endpoint := strings.TrimRight(d.BaseURL, "/") + path + "?" + d.profile.query
	return d.doJSON(ctx, http.MethodPost, endpoint, d.apiHeaders(cookie), bytes.NewReader(raw))
}

func (d *AlibabaDriver) doJSON(
	ctx context.Context,
	method string,
	rawURL string,
	headers map[string]string,
	body io.Reader,
) (map[string]any, error) {
	req, err := http.NewRequestWithContext(ctx, method, rawURL, body)
	if err != nil {
		return nil, fmt.Errorf("构造%s请求失败：%w", d.profile.label, err)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	client := d.httpClient
	if client == nil {
		client = &http.Client{Timeout: alibabaDefaultTimeout}
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("读取%s响应失败：%w", d.profile.label, err)
	}
	// 夸克/UC 在 HTTP 401 时仍会返回 JSON 错误体（code=31001），因此无条件先尝试解析 JSON。
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("%s接口返回非 JSON 响应（HTTP %d）", d.profile.label, resp.StatusCode)
	}
	return parsed, nil
}

func (d *AlibabaDriver) unwrap(resp map[string]any, prefix string) (any, error) {
	code, ok := jsonInt(resp["code"])
	if ok && code == 0 {
		return resp["data"], nil
	}
	msg := firstNonEmpty(jsonString(resp["message"]), jsonString(resp["msg"]))
	if code == alibabaAuthCode || alibabaAuthMsgRegex.MatchString(msg) {
		return nil, &AlibabaAuthError{
			Label:   d.profile.label,
			Code:    code,
			Message: msg,
		}
	}
	return nil, fmt.Errorf("%s%s：code=%d %s", d.profile.label, prefix, code, msg)
}

func (d *AlibabaDriver) parseShareURL(raw string) (pwdID, passcode string, ok bool) {
	m := d.profile.shareURLRegex.FindStringSubmatch(raw)
	if len(m) < 2 || m[1] == "" {
		return "", "", false
	}
	pwdID = m[1]
	if len(m) >= 3 && m[2] != "" {
		if q, err := url.ParseQuery(m[2]); err == nil {
			passcode = firstNonEmpty(q.Get("passcode"), q.Get("pwd"))
		}
	}
	return pwdID, passcode, true
}

func (d *AlibabaDriver) requireCookie(cred string) (string, error) {
	c := normalizePan115Cookie(cred)
	if c == "" {
		return "", fmt.Errorf("%s Cookie 凭证不能为空", d.profile.label)
	}
	return c, nil
}

func (d *AlibabaDriver) apiHeaders(cookie string) map[string]string {
	return map[string]string{
		"Cookie":       cookie,
		"User-Agent":   d.profile.ua,
		"Referer":      d.profile.referer,
		"Origin":       d.profile.origin,
		"Content-Type": "application/json",
		"Accept":       "application/json, text/plain, */*",
	}
}

func (d *AlibabaDriver) casHeaders(jar map[string]string) map[string]string {
	h := map[string]string{
		"User-Agent": alibabaDefaultCASBrowser,
		"Referer":    d.profile.referer,
		"Accept":     "application/json, text/plain, */*",
	}
	if len(jar) > 0 {
		var parts []string
		for k, v := range jar {
			parts = append(parts, k+"="+v)
		}
		h["Cookie"] = strings.Join(parts, "; ")
	}
	return h
}

func (d *AlibabaDriver) noRedirectClient() *http.Client {
	base := d.httpClient
	if base == nil {
		base = &http.Client{Timeout: alibabaDefaultTimeout}
	}
	copied := *base
	copied.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &copied
}

func (d *AlibabaDriver) isAllowedRedirectURL(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	// 仅在测试覆盖 AccountInfoBase 时允许回环地址的 HTTP/HTTPS 重定向。
	if d.AccountInfoBase != d.profile.accountHost {
		if base, err := url.Parse(d.AccountInfoBase); err == nil {
			baseHost := strings.TrimSuffix(strings.ToLower(base.Hostname()), ".")
			if host == baseHost && (host == "127.0.0.1" || host == "localhost" || net.ParseIP(host).IsLoopback()) {
				return true
			}
		}
	}
	if u.Scheme != "https" {
		return false
	}
	for _, allowed := range d.profile.redirectHosts {
		if host == allowed || strings.HasSuffix(host, "."+allowed) {
			return true
		}
	}
	return false
}

func absorbSetCookie(jar map[string]string, raw string) {
	parts := strings.Split(raw, ";")
	pair := parts[0]
	eq := strings.IndexByte(pair, '=')
	if eq <= 0 {
		return
	}
	key := strings.TrimSpace(pair[:eq])
	val := strings.TrimSpace(pair[eq+1:])
	if val != "" {
		jar[key] = val
		return
	}
	if isCookieDeletion(parts[1:]) {
		delete(jar, key)
	}
}

func isCookieDeletion(attrs []string) bool {
	for _, attr := range attrs {
		kv := strings.SplitN(attr, "=", 2)
		if len(kv) < 2 {
			continue
		}
		name := strings.ToLower(strings.TrimSpace(kv[0]))
		val := strings.TrimSpace(kv[1])
		if val == "" {
			continue
		}
		if name == "max-age" {
			if n, err := strconv.Atoi(val); err == nil && n <= 0 {
				return true
			}
		}
		if name == "expires" {
			if t, err := http.ParseTime(val); err == nil && !t.After(time.Now()) {
				return true
			}
		}
	}
	return false
}

func resolveURL(baseRaw, loc string) string {
	base, err := url.Parse(baseRaw)
	if err != nil {
		return loc
	}
	ref, err := url.Parse(loc)
	if err != nil {
		return loc
	}
	return base.ResolveReference(ref).String()
}

func defaultCtxSleep(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
