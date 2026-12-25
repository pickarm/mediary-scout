import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AnimeSourceProvider,
  type AnimeSourceFetchFn,
  type AnimeSourceResponseLike,
} from "./anime-source-provider.js";

function makeResponse(
  body: string | unknown,
  init: { status?: number } = {},
): AnimeSourceResponseLike {
  const status = init.status ?? 200;
  const textBody = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => (typeof body === "string" ? JSON.parse(body) : body),
    text: async () => textBody,
  };
}

const originalRehearsal = process.env.MEDIA_TRACK_REHEARSAL;
afterEach(() => {
  if (originalRehearsal === undefined) {
    delete process.env.MEDIA_TRACK_REHEARSAL;
  } else {
    process.env.MEDIA_TRACK_REHEARSAL = originalRehearsal;
  }
});

describe("AnimeSourceProvider", () => {
  it("校验自定义 baseUrl 必须为 http(s):// 协议", () => {
    expect(
      () =>
        new AnimeSourceProvider({
          enabled: true,
          animeGardenBaseUrl: "javascript:alert(1)",
        }),
    ).toThrow("ANIME_GARDEN_INVALID_BASE_URL");

    expect(
      () =>
        new AnimeSourceProvider({
          enabled: true,
          mikanBaseUrl: "file:///etc/passwd",
        }),
    ).toThrow("MIKAN_INVALID_BASE_URL");
  });

  it("未启用、非 anime 类型、明确不含 magnet 的 allowedTypes 与演练模式均零请求且返回 healthy", async () => {
    const fetchFn = vi.fn<AnimeSourceFetchFn>();

    // 1. 未启用
    const disabled = new AnimeSourceProvider({
      config: { enabled: false, animeGardenBaseUrl: "https://garden.test/resources", mikanBaseUrl: "https://mikan.test" },
      fetchFn,
    });
    const rDisabled = await disabled.search({
      keyword: "葬送的芙莉莲",
      mediaContext: { mediaType: "anime" },
    });
    expect(rDisabled.candidates).toEqual([]);
    expect(rDisabled.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });

    // 2. mediaType 为 tv / movie 或缺失
    const enabled = new AnimeSourceProvider({
      enabled: true,
      fetchFn,
    });
    for (const ctx of [
      undefined,
      { mediaType: "movie" as const },
      { mediaType: "tv" as const },
    ]) {
      const res = await enabled.search({
        keyword: "测试作品",
        ...(ctx ? { mediaContext: ctx } : {}),
      });
      expect(res.candidates).toEqual([]);
      expect(res.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
    }

    // 3. 明确传入 allowedTypes 且不含 magnet（含空集）
    for (const allowedTypes of [new Set(["quark", "115"] as const), new Set<never>()]) {
      const noMagnet = new AnimeSourceProvider({
        enabled: true,
        allowedTypes,
        fetchFn,
      });
      const res = await noMagnet.search({
        keyword: "测试番剧",
        mediaContext: { mediaType: "anime" },
      });
      expect(res.candidates).toEqual([]);
      expect(res.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
    }

    // 4. 演练模式
    process.env.MEDIA_TRACK_REHEARSAL = "1";
    const rehearsal = new AnimeSourceProvider({
      enabled: true,
      fetchFn,
    });
    const rRehearsal = await rehearsal.search({
      keyword: "测试番剧",
      mediaContext: { mediaType: "anime" },
    });
    expect(rRehearsal.candidates).toEqual([]);
    expect(rRehearsal.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("解析 AnimeGarden JSON 与 Mikan RSS 2.0 XML（含 CDATA 与多格式 infoHash），并按小写 infoHash 去重合并", async () => {
    const hashShared = "0123456789ABCDEF0123456789ABCDEF01234567";
    const hashGardenOnly = "abcdef0123456789abcdef0123456789abcdef01";
    const hashMikanGuid = "fedcba9876543210fedcba9876543210fedcba98";
    const hashMikanBase32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

    const calledUrls: string[] = [];
    const fetchFn = vi.fn<AnimeSourceFetchFn>(async (url) => {
      calledUrls.push(url);
      if (url.startsWith("https://garden.test/resources")) {
        return makeResponse({
          resources: [
            {
              title: "[ANi] 芙莉莲 - 01 [1080P]",
              magnet: `magnet:?xt=urn:btih:${hashShared}`,
              size: 524_288_000,
              fansub: { name: "ANi" },
              publishedAt: "2026-10-01T12:00:00Z",
            },
            {
              title: "[LoliHouse] 芙莉莲 - 02",
              hash: hashGardenOnly,
              size: "450 MB",
              team: "LoliHouse",
              publishedAt: "2026-10-08T12:00:00Z",
            },
          ],
        });
      }
      if (url.startsWith("https://mikan.test/RSS/Search")) {
        const rssXml = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <title>Mikan Project</title>
    <item>
      <title><![CDATA[[ANi] 芙莉莲 - 01 [1080P] &amp; 简繁]]></title>
      <guid isPermaLink="false">https://mikan.test/Home/Episode/${hashShared.toLowerCase()}</guid>
      <torrent xmlns="https://mikanani.me/0.1/">
        <link>https://mikan.test/Home/Episode/${hashShared.toLowerCase()}</link>
        <contentLength>524288000</contentLength>
        <pubDate>2026-10-01T12:00:00</pubDate>
      </torrent>
      <enclosure type="application/x-bittorrent" length="524288000" url="https://mikan.test/Download/${hashShared.toLowerCase()}.torrent" />
    </item>
    <item>
      <title><![CDATA[[喵萌奶茶屋] 芙莉莲 - 03]]></title>
      <guid isPermaLink="false">${hashMikanGuid}</guid>
      <pubDate>2026-10-15T13:00:00+08:00</pubDate>
      <enclosure type="application/x-bittorrent" length="600000000" url="https://mikan.test/Download/item3.torrent" />
    </item>
    <item>
      <title>[幻樱字幕组] 芙莉莲 - 04</title>
      <pubDate>2026-10-22T14:00:00Z</pubDate>
      <enclosure url="https://mikan.test/Download/20261022/${hashMikanBase32}.torrent" length="700000000" type="application/x-bittorrent" />
    </item>
  </channel>
</rss>`;
        return makeResponse(rssXml);
      }
      return makeResponse("", { status: 404 });
    });

    const provider = new AnimeSourceProvider({
      config: {
        enabled: true,
        animeGardenBaseUrl: "https://garden.test/resources",
        mikanBaseUrl: "https://mikan.test/",
      },
      fetchFn,
      now: () => "2026-12-25T00:00:00.000Z",
    });

    const snapshot = await provider.search({
      keyword: "芙莉莲",
      workflowRunId: "run-anime-1",
      mediaContext: { mediaType: "anime", tmdbId: 209867 },
    });

    expect(calledUrls).toContain(
      "https://garden.test/resources?search=%E8%8A%99%E8%8E%89%E8%8E%B2&pageSize=50",
    );
    expect(calledUrls).toContain(
      "https://mikan.test/RSS/Search?searchstr=%E8%8A%99%E8%8E%89%E8%8E%B2",
    );
    expect(snapshot.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
    // 共 4 个唯一 infoHash（hashShared 去重合并）
    expect(snapshot.candidates).toHaveLength(4);
    expect(snapshot.candidates.every((c) => c.type === "magnet")).toBe(true);
    expect(snapshot.candidates.map((c) => c.providerPayload["infoHash"])).toEqual([
      hashShared.toLowerCase(),
      hashGardenOnly,
      hashMikanGuid,
      hashMikanBase32.toLowerCase(),
    ]);
    expect(snapshot.candidates[1]?.providerPayload["sizeBytes"]).toBe(
      Math.round(450 * 1024 ** 2),
    );
    expect(snapshot.candidates[2]).toMatchObject({
      title: "[喵萌奶茶屋] 芙莉莲 - 03",
      source: "mikan",
      providerPayload: {
        url: `magnet:?xt=urn:btih:${hashMikanGuid}`,
        sizeBytes: 600_000_000,
        datetime: "2026-10-15T13:00:00+08:00",
      },
    });
    expect(snapshot.candidates[3]?.providerPayload["url"]).toBe(
      `magnet:?xt=urn:btih:${hashMikanBase32.toLowerCase()}`,
    );
  });

  it("Mikan /RSS/Search 无条目时按需查询 /Home/Search 并拉取 /RSS/Bangumi", async () => {
    const bangumiHash = "1111222233334444555566667777888899990000";
    const calledUrls: string[] = [];
    const fetchFn = vi.fn<AnimeSourceFetchFn>(async (url) => {
      calledUrls.push(url);
      if (url.includes("/resources")) {
        return makeResponse({ resources: [] });
      }
      if (url.includes("/RSS/Search")) {
        return makeResponse("<rss version=\"2.0\"><channel></channel></rss>");
      }
      if (url.includes("/Home/Search")) {
        return makeResponse(
          '<div><a href="/Home/Bangumi/3150">番剧A</a><a href="/Home/Bangumi/3150">重复</a></div>',
        );
      }
      if (url.includes("/RSS/Bangumi?bangumiId=3150")) {
        return makeResponse(`
          <rss version="2.0"><channel>
            <item>
              <title><![CDATA[[字幕组] 番剧A - 01]]></title>
              <torrent><link>https://mikanani.me/Home/Episode/${bangumiHash}</link><contentLength>320000000</contentLength></torrent>
            </item>
          </channel></rss>
        `);
      }
      return makeResponse("", { status: 404 });
    });

    const provider = new AnimeSourceProvider({
      enabled: true,
      allowedTypes: new Set(["magnet"]),
      fetchFn,
    });

    const snapshot = await provider.search({
      keyword: "番剧A",
      mediaContext: { mediaType: "anime" },
    });

    expect(calledUrls.some((u) => u.includes("/Home/Search?searchstr="))).toBe(true);
    expect(calledUrls.some((u) => u.includes("/RSS/Bangumi?bangumiId=3150"))).toBe(true);
    expect(snapshot.candidates).toHaveLength(1);
    expect(snapshot.candidates[0]?.providerPayload["infoHash"]).toBe(bangumiHash);
    expect(snapshot.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
  });

  it("单个子源失败不污染 sourceHealth；全部核心子源失败时正确报告不健康", async () => {
    // 场景 A：AnimeGarden 502，Mikan 正常返回空 RSS -> healthy
    const fetchPartial = vi.fn<AnimeSourceFetchFn>(async (url) => {
      if (url.includes("animes.garden")) {
        return makeResponse("Bad Gateway", { status: 502 });
      }
      return makeResponse("<rss version=\"2.0\"><channel></channel></rss>");
    });
    const pPartial = new AnimeSourceProvider({ enabled: true, fetchFn: fetchPartial });
    const snapPartial = await pPartial.search({
      keyword: "单源波动",
      mediaContext: { mediaType: "anime" },
    });
    expect(snapPartial.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });

    // 场景 B：两个子源均网络断开 -> unreachable
    const fetchDown = vi.fn<AnimeSourceFetchFn>(async () => {
      const err = new Error("connect ECONNREFUSED") as Error & { code?: string };
      err.code = "ECONNREFUSED";
      throw err;
    });
    const pDown = new AnimeSourceProvider({ enabled: true, fetchFn: fetchDown });
    const snapDown = await pDown.search({
      keyword: "全挂",
      mediaContext: { mediaType: "anime" },
    });
    expect(snapDown.sourceHealth).toEqual({
      status: "unreachable",
      unhealthySources: ["anime-sources"],
    });

    // 场景 C：两个子源均返回非预期协议内容 -> protocol_error
    const fetchBadProto = vi.fn<AnimeSourceFetchFn>(async () =>
      makeResponse("<html>Not JSON or RSS</html>", { status: 200 }),
    );
    const pBadProto = new AnimeSourceProvider({ enabled: true, fetchFn: fetchBadProto });
    const snapBadProto = await pBadProto.search({
      keyword: "协议错",
      mediaContext: { mediaType: "anime" },
    });
    expect(snapBadProto.sourceHealth).toEqual({
      status: "protocol_error",
      unhealthySources: ["anime-sources"],
    });
  });

  it("越界数字 XML 实体（如 &#99999999; 与 &#x110000;）安全降级保留原文，不抛出 RangeError", async () => {
    const validHash = "1234567890abcdef1234567890abcdef12345678";
    const fetchFn = vi.fn<AnimeSourceFetchFn>(async (url) => {
      if (url.includes("animes.garden")) {
        return makeResponse({ resources: [] });
      }
      return makeResponse(`<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0"><channel>
  <item>
    <title><![CDATA[[字幕组] &#27979;&#x8BD5; &#99999999; &#x110000; &#xFFFFFFFF;]]></title>
    <guid>${validHash}</guid>
  </item>
</channel></rss>`);
    });

    const provider = new AnimeSourceProvider({ enabled: true, fetchFn });
    const snapshot = await provider.search({
      keyword: "实体边界",
      mediaContext: { mediaType: "anime" },
    });

    expect(snapshot.candidates).toHaveLength(1);
    expect(snapshot.candidates[0]?.title).toBe("[字幕组] 测试 &#99999999; &#x110000; &#xFFFFFFFF;");
    expect(snapshot.sourceHealth).toEqual({ status: "healthy", unhealthySources: [] });
  });
});
