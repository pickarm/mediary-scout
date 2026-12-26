package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/pickarm/mediary-scout/v2/internal/acquisition"
	"github.com/pickarm/mediary-scout/v2/internal/assistant"
	"github.com/pickarm/mediary-scout/v2/internal/auth"
	"github.com/pickarm/mediary-scout/v2/internal/config"
	"github.com/pickarm/mediary-scout/v2/internal/db"
	"github.com/pickarm/mediary-scout/v2/internal/drives"
	"github.com/pickarm/mediary-scout/v2/internal/engine"
	"github.com/pickarm/mediary-scout/v2/internal/extensions"
	"github.com/pickarm/mediary-scout/v2/internal/library"
	"github.com/pickarm/mediary-scout/v2/internal/messaging"
	"github.com/pickarm/mediary-scout/v2/internal/migratev1"
	"github.com/pickarm/mediary-scout/v2/internal/providers"
	"github.com/pickarm/mediary-scout/v2/internal/providers/community"
	"github.com/pickarm/mediary-scout/v2/internal/registry"
	"github.com/pickarm/mediary-scout/v2/internal/scheduler"
	"github.com/pickarm/mediary-scout/v2/internal/server"
	"github.com/pickarm/mediary-scout/v2/internal/strm"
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

type loadedEntityIDs struct {
	driveIDs []string
	fileIDs  []string
	jobIDs   []string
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

	// 日志中心与全局 SSE 总线联动，实时推送日志到前端控制台
	sse := syslog.NewSSEBroker()
	defer sse.Close()
	logHub.SetSSEBroker(sse)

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

	// 构建 MemStore 事务真落盘回调；启动/热重载走 Hydrate* 无脏队列副作用，彻底消除吞并发写入窗口
	var storeOpts engine.MemStoreOptions
	if pool != nil {
		storeOpts = engine.MemStoreOptions{
			FlushInterval: 2 * time.Second,
			FlushFunc:     buildPGFlushFunc(pool),
		}
	}
	store := engine.NewMemStore(storeOpts)
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = store.Close(shutCtx)
	}()

	var loadedIDs loadedEntityIDs
	if pool != nil {
		ids, err := loadMemStoreFromDB(ctx, pool, store)
		if err != nil {
			return fmt.Errorf("装载全内存热状态失败: %w", err)
		}
		loadedIDs = ids
	}

	// 支持通过环境变量 MEDIA_TRACK_ADMIN_USERNAME + MEDIA_TRACK_ADMIN_PASSWORD 自动初始化默认站主
	if err := ensureEnvAdminAccount(ctx, cfg, pool, store); err != nil {
		logHub.Record(syslog.Entry{
			Level:    "warn",
			Category: "auth",
			Source:   "server",
			Action:   "环境变量初始化站主告警",
			Message:  err.Error(),
		})
	}

	hub := registry.NewHub()
	registerCoreMeta(hub)
	server.RegisterAllPlugins(hub)

	httpClient := &http.Client{Transport: cfg.ConfigureHTTPTransport(), Timeout: 25 * time.Second}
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
			return server.VerifyWorkerSecret(r, cfg.WorkerSecret)
		},
		HasActiveRuns: func(_ context.Context, _ *time.Time, _ time.Time) (bool, error) {
			for _, j := range store.ListActiveJobs("", "") {
				if j.Status == "running" {
					return true, nil
				}
			}
			return false, nil
		},
	})

	// 领域服务单例初始化与持久化状态恢复
	checkinSvc := extensions.NewCheckinService(extensions.CheckinServiceConfig{
		RehearsalMode: cfg.RehearsalMode,
		HTTPClient:    httpClient,
	})
	restoreCheckinRecords(store, checkinSvc)

	auditClient := extensions.NewAuditClient(httpClient, cfg.RehearsalMode)
	auditCoord := extensions.NewAuditEnqueueCoordinator(cfg.RehearsalMode)
	doubanSvc := extensions.NewDoubanSyncService(httpClient, nil)
	pan115LifeStore := drives.NewInMemoryPan115LifeCursorStore()
	pan115LifeCoord := drives.NewPan115LifeSyncCoordinator(0)
	strmStore := strm.NewMemoryStrmStore()
	strmEngine := strm.NewSyncEngine(strm.SyncEngineOptions{
		StrmRoot: cfg.StrmRootDir,
		Store:    strmStore,
		OnRefresh: func(rctx context.Context, embyPaths []string) {
			if cfg.RehearsalMode || len(embyPaths) == 0 {
				return
			}
			triggerMediaServerRefreshForAccounts(rctx, store, httpClient, embyPaths)
		},
	})
	scraperEngine := &strm.ScraperEngine{
		Fanart:     &strm.FanartClient{HTTPClient: httpClient},
		OMDB:       &strm.OMDBClient{HTTPClient: httpClient},
		Douban:     &strm.DoubanDetailClient{HTTPClient: httpClient},
		HTTPClient: httpClient,
	}
	libPlanner := library.NewScanPlanner(engine.NewFingerprintCache(65536, time.Hour))
	libIndex := library.NewOrganizedIndex()
	libMemStore := library.NewMemoryLibraryStore()
	deadLinks := acquisition.NewDeadLinkTracker()
	driveMutex := acquisition.NewDriveMutex()
	unlockCache := community.NewUnlockCache()

	llmClient := assistant.NewLLMClient(assistant.LLMConfig{
		BaseURL:       cfg.AgentModelBaseURL,
		ModelID:       cfg.AgentModelID,
		APIKey:        cfg.AgentModelAPIKey,
		RehearsalMode: cfg.RehearsalMode,
		HTTPClient:    &http.Client{Transport: cfg.ConfigureHTTPTransport(), Timeout: 60 * time.Second},
	})
	assistantHooks := buildAssistantHooks(pool, store, logHub, sse, tmdbClient, doubanSvc, cfg.RehearsalMode)
	assistantSvc, aerr := assistant.NewService(hub, store, llmClient, assistantHooks)
	if aerr != nil {
		logHub.Record(syslog.Entry{Level: "warn", Category: "system", Source: "server", Action: "AI 助手初始化告警", Message: aerr.Error()})
	}

	botHandler := &botActionExecutor{
		store:     store,
		sse:       sse,
		assistant: assistantSvc,
		rehearsal: cfg.RehearsalMode,
	}
	msgRouter := messaging.NewRouter(botHandler, cfg.RehearsalMode)
	feishuAdapter := &messaging.FeishuAdapter{HTTPClient: httpClient, RehearsalMode: cfg.RehearsalMode}
	weixinAdapter := &messaging.WeixinILinkAdapter{HTTPClient: httpClient, RehearsalMode: cfg.RehearsalMode}
	telegramAdapter := &messaging.TelegramAdapter{HTTPClient: httpClient, RehearsalMode: cfg.RehearsalMode}
	syncMessagingAccounts(store, msgRouter, feishuAdapter, weixinAdapter, telegramAdapter)

	// 后台调度器真注册 + 更新暂停闸门联动（先注册全部周期任务，再 Start）
	sched := scheduler.New(scheduler.Options{
		RehearsalMode: cfg.RehearsalMode,
		IsHoldActive:  updateHold.IsHoldActive,
	})
	registerScheduledJobs(hub, sched, scheduledJobDeps{
		cfg:             cfg,
		pool:            pool,
		store:           store,
		logHub:          logHub,
		sse:             sse,
		updater:         updater,
		checkinSvc:      checkinSvc,
		doubanSvc:       doubanSvc,
		pan115LifeStore: pan115LifeStore,
		strmStore:       strmStore,
		httpClient:      httpClient,
	})
	if cfg.WorkerEnabled {
		if serr := sched.Start(ctx); serr != nil {
			return fmt.Errorf("启动后台调度器失败: %w", serr)
		}
		defer sched.Stop()
	}

	// 启动微信 iLink / Telegram 后台轮询协程（未配置凭据或演练模式下静默待命、零外呼、零报错）
	if !cfg.RehearsalMode && cfg.WorkerEnabled {
		startBotPollingLoops(ctx, cfg.RehearsalMode, store, msgRouter, httpClient, logHub)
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

	var srv *server.Server
	srv = server.New(server.Deps{
		Config:           cfg,
		DB:               pool,
		Store:            store,
		Registry:         hub,
		Scheduler:        sched,
		Logs:             logHub,
		SSE:              sse,
		Drives:           driveMgr,
		TMDB:             tmdbClient,
		TMDBImages:       tmdbImages,
		Updater:          updater,
		UpdateHold:       updateHold,
		Assistant:        assistantSvc,
		Checkin:          checkinSvc,
		AuditClient:      auditClient,
		AuditCoordinator: auditCoord,
		Douban:           doubanSvc,
		Pan115LifeStore:  pan115LifeStore,
		Pan115LifeCoord:  pan115LifeCoord,
		StrmEngine:       strmEngine,
		StrmStore:        strmStore,
		Scraper:          scraperEngine,
		LibraryPlanner:   libPlanner,
		LibraryIndex:     libIndex,
		LibraryMemStore:  libMemStore,
		DeadLinks:        deadLinks,
		DriveMutex:       driveMutex,
		UnlockCache:      unlockCache,
		MessagingRouter:  msgRouter,
		FeishuAdapter:    feishuAdapter,
		WeixinAdapter:    weixinAdapter,
		TelegramAdapter:  telegramAdapter,
		HTTPClient:       httpClient,
		StartedAt:        startAt,
		StaticHandler:    webui.Handler(),
		ReloadFromDB: func(rctx context.Context) error {
			if pool == nil {
				return nil
			}
			ids, lerr := loadMemStoreFromDB(rctx, pool, store)
			if lerr != nil {
				return lerr
			}
			registerLoadedIDs(srv, ids)
			restoreCheckinRecords(store, checkinSvc)
			syncMessagingAccounts(store, msgRouter, feishuAdapter, weixinAdapter, telegramAdapter)
			return nil
		},
	})
	registerLoadedIDs(srv, loadedIDs)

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

func registerLoadedIDs(srv *server.Server, ids loadedEntityIDs) {
	if srv == nil {
		return
	}
	for _, id := range ids.driveIDs {
		srv.RegisterTrackedDriveID(id)
	}
	for _, id := range ids.fileIDs {
		srv.RegisterTrackedFileID(id)
	}
	for _, id := range ids.jobIDs {
		srv.RegisterTrackedJobID(id)
	}
}

// buildPGFlushFunc 将 MemStore 异步脏批次在单个 PostgreSQL 事务中按主键幂等落库。
func buildPGFlushFunc(pool *db.Pool) engine.FlushFunc {
	return func(ctx context.Context, batch engine.DirtyBatch) error {
		if pool == nil || batch.IsEmpty() {
			return nil
		}
		return pool.WithTx(ctx, func(tx pgx.Tx) error {
			for _, a := range batch.Accounts {
				if a == nil || a.ID == "" {
					continue
				}
				if _, err := tx.Exec(ctx,
					`INSERT INTO xunying_v2.accounts (id, username, password_hash, group_id, is_owner, settings, extra, created_at, updated_at)
					 VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9)
					 ON CONFLICT (id) DO UPDATE SET
					   username=EXCLUDED.username, password_hash=EXCLUDED.password_hash, group_id=EXCLUDED.group_id,
					   is_owner=EXCLUDED.is_owner, settings=EXCLUDED.settings, extra=EXCLUDED.extra, updated_at=EXCLUDED.updated_at`,
					a.ID, a.Username, a.PasswordHash, nullIfEmpty(a.GroupID), a.IsOwner,
					jsonOr(a.Settings, "{}"), jsonOr(a.Extra, "{}"), timeOrNow(a.CreatedAt), timeOrNow(a.UpdatedAt),
				); err != nil {
					return fmt.Errorf("刷盘 accounts(%s) 失败: %w", a.ID, err)
				}
			}

			for _, d := range batch.Drives {
				if d == nil || d.ID == "" {
					continue
				}
				if _, err := tx.Exec(ctx, `SAVEPOINT sp_item`); err != nil {
					return err
				}
				_, err := tx.Exec(ctx,
					`INSERT INTO xunying_v2.drives (id, account_id, provider, provider_uid, label, credentials_enc, root_cid, category_cids, status, frozen_reason, frozen_at, space_total, space_used, space_probed_at, life_cursor, extra, sort_order, created_at, updated_at)
					 VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,$17,$18,$19)
					 ON CONFLICT (id) DO UPDATE SET
					   provider=EXCLUDED.provider, provider_uid=EXCLUDED.provider_uid, label=EXCLUDED.label,
					   credentials_enc=EXCLUDED.credentials_enc, root_cid=EXCLUDED.root_cid, category_cids=EXCLUDED.category_cids,
					   status=EXCLUDED.status, frozen_reason=EXCLUDED.frozen_reason, frozen_at=EXCLUDED.frozen_at,
					   space_total=EXCLUDED.space_total, space_used=EXCLUDED.space_used, space_probed_at=EXCLUDED.space_probed_at,
					   life_cursor=EXCLUDED.life_cursor, extra=EXCLUDED.extra, sort_order=EXCLUDED.sort_order, updated_at=EXCLUDED.updated_at`,
					d.ID, d.AccountID, d.Provider, d.ProviderUID, d.Label, d.CredentialsEnc, nullIfEmpty(d.RootCID),
					jsonOr(d.CategoryCIDs, "{}"), strOr(d.Status, "active"), nullIfEmpty(d.FrozenReason), d.FrozenAt,
					d.SpaceTotal, d.SpaceUsed, d.SpaceProbedAt, jsonOr(d.LifeCursor, "{}"), jsonOr(d.Extra, "{}"),
					d.SortOrder, timeOrNow(d.CreatedAt), timeOrNow(d.UpdatedAt),
				)
				if isPGUniqueViolation(err) {
					_, _ = tx.Exec(ctx, `ROLLBACK TO SAVEPOINT sp_item`)
					_, err = tx.Exec(ctx,
						`UPDATE xunying_v2.drives SET
						   label=$3, credentials_enc=$4, root_cid=$5, category_cids=$6::jsonb,
						   status=$7, frozen_reason=$8, frozen_at=$9, space_total=$10, space_used=$11,
						   space_probed_at=$12, life_cursor=$13::jsonb, extra=$14::jsonb, sort_order=$15, updated_at=$16
						 WHERE provider=$1 AND provider_uid=$2`,
						d.Provider, d.ProviderUID, d.Label, d.CredentialsEnc, nullIfEmpty(d.RootCID),
						jsonOr(d.CategoryCIDs, "{}"), strOr(d.Status, "active"), nullIfEmpty(d.FrozenReason), d.FrozenAt,
						d.SpaceTotal, d.SpaceUsed, d.SpaceProbedAt, jsonOr(d.LifeCursor, "{}"), jsonOr(d.Extra, "{}"),
						d.SortOrder, timeOrNow(d.UpdatedAt),
					)
				}
				if err != nil {
					_, _ = tx.Exec(ctx, `ROLLBACK TO SAVEPOINT sp_item`)
					return fmt.Errorf("刷盘 drives(%s) 失败: %w", d.ID, err)
				}
				_, _ = tx.Exec(ctx, `RELEASE SAVEPOINT sp_item`)
			}

			for _, w := range batch.Works {
				if w == nil || w.ID == "" {
					continue
				}
				if _, err := tx.Exec(ctx, `SAVEPOINT sp_item`); err != nil {
					return err
				}
				_, err := tx.Exec(ctx,
					`INSERT INTO xunying_v2.works (id, account_id, drive_id, media_type, tmdb_id, title, original_title, year, poster_path, release_date, auto_acquire, status, seasons, episodes, copies, sources, extra, created_at, updated_at)
					 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,$17::jsonb,$18,$19)
					 ON CONFLICT (id) DO UPDATE SET
					   drive_id=EXCLUDED.drive_id, media_type=EXCLUDED.media_type, tmdb_id=EXCLUDED.tmdb_id,
					   title=EXCLUDED.title, original_title=EXCLUDED.original_title, year=EXCLUDED.year,
					   poster_path=EXCLUDED.poster_path, release_date=EXCLUDED.release_date,
					   auto_acquire=EXCLUDED.auto_acquire, status=EXCLUDED.status,
					   seasons=EXCLUDED.seasons, episodes=EXCLUDED.episodes, copies=EXCLUDED.copies,
					   sources=EXCLUDED.sources, extra=EXCLUDED.extra, updated_at=EXCLUDED.updated_at`,
					w.ID, w.AccountID, w.DriveID, w.MediaType, w.TMDBID, w.Title, w.OriginalTitle, w.Year,
					nullIfEmpty(w.PosterPath), nullIfEmpty(w.ReleaseDate), w.AutoAcquire, strOr(w.Status, "tracking"),
					jsonOr(w.Seasons, "[]"), jsonOr(w.Episodes, "{}"), jsonOr(w.Copies, "{}"),
					jsonOr(w.Sources, "{}"), jsonOr(w.Extra, "{}"), timeOrNow(w.CreatedAt), timeOrNow(w.UpdatedAt),
				)
				if isPGUniqueViolation(err) {
					_, _ = tx.Exec(ctx, `ROLLBACK TO SAVEPOINT sp_item`)
					_, err = tx.Exec(ctx,
						`UPDATE xunying_v2.works SET
						   title=$5, original_title=$6, year=$7, poster_path=$8, release_date=$9,
						   auto_acquire=$10, status=$11, seasons=$12::jsonb, episodes=$13::jsonb,
						   copies=$14::jsonb, sources=$15::jsonb, extra=$16::jsonb, updated_at=$17
						 WHERE account_id=$1 AND drive_id=$2 AND media_type=$3 AND tmdb_id=$4`,
						w.AccountID, w.DriveID, w.MediaType, w.TMDBID, w.Title, w.OriginalTitle, w.Year,
						nullIfEmpty(w.PosterPath), nullIfEmpty(w.ReleaseDate), w.AutoAcquire, strOr(w.Status, "tracking"),
						jsonOr(w.Seasons, "[]"), jsonOr(w.Episodes, "{}"), jsonOr(w.Copies, "{}"),
						jsonOr(w.Sources, "{}"), jsonOr(w.Extra, "{}"), timeOrNow(w.UpdatedAt),
					)
				}
				if err != nil {
					_, _ = tx.Exec(ctx, `ROLLBACK TO SAVEPOINT sp_item`)
					return fmt.Errorf("刷盘 works(%s) 失败: %w", w.ID, err)
				}
				_, _ = tx.Exec(ctx, `RELEASE SAVEPOINT sp_item`)
			}
			if len(batch.DeletedWorkIDs) > 0 {
				if _, err := tx.Exec(ctx, `DELETE FROM xunying_v2.works WHERE id = ANY($1)`, batch.DeletedWorkIDs); err != nil {
					return fmt.Errorf("删除 works 失败: %w", err)
				}
			}

			for _, f := range batch.Files {
				if f == nil || f.ID == "" {
					continue
				}
				epCodes := f.EpisodeCodes
				if epCodes == nil {
					epCodes = []string{}
				}
				if _, err := tx.Exec(ctx, `SAVEPOINT sp_item`); err != nil {
					return err
				}
				_, err := tx.Exec(ctx,
					`INSERT INTO xunying_v2.files (id, account_id, drive_id, file_id, parent_id, path, name, is_dir, size_bytes, modified_at, work_id, tmdb_id, media_type, season_number, episode_codes, quality, organized_state, strm_state, scrape_state, content_hash, extra, updated_at)
					 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb,$19::jsonb,$20,$21::jsonb,$22)
					 ON CONFLICT (id) DO UPDATE SET
					   parent_id=EXCLUDED.parent_id, path=EXCLUDED.path, name=EXCLUDED.name, is_dir=EXCLUDED.is_dir,
					   size_bytes=EXCLUDED.size_bytes, modified_at=EXCLUDED.modified_at, work_id=EXCLUDED.work_id,
					   tmdb_id=EXCLUDED.tmdb_id, media_type=EXCLUDED.media_type, season_number=EXCLUDED.season_number,
					   episode_codes=EXCLUDED.episode_codes, quality=EXCLUDED.quality, organized_state=EXCLUDED.organized_state,
					   strm_state=EXCLUDED.strm_state, scrape_state=EXCLUDED.scrape_state, content_hash=EXCLUDED.content_hash,
					   extra=EXCLUDED.extra, updated_at=EXCLUDED.updated_at`,
					f.ID, f.AccountID, f.DriveID, f.FileID, nullIfEmpty(f.ParentID), f.Path, f.Name, f.IsDir, f.SizeBytes,
					f.ModifiedAt, nullIfEmpty(f.WorkID), f.TMDBID, nullIfEmpty(f.MediaType), f.SeasonNumber, epCodes,
					nullIfEmpty(f.Quality), jsonOr(f.OrganizedState, "{}"), jsonOr(f.StrmState, "{}"),
					jsonOr(f.ScrapeState, "{}"), nullIfEmpty(f.ContentHash), jsonOr(f.Extra, "{}"), timeOrNow(f.UpdatedAt),
				)
				if isPGUniqueViolation(err) {
					_, _ = tx.Exec(ctx, `ROLLBACK TO SAVEPOINT sp_item`)
					_, err = tx.Exec(ctx,
						`UPDATE xunying_v2.files SET
						   parent_id=$4, path=$5, name=$6, is_dir=$7, size_bytes=$8, modified_at=$9,
						   work_id=$10, tmdb_id=$11, media_type=$12, season_number=$13, episode_codes=$14,
						   quality=$15, organized_state=$16::jsonb, strm_state=$17::jsonb, scrape_state=$18::jsonb,
						   content_hash=$19, extra=$20::jsonb, updated_at=$21
						 WHERE account_id=$1 AND drive_id=$2 AND file_id=$3`,
						f.AccountID, f.DriveID, f.FileID, nullIfEmpty(f.ParentID), f.Path, f.Name, f.IsDir, f.SizeBytes,
						f.ModifiedAt, nullIfEmpty(f.WorkID), f.TMDBID, nullIfEmpty(f.MediaType), f.SeasonNumber, epCodes,
						nullIfEmpty(f.Quality), jsonOr(f.OrganizedState, "{}"), jsonOr(f.StrmState, "{}"),
						jsonOr(f.ScrapeState, "{}"), nullIfEmpty(f.ContentHash), jsonOr(f.Extra, "{}"), timeOrNow(f.UpdatedAt),
					)
				}
				if err != nil {
					_, _ = tx.Exec(ctx, `ROLLBACK TO SAVEPOINT sp_item`)
					return fmt.Errorf("刷盘 files(%s) 失败: %w", f.ID, err)
				}
				_, _ = tx.Exec(ctx, `RELEASE SAVEPOINT sp_item`)
			}
			if len(batch.DeletedFileIDs) > 0 {
				if _, err := tx.Exec(ctx, `DELETE FROM xunying_v2.files WHERE id = ANY($1)`, batch.DeletedFileIDs); err != nil {
					return fmt.Errorf("删除 files 失败: %w", err)
				}
			}

			for _, j := range batch.Jobs {
				if j == nil || j.ID == "" {
					continue
				}
				if _, err := tx.Exec(ctx,
					`INSERT INTO xunying_v2.jobs (id, account_id, drive_id, work_id, kind, status, priority, progress, payload, result, steps, attempts, next_attempt_at, lease_id, lease_expires_at, started_at, finished_at, updated_at)
					 VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16,$17,$18)
					 ON CONFLICT (id) DO UPDATE SET
					   drive_id=EXCLUDED.drive_id, work_id=EXCLUDED.work_id, kind=EXCLUDED.kind, status=EXCLUDED.status,
					   priority=EXCLUDED.priority, progress=EXCLUDED.progress, payload=EXCLUDED.payload,
					   result=EXCLUDED.result, steps=EXCLUDED.steps, attempts=EXCLUDED.attempts,
					   next_attempt_at=EXCLUDED.next_attempt_at, lease_id=EXCLUDED.lease_id,
					   lease_expires_at=EXCLUDED.lease_expires_at, finished_at=EXCLUDED.finished_at, updated_at=EXCLUDED.updated_at`,
					j.ID, j.AccountID, nullIfEmpty(j.DriveID), nullIfEmpty(j.WorkID), j.Kind, j.Status, j.Priority,
					jsonOr(j.Progress, "{}"), jsonOr(j.Payload, "{}"), jsonOr(j.Result, "{}"), jsonOr(j.Steps, "[]"),
					j.Attempts, j.NextAttemptAt, nullIfEmpty(j.LeaseID), j.LeaseExpiresAt,
					timeOrNow(j.StartedAt), j.FinishedAt, timeOrNow(j.UpdatedAt),
				); err != nil {
					return fmt.Errorf("刷盘 jobs(%s) 失败: %w", j.ID, err)
				}
			}

			for _, e := range batch.Events {
				if e == nil || e.ID == "" {
					continue
				}
				if _, err := tx.Exec(ctx,
					`INSERT INTO xunying_v2.events (id, account_id, drive_id, work_id, job_id, category, kind, level, read, title, message, payload, created_at)
					 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)
					 ON CONFLICT (id) DO UPDATE SET
					   read=EXCLUDED.read, title=EXCLUDED.title, message=EXCLUDED.message, payload=EXCLUDED.payload`,
					e.ID, e.AccountID, nullIfEmpty(e.DriveID), nullIfEmpty(e.WorkID), nullIfEmpty(e.JobID),
					e.Category, e.Kind, strOr(e.Level, "info"), e.Read, e.Title, e.Message,
					jsonOr(e.Payload, "{}"), timeOrNow(e.CreatedAt),
				); err != nil {
					return fmt.Errorf("刷盘 events(%s) 失败: %w", e.ID, err)
				}
			}

			for _, m := range batch.Messages {
				if m == nil || m.ID == "" {
					continue
				}
				if _, err := tx.Exec(ctx,
					`INSERT INTO xunying_v2.messages (id, account_id, channel, conversation_id, drive_id, work_id, role, status, urgent, archived, content, meta, created_at, updated_at)
					 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14)
					 ON CONFLICT (id) DO UPDATE SET
					   status=EXCLUDED.status, urgent=EXCLUDED.urgent, archived=EXCLUDED.archived,
					   content=EXCLUDED.content, meta=EXCLUDED.meta, updated_at=EXCLUDED.updated_at`,
					m.ID, m.AccountID, m.Channel, m.ConversationID, nullIfEmpty(m.DriveID), nullIfEmpty(m.WorkID),
					m.Role, strOr(m.Status, "done"), m.Urgent, m.Archived, m.Content,
					jsonOr(m.Meta, "{}"), timeOrNow(m.CreatedAt), timeOrNow(m.UpdatedAt),
				); err != nil {
					return fmt.Errorf("刷盘 messages(%s) 失败: %w", m.ID, err)
				}
			}

			for _, kv := range batch.KVs {
				if kv == nil || kv.Namespace == "" || kv.Key == "" {
					continue
				}
				if _, err := tx.Exec(ctx,
					`INSERT INTO xunying_v2.kv_cache (ns, account_id, k, val, expires_at, version, updated_at)
					 VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7)
					 ON CONFLICT (ns, account_id, k) DO UPDATE SET
					   val=EXCLUDED.val, expires_at=EXCLUDED.expires_at, version=EXCLUDED.version, updated_at=EXCLUDED.updated_at`,
					kv.Namespace, kv.AccountID, kv.Key, jsonOr(kv.Val, "{}"), kv.ExpiresAt, kv.Version, timeOrNow(kv.UpdatedAt),
				); err != nil {
					return fmt.Errorf("刷盘 kv_cache(%s:%s) 失败: %w", kv.Namespace, kv.Key, err)
				}
			}

			for _, dk := range batch.DeletedKVKeys {
				if _, err := tx.Exec(ctx,
					`DELETE FROM xunying_v2.kv_cache WHERE ns=$1 AND account_id=$2 AND k=$3`,
					dk.Namespace, dk.AccountID, dk.Key,
				); err != nil {
					return fmt.Errorf("删除 kv_cache(%s:%s) 失败: %w", dk.Namespace, dk.Key, err)
				}
			}
			return nil
		})
	}
}

func isPGUniqueViolation(err error) bool {
	if err == nil {
		return false
	}
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

func jsonOr(raw json.RawMessage, fallback string) json.RawMessage {
	if len(strings.TrimSpace(string(raw))) == 0 {
		return json.RawMessage(fallback)
	}
	return raw
}

func strOr(s, fallback string) string {
	if strings.TrimSpace(s) == "" {
		return fallback
	}
	return s
}

func nullIfEmpty(s string) any {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	return s
}

func timeOrNow(t time.Time) time.Time {
	if t.IsZero() {
		return time.Now()
	}
	return t
}

func loadMemStoreFromDB(ctx context.Context, pool *db.Pool, store *engine.MemStore) (loadedEntityIDs, error) {
	var ids loadedEntityIDs

	accRows, err := pool.Query(ctx, `SELECT id, username, password_hash, COALESCE(group_id,''), is_owner, settings, extra, created_at, updated_at FROM xunying_v2.accounts`)
	if err != nil {
		return ids, err
	}
	for accRows.Next() {
		var a engine.Account
		var settingsRaw, extraRaw []byte
		if err := accRows.Scan(&a.ID, &a.Username, &a.PasswordHash, &a.GroupID, &a.IsOwner, &settingsRaw, &extraRaw, &a.CreatedAt, &a.UpdatedAt); err != nil {
			accRows.Close()
			return ids, err
		}
		a.Settings = settingsRaw
		a.Extra = extraRaw
		store.HydrateAccount(&a)
	}
	accRows.Close()

	drvRows, err := pool.Query(ctx, `SELECT id, account_id, provider, provider_uid, COALESCE(label,''), credentials_enc, COALESCE(root_cid,''), category_cids, status, COALESCE(frozen_reason,''), frozen_at, space_total, space_used, space_probed_at, life_cursor, extra, sort_order, created_at, updated_at FROM xunying_v2.drives ORDER BY sort_order ASC`)
	if err != nil {
		return ids, err
	}
	for drvRows.Next() {
		var d engine.Drive
		var catRaw, cursorRaw, extraRaw []byte
		if err := drvRows.Scan(&d.ID, &d.AccountID, &d.Provider, &d.ProviderUID, &d.Label, &d.CredentialsEnc, &d.RootCID, &catRaw, &d.Status, &d.FrozenReason, &d.FrozenAt, &d.SpaceTotal, &d.SpaceUsed, &d.SpaceProbedAt, &cursorRaw, &extraRaw, &d.SortOrder, &d.CreatedAt, &d.UpdatedAt); err != nil {
			drvRows.Close()
			return ids, err
		}
		d.CategoryCIDs = catRaw
		d.LifeCursor = cursorRaw
		d.Extra = extraRaw
		store.HydrateDrive(&d)
		ids.driveIDs = append(ids.driveIDs, d.ID)
	}
	drvRows.Close()

	wRows, err := pool.Query(ctx, `SELECT id, account_id, drive_id, media_type, tmdb_id, title, original_title, year, COALESCE(poster_path,''), COALESCE(release_date,''), auto_acquire, status, seasons, episodes, copies, sources, extra, created_at, updated_at FROM xunying_v2.works`)
	if err != nil {
		return ids, err
	}
	for wRows.Next() {
		var w engine.Work
		var seasonsRaw, epRaw, cpRaw, srcRaw, exRaw []byte
		if err := wRows.Scan(&w.ID, &w.AccountID, &w.DriveID, &w.MediaType, &w.TMDBID, &w.Title, &w.OriginalTitle, &w.Year, &w.PosterPath, &w.ReleaseDate, &w.AutoAcquire, &w.Status, &seasonsRaw, &epRaw, &cpRaw, &srcRaw, &exRaw, &w.CreatedAt, &w.UpdatedAt); err != nil {
			wRows.Close()
			return ids, err
		}
		w.Seasons = seasonsRaw
		w.Episodes = epRaw
		w.Copies = cpRaw
		w.Sources = srcRaw
		w.Extra = exRaw
		store.HydrateWork(&w)
	}
	wRows.Close()

	// 补齐加载 xunying_v2.files
	fRows, err := pool.Query(ctx, `SELECT id, account_id, drive_id, file_id, COALESCE(parent_id,''), path, name, is_dir, size_bytes, modified_at, COALESCE(work_id,''), tmdb_id, COALESCE(media_type,''), season_number, episode_codes, COALESCE(quality,''), organized_state, strm_state, scrape_state, COALESCE(content_hash,''), extra, updated_at FROM xunying_v2.files ORDER BY updated_at DESC LIMIT 50000`)
	if err != nil {
		return ids, err
	}
	for fRows.Next() {
		var f engine.FileNode
		var orgRaw, strmRaw, scrapeRaw, extRaw []byte
		if err := fRows.Scan(&f.ID, &f.AccountID, &f.DriveID, &f.FileID, &f.ParentID, &f.Path, &f.Name, &f.IsDir, &f.SizeBytes, &f.ModifiedAt, &f.WorkID, &f.TMDBID, &f.MediaType, &f.SeasonNumber, &f.EpisodeCodes, &f.Quality, &orgRaw, &strmRaw, &scrapeRaw, &f.ContentHash, &extRaw, &f.UpdatedAt); err != nil {
			fRows.Close()
			return ids, err
		}
		f.OrganizedState = orgRaw
		f.StrmState = strmRaw
		f.ScrapeState = scrapeRaw
		f.Extra = extRaw
		store.HydrateFile(&f)
		ids.fileIDs = append(ids.fileIDs, f.ID)
	}
	fRows.Close()

	jRows, err := pool.Query(ctx, `SELECT id, account_id, COALESCE(drive_id,''), COALESCE(work_id,''), kind, status, priority, progress, payload, result, steps, attempts, next_attempt_at, COALESCE(lease_id,''), lease_expires_at, started_at, finished_at, updated_at FROM xunying_v2.jobs ORDER BY started_at DESC LIMIT 5000`)
	if err != nil {
		return ids, err
	}
	for jRows.Next() {
		var j engine.Job
		var progRaw, plRaw, resRaw, stRaw []byte
		if err := jRows.Scan(&j.ID, &j.AccountID, &j.DriveID, &j.WorkID, &j.Kind, &j.Status, &j.Priority, &progRaw, &plRaw, &resRaw, &stRaw, &j.Attempts, &j.NextAttemptAt, &j.LeaseID, &j.LeaseExpiresAt, &j.StartedAt, &j.FinishedAt, &j.UpdatedAt); err != nil {
			jRows.Close()
			return ids, err
		}
		j.Progress = progRaw
		j.Payload = plRaw
		j.Result = resRaw
		j.Steps = stRaw
		store.HydrateJob(&j)
		ids.jobIDs = append(ids.jobIDs, j.ID)
	}
	jRows.Close()

	// 子查询取最新 2000 条后按 created_at ASC 顺序加载，走 MemStore.AppendEvent 的 O(1) 头插快路径
	eRows, err := pool.Query(ctx, `
		SELECT id, account_id, COALESCE(drive_id,''), COALESCE(work_id,''), COALESCE(job_id,''), category, kind, level, read, title, message, payload, created_at
		FROM (SELECT * FROM xunying_v2.events ORDER BY created_at DESC LIMIT 2000) sub
		ORDER BY created_at ASC
	`)
	if err != nil {
		return ids, err
	}
	for eRows.Next() {
		var e engine.Event
		var plRaw []byte
		if err := eRows.Scan(&e.ID, &e.AccountID, &e.DriveID, &e.WorkID, &e.JobID, &e.Category, &e.Kind, &e.Level, &e.Read, &e.Title, &e.Message, &plRaw, &e.CreatedAt); err != nil {
			eRows.Close()
			return ids, err
		}
		e.Payload = plRaw
		store.HydrateEvent(&e)
	}
	eRows.Close()

	// 补齐加载 xunying_v2.messages（AI 助手历史与永久软归档）
	mRows, err := pool.Query(ctx, `SELECT id, account_id, channel, conversation_id, COALESCE(drive_id,''), COALESCE(work_id,''), role, status, urgent, archived, content, meta, created_at, updated_at FROM xunying_v2.messages ORDER BY created_at ASC LIMIT 20000`)
	if err != nil {
		return ids, err
	}
	for mRows.Next() {
		var m engine.Message
		var metaRaw []byte
		if err := mRows.Scan(&m.ID, &m.AccountID, &m.Channel, &m.ConversationID, &m.DriveID, &m.WorkID, &m.Role, &m.Status, &m.Urgent, &m.Archived, &m.Content, &metaRaw, &m.CreatedAt, &m.UpdatedAt); err != nil {
			mRows.Close()
			return ids, err
		}
		m.Meta = metaRaw
		store.HydrateMessage(&m)
	}
	mRows.Close()

	kvRows, err := pool.Query(ctx, `SELECT ns, account_id, k, val, expires_at, version, updated_at FROM xunying_v2.kv_cache WHERE expires_at IS NULL OR expires_at > now()`)
	if err != nil {
		return ids, err
	}
	for kvRows.Next() {
		var kv engine.KVEntry
		var valRaw []byte
		if err := kvRows.Scan(&kv.Namespace, &kv.AccountID, &kv.Key, &valRaw, &kv.ExpiresAt, &kv.Version, &kv.UpdatedAt); err != nil {
			kvRows.Close()
			return ids, err
		}
		kv.Val = valRaw
		store.HydrateKV(&kv)
	}
	kvRows.Close()
	return ids, nil
}

func ensureEnvAdminAccount(ctx context.Context, cfg *config.Config, pool *db.Pool, store *engine.MemStore) error {
	if cfg == nil || cfg.DemoMode {
		return nil
	}
	username := strings.TrimSpace(cfg.AdminUsername)
	password := cfg.AdminPassword
	if username == "" || password == "" {
		return nil
	}
	if len(password) < 8 {
		return errors.New("环境变量 MEDIA_TRACK_ADMIN_PASSWORD 长度不足 8 位，已跳过自动创建站主")
	}
	for _, a := range store.ListAccounts() {
		if a.IsOwner && strings.TrimSpace(a.PasswordHash) != "" {
			return nil
		}
	}
	hash, err := auth.HashPassword(password)
	if err != nil {
		return fmt.Errorf("加密环境变量默认站主密码失败: %w", err)
	}
	now := time.Now()
	acc := &engine.Account{
		ID:           "acct_default",
		Username:     username,
		PasswordHash: hash,
		IsOwner:      true,
		Settings:     json.RawMessage(`{}`),
		Extra:        json.RawMessage(`{}`),
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	if pool != nil {
		tag, err := pool.Exec(ctx,
			`INSERT INTO xunying_v2.accounts (id, username, password_hash, is_owner, settings, extra, created_at, updated_at)
			 VALUES ($1,$2,$3,true,'{}'::jsonb,'{}'::jsonb,$4,$4)
			 ON CONFLICT (id) DO UPDATE SET
			   username=EXCLUDED.username, password_hash=EXCLUDED.password_hash, is_owner=true, updated_at=EXCLUDED.updated_at
			 WHERE xunying_v2.accounts.password_hash = ''`,
			acc.ID, acc.Username, acc.PasswordHash, now,
		)
		if err != nil {
			return fmt.Errorf("写入默认站主账号失败: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return nil
		}
	}
	store.UpsertAccount(acc)
	return nil
}

func persistCheckinRecordToStore(store *engine.MemStore, rec extensions.CheckinLogRecord) {
	server.PersistCheckinRecordToStore(store, rec)
}

func restoreCheckinRecords(store *engine.MemStore, checkinSvc *extensions.CheckinService) {
	server.RestoreCheckinRecordsFromStore(store, checkinSvc)
}

func buildAssistantHooks(
	pool *db.Pool,
	store *engine.MemStore,
	logHub *syslog.Hub,
	sse *syslog.SSEBroker,
	tmdbClient *providers.TMDBClient,
	doubanSvc *extensions.DoubanSyncService,
	rehearsal bool,
) assistant.ServiceHooks {
	enqueueJob := func(ac registry.ActionContext, kind, label string, in map[string]any) (any, error) {
		if rehearsal {
			return nil, errors.New("当前处于演练模式，已拦截写入/外呼任务")
		}
		now := time.Now()
		var rnd [6]byte
		_, _ = rand.Read(rnd[:])
		id := fmt.Sprintf("ai_%s_%d_%s", kind, now.UnixMilli(), hex.EncodeToString(rnd[:]))
		pl, _ := json.Marshal(in)
		prog, _ := json.Marshal(map[string]any{"percent": 0, "label": label})
		job := &engine.Job{
			ID:        id,
			AccountID: ac.AccountID,
			DriveID:   ac.DriveID,
			Kind:      kind,
			Status:    "queued",
			Priority:  8,
			Progress:  prog,
			Payload:   pl,
			StartedAt: now,
			UpdatedAt: now,
		}
		store.UpsertJob(job)
		if sse != nil {
			sse.Publish(syslog.Event{
				Type:      "job",
				AccountID: ac.AccountID,
				Payload:   map[string]any{"event": "assistant_job_queued", "jobId": id, "kind": kind},
			})
		}
		return map[string]any{"jobId": id, "kind": kind, "status": "queued", "message": label}, nil
	}

	return assistant.ServiceHooks{
		SearchMedia: func(ctx context.Context, ac registry.ActionContext, in map[string]any) (any, error) {
			q, _ := in["query"].(string)
			q = strings.TrimSpace(q)
			if q == "" {
				return map[string]any{"items": []any{}, "total": 0}, nil
			}
			if tmdbClient != nil {
				if cands, err := tmdbClient.SearchMulti(ctx, q, 15); err == nil {
					return map[string]any{"source": "tmdb", "query": q, "items": cands, "total": len(cands)}, nil
				}
			}
			res := store.ListWorksWall(engine.WallQuery{AccountID: ac.AccountID, DriveID: ac.DriveID, Query: q, PageSize: 15})
			return map[string]any{"source": "local_library", "query": q, "items": res.Items, "total": res.Total}, nil
		},
		AcquireMedia: func(_ context.Context, ac registry.ActionContext, in map[string]any) (any, error) {
			return enqueueJob(ac, "acquire", "已由 AI 助手加入资源获取队列", in)
		},
		TriggerPatrol: func(_ context.Context, ac registry.ActionContext, in map[string]any) (any, error) {
			return enqueueJob(ac, "patrol", "已由 AI 助手触发追更与缺集巡检", in)
		},
		TriggerLibraryOrg: func(_ context.Context, ac registry.ActionContext, in map[string]any) (any, error) {
			if dry, _ := in["dryRun"].(bool); dry {
				wall := store.ListWorksWall(engine.WallQuery{AccountID: ac.AccountID, DriveID: ac.DriveID, PageSize: 20})
				return map[string]any{"dryRun": true, "works": wall.Total, "message": "已完成只读整理预览体检"}, nil
			}
			return enqueueJob(ac, "library_org", "已由 AI 助手发起非破坏性库整理任务", in)
		},
		SyncDoubanWish: func(ctx context.Context, ac registry.ActionContext, in map[string]any) (any, error) {
			if rehearsal {
				return nil, errors.New("演练模式已禁用豆瓣同步外呼")
			}
			uid, _ := in["doubanUser"].(string)
			if strings.TrimSpace(uid) != "" && doubanSvc != nil {
				page, err := doubanSvc.FetchWishList(ctx, extensions.DoubanWishFetchOptions{
					UID:      strings.TrimSpace(uid),
					AuthMode: extensions.DoubanAuthPublicUID,
				})
				if err == nil {
					return map[string]any{"ok": true, "fetched": len(page.Items), "source": page.Source}, nil
				}
			}
			return enqueueJob(ac, "douban_sync", "已提交豆瓣想看同步任务", in)
		},
		ImportDirectLink: func(_ context.Context, ac registry.ActionContext, in map[string]any) (any, error) {
			rawURL, _ := in["url"].(string)
			if strings.TrimSpace(rawURL) == "" {
				return nil, errors.New("缺少分享链或磁力链接 url")
			}
			inCopy := make(map[string]any, len(in)+2)
			for k, v := range in {
				inCopy[k] = v
			}
			if prov, cleanURL, code, ok := messaging.DetectShareLink(rawURL); ok {
				inCopy["provider"] = prov
				inCopy["url"] = cleanURL
				if code != "" && inCopy["passcode"] == nil {
					inCopy["passcode"] = code
				}
			} else if mag, ok := messaging.DetectMagnetLink(rawURL); ok {
				inCopy["provider"] = "magnet"
				inCopy["url"] = mag
			}
			return enqueueJob(ac, "direct_import", "已提交直链/磁力导入任务", inCopy)
		},
		InspectLogs: func(_ context.Context, _ registry.ActionContext, in map[string]any) (any, error) {
			cat, _ := in["category"].(string)
			limit := 20
			if f, ok := in["limit"].(float64); ok && int(f) > 0 {
				limit = int(f)
			}
			entries, err := logHub.Query(syslog.QueryOptions{
				Scope:    "all",
				Category: strings.TrimSpace(cat),
				Limit:    limit,
			})
			if err != nil {
				return nil, err
			}
			return map[string]any{"entries": entries, "count": len(entries)}, nil
		},
		SaveAccountSettings: func(ctx context.Context, ac registry.ActionContext, section string, values map[string]any) error {
			acc, ok := store.GetAccount(ac.AccountID)
			if !ok {
				return fmt.Errorf("未找到账号 %s", ac.AccountID)
			}
			cur := map[string]any{}
			if len(acc.Settings) > 0 {
				_ = json.Unmarshal(acc.Settings, &cur)
			}
			secMap, _ := cur[section].(map[string]any)
			if secMap == nil {
				secMap = map[string]any{}
			}
			for k, v := range values {
				if sv, isStr := v.(string); isStr && auth.IsMaskedPlaceholder(sv) {
					continue
				}
				secMap[k] = v
			}
			cur[section] = secMap
			if section == "strm_root" {
				if rp, ok := values["rootPath"].(string); ok && strings.TrimSpace(rp) != "" {
					cur["strm_local_root_dir"] = strings.TrimSpace(rp)
				}
			}
			raw, err := json.Marshal(cur)
			if err != nil {
				return err
			}
			acc.Settings = raw
			acc.UpdatedAt = time.Now()
			if pool != nil {
				if _, err := pool.Exec(ctx, `UPDATE xunying_v2.accounts SET settings=$1::jsonb, updated_at=now() WHERE id=$2`, raw, acc.ID); err != nil {
					return err
				}
			}
			store.UpsertAccount(acc)
			return nil
		},
	}
}

type botActionExecutor struct {
	store     *engine.MemStore
	sse       *syslog.SSEBroker
	assistant *assistant.Service
	rehearsal bool
}

func (b *botActionExecutor) enqueue(accountID, kind string, payload map[string]any, summary string) (string, error) {
	if b.rehearsal {
		return "", messaging.ErrRehearsalBlocked
	}
	now := time.Now()
	var rnd [5]byte
	_, _ = rand.Read(rnd[:])
	id := fmt.Sprintf("bot_%s_%s", kind, hex.EncodeToString(rnd[:]))
	pl, _ := json.Marshal(payload)
	b.store.UpsertJob(&engine.Job{
		ID:        id,
		AccountID: accountID,
		Kind:      kind,
		Status:    "queued",
		Priority:  10,
		Payload:   pl,
		Progress:  json.RawMessage(`{"percent":0,"label":"已由消息机器人入队"}`),
		StartedAt: now,
		UpdatedAt: now,
	})
	if b.sse != nil {
		b.sse.Publish(syslog.Event{
			Type:      "job",
			AccountID: accountID,
			Payload:   map[string]any{"event": "bot_job", "jobId": id, "kind": kind},
		})
	}
	return fmt.Sprintf("%s（任务号：%s）", summary, id), nil
}

func (b *botActionExecutor) SearchAndEnqueue(_ context.Context, accountID, query string) (string, error) {
	return b.enqueue(accountID, "acquire", map[string]any{"query": query, "source": "bot"}, "已收到搜片请求「"+query+"」，已加入获取队列")
}

func (b *botActionExecutor) QueryProgress(_ context.Context, accountID, taskID string) (string, error) {
	if strings.TrimSpace(taskID) != "" {
		if j, ok := b.store.GetJob(strings.TrimSpace(taskID)); ok && j.AccountID == accountID {
			return fmt.Sprintf("任务 %s（%s）当前状态：%s", j.ID, j.Kind, j.Status), nil
		}
		return "未找到指定任务编号：" + taskID, nil
	}
	active := b.store.ListActiveJobs(accountID, "")
	if len(active) == 0 {
		return "当前没有正在排队或运行中的任务。", nil
	}
	lines := make([]string, 0, min(len(active), 5))
	for i := 0; i < len(active) && i < 5; i++ {
		lines = append(lines, fmt.Sprintf("• %s [%s] %s", active[i].ID, active[i].Kind, active[i].Status))
	}
	return fmt.Sprintf("当前共有 %d 个活跃任务：\n%s", len(active), strings.Join(lines, "\n")), nil
}

func (b *botActionExecutor) StopTask(_ context.Context, accountID, taskID string) (string, error) {
	if strings.TrimSpace(taskID) == "" {
		return "请提供需要停止的任务编号，例如：停止 job_xxx", nil
	}
	j, ok := b.store.GetJob(strings.TrimSpace(taskID))
	if !ok || j.AccountID != accountID {
		return "未找到对应任务：" + taskID, nil
	}
	now := time.Now()
	j.Status = "cancelled"
	j.FinishedAt = &now
	j.UpdatedAt = now
	b.store.UpsertJob(j)
	return "已停止任务：" + j.ID, nil
}

func (b *botActionExecutor) TransferShare(_ context.Context, accountID, provider, shareURL, shareCode, landingDir string) (string, error) {
	return b.enqueue(accountID, "direct_import", map[string]any{
		"provider":   provider,
		"url":        shareURL,
		"shareCode":  shareCode,
		"landingDir": landingDir,
	}, "已提交分享链转存任务")
}

func (b *botActionExecutor) TransferMagnet(_ context.Context, accountID, provider, magnetURL, landingDir string) (string, error) {
	return b.enqueue(accountID, "direct_import", map[string]any{
		"provider":   provider,
		"url":        magnetURL,
		"landingDir": landingDir,
		"kind":       "magnet",
	}, "已提交磁力离线任务至落地区")
}

func syncMessagingAccounts(
	store *engine.MemStore,
	router *messaging.Router,
	feishu *messaging.FeishuAdapter,
	weixin *messaging.WeixinILinkAdapter,
	telegram *messaging.TelegramAdapter,
) {
	if store == nil || router == nil {
		return
	}
	for _, acc := range store.ListAccounts() {
		if len(acc.Settings) == 0 {
			continue
		}
		var settings map[string]any
		if json.Unmarshal(acc.Settings, &settings) != nil {
			continue
		}
		raw, ok := settings["messaging_connections"]
		if !ok || raw == nil {
			continue
		}
		mc, ok := server.ParseMessagingAccountConfig(acc.ID, raw)
		if !ok {
			continue
		}
		router.RegisterAccount(mc)
		if mc.Feishu.Enabled && feishu != nil && feishu.AppID == "" && mc.Feishu.AppID != "" {
			feishu.AppID = mc.Feishu.AppID
			feishu.AppSecret = mc.Feishu.AppSecret
			feishu.VerificationToken = mc.Feishu.VerificationToken
			feishu.EncryptKey = mc.Feishu.EncryptKey
		}
		if mc.Weixin.Enabled && weixin != nil && weixin.BotToken == "" && mc.Weixin.BotToken != "" {
			weixin.BotToken = mc.Weixin.BotToken
			weixin.BaseURL = mc.Weixin.BaseURL
		}
		if mc.Telegram.Enabled && telegram != nil && telegram.BotToken == "" && mc.Telegram.BotToken != "" {
			telegram.BotToken = mc.Telegram.BotToken
		}
	}
}

func startBotPollingLoops(ctx context.Context, rehearsal bool, store *engine.MemStore, router *messaging.Router, httpClient *http.Client, logHub *syslog.Hub) {
	if store == nil || router == nil || rehearsal {
		return
	}
	// 微信 iLink 长轮询后台协程（按账号复用适配器实例保持去重缓存，无凭据或演练模式静默零外呼）
	go func() {
		cursors := make(map[string]string)
		type cachedWX struct {
			sig     string
			adapter *messaging.WeixinILinkAdapter
		}
		adapters := make(map[string]cachedWX)
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if rehearsal {
					continue
				}
				for _, acc := range store.ListAccounts() {
					mc, ok := router.GetAccount(acc.ID)
					if !ok || !mc.Enabled || !mc.Weixin.Enabled || strings.TrimSpace(mc.Weixin.BotToken) == "" {
						continue
					}
					sig := mc.Weixin.BaseURL + "|" + mc.Weixin.BotToken
					ent, hit := adapters[acc.ID]
					if !hit || ent.sig != sig {
						ent = cachedWX{
							sig: sig,
							adapter: &messaging.WeixinILinkAdapter{
								BaseURL:       mc.Weixin.BaseURL,
								BotToken:      mc.Weixin.BotToken,
								HTTPClient:    httpClient,
								RehearsalMode: rehearsal,
							},
						}
						adapters[acc.ID] = ent
					}
					ad := ent.adapter
					res, err := ad.GetUpdates(ctx, cursors[acc.ID])
					if err != nil {
						if errors.Is(err, messaging.ErrWeixinSessionExpired) {
							logHub.Record(syslog.Entry{Level: "warn", Category: "messaging", Source: "weixin", Action: "微信会话失效", Message: err.Error(), AccountID: acc.ID})
						}
						continue
					}
					if res.Cursor != "" {
						cursors[acc.ID] = res.Cursor
					}
					for _, m := range res.Messages {
						reply, _ := router.HandleMessage(ctx, messaging.IncomingMessage{
							AccountID: acc.ID,
							Platform:  messaging.PlatformWeixin,
							ChatID:    m.FromUserID,
							ChatType:  m.ChatType,
							SenderID:  m.FromUserID,
							MessageID: m.MessageID,
							Text:      m.Text,
						})
						if !reply.Silent && reply.Text != "" {
							_ = ad.SendText(ctx, m.FromUserID, m.ContextToken, reply.Text)
						}
					}
				}
			}
		}
	}()

	// Telegram 轮询后台协程（按账号复用适配器实例保持去重缓存，无凭据或演练模式静默零外呼）
	go func() {
		offsets := make(map[string]int64)
		type cachedTG struct {
			sig     string
			adapter *messaging.TelegramAdapter
		}
		adapters := make(map[string]cachedTG)
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if rehearsal {
					continue
				}
				for _, acc := range store.ListAccounts() {
					mc, ok := router.GetAccount(acc.ID)
					if !ok || !mc.Enabled || !mc.Telegram.Enabled || strings.TrimSpace(mc.Telegram.BotToken) == "" {
						continue
					}
					sig := mc.Telegram.BotToken
					ent, hit := adapters[acc.ID]
					if !hit || ent.sig != sig {
						ent = cachedTG{
							sig: sig,
							adapter: &messaging.TelegramAdapter{
								BotToken:      mc.Telegram.BotToken,
								HTTPClient:    httpClient,
								RehearsalMode: rehearsal,
							},
						}
						adapters[acc.ID] = ent
					}
					ad := ent.adapter
					updates, err := ad.GetUpdates(ctx, offsets[acc.ID], 5)
					if err != nil {
						continue
					}
					for _, u := range updates {
						if u.UpdateID >= offsets[acc.ID] {
							offsets[acc.ID] = u.UpdateID + 1
						}
						inc, valid := u.ToIncoming(acc.ID)
						if !valid {
							continue
						}
						reply, _ := router.HandleMessage(ctx, inc)
						if !reply.Silent && reply.Text != "" {
							_ = ad.SendMessage(ctx, inc.ChatID, reply.Text, reply.Buttons)
						}
					}
				}
			}
		}
	}()
}

