import { useEffect, useState } from "preact/hooks";
import { apiFetch, startGlobalSSE } from "../api";
import { navigate } from "../router";
import type { BootstrapInfo, MigrateReport, MigrateResult, MigrateStatus } from "../types";

interface LoginViewProps {
  onAuthed: () => void;
}

export function LoginView({ onAuthed }: LoginViewProps) {
  const [bootstrap, setBootstrap] = useState<BootstrapInfo | null>(null);
  const [migStatus, setMigStatus] = useState<MigrateStatus | null>(null);
  const [preview, setPreview] = useState<MigrateReport | null>(null);
  const [migResult, setMigResult] = useState<MigrateResult | null>(null);
  const [migSkipped, setMigSkipped] = useState(false);

  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [migUser, setMigUser] = useState("");
  const [migPass, setMigPass] = useState("");
  const [migNewPass, setMigNewPass] = useState("");

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadInit = async () => {
    setLoading(true);
    const [bRes, mRes] = await Promise.all([
      apiFetch<BootstrapInfo>("/api/auth/bootstrap", { skipAuthRedirect: true }),
      apiFetch<MigrateStatus>("/api/migrate/v1/status", { skipAuthRedirect: true }),
    ]);
    if (bRes.ok && bRes.data) setBootstrap(bRes.data);
    if (mRes.ok && mRes.data) setMigStatus(mRes.data);
    setLoading(false);
  };

  useEffect(() => {
    void loadInit();
  }, []);

  const showLegacyCard = Boolean(migStatus?.detected && !migStatus.alreadyMigrated && !migSkipped);
  const canRegister = Boolean(bootstrap?.allowRegistration && !bootstrap?.needsBootstrap);

  const handlePreview = async () => {
    setError(null);
    setNotice(null);
    setBusy(true);
    const res = await apiFetch<MigrateReport>("/api/migrate/v1/preview", {
      method: "POST",
      json: { username: migUser.trim(), password: migPass },
      skipAuthRedirect: true,
    });
    setBusy(false);
    if (!res.ok || !res.data) {
      setError(res.error || "盘点老库失败，请检查老站主账号密码");
      return;
    }
    setPreview(res.data);
    setNotice(`已完成只读盘点，共识别 ${Object.keys(res.data.tableCounts || {}).length} 张历史表`);
  };

  const handleExecuteMigrate = async () => {
    setError(null);
    setNotice(null);
    if (!migStatus?.hasOwnerPassword && migNewPass.length > 0 && migNewPass.length < 8) {
      setError("新站主密码长度至少需要 8 位");
      return;
    }
    setBusy(true);
    const res = await apiFetch<MigrateResult>("/api/migrate/v1/execute", {
      method: "POST",
      json: {
        username: migUser.trim(),
        password: migPass,
        newPassword: migNewPass,
        confirmWithoutPassword: !migStatus?.hasOwnerPassword,
      },
      skipAuthRedirect: true,
    });
    setBusy(false);
    if (!res.ok || !res.data) {
      setError(res.error || "一键迁移失败");
      return;
    }
    setMigResult(res.data);
    setNotice(`迁移成功！共导入 ${res.data.importedTables} 张数据表，耗时 ${res.data.durationMs} ms`);
    await loadInit();
  };

  const handleSkipMigrate = async () => {
    setError(null);
    setBusy(true);
    const res = await apiFetch("/api/migrate/v1/skip", {
      method: "POST",
      skipAuthRedirect: true,
    });
    setBusy(false);
    if (!res.ok) {
      setError(res.error || "记录跳过状态失败");
      return;
    }
    setMigSkipped(true);
    setNotice("已跳过老库导入，将以全新空库继续启动");
  };

  const handleAuthSubmit = async (e: Event) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const isBoot = Boolean(bootstrap?.needsBootstrap);
    const isReg = !isBoot && canRegister && authMode === "register";
    const user = username.trim();
    if (!user || !password) {
      setError("请输入用户名与密码");
      return;
    }
    if ((isBoot || isReg) && user.length < 2) {
      setError("用户名至少需要 2 个字符");
      return;
    }
    if ((isBoot || isReg) && password.length < 8) {
      setError(isBoot ? "首次设置站主密码至少需要 8 位字符" : "注册密码至少需要 8 位字符");
      return;
    }
    if (isReg && password !== confirmPassword) {
      setError("两次输入的密码不一致");
      return;
    }
    setBusy(true);
    const endpoint = isBoot
      ? "/api/auth/bootstrap"
      : isReg
        ? "/api/auth/register"
        : "/api/auth/login";
    const res = await apiFetch<{ ok: boolean }>(endpoint, {
      method: "POST",
      json: { username: user, password },
      skipAuthRedirect: true,
    });
    setBusy(false);
    if (!res.ok) {
      setError(res.error || (isBoot ? "创建站主账号失败" : isReg ? "注册新账号失败" : "登录失败"));
      return;
    }
    startGlobalSSE();
    onAuthed();
    navigate("/", true);
  };

  const tableEntries = preview
    ? Object.entries(preview.tableCounts || {}).sort((a, b) => b[1] - a[1])
    : [];

  const isRegisterMode = canRegister && authMode === "register";

  return (
    <div class="login-shell">
      <div class="login-card">
        <div class="row" style={{ marginBottom: "18px" }}>
          <div class="brand-mark" style={{ width: "34px", height: "34px", fontSize: "16px" }}>影</div>
          <div>
            <div style={{ fontSize: "19px", fontWeight: 700 }}>巡影 v2</div>
            <div class="dim" style={{ fontSize: "12.5px" }}>自部署多网盘媒体库 · 极速单二进制版</div>
          </div>
        </div>

        {error && <div class="alert alert-err mb-2">{error}</div>}
        {notice && <div class="alert alert-ok mb-2">{notice}</div>}

        {loading ? (
          <div class="muted" style={{ padding: "24px 0", textAlign: "center" }}>正在检测实例与历史数据库状态...</div>
        ) : (
          <>
            {showLegacyCard && (
              <section class="migrate-card">
                <div class="row" style={{ justifyContent: "space-between", marginBottom: "6px" }}>
                  <div class="h3" style={{ color: "var(--accent)" }}>检测到巡影 v1 历史数据库与配置</div>
                  <span class="tag tag-accent">只读安全迁移</span>
                </div>
                <div class="muted" style={{ fontSize: "12.5px", marginBottom: "12px" }}>
                  {migStatus?.summaryText || "可验证老站主账号密码后预览并无损导入全部历史数据，老库全程只读不会被修改。"}
                </div>

                {migResult ? (
                  <div class="col">
                    <div class="alert alert-ok">
                      已导入 <strong>{migResult.importedTables}</strong> 张表，涉及{" "}
                      {Object.values(migResult.rowsByTarget || {}).reduce((s, n) => s + n, 0)} 行记录（{migResult.durationMs} ms）。
                    </div>
                    <button
                      type="button"
                      class="btn btn-primary"
                      onClick={() => {
                        setMigSkipped(true);
                        if (migUser) setUsername(migUser);
                        if (migNewPass || migPass) setPassword(migNewPass || migPass);
                      }}
                    >
                      前往登录进入主页
                    </button>
                  </div>
                ) : (
                  <div class="col">
                    {migStatus?.hasOwnerPassword && (
                      <div class="form-grid" style={{ gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                        <div class="field">
                          <label class="field-label">老站主账号</label>
                          <input
                            class="input"
                            placeholder="v1 站主用户名"
                            value={migUser}
                            onInput={(e) => setMigUser((e.target as HTMLInputElement).value)}
                          />
                        </div>
                        <div class="field">
                          <label class="field-label">老站主密码</label>
                          <input
                            class="input"
                            type="password"
                            placeholder="用于核验身份"
                            value={migPass}
                            onInput={(e) => setMigPass((e.target as HTMLInputElement).value)}
                          />
                        </div>
                      </div>
                    )}

                    {preview && (
                      <div>
                        <div class="row" style={{ justifyContent: "space-between", fontSize: "12px" }}>
                          <span class="muted">盘点清单（共 {tableEntries.length} 张表，缺失可选表 {preview.missingOptionalTables?.length || 0} 张）</span>
                          <span class="tag tag-cyan">合计 {tableEntries.reduce((s, [, c]) => s + c, 0)} 行</span>
                        </div>
                        <div class="migrate-list">
                          {tableEntries.map(([name, count]) => (
                            <div class="migrate-row" key={name}>
                              <span class="mono">{name}</span>
                              <span class={count > 0 ? "" : "dim"}>{count} 行</span>
                            </div>
                          ))}
                        </div>
                        {!migStatus?.hasOwnerPassword && (
                          <div class="field mt-2">
                            <label class="field-label">可选：迁移后设置新站主密码（留空则沿用原状态，填写则至少 8 位）</label>
                            <input
                              class="input"
                              type="password"
                              placeholder="至少 8 位"
                              value={migNewPass}
                              onInput={(e) => setMigNewPass((e.target as HTMLInputElement).value)}
                            />
                          </div>
                        )}
                      </div>
                    )}

                    <div class="row" style={{ justifyContent: "flex-end", marginTop: "4px" }}>
                      <button type="button" class="btn btn-ghost btn-sm" disabled={busy} onClick={handleSkipMigrate}>
                        跳过，以全新空库启动
                      </button>
                      {!preview ? (
                        <button type="button" class="btn" disabled={busy} onClick={handlePreview}>
                          {busy ? "盘点中..." : "预览 59 表盘点清单"}
                        </button>
                      ) : (
                        <button type="button" class="btn btn-primary" disabled={busy} onClick={handleExecuteMigrate}>
                          {busy ? "迁移中..." : "一键无损迁移"}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </section>
            )}

            <form class="col" onSubmit={handleAuthSubmit}>
              <div class="row" style={{ justifyContent: "space-between" }}>
                <h1 class="h2">
                  {bootstrap?.needsBootstrap
                    ? "首次初始化站主账号"
                    : isRegisterMode
                      ? "注册新账号"
                      : "账号登录"}
                </h1>
                <div class="row" style={{ gap: "6px" }}>
                  {bootstrap?.multiUser && <span class="tag">多用户模式</span>}
                  {canRegister && (
                    <div class="tabs">
                      <button
                        type="button"
                        class={`tab ${authMode === "login" ? "active" : ""}`}
                        onClick={() => {
                          setAuthMode("login");
                          setError(null);
                        }}
                      >
                        登录
                      </button>
                      <button
                        type="button"
                        class={`tab ${authMode === "register" ? "active" : ""}`}
                        onClick={() => {
                          setAuthMode("register");
                          setError(null);
                        }}
                      >
                        注册新账号
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {bootstrap?.needsBootstrap && (
                <div class="alert alert-warn" style={{ fontSize: "12.5px" }}>
                  当前实例尚未认领站主，请设置首个站主账号（密码至少 8 位）。完成后会自动接管默认空间并进入巡影。
                </div>
              )}

              <div class="field">
                <label class="field-label">用户名</label>
                <input
                  class="input"
                  autocomplete="username"
                  placeholder={bootstrap?.needsBootstrap || isRegisterMode ? "2～40 位用户名" : "请输入用户名"}
                  value={username}
                  onInput={(e) => setUsername((e.target as HTMLInputElement).value)}
                />
              </div>

              <div class="field">
                <label class="field-label">密码</label>
                <input
                  class="input"
                  type="password"
                  autocomplete={bootstrap?.needsBootstrap || isRegisterMode ? "new-password" : "current-password"}
                  placeholder={bootstrap?.needsBootstrap || isRegisterMode ? "请设置至少 8 位密码" : "请输入密码"}
                  value={password}
                  onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
                />
              </div>

              {isRegisterMode && (
                <div class="field">
                  <label class="field-label">确认密码</label>
                  <input
                    class="input"
                    type="password"
                    autocomplete="new-password"
                    placeholder="请再次输入密码"
                    value={confirmPassword}
                    onInput={(e) => setConfirmPassword((e.target as HTMLInputElement).value)}
                  />
                </div>
              )}

              <button type="submit" class="btn btn-primary" style={{ height: "40px", marginTop: "4px" }} disabled={busy}>
                {busy
                  ? "提交中..."
                  : bootstrap?.needsBootstrap
                    ? "认领站主并进入主页"
                    : isRegisterMode
                      ? "注册并进入主页"
                      : "登录"}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
