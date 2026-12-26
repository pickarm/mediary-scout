package drives

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestGuard115HostBlocksProapi(t *testing.T) {
	blocked := []string{
		"https://proapi.115.com/files",
		"https://PROAPI.115.COM/files",
		"https://proapi.115.com./files",
		"https://proapi.115.com.../files",
		"https://sub.proapi.115.com./open/api",
		"https://sub.proapi.115.com..../open/api",
	}
	for _, u := range blocked {
		if err := Guard115Host(u); err == nil {
			t.Fatalf("期望拦截高风控地址 %s，但未被拦截", u)
		}
	}

	// 验证覆盖 req.Host 或 Host 请求头试图绕过 URL 域名检查时同样被物理拦截。
	hostSpoofReq, err := http.NewRequest(http.MethodGet, "https://webapi.115.com/files", nil)
	if err != nil {
		t.Fatalf("构造测试请求失败：%v", err)
	}
	hostSpoofReq.Host = "PROAPI.115.COM..:443"
	if err := Guard115Request(hostSpoofReq); err == nil {
		t.Fatal("期望拦截重写 req.Host 为 proapi.115.com..:443 的请求")
	}
	hdrSpoofReq, err := http.NewRequest(http.MethodGet, "https://webapi.115.com/files", nil)
	if err != nil {
		t.Fatalf("构造测试请求失败：%v", err)
	}
	hdrSpoofReq.Header.Set("Host", "sub.proapi.115.com...")
	if err := Guard115Request(hdrSpoofReq); err == nil {
		t.Fatal("期望拦截 Host 请求头指向 sub.proapi.115.com... 的请求")
	}

	d := NewPan115Driver(nil)
	d.WebAPIBaseURL = "https://proapi.115.com."
	if _, err := d.ListDir(context.Background(), "UID=123_A1_1; CID=1", "0", PageReq{}); err == nil {
		t.Fatal("期望 Pan115Driver 请求 proapi.115.com. 时被物理拦截")
	} else if !strings.Contains(err.Error(), "proapi.115.com") {
		t.Fatalf("拦截错误信息缺少 proapi.115.com 提示：%v", err)
	}

	// 验证重定向至 proapi.115.com. 同样被物理拦截。
	redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://proapi.115.com./files", http.StatusFound)
	}))
	defer redirSrv.Close()
	d.WebAPIBaseURL = redirSrv.URL
	if _, err := d.ProbeSpace(context.Background(), "UID=123_A1_1; CID=1"); err == nil {
		t.Fatal("期望重定向至 proapi.115.com. 时被物理拦截")
	} else if !strings.Contains(err.Error(), "proapi.115.com") {
		t.Fatalf("重定向拦截错误信息不符：%v", err)
	}
}

func TestPan115MetaAndParseUID(t *testing.T) {
	d := NewPan115Driver(nil)
	meta := d.Meta()
	if meta.Provider != "pan115" || !meta.SupportsMagnet || !meta.SupportsQRConfirm || meta.WriteScope != "parents" {
		t.Fatalf("115 Meta 字段不符合预期：%+v", meta)
	}
	if !meta.AssumeChineseSubsFromTitle || len(meta.ResourceProviderKinds) != 2 {
		t.Fatalf("115 Meta 字幕与资源源声明不符：%+v", meta)
	}

	uid, ok := d.ParseUID("CID=abc; UID=98765432_A1_1700000000; SEID=xyz")
	if !ok || uid != "98765432" {
		t.Fatalf("115 ParseUID 失败：got=(%q,%v)", uid, ok)
	}
	if _, ok := d.ParseUID("CID=abc; SEID=xyz"); ok {
		t.Fatal("缺少 UID 时不应解析成功")
	}
}

func TestPan115AuthErrorDetection(t *testing.T) {
	d := NewPan115Driver(nil)
	for _, errno := range []int{99, 990001} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"state": false,
				"errno": errno,
				"error": "登录超时，请重新登录。",
			})
		}))
		d.WebAPIBaseURL = srv.URL
		_, err := d.ListDir(context.Background(), "UID=1_A_1", "0", PageReq{})
		srv.Close()
		if !d.IsAuthError(err) || !errors.Is(err, ErrAuthExpired) {
			t.Fatalf("errno=%d 应被识别为鉴权失效，实际 err=%v", errno, err)
		}
	}
	if !d.IsAuthError(ErrAuthExpired) {
		t.Fatal("IsAuthError 应识别 ErrAuthExpired")
	}
}

