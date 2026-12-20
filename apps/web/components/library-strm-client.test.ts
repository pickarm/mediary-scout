import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiRequestError,
  StrmPayloadError,
  actOnStrmDeleteEvent,
  autoAlignStrmMappings,
  browseOpenlistDirectory,
  buildStrmLogStreamUrl,
  createStrmMapping,
  deleteStrmMapping,
  formatStrmBytes,
  joinOpenlistPath,
  loadStrmConflicts,
  loadStrmDeleteEvents,
  loadStrmOverview,
  mergeStrmLogs,
  normalizeOpenlistPath,
  normalizeRatingPriority,
  prepareStrmSettingsUpdatePayload,
  resolveStrmConflict,
  runStrmAction,
  saveStrmSettings,
  testOpenlistConnection,
  updateStrmMapping,
  validateLocalSubpath,
  type StrmLogEntry,
} from "./library-strm-client";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("library-strm-client", () => {
  it("loads and normalizes overview payload with masked secrets and default artwork flags", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        ok: true,
        strmRoot: "/app/strm",
        sentinelHealthy: true,
        sentinelMessage: "暗哨校验通过",
        counts: {
          mappingsEnabled: 2,
          entriesTotal: 120,
          scrapedDone: 118,
          pendingConflicts: 3,
          pendingDeletes: 1,
        },
        runningJob: {
          active: true,
          mode: "full_sync_and_scrape",
          done: 40,
          total: 120,
          currentItem: "流浪地球2 (2023).strm",
        },
        settings: {
          enabled: true,
          openlistBaseUrl: "http://192.168.1.10:5244",
          openlistAuthMode: "token",
          hasOpenlistToken: true,
          openlistTokenMask: "al-****89ab",
          deleteSyncMode: "approval",
          scraper: {
            enabled: true,
            ratingPriority: ["imdb", "douban"],
            hasOmdbApiKey: true,
            omdbApiKeyMask: "om****99",
          },
        },
        mappings: [
          {
            id: "map_1",
            connectedStorageId: "st_115",
            storageLabel: "主力 115",
            openlistPath: "/115/电影",
            localSubpath: "电影",
            mediaKind: "movie",
            copySubtitles: true,
            uploadScrapedToCloud: false,
            enabled: true,
          },
        ],
      }),
    );
    globalThis.fetch = fetchMock;

    const overview = await loadStrmOverview();
    expect(overview.strmRoot).toBe("/app/strm");
    expect(overview.sentinelHealthy).toBe(true);
    expect(overview.counts.pendingConflicts).toBe(3);
    expect(overview.counts.pendingDeletes).toBe(1);
    expect(overview.runningJob?.currentItem).toBe("流浪地球2 (2023).strm");
    expect(overview.settings.hasOpenlistToken).toBe(true);
    expect(overview.settings.openlistTokenMask).toBe("al-****89ab");
    expect(overview.settings.scraper.artwork).toEqual({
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
    expect(overview.settings.scraper.ratingPriority.slice(0, 2)).toEqual(["imdb", "douban"]);
    expect(overview.mappings).toHaveLength(1);
  });

  it("rejects malformed overview payloads with StrmPayloadError", async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce(jsonResponse({ ok: false }));
    await expect(loadStrmOverview()).rejects.toBeInstanceOf(StrmPayloadError);
  });

  it("omits empty secret fields when saving settings so existing keys are preserved", async () => {
    const cleaned = prepareStrmSettingsUpdatePayload({
      openlistBaseUrl: "  http://10.0.0.5:5244  ",
      openlistToken: "   ",
      openlistPassword: "",
      embyWebhookSecret: "  ",
      scraper: {
        enableOmdb: true,
        omdbApiKey: "",
        fanartApiKey: "  new-fanart-secret  ",
      },
    });

    expect(cleaned.openlistBaseUrl).toBe("http://10.0.0.5:5244");
    expect("openlistToken" in cleaned).toBe(false);
    expect("openlistPassword" in cleaned).toBe(false);
    expect("embyWebhookSecret" in cleaned).toBe(false);
    expect(cleaned.scraper).toEqual({
      enableOmdb: true,
      fanartApiKey: "new-fanart-secret",
    });

    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        ok: true,
        settings: {
          enabled: true,
          openlistBaseUrl: "http://10.0.0.5:5244",
          hasOpenlistToken: true,
          openlistTokenMask: "kept****",
          scraper: { hasFanartApiKey: true, fanartApiKeyMask: "new-****ret" },
        },
      }),
    );
    globalThis.fetch = fetchMock;

    const saved = await saveStrmSettings({
      openlistBaseUrl: " http://10.0.0.5:5244 ",
      openlistToken: "",
      scraper: { fanartApiKey: " new-fanart-secret " },
    });

    expect(saved.hasOpenlistToken).toBe(true);
    expect(saved.scraper.hasFanartApiKey).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/strm/settings",
      expect.objectContaining({ method: "PUT" }),
    );
    const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<
      string,
      unknown
    >;
    expect(sentBody).not.toHaveProperty("openlistToken");
  });

  it("tests OpenList connection and browses normalized directory paths", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true, message: "连接正常", rootCount: 4 }))
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          path: "/115网盘",
          items: [
            { name: "电影", path: "/115网盘/电影", isDir: true, size: 0 },
            { name: "测试.mkv", isDir: false, size: 2048 },
          ],
        }),
      );
    globalThis.fetch = fetchMock;

    const tested = await testOpenlistConnection({
      openlistBaseUrl: "http://127.0.0.1:5244",
      openlistAuthMode: "token",
      openlistToken: "   ",
    });
    expect(tested).toEqual({ ok: true, message: "连接正常", rootCount: 4 });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      openlistBaseUrl: "http://127.0.0.1:5244",
      openlistAuthMode: "token",
    });

    const browsed = await browseOpenlistDirectory("115网盘//", { refresh: true });
    expect(browsed.path).toBe("/115网盘");
    expect(browsed.items[1]).toEqual({
      name: "测试.mkv",
      path: "/115网盘/测试.mkv",
      isDir: false,
      size: 2048,
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      path: "/115网盘",
      refresh: true,
    });
  });

  it("creates, updates and deletes mappings while encoding IDs safely", async () => {
    const mapping = {
      id: "map/01",
      connectedStorageId: "st_1",
      storageLabel: "主力盘",
      remoteRootId: "",
      remoteRootPath: "/电影",
      openlistPath: "/115/电影",
      localSubpath: "电影",
      embyPathPrefix: "/media/strm/电影",
      mediaKind: "movie" as const,
      copySubtitles: true,
      uploadScrapedToCloud: false,
      enabled: true,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true, mapping }, 201))
      .mockResolvedValueOnce(jsonResponse({ ok: true, item: { ...mapping, enabled: false } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    globalThis.fetch = fetchMock;

    const created = await createStrmMapping({
      connectedStorageId: "st_1",
      openlistPath: "/115/电影",
      localSubpath: "电影",
      mediaKind: "movie",
      copySubtitles: true,
      uploadScrapedToCloud: false,
      enabled: true,
    });
    expect(created.id).toBe("map/01");

    const updated = await updateStrmMapping("map/01", {
      enabled: false,
      embyPathPrefix: "",
      remoteRootPath: "",
    });
    expect(updated.enabled).toBe(false);
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/strm/mappings/map%2F01");
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe("PATCH");
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      enabled: false,
      embyPathPrefix: "",
      remoteRootPath: "",
    });

    await deleteStrmMapping("map/01");
    expect(fetchMock.mock.calls[2]?.[0]).toBe("/api/strm/mappings/map%2F01");
    expect(fetchMock.mock.calls[2]?.[1]?.method).toBe("DELETE");
  });

  it("triggers run actions and resolves conflicts & delete events", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true, message: "任务已启动" }))
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          items: [
            {
              id: "cf/1",
              identityKey: "movie:550",
              mediaType: "movie",
              tmdbId: 550,
              title: "搏击俱乐部",
              year: 1999,
              existingSide: {
                connectedStorageId: "st_1",
                storageLabel: "115网盘",
                fileName: "Fight.Club.1080p.mkv",
                fileSizeBytes: 8_589_934_592,
                qualityTag: "1080P",
              },
              incomingSide: {
                connectedStorageId: "st_2",
                storageLabel: "夸克网盘",
                fileName: "Fight.Club.2160p.HDR.mkv",
                fileSizeBytes: 24_000_000_000,
                qualityTag: "4K HDR",
              },
              status: "pending",
              createdAt: "2026-12-20T12:00:00.000Z",
              updatedAt: "2026-12-20T12:00:00.000Z",
            },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true, message: "已换用新版本" }))
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          events: [
            {
              id: "del/1",
              entryId: "entry_1",
              source: "emby_webhook",
              localStrmPath: "/app/strm/电影/A.strm",
              connectedStorageId: "st_1",
              remoteFileId: "rf_1",
              remotePath: "/电影/A.mkv",
              openlistPath: "/115/电影/A.mkv",
              mediaTitle: "电影A",
              status: "pending_approval",
              detectedAt: "2026-12-20T12:05:00.000Z",
              updatedAt: "2026-12-20T12:05:00.000Z",
            },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true, message: "已恢复本地 STRM" }));
    globalThis.fetch = fetchMock;

    const runRes = await runStrmAction("full_sync_and_scrape", { mappingId: "map_1" });
    expect(runRes.ok).toBe(true);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      action: "full_sync_and_scrape",
      mappingId: "map_1",
    });

    const conflicts = await loadStrmConflicts("pending");
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.incomingSide.qualityTag).toBe("4K HDR");

    await resolveStrmConflict("cf/1", {
      resolution: "keep_incoming",
      deleteDiscardedCloud: true,
    });
    expect(fetchMock.mock.calls[2]?.[0]).toBe("/api/strm/conflicts/cf%2F1/resolve");
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({
      resolution: "keep_incoming",
      deleteDiscardedCloud: true,
    });

    const events = await loadStrmDeleteEvents("pending");
    expect(events).toHaveLength(1);
    expect(events[0]?.source).toBe("emby_webhook");

    await actOnStrmDeleteEvent("del/1", "reject_restore_local");
    expect(fetchMock.mock.calls[4]?.[0]).toBe("/api/strm/delete-events/del%2F1/action");
    expect(JSON.parse(String(fetchMock.mock.calls[4]?.[1]?.body))).toEqual({
      action: "reject_restore_local",
    });
  });

  it("preserves HTTP status and server message via ApiRequestError", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: "挂载暗哨校验未通过，禁止删除云端文件。" }, 423));
    await expect(actOnStrmDeleteEvent("del_1", "approve_delete_cloud")).rejects.toMatchObject({
      name: ApiRequestError.name,
      status: 423,
      message: "挂载暗哨校验未通过，禁止删除云端文件。",
    });
  });

  it("throws StrmPayloadError when HTTP 200 payload contains ok: false", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ ok: false, message: "配置校验未通过" }, 200))
      .mockResolvedValueOnce(jsonResponse({ ok: false, error: "当前已有任务运行中" }, 200))
      .mockResolvedValueOnce(jsonResponse({ ok: false, message: "冲突已被处理" }, 200))
      .mockResolvedValueOnce(jsonResponse({ ok: false, error: "暗哨校验失败" }, 200));

    await expect(saveStrmSettings({ enabled: true })).rejects.toMatchObject({
      name: StrmPayloadError.name,
      message: "配置校验未通过",
    });
    await expect(runStrmAction("reconcile")).rejects.toMatchObject({
      name: StrmPayloadError.name,
      message: "当前已有任务运行中",
    });
    await expect(resolveStrmConflict("cf_1", { resolution: "ignore" })).rejects.toMatchObject({
      name: StrmPayloadError.name,
      message: "冲突已被处理",
    });
    await expect(actOnStrmDeleteEvent("del_1", "approve_delete_cloud")).rejects.toMatchObject({
      name: StrmPayloadError.name,
      message: "暗哨校验失败",
    });
  });

  it("builds SSE stream URLs and merges logs with deduplication, clear watermark and cap", () => {
    expect(buildStrmLogStreamUrl()).toBe("/api/strm/logs/stream");
    expect(buildStrmLogStreamUrl(0)).toBe("/api/strm/logs/stream");
    expect(buildStrmLogStreamUrl(42)).toBe("/api/strm/logs/stream?sinceSeq=42");

    const makeLog = (seq: number): StrmLogEntry => ({
      seq,
      timestamp: "2026-12-20T12:00:00.000Z",
      stage: "scrape",
      level: "info",
      message: `日志 ${seq}`,
    });

    const merged = mergeStrmLogs(
      [makeLog(3), makeLog(4)],
      [makeLog(1), makeLog(2), makeLog(4), makeLog(5), makeLog(6)],
      2,
      3,
    );
    expect(merged.map((entry) => entry.seq)).toEqual([4, 5, 6]);
  });

  it("normalizes paths, validates local subpaths, formats bytes and preserves rating order", () => {
    expect(normalizeOpenlistPath("  \\115网盘//电影/  ")).toBe("/115网盘/电影");
    expect(joinOpenlistPath("/", "电影")).toBe("/电影");
    expect(joinOpenlistPath("/115", "电影/2026")).toBe("/115/电影/2026");

    expect(validateLocalSubpath("电影/华语")).toBeNull();
    expect(validateLocalSubpath("")).not.toBeNull();
    expect(validateLocalSubpath("../escape")).not.toBeNull();

    expect(formatStrmBytes(null)).toBe("未知大小");
    expect(formatStrmBytes(512)).toBe("512 B");
    expect(formatStrmBytes(2 * 1024 * 1024 * 1024)).toBe("2.00 GB");

    expect(normalizeRatingPriority(["bangumi", "douban"])).toEqual([
      "bangumi",
      "douban",
      "imdb",
      "themoviedb",
      "rottentomatoes",
      "metacritic",
    ]);
  });

  it("parses strmRootSource in overview and invokes auto-align mappings endpoint", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          strmRoot: "/mnt/strm",
          strmRootSource: "setting",
          envDefaultStrmRoot: "/app/strm",
          sentinelHealthy: true,
          sentinelMessage: "正常",
          counts: {},
          settings: {},
          mappings: [],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          connectedStorageId: "st_gy",
          storageLabel: "光鸭",
          openlistMountRoot: "/光鸭",
          applied: false,
          createdCount: 0,
          updatedCount: 0,
          candidates: [
            {
              remoteRootId: "cid_m",
              remoteRootPath: "Mediary Scout/Movies",
              mediaKind: "movie",
              openlistPath: "/光鸭/Mediary Scout/Movies",
              localSubpath: "Movies",
              embyPathPrefix: "",
              matchStrategy: "exact_path",
              verifiedReachable: true,
              matchedSampleFolders: ["沙丘2 (2024)"],
              sampleRelativePath: "沙丘2 (2024)/沙丘2.mkv",
              sampleStrmUrl: "https://openlist.example.com/d/%E5%85%89%E9%B8%AD/Mediary%20Scout/Movies/%E6%B2%99%E4%B8%982.mkv",
              existingMappingId: null,
              appliedAction: "none",
              note: "精确命中",
            },
          ],
        }),
      );
    globalThis.fetch = fetchMock;

    const overview = await loadStrmOverview();
    expect(overview.strmRoot).toBe("/mnt/strm");
    expect(overview.strmRootSource).toBe("setting");
    expect(overview.envDefaultStrmRoot).toBe("/app/strm");

    const cleaned = prepareStrmSettingsUpdatePayload({ strmRootDir: "  /mnt/strm  " });
    expect(cleaned.strmRootDir).toBe("/mnt/strm");

    const aligned = await autoAlignStrmMappings({
      connectedStorageId: "st_gy",
      openlistMountRoot: "光鸭/",
      apply: false,
    });
    expect(aligned.candidates).toHaveLength(1);
    expect(aligned.candidates[0]?.verifiedReachable).toBe(true);
    expect(aligned.candidates[0]?.matchStrategy).toBe("exact_path");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/strm/mappings/auto-align");
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      connectedStorageId: "st_gy",
      openlistMountRoot: "/光鸭",
      apply: false,
    });
  });
});
