package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/pickarm/mediary-scout/v2/internal/assistant"
	"github.com/pickarm/mediary-scout/v2/internal/auth"
	"github.com/pickarm/mediary-scout/v2/internal/config"
	"github.com/pickarm/mediary-scout/v2/internal/db"
	"github.com/pickarm/mediary-scout/v2/internal/drives"
	"github.com/pickarm/mediary-scout/v2/internal/engine"
	"github.com/pickarm/mediary-scout/v2/internal/extensions"
	"github.com/pickarm/mediary-scout/v2/internal/migratev1"
	"github.com/pickarm/mediary-scout/v2/internal/providers"
	"github.com/pickarm/mediary-scout/v2/internal/registry"
	"github.com/pickarm/mediary-scout/v2/internal/scheduler"
	"github.com/pickarm/mediary-scout/v2/internal/server"
	"github.com/pickarm/mediary-scout/v2/internal/syslog"
	"github.com/pickarm/mediary-scout/v2/internal/webui"
)

func main() {
	if base := strings.ToLower(filepath.Base(os.Args[0])); base == "node" || base == "node.exe" {
		os.Exit(runNodeShim(os.Args[1:]))
	}

	args := os.Args[1:]
	if len(args) == 0 {
		args = []string{"serve"}
	}
	switch args[0] {
	case "serve":
		if err := runServe(); err != nil {
			fmt.Fprintf(os.Stderr, "[xunying] 启动失败: %v\n", err)
			os.Exit(1)
		}
	case "reset-password":
		if err := runResetPassword(args[1:]); err != nil {
			fmt.Fprintf(os.Stderr, "[xunying] 重置密码失败: %v\n", err)
			os.Exit(1)
		}
	case "migrate":
		if err := runMigrateCLI(args[1:]); err != nil {
			fmt.Fprintf(os.Stderr, "[xunying] 迁移命令失败: %v\n", err)
			os.Exit(1)
		}
	case "bench":
		if err := runBench(args[1:]); err != nil {
			fmt.Fprintf(os.Stderr, "[xunying] 压测失败: %v\n", err)
			os.Exit(1)
		}
	case "version", "-v", "--version":
		cfg := config.LoadFromEnv()
		fmt.Printf("xunying %s (%s)\n", cfg.BuildVersion, cfg.BuildCommit)
	default:
		fmt.Fprintf(os.Stderr, "用法: xunying [serve | reset-password <用户名> | migrate <detect|run|verify> | bench | version]\n")
		os.Exit(2)
	}
}

func runNodeShim(args []string) int {
	joined := strings.Join(args, " ")
	if strings.Contains(joined, "/api/health") {
		port := strings.TrimSpace(os.Getenv("PORT"))
		if port == "" {
			port = "3000"
		}
		client := &http.Client{Timeout: 4 * time.Second}
		resp, err := client.Get("http://127.0.0.1:" + port + "/api/health")
		if err != nil {
			return 1
		}
		_ = resp.Body.Close()
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			return 0
		}
		return 1
	}
	if strings.Contains(joined, "reset-password.mjs") {
		var rest []string
		for _, a := range args {
			if strings.Contains(a, "reset-password.mjs") {
				continue
			}
			rest = append(rest, a)
		}
		if err := runResetPassword(rest); err != nil {
			fmt.Fprintf(os.Stderr, "%v\n", err)
			return 1
		}
		return 0
	}
	fmt.Fprintf(os.Stderr, "xunying node 兼容垫片仅支持 /api/health 检查与 scripts/reset-password.mjs\n")
	return 2
}

