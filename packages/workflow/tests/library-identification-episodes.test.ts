import { describe, expect, it, vi } from "vitest";
import { createTmdbIdentificationAdapter, identifyScanFile, type IdentificationTmdbPort } from "../src/library/identification.js";
import type { MediaSearchProvider } from "../src/search-view.js";
import { TmdbNotFoundError, type TmdbMetadataProvider } from "../src/tmdb-provider.js";

function makeTmdb(titles: Record<number, {
  title: string;
  originalTitle: string;
  year: number;
  mediaType?: "movie" | "tv" | "anime";
  seasons: Array<{ seasonNumber: number; episodeCount: number }>;
}>): IdentificationTmdbPort {
  return {
    async search(query, kind) {
      return Object.entries(titles)
        .filter(([, meta]) => {
          const isMovie = meta.mediaType === "movie";
          if (kind === "movie" && !isMovie) return false;
          if (kind === "tv" && isMovie) return false;
          return query.includes(meta.title) || query.includes(meta.originalTitle) || meta.title.includes(query);
        })
        .map(([id, meta]) => ({
          tmdbId: Number(id),
          mediaType: meta.mediaType === "movie" ? "movie" as const : "tv" as const,
          title: meta.title,
          originalTitle: meta.originalTitle,
          year: meta.year,
          reason: "mock",
        }));
    },
    async getTitle(tmdbId, mediaType) {
      const meta = titles[tmdbId];
      if (!meta) throw new Error(`missing ${tmdbId}`);
      const isMovie = meta.mediaType === "movie";
      if ((mediaType === "movie") !== isMovie) throw new Error(`type mismatch ${tmdbId}:${mediaType}`);
      return {
        id: tmdbId,
        mediaType: meta.mediaType ?? "anime",
        title: meta.title,
        originalTitle: meta.originalTitle,
        year: meta.year,
        overview: "",
        posterPath: null,
        backdropPath: null,
        originCountries: ["JP"],
        genreIds: isMovie ? [16] : [16],
        seasons: meta.seasons,
      };
    },
    async getSeason(tmdbId, seasonNumber) {
      const meta = titles[tmdbId];
      const count = meta?.seasons.find((s) => s.seasonNumber === seasonNumber)?.episodeCount ?? 0;
      return Array.from({ length: count }, (_, idx) => ({
        episodeNumber: idx + 1,
        airDate: "2020-01-01",
        title: `Episode ${idx + 1}`,
      }));
    },
  };
}

