import { randomUUID } from "node:crypto";
import type { MediaType } from "../domain.js";
import type {
  AuthorizedSubdirRootInput,
  PostgresScanStore,
} from "../library/scan-store.js";
import type { ScanConfiguration, ScanTask } from "../library/scanner.js";
import {
  StrmSyncEngine,
  cleanupDeletedStrmArtifacts,
} from "../strm/strm-sync-engine.js";
import type {
  StrmEngineEntry,
  StrmEngineMapping,
  StrmEngineSettings,
  StrmOpenListItem,
  StrmOpenListPort,
  StrmScraperPort,
  StrmStorePort,
} from "../strm/engine-ports.js";
import type { StrmStore } from "../strm/strm-store.js";
import {
  isIgnoredStrmEntryName,
  isSubtitleFileName,
  isVideoFileName,
  joinOpenListPath,
  mapLocalRelPathToEmbyPath,
  normalizeOpenListPath,
} from "../strm/url-builder.js";
import { verifyStrmMountSentinel } from "../strm/local-delete-watcher.js";
import type {
  Pan115LifeClient,
  Pan115LifeDirectoryAncestor,
  Pan115LifePullResult,
} from "./pan115-life-client.js";
import type { Pan115LifeCursorStore } from "./pan115-life-cursor-store.js";
import {
  clampPan115LifeDebounceSeconds,
  comparePan115EventId,
  sanitizePan115LifeErrorMessage,
  type Pan115LifeEventItem,
} from "./types.js";

const DEFAULT_MAX_ANCESTOR_CACHE_SIZE = 2_000;
const DIR_RECURSION_MAX_DEPTH = 6;
const DIR_RECURSION_MAX_DIRS = 50;
const DIR_RECURSION_MAX_VIDEOS = 1_000;
const STAGING_DIR_NAME_PATTERN = /^staging(?:$|[-_])/i;

export interface Pan115LifeResolvedMetadata {
  tmdbId?: number | null;
  mediaType?: MediaType | null;
  title?: string | null;
  year?: number | null;
  seasonNumber?: number | null;
  episodeCodes?: string[];
  localStrmRelPath?: string;
}

export interface Pan115LifeWatchedRoots {
  /** 来自 strm_directory_mappings (enabled = true AND connected_storage_id = $2)，自动排除 "0" 根。 */
  strmMappings: readonly StrmEngineMapping[];
  /** 来自 library_scan_configs，仅以其 sourceRoots 作为可触发局部扫描的来源根目录。 */
  scanConfigs: readonly ScanConfiguration[];
  /** 来自 movieTargetDirectoryId / tvTargetDirectoryId / moviesCid / tvCid，仅用于感知落地路径和元数据查询。 */
  acquisitionTargetRootIds: readonly string[];
}

export interface Pan115LifeStrmContext {
  strmRoot: string;
  settings: StrmEngineSettings;
  mappings: readonly StrmEngineMapping[];
  store: Pick<StrmStore, "deleteDirectoryIndexByMapping">;
  storePort: StrmStorePort;
  openlistPort: StrmOpenListPort;
  scraperPort?: StrmScraperPort;
  onInternalCleanupStart?: (localStrmRelPath: string) => void;
  onInternalCleanupEnd?: (localStrmRelPath: string) => void;
  onFuseTrippedAlert?: (reason: string) => Promise<void>;
}

export interface Pan115LifeLibraryScanLedgerRow {
  fileId: string;
  parentDirectoryId: string;
  path: string;
}

export interface Pan115LifeLibraryContext {
  scanStore: Pick<
    PostgresScanStore,
    "hasActiveTaskForConfiguration" | "createAuthorizedSubdirTask"
  >;
  configurations: readonly ScanConfiguration[];
  resolveMetadataByFileId?: (fileId: string) => Promise<Pan115LifeResolvedMetadata | null>;
  findScanFileById?: (fileId: string) => Promise<Pan115LifeLibraryScanLedgerRow | null>;
  hasFileInScanLedger?: (fileId: string) => Promise<boolean>;
  onPartialScanQueued?: (taskIds: readonly string[]) => void;
}

export interface Pan115LifeSyncDeps {
  accountId: string;
  connectedStorageId: string;
  client: Pick<Pan115LifeClient, "getDirectoryAncestors">;
  watchedRoots: Pan115LifeWatchedRoots;
  strm?: Pan115LifeStrmContext | null;
  library?: Pan115LifeLibraryContext | null;
  refreshMediaServers?: (embyPaths: readonly string[]) => Promise<void>;
  now?: () => Date;
}

export interface Pan115LifeScanMatch {
  config: ScanConfiguration;
  anchorRootId: string;
  anchorRootName: string;
}

export interface Pan115LifeMatchedEvent {
  event: Pan115LifeEventItem;
  ancestors: Pan115LifeDirectoryAncestor[] | null;
  matchedStrmMappings: StrmEngineMapping[];
  matchedScanConfigs: Pan115LifeScanMatch[];
  matchedAcquisitionTarget: boolean;
  matchedByExistingLedger: boolean;
  matchedLedgerEntries: StrmEngineEntry[];
  matchedScanLedgerRow: Pan115LifeLibraryScanLedgerRow | null;
}

export interface Pan115LifeDerivedPaths {
  openlistPath: string;
  parentOpenlistDir: string;
  remotePath: string;
  relativeSegments: string[];
}

export interface Pan115LifeBatchOutcome {
  processedEvents: number;
  strmWrittenCount: number;
  strmUnchangedCount: number;
  strmCleanedCount: number;
  fuseTripped: boolean;
  fuseReason: string | null;
  touchedMappingIds: string[];
  queuedScanTaskIds: string[];
  affectedEmbyPaths: string[];
}

export interface Pan115LifeFlushResult {
  accountId: string;
  connectedStorageId: string;
  scopeKey: string;
  flushedEvents: number;
  cursorAdvanced: boolean;
  highWaterCursor: { lastEventId: string | null; lastEventTime: number } | null;
  outcome: Pan115LifeBatchOutcome;
}

/**
 * 115 祖先链 -> OpenList 路径推导契约：
 * - 若 `mapping.remoteRootId` 非空且存在于 `ancestors`，取其后的相对路径段拼接 `fileName`；
 * - 否则剥离首项 `"根目录"`（`cid === "0"`），与归一化后的 `mapping.remoteRootPath` 做精确前缀剥离；
 * - 拼接到 `mapping.openlistPath` 得到 `openlistPath` 与 `parentOpenlistDir`。
 */
export function deriveOpenlistPathsFor115Event(
  ancestors: readonly Pan115LifeDirectoryAncestor[],
  fileName: string,
  mapping: Pick<StrmEngineMapping, "remoteRootId" | "remoteRootPath" | "openlistPath">,
): Pan115LifeDerivedPaths | null {
  const trimmedName = fileName.trim();
  if (!trimmedName || trimmedName === "." || trimmedName === "..") {
    return null;
  }
  if (trimmedName.includes("/") || trimmedName.includes("\\") || trimmedName.includes("\0")) {
    return null;
  }

  const remoteRootId = (mapping.remoteRootId ?? "").trim();
  let subDirNames: string[] | null = null;

  if (remoteRootId && remoteRootId !== "0") {
    const idx = ancestors.findIndex((item) => item.cid === remoteRootId);
    if (idx >= 0) {
      subDirNames = ancestors
        .slice(idx + 1)
        .map((item) => item.name.trim())
        .filter(Boolean);
    }
  }

  if (subDirNames === null) {
    const withoutRoot = ancestors[0]?.cid === "0" ? ancestors.slice(1) : ancestors;
    const cloudNames = withoutRoot.map((item) => item.name.trim()).filter(Boolean);
    const cloudDir = cloudNames.length > 0 ? `/${cloudNames.join("/")}` : "/";
    const rawRootPath = (mapping.remoteRootPath ?? "").trim();
    if (!rawRootPath) {
      return null;
    }
    const normRootPath = normalizeOpenListPath(rawRootPath);
    if (normRootPath === "/") {
      return null;
    }
    if (cloudDir === normRootPath) {
      subDirNames = [];
    } else if (cloudDir.startsWith(`${normRootPath}/`)) {
      subDirNames = cloudDir
        .slice(normRootPath.length + 1)
        .split("/")
        .filter(Boolean);
    } else {
      return null;
    }
  }

  const withoutRootForRemote = ancestors[0]?.cid === "0" ? ancestors.slice(1) : ancestors;
  const cloudParentSegments = withoutRootForRemote.map((item) => item.name.trim()).filter(Boolean);
  const remotePath = `/${[...cloudParentSegments, trimmedName].join("/")}`;

  const parentOpenlistDir = joinOpenListPath(mapping.openlistPath, ...subDirNames);
  const openlistPath = joinOpenListPath(parentOpenlistDir, trimmedName);

  return {
    openlistPath,
    parentOpenlistDir,
    remotePath,
    relativeSegments: [...subDirNames, trimmedName],
  };
}

