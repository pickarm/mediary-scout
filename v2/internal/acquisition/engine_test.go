package acquisition

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestRankCandidatesZeroLLMDeterministic(t *testing.T) {
	cands := []Candidate{
		{ID: "1", Title: "三体.S01E01.720p.HDTV.x264", URL: "https://115.com/s/low", SizeBytes: 500_000_000},
		{ID: "2", Title: "三体.S01E01.2160p.WEB-DL.DV.HDR.DDP5.1-CMCT.chs", URL: "https://115.com/s/best", SizeBytes: 4_000_000_000},
		{ID: "dead", Title: "三体.S01E01.4320p.CMCT", URL: "https://115.com/s/dead"},
	}
	dead := NewDeadLinkTracker()
	now := time.Now()
	dead.Record("https://115.com/s/dead", "已失效", false, 24*time.Hour, now)

	ranked, needAI := RankCandidates(cands, 1, []int{1}, SelectionPreference{
		PreferHDR:         true,
		PreferDolbyVision: true,
		PreferChineseSub:  true,
		PreferPTGroup:     true,
	}, dead, now, true)

	if len(ranked) != 2 {
		t.Fatalf("应过滤死链剩余 2 条，实际 %d", len(ranked))
	}
	if ranked[0].ID != "2" {
		t.Fatalf("最高分应为 4K DV HDR PT 官组候选 2，实际 %s", ranked[0].ID)
	}
	if needAI {
		t.Fatalf("差距显著时应零大模型直接拍板")
	}
}

func TestTransferFilterAndOldVersionProtection(t *testing.T) {
	v := FilterTransferFile("宣传片.广告.mp4", 10*1024*1024, TransferFilter{
		Enabled:      true,
		MinSizeBytes: 100 * 1024 * 1024,
		ExcludeWords: []string{"广告", "sample"},
	})
	if v.Allowed {
		t.Fatalf("命中排除词文件应被硬拦截")
	}

	if prot, _ := ShouldProtectOldVersion("Show.S01E01.1080p-CMCT.mkv", nil); !prot {
		t.Fatalf("PT 官组旧文件必须受保护禁止自动删旧")
	}
	if prot, _ := ShouldProtectOldVersion("Show.S01E01.1080p.mkv", []string{"简中特效字幕 ASS"}); !prot {
		t.Fatalf("含特效/ASS 字幕流旧文件必须受保护禁止自动删旧")
	}
	if prot, _ := ShouldProtectOldVersion("Show.S01E01.720p.mkv", []string{"English SRT"}); prot {
		t.Fatalf("普通低清 SRT 旧文件不应误保护")
	}
	if code := ExtractShareCode("链接: https://pan.quark.cn/s/abc 提取码: xy98"); code != "xy98" {
		t.Fatalf("提取码解析错误: %q", code)
	}
}

func TestDriveMutexSerializesSameDrive(t *testing.T) {
	dm := NewDriveMutex()
	inFlight := 0
	maxInFlight := 0
	done := make(chan struct{}, 2)
	for i := 0; i < 2; i++ {
		go func() {
			_ = dm.WithLock(context.Background(), "drv_1", func() error {
				inFlight++
				if inFlight > maxInFlight {
					maxInFlight = inFlight
				}
				time.Sleep(15 * time.Millisecond)
				inFlight--
				return nil
			})
			done <- struct{}{}
		}()
	}
	<-done
	<-done
	if maxInFlight != 1 {
		t.Fatalf("同一网盘并发写数量必须为 1，实际 %d", maxInFlight)
	}
}

func TestDriveMutexRespectsContextCancel(t *testing.T) {
	dm := NewDriveMutex()
	acquired := make(chan struct{})
	release := make(chan struct{})
	holderDone := make(chan struct{})

	go func() {
		defer close(holderDone)
		_ = dm.WithLock(context.Background(), "drv_busy", func() error {
			close(acquired)
			<-release
			return nil
		})
	}()

	<-acquired
	waitCtx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()

	start := time.Now()
	err := dm.WithLock(waitCtx, "drv_busy", func() error {
		t.Error("等待超时后绝不应执行回调函数")
		return nil
	})
	elapsed := time.Since(start)
	close(release)
	<-holderDone

	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("等待锁期间超时必须返回 context.DeadlineExceeded，实际 err=%v", err)
	}
	if elapsed > 500*time.Millisecond {
		t.Fatalf("等待锁取消响应过慢：%v", elapsed)
	}
}

func TestShouldProtectOldVersionSubtitleWordBoundary(t *testing.T) {
	// 普通含 ass/ssa 子串的英文单词绝不能被误判为特效字幕保护
	falsePositives := [][]string{
		{"Classic English SRT"},
		{"Master Track"},
		{"Bass Boosted Commentary"},
		{"Ambassador Forced"},
		{"Assassin Sub"},
	}
	for _, subs := range falsePositives {
		if prot, reason := ShouldProtectOldVersion("Movie.2024.720p.mkv", subs); prot {
			t.Fatalf("普通字幕名 %v 不应误触发 ASS/SSA 保护，实际 reason=%s", subs, reason)
		}
	}

	// 真实 ASS/SSA/特效字幕必须准确命中
	truePositives := [][]string{
		{"zh.ass"},
		{"双语特效.ssa"},
		{"Chinese ASS"},
		{"SSA"},
		{"双语ASS"},
		{"简繁特效"},
	}
	for _, subs := range truePositives {
		if prot, _ := ShouldProtectOldVersion("Movie.2024.720p.mkv", subs); !prot {
			t.Fatalf("特效/ASS/SSA 字幕 %v 必须触发保护禁止自动删旧", subs)
		}
	}
}
