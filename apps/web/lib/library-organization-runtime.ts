import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { getStorageBrand, isRegisteredStorageProvider, parseGuangYaUid, type ConnectedStorage } from "@media-track/workflow";
import {
  buildOrganizationPlan,
  createStorageOrganizationStorage,
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  emitLibraryTaskLog,
  getGuangYaWriteCoordinator,
  LibraryOrganizer,
  OrganizationAuthorizationError,
  PostgresAutoOrganizationStore,
  PostgresIdentificationStore,
  PostgresOrganizationStore,
  PostgresOrganizedIndexStore,
  PostgresLibraryStore,
  PostgresScanStore,
  type OrganizationPlan,
  type OrganizationScope,
  type OrganizationStorage,
} from "@media-track/workflow/library";
import { getLibraryPool, getLibraryReadServices } from "./library-runtime";
import { emitLibraryOrganizationSummaryNotification } from "./library-organization-notifier";
import { getLibraryStorageExecutor, getWorkflowRepository } from "./workflow-runtime";
import { createGuangYaAuthHooks } from "./guangya-auth-runtime";
import { isDemoMode } from "./demo-mode";

const DEFAULT_PREVIEW_FILES = 50;
const MAX_EXECUTE_OPERATIONS = 30;

export class LibraryOrganizationRuntimeError extends Error {
  constructor(readonly code: "storage_not_found" | "storage_frozen" | "credentials_invalid" | "organization_conflict", message: string) { super(message); this.name = "LibraryOrganizationRuntimeError"; }
}

export interface PreviewOrganizationInput {
  fileIds?: readonly string[];
  afterFileId?: string;
  limit?: number;
}

interface OrganizationRuntimeOptions {
  storageFactory: (authorizedRoots: readonly string[]) => Promise<OrganizationStorage>;
}

export class OrganizationRuntimeService {
  readonly store: PostgresOrganizationStore;
  readonly organizedIndexStore: PostgresOrganizedIndexStore;
  private readonly libraryStore: PostgresLibraryStore;

  constructor(
    readonly scope: OrganizationScope,
    private readonly options: OrganizationRuntimeOptions,
    private readonly pool = getLibraryPool(),
    private readonly accountKey: string | null = null,
    private readonly coordinator: ReturnType<typeof getGuangYaWriteCoordinator> | null = null,
    private readonly primeSourceAncestors = false,
  ) {
    this.store = new PostgresOrganizationStore(pool);
    this.organizedIndexStore = new PostgresOrganizedIndexStore(pool);
    this.libraryStore = new PostgresLibraryStore(pool);
  }

  async preview(taskId: string, selection: PreviewOrganizationInput = {}): Promise<OrganizationPlan> {
    const limit = selection.limit ?? DEFAULT_PREVIEW_FILES;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError("预览文件批次必须为1至100");
    const provisional = await this.store.derivePlanInput(this.scope,taskId,{...selection,limit,operationKey:"pending"});
    const authorized = await this.store.authorizePlan(provisional);
    const digest = createHash("sha256").update(JSON.stringify({
      scope:this.scope,taskId,sourceRoots:authorized.sourceRoots,targetRoots:authorized.targetRoots,
      templates:authorized.templates,files:authorized.confirmedFiles.map(({fileId,identity}) => ({fileId,identity})),
      skips:authorized.preSkippedFiles,selection:{afterFileId:selection.afterFileId ?? null,limit:selection.fileIds ? null : limit},
    })).digest("hex").slice(0,40);
    const operationKey = `org_${digest}`;
    const candidate=buildOrganizationPlan({...authorized,operationKey});
    if(candidate.operations.length>200) throw new LibraryOrganizationRuntimeError("organization_conflict","该批次会生成超过200个网盘操作，请缩小文件选择后重新预览。");
    const storage = await this.storageFor(authorized.sourceRoots, authorized.targetRoots);
    return new LibraryOrganizer({ store: this.store, storage }).plan({...authorized,operationKey});
  }