func runServe() error {
	startAt := time.Now()
	cfg := config.LoadFromEnv()
	if err := cfg.Validate(); err != nil {
		return err
	}

	logHub, err := syslog.NewHub(syslog.Config{
		LogDir:        cfg.LogDir,
		RetentionDays: cfg.LogRetentionDays,
		MaxFileBytes:  int64(cfg.LogMaxFileMB) * 1024 * 1024,
		MaxTotalBytes: int64(cfg.LogMaxTotalMB) * 1024 * 1024,
	})
	if err != nil {
		return fmt.Errorf("初始化日志中心失败: %w", err)
	}
	defer func() { _ = logHub.Close() }()

	sse := syslog.NewSSEBroker()
	defer sse.Close()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	var pool *db.Pool
	if !cfg.DemoMode {
		p, err := db.Open(ctx, cfg.PostgresURL, cfg.MaxDBConns)
		if err != nil {
			return fmt.Errorf("连接 PostgreSQL 失败: %w", err)
		}
		pool = p
		defer pool.Close()

		if err := pool.EnsureSchema(ctx); err != nil {
			return fmt.Errorf("初始化 xunying_v2 架构失败: %w", err)
		}
	}

	store := engine.NewMemStore(engine.MemStoreOptions{})
	if pool != nil {
		if err := loadMemStoreFromDB(ctx, pool, store); err != nil {
			return fmt.Errorf("装载全内存热状态失败: %w", err)
		}
	}

	hub := registry.NewHub()
	registerCoreMeta(hub)
	server.RegisterAllPlugins(hub)
	llmClient := assistant.NewLLMClient(assistant.LLMConfig{
		BaseURL:       cfg.AgentModelBaseURL,
		ModelID:       cfg.AgentModelID,
		APIKey:        cfg.AgentModelAPIKey,
		RehearsalMode: cfg.RehearsalMode,
		HTTPClient:    &http.Client{Transport: cfg.ConfigureHTTPTransport(), Timeout: 60 * time.Second},
	})
	if _, aerr := assistant.NewService(hub, store, llmClient, assistant.ServiceHooks{}); aerr != nil {
		logHub.Record(syslog.Entry{Level: "warn", Category: "system", Source: "server", Action: "AI 助手初始化告警", Message: aerr.Error()})
	}

	sched := scheduler.New(scheduler.Options{
		RehearsalMode: cfg.RehearsalMode,
	})
	if cfg.WorkerEnabled {
		sched.Start(ctx)
		defer sched.Stop()
	}

	var legacyReport *migratev1.LegacyReport
	if pool != nil {
		rep, err := migratev1.Detect(ctx, pool.Pool, cfg.LegacyEnvSnapshot())
		if err != nil {
			logHub.Record(syslog.Entry{
				Level:    "warn",
				Category: "system",
				Source:   "server",
				Action:   "老库探测告警",
				Message:  fmt.Sprintf("探测 public.* 老库时发生非致命错误：%v", err),
			})
		} else {
			legacyReport = rep
			if rep.Detected && !rep.AlreadyMigrated {
				fmt.Printf("[xunying] %s\n", rep.SummaryText)
			}
		}
	}

	httpClient := &http.Client{Transport: cfg.ConfigureHTTPTransport()}
	driveMgr := drives.RegisterAllDrives(hub, httpClient)
	tmdbProxyBase := strings.TrimSpace(os.Getenv("TMDB_PROXY_BASE_URL"))
	if tmdbProxyBase == "" {
		tmdbProxyBase = "https://tmdb-proxy.mediaryscout.app"
	}
	tmdbClient, tmdbErr := providers.NewTMDBClient(providers.TMDBClientOptions{
		ReadToken:     cfg.TMDBReadToken,
		ProxyBaseURLs: []string{tmdbProxyBase},
		HTTPClient:    httpClient,
	})
	if tmdbErr != nil {
		logHub.Record(syslog.Entry{Level: "warn", Category: "system", Source: "server", Action: "TMDB 初始化告警", Message: tmdbErr.Error()})
	}
	tmdbImages := providers.NewTMDBImageProxy(providers.TMDBImageProxyOptions{
		CustomBaseURL: cfg.TMDBImageBaseURL,
		ProxyBaseURLs: []string{tmdbProxyBase},
		DiskCacheDir:  filepath.Join(os.TempDir(), "xunying-tmdb-img-cache"),
	})
	updater := extensions.NewImageUpdateChecker(extensions.ImageUpdateCheckerOptions{
		Image:        cfg.ImageRepo,
		Tag:          cfg.ImageTag,
		BuildCommit:  cfg.BuildCommit,
		BuildVersion: cfg.BuildVersion,
		HTTPClient:   httpClient,
	})
	updateHold := extensions.NewUpdateHoldController(extensions.UpdateHoldOptions{
		AuthCheck: func(r *http.Request) bool {
			if cfg.WorkerSecret == "" {
				return false
			}
			return r.Header.Get("X-Worker-Secret") == cfg.WorkerSecret ||
				strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ") == cfg.WorkerSecret
		},
	})

	srv := server.New(server.Deps{
		Config:        cfg,
		DB:            pool,
		Store:         store,
		Registry:      hub,
		Scheduler:     sched,
		Logs:          logHub,
		SSE:           sse,
		Drives:        driveMgr,
		TMDB:          tmdbClient,
		TMDBImages:    tmdbImages,
		Updater:       updater,
		UpdateHold:    updateHold,
		StartedAt:     startAt,
		StaticHandler: webui.Handler(),
		ReloadFromDB: func(rctx context.Context) error {
			if pool == nil {
				return nil
			}
			return loadMemStoreFromDB(rctx, pool, store)
		},
	})

	addr := fmt.Sprintf("%s:%d", cfg.Host, cfg.Port)
	httpSrv := &http.Server{
		Addr:              addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	msg := fmt.Sprintf("巡影 v2 已启动，监听 %s，启动耗时 %dms（演练=%v，演示=%v）。", addr, time.Since(startAt).Milliseconds(), cfg.RehearsalMode, cfg.DemoMode)
	if legacyReport != nil && legacyReport.Detected && !legacyReport.AlreadyMigrated {
		msg += " 已检测到巡影 v1 历史库，请在浏览器打开后完成站主鉴权并选择一键迁移或跳过。"
	}
	fmt.Println("[xunying] " + msg)
	logHub.Record(syslog.Entry{
		Level:    "info",
		Category: "system",
		Source:   "server",
		Action:   "系统服务启动完成",
		Message:  msg,
	})

	errCh := make(chan error, 1)
	go func() {
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			errCh <- err
		}
	}()

	select {
	case <-ctx.Done():
		shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = store.FlushNow(shutCtx)
		return httpSrv.Shutdown(shutCtx)
	case err := <-errCh:
		return err
	}
}

