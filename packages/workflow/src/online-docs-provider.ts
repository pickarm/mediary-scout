import { createHash } from "node:crypto";
import type {
  ResourceCandidate,
  ResourceSnapshot,
  ResourceType,
} from "./domain.js";
import { parseGuangYaShareUrl } from "./guangya-client.js";
import { parsePan123ShareUrl } from "./pan123-storage-executor.js";
import type { ResourceProvider, ResourceSearchInput, SearchMediaContext } from "./ports.js";
import { parseQuarkShareUrl, parseUcShareUrl } from "./quark-storage-executor.js";
import {
  classifySourceFailure,
  mergeSourceHealth,
  PanSouProtocolError,
  type SourceHealth,
} from "./resource-source-health.js";
import { normalizeMediaMatchTitle } from "./search-query-parser.js";
import { parsePan115ShareUrl } from "./storage-115-executor.js";
import type { StorageProvider } from "./storage-brands.js";
import { parseTianyiShareUrl } from "./tianyi-storage-executor.js";

export type OnlineDocProviderType = "qq_doc" | "kdocs";

export interface OnlineDocSourceItem {
  id: string;
  label: string;
  providerType: OnlineDocProviderType;
  url: string;
  enabled: boolean;
  /** 生效网盘类型，覆盖巡影六大网盘 */
  driveProviders: StorageProvider[];
}

export interface OnlineDocUrlValidationResult {
  ok: boolean;
  normalizedUrl?: string;
  providerType?: OnlineDocProviderType;
  reason?: string;
}

export interface OnlineDocsFetchInit {
  method: "GET";
  headers: Record<string, string>;
  redirect?: RequestRedirect;
  timeoutMs?: number;
}

export interface OnlineDocsHttpResponse {
  status: number;
  url: string;
  headers: Record<string, string>;
  text: string;
}

export type OnlineDocsFetch = (
  url: string,
  init: OnlineDocsFetchInit,
) => Promise<OnlineDocsHttpResponse>;

export interface OnlineDocsResourceProviderOptions {
  sources: readonly OnlineDocSourceItem[];
  allowedTypes?: readonly ResourceType[];
  fetchImpl?: OnlineDocsFetch;
  now?: () => string;
  nowMs?: () => number;
  requestTimeoutMs?: number;
  cacheTtlMs?: number;
  maxCachedDocs?: number;
  maxRowsPerDoc?: number;
  warn?: (message: string) => void;
}

interface CachedDocEntry {
  rows: ParsedDocRow[];
  fetchedAtMs: number;
  expiresAtMs: number;
}

interface ParsedDocRow {
  title: string;
  normalizedTitle: string;
  links: ParsedDocLink[];
}

interface ParsedDocLink {
  url: string;
  password: string;
  storageProvider: StorageProvider;
  resourceType: ResourceType;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_CACHED_DOCS = 20;
const DEFAULT_MAX_ROWS_PER_DOC = 5000;
const MAX_REDIRECT_HOPS = 3;

const DOC_CACHE_REGISTRY_SYMBOL = Symbol.for("media-track.online-docs.cache");

const QQ_DOC_HOSTS = new Set(["docs.qq.com"]);
const KDOCS_HOSTS = new Set(["www.kdocs.cn", "kdocs.cn"]);

const STORAGE_TO_RESOURCE_TYPE: Record<StorageProvider, ResourceType> = {
  pan115: "115",
  quark: "quark",
  uc: "uc",
  guangya: "guangya",
  tianyi: "tianyi",
  pan123: "123",
};

const RESOURCE_TO_STORAGE_PROVIDER: Partial<Record<ResourceType, StorageProvider>> = {
  "115": "pan115",
  quark: "quark",
  uc: "uc",
  guangya: "guangya",
  tianyi: "tianyi",
  "123": "pan123",
};

/** 仅用于测试清理跨实例缓存，避免测试间互相污染。 */
export function clearOnlineDocsCacheForTests(): void {
  const globalRegistry = globalThis as typeof globalThis & {
    [DOC_CACHE_REGISTRY_SYMBOL]?: Map<string, CachedDocEntry>;
  };
  globalRegistry[DOC_CACHE_REGISTRY_SYMBOL]?.clear();
}

function getSharedDocCache(): Map<string, CachedDocEntry> {
  const globalRegistry = globalThis as typeof globalThis & {
    [DOC_CACHE_REGISTRY_SYMBOL]?: Map<string, CachedDocEntry>;
  };
  if (!globalRegistry[DOC_CACHE_REGISTRY_SYMBOL]) {
    globalRegistry[DOC_CACHE_REGISTRY_SYMBOL] = new Map<string, CachedDocEntry>();
  }
  return globalRegistry[DOC_CACHE_REGISTRY_SYMBOL];
}

function isRehearsalMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEDIA_TRACK_REHEARSAL === "1";
}

function isIpOrPrivateHost(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!clean) return true;
  if (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal") ||
    clean.endsWith(".arpa")
  ) {
    return true;
  }
  // IPv4 字面量
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean)) {
    return true;
  }
  // 纯数字或十六进制 IP（如 2130706433 / 0x7f000001）
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(clean)) {
    return true;
  }
  // IPv6 字面量
  if (clean.includes(":")) {
    return true;
  }
  return false;
}

/**
 * 在线文档链接 SSRF 安全白名单校验：
 * - 仅允许 HTTPS，拒绝 HTTP/file/ftp 等非安全协议；
 * - 拒绝非默认端口、内网 IP、localhost、携带账密及任意第三方域名；
 * - `qq_doc` 仅允许 `https://docs.qq.com/...`；
 * - `kdocs` 仅允许 `https://www.kdocs.cn/...` 或 `https://kdocs.cn/...`。
 */
