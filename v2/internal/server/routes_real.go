package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/pickarm/mediary-scout/v2/internal/auth"
	"github.com/pickarm/mediary-scout/v2/internal/drives"
	"github.com/pickarm/mediary-scout/v2/internal/engine"
	"github.com/pickarm/mediary-scout/v2/internal/extensions"
	"github.com/pickarm/mediary-scout/v2/internal/library"
	"github.com/pickarm/mediary-scout/v2/internal/providers/community"
	"github.com/pickarm/mediary-scout/v2/internal/strm"
	"github.com/pickarm/mediary-scout/v2/internal/syslog"
)

// ============================================================================
// 一、已有库管理真接线（配置、模板、扫描、识别、整理预览、漂移、缺集、画质重复）
// ============================================================================

func (s *Server) handleLibraryConfigGet(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	configs := make([]map[string]any, 0)
	seen := make(map[string]bool)
	if kv, ok := s.deps.Store.KVGet("library_config", acctID, "default"); ok && len(kv.Val) > 0 {
		var saved []map[string]any
		if json.Unmarshal(kv.Val, &saved) == nil {
			for _, cfg := range saved {
				id := firstStrField(cfg, "id", "configId")
				if id != "" {
					seen[id] = true
				}
				configs = append(configs, cfg)
			}
		}
	}
	for _, kv := range s.deps.Store.ListKVByNamespace("library_scan_config", acctID) {
		var doc map[string]any
		if json.Unmarshal(kv.Val, &doc) != nil {
			continue
		}
		id := firstStrField(doc, "configId", "id")
		if id == "" {
			id = kv.Key
			doc["id"] = id
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		configs = append(configs, doc)
	}
	writeJSON(w, http.StatusOK, map[string]any{"configurations": configs, "total": len(configs)})
}

func (s *Server) handleLibraryManageSummary(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	configs := make([]map[string]any, 0)
	seen := make(map[string]bool)
	if kv, ok := s.deps.Store.KVGet("library_config", acctID, "default"); ok && len(kv.Val) > 0 {
		var saved []map[string]any
		if json.Unmarshal(kv.Val, &saved) == nil {
			for _, cfg := range saved {
				id := firstStrField(cfg, "id", "configId")
				if id != "" {
					seen[id] = true
				}
				configs = append(configs, cfg)
			}
		}
	}
	for _, kv := range s.deps.Store.ListKVByNamespace("library_scan_config", acctID) {
		var doc map[string]any
		if json.Unmarshal(kv.Val, &doc) != nil {
			continue
		}
		id := firstStrField(doc, "configId", "id")
		if id == "" {
			id = kv.Key
			doc["id"] = id
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		configs = append(configs, doc)
	}
	scans := s.listAccountJobs(r.Context(), acctID, "library_scan")
	recentScans := scans
	if len(recentScans) > 15 {
		recentScans = recentScans[:15]
	}
	if recentScans == nil {
		recentScans = []*engine.Job{}
	}
	files := s.listAccountFiles(r.Context(), acctID, "")
	writeJSON(w, http.StatusOK, map[string]any{
		"configurations":      configs,
		"configCount":         len(configs),
		"recentScans":         recentScans,
		"scanTaskCount":       len(scans),
		"fileCount":           len(files),
		"identificationCount": s.deps.Store.CountKVByNamespace("library_identification", acctID),
		"orgOpCount":          s.deps.Store.CountKVByNamespace("library_org_op", acctID),
		"autoOrgCount":        s.deps.Store.CountKVByNamespace("library_auto_org_item", acctID),
		"namingDirCount":      s.deps.Store.CountKVByNamespace("library_naming_dir", acctID),
		"namingFileCount":     s.deps.Store.CountKVByNamespace("library_naming_file", acctID),
		"templates":           s.loadLibraryTemplates(acctID),
	})
}

func (s *Server) handleLibraryConfigSave(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	var raw any
	if err := json.NewDecoder(r.Body).Decode(&raw); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效"})
		return
	}
	var configs []map[string]any
	switch tv := raw.(type) {
	case []any:
		for _, it := range tv {
			if m, ok := it.(map[string]any); ok {
				configs = append(configs, m)
			}
		}
	case map[string]any:
		if arr, ok := tv["configurations"].([]any); ok {
			for _, it := range arr {
				if m, ok := it.(map[string]any); ok {
					configs = append(configs, m)
				}
			}
		} else {
			// 单条配置追加或替换
			if kv, ok := s.deps.Store.KVGet("library_config", acctID, "default"); ok && len(kv.Val) > 0 {
				_ = json.Unmarshal(kv.Val, &configs)
			}
			id := firstStrField(tv, "id")
			if id == "" {
				id = newServerID("libcfg")
				tv["id"] = id
			}
			replaced := false
			for i, existing := range configs {
				if firstStrField(existing, "id") == id {
					configs[i] = tv
					replaced = true
					break
				}
			}
			if !replaced {
				configs = append(configs, tv)
			}
		}
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "不支持的配置载荷"})
		return
	}
	if configs == nil {
		configs = []map[string]any{}
	}
	if err := s.persistKV(r.Context(), "library_config", acctID, "default", configs, nil); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "保存库管理配置失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "configurations": configs, "total": len(configs)})
}

func (s *Server) loadLibraryTemplates(accountID string) library.NamingTemplates {
	tpl := library.DefaultNamingTemplates()
	if kv, ok := s.deps.Store.KVGet("library_template", accountID, "default"); ok && len(kv.Val) > 0 {
		var saved library.NamingTemplates
		if json.Unmarshal(kv.Val, &saved) == nil {
			tpl = library.MergeTemplates(saved)
		}
	}
	return tpl
}

func (s *Server) handleLibraryTemplateGet(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	tpl := s.loadLibraryTemplates(acctID)
	writeJSON(w, http.StatusOK, map[string]any{
		"templates":   tpl,
		"fingerprint": library.TemplateFingerprint(tpl),
		"presets":     library.NamingPresets(),
	})
}

func (s *Server) handleLibraryTemplateSave(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	var body struct {
		Template        string                   `json:"template"`
		Templates       *library.NamingTemplates `json:"templates"`
		MovieDirectory  string                   `json:"movieDirectory"`
		MovieFile       string                   `json:"movieFile"`
		TVDirectory     string                   `json:"tvDirectory"`
		SeasonDirectory string                   `json:"seasonDirectory"`
		EpisodeFile     string                   `json:"episodeFile"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "命名模板请求格式无效"})
			return
		}
	}
	tpl := s.loadLibraryTemplates(acctID)
	if body.Templates != nil {
		tpl = library.MergeTemplates(*body.Templates)
	}
	if strings.TrimSpace(body.MovieDirectory) != "" {
		tpl.MovieDirectory = strings.TrimSpace(body.MovieDirectory)
	}
	if strings.TrimSpace(body.MovieFile) != "" {
		tpl.MovieFile = strings.TrimSpace(body.MovieFile)
	}
	if strings.TrimSpace(body.TVDirectory) != "" {
		tpl.TVDirectory = strings.TrimSpace(body.TVDirectory)
	}
	if strings.TrimSpace(body.SeasonDirectory) != "" {
		tpl.SeasonDirectory = strings.TrimSpace(body.SeasonDirectory)
	}
	if strings.TrimSpace(body.EpisodeFile) != "" {
		tpl.EpisodeFile = strings.TrimSpace(body.EpisodeFile)
	}
	if strings.TrimSpace(body.Template) != "" {
		if _, err := library.ParseTemplate(strings.TrimSpace(body.Template)); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "命名模板语法无效: " + err.Error()})
			return
		}
		tpl.EpisodeFile = strings.TrimSpace(body.Template)
	}
	// 严格静态校验 5 类模板防止目录穿越与 Windows 非法字符
	for _, src := range []string{tpl.MovieDirectory, tpl.MovieFile, tpl.TVDirectory, tpl.SeasonDirectory, tpl.EpisodeFile} {
		if _, err := library.ParseTemplate(src); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "命名模板校验未通过: " + err.Error()})
			return
		}
	}
	if err := s.persistKV(r.Context(), "library_template", acctID, "default", tpl, nil); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "保存命名模板失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"templates":   tpl,
		"fingerprint": library.TemplateFingerprint(tpl),
	})
}

func (s *Server) handleLibraryDirectories(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	driveID := strings.TrimSpace(r.URL.Query().Get("driveId"))
	files := s.listAccountFiles(r.Context(), acctID, driveID)
	dirs := make([]map[string]any, 0)
	for _, f := range files {
		if f.IsDir {
			dirs = append(dirs, map[string]any{
				"id":       f.ID,
				"driveId":  f.DriveID,
				"fileId":   f.FileID,
				"parentId": f.ParentID,
				"name":     f.Name,
				"path":     f.Path,
			})
		}
	}
	for _, d := range s.listAccountDrives(r.Context(), acctID) {
		if driveID != "" && d.ID != driveID {
			continue
		}
		dirs = append(dirs, map[string]any{
			"id":       d.ID,
			"driveId":  d.ID,
			"fileId":   d.RootCID,
			"name":     d.Label + " 根目录",
			"path":     "/",
			"provider": d.Provider,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"directories": dirs, "total": len(dirs)})
}

func (s *Server) handleLibraryScansList(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	tasks := s.listAccountJobs(r.Context(), acctID, "library_scan")
	if tasks == nil {
		tasks = []*engine.Job{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"tasks": tasks, "total": len(tasks)})
}

func (s *Server) handleLibraryScanStart(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "当前处于演练模式，已拦截网盘目录扫描"})
		return
	}
	var body struct {
		DriveID     string   `json:"driveId"`
		SourceRoots []string `json:"sourceRoots"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	acctID := s.effectiveAccountID(r)
	driveID := strings.TrimSpace(body.DriveID)
	if driveID == "" {
		if drvs := s.listAccountDrives(r.Context(), acctID); len(drvs) > 0 {
			driveID = drvs[0].ID
		}
	}
	now := time.Now()
	taskID := newServerID("scan")
	tpl := s.loadLibraryTemplates(acctID)
	pl, _ := json.Marshal(map[string]any{
		"driveId":     driveID,
		"sourceRoots": body.SourceRoots,
		"templateFp":  library.TemplateFingerprint(tpl),
	})
	job := &engine.Job{
		ID:        taskID,
		AccountID: acctID,
		DriveID:   driveID,
		Kind:      "library_scan",
		Status:    "queued",
		Priority:  5,
		Progress:  json.RawMessage(`{"percent":0,"label":"扫描任务已创建，准备检查目录指纹"}`),
		Payload:   pl,
		StartedAt: now,
		UpdatedAt: now,
	}
	if err := s.persistJob(r.Context(), job); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "创建扫描任务失败: " + err.Error()})
		return
	}
	s.deps.LibraryPlanner.SaveCheckpoint(library.ScanCheckpoint{
		Scope:         library.Scope{AccountID: acctID, DriveID: driveID},
		TaskID:        taskID,
		Status:        "queued",
		TemplateFP:    library.TemplateFingerprint(tpl),
		PendingDirIDs: body.SourceRoots,
		UpdatedAt:     now,
	})
	if s.deps.SSE != nil {
		s.deps.SSE.Publish(syslog.Event{
			Type:      "job",
			AccountID: acctID,
			Payload:   map[string]any{"event": "scan_started", "taskId": taskID, "driveId": driveID},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "taskId": taskID, "job": job})
}

func (s *Server) handleScanTaskItem(w http.ResponseWriter, r *http.Request) {
	taskID := strings.TrimSpace(chi.URLParam(r, "taskId"))
	acctID := s.effectiveAccountID(r)
	job, ok := s.deps.Store.GetJob(taskID)
	if !ok || job.AccountID != acctID {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未找到对应扫描任务"})
		return
	}
	var cp *library.ScanCheckpoint
	if loaded, found := s.deps.LibraryPlanner.LoadCheckpoint(library.Scope{AccountID: acctID, DriveID: job.DriveID}, taskID); found {
		cp = &loaded
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"taskId":     job.ID,
		"status":     job.Status,
		"job":        job,
		"checkpoint": cp,
	})
}