func TestPan115DirMkdirShareOfflineAndSpace(t *testing.T) {
	var sawOfflineData string
	var sawShareCode, sawReceiveCode string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/files":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"state": true,
				"cid":   r.URL.Query().Get("cid"),
				"count": 2,
				"data": []map[string]any{
					{"cid": "dir-1", "n": "Movies"},
					{"fid": "file-1", "n": "Demo.mkv", "s": 2048, "pc": "pick1"},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/files/add":
			_ = r.ParseForm()
			_ = json.NewEncoder(w).Encode(map[string]any{"state": true, "cid": "new-dir-9"})
		case r.Method == http.MethodPost && r.URL.Path == "/share/receive":
			_ = r.ParseForm()
			sawShareCode = r.FormValue("share_code")
			sawReceiveCode = r.FormValue("receive_code")
			_ = json.NewEncoder(w).Encode(map[string]any{"state": true, "msg": "接收成功"})
		case r.Method == http.MethodPost && r.URL.Path == "/lixianssp/":
			_ = r.ParseForm()
			sawOfflineData = r.FormValue("data")
			_ = json.NewEncoder(w).Encode(map[string]any{"state": true, "msg": "已添加"})
		case r.Method == http.MethodGet && r.URL.Path == "/user/space":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"state": true,
				"data": map[string]any{
					"all_total": map[string]any{"size": 10000},
					"all_use":   map[string]any{"size": 2500},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/1.0/web/1.0/token/":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{"uid": "u-qr-1", "time": 123, "sign": "sig", "qrcode": "qr://115"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/get/status/":
			_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"status": 2}})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/login/qrcode/"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"user_id":   42,
					"user_name": "测试用户",
					"cookie":    map[string]any{"UID": "42_A_1", "CID": "c1", "SEID": "s1"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	d := NewPan115Driver(srv.Client())
	d.WebAPIBaseURL = srv.URL
	d.CDNWebAPIBaseURL = srv.URL
	d.LixianSSPURL = srv.URL + "/lixianssp/"
	d.QRCodeAPIBaseURL = srv.URL
	d.PassportBaseURL = srv.URL

	cred := "UID=42_A_1; CID=c1; SEID=s1"
	ctx := context.Background()

	dp, err := d.ListDir(ctx, cred, "100", PageReq{Limit: 10})
	if err != nil || len(dp.Items) != 2 || !dp.Items[0].IsDir || dp.Items[1].FileID != "file-1" {
		t.Fatalf("115 ListDir 结果异常：dp=%+v err=%v", dp, err)
	}
	dirID, err := d.Mkdir(ctx, cred, "100", "新建目录")
	if err != nil || dirID != "new-dir-9" {
		t.Fatalf("115 Mkdir 异常：id=%q err=%v", dirID, err)
	}
	tr, err := d.TransferShare(ctx, cred, ShareTransferReq{
		ShareURL:    "https://115cdn.com/s/sw12345?password=ab12",
		TargetDirID: "100",
	})
	if err != nil || sawShareCode != "sw12345" || sawReceiveCode != "ab12" || tr.RawState != "completed" {
		t.Fatalf("115 TransferShare 异常：code=%q pwd=%q tr=%+v err=%v", sawShareCode, sawReceiveCode, tr, err)
	}
	ot, err := d.AddOfflineMagnet(ctx, cred, MagnetReq{
		URL:         "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
		TargetDirID: "100",
	})
	if err != nil || sawOfflineData == "" || ot.TaskID != "0123456789abcdef0123456789abcdef01234567" {
		t.Fatalf("115 AddOfflineMagnet 异常：task=%+v dataLen=%d err=%v", ot, len(sawOfflineData), err)
	}
	sp, err := d.ProbeSpace(ctx, cred)
	if err != nil || sp.TotalBytes != 10000 || sp.UsedBytes != 2500 {
		t.Fatalf("115 ProbeSpace 异常：sp=%+v err=%v", sp, err)
	}
	sess, err := d.StartQRLogin(ctx)
	if err != nil || sess.UID != "u-qr-1" {
		t.Fatalf("115 StartQRLogin 异常：sess=%+v err=%v", sess, err)
	}
	if err := d.ConfirmQRLogin(ctx, sess, map[string]any{"app": "wechatmini"}); err != nil {
		t.Fatalf("115 ConfirmQRLogin 异常：%v", err)
	}
	poll, err := d.PollQRLogin(ctx, sess)
	if err != nil || poll.Status != "confirmed" || poll.UID != "42" {
		t.Fatalf("115 PollQRLogin 异常：poll=%+v err=%v", poll, err)
	}
}

