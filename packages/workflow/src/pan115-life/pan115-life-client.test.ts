import { afterEach, describe, expect, it } from "vitest";
import { Pan115AuthError } from "../pan115-cookie-client.js";
import {
  Pan115LifeClient,
  Pan115LifeRateLimitError,
  parseJsonBigIntSafe,
} from "./pan115-life-client.js";

const TEST_COOKIE = "UID=12345_A1_test; CID=cid_secret_999; SEID=seid_secret_888";

describe("parseJsonBigIntSafe", () => {
  it("preserves strings with escaped quotes/backslashes, floats, scientific notation, and <16-digit integers", () => {
    const raw = `{
      "escaped": "hello \\\\\\"world\\\\\\" 1234567890123456789",
      "quote": "movie \\"9007199254740993\\" cut",
      "floatVal": 1234567890123456.78,
      "sciVal": 1234567890123456e3,
      "shortInt15": 123456789012345,
      "longInt16": 9007199254740992,
      "longInt19": 2847192837465192837,
      "negLong16": -1234567890123456
    }`;
    const parsed = parseJsonBigIntSafe<{
      escaped: string;
      quote: string;
      floatVal: number;
      sciVal: number;
      shortInt15: number;
      longInt16: string;
      longInt19: string;
      negLong16: string;
    }>(raw);

    expect(parsed.escaped).toBe('hello \\"world\\" 1234567890123456789');
    expect(parsed.quote).toBe('movie "9007199254740993" cut');
    expect(typeof parsed.floatVal).toBe("number");
    expect(typeof parsed.sciVal).toBe("number");
    expect(parsed.shortInt15).toBe(123456789012345);
    expect(typeof parsed.shortInt15).toBe("number");
    expect(parsed.longInt16).toBe("9007199254740992");
    expect(parsed.longInt19).toBe("2847192837465192837");
    expect(parsed.negLong16).toBe("-1234567890123456");
  });
});

