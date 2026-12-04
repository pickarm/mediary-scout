/**
 * 豆瓣客户端：支持扫码登录、手动 Cookie 清洗解析、公开 UID RSS 兜底、
 * 移动端 H5 接口与网页端降级分页抓取、条目详情（IMDb/年份/类型）解析、
 * 随机节流与 403/418 风控识别。
 *
 * 安全红线：任何错误消息、返回值或日志严禁包含 Cookie / dbcl2 / ck 明文。
 */

export type DoubanAuthMode = "cookie" | "public_uid";

export interface DoubanCookieParts {
  rawCookie: string;
  dbcl2?: string;
  ck?: string;
  bid?: string;
  uid?: string;
}

export interface DoubanQrLoginSession {
  token: string;
  qrUrl: string;
  qrImageUrl?: string;
  expiresAt: string;
}

export type DoubanQrLoginStatus =
  | "waiting"
  | "scanned"
  | "confirmed"
  | "expired"
  | "error";

export interface DoubanQrLoginPollResult {
  status: DoubanQrLoginStatus;
  message: string;
  /** 仅在扫码确认成功当次返回供服务端加密/存库使用，禁止透传前端或日志。 */
  cookie?: string;
  uid?: string;
  nickname?: string;
}

export interface DoubanConnectionTestResult {
  ok: boolean;
  mode: DoubanAuthMode;
  uid: string | null;
  nickname: string | null;
  sampleCount: number;
  message: string;
}

export interface DoubanWishItem {
  doubanId: string;
  title: string;
  originalTitle?: string;
  year: number | null;
  mediaTypeHint: "movie" | "tv" | "unknown";
  wishedAt: string | null;
  url: string;
  comment?: string;
  source: "h5" | "web" | "rss";
}

export interface DoubanWishPageResult {
  items: DoubanWishItem[];
  total: number | null;
  hasMore: boolean;
  nextStart: number;
  source: "h5" | "web" | "rss";
}

export interface DoubanSubjectDetail {
  doubanId: string;
  title: string;
  originalTitle: string | null;
  aliases: string[];
  imdbId: string | null;
  year: number | null;
  mediaTypeHint: "movie" | "tv" | "unknown";
  episodeCount: number | null;
  directors: string[];
  actors: string[];
}

export class DoubanBlockedOrAuthError extends Error {
  readonly statusCode: number;
  readonly endpoint: string;
  readonly reason: string;

  constructor(input: { statusCode: number; endpoint: string; reason: string }) {
    const safeReason = redactDoubanSecrets(input.reason);
    super(`豆瓣请求受限或登录失效（HTTP ${input.statusCode}，${input.endpoint}）：${safeReason}`);
    this.name = "DoubanBlockedOrAuthError";
    this.statusCode = input.statusCode;
    this.endpoint = input.endpoint;
    this.reason = safeReason;
  }
}

export class DoubanClientError extends Error {
  constructor(message: string) {
    super(redactDoubanSecrets(message));
    this.name = "DoubanClientError";
  }
}

export interface DoubanClientOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  throttleRangeMs?: readonly [number, number];
  userAgent?: string;
  timeoutMs?: number;
}

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const DEFAULT_MOBILE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50";
const DEFAULT_THROTTLE_RANGE: readonly [number, number] = [1200, 2000];
const DEFAULT_TIMEOUT_MS = 15_000;

/** 对任意文本中的豆瓣敏感凭证（dbcl2/ck/bid/Cookie 头）进行脱敏替换。 */
export function redactDoubanSecrets(text: string): string {
  return text
    .replace(/\b(dbcl2|ck|bid)\s*=\s*"?[^";\s]+"?/gi, "$1=[已脱敏]")
    .replace(/\b(cookie|set-cookie)\s*:\s*[^\r\n]+/gi, "$1: [已脱敏]");
}

/** 清洗并解析用户粘贴或扫码取得的豆瓣 Cookie，提取 dbcl2/ck/bid 与 uid。 */
export function parseDoubanCookie(rawCookie: string): DoubanCookieParts {
  const cleaned = rawCookie
    .replace(/[\r\n\t]+/g, " ")
    .replace(/^cookie:\s*/i, "")
    .trim();
  if (!cleaned) {
    return { rawCookie: "" };
  }

  const pairs = new Map<string, string>();
  const normalizedSegments: string[] = [];

  for (const part of cleaned.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const name = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (!name || !value) continue;
    pairs.set(name.toLowerCase(), value);
    normalizedSegments.push(`${name}=${value}`);
  }

  const dbcl2 = pairs.get("dbcl2");
  const ck = pairs.get("ck");
  const bid = pairs.get("bid");
  const uidMatch = dbcl2 ? /^"?(\d+):/.exec(dbcl2) : null;
  const uid = uidMatch?.[1];

  return {
    rawCookie: normalizedSegments.join("; "),
    ...(dbcl2 !== undefined ? { dbcl2 } : {}),
    ...(ck !== undefined ? { ck } : {}),
    ...(bid !== undefined ? { bid } : {}),
    ...(uid !== undefined ? { uid } : {}),
  };
}

