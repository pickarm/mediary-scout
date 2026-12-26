package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Account 对应 xunying_v2.accounts 实体。
type Account struct {
	ID           string          `json:"id"`
	Username     string          `json:"username"`
	PasswordHash string          `json:"-"`
	GroupID      string          `json:"groupId,omitempty"`
	IsOwner      bool            `json:"isOwner"`
	Settings     json.RawMessage `json:"settings,omitempty"`
	Extra        json.RawMessage `json:"extra,omitempty"`
	CreatedAt    time.Time       `json:"createdAt"`
	UpdatedAt    time.Time       `json:"updatedAt"`
}

// Drive 对应 xunying_v2.drives 实体。
type Drive struct {
	ID             string          `json:"id"`
	AccountID      string          `json:"accountId"`
	Provider       string          `json:"provider"`
	ProviderUID    string          `json:"providerUid"`
	Label          string          `json:"label,omitempty"`
	CredentialsEnc string          `json:"-"`
	RootCID        string          `json:"rootCid,omitempty"`
	CategoryCIDs   json.RawMessage `json:"categoryCids,omitempty"`
	Status         string          `json:"status"`
	FrozenReason   string          `json:"frozenReason,omitempty"`
	FrozenAt       *time.Time      `json:"frozenAt,omitempty"`
	SpaceTotal     *int64          `json:"spaceTotal,omitempty"`
	SpaceUsed      *int64          `json:"spaceUsed,omitempty"`
	SpaceProbedAt  *time.Time      `json:"spaceProbedAt,omitempty"`
	LifeCursor     json.RawMessage `json:"lifeCursor,omitempty"`
	Extra          json.RawMessage `json:"extra,omitempty"`
	SortOrder      int             `json:"sortOrder"`
	CreatedAt      time.Time       `json:"createdAt"`
	UpdatedAt      time.Time       `json:"updatedAt"`
}

// Work 对应 xunying_v2.works 实体（含分季、分集、跨盘副本与来源）。
type Work struct {
	ID            string          `json:"id"`
	AccountID     string          `json:"accountId"`
	DriveID       string          `json:"driveId"`
	MediaType     string          `json:"mediaType"`
	TMDBID        int             `json:"tmdbId"`
	Title         string          `json:"title"`
	OriginalTitle string          `json:"originalTitle,omitempty"`
	Year          int             `json:"year,omitempty"`
	PosterPath    string          `json:"posterPath,omitempty"`
	ReleaseDate   string          `json:"releaseDate,omitempty"`
	AutoAcquire   *bool           `json:"autoAcquire,omitempty"`
	Status        string          `json:"status"`
	Seasons       json.RawMessage `json:"seasons,omitempty"`
	Episodes      json.RawMessage `json:"episodes,omitempty"`
	Copies        json.RawMessage `json:"copies,omitempty"`
	Sources       json.RawMessage `json:"sources,omitempty"`
	Extra         json.RawMessage `json:"extra,omitempty"`
	CreatedAt     time.Time       `json:"createdAt"`
	UpdatedAt     time.Time       `json:"updatedAt"`
}

// FileNode 对应 xunying_v2.files 五合一实体（扫描 + 整理 + STRM + 刮削 + 绑定）。
type FileNode struct {
	ID             string          `json:"id"`
	AccountID      string          `json:"accountId"`
	DriveID        string          `json:"driveId"`
	FileID         string          `json:"fileId"`
	ParentID       string          `json:"parentId,omitempty"`
	Path           string          `json:"path"`
	Name           string          `json:"name"`
	IsDir          bool            `json:"isDir"`
	SizeBytes      int64           `json:"sizeBytes"`
	ModifiedAt     *time.Time      `json:"modifiedAt,omitempty"`
	WorkID         string          `json:"workId,omitempty"`
	TMDBID         *int            `json:"tmdbId,omitempty"`
	MediaType      string          `json:"mediaType,omitempty"`
	SeasonNumber   *int            `json:"seasonNumber,omitempty"`
	EpisodeCodes   []string        `json:"episodeCodes,omitempty"`
	Quality        string          `json:"quality,omitempty"`
	OrganizedState json.RawMessage `json:"organizedState,omitempty"`
	StrmState      json.RawMessage `json:"strmState,omitempty"`
	ScrapeState    json.RawMessage `json:"scrapeState,omitempty"`
	ContentHash    string          `json:"contentHash,omitempty"`
	Extra          json.RawMessage `json:"extra,omitempty"`
	UpdatedAt      time.Time       `json:"updatedAt"`
}

// Job 对应 xunying_v2.jobs 统一异步任务实体。
type Job struct {
	ID             string          `json:"id"`
	AccountID      string          `json:"accountId"`
	DriveID        string          `json:"driveId,omitempty"`
	WorkID         string          `json:"workId,omitempty"`
	Kind           string          `json:"kind"`
	Status         string          `json:"status"`
	Priority       int             `json:"priority"`
	Progress       json.RawMessage `json:"progress,omitempty"`
	Payload        json.RawMessage `json:"payload,omitempty"`
	Result         json.RawMessage `json:"result,omitempty"`
	Steps          json.RawMessage `json:"steps,omitempty"`
	Attempts       int             `json:"attempts"`
	NextAttemptAt  *time.Time      `json:"nextAttemptAt,omitempty"`
	LeaseID        string          `json:"leaseId,omitempty"`
	LeaseExpiresAt *time.Time      `json:"leaseExpiresAt,omitempty"`
	StartedAt      time.Time       `json:"startedAt"`
	FinishedAt     *time.Time      `json:"finishedAt,omitempty"`
	UpdatedAt      time.Time       `json:"updatedAt"`
}

// Event 对应 xunying_v2.events 统一事件账本实体。
type Event struct {
	ID        string          `json:"id"`
	AccountID string          `json:"accountId"`
	DriveID   string          `json:"driveId,omitempty"`
	WorkID    string          `json:"workId,omitempty"`
	JobID     string          `json:"jobId,omitempty"`
	Category  string          `json:"category"`
	Kind      string          `json:"kind"`
	Level     string          `json:"level"`
	Read      bool            `json:"read"`
	Title     string          `json:"title,omitempty"`
	Message   string          `json:"message,omitempty"`
	Payload   json.RawMessage `json:"payload,omitempty"`
	CreatedAt time.Time       `json:"createdAt"`
}

// Message 对应 xunying_v2.messages 统一消息实体。
type Message struct {
	ID             string          `json:"id"`
	AccountID      string          `json:"accountId"`
	Channel        string          `json:"channel"`
	ConversationID string          `json:"conversationId"`
	DriveID        string          `json:"driveId,omitempty"`
	WorkID         string          `json:"workId,omitempty"`
	Role           string          `json:"role"`
	Status         string          `json:"status"`
	Urgent         bool            `json:"urgent"`
	Archived       bool            `json:"archived"`
	Content        string          `json:"content"`
	Meta           json.RawMessage `json:"meta,omitempty"`
	CreatedAt      time.Time       `json:"createdAt"`
	UpdatedAt      time.Time       `json:"updatedAt"`
}

// KVKey 是通用 KV 条目的复合主键。
type KVKey struct {
	Namespace string `json:"ns"`
	AccountID string `json:"accountId"`
	Key       string `json:"k"`
}

// KVEntry 对应 xunying_v2.kv_cache 实体（支持原子 Version CAS）。
type KVEntry struct {
	Namespace string          `json:"ns"`
	AccountID string          `json:"accountId"`
	Key       string          `json:"k"`
	Val       json.RawMessage `json:"val,omitempty"`
	ExpiresAt *time.Time      `json:"expiresAt,omitempty"`
	Version   int64           `json:"version"`
	UpdatedAt time.Time       `json:"updatedAt"`
}

