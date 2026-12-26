/**
 * 云端过盾与人机验证服务网关（纯 HTTP 客户端，容器内零无头浏览器）。
 *
 * 支持：
 * - Turnstile / 人机验证：自动探测同步网关（/health + /solve）、CapSolver、YesCaptcha、2Captcha（v2 JSON / 经典 in.php）、手动 Cloudflare 令牌；
 * - 云浏览器 / 页面过盾：FlareSolverr / Byparr（/v1）、Browserless（/content）、自定义 HTTP 抓取代理；
 * - 静态 cf_clearance Cookie + User-Agent 透传。
 */

import {
  DEFAULT_CLOUD_SOLVER_CONFIG,
  defaultTurnstileEndpoint,
  defaultTurnstileTaskType,
  isCloudflareChallenge,
  normalizeCloudSolverConfig,
  sanitizeCloudSolverError,
  validateCloudServiceUrl,
  type CloudPageSolveResult,
  type CloudSolverConfig,
  type CloudSolverCookie,
  type CloudSolverProbeResult,
} from "./types.js";

export interface CloudSolverHttpResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  text(): Promise<string>;
}

export type CloudSolverFetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect?: RequestRedirect;
    signal?: AbortSignal;
  },
) => Promise<CloudSolverHttpResponse>;

export interface CloudChallengeGatewayOptions {
  config?: Partial<CloudSolverConfig> | null;
  fetchFn?: CloudSolverFetchFn;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
}

export class CloudSolverError extends Error {
  readonly code: string;

