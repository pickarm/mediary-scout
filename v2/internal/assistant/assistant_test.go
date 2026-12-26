package assistant

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/pickarm/mediary-scout/v2/internal/engine"
	"github.com/pickarm/mediary-scout/v2/internal/registry"
)

func newTestService(t *testing.T, llm *LLMClient) (*Service, *registry.Hub, *engine.MemStore) {
	t.Helper()
	hub := registry.NewHub()
	store := engine.NewMemStore(engine.MemStoreOptions{})
	svc, err := NewService(hub, store, llm, ServiceHooks{})
	if err != nil {
		t.Fatalf("初始化助手服务失败: %v", err)
	}
	return svc, hub, store
}

func TestAll26ToolsRegistered(t *testing.T) {
	_, hub, _ := newTestService(t, NewLLMClient(LLMConfig{RehearsalMode: true}))

	wantNormal := []string{
		"search_media",
		"query_library",
		"acquire_media",
		"query_tasks",
		"cancel_task",
		"trigger_patrol",
		"query_library_org",
		"trigger_library_org",
		"sync_douban_wish",
		"import_direct_link",
		"manage_memory",
		"system_overview",
	}
	wantPower := []string{
		"verify_media_presence",
		"replace_media",
		"delete_media_files",
		"manage_strm_and_emby",
		"manage_library_files",
		"inspect_system_logs",
	}
	wantSetup := []string{
		"auditSystemSetup",
		"configureStrmRoot",
		"configureOpenList",
		"alignAndManageMappings",
		"configureStrmRules",
		"configureMediaServer",
		"configureCoreServices",
		"inspectSystemLogs",
	}

	assertGroup := func(channel string, want []string) {
		t.Helper()
		got := hub.ActionsByExpose(channel)
		if len(got) != len(want) {
			t.Fatalf("渠道 %s 工具数量不符: 期望 %d，实际 %d", channel, len(want), len(got))
		}
		gotSet := make(map[string]bool, len(got))
		for _, sp := range got {
			gotSet[sp.Name] = true
		}
		for _, name := range want {
			if !gotSet[name] {
				t.Errorf("渠道 %s 缺失工具: %s", channel, name)
			}
			if _, ok := hub.GetAction(name); !ok {
				t.Errorf("注册中心 GetAction 无法查到工具: %s", name)
			}
		}
	}

	assertGroup(ExposeNormal, wantNormal)
	assertGroup(ExposePower, wantPower)
	assertGroup(ExposeSetup, wantSetup)

	total := len(wantNormal) + len(wantPower) + len(wantSetup)
	if total != 26 {
		t.Fatalf("断言总数异常: %d", total)
	}
	if gotAll := len(hub.Snapshot().Actions); gotAll != 26 {
		t.Fatalf("注册中心总动作数不符: 期望 26，实际 %d", gotAll)
	}
}

func TestStreamingSSEAndMultiStepToolCalls(t *testing.T) {
	var round atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/chat/completions" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer sk-test-secret-1234567890" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		var req map[string]any
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)

		switch round.Add(1) {
		case 1:
			// 分片流式下发 tool_calls，验证多片段拼接
			chunks := []string{
				`{"model":"deepseek-chat","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_mem_1","type":"function","function":{"name":"manage_","arguments":"{\"op\":\"set\",\"key\":\"偏好画质\","}}]}}]}`,
				`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"memory","arguments":"\"value\":\"4K HDR\"}"}}]},"finish_reason":"tool_calls"}]}`,
			}
			for _, c := range chunks {
				fmt.Fprintf(w, "data: %s\n\n", c)
				flusher.Flush()
			}
			fmt.Fprint(w, "data: [DONE]\n\n")
			flusher.Flush()
		case 2:
			// 校验回传的 tool 消息内容
			msgs, _ := req["messages"].([]any)
			foundToolResult := false
			for _, m := range msgs {
				mm, _ := m.(map[string]any)
				if mm["role"] == "tool" && mm["tool_call_id"] == "call_mem_1" {
					foundToolResult = strings.Contains(fmt.Sprint(mm["content"]), "4K HDR")
				}
			}
			if !foundToolResult {
				t.Errorf("第二轮请求未携带预期工具结果")
			}
			fmt.Fprint(w, `data: {"model":"deepseek-chat","choices":[{"delta":{"content":"已为你记住"}}]}

`)
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"：偏好 4K HDR。"},"finish_reason":"stop"}]}