func loadMemStoreFromDB(ctx context.Context, pool *db.Pool, store *engine.MemStore) error {
	accRows, err := pool.Query(ctx, `SELECT id, username, password_hash, COALESCE(group_id,''), is_owner, settings, extra, created_at, updated_at FROM xunying_v2.accounts`)
	if err != nil {
		return err
	}
	for accRows.Next() {
		var a engine.Account
		var settingsRaw, extraRaw []byte
		if err := accRows.Scan(&a.ID, &a.Username, &a.PasswordHash, &a.GroupID, &a.IsOwner, &settingsRaw, &extraRaw, &a.CreatedAt, &a.UpdatedAt); err != nil {
			accRows.Close()
			return err
		}
		a.Settings = settingsRaw
		a.Extra = extraRaw
		store.UpsertAccount(&a)
	}
	accRows.Close()

	drvRows, err := pool.Query(ctx, `SELECT id, account_id, provider, provider_uid, COALESCE(label,''), credentials_enc, COALESCE(root_cid,''), category_cids, status, COALESCE(frozen_reason,''), frozen_at, space_total, space_used, space_probed_at, life_cursor, extra, sort_order, created_at, updated_at FROM xunying_v2.drives ORDER BY sort_order ASC`)
	if err != nil {
		return err
	}
	for drvRows.Next() {
		var d engine.Drive
		var catRaw, cursorRaw, extraRaw []byte
		if err := drvRows.Scan(&d.ID, &d.AccountID, &d.Provider, &d.ProviderUID, &d.Label, &d.CredentialsEnc, &d.RootCID, &catRaw, &d.Status, &d.FrozenReason, &d.FrozenAt, &d.SpaceTotal, &d.SpaceUsed, &d.SpaceProbedAt, &cursorRaw, &extraRaw, &d.SortOrder, &d.CreatedAt, &d.UpdatedAt); err != nil {
			drvRows.Close()
			return err
		}
		d.CategoryCIDs = catRaw
		d.LifeCursor = cursorRaw
		d.Extra = extraRaw
		store.UpsertDrive(&d)
	}
	drvRows.Close()

	wRows, err := pool.Query(ctx, `SELECT id, account_id, drive_id, media_type, tmdb_id, title, original_title, year, COALESCE(poster_path,''), COALESCE(release_date,''), auto_acquire, status, seasons, episodes, copies, sources, extra, created_at, updated_at FROM xunying_v2.works`)
	if err != nil {
		return err
	}
	for wRows.Next() {
		var w engine.Work
		var seasonsRaw, epRaw, cpRaw, srcRaw, exRaw []byte
		if err := wRows.Scan(&w.ID, &w.AccountID, &w.DriveID, &w.MediaType, &w.TMDBID, &w.Title, &w.OriginalTitle, &w.Year, &w.PosterPath, &w.ReleaseDate, &w.AutoAcquire, &w.Status, &seasonsRaw, &epRaw, &cpRaw, &srcRaw, &exRaw, &w.CreatedAt, &w.UpdatedAt); err != nil {
			wRows.Close()
			return err
		}
		w.Seasons = seasonsRaw
		w.Episodes = epRaw
		w.Copies = cpRaw
		w.Sources = srcRaw
		w.Extra = exRaw
		store.UpsertWork(&w)
	}
	wRows.Close()

	jRows, err := pool.Query(ctx, `SELECT id, account_id, COALESCE(drive_id,''), COALESCE(work_id,''), kind, status, priority, progress, payload, result, steps, attempts, next_attempt_at, started_at, finished_at, updated_at FROM xunying_v2.jobs ORDER BY started_at DESC LIMIT 5000`)
	if err != nil {
		return err
	}
	for jRows.Next() {
		var j engine.Job
		var progRaw, plRaw, resRaw, stRaw []byte
		if err := jRows.Scan(&j.ID, &j.AccountID, &j.DriveID, &j.WorkID, &j.Kind, &j.Status, &j.Priority, &progRaw, &plRaw, &resRaw, &stRaw, &j.Attempts, &j.NextAttemptAt, &j.StartedAt, &j.FinishedAt, &j.UpdatedAt); err != nil {
			jRows.Close()
			return err
		}
		j.Progress = progRaw
		j.Payload = plRaw
		j.Result = resRaw
		j.Steps = stRaw
		store.UpsertJob(&j)
	}
	jRows.Close()

	eRows, err := pool.Query(ctx, `SELECT id, account_id, COALESCE(drive_id,''), COALESCE(work_id,''), COALESCE(job_id,''), category, kind, level, read, title, message, payload, created_at FROM xunying_v2.events ORDER BY created_at DESC LIMIT 2000`)
	if err != nil {
		return err
	}
	for eRows.Next() {
		var e engine.Event
		var plRaw []byte
		if err := eRows.Scan(&e.ID, &e.AccountID, &e.DriveID, &e.WorkID, &e.JobID, &e.Category, &e.Kind, &e.Level, &e.Read, &e.Title, &e.Message, &plRaw, &e.CreatedAt); err != nil {
			eRows.Close()
			return err
		}
		e.Payload = plRaw
		store.AppendEvent(&e)
	}
	eRows.Close()

	kvRows, err := pool.Query(ctx, `SELECT ns, account_id, k, val, expires_at, version, updated_at FROM xunying_v2.kv_cache WHERE expires_at IS NULL OR expires_at > now()`)
	if err != nil {
		return err
	}
	for kvRows.Next() {
		var kv engine.KVEntry
		var valRaw []byte
		if err := kvRows.Scan(&kv.Namespace, &kv.AccountID, &kv.Key, &valRaw, &kv.ExpiresAt, &kv.Version, &kv.UpdatedAt); err != nil {
			kvRows.Close()
			return err
		}
		kv.Val = valRaw
		store.PutKV(&kv)
	}
	kvRows.Close()
	return nil
}

