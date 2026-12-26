package syslog

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

const (
	defaultSSEBufferSize = 64
	defaultSSEHeartbeat  = 15 * time.Second
)

// Event 全站单条复用 SSE 总线投递的事件对象。
type Event struct {
	ID        string `json:"id,omitempty"`
	Type      string `json:"type"`
	AccountID string `json:"accountId,omitempty"` // 为空表示全站广播，非空仅推给对应账号订阅者
	Payload   any    `json:"payload,omitempty"`
	Timestamp string `json:"timestamp"`
}

type sseSubscriber struct {
	accountID string
	ch        chan Event
	closed    atomic.Bool
}

// SSEOption SSE 总线可选配置。
type SSEOption func(*SSEBroker)

// WithSSEBufferSize 设置单订阅者事件缓冲容量。
func WithSSEBufferSize(n int) SSEOption {
	return func(b *SSEBroker) {
		if n > 0 {
			b.bufferSize = n
		}
	}
}

// WithSSEHeartbeat 设置 SSE 心跳保活周期。
func WithSSEHeartbeat(d time.Duration) SSEOption {
	return func(b *SSEBroker) {
		if d > 0 {
			b.heartbeat = d
		}
	}
}

// SSEBroker 全站单条复用 SSE 事件总线（按账号隔离、非阻塞投递、断线零泄漏）。
type SSEBroker struct {
	mu         sync.RWMutex
	subs       map[*sseSubscriber]struct{}
	closed     bool
	bufferSize int
	heartbeat  time.Duration
	dropped    atomic.Uint64
	seq        atomic.Uint64
}

// NewSSEBroker 创建 SSE 事件总线实例。
func NewSSEBroker(opts ...SSEOption) *SSEBroker {
	b := &SSEBroker{
		subs:       make(map[*sseSubscriber]struct{}),
		bufferSize: defaultSSEBufferSize,
		heartbeat:  defaultSSEHeartbeat,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(b)
		}
	}
	return b
}

// Subscribe 订阅事件流，返回只读通道与幂等的退订释放函数。
func (b *SSEBroker) Subscribe(accountID string) (<-chan Event, func()) {
	sub := &sseSubscriber{
		accountID: accountID,
		ch:        make(chan Event, b.bufferSize),
	}

	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		sub.closed.Store(true)
		close(sub.ch)
		return sub.ch, func() {}
	}
	b.subs[sub] = struct{}{}
	b.mu.Unlock()

	var once sync.Once
	unsub := func() {
		once.Do(func() {
			b.mu.Lock()
			if _, ok := b.subs[sub]; ok {
				delete(b.subs, sub)
				sub.closed.Store(true)
				close(sub.ch)
			}
			b.mu.Unlock()
		})
	}
	return sub.ch, unsub
}

// Publish 非阻塞发布事件：全局事件扇出给所有在线客户端，带 AccountID 的事件仅发给对应账号。
func (b *SSEBroker) Publish(event Event) {
	if event.Type == "" {
		event.Type = "message"
	}
	if event.Timestamp == "" {
		event.Timestamp = time.Now().UTC().Format(time.RFC3339Nano)
	}
	if event.ID == "" {
		event.ID = fmt.Sprintf("%d", b.seq.Add(1))
	}

	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.closed {
		return
	}
	for sub := range b.subs {
		if event.AccountID != "" && sub.accountID != "" && sub.accountID != event.AccountID {
			continue
		}
		if event.AccountID != "" && sub.accountID == "" {
			continue
		}
		if sub.closed.Load() {
			continue
		}
		select {
		case sub.ch <- event:
		default:
			b.dropped.Add(1)
		}
	}
}

// ServeHTTP 输出标准 Server-Sent Events 流，含首包确认、定时心跳与断线自动清理。
func (b *SSEBroker) ServeHTTP(w http.ResponseWriter, r *http.Request, accountID string) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "当前响应器不支持流式 SSE 输出", http.StatusInternalServerError)
		return
	}

	hdr := w.Header()
	hdr.Set("Content-Type", "text/event-stream; charset=utf-8")
	hdr.Set("Cache-Control", "no-cache, no-transform")
	hdr.Set("Connection", "keep-alive")
	hdr.Set("X-Accel-Buffering", "no")

	ch, unsub := b.Subscribe(accountID)
	defer unsub()

	if _, err := fmt.Fprint(w, ": connected\n\n"); err != nil {
		return
	}
	flusher.Flush()

	ticker := time.NewTicker(b.heartbeat)
	defer ticker.Stop()

	ctx := r.Context()
	for {
		select {
		case <-ctx.Done():
			return
		case evt, open := <-ch:
			if !open {
				return
			}
			payload, err := json.Marshal(evt)
			if err != nil {
				continue
			}
			if evt.ID != "" {
				if _, err := fmt.Fprintf(w, "id: %s\n", evt.ID); err != nil {
					return
				}
			}
			if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", evt.Type, payload); err != nil {
				return
			}
			flusher.Flush()
		case <-ticker.C:
			if _, err := fmt.Fprint(w, ": keepalive\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

// ClientCount 返回当前在线 SSE 订阅者数量。
func (b *SSEBroker) ClientCount() int {
	b.mu.RLock()
	n := len(b.subs)
	b.mu.RUnlock()
	return n
}

// DroppedCount 返回因慢订阅者缓冲满而丢弃的事件总数。
func (b *SSEBroker) DroppedCount() uint64 {
	return b.dropped.Load()
}

// Close 关闭总线并断开所有活跃订阅者。
func (b *SSEBroker) Close() {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	b.closed = true
	for sub := range b.subs {
		delete(b.subs, sub)
		sub.closed.Store(true)
		close(sub.ch)
	}
	b.mu.Unlock()
}
