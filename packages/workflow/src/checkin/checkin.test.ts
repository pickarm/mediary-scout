import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryHdhiveTokenStore } from "../community/hdhive-auth.js";
import { JuyingClient, type JuyingFetchFn } from "../community/juying-client.js";
import type { HdhiveConfig, JuyingConfig } from "../community/types.js";
import {
  CHECKIN_ERROR_MAX_LENGTH,
  InMemoryCheckinStore,
  computeStaggeredMinuteOfDay,
  confirmManualChannelCheckin,
  executeChannelCheckin,
  executeHdhiveCheckin,
  executeJuyingCheckin,
  executeQuarkCheckin,
  normalizeCheckinScheduleConfig,
  normalizeCheckinTimeZone,
  parseQuarkCheckinInput,
  type CheckinFetchFn,
  type CheckinHttpResponseLike,
} from "./index.js";

function jsonResponse(
  body: unknown,
  options?: { status?: number; headers?: Record<string, string>; setCookies?: string[] },
): CheckinHttpResponseLike & { headers: { get(name: string): string | null; getSetCookie?: () => string[] } } {
  const status = options?.status ?? 200;
  const headerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(options?.headers ?? {})) {
    headerMap.set(k.toLowerCase(), v);
  }
  const setCookies = options?.setCookies ?? [];
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
      ...(setCookies.length > 0 ? { getSetCookie: () => [...setCookies] } : {}),
    },
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

const originalRehearsal = process.env.MEDIA_TRACK_REHEARSAL;

afterEach(() => {
  if (originalRehearsal === undefined) {
    delete process.env.MEDIA_TRACK_REHEARSAL;
  } else {
    process.env.MEDIA_TRACK_REHEARSAL = originalRehearsal;
  }
  vi.restoreAllMocks();
});

