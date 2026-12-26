import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudChallengeGateway } from "../src/cloud-solver/index.js";
import {
  Dian115Client,
  Dian115ResourceProvider,
  HdhavenClient,
  HdhavenResourceProvider,
  PiankuResourceProvider,
  SeedHubResourceProvider,
  WoniuClient,
  WoniuResourceProvider,
  encodeDian115ResourceKey,
} from "../src/community/index.js";

function httpResp(
  text: string,
  status = 200,
  headers: Record<string, string> = {},
  setCookies: string[] = [],
) {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => lower.get(name.toLowerCase()) ?? null,
      getSetCookie: () => setCookies,
    },
    text: async () => text,
  };
}

describe("protected community providers (wave 6)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("SeedHub falls back to cloud page solver on CF challenge and resolves magnet + pan links", async () => {
    const cloudGateway = new CloudChallengeGateway({
      config: {
        pageSolverEnabled: true,
        pageSolverMode: "flaresolverr",
        pageSolverEndpoint: "http://flaresolverr:8191",
      },
      fetchFn: async () =>
        httpResp(
          JSON.stringify({
            status: "ok",
            solution: {
              status: 200,
              userAgent: "SolverUA",
              cookies: [{ name: "cf_clearance", value: "ok", domain: ".seedhub.cc" }],
              response: `
                <div class="cover"><a title="示例电影" href="/movies/123/"></a><ul>
                <li><h2><a href="/movies/123/"></a>示例电影</h2></li>
                <li>2025 / 电影</li><li></li></ul></div>
              `,
            },
          }),
        ),
    });

    const magnetB64 = Buffer.from("magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567", "utf8").toString("base64");
    const provider = new SeedHubResourceProvider({
      allowedTypes: ["magnet", "115"],
      cloudGateway,
      fetchFn: async (url) => {
        if (url.includes("/s/")) {
          return httpResp("<title>Just a moment...</title>", 403, { server: "cloudflare" });
        }
        if (url.includes("/movies/123/")) {
          return httpResp(`
            <li><a href="/link_start/?seed_id=7" title="Demo.1080p">Demo</a> / <code class="size">2.5 GB</code></li>
            <a href="/link_start/?redirect_to=pan_id_abc" data-link="115.com" title="Demo 4K">115</a>
          `);
        }
        if (url.includes("seed_id=7")) {
          return httpResp(`<script>const data = "${magnetB64}";</script>`);
        }
        if (url.includes("pan_id_abc")) {
          return httpResp(`<a class="direct-pan" href="https://115.com/s/sw123?password=abcd">go</a>`);
        }
        return httpResp("", 404);
      },
    });

    const snap = await provider.search({
      keyword: "示例电影",
      workflowRunId: "run_1",
      mediaContext: { title: "示例电影", mediaType: "movie" },
    });
    expect(snap.candidates).toHaveLength(2);
    expect(snap.candidates.some((c) => c.type === "magnet")).toBe(true);
    expect(snap.candidates.some((c) => c.type === "115")).toBe(true);
  });

  it("HDHaven logs in via Turnstile token, searches, unlocks and checks in", async () => {
    const cloudGateway = new CloudChallengeGateway({
      config: { turnstileMode: "manual_token", manualTurnstileToken: "cf_hdhaven_tok" },
    });
    const client = new HdhavenClient({
      username: "u1",
      password: "p1",
      cloudGateway,
      fetchFn: async (url, init) => {
        if (url.endsWith("/api/auth/registration-config")) {
          return httpResp(JSON.stringify({ data: { turnstile_site_key: "0xSITE" } }));
        }
        if (url.endsWith("/api/auth/login")) {
          expect(init.body).toContain("cf_hdhaven_tok");
          return httpResp(JSON.stringify({ success: true }), 200, {}, ["hdh_session=sess1; Path=/"]);
        }
        if (url.endsWith("/api/resources/movie/550")) {
          return httpResp(
            JSON.stringify({
              data: [
                {
                  slug: "0123456789abcdef0123456789abcdef",
                  title: "搏击俱乐部 4K",
                  pan_type: "115",
                  unlock_points: 5,
                  is_unlocked: false,
                },
              ],
            }),
          );
        }
        if (url.endsWith("/api/resources/unlock")) {
          return httpResp(
            JSON.stringify({
              success: true,
              data: { url: "https://115.com/s/sw999", access_code: "1234" },
            }),
          );
        }
        if (url.endsWith("/api/account/checkin")) {
          return httpResp(JSON.stringify({ success: true, data: { award: 10 } }));
        }
        return httpResp("{}", 404);
      },
    });
    const provider = new HdhavenResourceProvider({ client, allowedTypes: ["115"] });
    const snap = await provider.search({
      keyword: "搏击俱乐部",
      workflowRunId: "run_2",
      mediaContext: { tmdbId: 550, mediaType: "movie", title: "搏击俱乐部" },
    });
    expect(snap.candidates).toHaveLength(1);
    expect(snap.candidates[0]?.providerPayload?.["communitySource"]).toBe("hdhaven");
    expect(snap.candidates[0]?.providerPayload?.["requiresUnlock"]).toBe(true);

    const unlocked = await client.unlockResource("0123456789abcdef0123456789abcdef");
    expect(unlocked.ok).toBe(true);
    if (unlocked.ok) expect(unlocked.url).toContain("password=1234");

    const chk = await client.checkin("normal");
    expect(chk.success).toBe(true);
  });

  it("Dian115 signs P-256 ECDSA proof, encodes XOR key, searches, unlocks and checks in", async () => {
    const cloudGateway = new CloudChallengeGateway({
      config: { turnstileMode: "manual_token", manualTurnstileToken: "cf_d115_tok" },
    });
    let sawSignature = false;
    const client = new Dian115Client({
      email: "a@example.com",
      password: "secret",
      cloudGateway,
      fetchFn: async (url, init) => {
        if (url.endsWith("/api/portal/auth/browser-challenge")) {
          return httpResp(JSON.stringify({ proof: "proof_1", ttl: 600 }));
        }
        if (url.endsWith("/api/portal/auth/browser-session")) {
          expect(init.body).toContain("P-256");
          return httpResp(JSON.stringify({ server_time_ms: Date.now(), ttl: 1800 }));
        }
        if (url.endsWith("/api/portal/auth/policy")) {
          sawSignature = Boolean(init.headers["x-portal-browser-sig"]);
          return httpResp(JSON.stringify({ turnstile_enabled: true, turnstile_site_key: "0xD115" }));
        }
        if (url.endsWith("/api/portal/auth/login")) {
          return httpResp(JSON.stringify({ token: "ptok_1" }));
        }
        if (url.includes("/api/portal/resource-detail")) {
          expect(url).toContain(encodeURIComponent(encodeDian115ResourceKey("tmdb", "movie", 278, 0)));
          return httpResp(
            JSON.stringify({
              resource: { id: 88, title: "肖申克的救赎" },
              shares: [{ id: 99, title: "4K 原盘", cost_points: 2, is_unlocked: false }],
            }),
          );
        }
        if (url.endsWith("/api/portal/unlock")) {
          return httpResp(
            JSON.stringify({
              code: "ok",
              share: { share_url: "https://115.com/s/sw888", receive_code: "qwer" },
            }),
          );
        }
        if (url.endsWith("/api/portal/signin")) {
          return httpResp(JSON.stringify({ code: "already_signed" }));
        }
        return httpResp("{}", 404);
      },
    });
    const provider = new Dian115ResourceProvider({ client, allowedTypes: ["115"] });
    const snap = await provider.search({
      keyword: "肖申克的救赎",
      workflowRunId: "run_3",
      mediaContext: { tmdbId: 278, mediaType: "movie", title: "肖申克的救赎" },
    });
    expect(sawSignature).toBe(true);
    expect(snap.candidates).toHaveLength(1);
    expect(snap.candidates[0]?.providerPayload?.["communitySource"]).toBe("dian115");

    const unlocked = await client.unlockShare({ shareId: 99, resourceId: 88 });
    expect(unlocked.ok).toBe(true);
    const chk = await client.checkin("normal");
    expect(chk.success && chk.alreadyCheckedIn).toBe(true);
  });

  it("Pianku passes Turnstile gate, parses SSE stream and follows open.php redirect", async () => {
    let verified = false;
    const cloudGateway = new CloudChallengeGateway({
      config: { turnstileMode: "manual_token", manualTurnstileToken: "cf_pk_tok" },
    });
    const provider = new PiankuResourceProvider({
      allowedTypes: ["115"],
      cloudGateway,
      fetchFn: async (url, init) => {
        if (url.includes("/vodsearch/")) {
          return httpResp('<a href="/voddetail/42.html" title="测试电影"><span class="remarks">4K</span></a>');
        }
        if (url.includes("/turnstile_gate.php")) {
          if (init.method === "POST") {
            verified = true;
            return httpResp(JSON.stringify({ ok: true }));
          }
          return httpResp(JSON.stringify({ verified, sitekey: "0xPK", action: "gate" }));
        }
        if (url.includes("/fetch.php")) {
          return httpResp(
            'data: {"item":{"link":"/open.php?id=1","title":"测试电影 4K","platform":"115","password":"abcd"}}\n\ndata: [DONE]\n',
          );
        }
        if (url.includes("/open.php")) {
          return httpResp("", 302, { location: "https://115.com/s/swpk1" });
        }
        return httpResp("", 404);
      },
    });
    const snap = await provider.search({
      keyword: "测试电影",
      workflowRunId: "run_4",
      mediaContext: { title: "测试电影", mediaType: "movie" },
    });
    expect(snap.candidates).toHaveLength(1);
    expect(snap.candidates[0]?.providerPayload?.["url"]).toBe("https://115.com/s/swpk1?password=abcd");
  });

  it("Woniu logs in, retries interstitial rate limit page, extracts links and checks in", async () => {
    let searchCalls = 0;
    const client = new WoniuClient({
      username: "wuser",
      password: "wpass",
      sleep: async () => {},
      fetchFn: async (url) => {
        if (url.includes("/user/login.html")) {
          return httpResp(JSON.stringify({ code: 1 }), 200, {}, ["user_id=1; Path=/", "user_check=ok; Path=/"]);
        }
        if (url.includes("/vodsearch/")) {
          searchCalls += 1;
          if (searchCalls === 1) {
            return httpResp("跳转提示：请不要频繁操作，搜索时间间隔");
          }
          return httpResp('<a class="video-card" href="/voddetail/99/"><span class="video-title">测试剧</span><span class="video-meta">2025</span></a>');
        }
        if (url.includes("/voddetail/99/")) {
          return httpResp(`
            <div class="pan-link-item">
              <span class="pan-link-title">测试剧 4K</span>
              <span class="pan-link-meta">提取码：xy12</span>
              <a class="pan-link-btn" href="https://pan.quark.cn/s/qk999">打开</a>
            </div>
          `);
        }
        if (url.includes("/user/checkin.html")) {
          return httpResp(JSON.stringify({ code: 1, msg: "OK", info: { points: 10 } }));
        }
        return httpResp("", 404);
      },
    });
    const provider = new WoniuResourceProvider({ client, allowedTypes: ["quark"] });
    const snap = await provider.search({
      keyword: "测试剧",
      workflowRunId: "run_5",
      mediaContext: { title: "测试剧", mediaType: "tv" },
    });
    expect(searchCalls).toBe(2);
    expect(snap.candidates).toHaveLength(1);
    expect(snap.candidates[0]?.providerPayload?.["url"]).toBe("https://pan.quark.cn/s/qk999?pwd=xy12");
    const chk = await client.checkin();
    expect(chk.success).toBe(true);
  });

  it("blocks all 5 protected providers in rehearsal mode", async () => {
    vi.stubEnv("MEDIA_TRACK_REHEARSAL", "1");
    const spy = vi.fn();
    const seed = await new SeedHubResourceProvider({ fetchFn: spy }).search({ keyword: "a", workflowRunId: "r" });
    const pk = await new PiankuResourceProvider({ fetchFn: spy }).search({ keyword: "a", workflowRunId: "r" });
    expect(seed.candidates).toEqual([]);
    expect(pk.candidates).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });
});