// WallQuery 定义海报墙内存筛选、搜索、排序与分页参数。
type WallQuery struct {
	AccountID string
	DriveID   string
	MediaType string
	Status    string
	Query     string
	SortBy    string // "updated_at"（默认）| "year" | "title" | "tmdb_id"
	SortDesc  bool
	Page      int
	PageSize  int
}

// WallResult 是海报墙分页查询结果。
type WallResult struct {
	Items    []*Work `json:"items"`
	Total    int     `json:"total"`
	Page     int     `json:"page"`
	PageSize int     `json:"pageSize"`
	ETag     string  `json:"etag,omitempty"`
	FromRCU  bool    `json:"-"`
}

// DirtyBatch 保存异步攒批落盘时收集到的脏记录集合。
type DirtyBatch struct {
	Accounts       []*Account
	Drives         []*Drive
	Works          []*Work
	DeletedWorkIDs []string
	Files          []*FileNode
	DeletedFileIDs []string
	Jobs           []*Job
	Events         []*Event
	Messages       []*Message
	KVs            []*KVEntry
	DeletedKVKeys  []KVKey
}

// IsEmpty 判断本批脏数据是否为空。
func (b *DirtyBatch) IsEmpty() bool {
	return len(b.Accounts) == 0 &&
		len(b.Drives) == 0 &&
		len(b.Works) == 0 &&
		len(b.DeletedWorkIDs) == 0 &&
		len(b.Files) == 0 &&
		len(b.DeletedFileIDs) == 0 &&
		len(b.Jobs) == 0 &&
		len(b.Events) == 0 &&
		len(b.Messages) == 0 &&
		len(b.KVs) == 0 &&
		len(b.DeletedKVKeys) == 0
}

// FlushFunc 是异步攒批落盘钩子，返回 error 时本批数据会保留等待重试。
type FlushFunc func(ctx context.Context, batch DirtyBatch) error

// OnChangeFunc 是关键状态变更时的同步回调钩子。
type OnChangeFunc func(entity, id string)

const defaultMaxDirtyPerKind = 50000

// MemStoreOptions 配置 MemStore 行为。
type MemStoreOptions struct {
	FlushFunc          FlushFunc
	FlushInterval      time.Duration
	OnChange           OnChangeFunc
	EventCapPerAccount int
	MaxDirtyPerKind    int
}

// AccountDriveKey 是作品与文件的分区键。
type AccountDriveKey struct {
	AccountID string
	DriveID   string
}

type workIdentity struct {
	mediaType string
	tmdbID    int
}

type workPartition struct {
	mu         sync.RWMutex
	byID       map[string]*Work
	byIdentity map[workIdentity]string
	trigram    *TrigramIndex
	rcu        *RCUStore
	version    atomic.Uint64
}

func newWorkPartition() *workPartition {
	return &workPartition{
		byID:       make(map[string]*Work),
		byIdentity: make(map[workIdentity]string),
		trigram:    NewTrigramIndex(),
		rcu:        NewRCUStore(),
	}
}

// MemStore 是巡影 v2 全内存热状态引擎核心。
// 读路径（海报墙、倒排检索、活跃任务、近期事件、KV CAS）全部在内存中以微秒级完成；
// 写路径同步更新内存索引与 RCU 失效标记，并投递到 50ms 异步攒批队列持久化。
type MemStore struct {
	opts MemStoreOptions

	acctMu   sync.RWMutex
	accounts map[string]*Account
	drives   map[string]*Drive

	partMu    sync.RWMutex
	parts     map[AccountDriveKey]*workPartition
	workToKey map[string]AccountDriveKey
	globalVer atomic.Uint64

	fileMu    sync.RWMutex
	files     map[string]*FileNode
	filesByPD map[AccountDriveKey]map[string]*FileNode

	jobMu          sync.RWMutex
	jobs           map[string]*Job
	activeByAcct   map[string]map[string]*Job
	activeByAD     map[AccountDriveKey]map[string]*Job

	eventMu        sync.RWMutex
	eventsByID     map[string]*Event
	eventsByAcct   map[string][]*Event // 最新在前

	msgMu    sync.RWMutex
	messages map[string]*Message

	kvMu sync.RWMutex
	kvs  map[KVKey]*KVEntry

	dirtyMu sync.Mutex
	dirty   DirtyBatch

	flushMu   sync.Mutex
	stopCh    chan struct{}
	doneCh    chan struct{}
	closeOnce sync.Once
	loopOn    atomic.Bool
}

// NewMemStore 创建一个新的全内存热状态引擎。
// 若配置了 FlushFunc，会自动启动异步攒批刷盘协程（默认 50ms 周期）。
func NewMemStore(opts MemStoreOptions) *MemStore {
	if opts.FlushInterval <= 0 {
		opts.FlushInterval = 50 * time.Millisecond
	}
	if opts.EventCapPerAccount <= 0 {
		opts.EventCapPerAccount = 10000
	}
	if opts.MaxDirtyPerKind <= 0 {
		opts.MaxDirtyPerKind = defaultMaxDirtyPerKind
	}
	ms := &MemStore{
		opts:         opts,
		accounts:     make(map[string]*Account),
		drives:       make(map[string]*Drive),
		parts:        make(map[AccountDriveKey]*workPartition),
		workToKey:    make(map[string]AccountDriveKey),
		files:        make(map[string]*FileNode),
		filesByPD:    make(map[AccountDriveKey]map[string]*FileNode),
		jobs:         make(map[string]*Job),
		activeByAcct: make(map[string]map[string]*Job),
		activeByAD:   make(map[AccountDriveKey]map[string]*Job),
		eventsByID:   make(map[string]*Event),
		eventsByAcct: make(map[string][]*Event),
		messages:     make(map[string]*Message),
		kvs:          make(map[KVKey]*KVEntry),
		stopCh:       make(chan struct{}),
		doneCh:       make(chan struct{}),
	}
	if opts.FlushFunc != nil {
		ms.loopOn.Store(true)
		go ms.flushLoop()
	} else {
		close(ms.doneCh)
	}
	return ms
}

func (ms *MemStore) flushLoop() {
	defer close(ms.doneCh)
	ticker := time.NewTicker(ms.opts.FlushInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ticker.C:
			_ = ms.FlushNow(context.Background())
		case <-ms.stopCh:
			_ = ms.FlushNow(context.Background())
			return
		}
	}
}

// FlushNow 立即冲刷当前所有脏数据；若 FlushFunc 返回错误，会把批次放回队列避免丢失。
func (ms *MemStore) FlushNow(ctx context.Context) error {
	if ms.opts.FlushFunc == nil {
		return nil
	}
	ms.flushMu.Lock()
	defer ms.flushMu.Unlock()

	ms.dirtyMu.Lock()
	if ms.dirty.IsEmpty() {
		ms.dirtyMu.Unlock()
		return nil
	}
	batch := ms.dirty
	ms.dirty = DirtyBatch{}
	ms.dirtyMu.Unlock()

	if err := ms.opts.FlushFunc(ctx, batch); err != nil {
		ms.dirtyMu.Lock()
		ms.dirty = mergeDirtyBatchesWithCap(batch, ms.dirty, ms.opts.MaxDirtyPerKind)
		ms.dirtyMu.Unlock()
		return err
	}
	return nil
}

// Close 优雅停止后台攒批协程并执行最后一次刷盘。
func (ms *MemStore) Close(ctx context.Context) error {
	var err error
	ms.closeOnce.Do(func() {
		close(ms.stopCh)
		if ms.loopOn.Load() {
			select {
			case <-ms.doneCh:
			case <-ctx.Done():
				err = ctx.Err()
				return
			}
		}
		if err == nil && ms.opts.FlushFunc != nil {
			err = ms.FlushNow(ctx)
		}
	})
	return err
}

func mergeDirtyBatches(older, newer DirtyBatch) DirtyBatch {
	return mergeDirtyBatchesWithCap(older, newer, defaultMaxDirtyPerKind)
}