function isIgnoredLifeNameOrSegment(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (isIgnoredStrmEntryName(trimmed)) return true;
  if (STAGING_DIR_NAME_PATTERN.test(trimmed)) return true;
  return false;
}

function hasIgnoredAncestorSegment(
  ancestors: readonly Pan115LifeDirectoryAncestor[] | null,
  fileName: string,
): boolean {
  if (isIgnoredLifeNameOrSegment(fileName)) {
    return true;
  }
  if (!ancestors) return false;
  for (const seg of ancestors) {
    if (seg.cid === "0") continue;
    if (isIgnoredLifeNameOrSegment(seg.name)) {
      return true;
    }
  }
  return false;
}

function isValidNonRootId(id: string | null | undefined): id is string {
  const trimmed = (id ?? "").trim();
  return trimmed.length > 0 && trimmed !== "0";
}

function normalizeWatchedMapping(
  mapping: StrmEngineMapping,
  connectedStorageId: string,
): boolean {
  if (!mapping.enabled) return false;
  if (mapping.connectedStorageId !== connectedStorageId) return false;
  const hasRootId = isValidNonRootId(mapping.remoteRootId);
  const rawPath = (mapping.remoteRootPath ?? "").trim();
  const hasRootPath = rawPath.length > 0 && normalizeOpenListPath(rawPath) !== "/";
  return hasRootId || hasRootPath;
}

function collectWatchedAnchorIds(
  deps: Pan115LifeSyncDeps,
): {
  strmMappings: StrmEngineMapping[];
  scanConfigs: ScanConfiguration[];
  acquisitionTargetSet: Set<string>;
} {
  const strmMappings = deps.watchedRoots.strmMappings.filter((m) =>
    normalizeWatchedMapping(m, deps.connectedStorageId),
  );

  const scanConfigs = deps.watchedRoots.scanConfigs.filter(
    (c) =>
      c.scope.accountId === deps.accountId &&
      c.scope.connectedStorageId === deps.connectedStorageId &&
      c.sourceRoots.some((r) => isValidNonRootId(r.directoryId)),
  );

  const acquisitionTargetSet = new Set<string>();
  for (const rawId of deps.watchedRoots.acquisitionTargetRootIds) {
    if (isValidNonRootId(rawId)) {
      acquisitionTargetSet.add(rawId.trim());
    }
  }

  return { strmMappings, scanConfigs, acquisitionTargetSet };
}

function matchStrmMappingByAncestors(
  ancestors: readonly Pan115LifeDirectoryAncestor[],
  event: Pan115LifeEventItem,
  mapping: StrmEngineMapping,
): boolean {
  const rootId = (mapping.remoteRootId ?? "").trim();
  if (isValidNonRootId(rootId)) {
    if (event.isDirectory && event.fileId === rootId) {
      return true;
    }
    if (ancestors.some((a) => a.cid === rootId)) {
      return true;
    }
  }
  const rawRootPath = (mapping.remoteRootPath ?? "").trim();
  if (rawRootPath) {
    const normRootPath = normalizeOpenListPath(rawRootPath);
    if (normRootPath !== "/") {
      const withoutRoot = ancestors[0]?.cid === "0" ? ancestors.slice(1) : ancestors;
      const cloudNames = withoutRoot.map((a) => a.name.trim()).filter(Boolean);
      const cloudDir = cloudNames.length > 0 ? `/${cloudNames.join("/")}` : "/";
      if (cloudDir === normRootPath || cloudDir.startsWith(`${normRootPath}/`)) {
        return true;
      }
      if (event.isDirectory) {
        const selfPath =
          cloudNames.length > 0
            ? `/${[...cloudNames, event.fileName.trim()].filter(Boolean).join("/")}`
            : `/${event.fileName.trim()}`;
        if (selfPath === normRootPath) {
          return true;
        }
      }
    }
  }
  return false;
}

function matchScanConfigsByAncestors(
  ancestors: readonly Pan115LifeDirectoryAncestor[],
  event: Pan115LifeEventItem,
  scanConfigs: readonly ScanConfiguration[],
): Pan115LifeScanMatch[] {
  const ancestorIds = new Set(ancestors.map((a) => a.cid).filter(isValidNonRootId));
  const matches: Pan115LifeScanMatch[] = [];

  for (const config of scanConfigs) {
    for (const root of config.sourceRoots) {
      if (!isValidNonRootId(root.directoryId)) continue;
      const hitSelf = event.isDirectory && event.fileId === root.directoryId;
      const hitAncestor = ancestorIds.has(root.directoryId);
      if (hitSelf || hitAncestor) {
        matches.push({
          config,
          anchorRootId: root.directoryId,
          anchorRootName: root.name,
        });
        break;
      }
    }
  }

  return matches;
}

interface DebounceBucket {
  key: string;
  accountId: string;
  connectedStorageId: string;
  scopeKey: string;
  deps: Pan115LifeSyncDeps;
  cursorStore: Pan115LifeCursorStore;
  firstQueuedAtMs: number;
  dueAtMs: number;
  /** 保持同一批内不同 fileId 的时间正序，同一 fileId 发生多次变化时合并为最新状态。 */
  orderedFileIds: string[];
  eventsByFileId: Map<string, Pan115LifeMatchedEvent>;
  batchHighWaterCursor: { lastEventId: string | null; lastEventTime: number } | null;
}

function mergeMonotonicHighWater(
  current: { lastEventId: string | null; lastEventTime: number } | null,
  nextId: string | null,
  nextTime: number,
): { lastEventId: string | null; lastEventTime: number } | null {
  const cleanNextId = nextId !== null && nextId.trim() !== "" ? nextId.trim() : null;
  const cleanNextTime = Number.isFinite(nextTime) && nextTime > 0 ? Math.trunc(nextTime) : 0;
  if (!cleanNextId && cleanNextTime <= 0) {
    return current;
  }
  if (!current) {
    return { lastEventId: cleanNextId, lastEventTime: cleanNextTime };
  }
  let mergedId = current.lastEventId;
  if (cleanNextId) {
    if (!mergedId || comparePan115EventId(cleanNextId, mergedId) > 0) {
      mergedId = cleanNextId;
    }
  }
  return {
    lastEventId: mergedId,
    lastEventTime: Math.max(current.lastEventTime, cleanNextTime),
  };
}

function mergeMatchedEventsInBucket(
  prev: Pan115LifeMatchedEvent,
  next: Pan115LifeMatchedEvent,
): Pan115LifeMatchedEvent {
  // 合并同一 fileId 的连续变化（如 create -> rename -> move），以最新状态与祖先链为准，并保留先前的账本命中
  const mergedLedgerEntries = new Map<string, StrmEngineEntry>();
  for (const e of prev.matchedLedgerEntries) mergedLedgerEntries.set(e.id, e);
  for (const e of next.matchedLedgerEntries) mergedLedgerEntries.set(e.id, e);

  return {
    event: next.event,
    ancestors: next.ancestors ?? prev.ancestors,
    matchedStrmMappings:
      next.matchedStrmMappings.length > 0 ? next.matchedStrmMappings : prev.matchedStrmMappings,
    matchedScanConfigs:
      next.matchedScanConfigs.length > 0 ? next.matchedScanConfigs : prev.matchedScanConfigs,
    matchedAcquisitionTarget: next.matchedAcquisitionTarget || prev.matchedAcquisitionTarget,
    matchedByExistingLedger: next.matchedByExistingLedger || prev.matchedByExistingLedger,
    matchedLedgerEntries: [...mergedLedgerEntries.values()],
    matchedScanLedgerRow: prev.matchedScanLedgerRow ?? next.matchedScanLedgerRow,
  };
}

/**
 * 115 生活事件同步协调器：
 * - 进程内维护有界祖先链缓存，遇到目录 rename/move/delete 时立即失效该目录及其所有子孙缓存；
 * - 双路前置匹配（第一路：根目录祖先链；第二路：移出与父删反查本地账本）；
 * - 10s 防抖聚合 + `maxWaitMs` 硬上限；防抖期间仅推进内存高水位，flush 成功后再持久化游标。
 */
export class Pan115LifeSyncCoordinator {
  private readonly ancestorCache = new Map<string, Pan115LifeDirectoryAncestor[] | null>();
  private readonly buckets = new Map<string, DebounceBucket>();
  private readonly pendingHighWaterByAccountStorage = new Map<
    string,
    { lastEventId: string | null; lastEventTime: number }
  >();
  private readonly flushingKeys = new Set<string>();
  private readonly maxAncestorCacheSize: number;

