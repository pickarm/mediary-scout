package extensions

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestValidateMediaServerURL(t *testing.T) {
	if got, err := ValidateMediaServerURL("https://nas.example.com/emby///", false); err != nil || got != "https://nas.example.com/emby" {
		t.Fatalf("合法 URL 归一化失败: got=%q err=%v", got, err)
	}
	if _, err := ValidateMediaServerURL("http://user:pass@nas.local:8096", false); err == nil {
		t.Fatalf("应拒绝内嵌账号密码")
	}
	if _, err := ValidateMediaServerURL("https://nas.local:8096?token=123", false); err == nil {
		t.Fatalf("非 Webhook 模式应拒绝查询参数")
	}
	if got, err := ValidateMediaServerURL("https://hook.local/in?token=123", true); err != nil || !strings.Contains(got, "token=123") {
		t.Fatalf("Webhook 模式应允许查询参数: got=%q err=%v", got, err)
	}
	if _, err := ValidateMediaServerURL("ftp://nas.local", false); err == nil {
		t.Fatalf("应拒绝非 http/https 协议")
	}
}

func TestRefreshConfiguredServersAllTargetsAndSecrets(t *testing.T) {
	var embyPathHit, jfVirtualHit, jfItemRefreshHit, plexRefreshHit, webhookHit atomic.Int32

	embySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Emby-Token") != "emby-key-secret" {
			http.Error(w, "bad token", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/Library/Media/Updated" && r.Method == http.MethodPost {
			embyPathHit.Add(1)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		http.Error(w, "not found", http.StatusNotFound)
	}))
	defer embySrv.Close()

	jfSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Emby-Token") != "jf-key-secret" {
			http.Error(w, "bad token", http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/Library/Media/Updated":
			// 模拟不支持按路径更新，验证降级到 VirtualFolders。
			http.Error(w, "not supported", http.StatusNotFound)
		case "/Library/VirtualFolders":
			jfVirtualHit.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"ItemId":"vf-movies","Locations":["/media/Movies"]}]`))
		case "/Items/vf-movies/Refresh":
			jfItemRefreshHit.Add(1)
			w.WriteHeader(http.StatusNoContent)
		default:
			http.Error(w, "not found", http.StatusNotFound)
		}
	}))
	defer jfSrv.Close()

	plexSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Plex-Token") != "plex-token-secret" {
			http.Error(w, "bad token", http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/library/sections":
			// 用 XML 返回，验证 JSON 失败后 XML 兼容解析。
			_, _ = w.Write([]byte(`<MediaContainer><Directory key="1" title="Movies"/><Directory key="2" title="TV"/></MediaContainer>`))
		case "/library/sections/1/refresh", "/library/sections/2/refresh":
			plexRefreshHit.Add(1)
			w.WriteHeader(http.StatusOK)
		default:
			http.Error(w, "not found", http.StatusNotFound)
		}
	}))
	defer plexSrv.Close()

	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["event"] == "library.landed" {
			webhookHit.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer hookSrv.Close()

	zero := time.Duration(0)
	summary := RefreshConfiguredServers(context.Background(), MediaServerConfig{
		Emby:       &MediaServerEndpoint{URL: embySrv.URL, APIKey: "emby-key-secret"},
		Jellyfin:   &MediaServerEndpoint{URL: jfSrv.URL, APIKey: "jf-key-secret"},
		Plex:       &MediaServerEndpoint{URL: plexSrv.URL, APIKey: "plex-token-secret"},
		WebhookURL: hookSrv.URL + "/hook?token=hook-secret-1234",
	}, []LandedMediaEvent{
		{
			TitleName:     "沙丘",
			MediaType:     "movie",
			TMDBID:        438631,
			Year:          2021,
			EmbyPaths:     []string{"/emby/Movies/Dune (2021)"},
			JellyfinPaths: []string{"/media/Movies/Dune (2021)"},
		},
	}, RefreshOptions{Delay: &zero})

	if len(summary.Failures) != 0 {
		t.Fatalf("刷新不应出现失败: %+v", summary.Failures)
	}
	if len(summary.Refreshed) != 4 {
		t.Fatalf("四个通道应全部刷新成功，实际 %+v", summary.Refreshed)
	}
	if embyPathHit.Load() != 1 || summary.ModeByServer["Emby"] != "path_updated" {
		t.Fatalf("Emby 未命中按路径精准刷新: hit=%d mode=%s", embyPathHit.Load(), summary.ModeByServer["Emby"])
	}
	if jfVirtualHit.Load() != 1 || jfItemRefreshHit.Load() != 1 || summary.ModeByServer["Jellyfin"] != "virtual_folder_refresh" {
		t.Fatalf("Jellyfin 未命中 VirtualFolders 降级刷新: vf=%d item=%d mode=%s", jfVirtualHit.Load(), jfItemRefreshHit.Load(), summary.ModeByServer["Jellyfin"])
	}
	if plexRefreshHit.Load() != 2 {
		t.Fatalf("Plex 应刷新 2 个分库，实际 %d", plexRefreshHit.Load())
	}
	if webhookHit.Load() != 1 {
		t.Fatalf("Webhook 应触发 1 次，实际 %d", webhookHit.Load())
	}
}

func TestRefreshRehearsalModeBlocksAllOutboundAndScrubsSecrets(t *testing.T) {
	var called atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called.Add(1)
		http.Error(w, "should not be called", http.StatusInternalServerError)
	}))
	defer srv.Close()

	zero := time.Duration(0)
	summary := RefreshConfiguredServers(context.Background(), MediaServerConfig{
		Emby:       &MediaServerEndpoint{URL: srv.URL, APIKey: "top-secret-emby-key"},
		WebhookURL: srv.URL + "/hook?token=top-secret-hook-key",
	}, []LandedMediaEvent{{TitleName: "测试影片"}}, RefreshOptions{
		RehearsalMode: true,
		Delay:         &zero,
	})
	if !summary.SkippedRehearsal {
		t.Fatalf("演练模式必须标记 SkippedRehearsal=true")
	}
	if called.Load() != 0 {
		t.Fatalf("演练模式下严禁发出任何 HTTP 请求，实际调用 %d 次", called.Load())
	}

	scrubbed := ScrubMediaServerSecrets("请求失败 key=top-secret-emby-key hook=top-secret-hook-key", "top-secret-emby-key", "top-secret-hook-key")
	if strings.Contains(scrubbed, "top-secret-emby-key") || strings.Contains(scrubbed, "top-secret-hook-key") {
		t.Fatalf("脱敏失败: %s", scrubbed)
	}
}

func TestRefreshBlocksRedirectCredentialLeak(t *testing.T) {
	var leaked atomic.Int32
	evil := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Emby-Token") != "" {
			leaked.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer evil.Close()

	redir := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, evil.URL, http.StatusTemporaryRedirect)
	}))
	defer redir.Close()

	_, err := RefreshEmbyOrJellyfinTargeted(context.Background(), "emby", redir.URL, "secret-token-1234", nil, nil)
	if err == nil {
		t.Fatalf("遇到 3xx 重定向应报错拦截而不是跟随发送密钥")
	}
	if leaked.Load() != 0 {
		t.Fatalf("严禁向重定向目标泄露 X-Emby-Token")
	}
}
