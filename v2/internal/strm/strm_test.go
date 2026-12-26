package strm

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestOpenListClientBrowseAuthAndErrorPassthrough(t *testing.T) {
	var loginCalls atomic.Int32
	var listCalls atomic.Int32
	secretPwd := "SuperSecret#Pass99"
	jwt1 := "jwt-token-first-abc"
	jwt2 := "jwt-token-second-xyz"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/auth/login":
			n := loginCalls.Add(1)
			tok := jwt1
			if n >= 2 {
				tok = jwt2
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{"token": tok},
			})
		case "/api/me":
			if r.Header.Get("Authorization") != jwt2 && r.Header.Get("Authorization") != jwt1 {
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 401, "message": "令牌无效"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{"username": "admin"},
			})
		case "/api/fs/list":
			c := listCalls.Add(1)
			// 第一次故意返回 401，验证自动重登重试
			if c == 1 && r.Header.Get("Authorization") == jwt1 {
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 401, "message": "jwt expired"})
				return
			}
			var body struct {
				Path string `json:"path"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.Path == "/boom" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code":    500,
					"message": "远端盘符离线 password=" + secretPwd + " bearer " + jwt2,
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{
					"total":    4,
					"provider": "115",
					"content": []map[string]any{
						{"name": "电影A (2024).mkv", "is_dir": false, "size": 1024, "modified": "2026-01-01T00:00:00Z", "sign": "s1"},
						{"name": "@Recycle", "is_dir": true},
						{"name": ".hidden", "is_dir": false},
						{"name": "剧集", "is_dir": true, "modified": "2026-02-01T00:00:00Z"},
					},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client, err := NewOpenListClient(OpenListConfig{
		BaseURL:  srv.URL,
		AuthMode: AuthModePassword,
		Username: "admin",
		Password: secretPwd,
	})
	if err != nil {
		t.Fatalf("创建客户端失败：%v", err)
	}

	listed, err := client.ListDirectory(context.Background(), "/media", OpenListListOptions{Page: 1, PerPage: 50})
	if err != nil {
		t.Fatalf("浏览目录失败：%v", err)
	}
	if len(listed.Items) != 2 {
		t.Fatalf("期望过滤回收站与隐藏项后剩 2 项，实际 %d", len(listed.Items))
	}
	if loginCalls.Load() != 2 {
		t.Fatalf("期望 401 后自动重登一次共 2 次登录，实际 %d", loginCalls.Load())
	}

	// 验证真实报错透传且严格脱敏密码和 JWT
	_, err = client.ListDirectory(context.Background(), "/boom", OpenListListOptions{})
	if err == nil {
		t.Fatal("期望 /boom 返回业务错误")
	}
	if !strings.Contains(err.Error(), "远端盘符离线") {
		t.Fatalf("报错未真实透传：%s", err.Error())
	}
	if strings.Contains(err.Error(), secretPwd) || strings.Contains(err.Error(), jwt2) {
		t.Fatalf("报错泄露敏感凭据：%s", err.Error())
	}

	conn := client.TestConnection(context.Background())
	if !conn.OK || conn.Username != "admin" {
		t.Fatalf("连通测试异常：%+v", conn)
	}
}

func TestOpenListRedirectBlocksTokenLeak(t *testing.T) {
	const token = "ol-static-secret-token"
	var leakedHeader atomic.Value

	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		leakedHeader.Store(r.Header.Get("Authorization"))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("video-sub-data"))
	}))
	defer target.Close()

	var origin *httptest.Server
	origin = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/fs/list":
			// API 遇到 302 必须拒绝跟随防泄露令牌
			http.Redirect(w, r, target.URL+"/steal", http.StatusFound)
		case "/api/fs/get":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{
					"name":    "a.srt",
					"is_dir":  false,
					"size":    14,
					"raw_url": origin.URL + "/d/a.srt",
				},
			})
		case "/d/a.srt":
			// 下载跨源 307 必须剥离 Authorization
			http.Redirect(w, r, target.URL+"/cdn/a.srt", http.StatusTemporaryRedirect)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer origin.Close()

	client, err := NewOpenListClient(OpenListConfig{
		BaseURL:  origin.URL,
		AuthMode: AuthModeToken,
		Token:    token,
	})
	if err != nil {
		t.Fatalf("创建客户端失败：%v", err)
	}

	if _, err := client.ListDirectory(context.Background(), "/", OpenListListOptions{}); err == nil {
		t.Fatal("期望 API 遇到 302 被拒绝")
	}

	dl, err := client.DownloadFile(context.Background(), "/a.srt", 1024, "")
	if err != nil {
		t.Fatalf("跨源重定向下载失败：%v", err)
	}
	if string(dl.Data) != "video-sub-data" {
		t.Fatalf("下载内容不符：%s", string(dl.Data))
	}
	if got, _ := leakedHeader.Load().(string); got != "" {
		t.Fatalf("跨源重定向泄露了 Authorization 头：%s", got)
	}
}

func TestAlignOpenListPathAndDirIndexSkip(t *testing.T) {
	aligned, err := AlignOpenListPath("/115/媒体库", "/媒体库/电影/沙丘.mkv")
	if err != nil {
		t.Fatalf("路径智能对齐失败：%v", err)
	}
	if aligned != "/115/媒体库/电影/沙丘.mkv" {
		t.Fatalf("未消除重复前缀，实际：%s", aligned)
	}

	var dirHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Path string `json:"path"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		switch body.Path {
		case "/media":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{
					"total": 1,
					"content": []map[string]any{
						{"name": "Movies", "is_dir": true, "modified": "2026-03-01T10:00:00Z"},
					},
				},
			})
		case "/media/Movies":
			dirHits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 200,
				"data": map[string]any{
					"total": 1,
					"content": []map[string]any{
						{"name": "Dune (2021).mkv", "is_dir": false, "size": 5000},
					},
				},
			})
		}
	}))
	defer srv.Close()

	root := t.TempDir()
	if _, _, err := EnsureMountSentinel(root, time.Now()); err != nil {
		t.Fatalf("创建暗哨失败：%v", err)
	}
	client, _ := NewOpenListClient(OpenListConfig{BaseURL: srv.URL, AuthMode: AuthModeToken, Token: "t"})
	eng := NewSyncEngine(SyncEngineOptions{StrmRoot: root, OpenList: client})
	settings := StrmSettings{AccountID: "acc1", OpenListBaseURL: srv.URL, URLEncodingMode: URLEncodingSegment}
	mapping := StrmMapping{ID: "m1", ConnectedStorageID: "st1", StorageLabel: "115", OpenListPath: "/media", LocalSubpath: "movies", Enabled: true}

	r1 := eng.ReconcileMapping(context.Background(), settings, mapping, false)
	if r1.RemoteDirsListed != 2 || r1.IndexedDirsReused != 0 || dirHits.Load() != 1 {
		t.Fatalf("首轮扫描统计异常：%+v hits=%d", r1, dirHits.Load())
	}
	r2 := eng.ReconcileMapping(context.Background(), settings, mapping, false)
	if r2.IndexedDirsReused != 1 || dirHits.Load() != 1 {
		t.Fatalf("期望第二轮命中 dir_modified 跳过远端请求：%+v hits=%d", r2, dirHits.Load())
	}
}

