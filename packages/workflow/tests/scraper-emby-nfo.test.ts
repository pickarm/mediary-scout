import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildEpisodeNfoXml,
  buildMovieNfoXml,
  buildOutlineFromPlot,
  buildSeasonNfoXml,
  buildTvShowNfoXml,
  extractCustomSetsFromExistingNfo,
  writeNfoIfChanged,
  type AggregatedMediaMetadata,
  type ScrapedEpisodeMetadata,
  type ScrapedSeasonMetadata,
} from "../src/scraper/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "xunying-scraper-nfo-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function createSampleMovieMetadata(
  overrides: Partial<AggregatedMediaMetadata> = {},
): AggregatedMediaMetadata {
  return {
    mediaType: "movie",
    tmdbId: 27205,
    title: "盗梦空间",
    originalTitle: "Inception",
    sortTitle: "盗梦空间",
    year: 2010,
    premiered: "2010-07-16",
    endDate: null,
    status: "Released",
    tagline: "你的大脑就是犯罪现场",
    outline: null,
    plot: "道姆·柯布是一名经验老道的窃贼，在人们精神最为脆弱的梦境中窃取潜意识机密。他受托执行一次反向植入想法的危险任务。",
    plotSource: "douban",
    runtimeMinutes: 148,
    mpaa: "PG-13",
    genres: ["科幻", "动作", "冒险"],
    tags: ["梦境", "烧脑", "悬疑"],
    studios: ["Legendary Pictures", "Syncopy"],
    countries: ["United States of America"],
    collection: {
      id: 999001,
      name: "诺兰科幻精选",
      overview: "克里斯托弗·诺兰代表作合集",
    },
    externalIds: {
      tmdbId: 27205,
      imdbId: "tt1375666",
      tvdbId: null,
      doubanId: "3541415",
      bangumiId: null,
    },
    ratings: [
      { source: "douban", value: 9.4, max: 10, votes: 2100000, isDefault: true },
      { source: "imdb", value: 8.8, max: 10, votes: 2500000, isDefault: false },
      { source: "themoviedb", value: 8.36, max: 10, votes: 36000, isDefault: false },
      { source: "rottentomatoes", value: 87, max: 100, votes: null, isDefault: false },
      { source: "metacritic", value: 74, max: 100, votes: null, isDefault: false },
    ],
    criticRating: 87,
    actors: [
      {
        id: 6193,
        name: "莱昂纳多·迪卡普里奥",
        role: "Cobb",
        order: 0,
        profilePath: "/leo.jpg",
        thumbUrl: "https://image.tmdb.org/t/p/w185/leo.jpg",
        profileUrl: "https://www.themoviedb.org/person/6193",
      },
      {
        id: 24045,
        name: "约瑟夫·高登-莱维特",
        role: "Arthur",
        order: 1,
        profilePath: "/jgl.jpg",
        thumbUrl: "https://image.tmdb.org/t/p/w185/jgl.jpg",
        profileUrl: "https://www.themoviedb.org/person/24045",
      },
    ],
    directors: [{ id: 525, name: "克里斯托弗·诺兰", job: "Director" }],
    writers: [{ id: 525, name: "克里斯托弗·诺兰", job: "Writer" }],
    artwork: {
      posterUrl: "https://image.tmdb.org/t/p/original/poster.jpg",
      fanartUrl: "https://image.tmdb.org/t/p/original/fanart.jpg",
      clearlogoUrl: "https://assets.fanart.tv/logo.png",
      thumbUrl: "https://assets.fanart.tv/thumb.jpg",
      bannerUrl: null,
      discUrl: null,
      extraFanartUrls: [],
      seasonPosters: {},
    },
    seasons: [],
    sourcesUsed: ["themoviedb", "douban", "imdb", "omdb"],
    warnings: [],
    ...overrides,
  };
}

