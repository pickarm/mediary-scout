package db

import (
	"context"
	_ "embed"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// SchemaSQL 内嵌全新 9 表 DDL（独立 xunying_v2 Schema，绝不触碰 public.* 老表）。
//
//go:embed schema_v2.sql
var SchemaSQL string

// SchemaAdvisoryLockKey 串行化 xunying_v2 并发建表，避免首次启动 DDL 死锁。
const SchemaAdvisoryLockKey int64 = 4_011_989_200

// Pool 封装全局唯一的 pgxpool 连接池（替代 v1 中散落的 14 处独立 pg.Pool）。
type Pool struct {
	*pgxpool.Pool
}

// Open 创建全局单一连接池并立即验证连通性。
func Open(ctx context.Context, dsn string, maxConns int32) (*Pool, error) {
	if maxConns < 2 {
		maxConns = 16
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("解析数据库配置失败: %w", err)
	}
	cfg.MaxConns = maxConns
	cfg.MinConns = 2
	if cfg.MinConns > maxConns {
		cfg.MinConns = maxConns
	}
	cfg.MaxConnLifetime = 30 * time.Minute
	cfg.MaxConnIdleTime = 5 * time.Minute
	cfg.HealthCheckPeriod = 30 * time.Second
	cfg.ConnConfig.RuntimeParams["application_name"] = "xunying-v2"

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("创建数据库连接池失败: %w", err)
	}
	pingCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := pool.Ping(pingCtx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("数据库连接探针失败: %w", err)
	}
	return &Pool{Pool: pool}, nil
}

// EnsureSchema 在事务级 advisory lock 保护下幂等初始化 xunying_v2 全部 9 张表与索引。
func (p *Pool) EnsureSchema(ctx context.Context) error {
	return p.WithTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", SchemaAdvisoryLockKey); err != nil {
			return fmt.Errorf("获取建表顾问锁失败: %w", err)
		}
		if _, err := tx.Exec(ctx, SchemaSQL); err != nil {
			return fmt.Errorf("初始化 xunying_v2 9 表架构失败: %w", err)
		}
		return nil
	})
}

// WithTx 在单个事务中执行函数，出错自动回滚。
func (p *Pool) WithTx(ctx context.Context, fn func(tx pgx.Tx) error) error {
	tx, err := p.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() {
		_ = tx.Rollback(ctx)
	}()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// CopyRows 使用 PostgreSQL 二进制 COPY 协议极速批量入库（百倍于逐行 INSERT）。
func (p *Pool) CopyRows(ctx context.Context, table pgx.Identifier, columns []string, rows [][]any) (int64, error) {
	if len(rows) == 0 {
		return 0, nil
	}
	return p.Pool.CopyFrom(ctx, table, columns, pgx.CopyFromRows(rows))
}

// TxCopyRows 在事务内执行二进制 COPY 批量入库。
func TxCopyRows(ctx context.Context, tx pgx.Tx, table pgx.Identifier, columns []string, rows [][]any) (int64, error) {
	if len(rows) == 0 {
		return 0, nil
	}
	return tx.CopyFrom(ctx, table, columns, pgx.CopyFromRows(rows))
}

// Notify 通过 PostgreSQL LISTEN/NOTIFY 发送轻量唤醒事件。
func (p *Pool) Notify(ctx context.Context, channel, payload string) error {
	_, err := p.Pool.Exec(ctx, "SELECT pg_notify($1, $2)", channel, payload)
	return err
}

// SchemaStats 统计 xunying_v2 各核心表的当前行数。
func (p *Pool) SchemaStats(ctx context.Context) (map[string]int64, error) {
	tables := []string{"accounts", "drives", "works", "files", "jobs", "events", "messages", "kv_cache", "xiaoya_index"}
	out := make(map[string]int64, len(tables))
	for _, t := range tables {
		var cnt int64
		q := fmt.Sprintf("SELECT count(*) FROM xunying_v2.%s", t)
		if err := p.Pool.QueryRow(ctx, q).Scan(&cnt); err != nil {
			return nil, fmt.Errorf("统计表 %s 行数失败: %w", t, err)
		}
		out[t] = cnt
	}
	return out, nil
}
