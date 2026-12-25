import { brandOfUrl } from "../acquisition-v2/resource-link.js";
import type { MediaType, ResourceType } from "../domain.js";
import {
  HdhiveAuthError,
  HdhiveAuthManager,
  redactSecretValues,
  type HdhiveAuthOptions,
  type HdhiveFetchFn,
  type HdhiveHttpResponseLike,
} from "./hdhive-auth.js";
import { validateHdhiveBaseUrl } from "./types.js";

const DEFAULT_CLIENT_TIMEOUT_MS = 15_000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export class HdhiveProtocolError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "HdhiveProtocolError";
  }
}

export class HdhiveRequestError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "HdhiveRequestError";
  }
}

export interface HdhiveSearchParams {
  tmdbId?: number;
  mediaType?: MediaType;
  keyword?: string;
  seasonNumber?: number;
  seasons?: readonly number[];
}

export interface HdhiveResourceItem {
  slug: string;
  unlockRef: string;
  title: string;
  url: string;
  password?: string;
  driveBrand?: ResourceType;
  requiresUnlock: boolean;
  unlockCost: number;
  sizeBytes: number | null;
  resolution: string;
  datetime: string;
}

export interface HdhiveUnlockInput {
  slug?: string;
  unlockRef?: string;
  providerPayload?: Record<string, unknown>;
}

export type HdhiveUnlockResult =
  | {
      ok: true;
      url: string;
      password?: string;
      driveBrand?: ResourceType;
      expiresAt?: string;
    }
  | {
      ok: false;
      deadLink: boolean;
      notCharged: boolean;
      reason: string;
    };

export type HdhiveClientOptions =
  | {
      auth: HdhiveAuthManager;
      baseUrl?: string;
      apiKey?: string;
      fetchFn?: HdhiveFetchFn;
      requestTimeoutMs?: number;
    }
  | (HdhiveAuthOptions & {
      auth?: undefined;
    });

const DEAD_LINK_REASON_PATTERN =
  /已失效|不存在|已删除|已取消|已过期|分享失效|链接失效|资源不存在|资源已删除|COMMUNITY_RESOURCE_DEAD|RESOURCE_NOT_FOUND|SHARE_INVALID|NOT_FOUND|EXPIRED|DELETED|GONE/i;

const NON_DEAD_REASON_EXCLUSION =
  /积分不足|余额不足|点数不足|权限不足|超出上限|频繁|限流|超时|网络|鉴权|未授权|登录|token|insufficient|credit|point|balance|quota|rate.?limit|timeout|unauthorized|forbidden/i;

/**
 * HDHive（影巢）OpenAPI 客户端：
 * - 支持自定义 `baseUrl`（经 `validateHdhiveBaseUrl` 校验）；
 * - 支持按 TMDB ID 与关键词搜索资源，遇到 401 时触发单飞强制刷新并重试一次；
 * - 支持按需解锁 `unlockResource()` 并区分死链与未扣分错误语义；
 * - 全部出站请求强制 `redirect: "manual"`，演练模式禁止任何外网请求，错误信息零凭证泄露。
 */
export class HdhiveClient {
  private readonly auth: HdhiveAuthManager;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchFn: HdhiveFetchFn;
  private readonly requestTimeoutMs: number;

  constructor(options: HdhiveClientOptions) {
    if ("auth" in options && options.auth) {
      this.auth = options.auth;
      this.baseUrl = validateHdhiveBaseUrl(options.baseUrl ?? options.auth.getBaseUrl());
      this.apiKey = (options.apiKey ?? options.auth.getApiKey()).trim();
      this.fetchFn = options.fetchFn ?? defaultFetch;
      this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS;
    } else {
      const authOptions = options as HdhiveAuthOptions;
      this.auth = new HdhiveAuthManager(authOptions);
      this.baseUrl = this.auth.getBaseUrl();
      this.apiKey = this.auth.getApiKey();
      this.fetchFn = authOptions.fetchFn ?? defaultFetch;
      this.requestTimeoutMs = authOptions.requestTimeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS;
    }
  }

  /**
   * 检索 HDHive OpenAPI 资源列表（只读，绝不调用解锁扣分接口）。
   */
  async searchResources(params: HdhiveSearchParams): Promise<HdhiveResourceItem[]> {
    if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
      return [];
    }

    const tmdbId =
      typeof params.tmdbId === "number" && Number.isFinite(params.tmdbId) && params.tmdbId > 0
        ? Math.trunc(params.tmdbId)
        : null;
    const keyword = params.keyword?.trim() ?? "";
    const apiMediaType = resolveApiMediaType(params.mediaType);

