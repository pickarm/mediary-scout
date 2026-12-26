package auth

import (
	"crypto/tls"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestHashAndVerifyPassword(t *testing.T) {
	hash, err := HashPassword("P@ssw0rd!巡影")
	if err != nil {
		t.Fatalf("生成密码哈希失败: %v", err)
	}
	if !strings.HasPrefix(hash, "scrypt:") {
		t.Fatalf("密码哈希前缀错误: %s", hash)
	}
	parts := strings.Split(hash, ":")
	if len(parts) != 3 || len(parts[1]) != 32 || len(parts[2]) != 128 {
		t.Fatalf("密码哈希分段长度不符合 16B salt / 64B key 契约: %s", hash)
	}
	if !VerifyPassword("P@ssw0rd!巡影", hash) {
		t.Fatal("正确密码校验失败")
	}
	if VerifyPassword("wrong-pass", hash) {
		t.Fatal("错误密码不应通过校验")
	}
	if VerifyPassword("P@ssw0rd!巡影", "pbkdf2:aa:bb") {
		t.Fatal("非法格式哈希不应通过校验")
	}
}

func TestSessionSignAndVerify(t *testing.T) {
	sid := GenerateSessionID()
	if !strings.HasPrefix(sid, "sess_") || len(sid) != 5+48 {
		t.Fatalf("会话 ID 格式异常: %s", sid)
	}
	const secret = "test-session-secret-0123456789"
	signed := SignSession(sid, secret)
	got, ok := VerifySession(signed, secret)
	if !ok || got != sid {
		t.Fatalf("会话签名校验失败: ok=%v got=%q", ok, got)
	}
	// 篡改签名最后一位
	tampered := signed[:len(signed)-1]
	if signed[len(signed)-1] == 'a' {
		tampered += "b"
	} else {
		tampered += "a"
	}
	if _, ok := VerifySession(tampered, secret); ok {
		t.Fatal("被篡改的会话签名不应通过校验")
	}
	if _, ok := VerifySession(signed, "other-secret"); ok {
		t.Fatal("错误密钥不应通过会话校验")
	}
	if _, ok := VerifySession("no-dot-here", secret); ok {
		t.Fatal("缺少分隔点的会话 Cookie 不应通过校验")
	}
}

func TestEncryptAndDecryptSecretRoundTrip(t *testing.T) {
	const master = "master-secret-abc"
	for _, plain := range []string{"", "115_cookie_value=xyz;UID=123", "中文与符号!@#$%^&*()"} {
		cipherText, err := EncryptSecret(plain, master)
		if err != nil {
			t.Fatalf("加密失败: %v", err)
		}
		if !strings.HasPrefix(cipherText, SecretCipherPrefix) {
			t.Fatalf("密文前缀错误: %s", cipherText)
		}
		parts := strings.Split(strings.TrimPrefix(cipherText, SecretCipherPrefix), ":")
		if len(parts) != 3 || len(parts[0]) != 24 || len(parts[1]) != 32 {
			t.Fatalf("密文格式错误: %s", cipherText)
		}
		got, err := DecryptSecret(cipherText, master)
		if err != nil {
			t.Fatalf("解密失败: %v", err)
		}
		if got != plain {
			t.Fatalf("解密明文不一致: got=%q want=%q", got, plain)
		}
		if _, err := DecryptSecret(cipherText, "wrong-master"); err == nil {
			t.Fatal("错误主密钥不应解密成功")
		}
	}
}

// 与真实 Node.js crypto 模块执行双向跨语言比特级兼容校验。
func TestNodeJSCrossLanguageCryptoCompat(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("当前环境未安装 node，跳过跨语言加密校验")
	}

	const (
		plainPass = "XunYing#2026!"
		masterKey = "node-go-shared-master-secret"
		sessSec   = "node-go-shared-session-secret"
		sessID    = "sess_0123456789abcdef0123456789abcdef0123456789abcdef"
		secretVal = "openlist-token=super_secret_12345"
	)

	// 1. Node.js 生成 -> Go 校验/解密
	script := `
const crypto = require("node:crypto");
const salt = crypto.randomBytes(16);
const derived = crypto.scryptSync(process.argv[1], salt, 64);
const hash = "scrypt:" + salt.toString("hex") + ":" + derived.toString("hex");
const sig = crypto.createHmac("sha256", process.argv[3]).update(process.argv[4]).digest("hex");
const key = crypto.createHash("sha256").update("xunying:strm-secret:v1:").update(process.argv[2]).digest();
const iv = crypto.randomBytes(12);
const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
const enc = Buffer.concat([cipher.update(process.argv[5], "utf8"), cipher.final()]);
const tag = cipher.getAuthTag();
const ciphertext = "enc:v1:" + iv.toString("hex") + ":" + tag.toString("hex") + ":" + enc.toString("hex");
console.log(JSON.stringify({ hash, signed: process.argv[4] + "." + sig, ciphertext }));
`
	out, err := exec.Command(nodeBin, "-e", script, plainPass, masterKey, sessSec, sessID, secretVal).Output()
	if err != nil {
		t.Fatalf("执行 Node.js 加密夹具失败: %v", err)
	}
	var fx struct {
		Hash       string `json:"hash"`
		Signed     string `json:"signed"`
		Ciphertext string `json:"ciphertext"`
	}
	if err := json.Unmarshal(out, &fx); err != nil {
		t.Fatalf("解析 Node.js 输出失败: %v raw=%s", err, out)
	}
	if !VerifyPassword(plainPass, fx.Hash) {
		t.Fatalf("Go 校验 Node.js 生成的 scrypt 哈希失败: %s", fx.Hash)
	}
	if gotID, ok := VerifySession(fx.Signed, sessSec); !ok || gotID != sessID {
		t.Fatalf("Go 校验 Node.js 生成的会话签名失败: ok=%v got=%q", ok, gotID)
	}
	if gotPlain, err := DecryptSecret(fx.Ciphertext, masterKey); err != nil || gotPlain != secretVal {
		t.Fatalf("Go 解密 Node.js 生成的 enc:v1 密文失败: err=%v got=%q", err, gotPlain)
	}

	// 2. Go 生成 -> Node.js 校验/解密
	goHash, err := HashPassword(plainPass)
	if err != nil {
		t.Fatalf("Go 生成哈希失败: %v", err)
	}
	goSigned := SignSession(sessID, sessSec)
	goCipher, err := EncryptSecret(secretVal, masterKey)
	if err != nil {
		t.Fatalf("Go 生成密文失败: %v", err)
	}

	verifyScript := `
const crypto = require("node:crypto");
const [pass, hash, master, sessSec, signed, cipherStr, expectedPlain] = process.argv.slice(1);
const [, saltHex, keyHex] = hash.split(":");
const actual = crypto.scryptSync(pass, Buffer.from(saltHex, "hex"), 64);
if (!crypto.timingSafeEqual(actual, Buffer.from(keyHex, "hex"))) throw new Error("scrypt mismatch");
const dot = signed.lastIndexOf(".");
const sid = signed.slice(0, dot);
const sig = signed.slice(dot + 1);
const expSig = crypto.createHmac("sha256", sessSec).update(sid).digest("hex");
if (sig !== expSig) throw new Error("hmac mismatch");
const [, , ivHex, tagHex, payloadHex] = cipherStr.split(":");
const key = crypto.createHash("sha256").update("xunying:strm-secret:v1:").update(master).digest();
const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
decipher.setAuthTag(Buffer.from(tagHex, "hex"));
const plain = Buffer.concat([decipher.update(Buffer.from(payloadHex, "hex")), decipher.final()]).toString("utf8");
if (plain !== expectedPlain) throw new Error("decrypt mismatch: " + plain);
console.log("OK");
`
	verifyOut, err := exec.Command(nodeBin, "-e", verifyScript, plainPass, goHash, masterKey, sessSec, goSigned, goCipher, secretVal).CombinedOutput()
	if err != nil || !strings.Contains(string(verifyOut), "OK") {
		t.Fatalf("Node.js 反向校验 Go 密文/哈希失败: err=%v out=%s", err, verifyOut)
	}
}

