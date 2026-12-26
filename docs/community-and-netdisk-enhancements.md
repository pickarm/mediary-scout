# 社区资源源与网盘增强能力（波次 1～6）

本文档汇总「巡影 · Mediary Scout」参考 MoviePilot 插件生态后落地的 6 个波次增强能力，涵盖多源搜索、按需解锁预算、转存硬过滤、自动签到中心、115 生活事件流增量同步、Emby/Jellyfin 真实库存缺集回扫及画质洗版，以及零本地无头浏览器的云端过盾网关与五大社区源。

## 一、六大新增社区与资源源（波次 1～2）

在既有 PanSou、Prowlarr、HaiSou 之外，波次 1～2 接入 6 个可按账号配置并独立启停的资源源；波次 6 新增统一云端过盾/人机验证网关并按纯 HTTP 方式接入其余 5 个站点（见第六节）。

| 资源源 | 实现位置 | 核心能力与边界 |
| :--- | :--- | :--- |
| **Nullbr** | `packages/workflow/src/nullbr-provider.ts` | 接入 TMDB 驱动的高质量网盘资源检索，自动携带 `mediaContext`。 |
| **小雅离线索引库** | `packages/workflow/src/xiaoya/` | 纯 PostgreSQL 持久化（严禁 SQLite），新增 `xiaoya_share_mounts` 与 `xiaoya_index_entries` 两张表；Web 端由 `apps/web/lib/xiaoya-runtime.ts` 管理。 |
| **在线文档源** | `packages/workflow/src/online-docs-provider.ts` | 解析腾讯文档 / 金山文档中的公开网盘分享列表。 |
| **动漫专源** | `packages/workflow/src/anime-source-provider.ts` | 聚合 AnimeGarden 与 Mikan 动漫资源检索。 |
| **HDHive 影巢** | `packages/workflow/src/community/hdhive-*.ts` | 支持 3 种鉴权模式：自有 OpenAPI OAuth、自定义 OAuth Broker、手动导入 Token；OAuth 回调（`apps/web/app/api/community/hdhive/oauth/`）拦截开放重定向。 |
| **聚影（JuYing）** | `packages/workflow/src/community/juying-*.ts` | 接入聚影 WebAPI 资源检索与签到接口。 |

### 按需解锁门控与死链 24 小时冷却
- **解锁缓存表**：`community_unlock_cache`（PostgreSQL 唯一来源），防止同一资源重复消耗积分。
- **预算账本**：在 `packages/workflow/src/acquisition-v2/candidate-resolver.ts`、`real-storage-adapter.ts`、`multi-drive-storage.ts` 中通过 CAS 租约锁控制单日解锁预算，死链计入预算保护并记录 `community:<source>:<slug>` 24 小时冷却 TTL。
- **转存硬过滤**：`packages/workflow/src/acquisition-v2/transfer-file-filter.ts` 与 `transfer-filter-config.ts` 支持体积上下限与排除词硬过滤；配置面板统一挂在 `/settings`。

## 二、自动签到中心与 14 天打卡日历（波次 3）

- **核心模块**：`packages/workflow/src/checkin/`、`apps/web/lib/checkin-{runtime,actions}.ts`、`apps/web/app/api/checkin/{calendar,run}/route.ts`、`apps/web/components/checkin-center-panel.tsx`。
- **持久化表**：`checkin_logs`（按账号隔离，展示近 14 天打卡日历）。
- **平台策略**：HDHive、聚影、夸克支持后台自动签到；**115 网盘严守零外呼硬红线**，仅提供本地手动标记（`manual_confirmed`）与官方签到链接，绝不向 115 发起任何签到请求。

## 三、115 生活事件流增量同步（波次 4）

