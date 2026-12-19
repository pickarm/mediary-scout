import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { hashPassword } from "../packages/workflow/dist/auth/password.js";
import { getStorageBrand } from "../packages/workflow/dist/storage-brands.js";
import { initializeWorkflowPostgresSchema } from "../packages/workflow/dist/postgres.js";
import { createFileBackedFakeStorageExecutor } from "../packages/workflow/dist/fakes.js";
import {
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
const STANDALONE_ENTRY = path.resolve(process.cwd(), "apps/web/.next/standalone/apps/web/server.js");
const STANDALONE_CWD = path.resolve(process.cwd(), "apps/web/.next/standalone");
const ACCOUNT_ID = "acct_default";
const STORAGE_ID = "cs_e2e_quark";
const USERNAME = "e2e_admin";
const PASSWORD = "E2eTestPass2026!";

const SCENE_CATALOG = [
  { name: "core", label: "核心主链路（配置保存 + .rmvb/字幕全链路整理 + 媒体库检索 + 通知一键已读）" },
  { name: "mutex", label: "防重与停止（活跃任务 409 拦截 + stop 接口置 cancelled 立即释放）" },
  { name: "stale", label: "过时计划退场（来源变更自动失败退场 + retry_failed 跳过防死循环）" },
  { name: "breaker", label: "熔断与重试（连续 5 次失败熔断告警 + retry_failed 完成 6 项重命名）" },
  { name: "drift", label: "篡改漂移（改名检出 + 忽略快照 + 再改名重提 + reorganize 恢复）" },
];

function parseCliArgs(argv) {
  let listOnly = false;
  const requested = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--list" || arg === "-l") {
      listOnly = true;
      continue;
    }
    if (arg === "--scene" || arg === "--only") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`参数 ${arg} 缺少场景名称。可用场景：${SCENE_CATALOG.map((s) => s.name).join(", ")}`);
      }
      requested.push(...next.split(",").map((item) => item.trim()).filter(Boolean));
      i += 1;
      continue;
    }
    if (arg.startsWith("--scene=") || arg.startsWith("--only=")) {
      const raw = arg.slice(arg.indexOf("=") + 1);
      requested.push(...raw.split(",").map((item) => item.trim()).filter(Boolean));
      continue;
    }
    if (!arg.startsWith("-")) {
      requested.push(...arg.split(",").map((item) => item.trim()).filter(Boolean));
      continue;
    }
    throw new Error(`不支持的参数: ${arg}。支持 --list 或 --scene <${SCENE_CATALOG.map((s) => s.name).join("|")}>`);
  }

  if (requested.length === 0 && process.env.E2E_SCENE?.trim()) {
    requested.push(...process.env.E2E_SCENE.split(",").map((item) => item.trim()).filter(Boolean));
  }

  const validNames = new Set(SCENE_CATALOG.map((item) => item.name));
  const selected = [];
  for (const name of requested) {
    if (!validNames.has(name)) {
      throw new Error(`未知场景「${name}」，可选场景：${SCENE_CATALOG.map((s) => s.name).join(", ")}（可使用 --list 查看说明）`);
    }
    if (!selected.includes(name)) selected.push(name);
  }

  return {
    listOnly,
    scenes: selected.length > 0 ? selected : SCENE_CATALOG.map((item) => item.name),
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(`断言失败: ${message}`);
}