func (s *Server) handleScanTaskFiles(w http.ResponseWriter, r *http.Request) {
	taskID := strings.TrimSpace(chi.URLParam(r, "taskId"))
	acctID := s.effectiveAccountID(r)
	driveID := ""
	if job, ok := s.deps.Store.GetJob(taskID); ok && job.AccountID == acctID {
		driveID = job.DriveID
	}
	files := s.listAccountFiles(r.Context(), acctID, driveID)
	if files == nil {
		files = []*engine.FileNode{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"taskId": taskID, "files": files, "total": len(files)})
}

func (s *Server) recognizeAccountFiles(ctx context.Context, acctID, driveID string, onlyUnbound bool) []map[string]any {
	rec := library.RuleRecognizer{}
	files := s.listAccountFiles(ctx, acctID, driveID)
	items := make([]map[string]any, 0)
	for _, f := range files {
		if f.IsDir || !library.IsVideoFilename(f.Name) {
			continue
		}
		if onlyUnbound && f.WorkID != "" && f.TMDBID != nil && *f.TMDBID > 0 {
			continue
		}
		res, _ := rec.Recognize(ctx, library.FileFact{
			FileID:    f.FileID,
			ParentID:  f.ParentID,
			Name:      f.Name,
			Path:      f.Path,
			SizeBytes: f.SizeBytes,
		})
		items = append(items, map[string]any{
			"id":          f.ID,
			"fileId":      f.FileID,
			"driveId":     f.DriveID,
			"name":        f.Name,
			"path":        f.Path,
			"workId":      f.WorkID,
			"tmdbId":      f.TMDBID,
			"mediaType":   f.MediaType,
			"recognition": res,
		})
	}
	return items
}

func (s *Server) handleLibraryPendingIdentifications(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	items := s.recognizeAccountFiles(r.Context(), acctID, strings.TrimSpace(r.URL.Query().Get("driveId")), true)
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
}

func (s *Server) handleScanTaskIdentifications(w http.ResponseWriter, r *http.Request) {
	taskID := strings.TrimSpace(chi.URLParam(r, "taskId"))
	acctID := s.effectiveAccountID(r)
	driveID := ""
	if job, ok := s.deps.Store.GetJob(taskID); ok && job.AccountID == acctID {
		driveID = job.DriveID
	}
	items := s.recognizeAccountFiles(r.Context(), acctID, driveID, false)
	writeJSON(w, http.StatusOK, map[string]any{"taskId": taskID, "items": items, "total": len(items)})
}

func (s *Server) handleLibraryIdentifyRun(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	var body struct {
		DriveID string `json:"driveId"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	items := s.recognizeAccountFiles(r.Context(), acctID, strings.TrimSpace(body.DriveID), true)
	now := time.Now()
	resRaw, _ := json.Marshal(map[string]any{"recognized": len(items)})
	job := &engine.Job{
		ID:         newServerID("ident"),
		AccountID:  acctID,
		DriveID:    strings.TrimSpace(body.DriveID),
		Kind:       "library_identify",
		Status:     "succeeded",
		Progress:   json.RawMessage(`{"percent":100,"label":"词法规则识别完成"}`),
		Payload:    json.RawMessage(`{}`),
		Result:     resRaw,
		StartedAt:  now,
		FinishedAt: &now,
		UpdatedAt:  now,
	}
	_ = s.persistJob(r.Context(), job)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "jobId": job.ID, "items": items, "total": len(items)})
}

func (s *Server) handleScanTaskIdentificationPatch(w http.ResponseWriter, r *http.Request) {
	fileID := strings.TrimSpace(chi.URLParam(r, "fileId"))
	acctID := s.effectiveAccountID(r)
	var body struct {
		WorkID       string   `json:"workId"`
		TMDBID       *int     `json:"tmdbId"`
		MediaType    string   `json:"mediaType"`
		SeasonNumber *int     `json:"seasonNumber"`
		EpisodeCodes []string `json:"episodeCodes"`
		Quality      string   `json:"quality"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效"})
		return
	}
	var target *engine.FileNode
	if f, ok := s.deps.Store.GetFile(fileID); ok && f.AccountID == acctID {
		target = f
	} else {
		for _, f := range s.listAccountFiles(r.Context(), acctID, "") {
			if f.FileID == fileID || f.ID == fileID {
				target = f
				break
			}
		}
	}
	if target == nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未找到对应的库文件节点"})
		return
	}
	if body.WorkID != "" {
		target.WorkID = body.WorkID
	}
	if body.TMDBID != nil {
		target.TMDBID = body.TMDBID
	}
	if body.MediaType != "" {
		target.MediaType = body.MediaType
	}
	if body.SeasonNumber != nil {
		target.SeasonNumber = body.SeasonNumber
	}
	if body.EpisodeCodes != nil {
		target.EpisodeCodes = body.EpisodeCodes
	}
	if body.Quality != "" {
		target.Quality = body.Quality
	}
	if err := s.persistFile(r.Context(), target); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "更新文件识别绑定失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "file": target})
}

func (s *Server) buildPreviewPlansForAccount(ctx context.Context, acctID, driveID string) []map[string]any {
	tpl := s.loadLibraryTemplates(acctID)
	files := s.listAccountFiles(ctx, acctID, driveID)
	plans := make([]map[string]any, 0)
	for _, f := range files {
		if f.IsDir || !library.IsVideoFilename(f.Name) {
			continue
		}
		parsed := engine.ParseMediaName(f.Name)
		mt := library.MediaType(f.MediaType)
		if mt == "" {
			if parsed.Season > 0 || len(parsed.Episodes) > 0 {
				mt = library.MediaTV
			} else {
				mt = library.MediaMovie
			}
		}
		title := parsed.Title
		year := parsed.Year
		tmdbID := 0
		if f.TMDBID != nil {
			tmdbID = *f.TMDBID
		}
		if f.WorkID != "" {
			if wk, ok := s.deps.Store.GetWork(f.WorkID); ok {
				if wk.Title != "" {
					title = wk.Title
				}
				if wk.Year > 0 {
					year = wk.Year
				}
				if wk.TMDBID > 0 {
					tmdbID = wk.TMDBID
				}
			}
		}
		if title == "" {
			title = strings.TrimSuffix(f.Name, filepath.Ext(f.Name))
		}
		season := parsed.Season
		if f.SeasonNumber != nil && *f.SeasonNumber > 0 {
			season = *f.SeasonNumber
		}
		epCode := ""
		epNum := 0
		if len(f.EpisodeCodes) > 0 {
			epCode = f.EpisodeCodes[0]
		} else if len(parsed.Episodes) > 0 {
			epNum = parsed.Episodes[0]
			if season <= 0 {
				season = 1
			}
			epCode = fmt.Sprintf("S%02dE%02d", season, epNum)
		}
		ident := library.MediaIdentity{
			WorkID:      f.WorkID,
			Title:       title,
			MediaType:   mt,
			Year:        year,
			TMDBID:      tmdbID,
			Season:      season,
			HasSeason:   season > 0,
			Episode:     epNum,
			HasEpisode:  epNum > 0,
			EpisodeCode: epCode,
			Resolution:  f.Quality,
		}
		rendered, err := library.RenderExpectedVideoTarget(ident, f.Name, tpl, "")
		if err != nil {
			continue
		}
		plans = append(plans, map[string]any{
			"operationKey":  fmt.Sprintf("org_%s", f.ID),
			"fileId":        f.FileID,
			"nodeId":        f.ID,
			"driveId":       f.DriveID,
			"originalName":  f.Name,
			"originalPath":  f.Path,
			"sourcePath":    f.Path,
			"targetRelPath": rendered.RelativePath,
			"targetPath":    rendered.RelativePath,
			"targetName":    rendered.FileName,
			"action":        "rename_move",
			"status":        "planned",
		})
	}
	return plans
}

