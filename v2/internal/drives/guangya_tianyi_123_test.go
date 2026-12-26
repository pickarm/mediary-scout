package drives

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func makeTestJWT(t *testing.T, payload map[string]any) string {
	t.Helper()
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("构造测试 JWT 失败: %v", err)
	}
	body := base64.RawURLEncoding.EncodeToString(bodyBytes)
	return header + "." + body + ".sig"
}

func TestDrivesMetaAndCapabilities(t *testing.T) {
	gy := NewGuangYaDriver(nil).Meta()
	if gy.Provider != "guangya" || gy.Label != "光鸭云盘" || gy.AuthKind != "token" ||
		gy.ProvisionRootID != "" || gy.WriteScope != "listed" || !gy.SupportsMagnet ||
		gy.SupportsQRConfirm || gy.AssumeChineseSubsFromTitle {
		t.Fatalf("光鸭 Meta 不符合预期: %+v", gy)
	}

	ty := NewTianyiDriver(nil).Meta()
	if ty.Provider != "tianyi" || ty.Label != "天翼云盘" || ty.AuthKind != "token" ||
		ty.ProvisionRootID != "-11" || ty.WriteScope != "listed" || ty.SupportsMagnet ||
		!ty.SupportsQRConfirm {
		t.Fatalf("天翼 Meta 不符合预期: %+v", ty)
	}

	p123 := NewPan123Driver(nil).Meta()
	if p123.Provider != "pan123" || p123.Label != "123网盘" || p123.AuthKind != "token" ||
		p123.ProvisionRootID != "0" || p123.WriteScope != "listed" || !p123.SupportsMagnet ||
		!p123.SupportsQRConfirm {
		t.Fatalf("123 Meta 不符合预期: %+v", p123)
	}
}

func TestDrivesParseUID(t *testing.T) {
	gy := NewGuangYaDriver(nil)
	gyJWT := makeTestJWT(t, map[string]any{"sub": "gy-user-1001"})
	if uid, ok := gy.ParseUID(`{"accessToken":"` + gyJWT + `","refreshToken":"rt1"}`); !ok || uid != "gy-user-1001" {
		t.Fatalf("光鸭 JSON ParseUID 失败: uid=%q ok=%v", uid, ok)
	}
	if uid, ok := gy.ParseUID(gyJWT); !ok || uid != "gy-user-1001" {
		t.Fatalf("光鸭裸 JWT ParseUID 失败: uid=%q ok=%v", uid, ok)
	}
	if _, ok := gy.ParseUID("invalid-token"); ok {
		t.Fatalf("光鸭非法凭据不应解析成功")
	}

	ty := NewTianyiDriver(nil)
	if uid, ok := ty.ParseUID(`{"sessionKey":"sk","loginName":"13800138000"}`); !ok || uid != "13800138000" {
		t.Fatalf("天翼 JSON ParseUID 失败: uid=%q ok=%v", uid, ok)
	}
	if uid, ok := ty.ParseUID("13900139000"); !ok || uid != "13900139000" {
		t.Fatalf("天翼裸标识 ParseUID 失败: uid=%q ok=%v", uid, ok)
	}
	if _, ok := ty.ParseUID(`{"sessionKey":"sk"}`); ok {
		t.Fatalf("天翼缺少 loginName 时不应解析成功")
	}

	p123 := NewPan123Driver(nil)
	p123JWT := makeTestJWT(t, map[string]any{"id": 99887766})
	if uid, ok := p123.ParseUID(`{"token":"` + p123JWT + `"}`); !ok || uid != "99887766" {
		t.Fatalf("123 JSON ParseUID 失败: uid=%q ok=%v", uid, ok)
	}
	if uid, ok := p123.ParseUID(p123JWT); !ok || uid != "99887766" {
		t.Fatalf("123 裸 JWT ParseUID 失败: uid=%q ok=%v", uid, ok)
	}
	if _, ok := p123.ParseUID("bad"); ok {
		t.Fatalf("123 非法凭据不应解析成功")
	}
}

func TestGuangYaWriteMutexF07b(t *testing.T) {
	drv := NewGuangYaDriver(nil)

	var (
		activeSame    atomic.Int32
		maxActiveSame atomic.Int32
		wg            sync.WaitGroup
	)
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			err := drv.WithAccountWriteLock(context.Background(), "acct-A", func(_ context.Context) error {
				cur := activeSame.Add(1)
				for {
					prev := maxActiveSame.Load()
					if cur <= prev || maxActiveSame.CompareAndSwap(prev, cur) {
						break
					}
				}
				time.Sleep(25 * time.Millisecond)
				activeSame.Add(-1)
				return nil
			})
			if err != nil {
				t.Errorf("同账号写互斥执行失败: %v", err)
			}
		}()
	}
	wg.Wait()
	if maxActiveSame.Load() != 1 {
		t.Fatalf("同光鸭账号写并发度必须为 1，实际为 %d", maxActiveSame.Load())
	}

	// 验证不同账号互不阻塞
	bothIn := make(chan struct{}, 2)
	release := make(chan struct{})
	var wg2 sync.WaitGroup
	for _, acct := range []string{"acct-1", "acct-2"} {
		acct := acct
		wg2.Add(1)
		go func() {
			defer wg2.Done()
			_ = drv.WithAccountWriteLock(context.Background(), acct, func(_ context.Context) error {
				bothIn <- struct{}{}
				<-release
				return nil
			})
		}()
	}
	for i := 0; i < 2; i++ {
		select {
		case <-bothIn:
		case <-time.After(500 * time.Millisecond):
			close(release)
			t.Fatalf("不同光鸭账号写互斥锁应互不阻塞")
		}
	}
	close(release)
	wg2.Wait()
}

