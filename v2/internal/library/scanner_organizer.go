package library

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"path"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/pickarm/mediary-scout/v2/internal/engine"
)

// MediaType 表示媒体类型。
type MediaType string

const (
	MediaMovie MediaType = "movie"
	MediaTV    MediaType = "tv"
	MediaAnime MediaType = "anime"
)

// Scope 表示账号与网盘实例隔离作用域。
type Scope struct{ AccountID, DriveID string }

func (s Scope) key() string { return s.AccountID + "\x00" + s.DriveID }

// MediaIdentity 表示已确认的作品与分集身份。
type MediaIdentity struct {
	WorkID, Title, OriginalTitle, EpisodeCode, Resolution, Edition string
	MediaType                                                      MediaType
	Year, TMDBID, Season, Episode                                  int
	HasSeason, HasEpisode                                          bool
}

// DirFact 表示扫描遍历得到的真实目录关系事实。
type DirFact struct{ DirID, ParentID, Name string }

// FileFact 表示扫描遍历得到的真实文件事实。
type FileFact struct {
	FileID, ParentID, Name, Path string
	SizeBytes, ModTime           int64
	IsDir                        bool
}

// StorageGraph 表示一次完整授权遍历得到的目录与文件关系图。
type StorageGraph struct {
	Dirs                    []DirFact
	Files                   []FileFact
	AuthorizedTargetRootIDs []string
}

// AuthorizedFile 表示已完成识别确认、待参与整理规划的视频文件。
type AuthorizedFile struct {
	FileFact
	Confirmed     bool
	Identity      MediaIdentity
	TagSourceName string
}

// ===================== 1. 已有库扫描规划器与断点状态 =====================

// ScanConfig 描述单次已有库扫描配置。
type ScanConfig struct {
	Scope                                     Scope
	TaskID, MovieTargetRootID, TVTargetRootID string
	SourceRoots                               []string
	Templates                                 NamingTemplates
	CacheTTL                                  time.Duration
}

// ScanCheckpoint 保存扫描任务的断点续扫状态与跳过统计。
type ScanCheckpoint struct {
	Scope                             Scope
	TaskID, Status, TemplateFP        string
	LastCursorDirID                   string
	PendingDirIDs, DoneDirIDs, Errors []string
	DirPaths                          map[string]string `json:"dirPaths,omitempty"`
	SkippedUnchanged, DiscoveredFiles int
	UpdatedAt                         time.Time
}

// DirectoryLister 抽象网盘单层目录列举能力。
type DirectoryLister interface {
	ListDir(ctx context.Context, dirID string) ([]FileFact, error)
}

// ScanPlanner 结合 engine.FingerprintCache 实现未变目录 O(1) 跳过与断点状态管理。
type ScanPlanner struct {
	cache       *engine.FingerprintCache
	mu          sync.Mutex
	checkpoints map[string]ScanCheckpoint
}

// NewScanPlanner 创建扫描规划器。
func NewScanPlanner(cache *engine.FingerprintCache) *ScanPlanner {
	if cache == nil {
		cache = engine.NewFingerprintCache(65536, 0)
	}
	return &ScanPlanner{cache: cache, checkpoints: make(map[string]ScanCheckpoint)}
}

// ComputeDirectoryFingerprint 计算单目录内容的稳定 64 位指纹（顺序无关）。
func ComputeDirectoryFingerprint(scope Scope, dirID, templateFP string, children []FileFact) uint64 {
	items := make([]string, 0, len(children)+4)
	items = append(items, scope.AccountID, scope.DriveID, dirID, templateFP)
	tokens := make([]string, 0, len(children))
	for _, c := range children {
		flag := "f"
		if c.IsDir {
			flag = "d"
		}
		tokens = append(tokens, fmt.Sprintf("%s|%s|%s|%d|%d", c.FileID, c.Name, flag, c.SizeBytes, c.ModTime))
	}
	sort.Strings(tokens)
	return engine.Fingerprint64(append(items, tokens...)...)
}

func scanCacheKey(scope Scope, dirID string) string { return scope.key() + "\x00" + dirID }

// ShouldSkipDirectory 检查目录指纹是否命中缓存，命中则 O(1) 跳过。
func (p *ScanPlanner) ShouldSkipDirectory(scope Scope, dirID string, hash uint64) bool {
	return p.cache.Seen(scanCacheKey(scope, dirID), hash)
}

// MarkDirectoryDone 记录目录指纹已处理完成。
func (p *ScanPlanner) MarkDirectoryDone(scope Scope, dirID string, hash uint64, ttl time.Duration) {
	p.cache.Put(scanCacheKey(scope, dirID), hash, ttl)
}

// SaveCheckpoint 保存扫描断点快照。
func (p *ScanPlanner) SaveCheckpoint(cp ScanCheckpoint) {
	p.mu.Lock()
	defer p.mu.Unlock()
	cp.PendingDirIDs, cp.DoneDirIDs, cp.Errors = slices.Clone(cp.PendingDirIDs), slices.Clone(cp.DoneDirIDs), slices.Clone(cp.Errors)
	cp.DirPaths = maps.Clone(cp.DirPaths)
	cp.UpdatedAt = time.Now().UTC()
	p.checkpoints[cp.Scope.key()+"\x00"+cp.TaskID] = cp
}

// LoadCheckpoint 读取扫描断点快照。
func (p *ScanPlanner) LoadCheckpoint(scope Scope, taskID string) (ScanCheckpoint, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	cp, ok := p.checkpoints[scope.key()+"\x00"+taskID]
	if !ok {
		return ScanCheckpoint{}, false
	}
	cp.PendingDirIDs, cp.DoneDirIDs, cp.Errors = slices.Clone(cp.PendingDirIDs), slices.Clone(cp.DoneDirIDs), slices.Clone(cp.Errors)
	cp.DirPaths = maps.Clone(cp.DirPaths)
	return cp, true
}

// Execute 执行可断点续扫的目录遍历，利用 FingerprintCache 跳过内容未变的目录。
func (p *ScanPlanner) Execute(ctx context.Context, cfg ScanConfig, lister DirectoryLister) (StorageGraph, ScanCheckpoint, error) {
	if cfg.Scope.AccountID == "" || cfg.Scope.DriveID == "" || cfg.TaskID == "" || len(cfg.SourceRoots) == 0 {
		return StorageGraph{}, ScanCheckpoint{}, errors.New("扫描任务缺少必要作用域、任务 ID 或来源根目录")
	}
	tplFP := TemplateFingerprint(cfg.Templates)
	cp, exists := p.LoadCheckpoint(cfg.Scope, cfg.TaskID)
	if !exists || cp.TemplateFP != tplFP {
		cp = ScanCheckpoint{
			Scope:         cfg.Scope,
			TaskID:        cfg.TaskID,
			PendingDirIDs: slices.Clone(cfg.SourceRoots),
			DirPaths:      make(map[string]string, len(cfg.SourceRoots)),
			TemplateFP:    tplFP,
		}
	}
	cp.Status = "running"

	graph := StorageGraph{}
	seenDirs := make(map[string]struct{}, len(cp.DoneDirIDs))
	for _, doneID := range cp.DoneDirIDs {
		seenDirs[doneID] = struct{}{}
	}
	dirPaths := make(map[string]string, len(cp.DirPaths)+len(cfg.SourceRoots))
	for dirID, relPath := range cp.DirPaths {
		dirPaths[dirID] = relPath
	}
	for _, rootID := range cfg.SourceRoots {
		graph.Dirs = append(graph.Dirs, DirFact{DirID: rootID, Name: rootID})
		if _, ok := dirPaths[rootID]; !ok {
			dirPaths[rootID] = ""
		}
	}
	cp.DirPaths = dirPaths
	if cfg.MovieTargetRootID != "" {
		graph.AuthorizedTargetRootIDs = append(graph.AuthorizedTargetRootIDs, cfg.MovieTargetRootID)
	}
	if cfg.TVTargetRootID != "" && cfg.TVTargetRootID != cfg.MovieTargetRootID {
		graph.AuthorizedTargetRootIDs = append(graph.AuthorizedTargetRootIDs, cfg.TVTargetRootID)
	}

	for len(cp.PendingDirIDs) > 0 {
		if err := ctx.Err(); err != nil {
			cp.Status = "paused"
			p.SaveCheckpoint(cp)
			return graph, cp, err
		}
		dirID := cp.PendingDirIDs[0]
		cp.PendingDirIDs = cp.PendingDirIDs[1:]
		if _, visited := seenDirs[dirID]; visited {
			continue
		}
		seenDirs[dirID], cp.LastCursorDirID = struct{}{}, dirID

		children, err := lister.ListDir(ctx, dirID)
		if err != nil {
			cp.Errors = append(cp.Errors, fmt.Sprintf("目录 %s 列举失败：%v", dirID, err))
			cp.Status = "failed"
			p.SaveCheckpoint(cp)
			return graph, cp, err
		}
		hash := ComputeDirectoryFingerprint(cfg.Scope, dirID, tplFP, children)
		skipped := p.ShouldSkipDirectory(cfg.Scope, dirID, hash)
		if skipped {
			cp.SkippedUnchanged++
		}
		for _, child := range children {
			childPath := child.Name
			if parentPath := dirPaths[dirID]; parentPath != "" {
				childPath = path.Join(parentPath, child.Name)
			}
			if child.IsDir {
				if _, v := seenDirs[child.FileID]; !v {
					dirPaths[child.FileID] = childPath
					cp.DirPaths = dirPaths
					graph.Dirs = append(graph.Dirs, DirFact{DirID: child.FileID, ParentID: dirID, Name: child.Name})
					cp.PendingDirIDs = append(cp.PendingDirIDs, child.FileID)
				}
				continue
			}
			if skipped {
				continue
			}
			child.ParentID, child.Path = dirID, childPath
			graph.Files = append(graph.Files, child)
			cp.DiscoveredFiles++
		}
		if !skipped {
			p.MarkDirectoryDone(cfg.Scope, dirID, hash, cfg.CacheTTL)
		}
		cp.DoneDirIDs = append(cp.DoneDirIDs, dirID)
		p.SaveCheckpoint(cp)
	}
	cp.Status = "completed"
	p.SaveCheckpoint(cp)
	return graph, cp, nil
}

