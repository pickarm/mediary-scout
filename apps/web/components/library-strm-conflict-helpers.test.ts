import { describe, expect, it } from "vitest";
import {
  pickBetterConflictResolution,
  scoreConflictSideQuality,
} from "./library-strm-conflict-helpers";
import type { StrmConflictSide } from "./library-strm-client";

function makeSide(
  overrides: Partial<StrmConflictSide> & { fileName: string },
): StrmConflictSide {
  return {
    connectedStorageId: "st_1",
    storageLabel: "测试网盘",
    mappingId: "map_1",
    remoteFileId: "fid_1",
    remotePath: "/movies/" + overrides.fileName,
    openlistPath: "/movies/" + overrides.fileName,
    fileSizeBytes: 10 * 1024 ** 3,
    qualityTag: null,
    ...overrides,
  };
}

describe("library-strm-conflict-helpers", () => {
  it("4K 版本得分高于 1080p 版本", () => {
    const existing = makeSide({ fileName: "Movie.2024.1080p.BluRay.x264.mkv", fileSizeBytes: 20 * 1024 ** 3 });
    const incoming = makeSide({ fileName: "Movie.2024.2160p.WEB-DL.mkv", fileSizeBytes: 12 * 1024 ** 3 });

    expect(scoreConflictSideQuality(incoming)).toBeGreaterThan(scoreConflictSideQuality(existing));
    expect(pickBetterConflictResolution({ existingSide: existing, incomingSide: incoming })).toBe("keep_incoming");
  });

  it("同分辨率下 REMUX 优先于 WEB-DL，杜比视界/HDR 加分生效", () => {
    const webdl = makeSide({ fileName: "Dune.2024.2160p.WEB-DL.mkv" });
    const remux = makeSide({ fileName: "Dune.2024.2160p.REMUX.DV.HDR10.mkv" });
    const webdlHdr = makeSide({ fileName: "Dune.2024.2160p.WEB-DL.Dolby Vision.mkv" });

    expect(scoreConflictSideQuality(remux)).toBeGreaterThan(scoreConflictSideQuality(webdl));
    expect(scoreConflictSideQuality(webdlHdr)).toBeGreaterThan(scoreConflictSideQuality(webdl));
    expect(pickBetterConflictResolution({ existingSide: webdl, incomingSide: remux })).toBe("keep_incoming");
    expect(pickBetterConflictResolution({ existingSide: remux, incomingSide: webdl })).toBe("keep_existing");
  });

  it("同规格且体积相差超过 5% 时优先保留体积更大的版本", () => {
    const smaller = makeSide({ fileName: "Show.S01E01.1080p.WEB-DL.mkv", fileSizeBytes: 2.0 * 1024 ** 3 });
    const larger = makeSide({ fileName: "Show.S01E01.1080p.WEB-DL.mkv", fileSizeBytes: 2.4 * 1024 ** 3 });

    expect(pickBetterConflictResolution({ existingSide: smaller, incomingSide: larger })).toBe("keep_incoming");
    expect(pickBetterConflictResolution({ existingSide: larger, incomingSide: smaller })).toBe("keep_existing");
  });

  it("画质得分与体积接近（相差不超过 5%）时默认保留已有版本", () => {
    const existing = makeSide({ fileName: "Film.2025.1080p.BluRay.mkv", fileSizeBytes: 10.0 * 1024 ** 3 });
    const incoming = makeSide({ fileName: "Film.2025.1080p.BluRay.mkv", fileSizeBytes: 10.4 * 1024 ** 3 });

    expect(pickBetterConflictResolution({ existingSide: existing, incomingSide: incoming })).toBe("keep_existing");
  });
});