func (s *Server) handleLibraryOrganizePreview(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	var body struct {
		TaskID  string `json:"taskId"`
		DriveID string `json:"driveId"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	taskID := strings.TrimSpace(body.TaskID)
	if taskID == "" {
		taskID = "latest"
	}
	plans := s.buildPreviewPlansForAccount(r.Context(), acctID, strings.TrimSpace(body.DriveID))
	_ = s.persistKV(r.Context(), "library_org_plan", acctID, taskID, plans, nil)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"taskId": taskID,
		"plans":  plans,
		"total":  len(plans),
	})
}

func (s *Server) handleScanTaskOrgGet(w http.ResponseWriter, r *http.Request) {
	taskID := strings.TrimSpace(chi.URLParam(r, "taskId"))
	acctID := s.effectiveAccountID(r)
	var plans []map[string]any
	if kv, ok := s.deps.Store.KVGet("library_org_plan", acctID, taskID); ok && len(kv.Val) > 0 {
		_ = json.Unmarshal(kv.Val, &plans)
	}
	if len(plans) == 0 {
		driveID := ""
		if job, ok := s.deps.Store.GetJob(taskID); ok && job.AccountID == acctID {
			driveID = job.DriveID
		}
		plans = s.buildPreviewPlansForAccount(r.Context(), acctID, driveID)
	}
	if plans == nil {
		plans = []map[string]any{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"taskId": taskID, "plans": plans, "total": len(plans)})
}

func (s *Server) handleScanTaskOrgRun(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "当前处于演练模式，已拦截库整理写入操作"})
		return
	}
	taskID := strings.TrimSpace(chi.URLParam(r, "taskId"))
	acctID := s.effectiveAccountID(r)
	now := time.Now()
	pl, _ := json.Marshal(map[string]any{"scanTaskId": taskID})
	job := &engine.Job{
		ID:        newServerID("org"),
		AccountID: acctID,
		Kind:      "library_org",
		Status:    "queued",
		Priority:  5,
		Progress:  json.RawMessage(`{"percent":0,"label":"非破坏性整理任务已登记"}`),
		Payload:   pl,
		StartedAt: now,
		UpdatedAt: now,
	}
	if err := s.persistJob(r.Context(), job); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "登记整理任务失败: " + err.Error()})
		return
	}
	var history []map[string]any
	if kv, ok := s.deps.Store.KVGet("library_org_history", acctID, "list"); ok && len(kv.Val) > 0 {
		_ = json.Unmarshal(kv.Val, &history)
	}
	history = append([]map[string]any{{
		"jobId":      job.ID,
		"scanTaskId": taskID,
		"status":     job.Status,
		"createdAt":  now.UTC().Format(time.RFC3339),
	}}, history...)
	if len(history) > 200 {
		history = history[:200]
	}
	_ = s.persistKV(r.Context(), "library_org_history", acctID, "list", history, nil)
	if s.deps.SSE != nil {
		s.deps.SSE.Publish(syslog.Event{
			Type:      "job",
			AccountID: acctID,
			Payload:   map[string]any{"event": "org_queued", "jobId": job.ID, "scanTaskId": taskID},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "jobId": job.ID, "job": job})
}

func (s *Server) handleScanTaskOrgOpGet(w http.ResponseWriter, r *http.Request) {
	taskID := strings.TrimSpace(chi.URLParam(r, "taskId"))
	opKey := strings.TrimSpace(chi.URLParam(r, "operationKey"))
	acctID := s.effectiveAccountID(r)
	var plans []map[string]any
	if kv, ok := s.deps.Store.KVGet("library_org_plan", acctID, taskID); ok && len(kv.Val) > 0 {
		_ = json.Unmarshal(kv.Val, &plans)
	}
	for _, p := range plans {
		if firstStrField(p, "operationKey") == opKey {
			writeJSON(w, http.StatusOK, p)
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"taskId": taskID, "operationKey": opKey, "status": "planned"})
}

func (s *Server) handleScanTaskOrgOpRun(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "当前处于演练模式，已拦截单项整理执行"})
		return
	}
	taskID := strings.TrimSpace(chi.URLParam(r, "taskId"))
	opKey := strings.TrimSpace(chi.URLParam(r, "operationKey"))
	acctID := s.effectiveAccountID(r)
	now := time.Now()
	pl, _ := json.Marshal(map[string]any{"scanTaskId": taskID, "operationKey": opKey})
	job := &engine.Job{
		ID:        newServerID("orgop"),
		AccountID: acctID,
		Kind:      "library_org",
		Status:    "queued",
		Payload:   pl,
		Progress:  json.RawMessage(`{"percent":0,"label":"单项非破坏性整理已入队"}`),
		StartedAt: now,
		UpdatedAt: now,
	}
	_ = s.persistJob(r.Context(), job)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "jobId": job.ID, "taskId": taskID, "operationKey": opKey})
}

func (s *Server) handleLibraryOrgHistory(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	history := make([]map[string]any, 0)
	if kv, ok := s.deps.Store.KVGet("library_org_history", acctID, "list"); ok && len(kv.Val) > 0 {
		var saved []map[string]any
		if json.Unmarshal(kv.Val, &saved) == nil {
			history = append(history, saved...)
		}
	}
	legacyOps := s.deps.Store.ListKVByNamespace("library_org_op", acctID)
	total := len(history) + len(legacyOps)
	limit := parseIntOr(r.URL.Query().Get("limit"), 50)
	if limit > 200 {
		limit = 200
	}
	for _, kv := range legacyOps {
		if len(history) >= limit {
			break
		}
		var op map[string]any
		if json.Unmarshal(kv.Val, &op) == nil {
			history = append(history, op)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"history": history, "total": total})
}

func (s *Server) handleLibraryOrganizedIndexGet(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	driveID := strings.TrimSpace(r.URL.Query().Get("driveId"))
	drvs := s.listAccountDrives(r.Context(), acctID)
	scopes := make([]library.Scope, 0, len(drvs)+1)
	if driveID != "" {
		scopes = append(scopes, library.Scope{AccountID: acctID, DriveID: driveID})
	} else {
		for _, d := range drvs {
			scopes = append(scopes, library.Scope{AccountID: acctID, DriveID: d.ID})
		}
		scopes = append(scopes, library.Scope{AccountID: acctID, DriveID: ""})
	}
	items := make([]library.IndexEntry, 0)
	for _, sc := range scopes {
		items = append(items, s.deps.LibraryIndex.ListDrifts(sc, library.DriftDrifted)...)
		items = append(items, s.deps.LibraryIndex.ListDrifts(sc, library.DriftIgnored)...)
		items = append(items, s.deps.LibraryIndex.ListDrifts(sc, library.DriftClean)...)
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
}

func (s *Server) handleLibraryOrganizedIndexPost(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	var body struct {
		Action  string   `json:"action"` // ignore | unignore
		DriveID string   `json:"driveId"`
		FileIDs []string `json:"fileIds"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效"})
		return
	}
	sc := library.Scope{AccountID: acctID, DriveID: strings.TrimSpace(body.DriveID)}
	updated := 0
	switch strings.ToLower(strings.TrimSpace(body.Action)) {
	case "ignore":
		updated = s.deps.LibraryIndex.IgnoreDrifts(sc, body.FileIDs)
	case "unignore":
		updated = s.deps.LibraryIndex.UnignoreDrifts(sc, body.FileIDs)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "updated": updated})
}

func (s *Server) handleLibraryDriftCheck(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	var body struct {
		DriveID string `json:"driveId"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	driveID := strings.TrimSpace(body.DriveID)
	files := s.listAccountFiles(r.Context(), acctID, driveID)
	scanned := make([]library.FileFact, 0, len(files))
	dirMap := make(map[string]library.DirFact)
	for _, f := range files {
		if f.IsDir {
			dirMap[f.FileID] = library.DirFact{DirID: f.FileID, ParentID: f.ParentID, Name: f.Name}
		} else {
			scanned = append(scanned, library.FileFact{
				FileID: f.FileID, ParentID: f.ParentID, Name: f.Name, Path: f.Path, SizeBytes: f.SizeBytes,
			})
		}
	}
	tpl := s.loadLibraryTemplates(acctID)
	sum := s.deps.LibraryIndex.Reconcile(
		library.Scope{AccountID: acctID, DriveID: driveID},
		scanned, dirMap, tpl, "", "", false, nil,
	)
	now := time.Now()
	resRaw, _ := json.Marshal(sum)
	job := &engine.Job{
		ID:         newServerID("drift"),
		AccountID:  acctID,
		DriveID:    driveID,
		Kind:       "library_drift",
		Status:     "succeeded",
		Progress:   json.RawMessage(`{"percent":100,"label":"漂移索引核对完成"}`),
		Result:     resRaw,
		StartedAt:  now,
		FinishedAt: &now,
		UpdatedAt:  now,
	}
	_ = s.persistJob(r.Context(), job)
	sc := library.Scope{AccountID: acctID, DriveID: driveID}
	drifts := s.deps.LibraryIndex.ListDrifts(sc, "")
	items := make([]map[string]any, 0, len(drifts))
	for _, dr := range drifts {
		if dr.DriftStatus == library.DriftClean {
			continue
		}
		items = append(items, map[string]any{
			"fileId":       dr.FileID,
			"path":         dr.ObservedRelPath,
			"expectedPath": dr.ExpectedRelPath,
			"reason":       dr.DriftReason,
			"status":       string(dr.DriftStatus),
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":    true,
		"jobId": job.ID,
		"summary": map[string]any{
			"checked": sum.IndexedTotal,
			"healthy": sum.CleanSkipped,
			"drifted": sum.Drifted,
			"ignored": sum.Ignored,
			"removed": sum.Removed,
		},
		"items": items,
		"total": len(items),
	})
}

func (s *Server) buildFileBindings(ctx context.Context, acctID, driveID string) ([]library.FileBindingRecord, map[string][]library.FileFact) {
	files := s.listAccountFiles(ctx, acctID, driveID)
	bindings := make([]library.FileBindingRecord, 0)
	subsByDir := make(map[string][]library.FileFact)
	for _, f := range files {
		if f.IsDir {
			continue
		}
		if library.IsSubtitleFilename(f.Name) {
			subsByDir[f.ParentID] = append(subsByDir[f.ParentID], library.FileFact{
				FileID: f.FileID, ParentID: f.ParentID, Name: f.Name, Path: f.Path, SizeBytes: f.SizeBytes,
			})
			continue
		}
		if !library.IsVideoFilename(f.Name) {
			continue
		}
		mt := library.MediaType(f.MediaType)
		if mt == "" {
			p := engine.ParseMediaName(f.Name)
			if p.Season > 0 || len(p.Episodes) > 0 {
				mt = library.MediaTV
			} else {
				mt = library.MediaMovie
			}
		}
		tmdbID := 0
		if f.TMDBID != nil {
			tmdbID = *f.TMDBID
		}
		season := 0
		if f.SeasonNumber != nil {
			season = *f.SeasonNumber
		}
		bindings = append(bindings, library.FileBindingRecord{
			Scope:        library.Scope{AccountID: f.AccountID, DriveID: f.DriveID},
			FileID:       f.FileID,
			ParentID:     f.ParentID,
			Name:         f.Name,
			Path:         f.Path,
			WorkID:       f.WorkID,
			Quality:      f.Quality,
			SizeBytes:    f.SizeBytes,
			MediaType:    mt,
			TMDBID:       tmdbID,
			SeasonNumber: season,
			EpisodeCodes: f.EpisodeCodes,
			UpdatedAt:    f.UpdatedAt,
		})
	}
	return bindings, subsByDir
}

func (s *Server) handleLibraryMissingEpisodes(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	bindings, _ := s.buildFileBindings(r.Context(), acctID, strings.TrimSpace(r.URL.Query().Get("driveId")))
	wall := s.deps.Store.ListWorksWall(engine.WallQuery{AccountID: acctID, Page: 1, PageSize: 2000})
	byWork := make(map[string][]library.FileBindingRecord)
	for _, b := range bindings {
		if b.WorkID != "" {
			byWork[b.WorkID] = append(byWork[b.WorkID], b)
		}
	}
	items := make([]map[string]any, 0)
	for _, wk := range wall.Items {
		if wk.MediaType == "movie" || len(wk.Seasons) == 0 {
			continue
		}
		var seasons []struct {
			SeasonNumber       int `json:"seasonNumber"`
			EpisodeCount       int `json:"episodeCount"`
			LatestAiredEpisode int `json:"latestAiredEpisode"`
		}
		if json.Unmarshal(wk.Seasons, &seasons) != nil {
			continue
		}
		aired := make(map[int][]int)
		for _, sn := range seasons {
			if sn.SeasonNumber <= 0 {
				continue
			}
			cnt := sn.LatestAiredEpisode
			if cnt <= 0 {
				cnt = sn.EpisodeCount
			}
			for ep := 1; ep <= cnt; ep++ {
				aired[sn.SeasonNumber] = append(aired[sn.SeasonNumber], ep)
			}
		}
		if len(aired) == 0 {
			continue
		}
		missing := library.FindMissingEpisodes(byWork[wk.ID], aired)
		if len(missing) > 0 {
			items = append(items, map[string]any{
				"workId":  wk.ID,
				"tmdbId":  wk.TMDBID,
				"title":   wk.Title,
				"seasons": missing,
			})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
}

func (s *Server) handleLibraryQualityDuplicates(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	bindings, subsByDir := s.buildFileBindings(r.Context(), acctID, strings.TrimSpace(r.URL.Query().Get("driveId")))
	report := library.DetectQualityDuplicates(bindings, subsByDir)
	groups := report.Groups
	if groups == nil {
		groups = []library.QualityDuplicateGroup{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"groups":             groups,
		"total":              len(groups),
		"redundantFileCount": report.RedundantFileCount,
		"protectedFileCount": report.ProtectedFileCount,
		"reclaimableBytes":   report.ReclaimableBytes,
	})
}

func (s *Server) handleLibraryTrackingSave(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "当前处于演练模式，已拦截追更追踪写入"})
		return
	}
	var body struct {
		WorkID      string `json:"workId"`
		TMDBID      int    `json:"tmdbId"`
		MediaType   string `json:"mediaType"`
		Title       string `json:"title"`
		DriveID     string `json:"driveId"`
		Status      string `json:"status"`
		AutoAcquire *bool  `json:"autoAcquire"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效"})
		return
	}
	acctID := s.effectiveAccountID(r)
	wk := s.findAccountWork(acctID, body.WorkID, body.TMDBID, body.MediaType)
	if wk == nil {
		if body.TMDBID <= 0 || strings.TrimSpace(body.Title) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "新建追踪作品必须提供 tmdbId 与 title"})
			return
		}
		mt := strings.TrimSpace(body.MediaType)
		if mt == "" {
			mt = "tv"
		}
		driveID := strings.TrimSpace(body.DriveID)
		if driveID == "" {
			driveID = "default"
		}
		wk = &engine.Work{
			ID:        newServerID("wrk"),
			AccountID: acctID,
			DriveID:   driveID,
			MediaType: mt,
			TMDBID:    body.TMDBID,
			Title:     strings.TrimSpace(body.Title),
			Status:    "tracking",
			CreatedAt: time.Now(),
		}
	}
	if strings.TrimSpace(body.Status) != "" {
		wk.Status = strings.TrimSpace(body.Status)
	}
	if body.AutoAcquire != nil {
		v := *body.AutoAcquire
		wk.AutoAcquire = &v
	}
	if err := s.persistWork(r.Context(), wk); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "保存作品追踪状态失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "work": wk})
}