- **核心模块**：`packages/workflow/src/pan115-life/`、`apps/web/lib/pan115-life-{runtime,worker}.ts`、`apps/web/app/api/115/life/route.ts`、`apps/web/components/pan115-life-panel.tsx`。
- **持久化表**：`pan115_life_cursors`（含游标、405 退避计数、熔断状态与最近错误）。
- **五道风控红线**：
  1. **仅走 WebAPI**：物理拦截 `proapi.115.com`（含尾点规范化），严禁高风控端点；默认关闭，轮询间隔默认 30 秒。
  2. **首轮基线锚定**：无游标时严格仅请求 `limit=1&offset=0` 锚定水位，绝不回翻历史全量记录。
  3. **200 风控不误伤文件名**：仅对 HTTP 405/429、非 2xx 报错或非 JSON 的 WAF 页面匹配风控特征，避免正常影片文件名（如含“风控”字样）触发自熔断。
  4. **退避熔断与 990001 停拉**：405/429 按 `5m → 15m → 1h → 6h` 阶梯退避，第 5 次自动置为 `paused` 并关闭 `enabled`；遇 `errno 990001` 立即停拉并置为 `auth_failed`；延后冲刷不会抹掉 `paused`/`auth_failed` 告警态。
  5. **删除与目录移改 Fail-Closed**：缺精确 `file_id` 一律跳过；`ignore` 类事件不占坑吞掉同批有效变更；防抖桶在途冲刷期间（`flushingKeys`）不提前推进持久化游标；目录重命名/移动仅在 BFS 遍历完整无报错、无截断时才生成残余清理候选，且云端删片与残余清理统一经过 **STRM 挂载暗哨 + 批量阈值 + 整映射突空熔断**。

## 四、Emby / Jellyfin 真实库存缺集回扫与画质洗版（波次 5）

- **核心模块**：`packages/workflow/src/media-server-audit/`、`apps/web/lib/media-server-audit-{runtime,worker}.ts`、`apps/web/app/api/media-server/audit/route.ts`、`apps/web/components/media-server-audit-panel.tsx`。
- **持久化表**：`media_server_audit_state`（存签名去重状态与最近扫描快照）。
- **核心规则与安全保护**：
  1. **禁止调用 `/Shows/Missing`**：正则物理拦截 `/shows/missing`；`Episode` 与 `Movie` 查询均带 `IsVirtualItem=false` 并硬过滤 `LocationType === "Virtual"` 与 `IsMissing === true`。
  2. **TMDB 差集与防误入队**：支持播出缓冲天数（默认 2 天）、整季缺失默认不自动入队、单轮入队上限、签名去重；入队成功后同步置 `alreadyProcessed=true` 与 `eligibleForAutoEnqueue=false`，自动入队后重新读取最新快照合并统计，防止状态回滚；账号级入队互斥避免并发重复入队。
  3. **多源分辨率统一映射**：显式将 `media-quality-policy` 的文件名回退档位（0=480p..5=4320p）映射到审计档位（1=480p..5=4320p），并遍历全部 `MediaSources` 取最高分辨率与最大体积。
  4. **PT 与特效字幕保护**：命中 PT 官组、`ass`/`ssa` 字幕流或标题含“特效”的字幕流一律标为 `protected: true`，强制 `allowAutoDeleteOld: false` 与 `deleteOldOnSuccess: false`（永不自动删除旧文件）；洗版换源跳过时立即调用 `withdrawUserMessage` 撤回孤立留言。
  5. **路由与演练隔离**：`POST /api/media-server/audit` 在路由层与运行时双重拦截 `MEDIA_TRACK_REHEARSAL=1`（返回 403）；所有外呼错误经 `sanitizeMediaServerAuditError`（传入已配置的 `apiKey`）脱敏，500 兜底仅返回固定中文提示。

## 五、新增 PostgreSQL 表与后台 Worker 汇总

- **新增 6 张 PostgreSQL 表**（均已登记至 `scripts/fork-migration-policy.json`，建表受事务级 `pg_advisory_xact_lock` 保护）：
  - `xiaoya_share_mounts`
  - `xiaoya_index_entries`
  - `community_unlock_cache`
  - `checkin_logs`
  - `pan115_life_cursors`
  - `media_server_audit_state`