async function waitFor(fn, { timeoutMs = 30_000, intervalMs = 400, label = "条件" } = {}) {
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
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.listOnly) {
    console.log("可用验证场景（可通过 --scene <名称> 单独运行）：");
    for (const scene of SCENE_CATALOG) {
      console.log(`  - ${scene.name.padEnd(8)} ${scene.label}`);
    }
    return;
  }

  if (!existsSync(STANDALONE_ENTRY)) {
    throw new Error(`未检测到生产运行包 ${STANDALONE_ENTRY}，请先执行 npm run build:web 完成打包后再启动验收。`);
  }

  const totalStartAt = Date.now();
  const workDir = mkdtempSync(path.join(tmpdir(), "mediary-e2e-"));
  const statePath = path.join(workDir, "fake-drive.json");
  const dbName = `mediary_e2e_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const adminUrl = `postgres://postgres:postgres@127.0.0.1:${PG_PORT}/postgres`;
  const appDbUrl = `postgres://postgres:postgres@127.0.0.1:${PG_PORT}/${dbName}`;

  let adminPool = null;
  let pool = null;
  let webProcess = null;
  let wslKeepAlive = null;
  let currentStep = "初始化";
  let sessionCookie = "";
  const serverLogs = [];

  const apiFetch = async (urlPath, { method = "GET", body, auth = true } = {}) => {
    const headers = {};
    if (auth && sessionCookie) headers.cookie = sessionCookie;
    if (method !== "GET" && method !== "HEAD") headers.origin = BASE_URL;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${BASE_URL}${urlPath}`, {
      method,
      headers,
      redirect: "manual",
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, text, json };
  };

  try {
    currentStep = "启动 WSL PostgreSQL 18.6 容器";
    console.log(`[启动] 1/5 启动本机 WSL PostgreSQL 18.6 容器 (${PG_CONTAINER}:${PG_PORT})...`);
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
      { timeoutMs: 30_000, intervalMs: 500, label: "PostgreSQL 18.6 容器连通" },
    );

    await adminPool.query(`CREATE DATABASE ${dbName}`);
    pool = new pg.Pool({ connectionString: appDbUrl });
    pool.on("error", () => {});
    currentStep = "初始化数据库架构与演练测试盘";
    console.log(`[启动] 2/5 数据库连通正常 (${dbName})，正在初始化架构与演练测试盘...`);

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

    writeFakeState(statePath, {
      items: [
        { fileId: "dir-movies", parentId: "dir-root", name: "电影", isDirectory: true, sizeBytes: null },
        { fileId: "dir-tv", parentId: "dir-root", name: "剧集", isDirectory: true, sizeBytes: null },
      ],
    });

    const scope = { accountId: ACCOUNT_ID, connectedStorageId: STORAGE_ID };
    const fakeExecutor = createFileBackedFakeStorageExecutor(statePath);
    const scanDriver = new LibraryScanner({ store: scanStore, reader: createStorageDirectoryReader(fakeExecutor), concurrency: 3 });
    const organizer = new LibraryOrganizer({ store: orgStore, storage: createStorageOrganizationStorage(fakeExecutor) });

    currentStep = "启动真实生产 Web 服务 (standalone)";
    console.log(`[启动] 3/5 以生产模式启动独立服务 (${STANDALONE_ENTRY}, port=${WEB_PORT}, adapter=fake)...`);
    let earlyExitInfo = null;
    webProcess = spawn(process.execPath, [STANDALONE_ENTRY], {
      cwd: STANDALONE_CWD,
      env: {
        ...process.env,
        NODE_ENV: "production",
        HOSTNAME: "127.0.0.1",
        PORT: String(WEB_PORT),
        MEDIA_TRACK_POSTGRES_URL: appDbUrl,
        MEDIA_TRACK_STORAGE_ADAPTER: "fake",
        MEDIA_TRACK_FAKE_STORAGE_STATE_PATH: statePath,
        MEDIA_TRACK_INPROCESS_WORKER: "1",
        MEDIA_TRACK_MULTI_USER: "1",
        MEDIA_TRACK_SESSION_SECRET: "e2e-local-debug-secret-key-2026",
        MEDIA_TRACK_LIBRARY_ORGANIZATION_WORKER_POLL_MS: "1000",
        MEDIA_TRACK_LIBRARY_SCAN_WORKER_POLL_MS: "2000",
        MEDIA_TRACK_LIBRARY_AUTO_ORGANIZATION_WORKER_POLL_MS: "2000",
        REDIS_URL: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    webProcess.stdout?.on("data", (chunk) => serverLogs.push(String(chunk)));
    webProcess.stderr?.on("data", (chunk) => serverLogs.push(String(chunk)));
    webProcess.once("exit", (code, signal) => {
      earlyExitInfo = `code=${code ?? "null"} signal=${signal ?? "null"}`;
    });

    currentStep = "检查 /api/health 就绪探针";
    await waitFor(
      async () => {
        if (earlyExitInfo) throw new Error(`生产服务提前退出 (${earlyExitInfo})`);
        const res = await fetch(`${BASE_URL}/api/health`);
        if (!res.ok) return false;
        const data = await res.json();
        return data?.status === "ok";
      },
      { timeoutMs: 25_000, intervalMs: 300, label: "生产服务 /api/health 就绪" },
    );
    console.log("[启动] 4/5 服务启动成功，/api/health 返回 200 ok；正在校验鉴权门禁与登录...");

    currentStep = "校验未登录拦截与真实登录会话";
    const unauthRes = await apiFetch("/api/library/media", { auth: false });
    const redirectLocation = unauthRes.headers.get("location") ?? "";
    assert(
      unauthRes.status === 401 || (unauthRes.status === 307 && redirectLocation.includes("/login")),
      `未登录访问 /api/library/media 应拦截（401 或 307 跳转 /login），实际为 status=${unauthRes.status} location=${redirectLocation}`,
    );

    const loginRes = await apiFetch("/api/auth/login", {
      method: "POST",
      auth: false,
      body: { username: USERNAME, password: PASSWORD },
    });
    assert(loginRes.status === 200 && loginRes.json?.ok === true, `登录接口应返回 200 ok，实际为 ${loginRes.status}: ${loginRes.text}`);
    const setCookies = typeof loginRes.headers.getSetCookie === "function" ? loginRes.headers.getSetCookie() : [];
    const sessionPair = setCookies.map((item) => item.split(";")[0]).find((item) => item.startsWith("mt_session="));
    assert(Boolean(sessionPair), `登录后未收到 mt_session Cookie，响应头为 ${JSON.stringify(setCookies)}`);
    sessionCookie = sessionPair;

    const sysInfoRes = await apiFetch("/api/system/info");
    assert(
      sysInfoRes.status === 200 && sysInfoRes.json?.database?.status === "connected",
      `系统信息接口应确认 PG 已连通，实际为 ${sysInfoRes.status}: ${sysInfoRes.text}`,
    );
    console.log(`[启动] 5/5 登录与系统检查就绪，即将执行场景：[${cli.scenes.join(", ")}]`);

    const ensureBaseConfig = async (configId = "cfg-e2e-base", { autoOrganize = false, organizeConcurrency = 3 } = {}) => {
      const existing = await scanStore.getConfiguration(scope, configId);
      if (existing) return existing;
      const res = await apiFetch("/api/library/configurations", {
        method: "POST",
        body: {
          storageId: STORAGE_ID,
          configId,
          useDefaultLibraryDirectories: true,
          mediaKind: "mixed",
          dailyScheduleEnabled: false,
          autoOrganize,
          organizeConcurrency,
          templates: DEFAULT_NAMING_TEMPLATES,
        },
      });
      assert(res.status === 201 && res.json?.item?.configId === configId, `保存基础配置失败: status=${res.status} body=${res.text}`);
      return res.json.item;
    };

    const sceneRunners = {
      async core() {
        const cfg = await ensureBaseConfig("cfg-e2e-core", { autoOrganize: false, organizeConcurrency: 5 });
        const listCfgRes = await apiFetch(`/api/library/configurations?storageId=${encodeURIComponent(STORAGE_ID)}`);
        assert(
          listCfgRes.status === 200 && listCfgRes.json?.items?.some((item) => item.configId === cfg.configId && item.organizeConcurrency === 5),
          `配置查询接口应返回已保存配置，实际为 ${listCfgRes.status}: ${listCfgRes.text}`,
        );

        const st = readFakeState(statePath);
        st.items.push(
          { fileId: "dir-ds9", parentId: "dir-tv", name: "星际迷航：深空九号 (1993) {tmdb-580}", isDirectory: true, sizeBytes: null },
          { fileId: "dir-ds9-s3", parentId: "dir-ds9", name: "Season 03", isDirectory: true, sizeBytes: null },
          { fileId: "file-ds9-rmvb", parentId: "dir-ds9-s3", name: "S03E12.rmvb", isDirectory: false, sizeBytes: 203_300_000 },
          { fileId: "file-ds9-sub", parentId: "dir-ds9-s3", name: "S03E12.zh-Hans.srt", isDirectory: false, sizeBytes: 42_000 },
        );
        writeFakeState(statePath, st);

        const taskId = "scan-core-rmvb";
        await scanStore.createTask({ taskId, scope, configuration: cfg, roots: cfg.sourceRoots, now: new Date().toISOString() });
        await scanDriver.resume(scope, taskId);
        await scanDriver.waitForIdle(scope, taskId);

        const idService = new IdentificationService({
          pool,
          scanStore,
          identificationStore: idStore,
          libraryStore,
          tmdb: {
            async search(query) {
              return query.includes("深空九号")
                ? [{ tmdbId: 580, mediaType: "tv", title: "星际迷航：深空九号", originalTitle: "Star Trek: Deep Space Nine", year: 1993, reason: "TMDB" }]
                : [];
            },
            async getTitle(tmdbId, mediaType) {
              assert(tmdbId === 580 && mediaType === "tv", `意外的 TMDB 详情请求 ${mediaType}:${tmdbId}`);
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
            },
            async getSeason(tmdbId, seasonNo) {
              return tmdbId === 580 && seasonNo === 3
                ? [{ episodeNumber: 12, airDate: "1995-01-09", title: "Past Tense, Part II" }]
                : [];
            },
          },
        });
        await idService.enqueueForScan(scope, taskId);
        await idService.drainPending(scope, 10);

        const idResults = await idStore.listResults(scope, taskId, { limit: 100 });
        const rmvbItem = idResults.find((item) => item.fileId === "file-ds9-rmvb");
        assert(
          rmvbItem?.status === "confirmed" && rmvbItem.importStatus === "imported",
          `S03E12.rmvb 应自动识别并入库，实际 status=${rmvbItem?.status} importStatus=${rmvbItem?.importStatus}`,
        );

        const planInput = await orgStore.derivePlanInput(scope, taskId, { fileIds: ["file-ds9-rmvb"], limit: 10, operationKey: "op-core-rmvb" });
        await organizer.plan({ ...planInput, operationKey: "op-core-rmvb" });
        await orgStore.requestExecution(scope, taskId, "op-core-rmvb", new Date().toISOString());

        await waitFor(
          async () => (await orgStore.get(scope, taskId, "op-core-rmvb"))?.status === "completed",
          { timeoutMs: 25_000, intervalMs: 300, label: "后台 Worker 完成 .rmvb 与字幕整理" },
        );

        const stAfter = readFakeState(statePath);
        const landedRmvb = stAfter.items.find((item) => item.fileId === "file-ds9-rmvb");
        const landedSub = stAfter.items.find((item) => item.fileId === "file-ds9-sub");
        assert(landedRmvb?.name === "星际迷航：深空九号 - S03E12.rmvb", `整理后应保留 .rmvb 扩展名，实际为 ${landedRmvb?.name}`);
        assert(landedSub?.name === "星际迷航：深空九号 - S03E12.zh-Hans.srt", `字幕应随视频配对，实际为 ${landedSub?.name}`);

        const mediaRes = await apiFetch(`/api/library/media?search=${encodeURIComponent("深空九号")}`);
        assert(
          mediaRes.status === 200 && mediaRes.json?.items?.some((item) => item.tmdbId === 580),
          `媒体库检索接口应能查到已入库作品 (tmdbId=580)，实际为 ${mediaRes.status}: ${mediaRes.text}`,
        );

        await waitFor(
          async () => {
            const res = await pool.query("SELECT payload->>'body' AS body FROM notifications WHERE id LIKE 'lib_org_scan-core-rmvb%'");
            return res.rows.some((row) => String(row.body ?? "").includes("共处理 2 个文件：成功 2 个，失败 0 个"));
          },
          { timeoutMs: 15_000, intervalMs: 300, label: "库整理汇总通知落库" },
        );

        const metaBefore = await apiFetch("/api/notifications/meta");
        assert(metaBefore.status === 200 && Array.isArray(metaBefore.json?.createdAts) && metaBefore.json.createdAts.length >= 1, `应查到未读通知时间戳，实际为 ${metaBefore.text}`);
        const readAllRes = await apiFetch("/api/notifications/read-all", { method: "POST", body: {} });
        assert(readAllRes.status === 200 && readAllRes.json?.ok === true, `一键已读接口失败: ${readAllRes.status} ${readAllRes.text}`);
        const metaAfter = await apiFetch("/api/notifications/meta");
        assert(
          metaAfter.status === 200 && metaAfter.json?.lastSeen >= metaBefore.json.createdAts[0],
          `一键已读水位应大于等于最新通知时间，实际 metaAfter=${metaAfter.text}`,
        );

        const srmPath = path.resolve(process.cwd(), "apps/web/.next/server/server-reference-manifest.json");
        const srm = JSON.parse(readFileSync(srmPath, "utf8"));
        const saveLlmActionEntry = Object.entries(srm.node ?? {}).find(
          ([, info]) => info?.exportedName === "saveLlmConfigAction",
        );
        assert(Boolean(saveLlmActionEntry?.[0]), "未在 server-reference-manifest.json 中找到 saveLlmConfigAction");
        const saveLlmActionId = saveLlmActionEntry[0];
        const saveLlmRes = await fetch(`${BASE_URL}/settings?tab=services`, {
          method: "POST",
          redirect: "manual",
          headers: {
            cookie: sessionCookie,
            origin: BASE_URL,
            accept: "text/x-component",
            "content-type": "text/plain;charset=UTF-8",
            "next-action": saveLlmActionId,
          },
          body: JSON.stringify([{ baseURL: "https://e2e-llm.invalid/v1", modelId: "e2e-test-model", apiKey: "" }]),
        });
        const saveLlmBody = await saveLlmRes.text();
        assert(
          saveLlmRes.status === 200 && saveLlmBody.includes('"success":true') && !saveLlmBody.includes("1:E{"),
          `/settings saveLlmConfigAction 应返回 200 且 success=true，实际 status=${saveLlmRes.status} body=${saveLlmBody}`,
        );
        const llmSettingsRes = await pool.query(
          "SELECT key, value FROM account_settings WHERE account_id = $1 AND key = ANY($2::text[])",
          [ACCOUNT_ID, ["llm_base_url", "llm_model_id"]],
        );
        const llmSettings = Object.fromEntries(llmSettingsRes.rows.map((row) => [row.key, row.value]));
        assert(
          llmSettings.llm_base_url === "https://e2e-llm.invalid/v1" && llmSettings.llm_model_id === "e2e-test-model",
          `saveLlmConfigAction 落库结果不符: ${JSON.stringify(llmSettings)}`,
        );
      },

      async mutex() {
        const cfg = await ensureBaseConfig("cfg-e2e-mutex");
        const holdTaskId = "scan-mutex-hold";
        const now = new Date().toISOString();
        await scanStore.createTask({ taskId: holdTaskId, scope, configuration: cfg, roots: cfg.sourceRoots, now });
        await scanStore.claimTask(scope, holdTaskId, "mutex-lease", now, new Date(Date.now() + 60_000).toISOString());

        const dupRes = await apiFetch("/api/library/scans", {
          method: "POST",
          body: { storageId: STORAGE_ID, configId: cfg.configId },
        });
        assert(dupRes.status === 409, `活跃任务下重复发起扫描应返回 409，实际为 ${dupRes.status}: ${dupRes.text}`);

        const stopRes = await apiFetch("/api/library/organization-history", {
          method: "POST",
          body: { storageId: STORAGE_ID, action: "stop" },
        });
        assert(stopRes.status === 200 && stopRes.json?.stopped === true, `停止接口应成功停止活跃任务，实际为 ${stopRes.status}: ${stopRes.text}`);
        const stoppedTask = await scanStore.getTask(scope, holdTaskId);
        assert(stoppedTask?.status === "cancelled", `停止后扫描任务应转为 cancelled，实际为 ${stoppedTask?.status}`);

        const resumeRes = await apiFetch("/api/library/scans", {
          method: "POST",
          body: { storageId: STORAGE_ID, configId: cfg.configId },
        });
        assert(resumeRes.status === 202, `停止解除阻塞后应能重新发起扫描 (202)，实际为 ${resumeRes.status}: ${resumeRes.text}`);

        await apiFetch("/api/library/organization-history", {
          method: "POST",
          body: { storageId: STORAGE_ID, action: "stop" },
        });
      },

      async stale() {
        const cfg = await ensureBaseConfig("cfg-e2e-stale");
        const staleTaskId = "scan-stale-e2e";
        const staleFileId = "file-stale-moved";
        const staleTs = new Date(Date.now() - 60_000).toISOString();

        await scanStore.createTask({ taskId: staleTaskId, scope, configuration: cfg, roots: cfg.sourceRoots, now: staleTs });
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
        await scanStore.finishTask({ scope, taskId: staleTaskId, leaseId: "stale-lease", status: "completed", now: staleTs });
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
          title: { id: "tmdb_movie_77701", tmdbId: 77701, type: "movie", title: "过时测试影片", originalTitle: "StaleFilm", year: 2020, aliases: [] },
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

        const planInput = await orgStore.derivePlanInput(scope, staleTaskId, { fileIds: [staleFileId], limit: 5, operationKey: "org-stale-e2e" });
        await organizer.plan(planInput);

        await pool.query(
          "INSERT INTO library_directory_bindings(account_id,connected_storage_id,directory_id,parent_directory_id,media_title_id,tracked_season_id,media_type,tmdb_id,season_number,exclusive,bound_at) VALUES($1,$2,'dir-stale-moved-target','dir-movies','tmdb_movie_77701','tmdb_movie_77701_movie','movie',77701,1,false,$3) ON CONFLICT DO NOTHING",
          [ACCOUNT_ID, STORAGE_ID, staleTs],
        );
        await pool.query(
          "UPDATE library_file_bindings SET parent_directory_id='dir-stale-moved-target' WHERE account_id=$1 AND connected_storage_id=$2 AND file_id=$3",
          [ACCOUNT_ID, STORAGE_ID, staleFileId],
        );
        await orgStore.requestExecution(scope, staleTaskId, "org-stale-e2e", new Date().toISOString());

        const abandoned = await waitFor(
          async () => {
            const plan = await orgStore.get(scope, staleTaskId, "org-stale-e2e");
            return plan?.status === "failed" && plan.executeRequested === false ? plan : null;
          },
          { timeoutMs: 20_000, intervalMs: 300, label: "过时计划自动失败退场" },
        );
        assert(
          abandoned.operations.some((op) => (op.error ?? "").includes("与F02导入绑定不一致")),
          `退场操作应记录绑定不一致错误，实际为 ${JSON.stringify(abandoned.operations)}`,
        );

        const retryRes = await apiFetch("/api/library/organization-history", {
          method: "POST",
          body: { storageId: STORAGE_ID, action: "retry_failed" },
        });
        assert(
          retryRes.status === 200 && retryRes.json?.skippedStalePlans >= 1 && retryRes.json?.retriedPlans === 0,
          `retry_failed 应跳过过时计划而非重跑，实际为 ${retryRes.status}: ${retryRes.text}`,
        );
        const loopMatches = serverLogs.join("").match(/drain failed for storage/gu) ?? [];
        assert(loopMatches.length === 0, `服务端不得出现 drain failed for storage 死循环刷屏，实际命中 ${loopMatches.length} 次`);
      },

      async breaker() {
        const cfg = await ensureBaseConfig("cfg-e2e-breaker", { autoOrganize: false, organizeConcurrency: 1 });
        const st = readFakeState(statePath);
        st.items.push({ fileId: "dir-breaker-batch", parentId: "dir-movies", name: "熔断测试批次", isDirectory: true, sizeBytes: null });
        for (let i = 1; i <= 6; i += 1) {
          st.items.push({ fileId: `file-brk-${i}`, parentId: "dir-breaker-batch", name: `BreakerFilm${i}.mkv`, isDirectory: false, sizeBytes: 2048 });
        }
        writeFakeState(statePath, st);

        const taskId = "scan-breaker-batch";
        await scanStore.createTask({ taskId, scope, configuration: cfg, roots: cfg.sourceRoots, now: new Date().toISOString() });
        await scanDriver.resume(scope, taskId);
        await scanDriver.waitForIdle(scope, taskId);

        for (let i = 1; i <= 6; i += 1) {
          const titleId = `tmdb_movie_${9800 + i}`;
          await libraryStore.importExistingMedia({
            accountId: ACCOUNT_ID,
            connectedStorageId: STORAGE_ID,
            title: { id: titleId, tmdbId: 9800 + i, type: "movie", title: `熔断电影${i}`, originalTitle: `BreakerFilm${i}`, year: 2025, aliases: [] },
            season: {
              id: `${titleId}_movie`,
              mediaTitleId: titleId,
              seasonNumber: 1,
              status: "active",
              qualityPreference: "",
              storageDirectoryId: "dir-breaker-batch",
              totalEpisodes: 1,
              latestAiredEpisode: 1,
              latestAiredSource: "unknown",
            },
            episodes: [],
            files: [{ fileId: `file-brk-${i}`, parentDirectoryId: "dir-breaker-batch", episodeCode: "S01E01" }],
            directories: [
              { directoryId: "dir-movies", parentDirectoryId: null },
              { directoryId: "dir-breaker-batch", parentDirectoryId: "dir-movies" },
            ],
            now: new Date().toISOString(),
          });
        }

        const planInput = await orgStore.derivePlanInput(scope, taskId, {
          fileIds: Array.from({ length: 6 }, (_, idx) => `file-brk-${idx + 1}`),
          limit: 10,
          operationKey: "op-breaker-plan",
        });
        await organizer.plan(planInput);

        const faultState = readFakeState(statePath);
        faultState.failWritesRemaining = 10;
        faultState.failErrorMessage = "模拟网盘写入限流 429";
        writeFakeState(statePath, faultState);

        await organizer.execute(scope, taskId, "op-breaker-plan", { concurrency: 1, maxConsecutiveFailures: 5 });

        const historyBefore = await apiFetch(`/api/library/organization-history?storageId=${encodeURIComponent(STORAGE_ID)}`);
        assert(
          historyBefore.status === 200 && historyBefore.json?.activeSummary?.haltNotice?.consecutiveFailures === 5,
          `应产生连续 5 次失败熔断告警，实际为 ${historyBefore.status}: ${historyBefore.text}`,
        );

        const clearState = readFakeState(statePath);
        clearState.failWritesRemaining = 0;
        writeFakeState(statePath, clearState);

        const retryRes = await apiFetch("/api/library/organization-history", {
          method: "POST",
          body: { storageId: STORAGE_ID, action: "retry_failed" },
        });
        assert(retryRes.status === 200 && retryRes.json?.accepted === true, `重试失败项应被接受，实际为 ${retryRes.status}: ${retryRes.text}`);

        await waitFor(
          async () => (await orgStore.get(scope, taskId, "op-breaker-plan"))?.status === "completed",
          { timeoutMs: 25_000, intervalMs: 300, label: "后台 Worker 重试完成 6 项熔断文件" },
        );

        const stAfter = readFakeState(statePath);
        for (let i = 1; i <= 6; i += 1) {
          const item = stAfter.items.find((entry) => entry.fileId === `file-brk-${i}`);
          assert(item?.name === `熔断电影${i} (2025).mkv`, `文件 file-brk-${i} 应重命名为规范名，实际为 ${item?.name}`);
        }
      },

      async drift() {
        const cfg = await ensureBaseConfig("cfg-e2e-drift");
        const st = readFakeState(statePath);
        st.items.push(
          { fileId: "dir-dune", parentId: "dir-movies", name: "沙丘 (2021) [tmdbid=438631]", isDirectory: true, sizeBytes: null },
          { fileId: "file-dune", parentId: "dir-dune", name: "沙丘_手动乱改.mkv", isDirectory: false, sizeBytes: 4096 },
        );
        writeFakeState(statePath, st);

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
          title: { id: duneIdentity.mediaTitleId, tmdbId: 438631, type: "movie", title: "沙丘", originalTitle: "Dune", year: 2021, aliases: [] },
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
          now: new Date().toISOString(),
        });
        await indexStore.upsertOrganized({
          scope,
          fileId: "file-dune",
          parentDirectoryId: "dir-dune",
          targetRootId: "dir-movies",
          organizedName: "沙丘 (2021) - 2160p.DV.mkv",
          organizedRelativePath: "沙丘 (2021) [tmdbid=438631]/沙丘 (2021) - 2160p.DV.mkv",
          templateFingerprint: computeNamingTemplatesFingerprint(DEFAULT_NAMING_TEMPLATES),
          source: "organization",
          identity: duneIdentity,
          now: new Date().toISOString(),
        });

        const reconcileScan = async (scanId) => {
          await scanStore.createTask({ taskId: scanId, scope, configuration: cfg, roots: cfg.sourceRoots, now: new Date().toISOString() });
          await scanDriver.resume(scope, scanId);
          await scanDriver.waitForIdle(scope, scanId);
          return indexStore.reconcileScanTask({ scope, taskId: scanId, now: new Date().toISOString() });
        };

        const rec1 = await reconcileScan("scan-drift-1");
        assert(rec1.drifted === 1, `首次改名应检出 1 条漂移，实际 drifted=${rec1.drifted}`);
        const driftedRes = await apiFetch(`/api/library/organized-index?storageId=${encodeURIComponent(STORAGE_ID)}&status=drifted`);
        assert(
          driftedRes.status === 200 && driftedRes.json?.items?.some((item) => item.fileId === "file-dune"),
          `漂移列表应包含 file-dune，实际为 ${driftedRes.status}: ${driftedRes.text}`,
        );

        const ignoreRes = await apiFetch("/api/library/organized-index", {
          method: "POST",
          body: { storageId: STORAGE_ID, action: "ignore", fileIds: ["file-dune"] },
        });
        assert(ignoreRes.status === 200 && ignoreRes.json?.accepted === true, `忽略漂移接口失败: ${ignoreRes.status} ${ignoreRes.text}`);

        const rec2 = await reconcileScan("scan-drift-2");
        assert(rec2.ignored === 1 && rec2.drifted === 0, `忽略期间再扫不应重复报警，实际 ${JSON.stringify(rec2)}`);

        const stTamper2 = readFakeState(statePath);
        stTamper2.items.find((item) => item.fileId === "file-dune").name = "沙丘_又改了.mkv";
        writeFakeState(statePath, stTamper2);
        const rec3 = await reconcileScan("scan-drift-3");
        assert(rec3.drifted === 1, `二次改名应打破忽略重新提示，实际 ${JSON.stringify(rec3)}`);

        const reorgRes = await apiFetch("/api/library/organized-index", {
          method: "POST",
          body: { storageId: STORAGE_ID, action: "reorganize", fileIds: ["file-dune"] },
        });
        assert(reorgRes.status === 200 && reorgRes.json?.queuedPlans === 1, `按模板重整接口失败: ${reorgRes.status} ${reorgRes.text}`);

        await waitFor(
          async () => readFakeState(statePath).items.find((item) => item.fileId === "file-dune")?.name === "沙丘 (2021) - 2160p.DV.mkv",
          { timeoutMs: 25_000, intervalMs: 300, label: "后台 Worker 无损恢复 2160p.DV 文件名" },
        );
      },
    };

    for (const sceneName of cli.scenes) {
      currentStep = `场景 ${sceneName}`;
      const sceneStart = Date.now();
      console.log(`[场景 开始] ${sceneName}`);
      await sceneRunners[sceneName]();
      const elapsedSec = ((Date.now() - sceneStart) / 1000).toFixed(1);
      console.log(`[场景 通过] ${sceneName} (${elapsedSec}s)`);
    }

    const totalSec = ((Date.now() - totalStartAt) / 1000).toFixed(1);
    console.log(`[验收汇总] 全部 ${cli.scenes.length}/${cli.scenes.length} 个场景通过，总耗时 ${totalSec}s`);
  } catch (error) {
    console.error(`[验收失败] 卡在步骤「${currentStep}」：${error instanceof Error ? error.message : String(error)}`);
    if (serverLogs.length > 0) {
      console.error("[服务端最近日志]\n" + serverLogs.slice(-30).join(""));
    }
    throw error;
  } finally {
    console.log("[清理] 释放临时服务、假盘文件与 WSL Docker 容器...");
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