// ============================================================================
// 二、STRM 与刮削真接线
// ============================================================================

// decryptStoredSecret 解密老库或 v2 的 enc:v1: 密文；非 enc:v1: 前缀原样返回。
// 所有候选主密钥均解密失败时返回空字符串，绝不把密文当明文发往外部。
func (s *Server) decryptStoredSecret(ctx context.Context, raw string) string {
	val := strings.TrimSpace(raw)
	if val == "" {
		return ""
	}
	if !strings.HasPrefix(val, auth.SecretCipherPrefix) {
		return val
	}
	candidates := []string{
		s.masterSecret(ctx),
		s.sessionSecret(ctx),
		s.deps.Config.SecretKey,
		s.deps.Config.SessionSecret,
	}
	seen := make(map[string]bool, len(candidates))
	for _, sec := range candidates {
		sec = strings.TrimSpace(sec)
		if sec == "" || seen[sec] {
			continue
		}
		seen[sec] = true
		if plain, err := auth.DecryptSecret(val, sec); err == nil {
			return strings.TrimSpace(plain)
		}
	}
	return ""
}

type strmSettingsDoc struct {
	Enabled               bool            `json:"enabled"`
	StrmRootDir           string          `json:"strmRootDir"`
	OpenListBaseURL       string          `json:"openlistBaseUrl"`
	OpenListAuthMode      string          `json:"openlistAuthMode"`
	OpenListToken         string          `json:"openlistToken,omitempty"`
	OpenListUsername      string          `json:"openlistUsername,omitempty"`
	OpenListPassword      string          `json:"openlistPassword,omitempty"`
	PlayURLPrefix         string          `json:"playUrlPrefix,omitempty"`
	URLEncodingMode       string          `json:"urlEncodingMode,omitempty"`
	WebhookSecret         string          `json:"webhookSecret,omitempty"`
	DeleteSyncMode        string          `json:"deleteSyncMode,omitempty"`
	DeleteDelaySeconds    int             `json:"deleteDelaySeconds,omitempty"`
	DeleteBatchFuseCount  int             `json:"deleteBatchFuseCount,omitempty"`
	AbortThresholdCount   int             `json:"abortThresholdCount,omitempty"`
	AbortThresholdRatio   float64         `json:"abortThresholdRatio,omitempty"`
	DailyReconcileEnabled bool            `json:"dailyReconcileEnabled,omitempty"`
	DailyReconcileHour    int             `json:"dailyReconcileHour,omitempty"`
	ScraperConfig         json.RawMessage `json:"scraperConfig,omitempty"`
}

func (s *Server) loadStrmSettingsDoc(acctID string) strmSettingsDoc {
	ctx := context.Background()
	resolvedRoot := strings.TrimSpace(s.deps.Config.StrmRootDir)
	if kv, ok := s.deps.Store.KVGet("account_setting", acctID, "strm_local_root_dir"); ok {
		if custom := parseSessionSecretJSON(kv.Val); custom != "" {
			resolvedRoot = custom
		}
	}
	if resolvedRoot == strings.TrimSpace(s.deps.Config.StrmRootDir) || resolvedRoot == "" {
		if kv, ok := s.deps.Store.KVGet("app_setting", "", "strm_local_root_dir"); ok {
			if custom := parseSessionSecretJSON(kv.Val); custom != "" {
				resolvedRoot = custom
			}
		}
	}
	doc := strmSettingsDoc{
		StrmRootDir:          resolvedRoot,
		URLEncodingMode:      strm.URLEncodingSegment,
		DeleteBatchFuseCount: strm.DefaultDeleteBatchFuseCount,
		AbortThresholdCount:  strm.DefaultAbortThresholdCount,
		AbortThresholdRatio:  strm.DefaultAbortThresholdRatio,
	}
	if kv, ok := s.deps.Store.KVGet("strm_settings", acctID, "default"); ok && len(kv.Val) > 0 {
		_ = json.Unmarshal(kv.Val, &doc)
		var legacy struct {
			OpenListTokenEncrypted     string  `json:"openlistTokenEncrypted"`
			OpenListPasswordEncrypted  string  `json:"openlistPasswordEncrypted"`
			EmbyWebhookSecretEncrypted string  `json:"embyWebhookSecretEncrypted"`
			CloudMissingAbortCount     int     `json:"cloudMissingAbortThresholdCount"`
			CloudMissingAbortRatio     float64 `json:"cloudMissingAbortThresholdRatio"`
		}
		if json.Unmarshal(kv.Val, &legacy) == nil {
			if doc.OpenListToken == "" && legacy.OpenListTokenEncrypted != "" {
				doc.OpenListToken = s.decryptStoredSecret(ctx, legacy.OpenListTokenEncrypted)
			}
			if doc.OpenListPassword == "" && legacy.OpenListPasswordEncrypted != "" {
				doc.OpenListPassword = s.decryptStoredSecret(ctx, legacy.OpenListPasswordEncrypted)
			}
			if doc.WebhookSecret == "" && legacy.EmbyWebhookSecretEncrypted != "" {
				doc.WebhookSecret = s.decryptStoredSecret(ctx, legacy.EmbyWebhookSecretEncrypted)
			}
			if legacy.CloudMissingAbortCount > 0 {
				doc.AbortThresholdCount = legacy.CloudMissingAbortCount
			}
			if legacy.CloudMissingAbortRatio > 0 && legacy.CloudMissingAbortRatio <= 1 {
				doc.AbortThresholdRatio = legacy.CloudMissingAbortRatio
			}
		}
		if strings.TrimSpace(doc.StrmRootDir) == "" {
			doc.StrmRootDir = resolvedRoot
		}
	}
	return doc
}

func (s *Server) loadStrmSettings(acctID string) strm.StrmSettings {
	doc := s.loadStrmSettingsDoc(acctID)
	return strm.StrmSettings{
		AccountID:            acctID,
		OpenListBaseURL:      doc.OpenListBaseURL,
		PlayURLPrefix:        doc.PlayURLPrefix,
		URLEncodingMode:      doc.URLEncodingMode,
		WebhookSecret:        doc.WebhookSecret,
		DeleteBatchFuseCount: doc.DeleteBatchFuseCount,
		AbortThresholdCount:  doc.AbortThresholdCount,
		AbortThresholdRatio:  doc.AbortThresholdRatio,
	}
}

func (s *Server) loadStrmMappings(acctID string) []strm.StrmMapping {
	seen := make(map[string]bool)
	list := make([]strm.StrmMapping, 0)
	if kv, ok := s.deps.Store.KVGet("strm_mappings", acctID, "list"); ok && len(kv.Val) > 0 {
		var saved []strm.StrmMapping
		if json.Unmarshal(kv.Val, &saved) == nil {
			for _, m := range saved {
				if m.ID != "" {
					seen[m.ID] = true
				}
				list = append(list, m)
			}
		}
	}
	for _, kv := range s.deps.Store.ListKVByNamespace("strm_mapping", acctID) {
		var m strm.StrmMapping
		if json.Unmarshal(kv.Val, &m) != nil {
			continue
		}
		if m.ID == "" {
			m.ID = kv.Key
		}
		if seen[m.ID] {
			continue
		}
		seen[m.ID] = true
		list = append(list, m)
	}
	// 自动补全缺失的网盘显示标签
	drvs := s.listAccountDrives(context.Background(), acctID)
	labelByID := make(map[string]string, len(drvs)*2)
	for _, d := range drvs {
		lbl := strings.TrimSpace(d.Label)
		if lbl == "" {
			lbl = d.Provider
		}
		if d.ID != "" {
			labelByID[d.ID] = lbl
		}
		if d.Provider != "" {
			labelByID[strings.ToLower(d.Provider)] = lbl
		}
	}
	for i := range list {
		if strings.TrimSpace(list[i].StorageLabel) == "" && strings.TrimSpace(list[i].ConnectedStorageID) != "" {
			key := strings.TrimSpace(list[i].ConnectedStorageID)
			if lbl, ok := labelByID[key]; ok {
				list[i].StorageLabel = lbl
			} else if lbl, ok := labelByID[strings.ToLower(key)]; ok {
				list[i].StorageLabel = lbl
			}
		}
	}
	return list
}

func (s *Server) loadStrmDeleteEvents(acctID string) []map[string]any {
	var list []map[string]any
	if kv, ok := s.deps.Store.KVGet("strm_delete_events", acctID, "list"); ok && len(kv.Val) > 0 {
		_ = json.Unmarshal(kv.Val, &list)
	}
	if list == nil {
		list = []map[string]any{}
	}
	return list
}

func (s *Server) listMergedStrmConflicts(acctID, identityKey string) []strm.StrmConflict {
	seen := make(map[string]bool)
	out := make([]strm.StrmConflict, 0)
	for _, c := range s.deps.StrmStore.ListConflicts(acctID, identityKey) {
		if c.ID != "" {
			seen[c.ID] = true
		}
		out = append(out, c)
	}
	for _, kv := range s.deps.Store.ListKVByNamespace("strm_conflict", acctID) {
		var c strm.StrmConflict
		if json.Unmarshal(kv.Val, &c) != nil {
			continue
		}
		if c.ID == "" {
			c.ID = kv.Key
		}
		if identityKey != "" && c.IdentityKey != identityKey {
			continue
		}
		if seen[c.ID] {
			continue
		}
		seen[c.ID] = true
		out = append(out, c)
	}
	return out
}

func (s *Server) handleStrmOverview(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	doc := s.loadStrmSettingsDoc(acctID)
	memEntries := s.deps.StrmStore.ListActiveEntries(acctID, "")
	kvEntryCount := s.deps.Store.CountKVByNamespace("strm_entry", acctID)
	entryCount := len(memEntries)
	if kvEntryCount > entryCount {
		entryCount = kvEntryCount
	}
	conflicts := s.listMergedStrmConflicts(acctID, "")
	pendingConflicts := 0
	for _, c := range conflicts {
		if strings.EqualFold(c.Status, "pending") || strings.EqualFold(c.Status, "open") {
			pendingConflicts++
		}
	}
	delEvents := s.loadStrmDeleteEvents(acctID)
	fuses := 0
	for _, e := range delEvents {
		if act := firstStrField(e, "action"); act == string(strm.DeleteActionFuseAbort) || act == string(strm.DeleteActionSuspendApproval) {
			fuses++
		}
	}
	mappings := s.loadStrmMappings(acctID)
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled":             doc.Enabled,
		"strmRootDir":         doc.StrmRootDir,
		"openlistBaseUrl":     doc.OpenListBaseURL,
		"openlistAuthMode":    doc.OpenListAuthMode,
		"hasOpenListToken":    strings.TrimSpace(doc.OpenListToken) != "",
		"playUrlPrefix":       doc.PlayURLPrefix,
		"deleteSyncMode":      doc.DeleteSyncMode,
		"mappings":            len(mappings),
		"entries":             entryCount,
		"conflicts":           pendingConflicts,
		"totalConflicts":      len(conflicts),
		"scrapeCount":         s.deps.Store.CountKVByNamespace("strm_scrape", acctID),
		"dirIndexCount":       s.deps.Store.CountKVByNamespace("strm_dir_index", acctID),
		"deleteFuses":         fuses,
		"deleteEventCount":    len(delEvents),
	})
}

