import { describe, expect, it, vi } from "vitest";
import type { MediaTitle } from "../src/domain.js";
import { createAiIdentitySuggester, createTmdbIdentificationAdapter, identifyScanFile, inspectFilenameForReuse, type IdentificationTmdbPort, type IdentityCandidate, type IdentificationTitleDetails, type ScanFileFactInput } from "../src/library/identification.js";
import { IdentificationService } from "../src/library/identification-service.js";
import type { Pool } from "pg";

const film: IdentityCandidate = { tmdbId: 27205, mediaType: "movie", title: "盗梦空间", originalTitle: "Inception", year: 2010, reason: "TMDB" };
const series: IdentityCandidate = { tmdbId: 42009, mediaType: "tv", title: "黑镜", originalTitle: "Black Mirror", year: 2011, reason: "TMDB" };
function facts(name: string, parent = "电影"): ScanFileFactInput {
  return { fileId: "provider-file-1", parentDirectoryId: "dir-1", name, isDirectory: false, sizeBytes: 1024, path: "/" + parent + "/" + name, modifiedAt: null };
}
function detail(candidate: IdentityCandidate, extra: Partial<IdentificationTitleDetails> = {}): IdentificationTitleDetails {
  return { id: candidate.tmdbId, mediaType: candidate.mediaType, title: candidate.title, originalTitle: candidate.originalTitle, year: candidate.year,
    overview: "简介", posterPath: null, backdropPath: null, originCountries: ["CN"], genreIds: [], seasons: candidate.mediaType === "tv" ? [{ seasonNumber: 1, episodeCount: 3 }, { seasonNumber: 0, episodeCount: 1 }] : [], ...extra };
}
function provider(options: { candidates?: IdentityCandidate[]; details?: IdentificationTitleDetails; seasons?: Array<{ episodeNumber: number; airDate: string | null; title: string }>; getTitle?: (id: number) => IdentificationTitleDetails; getSeason?: () => Promise<Array<{ episodeNumber: number; airDate: string | null; title: string }>> } = {}): IdentificationTmdbPort {
  return {
    search: vi.fn(async () => options.candidates ?? [film]),
    getTitle: vi.fn(async (id: number) => options.getTitle?.(id) ?? options.details ?? detail(id === series.tmdbId ? series : film)),
    getSeason: vi.fn(async () => options.getSeason ? options.getSeason() : options.seasons ?? []),
  };
}

