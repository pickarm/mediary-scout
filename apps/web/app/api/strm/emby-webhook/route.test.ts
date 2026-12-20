import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  LocalDeleteWatcher,
  createDefaultStrmSettings,
  createPostgresStrmStorePortAdapter,
  encryptStrmSecret,
  ensureStrmMountSentinel,
  type StrmDeleteEventRecord,
  type StrmDirectoryMapping,
  type StrmEntryRecord,
  type StrmSettingsRecord,
  type StrmStore,
} from "@media-track/workflow/strm";
import { handleEmbyDeleteWebhookRequest } from "../../../../lib/strm-runtime";
import { POST } from "./route";

const SECRET_MASTER = "emby-webhook-route-test-master-secret";
const VALID_WEBHOOK_SECRET = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

function createMinimalWebhookTestStore(
  accountId: string,
  settings: StrmSettingsRecord,
  mappings: StrmDirectoryMapping[],
  entries: StrmEntryRecord[],
): { store: StrmStore; deleteEvents: StrmDeleteEventRecord[] } {
  const deleteEvents: StrmDeleteEventRecord[] = [];
  const store = {
    async ensureSchema() {},
    async resolveMasterSecret() {
      return SECRET_MASTER;
    },
    async findSettings(acct: string) {
      return acct === accountId ? settings : null;
    },
    async getSettings(acct: string) {
      return acct === accountId ? settings : createDefaultStrmSettings(acct);
    },
    async listMappings(acct: string) {
      return acct === accountId ? mappings : [];
    },
    async listEntries(acct: string, opts?: { status?: string }) {
      return entries.filter((e) => e.accountId === acct && (!opts?.status || e.status === opts.status));
    },
    async getEntryByLocalPath(acct: string, localStrmPath: string) {
      return entries.find((e) => e.accountId === acct && e.localStrmPath === localStrmPath) ?? null;
    },
    async getEntry(acct: string, entryId: string) {
      return entries.find((e) => e.accountId === acct && e.id === entryId) ?? null;
    },
    async findActiveDeleteEventByPath(acct: string, localStrmPath: string) {
      return (
        deleteEvents.find(
          (ev) =>
            ev.accountId === acct &&
            ev.localStrmPath === localStrmPath &&
            (ev.status === "observing" || ev.status === "pending_approval" || ev.status === "tripped"),
        ) ?? null
      );
    },
    async listDeleteEvents(acct: string, opts?: { status?: string | readonly string[] }) {
      const statuses = Array.isArray(opts?.status)
        ? opts.status
        : opts?.status && opts.status !== "all"
          ? [opts.status]
          : null;
      return deleteEvents.filter(
        (ev) => ev.accountId === acct && (!statuses || statuses.includes(ev.status)),
      );
    },
    async createDeleteEvent(event: StrmDeleteEventRecord) {
      deleteEvents.push(event);
      return event;
    },
    async updateDeleteEventStatus(
      acct: string,
      eventId: string,
      patch: { status: StrmDeleteEventRecord["status"]; fuseReason?: string | null; errorMessage?: string | null; resolvedAt?: string | null },
    ) {
      const idx = deleteEvents.findIndex((ev) => ev.accountId === acct && ev.id === eventId);
      if (idx < 0) return null;
      const next = {
        ...deleteEvents[idx]!,
        status: patch.status,
        ...(patch.fuseReason !== undefined ? { fuseReason: patch.fuseReason } : {}),
        ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
        ...(patch.resolvedAt !== undefined ? { resolvedAt: patch.resolvedAt } : {}),
      };
      deleteEvents[idx] = next;
      return next;
    },
  } as unknown as StrmStore;

  return { store, deleteEvents };
}