func (s *Server) handleStrmSettingsGet(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	doc := s.loadStrmSettingsDoc(acctID)
	// 返回严格脱敏副本（绝不回传明文或 enc:v1: 密文）
	hasToken := strings.TrimSpace(doc.OpenListToken) != ""
	hasPwd := strings.TrimSpace(doc.OpenListPassword) != ""
	hasWebhook := strings.TrimSpace(doc.WebhookSecret) != ""
	safe := doc
	if hasToken {
		safe.OpenListToken = auth.MaskSecret(safe.OpenListToken)
	}
	if hasPwd {
		safe.OpenListPassword = auth.MaskSecret(safe.OpenListPassword)
	}
	if hasWebhook {
		safe.WebhookSecret = auth.MaskSecret(safe.WebhookSecret)
	}
	var safeScraper any
	if len(safe.ScraperConfig) > 0 {
		var parsed any
		if json.Unmarshal(safe.ScraperConfig, &parsed) == nil {
			safeScraper = redactSettingsAny(parsed, s.collectRedactedKeySet())
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled":               safe.Enabled,
		"strmRootDir":           safe.StrmRootDir,
		"openlistBaseUrl":       safe.OpenListBaseURL,
		"openlistAuthMode":      safe.OpenListAuthMode,
		"openlistToken":         safe.OpenListToken,
		"openlistUsername":      safe.OpenListUsername,
		"openlistPassword":      safe.OpenListPassword,
		"playUrlPrefix":         safe.PlayURLPrefix,
		"urlEncodingMode":       safe.URLEncodingMode,
		"webhookSecret":         safe.WebhookSecret,
		"deleteSyncMode":        safe.DeleteSyncMode,
		"deleteDelaySeconds":    safe.DeleteDelaySeconds,
		"deleteBatchFuseCount":  safe.DeleteBatchFuseCount,
		"abortThresholdCount":   safe.AbortThresholdCount,
		"abortThresholdRatio":   safe.AbortThresholdRatio,
		"dailyReconcileEnabled": safe.DailyReconcileEnabled,
		"dailyReconcileHour":    safe.DailyReconcileHour,
		"scraperConfig":         safeScraper,
		"hasOpenListToken":      hasToken,
		"hasOpenListPassword":   hasPwd,
		"hasWebhookSecret":      hasWebhook,
	})
}

func (s *Server) handleStrmSettingsSave(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	cur := s.loadStrmSettingsDoc(acctID)
	var body map[string]any
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效"})
		return
	}
	if b, ok := body["enabled"].(bool); ok {
		cur.Enabled = b
	}
	if v := firstStrField(body, "strmRootDir"); v != "" {
		cur.StrmRootDir = v
		_ = s.persistKV(r.Context(), "account_setting", acctID, "strm_local_root_dir", v, nil)
		_ = s.persistKV(r.Context(), "app_setting", "", "strm_local_root_dir", map[string]string{"value": v}, nil)
	}
	if v, ok := body["openlistBaseUrl"].(string); ok {
		cur.OpenListBaseURL = strings.TrimSpace(v)
	}
	if v, ok := body["openlistAuthMode"].(string); ok {
		cur.OpenListAuthMode = strings.TrimSpace(v)
	}
	if v, ok := body["openlistUsername"].(string); ok {
		cur.OpenListUsername = strings.TrimSpace(v)
	}
	if v, ok := body["playUrlPrefix"].(string); ok {
		cur.PlayURLPrefix = strings.TrimSpace(v)
	}
	if v, ok := body["urlEncodingMode"].(string); ok {
		cur.URLEncodingMode = strings.TrimSpace(v)
	}
	if v, ok := body["openlistToken"].(string); ok && !auth.IsMaskedPlaceholder(v) {
		cur.OpenListToken = strings.TrimSpace(v)
	}
	if v, ok := body["openlistPassword"].(string); ok && !auth.IsMaskedPlaceholder(v) {
		cur.OpenListPassword = strings.TrimSpace(v)
	}
	if v, ok := body["webhookSecret"].(string); ok && !auth.IsMaskedPlaceholder(v) {
		cur.WebhookSecret = strings.TrimSpace(v)
	}
	if n := intFromAny(body["deleteBatchFuseCount"]); n > 0 {
		cur.DeleteBatchFuseCount = n
	}
	if n := intFromAny(body["abortThresholdCount"]); n > 0 {
		cur.AbortThresholdCount = n
	}
	if f, ok := body["abortThresholdRatio"].(float64); ok && f > 0 && f <= 1 {
		cur.AbortThresholdRatio = f
	}
	if err := s.persistKV(r.Context(), "strm_settings", acctID, "default", cur, nil); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "保存 STRM 设置失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleStrmMappingsGet(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	list := s.loadStrmMappings(acctID)
	writeJSON(w, http.StatusOK, map[string]any{"mappings": list, "total": len(list)})
}

func (s *Server) handleStrmMappingCreate(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	var m strm.StrmMapping
	if err := json.NewDecoder(r.Body).Decode(&m); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "映射格式无效"})
		return
	}
	if m.ID == "" {
		m.ID = newServerID("map")
	}
	if m.OpenListPath != "" {
		norm, err := strm.NormalizeOpenListPath(m.OpenListPath)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		m.OpenListPath = norm
	}
	list := s.loadStrmMappings(acctID)
	list = append(list, m)
	if err := s.persistKV(r.Context(), "strm_mappings", acctID, "list", list, nil); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "保存 STRM 映射失败: " + err.Error()})
		return
	}
	_ = s.persistKV(r.Context(), "strm_mapping", acctID, m.ID, m, nil)
	s.deps.StrmEngine.RegisterMappings(m)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "mapping": m})
}

func (s *Server) handleStrmMappingUpdate(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	var patch strm.StrmMapping
	if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "映射格式无效"})
		return
	}
	list := s.loadStrmMappings(acctID)
	found := false
	for i := range list {
		if list[i].ID == id {
			patch.ID = id
			if patch.OpenListPath != "" {
				norm, err := strm.NormalizeOpenListPath(patch.OpenListPath)
				if err != nil {
					writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
					return
				}
				patch.OpenListPath = norm
			}
			list[i] = patch
			found = true
			break
		}
	}
	if !found {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未找到对应 STRM 映射"})
		return
	}
	if err := s.persistKV(r.Context(), "strm_mappings", acctID, "list", list, nil); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "更新 STRM 映射失败: " + err.Error()})
		return
	}
	_ = s.persistKV(r.Context(), "strm_mapping", acctID, patch.ID, patch, nil)
	s.deps.StrmEngine.RegisterMappings(patch)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "mapping": patch})
}

func (s *Server) handleStrmMappingDelete(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	list := s.loadStrmMappings(acctID)
	next := make([]strm.StrmMapping, 0, len(list))
	deleted := false
	for _, m := range list {
		if m.ID == id {
			deleted = true
			continue
		}
		next = append(next, m)
	}
	if !deleted {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未找到对应 STRM 映射"})
		return
	}
	_ = s.persistKV(r.Context(), "strm_mappings", acctID, "list", next, nil)
	s.deps.Store.KVDelete("strm_mapping", acctID, id)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deletedId": id})
}

func (s *Server) handleStrmMappingsAutoAlign(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用 OpenList 路径自动对齐"})
		return
	}
	var body struct {
		MountPath  string `json:"mountPath"`
		RemotePath string `json:"remotePath"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if body.MountPath == "" {
		body.MountPath = "/"
	}
	if body.RemotePath == "" {
		body.RemotePath = "/"
	}
	aligned, err := strm.AlignOpenListPath(body.MountPath, body.RemotePath)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "alignedPath": aligned})
}

func (s *Server) handleStrmConflictsGet(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	all := s.listMergedStrmConflicts(acctID, strings.TrimSpace(r.URL.Query().Get("identityKey")))
	total := len(all)
	limit := parseIntOr(r.URL.Query().Get("limit"), 50)
	if limit > 500 {
		limit = 500
	}
	out := all
	if len(out) > limit {
		out = out[:limit]
	}
	writeJSON(w, http.StatusOK, map[string]any{"conflicts": out, "total": total})
}

func (s *Server) handleStrmConflictResolve(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	var body struct {
		Resolution string `json:"resolution"`
		Action     string `json:"action"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	res := strings.TrimSpace(body.Resolution)
	if res == "" {
		res = strings.TrimSpace(body.Action)
	}
	updated, err := s.deps.StrmEngine.ResolveConflict(acctID, id, res)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "conflict": updated})
}

func (s *Server) handleStrmDeleteEventsGet(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	events := s.loadStrmDeleteEvents(acctID)
	writeJSON(w, http.StatusOK, map[string]any{"events": events, "total": len(events)})
}

func (s *Server) handleStrmDeleteEventAction(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已拦截删片事件审批操作"})
		return
	}
	acctID := s.effectiveAccountID(r)
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	var body struct {
		Action string `json:"action"` // approve | dismiss
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	act := strings.TrimSpace(body.Action)
	if act == "" {
		act = "dismiss"
	}
	events := s.loadStrmDeleteEvents(acctID)
	updated := false
	for i := range events {
		if firstStrField(events[i], "id") == id {
			events[i]["status"] = act
			events[i]["handledAt"] = time.Now().UTC().Format(time.RFC3339)
			updated = true
			break
		}
	}
	if updated {
		_ = s.persistKV(r.Context(), "strm_delete_events", acctID, "list", events, nil)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id, "action": act, "updated": updated})
}

func (s *Server) buildOpenListClientForAccount(acctID string, override *strmSettingsDoc) (*strm.OpenListClient, error) {
	doc := s.loadStrmSettingsDoc(acctID)
	if override != nil {
		if strings.TrimSpace(override.OpenListBaseURL) != "" {
			doc.OpenListBaseURL = override.OpenListBaseURL
		}
		if strings.TrimSpace(override.OpenListAuthMode) != "" {
			doc.OpenListAuthMode = override.OpenListAuthMode
		}
		if strings.TrimSpace(override.OpenListToken) != "" && !auth.IsMaskedPlaceholder(override.OpenListToken) {
			doc.OpenListToken = override.OpenListToken
		}
		if strings.TrimSpace(override.OpenListUsername) != "" {
			doc.OpenListUsername = override.OpenListUsername
		}
		if strings.TrimSpace(override.OpenListPassword) != "" && !auth.IsMaskedPlaceholder(override.OpenListPassword) {
			doc.OpenListPassword = override.OpenListPassword
		}
	}
	if strings.TrimSpace(doc.OpenListBaseURL) == "" {
		return nil, errors.New("尚未配置 OpenList 服务地址")
	}
	return strm.NewOpenListClient(strm.OpenListConfig{
		BaseURL:    doc.OpenListBaseURL,
		AuthMode:   doc.OpenListAuthMode,
		Token:      doc.OpenListToken,
		Username:   doc.OpenListUsername,
		Password:   doc.OpenListPassword,
		HTTPClient: s.deps.HTTPClient,
	})
}

func (s *Server) handleStrmOpenListBrowse(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	client, err := s.buildOpenListClientForAccount(acctID, nil)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"entries": []any{}, "total": 0, "message": err.Error()})
		return
	}
	dirPath := strings.TrimSpace(r.URL.Query().Get("path"))
	if dirPath == "" {
		dirPath = "/"
	}
	res, err := client.ListDirectory(r.Context(), dirPath, strm.OpenListListOptions{
		Page:    parseIntOr(r.URL.Query().Get("page"), 1),
		PerPage: parseIntOr(r.URL.Query().Get("perPage"), 100),
		Refresh: r.URL.Query().Get("refresh") == "1",
	})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path":     res.Path,
		"entries":  res.Items,
		"total":    res.Total,
		"provider": res.Provider,
	})
}