  async executeSlice(taskId: string, operationKey: string): Promise<OrganizationPlan> {
    if (process.env.MEDIA_TRACK_REHEARSAL === "1") throw new LibraryOrganizationRuntimeError("organization_conflict","演练模式禁止真实网盘写入。");
    return this.withWriteFence(async () => {
      const existing = await this.store.get(this.scope, taskId, operationKey);
      if (!existing) throw new LibraryOrganizationRuntimeError("organization_conflict","整理清单不存在。");
      await this.store.authorizeExecution(existing);
      const storage = await this.storageFor(existing.sourceRootIds, existing.targetRootIds);
      if (this.primeSourceAncestors) {
        await this.primeAncestorDirectories(taskId, existing, storage);
      }
      const organizer = new LibraryOrganizer({
        store: this.store,
        storage,
        lookupFileOriginalNames: (fileIds) => this.lookupFileHistoricalNames(fileIds),
        onFileReplaced: (event) => this.cleanupReplacedFile(event.replacedFileId),
      });
      const concurrency = await this.store.getTaskOrganizeConcurrency(this.scope, taskId);
      const execution = await organizer.execute(this.scope, taskId, operationKey, {
        maxOperations: MAX_EXECUTE_OPERATIONS,
        concurrency,
        maxConsecutiveFailures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
      });
      await this.assertWriteFence();
      await this.syncVerifiedLocations(execution.plan, storage);
      const templateFingerprint = await this.store.getTaskTemplateFingerprint(this.scope, taskId);
      const latestPlan = (await this.store.get(this.scope, taskId, operationKey)) ?? execution.plan;
      await this.recordVerifiedIndexEntries(latestPlan, templateFingerprint);
      if (execution.circuitBreaker) {
        await this.markAutoOrganizationHalted(taskId, operationKey, execution.circuitBreaker);
        if (this.pool === getLibraryPool()) {
          await emitLibraryOrganizationSummaryNotification(
            {
              accountId: this.scope.accountId,
              connectedStorageId: this.scope.connectedStorageId,
              taskId,
              trigger: taskId.startsWith("daily:") ? "scheduled" : "user",
              outcome: "halted",
              haltReason: execution.circuitBreaker.lastError,
            },
            this.pool,
          );
        }
      } else if (latestPlan.status === "completed" && this.pool === getLibraryPool()) {
        const autoPending = await this.pool
          .query<{ found: boolean }>(
            `SELECT EXISTS(
               SELECT 1 FROM library_auto_organization_tasks
                WHERE account_id=$1 AND connected_storage_id=$2 AND task_id=$3
                  AND status IN ('idle','planning','requested')
             ) AS found`,
            [this.scope.accountId, this.scope.connectedStorageId, taskId],
          )
          .catch(() => ({ rows: [{ found: false }] }));
        if (!autoPending.rows[0]?.found) {
          await emitLibraryOrganizationSummaryNotification(
            {
              accountId: this.scope.accountId,
              connectedStorageId: this.scope.connectedStorageId,
              taskId,
              trigger: taskId.startsWith("daily:") ? "scheduled" : "user",
              outcome: "completed",
              dedupeKey: latestPlan.operationKey,
            },
            this.pool,
          );
        }
      }
      return latestPlan;
    });
  }

  async drainRequested(limit = 1): Promise<number> {
    await this.recoverVerifiedBindings(1);
    const requested = await this.store.listRequested(this.scope,Math.min(20,Math.max(1,limit)));
    let processed = 0;
    for (const item of requested) {
      try {
        const plan = await this.executeSlice(item.taskId,item.operationKey);
        processed += 1;
        if (plan.status === "completed" || !plan.executeRequested) continue;
      } catch (error) {
        if (error instanceof OrganizationAuthorizationError) {
          const message = error.message;
          await this.store
            .abandonStalePlan(this.scope, item.taskId, item.operationKey, message, new Date().toISOString())
            .catch(() => false);
          console.warn(
            `[library-organization-runtime] abandoned stale plan task=${item.taskId} key=${item.operationKey} storage=${this.scope.connectedStorageId}: ${message}`,
          );
          continue;
        }
        throw error;
      }
    }
    return processed;
  }