func TestNodeJSGoldenCryptoVectors(t *testing.T) {
	const (
		goldenSecret    = "golden-master-secret-2026-xunying"
		goldenPwdPlain  = "XunYingOwner#2026!"
		goldenPwdHash   = "scrypt:8cd4928309c8c52cd30e01b7c9b0f509:b308f8caff938e3c2f836b3f49dd9ab5761c10a6f373ef9298b742cd9b6c15607d93adb899ac16c4528fe76e0e559daf06bfff5551a74fb013fb2e694a1ef9f0"
		goldenSessID    = "sess_0123456789abcdef0123456789abcdef0123456789abcdef"
		goldenCookie    = "sess_0123456789abcdef0123456789abcdef0123456789abcdef.173b4fc0c6720562c7ca48554053614065ec49759c85600116110d247299c312"
		goldenStrmPlain = "openlist-token-abc-123456-中文测试"
		goldenStrmEnc   = "enc:v1:84f5a8e1f9222998104ebb56:d0998567785fb3fed3d1839a45d344b0:886b343e8443bba82c956689745fe36464d2a55f9d8d7a1e34e2fc140598eb908449ac38a196"
	)

	if !VerifyPassword(goldenPwdPlain, goldenPwdHash) {
		t.Fatal("黄金向量 scrypt 密码哈希校验失败")
	}
	if VerifyPassword(goldenPwdPlain+"x", goldenPwdHash) {
		t.Fatal("黄金向量错误密码不应通过校验")
	}

	if gotSigned := SignSession(goldenSessID, goldenSecret); gotSigned != goldenCookie {
		t.Fatalf("黄金向量会话签名不一致: got=%q want=%q", gotSigned, goldenCookie)
	}
	if gotID, ok := VerifySession(goldenCookie, goldenSecret); !ok || gotID != goldenSessID {
		t.Fatalf("黄金向量会话校验失败: ok=%v got=%q", ok, gotID)
	}

	gotPlain, err := DecryptSecret(goldenStrmEnc, goldenSecret)
	if err != nil {
		t.Fatalf("黄金向量 enc:v1 解密失败: %v", err)
	}
	if gotPlain != goldenStrmPlain {
		t.Fatalf("黄金向量解密明文不一致: got=%q want=%q", gotPlain, goldenStrmPlain)
	}
}