func (s *Server) handleStrmOpenListTest(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用 OpenList 连通性外呼测试"})
		return
	}
	acctID := s.effectiveAccountID(r)
	var override strmSettingsDoc
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&override)
	}
	client, err := s.buildOpenListClientForAccount(acctID, &override)
	if err != nil {
		writeJSON(w, http.StatusOK, strm.OpenListTestResult{OK: false, Message: err.Error()})
		return
	}
	res := client.TestConnection(r.Context())
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleStrmPathSync(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用 STRM 路径无损同步"})
		return
	}
	acctID := s.effectiveAccountID(r)
	var in strm.SyncItemInput
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&in)
	}
	if strings.TrimSpace(in.OpenListPath) == "" {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "outcome": "skipped", "message": "未提供待同步路径，已跳过"})
		return
	}
	settings := s.loadStrmSettings(acctID)
	in.KnownMappings = s.loadStrmMappings(acctID)
	res, err := s.deps.StrmEngine.SyncMediaItem(settings, in)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "result": res})
}

func (s *Server) handleStrmRunSync(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用 STRM 同步执行"})
		return
	}
	acctID := s.effectiveAccountID(r)
	var body struct {
		ForceRefresh bool `json:"forceRefresh"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	now := time.Now()
	mappings := s.loadStrmMappings(acctID)
	settings := s.loadStrmSettings(acctID)

	job := &engine.Job{
		ID:        newServerID("strm"),
		AccountID: acctID,
		Kind:      "strm_sync",
		Status:    "queued",
		Priority:  5,
		Progress:  json.RawMessage(`{"percent":0,"label":"STRM 同步任务已登记"}`),
		Payload:   json.RawMessage(`{}`),
		StartedAt: now,
		UpdatedAt: now,
	}

	var results []strm.ReconcileResult
	if olClient, err := s.buildOpenListClientForAccount(acctID, nil); err == nil && len(mappings) > 0 {
		doc := s.loadStrmSettingsDoc(acctID)
		eng := strm.NewSyncEngine(strm.SyncEngineOptions{
			StrmRoot: doc.StrmRootDir,
			Store:    s.deps.StrmStore,
			OpenList: olClient,
			Mappings: mappings,
		})
		for _, m := range mappings {
			if !m.Enabled {
				continue
			}
			results = append(results, eng.ReconcileMapping(r.Context(), settings, m, body.ForceRefresh))
		}
		fin := time.Now()
		job.Status = "succeeded"
		job.FinishedAt = &fin
		job.Progress = json.RawMessage(`{"percent":100,"label":"STRM 映射对账已完成"}`)
		resRaw, _ := json.Marshal(map[string]any{"mappings": len(results), "results": results})
		job.Result = resRaw
	}
	_ = s.persistJob(r.Context(), job)
	if s.deps.SSE != nil {
		s.deps.SSE.Publish(syslog.Event{
			Type:      "job",
			AccountID: acctID,
			Payload:   map[string]any{"event": "strm_sync", "jobId": job.ID, "status": job.Status},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "jobId": job.ID, "status": job.Status, "results": results})
}

func (s *Server) handleScrapeRun(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用元信息外呼刮削"})
		return
	}
	acctID := s.effectiveAccountID(r)
	var body struct {
		FilePath  string `json:"filePath"`
		MediaDir  string `json:"mediaDir"`
		MediaType string `json:"mediaType"`
		Renamed   bool   `json:"renamed"`
		Organized bool   `json:"organized"`
		TMDBID    int    `json:"tmdbId"`
		Title     string `json:"title"`
		Year      int    `json:"year"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	// 若指定了具体文件，入口强制走「先重命名后刮削」硬门禁
	if strings.TrimSpace(body.FilePath) != "" {
		if err := strm.RequireRenamedBeforeScrape(strm.RenameGateInput{
			MediaType:     body.MediaType,
			FilePath:      body.FilePath,
			Renamed:       body.Renamed,
			OrganizedFlag: body.Organized,
		}); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
	}
	now := time.Now()
	pl, _ := json.Marshal(body)
	job := &engine.Job{
		ID:        newServerID("scrape"),
		AccountID: acctID,
		Kind:      "scrape",
		Status:    "queued",
		Priority:  3,
		Progress:  json.RawMessage(`{"percent":0,"label":"元信息刮削任务已入队（遵守先重命名后刮削门禁）"}`),
		Payload:   pl,
		StartedAt: now,
		UpdatedAt: now,
	}
	_ = s.persistJob(r.Context(), job)
	if s.deps.SSE != nil {
		s.deps.SSE.Publish(syslog.Event{
			Type:      "job",
			AccountID: acctID,
			Payload:   map[string]any{"event": "scrape_queued", "jobId": job.ID},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "jobId": job.ID, "job": job})
}

// ============================================================================
// 三、115 生活事件流真接线
// ============================================================================

func (s *Server) findAccountPan115Drive(ctx context.Context, acctID, requestedID string) *engine.Drive {
	drvs := s.listAccountDrives(ctx, acctID)
	for _, d := range drvs {
		if d.Provider != "pan115" {
			continue
		}
		if requestedID == "" || d.ID == requestedID {
			return d
		}
	}
	return nil
}

func (s *Server) loadPan115Cursor(ctx context.Context, acctID, storageID string) drives.Pan115LifeCursorRecord {
	if rec, err := s.deps.Pan115LifeStore.GetCursor(ctx, acctID, storageID); err == nil && rec != nil {
		return *rec
	}
	if kv, ok := s.deps.Store.KVGet("pan115_life_cursor", acctID, storageID); ok && len(kv.Val) > 0 {
		var saved drives.Pan115LifeCursorRecord
		if json.Unmarshal(kv.Val, &saved) == nil {
			return saved
		}
	}
	if storageID != "" {
		if drv, ok := s.deps.Store.GetDrive(storageID); ok && len(drv.LifeCursor) > 0 {
			var saved drives.Pan115LifeCursorRecord
			if json.Unmarshal(drv.LifeCursor, &saved) == nil && saved.AccountID != "" {
				return saved
			}
		}
	}
	return drives.DefaultPan115LifeCursorRecord(acctID, storageID, time.Now())
}

func (s *Server) savePan115Cursor(ctx context.Context, rec drives.Pan115LifeCursorRecord) {
	_ = s.persistKV(ctx, "pan115_life_cursor", rec.AccountID, rec.ConnectedStorageID, rec, nil)
	if rec.ConnectedStorageID != "" {
		if drv, ok := s.deps.Store.GetDrive(rec.ConnectedStorageID); ok && drv.AccountID == rec.AccountID {
			if raw, err := json.Marshal(rec); err == nil {
				drv.LifeCursor = raw
				_ = s.persistDrive(ctx, drv)
			}
		}
	}
}

func (s *Server) handlePan115LifeGet(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	storageID := strings.TrimSpace(r.URL.Query().Get("storageId"))
	if storageID == "" {
		if drv := s.findAccountPan115Drive(r.Context(), acctID, ""); drv != nil {
			storageID = drv.ID
		}
	}
	cur := s.loadPan115Cursor(r.Context(), acctID, storageID)
	writeJSON(w, http.StatusOK, map[string]any{"cursor": cur})
}

func (s *Server) handlePan115LifeSave(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用 115 生活事件流"})
		return
	}
	acctID := s.effectiveAccountID(r)
	var body struct {
		StorageID           string `json:"storageId"`
		ConnectedStorageID  string `json:"connectedStorageId"`
		Enabled             *bool  `json:"enabled"`
		PollIntervalSeconds *int   `json:"pollIntervalSeconds"`
		DebounceSeconds     *int   `json:"debounceSeconds"`
		ResetCircuit        bool   `json:"resetCircuit"`
		Action              string `json:"action"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	storageID := strings.TrimSpace(body.StorageID)
	if storageID == "" {
		storageID = strings.TrimSpace(body.ConnectedStorageID)
	}
	if storageID == "" {
		if drv := s.findAccountPan115Drive(r.Context(), acctID, ""); drv != nil {
			storageID = drv.ID
		}
	}
	if body.ResetCircuit {
		if rec, err := s.deps.Pan115LifeStore.ResetCircuit(r.Context(), acctID, storageID, time.Now()); err == nil && rec != nil {
			s.savePan115Cursor(r.Context(), *rec)
		}
	}
	updated, err := s.deps.Pan115LifeStore.UpsertSettings(r.Context(), acctID, storageID, drives.Pan115LifeSettingsPatch{
		Enabled:             body.Enabled,
		PollIntervalSeconds: body.PollIntervalSeconds,
		DebounceSeconds:     body.DebounceSeconds,
		Now:                 time.Now(),
	})
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	s.savePan115Cursor(r.Context(), *updated)

	if strings.EqualFold(strings.TrimSpace(body.Action), "sync") {
		s.executePan115LifeSync(w, r, acctID, storageID)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "cursor": updated})
}

func (s *Server) handlePan115LifeSyncNow(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用 115 生活事件流同步"})
		return
	}
	acctID := s.effectiveAccountID(r)
	storageID := strings.TrimSpace(r.URL.Query().Get("storageId"))
	if storageID == "" {
		if drv := s.findAccountPan115Drive(r.Context(), acctID, ""); drv != nil {
			storageID = drv.ID
		}
	}
	s.executePan115LifeSync(w, r, acctID, storageID)
}

func (s *Server) executePan115LifeSync(w http.ResponseWriter, r *http.Request, acctID, storageID string) {
	drv := s.findAccountPan115Drive(r.Context(), acctID, storageID)
	cur := s.loadPan115Cursor(r.Context(), acctID, storageID)
	if drv == nil || strings.TrimSpace(drv.CredentialsEnc) == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"skipped": true,
			"message": "当前账号尚未绑定 115 网盘凭证，已跳过拉取",
			"cursor":  cur,
		})
		return
	}
	cookie, err := auth.DecryptSecret(drv.CredentialsEnc, s.masterSecret(r.Context()))
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "解密 115 网盘凭证失败"})
		return
	}
	client, err := drives.NewPan115LifeClient(drives.Pan115LifeClientOptions{
		Cookie:     cookie,
		HTTPClient: s.deps.HTTPClient,
		Rehearsal:  s.deps.Config.RehearsalMode,
	})
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	pullRes, pullErr := client.PullEvents(r.Context(), drives.Pan115LifePullInput{
		LastEventID:   cur.LastEventID,
		LastEventTime: cur.LastEventTime,
	})
	if pullErr != nil {
		if drives.IsPan115LifeRateLimitError(pullErr) {
			if rec, _ := s.deps.Pan115LifeStore.RecordRateLimitFailure(r.Context(), acctID, drv.ID, drives.Pan115LifeFailureInput{
				ErrorMessage: pullErr.Error(),
				Now:          time.Now(),
			}); rec != nil {
				s.savePan115Cursor(r.Context(), *rec)
			}
		} else if errors.Is(pullErr, drives.ErrAuthExpired) {
			if rec, _ := s.deps.Pan115LifeStore.RecordAuthFailure(r.Context(), acctID, drv.ID, drives.Pan115LifeFailureInput{
				ErrorMessage: pullErr.Error(),
				Now:          time.Now(),
			}); rec != nil {
				s.savePan115Cursor(r.Context(), *rec)
			}
		}
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": pullErr.Error()})
		return
	}
	updated, _ := s.deps.Pan115LifeStore.RecordPullSuccess(r.Context(), acctID, drv.ID, drives.Pan115LifePullSuccessInput{
		LastEventID:   pullRes.LatestEventID,
		LastEventTime: pullRes.LatestEventTime,
		EventCount:    len(pullRes.Events),
		AdvanceCursor: true,
		Now:           time.Now(),
	})
	if updated != nil {
		s.savePan115Cursor(r.Context(), *updated)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"baselineOnly": pullRes.BaselineOnly,
		"eventCount":   len(pullRes.Events),
		"cursor":       updated,
	})
}

// ============================================================================
// 四、签到中心真接线（单例复用 + KV 持久化 + 115 严守零外呼）
// ============================================================================

// CheckinRecordIndexLimit 签到记录 KV 索引上限（双端统一单一真源）。
const CheckinRecordIndexLimit = 500

// CheckinRecordKVKey 统一签到记录 KV 主键格式：<date>:<channel>。
func CheckinRecordKVKey(date, channel string) string {
	return fmt.Sprintf("%s:%s", strings.TrimSpace(date), strings.TrimSpace(channel))
}

// PersistCheckinRecordToStore 将签到记录写入 MemStore 统一 kv_cache（供定时任务与 HTTP 共用）。
func PersistCheckinRecordToStore(store *engine.MemStore, rec extensions.CheckinLogRecord) {
	if store == nil || rec.AccountID == "" || rec.CheckinDate == "" {
		return
	}
	key := CheckinRecordKVKey(rec.CheckinDate, string(rec.Channel))
	raw, err := json.Marshal(rec)
	if err != nil {
		return
	}
	now := time.Now()
	store.PutKV(&engine.KVEntry{
		Namespace: "checkin_record",
		AccountID: rec.AccountID,
		Key:       key,
		Val:       raw,
		Version:   1,
		UpdatedAt: now,
	})
	var keys []string
	if kv, ok := store.KVGet("checkin_record", rec.AccountID, "_keys"); ok && len(kv.Val) > 0 {
		_ = json.Unmarshal(kv.Val, &keys)
	}
	exists := false
	for _, k := range keys {
		if k == key {
			exists = true
			break
		}
	}
	if !exists {
		keys = append(keys, key)
		if len(keys) > CheckinRecordIndexLimit {
			keys = keys[len(keys)-CheckinRecordIndexLimit:]
		}
		if kb, err := json.Marshal(keys); err == nil {
			store.PutKV(&engine.KVEntry{
				Namespace: "checkin_record",
				AccountID: rec.AccountID,
				Key:       "_keys",
				Val:       kb,
				Version:   1,
				UpdatedAt: now,
			})
		}
	}
}

// RestoreCheckinRecordsFromStore 启动时恢复签到记录（兼容旧格式 <channel>_<date> 键）。
func RestoreCheckinRecordsFromStore(store *engine.MemStore, checkinSvc *extensions.CheckinService) {
	if store == nil || checkinSvc == nil {
		return
	}
	for _, acc := range store.ListAccounts() {
		kv, ok := store.KVGet("checkin_record", acc.ID, "_keys")
		if !ok || len(kv.Val) == 0 {
			continue
		}
		var keys []string
		if json.Unmarshal(kv.Val, &keys) != nil {
			continue
		}
		for _, k := range keys {
			rkv, ok := store.KVGet("checkin_record", acc.ID, k)
			if !ok || len(rkv.Val) == 0 {
				continue
			}
			var rec extensions.CheckinLogRecord
			if json.Unmarshal(rkv.Val, &rec) == nil && rec.AccountID != "" && rec.CheckinDate != "" {
				checkinSvc.SeedRecord(rec)
			}
		}
	}
}

func (s *Server) persistCheckinRecord(ctx context.Context, rec extensions.CheckinLogRecord) {
	key := CheckinRecordKVKey(rec.CheckinDate, string(rec.Channel))
	_ = s.persistKV(ctx, "checkin_record", rec.AccountID, key, rec, nil)
	// 同时维护账号签到记录键索引，便于重启全量恢复
	var keys []string
	if kv, ok := s.deps.Store.KVGet("checkin_record", rec.AccountID, "_keys"); ok && len(kv.Val) > 0 {
		_ = json.Unmarshal(kv.Val, &keys)
	}
	exists := false
	for _, k := range keys {
		if k == key {
			exists = true
			break
		}
	}
	if !exists {
		keys = append(keys, key)
		if len(keys) > CheckinRecordIndexLimit {
			keys = keys[len(keys)-CheckinRecordIndexLimit:]
		}
		_ = s.persistKV(ctx, "checkin_record", rec.AccountID, "_keys", keys, nil)
	}
}

func (s *Server) handleCheckinCalendar(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	days := parseIntOr(r.URL.Query().Get("days"), 14)
	cal := s.deps.Checkin.BuildCalendar(acctID, days)
	writeJSON(w, http.StatusOK, cal)
}

func (s *Server) handleCheckinPan115Confirm(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	var body struct {
		RewardSummary string `json:"rewardSummary"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	rec := s.deps.Checkin.ConfirmManual115(acctID, body.RewardSummary)
	s.persistCheckinRecord(r.Context(), rec)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"status":  rec.Status,
		"record":  rec,
		"message": "已本地记录 115 手动签到（严守零外呼红线）",
	})
}