    if (tmdbId === null && !keyword) {
      return [];
    }

    const results: HdhiveResourceItem[] = [];
    const seenSlugs = new Set<string>();
    const appendItems = (items: readonly HdhiveResourceItem[]): void => {
      for (const item of items) {
        const key = item.slug || `${item.title}::${item.url}`;
        if (seenSlugs.has(key)) {
          continue;
        }
        seenSlugs.add(key);
        results.push(item);
      }
    };

    if (tmdbId !== null) {
      const query = new URLSearchParams({
        tmdb_id: String(tmdbId),
        media_type: apiMediaType,
      });
      if (params.seasonNumber !== undefined && Number.isFinite(params.seasonNumber)) {
        query.set("season", String(Math.trunc(params.seasonNumber)));
      }
      const res = await this.requestJsonWithAuthRetry({
        method: "GET",
        pathWithQuery: `/api/open/resources?${query.toString()}`,
        allowNotFound: true,
      });
      if (!res.notFound) {
        appendItems(extractResourceItems(res.data));
      }
    }

    if (results.length === 0 && keyword) {
      const query = new URLSearchParams({ keyword });
      if (params.mediaType) {
        query.set("media_type", apiMediaType);
      }
      const res = await this.requestJsonWithAuthRetry({
        method: "GET",
        pathWithQuery: `/api/open/resources?${query.toString()}`,
        allowNotFound: true,
      });
      if (!res.notFound) {
        appendItems(extractResourceItems(res.data));
      }
    }