  async recoverVerifiedBindings(limit = 1): Promise<number> {
    const keys=await this.store.listVerifiedLocationPlanKeys(this.scope,Math.min(20,Math.max(1,limit)));
    let recovered=0;
    for (const key of keys) {
      try {
        await this.withWriteFence(async()=>{
          const plan=await this.store.get(this.scope,key.taskId,key.operationKey);
          if (plan) {
            await this.store.authorizeExecution(plan);
            const storage = await this.storageFor(plan.sourceRootIds, plan.targetRootIds);
            await this.syncVerifiedLocations(plan, storage);
          }
          await this.assertWriteFence();
        });
        recovered+=1;
      } catch (error) {
        if (error instanceof OrganizationAuthorizationError) {
          console.warn(
            `[library-organization-runtime] skipped stale verified recovery task=${key.taskId} key=${key.operationKey} storage=${this.scope.connectedStorageId}: ${error.message}`,
          );
          continue;
        }
        throw error;
      }
    }
    return recovered;
  }

  private async syncVerifiedLocations(plan: OrganizationPlan, storage: OrganizationStorage): Promise<void> {
    const pending=await this.store.listVerifiedLocationsToSync(this.scope,plan.taskId,plan.operationKey,200);
    for (const operation of pending) {
      const current=await storage.read(operation.fileId,[operation.parentId]);
      if (!current || current.fileId!==operation.fileId || current.parentId!==operation.parentId || current.name!==operation.name || current.isDirectory) continue;
      const parentOfTargetDirectoryId=await this.resolveTargetDirectoryParent(storage,operation.targetRootId,operation.relativePath,operation.parentId);
      await this.libraryStore.updateVerifiedOrganizationLocation({
        accountId:this.scope.accountId,connectedStorageId:this.scope.connectedStorageId,taskId:plan.taskId,
        operationKey:plan.operationKey,fileId:operation.fileId,parentDirectoryId:operation.parentId,name:operation.name,
        ...(parentOfTargetDirectoryId!==undefined?{parentOfTargetDirectoryId}:{}),
      });
    }
  }

  private async resolveTargetDirectoryParent(storage: OrganizationStorage,targetRootId:string,relativePath:string,targetParentId:string):Promise<string|undefined> {
    const segments=relativePath.split("/").slice(0,-1);
    let parent=targetRootId;
    if (!segments.length) return undefined;
    for (const name of segments) {
      const matches=(await storage.list(parent)).filter((item)=>item.name===name&&item.isDirectory&&item.parentId===parent);
      if (matches.length!==1) return undefined;
      const directory=matches[0]!;
      if (directory.fileId===targetParentId) return parent;
      parent=directory.fileId;
    }
    return undefined;
  }

  private async storageFor(sourceRoots: readonly string[], targetRoots: readonly string[]): Promise<OrganizationStorage> {
    return this.options.storageFactory([...new Set([...sourceRoots, ...targetRoots])]);
  }

  private async recordVerifiedIndexEntries(plan: OrganizationPlan, templateFingerprint: string): Promise<void> {
    const now = new Date().toISOString();
    const verifiedForStrm: Array<{
      fileId: string;
      targetRootId: string;
      organizedName: string;
      organizedRelativePath: string;
      identity: OrganizationPlan["operations"][number]["identity"];
    }> = [];
    for (const op of plan.operations) {
      if (op.status !== "verified" || op.fileId !== op.pairedFileId || !op.targetParentId) continue;
      await this.organizedIndexStore.upsertOrganized({
        scope: this.scope,
        fileId: op.fileId,
        parentDirectoryId: op.targetParentId,
        targetRootId: op.targetRootId,
        organizedName: op.targetName,
        organizedRelativePath: op.targetRelativePath,
        templateFingerprint,
        source: "organization",
        identity: op.identity,
        now,
      });
      verifiedForStrm.push({
        fileId: op.fileId,
        targetRootId: op.targetRootId,
        organizedName: op.targetName,
        organizedRelativePath: op.targetRelativePath,
        identity: op.identity,
      });
    }
    if (verifiedForStrm.length > 0 && this.pool === getLibraryPool()) {
      void import("./strm-runtime")
        .then(({ onOrganizationVerifiedForStrm }) =>
          onOrganizationVerifiedForStrm(this.scope, verifiedForStrm),
        )
        .catch(() => undefined);
    }
  }

