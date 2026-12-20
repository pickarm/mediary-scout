import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertPathWithinStrmRoot,
  downloadMediaArtwork,
  resolveEpisodeThumbPath,
  sanitizeActorImageFilename,
  type AggregatedMediaMetadata,
} from "../src/scraper/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "xunying-scraper-art-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function createArtworkMetadata(mediaType: "movie" | "tv"): AggregatedMediaMetadata {
  return {
    mediaType,
    tmdbId: 1396,
    title: "测试作品",
    originalTitle: "Test Show",
    sortTitle: "测试作品",
    year: 2020,
    premiered: "2020-01-01",
    endDate: null,
    status: "Ended",
    tagline: null,
    outline: null,
    plot: "剧情",
    plotSource: "tmdb",
    runtimeMinutes: 50,
    mpaa: null,
    genres: [],
    tags: [],
    studios: [],
    countries: [],
    collection: null,
    externalIds: { tmdbId: 1396, imdbId: null, tvdbId: null, doubanId: null, bangumiId: null },
    ratings: [],
    criticRating: null,
    actors: [
      {
        id: 1,
        name: "张颂文 / 测试",
        role: "主角",
        order: 0,
        profilePath: "/a1.jpg",
        thumbUrl: "https://img.example.com/actor1.jpg",
        profileUrl: null,
      },
    ],
    directors: [],
    writers: [],
    artwork: {
      posterUrl: "https://img.example.com/poster.jpg",
      fanartUrl: "https://img.example.com/fanart.jpg",
      clearlogoUrl: "https://img.example.com/clearlogo.png",
      thumbUrl: "https://img.example.com/thumb.jpg",
      bannerUrl: "https://img.example.com/banner.jpg",
      discUrl: "https://img.example.com/disc.png",
      extraFanartUrls: [
        "https://img.example.com/fanart1.jpg",
        "https://img.example.com/fanart2.jpg",
      ],
      seasonPosters: {
        0: "https://img.example.com/s0.jpg",
        1: "https://img.example.com/s1.jpg",
      },
    },
    seasons: [
      {
        id: 100,
        seasonNumber: 1,
        name: "第 1 季",
        overview: "",
        airDate: null,
        posterPath: "/s1.jpg",
        posterUrl: "https://img.example.com/s1.jpg",
        episodes: [
          {
            episodeTmdbId: 201,
            seasonNumber: 1,
            episodeNumber: 1,
            title: "第一集",
            overview: "",
            airDate: null,
            runtimeMinutes: null,
            rating: null,
            votes: null,
            stillPath: "/ep1.jpg",
            stillUrl: "https://img.example.com/ep1.jpg",
            directors: [],
            writers: [],
            guestStars: [],
          },
        ],
      },
    ],
    sourcesUsed: ["themoviedb"],
    warnings: [],
  };
}