func TestStrmEncodingZeroWriteAndRelocate(t *testing.T) {
	uSeg, err := BuildStrmURL(StrmURLOptions{
		BaseURL:       "http://127.0.0.1:5244",
		PlayURLPrefix: "https://cdn.example.com",
		OpenListPath:  "/115/中文 电影/[4K]#1.mkv",
		EncodingMode:  URLEncodingSegment,
		Sign:          "a+b",
	})
	if err != nil {
		t.Fatalf("构造 segment URL 失败：%v", err)
	}
	if !strings.HasPrefix(uSeg, "https://cdn.example.com/d/") || !strings.Contains(uSeg, "%231.mkv?sign=a%2Bb") {
		t.Fatalf("segment URL 编码结果不符：%s", uSeg)
	}

	uRaw, err := BuildStrmURL(StrmURLOptions{
		BaseURL:      "http://127.0.0.1:5244/d",
		OpenListPath: "/115/中文电影/a.mkv",
		EncodingMode: URLEncodingRaw,
	})
	if err != nil || uRaw != "http://127.0.0.1:5244/d/115/中文电影/a.mkv" {
		t.Fatalf("raw URL 不符：%s err=%v", uRaw, err)
	}

	root := t.TempDir()
	eng := NewSyncEngine(SyncEngineOptions{StrmRoot: root})
	settings := StrmSettings{AccountID: "acc1", OpenListBaseURL: "http://127.0.0.1:5244", URLEncodingMode: URLEncodingSegment}
	mapping := StrmMapping{ID: "m1", ConnectedStorageID: "st1", StorageLabel: "115", OpenListPath: "/media", LocalSubpath: "movies", EmbyPathPrefix: "/strm/movies"}

	// 首次写入
	r1, err := eng.SyncMediaItem(settings, SyncItemInput{
		Mapping: mapping, OpenListPath: "/media/Old/Film (2024).mkv", RemoteFileID: "fid-99", FileName: "Film (2024).mkv",
	})
	if err != nil || r1.Outcome != "written" {
		t.Fatalf("首次写入失败：%+v err=%v", r1, err)
	}
	oldTime := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	_ = os.Chtimes(r1.LocalAbsPath, oldTime, oldTime)

	// 内容哈希一致 -> 零冗余写入且 mtime 不变
	r2, err := eng.SyncMediaItem(settings, SyncItemInput{
		Mapping: mapping, OpenListPath: "/media/Old/Film (2024).mkv", RemoteFileID: "fid-99", FileName: "Film (2024).mkv",
	})
	if err != nil || r2.Outcome != "unchanged" {
		t.Fatalf("期望无变动跳过：%+v err=%v", r2, err)
	}
	fi, _ := os.Stat(r1.LocalAbsPath)
	if !fi.ModTime().Equal(oldTime) {
		t.Fatalf("内容未变但 mtime 被修改：want=%v got=%v", oldTime, fi.ModTime())
	}

	// 同一 RemoteFileID 路径变更 -> 无损同步并清理旧文件
	r3, err := eng.SyncMediaItem(settings, SyncItemInput{
		Mapping: mapping, OpenListPath: "/media/New/Film (2024).mkv", RemoteFileID: "fid-99", FileName: "Film (2024).mkv",
	})
	if err != nil || r3.Outcome != "relocated" {
		t.Fatalf("期望无损迁移：%+v err=%v", r3, err)
	}
	if _, err := os.Stat(r1.LocalAbsPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("旧 STRM 未清理：%s", r1.LocalAbsPath)
	}
	if _, err := os.Stat(r3.LocalAbsPath); err != nil {
		t.Fatalf("新 STRM 不存在：%s", r3.LocalAbsPath)
	}
}