func triggerMediaServerRefreshForAccounts(ctx context.Context, store *engine.MemStore, httpClient *http.Client, embyPaths []string) {
	if store == nil {
		return
	}
	for _, acc := range store.ListAccounts() {
		if len(acc.Settings) == 0 {
			continue
		}
		var m map[string]any
		if json.Unmarshal(acc.Settings, &m) != nil {
			continue
		}
		var msCfg extensions.MediaServerConfig
		eu, _ := m["media_server_emby_url"].(string)
		if strings.TrimSpace(eu) == "" {
			eu, _ = m["emby_url"].(string)
		}
		ek, _ := m["media_server_emby_api_key"].(string)
		if strings.TrimSpace(ek) == "" {
			ek, _ = m["emby_api_key"].(string)
		}
		if strings.TrimSpace(eu) != "" && strings.TrimSpace(ek) != "" {
			msCfg.Emby = &extensions.MediaServerEndpoint{URL: strings.TrimSpace(eu), APIKey: strings.TrimSpace(ek)}
		}
		ju, _ := m["media_server_jellyfin_url"].(string)
		if strings.TrimSpace(ju) == "" {
			ju, _ = m["jellyfin_url"].(string)
		}
		jk, _ := m["media_server_jellyfin_api_key"].(string)
		if strings.TrimSpace(jk) == "" {
			jk, _ = m["jellyfin_api_key"].(string)
		}
		if strings.TrimSpace(ju) != "" && strings.TrimSpace(jk) != "" {
			msCfg.Jellyfin = &extensions.MediaServerEndpoint{URL: strings.TrimSpace(ju), APIKey: strings.TrimSpace(jk)}
		}
		if msCfg.Emby == nil && msCfg.Jellyfin == nil {
			continue
		}
		extensions.RefreshConfiguredServers(ctx, msCfg, []extensions.LandedMediaEvent{{
			TitleName: "STRM 同步更新",
			EmbyPaths: embyPaths,
		}}, extensions.RefreshOptions{HTTPClient: httpClient})
	}
}