describe("Pan115LifeClient", () => {
  const prevRehearsal = process.env.MEDIA_TRACK_REHEARSAL;

  afterEach(() => {
    if (prevRehearsal === undefined) {
      delete process.env.MEDIA_TRACK_REHEARSAL;
    } else {
      process.env.MEDIA_TRACK_REHEARSAL = prevRehearsal;
    }
  });

  it("blocks all network calls when MEDIA_TRACK_REHEARSAL=1", async () => {
    process.env.MEDIA_TRACK_REHEARSAL = "1";
    let called = false;
    const client = new Pan115LifeClient({
      cookie: TEST_COOKIE,
      cooldownMs: 0,
      fetchText: async () => {
        called = true;
        return { status: 200, ok: true, text: "{}" };
      },
    });

    await expect(client.ensureLifeCalendarEnabled()).rejects.toThrow("演练模式");
    await expect(client.pullEvents({ lastEventId: null, lastEventTime: 0 })).rejects.toThrow("演练模式");
    await expect(client.getDirectoryAncestors("123")).rejects.toThrow("演练模式");
    expect(called).toBe(false);
  });

  it("uses baseline mode (limit=1, offset=0) on first poll with no cursor", async () => {
    const requestedUrls: string[] = [];
    const client = new Pan115LifeClient({
      cookie: TEST_COOKIE,
      cooldownMs: 0,
      fetchText: async (url) => {
        requestedUrls.push(url);
        return {
          status: 200,
          ok: true,
          text: `{
            "state": true,
            "data": {
              "count": 1,
              "list": [
                {
                  "id": 2999999999999999999,
                  "file_id": 3111111111111111111,
                  "parent_id": 3000000000000000001,
                  "file_name": "OldBaseline.mkv",
                  "file_category": 1,
                  "file_size": 1024,
                  "update_time": 1730000000,
                  "type": 2
                }
              ]
            }
          }`,
        };
      },
    });

    const result = await client.pullEvents({ lastEventId: null, lastEventTime: 0 });
    expect(requestedUrls).toEqual([
      "https://webapi.115.com/behavior/detail?type=&limit=1&offset=0",
    ]);
    expect(result.baselineOnly).toBe(true);
    expect(result.events).toEqual([]);
    expect(result.latestEventId).toBe("2999999999999999999");
    expect(result.latestEventTime).toBe(1730000000);
    expect(result.pagesFetched).toBe(1);
  });

  it("reverses incremental pages to chronological order and ignores non-mutating events without swallowing real changes", async () => {
    const calls: string[] = [];
    const sleepCalls: number[] = [];

    const client = new Pan115LifeClient({
      cookie: TEST_COOKIE,
      cooldownMs: 25,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      fetchText: async (url) => {
        calls.push(url);
        if (url.includes("offset=0")) {
          // 列表返回逆序（新 -> 旧）；limit=2 时会继续翻页
          return {
            status: 200,
            ok: true,
            text: `{
              "state": true,
              "data": {
                "list": [
                  {
                    "id": 9007199254740995005,
                    "file_id": 5000000000000000002,
                    "parent_id": 4000000000000000001,
                    "file_name": "Watched.mkv",
                    "file_category": 1,
                    "update_time": 1730000500,
                    "type": 8
                  },
                  {
                    "id": 9007199254740995004,
                    "file_id": 5000000000000000001,
                    "parent_id": 4000000000000000001,
                    "file_name": "NewName.mkv",
                    "file_category": 1,
                    "update_time": 1730000400,
                    "type": 24
                  }
                ]
              }
            }`,
          };
        }
        return {
          status: 200,
          ok: true,
          text: `{
            "state": true,
            "data": {
              "list": [
                {
                  "id": 9007199254740995003,
                  "file_id": 5000000000000000002,
                  "parent_id": 4000000000000000001,
                  "file_name": "Watched.mkv",
                  "file_category": 1,
                  "update_time": 1730000300,
                  "type": 2
                },
                {
                  "id": 9007199254740995002,
                  "file_id": 5000000000000000003,
                  "parent_id": 4000000000000000001,
                  "file_name": "UploadedFirst.mkv",
                  "file_category": 1,
                  "update_time": 1730000200,
                  "type": 2
                },
                {
                  "id": 9007199254740995001,
                  "file_id": 5000000000000000099,
                  "parent_id": 4000000000000000001,
                  "file_name": "AlreadySynced.mkv",
                  "file_category": 1,
                  "update_time": 1730000100,
                  "type": 2
                }
              ]
            }
          }`,
        };
      },
    });

    const res = await client.pullEvents({
      lastEventId: "9007199254740995001",
      lastEventTime: 1730000100,
      firstBatchSize: 2,
    });

    expect(calls).toHaveLength(2);
    expect(calls.every((u) => u.startsWith("https://webapi.115.com/behavior/detail"))).toBe(true);
    expect(sleepCalls).toEqual([25]);
    expect(res.baselineOnly).toBe(false);
    expect(res.latestEventId).toBe("9007199254740995005");
    expect(res.latestEventTime).toBe(1730000500);
    // 5000000000000000002 的较新事件 type=8 (ignore) 不得占坑去重，其同批内的 type=2 (create) 应正常保留
    expect(res.events.map((e) => e.id)).toEqual([
      "9007199254740995002",
      "9007199254740995003",
      "9007199254740995004",
    ]);
    expect(res.events[0]?.actionKind).toBe("create");
    expect(res.events[1]?.actionKind).toBe("create");
    expect(res.events[2]?.actionKind).toBe("rename");
  });

  it("does not trip rate-limit fuse on normal 200 JSON filenames containing risk keywords or updateTime=0", async () => {
    const client = new Pan115LifeClient({
      cookie: TEST_COOKIE,
      cooldownMs: 0,
      fetchText: async () => ({
        status: 200,
        ok: true,
        text: JSON.stringify({
          state: true,
          data: {
            list: [
              {
                id: "9007199254740996002",
                file_id: "5000000000000001002",
                parent_id: "4000000000000000001",
                file_name: "风控实战 Full Throttle rate limit.mkv",
                file_category: 1,
                update_time: 0,
                type: 2,
              },
              {
                id: "9007199254740996001",
                file_id: "5000000000000001001",
                parent_id: "4000000000000000001",
                file_name: "NormalEpisode.mkv",
                file_category: 1,
                update_time: 1730000200,
                type: 2,
              },
            ],
          },
        }),
      }),
    });

    const res = await client.pullEvents({
      lastEventId: "9007199254740995999",
      lastEventTime: 1730000100,
    });
    expect(res.events).toHaveLength(2);
    expect(res.events[0]?.fileName).toBe("NormalEpisode.mkv");
    expect(res.events[1]?.fileName).toContain("风控实战");
  });

  it("throws Pan115AuthError on errno 990001 and Pan115LifeRateLimitError on 405/429/WAF patterns", async () => {
    const authClient = new Pan115LifeClient({
      cookie: TEST_COOKIE,
      cooldownMs: 0,
      fetchText: async () => ({
        status: 200,
        ok: true,
        text: JSON.stringify({ state: false, errno: 990001, error: "登录超时，请重新登录。" }),
      }),
    });
    await expect(authClient.pullEvents({ lastEventId: "1", lastEventTime: 1 })).rejects.toBeInstanceOf(
      Pan115AuthError,
    );

    const rate405Client = new Pan115LifeClient({
      cookie: TEST_COOKIE,
      cooldownMs: 0,
      fetchText: async () => ({
        status: 405,
        ok: false,
        text: "405 Method Not Allowed CID=cid_secret_999",
      }),
    });
    await expect(
      rate405Client.pullEvents({ lastEventId: "1", lastEventTime: 1 }),
    ).rejects.toBeInstanceOf(Pan115LifeRateLimitError);

    try {
      await rate405Client.pullEvents({ lastEventId: "1", lastEventTime: 1 });
    } catch (err) {
      expect(err).toBeInstanceOf(Pan115LifeRateLimitError);
      expect((err as Error).message).not.toContain("cid_secret_999");
    }

    const waf200Client = new Pan115LifeClient({
      cookie: TEST_COOKIE,
      cooldownMs: 0,
      fetchText: async () => ({
        status: 200,
        ok: true,
        text: JSON.stringify({ state: false, error: "检测到安全威胁，请求过于频繁，访问阻断" }),
      }),
    });
    await expect(
      waf200Client.ensureLifeCalendarEnabled(),
    ).rejects.toBeInstanceOf(Pan115LifeRateLimitError);
  });

  it("validates echoed cid in getDirectoryAncestors to prevent silent fallback to root '0'", async () => {
    const client = new Pan115LifeClient({
      cookie: TEST_COOKIE,
      cooldownMs: 0,
      fetchText: async (url) => {
        if (url.includes("cid=999999999999999991")) {
          // 115 在目录已删除时静默返回 cid: "0"
          return {
            status: 200,
            ok: true,
            text: JSON.stringify({
              state: true,
              cid: "0",
              path: [{ cid: "0", name: "根目录" }],
            }),
          };
        }
        return {
          status: 200,
          ok: true,
          text: `{
            "state": true,
            "cid": 888888888888888882,
            "path": [
              { "cid": 0, "name": "根目录" },
              { "cid": 777777777777777771, "name": "媒体库" },
              { "cid": 888888888888888882, "name": "电影" }
            ]
          }`,
        };
      },
    });

    expect(await client.getDirectoryAncestors("999999999999999991")).toBeNull();
    expect(await client.getDirectoryAncestors("888888888888888882")).toEqual([
      { cid: "0", name: "根目录" },
      { cid: "777777777777777771", name: "媒体库" },
      { cid: "888888888888888882", name: "电影" },
    ]);
  });
});
