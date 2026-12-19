import type { Pool } from "pg";
import {
  evaluateMediaProtection,
  isCompanionSubtitleName,
  matchesVideoCompanionSubtitle,
  parseMediaResolution,
} from "./media-quality-policy.js";
import type { OrganizationScope } from "./organizer.js";

export interface QualityDuplicateSubtitleFile {
  readonly fileId: string;
  readonly parentDirectoryId: string;
  readonly name: string;
  readonly sizeBytes: number | null;
}

export interface QualityDuplicateFileItem {
  readonly fileId: string;
  readonly parentDirectoryId: string;
  readonly name: string;
  readonly path: string;
  readonly sizeBytes: number | null;
  readonly resolution: string;
  readonly resolutionRank: number;
  readonly protected: boolean;
  readonly isPt: boolean;
  readonly hasSpecialSubtitle: boolean;
  readonly protectionReasons: string[];
  readonly companionSubtitles: QualityDuplicateSubtitleFile[];
}

export interface QualityDuplicateGroup {
  readonly groupKey: string;
  readonly mediaTitleId: string;
  readonly trackedSeasonId: string;
  readonly mediaType: "movie" | "tv" | "anime";
  readonly tmdbId: number;
  readonly title: string;
  readonly year: number | null;
  readonly seasonNumber: number | null;
  readonly episodeCode: string | null;
  readonly bestResolution: string;
  readonly bestResolutionRank: number;
  readonly bestFiles: QualityDuplicateFileItem[];
  readonly redundantFiles: QualityDuplicateFileItem[];
}

export interface QualityDuplicateReport {
  readonly groups: QualityDuplicateGroup[];
  readonly summary: {
    readonly groupCount: number;
    readonly redundantFileCount: number;
    readonly protectedFileCount: number;
    readonly reclaimableBytes: number;
  };
}

export interface SafeQualityDuplicateDeletePlan {
  readonly videos: Array<{
    readonly fileId: string;
    readonly parentDirectoryId: string;
    readonly name: string;
    readonly sizeBytes: number | null;
  }>;
  readonly subtitles: Array<{
    readonly fileId: string;
    readonly parentDirectoryId: string;
    readonly name: string;
    readonly sizeBytes: number | null;
  }>;
  readonly rejected: Array<{
    readonly fileId: string;
    readonly reason: string;
  }>;
  readonly reclaimedBytes: number;
}

interface BindingRow {
  file_id: string;
  parent_directory_id: string;
  media_title_id: string;
  tracked_season_id: string;
  media_type: "movie" | "tv" | "anime";
  tmdb_id: number;
  episode_codes: unknown;
  size_bytes: string | number | null;
  quality: string | null;
  title_name: string | null;
  title_year: string | number | null;
  season_number: string | number | null;
  scan_name: string | null;
  scan_path: string | null;
  scan_size_bytes: string | number | null;
  organized_name: string | null;
  organized_path: string | null;
  op_original_name: string | null;
}

interface ScanSubtitleRow {
  file_id: string;
  parent_directory_id: string;
  name: string;
  size_bytes: string | number | null;
}

function toFiniteNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function toEpisodeCodes(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  }
  return [];
}

function leafName(pathOrName: string): string {
  return pathOrName.split(/[\\/]/).at(-1) ?? pathOrName;
}

/**
 * 扫描当前账号与网盘下已有库绑定，找出同一电影或同一单集同时存在更高分辨率版本与低分辨率副本的分组。
 * 多集打包视频不参与自动去重建议；未知分辨率文件不参与自动去重建议；命中 PT 或特效字幕的文件会标记保护。
 */
