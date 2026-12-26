# v1 → v2 老库 59 表一键无损迁移手册

1. **零改动直接拉起**：继续使用原 `docker-compose.fork.yml` 与 `.env`，无需修改端口、卷挂载、健康检查或环境变量。
2. **自动只读探测**：新容器首次启动时在独立 `xunying_v2` Schema 建好 9 张新表，并只读扫描 `public.*` 下全部 59 张老表与存量数据（绝不执行 `UPDATE/DELETE/ALTER/DROP`）。
3. **站主鉴权一键迁移**：打开浏览器进入 `/login`，若老库已设密码，必须输入原站主账号密码（Go 比特级兼容 `scrypt` 校验），预览盘点清单后点击【一键无损迁移】即可单事务幂等迁入；迁移完成后老密码、现有 `mt_session` 登录态、`enc:v1:...` OpenList/Webhook 加密凭据、115 生活流游标与熔断态、AI 对话软归档全部直接生效。
4. **0 秒无损回滚**：因老库 `public.*` 59 张表一根毫毛未动，任何时候只需将 Docker 镜像标签切回旧版即可无损回滚。
5. **命令行辅助**：支持 `xunying migrate detect | run | verify` 与 `xunying reset-password <用户名>`（兼容 `node scripts/reset-password.mjs <用户名>`）。
