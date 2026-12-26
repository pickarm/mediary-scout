import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { apiFetch, formatBytes, formatTime, stopGlobalSSE } from "../api";
import { navigate } from "../router";
import type {
  BoundDriveInfo,
  ConfigFieldSchema,
  DriveBrandMeta,
  PluginMeta,
  QRPollResponse,
  QRSessionResponse,
  SettingsValuesResponse,
  StrmRootResponse,
  UpdateStatus,
} from "../types";
import { Icon } from "../components/Icons";

interface AutoFormProps {
  drives: DriveBrandMeta[];
  plugins: PluginMeta[];
  onRefreshRegistry: () => void;
}

const DEFAULT_SIX_DRIVES: DriveBrandMeta[] = [
  {
    provider: "pan115",
    label: "115 网盘",
    authKind: "cookie",
    provisionRootId: "0",
    writeScope: "parents",
    supportsMagnet: true,
    supportsQrConfirm: true,
    assumeChineseSubsFromTitle: false,
    resourceProviderKinds: ["share", "magnet"],
    requiredCredentialKeys: ["cookie"],
  },
  {
    provider: "quark",
    label: "夸克网盘",
    authKind: "cookie",
    provisionRootId: "0",
    writeScope: "parents",
    supportsMagnet: false,
    supportsQrConfirm: true,
    assumeChineseSubsFromTitle: false,
    resourceProviderKinds: ["share"],
    requiredCredentialKeys: ["cookie"],
  },
  {
    provider: "uc",
    label: "UC 网盘",
    authKind: "cookie",
    provisionRootId: "0",
    writeScope: "parents",
    supportsMagnet: false,
    supportsQrConfirm: true,
    assumeChineseSubsFromTitle: false,
    resourceProviderKinds: ["share"],
    requiredCredentialKeys: ["cookie"],
  },
  {
    provider: "guangya",
    label: "光鸭云盘",
    authKind: "token",
    provisionRootId: "0",
    writeScope: "listed",
    supportsMagnet: true,
    supportsQrConfirm: false,
    assumeChineseSubsFromTitle: false,
    resourceProviderKinds: ["share", "magnet"],
    requiredCredentialKeys: ["token"],
  },
  {
    provider: "tianyi",
    label: "天翼云盘",
    authKind: "token",
    provisionRootId: "-11",
    writeScope: "listed",
    supportsMagnet: false,
    supportsQrConfirm: true,
    assumeChineseSubsFromTitle: false,
    resourceProviderKinds: ["share"],
    requiredCredentialKeys: ["token"],
  },
  {
    provider: "pan123",
    label: "123 网盘",
    authKind: "token",
    provisionRootId: "0",
    writeScope: "listed",
    supportsMagnet: true,
    supportsQrConfirm: true,
    assumeChineseSubsFromTitle: false,
    resourceProviderKinds: ["share", "magnet"],
    requiredCredentialKeys: ["accessToken"],
  },
];

const KIND_LABELS: Record<string, string> = {
  source: "资源搜索源",
  community: "社区索引源",
  scraper: "元信息刮削",
  checkin: "自动签到",
  notify: "消息通知",
  bot: "消息机器人",
  media_server: "媒体服务器",
  solver: "验证解算器",
};

function isRedactedMask(val: unknown): boolean {
  if (typeof val !== "string") return false;
  const s = val.trim();
  return s === "********" || s.startsWith("••••") || s === "[REDACTED]" || s === "***";
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function normalizeBoundDrives(raw: SettingsValuesResponse["drives"]): Record<string, BoundDriveInfo> {
  const map: Record<string, BoundDriveInfo> = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const provider = String(item.provider || "").trim().toLowerCase();
      if (provider) map[provider] = item;
    }
  } else if (raw && typeof raw === "object") {
    for (const [k, item] of Object.entries(raw)) {
      if (!item || typeof item !== "object") continue;
      const provider = String(item.provider || k).trim().toLowerCase();
      if (provider) map[provider] = { ...item, provider };
    }
  }
  return map;
}

function isDriveBound(info?: BoundDriveInfo): boolean {
  if (!info) return false;
  if (info.bound === false || info.configured === false || info.status === "unbound") return false;
  return Boolean(
    info.bound === true ||
      info.configured === true ||
      info.hasCredential === true ||
      info.uid ||
      info.providerUid ||
      info.status === "active" ||
      info.status === "bound" ||
      info.status === "ok" ||
      info.status === "expired" ||
      info.status === "error",
  );
}

const TESTABLE_PLUGINS = new Set(["media_server", "pansou", "prowlarr", "llm", "tmdb"]);

function driveStatusMeta(info?: BoundDriveInfo): { text: string; cls: string } {
  if (!info || !isDriveBound(info)) {
    return { text: "未绑定", cls: "" };
  }
  if (info.status === "expired") {
    return { text: "凭证已失效", cls: "tag-warn" };
  }
  if (info.status === "error" || info.status === "frozen") {
    return { text: "状态异常", cls: "tag-err" };
  }
  const suffix = info.label && info.label !== info.provider ? ` · ${info.label}` : info.uid ? ` · ${info.uid}` : "";
  return { text: `已绑定${suffix}`, cls: "tag-ok" };
}

function updateStatusTag(status?: string, hasUpdate?: boolean): { text: string; cls: string } {
  if (status === "available" || hasUpdate) return { text: "发现新版本", cls: "tag-warn" };
  if (status === "latest") return { text: "已是最新版本", cls: "tag-ok" };
  if (status === "disabled") return { text: "未启用检测", cls: "" };
  if (status === "unreachable" || status === "offline") return { text: "远端暂不可达", cls: "tag-err" };
  return { text: "状态待确认", cls: "tag-cyan" };
}

type SettingsTab = "drives" | "sources" | "prefs" | "patrol" | "bots" | "update" | "account";