  constructor(options?: { maxAncestorCacheSize?: number }) {
    this.maxAncestorCacheSize =
      typeof options?.maxAncestorCacheSize === "number" && options.maxAncestorCacheSize > 0
        ? Math.trunc(options.maxAncestorCacheSize)
        : DEFAULT_MAX_ANCESTOR_CACHE_SIZE;
  }

  private accountStorageKey(accountId: string, connectedStorageId: string): string {
    return `${accountId}::${connectedStorageId}`;
  }

  private bucketKey(accountId: string, connectedStorageId: string, scopeKey: string): string {
    return `${accountId}::${connectedStorageId}::${scopeKey}`;
  }

  /**
   * 失效指定目录及其在缓存中的所有子孙目录祖先链缓存，
   * 防止同批后续子文件事件沿用重命名/移动/删除前的旧目录路径。
   */
  invalidateAncestorCache(directoryId: string): void {
    const targetId = directoryId.trim();
    if (!targetId) return;

    this.ancestorCache.delete(targetId);
    for (const [cachedId, cachedAncestors] of this.ancestorCache.entries()) {
      if (cachedId === targetId) {
        this.ancestorCache.delete(cachedId);
        continue;
      }
      if (Array.isArray(cachedAncestors) && cachedAncestors.some((a) => a.cid === targetId)) {
        this.ancestorCache.delete(cachedId);
      }
    }
  }

  getAncestorCacheSize(): number {
    return this.ancestorCache.size;
  }