func TestGuangYaRefreshCASF07c(t *testing.T) {
	oldJWT := makeTestJWT(t, map[string]any{"sub": "gy-cas-user", "v": 1})
	newJWT := makeTestJWT(t, map[string]any{"sub": "gy-cas-user", "v": 2})

	var refreshCalls atomic.Int32
	var persistedCalls atomic.Int32
	var lastPersisted atomic.Value

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/auth/token":
			refreshCalls.Add(1)
			time.Sleep(40 * time.Millisecond)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  newJWT,
				"refresh_token": "rt-new",
			})
		case "/userres/v1/file/get_file_list":
			if r.Header.Get("Authorization") != "Bearer "+newJWT {
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 110, "msg": "token expired"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": nil,
				"msg":  "success",
				"data": map[string]any{
					"list": []map[string]any{
						{"fileId": "f1", "parentId": "root", "fileName": "movie.mkv", "fileSize": 1024, "resType": 1},
					},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	drv := NewGuangYaDriver(srv.Client())
	drv.SetBaseURLs(srv.URL, srv.URL)
	drv.SetMinInterval(0)
	drv.SetOnTokensRefreshed(func(_ string, tokens GuangYaTokens) {
		persistedCalls.Add(1)
		lastPersisted.Store(tokens)
	})

	cred := `{"accessToken":"` + oldJWT + `","refreshToken":"rt-old","deviceId":"dev1"}`
	var wg sync.WaitGroup
	errs := make(chan error, 5)
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			dp, err := drv.ListDir(context.Background(), cred, "root", PageReq{Limit: 10})
			if err != nil {
				errs <- err
				return
			}
			if len(dp.Items) != 1 || dp.Items[0].FileID != "f1" {
				errs <- errors.New("返回目录项不符合预期")
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("并发 401 刷新重试失败: %v", err)
	}
	if refreshCalls.Load() != 1 {
		t.Fatalf("F07c 代次 CAS 失效：并发 401 刷新次数应为 1，实际为 %d", refreshCalls.Load())
	}
	if persistedCalls.Load() != 1 {
		t.Fatalf("刷新持久化回调应仅触发 1 次，实际为 %d", persistedCalls.Load())
	}
	gotTokens, _ := lastPersisted.Load().(GuangYaTokens)
	if gotTokens.AccessToken != newJWT || gotTokens.RefreshToken != "rt-new" {
		t.Fatalf("回调持久化凭据不符: %+v", gotTokens)
	}
}

func TestGuangYaTransferShareAndOfflineMagnetAndQR(t *testing.T) {
	jwt := makeTestJWT(t, map[string]any{"sub": "gy-flow-user"})
	var gotShareID string
	var gotFileIndexes []int

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		raw, _ := io.ReadAll(r.Body)
		var req map[string]any
		_ = json.Unmarshal(raw, &req)
		switch r.URL.Path {
		case "/v1/auth/device/code":
			if _, hasScope := req["scope"]; hasScope {
				t.Errorf("光鸭设备码请求严禁传 scope 字段")
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"device_code":      "dc-1",
				"user_code":        "UC-99",
				"verification_url": "https://account.guangyapan.com/verify",
				"expires_in":       120,
				"interval":         2,
			})
		case "/v1/auth/token":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  jwt,
				"refresh_token": "rt-qr",
			})
		case "/userres/v1/get_share_access_token":
			gotShareID, _ = req["shareId"].(string)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"msg":  "",
				"data": map[string]any{"accessToken": "share-tk"},
			})
		case "/userres/v1/get_share_page_files_list":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"msg": "success",
				"data": map[string]any{
					"list":    []map[string]any{{"fileId": "sf1", "fileName": "A.mkv", "resType": 1}},
					"hasMore": false,
				},
			})
		case "/userres/v1/restore_share":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"msg":  "success",
				"data": map[string]any{"taskId": "gy-share-task-1"},
			})
		case "/cloudcollection/v1/resolve_res":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"msg": "success",
				"data": map[string]any{
					"resType": 2,
					"btResInfo": map[string]any{
						"fileName":       "Pack",
						"excludeIndices": []int{2},
						"subfiles": []map[string]any{
							{"fileName": "ep1.mkv", "fileSize": 100}, // 省略 fileIndex 按 0
							{"fileName": "ep2.mkv", "fileIndex": 1, "fileSize": 200},
							{"fileName": "ad.txt", "fileIndex": 2, "fileSize": 10},
						},
					},
				},
			})
		case "/cloudcollection/v1/create_task":
			for _, v := range req["fileIndexes"].([]any) {
				gotFileIndexes = append(gotFileIndexes, int(v.(float64)))
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"msg":  "success",
				"data": map[string]any{"taskId": "gy-offline-1"},
			})
		case "/assets/v1/get_assets":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"msg":  "",
				"data": map[string]any{"totalSpaceSize": "10000", "usedSpaceSize": "2500"},
			})
		}
	}))
	defer srv.Close()

	drv := NewGuangYaDriver(srv.Client())
	drv.SetBaseURLs(srv.URL, srv.URL)
	drv.SetMinInterval(0)
	cred := `{"accessToken":"` + jwt + `","refreshToken":"rt1","deviceId":"dev1"}`

	sess, err := drv.StartQRLogin(context.Background())
	if err != nil || sess.SessionID != "dc-1" {
		t.Fatalf("光鸭 StartQRLogin 失败: sess=%+v err=%v", sess, err)
	}
	poll, err := drv.PollQRLogin(context.Background(), sess)
	if err != nil || poll.Status != "confirmed" || poll.UID != "gy-flow-user" {
		t.Fatalf("光鸭 PollQRLogin 失败: poll=%+v err=%v", poll, err)
	}

	tr, err := drv.TransferShare(context.Background(), cred, ShareTransferReq{
		ShareURL:    "https://guangyapan.com/s/1947864096514232347_amtV6IXLP9l33m6z?pwd=ab12",
		TargetDirID: "dir-1",
	})
	if err != nil || tr.TaskID != "gy-share-task-1" {
		t.Fatalf("光鸭 TransferShare 失败: tr=%+v err=%v", tr, err)
	}
	if gotShareID != "1947864096514232347_amtV6IXLP9l33m6z" {
		t.Fatalf("光鸭 shareId 不应截断下划线，实际为 %q", gotShareID)
	}

	off, err := drv.AddOfflineMagnet(context.Background(), cred, MagnetReq{
		URL:         "magnet:?xt=urn:btih:1234567890",
		TargetDirID: "dir-1",
	})
	if err != nil || off.TaskID != "gy-offline-1" {
		t.Fatalf("光鸭 AddOfflineMagnet 失败: off=%+v err=%v", off, err)
	}
	if len(gotFileIndexes) != 2 || gotFileIndexes[0] != 0 || gotFileIndexes[1] != 1 {
		t.Fatalf("光鸭离线 fileIndexes 解析不符，期望 [0 1]，实际 %v", gotFileIndexes)
	}

	sp, err := drv.ProbeSpace(context.Background(), cred)
	if err != nil || sp.TotalBytes != 10000 || sp.UsedBytes != 2500 {
		t.Fatalf("光鸭 ProbeSpace 失败: sp=%+v err=%v", sp, err)
	}
}