// ===================== 2. 识别服务与原子导入契约（硬红线） =====================

// RecognitionResult 表示媒体识别输出。
type RecognitionResult struct {
	FileID, Reason string
	Matched        bool
	Confidence     float64
	Identity       MediaIdentity
}

// Recognizer 抽象文件识别服务。
type Recognizer interface {
	Recognize(ctx context.Context, file FileFact) (RecognitionResult, error)
}

// RuleRecognizer 基于 engine.ParseMediaName 的轻量规则识别器。
type RuleRecognizer struct {
	LookupTMDB func(ctx context.Context, title string, year int, isSeries bool) (tmdbID int, canonicalTitle, originalTitle string, canonicalYear int, ok bool)
}

// Recognize 解析文件名并可选查证 TMDB ID。
func (r RuleRecognizer) Recognize(ctx context.Context, file FileFact) (RecognitionResult, error) {
	if !IsVideoFilename(file.Name) {
		return RecognitionResult{FileID: file.FileID, Reason: "非视频文件，跳过识别"}, nil
	}
	parsed := engine.ParseMediaName(file.Name)
	if parsed.Title == "" {
		return RecognitionResult{FileID: file.FileID, Reason: "未能从文件名提取片名"}, nil
	}
	isSeries := parsed.Season > 0 || len(parsed.Episodes) > 0
	mt := MediaMovie
	if isSeries {
		mt = MediaTV
	}
	res := RecognitionResult{
		FileID: file.FileID, Confidence: 0.6,
		Identity: MediaIdentity{
			MediaType: mt, Title: parsed.Title, OriginalTitle: parsed.Title, Year: parsed.Year,
			Season: parsed.Season, HasSeason: parsed.Season > 0, Resolution: ResolutionLabel(parsed.Resolution),
		},
	}
	if len(parsed.Episodes) == 1 {
		season := max(1, parsed.Season)
		res.Identity.Season, res.Identity.HasSeason = season, true
		res.Identity.Episode, res.Identity.HasEpisode = parsed.Episodes[0], true
		res.Identity.EpisodeCode = fmt.Sprintf("S%02dE%02d", season, parsed.Episodes[0])
	}
	if r.LookupTMDB != nil {
		if id, title, orig, yr, ok := r.LookupTMDB(ctx, parsed.Title, parsed.Year, isSeries); ok && id > 0 {
			res.Matched, res.Confidence, res.Identity.TMDBID = true, 0.95, id
			if title != "" {
				res.Identity.Title = title
			}
			if orig != "" {
				res.Identity.OriginalTitle = orig
			}
			if yr > 0 {
				res.Identity.Year = yr
			}
		}
	}
	return res, nil
}

// ImportItem 描述单条扫描来源导入请求。
type ImportItem struct {
	Scope       Scope
	File        FileFact
	Identity    MediaIdentity
	AutoAcquire *bool // 硬红线：扫描导入默认 false 且不覆盖既有作品开关
}

// WorkRecord 表示库内作品持久化记录。
type WorkRecord struct {
	WorkID, Title, OriginalTitle, ImportSource string
	Scope                                      Scope
	MediaType                                  MediaType
	TMDBID, Year                               int
	AutoAcquire, HasTransferLog                bool
	UpdatedAt                                  time.Time
}

// FileBindingRecord 表示文件与作品的绑定记录（以 FileID 为唯一身份）。
type FileBindingRecord struct {
	Scope                                Scope
	FileID, ParentID, Name, Path, WorkID string
	Quality, Source                      string
	SizeBytes                            int64
	MediaType                            MediaType
	TMDBID, SeasonNumber                 int
	EpisodeCodes                         []string
	UpdatedAt                            time.Time
}

// ImportSummary 汇总一次原子导入结果。
type ImportSummary struct{ CreatedWorks, UpdatedWorks, BoundFiles, FakeAcqCreated int }

// ImportRepository 抽象原子导入事务存储。
type ImportRepository interface {
	ImportScanBatch(ctx context.Context, items []ImportItem) (ImportSummary, error)
}

// MemoryLibraryStore 是线程安全的内存仓储，供测试与轻量嵌入运行使用。
type MemoryLibraryStore struct {
	mu       sync.RWMutex
	works    map[string]WorkRecord
	bindings map[string]FileBindingRecord
	acqLogs  []string
}

// NewMemoryLibraryStore 创建内存库存储。
func NewMemoryLibraryStore() *MemoryLibraryStore {
	return &MemoryLibraryStore{works: make(map[string]WorkRecord), bindings: make(map[string]FileBindingRecord)}
}

func workKey(s Scope, mt MediaType, id int) string {
	return fmt.Sprintf("%s\x00%s\x00%d", s.key(), mt, id)
}
func bindKey(s Scope, fid string) string { return s.key() + "\x00" + fid }

// SeedWork 预置已有作品记录。
func (s *MemoryLibraryStore) SeedWork(w WorkRecord) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.works[workKey(w.Scope, w.MediaType, w.TMDBID)] = w
}

// GetWork 按身份键读取作品。
func (s *MemoryLibraryStore) GetWork(sc Scope, mt MediaType, id int) (WorkRecord, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	w, ok := s.works[workKey(sc, mt, id)]
	return w, ok
}

// GetBinding 按账号/网盘/FileID 读取绑定。
func (s *MemoryLibraryStore) GetBinding(sc Scope, fid string) (FileBindingRecord, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	b, ok := s.bindings[bindKey(sc, fid)]
	return b, ok
}

// AcquisitionLogCount 返回真实获取/转存成功记录条数。
func (s *MemoryLibraryStore) AcquisitionLogCount() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.acqLogs)
}

