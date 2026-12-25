import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { ConnectedStorage } from "@media-track/workflow";

const state = vi.hoisted(() => ({
  authenticated: true,
  currentAccountId: "acct_alice",
  demoMode: false,
  storages: [] as ConnectedStorage[],
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    connection: async () => undefined,
  };
});

vi.mock("../../../../lib/demo-mode", async () => {
  const actual = await vi.importActual<typeof import("../../../../lib/demo-mode")>(
    "../../../../lib/demo-mode",
  );
  return {
    ...actual,
    isDemoMode: () => state.demoMode,
    assertNotDemo: () => {
      if (state.demoMode) {
        throw new actual.DemoReadOnlyError();
      }
    },
  };
});

vi.mock("../../../../lib/library-database", () => ({
  getLibraryDatabasePool: () => {
    throw new Error("no pg in unit test");
  },
}));

vi.mock("../../../../lib/workflow-runtime", () => {
  class UnauthenticatedAccountError extends Error {
    constructor(message = "未登录，请先登录后再操作。") {
      super(message);
      this.name = "UnauthenticatedAccountError";
    }
  }
  return {
    UnauthenticatedAccountError,
    requireAuthenticatedAccountId: async () => {
      if (!state.authenticated) {
        throw new UnauthenticatedAccountError();
      }
      return state.currentAccountId;
    },
    getAccountScopedSettings: () => ({
      getSetting: async () => null,
      getOwnSetting: async () => null,
    }),
    getWorkflowRepository: () => ({
      listConnectedStorages: async (accountId: string) =>
        state.storages.filter((s) => s.accountId === accountId),
      setConnectedStorageStatus: async (id: string, status: "active" | "frozen") => {
        const found = state.storages.find((s) => s.id === id);
        if (found) found.status = status;
      },
      appendStandaloneNotification: async () => undefined,
    }),
  };
});

vi.mock("../../../../lib/messaging/proactive-notify", () => ({
  sendMessagingNotifications: async () => undefined,
}));

import { __resetPan115LifeRuntimeForTests } from "../../../../lib/pan115-life-runtime";
import { GET, PATCH, POST } from "./route";

