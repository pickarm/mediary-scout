import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { chromium } from "playwright";
import { hashPassword } from "../packages/workflow/dist/auth/password.js";
import { getStorageBrand } from "../packages/workflow/dist/storage-brands.js";
import { initializeWorkflowPostgresSchema } from "../packages/workflow/dist/postgres.js";
import { createFileBackedFakeStorageExecutor } from "../packages/workflow/dist/fakes.js";
import {
  buildOrganizationPlan,
  computeNamingTemplatesFingerprint,
  createStorageOrganizationStorage,
  DEFAULT_NAMING_TEMPLATES,
  IdentificationService,
  LibraryOrganizer,
  LibraryScanner,
  PostgresAutoOrganizationStore,
  PostgresIdentificationStore,
  PostgresLibraryStore,
  PostgresOrganizationStore,
  PostgresOrganizedIndexStore,
  PostgresScanStore,
  createStorageDirectoryReader,
} from "../packages/workflow/dist/library/index.js";

const execFileAsync = promisify(execFile);
const PG_CONTAINER = "mediary_e2e_pg";
const PG_PORT = 55439;
const WEB_PORT = 3911;
const BASE_URL = `http://127.0.0.1:${WEB_PORT}`;
const ACCOUNT_ID = "acct_default";
const STORAGE_ID = "cs_e2e_quark";
const USERNAME = "e2e_admin";
const PASSWORD = "E2eTestPass2026!";

function assert(condition, message) {
  if (!condition) throw new Error(`端到端断言失败: ${message}`);
}

async function waitFor(fn, { timeoutMs = 45_000, intervalMs = 500, label = "条件" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`等待「${label}」超时（${timeoutMs}ms）${lastError instanceof Error ? `: ${lastError.message}` : ""}`);
}

function readFakeState(statePath) {
  return JSON.parse(readFileSync(statePath, "utf8"));
}

function writeFakeState(statePath, state) {
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function killProcessTree(pid) {
  if (!pid) return Promise.resolve();
  if (process.platform === "win32") {
    return execFileAsync("taskkill", ["/pid", String(pid), "/t", "/f"]).catch(() => undefined);
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 忽略已退出进程
    }
  }
  return Promise.resolve();
}

async function runCmd(cmd, args) {
  return execFileAsync(cmd, args, { maxBuffer: 8 * 1024 * 1024 });
}