// ImportScanBatch 实现扫描来源专用原子导入事务：
// 硬红线：绝不伪造获取/转存成功记录；新建作品 autoAcquire 默认 false；既有作品不覆盖其原有开关。
func (s *MemoryLibraryStore) ImportScanBatch(ctx context.Context, items []ImportItem) (ImportSummary, error) {
	if err := ctx.Err(); err != nil {
		return ImportSummary{}, err
	}
	for i, it := range items {
		if it.Scope.AccountID == "" || it.Scope.DriveID == "" || it.File.FileID == "" || it.File.Name == "" || it.File.IsDir {
			return ImportSummary{}, fmt.Errorf("第 %d 项缺少有效作用域或文件身份", i+1)
		}
		if it.Identity.TMDBID <= 0 || strings.TrimSpace(it.Identity.Title) == "" {
			return ImportSummary{}, fmt.Errorf("第 %d 项缺少有效 TMDB ID 或片名", i+1)
		}
		if it.Identity.MediaType != MediaMovie && it.Identity.MediaType != MediaTV && it.Identity.MediaType != MediaAnime {
			return ImportSummary{}, fmt.Errorf("第 %d 项媒体类型无效：%s", i+1, it.Identity.MediaType)
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC()
	var sum ImportSummary
	for _, it := range items {
		wk := workKey(it.Scope, it.Identity.MediaType, it.Identity.TMDBID)
		work, exists := s.works[wk]
		if !exists {
			workID := it.Identity.WorkID
			if workID == "" {
				workID = fmt.Sprintf("wk_%016x", engine.Fingerprint64(wk))
			}
			work = WorkRecord{
				WorkID: workID, Scope: it.Scope, MediaType: it.Identity.MediaType, TMDBID: it.Identity.TMDBID,
				Title: it.Identity.Title, OriginalTitle: it.Identity.OriginalTitle, Year: it.Identity.Year,
				AutoAcquire: false, ImportSource: "scan", HasTransferLog: false, UpdatedAt: now,
			}
			sum.CreatedWorks++
		} else {
			work.Title, work.UpdatedAt = it.Identity.Title, now
			if it.Identity.OriginalTitle != "" {
				work.OriginalTitle = it.Identity.OriginalTitle
			}
			if it.Identity.Year > 0 {
				work.Year = it.Identity.Year
			}
			sum.UpdatedWorks++
		}
		s.works[wk] = work

		epCodes := []string{}
		if it.Identity.EpisodeCode != "" {
			epCodes = []string{it.Identity.EpisodeCode}
		} else {
			parsed := engine.ParseMediaName(it.File.Name)
			season := max(1, max(parsed.Season, it.Identity.Season))
			for _, ep := range parsed.Episodes {
				epCodes = append(epCodes, fmt.Sprintf("S%02dE%02d", season, ep))
			}
		}
		seasonNum := it.Identity.Season
		if seasonNum <= 0 && it.Identity.MediaType != MediaMovie {
			seasonNum = 1
		}
		quality := it.Identity.Resolution
		if quality == "" {
			quality = ParseResolutionLabel(it.File.Name)
		}
		s.bindings[bindKey(it.Scope, it.File.FileID)] = FileBindingRecord{
			Scope: it.Scope, FileID: it.File.FileID, ParentID: it.File.ParentID, Name: it.File.Name,
			Path: it.File.Path, SizeBytes: it.File.SizeBytes, WorkID: work.WorkID,
			MediaType: it.Identity.MediaType, TMDBID: it.Identity.TMDBID, SeasonNumber: seasonNum,
			EpisodeCodes: epCodes, Quality: quality, Source: "scan", UpdatedAt: now,
		}
		sum.BoundFiles++
	}
	return sum, nil
}

// ===================== 3. 整理预览与非破坏性执行器（硬红线） =====================

// StorageItem 表示网盘回读/列举返回的单个对象事实。
type StorageItem struct {
	FileID, ParentID, Name string
	IsDir                  bool
	SizeBytes              int64
}

// StorageAdapter 抽象整理器所需的最小网盘操作集合。
// 硬红线：故意不提供 Delete 方法，从编译期禁止整理器删除任何视频文件。
type StorageAdapter interface {
	List(ctx context.Context, parentID string) ([]StorageItem, error)
	Read(ctx context.Context, fileID string, knownParentIDs []string) (*StorageItem, error)
	CreateDir(ctx context.Context, parentID, name string) (string, error)
	Rename(ctx context.Context, fileID, newName string) error
	Move(ctx context.Context, fileID, targetParentID string) error
}

// OperationStatus 表示单条整理操作状态。
type OperationStatus string

const (
	OpPlanned  OperationStatus = "planned"
	OpRunning  OperationStatus = "running"
	OpVerified OperationStatus = "verified"
	OpFailed   OperationStatus = "failed"
)

// OrganizeOperation 表示单个文件（视频或伴随字幕）的非破坏性整理计划项。
type OrganizeOperation struct {
	OperationID, FileID, OriginalParentID, OriginalName string
	TargetRootID, TargetRelPath, TargetParentID         string
	TargetName, PairedVideoFileID, PairedVideoTargetRel string
	Identity                                            MediaIdentity
	Status                                              OperationStatus
	Error                                               string
}

// SkippedItem 表示保守跳过的项及中文原因。
type SkippedItem struct{ FileID, Reason string }

// OrganizePlan 表示一次完整的整理预览清单。
type OrganizePlan struct {
	Scope                        Scope
	TaskID, TemplateFP           string
	SourceRootIDs, TargetRootIDs []string
	Operations                   []OrganizeOperation
	Skipped                      []SkippedItem
	CreatedAt                    time.Time
}

// OrganizePlanInput 描述整理预览构建输入。
type OrganizePlanInput struct {
	Scope                 Scope
	TaskID                string
	SourceRoots           []string
	TargetRoots           []string
	TargetRootByMediaType map[MediaType]string
	Graph                 StorageGraph
	ConfirmedFiles        []AuthorizedFile
	Templates             NamingTemplates
}

// BuildOrganizePlan 构建纯函数整理预览（不触发写操作）。
// 硬红线：同名碰撞绝不覆盖，自动追加稳定哈希后缀保留多版本；字幕保留语言与 forced 标记。
func BuildOrganizePlan(in OrganizePlanInput) (*OrganizePlan, error) {
	if in.Scope.AccountID == "" || in.Scope.DriveID == "" || in.TaskID == "" || len(in.SourceRoots) == 0 || (len(in.TargetRoots) == 0 && len(in.ConfirmedFiles) > 0) {
		return nil, errors.New("整理计划缺少必要作用域、任务 ID 或授权根目录")
	}
	dirs := make(map[string]DirFact, len(in.Graph.Dirs))
	files := make(map[string]FileFact, len(in.Graph.Files))
	for _, d := range in.Graph.Dirs {
		if d.DirID == "" || d.Name == "" {
			return nil, errors.New("授权目录图存在空 ID 或空名称")
		}
		if _, dup := dirs[d.DirID]; dup {
			return nil, fmt.Errorf("授权目录图包含重复目录 ID：%s", d.DirID)
		}
		dirs[d.DirID] = d
	}
	for _, d := range dirs {
		seen := map[string]struct{}{}
		for cur := d.DirID; cur != ""; cur = dirs[cur].ParentID {
			if _, loop := seen[cur]; loop {
				return nil, fmt.Errorf("授权目录图存在循环引用：%s", d.DirID)
			}
			if _, ok := dirs[cur]; !ok {
				return nil, fmt.Errorf("授权目录图缺少父目录：%s", cur)
			}
			seen[cur] = struct{}{}
		}
	}
	for _, f := range in.Graph.Files {
		if f.FileID == "" || f.Name == "" {
			return nil, errors.New("授权文件图存在空 ID 或空名称")
		}
		if _, ok := dirs[f.ParentID]; !ok {
			return nil, fmt.Errorf("文件 %s 缺少真实父目录关系", f.FileID)
		}
		if _, dup := files[f.FileID]; dup {
			return nil, fmt.Errorf("授权文件图包含重复文件 ID：%s", f.FileID)
		}
		if _, clash := dirs[f.FileID]; clash {
			return nil, fmt.Errorf("授权图存在目录与文件共用 ID：%s", f.FileID)
		}
		files[f.FileID] = f
	}
	for _, root := range in.SourceRoots {
		if _, ok := dirs[root]; !ok {
			return nil, fmt.Errorf("来源根目录 %s 不在已遍历关系图中", root)
		}
	}
	for _, root := range in.TargetRoots {
		if _, ok := dirs[root]; !ok && !slices.Contains(in.Graph.AuthorizedTargetRootIDs, root) {
			return nil, fmt.Errorf("目标根目录 %s 未在扫描图或配置授权中", root)
		}
	}

	existing := map[string]struct{}{}
	for _, root := range in.TargetRoots {
		for _, f := range in.Graph.Files {
			if rel, ok := relDirFromMap(f.ParentID, root, dirs); ok {
				full := f.Name
				if rel != "" {
					full = rel + "/" + f.Name
				}
				existing[strings.ToLower(root+"\x00"+full)] = struct{}{}
			}
		}
	}

	var videos []AuthorizedFile
	confirmedIDs := map[string]struct{}{}
	for _, af := range in.ConfirmedFiles {
		actual, ok := files[af.FileID]
		if !af.Confirmed || !ok || actual.ParentID != af.ParentID || actual.Name != af.Name || actual.IsDir {
			return nil, fmt.Errorf("文件 %s 的确认事实与扫描图不匹配", af.FileID)
		}
		under := false
		for _, r := range in.SourceRoots {
			if _, ok := relDirFromMap(af.ParentID, r, dirs); ok {
				under = true
				break
			}
		}
		if !under {
			return nil, fmt.Errorf("文件 %s 不在授权来源根目录下", af.FileID)
		}
		if af.Identity.TMDBID <= 0 || strings.TrimSpace(af.Identity.Title) == "" {
			return nil, fmt.Errorf("文件 %s 缺少可靠的 TMDB 身份信息", af.FileID)
		}
		if af.Identity.MediaType != MediaMovie && ((!af.Identity.HasSeason && af.Identity.Season <= 0) || af.Identity.EpisodeCode == "") {
			return nil, fmt.Errorf("剧集文件 %s 缺少季或集号信息", af.FileID)
		}
		if IsVideoFilename(af.Name) {
			videos = append(videos, af)
			confirmedIDs[af.FileID] = struct{}{}
		}
	}

	var allVideos, allSubs []FileFact
	for _, f := range in.Graph.Files {
		if IsVideoFilename(f.Name) {
			allVideos = append(allVideos, f)
		} else if IsSubtitleFilename(f.Name) {
			allSubs = append(allSubs, f)
		}
	}
	subsByVideo := map[string][]FileFact{}
	var skipped []SkippedItem
	for _, sub := range allSubs {
		var matches []FileFact
		longest := 0
		for _, v := range allVideos {
			if v.ParentID != sub.ParentID || !MatchesCompanionSubtitle(v.Name, sub.Name) {
				continue
			}
			vStem, _ := splitStemAndExt(v.Name)
			if len(vStem) > longest {
				longest, matches = len(vStem), []FileFact{v}
			} else if len(vStem) == longest {
				matches = append(matches, v)
			}
		}
		if len(matches) == 0 {
			continue
		}
		if len(matches) > 1 {
			skipped = append(skipped, SkippedItem{FileID: sub.FileID, Reason: "字幕同时匹配多个同长度视频，已保留原位"})
			continue
		}
		if _, ok := confirmedIDs[matches[0].FileID]; !ok {
			skipped = append(skipped, SkippedItem{FileID: sub.FileID, Reason: "配对视频尚未确认身份，已保留原位"})
			continue
		}
		subsByVideo[matches[0].FileID] = append(subsByVideo[matches[0].FileID], sub)
	}

	reserved := map[string]struct{}{}
	pickPath := func(desired, fid, root string) (string, error) {
		k := strings.ToLower(root + "\x00" + desired)
		_, ex := existing[k]
		_, rs := reserved[k]
		if !ex && !rs {
			return desired, nil
		}
		suf, err := AddStableCollisionSuffix(desired, fid)
		if err != nil {
			return "", err
		}
		sk := strings.ToLower(root + "\x00" + suf)
		if _, ex2 := existing[sk]; ex2 {
			return "", fmt.Errorf("文件 %s 追加稳定后缀后仍发生碰撞，拒绝覆盖", fid)
		}
		if _, rs2 := reserved[sk]; rs2 {
			return "", fmt.Errorf("文件 %s 追加稳定后缀后仍与计划内文件碰撞，拒绝覆盖", fid)
		}
		return suf, nil
	}

	var ops []OrganizeOperation
	tpl := MergeTemplates(in.Templates)
	addOp := func(file FileFact, root, relPath string, id MediaIdentity, pairedID, pairedRel string) {
		_, name := splitParentAndName(relPath)
		ops = append(ops, OrganizeOperation{
			OperationID: fmt.Sprintf("org_%08x", uint32(engine.Fingerprint64(file.FileID, root, relPath))),
			FileID:      file.FileID, OriginalParentID: file.ParentID, OriginalName: file.Name,
			TargetRootID: root, TargetRelPath: relPath, TargetName: name, Identity: id,
			PairedVideoFileID: pairedID, PairedVideoTargetRel: pairedRel, Status: OpPlanned,
		})
		reserved[strings.ToLower(root+"\x00"+relPath)] = struct{}{}
	}

	for _, video := range videos {
		targetRoot, ok := in.TargetRootByMediaType[video.Identity.MediaType]
		if ok && targetRoot != "" {
			if !slices.Contains(in.TargetRoots, targetRoot) {
				return nil, fmt.Errorf("媒体类型 %s 的目标根 %s 未列入授权列表", video.Identity.MediaType, targetRoot)
			}
		} else if len(in.TargetRoots) == 1 {
			targetRoot = in.TargetRoots[0]
		} else {
			return nil, fmt.Errorf("存在多个目标根时必须为 %s 显式指定目标", video.Identity.MediaType)
		}
		rendered, err := RenderExpectedVideoTarget(video.Identity, video.Name, tpl, video.TagSourceName)
		if err != nil {
			return nil, fmt.Errorf("渲染文件 %s 目标路径失败：%w", video.Name, err)
		}
		curDir, inTarget := relDirFromMap(video.ParentID, targetRoot, dirs)
		finalVideo := rendered.RelativePath
		if !(inTarget && curDir == rendered.RelativeDir && video.Name == rendered.FileName) {
			if finalVideo, err = pickPath(rendered.RelativePath, video.FileID, targetRoot); err != nil {
				return nil, err
			}
			addOp(video.FileFact, targetRoot, finalVideo, video.Identity, video.FileID, finalVideo)
		}
		for _, sub := range subsByVideo[video.FileID] {
			subRel, ok, err := DeriveSubtitlePath(video.Name, sub.Name, finalVideo)
			if err != nil {
				return nil, err
			}
			if !ok {
				continue
			}
			subDir, subName := splitParentAndName(subRel)
			subCur, subIn := relDirFromMap(sub.ParentID, targetRoot, dirs)
			if subIn && subCur == strings.TrimSuffix(subDir, "/") && sub.Name == subName {
				continue
			}
			uniqueSub, err := pickPath(subRel, sub.FileID, targetRoot)
			if err != nil {
				return nil, err
			}
			addOp(sub, targetRoot, uniqueSub, video.Identity, video.FileID, finalVideo)
		}
	}
	return &OrganizePlan{
		Scope: in.Scope, TaskID: in.TaskID, TemplateFP: TemplateFingerprint(tpl),
		SourceRootIDs: slices.Clone(in.SourceRoots), TargetRootIDs: slices.Clone(in.TargetRoots),
		Operations: ops, Skipped: skipped, CreatedAt: time.Now().UTC(),
	}, nil
}

// OrganizeResult 汇总执行结果。
type OrganizeResult struct {
	Plan                                           *OrganizePlan
	Processed, Verified, Failed, ReconciledTimeout int
	CircuitBroken                                  bool
}

// OrganizerOptions 配置整理执行器。
type OrganizerOptions struct {
	Storage               StorageAdapter
	Index                 *OrganizedIndex
	ReadbackDelays        []time.Duration
	MaxConsecutiveFailure int
	DryRun                bool
}

// Organizer 执行非破坏性整理：持同盘写锁互斥、永不删视频、永不覆盖多版本、超时先回读核实。
type Organizer struct {
	opts    OrganizerOptions
	locksMu sync.Mutex
	locks   map[string]*sync.Mutex
}

// NewOrganizer 创建非破坏性整理执行器。
func NewOrganizer(opts OrganizerOptions) *Organizer {
	if len(opts.ReadbackDelays) == 0 {
		opts.ReadbackDelays = []time.Duration{50 * time.Millisecond, 100 * time.Millisecond}
	}
	if opts.MaxConsecutiveFailure <= 0 {
		opts.MaxConsecutiveFailure = 5
	}
	return &Organizer{opts: opts, locks: make(map[string]*sync.Mutex)}
}

func (o *Organizer) lockForScope(scope Scope) func() {
	o.locksMu.Lock()
	mu, ok := o.locks[scope.key()]
	if !ok {
		mu = &sync.Mutex{}
		o.locks[scope.key()] = mu
	}
	o.locksMu.Unlock()
	mu.Lock()
	return mu.Unlock
}

// Execute 执行整理计划。全程持有 Scope 级互斥写锁防止同盘并发冲突。
func (o *Organizer) Execute(ctx context.Context, plan *OrganizePlan) (*OrganizeResult, error) {
	if plan == nil || o.opts.Storage == nil {
		return nil, errors.New("整理计划或网盘存储适配器不能为空")
	}
	if o.opts.DryRun {
		return &OrganizeResult{Plan: plan}, nil
	}
	unlock := o.lockForScope(plan.Scope)
	defer unlock()

	res := &OrganizeResult{Plan: plan}
	consecutiveFail := 0
	markFail := func(op *OrganizeOperation, err error) bool {
		op.Status, op.Error = OpFailed, err.Error()
		res.Failed++
		consecutiveFail++
		if consecutiveFail >= o.opts.MaxConsecutiveFailure {
			res.CircuitBroken = true
			return true
		}
		return false
	}

	for i := range plan.Operations {
		op := &plan.Operations[i]
		if op.Status == OpVerified {
			continue
		}
		if err := ctx.Err(); err != nil {
			return res, err
		}
		op.Status, op.Error = OpRunning, ""
		res.Processed++

		targetParentID, err := o.ensureTargetDir(ctx, op.TargetRootID, op.TargetRelPath)
		if err != nil {
			if markFail(op, err) {
				break
			}
			continue
		}
		op.TargetParentID = targetParentID
		targetName, err := o.avoidLiveCollision(ctx, targetParentID, op)
		if err != nil {
			if markFail(op, err) {
				break
			}
			continue
		}
		if targetName != op.TargetName {
			parentDir, _ := splitParentAndName(op.TargetRelPath)
			op.TargetName, op.TargetRelPath = targetName, parentDir+targetName
		}
		reconciled, err := o.reconcileAndWrite(ctx, op, targetParentID)
		if err != nil {
			if markFail(op, err) {
				break
			}
			continue
		}
		if reconciled {
			res.ReconciledTimeout++
		}
		op.Status, consecutiveFail = OpVerified, 0
		res.Verified++
		if o.opts.Index != nil && IsVideoFilename(op.TargetName) {
			o.opts.Index.UpsertOrganized(IndexEntry{
				Scope: plan.Scope, FileID: op.FileID, ParentDirID: targetParentID, TargetRootID: op.TargetRootID,
				OrganizedName: op.TargetName, OrganizedRelPath: op.TargetRelPath,
				TemplateFingerprint: plan.TemplateFP, Source: "organization", Identity: op.Identity,
			})
		}
	}
	return res, nil
}

func (o *Organizer) ensureTargetDir(ctx context.Context, rootID, targetRelPath string) (string, error) {
	if err := ValidateRelativePath(targetRelPath); err != nil {
		return "", err
	}
	segs := strings.Split(targetRelPath, "/")
	parentID := rootID
	for _, dirName := range segs[:len(segs)-1] {
		nextID, err := o.findOrCreateDir(ctx, parentID, dirName)
		if err != nil {
			return "", err
		}
		parentID = nextID
	}
	return parentID, nil
}

func (o *Organizer) findOrCreateDir(ctx context.Context, parentID, name string) (string, error) {
	pick := func(items []StorageItem) (string, bool, error) {
		var found []StorageItem
		for _, it := range items {
			if it.ParentID != parentID || !strings.EqualFold(it.Name, name) {
				continue
			}
			if it.Name != name {
				return "", false, fmt.Errorf("目标目录“%s”与大小写不同的同名项冲突", name)
			}
			if !it.IsDir {
				return "", false, fmt.Errorf("目标路径组件“%s”已被文件占用", name)
			}
			found = append(found, it)
		}
		if len(found) > 1 {
			return "", false, fmt.Errorf("目标目录“%s”存在多个同名目录，拒绝盲选", name)
		}
		if len(found) == 1 {
			return found[0].FileID, true, nil
		}
		return "", false, nil
	}
	items, err := o.opts.Storage.List(ctx, parentID)
	if err != nil {
		return "", err
	}
	if id, ok, err := pick(items); err != nil || ok {
		return id, err
	}
	_, createErr := o.opts.Storage.CreateDir(ctx, parentID, name)
	for attempt := 0; ; attempt++ {
		if after, lerr := o.opts.Storage.List(ctx, parentID); lerr == nil {
			if id, ok, perr := pick(after); perr != nil || ok {
				return id, perr
			}
		}
		if attempt >= len(o.opts.ReadbackDelays) {
			break
		}
		if err := sleepWithCtx(ctx, o.opts.ReadbackDelays[attempt]); err != nil {
			return "", err
		}
	}
	if createErr != nil {
		return "", createErr
	}
	return "", fmt.Errorf("创建目标目录“%s”后回读未发现该目录", name)
}

func (o *Organizer) avoidLiveCollision(ctx context.Context, targetParentID string, op *OrganizeOperation) (string, error) {
	items, err := o.opts.Storage.List(ctx, targetParentID)
	if err != nil {
		return "", err
	}
	clash := func(name string) bool {
		for _, it := range items {
			if it.FileID != op.FileID && strings.EqualFold(it.Name, name) {
				return true
			}
		}
		return false
	}
	if !clash(op.TargetName) {
		return op.TargetName, nil
	}
	sufPath, err := AddStableCollisionSuffix(op.TargetRelPath, op.FileID)
	if err != nil {
		return "", err
	}
	_, sufName := splitParentAndName(sufPath)
	if clash(sufName) {
		return "", fmt.Errorf("目标文件“%s”碰撞且追加稳定后缀后仍冲突，已拒绝覆盖", op.TargetName)
	}
	return sufName, nil
}

func (o *Organizer) reconcileAndWrite(ctx context.Context, op *OrganizeOperation, targetParentID string) (bool, error) {
	known := uniqueStrings(op.OriginalParentID, targetParentID)
	cur, err := o.opts.Storage.Read(ctx, op.FileID, known)
	if err != nil {
		return false, err
	}
	if cur == nil || cur.IsDir {
		return false, errors.New("源文件 ID 未能按文件读回，拒绝执行")
	}
	if cur.ParentID == targetParentID && cur.Name == op.TargetName {
		return false, nil
	}
	if cur.ParentID != op.OriginalParentID && cur.ParentID != targetParentID {
		return false, errors.New("文件已移出授权源/目标目录，拒绝改动")
	}
	if cur.ParentID == op.OriginalParentID && cur.Name != op.OriginalName && cur.Name != op.TargetName {
		return false, errors.New("源文件名已发生外部变化，拒绝覆盖或改名")
	}
	var writeErr error
	if cur.Name != op.TargetName {
		if err = o.opts.Storage.Rename(ctx, op.FileID, op.TargetName); err != nil {
			writeErr = err
		} else {
			cur.Name = op.TargetName
		}
	}
	if writeErr == nil && cur.ParentID != targetParentID {
		writeErr = o.opts.Storage.Move(ctx, op.FileID, targetParentID)
	}
	// 硬红线：写超时/报错后先回读核实实际结果，绝不盲目重复写入。
	verified, readErr := o.readUntilTarget(ctx, op.FileID, known, targetParentID, op.TargetName)
	if verified != nil && verified.ParentID == targetParentID && verified.Name == op.TargetName {
		return writeErr != nil, nil
	}
	if writeErr != nil {
		return false, fmt.Errorf("写操作失败且回读未确认到达目标：%w", writeErr)
	}
	if readErr != nil {
		return false, fmt.Errorf("写操作返回但回读验证出错：%w", readErr)
	}
	return false, errors.New("写操作已返回，但回读结果与目标位置或文件名不符")
}

func (o *Organizer) readUntilTarget(ctx context.Context, fileID string, known []string, targetParentID, targetName string) (*StorageItem, error) {
	var last *StorageItem
	var lastErr error
	for attempt := 0; ; attempt++ {
		last, lastErr = o.opts.Storage.Read(ctx, fileID, known)
		if lastErr == nil && last != nil && last.ParentID == targetParentID && last.Name == targetName {
			return last, nil
		}
		if attempt >= len(o.opts.ReadbackDelays) {
			return last, lastErr
		}
		if err := sleepWithCtx(ctx, o.opts.ReadbackDelays[attempt]); err != nil {
			return last, err
		}
	}
}

// ===================== 4. 整理漂移索引与先重命名后刮削门禁 =====================

// DriftStatus 表示整理索引漂移状态。
type DriftStatus string

const (
	DriftClean   DriftStatus = "clean"
	DriftDrifted DriftStatus = "drifted"
	DriftIgnored DriftStatus = "ignored"
)

// IndexEntry 保存单个已整理视频文件的基线状态、观察状态与忽略快照。
type IndexEntry struct {
	Scope                              Scope
	FileID, ParentDirID, TargetRootID  string
	OrganizedName, OrganizedRelPath    string
	TemplateFingerprint, Source        string
	Identity                           MediaIdentity
	DriftStatus                        DriftStatus
	DriftReason                        string
	ObservedParentDirID, ObservedName  string
	ObservedRelPath                    string
	ExpectedName, ExpectedRelPath      string
	ExpectedTemplateFingerprint        string
	IgnoredName, IgnoredParentDirID    string
	IgnoredTemplateFingerprint         string
	IgnoredAt                          *time.Time
	OrganizedAt, LastSeenAt, UpdatedAt time.Time
}

// ReconcileSummary 汇总扫描对账后的漂移统计。
type ReconcileSummary struct{ CleanSkipped, Drifted, Ignored, Removed, IndexedTotal int }

// OrganizedIndex 并发安全的整理漂移索引。
type OrganizedIndex struct {
	mu      sync.RWMutex
	entries map[string]IndexEntry
}

// NewOrganizedIndex 创建整理漂移索引。
func NewOrganizedIndex() *OrganizedIndex {
	return &OrganizedIndex{entries: make(map[string]IndexEntry)}
}

func indexKey(s Scope, fid string) string { return s.key() + "\x00" + fid }

// UpsertOrganized 写入或恢复已核实的整理基线（重置为 clean 并清空忽略快照）。
func (idx *OrganizedIndex) UpsertOrganized(e IndexEntry) {
	now := time.Now().UTC()
	e.DriftStatus, e.DriftReason = DriftClean, ""
	e.ObservedParentDirID, e.ObservedName, e.ObservedRelPath = e.ParentDirID, e.OrganizedName, e.OrganizedRelPath
	e.ExpectedName, e.ExpectedRelPath, e.ExpectedTemplateFingerprint = e.OrganizedName, e.OrganizedRelPath, e.TemplateFingerprint
	e.IgnoredName, e.IgnoredParentDirID, e.IgnoredTemplateFingerprint, e.IgnoredAt = "", "", "", nil
	if e.OrganizedAt.IsZero() {
		e.OrganizedAt = now
	}
	e.LastSeenAt, e.UpdatedAt = now, now
	idx.mu.Lock()
	idx.entries[indexKey(e.Scope, e.FileID)] = e
	idx.mu.Unlock()
}

// Get 读取单条索引快照。
func (idx *OrganizedIndex) Get(scope Scope, fileID string) (IndexEntry, bool) {
	idx.mu.RLock()
	defer idx.mu.RUnlock()
	e, ok := idx.entries[indexKey(scope, fileID)]
	return e, ok
}

// Reconcile 使用最新扫描结果对账索引：检出外部改名/移动/模板变更、尊重忽略快照并在再次变更后重提。
func (idx *OrganizedIndex) Reconcile(
	scope Scope, scannedFiles []FileFact, dirParents map[string]DirFact,
	templates NamingTemplates, movieRootID, tvRootID string, completed bool, doneDirIDs map[string]struct{},
) ReconcileSummary {
	now, currentFP := time.Now().UTC(), TemplateFingerprint(templates)
	seen := make(map[string]struct{}, len(scannedFiles))
	idx.mu.Lock()
	defer idx.mu.Unlock()

	var sum ReconcileSummary
	for _, f := range scannedFiles {
		seen[f.FileID] = struct{}{}
		if f.IsDir || !IsVideoFilename(f.Name) {
			continue
		}
		k := indexKey(scope, f.FileID)
		e, ok := idx.entries[k]
		if !ok {
			continue
		}
		root := e.TargetRootID
		if e.Identity.MediaType == MediaMovie && movieRootID != "" {
			root = movieRootID
		} else if e.Identity.MediaType != MediaMovie && tvRootID != "" {
			root = tvRootID
		}
		relDir, underRoot := relDirFromMap(f.ParentID, root, dirParents)
		obsRel := f.Path
		if underRoot {
			if relDir == "" {
				obsRel = f.Name
			} else {
				obsRel = relDir + "/" + f.Name
			}
		}
		expName, expRel := e.OrganizedName, e.OrganizedRelPath
		if currentFP != e.TemplateFingerprint || root != e.TargetRootID {
			if r, err := RenderExpectedVideoTarget(e.Identity, f.Name, templates, e.OrganizedName); err == nil {
				expName, expRel = r.FileName, r.RelativePath
			}
		}
		compliant := (underRoot && obsRel == expRel && f.Name == expName) || (!underRoot && f.ParentID == e.ParentDirID && f.Name == expName)
		if compliant {
			sum.CleanSkipped++
			e.ParentDirID, e.TargetRootID, e.OrganizedName, e.OrganizedRelPath, e.TemplateFingerprint = f.ParentID, root, expName, expRel, currentFP
			e.DriftStatus, e.DriftReason = DriftClean, ""
			e.ObservedParentDirID, e.ObservedName, e.ObservedRelPath = f.ParentID, f.Name, obsRel
			e.ExpectedName, e.ExpectedRelPath, e.ExpectedTemplateFingerprint = expName, expRel, currentFP
			e.IgnoredName, e.IgnoredParentDirID, e.IgnoredTemplateFingerprint, e.IgnoredAt = "", "", "", nil
			e.LastSeenAt, e.UpdatedAt = now, now
			idx.entries[k] = e
			continue
		}

		matchesIgnored := e.IgnoredName != "" && e.IgnoredName == f.Name && e.IgnoredParentDirID == f.ParentID && e.IgnoredTemplateFingerprint == currentFP
		reason := "文件所在目录已变更"
		if currentFP != e.TemplateFingerprint {
			reason = "命名模板已更新"
		} else if f.Name != e.OrganizedName {
			reason = "文件名已被外部修改"
		}
		e.DriftReason, e.ObservedParentDirID, e.ObservedName, e.ObservedRelPath = reason, f.ParentID, f.Name, obsRel
		e.ExpectedName, e.ExpectedRelPath, e.ExpectedTemplateFingerprint = expName, expRel, currentFP
		e.LastSeenAt, e.UpdatedAt = now, now
		if matchesIgnored {
			e.DriftStatus = DriftIgnored
			sum.Ignored++
		} else {
			e.DriftStatus = DriftDrifted
			sum.Drifted++
		}
		idx.entries[k] = e
	}

	if completed && len(doneDirIDs) > 0 {
		for k, e := range idx.entries {
			if e.Scope != scope {
				continue
			}
			if _, ok := seen[e.FileID]; ok {
				continue
			}
			_, obsDone := doneDirIDs[e.ObservedParentDirID]
			_, orgDone := doneDirIDs[e.ParentDirID]
			if obsDone || orgDone {
				delete(idx.entries, k)
				sum.Removed++
			}
		}
	}
	for _, e := range idx.entries {
		if e.Scope == scope {
			sum.IndexedTotal++
		}
	}
	return sum
}

// IgnoreDrifts 将指定漂移记录置为 ignored 并保存当前状态快照。
func (idx *OrganizedIndex) IgnoreDrifts(scope Scope, fileIDs []string) int {
	now := time.Now().UTC()
	idx.mu.Lock()
	defer idx.mu.Unlock()
	count := 0
	for _, fid := range fileIDs {
		k := indexKey(scope, fid)
		e, ok := idx.entries[k]
		if !ok || e.DriftStatus != DriftDrifted {
			continue
		}
		e.DriftStatus, e.IgnoredAt, e.UpdatedAt = DriftIgnored, &now, now
		e.IgnoredName = firstNonEmpty(e.ObservedName, e.OrganizedName)
		e.IgnoredParentDirID = firstNonEmpty(e.ObservedParentDirID, e.ParentDirID)
		e.IgnoredTemplateFingerprint = firstNonEmpty(e.ExpectedTemplateFingerprint, e.TemplateFingerprint)
		idx.entries[k] = e
		count++
	}
	return count
}

// UnignoreDrifts 取消忽略并恢复为 drifted 提醒状态。
func (idx *OrganizedIndex) UnignoreDrifts(scope Scope, fileIDs []string) int {
	now := time.Now().UTC()
	idx.mu.Lock()
	defer idx.mu.Unlock()
	count := 0
	for _, fid := range fileIDs {
		k := indexKey(scope, fid)
		e, ok := idx.entries[k]
		if !ok || e.DriftStatus != DriftIgnored {
			continue
		}
		e.DriftStatus, e.IgnoredName, e.IgnoredParentDirID, e.IgnoredTemplateFingerprint, e.IgnoredAt, e.UpdatedAt = DriftDrifted, "", "", "", nil, now
		idx.entries[k] = e
		count++
	}
	return count
}

// ListDrifts 按状态列出指定作用域下的漂移或已忽略记录。
func (idx *OrganizedIndex) ListDrifts(scope Scope, status DriftStatus) []IndexEntry {
	idx.mu.RLock()
	defer idx.mu.RUnlock()
	var out []IndexEntry
	for _, e := range idx.entries {
		if e.Scope == scope && e.DriftStatus == status {
			out = append(out, e)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].UpdatedAt.Equal(out[j].UpdatedAt) {
			return out[i].FileID > out[j].FileID
		}
		return out[i].UpdatedAt.After(out[j].UpdatedAt)
	})
	return out
}

// ScrapeGateError 表示「先重命名后刮削」硬门禁拦截原因。
type ScrapeGateError struct{ Code, FileID, Reason string }

func (e *ScrapeGateError) Error() string {
	return fmt.Sprintf("先重命名后刮削门禁拦截（%s）：%s", e.Code, e.Reason)
}

// VerifyBeforeScrapeGate 是供 STRM 与刮削模块调用的「先重命名后刮削」硬门禁。
func VerifyBeforeScrapeGate(idx *OrganizedIndex, scope Scope, fileID, currentParentID, currentName string, currentTemplates NamingTemplates) error {
	if idx == nil {
		return &ScrapeGateError{Code: "not_organized", FileID: fileID, Reason: "整理索引尚未初始化，禁止提前刮削"}
	}
	e, ok := idx.Get(scope, fileID)
	if !ok {
		return &ScrapeGateError{Code: "not_organized", FileID: fileID, Reason: "文件尚未完成整理重命名，禁止提前刮削"}
	}
	if e.DriftStatus == DriftDrifted {
		return &ScrapeGateError{Code: "drifted", FileID: fileID, Reason: fmt.Sprintf("文件已发生漂移（%s），请先重新整理", e.DriftReason)}
	}
	if e.DriftStatus == DriftIgnored {
		return &ScrapeGateError{Code: "ignored", FileID: fileID, Reason: "文件处于忽略漂移状态，禁止自动刮削"}
	}
	if e.ParentDirID != currentParentID || e.OrganizedName != currentName {
		return &ScrapeGateError{Code: "location_mismatch", FileID: fileID, Reason: "文件当前位置或名称与整理基线不一致"}
	}
	if e.TemplateFingerprint != TemplateFingerprint(currentTemplates) {
		return &ScrapeGateError{Code: "template_changed", FileID: fileID, Reason: "命名模板已变更，请先按新模板整理"}
	}
	return nil
}

// ===================== 5. 缺集查询与画质重复检测 =====================

// MissingSeasonEpisodes 描述单季缺失集号清单。
type MissingSeasonEpisodes struct {
	Season                   int
	Missing, Owned, Expected []int
}

// FindMissingEpisodes 对比已播出集号与已有库文件绑定，返回各季缺失集号清单。
func FindMissingEpisodes(bindings []FileBindingRecord, airedBySeason map[int][]int) []MissingSeasonEpisodes {
	owned := map[int]map[int]struct{}{}
	record := func(raw string, fallbackSeason int) {
		p := engine.ParseMediaName(raw)
		s := max(1, firstPositive(p.Season, fallbackSeason))
		for _, ep := range p.Episodes {
			if owned[s] == nil {
				owned[s] = map[int]struct{}{}
			}
			owned[s][ep] = struct{}{}
		}
	}
	for _, b := range bindings {
		if len(b.EpisodeCodes) > 0 {
			for _, code := range b.EpisodeCodes {
				record(code, b.SeasonNumber)
			}
		} else {
			record(b.Name, b.SeasonNumber)
		}
	}
	seasons := make([]int, 0, len(airedBySeason))
	for s := range airedBySeason {
		seasons = append(seasons, s)
	}
	sort.Ints(seasons)
	var out []MissingSeasonEpisodes
	for _, s := range seasons {
		expSet := map[int]struct{}{}
		for _, ep := range airedBySeason[s] {
			if ep > 0 {
				expSet[ep] = struct{}{}
			}
		}
		expList, ownList := sortedKeys(expSet), sortedKeys(owned[s])
		var missing []int
		for _, ep := range expList {
			if _, ok := owned[s][ep]; !ok {
				missing = append(missing, ep)
			}
		}
		if len(missing) > 0 {
			out = append(out, MissingSeasonEpisodes{Season: s, Missing: missing, Owned: ownList, Expected: expList})
		}
	}
	return out
}

// QualityDuplicateItem 表示画质重复分组内的单个文件评估项。
type QualityDuplicateItem struct {
	FileID, ParentID, Name, Path, Resolution string
	SizeBytes                                int64
	ResolutionRank                           int
	Protected, IsPT, HasSpecialSubtitle      bool
	ProtectionReasons                        []string
	CompanionSubtitles                       []FileFact
}

// QualityDuplicateGroup 表示同一电影或同一单集的画质重复分组。
type QualityDuplicateGroup struct {
	GroupKey, WorkID, EpisodeCode, BestResolution string
	MediaType                                     MediaType
	TMDBID, SeasonNumber, BestRank                int
	BestFiles, RedundantFiles                     []QualityDuplicateItem
}

// QualityDuplicateReport 汇总画质重复检测结果。
type QualityDuplicateReport struct {
	Groups                                 []QualityDuplicateGroup
	RedundantFileCount, ProtectedFileCount int
	ReclaimableBytes                       int64
}

// SafeDuplicateDeletePlan 表示经白名单与保底保留校验后的安全删除计划。
type SafeDuplicateDeletePlan struct {
	Videos, Subtitles []FileFact
	Rejected          []SkippedItem
	ReclaimedBytes    int64
}

// DetectQualityDuplicates 检测同电影或同单集的画质重复版本。
// 多集打包与未知分辨率不参与自动去重建议；PT 官组与特效字幕文件标记保护。
func DetectQualityDuplicates(bindings []FileBindingRecord, companionSubsByDir map[string][]FileFact) QualityDuplicateReport {
	rawGroups := map[string][]FileBindingRecord{}
	for _, b := range bindings {
		if b.MediaType == MediaMovie {
			k := fmt.Sprintf("movie:%s:%s", b.Scope.key(), b.WorkID)
			rawGroups[k] = append(rawGroups[k], b)
		} else if len(b.EpisodeCodes) == 1 {
			k := fmt.Sprintf("ep:%s:%s:S%02d:%s", b.Scope.key(), b.WorkID, b.SeasonNumber, b.EpisodeCodes[0])
			rawGroups[k] = append(rawGroups[k], b)
		}
	}

	var report QualityDuplicateReport
	for gk, list := range rawGroups {
		if len(list) < 2 {
			continue
		}
		type eval struct {
			b    FileBindingRecord
			res  string
			rank int
		}
		evals := make([]eval, 0, len(list))
		maxRank := -1
		for _, b := range list {
			rank, label := ParseResolutionRank(b.Name), ParseResolutionLabel(b.Name)
			if rank < 0 && b.Quality != "" {
				rank, label = ParseResolutionRank(b.Quality), ParseResolutionLabel(b.Quality)
			}
			if rank > maxRank {
				maxRank = rank
			}
			if label == "" {
				label = "未知"
			}
			evals = append(evals, eval{b: b, res: label, rank: rank})
		}
		var bestRaw, redRaw []eval
		for _, ev := range evals {
			if maxRank >= 0 && ev.rank == maxRank {
				bestRaw = append(bestRaw, ev)
			} else if ev.rank >= 0 && ev.rank < maxRank {
				redRaw = append(redRaw, ev)
			}
		}
		if len(bestRaw) == 0 || len(redRaw) == 0 {
			continue
		}
		build := func(ev eval, kept []eval) QualityDuplicateItem {
			var matched []FileFact
			var subNames []string
			for _, sub := range companionSubsByDir[ev.b.ParentID] {
				if !MatchesCompanionSubtitle(ev.b.Name, sub.Name) {
					continue
				}
				shared := false
				for _, k := range kept {
					if k.b.ParentID == sub.ParentID && MatchesCompanionSubtitle(k.b.Name, sub.Name) {
						shared = true
						break
					}
				}
				if !shared {
					matched, subNames = append(matched, sub), append(subNames, sub.Name)
				}
			}
			names := []string{ev.b.Name, ev.b.Path}
			isPT, ptR := IsPTRelease(names)
			isSpec, spR := IsSpecialSubtitle(names, subNames)
			var reasons []string
			if isPT {
				reasons = append(reasons, ptR)
			}
			if isSpec {
				reasons = append(reasons, spR)
			}
			return QualityDuplicateItem{
				FileID: ev.b.FileID, ParentID: ev.b.ParentID, Name: ev.b.Name, Path: ev.b.Path,
				SizeBytes: ev.b.SizeBytes, Resolution: ev.res, ResolutionRank: ev.rank,
				Protected: len(reasons) > 0, IsPT: isPT, HasSpecialSubtitle: isSpec,
				ProtectionReasons: reasons, CompanionSubtitles: matched,
			}
		}
		var bestItems, redItems []QualityDuplicateItem
		for _, ev := range bestRaw {
			bestItems = append(bestItems, build(ev, nil))
		}
		for _, ev := range redRaw {
			it := build(ev, bestRaw)
			redItems = append(redItems, it)
			report.RedundantFileCount++
			report.ReclaimableBytes += it.SizeBytes
			if it.Protected {
				report.ProtectedFileCount++
			}
		}
		sort.Slice(bestItems, func(i, j int) bool { return bestItems[i].SizeBytes > bestItems[j].SizeBytes })
		sort.Slice(redItems, func(i, j int) bool {
			if redItems[i].ResolutionRank != redItems[j].ResolutionRank {
				return redItems[i].ResolutionRank > redItems[j].ResolutionRank
			}
			return redItems[i].SizeBytes > redItems[j].SizeBytes
		})
		first, epCode := list[0], ""
		if first.MediaType != MediaMovie {
			epCode = first.EpisodeCodes[0]
		}
		report.Groups = append(report.Groups, QualityDuplicateGroup{
			GroupKey: gk, WorkID: first.WorkID, MediaType: first.MediaType, TMDBID: first.TMDBID,
			SeasonNumber: first.SeasonNumber, EpisodeCode: epCode, BestResolution: bestItems[0].Resolution,
			BestRank: maxRank, BestFiles: bestItems, RedundantFiles: redItems,
		})
	}
	sort.Slice(report.Groups, func(i, j int) bool { return report.Groups[i].GroupKey < report.Groups[j].GroupKey })
	return report
}

// PlanSafeDuplicateDeletion 对清理请求做白名单校验：严禁删除最高画质保留文件、未上榜文件及受保护（PT官组/特效字幕）文件。
func PlanSafeDuplicateDeletion(report QualityDuplicateReport, requestedIDs []string, includeSubs bool) SafeDuplicateDeletePlan {
	return PlanSafeDuplicateDeletionWithOptions(report, requestedIDs, includeSubs, false)
}

// PlanSafeDuplicateDeletionWithOptions 支持人工显式指定 allowProtected（默认 false）以保留安全边界并兼顾强删需求。
func PlanSafeDuplicateDeletionWithOptions(report QualityDuplicateReport, requestedIDs []string, includeSubs bool, allowProtected bool) SafeDuplicateDeletePlan {
	type entry struct {
		g QualityDuplicateGroup
		i QualityDuplicateItem
	}
	bestIDs := map[string]struct{}{}
	redMap := map[string]entry{}
	for _, g := range report.Groups {
		for _, b := range g.BestFiles {
			bestIDs[b.FileID] = struct{}{}
		}
		for _, r := range g.RedundantFiles {
			redMap[r.FileID] = entry{g: g, i: r}
		}
	}
	var plan SafeDuplicateDeletePlan
	seenReq, subSeen := map[string]struct{}{}, map[string]struct{}{}
	for _, raw := range requestedIDs {
		fid := strings.TrimSpace(raw)
		if fid == "" {
			continue
		}
		if _, dup := seenReq[fid]; dup {
			continue
		}
		seenReq[fid] = struct{}{}
		if _, isBest := bestIDs[fid]; isBest {
			plan.Rejected = append(plan.Rejected, SkippedItem{FileID: fid, Reason: "拒绝删除分组内的最高分辨率保留文件"})
			continue
		}
		ent, ok := redMap[fid]
		if !ok || len(ent.g.BestFiles) < 1 {
			plan.Rejected = append(plan.Rejected, SkippedItem{FileID: fid, Reason: "文件不在低分辨率冗余清单中"})
			continue
		}
		if ent.i.Protected && !allowProtected {
			reason := "protected_release_or_subtitle"
			if len(ent.i.ProtectionReasons) > 0 {
				reason += "：" + strings.Join(ent.i.ProtectionReasons, "；")
			}
			plan.Rejected = append(plan.Rejected, SkippedItem{FileID: fid, Reason: reason})
			continue
		}
		plan.Videos = append(plan.Videos, FileFact{FileID: ent.i.FileID, ParentID: ent.i.ParentID, Name: ent.i.Name, SizeBytes: ent.i.SizeBytes})
		plan.ReclaimedBytes += ent.i.SizeBytes
		if !includeSubs {
			continue
		}
		for _, sub := range ent.i.CompanionSubtitles {
			if _, isBest := bestIDs[sub.FileID]; isBest {
				continue
			}
			if _, dup := subSeen[sub.FileID]; dup {
				continue
			}
			subSeen[sub.FileID] = struct{}{}
			plan.Subtitles = append(plan.Subtitles, sub)
			plan.ReclaimedBytes += sub.SizeBytes
		}
	}
	return plan
}

// ===================== 内部工具函数 =====================

func relDirFromMap(dirID, targetRootID string, dirs map[string]DirFact) (string, bool) {
	var segs []string
	seen := map[string]struct{}{}
	cur := dirID
	for cur != "" && cur != targetRootID {
		if _, ok := seen[cur]; ok {
			return "", false
		}
		seen[cur] = struct{}{}
		info, ok := dirs[cur]
		if !ok || info.ParentID == "" {
			return "", false
		}
		segs, cur = append(segs, info.Name), info.ParentID
	}
	if cur != targetRootID {
		return "", false
	}
	slices.Reverse(segs)
	return strings.Join(segs, "/"), true
}

func uniqueStrings(vals ...string) []string {
	var out []string
	for _, v := range vals {
		if !slices.Contains(out, v) {
			out = append(out, v)
		}
	}
	return out
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

func firstPositive(a, b int) int {
	if a > 0 {
		return a
	}
	return b
}

func sortedKeys(m map[int]struct{}) []int {
	if len(m) == 0 {
		return nil
	}
	out := make([]int, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Ints(out)
	return out
}

func sleepWithCtx(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}