`)
			fmt.Fprint(w, "data: [DONE]\n\n")
			flusher.Flush()
		default:
			t.Errorf("超出预期请求轮数")
		}
	}))
	defer srv.Close()

	llm := NewLLMClient(LLMConfig{
		BaseURL: srv.URL,
		APIKey:  "sk-test-secret-1234567890",
	})
	svc, _, _ := newTestService(t, llm)

	var streamed strings.Builder
	res, err := svc.Chat(context.Background(), ChatRequest{
		AccountID:   "acct_1",
		IsOwner:     false,
		Channel:     "web",
		Mode:        ModeNormal,
		UserMessage: "记住我偏好 4K HDR 画质",
		OnDelta: func(delta string) {
			streamed.WriteString(delta)
		},
	})
	if err != nil {
		t.Fatalf("流式多步工具调用失败: %v", err)
	}
	if res.Steps != 2 {
		t.Fatalf("期望 2 步完成，实际 %d", res.Steps)
	}
	if len(res.ToolCallsExecuted) != 1 || res.ToolCallsExecuted[0].Name != "manage_memory" {
		t.Fatalf("工具执行记录不符: %+v", res.ToolCallsExecuted)
	}
	if res.Reply != "已为你记住：偏好 4K HDR。" || streamed.String() != res.Reply {
		t.Fatalf("最终流式文本不符: reply=%q streamed=%q", res.Reply, streamed.String())
	}
	mem, ok := svc.GetMemory("acct_1", "偏好画质")
	if !ok || mem.Value != "4K HDR" {
		t.Fatalf("长期记忆未正确写入: ok=%v mem=%+v", ok, mem)
	}
}

func TestRehearsalModeBlocksOutboundLLM(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		http.Error(w, "should not be called", http.StatusInternalServerError)
	}))
	defer srv.Close()

	llm := NewLLMClient(LLMConfig{
		BaseURL:       srv.URL,
		APIKey:        "sk-rehearsal-key-9999",
		RehearsalMode: true,
	})
	svc, _, _ := newTestService(t, llm)

	res, err := svc.Chat(context.Background(), ChatRequest{
		AccountID:   "acct_rehearsal",
		UserMessage: "帮我查一下媒体库",
	})
	if err != nil {
		t.Fatalf("演练拦截应优雅返回中文提示而非报错: %v", err)
	}
	if hits.Load() != 0 {
		t.Fatalf("演练模式未能拦截外呼，服务端收到 %d 次请求", hits.Load())
	}
	if !res.RehearsalIntercepted || !strings.Contains(res.Reply, "演练模式") {
		t.Fatalf("未返回预期演练拦截中文说明: %+v", res)
	}
}

func TestErrorResponseSecretRedaction(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"invalid api_key","api_key":"my-super-secret-value","detail":"Bearer abcdef1234567890 sk-live1234567890"}`))
	}))
	defer srv.Close()

	llm := NewLLMClient(LLMConfig{BaseURL: srv.URL, APIKey: "my-super-secret-value"})
	_, err := llm.ChatStream(context.Background(), []ChatMessage{{Role: "user", Content: "hi"}}, nil, nil)
	if err == nil {
		t.Fatalf("期望返回错误")
	}
	msg := err.Error()
	for _, secret := range []string{"my-super-secret-value", "abcdef1234567890", "sk-live1234567890"} {
		if strings.Contains(msg, secret) {
			t.Errorf("错误信息未脱敏密钥 %s: %s", secret, msg)
		}
	}
	if !strings.Contains(msg, "[已脱敏]") {
		t.Errorf("错误信息缺少脱敏标记: %s", msg)
	}
}

func TestMemoryCRUDAndSoftArchive(t *testing.T) {
	svc, _, store := newTestService(t, NewLLMClient(LLMConfig{RehearsalMode: true}))
	acct := "acct_mem"

	// 记忆 CRUD
	if _, err := svc.SetMemory(acct, "字幕偏好", "简中优先", "subtitle"); err != nil {
		t.Fatalf("写入记忆失败: %v", err)
	}
	if _, err := svc.SetMemory(acct, "默认网盘", "115", "drive"); err != nil {
		t.Fatalf("写入记忆失败: %v", err)
	}
	e, ok := svc.GetMemory(acct, "字幕偏好")
	if !ok || e.Value != "简中优先" {
		t.Fatalf("读取记忆失败: ok=%v e=%+v", ok, e)
	}
	if list := svc.ListMemories(acct, "subtitle"); len(list) != 1 {
		t.Fatalf("关键词检索记忆数量不符: %+v", list)
	}
	if !svc.DeleteMemory(acct, "字幕偏好") {
		t.Fatalf("删除记忆失败")
	}
	if _, ok := svc.GetMemory(acct, "字幕偏好"); ok {
		t.Fatalf("记忆应已被删除")
	}

	// 全渠道对话永久软归档
	m1 := svc.SaveMessage(acct, "web", "conv_1", "", "", "user", "帮我找流浪地球", nil)
	m2 := svc.SaveMessage(acct, "web", "conv_1", "", "", "assistant", "已找到流浪地球 4K", nil)
	m3 := svc.SaveMessage(acct, "telegram", "conv_2", "", "", "user", "查看巡检进度", nil)

	n, err := svc.ArchiveSession(acct, "web", "conv_1")
	if err != nil || n != 2 {
		t.Fatalf("软归档会话失败: n=%d err=%v", n, err)
	}
	// 验证消息未被物理删除且 Archived=true
	for _, id := range []string{m1.ID, m2.ID} {
		got, exists := store.GetMessage(id)
		if !exists || !got.Archived {
			t.Fatalf("消息 %s 应保留在 MemStore 且 Archived=true: exists=%v got=%+v", id, exists, got)
		}
	}
	if got, exists := store.GetMessage(m3.ID); !exists || got.Archived {
		t.Fatalf("未归档渠道消息不应受影响")
	}

	// 归档关键词与渠道检索
	if res := svc.ListArchive(acct, "web", "流浪地球", 10); len(res) != 2 {
		t.Fatalf("归档检索结果不符: %+v", res)
	}
	if res := svc.ListArchive(acct, "telegram", "", 10); len(res) != 0 {
		t.Fatalf("未归档渠道不应出现在归档检索中: %+v", res)
	}
}