describe("library identification", () => {
  it("resolves Chinese movie names and produces the movie S01E01 anchor", async () => {
    const tmdb = provider();
    const result = await identifyScanFile({ file: facts("盗梦空间 (2010) [1080p WEB-DL x265].mkv"), mediaKind: "movie" }, { tmdb });
    expect(result.status).toBe("confirmed");
    expect(result.title).toMatchObject({ id: "tmdb_movie_27205", type: "movie" });
    expect(result.season?.id).toBe("tmdb_movie_27205_movie");
    expect(result.episodes.map((ep) => ep.episodeCode)).toEqual(["S01E01"]);
    expect(result.existingMediaFiles).toMatchObject([{ fileId: "provider-file-1", episodeCode: "S01E01" }]);
    expect(result.autoAcquire).toBe(false);
  });

  it("resolves English titles and strips technical tags", async () => {
    const tmdb = provider();
    const result = await identifyScanFile({ file: facts("Inception.2010.2160p.BluRay.REMUX.HEVC.mkv"), mediaKind: "movie" }, { tmdb });
    expect(result.status).toBe("confirmed");
    expect(tmdb.search).toHaveBeenCalledWith("Inception", "movie");
  });

  it("uses reliable parent title/year context to interpret a numbered episode file", async () => {
    const tmdb = provider({ candidates: [series], seasons: [{ episodeNumber: 2, airDate: "2011-02-11", title: "Fifteen Million Merits" }] });
    const result = await identifyScanFile({ file: facts("02.mkv", "黑镜 (2011) Season 1"), parentDirectoryName: "黑镜 (2011) Season 1", mediaKind: "tv" }, { tmdb });
    expect(result.status).toBe("confirmed");
    expect(result.existingMediaFiles.map((file) => file.episodeCode)).toEqual(["S01E02"]);
  });

  it("does not infer season one for a numbered file without season evidence", async () => {
    const tmdb = provider({ candidates: [series] });
    const result = await identifyScanFile({ file: facts("02.mkv", "黑镜 (2011)"), parentDirectoryName: "黑镜 (2011)", mediaKind: "tv" }, { tmdb });
    expect(result.status).toBe("pending");
    expect(result.reason).toMatch(/季集号/);
  });

  it("recognizes Chinese season/episode syntax and dual episodes", async () => {
    const tmdb = provider({ candidates: [series], seasons: [{ episodeNumber: 1, airDate: "2011-12-04", title: "国歌" }, { episodeNumber: 2, airDate: "2011-12-11", title: "一千万的价值" }] });
    const result = await identifyScanFile({ file: facts("黑镜 第1季 第1-2集.mkv"), mediaKind: "tv" }, { tmdb });
    expect(result.status).toBe("confirmed");
    expect(result.existingMediaFiles.map((file) => file.episodeCode)).toEqual(["S01E01", "S01E02"]);
    expect(new Set(result.existingMediaFiles.map((file) => file.fileId))).toEqual(new Set(["provider-file-1"]));
  });

  it("recognizes English SxxExx, specials, and season zero", async () => {
    const tmdb = provider({ candidates: [series] });
    const special = await identifyScanFile({ file: facts("Black Mirror S00E01 Special.mkv"), mediaKind: "tv" }, { tmdb });
    expect(special.status).toBe("confirmed");
    expect(special.season?.seasonNumber).toBe(0);
    expect(special.existingMediaFiles[0]?.episodeCode).toBe("S00E01");
  });

  it("recognizes the compact SxxE01E02 dual episode form", async () => {
    const tmdb = provider({ candidates: [series] });
    const result = await identifyScanFile({ file: facts("Black Mirror S01E01E02.mkv"), mediaKind: "tv" }, { tmdb });
    expect(result.status).toBe("confirmed");
    expect(result.existingMediaFiles.map((file) => file.episodeCode)).toEqual(["S01E01", "S01E02"]);
  });

  it("uses the nearest season ancestor and outer work title for nested season files", async () => {
    const tmdb = provider({ candidates: [series] });
    const result = await identifyScanFile({
      file: facts("S01E01.mkv", "Season 01"), parentDirectoryName: "Season 01",
      ancestorDirectoryNames: ["Season 01", "Black Mirror (2011)"], mediaKind: "tv",
    }, { tmdb });
    expect(result.status).toBe("confirmed");
    expect(tmdb.search).toHaveBeenCalledWith("Black Mirror", "tv");
    expect(result.season?.seasonNumber).toBe(1);
    expect(result.existingMediaFiles.map((file) => file.episodeCode)).toEqual(["S01E01"]);

    const mixed = await identifyScanFile({
      file: facts("01.mkv", "Season 01"), parentDirectoryName: "Season 01",
      ancestorDirectoryNames: ["Season 01", "Black Mirror (2011)"], mediaKind: "mixed",
    }, { tmdb: provider({ candidates: [series] }) });
    expect(mixed.status).toBe("confirmed");
    expect(mixed.existingMediaFiles.map((file) => file.episodeCode)).toEqual(["S01E01"]);

    const noSeason = await identifyScanFile({ file: facts("01.mkv"), mediaKind: "mixed" }, { tmdb: provider({ candidates: [series] }) });
    expect(noSeason.status).toBe("pending");
  });

  it("does not treat a numbered file inside a season directory as a movie", async () => {
    const directories = ["Season 01", "盗梦空间 (2010)"] as const;
    const movie = await identifyScanFile({
      file: facts("01.mkv", "Season 01"), parentDirectoryName: "Season 01",
      ancestorDirectoryNames: directories, mediaKind: "movie",
    }, { tmdb: provider() });
    expect(movie.status).toBe("pending");
    expect(movie.title).toBeUndefined();
    expect(movie.season).toBeUndefined();
    expect(movie.existingMediaFiles).toEqual([]);

    const tvCandidate: IdentityCandidate = { ...series, title: film.title, originalTitle: film.originalTitle, year: film.year };
    const mixed = await identifyScanFile({
      file: facts("01.mkv", "Season 01"), parentDirectoryName: "Season 01",
      ancestorDirectoryNames: directories, mediaKind: "mixed",
    }, { tmdb: provider({ candidates: [tvCandidate], details: { ...detail(tvCandidate), mediaType: "tv", seasons: [{ seasonNumber: 1, episodeCount: 12 }] } }) });
    expect(mixed.status).toBe("confirmed");
    expect(mixed.title?.type).toBe("tv");
    expect(mixed.existingMediaFiles.map((file) => file.episodeCode)).toEqual(["S01E01"]);
  });

  it("does not mistake an unrelated outer directory for a work title", async () => {
    const tmdb = provider({ candidates: [series] });
    const result = await identifyScanFile({
      file: facts("S01E01.mkv", "Season 01"), parentDirectoryName: "Season 01",
      ancestorDirectoryNames: ["Season 01", "电视剧"], mediaKind: "tv",
    }, { tmdb });
    expect(result.status).toBe("pending");
    expect(tmdb.search).not.toHaveBeenCalled();
  });

  it("rejects marker and year conflicts found in any ancestor directory", async () => {
    const marker = await identifyScanFile({
      file: facts("Black Mirror S01E01.mkv", "Season 01"), parentDirectoryName: "Season 01",
      ancestorDirectoryNames: ["Season 01", "Black Mirror (2011)", "Black Mirror (2011) {tmdb-1}"], mediaKind: "tv",
    }, { tmdb: provider({ candidates: [series] }) });
    expect(marker.status).toBe("pending");
    expect(marker.reason).toMatch(/标记/);

    const year = await identifyScanFile({
      file: facts("Black Mirror S01E01.mkv", "Season 01"), parentDirectoryName: "Season 01",
      ancestorDirectoryNames: ["Season 01", "Black Mirror (2011)", "Collection (2012)"], mediaKind: "tv",
    }, { tmdb: provider({ candidates: [series] }) });
    expect(year.status).toBe("pending");
    expect(year.reason).toMatch(/年份冲突/);
  });

  it("never expands a TMDB season range from the filename episode number", async () => {
    for (const name of ["Black Mirror S01E13.mkv", "Black Mirror S01E999.mkv", "Black Mirror S01E12-13.mkv"]) {
      const result = await identifyScanFile({ file: facts(name), mediaKind: "tv" }, { tmdb: provider({ candidates: [series], details: { ...detail(series), seasons: [{ seasonNumber: 1, episodeCount: 12 }] } }) });
      expect(result.status, name).toBe("pending");
      expect(result.title, name).toBeUndefined();
      expect(result.season, name).toBeUndefined();
      expect(result.existingMediaFiles, name).toEqual([]);
    }
    const valid = await identifyScanFile({ file: facts("Black Mirror S01E12.mkv"), mediaKind: "tv" }, { tmdb: provider({ candidates: [series], details: { ...detail(series), seasons: [{ seasonNumber: 1, episodeCount: 12 }] } }) });
    expect(valid.status).toBe("confirmed");
    const dual = await identifyScanFile({ file: facts("Black Mirror S01E01-02.mkv"), mediaKind: "tv" }, { tmdb: provider({ candidates: [series], details: { ...detail(series), seasons: [{ seasonNumber: 1, episodeCount: 12 }] } }) });
    expect(dual.status).toBe("confirmed");
  });

  it("uses verified episode details when counts are absent, and keeps unknown ranges pending", async () => {
    const noCount: IdentityCandidate = { ...series, tmdbId: 42010 };
    const metadata = [{ episodeNumber: 1, airDate: null, title: "One" }, { episodeNumber: 2, airDate: null, title: "Two" }];
    const verified = await identifyScanFile({ file: facts("Black Mirror S01E02.mkv"), mediaKind: "tv" }, {
      tmdb: provider({ candidates: [noCount], details: { ...detail(noCount), seasons: [{ seasonNumber: 1, episodeCount: 0 }] }, seasons: metadata }),
    });
    expect(verified.status).toBe("confirmed");
    expect(verified.season?.totalEpisodes).toBe(2);

    const unknown = await identifyScanFile({ file: facts("Black Mirror S01E01.mkv"), mediaKind: "tv" }, {
      tmdb: provider({ candidates: [noCount], details: { ...detail(noCount), seasons: [{ seasonNumber: 1, episodeCount: 0 }] }, getSeason: async () => { throw new Error("unavailable"); } }),
    });
    expect(unknown.status).toBe("pending");
    expect(unknown.reason).toMatch(/可验证的季集范围/);
    expect(unknown.title).toBeUndefined();
  });

  it("confirms S00 only within a verified special range", async () => {
    const allowed = await identifyScanFile({ file: facts("Black Mirror S00E01.mkv"), mediaKind: "tv" }, { tmdb: provider({ candidates: [series] }) });
    expect(allowed.status).toBe("confirmed");
    expect(allowed.season?.seasonNumber).toBe(0);
    const outOfRange = await identifyScanFile({ file: facts("Black Mirror S00E02.mkv"), mediaKind: "tv" }, { tmdb: provider({ candidates: [series] }) });
    expect(outOfRange.status).toBe("pending");
    const unknown = await identifyScanFile({ file: facts("Black Mirror S00E01.mkv"), mediaKind: "tv" }, {
      tmdb: provider({ candidates: [series], details: { ...detail(series), seasons: [{ seasonNumber: 1, episodeCount: 3 }, { seasonNumber: 0, episodeCount: 0 }] }, getSeason: async () => { throw new Error("unavailable"); } }),
    });
    expect(unknown.status).toBe("pending");
  });

  it("keeps same-title remakes pending when the year is absent", async () => {
    const old: IdentityCandidate = { ...film, tmdbId: 1, year: 1998 };
    const remake: IdentityCandidate = { ...film, tmdbId: 2, year: 2024 };
    const result = await identifyScanFile({ file: facts("怪奇物语.mkv"), mediaKind: "movie" }, { tmdb: provider({ candidates: [old, remake] }) });
    expect(result.status).toBe("pending");
    expect(result.candidates).toHaveLength(2);
  });

  it("rejects a conflicting filename year and refuses a mismatched TMDB marker", async () => {
    const conflict = await identifyScanFile({ file: facts("盗梦空间 (2011).mkv"), mediaKind: "movie" }, { tmdb: provider() });
    expect(conflict.status).toBe("pending");
    const marker = await identifyScanFile({ file: facts("tmdb_movie_99 盗梦空间 (2010).mkv"), mediaKind: "movie" }, { tmdb: provider() });
    expect(marker.status).toBe("pending");
    expect(marker.reason).toMatch(/标记/);
  });

  it("rejects conflicting file and parent directory TMDB markers", async () => {
    const result = await identifyScanFile({
      file: facts("tmdb_movie_27205 Inception (2010).mkv", "tmdb_movie_1 Inception (2010)"),
      parentDirectoryName: "tmdb_movie_1 Inception (2010)", mediaKind: "movie",
    }, { tmdb: provider() });
    expect(result.status).toBe("pending");
    expect(result.reason).toMatch(/标记冲突/);
  });

  it("does not treat the numeric value in a generic TMDB marker as the release year", async () => {
    const result = await identifyScanFile({
      file: facts("Inception (2010).mkv", "Inception (2010) {tmdb-2020}"),
      parentDirectoryName: "Inception (2010) {tmdb-2020}", mediaKind: "movie",
    }, { tmdb: provider() });
    expect(result.status).toBe("pending");
    expect(result.evidence).toContainEqual({ kind: "year", value: "2010", source: "filename" });
  });

  it("uses a generic TMDB folder marker with real TV metadata and preserves the tv namespace for anime", async () => {
    const tv = provider({ candidates: [series] });
    const tvResult = await identifyScanFile({
      file: facts("Black Mirror S01E01.mkv", "Black Mirror (2011) {tmdb-42009}"),
      parentDirectoryName: "Black Mirror (2011) {tmdb-42009}", mediaKind: "tv",
    }, { tmdb: tv });
    expect(tvResult.status).toBe("confirmed");
    expect(tvResult.title?.id).toBe("tmdb_tv_42009");

    const anime: IdentificationTmdbPort = {
      search: async () => [series],
      getTitle: async () => ({ ...detail(series), mediaType: "anime", genreIds: [16] }),
      getSeason: async () => [],
    };
    const animeResult = await identifyScanFile({
      file: facts("Black Mirror S01E01.mkv", "Black Mirror (2011) {tmdb-42009}"),
      parentDirectoryName: "Black Mirror (2011) {tmdb-42009}", mediaKind: "tv",
    }, { tmdb: anime });
    expect(animeResult.status).toBe("confirmed");
    expect(animeResult.title).toMatchObject({ id: "tmdb_tv_42009", type: "anime" });
  });

  it("allows a matching generic and explicit marker but rejects different IDs or explicit namespaces", async () => {
    const matching = await identifyScanFile({
      file: facts("tmdb_tv_42009 Black Mirror S01E01.mkv", "Black Mirror (2011) {tmdb-42009}"),
      parentDirectoryName: "Black Mirror (2011) {tmdb-42009}", mediaKind: "tv",
    }, { tmdb: provider({ candidates: [series] }) });
    expect(matching.status).toBe("confirmed");

    const differentIds = await identifyScanFile({
      file: facts("tmdb_tv_42009 Black Mirror S01E01.mkv", "Black Mirror (2011) {tmdb-1}"),
      parentDirectoryName: "Black Mirror (2011) {tmdb-1}", mediaKind: "tv",
    }, { tmdb: provider({ candidates: [series] }) });
    expect(differentIds.status).toBe("pending");
    expect(differentIds.reason).toMatch(/标记冲突/);

    const namespaces = await identifyScanFile({
      file: facts("tmdb_movie_42009 Black Mirror S01E01.mkv", "tmdb_tv_42009 Black Mirror (2011)"),
      parentDirectoryName: "tmdb_tv_42009 Black Mirror (2011)", mediaKind: "mixed",
    }, { tmdb: provider({ candidates: [series] }) });
    expect(namespaces.status).toBe("pending");
    expect(namespaces.reason).toMatch(/标记冲突/);
  });

  it("keeps a pure-number file pending without context but uses a reliable movie folder", async () => {
    const noContext = await identifyScanFile({ file: facts("123.mkv"), mediaKind: "movie" }, { tmdb: provider() });
    expect(noContext.status).toBe("pending");
    const contextual = await identifyScanFile({ file: facts("123.mkv", "盗梦空间 (2010)"), parentDirectoryName: "盗梦空间 (2010)", mediaKind: "movie" }, { tmdb: provider() });
    expect(contextual.status).toBe("confirmed");
  });

  it("ignores subtitles, unsupported extensions, samples, and trailers", async () => {
    const tmdb = provider();
    for (const name of ["电影.srt", "notes.txt", "电影-sample.mkv", "电影-预告片.mp4"]) {
      const result = await identifyScanFile({ file: facts(name), mediaKind: "movie" }, { tmdb });
      expect(result.status).toBe("ignored");
    }
    expect(tmdb.search).not.toHaveBeenCalled();
  });

  it("keeps files pending when TMDB metadata is unavailable", async () => {
    const tmdb = provider();
    tmdb.search = vi.fn(async () => { throw new Error("offline"); });
    const result = await identifyScanFile({ file: facts("盗梦空间 (2010).mkv"), mediaKind: "movie" }, { tmdb });
    expect(result.status).toBe("pending");
    expect(result.existingMediaFiles).toEqual([]);
  });

  it("keeps identity pending when TMDB details have no usable year", async () => {
    const tmdb = provider({ details: { ...detail(film), year: 0 } });
    const result = await identifyScanFile({ file: facts("盗梦空间.mkv"), mediaKind: "movie" }, { tmdb });
    expect(result.status).toBe("pending");
    expect(result.reason).toMatch(/验证/);
  });

  it("does not accept hallucinated AI IDs or titles without matching real TMDB evidence", async () => {
    const tmdb = provider({ candidates: [film] });
    const result = await identifyScanFile({ file: facts("mystery-file.mkv"), mediaKind: "movie" }, {
      tmdb,
      suggester: async () => ({ title: "Made Up Film", tmdbId: 999999, year: 2099 }),
    });
    expect(result.status).toBe("pending");
    expect(tmdb.search).toHaveBeenCalledTimes(2);
    expect(result.title).toBeUndefined();
  });

  describe("abbreviated file titles under a full-title folder (企业号 / 星际迷航：进取号)", () => {
    const enterprise: IdentityCandidate = { tmdbId: 314, mediaType: "tv", title: "星际迷航：进取号", originalTitle: "Star Trek: Enterprise", year: 2001, reason: "TMDB" };
    const enterpriseDetail = () => detail(enterprise, { seasons: [{ seasonNumber: 3, episodeCount: 24 }] });
    const ancestors = (folder: string) => ["Season 03", folder, "TV", "Mediary Scout"];
    const file = () => ({ ...facts("企业号.S03E024.mp4", "Mediary Scout/TV/folder/Season 03") });

    it("looks up an explicit {tmdb-314} marker by ID even when the filename alias is not a TMDB title", async () => {
      const tmdb = provider({ candidates: [], getTitle: (id) => { if (id !== 314) throw new Error("unknown"); return enterpriseDetail(); } });
      const result = await identifyScanFile({ file: file(), parentDirectoryName: "Season 03", ancestorDirectoryNames: ancestors("星际迷航：进取号 (2001) {tmdb-314}"), mediaKind: "tv" }, { tmdb });
      expect(result.status).toBe("confirmed");
      expect(result.title?.tmdbId).toBe(314);
      expect(result.existingMediaFiles.map((entry) => entry.episodeCode)).toEqual(["S03E24"]);
    });

    it("prefers the folder title plus year instead of requiring the abbreviated filename to match too", async () => {
      const tmdb = provider({ candidates: [enterprise], getTitle: () => enterpriseDetail() });
      const result = await identifyScanFile({ file: file(), parentDirectoryName: "Season 03", ancestorDirectoryNames: ancestors("星际迷航：进取号 (2001)"), mediaKind: "tv" }, { tmdb });
      expect(result.status).toBe("confirmed");
      expect(result.title?.tmdbId).toBe(314);
    });

    it("auto-confirms an AI suggestion only after real TMDB details and year agree, and records ai_confirmed", async () => {
      const tmdb = provider({ candidates: [], getTitle: (id) => { if (id !== 314) throw new Error("unknown"); return enterpriseDetail(); } });
      (tmdb.search as ReturnType<typeof vi.fn>).mockImplementation(async (query: string) => (query === "Star Trek: Enterprise" ? [enterprise] : []));
      const suggester = vi.fn(async () => ({ title: "Star Trek: Enterprise", tmdbId: 314, year: 2001, mediaType: "tv" as const, confidence: "high" as const }));
      const result = await identifyScanFile({ file: facts("mystery.S03E24.mp4", "Season 03"), parentDirectoryName: "Season 03", ancestorDirectoryNames: ["Season 03", "未知名字 (2001)"], mediaKind: "tv" }, { tmdb, suggester });
      expect(suggester).toHaveBeenCalledWith(expect.objectContaining({ path: expect.stringContaining("mystery.S03E24.mp4"), ancestorDirectoryNames: expect.arrayContaining(["未知名字 (2001)"]) }));
      expect(result.status).toBe("confirmed");
      expect(result.evidence.some((entry) => entry.kind === "ai_confirmed")).toBe(true);
    });

    it("keeps an AI recommendation as the first manual candidate when its year contradicts the evidence", async () => {
      const tmdb = provider({ candidates: [], getTitle: (id) => { if (id !== 314) throw new Error("unknown"); return enterpriseDetail(); } });
      const result = await identifyScanFile({ file: facts("mystery.S03E24.mp4", "Season 03"), parentDirectoryName: "Season 03", ancestorDirectoryNames: ["Season 03", "未知名字 (2001)"], mediaKind: "tv" }, {
        tmdb, suggester: async () => ({ title: "Star Trek: Enterprise", tmdbId: 314, year: 1999, mediaType: "tv" as const }),
      });
      expect(result.status).toBe("pending");
      expect(result.candidates[0]?.tmdbId).toBe(314);
    });
  });

  it("detects existing-title and marker ID conflicts", async () => {
    const existing: MediaTitle = { id: "tmdb_movie_8", tmdbId: 8, type: "movie", title: "别的片", originalTitle: "Else", year: 2010, aliases: [] };
    const result = await identifyScanFile({ file: facts("tmdb_movie_9 盗梦空间 (2010).mkv"), mediaKind: "movie", existingTmdbId: 8, existingMediaTitle: existing }, { tmdb: provider() });
    expect(result.status).toBe("pending");
    expect(result.reason).toMatch(/不一致/);
  });

  it("does not interchange anime and tv for the same TMDB ID", async () => {
    const tmdb: IdentificationTmdbPort = {
      search: async () => [series],
      getTitle: async () => ({ ...detail(series), mediaType: "anime", genreIds: [16] }),
      getSeason: async () => [],
    };
    const existing: MediaTitle = { id: "tmdb_tv_42009", tmdbId: series.tmdbId, type: "tv", title: series.title, originalTitle: series.originalTitle, year: series.year, aliases: [] };
    const result = await identifyScanFile({ file: facts("Black Mirror S01E01.mkv"), mediaKind: "tv", existingMediaTitle: existing }, { tmdb });
    expect(result.status).toBe("pending");
    expect(result.reason).toMatch(/媒体类型/);
  });

  it("does not download or inspect video bytes and defaults directory exclusivity off", async () => {
    const tmdb = provider();
    const result = await identifyScanFile({ file: facts("盗梦空间 (2010).mkv"), mediaKind: "movie" }, { tmdb });
    expect(result.directoryExclusive).toBe(false);
    expect(tmdb.getTitle).toHaveBeenCalledTimes(1);
    expect(tmdb.getSeason).not.toHaveBeenCalled();
  });

  it("recognizes [tmdbid=xxx] markers from default organized folders", async () => {
    const tmdb = provider();
    const result = await identifyScanFile({
      file: facts("盗梦空间 (2010) - 2160p.REMUX.DV.HEVC.TrueHD.Atmos-CHD.mkv", "盗梦空间 (2010) [tmdbid=27205]"),
      parentDirectoryName: "盗梦空间 (2010) [tmdbid=27205]",
      mediaKind: "movie",
    }, { tmdb });
    expect(result.status).toBe("confirmed");
    expect(result.evidence.some((entry) => entry.kind === "tmdb_marker" && entry.value === "generic:27205")).toBe(true);
    expect(tmdb.search).toHaveBeenCalledWith("盗梦空间", "movie");
  });

  it("validates local reuse eligibility cleanly without network lookups", () => {
    expect(inspectFilenameForReuse({
      file: facts("unknown.mkv"),
      mediaKind: "mixed",
      candidate: { mediaType: "movie", tmdbId: 27205, seasonNumber: 1, episodeCodes: ["S01E01"] },
    })).toEqual({ action: "reuse" });

    expect(inspectFilenameForReuse({
      file: facts("盗梦空间 (2010) [tmdbid=27205].mkv"),
      mediaKind: "movie",
      candidate: { mediaType: "movie", tmdbId: 27205, seasonNumber: 1, episodeCodes: ["S01E01"] },
    })).toEqual({ action: "reuse" });

    expect(inspectFilenameForReuse({
      file: facts("Show (2020) S01E01.mkv"),
      mediaKind: "tv",
      candidate: { mediaType: "tv", tmdbId: 42009, seasonNumber: 1, episodeCodes: ["S01E02"] },
    })).toMatchObject({ action: "conflict" });

    expect(inspectFilenameForReuse({
      file: facts("Show {tmdb-99999}.mkv"),
      mediaKind: "mixed",
      candidate: { mediaType: "movie", tmdbId: 27205, seasonNumber: 1, episodeCodes: ["S01E01"] },
    })).toMatchObject({ action: "conflict" });

    expect(inspectFilenameForReuse({
      file: facts("unknown.mkv"),
      mediaKind: "movie",
      candidate: { mediaType: "tv", tmdbId: 42009, seasonNumber: 1, episodeCodes: ["S01E01"] },
    })).toMatchObject({ action: "conflict" });

    expect(inspectFilenameForReuse({
      file: facts("movie.zh-Hans.forced.ass"),
      mediaKind: "mixed",
      candidate: { mediaType: "movie", tmdbId: 27205, seasonNumber: 1, episodeCodes: ["S01E01"] },
    })).toMatchObject({ action: "ignore" });
  });

  it("recognizes .rmvb episodes with ancestor TMDB marker as confirmed", async () => {
    const ds9: IdentityCandidate = {
      tmdbId: 580,
      mediaType: "tv",
      title: "星际迷航：深空九号",
      originalTitle: "Star Trek: Deep Space Nine",
      year: 1993,
      reason: "TMDB",
    };
    const tmdb = provider({
      candidates: [ds9],
      details: detail(ds9, {
        seasons: [{ seasonNumber: 3, episodeCount: 26 }],
      }),
      seasons: [{ episodeNumber: 12, airDate: "1995-01-09", title: "Past Tense, Part II" }],
    });
    const result = await identifyScanFile({
      file: {
        fileId: "rmvb-file-1",
        parentDirectoryId: "dir-season-03",
        name: "S03E12.rmvb",
        isDirectory: false,
        sizeBytes: 203_300_000,
        path: "Mediary Scout/TV/星际迷航：深空九号 (1993) {tmdb-580}/Season 03/S03E12.rmvb",
        modifiedAt: null,
      },
      parentDirectoryName: "Season 03",
      ancestorDirectoryNames: ["Season 03", "星际迷航：深空九号 (1993) {tmdb-580}", "TV"],
      mediaKind: "tv",
    }, { tmdb });
    expect(result.status).toBe("confirmed");
    expect(result.title?.tmdbId).toBe(580);
    expect(result.episodes.map((ep) => ep.episodeCode)).toContain("S03E12");
    expect(result.existingMediaFiles).toMatchObject([{ fileId: "rmvb-file-1", episodeCode: "S03E12" }]);
  });

  describe("episode groups, extended episodes, AI continuous context, and false-positive fixes", () => {
    it("confirms Star Trek Voyager extended tail DVD episodes with evidence and tolerates missing search hits under trusted marker", async () => {
      const voyager: IdentityCandidate = {
        tmdbId: 1855,
        mediaType: "tv",
        title: "星际迷航：重返地球",
        originalTitle: "Star Trek: Voyager",
        year: 1995,
        reason: "TMDB",
      };
      const tmdb: IdentificationTmdbPort = {
        search: vi.fn(async () => {
          throw new Error("search unavailable");
        }),
        getTitle: vi.fn(async (id: number) => {
          if (id !== 1855) throw new Error("not found");
          return detail(voyager, {
            seasons: [
              { seasonNumber: 1, episodeCount: 15 },
              { seasonNumber: 5, episodeCount: 25 },
              { seasonNumber: 7, episodeCount: 24 },
            ],
          });
        }),
        getSeason: vi.fn(async (_id: number, seasonNo: number) => {
          const count = seasonNo === 7 ? 24 : seasonNo === 5 ? 25 : 15;
          return Array.from({ length: count }, (_, idx) => ({
            episodeNumber: idx + 1,
            airDate: "2001-05-23",
            title: `Episode ${idx + 1}`,
          }));
        }),
        getTvEpisodeGroups: vi.fn(async () => []),
        getTvEpisodeGroupDetail: vi.fn(async () => null),
      };

      const s07 = await identifyScanFile({
        file: facts("Star.Trek.Voyager.S07E25E26.DVDRip.x264-MARS.mkv", "Season 07"),
        parentDirectoryName: "Season 07",
        ancestorDirectoryNames: ["Season 07", "星际迷航：重返地球 (1995) {tmdb-1855}", "TV"],
        mediaKind: "tv",
      }, { tmdb });
      expect(s07.status, s07.reason).toBe("confirmed");
      expect(s07.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S07E25", "S07E26"]);
      // tracked_seasons.totalEpisodes 保持 TMDB 真实值 24，不为超出集虚高拉升。
      expect(s07.season?.totalEpisodes).toBe(24);
      expect(s07.episodes.filter((ep) => ep.episodeCode === "S07E25" || ep.episodeCode === "S07E26")).toMatchObject([
        { episodeCode: "S07E25", obtained: true, airStatus: "aired", metadataStatus: "storage_only" },
        { episodeCode: "S07E26", obtained: true, airStatus: "aired", metadataStatus: "storage_only" },
      ]);
      expect(s07.evidence.some((e) => e.kind === "extended_episode_range" && e.value.includes("TMDB 收录至第 24 集"))).toBe(true);

      const s05 = await identifyScanFile({
        file: facts("Star.Trek.Voyager.S05E26.DVDRip.x264-MARS.mkv", "Season 05"),
        parentDirectoryName: "Season 05",
        ancestorDirectoryNames: ["Season 05", "星际迷航：重返地球 (1995) {tmdb-1855}", "TV"],
        mediaKind: "tv",
      }, { tmdb });
      expect(s05.status, s05.reason).toBe("confirmed");
      expect(s05.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S05E26"]);

      const s01 = await identifyScanFile({
        file: facts("Star.Trek.Voyager.S01E16.DVDRip.x264-MARS.mkv", "Season 01"),
        parentDirectoryName: "Season 01",
        ancestorDirectoryNames: ["Season 01", "星际迷航：重返地球 (1995) {tmdb-1855}", "TV"],
        mediaKind: "tv",
      }, { tmdb });
      expect(s01.status, s01.reason).toBe("confirmed");
      expect(s01.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S01E16"]);
    });

    it("maps higher season numbers via TMDB episode groups (Tokyo Revengers S04E08 & Apothecary S03E07)", async () => {
      const tokyo: IdentityCandidate = {
        tmdbId: 109123,
        mediaType: "anime",
        title: "东京复仇者",
        originalTitle: "東京リベンジャーズ",
        year: 2021,
        reason: "TMDB",
      };
      const tmdbTokyo: IdentificationTmdbPort = {
        search: vi.fn(async () => [tokyo]),
        getTitle: vi.fn(async () => detail(tokyo, { genreIds: [16], originCountries: ["JP"], seasons: [{ seasonNumber: 1, episodeCount: 24 }, { seasonNumber: 2, episodeCount: 26 }] })),
        getSeason: vi.fn(async (_id, s) => Array.from({ length: s === 1 ? 24 : 26 }, (_, idx) => ({ episodeNumber: idx + 1, airDate: "2023-10-01", title: `Ep ${idx + 1}` }))),
        getTvEpisodeGroups: vi.fn(async () => [{ id: "g-split", name: "分季播出", type: 1, groupCount: 4 }]),
        getTvEpisodeGroupDetail: vi.fn(async () => ({
          id: "g-split",
          name: "分季播出",
          type: 1,
          groups: [
            { name: "Season 1", order: 1, episodes: Array.from({ length: 12 }, (_, i) => ({ order: i, seasonNumber: 1, episodeNumber: i + 1 })) },
            { name: "Season 2", order: 2, episodes: Array.from({ length: 12 }, (_, i) => ({ order: i, seasonNumber: 1, episodeNumber: i + 13 })) },
            { name: "Season 3", order: 3, episodes: Array.from({ length: 13 }, (_, i) => ({ order: i, seasonNumber: 2, episodeNumber: i + 1 })) },
            { name: "Season 4", order: 4, episodes: Array.from({ length: 13 }, (_, i) => ({ order: i, seasonNumber: 2, episodeNumber: i + 14 })) },
          ],
        })),
      };
      const resTokyo = await identifyScanFile({
        file: facts("东京复仇者.S04E08.1080p.mkv", "东京复仇者 (2021) {tmdb-109123}"),
        parentDirectoryName: "东京复仇者 (2021) {tmdb-109123}",
        mediaKind: "tv",
      }, { tmdb: tmdbTokyo });
      expect(resTokyo.status, resTokyo.reason).toBe("confirmed");
      expect(resTokyo.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S02E21"]);
      expect(resTokyo.evidence.some((e) => e.kind === "episode_group_mapped")).toBe(true);

      const apothecary: IdentityCandidate = {
        tmdbId: 220542,
        mediaType: "anime",
        title: "药屋少女的呢喃",
        originalTitle: "薬屋のひとりごと",
        year: 2023,
        reason: "TMDB",
      };
      const tmdbApothecary: IdentificationTmdbPort = {
        search: vi.fn(async () => [apothecary]),
        getTitle: vi.fn(async () => detail(apothecary, { genreIds: [16], originCountries: ["JP"], seasons: [{ seasonNumber: 1, episodeCount: 24 }] })),
        getSeason: vi.fn(async () => []),
        getTvEpisodeGroups: vi.fn(async () => [{ id: "g-ap", name: "Cours", type: 6, groupCount: 3 }]),
        getTvEpisodeGroupDetail: vi.fn(async () => ({
          id: "g-ap",
          name: "Cours",
          type: 6,
          groups: [
            { name: "Season 1", order: 1, episodes: Array.from({ length: 12 }, (_, i) => ({ order: i, name: `A${i + 1}`, airDate: "2023-11-01" })) },
            { name: "Season 2", order: 2, episodes: Array.from({ length: 12 }, (_, i) => ({ order: i, name: `B${i + 1}`, airDate: "2024-01-01" })) },
            { name: "Season 3", order: 3, episodes: Array.from({ length: 12 }, (_, i) => ({ order: i, name: `C${i + 1}`, airDate: "2025-02-01" })) },
          ],
        })),
      };
      const resAp = await identifyScanFile({
        file: facts("药屋少女的呢喃.S03E07.1080p.mkv", "药屋少女的呢喃 (2023) {tmdb-220542}"),
        parentDirectoryName: "药屋少女的呢喃 (2023) {tmdb-220542}",
        mediaKind: "tv",
      }, { tmdb: tmdbApothecary });
      // 剧集组无 TMDB 默认季映射且 TMDB 未列出 S03，严禁强造假季，应安全降级待确认。
      expect(resAp.status, resAp.reason).toBe("pending");
      expect(resAp.season).toBeUndefined();
    });

    it("resolves unmapped seasons via episode title matching and AI context with siblings and season summaries", async () => {
      const show: IdentityCandidate = {
        tmdbId: 77777,
        mediaType: "anime",
        title: "测试长番",
        originalTitle: "Test Long Anime",
        year: 2022,
        reason: "TMDB",
      };
      const tmdb: IdentificationTmdbPort = {
        search: vi.fn(async () => [show]),
        getTitle: vi.fn(async () => detail(show, { genreIds: [16], originCountries: ["JP"], seasons: [{ seasonNumber: 1, episodeCount: 12 }, { seasonNumber: 2, episodeCount: 12 }] })),
        getSeason: vi.fn(async (_id, s) =>
          Array.from({ length: 12 }, (_, i) => ({
            episodeNumber: i + 1,
            airDate: "2023-01-01",
            title: s === 2 && i === 3 ? "月下密谈" : `Episode ${i + 1}`,
          })),
        ),
        getTvEpisodeGroups: vi.fn(async () => []),
        getTvEpisodeGroupDetail: vi.fn(async () => null),
      };

      const titleMatched = await identifyScanFile({
        file: facts("测试长番 S03E04 「月下密谈」.mkv", "测试长番 (2022) {tmdb-77777}"),
        parentDirectoryName: "测试长番 (2022) {tmdb-77777}",
        mediaKind: "tv",
      }, { tmdb });
      expect(titleMatched.status, titleMatched.reason).toBe("confirmed");
      expect(titleMatched.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S02E04"]);
      expect(titleMatched.evidence.some((e) => e.kind === "episode_title_matched")).toBe(true);

      const suggester = vi.fn(async () => ({
        title: "测试长番",
        tmdbId: 77777,
        year: 2022,
        seasonNumber: 2,
        episodeNumbers: [8],
        confidence: "high" as const,
      }));
      const aiMatched = await identifyScanFile({
        file: facts("测试长番.S03E08.1080p.mkv", "测试长番 (2022) {tmdb-77777}"),
        parentDirectoryName: "测试长番 (2022) {tmdb-77777}",
        siblingVideoFilenames: ["测试长番.S03E07.1080p.mkv", "测试长番.S03E09.1080p.mkv"],
        mediaKind: "tv",
      }, { tmdb, suggester });
      expect(aiMatched.status, aiMatched.reason).toBe("confirmed");
      expect(aiMatched.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S02E08"]);
      expect(suggester).toHaveBeenCalledWith(expect.objectContaining({
        siblingVideoFilenames: ["测试长番.S03E07.1080p.mkv", "测试长番.S03E09.1080p.mkv"],
        candidateSeasonsSummary: expect.arrayContaining([expect.stringContaining("S01: 12集"), expect.stringContaining("S02: 12集")]),
      }));
    });

    it("supports leading-space episode titles in TV context without breaking movie titles, plus 3-digit underscore episodes", async () => {
      const xmen: IdentityCandidate = { tmdbId: 5001, mediaType: "tv", title: "X战警", originalTitle: "X-Men", year: 1992, reason: "TMDB" };
      const tmdbTv = provider({ candidates: [xmen], details: detail(xmen, { seasons: [{ seasonNumber: 1, episodeCount: 13 }, { seasonNumber: 2, episodeCount: 25 }] }) });
      const leading = await identifyScanFile({
        file: facts("01 The Nightmare Begins.mkv", "Season 01"),
        parentDirectoryName: "Season 01",
        ancestorDirectoryNames: ["Season 01", "X战警 (1992) {tmdb-5001}"],
        mediaKind: "tv",
      }, { tmdb: tmdbTv });
      expect(leading.status, leading.reason).toBe("confirmed");
      expect(leading.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S01E01"]);

      const threeDigit = await identifyScanFile({
        file: facts("XMen_S02E009_1080p.mkv", "X战警 (1992) {tmdb-5001}"),
        parentDirectoryName: "X战警 (1992) {tmdb-5001}",
        mediaKind: "tv",
      }, { tmdb: tmdbTv });
      expect(threeDigit.status, threeDigit.reason).toBe("confirmed");
      expect(threeDigit.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S02E09"]);

      const odyssey: IdentityCandidate = { tmdbId: 62, mediaType: "movie", title: "2001太空漫游", originalTitle: "2001 Space Odyssey", year: 1968, reason: "TMDB" };
      const movieRes = await identifyScanFile({
        file: facts("2001 Space Odyssey (1968).mkv"),
        mediaKind: "movie",
      }, { tmdb: provider({ candidates: [odyssey], details: detail(odyssey) }) });
      expect(movieRes.status, movieRes.reason).toBe("confirmed");
      expect(movieRes.title?.type).toBe("movie");

      const movie1917: IdentityCandidate = { tmdbId: 530915, mediaType: "movie", title: "1917", originalTitle: "1917", year: 2019, reason: "TMDB" };
      const movie1917Res = await identifyScanFile({
        file: facts("1917 (2019).mkv"),
        mediaKind: "movie",
      }, { tmdb: provider({ candidates: [movie1917], details: detail(movie1917) }) });
      expect(movie1917Res.status, movie1917Res.reason).toBe("confirmed");
      expect(movie1917Res.title?.type).toBe("movie");
    });

    it("tolerates ±1 year mismatch under explicit TMDB marker (Vampire Hunter D Bloodlust 2000 vs 2001)", async () => {
      const vhd: IdentityCandidate = { tmdbId: 15999, mediaType: "movie", title: "吸血鬼猎人D：血欲", originalTitle: "Vampire Hunter D: Bloodlust", year: 2000, reason: "TMDB" };
      const tmdb = provider({ candidates: [vhd], details: detail(vhd) });
      const ok = await identifyScanFile({
        file: facts("Vampire Hunter D Bloodlust (2001) 1080p.mkv", "吸血鬼猎人D：血欲 (2000) {tmdb-15999}"),
        parentDirectoryName: "吸血鬼猎人D：血欲 (2000) {tmdb-15999}",
        mediaKind: "movie",
      }, { tmdb });
      expect(ok.status, ok.reason).toBe("confirmed");
      expect(ok.evidence.some((e) => e.kind === "year_tolerance")).toBe(true);

      const twoYearsOff = await identifyScanFile({
        file: facts("Vampire Hunter D Bloodlust (2002) 1080p.mkv", "吸血鬼猎人D：血欲 (2000) {tmdb-15999}"),
        parentDirectoryName: "吸血鬼猎人D：血欲 (2000) {tmdb-15999}",
        mediaKind: "movie",
      }, { tmdb });
      expect(twoYearsOff.status).toBe("pending");
      expect(twoYearsOff.reason).toMatch(/年份冲突/);
    });

    it("exempts S00E01/OVA/SP tags under movie directory with explicit movie TMDB marker and ignores ancestor BDMV streams", async () => {
      const hotd: IdentityCandidate = { tmdbId: 88888, mediaType: "movie", title: "学园默示录：尸海漂浮", originalTitle: "Highschool of the Dead: Drifters of the Dead", year: 2011, reason: "TMDB" };
      const tmdb = provider({ candidates: [hotd], details: detail(hotd) });
      const s00Movie = await identifyScanFile({
        file: facts("Highschool.of.the.Dead.S00E01.OVA.1080p.mkv", "学园默示录：尸海漂浮 (2011) {tmdb-88888}"),
        parentDirectoryName: "学园默示录：尸海漂浮 (2011) {tmdb-88888}",
        ancestorDirectoryNames: ["学园默示录：尸海漂浮 (2011) {tmdb-88888}", "Movies"],
        mediaKind: "mixed",
      }, { tmdb });
      expect(s00Movie.status, s00Movie.reason).toBe("confirmed");
      expect(s00Movie.title?.type).toBe("movie");
      expect(s00Movie.evidence.some((e) => e.kind === "movie_special_exempt")).toBe(true);

      const bdmvAncestor = await identifyScanFile({
        file: { fileId: "m2ts-1", parentDirectoryId: "stream-1", name: "00001.m2ts", path: "00001.m2ts", sizeBytes: 1024, modifiedAt: null, isDirectory: false },
        parentDirectoryName: "STREAM",
        ancestorDirectoryNames: ["STREAM", "BDMV", "Movie (2011)"],
        mediaKind: "movie",
      }, { tmdb });
      expect(bdmvAncestor.status).toBe("ignored");
    });

    it("still rejects marker conflict when file title clearly names a completely different work", async () => {
      const other: IdentityCandidate = { tmdbId: 9999, mediaType: "movie", title: "星际穿越", originalTitle: "Interstellar", year: 2014, reason: "TMDB" };
      const tmdb: IdentificationTmdbPort = {
        search: vi.fn(async () => [other]),
        getTitle: vi.fn(async (id: number) => (id === 27205 ? detail(film) : detail(other))),
        getSeason: vi.fn(async () => []),
      };
      const conflict = await identifyScanFile({
        file: facts("星际穿越 (2010) {tmdb-27205}.mkv", "Movies"),
        parentDirectoryName: "Movies",
        mediaKind: "movie",
      }, { tmdb });
      expect(conflict.status).toBe("pending");
      expect(conflict.reason).toMatch(/标记/);
    });
  });

  describe("security & accuracy regression guards (#23)", () => {
    it("does not create ghost missing episodes when a skipped extended episode (E26 without E25) is imported", async () => {
      const voyager: IdentityCandidate = { tmdbId: 1855, mediaType: "tv", title: "星际迷航：重返地球", originalTitle: "Star Trek: Voyager", year: 1995, reason: "TMDB" };
      const tmdb: IdentificationTmdbPort = {
        search: vi.fn(async () => [voyager]),
        getTitle: vi.fn(async () => detail(voyager, { seasons: [{ seasonNumber: 7, episodeCount: 24 }] })),
        getSeason: vi.fn(async () => Array.from({ length: 24 }, (_, idx) => ({ episodeNumber: idx + 1, airDate: "2001-05-23", title: `Episode ${idx + 1}` }))),
        getTvEpisodeGroups: vi.fn(async () => []),
        getTvEpisodeGroupDetail: vi.fn(async () => null),
      };
      const result = await identifyScanFile({
        file: facts("Star.Trek.Voyager.S07E26.DVDRip.mkv", "Season 07"),
        parentDirectoryName: "Season 07",
        ancestorDirectoryNames: ["Season 07", "星际迷航：重返地球 (1995) {tmdb-1855}"],
        mediaKind: "tv",
      }, { tmdb });
      expect(result.status, result.reason).toBe("confirmed");
      expect(result.season?.totalEpisodes).toBe(24);
      expect(result.episodes.find((ep) => ep.episodeCode === "S07E25")).toBeUndefined();
      expect(result.episodes.find((ep) => ep.episodeCode === "S07E26")).toMatchObject({
        obtained: true,
        airStatus: "aired",
        metadataStatus: "storage_only",
      });
    });

    it("restricts type=2 absolute episode groups to S01, ignores specials subgroups, and rejects blind index or Part N guesses", async () => {
      const anime: IdentityCandidate = { tmdbId: 90100, mediaType: "anime", title: "绝对集测试", originalTitle: "Abs Test", year: 2022, reason: "TMDB" };
      const tmdbAbs: IdentificationTmdbPort = {
        search: vi.fn(async () => [anime]),
        getTitle: vi.fn(async () => detail(anime, { genreIds: [16], originCountries: ["JP"], seasons: [{ seasonNumber: 0, episodeCount: 2 }, { seasonNumber: 1, episodeCount: 12 }, { seasonNumber: 2, episodeCount: 12 }] })),
        getSeason: vi.fn(async () => Array.from({ length: 12 }, (_, idx) => ({ episodeNumber: idx + 1, airDate: "2022-01-01", title: `Ep ${idx + 1}` }))),
        getTvEpisodeGroups: vi.fn(async () => [{ id: "abs-1", name: "Absolute", type: 2, episodeCount: 24, groupCount: 2 }]),
        getTvEpisodeGroupDetail: vi.fn(async () => ({
          id: "abs-1",
          name: "Absolute",
          type: 2,
          groups: [
            { name: "Specials", order: 0, episodes: [{ order: 0, seasonNumber: 0, episodeNumber: 1 }] },
            { name: "Episodes", order: 1, episodes: Array.from({ length: 24 }, (_, idx) => ({ order: idx, seasonNumber: idx < 12 ? 1 : 2, episodeNumber: (idx % 12) + 1 })) },
          ],
        })),
      };
      // S03E01 绝不能错映为 S01E01
      const s03 = await identifyScanFile({ file: facts("绝对集测试 S03E01.mkv", "绝对集测试 (2022) {tmdb-90100}"), parentDirectoryName: "绝对集测试 (2022) {tmdb-90100}", mediaKind: "tv" }, { tmdb: tmdbAbs });
      expect(s03.status).toBe("pending");
      // S00E05 绝不能错映为正片 S01E05
      const s00 = await identifyScanFile({ file: facts("绝对集测试 S00E05.mkv", "绝对集测试 (2022) {tmdb-90100}"), parentDirectoryName: "绝对集测试 (2022) {tmdb-90100}", mediaKind: "tv" }, { tmdb: tmdbAbs });
      expect(s00.status).toBe("pending");
      // S01E13 正确过滤前置 Specials 后映到 S02E01
      const s01e13 = await identifyScanFile({ file: facts("绝对集测试 S01E13.mkv", "绝对集测试 (2022) {tmdb-90100}"), parentDirectoryName: "绝对集测试 (2022) {tmdb-90100}", mediaKind: "tv" }, { tmdb: tmdbAbs });
      expect(s01e13.status, s01e13.reason).toBe("confirmed");
      expect(s01e13.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S02E01"]);

      // Part 2 和无 Season 名分组绝不能盲猜为 Season 2；跨默认季双集保持 pending
      const tmdbGroup: IdentificationTmdbPort = {
        ...tmdbAbs,
        getTvEpisodeGroups: vi.fn(async () => [{ id: "g-part", name: "Split", type: 1, groupCount: 2 }]),
        getTvEpisodeGroupDetail: vi.fn(async () => ({
          id: "g-part",
          name: "Split",
          type: 1,
          groups: [
            { name: "Arc One", order: 1, episodes: [{ order: 0, seasonNumber: 1, episodeNumber: 1 }] },
            { name: "Part 2", order: 2, episodes: [{ order: 0, seasonNumber: 1, episodeNumber: 12 }] },
            { name: "Season 1", order: 3, episodes: [{ order: 0, seasonNumber: 1, episodeNumber: 12 }, { order: 1, seasonNumber: 2, episodeNumber: 1 }] },
          ],
        })),
      };
      const part2 = await identifyScanFile({ file: facts("绝对集测试 S02E01.mkv", "绝对集测试 (2022) {tmdb-90100}"), parentDirectoryName: "绝对集测试 (2022) {tmdb-90100}", mediaKind: "tv" }, { tmdb: tmdbGroup });
      expect(part2.status).toBe("confirmed"); // 正常 S02E01 命中默认季
      const s03Part = await identifyScanFile({ file: facts("绝对集测试 S03E01.mkv", "绝对集测试 (2022) {tmdb-90100}"), parentDirectoryName: "绝对集测试 (2022) {tmdb-90100}", mediaKind: "tv" }, { tmdb: tmdbGroup });
      expect(s03Part.status).toBe("pending");
      const crossDual = await identifyScanFile({ file: facts("绝对集测试 S01E12E13.mkv", "绝对集测试 (2022) {tmdb-90100}"), parentDirectoryName: "绝对集测试 (2022) {tmdb-90100}", mediaKind: "tv" }, { tmdb: tmdbGroup });
      expect(crossDual.status).toBe("pending");
      const groupCrossDual = await identifyScanFile({ file: facts("绝对集测试 S01E01E02.mkv", "绝对集测试 (2022) {tmdb-90100}"), parentDirectoryName: "绝对集测试 (2022) {tmdb-90100}", mediaKind: "tv" }, { tmdb: tmdbGroup });
      expect(groupCrossDual.status).toBe("confirmed"); // 正常回退默认季 S01E01E02
      const tmdbCrossGroupOnly: IdentificationTmdbPort = {
        ...tmdbGroup,
        getTitle: vi.fn(async () => detail(anime, { genreIds: [16], originCountries: ["JP"], seasons: [{ seasonNumber: 1, episodeCount: 1 }, { seasonNumber: 2, episodeCount: 1 }] })),
      };
      const crossDualPending = await identifyScanFile({ file: facts("绝对集测试 S01E01E02.mkv", "绝对集测试 (2022) {tmdb-90100}"), parentDirectoryName: "绝对集测试 (2022) {tmdb-90100}", mediaKind: "tv" }, { tmdb: tmdbCrossGroupOnly });
      expect(crossDualPending.status).toBe("pending");
    });

    it("maps S01E13-E24 continuously to S02 before tail extension and rejects bare BluRay/BDRip overflow", async () => {
      const twoSeason: IdentityCandidate = { tmdbId: 90200, mediaType: "anime", title: "双季连番", originalTitle: "Two Season", year: 2023, reason: "TMDB" };
      const tmdb: IdentificationTmdbPort = {
        search: vi.fn(async () => [twoSeason]),
        getTitle: vi.fn(async () => detail(twoSeason, { genreIds: [16], originCountries: ["JP"], seasons: [{ seasonNumber: 1, episodeCount: 12 }, { seasonNumber: 2, episodeCount: 12 }] })),
        getSeason: vi.fn(async () => Array.from({ length: 12 }, (_, idx) => ({ episodeNumber: idx + 1, airDate: "2023-01-01", title: `Ep ${idx + 1}` }))),
        getTvEpisodeGroups: vi.fn(async () => []),
        getTvEpisodeGroupDetail: vi.fn(async () => null),
      };
      for (let epNo = 13; epNo <= 24; epNo += 1) {
        const res = await identifyScanFile({
          file: facts(`双季连番.S01E${epNo}.BDRip.mkv`, "双季连番 (2023) {tmdb-90200}"),
          parentDirectoryName: "双季连番 (2023) {tmdb-90200}",
          mediaKind: "tv",
        }, { tmdb });
        expect(res.status, `S01E${epNo}: ${res.reason}`).toBe("confirmed");
        expect(res.existingMediaFiles.map((f) => f.episodeCode), `S01E${epNo}`).toEqual([`S02E${String(epNo - 12).padStart(2, "0")}`]);
      }

      // 单季无 DVD 标记的 BluRay 越界不应盲目扩展
      const oneSeason: IdentityCandidate = { ...twoSeason, tmdbId: 90201 };
      const tmdbOne: IdentificationTmdbPort = {
        ...tmdb,
        search: vi.fn(async () => [oneSeason]),
        getTitle: vi.fn(async () => detail(oneSeason, { seasons: [{ seasonNumber: 1, episodeCount: 12 }] })),
      };
      const blurayOverflow = await identifyScanFile({
        file: facts("双季连番.S01E13.BluRay.mkv", "双季连番 (2023)"),
        parentDirectoryName: "双季连番 (2023)",
        mediaKind: "tv",
      }, { tmdb: tmdbOne });
      expect(blurayOverflow.status).toBe("pending");
    });

    it("enforces confidence=high for AI auto-confirmation, blocks AI tail extension, and sanitizes prompt text", async () => {
      const enterprise: IdentityCandidate = { tmdbId: 314, mediaType: "tv", title: "星际迷航：进取号", originalTitle: "Star Trek: Enterprise", year: 2001, reason: "TMDB" };
      const tmdb: IdentificationTmdbPort = {
        search: vi.fn(async (q: string) => (q === "Star Trek: Enterprise" ? [enterprise] : [])),
        getTitle: vi.fn(async () => detail(enterprise, { seasons: [{ seasonNumber: 3, episodeCount: 24 }] })),
        getSeason: vi.fn(async () => Array.from({ length: 24 }, (_, idx) => ({ episodeNumber: idx + 1, airDate: "2004-01-01", title: `Ep ${idx + 1}` }))),
        getTvEpisodeGroups: vi.fn(async () => []),
        getTvEpisodeGroupDetail: vi.fn(async () => null),
      };
      const lowConfIdentity = await identifyScanFile({
        file: facts("mystery.S03E24.mp4", "Season 03"),
        parentDirectoryName: "Season 03",
        ancestorDirectoryNames: ["Season 03", "未知名字 (2001)"],
        mediaKind: "tv",
      }, {
        tmdb,
        suggester: async () => ({ title: "Star Trek: Enterprise", tmdbId: 314, year: 2001, mediaType: "tv", confidence: "low" }),
      });
      expect(lowConfIdentity.status).toBe("pending");
      expect(lowConfIdentity.candidates[0]?.tmdbId).toBe(314);

      const lowConfEp = await identifyScanFile({
        file: facts("enterprise_unknown.mkv", "星际迷航：进取号 (2001) {tmdb-314}"),
        parentDirectoryName: "星际迷航：进取号 (2001) {tmdb-314}",
        mediaKind: "tv",
      }, {
        tmdb,
        suggester: async () => ({ title: "Star Trek: Enterprise", tmdbId: 314, year: 2001, seasonNumber: 3, episodeNumbers: [5], confidence: "low" }),
      });
      expect(lowConfEp.status).toBe("pending");

      // AI 高置信度返回的超范围集号绝不能进入 allowExtendedTail()
      const aiTail = await identifyScanFile({
        file: facts("enterprise_unknown.DVDRip.mkv", "星际迷航：进取号 (2001) {tmdb-314}"),
        parentDirectoryName: "星际迷航：进取号 (2001) {tmdb-314}",
        mediaKind: "tv",
      }, {
        tmdb,
        suggester: async () => ({ title: "Star Trek: Enterprise", tmdbId: 314, year: 2001, seasonNumber: 3, episodeNumbers: [25], confidence: "high" }),
      });
      expect(aiTail.status).toBe("pending");

      let capturedPrompt = "";
      const model = {
        specificationVersion: "v2",
        provider: "mock",
        modelId: "mock",
        supportedUrls: {},
        doGenerate: async (opts: { prompt: Array<{ role: string; content: Array<{ type: string; text?: string }> }> }) => {
          capturedPrompt = JSON.stringify(opts.prompt);
          return {
            content: [{ type: "text", text: "{\"title\":\"Test\",\"confidence\":\"low\"}" }],
            finishReason: "stop",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
          };
        },
        doStream: async () => { throw new Error("unused"); },
      };
      const suggester = createAiIdentitySuggester(model as unknown as Parameters<typeof createAiIdentitySuggester>[0]);
      await suggester({
        filename: "bad\nname\u0000" + "x".repeat(600),
        directoryName: "dir\r\nline",
        siblingVideoFilenames: ["sib\n1.mkv"],
        mediaKind: "movie",
      });
      expect(capturedPrompt).not.toContain("bad\\nname");
      expect(capturedPrompt).not.toContain("x".repeat(520));
    });

    it("blocks stopword bypass, ancestor-folder exemption, and search failure under marker conflict check", async () => {
      const lotr: IdentityCandidate = { tmdbId: 120, mediaType: "movie", title: "指环王", originalTitle: "The Lord of the Rings", year: 2001, reason: "TMDB" };
      const matrix: IdentityCandidate = { tmdbId: 603, mediaType: "movie", title: "黑客帝国", originalTitle: "The Matrix", year: 1999, reason: "TMDB" };
      const tmdbStopword: IdentificationTmdbPort = {
        search: vi.fn(async () => [matrix]),
        getTitle: vi.fn(async (id: number) => (id === 120 ? detail(lotr) : detail(matrix))),
        getSeason: vi.fn(async () => []),
      };
      const matrixOnLotr = await identifyScanFile({
        file: facts("The Matrix (1999) {tmdb-120}.mkv", "Movies"),
        parentDirectoryName: "Movies",
        mediaKind: "movie",
      }, { tmdb: tmdbStopword });
      expect(matrixOnLotr.status).toBe("pending");

      // 父目录为盗梦空间，但文件明确写源代码（且 TMDB 有源代码候选）时不得豁免
      const sourceCode: IdentityCandidate = { tmdbId: 45612, mediaType: "movie", title: "源代码", originalTitle: "Source Code", year: 2011, reason: "TMDB" };
      const tmdbMisplaced: IdentificationTmdbPort = {
        search: vi.fn(async () => [sourceCode]),
        getTitle: vi.fn(async (id: number) => (id === 27205 ? detail(film) : detail(sourceCode))),
        getSeason: vi.fn(async () => []),
      };
      const misplaced = await identifyScanFile({
        file: facts("源代码 (2011).mkv", "盗梦空间 (2010) {tmdb-27205}"),
        parentDirectoryName: "盗梦空间 (2010) {tmdb-27205}",
        mediaKind: "movie",
      }, { tmdb: tmdbMisplaced });
      expect(misplaced.status).toBe("pending");

      // 搜索抛出异常且文件标题与标记无实质重合时保守降级待确认
      const tmdbSearchFail: IdentificationTmdbPort = {
        search: vi.fn(async () => { throw new Error("timeout"); }),
        getTitle: vi.fn(async () => detail(lotr)),
        getSeason: vi.fn(async () => []),
      };
      const failConflict = await identifyScanFile({
        file: facts("The Matrix (2001) {tmdb-120}.mkv", "Movies"),
        parentDirectoryName: "Movies",
        mediaKind: "movie",
      }, { tmdb: tmdbSearchFail });
      expect(failConflict.status).toBe("pending");
    });

    it("protects numeric-leading titles from leadingSpaceEps, enforces 200 cap on 0-prefixed numbers, and preserves movie reuse", async () => {
      const reasons: IdentityCandidate = { tmdbId: 66788, mediaType: "tv", title: "十三个原因", originalTitle: "13 Reasons Why", year: 2017, reason: "TMDB" };
      const tmdbReasons: IdentificationTmdbPort = {
        search: vi.fn(async () => [reasons]),
        getTitle: vi.fn(async () => detail(reasons, { seasons: [{ seasonNumber: 1, episodeCount: 13 }] })),
        getSeason: vi.fn(async () => Array.from({ length: 13 }, (_, idx) => ({ episodeNumber: idx + 1, airDate: "2017-03-31", title: `Tape ${idx + 1}` }))),
      };
      const res13 = await identifyScanFile({
        file: facts("13 Reasons Why Season 1.mkv", "Season 1"),
        parentDirectoryName: "Season 1",
        ancestorDirectoryNames: ["Season 1", "13 Reasons Why (2017) {tmdb-66788}"],
        mediaKind: "tv",
      }, { tmdb: tmdbReasons });
      expect(res13.status).toBe("pending");
      expect(res13.existingMediaFiles).toEqual([]);

      // 即使目录名是中文，TMDB originalTitle 命中数字片名也禁用 leadingSpaceEps，且回滚时清理伪 episode_code 证据
      const res13Cn = await identifyScanFile({
        file: facts("13 Reasons Why.mkv", "Season 1"),
        parentDirectoryName: "Season 1",
        ancestorDirectoryNames: ["Season 1", "十三个原因 (2017) {tmdb-66788}"],
        mediaKind: "tv",
      }, { tmdb: tmdbReasons });
      expect(res13Cn.status).toBe("pending");
      expect(res13Cn.evidence.filter((e) => e.kind === "episode_code" || e.kind === "special")).toEqual([]);

      // ^0\d 不能绕过 start > 200 上限
      const longShow: IdentityCandidate = { tmdbId: 66799, mediaType: "tv", title: "长番", originalTitle: "Long Show", year: 2010, reason: "TMDB" };
      const res0500 = await identifyScanFile({
        file: facts("0500 episode title.mkv", "Season 1"),
        parentDirectoryName: "Season 1",
        ancestorDirectoryNames: ["Season 1", "长番 (2010) {tmdb-66799}"],
        mediaKind: "tv",
      }, { tmdb: provider({ candidates: [longShow], details: detail(longShow, { seasons: [{ seasonNumber: 1, episodeCount: 600 }] }) }) });
      expect(res0500.status).toBe("pending");

      // 误带 S01 目录或数字开头片名不破坏既有电影复用
      expect(inspectFilenameForReuse({
        file: facts("007 Skyfall (2012).mkv", "Season 01"),
        parentDirectoryName: "Season 01",
        mediaKind: "mixed",
        candidate: { mediaType: "movie", tmdbId: 37724, seasonNumber: 1, episodeCodes: ["S01E01"] },
      })).toEqual({ action: "reuse" });
    });

    it("handles 4-digit episodes, invalid ranges, bracket years, parent BDMV, lazy siblings, and marker type/dedupe invariants", async () => {
      const onePiece: IdentityCandidate = { tmdbId: 37854, mediaType: "anime", title: "海贼王", originalTitle: "One Piece", year: 1999, reason: "TMDB" };
      const tmdbOp: IdentificationTmdbPort = {
        search: vi.fn(async () => [{ ...onePiece, year: 1998 }]), // 搜索返回旧年份，不得覆盖直查详情
        getTitle: vi.fn(async () => detail(onePiece, { mediaType: "anime", genreIds: [16], originCountries: ["JP"], seasons: [{ seasonNumber: 1, episodeCount: 1100 }] })),
        getSeason: vi.fn(async () => []),
      };
      const ep1050 = await identifyScanFile({
        file: facts("One.Piece.S01E1050.mkv", "海贼王 (1999) {tmdb-37854}"),
        parentDirectoryName: "海贼王 (1999) {tmdb-37854}",
        mediaKind: "tv",
      }, { tmdb: tmdbOp });
      expect(ep1050.status, ep1050.reason).toBe("confirmed");
      expect(ep1050.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S01E1050"]);

      // 超长范围、跨季范围、E00 均降级 pending，不丢中间集、不产 E00
      for (const badName of ["One.Piece.S01E01-E12.mkv", "One.Piece.S01E10-S02E01.mkv", "One.Piece.S01E00.mkv"]) {
        const res = await identifyScanFile({ file: facts(badName, "海贼王 (1999) {tmdb-37854}"), parentDirectoryName: "海贼王 (1999) {tmdb-37854}", mediaKind: "tv" }, { tmdb: tmdbOp });
        expect(res.status, badName).toBe("pending");
        expect(res.existingMediaFiles, badName).toEqual([]);
      }

      // 优先保留首个圆括号片年，不被后续方括号年份覆盖
      const blade: IdentityCandidate = { tmdbId: 78, mediaType: "movie", title: "银翼杀手", originalTitle: "Blade Runner", year: 1982, reason: "TMDB" };
      const bladeRes = await identifyScanFile({
        file: facts("Blade Runner (1982) [2017].mkv"),
        mediaKind: "movie",
      }, { tmdb: provider({ candidates: [blade], details: detail(blade) }) });
      expect(bladeRes.status, bladeRes.reason).toBe("confirmed");

      // 仅传 parentDirectoryName=BDMV 时也应忽略
      const bdmvParent = await identifyScanFile({
        file: { fileId: "m2ts-2", parentDirectoryId: "d-bdmv", name: "00001.m2ts", path: "00001.m2ts", sizeBytes: 1000, modifiedAt: null, isDirectory: false },
        parentDirectoryName: "BDMV",
        mediaKind: "movie",
      }, { tmdb: provider() });
      expect(bdmvParent.status).toBe("ignored");

      // 规则直命时不调用惰性兄弟回调
      const loadSiblings = vi.fn(async () => ["a.mkv"]);
      const directHit = await identifyScanFile({
        file: facts("盗梦空间 (2010).mkv"),
        mediaKind: "movie",
        loadSiblingVideoFilenames: loadSiblings,
      }, { tmdb: provider() });
      expect(directHit.status).toBe("confirmed");
      expect(loadSiblings).not.toHaveBeenCalled();

      // 超过 8 季截断时不判单集标题唯一；S00 不回退正片季
      const manySeasonShow: IdentityCandidate = { tmdbId: 90300, mediaType: "tv", title: "长寿剧", originalTitle: "Long TV", year: 2010, reason: "TMDB" };
      const tmdbMany: IdentificationTmdbPort = {
        search: vi.fn(async () => [manySeasonShow]),
        getTitle: vi.fn(async () => detail(manySeasonShow, { seasons: Array.from({ length: 10 }, (_, idx) => ({ seasonNumber: idx + 1, episodeCount: 2 })) })),
        getSeason: vi.fn(async (_id, s) => (s === 2 ? [{ episodeNumber: 1, airDate: "2011-01-01", title: "Unique Episode Title" }] : [])),
        getTvEpisodeGroups: vi.fn(async () => []),
        getTvEpisodeGroupDetail: vi.fn(async () => null),
      };
      const trunc = await identifyScanFile({
        file: facts("长寿剧 「Unique Episode Title」.mkv", "长寿剧 (2010) {tmdb-90300}"),
        parentDirectoryName: "长寿剧 (2010) {tmdb-90300}",
        mediaKind: "tv",
      }, { tmdb: tmdbMany });
      expect(trunc.status).toBe("pending");

      const s00Title = await identifyScanFile({
        file: facts("长寿剧 S00E09 「Unique Episode Title」.mkv", "长寿剧 (2010) {tmdb-90300}"),
        parentDirectoryName: "长寿剧 (2010) {tmdb-90300}",
        mediaKind: "tv",
      }, { tmdb: tmdbMany });
      expect(s00Title.status).toBe("pending");

      // mixed + specialFromKeywordOnly 通用标记同时试 tv 与 movie 择优（避免撞号 TV 拦截电影）
      const clashTv: IdentityCandidate = { tmdbId: 5555, mediaType: "tv", title: "无关电视", originalTitle: "Unrelated TV", year: 2008, reason: "TMDB" };
      const targetMovie: IdentityCandidate = { tmdbId: 5555, mediaType: "movie", title: "目标剧场版", originalTitle: "Target OVA Movie", year: 2020, reason: "TMDB" };
      const tmdbClash: IdentificationTmdbPort = {
        search: vi.fn(async () => [clashTv, targetMovie]),
        getTitle: vi.fn(async (id: number, type: "movie" | "tv") => (type === "movie" ? detail(targetMovie) : detail(clashTv, { seasons: [{ seasonNumber: 1, episodeCount: 12 }] }))),
        getSeason: vi.fn(async () => []),
      };
      const clashRes = await identifyScanFile({
        file: facts("目标剧场版 [OVA] (2020) {tmdb-5555}.mkv", "动漫电影"),
        parentDirectoryName: "动漫电影",
        mediaKind: "mixed",
      }, { tmdb: tmdbClash });
      expect(clashRes.status, clashRes.reason).toBe("confirmed");
      expect(clashRes.title?.type).toBe("movie");
    });

    it("enforces manual confirmFile episode limits, safe opt-in default, no ghost gaps, and Season 0 parity", async () => {
      let capturedEpisodes: Array<{ episodeCode: string; obtained: boolean; airStatus: string; metadataStatus: string }> = [];
      let capturedSeasonTotal = 0;
      const scope = { accountId: "acct-1", connectedStorageId: "st-1" };
      const fakePool = { query: vi.fn(async () => ({ rows: [] })) } as unknown as Pool;
      const fakeService = new IdentificationService({
        pool: fakePool,
        scanStore: { getTask: vi.fn(async () => ({ taskId: "t1", status: "completed" })) } as never,
        identificationStore: {
          listUnidentifiedFiles: vi.fn(async () => [{ fileId: "f1", parentDirectoryId: "d1", name: "ep.mkv", isDirectory: false, sizeBytes: 100 }]),
          listAncestors: vi.fn(async () => []),
          saveManualResultInTransaction: vi.fn(async () => undefined),
        } as never,
        libraryStore: {
          importExistingMediaWithTransactionHooks: vi.fn(async (payload: { season: { totalEpisodes: number }; episodes: typeof capturedEpisodes }) => {
            capturedSeasonTotal = payload.season.totalEpisodes;
            capturedEpisodes = payload.episodes;
          }),
        } as never,
        tmdb: {
          search: vi.fn(async () => []),
          getTitle: vi.fn(async () => detail(series, { seasons: [{ seasonNumber: 7, episodeCount: 24 }] })),
          getSeason: vi.fn(async (_id, s) => (s === 7 ? Array.from({ length: 24 }, (_, idx) => ({ episodeNumber: idx + 1, airDate: "2001-05-23", title: `Ep ${idx + 1}` })) : [{ episodeNumber: 1, airDate: "2001-06-01", title: "Special 1" }])),
        },
        now: () => "2026-01-01T00:00:00.000Z",
      });

      // 极大集号与年份误填一律拒绝（即使 allowExtendedEpisodes: true）
      await expect(fakeService.confirmFile({ scope, taskId: "t1", fileId: "f1", tmdbId: 42009, mediaType: "tv", seasonNumber: 7, episodeNumbers: [100_000_000], allowExtendedEpisodes: true })).rejects.toThrow(/2000/);
      await expect(fakeService.confirmFile({ scope, taskId: "t1", fileId: "f1", tmdbId: 42009, mediaType: "tv", seasonNumber: 7, episodeNumbers: [2024], allowExtendedEpisodes: true })).rejects.toThrow(/2000/);
      // 超出动态扩展上限（24 + max(12, ceil(12)) = 36）拒绝
      await expect(fakeService.confirmFile({ scope, taskId: "t1", fileId: "f1", tmdbId: 42009, mediaType: "tv", seasonNumber: 7, episodeNumbers: [37], allowExtendedEpisodes: true })).rejects.toThrow(/安全扩展上限/);
      // 缺省未传 allowExtendedEpisodes 不放行超范围集号
      await expect(fakeService.confirmFile({ scope, taskId: "t1", fileId: "f1", tmdbId: 42009, mediaType: "tv", seasonNumber: 7, episodeNumbers: [26] })).rejects.toThrow(/不在 TMDB 季集资料中/);

      // 显式放行跳号 E26：totalEpisodes 保持 24，不生成 E25 幽灵缺集
      await fakeService.confirmFile({ scope, taskId: "t1", fileId: "f1", tmdbId: 42009, mediaType: "tv", seasonNumber: 7, episodeNumbers: [26], allowExtendedEpisodes: true });
      expect(capturedSeasonTotal).toBe(24);
      expect(capturedEpisodes.find((e) => e.episodeCode === "S07E25")).toBeUndefined();
      expect(capturedEpisodes.find((e) => e.episodeCode === "S07E26")).toMatchObject({ obtained: true, airStatus: "aired", metadataStatus: "storage_only" });

      // Season 0 未列在 details.seasons 但 getSeason 有资料时允许手动确认
      await fakeService.confirmFile({ scope, taskId: "t1", fileId: "f1", tmdbId: 42009, mediaType: "tv", seasonNumber: 0, episodeNumbers: [1] });
      expect(capturedEpisodes.find((e) => e.episodeCode === "S00E01")).toBeDefined();
    });

    it("supports v2 episode suffixes, ignores resolution/spec after 第N季, and rejects plain Error containing 404 in isTmdbNotFound", async () => {
      const show: IdentityCandidate = { tmdbId: 90400, mediaType: "anime", title: "测试番剧", originalTitle: "Test Anime", year: 2024, reason: "TMDB" };
      const tmdbV2: IdentificationTmdbPort = {
        search: vi.fn(async () => [show]),
        getTitle: vi.fn(async () => detail(show, { genreIds: [16], originCountries: ["JP"], seasons: [{ seasonNumber: 1, episodeCount: 12 }, { seasonNumber: 2, episodeCount: 24 }] })),
        getSeason: vi.fn(async (_id, s) => Array.from({ length: s === 2 ? 24 : 12 }, (_, idx) => ({ episodeNumber: idx + 1, airDate: "2024-01-01", title: `Ep ${idx + 1}` }))),
      };

      const v2s1 = await identifyScanFile({
        file: facts("S01E01v2.mkv", "测试番剧 (2024) {tmdb-90400}"),
        parentDirectoryName: "测试番剧 (2024) {tmdb-90400}",
        mediaKind: "tv",
      }, { tmdb: tmdbV2 });
      expect(v2s1.status, v2s1.reason).toBe("confirmed");
      expect(v2s1.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S01E01"]);

      const v2s2 = await identifyScanFile({
        file: facts("S02E022v2.mkv", "测试番剧 (2024) {tmdb-90400}"),
        parentDirectoryName: "测试番剧 (2024) {tmdb-90400}",
        mediaKind: "tv",
      }, { tmdb: tmdbV2 });
      expect(v2s2.status, v2s2.reason).toBe("confirmed");
      expect(v2s2.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S02E22"]);

      const seasonResEp = await identifyScanFile({
        file: facts("第1季 1080p EP05.mkv", "测试番剧 (2024) {tmdb-90400}"),
        parentDirectoryName: "测试番剧 (2024) {tmdb-90400}",
        mediaKind: "tv",
      }, { tmdb: tmdbV2 });
      expect(seasonResEp.status, seasonResEp.reason).toBe("confirmed");
      expect(seasonResEp.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S01E05"]);

      const season2160p = await identifyScanFile({
        file: facts("第1季 2160p.mkv", "测试番剧 (2024) {tmdb-90400}"),
        parentDirectoryName: "测试番剧 (2024) {tmdb-90400}",
        mediaKind: "tv",
      }, { tmdb: tmdbV2 });
      expect(season2160p.status).toBe("pending");
      expect(season2160p.reason).toContain("缺少明确季集号");

      // 普通错误文案碰巧含 404 不得被误判为 TMDB 不存在并静默返回空列表
      const adapter = createTmdbIdentificationAdapter(
        { searchMedia: vi.fn(async () => []) } as never,
        {
          getTvEpisodeGroups: vi.fn(async () => { throw new Error("upstream retry after 404 ms"); }),
          getTvEpisodeGroupDetail: vi.fn(async () => { throw new Error("gateway trace 404"); }),
        } as never,
      );
      await expect(adapter.getTvEpisodeGroups!(90400)).rejects.toThrow("upstream retry after 404 ms");
      await expect(adapter.getTvEpisodeGroupDetail!("g-1")).rejects.toThrow("gateway trace 404");
    });
  });
});
