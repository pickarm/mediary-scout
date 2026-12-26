package engine

import (
	"sync"
	"time"
)

const (
	fnvOffset64 uint64 = 14695981039346656037
	fnvPrime64  uint64 = 1099511628211

	// fpShardCount 必须为 2 的幂，用于位运算无取模分片。
	fpShardCount = 64
	fpShardMask  = fpShardCount - 1
)

// Fingerprint64 使用 FNV-1a 64 位算法对多个字符串片段计算零分配哈希。
// 片段间插入 0xff 分隔符，避免 ("ab","c") 与 ("a","bc") 产生边界碰撞。
func Fingerprint64(parts ...string) uint64 {
	h := fnvOffset64
	for idx, p := range parts {
		if idx > 0 {
			h ^= 0xff
			h *= fnvPrime64
		}
		for i := 0; i < len(p); i++ {
			h ^= uint64(p[i])
			h *= fnvPrime64
		}
	}
	return h
}

func hashKey64(s string) uint64 {
	h := fnvOffset64
	for i := 0; i < len(s); i++ {
		h ^= uint64(s[i])
		h *= fnvPrime64
	}
	return h
}

type fpNode struct {
	key       string
	hash      uint64
	expiresAt int64 // UnixNano；0 表示永不过期
	prev      *fpNode
	next      *fpNode
}

type fpShard struct {
	mu      sync.Mutex
	maxCap  int
	entries map[string]*fpNode
	head    *fpNode // 最近使用（MRU）
	tail    *fpNode // 最久未使用（LRU）
}

func (s *fpShard) removeNode(n *fpNode) {
	if n.prev != nil {
		n.prev.next = n.next
	} else {
		s.head = n.next
	}
	if n.next != nil {
		n.next.prev = n.prev
	} else {
		s.tail = n.prev
	}
	n.prev = nil
	n.next = nil
}

func (s *fpShard) pushFront(n *fpNode) {
	n.prev = nil
	n.next = s.head
	if s.head != nil {
		s.head.prev = n
	} else {
		s.tail = n
	}
	s.head = n
}

func (s *fpShard) moveToFront(n *fpNode) {
	if s.head == n {
		return
	}
	s.removeNode(n)
	s.pushFront(n)
}

func (s *fpShard) evictTail() {
	if s.tail == nil {
		return
	}
	victim := s.tail
	s.removeNode(victim)
	delete(s.entries, victim.key)
}

// FingerprintCache 是分片并发安全的 O(1) 环境特征哈希短路缓存。
// 支持 TTL 过期与严格 O(1) LRU 容量淘汰。
type FingerprintCache struct {
	shards     [fpShardCount]fpShard
	defaultTTL time.Duration
	nowFn      func() time.Time
}

// NewFingerprintCache 创建分片哈希短路缓存。
// maxEntries <= 0 时默认 65536 条；defaultTTL <= 0 时默认不过期。
func NewFingerprintCache(maxEntries int, defaultTTL time.Duration) *FingerprintCache {
	if maxEntries <= 0 {
		maxEntries = 65536
	}
	perShard := (maxEntries + fpShardCount - 1) / fpShardCount
	if perShard < 1 {
		perShard = 1
	}
	c := &FingerprintCache{
		defaultTTL: defaultTTL,
		nowFn:      time.Now,
	}
	for i := range c.shards {
		c.shards[i].maxCap = perShard
		c.shards[i].entries = make(map[string]*fpNode)
	}
	return c
}

func (c *FingerprintCache) shardFor(key string) *fpShard {
	return &c.shards[hashKey64(key)&fpShardMask]
}

// Seen 检查 key 当前是否仍有效且其哈希值等于 hash。
// 命中时会将其提升至 LRU 头部；发现已过期则立即惰性清理。
func (c *FingerprintCache) Seen(key string, hash uint64) bool {
	s := c.shardFor(key)
	nowNano := c.nowFn().UnixNano()

	s.mu.Lock()
	node, ok := s.entries[key]
	if !ok {
		s.mu.Unlock()
		return false
	}
	if node.expiresAt > 0 && nowNano >= node.expiresAt {
		s.removeNode(node)
		delete(s.entries, key)
		s.mu.Unlock()
		return false
	}
	if node.hash != hash {
		s.moveToFront(node)
		s.mu.Unlock()
		return false
	}
	s.moveToFront(node)
	s.mu.Unlock()
	return true
}

// Put 写入或更新指定 key 的指纹哈希与有效期。
// ttl <= 0 时回退使用构造时的 defaultTTL。
func (c *FingerprintCache) Put(key string, hash uint64, ttl time.Duration) {
	if ttl <= 0 {
		ttl = c.defaultTTL
	}
	var exp int64
	if ttl > 0 {
		exp = c.nowFn().Add(ttl).UnixNano()
	}

	s := c.shardFor(key)
	s.mu.Lock()
	if node, ok := s.entries[key]; ok {
		node.hash = hash
		node.expiresAt = exp
		s.moveToFront(node)
		s.mu.Unlock()
		return
	}
	for len(s.entries) >= s.maxCap {
		s.evictTail()
	}
	node := &fpNode{
		key:       key,
		hash:      hash,
		expiresAt: exp,
	}
	s.entries[key] = node
	s.pushFront(node)
	s.mu.Unlock()
}

// Invalidate 立即删除指定 key 的缓存记录。
func (c *FingerprintCache) Invalidate(key string) {
	s := c.shardFor(key)
	s.mu.Lock()
	if node, ok := s.entries[key]; ok {
		s.removeNode(node)
		delete(s.entries, key)
	}
	s.mu.Unlock()
}

// Clear 清空全部缓存分片。
func (c *FingerprintCache) Clear() {
	for i := range c.shards {
		s := &c.shards[i]
		s.mu.Lock()
		clear(s.entries)
		s.head = nil
		s.tail = nil
		s.mu.Unlock()
	}
}

// Len 返回当前缓存中的条目总数（含尚未惰性清理的过期项）。
func (c *FingerprintCache) Len() int {
	total := 0
	for i := range c.shards {
		s := &c.shards[i]
		s.mu.Lock()
		total += len(s.entries)
		s.mu.Unlock()
	}
	return total
}
