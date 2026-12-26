# 巡影 v2 开发入口地图（AGENTS.md）

## 一、项目定位与核心技术栈
- **项目定位**：巡影 v2（`pickarm/mediary-scout`）是面向自部署 NAS / VPS 的 **Go 静态单二进制 + 全内存热状态引擎 + 极简嵌入式 Preact SPA** 多网盘媒体库。
- **主开发目录**：`v2/`（分支 `v2/go-rewrite`；验收合并前严禁修改或推送 `main` 与 `feature/pickarm-v1`）。
- **核心栈**：Go `1.25+`（`chi/v5` + `pgx/v5` + `golang.org/x/crypto`）+ Preact 10 / Vite 6 + PostgreSQL 16/18（独立 `xunying_v2` 9 表 Schema，老库 `public.*` 59 表全程只读）。

## 二、目录结构与职责边界
- `v2/cmd/xunying/main.go`：多调用入口（`/usr/local/bin/node` 垫片 + `serve | reset-password | migrate | bench | version`）。
- `v2/sql/schema_v2.sql`：9 张强结构核心表（`accounts`、`drives`、`works`、`files`、`jobs`、`events`、`messages`、`kv_cache`、`xiaoya_index`）。
- `v2/internal/`：`config`、`db`、`registry`、`engine`（RCU/Trigram/Lexer/Fingerprint/MemStore）、`auth`（比特级兼容老库 `scrypt`/`HMAC`/`AES-256-GCM`）、`syslog`（JSONL 轮转脱敏 + SSE 总线）、`scheduler`、`migratev1`（59 表探测与一键无损迁移）、`drives`（6 盘活插件 + `pan115_life`）、`providers`（TMDB/基础源/社区源/Cloud Solver）、`acquisition`、`library`、`strm`（含 TMM 刮削）、`extensions`（GHCR/媒体刷新/签到/豆瓣/Emby 审计）、`assistant`（26 工具 + 永久软归档）、`messaging`（微信/飞书/TG）、`server`（兼容全部 96 个老路由并扩展 v2 统一动态路由与活插件注册）、`webui`（`//go:embed all:dist`）。
- 根目录 `Dockerfile`：多阶段构建静态单二进制与 `/usr/local/bin/node` 软链垫片。
- `v2/web/`：极简 Preact + Vite 前端源码（5 大万能视图引擎承载全部 13 个页面路由）。
- `workers/tmdb-proxy/`：独立 Cloudflare Worker 代理，原样保留。

## 三、不可违反的硬约束
1. **老库只读铁律**：`migratev1` 严禁对 `public.*` 执行 `UPDATE/DELETE/ALTER/DROP`，保证 0 秒回滚。
2. **115 安全红线**：物理拦截 `proapi.115.com`（含尾点规范化）；签到严守零外呼；生活流守住首轮仅锚定、200 JSON 不误熔断、405 阶梯退避第 5 次暂停、`errno 990001` 停拉、Fail-Closed 清理。
3. **Emby/Jellyfin 审计红线**：物理拦截 `/Shows/Missing`；硬过滤 `Virtual`/`IsMissing`；PT 官组与 ASS/SSA/特效字幕永不自动删旧；演练模式双重 403 拦截与 `apiKey` 脱敏。
4. **整理与 STRM 红线**：`autoAcquire` 默认关闭；整理永不删视频、不覆盖多版本；先重命名后刮削硬门禁；STRM 三层防误删双向删片与突空熔断。
5. **双零报错底线**：变更后必须验证编译、测试、页面零报错与 `errors-*.jsonl` 严格 0 条 `error`。
6. **分级本地自测门禁（严禁未测裸推）**：修 BUG 须先在本地跑最小必要验证（受影响 Go 包 `vet` + `test`、前端 `npx tsc --noEmit`），全绿后再推送至 GitHub 跑全量 CI；新功能、重构或迭代须先在本地跑完前端 `tsc + build` 与后端全量 `go vet + go test -count=1 ./... + go build` 全绿后再推送（仅当本机游戏本体运行或 CPU > 50% 时改由远端验证环境先验绿再推送）。

## 四、常用命令与文档索引
```bash
# 前端构建（产出至 v2/internal/webui/dist）
cd v2/web && npm ci && npx tsc --noEmit && npm run build

# Go 检查、测试与单二进制编译
cd v2 && go vet ./... && go test -count=1 ./... && go build -ldflags="-s -w" -o dist/xunying ./cmd/xunying
```
- [文档总索引](./docs/README.md)
- [系统架构与活插件设计](./docs/architecture.md)
- [59 表老库一键迁移手册](./docs/migration-v1-to-v2.md)
- [安全与风控红线手册](./docs/safety-redlines.md)
- [性能实测对比报告](./v2/docs/benchmark-v2-stage1.md)