  /** 连续失败触发熔断时同步标记对应自动整理检查点，避免后台自动续批重试。 */
  private async markAutoOrganizationHalted(
    taskId: string,
    operationKey: string,
    info: { consecutiveFailures: number; remainingPlanned: number; lastError: string },
  ): Promise<void> {
    try {
      await this.pool.query(
        `UPDATE library_auto_organization_tasks
            SET status='failed',
                lease_id=NULL,
                lease_expires_at=NULL,
                last_error=$4,
                updated_at=$5
          WHERE account_id=$1
            AND connected_storage_id=$2
            AND task_id=$3
            AND (operation_key=$6 OR operation_key IS NULL)
            AND status IN ('planning','requested')`,
        [
          this.scope.accountId,
          this.scope.connectedStorageId,
          taskId,
          `连续失败 ${info.consecutiveFailures} 项已自动停止（剩余 ${info.remainingPlanned} 项待处理）：${info.lastError || "未知错误"}`.slice(0, 500),
          new Date().toISOString(),
          operationKey,
        ],
      );
    } catch {
      // 自动整理检查点表尚未初始化或不存在对应记录时不影响手工清单熔断状态
    }
  }

  /** 对列表派生写范围网盘（光鸭/123/天翼），从授权来源根自顶向下逐级列出祖先目录，实证嵌套子目录归属。 */
  private async primeAncestorDirectories(
    taskId: string,
    plan: OrganizationPlan,
    storage: OrganizationStorage,
  ): Promise<void> {
    const sourceRootSet = new Set(plan.sourceRootIds);
    const pendingParents = [...new Set(
      plan.operations
        .filter((operation) => operation.status !== "verified")
        .map((operation) => operation.originalParentId)
        .filter((parentId) => !sourceRootSet.has(parentId)),
    )];
    if (pendingParents.length === 0) return;

    const chains = await this.store.listOperationSourceAncestors(this.scope, taskId, pendingParents);
    const listed = new Set<string>();
    for (const chain of chains) {
      for (const ancestorId of chain) {
        if (listed.has(ancestorId)) continue;
        listed.add(ancestorId);
        try {
          await storage.list(ancestorId);
        } catch (error) {
          if (isFatalPrimeError(error)) throw error;
        }
      }
    }
  }