func TestTianyiRejectsMagnetAndBigIntShareAndRenew(t *testing.T) {
	const bigFileID = "924511245739356595"
	const bigShareID = "812345678901234567"
	var gotSavedTaskInfos string
	var renewedCount atomic.Int32
	var listCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/open/file/listFiles.action":
			if listCalls.Add(1) == 1 && r.URL.Query().Get("sessionKey") == "sk-old" {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"errorCode":"InvalidSessionKey","errorMsg":"check ip error"}`))
				return
			}
			_, _ = w.Write([]byte(`{"res_code":0,"fileListAO":{"folderList":[{"id":` + bigFileID + `,"name":"Movies"}],"fileList":[]}}`))
		case "/getSessionForPC.action":
			renewedCount.Add(1)
			_, _ = w.Write([]byte(`{"sessionKey":"sk-new","accessToken":"at-new","refreshToken":"rt-new","loginName":"13800001111"}`))
		case "/api/open/share/getShareInfoByCodeV2.action":
			_, _ = w.Write([]byte(`{"res_code":0,"shareId":` + bigShareID + `,"fileId":` + bigFileID + `,"shareMode":"1","needAccessCode":0}`))
		case "/api/open/share/listShareDir.action":
			_, _ = w.Write([]byte(`{"res_code":0,"fileListAO":{"fileList":[{"id":` + bigFileID + `,"name":"Film.mp4","size":2048,"md5":"abc"}]}}`))
		case "/api/open/batch/createBatchTask.action":
			_ = r.ParseForm()
			gotSavedTaskInfos = r.FormValue("taskInfos")
			_, _ = w.Write([]byte(`{"res_code":0,"taskId":778899001122334455}`))
		case "/api/open/user/getUserInfo.action":
			// 模拟超配额场景：available 为负数
			_, _ = w.Write([]byte(`{"res_code":0,"capacity":30000000000,"available":-10000000000}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	drv := NewTianyiDriver(srv.Client())
	drv.SetBaseURLs(srv.URL, srv.URL, srv.URL)

	// 1. 磁力必须返回 ErrUnsupported
	if _, err := drv.AddOfflineMagnet(context.Background(), `{}`, MagnetReq{URL: "magnet:?xt=urn:btih:abc"}); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("天翼必须拒绝磁力并返回 ErrUnsupported，实际 err=%v", err)
	}

	var refreshedUID string
	drv.SetOnCredentialRefresh(func(uid string, _ TianyiCredential) {
		refreshedUID = uid
	})
	cred := `{"sessionKey":"sk-old","accessToken":"at-old","refreshToken":"rt-old","loginName":"13800001111"}`

	// 2. 会话自愈 + 18 位 int64 精度保持
	dp, err := drv.ListDir(context.Background(), cred, "-11", PageReq{Limit: 100})
	if err != nil || len(dp.Items) != 1 {
		t.Fatalf("天翼 ListDir 失败: dp=%+v err=%v", dp, err)
	}
	if dp.Items[0].FileID != bigFileID {
		t.Fatalf("天翼 18 位 fileId 发生精度丢失: got=%q want=%q", dp.Items[0].FileID, bigFileID)
	}
	if renewedCount.Load() != 1 || refreshedUID != "13800001111" {
		t.Fatalf("天翼会话续期回调异常: count=%d uid=%q", renewedCount.Load(), refreshedUID)
	}

	// 3. 分享转存 + 字符串 fileId
	tr, err := drv.TransferShare(context.Background(), cred, ShareTransferReq{
		ShareURL:    "https://cloud.189.cn/t/abc123?accessCode=9999#frag",
		TargetDirID: "-11",
	})
	if err != nil || tr.TaskID != "778899001122334455" {
		t.Fatalf("天翼 TransferShare 失败: tr=%+v err=%v", tr, err)
	}
	if !strings.Contains(gotSavedTaskInfos, `"`+bigFileID+`"`) {
		t.Fatalf("天翼 SHARE_SAVE taskInfos 未保持字符串 int64: %s", gotSavedTaskInfos)
	}

	// 4. 容量计算（超配额负数 available）
	sp, err := drv.ProbeSpace(context.Background(), cred)
	if err != nil || sp.TotalBytes != 30000000000 || sp.UsedBytes != 40000000000 {
		t.Fatalf("天翼超配额容量计算错误: sp=%+v err=%v", sp, err)
	}
}

