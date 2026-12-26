package library

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pickarm/mediary-scout/v2/internal/engine"
)

func TestTemplateRenderAndFingerprint(t *testing.T) {
	tpl := DefaultNamingTemplates()
	target, err := RenderExpectedVideoTarget(
		MediaIdentity{
			MediaType: MediaMovie,
			Title:     "沙丘2",
			Year:      2024,
			TMDBID:    693134,
		},
		"Dune.Part.Two.2024.2160p.IMAX.REMUX.DV.HDR10+.HEVC.TrueHD.Atmos-CHD.mkv",
		tpl,
		"",
	)
	if err != nil {
		t.Fatalf("渲染电影目标路径失败: %v", err)
	}
	if target.RelativeDir != "沙丘2 (2024) [tmdbid=693134]" {
		t.Fatalf("电影目录渲染不符: %q", target.RelativeDir)
	}
	for _, want := range []string{"沙丘2 (2024)", "2160p", "IMAX", "REMUX", "DV.HDR10+", "HEVC", "TrueHD.Atmos", "-CHD.mkv"} {
		if !strings.Contains(target.FileName, want) {
			t.Fatalf("电影文件名 %q 缺少预期标签 %q", target.FileName, want)
		}
	}

	// 验证 {group} 别名与 {season:02}/{episode:02} 补零及可选组折叠。
	custom, err := PreviewTemplate("{title} - S{season:02}E{episode:02}{{ [{resolution}]}}{{ ({edition})}}{{-{group}}}{ext}", NamingValues{
		Title:        "繁花",
		Season:       1,
		Episode:      3,
		Resolution:   "2160p",
		ReleaseGroup: "CMCT",
		Ext:          ".MKV",
	})
	if err != nil {
		t.Fatalf("预览自定义模板失败: %v", err)
	}
	if custom != "繁花 - S01E03 [2160p]-CMCT.MKV" {
		t.Fatalf("自定义模板渲染结果不符: %q", custom)
	}

	// 验证环境特征指纹稳定性与变更敏感性。
	fp1 := TemplateFingerprint(tpl)
	fp2 := TemplateFingerprint(DefaultNamingTemplates())
	if fp1 != fp2 || len(fp1) != 16 {
		t.Fatalf("相同模板指纹应稳定为 16 位十六进制: %q vs %q", fp1, fp2)
	}
	modified := DefaultNamingTemplates()
	modified.SeasonDirectory = "第{season:02}季"
	if TemplateFingerprint(modified) == fp1 {
		t.Fatal("修改模板后环境特征指纹必须变化")
	}
}

