package syslog

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	defaultRetentionDays = 14
	minRetentionDays     = 1
	maxRetentionDays     = 90
	defaultMaxFileBytes  = 10 * 1024 * 1024
	defaultMaxTotalBytes = 50 * 1024 * 1024
	maxMemoryOperations  = 500
	maxMemoryErrors      = 300
	maxQueryLimit        = 500
	tailReadBytes        = 512 * 1024
	metaTailReadBytes    = 256 * 1024
	maxSingleLineTail    = 4 * 1024 * 1024
	defaultMetaMaxFiles  = 4
	defaultMetaMaxItems  = 500
	writeQueueSize       = 1024
)

// CategoryLabels 与老库完全对齐的系统日志分类中文标签。
var CategoryLabels = map[string]string{
	"auth":      "登录账号",
	"drive":     "网盘连接",
	"library":   "库管理",
	"acquire":   "资源获取",
	"settings":  "系统设置",
	"messaging": "消息机器人",
	"client":    "前端页面",
	"system":    "系统后台",
}

var logFileNameRe = regexp.MustCompile(`^(errors|operations)-(\d{4}-\d{2}-\d{2})(\.prev)?\.jsonl$`)
var dateKeyRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

// Entry 系统操作/错误日志结构，JSON 字段名与老库 SystemLogEntry 严格一致。
type Entry struct {
	ID          string         `json:"id"`
	Timestamp   string         `json:"timestamp"`
	DateKey     string         `json:"dateKey"`
	Level       string         `json:"level"`
	Category    string         `json:"category"`
	Source      string         `json:"source"`
	Action      string         `json:"action"`
	Message     string         `json:"message"`
	AccountID   string         `json:"accountId,omitempty"`
	Method      string         `json:"method,omitempty"`
	Path        string         `json:"path,omitempty"`
	StatusCode  int            `json:"statusCode,omitempty"`
	DurationMs  int64          `json:"durationMs,omitempty"`
	ErrorName   string         `json:"errorName,omitempty"`
	ErrorDigest string         `json:"errorDigest,omitempty"`
	Stack       string         `json:"stack,omitempty"`
	Context     map[string]any `json:"context,omitempty"`
}

// LogEntry 是 Entry 的别名，便于外部日志订阅钩子按统一类型引用。
type LogEntry = Entry

// Config 日志中心配置。LogDir 为空时仅保留内存环形缓冲，不写磁盘。
type Config struct {
	LogDir        string
	RetentionDays int
	MaxFileBytes  int64
	MaxTotalBytes int64
	ExtraSecrets  []string
	NowFn         func() time.Time
	SSEBroker     *SSEBroker
	OnRecord      func(Entry)
}

// QueryOptions 日志检索参数。
type QueryOptions struct {
	Scope    string // "all" | "errors"（默认 "errors"）
	Date     string // YYYY-MM-DD
	Level    string // info | warn | error
	Category string
	Query    string
	Limit    int
}

// ErrorMetaResult 近期错误/警告角标统计结果。
type ErrorMetaResult struct {
	UnreadCount       int     `json:"unreadCount"`
	LatestAt          *string `json:"latestAt"`
	LatestSummary     *string `json:"latestSummary"`
	TotalRecentErrors int     `json:"totalRecentErrors"`
}

// FileInfo 日志文件元数据。
type FileInfo struct {
	FileName  string `json:"fileName"`
	Kind      string `json:"kind"`
	DateKey   string `json:"dateKey"`
	IsRotated bool   `json:"isRotated"`
	SizeBytes int64  `json:"sizeBytes"`
	UpdatedAt string `json:"updatedAt"`
}

// Stats 今日日志运行统计与磁盘预算状态。
type Stats struct {
	LogDir              string `json:"logDir"`
	DiskEnabled         bool   `json:"diskEnabled"`
	RetentionDays       int    `json:"retentionDays"`
	TodayDateKey        string `json:"todayDateKey"`
	TodayOperationCount int    `json:"todayOperationCount"`
	TodayErrorCount     int    `json:"todayErrorCount"`
	FileCount           int    `json:"fileCount"`
	TotalSizeBytes      int64  `json:"totalSizeBytes"`
	MaxTotalBytes       int64  `json:"maxTotalBytes"`
	MaxFileBytes        int64  `json:"maxFileBytes"`
	LastWriteError      string `json:"lastWriteError"`
}