func TestPan123ShareOfflineTrashAndAuth(t *testing.T) {
	jwt := makeTestJWT(t, map[string]any{"id": 123456})
	var gotTrashBody string
	var returnEmptyEcho atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		raw, _ := io.ReadAll(r.Body)
		switch r.URL.Path {
		case "/api/user/qr-code/generate":
			_, _ = w.Write([]byte(`{"code":0,"data":{"uniID":"u-1","url":"https://login.123pan.com/scan"}}`))
		case "/api/user/qr-code/result":
			_, _ = w.Write([]byte(`{"code":0,"data":{"loginStatus":1,"token":"` + jwt + `"}}`))
		case "/b/api/share/get":
			_, _ = w.Write([]byte(`{"code":0,"data":{"Next":"-1","InfoList":[{"FileId":123456789012345678,"FileName":"Show.mkv","Size":4096,"Etag":"et1","Type":0}]}}`))
		case "/b/api/file/copy/async":
			_, _ = w.Write([]byte(`{"code":0,"data":{}}`))
		case "/b/api/v2/offline_download/task/resolve":
			_, _ = w.Write([]byte(`{"code":0,"data":{"list":[{"result":0,"id":9001,"name":"Movie.mkv","files":[{"id":11},{"id":0}]}]}}`))
		case "/b/api/v2/offline_download/task/submit":
			_, _ = w.Write([]byte(`{"code":0,"data":{"task_list":[{"result":0,"task_id":8002}]}}`))
		case "/b/api/file/trash":
			gotTrashBody = string(raw)
			if returnEmptyEcho.Load() {
				_, _ = w.Write([]byte(`{"code":0,"data":{"InfoList":[]}}`))
				return
			}
			_, _ = w.Write([]byte(`{"code":0,"data":{"InfoList":[{"FileId":123456789012345678}]}}`))
		case "/b/api/file/list/new":
			_, _ = w.Write([]byte(`{"code":20101,"message":"未登录"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	drv := NewPan123Driver(srv.Client())
	drv.SetBaseURLs(srv.URL+"/b/api", srv.URL)
	cred := `{"token":"` + jwt + `"}`

	// 1. 扫码（token 优先于 loginStatus=1）
	sess, err := drv.StartQRLogin(context.Background())
	if err != nil || !strings.Contains(sess.QRContent, "uniID=u-1") {
		t.Fatalf("123 StartQRLogin 失败: sess=%+v err=%v", sess, err)
	}
	poll, err := drv.PollQRLogin(context.Background(), sess)
	if err != nil || poll.Status != "confirmed" || poll.UID != "123456" {
		t.Fatalf("123 PollQRLogin 失败: poll=%+v err=%v", poll, err)
	}

	// 2. 分享转存（镜像域名 123684.com）
	tr, err := drv.TransferShare(context.Background(), cred, ShareTransferReq{
		ShareURL:    "https://www.123684.com/s/AbCd-1234?pwd=xy99#hash",
		TargetDirID: "0",
	})
	if err != nil || len(tr.FileIDs) != 1 || tr.FileIDs[0] != "123456789012345678" {
		t.Fatalf("123 TransferShare 失败: tr=%+v err=%v", tr, err)
	}

	// 3. 原生离线下载
	off, err := drv.AddOfflineMagnet(context.Background(), cred, MagnetReq{
		URL:         "magnet:?xt=urn:btih:deadbeef",
		TargetDirID: "0",
	})
	if err != nil || off.TaskID != "8002" {
		t.Fatalf("123 AddOfflineMagnet 失败: off=%+v err=%v", off, err)
	}

	// 4. Delete 必须以裸数字发出 18 位 FileId 并校验回显
	if err := drv.Delete(context.Background(), cred, []string{"123456789012345678"}); err != nil {
		t.Fatalf("123 Delete 失败: %v", err)
	}
	if !strings.Contains(gotTrashBody, `"FileId":123456789012345678`) {
		t.Fatalf("123 file/trash 的 FileId 必须是无引号裸数字，实际请求体: %s", gotTrashBody)
	}
	returnEmptyEcho.Store(true)
	if err := drv.Delete(context.Background(), cred, []string{"123456789012345678"}); err == nil {
		t.Fatalf("123 file/trash 未回显 InfoList 时必须报错")
	}

	// 5. 业务码 20101 必须判定为 ErrAuthExpired
	_, err = drv.ListDir(context.Background(), cred, "0", PageReq{Limit: 10})
	if !drv.IsAuthError(err) {
		t.Fatalf("123 code=20101 应判定为 ErrAuthExpired，实际 err=%v", err)
	}
}

func TestTianyiWebCallErrorRedactsSecrets(t *testing.T) {
	// 制造必然失败的网络错误（连接被拒或 RoundTrip 失败），触发 *url.Error 包含完整 query URL
	rawSessionKey := "sk+secret/key=9988&foo"
	escapedSessionKey := url.QueryEscape(rawSessionKey)
	rawAccessToken := "at_super_secret_123"
	rawRefreshToken := "rt_super_secret_456"

	failClient := &http.Client{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			return nil, errors.New("dial tcp: connection refused; token=" + rawAccessToken + " rt=" + rawRefreshToken)
		}),
	}
	drv := NewTianyiDriver(failClient)
	drv.SetBaseURLs("https://cloud.189.cn", "https://api.cloud.189.cn", "https://open.e.189.cn")

	credBytes, _ := json.Marshal(TianyiCredential{
		SessionKey:   rawSessionKey,
		AccessToken:  rawAccessToken,
		RefreshToken: rawRefreshToken,
		LoginName:    "13800009999",
	})
	_, err := drv.ListDir(context.Background(), string(credBytes), "-11", PageReq{Limit: 10})
	if err == nil {
		t.Fatal("预期网络故障返回错误")
	}
	msg := err.Error()
	for _, secret := range []string{rawSessionKey, escapedSessionKey, rawAccessToken, rawRefreshToken} {
		if strings.Contains(msg, secret) {
			t.Fatalf("天翼网络错误信息泄露敏感凭据 %q，实际错误：%s", secret, msg)
		}
	}
	if !strings.Contains(msg, "[REDACTED]") {
		t.Fatalf("预期错误信息中包含脱敏标记 [REDACTED]，实际：%s", msg)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func TestTianyiQRRedirectWhitelistAndCrossOriginCookieStrip(t *testing.T) {
	// 场景 1：非法域重定向劫持拦截（evil.example.com / 明文 http://cloud.189.cn / 后缀欺骗 189.cn.evil.com）
	for _, badTarget := range []string{
		"https://evil.example.com/steal",
		"http://cloud.189.cn/plain-http",
		"https://189.cn.evil.com/phish",
		"http://127.0.0.1:6379/unconfigured-port",
	} {
		target := badTarget
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, target, http.StatusFound)
		}))
		drv := NewTianyiDriver(srv.Client())
		drv.SetBaseURLs(srv.URL, srv.URL, srv.URL)
		if _, err := drv.StartQRLogin(context.Background()); err == nil {
			srv.Close()
			t.Fatalf("期望拦截非法重定向目标 %s，但未被拦截", target)
		}
		srv.Close()
	}

	// 场景 2：两个已配置的合法 loopback 测试服务间跨源跳转（webSrv -> authSrv）必须剥离 Cookie 头，同源跳转保留本源 Cookie
	var authStep1Cookie, authStep2Cookie string
	authSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/login-step1":
			authStep1Cookie = r.Header.Get("Cookie")
			http.SetCookie(w, &http.Cookie{Name: "auth_sid", Value: "auth_ok"})
			http.Redirect(w, r, "/login-step2", http.StatusFound)
		case "/login-step2":
			authStep2Cookie = r.Header.Get("Cookie")
			_, _ = w.Write([]byte(`lt = "lt1"; paramId = "p1"; reqId = "r1";`))
		case "/api/logbox/oauth2/getUUID.do":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"uuid":"u-99","encryuuid":"eu-99"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer authSrv.Close()

	webSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, &http.Cookie{Name: "web_secret", Value: "must_not_leak"})
		http.Redirect(w, r, authSrv.URL+"/login-step1", http.StatusFound)
	}))
	defer webSrv.Close()

	drv := NewTianyiDriver(webSrv.Client())
	drv.SetBaseURLs(webSrv.URL, webSrv.URL, authSrv.URL)
	sess, err := drv.StartQRLogin(context.Background())
	if err != nil || sess.SessionID != "u-99" {
		t.Fatalf("合法白名单跨源跳转应成功初始化扫码：sess=%+v err=%v", sess, err)
	}
	if authStep1Cookie != "" {
		t.Fatalf("跨源跳转到 authSrv 时必须剥离上一源 Cookie，实际收到 Cookie=%q", authStep1Cookie)
	}
	if !strings.Contains(authStep2Cookie, "auth_sid=auth_ok") || strings.Contains(authStep2Cookie, "web_secret") {
		t.Fatalf("同源跳转应保留本源 Cookie 且不含上一源 Cookie，实际=%q", authStep2Cookie)
	}
}

func TestTianyiConcurrentRenewSingleFlightAndExternalCredUpdate(t *testing.T) {
	var (
		refreshTokenCalls atomic.Int32
		getSessionCalls   atomic.Int32
		callbackCalls     atomic.Int32
	)
	var curActiveSK atomic.Value
	curActiveSK.Store("sk-v2")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/open/file/listFiles.action":
			gotSK := r.URL.Query().Get("sessionKey")
			wantSK, _ := curActiveSK.Load().(string)
			if gotSK != wantSK {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"errorCode":"InvalidSessionKey","errorMsg":"sessionKey invalid"}`))
				return
			}
			_, _ = w.Write([]byte(`{"res_code":0,"fileListAO":{"folderList":[],"fileList":[{"id":1001,"name":"ok.mkv","size":10}]}}`))
		case "/getSessionForPC.action":
			getSessionCalls.Add(1)
			at := r.URL.Query().Get("accessToken")
			if at == "at-v1" {
				// 迫使走 refreshToken.do 轮转链路
				_, _ = w.Write([]byte(`{"res_code":100,"res_message":"accessToken expired"}`))
				return
			}
			_, _ = w.Write([]byte(`{"sessionKey":"sk-v2","accessToken":"at-v2","refreshToken":"rt-v2","loginName":"13800002222"}`))
		case "/api/oauth2/refreshToken.do":
			refreshTokenCalls.Add(1)
			time.Sleep(40 * time.Millisecond)
			_, _ = w.Write([]byte(`{"accessToken":"at-v2","refreshToken":"rt-v2"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	drv := NewTianyiDriver(srv.Client())
	drv.SetBaseURLs(srv.URL, srv.URL, srv.URL)
	drv.SetOnCredentialRefresh(func(uid string, creds TianyiCredential) {
		callbackCalls.Add(1)
	})

	credV1 := `{"sessionKey":"sk-v1","accessToken":"at-v1","refreshToken":"rt-v1","loginName":"13800002222"}`

	// 1. 并发 6 个请求同时命中 InvalidSessionKey -> refreshToken.do 严格只调用 1 次（单飞 + CAS）
	var wg sync.WaitGroup
	errs := make(chan error, 6)
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			dp, err := drv.ListDir(context.Background(), credV1, "-11", PageReq{Limit: 10})
			if err != nil {
				errs <- err
				return
			}
			if len(dp.Items) != 1 || dp.Items[0].FileID != "1001" {
				errs <- errors.New("列表结果不符")
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("天翼并发续期失败：%v", err)
	}
	if refreshTokenCalls.Load() != 1 {
		t.Fatalf("天翼并发过期刷新应仅触发 1 次 refreshToken.do，实际=%d", refreshTokenCalls.Load())
	}
	if callbackCalls.Load() != 1 {
		t.Fatalf("天翼刷新回调应仅触发 1 次，实际=%d", callbackCalls.Load())
	}

	// 2. 外部换绑全新凭据（sk-v3）必须生效而非永久忽略，且随后传旧淘汰凭据 sk-v1/sk-v2 不得回退
	curActiveSK.Store("sk-v3")
	credV3 := `{"sessionKey":"sk-v3","accessToken":"at-v3","refreshToken":"rt-v3","loginName":"13800002222"}`
	if _, err := drv.ListDir(context.Background(), credV3, "-11", PageReq{Limit: 10}); err != nil {
		t.Fatalf("传入外部全新凭据 sk-v3 应自动切换生效，实际报错：%v", err)
	}
	// 用已淘汰的 v1 再次调用，不得覆盖回 v1，应继续使用权威 sk-v3 成功返回
	if _, err := drv.ListDir(context.Background(), credV1, "-11", PageReq{Limit: 10}); err != nil {
		t.Fatalf("传入已淘汰旧凭据不得覆盖权威最新凭据 sk-v3，实际报错：%v", err)
	}

	// 3. 显式 ResetCredentialState / UpdateCredential 可强制切到 sk-v4
	curActiveSK.Store("sk-v4")
	drv.UpdateCredential("13800002222", TianyiCredential{
		SessionKey: "sk-v4", AccessToken: "at-v4", RefreshToken: "rt-v4", LoginName: "13800002222",
	})
	if _, err := drv.ListDir(context.Background(), credV1, "-11", PageReq{Limit: 10}); err != nil {
		t.Fatalf("UpdateCredential 更新至 sk-v4 后应使用新凭据成功，实际报错：%v", err)
	}
	drv.ResetCredentialState("13800002222")
	curActiveSK.Store("sk-v5")
	credV5 := `{"sessionKey":"sk-v5","accessToken":"at-v5","refreshToken":"rt-v5","loginName":"13800002222"}`
	if _, err := drv.ListDir(context.Background(), credV5, "-11", PageReq{Limit: 10}); err != nil {
		t.Fatalf("ResetCredentialState 后传入 sk-v5 应生效，实际报错：%v", err)
	}
	_ = getSessionCalls.Load()
}

func TestGuangYaNoRollbackV2ToV3AndResetAndLockFreeCallback(t *testing.T) {
	jwtV1 := makeTestJWT(t, map[string]any{"sub": "gy-rollback-user", "v": 1})
	jwtV2 := makeTestJWT(t, map[string]any{"sub": "gy-rollback-user", "v": 2})
	jwtV3 := makeTestJWT(t, map[string]any{"sub": "gy-rollback-user", "v": 3})
	jwtV4 := makeTestJWT(t, map[string]any{"sub": "gy-rollback-user", "v": 4})

	var activeJWT atomic.Value
	activeJWT.Store(jwtV2)
	var refreshSeq atomic.Int32
	var seenAuthHeaders sync.Map

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/auth/token":
			step := refreshSeq.Add(1)
			if step == 1 {
				_ = json.NewEncoder(w).Encode(map[string]any{"access_token": jwtV2, "refresh_token": "rt-v2"})
			} else {
				_ = json.NewEncoder(w).Encode(map[string]any{"access_token": jwtV3, "refresh_token": "rt-v3"})
			}
		case "/userres/v1/file/get_file_list":
			auth := r.Header.Get("Authorization")
			seenAuthHeaders.Store(auth, true)
			want, _ := activeJWT.Load().(string)
			if auth != "Bearer "+want {
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 110, "msg": "expired"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"msg":  "ok",
				"data": map[string]any{"list": []map[string]any{}},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	drv := NewGuangYaDriver(srv.Client())
	drv.SetBaseURLs(srv.URL, srv.URL)
	drv.SetMinInterval(0)

	// 验证刷新回调在 state.mu 锁外执行：回调内重入调用 currentAuthTokens 绝不死锁
	cbDone := make(chan struct{}, 2)
	drv.SetOnTokensRefreshed(func(acct string, tok GuangYaTokens) {
		// 如果回调持有 state.mu，此处调用 currentAuthTokens 会立即死锁
		got, _ := drv.currentAuthTokens(acct, tok)
		if got.AccessToken != tok.AccessToken {
			t.Errorf("回调重入读取权威令牌不一致")
		}
		cbDone <- struct{}{}
	})

	credV1 := `{"accessToken":"` + jwtV1 + `","refreshToken":"rt-v1","deviceId":"dev1"}`
	credV2 := `{"accessToken":"` + jwtV2 + `","refreshToken":"rt-v2","deviceId":"dev1"}`

	// 第一次刷新：v1 -> v2
	if _, err := drv.ListDir(context.Background(), credV1, "root", PageReq{Limit: 10}); err != nil {
		t.Fatalf("v1->v2 刷新失败：%v", err)
	}
	<-cbDone

	// 第二次刷新：v2 -> v3
	activeJWT.Store(jwtV3)
	if _, err := drv.ListDir(context.Background(), credV1, "root", PageReq{Limit: 10}); err != nil {
		t.Fatalf("v2->v3 刷新失败：%v", err)
	}
	<-cbDone
	if refreshSeq.Load() != 2 {
		t.Fatalf("预期累计刷新 2 次，实际=%d", refreshSeq.Load())
	}

	// 此时权威令牌为 v3：并发大量携旧令牌 v2 的普通请求绝不能反向覆写回 v2，也不应触发额外刷新
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := drv.ListDir(context.Background(), credV2, "root", PageReq{Limit: 10}); err != nil {
				t.Errorf("携旧令牌 v2 并发调用时应沿用权威 v3，不应回退报错：%v", err)
			}
		}()
	}
	wg.Wait()
	if refreshSeq.Load() != 2 {
		t.Fatalf("旧令牌 v2 不得反向回退权威 v3 触发额外刷新，实际刷新次数=%d", refreshSeq.Load())
	}

	// 显式调用 ResetAuthTokens 切换至 v4 后应立刻生效
	activeJWT.Store(jwtV4)
	drv.ResetAuthTokens("gy-rollback-user", GuangYaTokens{
		AccessToken: jwtV4, RefreshToken: "rt-v4", DeviceID: "dev1",
	})
	if _, err := drv.ListDir(context.Background(), credV2, "root", PageReq{Limit: 10}); err != nil {
		t.Fatalf("ResetAuthTokens 切换至 v4 后应成功：%v", err)
	}
}

func TestGuangYaRefreshErrorClassificationAndOKMsg(t *testing.T) {
	jwt := makeTestJWT(t, map[string]any{"sub": "gy-err-user"})
	cred := `{"accessToken":"` + jwt + `","refreshToken":"rt-1","deviceId":"dev1"}`

	cases := []struct {
		name        string
		status      int
		body        string
		wantExpired bool
	}{
		{name: "502 HTML 网关错误不得误冻结", status: http.StatusBadGateway, body: "<html>502 Bad Gateway</html>", wantExpired: false},
		{name: "429 限流不得误冻结", status: http.StatusTooManyRequests, body: `{"error":"rate_limit","error_description":"too many requests"}`, wantExpired: false},
		{name: "500 服务端错误不得误冻结", status: http.StatusInternalServerError, body: `{"error":"invalid_grant"}`, wantExpired: false},
		{name: "400 非令牌错误不得误冻结", status: http.StatusBadRequest, body: `{"error":"temporarily_unavailable","error_description":"try later"}`, wantExpired: false},
		{name: "400 invalid_grant 必须报 ErrAuthExpired", status: http.StatusBadRequest, body: `{"error":"invalid_grant","error_description":"refresh token expired"}`, wantExpired: true},
		{name: "401 invalid_token 必须报 ErrAuthExpired", status: http.StatusUnauthorized, body: `{"error":"invalid_token"}`, wantExpired: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/userres/v1/file/get_file_list":
					w.WriteHeader(http.StatusUnauthorized)
					_, _ = w.Write([]byte(`{"code":110,"msg":"expired"}`))
				case "/v1/auth/token":
					w.WriteHeader(tc.status)
					_, _ = w.Write([]byte(tc.body))
				}
			}))
			defer srv.Close()

			drv := NewGuangYaDriver(srv.Client())
			drv.SetBaseURLs(srv.URL, srv.URL)
			drv.SetMinInterval(0)

			_, err := drv.ListDir(context.Background(), cred, "root", PageReq{Limit: 10})
			if err == nil {
				t.Fatal("预期返回错误")
			}
			gotExpired := errors.Is(err, ErrAuthExpired)
			if gotExpired != tc.wantExpired {
				t.Fatalf("用例 %s: errors.Is(err, ErrAuthExpired)=%v，期望 %v，err=%v", tc.name, gotExpired, tc.wantExpired, err)
			}
		})
	}

	// 验证响应 msg="OK" 兼容成功判定
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"code":0,"msg":"OK","data":{"totalSpaceSize":"5000","usedSpaceSize":"1000"}}`))
	}))
	defer okSrv.Close()
	drv := NewGuangYaDriver(okSrv.Client())
	drv.SetBaseURLs(okSrv.URL, okSrv.URL)
	drv.SetMinInterval(0)
	sp, err := drv.ProbeSpace(context.Background(), cred)
	if err != nil || sp.TotalBytes != 5000 || sp.UsedBytes != 1000 {
		t.Fatalf("光鸭 msg=OK 应被判定成功：sp=%+v err=%v", sp, err)
	}
}

