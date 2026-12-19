import type { Pool } from "pg";
import { getStorageBrand, parseGuangYaUid, type StorageExecutor } from "@media-track/workflow";
import {
  detectQualityDuplicates,
  getGuangYaWriteCoordinator,
  planSafeQualityDuplicateDeletion,
  PostgresLibraryStore,
  PostgresScanStore,
  type OrganizationScope,
  type QualityDuplicateReport,
} from "@media-track/workflow/library";
import { isDemoMode } from "./demo-mode";
import { getLibraryPool, LibraryRuntimeError } from "./library-runtime";
import { getLibraryStorageExecutor, getWorkflowRepository } from "./workflow-runtime";

export interface DeleteQualityDuplicatesResult {
  deletedFileIds: string[];
  deletedSubtitleIds: string[];
  failed: Array<{ fileId: string; reason: string }>;
  reclaimedBytes: number;
}

export async function listQualityDuplicatesForStorage(
  scope: OrganizationScope,
  poolOverride?: Pool,
): Promise<QualityDuplicateReport> {
  const pool = poolOverride ?? getLibraryPool();
  const scanStore = new PostgresScanStore(pool);
  const libraryStore = new PostgresLibraryStore(pool);
  await Promise.all([scanStore.ensureSchema(), libraryStore.ensureSchema()]);
  return detectQualityDuplicates(pool, scope);
}

/**
 * 在用户二次确认后删除指定低分辨率冗余文件（及可选对应独占外挂字幕），并同步清理库索引。
 * 严格经过：演示/演练拦截 → 二次检测防 TOCTOU → 最高画质保底校验 → 写锁与祖先预热 → 删除回读确认 → PG 清理。
 */
export async function deleteQualityDuplicatesForStorage(
  scope: OrganizationScope,
  input: { fileIds: readonly string[]; includeCompanionSubtitles?: boolean },
  options?: {
    poolOverride?: Pool;
    executorFactory?: (authorizedRoots: readonly string[]) => Promise<StorageExecutor>;
  },
): Promise<DeleteQualityDuplicatesResult> {
  if (isDemoMode()) {
    throw new LibraryRuntimeError("storage_frozen", "演示站只读，禁止删除网盘文件。");
  }
  if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
    throw new LibraryRuntimeError("storage_frozen", "演练模式禁止真实网盘删除。");
  }

  const pool = options?.poolOverride ?? getLibraryPool();
  const report = await listQualityDuplicatesForStorage(scope, pool);
  const includeSubs = input.includeCompanionSubtitles ?? true;
  const plan = planSafeQualityDuplicateDeletion(report, input.fileIds, includeSubs);

  if (plan.videos.length === 0) {
    return {
      deletedFileIds: [],
      deletedSubtitleIds: [],
      failed: plan.rejected,
      reclaimedBytes: 0,
    };
  }

  const repo = getWorkflowRepository();
  const storage = options?.executorFactory
    ? null
    : (await repo.listConnectedStorages(scope.accountId)).find((item) => item.id === scope.connectedStorageId) ?? null;

  if (!options?.executorFactory) {
    if (!storage) {
      throw new LibraryRuntimeError("storage_not_found", "未找到该网盘连接。");
    }
    if (storage.status === "frozen") {
      throw new LibraryRuntimeError("storage_frozen", "网盘连接已冻结，请重新绑定后再删除文件。");
    }
  }

  const authorizedRoots = await collectAuthorizedRoots(pool, scope, storage?.moviesCid ?? null, storage?.tvCid ?? null);
  const accountKey = storage && getStorageBrand(storage.provider).provider === "guangya"
    ? parseGuangYaUid(storage.providerUid)
    : null;
  const coordinator = accountKey ? getGuangYaWriteCoordinator() : null;

  const runDelete = async (): Promise<DeleteQualityDuplicatesResult> => {
    const executor = options?.executorFactory
      ? await options.executorFactory(authorizedRoots)
      : await getLibraryStorageExecutor(scope.accountId, scope.connectedStorageId, authorizedRoots);

    const targets = [...plan.videos, ...plan.subtitles];
    const byDir = new Map<string, typeof targets>();
    for (const target of targets) {
      const list = byDir.get(target.parentDirectoryId) ?? [];
      list.push(target);
      byDir.set(target.parentDirectoryId, list);
    }

    const needsPrime = storage ? getStorageBrand(storage.provider).writeScope === "listed" : false;
    if (needsPrime && executor.listDirectoryPage) {
      await primeListedDirectories(pool, scope, [...byDir.keys()], authorizedRoots, executor);
    }

    const videoIdSet = new Set(plan.videos.map((v) => v.fileId));
    const sizeById = new Map(targets.map((t) => [t.fileId, t.sizeBytes ?? 0]));
    const deletedVideoIds: string[] = [];
    const deletedSubtitleIds: string[] = [];
    const failed: Array<{ fileId: string; reason: string }> = [...plan.rejected];

    for (const [directoryId, items] of byDir) {
      const ids = items.map((item) => item.fileId);
      try {
        const res = await executor.deleteFiles({ directoryId, fileIds: ids });
        const deletedSet = new Set(res.deleted);
        for (const item of items) {
          if (deletedSet.has(item.fileId)) {
            if (videoIdSet.has(item.fileId)) deletedVideoIds.push(item.fileId);
            else deletedSubtitleIds.push(item.fileId);
          } else {
            failed.push({ fileId: item.fileId, reason: "网盘未确认删除该文件，已保留索引记录。" });
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 300) : "删除请求失败";
        for (const item of items) {
          failed.push({ fileId: item.fileId, reason: message });
        }
      }
    }

    const allDeleted = [...deletedVideoIds, ...deletedSubtitleIds];
    if (allDeleted.length > 0) {
      await cleanupDeletedRowsFromDb(pool, scope, allDeleted);
    }
    const reclaimedBytes = allDeleted.reduce((sum, id) => sum + (sizeById.get(id) ?? 0), 0);
    return {
      deletedFileIds: deletedVideoIds,
      deletedSubtitleIds,
      failed,
      reclaimedBytes,
    };
  };

  if (accountKey && coordinator) {
    return coordinator.run([accountKey], runDelete);
  }
  return runDelete();
}

