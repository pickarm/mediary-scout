# 巡影 v2（Mediary Scout v2）

面向自部署 NAS / VPS 的 **Go 静态单二进制 + 全内存极速引擎 + 内嵌极简前端** 多网盘媒体库。  
在 **100% 完整保留全部现有业务功能、外部接入与安全红线** 的前提下，彻底告别 Node.js / Next.js 重壳与 JSONB 慢查询，实现 **万倍～千万倍级核心性能跃升** 与 **单容器 ~35.5 MB 极致瘦身**。

---

## 核心亮点

- **极致性能（同机 10,000 部作品真实压测）**
  - 海报墙默认分页：老版 `17,651 ms`（P95 `25.2 s`） → v2 RCU 预压 Gzip 直写 **`1.65 µs`（快 1,069 万倍）** / 未命中缓存现场排序 **`0.96 ms`（快 1.8 万倍）**
  - 首页活跃任务（10,000 条历史记录）：老版 `42.33 ms` → v2 **`0.51 µs`（快 8.2 万倍）**
  - 中文模糊搜索「三体」：老版 `16.03 ms` → v2 **`0.19 µs`（纯位图索引，快 8.2 万倍）**
  - 单遍零分配词法解析（片名/季集/4K/DV/HDR/PT 官组/字幕）：**`1.18 µs`**（90%+ 常规资源零大模型秒判）
  - 目录指纹 O(1) 哈希短路：**`16 ns`**（零内存分配）
  - PostgreSQL 二进制 `COPY` 批量写入 10,000 条文件：**`66.71 ms`**（老版逐行循环 ≈ `5,621 ms`）
- **极简架构与活插件体系**：全系统由 **9 张核心表（独立 `xunying_v2` Schema）** + **6 大活架构注册表** 驱动，前端基于 Preact + Vite（仅 **~44.3 kB gzip**，构建 **303 ms**）通过 `//go:embed` 内嵌进单个 Go 二进制，根目录 `Dockerfile` 多阶段构建兼容全部现有部署配置。
- **老 Docker 配置一字不改一键无损迁移**：完整兼容 `docker-compose.fork.yml` 与全部 50 个环境变量（容器内自带 `/usr/local/bin/node` 多调用垫片承接旧健康检查与密码重置命令）；启动时自动只读探测同库 `public.*` 下 59 张老表，经原站主 `scrypt` 密码鉴权后一键迁入 `xunying_v2.*`，**老表全程零改动，随时 0 秒切回旧镜像回滚**。
- **100% 功能与安全红线零遗漏**
  - 六大网盘：115、夸克、UC、光鸭（F07a/b/c 三层协调）、天翼、123（分享链 + 115/光鸭/123 磁力离线 + 六盘扫码 + 写范围保护）
  - 15+ 外部源与社区源：TMDB（40 条并发 + 5 分钟熔断 + 内置图片代理）、Bangumi、IMDb、PanSou、Prowlarr、HaiSou、Jev、Assrt、Nullbr、小雅（纯 PG `pg_trgm`）、在线文档（腾讯/金山）、动漫专源（AnimeGarden+Mikan）、HDHive（3 模式 OAuth）、聚影、波次 6 云端过盾网关与五大社区源（Dian115 P-256 / HDHaven / Pianku / SeedHub / Woniu）
  - 已有库扫描/识别/模板/非破坏性整理/漂移索引/缺集/画质去重
  - STRM 虚拟树、OpenList 对齐、目录索引防风控、路径无损同步、跨盘冲突、三层防误删双向删片、Emby Webhook、TMM 级多源刮削与先重命名后刮削硬门禁
  - 115 生活事件流 5 道风控红线（物理拦截 `proapi.115.com`、首轮仅锚定、200 JSON 不误熔断、405 阶梯退避停拉、Fail-Closed 清理）
  - Emby / Jellyfin 真实库存审计（物理拦截 `/Shows/Missing`、过滤虚拟缺集、多源分辨率映射、PT/ASS/特效字幕永不自动删旧）
  - 自动签到中心（14 天日历，115 严守零外呼硬红线）、豆瓣想看同步、内置 AI 助手（26 工具 + 配置管家 + 永久软归档）、微信/飞书/Telegram 三平台机器人、GHCR 镜像更新检测与脱敏实时吸底日志。

---

## 快速启动与迁移

```bash
# 沿用原 docker-compose.fork.yml 与 .env 直接拉起（无需任何改动）
docker compose -f docker-compose.fork.yml pull web
docker compose -f docker-compose.fork.yml up -d --force-recreate web

# 本地开发构建
cd v2/web && npm ci && npm run build
cd .. && go test ./... && go build -ldflags="-s -w" -o dist/xunying ./cmd/xunying
./dist/xunying serve
```

常用运维子命令：

```bash
# 忘记密码逃生口（兼容旧 node scripts/reset-password.mjs 命令）
docker compose -f docker-compose.fork.yml exec web xunying reset-password <用户名>

# 老库探测 / 手动迁移 / 表计数校验
./v2/dist/xunying migrate detect
./v2/dist/xunying migrate run
./v2/dist/xunying migrate verify

# 运行本地性能基准测试
./v2/dist/xunying bench
```

---

## 文档导航

- [文档总索引](./docs/README.md)
- [v2 架构与活插件设计](./docs/architecture.md)
- [v1 → v2 59 表一键无损迁移手册](./docs/migration-v1-to-v2.md)
- [安全与风控红线手册](./docs/safety-redlines.md)
- [阶段 0 旧版性能基线](./v2/docs/benchmark-baseline.md) 与 [v2 实测对比报告](./v2/docs/benchmark-v2-stage1.md)
- [开发规范与入口地图](./AGENTS.md)
