import type { ToolSet } from "ai";
import { describe, expect, it } from "vitest";
import { buildSandboxToolSet } from "../src/acquisition-v2/agent-loop.js";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { FakeResourceProviderV2 } from "../src/acquisition-v2/fake-provider.js";
import { Storage115Simulator } from "../src/acquisition-v2/storage-115-simulator.js";

async function setup(need: string[] = ["S01E01"]) {
  const provider = new FakeResourceProviderV2({
    results: { show: [{ id: "cand", title: "Show" }] },
  });
  const storage = new Storage115Simulator({ packs: { cand: { files: [{ path: "Show - 01.mkv", sizeBytes: 9 }] } } });
  const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
  const targetSeasonDirectoryId = await storage.createDirectory({ name: "Season 1", parentId: "root" });
  const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: { 1: targetSeasonDirectoryId }, need });
  return { sandbox };
}

async function call(tool: ToolSet[string] | undefined, args: unknown) {
  const execute = tool?.execute as
    | ((args: unknown, opts: unknown) => PromiseLike<unknown>)
    | undefined;
  if (!execute) {
    throw new Error("Expected sandbox tool to expose execute()");
  }
  return execute(args, { toolCallId: "t", messages: [] }) as PromiseLike<Record<string, unknown>>;
}

describe("buildSandboxToolSet — the agent's tool surface over the cage", () => {
  it("exposes exactly the sandbox tools the loop drives", async () => {
    const { sandbox } = await setup();
    const tools = buildSandboxToolSet(sandbox);
    expect(Object.keys(tools).sort()).toEqual(
      [
        "deleteFiles",
        "discardStaging",
        "finish",
        "flattenMovie",
        "inspectStaging",
        "inspectTargetDir",
        "markObtained",
        "moveToSeason",
        "readSkill",
        "reportNoCoverage",
        "searchResources",
        "transferCandidate",
        "viewResourceSnapshot",
      ].sort(),
    );
  });

  it("adds the movie-only transferUntilLanded tool ONLY for a movie task (TV/anime never gets it)", async () => {
    const { sandbox } = await setup();
    expect(Object.keys(buildSandboxToolSet(sandbox))).not.toContain("transferUntilLanded");
    expect(Object.keys(buildSandboxToolSet(sandbox, { movie: true }))).toContain("transferUntilLanded");
  });

  it("readSkill returns the requested manual section on demand (progressive disclosure)", async () => {
    const { sandbox } = await setup();
    const tools = buildSandboxToolSet(sandbox);

    const movie = (await call(tools.readSkill, { section: "movie" })) as unknown as { section: string; body: string };
    expect(movie.section).toBe("movie");
    expect(movie.body).toMatch(/Movie acquisition playbook/);

    const unknown = (await call(tools.readSkill, { section: "nope" })) as unknown as { body: string };
    expect(unknown.body).toMatch(/Unknown skill section/); // recoverable, not a crash
  });

  it("drives the sandbox: search → transfer returns forced-reread evidence", async () => {
    const { sandbox } = await setup();
    const tools = buildSandboxToolSet(sandbox);

    const search = await call(tools.searchResources, { keyword: "show" });
    const snapshotId = (search.snapshot as { id: string }).id;
    const transfer = await call(tools.transferCandidate, { snapshotId, candidateId: "cand" });

    expect((transfer.attempt as { status: string }).status).toBe("succeeded");
    expect((transfer.staging as unknown[]).length).toBe(1);
  });

  it("surfaces a guard refusal as {error} the agent can read and adapt to (no loop crash)", async () => {
    const { sandbox } = await setup();
    const tools = buildSandboxToolSet(sandbox);

    // A scoped-guard violation (moving a file that is not in this task's staging)
    // must come back as an error string, not throw out of the tool loop.
    const result = await call(tools.moveToSeason, { moves: [{ season: 1, fileIds: ["ghost"] }] });

    expect(result.error).toMatch(/FILES_NOT_IN_STAGING/);
  });

  it("finish returns the honest coverage summary through the tool surface", async () => {
    const { sandbox } = await setup(["S01E01", "S01E02"]);
    const tools = buildSandboxToolSet(sandbox);
    const search = await call(tools.searchResources, { keyword: "show" });
    const snapshotId = (search.snapshot as { id: string }).id;
    const transfer = await call(tools.transferCandidate, { snapshotId, candidateId: "cand" });
    const staging = transfer.staging as Array<{ id: string }>;
    await call(tools.moveToSeason, { moves: [{ season: 1, fileIds: staging.map((f) => f.id) }] });
    await call(tools.markObtained, { codes: ["S01E01"] });

    const summary = await call(tools.finish, {});
    expect(summary.coverageMet).toBe(false);
    expect(summary.missing).toEqual(["S01E02"]);
  });
});

describe("readSkill description — section list derived from the single source of truth", () => {
  it("lists EVERY registered skill section (cannot drift when sections are added)", async () => {
    const { SKILL_SECTION_NAMES } = await import("../src/acquisition-v2/skill.js");
    const { sandbox } = await setup();
    const tools = buildSandboxToolSet(sandbox);
    const description = (tools["readSkill"] as { description?: string }).description ?? "";
    for (const section of SKILL_SECTION_NAMES) {
      expect(description).toContain(section);
    }
  });

  it("readSkill 透传 hasSelectionPreference，重读规则时保留偏好优先提示", async () => {
    const { sandbox } = await setup();
    const drives = [
      { storageId: "cs_gy", label: "光鸭云盘", provider: "guangya", space: { totalBytes: 10e12, usedBytes: 1e12 } },
      { storageId: "cs_qk", label: "夸克网盘", provider: "quark", space: { totalBytes: 10e12, usedBytes: 1e12 } },
    ];
    const withPref = buildSandboxToolSet(sandbox, { drives, hasSelectionPreference: true });
    const withoutPref = buildSandboxToolSet(sandbox, { drives, hasSelectionPreference: false });

    const protocolWith = (await call(withPref.readSkill, { section: "protocol" })) as unknown as { body: string };
    const deadLinksWith = (await call(withPref.readSkill, { section: "dead-links-black-box" })) as unknown as { body: string };
    const protocolWithout = (await call(withoutPref.readSkill, { section: "protocol" })) as unknown as { body: string };

    expect(protocolWith.body).toContain("已启用用户选源偏好");
    expect(deadLinksWith.body).toContain("已启用用户选源偏好");
    expect(protocolWithout.body).not.toContain("已启用用户选源偏好");
    // 剧集任务重读多盘规则时不得输出电影专属 transferUntilLanded 说明
    expect(protocolWith.body).not.toContain("transferUntilLanded({ candidateIds })");
    expect(deadLinksWith.body).not.toContain("transferUntilLanded({ candidateIds })");

    const movieTools = buildSandboxToolSet(sandbox, { movie: true, drives, hasSelectionPreference: true });
    const movieProtocol = (await call(movieTools.readSkill, { section: "protocol" })) as unknown as { body: string };
    expect(movieProtocol.body).toContain("transferUntilLanded({ candidateIds })");
  });
});
