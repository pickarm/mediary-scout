import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultStrmSettings,
  type StrmDirectoryMapping,
  type StrmEntryRecord,
  type StrmScrapeRecord,
  type StrmSettingsRecord,
  type StrmStore,
} from "@media-track/workflow/strm";
import {
  buildMappingChangeOffer,
  buildOpenlistSettingsChangeOffer,
  buildRootChangeOffer,
  copyStrmDirectoryTree,
  executeStrmPathSync,
  scanStrmDirectoryArtifacts,
} from "./strm-path-migration";

function createMemoryStore(seed?: {
  settings?: StrmSettingsRecord;
  mapping?: StrmDirectoryMapping;
  entries?: StrmEntryRecord[];
  scrapes?: StrmScrapeRecord[];
}) {
  const settingsMap = new Map<string, StrmSettingsRecord>();
  if (seed?.settings) settingsMap.set(seed.settings.accountId, structuredClone(seed.settings));
  const mappingsMap = new Map<string, StrmDirectoryMapping>();
  if (seed?.mapping) mappingsMap.set(seed.mapping.id, structuredClone(seed.mapping));
  const entriesMap = new Map<string, StrmEntryRecord>();
  for (const e of seed?.entries ?? []) entriesMap.set(e.id, structuredClone(e));
  const scrapesMap = new Map<string, StrmScrapeRecord>();
  for (const s of seed?.scrapes ?? []) {
    scrapesMap.set(`${s.accountId}:${s.mediaType}:${s.tmdbId}`, structuredClone(s));
  }

  const store = {
    async getSettings(accountId: string) {
      return settingsMap.get(accountId) ?? createDefaultStrmSettings(accountId);
    },
    async getMapping(accountId: string, mappingId: string) {
      const m = mappingsMap.get(mappingId);
      return m && m.accountId === accountId ? structuredClone(m) : null;
    },
    async listEntries(accountId: string, opts?: { mappingId?: string; status?: string }) {
      return [...entriesMap.values()]
        .filter((e) => {
          if (e.accountId !== accountId) return false;
          if (opts?.mappingId && e.mappingId !== opts.mappingId) return false;
          if (opts?.status && e.status !== opts.status) return false;
          return true;
        })
        .map((e) => structuredClone(e));
    },
    async getEntryByLocalPath(accountId: string, localStrmPath: string) {
      for (const e of entriesMap.values()) {
        if (e.accountId === accountId && e.localStrmPath === localStrmPath) {
          return structuredClone(e);
        }
      }
      return null;
    },
    async upsertEntry(entry: StrmEntryRecord) {
      // 严格模拟 PostgreSQL：按 (account_id, local_strm_path) 冲突更新，主键 id 重复则报错
      for (const existing of entriesMap.values()) {
        if (existing.accountId === entry.accountId && existing.localStrmPath === entry.localStrmPath) {
          const updated = { ...structuredClone(entry), id: existing.id };
          entriesMap.set(existing.id, updated);
          return structuredClone(updated);
        }
      }
      if (entriesMap.has(entry.id)) {
        throw new Error(`duplicate key value violates unique constraint "strm_entries_pkey"`);
      }
      entriesMap.set(entry.id, structuredClone(entry));
      return structuredClone(entry);
    },
    async relocateEntry(
      accountId: string,
      entryId: string,
      patch: { localStrmPath: string; openlistPath: string; strmHash: string; updatedAt?: string },
    ) {
      const existing = entriesMap.get(entryId);
      if (!existing || existing.accountId !== accountId) return null;
      for (const other of entriesMap.values()) {
        if (other.id !== entryId && other.accountId === accountId && other.localStrmPath === patch.localStrmPath) {
          throw new Error(`duplicate key value violates unique constraint "strm_entries_account_local_path"`);
        }
      }
      const next: StrmEntryRecord = {
        ...existing,
        localStrmPath: patch.localStrmPath,
        openlistPath: patch.openlistPath,
        strmHash: patch.strmHash,
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      };
      entriesMap.set(entryId, next);
      return structuredClone(next);
    },
    async getScrapeRecord(accountId: string, mediaType: string, tmdbId: number) {
      return structuredClone(scrapesMap.get(`${accountId}:${mediaType}:${tmdbId}`) ?? null);
    },
    async upsertScrapeRecord(record: StrmScrapeRecord) {
      scrapesMap.set(`${record.accountId}:${record.mediaType}:${record.tmdbId}`, structuredClone(record));
      return structuredClone(record);
    },
  } as unknown as StrmStore;

  return { store, entriesMap, scrapesMap };
}