export async function detectQualityDuplicates(
  pool: Pool,
  scope: OrganizationScope,
): Promise<QualityDuplicateReport> {
  const bindingsResult = await pool.query<BindingRow>(
    `SELECT b.file_id,
            b.parent_directory_id,
            b.media_title_id,
            b.tracked_season_id,
            b.media_type,
            b.tmdb_id,
            b.episode_codes,
            b.size_bytes,
            b.quality,
            t.payload->>'title' AS title_name,
            t.payload->>'year' AS title_year,
            ts.payload->>'seasonNumber' AS season_number,
            sf.name AS scan_name,
            sf.path AS scan_path,
            sf.size_bytes AS scan_size_bytes,
            NULL::text AS organized_name,
            NULL::text AS organized_path,
            NULL::text AS op_original_name
       FROM library_file_bindings b
       LEFT JOIN media_titles t ON t.id = b.media_title_id
       LEFT JOIN tracked_seasons ts ON ts.id = b.tracked_season_id
       LEFT JOIN library_scan_files sf
         ON sf.account_id = b.account_id
        AND sf.connected_storage_id = b.connected_storage_id
        AND sf.file_id = b.file_id
      WHERE b.account_id = $1
        AND b.connected_storage_id = $2`,
    [scope.accountId, scope.connectedStorageId],
  );

  if (bindingsResult.rows.length === 0) {
    return {
      groups: [],
      summary: { groupCount: 0, redundantFileCount: 0, protectedFileCount: 0, reclaimableBytes: 0 },
    };
  }

  const allFileIds = [...new Set(bindingsResult.rows.map((row) => row.file_id))];
  const allParentIds = [...new Set(bindingsResult.rows.map((row) => row.parent_directory_id))];

  const [orgIndexRows, opOrigRows, subtitleRows] = await Promise.all([
    pool
      .query<{ file_id: string; organized_name: string; organized_relative_path: string }>(
        `SELECT file_id, organized_name, organized_relative_path
           FROM library_organized_index
          WHERE account_id = $1
            AND connected_storage_id = $2
            AND file_id = ANY($3::text[])`,
        [scope.accountId, scope.connectedStorageId, allFileIds],
      )
      .catch(() => ({ rows: [] as Array<{ file_id: string; organized_name: string; organized_relative_path: string }> })),
    pool
      .query<{ file_id: string; original_name: string }>(
        `SELECT DISTINCT ON (file_id) file_id, original_name
           FROM library_organization_operations
          WHERE account_id = $1
            AND connected_storage_id = $2
            AND file_id = ANY($3::text[])
          ORDER BY file_id, updated_at DESC, operation_id DESC`,
        [scope.accountId, scope.connectedStorageId, allFileIds],
      )
      .catch(() => ({ rows: [] as Array<{ file_id: string; original_name: string }> })),
    pool
      .query<ScanSubtitleRow>(
        `SELECT file_id, parent_directory_id, name, size_bytes
           FROM library_scan_files
          WHERE account_id = $1
            AND connected_storage_id = $2
            AND parent_directory_id = ANY($3::text[])
            AND is_directory = false`,
        [scope.accountId, scope.connectedStorageId, allParentIds],
      )
      .catch(() => ({ rows: [] as ScanSubtitleRow[] })),
  ]);

  const orgIndexMap = new Map(orgIndexRows.rows.map((row) => [row.file_id, row]));
  const opOrigMap = new Map(opOrigRows.rows.map((row) => [row.file_id, row.original_name]));
  const subtitlesByDir = new Map<string, ScanSubtitleRow[]>();
  for (const row of subtitleRows.rows) {
    if (!isCompanionSubtitleName(row.name)) continue;
    const list = subtitlesByDir.get(row.parent_directory_id) ?? [];
    list.push(row);
    subtitlesByDir.set(row.parent_directory_id, list);
  }

  const rawGroups = new Map<string, BindingRow[]>();
  for (const row of bindingsResult.rows) {
    const codes = toEpisodeCodes(row.episode_codes);
    if (row.media_type === "movie") {
      const key = `movie:${row.media_title_id}`;
      const list = rawGroups.get(key) ?? [];
      list.push(row);
      rawGroups.set(key, list);
    } else if (codes.length === 1) {
      const key = `ep:${row.media_title_id}:${row.tracked_season_id}:${codes[0]}`;
      const list = rawGroups.get(key) ?? [];
      list.push(row);
      rawGroups.set(key, list);
    }
  }

  const groups: QualityDuplicateGroup[] = [];
  let redundantFileCount = 0;
  let protectedFileCount = 0;
  let reclaimableBytes = 0;

  for (const [groupKey, rows] of rawGroups) {
    if (rows.length < 2) continue;

    const evaluated = rows.map((row) => {
      const idx = orgIndexMap.get(row.file_id);
      const opOriginal = opOrigMap.get(row.file_id) ?? null;
      const displayName = idx?.organized_name || row.scan_name || opOriginal || row.file_id;
      const displayPath = idx?.organized_relative_path || row.scan_path || displayName;
      const sizeBytes = toFiniteNumber(row.scan_size_bytes) ?? toFiniteNumber(row.size_bytes);
      const nameEvidence = [...new Set(
        [idx?.organized_name, idx?.organized_relative_path, row.scan_name, row.scan_path, opOriginal].filter(
          (item): item is string => typeof item === "string" && item.trim().length > 0,
        ),
      )];

      const resolutionInfo =
        parseMediaResolution(displayName)
        ?? (opOriginal ? parseMediaResolution(opOriginal) : null)
        ?? (row.quality ? parseMediaResolution(row.quality) : null)
        ?? (row.scan_name ? parseMediaResolution(row.scan_name) : null);

      return {
        row,
        displayName,
        displayPath,
        sizeBytes,
        nameEvidence,
        resolution: resolutionInfo?.label ?? "未知",
        resolutionRank: resolutionInfo?.rank ?? -1,
      };
    });

    const knownRanks = evaluated.map((item) => item.resolutionRank).filter((rank) => rank >= 0);
    if (knownRanks.length === 0) continue;
    const maxRank = Math.max(...knownRanks);
    const hasLower = evaluated.some((item) => item.resolutionRank >= 0 && item.resolutionRank < maxRank);
    if (!hasLower) continue;

    const bestRaw = evaluated.filter((item) => item.resolutionRank === maxRank);
    const redundantRaw = evaluated.filter((item) => item.resolutionRank >= 0 && item.resolutionRank < maxRank);
    if (bestRaw.length === 0 || redundantRaw.length === 0) continue;

    const allDirFileNames = (dirId: string) => subtitlesByDir.get(dirId) ?? [];

    const toFileItem = (
      item: (typeof evaluated)[number],
      otherKeptItems: readonly (typeof evaluated)[number][],
    ): QualityDuplicateFileItem => {
      const dirSubs = allDirFileNames(item.row.parent_directory_id);
      const matchedSubs = dirSubs.filter((sub) => {
        if (!matchesVideoCompanionSubtitle(item.displayName, sub.name)) return false;
        // 避免误删同时属于同目录最高分辨率保留视频的共享外挂字幕
        return !otherKeptItems.some(
          (kept) =>
            kept.row.parent_directory_id === sub.parent_directory_id
            && matchesVideoCompanionSubtitle(kept.displayName, sub.name),
        );
      });
      const protection = evaluateMediaProtection({
        names: item.nameEvidence,
        companionSubtitleNames: matchedSubs.map((sub) => leafName(sub.name)),
      });
      return {
        fileId: item.row.file_id,
        parentDirectoryId: item.row.parent_directory_id,
        name: item.displayName,
        path: item.displayPath,
        sizeBytes: item.sizeBytes,
        resolution: item.resolution,
        resolutionRank: item.resolutionRank,
        protected: protection.protected,
        isPt: protection.isPt,
        hasSpecialSubtitle: protection.hasSpecialSubtitle,
        protectionReasons: protection.reasons,
        companionSubtitles: matchedSubs.map((sub) => ({
          fileId: sub.file_id,
          parentDirectoryId: sub.parent_directory_id,
          name: sub.name,
          sizeBytes: toFiniteNumber(sub.size_bytes),
        })),
      };
    };

    const bestFiles = bestRaw
      .map((item) => toFileItem(item, []))
      .sort((a, b) => (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1));
    const redundantFiles = redundantRaw
      .map((item) => toFileItem(item, bestRaw))
      .sort((a, b) => b.resolutionRank - a.resolutionRank || (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1));

    const first = rows[0]!;
    const codes = toEpisodeCodes(first.episode_codes);
    const parsedYear = toFiniteNumber(first.title_year);
    const parsedSeason = toFiniteNumber(first.season_number);

    redundantFileCount += redundantFiles.length;
    for (const file of redundantFiles) {
      if (file.protected) protectedFileCount += 1;
      reclaimableBytes += file.sizeBytes ?? 0;
    }

    groups.push({
      groupKey,
      mediaTitleId: first.media_title_id,
      trackedSeasonId: first.tracked_season_id,
      mediaType: first.media_type,
      tmdbId: first.tmdb_id,
      title: first.title_name?.trim() || `TMDB ${first.tmdb_id}`,
      year: parsedYear,
      seasonNumber: first.media_type === "movie" ? null : parsedSeason,
      episodeCode: first.media_type === "movie" ? null : codes[0] ?? null,
      bestResolution: bestFiles[0]!.resolution,
      bestResolutionRank: maxRank,
      bestFiles,
      redundantFiles,
    });
  }

  groups.sort((a, b) => {
    const titleCmp = a.title.localeCompare(b.title, "zh-CN");
    if (titleCmp !== 0) return titleCmp;
    return (a.episodeCode ?? "").localeCompare(b.episodeCode ?? "", "en-US");
  });

  return {
    groups,
    summary: {
      groupCount: groups.length,
      redundantFileCount,
      protectedFileCount,
      reclaimableBytes,
    },
  };
}