func mergeDirtyBatchesWithCap(older, newer DirtyBatch, maxPerKind int) DirtyBatch {
	// 跨批次消解：若 newer 中删除了 older 里曾写入的实体，则从 older 的写入队列剔除；反之亦然。
	newerDelWorks := make(map[string]struct{}, len(newer.DeletedWorkIDs))
	for _, id := range newer.DeletedWorkIDs {
		if id != "" {
			newerDelWorks[id] = struct{}{}
		}
	}
	newerUpsertWorks := make(map[string]struct{}, len(newer.Works))
	for _, w := range newer.Works {
		if w != nil && w.ID != "" {
			newerUpsertWorks[w.ID] = struct{}{}
		}
	}
	olderWorks := filterSlice(older.Works, func(w *Work) bool {
		if w == nil || w.ID == "" {
			return false
		}
		_, deleted := newerDelWorks[w.ID]
		return !deleted
	})
	olderDelWorks := filterSlice(older.DeletedWorkIDs, func(id string) bool {
		if id == "" {
			return false
		}
		_, recreated := newerUpsertWorks[id]
		return !recreated
	})

	newerDelFiles := make(map[string]struct{}, len(newer.DeletedFileIDs))
	for _, id := range newer.DeletedFileIDs {
		if id != "" {
			newerDelFiles[id] = struct{}{}
		}
	}
	newerUpsertFiles := make(map[string]struct{}, len(newer.Files))
	for _, f := range newer.Files {
		if f != nil && f.ID != "" {
			newerUpsertFiles[f.ID] = struct{}{}
		}
	}
	olderFiles := filterSlice(older.Files, func(f *FileNode) bool {
		if f == nil || f.ID == "" {
			return false
		}
		_, deleted := newerDelFiles[f.ID]
		return !deleted
	})
	olderDelFiles := filterSlice(older.DeletedFileIDs, func(id string) bool {
		if id == "" {
			return false
		}
		_, recreated := newerUpsertFiles[id]
		return !recreated
	})

	newerDelKVs := make(map[KVKey]struct{}, len(newer.DeletedKVKeys))
	for _, k := range newer.DeletedKVKeys {
		newerDelKVs[k] = struct{}{}
	}
	newerUpsertKVs := make(map[KVKey]struct{}, len(newer.KVs))
	for _, kv := range newer.KVs {
		if kv != nil {
			newerUpsertKVs[KVKey{Namespace: kv.Namespace, AccountID: kv.AccountID, Key: kv.Key}] = struct{}{}
		}
	}
	olderKVs := filterSlice(older.KVs, func(kv *KVEntry) bool {
		if kv == nil {
			return false
		}
		_, deleted := newerDelKVs[KVKey{Namespace: kv.Namespace, AccountID: kv.AccountID, Key: kv.Key}]
		return !deleted
	})
	olderDelKVs := filterSlice(older.DeletedKVKeys, func(k KVKey) bool {
		_, recreated := newerUpsertKVs[k]
		return !recreated
	})

	return DirtyBatch{
		Accounts:       dedupLatestByKey(older.Accounts, newer.Accounts, func(a *Account) (string, bool) { if a == nil || a.ID == "" { return "", false }; return a.ID, true }, maxPerKind),
		Drives:         dedupLatestByKey(older.Drives, newer.Drives, func(d *Drive) (string, bool) { if d == nil || d.ID == "" { return "", false }; return d.ID, true }, maxPerKind),
		Works:          dedupLatestByKey(olderWorks, newer.Works, func(w *Work) (string, bool) { if w == nil || w.ID == "" { return "", false }; return w.ID, true }, maxPerKind),
		DeletedWorkIDs: dedupLatestByKey(olderDelWorks, newer.DeletedWorkIDs, func(id string) (string, bool) { return id, id != "" }, maxPerKind),
		Files:          dedupLatestByKey(olderFiles, newer.Files, func(f *FileNode) (string, bool) { if f == nil || f.ID == "" { return "", false }; return f.ID, true }, maxPerKind),
		DeletedFileIDs: dedupLatestByKey(olderDelFiles, newer.DeletedFileIDs, func(id string) (string, bool) { return id, id != "" }, maxPerKind),
		Jobs:           dedupLatestByKey(older.Jobs, newer.Jobs, func(j *Job) (string, bool) { if j == nil || j.ID == "" { return "", false }; return j.ID, true }, maxPerKind),
		Events:         dedupLatestByKey(older.Events, newer.Events, func(e *Event) (string, bool) { if e == nil || e.ID == "" { return "", false }; return e.ID, true }, maxPerKind),
		Messages:       dedupLatestByKey(older.Messages, newer.Messages, func(m *Message) (string, bool) { if m == nil || m.ID == "" { return "", false }; return m.ID, true }, maxPerKind),
		KVs:            dedupLatestByKey(olderKVs, newer.KVs, func(kv *KVEntry) (KVKey, bool) { if kv == nil { return KVKey{}, false }; return KVKey{Namespace: kv.Namespace, AccountID: kv.AccountID, Key: kv.Key}, true }, maxPerKind),
		DeletedKVKeys:  dedupLatestByKey(olderDelKVs, newer.DeletedKVKeys, func(k KVKey) (KVKey, bool) { return k, true }, maxPerKind),
	}
}

func filterSlice[T any](in []T, keep func(T) bool) []T {
	if len(in) == 0 {
		return nil
	}
	out := make([]T, 0, len(in))
	for _, v := range in {
		if keep(v) {
			out = append(out, v)
		}
	}
	return out
}

// dedupLatestByKey 按主键合并 older 与 newer，保留每个主键的最新值并按上限裁剪（防 DB 不可用时 OOM）。
func dedupLatestByKey[T any, K comparable](older, newer []T, keyFn func(T) (K, bool), maxCap int) []T {
	total := len(older) + len(newer)
	if total == 0 {
		return nil
	}
	capHint := total
	if maxCap > 0 && capHint > maxCap {
		capHint = maxCap
	}
	seen := make(map[K]struct{}, capHint)
	rev := make([]T, 0, capHint)

	visitReverse := func(src []T) bool {
		for i := len(src) - 1; i >= 0; i-- {
			k, ok := keyFn(src[i])
			if !ok {
				continue
			}
			if _, exists := seen[k]; exists {
				continue
			}
			seen[k] = struct{}{}
			rev = append(rev, src[i])
			if maxCap > 0 && len(rev) >= maxCap {
				return true
			}
		}
		return false
	}

	if !visitReverse(newer) {
		visitReverse(older)
	}
	slices.Reverse(rev)
	return rev
}

func (ms *MemStore) notifyChange(entity, id string) {
	if ms.opts.OnChange != nil {
		ms.opts.OnChange(entity, id)
	}
}

// ---------------------------------------------------------------------------
// Account / Drive
// ---------------------------------------------------------------------------

// UpsertAccount 写入或更新账号信息。
func (ms *MemStore) UpsertAccount(a *Account) {
	ms.upsertAccount(a, true)
}

// HydrateAccount 从数据库冷加载/热重载账号，绝不入脏队列也不触发 Flush。
func (ms *MemStore) HydrateAccount(a *Account) {
	ms.upsertAccount(a, false)
}

func (ms *MemStore) upsertAccount(a *Account, markDirty bool) {
	if a == nil || a.ID == "" {
		return
	}
	cp := cloneAccount(a)
	if cp.UpdatedAt.IsZero() {
		cp.UpdatedAt = time.Now()
	}
	if cp.CreatedAt.IsZero() {
		cp.CreatedAt = cp.UpdatedAt
	}

	ms.acctMu.Lock()
	ms.accounts[cp.ID] = cp
	ms.acctMu.Unlock()

	if markDirty && ms.opts.FlushFunc != nil {
		ms.dirtyMu.Lock()
		ms.dirty.Accounts = append(ms.dirty.Accounts, cloneAccount(cp))
		ms.dirtyMu.Unlock()
	}
	if markDirty {
		ms.notifyChange("account", cp.ID)
	}
}

