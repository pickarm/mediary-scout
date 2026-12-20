/**
 * OpenList v3/v4（兼容 AList v3）标准 REST HTTP 客户端。
 *
 * 安全约束：
 * - 严格校验服务地址：仅允许 http/https，禁止 URL 内嵌账号密码、查询参数或锚点；
 * - 所有错误信息、响应摘要与异常对象均强制脱敏，严禁泄露 token、password 或 JWT 明文；
 * - 下载文件强制有界字节上限（默认 30MB）并在跨源重定向或第三方直链场景下剥离 Authorization 头；
 * - 列目录自动过滤 @Recycle / #recycle / @eaDir 与以 . 开头的隐藏项。
 */

import type {
  OpenListClient,
  OpenListClientOptions,
  OpenListDownloadOptions,
  OpenListDownloadResult,
  OpenListFileInfo,
  OpenListFileItem,
  OpenListListDirectoryOptions,
  OpenListListDirectoryResult,
  OpenListTestConnectionResult,
  OpenListUploadOptions,
} from "./types.js";

export type {
  OpenListClient,
  OpenListClientOptions,
  OpenListDownloadOptions,
  OpenListDownloadResult,
  OpenListFileInfo,
  OpenListFileItem,
  OpenListListDirectoryOptions,
  OpenListListDirectoryResult,
  OpenListTestConnectionResult,
  OpenListUploadOptions,
} from "./types.js";

/** 下载默认最大字节数：30 MiB，防止大文件撑爆内存。 */
export const DEFAULT_OPENLIST_DOWNLOAD_MAX_BYTES = 30 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_DOWNLOAD_REDIRECTS = 5;
const MAX_ERROR_SNIPPET_LENGTH = 240;

const IGNORED_ENTRY_NAMES_LOWER = new Set(["@recycle", "#recycle", "@eadir"]);

export type OpenListErrorCode =
  | "INVALID_URL"
  | "INVALID_PATH"
  | "AUTH_FAILED"
  | "HTTP_ERROR"
  | "API_ERROR"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "DOWNLOAD_TOO_LARGE"
  | "INVALID_RESPONSE";

export class OpenListError extends Error {
  readonly code: OpenListErrorCode;
  readonly statusCode: number | null;
  readonly apiCode: number | null;

  constructor(
    code: OpenListErrorCode,
    message: string,
    opts?: { statusCode?: number | null; apiCode?: number | null },
  ) {
    super(message);
    this.name = "OpenListError";
    this.code = code;
    this.statusCode = opts?.statusCode ?? null;
    this.apiCode = opts?.apiCode ?? null;
  }
}

interface OpenListEnvelope<T> {
  code?: unknown;
  message?: unknown;
  data?: T;
}

interface RawOpenListEntry {
  name?: unknown;
  is_dir?: unknown;
  size?: unknown;
  modified?: unknown;
  sign?: unknown;
  raw_url?: unknown;
  provider?: unknown;
}

interface RawListData {
  content?: RawOpenListEntry[] | null;
  total?: unknown;
  provider?: unknown;
}

interface RawLoginData {
  token?: unknown;
}

interface RawMeData {
  username?: unknown;
}

/**
 * 校验并规范化 OpenList 服务根地址：
 * 仅允许 http:// 与 https://，禁止 URL 内嵌账号密码、查询串与锚点。
 */