  private setAncestorCache(
    directoryId: string,
    ancestors: Pan115LifeDirectoryAncestor[] | null,
  ): void {
    if (this.ancestorCache.has(directoryId)) {
      this.ancestorCache.delete(directoryId);
    } else if (this.ancestorCache.size >= this.maxAncestorCacheSize) {
      const oldestKey = this.ancestorCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.ancestorCache.delete(oldestKey);
      }
    }
    this.ancestorCache.set(directoryId, ancestors);
  }

  private async resolveAncestors(
    parentId: string,
    client: Pick<Pan115LifeClient, "getDirectoryAncestors">,
  ): Promise<Pan115LifeDirectoryAncestor[] | null> {
    const trimmed = parentId.trim();
    if (!trimmed) return null;
    if (trimmed === "0") {
      return [{ cid: "0", name: "根目录" }];
    }
    if (this.ancestorCache.has(trimmed)) {
      return this.ancestorCache.get(trimmed) ?? null;
    }
    const fetched = await client.getDirectoryAncestors(trimmed);
    this.setAncestorCache(trimmed, fetched);
    return fetched;
  }

  /**
   * 按时间正序逐条解析并执行双路前置过滤：
   * 1. 同批遇目录 `rename` / `move` / `delete` 时先立即失效其自身与子孙祖先缓存；
   * 2. 第一路：通过祖先链命中监控根目录（strmMappings / scanConfigs.sourceRoots / acquisitionTargetRootIds）；
   * 3. 第二路：对移出或父删事件，若第一路未命中，继续以 `remoteFileId` 反查本地 `strm_entries` 或 `library_scan_files`。
   */
  async resolveAndFilterEvents(
    events: readonly Pan115LifeEventItem[],
    deps: Pan115LifeSyncDeps,
  ): Promise<Pan115LifeMatchedEvent[]> {
    if (events.length === 0) return [];

    const { strmMappings, scanConfigs, acquisitionTargetSet } = collectWatchedAnchorIds(deps);

    let activeEntriesByFileId: Map<string, StrmEngineEntry[]> | null = null;
    const getActiveEntriesByFileId = async (): Promise<Map<string, StrmEngineEntry[]>> => {
      if (activeEntriesByFileId) return activeEntriesByFileId;
      activeEntriesByFileId = new Map();
      if (!deps.strm) return activeEntriesByFileId;
      const entries = await deps.strm.storePort.listActiveEntries(deps.accountId);
      for (const entry of entries) {
        if (entry.connectedStorageId !== deps.connectedStorageId) continue;
        const fid = (entry.remoteFileId ?? "").trim();
        if (!fid) continue;
        const group = activeEntriesByFileId.get(fid) ?? [];
        group.push(entry);
        activeEntriesByFileId.set(fid, group);
      }
      return activeEntriesByFileId;
    };

    const matched: Pan115LifeMatchedEvent[] = [];

    for (const event of events) {
      if (
        event.isDirectory &&
        (event.actionKind === "rename" ||
          event.actionKind === "move" ||
          event.actionKind === "delete")
      ) {
        this.invalidateAncestorCache(event.fileId);
      }

      if (event.actionKind === "ignore") {
        continue;
      }

      const ancestors = event.parentId
        ? await this.resolveAncestors(event.parentId, deps.client)
        : null;

      if (hasIgnoredAncestorSegment(ancestors, event.fileName)) {
        continue;
      }

      let matchedStrmMappings: StrmEngineMapping[] = [];
      let matchedScanConfigs: Pan115LifeScanMatch[] = [];
      let matchedAcquisitionTarget = false;

      if (ancestors) {
        matchedStrmMappings = strmMappings.filter((m) =>
          matchStrmMappingByAncestors(ancestors, event, m),
        );
        matchedScanConfigs = matchScanConfigsByAncestors(ancestors, event, scanConfigs);
        matchedAcquisitionTarget =
          (event.isDirectory && acquisitionTargetSet.has(event.fileId)) ||
          ancestors.some((a) => acquisitionTargetSet.has(a.cid));
      }

      const firstPathHit =
        matchedStrmMappings.length > 0 ||
        matchedScanConfigs.length > 0 ||
        matchedAcquisitionTarget;

      let matchedByExistingLedger = false;
      let matchedLedgerEntries: StrmEngineEntry[] = [];
      let matchedScanLedgerRow: Pan115LifeLibraryScanLedgerRow | null = null;

      if (
        !firstPathHit &&
        event.fileId &&
        (event.actionKind === "move" ||
          event.actionKind === "rename" ||
          event.actionKind === "delete")
      ) {
        const ledgerMap = await getActiveEntriesByFileId();
        const foundEntries = ledgerMap.get(event.fileId) ?? [];
        if (foundEntries.length > 0) {
          matchedByExistingLedger = true;
          matchedLedgerEntries = foundEntries;
        }

        if (deps.library?.findScanFileById) {
          const foundScan = await deps.library.findScanFileById(event.fileId);
          if (foundScan) {
            matchedByExistingLedger = true;
            matchedScanLedgerRow = foundScan;
          }
        } else if (deps.library?.hasFileInScanLedger) {
          const inScan = await deps.library.hasFileInScanLedger(event.fileId);
          if (inScan) {
            matchedByExistingLedger = true;
          }
        }
      } else if (
        firstPathHit &&
        event.isDirectory &&
        (event.actionKind === "move" || event.actionKind === "rename") &&
        deps.library?.findScanFileById
      ) {
        // 同一监控映射内移动/重命名文件夹时，仍需查询扫描账本以获取移动前旧路径
        matchedScanLedgerRow = await deps.library.findScanFileById(event.fileId);
      }

      if (!firstPathHit && !matchedByExistingLedger) {
        continue;
      }

      matched.push({
        event,
        ancestors,
        matchedStrmMappings,
        matchedScanConfigs,
        matchedAcquisitionTarget,
        matchedByExistingLedger,
        matchedLedgerEntries,
        matchedScanLedgerRow,
      });
    }

    return matched;
  }

  getPendingHighWaterCursor(
    accountId: string,
    connectedStorageId: string,
  ): { lastEventId: string | null; lastEventTime: number } | null {
    const val = this.pendingHighWaterByAccountStorage.get(
      this.accountStorageKey(accountId, connectedStorageId),
    );
    return val ? { ...val } : null;
  }

  getPendingBucketSnapshot(
    accountId: string,
    connectedStorageId: string,
    scopeKey = "default",
  ): {
    dueAtMs: number;
    firstQueuedAtMs: number;
    eventCount: number;
    batchHighWaterCursor: { lastEventId: string | null; lastEventTime: number } | null;
  } | null {
    const bucket = this.buckets.get(this.bucketKey(accountId, connectedStorageId, scopeKey));
    if (!bucket) return null;
    return {
      dueAtMs: bucket.dueAtMs,
      firstQueuedAtMs: bucket.firstQueuedAtMs,
      eventCount: bucket.orderedFileIds.length,
      batchHighWaterCursor: bucket.batchHighWaterCursor
        ? { ...bucket.batchHighWaterCursor }
        : null,
    };
  }

  clearAccountBuckets(accountId: string, connectedStorageId?: string): void {
    for (const [key, bucket] of this.buckets.entries()) {
      if (
        bucket.accountId === accountId &&
        (connectedStorageId === undefined || bucket.connectedStorageId === connectedStorageId)
      ) {
        this.buckets.delete(key);
      }
    }
    if (connectedStorageId !== undefined) {
      this.pendingHighWaterByAccountStorage.delete(
        this.accountStorageKey(accountId, connectedStorageId),
      );
    } else {
      for (const key of this.pendingHighWaterByAccountStorage.keys()) {
        if (key.startsWith(`${accountId}::`)) {
          this.pendingHighWaterByAccountStorage.delete(key);
        }
      }
    }
  }

  private hasAnyPendingBucket(
    accountId: string,
    connectedStorageId: string,
    excludeFlushingKey?: string,
  ): boolean {
    for (const bucket of this.buckets.values()) {
      if (
        bucket.accountId === accountId &&
        bucket.connectedStorageId === connectedStorageId
      ) {
        return true;
      }
    }
    const prefix = `${accountId}::${connectedStorageId}::`;
    for (const flushingKey of this.flushingKeys) {
      if (flushingKey === excludeFlushingKey) continue;
      if (flushingKey.startsWith(prefix)) {
        return true;
      }
    }
    return false;
  }

  /**
   * 接管一次 `pullEvents` 结果：
   * - 基线模式 / 无待同步事件且无未决防抖桶时直接推进游标；
   * - 命中事件进入防抖桶时仅更新内存 `pendingHighWaterCursor`，待 `flush` 成功后才持久化游标。
   */
  async enqueuePollResult(input: {
    deps: Pan115LifeSyncDeps;
    pullResult: Pan115LifePullResult;
    cursorStore: Pan115LifeCursorStore;
    debounceSeconds: number;
    scopeKey?: string;
  }): Promise<{ enqueuedCount: number; flushedImmediately: boolean }> {
    const { deps, pullResult, cursorStore } = input;
    const nowDate = deps.now ? deps.now() : new Date();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const acctStorageKey = this.accountStorageKey(deps.accountId, deps.connectedStorageId);

    if (pullResult.baselineOnly) {
      await cursorStore.recordPullSuccess(deps.accountId, deps.connectedStorageId, {
        lastEventId: pullResult.latestEventId,
        lastEventTime: pullResult.latestEventTime,
        eventCount: 0,
        advanceCursor: true,
        nowIso,
      });
      return { enqueuedCount: 0, flushedImmediately: false };
    }

    const matched = await this.resolveAndFilterEvents(pullResult.events, deps);
    const hasPending = this.hasAnyPendingBucket(deps.accountId, deps.connectedStorageId);

    if (matched.length === 0) {
      const hasNewWater =
        pullResult.latestEventId !== null || pullResult.latestEventTime > 0;
      if (hasPending) {
        // 尚有前批未刷新防抖桶，仅更新内存高水位并合并到待刷新桶游标，严禁提前越过未落盘游标
        const mergedPending = mergeMonotonicHighWater(
          this.pendingHighWaterByAccountStorage.get(acctStorageKey) ?? null,
          pullResult.latestEventId,
          pullResult.latestEventTime,
        );
        if (mergedPending) {
          this.pendingHighWaterByAccountStorage.set(acctStorageKey, mergedPending);
          for (const bucket of this.buckets.values()) {
            if (
              bucket.accountId === deps.accountId &&
              bucket.connectedStorageId === deps.connectedStorageId
            ) {
              bucket.batchHighWaterCursor = mergeMonotonicHighWater(
                bucket.batchHighWaterCursor,
                pullResult.latestEventId,
                pullResult.latestEventTime,
              );
            }
          }
        }
        await cursorStore.recordPullSuccess(deps.accountId, deps.connectedStorageId, {
          lastEventId: pullResult.latestEventId,
          lastEventTime: pullResult.latestEventTime,
          eventCount: 0,
          advanceCursor: false,
          nowIso,
        });
      } else {
        await cursorStore.recordPullSuccess(deps.accountId, deps.connectedStorageId, {
          lastEventId: pullResult.latestEventId,
          lastEventTime: pullResult.latestEventTime,
          eventCount: 0,
          advanceCursor: hasNewWater,
          nowIso,
        });
      }
      return { enqueuedCount: 0, flushedImmediately: false };
    }

    const scopeKey = input.scopeKey?.trim() || "default";
    const key = this.bucketKey(deps.accountId, deps.connectedStorageId, scopeKey);
    const debounceMs = clampPan115LifeDebounceSeconds(input.debounceSeconds) * 1_000;
    const maxWaitMs = Math.min(180_000, Math.max(debounceMs * 3, 30_000));

    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = {
        key,
        accountId: deps.accountId,
        connectedStorageId: deps.connectedStorageId,
        scopeKey,
        deps,
        cursorStore,
        firstQueuedAtMs: nowMs,
        dueAtMs: Math.min(nowMs + debounceMs, nowMs + maxWaitMs),
        orderedFileIds: [],
        eventsByFileId: new Map(),
        batchHighWaterCursor: null,
      };
      this.buckets.set(key, bucket);
    } else {
      bucket.deps = deps;
      bucket.cursorStore = cursorStore;
      bucket.dueAtMs = Math.min(nowMs + debounceMs, bucket.firstQueuedAtMs + maxWaitMs);
    }

    for (const item of matched) {
      const dedupKey = item.event.fileId || `ev:${item.event.id}`;
      const existing = bucket.eventsByFileId.get(dedupKey);
      if (existing) {
        bucket.eventsByFileId.set(dedupKey, mergeMatchedEventsInBucket(existing, item));
      } else {
        bucket.orderedFileIds.push(dedupKey);
        bucket.eventsByFileId.set(dedupKey, item);
      }
    }

    const batchMaxItem = matched[matched.length - 1]?.event;
    const candidateId = pullResult.latestEventId ?? batchMaxItem?.id ?? null;
    const candidateTime =
      pullResult.latestEventTime > 0
        ? pullResult.latestEventTime
        : (batchMaxItem?.updateTime ?? 0);

    bucket.batchHighWaterCursor = mergeMonotonicHighWater(
      bucket.batchHighWaterCursor,
      candidateId,
      candidateTime,
    );

    const nextPendingHighWater = mergeMonotonicHighWater(
      this.pendingHighWaterByAccountStorage.get(acctStorageKey) ?? null,
      candidateId,
      candidateTime,
    );
    if (nextPendingHighWater) {
      this.pendingHighWaterByAccountStorage.set(acctStorageKey, nextPendingHighWater);
    }

    await cursorStore.recordPullSuccess(deps.accountId, deps.connectedStorageId, {
      lastEventId: candidateId,
      lastEventTime: candidateTime,
      eventCount: matched.length,
      advanceCursor: false,
      nowIso,
    });

    return { enqueuedCount: matched.length, flushedImmediately: false };
  }

  /** 刷新所有已到达防抖窗口或 `maxWaitMs` 上限的批次（按桶隔离错误，单桶失败不中断其他账号/存储）。 */
  async flushDueBatches(nowDate?: Date): Promise<Pan115LifeFlushResult[]> {
    const refMs = (nowDate ?? new Date()).getTime();
    const dueBuckets = [...this.buckets.values()].filter(
      (b) => b.dueAtMs <= refMs && !this.flushingKeys.has(b.key),
    );
    const results: Pan115LifeFlushResult[] = [];
    for (const bucket of dueBuckets) {
      try {
        const res = await this.flushBucket(bucket, nowDate);
        if (res) results.push(res);
      } catch (error) {
        const safeMsg = sanitizePan115LifeErrorMessage(
          error instanceof Error ? error.message : String(error),
        );
        console.warn(
          `[pan115-life] 冲刷防抖桶失败（账号 ${bucket.accountId} 网盘 ${bucket.connectedStorageId}），已回滚事件待后续重试：${safeMsg}`,
        );
      }
    }
    return results;
  }

  /** 仅冲刷指定 `(accountId, connectedStorageId)` 所属的待处理防抖桶，严禁提前触发或干扰其他账号/存储。 */
  async flushForStorage(
    accountId: string,
    connectedStorageId: string,
    nowDate?: Date,
  ): Promise<Pan115LifeFlushResult[]> {
    const targetBuckets = [...this.buckets.values()].filter(
      (b) =>
        b.accountId === accountId &&
        b.connectedStorageId === connectedStorageId &&
        !this.flushingKeys.has(b.key),
    );
    const results: Pan115LifeFlushResult[] = [];
    for (const bucket of targetBuckets) {
      const res = await this.flushBucket(bucket, nowDate);
      if (res) results.push(res);
    }
    return results;
  }

  /** 强制立即刷新全部待处理防抖桶（按桶隔离错误，单桶失败回滚自身且不阻塞其余账号/存储）。 */
  async flushAll(nowDate?: Date): Promise<Pan115LifeFlushResult[]> {
    const allBuckets = [...this.buckets.values()].filter((b) => !this.flushingKeys.has(b.key));
    const results: Pan115LifeFlushResult[] = [];
    for (const bucket of allBuckets) {
      try {
        const res = await this.flushBucket(bucket, nowDate);
        if (res) results.push(res);
      } catch (error) {
        const safeMsg = sanitizePan115LifeErrorMessage(
          error instanceof Error ? error.message : String(error),
        );
        console.warn(
          `[pan115-life] 批量冲刷防抖桶失败（账号 ${bucket.accountId} 网盘 ${bucket.connectedStorageId}），已回滚事件：${safeMsg}`,
        );
      }
    }
    return results;
  }

  private async flushBucket(
    bucket: DebounceBucket,
    nowDate?: Date,
  ): Promise<Pan115LifeFlushResult | null> {
    if (this.flushingKeys.has(bucket.key)) {
      return null;
    }
    this.flushingKeys.add(bucket.key);

    const eventsToFlush: Pan115LifeMatchedEvent[] = [];
    for (const id of bucket.orderedFileIds) {
      const item = bucket.eventsByFileId.get(id);
      if (item) eventsToFlush.push(item);
    }
    const batchHighWater = bucket.batchHighWaterCursor
      ? { ...bucket.batchHighWaterCursor }
      : null;

    // 先从 buckets 摘除当前快照；若执行期间有新事件抵达同一 scopeKey 会建出新桶而互不覆盖
    if (this.buckets.get(bucket.key) === bucket) {
      this.buckets.delete(bucket.key);
    }

    try {
      const outcome = await flushLifeSyncBatch(eventsToFlush, bucket.deps);

      // 只有在 flushLifeSyncBatch 成功落地后，且同一账号网盘没有更早未落盘桶或其他在途冲刷时，才推进持久化游标
      const remainingSameStorage = this.hasAnyPendingBucket(
        bucket.accountId,
        bucket.connectedStorageId,
        bucket.key,
      );
      let cursorAdvanced = false;
      const acctStorageKey = this.accountStorageKey(
        bucket.accountId,
        bucket.connectedStorageId,
      );
      const effectiveNow = nowDate ?? (bucket.deps.now ? bucket.deps.now() : new Date());

      if (!remainingSameStorage) {
        const finalCursor = mergeMonotonicHighWater(
          this.pendingHighWaterByAccountStorage.get(acctStorageKey) ?? null,
          batchHighWater?.lastEventId ?? null,
          batchHighWater?.lastEventTime ?? 0,
        );
        if (finalCursor) {
          await bucket.cursorStore.recordPullSuccess(
            bucket.accountId,
            bucket.connectedStorageId,
            {
              lastEventId: finalCursor.lastEventId,
              lastEventTime: finalCursor.lastEventTime,
              eventCount: outcome.processedEvents,
              advanceCursor: true,
              nowIso: effectiveNow.toISOString(),
            },
          );
          cursorAdvanced = true;
        }
        this.pendingHighWaterByAccountStorage.delete(acctStorageKey);
      }

      return {
        accountId: bucket.accountId,
        connectedStorageId: bucket.connectedStorageId,
        scopeKey: bucket.scopeKey,
        flushedEvents: eventsToFlush.length,
        cursorAdvanced,
        highWaterCursor: batchHighWater,
        outcome,
      };
    } catch (error) {
      // 回滚恢复未完成的防抖桶，避免丢失待同步事件；绝不持久化游标
      const existingNewBucket = this.buckets.get(bucket.key);
      if (!existingNewBucket) {
        this.buckets.set(bucket.key, bucket);
      } else {
        for (let idx = bucket.orderedFileIds.length - 1; idx >= 0; idx -= 1) {
          const fid = bucket.orderedFileIds[idx]!;
          const ev = bucket.eventsByFileId.get(fid);
          if (!ev) continue;
          if (!existingNewBucket.eventsByFileId.has(fid)) {
            existingNewBucket.orderedFileIds.unshift(fid);
            existingNewBucket.eventsByFileId.set(fid, ev);
          }
        }
        existingNewBucket.firstQueuedAtMs = Math.min(
          existingNewBucket.firstQueuedAtMs,
          bucket.firstQueuedAtMs,
        );
        existingNewBucket.batchHighWaterCursor = mergeMonotonicHighWater(
          existingNewBucket.batchHighWaterCursor,
          batchHighWater?.lastEventId ?? null,
          batchHighWater?.lastEventTime ?? 0,
        );
      }
      throw error;
    } finally {
      this.flushingKeys.delete(bucket.key);
    }
  }
}