// GetAccount 按 ID 获取账号副本。
func (ms *MemStore) GetAccount(id string) (*Account, bool) {
	ms.acctMu.RLock()
	a, ok := ms.accounts[id]
	ms.acctMu.RUnlock()
	if !ok {
		return nil, false
	}
	return cloneAccount(a), true
}

// UpsertDrive 写入或更新网盘连接。
func (ms *MemStore) UpsertDrive(d *Drive) {
	ms.upsertDrive(d, true)
}

// HydrateDrive 从数据库冷加载/热重载网盘连接，绝不入脏队列也不触发 Flush。
func (ms *MemStore) HydrateDrive(d *Drive) {
	ms.upsertDrive(d, false)
}

func (ms *MemStore) upsertDrive(d *Drive, markDirty bool) {
	if d == nil || d.ID == "" {
		return
	}
	cp := cloneDrive(d)
	if cp.UpdatedAt.IsZero() {
		cp.UpdatedAt = time.Now()
	}
	if cp.CreatedAt.IsZero() {
		cp.CreatedAt = cp.UpdatedAt
	}

	ms.acctMu.Lock()
	ms.drives[cp.ID] = cp
	ms.acctMu.Unlock()

	if markDirty && ms.opts.FlushFunc != nil {
		ms.dirtyMu.Lock()
		ms.dirty.Drives = append(ms.dirty.Drives, cloneDrive(cp))
		ms.dirtyMu.Unlock()
	}
	if markDirty {
		ms.notifyChange("drive", cp.ID)
	}
}

// GetDrive 按 ID 获取网盘副本。
func (ms *MemStore) GetDrive(id string) (*Drive, bool) {
	ms.acctMu.RLock()
	d, ok := ms.drives[id]
	ms.acctMu.RUnlock()
	if !ok {
		return nil, false
	}
	return cloneDrive(d), true
}

// ---------------------------------------------------------------------------
// Work + 分片索引 + Trigram + RCU 海报墙
// ---------------------------------------------------------------------------

func (ms *MemStore) getOrCreatePartition(key AccountDriveKey) *workPartition {
	ms.partMu.RLock()
	p := ms.parts[key]
	ms.partMu.RUnlock()
	if p != nil {
		return p
	}
	ms.partMu.Lock()
	p = ms.parts[key]
	if p == nil {
		p = newWorkPartition()
		ms.parts[key] = p
	}
	ms.partMu.Unlock()
	return p
}

// UpsertWork 插入或更新作品，自动维护 (accountID, driveID) 分片索引、Trigram 倒排索引与 RCU 失效。
func (ms *MemStore) UpsertWork(w *Work) {
	ms.upsertWork(w, true)
}

// HydrateWork 从数据库冷加载/热重载作品，绝不入脏队列也不触发 Flush。
func (ms *MemStore) HydrateWork(w *Work) {
	ms.upsertWork(w, false)
}

func (ms *MemStore) upsertWork(w *Work, markDirty bool) {
	if w == nil || w.ID == "" {
		return
	}
	cp := cloneWork(w)
	if cp.UpdatedAt.IsZero() {
		cp.UpdatedAt = time.Now()
	}
	if cp.CreatedAt.IsZero() {
		cp.CreatedAt = cp.UpdatedAt
	}
	if cp.Status == "" {
		cp.Status = "tracking"
	}

	newKey := AccountDriveKey{AccountID: cp.AccountID, DriveID: cp.DriveID}

	// 若作品跨分区迁移，先从旧分区移除。
	ms.partMu.Lock()
	oldKey, existed := ms.workToKey[cp.ID]
	ms.workToKey[cp.ID] = newKey
	var oldPart *workPartition
	if existed && oldKey != newKey {
		oldPart = ms.parts[oldKey]
	}
	newPart := ms.parts[newKey]
	if newPart == nil {
		newPart = newWorkPartition()
		ms.parts[newKey] = newPart
	}
	ms.partMu.Unlock()

	if oldPart != nil {
		oldPart.mu.Lock()
		if prev := oldPart.byID[cp.ID]; prev != nil {
			delete(oldPart.byIdentity, workIdentity{mediaType: prev.MediaType, tmdbID: prev.TMDBID})
			delete(oldPart.byID, cp.ID)
			oldPart.trigram.Delete(cp.ID)
			oldPart.version.Add(1)
			oldPart.rcu.Clear()
		}
		oldPart.mu.Unlock()
	}

	newPart.mu.Lock()
	if prev := newPart.byID[cp.ID]; prev != nil && (prev.MediaType != cp.MediaType || prev.TMDBID != cp.TMDBID) {
		delete(newPart.byIdentity, workIdentity{mediaType: prev.MediaType, tmdbID: prev.TMDBID})
	}
	newPart.byID[cp.ID] = cp
	if cp.TMDBID > 0 {
		newPart.byIdentity[workIdentity{mediaType: cp.MediaType, tmdbID: cp.TMDBID}] = cp.ID
	}
	newPart.trigram.Upsert(cp.ID, cp.TMDBID, cp.Title, cp.OriginalTitle)
	newPart.version.Add(1)
	newPart.rcu.Clear()
	newPart.mu.Unlock()

	ms.globalVer.Add(1)

	if markDirty && ms.opts.FlushFunc != nil {
		ms.dirtyMu.Lock()
		ms.dirty.Works = append(ms.dirty.Works, cloneWork(cp))
		ms.dirtyMu.Unlock()
	}
	if markDirty {
		ms.notifyChange("work", cp.ID)
	}
}

// GetWork 按 ID 获取作品副本。
func (ms *MemStore) GetWork(id string) (*Work, bool) {
	ms.partMu.RLock()
	key, ok := ms.workToKey[id]
	var p *workPartition
	if ok {
		p = ms.parts[key]
	}
	ms.partMu.RUnlock()
	if !ok || p == nil {
		return nil, false
	}
	p.mu.RLock()
	w, exists := p.byID[id]
	p.mu.RUnlock()
	if !exists {
		return nil, false
	}
	return cloneWork(w), true
}

// DeleteWork 删除指定作品并清理对应分片倒排索引与 RCU 缓存。
func (ms *MemStore) DeleteWork(id string) bool {
	ms.partMu.Lock()
	key, ok := ms.workToKey[id]
	if !ok {
		ms.partMu.Unlock()
		return false
	}
	p := ms.parts[key]
	delete(ms.workToKey, id)
	ms.partMu.Unlock()

	if p != nil {
		p.mu.Lock()
		if prev := p.byID[id]; prev != nil {
			delete(p.byIdentity, workIdentity{mediaType: prev.MediaType, tmdbID: prev.TMDBID})
			delete(p.byID, id)
			p.trigram.Delete(id)
			p.version.Add(1)
			p.rcu.Clear()
		}
		p.mu.Unlock()
	}

	ms.globalVer.Add(1)

	if ms.opts.FlushFunc != nil {
		ms.dirtyMu.Lock()
		ms.dirty.DeletedWorkIDs = append(ms.dirty.DeletedWorkIDs, id)
		ms.dirtyMu.Unlock()
	}
	ms.notifyChange("work_delete", id)
	return true
}

func wallCacheKey(q WallQuery) string {
	return fmt.Sprintf("wall:%s|%s|%s|%s|%s|%s|%v|%d|%d",
		q.AccountID, q.DriveID, q.MediaType, q.Status, q.Query, q.SortBy, q.SortDesc, q.Page, q.PageSize)
}

func normalizeWallQuery(q WallQuery) WallQuery {
	if q.Page <= 0 {
		q.Page = 1
	}
	if q.PageSize <= 0 {
		q.PageSize = 40
	}
	if q.SortBy == "" {
		q.SortBy = "updated_at"
		q.SortDesc = true
	}
	q.Query = strings.TrimSpace(q.Query)
	return q
}