export function validateOpenListBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new OpenListError("INVALID_URL", "OpenList 服务地址不能为空。");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new OpenListError("INVALID_URL", "OpenList 服务地址格式无效，请填写完整的 http:// 或 https:// 地址。");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new OpenListError("INVALID_URL", "OpenList 服务地址仅支持 http:// 或 https:// 协议。");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new OpenListError(
      "INVALID_URL",
      "OpenList 服务地址禁止内嵌账号密码，请通过鉴权配置字段单独填写。",
    );
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new OpenListError("INVALID_URL", "OpenList 服务地址不能包含查询参数或锚点片段。");
  }
  const cleanPathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPathname}`;
}

/**
 * 规范化 OpenList 路径：统一为以 `/` 开头的 POSIX 风格路径，拦截空字节与 `..` 路径穿越段。
 */
export function normalizeOpenListPath(inputPath: string): string {
  if (inputPath.includes("\0")) {
    throw new OpenListError("INVALID_PATH", "OpenList 路径包含非法空字节。");
  }
  const slashNormalized = inputPath.trim().replaceAll("\\", "/");
  if (!slashNormalized || slashNormalized === "/") {
    return "/";
  }
  const segments = slashNormalized.split("/").filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new OpenListError("INVALID_PATH", "OpenList 路径不能包含 . 或 .. 目录穿越段。");
    }
  }
  return `/${segments.join("/")}`;
}

/**
 * 判断 OpenList 目录项名称是否属于应自动过滤的回收站或隐藏文件/目录。
 */
export function shouldIgnoreOpenListEntryName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed.startsWith(".")) {
    return true;
  }
  return IGNORED_ENTRY_NAMES_LOWER.has(trimmed.toLowerCase());
}

/**
 * 对错误文本与日志片段执行严格脱敏，确保不出现任何 token、password 或 JWT 明文。
 */
export function redactOpenListSecrets(
  text: string,
  secrets: ReadonlyArray<string | null | undefined>,
): string {
  let sanitized = text;
  const candidates = new Set<string>();
  for (const raw of secrets) {
    const value = raw?.trim();
    if (!value) continue;
    candidates.add(value);
    try {
      const encoded = encodeURIComponent(value);
      if (encoded && encoded !== value) {
        candidates.add(encoded);
      }
    } catch {
      // 忽略异常编码情况
    }
  }

  const ordered = Array.from(candidates).sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    sanitized = sanitized.split(secret).join("[REDACTED]");
  }

  sanitized = sanitized
    .replace(/(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s,;'"}\]]+/gi, "$1[REDACTED]")
    .replace(/\b(bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, "$1[REDACTED]")
    .replace(/([?&](?:token|password|pwd|access_token|secret)=)[^&#\s]+/gi, "$1[REDACTED]")
    .replace(
      /("(?:token|password|pwd|secret|authorization)"\s*:\s*")((?:\\.|[^"\\])*)(")/gi,
      "$1[REDACTED]$3",
    );

  return sanitized;
}

function encodeOpenListPathSegments(normalizedPath: string): string {
  if (normalizedPath === "/") {
    return "";
  }
  return normalizedPath
    .slice(1)
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function validateDownloadUrl(rawUrl: string, baseHref: string): URL {
  let resolved: URL;
  try {
    resolved = new URL(rawUrl, baseHref);
  } catch {
    throw new OpenListError("INVALID_URL", "OpenList 返回的下载地址无效。");
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
    throw new OpenListError("INVALID_URL", "OpenList 下载地址仅允许 http:// 或 https:// 协议。");
  }
  if (resolved.username !== "" || resolved.password !== "") {
    throw new OpenListError("INVALID_URL", "OpenList 下载地址不允许内嵌账号密码。");
  }
  return resolved;
}

function toRequestBodyBytes(content: Buffer | Uint8Array | string): Uint8Array<ArrayBuffer> {
  if (typeof content === "string") {
    const encoded = new TextEncoder().encode(content);
    const copy = new Uint8Array(encoded.byteLength);
    copy.set(encoded);
    return copy;
  }
  const copy = new Uint8Array(content.byteLength);
  copy.set(content);
  return copy;
}

function mapRawFileItem(raw: RawOpenListEntry): OpenListFileItem {
  const numericSize = Number(raw.size ?? 0);
  return {
    name: typeof raw.name === "string" ? raw.name : "",
    isDir: Boolean(raw.is_dir),
    size: Number.isFinite(numericSize) && numericSize >= 0 ? numericSize : 0,
    modified: typeof raw.modified === "string" ? raw.modified : "",
    sign: typeof raw.sign === "string" ? raw.sign : "",
  };
}

export class OpenListHttpClient implements OpenListClient {
  readonly baseUrl: string;
  private readonly baseOrigin: string;
  private readonly authMode: OpenListClientOptions["authMode"];
  private readonly staticToken: string;
  private readonly username: string;
  private readonly password: string;
  private readonly timeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private cachedJwt: string | null = null;
  private loginInFlight: Promise<string> | null = null;
  private readonly knownJwtSecrets = new Set<string>();

  constructor(options: OpenListClientOptions) {
    this.baseUrl = validateOpenListBaseUrl(options.baseUrl);
    this.baseOrigin = new URL(this.baseUrl).origin;
    this.authMode = options.authMode;
    this.staticToken = (options.token ?? "").trim();
    this.username = (options.username ?? "").trim();
    this.password = options.password ?? "";
    this.timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.downloadTimeoutMs = Math.max(
      100,
      options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS,
    );
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private rememberJwtSecret(token: string): void {
    if (!token) return;
    if (this.knownJwtSecrets.size >= 16) {
      const oldest = this.knownJwtSecrets.values().next().value;
      if (oldest !== undefined) {
        this.knownJwtSecrets.delete(oldest);
      }
    }
    this.knownJwtSecrets.add(token);
  }

  private getSecretsForRedaction(): string[] {
    const list: string[] = [];
    if (this.staticToken) list.push(this.staticToken);
    if (this.password) list.push(this.password);
    if (this.cachedJwt) list.push(this.cachedJwt);
    for (const oldJwt of this.knownJwtSecrets) {
      list.push(oldJwt);
    }
    return list;
  }

  private sanitize(text: string): string {
    return redactOpenListSecrets(text, this.getSecretsForRedaction());
  }

  private async resolveAuthToken(failedToken?: string): Promise<string> {
    if (this.authMode === "token") {
      if (!this.staticToken) {
        throw new OpenListError("AUTH_FAILED", "未配置 OpenList 访问令牌。");
      }
      return this.staticToken;
    }

    // 若本次属于 401 刷新，且其他并发请求已经换出不同的新令牌，直接复用新令牌避免重复登录
    if (failedToken !== undefined) {
      if (this.cachedJwt && this.cachedJwt !== failedToken) {
        return this.cachedJwt;
      }
      if (this.cachedJwt === failedToken) {
        this.cachedJwt = null;
      }
    } else if (this.cachedJwt) {
      return this.cachedJwt;
    }

    if (!this.username || !this.password) {
      throw new OpenListError("AUTH_FAILED", "账号密码模式下必须填写 OpenList 用户名与密码。");
    }

    if (!this.loginInFlight) {
      const currentLogin = this.loginWithPassword().finally(() => {
        if (this.loginInFlight === currentLogin) {
          this.loginInFlight = null;
        }
      });
      this.loginInFlight = currentLogin;
    }
    return this.loginInFlight;
  }

  private async loginWithPassword(): Promise<string> {
    const envelope = await this.rawJsonRequest<RawLoginData>("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: this.username,
        password: this.password,
      }),
    });

    const token = typeof envelope.data?.token === "string" ? envelope.data.token.trim() : "";
    if (!token) {
      throw new OpenListError("AUTH_FAILED", "OpenList 登录响应未返回有效 JWT 令牌。");
    }
    this.cachedJwt = token;
    this.rememberJwtSecret(token);
    return token;
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new OpenListError("TIMEOUT", `请求 OpenList 超时（${timeoutMs}ms）。`);
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw new OpenListError(
        "NETWORK_ERROR",
        `请求 OpenList 网络失败：${this.sanitize(rawMessage)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async rawJsonRequest<T>(
    apiPath: string,
    init: RequestInit,
  ): Promise<OpenListEnvelope<T>> {
    const url = `${this.baseUrl}${apiPath}`;
    const response = await this.fetchWithTimeout(url, init, this.timeoutMs);
    const rawText = await response.text();
    const safeSnippet = this.sanitize(rawText).slice(0, MAX_ERROR_SNIPPET_LENGTH);

    let parsed: OpenListEnvelope<T> | null = null;
    if (rawText.trim().length > 0) {
      try {
        const candidate: unknown = JSON.parse(rawText);
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          parsed = candidate as OpenListEnvelope<T>;
        }
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const apiCode = typeof parsed?.code === "number" ? parsed.code : null;
      const apiMsg =
        typeof parsed?.message === "string" && parsed.message.trim()
          ? this.sanitize(parsed.message.trim())
          : safeSnippet || response.statusText;
      const errCode: OpenListErrorCode =
        response.status === 401 ||
        response.status === 403 ||
        apiCode === 401 ||
        apiCode === 403
          ? "AUTH_FAILED"
          : "HTTP_ERROR";
      throw new OpenListError(
        errCode,
        `OpenList 接口请求失败（HTTP ${response.status}）：${apiMsg}`,
        { statusCode: response.status, apiCode },
      );
    }

    if (!parsed) {
      throw new OpenListError(
        "INVALID_RESPONSE",
        `OpenList 返回了无法解析的非 JSON 响应：${safeSnippet || "(空响应)"}`,
        { statusCode: response.status },
      );
    }

    const code = typeof parsed.code === "number" ? parsed.code : 200;
    if (code !== 200) {
      const apiMsg =
        typeof parsed.message === "string" && parsed.message.trim()
          ? this.sanitize(parsed.message.trim())
          : `错误码 ${code}`;
      const errCode: OpenListErrorCode = code === 401 || code === 403 ? "AUTH_FAILED" : "API_ERROR";
      throw new OpenListError(errCode, `OpenList 接口返回错误（code=${code}）：${apiMsg}`, {
        statusCode: response.status,
        apiCode: code,
      });
    }

    return parsed;
  }

  private async authenticatedJsonRequest<T>(
    apiPath: string,
    buildInit: (authToken: string) => RequestInit,
    allowAuthRetry = true,
  ): Promise<OpenListEnvelope<T>> {
    const usedToken = await this.resolveAuthToken();
    try {
      return await this.rawJsonRequest<T>(apiPath, buildInit(usedToken));
    } catch (error) {
      const shouldRetry =
        allowAuthRetry &&
        this.authMode === "password" &&
        error instanceof OpenListError &&
        error.code === "AUTH_FAILED" &&
        (error.statusCode === 401 || error.apiCode === 401);
      if (!shouldRetry) {
        throw error;
      }
      const freshToken = await this.resolveAuthToken(usedToken);
      return this.rawJsonRequest<T>(apiPath, buildInit(freshToken));
    }
  }

  async testConnection(): Promise<OpenListTestConnectionResult> {
    try {
      let username: string | null = null;
      let meVerified = false;
      try {
        const meRes = await this.authenticatedJsonRequest<RawMeData>("/api/me", (token) => ({
          method: "GET",
          headers: { Authorization: token },
        }));
        meVerified = true;
        if (typeof meRes.data?.username === "string" && meRes.data.username.trim()) {
          username = meRes.data.username.trim();
        }
      } catch (error) {
        // 若为明确鉴权失败或网络超时直接返回失败；仅在 /api/me 路由不存在时回退 /api/fs/list 验证
        const canFallback =
          error instanceof OpenListError &&
          (error.statusCode === 404 ||
            error.statusCode === 405 ||
            error.apiCode === 404 ||
            error.apiCode === 405);
        if (!canFallback) {
          throw error;
        }
      }

      const rootList = await this.listDirectory("/", { page: 1, perPage: 20, refresh: false });
      const result: OpenListTestConnectionResult = {
        ok: true,
        message: meVerified
          ? `连接 OpenList 成功，根目录发现 ${rootList.items.length} 个可见项。`
          : `连接 OpenList 成功（目录列表验证通过），根目录发现 ${rootList.items.length} 个可见项。`,
        rootCount: rootList.items.length,
      };
      if (username !== null) {
        result.username = username;
      }
      return result;
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        message: this.sanitize(rawMessage),
      };
    }
  }

  async listDirectory(
    dirPath: string,
    options: OpenListListDirectoryOptions = {},
  ): Promise<OpenListListDirectoryResult> {
    const normalizedPath = normalizeOpenListPath(dirPath);
    const page = Math.max(1, Math.trunc(options.page ?? 1));
    const perPage = Math.max(1, Math.min(1_000, Math.trunc(options.perPage ?? 100)));
    const refresh = Boolean(options.refresh);
    const password = options.password ?? "";

    const res = await this.authenticatedJsonRequest<RawListData>("/api/fs/list", (token) => ({
      method: "POST",
      headers: {
        Authorization: token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        path: normalizedPath,
        password,
        page,
        per_page: perPage,
        refresh,
      }),
    }));

    const data = res.data ?? {};
    const rawItems = Array.isArray(data.content) ? data.content : [];
    const items: OpenListFileItem[] = [];
    for (const raw of rawItems) {
      const mapped = mapRawFileItem(raw);
      if (!shouldIgnoreOpenListEntryName(mapped.name)) {
        items.push(mapped);
      }
    }

    const totalNum = Number(data.total);
    return {
      path: normalizedPath,
      items,
      total: Number.isFinite(totalNum) && totalNum >= 0 ? totalNum : items.length,
      page,
      perPage,
      provider: typeof data.provider === "string" ? data.provider : null,
    };
  }

  async getFileInfo(
    filePath: string,
    options: { password?: string } = {},
  ): Promise<OpenListFileInfo> {
    const normalizedPath = normalizeOpenListPath(filePath);
    const res = await this.authenticatedJsonRequest<RawOpenListEntry>("/api/fs/get", (token) => ({
      method: "POST",
      headers: {
        Authorization: token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        path: normalizedPath,
        password: options.password ?? "",
      }),
    }));

    const raw = res.data;
    if (!raw || typeof raw !== "object") {
      throw new OpenListError("INVALID_RESPONSE", "OpenList /api/fs/get 未返回有效文件元数据。");
    }
    const item = mapRawFileItem(raw);
    return {
      ...item,
      rawUrl: typeof raw.raw_url === "string" && raw.raw_url.trim() ? raw.raw_url.trim() : null,
      provider: typeof raw.provider === "string" ? raw.provider : null,
    };
  }

  async downloadFile(
    filePath: string,
    options: OpenListDownloadOptions = {},
  ): Promise<OpenListDownloadResult> {
    const normalizedPath = normalizeOpenListPath(filePath);
    if (normalizedPath === "/") {
      throw new OpenListError("INVALID_PATH", "不能直接下载根目录。");
    }
    const maxBytes = options.maxBytes ?? DEFAULT_OPENLIST_DOWNLOAD_MAX_BYTES;
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new OpenListError("DOWNLOAD_TOO_LARGE", "下载大小上限必须为正数。");
    }

    const info = await this.getFileInfo(
      normalizedPath,
      options.password !== undefined ? { password: options.password } : undefined,
    );
    if (info.isDir) {
      throw new OpenListError("INVALID_PATH", `目标路径是目录而非文件：${normalizedPath}`);
    }
    if (info.size > maxBytes) {
      throw new OpenListError(
        "DOWNLOAD_TOO_LARGE",
        `文件体积（${info.size} 字节）超出安全下载上限（${maxBytes} 字节）。`,
      );
    }

    const fallbackDownloadUrl = `${this.baseUrl}/d/${encodeOpenListPathSegments(normalizedPath)}${
      info.sign ? `?sign=${encodeURIComponent(info.sign)}` : ""
    }`;
    const initialUrl = validateDownloadUrl(info.rawUrl ?? fallbackDownloadUrl, `${this.baseUrl}/`);
    const authToken = await this.resolveAuthToken();

    // 整个下载阶段（含重定向与流式读取响应体）共享同一超时控制器，防止响应头返回后挂死
    const downloadController = new AbortController();
    let timedOut = false;
    const downloadTimer = setTimeout(() => {
      timedOut = true;
      downloadController.abort();
    }, this.downloadTimeoutMs);

    try {
      const response = await this.fetchDownloadWithSafeRedirects(
        initialUrl,
        authToken,
        downloadController.signal,
        () => timedOut,
      );
      if (!response.ok) {
        const errBody = await response.text().catch(() => "");
        const safeSnippet = this.sanitize(errBody).slice(0, MAX_ERROR_SNIPPET_LENGTH);
        throw new OpenListError(
          response.status === 401 || response.status === 403 ? "AUTH_FAILED" : "HTTP_ERROR",
          `下载 OpenList 文件失败（HTTP ${response.status}）：${safeSnippet || response.statusText}`,
          { statusCode: response.status },
        );
      }

      const contentLengthHeader = response.headers.get("content-length");
      if (contentLengthHeader) {
        const declaredLength = Number(contentLengthHeader);
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          await response.body?.cancel().catch(() => {});
          throw new OpenListError(
            "DOWNLOAD_TOO_LARGE",
            `下载响应大小（${declaredLength} 字节）超出安全上限（${maxBytes} 字节）。`,
          );
        }
      }

      const buffer = await this.readBoundedResponseBuffer(
        response,
        maxBytes,
        downloadController.signal,
      );
      const fileName = info.name || normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1);
      return {
        buffer,
        size: buffer.byteLength,
        contentType: response.headers.get("content-type"),
        fileName,
      };
    } finally {
      clearTimeout(downloadTimer);
    }
  }

  private async fetchDownloadWithSafeRedirects(
    initialUrl: URL,
    authToken: string,
    signal: AbortSignal,
    isTimedOut: () => boolean,
  ): Promise<Response> {
    let currentUrl = initialUrl;
    for (let redirectCount = 0; redirectCount <= MAX_DOWNLOAD_REDIRECTS; redirectCount++) {
      const headers: Record<string, string> = {};
      // 仅同源请求附带 OpenList Authorization 头，跨源网盘直链绝不泄露凭据
      if (currentUrl.origin === this.baseOrigin) {
        headers.Authorization = authToken;
      }

      let response: Response;
      try {
        response = await this.fetchImpl(currentUrl.toString(), {
          method: "GET",
          headers,
          redirect: "manual",
          signal,
        });
      } catch (error) {
        if (isTimedOut() || (error instanceof Error && error.name === "AbortError")) {
          throw new OpenListError(
            "TIMEOUT",
            `下载 OpenList 文件超时（${this.downloadTimeoutMs}ms）。`,
          );
        }
        const rawMessage = error instanceof Error ? error.message : String(error);
        throw new OpenListError(
          "NETWORK_ERROR",
          `下载 OpenList 文件网络失败：${this.sanitize(rawMessage)}`,
        );
      }

      const isRedirect =
        response.status === 301 ||
        response.status === 302 ||
        response.status === 303 ||
        response.status === 307 ||
        response.status === 308;
      if (!isRedirect) {
        return response;
      }

      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) {
        throw new OpenListError("INVALID_RESPONSE", "OpenList 下载重定向缺少 Location 响应头。", {
          statusCode: response.status,
        });
      }
      if (redirectCount === MAX_DOWNLOAD_REDIRECTS) {
        throw new OpenListError("HTTP_ERROR", "OpenList 下载重定向次数过多。", {
          statusCode: response.status,
        });
      }
      currentUrl = validateDownloadUrl(location, currentUrl.href);
    }

    throw new OpenListError("HTTP_ERROR", "OpenList 下载重定向次数过多。");
  }

  private async readBoundedResponseBuffer(
    response: Response,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<Buffer> {
    if (!response.body) {
      let arrayBuf: ArrayBuffer;
      try {
        arrayBuf = await response.arrayBuffer();
      } catch (error) {
        if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw new OpenListError(
            "TIMEOUT",
            `下载 OpenList 文件读取超时（${this.downloadTimeoutMs}ms）。`,
          );
        }
        throw error;
      }
      if (signal.aborted) {
        throw new OpenListError(
          "TIMEOUT",
          `下载 OpenList 文件读取超时（${this.downloadTimeoutMs}ms）。`,
        );
      }
      if (arrayBuf.byteLength > maxBytes) {
        throw new OpenListError(
          "DOWNLOAD_TOO_LARGE",
          `文件实际大小（${arrayBuf.byteLength} 字节）超出安全上限（${maxBytes} 字节）。`,
        );
      }
      return Buffer.from(arrayBuf);
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    let onAbort: (() => void) | null = null;
    const abortPromise = new Promise<never>((_, reject) => {
      const triggerAbort = () => {
        reject(
          new OpenListError(
            "TIMEOUT",
            `下载 OpenList 文件流式读取超时（${this.downloadTimeoutMs}ms）。`,
          ),
        );
        void reader.cancel().catch(() => {});
      };
      if (signal.aborted) {
        triggerAbort();
        return;
      }
      onAbort = triggerAbort;
      signal.addEventListener("abort", triggerAbort, { once: true });
    });
    // 防止在正常结束前未挂载 catch 触发 unhandledRejection
    abortPromise.catch(() => {});

    try {
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), abortPromise]);
        if (signal.aborted) {
          throw new OpenListError(
            "TIMEOUT",
            `下载 OpenList 文件流式读取超时（${this.downloadTimeoutMs}ms）。`,
          );
        }
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new OpenListError(
            "DOWNLOAD_TOO_LARGE",
            `下载流累计字节数已超出安全上限（${maxBytes} 字节），已立即中止传输。`,
          );
        }
        chunks.push(value);
      }
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      reader.releaseLock();
    }
    return Buffer.concat(chunks, totalBytes);
  }

  async uploadFile(
    remotePath: string,
    content: Buffer | Uint8Array | string,
    options: OpenListUploadOptions = {},
  ): Promise<void> {
    const normalizedPath = normalizeOpenListPath(remotePath);
    if (normalizedPath === "/") {
      throw new OpenListError("INVALID_PATH", "上传目标路径必须指向具体文件，不能为根目录。");
    }
    const bodyBytes = toRequestBodyBytes(content);
    const contentType = options.contentType ?? "application/octet-stream";

    await this.authenticatedJsonRequest<unknown>("/api/fs/put", (token) => {
      const headers: Record<string, string> = {
        Authorization: token,
        "File-Path": encodeURIComponent(normalizedPath),
        "Content-Type": contentType,
        "Content-Length": String(bodyBytes.byteLength),
      };
      if (options.asTask) {
        headers["As-Task"] = "true";
      }
      return {
        method: "PUT",
        headers,
        body: bodyBytes,
      };
    });
  }

  async removeFiles(dirPath: string, names: readonly string[]): Promise<void> {
    const normalizedDir = normalizeOpenListPath(dirPath);
    if (names.length === 0) {
      return;
    }
    const validatedNames: string[] = [];
    for (const rawName of names) {
      const name = rawName.trim();
      if (
        !name ||
        name === "." ||
        name === ".." ||
        name.includes("/") ||
        name.includes("\\") ||
        name.includes("\0")
      ) {
        throw new OpenListError(
          "INVALID_PATH",
          `待删除文件名非法，已拒绝执行：${this.sanitize(rawName)}`,
        );
      }
      validatedNames.push(name);
    }

    await this.authenticatedJsonRequest<unknown>("/api/fs/remove", (token) => ({
      method: "POST",
      headers: {
        Authorization: token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        dir: normalizedDir,
        names: validatedNames,
      }),
    }));
  }
}

export function createOpenListClient(options: OpenListClientOptions): OpenListHttpClient {
  return new OpenListHttpClient(options);
}

/**
 * 便捷连通性测试：统一捕获地址校验与网络/鉴权异常，并对所有错误文本强制脱敏。
 */
export async function testOpenListConnection(
  options: OpenListClientOptions,
): Promise<OpenListTestConnectionResult> {
  try {
    const client = new OpenListHttpClient(options);
    return await client.testConnection();
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      message: redactOpenListSecrets(rawMessage, [options.token, options.password]),
    };
  }
}