export class DoubanClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly nowImpl: () => number;
  private readonly randomImpl: () => number;
  private readonly throttleRangeMs: readonly [number, number];
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private hasPerformedNetworkCall = false;

  constructor(options: DoubanClientOptions = {}) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.sleepImpl =
      options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.nowImpl = options.now ?? (() => Date.now());
    this.randomImpl = options.random ?? (() => Math.random());
    this.throttleRangeMs = options.throttleRangeMs ?? DEFAULT_THROTTLE_RANGE;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** 按 1.2~2.0 秒随机区间节流，避免高频触发豆瓣 403/418 风控。 */
  private async throttleIfNeeded(): Promise<void> {
    if (!this.hasPerformedNetworkCall) {
      this.hasPerformedNetworkCall = true;
      return;
    }
    const [minMs, maxMs] = this.throttleRangeMs;
    if (maxMs <= 0) {
      return;
    }
    const low = Math.max(0, minMs);
    const high = Math.max(low, maxMs);
    const delayMs = Math.round(low + this.randomImpl() * (high - low));
    if (delayMs > 0) {
      await this.sleepImpl(delayMs);
    }
  }

  private async request(
    url: string,
    init: RequestInit & { endpointLabel: string; skipThrottle?: boolean },
  ): Promise<Response> {
    if (!init.skipThrottle) {
      await this.throttleIfNeeded();
    }
    const { endpointLabel, skipThrottle: _skip, ...fetchInit } = init;
    const response = await this.fetchImpl(url, {
      ...fetchInit,
      signal: fetchInit.signal ?? AbortSignal.timeout(this.timeoutMs),
    });
    if (response.status === 403 || response.status === 418) {
      throw new DoubanBlockedOrAuthError({
        statusCode: response.status,
        endpoint: endpointLabel,
        reason: response.status === 418 ? "触发豆瓣反爬限制（418）" : "访问被拒绝或 Cookie 已失效（403）",
      });
    }
    if (response.url && /sec\.douban\.com|accounts\.douban\.com\/passport\/login/i.test(response.url)) {
      throw new DoubanBlockedOrAuthError({
        statusCode: 403,
        endpoint: endpointLabel,
        reason: "请求被重定向至豆瓣登录或安全验证页",
      });
    }
    return response;
  }

  /** 发起豆瓣 App 扫码登录，获取二维码内容与轮询 token。 */
  async beginQrLogin(): Promise<DoubanQrLoginSession> {
    const response = await this.request(
      "https://accounts.douban.com/j/mobile/login/qrlogin_code",
      {
        method: "GET",
        endpointLabel: "qrlogin_code",
        skipThrottle: true,
        headers: {
          "User-Agent": this.userAgent,
          Referer: "https://accounts.douban.com/passport/login",
          Accept: "application/json, text/plain, */*",
        },
      },
    );
    if (!response.ok) {
      throw new DoubanClientError(`获取豆瓣登录二维码失败（HTTP ${response.status}）`);
    }
    const raw: unknown = await response.json().catch(() => null);
    const record = asRecord(raw);
    const payload = asRecord(record["payload"] ?? record["data"] ?? record);
    const token =
      stringOrUndefined(payload["code"]) ??
      stringOrUndefined(payload["token"]) ??
      stringOrUndefined(record["code"]) ??
      stringOrUndefined(record["token"]);
    if (!token) {
      throw new DoubanClientError("豆瓣扫码接口未返回有效的二维码 token");
    }

    const qrImageUrl =
      stringOrUndefined(payload["img"]) ??
      stringOrUndefined(payload["qrcode"]) ??
      stringOrUndefined(record["img"]);
    const qrUrl =
      stringOrUndefined(payload["url"]) ??
      stringOrUndefined(payload["qr_url"]) ??
      stringOrUndefined(payload["login_url"]) ??
      `https://accounts.douban.com/j/mobile/login/qrlogin_confirm?code=${encodeURIComponent(token)}`;

    return {
      token,
      qrUrl,
      ...(qrImageUrl !== undefined ? { qrImageUrl } : {}),
      expiresAt: new Date(this.nowImpl() + 3 * 60 * 1000).toISOString(),
    };
  }

  /** 轮询豆瓣扫码登录状态，确认后提取 dbcl2/ck/bid 与 UID、昵称。 */
  async pollQrLogin(token: string): Promise<DoubanQrLoginPollResult> {
    const normalizedToken = token.trim();
    if (!normalizedToken) {
      return { status: "error", message: "缺少二维码 token" };
    }
    const url = `https://accounts.douban.com/j/mobile/login/qrlogin_status?code=${encodeURIComponent(normalizedToken)}`;
    const response = await this.request(url, {
      method: "GET",
      endpointLabel: "qrlogin_status",
      skipThrottle: true,
      headers: {
        "User-Agent": this.userAgent,
        Referer: "https://accounts.douban.com/passport/login",
        Accept: "application/json, text/plain, */*",
      },
    });
    if (!response.ok) {
      throw new DoubanClientError(`轮询豆瓣扫码状态失败（HTTP ${response.status}）`);
    }

    const raw: unknown = await response.json().catch(() => null);
    const record = asRecord(raw);
    const payload = asRecord(record["payload"] ?? record["data"] ?? record);
    const rawStatus =
      payload["login_status"] ??
      payload["status"] ??
      record["login_status"] ??
      record["status"];
    const statusText = typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : String(rawStatus ?? "");

    if (
      statusText === "wait" ||
      statusText === "waiting" ||
      statusText === "not_scanned" ||
      statusText === "0" ||
      statusText === ""
    ) {
      return { status: "waiting", message: "等待豆瓣 App 扫码" };
    }

    if (statusText === "scan" || statusText === "scanned" || statusText === "confirming" || statusText === "1") {
      return { status: "scanned", message: "已扫码，请在豆瓣 App 内确认登录" };
    }

    if (statusText === "expired" || statusText === "timeout" || statusText === "invalid" || statusText === "-1") {
      return { status: "expired", message: "二维码已过期，请刷新重试" };
    }

    if (
      statusText === "login" ||
      statusText === "confirmed" ||
      statusText === "success" ||
      statusText === "2"
    ) {
      const cookieHeaderStrings = collectSetCookieHeaders(response.headers);
      const bodyCookies = extractCookiesFromPayload(payload);
      const mergedRawCookie = buildCookieStringFromSources([
        ...cookieHeaderStrings,
        ...bodyCookies,
      ]);
      const parsed = parseDoubanCookie(mergedRawCookie);
      if (!parsed.rawCookie || !parsed.dbcl2) {
        return {
          status: "error",
          message: "豆瓣扫码确认成功，但未收到有效的登录 Cookie（dbcl2）",
        };
      }

      const userInfo = asRecord(payload["user_info"] ?? payload["account"] ?? record["user_info"]);
      let uid =
        stringOrUndefined(userInfo["uid"]) ??
        stringOrUndefined(userInfo["id"]) ??
        stringOrUndefined(payload["uid"]) ??
        parsed.uid;
      let nickname =
        stringOrUndefined(userInfo["name"]) ??
        stringOrUndefined(userInfo["nickname"]) ??
        stringOrUndefined(payload["nickname"]) ??
        stringOrUndefined(payload["name"]);

      if (!uid || !nickname) {
        try {
          const profile = await this.fetchProfileByCookie(parsed.rawCookie, uid);
          uid = uid ?? profile.uid ?? undefined;
          nickname = nickname ?? profile.nickname ?? undefined;
        } catch {
          // 获取昵称失败不影响登录成功，使用已有 uid 即可
        }
      }

      return {
        status: "confirmed",
        message: "豆瓣扫码登录成功",
        cookie: parsed.rawCookie,
        ...(uid !== undefined ? { uid } : {}),
        ...(nickname !== undefined ? { nickname } : {}),
      };
    }

    return {
      status: "error",
      message: `未知的豆瓣扫码状态：${statusText}`,
    };
  }

  /** 测试豆瓣连接（Cookie 模式或公开 UID 模式），返回脱敏档案与样本数量。 */
  async testConnection(input: {
    cookie?: string;
    uid?: string;
  }): Promise<DoubanConnectionTestResult> {
    const parsedCookie = input.cookie ? parseDoubanCookie(input.cookie) : { rawCookie: "" };
    const cleanUidInput = input.uid?.trim() || "";

    if (parsedCookie.rawCookie) {
      let uid = cleanUidInput || parsedCookie.uid || null;
      let nickname: string | null = null;
      try {
        const profile = await this.fetchProfileByCookie(parsedCookie.rawCookie, uid ?? undefined);
        uid = uid ?? profile.uid;
        nickname = profile.nickname;
        if (!uid) {
          return {
            ok: false,
            mode: "cookie",
            uid: null,
            nickname: null,
            sampleCount: 0,
            message: "Cookie 未能识别到豆瓣用户 UID，请确认粘贴了包含 dbcl2 的完整 Cookie",
          };
        }
        const page = await this.fetchWishPage({
          uid,
          cookie: parsedCookie.rawCookie,
          start: 0,
          count: 10,
        });
        return {
          ok: true,
          mode: "cookie",
          uid,
          nickname,
          sampleCount: page.total ?? page.items.length,
          message: `Cookie 验证通过${nickname ? `（${nickname}）` : ""}，检测到想看条目 ${page.total ?? page.items.length} 条`,
        };
      } catch (error) {
        if (error instanceof DoubanBlockedOrAuthError) {
          return {
            ok: false,
            mode: "cookie",
            uid,
            nickname,
            sampleCount: 0,
            message: error.message,
          };
        }
        return {
          ok: false,
          mode: "cookie",
          uid,
          nickname,
          sampleCount: 0,
          message: error instanceof Error ? redactDoubanSecrets(error.message) : "Cookie 连接测试失败",
        };
      }
    }

    if (!cleanUidInput) {
      return {
        ok: false,
        mode: "public_uid",
        uid: null,
        nickname: null,
        sampleCount: 0,
        message: "请先扫码、填写 Cookie 或输入公开豆瓣 UID",
      };
    }

    try {
      const rss = await this.fetchPublicRssWish(cleanUidInput);
      return {
        ok: true,
        mode: "public_uid",
        uid: cleanUidInput,
        nickname: rss.nickname,
        sampleCount: rss.items.length,
        message: `公开 RSS 验证通过${rss.nickname ? `（${rss.nickname}）` : ""}，读取到近期想看 ${rss.items.length} 条`,
      };
    } catch (error) {
      return {
        ok: false,
        mode: "public_uid",
        uid: cleanUidInput,
        nickname: null,
        sampleCount: 0,
        message: error instanceof Error ? redactDoubanSecrets(error.message) : "公开 UID 验证失败",
      };
    }
  }

  /**
   * 抓取用户「想看」分页列表：
   * - 有 Cookie 时优先使用移动端 H5 Rexxar 接口；非 403/418 异常降级至网页端 HTML；
   * - 仅配置公开 UID 时使用公开 RSS 兜底。
   */
  async fetchWishPage(input: {
    uid?: string;
    cookie?: string;
    start?: number;
    count?: number;
  }): Promise<DoubanWishPageResult> {
    const start = Math.max(0, input.start ?? 0);
    const count = Math.min(50, Math.max(1, input.count ?? 50));
    const parsedCookie = input.cookie ? parseDoubanCookie(input.cookie) : { rawCookie: "" };
    const uid = input.uid?.trim() || parsedCookie.uid || "";

    if (!uid) {
      throw new DoubanClientError("抓取豆瓣想看列表缺少用户 UID");
    }

    if (parsedCookie.rawCookie) {
      try {
        return await this.fetchWishPageViaH5(uid, parsedCookie.rawCookie, start, count);
      } catch (error) {
        if (error instanceof DoubanBlockedOrAuthError) {
          throw error;
        }
        return await this.fetchWishPageViaWeb(uid, parsedCookie.rawCookie, start);
      }
    }

    if (start > 0) {
      return { items: [], total: null, hasMore: false, nextStart: start, source: "rss" };
    }
    const rss = await this.fetchPublicRssWish(uid);
    return {
      items: rss.items,
      total: rss.items.length,
      hasMore: false,
      nextStart: rss.items.length,
      source: "rss",
    };
  }

  private async fetchWishPageViaH5(
    uid: string,
    cookie: string,
    start: number,
    count: number,
  ): Promise<DoubanWishPageResult> {
    const url =
      `https://m.douban.com/rexxar/api/v2/user/${encodeURIComponent(uid)}/interests` +
      `?type=movie&status=wish&start=${start}&count=${count}&for_mobile=1`;
    const response = await this.request(url, {
      method: "GET",
      endpointLabel: "h5_wish",
      headers: {
        "User-Agent": DEFAULT_MOBILE_USER_AGENT,
        Referer: "https://m.douban.com/",
        Accept: "application/json, text/plain, */*",
        Cookie: cookie,
      },
    });
    if (!response.ok) {
      throw new DoubanClientError(`豆瓣 H5 想看接口返回 HTTP ${response.status}`);
    }
    const data: unknown = await response.json().catch(() => null);
    if (!isRecord(data) || !Array.isArray(data["interests"])) {
      throw new DoubanClientError("豆瓣 H5 想看接口响应缺少 interests 数组");
    }

    const total = optionalInt(data["total"]);
    const items: DoubanWishItem[] = [];
    for (const entry of data["interests"]) {
      if (!isRecord(entry)) continue;
      const subject = asRecord(entry["subject"]);
      const doubanId = stringOrUndefined(subject["id"]) ?? extractSubjectId(stringOrUndefined(subject["url"]) ?? "");
      const title = decodeHtmlEntities(stringOrUndefined(subject["title"]) ?? "");
      if (!doubanId || !title) continue;

      const rawType = (stringOrUndefined(subject["type"]) ?? "").toLowerCase();
      const mediaTypeHint: DoubanWishItem["mediaTypeHint"] =
        rawType === "tv" ? "tv" : rawType === "movie" ? "movie" : "unknown";
      const originalTitle = decodeHtmlEntities(stringOrUndefined(subject["original_title"]) ?? "");
      const year = parseYear(subject["year"] ?? subject["pubdate"] ?? subject["card_subtitle"]);
      const wishedAt = normalizeDateString(stringOrUndefined(entry["create_time"]));
      const comment = stringOrUndefined(entry["comment"]);

      items.push({
        doubanId,
        title,
        ...(originalTitle && originalTitle !== title ? { originalTitle } : {}),
        year,
        mediaTypeHint,
        wishedAt,
        url: stringOrUndefined(subject["url"]) ?? `https://movie.douban.com/subject/${doubanId}/`,
        ...(comment ? { comment } : {}),
        source: "h5",
      });
    }

    const nextStart = start + data["interests"].length;
    const hasMore =
      total !== null
        ? nextStart < total && data["interests"].length > 0
        : data["interests"].length >= count;

    return {
      items,
      total,
      hasMore,
      nextStart,
      source: "h5",
    };
  }

  private async fetchWishPageViaWeb(
    uid: string,
    cookie: string,
    start: number,
  ): Promise<DoubanWishPageResult> {
    const url =
      `https://movie.douban.com/people/${encodeURIComponent(uid)}/wish` +
      `?start=${start}&sort=time&rating=all&filter=all&mode=grid`;
    const response = await this.request(url, {
      method: "GET",
      endpointLabel: "web_wish",
      headers: {
        "User-Agent": this.userAgent,
        Referer: "https://movie.douban.com/",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        Cookie: cookie,
      },
    });
    if (!response.ok) {
      throw new DoubanClientError(`豆瓣网页想看列表返回 HTTP ${response.status}`);
    }
    const html = await response.text();
    if (/accounts\.douban\.com\/passport\/login|请先登录/i.test(html) && !/class=["']item\b/i.test(html)) {
      throw new DoubanBlockedOrAuthError({
        statusCode: 403,
        endpoint: "web_wish",
        reason: "豆瓣网页端要求重新登录或触发风控拦截",
      });
    }
    return parseWebWishHtml(html, start);
  }

  private async fetchPublicRssWish(uid: string): Promise<{
    nickname: string | null;
    items: DoubanWishItem[];
  }> {
    const url = `https://www.douban.com/feed/people/${encodeURIComponent(uid)}/interests`;
    const response = await this.request(url, {
      method: "GET",
      endpointLabel: "public_rss",
      headers: {
        "User-Agent": this.userAgent,
        Accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
      },
    });
    if (!response.ok) {
      throw new DoubanClientError(`豆瓣公开 RSS 返回 HTTP ${response.status}`);
    }
    const xml = await response.text();
    return parseDoubanRssXml(xml);
  }

  private async fetchProfileByCookie(
    cookie: string,
    knownUid?: string,
  ): Promise<{ uid: string | null; nickname: string | null }> {
    const url = knownUid
      ? `https://movie.douban.com/people/${encodeURIComponent(knownUid)}/`
      : "https://movie.douban.com/mine";
    const response = await this.request(url, {
      method: "GET",
      endpointLabel: "profile",
      headers: {
        "User-Agent": this.userAgent,
        Referer: "https://movie.douban.com/",
        Cookie: cookie,
      },
    });
    if (!response.ok) {
      throw new DoubanClientError(`读取豆瓣个人主页失败（HTTP ${response.status}）`);
    }
    const html = await response.text();
    if (/accounts\.douban\.com\/passport\/login/i.test(response.url || "") || /<title>\s*登录豆瓣\s*<\/title>/i.test(html)) {
      throw new DoubanBlockedOrAuthError({
        statusCode: 403,
        endpoint: "profile",
        reason: "Cookie 登录态已失效，已跳转登录页",
      });
    }
    const peopleMatch = /\/people\/([A-Za-z0-9_.-]+)\//i.exec(response.url || html);
    const uid = knownUid ?? peopleMatch?.[1] ?? null;
    const nicknameMatch =
      /<div class="info">\s*<h1>([^<\n]+)/i.exec(html) ??
      /<title>\s*([^<\n]+?)的电影主页\s*<\/title>/i.exec(html) ??
      /<span class="nav-user-account">\s*<span>([^<]+?)的账号/i.exec(html);
    const nickname = nicknameMatch?.[1] ? decodeHtmlEntities(nicknameMatch[1].trim()) : null;
    return { uid, nickname };
  }

  /** 抓取豆瓣条目详情页（`https://movie.douban.com/subject/{doubanId}/`），提取 IMDb ID、年份、类型提示与别名。 */
  async fetchSubjectDetail(
    doubanId: string,
    opts?: { cookie?: string },
  ): Promise<DoubanSubjectDetail> {
    const cleanId = doubanId.trim();
    if (!/^\d+$/.test(cleanId)) {
      throw new DoubanClientError(`无效的豆瓣条目 ID：${cleanId}`);
    }
    const parsedCookie = opts?.cookie ? parseDoubanCookie(opts.cookie) : { rawCookie: "" };
    const url = `https://movie.douban.com/subject/${encodeURIComponent(cleanId)}/`;
    const headers: Record<string, string> = {
      "User-Agent": this.userAgent,
      Referer: "https://movie.douban.com/",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    };
    if (parsedCookie.rawCookie) {
      headers.Cookie = parsedCookie.rawCookie;
    }

    const response = await this.request(url, {
      method: "GET",
      endpointLabel: `subject/${cleanId}`,
      headers,
    });
    if (!response.ok) {
      throw new DoubanClientError(`抓取豆瓣条目 ${cleanId} 失败（HTTP ${response.status}）`);
    }
    const html = await response.text();
    if (/检测到有异常请求|sec\.douban\.com/i.test(html)) {
      throw new DoubanBlockedOrAuthError({
        statusCode: 403,
        endpoint: `subject/${cleanId}`,
        reason: "触发豆瓣异常请求验证码页",
      });
    }
    return parseSubjectDetailHtml(cleanId, html);
  }
}