  constructor(message: string, code = "cloud_solver_error") {
    super(message);
    this.name = "CloudSolverError";
    this.code = code;
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function joinEndpointPath(baseUrl: string, suffix: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  const normalizedSuffix = suffix.startsWith("/") ? suffix : `/${suffix}`;
  if (clean.toLowerCase().endsWith(normalizedSuffix.toLowerCase())) {
    return clean;
  }
  return `${clean}${normalizedSuffix}`;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeCookiesList(raw: unknown): CloudSolverCookie[] {
  if (!Array.isArray(raw)) return [];
  const out: CloudSolverCookie[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec["name"] === "string" ? rec["name"].trim() : "";
    if (!name) continue;
    const value = rec["value"] === null || rec["value"] === undefined ? "" : String(rec["value"]);
    const domain = typeof rec["domain"] === "string" && rec["domain"].trim()
      ? rec["domain"].trim()
      : undefined;
    out.push(domain ? { name, value, domain } : { name, value });
  }
  return out;
}

function assertNotRehearsal(actionLabel: string): void {
  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    throw new CloudSolverError(
      `演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用${actionLabel}`,
      "rehearsal_blocked",
    );
  }
}

export class CloudChallengeGateway {
  readonly config: CloudSolverConfig;
  private readonly fetchFn: CloudSolverFetchFn;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly flavorCache = new Map<string, "turnstile_sync" | "task_api">();

  constructor(options: CloudChallengeGatewayOptions = {}) {
    this.config = normalizeCloudSolverConfig(options.config ?? DEFAULT_CLOUD_SOLVER_CONFIG);
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.sleep = options.sleep ?? defaultSleep;
    this.pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 3_000);
  }

  private secrets(): string[] {
    return [
      this.config.turnstileApiKey,
      this.config.manualTurnstileToken,
      this.config.pageSolverApiKey,
      this.config.pageSolverProxy,
      this.config.cfClearanceCookie,
    ].filter((s) => Boolean(s));
  }

  private sanitize(raw: string): string {
    return sanitizeCloudSolverError(raw, this.secrets());
  }

  get hasTurnstileSolver(): boolean {
    if (this.config.turnstileMode === "manual_token") {
      return Boolean(this.config.manualTurnstileToken);
    }
    if (!this.config.turnstileEnabled) {
      return Boolean(this.config.manualTurnstileToken);
    }
    const endpoint =
      this.config.turnstileEndpoint || defaultTurnstileEndpoint(this.config.turnstileMode);
    return Boolean(endpoint || this.config.manualTurnstileToken);
  }

  get hasPageSolver(): boolean {
    return Boolean(this.config.pageSolverEnabled && this.config.pageSolverEndpoint);
  }

  /**
   * 返回用户预配的静态 Cloudflare Cookie（如 cf_clearance）与配套 User-Agent。
   */
  getStaticClearanceHeaders(): { cookie?: string; userAgent?: string } {
    const out: { cookie?: string; userAgent?: string } = {};
    if (this.config.cfClearanceCookie) {
      out.cookie = this.config.cfClearanceCookie;
    }
    if (this.config.cfUserAgent) {
      out.userAgent = this.config.cfUserAgent;
    }
    return out;
  }

  /**
   * 调用外部云端服务铸造一次性 Cloudflare Turnstile token。
   */
  async solveTurnstile(input: {
    pageUrl: string;
    siteKey: string;
    action?: string;
    timeoutSeconds?: number;
  }): Promise<string> {
    assertNotRehearsal("云端 Turnstile 人机验证请求");

    const siteKey = input.siteKey.trim();
    const pageUrl = input.pageUrl.trim();
    if (!siteKey || !pageUrl) {
      throw new CloudSolverError("Turnstile 求解缺少 pageUrl 或 siteKey", "invalid_input");
    }

    if (this.config.turnstileMode === "manual_token") {
      if (!this.config.manualTurnstileToken) {
        throw new CloudSolverError(
          "已选择手动 Cloudflare 令牌模式，但未填写令牌内容",
          "manual_token_missing",
        );
      }
      return this.config.manualTurnstileToken;
    }

    if (!this.config.turnstileEnabled) {
      if (this.config.manualTurnstileToken) {
        return this.config.manualTurnstileToken;
      }
      throw new CloudSolverError(
        "尚未启用云端人机验证（Turnstile）服务，请在「设置 → 资源与服务 → 云端过盾与人机验证服务」中配置",
        "turnstile_not_configured",
      );
    }

    const rawEndpoint =
      this.config.turnstileEndpoint || defaultTurnstileEndpoint(this.config.turnstileMode);
    if (!rawEndpoint) {
      throw new CloudSolverError("未配置人机验证服务地址", "turnstile_not_configured");
    }
    const endpoint = validateCloudServiceUrl(rawEndpoint, "人机验证服务地址");
    const timeoutSeconds = Math.max(
      15,
      Math.min(120, Math.trunc(input.timeoutSeconds ?? this.config.timeoutSeconds)),
    );
    const action = input.action?.trim() ?? "";

    if (this.config.turnstileMode === "sync_gateway") {
      return this.solveTurnstileSync(endpoint, pageUrl, siteKey, action, timeoutSeconds);
    }

    if (this.config.turnstileMode === "twocaptcha" && /\.php(\?|$)/i.test(endpoint)) {
      return this.solveTurnstileClassic2Captcha(endpoint, pageUrl, siteKey, timeoutSeconds);
    }

    if (
      this.config.turnstileMode === "capsolver" ||
      this.config.turnstileMode === "yescaptcha" ||
      this.config.turnstileMode === "twocaptcha"
    ) {
      return this.solveTurnstileTaskApi(endpoint, pageUrl, siteKey, action, timeoutSeconds);
    }

    // auto 模式：先探测 /health 是否带 solver 字段，命中走同步网关，否则走任务 API
    const flavor = await this.detectTurnstileFlavor(endpoint);
    if (flavor === "turnstile_sync") {
      return this.solveTurnstileSync(endpoint, pageUrl, siteKey, action, timeoutSeconds);
    }
    return this.solveTurnstileTaskApi(endpoint, pageUrl, siteKey, action, timeoutSeconds);
  }

  /**
   * 调用外部云浏览器 / 页面过盾服务获取渲染后 HTML 与 Cookie/UA。
   */
  async solvePage(input: {
    url: string;
    method?: "GET" | "POST";
    cookies?: CloudSolverCookie[];
    waitForSelector?: string;
    timeoutSeconds?: number;
  }): Promise<CloudPageSolveResult> {
    assertNotRehearsal("外部云浏览器 / 页面过盾服务请求");

    if (!this.hasPageSolver) {
      throw new CloudSolverError(
        "尚未启用云浏览器 / 页面过盾服务（FlareSolverr / Byparr / Browserless），请在设置中配置",
        "page_solver_not_configured",
      );
    }

    const endpoint = validateCloudServiceUrl(this.config.pageSolverEndpoint, "页面过盾服务地址");
    const timeoutSeconds = Math.max(
      15,
      Math.min(120, Math.trunc(input.timeoutSeconds ?? this.config.timeoutSeconds)),
    );

    if (this.config.pageSolverMode === "flaresolverr") {
      return this.solvePageViaFlareSolverr(endpoint, input, timeoutSeconds);
    }
    if (this.config.pageSolverMode === "browserless") {
      return this.solvePageViaBrowserless(endpoint, input, timeoutSeconds);
    }
    return this.solvePageViaCustomHttp(endpoint, input, timeoutSeconds);
  }

  async testTurnstileConnectivity(): Promise<CloudSolverProbeResult> {
    assertNotRehearsal("人机验证服务连通测试");
    const mode = this.config.turnstileMode;
    if (mode === "manual_token") {
      return {
        ok: Boolean(this.config.manualTurnstileToken),
        target: "turnstile",
        mode,
        message: this.config.manualTurnstileToken
          ? "已配置手动 Cloudflare 令牌（将在登录/验证时直接透传）"
          : "手动令牌为空，请先填写令牌内容",
      };
    }
    const rawEndpoint = this.config.turnstileEndpoint || defaultTurnstileEndpoint(mode);
    if (!rawEndpoint) {
      return {
        ok: false,
        target: "turnstile",
        mode,
        message: "尚未填写人机验证服务地址",
      };
    }
    let endpoint: string;
    try {
      endpoint = validateCloudServiceUrl(rawEndpoint, "人机验证服务地址");
    } catch (error) {
      return {
        ok: false,
        target: "turnstile",
        mode,
        message: this.sanitize(error instanceof Error ? error.message : String(error)),
      };
    }
    try {
      if (mode === "capsolver" || mode === "yescaptcha" || mode === "twocaptcha") {
        const balanceUrl = joinEndpointPath(endpoint, "/getBalance");
        const resp = await this.fetchWithTimeout(balanceUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientKey: this.config.turnstileApiKey }),
        }, 12_000);
        const text = await resp.text();
        const data = parseJsonObject(text);
        if (!resp.ok || (data && data["errorId"] && Number(data["errorId"]) !== 0)) {
          const detail = String(data?.["errorDescription"] ?? data?.["errorCode"] ?? `HTTP ${resp.status}`);
          return { ok: false, target: "turnstile", mode, message: `服务返回错误：${this.sanitize(detail)}` };
        }
        const balance = data?.["balance"];
        return {
          ok: true,
          target: "turnstile",
          mode,
          detectedFlavor: "task_api",
          message:
            typeof balance === "number" || typeof balance === "string"
              ? `连通正常（余额：${balance}）`
              : "连通正常（任务 API 可达）",
        };
      }
      const healthUrl = joinEndpointPath(endpoint, "/health");
      const resp = await this.fetchWithTimeout(
        healthUrl,
        {
          method: "GET",
          headers: this.turnstileAuthHeaders(),
        },
        10_000,
      );
      const data = parseJsonObject(await resp.text());
      if (!resp.ok) {
        return { ok: false, target: "turnstile", mode, message: `健康检查失败（HTTP ${resp.status}）` };
      }
      const flavor = data && "solver" in data ? "turnstile_sync" : "http_reachable";
      return {
        ok: true,
        target: "turnstile",
        mode,
        detectedFlavor: flavor,
        message:
          flavor === "turnstile_sync"
            ? "连通正常（已识别同步 Turnstile 求解网关）"
            : "服务地址可达（将在求解时自动协商协议）",
      };
    } catch (error) {
      return {
        ok: false,
        target: "turnstile",
        mode,
        message: `连接失败：${this.sanitize(error instanceof Error ? error.message : String(error))}`,
      };
    }
  }

  async testPageSolverConnectivity(): Promise<CloudSolverProbeResult> {
    assertNotRehearsal("云浏览器 / 页面过盾服务连通测试");
    const mode = this.config.pageSolverMode;
    if (!this.config.pageSolverEndpoint) {
      return { ok: false, target: "page", mode, message: "尚未填写云浏览器 / 页面过盾服务地址" };
    }
    let endpoint: string;
    try {
      endpoint = validateCloudServiceUrl(this.config.pageSolverEndpoint, "页面过盾服务地址");
    } catch (error) {
      return {
        ok: false,
        target: "page",
        mode,
        message: this.sanitize(error instanceof Error ? error.message : String(error)),
      };
    }
    try {
      const probePath = mode === "flaresolverr" ? "/health" : mode === "browserless" ? "/pressure" : "/";
      const probeUrl = new URL(joinEndpointPath(endpoint, probePath));
      if (mode === "browserless" && this.config.pageSolverApiKey) {
        probeUrl.searchParams.set("token", this.config.pageSolverApiKey);
      }
      const headers: Record<string, string> = {};
      if (this.config.pageSolverApiKey) {
        headers["Authorization"] = `Bearer ${this.config.pageSolverApiKey}`;
        headers["X-API-Key"] = this.config.pageSolverApiKey;
      }
      const resp = await this.fetchWithTimeout(probeUrl.toString(), { method: "GET", headers }, 10_000);
      if (resp.status >= 500) {
        return { ok: false, target: "page", mode, message: `服务端异常（HTTP ${resp.status}）` };
      }
      return {
        ok: resp.ok || (mode === "custom_http" && resp.status < 500),
        target: "page",
        mode,
        message: resp.ok
          ? `连通正常（HTTP ${resp.status}）`
          : `服务已响应（HTTP ${resp.status}），请确认鉴权令牌或路径`,
      };
    } catch (error) {
      return {
        ok: false,
        target: "page",
        mode,
        message: `连接失败：${this.sanitize(error instanceof Error ? error.message : String(error))}`,
      };
    }
  }

  private turnstileAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.turnstileApiKey) {
      headers["X-API-Key"] = this.config.turnstileApiKey;
      headers["Authorization"] = `Bearer ${this.config.turnstileApiKey}`;
    }
    return headers;
  }

  private async detectTurnstileFlavor(endpoint: string): Promise<"turnstile_sync" | "task_api"> {
    const cached = this.flavorCache.get(endpoint);
    if (cached) return cached;
    try {
      const resp = await this.fetchWithTimeout(
        joinEndpointPath(endpoint, "/health"),
        { method: "GET", headers: this.turnstileAuthHeaders() },
        8_000,
      );
      const data = parseJsonObject(await resp.text());
      const flavor: "turnstile_sync" | "task_api" =
        data && "solver" in data ? "turnstile_sync" : "task_api";
      this.flavorCache.set(endpoint, flavor);
      return flavor;
    } catch {
      this.flavorCache.set(endpoint, "task_api");
      return "task_api";
    }
  }

  private async solveTurnstileSync(
    endpoint: string,
    pageUrl: string,
    siteKey: string,
    action: string,
    timeoutSeconds: number,
  ): Promise<string> {
    const url = joinEndpointPath(endpoint, "/solve");
    const resp = await this.fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: this.turnstileAuthHeaders(),
        body: JSON.stringify({
          url: pageUrl,
          sitekey: siteKey,
          action: action || null,
          timeout: timeoutSeconds,
        }),
      },
      (timeoutSeconds + 10) * 1000,
    );
    const data = parseJsonObject(await resp.text());
    const token = typeof data?.["token"] === "string" ? data["token"].trim() : "";
    if (!resp.ok || !token) {
      const detail = String(data?.["message"] ?? data?.["code"] ?? `HTTP ${resp.status}`);
      throw new CloudSolverError(
        `同步 Turnstile 网关未返回令牌：${this.sanitize(detail)}`,
        "turnstile_sync_failed",
      );
    }
    return token;
  }

  private async solveTurnstileTaskApi(
    endpoint: string,
    pageUrl: string,
    siteKey: string,
    action: string,
    timeoutSeconds: number,
  ): Promise<string> {
    const taskType =
      this.config.turnstileTaskType || defaultTurnstileTaskType(this.config.turnstileMode);
    const task: Record<string, unknown> = {
      type: taskType,
      websiteURL: pageUrl,
      websiteKey: siteKey,
    };
    if (action) {
      task["action"] = action;
    }
    const createResp = await this.fetchWithTimeout(
      joinEndpointPath(endpoint, "/createTask"),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientKey: this.config.turnstileApiKey,
          task,
        }),
      },
      20_000,
    );
    const created = parseJsonObject(await createResp.text());
    const taskId = String(created?.["taskId"] ?? created?.["task_id"] ?? "").trim();
    if (!createResp.ok || !taskId) {
      const detail = String(
        created?.["errorDescription"] ?? created?.["errorCode"] ?? created?.["message"] ?? `HTTP ${createResp.status}`,
      );
      throw new CloudSolverError(
        `创建 Turnstile 验证任务失败：${this.sanitize(detail)}`,
        "turnstile_create_failed",
      );
    }

    const deadline = Date.now() + timeoutSeconds * 1000;
    const resultUrl = joinEndpointPath(endpoint, "/getTaskResult");
    while (Date.now() < deadline) {
      await this.sleep(this.pollIntervalMs);
      const pollResp = await this.fetchWithTimeout(
        resultUrl,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientKey: this.config.turnstileApiKey,
            taskId,
          }),
        },
        15_000,
      );
      const result = parseJsonObject(await pollResp.text());
      if (!result) continue;
      if (result["errorId"] && Number(result["errorId"]) !== 0) {
        const detail = String(result["errorDescription"] ?? result["errorCode"] ?? "验证任务失败");
        throw new CloudSolverError(
          `Turnstile 验证任务失败：${this.sanitize(detail)}`,
          "turnstile_task_failed",
        );
      }
      if (String(result["status"] ?? "").toLowerCase() === "ready") {
        const solution = result["solution"];
        const token =
          solution && typeof solution === "object" && !Array.isArray(solution)
            ? String(
                (solution as Record<string, unknown>)["token"] ??
                  (solution as Record<string, unknown>)["gRecaptchaResponse"] ??
                  "",
              ).trim()
            : typeof solution === "string"
              ? solution.trim()
              : "";
        if (token) return token;
        throw new CloudSolverError("Turnstile 验证任务已就绪但未返回 token", "turnstile_empty_token");
      }
    }
    throw new CloudSolverError(`Turnstile 云端验证超过 ${timeoutSeconds} 秒未完成`, "turnstile_timeout");
  }

  private async solveTurnstileClassic2Captcha(
    inEndpoint: string,
    pageUrl: string,
    siteKey: string,
    timeoutSeconds: number,
  ): Promise<string> {
    const inUrl = new URL(inEndpoint);
    inUrl.searchParams.set("key", this.config.turnstileApiKey);
    inUrl.searchParams.set("method", "turnstile");
    inUrl.searchParams.set("sitekey", siteKey);
    inUrl.searchParams.set("pageurl", pageUrl);
    inUrl.searchParams.set("json", "1");

    const createResp = await this.fetchWithTimeout(inUrl.toString(), { method: "GET", headers: {} }, 20_000);
    const created = parseJsonObject(await createResp.text());
    if (!createResp.ok || Number(created?.["status"]) !== 1 || !created?.["request"]) {
      throw new CloudSolverError(
        `2Captcha 提交失败：${this.sanitize(String(created?.["request"] ?? `HTTP ${createResp.status}`))}`,
        "turnstile_create_failed",
      );
    }
    const taskId = String(created["request"]);
    const resUrl = new URL(inEndpoint.replace(/in\.php$/i, "res.php"));
    resUrl.searchParams.set("key", this.config.turnstileApiKey);
    resUrl.searchParams.set("action", "get");
    resUrl.searchParams.set("id", taskId);
    resUrl.searchParams.set("json", "1");

    const deadline = Date.now() + timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      await this.sleep(this.pollIntervalMs);
      const pollResp = await this.fetchWithTimeout(resUrl.toString(), { method: "GET", headers: {} }, 15_000);
      const result = parseJsonObject(await pollResp.text());
      if (!result) continue;
      if (Number(result["status"]) === 1 && typeof result["request"] === "string") {
        return result["request"].trim();
      }
      if (result["request"] && String(result["request"]) !== "CAPCHA_NOT_READY") {
        throw new CloudSolverError(
          `2Captcha 求解失败：${this.sanitize(String(result["request"]))}`,
          "turnstile_task_failed",
        );
      }
    }
    throw new CloudSolverError(`2Captcha 验证超过 ${timeoutSeconds} 秒未完成`, "turnstile_timeout");
  }

  private async solvePageViaFlareSolverr(
    endpoint: string,
    input: {
      url: string;
      method?: "GET" | "POST";
      cookies?: CloudSolverCookie[];
      timeoutSeconds?: number;
    },
    timeoutSeconds: number,
  ): Promise<CloudPageSolveResult> {
    const v1Url = joinEndpointPath(endpoint, "/v1");
    const payload: Record<string, unknown> = {
      cmd: input.method === "POST" ? "request.post" : "request.get",
      url: input.url,
      maxTimeout: timeoutSeconds * 1000,
    };
    if (this.config.pageSolverProxy) {
      payload["proxy"] = { url: this.config.pageSolverProxy };
    }
    if (input.cookies && input.cookies.length > 0) {
      payload["cookies"] = input.cookies.map((c) => ({
        name: c.name,
        value: c.value,
        ...(c.domain ? { domain: c.domain } : {}),
      }));
    }
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.pageSolverApiKey) {
      headers["X-API-Key"] = this.config.pageSolverApiKey;
      headers["Authorization"] = `Bearer ${this.config.pageSolverApiKey}`;
    }
    const resp = await this.fetchWithTimeout(
      v1Url,
      { method: "POST", headers, body: JSON.stringify(payload) },
      (timeoutSeconds + 15) * 1000,
    );
    const data = parseJsonObject(await resp.text());
    const solution =
      data?.["solution"] && typeof data["solution"] === "object" && !Array.isArray(data["solution"])
        ? (data["solution"] as Record<string, unknown>)
        : null;
    if (!resp.ok || String(data?.["status"] ?? "").toLowerCase() !== "ok" || !solution) {
      const detail = String(data?.["message"] ?? data?.["status"] ?? `HTTP ${resp.status}`);
      throw new CloudSolverError(
        `FlareSolverr 过盾失败：${this.sanitize(detail)}`,
        "flaresolverr_failed",
      );
    }
    const html = String(solution["response"] ?? "");
    const status = typeof solution["status"] === "number" ? solution["status"] : 200;
    const rawHeaders =
      solution["headers"] && typeof solution["headers"] === "object" && !Array.isArray(solution["headers"])
        ? (solution["headers"] as Record<string, string>)
        : null;
    if (isCloudflareChallenge(html, status, rawHeaders)) {
      throw new CloudSolverError("FlareSolverr 返回内容仍处于 Cloudflare 验证页", "cf_still_blocked");
    }
    return {
      html,
      cookies: normalizeCookiesList(solution["cookies"]),
      userAgent: typeof solution["userAgent"] === "string" ? solution["userAgent"].trim() : "",
      status,
    };
  }

  private async solvePageViaBrowserless(
    endpoint: string,
    input: {
      url: string;
      cookies?: CloudSolverCookie[];
      waitForSelector?: string;
    },
    timeoutSeconds: number,
  ): Promise<CloudPageSolveResult> {
    const contentUrl = new URL(joinEndpointPath(endpoint, "/content"));
    if (this.config.pageSolverApiKey) {
      contentUrl.searchParams.set("token", this.config.pageSolverApiKey);
    }
    const payload: Record<string, unknown> = {
      url: input.url,
      gotoOptions: {
        waitUntil: "networkidle2",
        timeout: timeoutSeconds * 1000,
      },
    };
    if (input.waitForSelector) {
      payload["waitForSelector"] = input.waitForSelector;
    }
    if (input.cookies && input.cookies.length > 0) {
      payload["cookies"] = input.cookies.map((c) => ({
        name: c.name,
        value: c.value,
        ...(c.domain ? { domain: c.domain } : { url: input.url }),
      }));
    }
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.pageSolverApiKey) {
      headers["Authorization"] = `Bearer ${this.config.pageSolverApiKey}`;
    }
    const resp = await this.fetchWithTimeout(
      contentUrl.toString(),
      { method: "POST", headers, body: JSON.stringify(payload) },
      (timeoutSeconds + 15) * 1000,
    );
    const html = await resp.text();
    if (!resp.ok) {
      throw new CloudSolverError(
        `Browserless 云浏览器渲染失败（HTTP ${resp.status}）：${this.sanitize(html.slice(0, 180))}`,
        "browserless_failed",
      );
    }
    if (isCloudflareChallenge(html, resp.status, null)) {
      throw new CloudSolverError("Browserless 返回页面仍包含 Cloudflare 验证质询", "cf_still_blocked");
    }
    return {
      html,
      cookies: [],
      userAgent: this.config.cfUserAgent,
      status: resp.status,
    };
  }

  private async solvePageViaCustomHttp(
    endpoint: string,
    input: {
      url: string;
      method?: "GET" | "POST";
      cookies?: CloudSolverCookie[];
      waitForSelector?: string;
    },
    timeoutSeconds: number,
  ): Promise<CloudPageSolveResult> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.pageSolverApiKey) {
      headers["X-API-Key"] = this.config.pageSolverApiKey;
      headers["Authorization"] = `Bearer ${this.config.pageSolverApiKey}`;
    }
    const resp = await this.fetchWithTimeout(
      endpoint,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          url: input.url,
          method: input.method ?? "GET",
          cookies: input.cookies ?? [],
          waitForSelector: input.waitForSelector ?? "",
          timeout: timeoutSeconds,
        }),
      },
      (timeoutSeconds + 15) * 1000,
    );
    const bodyText = await resp.text();
    if (!resp.ok) {
      throw new CloudSolverError(
        `自定义云端抓取服务失败（HTTP ${resp.status}）：${this.sanitize(bodyText.slice(0, 180))}`,
        "custom_http_failed",
      );
    }
    const json = parseJsonObject(bodyText);
    if (json) {
      const html = String(json["html"] ?? json["response"] ?? json["content"] ?? "");
      if (isCloudflareChallenge(html, 200, null)) {
        throw new CloudSolverError("自定义抓取服务返回内容仍包含 Cloudflare 质询", "cf_still_blocked");
      }
      return {
        html,
        cookies: normalizeCookiesList(json["cookies"]),
        userAgent: typeof json["userAgent"] === "string"
          ? json["userAgent"].trim()
          : typeof json["user_agent"] === "string"
            ? json["user_agent"].trim()
            : "",
        status: typeof json["status"] === "number" ? json["status"] : resp.status,
      };
    }
    if (isCloudflareChallenge(bodyText, resp.status, null)) {
      throw new CloudSolverError("自定义抓取服务返回内容仍包含 Cloudflare 质询", "cf_still_blocked");
    }
    return { html: bodyText, cookies: [], userAgent: "", status: resp.status };
  }

  private async fetchWithTimeout(
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string },
    timeoutMs: number,
  ): Promise<CloudSolverHttpResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.fetchFn(url, {
        ...init,
        redirect: "follow",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
