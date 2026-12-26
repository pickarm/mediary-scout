package scheduler

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// TriggerMode 任务触发模式。
type TriggerMode string

const (
	ModeEvent    TriggerMode = "event"    // 仅由内存通道事件唤醒
	ModeInterval TriggerMode = "interval" // 固定周期触发 + 可事件唤醒
	ModeDaily    TriggerMode = "daily"    // 每日北京时间指定时分触发 + 可事件唤醒
	ModeManual   TriggerMode = "manual"   // 仅手动 Wake 触发
)

var defaultLocation = time.FixedZone("CST", 8*3600)

// JobSpec 调度任务注册声明。
type JobSpec struct {
	Kind           string
	Mode           TriggerMode
	Interval       time.Duration
	DailyHour      int
	DailyMinute    int
	MaxConcurrency int
	MinBackoff     time.Duration
	MaxBackoff     time.Duration
	RehearsalOK    bool
	Run            func(ctx context.Context) error
}

// JobStatus 调度任务实时状态快照。
type JobStatus struct {
	Kind         string      `json:"kind"`
	Mode         TriggerMode `json:"mode"`
	Running      int64       `json:"running"`
	RunCount     int64       `json:"runCount"`
	FailCount    int64       `json:"failCount"`
	SkipCount    int64       `json:"skipCount"`
	WakeCount    int64       `json:"wakeCount"`
	LastRunAt    *time.Time  `json:"lastRunAt,omitempty"`
	LastDoneAt   *time.Time  `json:"lastDoneAt,omitempty"`
	LastDuration int64       `json:"lastDurationMs"`
	LastError    string      `json:"lastError,omitempty"`
	LastSkip     string      `json:"lastSkipReason,omitempty"`
	NextBackoff  int64       `json:"nextBackoffMs"`
	RehearsalOK  bool        `json:"rehearsalOk"`
}

// Options 调度器运行配置。
type Options struct {
	RehearsalMode bool
	IsHoldActive  func() bool
	OnRun         func(kind string, dur time.Duration, err error)
	OnError       func(kind string, err error)
	Location      *time.Location
}

type jobEntry struct {
	spec     JobSpec
	wakeCh   chan struct{}
	rearmCh  chan struct{}
	pending  atomic.Bool
	sem      chan struct{}
	stateMu  sync.RWMutex
	running  atomic.Int64
	runs     atomic.Int64
	fails    atomic.Int64
	skips    atomic.Int64
	wakes    atomic.Int64
	consec   atomic.Int64
	lastDur  atomic.Int64
	backoff  atomic.Int64
	lastRun  time.Time
	lastDone time.Time
	lastErr  string
	lastSkip string
}

// Scheduler 无锁内存通道事件唤醒调度内核（替代多个高频轮询定时器）。
// Wake 热路径通过 atomic.Pointer 读取只读路由表并向容量为 1 的 channel 非阻塞投递，零 mutex 竞争。
type Scheduler struct {
	opts Options

	regMu   sync.Mutex
	jobs    map[string]*jobEntry
	fastMap atomic.Pointer[map[string]*jobEntry]

	lifecycleMu sync.Mutex
	started     bool
	cancel      context.CancelFunc
	wg          sync.WaitGroup
}

// New 创建调度器实例。
func New(opts Options) *Scheduler {
	if opts.Location == nil {
		opts.Location = defaultLocation
	}
	empty := make(map[string]*jobEntry)
	s := &Scheduler{
		opts: opts,
		jobs: make(map[string]*jobEntry),
	}
	s.fastMap.Store(&empty)
	return s
}

