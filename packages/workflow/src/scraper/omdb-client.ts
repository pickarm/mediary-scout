/**
 * OMDb 评分补全客户端（选配 API Key）。
 * 按 IMDb ID 查询 OMDb，解析烂番茄（Rotten Tomatoes，百分制整数，供 Emby <criticrating> 点亮红番茄图标）
 * 与 Metacritic（百分制整数）以及兜底 IMDb 评分。
 * 401 鉴权失败按 API Key 哈希隔离熔断（绝不连坐其他账号），任何异常静默返回 null 且绝不泄露 API Key。
 */
import { createHash } from "node:crypto";
import type { OmdbRatingsResult } from "./types.js";

const OMDB_API_URL = "https://www.omdbapi.com/";
const IMDB_ID_RE = /^tt\d+$/i;
const DEFAULT_TIMEOUT_MS = 3500;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 300;
const KEY_CIRCUIT_OPEN_MS = 5 * 60 * 1000;
const SERVICE_CIRCUIT_OPEN_MS = 60 * 1000;

export interface OmdbClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

export interface FetchOmdbRatingsInput {
  imdbId: string | null | undefined;
  apiKey: string | null | undefined;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function hashApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parsePercentageInt(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const match = /^\s*(\d{1,3})\s*%/.exec(raw);
  if (!match) return null;
  const val = Number(match[1]);
  return Number.isInteger(val) && val >= 0 && val <= 100 ? val : null;
}

function parseMetacriticInt(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const match = /^\s*(\d{1,3})(?:\s*\/\s*100)?\s*$/.exec(raw);
  if (!match) return null;
  const val = Number(match[1]);
  return Number.isInteger(val) && val >= 0 && val <= 100 ? val : null;
}

function parseImdbRating(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toUpperCase() === "N/A") return null;
  const val = Number(trimmed);
  return Number.isFinite(val) && val > 0 && val <= 10 ? val : null;
}

function parseImdbVotes(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/,/g, "").trim();
  if (!cleaned || !/^\d+$/.test(cleaned)) return null;
  const val = Number(cleaned);
  return Number.isSafeInteger(val) && val >= 0 ? val : null;
}

export function parseOmdbRatingsPayload(
  payload: unknown,
  fallbackImdbId: string,
): OmdbRatingsResult | null {
  if (!isRecord(payload)) return null;
  if (String(payload["Response"] ?? "").toLowerCase() === "false") {
    return null;
  }

  let rottenTomatoes: number | null = null;
  let metacritic: number | null = null;

  if (Array.isArray(payload["Ratings"])) {
    for (const entry of payload["Ratings"]) {
      if (!isRecord(entry)) continue;
      const source = typeof entry["Source"] === "string" ? entry["Source"].trim().toLowerCase() : "";
      const value = entry["Value"];
      if (source === "rotten tomatoes" && rottenTomatoes === null) {
        rottenTomatoes = parsePercentageInt(value);
      } else if (source === "metacritic" && metacritic === null) {
        metacritic = parseMetacriticInt(value);
      }
    }
  }

  if (metacritic === null) {
    metacritic = parseMetacriticInt(payload["Metascore"]);
  }

  const imdbRating = parseImdbRating(payload["imdbRating"]);
  const imdbVotes = parseImdbVotes(payload["imdbVotes"]);
  const rawId = typeof payload["imdbID"] === "string" ? payload["imdbID"].trim().toLowerCase() : "";
  const imdbId = IMDB_ID_RE.test(rawId) ? rawId : fallbackImdbId.toLowerCase();

  if (rottenTomatoes === null && metacritic === null && imdbRating === null) {
    return null;
  }

  return {
    imdbId,
    imdbRating,
    imdbVotes,
    rottenTomatoes,
    metacritic,
  };
}

export class OmdbClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { value: OmdbRatingsResult | null; expiresAt: number }>();
  /** 按 API Key 哈希独立隔离 401 无效密钥熔断，绝不连坐其他账号。 */
  private readonly keyCircuitOpenUntil = new Map<string, number>();
  /** 仅在明确 429/5xx 服务端故障时短时退避。 */
  private serviceCircuitOpenUntil = 0;

  constructor(options: OmdbClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  resetStateForTests(): void {
    this.cache.clear();
    this.keyCircuitOpenUntil.clear();
    this.serviceCircuitOpenUntil = 0;
  }

  private writeCache(key: string, value: OmdbRatingsResult | null): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { value, expiresAt: this.now() + CACHE_TTL_MS });
  }

  private isKeyCircuitOpen(keyHash: string): boolean {
    const expiresAt = this.keyCircuitOpenUntil.get(keyHash);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.now()) {
      this.keyCircuitOpenUntil.delete(keyHash);
      return false;
    }
    return true;
  }

  async fetchRatings(
    imdbId: string | null | undefined,
    apiKey: string | null | undefined,
  ): Promise<OmdbRatingsResult | null> {
    const cleanId = imdbId?.trim().toLowerCase() ?? "";
    const cleanKey = apiKey?.trim() ?? "";
    if (!cleanKey || !IMDB_ID_RE.test(cleanId)) {
      return null;
    }

    const keyHash = hashApiKey(cleanKey);
    if (this.isKeyCircuitOpen(keyHash)) {
      return null;
    }

    const cacheKey = `${keyHash}:${cleanId}`;
    const hit = this.cache.get(cacheKey);
    if (hit && hit.expiresAt > this.now()) {
      return hit.value;
    }

    if (this.now() < this.serviceCircuitOpenUntil) {
      return null;
    }

    try {
      const params = new URLSearchParams({ i: cleanId, apikey: cleanKey });
      const response = await this.fetchImpl(`${OMDB_API_URL}?${params.toString()}`, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (response.status === 401) {
        this.keyCircuitOpenUntil.set(keyHash, this.now() + KEY_CIRCUIT_OPEN_MS);
        return null;
      }
      if (response.status === 429 || response.status >= 500) {
        this.serviceCircuitOpenUntil = this.now() + SERVICE_CIRCUIT_OPEN_MS;
        return null;
      }
      if (!response.ok) {
        return null;
      }
      const data: unknown = await response.json();
      const parsed = parseOmdbRatingsPayload(data, cleanId);
      this.writeCache(cacheKey, parsed);
      return parsed;
    } catch {
      return null;
    }
  }
}

const defaultOmdbClient = new OmdbClient();

export function createOmdbClient(options: OmdbClientOptions = {}): OmdbClient {
  return new OmdbClient(options);
}

export function resetOmdbClientStateForTests(): void {
  defaultOmdbClient.resetStateForTests();
}

export async function fetchOmdbRatings(
  input: FetchOmdbRatingsInput,
): Promise<OmdbRatingsResult | null> {
  if (input.fetchImpl !== undefined) {
    const isolated = new OmdbClient({
      fetchImpl: input.fetchImpl,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
    return isolated.fetchRatings(input.imdbId, input.apiKey);
  }
  return defaultOmdbClient.fetchRatings(input.imdbId, input.apiKey);
}
