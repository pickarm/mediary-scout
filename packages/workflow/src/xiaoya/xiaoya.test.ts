import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { brandOfUrl } from "../acquisition-v2/resource-link.js";
import {
  DEFAULT_ZIP_MAX_ENTRY_BYTES,
  DEFAULT_ZIP_MAX_LINE_BYTES,
  InMemoryXiaoyaStore,
  PostgresXiaoyaStore,
  XIAOYA_SYNC_STATUS_SETTING_KEY,
  XiaoyaResourceProvider,
  ZipStreamError,
  createPostgresDoubanIdResolver,
  normalizeXiaoyaTitle,
  parseXiaoyaShareListText,
  streamZipTextLines,
  syncXiaoyaIndex,
} from "./index.js";

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface SynthZipEntry {
  name: string;
  content: Buffer;
  method: 0 | 8;
  useDataDescriptor?: boolean;
}

/**
 * 合成符合 PKWARE 标准的真实 ZIP 字节流（含 Local File Header、可选 Data Descriptor、
 * Central Directory 与 End of Central Directory）。
 */
function buildSyntheticZip(entries: readonly SynthZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const isDir = entry.name.endsWith("/");
    const raw = isDir ? Buffer.alloc(0) : entry.content;
    const compressed =
      entry.method === 8 && !isDir ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const useDd = entry.useDataDescriptor === true && !isDir;
    const flags = (useDd ? 0x0008 : 0) | 0x0800; // UTF-8 filename flag

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(isDir ? 0 : entry.method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(useDd ? 0 : crc, 14);
    lfh.writeUInt32LE(useDd ? 0 : compressed.length, 18);
    lfh.writeUInt32LE(useDd ? 0 : raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const dd = useDd
      ? (() => {
          const b = Buffer.alloc(16);
          b.writeUInt32LE(0x08074b50, 0);
          b.writeUInt32LE(crc, 4);
          b.writeUInt32LE(compressed.length, 8);
          b.writeUInt32LE(raw.length, 12);
          return b;
        })()
      : Buffer.alloc(0);

    const localRecord = Buffer.concat([lfh, nameBuf, compressed, dd]);
    localParts.push(localRecord);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(isDir ? 0 : entry.method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(isDir ? 0x10 : 0, 38);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(Buffer.concat([cdh, nameBuf]));
    offset += localRecord.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

async function* chunkBuffer(buf: Buffer, step: number): AsyncIterable<Uint8Array> {
  for (let i = 0; i < buf.length; i += step) {
    yield buf.subarray(i, Math.min(i + step, buf.length));
  }
}

describe("zip-stream", () => {
  it("不使用 inflateRawSync，且默认单条目解压上限为 512MB", () => {
    expect(DEFAULT_ZIP_MAX_ENTRY_BYTES).toBe(512 * 1024 * 1024);
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(join(currentDir, "zip-stream.ts"), "utf8");
    expect(source).toContain("createInflateRaw");
    expect(source).not.toContain("inflateRawSync");
  });

  it("支持 Stored(0)、Deflate(8)、目录跳过与跨分片 UTF-8 逐行流式读取", async () => {
    const zipBuf = buildSyntheticZip([
      { name: "dir/", content: Buffer.alloc(0), method: 0 },
      {
        name: "stored.txt",
        content: Buffer.from("第一行：流浪地球\r\n第二行：星际穿越\n", "utf8"),
        method: 0,
      },
      {
        name: "deflated.txt",
        content: Buffer.from("第三行：三体\r\n第四行：长安十二时辰", "utf8"),
        method: 8,
      },
    ]);

    const lines: Array<{ entryName: string; line: string; lineNumber: number }> = [];
    for await (const item of streamZipTextLines(chunkBuffer(zipBuf, 7))) {
      lines.push(item);
    }

    expect(lines).toEqual([
      { entryName: "stored.txt", line: "第一行：流浪地球", lineNumber: 1 },
      { entryName: "stored.txt", line: "第二行：星际穿越", lineNumber: 2 },
      { entryName: "deflated.txt", line: "第三行：三体", lineNumber: 1 },
      { entryName: "deflated.txt", line: "第四行：长安十二时辰", lineNumber: 2 },
    ]);
  });

  it("支持 bit 3 Data Descriptor 流式解析多条目", async () => {
    const zipBuf = buildSyntheticZip([
      {
        name: "dd-deflate.txt",
        content: Buffer.from("alpha\nbeta\n", "utf8"),
        method: 8,
        useDataDescriptor: true,
      },
      {
        name: "dd-stored.txt",
        content: Buffer.from("gamma\ndelta", "utf8"),
        method: 0,
        useDataDescriptor: true,
      },
    ]);

    const lines: string[] = [];
    for await (const item of streamZipTextLines(chunkBuffer(zipBuf, 11))) {
      lines.push(`${item.entryName}:${item.line}`);
    }
    expect(lines).toEqual([
      "dd-deflate.txt:alpha",
      "dd-deflate.txt:beta",
      "dd-stored.txt:gamma",
      "dd-stored.txt:delta",
    ]);
  });

  it("单条目解压超过上限时立即抛错防 ZIP Bomb", async () => {
    const bombText = Buffer.from("A".repeat(4096) + "\n", "utf8");
    const zipBuf = buildSyntheticZip([
      { name: "bomb.txt", content: bombText, method: 8 },
    ]);

    const run = async () => {
      for await (const _ of streamZipTextLines(chunkBuffer(zipBuf, 13), {
        maxEntryBytes: 1024,
      })) {
        // consume
      }
    };

    await expect(run()).rejects.toThrow(ZipStreamError);
    await expect(run()).rejects.toThrow(/超过限制/);
  });

  it("无换行符超大 Deflate 流快速熔断，不发生 O(N^2) 主线程阻塞", async () => {
    expect(DEFAULT_ZIP_MAX_LINE_BYTES).toBe(1024 * 1024);
    // 构造 16MB 纯 'A' 无换行压缩流，默认单行上限 1MB 应在数毫秒内熔断
    const noNewline16Mb = Buffer.alloc(16 * 1024 * 1024, 0x41);
    const zipBuf = buildSyntheticZip([
      { name: "long-line-bomb.txt", content: noNewline16Mb, method: 8 },
    ]);

    const startedAt = Date.now();
    let caught: unknown = null;
    try {
      for await (const _ of streamZipTextLines(chunkBuffer(zipBuf, 4096))) {
        // consume
      }
    } catch (err) {
      caught = err;
    }
    const elapsedMs = Date.now() - startedAt;

    expect(caught).toBeInstanceOf(ZipStreamError);
    expect((caught as ZipStreamError).code).toBe("XIAOYA_ZIP_LINE_TOO_LONG");
    expect(elapsedMs).toBeLessThan(1000);
  });

  it("超过 64KB 的多条目 bit 3 Data Descriptor ZIP 触发多次 data 事件后仍准确回退不损坏后续条目", async () => {
    // 使用伪随机高熵文本避免压缩后小于单个 64KB 读取块，确保跨多轮 write + on("data")
    const entry1Lines: string[] = [];
    for (let i = 0; i < 3200; i += 1) {
      entry1Lines.push(`row1-${i}-${((i * 2654435761) >>> 0).toString(36)}`);
    }
    const entry2Lines: string[] = [];
    for (let i = 0; i < 3200; i += 1) {
      entry2Lines.push(`row2-${i}-${((i * 1597334677) >>> 0).toString(36)}`);
    }

    const zipBuf = buildSyntheticZip([
      {
        name: "dd-large-1.txt",
        content: Buffer.from(entry1Lines.join("\n") + "\n", "utf8"),
        method: 8,
        useDataDescriptor: true,
      },
      {
        name: "dd-large-2.txt",
        content: Buffer.from(entry2Lines.join("\n") + "\n", "utf8"),
        method: 8,
        useDataDescriptor: true,
      },
      {
        name: "tail-stored.txt",
        content: Buffer.from("final-ok\n", "utf8"),
        method: 0,
        useDataDescriptor: false,
      },
    ]);

    const seenByEntry = new Map<string, string[]>();
    for await (const item of streamZipTextLines(chunkBuffer(zipBuf, 8192))) {
      const arr = seenByEntry.get(item.entryName) ?? [];
      arr.push(item.line);
      seenByEntry.set(item.entryName, arr);
    }

    expect(seenByEntry.get("dd-large-1.txt")).toEqual(entry1Lines);
    expect(seenByEntry.get("dd-large-2.txt")).toEqual(entry2Lines);
    expect(seenByEntry.get("tail-stored.txt")).toEqual(["final-ok"]);
  });
});

describe("createPostgresDoubanIdResolver 容错与无负缓存", () => {
  it("同一解析器实例在表未创建时返回 []，建表并写入后可立即查得豆瓣 ID", async () => {
    let tableExists = false;
    const mockPool = {
      connect: async () => {
        throw new Error("not needed");
      },
      query: async (sql: string) => {
        if (sql.includes("to_regclass")) {
          expect(sql).not.toContain("public.douban_tmdb_map");
          return { rows: [{ exists: tableExists }] };
        }
        if (!tableExists) {
          const err = Object.assign(new Error("relation does not exist"), { code: "42P01" });
          throw err;
        }
        return { rows: [{ douban_id: "1889243" }] };
      },
    } as unknown as Parameters<typeof createPostgresDoubanIdResolver>[0];

    const resolver = createPostgresDoubanIdResolver(mockPool);
    await expect(resolver(157336, "movie")).resolves.toEqual([]);
    tableExists = true;
    await expect(resolver(157336, "movie")).resolves.toEqual(["1889243"]);
  });

  it("PostgresXiaoyaStore.findEntries 模糊匹配使用合法的 unnest + LIKE ESCAPE 语法（绝不使用 LIKE ANY ... ESCAPE）", async () => {
    const executedSqls: string[] = [];
    const mockClient = {
      query: async () => ({ rows: [] }),
      release: () => {},
    };
    const mockPool = {
      connect: async () => mockClient,
      query: async (sql: string) => {
        executedSqls.push(sql);
        return { rows: [] };
      },
    } as unknown as ConstructorParameters<typeof PostgresXiaoyaStore>[0];

    const store = new PostgresXiaoyaStore(mockPool);
    await store.findEntries({
      doubanIds: ["1889243"],
      normalizedTitles: ["interstellar"],
      shareKinds: ["115", "quark"],
      limit: 50,
    });

    const fuzzySql = executedSqls.find((s) => s.includes("LIKE"));
    expect(fuzzySql).toBeDefined();
    expect(fuzzySql).not.toMatch(/LIKE\s+ANY/i);
    expect(fuzzySql).toContain("unnest($1::text[])");
    expect(fuzzySql).toContain("ESCAPE '\\'");
  });
});

describe("parseXiaoyaShareListText & normalizeXiaoyaTitle", () => {
  it("兼容制表符、逗号、竖线与多空格，并通过 brandOfUrl 校验", () => {
    const raw = [
      "# 注释行",
      "mount_path\tshare_id\tshare_pwd\tfolder_id",
      "/电影/华语\tabc115xyz\t8888\t1001",
      "/电影/科幻,https://115.com/s/def115uvw?password=1234",
      "/剧集/美剧|qkShare99|qwer|dir9",
      "/动漫/日漫   https://www.123pan.com/s/pan123key?提取码=ab12",
      "/无效/恶意域名\thttps://evil.example.com/s/bad",
      "/缺少ID",
    ].join("\n");

    const res115 = parseXiaoyaShareListText(raw, "115share_list.txt", "2026-12-25T00:00:00Z");
    expect(res115.skippedCount).toBe(2);
    expect(res115.mounts).toHaveLength(4);
    expect(res115.mounts[0]).toMatchObject({
      mountPath: "/电影/华语",
      shareKind: "115",
      shareId: "abc115xyz",
      sharePwd: "8888",
      folderId: "1001",
      sourceFile: "115share_list.txt",
    });
    expect(res115.mounts[1]).toMatchObject({
      mountPath: "/电影/科幻",
      shareKind: "115",
      shareId: "def115uvw",
      sharePwd: "1234",
    });
    expect(res115.mounts[2]).toMatchObject({
      mountPath: "/剧集/美剧",
      shareKind: "115",
      shareId: "qkShare99",
    });
    expect(res115.mounts[3]).toMatchObject({
      mountPath: "/动漫/日漫",
      shareKind: "123",
      shareId: "pan123key",
      sharePwd: "ab12",
    });

    const quarkParsed = parseXiaoyaShareListText(
      "/剧集/日剧\tqkCode001\t9527",
      "quarkshare_list.txt",
      "2026-12-25T00:00:00Z",
    );
    expect(quarkParsed.mounts[0]?.shareKind).toBe("quark");
  });

  it("normalizeXiaoyaTitle 正确处理全半角、标点、括号年份与常见季后缀", () => {
    expect(normalizeXiaoyaTitle("流浪地球２（2023）{douban-26266893}")).toBe("流浪地球2");
    expect(normalizeXiaoyaTitle("庆余年 第2季 全36集")).toBe("庆余年");
    expect(normalizeXiaoyaTitle("Breaking Bad Season 1")).toBe("breakingbad");
    expect(normalizeXiaoyaTitle("Ｓｐｉｄｅｒ－Ｍａｎ：　Ｎｏ　Ｗａｙ　Ｈｏｍｅ")).toBe(
      "spidermannowayhome",
    );
    expect(normalizeXiaoyaTitle("Dark S03")).toBe("dark");
  });
});

describe("syncXiaoyaIndex & XiaoyaResourceProvider", () => {
  it("支持 ETag/304 跳过、404 可选文件平滑跳过、按 source_file 精准替换与千条分批入库", async () => {
    const settings = new Map<string, string>();
    const store = new InMemoryXiaoyaStore({
      readSetting: async (key) => settings.get(key) ?? null,
      writeSetting: async (key, val) => {
        settings.set(key, val);
      },
    });

    // 合成超过 1050 行的 index.zip 测试分批逻辑
    const indexLines = [
      "/电影/华语/流浪地球2 (2023) {douban-35267208}/流浪地球2.mkv\t\t35267208\tmovie\t2023\t2147483648",
      "/剧集/国剧/三体 (2023) {douban-26647087}/S01E01.mkv\t三体 第1季\t26647087\ttv\t2023\t1073741824",
    ];
    for (let i = 0; i < 1050; i += 1) {
      indexLines.push(`/电影/华语/测试片${i} (2022)/测试片${i}.mkv`);
    }
    const zipBytes = buildSyntheticZip([
      { name: "index.txt", content: Buffer.from(indexLines.join("\n"), "utf8"), method: 8 },
    ]);

    let etag115 = '"etag-115-v1"';
    let list115Body = "/电影/华语\tshare115a\tpwd1\n/电影/旧挂载\told115\tpwd0";
    let status115 = 200;
    let statusQuark = 200;
    let statusZip = 200;
    const seenIfNoneMatch: Record<string, string | null> = {};

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const fileName = url.split("/").pop() ?? "";
      seenIfNoneMatch[fileName] = headers.get("if-none-match");

      if (fileName === "115share_list.txt") {
        if (status115 === 304) {
          return new Response(null, { status: 304, headers: { etag: etag115 } });
        }
        return new Response(list115Body, {
          status: 200,
          headers: { etag: etag115, "last-modified": "Fri, 25 Dec 2026 00:00:00 GMT" },
        });
      }
      if (fileName === "quarkshare_list.txt") {
        if (statusQuark === 304) {
          return new Response(null, { status: 304, headers: { etag: '"etag-qk-v1"' } });
        }
        return new Response("/剧集/国剧\tqkShare01\t4321", {
          status: 200,
          headers: { etag: '"etag-qk-v1"' },
        });
      }
      if (fileName === "123share_list.txt") {
        return new Response("Not Found", { status: 404 });
      }
      if (fileName === "index.zip") {
        if (statusZip === 304) {
          return new Response(null, { status: 304, headers: { etag: '"etag-zip-v1"' } });
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < zipBytes.length; i += 256) {
              controller.enqueue(zipBytes.subarray(i, Math.min(i + 256, zipBytes.length)));
            }
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { etag: '"etag-zip-v1"' },
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    // 首次全量同步
    const first = await syncXiaoyaIndex({
      store,
      baseUrl: "https://mock.xiaoya.local",
      fetchImpl: mockFetch,
      now: () => "2026-12-25T08:00:00.000Z",
      env: {},
    });

    expect(first.didNetworkRequest).toBe(true);
    expect(first.skippedOptionalFiles).toEqual(["123share_list.txt"]);
    expect(first.errors).toEqual([]);
    expect(first.status.lastResult).toBe("synced");
    expect(first.status.mountCount).toBe(3);
    expect(first.status.entryCount).toBe(1052);
    expect(settings.get(XIAOYA_SYNC_STATUS_SETTING_KEY)).toBeTruthy();

    // 第二次全 304：携带 If-None-Match 且跳过写入
    status115 = 304;
    statusQuark = 304;
    statusZip = 304;
    const second = await syncXiaoyaIndex({
      store,
      baseUrl: "https://mock.xiaoya.local",
      fetchImpl: mockFetch,
      now: () => "2026-12-25T09:00:00.000Z",
      env: {},
    });

    expect(seenIfNoneMatch["115share_list.txt"]).toBe('"etag-115-v1"');
    expect(seenIfNoneMatch["index.zip"]).toBe('"etag-zip-v1"');
    expect(second.notModifiedFiles).toEqual([
      "115share_list.txt",
      "quarkshare_list.txt",
      "index.zip",
    ]);
    expect(second.status.lastResult).toBe("not_modified");
    expect(second.status.mountCount).toBe(3);
    expect(second.status.entryCount).toBe(1052);

    // 第三次仅 115share_list.txt 变更：精准替换 115 挂载，保留夸克挂载
    status115 = 200;
    etag115 = '"etag-115-v2"';
    list115Body = "/电影/华语\tshare115new\tpwd9";
    const third = await syncXiaoyaIndex({
      store,
      baseUrl: "https://mock.xiaoya.local",
      fetchImpl: mockFetch,
      now: () => "2026-12-25T10:00:00.000Z",
      env: {},
    });
    expect(third.updatedFiles).toEqual(["115share_list.txt"]);
    const mounts = await store.listMounts();
    expect(mounts.find((m) => m.mountPath === "/电影/旧挂载")).toBeUndefined();
    expect(mounts.find((m) => m.mountPath === "/电影/华语")?.shareId).toBe("share115new");
    expect(mounts.find((m) => m.mountPath === "/剧集/国剧")?.shareId).toBe("qkShare01");

    // 验证 Provider 通过 doubanId / resolveDoubanIdsByTmdb / 归一化片名检索与 allowedTypes 过滤
    const provider = new XiaoyaResourceProvider({
      store,
      allowedTypes: ["115", "quark"],
      resolveDoubanIdsByTmdb: async (tmdbId) => (tmdbId === 67890 ? ["26647087"] : []),
      now: () => "2026-12-25T10:01:00.000Z",
    });

    const movieSnap = await provider.search({
      keyword: "流浪地球 2",
      workflowRunId: "run_1",
      mediaContext: { tmdbId: 12345, mediaType: "movie", doubanId: "35267208" },
    });
    expect(movieSnap.sourceHealth?.status).toBe("healthy");
    expect(movieSnap.candidates).toHaveLength(1);
    expect(movieSnap.candidates[0]?.type).toBe("115");
    expect(movieSnap.candidates[0]?.providerPayload["url"]).toBe(
      "https://115.com/s/share115new?password=pwd9",
    );
    expect(movieSnap.candidates[0]?.providerPayload["password"]).toBe("pwd9");
    expect(brandOfUrl(String(movieSnap.candidates[0]?.providerPayload["url"]))).toBe("115");

    // 通过 TMDB -> 豆瓣映射反查夸克资源
    const tvSnap = await provider.search({
      keyword: "Three-Body",
      workflowRunId: "run_2",
      mediaContext: { tmdbId: 67890, mediaType: "tv" },
    });
    expect(tvSnap.candidates).toHaveLength(1);
    expect(tvSnap.candidates[0]?.type).toBe("quark");
    expect(tvSnap.candidates[0]?.providerPayload["url"]).toBe(
      "https://pan.quark.cn/s/qkShare01?pwd=4321",
    );
    expect(tvSnap.candidates[0]?.providerPayload["password"]).toBe("4321");

    // allowedTypes 仅允许 115 时应过滤掉夸克
    const only115Provider = new XiaoyaResourceProvider({
      store,
      allowedTypes: ["115"],
    });
    const filteredSnap = await only115Provider.search({ keyword: "三体" });
    expect(filteredSnap.candidates).toHaveLength(0);
    expect(filteredSnap.sourceHealth?.status).toBe("healthy");
  });

  it("演练模式 MEDIA_TRACK_REHEARSAL=1 严禁发起任何网络请求", async () => {
    const store = new InMemoryXiaoyaStore();
    let fetchCalled = 0;
    const result = await syncXiaoyaIndex({
      store,
      fetchImpl: async () => {
        fetchCalled += 1;
        throw new Error("should not be called");
      },
      env: { MEDIA_TRACK_REHEARSAL: "1" },
    });

    expect(fetchCalled).toBe(0);
    expect(result.didNetworkRequest).toBe(false);
    expect(result.skippedReason).toBe("rehearsal_mode");

    const provider = new XiaoyaResourceProvider({
      store,
      env: { MEDIA_TRACK_REHEARSAL: "1" },
    });
    const snap = await provider.search({ keyword: "不存在的片名" });
    expect(snap.candidates).toEqual([]);
    expect(snap.sourceHealth?.status).toBe("healthy");
  });
});
