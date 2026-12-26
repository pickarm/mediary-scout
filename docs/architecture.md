# 巡影 v2 系统架构与活插件设计

## 一、核心设计理念
1. **全内存热状态 + 极简 9 表 PostgreSQL（`xunying_v2` Schema）**：账号、网盘、作品、文件/STRM/刮削、异步任务、事件、消息、通用 CAS KV 常驻内存，`xiaoya_index` 数十万级全文检索保留在 PG `pg_trgm` 按需查。
2. **5 招纳秒/微秒级优化**：RCU 预编码预压 Gzip 零拷贝快照、字符位图倒排模糊索引、单遍零分配词法扫描器、64 分片 O(1) 内容指纹短路、无锁内存通道事件调度。
3. **活架构 6 大注册表**：`DriveRegistry`、`PluginRegistry`、`ActionRegistry`、`JobRegistry`、统一 `extra jsonb` 扩展槽与前端元数据驱动的 5 大万能视图引擎（`MediaGrid`、`ShowDetail`、`AutoForm`、`LiveConsole`、`ChatDrawer`）。
4. **单容器零 Node 依赖**：仓库根目录 `Dockerfile` 采用多阶段构建（`node:22-alpine` 构建 ~44.3 kB gzip 前端 → `golang:1.25-alpine` 静态编译 Go → `alpine:3.21` 极简运行镜像 + `/usr/local/bin/node` 软链垫片）。

## 二、后续新增功能指南
- **新增网盘**：在 `v2/internal/drives/` 新建驱动文件实现 `Driver` 接口并在 `bootstrap.go` 注册一行，扫码路由、工作区与设置表单自动生效。
- **新增社区源/插件**：在 `v2/internal/providers/community/` 实现接口并在 `v2/internal/server/register_plugins.go` 注册声明式 `ConfigFieldSchema`，前端 `/settings` 自动长出配置表单与脱敏保存。
- **新增 AI 工具/自动化动作**：通过 `registry.Hub.RegisterAction` 声明一次，同时暴露给 HTTP、`/api/agent/*`、AI 助手与机器人。