function seedStorages() {
  state.storages = [
    {
      id: "cs_alice_115",
      accountId: "acct_alice",
      provider: "pan115",
      providerUid: "uid_alice_115",
      label: "我的 115",
      payload: { cookie: "UID=alice_cookie_secret; CID=cid1; SEID=seid1" },
      status: "active",
      frozenReason: null,
      frozenAt: null,
      rootCid: "10",
      moviesCid: "20",
      tvCid: "30",
      animeCid: "40",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: "cs_alice_quark",
      accountId: "acct_alice",
      provider: "quark",
      providerUid: "uid_alice_quark",
      label: "我的夸克",
      payload: { cookie: "quark_cookie" },
      status: "active",
      frozenReason: null,
      frozenAt: null,
      rootCid: "0",
      moviesCid: "1",
      tvCid: "2",
      animeCid: "3",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: "cs_bob_115",
      accountId: "acct_bob",
      provider: "pan115",
      providerUid: "uid_bob_115",
      label: "Bob 的 115",
      payload: { cookie: "UID=bob_cookie_secret; CID=cid2; SEID=seid2" },
      status: "active",
      frozenReason: null,
      frozenAt: null,
      rootCid: "11",
      moviesCid: "21",
      tvCid: "31",
      animeCid: "41",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
  ];
}

beforeEach(() => {
  state.authenticated = true;
  state.currentAccountId = "acct_alice";
  state.demoMode = false;
  seedStorages();
  __resetPan115LifeRuntimeForTests();
  vi.stubEnv("MEDIA_TRACK_REHEARSAL", "0");
  vi.stubEnv("MEDIA_TRACK_PAN115_LIFE_AUTO_POLL", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("/api/115/life", () => {
  it("未登录时 GET / PATCH / POST 均返回 401", async () => {
    state.authenticated = false;

    expect((await GET()).status).toBe(401);
    expect(
      (
        await PATCH(
          new NextRequest("http://localhost:3000/api/115/life", {
            method: "PATCH",
            body: JSON.stringify({ connectedStorageId: "cs_alice_115", enabled: true }),
          }),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await POST(
          new NextRequest("http://localhost:3000/api/115/life", {
            method: "POST",
            body: JSON.stringify({ connectedStorageId: "cs_alice_115", action: "poll_now" }),
          }),
        )
      ).status,
    ).toBe(401);
  });

  it("演示模式下 GET / PATCH / POST 均返回 403", async () => {
    state.demoMode = true;

    expect((await GET()).status).toBe(403);
    expect(
      (
        await PATCH(
          new NextRequest("http://localhost:3000/api/115/life", {
            method: "PATCH",
            body: JSON.stringify({ connectedStorageId: "cs_alice_115", enabled: true }),
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await POST(
          new NextRequest("http://localhost:3000/api/115/life", {
            method: "POST",
            body: JSON.stringify({ connectedStorageId: "cs_alice_115", action: "poll_now" }),
          }),
        )
      ).status,
    ).toBe(403);
  });

  it("演练模式下 GET 返回只读总览且不泄露 Cookie，PATCH 与 POST 返回 403", async () => {
    vi.stubEnv("MEDIA_TRACK_REHEARSAL", "1");

    const getRes = await GET();
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.ok).toBe(true);
    expect(getBody.rehearsalMode).toBe(true);
    expect(getBody.items).toHaveLength(1);
    expect(getBody.items[0].connectedStorageId).toBe("cs_alice_115");
    expect(JSON.stringify(getBody)).not.toContain("alice_cookie_secret");

    const patchRes = await PATCH(
      new NextRequest("http://localhost:3000/api/115/life", {
        method: "PATCH",
        body: JSON.stringify({ connectedStorageId: "cs_alice_115", enabled: true }),
      }),
    );
    expect(patchRes.status).toBe(403);

    const postRes = await POST(
      new NextRequest("http://localhost:3000/api/115/life", {
        method: "POST",
        body: JSON.stringify({ connectedStorageId: "cs_alice_115", action: "poll_now" }),
      }),
    );
    expect(postRes.status).toBe(403);
  });

  it("PATCH / POST 强制校验 IDOR 归属与 provider === 'pan115'，越权或非 115 返回 404", async () => {
    for (const targetId of ["cs_bob_115", "cs_alice_quark", "cs_missing"]) {
      const patchRes = await PATCH(
        new NextRequest("http://localhost:3000/api/115/life", {
          method: "PATCH",
          body: JSON.stringify({ connectedStorageId: targetId, enabled: true }),
        }),
      );
      expect(patchRes.status).toBe(404);

      const postRes = await POST(
        new NextRequest("http://localhost:3000/api/115/life", {
          method: "POST",
          body: JSON.stringify({ connectedStorageId: targetId, action: "poll_now" }),
        }),
      );
      expect(postRes.status).toBe(404);
    }
  });

  it("PATCH / POST 校验请求体格式与数值边界并返回 400", async () => {
    const badJson = await PATCH(
      new NextRequest("http://localhost:3000/api/115/life", {
        method: "PATCH",
        body: "{not-json",
      }),
    );
    expect(badJson.status).toBe(400);

    const badPollMin = await PATCH(
      new NextRequest("http://localhost:3000/api/115/life", {
        method: "PATCH",
        body: JSON.stringify({ connectedStorageId: "cs_alice_115", pollIntervalSeconds: 10 }),
      }),
    );
    expect(badPollMin.status).toBe(400);

    const badDebounceMax = await PATCH(
      new NextRequest("http://localhost:3000/api/115/life", {
        method: "PATCH",
        body: JSON.stringify({ connectedStorageId: "cs_alice_115", debounceSeconds: 999 }),
      }),
    );
    expect(badDebounceMax.status).toBe(400);

    const badAction = await POST(
      new NextRequest("http://localhost:3000/api/115/life", {
        method: "POST",
        body: JSON.stringify({ connectedStorageId: "cs_alice_115", action: "unknown_op" }),
      }),
    );
    expect(badAction.status).toBe(400);
  });

  it("PATCH 保存配置与 POST poll_now / enable_calendar / reset_circuit 全流程正常且脱敏", async () => {
    const patchRes = await PATCH(
      new NextRequest("http://localhost:3000/api/115/life", {
        method: "PATCH",
        body: JSON.stringify({
          connectedStorageId: "cs_alice_115",
          enabled: true,
          pollIntervalSeconds: 60,
          debounceSeconds: 15,
        }),
      }),
    );
    expect(patchRes.status).toBe(200);
    const patchJson = await patchRes.json();
    expect(patchJson.ok).toBe(true);
    expect(patchJson.item.cursor.enabled).toBe(true);
    expect(patchJson.item.cursor.pollIntervalSeconds).toBe(60);
    expect(patchJson.item.cursor.debounceSeconds).toBe(15);

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/calendar/setoption")) {
        return new Response(JSON.stringify({ state: true, msg: "开启成功" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        '{"state":true,"data":{"list":[{"id":9000000000000001234,"file_id":8000000000000005678,"parent_id":20,"file_name":"demo.mkv","file_category":1,"update_time":1735000000,"type":2}]}}',
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const calRes = await POST(
      new NextRequest("http://localhost:3000/api/115/life", {
        method: "POST",
        body: JSON.stringify({ connectedStorageId: "cs_alice_115", action: "enable_calendar" }),
      }),
    );
    expect(calRes.status).toBe(200);
    const calJson = await calRes.json();
    expect(calJson.ok).toBe(true);

    const pollRes = await POST(
      new NextRequest("http://localhost:3000/api/115/life", {
        method: "POST",
        body: JSON.stringify({ connectedStorageId: "cs_alice_115", action: "poll_now" }),
      }),
    );
    expect(pollRes.status).toBe(200);
    const pollJson = await pollRes.json();
    expect(pollJson.ok).toBe(true);
    expect(pollJson.item.cursor.lastEventId).toBe("9000000000000001234");
    expect(JSON.stringify(pollJson)).not.toContain("alice_cookie_secret");

    const resetRes = await POST(
      new NextRequest("http://localhost:3000/api/115/life", {
        method: "POST",
        body: JSON.stringify({ connectedStorageId: "cs_alice_115", action: "reset_circuit" }),
      }),
    );
    expect(resetRes.status).toBe(200);
    const resetJson = await resetRes.json();
    expect(resetJson.ok).toBe(true);
    expect(resetJson.item.cursor.circuitState).toBe("closed");
  });
});