func TestIsMaskedPlaceholder(t *testing.T) {
	cases := []struct {
		in   string
		want bool
	}{
		{"****", true},
		{"***", true},
		{"•••1234", true},
		{"ab****cdef", true},
		{"p@****rd!#", true},
		{"real_secret_token_1234", false},
		{"", false},
	}
	for _, tc := range cases {
		if got := IsMaskedPlaceholder(tc.in); got != tc.want {
			t.Errorf("IsMaskedPlaceholder(%q) = %v, want %v", tc.in, got, tc.want)
		}
	}
}

func TestSessionCacheOperationsAndPerf(t *testing.T) {
	now := time.Now()
	cache := NewSessionCache(60 * time.Second)
	cache.nowFn = func() time.Time { return now }

	entry := SessionEntry{
		SessionID: "sess_1",
		AccountID: "acct_a",
		Username:  "alice",
		Role:      "owner",
		ExpiresAt: now.Add(time.Hour),
	}
	cache.Set(entry)

	start := time.Now()
	const iters = 1000
	for i := 0; i < iters; i++ {
		if _, ok := cache.Get("sess_1"); !ok {
			t.Fatal("预期命中会话缓存")
		}
	}
	avg := time.Since(start) / iters
	if avg >= 15*time.Microsecond {
		t.Fatalf("会话缓存平均读取耗时过高: %v", avg)
	}

	// TTL 过期后应自动失效
	now = now.Add(61 * time.Second)
	if _, ok := cache.Get("sess_1"); ok {
		t.Fatal("超过 60s TTL 后会话缓存不应再命中")
	}

	// 按账号批量失效
	now = time.Now()
	cache.Set(SessionEntry{SessionID: "s1", AccountID: "acct_x", ExpiresAt: now.Add(time.Hour)})
	cache.Set(SessionEntry{SessionID: "s2", AccountID: "acct_x", ExpiresAt: now.Add(time.Hour)})
	cache.Set(SessionEntry{SessionID: "s3", AccountID: "acct_y", ExpiresAt: now.Add(time.Hour)})
	cache.InvalidateAccount("acct_x")
	if cache.Len() != 1 {
		t.Fatalf("InvalidateAccount 后剩余条目数错误: got=%d want=1", cache.Len())
	}
}

