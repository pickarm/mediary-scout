import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const WEB_ROOT = path.resolve(import.meta.dirname, "..");

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === ".next" || entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      results.push(...collectSourceFiles(path.join(dir, entry.name)));
      continue;
    }
    if (!/\.(ts|tsx)$/.test(entry.name) || /\.test\.(ts|tsx)$/.test(entry.name)) {
      continue;
    }
    results.push(path.join(dir, entry.name));
  }
  return results;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function isUseServerModule(sourceWithoutComments: string): boolean {
  const trimmed = sourceWithoutComments.trimStart();
  return /^["']use server["']\s*;?/.test(trimmed);
}

describe("use server modules must not re-export TypeScript types", () => {
  it("prevents Turbopack ensureServerEntryExports from emitting undefined type identifiers", () => {
    const violations: string[] = [];
    for (const filePath of collectSourceFiles(WEB_ROOT)) {
      const code = stripComments(readFileSync(filePath, "utf8"));
      if (!isUseServerModule(code)) continue;
      const relative = path.relative(WEB_ROOT, filePath).replaceAll("\\", "/");
      if (/^\s*export\s+type\s*\{/m.test(code)) {
        violations.push(`${relative}: contains "export type { ... }"`);
      }
      if (/^\s*export\s*\{[^}]*\btype\s+[A-Za-z_$][\w$]*/m.test(code)) {
        violations.push(`${relative}: contains "export { ... type ... }"`);
      }
    }
    expect(violations).toEqual([]);
  });
});
