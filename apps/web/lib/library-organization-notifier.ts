import type { Pool } from "pg";
import { driveDisplayName, sendPushNotifications, type NotificationEvent } from "@media-track/workflow";
import { getLibraryPool } from "./library-runtime";
import { sendMessagingNotifications } from "./messaging/proactive-notify";
import { getAccountScopedSettings, getWorkflowRepository } from "./workflow-runtime";

export interface LibraryOrganizationNotificationInput {
  accountId: string;
  connectedStorageId: string;
  taskId: string;
  trigger?: "user" | "scheduled";
  outcome: "completed" | "halted" | "stopped";
  haltReason?: string;
  /** 可选去重后缀（例如手工清单 operationKey），避免同扫描任务后续二次重整通知被吞。 */
  dedupeKey?: string;
}

/** 汇总单次或自动库整理任务的处理结果（处理数/成功数/失败数），幂等写入通知中心并同步推送给 IM 机器人。 */
export async function emitLibraryOrganizationSummaryNotification(
  input: LibraryOrganizationNotificationInput,
  poolOverride?: Pool,
): Promise<boolean> {
  const pool = poolOverride ?? getLibraryPool();
  const scopeParams = [input.accountId, input.connectedStorageId, input.taskId];

  try {
    const [scanRow, opCounts, idCounts, remainingPlans] = await Promise.all([
      pool.query<{ config_id: string; files_discovered: number }>(
        `SELECT config_id, files_discovered FROM library_scan_tasks
          WHERE account_id=$1 AND connected_storage_id=$2 AND task_id=$3 LIMIT 1`,
        scopeParams,
      ),
      pool.query<{ succeeded: string; failed: string; remaining: string }>(
        `SELECT COUNT(*) FILTER (WHERE status='verified')::text AS succeeded,
                COUNT(*) FILTER (WHERE status='failed')::text AS failed,
                COUNT(*) FILTER (WHERE status IN ('planned','running'))::text AS remaining
           FROM library_organization_operations
          WHERE account_id=$1 AND connected_storage_id=$2 AND task_id=$3`,
        scopeParams,
      ),
      pool.query<{ pending_count: string }>(
        `SELECT COUNT(*) FILTER (WHERE status IN ('pending','failed'))::text AS pending_count
           FROM library_scan_identifications
          WHERE account_id=$1 AND connected_storage_id=$2 AND task_id=$3`,
        scopeParams,
      ).catch(() => ({ rows: [{ pending_count: "0" }] })),
      pool.query<{ active_count: string }>(
        `SELECT COUNT(*)::text AS active_count
           FROM library_organization_plans
          WHERE account_id=$1 AND connected_storage_id=$2 AND task_id=$3
            AND (status='running' OR (execute_requested=true AND status IN ('planned','paused')))`,
        scopeParams,
      ),
    ]);

    const configId = scanRow.rows[0]?.config_id ?? "";
    if (configId.startsWith("msg_")) return false;

    const succeeded = Number(opCounts.rows[0]?.succeeded ?? 0);
    const failed = Number(opCounts.rows[0]?.failed ?? 0);
    const remaining = Number(opCounts.rows[0]?.remaining ?? 0);
    const pendingConfirm = Number(idCounts.rows[0]?.pending_count ?? 0);
    const activePlans = Number(remainingPlans.rows[0]?.active_count ?? 0);
    const filesDiscovered = Number(scanRow.rows[0]?.files_discovered ?? 0);
    const processed = succeeded + failed;

    if (input.outcome === "completed" && activePlans > 0) return false;
    if (input.outcome === "stopped" && processed === 0 && filesDiscovered === 0) return false;
    if (input.outcome === "completed" && processed === 0 && pendingConfirm === 0 && filesDiscovered === 0) return false;

    const repository = getWorkflowRepository();
    if (!repository.appendStandaloneNotification) return false;
    const drives = await repository.listConnectedStorages(input.accountId);
    const drive = drives.find((entry) => entry.id === input.connectedStorageId);
    const driveLabel = drive ? driveDisplayName(drive) : "媒体库";

    const kind = input.outcome === "halted"
      ? "library_organization_halted"
      : input.outcome === "stopped"
        ? "library_organization_stopped"
        : "library_organization_completed";
    const statusLabel = input.outcome === "halted"
      ? "因连续失败自动停止"
      : input.outcome === "stopped"
        ? "已手动停止"
        : "已完成";

    const parts: string[] = [
      `共处理 ${processed} 个文件：成功 ${succeeded} 个，失败 ${failed} 个`,
    ];
    if (remaining > 0) parts.push(`剩余 ${remaining} 项待处理`);
    if (pendingConfirm > 0) parts.push(`另有 ${pendingConfirm} 个文件待手动确认`);
    if (processed === 0 && filesDiscovered > 0) parts.push(`本次扫描共 ${filesDiscovered} 个文件，已入库文件无需移动`);
    if (input.haltReason?.trim()) parts.push(`原因：${input.haltReason.trim()}`);

    const notificationId = input.dedupeKey
      ? `lib_org_${input.taskId}_${input.dedupeKey}_${input.outcome}`
      : `lib_org_${input.taskId}_${input.outcome}`;
    const notification: NotificationEvent = {
      id: notificationId,
      workflowRunId: `lib_org_${input.taskId}`,
      kind,
      title: `${driveLabel} · 库整理${statusLabel}`,
      body: parts.join("；"),
      createdAt: new Date().toISOString(),
      trigger: input.trigger ?? "user",
      accountId: input.accountId,
      connectedStorageId: input.connectedStorageId,
    };

    const inserted = await repository.appendStandaloneNotification({
      accountId: input.accountId,
      connectedStorageId: input.connectedStorageId,
      notification,
    });
    if (!inserted) return false;

    const settings = getAccountScopedSettings(input.accountId);
    await Promise.allSettled([
      sendPushNotifications({ repository: settings, notification }),
      sendMessagingNotifications({
        accountId: input.accountId,
        title: notification.title,
        text: notification.body,
      }),
    ]);
    return true;
  } catch (error) {
    console.error(`[library-org-notify] 发送库整理结果通知失败 (${input.taskId}): ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** 扫描近期已完成但尚未发送汇总通知的自动整理任务，确保最终成功/失败数量及时送达通知与 IM。 */
export async function notifyCompletedAutoOrganizationTasks(poolOverride?: Pool): Promise<void> {
  const pool = poolOverride ?? getLibraryPool();
  try {
    const completed = await pool.query<{
      account_id: string;
      connected_storage_id: string;
      task_id: string;
      config_id: string;
    }>(
      `SELECT t.account_id, t.connected_storage_id, t.task_id, t.config_id
         FROM library_auto_organization_tasks t
         JOIN library_scan_tasks st
           ON st.account_id=t.account_id AND st.connected_storage_id=t.connected_storage_id AND st.task_id=t.task_id
        WHERE t.status='completed'
          AND t.config_id NOT LIKE 'msg\\_%' ESCAPE '\\'
          AND NOT EXISTS (
            SELECT 1 FROM library_organization_plans p
             WHERE p.account_id=t.account_id AND p.connected_storage_id=t.connected_storage_id AND p.task_id=t.task_id
               AND (p.status='running' OR (p.execute_requested=true AND p.status IN ('planned','paused')))
          )
          AND NOT EXISTS (
            SELECT 1 FROM notifications n
             WHERE n.id = 'lib_org_' || t.task_id || '_completed'
          )
        ORDER BY t.updated_at DESC
        LIMIT 5`,
    );

    for (const row of completed.rows) {
      await emitLibraryOrganizationSummaryNotification(
        {
          accountId: row.account_id,
          connectedStorageId: row.connected_storage_id,
          taskId: row.task_id,
          trigger: row.task_id.startsWith("daily:") ? "scheduled" : "user",
          outcome: "completed",
        },
        pool,
      );
    }
  } catch (error) {
    console.error(`[library-org-notify] 巡检已完成自动整理任务失败: ${error instanceof Error ? error.message : String(error)}`);
  }
}
