import { describe, expect, it, vi } from "vitest";
import {
  OpenListError,
  OpenListHttpClient,
  createOpenListClient,
  normalizeOpenListPath,
  redactOpenListSecrets,
  shouldIgnoreOpenListEntryName,
  testOpenListConnection,
  validateOpenListBaseUrl,
} from "../src/strm/openlist-client.js";
import {
  buildStrmSettingsView,
  decryptStrmSecret,
  encryptStrmSecret,
  isMaskedStrmSecretPlaceholder,
  maskStrmSecret,
} from "../src/strm/strm-store.js";
import {
  createDefaultStrmArtworkOptions,
  createDefaultStrmScraperConfig,
  createDefaultStrmSettings,
} from "../src/strm/types.js";

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("OpenList 地址校验、路径规范化与隐藏项过滤", () => {
  it("允许合法 http/https 地址并去除末尾斜杠，拒绝非法协议、内嵌账密及查询串", () => {
    expect(validateOpenListBaseUrl("http://127.0.0.1:5244/")).toBe("http://127.0.0.1:5244");
    expect(validateOpenListBaseUrl("https://alist.example.com/sub///")).toBe(
      "https://alist.example.com/sub",
    );

    expect(() => validateOpenListBaseUrl("")).toThrow(OpenListError);
    expect(() => validateOpenListBaseUrl("ftp://127.0.0.1:5244")).toThrow(/http:\/\/ 或 https:\/\//);
    expect(() => validateOpenListBaseUrl("file:///etc/passwd")).toThrow(/http:\/\/ 或 https:\/\//);
    expect(() => validateOpenListBaseUrl("http://admin:superpass@127.0.0.1:5244")).toThrow(
      /禁止内嵌账号密码/,
    );
    expect(() => validateOpenListBaseUrl("https://alist.example.com/?token=abc")).toThrow(
      /查询参数或锚点/,
    );
  });

  it("规范化路径并拦截目录穿越与空字节", () => {
    expect(normalizeOpenListPath("")).toBe("/");
    expect(normalizeOpenListPath("\\115\\电影\\沙丘\\")).toBe("/115/电影/沙丘");
    expect(() => normalizeOpenListPath("/movies/../secret")).toThrow(/目录穿越/);
    expect(() => normalizeOpenListPath("/movies/\0bad")).toThrow(/空字节/);
  });

  it("自动过滤回收站与隐藏项名称", () => {
    expect(shouldIgnoreOpenListEntryName("@Recycle")).toBe(true);
    expect(shouldIgnoreOpenListEntryName("@recycle")).toBe(true);
    expect(shouldIgnoreOpenListEntryName("#recycle")).toBe(true);
    expect(shouldIgnoreOpenListEntryName("@eaDir")).toBe(true);
    expect(shouldIgnoreOpenListEntryName(".DS_Store")).toBe(true);
    expect(shouldIgnoreOpenListEntryName(".xunying-strm-mount-sentinel")).toBe(true);
    expect(shouldIgnoreOpenListEntryName("沙丘 (2021).mkv")).toBe(false);
  });
});

describe("OpenListHttpClient 接口交互与安全边界", () => {
  it("token 模式通过 /api/me 与 /api/fs/list 完成连通性检测", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, method: init?.method ?? "GET", auth: headers.get("Authorization") });
      if (url.endsWith("/api/me")) {
        return jsonResponse({ code: 200, message: "success", data: { username: "admin" } });
      }
      if (url.endsWith("/api/fs/list")) {
        return jsonResponse({
          code: 200,
          message: "success",
          data: {
            total: 4,
            provider: "Root",
            content: [
              { name: "115网盘", is_dir: true, size: 0, modified: "2026-12-01", sign: "" },
              { name: "@Recycle", is_dir: true, size: 0, modified: "2026-12-01", sign: "" },
              { name: ".hidden", is_dir: false, size: 12, modified: "2026-12-01", sign: "" },
              { name: "夸克网盘", is_dir: true, size: 0, modified: "2026-12-01", sign: "" },
            ],
          },
        });
      }
      throw new Error(`未预期的请求：${url}`);
    });

    const client = createOpenListClient({
      baseUrl: "http://127.0.0.1:5244/",
      authMode: "token",
      token: "alist-static-secret-token",
      fetchImpl: fetchMock,
    });

    const result = await client.testConnection();
    expect(result.ok).toBe(true);
    expect(result.username).toBe("admin");
    expect(result.rootCount).toBe(2);
    expect(calls.every((c) => c.auth === "alist-static-secret-token")).toBe(true);
  });

  it("password 模式自动登录换取 JWT，并在 401 过期时自动重新登录重试一次", async () => {
    let loginCount = 0;
    let listCount = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith("/api/auth/login")) {
        loginCount += 1;
        const body = JSON.parse(String(init?.body)) as { username: string; password: string };
        expect(body).toEqual({ username: "scout", password: "my-secret-password-99" });
        return jsonResponse({
          code: 200,
          message: "success",
          data: { token: `jwt-token-v${loginCount}` },
        });
      }
      if (url.endsWith("/api/fs/list")) {
        listCount += 1;
        if (listCount === 1) {
          expect(headers.get("Authorization")).toBe("jwt-token-v1");
          return jsonResponse({ code: 401, message: "token is expired" }, 200);
        }
        expect(headers.get("Authorization")).toBe("jwt-token-v2");
        return jsonResponse({
          code: 200,
          message: "success",
          data: {
            total: 3,
            provider: "115",
            content: [
              { name: "#recycle", is_dir: true, size: 0, modified: "2026-12-01", sign: "" },
              { name: "@eaDir", is_dir: true, size: 0, modified: "2026-12-01", sign: "" },
              {
                name: "流浪地球2.mkv",
                is_dir: false,
                size: 12345678,
                modified: "2026-12-01T10:00:00Z",
                sign: "sig-xyz",
              },
            ],
          },
        });
      }
      throw new Error(`未预期的请求：${url}`);
    });

    const client = new OpenListHttpClient({
      baseUrl: "https://ol.example.com",
      authMode: "password",
      username: "scout",
      password: "my-secret-password-99",
      fetchImpl: fetchMock,
    });

    const listed = await client.listDirectory("/115/电影", { page: 2, perPage: 50, refresh: true });
    expect(loginCount).toBe(2);
    expect(listCount).toBe(2);
    expect(listed.path).toBe("/115/电影");
    expect(listed.page).toBe(2);
    expect(listed.perPage).toBe(50);
    expect(listed.provider).toBe("115");
    expect(listed.items).toEqual([
      {
        name: "流浪地球2.mkv",
        isDir: false,
        size: 12345678,
        modified: "2026-12-01T10:00:00Z",
        sign: "sig-xyz",
      },
    ]);
  });

  it("downloadFile 优先使用 raw_url 且对跨源直链剥离 Authorization 头；无 raw_url 时回退 /d/... 附带 sign", async () => {
    const authSeenByHost = new Map<string, string | null>();
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      authSeenByHost.set(url.host, headers.get("Authorization"));

      if (url.pathname === "/api/fs/get") {
        const body = JSON.parse(String(init?.body)) as { path: string };
        if (body.path === "/movies/demo.srt") {
          return jsonResponse({
            code: 200,
            message: "success",
            data: {
              name: "demo.srt",
              is_dir: false,
              size: 14,
              modified: "2026-12-01",
              sign: "s1",
              raw_url: "https://cdn.cloud-storage.example/files/demo.srt?tk=1",
              provider: "115",
            },
          });
        }
        return jsonResponse({
          code: 200,
          message: "success",
          data: {
            name: "中文 字幕.ass",
            is_dir: false,
            size: 9,
            modified: "2026-12-01",
            sign: "sig+123",
            raw_url: "",
            provider: "Local",
          },
        });
      }

      if (url.host === "cdn.cloud-storage.example") {
        return new Response("1\n00:00:01,000", {
          status: 200,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }

      if (url.pathname.startsWith("/d/")) {
        expect(url.pathname).toBe("/d/movies/%E4%B8%AD%E6%96%87%20%E5%AD%97%E5%B9%95.ass");
        expect(url.searchParams.get("sign")).toBe("sig+123");
        return new Response("ass-bytes", {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        });
      }

      throw new Error(`未预期的请求：${url.toString()}`);
    });

    const client = createOpenListClient({
      baseUrl: "http://127.0.0.1:5244",
      authMode: "token",
      token: "secret-openlist-token",
      fetchImpl: fetchMock,
    });

    const res1 = await client.downloadFile("/movies/demo.srt");
    expect(res1.buffer.toString("utf8")).toBe("1\n00:00:01,000");
    expect(res1.fileName).toBe("demo.srt");
    expect(authSeenByHost.get("cdn.cloud-storage.example")).toBeNull();

    const res2 = await client.downloadFile("/movies/中文 字幕.ass");
    expect(res2.buffer.toString("utf8")).toBe("ass-bytes");
    expect(authSeenByHost.get("127.0.0.1:5244")).toBe("secret-openlist-token");
  });

  it("downloadFile 在元数据体积或流式读取超过 maxBytes 时立即中止报错", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/fs/get")) {
        const body = JSON.parse(String(init?.body)) as { path: string };
        if (body.path === "/big-meta.bin") {
          return jsonResponse({
            code: 200,
            message: "success",
            data: { name: "big-meta.bin", is_dir: false, size: 1024, raw_url: "" },
          });
        }
        return jsonResponse({
          code: 200,
          message: "success",
          data: { name: "stream-over.bin", is_dir: false, size: 0, raw_url: "" },
        });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(64));
          controller.enqueue(new Uint8Array(64));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    });

    const client = createOpenListClient({
      baseUrl: "http://127.0.0.1:5244",
      authMode: "token",
      token: "tok-limit",
      fetchImpl: fetchMock,
    });

    await expect(client.downloadFile("/big-meta.bin", { maxBytes: 100 })).rejects.toMatchObject({
      code: "DOWNLOAD_TOO_LARGE",
    });
    await expect(client.downloadFile("/stream-over.bin", { maxBytes: 100 })).rejects.toMatchObject({
      code: "DOWNLOAD_TOO_LARGE",
    });
  });

  it("uploadFile 与 removeFiles 正确携带 Header/请求体并拒绝非法文件名", async () => {
    const captured: {
      uploadHeaders?: Headers;
      uploadBody?: string;
      removePayload?: unknown;
    } = {};

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/fs/put")) {
        expect(init?.method).toBe("PUT");
        captured.uploadHeaders = new Headers(init?.headers);
        const body = init?.body as Uint8Array;
        captured.uploadBody = Buffer.from(body).toString("utf8");
        return jsonResponse({ code: 200, message: "success", data: {} });
      }
      if (url.endsWith("/api/fs/remove")) {
        expect(init?.method).toBe("POST");
        captured.removePayload = JSON.parse(String(init?.body));
        return jsonResponse({ code: 200, message: "success", data: {} });
      }
      throw new Error(`未预期的请求：${url}`);
    });

    const client = createOpenListClient({
      baseUrl: "http://127.0.0.1:5244",
      authMode: "token",
      token: "tok-upload",
      fetchImpl: fetchMock,
    });

    await client.uploadFile("/115/电影/沙丘 (2021)/movie.nfo", "<movie><title>沙丘</title></movie>", {
      contentType: "application/xml; charset=utf-8",
    });
    expect(captured.uploadHeaders?.get("Authorization")).toBe("tok-upload");
    expect(captured.uploadHeaders?.get("File-Path")).toBe(
      encodeURIComponent("/115/电影/沙丘 (2021)/movie.nfo"),
    );
    expect(captured.uploadHeaders?.get("Content-Type")).toBe("application/xml; charset=utf-8");
    expect(captured.uploadBody).toBe("<movie><title>沙丘</title></movie>");

    await client.removeFiles("/115/电影/沙丘 (2021)", ["old.mkv", "old.srt"]);
    expect(captured.removePayload).toEqual({
      dir: "/115/电影/沙丘 (2021)",
      names: ["old.mkv", "old.srt"],
    });

    await expect(client.removeFiles("/115/电影", ["../escape.mkv"])).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
  });

  it("所有异常信息与 testOpenListConnection 返回均严格脱敏，绝不泄露 token 或 password 明文", async () => {
    const secretToken = "ol_super_secret_token_987654";
    const secretPassword = "MyUltraSecretPassword!@#";

    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(
        `{"code":500,"message":"upstream failed with Authorization: Bearer ${secretToken} and password=${secretPassword}"}`,
        { status: 500 },
      );
    });

    const testResult = await testOpenListConnection({
      baseUrl: "http://127.0.0.1:5244",
      authMode: "token",
      token: secretToken,
      password: secretPassword,
      fetchImpl: fetchMock,
    });

    expect(testResult.ok).toBe(false);
    expect(testResult.message).not.toContain(secretToken);
    expect(testResult.message).not.toContain(secretPassword);
    expect(testResult.message).toContain("[REDACTED]");

    const invalidUrlTest = await testOpenListConnection({
      baseUrl: `http://admin:${secretPassword}@127.0.0.1:5244`,
      authMode: "password",
      username: "admin",
      password: secretPassword,
      fetchImpl: fetchMock,
    });
    expect(invalidUrlTest.ok).toBe(false);
    expect(invalidUrlTest.message).not.toContain(secretPassword);

    const redacted = redactOpenListSecrets(
      `Authorization: ${secretToken}; ?password=${encodeURIComponent(secretPassword)}; {"password":"abc\\"def${secretPassword}"}`,
      [secretToken, secretPassword],
    );
    expect(redacted).not.toContain(secretToken);
    expect(redacted).not.toContain(secretPassword);
    expect(redacted).not.toContain(encodeURIComponent(secretPassword));
    expect(redacted).not.toContain("abc");
  });

  it("downloadFile 遵循 RFC 9110 解析相对路径重定向且跨源跳转剥离 Authorization 头", async () => {
    const requestedUrls: string[] = [];
    const seenAuths: Array<string | null> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith("/api/fs/get")) {
        return jsonResponse({
          code: 200,
          message: "success",
          data: {
            name: "sub.srt",
            is_dir: false,
            size: 5,
            raw_url: "http://127.0.0.1:5244/nested/dir/origin.srt",
          },
        });
      }
      requestedUrls.push(url);
      seenAuths.push(headers.get("Authorization"));
      if (url === "http://127.0.0.1:5244/nested/dir/origin.srt") {
        return new Response(null, { status: 302, headers: { Location: "real.srt?v=1" } });
      }
      if (url === "http://127.0.0.1:5244/nested/dir/real.srt?v=1") {
        return new Response(null, {
          status: 307,
          headers: { Location: "https://cdn.example.org/final/sub.srt" },
        });
      }
      if (url === "https://cdn.example.org/final/sub.srt") {
        return new Response("hello", { status: 200 });
      }
      throw new Error(`未预期的请求：${url}`);
    });

    const client = createOpenListClient({
      baseUrl: "http://127.0.0.1:5244",
      authMode: "token",
      token: "tok-redirect",
      fetchImpl: fetchMock,
    });
    const downloaded = await client.downloadFile("/movies/sub.srt");
    expect(downloaded.buffer.toString("utf8")).toBe("hello");
    expect(requestedUrls).toEqual([
      "http://127.0.0.1:5244/nested/dir/origin.srt",
      "http://127.0.0.1:5244/nested/dir/real.srt?v=1",
      "https://cdn.example.org/final/sub.srt",
    ]);
    expect(seenAuths).toEqual(["tok-redirect", "tok-redirect", null]);
  });

  it("downloadFile 在响应头返回后流式读取挂起时触发 TIMEOUT 超时中止", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/fs/get")) {
        return jsonResponse({
          code: 200,
          message: "success",
          data: { name: "stalled.srt", is_dir: false, size: 10, raw_url: "" },
        });
      }
      const hangingStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          // 模拟后续数据永久挂起
        },
      });
      return new Response(hangingStream, { status: 200 });
    });

    const client = createOpenListClient({
      baseUrl: "http://127.0.0.1:5244",
      authMode: "token",
      token: "tok-timeout",
      downloadTimeoutMs: 120,
      fetchImpl: fetchMock,
    });

    await expect(client.downloadFile("/movies/stalled.srt")).rejects.toMatchObject({
      code: "TIMEOUT",
    });
  });

  it("password 模式并发 401 刷新只触发一次重新登录，且 /api/me 返回 code=404 时可回退 /api/fs/list", async () => {
    let loginCount = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith("/api/auth/login")) {
        loginCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return jsonResponse({
          code: 200,
          message: "success",
          data: { token: `jwt-concurrent-v${loginCount}` },
        });
      }
      if (url.endsWith("/api/me")) {
        return jsonResponse({ code: 404, message: "not found" }, 200);
      }
      if (url.endsWith("/api/fs/list")) {
        if (headers.get("Authorization") === "jwt-concurrent-v1") {
          return jsonResponse({ code: 401, message: "expired jwt-concurrent-v1" }, 200);
        }
        return jsonResponse({
          code: 200,
          message: "success",
          data: { total: 1, content: [{ name: "电影", is_dir: true, size: 0, modified: "" }] },
        });
      }
      throw new Error(`未预期的请求：${url}`);
    });

    const client = createOpenListClient({
      baseUrl: "http://127.0.0.1:5244",
      authMode: "password",
      username: "admin",
      password: "pwd-concurrent",
      fetchImpl: fetchMock,
    });

    // 首次登录拿到 v1 后，并发发起两次列表请求均返回 401，仅应刷新登录一次（总计 2 次登录）
    const [r1, r2] = await Promise.all([client.listDirectory("/"), client.listDirectory("/电影")]);
    expect(r1.items).toHaveLength(1);
    expect(r2.items).toHaveLength(1);
    expect(loginCount).toBe(2);

    // /api/me 返回 HTTP 200 + code=404 时应回退 /api/fs/list 成功
    const conn = await client.testConnection();
    expect(conn.ok).toBe(true);
    expect(conn.rootCount).toBe(1);
  });
});