function fakeImageFetch(options?: { failUrls?: ReadonlySet<string>; htmlUrls?: ReadonlySet<string> }): {
  fetchImpl: typeof fetch;
  requested: string[];
} {
  const requested: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    requested.push(url);
    if (options?.failUrls?.has(url)) {
      return new Response("not found", { status: 404 });
    }
    if (options?.htmlUrls?.has(url)) {
      return new Response("<html>error</html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }
    return new Response(Buffer.from(`IMG:${url}`, "utf8"), {
      status: 200,
      headers: { "Content-Type": "image/jpeg" },
    });
  };
  return { fetchImpl, requested };
}

describe("实用 6 图优选下载器（artwork-downloader）", () => {
  it("剧集默认仅下载核心 6 图（含 season-specials-poster.jpg 与单集同名 -thumb.jpg），不下载高级图种", async () => {
    const strmRoot = await makeTempDir();
    const showDir = path.join(strmRoot, "TV", "测试作品 (2020)");
    const epStrmPath = path.join(showDir, "Season 01", "测试作品 S01E01.strm");
    const { fetchImpl } = fakeImageFetch();

    const summary = await downloadMediaArtwork({
      strmRoot,
      mediaDir: showDir,
      metadata: createArtworkMetadata("tv"),
      episodeTargets: [{ mediaFilePath: epStrmPath, seasonNumber: 1, episodeNumber: 1 }],
      fetchImpl,
    });

    expect(summary.failedCount).toBe(0);
    expect(summary.downloadedCount).toBe(7); // poster + fanart + clearlogo + thumb + s0 + s1 + ep1-thumb

    const rootFiles = (await readdir(showDir)).sort();
    expect(rootFiles).toContain("poster.jpg");
    expect(rootFiles).toContain("fanart.jpg");
    expect(rootFiles).toContain("clearlogo.png");
    expect(rootFiles).toContain("thumb.jpg");
    expect(rootFiles).toContain("season-specials-poster.jpg");
    expect(rootFiles).toContain("season01-poster.jpg");
    expect(rootFiles).not.toContain("banner.jpg");
    expect(rootFiles).not.toContain("disc.png");
    expect(rootFiles).not.toContain("fanart1.jpg");
    expect(rootFiles).not.toContain(".actors");

    const epThumbPath = resolveEpisodeThumbPath(epStrmPath);
    expect(await readFile(epThumbPath, "utf8")).toBe("IMG:https://img.example.com/ep1.jpg");
  });

  it("电影开启高级图种开关后可下载 banner.jpg、disc.png、fanart1..2.jpg 与本地 .actors 头像", async () => {
    const strmRoot = await makeTempDir();
    const movieDir = path.join(strmRoot, "Movies", "测试电影 (2020)");
    const { fetchImpl } = fakeImageFetch();

    const summary = await downloadMediaArtwork({
      strmRoot,
      mediaDir: movieDir,
      metadata: createArtworkMetadata("movie"),
      options: {
        banner: true,
        disc: true,
        extraFanartCount: 2,
        downloadActors: true,
      },
      fetchImpl,
    });

    expect(summary.failedCount).toBe(0);
    expect(summary.downloadedCount).toBe(9); // 4 基础 + banner + disc + fanart1 + fanart2 + 1 演员
    const rootFiles = await readdir(movieDir);
    expect(rootFiles).toContain("banner.jpg");
    expect(rootFiles).toContain("disc.png");
    expect(rootFiles).toContain("fanart1.jpg");
    expect(rootFiles).toContain("fanart2.jpg");
    expect(rootFiles).toContain(".actors");

    const actorFiles = await readdir(path.join(movieDir, ".actors"));
    expect(actorFiles).toEqual([sanitizeActorImageFilename("张颂文 / 测试")]);
  });

  it("已存在且字节数 >0 时跳过不发请求，0 字节文件自动补下，单图失败记告警不阻断其余图片", async () => {
    const strmRoot = await makeTempDir();
    const movieDir = path.join(strmRoot, "Movies", "测试电影");
    await mkdir(movieDir, { recursive: true });
    await writeFile(path.join(movieDir, "poster.jpg"), Buffer.from("EXISTING_POSTER"));
    await writeFile(path.join(movieDir, "thumb.jpg"), Buffer.alloc(0)); // 0 字节损坏文件应自动重下

    const { fetchImpl, requested } = fakeImageFetch({
      failUrls: new Set(["https://img.example.com/fanart.jpg"]),
      htmlUrls: new Set(["https://img.example.com/clearlogo.png"]),
    });

    const summary = await downloadMediaArtwork({
      strmRoot,
      mediaDir: movieDir,
      metadata: createArtworkMetadata("movie"),
      fetchImpl,
    });

    expect(requested).not.toContain("https://img.example.com/poster.jpg");
    expect(await readFile(path.join(movieDir, "poster.jpg"), "utf8")).toBe("EXISTING_POSTER");
    expect(await readFile(path.join(movieDir, "thumb.jpg"), "utf8")).toBe(
      "IMG:https://img.example.com/thumb.jpg",
    );
    expect(summary.downloadedCount).toBe(1);
    expect(summary.skippedCount).toBe(1);
    expect(summary.failedCount).toBe(2);
    expect(summary.warnings.length).toBe(2);
  });

  it("强校验目标路径必须在 strmRoot 内，严厉拦截 .. 与空字节路径穿越", async () => {
    const strmRoot = await makeTempDir();
    const { fetchImpl } = fakeImageFetch();

    expect(() => assertPathWithinStrmRoot(strmRoot, path.join(strmRoot, "..", "evil.jpg"))).toThrow(
      "拒绝越界路径写入",
    );
    expect(() => assertPathWithinStrmRoot(strmRoot, strmRoot)).toThrow("拒绝越界路径写入");
    expect(() => assertPathWithinStrmRoot(strmRoot, path.join(strmRoot, "a\0b.jpg"))).toThrow("空字节");

    await expect(
      downloadMediaArtwork({
        strmRoot,
        mediaDir: path.join(strmRoot, "..", "outside"),
        metadata: createArtworkMetadata("movie"),
        fetchImpl,
      }),
    ).rejects.toThrow("拒绝越界路径写入");

    await expect(
      downloadMediaArtwork({
        strmRoot,
        mediaDir: path.join(strmRoot, "TV", "SafeShow"),
        metadata: createArtworkMetadata("tv"),
        episodeTargets: [
          {
            mediaFilePath: path.join(strmRoot, "..", "escaped.strm"),
            seasonNumber: 1,
            episodeNumber: 1,
          },
        ],
        fetchImpl,
      }),
    ).rejects.toThrow("拒绝越界路径写入");

    // 符号链接 / 目录联接指向 strmRoot 外部时强制拦截
    const outsideDir = await makeTempDir();
    const linkDir = path.join(strmRoot, "EvilLink");
    await symlink(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    await expect(
      downloadMediaArtwork({
        strmRoot,
        mediaDir: linkDir,
        metadata: createArtworkMetadata("movie"),
        fetchImpl,
      }),
    ).rejects.toThrow("拒绝符号链接越界写入");
  });

  it("容错处理异常 concurrency: NaN、extraFanartCount: Infinity，并拒绝非 http/https 图片协议", async () => {
    const strmRoot = await makeTempDir();
    const movieDir = path.join(strmRoot, "Movies", "Boundary");
    const { fetchImpl } = fakeImageFetch();
    const meta = createArtworkMetadata("movie");
    meta.artwork.posterUrl = "file:///etc/passwd";

    const summary = await downloadMediaArtwork({
      strmRoot,
      mediaDir: movieDir,
      metadata: meta,
      concurrency: Number.NaN,
      options: { extraFanartCount: Number.POSITIVE_INFINITY },
      fetchImpl,
    });

    expect(summary.items.find((i) => i.kind === "poster")?.status).toBe("failed");
    expect(summary.items.find((i) => i.kind === "poster")?.warning).toContain("非法图片协议");
    expect(summary.downloadedCount).toBe(3); // fanart + clearlogo + thumb 仍正常完成
  });
});
