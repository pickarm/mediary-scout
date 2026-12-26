package assistant

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	defaultLLMTimeout = 60 * time.Second
	maxSSELineBytes   = 1024 * 1024
	maxErrorBodyBytes = 4096
)

// DefaultFreeModelPool 免费默认模型池，按优先级排列。
var DefaultFreeModelPool = []string{
	"deepseek-chat",
	"qwen2.5-72b-instruct:free",
	"meta-llama/llama-3.3-70b-instruct:free",
	"gemini-2.0-flash-exp:free",
}

// ErrRehearsalBlocked 演练模式下拦截外部 LLM 调用时返回的哨兵错误。
var ErrRehearsalBlocked = errors.New("演练模式已启用，已拦截外部大模型网络请求")

// LLMConfig 配置 OpenAI-Compatible 流式客户端。
type LLMConfig struct {
	BaseURL       string
	ModelID       string
	APIKey        string
	ModelPool     []string
	Timeout       time.Duration
	RehearsalMode bool
	HTTPClient    *http.Client
}

// ChatMessage OpenAI-Compatible 消息结构。
type ChatMessage struct {
	Role       string     `json:"role"`
	Content    string     `json:"content,omitempty"`
	Name       string     `json:"name,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
	ToolCalls  []ToolCall `json:"tool_calls,omitempty"`
}

// ToolDef OpenAI Function Calling 工具定义。
type ToolDef struct {
	Type     string       `json:"type"`
	Function ToolFunction `json:"function"`
}

// ToolFunction 工具函数签名定义。
type ToolFunction struct {
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	Parameters  map[string]any `json:"parameters,omitempty"`
}

// ToolCall 大模型发起的工具调用请求。
type ToolCall struct {
	ID       string       `json:"id"`
	Type     string       `json:"type"`
	Function ToolCallFunc `json:"function"`
}

// ToolCallFunc 工具调用函数名与 JSON 字符串参数。
type ToolCallFunc struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// LLMResponse 聚合后的单轮大模型流式响应。
type LLMResponse struct {
	Content              string     `json:"content"`
	ToolCalls            []ToolCall `json:"toolCalls,omitempty"`
	FinishReason         string     `json:"finishReason,omitempty"`
	Model                string     `json:"model,omitempty"`
	RehearsalIntercepted bool       `json:"rehearsalIntercepted,omitempty"`
}

// LLMClient 纯标准库实现的 OpenAI-Compatible 流式 SSE + Function Calling 客户端。
type LLMClient struct {
	cfg LLMConfig
}

// NewLLMClient 创建 LLM 客户端并补齐默认超时与模型池。
func NewLLMClient(cfg LLMConfig) *LLMClient {
	cfg.BaseURL = strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	cfg.ModelID = strings.TrimSpace(cfg.ModelID)
	cfg.APIKey = strings.TrimSpace(cfg.APIKey)
	if len(cfg.ModelPool) == 0 {
		cfg.ModelPool = append([]string(nil), DefaultFreeModelPool...)
	}
	if cfg.ModelID == "" && len(cfg.ModelPool) > 0 {
		cfg.ModelID = cfg.ModelPool[0]
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = defaultLLMTimeout
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: cfg.Timeout}
	}
	return &LLMClient{cfg: cfg}
}

// SetRehearsalMode 动态更新演练模式拦截开关。
func (c *LLMClient) SetRehearsalMode(enabled bool) {
	c.cfg.RehearsalMode = enabled
}

// RehearsalMode 返回当前是否处于演练拦截模式。
func (c *LLMClient) RehearsalMode() bool {
	return c.cfg.RehearsalMode
}

// EffectiveModel 返回当前生效的模型标识。
func (c *LLMClient) EffectiveModel() string {
	return c.cfg.ModelID
}

type chatCompletionReq struct {
	Model    string        `json:"model"`
	Messages []ChatMessage `json:"messages"`
	Tools    []ToolDef     `json:"tools,omitempty"`
	Stream   bool          `json:"stream"`
}

type sseChunk struct {
	Model   string `json:"model"`
	Choices []struct {
		FinishReason string `json:"finish_reason"`
		Delta        struct {
			Content   string `json:"content"`
			ToolCalls []struct {
				Index    int    `json:"index"`
				ID       string `json:"id"`
				Type     string `json:"type"`
				Function struct {
					Name      string `json:"name"`
					Arguments string `json:"arguments"`
				} `json:"function"`
			} `json:"tool_calls"`
		} `json:"delta"`
	} `json:"choices"`
	Error *struct {
		Message string `json:"message"`
		Type    string `json:"type"`
	} `json:"error,omitempty"`
}

// ChatStream 发起 OpenAI-Compatible 流式 SSE 对话请求并聚合工具调用。
// 当 RehearsalMode=true 时强制拦截所有外部 HTTP 请求并返回中文说明。
func (c *LLMClient) ChatStream(ctx context.Context, messages []ChatMessage, tools []ToolDef, onDelta func(string)) (LLMResponse, error) {
	if c.cfg.RehearsalMode {
		msg := "演练模式已启用，已拦截外部大模型网络请求；当前仅执行本地只读/模拟逻辑。"
		if onDelta != nil {
			onDelta(msg)
		}
		return LLMResponse{
			Content:              msg,
			FinishReason:         "rehearsal_blocked",
			Model:                c.cfg.ModelID,
			RehearsalIntercepted: true,
		}, ErrRehearsalBlocked
	}
	if c.cfg.BaseURL == "" {
		return LLMResponse{}, errors.New("未配置大模型接口地址 BaseURL")
	}

	reqCtx, cancel := context.WithTimeout(ctx, c.cfg.Timeout)
	defer cancel()

	endpoint := c.cfg.BaseURL + "/chat/completions"
	payload, err := json.Marshal(chatCompletionReq{
		Model:    c.cfg.ModelID,
		Messages: messages,
		Tools:    tools,
		Stream:   true,
	})
	if err != nil {
		return LLMResponse{}, fmt.Errorf("序列化大模型请求失败: %w", err)
	}

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return LLMResponse{}, fmt.Errorf("创建大模型请求失败: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	if c.cfg.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.cfg.APIKey)
	}

	resp, err := c.cfg.HTTPClient.Do(req)
	if err != nil {
		return LLMResponse{}, fmt.Errorf("请求大模型接口失败: %s", RedactSecrets(err.Error(), c.cfg.APIKey))
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBodyBytes))
		safe := RedactSecrets(strings.TrimSpace(string(raw)), c.cfg.APIKey)
		if safe == "" {
			safe = resp.Status
		}
		return LLMResponse{}, fmt.Errorf("大模型接口返回异常状态 %d: %s", resp.StatusCode, safe)
	}

	return parseSSEStream(resp.Body, c.cfg.ModelID, c.cfg.APIKey, onDelta)
}

func parseSSEStream(r io.Reader, fallbackModel, apiKey string, onDelta func(string)) (LLMResponse, error) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), maxSSELineBytes)

	var contentBuf strings.Builder
	callsByIdx := make(map[int]*ToolCall)
	res := LLMResponse{Model: fallbackModel}

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, ":") {
			continue
		}
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			break
		}

		var chunk sseChunk
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			return res, fmt.Errorf("解析大模型 SSE 数据块失败: %s", RedactSecrets(err.Error(), apiKey))
		}
		if chunk.Error != nil && chunk.Error.Message != "" {
			return res, fmt.Errorf("大模型流式响应错误: %s", RedactSecrets(chunk.Error.Message, apiKey))
		}
		if chunk.Model != "" {
			res.Model = chunk.Model
		}
		for _, ch := range chunk.Choices {
			if ch.FinishReason != "" {
				res.FinishReason = ch.FinishReason
			}
			if ch.Delta.Content != "" {
				contentBuf.WriteString(ch.Delta.Content)
				if onDelta != nil {
					onDelta(ch.Delta.Content)
				}
			}
			for _, tc := range ch.Delta.ToolCalls {
				cur, ok := callsByIdx[tc.Index]
				if !ok {
					cur = &ToolCall{Type: "function"}
					callsByIdx[tc.Index] = cur
				}
				if tc.ID != "" {
					cur.ID = tc.ID
				}
				if tc.Type != "" {
					cur.Type = tc.Type
				}
				if tc.Function.Name != "" {
					cur.Function.Name += tc.Function.Name
				}
				if tc.Function.Arguments != "" {
					cur.Function.Arguments += tc.Function.Arguments
				}
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return res, fmt.Errorf("读取大模型 SSE 流失败: %s", RedactSecrets(err.Error(), apiKey))
	}

	res.Content = RedactSecrets(contentBuf.String(), apiKey)
	if len(callsByIdx) > 0 {
		idxs := make([]int, 0, len(callsByIdx))
		for i := range callsByIdx {
			idxs = append(idxs, i)
		}
		sort.Ints(idxs)
		res.ToolCalls = make([]ToolCall, 0, len(idxs))
		for _, i := range idxs {
			res.ToolCalls = append(res.ToolCalls, *callsByIdx[i])
		}
	}
	return res, nil
}

var (
	reBearerSecret = regexp.MustCompile(`(?i)(bearer\s+)[A-Za-z0-9._\-]{8,}`)
	reSKSecret     = regexp.MustCompile(`\bsk-[A-Za-z0-9_\-]{8,}\b`)
	reJSONSecret   = regexp.MustCompile(`(?i)("(?:api_?key|access_?token|token|secret|password)"\s*:\s*")[^"]+(")`)
)

// RedactSecrets 对响应体与错误信息中的密钥、Bearer 令牌和自定义敏感值进行脱敏。
func RedactSecrets(input string, extraSecrets ...string) string {
	out := input
	for _, s := range extraSecrets {
		s = strings.TrimSpace(s)
		if len(s) >= 4 {
			out = strings.ReplaceAll(out, s, "[已脱敏]")
		}
	}
	out = reBearerSecret.ReplaceAllString(out, "${1}[已脱敏]")
	out = reSKSecret.ReplaceAllString(out, "[已脱敏]")
	out = reJSONSecret.ReplaceAllString(out, "${1}[已脱敏]${2}")
	return out
}