  private async lookupFileHistoricalNames(fileIds: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>> {
    const result = new Map<string, string[]>();
    const uniqueIds = [...new Set(fileIds.filter(Boolean))];
    if (uniqueIds.length === 0) return result;
    const append = (fileId: string, value: string | null | undefined) => {
      if (!value || !value.trim()) return;
      const list = result.get(fileId) ?? [];
      if (!list.includes(value)) list.push(value);
      result.set(fileId, list);
    };
    const [scanRows, opRows, idxRows] = await Promise.all([
      this.pool
        .query<{ file_id: string; name: string; path: string }>(
          `SELECT file_id, name, path FROM library_scan_files
            WHERE account_id=$1 AND connected_storage_id=$2 AND file_id=ANY($3::text[])`,
          [this.scope.accountId, this.scope.connectedStorageId, uniqueIds],
        )
        .catch(() => ({ rows: [] as Array<{ file_id: string; name: string; path: string }> })),
      this.pool
        .query<{ file_id: string; original_name: string }>(
          `SELECT file_id, original_name FROM library_organization_operations
            WHERE account_id=$1 AND connected_storage_id=$2 AND file_id=ANY($3::text[])`,
          [this.scope.accountId, this.scope.connectedStorageId, uniqueIds],
        )
        .catch(() => ({ rows: [] as Array<{ file_id: string; original_name: string }> })),
      this.pool
        .query<{ file_id: string; organized_name: string; organized_relative_path: string }>(
          `SELECT file_id, organized_name, organized_relative_path FROM library_organized_index
            WHERE account_id=$1 AND connected_storage_id=$2 AND file_id=ANY($3::text[])`,
          [this.scope.accountId, this.scope.connectedStorageId, uniqueIds],
        )
        .catch(() => ({ rows: [] as Array<{ file_id: string; organized_name: string; organized_relative_path: string }> })),
    ]);
    for (const row of scanRows.rows) {
      append(row.file_id, row.name);
      append(row.file_id, row.path);
    }
    for (const row of opRows.rows) {
      append(row.file_id, row.original_name);
    }
    for (const row of idxRows.rows) {
      append(row.file_id, row.organized_name);
      append(row.file_id, row.organized_relative_path);
    }
    return result;
  }

  private async cleanupReplacedFile(replacedFileId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "DELETE FROM library_file_bindings WHERE account_id=$1 AND connected_storage_id=$2 AND file_id=$3",
        [this.scope.accountId, this.scope.connectedStorageId, replacedFileId],
      );
      const hasIndex = await client.query<{ exists: boolean }>(
        "SELECT to_regclass('public.library_organized_index') IS NOT NULL AS exists",
      );
      if (hasIndex.rows[0]?.exists) {
        await client.query(
          "DELETE FROM library_organized_index WHERE account_id=$1 AND connected_storage_id=$2 AND file_id=$3",
          [this.scope.accountId, this.scope.connectedStorageId, replacedFileId],
        );
      }
      await client.query(
        "DELETE FROM library_scan_files WHERE account_id=$1 AND connected_storage_id=$2 AND file_id=$3",
        [this.scope.accountId, this.scope.connectedStorageId, replacedFileId],
      );
      await client.query("COMMIT");
      if (this.pool === getLibraryPool()) {
        void import("./strm-runtime")
          .then(({ onOrganizationFileReplacedForStrm }) =>
            onOrganizationFileReplacedForStrm(this.scope, replacedFileId),
          )
          .catch(() => undefined);
      }
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async withWriteFence<T>(run: () => Promise<T>): Promise<T> {
    if (!this.accountKey || !this.coordinator) return run();
    return this.coordinator.run([this.accountKey], async () => {
      await this.assertWriteFence();
      const result = await run();
      await this.assertWriteFence();
      return result;
    });
  }

  private async assertWriteFence(): Promise<void> {
    if (this.accountKey && this.coordinator) await this.coordinator.assertHeld(this.accountKey);
  }
}

export async function getLibraryOrganizationService(accountId: string, connectedStorageId: string): Promise<OrganizationRuntimeService> {
  if (isDemoMode()) throw new LibraryOrganizationRuntimeError("storage_not_found","演示模式不提供真实网盘整理操作");
  if (!accountId.trim() || !connectedStorageId.trim()) throw new LibraryOrganizationRuntimeError("storage_not_found","请先选择有效的网盘连接。");
  const scope = {accountId,connectedStorageId};
  const storage = (await getWorkflowRepository().listConnectedStorages(accountId)).find((row) => row.id === connectedStorageId);
  if (!storage || storage.accountId !== accountId || !isRegisteredStorageProvider(storage.provider)) {
    throw new LibraryOrganizationRuntimeError("storage_not_found","找不到该账号的网盘连接。");
  }
  if (storage.status !== "active") throw new LibraryOrganizationRuntimeError("storage_frozen","该网盘连接已冻结，请重新绑定后再试。");

  let accountKey: string | null = null;
  let coordinator: ReturnType<typeof getGuangYaWriteCoordinator> | null = null;
  let guangyaAuth: ReturnType<typeof createGuangYaAuthHooks> | null = null;
  if (storage.provider === "guangya") {
    const creds = credentials(storage);
    const providerUid = storage.providerUid.trim() || parseGuangYaUid(creds.accessToken)?.trim() || creds.deviceId.trim();
    if (!providerUid) throw new LibraryOrganizationRuntimeError("credentials_invalid","光鸭连接身份信息不可用，请重新绑定。");
    guangyaAuth = createGuangYaAuthHooks({accountId,connectedStorageId,providerUid,credentials:creds,rawCredentialDeviceId:creds.deviceId,connectionMarker:connectionMarker(storage.payload)});
    accountKey = `guangya:${providerUid}`;
    coordinator = getGuangYaWriteCoordinator();
  }

  const auth = guangyaAuth;
  const fence = coordinator;
  const storageFactory = async (authorizedRoots: readonly string[]): Promise<OrganizationStorage> => {
    const executor = await getLibraryStorageExecutor(accountId, connectedStorageId, authorizedRoots);
    const organizationStorage = createStorageOrganizationStorage(executor);
    if (!auth || !accountKey || !fence) return organizationStorage;
    return checkedGuangYaStorage(organizationStorage, async () => {
      await fence.assertHeld(accountKey);
      if (!(await auth.loadCurrentCredentials())) {
        throw new LibraryOrganizationRuntimeError("storage_frozen","光鸭连接已冻结或凭证已变更，整理已停止。");
      }
      await fence.assertHeld(accountKey);
    });
  };
  const primeAncestors = getStorageBrand(storage.provider).writeScope === "listed";
  return new OrganizationRuntimeService(scope,{storageFactory},getLibraryPool(),accountKey,coordinator,primeAncestors);
}

function isFatalPrimeError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name.endsWith("AuthError") || error.name.includes("ConnectionChanged")) return true;
  return /(?:AUTH_FAILED|AUTH_REQUIRED|CONNECTION_CHANGED|FENCE|STORAGE_FROZEN)/iu.test(error.message);
}