export function parseWebWishHtml(html: string, start: number): DoubanWishPageResult {
  const items: DoubanWishItem[] = [];
  const itemBlocks = html.split(/<div\s+class=["']item\b[^>]*>/i).slice(1);

  for (const block of itemBlocks) {
    const idMatch = /href=["']https?:\/\/movie\.douban\.com\/subject\/(\d+)\//i.exec(block);
    const doubanId = idMatch?.[1];
    if (!doubanId) continue;

    const titleMatch =
      /<li\s+class=["']title["'][^>]*>[\s\S]*?<em[^>]*>([\s\S]*?)<\/em>/i.exec(block) ??
      /<a[^>]+href=["']https?:\/\/movie\.douban\.com\/subject\/\d+\/["'][^>]*title=["']([^"']+)["']/i.exec(block);
    const rawTitleLine = stripHtmlTags(titleMatch?.[1] ?? "").trim();
    if (!rawTitleLine) continue;

    const parts = rawTitleLine.split(/\s*\/\s*/).map((s) => s.trim()).filter(Boolean);
    const title = decodeHtmlEntities(parts[0] ?? rawTitleLine);
    const originalTitle = parts.length > 1 ? decodeHtmlEntities(parts[1] ?? "") : undefined;

    const introMatch = /<li\s+class=["']intro["'][^>]*>([\s\S]*?)<\/li>/i.exec(block);
    const introText = stripHtmlTags(introMatch?.[1] ?? "");
    const year = parseYear(introText);

    const dateMatch = /<span\s+class=["']date["'][^>]*>([\s\S]*?)<\/span>/i.exec(block);
    const wishedAt = normalizeDateString(stripHtmlTags(dateMatch?.[1] ?? "").trim());

    const commentMatch = /<span\s+class=["']comment["'][^>]*>([\s\S]*?)<\/span>/i.exec(block);
    const comment = decodeHtmlEntities(stripHtmlTags(commentMatch?.[1] ?? "").trim());

    items.push({
      doubanId,
      title,
      ...(originalTitle && originalTitle !== title ? { originalTitle } : {}),
      year,
      mediaTypeHint: "unknown",
      wishedAt,
      url: `https://movie.douban.com/subject/${doubanId}/`,
      ...(comment ? { comment } : {}),
      source: "web",
    });
  }

  const totalMatch = /<span\s+class=["']subject-num["'][^>]*>[^/]*\/\s*(\d+)<\/span>/i.exec(html);
  const total = totalMatch?.[1] ? Number(totalMatch[1]) : null;
  const hasNextLink = /<span\s+class=["']next["'][^>]*>\s*<a\s+href=/i.test(html);
  const nextStart = start + items.length;
  const hasMore = hasNextLink || (total !== null && nextStart < total && items.length > 0);

  return {
    items,
    total,
    hasMore,
    nextStart,
    source: "web",
  };
}

export function parseDoubanRssXml(xml: string): {
  nickname: string | null;
  items: DoubanWishItem[];
} {
  const channelTitleMatch = /<channel>[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i.exec(xml);
  const rawChannelTitle = channelTitleMatch?.[1]?.trim() ?? "";
  const nickname = rawChannelTitle ? rawChannelTitle.replace(/的收藏$/u, "").trim() || null : null;

  const items: DoubanWishItem[] = [];
  const itemMatches = xml.matchAll(/<item>([\s\S]*?)<\/item>/gi);
  for (const match of itemMatches) {
    const body = match[1] ?? "";
    const titleRaw = extractXmlTag(body, "title");
    const link = extractXmlTag(body, "link");
    const pubDate = extractXmlTag(body, "pubDate");

    if (!titleRaw || !/^想看/.test(titleRaw)) {
      continue;
    }
    const doubanId = extractSubjectId(link);
    if (!doubanId) {
      continue;
    }
    const cleanedTitle = decodeHtmlEntities(
      titleRaw
        .replace(/^想看/, "")
        .replace(/^《|》$/g, "")
        .trim(),
    );
    if (!cleanedTitle) continue;

    items.push({
      doubanId,
      title: cleanedTitle,
      year: null,
      mediaTypeHint: "unknown",
      wishedAt: normalizeDateString(pubDate),
      url: link || `https://movie.douban.com/subject/${doubanId}/`,
      source: "rss",
    });
  }

  return { nickname, items };
}

export function parseSubjectDetailHtml(doubanId: string, html: string): DoubanSubjectDetail {
  const h1Match = /<span\s+property=["']v:itemreviewed["'][^>]*>([\s\S]*?)<\/span>/i.exec(html);
  const splitHeading = splitSubjectHeading(h1Match?.[1] ?? "");
  const yearMatch = /<span\s+class=["']year["'][^>]*>\((\d{4})\)<\/span>/i.exec(html);
  const year = yearMatch?.[1] ? Number(yearMatch[1]) : parseYear(html.slice(0, 6000));

  const infoSectionMatch = /<div\s+id=["']info["'][^>]*>([\s\S]*?)<\/div>/i.exec(html);
  const infoHtml = infoSectionMatch?.[1] ?? html;
  const infoText = decodeHtmlEntities(
    infoHtml
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  );

  const imdbMatch = /IMDb\s*[:：]\s*(tt\d+)/i.exec(infoText) ?? /\b(tt\d{5,10})\b/i.exec(infoText);
  const imdbId = imdbMatch?.[1] ? imdbMatch[1].toLowerCase() : null;

  const episodeMatch = /集数\s*[:：]\s*(\d+)/i.exec(infoText);
  const episodeCount = episodeMatch?.[1] ? Number(episodeMatch[1]) : null;

  const hasSeasonSelector = /id=["']season["']/i.test(html) || /单集片长\s*[:：]/i.test(infoText);
  const mediaTypeHint: DoubanSubjectDetail["mediaTypeHint"] =
    episodeCount !== null || hasSeasonSelector ? "tv" : /片长\s*[:：]/i.test(infoText) ? "movie" : "unknown";

  const aliasLineMatch = /又名\s*[:：]\s*([^\n]+)/i.exec(infoText);
  const aliases = aliasLineMatch?.[1]
    ? aliasLineMatch[1]
        .split(/\s*\/\s*/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const title = splitHeading.title || `豆瓣条目 ${doubanId}`;
  const originalTitle = splitHeading.originalTitle;

  const directorsMatch = /导演\s*[:：]\s*([^\n]+)/i.exec(infoText);
  const directors = directorsMatch?.[1]
    ? directorsMatch[1].split(/\s*\/\s*/).map((s) => s.trim()).filter(Boolean)
    : [];

  const actorsMatch = /主演\s*[:：]\s*([^\n]+)/i.exec(infoText);
  const actors = actorsMatch?.[1]
    ? actorsMatch[1].split(/\s*\/\s*/).map((s) => s.trim()).filter(Boolean).slice(0, 10)
    : [];

  return {
    doubanId,
    title,
    originalTitle,
    aliases,
    imdbId,
    year,
    mediaTypeHint,
    episodeCount,
    directors,
    actors,
  };
}

function collectSetCookieHeaders(headers: Headers): string[] {
  const maybeGetSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof maybeGetSetCookie === "function") {
    const list = maybeGetSetCookie.call(headers);
    if (Array.isArray(list) && list.length > 0) {
      return list;
    }
  }
  const combined = headers.get("set-cookie");
  return combined ? [combined] : [];
}

function extractCookiesFromPayload(payload: Record<string, unknown>): string[] {
  const out: string[] = [];
  const directCookie = stringOrUndefined(payload["cookie"]);
  if (directCookie) out.push(directCookie);
  const cookiesVal = payload["cookies"];
  if (Array.isArray(cookiesVal)) {
    for (const item of cookiesVal) {
      if (typeof item === "string") {
        out.push(item);
      } else if (isRecord(item)) {
        const name = stringOrUndefined(item["name"]);
        const value = stringOrUndefined(item["value"]);
        if (name && value) out.push(`${name}=${value}`);
      }
    }
  } else if (isRecord(cookiesVal)) {
    for (const [k, v] of Object.entries(cookiesVal)) {
      if (typeof v === "string" && v) {
        out.push(`${k}=${v}`);
      }
    }
  }
  for (const key of ["dbcl2", "ck", "bid"] as const) {
    const v = stringOrUndefined(payload[key]);
    if (v) out.push(`${key}=${v}`);
  }
  return out;
}

function buildCookieStringFromSources(sources: string[]): string {
  const map = new Map<string, string>();
  const cookieAttrs = new Set([
    "path",
    "domain",
    "expires",
    "max-age",
    "samesite",
    "secure",
    "httponly",
    "priority",
  ]);
  for (const source of sources) {
    // 兼容单个 Set-Cookie 合并字符串按逗号拆多个 cookie（避开 Expires=Wed, 01 Jan... 中的逗号）
    const chunks = source.split(/,(?=\s*[A-Za-z0-9_.-]+=)/);
    for (const chunk of chunks) {
      for (const part of chunk.split(";")) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx <= 0) continue;
        const name = trimmed.slice(0, eqIdx).trim();
        const value = trimmed.slice(eqIdx + 1).trim();
        if (!name || !value) continue;
        if (cookieAttrs.has(name.toLowerCase())) continue;
        map.set(name, value);
      }
    }
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function extractXmlTag(xml: string, tag: string): string {
  const match = new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`, "i").exec(xml);
  return (match?.[1] ?? "").trim();
}

function extractSubjectId(url: string): string | undefined {
  const match = /\/subject\/(\d+)/i.exec(url);
  return match?.[1];
}

function parseYear(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1880 && raw <= 2100) {
    return raw;
  }
  if (typeof raw === "string") {
    const match = /\b(19\d{2}|20\d{2})\b/.exec(raw);
    if (match?.[1]) return Number(match[1]);
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const y = parseYear(entry);
      if (y !== null) return y;
    }
  }
  return null;
}

function normalizeDateString(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    return trimmed;
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    return new Date(parsedMs).toISOString();
  }
  return trimmed;
}

function optionalInt(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : null;
}

function isSeasonOrTagOnlySuffix(text: string): boolean {
  return /^(?:最终季(?:\s*Part\s*[0-9IVX]+)?|Final\s*Season(?:\s*Part\s*[0-9IVX]+)?|Season\s*0*\d+(?:\s*Part\s*[0-9IVX]+)?|S0*\d+(?:\s*Part\s*[0-9IVX]+)?|Part\s*[0-9IVX]+|OVA|OAD|SP|3D|4K|IMAX|HD|BD)$/i.test(
    text.trim(),
  );
}

/**
 * 拆分豆瓣详情页 `v:itemreviewed` 标题中的中文片名与外文原名：
 * 1. 先在未压平多空白前处理换行与 2 个以上空格分隔；
 * 2. 再处理单空格拼接的“中文片名 外文原名”，避免误伤《X战警》《PS4》或纯季号后缀。
 */
function splitSubjectHeading(rawHtmlContent: string): {
  title: string;
  originalTitle: string | null;
} {
  const withoutTags = decodeHtmlEntities(rawHtmlContent.replace(/<[^>]+>/g, " ")).trim();
  if (!withoutTags) {
    return { title: "", originalTitle: null };
  }

  const multiSpaceParts = withoutTags
    .split(/\s*\r?\n\s*|\s{2,}/)
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  if (multiSpaceParts.length >= 2) {
    const candidateTitle = multiSpaceParts[0]!;
    const candidateOriginal = multiSpaceParts.slice(1).join(" ").trim();
    if (candidateTitle && candidateOriginal && !isSeasonOrTagOnlySuffix(candidateOriginal)) {
      return {
        title: candidateTitle,
        originalTitle: candidateOriginal,
      };
    }
  }

  const normalized = withoutTags.replace(/\s+/g, " ").trim();
  const cjkLatinMatch =
    /^(.*?[\u4e00-\u9fff\u3400-\u4dbf][^\s]*)\s+([A-Za-z\u00C0-\u024F0-9][^\u4e00-\u9fff\u3400-\u4dbf]*)$/u.exec(
      normalized,
    );
  if (cjkLatinMatch) {
    const candidateTitle = cjkLatinMatch[1]!.trim();
    const candidateOriginal = cjkLatinMatch[2]!.trim();
    if (
      /[\u4e00-\u9fff\u3400-\u4dbf]/u.test(candidateTitle) &&
      /[A-Za-z\u00C0-\u024F]/u.test(candidateOriginal) &&
      candidateOriginal.length >= 2 &&
      !isSeasonOrTagOnlySuffix(candidateOriginal)
    ) {
      return {
        title: candidateTitle,
        originalTitle: candidateOriginal,
      };
    }
  }

  return {
    title: normalized,
    originalTitle: null,
  };
}

function stripHtmlTags(raw: string): string {
  return raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function stringOrUndefined(value: unknown): string | undefined {
  if (typeof value === "string") {
    const t = value.trim();
    return t.length > 0 ? t : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}
