import { describe, expect, it } from "vitest";
import {
  describeOperationFromRequest,
  formatBeijingDateKey,
  redactSensitiveString,
  redactSensitiveValue,
  sanitizePathForLog,
} from "./system-log-redact";

describe("system-log-redact", () => {
  it("redacts sensitive credentials in strings, URLs, headers, and connection URLs", () => {
    const raw =
      "Bearer abcdefgh1234567890 mt_session=secret-cookie-val postgres://admin:s3cr3t@db:5432/app " +
      "https://example.com/api?token=tok123&password=pw1&user_code=uc9&ok=1";
    const cleaned = redactSensitiveString(raw);
    expect(cleaned).not.toContain("abcdefgh1234567890");
    expect(cleaned).not.toContain("secret-cookie-val");
    expect(cleaned).not.toContain("s3cr3t");
    expect(cleaned).not.toContain("tok123");
    expect(cleaned).not.toContain("pw1");
    expect(cleaned).not.toContain("uc9");
    expect(cleaned).toContain("Bearer [已脱敏]");
    expect(cleaned).toContain("mt_session=[已脱敏]");
    expect(cleaned).toContain("postgres://admin:***@db:5432/app");
    expect(cleaned).toContain("ok=1");
  });

  it("redacts sensitive object keys, handles circular references, and truncates long strings", () => {
    const obj: Record<string, unknown> = {
      apiKey: "sk-123456",
      nested: { refreshToken: "rt-999", normal: "hello" },
      note: "x".repeat(120),
    };
    obj.self = obj;

    const cleaned = redactSensitiveValue(obj) as Record<string, unknown>;
    expect(cleaned.apiKey).toBe("[已脱敏]");
    expect(cleaned.nested).toEqual({ refreshToken: "[已脱敏]", normal: "hello" });
    expect(cleaned.self).toBe("[循环引用]");
    expect(redactSensitiveString("a".repeat(50), 10)).toBe("aaaaaaaaaa…(已截断)");
  });

  it("sanitizes paths and describes operations in plain Chinese", () => {
    expect(sanitizePathForLog("https://host.local/api/guangya/qrcode?deviceCode=secret123&x=1")).toBe(
      "/api/guangya/qrcode?deviceCode=[已脱敏]&x=1",
    );
    expect(describeOperationFromRequest("DELETE", "/api/library/quality-duplicates", false)).toEqual({
      category: "library",
      action: "删除低画质重复文件",
    });
    expect(describeOperationFromRequest("POST", "/settings", true)).toEqual({
      category: "settings",
      action: "保存系统设置",
    });
    expect(formatBeijingDateKey(new Date("2026-12-19T18:00:00.000Z"))).toBe("2026-12-20");
  });
});
