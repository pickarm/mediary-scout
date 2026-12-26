package scheduler

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func TestSchedulerFastWakeLatency(t *testing.T) {
	sc := New(Options{})
	fired := make(chan time.Time, 1)
	if err := sc.RegisterJob(JobSpec{
		Kind: "acquire",
		Mode: ModeEvent,
		Run: func(ctx context.Context) error {
			select {
			case fired <- time.Now():
			default:
			}
			return nil
		},
	}); err != nil {
		t.Fatalf("注册任务失败: %v", err)
	}
	if err := sc.Start(context.Background()); err != nil {
		t.Fatalf("启动调度器失败: %v", err)
	}
	defer sc.Stop()

	start := time.Now()
	if !sc.Wake("acquire") {
		t.Fatal("Wake 应返回 true")
	}
	wakeCost := time.Since(start)
	if wakeCost > 100*time.Microsecond {
		t.Fatalf("Wake 热路径耗时过高: %v", wakeCost)
	}

	select {
	case doneAt := <-fired:
		latency := doneAt.Sub(start)
		if latency >= time.Millisecond {
			t.Logf("唤醒到执行耗时: %v（通常应 <1ms）", latency)
		}
	case <-time.After(100 * time.Millisecond):
		t.Fatal("任务未被即时唤醒")
	}
}

func TestSchedulerRehearsalHoldAndBackoff(t *testing.T) {
	var hold atomic.Bool
	hold.Store(true)
	var runs atomic.Int32

	sc := New(Options{
		RehearsalMode: true,
		IsHoldActive:  func() bool { return hold.Load() },
	})
	_ = sc.RegisterJob(JobSpec{
		Kind:        "unsafe_write",
		Mode:        ModeEvent,
		RehearsalOK: false,
		Run: func(ctx context.Context) error {
			runs.Add(1)
			return nil
		},
	})
	_ = sc.RegisterJob(JobSpec{
		Kind:        "safe_job",
		Mode:        ModeEvent,
		RehearsalOK: true,
		MinBackoff:  20 * time.Millisecond,
		MaxBackoff:  60 * time.Millisecond,
		Run: func(ctx context.Context) error {
			n := runs.Add(1)
			if n == 1 {
				return errors.New("模拟瞬时失败")
			}
			return nil
		},
	})

	if err := sc.Start(context.Background()); err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	defer sc.Stop()

	sc.Wake("unsafe_write")
	sc.Wake("safe_job")
	time.Sleep(30 * time.Millisecond)
	if runs.Load() != 0 {
		t.Fatalf("暂停窗口或演练模式下不应执行任务，runs=%d", runs.Load())
	}

	// 解除暂停后再次唤醒，safe_job 首次失败后按退避自动重试成功
	hold.Store(false)
	sc.Wake("safe_job")
	time.Sleep(80 * time.Millisecond)
	if runs.Load() != 2 {
		t.Fatalf("预期 safe_job 失败后退避重试共执行 2 次，实际=%d", runs.Load())
	}

	var unsafeSkip, safeFails int64
	for _, st := range sc.Status() {
		if st.Kind == "unsafe_write" {
			unsafeSkip = st.SkipCount
		}
		if st.Kind == "safe_job" {
			safeFails = st.FailCount
		}
	}
	if unsafeSkip == 0 || safeFails != 1 {
		t.Fatalf("状态统计异常: unsafeSkip=%d safeFails=%d", unsafeSkip, safeFails)
	}
}