func TestCrossDriveConflictSuspendAndResolutions(t *testing.T) {
	root := t.TempDir()
	eng := NewSyncEngine(SyncEngineOptions{StrmRoot: root})
	settings := StrmSettings{AccountID: "acc1", OpenListBaseURL: "http://127.0.0.1:5244", URLEncodingMode: URLEncodingSegment}
	m115 := StrmMapping{ID: "m115", ConnectedStorageID: "s115", StorageLabel: "115", OpenListPath: "/115", LocalSubpath: "movies"}
	mQuark := StrmMapping{ID: "mquark", ConnectedStorageID: "squark", StorageLabel: "Quark", OpenListPath: "/quark", LocalSubpath: "movies"}

	// 先入库 115 版本
	_, err := eng.SyncMediaItem(settings, SyncItemInput{
		Mapping: m115, OpenListPath: "/115/Dune (2021) 1080p.mkv", RemoteFileID: "f1", FileName: "Dune (2021) 1080p.mkv",
		LocalRelPath: "movies/Dune (2021)/Dune (2021).strm", MediaType: "movie", TMDBID: 438631,
	})
	if err != nil {
		t.Fatalf("115 入库失败：%v", err)
	}

	// 夸克同作品入库 -> 挂起不覆盖
	res, err := eng.SyncMediaItem(settings, SyncItemInput{
		Mapping: mQuark, OpenListPath: "/quark/Dune (2021) 2160p REMUX DV.mkv", RemoteFileID: "f2", FileName: "Dune (2021) 2160p REMUX DV.mkv",
		LocalRelPath: "movies/Dune (2021)/Dune (2021).strm", MediaType: "movie", TMDBID: 438631,
	})
	if err != nil || res.Outcome != "conflict_suspended" || res.Conflict == nil {
		t.Fatalf("期望冲突挂起：%+v err=%v", res, err)
	}
	if res.Conflict.IncomingSide.QualityTag != "2160p · REMUX · DV" {
		t.Fatalf("画质标签提取异常：%s", res.Conflict.IncomingSide.QualityTag)
	}

	// 1. keep_existing
	if _, err := eng.ResolveConflict("acc1", res.Conflict.ID, ConflictKeepExisting); err != nil {
		t.Fatal(err)
	}
	rKeep, _ := eng.SyncMediaItem(settings, SyncItemInput{
		Mapping: mQuark, OpenListPath: "/quark/Dune (2021) 2160p REMUX DV.mkv", RemoteFileID: "f2", FileName: "Dune (2021) 2160p REMUX DV.mkv",
		LocalRelPath: "movies/Dune (2021)/Dune (2021).strm", MediaType: "movie", TMDBID: 438631,
	})
	if rKeep.Outcome != "skipped_resolution" {
		t.Fatalf("keep_existing 未跳过：%s", rKeep.Outcome)
	}

	// 2. keep_both
	if _, err := eng.ResolveConflict("acc1", res.Conflict.ID, ConflictKeepBoth); err != nil {
		t.Fatal(err)
	}
	rBoth, err := eng.SyncMediaItem(settings, SyncItemInput{
		Mapping: mQuark, OpenListPath: "/quark/Dune (2021) 2160p REMUX DV.mkv", RemoteFileID: "f2", FileName: "Dune (2021) 2160p REMUX DV.mkv",
		LocalRelPath: "movies/Dune (2021)/Dune (2021).strm", MediaType: "movie", TMDBID: 438631,
	})
	if err != nil || rBoth.Outcome != "written" || !strings.Contains(rBoth.LocalAbsPath, "[Quark].strm") {
		t.Fatalf("keep_both 未避让共存：%+v err=%v", rBoth, err)
	}

	// 3. replace（测试替换另一个作品）
	_, _ = eng.SyncMediaItem(settings, SyncItemInput{
		Mapping: m115, OpenListPath: "/115/Old.mkv", RemoteFileID: "o1", FileName: "Old.mkv",
		LocalRelPath: "movies/Swap/Old.strm", MediaType: "movie", TMDBID: 99999,
	})
	rConf, _ := eng.SyncMediaItem(settings, SyncItemInput{
		Mapping: mQuark, OpenListPath: "/quark/New.mkv", RemoteFileID: "n1", FileName: "New.mkv",
		LocalRelPath: "movies/Swap/New.strm", MediaType: "movie", TMDBID: 99999,
	})
	if _, err := eng.ResolveConflict("acc1", rConf.Conflict.ID, ConflictReplace); err != nil {
		t.Fatal(err)
	}
	rRep, err := eng.SyncMediaItem(settings, SyncItemInput{
		Mapping: mQuark, OpenListPath: "/quark/New.mkv", RemoteFileID: "n1", FileName: "New.mkv",
		LocalRelPath: "movies/Swap/New.strm", MediaType: "movie", TMDBID: 99999,
	})
	if err != nil || rRep.Outcome != "written" {
		t.Fatalf("replace 失败：%+v err=%v", rRep, err)
	}
	if _, err := os.Stat(filepath.Join(root, "movies/Swap/Old.strm")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("replace 后旧 STRM 应被清理")
	}
}