// ListWorksWall 在内存中极速完成作品筛选、Trigram 搜索、排序与分页。
// 指定单一 (accountID, driveID) 分区时会自动计算分区 ETag 并支持配合 RCU 预压快照。
func (ms *MemStore) ListWorksWall(q WallQuery) WallResult {
	q = normalizeWallQuery(q)

	var matched []*Work
	var etag string

	// 快路径：精确命中单个 (accountID, driveID) 分区。
	if q.AccountID != "" && q.DriveID != "" {
		key := AccountDriveKey{AccountID: q.AccountID, DriveID: q.DriveID}
		ms.partMu.RLock()
		p := ms.parts[key]
		ms.partMu.RUnlock()
		if p == nil {
			return WallResult{Items: []*Work{}, Page: q.Page, PageSize: q.PageSize}
		}
		p.mu.RLock()
		matched = collectPartitionWorks(p, q, matched)
		etag = fmt.Sprintf("w-%d-%d-%d", p.version.Load(), q.Page, q.PageSize)
		p.mu.RUnlock()
	} else {
		// 跨盘或跨账号查询。
		ms.partMu.RLock()
		parts := make([]*workPartition, 0, len(ms.parts))
		for k, p := range ms.parts {
			if q.AccountID != "" && k.AccountID != q.AccountID {
				continue
			}
			if q.DriveID != "" && k.DriveID != q.DriveID {
				continue
			}
			parts = append(parts, p)
		}
		ms.partMu.RUnlock()

		for _, p := range parts {
			p.mu.RLock()
			matched = collectPartitionWorks(p, q, matched)
			p.mu.RUnlock()
		}
		etag = fmt.Sprintf("wg-%d-%d-%d", ms.globalVer.Load(), q.Page, q.PageSize)
	}

	sortWorks(matched, q.SortBy, q.SortDesc)
	total := len(matched)
	start := (q.Page - 1) * q.PageSize
	if start >= total {
		return WallResult{
			Items:    []*Work{},
			Total:    total,
			Page:     q.Page,
			PageSize: q.PageSize,
			ETag:     etag,
		}
	}
	end := start + q.PageSize
	if end > total {
		end = total
	}
	items := make([]*Work, end-start)
	for i := start; i < end; i++ {
		items[i-start] = cloneWork(matched[i])
	}
	return WallResult{
		Items:    items,
		Total:    total,
		Page:     q.Page,
		PageSize: q.PageSize,
		ETag:     etag,
	}
}

// GetWallSnapshot 返回预编码并支持 Gzip/304 直写的热点海报墙快照。
// 仅在指定 (accountID, driveID) 分区时挂载到该分区的 RCUStore，写入/删除作品时自动失效。
func (ms *MemStore) GetWallSnapshot(q WallQuery) (*PreEncoded, error) {
	q = normalizeWallQuery(q)
	if q.AccountID != "" && q.DriveID != "" {
		p := ms.getOrCreatePartition(AccountDriveKey{AccountID: q.AccountID, DriveID: q.DriveID})
		cacheKey := wallCacheKey(q)
		return p.rcu.GetOrBuild(cacheKey, func() (string, any, error) {
			res := ms.ListWorksWall(q)
			return res.ETag, res, nil
		})
	}
	res := ms.ListWorksWall(q)
	snap := NewRCUSnapshot()
	if err := snap.Store(res.ETag, res); err != nil {
		return nil, err
	}
	return snap.Load(), nil
}

func collectPartitionWorks(p *workPartition, q WallQuery, dst []*Work) []*Work {
	if q.Query != "" {
		ids := p.trigram.Search(q.Query, 0)
		for _, id := range ids {
			w := p.byID[id]
			if w != nil && matchWorkFilters(w, q) {
				dst = append(dst, w)
			}
		}
		return dst
	}
	for _, w := range p.byID {
		if matchWorkFilters(w, q) {
			dst = append(dst, w)
		}
	}
	return dst
}

func matchWorkFilters(w *Work, q WallQuery) bool {
	if q.MediaType != "" && w.MediaType != q.MediaType {
		return false
	}
	if q.Status != "" && w.Status != q.Status {
		return false
	}
	return true
}

func sortWorks(items []*Work, sortBy string, desc bool) {
	if len(items) <= 1 {
		return
	}
	sort.Slice(items, func(i, j int) bool {
		a, b := items[i], items[j]
		var cmp int
		switch sortBy {
		case "year":
			cmp = cmpInt(a.Year, b.Year)
		case "title":
			cmp = strings.Compare(a.Title, b.Title)
		case "tmdb_id":
			cmp = cmpInt(a.TMDBID, b.TMDBID)
		default: // "updated_at"
			cmp = a.UpdatedAt.Compare(b.UpdatedAt)
		}
		if cmp == 0 {
			cmp = strings.Compare(a.ID, b.ID)
		}
		if desc {
			return cmp > 0
		}
		return cmp < 0
	})
}

func cmpInt(a, b int) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

// ---------------------------------------------------------------------------
// FileNode（五合一文件节点）
// ---------------------------------------------------------------------------

// UpsertFile 写入或更新文件节点。
func (ms *MemStore) UpsertFile(f *FileNode) {
	ms.upsertFile(f, true)
}

// HydrateFile 从数据库冷加载/热重载文件节点，绝不入脏队列也不触发 Flush。
func (ms *MemStore) HydrateFile(f *FileNode) {
	ms.upsertFile(f, false)
}

func (ms *MemStore) upsertFile(f *FileNode, markDirty bool) {
	if f == nil || f.ID == "" {
		return
	}
	cp := cloneFileNode(f)
	if cp.UpdatedAt.IsZero() {
		cp.UpdatedAt = time.Now()
	}
	key := AccountDriveKey{AccountID: cp.AccountID, DriveID: cp.DriveID}

	ms.fileMu.Lock()
	if prev := ms.files[cp.ID]; prev != nil {
		prevKey := AccountDriveKey{AccountID: prev.AccountID, DriveID: prev.DriveID}
		if prevKey != key {
			if m := ms.filesByPD[prevKey]; m != nil {
				delete(m, cp.ID)
			}
		}
	}
	ms.files[cp.ID] = cp
	m := ms.filesByPD[key]
	if m == nil {
		m = make(map[string]*FileNode)
		ms.filesByPD[key] = m
	}
	m[cp.ID] = cp
	ms.fileMu.Unlock()

	if markDirty && ms.opts.FlushFunc != nil {
		ms.dirtyMu.Lock()
		ms.dirty.Files = append(ms.dirty.Files, cloneFileNode(cp))
		ms.dirtyMu.Unlock()
	}
	if markDirty {
		ms.notifyChange("file", cp.ID)
	}
}

// GetFile 按 ID 获取文件节点副本。
func (ms *MemStore) GetFile(id string) (*FileNode, bool) {
	ms.fileMu.RLock()
	f, ok := ms.files[id]
	ms.fileMu.RUnlock()
	if !ok {
		return nil, false
	}
	return cloneFileNode(f), true
}

// DeleteFile 删除文件节点。
func (ms *MemStore) DeleteFile(id string) bool {
	ms.fileMu.Lock()
	prev, ok := ms.files[id]
	if !ok {
		ms.fileMu.Unlock()
		return false
	}
	delete(ms.files, id)
	key := AccountDriveKey{AccountID: prev.AccountID, DriveID: prev.DriveID}
	if m := ms.filesByPD[key]; m != nil {
		delete(m, id)
	}
	ms.fileMu.Unlock()

	if ms.opts.FlushFunc != nil {
		ms.dirtyMu.Lock()
		ms.dirty.DeletedFileIDs = append(ms.dirty.DeletedFileIDs, id)
		ms.dirtyMu.Unlock()
	}
	ms.notifyChange("file_delete", id)
	return true
}

// ---------------------------------------------------------------------------
// Job + 活跃任务零全表扫索引
// ---------------------------------------------------------------------------

