package syslog

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestRedactStringAndMap(t *testing.T) {
	raw := "调用失败 cookie=UID=12345;CID=67890 token=abcDEF123456 Bearer eyJhbGciOiJIUzI1NiJ9 " +
		"enc:v1:0102030405060708090a0b0c:aabbccddeeff00112233445566778899:deadbeef " +
		"postgres://user:superpass@localhost:5432/db my_custom_secret=987654"
	redacted := RedactString(raw, "987654", "UID=12345;CID=67890")
	for _, leaked := range []string{"UID=12345", "abcDEF123456", "eyJhbGciOiJIUzI1NiJ9", "deadbeef", "superpass", "987654"} {
		if strings.Contains(redacted, leaked) {
			t.Fatalf("脱敏后仍泄露敏感内容 %q: %s", leaked, redacted)
		}
	}

	m := map[string]any{
		"cookie":        "115_secret",
		"apiKey":        "k_123",
		"apikey":        "k_456",
		"password":      "pw",
		"secret":        "sec",
		"authorization": "Bearer abcdefghij",
		"session_key":   "sk",
		"refresh_token": "rt",
		"access_token":  "at",
		"nested": map[string]any{
			"safeField": "ok",
			"token":     "hidden",
			"cipher":    "enc:v1:11223344556677889900aabb:ccddeeff00112233445566778899aabb:1234",
		},
	}
	out := RedactMap(m)
	for _, k := range []string{"cookie", "apiKey", "apikey", "password", "secret", "authorization", "session_key", "refresh_token", "access_token"} {
		if out[k] != RedactedPlaceholder {
			t.Errorf("字段 %s 未脱敏: %v", k, out[k])
		}
	}
	nested := out["nested"].(map[string]any)
	if nested["safeField"] != "ok" {
		t.Errorf("普通字段被误改: %v", nested["safeField"])
	}
	if nested["token"] != RedactedPlaceholder {
		t.Errorf("嵌套 token 未脱敏: %v", nested["token"])
	}
	if strings.Contains(nested["cipher"].(string), "1234") {
		t.Errorf("嵌套 enc:v1 密文未脱敏: %v", nested["cipher"])
	}
}

func TestHubRotationEvictionAndQuery(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, beijingLocation)

	// 预先放一个 20 天前的过期文件
	expiredName := "operations-2026-12-01.jsonl"
	if err := os.WriteFile(filepath.Join(dir, expiredName), []byte("{\"id\":\"old\"}\n"), 0o644); err != nil {
		t.Fatalf("写入过期夹具失败: %v", err)
	}

	hub, err := NewHub(Config{
		LogDir:        dir,
		RetentionDays: 14,
		MaxFileBytes:  400,
		MaxTotalBytes: 1200,
		NowFn:         func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("创建 Hub 失败: %v", err)
	}
	defer hub.Close()

	// 写入多条日志触发轮转与总量淘汰
	for i := 0; i < 12; i++ {
		level := "info"
		if i%3 == 0 {
			level = "error"
		}
		hub.Record(Entry{
			Level:    level,
			Category: "drive",
			Source:   "worker",
			Action:   "测试网盘动作",
			Message:  strings.Repeat("日志内容填充", 20) + " token=secret_xyz",
		})
	}
	if err := hub.Flush(); err != nil {
		t.Fatalf("刷新日志失败: %v", err)
	}

	// 过期文件应被清理
	if _, err := os.Stat(filepath.Join(dir, expiredName)); !os.IsNotExist(err) {
		t.Fatalf("过期日志文件未被清理: %s", expiredName)
	}

	files, err := hub.ListFiles()
	if err != nil {
		t.Fatalf("列举日志文件失败: %v", err)
	}
	if len(files) == 0 {
		t.Fatal("预期存在今日日志文件")
	}

	allLogs, err := hub.Query(QueryOptions{Scope: "all", Limit: 50})
	if err != nil {
		t.Fatalf("查询全部日志失败: %v", err)
	}
	if len(allLogs) != 12 {
		t.Fatalf("全部日志数量不匹配: got=%d want=12", len(allLogs))
	}
	for _, entry := range allLogs {
		if strings.Contains(entry.Message, "secret_xyz") {
			t.Fatalf("落盘日志泄露了敏感 token: %s", entry.Message)
		}
	}

	// 抑制的未登录警告不计入错误未读角标
	hub.Record(Entry{
		Level:    "warn",
		Category: "auth",
		Source:   "proxy",
		Action:   "拦截未登录访问",
		Message:  "未登录访问 /settings",
	})
	meta, err := hub.ErrorMeta("")
	if err != nil {
		t.Fatalf("获取 ErrorMeta 失败: %v", err)
	}
	if meta.UnreadCount != 4 {
		t.Fatalf("错误未读计数不匹配: got=%d want=4", meta.UnreadCount)
	}

	stats := hub.TodayStats()
	if stats.TodayOperationCount != 13 || stats.TodayErrorCount != 5 {
		t.Fatalf("今日统计异常: %+v", stats)
	}

	if _, err := hub.ReadFileForDownload("../secret.txt"); err == nil {
		t.Fatal("路径穿越下载请求应被拦截")
	}
}