func runResetPassword(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("用法: xunying reset-password <用户名> [新密码]")
	}
	username := strings.TrimSpace(args[0])
	newPass := ""
	if len(args) >= 2 {
		newPass = args[1]
	} else {
		buf := make([]byte, 9)
		_, _ = rand.Read(buf)
		newPass = "Xy-" + hex.EncodeToString(buf)
	}
	hash, err := auth.HashPassword(newPass)
	if err != nil {
		return err
	}
	cfg := config.LoadFromEnv()
	if err := cfg.Validate(); err != nil {
		return err
	}
	ctx := context.Background()
	pool, err := db.Open(ctx, cfg.PostgresURL, 2)
	if err != nil {
		return err
	}
	defer pool.Close()
	if err := pool.EnsureSchema(ctx); err != nil {
		return err
	}
	tag, err := pool.Exec(ctx, `UPDATE xunying_v2.accounts SET password_hash=$1, updated_at=now() WHERE username=$2`, hash, username)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("未找到账号 %q", username)
	}
	_, _ = pool.Exec(ctx, `DELETE FROM xunying_v2.kv_cache WHERE ns='session' AND val->>'accountId' IN (SELECT id FROM xunying_v2.accounts WHERE username=$1)`, username)
	fmt.Printf("账号 %s 密码已重置，旧会话已全部失效。", username)
	if len(args) < 2 {
		fmt.Printf(" 临时新密码: %s\n", newPass)
	} else {
		fmt.Println()
	}
	return nil
}