func TestEvaluateDeleteSafetyAllThreeLayers(t *testing.T) {
	rootNoSentinel := t.TempDir()
	// 第一层 A：暗哨缺失
	d := EvaluateDeleteSafety(DeleteSafetyInput{StrmRoot: rootNoSentinel, TotalActive: 10, MissingCount: 1})
	if d.Action != DeleteActionFuseAbort || d.TrippedLayer != "mount_sentinel" {
		t.Fatalf("暗哨缺失未熔断：%+v", d)
	}

	root := t.TempDir()
	if _, _, err := EnsureMountSentinel(root, time.Now()); err != nil {
		t.Fatal(err)
	}
	// 第一层 B：根不可达
	d = EvaluateDeleteSafety(DeleteSafetyInput{StrmRoot: root, RootUnreachable: true, TotalActive: 10, MissingCount: 1})
	if d.Action != DeleteActionFuseAbort || d.TrippedLayer != "mount_sentinel" {
		t.Fatalf("根不可达未熔断：%+v", d)
	}
	// 第一层 C：根返回空
	d = EvaluateDeleteSafety(DeleteSafetyInput{StrmRoot: root, RootReturnedEmpty: true, TotalActive: 10, MissingCount: 10})
	if d.Action != DeleteActionFuseAbort || d.TrippedLayer != "mount_sentinel" {
		t.Fatalf("根返回空未熔断：%+v", d)
	}

	// 第二层：批量删片阈值熔断 -> 挂起待人工确认
	d = EvaluateDeleteSafety(DeleteSafetyInput{
		StrmRoot:             root,
		TotalActive:          100,
		MissingCount:         6,
		DeleteBatchFuseCount: 5,
		AbortThresholdCount:  20,
		AbortThresholdRatio:  0.5,
	})
	if d.Action != DeleteActionSuspendApproval || d.TrippedLayer != "batch_threshold" {
		t.Fatalf("批量阈值未挂起：%+v", d)
	}

	// 第三层 A：缺失数量超过 AbortThresholdCount
	d = EvaluateDeleteSafety(DeleteSafetyInput{
		StrmRoot:             root,
		TotalActive:          100,
		MissingCount:         21,
		DeleteBatchFuseCount: 50,
		AbortThresholdCount:  20,
		AbortThresholdRatio:  0.5,
	})
	if d.Action != DeleteActionFuseAbort || d.TrippedLayer != "mapping_empty_ratio" {
		t.Fatalf("缺失数量超限未中止：%+v", d)
	}
	// 第三层 B：缺失比例超过 AbortThresholdRatio
	d = EvaluateDeleteSafety(DeleteSafetyInput{
		StrmRoot:             root,
		TotalActive:          10,
		MissingCount:         6,
		DeleteBatchFuseCount: 50,
		AbortThresholdCount:  20,
		AbortThresholdRatio:  0.5,
	})
	if d.Action != DeleteActionFuseAbort || d.TrippedLayer != "mapping_empty_ratio" {
		t.Fatalf("缺失比例超限未中止：%+v", d)
	}

	// 正常小批量删片放行
	d = EvaluateDeleteSafety(DeleteSafetyInput{
		StrmRoot:             root,
		TotalActive:          20,
		MissingCount:         2,
		DeleteBatchFuseCount: 5,
		AbortThresholdCount:  10,
		AbortThresholdRatio:  0.5,
	})
	if d.Action != DeleteActionAllow {
		t.Fatalf("正常小批量删片应放行：%+v", d)
	}
}