export function validateOnlineDocUrl(
  rawUrl: string,
  expectedProviderType?: OnlineDocProviderType,
): OnlineDocUrlValidationResult {
  if (typeof rawUrl !== "string") {
    return { ok: false, reason: "文档链接必须为字符串" };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\u0000-\u001f]/.test(trimmed)) {
    return { ok: false, reason: "文档链接不能为空或包含空白控制字符" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "文档链接格式无效" };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "仅允许使用 HTTPS 协议的在线文档链接" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "文档链接不允许包含用户名或密码" };
  }
  if (parsed.port !== "") {
    return { ok: false, reason: "文档链接不允许指定非默认端口" };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (isIpOrPrivateHost(hostname)) {
    return { ok: false, reason: "拒绝访问内网或 IP 直连地址" };
  }

  let detectedProvider: OnlineDocProviderType | null = null;
  if (QQ_DOC_HOSTS.has(hostname)) {
    detectedProvider = "qq_doc";
  } else if (KDOCS_HOSTS.has(hostname)) {
    detectedProvider = "kdocs";
  }

  if (!detectedProvider) {
    return {
      ok: false,
      reason: "仅允许腾讯文档（docs.qq.com）或金山文档（kdocs.cn / www.kdocs.cn）链接",
    };
  }

  if (expectedProviderType && detectedProvider !== expectedProviderType) {
    return {
      ok: false,
      reason:
        expectedProviderType === "qq_doc"
          ? "当前文档类型为腾讯文档，仅允许 https://docs.qq.com/ 域名"
          : "当前文档类型为金山文档，仅允许 https://www.kdocs.cn/ 或 https://kdocs.cn/ 域名",
    };
  }

  if (!parsed.pathname || parsed.pathname === "/") {
    return { ok: false, reason: "文档链接缺少具体的文档路径" };
  }

  parsed.hash = "";
  return {
    ok: true,
    normalizedUrl: parsed.toString(),
    providerType: detectedProvider,
  };
}

/**
 * 通过项目各网盘原生 URL 解析器识别分享链接归属，严格阻断仿冒域名。
 */
export function brandOfUrl(rawUrl: string): {
  storageProvider: StorageProvider;
  resourceType: ResourceType;
  urlPassword: string;
} | null {
  const url = rawUrl.trim();
  if (!url) return null;

  const pan115 = parsePan115ShareUrl(url);
  if (pan115) {
    return {
      storageProvider: "pan115",
      resourceType: "115",
      urlPassword: pan115.receiveCode || extractUrlQueryPassword(url),
    };
  }

  const quark = parseQuarkShareUrl(url);
  if (quark) {
    return {
      storageProvider: "quark",
      resourceType: "quark",
      urlPassword: quark.passcode || extractUrlQueryPassword(url),
    };
  }

  const uc = parseUcShareUrl(url);
  if (uc) {
    return {
      storageProvider: "uc",
      resourceType: "uc",
      urlPassword: uc.passcode || extractUrlQueryPassword(url),
    };
  }

  const guangya = parseGuangYaShareUrl(url);
  if (guangya) {
    return {
      storageProvider: "guangya",
      resourceType: "guangya",
      urlPassword: guangya.code || extractUrlQueryPassword(url),
    };
  }

  const tianyi = parseTianyiShareUrl(url);
  if (tianyi) {
    return {
      storageProvider: "tianyi",
      resourceType: "tianyi",
      urlPassword: tianyi.accessCode || extractUrlQueryPassword(url),
    };
  }

  const pan123 = parsePan123ShareUrl(url);
  if (pan123) {
    return {
      storageProvider: "pan123",
      resourceType: "123",
      urlPassword: pan123.sharePwd || extractUrlQueryPassword(url),
    };
  }

  return null;
}

export class OnlineDocsResourceProvider implements ResourceProvider {
  private readonly sources: readonly OnlineDocSourceItem[];
  private readonly allowedTypes: ReadonlySet<ResourceType> | null;
  private readonly fetchImpl: OnlineDocsFetch;
  private readonly now: () => string;
  private readonly nowMs: () => number;
  private readonly requestTimeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly maxCachedDocs: number;
  private readonly maxRowsPerDoc: number;
  private readonly warn: (message: string) => void;

  constructor(options: OnlineDocsResourceProviderOptions) {
    this.sources = options.sources;
    this.allowedTypes = options.allowedTypes ? new Set(options.allowedTypes) : null;
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.now = options.now ?? (() => new Date().toISOString());
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.maxCachedDocs = Math.max(1, options.maxCachedDocs ?? DEFAULT_MAX_CACHED_DOCS);
    this.maxRowsPerDoc = Math.max(1, options.maxRowsPerDoc ?? DEFAULT_MAX_ROWS_PER_DOC);
    this.warn = options.warn ?? ((message) => console.warn(message));
  }