func (s *Server) handleCheckinRun(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	var body struct {
		Channel       string `json:"channel"`
		Manual        bool   `json:"manual"`
		RewardSummary string `json:"rewardSummary"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	ch := extensions.CheckinChannelID(strings.TrimSpace(body.Channel))
	if ch == "" {
		ch = extensions.ChannelPan115
	}
	// 115 严守零外呼硬红线：手动确认直接本地落盘，非手动一律熔断拒绝外呼
	if ch == extensions.ChannelPan115 {
		if body.Manual {
			rec := s.deps.Checkin.ConfirmManual115(acctID, body.RewardSummary)
			s.persistCheckinRecord(r.Context(), rec)
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":      true,
				"status":  rec.Status,
				"record":  rec,
				"message": "已本地记录 115 手动签到（严守零外呼红线）",
			})
			return
		}
		rec, _ := s.deps.Checkin.RunCheckin(r.Context(), acctID, extensions.ChannelPan115)
		s.persistCheckinRecord(r.Context(), rec)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":                false,
			"status":            rec.Status,
			"record":            rec,
			"manualExternalUrl": extensions.Pan115CheckinOfficialURL,
			"message":           extensions.Pan115CheckinRiskReason,
		})
		return
	}
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用自动外呼签到"})
		return
	}
	rec, err := s.deps.Checkin.RunCheckin(r.Context(), acctID, ch)
	s.persistCheckinRecord(r.Context(), rec)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "channel": ch, "record": rec, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": extensions.IsCheckinSuccessStatus(rec.Status), "channel": ch, "record": rec})
}

// ============================================================================
// 五、Emby / Jellyfin 真实库存审计真接线（双重 403 拦截）
// ============================================================================

func (s *Server) resolveMediaServerCreds(acctID, preferredKind string) (extensions.MediaServerAuditKind, string, string, []map[string]any) {
	configured := make([]map[string]any, 0)
	var embyURL, embyKey, jfURL, jfKey, subURL, subKey, subKind string
	if acc, ok := s.deps.Store.GetAccount(acctID); ok && len(acc.Settings) > 0 {
		var m map[string]any
		if json.Unmarshal(acc.Settings, &m) == nil {
			embyURL = firstStrField(m, "media_server_emby_url", "emby_url")
			embyKey = firstStrField(m, "media_server_emby_api_key", "emby_api_key")
			jfURL = firstStrField(m, "media_server_jellyfin_url", "jellyfin_url")
			jfKey = firstStrField(m, "media_server_jellyfin_api_key", "jellyfin_api_key")
			if ms, ok := m["media_server"].(map[string]any); ok {
				subURL = firstStrField(ms, "baseUrl", "url")
				subKey = firstStrField(ms, "apiKey")
				subKind = firstStrField(ms, "kind")
			}
		}
	}
	if embyURL != "" {
		configured = append(configured, map[string]any{"kind": "emby", "baseUrl": embyURL, "configured": embyKey != ""})
	}
	if jfURL != "" {
		configured = append(configured, map[string]any{"kind": "jellyfin", "baseUrl": jfURL, "configured": jfKey != ""})
	}
	if strings.EqualFold(preferredKind, "jellyfin") && jfURL != "" && jfKey != "" {
		return extensions.AuditServerJellyfin, jfURL, jfKey, configured
	}
	if embyURL != "" && embyKey != "" {
		return extensions.AuditServerEmby, embyURL, embyKey, configured
	}
	if jfURL != "" && jfKey != "" {
		return extensions.AuditServerJellyfin, jfURL, jfKey, configured
	}
	if subURL != "" && subKey != "" {
		k := extensions.AuditServerEmby
		if strings.EqualFold(subKind, "jellyfin") {
			k = extensions.AuditServerJellyfin
		}
		return k, subURL, subKey, configured
	}
	return extensions.AuditServerEmby, "", "", configured
}

func (s *Server) handleAuditGet(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	var report any
	if kv, ok := s.deps.Store.KVGet("media_audit_report", acctID, "latest"); ok && len(kv.Val) > 0 {
		_ = json.Unmarshal(kv.Val, &report)
	}
	items := []any{}
	if repMap, ok := report.(map[string]any); ok {
		if arr, ok := repMap["missingFindings"].([]any); ok {
			items = append(items, arr...)
		}
		if arr, ok := repMap["upgradeFindings"].([]any); ok {
			items = append(items, arr...)
		}
	}
	_, _, _, configured := s.resolveMediaServerCreds(acctID, "")
	writeJSON(w, http.StatusOK, map[string]any{
		"rehearsal":         s.deps.Config.RehearsalMode,
		"configuredServers": configured,
		"report":            report,
		"items":             items,
		"total":             len(items),
	})
}

func (s *Server) handleAuditRun(w http.ResponseWriter, r *http.Request) {
	// 第一重演练模式 403 拦截
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用 Emby/Jellyfin 真实库存审计"})
		return
	}
	acctID := s.effectiveAccountID(r)
	var body struct {
		ServerKind string   `json:"serverKind"` // emby | jellyfin
		BaseURL    string   `json:"baseUrl"`
		APIKey     string   `json:"apiKey"`
		LibraryIDs []string `json:"libraryIds"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	kind := extensions.AuditServerEmby
	if strings.EqualFold(body.ServerKind, "jellyfin") {
		kind = extensions.AuditServerJellyfin
	}
	if body.BaseURL == "" || body.APIKey == "" {
		resKind, resURL, resKey, _ := s.resolveMediaServerCreds(acctID, body.ServerKind)
		if body.BaseURL == "" {
			body.BaseURL = resURL
		}
		if body.APIKey == "" {
			body.APIKey = resKey
		}
		if body.ServerKind == "" {
			kind = resKind
		}
	}

	now := time.Now()
	if strings.TrimSpace(body.BaseURL) == "" || strings.TrimSpace(body.APIKey) == "" {
		eval := extensions.AuditEvaluationResult{
			ServersScanned:        []extensions.MediaServerAuditKind{},
			MissingFindings:       []extensions.MissingSeasonFinding{},
			UpgradeFindings:       []extensions.QualityUpgradeFinding{},
			SuggestedMissingQueue: []extensions.MissingSeasonFinding{},
			SuggestedUpgradeQueue: []extensions.QualityUpgradeFinding{},
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"scanned": 0,
			"skipped": true,
			"message": "尚未配置 Emby/Jellyfin 服务地址与 API Key，跳过扫描",
			"report":  eval,
		})
		return
	}

	// 第二重演练保护由 AuditClient.ScanInventory 内部再次兜底
	inv, err := s.deps.AuditClient.ScanInventory(r.Context(), kind, body.BaseURL, body.APIKey, body.LibraryIDs)
	if err != nil {
		var auditErr *extensions.AuditError
		if errors.As(err, &auditErr) && auditErr.Status == http.StatusForbidden {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": auditErr.Message})
			return
		}
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	cfg := extensions.DefaultMediaServerAuditConfig()
	eval := extensions.EvaluateAudit(cfg, []extensions.MediaServerInventorySnapshot{inv}, nil, nil, now)
	_ = s.persistKV(r.Context(), "media_audit_report", acctID, "latest", eval, nil)

	resRaw, _ := json.Marshal(eval)
	job := &engine.Job{
		ID:         newServerID("audit"),
		AccountID:  acctID,
		Kind:       "media_audit",
		Status:     "succeeded",
		Progress:   json.RawMessage(`{"percent":100,"label":"Emby/Jellyfin 真实库存审计完成"}`),
		Result:     resRaw,
		StartedAt:  now,
		FinishedAt: &now,
		UpdatedAt:  now,
	}
	_ = s.persistJob(r.Context(), job)
	if s.deps.SSE != nil {
		s.deps.SSE.Publish(syslog.Event{
			Type:      "job",
			AccountID: acctID,
			Payload:   map[string]any{"event": "media_audit_done", "jobId": job.ID},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"jobId":   job.ID,
		"scanned": inv.SeriesCount + inv.MovieCount,
		"report":  eval,
	})
}

// ============================================================================
// 六、社区源与云端过盾网关真接线
// ============================================================================

func (s *Server) handleCloudSolverTest(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用云端过盾连通测试"})
		return
	}
	acctID := s.effectiveAccountID(r)
	var body struct {
		Target string                       `json:"target"` // turnstile | page | both
		Config *community.CloudSolverConfig `json:"config"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	cfg := community.DefaultCloudSolverConfig()
	if acc, ok := s.deps.Store.GetAccount(acctID); ok && len(acc.Settings) > 0 {
		var m map[string]any
		if json.Unmarshal(acc.Settings, &m) == nil {
			if raw, exists := m["cloud_solver_config_json"]; exists {
				switch tv := raw.(type) {
				case string:
					_ = json.Unmarshal([]byte(tv), &cfg)
				default:
					if b, err := json.Marshal(tv); err == nil {
						_ = json.Unmarshal(b, &cfg)
					}
				}
			}
		}
	}
	if body.Config != nil {
		if body.Config.TurnstileEndpoint != "" {
			cfg.TurnstileEndpoint = body.Config.TurnstileEndpoint
		}
		if body.Config.TurnstileMode != "" {
			cfg.TurnstileMode = body.Config.TurnstileMode
		}
		if body.Config.TurnstileAPIKey != "" && !auth.IsMaskedPlaceholder(body.Config.TurnstileAPIKey) {
			cfg.TurnstileAPIKey = body.Config.TurnstileAPIKey
		}
		if body.Config.ManualTurnstileToken != "" && !auth.IsMaskedPlaceholder(body.Config.ManualTurnstileToken) {
			cfg.ManualTurnstileToken = body.Config.ManualTurnstileToken
		}
		cfg.TurnstileEnabled = cfg.TurnstileEnabled || body.Config.TurnstileEnabled
		if body.Config.PageSolverEndpoint != "" {
			cfg.PageSolverEndpoint = body.Config.PageSolverEndpoint
		}
		if body.Config.PageSolverMode != "" {
			cfg.PageSolverMode = body.Config.PageSolverMode
		}
		if body.Config.PageSolverAPIKey != "" && !auth.IsMaskedPlaceholder(body.Config.PageSolverAPIKey) {
			cfg.PageSolverAPIKey = body.Config.PageSolverAPIKey
		}
		cfg.PageSolverEnabled = cfg.PageSolverEnabled || body.Config.PageSolverEnabled
	}

	client := community.NewCloudSolverClient(cfg, s.deps.HTTPClient)
	target := strings.ToLower(strings.TrimSpace(body.Target))
	if target == "" {
		if cfg.PageSolverEndpoint != "" && cfg.TurnstileEndpoint == "" {
			target = "page"
		} else if cfg.PageSolverEndpoint != "" && cfg.TurnstileEndpoint != "" {
			target = "both"
		} else {
			target = "turnstile"
		}
	}
	results := make([]community.CloudSolverProbeResult, 0, 2)
	if target == "turnstile" || target == "both" {
		results = append(results, client.TestTurnstileConnectivity(r.Context()))
	}
	if target == "page" || target == "both" {
		results = append(results, client.TestPageSolverConnectivity(r.Context()))
	}
	allOK := len(results) > 0
	for _, r := range results {
		if !r.OK {
			allOK = false
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      allOK,
		"target":  target,
		"results": results,
	})
}

func (s *Server) handleHDHiveOAuthStart(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用 HDHive OAuth 外呼授权"})
		return
	}
	acctID := s.effectiveAccountID(r)
	state := newServerID("hdh")
	exp := time.Now().Add(10 * time.Minute)
	_ = s.persistKV(r.Context(), "oauth_state", acctID, "hdhive:"+state, map[string]any{"createdAt": time.Now().UTC().Format(time.RFC3339)}, &exp)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "state": state, "message": "HDHive OAuth 授权状态已生成"})
}

func (s *Server) handleHDHiveOAuthCallback(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	state := strings.TrimSpace(r.URL.Query().Get("state"))
	if state != "" {
		if _, ok := s.deps.Store.KVGet("oauth_state", acctID, "hdhive:"+state); !ok {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "OAuth state 无效或已过期"})
			return
		}
		s.deps.Store.KVDelete("oauth_state", acctID, "hdhive:"+state)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ============================================================================
// 七、豆瓣想看总览与核心插件只读连通探活
// ============================================================================

func (s *Server) handleDoubanWishGet(w http.ResponseWriter, r *http.Request) {
	acctID := s.effectiveAccountID(r)
	cfgOut := map[string]any{"enabled": false, "hasCookie": false}
	if acc, ok := s.deps.Store.GetAccount(acctID); ok && len(acc.Settings) > 0 {
		var m map[string]any
		if json.Unmarshal(acc.Settings, &m) == nil {
			if raw, exists := m["douban_wish_config"].(map[string]any); exists && raw != nil {
				hasCk := strings.TrimSpace(firstStrField(raw, "cookie")) != ""
				for k, v := range raw {
					if strings.EqualFold(k, "cookie") {
						if hasCk {
							cfgOut["cookie"] = auth.MaskSecret(firstStrField(raw, "cookie"))
						}
						continue
					}
					cfgOut[k] = v
				}
				cfgOut["hasCookie"] = hasCk
			}
		}
	}
	all := s.deps.Store.ListKVByNamespace("douban_wish", acctID)
	statusCounts := make(map[string]int)
	items := make([]map[string]any, 0, min(30, len(all)))
	limit := parseIntOr(r.URL.Query().Get("limit"), 30)
	if limit > 100 {
		limit = 100
	}
	for _, kv := range all {
		var doc map[string]any
		if json.Unmarshal(kv.Val, &doc) != nil {
			continue
		}
		st := firstStrField(doc, "status")
		if st == "" {
			st = "unknown"
		}
		statusCounts[st]++
		if len(items) < limit {
			items = append(items, doc)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"config":       cfgOut,
		"total":        len(all),
		"statusCounts": statusCounts,
		"items":        items,
	})
}

func (s *Server) handlePluginTest(w http.ResponseWriter, r *http.Request) {
	if s.deps.Config.RehearsalMode {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "演练模式已禁用外部服务连通性测试"})
		return
	}
	pluginID := strings.TrimSpace(chi.URLParam(r, "id"))
	acctID := s.effectiveAccountID(r)
	settings := map[string]any{}
	if acc, ok := s.deps.Store.GetAccount(acctID); ok && len(acc.Settings) > 0 {
		_ = json.Unmarshal(acc.Settings, &settings)
	}
	start := time.Now()
	probeCtx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()

	client := s.deps.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 12 * time.Second}
	}

	reply := func(ok bool, msg string) {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        ok,
			"pluginId":  pluginID,
			"latencyMs": time.Since(start).Milliseconds(),
			"message":   msg,
		})
	}

	doGET := func(rawURL string, headers map[string]string) (int, error) {
		req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, rawURL, nil)
		if err != nil {
			return 0, err
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := client.Do(req)
		if err != nil {
			return 0, err
		}
		_ = resp.Body.Close()
		return resp.StatusCode, nil
	}

	switch pluginID {
	case "media_server":
		kind, baseURL, apiKey, _ := s.resolveMediaServerCreds(acctID, "")
		if baseURL == "" || apiKey == "" {
			reply(false, "尚未配置 Emby/Jellyfin 服务地址与 API Key")
			return
		}
		target := strings.TrimRight(baseURL, "/") + "/System/Info"
		code, err := doGET(target, map[string]string{"X-Emby-Token": apiKey})
		if err != nil {
			reply(false, fmt.Sprintf("连接 %s 失败: %v", kind, err))
			return
		}
		if code >= 200 && code < 300 {
			reply(true, fmt.Sprintf("%s 连通正常（HTTP %d）", kind, code))
			return
		}
		reply(false, fmt.Sprintf("%s 返回状态 HTTP %d", kind, code))
	case "prowlarr":
		baseURL := strings.TrimRight(firstStrField(settings, "prowlarr_base_url"), "/")
		apiKey := firstStrField(settings, "prowlarr_api_key")
		if baseURL == "" || apiKey == "" {
			reply(false, "尚未配置 Prowlarr 服务地址与 API Key")
			return
		}
		code, err := doGET(baseURL+"/api/v1/system/status", map[string]string{"X-Api-Key": apiKey})
		if err != nil {
			reply(false, fmt.Sprintf("连接 Prowlarr 失败: %v", err))
			return
		}
		if code >= 200 && code < 300 {
			reply(true, fmt.Sprintf("Prowlarr 连通正常（HTTP %d）", code))
			return
		}
		reply(false, fmt.Sprintf("Prowlarr 返回状态 HTTP %d", code))
	case "pansou":
		candidates := []string{}
		if u := strings.TrimRight(firstStrField(settings, "pansou_base_url"), "/"); u != "" {
			candidates = append(candidates, u)
		} else {
			candidates = append(candidates, "http://media-track-pansou-1:8888", "https://so.252035.xyz")
		}
		var lastErr string
		for _, base := range candidates {
			code, err := doGET(base, nil)
			if err == nil && code >= 200 && code < 400 {
				reply(true, fmt.Sprintf("PanSou 连通正常：%s（HTTP %d）", base, code))
				return
			}
			if err != nil {
				lastErr = fmt.Sprintf("%s: %v", base, err)
			} else {
				lastErr = fmt.Sprintf("%s: HTTP %d", base, code)
			}
		}
		reply(false, "PanSou 探测失败（"+lastErr+"）")
	case "llm":
		baseURL := strings.TrimRight(firstStrField(settings, "llm_base_url"), "/")
		apiKey := firstStrField(settings, "llm_api_key")
		if baseURL == "" {
			baseURL = strings.TrimRight(s.deps.Config.AgentModelBaseURL, "/")
		}
		if apiKey == "" {
			apiKey = s.deps.Config.AgentModelAPIKey
		}
		if baseURL == "" {
			reply(false, "尚未配置 LLM Base URL")
			return
		}
		hdr := map[string]string{}
		if apiKey != "" {
			hdr["Authorization"] = "Bearer " + apiKey
		}
		code, err := doGET(baseURL+"/models", hdr)
		if err != nil {
			reply(false, fmt.Sprintf("连接 LLM 服务失败: %v", err))
			return
		}
		if code >= 200 && code < 300 {
			reply(true, fmt.Sprintf("LLM 接口连通正常（HTTP %d）", code))
			return
		}
		reply(false, fmt.Sprintf("LLM 接口返回 HTTP %d", code))
	case "tmdb":
		if s.deps.TMDB == nil {
			reply(false, "TMDB 客户端未初始化")
			return
		}
		items, err := s.deps.TMDB.SearchMulti(probeCtx, "Dune", 5)
		if err != nil {
			reply(false, fmt.Sprintf("TMDB 探测失败: %v", err))
			return
		}
		reply(true, fmt.Sprintf("TMDB 连通正常，测试检索返回 %d 条结果", len(items)))
	default:
		reply(false, "当前插件暂不支持在线只读探活: "+pluginID)
	}
}

var _ = sort.Strings