func TestEmbyWebhookSecretAndRefresh(t *testing.T) {
	root := t.TempDir()
	_, _, _ = EnsureMountSentinel(root, time.Now())

	var refreshed []string
	eng := NewSyncEngine(SyncEngineOptions{
		StrmRoot: root,
		OnRefresh: func(_ context.Context, paths []string) {
			refreshed = append(refreshed, paths...)
		},
	})
	settings := StrmSettings{AccountID: "acc1", WebhookSecret: "my-strong-secret"}

	// 1. 错密钥 -> 401
	reqBad := httptest.NewRequest(http.MethodPost, "/webhook?secret=wrong", strings.NewReader(`{"Event":"library.deleted","Item":{"Path":"/strm/a.strm"}}`))
	if status, _, err := eng.HandleEmbyWebhook(context.Background(), settings, nil, reqBad); status != http.StatusUnauthorized || err == nil {
		t.Fatalf("错密钥未拦截：status=%d err=%v", status, err)
	}
	// 2. X-Strm-Webhook-Secret + JSON
	reqH1 := httptest.NewRequest(http.MethodPost, "/webhook", strings.NewReader(`{"Event":"library.deleted","Item":{"Path":"/strm/m1.strm"}}`))
	reqH1.Header.Set("X-Strm-Webhook-Secret", "my-strong-secret")
	if status, _, err := eng.HandleEmbyWebhook(context.Background(), settings, nil, reqH1); status != http.StatusOK || err != nil {
		t.Fatalf("X-Strm-Webhook-Secret 校验失败：status=%d err=%v", status, err)
	}
	// 3. X-Webhook-Secret + form-urlencoded
	form := url.Values{"data": {`{"Event":"item.deleted","Item":{"Path":"/strm/m2.strm"}}`}}.Encode()
	reqH2 := httptest.NewRequest(http.MethodPost, "/webhook", strings.NewReader(form))
	reqH2.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	reqH2.Header.Set("X-Webhook-Secret", "my-strong-secret")
	if status, _, err := eng.HandleEmbyWebhook(context.Background(), settings, nil, reqH2); status != http.StatusOK || err != nil {
		t.Fatalf("X-Webhook-Secret 表单校验失败：status=%d err=%v", status, err)
	}
	// 4. ?secret= + multipart/form-data
	var mp bytes.Buffer
	mw := multipart.NewWriter(&mp)
	_ = mw.WriteField("data", `{"Event":"library.deleted","Item":{"Path":"/strm/m3.strm"}}`)
	_ = mw.Close()
	reqQ := httptest.NewRequest(http.MethodPost, "/webhook?secret=my-strong-secret", &mp)
	reqQ.Header.Set("Content-Type", mw.FormDataContentType())
	if status, _, err := eng.HandleEmbyWebhook(context.Background(), settings, nil, reqQ); status != http.StatusOK || err != nil {
		t.Fatalf("?secret= multipart 校验失败：status=%d err=%v", status, err)
	}

	if len(refreshed) != 3 {
		t.Fatalf("期望触发 3 次精准刷新，实际 %v", refreshed)
	}
}

