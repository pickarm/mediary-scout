/**
 * Emby / Jellyfin 真实库存缺集差集计算与画质洗版基线评估引擎。
 *
 * - 缺集计算：严禁使用 Emby `/Shows/Missing`；直接用真实单集集合与 TMDB 已播出集号求差集；
 * - 播出缓冲天数（默认 2 天）、整季缺失开关（默认关）、签名去重、单轮入队上限；
 * - 画质洗版：低于目标最低分辨率时生成按电影/按季的升级候选；命中 PT 或 ASS/SSA 特效字幕时
 *   强制标记 `protected = true` 且 `allowAutoDeleteOld = false`，绝不误删受保护文件。
 */

import { createHash } from "node:crypto";
import {
  resolutionLabelForRank,
  type MediaServerAuditConfig,
  type MediaServerAuditKind,
  type MediaServerInventorySnapshot,
  type MissingSeasonFinding,
  type QualityUpgradeFinding,
} from "./types.js";

export interface TmdbSeasonEpisodeFact {
  episodeNumber: number;
  airDate: string | null;
}

export interface TmdbSeasonFact {
  seasonNumber: number;
  episodes: TmdbSeasonEpisodeFact[];
}

export interface MediaServerAuditExistingState {
  signature: string;
  status: "pending" | "enqueued" | "skipped" | "failed";
  lastWorkflowRunId?: string | null;
  note?: string | null;
}

export interface EvaluateMediaServerAuditInput {
  config: MediaServerAuditConfig;
  inventories: readonly MediaServerInventorySnapshot[];
  fetchTvSeasons: (tmdbId: number) => Promise<TmdbSeasonFact[]>;
  existingStates?: ReadonlyMap<string, MediaServerAuditExistingState>;
  now?: Date;
}