func TestQuarkAndUCSharedCore(t *testing.T) {
	q := NewQuarkDriver(nil)
	u := NewUCDriver(nil)

	if q.Meta().Provider != "quark" || u.Meta().Provider != "uc" {
		t.Fatalf("夸克/UC provider 不符：%s / %s", q.Meta().Provider, u.Meta().Provider)
	}
	if q.Meta().SupportsMagnet || u.Meta().SupportsMagnet {
		t.Fatal("夸克与 UC 均不应支持磁力离线")
	}

	if uid, ok := q.ParseUID("__pus=p1; __uid=quark-u1"); !ok || uid != "quark-u1" {
		t.Fatalf("夸克 ParseUID 异常：(%q,%v)", uid, ok)
	}
	if uid, ok := u.ParseUID("__pus=p2; __kps=uc-kps-9"); !ok || uid != "uc-kps-9" {
		t.Fatalf("UC ParseUID 回退 __kps 异常：(%q,%v)", uid, ok)
	}

	if _, err := u.AddOfflineMagnet(context.Background(), "__uid=1", MagnetReq{URL: "magnet:?xt=urn:btih:abc"}); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("UC 调用磁力离线必须返回 ErrUnsupported，实际 err=%v", err)
	}
	if _, err := q.AddOfflineMagnet(context.Background(), "__uid=1", MagnetReq{URL: "magnet:?xt=urn:btih:abc"}); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("夸克调用磁力离线必须返回 ErrUnsupported，实际 err=%v", err)
	}

	var saveCalled, taskPolled bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/1/clouddrive/file/sort":
			if r.Header.Get("Cookie") == "expired" {
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 31001, "message": "require login [guest]"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"list": []map[string]any{
						{"fid": "d1", "pdir_fid": "0", "file_name": "Shows", "dir": true, "size": 0},
						{"fid": "f1", "pdir_fid": "0", "file_name": "Ep1.mkv", "dir": false, "size": 4096},
					},
				},
				"metadata": map[string]any{"_total": 2},
			})
		case "/1/clouddrive/file":
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": map[string]any{"fid": "mk-1"}})
		case "/1/clouddrive/share/sharepage/token":
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": map[string]any{"stoken": "st-ok"}})
		case "/1/clouddrive/share/sharepage/detail":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"list": []map[string]any{
						{"fid": "sf-1", "share_fid_token": "tok-1", "file_name": "Film.mp4", "dir": false},
					},
				},
			})
		case "/1/clouddrive/share/sharepage/save":
			saveCalled = true
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": map[string]any{"task_id": "t-9"}})
		case "/1/clouddrive/task":
			taskPolled = true
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": map[string]any{"status": 2}})
		case "/1/clouddrive/member":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{"total_capacity": 8000, "use_capacity": 1200},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	q = NewQuarkDriver(srv.Client())
	q.BaseURL = srv.URL
	q.PollDelay = 0
	ctx := context.Background()

	if _, err := q.ListDir(ctx, "expired", "0", PageReq{}); !q.IsAuthError(err) || !errors.Is(err, ErrAuthExpired) {
		t.Fatalf("夸克 31001 应被识别为鉴权失效，实际 err=%v", err)
	}
	dp, err := q.ListDir(ctx, "__uid=q1", "0", PageReq{Limit: 10})
	if err != nil || len(dp.Items) != 2 || !dp.Items[0].IsDir {
		t.Fatalf("夸克 ListDir 异常：dp=%+v err=%v", dp, err)
	}
	mkID, err := q.Mkdir(ctx, "__uid=q1", "0", "Anime")
	if err != nil || mkID != "mk-1" {
		t.Fatalf("夸克 Mkdir 异常：id=%q err=%v", mkID, err)
	}
	tr, err := q.TransferShare(ctx, "__uid=q1", ShareTransferReq{
		ShareURL:    "https://pan.quark.cn/s/abcd1234?passcode=9988",
		TargetDirID: "mk-1",
	})
	if err != nil || !saveCalled || !taskPolled || tr.TaskID != "t-9" || tr.RawState != "completed" {
		t.Fatalf("夸克 TransferShare 异常：save=%v poll=%v tr=%+v err=%v", saveCalled, taskPolled, tr, err)
	}
	sp, err := q.ProbeSpace(ctx, "__uid=q1")
	if err != nil || sp.TotalBytes != 8000 || sp.UsedBytes != 1200 {
		t.Fatalf("夸克 ProbeSpace 异常：sp=%+v err=%v", sp, err)
	}
}

