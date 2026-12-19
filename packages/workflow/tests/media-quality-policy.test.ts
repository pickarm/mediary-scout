import { describe, expect, it } from "vitest";
import {
  decideSameNameOverwrite,
  detectPtRelease,
  detectSpecialEffectsSubtitle,
  evaluateMediaProtection,
  matchesVideoCompanionSubtitle,
  parseMediaResolution,
} from "../src/library/media-quality-policy.js";

describe("media-quality-policy", () => {
  it("parses resolution ranks accurately and leaves unknown resolutions null", () => {
    expect(parseMediaResolution("Movie.2024.4320p.mkv")).toEqual({ label: "4320p", rank: 5 });
    expect(parseMediaResolution("Movie.2024.2160p.WEB-DL.mkv")).toEqual({ label: "2160p", rank: 4 });
    expect(parseMediaResolution("【尸兄】【07】【WEB】【HEVC 3840x2160p AAC】.mkv")).toEqual({ label: "2160p", rank: 4 });
    expect(parseMediaResolution("[Ash] Show [01] [Ma10p_1440p].mkv")).toEqual({ label: "1440p", rank: 3 });
    expect(parseMediaResolution("Show - S01E01 - 1080p.BluRay.mkv")).toEqual({ label: "1080p", rank: 2 });
    expect(parseMediaResolution("Show - S01E01 - 720p.WEB-DL.mkv")).toEqual({ label: "720p", rank: 1 });
    expect(parseMediaResolution("Show - S01E01 - 480p.mkv")).toEqual({ label: "480p", rank: 0 });
    expect(parseMediaResolution("Show - S01E01.mkv")).toBeNull();
  });

  it("detects PT release groups and explicit PT tags without false positives", () => {
    expect(detectPtRelease(["Dune.2024.2160p.BluRay.REMUX-CHD.mkv"]).matched).toBe(true);
    expect(detectPtRelease(["Show.S01E01.1080p.BluRay-FRDS.mkv"]).label).toContain("FRDS");
    expect(detectPtRelease(["[VCB-Studio] Tokyo Ghoul [01].mkv"]).label).toContain("VCB-Studio");
    expect(detectPtRelease(["[DBD-Raws][东京复仇者][01][1080P][BDRip].mkv"]).label).toContain("DBD-Raws");
    expect(detectPtRelease(["/PT站/电影/沙丘.mkv"]).matched).toBe(true);
    expect(detectPtRelease(["Normal.Movie.2024.1080p.WEB-DL.mkv"]).matched).toBe(false);
    expect(detectPtRelease(["Captain.America.2024.1080p.mkv"]).matched).toBe(false);
  });

  it("detects special effects subtitles without misclassifying words containing ass", () => {
    expect(detectSpecialEffectsSubtitle(["[Ash] Kaichou [01] [x265_flac_ass].mkv"]).matched).toBe(true);
    expect(detectSpecialEffectsSubtitle(["Show.CHS&CHT.ASS.mkv"]).matched).toBe(true);
    expect(detectSpecialEffectsSubtitle(["沙丘2.特效字幕.2160p.mkv"]).matched).toBe(true);
    expect(detectSpecialEffectsSubtitle(["Show.S01E01.mkv"], ["Show.S01E01.zh.ass"]).matched).toBe(true);
    expect(detectSpecialEffectsSubtitle(["Assassination Classroom S01E01 1080p.mkv"]).matched).toBe(false);
    expect(detectSpecialEffectsSubtitle(["Classic.Pass.Mass.1080p.mkv"]).matched).toBe(false);
    expect(detectSpecialEffectsSubtitle(["Show.S01E01.mkv"], ["Show.S01E01.zh.srt"]).matched).toBe(false);
  });

  it("decides same-name overwrite strictly across all four policy branches", () => {
    const protectedDecision = decideSameNameOverwrite({
      existingNames: ["Show.S01E01.1080p.mkv", "[DBD-Raws][Show][01][1080P].mkv"],
      existingSizeBytes: 500_000_000,
      incomingSizeBytes: 2_000_000_000,
      supportsDelete: true,
    });
    expect(protectedDecision.action).toBe("keep_existing");
    if (protectedDecision.action === "keep_existing") {
      expect(protectedDecision.protected).toBe(true);
      expect(protectedDecision.reason).toContain("DBD-Raws");
    }

    const overwriteDecision = decideSameNameOverwrite({
      existingNames: ["Show - S01E01 - 1080p.WEB-DL.mkv"],
      existingSizeBytes: 500_000_000,
      incomingSizeBytes: 1_200_000_000,
      supportsDelete: true,
    });
    expect(overwriteDecision.action).toBe("overwrite");

    const keepLargerDecision = decideSameNameOverwrite({
      existingNames: ["Show - S01E01 - 1080p.WEB-DL.mkv"],
      existingSizeBytes: 1_200_000_000,
      incomingSizeBytes: 1_200_000_000,
      supportsDelete: true,
    });
    expect(keepLargerDecision.action).toBe("keep_existing");
    if (keepLargerDecision.action === "keep_existing") {
      expect(keepLargerDecision.protected).toBe(false);
    }

    const conflictDecision = decideSameNameOverwrite({
      existingNames: ["Show - S01E01 - 1080p.WEB-DL.mkv"],
      existingSizeBytes: null,
      incomingSizeBytes: 1_200_000_000,
      supportsDelete: true,
    });
    expect(conflictDecision.action).toBe("conflict");

    const noDeleteDecision = decideSameNameOverwrite({
      existingNames: ["Show - S01E01 - 1080p.WEB-DL.mkv"],
      existingSizeBytes: 500_000_000,
      incomingSizeBytes: 1_200_000_000,
      supportsDelete: false,
    });
    expect(noDeleteDecision.action).toBe("conflict");
  });

  it("matches companion subtitles strictly by video stem", () => {
    expect(matchesVideoCompanionSubtitle("沙丘2 (2024).mkv", "沙丘2 (2024).zh-Hans.ass")).toBe(true);
    expect(matchesVideoCompanionSubtitle("Show - S01E01.mkv", "Show - S01E010.zh.ass")).toBe(false);
    expect(evaluateMediaProtection({ names: ["Normal.mkv"], companionSubtitleNames: ["Normal.sc.ass"] }).hasSpecialSubtitle).toBe(true);
  });
});
