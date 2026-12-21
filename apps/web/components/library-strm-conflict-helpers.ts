import type { StrmConflictRecord, StrmConflictSide } from "./library-strm-client";

const RES_2160_RE = /(?:^|[^a-z0-9])(2160p|4k|uhd)(?:$|[^a-z0-9])/;
const RES_1080_RE = /(?:^|[^a-z0-9])(1080p|1080i|fhd)(?:$|[^a-z0-9])/;
const RES_720_RE = /(?:^|[^a-z0-9])(720p|hd)(?:$|[^a-z0-9])/;
const RES_SD_RE = /(?:^|[^a-z0-9])(576p|480p|sd)(?:$|[^a-z0-9])/;

const SRC_REMUX_RE = /(?:^|[^a-z0-9])remux(?:$|[^a-z0-9])/;
const SRC_BLURAY_RE = /(?:^|[^a-z0-9])(bluray|blu-ray|bdrip|bdmv)(?:$|[^a-z0-9])/;
const SRC_WEBDL_RE = /(?:^|[^a-z0-9])web-?dl(?:$|[^a-z0-9])/;
const SRC_WEBRIP_RE = /(?:^|[^a-z0-9])webrip(?:$|[^a-z0-9])/;
const SRC_HDTV_RE = /(?:^|[^a-z0-9])hdtv(?:$|[^a-z0-9])/;

const DYNAMIC_RANGE_RE = /(?:^|[^a-z0-9])(dv|dovi|dolby[\s._-]*vision|hdr10\+?|hdr)(?:$|[^a-z0-9])/;

/** 根据文件名与画质标签评估单侧版本的画质得分，用于跨盘冲突智能留优。 */
export function scoreConflictSideQuality(
  side: Pick<StrmConflictSide, "fileName" | "qualityTag" | "fileSizeBytes">,
): number {
  const haystack = `${side.qualityTag ?? ""} ${side.fileName ?? ""}`.toLowerCase();

  let resolutionScore = 0;
  if (RES_2160_RE.test(haystack)) resolutionScore = 400;
  else if (RES_1080_RE.test(haystack)) resolutionScore = 300;
  else if (RES_720_RE.test(haystack)) resolutionScore = 200;
  else if (RES_SD_RE.test(haystack)) resolutionScore = 100;

  let sourceScore = 0;
  if (SRC_REMUX_RE.test(haystack)) sourceScore = 40;
  else if (SRC_BLURAY_RE.test(haystack)) sourceScore = 30;
  else if (SRC_WEBDL_RE.test(haystack)) sourceScore = 20;
  else if (SRC_WEBRIP_RE.test(haystack)) sourceScore = 15;
  else if (SRC_HDTV_RE.test(haystack)) sourceScore = 10;

  const dynamicRangeScore = DYNAMIC_RANGE_RE.test(haystack) ? 5 : 0;

  return resolutionScore + sourceScore + dynamicRangeScore;
}

/**
 * 比较跨盘撞车双方的画质与体积，推荐应该保留哪一版。
 * 分数相同时若体积相差超过 5% 则保留更大的一版；仍持平默认保留已有版本。
 */
export function pickBetterConflictResolution(
  conflict: Pick<StrmConflictRecord, "existingSide" | "incomingSide">,
): "keep_existing" | "keep_incoming" {
  const existingScore = scoreConflictSideQuality(conflict.existingSide);
  const incomingScore = scoreConflictSideQuality(conflict.incomingSide);

  if (incomingScore > existingScore) return "keep_incoming";
  if (existingScore > incomingScore) return "keep_existing";

  const existingSize = conflict.existingSide.fileSizeBytes ?? 0;
  const incomingSize = conflict.incomingSide.fileSizeBytes ?? 0;
  if (existingSize > 0 && incomingSize > 0) {
    const maxSize = Math.max(existingSize, incomingSize);
    if (incomingSize > existingSize && (incomingSize - existingSize) / maxSize > 0.05) {
      return "keep_incoming";
    }
    if (existingSize > incomingSize && (existingSize - incomingSize) / maxSize > 0.05) {
      return "keep_existing";
    }
  }

  return "keep_existing";
}