describe("/api/strm/emby-webhook", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "xunying-emby-webhook-"));
    await ensureStrmMountSentinel(tempRoot);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("rejects missing secret via route POST handler with 401", async () => {
    const req = new NextRequest("http://localhost:3000/api/strm/emby-webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ Event: "library.deleted", Item: { Path: "/media/strm/电影/A.strm" } }),
    });
    const res = await POST(req);
    expect(res.status).toBe(401);
    const json = (await res.json()) as { ok: boolean; error: string };
    expect(json.ok).toBe(false);
    expect(json.error).toContain("密钥");
  });

  it("rejects wrong secret with 401 and accepts both JSON and multipart/form-data payloads", async () => {
    const accountId = "acct_webhook";
    const nowIso = new Date().toISOString();
    const settings: StrmSettingsRecord = {
      ...createDefaultStrmSettings(accountId, nowIso),
      enabled: true,
      openlistBaseUrl: "http://127.0.0.1:5244",
      deleteSyncMode: "approval",
      embyWebhookSecretEncrypted: encryptStrmSecret(VALID_WEBHOOK_SECRET, SECRET_MASTER),
    };
    const mappings: StrmDirectoryMapping[] = [
      {
        id: "map_1",
        accountId,
        connectedStorageId: "st_115",
        storageLabel: "主力115",
        remoteRootId: "cid_root",
        remoteRootPath: "/电影",
        openlistPath: "/115/电影",
        localSubpath: "电影",
        embyPathPrefix: "/media/strm/电影",
        mediaKind: "movie",
        copySubtitles: true,
        uploadScrapedToCloud: false,
        enabled: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ];
    const entries: StrmEntryRecord[] = [
      {
        id: "entry_movie_1",
        accountId,
        mappingId: "map_1",
        connectedStorageId: "st_115",
        remoteFileId: "rf_1",
        remotePath: "/电影/盗梦空间 (2010)/盗梦空间 (2010).mkv",
        openlistPath: "/115/电影/盗梦空间 (2010)/盗梦空间 (2010).mkv",
        localStrmPath: "电影/盗梦空间 (2010)/盗梦空间 (2010).strm",
        fileSizeBytes: 1024,
        tmdbId: 27205,
        mediaType: "movie",
        title: "盗梦空间",
        year: 2010,
        seasonNumber: null,
        episodeCodes: [],
        strmHash: "hash1",
        scrapeStatus: "done",
        cloudUploadStatus: "none",
        status: "active",
        lastSeenAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ];

    const { store, deleteEvents } = createMinimalWebhookTestStore(
      accountId,
      settings,
      mappings,
      entries,
    );
    const notifySpy = vi.fn().mockResolvedValue(undefined);
    const sharedDeps = {
      store,
      pool: {} as import("pg").Pool,
      strmRoot: tempRoot,
      listAccountsWithSecret: async () => [settings],
      createWatcher: async () =>
        new LocalDeleteWatcher({
          strmRoot: tempRoot,
          store: createPostgresStrmStorePortAdapter(store, accountId),
        }),
      notifyAlert: notifySpy,
    };

    // 1. 错误密钥 -> 401
    const wrongReq = new NextRequest(
      "http://localhost:3000/api/strm/emby-webhook?secret=wrong-secret-xyz",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          Event: "library.deleted",
          Item: { Path: "/media/strm/电影/盗梦空间 (2010)/盗梦空间 (2010).strm", Name: "盗梦空间", Type: "Movie" },
        }),
      },
    );
    const wrongOutcome = await handleEmbyDeleteWebhookRequest(wrongReq, sharedDeps);
    expect(wrongOutcome.status).toBe(401);
    expect(deleteEvents).toHaveLength(0);

    // 2. application/json + ?secret= 校验通过
    const jsonReq = new NextRequest(
      `http://localhost:3000/api/strm/emby-webhook?secret=${VALID_WEBHOOK_SECRET}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          Event: "library.deleted",
          Item: {
            Path: "/media/strm/电影/盗梦空间 (2010)/盗梦空间 (2010).strm",
            Name: "盗梦空间",
            Type: "Movie",
          },
        }),
      },
    );
    const jsonOutcome = await handleEmbyDeleteWebhookRequest(jsonReq, sharedDeps);
    expect(jsonOutcome.status).toBe(200);
    expect(jsonOutcome.body.ok).toBe(true);
    expect(jsonOutcome.body.handled).toBe(true);
    expect(jsonOutcome.body.matchedEntries).toBe(1);
    expect(deleteEvents).toHaveLength(1);
    expect(deleteEvents[0]?.status).toBe("pending_approval");
    expect(notifySpy).toHaveBeenCalledTimes(1);

    // 3. multipart/form-data（Emby 官方 Webhook 常见格式）+ X-Strm-Webhook-Secret 头
    const boundary = "----EmbyWebhookBoundary7MA4YWxkTrZu0gW";
    const multipartPayload = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="data"',
      "",
      JSON.stringify({
        Event: "item.deleted",
        Item: {
          Path: "/media/strm/电影/盗梦空间 (2010)/盗梦空间 (2010).strm",
          Name: "盗梦空间",
          Type: "Movie",
        },
      }),
      `--${boundary}--`,
      "",
    ].join("\r\n");

    const mpReq = new NextRequest("http://localhost:3000/api/strm/emby-webhook", {
      method: "POST",
      headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "x-strm-webhook-secret": VALID_WEBHOOK_SECRET,
      },
      body: multipartPayload,
    });
    const mpOutcome = await handleEmbyDeleteWebhookRequest(mpReq, sharedDeps);
    expect(mpOutcome.status).toBe(200);
    expect(mpOutcome.body.ok).toBe(true);
    expect(mpOutcome.body.handled).toBe(true);
    expect(mpOutcome.body.matchedEntries).toBe(1);
    expect(deleteEvents).toHaveLength(1); // 同一路径去重复用事件，不堆积重复记录
  });
});