function checkedGuangYaStorage(storage: OrganizationStorage, beforeWrite: () => Promise<void>): OrganizationStorage {
  return {
    list: (parentId) => storage.list(parentId),
    read: (fileId, knownParentIds) => storage.read(fileId, knownParentIds),
    async createDir(parentId, name) {
      await beforeWrite();
      return storage.createDir(parentId, name);
    },
    async rename(fileId, name) {
      await beforeWrite();
      await storage.rename(fileId, name);
    },
    async move(fileId, parentId) {
      await beforeWrite();
      await storage.move(fileId, parentId);
    },
    ...(storage.deleteFile
      ? {
          async deleteFile(fileId: string, parentId: string) {
            await beforeWrite();
            await storage.deleteFile!(fileId, parentId);
          },
        }
      : {}),
  };
}

function credentials(storage: ConnectedStorage): {accessToken:string;refreshToken:string;deviceId:string} {
  if (!storage.payload || typeof storage.payload !== "object" || Array.isArray(storage.payload)) throw new LibraryOrganizationRuntimeError("credentials_invalid","光鸭连接凭证不可用，请重新绑定。");
  const value=storage.payload as Record<string,unknown>;
  const accessToken=read(value,"accessToken","access_token"); const refreshToken=read(value,"refreshToken","refresh_token");
  const deviceId=read(value,"deviceId","device_id");
  if (!accessToken || !refreshToken) throw new LibraryOrganizationRuntimeError("credentials_invalid","光鸭连接凭证不可用，请重新绑定。");
  return {accessToken,refreshToken,deviceId};
}
function read(value:Record<string,unknown>,camel:string,snake:string):string { return typeof value[camel]==="string"?String(value[camel]):typeof value[snake]==="string"?String(value[snake]):""; }
function connectionMarker(payload: unknown): string {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "";
  const meta=(payload as Record<string,unknown>).meta;
  return meta && typeof meta === "object" && !Array.isArray(meta) && typeof (meta as Record<string,unknown>).connectedAt === "string" ? String((meta as Record<string,unknown>).connectedAt).trim() : "";
}

export type OrganizationWorkStage = "scanning" | "identifying" | "organizing" | "idle";

export interface ActiveScanTaskSummary {
  taskId: string;
  configId: string;
  status: string;
  directoriesDone: number;
  directoriesDiscovered: number;
  filesDiscovered: number;
  updatedAt: string;
}

export interface ActiveOrganizationWorkSummary {
  hasActiveWork: boolean;
  stage: OrganizationWorkStage;
  latestScanTask: ActiveScanTaskSummary | null;
  activePlanCount: number;
  activeIdentificationCount: number;
  activeAutoTaskCount: number;
  pendingConfirmCount: number;
}

interface LatestScanRow {
  task_id: string;
  config_id: string;
  status: string;
  directories_done: number;
  directories_discovered: number;
  files_discovered: number;
  updated_at: string;
}

