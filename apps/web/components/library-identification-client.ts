import { requestJson } from "./library-scan-client";

export type IdentificationFilter = "all" | "pending" | "confirmed" | "ignored" | "failed";
export type IdentificationStatus = Exclude<IdentificationFilter, "all">;
export interface IdentityCandidate {
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  originalTitle: string;
  year: number;
  reason: string;
}
export interface IdentityEvidence { kind: string; value: string; source: string }
export interface IdentificationResultItem {
  fileId: string;
  status: IdentificationStatus;
  reason: string;
  evidence: IdentityEvidence[];
  candidates: IdentityCandidate[];
  mediaType: string | null;
  tmdbId: number | null;
  seasonNumber: number | null;
  episodeCodes: string[];
  importStatus: "not_applicable" | "pending" | "imported";
  manual: boolean;
  updatedAt: string;
  file: { fileId: string; parentDirectoryId: string; name: string; isDirectory: boolean; sizeBytes: number | null; path: string; modifiedAt: string | null } | null;
  tracking: { trackedSeasonId: string; autoAcquire: boolean | null } | null;
}
export interface IdentificationPage {
  summary: { status: "waiting" | "pending" | "running" | "completed" | "cancelled" | "failed"; scanStatus: string; afterFileId: string | null; attempts: number; lastError: string | null } | null;
  counts: { total: number; confirmed: number; pending: number; ignored: number; failed: number; imported: number; reused?: number };
  items: IdentificationResultItem[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface PendingConfirmationItem extends IdentificationResultItem {
  taskId: string;
}

export interface PendingConfirmationPage {
  items: PendingConfirmationItem[];
  counts: { pending: number; failed: number; ignored: number; total: number };
  latestTaskId: string | null;
  reidentifying?: boolean;
  nextCursor: string | null;
  hasMore: boolean;
}

export interface MissingEpisodeSeasonItem {
  trackedSeasonId: string;
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  originalTitle: string;
  year: number;
  posterPath: string | null;
  seasonNumber: number;
  totalEpisodes: number;
  airedCount: number;
  obtainedCount: number;
  obtainedAiredCount: number;
  missingEpisodes: string[];
  autoAcquire: boolean;
  status: "active" | "completed";
}

export interface MissingEpisodesPage {
  items: MissingEpisodeSeasonItem[];
  summary: {
    totalSeasons: number;
    missingSeasons: number;
    autoAcquireSeasons: number;
  };
}

function query(storageId: string, limit: number, cursor: string | null, filter: IdentificationFilter): string {
  const params = new URLSearchParams({ storageId, limit: String(limit), ...(cursor ? { cursor } : {}), ...(filter === "all" ? {} : { status: filter }) });
  return params.toString();
}

export function loadIdentificationPage(storageId: string, taskId: string, limit = 30, cursor: string | null = null, filter: IdentificationFilter = "all", signal?: AbortSignal): Promise<IdentificationPage> {
  return requestJson(`/api/library/scans/${encodeURIComponent(taskId)}/identifications?${query(storageId, limit, cursor, filter)}`, signal ? { signal } : {});
}

export function loadPendingConfirmations(
  storageId: string,
  input: { limit?: number; cursor?: string | null; status?: "all" | "pending" | "failed" | "ignored" } = {},
  signal?: AbortSignal,
): Promise<PendingConfirmationPage> {
  const params = new URLSearchParams({
    storageId,
    limit: String(input.limit ?? 30),
    status: input.status ?? "pending",
    ...(input.cursor ? { cursor: input.cursor } : {}),
  });
  return requestJson(`/api/library/pending-identifications?${params.toString()}`, signal ? { signal } : {});
}

export function retryPendingConfirmationsWithAi(
  storageId: string,
  fileIds?: readonly string[],
  signal?: AbortSignal,
): Promise<{ resetFiles: number; taskIds: string[]; accepted: boolean }> {
  return requestJson("/api/library/pending-identifications", {
    method: "POST",
    ...(signal ? { signal } : {}),
    body: JSON.stringify({ storageId, action: "ai_retry", ...(fileIds && fileIds.length > 0 ? { fileIds } : {}) }),
  });
}

export function loadMissingEpisodes(
  storageId: string,
  filter: "all" | "missing" | "auto" = "all",
  signal?: AbortSignal,
): Promise<MissingEpisodesPage> {
  const params = new URLSearchParams({ storageId, filter });
  return requestJson(`/api/library/missing-episodes?${params.toString()}`, signal ? { signal } : {});
}

export async function startIdentification(storageId: string, taskId: string, action: "start" | "retry", signal?: AbortSignal): Promise<{ status: string }> {
  return requestJson(`/api/library/scans/${encodeURIComponent(taskId)}/identifications`, {
    method: "POST", ...(signal ? { signal } : {}), body: JSON.stringify({ storageId, action }),
  });
}

export interface ConfirmIdentityInput {
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  seasonNumber?: number;
  episodeNumbers?: number[];
  allowExtendedEpisodes?: boolean;
}

const MAX_MANUAL_EPISODE_NUMBER = 2000;

/** 判断待确认原因是否属于集号超出 TMDB 默认收录范围，用于界面展示放宽入库选项。 */
export function isExtendedEpisodeReason(reason: string): boolean {
  if (/未提供可验证的季集范围|未提供.*季集资料/.test(reason)) return false;
  return /超出.*TMDB|不在 TMDB 季集|TMDB.*收录集数|超出.*季集范围|超出安全扩展上限/i.test(reason);
}

export function validateEpisodeNumbers(value: string): { numbers?: number[]; error?: string } {
  const input = value.trim();
  if (!input) return { error: "请输入至少一个集号。" };
  const numbers = new Set<number>();
  for (const token of input.split(/[，,\s]+/).filter(Boolean)) {
    const range = /^(\d+)-(\d+)$/.exec(token);
    if (range) {
      const first = Number(range[1]); const last = Number(range[2]);
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first || last - first > 49) return { error: "集号范围无效；请输入正整数，且单次最多 50 集。" };
      if (first > MAX_MANUAL_EPISODE_NUMBER || last > MAX_MANUAL_EPISODE_NUMBER) return { error: `集号须为 1 至 ${MAX_MANUAL_EPISODE_NUMBER} 之间的正整数。` };
      for (let number = first; number <= last; number += 1) numbers.add(number);
    } else {
      const number = Number(token);
      if (!/^\d+$/.test(token) || !Number.isSafeInteger(number) || number < 1) return { error: "集号请使用正整数，可用逗号或范围表示。" };
      if (number > MAX_MANUAL_EPISODE_NUMBER) return { error: `集号须为 1 至 ${MAX_MANUAL_EPISODE_NUMBER} 之间的正整数。` };
      numbers.add(number);
    }
    if (numbers.size > 50) return { error: "单次最多确认 50 集。" };
  }
  return { numbers: [...numbers].sort((a, b) => a - b) };
}

export async function confirmIdentity(storageId: string, taskId: string, fileId: string, input: ConfirmIdentityInput, signal?: AbortSignal): Promise<void> {
  await requestJson(`/api/library/scans/${encodeURIComponent(taskId)}/identifications/${encodeURIComponent(fileId)}`, {
    method: "POST", ...(signal ? { signal } : {}), body: JSON.stringify({ storageId, ...input }),
  });
}

export async function setSeasonAutoAcquire(storageId: string, trackedSeasonId: string, autoAcquire: boolean, signal?: AbortSignal): Promise<void> {
  await requestJson("/api/library/tracking", {
    method: "POST", ...(signal ? { signal } : {}), body: JSON.stringify({ storageId, trackedSeasonId, autoAcquire }),
  });
}

export function parseIdentityCandidate(value: unknown): IdentityCandidate | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (typeof item.tmdbId !== "number" || !Number.isSafeInteger(item.tmdbId) || item.tmdbId < 1) return null;
  if (item.mediaType !== "movie" && item.mediaType !== "tv" && item.mediaType !== "anime") return null;
  if (typeof item.title !== "string" || typeof item.originalTitle !== "string" || typeof item.year !== "number" || typeof item.reason !== "string") return null;
  return { tmdbId: item.tmdbId, mediaType: item.mediaType, title: item.title, originalTitle: item.originalTitle, year: item.year, reason: item.reason };
}