func TestPathTraversalAndSanitization(t *testing.T) {
	badTemplates := []string{
		"",
		"/etc/passwd",
		`C:\Windows\System32`,
		`foo\bar.mkv`,
		"../escape/{title}{ext}",
		"{title}/../{year}{ext}",
		"{title}/{unknownField}{ext}",
		"{title}{{ (no-field) }}{ext}",
		"{title}{ext",
		"{title}:{year}{ext}",
		"{title}..",
	}
	for _, src := range badTemplates {
		if _, err := ParseTemplate(src); err == nil {
			t.Errorf("非法模板 %q 应当被拒绝，但实际通过解析", src)
		}
	}

	// 变量里的非法字符、路径穿越和保留设备名须被安全清洗。
	out, err := PreviewTemplate("{title}/{title}{ext}", NamingValues{
		Title: `../../CON:电影?*<1>. `,
		Ext:   ".mkv",
	})
	if err != nil {
		t.Fatalf("清洗后渲染不应失败: %v", err)
	}
	if strings.Contains(out, "..") || strings.ContainsAny(out, `:*?<>|\`) {
		t.Fatalf("渲染结果仍含不安全字符: %q", out)
	}
	if got := SanitizePathSegment("COM1"); got != "_COM1" {
		t.Fatalf("Windows 保留设备名应添加下划线前缀，实际: %q", got)
	}
}

func TestDeriveSubtitlePathPreservesLangAndForced(t *testing.T) {
	cases := []struct {
		name     string
		srcVideo string
		srcSub   string
		dstVideo string
		want     string
		wantOK   bool
		wantErr  bool
	}{
		{
			name:     "保留简体与强制标记及大小写扩展名",
			srcVideo: "incoming/Dune.2024.2160p.mkv",
			srcSub:   "incoming/Dune.2024.2160p.chs.forced.SRT",
			dstVideo: "沙丘2 (2024)/沙丘2 (2024) - 2160p.mkv",
			want:     "沙丘2 (2024)/沙丘2 (2024) - 2160p.chs.forced.SRT",
			wantOK:   true,
		},
		{
			name:     "保留英文特效 ASS 字幕标记",
			srcVideo: "incoming/Show.S01E01.1080p.mp4",
			srcSub:   "incoming/Show.S01E01.1080p.eng.default.ass",
			dstVideo: "剧集 (2024)/Season 01/剧集 - S01E01.mp4",
			want:     "剧集 (2024)/Season 01/剧集 - S01E01.eng.default.ass",
			wantOK:   true,
		},
		{
			name:     "跨目录字幕不配对",
			srcVideo: "a/Movie.2024.mkv",
			srcSub:   "b/Movie.2024.chs.srt",
			dstVideo: "Movie (2024)/Movie (2024).mkv",
			wantOK:   false,
		},
		{
			name:     "主干紧接非分隔符不误配",
			srcVideo: "a/Show.S01E01.mkv",
			srcSub:   "a/Show.S01E010.chs.srt",
			dstVideo: "Show/Season 01/Show - S01E01.mkv",
			wantOK:   false,
		},
		{
			name:     "字幕后缀含路径穿越应拒绝",
			srcVideo: "a/Movie.2024.mkv",
			srcSub:   "a/Movie.2024..chs.srt",
			dstVideo: "Movie (2024)/Movie (2024).mkv",
			wantErr:  true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok, err := DeriveSubtitlePath(tc.srcVideo, tc.srcSub, tc.dstVideo)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("期望报错但未报错，got=%q", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("未预期的错误: %v", err)
			}
			if ok != tc.wantOK || got != tc.want {
				t.Fatalf("配对结果不符: got=(%q,%v), want=(%q,%v)", got, ok, tc.want, tc.wantOK)
			}
		})
	}

	info := ExtractSubtitleSuffixInfo("Dune.2024.mkv", "Dune.2024.chs.forced.ass")
	if !info.Forced || !info.Special || !slices.Contains(info.Languages, "chs") {
		t.Fatalf("字幕信息提取不完整: %+v", info)
	}
}

type fakeLister struct {
	dirs map[string][]FileFact
}

func (f fakeLister) ListDir(_ context.Context, dirID string) ([]FileFact, error) {
	return slices.Clone(f.dirs[dirID]), nil
}

func TestScanPlannerSkipsUnchangedDirectories(t *testing.T) {
	scope := Scope{AccountID: "acct_1", DriveID: "drv_1"}
	cache := engine.NewFingerprintCache(128, time.Hour)
	planner := NewScanPlanner(cache)
	lister := fakeLister{
		dirs: map[string][]FileFact{
			"root": {
				{FileID: "d1", ParentID: "root", Name: "Movies", IsDir: true},
			},
			"d1": {
				{FileID: "f1", ParentID: "d1", Name: "Dune.2024.2160p.mkv", SizeBytes: 1024, ModTime: 100},
			},
		},
	}

	cfg := ScanConfig{
		Scope:       scope,
		TaskID:      "scan_1",
		SourceRoots: []string{"root"},
		Templates:   DefaultNamingTemplates(),
	}
	g1, cp1, err := planner.Execute(context.Background(), cfg, lister)
	if err != nil {
		t.Fatalf("首次扫描失败: %v", err)
	}
	if len(g1.Files) != 1 || cp1.SkippedUnchanged != 0 || cp1.Status != "completed" {
		t.Fatalf("首次扫描统计异常: files=%d cp=%+v", len(g1.Files), cp1)
	}

	// 新任务再次扫描相同内容，应 O(1) 跳过全部未变目录。
	cfg.TaskID = "scan_2"
	g2, cp2, err := planner.Execute(context.Background(), cfg, lister)
	if err != nil {
		t.Fatalf("二次扫描失败: %v", err)
	}
	if cp2.SkippedUnchanged != 2 || len(g2.Files) != 0 {
		t.Fatalf("二次扫描应跳过 2 个未变目录，实际: skipped=%d files=%d", cp2.SkippedUnchanged, len(g2.Files))
	}

	// 目录内容变化后应自动重扫。
	lister.dirs["d1"][0].ModTime = 200
	cfg.TaskID = "scan_3"
	g3, cp3, err := planner.Execute(context.Background(), cfg, lister)
	if err != nil {
		t.Fatalf("变更后扫描失败: %v", err)
	}
	if cp3.SkippedUnchanged != 1 || len(g3.Files) != 1 {
		t.Fatalf("变更目录应重扫且根未变目录继续跳过: skipped=%d files=%d", cp3.SkippedUnchanged, len(g3.Files))
	}
}

type cancelAfterDirLister struct {
	dirs        map[string][]FileFact
	cancelAfter map[string]bool
	cancelFn    context.CancelFunc
}

func (l *cancelAfterDirLister) ListDir(_ context.Context, dirID string) ([]FileFact, error) {
	items := slices.Clone(l.dirs[dirID])
	if l.cancelAfter[dirID] && l.cancelFn != nil {
		l.cancelAfter[dirID] = false
		l.cancelFn()
	}
	return items, nil
}

func TestScanPlannerCheckpointResumePreservesDirPaths(t *testing.T) {
	scope := Scope{AccountID: "acct_resume", DriveID: "drv_resume"}
	planner := NewScanPlanner(engine.NewFingerprintCache(128, time.Hour))
	tree := map[string][]FileFact{
		"root": {{FileID: "d1", ParentID: "root", Name: "Movies", IsDir: true}},
		"d1":   {{FileID: "d2", ParentID: "d1", Name: "SciFi", IsDir: true}},
		"d2":   {{FileID: "f1", ParentID: "d2", Name: "Arrival.2016.2160p.mkv", SizeBytes: 2048, ModTime: 300}},
	}
	cfg := ScanConfig{
		Scope:       scope,
		TaskID:      "resume_task",
		SourceRoots: []string{"root"},
		Templates:   DefaultNamingTemplates(),
	}

	// 第 1 次执行：扫完 root 后立刻触发取消，校验断点持久化了 d1 的祖先路径
	ctx1, cancel1 := context.WithCancel(context.Background())
	l1 := &cancelAfterDirLister{dirs: tree, cancelAfter: map[string]bool{"root": true}, cancelFn: cancel1}
	_, cp1, err := planner.Execute(ctx1, cfg, l1)
	if !errors.Is(err, context.Canceled) || cp1.Status != "paused" {
		t.Fatalf("期望在 root 后暂停，实际 err=%v status=%s", err, cp1.Status)
	}
	if cp1.DirPaths["d1"] != "Movies" {
		t.Fatalf("断点未保存子目录祖先路径: %+v", cp1.DirPaths)
	}
	rawCP, err := json.Marshal(cp1)
	if err != nil || !strings.Contains(string(rawCP), `"dirPaths"`) {
		t.Fatalf("断点 JSON 应包含 dirPaths 字段: %s err=%v", string(rawCP), err)
	}

	// 第 2 次执行：续扫 d1 后再次取消，校验断点延续了多级路径 Movies/SciFi
	ctx2, cancel2 := context.WithCancel(context.Background())
	l2 := &cancelAfterDirLister{dirs: tree, cancelAfter: map[string]bool{"d1": true}, cancelFn: cancel2}
	_, cp2, err := planner.Execute(ctx2, cfg, l2)
	if !errors.Is(err, context.Canceled) || cp2.DirPaths["d2"] != "Movies/SciFi" {
		t.Fatalf("二次暂停断点未延续多级祖先路径: err=%v dirPaths=%+v", err, cp2.DirPaths)
	}

	// 第 3 次执行：续扫完成，发现的文件路径必须保留完整父路径
	g3, cp3, err := planner.Execute(context.Background(), cfg, fakeLister{dirs: tree})
	if err != nil || cp3.Status != "completed" {
		t.Fatalf("断点续扫完成失败: err=%v cp=%+v", err, cp3)
	}
	if len(g3.Files) != 1 || g3.Files[0].Path != "Movies/SciFi/Arrival.2016.2160p.mkv" {
		t.Fatalf("断点续扫丢失父路径，期望 Movies/SciFi/Arrival.2016.2160p.mkv，实际: %+v", g3.Files)
	}
}

func TestImportScanBatchAutoAcquireAndNoFakeRecords(t *testing.T) {
	store := NewMemoryLibraryStore()
	scope := Scope{AccountID: "acct_1", DriveID: "drv_1"}
	wantTrue := true

	// 预置一部已开启自动追更的既有作品。
	store.SeedWork(WorkRecord{
		WorkID:         "wk_existing",
		Scope:          scope,
		MediaType:      MediaTV,
		TMDBID:         99999,
		Title:          "三体",
		AutoAcquire:    true,
		ImportSource:   "acquisition",
		HasTransferLog: true,
	})

	sum, err := store.ImportScanBatch(context.Background(), []ImportItem{
		{
			Scope: scope,
			File:  FileFact{FileID: "f_new", ParentID: "src", Name: "沙丘2.2024.2160p.mkv", SizeBytes: 5000},
			Identity: MediaIdentity{
				MediaType: MediaMovie,
				TMDBID:    693134,
				Title:     "沙丘2",
				Year:      2024,
			},
			AutoAcquire: &wantTrue, // 即使调用方传入 true，扫描导入硬红线仍默认关闭。
		},
		{
			Scope: scope,
			File:  FileFact{FileID: "f_old", ParentID: "src", Name: "三体.S01E01.1080p.mkv", SizeBytes: 2000},
			Identity: MediaIdentity{
				MediaType:   MediaTV,
				TMDBID:      99999,
				Title:       "三体",
				Year:        2023,
				Season:      1,
				HasSeason:   true,
				EpisodeCode: "S01E01",
			},
		},
	})
	if err != nil {
		t.Fatalf("原子导入失败: %v", err)
	}
	if sum.CreatedWorks != 1 || sum.UpdatedWorks != 1 || sum.BoundFiles != 2 || sum.FakeAcqCreated != 0 {
		t.Fatalf("导入汇总不符: %+v", sum)
	}

	newWork, ok := store.GetWork(scope, MediaMovie, 693134)
	if !ok || newWork.AutoAcquire || newWork.ImportSource != "scan" || newWork.HasTransferLog {
		t.Fatalf("新建扫描作品违反硬红线: %+v", newWork)
	}
	existingWork, ok := store.GetWork(scope, MediaTV, 99999)
	if !ok || !existingWork.AutoAcquire || !existingWork.HasTransferLog {
		t.Fatalf("既有作品 autoAcquire 开关不应被扫描导入覆盖: %+v", existingWork)
	}
	if store.AcquisitionLogCount() != 0 {
		t.Fatalf("扫描导入绝不应产生获取/转存成功记录，实际=%d", store.AcquisitionLogCount())
	}

	// 验证原子性：含非法项时整批回滚。
	_, err = store.ImportScanBatch(context.Background(), []ImportItem{
		{
			Scope:    scope,
			File:     FileFact{FileID: "f_atomic_ok", ParentID: "src", Name: "好片.2024.mkv"},
			Identity: MediaIdentity{MediaType: MediaMovie, TMDBID: 12345, Title: "好片"},
		},
		{
			Scope:    scope,
			File:     FileFact{FileID: "f_atomic_bad", ParentID: "src", Name: "坏片.mkv"},
			Identity: MediaIdentity{MediaType: MediaMovie, TMDBID: 0, Title: ""},
		},
	})
	if err == nil {
		t.Fatal("含非法记录的导入批次必须失败")
	}
	if _, exists := store.GetBinding(scope, "f_atomic_ok"); exists {
		t.Fatal("批次失败后不得残留部分提交的绑定")
	}
}

type fakeStorage struct {
	mu               sync.Mutex
	items            map[string]StorageItem
	nextDirID        int
	renameCalls      int
	moveCalls        int
	timeoutAfterMove bool
	timeoutAfterRen  bool
	activeOps        atomic.Int32
	maxConcurrentOps atomic.Int32
}

func newFakeStorage(items ...StorageItem) *fakeStorage {
	m := make(map[string]StorageItem, len(items))
	for _, it := range items {
		m[it.FileID] = it
	}
	return &fakeStorage{items: m}
}

func (fs *fakeStorage) enter() func() {
	cur := fs.activeOps.Add(1)
	for {
		old := fs.maxConcurrentOps.Load()
		if cur <= old || fs.maxConcurrentOps.CompareAndSwap(old, cur) {
			break
		}
	}
	return func() { fs.activeOps.Add(-1) }
}

func (fs *fakeStorage) List(_ context.Context, parentID string) ([]StorageItem, error) {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	var out []StorageItem
	for _, it := range fs.items {
		if it.ParentID == parentID {
			out = append(out, it)
		}
	}
	return out, nil
}

func (fs *fakeStorage) Read(_ context.Context, fileID string, knownParentIDs []string) (*StorageItem, error) {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	it, ok := fs.items[fileID]
	if !ok {
		return nil, nil
	}
	if !slices.Contains(knownParentIDs, it.ParentID) {
		return nil, nil
	}
	cp := it
	return &cp, nil
}

func (fs *fakeStorage) CreateDir(_ context.Context, parentID, name string) (string, error) {
	defer fs.enter()()
	fs.mu.Lock()
	defer fs.mu.Unlock()
	fs.nextDirID++
	id := "dir_" + time.Now().Format("150405") + "_" + string(rune('a'+fs.nextDirID))
	fs.items[id] = StorageItem{FileID: id, ParentID: parentID, Name: name, IsDir: true}
	return id, nil
}

func (fs *fakeStorage) Rename(_ context.Context, fileID, newName string) error {
	defer fs.enter()()
	time.Sleep(5 * time.Millisecond)
	fs.mu.Lock()
	defer fs.mu.Unlock()
	fs.renameCalls++
	it := fs.items[fileID]
	it.Name = newName
	fs.items[fileID] = it
	if fs.timeoutAfterRen {
		fs.timeoutAfterRen = false
		return context.DeadlineExceeded
	}
	return nil
}

func (fs *fakeStorage) Move(_ context.Context, fileID, targetParentID string) error {
	defer fs.enter()()
	time.Sleep(5 * time.Millisecond)
	fs.mu.Lock()
	defer fs.mu.Unlock()
	fs.moveCalls++
	it := fs.items[fileID]
	it.ParentID = targetParentID
	fs.items[fileID] = it
	if fs.timeoutAfterMove {
		fs.timeoutAfterMove = false
		return context.DeadlineExceeded
	}
	return nil
}

func TestOrganizerNonDestructiveCollisionAndTimeoutReadback(t *testing.T) {
	scope := Scope{AccountID: "acct_1", DriveID: "drv_1"}
	tpl := DefaultNamingTemplates()
	tpl.MovieFile = "{title}{{ ({year})}}{ext}" // 故意简化模板制造同名碰撞以验证多版本保留

	graph := StorageGraph{
		Dirs: []DirFact{
			{DirID: "src", ParentID: "", Name: "incoming"},
			{DirID: "dst", ParentID: "", Name: "movies"},
			{DirID: "d_exist", ParentID: "dst", Name: "沙丘2 (2024) [tmdbid=693134]"},
		},
		Files: []FileFact{
			{FileID: "v_exist", ParentID: "d_exist", Name: "沙丘2 (2024).mkv", SizeBytes: 1000},
			{FileID: "v_new", ParentID: "src", Name: "Dune.Part.Two.2024.2160p.mkv", SizeBytes: 2000},
			{FileID: "s_new", ParentID: "src", Name: "Dune.Part.Two.2024.2160p.chs.forced.srt", SizeBytes: 50},
		},
	}

	plan, err := BuildOrganizePlan(OrganizePlanInput{
		Scope:       scope,
		TaskID:      "org_1",
		SourceRoots: []string{"src"},
		TargetRoots: []string{"dst"},
		Graph:       graph,
		Templates:   tpl,
		ConfirmedFiles: []AuthorizedFile{
			{
				FileFact:  graph.Files[1],
				Confirmed: true,
				Identity:  MediaIdentity{MediaType: MediaMovie, TMDBID: 693134, Title: "沙丘2", Year: 2024},
			},
		},
	})
	if err != nil {
		t.Fatalf("生成整理计划失败: %v", err)
	}
	if len(plan.Operations) != 2 {
		t.Fatalf("应生成视频与伴随字幕 2 条操作，实际=%d", len(plan.Operations))
	}
	videoOp := plan.Operations[0]
	subOp := plan.Operations[1]
	if videoOp.TargetName == "沙丘2 (2024).mkv" {
		t.Fatalf("同名碰撞时必须追加稳定后缀保留多版本，绝不可覆盖，实际=%q", videoOp.TargetName)
	}
	if !strings.HasSuffix(subOp.TargetName, ".chs.forced.srt") {
		t.Fatalf("字幕必须保留语言与 forced 标记，实际=%q", subOp.TargetName)
	}

	// 模拟移动请求超时但远端实际已成功：必须经回读核实判定成功，且绝不重复写入。
	storage := newFakeStorage(
		StorageItem{FileID: "dst", ParentID: "", Name: "movies", IsDir: true},
		StorageItem{FileID: "d_exist", ParentID: "dst", Name: "沙丘2 (2024) [tmdbid=693134]", IsDir: true},
		StorageItem{FileID: "v_exist", ParentID: "d_exist", Name: "沙丘2 (2024).mkv", SizeBytes: 1000},
		StorageItem{FileID: "v_new", ParentID: "src", Name: "Dune.Part.Two.2024.2160p.mkv", SizeBytes: 2000},
		StorageItem{FileID: "s_new", ParentID: "src", Name: "Dune.Part.Two.2024.2160p.chs.forced.srt", SizeBytes: 50},
	)
	storage.timeoutAfterMove = true

	idx := NewOrganizedIndex()
	org := NewOrganizer(OrganizerOptions{
		Storage:        storage,
		Index:          idx,
		ReadbackDelays: []time.Duration{time.Millisecond},
	})
	execRes, err := org.Execute(context.Background(), plan)
	if err != nil {
		t.Fatalf("执行整理失败: %v", err)
	}
	if execRes.Verified != 2 || execRes.Failed != 0 || execRes.ReconciledTimeout != 1 {
		t.Fatalf("超时回读核实结果不符: %+v", execRes)
	}
	if storage.moveCalls != 2 {
		t.Fatalf("超时后先回读证实已成功，不得重复发起 Move，实际 moveCalls=%d", storage.moveCalls)
	}
	if _, stillThere := storage.items["v_exist"]; !stillThere {
		t.Fatal("旧版本视频文件被意外移除，违反永不删视频硬红线")
	}

	// 并发同 Scope 写锁互斥验证（真实执行 Rename/Move 写操作）。
	lockStore := newFakeStorage(
		StorageItem{FileID: "dst", ParentID: "", Name: "movies", IsDir: true},
		StorageItem{FileID: "c1", ParentID: "src", Name: "A.2024.1080p.mkv", SizeBytes: 100},
		StorageItem{FileID: "c2", ParentID: "src", Name: "B.2024.1080p.mkv", SizeBytes: 100},
	)
	lockOrg := NewOrganizer(OrganizerOptions{
		Storage:        lockStore,
		ReadbackDelays: []time.Duration{time.Millisecond},
	})
	var wg sync.WaitGroup
	for i, fid := range []string{"c1", "c2"} {
		wg.Add(1)
		go func(n int, id string) {
			defer wg.Done()
			origName := "A.2024.1080p.mkv"
			targetName := "A (2024).mkv"
			if n == 1 {
				origName = "B.2024.1080p.mkv"
				targetName = "B (2024).mkv"
			}
			p := &OrganizePlan{
				Scope:      scope,
				TaskID:     "lock_test",
				TemplateFP: TemplateFingerprint(tpl),
				Operations: []OrganizeOperation{{
					OperationID:      "op_" + id,
					FileID:           id,
					OriginalParentID: "src",
					OriginalName:     origName,
					TargetRootID:     "dst",
					TargetRelPath:    targetName,
					TargetName:       targetName,
					Status:           OpPlanned,
				}},
			}
			if _, err := lockOrg.Execute(context.Background(), p); err != nil {
				t.Errorf("并发写锁测试执行失败: %v", err)
			}
		}(i, fid)
	}
	wg.Wait()
	if lockStore.maxConcurrentOps.Load() > 1 {
		t.Fatalf("同盘写锁未生效，最大并发写操作=%d", lockStore.maxConcurrentOps.Load())
	}
}

func TestDriftLifecycleAndScrapeGate(t *testing.T) {
	scope := Scope{AccountID: "acct_1", DriveID: "drv_1"}
	tpl := DefaultNamingTemplates()
	idx := NewOrganizedIndex()
	dirParents := map[string]DirFact{
		"dst":  {DirID: "dst", ParentID: "", Name: "movies"},
		"show": {DirID: "show", ParentID: "dst", Name: "沙丘2 (2024) [tmdbid=693134]"},
	}

	// 1. 未整理文件必须被先重命名后刮削门禁拦截。
	if err := VerifyBeforeScrapeGate(idx, scope, "f1", "show", "沙丘2 (2024).mkv", tpl); err == nil {
		t.Fatal("未整理文件应被先重命名后刮削门禁拦截")
	}

	// 2. 写入干净基线后门禁放行。
	idx.UpsertOrganized(IndexEntry{
		Scope:               scope,
		FileID:              "f1",
		ParentDirID:         "show",
		TargetRootID:        "dst",
		OrganizedName:       "沙丘2 (2024) - 2160p.mkv",
		OrganizedRelPath:    "沙丘2 (2024) [tmdbid=693134]/沙丘2 (2024) - 2160p.mkv",
		TemplateFingerprint: TemplateFingerprint(tpl),
		Source:              "organization",
		Identity:            MediaIdentity{MediaType: MediaMovie, TMDBID: 693134, Title: "沙丘2", Year: 2024},
	})
	if err := VerifyBeforeScrapeGate(idx, scope, "f1", "show", "沙丘2 (2024) - 2160p.mkv", tpl); err != nil {
		t.Fatalf("干净且一致的文件应通过门禁: %v", err)
	}

	// 3. 外部第一次改名 -> 检出 drifted -> 门禁拦截。
	s1 := idx.Reconcile(scope, []FileFact{
		{FileID: "f1", ParentID: "show", Name: "人工改名A.mkv"},
	}, dirParents, tpl, "dst", "dst", true, map[string]struct{}{"show": {}})
	if s1.Drifted != 1 {
		t.Fatalf("外部改名应检出 1 条漂移，实际=%+v", s1)
	}
	var gateErr *ScrapeGateError
	if err := VerifyBeforeScrapeGate(idx, scope, "f1", "show", "人工改名A.mkv", tpl); !errors.As(err, &gateErr) || gateErr.Code != "drifted" {
		t.Fatalf("漂移文件应被门禁以 drifted 拦截，实际=%v", err)
	}

	// 4. 用户忽略漂移快照 -> 同名再扫保持 ignored。
	if n := idx.IgnoreDrifts(scope, []string{"f1"}); n != 1 {
		t.Fatalf("忽略漂移数量不符: %d", n)
	}
	s2 := idx.Reconcile(scope, []FileFact{
		{FileID: "f1", ParentID: "show", Name: "人工改名A.mkv"},
	}, dirParents, tpl, "dst", "dst", true, map[string]struct{}{"show": {}})
	if s2.Ignored != 1 || s2.Drifted != 0 {
		t.Fatalf("命中忽略快照时应保持 ignored，实际=%+v", s2)
	}

	// 5. 忽略后再次被改名 -> 重新提醒 drifted！
	s3 := idx.Reconcile(scope, []FileFact{
		{FileID: "f1", ParentID: "show", Name: "人工改名B.mkv"},
	}, dirParents, tpl, "dst", "dst", true, map[string]struct{}{"show": {}})
	if s3.Drifted != 1 || s3.Ignored != 0 {
		t.Fatalf("忽略后再次改名必须重新提醒 drifted，实际=%+v", s3)
	}

	// 6. 重新整理恢复为 clean 并清空忽略快照，门禁重新放行。
	idx.UpsertOrganized(IndexEntry{
		Scope:               scope,
		FileID:              "f1",
		ParentDirID:         "show",
		TargetRootID:        "dst",
		OrganizedName:       "沙丘2 (2024) - 2160p.mkv",
		OrganizedRelPath:    "沙丘2 (2024) [tmdbid=693134]/沙丘2 (2024) - 2160p.mkv",
		TemplateFingerprint: TemplateFingerprint(tpl),
		Source:              "organization",
		Identity:            MediaIdentity{MediaType: MediaMovie, TMDBID: 693134, Title: "沙丘2", Year: 2024},
	})
	entry, _ := idx.Get(scope, "f1")
	if entry.DriftStatus != DriftClean || entry.IgnoredName != "" {
		t.Fatalf("重新整理后应恢复 clean 并清空忽略快照: %+v", entry)
	}
	if err := VerifyBeforeScrapeGate(idx, scope, "f1", "show", "沙丘2 (2024) - 2160p.mkv", tpl); err != nil {
		t.Fatalf("恢复 clean 后门禁应放行: %v", err)
	}

	// 7. 模板变更时门禁拦截。
	newTpl := tpl
	newTpl.MovieFile = "{title}{ext}"
	if err := VerifyBeforeScrapeGate(idx, scope, "f1", "show", "沙丘2 (2024) - 2160p.mkv", newTpl); !errors.As(err, &gateErr) || gateErr.Code != "template_changed" {
		t.Fatalf("模板变更时门禁应以 template_changed 拦截，实际=%v", err)
	}
}

func TestMissingEpisodesAndQualityDuplicateDetection(t *testing.T) {
	scope := Scope{AccountID: "acct_1", DriveID: "drv_1"}
	bindings := []FileBindingRecord{
		// 缺集测试：拥有 E01、E03，缺 E02、E04
		{Scope: scope, FileID: "tv1", ParentID: "d_tv", Name: "Show.S01E01.1080p.mkv", WorkID: "wk_tv", MediaType: MediaTV, TMDBID: 1, SeasonNumber: 1, EpisodeCodes: []string{"S01E01"}, SizeBytes: 100},
		{Scope: scope, FileID: "tv3", ParentID: "d_tv", Name: "Show.S01E03.1080p.mkv", WorkID: "wk_tv", MediaType: MediaTV, TMDBID: 1, SeasonNumber: 1, EpisodeCodes: []string{"S01E03"}, SizeBytes: 100},
		// 多集打包不参与自动画质去重
		{Scope: scope, FileID: "tv_pack", ParentID: "d_tv", Name: "Show.S01E01-E02.720p.mkv", WorkID: "wk_tv", MediaType: MediaTV, TMDBID: 1, SeasonNumber: 1, EpisodeCodes: []string{"S01E01", "S01E02"}, SizeBytes: 50},
		// 电影画质重复：2160p 保留，1080p PT 官组受保护，720p 特效字幕受保护，480p 普通低清可删，未知分辨率忽略
		{Scope: scope, FileID: "m_4k", ParentID: "d_mv", Name: "Dune.2024.2160p.REMUX.mkv", WorkID: "wk_mv", MediaType: MediaMovie, TMDBID: 2, SizeBytes: 4000},
		{Scope: scope, FileID: "m_1080_pt", ParentID: "d_mv", Name: "Dune.2024.1080p.BluRay-CMCT.mkv", WorkID: "wk_mv", MediaType: MediaMovie, TMDBID: 2, SizeBytes: 2000},
		{Scope: scope, FileID: "m_720_ass", ParentID: "d_mv", Name: "Dune.2024.720p.mkv", WorkID: "wk_mv", MediaType: MediaMovie, TMDBID: 2, SizeBytes: 800},
		{Scope: scope, FileID: "m_480_plain", ParentID: "d_mv", Name: "Dune.2024.480p.WEB-DL.mkv", WorkID: "wk_mv", MediaType: MediaMovie, TMDBID: 2, SizeBytes: 600},
		{Scope: scope, FileID: "m_unknown", ParentID: "d_mv", Name: "Dune.2024.mkv", WorkID: "wk_mv", MediaType: MediaMovie, TMDBID: 2, SizeBytes: 300},
	}

	missing := FindMissingEpisodes(bindings[:2], map[int][]int{1: {1, 2, 3, 4}})
	if len(missing) != 1 || !slices.Equal(missing[0].Missing, []int{2, 4}) {
		t.Fatalf("缺集查询结果不符: %+v", missing)
	}

	subs := map[string][]FileFact{
		"d_mv": {
			{FileID: "sub_ass", ParentID: "d_mv", Name: "Dune.2024.720p.chs.ass", SizeBytes: 10},
			{FileID: "sub_srt", ParentID: "d_mv", Name: "Dune.2024.480p.WEB-DL.chs.srt", SizeBytes: 8},
		},
	}
	report := DetectQualityDuplicates(bindings, subs)
	if len(report.Groups) != 1 || report.RedundantFileCount != 3 || report.ProtectedFileCount != 2 {
		t.Fatalf("画质重复检测结果不符: %+v", report)
	}
	if report.Groups[0].BestFiles[0].FileID != "m_4k" {
		t.Fatalf("最高画质保留文件应为 m_4k，实际=%s", report.Groups[0].BestFiles[0].FileID)
	}

	// 默认计划严禁删除受保护的 PT 官组（m_1080_pt）与 ASS 特效字幕文件（m_720_ass），仅允许删除普通冗余文件 m_480_plain
	plan := PlanSafeDuplicateDeletion(report, []string{"m_4k", "m_unknown", "m_1080_pt", "m_720_ass", "m_480_plain"}, true)
	if len(plan.Rejected) != 4 || len(plan.Videos) != 1 || plan.Videos[0].FileID != "m_480_plain" || len(plan.Subtitles) != 1 || plan.Subtitles[0].FileID != "sub_srt" {
		t.Fatalf("白名单安全删除计划校验不符: %+v", plan)
	}
	var rejectedPT, rejectedASS bool
	for _, r := range plan.Rejected {
		if r.FileID == "m_1080_pt" && strings.Contains(r.Reason, "protected_release_or_subtitle") {
			rejectedPT = true
		}
		if r.FileID == "m_720_ass" && strings.Contains(r.Reason, "protected_release_or_subtitle") {
			rejectedASS = true
		}
	}
	if !rejectedPT || !rejectedASS {
		t.Fatalf("受保护的 PT 官组与特效字幕文件必须被拒绝并标注原因: %+v", plan.Rejected)
	}

	// 人工显式允许强删受保护项时可通过 PlanSafeDuplicateDeletionWithOptions 放行
	forcePlan := PlanSafeDuplicateDeletionWithOptions(report, []string{"m_720_ass"}, true, true)
	if len(forcePlan.Videos) != 1 || forcePlan.Videos[0].FileID != "m_720_ass" || len(forcePlan.Subtitles) != 1 {
		t.Fatalf("显式允许强删受保护项失败: %+v", forcePlan)
	}
}