  async search(input: ResourceSearchInput): Promise<ResourceSnapshot> {
    const keyword = input.keyword.trim();
    const snapshotId = createSnapshotId(keyword, input.workflowRunId);

    // 演练模式硬隔离：严禁发起任何外网 fetch 请求
    if (isRehearsalMode()) {
      return emptySnapshot(snapshotId, keyword, this.now());
    }

    const searchTerms = buildSearchTerms(keyword, input.mediaContext);
    if (searchTerms.length === 0) {
      return emptySnapshot(snapshotId, keyword, this.now());
    }

    const activeSources = this.filterActiveSources();
    if (activeSources.length === 0) {
      return emptySnapshot(snapshotId, keyword, this.now());
    }

    const docOutcomes = await Promise.all(
      activeSources.map(async (source) => {
        try {
          const rows = await this.loadDocumentRows(source);
          return { ok: true as const, source, rows };
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          this.warn(`[online-docs] 文档「${source.label || source.id}」解析失败已跳过：${reason}`);
          return { ok: false as const, source, error };
        }
      }),
    );

    const succeededDocs = docOutcomes.filter((item) => item.ok);
    if (succeededDocs.length === 0) {
      // 仅当全部已启用的有效文档全部失败时才上报真实健康态，单表失效不污染整体结果
      const firstError = docOutcomes.find((item) => !item.ok)?.error;
      const health: SourceHealth = {
        status: classifySourceFailure(firstError),
        source: "online_docs",
      };
      return emptySnapshot(snapshotId, keyword, this.now(), health);
    }

    const candidates: ResourceCandidate[] = [];
    const seenKeys = new Set<string>();

    for (const { source, rows } of succeededDocs) {
      const docAllowedTypes = driveProvidersToResourceTypes(source.driveProviders);
      for (const row of rows) {
        if (!matchesAnySearchTerm(row, searchTerms)) {
          continue;
        }
        for (const link of row.links) {
          if (!docAllowedTypes.has(link.resourceType)) {
            continue;
          }
          if (this.allowedTypes && !this.allowedTypes.has(link.resourceType)) {
            continue;
          }
          const dedupeKey = `${link.resourceType}::${link.url}::${link.password}`;
          if (seenKeys.has(dedupeKey)) {
            continue;
          }
          seenKeys.add(dedupeKey);

          const index = candidates.length;
          candidates.push({
            id: `${snapshotId}_candidate_${index + 1}`,
            snapshotId,
            index,
            title: row.title || keyword,
            type: link.resourceType,
            source: `online_docs:${source.label || source.providerType}`,
            providerPayload: {
              url: link.url,
              password: link.password,
              docId: source.id,
              docLabel: source.label,
              docProvider: source.providerType,
              storageProvider: link.storageProvider,
              datetime: "",
            },
          });
        }
      }
    }

    return {
      id: snapshotId,
      provider: "online_docs",
      keyword,
      candidates,
      createdAt: this.now(),
      sourceHealth: mergeSourceHealth([{ status: "healthy", source: "online_docs" }]),
    };
  }

  private filterActiveSources(): Array<OnlineDocSourceItem & { normalizedUrl: string }> {
    const active: Array<OnlineDocSourceItem & { normalizedUrl: string }> = [];
    for (const item of this.sources) {
      if (!item || !item.enabled) continue;
      const docTypes = driveProvidersToResourceTypes(item.driveProviders);
      if (docTypes.size === 0) continue;
      if (this.allowedTypes) {
        const hasIntersection = [...docTypes].some((t) => this.allowedTypes!.has(t));
        if (!hasIntersection) continue;
      }
      const validation = validateOnlineDocUrl(item.url, item.providerType);
      if (!validation.ok || !validation.normalizedUrl) {
        this.warn(
          `[online-docs] 文档「${item.label || item.id}」链接校验未通过已拦截：${validation.reason ?? "无效地址"}`,
        );
        continue;
      }
      active.push({ ...item, normalizedUrl: validation.normalizedUrl });
    }
    return active;
  }

  private async loadDocumentRows(
    source: OnlineDocSourceItem & { normalizedUrl: string },
  ): Promise<ParsedDocRow[]> {
    const cache = getSharedDocCache();
    const currentMs = this.nowMs();
    const cached = cache.get(source.normalizedUrl);
    if (cached && cached.expiresAtMs > currentMs) {
      // LRU 刷新位置
      cache.delete(source.normalizedUrl);
      cache.set(source.normalizedUrl, cached);
      return cached.rows;
    }
    if (cached) {
      cache.delete(source.normalizedUrl);
    }

    const rawRows =
      source.providerType === "qq_doc"
        ? await this.fetchAndParseQqDoc(source.normalizedUrl)
        : await this.fetchAndParseKdocs(source.normalizedUrl);

    const limitedRows = rawRows.slice(0, this.maxRowsPerDoc);
    this.writeDocCache(source.normalizedUrl, limitedRows, currentMs);
    return limitedRows;
  }

  private writeDocCache(docUrl: string, rows: ParsedDocRow[], currentMs: number): void {
    const cache = getSharedDocCache();
    if (cache.has(docUrl)) {
      cache.delete(docUrl);
    }
    while (cache.size >= this.maxCachedDocs) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
    cache.set(docUrl, {
      rows,
      fetchedAtMs: currentMs,
      expiresAtMs: currentMs + this.cacheTtlMs,
    });
  }