func TestPan123TransferShareRejectsOverPageLimit(t *testing.T) {
	jwt := makeTestJWT(t, map[string]any{"id": 654321})
	var pageCalls atomic.Int32
	var copyCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/b/api/share/get":
			n := pageCalls.Add(1)
			// 持续返回非停止游标，模拟超过 100 页的超大型分享
			nextCursor := "page-" + strconv.Itoa(int(n)+1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"Next": nextCursor,
					"InfoList": []map[string]any{
						{"FileId": 10000 + int(n), "FileName": "f.mkv", "Size": 100, "Etag": "e", "Type": 0},
					},
				},
			})
		case "/b/api/file/copy/async":
			copyCalls.Add(1)
			_, _ = w.Write([]byte(`{"code":0,"data":{}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	drv := NewPan123Driver(srv.Client())
	drv.SetBaseURLs(srv.URL+"/b/api", srv.URL)
	cred := `{"token":"` + jwt + `"}`

	_, err := drv.TransferShare(context.Background(), cred, ShareTransferReq{
		ShareURL:    "https://www.123pan.com/s/BigShare-1234",
		TargetDirID: "0",
	})
	if err == nil {
		t.Fatal("123 分享超过 100 页且仍有下一页时必须返回错误，严禁静默截断转存")
	}
	if pageCalls.Load() != 100 {
		t.Fatalf("预期翻页达到上限 100 次后终止，实际=%d", pageCalls.Load())
	}
	if copyCalls.Load() != 0 {
		t.Fatalf("超页拒绝时绝不能调用 /file/copy/async，实际调用次数=%d", copyCalls.Load())
	}
}