func runMigrateCLI(args []string) error {
	sub := "detect"
	if len(args) > 0 {
		sub = args[0]
	}
	cfg := config.LoadFromEnv()
	if err := cfg.Validate(); err != nil {
		return err
	}
	ctx := context.Background()
	pool, err := db.Open(ctx, cfg.PostgresURL, 4)
	if err != nil {
		return err
	}
	defer pool.Close()
	if err := pool.EnsureSchema(ctx); err != nil {
		return err
	}
	switch sub {
	case "detect":
		rep, err := migratev1.Detect(ctx, pool.Pool, cfg.LegacyEnvSnapshot())
		if err != nil {
			return err
		}
		b, _ := json.MarshalIndent(rep, "", "  ")
		fmt.Println(string(b))
	case "run":
		res, err := migratev1.Run(ctx, pool.Pool, migratev1.MigrateOptions{})
		if err != nil {
			return err
		}
		b, _ := json.MarshalIndent(res, "", "  ")
		fmt.Println(string(b))
	case "verify":
		stats, err := pool.SchemaStats(ctx)
		if err != nil {
			return err
		}
		b, _ := json.MarshalIndent(stats, "", "  ")
		fmt.Println(string(b))
	default:
		return fmt.Errorf("未知 migrate 子命令: %s（支持 detect | run | verify）", sub)
	}
	return nil
}