describe("波次3 M1 纯函数与前后端边界", () => {
  it("types.ts 严禁引入 pg、node:* 或 AI SDK", () => {
    const typesPath = fileURLToPath(new URL("./types.ts", import.meta.url));
    const source = readFileSync(typesPath, "utf8");
    expect(source).not.toMatch(/from\s+["']node:/);
    expect(source).not.toMatch(/from\s+["']pg["']/);
    expect(source).not.toMatch(/from\s+["']ai["']/);
    expect(source).not.toMatch(/from\s+["']@ai-sdk\//);
  });

  it("parseQuarkCheckinInput 正确解析完整 URL 与裸串，保留 + / = 且拒绝占位符与控制符", () => {
    const rawUrl =
      "https://drive-m.quark.cn/1/clouddrive/capacity/growth/info?pr=ucpro&fr=pc&uc_param_str=&kps=AbC+DeF/123=&sign=XyZ%2B789%2F0%3D&vcode=v_998";
    const parsedUrl = parseQuarkCheckinInput(rawUrl);
    expect(parsedUrl).toEqual({
      ok: true,
      kps: "AbC+DeF/123=",
      sign: "XyZ+789/0=",
      vcode: "v_998",
      fr: "pc",
    });

    const rawSemi = "kps=kp+1=; sign=sg/2=; vcode=vc3; fr=android_1";
    expect(parseQuarkCheckinInput(rawSemi)).toEqual({
      ok: true,
      kps: "kp+1=",
      sign: "sg/2=",
      vcode: "vc3",
      fr: "android_1",
    });

    expect(parseQuarkCheckinInput("kps=***&sign=abc&vcode=123").ok).toBe(false);
    expect(parseQuarkCheckinInput("kps=ab c&sign=xyz&vcode=123").ok).toBe(false);
    expect(parseQuarkCheckinInput("kps=ab\x07c&sign=xyz&vcode=123").ok).toBe(false);
    expect(parseQuarkCheckinInput("kps=abc&sign=xyz&vcode=123&fr=bad/fr!").ok).toBe(false);
  });

  it("computeStaggeredMinuteOfDay 仅用纯 JS FNV-1a 且严格钳制在 [startMinute, endMinute - 1]", () => {
    const m1 = computeStaggeredMinuteOfDay({
      accountId: "acct_a",
      channel: "hdhive",
      checkinDate: "2026-12-25",
      windowStartHour: 8,
      windowEndHour: 10,
    });
    const m2 = computeStaggeredMinuteOfDay({
      accountId: "acct_a",
      channel: "hdhive",
      checkinDate: "2026-12-25",
      windowStartHour: 8,
      windowEndHour: 10,
    });
    expect(m1).toBe(m2);
    expect(m1).toBeGreaterThanOrEqual(480);
    expect(m1).toBeLessThanOrEqual(599);

    for (let i = 0; i < 50; i += 1) {
      const mEnd = computeStaggeredMinuteOfDay({
        accountId: `acct_${i}`,
        channel: "quark",
        checkinDate: "2026-12-25",
        windowStartHour: 23,
        windowEndHour: 24,
      });
      expect(mEnd).toBeGreaterThanOrEqual(1380);
      expect(mEnd).toBeLessThanOrEqual(1439);
    }
  });

  it("normalizeCheckinTimeZone 捕获非法时区并回退 Asia/Shanghai，normalizeCheckinScheduleConfig 强制禁用 pan115", () => {
    expect(normalizeCheckinTimeZone("America/New_York")).toBe("America/New_York");
    expect(normalizeCheckinTimeZone("Invalid/Mars_City")).toBe("Asia/Shanghai");
    expect(normalizeCheckinTimeZone("")).toBe("Asia/Shanghai");

    const normalized = normalizeCheckinScheduleConfig({
      enabled: true,
      timeZone: "Bad/Zone",
      windowStartHour: 22,
      windowEndHour: 10,
      channels: {
        hdhive: true,
        juying: false,
        quark: true,
        hdhaven: false,
        dian115: false,
        woniu: false,
        pan115: true,
      },
    });
    expect(normalized.timeZone).toBe("Asia/Shanghai");
    expect(normalized.windowStartHour).toBe(22);
    expect(normalized.windowEndHour).toBe(24);
    expect(normalized.channels.pan115).toBe(false);
    expect(normalized.channels.hdhive).toBe(true);
    expect(normalized.channels.quark).toBe(true);
  });
});

describe("InMemoryCheckinStore 状态机、CAS 与打卡日历", () => {
  it("支持 UTC 归一化、CAS 令牌校验、300 字符截断脱敏与 scheduler 冷却/跳过语义", async () => {
    const store = new InMemoryCheckinStore();

    // 传入偏移时区串应归一化为标准 UTC .toISOString()
    const first = await store.beginCheckinAttempt({
      accountId: "acct_1",
      channel: "hdhive",
      checkinDate: "2026-12-25",
      triggerSource: "scheduler",
      now: "2026-12-25T08:00:00+08:00",
    });
    expect(first.kind).toBe("proceed");
    if (first.kind !== "proceed") throw new Error("expected proceed");
    expect(first.record.startedAt).toBe("2026-12-25T00:00:00.000Z");

    // 活跃租约内阻止并发重入
    const concurrent = await store.beginCheckinAttempt({
      accountId: "acct_1",
      channel: "hdhive",
      checkinDate: "2026-12-25",
      triggerSource: "manual",
      now: "2026-12-25T00:01:00.000Z",
    });
    expect(concurrent.kind).toBe("in_progress");

    // 伪造旧 token 被 CAS 拒绝
    const wrongCas = await store.finishCheckinAttempt({
      accountId: "acct_1",
      channel: "hdhive",
      checkinDate: "2026-12-25",
      claimAttemptCount: first.claimAttemptCount,
      claimToken: "wrong-token",
      status: "failed",
      errorMessage: "should reject",
      now: "2026-12-25T00:01:05.000Z",
    });
    expect(wrongCas).toBeNull();

    // 租约过期后允许新尝试接管
    const second = await store.beginCheckinAttempt({
      accountId: "acct_1",
      channel: "hdhive",
      checkinDate: "2026-12-25",
      triggerSource: "scheduler",
      now: "2026-12-25T00:03:00.000Z",
    });
    expect(second.kind).toBe("proceed");
    if (second.kind !== "proceed") throw new Error("expected proceed");
    expect(second.claimAttemptCount).toBe(2);

    // 第 1 次的旧令牌必须被 CAS 拒绝
    const staleCommit = await store.finishCheckinAttempt({
      accountId: "acct_1",
      channel: "hdhive",
      checkinDate: "2026-12-25",
      claimAttemptCount: first.claimAttemptCount,
      claimToken: first.claimToken,
      status: "success",
      rewardSummary: "不应成功",
      now: "2026-12-25T00:03:05.000Z",
    });
    expect(staleCommit).toBeNull();

    // 第 2 次提交长错误且含敏感信息 -> 脱敏并截断至 300 字符
    const longErr = `请求失败 kps=SECRET_KPS_123 Bearer TOK_SECRET_XYZ ${"错".repeat(350)}`;
    const failedRec = await store.finishCheckinAttempt({
      accountId: "acct_1",
      channel: "hdhive",
      checkinDate: "2026-12-25",
      claimAttemptCount: second.claimAttemptCount,
      claimToken: second.claimToken,
      status: "failed",
      errorMessage: longErr,
      secretsToRedact: ["SECRET_KPS_123", "TOK_SECRET_XYZ"],
      now: "2026-12-25T00:03:10.000Z",
    });
    expect(failedRec).not.toBeNull();
    expect(failedRec?.errorMessage?.length).toBeLessThanOrEqual(CHECKIN_ERROR_MAX_LENGTH);
    expect(failedRec?.errorMessage).not.toContain("SECRET_KPS_123");
    expect(failedRec?.errorMessage).not.toContain("TOK_SECRET_XYZ");
    expect(failedRec?.details._claimToken).toBeUndefined();

    // scheduler 1 小时冷却保护
    const cooled = await store.beginCheckinAttempt({
      accountId: "acct_1",
      channel: "hdhive",
      checkinDate: "2026-12-25",
      triggerSource: "scheduler",
      now: "2026-12-25T00:20:00.000Z",
    });
    expect(cooled.kind).toBe("cooldown");

    // manual 可立即重试并最终成功，随后不可再重签或被手动确认覆盖
    const manualRetry = await store.beginCheckinAttempt({
      accountId: "acct_1",
      channel: "hdhive",
      checkinDate: "2026-12-25",
      triggerSource: "manual",
      now: "2026-12-25T00:21:00.000Z",
    });
    expect(manualRetry.kind).toBe("proceed");
    if (manualRetry.kind !== "proceed") throw new Error("expected proceed");
    await store.finishCheckinAttempt({
      accountId: "acct_1",
      channel: "hdhive",
      checkinDate: "2026-12-25",
      claimAttemptCount: manualRetry.claimAttemptCount,
      claimToken: manualRetry.claimToken,
      status: "success",
      rewardSummary: "获得 +5 积分",
      now: "2026-12-25T00:21:05.000Z",
    });

    const dup = await store.beginCheckinAttempt({
      accountId: "acct_1",
      channel: "hdhive",
      checkinDate: "2026-12-25",
      triggerSource: "manual",
      now: "2026-12-25T00:25:00.000Z",
    });
    expect(dup.kind).toBe("already_done");

    const manualConfirmDup = await store.confirmManualCheckin({
      accountId: "acct_1",
      channel: "hdhive",
      checkinDate: "2026-12-25",
      now: "2026-12-25T00:26:00.000Z",
    });
    expect(manualConfirmDup.kind).toBe("already_done");
    expect(manualConfirmDup.record.status).toBe("success");
  });

  it("scheduler 对 skipped 返回 already_skipped；日历连签今日未签从昨天算且 enabledCount 不计 pan115", async () => {
    const store = new InMemoryCheckinStore();

    // 连续前两天已签
    for (const date of ["2026-12-23", "2026-12-24"]) {
      const c = await store.beginCheckinAttempt({
        accountId: "acct_cal",
        channel: "quark",
        checkinDate: date,
        triggerSource: "scheduler",
        now: `${date}T01:00:00.000Z`,
      });
      if (c.kind !== "proceed") throw new Error("expected proceed");
      await store.finishCheckinAttempt({
        accountId: "acct_cal",
        channel: "quark",
        checkinDate: date,
        claimAttemptCount: c.claimAttemptCount,
        claimToken: c.claimToken,
        status: "success",
        rewardSummary: "获得 +100 MB 容量",
        now: `${date}T01:00:02.000Z`,
      });
    }

    // 今日 juying 记录 skipped 后，再次 scheduler 必须返回 already_skipped
    const juyingClaim = await store.beginCheckinAttempt({
      accountId: "acct_cal",
      channel: "juying",
      checkinDate: "2026-12-25",
      triggerSource: "scheduler",
      now: "2026-12-25T01:00:00.000Z",
    });
    if (juyingClaim.kind !== "proceed") throw new Error("expected proceed");
    await store.finishCheckinAttempt({
      accountId: "acct_cal",
      channel: "juying",
      checkinDate: "2026-12-25",
      claimAttemptCount: juyingClaim.claimAttemptCount,
      claimToken: juyingClaim.claimToken,
      status: "skipped",
      errorMessage: "未配置凭证",
      now: "2026-12-25T01:00:01.000Z",
    });
    const juyingAgain = await store.beginCheckinAttempt({
      accountId: "acct_cal",
      channel: "juying",
      checkinDate: "2026-12-25",
      triggerSource: "scheduler",
      now: "2026-12-25T01:01:00.000Z",
    });
    expect(juyingAgain.kind).toBe("already_skipped");

    // pan115 手动打卡成功
    const panConfirm = await confirmManualChannelCheckin({
      store,
      accountId: "acct_cal",
      channel: "pan115",
      checkinDate: "2026-12-25",
      now: "2026-12-25T01:02:00.000Z",
    });
    expect(panConfirm.kind).toBe("confirmed");

    const view = await store.getCheckinCalendar("acct_cal", {
      days: 7,
      endDate: "2026-12-25",
      timeZone: "Asia/Shanghai",
      schedule: {
        enabled: true,
        channels: {
          hdhive: true,
          juying: false,
          quark: true,
          hdhaven: false,
          dian115: false,
          woniu: false,
          pan115: true, // 应被规范化忽略
        },
      },
    });
    expect(view.dates).toHaveLength(7);
    expect(view.dates[0]?.date).toBe("2026-12-25");
    // quark 今日尚未签到，但前两天连签 -> 锚点从昨天开始算应为 2
    expect(view.summary.streakDaysByChannel.quark).toBe(2);
    // pan115 今日已手动确认 -> 连签 1
    expect(view.summary.streakDaysByChannel.pan115).toBe(1);
    expect(view.summary.totalSuccessToday).toBe(1);
    // enabledCount 只统计安全渠道 hdhive + quark = 2
    expect(view.summary.enabledCount).toBe(2);
  });
});

describe("渠道执行器与演练/风控拦截", () => {
  it("115 枫叶签到绝不发任何外网请求，scheduler 下当天仅记录一次 skipped", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const store = new InMemoryCheckinStore();

    const first = await executeChannelCheckin({
      store,
      accountId: "acct_115",
      channel: "pan115",
      triggerSource: "scheduler",
      checkinDate: "2026-12-25",
      now: "2026-12-25T02:00:00.000Z",
    });
    expect(first.blockedByRiskPolicy).toBe(true);
    expect(first.status).toBe("skipped");
    expect(fetchSpy).not.toHaveBeenCalled();

    const second = await executeChannelCheckin({
      store,
      accountId: "acct_115",
      channel: "pan115",
      triggerSource: "scheduler",
      checkinDate: "2026-12-25",
      now: "2026-12-25T02:01:00.000Z",
    });
    expect(second.outcome).toBe("already_skipped");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("MEDIA_TRACK_REHEARSAL=1 拦截所有渠道及 JuyingClient.checkin()", async () => {
    process.env.MEDIA_TRACK_REHEARSAL = "1";
    const fetchMock = vi.fn();

    const hdhiveRes = await executeHdhiveCheckin({
      config: {
        enabled: true,
        authMode: "manual_token",
        baseUrl: "https://hdhive.com",
        clientId: "",
        clientSecret: "",
        apiKey: "",
        oauthBrokerUrl: "",
        oauthBrokerSecret: "",
        accessToken: "tok_1",
        refreshToken: "",
        expiresAt: null,
      },
      fetchFn: fetchMock,
    });
    expect(hdhiveRes.status).toBe("skipped");

    const juyingClient = new JuyingClient({
      baseUrl: "https://juying.example.com",
      username: "u1",
      password: "p1",
      fetchFn: fetchMock as unknown as JuyingFetchFn,
    });
    const juyingRes = await juyingClient.checkin();
    expect(juyingRes.status).toBe("skipped");

    const quarkRes = await executeQuarkCheckin({
      enabled: true,
      params: { kps: "k1", sign: "s1", vcode: "v1", fr: "pc" },
      fetchFn: fetchMock,
    });
    expect(quarkRes.status).toBe("skipped");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("HDHive 支持 401 单飞刷新重试、302 拒绝、HTTP 200 业务信封校验", async () => {
    const hdhiveConfig: HdhiveConfig = {
      enabled: true,
      authMode: "own_openapi",
      baseUrl: "https://hdhive.com",
      clientId: "cid",
      clientSecret: "csec",
      apiKey: "apikey_secret",
      oauthBrokerUrl: "",
      oauthBrokerSecret: "",
      accessToken: "old_access_tok",
      refreshToken: "ref_tok_1",
      expiresAt: "2099-01-01T00:00:00.000Z",
    };

    const calls: string[] = [];
    const tokenStore = new InMemoryHdhiveTokenStore({
      accessToken: "old_access_tok",
      refreshToken: "ref_tok_1",
      expiresAt: "2099-01-01T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    });

    const res401Retry = await executeHdhiveCheckin({
      accountId: "acct_hd_1",
      config: hdhiveConfig,
      tokenStore,
      fetchFn: async (url, init) => {
        calls.push(`${init.method} ${url}`);
        if (url.endsWith("/api/open/oauth/token")) {
          return jsonResponse({
            access_token: "new_access_tok",
            refresh_token: "ref_tok_2",
            expires_in: 3600,
          });
        }
        if (url.endsWith("/api/open/checkin")) {
          if (init.headers.Authorization === "Bearer old_access_tok") {
            return jsonResponse({ message: "expired" }, { status: 401 });
          }
          expect(init.headers["X-API-Key"]).toBe("apikey_secret");
          expect(init.redirect).toBe("manual");
          return jsonResponse({
            ok: true,
            code: 0,
            data: { points: 5, streak: 3 },
          });
        }
        return jsonResponse({}, { status: 404 });
      },
    });
    expect(res401Retry.status).toBe("success");
    expect(res401Retry.rewardSummary).toContain("+5 积分");
    expect(res401Retry.rewardSummary).toContain("连签 3 天");
    expect(calls).toHaveLength(3);

    // HTTP 200 业务信封已签到幂等
    const alreadyRes = await executeHdhiveCheckin({
      accountId: "acct_hd_2",
      config: hdhiveConfig,
      fetchFn: async () =>
        jsonResponse({ ok: false, code: 400, message: "今日已签到，明天再来" }),
    });
    expect(alreadyRes.status).toBe("already_checked_in");

    // 302 重定向必须拒绝
    const redirectRes = await executeHdhiveCheckin({
      accountId: "acct_hd_3",
      config: hdhiveConfig,
      fetchFn: async () =>
        jsonResponse({}, { status: 302, headers: { location: "https://evil.example" } }),
    });
    expect(redirectRes.status).toBe("failed");
    expect(redirectRes.errorMessage).toContain("重定向");
  });

  it("聚影 JuyingClient.checkin() 支持 405 回退 GET、业务信封失败拦截与幸运奖池 404 温降级", async () => {
    const juyingConfig: JuyingConfig = {
      enabled: true,
      baseUrl: "https://juying.example.com",
      username: "alice",
      password: "super_secret_password",
    };

    // 场景1：405 回退 GET + 幸运奖池中奖合并
    const res1 = await executeJuyingCheckin({
      accountId: "acct_jy_1",
      config: juyingConfig,
      includeLucky: true,
      fetchFn: async (url, init) => {
        if (url.endsWith("/api/csrf/")) {
          return jsonResponse({ csrfToken: "csrf_1" }, { setCookies: ["csrftoken=csrf_1"] });
        }
        if (url.endsWith("/api/app/login/")) {
          return jsonResponse({ token: "jy_jwt_1" });
        }
        if (url.endsWith("/api/app/checkin/do/")) {
          if (init.method === "POST") {
            return jsonResponse({ detail: "Method not allowed" }, { status: 405 });
          }
          return jsonResponse({ code: 0, data: { points: 5, continuous_days: 4 } });
        }
        if (url.endsWith("/api/app/checkin/lucky/")) {
          return jsonResponse({ code: 0, data: { points: 2 } });
        }
        return jsonResponse({}, { status: 404 });
      },
    });
    expect(res1.status).toBe("success");
    expect(res1.rewardSummary).toBe("签到 +5 积分（连签 4 天） · 幸运奖池 +2 积分");

    // 场景2：HTTP 200 业务信封报错 { code: 31001 } 判 failed 且不请求 lucky
    let luckyCalled = false;
    const res2 = await executeJuyingCheckin({
      accountId: "acct_jy_2",
      config: juyingConfig,
      fetchFn: async (url) => {
        if (url.endsWith("/api/csrf/")) {
          return jsonResponse({ csrfToken: "csrf_2" });
        }
        if (url.endsWith("/api/app/login/")) {
          return jsonResponse({ token: "jy_jwt_2" });
        }
        if (url.endsWith("/api/app/checkin/do/")) {
          return jsonResponse({ code: 31001, message: "登录状态异常" });
        }
        if (url.endsWith("/api/app/checkin/lucky/")) {
          luckyCalled = true;
        }
        return jsonResponse({}, { status: 404 });
      },
    });
    expect(res2.status).toBe("failed");
    expect(luckyCalled).toBe(false);

    // 场景3：幸运奖池返回 404 时绝不把主签到覆盖为 failed
    const res3 = await executeJuyingCheckin({
      accountId: "acct_jy_3",
      config: juyingConfig,
      fetchFn: async (url) => {
        if (url.endsWith("/api/csrf/")) return jsonResponse({ csrfToken: "csrf_3" });
        if (url.endsWith("/api/app/login/")) return jsonResponse({ token: "jy_jwt_3" });
        if (url.endsWith("/api/app/checkin/do/")) {
          return jsonResponse({ code: 0, data: { points: 3 } });
        }
        return jsonResponse({}, { status: 404 });
      },
    });
    expect(res3.status).toBe("success");
    expect(res3.rewardSummary).toBe("签到 +3 积分");
    expect((res3.details.lucky as { status: string }).status).toBe("unavailable");
  });

  it("夸克签到通过 URLSearchParams 保留 +/= 编码、已签短路及业务错误脱敏", async () => {
    const requestedUrls: string[] = [];
    const fetchMock: CheckinFetchFn = async (url, init) => {
      requestedUrls.push(url);
      expect(init.headers.Cookie).toBeUndefined();
      expect(init.redirect).toBe("manual");
      if (url.includes("/growth/info")) {
        return jsonResponse({
          code: 0,
          status: 200,
          data: { cap_sign: { sign_daily: false } },
        });
      }
      return jsonResponse({
        code: 0,
        status: 200,
        data: {
          sign_daily_reward: 104857600,
          sign_progress: 3,
          sign_target: 7,
        },
      });
    };

    const okRes = await executeQuarkCheckin({
      enabled: true,
      params: {
        kps: "Ab+Cd/Ef=",
        sign: "Xy+Zw/12=",
        vcode: "vc_99",
        fr: "pc",
      },
      fetchFn: fetchMock,
    });
    expect(okRes.status).toBe("success");
    expect(okRes.rewardSummary).toBe("获得 +100 MB 容量（连签进度 3/7）");
    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[0]).toContain("kps=Ab%2BCd%2FEf%3D");
    expect(requestedUrls[0]).toContain("sign=Xy%2BZw%2F12%3D");

    // info 返回 sign_daily=true 时短路不发 POST /sign
    let signCalled = false;
    const shortRes = await executeQuarkCheckin({
      enabled: true,
      params: { kps: "k1", sign: "s1", vcode: "v1", fr: "pc" },
      fetchFn: async (url) => {
        if (url.includes("/growth/sign")) signCalled = true;
        return jsonResponse({
          code: 0,
          data: { cap_sign: { sign_daily: true, sign_daily_reward: 52428800 } },
        });
      },
    });
    expect(shortRes.status).toBe("already_checked_in");
    expect(shortRes.rewardSummary).toContain("+50 MB");
    expect(signCalled).toBe(false);

    // HTTP 200 code !== 0 判 failed 并脱敏
    const bizFailRes = await executeQuarkCheckin({
      enabled: true,
      params: { kps: "SECRET_KPS_VAL", sign: "SECRET_SIGN_VAL", vcode: "SECRET_VCODE_VAL", fr: "pc" },
      fetchFn: async (url) => {
        if (url.includes("/growth/info")) {
          return jsonResponse({ code: 0, data: { cap_sign: { sign_daily: false } } });
        }
        return jsonResponse({
          code: 31001,
          message: "invalid kps=SECRET_KPS_VAL sign=SECRET_SIGN_VAL",
        });
      },
    });
    expect(bizFailRes.status).toBe("failed");
    expect(bizFailRes.errorMessage).toContain("重新抓包粘贴链接更新");
    expect(bizFailRes.errorMessage).not.toContain("SECRET_KPS_VAL");
    expect(bizFailRes.errorMessage).not.toContain("SECRET_SIGN_VAL");
  });
});