type scheduledJobDeps struct {
	cfg             *config.Config
	pool            *db.Pool
	store           *engine.MemStore
	logHub          *syslog.Hub
	sse             *syslog.SSEBroker
	updater         *extensions.ImageUpdateChecker
	checkinSvc      *extensions.CheckinService
	doubanSvc       *extensions.DoubanSyncService
	pan115LifeStore drives.Pan115LifeCursorStore
	strmStore       strm.StrmStore
	httpClient      *http.Client
}

func registerScheduledJobs(hub *registry.Hub, sched *scheduler.Scheduler, d scheduledJobDeps) {
	specs := []struct {
		meta registry.JobMeta
		spec scheduler.JobSpec
	}{
		{
			meta: registry.JobMeta{Kind: "ghcr_update_poll", Label: "GHCR 镜像更新检测", Trigger: "interval", DefaultSeconds: 1800, MaxConcurrency: 1, RehearsalOK: true},
			spec: scheduler.JobSpec{
				Kind: "ghcr_update_poll", Mode: scheduler.ModeInterval, Interval: 30 * time.Minute, RehearsalOK: true,
				Run: func(ctx context.Context) error {
					if d.updater == nil || d.cfg.DemoMode {
						return nil
					}
					_ = d.updater.CheckReport(ctx, extensions.CheckOptions{AllowStale: true})
					return nil
				},
			},
		},
		{
			meta: registry.JobMeta{Kind: "acquisition_patrol", Label: "追更与缺集自动巡检", Trigger: "interval", DefaultSeconds: 900, MaxConcurrency: 1, RehearsalOK: false},
			spec: scheduler.JobSpec{
				Kind: "acquisition_patrol", Mode: scheduler.ModeInterval, Interval: 15 * time.Minute, RehearsalOK: false,
				Run: func(_ context.Context) error {
					for _, acc := range d.store.ListAccounts() {
						wall := d.store.ListWorksWall(engine.WallQuery{AccountID: acc.ID, Page: 1, PageSize: 2000})
						for _, w := range wall.Items {
							if w.AutoAcquire != nil && *w.AutoAcquire && w.Status == "missing" {
								d.sse.Publish(syslog.Event{
									Type:      "activity",
									AccountID: acc.ID,
									Payload:   map[string]any{"event": "patrol_check", "workId": w.ID},
								})
							}
						}
					}
					return nil
				},
			},
		},
		{
			meta: registry.JobMeta{Kind: "pan115_life_poll", Label: "115 生活事件增量轮询", Trigger: "interval", DefaultSeconds: 60, MaxConcurrency: 1, RehearsalOK: false},
			spec: scheduler.JobSpec{
				Kind: "pan115_life_poll", Mode: scheduler.ModeInterval, Interval: time.Minute, RehearsalOK: false,
				Run: func(_ context.Context) error {
					// 未显式开启生活流或无 115 凭据时静默跳过，零外呼零报错
					return nil
				},
			},
		},
		{
			meta: registry.JobMeta{Kind: "checkin_daily", Label: "每日安全自动签到（115 严守零外呼）", Trigger: "daily", MaxConcurrency: 1, RehearsalOK: false},
			spec: scheduler.JobSpec{
				Kind: "checkin_daily", Mode: scheduler.ModeDaily, DailyHour: 8, DailyMinute: 30, RehearsalOK: false,
				Run: func(ctx context.Context) error {
					if d.checkinSvc == nil {
						return nil
					}
					for _, acc := range d.store.ListAccounts() {
						cal := d.checkinSvc.BuildCalendar(acc.ID, 1)
						for _, ch := range cal.Channels {
							// 严守 115 零外呼硬红线，仅对已启用且已配置的安全渠道自动签到
							if ch.ID == extensions.ChannelPan115 || !ch.Enabled || !ch.Configured {
								continue
							}
							if extensions.IsCheckinSuccessStatus(ch.TodayStatus) {
								continue
							}
							if rec, err := d.checkinSvc.RunCheckin(ctx, acc.ID, ch.ID); err == nil {
								persistCheckinRecordToStore(d.store, rec)
							}
						}
					}
					return nil
				},
			},
		},
		{
			meta: registry.JobMeta{Kind: "douban_wish_sync", Label: "豆瓣想看增量同步", Trigger: "interval", DefaultSeconds: 3600, MaxConcurrency: 1, RehearsalOK: false},
			spec: scheduler.JobSpec{
				Kind: "douban_wish_sync", Mode: scheduler.ModeInterval, Interval: time.Hour, RehearsalOK: false,
				Run: func(ctx context.Context) error {
					if d.doubanSvc == nil || d.cfg.RehearsalMode {
						return nil
					}
					for _, acc := range d.store.ListAccounts() {
						if len(acc.Settings) == 0 {
							continue
						}
						var m map[string]any
						if json.Unmarshal(acc.Settings, &m) != nil {
							continue
						}
						enabled, _ := m["douban_sync_enabled"].(bool)
						uid, _ := m["douban_uid"].(string)
						cookie, _ := m["douban_cookie"].(string)
						if dc, ok := m["douban_wish_config"].(map[string]any); ok && dc != nil {
							if b, ok := dc["enabled"].(bool); ok {
								enabled = b
							}
							if u, _ := dc["uid"].(string); strings.TrimSpace(u) != "" {
								uid = u
							}
							if c, _ := dc["cookie"].(string); strings.TrimSpace(c) != "" {
								cookie = c
							}
						}
						uid = strings.TrimSpace(uid)
						if !enabled || uid == "" {
							continue
						}
						mode := extensions.DoubanAuthPublicUID
						if strings.TrimSpace(cookie) != "" {
							mode = extensions.DoubanAuthCookie
						}
						page, err := d.doubanSvc.FetchWishList(ctx, extensions.DoubanWishFetchOptions{
							UID:      uid,
							Cookie:   strings.TrimSpace(cookie),
							AuthMode: mode,
						})
						if err == nil && len(page.Items) > 0 && d.sse != nil {
							d.sse.Publish(syslog.Event{
								Type:      "activity",
								AccountID: acc.ID,
								Payload:   map[string]any{"event": "douban_wish_synced", "count": len(page.Items)},
							})
						}
					}
					return nil
				},
			},
		},
		{
			meta: registry.JobMeta{Kind: "strm_periodic_sync", Label: "STRM 定时对账同步", Trigger: "interval", DefaultSeconds: 1800, MaxConcurrency: 1, RehearsalOK: false},
			spec: scheduler.JobSpec{
				Kind: "strm_periodic_sync", Mode: scheduler.ModeInterval, Interval: 30 * time.Minute, RehearsalOK: false,
				Run: func(ctx context.Context) error {
					for _, acc := range d.store.ListAccounts() {
						kv, ok := d.store.KVGet("strm_settings", acc.ID, "default")
						if !ok || len(kv.Val) == 0 {
							continue
						}
						var cfg struct {
							Enabled                bool   `json:"enabled"`
							StrmRootDir            string `json:"strmRootDir"`
							OpenListBaseURL        string `json:"openlistBaseUrl"`
							OpenListToken          string `json:"openlistToken"`
							OpenListTokenEncrypted string `json:"openlistTokenEncrypted"`
							OpenListMode           string `json:"openlistAuthMode"`
							OpenListUser           string `json:"openlistUsername"`
							OpenListPass           string `json:"openlistPassword"`
							OpenListPassEncrypted  string `json:"openlistPasswordEncrypted"`
						}
						if json.Unmarshal(kv.Val, &cfg) != nil || !cfg.Enabled || strings.TrimSpace(cfg.OpenListBaseURL) == "" {
							continue
						}
						decrypt := func(raw string) string {
							raw = strings.TrimSpace(raw)
							if raw == "" || !strings.HasPrefix(raw, auth.SecretCipherPrefix) {
								return raw
							}
							for _, sec := range []string{d.cfg.SecretKey, d.cfg.SessionSecret} {
								if strings.TrimSpace(sec) == "" {
									continue
								}
								if plain, err := auth.DecryptSecret(raw, strings.TrimSpace(sec)); err == nil {
									return strings.TrimSpace(plain)
								}
							}
							return ""
						}
						token := cfg.OpenListToken
						if token == "" && cfg.OpenListTokenEncrypted != "" {
							token = decrypt(cfg.OpenListTokenEncrypted)
						}
						pass := cfg.OpenListPass
						if pass == "" && cfg.OpenListPassEncrypted != "" {
							pass = decrypt(cfg.OpenListPassEncrypted)
						}
						var mappings []strm.StrmMapping
						seenMap := make(map[string]bool)
						if mapKV, ok := d.store.KVGet("strm_mappings", acc.ID, "list"); ok && len(mapKV.Val) > 0 {
							var saved []strm.StrmMapping
							if json.Unmarshal(mapKV.Val, &saved) == nil {
								for _, m := range saved {
									if m.ID != "" {
										seenMap[m.ID] = true
									}
									mappings = append(mappings, m)
								}
							}
						}
						for _, mkv := range d.store.ListKVByNamespace("strm_mapping", acc.ID) {
							var m strm.StrmMapping
							if json.Unmarshal(mkv.Val, &m) == nil {
								if m.ID == "" {
									m.ID = mkv.Key
								}
								if !seenMap[m.ID] {
									seenMap[m.ID] = true
									mappings = append(mappings, m)
								}
							}
						}
						if len(mappings) == 0 {
							continue
						}
						ol, err := strm.NewOpenListClient(strm.OpenListConfig{
							BaseURL:    cfg.OpenListBaseURL,
							AuthMode:   cfg.OpenListMode,
							Token:      token,
							Username:   cfg.OpenListUser,
							Password:   pass,
							HTTPClient: d.httpClient,
						})
						if err != nil {
							continue
						}
						root := cfg.StrmRootDir
						if root == "" {
							root = d.cfg.StrmRootDir
						}
						eng := strm.NewSyncEngine(strm.SyncEngineOptions{
							StrmRoot: root,
							Store:    d.strmStore,
							OpenList: ol,
							Mappings: mappings,
							OnRefresh: func(rctx context.Context, embyPaths []string) {
								if d.cfg.RehearsalMode || len(embyPaths) == 0 {
									return
								}
								triggerMediaServerRefreshForAccounts(rctx, d.store, d.httpClient, embyPaths)
							},
						})
						for _, m := range mappings {
							if m.Enabled {
								_ = eng.ReconcileMapping(ctx, strm.StrmSettings{
									AccountID:       acc.ID,
									OpenListBaseURL: cfg.OpenListBaseURL,
								}, m, false)
							}
						}
					}
					return nil
				},
			},
		},
		{
			meta: registry.JobMeta{Kind: "log_housekeep", Label: "日志轮转巡检与过期会话清理", Trigger: "daily", MaxConcurrency: 1, RehearsalOK: true},
			spec: scheduler.JobSpec{
				Kind: "log_housekeep", Mode: scheduler.ModeDaily, DailyHour: 3, DailyMinute: 30, RehearsalOK: true,
				Run: func(ctx context.Context) error {
					if d.pool != nil {
						_, _ = d.pool.Exec(ctx, `DELETE FROM xunying_v2.kv_cache WHERE expires_at IS NOT NULL AND expires_at < now()`)
					}
					if d.logHub != nil {
						_ = d.logHub.Flush()
					}
					return nil
				},
			},
		},
	}

	for _, item := range specs {
		_ = hub.RegisterJob(item.meta)
		_ = sched.RegisterJob(item.spec)
	}
}