export function parseIdentityEvidence(value: unknown): IdentityEvidence | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (typeof item.kind !== "string" || typeof item.value !== "string" || typeof item.source !== "string") return null;
  return { kind: item.kind, value: item.value, source: item.source };
}

/** 从已有识别结果或识别依据（如 S03E24、S01E01+E02）预填手动确认表单的季号与集号。 */
export function extractInitialSeasonEpisode(item: { seasonNumber: number | null; episodeCodes: readonly string[]; evidence: readonly IdentityEvidence[] }): { season: string; episodes: string } {
  let season: number | null = item.seasonNumber;
  const episodes: number[] = [];
  for (const code of item.episodeCodes) {
    const match = /^S(\d{1,3})E(\d{1,4})$/i.exec(code);
    if (match) { season ??= Number(match[1]); episodes.push(Number(match[2])); }
  }
  if (episodes.length === 0) {
    for (const entry of item.evidence) {
      if (entry.kind !== "episode_code" && entry.kind !== "special") continue;
      const match = /^S(\d{1,3})E([\dE+]+)$/i.exec(entry.value.trim());
      if (!match) continue;
      season ??= Number(match[1]);
      for (const part of match[2]!.split(/\+?E/i)) {
        if (part && /^\d+$/.test(part)) episodes.push(Number(part));
      }
      if (episodes.length > 0) break;
    }
  }
  const unique = [...new Set(episodes)].filter((value) => value >= 1).sort((a, b) => a - b);
  return { season: season === null ? "1" : String(season), episodes: unique.join(", ") };
}
