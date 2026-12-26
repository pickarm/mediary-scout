package engine

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// PreEncoded 保存预编码完成的热点响应快照，读取侧可零拷贝直写 HTTP。
type PreEncoded struct {
	ETag    string
	JSON    []byte
	Gzip    []byte
	BuiltAt time.Time
}

// gzipWriterPool 复用 gzip 压缩器，降低快照刷新时的内存分配压力。
var gzipWriterPool = sync.Pool{
	New: func() any {
		zw, err := gzip.NewWriterLevel(io.Discard, gzip.DefaultCompression)
		if err != nil {
			panic("engine: 初始化 gzip 压缩器失败: " + err.Error())
		}
		return zw
	},
}

// RCUSnapshot 是基于 atomic.Pointer 的无锁读-复制-更新（RCU）快照容器。
type RCUSnapshot struct {
	ptr atomic.Pointer[PreEncoded]
}

// NewRCUSnapshot 创建一个空的 RCU 快照容器。
func NewRCUSnapshot() *RCUSnapshot {
	return &RCUSnapshot{}
}

// Store 将任意可序列化对象编码为 JSON 和 Gzip 后原子发布。
func (s *RCUSnapshot) Store(etag string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	return s.storeRawOwned(etag, raw)
}

// StoreRaw 使用已编码的 JSON 字节构建 Gzip 副本并原子发布。
// 调用方后续修改 rawJSON 不会影响已发布的快照。
func (s *RCUSnapshot) StoreRaw(etag string, rawJSON []byte) error {
	owned := make([]byte, len(rawJSON))
	copy(owned, rawJSON)
	return s.storeRawOwned(etag, owned)
}

func (s *RCUSnapshot) storeRawOwned(etag string, ownedJSON []byte) error {
	gz, err := compressGzip(ownedJSON)
	if err != nil {
		return err
	}
	snap := &PreEncoded{
		ETag:    normalizeETag(etag),
		JSON:    ownedJSON,
		Gzip:    gz,
		BuiltAt: time.Now(),
	}
	s.ptr.Store(snap)
	return nil
}

// Load 无锁读取当前已发布的快照，若尚未构建则返回 nil。
func (s *RCUSnapshot) Load() *PreEncoded {
	return s.ptr.Load()
}

// Clear 清空当前快照引用。
func (s *RCUSnapshot) Clear() {
	s.ptr.Store(nil)
}

// WriteHTTP 将当前快照按协商结果零拷贝写入 HTTP 响应。
// 支持 If-None-Match 304 协商以及 Accept-Encoding: gzip 直写。
// 若快照为空则返回 false，交由调用方回源构建。
func (s *RCUSnapshot) WriteHTTP(w http.ResponseWriter, r *http.Request) bool {
	snap := s.ptr.Load()
	if snap == nil {
		return false
	}
	return snap.WriteHTTP(w, r)
}