// RegisterJob 注册调度任务（若调度器已启动，则立即启动该任务协调协程）。
func (s *Scheduler) RegisterJob(spec JobSpec) error {
	if spec.Kind == "" {
		return errors.New("调度任务 kind 不能为空")
	}
	if spec.Run == nil {
		return fmt.Errorf("调度任务 %q 缺少执行函数 Run", spec.Kind)
	}
	switch spec.Mode {
	case ModeEvent, ModeInterval, ModeDaily, ModeManual:
	case "":
		spec.Mode = ModeEvent
	default:
		return fmt.Errorf("调度任务 %q 使用了未知触发模式 %q", spec.Kind, spec.Mode)
	}
	if spec.Mode == ModeInterval && spec.Interval <= 0 {
		return fmt.Errorf("周期任务 %q 必须设置大于 0 的 Interval", spec.Kind)
	}
	if spec.Mode == ModeDaily && (spec.DailyHour < 0 || spec.DailyHour > 23 || spec.DailyMinute < 0 || spec.DailyMinute > 59) {
		return fmt.Errorf("每日任务 %q 的时分超出范围 (%02d:%02d)", spec.Kind, spec.DailyHour, spec.DailyMinute)
	}
	if spec.MaxConcurrency <= 0 {
		spec.MaxConcurrency = 1
	}
	if spec.MinBackoff < 0 {
		spec.MinBackoff = 0
	}
	if spec.MaxBackoff < spec.MinBackoff {
		spec.MaxBackoff = spec.MinBackoff
	}

	s.lifecycleMu.Lock()
	if s.started {
		s.lifecycleMu.Unlock()
		return errors.New("调度器已启动，不支持运行中动态注册新任务")
	}

	entry := &jobEntry{
		spec:    spec,
		wakeCh:  make(chan struct{}, 1),
		rearmCh: make(chan struct{}, 1),
		sem:     make(chan struct{}, spec.MaxConcurrency),
	}

	s.regMu.Lock()
	if _, exists := s.jobs[spec.Kind]; exists {
		s.regMu.Unlock()
		s.lifecycleMu.Unlock()
		return fmt.Errorf("调度任务 %q 已存在", spec.Kind)
	}
	s.jobs[spec.Kind] = entry
	snapshot := make(map[string]*jobEntry, len(s.jobs))
	for k, v := range s.jobs {
		snapshot[k] = v
	}
	s.fastMap.Store(&snapshot)
	s.regMu.Unlock()
	s.lifecycleMu.Unlock()
	return nil
}

// Wake 无锁非阻塞唤醒指定任务（<2µs）；若任务正在运行会保留 pending 标记确保完成后立即补跑。
func (s *Scheduler) Wake(kind string) bool {
	m := s.fastMap.Load()
	if m == nil {
		return false
	}
	entry, ok := (*m)[kind]
	if !ok {
		return false
	}
	entry.wakes.Add(1)
	entry.pending.Store(true)
	select {
	case entry.wakeCh <- struct{}{}:
	default:
	}
	return true
}

// Start 启动所有已注册任务的协调协程。
func (s *Scheduler) Start(ctx context.Context) error {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	if s.started {
		return errors.New("调度器已在运行中")
	}
	runCtx, cancel := context.WithCancel(ctx)
	s.cancel = cancel
	s.started = true

	m := s.fastMap.Load()
	if m != nil {
		for _, entry := range *m {
			s.wg.Add(1)
			go s.runLoop(runCtx, entry)
		}
	}
	return nil
}

// Stop 取消全部任务上下文并等待活跃工作协程优雅退出。
func (s *Scheduler) Stop() {
	s.lifecycleMu.Lock()
	if !s.started {
		s.lifecycleMu.Unlock()
		return
	}
	cancel := s.cancel
	s.cancel = nil
	s.started = false
	s.lifecycleMu.Unlock()

	if cancel != nil {
		cancel()
	}
	s.wg.Wait()
}

func (s *Scheduler) nextDailyDelay(now time.Time, hour, minute int) time.Duration {
	locNow := now.In(s.opts.Location)
	target := time.Date(locNow.Year(), locNow.Month(), locNow.Day(), hour, minute, 0, 0, s.opts.Location)
	if !target.After(locNow) {
		target = target.Add(24 * time.Hour)
	}
	return target.Sub(locNow)
}

func (s *Scheduler) runLoop(ctx context.Context, entry *jobEntry) {
	defer s.wg.Done()

	var timer *time.Timer
	stopTimer := func() {
		if timer == nil {
			return
		}
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
	}
	resetTimer := func(d time.Duration) {
		if d <= 0 {
			d = time.Millisecond
		}
		if timer == nil {
			timer = time.NewTimer(d)
			return
		}
		stopTimer()
		timer.Reset(d)
	}
	defer stopTimer()

	scheduleNext := func() {
		backoff := time.Duration(entry.backoff.Load())
		if backoff > 0 {
			resetTimer(backoff)
			return
		}
		switch entry.spec.Mode {
		case ModeInterval:
			resetTimer(entry.spec.Interval)
		case ModeDaily:
			resetTimer(s.nextDailyDelay(time.Now(), entry.spec.DailyHour, entry.spec.DailyMinute))
		default:
			stopTimer()
		}
	}

	scheduleNext()

	// 启动前若已有 Wake 排队则立即消费
	if entry.pending.Load() {
		if s.dispatch(ctx, entry) {
			stopTimer()
		}
	}

	for {
		var timerC <-chan time.Time
		if timer != nil {
			timerC = timer.C
		}

		select {
		case <-ctx.Done():
			return
		case <-entry.wakeCh:
			if s.dispatch(ctx, entry) {
				stopTimer()
			} else {
				scheduleNext()
			}
		case <-entry.rearmCh:
			scheduleNext()
		case <-timerC:
			if s.dispatch(ctx, entry) {
				stopTimer()
			} else {
				scheduleNext()
			}
		}
	}
}