func runBench(_ []string) error {
	const totalWorks = 10000
	store := engine.NewMemStore(engine.MemStoreOptions{})
	now := time.Now()
	for i := 1; i <= totalWorks; i++ {
		mt := "tv"
		if i%3 == 0 {
			mt = "movie"
		} else if i%3 == 2 {
			mt = "anime"
		}
		title := fmt.Sprintf("测试影视作品 %d", i)
		if i%200 == 0 {
			title = fmt.Sprintf("三体 · 黑暗森林 第%d部", i)
		}
		store.UpsertWork(&engine.Work{
			ID:            fmt.Sprintf("w_%d", i),
			AccountID:     "acct_bench",
			DriveID:       "cs_bench_115",
			MediaType:     mt,
			TMDBID:        i,
			Title:         title,
			OriginalTitle: fmt.Sprintf("Test Media Title %d", i),
			Year:          2000 + (i % 26),
			PosterPath:    fmt.Sprintf("/poster_%d.jpg", i),
			Status:        "tracking",
			CreatedAt:     now,
			UpdatedAt:     now.Add(-time.Duration(i) * time.Second),
		})
	}
	for i := 1; i <= 10000; i++ {
		st := "succeeded"
		if i <= 2 {
			st = "running"
		}
		store.UpsertJob(&engine.Job{
			ID:        fmt.Sprintf("run_%d", i),
			AccountID: "acct_bench",
			DriveID:   "cs_bench_115",
			Kind:      "series_initialization",
			Status:    st,
			StartedAt: now.Add(-time.Duration(i) * time.Second),
			UpdatedAt: now,
		})
	}

	measure := func(label string, iters int, fn func()) {
		fn()
		t0 := time.Now()
		for i := 0; i < iters; i++ {
			fn()
		}
		avgUs := float64(time.Since(t0).Nanoseconds()) / float64(iters) / 1000.0
		fmt.Printf("[V2-BENCH] %-44s avg=%.3f µs (%.4f ms)\n", label, avgUs, avgUs/1000.0)
	}

	measure("海报墙默认分页(10,000部作品,内存)", 200, func() {
		_ = store.ListWorksWall(engine.WallQuery{AccountID: "acct_bench", DriveID: "cs_bench_115", Page: 1, PageSize: 48, SortBy: "updated_at", SortDesc: true})
	})
	measure("海报墙中文模糊搜索'三体'(10,000部,位图)", 500, func() {
		_ = store.ListWorksWall(engine.WallQuery{AccountID: "acct_bench", DriveID: "cs_bench_115", Query: "三体", Page: 1, PageSize: 48})
	})
	measure("活跃任务查询(10,000条历史任务,索引直出)", 1000, func() {
		_ = store.ListActiveJobs("acct_bench", "cs_bench_115")
	})
	measure("单遍词法扫描(片名/季集/4K/HDR/PT官组)", 50000, func() {
		_ = engine.ParseMediaName("The.Three.Body.Problem.S01E03.2160p.WEB-DL.DV.HDR.DDP5.1.Atmos-CMCT.chs.mkv")
	})
	fp := engine.NewFingerprintCache(65536, time.Hour)
	h := engine.Fingerprint64("dir_100", "2026-12-26T10:00:00Z", "42")
	fp.Put("dir_100", h, time.Hour)
	measure("目录指纹O(1)哈希短路判定", 100000, func() {
		_ = fp.Seen("dir_100", h)
	})

	if dsn := strings.TrimSpace(os.Getenv("MEDIA_TRACK_POSTGRES_URL")); dsn != "" {
		ctx := context.Background()
		pool, err := db.Open(ctx, dsn, 4)
		if err == nil {
			defer pool.Close()
			if err := pool.EnsureSchema(ctx); err == nil {
				tx, err := pool.Begin(ctx)
				if err == nil {
					_, _ = tx.Exec(ctx, `DELETE FROM xunying_v2.files WHERE account_id='acct_bench_copy'`)
					rows := make([][]any, 10000)
					for i := 0; i < 10000; i++ {
						rows[i] = []any{
							fmt.Sprintf("bf_%d", i), "acct_bench_copy", "cs_bench_115", fmt.Sprintf("fid_%d", i),
							fmt.Sprintf("d_%d", i%200), fmt.Sprintf("/TV/Show/f_%d.mkv", i), fmt.Sprintf("Show.S01E01.2160p_%d.mkv", i),
							false, int64(4294967296), now, []string{"S01E01"},
						}
					}
					t0 := time.Now()
					_, copyErr := db.TxCopyRows(ctx, tx, pgx.Identifier{"xunying_v2", "files"},
						[]string{"id", "account_id", "drive_id", "file_id", "parent_id", "path", "name", "is_dir", "size_bytes", "modified_at", "episode_codes"},
						rows,
					)
					if copyErr == nil {
						_ = tx.Commit(ctx)
						fmt.Printf("[V2-BENCH] PostgreSQL 二进制 COPY 写入10,000条文件 = %.2f ms\n", float64(time.Since(t0).Microseconds())/1000.0)
						_, _ = pool.Exec(ctx, `DELETE FROM xunying_v2.files WHERE account_id='acct_bench_copy'`)
					} else {
						fmt.Printf("[V2-BENCH] PostgreSQL COPY 失败: %v\n", copyErr)
						_ = tx.Rollback(ctx)
					}
				}
			}
		}
	}
	return nil
}

func registerCoreMeta(hub *registry.Hub) {
	navs := []registry.NavItem{
		{ID: "search", Label: "搜索", Path: "/", Icon: "search", Group: "main", Order: 10},
		{ID: "library", Label: "媒体库", Path: "/?tab=library", Icon: "library", Group: "main", Order: 20},
		{ID: "activity", Label: "活动", Path: "/activity", Icon: "activity", Group: "main", Order: 30},
		{ID: "notifications", Label: "通知", Path: "/notifications", Icon: "bell", Group: "main", Order: 40},
		{ID: "assistant", Label: "助手", Path: "/assistant", Icon: "sparkles", Group: "main", Order: 50},
		{ID: "library_manage", Label: "库管理", Path: "/library/manage", Icon: "folder-cog", Group: "tools", Order: 60},
		{ID: "library_tools", Label: "片库工具", Path: "/library/tools", Icon: "wrench", Group: "tools", Order: 70},
		{ID: "settings", Label: "设置", Path: "/settings", Icon: "settings", Group: "system", Order: 80},
		{ID: "system", Label: "系统信息", Path: "/system", Icon: "cpu", Group: "system", Order: 90},
	}
	for _, n := range navs {
		hub.RegisterNav(n)
	}
}