func TestLoginThrottle(t *testing.T) {
	th := NewLoginThrottle(
		WithMaxFailures(5),
		WithLockBounds(time.Minute, 30*time.Minute),
		WithWindow(15*time.Minute),
	)
	base := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	key := "admin|127.0.0.1"

	for i := 0; i < 4; i++ {
		if !th.Check(key, base).Allowed {
			t.Fatalf("第 %d 次失败前应允许尝试", i+1)
		}
		th.RecordFailure(key, base)
	}
	// 第 5 次触发 60 秒锁定
	th.RecordFailure(key, base)
	v := th.Check(key, base.Add(10*time.Second))
	if v.Allowed || v.RetryAfterSec <= 0 {
		t.Fatalf("触发锁定后应拒绝请求: %+v", v)
	}
	// 登录成功立即清零
	th.RecordSuccess(key)
	if !th.Check(key, base.Add(10*time.Second)).Allowed {
		t.Fatal("登录成功后应立即解除锁定")
	}
}

func TestLoginThrottleSaturatedAndKeyNormalization(t *testing.T) {
	th := NewLoginThrottle(WithMaxBuckets(2), WithMaxFailures(1), WithLockBounds(time.Minute, time.Minute))
	now := time.Now()
	th.RecordFailure("u1|1.1.1.1", now)
	th.RecordFailure("u2|2.2.2.2", now)
	v := th.Check("u3|3.3.3.3", now.Add(time.Second))
	if v.Allowed {
		t.Fatal("桶满且全部锁定时应对未知键快速拒绝")
	}
	longKey := strings.Repeat("a", 120) + "|" + strings.Repeat("9", 120)
	norm := NormalizeThrottleKey(longKey)
	parts := strings.Split(norm, "|")
	if len(parts) != 2 || len(parts[0]) > 64 || len(parts[1]) > 64 {
		t.Fatalf("限流键归一化未正确限制长度: %s", norm)
	}
}

func TestCookieSecureAndSafeNextAndMasterSecret(t *testing.T) {
	httpReq := httptest.NewRequest(http.MethodGet, "http://example.local/", nil)
	if IsCookieSecure(httpReq, "") {
		t.Fatal("明文 HTTP 默认不应标记 Secure")
	}
	if !IsCookieSecure(httpReq, "1") {
		t.Fatal("mode=1 应强制标记 Secure")
	}
	if IsCookieSecure(httpReq, "0") {
		t.Fatal("mode=0 应强制关闭 Secure")
	}
	httpReq.Header.Set("X-Forwarded-Proto", "https, http")
	if !IsCookieSecure(httpReq, "") {
		t.Fatal("反代 HTTPS 头应自适应开启 Secure")
	}
	tlsReq := &http.Request{TLS: &tls.ConnectionState{}}
	if !IsCookieSecure(tlsReq, "") {
		t.Fatal("直连 TLS 应开启 Secure")
	}

	safeCases := map[string]string{
		"/settings?tab=account#password": "/settings?tab=account#password",
		" /notifications ":               "/notifications",
		"":                               "/",
		"https://evil.example/steal":     "/",
		"//evil.example":                 "/",
		"/\\evil.example":                "/",
		"/foo/../login":                  "/",
		"/./login":                       "/",
		"/api/auth/logout":               "/",
	}
	for in, want := range safeCases {
		if got := ResolveSafeNextPath(in); got != want {
			t.Errorf("ResolveSafeNextPath(%q) = %q, want %q", in, got, want)
		}
	}

	s, err := ResolveMasterSecret("k1", "k2", "k3")
	if err != nil || s != "k1" {
		t.Fatalf("优先级 1 错误: s=%q err=%v", s, err)
	}
	s, err = ResolveMasterSecret("", "k2", "k3")
	if err != nil || s != "k2" {
		t.Fatalf("优先级 2 错误: s=%q err=%v", s, err)
	}
	s, err = ResolveMasterSecret(" ", "", "k3")
	if err != nil || s != "k3" {
		t.Fatalf("优先级 3 错误: s=%q err=%v", s, err)
	}
	if _, err := ResolveMasterSecret("", "", ""); err == nil {
		t.Fatal("全空时应返回错误")
	}
}