func (s *Scheduler) dispatch(ctx context.Context, entry *jobEntry) bool {
	if ctx.Err() != nil {
		return false
	}
	if s.opts.RehearsalMode && !entry.spec.RehearsalOK {
		entry.pending.Store(false)
		entry.skips.Add(1)
		entry.stateMu.Lock()
		entry.lastSkip = "演练模式已禁用该任务"
		entry.stateMu.Unlock()
		return false
	}
	if s.opts.IsHoldActive != nil && s.opts.IsHoldActive() {
		// 保持 pending 为 true 以便更新暂停解除后可续跑
		entry.skips.Add(1)
		entry.stateMu.Lock()
		entry.lastSkip = "系统处于更新暂停窗口"
		entry.stateMu.Unlock()
		return false
	}

	// 非阻塞获取并发令牌；若已达并发上限则保留 pending，待当前执行完后自动补跑
	select {
	case entry.sem <- struct{}{}:
	default:
		return false
	}

	entry.pending.Store(false)
	entry.running.Add(1)
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer func() {
			<-entry.sem
			entry.running.Add(-1)
			if ctx.Err() != nil {
				return
			}
			if entry.pending.Load() {
				select {
				case entry.wakeCh <- struct{}{}:
				default:
				}
				return
			}
			// 任务完成后统一按最新退避/周期重新装载定时器，避免旧退避值导致多跑一次
			select {
			case entry.rearmCh <- struct{}{}:
			default:
			}
		}()

		start := time.Now()
		entry.runs.Add(1)
		entry.stateMu.Lock()
		entry.lastRun = start
		entry.lastSkip = ""
		entry.stateMu.Unlock()

		var runErr error
		func() {
			defer func() {
				if r := recover(); r != nil {
					runErr = fmt.Errorf("任务执行触发异常中断: %v", r)
				}
			}()
			runErr = entry.spec.Run(ctx)
		}()

		done := time.Now()
		dur := done.Sub(start)
		entry.lastDur.Store(dur.Milliseconds())

		entry.stateMu.Lock()
		entry.lastDone = done
		if runErr != nil {
			entry.lastErr = runErr.Error()
		} else {
			entry.lastErr = ""
		}
		entry.stateMu.Unlock()

		if runErr != nil {
			entry.fails.Add(1)
			n := entry.consec.Add(1)
			if entry.spec.MinBackoff > 0 {
				shift := n - 1
				if shift > 16 {
					shift = 16
				}
				delay := entry.spec.MinBackoff * time.Duration(1<<shift)
				if entry.spec.MaxBackoff > 0 && (delay > entry.spec.MaxBackoff || delay <= 0) {
					delay = entry.spec.MaxBackoff
				}
				entry.backoff.Store(int64(delay))
			}
			if s.opts.OnError != nil {
				s.opts.OnError(entry.spec.Kind, runErr)
			}
		} else {
			entry.consec.Store(0)
			entry.backoff.Store(0)
		}

		if s.opts.OnRun != nil {
			s.opts.OnRun(entry.spec.Kind, dur, runErr)
		}
	}()
	return true
}

// Status 返回按 Kind 排序的所有任务实时状态快照。
func (s *Scheduler) Status() []JobStatus {
	m := s.fastMap.Load()
	if m == nil {
		return nil
	}
	keys := make([]string, 0, len(*m))
	for k := range *m {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	out := make([]JobStatus, 0, len(keys))
	for _, k := range keys {
		e := (*m)[k]
		e.stateMu.RLock()
		var lastRun, lastDone *time.Time
		if !e.lastRun.IsZero() {
			t := e.lastRun
			lastRun = &t
		}
		if !e.lastDone.IsZero() {
			t := e.lastDone
			lastDone = &t
		}
		lastErr := e.lastErr
		lastSkip := e.lastSkip
		e.stateMu.RUnlock()

		out = append(out, JobStatus{
			Kind:         e.spec.Kind,
			Mode:         e.spec.Mode,
			Running:      e.running.Load(),
			RunCount:     e.runs.Load(),
			FailCount:    e.fails.Load(),
			SkipCount:    e.skips.Load(),
			WakeCount:    e.wakes.Load(),
			LastRunAt:    lastRun,
			LastDoneAt:   lastDone,
			LastDuration: e.lastDur.Load(),
			LastError:    lastErr,
			LastSkip:     lastSkip,
			NextBackoff:  time.Duration(e.backoff.Load()).Milliseconds(),
			RehearsalOK:  e.spec.RehearsalOK,
		})
	}
	return out
}
