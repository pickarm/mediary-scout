import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StrmEngineMapping } from "../src/strm/engine-ports.js";
import {
  areDirectoriesNested,
  assertNonNestedDirectories,
  buildOpenListStrmUrl,
  hasIgnoredStrmPathSegment,
  isIgnoredStrmEntryName,
  isSubtitleFileName,
  mapEmbyPathToLocalRelPath,
  mapLocalRelPathToEmbyPath,
  normalizeOpenListPath,
  replaceVideoExtensionWithStrm,
  resolveSafeStrmPath,
} from "../src/strm/url-builder.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("strm/url-builder", () => {
  describe("buildOpenListStrmUrl", () => {
    it("uses baseUrl + /d/<encoded-segments> by default and encodes Chinese, spaces, brackets, # and ?", () => {
      const url = buildOpenListStrmUrl({
        baseUrl: "http://192.168.1.20:5244/",
        openlistPath: "/115网盘/电影/沙丘 2 [2160p]#HDR?v=1.mkv",
      });
      expect(url).toBe(
        "http://192.168.1.20:5244/d/115%E7%BD%91%E7%9B%98/%E7%94%B5%E5%BD%B1/%E6%B2%99%E4%B8%98%202%20%5B2160p%5D%23HDR%3Fv%3D1.mkv",
      );
    });

    it("supports reverse-proxy baseUrl subpath and raw encoding mode", () => {
      const url = buildOpenListStrmUrl({
        baseUrl: "https://nas.example.com/openlist/",
        openlistPath: "/夸克/沙丘 2 [4K].mkv",
        encodingMode: "raw",
      });
      expect(url).toBe("https://nas.example.com/openlist/d/夸克/沙丘 2 [4K].mkv");
    });

    it("prefers playUrlPrefix when provided and avoids duplicating /d", () => {
      expect(
        buildOpenListStrmUrl({
          baseUrl: "http://openlist:5244",
          playUrlPrefix: "https://play.example.com/d/",
          openlistPath: "/115/Movie.mkv",
        }),
      ).toBe("https://play.example.com/d/115/Movie.mkv");

      expect(
        buildOpenListStrmUrl({
          baseUrl: "http://openlist:5244",
          playUrlPrefix: "https://play.example.com/p",
          openlistPath: "/115/Movie.mkv",
        }),
      ).toBe("https://play.example.com/p/115/Movie.mkv");

      expect(
        buildOpenListStrmUrl({
          baseUrl: "http://openlist:5244",
          playUrlPrefix: "http://192.168.1.99:5244",
          openlistPath: "/115/Movie.mkv",
        }),
      ).toBe("http://192.168.1.99:5244/d/115/Movie.mkv");
    });

    it("appends sign query parameter when present", () => {
      const url = buildOpenListStrmUrl({
        baseUrl: "http://openlist:5244",
        openlistPath: "/115/Dune.mkv",
        sign: "abc123:0",
      });
      expect(url).toBe("http://openlist:5244/d/115/Dune.mkv?sign=abc123%3A0");
    });

    it("preserves query parameters on playUrlPrefix and blocks newline injection in raw mode", () => {
      expect(
        buildOpenListStrmUrl({
          baseUrl: "http://openlist:5244",
          playUrlPrefix: "https://proxy.example.com/d?token=abc",
          openlistPath: "/115/Movie.mkv",
          sign: "sig1",
        }),
      ).toBe("https://proxy.example.com/d/115/Movie.mkv?token=abc&sign=sig1");

      expect(() =>
        buildOpenListStrmUrl({
          baseUrl: "http://openlist:5244",
          openlistPath: "/115/Movie.mkv\nhttp://evil.com/x.mkv",
          encodingMode: "raw",
        }),
      ).toThrow(/换行/);
    });

    it("rejects invalid protocols, embedded credentials, root-only paths and traversal", () => {
      expect(() =>
        buildOpenListStrmUrl({ baseUrl: "ftp://host:5244", openlistPath: "/a.mkv" }),
      ).toThrow();
      expect(() =>
        buildOpenListStrmUrl({ baseUrl: "http://user:pass@host:5244", openlistPath: "/a.mkv" }),
      ).toThrow();
      expect(() =>
        buildOpenListStrmUrl({ baseUrl: "http://host:5244", openlistPath: "/" }),
      ).toThrow();
      expect(() =>
        buildOpenListStrmUrl({ baseUrl: "http://host:5244", openlistPath: "/115/../secret.mkv" }),
      ).toThrow();
    });
  });

  describe("resolveSafeStrmPath", () => {
    it("resolves legitimate nested paths strictly inside strmRoot", () => {
      const root = createTempDir("xunying-strm-root-");
      const resolved = resolveSafeStrmPath(root, "Movies", "沙丘2 (2024)", "沙丘2.strm");
      expect(resolved).toBe(path.join(path.resolve(root), "Movies", "沙丘2 (2024)", "沙丘2.strm"));
    });

    it("blocks parent traversal (..), null bytes, and absolute path injection", () => {
      const root = createTempDir("xunying-strm-safe-");
      expect(() => resolveSafeStrmPath(root, "../escape.strm")).toThrow(/目录穿越/);
      expect(() => resolveSafeStrmPath(root, "Movies/../../escape.strm")).toThrow(/目录穿越/);
      expect(() => resolveSafeStrmPath(root, "Movies\0bad.strm")).toThrow(/空字节/);
      expect(() => resolveSafeStrmPath(root, "/etc/passwd")).toThrow(/绝对路径/);
      expect(() => resolveSafeStrmPath(root, "C:\\Windows\\system.ini")).toThrow(/绝对路径/);
      expect(() => resolveSafeStrmPath(root, "\\\\server\\share\\file.strm")).toThrow(/绝对路径/);
      expect(() => resolveSafeStrmPath(root, "Movies", "film.strm:ads")).toThrow(/冒号/);
    });

    it("blocks symlink or directory junction escaping outside strmRoot", () => {
      const root = createTempDir("xunying-strm-link-root-");
      const outside = createTempDir("xunying-strm-outside-");
      const linkPath = path.join(root, "escape-link");
      fs.symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir");

      expect(() => resolveSafeStrmPath(root, "escape-link", "evil.strm")).toThrow(/符号链接/);
    });
  });

  describe("ignore filters, directory nesting & path translation", () => {
    it("filters @Recycle, #recycle, @eaDir and dot-prefixed hidden entries", () => {
      expect(isIgnoredStrmEntryName("@Recycle")).toBe(true);
      expect(isIgnoredStrmEntryName("#recycle")).toBe(true);
      expect(isIgnoredStrmEntryName("@eaDir")).toBe(true);
      expect(isIgnoredStrmEntryName(".DS_Store")).toBe(true);
      expect(isIgnoredStrmEntryName(".xunying-strm-mount-sentinel")).toBe(true);
      expect(isIgnoredStrmEntryName("沙丘2.mkv")).toBe(false);

      expect(hasIgnoredStrmPathSegment("/Movies/@eaDir/thumb.jpg")).toBe(true);
      expect(hasIgnoredStrmPathSegment("/Movies/.hidden/a.mkv")).toBe(true);
      expect(hasIgnoredStrmPathSegment("/Movies/Dune (2024)/Dune.mkv")).toBe(false);
    });

    it("detects nested or identical directories and rejects them", () => {
      const base = createTempDir("xunying-nest-");
      const child = path.join(base, "sub");
      const sibling = createTempDir("xunying-sibling-");

      expect(areDirectoriesNested(base, base)).toBe(true);
      expect(areDirectoriesNested(base, child)).toBe(true);
      expect(areDirectoriesNested(child, base)).toBe(true);
      expect(areDirectoriesNested(base, sibling)).toBe(false);
      expect(() => assertNonNestedDirectories(base, child)).toThrow(/嵌套/);
    });

    it("recognizes subtitle extensions and replaces video extension with .strm", () => {
      expect(isSubtitleFileName("Dune.zh.srt")).toBe(true);
      expect(isSubtitleFileName("Dune.ass")).toBe(true);
      expect(isSubtitleFileName("Dune.sup")).toBe(true);
      expect(isSubtitleFileName("Dune.mkv")).toBe(false);
      expect(replaceVideoExtensionWithStrm("Dune.2024.2160p.mkv")).toBe("Dune.2024.2160p.strm");
      expect(normalizeOpenListPath("\\115\\Movies//Dune.mkv/")).toBe("/115/Movies/Dune.mkv");
    });

    it("maps paths cleanly between Emby prefixes and local STRM subpaths using longest prefix", () => {
      const mappings: StrmEngineMapping[] = [
        {
          id: "m_root",
          accountId: "acct_default",
          connectedStorageId: "s1",
          storageLabel: "115",
          remoteRootId: "0",
          remoteRootPath: "/media",
          openlistPath: "/115/media",
          localSubpath: "All",
          embyPathPrefix: "/media",
          mediaKind: "mixed",
          copySubtitles: true,
          uploadScrapedToCloud: false,
          enabled: true,
        },
        {
          id: "m_movies",
          accountId: "acct_default",
          connectedStorageId: "s2",
          storageLabel: "夸克",
          remoteRootId: "0",
          remoteRootPath: "/movies",
          openlistPath: "/quark/movies",
          localSubpath: "Movies",
          embyPathPrefix: "/media/movies",
          mediaKind: "movie",
          copySubtitles: true,
          uploadScrapedToCloud: false,
          enabled: true,
        },
      ];

      const matched = mapEmbyPathToLocalRelPath("/media/movies/Dune (2024)/Dune.strm", mappings);
      expect(matched?.mapping.id).toBe("m_movies");
      expect(matched?.localRelPath).toBe("Movies/Dune (2024)/Dune.strm");

      // 确保 /media/movies 不会误匹配 /media/movies2
      const matched2 = mapEmbyPathToLocalRelPath("/media/movies2/Other.strm", mappings);
      expect(matched2?.mapping.id).toBe("m_root");
      expect(matched2?.localRelPath).toBe("All/movies2/Other.strm");

      // 拦截含目录穿越或控制字符的 Emby 路径
      expect(mapEmbyPathToLocalRelPath("/media/movies/A/../Keep/Keep.strm", mappings)).toBeNull();
      expect(mapEmbyPathToLocalRelPath("/media/movies/A\0.strm", mappings)).toBeNull();

      expect(mapLocalRelPathToEmbyPath("Movies/Dune (2024)/Dune.strm", mappings[1]!)).toBe(
        "/media/movies/Dune (2024)/Dune.strm",
      );
    });
  });
});
