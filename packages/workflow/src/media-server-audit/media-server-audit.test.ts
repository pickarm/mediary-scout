import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluateMediaServerAudit,
  extractQualityFromMediaItem,
  extractTmdbIdFromProviderIds,
  listEmbyOrJellyfinLibraries,
  normalizeMediaServerAuditConfig,
  scanEmbyOrJellyfinInventory,
} from "./index.js";
import type { MediaServerFetch } from "../media-server-refresh.js";

function jsonResp(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

describe("media-server-audit", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("extracts tmdb id case-insensitively", () => {
    expect(extractTmdbIdFromProviderIds({ tmdb: "1396" })).toBe(1396);
    expect(extractTmdbIdFromProviderIds({ Tmdb: 278 })).toBe(278);
    expect(extractTmdbIdFromProviderIds({ imdb: "tt0903747" })).toBeNull();
  });

  it("detects resolution, PT group and embedded ASS/SSA subtitle protection", () => {
    const protectedItem = extractQualityFromMediaItem({
      Name: "绝命毒师 S01E01",
      Path: "/media/tv/Breaking.Bad.S01E01.1080p.BluRay.x264-CHD.mkv",
      MediaSources: [
        {
          Size: 4_500_000_000,
          Path: "/media/tv/Breaking.Bad.S01E01.1080p.BluRay.x264-CHD.mkv",
          MediaStreams: [
            { Type: "Video", Width: 1920, Height: 1080, Codec: "h264", VideoRange: "SDR" },
            { Type: "Subtitle", Codec: "ass", DisplayTitle: "简英特效" },
          ],
        },
      ],
    });
    expect(protectedItem.resolutionRank).toBe(3);
    expect(protectedItem.resolutionLabel).toBe("1080p");
    expect(protectedItem.sizeBytes).toBe(4_500_000_000);
    expect(protectedItem.protected).toBe(true);
    expect(protectedItem.isPt).toBe(true);
    expect(protectedItem.hasSpecialSubtitle).toBe(true);
  });

  it("blocks network requests in rehearsal mode and never calls /Shows/Missing", async () => {
    vi.stubEnv("MEDIA_TRACK_REHEARSAL", "1");
    const fetchSpy = vi.fn<MediaServerFetch>();
    await expect(
      listEmbyOrJellyfinLibraries({
        kind: "emby",
        baseUrl: "http://127.0.0.1:8096",
        apiKey: "secret-key",
        fetchImpl: fetchSpy,
      }),
    ).rejects.toThrow(/MEDIA_TRACK_REHEARSAL=1/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("scans real Series/Episode/Movie inventory and filters Virtual or IsMissing episodes", async () => {
    const calledUrls: string[] = [];
    const mockFetch: MediaServerFetch = async (url) => {
      calledUrls.push(url);
      if (url.includes("/Library/VirtualFolders")) {
        return jsonResp([
          { ItemId: "lib_tv", Name: "剧集库", CollectionType: "tvshows", Locations: ["/tv"] },
          { ItemId: "lib_music", Name: "音乐库", CollectionType: "music", Locations: ["/music"] },
        ]);
      }
      if (url.includes("IncludeItemTypes=Series")) {
        return jsonResp({
          TotalRecordCount: 1,
          Items: [
            { Id: "s1", Name: "示例剧", ProductionYear: 2024, ProviderIds: { Tmdb: "9001" } },
          ],
        });
      }
      if (url.includes("IncludeItemTypes=Episode")) {
        return jsonResp({
          TotalRecordCount: 3,
          Items: [
            {
              Id: "e1",
              ParentIndexNumber: 1,
              IndexNumber: 1,
              LocationType: "FileSystem",
              IsMissing: false,
              Path: "/tv/Demo.S01E01.1080p.WEB-DL.mkv",
              MediaSources: [{ Size: 2_000_000_000, MediaStreams: [{ Type: "Video", Width: 1920, Height: 1080 }] }],
            },
            {
              Id: "e2",
              ParentIndexNumber: 1,
              IndexNumber: 2,
              LocationType: "Virtual",
              IsMissing: false,
            },
            {
              Id: "e3",
              ParentIndexNumber: 1,
              IndexNumber: 3,
              LocationType: "FileSystem",
              IsMissing: true,
            },
          ],
        });
      }
      if (url.includes("IncludeItemTypes=Movie")) {
        return jsonResp({
          TotalRecordCount: 1,
          Items: [
            {
              Id: "m1",
              Name: "老电影",
              ProductionYear: 2018,
              ProviderIds: { tmdb: "8001" },
              Path: "/movies/OldMovie.1080p.mkv",
              MediaSources: [{ Size: 3_000_000_000, MediaStreams: [{ Type: "Video", Width: 1920, Height: 1080 }] }],
            },
          ],
        });
      }
      return jsonResp({}, 404);
    };

    const libs = await listEmbyOrJellyfinLibraries({
      kind: "emby",
      baseUrl: "http://127.0.0.1:8096",
      apiKey: "tok",
      fetchImpl: mockFetch,
    });
    expect(libs).toHaveLength(1);
    expect(libs[0]?.libraryId).toBe("lib_tv");

    const inv = await scanEmbyOrJellyfinInventory({
      kind: "emby",
      baseUrl: "http://127.0.0.1:8096",
      apiKey: "tok",
      libraryIds: ["lib_tv"],
      pageDelayMs: 0,
      fetchImpl: mockFetch,
    });
    expect(calledUrls.some((u) => /shows\/missing/i.test(u))).toBe(false);
    expect(inv.seriesCount).toBe(1);
    expect(inv.episodeCount).toBe(1);
    expect(inv.series[0]?.episodes[0]?.episodeNumber).toBe(1);
    expect(inv.movieCount).toBe(1);
  });

  it("applies airDateBufferDays, full-season guard, dedupe signature and protected upgrade lock", async () => {
    const now = new Date("2026-12-26T00:00:00Z");
    const config = normalizeMediaServerAuditConfig({
      airDateBufferDays: 2,
      includeFullSeasonMissing: false,
      upgradeEnabled: true,
      upgradeTargetMinRank: 4,
      upgradeDeleteOldOnSuccess: true,
      maxEnqueuePerRun: 5,
    });

    const result = await evaluateMediaServerAudit({
      config,
      now,
      inventories: [
        {
          serverKind: "emby",
          scannedAt: now.toISOString(),
          seriesCount: 1,
          episodeCount: 1,
          movieCount: 2,
          series: [
            {
              serverKind: "emby",
              itemId: "s1",
              title: "测试剧",
              year: 2026,
              tmdbId: 9001,
              path: "/tv/test",
              episodes: [
                {
                  itemId: "e1",
                  seasonNumber: 1,
                  episodeNumber: 1,
                  path: "/tv/test/S01E01.1080p.mkv",
                  quality: {
                    resolutionLabel: "1080p",
                    resolutionRank: 3,
                    width: 1920,
                    height: 1080,
                    codec: "h264",
                    videoRange: "SDR",
                    sizeBytes: 2_000_000_000,
                    protected: false,
                    isPt: false,
                    hasSpecialSubtitle: false,
                    protectionReasons: [],
                  },
                },
              ],
            },
          ],
          movies: [
            {
              serverKind: "emby",
              itemId: "m1",
              title: "普通1080p电影",
              year: 2020,
              tmdbId: 101,
              path: "/movies/a.1080p.mkv",
              quality: {
                resolutionLabel: "1080p",
                resolutionRank: 3,
                width: 1920,
                height: 1080,
                codec: "h264",
                videoRange: "SDR",
                sizeBytes: 3_000_000_000,
                protected: false,
                isPt: false,
                hasSpecialSubtitle: false,
                protectionReasons: [],
              },
            },
            {
              serverKind: "emby",
              itemId: "m2",
              title: "PT官组保护电影",
              year: 2021,
              tmdbId: 102,
              path: "/movies/b.1080p-CHD.mkv",
              quality: {
                resolutionLabel: "1080p",
                resolutionRank: 3,
                width: 1920,
                height: 1080,
                codec: "h264",
                videoRange: "SDR",
                sizeBytes: 8_000_000_000,
                protected: true,
                isPt: true,
                hasSpecialSubtitle: false,
                protectionReasons: ["PT来源（CHD）"],
              },
            },
          ],
        },
      ],
      fetchTvSeasons: async () => [
        {
          seasonNumber: 1,
          episodes: [
            { episodeNumber: 1, airDate: "2026-12-10" },
            { episodeNumber: 2, airDate: "2026-12-20" }, // 超过缓冲期，应检出缺失
            { episodeNumber: 3, airDate: "2026-12-25" }, // 在 2 天缓冲期内，不应报缺
          ],
        },
        {
          seasonNumber: 2,
          episodes: [
            { episodeNumber: 1, airDate: "2026-12-01" }, // 整季缺失，默认不自动入队
          ],
        },
      ],
    });

    expect(result.missingFindings).toHaveLength(2);
    const s1 = result.missingFindings.find((f) => f.seasonNumber === 1)!;
    const s2 = result.missingFindings.find((f) => f.seasonNumber === 2)!;
    expect(s1.missingEpisodes).toEqual([2]);
    expect(s1.isFullSeasonMissing).toBe(false);
    expect(s1.eligibleForAutoEnqueue).toBe(true);
    expect(s2.isFullSeasonMissing).toBe(true);
    expect(s2.eligibleForAutoEnqueue).toBe(false);

    const unprotectedMovie = result.upgradeFindings.find((f) => f.tmdbId === 101)!;
    const protectedMovie = result.upgradeFindings.find((f) => f.tmdbId === 102)!;
    expect(unprotectedMovie.allowAutoDeleteOld).toBe(true);
    expect(protectedMovie.protected).toBe(true);
    expect(protectedMovie.allowAutoDeleteOld).toBe(false);
  });

  it("maps filename fallback resolutions to audit ranks and protects non-ass special subtitle titles and multi-version sources", () => {
    const fallback1080 = extractQualityFromMediaItem({
      Name: "Demo.1080p.WEB-DL.mkv",
      Path: "/tv/Demo.1080p.WEB-DL.mkv",
      MediaSources: [{ Size: 1_500_000_000 }],
    });
    expect(fallback1080.resolutionRank).toBe(3);
    expect(fallback1080.resolutionLabel).toBe("1080p");

    const fallback480 = extractQualityFromMediaItem({
      Name: "Old.480p.DVDRip.mkv",
      Path: "/tv/Old.480p.DVDRip.mkv",
      MediaSources: [{ Size: 500_000_000 }],
    });
    expect(fallback480.resolutionRank).toBe(1);
    expect(fallback480.resolutionLabel).toBe("480p");

    const specialTitleSub = extractQualityFromMediaItem({
      Name: "Anime.1080p.mkv",
      Path: "/tv/Anime.1080p.mkv",
      MediaSources: [
        {
          Size: 2_000_000_000,
          MediaStreams: [
            { Type: "Video", Width: 1920, Height: 1080 },
            { Type: "Subtitle", Codec: "srt", DisplayTitle: "中文特效字幕" },
          ],
        },
      ],
    });
    expect(specialTitleSub.protected).toBe(true);
    expect(specialTitleSub.hasSpecialSubtitle).toBe(true);

    const multiVersion = extractQualityFromMediaItem({
      Name: "Movie",
      MediaSources: [
        {
          Path: "/movies/Movie.1080p.mkv",
          Size: 3_000_000_000,
          MediaStreams: [{ Type: "Video", Width: 1920, Height: 1080 }],
        },
        {
          Path: "/movies/Movie.2160p.BluRay-CHD.mkv",
          Size: 25_000_000_000,
          MediaStreams: [{ Type: "Video", Width: 3840, Height: 2160 }],
        },
      ],
    });
    expect(multiVersion.resolutionRank).toBe(4);
    expect(multiVersion.resolutionLabel).toBe("2160p");
    expect(multiVersion.sizeBytes).toBe(25_000_000_000);
    expect(multiVersion.protected).toBe(true);
    expect(multiVersion.isPt).toBe(true);
  });
});