interface BatchDirectoryListing {
  items: StrmOpenListItem[];
  total: number | undefined;
}

/**
 * 执行单批已匹配 115 生活事件的三端增量联动：
 * 1. STRM 增量写入（单文件、有限递归文件夹、旧路径清理、删除/移出暗哨+熔断、目录索引失效）；
 * 2. 已有库局部授权扫描（仅限命中 `ScanConfiguration.sourceRoots` 子树）；
 * 3. 媒体服务器（Emby/Jellyfin 等）精准路径刷新。
 */
export async function flushLifeSyncBatch(
  matchedEvents: readonly Pan115LifeMatchedEvent[],
  deps: Pan115LifeSyncDeps,
): Promise<Pan115LifeBatchOutcome> {
  const now = deps.now ?? (() => new Date());
  const outcome: Pan115LifeBatchOutcome = {
    processedEvents: matchedEvents.length,
    strmWrittenCount: 0,
    strmUnchangedCount: 0,
    strmCleanedCount: 0,
    fuseTripped: false,
    fuseReason: null,
    touchedMappingIds: [],
    queuedScanTaskIds: [],
    affectedEmbyPaths: [],
  };

  if (matchedEvents.length === 0) {
    return outcome;
  }

  const touchedMappingIds = new Set<string>();
  const affectedEmbyPaths = new Set<string>();
  const pendingSubdirScans = new Map<
    string,
    { config: ScanConfiguration; roots: Map<string, AuthorizedSubdirRootInput> }
  >();

  // 准备 STRM 上下文与同批活跃条目索引
  const strmCtx = deps.strm ?? null;
  const activeEntriesByFileId = new Map<string, StrmEngineEntry[]>();
  const activeEntriesByMappingId = new Map<string, StrmEngineEntry[]>();
  const mappingsById = new Map<string, StrmEngineMapping>();
  const mappingLabelsById = new Map<string, string>();

  let strmEngine: StrmSyncEngine | null = null;
  if (strmCtx) {
    for (const m of strmCtx.mappings) {
      mappingsById.set(m.id, m);
      mappingLabelsById.set(m.id, m.storageLabel);
    }
    const allActive = await strmCtx.storePort.listActiveEntries(deps.accountId);
    for (const entry of allActive) {
      if (entry.connectedStorageId !== deps.connectedStorageId) continue;
      const fid = (entry.remoteFileId ?? "").trim();
      if (fid) {
        const list = activeEntriesByFileId.get(fid) ?? [];
        list.push(entry);
        activeEntriesByFileId.set(fid, list);
      }
      const mList = activeEntriesByMappingId.get(entry.mappingId) ?? [];
      mList.push(entry);
      activeEntriesByMappingId.set(entry.mappingId, mList);
    }

    strmEngine = new StrmSyncEngine({
      strmRoot: strmCtx.strmRoot,
      store: strmCtx.storePort,
      openlist: strmCtx.openlistPort,
      ...(strmCtx.scraperPort !== undefined ? { scraper: strmCtx.scraperPort } : {}),
      ...(strmCtx.onInternalCleanupStart !== undefined
        ? { onInternalCleanupStart: strmCtx.onInternalCleanupStart }
        : {}),
      ...(strmCtx.onInternalCleanupEnd !== undefined
        ? { onInternalCleanupEnd: strmCtx.onInternalCleanupEnd }
        : {}),
      now,
    });
  }

  const dirListingCache = new Map<string, BatchDirectoryListing>();
  const listDirCached = async (openlistDir: string): Promise<BatchDirectoryListing | null> => {
    const norm = normalizeOpenListPath(openlistDir);
    if (dirListingCache.has(norm)) {
      return dirListingCache.get(norm)!;
    }
    if (!strmCtx) return null;
    try {
      const res = await strmCtx.openlistPort.listDirectory(norm, {
        page: 1,
        perPage: 200,
        refresh: true,
      });
      const entry: BatchDirectoryListing = {
        items: res.items ?? [],
        total: res.total,
      };
      dirListingCache.set(norm, entry);
      return entry;
    } catch {
      return null;
    }
  };

  const metadataCache = new Map<string, Pan115LifeResolvedMetadata | null>();
  const resolveMetaCached = async (
    fileId: string,
  ): Promise<Pan115LifeResolvedMetadata | null> => {
    if (!deps.library?.resolveMetadataByFileId || !fileId) return null;
    if (metadataCache.has(fileId)) return metadataCache.get(fileId) ?? null;
    const resolved = await deps.library.resolveMetadataByFileId(fileId).catch(() => null);
    metadataCache.set(fileId, resolved);
    return resolved;
  };

  const pendingCloudDeletions = new Map<string, StrmEngineEntry>();
  const pendingLocalStaleCleanups = new Map<string, StrmEngineEntry>();
  const newlySyncedByMappingId = new Map<string, Set<string>>();

  const syncSingleVideoItem = async (input: {
    mapping: StrmEngineMapping;
    openlistPath: string;
    remotePath: string;
    remoteFileId: string | null;
    fileName: string;
    fileSizeBytes: number | null;
    sign: string | null;
    siblingSubtitles: readonly StrmOpenListItem[];
    siblingVideoCount: number;
    meta: Pan115LifeResolvedMetadata | null;
  }): Promise<{ localStrmPath: string | null }> => {
    if (!strmCtx || !strmEngine) return { localStrmPath: null };
    const result = await strmEngine.syncMediaItem(
      strmCtx.settings,
      {
        mapping: input.mapping,
        openlistPath: input.openlistPath,
        remotePath: input.remotePath,
        remoteFileId: input.remoteFileId,
        fileName: input.fileName,
        fileSizeBytes: input.fileSizeBytes,
        sign: input.sign,
        siblingSubtitles: input.siblingSubtitles,
        siblingVideoCount: input.siblingVideoCount,
        ...(input.meta?.tmdbId !== undefined ? { tmdbId: input.meta.tmdbId } : {}),
        ...(input.meta?.mediaType !== undefined ? { mediaType: input.meta.mediaType } : {}),
        ...(input.meta?.title !== undefined ? { title: input.meta.title } : {}),
        ...(input.meta?.year !== undefined ? { year: input.meta.year } : {}),
        ...(input.meta?.seasonNumber !== undefined
          ? { seasonNumber: input.meta.seasonNumber }
          : {}),
        ...(input.meta?.episodeCodes !== undefined
          ? { episodeCodes: input.meta.episodeCodes }
          : {}),
        ...(input.meta?.localStrmRelPath !== undefined
          ? { localStrmRelPath: input.meta.localStrmRelPath }
          : {}),
      },
      mappingLabelsById,
    );

    if (result.outcome === "written") {
      outcome.strmWrittenCount += 1;
      touchedMappingIds.add(input.mapping.id);
    } else if (result.outcome === "unchanged") {
      outcome.strmUnchangedCount += 1;
    }
    if (result.entry?.localStrmPath) {
      let syncedSet = newlySyncedByMappingId.get(input.mapping.id);
      if (!syncedSet) {
        syncedSet = new Set();
        newlySyncedByMappingId.set(input.mapping.id, syncedSet);
      }
      syncedSet.add(result.entry.localStrmPath.toLowerCase());
    }
    if (result.embyPath) {
      affectedEmbyPaths.add(result.embyPath);
    }
    return { localStrmPath: result.entry?.localStrmPath ?? null };
  };

  const cleanedEntryIds = new Set<string>();
  const cleanupInternalMovedEntry = async (
    oldEntry: StrmEngineEntry,
    nextStatus: "deleted_local" | "deleted_cloud" = "deleted_local",
  ): Promise<void> => {
    if (!strmCtx) return;
    if (cleanedEntryIds.has(oldEntry.id)) return;
    cleanedEntryIds.add(oldEntry.id);
    const oldMapping = mappingsById.get(oldEntry.mappingId);
    strmCtx.onInternalCleanupStart?.(oldEntry.localStrmPath);
    try {
      await cleanupDeletedStrmArtifacts({
        strmRoot: strmCtx.strmRoot,
        mappingLocalSubpath: oldMapping?.localSubpath ?? "",
        localStrmRelPath: oldEntry.localStrmPath,
        removeStrmItself: true,
      });
    } finally {
      strmCtx.onInternalCleanupEnd?.(oldEntry.localStrmPath);
    }
    await strmCtx.storePort.markEntriesStatus(deps.accountId, [oldEntry.id], nextStatus);
    const mappingList = activeEntriesByMappingId.get(oldEntry.mappingId);
    if (mappingList) {
      activeEntriesByMappingId.set(
        oldEntry.mappingId,
        mappingList.filter((item) => item.id !== oldEntry.id),
      );
    }
    if (oldEntry.remoteFileId) {
      const fileList = activeEntriesByFileId.get(oldEntry.remoteFileId);
      if (fileList) {
        activeEntriesByFileId.set(
          oldEntry.remoteFileId,
          fileList.filter((item) => item.id !== oldEntry.id),
        );
      }
    }
    outcome.strmCleanedCount += 1;
    touchedMappingIds.add(oldEntry.mappingId);
    if (oldMapping) {
      const oldEmby = mapLocalRelPathToEmbyPath(oldEntry.localStrmPath, oldMapping);
      if (oldEmby) affectedEmbyPaths.add(oldEmby);
    }
  };

  // ==================== 1. 遍历处理事件 ====================
  for (const matched of matchedEvents) {
    const { event, ancestors } = matched;

    // 1.1 若命中了 acquisitionTarget 或任意扫描/STRM 规则，预先触发元数据索引查询（如可用）
    let resolvedMeta: Pan115LifeResolvedMetadata | null = null;
    if (
      !event.isDirectory &&
      event.actionKind !== "delete" &&
      (matched.matchedAcquisitionTarget || matched.matchedStrmMappings.length > 0)
    ) {
      resolvedMeta = await resolveMetaCached(event.fileId);
    }

    // 1.2 STRM 增量同步
    if (strmCtx && strmEngine) {
      if (event.actionKind === "delete") {
        // 缺少精确 file_id 时保守跳过，严禁按目录名或前缀误删
        if (!event.fileId) {
          continue;
        }
        // 第一级：通过 remoteFileId 精确命中本地活跃账本
        for (const ledgerEntry of matched.matchedLedgerEntries) {
          pendingCloudDeletions.set(ledgerEntry.id, ledgerEntry);
        }
        const byFileId = activeEntriesByFileId.get(event.fileId) ?? [];
        for (const entry of byFileId) {
          pendingCloudDeletions.set(entry.id, entry);
        }

        // 第二级：如果是目录删除且祖先链可见（或扫描账本保留了旧路径），按精确目录前缀匹配活跃条目
        if (event.isDirectory) {
          if (ancestors) {
            for (const mapping of matched.matchedStrmMappings) {
              const dirPaths = deriveOpenlistPathsFor115Event(ancestors, event.fileName, mapping);
              if (!dirPaths) continue;
              const mappingEntries = activeEntriesByMappingId.get(mapping.id) ?? [];
              const normOpenPrefix = `${normalizeOpenListPath(dirPaths.openlistPath)}/`;
              const normRemotePrefix = `${dirPaths.remotePath}/`;
              for (const entry of mappingEntries) {
                if (
                  normalizeOpenListPath(entry.openlistPath) ===
                    normalizeOpenListPath(dirPaths.openlistPath) ||
                  normalizeOpenListPath(entry.openlistPath).startsWith(normOpenPrefix) ||
                  entry.remotePath === dirPaths.remotePath ||
                  entry.remotePath.startsWith(normRemotePrefix)
                ) {
                  pendingCloudDeletions.set(entry.id, entry);
                }
              }
            }
          }
          if (matched.matchedScanLedgerRow?.path) {
            const scanPrefix = `${matched.matchedScanLedgerRow.path}/`;
            for (const mapping of strmCtx.mappings) {
              if (mapping.connectedStorageId !== deps.connectedStorageId) continue;
              const mappingEntries = activeEntriesByMappingId.get(mapping.id) ?? [];
              for (const entry of mappingEntries) {
                if (
                  entry.remotePath === matched.matchedScanLedgerRow.path ||
                  entry.remotePath.startsWith(scanPrefix)
                ) {
                  pendingCloudDeletions.set(entry.id, entry);
                }
              }
            }
          }
        }
      } else if (!event.isDirectory) {
        // 文件 create / move / rename
        if (matched.matchedStrmMappings.length > 0 && ancestors) {
          if (isVideoFileName(event.fileName)) {
            for (const mapping of matched.matchedStrmMappings) {
              const paths = deriveOpenlistPathsFor115Event(ancestors, event.fileName, mapping);
              if (!paths) continue;
              const listing = await listDirCached(paths.parentOpenlistDir);
              const dirItems = listing?.items ?? [];
              const matchedItem = dirItems.find(
                (it) => !it.isDir && it.name === event.fileName,
              );
              const siblingSubtitles = dirItems.filter(
                (it) => !it.isDir && isSubtitleFileName(it.name),
              );
              const siblingVideoCount = dirItems.filter(
                (it) => !it.isDir && isVideoFileName(it.name),
              ).length;

              const synced = await syncSingleVideoItem({
                mapping,
                openlistPath: paths.openlistPath,
                remotePath: paths.remotePath,
                remoteFileId: event.fileId,
                fileName: event.fileName,
                fileSizeBytes: matchedItem?.size ?? event.fileSizeBytes,
                sign: matchedItem?.sign ?? null,
                siblingSubtitles,
                siblingVideoCount,
                meta: resolvedMeta,
              });

              if (event.actionKind === "move" || event.actionKind === "rename") {
                const oldEntries = activeEntriesByFileId.get(event.fileId) ?? [];
                for (const oldEntry of oldEntries) {
                  if (
                    synced.localStrmPath &&
                    oldEntry.localStrmPath.toLowerCase() !== synced.localStrmPath.toLowerCase()
                  ) {
                    await cleanupInternalMovedEntry(oldEntry, "deleted_local");
                  }
                }
              }
            }
          }
        } else if (
          matched.matchedByExistingLedger &&
          (event.actionKind === "move" || event.actionKind === "rename")
        ) {
          // 文件从 STRM 映射根移出到非监控目录：按安全删除分支清理本地 .strm
          for (const entry of matched.matchedLedgerEntries) {
            pendingCloudDeletions.set(entry.id, entry);
          }
        }
      } else {
        // 目录级 create / move / rename：有限递归 BFS + 残余旧条目清理
        if (matched.matchedStrmMappings.length > 0 && ancestors) {
          for (const mapping of matched.matchedStrmMappings) {
            const isSelfRoot =
              isValidNonRootId(mapping.remoteRootId) && event.fileId === mapping.remoteRootId;
            const dirPaths = isSelfRoot
              ? {
                  openlistPath: normalizeOpenListPath(mapping.openlistPath),
                  parentOpenlistDir: normalizeOpenListPath(mapping.openlistPath),
                  remotePath: mapping.remoteRootPath
                    ? normalizeOpenListPath(mapping.remoteRootPath)
                    : `/${event.fileName}`,
                  relativeSegments: [] as string[],
                }
              : deriveOpenlistPathsFor115Event(ancestors, event.fileName, mapping);
            if (!dirPaths) continue;

            touchedMappingIds.add(mapping.id);
            const syncedOpenlistPaths = new Set<string>();
            const syncedLocalPathsLower = new Set<string>();

            const queue: Array<{ openlistDir: string; remoteDir: string; depth: number }> = [
              {
                openlistDir: dirPaths.openlistPath,
                remoteDir: dirPaths.remotePath,
                depth: 0,
              },
            ];
            let visitedDirs = 0;
            let syncedVideos = 0;
            let traversalComplete = true;

            while (queue.length > 0 && visitedDirs < DIR_RECURSION_MAX_DIRS && syncedVideos < DIR_RECURSION_MAX_VIDEOS) {
              const current = queue.shift()!;
              visitedDirs += 1;
              const listing = await listDirCached(current.openlistDir);
              if (!listing) {
                traversalComplete = false;
                continue;
              }
              if (listing.total !== undefined && listing.items.length < listing.total) {
                traversalComplete = false;
              }

              const dirItems = listing.items;
              const siblingSubtitles = dirItems.filter(
                (it) => !it.isDir && isSubtitleFileName(it.name),
              );
              const videoItems = dirItems.filter(
                (it) => !it.isDir && !isIgnoredLifeNameOrSegment(it.name) && isVideoFileName(it.name),
              );

              for (const vid of videoItems) {
                if (syncedVideos >= DIR_RECURSION_MAX_VIDEOS) {
                  traversalComplete = false;
                  break;
                }
                const videoOpenlistPath = joinOpenListPath(current.openlistDir, vid.name);
                const videoRemotePath = `${current.remoteDir.replace(/\/+$/, "")}/${vid.name}`;
                const res = await syncSingleVideoItem({
                  mapping,
                  openlistPath: videoOpenlistPath,
                  remotePath: videoRemotePath,
                  remoteFileId: null,
                  fileName: vid.name,
                  fileSizeBytes: vid.size,
                  sign: vid.sign ?? null,
                  siblingSubtitles,
                  siblingVideoCount: videoItems.length,
                  meta: null,
                });
                syncedVideos += 1;
                syncedOpenlistPaths.add(normalizeOpenListPath(videoOpenlistPath));
                if (res.localStrmPath) {
                  syncedLocalPathsLower.add(res.localStrmPath.toLowerCase());
                }
              }

              for (const sub of dirItems) {
                if (!sub.isDir || isIgnoredLifeNameOrSegment(sub.name)) continue;
                if (current.depth < DIR_RECURSION_MAX_DEPTH) {
                  queue.push({
                    openlistDir: joinOpenListPath(current.openlistDir, sub.name),
                    remoteDir: `${current.remoteDir.replace(/\/+$/, "")}/${sub.name}`,
                    depth: current.depth + 1,
                  });
                } else {
                  traversalComplete = false;
                }
              }
            }
            if (queue.length > 0) {
              traversalComplete = false;
            }

            // 仅在目录遍历完整且无截断/报错时才收集残余旧条目，并统一纳入暗哨+批量/突空熔断保护
            if (traversalComplete && (event.actionKind === "move" || event.actionKind === "rename")) {
              const mappingEntries = activeEntriesByMappingId.get(mapping.id) ?? [];
              const staleCandidates = new Map<string, StrmEngineEntry>();

              const normNewOpenPrefix = `${normalizeOpenListPath(dirPaths.openlistPath)}/`;
              for (const entry of mappingEntries) {
                const entryNormOpen = normalizeOpenListPath(entry.openlistPath);
                if (
                  entryNormOpen.startsWith(normNewOpenPrefix) &&
                  !syncedOpenlistPaths.has(entryNormOpen) &&
                  !syncedLocalPathsLower.has(entry.localStrmPath.toLowerCase())
                ) {
                  staleCandidates.set(entry.id, entry);
                }
              }

              const oldScanPath = matched.matchedScanLedgerRow?.path;
              if (oldScanPath) {
                const normOldScan = normalizeOpenListPath(oldScanPath);
                const normNewRemote = normalizeOpenListPath(dirPaths.remotePath);
                const storageMappings = strmCtx.mappings.filter(
                  (m) => m.connectedStorageId === deps.connectedStorageId,
                );

                for (const candidateMapping of storageMappings) {
                  const candidateEntries = activeEntriesByMappingId.get(candidateMapping.id) ?? [];
                  if (candidateEntries.length === 0) continue;

                  const oldRemoteCandidates = new Set<string>();
                  if (normOldScan !== "/") {
                    oldRemoteCandidates.add(normOldScan);
                  }
                  const rawCandidateRoot = (candidateMapping.remoteRootPath ?? "").trim();
                  if (rawCandidateRoot) {
                    const normCandidateRoot = normalizeOpenListPath(rawCandidateRoot);
                    const rootSeg = normCandidateRoot.split("/").filter(Boolean).pop();
                    if (
                      normCandidateRoot !== "/" &&
                      rootSeg &&
                      normOldScan.startsWith(`/${rootSeg}/`) &&
                      normOldScan !== normCandidateRoot &&
                      !normOldScan.startsWith(`${normCandidateRoot}/`)
                    ) {
                      oldRemoteCandidates.add(
                        `${normCandidateRoot}${normOldScan.slice(rootSeg.length + 1)}`,
                      );
                    }
                  }

                  for (const oldRemoteDir of oldRemoteCandidates) {
                    if (oldRemoteDir === "/" || oldRemoteDir === normNewRemote) continue;
                    const oldRemotePrefix = `${oldRemoteDir}/`;
                    for (const entry of candidateEntries) {
                      const entryNormRemote = normalizeOpenListPath(entry.remotePath);
                      if (
                        (entryNormRemote === oldRemoteDir ||
                          entryNormRemote.startsWith(oldRemotePrefix)) &&
                        !syncedLocalPathsLower.has(entry.localStrmPath.toLowerCase())
                      ) {
                        staleCandidates.set(entry.id, entry);
                      }
                    }
                  }
                }
              }

              // 同父目录 rename 时，若父目录列举未截断，检查同父目录下已消失的旧子目录残余条目
              if (event.actionKind === "rename" && !isSelfRoot) {
                const parentListing = await listDirCached(dirPaths.parentOpenlistDir);
                if (
                  parentListing &&
                  (parentListing.total === undefined ||
                    parentListing.items.length >= parentListing.total)
                ) {
                  const existingSubdirNames = new Set(
                    parentListing.items.filter((it) => it.isDir).map((it) => it.name),
                  );
                  const parentOpenNorm = normalizeOpenListPath(dirPaths.parentOpenlistDir);
                  const parentOpenPrefix =
                    parentOpenNorm === "/" ? "/" : `${parentOpenNorm}/`;
                  for (const entry of mappingEntries) {
                    const entryNormOpen = normalizeOpenListPath(entry.openlistPath);
                    if (!entryNormOpen.startsWith(parentOpenPrefix)) continue;
                    const relAfterParent = entryNormOpen.slice(parentOpenPrefix.length);
                    const firstSegment = relAfterParent.split("/")[0];
                    if (
                      firstSegment &&
                      relAfterParent.includes("/") &&
                      !existingSubdirNames.has(firstSegment) &&
                      !syncedLocalPathsLower.has(entry.localStrmPath.toLowerCase())
                    ) {
                      staleCandidates.set(entry.id, entry);
                    }
                  }
                }
              }

              for (const stale of staleCandidates.values()) {
                pendingLocalStaleCleanups.set(stale.id, stale);
              }
            }
          }
        } else if (
          matched.matchedByExistingLedger &&
          (event.actionKind === "move" || event.actionKind === "rename")
        ) {
          // 目录移出 STRM 映射根：依据旧扫描路径或账本精确条目纳入安全删除校验
          for (const entry of matched.matchedLedgerEntries) {
            pendingCloudDeletions.set(entry.id, entry);
          }
          if (matched.matchedScanLedgerRow?.path) {
            const oldPrefix = `${matched.matchedScanLedgerRow.path}/`;
            for (const mapping of strmCtx.mappings) {
              if (mapping.connectedStorageId !== deps.connectedStorageId) continue;
              for (const entry of activeEntriesByMappingId.get(mapping.id) ?? []) {
                if (entry.remotePath.startsWith(oldPrefix)) {
                  pendingCloudDeletions.set(entry.id, entry);
                }
              }
            }
          }
        }
      }
    }

    // 1.3 已有库局部扫描收集（严格仅限命中 ScanConfiguration.sourceRoots）
    if (deps.library && matched.matchedScanConfigs.length > 0) {
      for (const scanMatch of matched.matchedScanConfigs) {
        let bucket = pendingSubdirScans.get(scanMatch.config.configId);
        if (!bucket) {
          bucket = { config: scanMatch.config, roots: new Map() };
          pendingSubdirScans.set(scanMatch.config.configId, bucket);
        }

        let targetDirId = scanMatch.anchorRootId;
        let targetDirName = scanMatch.anchorRootName;
        let targetParentId: string | null = null;

        if (event.actionKind !== "delete") {
          if (event.isDirectory && isValidNonRootId(event.fileId)) {
            targetDirId = event.fileId;
            targetDirName = event.fileName || scanMatch.anchorRootName;
            targetParentId = isValidNonRootId(event.parentId) ? event.parentId : null;
          } else if (isValidNonRootId(event.parentId)) {
            targetDirId = event.parentId;
            const parentInAncestors = ancestors?.find((a) => a.cid === event.parentId);
            const grandParent =
              ancestors && ancestors.length >= 2 ? ancestors[ancestors.length - 2] : undefined;
            targetDirName = parentInAncestors?.name || scanMatch.anchorRootName;
            targetParentId =
              grandParent && isValidNonRootId(grandParent.cid) ? grandParent.cid : null;
          }
        }

        bucket.roots.set(targetDirId, {
          directoryId: targetDirId,
          name: targetDirName,
          anchorRootId: scanMatch.anchorRootId,
          ...(targetParentId !== null ? { parentDirectoryId: targetParentId } : {}),
        });
      }
    }
  }

  // ==================== 2. 执行云端删除/移出与目录移改残余的安全清理（暗哨 + 批量/突空熔断） ====================
  if (strmCtx && (pendingCloudDeletions.size > 0 || pendingLocalStaleCleanups.size > 0)) {
    const cleanupQueue: Array<{ entry: StrmEngineEntry; nextStatus: "deleted_cloud" | "deleted_local" }> = [];
    for (const entry of pendingCloudDeletions.values()) {
      cleanupQueue.push({ entry, nextStatus: "deleted_cloud" });
    }
    for (const entry of pendingLocalStaleCleanups.values()) {
      if (!pendingCloudDeletions.has(entry.id)) {
        cleanupQueue.push({ entry, nextStatus: "deleted_local" });
      }
    }
    const sentinel = await verifyStrmMountSentinel(strmCtx.strmRoot);
    if (!sentinel.healthy) {
      const reason = `115 增量删片触发暗哨保护熔断，已中止清理：${sentinel.reason ?? "挂载暗哨不可读"}`;
      outcome.fuseTripped = true;
      outcome.fuseReason = reason;
      await strmCtx.onFuseTrippedAlert?.(reason);
    } else if (cleanupQueue.length > strmCtx.settings.deleteBatchFuseCount) {
      const reason = `115 增量删片单批待清理 ${cleanupQueue.length} 条，超过批量熔断阈值 ${strmCtx.settings.deleteBatchFuseCount}，已中止清理`;
      outcome.fuseTripped = true;
      outcome.fuseReason = reason;
      await strmCtx.onFuseTrippedAlert?.(reason);
    } else {
      // 检查整映射目录突空熔断（单映射待清理 >= 2 且清理后该映射将无剩余活跃条目）
      const countByMapping = new Map<string, number>();
      for (const { entry } of cleanupQueue) {
        countByMapping.set(entry.mappingId, (countByMapping.get(entry.mappingId) ?? 0) + 1);
      }
      let emptyMappingReason: string | null = null;
      for (const [mappingId, delCount] of countByMapping.entries()) {
        const activeList = activeEntriesByMappingId.get(mappingId) ?? [];
        const existingLocalSet = new Set(activeList.map((e) => e.localStrmPath.toLowerCase()));
        let newlyAddedCount = 0;
        for (const p of newlySyncedByMappingId.get(mappingId) ?? []) {
          if (!existingLocalSet.has(p)) {
            newlyAddedCount += 1;
          }
        }
        const totalActive = activeList.length;
        if (delCount >= 2 && totalActive > 0 && totalActive + newlyAddedCount - delCount <= 0) {
          emptyMappingReason = `115 增量删片将清空映射（${mappingId}）全部 ${totalActive} 条记录，触发整目录突空熔断并中止清理`;
          break;
        }
      }

      if (emptyMappingReason) {
        outcome.fuseTripped = true;
        outcome.fuseReason = emptyMappingReason;
        await strmCtx.onFuseTrippedAlert?.(emptyMappingReason);
      } else {
        for (const { entry, nextStatus } of cleanupQueue) {
          await cleanupInternalMovedEntry(entry, nextStatus);
        }
      }
    }
  }

  // ==================== 3. 失效受影响映射的持久化目录索引缓存 ====================
  if (strmCtx && touchedMappingIds.size > 0 && strmCtx.store.deleteDirectoryIndexByMapping) {
    for (const mappingId of touchedMappingIds) {
      await strmCtx.store.deleteDirectoryIndexByMapping(deps.accountId, mappingId);
    }
  }

  // ==================== 4. 触发已有库局部授权扫描 ====================
  if (deps.library && pendingSubdirScans.size > 0) {
    const nowIso = now().toISOString();
    for (const { config, roots } of pendingSubdirScans.values()) {
      const hasActive = await deps.library.scanStore.hasActiveTaskForConfiguration(
        config.scope,
        config.configId,
      );
      if (hasActive) continue;

      const taskId = `life-${randomUUID().replace(/-/g, "")}`;
      const created: ScanTask | null = await deps.library.scanStore.createAuthorizedSubdirTask({
        taskId,
        scope: config.scope,
        configuration: config,
        subdirRoots: [...roots.values()],
        now: nowIso,
      });
      if (created) {
        outcome.queuedScanTaskIds.push(created.taskId);
      }
    }
    if (outcome.queuedScanTaskIds.length > 0) {
      deps.library.onPartialScanQueued?.(outcome.queuedScanTaskIds);
    }
  }

  // ==================== 5. 媒体服务器精准路径刷新 ====================
  if (affectedEmbyPaths.size > 0 && deps.refreshMediaServers) {
    const pathsToRefresh = [...affectedEmbyPaths];
    try {
      await deps.refreshMediaServers(pathsToRefresh);
    } catch (error) {
      const safeErr = sanitizePan115LifeErrorMessage(
        error instanceof Error ? error.message : String(error),
      );
      throw new Error(`媒体服务器精准刷新失败：${safeErr}`);
    }
  }

  outcome.touchedMappingIds = [...touchedMappingIds];
  outcome.affectedEmbyPaths = [...affectedEmbyPaths];
  return outcome;
}