/** 统一判定当前账号与网盘下是否存在活跃的扫描、识别、自动整理或手动整理计划，并统计待手动确认数量。 */
export async function getStorageActiveOrganizationWork(
  pool: Pool,
  scope: OrganizationScope,
  options?: { ensureSchemas?: boolean },
): Promise<ActiveOrganizationWorkSummary> {
  if (options?.ensureSchemas) {
    await Promise.all([
      new PostgresScanStore(pool).ensureSchema(),
      new PostgresIdentificationStore(pool).ensureSchema(),
      new PostgresOrganizationStore(pool).ensureSchema(),
      new PostgresAutoOrganizationStore(pool).ensureSchema(),
      new PostgresLibraryStore(pool).ensureSchema(),
    ]);
  }

  const [scanTaskResult, activePlansResult, activeIdResult, activeAutoResult, pendingResult] = await Promise.all([
    pool.query<LatestScanRow>(
      `SELECT task_id, config_id, status, directories_done, directories_discovered, files_discovered, updated_at
         FROM library_scan_tasks
        WHERE account_id=$1 AND connected_storage_id=$2 AND config_id NOT LIKE 'msg\\_%' ESCAPE '\\'
        ORDER BY updated_at DESC, task_id DESC
        LIMIT 1`,
      [scope.accountId, scope.connectedStorageId],
    ),
    pool.query<{ active_count: string }>(
      `SELECT COUNT(*)::text AS active_count
         FROM library_organization_plans
        WHERE account_id=$1 AND connected_storage_id=$2
          AND (status='running' OR (execute_requested=true AND status IN ('planned','paused')))`,
      [scope.accountId, scope.connectedStorageId],
    ),
    pool.query<{ active_count: string }>(
      `SELECT COUNT(*)::text AS active_count
         FROM library_identification_jobs
        WHERE account_id=$1 AND connected_storage_id=$2
          AND task_id NOT LIKE 'msg\\_%' ESCAPE '\\'
          AND status IN ('waiting','pending','running')`,
      [scope.accountId, scope.connectedStorageId],
    ).catch(() => ({ rows: [{ active_count: "0" }] })),
    pool.query<{ active_count: string }>(
      `SELECT COUNT(*)::text AS active_count
         FROM library_auto_organization_tasks
        WHERE account_id=$1 AND connected_storage_id=$2
          AND status IN ('planning','requested')`,
      [scope.accountId, scope.connectedStorageId],
    ).catch(() => ({ rows: [{ active_count: "0" }] })),
    pool.query<{ pending_count: string }>(
      `WITH latest_per_file AS (
         SELECT DISTINCT ON (i.file_id)
                i.file_id, i.status
           FROM library_scan_identifications i
           JOIN library_scan_tasks t
             ON t.account_id = i.account_id
            AND t.connected_storage_id = i.connected_storage_id
            AND t.task_id = i.task_id
          WHERE i.account_id = $1
            AND i.connected_storage_id = $2
            AND t.config_id NOT LIKE 'msg\\_%' ESCAPE '\\'
          ORDER BY i.file_id, i.updated_at DESC, i.task_id DESC
       )
       SELECT COUNT(*) FILTER (WHERE l.status IN ('pending','failed'))::text AS pending_count
         FROM latest_per_file l
        WHERE NOT EXISTS (
          SELECT 1 FROM library_file_bindings b
           WHERE b.account_id = $1
             AND b.connected_storage_id = $2
             AND b.file_id = l.file_id
        )`,
      [scope.accountId, scope.connectedStorageId],
    ).catch(() => ({ rows: [{ pending_count: "0" }] })),
  ]);

  const latestScanTask = scanTaskResult.rows[0]
    ? {
        taskId: scanTaskResult.rows[0].task_id,
        configId: scanTaskResult.rows[0].config_id,
        status: scanTaskResult.rows[0].status,
        directoriesDone: Number(scanTaskResult.rows[0].directories_done),
        directoriesDiscovered: Number(scanTaskResult.rows[0].directories_discovered),
        filesDiscovered: Number(scanTaskResult.rows[0].files_discovered),
        updatedAt: scanTaskResult.rows[0].updated_at,
      }
    : null;

  const activePlanCount = Number(activePlansResult.rows[0]?.active_count ?? 0);
  const activeIdentificationCount = Number(activeIdResult.rows[0]?.active_count ?? 0);
  const activeAutoTaskCount = Number(activeAutoResult.rows[0]?.active_count ?? 0);
  const pendingConfirmCount = Number(pendingResult.rows[0]?.pending_count ?? 0);

  const scanRunning = Boolean(latestScanTask && ["queued", "running", "cancelling"].includes(latestScanTask.status));
  const hasActiveWork = scanRunning || activePlanCount > 0 || activeIdentificationCount > 0 || activeAutoTaskCount > 0;
  const stage: OrganizationWorkStage = scanRunning
    ? "scanning"
    : activePlanCount > 0 || activeAutoTaskCount > 0
      ? "organizing"
      : activeIdentificationCount > 0
        ? "identifying"
        : "idle";

  return {
    hasActiveWork,
    stage,
    latestScanTask,
    activePlanCount,
    activeIdentificationCount,
    activeAutoTaskCount,
    pendingConfirmCount,
  };
}

