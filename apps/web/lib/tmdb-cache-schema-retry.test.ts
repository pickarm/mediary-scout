import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";

const mocks = vi.hoisted(() => ({ pool: null as Pool | null }));

// @ts-expect-error Vitest's runtime supports virtual mocks, but its v4 typings omit the option.
vi.mock("server-only", () => ({}), { virtual: true });

vi.mock("pg", () => {
  function Pool() {
    return mocks.pool;
  }
  return { default: { Pool } };
});

import { PostgresMediaSearchCache } from "./tmdb-cache";

describe("PostgresMediaSearchCache schema-init recovery", () => {
  beforeEach(() => {
    mocks.pool = null;
  });

  it("retries schema initialization after a transient connection failure", async () => {
    let connectAttempts = 0;
    const client = {
      query: vi.fn().mockResolvedValue({ rows: [] }),
      release: vi.fn(),
    } as unknown as PoolClient;
    mocks.pool = {
      connect: vi.fn(async () => {
        connectAttempts += 1;
        if (connectAttempts === 1) {
          const error = new Error("connect ECONNREFUSED 127.0.0.1:5432");
          (error as NodeJS.ErrnoException).code = "ECONNREFUSED";
          throw error;
        }
        return client;
      }),
      query: vi.fn().mockResolvedValue({ rows: [] }),
    } as unknown as Pool;
    const cache = new PostgresMediaSearchCache({ connectionString: "postgres://unused" });

    await expect(cache.get("boot")).rejects.toThrow(/ECONNREFUSED/);
    await expect(cache.get("boot")).resolves.toBeNull();

    expect(connectAttempts).toBe(2);
  });

  it("caches permanent schema initialization failures", async () => {
    let connectAttempts = 0;
    mocks.pool = {
      connect: vi.fn(async () => {
        connectAttempts += 1;
        const error = new Error('password authentication failed for user "mediatrack"');
        (error as NodeJS.ErrnoException).code = "28P01";
        throw error;
      }),
    } as unknown as Pool;
    const cache = new PostgresMediaSearchCache({ connectionString: "postgres://unused" });

    await expect(cache.get("boot")).rejects.toThrow(/password/);
    await expect(cache.get("boot")).rejects.toThrow(/password/);

    expect(connectAttempts).toBe(1);
  });

  it("prefixes search cache keys with search-v4: so pre-multi-source cache entries expire automatically", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const client = {
      query: vi.fn().mockResolvedValue({ rows: [] }),
      release: vi.fn(),
    } as unknown as PoolClient;
    mocks.pool = {
      connect: vi.fn(async () => client),
      query,
    } as unknown as Pool;
    const cache = new PostgresMediaSearchCache({ connectionString: "postgres://unused" });

    await cache.get(" Breaking Bad ");
    expect(query).toHaveBeenCalledWith(
      "SELECT payload, expires_at FROM tmdb_search_cache WHERE cache_key = $1",
      ["search-v4:breaking bad"],
    );

    await cache.set(" Breaking Bad ", []);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO tmdb_search_cache"),
      ["search-v4:breaking bad", "[]", expect.any(Date)],
    );
  });
});