  private async safeFetch(
    url: string,
    expectedProviderType: OnlineDocProviderType,
    extraHeaders?: Record<string, string>,
  ): Promise<OnlineDocsHttpResponse> {
    let currentUrl = url;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const check = validateOnlineDocUrl(currentUrl, expectedProviderType);
      if (!check.ok || !check.normalizedUrl) {
        throw new PanSouProtocolError(`SSRF_BLOCKED: ${check.reason ?? "非法重定向目标"}`);
      }
      const response = await this.fetchImpl(check.normalizedUrl, {
        method: "GET",
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; mediary-scout/1.0)",
          Accept: "application/json, text/plain, text/html, */*",
          ...extraHeaders,
        },
        redirect: "manual",
        timeoutMs: this.requestTimeoutMs,
      });
      if (isRedirectStatus(response.status)) {
        const location = findHeader(response.headers, "location");
        if (!location) {
          throw new PanSouProtocolError(`跳转响应 ${response.status} 缺少 Location 头`);
        }
        currentUrl = new URL(location, check.normalizedUrl).toString();
        continue;
      }
      return response;
    }
    throw new PanSouProtocolError("在线文档跳转次数过多");
  }

  private async fetchAndParseQqDoc(docUrl: string): Promise<ParsedDocRow[]> {
    const docId = extractQqDocId(docUrl);
    if (!docId) {
      throw new PanSouProtocolError("无法从腾讯文档链接中提取文档 ID");
    }

    const opendocUrl = `https://docs.qq.com/dop-api/opendoc?id=${encodeURIComponent(docId)}&normal=1`;
    const opendocResp = await this.safeFetch(opendocUrl, "qq_doc", {
      Referer: "https://docs.qq.com/",
    });
    if (opendocResp.status < 200 || opendocResp.status >= 300) {
      throw new Error(`腾讯文档 opendoc 请求失败: HTTP ${opendocResp.status}`);
    }

    const opendocPayload = parseLooseJson(opendocResp.text);
    const meta = extractQqSheetMeta(opendocPayload, docId);
    const inlineRows = parseTablePayloadToDocRows(opendocPayload);

    const sheetResults: ParsedDocRow[] = [...inlineRows];
    const subIds = meta.subIds.length > 0 ? meta.subIds.slice(0, 5) : [""];

    let sheetFetchSucceeded = false;
    let lastSheetError: unknown = null;

    for (const subId of subIds) {
      const sheetQuery = new URLSearchParams({
        padId: meta.padId,
        normal: "1",
        outformat: "1",
      });
      if (subId) {
        sheetQuery.set("subId", subId);
      }
      const sheetUrl = `https://docs.qq.com/dop-api/get/sheet?${sheetQuery.toString()}`;
      try {
        const sheetResp = await this.safeFetch(sheetUrl, "qq_doc", {
          Referer: docUrl,
        });
        if (sheetResp.status < 200 || sheetResp.status >= 300) {
          throw new Error(`腾讯文档 get/sheet 请求失败: HTTP ${sheetResp.status}`);
        }
        const sheetPayload = parseLooseJson(sheetResp.text);
        if (sheetPayload === null && sheetResp.text.trim().startsWith("<")) {
          throw new PanSouProtocolError("腾讯文档返回非 JSON 页面（可能需要登录或链接未公开）");
        }
        sheetFetchSucceeded = true;
        sheetResults.push(...parseTablePayloadToDocRows(sheetPayload ?? sheetResp.text));
      } catch (err) {
        lastSheetError = err;
      }
    }

    if (!sheetFetchSucceeded && sheetResults.length === 0) {
      if (lastSheetError) throw lastSheetError;
      throw new PanSouProtocolError("腾讯文档未返回有效的表格数据");
    }

    return sheetResults;
  }

  private async fetchAndParseKdocs(docUrl: string): Promise<ParsedDocRow[]> {
    const resolved = await this.resolveKdocsFileId(docUrl);
    if (resolved.inlinePayload !== null && !resolved.fileId) {
      return parseTablePayloadToDocRows(resolved.inlinePayload);
    }
    if (!resolved.fileId) {
      throw new PanSouProtocolError("无法从金山文档链接解析 fileId（短链可能失效或未公开）");
    }

    const sheetUrl = `https://www.kdocs.cn/api/v3/office/file/${encodeURIComponent(resolved.fileId)}/open/sheet`;
    const sheetResp = await this.safeFetch(sheetUrl, "kdocs", {
      Referer: "https://www.kdocs.cn/",
    });
    if (sheetResp.status < 200 || sheetResp.status >= 300) {
      throw new Error(`金山文档表格接口请求失败: HTTP ${sheetResp.status}`);
    }

    const payload = parseLooseJson(sheetResp.text);
    if (payload === null && sheetResp.text.trim().startsWith("<")) {
      throw new PanSouProtocolError("金山文档返回非 JSON 页面（可能需要登录或链接未公开）");
    }
    return parseTablePayloadToDocRows(payload ?? sheetResp.text);
  }

  private async resolveKdocsFileId(
    docUrl: string,
  ): Promise<{ fileId: string | null; inlinePayload: unknown }> {
    const directId = extractDirectKdocsFileId(docUrl);
    if (directId) {
      return { fileId: directId, inlinePayload: null };
    }

    // 处理 https://www.kdocs.cn/l/<slug> 或 https://kdocs.cn/l/<slug> 短链
    let currentUrl = docUrl;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const check = validateOnlineDocUrl(currentUrl, "kdocs");
      if (!check.ok || !check.normalizedUrl) {
        throw new PanSouProtocolError(`SSRF_BLOCKED: ${check.reason ?? "金山文档重定向被拦截"}`);
      }

      const resp = await this.fetchImpl(check.normalizedUrl, {
        method: "GET",
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; mediary-scout/1.0)",
          Accept: "text/html, application/json, */*",
        },
        redirect: "manual",
        timeoutMs: this.requestTimeoutMs,
      });

      if (isRedirectStatus(resp.status)) {
        const location = findHeader(resp.headers, "location");
        if (!location) break;
        const nextUrl = new URL(location, check.normalizedUrl).toString();
        const nextCheck = validateOnlineDocUrl(nextUrl, "kdocs");
        if (!nextCheck.ok || !nextCheck.normalizedUrl) {
          throw new PanSouProtocolError(`SSRF_BLOCKED: ${nextCheck.reason ?? "金山文档跳转目标被拦截"}`);
        }
        const redirectedFileId = extractDirectKdocsFileId(nextCheck.normalizedUrl) ?? extractKdocsSlugId(nextCheck.normalizedUrl);
        if (redirectedFileId && extractDirectKdocsFileId(nextCheck.normalizedUrl)) {
          return { fileId: redirectedFileId, inlinePayload: null };
        }
        currentUrl = nextCheck.normalizedUrl;
        continue;
      }

      if (resp.status < 200 || resp.status >= 300) {
        throw new Error(`金山文档短链解析失败: HTTP ${resp.status}`);
      }

      // 若短链接口直接返回结构化 JSON（含 fileId 或直接表格行）
      const maybeJson = parseLooseJson(resp.text);
      if (maybeJson !== null) {
        const jsonFileId = extractFileIdFromJson(maybeJson);
        if (jsonFileId) {
          return { fileId: jsonFileId, inlinePayload: null };
        }
        const maybeRows = parseTablePayloadToDocRows(maybeJson);
        if (maybeRows.length > 0) {
          return { fileId: null, inlinePayload: maybeJson };
        }
      }

      // 从 HTML 页面内嵌脚本/属性提取 fileId
      const htmlFileId = extractKdocsFileIdFromHtml(resp.text);
      if (htmlFileId) {
        return { fileId: htmlFileId, inlinePayload: null };
      }

      // 最后如果最终响应 URL 中带有明确 fileId
      const respUrlFileId = resp.url ? extractDirectKdocsFileId(resp.url) : null;
      if (respUrlFileId) {
        return { fileId: respUrlFileId, inlinePayload: null };
      }

      return { fileId: null, inlinePayload: null };
    }

    return { fileId: null, inlinePayload: null };
  }
}

