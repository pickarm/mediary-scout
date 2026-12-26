package config

import (
	"net/http"
	"net/url"
	"testing"
)

func TestConfigureHTTPTransportExplicitProxyAndNoProxy(t *testing.T) {
	cfg := &Config{
		HTTPProxy:  "http://proxy.internal:8080",
		HTTPSProxy: "http://secure-proxy.internal:8443",
		NoProxy:    "direct.local, .corp.example, 10.0.0.0/8, api.port.example:9443",
	}
	tr := cfg.ConfigureHTTPTransport()

	check := func(rawURL, wantProxy string) {
		t.Helper()
		u, err := url.Parse(rawURL)
		if err != nil {
			t.Fatalf("解析 URL 失败: %v", err)
		}
		got, err := tr.Proxy(&http.Request{URL: u})
		if err != nil {
			t.Fatalf("代理选择返回错误(%s): %v", rawURL, err)
		}
		gotStr := ""
		if got != nil {
			gotStr = got.String()
		}
		if gotStr != wantProxy {
			t.Fatalf("URL=%s 期望代理=%q，实际=%q", rawURL, wantProxy, gotStr)
		}
	}

	check("http://example.com/a", "http://proxy.internal:8080")
	check("https://example.com/b", "http://secure-proxy.internal:8443")
	check("http://localhost:3000/api/health", "")
	check("http://127.0.0.1:3000/api/health", "")
	check("http://[::1]:3000/api/health", "")
	check("https://direct.local/test", "")
	check("https://sub.corp.example/test", "")
	check("https://corp.example/test", "")
	check("http://10.12.34.56:8096/emby", "")
	check("https://api.port.example:9443/v1", "")
	check("https://api.port.example:443/v1", "http://secure-proxy.internal:8443")

	// 验证动态变更配置不受标准库 sync.Once 环境变量缓存影响
	cfg2 := &Config{
		HTTPProxy:  "http://other-proxy:3128",
		HTTPSProxy: "http://other-proxy:3128",
		NoProxy:    "*",
	}
	tr2 := cfg2.ConfigureHTTPTransport()
	u, _ := url.Parse("https://example.com/")
	if got, err := tr2.Proxy(&http.Request{URL: u}); err != nil || got != nil {
		t.Fatalf("NO_PROXY=* 应绕过全部代理，实际 got=%v err=%v", got, err)
	}

	// 验证非法代理地址优雅报错
	bad := &Config{HTTPSProxy: "http://"}
	trBad := bad.ConfigureHTTPTransport()
	if _, err := trBad.Proxy(&http.Request{URL: u}); err == nil {
		t.Fatal("非法代理地址应返回解析错误")
	}

	// 验证全空配置正常回退到标准环境代理函数
	empty := &Config{}
	if empty.ConfigureHTTPTransport().Proxy == nil {
		t.Fatal("空代理配置应回退至 http.ProxyFromEnvironment")
	}
}