type writeTask struct {
	entry Entry
	flush chan struct{}
}

// Hub 脱敏日志中心：内存环形缓冲（500 操作 + 300 错误）+ 异步 JSONL 轮转落盘。
type Hub struct {
	logDir        string
	retentionDays int
	maxFileBytes  int64
	maxTotalBytes int64
	extraSecrets  []string
	nowFn         func() time.Time

	mu                    sync.RWMutex
	operations            []Entry
	errorsBuf             []Entry
	todayDateKey          string
	todayOperationCount   int
	todayErrorCount       int
	lastWriteError        string
	lastCleanupDateKey    string
	bytesSinceBudgetCheck int64

	chMu          sync.RWMutex
	closed        bool
	writeCh       chan writeTask
	droppedWrites atomic.Uint64

	hookMu    sync.RWMutex
	sseBroker *SSEBroker
	onRecord  func(Entry)

	wg sync.WaitGroup
}

// NewHub 创建日志中心实例；若 LogDir 非空则立即确保目录可写并启动后台落盘协程。
func NewHub(cfg Config) (*Hub, error) {
	retention := cfg.RetentionDays
	if retention <= 0 {
		retention = defaultRetentionDays
	} else if retention < minRetentionDays {
		retention = minRetentionDays
	} else if retention > maxRetentionDays {
		retention = maxRetentionDays
	}

	maxFile := cfg.MaxFileBytes
	if maxFile <= 0 {
		maxFile = defaultMaxFileBytes
	}
	maxTotal := cfg.MaxTotalBytes
	if maxTotal <= 0 {
		maxTotal = defaultMaxTotalBytes
	}
	nowFn := cfg.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}

	logDir := strings.TrimSpace(cfg.LogDir)
	if logDir != "" {
		absDir, err := filepath.Abs(logDir)
		if err != nil {
			return nil, fmt.Errorf("解析日志目录路径失败: %w", err)
		}
		if err := os.MkdirAll(absDir, 0o755); err != nil {
			return nil, fmt.Errorf("创建日志目录失败: %w", err)
		}
		logDir = absDir
	}

	secrets := make([]string, len(cfg.ExtraSecrets))
	copy(secrets, cfg.ExtraSecrets)

	h := &Hub{
		logDir:        logDir,
		retentionDays: retention,
		maxFileBytes:  maxFile,
		maxTotalBytes: maxTotal,
		extraSecrets:  secrets,
		nowFn:         nowFn,
		operations:    make([]Entry, 0, maxMemoryOperations),
		errorsBuf:     make([]Entry, 0, maxMemoryErrors),
		todayDateKey:  FormatBeijingDateKey(nowFn()),
		sseBroker:     cfg.SSEBroker,
		onRecord:      cfg.OnRecord,
	}

	if h.logDir != "" {
		h.writeCh = make(chan writeTask, writeQueueSize)
		h.wg.Add(1)
		go h.writerLoop()
	}
	return h, nil
}

func (h *Hub) writerLoop() {
	defer h.wg.Done()
	for task := range h.writeCh {
		if task.flush != nil {
			close(task.flush)
			continue
		}
		if err := h.persistEntry(task.entry); err != nil {
			h.mu.Lock()
			h.lastWriteError = redactStringWithLimit(err.Error(), 300, h.extraSecrets...)
			h.mu.Unlock()
		} else {
			h.mu.Lock()
			h.lastWriteError = ""
			h.mu.Unlock()
		}
	}
}

func (h *Hub) persistEntry(entry Entry) error {
	if err := os.MkdirAll(h.logDir, 0o755); err != nil {
		return err
	}
	raw, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	line := append(raw, '\n')
	lineBytes := int64(len(line))

	opPath := filepath.Join(h.logDir, "operations-"+entry.DateKey+".jsonl")
	rotated, err := appendWithRotation(opPath, line, h.maxFileBytes)
	if err != nil {
		return err
	}
	written := lineBytes

	if isErrorLike(entry.Level) {
		errPath := filepath.Join(h.logDir, "errors-"+entry.DateKey+".jsonl")
		errRotated, err := appendWithRotation(errPath, line, h.maxFileBytes)
		if err != nil {
			return err
		}
		if errRotated {
			rotated = true
		}
		written += lineBytes
	}

	checkThreshold := h.maxTotalBytes / 4
	if checkThreshold < 256 {
		checkThreshold = 256
	}
	if checkThreshold > 256*1024 {
		checkThreshold = 256 * 1024
	}

	h.mu.Lock()
	h.bytesSinceBudgetCheck += written
	shouldCheckBudget := rotated || h.bytesSinceBudgetCheck >= checkThreshold
	needCleanup := h.lastCleanupDateKey != entry.DateKey
	if needCleanup {
		h.lastCleanupDateKey = entry.DateKey
		shouldCheckBudget = true
	}
	h.mu.Unlock()

	if needCleanup {
		h.cleanupExpiredFiles()
	}
	if shouldCheckBudget {
		h.enforceTotalSizeBudget(entry.DateKey)
		h.mu.Lock()
		h.bytesSinceBudgetCheck = 0
		h.mu.Unlock()
	}
	return nil
}

