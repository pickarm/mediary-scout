"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  File,
  Folder,
  FolderCog,
  FolderOpen,
  HardDrive,
  Link2,
  Loader2,
  Pencil,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import type { SafeLibraryStorage } from "./library-scan-client";
import {
  STORAGE_PROVIDER_LABELS,
  autoAlignStrmMappings,
  browseOpenlistDirectory,
  createStrmMapping,
  deleteStrmMapping,
  formatStrmBytes,
  getErrorMessage,
  normalizeLocalSubpath,
  normalizeOpenlistPath,
  saveStrmSettingsDetailed,
  syncStrmPathChange,
  testOpenlistConnection,
  updateStrmMappingDetailed,
  validateLocalSubpath,
  type StrmAutoAlignMatchStrategy,
  type StrmAutoAlignResult,
  type StrmMappingPayload,
  type StrmMappingView,
  type StrmMediaKind,
  type StrmOpenlistAuthMode,
  type StrmOpenlistBrowseItem,
  type StrmOpenlistTestResult,
  type StrmPathChangeOffer,
  type StrmPathSyncRequest,
  type StrmSettingsView,
  type StrmUrlEncodingMode,
} from "./library-strm-client";
import styles from "./library-strm-panel.module.css";

export interface LibraryStrmMappingsProps {
  strmRoot: string;
  settings: StrmSettingsView;
  mappings: readonly StrmMappingView[];
  storages: readonly SafeLibraryStorage[];
  busy: boolean;
  onSettingsSaved: (next: StrmSettingsView) => void;
  onMappingsMutated: () => Promise<void> | void;
  onRunMapping: (mappingId: string) => void;
}

interface MappingDraft {
  id: string | null;
  connectedStorageId: string;
  storageLabel: string;
  remoteRootId: string;
  remoteRootPath: string;
  openlistPath: string;
  localSubpath: string;
  embyPathPrefix: string;
  mediaKind: StrmMediaKind;
  copySubtitles: boolean;
  uploadScrapedToCloud: boolean;
  enabled: boolean;
}

const MEDIA_KIND_LABELS: Record<StrmMediaKind, string> = {
  mixed: "混合（电影与剧集）",
  movie: "仅电影",
  tv: "仅剧集",
};

const MATCH_STRATEGY_LABELS: Record<StrmAutoAlignMatchStrategy, string> = {
  exact_path: "精确路径命中",
  fingerprint: "片目指纹锁定",
  folder_name: "目录名匹配",
  unmatched: "未自动命中",
};

function createEmptyMappingDraft(storages: readonly SafeLibraryStorage[]): MappingDraft {
  const preferred = storages.find((item) => item.status === "active") ?? storages[0] ?? null;
  return {
    id: null,
    connectedStorageId: preferred?.id ?? "",
    storageLabel: preferred?.label ?? "",
    remoteRootId: "",
    remoteRootPath: "",
    openlistPath: "/",
    localSubpath: "",
    embyPathPrefix: "",
    mediaKind: "mixed",
    copySubtitles: true,
    uploadScrapedToCloud: false,
    enabled: true,
  };
}

function draftFromMapping(mapping: StrmMappingView): MappingDraft {
  return {
    id: mapping.id,
    connectedStorageId: mapping.connectedStorageId,
    storageLabel: mapping.storageLabel,
    remoteRootId: mapping.remoteRootId,
    remoteRootPath: mapping.remoteRootPath,
    openlistPath: mapping.openlistPath,
    localSubpath: mapping.localSubpath,
    embyPathPrefix: mapping.embyPathPrefix,
    mediaKind: mapping.mediaKind,
    copySubtitles: mapping.copySubtitles,
    uploadScrapedToCloud: mapping.uploadScrapedToCloud,
    enabled: mapping.enabled,
  };
}

function joinLocalPreview(strmRoot: string, subpath: string): string {
  const cleanRoot = strmRoot.replace(/\/+$/, "") || "/app/strm";
  const cleanSub = normalizeLocalSubpath(subpath);
  return cleanSub ? `${cleanRoot}/${cleanSub}` : cleanRoot;
}

