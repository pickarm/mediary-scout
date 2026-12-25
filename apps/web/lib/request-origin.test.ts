import { describe, expect, it } from "vitest";
import { DEFAULT_LOCAL_ORIGIN, resolveRequestOrigin, resolveRequestOriginOrNull } from "./request-origin";

function headers(entries: Record<string, string>): { get(name: string): string | null } {
  return { get: (name) => entries[name.toLowerCase()] ?? null };
}

describe("resolveRequestOrigin", () => {
  it("trusts the first x-forwarded-proto/host hop (Cloudflare Tunnel → https public origin)", () => {
    const origin = resolveRequestOrigin(
      headers({
        "x-forwarded-proto": "https",
        "x-forwarded-host": "mediary.example.com",
        host: "localhost:3300",
      }),
    );
    expect(origin).toBe("https://mediary.example.com");
  });

  it("handles proto values with a trailing colon and multi-value forwarded headers", () => {
    const origin = resolveRequestOrigin(
      headers({
        "x-forwarded-proto": "https:",
        "x-forwarded-host": "mediary.example.com, internal.local",
      }),
    );
    expect(origin).toBe("https://mediary.example.com");
  });

  it("falls back to plain http + Host header on direct LAN access", () => {
    expect(resolveRequestOrigin(headers({ host: "192.168.1.10:3300" }))).toBe(
      "http://192.168.1.10:3300",
    );
  });

  it("keeps explicit x-forwarded-proto http (LAN reverse proxy without TLS)", () => {
    const origin = resolveRequestOrigin(
      headers({ "x-forwarded-proto": "http", "x-forwarded-host": "nas.local:3300" }),
    );
    expect(origin).toBe("http://nas.local:3300");
  });

  it("rejects junk host values and falls back to the local default", () => {
    expect(resolveRequestOrigin(headers({ host: "http://evil.com/path" }))).toBe(DEFAULT_LOCAL_ORIGIN);
    expect(resolveRequestOrigin(headers({ "x-forwarded-host": "evil com" }))).toBe(
      DEFAULT_LOCAL_ORIGIN,
    );
    expect(resolveRequestOrigin(headers({}))).toBe(DEFAULT_LOCAL_ORIGIN);
  });

  it("rejects out-of-range ports instead of emitting an unusable origin", () => {
    // \d{1,5} 本身放行 99999 / 0，可它们不是合法端口——冒出来的 origin 会被
    // 原样贴进升级提示词，让那台冷启动的 agent 去 curl 一个永远连不上的地址。
    for (const host of ["nas.local:99999", "nas.local:65536", "nas.local:0"]) {
      expect(resolveRequestOrigin(headers({ host }))).toBe(DEFAULT_LOCAL_ORIGIN);
    }
    // 边界内的仍然放行
    expect(resolveRequestOrigin(headers({ host: "nas.local:65535" }))).toBe(
      "http://nas.local:65535",
    );
    expect(resolveRequestOrigin(headers({ host: "nas.local:1" }))).toBe("http://nas.local:1");
  });

  it("ignores unknown forwarded protocols (never emits gopher:// etc.)", () => {
    const origin = resolveRequestOrigin(
      headers({ "x-forwarded-proto": "gopher", host: "nas.local:3300" }),
    );
    expect(origin).toBe("http://nas.local:3300");
  });

  it("falls back to host header when x-forwarded-host is empty or blank", () => {
    expect(
      resolveRequestOrigin(
        headers({ "x-forwarded-host": "", host: "nas.local:3300" }),
      ),
    ).toBe("http://nas.local:3300");
    expect(
      resolveRequestOrigin(
        headers({ "x-forwarded-host": "   , proxy.internal", host: "nas.local:3300" }),
      ),
    ).toBe("http://nas.local:3300");
  });

  it("supports bracketed IPv6 literals and validates their ports", () => {
    expect(resolveRequestOrigin(headers({ host: "[::1]" }))).toBe("http://[::1]");
    expect(resolveRequestOrigin(headers({ host: "[::1]:3300" }))).toBe("http://[::1]:3300");
    expect(
      resolveRequestOrigin(
        headers({ "x-forwarded-proto": "https", "x-forwarded-host": "[2001:db8::1]:8443" }),
      ),
    ).toBe("https://[2001:db8::1]:8443");

    for (const badHost of ["[::1]:0", "[::1]:65536", "[::1]:99999", "[:::1]", "[bad]", "[]", "[1234]"]) {
      expect(resolveRequestOrigin(headers({ host: badHost }))).toBe(DEFAULT_LOCAL_ORIGIN);
    }
  });
});

describe("resolveRequestOriginOrNull", () => {
  it("returns the public origin from the first forwarded hop", () => {
    const h = new Headers({ host: "web:3000", "x-forwarded-host": "a.example.com", "x-forwarded-proto": "https" });
    expect(resolveRequestOriginOrNull(h)).toBe("https://a.example.com");
  });

  it("falls back to host when x-forwarded-host is empty and supports IPv6", () => {
    expect(
      resolveRequestOriginOrNull(new Headers({ "x-forwarded-host": "", host: "[::1]:3300" })),
    ).toBe("http://[::1]:3300");
  });

  it("returns null instead of a made-up default when the host is unusable", () => {
    expect(resolveRequestOriginOrNull(new Headers({ host: "not a host" }))).toBeNull();
    expect(resolveRequestOriginOrNull(new Headers({ host: "a.example.com:0" }))).toBeNull();
    expect(resolveRequestOriginOrNull(new Headers({ host: "[::1]:0" }))).toBeNull();
    expect(resolveRequestOriginOrNull(new Headers({ host: "[bad]" }))).toBeNull();
    expect(resolveRequestOriginOrNull(new Headers())).toBeNull();
  });
});