async function collectAuthorizedRoots(
  pool: Pool,
  scope: OrganizationScope,
  moviesCid: string | null,
  tvCid: string | null,
): Promise<string[]> {
  const roots = new Set<string>();
  if (moviesCid?.trim()) roots.add(moviesCid.trim());
  if (tvCid?.trim()) roots.add(tvCid.trim());
  const scanStore = new PostgresScanStore(pool);
  const configs = await scanStore.listConfigurations(scope, 100);
  for (const cfg of configs) {
    for (const root of cfg.sourceRoots) {
      if (root.directoryId?.trim()) roots.add(root.directoryId.trim());
    }
    if (cfg.movieTargetDirectoryId?.trim()) roots.add(cfg.movieTargetDirectoryId.trim());
    if (cfg.tvTargetDirectoryId?.trim()) roots.add(cfg.tvTargetDirectoryId.trim());
  }
  return [...roots];
}

async function primeListedDirectories(
  pool: Pool,
  scope: OrganizationScope,
  targetDirIds: readonly string[],
  authorizedRoots: readonly string[],
  executor: StorageExecutor,
): Promise<void> {
  if (!executor.listDirectoryPage) return;
  const rootSet = new Set(authorizedRoots);
  const parentMap = new Map<string, string | null>();
  const rows = await pool
    .query<{ directory_id: string; parent_directory_id: string | null }>(
      `SELECT directory_id, parent_directory_id FROM library_directory_bindings
        WHERE account_id=$1 AND connected_storage_id=$2`,
      [scope.accountId, scope.connectedStorageId],
    )
    .catch(() => ({ rows: [] as Array<{ directory_id: string; parent_directory_id: string | null }> }));
  for (const row of rows.rows) {
    parentMap.set(row.directory_id, row.parent_directory_id);
  }
  const scanDirRows = await pool
    .query<{ directory_id: string; parent_directory_id: string | null }>(
      `SELECT DISTINCT directory_id, parent_directory_id FROM library_scan_directories
        WHERE account_id=$1 AND connected_storage_id=$2`,
      [scope.accountId, scope.connectedStorageId],
    )
    .catch(() => ({ rows: [] as Array<{ directory_id: string; parent_directory_id: string | null }> }));
  for (const row of scanDirRows.rows) {
    if (!parentMap.has(row.directory_id)) {
      parentMap.set(row.directory_id, row.parent_directory_id);
    }
  }

  const listed = new Set<string>();
  const primeOne = async (dirId: string) => {
    if (listed.has(dirId)) return;
    listed.add(dirId);
    let page = 0;
    let cursor: string | undefined;
    for (let guard = 0; guard < 1000; guard += 1) {
      const res = await executor.listDirectoryPage!({
        directoryId: dirId,
        page,
        pageSize: 500,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (res.nextPage === null) break;
      page = res.nextPage;
      cursor = res.nextCursor;
    }
  };

  for (const dirId of targetDirIds) {
    const chain: string[] = [];
    const seen = new Set<string>();
    let current: string | null = dirId;
    while (current && !seen.has(current)) {
      seen.add(current);
      chain.unshift(current);
      if (rootSet.has(current)) break;
      current = parentMap.get(current) ?? null;
    }
    for (const ancestor of chain) {
      try {
        await primeOne(ancestor);
      } catch {
        // 单个目录预热失败交给后续 deleteFiles 的写范围保护决定
      }
    }
  }
}

async function cleanupDeletedRowsFromDb(
  pool: Pool,
  scope: OrganizationScope,
  deletedIds: readonly string[],
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "DELETE FROM library_file_bindings WHERE account_id=$1 AND connected_storage_id=$2 AND file_id=ANY($3::text[])",
      [scope.accountId, scope.connectedStorageId, deletedIds],
    );
    const hasIndex = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('public.library_organized_index') IS NOT NULL AS exists",
    );
    if (hasIndex.rows[0]?.exists) {
      await client.query(
        "DELETE FROM library_organized_index WHERE account_id=$1 AND connected_storage_id=$2 AND file_id=ANY($3::text[])",
        [scope.accountId, scope.connectedStorageId, deletedIds],
      );
    }
    await client.query(
      "DELETE FROM library_scan_files WHERE account_id=$1 AND connected_storage_id=$2 AND file_id=ANY($3::text[])",
      [scope.accountId, scope.connectedStorageId, deletedIds],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