function driveProvidersToResourceTypes(
  providers: readonly StorageProvider[],
): Set<ResourceType> {
  const out = new Set<ResourceType>();
  for (const provider of providers) {
    const type = STORAGE_TO_RESOURCE_TYPE[provider];
    if (type) out.add(type);
  }
  return out;
}

export function resourceTypeToStorageProvider(type: ResourceType): StorageProvider | null {
  return RESOURCE_TO_STORAGE_PROVIDER[type] ?? null;
}

function extractQqDocId(docUrl: string): string | null {
  try {
    const parsed = new URL(docUrl);
    const fromQuery = parsed.searchParams.get("id") ?? parsed.searchParams.get("padId");
    if (fromQuery && /^[A-Za-z0-9_-]{4,64}$/.test(fromQuery)) {
      return fromQuery;
    }
    const pathMatch = /^\/(?:sheet|smartsheet|doc|aio)\/([A-Za-z0-9_-]{4,64})/i.exec(parsed.pathname);
    if (pathMatch?.[1]) {
      return pathMatch[1];
    }
    const fallbackMatch = /\/([A-Za-z0-9_-]{8,64})(?:\/|$)/.exec(parsed.pathname);
    return fallbackMatch?.[1] ?? null;
  } catch {
    return null;
  }
}

function extractDirectKdocsFileId(docUrl: string): string | null {
  try {
    const parsed = new URL(docUrl);
    const fromQuery = parsed.searchParams.get("fileId") ?? parsed.searchParams.get("file_id");
    if (fromQuery && /^[A-Za-z0-9_-]{4,64}$/.test(fromQuery)) {
      return fromQuery;
    }
    const pathMatch = /^\/(?:office\/(?:d|file)|p|wo\/s|view\/l|api\/v3\/office\/file)\/([A-Za-z0-9_-]{4,64})/i.exec(
      parsed.pathname,
    );
    return pathMatch?.[1] ?? null;
  } catch {
    return null;
  }
}

function extractKdocsSlugId(docUrl: string): string | null {
  try {
    const parsed = new URL(docUrl);
    const match = /^\/l\/([A-Za-z0-9_-]{4,64})/i.exec(parsed.pathname);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function extractFileIdFromJson(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const direct =
    stringValue(payload["fileId"]) ||
    stringValue(payload["file_id"]) ||
    stringValue(asRecord(payload["data"])["fileId"]) ||
    stringValue(asRecord(payload["data"])["file_id"]) ||
    stringValue(asRecord(payload["file"])["id"]);
  return /^[A-Za-z0-9_-]{4,64}$/.test(direct) ? direct : null;
}

function extractKdocsFileIdFromHtml(html: string): string | null {
  const patterns: readonly RegExp[] = [
    /["']file_id["']\s*:\s*["']([A-Za-z0-9_-]{4,64})["']/i,
    /["']fileId["']\s*:\s*["']([A-Za-z0-9_-]{4,64})["']/i,
    /\/api\/v\d+\/office\/file\/([A-Za-z0-9_-]{4,64})\b/i,
    /\/office\/d\/([A-Za-z0-9_-]{4,64})\b/i,
    /[?&]file_?id=([A-Za-z0-9_-]{4,64})\b/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match?.[1]) return match[1];
  }
  return null;
}

function extractQqSheetMeta(
  payload: unknown,
  fallbackDocId: string,
): { padId: string; subIds: string[] } {
  const subIds: string[] = [];
  let padId = fallbackDocId;

  const visit = (node: unknown, depth: number): void => {
    if (depth > 5 || !node) return;
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 50)) {
        visit(item, depth + 1);
      }
      return;
    }
    if (!isRecord(node)) return;

    const candidatePadId = stringValue(node["padId"]) || stringValue(node["pad_id"]);
    if (candidatePadId && /^[A-Za-z0-9_-]{4,64}$/.test(candidatePadId)) {
      padId = candidatePadId;
    }

    for (const key of ["tabs", "sheetList", "sheets"]) {
      const list = node[key];
      if (Array.isArray(list)) {
        for (const tab of list) {
          if (!isRecord(tab)) continue;
          const sid = stringValue(tab["id"]) || stringValue(tab["subId"]) || stringValue(tab["sheetId"]);
          if (sid && !subIds.includes(sid)) {
            subIds.push(sid);
          }
        }
      }
    }

    for (const childKey of ["clientVars", "collab_client_vars", "data", "body"]) {
      if (node[childKey] !== undefined) {
        visit(node[childKey], depth + 1);
      }
    }
  };

  visit(payload, 0);
  return { padId, subIds };
}

function parseLooseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return null;
    }
  }
  // 兼容带回调函数包装的 JSONP 响应
  const jsonp = /^[A-Za-z0-9_$.]+\(([\s\S]*)\);?$/.exec(trimmed);
  if (jsonp?.[1]) {
    try {
      return JSON.parse(jsonp[1]) as unknown;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 统一解析腾讯文档、金山文档返回的多种表格 JSON/文本形态为结构化文档行。
 */
function parseTablePayloadToDocRows(payload: unknown): ParsedDocRow[] {
  const cellTables: string[][][] = [];
  collectCellTables(payload, cellTables, 0);

  const parsedRows: ParsedDocRow[] = [];
  for (const table of cellTables) {
    const headerColumns = detectHeaderColumnRoles(table[0] ?? []);
    const startIndex = headerColumns.isHeaderRow ? 1 : 0;

    for (let i = startIndex; i < table.length; i += 1) {
      const rowCells = table[i] ?? [];
      const row = parseSingleRowCells(rowCells, headerColumns);
      if (row) {
        parsedRows.push(row);
      }
    }
  }

  return parsedRows;
}

function collectCellTables(node: unknown, out: string[][][], depth: number): void {
  if (depth > 8 || node === null || node === undefined) return;

  if (typeof node === "string") {
    const lines = node
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length > 0 && lines.some((l) => /https?:\/\//i.test(l))) {
      const rows = lines.map((line) => splitDelimitedLine(line));
      out.push(rows);
    }
    return;
  }

  if (Array.isArray(node)) {
    if (node.length === 0) return;

    // 1. 二维单元格矩阵 [[a, b, c], ...]
    if (Array.isArray(node[0])) {
      const matrix = node
        .filter((row): row is unknown[] => Array.isArray(row))
        .map((row) => row.map((cell) => cellToString(cell)).filter((c) => c.length > 0));
      if (matrix.length > 0) {
        out.push(matrix);
      }
      return;
    }

    // 2. 行对象数组：[{ cells: [...] }] / [{ values: [...] }] / [{ title, url, password }]
    if (isRecord(node[0])) {
      const firstKeys = Object.keys(node[0]);
      if (firstKeys.some((k) => k === "cells" || k === "values" || k === "row" || k === "cols")) {
        const matrix: string[][] = [];
        for (const rowObj of node) {
          if (!isRecord(rowObj)) continue;
          const rawCells = rowObj["cells"] ?? rowObj["values"] ?? rowObj["row"] ?? rowObj["cols"];
          if (Array.isArray(rawCells)) {
            const cells = rawCells.map((c) => cellToString(c)).filter((c) => c.length > 0);
            if (cells.length > 0) matrix.push(cells);
          } else if (isRecord(rawCells)) {
            const cells = Object.entries(rawCells)
              .sort(([a], [b]) => compareIndexKeys(a, b))
              .map(([, val]) => cellToString(val))
              .filter((c) => c.length > 0);
            if (cells.length > 0) matrix.push(cells);
          }
        }
        if (matrix.length > 0) {
          out.push(matrix);
          return;
        }
      }

      // 扁平键值行对象数组（如 [{ 片名: "...", 链接: "...", 提取码: "..." }]）
      const hasUrlField = node.some(
        (row) => isRecord(row) && Object.values(row).some((v) => typeof v === "string" && /https?:\/\//i.test(v)),
      );
      if (hasUrlField) {
        const matrix: string[][] = [];
        const orderedKeys = Object.keys(node[0]);
        matrix.push(orderedKeys);
        for (const rowObj of node) {
          if (!isRecord(rowObj)) continue;
          const cells = orderedKeys.map((k) => cellToString(rowObj[k]));
          if (cells.some((c) => c.length > 0)) {
            matrix.push(cells);
          }
        }
        out.push(matrix);
        return;
      }

      // 结构数组（如 sheets: [...], text: [...]）继续递归
      for (const item of node) {
        collectCellTables(item, out, depth + 1);
      }
      return;
    }

    // 3. 字符串数组（每行一条文本）
    if (typeof node[0] === "string") {
      const lines = node
        .filter((s): s is string => typeof s === "string")
        .flatMap((s) => s.split(/\r?\n/))
        .map((s) => s.trim())
        .filter(Boolean);
      if (lines.length > 0 && lines.some((l) => /https?:\/\//i.test(l))) {
        out.push(lines.map((line) => splitDelimitedLine(line)));
      }
    }
    return;
  }

  if (!isRecord(node)) return;

  // 4. 腾讯文档稀疏二维映射：{"0": {"0": ..., "1": ...}} 或 {"0,0": ..., "0,1": ...}
  const sparseRows = tryExtractSparseCellMap(node);
  if (sparseRows.length > 0) {
    out.push(sparseRows);
    return;
  }

  // 5. 常规包装字段向下递归
  for (const key of [
    "rows",
    "sheets",
    "data",
    "body",
    "result",
    "initialAttributedText",
    "text",
    "cells",
    "clientVars",
    "collab_client_vars",
    "related_sheet",
  ]) {
    if (node[key] !== undefined) {
      collectCellTables(node[key], out, depth + 1);
    }
  }
}

function tryExtractSparseCellMap(obj: Record<string, unknown>): string[][] {
  const entries = Object.entries(obj);
  if (entries.length === 0) return [];

  // 形态 A: "row,col": cellValue
  const commaKeys = entries.filter(([k]) => /^\d+,\d+$/.test(k));
  if (commaKeys.length >= 2) {
    const byRow = new Map<number, Array<{ col: number; text: string }>>();
    for (const [k, v] of commaKeys) {
      const [rStr, cStr] = k.split(",");
      const rowIdx = Number(rStr);
      const colIdx = Number(cStr);
      const text = cellToString(v);
      if (!text) continue;
      const list = byRow.get(rowIdx) ?? [];
      list.push({ col: colIdx, text });
      byRow.set(rowIdx, list);
    }
    return [...byRow.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, cells]) => cells.sort((a, b) => a.col - b.col).map((c) => c.text));
  }

  // 形态 B: "0": { "0": cell, "1": cell }
  const numericRowEntries = entries.filter(([k, v]) => /^\d+$/.test(k) && isRecord(v));
  if (numericRowEntries.length >= 1) {
    const rows: string[][] = [];
    for (const [, rowVal] of numericRowEntries.sort(([a], [b]) => Number(a) - Number(b))) {
      const rowObj = rowVal as Record<string, unknown>;
      const cells = Object.entries(rowObj)
        .filter(([colKey]) => /^\d+$/.test(colKey))
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([, cellVal]) => cellToString(cellVal))
        .filter((s) => s.length > 0);
      if (cells.length > 0) rows.push(cells);
    }
    if (rows.some((r) => r.some((c) => /https?:\/\//i.test(c)))) {
      return rows;
    }
  }

  return [];
}

function cellToString(cell: unknown): string {
  if (typeof cell === "string") return cell.trim();
  if (typeof cell === "number" && Number.isFinite(cell)) return String(cell);
  if (Array.isArray(cell)) {
    return cell.map((item) => cellToString(item)).filter(Boolean).join(" ").trim();
  }
  if (isRecord(cell)) {
    // 腾讯文档单元格常把文本放在 "2" / "1" / "v" / "text" / "value" / "formattedValue" / "link"
    for (const key of ["value", "formattedValue", "text", "v", "2", "1", "0", "url", "link"]) {
      const candidate = cell[key];
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
      if (isRecord(candidate)) {
        const nested = cellToString(candidate);
        if (nested) return nested;
      }
    }
  }
  return "";
}

function splitDelimitedLine(line: string): string[] {
  if (line.includes("\t")) {
    return line.split("\t").map((s) => s.trim()).filter(Boolean);
  }
  if (line.includes("|")) {
    return line.split("|").map((s) => s.trim()).filter(Boolean);
  }
  if (line.includes(",")) {
    return line.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return [line];
}

function compareIndexKeys(a: string, b: string): number {
  const nA = Number(a);
  const nB = Number(b);
  if (Number.isInteger(nA) && Number.isInteger(nB)) return nA - nB;
  return a.localeCompare(b);
}

interface HeaderColumnRoles {
  isHeaderRow: boolean;
  passwordCols: Set<number>;
  titleCols: Set<number>;
}

function detectHeaderColumnRoles(firstRow: readonly string[]): HeaderColumnRoles {
  const passwordCols = new Set<number>();
  const titleCols = new Set<number>();
  if (firstRow.length === 0) {
    return { isHeaderRow: false, passwordCols, titleCols };
  }

  const hasAnyUrl = firstRow.some((cell) => /https?:\/\//i.test(cell));
  if (hasAnyUrl) {
    return { isHeaderRow: false, passwordCols, titleCols };
  }

  let headerSignalCount = 0;
  firstRow.forEach((rawCell, idx) => {
    const cell = rawCell.trim().toLowerCase();
    if (!cell) return;
    if (/^(?:提取码|密码|访问码|口令|验证码|pwd|password|passcode|code)$/.test(cell) || /提取码|访问码|密码/.test(cell)) {
      passwordCols.add(idx);
      headerSignalCount += 1;
    } else if (/^(?:片名|名称|剧名|电影|资源名称|资源名|标题|title|name)$/.test(cell) || /片名|剧名|标题|名称/.test(cell)) {
      titleCols.add(idx);
      headerSignalCount += 1;
    } else if (/链接|地址|网盘|url|link|备注|画质|格式|大小|年份/.test(cell)) {
      headerSignalCount += 1;
    }
  });

  return {
    isHeaderRow: headerSignalCount >= 1,
    passwordCols,
    titleCols,
  };
}

const URL_EXTRACT_RE = /https?:\/\/[^\s<>"'`，,;；（）()【】\[\]]+/gi;
const EXPLICIT_PASSWORD_RE =
  /(?:提取码|密码|访问码|口令|pwd|passcode|password)\s*[:：=\s]\s*([A-Za-z0-9_-]{3,16})/i;
const HEADER_PASSWORD_CELL_RE = /^[A-Za-z0-9_-]{3,16}$/;
const BARE_PASSWORD_CELL_RE = /^[A-Za-z0-9]{4,6}$/;
const QUALITY_CODEC_TOKEN_RE =
  /^(?:480p|720p|1080p|1080i|2160p|4320p|hevc|h264|h265|x264|x265|av1|bdmv|remux|bluray|webdl|hdtv|hdr10|dovi|aac|flac|dts|truehd|atmos)$/i;
const YEAR_TOKEN_RE = /^(?:19\d{2}|20\d{2})$/;

function parseSingleRowCells(
  cells: readonly string[],
  header: HeaderColumnRoles,
): ParsedDocRow | null {
  if (cells.length === 0) return null;

  interface UrlHit {
    cellIndex: number;
    url: string;
    storageProvider: StorageProvider;
    resourceType: ResourceType;
    urlPassword: string;
    trailingCodeInSameCell: string;
  }

  const hits: UrlHit[] = [];
  const passwordByCell = new Map<number, string>();
  const titleParts: string[] = [];

  cells.forEach((rawCell, idx) => {
    const cell = rawCell.trim();
    if (!cell) return;

    // 1. 提取当前格内所有网盘分享 URL
    const matches = [...cell.matchAll(URL_EXTRACT_RE)];
    let strippedForTitle = cell;
    for (const match of matches) {
      const cleanedUrl = trimTrailingUrlPunctuation(match[0]);
      const brand = brandOfUrl(cleanedUrl);
      if (!brand) continue;

      const afterUrl = cell.slice((match.index ?? 0) + match[0].length);
      const inlinePwd = EXPLICIT_PASSWORD_RE.exec(afterUrl)?.[1] ?? "";
      hits.push({
        cellIndex: idx,
        url: cleanedUrl,
        storageProvider: brand.storageProvider,
        resourceType: brand.resourceType,
        urlPassword: brand.urlPassword,
        trailingCodeInSameCell: inlinePwd,
      });
      strippedForTitle = strippedForTitle.replace(match[0], " ");
    }

    // 2. 提取提取码信息
    const explicitPwd = EXPLICIT_PASSWORD_RE.exec(cell)?.[1] ?? "";
    if (explicitPwd) {
      passwordByCell.set(idx, explicitPwd);
      strippedForTitle = strippedForTitle.replace(EXPLICIT_PASSWORD_RE, " ");
    } else if (matches.length === 0 && header.passwordCols.has(idx)) {
      if (HEADER_PASSWORD_CELL_RE.test(cell) && !QUALITY_CODEC_TOKEN_RE.test(cell)) {
        passwordByCell.set(idx, cell);
        return;
      }
    } else if (
      matches.length === 0 &&
      idx > 0 &&
      BARE_PASSWORD_CELL_RE.test(cell) &&
      !QUALITY_CODEC_TOKEN_RE.test(cell) &&
      !YEAR_TOKEN_RE.test(cell)
    ) {
      // 无表头时仅接受不属于年份/画质/编码词的 4~6 位独立码
      passwordByCell.set(idx, cell);
      return;
    }

    // 3. 收集标题片段（排除纯提取码列与空余片段）
    if (header.passwordCols.has(idx) && matches.length === 0) {
      return;
    }
    const cleanPart = strippedForTitle
      .replace(/(?:网盘链接|分享链接|链接|地址)\s*[:：]?/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleanPart) return;

    if (header.titleCols.has(idx) || matches.length === 0 || cleanPart.length >= 2) {
      titleParts.push(cleanPart);
    }
  });

  if (hits.length === 0) return null;

  const links: ParsedDocLink[] = hits.map((hit, hitIdx) => {
    let password = hit.urlPassword || hit.trailingCodeInSameCell;

    if (!password) {
      // 优先查找紧跟在当前链接后面的提取码单元格（如紧邻的下一列）
      const nextCellPwd = passwordByCell.get(hit.cellIndex + 1);
      if (nextCellPwd) {
        password = nextCellPwd;
      } else if (hits.length === 1) {
        // 若该行只有一个链接，任意明确提取码列都归属该链接
        const firstPwd = passwordByCell.values().next().value;
        if (firstPwd) {
          password = firstPwd;
        }
      } else {
        // 多个链接时，按距离最近的后续提取码或同行唯一提取码配对
        const nextHitCellIdx = hits[hitIdx + 1]?.cellIndex ?? Number.POSITIVE_INFINITY;
        for (const [pwdCellIdx, pwdVal] of passwordByCell.entries()) {
          if (pwdCellIdx >= hit.cellIndex && pwdCellIdx < nextHitCellIdx) {
            password = pwdVal;
            break;
          }
        }
      }
    }

    return {
      url: hit.url,
      password,
      storageProvider: hit.storageProvider,
      resourceType: hit.resourceType,
    };
  });

  const title = titleParts.join(" ").replace(/\s+/g, " ").trim();
  const normalizedTitle = normalizeMediaMatchTitle(title);
  if (!title && !normalizedTitle) return null;

  return {
    title,
    normalizedTitle,
    links,
  };
}

function trimTrailingUrlPunctuation(url: string): string {
  return url.replace(/[.,;!?'"\])】）>]+$/, "");
}

function extractUrlQueryPassword(url: string): string {
  try {
    const parsed = new URL(url);
    for (const key of ["pwd", "password", "passcode", "accessCode", "code", "提取码"]) {
      const value = parsed.searchParams.get(key)?.trim();
      if (value) return value;
    }
    return "";
  } catch {
    return "";
  }
}

function buildSearchTerms(
  keyword: string,
  mediaContext?: SearchMediaContext,
): Array<{ rawLower: string; normalized: string }> {
  const candidates = [
    keyword,
    mediaContext?.title,
    mediaContext?.originalTitle,
    ...(mediaContext?.aliases ?? []),
  ];
  const terms: Array<{ rawLower: string; normalized: string }> = [];
  const seen = new Set<string>();

  for (const raw of candidates) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const normalized = normalizeMediaMatchTitle(trimmed);
    const rawLower = trimmed.toLowerCase();
    const dedupeKey = `${normalized}::${rawLower}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    terms.push({ rawLower, normalized });
  }
  return terms;
}

function matchesAnySearchTerm(
  row: ParsedDocRow,
  terms: ReadonlyArray<{ rawLower: string; normalized: string }>,
): boolean {
  const rowLower = row.title.toLowerCase();
  const rowNorm = row.normalizedTitle;

  for (const term of terms) {
    if (term.normalized) {
      if (term.normalized.length === 1) {
        if (rowNorm === term.normalized) return true;
      } else if (
        rowNorm.includes(term.normalized) ||
        (rowNorm.length >= 2 && term.normalized.includes(rowNorm))
      ) {
        return true;
      }
    }
    if (term.rawLower.length >= 2 && rowLower.includes(term.rawLower)) {
      return true;
    }
  }
  return false;
}

async function defaultFetch(
  url: string,
  init: OnlineDocsFetchInit,
): Promise<OnlineDocsHttpResponse> {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    redirect: init.redirect ?? "manual",
    signal: AbortSignal.timeout(init.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const text = isRedirectStatus(response.status) ? "" : await response.text();
  return {
    status: response.status,
    url: response.url || url,
    headers,
    text,
  };
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function findHeader(headers: Record<string, string>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function emptySnapshot(
  id: string,
  keyword: string,
  createdAt: string,
  health?: SourceHealth,
): ResourceSnapshot {
  const snapshot: ResourceSnapshot = {
    id,
    provider: "online_docs",
    keyword,
    candidates: [],
    createdAt,
  };
  if (health) {
    snapshot.sourceHealth = mergeSourceHealth([health]);
  } else {
    snapshot.sourceHealth = mergeSourceHealth([{ status: "healthy", source: "online_docs" }]);
  }
  return snapshot;
}

function createSnapshotId(keyword: string, workflowRunId?: string): string {
  const hash = createHash("sha1").update(`online_docs:${keyword}`).digest("hex").slice(0, 12);
  return workflowRunId ? `online_docs_${workflowRunId}_${hash}` : `online_docs_${hash}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}