func isActiveJobStatus(status string) bool {
	return status == "queued" || status == "running"
}

// UpsertJob 插入或更新任务，并即时维护活跃任务内存索引。
func (ms *MemStore) UpsertJob(j *Job) {
	ms.upsertJob(j, true)
}

// HydrateJob 从数据库冷加载/热重载任务，绝不入脏队列也不触发 Flush。
func (ms *MemStore) HydrateJob(j *Job) {
	ms.upsertJob(j, false)
}

func (ms *MemStore) upsertJob(j *Job, markDirty bool) {
	if j == nil || j.ID == "" {
		return
	}
	cp := cloneJob(j)
	if cp.UpdatedAt.IsZero() {
		cp.UpdatedAt = time.Now()
	}
	if cp.StartedAt.IsZero() {
		cp.StartedAt = cp.UpdatedAt
	}

	ms.jobMu.Lock()
	if prev := ms.jobs[cp.ID]; prev != nil {
		ms.removeActiveJobLocked(prev)
	}
	ms.jobs[cp.ID] = cp
	if isActiveJobStatus(cp.Status) {
		ms.addActiveJobLocked(cp)
	}
	ms.jobMu.Unlock()

	if markDirty && ms.opts.FlushFunc != nil {
		ms.dirtyMu.Lock()
		ms.dirty.Jobs = append(ms.dirty.Jobs, cloneJob(cp))
		ms.dirtyMu.Unlock()
	}
	if markDirty {
		ms.notifyChange("job", cp.ID)
	}
}

func (ms *MemStore) addActiveJobLocked(j *Job) {
	m := ms.activeByAcct[j.AccountID]
	if m == nil {
		m = make(map[string]*Job)
		ms.activeByAcct[j.AccountID] = m
	}
	m[j.ID] = j

	if j.DriveID != "" {
		ad := AccountDriveKey{AccountID: j.AccountID, DriveID: j.DriveID}
		dm := ms.activeByAD[ad]
		if dm == nil {
			dm = make(map[string]*Job)
			ms.activeByAD[ad] = dm
		}
		dm[j.ID] = j
	}
}

func (ms *MemStore) removeActiveJobLocked(j *Job) {
	if m := ms.activeByAcct[j.AccountID]; m != nil {
		delete(m, j.ID)
		if len(m) == 0 {
			delete(ms.activeByAcct, j.AccountID)
		}
	}
	if j.DriveID != "" {
		ad := AccountDriveKey{AccountID: j.AccountID, DriveID: j.DriveID}
		if dm := ms.activeByAD[ad]; dm != nil {
			delete(dm, j.ID)
			if len(dm) == 0 {
				delete(ms.activeByAD, ad)
			}
		}
	}
}

// GetJob 按 ID 获取任务副本。
func (ms *MemStore) GetJob(id string) (*Job, bool) {
	ms.jobMu.RLock()
	j, ok := ms.jobs[id]
	ms.jobMu.RUnlock()
	if !ok {
		return nil, false
	}
	return cloneJob(j), true
}

