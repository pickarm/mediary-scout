# 巡影 v1 旧版真实性能基线（阶段 0 实测）

- **测试时间**：2026-12-26
- **数据库环境**：WSL Docker `postgres:18.6-alpine`（临时隔离库 `xunying_v1_bench`，端口 `55440`）
- **运行时**：Node.js `v24.21.0` + 现有 `@media-track/workflow`（`packages/workflow/dist`）
- **测试数据集规模**：10,000 部作品 + 10,000 条追踪季 + 30,000 条分集状态 + 10,000 条历史 `workflow_runs`（2 条 running + 9,998 条 succeeded）+ 10,000 条通知 + 500 季 N+1 账号 + 10,000 条扫描文件

## 一、实测耗时数据（原版 v1）

| 基准测试项 | 平均耗时 | P95 耗时 | 最小耗时 | 根因诊断 |
| --- | ---: | ---: | ---: | --- |
| **海报墙默认分页（10,000 部作品，`updatedAt desc`）** | **17,651.14 ms** | **25,243.46 ms** | 163.60 ms | 6 层 CTE + JSONB 动态拆解排序 + 无物化摘要表 |
| **追踪季全量 N+1（仅 500 季）** | **583.52 ms** | 590.86 ms | 579.42 ms | `1 + 2N` 串行循环查库（1,001 条 SQL） |
| **单条循环写入 1,000 条文件** | **562.11 ms** | — | — | 折合 10,000 条 ≈ **5,621 ms** |
| **首页活跃任务（10,000 条历史）** | **42.33 ms** | 83.63 ms | 28.67 ms | 拉全量历史任务进 Node 内存再过滤 |
| **通知列表（10,000 条）** | **29.88 ms** | 34.39 ms | 27.60 ms | 无索引全表拉内存排序再切片 |
| **海报墙中文模糊搜索 `%三体%`（10,000 部）** | **16.03 ms** | 17.44 ms | 15.17 ms | 无 `pg_trgm` / 内存倒排索引 |
| **队列空转抢任务（每 3 秒一次）** | **4.19 ms** | 5.16 ms | 3.55 ms | JSONB 条件无部分索引 |
| **单脚本 Node 进程常驻内存（RSS）** | **151.9 MB** | — | — | 仅加载 workflow dist（完整 Next.js 更高） |
| *参考：纯 SQL 批量写入 10,000 条* | *51.41 ms* | — | — | *对比单条循环快 109 倍* |

## 二、Node.js 原生生成的跨语言加密黄金校验向量

供 Go `v2/internal/auth` 单元测试做 100% 比特级兼容交叉验证（均为测试假数据，绝无真实凭据）：

```json
{
  "goldenSecret": "golden-master-secret-2026-xunying",
  "goldenPwdPlain": "XunYingOwner#2026!",
  "goldenPwdHash": "scrypt:8cd4928309c8c52cd30e01b7c9b0f509:b308f8caff938e3c2f836b3f49dd9ab5761c10a6f373ef9298b742cd9b6c15607d93adb899ac16c4528fe76e0e559daf06bfff5551a74fb013fb2e694a1ef9f0",
  "goldenSessId": "sess_0123456789abcdef0123456789abcdef0123456789abcdef",
  "goldenCookie": "sess_0123456789abcdef0123456789abcdef0123456789abcdef.173b4fc0c6720562c7ca48554053614065ec49759c85600116110d247299c312",
  "goldenStrmPlain": "openlist-token-abc-123456-中文测试",
  "goldenStrmEnc": "enc:v1:84f5a8e1f9222998104ebb56:d0998567785fb3fed3d1839a45d344b0:886b343e8443bba82c956689745fe36464d2a55f9d8d7a1e34e2fc140598eb908449ac38a196"
}
```