- **新增 3 个进程内后台 Worker**（均受 `MEDIA_TRACK_INPROCESS_WORKER=0`、`MEDIA_TRACK_REHEARSAL=1`、`isDemoMode()` 与 `isUpdateHoldActive()` 保护，且采用 `globalThis` 单例守卫）：
  - `apps/web/lib/community-maintenance-worker.ts`（社区维护与签到调度）
  - `apps/web/lib/pan115-life-worker.ts`（115 生活事件流增量轮询与防抖冲刷）
  - `apps/web/lib/media-server-audit-worker.ts`（Emby/Jellyfin 缺集回扫与洗版定时调度）

## 六、云端过盾 / 人机验证网关与五大社区源（波次 6）

容器内**严禁引入 Playwright / Puppeteer / Chromium 等无头浏览器依赖**，全部人机验证与质询页面渲染均通过标准 HTTP 请求转发至外部云端服务。全部配置与会话持久化复用现有 `account_settings`（零数据库表结构变更）。

### 统一云端过盾与人机验证服务网关
- **核心模块**：`packages/workflow/src/cloud-solver/`（对外公开 `./cloud-solver-config` 纯类型子入口与 `./cloud-solver` 完整网关）。
- **运行时与界面**：`apps/web/lib/cloud-solver-runtime.ts`、`apps/web/components/cloud-solver-config-form.tsx`、`apps/web/app/api/community/cloud-solver/test/route.ts`。
- **支持协议**：
  - **人机验证（Turnstile）**：自动探测同步网关（`/health` + `POST /solve`）、CapSolver（`AntiTurnstileTaskProxyLess`）、YesCaptcha（`TurnstileTaskProxyless`）、2Captcha（JSON v2 或经典 `in.php` / `res.php`），以及手动预置 Cloudflare 令牌。
  - **云浏览器 / 页面过盾**：FlareSolverr / Byparr（`POST /v1`）、Browserless 云浏览器（`POST /content`）、自定义 HTTP 抓取代理，以及预配 `cf_clearance` Cookie + User-Agent。
- **安全边界**：拦截 `0.0.0.0`、`::`、`169.254.0.0/16`、`fe80::/10`、`::ffff:169.254.*` 与内嵌账密 URL；演练模式（`MEDIA_TRACK_REHEARSAL=1`）阻断环境变量回退与外网请求；界面与报错全程脱敏。

### 五大新增社区站点（均位于 `packages/workflow/src/community/`）
| 站点 | 实现文件 | 能力与对接方式 |
| :--- | :--- | :--- |
| **SeedHub** | `seedhub-provider.ts` | 直连优先，遇 Cloudflare 质询自动走云浏览器 / FlareSolverr 过盾，解析磁力与网盘直链。 |
| **HDHaven** | `hdhaven-client.ts`、`hdhaven-provider.ts` | 外部 Turnstile 令牌登录，按 TMDB 检索网盘与可选原生磁力；复用统一积分解锁预算账本与签到中心。 |
| **Dian115** | `dian115-client.ts`、`dian115-provider.ts` | 纯 Node.js `node:crypto` 生成 P-256 ECDSA IEEE-P1363 浏览器证明签名 + 外部 Turnstile 登录/解锁；复用统一积分解锁预算账本与签到中心。 |
| **片库（Pianku）** | `pianku-provider.ts` | 搜索遇盾走云端页面过盾；资源列表走外部 Turnstile 门控 + SSE 流解析 + `open.php` 302/JS 跳转解析。 |
| **蜗牛（Woniu）** | `woniu-client.ts`、`woniu-provider.ts` | 维持账号登录会话，遵守频控中间页重试保护并识别封禁熔断，检索直链并接入签到中心。 |