    return results;
  }

  /**
   * 按需解锁 HDHive 资源获取真实网盘链接。
   * 仅由 `candidate-resolver.ts` 在通过预算与死链门禁后调用。
   */
  async unlockResource(input: HdhiveUnlockInput): Promise<HdhiveUnlockResult> {
    if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: "演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用 HDHive 外网解锁请求",
      };
    }

    const payload = input.providerPayload ?? {};
    const slug =
      input.slug?.trim() ||
      stringField(payload["communitySlug"]) ||
      stringField(payload["slug"]) ||
      "";
    const unlockRef =
      input.unlockRef?.trim() ||
      stringField(payload["unlockRef"]) ||
      slug;

    if (!unlockRef) {
      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: "缺少 HDHive 资源解锁标识，无法取链",
      };
    }

    let token: string;
    try {
      token = await this.auth.getValidAccessToken();
    } catch (error) {
      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: this.sanitizeErrorMessage(error),
      };
    }

    let usedToken = token;
    const endpointPath = `/api/open/resources/${encodeURIComponent(unlockRef)}/unlock`;
    const body = JSON.stringify({
      ...(slug ? { slug } : {}),
      unlock_ref: unlockRef,
    });

    let response: HdhiveHttpResponseLike;
    try {
      response = await this.sendRequest({
        method: "POST",
        pathWithQuery: endpointPath,
        accessToken: usedToken,
        body,
      });

      if (response.status === 401) {
        usedToken = await this.auth.forceRefreshAccessToken(usedToken);
        response = await this.sendRequest({
          method: "POST",
          pathWithQuery: endpointPath,
          accessToken: usedToken,
          body,
        });
      }
    } catch (error) {
      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: this.sanitizeErrorMessage(error, [usedToken]),
      };
    }

    if (response.status === 404 || response.status === 410) {
      const serverMsg = await this.tryReadErrorMessage(response, [usedToken]);
      return {
        ok: false,
        deadLink: true,
        notCharged: true,
        reason: serverMsg || `HDHive 资源不存在或已失效（HTTP ${response.status}）`,
      };
    }

    if (
      response.status === 401 ||
      response.status === 402 ||
      response.status === 403 ||
      response.status === 429
    ) {
      const serverMsg = await this.tryReadErrorMessage(response, [usedToken]);
      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: serverMsg || `HDHive 解锁请求被拒绝（HTTP ${response.status}）`,
      };
    }

    if (!response.ok) {
      const serverMsg = await this.tryReadErrorMessage(response, [usedToken]);
      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: serverMsg || `HDHive 解锁服务异常（HTTP ${response.status}）`,
      };
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch (error) {
      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: `HDHive 解锁响应非合法 JSON：${this.sanitizeErrorMessage(error, [usedToken])}`,
      };
    }

    return this.parseUnlockResponse(data, payload, [usedToken]);
  }

  private parseUnlockResponse(
    data: unknown,
    originalPayload: Record<string, unknown>,
    extraSecrets: readonly string[],
  ): HdhiveUnlockResult {
    if (!isRecord(data)) {
      return {
        ok: false,
        deadLink: false,
        notCharged: true,
        reason: "HDHive 解锁响应格式异常",
      };
    }

    const nested = isRecord(data["data"]) ? data["data"] : data;
    const rawUrl = extractShareUrl(nested) || extractShareUrl(data);
    const envelopeFailed =
      data["ok"] === false ||
      data["success"] === false ||
      (typeof data["code"] === "number" && data["code"] !== 0 && data["code"] !== 200 && !rawUrl);

    if (envelopeFailed || !rawUrl) {
      const rawReason =
        stringField(data["message"]) ||
        stringField(data["msg"]) ||
        stringField(data["error"]) ||
        stringField(nested["message"]) ||
        "";
      const safeReason =
        this.auth.redactSecrets(rawReason, extraSecrets) || "HDHive 解锁未返回可用网盘链接";
      const isDead =
        !NON_DEAD_REASON_EXCLUSION.test(safeReason) && DEAD_LINK_REASON_PATTERN.test(safeReason);
      return {
        ok: false,
        deadLink: isDead,
        notCharged: true,
        reason: safeReason,
      };
    }

    const password =
      extractPassword(nested) ||
      extractPassword(data) ||
      stringField(originalPayload["password"]);
    const driveBrand =
      brandOfUrl(rawUrl) ??
      normalizeDriveBrand(
        nested["drive_brand"] ??
          nested["driveBrand"] ??
          nested["pan_type"] ??
          nested["drive"] ??
          nested["platform"] ??
          data["drive_brand"] ??
          data["pan_type"] ??
          originalPayload["driveBrandHint"],
      );
    const expiresAt =
      stringField(nested["expires_at"] ?? nested["expiresAt"] ?? data["expires_at"]) || undefined;

    return {
      ok: true,
      url: rawUrl,
      ...(password ? { password } : {}),
      ...(driveBrand ? { driveBrand } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    };
  }

  private async requestJsonWithAuthRetry(input: {
    method: "GET" | "POST";
    pathWithQuery: string;
    body?: string;
    allowNotFound: boolean;
  }): Promise<{ status: number; notFound: boolean; data: unknown }> {
    let token = await this.auth.getValidAccessToken();
    let response = await this.sendRequest({
      method: input.method,
      pathWithQuery: input.pathWithQuery,
      accessToken: token,
      ...(input.body !== undefined ? { body: input.body } : {}),
    });

    if (response.status === 401) {
      token = await this.auth.forceRefreshAccessToken(token);
      response = await this.sendRequest({
        method: input.method,
        pathWithQuery: input.pathWithQuery,
        accessToken: token,
        ...(input.body !== undefined ? { body: input.body } : {}),
      });
    }

    if (input.allowNotFound && response.status === 404) {
      return { status: 404, notFound: true, data: null };
    }

    if (response.status === 401 || response.status === 403) {
      throw new HdhiveProtocolError(`HDHive OpenAPI 鉴权失败（HTTP ${response.status}）`);
    }

    if (!response.ok) {
      throw new HdhiveRequestError(`HDHive OpenAPI 请求失败（HTTP ${response.status}）`);
    }

    try {
      const data = await response.json();
      return { status: response.status, notFound: false, data };
    } catch (error) {
      const safe = this.sanitizeErrorMessage(error, [token]);
      throw new HdhiveProtocolError(`HDHive OpenAPI 返回非 JSON 响应：${safe}`);
    }
  }

  private async sendRequest(input: {
    method: "GET" | "POST";
    pathWithQuery: string;
    accessToken: string;
    body?: string;
  }): Promise<HdhiveHttpResponseLike> {
    const url = `${this.baseUrl}${input.pathWithQuery}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${input.accessToken}`,
      Accept: "application/json",
      "User-Agent": "mediary-scout/1.0",
      ...(this.apiKey ? { "X-API-Key": this.apiKey } : {}),
      ...(input.body !== undefined ? { "Content-Type": "application/json" } : {}),
    };

    let response: HdhiveHttpResponseLike;
    try {
      response = await this.fetchFn(url, {
        method: input.method,
        headers,
        ...(input.body !== undefined ? { body: input.body } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (error) {
      const safe = this.sanitizeErrorMessage(error, [input.accessToken]);
      const wrapped = new HdhiveRequestError(`HDHive 网络请求异常：${safe}`);
      if (typeof error === "object" && error !== null && "code" in error) {
        (wrapped as Error & { code?: unknown }).code = (error as { code?: unknown }).code;
      }
      if (typeof error === "object" && error !== null && "cause" in error) {
        (wrapped as Error & { cause?: unknown }).cause = (error as { cause?: unknown }).cause;
      }
      throw wrapped;
    }

    if (REDIRECT_STATUS_CODES.has(response.status)) {
      const location = response.headers?.get("location")?.trim() ?? "";
      const crossOrigin = isCrossOriginLocation(url, location);
      throw new HdhiveProtocolError(
        crossOrigin
          ? `HDHive 拒绝跨源重定向（HTTP ${response.status}），防止凭证泄露`
          : `HDHive 拒绝重定向响应（HTTP ${response.status}），防止凭证泄露`,
      );
    }

    return response;
  }

  private async tryReadErrorMessage(
    response: HdhiveHttpResponseLike,
    extraSecrets: readonly string[],
  ): Promise<string> {
    try {
      const payload = await response.json();
      if (isRecord(payload)) {
        const msg =
          stringField(payload["message"]) ||
          stringField(payload["msg"]) ||
          stringField(payload["error"]);
        return this.auth.redactSecrets(msg, extraSecrets);
      }
    } catch {
      // 忽略非 JSON 错误体
    }
    return "";
  }

  private sanitizeErrorMessage(
    error: unknown,
    extraSecrets: readonly string[] = [],
  ): string {
    const raw = error instanceof Error ? error.message : String(error);
    return redactSecretValues(this.auth.redactSecrets(raw, extraSecrets), [
      this.apiKey,
      ...extraSecrets,
    ]);
  }
}

async function defaultFetch(
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: RequestRedirect;
    signal?: AbortSignal;
  },
): Promise<HdhiveHttpResponseLike> {
  return fetch(url, init);
}

function isCrossOriginLocation(currentUrl: string, location: string): boolean {
  if (!location) {
    return false;
  }
  try {
    const current = new URL(currentUrl);
    const next = new URL(location, currentUrl);
    return next.origin !== current.origin;
  } catch {
    return true;
  }
}

function resolveApiMediaType(mediaType: MediaType | undefined): "movie" | "tv" {
  return mediaType === "tv" || mediaType === "anime" ? "tv" : "movie";
}

function extractResourceItems(payload: unknown): HdhiveResourceItem[] {
  const rawList = collectArrayCandidates(payload, [
    "resources",
    "items",
    "results",
    "list",
    "data",
  ]);
  const items: HdhiveResourceItem[] = [];
  for (const entry of rawList) {
    const parsed = parseResourceItem(entry);
    if (parsed) {
      items.push(parsed);
    }
  }
  return items;
}

function parseResourceItem(entry: unknown): HdhiveResourceItem | null {
  if (!isRecord(entry)) {
    return null;
  }

  const rawSlug =
    entry["slug"] ??
    entry["resource_slug"] ??
    entry["resource_id"] ??
    entry["id"] ??
    entry["uuid"];
  const slug =
    typeof rawSlug === "string"
      ? rawSlug.trim()
      : typeof rawSlug === "number" && Number.isFinite(rawSlug)
        ? String(Math.trunc(rawSlug))
        : "";

  const rawUnlockRef =
    entry["unlock_ref"] ??
    entry["unlockRef"] ??
    entry["unlock_id"] ??
    entry["resource_id"] ??
    slug;
  const unlockRef =
    typeof rawUnlockRef === "string"
      ? rawUnlockRef.trim()
      : typeof rawUnlockRef === "number" && Number.isFinite(rawUnlockRef)
        ? String(Math.trunc(rawUnlockRef))
        : slug;

  const rawUrl = extractShareUrl(entry);
  const unlockCost = parseNonNegativeInt(
    entry["unlock_cost"] ??
      entry["unlockCost"] ??
      entry["cost"] ??
      entry["points"] ??
      entry["price"] ??
      entry["credits"],
  );

  const explicitUnlocked =
    entry["is_unlocked"] === true ||
    entry["isUnlocked"] === true ||
    entry["unlocked"] === true;
  const explicitLocked =
    entry["requires_unlock"] === true ||
    entry["requiresUnlock"] === true ||
    entry["locked"] === true ||
    entry["is_locked"] === true ||
    entry["isLocked"] === true;

  // 若无直出 URL 或需要付费/未解锁，则一律走延迟取链占位，严禁在搜索期扣分
  const requiresUnlock =
    explicitLocked ||
    !rawUrl ||
    (unlockCost > 0 && !explicitUnlocked);

  if (requiresUnlock && !slug && !unlockRef) {
    return null;
  }

  const effectiveSlug = slug || unlockRef || rawUrl;
  const driveBrand =
    (rawUrl ? brandOfUrl(rawUrl) : null) ??
    normalizeDriveBrand(
      entry["drive_brand"] ??
        entry["driveBrand"] ??
        entry["drive_type"] ??
        entry["pan_type"] ??
        entry["drive"] ??
        entry["platform"] ??
        entry["channel"] ??
        entry["type"],
    );

  const title =
    stringField(entry["title"]) ||
    stringField(entry["name"]) ||
    stringField(entry["resource_name"]) ||
    stringField(entry["filename"]) ||
    `HDHive 资源 (${effectiveSlug})`;

  const password = extractPassword(entry);
  const resolution =
    stringField(entry["resolution"]) ||
    stringField(entry["quality"]) ||
    "";
  const datetime =
    stringField(entry["datetime"]) ||
    stringField(entry["updated_at"]) ||
    stringField(entry["created_at"]) ||
    stringField(entry["posted_at"]) ||
    "";

  return {
    slug: effectiveSlug,
    unlockRef: unlockRef || effectiveSlug,
    title,
    url: requiresUnlock ? "" : rawUrl,
    ...(password ? { password } : {}),
    ...(driveBrand ? { driveBrand } : {}),
    requiresUnlock,
    unlockCost: explicitUnlocked && !requiresUnlock ? 0 : unlockCost,
    sizeBytes: parseSizeBytes(entry["size_bytes"] ?? entry["sizeBytes"] ?? entry["size"]),
    resolution,
    datetime,
  };
}

function collectArrayCandidates(payload: unknown, keys: readonly string[]): unknown[] {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (!isRecord(payload)) {
    return [];
  }
  for (const key of keys) {
    const val = payload[key];
    if (Array.isArray(val)) {
      return val;
    }
  }
  const nested = payload["data"];
  if (isRecord(nested)) {
    for (const key of keys) {
      const val = nested[key];
      if (Array.isArray(val)) {
        return val;
      }
    }
  }
  return [];
}

function extractShareUrl(record: Record<string, unknown>): string {
  return (
    stringField(record["share_url"]) ||
    stringField(record["shareUrl"]) ||
    stringField(record["share_link"]) ||
    stringField(record["shareLink"]) ||
    stringField(record["download_url"]) ||
    stringField(record["downloadUrl"]) ||
    stringField(record["url"]) ||
    stringField(record["link"])
  );
}

function extractPassword(record: Record<string, unknown>): string {
  return (
    stringField(record["password"]) ||
    stringField(record["pwd"]) ||
    stringField(record["access_code"]) ||
    stringField(record["accessCode"]) ||
    stringField(record["extract_code"]) ||
    stringField(record["extractCode"]) ||
    stringField(record["code"])
  );
}

export function normalizeDriveBrand(raw: unknown): ResourceType | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const lower = raw.trim().toLowerCase();
  if (!lower) {
    return undefined;
  }
  if (lower === "115" || lower === "pan115" || lower === "115网盘" || lower === "115pan") {
    return "115";
  }
  if (lower === "quark" || lower === "夸克" || lower === "夸克网盘") {
    return "quark";
  }
  if (lower === "uc" || lower === "uc网盘") {
    return "uc";
  }
  if (lower === "tianyi" || lower === "189" || lower === "天翼" || lower === "天翼云盘") {
    return "tianyi";
  }
  if (lower === "123" || lower === "pan123" || lower === "123pan" || lower === "123网盘") {
    return "123";
  }
  if (lower === "guangya" || lower === "光鸭" || lower === "光鸭云盘") {
    return "guangya";
  }
  if (lower === "magnet" || lower === "bt" || lower === "磁力") {
    return "magnet";
  }
  return undefined;
}

function parseNonNegativeInt(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.trunc(raw);
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number.parseInt(raw.trim(), 10);
    return n > 0 ? n : 0;
  }
  return 0;
}

function parseSizeBytes(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(B|KB|K|MB|M|GB|G|TB|T)(?:i?B)?$/i.exec(trimmed);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) {
    return null;
  }
  const unit = match[2].toUpperCase();
  const multiplier = unit.startsWith("T")
    ? 1024 ** 4
    : unit.startsWith("G")
      ? 1024 ** 3
      : unit.startsWith("M")
        ? 1024 ** 2
        : unit.startsWith("K")
          ? 1024
          : 1;
  return Math.round(num * multiplier);
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