func TestSSEBrokerPubSubAndIsolation(t *testing.T) {
	broker := NewSSEBroker(WithSSEBufferSize(4), WithSSEHeartbeat(20*time.Millisecond))
	defer broker.Close()

	chA, unsubA := broker.Subscribe("acct_a")
	chB, unsubB := broker.Subscribe("acct_b")
	if broker.ClientCount() != 2 {
		t.Fatalf("订阅者计数错误: %d", broker.ClientCount())
	}

	// 仅发给 acct_a
	broker.Publish(Event{Type: "task", AccountID: "acct_a", Payload: map[string]string{"ok": "1"}})
	select {
	case evt := <-chA:
		if evt.Type != "task" {
			t.Fatalf("事件类型不匹配: %s", evt.Type)
		}
	case <-time.After(100 * time.Millisecond):
		t.Fatal("acct_a 未收到专属事件")
	}
	select {
	case evt := <-chB:
		t.Fatalf("acct_b 不应收到 acct_a 的专属事件: %+v", evt)
	default:
	}

	// 广播事件双方都应收到
	broker.Publish(Event{Type: "broadcast", Payload: "hi"})
	for name, ch := range map[string]<-chan Event{"acct_a": chA, "acct_b": chB} {
		select {
		case evt := <-ch:
			if evt.Type != "broadcast" {
				t.Fatalf("%s 收到错误广播类型: %s", name, evt.Type)
			}
		case <-time.After(100 * time.Millisecond):
			t.Fatalf("%s 未收到广播事件", name)
		}
	}

	// 重复退订必须幂等安全
	unsubA()
	unsubA()
	unsubB()
	if broker.ClientCount() != 0 {
		t.Fatalf("退订后订阅者应归零: %d", broker.ClientCount())
	}

	// ServeHTTP 断线后自动释放订阅者
	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest(http.MethodGet, "/api/events", nil).WithContext(ctx)
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		broker.ServeHTTP(rec, req, "acct_http")
	}()
	time.Sleep(35 * time.Millisecond)
	broker.Publish(Event{Type: "ping", AccountID: "acct_http", Payload: "ok"})
	time.Sleep(15 * time.Millisecond)
	cancel()
	<-done

	body := rec.Body.String()
	if !strings.Contains(body, ": connected") || !strings.Contains(body, "event: ping") {
		t.Fatalf("SSE 输出不符合预期: %s", body)
	}
	if broker.ClientCount() != 0 {
		t.Fatalf("HTTP 断线后存在订阅者泄漏: %d", broker.ClientCount())
	}
}