describe("Emby NFO 构建器（TMM 规范）", () => {
  it("电影 NFO 完整输出多源评分、红番茄评分、兜底 10 分制、标准 uniqueid 与 TMM #2780 演职员顺序", () => {
    const xml = buildMovieNfoXml(createSampleMovieMetadata(), {
      generatedAt: new Date("2026-06-01T12:00:00Z"),
    });

    expect(xml).toContain("<movie>");
    expect(xml).toContain('name="themoviedb" max="10" default="false"');
    expect(xml).toContain('name="douban" max="10" default="true"');
    expect(xml).toContain('name="imdb" max="10" default="false"');
    expect(xml).toContain('name="rottentomatoes" max="100" default="false"');
    expect(xml).toContain('name="metacritic" max="100" default="false"');
    expect(xml).toContain("<value>8.4</value>");
    expect(xml).toContain("<votes>2100000</votes>");
    expect(xml).toContain("<rating>9.4</rating>");
    expect(xml).toContain("<criticrating>87</criticrating>");

    // uniqueid 规范：有 imdbId 时 imdb 为 default="true"，tmdb 为 false
    expect(xml).toContain('<uniqueid type="imdb" default="true">tt1375666</uniqueid>');
    expect(xml).toContain('<uniqueid type="tmdb" default="false">27205</uniqueid>');
    expect(xml).toContain('<uniqueid type="douban" default="false">3541415</uniqueid>');
    expect(xml).toContain("<tmdbid>27205</tmdbid>");
    expect(xml).toContain("<imdbid>tt1375666</imdbid>");

    // TMM Issue #2780：<actor> 块必须严格排在 <credits> 和 <director> 之前
    const lastActorIdx = xml.lastIndexOf("</actor>");
    const firstCreditsIdx = xml.indexOf("<credits");
    const firstDirectorIdx = xml.indexOf("<director");
    expect(lastActorIdx).toBeGreaterThan(-1);
    expect(firstCreditsIdx).toBeGreaterThan(lastActorIdx);
    expect(firstDirectorIdx).toBeGreaterThan(firstCreditsIdx);

    expect(xml).toContain('<credits tmdbid="525">克里斯托弗·诺兰</credits>');
    expect(xml).toContain('<director tmdbid="525">克里斯托弗·诺兰</director>');
    expect(xml).toContain("<type>Actor</type>");
    expect(xml).toContain("<tmdbid>6193</tmdbid>");
    expect(xml).toContain("<profile>https://www.themoviedb.org/person/6193</profile>");
  });

  it("无 imdbId 时将 tmdb uniqueid 设为 default=\"true\"，且支持百分制主评分自动换算 10 分制兜底", () => {
    const metadata = createSampleMovieMetadata({
      externalIds: {
        tmdbId: 27205,
        imdbId: null,
        tvdbId: null,
        doubanId: null,
        bangumiId: null,
      },
      ratings: [{ source: "rottentomatoes", value: 88, max: 100, votes: null, isDefault: true }],
      criticRating: 88,
    });
    const xml = buildMovieNfoXml(metadata);

    expect(xml).toContain('<uniqueid type="tmdb" default="true">27205</uniqueid>');
    expect(xml).not.toContain('type="imdb"');
    expect(xml).toContain("<rating>8.8</rating>");
    expect(xml).toContain("<criticrating>88</criticrating>");
  });

  it("电影 NFO 保留已有 NFO 中无 tmdbcolid 的用户自定义 <set>，同时更新 TMDB 官方合集", () => {
    const existingNfo = `<?xml version="1.0" encoding="UTF-8"?>
<movie>
  <set tmdbcolid="111111">
    <name>旧的 TMDB 合集</name>
  </set>
  <set>
    <name>我的周末必看片单</name>
    <overview>私藏高分电影</overview>
  </set>
</movie>`;

    const extracted = extractCustomSetsFromExistingNfo(existingNfo);
    expect(extracted).toEqual([{ id: null, name: "我的周末必看片单", overview: "私藏高分电影" }]);

    const xml = buildMovieNfoXml(createSampleMovieMetadata(), { existingNfoXml: existingNfo });
    expect(xml).toContain('<set tmdbcolid="999001">');
    expect(xml).toContain("<name>诺兰科幻精选</name>");
    expect(xml).toContain("<name>我的周末必看片单</name>");
    expect(xml).toContain("<overview>私藏高分电影</overview>");
    expect(xml).not.toContain("旧的 TMDB 合集");
  });

  it("剧集 NFO：完结剧集写 <enddate>，连载中剧集不写 <enddate>", () => {
    const endedTv = createSampleMovieMetadata({
      mediaType: "tv",
      tmdbId: 1396,
      title: "绝命毒师",
      originalTitle: "Breaking Bad",
      premiered: "2008-01-20",
      status: "Ended",
      endDate: "2013-09-29",
      externalIds: {
        tmdbId: 1396,
        imdbId: "tt0903747",
        tvdbId: 81189,
        doubanId: "2373195",
        bangumiId: null,
      },
    });
    const endedXml = buildTvShowNfoXml(endedTv);
    expect(endedXml).toContain("<tvshow>");
    expect(endedXml).toContain("<status>Ended</status>");
    expect(endedXml).toContain("<enddate>2013-09-29</enddate>");
    expect(endedXml).toContain("<tvdbid>81189</tvdbid>");
    expect(endedXml).toContain('<uniqueid type="tvdb" default="false">81189</uniqueid>');

    const returningXml = buildTvShowNfoXml({
      ...endedTv,
      status: "Returning Series",
      endDate: "2025-12-01",
    });
    expect(returningXml).not.toContain("<enddate>");
  });

  it("季 NFO 正确输出 <season>、特别篇季号 0 与季 TMDB ID", () => {
    const season: ScrapedSeasonMetadata = {
      id: 3572,
      seasonNumber: 0,
      name: "特别篇",
      overview: "幕后花絮与番外短片合集，记录主创团队的精彩故事。",
      airDate: "2009-02-17",
      posterPath: "/s0.jpg",
      posterUrl: "https://image.tmdb.org/t/p/original/s0.jpg",
      episodes: [],
    };
    const xml = buildSeasonNfoXml(season);
    expect(xml).toContain("<season>");
    expect(xml).toContain("<seasonnumber>0</seasonnumber>");
    expect(xml).toContain("<tmdbid>3572</tmdbid>");
    expect(xml).toContain('<uniqueid type="tmdb" default="true">3572</uniqueid>');
  });

  it("单集 NFO 严守单集自身 episodeTmdbId 防覆盖铁律，并支持 TMM #1444 多集单文件 <episodenumberend>", () => {
    const episode: ScrapedEpisodeMetadata = {
      episodeTmdbId: 62085,
      seasonNumber: 1,
      episodeNumber: 25,
      episodeNumbers: [26, 25],
      title: "最终双集连播",
      overview: "在经历了漫长而艰辛的追查之后，真相终于在大结局双集连播中水落石出。所有伏笔迎刃而解。",
      airDate: "2013-09-29",
      runtimeMinutes: 90,
      rating: 9.6,
      votes: 4200,
      stillPath: "/ep25.jpg",
      stillUrl: "https://image.tmdb.org/t/p/original/ep25.jpg",
      directors: [{ id: 66633, name: "Vince Gilligan", job: "Director" }],
      writers: [{ id: 66633, name: "Vince Gilligan", job: "Writer" }],
      guestStars: [
        {
          id: 999,
          name: "客串演员甲",
          role: "Guest",
          order: 0,
          profilePath: null,
          thumbUrl: null,
          profileUrl: "https://www.themoviedb.org/person/999",
        },
      ],
    };

    const xml = buildEpisodeNfoXml(episode);
    expect(xml).toContain("<episodedetails>");
    expect(xml).toContain("<episode>25</episode>");
    expect(xml).toContain("<episodenumberend>26</episodenumberend>");
    expect(xml).toContain('<uniqueid type="tmdb" default="true">62085</uniqueid>');
    expect(xml).toContain("<tmdbid>62085</tmdbid>");

    // 客串演员仍必须排在编剧与导演之前
    expect(xml.indexOf("<credits")).toBeGreaterThan(xml.lastIndexOf("</actor>"));
    expect(xml.indexOf("<director")).toBeGreaterThan(xml.indexOf("<credits"));

    // 当缺失单集自身 ID 时绝不写入伪造 <tmdbid>
    const episodeWithoutMulti: ScrapedEpisodeMetadata = { ...episode, episodeTmdbId: null };
    delete episodeWithoutMulti.episodeNumbers;
    const noIdXml = buildEpisodeNfoXml(episodeWithoutMulti);
    // 仅允许客串演员块内出现演员自身 tmdbid，单集级别绝不写伪造 ID
    expect(noIdXml).not.toMatch(/^  <tmdbid>/m);
    expect(noIdXml).not.toContain('<uniqueid type="tmdb"');
    expect(noIdXml).not.toContain("<episodenumberend>");
  });

  it("精炼 <outline> 支持中英文句号且至少 20 字，特殊 XML 字符与 ]]> 均安全转义", () => {
    expect(
      buildOutlineFromPlot(
        "短句。但后面的句子才是完整的背景介绍，应该一直截取到满二十字后的句号。这里不应出现。",
      ),
    ).toBe("短句。但后面的句子才是完整的背景介绍，应该一直截取到满二十字后的句号。");

    expect(
      buildOutlineFromPlot(
        "This is a complete English opening sentence that exceeds twenty characters. Second sentence ignored.",
      ),
    ).toBe("This is a complete English opening sentence that exceeds twenty characters.");

    const dirtyXml = buildMovieNfoXml(
      createSampleMovieMetadata({
        title: `恶魔 & 天使 <测试> ]]> \u0007 "引号"`,
        plot: "包含 <script>alert(1)</script> & ]]> 特殊符号的完整剧情说明，确保不会破坏 Emby XML 解析结构。",
      }),
    );
    expect(dirtyXml).toContain("&amp;");
    expect(dirtyXml).toContain("&lt;script&gt;");
    expect(dirtyXml).toContain("]]&gt;");
    expect(dirtyXml).not.toContain("\u0007");
    expect(dirtyXml).not.toContain("<script>");
  });

  it("writeNfoIfChanged 保证无变动免重写不改 mtime、尊重 <lockdata>true</lockdata>、支持强制覆盖并拦截路径穿越", async () => {
    const root = await makeTempDir();
    const nfoPath = path.join(root, "Movies", "Inception (2010)", "movie.nfo");

    const xmlT1 = buildMovieNfoXml(createSampleMovieMetadata(), {
      generatedAt: new Date("2026-06-01T10:00:00Z"),
    });
    const firstWrite = await writeNfoIfChanged(nfoPath, xmlT1, { strmRoot: root });
    expect(firstWrite.status).toBe("written");
    expect(firstWrite.bytesWritten).toBeGreaterThan(0);

    // 设定固定过去 mtime，测试仅时间戳注释变化时绝不改写文件
    const fixedTime = new Date("2025-01-01T00:00:00Z");
    await utimes(nfoPath, fixedTime, fixedTime);
    const statBefore = await stat(nfoPath);

    const xmlT2 = buildMovieNfoXml(createSampleMovieMetadata(), {
      generatedAt: new Date("2026-06-02T22:30:00Z"),
    });
    const secondWrite = await writeNfoIfChanged(nfoPath, xmlT2, { strmRoot: root });
    expect(secondWrite.status).toBe("unchanged");
    const statAfter = await stat(nfoPath);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);

    // 写入带 <lockdata>true</lockdata> 的用户手动锁定文件
    await writeFile(nfoPath, "<movie><title>手动锁定标题</title><lockdata>true</lockdata></movie>", "utf8");
    const lockedRes = await writeNfoIfChanged(nfoPath, xmlT2, { strmRoot: root });
    expect(lockedRes.status).toBe("locked_skipped");
    expect(await readFile(nfoPath, "utf8")).toContain("手动锁定标题");

    // forceOverwrite: true 允许覆盖锁定文件
    const forcedRes = await writeNfoIfChanged(nfoPath, xmlT2, {
      strmRoot: root,
      forceOverwrite: true,
    });
    expect(forcedRes.status).toBe("written");
    expect(await readFile(nfoPath, "utf8")).toContain("<title>盗梦空间</title>");

    // 路径穿越保护
    const escapedPath = path.join(root, "..", "outside.nfo");
    await expect(writeNfoIfChanged(escapedPath, xmlT2, { strmRoot: root })).rejects.toThrow("拒绝越界");
  });

  it("忽略 XML 注释中的 <lockdata>true</lockdata> 与 <set>，正确解码数字实体与分段 CDATA，拦截符号链接越界", async () => {
    const commentedExisting = `<?xml version="1.0" encoding="UTF-8"?>
<movie>
  <!-- <lockdata>true</lockdata> -->
  <!-- <set><name>被注释掉的合集</name></set> -->
  <set>
    <name>Director&#39;s Cut &amp; <![CDATA[Part]]]]><![CDATA[>One]]></name>
  </set>
</movie>`;
    const customSets = extractCustomSetsFromExistingNfo(commentedExisting);
    expect(customSets).toEqual([{ id: null, name: "Director's Cut & Part]]>One", overview: null }]);

    // ratingPriority 支持 "tmdb" 别名，烂番茄 0 分合法输出
    const zeroRtXml = buildMovieNfoXml(
      createSampleMovieMetadata({
        ratings: [
          { source: "themoviedb", value: 7.5, max: 10, votes: 100, isDefault: false },
          { source: "rottentomatoes", value: 0, max: 100, votes: null, isDefault: false },
        ],
        criticRating: 0,
      }),
      { ratingPriority: ["tmdb", "rottentomatoes"] },
    );
    expect(zeroRtXml).toContain('name="themoviedb" max="10" default="true"');
    expect(zeroRtXml).toContain('name="rottentomatoes" max="100" default="false"');
    expect(zeroRtXml).toContain("<criticrating>0</criticrating>");

    // episodeNumbers 含 NaN/Infinity 时自动过滤，绝不输出 NaN
    const epXml = buildEpisodeNfoXml({
      episodeTmdbId: 8888,
      seasonNumber: 1,
      episodeNumber: 5,
      episodeNumbers: [Number.NaN, 6, Number.POSITIVE_INFINITY, 5],
      title: "双集测试",
      overview: "",
      airDate: null,
      runtimeMinutes: null,
      rating: null,
      votes: null,
      stillPath: null,
      stillUrl: null,
      directors: [],
      writers: [],
      guestStars: [],
    });
    expect(epXml).toContain("<episode>5</episode>");
    expect(epXml).toContain("<episodenumberend>6</episodenumberend>");
    expect(epXml).not.toContain("NaN");

    // 英文常见称谓缩写不误截断
    expect(
      buildOutlineFromPlot(
        "At the secret lab, Mr. Robot explains the whole encryption plan clearly. Next sentence here.",
      ),
    ).toBe("At the secret lab, Mr. Robot explains the whole encryption plan clearly.");

    // 注释里的 lockdata 不应锁死写入，且符号链接/目录联接越界必须拦截
    const strmRoot = await makeTempDir();
    const outsideDir = await makeTempDir();
    const safeNfo = path.join(strmRoot, "Movies", "commented.nfo");
    await mkdir(path.dirname(safeNfo), { recursive: true });
    await writeFile(safeNfo, commentedExisting, "utf8");
    const writeRes = await writeNfoIfChanged(safeNfo, zeroRtXml, { strmRoot });
    expect(writeRes.status).toBe("written");

    const linkDir = path.join(strmRoot, "LinkedOutside");
    await symlink(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    await expect(
      writeNfoIfChanged(path.join(linkDir, "escape.nfo"), zeroRtXml, { strmRoot }),
    ).rejects.toThrow("拒绝符号链接越界写入");
  });
});