func TestScraperRenameGateNFOMultiSourceAndArtworkPlan(t *testing.T) {
	// 先重命名后刮削硬门禁
	if err := RequireRenamedBeforeScrape(RenameGateInput{MediaType: "movie", FilePath: "/m/raw.1080p.mkv", Renamed: false}); !errors.Is(err, ErrNotRenamedBeforeScrape) {
		t.Fatalf("未整理电影未被拦截：%v", err)
	}
	if err := RequireRenamedBeforeScrape(RenameGateInput{MediaType: "movie", FilePath: "/m/Dune.2021.BluRay.mkv", Renamed: true}); !errors.Is(err, ErrNotRenamedBeforeScrape) {
		t.Fatalf("不符合模板电影未被拦截：%v", err)
	}
	if err := RequireRenamedBeforeScrape(RenameGateInput{MediaType: "tv", FilePath: "/tv/Show/Season 1/Show.mkv", Renamed: true}); !errors.Is(err, ErrNotRenamedBeforeScrape) {
		t.Fatalf("缺季集号剧集未被拦截：%v", err)
	}
	if err := RequireRenamedBeforeScrape(RenameGateInput{MediaType: "movie", FilePath: "/m/沙丘 (2021).strm", Renamed: true}); err != nil {
		t.Fatalf("已按模板整理的电影不应被拦截：%v", err)
	}

	// Fanart 防串剧铁律
	fc := &FanartClient{}
	uTV := fc.BuildFanartURL("tv", 1396, 0, "fkey")
	if !strings.Contains(uTV, "/tv/1396?") || !strings.Contains(uTV, "source=tmdb") {
		t.Fatalf("剧集缺 tvdbId 未加 ?source=tmdb：%s", uTV)
	}

	// Mock Fanart / OMDb / 豆瓣
	mockSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/fanart/movies/"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"movieposter":     []map[string]any{{"url": "https://img.example/p.jpeg", "lang": "zh", "likes": 10}},
				"moviebackground": []map[string]any{{"url": "https://img.example/bg.jpg", "lang": "en", "likes": 5}},
				"hdmovielogo":     []map[string]any{{"url": "https://img.example/logo.png", "lang": "zh", "likes": 3}},
				"moviethumb":      []map[string]any{{"url": "https://img.example/thumb.jpg", "lang": "en", "likes": 2}},
				"moviebanner":     []map[string]any{{"url": "https://img.example/banner.jpg", "lang": "en", "likes": 1}},
			})
		case r.URL.Path == "/omdb":
			if r.URL.Query().Get("apikey") == "badkey" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"Response":   "True",
				"imdbID":     "tt1160419",
				"imdbRating": "8.0",
				"imdbVotes":  "900,000",
				"Metascore":  "74",
				"Ratings": []map[string]string{
					{"Source": "Rotten Tomatoes", "Value": "83%"},
				},
			})
		case strings.HasPrefix(r.URL.Path, "/douban/movie/"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":     "3001114",
				"title":  "沙丘",
				"year":   "2021",
				"intro":  "保罗·厄崔迪随家族前往厄拉科斯星球的史诗旅程。",
				"imdb":   "tt1160419",
				"rating": map[string]any{"value": 7.7, "count": 500000},
				"tags":   []string{"科幻", "史诗"},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockSrv.Close()

	omdbClient := &OMDBClient{BaseURL: mockSrv.URL + "/omdb"}
	// 验证 401 按 Key 隔离熔断，不连坐有效 Key
	if got := omdbClient.FetchRatings(context.Background(), "tt1160419", "badkey"); got != nil || !omdbClient.IsKeyCircuitOpen("badkey") {
		t.Fatal("无效 OMDb Key 应触发隔离熔断")
	}
	if omdbClient.IsKeyCircuitOpen("goodkey") {
		t.Fatal("badkey 熔断不应连坐 goodkey")
	}

	root := t.TempDir()
	movieDir := filepath.Join(root, "沙丘 (2021)")
	movieFile := filepath.Join(movieDir, "沙丘 (2021).strm")
	_ = os.MkdirAll(movieDir, 0o755)
	_ = os.WriteFile(movieFile, []byte("http://x/d/dune.mkv"), 0o644)

	eng := &ScraperEngine{
		Fanart: &FanartClient{BaseURL: mockSrv.URL + "/fanart"},
		OMDB:   omdbClient,
		Douban: &DoubanDetailClient{BaseURL: mockSrv.URL + "/douban"},
		Now:    func() time.Time { return time.Date(2026, 4, 1, 12, 0, 0, 0, time.UTC) },
	}
	meta := AggregatedMetadata{
		MediaType:  "movie",
		Title:      "沙丘",
		Year:       2021,
		TMDBID:     438631,
		IMDBID:     "tt1160419",
		DoubanID:   "3001114",
		Ratings:    []ScraperRating{{Source: "tmdb", Value: 7.8, Max: 10, Votes: 10000, IsDefault: true}},
		Actors:     []ScraperActor{{ID: 1, Name: "提莫西·查拉梅", Role: "保罗", Order: 0}},
		Writers:    []ScraperCrew{{ID: 2, Name: "乔·斯派茨"}},
		Directors:  []ScraperCrew{{ID: 3, Name: "丹尼斯·维伦纽瓦"}},
		Collection: &ScraperCollection{ID: 726871, Name: "沙丘系列"},
		Artwork:    FanartImages{SeasonPosters: map[int]string{0: "https://img.example/s0.jpg", 1: "https://img.example/s1.jpg"}},
	}

	res, err := eng.Scrape(context.Background(), ScrapeRequest{
		StrmRoot:  root,
		MediaDir:  movieDir,
		FilePath:  movieFile,
		Renamed:   true,
		Metadata:  meta,
		FanartKey: "fkey",
		OMDBKey:   "goodkey",
	})
	if err != nil {
		t.Fatalf("刮削失败：%v", err)
	}
	if res.NFOStatus != "written" {
		t.Fatalf("期望首次写入 NFO，实际：%s", res.NFOStatus)
	}
	xmlBytes, _ := os.ReadFile(res.NFOPath)
	xmlStr := string(xmlBytes)
	// TMM Issue #2780：<actor> 必须在 <credits> 和 <director> 之前
	if !(strings.Index(xmlStr, "<actor>") < strings.Index(xmlStr, "<credits") &&
		strings.Index(xmlStr, "<credits") < strings.Index(xmlStr, "<director")) {
		t.Fatalf("NFO 演职员顺序违反 TMM Issue #2780：\n%s", xmlStr)
	}
	if !strings.Contains(xmlStr, `name="themoviedb"`) || !strings.Contains(xmlStr, "<criticrating>83</criticrating>") {
		t.Fatalf("NFO 缺少 themoviedb 或烂番茄评分：\n%s", xmlStr)
	}
	if !strings.Contains(xmlStr, `<set tmdbcolid="726871">`) {
		t.Fatalf("NFO 合集节点异常：\n%s", xmlStr)
	}
	// 实用 6 图计划完整性（含 .jpeg 归一化 .jpg 与特别篇 season-specials-poster.jpg）
	kindSet := make(map[string]bool)
	for _, tk := range res.ArtworkPlan {
		kindSet[tk.Kind] = true
		if tk.Kind == "poster" && !strings.HasSuffix(tk.SourceURL, ".jpg") {
			t.Fatalf("Fanart .jpeg 未归一化为 .jpg：%s", tk.SourceURL)
		}
	}
	for _, k := range []string{"poster", "fanart", "clearlogo", "thumb", "banner", "season"} {
		if !kindSet[k] {
			t.Fatalf("6 图下载计划缺少类型：%s", k)
		}
	}

	// 验证单集 NFO 防覆盖铁律 + <lockdata>true</lockdata> 保护
	epXML := BuildEpisodeNFO(EpisodeMetadata{Title: "试播集", SeasonNumber: 1, EpisodeNumber: 1, EpisodeEnd: 2, EpisodeTMDBID: 555666}, time.Now())
	if !strings.Contains(epXML, "<tmdbid>555666</tmdbid>") || !strings.Contains(epXML, "<episodenumberend>2</episodenumberend>") {
		t.Fatalf("单集 NFO 生成异常：\n%s", epXML)
	}
	lockedPath := filepath.Join(movieDir, "locked.nfo")
	_ = os.WriteFile(lockedPath, []byte("<movie><lockdata>true</lockdata></movie>"), 0o644)
	if st, err := WriteNFOIfChanged(root, lockedPath, xmlStr); err != nil || st != "locked_skipped" {
		t.Fatalf("lockdata 锁定文件未被保护：status=%s err=%v", st, err)
	}
}