async function main() {
  const workDir = mkdtempSync(path.join(tmpdir(), "mediary-e2e-"));
  const statePath = path.join(workDir, "fake-drive.json");
  const dbName = `mediary_e2e_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const adminUrl = `postgres://postgres:postgres@127.0.0.1:${PG_PORT}/postgres`;
  const appDbUrl = `postgres://postgres:postgres@127.0.0.1:${PG_PORT}/${dbName}`;

  let adminPool = null;
  let pool = null;
  let webProcess = null;
  let wslKeepAlive = null;
  let browser = null;
  const serverLogs = [];
  const consoleErrors = [];
  const pageErrors = [];
  const serverErrors = [];

  try {
    console.log("[E2E] 1/6 启动本机 WSL PostgreSQL 18.6 临时容器...");
    wslKeepAlive = spawn("wsl", ["-e", "sleep", "600"], { stdio: "ignore", windowsHide: true });
    await runCmd("wsl", [
      "-e",
      "bash",
      "-lc",
      `docker rm -f ${PG_CONTAINER} 2>/dev/null || true; docker run -d --rm --name ${PG_CONTAINER} -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=postgres -p ${PG_PORT}:5432 postgres:18.6-alpine`,
    ]);

    adminPool = new pg.Pool({ connectionString: adminUrl });
    adminPool.on("error", () => {});
    await waitFor(
      async () => {
        await adminPool.query("SELECT 1");
        return true;
      },
      { timeoutMs: 30_000, intervalMs: 500, label: "PostgreSQL 18.6 容器就绪" },
    );

    await adminPool.query(`CREATE DATABASE ${dbName}`);
    pool = new pg.Pool({ connectionString: appDbUrl });
    pool.on("error", () => {});

    console.log("[E2E] 2/6 初始化数据库架构与演练测试盘夹具...");
    await initializeWorkflowPostgresSchema(pool);
    const scanStore = new PostgresScanStore(pool);
    const libraryStore = new PostgresLibraryStore(pool);
    const idStore = new PostgresIdentificationStore(pool);
    const orgStore = new PostgresOrganizationStore(pool);
    const indexStore = new PostgresOrganizedIndexStore(pool);
    const autoStore = new PostgresAutoOrganizationStore(pool);
    await Promise.all([
      scanStore.ensureSchema(),
      libraryStore.ensureSchema(),
      idStore.ensureSchema(),
      orgStore.ensureSchema(),
      indexStore.ensureSchema(),
      autoStore.ensureSchema(),
    ]);

    const nowIso = new Date().toISOString();
    const passwordHash = await hashPassword(PASSWORD);
    await pool.query(
      `INSERT INTO accounts (id, username, password_hash, is_owner, created_at)
       VALUES ($1, $2, $3, true, $4)
       ON CONFLICT (id) DO UPDATE SET username=EXCLUDED.username, password_hash=EXCLUDED.password_hash, is_owner=true`,
      [ACCOUNT_ID, USERNAME, passwordHash, nowIso],
    );

    const provider = getStorageBrand("quark").provider;
    await pool.query(
      `INSERT INTO connected_storages (id, account_id, provider, provider_uid, label, payload, root_cid, movies_cid, tv_cid, status, created_at)
       VALUES ($1, $2, $3, 'e2e-uid', '演练测试盘', '{}'::jsonb, 'dir-root', 'dir-movies', 'dir-tv', 'active', $4)`,
      [STORAGE_ID, ACCOUNT_ID, provider, nowIso],
    );

    const initialItems = [
      { fileId: "dir-movies", parentId: "dir-root", name: "电影", isDirectory: true, sizeBytes: null },
      { fileId: "dir-tv", parentId: "dir-root", name: "剧集", isDirectory: true, sizeBytes: null },
      { fileId: "dir-dune", parentId: "dir-movies", name: "沙丘 (2021) [tmdbid=438631]", isDirectory: true, sizeBytes: null },
      { fileId: "file-dune", parentId: "dir-dune", name: "沙丘 (2021) - 2160p.DV.mkv", isDirectory: false, sizeBytes: 4096 },
      { fileId: "dir-batch", parentId: "dir-movies", name: "待整理批次", isDirectory: true, sizeBytes: null },
    ];
    for (let i = 1; i <= 6; i += 1) {
      initialItems.push({
        fileId: `file-batch-${i}`,
        parentId: "dir-batch",
        name: `BatchFilm${i}.mkv`,
        isDirectory: false,
        sizeBytes: 2048,
      });
    }
    writeFakeState(statePath, { items: initialItems });

    const scope = { accountId: ACCOUNT_ID, connectedStorageId: STORAGE_ID };
    const duneIdentity = {
      mediaTitleId: "tmdb_movie_438631",
      trackedSeasonId: "tmdb_movie_438631_movie",
      mediaType: "movie",
      title: "沙丘",
      originalTitle: "Dune",
      year: 2021,
      tmdbId: 438631,
      season: 1,
      edition: "4K",
    };
    await libraryStore.importExistingMedia({
      accountId: ACCOUNT_ID,
      connectedStorageId: STORAGE_ID,
      title: {
        id: duneIdentity.mediaTitleId,
        tmdbId: duneIdentity.tmdbId,
        type: "movie",
        title: duneIdentity.title,
        originalTitle: duneIdentity.originalTitle,
        year: duneIdentity.year,
        aliases: [],
      },
      season: {
        id: duneIdentity.trackedSeasonId,
        mediaTitleId: duneIdentity.mediaTitleId,
        seasonNumber: 1,
        status: "active",
        qualityPreference: "",
        storageDirectoryId: "dir-dune",
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "unknown",
      },
      episodes: [],
      files: [{ fileId: "file-dune", parentDirectoryId: "dir-dune", episodeCode: "S01E01" }],
      directories: [
        { directoryId: "dir-movies", parentDirectoryId: null },
        { directoryId: "dir-dune", parentDirectoryId: "dir-movies" },
      ],
      now: nowIso,
    });
    const templateFingerprint = computeNamingTemplatesFingerprint(DEFAULT_NAMING_TEMPLATES);
    await indexStore.upsertOrganized({
      scope,
      fileId: "file-dune",
      parentDirectoryId: "dir-dune",
      targetRootId: "dir-movies",
      organizedName: "沙丘 (2021) - 2160p.DV.mkv",
      organizedRelativePath: "沙丘 (2021) [tmdbid=438631]/沙丘 (2021) - 2160p.DV.mkv",
      templateFingerprint,
      source: "organization",
      identity: duneIdentity,
      now: nowIso,
    });

    console.log("[E2E] 3/6 启动本地真实 Next.js 生产服务 (http://127.0.0.1:3911)...");
    const nextCli = path.join(process.cwd(), "node_modules", "next", "dist", "bin", "next");
    webProcess = spawn(process.execPath, [nextCli, "start", "apps/web", "-H", "127.0.0.1", "-p", String(WEB_PORT)], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: "production",
        MEDIA_TRACK_POSTGRES_URL: appDbUrl,
        MEDIA_TRACK_STORAGE_ADAPTER: "fake",
        MEDIA_TRACK_FAKE_STORAGE_STATE_PATH: statePath,
        MEDIA_TRACK_INPROCESS_WORKER: "1",
        MEDIA_TRACK_MULTI_USER: "1",
        MEDIA_TRACK_SESSION_SECRET: "e2e-local-debug-secret-key-2026",
        MEDIA_TRACK_LIBRARY_ORGANIZATION_WORKER_POLL_MS: "800",
        MEDIA_TRACK_LIBRARY_SCAN_WORKER_POLL_MS: "2000",
        MEDIA_TRACK_LIBRARY_AUTO_ORG_WORKER_POLL_MS: "2000",
        REDIS_URL: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    webProcess.stdout?.on("data", (chunk) => serverLogs.push(String(chunk)));
    webProcess.stderr?.on("data", (chunk) => serverLogs.push(String(chunk)));

    await waitFor(
      async () => {
        const res = await fetch(`${BASE_URL}/api/health`);
        return res.ok;
      },
      { timeoutMs: 30_000, intervalMs: 500, label: "Next.js Web 服务健康探针" },
    );

    console.log("[E2E] 4/6 启动 Playwright 无头浏览器执行全按钮交互测试...");
    browser = await chromium.launch({
      executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
      headless: true,
    });
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);

    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("response", (res) => {
      if (res.status() >= 400) {
        const prefix = `${res.status()} ${res.url()}`;
        serverErrors.push(prefix);
        void res.text().then((txt) => {
          if (txt) {
            const idx = serverErrors.indexOf(prefix);
            if (idx >= 0) serverErrors[idx] = `${prefix} :: ${txt.slice(0, 300)}`;
          }
        }).catch(() => {});
      }
    });

    // 场景 1：真实登录并进入 /library/manage
    await page.goto(`${BASE_URL}/library/manage`);
    await page.waitForURL(/\/login/u);
    await page.fill("#auth-username", USERNAME);
    await page.fill("#auth-password", PASSWORD);
    await page.click("button[type='submit'].auth-submit");
    await page.waitForURL(/\/library\/manage/u);
    await page.waitForSelector(`[data-testid="storage-pill-${STORAGE_ID}"]`);
    await waitFor(
      async () => !(await page.textContent("body"))?.includes("正在读取网盘设置"),
      { label: "首屏网盘配置读取完成" },
    );

    // 场景 2：开启每日定时扫描 + 设置时间与并发 + 切换预设模板并保存，刷新核验持久化
    await page.click('[data-testid="toggle-daily-schedule"]');
    await page.fill('[data-testid="input-daily-schedule-time"]', "04:30");
    await page.selectOption('[data-testid="select-organize-concurrency"]', "5");
    await page.selectOption('[data-testid="select-template-preset"]', "emby-compact");
    await page.selectOption('[data-testid="select-template-preset"]', "perfect");
    await page.click('[data-testid="btn-save-settings"]');
    await waitFor(
      async () => (await page.textContent("body"))?.includes("设置已保存，新片入库与后续整理将立即采用当前规则与并发数"),
      { label: "保存设置成功提示" },
    );
    await page.reload();
    await page.waitForSelector('[data-testid="toggle-daily-schedule"]');
    await waitFor(
      async () => await page.isChecked('[data-testid="toggle-daily-schedule"]'),
      { label: "刷新后每日定时扫描开关恢复勾选" },
    );
    assert((await page.inputValue('[data-testid="input-daily-schedule-time"]')) === "04:30", "刷新后扫描时间应为 04:30");
    assert((await page.inputValue('[data-testid="select-organize-concurrency"]')) === "5", "刷新后并发数应为 5");

    const cfgRows = await scanStore.listConfigurations(scope, 5);
    const savedConfig = cfgRows[0];
    assert(Boolean(savedConfig), "数据库应已持久化扫描配置");
    assert(savedConfig.dailyScheduleEnabled === true && savedConfig.dailyScheduleTime === "04:30", "数据库应保存每日定时扫描配置");

    // 关闭定时扫描并清理墙钟触发的 daily-* 任务，避免后台定时任务干扰场景 3-9 的互斥与停止断言
    const activeConfig = { ...savedConfig, dailyScheduleEnabled: false };
    await scanStore.saveConfiguration(activeConfig);
    await pool.query("DELETE FROM library_auto_organization_tasks WHERE task_id LIKE 'daily-%'");
    await pool.query("DELETE FROM library_identification_jobs WHERE task_id LIKE 'daily-%'");
    await pool.query("DELETE FROM library_scan_tasks WHERE task_id LIKE 'daily-%'");
    await page.reload();
    await page.waitForSelector('[data-testid="btn-start-scan"]');
    await waitFor(
      async () => !(await page.textContent("body"))?.includes("正在读取网盘设置"),
      { label: "关闭定时后设置读取完成" },
    );

    // 场景 3：验证「停止整理」按钮、防重复启动互斥与单一网盘栏（无旧整理管理卡片）
    const stopSeedNow = new Date().toISOString();
    await scanStore.createTask({
      taskId: "scan-stop-test",
      scope,
      configuration: activeConfig,
      roots: activeConfig.sourceRoots,
      now: stopSeedNow,
    });
    await scanStore.claimTask(
      scope,
      "scan-stop-test",
      "e2e-hold-lease",
      stopSeedNow,
      new Date(Date.now() + 60_000).toISOString(),
    );
    await page.click('[data-testid="btn-refresh-history"]');
    await page.waitForSelector('[data-testid="btn-stop-organize-top"]');
    await page.waitForSelector('[data-testid="btn-stop-organize-history"]');
    await waitFor(
      async () => await page.isDisabled('[data-testid="btn-start-scan"]'),
      { label: "有活跃任务时开始单次整理按钮自动禁用" },
    );
    const busyStartText = await page.textContent('[data-testid="btn-start-scan"]');
    assert(busyStartText?.includes("正在整理中"), `活跃任务期间新建按钮应显示「正在整理中」，实际为：${busyStartText}`);
    assert((await page.locator(`[data-testid="storage-pill-${STORAGE_ID}"]`).count()) === 1, "顶部网盘栏胶囊只应渲染一份，不能重复");
    const organizeBodyText = await page.textContent("body");
    assert(!organizeBodyText?.includes("已导入文件批次"), "旧版无用的「整理管理」卡片应已移除");

    const dupScanRes = await page.request.post(`${BASE_URL}/api/library/scans`, {
      headers: { origin: BASE_URL },
      data: { storageId: STORAGE_ID, configId: activeConfig.configId },
    });
    assert(dupScanRes.status() === 409, `已有任务进行中时 POST /api/library/scans 应返回 409，实际为 ${dupScanRes.status()}`);

    await page.click('[data-testid="btn-stop-organize-history"]');
    await waitFor(
      async () => (await page.textContent("body"))?.includes("已停止当前网盘的扫描与整理任务"),
      { label: "停止整理提示文案" },
    );
    const stoppedTask = await scanStore.getTask(scope, "scan-stop-test");
    assert(stoppedTask?.status === "cancelled", "点击停止后数据库扫描任务应转为 cancelled，并解除配置修改锁定");
    await waitFor(
      async () => (await page.locator('[data-testid="btn-stop-organize-top"]').count()) === 0,
      { label: "停止后顶部停止按钮消失" },
    );
    await waitFor(
      async () => !(await page.isDisabled('[data-testid="btn-start-scan"]')),
      { label: "停止任务后开始单次整理按钮恢复可用" },
    );
    assert((await page.textContent('[data-testid="btn-start-scan"]'))?.includes("开始单次整理"), "恢复后新建按钮文案应还原为开始单次整理");

    // 场景 4：触发连续 5 次失败熔断横幅 + 点击「重试失败项」完成全量整理
    const batchScanId = "scan-breaker-batch";
    const breakerConfig = {
      ...activeConfig,
      configId: "cfg-breaker-manual",
      autoOrganize: false,
      organizeConcurrency: 1,
    };
    await scanStore.saveConfiguration(breakerConfig);
    await scanStore.createTask({
      taskId: batchScanId,
      scope,
      configuration: breakerConfig,
      roots: breakerConfig.sourceRoots,
      now: new Date().toISOString(),
    });
    const fakeScannerExecutor = createFileBackedFakeStorageExecutor(statePath);
    const scanDriver = new LibraryScanner({ store: scanStore, reader: createStorageDirectoryReader(fakeScannerExecutor), concurrency: 3 });
    await scanDriver.resume(scope, batchScanId);
    await scanDriver.waitForIdle(scope, batchScanId);

    for (let i = 1; i <= 6; i += 1) {
      const fileId = `file-batch-${i}`;
      const movieTitleId = `tmdb_movie_${8800 + i}`;
      await libraryStore.importExistingMedia({
        accountId: ACCOUNT_ID,
        connectedStorageId: STORAGE_ID,
        title: {
          id: movieTitleId,
          tmdbId: 8800 + i,
          type: "movie",
          title: `演练电影${i}`,
          originalTitle: `BatchFilm${i}`,
          year: 2025,
          aliases: [],
        },
        season: {
          id: `${movieTitleId}_movie`,
          mediaTitleId: movieTitleId,
          seasonNumber: 1,
          status: "active",
          qualityPreference: "",
          storageDirectoryId: "dir-batch",
          totalEpisodes: 1,
          latestAiredEpisode: 1,
          latestAiredSource: "unknown",
        },
        episodes: [],
        files: [{ fileId, parentDirectoryId: "dir-batch", episodeCode: "S01E01" }],
        directories: [
          { directoryId: "dir-movies", parentDirectoryId: null },
          { directoryId: "dir-batch", parentDirectoryId: "dir-movies" },
        ],
        now: new Date().toISOString(),
      });
    }

    // 注入 10 次写入失败后单独执行熔断计划，避免与后台自动整理竞争后再通过界面触发重试
    const planInput = await orgStore.derivePlanInput(scope, batchScanId, {
      fileIds: Array.from({ length: 6 }, (_, idx) => `file-batch-${idx + 1}`),
      limit: 10,
      operationKey: "e2e-breaker-plan",
    });
    const orgStorage = createStorageOrganizationStorage(fakeScannerExecutor);
    const organizer = new LibraryOrganizer({ store: orgStore, storage: orgStorage });
    await organizer.plan({ ...planInput, operationKey: "e2e-breaker-plan" });

    const stFault = readFakeState(statePath);
    stFault.failWritesRemaining = 10;
    stFault.failErrorMessage = "模拟网盘写入限流 429";
    writeFakeState(statePath, stFault);

    await organizer.execute(scope, batchScanId, "e2e-breaker-plan", { concurrency: 1, maxConsecutiveFailures: 5 });

    await page.click('[data-testid="btn-refresh-history"]');
    await page.waitForSelector('[data-testid="halt-banner"]');
    const haltText = await page.textContent('[data-testid="halt-banner"]');
    assert(haltText?.includes("连续失败过多，已自动停止整理") && haltText.includes("连续失败 5 项"), "应展示熔断告警与失败项计数");

    // 恢复假盘并点击「重试失败项」按钮，由进程内 Worker 实际完成重命名归档
    const stClear = readFakeState(statePath);
    stClear.failWritesRemaining = 0;
    writeFakeState(statePath, stClear);
    await page.click('[data-testid="btn-retry-failed"]');

    await waitFor(
      async () => {
        const plan = await orgStore.get(scope, batchScanId, "e2e-breaker-plan");
        return plan?.status === "completed";
      },
      { timeoutMs: 30_000, intervalMs: 500, label: "后台 Worker 重试完成 6 项整理" },
    );
    await page.click('[data-testid="btn-refresh-history"]');
    await waitFor(
      async () => (await page.locator('[data-testid="halt-banner"]').count()) === 0,
      { label: "重试成功后熔断横幅自动消失" },
    );
    const stAfterBatch = readFakeState(statePath);
    for (let i = 1; i <= 6; i += 1) {
      const f = stAfterBatch.items.find((item) => item.fileId === `file-batch-${i}`);
      assert(f?.name === `演练电影${i} (2025).mkv`, `文件 file-batch-${i} 应已被真实改名为规范名称，实际为 ${f?.name}`);
    }

    // 场景 5：文件名篡改检测 + 忽略快照 + 二次改名再提醒 + 按模板重新整理恢复
    const stTamper1 = readFakeState(statePath);
    const duneItem1 = stTamper1.items.find((item) => item.fileId === "file-dune");
    duneItem1.name = "沙丘_手动乱改.mkv";
    writeFakeState(statePath, stTamper1);

    const runIndexReconcileScan = async (scanId) => {
      const latestCfg = (await scanStore.listConfigurations(scope, 1))[0] ?? breakerConfig;
      await scanStore.createTask({
        taskId: scanId,
        scope,
        configuration: latestCfg,
        roots: latestCfg.sourceRoots,
        now: new Date().toISOString(),
      });
      await scanDriver.resume(scope, scanId);
      await scanDriver.waitForIdle(scope, scanId);
      return indexStore.reconcileScanTask({ scope, taskId: scanId, now: new Date().toISOString() });
    };

    const rec1 = await runIndexReconcileScan("scan-drift-1");
    assert(rec1.drifted === 1, `首次改名应检出 1 条变更，实际 drifted=${rec1.drifted}`);
    await page.reload();
    await page.waitForSelector('[data-testid="drift-panel"]');
    assert((await page.textContent('[data-testid="drift-row-file-dune"]'))?.includes("沙丘_手动乱改.mkv"), "应展示篡改后的文件名");

    // 点击「忽略」
    await page.click('[data-testid="btn-ignore-file-dune"]');
    await waitFor(
      async () => (await page.locator('[data-testid="drift-row-file-dune"]').count()) === 0,
      { label: "点击忽略后待处理行消失" },
    );
    await page.click('[data-testid="drift-tab-ignored"]');
    await page.waitForSelector('[data-testid="drift-row-file-dune"]');

    // 再次扫库应保持忽略、不会再提醒
    const rec2 = await runIndexReconcileScan("scan-drift-2");
    assert(rec2.ignored === 1 && rec2.drifted === 0, "忽略快照生效期间再次扫库不应重复报警");

    // 改为第三个文件名再扫库 -> 应重新提示
    const stTamper2 = readFakeState(statePath);
    stTamper2.items.find((item) => item.fileId === "file-dune").name = "沙丘_又改了.mkv";
    writeFakeState(statePath, stTamper2);
    const rec3 = await runIndexReconcileScan("scan-drift-3");
    assert(rec3.drifted === 1, "文件被改成新名称后应打破忽略并再次提示");

    await page.click('[data-testid="btn-refresh-history"]');
    await page.reload();
    await page.waitForSelector('[data-testid="btn-reorganize-file-dune"]');
    const [reorgResponse] = await Promise.all([
      page.waitForResponse((res) => res.url().includes("/api/library/organized-index") && res.request().method() === "POST"),
      page.click('[data-testid="btn-reorganize-file-dune"]'),
    ]);
    const reorgBody = await reorgResponse.text();
    console.log(`[E2E] reorganize 响应: status=${reorgResponse.status()} body=${reorgBody}`);

    await waitFor(
      async () => {
        const st = readFakeState(statePath);
        return st.items.find((item) => item.fileId === "file-dune")?.name === "沙丘 (2021) - 2160p.DV.mkv";
      },
      { timeoutMs: 30_000, intervalMs: 500, label: "点击按模板重新整理并无损恢复 2160p.DV 文件名" },
    );

    // 场景 6：状态筛选与实时刷新切换按钮
    await page.click('[data-testid="history-filter-verified"]');
    await page.click('[data-testid="history-filter-failed"]');
    await page.click('[data-testid="history-filter-all"]');
    await page.click('[data-testid="btn-toggle-live-refresh"]');
    await page.click('[data-testid="btn-toggle-live-refresh"]');

    // 场景 7：待手动确认卡片与 S03E24 季/集号预填
    const pendingTaskId = "scan-pending-ui";
    const pendingFileId = "file-enterprise-s03e24";
    const pendingFilePath = "Mediary Scout/TV/星际迷航：进取号 (2001) {tmdb-314}/Season 03/企业号.S03E024.mp4";
    const pendingTs = new Date().toISOString();
    await scanStore.createTask({
      taskId: pendingTaskId,
      scope,
      configuration: breakerConfig,
      roots: breakerConfig.sourceRoots,
      now: pendingTs,
    });
    await scanStore.claimTask(scope, pendingTaskId, "pending-lease", pendingTs, new Date(Date.now() + 60_000).toISOString());
    await pool.query(
      `INSERT INTO library_scan_files(account_id,connected_storage_id,file_id,parent_directory_id,name,is_directory,size_bytes,path,modified_at)
       VALUES($1,$2,$3,'dir-tv','企业号.S03E024.mp4',false,123456789,$4,$5)
       ON CONFLICT (account_id,connected_storage_id,file_id) DO NOTHING`,
      [ACCOUNT_ID, STORAGE_ID, pendingFileId, pendingFilePath, pendingTs],
    );
    await pool.query(
      `INSERT INTO library_scan_task_files(account_id,connected_storage_id,task_id,file_id,parent_directory_id,name,is_directory,size_bytes,path,modified_at)
       VALUES($1,$2,$3,$4,'dir-tv','企业号.S03E024.mp4',false,123456789,$5,$6)
       ON CONFLICT (account_id,connected_storage_id,task_id,file_id) DO NOTHING`,
      [ACCOUNT_ID, STORAGE_ID, pendingTaskId, pendingFileId, pendingFilePath, pendingTs],
    );
    await scanStore.finishTask({
      scope,
      taskId: pendingTaskId,
      leaseId: "pending-lease",
      status: "completed",
      now: pendingTs,
    });
    await idStore.saveManualResult(scope, pendingTaskId, {
      fileId: pendingFileId,
      status: "pending",
      reason: "待人工确认示例",
      evidence: [
        { kind: "tmdb_marker", value: "generic:314", source: "directory" },
        { kind: "episode_code", value: "S03E24", source: "filename" },
      ],
      candidates: [{
        tmdbId: 314,
        mediaType: "tv",
        title: "星际迷航：进取号",
        originalTitle: "Star Trek: Enterprise",
        year: 2001,
        reason: "目录包含 tmdb-314 标记",
      }],
      mediaType: null,
      tmdbId: null,
      seasonNumber: null,
      episodeCodes: [],
      importStatus: "not_applicable",
      manual: true,
      updatedAt: pendingTs,
    });

    await page.click('[data-testid="btn-refresh-history"]');
    await page.waitForSelector('[data-testid="tab-confirm-badge"]');
    assert((await page.textContent('[data-testid="tab-confirm-badge"]'))?.trim() === "1", "待手动确认角标应显示为 1");

    await page.click('[data-testid="tab-confirm"]');
    await page.waitForSelector('[data-testid="confirm-panel"]');
    await page.waitForSelector('[data-testid="btn-ai-reidentify"]');
    assert((await page.locator(`[data-testid="storage-pill-${STORAGE_ID}"]`).count()) === 1, "切换到待确认卡片后顶部网盘栏仍应唯一");
    await waitFor(
      async () => (await page.textContent('[data-testid="confirm-panel"]'))?.includes("企业号.S03E024.mp4"),
      { label: "待确认卡片加载目标文件名" },
    );
    const seasonInputValue = await page.locator('[data-testid="confirm-panel"] label:has-text("季号") input').inputValue();
    const episodeInputValue = await page.locator('[data-testid="confirm-panel"] label:has-text("集号") input').inputValue();
    assert(seasonInputValue === "3", `季号应自动预填为 3，实际为 ${seasonInputValue}`);
    assert(episodeInputValue === "24", `集号应自动预填为 24，实际为 ${episodeInputValue}`);

    await page.click('[data-testid="pending-filter-failed"]');
    await page.click('[data-testid="pending-filter-all"]');
    await page.click('[data-testid="pending-filter-pending"]');

    // 场景 8：剧集补缺卡片与单季自动补缺开关持久化
    await libraryStore.importExistingMedia({
      accountId: ACCOUNT_ID,
      connectedStorageId: STORAGE_ID,
      title: {
        id: "tmdb_tv_99001",
        tmdbId: 99001,
        type: "tv",
        title: "演练剧集",
        originalTitle: "DrillSeries",
        year: 2025,
        aliases: [],
      },
      season: {
        id: "tmdb_tv_99001_s1",
        mediaTitleId: "tmdb_tv_99001",
        seasonNumber: 1,
        status: "active",
        qualityPreference: "",
        storageDirectoryId: "dir-tv-99001",
        totalEpisodes: 10,
        latestAiredEpisode: 10,
        latestAiredSource: "tmdb",
      },
      episodes: Array.from({ length: 10 }, (_, idx) => ({
        trackedSeasonId: "tmdb_tv_99001_s1",
        episodeCode: `S01E${String(idx + 1).padStart(2, "0")}`,
        airDate: null,
        title: `Episode ${idx + 1}`,
        airStatus: "aired",
        obtained: false,
        metadataStatus: "confirmed",
        verifiedFileIds: [],
      })),
      files: [{ fileId: "file-tv-99001-e01", parentDirectoryId: "dir-tv-99001", episodeCode: "S01E01" }],
      directories: [
        { directoryId: "dir-tv", parentDirectoryId: null },
        { directoryId: "dir-tv-99001", parentDirectoryId: "dir-tv" },
      ],
      now: new Date().toISOString(),
    });

    await page.click('[data-testid="tab-missing"]');
    await page.waitForSelector('[data-testid="missing-panel"]');
    await page.waitForSelector('[data-testid="missing-row-tmdb_tv_99001_s1"]');
    const missingRowText = await page.textContent('[data-testid="missing-row-tmdb_tv_99001_s1"]');
    assert(missingRowText?.includes("缺 9 集") && missingRowText?.includes("S01E02"), `剧集补缺行应展示缺集数量与集号芯片，实际为：${missingRowText}`);

    await page.click('[data-testid="toggle-missing-auto-tmdb_tv_99001_s1"]');
    await waitFor(
      async () => (await page.textContent('[data-testid="missing-panel"]'))?.includes("已开启「演练剧集 第 1 季」自动补缺"),
      { label: "自动补缺开启成功提示" },
    );
    await page.click('[data-testid="missing-filter-auto"]');
    await page.waitForSelector('[data-testid="missing-row-tmdb_tv_99001_s1"]');
    await page.reload();
    await page.click('[data-testid="tab-missing"]');
    await page.waitForSelector('[data-testid="toggle-missing-auto-tmdb_tv_99001_s1"]');
    assert(await page.isChecked('[data-testid="toggle-missing-auto-tmdb_tv_99001_s1"]'), "刷新页面后自动补缺开关状态应保持勾选");

    // 场景 9：库整理结果汇总通知与「一键已读」
    await waitFor(
      async () => {
        const res = await pool.query(
          "SELECT id, payload->>'body' AS body FROM notifications WHERE id LIKE 'lib_org_scan-breaker-batch%'",
        );
        return res.rows.some((row) => String(row.body ?? "").includes("共处理 6 个文件：成功 6 个，失败 0 个"));
      },
      { timeoutMs: 15_000, intervalMs: 300, label: "库整理完成汇总通知写入数据库" },
    );

    await page.goto(`${BASE_URL}/notifications`);
    await page.waitForSelector('[data-testid="btn-mark-all-read"]');
    await waitFor(
      async () => (await page.textContent("body"))?.includes("共处理 6 个文件：成功 6 个，失败 0 个"),
      { label: "通知中心展示库整理处理数量统计" },
    );
    await waitFor(
      async () => (await page.locator("[data-created-at].is-new").count()) >= 1 && (await page.locator('[data-testid="notifications-unread-badge"]').count()) >= 1,
      { label: "通知卡片呈现未读 NEW 标记与侧栏未读角标" },
    );

    await page.click('[data-testid="btn-mark-all-read"]');
    await page.waitForSelector('[data-testid="mark-all-read-status"]');
    await waitFor(
      async () => (await page.locator("[data-created-at].is-new").count()) === 0 && (await page.locator('[data-testid="notifications-unread-badge"]').count()) === 0,
      { label: "一键已读后立即清除所有 NEW 标记与未读红点" },
    );

    await page.reload();
    await page.waitForSelector('[data-testid="btn-mark-all-read"]');
    await waitFor(
      async () => (await page.textContent("body"))?.includes("共处理 6 个文件：成功 6 个，失败 0 个"),
      { label: "刷新后通知列表重新加载完成" },
    );
    assert((await page.locator("[data-created-at].is-new").count()) === 0, "刷新后通知页不应再恢复 NEW 未读标记");
    assert((await page.locator('[data-testid="notifications-unread-badge"]').count()) === 0, "刷新后侧边栏未读角标应保持清零状态");

    assert(serverErrors.length === 0, `服务端出现 4xx/5xx 响应: ${serverErrors.join(" | ")}`);
    assert(pageErrors.length === 0, `浏览器存在未捕获异常: ${pageErrors.join(" | ")}`);
    assert(consoleErrors.length === 0, `浏览器存在控制台报错: ${consoleErrors.join(" | ")}`);

    // 场景 10：.rmvb 老剧扫库 -> 自动识别 -> 入库 -> 进程内 Worker 自动整理保留 .rmvb 与中文字幕
    const rmvbState = readFakeState(statePath);
    rmvbState.items.push(
      { fileId: "dir-ds9", parentId: "dir-tv", name: "星际迷航：深空九号 (1993) {tmdb-580}", isDirectory: true, sizeBytes: null },
      { fileId: "dir-ds9-s3", parentId: "dir-ds9", name: "Season 03", isDirectory: true, sizeBytes: null },
      { fileId: "file-ds9-rmvb", parentId: "dir-ds9-s3", name: "S03E12.rmvb", isDirectory: false, sizeBytes: 203_300_000 },
      { fileId: "file-ds9-sub", parentId: "dir-ds9-s3", name: "S03E12.zh-Hans.srt", isDirectory: false, sizeBytes: 42_000 },
    );
    writeFakeState(statePath, rmvbState);

    const rmvbScanId = "scan-rmvb-e2e";
    await scanStore.createTask({
      taskId: rmvbScanId,
      scope,
      configuration: breakerConfig,
      roots: breakerConfig.sourceRoots,
      now: new Date().toISOString(),
    });
    await scanDriver.resume(scope, rmvbScanId);
    await scanDriver.waitForIdle(scope, rmvbScanId);

    const idService = new IdentificationService({
      pool,
      scanStore,
      identificationStore: idStore,
      libraryStore,
      tmdb: {
        async search(query) {
          if (query.includes("深空九号")) {
            return [{
              tmdbId: 580,
              mediaType: "tv",
              title: "星际迷航：深空九号",
              originalTitle: "Star Trek: Deep Space Nine",
              year: 1993,
              reason: "TMDB",
            }];
          }
          return [];
        },
        async getTitle(tmdbId, mediaType) {
          if (tmdbId === 580 && mediaType === "tv") {
            return {
              id: 580,
              mediaType: "tv",
              title: "星际迷航：深空九号",
              originalTitle: "Star Trek: Deep Space Nine",
              year: 1993,
              overview: "Deep Space Nine",
              posterPath: null,
              backdropPath: null,
              originCountries: ["US"],
              genreIds: [10765],
              seasons: [{ seasonNumber: 3, episodeCount: 26 }],
            };
          }
          throw new Error(`unexpected TMDB title lookup ${mediaType}:${tmdbId}`);
        },
        async getSeason(tmdbId, seasonNo) {
          if (tmdbId === 580 && seasonNo === 3) {
            return [{ episodeNumber: 12, airDate: "1995-01-09", title: "Past Tense, Part II" }];
          }
          return [];
        },
      },
    });
    await idService.enqueueForScan(scope, rmvbScanId);
    await idService.drainPending(scope, 10);

    const rmvbResults = await idStore.listResults(scope, rmvbScanId, { limit: 200 });
    const rmvbResult = rmvbResults.find((item) => item.fileId === "file-ds9-rmvb");
    assert(rmvbResult?.status === "confirmed" && rmvbResult.importStatus === "imported", `S03E12.rmvb 应自动识别并入库，实际 status=${rmvbResult?.status} importStatus=${rmvbResult?.importStatus}`);

    const rmvbPlanInput = await orgStore.derivePlanInput(scope, rmvbScanId, {
      fileIds: ["file-ds9-rmvb"],
      limit: 10,
      operationKey: "e2e-rmvb-org",
    });
    await organizer.plan({ ...rmvbPlanInput, operationKey: "e2e-rmvb-org" });
    await orgStore.requestExecution(scope, rmvbScanId, "e2e-rmvb-org", new Date().toISOString());

    await waitFor(
      async () => {
        const plan = await orgStore.get(scope, rmvbScanId, "e2e-rmvb-org");
        return plan?.status === "completed";
      },
      { timeoutMs: 30_000, intervalMs: 500, label: "后台 Worker 自动完成 .rmvb 与字幕整理" },
    );
    const stAfterRmvb = readFakeState(statePath);
    const landedRmvb = stAfterRmvb.items.find((item) => item.fileId === "file-ds9-rmvb");
    const landedSub = stAfterRmvb.items.find((item) => item.fileId === "file-ds9-sub");
    assert(landedRmvb?.name === "星际迷航：深空九号 - S03E12.rmvb", `整理后应保留 .rmvb 扩展名，实际为 ${landedRmvb?.name}`);
    assert(landedSub?.name === "星际迷航：深空九号 - S03E12.zh-Hans.srt", `整理后字幕应随 .rmvb 配对，实际为 ${landedSub?.name}`);

    await page.goto(`${BASE_URL}/library/manage`);
    await page.waitForSelector('[data-testid="btn-refresh-history"]');
    await waitFor(
      async () => (await page.textContent("body"))?.includes("星际迷航：深空九号 - S03E12.rmvb"),
      { label: "页面整理记录展示已完成整理的 .rmvb 文件" },
    );

    // 场景 11：过时僵尸整理计划由后台 Worker 自动退场 + 「重试失败项」跳过过期计划且绝不锁死新建按钮
    const staleTaskId = "scan-stale-e2e";
    const staleFileId = "file-stale-moved";
    const staleTs = new Date(Date.now() - 60_000).toISOString();
    await scanStore.createTask({
      taskId: staleTaskId,
      scope,
      configuration: breakerConfig,
      roots: breakerConfig.sourceRoots,
      now: staleTs,
    });
    await scanStore.claimTask(scope, staleTaskId, "stale-lease", staleTs, new Date(Date.now() + 60_000).toISOString());
    await pool.query(
      "INSERT INTO library_scan_directories(account_id,connected_storage_id,task_id,directory_id,parent_directory_id,path,next_page,status) VALUES($1,$2,$3,'dir-stale-old','dir-movies','电影/旧位置',0,'done') ON CONFLICT DO NOTHING",
      [ACCOUNT_ID, STORAGE_ID, staleTaskId],
    );
    await pool.query(
      "INSERT INTO library_scan_files(account_id,connected_storage_id,file_id,parent_directory_id,name,is_directory,path) VALUES($1,$2,$3,'dir-stale-old','StaleFilm (2020).mkv',false,'电影/旧位置/StaleFilm (2020).mkv') ON CONFLICT DO NOTHING",
      [ACCOUNT_ID, STORAGE_ID, staleFileId],
    );
    await pool.query(
      "INSERT INTO library_scan_task_files(account_id,connected_storage_id,task_id,file_id,parent_directory_id,name,is_directory,path) VALUES($1,$2,$3,$4,'dir-stale-old','StaleFilm (2020).mkv',false,'电影/旧位置/StaleFilm (2020).mkv') ON CONFLICT DO NOTHING",
      [ACCOUNT_ID, STORAGE_ID, staleTaskId, staleFileId],
    );
    await scanStore.finishTask({
      scope,
      taskId: staleTaskId,
      leaseId: "stale-lease",
      status: "completed",
      now: staleTs,
    });
    await pool.query(
      "INSERT INTO library_identification_jobs(account_id,connected_storage_id,task_id,status,attempts,created_at,updated_at) VALUES($1,$2,$3,'completed',1,$4,$4) ON CONFLICT DO NOTHING",
      [ACCOUNT_ID, STORAGE_ID, staleTaskId, staleTs],
    );
    await pool.query(
      "INSERT INTO library_scan_identifications(account_id,connected_storage_id,task_id,file_id,status,reason,evidence,candidates,media_type,tmdb_id,season_number,episode_codes,import_status,manual,updated_at) VALUES($1,$2,$3,$4,'confirmed','历史已完成识别','[]'::jsonb,'[]'::jsonb,'movie',77701,1,'[\"S01E01\"]'::jsonb,'imported',false,$5) ON CONFLICT DO NOTHING",
      [ACCOUNT_ID, STORAGE_ID, staleTaskId, staleFileId, staleTs],
    );
    await libraryStore.importExistingMedia({
      accountId: ACCOUNT_ID,
      connectedStorageId: STORAGE_ID,
      title: {
        id: "tmdb_movie_77701",
        tmdbId: 77701,
        type: "movie",
        title: "过时测试影片",
        originalTitle: "StaleFilm",
        year: 2020,
        aliases: [],
      },
      season: {
        id: "tmdb_movie_77701_movie",
        mediaTitleId: "tmdb_movie_77701",
        seasonNumber: 1,
        status: "active",
        qualityPreference: "",
        storageDirectoryId: "dir-movies",
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "unknown",
      },
      episodes: [],
      files: [{ fileId: staleFileId, parentDirectoryId: "dir-stale-old", episodeCode: "S01E01" }],
      directories: [{ directoryId: "dir-movies", parentDirectoryId: null }],
      now: staleTs,
    });
    const stalePlanInput = await orgStore.derivePlanInput(scope, staleTaskId, {
      fileIds: [staleFileId],
      limit: 5,
      operationKey: "org-stale-e2e",
    });
    await organizer.plan(stalePlanInput);
    // 模拟另一个后续任务已移动该文件并更新了 binding 目录，同时强制把旧计划标为 planned + execute_requested=true 复现线上死循环。
    await pool.query(
      "INSERT INTO library_directory_bindings(account_id,connected_storage_id,directory_id,parent_directory_id,media_title_id,tracked_season_id,media_type,tmdb_id,season_number,exclusive,bound_at) VALUES($1,$2,'dir-stale-moved-target','dir-movies','tmdb_movie_77701','tmdb_movie_77701_movie','movie',77701,1,false,$3) ON CONFLICT DO NOTHING",
      [ACCOUNT_ID, STORAGE_ID, staleTs],
    );
    await pool.query(
      "UPDATE library_file_bindings SET parent_directory_id='dir-stale-moved-target' WHERE account_id=$1 AND connected_storage_id=$2 AND file_id=$3",
      [ACCOUNT_ID, STORAGE_ID, staleFileId],
    );
    await orgStore.requestExecution(scope, staleTaskId, "org-stale-e2e", new Date().toISOString());

    await waitFor(
      async () => {
        const plan = await orgStore.get(scope, staleTaskId, "org-stale-e2e");
        return plan?.status === "failed" && plan.executeRequested === false;
      },
      { timeoutMs: 20_000, intervalMs: 400, label: "过时整理计划被后台 Worker 自动退场" },
    );
    const abandonedPlan = await orgStore.get(scope, staleTaskId, "org-stale-e2e");
    assert(
      abandonedPlan?.operations.some((op) => (op.error ?? "").includes("与F02导入绑定不一致")),
      `过时计划应由授权校验失败触发自动退场，实际操作错误为 ${JSON.stringify(abandonedPlan?.operations.map((op) => ({ status: op.status, error: op.error })))}`,
    );

    await page.reload();
    await page.waitForSelector('[data-testid="btn-start-scan"]');
    assert(!(await page.isDisabled('[data-testid="btn-start-scan"]')), "过时计划退场后「开始单次整理」按钮不得卡死在禁用状态");

    const retryRes = await page.request.post(`${BASE_URL}/api/library/organization-history`, {
      headers: { origin: BASE_URL },
      data: { storageId: STORAGE_ID, action: "retry_failed" },
    });
    assert(retryRes.status() === 200, `重试失败项接口应返回 200，实际 ${retryRes.status()}`);
    const retryBody = await retryRes.json();
    assert(retryBody.skippedStalePlans >= 1 && retryBody.retriedPlans === 0, `重试失败项应跳过过时僵尸计划，实际为 ${JSON.stringify(retryBody)}`);
    const staleAfterRetry = await orgStore.get(scope, staleTaskId, "org-stale-e2e");
    assert(staleAfterRetry?.executeRequested === false, "重试失败项不得重新激活已过时的整理计划");

    // 场景 12：核心页面导航与基础接口巡检
    for (const routeCheck of [
      { path: "/", expectText: "搜索" },
      { path: "/?tab=library", expectText: "沙丘" },
      { path: "/activity", expectText: "活动" },
      { path: "/notifications", expectText: "通知" },
      { path: "/system", expectText: "PostgreSQL" },
      { path: "/settings", expectText: "设置" },
    ]) {
      await page.goto(`${BASE_URL}${routeCheck.path}`, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await waitFor(
        async () => (await page.textContent("body"))?.includes(routeCheck.expectText),
        { timeoutMs: 20_000, label: `页面 ${routeCheck.path} 渲染核心内容` },
      );
    }

    const healthRes = await page.request.get(`${BASE_URL}/api/health`);
    assert(healthRes.status() === 200, `/api/health 应返回 200，实际为 ${healthRes.status()}`);
    const sysRes = await page.request.get(`${BASE_URL}/api/system/info`);
    assert(sysRes.status() === 200, `/api/system/info 应返回 200，实际为 ${sysRes.status()}`);
    const mediaApiRes = await page.request.get(`${BASE_URL}/api/library/media`);
    assert(mediaApiRes.status() === 200, `/api/library/media 应返回 200，实际为 ${mediaApiRes.status()}`);
    const ds9MediaRes = await page.request.get(`${BASE_URL}/api/library/media?search=${encodeURIComponent("深空九号")}`);
    assert(ds9MediaRes.status() === 200, `/api/library/media 搜索应返回 200，实际为 ${ds9MediaRes.status()}`);
    const ds9MediaBody = await ds9MediaRes.json();
    assert(
      Array.isArray(ds9MediaBody.items) && ds9MediaBody.items.some((item) => item.tmdbId === 580),
      `媒体库查询接口应能检索到 .rmvb 入库作品深空九号 (tmdbId=580)，实际为 ${JSON.stringify(ds9MediaBody)}`,
    );
    const badImgRes = await page.request.get(`${BASE_URL}/api/tmdb/image/w999/bad.svg`);
    assert(badImgRes.status() === 400, `非法 TMDB 图片尺寸应被拦截返回 400，实际为 ${badImgRes.status()}`);

    assert(serverErrors.length === 0, `服务端出现 4xx/5xx 响应: ${serverErrors.join(" | ")}`);
    assert(pageErrors.length === 0, `浏览器存在未捕获异常: ${pageErrors.join(" | ")}`);
    assert(consoleErrors.length === 0, `浏览器存在控制台报错: ${consoleErrors.join(" | ")}`);
    const unexpectedDrainErrors = serverLogs.join("").match(/drain failed for storage/gu) ?? [];
    assert(unexpectedDrainErrors.length === 0, `服务端出现未收敛的整理死循环错误日志: ${unexpectedDrainErrors.length}`);

    console.log("[E2E] 5/6 全部 12 大全链路业务场景、无头按钮与真库状态断言通过！");
  } catch (error) {
    console.error("[E2E-DEBUG] serverErrors=", JSON.stringify(serverErrors));
    console.error("[E2E-DEBUG] consoleErrors=", JSON.stringify(consoleErrors));
    console.error("[E2E-DEBUG] pageErrors=", JSON.stringify(pageErrors));
    if (pool) {
      const safeQuery = async (sql) => {
        try {
          return await pool.query(sql);
        } catch (err) {
          console.error(`[E2E-DEBUG] SQL error (${sql}):`, err instanceof Error ? err.message : String(err));
          return { rows: [] };
        }
      };
      const idx = await safeQuery("SELECT * FROM library_organized_index");
      const plans = await safeQuery("SELECT * FROM library_organization_plans ORDER BY updated_at DESC LIMIT 5");
      const ops = await safeQuery("SELECT * FROM library_organization_operations ORDER BY updated_at DESC LIMIT 8");
      const scans = await safeQuery("SELECT task_id, config_id, status, updated_at FROM library_scan_tasks ORDER BY updated_at DESC LIMIT 6");
      const idJobs = await safeQuery("SELECT task_id, status, updated_at FROM library_identification_jobs ORDER BY updated_at DESC LIMIT 6");
      const autoTasks = await safeQuery("SELECT task_id, status, updated_at FROM library_auto_organization_tasks ORDER BY updated_at DESC LIMIT 6");
      console.error("[E2E-DEBUG] scans=", JSON.stringify(scans.rows));
      console.error("[E2E-DEBUG] idJobs=", JSON.stringify(idJobs.rows));
      console.error("[E2E-DEBUG] autoTasks=", JSON.stringify(autoTasks.rows));
      console.error("[E2E-DEBUG] index=", JSON.stringify(idx.rows));
      console.error("[E2E-DEBUG] plans=", JSON.stringify(plans.rows));
      console.error("[E2E-DEBUG] ops=", JSON.stringify(ops.rows));
    }
    try {
      const topBarText = await page?.locator('[data-testid="btn-start-scan"]').innerText().catch(() => "");
      const stopTopCount = await page?.locator('[data-testid="btn-stop-organize-top"]').count().catch(() => -1);
      const stopHistCount = await page?.locator('[data-testid="btn-stop-organize-history"]').count().catch(() => -1);
      console.error("[E2E-DEBUG] uiButtons=", JSON.stringify({ topBarText, stopTopCount, stopHistCount }));
    } catch { /* ignore */ }
    try {
      const driftText = await page?.locator('[data-testid="drift-panel"]').innerText().catch(() => "");
      console.error("[E2E-DEBUG] driftPanel=", JSON.stringify(driftText));
    } catch { /* ignore */ }
    try {
      console.error("[E2E-DEBUG] fakeFile=", JSON.stringify(readFileSync(statePath, "utf8")));
    } catch { /* ignore */ }
    if (serverLogs.length > 0) {
      const api500Lines = serverLogs
        .join("")
        .split(/\r?\n/u)
        .filter((line) => line.includes("[library-api]") || line.includes("Error:"));
      if (api500Lines.length > 0) {
        console.error("[E2E-DEBUG] serverErrorLines=", api500Lines.slice(-30).join("\n"));
      }
      console.error("[E2E-DEBUG] serverLogsTail=", serverLogs.slice(-40).join(""));
    }
    throw error;
  } finally {
    console.log("[E2E] 6/6 清理临时进程、假盘文件与 WSL Docker 容器...");
    await browser?.close().catch(() => undefined);
    await killProcessTree(webProcess?.pid);
    await pool?.end().catch(() => undefined);
    await adminPool?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
    await adminPool?.end().catch(() => undefined);
    await runCmd("wsl", ["-e", "bash", "-lc", `docker rm -f ${PG_CONTAINER} 2>/dev/null || true`]).catch(() => undefined);
    await killProcessTree(wslKeepAlive?.pid);
    rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
