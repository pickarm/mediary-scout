import { describe, expect, it } from "vitest";
import {
  DoubanBlockedOrAuthError,
  DoubanClient,
  parseDoubanCookie,
  parseSubjectDetailHtml,
  redactDoubanSecrets,
} from "../src/douban/index.js";

describe("DoubanClient", () => {
  it("parses and redacts cookie credentials safely", () => {
    const fakeCookie = 'Cookie: bid=test_bid_val; dbcl2="12345678:fake_token_abc"; ck=abcd;';
    const parsed = parseDoubanCookie(fakeCookie);
    expect(parsed.uid).toBe("12345678");
    expect(parsed.dbcl2).toBe('"12345678:fake_token_abc"');
    expect(parsed.ck).toBe("abcd");
    expect(parsed.bid).toBe("test_bid_val");

    const redacted = redactDoubanSecrets(
      'header Cookie: dbcl2="12345678:fake_token_abc"; ck=abcd',
    );
    expect(redacted).not.toContain("fake_token_abc");
    expect(redacted).not.toContain("abcd");
  });

  it("handles QR login begin and poll states without leaking cookie on errors", async () => {
    let step = 0;
    const client = new DoubanClient({
      throttleRangeMs: [0, 0],
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("qrlogin_code")) {
          return new Response(
            JSON.stringify({
              status: "success",
              payload: {
                code: "qr_token_001",
                img: "https://img.douban.test/qr.png",
                url: "https://accounts.douban.com/qr/qr_token_001",
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes("qrlogin_status")) {
          step += 1;
          if (step === 1) {
            return new Response(JSON.stringify({ payload: { login_status: "wait" } }), { status: 200 });
          }
          if (step === 2) {
            return new Response(JSON.stringify({ payload: { login_status: "scan" } }), { status: 200 });
          }
          if (step === 3) {
            return new Response(
              JSON.stringify({
                payload: {
                  login_status: "login",
                  user_info: { uid: "99887766", name: "测试影迷" },
                },
              }),
              {
                status: 200,
                headers: {
                  "set-cookie": 'dbcl2="99887766:test_qr_secret"; Path=/; HttpOnly, ck=qrck; Path=/',
                },
              },
            );
          }
          return new Response(JSON.stringify({ payload: { login_status: "expired" } }), { status: 200 });
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    const session = await client.beginQrLogin();
    expect(session.token).toBe("qr_token_001");
    expect(session.qrImageUrl).toBe("https://img.douban.test/qr.png");

    expect((await client.pollQrLogin(session.token)).status).toBe("waiting");
    expect((await client.pollQrLogin(session.token)).status).toBe("scanned");

    const confirmed = await client.pollQrLogin(session.token);
    expect(confirmed.status).toBe("confirmed");
    expect(confirmed.uid).toBe("99887766");
    expect(confirmed.nickname).toBe("测试影迷");
    expect(confirmed.cookie).toContain("dbcl2=");

    expect((await client.pollQrLogin(session.token)).status).toBe("expired");
  });

  it("fetches wish list via H5, falls back to web HTML on 5xx, and falls back to RSS for public UID", async () => {
    const sleepCalls: number[] = [];
    const client = new DoubanClient({
      throttleRangeMs: [1200, 2000],
      random: () => 0.5,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("m.douban.com/rexxar/api/v2/user/1001/interests")) {
          return new Response(
            JSON.stringify({
              total: 2,
              interests: [
                {
                  create_time: "2026-10-01 12:00:00",
                  subject: {
                    id: "35490167",
                    title: "怪奇物语 第四季",
                    original_title: "Stranger Things Season 4",
                    year: "2022",
                    type: "tv",
                    url: "https://movie.douban.com/subject/35490167/",
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("m.douban.com/rexxar/api/v2/user/1002/interests")) {
          return new Response("upstream error", { status: 502 });
        }
        if (url.includes("movie.douban.com/people/1002/wish")) {
          return new Response(
            `<div class="grid-view">
              <div class="item">
                <ul>
                  <li class="title"><a href="https://movie.douban.com/subject/1292052/"><em>肖申克的救赎 / The Shawshank Redemption</em></a></li>
                  <li class="intro">1994-09-10 / 美国 / 剧情</li>
                  <li><span class="date">2026-09-20</span></li>
                </ul>
              </div>
            </div>`,
            { status: 200 },
          );
        }
        if (url.includes("www.douban.com/feed/people/pub_uid/interests")) {
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?>
            <rss version="2.0"><channel>
              <title>影迷甲的收藏</title>
              <item><title>想看沙丘2</title><link>https://movie.douban.com/subject/30181230/</link><pubDate>Tue, 01 Oct 2026 08:00:00 GMT</pubDate></item>
              <item><title>看过奥本海默</title><link>https://movie.douban.com/subject/35593344/</link></item>
            </channel></rss>`,
            { status: 200 },
          );
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    const h5Page = await client.fetchWishPage({
      uid: "1001",
      cookie: 'dbcl2="1001:fake_secret"',
      start: 0,
      count: 50,
    });
    expect(h5Page.source).toBe("h5");
    expect(h5Page.items).toHaveLength(1);
    expect(h5Page.items[0]?.title).toBe("怪奇物语 第四季");
    expect(h5Page.items[0]?.mediaTypeHint).toBe("tv");

    const webFallbackPage = await client.fetchWishPage({
      uid: "1002",
      cookie: 'dbcl2="1002:fake_secret"',
      start: 0,
      count: 50,
    });
    expect(webFallbackPage.source).toBe("web");
    expect(webFallbackPage.items[0]).toMatchObject({
      doubanId: "1292052",
      title: "肖申克的救赎",
      originalTitle: "The Shawshank Redemption",
      year: 1994,
    });

    const rssPage = await client.fetchWishPage({ uid: "pub_uid", start: 0 });
    expect(rssPage.source).toBe("rss");
    expect(rssPage.items).toHaveLength(1);
    expect(rssPage.items[0]).toMatchObject({
      doubanId: "30181230",
      title: "沙丘2",
    });

    // 验证节流区间生效（1200..2000ms）
    expect(sleepCalls.length).toBeGreaterThanOrEqual(2);
    expect(sleepCalls.every((ms) => ms >= 1200 && ms <= 2000)).toBe(true);
  });

  it("throws DoubanBlockedOrAuthError on HTTP 403/418 without leaking cookie plaintext", async () => {
    const fakeSecret = "super_secret_cookie_value_999";
    const client = new DoubanClient({
      throttleRangeMs: [0, 0],
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("418")) {
          return new Response("teapot", { status: 418 });
        }
        return new Response("forbidden", { status: 403 });
      },
    });

    let caught403: unknown;
    try {
      await client.fetchWishPage({
        uid: "1001",
        cookie: `dbcl2="1001:${fakeSecret}"; ck=cksecret`,
        start: 0,
      });
    } catch (error) {
      caught403 = error;
    }
    expect(caught403).toBeInstanceOf(DoubanBlockedOrAuthError);
    expect((caught403 as DoubanBlockedOrAuthError).statusCode).toBe(403);
    expect((caught403 as Error).message).not.toContain(fakeSecret);
    expect((caught403 as Error).message).not.toContain("cksecret");

    await expect(
      client.fetchSubjectDetail("418418", { cookie: `dbcl2="1001:${fakeSecret}"` }),
    ).rejects.toMatchObject({
      name: "DoubanBlockedOrAuthError",
      statusCode: 418,
    });
  });

  it("extracts IMDb ID, year, aliases and tv hint from subject detail HTML", async () => {
    const client = new DoubanClient({
      throttleRangeMs: [0, 0],
      fetch: async () =>
        new Response(
          `<html><body>
            <h1><span property="v:itemreviewed">怪奇物语 第四季 Stranger Things Season 4</span><span class="year">(2022)</span></h1>
            <div id="info">
              <span>导演: 达菲兄弟</span><br/>
              <span>集数: 9</span><br/>
              <span>单集片长: 75分钟</span><br/>
              <span>又名: 怪奇物语4 / 奇异物语4</span><br/>
              <span>IMDb: tt4574334</span><br/>
            </div>
          </body></html>`,
          { status: 200 },
        ),
    });

    const detail = await client.fetchSubjectDetail("35490167");
    expect(detail.title).toBe("怪奇物语 第四季");
    expect(detail.originalTitle).toBe("Stranger Things Season 4");
    expect(detail.imdbId).toBe("tt4574334");
    expect(detail.year).toBe(2022);
    expect(detail.mediaTypeHint).toBe("tv");
    expect(detail.episodeCount).toBe(9);
    expect(detail.aliases).toEqual(["怪奇物语4", "奇异物语4"]);
  });

  it("preserves originalTitle on multi-space, newline, or single-space CJK/Latin headings without breaking X战警 or PS4", () => {
    const multiSpace = parseSubjectDetailHtml(
      "35490167",
      `<h1><span property="v:itemreviewed">怪奇物语 第四季   Stranger Things Season 4</span><span class="year">(2022)</span></h1>`,
    );
    expect(multiSpace.title).toBe("怪奇物语 第四季");
    expect(multiSpace.originalTitle).toBe("Stranger Things Season 4");

    const newlineSplit = parseSubjectDetailHtml(
      "35490167",
      `<h1><span property="v:itemreviewed">怪奇物语 第四季\n  Stranger Things Season 4</span><span class="year">(2022)</span></h1>`,
    );
    expect(newlineSplit.title).toBe("怪奇物语 第四季");
    expect(newlineSplit.originalTitle).toBe("Stranger Things Season 4");

    const singleSpaceMovie = parseSubjectDetailHtml(
      "30181230",
      `<h1><span property="v:itemreviewed">沙丘2 Dune: Part Two</span><span class="year">(2024)</span></h1>`,
    );
    expect(singleSpaceMovie.title).toBe("沙丘2");
    expect(singleSpaceMovie.originalTitle).toBe("Dune: Part Two");

    const xmen = parseSubjectDetailHtml(
      "10001",
      `<h1><span property="v:itemreviewed">X战警</span><span class="year">(2000)</span></h1>`,
    );
    expect(xmen.title).toBe("X战警");
    expect(xmen.originalTitle).toBeNull();

    const ps4 = parseSubjectDetailHtml(
      "10002",
      `<h1><span property="v:itemreviewed">PS4</span><span class="year">(2013)</span></h1>`,
    );
    expect(ps4.title).toBe("PS4");
    expect(ps4.originalTitle).toBeNull();

    const seasonOnlySuffix = parseSubjectDetailHtml(
      "10003",
      `<h1><span property="v:itemreviewed">进击的巨人 最终季 Part 2</span><span class="year">(2022)</span></h1>`,
    );
    expect(seasonOnlySuffix.title).toBe("进击的巨人 最终季 Part 2");
    expect(seasonOnlySuffix.originalTitle).toBeNull();

    const s03Suffix = parseSubjectDetailHtml(
      "10004",
      `<h1><span property="v:itemreviewed">某剧 S03</span><span class="year">(2022)</span></h1>`,
    );
    expect(s03Suffix.title).toBe("某剧 S03");
    expect(s03Suffix.originalTitle).toBeNull();

    const cases: Array<{ heading: string; title: string; originalTitle: string | null }> = [
      {
        heading: "三傻大闹宝莱坞 3 Idiots",
        title: "三傻大闹宝莱坞",
        originalTitle: "3 Idiots",
      },
      {
        heading: "12怒汉 12 Angry Men",
        title: "12怒汉",
        originalTitle: "12 Angry Men",
      },
      {
        heading: "2001太空漫游 2001: A Space Odyssey",
        title: "2001太空漫游",
        originalTitle: "2001: A Space Odyssey",
      },
      {
        heading: "24小时 第九季 24: Live Another Day",
        title: "24小时 第九季",
        originalTitle: "24: Live Another Day",
      },
      {
        heading: "怪奇物语 第四季 Stranger Things Season 4",
        title: "怪奇物语 第四季",
        originalTitle: "Stranger Things Season 4",
      },
      {
        heading: "007：大破天幕杀机 Skyfall",
        title: "007：大破天幕杀机",
        originalTitle: "Skyfall",
      },
      {
        heading: "9号秘事 第九季 Inside No. 9 Season 9",
        title: "9号秘事 第九季",
        originalTitle: "Inside No. 9 Season 9",
      },
      {
        heading: "AI人工智能 A.I. Artificial Intelligence",
        title: "AI人工智能",
        originalTitle: "A.I. Artificial Intelligence",
      },
      {
        heading: "E.T.外星人 E.T. the Extra-Terrestrial",
        title: "E.T.外星人",
        originalTitle: "E.T. the Extra-Terrestrial",
      },
      {
        heading: "头号玩家 Ready Player One",
        title: "头号玩家",
        originalTitle: "Ready Player One",
      },
    ];
    for (const item of cases) {
      const parsed = parseSubjectDetailHtml(
        "10099",
        `<h1><span property="v:itemreviewed">${item.heading}</span></h1>`,
      );
      expect(parsed.title).toBe(item.title);
      expect(parsed.originalTitle).toBe(item.originalTitle);
    }
  });
});
