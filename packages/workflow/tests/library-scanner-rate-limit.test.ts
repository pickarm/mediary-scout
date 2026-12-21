import { describe, expect, it } from "vitest";
import {
  LibraryScanner,
  type DirectoryPage,
  type ScanConfiguration,
  type ScanDirectoryCheckpoint,
  type ScanDirectoryStatus,
  type ScanScope,
  type ScanStore,
  type ScanTask,
  type ScanTaskStatus,
} from "../src/library/scanner.js";

class InMemoryScanStore implements ScanStore {
  config: ScanConfiguration | null = null;
  task: ScanTask | null = null;
  dirs = new Map<string, ScanDirectoryCheckpoint>();
  failures: Array<{ directoryId: string; page: number; message: string }> = [];

  async saveConfiguration(configuration: ScanConfiguration): Promise<void> {
    this.config = configuration;
  }

  async getConfiguration(_scope: ScanScope, configId: string): Promise<ScanConfiguration | null> {
    return this.config?.configId === configId ? this.config : null;
  }

  async createTask(input: {
    taskId: string;
    scope: ScanScope;
    configuration: ScanConfiguration;
    roots: readonly { directoryId: string; name: string }[];
    now: string;
  }): Promise<ScanTask> {
    this.task = {
      taskId: input.taskId,
      scope: input.scope,
      configId: input.configuration.configId,
      status: "queued",
      directoriesDone: 0,
      filesDiscovered: 0,
      directoriesDiscovered: input.roots.length,
      failures: [],
      createdAt: input.now,
      updatedAt: input.now,
    };
    for (const root of input.roots) {
      this.dirs.set(root.directoryId, {
        directoryId: root.directoryId,
        parentDirectoryId: null,
        path: root.name,
        nextPage: 0,
        status: "pending",
      });
    }
    return { ...this.task };
  }

  async getTask(_scope: ScanScope, taskId: string): Promise<ScanTask | null> {
    if (!this.task || this.task.taskId !== taskId) return null;
    return { ...this.task, failures: [...this.failures] };
  }

  async claimTask(): Promise<boolean> {
    if (!this.task) return false;
    this.task.status = "running";
    return true;
  }

  async renewTaskLease(): Promise<boolean> {
    return this.task?.status === "running";
  }

  async listDirectories(
    _scope: ScanScope,
    _taskId: string,
    statuses: readonly ScanDirectoryStatus[],
    limit = 1,
  ): Promise<ScanDirectoryCheckpoint[]> {
    return [...this.dirs.values()].filter((d) => statuses.includes(d.status)).slice(0, limit);
  }

  async commitPage(input: {
    directory: ScanDirectoryCheckpoint;
    facts: readonly { isDirectory: boolean }[];
    childDirectories: readonly ScanDirectoryCheckpoint[];
    nextPage: number | null;
  }): Promise<boolean> {
    if (!this.task) return false;
    const files = input.facts.filter((f) => !f.isDirectory).length;
    this.task.filesDiscovered += files;
    this.task.directoriesDiscovered += input.childDirectories.length;
    for (const child of input.childDirectories) {
      this.dirs.set(child.directoryId, child);
    }
    const existing = this.dirs.get(input.directory.directoryId)!;
    if (input.nextPage === null) {
      existing.status = "done";
      this.task.directoriesDone += 1;
    } else {
      existing.nextPage = input.nextPage;
    }
    return true;
  }

  async failPage(input: { directoryId: string; page: number; message: string }): Promise<boolean> {
    this.failures.push({ directoryId: input.directoryId, page: input.page, message: input.message });
    const existing = this.dirs.get(input.directoryId);
    if (existing) existing.status = "failed";
    return true;
  }

  async finishTask(input: {
    status: Extract<ScanTaskStatus, "completed" | "partial" | "failed">;
  }): Promise<boolean> {
    if (!this.task) return false;
    this.task.status = input.status;
    return true;
  }

  async transitionTaskStatus(
    _scope: ScanScope,
    _taskId: string,
    _expected: ScanTaskStatus,
    status: Extract<ScanTaskStatus, "paused" | "cancelled">,
  ): Promise<boolean> {
    if (!this.task) return false;
    this.task.status = status;
    return true;
  }

  async resetFailedDirectories(): Promise<boolean> {
    return false;
  }
}

describe("LibraryScanner 限流退避重试", () => {
  it("遇到 429 限流时自动退避重试并成功完成扫描", async () => {
    const scope: ScanScope = { accountId: "acct_rl", connectedStorageId: "st_rl" };
    const store = new InMemoryScanStore();
    await store.saveConfiguration({
      configId: "cfg_rl",
      scope,
      sourceRoots: [{ directoryId: "root", name: "Media" }],
      movieTargetDirectoryId: null,
      tvTargetDirectoryId: null,
      mediaKind: "mixed",
      dailyScheduleEnabled: false,
      dailyScheduleTime: null,
      dailyScheduleTimezone: "Asia/Shanghai",
      autoOrganize: false,
      autoAcquire: false,
      templates: {},
    });

    const sleeps: number[] = [];
    let attempts = 0;
    const scanner = new LibraryScanner({
      store,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      reader: {
        async listPage({ directoryId, directoryPath }): Promise<DirectoryPage> {
          attempts += 1;
          if (attempts <= 2) {
            throw Object.assign(new Error("请求过于频繁 429"), { statusCode: 429 });
          }
          return {
            items: [
              {
                fileId: "file_1",
                parentDirectoryId: directoryId,
                name: "Film.2026.mkv",
                isDirectory: false,
                sizeBytes: 1234,
                path: `${directoryPath}/Film.2026.mkv`,
                modifiedAt: null,
              },
            ],
            nextPage: null,
          };
        },
      },
    });

    const task = await scanner.start(scope, "cfg_rl");
    const done = await scanner.waitForIdle(scope, task.taskId);

    expect(attempts).toBe(3);
    expect(sleeps).toEqual([1500, 3500]);
    expect(done.status).toBe("completed");
    expect(done.filesDiscovered).toBe(1);
    expect(done.failures).toHaveLength(0);
  });
});