func appendWithRotation(filePath string, line []byte, maxFileBytes int64) (bool, error) {
	rotated := false
	if st, err := os.Stat(filePath); err == nil {
		if st.Size() >= maxFileBytes {
			rotatedPath := strings.TrimSuffix(filePath, ".jsonl") + ".prev.jsonl"
			if err := os.Rename(filePath, rotatedPath); err != nil {
				return false, err
			}
			rotated = true
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return false, err
	}

	f, err := os.OpenFile(filePath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return rotated, err
	}
	defer f.Close()
	if _, err := f.Write(line); err != nil {
		return rotated, err
	}
	return rotated, nil
}

func pruningPriority(f FileInfo) int {
	switch {
	case f.Kind == "operations" && f.IsRotated:
		return 0
	case f.Kind == "operations" && !f.IsRotated:
		return 1
	case f.Kind == "errors" && f.IsRotated:
		return 2
	default:
		return 3
	}
}

func (h *Hub) enforceTotalSizeBudget(todayDateKey string) {
	files, err := h.listFilesRaw()
	if err != nil {
		return
	}
	var total int64
	for _, f := range files {
		total += f.SizeBytes
	}
	if total <= h.maxTotalBytes {
		return
	}

	evictable := make([]FileInfo, 0, len(files))
	for _, f := range files {
		if f.DateKey == todayDateKey && !f.IsRotated {
			continue
		}
		evictable = append(evictable, f)
	}
	sort.Slice(evictable, func(i, j int) bool {
		pi, pj := pruningPriority(evictable[i]), pruningPriority(evictable[j])
		if pi != pj {
			return pi < pj
		}
		if evictable[i].DateKey != evictable[j].DateKey {
			return evictable[i].DateKey < evictable[j].DateKey
		}
		return evictable[i].FileName < evictable[j].FileName
	})

	for _, target := range evictable {
		if total <= h.maxTotalBytes {
			break
		}
		if err := os.Remove(filepath.Join(h.logDir, target.FileName)); err == nil {
			total -= target.SizeBytes
		}
	}
}

func (h *Hub) cleanupExpiredFiles() {
	cutoff := h.nowFn().Add(-time.Duration(h.retentionDays) * 24 * time.Hour)
	entries, err := os.ReadDir(h.logDir)
	if err != nil {
		return
	}
	for _, de := range entries {
		if de.IsDir() {
			continue
		}
		m := logFileNameRe.FindStringSubmatch(de.Name())
		if len(m) < 3 {
			continue
		}
		endOfDay, err := time.ParseInLocation("2006-01-02 15:04:05", m[2]+" 23:59:59", beijingLocation)
		if err != nil {
			continue
		}
		if endOfDay.Before(cutoff) {
			_ = os.Remove(filepath.Join(h.logDir, de.Name()))
		}
	}
}

func isErrorLike(level string) bool {
	return level == "warn" || level == "error"
}

func isSuppressedErrorEntry(entry Entry) bool {
	return entry.Level == "warn" && entry.Category == "auth" && entry.Action == "拦截未登录访问"
}

func newEntryID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	h := hex.EncodeToString(b[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32]
}

func pushBounded(dst []Entry, item Entry, maxLen int) []Entry {
	if len(dst) < maxLen {
		return append(dst, item)
	}
	copy(dst, dst[1:])
	dst[len(dst)-1] = item
	return dst
}

// Record 脱敏并记录一条系统日志（同步写入内存环形缓冲，异步持久化至 JSONL 文件）。
func (h *Hub) Record(entry Entry) Entry {
	now := h.nowFn()
	ts := now
	if entry.Timestamp != "" {
		if parsed, err := time.Parse(time.RFC3339Nano, entry.Timestamp); err == nil {
			ts = parsed
		}
	}

	level := strings.ToLower(strings.TrimSpace(entry.Level))
	if level != "info" && level != "warn" && level != "error" {
		level = "info"
	}
	category := strings.TrimSpace(entry.Category)
	if _, ok := CategoryLabels[category]; !ok {
		category = "system"
	}
	source := strings.TrimSpace(entry.Source)
	if source == "" {
		source = "server"
	}
	action := redactStringWithLimit(strings.TrimSpace(entry.Action), 120, h.extraSecrets...)
	if action == "" {
		action = "系统操作"
	}
	msg := redactStringWithLimit(strings.TrimSpace(entry.Message), 2000, h.extraSecrets...)
	if msg == "" {
		msg = action
	}

	sanitized := Entry{
		ID:          newEntryID(),
		Timestamp:   ts.UTC().Format(time.RFC3339Nano),
		DateKey:     FormatBeijingDateKey(ts),
		Level:       level,
		Category:    category,
		Source:      source,
		Action:      action,
		Message:     msg,
		StatusCode:  entry.StatusCode,
		DurationMs:  maxInt64(0, entry.DurationMs),
		ErrorName:   redactStringWithLimit(entry.ErrorName, 120, h.extraSecrets...),
		ErrorDigest: redactStringWithLimit(entry.ErrorDigest, 120, h.extraSecrets...),
		Stack:       redactStringWithLimit(entry.Stack, 3000, h.extraSecrets...),
	}
	if entry.AccountID != "" {
		sanitized.AccountID = redactStringWithLimit(entry.AccountID, 120, h.extraSecrets...)
	}
	if entry.Method != "" {
		m := strings.ToUpper(entry.Method)
		if len(m) > 16 {
			m = m[:16]
		}
		sanitized.Method = m
	}
	if entry.Path != "" {
		sanitized.Path = SanitizePath(RedactString(entry.Path, h.extraSecrets...))
	}
	if len(entry.Context) > 0 {
		sanitized.Context = RedactMap(entry.Context, h.extraSecrets...)
	}

	todayKey := FormatBeijingDateKey(now)
	h.mu.Lock()
	if h.todayDateKey != todayKey {
		h.todayDateKey = todayKey
		h.todayOperationCount = 0
		h.todayErrorCount = 0
	}
	if sanitized.DateKey == h.todayDateKey {
		h.todayOperationCount++
		if isErrorLike(sanitized.Level) {
			h.todayErrorCount++
		}
	}
	h.operations = pushBounded(h.operations, sanitized, maxMemoryOperations)
	if isErrorLike(sanitized.Level) {
		h.errorsBuf = pushBounded(h.errorsBuf, sanitized, maxMemoryErrors)
	}
	h.mu.Unlock()

	h.chMu.RLock()
	if !h.closed && h.writeCh != nil {
		select {
		case h.writeCh <- writeTask{entry: sanitized}:
		default:
			h.droppedWrites.Add(1)
		}
	}
	h.chMu.RUnlock()

	h.hookMu.RLock()
	broker := h.sseBroker
	onRec := h.onRecord
	h.hookMu.RUnlock()
	if broker != nil {
		broker.Publish(Event{
			ID:        sanitized.ID,
			Type:      "log",
			AccountID: sanitized.AccountID,
			Payload:   sanitized,
			Timestamp: sanitized.Timestamp,
		})
	}
	if onRec != nil {
		onRec(sanitized)
	}
	return sanitized
}

// SetSSEBroker 并发安全地绑定或解绑实时日志 SSE 推送总线。
func (h *Hub) SetSSEBroker(b *SSEBroker) {
	if h == nil {
		return
	}
	h.hookMu.Lock()
	h.sseBroker = b
	h.hookMu.Unlock()
}

// SetOnRecord 并发安全地注册单条日志记录后的同步回调钩子。
func (h *Hub) SetOnRecord(fn func(Entry)) {
	if h == nil {
		return
	}
	h.hookMu.Lock()
	h.onRecord = fn
	h.hookMu.Unlock()
}

// DroppedWrites 返回因异步写盘队列满而被非阻塞丢弃的日志条数。
func (h *Hub) DroppedWrites() uint64 {
	if h == nil {
		return 0
	}
	return h.droppedWrites.Load()
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

// Flush 等待当前队列中所有已入队的日志完成落盘（非阻塞入队，避免在队列拥堵或关闭竞态下阻塞/panic）。
func (h *Hub) Flush() error {
	done := make(chan struct{})
	h.chMu.RLock()
	if h.closed || h.writeCh == nil {
		h.chMu.RUnlock()
		return nil
	}
	enqueued := false
	select {
	case h.writeCh <- writeTask{flush: done}:
		enqueued = true
	default:
		h.droppedWrites.Add(1)
	}
	h.chMu.RUnlock()
	if !enqueued {
		return errors.New("日志写盘队列已满，跳过本次同步刷新")
	}
	<-done
	return nil
}

// Close 停止接受新落盘任务并等待后台写盘协程完整退出。
func (h *Hub) Close() error {
	h.chMu.Lock()
	if h.closed {
		h.chMu.Unlock()
		return nil
	}
	h.closed = true
	ch := h.writeCh
	if ch != nil {
		close(ch)
	}
	h.chMu.Unlock()
	if ch != nil {
		h.wg.Wait()
	}
	return nil
}

func (h *Hub) listFilesRaw() ([]FileInfo, error) {
	if h.logDir == "" {
		return nil, nil
	}
	entries, err := os.ReadDir(h.logDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	files := make([]FileInfo, 0, len(entries))
	for _, de := range entries {
		if de.IsDir() {
			continue
		}
		m := logFileNameRe.FindStringSubmatch(de.Name())
		if len(m) < 3 {
			continue
		}
		st, err := de.Info()
		if err != nil {
			continue
		}
		files = append(files, FileInfo{
			FileName:  de.Name(),
			Kind:      m[1],
			DateKey:   m[2],
			IsRotated: len(m) >= 4 && m[3] != "",
			SizeBytes: st.Size(),
			UpdatedAt: st.ModTime().UTC().Format(time.RFC3339Nano),
		})
	}
	return files, nil
}

// ListFiles 按日期倒序、错误优先、主文件优先返回日志文件清单。
func (h *Hub) ListFiles() ([]FileInfo, error) {
	files, err := h.listFilesRaw()
	if err != nil {
		return nil, err
	}
	sort.Slice(files, func(i, j int) bool {
		if files[i].DateKey != files[j].DateKey {
			return files[i].DateKey > files[j].DateKey
		}
		if files[i].Kind != files[j].Kind {
			return files[i].Kind == "errors"
		}
		if files[i].IsRotated != files[j].IsRotated {
			return !files[i].IsRotated
		}
		return files[i].FileName < files[j].FileName
	})
	return files, nil
}

// ReadFileForDownload 安全读取白名单格式的日志文件用于下载。
func (h *Hub) ReadFileForDownload(fileName string) ([]byte, error) {
	if !logFileNameRe.MatchString(fileName) {
		return nil, errors.New("非法日志文件名")
	}
	if h.logDir == "" {
		return nil, os.ErrNotExist
	}
	fullPath := filepath.Join(h.logDir, fileName)
	if filepath.Dir(fullPath) != h.logDir {
		return nil, errors.New("非法日志文件路径")
	}
	return os.ReadFile(fullPath)
}

func readTailLines(filePath string, maxBytes int64) []string {
	f, err := os.Open(filePath)
	if err != nil {
		return nil
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.Size() <= 0 {
		return nil
	}
	hardCap := maxBytes
	if hardCap < maxSingleLineTail {
		hardCap = maxSingleLineTail
	}
	if hardCap > st.Size() {
		hardCap = st.Size()
	}
	window := maxBytes
	if window > st.Size() {
		window = st.Size()
	}

	for {
		offset := st.Size() - window
		hasPrev := offset > 0
		readOffset := offset
		readLen := window
		if hasPrev {
			readOffset--
			readLen++
		}
		buf := make([]byte, readLen)
		n, err := f.ReadAt(buf, readOffset)
		if err != nil && !errors.Is(err, io.EOF) {
			return nil
		}
		if n <= 0 {
			return nil
		}
		startsAtBoundary := !hasPrev || buf[0] == '\n'
		slice := buf[:n]
		if hasPrev {
			slice = buf[1:n]
		}
		lines := strings.Split(string(slice), "\n")
		if startsAtBoundary {
			return filterNonEmptyLines(lines)
		}
		nonEmpty := filterNonEmptyLines(lines)
		if len(nonEmpty) <= 1 {
			if len(nonEmpty) == 1 && parseEntryLine(nonEmpty[0]) != nil {
				return nonEmpty
			}
			if window < hardCap {
				window *= 2
				if window > hardCap {
					window = hardCap
				}
				continue
			}
			if len(nonEmpty) == 1 && parseEntryLine(nonEmpty[0]) != nil {
				return nonEmpty
			}
			return nil
		}
		if strings.TrimSpace(lines[0]) == "" || parseEntryLine(lines[0]) == nil {
			lines = lines[1:]
		}
		return filterNonEmptyLines(lines)
	}
}

func filterNonEmptyLines(lines []string) []string {
	out := make([]string, 0, len(lines))
	for _, l := range lines {
		l = strings.TrimRight(l, "\r")
		if strings.TrimSpace(l) != "" {
			out = append(out, l)
		}
	}
	return out
}

func parseEntryLine(line string) *Entry {
	var e Entry
	if err := json.Unmarshal([]byte(line), &e); err != nil {
		return nil
	}
	if e.ID == "" || e.Timestamp == "" || e.Message == "" {
		return nil
	}
	if e.Level != "info" && e.Level != "warn" && e.Level != "error" {
		return nil
	}
	if _, ok := CategoryLabels[e.Category]; !ok {
		e.Category = "system"
	}
	return &e
}

// Query 有界合并内存环形缓冲与磁盘 JSONL 尾读结果，按时间倒序返回。
func (h *Hub) Query(opts QueryOptions) ([]Entry, error) {
	scope := "errors"
	if opts.Scope == "all" {
		scope = "all"
	}
	limit := opts.Limit
	if limit <= 0 {
		limit = 100
	} else if limit > maxQueryLimit {
		limit = maxQueryLimit
	}
	dateFilter := ""
	if dateKeyRe.MatchString(strings.TrimSpace(opts.Date)) {
		dateFilter = strings.TrimSpace(opts.Date)
	}
	keyword := strings.ToLower(strings.TrimSpace(opts.Query))

	byID := make(map[string]Entry)

	if h.logDir != "" {
		allFiles, err := h.ListFiles()
		if err != nil {
			return nil, err
		}
		targetKind := "errors"
		if scope == "all" {
			targetKind = "operations"
		}
		candidates := make([]FileInfo, 0, len(allFiles))
		for _, f := range allFiles {
			if f.Kind == targetKind && (dateFilter == "" || f.DateKey == dateFilter) {
				candidates = append(candidates, f)
			}
		}
		if dateFilter == "" && len(candidates) > 4 {
			candidates = candidates[:4]
		}
		for _, f := range candidates {
			lines := readTailLines(filepath.Join(h.logDir, f.FileName), tailReadBytes)
			for _, l := range lines {
				if e := parseEntryLine(l); e != nil {
					byID[e.ID] = *e
				}
			}
		}
	}

	h.mu.RLock()
	var mem []Entry
	if scope == "errors" {
		mem = append(mem, h.errorsBuf...)
	} else {
		mem = append(mem, h.operations...)
	}
	h.mu.RUnlock()

	for _, e := range mem {
		byID[e.ID] = e
	}

	filtered := make([]Entry, 0, len(byID))
	for _, e := range byID {
		if scope == "errors" && (!isErrorLike(e.Level) || isSuppressedErrorEntry(e)) {
			continue
		}
		if dateFilter != "" && e.DateKey != dateFilter {
			continue
		}
		if opts.Level != "" && e.Level != opts.Level {
			continue
		}
		if opts.Category != "" && e.Category != opts.Category {
			continue
		}
		if keyword != "" {
			statusText := ""
			if e.StatusCode != 0 {
				statusText = fmt.Sprintf("%d", e.StatusCode)
			}
			haystack := strings.ToLower(strings.Join([]string{
				e.Action,
				e.Message,
				e.Path,
				e.Method,
				e.ErrorName,
				e.ErrorDigest,
				e.Category,
				CategoryLabels[e.Category],
				e.Source,
				statusText,
			}, " "))
			if !strings.Contains(haystack, keyword) {
				continue
			}
		}
		filtered = append(filtered, e)
	}

	sort.Slice(filtered, func(i, j int) bool {
		ti, _ := time.Parse(time.RFC3339Nano, filtered[i].Timestamp)
		tj, _ := time.Parse(time.RFC3339Nano, filtered[j].Timestamp)
		if !ti.Equal(tj) {
			return ti.After(tj)
		}
		return filtered[i].ID > filtered[j].ID
	})

	if len(filtered) > limit {
		filtered = filtered[:limit]
	}
	return filtered, nil
}

func summarizeErrorEntry(e Entry) string {
	action := strings.TrimSpace(e.Action)
	msg := strings.Join(strings.Fields(e.Message), " ")
	combined := msg
	if action != "" && msg != "" && msg != action {
		combined = action + "：" + msg
	} else if combined == "" {
		if action != "" {
			combined = action
		} else {
			combined = "系统异常"
		}
	}
	runes := []rune(combined)
	if len(runes) > 160 {
		return string(runes[:159]) + "…"
	}
	return combined
}

// ErrorMeta 轻量统计近期错误/警告未读元数据。
func (h *Hub) ErrorMeta(lastSeenISO string) (ErrorMetaResult, error) {
	byID := make(map[string]Entry)
	if h.logDir != "" {
		allFiles, err := h.ListFiles()
		if err != nil {
			return ErrorMetaResult{}, err
		}
		count := 0
		for _, f := range allFiles {
			if f.Kind != "errors" {
				continue
			}
			lines := readTailLines(filepath.Join(h.logDir, f.FileName), metaTailReadBytes)
			for _, l := range lines {
				if e := parseEntryLine(l); e != nil && isErrorLike(e.Level) && !isSuppressedErrorEntry(*e) {
					byID[e.ID] = *e
				}
			}
			count++
			if count >= defaultMetaMaxFiles {
				break
			}
		}
	}

	h.mu.RLock()
	for _, e := range h.errorsBuf {
		if isErrorLike(e.Level) && !isSuppressedErrorEntry(e) {
			byID[e.ID] = e
		}
	}
	h.mu.RUnlock()

	type datedEntry struct {
		entry Entry
		ts    time.Time
	}
	valid := make([]datedEntry, 0, len(byID))
	for _, e := range byID {
		t, err := time.Parse(time.RFC3339Nano, e.Timestamp)
		if err != nil {
			continue
		}
		valid = append(valid, datedEntry{entry: e, ts: t})
	}
	sort.Slice(valid, func(i, j int) bool {
		if !valid[i].ts.Equal(valid[j].ts) {
			return valid[i].ts.After(valid[j].ts)
		}
		return valid[i].entry.ID > valid[j].entry.ID
	})
	if len(valid) > defaultMetaMaxItems {
		valid = valid[:defaultMetaMaxItems]
	}
	if len(valid) == 0 {
		return ErrorMetaResult{}, nil
	}

	latest := valid[0].entry
	latestAt := latest.Timestamp
	summary := summarizeErrorEntry(latest)

	unread := len(valid)
	if trimmed := strings.TrimSpace(lastSeenISO); trimmed != "" {
		if since, err := time.Parse(time.RFC3339Nano, trimmed); err == nil {
			unread = 0
			for _, item := range valid {
				if item.ts.After(since) {
					unread++
				}
			}
		}
	}

	return ErrorMetaResult{
		UnreadCount:       unread,
		LatestAt:          &latestAt,
		LatestSummary:     &summary,
		TotalRecentErrors: len(valid),
	}, nil
}

// TodayStats 返回今日操作/错误计数与磁盘容量状态。
func (h *Hub) TodayStats() Stats {
	todayKey := FormatBeijingDateKey(h.nowFn())
	h.mu.Lock()
	if h.todayDateKey != todayKey {
		h.todayDateKey = todayKey
		h.todayOperationCount = 0
		h.todayErrorCount = 0
	}
	opCount := h.todayOperationCount
	errCount := h.todayErrorCount
	lastErr := h.lastWriteError
	h.mu.Unlock()

	files, _ := h.listFilesRaw()
	var totalBytes int64
	for _, f := range files {
		totalBytes += f.SizeBytes
	}

	return Stats{
		LogDir:              h.logDir,
		DiskEnabled:         h.logDir != "",
		RetentionDays:       h.retentionDays,
		TodayDateKey:        todayKey,
		TodayOperationCount: opCount,
		TodayErrorCount:     errCount,
		FileCount:           len(files),
		TotalSizeBytes:      totalBytes,
		MaxTotalBytes:       h.maxTotalBytes,
		MaxFileBytes:        h.maxFileBytes,
		LastWriteError:      lastErr,
	}
}