export function LibraryStrmMappings({
  strmRoot,
  settings,
  mappings,
  storages,
  busy,
  onSettingsSaved,
  onMappingsMutated,
  onRunMapping,
}: LibraryStrmMappingsProps) {
  const [enabled, setEnabled] = useState(settings.enabled);
  const [openlistBaseUrl, setOpenlistBaseUrl] = useState(settings.openlistBaseUrl);
  const [openlistAuthMode, setOpenlistAuthMode] = useState<StrmOpenlistAuthMode>(
    settings.openlistAuthMode,
  );
  const [openlistUsername, setOpenlistUsername] = useState(settings.openlistUsername);
  const [openlistToken, setOpenlistToken] = useState("");
  const [openlistPassword, setOpenlistPassword] = useState("");
  const [playUrlPrefix, setPlayUrlPrefix] = useState(settings.playUrlPrefix);
  const [urlEncodingMode, setUrlEncodingMode] = useState<StrmUrlEncodingMode>(
    settings.urlEncodingMode,
  );

  const [savingConn, setSavingConn] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [testResult, setTestResult] = useState<StrmOpenlistTestResult | null>(null);
  const [connNotice, setConnNotice] = useState<string | null>(null);
  const [connError, setConnError] = useState<string | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [draft, setDraft] = useState<MappingDraft>(() => createEmptyMappingDraft(storages));
  const [savingMapping, setSavingMapping] = useState(false);
  const [mappingError, setMappingError] = useState<string | null>(null);
  const [mappingNotice, setMappingNotice] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [mutatingId, setMutatingId] = useState<string | null>(null);
  const [pathChangeOffer, setPathChangeOffer] = useState<StrmPathChangeOffer | null>(null);
  const [syncingPathOffer, setSyncingPathOffer] = useState(false);

  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserTarget, setBrowserTarget] = useState<"mapping" | "align">("mapping");
  const [browsePath, setBrowsePath] = useState("/");
  const [browseItems, setBrowseItems] = useState<StrmOpenlistBrowseItem[]>([]);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const browseControllerRef = useRef<AbortController | null>(null);

  const preferredAlignStorage = useMemo(
    () => storages.find((item) => item.status === "active") ?? storages[0] ?? null,
    [storages],
  );
  const [alignOpen, setAlignOpen] = useState(false);
  const [alignStorageId, setAlignStorageId] = useState(preferredAlignStorage?.id ?? "");
  const [alignMountRoot, setAlignMountRoot] = useState("/");
  const [alignEmbyBasePrefix, setAlignEmbyBasePrefix] = useState("");
  const [alignCopySubtitles, setAlignCopySubtitles] = useState(true);
  const [alignUploadToCloud, setAlignUploadToCloud] = useState(false);
  const [alignProbing, setAlignProbing] = useState(false);
  const [alignApplying, setAlignApplying] = useState(false);
  const [alignError, setAlignError] = useState<string | null>(null);
  const [alignResult, setAlignResult] = useState<StrmAutoAlignResult | null>(null);

  useEffect(() => {
    const exists = storages.some((item) => item.id === alignStorageId);
    if (!exists) {
      setAlignStorageId(preferredAlignStorage?.id ?? "");
      setAlignResult(null);
    }
  }, [alignStorageId, preferredAlignStorage?.id, storages]);

  const isConnDirtyRef = useRef(false);
  isConnDirtyRef.current =
    enabled !== settings.enabled
    || openlistBaseUrl !== settings.openlistBaseUrl
    || openlistAuthMode !== settings.openlistAuthMode
    || openlistUsername !== settings.openlistUsername
    || playUrlPrefix !== settings.playUrlPrefix
    || urlEncodingMode !== settings.urlEncodingMode
    || openlistToken.length > 0
    || openlistPassword.length > 0;

  const syncConnectionFromSettings = useCallback((src: StrmSettingsView) => {
    setEnabled(src.enabled);
    setOpenlistBaseUrl(src.openlistBaseUrl);
    setOpenlistAuthMode(src.openlistAuthMode);
    setOpenlistUsername(src.openlistUsername);
    setOpenlistToken("");
    setOpenlistPassword("");
    setPlayUrlPrefix(src.playUrlPrefix);
    setUrlEncodingMode(src.urlEncodingMode);
  }, []);

  const connectionSettingsSig = useMemo(
    () =>
      JSON.stringify([
        settings.enabled,
        settings.openlistBaseUrl,
        settings.openlistAuthMode,
        settings.openlistUsername,
        settings.hasOpenlistToken,
        settings.openlistTokenMask,
        settings.hasOpenlistPassword,
        settings.openlistPasswordMask,
        settings.playUrlPrefix,
        settings.urlEncodingMode,
      ]),
    [settings],
  );
  const prevConnSigRef = useRef(connectionSettingsSig);

  useEffect(() => {
    if (prevConnSigRef.current === connectionSettingsSig) return;
    prevConnSigRef.current = connectionSettingsSig;
    if (isConnDirtyRef.current) return;
    syncConnectionFromSettings(settings);
  }, [connectionSettingsSig, settings, syncConnectionFromSettings]);

  const storageMap = useMemo(() => {
    const map = new Map<string, SafeLibraryStorage>();
    for (const item of storages) {
      map.set(item.id, item);
    }
    return map;
  }, [storages]);

  const loadBrowsePath = useCallback(async (targetPath: string, refresh = false) => {
    browseControllerRef.current?.abort();
    const controller = new AbortController();
    browseControllerRef.current = controller;
    const cleanPath = normalizeOpenlistPath(targetPath);
    setBrowseLoading(true);
    setBrowseError(null);
    try {
      const res = await browseOpenlistDirectory(cleanPath, { refresh, signal: controller.signal });
      if (controller.signal.aborted) return;
      const sorted = [...res.items].sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name, "zh-CN");
      });
      setBrowsePath(normalizeOpenlistPath(res.path));
      setBrowseItems(sorted);
    } catch (cause) {
      if (controller.signal.aborted) return;
      setBrowseError(
        getErrorMessage(cause, "读取 OpenList 目录失败，请先保存并测试 OpenList 连接。"),
      );
    } finally {
      if (!controller.signal.aborted) {
        setBrowseLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!browserOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        browseControllerRef.current?.abort();
        setBrowserOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      browseControllerRef.current?.abort();
    };
  }, [browserOpen]);

  const openDirectoryBrowser = (target: "mapping" | "align" = "mapping") => {
    const startPath = normalizeOpenlistPath(
      target === "align" ? alignMountRoot || "/" : draft.openlistPath || "/",
    );
    setBrowserTarget(target);
    setBrowsePath(startPath);
    setBrowseItems([]);
    setBrowseError(null);
    setBrowserOpen(true);
    void loadBrowsePath(startPath, false);
  };

  const closeDirectoryBrowser = () => {
    browseControllerRef.current?.abort();
    setBrowserOpen(false);
  };

  const applyBrowserSelection = (pickedPath: string, fallbackLeaf: string) => {
    const cleanPath = normalizeOpenlistPath(pickedPath);
    if (browserTarget === "align") {
      setAlignMountRoot(cleanPath);
      setAlignResult(null);
      setAlignError(null);
    } else {
      setDraft((prev) => ({
        ...prev,
        openlistPath: cleanPath,
        localSubpath: prev.localSubpath || fallbackLeaf,
      }));
    }
    closeDirectoryBrowser();
  };

  const handleRunAutoAlign = async (apply: boolean) => {
    if (!alignStorageId) {
      setAlignError("请先选择一块已在巡影中绑定的网盘。");
      return;
    }
    const cleanRoot = normalizeOpenlistPath(alignMountRoot || "/");
    if (apply) setAlignApplying(true);
    else setAlignProbing(true);
    setAlignError(null);
    setMappingNotice(null);
    try {
      const result = await autoAlignStrmMappings({
        connectedStorageId: alignStorageId,
        openlistMountRoot: cleanRoot,
        apply,
        copySubtitles: alignCopySubtitles,
        uploadScrapedToCloud: alignUploadToCloud,
        ...(alignEmbyBasePrefix.trim() ? { embyBasePrefix: alignEmbyBasePrefix.trim() } : {}),
      });
      setAlignResult(result);
      if (apply) {
        const matchedTotal = result.createdCount + result.updatedCount;
        setMappingNotice(
          matchedTotal > 0
            ? `一键对齐完成：已自动新增 ${result.createdCount} 条、更新 ${result.updatedCount} 条目录映射。`
            : "当前没有可自动应用的命中目录，请检查 OpenList 挂载位置或手动新增映射。",
        );
        await onMappingsMutated();
      }
    } catch (cause) {
      setAlignError(
        getErrorMessage(
          cause,
          apply
            ? "批量应用映射失败，请检查 OpenList 连接与目录设置。"
            : "自动探测对齐失败，请先保存并测试 OpenList 连接。",
        ),
      );
    } finally {
      setAlignProbing(false);
      setAlignApplying(false);
    }
  };

  const handleTestConnection = async () => {
    setTestingConn(true);
    setTestResult(null);
    setConnError(null);
    setConnNotice(null);
    try {
      const trimmedBaseUrl = openlistBaseUrl.trim();
      const trimmedUsername = openlistUsername.trim();
      const result = await testOpenlistConnection({
        ...(trimmedBaseUrl ? { openlistBaseUrl: trimmedBaseUrl } : {}),
        openlistAuthMode,
        ...(openlistAuthMode === "password" && trimmedUsername
          ? { openlistUsername: trimmedUsername }
          : {}),
        ...(openlistAuthMode === "token" && openlistToken.trim()
          ? { openlistToken }
          : {}),
        ...(openlistAuthMode === "password" && openlistPassword.trim()
          ? { openlistPassword }
          : {}),
      });
      setTestResult(result);
    } catch (cause) {
      setTestResult({
        ok: false,
        message: getErrorMessage(cause, "测试连接失败，请检查 OpenList 地址与网络连通性。"),
      });
    } finally {
      setTestingConn(false);
    }
  };

  const handleSaveConnection = async () => {
    const trimmedUrl = openlistBaseUrl.trim();
    const trimmedPrefix = playUrlPrefix.trim();
    if (trimmedUrl && !/^https?:\/\//i.test(trimmedUrl)) {
      setConnError("OpenList 服务地址必须以 http:// 或 https:// 开头。");
      return;
    }
    if (trimmedPrefix && !/^https?:\/\//i.test(trimmedPrefix)) {
      setConnError("OpenList 访问域名必须以 http:// 或 https:// 开头。");
      return;
    }
    setSavingConn(true);
    setConnError(null);
    setConnNotice(null);
    try {
      const { settings: updated, pathChangeOffer: offer } = await saveStrmSettingsDetailed({
        enabled,
        openlistBaseUrl: trimmedUrl,
        openlistAuthMode,
        openlistUsername: openlistUsername.trim(),
        ...(openlistAuthMode === "token" && openlistToken.trim() ? { openlistToken } : {}),
        ...(openlistAuthMode === "password" && openlistPassword.trim()
          ? { openlistPassword }
          : {}),
        playUrlPrefix: trimmedPrefix,
        urlEncodingMode,
      });
      syncConnectionFromSettings(updated);
      onSettingsSaved(updated);
      setConnNotice("OpenList 连接配置已保存。");
      if (offer) {
        setPathChangeOffer(offer);
      }
    } catch (cause) {
      setConnError(getErrorMessage(cause, "保存 OpenList 连接配置失败。"));
    } finally {
      setSavingConn(false);
    }
  };

  const openCreateEditor = () => {
    setDraft(createEmptyMappingDraft(storages));
    setMappingError(null);
    setMappingNotice(null);
    setEditorOpen(true);
  };

  const openEditEditor = (mapping: StrmMappingView) => {
    setDraft(draftFromMapping(mapping));
    setMappingError(null);
    setMappingNotice(null);
    setEditorOpen(true);
  };

  const handleSaveMapping = async () => {
    const subpathError = validateLocalSubpath(draft.localSubpath);
    if (subpathError) {
      setMappingError(subpathError);
      return;
    }
    const cleanOpenlistPath = normalizeOpenlistPath(draft.openlistPath);
    if (cleanOpenlistPath.split("/").some((seg) => seg === "..")) {
      setMappingError("OpenList 路径不能包含「..」。");
      return;
    }
    const matchedStorage = storageMap.get(draft.connectedStorageId);
    const trimmedRemoteRootId = draft.remoteRootId.trim();
    const trimmedRemoteRootPath = draft.remoteRootPath.trim();
    const trimmedEmbyPrefix = draft.embyPathPrefix.trim();
    const isEditing = draft.id !== null;
    const payload: StrmMappingPayload = {
      connectedStorageId: draft.connectedStorageId,
      storageLabel: draft.connectedStorageId
        ? matchedStorage?.label ?? (draft.storageLabel.trim() || "未命名网盘")
        : "",
      ...(isEditing || trimmedRemoteRootId ? { remoteRootId: trimmedRemoteRootId } : {}),
      ...(isEditing || trimmedRemoteRootPath ? { remoteRootPath: trimmedRemoteRootPath } : {}),
      openlistPath: cleanOpenlistPath,
      localSubpath: normalizeLocalSubpath(draft.localSubpath),
      ...(isEditing || trimmedEmbyPrefix ? { embyPathPrefix: trimmedEmbyPrefix } : {}),
      mediaKind: draft.mediaKind,
      copySubtitles: draft.copySubtitles,
      uploadScrapedToCloud: draft.uploadScrapedToCloud,
      enabled: draft.enabled,
    };

    setSavingMapping(true);
    setMappingError(null);
    setMappingNotice(null);
    try {
      if (draft.id) {
        const { pathChangeOffer: offer } = await updateStrmMappingDetailed(draft.id, payload);
        setMappingNotice(`已更新目录映射：${payload.openlistPath} → ${payload.localSubpath}`);
        if (offer) {
          setPathChangeOffer(offer);
        }
      } else {
        await createStrmMapping(payload);
        setMappingNotice(`已新增目录映射：${payload.openlistPath} → ${payload.localSubpath}`);
      }
      setEditorOpen(false);
      await onMappingsMutated();
    } catch (cause) {
      setMappingError(getErrorMessage(cause, "保存目录映射失败，请检查路径后重试。"));
    } finally {
      setSavingMapping(false);
    }
  };

  const handleToggleMapping = async (mapping: StrmMappingView) => {
    setMutatingId(mapping.id);
    setMappingError(null);
    setMappingNotice(null);
    try {
      await updateStrmMappingDetailed(mapping.id, { enabled: !mapping.enabled });
      await onMappingsMutated();
    } catch (cause) {
      setMappingError(getErrorMessage(cause, "切换映射开关失败。"));
    } finally {
      setMutatingId(null);
    }
  };

  const handleDeleteMapping = async (mapping: StrmMappingView) => {
    setMutatingId(mapping.id);
    setMappingError(null);
    setMappingNotice(null);
    try {
      await deleteStrmMapping(mapping.id);
      setPendingDeleteId(null);
      setMappingNotice(`已删除目录映射「${mapping.openlistPath}」（不会删除网盘原文件）。`);
      await onMappingsMutated();
    } catch (cause) {
      setMappingError(getErrorMessage(cause, "删除目录映射失败。"));
    } finally {
      setMutatingId(null);
    }
  };

  const breadcrumbSegments = useMemo(() => {
    const clean = normalizeOpenlistPath(browsePath);
    if (clean === "/") return [];
    const parts = clean.slice(1).split("/");
    return parts.map((name, idx) => ({
      name,
      path: `/${parts.slice(0, idx + 1).join("/")}`,
    }));
  }, [browsePath]);

  const parentBrowsePath = useMemo(() => {
    if (breadcrumbSegments.length <= 1) return "/";
    return breadcrumbSegments[breadcrumbSegments.length - 2]?.path ?? "/";
  }, [breadcrumbSegments]);

  const handleConfirmPathChangeSync = async () => {
    if (!pathChangeOffer || syncingPathOffer) return;
    let payload: StrmPathSyncRequest | null = null;
    if (
      pathChangeOffer.kind === "mapping_local_change"
      && pathChangeOffer.mappingId
      && pathChangeOffer.fromPath
    ) {
      payload = {
        action: "migrate_mapping_local",
        mappingId: pathChangeOffer.mappingId,
        fromLocalSubpath: pathChangeOffer.fromPath,
        ...(pathChangeOffer.toPath ? { toLocalSubpath: pathChangeOffer.toPath } : {}),
        ...(pathChangeOffer.fromOpenlistPath
          ? { fromOpenlistPath: pathChangeOffer.fromOpenlistPath }
          : {}),
        ...(pathChangeOffer.toOpenlistPath
          ? { toOpenlistPath: pathChangeOffer.toOpenlistPath }
          : {}),
      };
    } else if (pathChangeOffer.kind === "openlist_url_change") {
      payload = {
        action: "rewrite_openlist_urls",
        ...(pathChangeOffer.mappingId ? { mappingId: pathChangeOffer.mappingId } : {}),
        ...(pathChangeOffer.fromOpenlistPath
          ? { fromOpenlistPath: pathChangeOffer.fromOpenlistPath }
          : {}),
        ...(pathChangeOffer.toOpenlistPath
          ? { toOpenlistPath: pathChangeOffer.toOpenlistPath }
          : {}),
      };
    } else if (pathChangeOffer.kind === "emby_prefix_change" && pathChangeOffer.mappingId) {
      payload = {
        action: "refresh_emby_prefix",
        mappingId: pathChangeOffer.mappingId,
      };
    }
    if (!payload) {
      setPathChangeOffer(null);
      return;
    }

    setSyncingPathOffer(true);
    setMappingError(null);
    try {
      const result = await syncStrmPathChange(payload);
      setPathChangeOffer(null);
      setMappingNotice(result.summary);
      await onMappingsMutated();
    } catch (cause) {
      setMappingError(getErrorMessage(cause, "执行路径同步失败，请稍后重试。"));
    } finally {
      setSyncingPathOffer(false);
    }
  };

  return (
    <div className={styles.root}>
      {/* OpenList 连接配置 */}
      <section className={styles.panel} aria-labelledby="strm-openlist-heading">
        <div className={styles.sectionHeader}>
          <div>
            <h3 id="strm-openlist-heading">OpenList 连接配置</h3>
            <p>
              巡影通过 OpenList 读取网盘目录并生成 .strm 播放直链。保存密钥后页面仅展示脱敏掩码，留空保存会保留原有密钥。
            </p>
          </div>
          <div className={styles.headerActions}>
            <button
              type="button"
              className="secondary-button"
              data-testid="btn-strm-test-openlist"
              onClick={() => void handleTestConnection()}
              disabled={testingConn || savingConn}
            >
              {testingConn ? <Loader2 size={14} className={styles.spin} /> : <Plug size={14} />}
              {testingConn ? "测试连接中…" : "测试 OpenList 连接"}
            </button>
            <button
              type="button"
              className={`primary-button ${styles.compactButton}`}
              data-testid="btn-strm-save-openlist"
              onClick={() => void handleSaveConnection()}
              disabled={savingConn}
            >
              {savingConn ? <Loader2 size={14} className={styles.spin} /> : <Save size={14} />}
              {savingConn ? "保存中…" : "保存连接配置"}
            </button>
          </div>
        </div>

        <label className={styles.checkboxRow}>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          <div className={styles.checkboxCopy}>
            <strong>启用 STRM 生成与入库后自动联动</strong>
            <span>
              开启后，新影片入库整理完成或定时校对时，会自动生成 .strm 文件、补齐 Emby 规范海报与 NFO 并精准刷新媒体库。
            </span>
          </div>
        </label>

        <div className={styles.formGrid}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>OpenList 服务地址</span>
            <input
              type="url"
              className={`${styles.input} ${styles.inputMono}`}
              value={openlistBaseUrl}
              onChange={(event) => setOpenlistBaseUrl(event.target.value)}
              placeholder="例如 http://192.168.1.10:5244"
            />
            <span className={styles.fieldHint}>
              填巡影容器能访问到的 OpenList 地址，请勿在网址里直接拼账号密码。
            </span>
          </label>

          <label className={styles.field}>
            <span className={styles.fieldLabel}>OpenList 访问域名（可选）</span>
            <input
              type="url"
              className={`${styles.input} ${styles.inputMono}`}
              value={playUrlPrefix}
              onChange={(event) => setPlayUrlPrefix(event.target.value)}
              placeholder="https://openlist.example.com"
            />
            <span className={styles.fieldHint}>
              可选，直接填写你的 OpenList 域名即可（如 https://openlist.xxx.com）；留空则默认沿用左侧的 OpenList 服务地址。
            </span>
          </label>

          <div className={styles.field}>
            <span className={styles.fieldLabel}>登录认证方式</span>
            <div className={styles.pillSwitchRow}>
              <button
                type="button"
                className={`${styles.filterButton} ${openlistAuthMode === "token" ? styles.filterButtonActive : ""}`}
                onClick={() => setOpenlistAuthMode("token")}
              >
                访问令牌（推荐）
              </button>
              <button
                type="button"
                className={`${styles.filterButton} ${openlistAuthMode === "password" ? styles.filterButtonActive : ""}`}
                onClick={() => setOpenlistAuthMode("password")}
              >
                账号密码登录
              </button>
            </div>
            <span className={styles.fieldHint}>
              推荐在 OpenList 后台「设置 → 其他」复制令牌，无需明文保存管理密码。
            </span>
          </div>

          <div className={styles.field}>
            <span className={styles.fieldLabel}>STRM 链接路径编码方式</span>
            <div className={styles.pillSwitchRow}>
              <button
                type="button"
                className={`${styles.filterButton} ${urlEncodingMode === "segment" ? styles.filterButtonActive : ""}`}
                onClick={() => setUrlEncodingMode("segment")}
              >
                按目录分段编码（推荐）
              </button>
              <button
                type="button"
                className={`${styles.filterButton} ${urlEncodingMode === "raw" ? styles.filterButtonActive : ""}`}
                onClick={() => setUrlEncodingMode("raw")}
              >
                保留原始路径
              </button>
            </div>
            <span className={styles.fieldHint}>
              分段编码会自动处理中文、空格、方括号与 # 号，防止 Emby / 爆米花播放报 404。
            </span>
          </div>

          {openlistAuthMode === "token" ? (
            <label className={`${styles.field} ${styles.fieldFull}`}>
              <span className={styles.fieldLabel}>
                <span>OpenList 访问令牌</span>
                {settings.hasOpenlistToken && (
                  <span className={styles.secretBadge}>
                    已保存{settings.openlistTokenMask ? `（${settings.openlistTokenMask}）` : ""}
                  </span>
                )}
              </span>
              <input
                type="password"
                autoComplete="new-password"
                className={`${styles.input} ${styles.inputMono}`}
                value={openlistToken}
                onChange={(event) => setOpenlistToken(event.target.value)}
                placeholder={
                  settings.hasOpenlistToken
                    ? "已配置令牌，留空保存将保留原令牌；如需更换请填入新令牌"
                    : "请输入 OpenList 后台的访问令牌"
                }
              />
            </label>
          ) : (
            <>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>OpenList 用户名</span>
                <input
                  type="text"
                  autoComplete="username"
                  className={styles.input}
                  value={openlistUsername}
                  onChange={(event) => setOpenlistUsername(event.target.value)}
                  placeholder="例如 admin"
                />
              </label>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>
                  <span>OpenList 登录密码</span>
                  {settings.hasOpenlistPassword && (
                    <span className={styles.secretBadge}>
                      已保存{settings.openlistPasswordMask ? `（${settings.openlistPasswordMask}）` : ""}
                    </span>
                  )}
                </span>
                <input
                  type="password"
                  autoComplete="new-password"
                  className={styles.input}
                  value={openlistPassword}
                  onChange={(event) => setOpenlistPassword(event.target.value)}
                  placeholder={
                    settings.hasOpenlistPassword
                      ? "已配置密码，留空保存将保留原密码"
                      : "请输入 OpenList 密码"
                  }
                />
              </label>
            </>
          )}
        </div>

        {testResult && (
          <div className={testResult.ok ? styles.noticeOk : styles.noticeError} role="status">
            {testResult.ok ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
            <span>
              {testResult.message}
              {testResult.ok && testResult.rootCount !== undefined
                ? `（已识别 ${testResult.rootCount} 个根目录项）`
                : ""}
            </span>
          </div>
        )}

        {connNotice && (
          <div className={styles.noticeOk} role="status">
            <CheckCircle2 size={16} />
            <span>{connNotice}</span>
          </div>
        )}

        {connError && (
          <div className={styles.noticeError} role="alert">
            <AlertTriangle size={16} />
            <span>{connError}</span>
          </div>
        )}
      </section>

      {/* 多网盘聚合映射 */}
      <section className={styles.panel} aria-labelledby="strm-mappings-heading">
        <div className={styles.sectionHeader}>
          <div>
            <h3 id="strm-mappings-heading">多网盘聚合目录映射（{mappings.length}）</h3>
            <p>
              把 115、夸克、光鸭、123 等多个网盘里的影视目录都映射到同一个本地 STRM 根目录（当前根目录：
              <code className={styles.pathCode}>{strmRoot}</code>{" "}
              <Link
                href="/settings?tab=services#strm-root"
                className="secondary-button"
                data-testid="link-strm-root-settings-inline"
                style={{ padding: "2px 9px", minHeight: 24, fontSize: 11.5, marginLeft: 4 }}
              >
                <FolderCog size={12} aria-hidden />
                去设置修改目录
              </Link>
              ），Emby 只需添加这一个目录就能汇总全部网盘片库。
            </p>
          </div>
          <div className={styles.headerActions}>
            <button
              type="button"
              className="secondary-button"
              data-testid="btn-strm-auto-align-open"
              onClick={() => {
                setAlignOpen((prev) => !prev);
                setAlignError(null);
              }}
              disabled={storages.length === 0}
              title={
                storages.length === 0
                  ? "请先在设置中绑定网盘后再使用智能对齐"
                  : "自动探测该网盘在 OpenList 中的真实目录并一键生成全部映射"
              }
            >
              <Wand2 size={14} />
              {alignOpen ? "收起智能对齐" : "一键智能对齐网盘目录"}
            </button>
            <button
              type="button"
              className={`primary-button ${styles.compactButton}`}
              data-testid="btn-strm-add-mapping"
              onClick={openCreateEditor}
            >
              <Plus size={14} />
              新增目录映射
            </button>
          </div>
        </div>

        {pathChangeOffer && (
          <div
            role="status"
            data-testid="strm-mapping-path-offer"
            style={{
              padding: "12px 14px",
              borderRadius: 10,
              border: "1px solid rgba(255, 164, 43, 0.45)",
              background: "rgba(255, 164, 43, 0.08)",
              display: "flex",
              flexDirection: "column",
              gap: 10,
              marginBottom: 12,
            }}
          >
            <div>
              <strong style={{ fontSize: 13.5, color: "var(--warning)" }}>
                {pathChangeOffer.title}
              </strong>
              <p style={{ marginTop: 4, fontSize: 12.5, color: "var(--text-soft)" }}>
                {pathChangeOffer.summary}
              </p>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              <button
                type="button"
                className={`primary-button ${styles.compactButton}`}
                data-testid="btn-strm-mapping-sync-confirm"
                disabled={syncingPathOffer}
                onClick={() => void handleConfirmPathChangeSync()}
              >
                {syncingPathOffer ? (
                  <Loader2 size={14} className={styles.spin} />
                ) : (
                  <CheckCircle2 size={14} />
                )}
                {syncingPathOffer
                  ? "正在同步…"
                  : pathChangeOffer.kind === "mapping_local_change"
                    ? "一键复制同步到新目录"
                    : pathChangeOffer.kind === "openlist_url_change"
                      ? "原地刷新 .strm 链接"
                      : "立即通知 Emby 刷新"}
              </button>
              <button
                type="button"
                className="secondary-button"
                disabled={syncingPathOffer}
                onClick={() => setPathChangeOffer(null)}
              >
                暂不同步
              </button>
            </div>
          </div>
        )}

        {alignOpen && (
          <div className={styles.editorBox} data-testid="strm-auto-align-panel">
            <div className={styles.sectionHeader}>
              <div>
                <h3>一键智能对齐网盘目录</h3>
                <p>
                  无论你在 OpenList 里挂了整块网盘（如 <code>/光鸭</code>）还是单独子目录，巡影都能自动对齐电影、剧集、动漫目录，并实测生成真实 .strm 播放网址预览，彻底杜绝 404。
                </p>
              </div>
              <button
                type="button"
                className="ghost-button"
                aria-label="关闭智能对齐面板"
                onClick={() => setAlignOpen(false)}
              >
                <X size={14} />
              </button>
            </div>

            <div className={styles.formGrid}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>第 1 步：选择巡影已绑定网盘</span>
                <select
                  className={styles.select}
                  data-testid="select-strm-align-storage"
                  value={alignStorageId}
                  onChange={(event) => {
                    setAlignStorageId(event.target.value);
                    setAlignResult(null);
                    setAlignError(null);
                  }}
                >
                  {storages.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}（{STORAGE_PROVIDER_LABELS[item.provider]}
                      {item.status === "frozen" ? " · 已冻结" : ""}）
                    </option>
                  ))}
                </select>
                <span className={styles.fieldHint}>
                  巡影会自动读取该网盘的默认电影、剧集、动漫库以及你在库管理中配置的目录。
                </span>
              </label>

              <div className={styles.field}>
                <span className={styles.fieldLabel}>第 2 步：选择该网盘在 OpenList 的挂载目录</span>
                <div className={styles.inputRow}>
                  <input
                    type="text"
                    className={`${styles.input} ${styles.inputMono}`}
                    data-testid="input-strm-align-root"
                    value={alignMountRoot}
                    onChange={(event) => {
                      setAlignMountRoot(event.target.value);
                      setAlignResult(null);
                    }}
                    placeholder="例如 /光鸭 或 /夸克"
                  />
                  <button
                    type="button"
                    className="secondary-button"
                    data-testid="btn-strm-align-browse"
                    onClick={() => openDirectoryBrowser("align")}
                  >
                    <FolderOpen size={14} />
                    浏览 OpenList
                  </button>
                </div>
                <span className={styles.fieldHint}>
                  直接点「浏览 OpenList」选中这块盘对应的挂载文件夹即可（支持整盘挂载或子目录挂载）。
                </span>
              </div>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>Emby 根路径前缀（可选）</span>
                <input
                  type="text"
                  className={`${styles.input} ${styles.inputMono}`}
                  value={alignEmbyBasePrefix}
                  onChange={(event) => setAlignEmbyBasePrefix(event.target.value)}
                  placeholder="例如 /media/strm（将自动拼接各子目录）"
                />
                <span className={styles.fieldHint}>
                  填写后会自动为每条映射补全对应 Emby 路径前缀，方便新片入库精准刷新。
                </span>
              </label>

              <div className={styles.field}>
                <span className={styles.fieldLabel}>附加选项</span>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 12, paddingTop: 4 }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
                    <input
                      type="checkbox"
                      checked={alignCopySubtitles}
                      onChange={(event) => setAlignCopySubtitles(event.target.checked)}
                    />
                    自动同步外挂字幕
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
                    <input
                      type="checkbox"
                      checked={alignUploadToCloud}
                      onChange={(event) => setAlignUploadToCloud(event.target.checked)}
                    />
                    刮削元数据回传云端
                  </label>
                </div>
              </div>
            </div>

            <div className={styles.headerActions}>
              <button
                type="button"
                className={`primary-button ${styles.compactButton}`}
                data-testid="btn-strm-align-probe"
                onClick={() => void handleRunAutoAlign(false)}
                disabled={alignProbing || alignApplying || !alignStorageId}
              >
                {alignProbing ? <Loader2 size={14} className={styles.spin} /> : <Sparkles size={14} />}
                {alignProbing ? "正在探测对齐…" : "第 3 步：自动探测对齐"}
              </button>

              {alignResult && alignResult.candidates.some((c) => Boolean(c.openlistPath)) && (
                <button
                  type="button"
                  className={`primary-button ${styles.compactButton}`}
                  data-testid="btn-strm-align-apply"
                  onClick={() => void handleRunAutoAlign(true)}
                  disabled={alignApplying || alignProbing}
                >
                  {alignApplying ? <Loader2 size={14} className={styles.spin} /> : <Save size={14} />}
                  {alignApplying ? "正在批量应用…" : "一键应用全部映射"}
                </button>
              )}
            </div>

            {alignError && (
              <div className={styles.noticeError} role="alert">
                <AlertTriangle size={16} />
                <span>{alignError}</span>
              </div>
            )}

            {alignResult && (
              <div className={styles.cardList} data-testid="strm-align-candidates">
                {alignResult.candidates.length === 0 ? (
                  <div className={styles.noticeWarn}>
                    <AlertTriangle size={15} />
                    <span>
                      当前网盘在巡影里还没有初始化任何媒体目录，请先在「设置 → 网盘」或「库管理」完成目录初始化后再试。
                    </span>
                  </div>
                ) : (
                  alignResult.candidates.map((cand) => (
                    <article
                      key={`${cand.remoteRootId}-${cand.remoteRootPath}`}
                      className={styles.mappingCard}
                      data-testid={`strm-align-item-${cand.remoteRootId}`}
                    >
                      <div className={styles.mappingTop}>
                        <div className={styles.mappingTags}>
                          <span
                            className={`${styles.tag} ${
                              cand.openlistPath ? styles.tagAccent : styles.tagWarn
                            }`}
                          >
                            {MATCH_STRATEGY_LABELS[cand.matchStrategy]}
                          </span>
                          <span className={styles.tag}>{MEDIA_KIND_LABELS[cand.mediaKind]}</span>
                          {cand.verifiedReachable && (
                            <span
                              className={`${styles.tag} ${styles.tagAccent}`}
                              data-testid="strm-align-reachable-badge"
                            >
                              <CheckCircle2 size={12} />
                              实测路径可达
                            </span>
                          )}
                          {cand.existingMappingId && (
                            <span className={`${styles.tag} ${styles.tagInfo}`}>将更新已有映射</span>
                          )}
                          {cand.appliedAction === "created" && (
                            <span className={`${styles.tag} ${styles.tagAccent}`}>已自动创建</span>
                          )}
                          {cand.appliedAction === "updated" && (
                            <span className={`${styles.tag} ${styles.tagInfo}`}>已自动更新</span>
                          )}
                        </div>
                      </div>

                      <div className={styles.mappingFlow}>
                        <span>
                          巡影目录：<code className={styles.pathCode}>{cand.remoteRootPath}</code>
                        </span>
                        <ArrowRight size={14} className={styles.iconIdle} aria-hidden />
                        <span>
                          OpenList：
                          <code className={styles.pathCode}>
                            {cand.openlistPath ?? "未找到对应目录"}
                          </code>
                        </span>
                        {cand.openlistPath && (
                          <>
                            <ArrowRight size={14} className={styles.iconIdle} aria-hidden />
                            <span>
                              本地目录：
                              <code className={styles.pathCode}>
                                {joinLocalPreview(strmRoot, cand.localSubpath)}
                              </code>
                            </span>
                          </>
                        )}
                      </div>

                      {cand.sampleStrmUrl && (
                        <div className={styles.mappingMeta}>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <Link2 size={13} aria-hidden />
                            <strong>真实 .strm 播放网址预览：</strong>
                            <code className={styles.pathCode} data-testid="strm-align-sample-url">
                              {cand.sampleStrmUrl}
                            </code>
                          </span>
                        </div>
                      )}

                      <div className={styles.fieldHint}>{cand.note}</div>
                    </article>
                  ))
                )}
              </div>
            )}
          </div>
        )}

        {mappingNotice && (
          <div className={styles.noticeOk} role="status">
            <CheckCircle2 size={16} />
            <span>{mappingNotice}</span>
          </div>
        )}

        {mappingError && (
          <div className={styles.noticeError} role="alert">
            <AlertTriangle size={16} />
            <span>{mappingError}</span>
          </div>
        )}

        {editorOpen && (
          <div className={styles.editorBox} data-testid="strm-mapping-editor">
            <div className={styles.sectionHeader}>
              <div>
                <h3>{draft.id ? "编辑目录映射" : "新增网盘目录映射"}</h3>
                <p>指定 OpenList 中的网盘目录与本地 STRM 子目录的对应关系，可点「浏览目录」可视化点选。</p>
              </div>
              <button
                type="button"
                className="ghost-button"
                aria-label="关闭目录映射编辑区"
                onClick={() => {
                  setEditorOpen(false);
                  setMappingError(null);
                }}
              >
                <X size={14} />
              </button>
            </div>

            <div className={styles.formGrid}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>关联巡影已连接网盘</span>
                <select
                  className={styles.select}
                  value={draft.connectedStorageId}
                  onChange={(event) => {
                    const nextId = event.target.value;
                    const picked = storageMap.get(nextId);
                    setDraft((prev) => ({
                      ...prev,
                      connectedStorageId: nextId,
                      storageLabel: nextId ? picked?.label ?? prev.storageLabel : "",
                    }));
                  }}
                >
                  <option value="">不绑定特定网盘（仅通过 OpenList 操作）</option>
                  {storages.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}（{STORAGE_PROVIDER_LABELS[item.provider]}
                      {item.status === "frozen" ? " · 已冻结" : ""}）
                    </option>
                  ))}
                </select>
                <span className={styles.fieldHint}>
                  绑定后，跨盘撞车和反向删片会优先走巡影原生网盘接口安全移入回收站。
                </span>
              </label>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>目录内容类型</span>
                <select
                  className={styles.select}
                  value={draft.mediaKind}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, mediaKind: event.target.value as StrmMediaKind }))
                  }
                >
                  <option value="mixed">{MEDIA_KIND_LABELS.mixed}</option>
                  <option value="movie">{MEDIA_KIND_LABELS.movie}</option>
                  <option value="tv">{MEDIA_KIND_LABELS.tv}</option>
                </select>
                <span className={styles.fieldHint}>
                  纯电影或纯剧集目录选明确分类可进一步减少误匹配。
                </span>
              </label>

              <div className={styles.field}>
                <span className={styles.fieldLabel}>OpenList 挂载目录路径</span>
                <div className={styles.inputRow}>
                  <input
                    type="text"
                    className={`${styles.input} ${styles.inputMono}`}
                    value={draft.openlistPath}
                    onChange={(event) =>
                      setDraft((prev) => ({ ...prev, openlistPath: event.target.value }))
                    }
                    placeholder="例如 /115网盘/媒体库/电影"
                  />
                  <button
                    type="button"
                    className="secondary-button"
                    data-testid="btn-strm-browse-openlist"
                    onClick={() => openDirectoryBrowser("mapping")}
                  >
                    <FolderOpen size={14} />
                    浏览目录
                  </button>
                </div>
                <span className={styles.fieldHint}>
                  填写 OpenList 中看到的完整路径，或直接点「浏览目录」逐级进入挑选。
                </span>
              </div>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>本地 STRM 子目录</span>
                <input
                  type="text"
                  className={`${styles.input} ${styles.inputMono}`}
                  value={draft.localSubpath}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, localSubpath: event.target.value }))
                  }
                  placeholder="例如 电影 或 剧集"
                />
                <span className={styles.fieldHint}>
                  实际落盘位置：<code className={styles.pathCode}>{joinLocalPreview(strmRoot, draft.localSubpath)}</code>
                </span>
              </label>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>Emby 媒体库对应路径前缀（可选）</span>
                <input
                  type="text"
                  className={`${styles.input} ${styles.inputMono}`}
                  value={draft.embyPathPrefix}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, embyPathPrefix: event.target.value }))
                  }
                  placeholder="例如 /media/strm/电影"
                />
                <span className={styles.fieldHint}>
                  填 Emby 容器内看到的路径前缀后，新片入库可精准只刷新这一条，Emby 删片 Webhook 也能准确反查。
                </span>
              </label>

              <label className={styles.field}>
                <span className={styles.fieldLabel}>网盘原始目录备注（可选）</span>
                <input
                  type="text"
                  className={`${styles.input} ${styles.inputMono}`}
                  value={draft.remoteRootPath}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, remoteRootPath: event.target.value }))
                  }
                  placeholder="例如 /媒体库/电影"
                />
                <span className={styles.fieldHint}>
                  方便核对云端位置；留空不影响 OpenList 扫描生成。
                </span>
              </label>
            </div>

            <div className={styles.formGridThree}>
              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={draft.copySubtitles}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, copySubtitles: event.target.checked }))
                  }
                />
                <div className={styles.checkboxCopy}>
                  <strong>自动同步外挂字幕</strong>
                  <span>发现同目录 .srt/.ass 等字幕时自动拉到本地（单文件上限 30MB）。</span>
                </div>
              </label>

              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={draft.uploadScrapedToCloud}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, uploadScrapedToCloud: event.target.checked }))
                  }
                />
                <div className={styles.checkboxCopy}>
                  <strong>NFO 与海报低速回传云端</strong>
                  <span>后台限速把刮削好的元数据备份回网盘，不阻塞本地播放与刷新。</span>
                </div>
              </label>

              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(event) =>
                    setDraft((prev) => ({ ...prev, enabled: event.target.checked }))
                  }
                />
                <div className={styles.checkboxCopy}>
                  <strong>立即启用此映射</strong>
                  <span>停用后保留配置但暂不参与同步与校对。</span>
                </div>
              </label>
            </div>

            <div className={styles.headerActions}>
              <button
                type="button"
                className={`primary-button ${styles.compactButton}`}
                data-testid="btn-strm-save-mapping"
                onClick={() => void handleSaveMapping()}
                disabled={savingMapping}
              >
                {savingMapping ? <Loader2 size={14} className={styles.spin} /> : <Save size={14} />}
                {savingMapping ? "保存中…" : draft.id ? "保存映射改动" : "确认新增映射"}
              </button>
              <button
                type="button"
                className="secondary-button"
                onClick={() => {
                  setEditorOpen(false);
                  setMappingError(null);
                }}
                disabled={savingMapping}
              >
                取消
              </button>
            </div>
          </div>
        )}

        {mappings.length === 0 ? (
          <div className={styles.emptyState}>
            <HardDrive size={26} />
            <strong>还没有配置任何网盘目录映射</strong>
            <span>
              先在上方填好 OpenList 连接并测试通过，再点击「新增目录映射」选择你的电影和剧集目录，就可以一键生成整个片库的 STRM 和海报墙。
            </span>
          </div>
        ) : (
          <div className={styles.cardList}>
            {mappings.map((mapping) => {
              const linkedStorage = storageMap.get(mapping.connectedStorageId);
              const providerText = linkedStorage
                ? STORAGE_PROVIDER_LABELS[linkedStorage.provider]
                : null;
              const isMutating = mutatingId === mapping.id;
              return (
                <article
                  key={mapping.id}
                  className={`${styles.mappingCard} ${!mapping.enabled ? styles.mappingCardDisabled : ""}`}
                >
                  <div className={styles.mappingTop}>
                    <div className={styles.mappingTags}>
                      <span className={`${styles.tag} ${mapping.enabled ? styles.tagAccent : ""}`}>
                        {mapping.enabled ? "已启用" : "已停用"}
                      </span>
                      <span className={`${styles.tag} ${styles.tagInfo}`}>
                        <HardDrive size={12} />
                        {linkedStorage?.label || mapping.storageLabel || "OpenList 目录"}
                        {providerText ? ` · ${providerText}` : ""}
                      </span>
                      <span className={styles.tag}>{MEDIA_KIND_LABELS[mapping.mediaKind]}</span>
                      {mapping.copySubtitles && <span className={styles.tag}>自动拷外挂字幕</span>}
                      {mapping.uploadScrapedToCloud && (
                        <span className={`${styles.tag} ${styles.tagWarn}`}>回传元数据到云端</span>
                      )}
                    </div>

                    <div className={styles.headerActions}>
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => onRunMapping(mapping.id)}
                        disabled={busy || !mapping.enabled}
                        title={mapping.enabled ? "立即同步并补缺刮削这个目录" : "请先启用此映射"}
                      >
                        <Play size={12} />
                        立刻同步
                      </button>
                      <button
                        type="button"
                        className="ghost-button"
                        onClick={() => void handleToggleMapping(mapping)}
                        disabled={isMutating}
                      >
                        {mapping.enabled ? "停用" : "启用"}
                      </button>
                      <button
                        type="button"
                        className="ghost-button"
                        onClick={() => openEditEditor(mapping)}
                        disabled={isMutating}
                        aria-label="编辑映射"
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        type="button"
                        className="ghost-button danger"
                        onClick={() => setPendingDeleteId(mapping.id)}
                        disabled={isMutating}
                        aria-label="删除映射"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  <div className={styles.mappingFlow}>
                    <code className={styles.pathCode}>{mapping.openlistPath}</code>
                    <ArrowRight size={14} className={styles.iconIdle} aria-hidden />
                    <code className={styles.pathCode}>
                      {joinLocalPreview(strmRoot, mapping.localSubpath)}
                    </code>
                  </div>

                  {(mapping.embyPathPrefix || mapping.remoteRootPath) && (
                    <div className={styles.mappingMeta}>
                      {mapping.embyPathPrefix && (
                        <span>
                          Emby 前缀：<code className={styles.pathCode}>{mapping.embyPathPrefix}</code>
                        </span>
                      )}
                      {mapping.remoteRootPath && (
                        <span>
                          云端备注：<code className={styles.pathCode}>{mapping.remoteRootPath}</code>
                        </span>
                      )}
                    </div>
                  )}

                  {pendingDeleteId === mapping.id && (
                    <div className={`${styles.confirmBar} ${styles.confirmBarDanger}`} role="alert">
                      <span>
                        确认删除这条目录映射吗？只移除映射配置，<strong>不会删除网盘原文件</strong>。
                      </span>
                      <div className={styles.headerActions}>
                        <button
                          type="button"
                          className="ghost-button"
                          onClick={() => setPendingDeleteId(null)}
                          disabled={isMutating}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className={styles.dangerButton}
                          onClick={() => void handleDeleteMapping(mapping)}
                          disabled={isMutating}
                        >
                          {isMutating ? <Loader2 size={13} className={styles.spin} /> : <Trash2 size={13} />}
                          确认删除
                        </button>
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* 可视化 OpenList 目录树浏览器弹窗 */}
      {browserOpen && (
        <div
          className={styles.backdrop}
          role="dialog"
          aria-modal="true"
          aria-labelledby="strm-openlist-browser-title"
          onClick={(event) => {
            if (event.target === event.currentTarget) closeDirectoryBrowser();
          }}
        >
          <div className={styles.modal}>
            <div className={styles.sectionHeader}>
              <div>
                <h3 id="strm-openlist-browser-title">浏览 OpenList 目录</h3>
                <p>点文件夹进入下一层，进入目标影视目录后点右下角「选择当前目录」。</p>
              </div>
              <div className={styles.headerActions}>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => void loadBrowsePath(browsePath, true)}
                  disabled={browseLoading}
                >
                  <RefreshCw size={13} className={browseLoading ? styles.spin : ""} />
                  刷新
                </button>
                <button
                  type="button"
                  className="ghost-button"
                  onClick={closeDirectoryBrowser}
                  aria-label="关闭目录浏览器"
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <nav className={styles.breadcrumb} aria-label="OpenList 当前目录路径">
              <button type="button" onClick={() => void loadBrowsePath("/", false)}>
                根目录 /
              </button>
              {breadcrumbSegments.map((seg) => (
                <span key={seg.path} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <ChevronRight size={13} />
                  <button type="button" onClick={() => void loadBrowsePath(seg.path, false)}>
                    {seg.name}
                  </button>
                </span>
              ))}
            </nav>

            {browseError && (
              <div className={styles.noticeError} role="alert">
                <AlertTriangle size={16} />
                <span>{browseError}</span>
              </div>
            )}

            <div className={styles.browseList}>
              {browsePath !== "/" && (
                <div className={styles.browseRow}>
                  <button
                    type="button"
                    className={styles.browseDirButton}
                    onClick={() => void loadBrowsePath(parentBrowsePath, false)}
                    disabled={browseLoading}
                  >
                    <Folder size={15} className={styles.iconDone} />
                    <span>..（返回上一级）</span>
                  </button>
                </div>
              )}

              {browseLoading ? (
                <div className={styles.loadingBox}>
                  <Loader2 size={16} className={styles.spin} />
                  <span>正在读取 OpenList 目录内容…</span>
                </div>
              ) : browseItems.length === 0 ? (
                <div className={styles.emptyState}>
                  <span>当前目录为空，或尚未挂载网盘存储。</span>
                </div>
              ) : (
                browseItems.map((item) => (
                  <div key={item.path} className={styles.browseRow}>
                    {item.isDir ? (
                      <>
                        <button
                          type="button"
                          className={styles.browseDirButton}
                          onClick={() => void loadBrowsePath(item.path, false)}
                        >
                          <Folder size={15} className={styles.iconDone} />
                          <span>{item.name}</span>
                        </button>
                        <button
                          type="button"
                          className="secondary-button"
                          onClick={() => applyBrowserSelection(item.path, item.name)}
                        >
                          选中此目录
                        </button>
                      </>
                    ) : (
                      <>
                        <div className={styles.browseFileRow}>
                          <File size={14} />
                          <span title={item.name}>{item.name}</span>
                        </div>
                        <span className={styles.fieldHint}>{formatStrmBytes(item.size)}</span>
                      </>
                    )}
                  </div>
                ))
              )}
            </div>

            <div className={styles.modalFooter}>
              <span className={styles.fieldHint}>
                当前位置：<code className={styles.pathCode}>{browsePath}</code>
              </span>
              <div className={styles.headerActions}>
                <button type="button" className="secondary-button" onClick={closeDirectoryBrowser}>
                  取消
                </button>
                <button
                  type="button"
                  className={`primary-button ${styles.compactButton}`}
                  onClick={() => {
                    const lastName = breadcrumbSegments[breadcrumbSegments.length - 1]?.name ?? "";
                    applyBrowserSelection(browsePath, lastName);
                  }}
                >
                  选择当前目录
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
