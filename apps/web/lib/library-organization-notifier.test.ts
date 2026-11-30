import type { Pool } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  appendStandaloneNotificationMock,
  listConnectedStoragesMock,
  getAccountScopedSettingsMock,
  sendPushNotificationsMock,
  sendMessagingNotificationsMock,
} = vi.hoisted(() => ({
  appendStandaloneNotificationMock: vi.fn(),
  listConnectedStoragesMock: vi.fn(),
  getAccountScopedSettingsMock: vi.fn(),
  sendPushNotificationsMock: vi.fn(),
  sendMessagingNotificationsMock: vi.fn(),
}));

vi.mock("@media-track/workflow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@media-track/workflow")>();
  return {
    ...actual,
    sendPushNotifications: sendPushNotificationsMock,
  };
});

vi.mock("./workflow-runtime", () => ({
  getWorkflowRepository: () => ({
    appendStandaloneNotification: appendStandaloneNotificationMock,
    listConnectedStorages: listConnectedStoragesMock,
  }),
  getAccountScopedSettings: getAccountScopedSettingsMock,
}));

vi.mock("./messaging/proactive-notify", () => ({
  sendMessagingNotifications: sendMessagingNotificationsMock,
}));

vi.mock("./library-runtime", () => ({
  getLibraryPool: () => ({ query: vi.fn() }),
}));

import { emitLibraryOrganizationSummaryNotification } from "./library-organization-notifier";

interface MockCounts {
  configId?: string;
  filesDiscovered?: number;
  succeeded?: number;
  failed?: number;
  remaining?: number;
  pendingConfirm?: number;
  activePlans?: number;
}

function createMockPool(counts: MockCounts = {}): Pool {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("FROM library_scan_tasks")) {
      return {
        rows: [{
          config_id: counts.configId ?? "cfg_main",
          files_discovered: counts.filesDiscovered ?? 12,
        }],
      };
    }
    if (sql.includes("FROM library_organization_operations")) {
      return {
        rows: [{
          succeeded: String(counts.succeeded ?? 10),
          failed: String(counts.failed ?? 2),
          remaining: String(counts.remaining ?? 0),
        }],
      };
    }
    if (sql.includes("FROM library_scan_identifications")) {
      return { rows: [{ pending_count: String(counts.pendingConfirm ?? 0) }] };
    }
    if (sql.includes("FROM library_organization_plans")) {
      return { rows: [{ active_count: String(counts.activePlans ?? 0) }] };
    }
    return { rows: [] };
  });
  return { query } as unknown as Pool;
}

describe("library organization summary notifier", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    appendStandaloneNotificationMock.mockResolvedValue(true);
    listConnectedStoragesMock.mockResolvedValue([
      {
        id: "stor_guangya_1",
        provider: "guangya",
        label: "我的光鸭",
        status: "active",
      },
    ]);
    getAccountScopedSettingsMock.mockReturnValue({ getSetting: vi.fn(), setSetting: vi.fn() });
    sendPushNotificationsMock.mockResolvedValue({ sent: 1 });
    sendMessagingNotificationsMock.mockResolvedValue({ sent: ["feishu"], skipped: [], failures: [] });
  });

  it("records summary notification with processed/succeeded/failed counts and delivers via Push & IM", async () => {
    const pool = createMockPool({
      filesDiscovered: 15,
      succeeded: 10,
      failed: 2,
      remaining: 1,
      pendingConfirm: 3,
      activePlans: 0,
    });

    const sent = await emitLibraryOrganizationSummaryNotification(
      {
        accountId: "acct_default",
        connectedStorageId: "stor_guangya_1",
        taskId: "scan_100",
        trigger: "user",
        outcome: "halted",
        haltReason: "连续失败 5 项：写入限流",
      },
      pool,
    );

    expect(sent).toBe(true);
    expect(appendStandaloneNotificationMock).toHaveBeenCalledTimes(1);
    const arg = appendStandaloneNotificationMock.mock.calls[0]?.[0] as {
      accountId: string;
      connectedStorageId: string;
      notification: {
        id: string;
        kind: string;
        title: string;
        body: string;
        trigger: string;
      };
    };
    expect(arg.accountId).toBe("acct_default");
    expect(arg.connectedStorageId).toBe("stor_guangya_1");
    expect(arg.notification.id).toBe("lib_org_scan_100_halted");
    expect(arg.notification.kind).toBe("library_organization_halted");
    expect(arg.notification.trigger).toBe("user");
    expect(arg.notification.title).toContain("我的光鸭");
    expect(arg.notification.title).toContain("库整理因连续失败自动停止");
    expect(arg.notification.body).toContain("共处理 12 个文件：成功 10 个，失败 2 个");
    expect(arg.notification.body).toContain("剩余 1 项待处理");
    expect(arg.notification.body).toContain("另有 3 个文件待手动确认");
    expect(arg.notification.body).toContain("原因：连续失败 5 项：写入限流");

    expect(sendPushNotificationsMock).toHaveBeenCalledTimes(1);
    expect(sendMessagingNotificationsMock).toHaveBeenCalledWith({
      accountId: "acct_default",
      title: arg.notification.title,
      text: arg.notification.body,
    });
  });

  it("suppresses duplicate notifications when appendStandaloneNotification returns false", async () => {
    appendStandaloneNotificationMock.mockResolvedValue(false);
    const pool = createMockPool({ succeeded: 5, failed: 0, activePlans: 0 });

    const sent = await emitLibraryOrganizationSummaryNotification(
      {
        accountId: "acct_default",
        connectedStorageId: "stor_guangya_1",
        taskId: "scan_dup",
        outcome: "completed",
      },
      pool,
    );

    expect(sent).toBe(false);
    expect(sendPushNotificationsMock).not.toHaveBeenCalled();
    expect(sendMessagingNotificationsMock).not.toHaveBeenCalled();
  });

  it("skips messaging isolated staging tasks (msg_ config prefix) and incomplete multi-plan tasks", async () => {
    const msgPool = createMockPool({ configId: "msg_bot_staging", succeeded: 2, failed: 0 });
    const msgSent = await emitLibraryOrganizationSummaryNotification(
      {
        accountId: "acct_default",
        connectedStorageId: "stor_guangya_1",
        taskId: "scan_msg",
        outcome: "completed",
      },
      msgPool,
    );
    expect(msgSent).toBe(false);
    expect(appendStandaloneNotificationMock).not.toHaveBeenCalled();

    const activePool = createMockPool({ configId: "cfg_main", succeeded: 4, failed: 0, activePlans: 1 });
    const activeSent = await emitLibraryOrganizationSummaryNotification(
      {
        accountId: "acct_default",
        connectedStorageId: "stor_guangya_1",
        taskId: "scan_active",
        outcome: "completed",
      },
      activePool,
    );
    expect(activeSent).toBe(false);
    expect(appendStandaloneNotificationMock).not.toHaveBeenCalled();
  });
});
