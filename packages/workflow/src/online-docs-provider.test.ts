import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  brandOfUrl,
  clearOnlineDocsCacheForTests,
  OnlineDocsResourceProvider,
  validateOnlineDocUrl,
  type OnlineDocSourceItem,
  type OnlineDocsFetch,
  type OnlineDocsHttpResponse,
} from "./online-docs-provider.js";

function jsonResponse(body: unknown, status = 200, url = ""): OnlineDocsHttpResponse {
  return {
    status,
    url,
    headers: { "content-type": "application/json; charset=utf-8" },
    text: JSON.stringify(body),
  };
}

function htmlResponse(html: string, status = 200, url = ""): OnlineDocsHttpResponse {
  return {
    status,
    url,
    headers: { "content-type": "text/html; charset=utf-8" },
    text: html,
  };
}

function redirectResponse(location: string, status = 302): OnlineDocsHttpResponse {
  return {
    status,
    url: "",
    headers: { location },
    text: "",
  };
}

const ALL_SIX_DRIVES = [
  "pan115",
  "quark",
  "uc",
  "guangya",
  "tianyi",
  "pan123",
] as const;

describe("OnlineDocs validateOnlineDocUrl 与 SSRF 防护", () => {
  it("放行合法的腾讯文档与金山文档 HTTPS 链接（含 l/<slug> 短链）", () => {
    const qq = validateOnlineDocUrl("https://docs.qq.com/sheet/DQWpab123456", "qq_doc");
    expect(qq.ok).toBe(true);
    expect(qq.providerType).toBe("qq_doc");

    const kdocsWww = validateOnlineDocUrl("https://www.kdocs.cn/l/chAbCdEf123", "kdocs");
    expect(kdocsWww.ok).toBe(true);
    expect(kdocsWww.providerType).toBe("kdocs");

    const kdocsRoot = validateOnlineDocUrl("https://kdocs.cn/l/xyz98765", "kdocs");
    expect(kdocsRoot.ok).toBe(true);
    expect(kdocsRoot.providerType).toBe("kdocs");
  });

  it("拒绝非 HTTPS、内网 IP、端口越界、账密及任意第三方或仿冒域名", () => {
    const badUrls = [
      "http://docs.qq.com/sheet/DQ1234",
      "file:///etc/passwd",
      "https://127.0.0.1/sheet/DQ1234",
      "https://192.168.1.10/l/abc",
      "https://10.0.0.1/l/abc",
      "https://[::1]/sheet/DQ1234",
      "https://localhost/sheet/DQ1234",
      "https://docs.qq.com:8443/sheet/DQ1234",
      "https://user:pass@docs.qq.com/sheet/DQ1234",
      "https://docs.qq.com.evil.com/sheet/DQ1234",
      "https://evil-kdocs.cn/l/abc123",
      "https://example.com/sheet/DQ1234",
      "https://docs.qq.com/",
    ];

    for (const bad of badUrls) {
      expect(validateOnlineDocUrl(bad).ok).toBe(false);
    }

    // 文档类型与域名不匹配也必须拦截
    expect(validateOnlineDocUrl("https://www.kdocs.cn/l/abc123", "qq_doc").ok).toBe(false);
    expect(validateOnlineDocUrl("https://docs.qq.com/sheet/DQ1234", "kdocs").ok).toBe(false);
  });
});

