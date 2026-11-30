import type { NextRequest } from "next/server";
import { apiErrorResponse, LibraryApiError, libraryAccount, requireString } from "../../../../lib/library-api";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

export type MissingEpisodesFilter = "all" | "missing" | "auto";
const ALLOWED_FILTERS = new Set<MissingEpisodesFilter>(["all", "missing", "auto"]);

export async function GET(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request);
    const params = request.nextUrl.searchParams;
    const storageId = requireString(params.get("storageId"), "网盘");
    const filterRaw = (params.get("filter") ?? "all").trim();
    if (!ALLOWED_FILTERS.has(filterRaw as MissingEpisodesFilter)) {
      throw new LibraryApiError(400, "剧集补缺筛选值无效。");
    }
    const filter = filterRaw as MissingEpisodesFilter;
    const repository = getWorkflowRepository();
    const storages = await repository.listConnectedStorages(accountId);
    if (!storages.some((storage) => storage.id === storageId && storage.accountId === accountId)) {
      throw new LibraryApiError(404, "找不到该账号的网盘连接。");
    }

    const states = await repository.listTrackedSeasonStates({ accountId, connectedStorageId: storageId });
    const allSeriesSeasons = states
      .filter((state) => state.title.type !== "movie")
      .map((state) => {
        const airedEpisodes = state.episodes.filter((ep) => ep.airStatus === "aired");
        const missingEpisodes = airedEpisodes
          .filter((ep) => !ep.obtained)
          .map((ep) => ep.episodeCode);
        const obtainedAiredCount = airedEpisodes.filter((ep) => ep.obtained).length;
        return {
          trackedSeasonId: state.season.id,
          tmdbId: state.title.tmdbId,
          mediaType: state.title.type,
          title: state.title.title,
          originalTitle: state.title.originalTitle,
          year: state.title.year,
          posterPath: state.title.posterPath ?? null,
          seasonNumber: state.season.seasonNumber,
          totalEpisodes: state.season.totalEpisodes,
          airedCount: airedEpisodes.length,
          obtainedCount: state.episodes.filter((ep) => ep.obtained).length,
          obtainedAiredCount,
          missingEpisodes,
          autoAcquire: state.season.autoAcquire,
          status: state.season.status,
        };
      });

    allSeriesSeasons.sort((left, right) => {
      const leftMissing = left.missingEpisodes.length > 0 ? 0 : 1;
      const rightMissing = right.missingEpisodes.length > 0 ? 0 : 1;
      if (leftMissing !== rightMissing) return leftMissing - rightMissing;
      const titleCmp = left.title.localeCompare(right.title, "zh-CN");
      if (titleCmp !== 0) return titleCmp;
      return left.seasonNumber - right.seasonNumber;
    });

    const summary = {
      totalSeasons: allSeriesSeasons.length,
      missingSeasons: allSeriesSeasons.filter((item) => item.missingEpisodes.length > 0).length,
      autoAcquireSeasons: allSeriesSeasons.filter((item) => item.autoAcquire).length,
    };

    const items = allSeriesSeasons.filter((item) => {
      if (filter === "missing") return item.missingEpisodes.length > 0;
      if (filter === "auto") return item.autoAcquire;
      return true;
    });

    return Response.json({ items, summary });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