const ROOT_SOURCE_LABELS: Record<"setting" | "env" | "default", string> = {
  setting: "自定义目录",
  env: "环境变量",
  default: "内置默认",
};

export function AutoForm({ drives, plugins, onRefreshRegistry }: AutoFormProps) {
  const [section, setSection] = useState<SettingsTab>(() => {
    if (typeof window !== "undefined" && window.location.hash === "#strm-root") {
      return "sources";
    }
    return "drives";
  });
  const [serverValues, setServerValues] = useState<Record<string, unknown>>({});
  const [boundDrives, setBoundDrives] = useState<Record<string, BoundDriveInfo>>({});
  const [edits, setEdits] = useState<Record<string, Record<string, unknown>>>({});
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "warn" | "err"; text: string } | null>(null);
  const [qrDrive, setQrDrive] = useState<DriveBrandMeta | null>(null);

  // 本地 STRM 根目录状态（原版 #strm-root 卡片）
  const [strmRootInfo, setStrmRootInfo] = useState<StrmRootResponse | null>(null);
  const [strmRootInput, setStrmRootInput] = useState("");
  const [strmRootBusy, setStrmRootBusy] = useState(false);

  // 获取偏好
  const [prefAutoAcquire, setPrefAutoAcquire] = useState(false);
  const [prefQuality, setPrefQuality] = useState("4k_preferred");
  const [prefChineseSub, setPrefChineseSub] = useState(true);

  // 更新检测状态
  const [updateInfo, setUpdateInfo] = useState<UpdateStatus | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  // 账号改密状态
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  const activeDrives = drives.length > 0 ? drives : DEFAULT_SIX_DRIVES;

  const loadSettingsValues = useCallback(async () => {
    const res = await apiFetch<SettingsValuesResponse>("/api/settings/values");
    if (res.ok && res.data) {
      const vals = asObj(res.data.values) || {};
      setServerValues(vals);
      setBoundDrives(normalizeBoundDrives(res.data.drives));
      setPrefAutoAcquire(Boolean(vals.autoAcquire ?? false));
      if (typeof vals.preferredQuality === "string" && vals.preferredQuality) {
        setPrefQuality(vals.preferredQuality);
      }
      if (typeof vals.preferChineseSubs === "boolean") {
        setPrefChineseSub(vals.preferChineseSubs);
      }
    }
  }, []);

  const loadStrmRoot = useCallback(async () => {
    const res = await apiFetch<StrmRootResponse>("/api/settings/strm-root");
    if (res.ok && res.data) {
      setStrmRootInfo(res.data);
      setStrmRootInput(res.data.configuredRoot || res.data.strmRootDir || "");
    }
  }, []);

  useEffect(() => {
    void loadSettingsValues();
    void loadStrmRoot();
  }, [loadSettingsValues, loadStrmRoot]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.location.hash === "#strm-root") {
      setSection("sources");
      window.setTimeout(() => {
        document.getElementById("strm-root")?.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 120);
    }
  }, []);

  const saveStrmRoot = async (nextDir: string) => {
    setStrmRootBusy(true);
    setFeedback(null);
    const res = await apiFetch<StrmRootResponse>("/api/settings/strm-root", {
      method: "PUT",
      json: { strmRootDir: nextDir.trim() },
    });
    setStrmRootBusy(false);
    if (!res.ok || !res.data) {
      setFeedback({ kind: "err", text: res.error || "保存本地 STRM 根目录失败" });
      return;
    }
    setStrmRootInfo(res.data);
    setStrmRootInput(res.data.configuredRoot || res.data.strmRootDir || "");
    setFeedback({
      kind: "ok",
      text: nextDir.trim()
        ? `本地 STRM 根目录已保存为 ${res.data.strmRootDir}，全链路已立即生效`
        : `已恢复默认 STRM 根目录（${res.data.strmRootDir}）`,
    });
  };

  const savePreferences = async () => {
    setSavingKey("prefs");
    setFeedback(null);
    const res = await apiFetch<{ ok?: boolean }>("/api/settings/values", {
      method: "POST",
      json: {
        autoAcquire: prefAutoAcquire,
        preferredQuality: prefQuality,
        preferChineseSubs: prefChineseSub,
      },
    });
    setSavingKey(null);
    if (res.ok) {
      setFeedback({ kind: "ok", text: "获取偏好已保存" });
      await loadSettingsValues();
    } else {
      setFeedback({ kind: "err", text: res.error || "保存获取偏好失败" });
    }
  };

  const checkUpdate = useCallback(async (force = false) => {
    setCheckingUpdate(true);
    const url = force ? "/api/update/status?force=1" : "/api/update/status";
    const res = await apiFetch<UpdateStatus>(url);
    setCheckingUpdate(false);
    if (res.ok && res.data) {
      setUpdateInfo(res.data);
    } else {
      setUpdateInfo({
        status: "unreachable",
        message: res.error || "暂时无法获取更新状态",
      });
    }
  }, []);

  useEffect(() => {
    if (section === "update" && !updateInfo) {
      void checkUpdate(false);
    }
  }, [section, updateInfo, checkUpdate]);

  const setFieldValue = (scope: string, key: string, val: unknown) => {
    setEdits((prev) => ({
      ...prev,
      [scope]: { ...(prev[scope] || {}), [key]: val },
    }));
  };

  const lookupSavedRaw = (scope: string, itemId: string, key: string): { found: boolean; value: unknown } => {
    const byScope = asObj(serverValues[scope]);
    if (byScope && key in byScope) return { found: true, value: byScope[key] };
    const byId = asObj(serverValues[itemId]);
    if (byId && key in byId) return { found: true, value: byId[key] };
    if (key in serverValues) return { found: true, value: serverValues[key] };
    return { found: false, value: undefined };
  };

  const getFieldState = (
    scope: string,
    itemId: string,
    field: ConfigFieldSchema,
  ): { value: unknown; configuredSecret: boolean } => {
    const isSecret = Boolean(field.secret || field.type === "secret");
    const bucket = edits[scope];
    const saved = lookupSavedRaw(scope, itemId, field.key);
    const savedHasSecret =
      isSecret && saved.found && (isRedactedMask(saved.value) || (typeof saved.value === "string" && saved.value.trim().length > 0));

    if (bucket && field.key in bucket) {
      return { value: bucket[field.key], configuredSecret: savedHasSecret };
    }
    if (saved.found) {
      if (isSecret) {
        // 脱敏字段不把掩码塞进输入框，防止误覆盖
        return { value: "", configuredSecret: savedHasSecret };
      }
      return { value: saved.value, configuredSecret: false };
    }
    return {
      value: field.default ?? (field.type === "bool" ? false : ""),
      configuredSecret: false,
    };
  };

  const saveConfig = async (
    scope: string,
    itemId: string,
    endpoint: string,
    label: string,
    fields: ConfigFieldSchema[],
  ) => {
    setSavingKey(scope);
    setFeedback(null);

    const payload: Record<string, unknown> = {};
    const edited = edits[scope] || {};
    for (const f of fields) {
      const isSecret = Boolean(f.secret || f.type === "secret");
      if (f.key in edited) {
        let val = edited[f.key];
        if (isSecret && (val === "" || isRedactedMask(val))) continue;
        if (f.type === "json" && typeof val === "string") {
          const trimmed = val.trim();
          if (trimmed) {
            try {
              val = JSON.parse(trimmed);
            } catch {
              // 保留原始文本交由后端校验
            }
          }
        }
        payload[f.key] = val;
      } else if (!isSecret) {
        const saved = lookupSavedRaw(scope, itemId, f.key);
        if (saved.found) {
          payload[f.key] = saved.value;
        } else if (f.default !== undefined) {
          payload[f.key] = f.default;
        }
      }
    }

    const res = await apiFetch<{ ok?: boolean; message?: string }>(endpoint, {
      method: "POST",
      json: payload,
    });
    setSavingKey(null);
    if (res.ok) {
      setEdits((prev) => {
        const next = { ...prev };
        delete next[scope];
        return next;
      });
      setFeedback({ kind: "ok", text: res.data?.message || `已保存「${label}」配置` });
      await loadSettingsValues();
      onRefreshRegistry();
    } else {
      setFeedback({ kind: "err", text: res.error || `保存「${label}」失败` });
    }
  };

  const probeDrive = async (drv: DriveBrandMeta) => {
    const key = `probe:${drv.provider}`;
    setTestingKey(key);
    setFeedback(null);
    const res = await apiFetch<{ ok?: boolean; message?: string; spaceTotal?: number; spaceUsed?: number }>(
      `/api/drives/${encodeURIComponent(drv.provider)}/probe`,
      { method: "POST" },
    );
    setTestingKey(null);
    if (res.ok && res.data) {
      setFeedback({
        kind: res.data.ok ? "ok" : "warn",
        text: `${drv.label}：${res.data.message || (res.data.ok ? "连通正常" : "探测未通过")}`,
      });
      await loadSettingsValues();
    } else {
      setFeedback({ kind: "err", text: `${drv.label} 探测失败：${res.error || "请求异常"}` });
    }
  };

  const testPlugin = async (p: PluginMeta) => {
    const key = `test:${p.id}`;
    setTestingKey(key);
    setFeedback(null);
    const res = await apiFetch<{ ok?: boolean; message?: string; latencyMs?: number }>(
      `/api/plugins/${encodeURIComponent(p.id)}/test`,
      { method: "POST" },
    );
    setTestingKey(null);
    if (res.ok && res.data) {
      const lat = typeof res.data.latencyMs === "number" ? `（${res.data.latencyMs} ms）` : "";
      setFeedback({
        kind: res.data.ok ? "ok" : "warn",
        text: `${p.label}：${res.data.message || (res.data.ok ? "连通正常" : "未通过")}${lat}`,
      });
    } else {
      setFeedback({ kind: "err", text: `${p.label} 测试失败：${res.error || "请求异常"}` });
    }
  };

  const handlePasswordChange = async (e: Event) => {
    e.preventDefault();
    setFeedback(null);
    if (newPassword.length < 8) {
      setFeedback({ kind: "err", text: "新密码长度至少需要 8 位" });
      return;
    }
    if (newPassword !== confirmPassword) {
      setFeedback({ kind: "err", text: "两次输入的新密码不一致" });
      return;
    }
    setSavingKey("account");
    const res = await apiFetch("/api/auth/password", {
      method: "POST",
      json: { currentPassword, newPassword },
    });
    setSavingKey(null);
    if (!res.ok) {
      setFeedback({ kind: "err", text: res.error || "修改密码失败" });
      return;
    }
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setFeedback({ kind: "ok", text: "密码已更新，请牢记新密码" });
  };

  const handleLogout = async () => {
    await apiFetch("/api/auth/logout", { method: "POST", skipAuthRedirect: true });
    stopGlobalSSE();
    navigate("/login", true);
  };

  const updateStatusCode = updateInfo?.status || updateInfo?.state;
  const hasUpdate = updateStatusCode === "available" || Boolean(updateInfo?.hasUpdate);
  const remoteVersion = updateInfo?.remoteVersion || updateInfo?.latestVersion || updateInfo?.remote?.version || "—";
  const remoteDigest = updateInfo?.remoteDigest || updateInfo?.manifestDigest || updateInfo?.remote?.manifestDigest;
  const updateCheckedAt = updateInfo?.checkedAt || updateInfo?.remote?.checkedAt;
  const updateTag = updateStatusTag(updateStatusCode, hasUpdate);

  const sourcePlugins = plugins.filter((p) => ["source", "community", "media_server", "solver"].includes(p.kind));
  const patrolPlugins = plugins.filter((p) => ["checkin", "scraper", "notify"].includes(p.kind) || p.id === "media_server_audit");
  const botPlugins = plugins.filter((p) => p.kind === "bot" || p.id === "messaging_bots");

  const renderPluginCards = (list: PluginMeta[]) => {
    const grouped = new Map<string, PluginMeta[]>();
    for (const p of list) {
      const k = p.kind || "other";
      const arr = grouped.get(k) || [];
      arr.push(p);
      grouped.set(k, arr);
    }
    return (
      <div class="col" style={{ gap: "16px" }}>
        {[...grouped.entries()].map(([kind, items]) => (
          <section class="col" key={kind}>
            <h2 class="h2">{KIND_LABELS[kind] || kind}</h2>
            <div class="form-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))" }}>
              {items.map((p) => {
                const scope = `plugin:${p.id}`;
                const fields = p.configSchema || [];
                const isConfigured = fields.some((f) => {
                  const saved = lookupSavedRaw(scope, p.id, f.key);
                  if (!saved.found || saved.value === null || saved.value === undefined) return false;
                  if (typeof saved.value === "string") return saved.value.trim().length > 0;
                  if (Array.isArray(saved.value)) return saved.value.length > 0;
                  if (typeof saved.value === "object") return Object.keys(saved.value as object).length > 0;
                  if (typeof saved.value === "boolean") return saved.value;
                  return true;
                });
                return (
                  <div class="card col" key={p.id}>
                    <div class="row" style={{ justifyContent: "space-between" }}>
                      <div>
                        <div class="h3">{p.label}</div>
                        {p.description && <div class="dim" style={{ fontSize: "12px" }}>{p.description}</div>}
                      </div>
                      <div class="row" style={{ gap: "6px" }}>
                        {isConfigured && <span class="tag tag-ok">已配置</span>}
                        <span class={`tag ${p.defaultOn ? "tag-cyan" : ""}`}>{p.defaultOn ? "默认启用" : "按需启用"}</span>
                      </div>
                    </div>
                    {fields.length === 0 ? (
                      <div class="muted" style={{ fontSize: "12.5px" }}>该插件暂无额外可配置字段。</div>
                    ) : (
                      fields.map((f) => {
                        const st = getFieldState(scope, p.id, f);
                        return (
                          <SchemaField
                            key={f.key}
                            field={f}
                            value={st.value}
                            configuredSecret={st.configuredSecret}
                            onChange={(v) => setFieldValue(scope, f.key, v)}
                          />
                        );
                      })
                    )}
                    <div class="row" style={{ justifyContent: "flex-end" }}>
                      {TESTABLE_PLUGINS.has(p.id) && (
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={testingKey === `test:${p.id}`}
                          onClick={() => void testPlugin(p)}
                        >
                          {testingKey === `test:${p.id}` ? "测试中..." : "测试连通"}
                        </button>
                      )}
                      <button
                        type="button"
                        class="btn btn-primary btn-sm"
                        disabled={savingKey === scope}
                        onClick={() => void saveConfig(scope, p.id, `/api/settings/plugin/${p.id}`, p.label, fields)}
                      >
                        {savingKey === scope ? "保存中..." : "保存设置"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    );
  };

  return (
    <div class="col" style={{ gap: "18px" }}>
      <div class="panel-head" style={{ marginBottom: 0 }}>
        <div class="tabs">
          <button type="button" class={`tab ${section === "drives" ? "active" : ""}`} onClick={() => setSection("drives")}>
            网盘
          </button>
          <button type="button" class={`tab ${section === "sources" ? "active" : ""}`} onClick={() => setSection("sources")}>
            资源与服务
          </button>
          <button type="button" class={`tab ${section === "prefs" ? "active" : ""}`} onClick={() => setSection("prefs")}>
            获取偏好
          </button>
          <button type="button" class={`tab ${section === "patrol" ? "active" : ""}`} onClick={() => setSection("patrol")}>
            巡检与通知
          </button>
          <button type="button" class={`tab ${section === "bots" ? "active" : ""}`} onClick={() => setSection("bots")}>
            消息机器人
          </button>
          <button type="button" class={`tab ${section === "update" ? "active" : ""}`} onClick={() => setSection("update")}>
            更新
          </button>
          <button type="button" class={`tab ${section === "account" ? "active" : ""}`} onClick={() => setSection("account")}>
            账号
          </button>
        </div>
      </div>

      {feedback && (
        <div class={`alert ${feedback.kind === "ok" ? "alert-ok" : feedback.kind === "warn" ? "alert-warn" : "alert-err"}`}>
          {feedback.text}
        </div>
      )}

      {section === "drives" && (
        <div class="form-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))" }}>
          {activeDrives.map((drv) => {
            const scope = `drive:${drv.provider}`;
            const boundInfo = boundDrives[drv.provider.toLowerCase()];
            const statusBadge = driveStatusMeta(boundInfo);
            const fields: ConfigFieldSchema[] =
              drv.configSchema && drv.configSchema.length > 0
                ? drv.configSchema
                : (drv.requiredCredentialKeys || [drv.authKind === "token" ? "token" : "cookie"]).map((k) => ({
                    key: k,
                    label: k === "cookie" ? "访问凭证 Cookie" : k === "token" || k === "accessToken" ? "访问令牌 Token" : k,
                    type: "secret",
                    group: "凭证",
                    secret: true,
                    description: "已加密脱敏保护，留空表示保持现有凭证不变",
                  }));

            return (
              <section class="card col" key={drv.provider}>
                <div class="row" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
                  <div class="row" style={{ gap: "10px", alignItems: "center" }}>
                    <img
                      class="drive-brand-icon"
                      src={`/brands/${encodeURIComponent(drv.provider)}.svg`}
                      alt={drv.label}
                    />
                    <div>
                      <div class="row" style={{ gap: "8px" }}>
                        <div class="h2">{drv.label}</div>
                        <span class={`tag ${statusBadge.cls}`}>{statusBadge.text}</span>
                      </div>
                      <div class="dim mono" style={{ fontSize: "11.5px", marginTop: "2px" }}>
                        {drv.provider} · 写范围 {drv.writeScope}
                      </div>
                    </div>
                  </div>
                  <div class="row" style={{ gap: "6px" }}>
                    {drv.supportsMagnet && <span class="tag tag-cyan">磁力离线</span>}
                    <span class="tag">{drv.authKind === "token" ? "令牌" : "Cookie"}</span>
                  </div>
                </div>

                {boundInfo && typeof boundInfo.spaceTotal === "number" && boundInfo.spaceTotal > 0 && (
                  <div class="col" style={{ gap: "4px" }}>
                    <div class="row dim" style={{ justifyContent: "space-between", fontSize: "11.5px" }}>
                      <span>空间已用 {formatBytes(boundInfo.spaceUsed || 0)}</span>
                      <span class="mono">{formatBytes(boundInfo.spaceTotal)}</span>
                    </div>
                    <div class="progress-bar">
                      <span
                        style={{
                          width: `${Math.min(100, Math.max(2, ((boundInfo.spaceUsed || 0) / boundInfo.spaceTotal) * 100))}%`,
                        }}
                      />
                    </div>
                  </div>
                )}

                <div class="col" style={{ gap: "10px" }}>
                  {fields.map((f) => {
                    const st = getFieldState(scope, drv.provider, f);
                    return (
                      <SchemaField
                        key={f.key}
                        field={f}
                        value={st.value}
                        configuredSecret={st.configuredSecret || Boolean(boundInfo?.hasCredential || isDriveBound(boundInfo))}
                        onChange={(v) => setFieldValue(scope, f.key, v)}
                      />
                    );
                  })}
                </div>

                <div class="row" style={{ justifyContent: "flex-end", marginTop: "4px" }}>
                  {isDriveBound(boundInfo) && (
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={testingKey === `probe:${drv.provider}`}
                      onClick={() => void probeDrive(drv)}
                    >
                      {testingKey === `probe:${drv.provider}` ? "探测中..." : "测试连通"}
                    </button>
                  )}
                  <button type="button" class="btn btn-sm" onClick={() => setQrDrive(drv)}>
                    扫码绑定
                  </button>
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    disabled={savingKey === scope}
                    onClick={() => void saveConfig(scope, drv.provider, `/api/settings/drive/${drv.provider}`, drv.label, fields)}
                  >
                    {savingKey === scope ? "保存中..." : "保存配置"}
                  </button>
                </div>
              </section>
            );
          })}
        </div>
      )}

      {section === "sources" && (
        <div class="col" style={{ gap: "18px" }}>
          <section class="card col" id="strm-root">
            <div class="row" style={{ justifyContent: "space-between" }}>
              <div>
                <h2 class="h2">本地 STRM 根目录</h2>
                <div class="dim" style={{ fontSize: "12px", marginTop: "2px" }}>
                  对应容器内挂载目录（例如 <span class="mono">/media</span>），所有 STRM 生成、巡检与 Emby 映射都基于此目录。
                </div>
              </div>
              {strmRootInfo && (
                <span class={`tag ${strmRootInfo.sentinelHealthy ? "tag-ok" : "tag-warn"}`}>
                  {strmRootInfo.sentinelHealthy ? "目录可访问" : "待检查挂载"}
                </span>
              )}
            </div>
            <div class="switch-row" style={{ flexWrap: "wrap" }}>
              <div style={{ fontSize: "13px" }}>
                当前生效目录：
                <code class="mono" style={{ fontWeight: 700, padding: "1px 6px", borderRadius: "4px", background: "var(--bg-sunken)" }}>
                  {strmRootInfo?.strmRootDir || "读取中..."}
                </code>
                {strmRootInfo?.strmRootSource && (
                  <span class="dim" style={{ fontSize: "12px", marginLeft: "8px" }}>
                    （来源：{ROOT_SOURCE_LABELS[strmRootInfo.strmRootSource]}）
                  </span>
                )}
                {strmRootInfo?.sentinelMessage && (
                  <div class="dim" style={{ fontSize: "12px", marginTop: "4px" }}>{strmRootInfo.sentinelMessage}</div>
                )}
              </div>
            </div>
            <div class="row" style={{ gap: "10px", alignItems: "flex-end" }}>
              <div class="field" style={{ flex: 1, minWidth: "240px" }}>
                <label class="field-label">自定义本地 STRM 根目录（容器内绝对路径）</label>
                <input
                  class="input mono"
                  placeholder="/media"
                  value={strmRootInput}
                  onInput={(e) => setStrmRootInput((e.target as HTMLInputElement).value)}
                />
              </div>
              <button
                type="button"
                class="btn"
                disabled={strmRootBusy}
                onClick={() => void saveStrmRoot("")}
              >
                恢复默认
              </button>
              <button
                type="button"
                class="btn btn-primary"
                disabled={strmRootBusy || !strmRootInput.trim()}
                onClick={() => void saveStrmRoot(strmRootInput)}
              >
                {strmRootBusy ? "保存中..." : "保存根目录"}
              </button>
            </div>
          </section>

          {sourcePlugins.length === 0 ? (
            <div class="empty">
              <div class="empty-title">当前未加载资源与服务插件</div>
            </div>
          ) : (
            renderPluginCards(sourcePlugins)
          )}
        </div>
      )}

      {section === "prefs" && (
        <section class="card col" style={{ maxWidth: "720px" }}>
          <h2 class="h2">获取与追更偏好</h2>
          <div class="switch-row">
            <div>
              <div class="field-label">默认开启自动追更（autoAcquire）</div>
              <div class="field-desc">为保护网盘空间与避免误转存，默认保持关闭；开启前建议先核对过滤规则。</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={prefAutoAcquire}
              class={`switch ${prefAutoAcquire ? "on" : ""}`}
              onClick={() => setPrefAutoAcquire((v) => !v)}
            />
          </div>
          <div class="switch-row">
            <div>
              <div class="field-label">优先中文字幕与特效字幕</div>
              <div class="field-desc">在候选资源打分时优先保留含简中 / ASS / SSA 特效字幕版本。</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={prefChineseSub}
              class={`switch ${prefChineseSub ? "on" : ""}`}
              onClick={() => setPrefChineseSub((v) => !v)}
            />
          </div>
          <div class="field">
            <label class="field-label">默认清晰度倾向</label>
            <select class="select" value={prefQuality} onChange={(e) => setPrefQuality((e.target as HTMLSelectElement).value)}>
              <option value="4k_preferred">4K 优先（HDR/DV 兼顾）</option>
              <option value="1080p_preferred">1080P 稳定优先</option>
              <option value="smallest">小体积省空间优先</option>
            </select>
          </div>
          <div class="row" style={{ justifyContent: "flex-end" }}>
            <button type="button" class="btn btn-primary" disabled={savingKey === "prefs"} onClick={() => void savePreferences()}>
              {savingKey === "prefs" ? "保存中..." : "保存偏好"}
            </button>
          </div>
        </section>
      )}

      {section === "patrol" && (
        patrolPlugins.length === 0 ? (
          <div class="empty"><div class="empty-title">暂无巡检与通知插件</div></div>
        ) : (
          renderPluginCards(patrolPlugins)
        )
      )}

      {section === "bots" && (
        botPlugins.length === 0 ? (
          <div class="empty"><div class="empty-title">暂无机器人与 AI 插件</div></div>
        ) : (
          renderPluginCards(botPlugins)
        )
      )}

      {section === "update" && (
        <section class="card col" style={{ maxWidth: "720px" }}>
          <div class="row" style={{ justifyContent: "space-between" }}>
            <div class="row">
              <h2 class="h2">镜像与版本更新检测</h2>
              {updateInfo && <span class={`tag ${updateTag.cls}`}>{updateTag.text}</span>}
            </div>
            <button type="button" class="btn btn-sm" disabled={checkingUpdate} onClick={() => void checkUpdate(true)}>
              <Icon name="refresh" size={14} /> {checkingUpdate ? "检查中..." : "立即检查"}
            </button>
          </div>
          <div class="stat-grid">
            <div class="stat-card">
              <div class="stat-label">当前版本</div>
              <div class="stat-value mono" style={{ fontSize: "16px" }}>{updateInfo?.currentVersion || "v2"}</div>
              <div class="stat-sub mono">
                {updateInfo?.currentCommit ? updateInfo.currentCommit.slice(0, 12) : "—"}
              </div>
            </div>
            <div class="stat-card">
              <div class="stat-label">远端最新</div>
              <div class="stat-value mono" style={{ fontSize: "16px" }}>{remoteVersion}</div>
              <div class="stat-sub">
                {updateCheckedAt ? `检查于 ${formatTime(updateCheckedAt)}` : "尚未同步"}
              </div>
            </div>
          </div>
          {remoteDigest && (
            <div class="dim mono" style={{ fontSize: "11.5px", wordBreak: "break-all" }}>
              远端镜像摘要：{remoteDigest}
            </div>
          )}
          {updateInfo?.message && (
            <div class={`alert ${hasUpdate ? "alert-warn" : updateStatusCode === "latest" ? "alert-ok" : ""}`}>
              {updateInfo.message}
            </div>
          )}
          {(hasUpdate || updateInfo?.updateCommand) && (
            <div class="col" style={{ gap: "6px" }}>
              <div class="field-label">更新命令</div>
              <pre class="log-pre" style={{ marginTop: 0 }}>
                {updateInfo?.updateCommand ||
                  "docker compose -f docker-compose.fork.yml pull web && docker compose -f docker-compose.fork.yml up -d --force-recreate web"}
              </pre>
            </div>
          )}
        </section>
      )}

      {section === "account" && (
        <div class="form-grid" style={{ maxWidth: "760px" }}>
          <form class="card col" onSubmit={handlePasswordChange}>
            <h2 class="h2">修改登录密码</h2>
            <div class="field">
              <label class="field-label">当前密码</label>
              <input
                class="input"
                type="password"
                value={currentPassword}
                onInput={(e) => setCurrentPassword((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="field">
              <label class="field-label">新密码（至少 8 位）</label>
              <input
                class="input"
                type="password"
                placeholder="至少 8 位字符"
                value={newPassword}
                onInput={(e) => setNewPassword((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="field">
              <label class="field-label">确认新密码</label>
              <input
                class="input"
                type="password"
                placeholder="请再次输入新密码"
                value={confirmPassword}
                onInput={(e) => setConfirmPassword((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="row" style={{ justifyContent: "flex-end" }}>
              <button type="submit" class="btn btn-primary" disabled={savingKey === "account"}>
                {savingKey === "account" ? "更新中..." : "更新密码"}
              </button>
            </div>
          </form>

          <section class="card col" style={{ justifyContent: "space-between" }}>
            <div>
              <h2 class="h2">会话与退出</h2>
              <p class="muted" style={{ fontSize: "13px", marginTop: "8px" }}>
                巡影默认全环境强制登录鉴权。退出后将销毁当前浏览器会话并清理实时事件连接。
              </p>
            </div>
            <div>
              <button type="button" class="btn btn-danger" onClick={() => void handleLogout()}>
                退出当前账号
              </button>
            </div>
          </section>
        </div>
      )}

      {qrDrive && (
        <QRLoginModal
          drive={qrDrive}
          onClose={() => setQrDrive(null)}
          onBoundSuccess={() => {
            setFeedback({ kind: "ok", text: `${qrDrive.label} 绑定成功并已加密落库` });
            void loadSettingsValues();
            onRefreshRegistry();
          }}
        />
      )}
    </div>
  );
}

interface QRLoginModalProps {
  drive: DriveBrandMeta;
  onClose: () => void;
  onBoundSuccess: () => void;
}

function isRenderableImgSrc(raw?: string): boolean {
  if (!raw) return false;
  const s = raw.trim();
  return s.startsWith("data:image/") || s.startsWith("http://") || s.startsWith("https://") || s.startsWith("/");
}

function QRLoginModal({ drive, onClose, onBoundSuccess }: QRLoginModalProps) {
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<"loading" | "waiting" | "scanned" | "confirmed" | "expired" | "error">("loading");
  const [sessionId, setSessionId] = useState("");
  const [imgSrc, setImgSrc] = useState("");
  const [imgBroken, setImgBroken] = useState(false);
  const [qrContent, setQrContent] = useState("");
  const [userCode, setUserCode] = useState("");
  const [statusText, setStatusText] = useState("正在向网盘申请登录二维码...");
  const [confirmCode, setConfirmCode] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const pollTimerRef = useRef<number | null>(null);
  const boundNotifiedRef = useRef(false);

  const clearPollTimer = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    let cancelled = false;
    boundNotifiedRef.current = false;
    clearPollTimer();

    setPhase("loading");
    setSessionId("");
    setImgSrc("");
    setImgBroken(false);
    setQrContent("");
    setUserCode("");
    setConfirmCode("");
    setStatusText(`正在申请 ${drive.label} 登录二维码...`);

    const schedulePoll = (sid: string) => {
      clearPollTimer();
      pollTimerRef.current = window.setTimeout(async () => {
        if (cancelled) return;
        const pollRes = await apiFetch<QRPollResponse>(
          `/api/drives/${encodeURIComponent(drive.provider)}/qrcode/status?sessionId=${encodeURIComponent(sid)}`,
        );
        if (cancelled) return;

        if (!pollRes.ok || !pollRes.data) {
          if (pollRes.status === 404) {
            setPhase("expired");
            setStatusText(pollRes.error || "二维码会话已过期，请重新获取");
          } else {
            setPhase("error");
            setStatusText(pollRes.error || "查询扫码状态失败，请重试");
          }
          clearPollTimer();
          return;
        }

        const st = pollRes.data;
        if (st.status === "confirmed" || st.bound === true) {
          clearPollTimer();
          setPhase("confirmed");
          setStatusText(st.message || "网盘绑定成功并已加密落库");
          if (!boundNotifiedRef.current) {
            boundNotifiedRef.current = true;
            onBoundSuccess();
          }
          return;
        }
        if (st.status === "scanned") {
          setPhase("scanned");
          setStatusText(st.message || "已扫码，请在手机端确认");
          schedulePoll(sid);
          return;
        }
        if (st.status === "expired") {
          clearPollTimer();
          setPhase("expired");
          setStatusText(st.message || "二维码已过期，请重新获取");
          return;
        }
        if (st.status === "error") {
          clearPollTimer();
          setPhase("error");
          setStatusText(st.message || st.error || "扫码登录失败，请重新获取二维码");
          return;
        }

        setPhase("waiting");
        setStatusText(st.message || `请使用 ${drive.label} 手机客户端扫码登录`);
        schedulePoll(sid);
      }, 2000);
    };

    const start = async () => {
      const res = await apiFetch<QRSessionResponse>(
        `/api/drives/${encodeURIComponent(drive.provider)}/qrcode`,
        { method: "POST" },
      );
      if (cancelled) return;
      if (!res.ok || !res.data) {
        setPhase("error");
        setStatusText(res.error || `申请 ${drive.label} 二维码失败`);
        return;
      }

      const data = res.data;
      const sid = data.sessionId || data.uid || "";
      const candidateImg = isRenderableImgSrc(data.imageData)
        ? data.imageData!.trim()
        : isRenderableImgSrc(data.imageUrl)
          ? data.imageUrl!.trim()
          : "";
      const fallbackText =
        data.qrContent ||
        data.verificationUrl ||
        (!candidateImg && data.imageData ? data.imageData : "");

      setSessionId(sid);
      setImgSrc(candidateImg);
      setQrContent(fallbackText || "");
      setUserCode(data.userCode || "");
      setPhase("waiting");
      setStatusText(data.message || `请使用 ${drive.label} 手机客户端扫码登录`);

      if (sid) {
        schedulePoll(sid);
      }
    };

    void start();

    return () => {
      cancelled = true;
      clearPollTimer();
    };
  }, [drive.provider, drive.label, attempt]);

  const handleCopy = async (text: string, key: string) => {
    if (!text) return;
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      // 浏览器禁用剪贴板时静默忽略
    }
  };

  const handleManualConfirm = async (e: Event) => {
    e.preventDefault();
    if (!sessionId || confirming) return;
    setConfirming(true);
    const res = await apiFetch<{ ok?: boolean; bound?: boolean; message?: string }>(
      `/api/drives/${encodeURIComponent(drive.provider)}/qrcode/confirm`,
      {
        method: "POST",
        json: {
          sessionId,
          code: confirmCode.trim() || undefined,
        },
      },
    );
    setConfirming(false);
    if (res.ok && res.data?.bound === true) {
      clearPollTimer();
      setPhase("confirmed");
      setStatusText(res.data?.message || "网盘绑定成功并已加密落库");
      if (!boundNotifiedRef.current) {
        boundNotifiedRef.current = true;
        onBoundSuccess();
      }
    } else if (res.ok) {
      setStatusText(res.data?.message || "已提交确认，正在等待手机端完成授权...");
    } else {
      setStatusText(res.error || "提交确认失败，请核对后重试");
    }
  };

  const showImg = Boolean(imgSrc && !imgBroken);

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div class="modal-box" style={{ maxWidth: "430px", padding: "20px" }} onClick={(e) => e.stopPropagation()}>
        <div class="row" style={{ justifyContent: "space-between", marginBottom: "8px" }}>
          <h3 class="h2">{drive.label} · 扫码登录</h3>
          <button type="button" class="btn btn-ghost btn-icon btn-sm" onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </div>

        <div class="qr-box">
          {phase === "loading" ? (
            <div class="muted">正在生成二维码...</div>
          ) : phase === "confirmed" ? (
            <div class="col" style={{ alignItems: "center", gap: "6px" }}>
              <span class="tag tag-ok">绑定成功</span>
              <div style={{ fontSize: "13px", color: "var(--text)" }}>凭证已加密安全落库</div>
            </div>
          ) : showImg ? (
            <img
              src={imgSrc}
              alt={`${drive.label}登录二维码`}
              style={{
                width: "100%",
                height: "100%",
                objectFit: "contain",
                borderRadius: "8px",
                background: "#ffffff",
                padding: "6px",
              }}
              onError={() => setImgBroken(true)}
            />
          ) : qrContent ? (
            <div class="col" style={{ gap: "8px", width: "100%", alignItems: "center" }}>
              <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>请在手机端打开或扫码以下授权内容</div>
              <div
                class="mono"
                style={{
                  fontSize: "11px",
                  wordBreak: "break-all",
                  maxHeight: "92px",
                  overflowY: "auto",
                  color: "var(--text)",
                  padding: "6px 8px",
                  borderRadius: "6px",
                  background: "rgba(0,0,0,0.35)",
                  width: "100%",
                }}
              >
                {qrContent}
              </div>
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => void handleCopy(qrContent, "qr")}
              >
                {copiedKey === "qr" ? "已复制链接" : "复制授权链接"}
              </button>
            </div>
          ) : (
            <div class="muted">{phase === "expired" || phase === "error" ? "二维码暂不可用" : "等待二维码数据..."}</div>
          )}
        </div>

        {userCode && phase !== "confirmed" && (
          <div class="switch-row mb-2">
            <div>
              <div class="dim" style={{ fontSize: "11.5px" }}>设备提示码</div>
              <div class="mono" style={{ fontSize: "16px", fontWeight: 700, letterSpacing: "0.08em", color: "var(--accent)" }}>
                {userCode}
              </div>
            </div>
            <button type="button" class="btn btn-sm" onClick={() => void handleCopy(userCode, "code")}>
              {copiedKey === "code" ? "已复制" : "复制"}
            </button>
          </div>
        )}

        <div
          class={`alert ${
            phase === "confirmed"
              ? "alert-ok"
              : phase === "scanned"
                ? "alert-warn"
                : phase === "error" || phase === "expired"
                  ? "alert-err"
                  : ""
          }`}
          style={{ fontSize: "12.5px", marginBottom: "12px", textAlign: "center" }}
        >
          {statusText}
        </div>

        {drive.supportsQrConfirm && (phase === "waiting" || phase === "scanned") && sessionId && (
          <form class="row mb-2" style={{ gap: "8px" }} onSubmit={handleManualConfirm}>
            <input
              class="input"
              style={{ flex: 1, height: "32px", fontSize: "12.5px" }}
              placeholder="如需人工确认码可填写（否则可直接点击确认）"
              value={confirmCode}
              onInput={(e) => setConfirmCode((e.target as HTMLInputElement).value)}
            />
            <button type="submit" class="btn btn-sm btn-primary" disabled={confirming}>
              {confirming ? "确认中..." : "提交确认"}
            </button>
          </form>
        )}

        <div class="row" style={{ justifyContent: "center", gap: "10px" }}>
          {(phase === "expired" || phase === "error") && (
            <button type="button" class="btn btn-primary btn-sm" onClick={() => setAttempt((a) => a + 1)}>
              重新获取二维码
            </button>
          )}
          <button type="button" class="btn btn-sm" onClick={onClose}>
            {phase === "confirmed" ? "完成" : "关闭"}
          </button>
        </div>
      </div>
    </div>
  );
}

interface SchemaFieldProps {
  field: ConfigFieldSchema;
  value: unknown;
  configuredSecret?: boolean;
  onChange: (val: unknown) => void;
}

function SchemaField({ field, value, configuredSecret, onChange }: SchemaFieldProps) {
  const isSecret = field.secret || field.type === "secret";

  if (field.type === "bool") {
    const checked = Boolean(value);
    return (
      <div class="switch-row">
        <div>
          <div class="field-label">{field.label}</div>
          {field.description && <div class="field-desc">{field.description}</div>}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          class={`switch ${checked ? "on" : ""}`}
          onClick={() => onChange(!checked)}
        />
      </div>
    );
  }

  return (
    <div class="field">
      <label class="field-label">
        {field.label} {field.required && <span style={{ color: "var(--rose)" }}>*</span>}
      </label>
      {field.type === "select" && field.options ? (
        <select class="select" value={String(value ?? "")} onChange={(e) => onChange((e.target as HTMLSelectElement).value)}>
          {field.options.map((opt) => (
            <option key={opt} value={opt}>{opt}</option>
          ))}
        </select>
      ) : field.type === "json" || field.type === "list" ? (
        <textarea
          class="textarea mono"
          style={{ fontSize: "12px" }}
          placeholder={field.type === "list" ? "每行一项" : "请输入 JSON 内容"}
          value={typeof value === "string" ? value : value ? JSON.stringify(value, null, 2) : ""}
          onInput={(e) => onChange((e.target as HTMLTextAreaElement).value)}
        />
      ) : (
        <input
          class="input"
          type={isSecret ? "password" : field.type === "number" ? "number" : "text"}
          placeholder={
            isSecret
              ? configuredSecret
                ? "••••••••（已配置，留空保持不变）"
                : field.description || `请输入${field.label}`
              : field.description || `请输入${field.label}`
          }
          value={typeof value === "number" ? String(value) : String(value ?? "")}
          onInput={(e) => {
            const raw = (e.target as HTMLInputElement).value;
            onChange(field.type === "number" ? (raw === "" ? "" : Number(raw)) : raw);
          }}
        />
      )}
      {field.description && <div class="field-desc">{field.description}</div>}
    </div>
  );
}