describe("STRM 默认配置与敏感凭据加密/掩码纯逻辑", () => {
  it("默认实用 6 图全开、高级图种默认关闭，评分优先级与防误删阈值与契约一致", () => {
    const artwork = createDefaultStrmArtworkOptions();
    expect(artwork).toEqual({
      poster: true,
      fanart: true,
      clearlogo: true,
      thumb: true,
      seasonPoster: true,
      episodeThumb: true,
      banner: false,
      disc: false,
      extraFanartCount: 0,
      downloadActors: false,
    });

    const scraper = createDefaultStrmScraperConfig();
    expect(scraper.ratingPriority).toEqual(["douban", "imdb", "themoviedb", "bangumi"]);
    expect(scraper.writeLockdata).toBe(false);
    expect(scraper.respectExistingLockdata).toBe(true);
    expect(scraper.forceOverwrite).toBe(false);

    const settings = createDefaultStrmSettings("acct_1", "2026-12-20T00:00:00.000Z");
    expect(settings.cloudMissingAbortThresholdCount).toBe(10);
    expect(settings.cloudMissingAbortThresholdRatio).toBe(0.15);
    expect(settings.deleteSyncMode).toBe("approval");
    expect(settings.deleteBatchFuseCount).toBe(10);
    expect(settings.deleteDelaySeconds).toBe(15);
  });

  it("AES-256-GCM 加密解密回环、随机 IV 与篡改检测及安全掩码视图", () => {
    const masterSecret = "unit-test-master-secret-key-01";
    const plainToken = "alist-live-token-abcdef1234";
    const cipher1 = encryptStrmSecret(plainToken, masterSecret);
    const cipher2 = encryptStrmSecret(plainToken, masterSecret);

    expect(cipher1).not.toBe(plainToken);
    expect(cipher1).not.toBe(cipher2);
    expect(cipher1.startsWith("enc:v1:")).toBe(true);
    expect(decryptStrmSecret(cipher1, masterSecret)).toBe(plainToken);
    expect(decryptStrmSecret(cipher2, masterSecret)).toBe(plainToken);

    // 篡改密文必须抛出认证失败异常
    const tampered = `${cipher1.slice(0, -2)}${cipher1.endsWith("aa") ? "bb" : "aa"}`;
    expect(() => decryptStrmSecret(tampered, masterSecret)).toThrow();
    expect(() => decryptStrmSecret(cipher1, "wrong-master-secret")).toThrow();
    expect(() => decryptStrmSecret("enc:v1:zzzzzzzzzzzzzzzzzzzzzzzz:00112233445566778899aabbccddeeff:aa", masterSecret)).toThrow(
      /十六进制/,
    );

    expect(maskStrmSecret(plainToken)).toBe("al****1234");
    expect(maskStrmSecret("1234")).toBe("****");
    expect(maskStrmSecret("abcdef")).toBe("a****f");
    expect(maskStrmSecret("p@ssword!#")).toBe("p@****rd!#");
    expect(maskStrmSecret(null)).toBeNull();

    expect(isMaskedStrmSecretPlaceholder("****")).toBe(true);
    expect(isMaskedStrmSecretPlaceholder("al****1234")).toBe(true);
    expect(isMaskedStrmSecretPlaceholder("p@****rd!#")).toBe(true);
    expect(isMaskedStrmSecretPlaceholder("•••1234")).toBe(true);
    expect(isMaskedStrmSecretPlaceholder("***myLongRealPassword999")).toBe(false);
    expect(isMaskedStrmSecretPlaceholder(plainToken)).toBe(false);

    const record = {
      ...createDefaultStrmSettings("acct_1", "2026-12-20T00:00:00.000Z"),
      openlistTokenEncrypted: cipher1,
      embyWebhookSecretEncrypted: encryptStrmSecret("emby-hook-secret-9999", masterSecret),
      scraper: {
        ...createDefaultStrmScraperConfig(),
        omdbApiKeyEncrypted: encryptStrmSecret("omdb-key-5678", masterSecret),
      },
    };
    const view = buildStrmSettingsView(record, masterSecret);
    const serialized = JSON.stringify(view);
    expect(view.hasOpenlistToken).toBe(true);
    expect(view.openlistTokenMask).toBe("al****1234");
    expect(view.hasOpenlistPassword).toBe(false);
    expect(view.hasEmbyWebhookSecret).toBe(true);
    expect(view.scraper.hasOmdbApiKey).toBe(true);
    expect(serialized).not.toContain(plainToken);
    expect(serialized).not.toContain(cipher1);
    expect(serialized).not.toContain("emby-hook-secret-9999");
    expect(serialized).not.toContain("omdb-key-5678");
  });
});