describe("quark anime episode parsing and AI fallback", () => {
  const tmdb = makeTmdb({
    65648: { title: "会长是女仆大人！", originalTitle: "会長はメイド様！", year: 2010, seasons: [{ seasonNumber: 1, episodeCount: 26 }] },
    42444: { title: "圣斗士星矢", originalTitle: "聖闘士星矢", year: 1986, seasons: [{ seasonNumber: 1, episodeCount: 114 }] },
    82683: { title: "尸兄", originalTitle: "尸兄", year: 2013, seasons: [{ seasonNumber: 1, episodeCount: 41 }, { seasonNumber: 2, episodeCount: 20 }] },
    45782: { title: "刀剑神域", originalTitle: "ソードアート・オンライン", year: 2012, seasons: [{ seasonNumber: 1, episodeCount: 25 }] },
    31736: { title: "光速跑者21号", originalTitle: "アイシールド21", year: 2005, seasons: [{ seasonNumber: 1, episodeCount: 145 }] },
    45952: { title: "全职猎人", originalTitle: "HUNTER×HUNTER", year: 1999, seasons: [{ seasonNumber: 1, episodeCount: 62 }] },
    65942: { title: "Re：从零开始的异世界生活", originalTitle: "Re:ゼロから始める異世界生活", year: 2016, seasons: [{ seasonNumber: 1, episodeCount: 25 }, { seasonNumber: 3, episodeCount: 16 }] },
  });

  const cases = [
    {
      name: "[Ash] Kaichou wa  Maid-Sama! [01] [Ma10p_1440p][x265_flac_ass].mkv",
      dir: "会长是女仆大人！ (2010) {tmdb-65648}",
      seasonDir: "Season 01",
      expectedCodes: ["S01E01"],
    },
    {
      name: "[DBD-Raws][圣斗士星矢][003][1080P][BDRip][HEVC-10bit][FLAC].mkv",
      dir: "圣斗士星矢 (1986) {tmdb-42444}",
      seasonDir: "Season 01",
      expectedCodes: ["S01E03"],
    },
    {
      name: "【我叫白小飞】【07】【WEB】【HEVC 3840x2160p AAC】.mkv",
      dir: "尸兄 (2013) {tmdb-82683}",
      seasonDir: "Season 02",
      expectedCodes: ["S02E07"],
    },
    {
      name: "16_《刀剑神域》第16话 妖精的国度_高清 1080P+.mp4",
      dir: "刀剑神域 (2012) {tmdb-45782}",
      seasonDir: "Season 01",
      expectedCodes: ["S01E16"],
    },
    {
      name: "73-74.mp4",
      dir: "光速跑者21号 (2005) {tmdb-31736}",
      seasonDir: "Season 01",
      expectedCodes: ["S01E73", "S01E74"],
    },
    {
      name: "全职猎人1999 EP27 「西索×酷拉皮卡×蜘蛛细语」.mkv",
      dir: "全职猎人 (1999) {tmdb-45952}",
      seasonDir: "Season 01",
      expectedCodes: ["S01E27"],
    },
    {
      name: "[New Fyy Raws] Re-Zero kara Hajimeru Isekai Seikatsu 3rd Season - 10 [IEM 2160p WEB-DL AAC Multi-Subs].mkv",
      dir: "Re：从零开始的异世界生活 (2016) {tmdb-65942}",
      seasonDir: "Season 01",
      expectedCodes: ["S03E10"],
    },
  ];

  for (const tc of cases) {
    it(`parses ${tc.name} -> ${tc.expectedCodes.join(",")}`, async () => {
      const result = await identifyScanFile(
        {
          file: {
            fileId: `f-${tc.name.slice(0, 8)}`,
            parentDirectoryId: "dir-season",
            name: tc.name,
            path: `Anime/${tc.dir}/${tc.seasonDir}/${tc.name}`,
            sizeBytes: 500_000_000,
            modifiedAt: null,
            isDirectory: false,
          },
          parentDirectoryName: tc.seasonDir,
          ancestorDirectoryNames: [tc.seasonDir, tc.dir, "Anime"],
          mediaKind: "mixed",
        },
        { tmdb },
      );
      expect(result.status).toBe("confirmed");
      expect(result.existingMediaFiles.map((f) => f.episodeCode)).toEqual(tc.expectedCodes);
    });
  }

  it("uses AI fallback to resolve missing season/episode and still validates against TMDB range", async () => {
    const suggester = vi.fn().mockResolvedValue({
      title: "会长是女仆大人！",
      year: 2010,
      tmdbId: 65648,
      mediaType: "anime",
      seasonNumber: 1,
      episodeNumbers: [5],
      confidence: "high",
    });
    const ok = await identifyScanFile(
      {
        file: {
          fileId: "ai-ep-ok",
          parentDirectoryId: "dir-show",
          name: "maid_sama_special_cut.mkv",
          path: "Anime/会长是女仆大人！ (2010) {tmdb-65648}/maid_sama_special_cut.mkv",
          sizeBytes: 300_000_000,
          modifiedAt: null,
          isDirectory: false,
        },
        parentDirectoryName: "会长是女仆大人！ (2010) {tmdb-65648}",
        ancestorDirectoryNames: ["会长是女仆大人！ (2010) {tmdb-65648}", "Anime"],
        mediaKind: "mixed",
      },
      { tmdb, suggester },
    );
    expect(ok.status).toBe("confirmed");
    expect(ok.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S01E05"]);

    const outOfRange = await identifyScanFile(
      {
        file: {
          fileId: "ai-ep-bad",
          parentDirectoryId: "dir-show",
          name: "maid_sama_invalid_ep.mkv",
          path: "Anime/会长是女仆大人！ (2010) {tmdb-65648}/maid_sama_invalid_ep.mkv",
          sizeBytes: 300_000_000,
          modifiedAt: null,
          isDirectory: false,
        },
        parentDirectoryName: "会长是女仆大人！ (2010) {tmdb-65648}",
        ancestorDirectoryNames: ["会长是女仆大人！ (2010) {tmdb-65648}", "Anime"],
        mediaKind: "mixed",
      },
      {
        tmdb,
        suggester: vi.fn().mockResolvedValue({
          title: "会长是女仆大人！",
          year: 2010,
          tmdbId: 65648,
          seasonNumber: 1,
          episodeNumbers: [99],
          confidence: "high",
        }),
      },
    );
    expect(outOfRange.status).toBe("pending");
    expect(outOfRange.reason).toContain("超出");
  });
});

describe("guangya real-world parsing fixes", () => {
  const guangyaTmdb = makeTmdb({
    99071: { title: "回复术士的重启人生", originalTitle: "回復術士のやり直し", year: 2021, seasons: [{ seasonNumber: 1, episodeCount: 12 }] },
    68854: { title: "好想告诉你", originalTitle: "君に届け", year: 2009, seasons: [{ seasonNumber: 1, episodeCount: 25 }] },
    56568: { title: "娜娜", originalTitle: "NANA", year: 2006, seasons: [{ seasonNumber: 1, episodeCount: 47 }] },
    8880: { title: "哥普拉", originalTitle: "スペースコブラ", year: 1982, seasons: [{ seasonNumber: 1, episodeCount: 31 }] },
    10797: { title: "功夫猫党", originalTitle: "キャッ党忍伝てやんでえ", year: 1990, seasons: [{ seasonNumber: 1, episodeCount: 54 }] },
    300054: { title: "刃牙道：无敌武士", originalTitle: "刃牙道", year: 2026, seasons: [{ seasonNumber: 1, episodeCount: 26 }] },
    75214: { title: "紫罗兰永恒花园", originalTitle: "ヴァイオレット・エヴァーガーデン", year: 2018, seasons: [{ seasonNumber: 1, episodeCount: 13 }] },
    97923: { title: "在魔王城说晚安", originalTitle: "魔王城でおやすみ", year: 2020, seasons: [{ seasonNumber: 1, episodeCount: 12 }] },
    31911: { title: "钢之炼金术师 FA", originalTitle: "鋼の錬金術師 FULLMETAL ALCHEMIST", year: 2009, seasons: [{ seasonNumber: 1, episodeCount: 64 }] },
    35466: { title: "学校怪谈", originalTitle: "学校の怪談", year: 2000, seasons: [{ seasonNumber: 1, episodeCount: 20 }] },
    89456: { title: "史前战纪", originalTitle: "Primal", year: 2019, mediaType: "tv", seasons: [{ seasonNumber: 1, episodeCount: 10 }] },
    644: { title: "人工智能", originalTitle: "A.I. Artificial Intelligence", year: 2001, mediaType: "movie", seasons: [] },
    13398: { title: "东京教父", originalTitle: "東京ゴッドファーザーズ", year: 2003, mediaType: "movie", seasons: [] },
    566451: { title: "Re：从零开始的异世界生活 冰结之绊", originalTitle: "Re:ゼロから始める異世界生活 氷結の絆", year: 2019, mediaType: "movie", seasons: [] },
  });

  const tvCases = [
    {
      name: "[HYSUB]Kaifuku Jutsushi no Yarinaoshi[06][BIG5_MP4][1920X1080].mp4",
      dir: "回复术士的重启人生 (2021) {tmdb-99071}",
      expectedCodes: ["S01E06"],
    },
    {
      name: "[A.I.R.nesSub][Kimi_ni_Todoke][24][BDRip][1920x1080_10bpp][AVC_AAC][44BC6B09].mp4",
      dir: "好想告诉你 (2009) {tmdb-68854}",
      expectedCodes: ["S01E24"],
    },
    {
      name: "[FOSKY][NANA][DVDRIP][GB_BIG5][X264_AAC][23][D31A1913].mkv",
      dir: "娜娜 (2006) {tmdb-56568}",
      expectedCodes: ["S01E23"],
    },
    {
      name: "[AI-Raws] スペースコブラ #15 (BD HEVC 1440x1080 AC3／FLAC)[E93F3144].mkv",
      dir: "哥普拉 (1982) {tmdb-8880}",
      expectedCodes: ["S01E15"],
    },
    {
      name: "[AI-Raws] キャッ党忍伝てやんでえ #49 (BD HEVC 1440x1080 FLAC)[FA620901].mkv",
      dir: "功夫猫党 (1990) {tmdb-10797}",
      expectedCodes: ["S01E49"],
    },
    {
      name: "[Erai-raws] Baki-dou - 18 [1080p NF WEB-DL AVC EAC3][MultiSub][BB81993A].mkv",
      dir: "刃牙道：无敌武士 (2026) {tmdb-300054}",
      expectedCodes: ["S01E18"],
    },
    {
      name: "[DMG] ヴァイオレット・エヴァーガーデン 第06話「どこかの星空の下で」 [BDRip][AVC_AAC][1080P][CHS](61D20692).mp4",
      dir: "紫罗兰永恒花园 (2018) {tmdb-75214}",
      expectedCodes: ["S01E06"],
    },
    {
      name: "[Nekomoe kissaten] Maoujou de Oyasumi 04 [BDRip 1080p HEVC-10bit FLAC ASSx2].mkv",
      dir: "在魔王城说晚安 (2020) {tmdb-97923}",
      expectedCodes: ["S01E04"],
    },
    {
      name: "[SAIO-Raws] Fullmetal Alchemist Brotherhood 51 [BD 1920x1080 HEVC-10bit OPUS ASSx2].mkv",
      dir: "钢之炼金术师 FA (2009) {tmdb-31911}",
      expectedCodes: ["S01E51"],
    },
    {
      name: "14. Ghost Stories (2000) [DVD 480p Hi10P AC3 dual-audio][kuchikirukia].mkv",
      dir: "学校怪谈 (2000) {tmdb-35466}",
      expectedCodes: ["S01E14"],
    },
    {
      name: "gi6-primal-s01e05-1080p.mkv",
      dir: "史前战纪 (2019) {tmdb-89456}",
      expectedCodes: ["S01E05"],
    },
  ];

  for (const tc of tvCases) {
    it(`resolves ${tc.name} -> ${tc.expectedCodes.join(",")}`, async () => {
      const result = await identifyScanFile(
        {
          file: {
            fileId: `gy-${tc.name.slice(0, 10)}`,
            parentDirectoryId: "dir-season-01",
            name: tc.name,
            path: `Anime/${tc.dir}/Season 01/${tc.name}`,
            sizeBytes: 400_000_000,
            modifiedAt: null,
            isDirectory: false,
          },
          parentDirectoryName: "Season 01",
          ancestorDirectoryNames: ["Season 01", tc.dir, "Anime"],
          mediaKind: "mixed",
        },
        { tmdb: guangyaTmdb },
      );
      expect(result.status, result.reason).toBe("confirmed");
      expect(result.existingMediaFiles.map((f) => f.episodeCode)).toEqual(tc.expectedCodes);
    });
  }

  it("ignores BDMV and VIDEO_TS disc internal stream files", async () => {
    const result = await identifyScanFile(
      {
        file: {
          fileId: "bdmv-00003",
          parentDirectoryId: "dir-stream",
          name: "00003.m2ts",
          path: "Mediary Scout/Movies/人工智能 (2001) {tmdb-644}/A.I.Artificial.Intelligence.2001.1080p.BluRay.VC-1.DTS-HD.MA.5.1-FGT/BDMV/STREAM/00003.m2ts",
          sizeBytes: 1_200_000_000,
          modifiedAt: null,
          isDirectory: false,
        },
        parentDirectoryName: "STREAM",
        ancestorDirectoryNames: ["STREAM", "BDMV", "A.I.Artificial.Intelligence.2001.1080p.BluRay.VC-1.DTS-HD.MA.5.1-FGT", "人工智能 (2001) {tmdb-644}"],
        mediaKind: "movie",
      },
      { tmdb: guangyaTmdb },
    );
    expect(result.status).toBe("ignored");
  });

  it("confirms marked movies with Sub(...,SP,...) and [OVA] tags", async () => {
    const tokyo = await identifyScanFile(
      {
        file: {
          fileId: "gy-movie-13398",
          parentDirectoryId: "dir-13398",
          name: "[Kamigami] Tokyo Godfathers [BD x264 1920×1060 FLAC(5.1ch) Sub(GB,BIG5,JP,EN,FR,SP,PT,RU)].mkv",
          path: "Mediary Scout/Movies/东京教父 (2003) {tmdb-13398}/[Kamigami] Tokyo Godfathers [BD x264 1920×1060 FLAC(5.1ch) Sub(GB,BIG5,JP,EN,FR,SP,PT,RU)].mkv",
          sizeBytes: 4_000_000_000,
          modifiedAt: null,
          isDirectory: false,
        },
        parentDirectoryName: "东京教父 (2003) {tmdb-13398}",
        ancestorDirectoryNames: ["东京教父 (2003) {tmdb-13398}", "Movies"],
        mediaKind: "movie",
      },
      { tmdb: guangyaTmdb },
    );
    expect(tokyo.status, tokyo.reason).toBe("confirmed");
    expect(tokyo.title?.type).toBe("movie");

    const reZeroOva = await identifyScanFile(
      {
        file: {
          fileId: "gy-movie-566451",
          parentDirectoryId: "dir-566451",
          name: "[Mabors-Sub][Re Zero kara Hajimeru Isekai Seikatsu Hyouketsu no Kizuna][OVA][1080P][GB][BDrip][AVC AAC YUV420P8].mp4",
          path: "Mediary Scout/Movies/Re：从零开始的异世界生活 冰结之绊 (2019) {tmdb-566451}/[Mabors-Sub][Re Zero kara Hajimeru Isekai Seikatsu Hyouketsu no Kizuna][OVA][1080P][GB][BDrip][AVC AAC YUV420P8].mp4",
          sizeBytes: 2_500_000_000,
          modifiedAt: null,
          isDirectory: false,
        },
        parentDirectoryName: "Re：从零开始的异世界生活 冰结之绊 (2019) {tmdb-566451}",
        ancestorDirectoryNames: ["Re：从零开始的异世界生活 冰结之绊 (2019) {tmdb-566451}", "Movies"],
        mediaKind: "movie",
      },
      { tmdb: guangyaTmdb },
    );
    expect(reZeroOva.status, reZeroOva.reason).toBe("confirmed");
    expect(reZeroOva.title?.type).toBe("movie");
  });

  it("parses Komi-san bracketed and three-digit episodes and preserves adapter episode titles with safe fallbacks", async () => {
    const komiTmdb = makeTmdb({
      123876: { title: "古见同学有交流障碍症", originalTitle: "古見さんは、コミュ症です。", year: 2021, seasons: [{ seasonNumber: 1, episodeCount: 12 }, { seasonNumber: 2, episodeCount: 24 }] },
    });
    const komi = await identifyScanFile({
      file: {
        fileId: "komi-1",
        parentDirectoryId: "dir-komi-s2",
        name: "[LoliHouse] Komi-san wa, Komyushou desu. S02E022 [WebRip 1080p].mkv",
        path: "Anime/古见同学有交流障碍症 (2021) {tmdb-123876}/Season 02/[LoliHouse] Komi-san wa, Komyushou desu. S02E022 [WebRip 1080p].mkv",
        sizeBytes: 300_000_000,
        modifiedAt: null,
        isDirectory: false,
      },
      parentDirectoryName: "Season 02",
      ancestorDirectoryNames: ["Season 02", "古见同学有交流障碍症 (2021) {tmdb-123876}", "Anime"],
      mediaKind: "tv",
    }, { tmdb: komiTmdb });
    expect(komi.status, komi.reason).toBe("confirmed");
    expect(komi.existingMediaFiles.map((f) => f.episodeCode)).toEqual(["S02E22"]);

    const mockSearch: MediaSearchProvider = { searchMedia: async () => [] };
    const mockMeta = {
      getTvSeason: vi.fn(async () => ({
        season_number: 1,
        episodes: [{ episode_number: 1, name: "真实的单集标题", air_date: "2024-01-01" }],
      })),
      getTvEpisodeGroups: vi.fn(async () => { throw new TmdbNotFoundError("not found"); }),
      getTvEpisodeGroupDetail: vi.fn(async () => null),
    } as unknown as TmdbMetadataProvider;
    const adapter = createTmdbIdentificationAdapter(mockSearch, mockMeta);
    const season = await adapter.getSeason(1, 1);
    expect(season[0]?.title).toBe("真实的单集标题");
    expect(await adapter.getTvEpisodeGroups?.(1)).toEqual([]);
    expect(await adapter.getTvEpisodeGroupDetail?.("bad-id")).toBeNull();
  });
});