export interface StopLibraryOrganizationResult {
  stoppedPlans: number;
  stoppedScanTasks: number;
  stoppedIdentificationJobs: number;
  stoppedAutoTasks: number;
  stopped: boolean;
}

/** 立即停止指定账号与网盘下正在运行或排队中的扫描、识别与整理任务（不影响机器人消息任务）。 */
export async function stopLibraryOrganizationForStorage(
  accountId: string,
  connectedStorageId: string,
  poolOverride?: Pool,
): Promise<StopLibraryOrganizationResult> {
  const scope: OrganizationScope = { accountId, connectedStorageId };
  const { pool, scanStore } = await getLibraryReadServices(scope, poolOverride);
  const organizationStore = new PostgresOrganizationStore(pool);
  const identificationStore = new PostgresIdentificationStore(pool);
  const autoOrganizationStore = new PostgresAutoOrganizationStore(pool);
  await Promise.all([
    scanStore.ensureSchema(),
    identificationStore.ensureSchema(),
    organizationStore.ensureSchema(),
    autoOrganizationStore.ensureSchema(),
  ]);

  const now = new Date().toISOString();
  const activePlans = await organizationStore.listActivePlans(scope, 100);
  let stoppedPlans = 0;
  for (const plan of activePlans) {
    if (await organizationStore.pause(scope, plan.taskId, plan.operationKey, now)) {
      stoppedPlans += 1;
    }
  }
  const resetRunningOperations = await organizationStore.resetStaleRunningOperations(scope, now);

  const [autoResult, scanResult, identificationResult] = await Promise.all([
    pool.query<{ task_id: string }>(
      `UPDATE library_auto_organization_tasks
          SET status='paused',
              lease_id=NULL,
              lease_expires_at=NULL,
              last_error=$3,
              updated_at=$4
        WHERE account_id=$1
          AND connected_storage_id=$2
          AND status IN ('planning','requested')
       RETURNING task_id`,
      [accountId, connectedStorageId, "用户已手动停止整理。", now],
    ),
    pool.query<{ task_id: string }>(
      `UPDATE library_scan_tasks
          SET status='cancelled',
              lease_id=NULL,
              lease_expires_at=NULL,
              updated_at=$3
        WHERE account_id=$1
          AND connected_storage_id=$2
          AND config_id NOT LIKE 'msg\\_%' ESCAPE '\\'
          AND status IN ('queued','running','cancelling')
       RETURNING task_id`,
      [accountId, connectedStorageId, now],
    ),
    pool.query(
      `UPDATE library_identification_jobs
          SET status='cancelled',
              lease_id=NULL,
              lease_expires_at=NULL,
              last_error=$3,
              updated_at=$4
        WHERE account_id=$1
          AND connected_storage_id=$2
          AND task_id NOT LIKE 'msg\\_%' ESCAPE '\\'
          AND status IN ('waiting','pending','running')`,
      [accountId, connectedStorageId, "用户已手动停止整理。", now],
    ),
  ]);

  const stoppedAutoTasks = autoResult.rowCount ?? 0;
  const stoppedScanTasks = scanResult.rowCount ?? 0;
  const stoppedIdentificationJobs = identificationResult.rowCount ?? 0;
  const stopped =
    stoppedPlans + stoppedScanTasks + stoppedIdentificationJobs + stoppedAutoTasks + resetRunningOperations > 0;
  if (stopped) {
    emitLibraryTaskLog({
      accountId,
      connectedStorageId,
      stage: "system",
      level: "warn",
      actionText: null,
      message: "已手动停止当前网盘的扫描、识别与整理任务。",
    });
  }
  if (stopped && !poolOverride) {
    const taskIds = new Set<string>([
      ...activePlans.map((plan) => plan.taskId),
      ...autoResult.rows.map((row) => row.task_id),
      ...scanResult.rows.map((row) => row.task_id),
    ]);
    for (const stoppedTaskId of taskIds) {
      await emitLibraryOrganizationSummaryNotification(
        {
          accountId,
          connectedStorageId,
          taskId: stoppedTaskId,
          trigger: stoppedTaskId.startsWith("daily:") ? "scheduled" : "user",
          outcome: "stopped",
        },
        pool,
      );
    }
  }
  return {
    stoppedPlans,
    stoppedScanTasks,
    stoppedIdentificationJobs,
    stoppedAutoTasks,
    stopped,
  };
}