func TestSafeExecutorWriteScopeAndRehearsal(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/files":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"state": true,
				"cid":   "root-ok",
				"count": 1,
				"data":  []map[string]any{{"cid": "child-ok", "n": "TV"}},
			})
		case "/files/add":
			_ = json.NewEncoder(w).Encode(map[string]any{"state": true, "cid": "created-1"})
		case "/files/move":
			_ = json.NewEncoder(w).Encode(map[string]any{"state": true})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	d := NewPan115Driver(srv.Client())
	d.WebAPIBaseURL = srv.URL
	ctx := context.Background()

	exec := NewSafeExecutor(d, false, "root-ok")
	if _, err := exec.Mkdir(ctx, "UID=1_A_1", "outside-dir", "bad"); !errors.Is(err, ErrWriteScopeViolation) {
		t.Fatalf("越界 Mkdir 应被 SafeExecutor 拦截，实际 err=%v", err)
	}
	if _, err := exec.ListDir(ctx, "UID=1_A_1", "root-ok", PageReq{}); err != nil {
		t.Fatalf("授权根目录列举失败：%v", err)
	}
	// 通过授权父目录列举得到的子目录应允许写入。
	if id, err := exec.Mkdir(ctx, "UID=1_A_1", "child-ok", "good"); err != nil || id != "created-1" {
		t.Fatalf("已授权子目录 Mkdir 应成功：id=%q err=%v", id, err)
	}

	rehearsalExec := NewSafeExecutor(d, true, "root-ok")
	if err := rehearsalExec.Move(ctx, "UID=1_A_1", []string{"f1"}, "root-ok"); err == nil {
		t.Fatal("演练模式下应拦截 Move 写入操作")
	}
}

func TestQRSessionExtraNotSerializedToJSON(t *testing.T) {
	sess := &QRSession{
		Provider:  "pan115",
		SessionID: "sid-1",
		UID:       "uid-1",
		QRContent: "https://115.com/scan/dg-1",
		Extra: map[string]string{
			"sign":  "secret-sign-xyz",
			"time":  "1700000000",
			"token": "secret-quark-token",
			"state": `{"uuid":"secret-tianyi-state"}`,
		},
	}
	raw, err := json.Marshal(sess)
	if err != nil {
		t.Fatalf("序列化 QRSession 失败：%v", err)
	}
	text := string(raw)
	for _, forbidden := range []string{`"extra"`, "secret-sign-xyz", "secret-quark-token", "secret-tianyi-state"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("QRSession 序列化 JSON 不得包含内部字段或敏感值 %q，实际输出：%s", forbidden, text)
		}
	}
	// Go 进程内存读取仍保持完好
	if sess.Extra["sign"] != "secret-sign-xyz" {
		t.Fatalf("进程内仍应可读取 QRSession.Extra，实际=%q", sess.Extra["sign"])
	}
}