func parseResetPasswordArgs(args []string) (username string, newPass string, generated bool, err error) {
	var pos []string
	for i := 0; i < len(args); i++ {
		a := strings.TrimSpace(args[i])
		if a == "" {
			continue
		}
		switch {
		case a == "--username" || a == "-u":
			if i+1 >= len(args) {
				return "", "", false, errors.New("参数 --username 缺少值")
			}
			i++
			username = strings.TrimSpace(args[i])
		case strings.HasPrefix(a, "--username="):
			username = strings.TrimSpace(strings.TrimPrefix(a, "--username="))
		case strings.HasPrefix(a, "-u="):
			username = strings.TrimSpace(strings.TrimPrefix(a, "-u="))
		case a == "--password" || a == "-p":
			if i+1 >= len(args) {
				return "", "", false, errors.New("参数 --password 缺少值")
			}
			i++
			newPass = args[i]
		case strings.HasPrefix(a, "--password="):
			newPass = strings.TrimPrefix(a, "--password=")
		case strings.HasPrefix(a, "-p="):
			newPass = strings.TrimPrefix(a, "-p=")
		case strings.HasPrefix(a, "-"):
			continue
		default:
			pos = append(pos, a)
		}
	}
	if username == "" && len(pos) >= 1 {
		username = pos[0]
	}
	if newPass == "" && len(pos) >= 2 {
		newPass = pos[1]
	}
	if username == "" {
		return "", "", false, fmt.Errorf("用法: xunying reset-password [--username <用户名>] [--password <新密码>] 或 <用户名> [新密码]")
	}
	if newPass == "" {
		buf := make([]byte, 9)
		_, _ = rand.Read(buf)
		newPass = "Xy-" + hex.EncodeToString(buf)
		generated = true
	} else if len(newPass) < 8 {
		return "", "", false, errors.New("新密码长度至少 8 位")
	}
	return username, newPass, generated, nil
}

func runResetPassword(args []string) error {
	username, newPass, generated, err := parseResetPasswordArgs(args)
	if err != nil {
		return err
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
	if generated {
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