func TestSessionCacheClearConcurrent(t *testing.T) {
	cache := NewSessionCache(time.Minute)
	exp := time.Now().Add(time.Hour)
	for i := 0; i < 64; i++ {
		cache.Set(SessionEntry{SessionID: "sess_" + strconv.Itoa(i), AccountID: "acct", ExpiresAt: exp})
	}
	if cache.Len() != 64 {
		t.Fatalf("预期缓存 64 条，实际 %d", cache.Len())
	}
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 50; i++ {
				cache.Set(SessionEntry{SessionID: "s_" + strconv.Itoa(id) + "_" + strconv.Itoa(i), AccountID: "acct", ExpiresAt: exp})
				_, _ = cache.Get("s_" + strconv.Itoa(id) + "_" + strconv.Itoa(i))
				if i%10 == 0 {
					cache.Clear()
				}
			}
		}(g)
	}
	wg.Wait()
	cache.Clear()
	if cache.Len() != 0 {
		t.Fatalf("Clear 后缓存应归零，实际 %d", cache.Len())
	}
}

func TestBuildThrottleKeyProxyTrustAndAntiSpoof(t *testing.T) {
	// 1. 公网直连伪造 X-Forwarded-For / CF-Connecting-IP 不得绕过限流
	th := NewLoginThrottle(WithMaxFailures(5), WithLockBounds(time.Minute, time.Minute))
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)

	for i := 0; i < 5; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
		req.RemoteAddr = "203.0.113.9:54321"
		req.Header.Set("X-Forwarded-For", "198.51.100."+strconv.Itoa(i+1))
		req.Header.Set("CF-Connecting-IP", "198.51.100."+strconv.Itoa(i+100))
		key := BuildThrottleKey(req, "admin")
		if key != "admin|203.0.113.9" {
			t.Fatalf("公网直连应忽略伪造转发头，期望 admin|203.0.113.9，实际 %s", key)
		}
		th.RecordFailure(key, now)
	}
	// 第 6 次继续换伪造 X-Forwarded-For 依然被同一个真实 RemoteAddr 桶拦截
	spoofedReq := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
	spoofedReq.RemoteAddr = "203.0.113.9:60000"
	spoofedReq.Header.Set("X-Forwarded-For", "1.2.3.4")
	if v := th.Check(BuildThrottleKey(spoofedReq, "admin"), now.Add(5*time.Second)); v.Allowed {
		t.Fatal("公网直连伪造 X-Forwarded-For 绕过了登录限流")
	}

	// 2. 本地回环与私网反代地址才采信转发头
	for _, proxyAddr := range []string{"127.0.0.1:4321", "[::1]:4321", "172.18.0.2:4321", "192.168.1.2:4321", "10.0.0.5:4321"} {
		req := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
		req.RemoteAddr = proxyAddr
		req.Header.Set("X-Forwarded-For", "198.51.100.77, 10.0.0.1")
		if got := BuildThrottleKey(req, "owner"); got != "owner|198.51.100.77" {
			t.Fatalf("可信反代 %s 应采信 X-Forwarded-For，实际 %s", proxyAddr, got)
		}
	}

	// 3. 显式开启 trustProxy 时允许公网边缘反代（如 Cloudflare）采信 CF-Connecting-IP
	cfReq := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
	cfReq.RemoteAddr = "173.245.48.1:443"
	cfReq.Header.Set("CF-Connecting-IP", "198.51.100.88")
	if got := BuildThrottleKeyWithTrust(cfReq, "owner", true); got != "owner|198.51.100.88" {
		t.Fatalf("显式 trustProxy=true 应采信 CF-Connecting-IP，实际 %s", got)
	}

	// 4. 畸形转发头安全回退到 RemoteAddr
	badHdr := httptest.NewRequest(http.MethodPost, "/api/auth/login", nil)
	badHdr.RemoteAddr = "127.0.0.1:4321"
	badHdr.Header.Set("X-Forwarded-For", "not-an-ip")
	if got := BuildThrottleKey(badHdr, "owner"); got != "owner|127.0.0.1" {
		t.Fatalf("畸形转发头应回退 RemoteAddr，实际 %s", got)
	}
}