export interface EvaluateMediaServerAuditResult {
  serversScanned: MediaServerAuditKind[];
  seriesScanned: number;
  episodesScanned: number;
  moviesScanned: number;
  missingFindings: MissingSeasonFinding[];
  upgradeFindings: QualityUpgradeFinding[];
  suggestedMissingQueue: MissingSeasonFinding[];
  suggestedUpgradeQueue: QualityUpgradeFinding[];
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

function pad2(value: number): string {
  return String(Math.trunc(value)).padStart(2, "0");
}

function parseAirDateMs(airDate: string | null | undefined): number | null {
  if (!airDate || !airDate.trim()) return null;
  const trimmed = airDate.trim();
  const matched = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
  if (!matched) return null;
  const ms = Date.parse(`${matched[1]}-${matched[2]}-${matched[3]}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

export function buildMissingItemKey(
  serverKind: MediaServerAuditKind,
  tmdbId: number,
  seasonNumber: number,
): string {
  return `${serverKind}:missing:tv:${tmdbId}:S${pad2(seasonNumber)}`;
}

export function buildUpgradeItemKey(
  serverKind: MediaServerAuditKind,
  mediaType: "movie" | "tv",
  tmdbId: number,
  seasonNumber: number | null,
): string {
  if (mediaType === "movie") {
    return `${serverKind}:upgrade:movie:${tmdbId}`;
  }
  return `${serverKind}:upgrade:tv:${tmdbId}:S${pad2(seasonNumber ?? 1)}`;
}

export async function evaluateMediaServerAudit(
  input: EvaluateMediaServerAuditInput,
): Promise<EvaluateMediaServerAuditResult> {
  const { config, inventories, fetchTvSeasons } = input;
  const existingStates = input.existingStates ?? new Map<string, MediaServerAuditExistingState>();
  const nowMs = (input.now ?? new Date()).getTime();
  const cutoffMs = nowMs - Math.max(0, config.airDateBufferDays) * 86_400_000;

  const tmdbCache = new Map<number, TmdbSeasonFact[]>();
  const loadSeasons = async (tmdbId: number): Promise<TmdbSeasonFact[]> => {
    const hit = tmdbCache.get(tmdbId);
    if (hit) return hit;
    const loaded = await fetchTvSeasons(tmdbId);
    tmdbCache.set(tmdbId, loaded);
    return loaded;
  };

  const missingFindings: MissingSeasonFinding[] = [];
  const upgradeFindings: QualityUpgradeFinding[] = [];
  const serversScanned: MediaServerAuditKind[] = [];
  let seriesScanned = 0;
  let episodesScanned = 0;
  let moviesScanned = 0;

  for (const inv of inventories) {
    if (!serversScanned.includes(inv.serverKind)) {
      serversScanned.push(inv.serverKind);
    }
    seriesScanned += inv.seriesCount;
    episodesScanned += inv.episodeCount;
    moviesScanned += inv.movieCount;

    for (const show of inv.series) {
      // 按季整理真实存在的单集
      const presentBySeason = new Map<number, typeof show.episodes>();
      for (const ep of show.episodes) {
        if (!config.includeSpecials && ep.seasonNumber === 0) continue;
        const list = presentBySeason.get(ep.seasonNumber) ?? [];
        list.push(ep);
        presentBySeason.set(ep.seasonNumber, list);
      }

      // 1. TMDB 已播出集与真实库存求差集
      let tmdbSeasons: TmdbSeasonFact[] = [];
      try {
        tmdbSeasons = await loadSeasons(show.tmdbId);
      } catch {
        tmdbSeasons = [];
      }

      for (const seasonFact of tmdbSeasons) {
        if (!config.includeSpecials && seasonFact.seasonNumber === 0) continue;
        if (seasonFact.seasonNumber < 0) continue;

        const airedEpisodes = [...new Set(
          seasonFact.episodes
            .filter((ep) => {
              if (!Number.isInteger(ep.episodeNumber) || ep.episodeNumber <= 0) return false;
              const airMs = parseAirDateMs(ep.airDate);
              return airMs !== null && airMs <= cutoffMs;
            })
            .map((ep) => ep.episodeNumber),
        )].sort((a, b) => a - b);

        if (airedEpisodes.length === 0) continue;

        const presentEntries = presentBySeason.get(seasonFact.seasonNumber) ?? [];
        const presentSet = new Set(presentEntries.map((ep) => ep.episodeNumber));
        const presentEpisodes = airedEpisodes.filter((ep) => presentSet.has(ep));
        const missingEpisodes = airedEpisodes.filter((ep) => !presentSet.has(ep));

        if (missingEpisodes.length === 0) continue;

        const isFullSeasonMissing = presentEntries.length === 0;
        const itemKey = buildMissingItemKey(inv.serverKind, show.tmdbId, seasonFact.seasonNumber);
        const signature = sha256Hex(
          `${itemKey}:${airedEpisodes.join(",")}`,
        );
        const prior = existingStates.get(itemKey);
        const alreadyProcessed = Boolean(
          prior && prior.signature === signature && prior.status === "enqueued",
        );
        const eligibleForAutoEnqueue =
          !alreadyProcessed && (!isFullSeasonMissing || config.includeFullSeasonMissing);

        missingFindings.push({
          itemKey,
          serverKind: inv.serverKind,
          mediaType: "tv",
          tmdbId: show.tmdbId,
          title: show.title,
          year: show.year,
          seasonNumber: seasonFact.seasonNumber,
          airedEpisodes,
          presentEpisodes,
          missingEpisodes,
          isFullSeasonMissing,
          signature,
          alreadyProcessed,
          eligibleForAutoEnqueue,
          status: alreadyProcessed ? "enqueued" : "pending",
          lastWorkflowRunId: prior?.lastWorkflowRunId ?? null,
          note: isFullSeasonMissing && !config.includeFullSeasonMissing
            ? "整季缺失（默认仅记录，可在设置中开启整季自动补齐）"
            : prior?.note ?? null,
        });
      }

      // 2. 剧集画质洗版基线检测
      if (config.upgradeEnabled) {
        const sortedSeasons = [...presentBySeason.keys()].sort((a, b) => a - b);
        for (const seasonNumber of sortedSeasons) {
          const entries = presentBySeason.get(seasonNumber) ?? [];
          const lowQuality = entries.filter(
            (ep) => ep.quality.resolutionRank > 0 && ep.quality.resolutionRank < config.upgradeTargetMinRank,
          );
          if (lowQuality.length === 0) continue;

          const minRank = Math.min(...lowQuality.map((ep) => ep.quality.resolutionRank));
          const episodeCodes = [...new Set(
            lowQuality.map((ep) => `S${pad2(seasonNumber)}E${pad2(ep.episodeNumber)}`),
          )].sort();
          const protectedReasonsSet = new Set<string>();
          for (const ep of lowQuality) {
            for (const reason of ep.quality.protectionReasons) {
              protectedReasonsSet.add(reason);
            }
          }
          const isProtected = lowQuality.some((ep) => ep.quality.protected);
          const totalSizeBytes = lowQuality.reduce<number | null>((acc, ep) => {
            if (ep.quality.sizeBytes === null) return acc;
            return (acc ?? 0) + ep.quality.sizeBytes;
          }, null);

          const itemKey = buildUpgradeItemKey(inv.serverKind, "tv", show.tmdbId, seasonNumber);
          const signature = sha256Hex(
            `${itemKey}:${minRank}->${config.upgradeTargetMinRank}:${episodeCodes.join(",")}`,
          );
          const prior = existingStates.get(itemKey);
          const alreadyProcessed = Boolean(
            prior && prior.signature === signature && prior.status === "enqueued",
          );

          upgradeFindings.push({
            itemKey,
            serverKind: inv.serverKind,
            mediaType: "tv",
            tmdbId: show.tmdbId,
            title: show.title,
            year: show.year,
            seasonNumber,
            episodeCodes,
            currentMinResolution: resolutionLabelForRank(minRank),
            currentMinRank: minRank,
            targetMinResolution: resolutionLabelForRank(config.upgradeTargetMinRank),
            targetMinRank: config.upgradeTargetMinRank,
            totalSizeBytes,
            protected: isProtected,
            protectionReasons: [...protectedReasonsSet],
            allowAutoDeleteOld: !isProtected && config.upgradeDeleteOldOnSuccess,
            signature,
            alreadyProcessed,
            eligibleForAutoEnqueue: !alreadyProcessed,
            status: alreadyProcessed ? "enqueued" : "pending",
            lastWorkflowRunId: prior?.lastWorkflowRunId ?? null,
            note: isProtected
              ? `命中保护（${[...protectedReasonsSet].join("、") || "PT/特效字幕"}），不会自动删除旧文件`
              : prior?.note ?? null,
          });
        }
      }
    }

    // 3. 电影画质洗版基线检测
    if (config.upgradeEnabled) {
      for (const movie of inv.movies) {
        const rank = movie.quality.resolutionRank;
        if (rank <= 0 || rank >= config.upgradeTargetMinRank) continue;

        const itemKey = buildUpgradeItemKey(inv.serverKind, "movie", movie.tmdbId, null);
        const signature = sha256Hex(
          `${itemKey}:${rank}->${config.upgradeTargetMinRank}:${movie.quality.sizeBytes ?? 0}`,
        );
        const prior = existingStates.get(itemKey);
        const alreadyProcessed = Boolean(
          prior && prior.signature === signature && prior.status === "enqueued",
        );

        upgradeFindings.push({
          itemKey,
          serverKind: inv.serverKind,
          mediaType: "movie",
          tmdbId: movie.tmdbId,
          title: movie.title,
          year: movie.year,
          seasonNumber: null,
          episodeCodes: ["MOVIE"],
          currentMinResolution: resolutionLabelForRank(rank),
          currentMinRank: rank,
          targetMinResolution: resolutionLabelForRank(config.upgradeTargetMinRank),
          targetMinRank: config.upgradeTargetMinRank,
          totalSizeBytes: movie.quality.sizeBytes,
          protected: movie.quality.protected,
          protectionReasons: [...movie.quality.protectionReasons],
          allowAutoDeleteOld: !movie.quality.protected && config.upgradeDeleteOldOnSuccess,
          signature,
          alreadyProcessed,
          eligibleForAutoEnqueue: !alreadyProcessed,
          status: alreadyProcessed ? "enqueued" : "pending",
          lastWorkflowRunId: prior?.lastWorkflowRunId ?? null,
          note: movie.quality.protected
            ? `命中保护（${movie.quality.protectionReasons.join("、") || "PT/特效字幕"}），不会自动删除旧文件`
            : prior?.note ?? null,
        });
      }
    }
  }

  // 排序：残缺季优先于整季缺失，按片名与季号稳定排序
  missingFindings.sort((a, b) => {
    if (a.isFullSeasonMissing !== b.isFullSeasonMissing) {
      return a.isFullSeasonMissing ? 1 : -1;
    }
    return a.title.localeCompare(b.title, "zh-CN") || a.seasonNumber - b.seasonNumber;
  });

  // 洗版排序：非保护优先，分辨率差距大优先
  upgradeFindings.sort((a, b) => {
    if (a.protected !== b.protected) return a.protected ? 1 : -1;
    if (a.currentMinRank !== b.currentMinRank) return a.currentMinRank - b.currentMinRank;
    return a.title.localeCompare(b.title, "zh-CN");
  });

  const cap = Math.max(1, config.maxEnqueuePerRun);
  const suggestedMissingQueue = missingFindings
    .filter((item) => item.eligibleForAutoEnqueue)
    .slice(0, cap);
  const remainingCap = Math.max(0, cap - suggestedMissingQueue.length);
  const suggestedUpgradeQueue = upgradeFindings
    .filter((item) => item.eligibleForAutoEnqueue)
    .slice(0, remainingCap);

  return {
    serversScanned,
    seriesScanned,
    episodesScanned,
    moviesScanned,
    missingFindings,
    upgradeFindings,
    suggestedMissingQueue,
    suggestedUpgradeQueue,
  };
}