/**
 * 确认删除前执行纯函数白名单与保底保留校验：
 * - 只能删除当前检测报告中标记为 redundantFiles 的文件；
 * - 严禁删除任何 bestFiles 或未在报告中出现的任意 fileId；
 * - 每个分组至少保留 1 个最高分辨率视频。
 */
export function planSafeQualityDuplicateDeletion(
  report: QualityDuplicateReport,
  requestedFileIds: readonly string[],
  includeCompanionSubtitles: boolean,
): SafeQualityDuplicateDeletePlan {
  const uniqueRequested = [...new Set(requestedFileIds.map((id) => id.trim()).filter(Boolean))];
  const redundantIndex = new Map<string, { group: QualityDuplicateGroup; item: QualityDuplicateFileItem }>();
  const bestIds = new Set<string>();

  for (const group of report.groups) {
    for (const best of group.bestFiles) bestIds.add(best.fileId);
    for (const item of group.redundantFiles) {
      redundantIndex.set(item.fileId, { group, item });
    }
  }

  const videos: SafeQualityDuplicateDeletePlan["videos"][number][] = [];
  const subtitleMap = new Map<string, SafeQualityDuplicateDeletePlan["subtitles"][number]>();
  const rejected: SafeQualityDuplicateDeletePlan["rejected"][number][] = [];
  let reclaimedBytes = 0;

  for (const fileId of uniqueRequested) {
    if (bestIds.has(fileId)) {
      rejected.push({ fileId, reason: "拒绝删除分组内的最高分辨率保留文件。" });
      continue;
    }
    const entry = redundantIndex.get(fileId);
    if (!entry) {
      rejected.push({ fileId, reason: "文件不在当前低分辨率冗余清单中（可能已被处理或画质已变更）。" });
      continue;
    }
    if (entry.group.bestFiles.length < 1) {
      rejected.push({ fileId, reason: "该分组缺少可保留的最高分辨率版本，已拒绝删除。" });
      continue;
    }
    videos.push({
      fileId: entry.item.fileId,
      parentDirectoryId: entry.item.parentDirectoryId,
      name: entry.item.name,
      sizeBytes: entry.item.sizeBytes,
    });
    reclaimedBytes += entry.item.sizeBytes ?? 0;
    if (includeCompanionSubtitles) {
      for (const sub of entry.item.companionSubtitles) {
        if (!bestIds.has(sub.fileId)) {
          subtitleMap.set(sub.fileId, {
            fileId: sub.fileId,
            parentDirectoryId: sub.parentDirectoryId,
            name: sub.name,
            sizeBytes: sub.sizeBytes,
          });
        }
      }
    }
  }

  const subtitles = [...subtitleMap.values()];
  for (const sub of subtitles) {
    reclaimedBytes += sub.sizeBytes ?? 0;
  }

  return { videos, subtitles, rejected, reclaimedBytes };
}