// ListActiveJobs 零全表扫直出处于 queued / running 状态的活跃任务，按优先级降序、开始时间升序返回。
func (ms *MemStore) ListActiveJobs(accountID, driveID string) []*Job {
	ms.jobMu.RLock()
	var out []*Job
	switch {
	case accountID != "" && driveID != "":
		dm := ms.activeByAD[AccountDriveKey{AccountID: accountID, DriveID: driveID}]
		out = make([]*Job, 0, len(dm))
		for _, j := range dm {
			out = append(out, cloneJob(j))
		}
	case accountID != "":
		m := ms.activeByAcct[accountID]
		out = make([]*Job, 0, len(m))
		for _, j := range m {
			out = append(out, cloneJob(j))
		}
	default:
		for _, m := range ms.activeByAcct {
			for _, j := range m {
				if driveID != "" && j.DriveID != driveID {
					continue
				}
				out = append(out, cloneJob(j))
			}
		}
	}
	ms.jobMu.RUnlock()

	sort.Slice(out, func(i, j int) bool {
		if out[i].Priority != out[j].Priority {
			return out[i].Priority > out[j].Priority
		}
		if !out[i].StartedAt.Equal(out[j].StartedAt) {
			return out[i].StartedAt.Before(out[j].StartedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// ---------------------------------------------------------------------------
// Event（近期事件账本）
// ---------------------------------------------------------------------------

// AppendEvent 追加一条事件并维持按时间倒序的账号级事件窗口。
func (ms *MemStore) AppendEvent(e *Event) {
	ms.appendEvent(e, true)
}

// HydrateEvent 从数据库冷加载/热重载事件，绝不入脏队列也不触发 Flush。
func (ms *MemStore) HydrateEvent(e *Event) {
	ms.appendEvent(e, false)
}

func (ms *MemStore) appendEvent(e *Event, markDirty bool) {
	if e == nil || e.ID == "" {
		return
	}
	cp := cloneEvent(e)
	if cp.CreatedAt.IsZero() {
		cp.CreatedAt = time.Now()
	}
	if cp.Level == "" {
		cp.Level = "info"
	}

	ms.eventMu.Lock()
	ms.eventsByID[cp.ID] = cp
	list := ms.eventsByAcct[cp.AccountID]
	// 热路径：事件通常按时间递增追加，直接头插即可保持倒序。
	if len(list) == 0 || !cp.CreatedAt.Before(list[0].CreatedAt) {
		list = append([]*Event{cp}, list...)
	} else {
		pos := sort.Search(len(list), func(i int) bool {
			return !list[i].CreatedAt.After(cp.CreatedAt)
		})
		list = append(list, nil)
		copy(list[pos+1:], list[pos:])
		list[pos] = cp
	}
	if len(list) > ms.opts.EventCapPerAccount {
		evicted := list[ms.opts.EventCapPerAccount:]
		for _, old := range evicted {
			delete(ms.eventsByID, old.ID)
		}
		list = list[:ms.opts.EventCapPerAccount]
	}
	ms.eventsByAcct[cp.AccountID] = list
	ms.eventMu.Unlock()

	if markDirty && ms.opts.FlushFunc != nil {
		ms.dirtyMu.Lock()
		ms.dirty.Events = append(ms.dirty.Events, cloneEvent(cp))
		ms.dirtyMu.Unlock()
	}
	if markDirty {
		ms.notifyChange("event", cp.ID)
	}
}

// ListRecentEvents 按账号与可选分类返回最新事件列表。
func (ms *MemStore) ListRecentEvents(accountID, category string, limit int) []*Event {
	if limit <= 0 {
		limit = 50
	}
	ms.eventMu.RLock()
	list := ms.eventsByAcct[accountID]
	out := make([]*Event, 0, min(limit, len(list)))
	for _, e := range list {
		if category != "" && e.Category != category {
			continue
		}
		out = append(out, cloneEvent(e))
		if len(out) >= limit {
			break
		}
	}
	ms.eventMu.RUnlock()
	return out
}

// ---------------------------------------------------------------------------
// Message（统一消息）
// ---------------------------------------------------------------------------

// UpsertMessage 写入或更新消息。
func (ms *MemStore) UpsertMessage(m *Message) {
	ms.upsertMessage(m, true)
}

// HydrateMessage 从数据库冷加载/热重载消息，绝不入脏队列也不触发 Flush。
func (ms *MemStore) HydrateMessage(m *Message) {
	ms.upsertMessage(m, false)
}

func (ms *MemStore) upsertMessage(m *Message, markDirty bool) {
	if m == nil || m.ID == "" {
		return
	}
	cp := cloneMessage(m)
	if cp.UpdatedAt.IsZero() {
		cp.UpdatedAt = time.Now()
	}
	if cp.CreatedAt.IsZero() {
		cp.CreatedAt = cp.UpdatedAt
	}

	ms.msgMu.Lock()
	ms.messages[cp.ID] = cp
	ms.msgMu.Unlock()

	if markDirty && ms.opts.FlushFunc != nil {
		ms.dirtyMu.Lock()
		ms.dirty.Messages = append(ms.dirty.Messages, cloneMessage(cp))
		ms.dirtyMu.Unlock()
	}
	if markDirty {
		ms.notifyChange("message", cp.ID)
	}
}

// GetMessage 按 ID 获取消息副本。
func (ms *MemStore) GetMessage(id string) (*Message, bool) {
	ms.msgMu.RLock()
	m, ok := ms.messages[id]
	ms.msgMu.RUnlock()
	if !ok {
		return nil, false
	}
	return cloneMessage(m), true
}

// ListMessagesByAccount 按创建时间升序返回指定账号（或全部）的消息副本。
func (ms *MemStore) ListMessagesByAccount(accountID string) []*Message {
	ms.msgMu.RLock()
	out := make([]*Message, 0, len(ms.messages))
	for _, m := range ms.messages {
		if accountID != "" && m.AccountID != accountID {
			continue
		}
		out = append(out, cloneMessage(m))
	}
	ms.msgMu.RUnlock()
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// ---------------------------------------------------------------------------
// KV CAS（原子版本比较替换）
// ---------------------------------------------------------------------------

// ListKVByNamespace 返回指定命名空间下未过期的全部 KV 条目副本（按更新时间倒序）。
func (ms *MemStore) ListKVByNamespace(ns, accountID string) []*KVEntry {
	now := time.Now()
	ms.kvMu.RLock()
	out := make([]*KVEntry, 0)
	for k, entry := range ms.kvs {
		if k.Namespace != ns {
			continue
		}
		if accountID != "" && k.AccountID != accountID {
			continue
		}
		if entry.ExpiresAt != nil && !now.Before(*entry.ExpiresAt) {
			continue
		}
		out = append(out, cloneKV(entry))
	}
	ms.kvMu.RUnlock()
	sort.Slice(out, func(i, j int) bool {
		if !out[i].UpdatedAt.Equal(out[j].UpdatedAt) {
			return out[i].UpdatedAt.After(out[j].UpdatedAt)
		}
		return out[i].Key < out[j].Key
	})
	return out
}

// CountKVByNamespace 统计指定命名空间下未过期的 KV 条目数量（零拷贝）。
func (ms *MemStore) CountKVByNamespace(ns, accountID string) int {
	now := time.Now()
	ms.kvMu.RLock()
	cnt := 0
	for k, entry := range ms.kvs {
		if k.Namespace != ns {
			continue
		}
		if accountID != "" && k.AccountID != accountID {
			continue
		}
		if entry.ExpiresAt != nil && !now.Before(*entry.ExpiresAt) {
			continue
		}
		cnt++
	}
	ms.kvMu.RUnlock()
	return cnt
}

// KVGet 读取未过期的 KV 条目副本。
func (ms *MemStore) KVGet(ns, accountID, key string) (*KVEntry, bool) {
	k := KVKey{Namespace: ns, AccountID: accountID, Key: key}
	now := time.Now()

	ms.kvMu.RLock()
	entry, ok := ms.kvs[k]
	ms.kvMu.RUnlock()
	if !ok {
		return nil, false
	}
	if entry.ExpiresAt != nil && !now.Before(*entry.ExpiresAt) {
		ms.kvMu.Lock()
		if cur, still := ms.kvs[k]; still && cur.ExpiresAt != nil && !now.Before(*cur.ExpiresAt) {
			delete(ms.kvs, k)
		}
		ms.kvMu.Unlock()
		return nil, false
	}
	return cloneKV(entry), true
}

// KVCAS 对 (ns, accountID, key) 执行原子版本比较替换。
// - 当条目不存在或已过期时，仅 expectedVer == 0 会创建版本 1 并返回 (1, true)；否则返回 (0, false)。
// - 当条目存在且未过期时，仅 expectedVer == 当前版本 会自增版本并覆盖值；否则返回 (当前版本, false)。
func (ms *MemStore) KVCAS(ns, accountID, key string, expectedVer int64, val json.RawMessage, expiresAt *time.Time) (int64, bool) {
	k := KVKey{Namespace: ns, AccountID: accountID, Key: key}
	now := time.Now()

	ms.kvMu.Lock()
	cur, ok := ms.kvs[k]
	if ok && cur.ExpiresAt != nil && !now.Before(*cur.ExpiresAt) {
		delete(ms.kvs, k)
		cur = nil
		ok = false
	}

	if !ok {
		if expectedVer != 0 {
			ms.kvMu.Unlock()
			return 0, false
		}
		next := &KVEntry{
			Namespace: ns,
			AccountID: accountID,
			Key:       key,
			Val:       cloneRawJSON(val),
			ExpiresAt: cloneTimePtr(expiresAt),
			Version:   1,
			UpdatedAt: now,
		}
		ms.kvs[k] = next
		ms.kvMu.Unlock()

		if ms.opts.FlushFunc != nil {
			ms.dirtyMu.Lock()
			ms.dirty.KVs = append(ms.dirty.KVs, cloneKV(next))
			ms.dirtyMu.Unlock()
		}
		ms.notifyChange("kv", ns+":"+accountID+":"+key)
		return 1, true
	}

	if cur.Version != expectedVer {
		ver := cur.Version
		ms.kvMu.Unlock()
		return ver, false
	}

	newVer := cur.Version + 1
	next := &KVEntry{
		Namespace: ns,
		AccountID: accountID,
		Key:       key,
		Val:       cloneRawJSON(val),
		ExpiresAt: cloneTimePtr(expiresAt),
		Version:   newVer,
		UpdatedAt: now,
	}
	ms.kvs[k] = next
	ms.kvMu.Unlock()

	if ms.opts.FlushFunc != nil {
		ms.dirtyMu.Lock()
		ms.dirty.KVs = append(ms.dirty.KVs, cloneKV(next))
		ms.dirtyMu.Unlock()
	}
	ms.notifyChange("kv", ns+":"+accountID+":"+key)
	return newVer, true
}

// KVSet 在写锁内原子写入或覆盖一条 KV 记录（永不因 CAS 竞争丢写），并递增版本号。
func (ms *MemStore) KVSet(ns, accountID, key string, val json.RawMessage, expiresAt *time.Time) int64 {
	return ms.kvSetInternal(ns, accountID, key, val, expiresAt, 0, time.Time{}, true)
}

// HydrateKV 从数据库冷加载/热重载一条 KV 记录，绝不入脏队列也不触发 Flush。
func (ms *MemStore) HydrateKV(kv *KVEntry) {
	if kv == nil || kv.Namespace == "" || kv.Key == "" {
		return
	}
	ms.kvSetInternal(kv.Namespace, kv.AccountID, kv.Key, kv.Val, kv.ExpiresAt, kv.Version, kv.UpdatedAt, false)
}

func (ms *MemStore) kvSetInternal(ns, accountID, key string, val json.RawMessage, expiresAt *time.Time, initialVer int64, updatedAt time.Time, markDirty bool) int64 {
	k := KVKey{Namespace: ns, AccountID: accountID, Key: key}
	now := time.Now()
	if updatedAt.IsZero() {
		updatedAt = now
	}

	ms.kvMu.Lock()
	var nextVer int64 = 1
	if !markDirty && initialVer > 0 {
		nextVer = initialVer
	} else if cur, ok := ms.kvs[k]; ok {
		if cur.ExpiresAt == nil || now.Before(*cur.ExpiresAt) {
			nextVer = cur.Version + 1
		}
	} else if initialVer > 0 {
		nextVer = initialVer
	}
	next := &KVEntry{
		Namespace: ns,
		AccountID: accountID,
		Key:       key,
		Val:       cloneRawJSON(val),
		ExpiresAt: cloneTimePtr(expiresAt),
		Version:   nextVer,
		UpdatedAt: updatedAt,
	}
	ms.kvs[k] = next
	ms.kvMu.Unlock()

	if markDirty && ms.opts.FlushFunc != nil {
		ms.dirtyMu.Lock()
		ms.dirty.KVs = append(ms.dirty.KVs, cloneKV(next))
		ms.dirtyMu.Unlock()
	}
	if markDirty {
		ms.notifyChange("kv", ns+":"+accountID+":"+key)
	}
	return nextVer
}

// KVDelete 删除指定 KV 条目并加入异步删除队列。
func (ms *MemStore) KVDelete(ns, accountID, key string) bool {
	k := KVKey{Namespace: ns, AccountID: accountID, Key: key}
	ms.kvMu.Lock()
	_, ok := ms.kvs[k]
	if ok {
		delete(ms.kvs, k)
	}
	ms.kvMu.Unlock()
	if !ok {
		return false
	}
	if ms.opts.FlushFunc != nil {
		ms.dirtyMu.Lock()
		ms.dirty.DeletedKVKeys = append(ms.dirty.DeletedKVKeys, k)
		ms.dirtyMu.Unlock()
	}
	ms.notifyChange("kv_delete", ns+":"+accountID+":"+key)
	return true
}

// DeleteKV 删除指定 KV 条目（KVDelete 的语义别名）并同步入脏删除队列。
func (ms *MemStore) DeleteKV(ns, accountID, key string) bool {
	return ms.KVDelete(ns, accountID, key)
}

// DeleteKVByPrefix 按命名空间、账号与键前缀批量删除 KV，并将全部删除主键入脏删除队列。
func (ms *MemStore) DeleteKVByPrefix(ns, accountID, prefix string) int {
	ms.kvMu.Lock()
	var deleted []KVKey
	for k := range ms.kvs {
		if k.Namespace == ns && k.AccountID == accountID && strings.HasPrefix(k.Key, prefix) {
			delete(ms.kvs, k)
			deleted = append(deleted, k)
		}
	}
	ms.kvMu.Unlock()
	if len(deleted) == 0 {
		return 0
	}
	if ms.opts.FlushFunc != nil {
		ms.dirtyMu.Lock()
		ms.dirty.DeletedKVKeys = append(ms.dirty.DeletedKVKeys, deleted...)
		ms.dirtyMu.Unlock()
	}
	for _, k := range deleted {
		ms.notifyChange("kv_delete", k.Namespace+":"+k.AccountID+":"+k.Key)
	}
	return len(deleted)
}

// DeleteSessionsByAccount 批量清除指定账号名下的全部会话 KV（同时兼容 account_id="" JSON 内嵌 accountId 与旧键），并入脏删除队列。
func (ms *MemStore) DeleteSessionsByAccount(accountID string) int {
	target := strings.TrimSpace(accountID)
	if target == "" {
		return 0
	}
	ms.kvMu.Lock()
	var deleted []KVKey
	for k, entry := range ms.kvs {
		if k.Namespace != "session" {
			continue
		}
		matched := k.AccountID == target
		if !matched && entry != nil && len(entry.Val) > 0 {
			var doc struct {
				AccountID string `json:"accountId"`
			}
			if json.Unmarshal(entry.Val, &doc) == nil && doc.AccountID == target {
				matched = true
			}
		}
		if matched {
			delete(ms.kvs, k)
			deleted = append(deleted, k)
		}
	}
	ms.kvMu.Unlock()
	if len(deleted) == 0 {
		return 0
	}
	if ms.opts.FlushFunc != nil {
		ms.dirtyMu.Lock()
		ms.dirty.DeletedKVKeys = append(ms.dirty.DeletedKVKeys, deleted...)
		ms.dirtyMu.Unlock()
	}
	for _, k := range deleted {
		ms.notifyChange("kv_delete", k.Namespace+":"+k.AccountID+":"+k.Key)
	}
	return len(deleted)
}

// ---------------------------------------------------------------------------
// 拷贝辅助函数（隔离并发读写突变）
// ---------------------------------------------------------------------------

func cloneRawJSON(src json.RawMessage) json.RawMessage {
	if src == nil {
		return nil
	}
	cp := make(json.RawMessage, len(src))
	copy(cp, src)
	return cp
}

func cloneTimePtr(t *time.Time) *time.Time {
	if t == nil {
		return nil
	}
	v := *t
	return &v
}

func cloneIntPtr(p *int) *int {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func cloneInt64Ptr(p *int64) *int64 {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func cloneBoolPtr(p *bool) *bool {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func cloneAccount(a *Account) *Account {
	if a == nil {
		return nil
	}
	cp := *a
	cp.Settings = cloneRawJSON(a.Settings)
	cp.Extra = cloneRawJSON(a.Extra)
	return &cp
}

func cloneDrive(d *Drive) *Drive {
	if d == nil {
		return nil
	}
	cp := *d
	cp.CategoryCIDs = cloneRawJSON(d.CategoryCIDs)
	cp.FrozenAt = cloneTimePtr(d.FrozenAt)
	cp.SpaceTotal = cloneInt64Ptr(d.SpaceTotal)
	cp.SpaceUsed = cloneInt64Ptr(d.SpaceUsed)
	cp.SpaceProbedAt = cloneTimePtr(d.SpaceProbedAt)
	cp.LifeCursor = cloneRawJSON(d.LifeCursor)
	cp.Extra = cloneRawJSON(d.Extra)
	return &cp
}

func cloneWork(w *Work) *Work {
	if w == nil {
		return nil
	}
	cp := *w
	cp.AutoAcquire = cloneBoolPtr(w.AutoAcquire)
	cp.Seasons = cloneRawJSON(w.Seasons)
	cp.Episodes = cloneRawJSON(w.Episodes)
	cp.Copies = cloneRawJSON(w.Copies)
	cp.Sources = cloneRawJSON(w.Sources)
	cp.Extra = cloneRawJSON(w.Extra)
	return &cp
}

func cloneFileNode(f *FileNode) *FileNode {
	if f == nil {
		return nil
	}
	cp := *f
	cp.ModifiedAt = cloneTimePtr(f.ModifiedAt)
	cp.TMDBID = cloneIntPtr(f.TMDBID)
	cp.SeasonNumber = cloneIntPtr(f.SeasonNumber)
	cp.EpisodeCodes = slices.Clone(f.EpisodeCodes)
	cp.OrganizedState = cloneRawJSON(f.OrganizedState)
	cp.StrmState = cloneRawJSON(f.StrmState)
	cp.ScrapeState = cloneRawJSON(f.ScrapeState)
	cp.Extra = cloneRawJSON(f.Extra)
	return &cp
}

func cloneJob(j *Job) *Job {
	if j == nil {
		return nil
	}
	cp := *j
	cp.Progress = cloneRawJSON(j.Progress)
	cp.Payload = cloneRawJSON(j.Payload)
	cp.Result = cloneRawJSON(j.Result)
	cp.Steps = cloneRawJSON(j.Steps)
	cp.NextAttemptAt = cloneTimePtr(j.NextAttemptAt)
	cp.LeaseExpiresAt = cloneTimePtr(j.LeaseExpiresAt)
	cp.FinishedAt = cloneTimePtr(j.FinishedAt)
	return &cp
}

func cloneEvent(e *Event) *Event {
	if e == nil {
		return nil
	}
	cp := *e
	cp.Payload = cloneRawJSON(e.Payload)
	return &cp
}

func cloneMessage(m *Message) *Message {
	if m == nil {
		return nil
	}
	cp := *m
	cp.Meta = cloneRawJSON(m.Meta)
	return &cp
}

func cloneKV(e *KVEntry) *KVEntry {
	if e == nil {
		return nil
	}
	cp := *e
	cp.Val = cloneRawJSON(e.Val)
	cp.ExpiresAt = cloneTimePtr(e.ExpiresAt)
	return &cp
}