// WriteHTTP 直接将当前 PreEncoded 写入 HTTP 响应，零 JSON 重编码、零压缩开销。
func (p *PreEncoded) WriteHTTP(w http.ResponseWriter, r *http.Request) bool {
	if p == nil {
		return false
	}
	h := w.Header()
	if p.ETag != "" {
		h.Set("ETag", p.ETag)
	}
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Add("Vary", "Accept-Encoding")

	if p.ETag != "" && r != nil && matchIfNoneMatch(r.Header.Get("If-None-Match"), p.ETag) {
		w.WriteHeader(http.StatusNotModified)
		return true
	}

	if r != nil && len(p.Gzip) > 0 && acceptsGzip(r.Header.Get("Accept-Encoding")) {
		h.Set("Content-Encoding", "gzip")
		h.Set("Content-Length", strconv.Itoa(len(p.Gzip)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(p.Gzip)
		return true
	}

	h.Set("Content-Length", strconv.Itoa(len(p.JSON)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(p.JSON)
	return true
}

func compressGzip(data []byte) ([]byte, error) {
	var buf bytes.Buffer
	// 预估 JSON 压缩率约 30%~40%，减少缓冲区扩容次数。
	if n := len(data) / 2; n > 64 {
		buf.Grow(n)
	}
	zw := gzipWriterPool.Get().(*gzip.Writer)
	zw.Reset(&buf)
	if _, err := zw.Write(data); err != nil {
		zw.Reset(io.Discard)
		gzipWriterPool.Put(zw)
		return nil, err
	}
	if err := zw.Close(); err != nil {
		zw.Reset(io.Discard)
		gzipWriterPool.Put(zw)
		return nil, err
	}
	zw.Reset(io.Discard)
	gzipWriterPool.Put(zw)
	return buf.Bytes(), nil
}

func normalizeETag(etag string) string {
	etag = strings.TrimSpace(etag)
	if etag == "" {
		return ""
	}
	if strings.HasPrefix(etag, "W/") {
		inner := strings.TrimSpace(etag[2:])
		if len(inner) >= 2 && inner[0] == '"' && inner[len(inner)-1] == '"' {
			return "W/" + inner
		}
		return `W/"` + inner + `"`
	}
	if len(etag) >= 2 && etag[0] == '"' && etag[len(etag)-1] == '"' {
		return etag
	}
	return `"` + etag + `"`
}

func stripWeakETag(tag string) string {
	tag = strings.TrimSpace(tag)
	if strings.HasPrefix(tag, "W/") {
		return strings.TrimSpace(tag[2:])
	}
	return tag
}

func matchIfNoneMatch(headerVal, currentETag string) bool {
	if headerVal == "" || currentETag == "" {
		return false
	}
	cur := stripWeakETag(currentETag)
	rest := headerVal
	for len(rest) > 0 {
		var token string
		if idx := strings.IndexByte(rest, ','); idx >= 0 {
			token = rest[:idx]
			rest = rest[idx+1:]
		} else {
			token = rest
			rest = ""
		}
		token = strings.TrimSpace(token)
		if token == "*" {
			return true
		}
		if stripWeakETag(token) == cur {
			return true
		}
	}
	return false
}

// acceptsGzip 解析 Accept-Encoding 头，尊重 q=0 显式拒绝规则。
func acceptsGzip(headerVal string) bool {
	if headerVal == "" {
		return false
	}
	rest := headerVal
	for len(rest) > 0 {
		var part string
		if idx := strings.IndexByte(rest, ','); idx >= 0 {
			part = rest[:idx]
			rest = rest[idx+1:]
		} else {
			part = rest
			rest = ""
		}
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		enc := part
		params := ""
		if semi := strings.IndexByte(part, ';'); semi >= 0 {
			enc = strings.TrimSpace(part[:semi])
			params = part[semi+1:]
		}
		if !strings.EqualFold(enc, "gzip") {
			continue
		}
		if params == "" {
			return true
		}
		qAccepted := true
		for p := params; len(p) > 0; {
			var kv string
			if idx := strings.IndexByte(p, ';'); idx >= 0 {
				kv = p[:idx]
				p = p[idx+1:]
			} else {
				kv = p
				p = ""
			}
			kv = strings.TrimSpace(kv)
			if len(kv) >= 2 && (kv[0] == 'q' || kv[0] == 'Q') && kv[1] == '=' {
				q, err := strconv.ParseFloat(strings.TrimSpace(kv[2:]), 64)
				if err == nil && q <= 0 {
					qAccepted = false
				}
			}
		}
		return qAccepted
	}
	return false
}

type rcuFlight struct {
	wg    sync.WaitGroup
	snap  *PreEncoded
	err   error
	stale atomic.Bool
}

// RCUStore 按 key 管理多组热点 RCU 快照，内置并发安全映射与 singleflight 防击穿机制。
// 当在途构建期间发生失效操作时，stale 标记会阻止旧构建结果回填缓存。
type RCUStore struct {
	mu        sync.RWMutex
	snapshots map[string]*RCUSnapshot
	flights   map[string]*rcuFlight
}

// NewRCUStore 创建一个多键热点快照管理器。
func NewRCUStore() *RCUStore {
	return &RCUStore{
		snapshots: make(map[string]*RCUSnapshot),
		flights:   make(map[string]*rcuFlight),
	}
}

// Get 无锁读取指定 key 的快照（仅拿极短读锁查映射）。
func (s *RCUStore) Get(key string) *PreEncoded {
	s.mu.RLock()
	holder := s.snapshots[key]
	s.mu.RUnlock()
	if holder == nil {
		return nil
	}
	return holder.Load()
}

// Store 编码并写入指定 key 的快照。
func (s *RCUStore) Store(key, etag string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	return s.storeRawOwned(key, etag, raw)
}

// StoreRaw 使用已编码的 JSON 字节写入指定 key 的快照。
func (s *RCUStore) StoreRaw(key, etag string, rawJSON []byte) error {
	owned := make([]byte, len(rawJSON))
	copy(owned, rawJSON)
	return s.storeRawOwned(key, etag, owned)
}

func (s *RCUStore) storeRawOwned(key, etag string, ownedJSON []byte) error {
	gz, err := compressGzip(ownedJSON)
	if err != nil {
		return err
	}
	snap := &PreEncoded{
		ETag:    normalizeETag(etag),
		JSON:    ownedJSON,
		Gzip:    gz,
		BuiltAt: time.Now(),
	}
	s.mu.Lock()
	holder := s.snapshots[key]
	if holder == nil {
		holder = NewRCUSnapshot()
		s.snapshots[key] = holder
	}
	holder.ptr.Store(snap)
	s.mu.Unlock()
	return nil
}

// GetOrBuild 读取已有快照；未命中时通过 singleflight 仅允许一个协程执行 builder。
func (s *RCUStore) GetOrBuild(key string, builder func() (etag string, payload any, err error)) (*PreEncoded, error) {
	return s.GetOrBuildRaw(key, func() (string, []byte, error) {
		etag, payload, err := builder()
		if err != nil {
			return "", nil, err
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			return "", nil, err
		}
		return etag, raw, nil
	})
}

// GetOrBuildRaw 读取已有快照；未命中时通过 singleflight 执行返回原始 JSON 的 builder。
func (s *RCUStore) GetOrBuildRaw(key string, builder func() (etag string, rawJSON []byte, err error)) (*PreEncoded, error) {
	s.mu.RLock()
	if holder := s.snapshots[key]; holder != nil {
		if snap := holder.Load(); snap != nil {
			s.mu.RUnlock()
			return snap, nil
		}
	}
	s.mu.RUnlock()

	s.mu.Lock()
	if holder := s.snapshots[key]; holder != nil {
		if snap := holder.Load(); snap != nil {
			s.mu.Unlock()
			return snap, nil
		}
	}
	if fl, ok := s.flights[key]; ok {
		s.mu.Unlock()
		fl.wg.Wait()
		return fl.snap, fl.err
	}
	fl := &rcuFlight{}
	fl.wg.Add(1)
	s.flights[key] = fl
	s.mu.Unlock()

	etag, raw, err := builder()
	var snap *PreEncoded
	if err == nil {
		owned := make([]byte, len(raw))
		copy(owned, raw)
		var gz []byte
		gz, err = compressGzip(owned)
		if err == nil {
			snap = &PreEncoded{
				ETag:    normalizeETag(etag),
				JSON:    owned,
				Gzip:    gz,
				BuiltAt: time.Now(),
			}
		}
	}

	s.mu.Lock()
	if s.flights[key] == fl {
		delete(s.flights, key)
	}
	if err == nil && snap != nil && !fl.stale.Load() {
		holder := s.snapshots[key]
		if holder == nil {
			holder = NewRCUSnapshot()
			s.snapshots[key] = holder
		}
		holder.ptr.Store(snap)
	}
	s.mu.Unlock()

	fl.snap = snap
	fl.err = err
	fl.wg.Done()
	return snap, err
}

// Invalidate 失效指定 key 的快照，并标记在途构建为过期状态。
func (s *RCUStore) Invalidate(key string) {
	s.mu.Lock()
	if holder := s.snapshots[key]; holder != nil {
		holder.Clear()
		delete(s.snapshots, key)
	}
	if fl := s.flights[key]; fl != nil {
		fl.stale.Store(true)
		delete(s.flights, key)
	}
	s.mu.Unlock()
}

// InvalidatePrefix 失效所有具有指定前缀的快照与在途构建。
func (s *RCUStore) InvalidatePrefix(prefix string) {
	s.mu.Lock()
	for k, holder := range s.snapshots {
		if strings.HasPrefix(k, prefix) {
			holder.Clear()
			delete(s.snapshots, k)
		}
	}
	for k, fl := range s.flights {
		if strings.HasPrefix(k, prefix) {
			fl.stale.Store(true)
			delete(s.flights, k)
		}
	}
	s.mu.Unlock()
}

// Clear 清空全部快照并作废所有在途构建。
func (s *RCUStore) Clear() {
	s.mu.Lock()
	for k, holder := range s.snapshots {
		holder.Clear()
		delete(s.snapshots, k)
	}
	for k, fl := range s.flights {
		fl.stale.Store(true)
		delete(s.flights, k)
	}
	s.mu.Unlock()
}

// Len 返回当前缓存中的快照条目数。
func (s *RCUStore) Len() int {
	s.mu.RLock()
	n := len(s.snapshots)
	s.mu.RUnlock()
	return n
}