describe("STRM 路径变更检测与无损同步（strm-path-migration）", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "strm-path-mig-"));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it("准确分类统计本地 STRM/NFO/图片/字幕并忽略暗哨与隐藏文件", async () => {
    const mediaDir = path.join(tempRoot, "old-root", "Movies", "沙丘2 (2024)");
    await fs.mkdir(mediaDir, { recursive: true });
    await fs.writeFile(path.join(tempRoot, "old-root", ".mediary-strm-sentinel"), "sentinel", "utf8");
    await fs.writeFile(path.join(mediaDir, ".DS_Store"), "junk", "utf8");
    await fs.writeFile(path.join(mediaDir, "沙丘2.strm"), "http://openlist:5244/d/QK/Movies/dune.mkv\n", "utf8");
    await fs.writeFile(path.join(mediaDir, "沙丘2.nfo"), "<movie/>", "utf8");
    await fs.writeFile(path.join(mediaDir, "poster.jpg"), "imgdata", "utf8");
    await fs.writeFile(path.join(mediaDir, "沙丘2.zh.srt"), "sub", "utf8");

    const stats = await scanStrmDirectoryArtifacts(path.join(tempRoot, "old-root"));
    expect(stats.strmCount).toBe(1);
    expect(stats.nfoCount).toBe(1);
    expect(stats.imageCount).toBe(1);
    expect(stats.subtitleCount).toBe(1);
    expect(stats.otherCount).toBe(0);
    expect(stats.totalFiles).toBe(4);
    expect(stats.totalBytes).toBeGreaterThan(0);

    const offer = await buildRootChangeOffer(
      path.join(tempRoot, "old-root"),
      path.join(tempRoot, "new-root"),
    );
    expect(offer?.kind).toBe("root_change");
    expect(offer?.summary).toContain("1 个 .strm");
    expect(offer?.summary).toContain("1 个 NFO");
  });

  it("migrate_root 幂等复制旧根目录文件并保留原目录，拒绝父子嵌套互拷", async () => {
    const oldRoot = path.join(tempRoot, "old-media");
    const newRoot = path.join(tempRoot, "new-media");
    await fs.mkdir(path.join(oldRoot, "Movies", "A"), { recursive: true });
    await fs.writeFile(path.join(oldRoot, "Movies", "A", "A.strm"), "http://ol/d/QK/A.mkv\n", "utf8");
    await fs.writeFile(path.join(oldRoot, "Movies", "A", "A.nfo"), "<movie/>", "utf8");

    // 嵌套目录必须被拦截
    await expect(
      copyStrmDirectoryTree(oldRoot, path.join(oldRoot, "sub")),
    ).rejects.toThrow("嵌套");

    const { store } = createMemoryStore();
    const res1 = await executeStrmPathSync(
      "acct_1",
      { action: "migrate_root", fromPath: oldRoot, toPath: newRoot },
      { store, strmRoot: newRoot, validateRootInput: (p) => path.resolve(p) },
    );
    expect(res1.copiedFiles).toBe(2);
    expect(res1.skippedFiles).toBe(0);
    expect(await fs.readFile(path.join(oldRoot, "Movies", "A", "A.nfo"), "utf8")).toBe("<movie/>");
    expect(await fs.readFile(path.join(newRoot, "Movies", "A", "A.strm"), "utf8")).toContain("http://ol/d/QK/A.mkv");

    // 第二次执行应幂等跳过同名同大小文件
    const res2 = await executeStrmPathSync(
      "acct_1",
      { action: "migrate_root", fromPath: oldRoot, toPath: newRoot },
      { store, strmRoot: newRoot, validateRootInput: (p) => path.resolve(p) },
    );
    expect(res2.copiedFiles).toBe(0);
    expect(res2.skippedFiles).toBe(2);
  });

  it("migrate_mapping_local 复制旧子目录、更新台账与刮削记录并可同步重写 .strm 链接", async () => {
    const root = path.join(tempRoot, "strm-root");
    const oldSubDir = path.join(root, "OldMovies", "沙丘2");
    await fs.mkdir(oldSubDir, { recursive: true });
    await fs.writeFile(
      path.join(oldSubDir, "沙丘2.strm"),
      "http://openlist:5244/d/QK/Movies/dune.mkv?sign=keepme\n",
      "utf8",
    );
    await fs.writeFile(path.join(oldSubDir, "沙丘2.nfo"), "<movie><title>沙丘2</title></movie>", "utf8");

    const settings: StrmSettingsRecord = {
      ...createDefaultStrmSettings("acct_1"),
      openlistBaseUrl: "http://openlist:5244",
      playUrlPrefix: "https://ol.example.com",
      urlEncodingMode: "segment",
    };
    const mapping: StrmDirectoryMapping = {
      id: "map_1",
      accountId: "acct_1",
      connectedStorageId: "st_1",
      storageLabel: "夸克",
      remoteRootId: "r1",
      remoteRootPath: "Mediary Scout/Movies",
      openlistPath: "/QK2/Movies",
      localSubpath: "Movies",
      embyPathPrefix: "/media/Movies",
      mediaKind: "movie",
      copySubtitles: true,
      uploadScrapedToCloud: false,
      enabled: true,
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:00.000Z",
    };
    const entry: StrmEntryRecord = {
      id: "ent_1",
      accountId: "acct_1",
      mappingId: "map_1",
      connectedStorageId: "st_1",
      remoteFileId: "f1",
      remotePath: "Mediary Scout/Movies/沙丘2/沙丘2.mkv",
      openlistPath: "/QK/Movies/沙丘2/沙丘2.mkv",
      localStrmPath: "OldMovies/沙丘2/沙丘2.strm",
      fileSizeBytes: 1000,
      tmdbId: 693134,
      mediaType: "movie",
      title: "沙丘2",
      year: 2024,
      seasonNumber: null,
      episodeCodes: [],
      strmHash: "oldhash",
      scrapeStatus: "done",
      cloudUploadStatus: "none",
      status: "active",
      lastSeenAt: "2026-12-21T00:00:00.000Z",
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:00.000Z",
    };
    const scrape: StrmScrapeRecord = {
      accountId: "acct_1",
      mediaType: "movie",
      tmdbId: 693134,
      metadataJson: {},
      ratingsJson: {},
      externalIdsJson: {},
      writtenFiles: ["OldMovies/沙丘2/沙丘2.nfo"],
      updatedAt: "2026-12-21T00:00:00.000Z",
    };

    const { store, entriesMap, scrapesMap } = createMemoryStore({
      settings,
      mapping,
      entries: [entry],
      scrapes: [scrape],
    });
    const refreshServers = vi.fn(async () => ({ refreshed: ["emby"], failures: [] }));

    const result = await executeStrmPathSync(
      "acct_1",
      {
        action: "migrate_mapping_local",
        mappingId: "map_1",
        fromLocalSubpath: "OldMovies",
        toLocalSubpath: "Movies",
        fromOpenlistPath: "/QK/Movies",
        toOpenlistPath: "/QK2/Movies",
      },
      {
        store,
        strmRoot: root,
        validateRootInput: (p) => path.resolve(p),
        refreshServers,
        settingsRepository: { getSetting: async () => null },
      },
    );

    expect(result.copiedFiles).toBe(2);
    expect(result.updatedEntryCount).toBe(1);
    expect(result.rewrittenStrmCount).toBe(1);
    expect(result.updatedScrapeRecords).toBe(1);
    expect(result.embyRefreshed).toBe(true);

    const newStrm = await fs.readFile(path.join(root, "Movies", "沙丘2", "沙丘2.strm"), "utf8");
    expect(newStrm).toContain("https://ol.example.com/d/QK2/Movies/");
    expect(newStrm).toContain("sign=keepme");
    expect(await fs.readFile(path.join(root, "Movies", "沙丘2", "沙丘2.nfo"), "utf8")).toContain("沙丘2");
    expect(entriesMap.get("ent_1")?.localStrmPath).toBe("Movies/沙丘2/沙丘2.strm");
    expect(entriesMap.get("ent_1")?.openlistPath).toBe("/QK2/Movies/沙丘2/沙丘2.mkv");
    expect(scrapesMap.get("acct_1:movie:693134")?.writtenFiles).toEqual(["Movies/沙丘2/沙丘2.nfo"]);
  });

  it("仅变更 OpenList 域名或路径时原地刷新 .strm 链接，不动 NFO 与提示检测准确", async () => {
    const root = path.join(tempRoot, "strm-rw");
    const movieDir = path.join(root, "Movies", "三体");
    await fs.mkdir(movieDir, { recursive: true });
    await fs.writeFile(path.join(movieDir, "三体.strm"), "http://old-ol/d/QK/TV/1.mkv\n", "utf8");
    await fs.writeFile(path.join(movieDir, "三体.nfo"), "<tvshow>kept</tvshow>", "utf8");

    const before = {
      ...createDefaultStrmSettings("acct_1"),
      openlistBaseUrl: "http://old-ol:5244",
      playUrlPrefix: "",
    };
    const after = {
      ...before,
      playUrlPrefix: "https://new-ol.example.com",
    };
    const offer = buildOpenlistSettingsChangeOffer({ before, after, entriesCount: 1 });
    expect(offer?.kind).toBe("openlist_url_change");

    const entry: StrmEntryRecord = {
      id: "ent_2",
      accountId: "acct_1",
      mappingId: "map_2",
      connectedStorageId: "st_1",
      remoteFileId: "f2",
      remotePath: "TV/三体/1.mkv",
      openlistPath: "/QK/TV/1.mkv",
      localStrmPath: "Movies/三体/三体.strm",
      fileSizeBytes: 500,
      tmdbId: 1,
      mediaType: "tv",
      title: "三体",
      year: 2023,
      seasonNumber: 1,
      episodeCodes: ["E01"],
      strmHash: "oldhash",
      scrapeStatus: "done",
      cloudUploadStatus: "none",
      status: "active",
      lastSeenAt: "2026-12-21T00:00:00.000Z",
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:00.000Z",
    };
    const { store } = createMemoryStore({ settings: after, entries: [entry] });
    const rwRes = await executeStrmPathSync(
      "acct_1",
      { action: "rewrite_openlist_urls", fromOpenlistPath: "/QK/TV", toOpenlistPath: "/QK_NEW/TV" },
      { store, strmRoot: root, validateRootInput: (p) => path.resolve(p) },
    );
    expect(rwRes.rewrittenStrmCount).toBe(1);
    expect(await fs.readFile(path.join(movieDir, "三体.strm"), "utf8")).toContain(
      "https://new-ol.example.com/d/QK_NEW/TV/1.mkv",
    );
    expect(await fs.readFile(path.join(movieDir, "三体.nfo"), "utf8")).toBe("<tvshow>kept</tvshow>");

    // 验证 buildMappingChangeOffer 在只改 Emby 前缀时返回 emby_prefix_change
    const mBefore: StrmDirectoryMapping = {
      id: "m1",
      accountId: "acct_1",
      connectedStorageId: "st_1",
      storageLabel: "夸克",
      remoteRootId: "r1",
      remoteRootPath: "TV",
      openlistPath: "/QK/TV",
      localSubpath: "TV",
      embyPathPrefix: "/old/TV",
      mediaKind: "tv",
      copySubtitles: true,
      uploadScrapedToCloud: false,
      enabled: true,
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:00.000Z",
    };
    const embyOffer = await buildMappingChangeOffer({
      strmRoot: root,
      before: mBefore,
      after: { ...mBefore, embyPathPrefix: "/media/TV" },
      entriesCount: 1,
    });
    expect(embyOffer?.kind).toBe("emby_prefix_change");
  });
});
