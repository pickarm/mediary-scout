import { useEffect, useState } from "preact/hooks";
import { apiFetch, formatTime, stopGlobalSSE } from "../api";
import { navigate } from "../router";
import type { ConfigFieldSchema, DriveBrandMeta, PluginMeta, UpdateStatus } from "../types";
import { Icon } from "../components/Icons";

interface AutoFormProps {
  drives: DriveBrandMeta[];
  plugins: PluginMeta[];
  onRefreshRegistry: () => void;
}

const DEFAULT_SIX_DRIVES: DriveBrandMeta[] = [
  { provider: "pan115", label: "115 网盘", authKind: "cookie", provisionRootId: "0", writeScope: "parents", supportsMagnet: true, supportsQrConfirm: true, assumeChineseSubsFromTitle: false, resourceProviderKinds: ["share", "magnet"], requiredCredentialKeys: ["cookie"] },
  { provider: "quark", label: "夸克网盘", authKind: "cookie", provisionRootId: "0", writeScope: "parents", supportsMagnet: false, supportsQrConfirm: true, assumeChineseSubsFromTitle: false, resourceProviderKinds: ["share"], requiredCredentialKeys: ["cookie"] },
  { provider: "uc", label: "UC 网盘", authKind: "cookie", provisionRootId: "0", writeScope: "parents", supportsMagnet: false, supportsQrConfirm: true, assumeChineseSubsFromTitle: false, resourceProviderKinds: ["share"], requiredCredentialKeys: ["cookie"] },
  { provider: "guangya", label: "光鸭云盘", authKind: "token", provisionRootId: "0", writeScope: "listed", supportsMagnet: true, supportsQrConfirm: true, assumeChineseSubsFromTitle: false, resourceProviderKinds: ["share", "magnet"], requiredCredentialKeys: ["token"] },
  { provider: "tianyi", label: "天翼云盘", authKind: "cookie", provisionRootId: "-11", writeScope: "listed", supportsMagnet: false, supportsQrConfirm: true, assumeChineseSubsFromTitle: false, resourceProviderKinds: ["share"], requiredCredentialKeys: ["cookie"] },
  { provider: "pan123", label: "123 云盘", authKind: "token", provisionRootId: "0", writeScope: "listed", supportsMagnet: true, supportsQrConfirm: false, assumeChineseSubsFromTitle: false, resourceProviderKinds: ["share", "magnet"], requiredCredentialKeys: ["accessToken"] },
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

export function AutoForm({ drives, plugins, onRefreshRegistry }: AutoFormProps) {
  const [section, setSection] = useState<"drives" | "plugins" | "update" | "account">("drives");
  const [values, setValues] = useState<Record<string, Record<string, unknown>>>({});
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "warn" | "err"; text: string } | null>(null);
  const [qrDrive, setQrDrive] = useState<DriveBrandMeta | null>(null);

  // 更新检测状态
  const [updateInfo, setUpdateInfo] = useState<UpdateStatus | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  // 账号改密状态
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  const activeDrives = drives.length > 0 ? drives : DEFAULT_SIX_DRIVES;

  const checkUpdate = async () => {
    setCheckingUpdate(true);
    const res = await apiFetch<UpdateStatus>("/api/update/status");
    setCheckingUpdate(false);
    if (res.ok && res.data) {
      setUpdateInfo(res.data);
    } else {
      setUpdateInfo({
        message: res.notReady
          ? "镜像更新检测接口将在后续阶段接入"
          : res.error || "暂时无法获取更新状态",
      });
    }
  };

  useEffect(() => {
    if (section === "update" && !updateInfo) {
      void checkUpdate();
    }
  }, [section, updateInfo]);

  const setFieldValue = (scope: string, key: string, val: unknown) => {
    setValues((prev) => ({
      ...prev,
      [scope]: { ...(prev[scope] || {}), [key]: val },
    }));
  };

  const getFieldValue = (scope: string, field: ConfigFieldSchema): unknown => {
    const bucket = values[scope];
    if (bucket && field.key in bucket) return bucket[field.key];
    return field.default ?? (field.type === "bool" ? false : "");
  };

  const saveConfig = async (scope: string, endpoint: string, label: string) => {
    setSavingKey(scope);
    setFeedback(null);
    const res = await apiFetch(endpoint, {
      method: "POST",
      json: values[scope] || {},
    });
    setSavingKey(null);
    if (res.ok) {
      setFeedback({ kind: "ok", text: `已保存「${label}」配置` });
      onRefreshRegistry();
    } else if (res.notReady) {
      setFeedback({ kind: "warn", text: `「${label}」配置保存接口将在后续阶段接入，表单结构已按注册表自动生成。` });
    } else {
      setFeedback({ kind: "err", text: res.error || `保存「${label}」失败` });
    }
  };

  const handlePasswordChange = async (e: Event) => {
    e.preventDefault();
    setFeedback(null);
    if (newPassword.length < 6) {
      setFeedback({ kind: "err", text: "新密码长度至少需要 6 位" });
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

  const groupedPlugins = new Map<string, PluginMeta[]>();
  for (const p of plugins) {
    const k = p.kind || "other";
    const list = groupedPlugins.get(k) || [];
    list.push(p);
    groupedPlugins.set(k, list);
  }

  return (
    <div class="col" style={{ gap: "18px" }}>
      <div class="panel-head" style={{ marginBottom: 0 }}>
        <div class="tabs">
          <button type="button" class={`tab ${section === "drives" ? "active" : ""}`} onClick={() => setSection("drives")}>
            网盘连接（{activeDrives.length}）
          </button>
          <button type="button" class={`tab ${section === "plugins" ? "active" : ""}`} onClick={() => setSection("plugins")}>
            插件与服务（{plugins.length}）
          </button>
          <button type="button" class={`tab ${section === "update" ? "active" : ""}`} onClick={() => setSection("update")}>
            版本与更新
          </button>
          <button type="button" class={`tab ${section === "account" ? "active" : ""}`} onClick={() => setSection("account")}>
            账号与安全
          </button>
        </div>
        <span class="dim" style={{ fontSize: "12px" }}>
          表单项由 <span class="mono">/api/meta/registry</span> 动态驱动生成
        </span>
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
            const fields: ConfigFieldSchema[] =
              drv.configSchema && drv.configSchema.length > 0
                ? drv.configSchema
                : (drv.requiredCredentialKeys || ["cookie"]).map((k) => ({
                    key: k,
                    label: k === "cookie" ? "访问凭证 Cookie" : k === "token" ? "访问令牌 Token" : k,
                    type: "secret",
                    group: "凭证",
                    secret: true,
                    description: "已脱敏保护，留空表示保持现有凭证不变",
                  }));

            return (
              <section class="card col" key={drv.provider}>
                <div class="row" style={{ justifyContent: "space-between" }}>
                  <div>
                    <div class="h2">{drv.label}</div>
                    <div class="dim mono" style={{ fontSize: "11.5px" }}>{drv.provider} · 写范围 {drv.writeScope}</div>
                  </div>
                  <div class="row" style={{ gap: "6px" }}>
                    {drv.supportsMagnet && <span class="tag tag-cyan">磁力离线</span>}
                    <span class="tag">{drv.authKind === "token" ? "令牌" : "Cookie"}</span>
                  </div>
                </div>

                <div class="col" style={{ gap: "10px" }}>
                  {fields.map((f) => (
                    <SchemaField
                      key={f.key}
                      field={f}
                      value={getFieldValue(scope, f)}
                      onChange={(v) => setFieldValue(scope, f.key, v)}
                    />
                  ))}
                </div>

                <div class="row" style={{ justifyContent: "flex-end", marginTop: "4px" }}>
                  {drv.supportsQrConfirm && (
                    <button type="button" class="btn btn-sm" onClick={() => setQrDrive(drv)}>
                      扫码绑定
                    </button>
                  )}
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    disabled={savingKey === scope}
                    onClick={() => void saveConfig(scope, `/api/settings/drive/${drv.provider}`, drv.label)}
                  >
                    {savingKey === scope ? "保存中..." : "保存配置"}
                  </button>
                </div>
              </section>
            );
          })}
        </div>
      )}

      {section === "plugins" && (
        plugins.length === 0 ? (
          <div class="empty">
            <div class="empty-title">当前注册表尚未下发扩展插件</div>
            <div class="empty-desc">
              资源源、社区源、刮削器、签到渠道、推送机器人及媒体服务器适配器将在后续阶段自注册至 /api/meta/registry，此页会自动生成对应配置面板。
            </div>
          </div>
        ) : (
          <div class="col" style={{ gap: "16px" }}>
            {[...groupedPlugins.entries()].map(([kind, list]) => (
              <section class="col" key={kind}>
                <h2 class="h2">{KIND_LABELS[kind] || kind}</h2>
                <div class="form-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))" }}>
                  {list.map((p) => {
                    const scope = `plugin:${p.id}`;
                    const fields = p.configSchema || [];
                    return (
                      <div class="card col" key={p.id}>
                        <div class="row" style={{ justifyContent: "space-between" }}>
                          <div>
                            <div class="h3">{p.label}</div>
                            {p.description && <div class="dim" style={{ fontSize: "12px" }}>{p.description}</div>}
                          </div>
                          <span class={`tag ${p.defaultOn ? "tag-ok" : ""}`}>{p.defaultOn ? "默认启用" : "按需启用"}</span>
                        </div>
                        {fields.length === 0 ? (
                          <div class="muted" style={{ fontSize: "12.5px" }}>该插件暂无额外可配置字段。</div>
                        ) : (
                          fields.map((f) => (
                            <SchemaField
                              key={f.key}
                              field={f}
                              value={getFieldValue(scope, f)}
                              onChange={(v) => setFieldValue(scope, f.key, v)}
                            />
                          ))
                        )}
                        <div class="row" style={{ justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            class="btn btn-primary btn-sm"
                            disabled={savingKey === scope}
                            onClick={() => void saveConfig(scope, `/api/settings/plugin/${p.id}`, p.label)}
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
        )
      )}

      {section === "update" && (
        <section class="card col" style={{ maxWidth: "680px" }}>
          <div class="row" style={{ justifyContent: "space-between" }}>
            <h2 class="h2">镜像与版本更新检测</h2>
            <button type="button" class="btn btn-sm" disabled={checkingUpdate} onClick={() => void checkUpdate()}>
              <Icon name="refresh" size={14} /> {checkingUpdate ? "检查中..." : "立即检查"}
            </button>
          </div>
          <div class="stat-grid">
            <div class="stat-card">
              <div class="stat-label">当前版本</div>
              <div class="stat-value mono" style={{ fontSize: "16px" }}>{updateInfo?.currentVersion || "v2"}</div>
              <div class="stat-sub mono">{updateInfo?.currentCommit || "—"}</div>
            </div>
            <div class="stat-card">
              <div class="stat-label">远端最新</div>
              <div class="stat-value mono" style={{ fontSize: "16px" }}>{updateInfo?.latestVersion || "—"}</div>
              <div class="stat-sub">{updateInfo?.checkedAt ? `检查于 ${formatTime(updateInfo.checkedAt)}` : "尚未同步"}</div>
            </div>
          </div>
          {updateInfo?.message && (
            <div class={`alert ${updateInfo.hasUpdate ? "alert-warn" : ""}`}>{updateInfo.message}</div>
          )}
          {updateInfo?.hasUpdate && (
            <pre class="log-pre">docker compose -f docker-compose.fork.yml pull web && docker compose -f docker-compose.fork.yml up -d --force-recreate web</pre>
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
              <label class="field-label">新密码（至少 6 位）</label>
              <input
                class="input"
                type="password"
                value={newPassword}
                onInput={(e) => setNewPassword((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="field">
              <label class="field-label">确认新密码</label>
              <input
                class="input"
                type="password"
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
        <div class="modal-backdrop" onClick={() => setQrDrive(null)}>
          <div class="modal-box" style={{ maxWidth: "380px", padding: "20px" }} onClick={(e) => e.stopPropagation()}>
            <div class="row" style={{ justifyContent: "space-between" }}>
              <h3 class="h2">{qrDrive.label} · 扫码登录</h3>
              <button type="button" class="btn btn-ghost btn-icon btn-sm" onClick={() => setQrDrive(null)}>
                <Icon name="close" size={16} />
              </button>
            </div>
            <div class="qr-box">
              <div>
                <div style={{ fontWeight: 600, color: "var(--text)", marginBottom: "6px" }}>扫码弹窗已就绪</div>
                <div>{qrDrive.label}实时二维码签发接口将在后续阶段接入，当前可先手动粘贴凭证保存。</div>
              </div>
            </div>
            <div class="row" style={{ justifyContent: "center" }}>
              <button type="button" class="btn" onClick={() => setQrDrive(null)}>关闭</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface SchemaFieldProps {
  field: ConfigFieldSchema;
  value: unknown;
  onChange: (val: unknown) => void;
}

function SchemaField({ field, value, onChange }: SchemaFieldProps) {
  const isSecret = field.secret || field.type === "secret";

  if (field.type === "bool") {
    const checked = Boolean(value);
    return (
      <div class="switch-row">
        <div>
          <div class="field-label">{field.label}</div>
          {field.description && <div class="field-desc">{field.description}</div>}
        </div>
        <button type="button" role="switch" aria-checked={checked} class={`switch ${checked ? "on" : ""}`} onClick={() => onChange(!checked)} />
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
          placeholder={isSecret ? "••••••••（已脱敏，留空保持不变）" : field.description || `请输入${field.label}`}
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