func TestHubConcurrentRecordFlushCloseNoPanic(t *testing.T) {
	for round := 0; round < 5; round++ {
		dir := t.TempDir()
		hub, err := NewHub(Config{LogDir: dir})
		if err != nil {
			t.Fatalf("round %d 创建 Hub 失败: %v", round, err)
		}

		var wg sync.WaitGroup
		start := make(chan struct{})
		for g := 0; g < 12; g++ {
			wg.Add(1)
			go func(id int) {
				defer wg.Done()
				<-start
				for i := 0; i < 80; i++ {
					hub.Record(Entry{
						Level:    "info",
						Category: "system",
						Source:   "stress",
						Action:   "并发写盘测试",
						Message:  "并发记录不会在关闭时 panic",
					})
					if i%20 == 0 {
						_ = hub.Flush()
					}
				}
			}(g)
		}

		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			time.Sleep(2 * time.Millisecond)
			_ = hub.Close()
			_ = hub.Close()
		}()

		close(start)
		wg.Wait()
		_ = hub.Close()
	}

	// 验证写盘通道满时非阻塞丢弃且计数递增，绝不卡死业务协程
	hub := &Hub{
		logDir:       t.TempDir(),
		nowFn:        time.Now,
		operations:   make([]Entry, 0, maxMemoryOperations),
		errorsBuf:    make([]Entry, 0, maxMemoryErrors),
		todayDateKey: FormatBeijingDateKey(time.Now()),
		writeCh:      make(chan writeTask, 2),
	}
	for i := 0; i < 10; i++ {
		hub.Record(Entry{Level: "info", Category: "system", Action: "饱和非阻塞测试", Message: "msg"})
	}
	if got := hub.DroppedWrites(); got != 8 {
		t.Fatalf("写盘队列饱和时预期非阻塞丢弃 8 条，实际 %d", got)
	}
	if err := hub.Flush(); err == nil {
		t.Fatal("写盘队列已满时非阻塞 Flush 应返回错误而非永久阻塞")
	}
}

func TestHubSSEAndOnRecordHook(t *testing.T) {
	hub, err := NewHub(Config{})
	if err != nil {
		t.Fatalf("创建内存 Hub 失败: %v", err)
	}
	defer hub.Close()

	broker := NewSSEBroker(WithSSEBufferSize(8))
	defer broker.Close()
	hub.SetSSEBroker(broker)

	var hookCalls atomic.Int32
	hub.SetOnRecord(func(e Entry) {
		if strings.Contains(e.Message, "super_secret_token") {
			t.Errorf("OnRecord 收到未脱敏日志: %s", e.Message)
		}
		hookCalls.Add(1)
	})

	chA, unsubA := broker.Subscribe("acct_a")
	defer unsubA()
	chB, unsubB := broker.Subscribe("acct_b")
	defer unsubB()

	// 1. 账号专属日志只推送给对应账号的 SSE 订阅者
	hub.Record(Entry{
		Level:     "error",
		Category:  "drive",
		AccountID: "acct_a",
		Action:    "拉取目录失败",
		Message:   "token=super_secret_token 鉴权失败",
	})

	select {
	case evt := <-chA:
		if evt.Type != "log" || evt.AccountID != "acct_a" {
			t.Fatalf("acct_a 收到异常 SSE 事件: %+v", evt)
		}
		entry, ok := evt.Payload.(Entry)
		if !ok || strings.Contains(entry.Message, "super_secret_token") {
			t.Fatalf("SSE 日志负载未正确脱敏或类型不符: %#v", evt.Payload)
		}
	case <-time.After(200 * time.Millisecond):
		t.Fatal("acct_a 未收到实时 SSE log 事件")
	}
	select {
	case evt := <-chB:
		t.Fatalf("acct_b 不应收到 acct_a 的专属日志事件: %+v", evt)
	default:
	}

	// 2. 全局系统日志广播给所有在线订阅者
	hub.Record(Entry{
		Level:    "info",
		Category: "system",
		Action:   "服务启动",
		Message:  "全局广播日志",
	})
	for name, ch := range map[string]<-chan Event{"acct_a": chA, "acct_b": chB} {
		select {
		case evt := <-ch:
			if evt.Type != "log" {
				t.Fatalf("%s 收到错误事件类型: %s", name, evt.Type)
			}
		case <-time.After(200 * time.Millisecond):
			t.Fatalf("%s 未收到全局 SSE log 广播", name)
		}
	}

	if got := hookCalls.Load(); got != 2 {
		t.Fatalf("OnRecord 预期触发 2 次，实际 %d 次", got)
	}
}