describe("OnlineDocsResourceProvider", () => {
  const originalRehearsal = process.env.MEDIA_TRACK_REHEARSAL;

  beforeEach(() => {
    clearOnlineDocsCacheForTests();
    delete process.env.MEDIA_TRACK_REHEARSAL;
  });

  afterEach(() => {
    clearOnlineDocsCacheForTests();
    if (originalRehearsal === undefined) {
      delete process.env.MEDIA_TRACK_REHEARSAL;
    } else {
      process.env.MEDIA_TRACK_REHEARSAL = originalRehearsal;
    }
  });

  it("解析腾讯文档 opendoc + get/sheet，覆盖巡影六大网盘并正确写回独立提取码", async () => {
    const fetchMock = vi.fn<OnlineDocsFetch>(async (url) => {
      if (url.startsWith("https://docs.qq.com/dop-api/opendoc")) {
        return jsonResponse({
          clientVars: {
            padId: "pad_qq_001",
            collab_client_vars: {
              tabs: [{ id: "tab_main" }],
            },
          },
        });
      }
      if (url.startsWith("https://docs.qq.com/dop-api/get/sheet")) {
        return jsonResponse({
          data: {
            initialAttributedText: {
              text: [
                ["片名", "分享链接", "提取码", "画质"],
                ["沙丘2", "https://115.com/s/sw115code", "a115", "4K"],
                ["沙丘2", "https://pan.quark.cn/s/qk998877?pwd=qk22", "", "1080p"],
                ["沙丘2 杜比", "https://drive.uc.cn/s/uc776655", "提取码：uc33", "HEVC"],
                ["沙丘2", "https://www.guangyapan.com/s/1947_gy4455", "gy44", "2024"],
                ["沙丘2", "https://cloud.189.cn/t/ty332211", "ty55", ""],
                ["沙丘2", "https://www.123pan.com/s/p123abc-123", "p123", ""],
                ["沙丘2 无码1080p", "https://pan.quark.cn/s/qknoPwd11", "1080p", ""],
                ["奥本海默", "https://pan.quark.cn/s/other111", "9999", "4K"],
              ],
            },
          },
        });
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const source: OnlineDocSourceItem = {
      id: "doc_qq_1",
      label: "影迷共享腾讯表格",
      providerType: "qq_doc",
      url: "https://docs.qq.com/sheet/DQTestSheet01",
      enabled: true,
      driveProviders: [...ALL_SIX_DRIVES],
    };

    const provider = new OnlineDocsResourceProvider({
      sources: [source],
      fetchImpl: fetchMock,
      now: () => "2026-12-25T08:00:00.000Z",
    });

    const snapshot = await provider.search({
      keyword: "Dune Part Two",
      workflowRunId: "run_001",
      mediaContext: {
        tmdbId: 693134,
        mediaType: "movie",
        title: "沙丘2",
        originalTitle: "Dune: Part Two",
        aliases: ["沙丘：第二部"],
      },
    });

    expect(snapshot.provider).toBe("online_docs");
    expect(snapshot.sourceHealth?.status).toBe("healthy");
    expect(snapshot.candidates).toHaveLength(7);

    const byType = new Map(snapshot.candidates.map((c) => [c.providerPayload.url, c]));
    expect(byType.get("https://115.com/s/sw115code")?.type).toBe("115");
    expect(byType.get("https://115.com/s/sw115code")?.providerPayload.password).toBe("a115");

    expect(byType.get("https://pan.quark.cn/s/qk998877?pwd=qk22")?.type).toBe("quark");
    expect(byType.get("https://pan.quark.cn/s/qk998877?pwd=qk22")?.providerPayload.password).toBe("qk22");

    expect(byType.get("https://drive.uc.cn/s/uc776655")?.type).toBe("uc");
    expect(byType.get("https://drive.uc.cn/s/uc776655")?.providerPayload.password).toBe("uc33");

    expect(byType.get("https://www.guangyapan.com/s/1947_gy4455")?.type).toBe("guangya");
    expect(byType.get("https://www.guangyapan.com/s/1947_gy4455")?.providerPayload.password).toBe("gy44");

    expect(byType.get("https://cloud.189.cn/t/ty332211")?.type).toBe("tianyi");
    expect(byType.get("https://cloud.189.cn/t/ty332211")?.providerPayload.password).toBe("ty55");

    expect(byType.get("https://www.123pan.com/s/p123abc-123")?.type).toBe("123");
    expect(byType.get("https://www.123pan.com/s/p123abc-123")?.providerPayload.password).toBe("p123");

    // 确认无提取码列标头的画质文本 1080p 不会被误提取为密码
    expect(byType.get("https://pan.quark.cn/s/qknoPwd11")?.providerPayload.password).toBe("");
    // 不相关片名不会混入
    expect(byType.has("https://pan.quark.cn/s/other111")).toBe(false);
  });

  it("支持金山文档 l/<slug> 短链 302 与 HTML file_id 解析，并拦截非法外域跳转", async () => {
    const fetchMock = vi.fn<OnlineDocsFetch>(async (url) => {
      if (url === "https://www.kdocs.cn/l/shortRedirect1") {
        return redirectResponse("https://www.kdocs.cn/office/d/kd_file_9988");
      }
      if (url === "https://www.kdocs.cn/l/shortHtml2") {
        return htmlResponse('<script>window.__INITIAL_STATE__={"file_id":"kd_file_7766"}</script>');
      }
      if (url === "https://www.kdocs.cn/l/evilRedirect") {
        return redirectResponse("http://169.254.169.254/latest/meta-data/");
      }
      if (url === "https://www.kdocs.cn/api/v3/office/file/kd_file_9988/open/sheet") {
        return jsonResponse({
          data: {
            sheets: [
              {
                rows: [
                  ["孤注一掷", "https://pan.quark.cn/s/kdqk111", "密码: qk88"],
                ],
              },
            ],
          },
        });
      }
      if (url === "https://www.kdocs.cn/api/v3/office/file/kd_file_7766/open/sheet") {
        return jsonResponse({
          rows: [
            {
              片名: "孤注一掷",
              网盘地址: "https://www.123865.com/s/kd123abc",
              提取码: "2024",
            },
          ],
        });
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const warnings: string[] = [];
    const provider = new OnlineDocsResourceProvider({
      sources: [
        {
          id: "kd_1",
          label: "金山跳转表",
          providerType: "kdocs",
          url: "https://www.kdocs.cn/l/shortRedirect1",
          enabled: true,
          driveProviders: ["quark"],
        },
        {
          id: "kd_2",
          label: "金山HTML表",
          providerType: "kdocs",
          url: "https://www.kdocs.cn/l/shortHtml2",
          enabled: true,
          driveProviders: ["pan123"],
        },
        {
          id: "kd_evil",
          label: "恶意跳转短链",
          providerType: "kdocs",
          url: "https://www.kdocs.cn/l/evilRedirect",
          enabled: true,
          driveProviders: ["pan115"],
        },
      ],
      fetchImpl: fetchMock,
      warn: (msg) => warnings.push(msg),
    });

    const snapshot = await provider.search({ keyword: "孤注一掷" });
    expect(snapshot.candidates).toHaveLength(2);
    expect(snapshot.candidates[0]?.type).toBe("quark");
    expect(snapshot.candidates[0]?.providerPayload.password).toBe("qk88");
    expect(snapshot.candidates[1]?.type).toBe("123");
    // 有明确「提取码」表头列时，纯年份数字 "2024" 也能准确保留为提取码
    expect(snapshot.candidates[1]?.providerPayload.password).toBe("2024");
    // 恶意跳转被安全拦截且不影响整体健康态
    expect(snapshot.sourceHealth?.status).toBe("healthy");
    expect(warnings.some((w) => w.includes("SSRF_BLOCKED"))).toBe(true);
  });

  it("严格执行文档 driveProviders 与已连网盘 allowedTypes 双重过滤", async () => {
    const fetchMock = vi.fn<OnlineDocsFetch>(async () =>
      jsonResponse({
        data: {
          rows: [
            ["繁花", "https://115.com/s/swfh115", "f115"],
            ["繁花", "https://pan.quark.cn/s/qkfh222", "fqk2"],
            ["繁花", "https://www.123pan.com/s/p123fh333", "f123"],
          ],
        },
      }),
    );

    const provider = new OnlineDocsResourceProvider({
      sources: [
        {
          id: "doc_filtered",
          label: "仅允许夸克和123",
          providerType: "kdocs",
          url: "https://www.kdocs.cn/office/d/kd_filter_1",
          enabled: true,
          driveProviders: ["quark", "pan123"],
        },
        {
          id: "doc_empty_drives",
          label: "空网盘清单不回退115",
          providerType: "kdocs",
          url: "https://www.kdocs.cn/office/d/kd_filter_empty",
          enabled: true,
          driveProviders: [],
        },
      ],
      allowedTypes: ["115", "quark"],
      fetchImpl: fetchMock,
    });

    const snapshot = await provider.search({ keyword: "繁花" });
    // 115 不在文档 driveProviders 中，123 不在实例 allowedTypes 中，最终仅保留 quark；空 driveProviders 文档不发请求
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(snapshot.candidates).toHaveLength(1);
    expect(snapshot.candidates[0]?.type).toBe("quark");
    expect(snapshot.candidates[0]?.providerPayload.url).toBe("https://pan.quark.cn/s/qkfh222");
  });

  it("按 docUrl 缓存解析结果（TTL 10 分钟、上限 20 份），不按搜索词缓存空结果", async () => {
    let clockMs = 1_700_000_000_000;
    const fetchMock = vi.fn<OnlineDocsFetch>(async (url) => {
      const suffix = url.split("/file/")[1]?.split("/")[0] ?? "x";
      return jsonResponse({
        rows: [
          [`影片_${suffix}`, `https://pan.quark.cn/s/qk_${suffix}`, "abcd"],
        ],
      });
    });

    const baseSource: OnlineDocSourceItem = {
      id: "cache_1",
      label: "缓存测试表",
      providerType: "kdocs",
      url: "https://www.kdocs.cn/office/d/cache_doc_0",
      enabled: true,
      driveProviders: ["quark"],
    };

    const provider = new OnlineDocsResourceProvider({
      sources: [baseSource],
      fetchImpl: fetchMock,
      nowMs: () => clockMs,
    });

    // 1. 首次搜索无结果关键词：拉取并缓存整张表结构化行
    const miss1 = await provider.search({ keyword: "不存在的电影" });
    expect(miss1.candidates).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2. 换真实存在的片名在 TTL 内搜索：命中同一文档缓存，不应被前一次空查询阻断，且不再发 fetch
    const hit1 = await provider.search({ keyword: "影片_cache_doc_0" });
    expect(hit1.candidates).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. 超过 10 分钟 TTL 后再次查询：触发重新拉取
    clockMs += 10 * 60 * 1000 + 1;
    const hit2 = await provider.search({ keyword: "影片_cache_doc_0" });
    expect(hit2.candidates).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 4. 连续写入 20 份新文档，把 cache_doc_0 挤出 LRU 上限（20 份）
    for (let i = 1; i <= 20; i += 1) {
      const p = new OnlineDocsResourceProvider({
        sources: [
          {
            id: `c_${i}`,
            label: `表${i}`,
            providerType: "kdocs",
            url: `https://www.kdocs.cn/office/d/cache_doc_${i}`,
            enabled: true,
            driveProviders: ["quark"],
          },
        ],
        fetchImpl: fetchMock,
        nowMs: () => clockMs,
      });
      await p.search({ keyword: `影片_cache_doc_${i}` });
    }
    expect(fetchMock).toHaveBeenCalledTimes(22);

    // 再查 cache_doc_0 时因已被逐出缓存，应重新 fetch
    await provider.search({ keyword: "影片_cache_doc_0" });
    expect(fetchMock).toHaveBeenCalledTimes(23);
  });

  it("单张文档失效不污染整体 sourceHealth，全部失败时才报告异常健康态", async () => {
    const warnings: string[] = [];
    const partialFetch = vi.fn<OnlineDocsFetch>(async (url) => {
      if (url.includes("broken_doc")) {
        throw new Error("ETIMEDOUT");
      }
      return jsonResponse({
        rows: [["流浪地球2", "https://115.com/s/swearth2", "e222"]],
      });
    });

    const mixedProvider = new OnlineDocsResourceProvider({
      sources: [
        {
          id: "broken",
          label: "坏掉的文档",
          providerType: "kdocs",
          url: "https://www.kdocs.cn/office/d/broken_doc",
          enabled: true,
          driveProviders: ["pan115"],
        },
        {
          id: "healthy",
          label: "正常文档",
          providerType: "kdocs",
          url: "https://www.kdocs.cn/office/d/good_doc",
          enabled: true,
          driveProviders: ["pan115"],
        },
      ],
      fetchImpl: partialFetch,
      warn: (msg) => warnings.push(msg),
    });

    const partialResult = await mixedProvider.search({ keyword: "流浪地球2" });
    expect(partialResult.candidates).toHaveLength(1);
    expect(partialResult.sourceHealth?.status).toBe("healthy");
    expect(partialResult.sourceHealth?.unhealthySources).toEqual([]);
    expect(warnings).toHaveLength(1);

    // 当全部已启用的有效文档都失败时，真实上报不可达状态
    const allFailProvider = new OnlineDocsResourceProvider({
      sources: [
        {
          id: "only_broken",
          label: "唯一坏文档",
          providerType: "kdocs",
          url: "https://www.kdocs.cn/office/d/broken_doc_2",
          enabled: true,
          driveProviders: ["pan115"],
        },
      ],
      fetchImpl: async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      },
      warn: () => {},
    });

    const allFailResult = await allFailProvider.search({ keyword: "流浪地球2" });
    expect(allFailResult.candidates).toHaveLength(0);
    expect(allFailResult.sourceHealth?.status).toBe("unreachable");
    expect(allFailResult.sourceHealth?.unhealthySources).toEqual(["online_docs"]);
  });

  it("演练模式（MEDIA_TRACK_REHEARSAL=1）禁用任何外网 fetch 并返回 healthy 空快照", async () => {
    process.env.MEDIA_TRACK_REHEARSAL = "1";
    const fetchMock = vi.fn<OnlineDocsFetch>(async () => {
      throw new Error("should never fetch in rehearsal mode");
    });

    const provider = new OnlineDocsResourceProvider({
      sources: [
        {
          id: "qq_rehearsal",
          label: "腾讯演练表",
          providerType: "qq_doc",
          url: "https://docs.qq.com/sheet/DQRehearsal",
          enabled: true,
          driveProviders: ["pan115"],
        },
      ],
      fetchImpl: fetchMock,
    });

    const snapshot = await provider.search({ keyword: "沙丘2" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(snapshot.candidates).toEqual([]);
    expect(snapshot.sourceHealth?.status).toBe("healthy");
  });

  it("brandOfUrl 对仿冒域名返回 null", () => {
    expect(brandOfUrl("https://evilpan.quark.cn/s/abc")).toBeNull();
    expect(brandOfUrl("https://115.com.evil.com/s/abc")).toBeNull();
    expect(brandOfUrl("https://guangyapan.com.fake.cn/s/abc")).toBeNull();
  });
});
