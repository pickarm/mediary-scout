import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CloudChallengeGateway,
  isCloudflareChallenge,
  sanitizeCloudSolverError,
  validateCloudServiceUrl,
} from "./index.js";

function resp(text: string, status = 200, headers: Record<string, string> = {}) {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null },
    text: async () => text,
  };
}

describe("cloud-solver gateway", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("detects Cloudflare challenge responses while letting valid JSON pass", () => {
    expect(isCloudflareChallenge("<html><title>Just a moment...</title></html>", 403)).toBe(true);
    expect(isCloudflareChallenge("ok", 403, { "cf-mitigated": "challenge" })).toBe(true);
    expect(
      isCloudflareChallenge("cdn-cgi/challenge-platform", 403, { server: "cloudflare" }),
    ).toBe(true);
    expect(
      isCloudflareChallenge('{"ok":true,"data":[]}', 200, { "content-type": "application/json" }),
    ).toBe(false);
  });

  it("validates self-hosted http urls and blocks metadata/wildcard SSRF hosts", () => {
    expect(validateCloudServiceUrl("http://flaresolverr:8191/")).toBe("http://flaresolverr:8191");
    expect(validateCloudServiceUrl("https://api.capsolver.com")).toBe("https://api.capsolver.com");
    expect(() => validateCloudServiceUrl("http://169.254.169.254/latest")).toThrow();
    expect(() => validateCloudServiceUrl("http://0.0.0.0:8191")).toThrow();
    expect(() => validateCloudServiceUrl("http://user:pass@flaresolverr:8191")).toThrow();
  });

  it("auto-detects sync Turnstile gateway (/health -> /solve)", async () => {
    const calls: string[] = [];
    const gw = new CloudChallengeGateway({
      config: {
        turnstileEnabled: true,
        turnstileMode: "auto",
        turnstileEndpoint: "http://turnstile:8000",
        turnstileApiKey: "secret_api_key_123",
      },
      fetchFn: async (url) => {
        calls.push(url);
        if (url.endsWith("/health")) return resp(JSON.stringify({ status: "ok", solver: "turnstile" }));
        if (url.endsWith("/solve")) return resp(JSON.stringify({ token: "cf_tok_sync_ok" }));
        return resp("{}", 404);
      },
    });
    const token = await gw.solveTurnstile({ pageUrl: "https://example.com/login", siteKey: "0xABC" });
    expect(token).toBe("cf_tok_sync_ok");
    expect(calls).toEqual(["http://turnstile:8000/health", "http://turnstile:8000/solve"]);
  });

  it("supports CapSolver task API (/createTask + /getTaskResult)", async () => {
    let polls = 0;
    const gw = new CloudChallengeGateway({
      config: {
        turnstileEnabled: true,
        turnstileMode: "capsolver",
        turnstileApiKey: "cap_key_xyz",
      },
      pollIntervalMs: 1,
      sleep: async () => {},
      fetchFn: async (url, init) => {
        if (url.endsWith("/createTask")) {
          expect(init.body).toContain("AntiTurnstileTaskProxyLess");
          return resp(JSON.stringify({ errorId: 0, taskId: "task_1" }));
        }
        if (url.endsWith("/getTaskResult")) {
          polls += 1;
          return polls >= 2
            ? resp(JSON.stringify({ errorId: 0, status: "ready", solution: { token: "cf_tok_cap" } }))
            : resp(JSON.stringify({ errorId: 0, status: "processing" }));
        }
        return resp("{}", 404);
      },
    });
    const token = await gw.solveTurnstile({ pageUrl: "https://hdhaven.com/login", siteKey: "0xDEF" });
    expect(token).toBe("cf_tok_cap");
    expect(polls).toBe(2);
  });

  it("supports manual token mode and FlareSolverr/Browserless page solvers", async () => {
    const manualGw = new CloudChallengeGateway({
      config: { turnstileMode: "manual_token", manualTurnstileToken: "manual_cf_tok" },
    });
    expect(
      await manualGw.solveTurnstile({ pageUrl: "https://example.com", siteKey: "0x111" }),
    ).toBe("manual_cf_tok");

    const flareGw = new CloudChallengeGateway({
      config: {
        pageSolverEnabled: true,
        pageSolverMode: "flaresolverr",
        pageSolverEndpoint: "http://flaresolverr:8191",
      },
      fetchFn: async (url) => {
        expect(url).toBe("http://flaresolverr:8191/v1");
        return resp(
          JSON.stringify({
            status: "ok",
            solution: {
              response: "<html><body>ok</body></html>",
              cookies: [{ name: "cf_clearance", value: "abc", domain: ".seedhub.cc" }],
              userAgent: "TestUA/1.0",
              status: 200,
            },
          }),
        );
      },
    });
    const flareRes = await flareGw.solvePage({ url: "https://www.seedhub.cc/s/test/" });
    expect(flareRes.html).toContain("ok");
    expect(flareRes.cookies[0]?.name).toBe("cf_clearance");

    const blGw = new CloudChallengeGateway({
      config: {
        pageSolverEnabled: true,
        pageSolverMode: "browserless",
        pageSolverEndpoint: "https://chrome.browserless.io",
        pageSolverApiKey: "bl_tok_123",
      },
      fetchFn: async (url) => {
        expect(url).toContain("/content?token=bl_tok_123");
        return resp("<html><body>rendered</body></html>");
      },
    });
    const blRes = await blGw.solvePage({ url: "https://www.seedhub.cc/s/test/" });
    expect(blRes.html).toContain("rendered");
  });

  it("blocks outbound calls in rehearsal mode and redacts secrets", async () => {
    vi.stubEnv("MEDIA_TRACK_REHEARSAL", "1");
    const fetchSpy = vi.fn();
    const gw = new CloudChallengeGateway({
      config: { turnstileEnabled: true, turnstileEndpoint: "http://turnstile:8000" },
      fetchFn: fetchSpy,
    });
    await expect(
      gw.solveTurnstile({ pageUrl: "https://example.com", siteKey: "0x123" }),
    ).rejects.toThrow(/MEDIA_TRACK_REHEARSAL=1/);
    expect(fetchSpy).not.toHaveBeenCalled();

    const sanitized = sanitizeCloudSolverError(
      "failed clientKey=super_secret_999 Authorization: Bearer tok_abc",
      ["super_secret_999"],
    );
    expect(sanitized).not.toContain("super_secret_999");
    expect(sanitized).not.toContain("tok_abc");
  });
});
