import { driveConnectionBadge } from "../../lib/settings-badge";
import { maskProviderUid } from "../../lib/mask-provider-uid";
import { connection } from "next/server";
import { Suspense } from "react";
import { Bell, Bookmark, Bot, Cable, CalendarClock, Clapperboard, Coins, ExternalLink, Filter, FolderOpen, Gauge, KeyRound, Languages, Radio, RefreshCw, ShieldCheck, Subtitles, TriangleAlert, Users } from "lucide-react";
import { AppSidebar } from "../../components/app-sidebar";
import { AddDriveBrandTabs } from "../../components/add-drive-brand-tabs";
import { TestConnectionButton } from "../../components/test-connection-button";
import { UnbindStorageButton } from "../../components/unbind-storage-button";
import { PushNotificationForm } from "../../components/push-notification-form";
import { MediaServerRefreshForm } from "../../components/media-server-refresh-form";
import { PreferredLanguageForm } from "../../components/preferred-language-form";
import { SelectionPreferenceForm } from "../../components/selection-preference-form";
import { MessagingSettingsForm } from "../../components/messaging-settings-form";
import { DoubanWishSettings } from "../../components/douban-wish-settings";
import { CheckinCenterPanel } from "../../components/checkin-center-panel";
import { getCheckinOverviewForAccount } from "../../lib/checkin-runtime";
import { Pan115LifePanel } from "../../components/pan115-life-panel";
import { getPan115LifeOverviewForAccount } from "../../lib/pan115-life-runtime";
import { MediaServerAuditPanel } from "../../components/media-server-audit-panel";
import { getMediaServerAuditOverview } from "../../lib/media-server-audit-runtime";
import { getDoubanWishConfigView, listDoubanSyncItemsForAccount } from "../../lib/douban-runtime";
import { readMessagingConnections, messagingConnectionViews } from "../../lib/messaging/config";
import { getMessagingConnectionHealthList } from "../../lib/messaging/worker";
import { LlmConfigForm } from "../../components/llm-config-form";
import { RestoreFreeLlmButton } from "../../components/restore-free-llm-button";
import { TmdbApiKeyForm } from "../../components/tmdb-api-key-form";
import { AssrtTokenForm } from "../../components/assrt-token-form";
import { ProwlarrConfigForm } from "../../components/prowlarr-config-form";
import { HaisouConfigForm } from "../../components/haisou-config-form";
import { JevPrefilterForm } from "../../components/jev-prefilter-form";
import { NullbrConfigForm } from "../../components/nullbr-config-form";
import { XiaoyaConfigForm } from "../../components/xiaoya-config-form";
import { OnlineDocsConfigForm } from "../../components/online-docs-config-form";
import { AnimeSourcesConfigForm } from "../../components/anime-sources-config-form";
import { TransferFilterForm } from "../../components/transfer-filter-form";
import { HdhiveConfigForm } from "../../components/hdhive-config-form";
import { JuyingConfigForm } from "../../components/juying-config-form";
import { CommunityUnlockBudgetForm } from "../../components/community-unlock-budget-form";
import { CloudSolverConfigForm } from "../../components/cloud-solver-config-form";
import { ProtectedSiteConfigForm } from "../../components/protected-sites-config-form";
import {
  getProtectedSitesView,
  resolveCloudSolverConfig,
  toCloudSolverConfigView,
} from "../../lib/cloud-solver-runtime";
import {
  getCommunityUnlockBudgetView,
  getHdhiveConfigView,
  getJuyingConfigView,
} from "../../lib/community-runtime";
import { ServiceBlock } from "../../components/service-block";
import { AgentMemoryNotes, AgentMemoryStats } from "../../components/agent-memory-panel";
import {
  driveLabelerFor,
  isAgentMemoryEnabled,
  listMemoriesForUi,
  memoryStatsForUi,
  toMemoryItem,
} from "../../lib/agent-memory-server";
import {
  animeSourcesPills,
  assrtPills,
  cloudSolverPills,
  haisouPills,
  hdhivePills,
  isEnvBackedValue,
  jevPills,
  juyingPills,
  llmPills,
  nullbrPills,
  onlineDocsPills,
  pansouPills,
  protectedSitePills,
  prowlarrPills,
  tmdbPills,
  xiaoyaPills,
} from "../../lib/service-status";
import { canAccountManageGlobalXiaoya, getXiaoyaConfigView } from "../../lib/xiaoya-runtime";
import { PanSouConfigForm } from "../../components/pansou-config-form";
import { StrmRootConfigForm } from "../../components/strm-root-config-form";
import { getStrmRootSettingStatus } from "../../lib/strm-runtime";
import { DailySweepForm } from "../../components/daily-sweep-form";
import { PatrolConcurrencyForm } from "../../components/patrol-concurrency-form";
import { PatrolNowButton } from "../../components/patrol-now-button";
import { SettingsTabs } from "../../components/settings-tabs";
import { PasswordChangeForm } from "../../components/password-change-form";
import { AccountAdminPanel } from "../../components/account-admin-panel";
import { UpdateSection } from "../../components/settings/update-section";
import { GitHubNameplate } from "../../components/github-nameplate";
import { SettingsActionInbox } from "../../components/settings-action-inbox";
import {
  loadSettingsAttentionSummary,
  markSettingsAttentionSeen,
  resolveCurrentIsOwner,
} from "../../lib/settings-attention-server";
import {
  getAccountConnectedStorages,
  getAccountScopedSettings,
  getCurrentAccountId,
  getCurrentAccountSummary,
  getPublicRegistrationState,
  isMultiUserEnabled,
  listManagedAccounts,
  getDailySweepTimes,
  getPatrolConcurrency,
  MAX_DAILY_SWEEP_TIMES,
  MAX_PATROL_CONCURRENCY,
  LAST_SWEEP_COMPLETED_AT_SETTING_KEY,
  beijingDateTime,
  getPan115ConnectionStatus,
  getWorkflowRepository,
  PREFERRED_LANGUAGE_SETTING_KEY,
  QUALITY_PREFERENCE_SETTING_KEY,
  readRawSelectionPreference,
  LLM_BASE_URL_SETTING_KEY,
  LLM_MODEL_ID_SETTING_KEY,
  LLM_API_KEY_SETTING_KEY,
  TMDB_API_KEY_SETTING_KEY,
  ASSRT_TOKEN_SETTING_KEY,
  PROWLARR_BASE_URL_SETTING_KEY,
  PROWLARR_API_KEY_SETTING_KEY,
  getProwlarrConfig,
  HAISOU_API_KEY_SETTING_KEY,
  getHaisouApiKey,
  getNullbrConfigView,
  getOnlineDocsConfigView,
  getAnimeSourcesConfigView,
  getTransferFileFilterConfigView,
  resolveAgentModelConfig,
  getJevConfig,
  getJevBaseUrlOverride,
  getJevInheritedBaseUrl,
  isJevPrefilterActive,
  JEV_API_KEY_SETTING_KEY,
  JEV_BASE_URL_SETTING_KEY,
  JEV_MODEL_SETTING_KEY,
  PANSOU_BASE_URL_SETTING_KEY,
  PANSOU_HEALTH_SETTING_KEY,
  resolveGlobalWorkspace,
  resolveIsDesktop,
  UNAUTHENTICATED_ACCOUNT_ID,
} from "../../lib/workflow-runtime";
import {
  brandSupportsProwlarr,
  brandsSupportingProwlarr,
  formatDriveSpaceSummary,
  FREE_LLM_PRESET,
  getStorageBrand,
  isFreeLlmPreset,
  isRegisteredStorageProvider,
  MEDIA_SERVER_SETTING_KEYS,
  parseMediaServerDelaySeconds,
  resolveInitialSelectionPreferenceText,
} from "@media-track/workflow";
import { isDemoMode } from "../../lib/demo-mode";

export default function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ w?: string; hdhive_oauth?: string; reason?: string }>;
}) {
  return (
    <div className="app-shell">
      {/* Only the sidebar depends on the active drive (`?w`); wrap just it in
          Suspense so the static shell + per-section streaming stay intact and the
          route still prerenders (cacheComponents). Fallback = primary sidebar. */}
      <Suspense fallback={<AppSidebar active="settings" />}>
        <SettingsSidebar searchParams={searchParams} />
      </Suspense>
      <main className="main product-main">
        <div className="section-heading library-heading">
          <div>
            <h1>设置</h1>
            <p>网盘连接与系统配置</p>
          </div>
        </div>
        {isDemoMode() ? (
          <div className="settings-card">
            <p>
              🔭 这是只读演示站,不提供网盘连接、登录与任何写入设置。
              想真正使用(连 夸克/UC/115/光鸭/123/天翼、配 LLM key、自定义画质/通知)请{" "}
              <a href="https://github.com/fancydirty/mediary-scout" target="_blank" rel="noreferrer">
                自部署
              </a>
              。
            </p>
          </div>
        ) : (
          <>
            <Suspense fallback={null}>
              <SettingsAttentionSection searchParams={searchParams} />
            </Suspense>
            <Suspense fallback={<div className="skeleton skeleton-heading" />}>
            <SettingsTabs
              drives={
                <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                  <Pan115Section />
                </Suspense>
              }
              services={
                <>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <StrmRootConfigSection />
                  </Suspense>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <LlmConfigSection />
                  </Suspense>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <TmdbApiKeySection />
                  </Suspense>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <ResourceProviderSection searchParams={searchParams} />
                  </Suspense>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <SubtitleSourceSection />
                  </Suspense>
                </>
              }
              preferences={
                <>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <PreferredLanguageSection />
                  </Suspense>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <QualityPreferenceSection />
                  </Suspense>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <TransferFileFilterSection />
                  </Suspense>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <CommunityUnlockBudgetSection />
                  </Suspense>
                </>
              }
              patrol={
                <>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <DailySweepSection />
                  </Suspense>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <CheckinCenterSection />
                  </Suspense>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <Pan115LifeSection />
                  </Suspense>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <MediaServerRefreshSection />
                  </Suspense>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <MediaServerAuditSection />
                  </Suspense>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <PushNotificationSection />
                  </Suspense>
                  <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                    <DoubanWishSection />
                  </Suspense>
                </>
              }
              messaging={
                <Suspense fallback={<div className="skeleton skeleton-heading" />}>
                  <MessagingSection />
                </Suspense>
              }
              update={
                <Suspense fallback={null}>
                  <UpdateSection />
                </Suspense>
              }
              account={
                <>
                  <Suspense fallback={null}>
                    <PasswordChangeSection />
                  </Suspense>
                  <Suspense fallback={null}>
                    <AccountManagementSection />
                  </Suspense>
                </>
              }
            />
            </Suspense>
          </>
        )}
        <GitHubNameplate />
      </main>
    </div>
  );
}

async function SettingsSidebar({ searchParams }: { searchParams: Promise<{ w?: string }> }) {
  const { w } = await searchParams;
  const workspace = await resolveGlobalWorkspace(w);
  return <AppSidebar active="settings" basePath={workspace.basePath} activeStorageId={workspace.activeStorageId} />;
}

async function SettingsAttentionSection({
  searchParams,
}: {
  searchParams: Promise<{ w?: string }>;
}) {
  // Request-time only: account drives + LLM config + optional update probe.
  // Loader resolves account/drives once (including optional ?w deep-link context).
  await connection();
  const { w } = await searchParams;
  const summary = await loadSettingsAttentionSummary({ ...(w ? { w } : {}) });
  // AFTER the summary load: anything first sighted during THIS render gets
  // createdAt <= the seen_at written here → never badges the page it was shown on.
  await markSettingsAttentionSeen();
  return <SettingsActionInbox items={summary.items} />;
}

async function PasswordChangeSection() {
  // connection() FIRST: cacheComponents would otherwise prerender this at build time
  // (multi-user off) and bake it as null → never shows in production.
  await connection();
  if (isDemoMode() || (process.env.MEDIA_TRACK_DESKTOP === "1" && !isMultiUserEnabled())) {
    return null;
  }
  return (
    <section id="password" className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <KeyRound size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            修改密码
          </h2>
          <p className="panel-note">修改后所有登录会话失效，需用新密码重新登录</p>
        </div>
      </div>
      <PasswordChangeForm />
    </section>
  );
}

async function AccountManagementSection() {
  await connection();
  if (!isMultiUserEnabled()) return null;
  const me = await getCurrentAccountSummary();
  if (!me?.isOwner) return null;
  const [accounts, regState] = await Promise.all([
    listManagedAccounts(await getCurrentAccountId()),
    getPublicRegistrationState(),
  ]);
  if (!accounts) return null;
  return (
    <section id="accounts" className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Users size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            账号管理
          </h2>
          <p className="panel-note">
            作为站主，你可以控制是否开放公开注册、直接创建成员账号，或为忘记密码的用户重置密码（不影响他们的网盘和媒体库）
          </p>
        </div>
      </div>
      <AccountAdminPanel
        accounts={accounts}
        allowRegistration={regState.allowed}
        registrationLockedByEnv={regState.lockedByEnv}
      />
    </section>
  );
}

async function PreferredLanguageSection() {
  await connection();
  const repository = getAccountScopedSettings(await getCurrentAccountId());
  const initial = (await repository.getSetting(PREFERRED_LANGUAGE_SETTING_KEY)) ?? "中文";

  return (
    <section className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Languages size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            偏好语言
          </h2>
          <p className="panel-note">搜索资源时优先你偏好的字幕语言，避免拿到看不了的版本</p>
        </div>
      </div>
      <PreferredLanguageForm initial={initial} />
    </section>
  );
}

async function QualityPreferenceSection() {
  await connection();
  const repository = getAccountScopedSettings(await getCurrentAccountId());
  const [savedSelection, legacyQuality] = await Promise.all([
    readRawSelectionPreference(repository),
    repository.getSetting(QUALITY_PREFERENCE_SETTING_KEY),
  ]);
  const initial = resolveInitialSelectionPreferenceText({ savedSelection, legacyQuality });

  return (
    <section className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Gauge size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            选源要求
          </h2>
          <p className="panel-note">电影、剧集、巡检补缺与换源共用的挑片倾向（覆盖优先，找不到理想版本时不留缺）</p>
        </div>
      </div>
      <SelectionPreferenceForm initial={initial} saved={savedSelection !== null && savedSelection !== undefined} />
    </section>
  );
}

async function TransferFileFilterSection() {
  await connection();
  const initialConfig = await getTransferFileFilterConfigView(await getCurrentAccountId());

  return (
    <section id="transfer-filter" className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Filter size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            转存文件硬过滤
          </h2>
          <p className="panel-note">
            在资源转存落地与移入目标目录前按体积和文件名排除词强制拦截，避免预告片、样片或小体积假资源入库；电影默认最小 500 MB，剧集与动漫可设单集体积上下限（0 表示不限）
          </p>
        </div>
      </div>
      <TransferFilterForm initialConfig={initialConfig} />
    </section>
  );
}

async function CommunityUnlockBudgetSection() {
  await connection();
  const budgetView = await getCommunityUnlockBudgetView(await getCurrentAccountId());

  return (
    <section id="community-unlock-budget" className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Coins size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            社区按需解锁预算
          </h2>
          <p className="panel-note">
            默认关闭自动积分解锁（仅免费延迟取链）；开启后受单次与单作品双上限约束，且社区死链自动启用 24 小时防复试保护，防止重复扣分与无效重试
          </p>
        </div>
      </div>
      <CommunityUnlockBudgetForm initialConfig={budgetView} />
    </section>
  );
}

async function StrmRootConfigSection() {
  await connection();
  const accountId = await getCurrentAccountId();
  const [status, isOwner] = await Promise.all([
    getStrmRootSettingStatus({ accountId }),
    resolveCurrentIsOwner(),
  ]);
  const pills = [
    status.sentinelHealthy
      ? { label: "挂载健康", tone: "on" as const }
      : { label: "需检查挂载", tone: "warn" as const },
    status.source === "setting"
      ? { label: "自定义目录", tone: "neutral" as const }
      : status.source === "env"
        ? { label: "来自环境变量", tone: "neutral" as const }
        : { label: "默认 /app/strm", tone: "off" as const },
  ];

  return (
    <section id="strm-root" className="panel" style={{ maxWidth: 720 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <FolderOpen size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            本地 STRM 根目录
          </h2>
          <p className="panel-note">
            巡影生成 .strm 文件、NFO 与海报的统一本地落盘位置，保存后全链路即时生效
          </p>
        </div>
      </div>
      <ServiceBlock
        name="STRM 落盘目录"
        pills={pills}
        summary={`当前生效目录为 ${status.strmRoot}；可按你的 Docker 挂载路径自由修改。`}
      >
        <StrmRootConfigForm
          initialStrmRoot={status.strmRoot}
          initialConfiguredRoot={status.configuredRoot}
          initialSource={status.source}
          envDefaultStrmRoot={status.envDefaultStrmRoot}
          initialSentinelHealthy={status.sentinelHealthy}
          initialSentinelMessage={status.sentinelMessage}
          canEdit={!isDemoMode() && isOwner}
        />
      </ServiceBlock>
    </section>
  );
}

async function LlmConfigSection() {
  await connection();
  const accountId = await getCurrentAccountId();
  const repository = getAccountScopedSettings(accountId);
  const baseURL = (await repository.getSetting(LLM_BASE_URL_SETTING_KEY)) ?? "";
  const modelId = (await repository.getSetting(LLM_MODEL_ID_SETTING_KEY)) ?? "";
  const apiKeySet = Boolean((await repository.getSetting(LLM_API_KEY_SETTING_KEY))?.trim());
  // The form shows the DB values; the pill shows what acquisitions will actually use —
  // the worker's own resolver (DB → AGENT_MODEL_* → XIAOMI_MIMO_* → 出厂免费预设).
  const effectiveLlm = await resolveAgentModelConfig(repository);
  // 免费档判定用 spec 的 predicate（生效值逐字 == 出厂预设），不只看 source：
  // 「换回免费模型」把预设写进 DB 后 source 是 "db"，但界面必须回到出厂态
  // （胶囊「Kilo 免费池」、表单预填、无按钮）——spec e2e 第 2 步就断言这个。
  const fromFreePreset = isFreeLlmPreset(effectiveLlm);
  // fromEnv: a non-blank effective value was filled in by env because its DB field is blank.
  // 免费档不算 env 补的（预设是我们写死的）：isEnvBackedValue 对「DB 空 + 预设生效值」
  // 会误报 true，以前免费态胶囊错误地叠「来自环境变量」就是这么来的。
  const llmFromEnv =
    !fromFreePreset &&
    (isEnvBackedValue(baseURL, effectiveLlm.baseURL) ||
      isEnvBackedValue(modelId, effectiveLlm.modelId) ||
      (!apiKeySet && Boolean(effectiveLlm.apiKey?.trim())));
  // Jev lives here, not under 资源提供商: it is not a resource SOURCE, it is a second
  // AI service (with its own key) that assists the main model. One read, one rule:
  // getJevConfig applies DB→env fallback; isJevPrefilterActive is the same go/no-go
  // the worker uses, so the pill cannot drift from what actually runs.
  const jev = await getJevConfig(repository);
  const jevKeyFromEnv = !(await repository.getSetting(JEV_API_KEY_SETTING_KEY))?.trim() && Boolean(jev.apiKey);
  // The input shows THIS account's own override — not the resolved default and not a
  // global value (the facade above would fall back to it). Prefilling either would be
  // typed straight back on the next 保存, freezing that endpoint into the account row
  // and shadowing later global / env JEV_BASE_URL changes; the placeholder already
  // tells the user what blank resolves to.
  const jevBaseUrlOverride = await getJevBaseUrlOverride(accountId);
  const jevGlobalBaseUrl = (await getWorkflowRepository().getSetting(JEV_BASE_URL_SETTING_KEY))?.trim() ?? "";
  const jevBaseUrlFromEnv =
    !jevBaseUrlOverride && isEnvBackedValue(jevGlobalBaseUrl, process.env.JEV_BASE_URL);
  const jevFromEnv = jevKeyFromEnv || jevBaseUrlFromEnv;
  // …and blank resolves to THIS (instance → env → OpenRouter), shown as the placeholder.
  const jevInheritedBaseUrl = await getJevInheritedBaseUrl();
  const jevModel = (await repository.getSetting(JEV_MODEL_SETTING_KEY))?.trim() || null;
  const memoryEnabled = await isAgentMemoryEnabled(getWorkflowRepository(), accountId);
  const globalMemories = await listMemoriesForUi(getWorkflowRepository(), accountId, { scope: "global" });
  const memoryDriveLabel = await driveLabelerFor(getWorkflowRepository(), accountId);
  const memoryNow = new Date();
  const memoryStats = await memoryStatsForUi(getWorkflowRepository(), accountId, memoryNow);

  return (
    <section className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Bot size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            AI 模型
          </h2>
          <p className="panel-note">获取 agent 用的大模型，以及给它当「一秒判断」助手的 Jev</p>
        </div>
      </div>
      <ServiceBlock
        name="主模型"
        pills={llmPills({
          baseURL: effectiveLlm.baseURL ?? "",
          modelId: effectiveLlm.modelId ?? "",
          fromEnv: llmFromEnv,
          fromFreePreset,
        })}
        summary={
          fromFreePreset
            ? "任意 OpenAI 兼容服务；当前用的是内置免费默认值，可直接改成自己的。"
            : "任意 OpenAI 兼容服务；Key 只存你本机。"
        }
        details={
          fromFreePreset ? (
            <p>
              当前生效的内置免费默认值来自 Kilo Code 公共免费模型池：无需注册、不用填
              Key；每小时限 200 次请求，模型为 NVIDIA Nemotron 550B（100 万 token
              上下文）。该池由第三方提供，可能限速或变动，不保证一直可用。清空地址保存即恢复默认。
            </p>
          ) : (
            <p>
              自带你自己的 key——它只存在你这台机器的数据库里，作者看不到。未配置时回落内置免费模型；本地模型
              Key 可留空。留空 API Key 不会改动已保存的值。
            </p>
          )
        }
        headerAction={fromFreePreset ? undefined : <RestoreFreeLlmButton />}
      >
        {/* 出厂态表单预填：DB 空时展示预设的真实值（可改）。只在免费档预填 ——
            env 层在供值时（DB 空、source=env）保持显示 DB 空值，预填会把预设冻进
            账号行、盖掉 env 层（同下方 Jev override 不预填继承值的理由）。
            key 绑定服务端初始值：保存/「换回免费模型」后的 router.refresh() 会让
            useState 的旧值让位给服务端真相 —— 否则点完换回按钮表单还留着旧服务地址，
            用户再点一次保存就把旧配置悄悄写回去了（走查实证过这个陷阱）。输入过程
            不会触发（props 只在 action 成功 + refresh 后才变）。 */}
        <LlmConfigForm
          key={`${fromFreePreset ? FREE_LLM_PRESET.baseURL : baseURL}|${fromFreePreset ? FREE_LLM_PRESET.modelId : modelId}`}
          baseURL={fromFreePreset ? FREE_LLM_PRESET.baseURL : baseURL}
          modelId={fromFreePreset ? FREE_LLM_PRESET.modelId : modelId}
          apiKeySet={apiKeySet}
        />
      </ServiceBlock>
      <ServiceBlock
        name="Jev 候选预筛"
        pills={jevPills({
          apiKeySet: Boolean(jev.apiKey),
          healthy: jev.health === "ok",
          active: isJevPrefilterActive(jev),
          model: jevModel,
          fromEnv: jevFromEnv,
        })}
        summary="搜索结果进 agent 前先剔掉无关候选、标记存疑；每次搜索约 1–3 秒，成本可忽略。未配置时不产生任何调用。"
        details={
          <>
            <p>
              搜索结果进入 agent 之前，先由 Jev（TypeSafe 决策模型）判断每条候选是否指向目标作品——确定无关的直接剔除，拿不准的标记「相关度存疑」交给 agent。
            </p>
            <p>
              Jev API Key 两种来源都可以（模型 jev-latest）：{" "}
              <a href="https://openrouter.ai/typesafe/jev-latest" target="_blank" rel="noopener noreferrer">
                OpenRouter <ExternalLink size={12} style={{ verticalAlign: "-1px" }} />
              </a>{" "}
              或{" "}
              <a href="https://console.typesafe.ai/keys" target="_blank" rel="noopener noreferrer">
                TypeSafe 官方 <ExternalLink size={12} style={{ verticalAlign: "-1px" }} />
              </a>
              。用官方 Key 时把 Base URL 填为 https://api.typesafe.ai/v1/systemone；留空则沿用实例配置的地址（框内灰字，都未配置时为 OpenRouter 的 decisions 端点）。
            </p>
          </>
        }
      >
        <JevPrefilterForm
          baseUrl={jevBaseUrlOverride}
          inheritedBaseUrl={jevInheritedBaseUrl}
          apiKeySet={Boolean(jev.apiKey)}
          enabled={jev.enabled}
          healthy={jev.health === "ok"}
        />
      </ServiceBlock>
      <ServiceBlock
        name="Agent 记忆"
        pills={[memoryEnabled ? { label: "开启", tone: "on" } : { label: "已关闭", tone: "off" }]}
        summary="agent 每次获取或补缺集前先读这部作品的笔记，结束后把搜不到的词、假资源、好用的字幕组记下来。"
        details={
          <p>
            每次获取都从零开始，不记得上一次发生过什么，所以 agent 会把教训写成笔记，比如「带 2025 搜不到，这部 2026 年才开播」。每部作品的笔记在它的详情页，缺集进度下面，记错了可以删。对所有作品都有用的通用经验列在这里。
          </p>
        }
      >
        <AgentMemoryStats stats={memoryStats} enabled={memoryEnabled} now={memoryNow.toISOString()} />
        <AgentMemoryNotes
          address={{ scope: "global" }}
          items={globalMemories.map((m) => toMemoryItem(m, memoryDriveLabel))}
          summaryLabel="查看通用经验（{n} 条）"
          now={memoryNow.toISOString()}
        />
      </ServiceBlock>
    </section>
  );
}

async function TmdbApiKeySection() {
  await connection();
  const repository = getAccountScopedSettings(await getCurrentAccountId());
  const apiKeySet = Boolean((await repository.getSetting(TMDB_API_KEY_SETTING_KEY))?.trim());
  // Mirrors getTmdbAccesses' second layer: no DB key → env TMDB_READ_TOKEN goes direct.
  const envKeySet = Boolean(process.env.TMDB_READ_TOKEN?.trim());

  return (
    <section className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Clapperboard size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            TMDB 元数据
          </h2>
          <p className="panel-note">影视元数据来源</p>
        </div>
      </div>
      <ServiceBlock
        name="TMDB"
        pills={tmdbPills({ userKeySet: apiKeySet, envKeySet })}
        summary="海报、简介、集数的来源；默认走作者代理兜底，填自己的 Token 可直连。"
        details={
          <>
            <p>
              你在页面上看到的电影、剧集海报、简介、集数等数据，都来自 The Movie Database (TMDB)。默认由作者的代理服务兜底（已缓存、开箱即用，无需任何配置）。想更稳定可申请自己的 API Read Token 填入直连你自己的额度；调不通时会自动回退到代理。留空不改动已保存的值。
            </p>
            <p>
              了解 TMDB{" "}
              <a href="https://www.themoviedb.org/" target="_blank" rel="noopener noreferrer">
                官网 <ExternalLink size={12} style={{ verticalAlign: "-1px" }} />
              </a>
              {" · 申请自己的 API Read Token "}
              <a href="https://www.themoviedb.org/settings/api" target="_blank" rel="noopener noreferrer">
                获取方法 <ExternalLink size={12} style={{ verticalAlign: "-1px" }} />
              </a>
            </p>
          </>
        }
      >
        <TmdbApiKeyForm apiKeySet={apiKeySet} />
      </ServiceBlock>
    </section>
  );
}

const PANSOU_SELF_HOST_TUTORIAL_URL =
  "https://github.com/fancydirty/mediary-scout/blob/main/docs/pansou-self-host.md";

const HDHIVE_OAUTH_ERROR_MESSAGES: Record<string, string> = {
  demo_mode: "❌ 演示模式不支持 HDHive OAuth 授权。",
  rehearsal_blocked: "❌ 演练模式已禁用 HDHive OAuth 授权。",
  unauthenticated: "❌ 登录会话已失效，请重新登录后再试。",
  missing_state_cookie: "❌ HDHive OAuth 授权校验失败（缺少状态 Cookie），请重新发起授权。",
  invalid_state_cookie: "❌ HDHive OAuth 授权校验失败（状态签名无效），请重新发起授权。",
  state_expired: "❌ HDHive OAuth 授权已超时，请重新发起授权。",
  state_mismatch: "state_mismatch",
  account_mismatch: "❌ 当前登录账号与发起授权账号不一致，请重新发起授权。",
  provider_denied: "❌ HDHive 授权已被拒绝或取消。",
  missing_code: "❌ HDHive 回调缺少授权码，请重试。",
  token_exchange_failed: "❌ HDHive 授权码换取令牌失败，请检查应用配置或网络后重试。",
};

function resolveHdhiveOauthCallbackNotice(
  status?: string,
  reason?: string,
): string | null {
  const normalizedStatus = status?.trim();
  if (!normalizedStatus) {
    return null;
  }
  if (normalizedStatus === "ok" || normalizedStatus === "success") {
    return "ok";
  }
  if (normalizedStatus === "error" || normalizedStatus === "failed") {
    const normalizedReason = reason?.trim() ?? "";
    return HDHIVE_OAUTH_ERROR_MESSAGES[normalizedReason] ?? "error";
  }
  return null;
}

async function ResourceProviderSection({
  searchParams,
}: {
  searchParams: Promise<{ w?: string; hdhive_oauth?: string; reason?: string }>;
}) {
  await connection();
  const accountId = await getCurrentAccountId();
  const { hdhive_oauth: hdhiveOauthStatus, reason: hdhiveOauthReason } = await searchParams;
  const hdhiveOauthCallbackStatus = resolveHdhiveOauthCallbackNotice(
    hdhiveOauthStatus,
    hdhiveOauthReason,
  );
  const repository = getAccountScopedSettings(accountId);
  const pansouBaseURL = (await repository.getSetting(PANSOU_BASE_URL_SETTING_KEY)) ?? "";
  const pansouHealth = (await repository.getSetting(PANSOU_HEALTH_SETTING_KEY)) ?? "";
  const prowlarrBaseURL = (await repository.getSetting(PROWLARR_BASE_URL_SETTING_KEY)) ?? "";
  const prowlarrApiKeySet = Boolean((await repository.getSetting(PROWLARR_API_KEY_SETTING_KEY))?.trim());
  const haisouApiKeySet = Boolean((await repository.getSetting(HAISOU_API_KEY_SETTING_KEY))?.trim());
  // The form shows DB state; the pill follows what the worker mounts (DB → env).
  const haisouFromEnv = !haisouApiKeySet && Boolean((await getHaisouApiKey(repository))?.trim());
  // The form shows the DB values; the pill follows what the worker mounts
  // (getProwlarrConfig: DB → env PROWLARR_BASE_URL / PROWLARR_API_KEY).
  const prowlarr = await getProwlarrConfig(repository);
  const prowlarrFromEnv =
    (!prowlarrBaseURL.trim() && Boolean(prowlarr.baseURL)) || (!prowlarrApiKeySet && Boolean(prowlarr.apiKey));
  // Prowlarr (磁力/PT) only works for brands that support magnet. Hide it when no
  // connected drive supports it. Shown for legacy/env-only setups (no
  // connected_storages rows) so we never hide it from a working 115.
  const drives = await getAccountConnectedStorages();
  const [nullbrView, xiaoyaView, canManageXiaoya, onlineDocsView, animeSourcesView, hdhiveView, juyingView] = await Promise.all([
    getNullbrConfigView(accountId),
    getXiaoyaConfigView(),
    canAccountManageGlobalXiaoya(accountId),
    getOnlineDocsConfigView(accountId),
    getAnimeSourcesConfigView(accountId),
    getHdhiveConfigView(accountId),
    getJuyingConfigView(accountId),
  ]);
  const showProwlarr = drives.length === 0 || drives.some((drive) => brandSupportsProwlarr(drive.provider));
  const isDesktop = resolveIsDesktop();
  const magnetBrands = brandsSupportingProwlarr().join(" / ");

  return (
    <section className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Radio size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            资源提供商
          </h2>
          <p className="panel-note">
            {showProwlarr
              ? "agent 搜资源的来源；网盘搜索为主，磁力可选加挂，结果合并"
              : "agent 搜资源的来源；已连接的网盘都不支持磁力，Prowlarr 已隐藏"}
          </p>
        </div>
      </div>
      <ServiceBlock
        name="PanSou 网盘搜索"
        pills={pansouPills({
          // The two layers of resolveUserPanSouBaseUrl (DB, then env PANSOU_BASE_URL);
          // both blank → the runtime falls back to the public DEFAULT_PANSOU_BASE_URL.
          dbBaseURL: pansouBaseURL,
          envBaseURL: process.env.PANSOU_BASE_URL?.trim() ?? "",
          health: pansouHealth,
        })}
        summary={
          isDesktop
            ? "未配置时用作者的公共实例，建议自建。"
            : "默认内置、开箱即用；填地址可换成自建或公共实例。"
        }
        details={
          <>
            {isDesktop ? (
              <p>
                桌面端<b>不含</b> PanSou 容器。未在下方配置时，默认指向作者的公共实例（资源有限、偶尔不稳）。想要更丰富的网盘源（尤其 115 分享、4K），建议自建一个配好频道的 PanSou 实例，把地址填在下方。{" "}
                <a href={PANSOU_SELF_HOST_TUTORIAL_URL} target="_blank" rel="noopener noreferrer">
                  查看自建教程 <ExternalLink size={12} style={{ verticalAlign: "-1px" }} />
                </a>
              </p>
            ) : (
              <p>
                PanSou 是默认的网盘资源搜索源（已内置、开箱即用）。docker compose 部署会自动指向自带的 PanSou 容器；想换成别的实例或公共域名时在此手填覆盖。留空则回退到环境变量 / 公共默认实例。
              </p>
            )}
            <p>
              了解 PanSou{" "}
              <a href="https://github.com/fish2018/pansou" target="_blank" rel="noopener noreferrer">
                项目主页 <ExternalLink size={12} style={{ verticalAlign: "-1px" }} />
              </a>
            </p>
          </>
        }
      >
        <PanSouConfigForm baseURL={pansouBaseURL} />
      </ServiceBlock>
      <ServiceBlock
        name="海搜 (haisou)"
        pills={haisouPills({ apiKeySet: haisouApiKeySet || haisouFromEnv, fromEnv: haisouFromEnv })}
        summary="补充源：自有索引（夸克 2.48 亿文件，光鸭/天翼也有量）。走站方官方 API，每天前 100 次免费。"
        details={
          <>
            <p>
              海搜是独立索引的网盘搜索库，和 PanSou 的数据源不重合。这个接入走它挂在 idatariver 上的<b>官方 API</b>（海搜页面底部的「开放接口」就指向那里），不是去爬它的网站——所以只需要一个 API Key，不需要登录账号或粘贴 cookie。
            </p>
            <p>
              <b>每天前 100 次免费</b>，之后阶梯计费（约 $0.0001/次）。按常规用量（每天巡检一两个时间点）够用；如果你把巡检时间点加得很密、或同时追很多部，可能会碰到额度上限。额度用完后这个源会返回「没结果」而不是报错，所以别把它当成 PanSou 的唯一来源。
            </p>
            <p>
              取 Key：{" "}
              <a href="https://www.idatariver.com/zh-cn/console/apikeys" target="_blank" rel="noopener noreferrer">
                idatariver 控制台 → API Keys <ExternalLink size={12} style={{ verticalAlign: "-1px" }} />
              </a>
              {" "}（注册免费，选中 haisou API 项目即可）
            </p>
          </>
        }
      >
        <HaisouConfigForm apiKeySet={haisouApiKeySet} />
      </ServiceBlock>
      {showProwlarr ? (
        <ServiceBlock
          name="Prowlarr 磁力 / PT"
          pills={prowlarrPills({
            baseURL: prowlarr.baseURL ?? "",
            apiKeySet: Boolean(prowlarr.apiKey),
            fromEnv: prowlarrFromEnv,
          })}
          summary={`把你的种子站聚合成一个 API，磁力靠秒传瞬时落盘；仅对支持磁力的盘生效（${magnetBrands}）。`}
          details={
            <>
              <p>
                Prowlarr 是索引器聚合器：用它把你的公共/私有种子站统一成一个 API，agent 搜资源时会把 Prowlarr 的磁力和网盘搜索结果合并判断。磁力靠网盘秒传（哈希匹配）瞬时转存。不填则只用内置网盘搜索。留空 API Key 不改动已保存的值。
              </p>
              <p>
                了解 Prowlarr{" "}
                <a href="https://prowlarr.com/" target="_blank" rel="noopener noreferrer">
                  官网 <ExternalLink size={12} style={{ verticalAlign: "-1px" }} />
                </a>
              </p>
            </>
          }
        >
          <ProwlarrConfigForm baseURL={prowlarrBaseURL} apiKeySet={prowlarrApiKeySet} />
        </ServiceBlock>
      ) : null}
      <ServiceBlock
        name="Nullbr 资源库"
        pills={nullbrPills({
          appIdSet: nullbrView.appIdSet,
          apiKeySet: nullbrView.apiKeySet,
          fromEnv: nullbrView.fromEnv,
        })}
        summary="按 TMDB 编号直查或关键词搜索 115 分享与磁力资源；仅在已连接 115 或支持磁力的网盘时参与检索。"
        details={
          <p>
            Nullbr 提供稳定的结构化影视分享与磁力检索接口，需同时填写 App ID 与 API Key。优先按作品 TMDB ID 精确查询并自动筛选对应季，无精确匹配时自动回退关键词搜索。服务地址留空则使用官方默认地址或环境变量配置。
          </p>
        }
      >
        <NullbrConfigForm
          appIdSet={nullbrView.appIdSet}
          apiKeySet={nullbrView.apiKeySet}
          initialBaseUrl={nullbrView.dbBaseUrl}
        />
      </ServiceBlock>
      <ServiceBlock
        name="小雅离线索引库"
        pills={xiaoyaPills({
          enabled: xiaoyaView.enabled,
          lastResult: xiaoyaView.status.lastResult,
          mountCount: xiaoyaView.status.mountCount,
          entryCount: xiaoyaView.status.entryCount,
          fromEnv: xiaoyaView.fromEnv,
        })}
        summary="实例级共享离线索引：流式增量拉取公开索引与挂载表并写入本地数据库，支持 115、夸克、123 分享链毫秒级匹配。"
        details={
          <p>
            开启后后台会按设定周期基于 ETag 增量同步索引清单（仅在远端更新时写入数据库，默认地址为 https://ailg.ggbond.org，留空可回退环境变量或默认地址）。检索时优先结合豆瓣映射与归一化片名匹配。此项为全实例共享配置，仅站主或单用户模式管理员可修改与触发手动同步。
          </p>
        }
      >
        <XiaoyaConfigForm
          initialEnabled={xiaoyaView.enabled}
          initialBaseUrl={xiaoyaView.dbBaseUrl}
          initialSyncIntervalHours={xiaoyaView.syncIntervalHours}
          initialStatus={xiaoyaView.status}
          canEdit={!isDemoMode() && canManageXiaoya}
        />
      </ServiceBlock>
      <ServiceBlock
        name="在线文档共享源"
        pills={onlineDocsPills({
          totalCount: onlineDocsView.sources.length,
          enabledCount: onlineDocsView.sources.filter((item) => item.enabled).length,
        })}
        summary="直接解析腾讯文档与金山文档公开共享表格中的网盘分享与提取码，可为每份表格单独限定生效网盘。"
        details={
          <p>
            支持添加多个腾讯文档（docs.qq.com）或金山文档（kdocs.cn）公开只读表格链接。检索时会在内存中短时缓存表格行，匹配片名及别名后提取分享链接与独立提取码，并仅输出命中该文档所选网盘且当前账号已连接网盘的候选资源。
          </p>
        }
      >
        <OnlineDocsConfigForm initialSources={onlineDocsView.sources} />
      </ServiceBlock>
      <ServiceBlock
        name="动漫专源（AnimeGarden + Mikan）"
        pills={animeSourcesPills({
          enabled: animeSourcesView.enabled,
          fromEnv: animeSourcesView.fromEnv,
        })}
        summary="专为新番与动画设计的双源磁力聚合；仅在作品类型为动漫且已连接支持磁力的网盘（115 / 123 / 光鸭）时触发。"
        details={
          <p>
            开启后，遇到动漫类任务时同步请求 AnimeGarden 接口与蜜柑计划（Mikan）RSS 并按哈希去重合并。普通电影、剧集或未连接磁力网盘时不会发出任何请求。两个服务地址均可留空以沿用官方默认地址或环境变量。
          </p>
        }
      >
        <AnimeSourcesConfigForm
          initialEnabled={animeSourcesView.enabled}
          initialAnimeGardenBaseUrl={animeSourcesView.dbAnimeGardenBaseUrl}
          initialMikanBaseUrl={animeSourcesView.dbMikanBaseUrl}
        />
      </ServiceBlock>
      <ServiceBlock
        name="HDHive（影巢）"
        pills={hdhivePills({
          enabled: hdhiveView.enabled,
          authMode: hdhiveView.authMode,
          tokenValid: hdhiveView.tokenValid,
          fromEnv: hdhiveView.fromEnv,
        })}
        summary="社区影巢 OpenAPI 资源源：支持自有应用、OAuth 中转或手动令牌，按需延迟取链与可控积分解锁。"
        details={
          <p>
            开启后可在搜索资源时从 HDHive（影巢）检索网盘分享。支持自有 OpenAPI 应用、自定义 OAuth Broker 中转与手动导入 Token 三种互不冲突的接入模式；付费积分资源默认绝不自动扣分，需在「获取偏好 → 社区按需解锁预算」中主动开启并设置预算上限。
          </p>
        }
      >
        <HdhiveConfigForm
          initialEnabled={hdhiveView.enabled}
          initialAuthMode={hdhiveView.authMode}
          initialBaseUrl={hdhiveView.dbBaseUrl}
          initialClientId={hdhiveView.clientId}
          clientSecretSet={hdhiveView.clientSecretSet}
          apiKeySet={hdhiveView.apiKeySet}
          initialOauthBrokerUrl={hdhiveView.oauthBrokerUrl}
          oauthBrokerSecretSet={hdhiveView.oauthBrokerSecretSet}
          accessTokenSet={hdhiveView.accessTokenSet}
          refreshTokenSet={hdhiveView.refreshTokenSet}
          tokenExpiresAt={hdhiveView.tokenExpiresAt}
          oauthCallbackStatus={hdhiveOauthCallbackStatus}
        />
      </ServiceBlock>
      <ServiceBlock
        name="聚影（JuYing）"
        pills={juyingPills({
          enabled: juyingView.enabled,
          baseUrl: juyingView.baseUrl,
          username: juyingView.username,
          passwordSet: juyingView.passwordSet,
          fromEnv: juyingView.fromEnv,
        })}
        summary="聚影站点 WebAPI 资源源：使用站内账号密码维持登录会话，按片名与 TMDB 编号检索网盘分享。"
        details={
          <p>
            开启后搜索流程会自动登录你配置好的聚影站点并拉取网盘分享；密码仅保存在服务端，界面绝不回显明文。按需取链策略与 24 小时社区死链防复试保护均受「获取偏好 → 社区按需解锁预算」统一控制。
          </p>
        }
      >
        <JuyingConfigForm
          initialEnabled={juyingView.enabled}
          initialBaseUrl={juyingView.dbBaseUrl}
          initialUsername={juyingView.username}
          passwordSet={juyingView.passwordSet}
        />
      </ServiceBlock>
      <CloudProtectedSourcesBlocks />
    </section>
  );
}

async function CloudProtectedSourcesBlocks() {
  await connection();
  const accountId = await getCurrentAccountId();
  const scoped = getAccountScopedSettings(accountId);
  const [{ config: solverCfg, fromEnv: solverFromEnv }, sites] = await Promise.all([
    resolveCloudSolverConfig(scoped),
    getProtectedSitesView(scoped),
  ]);
  const solverView = toCloudSolverConfigView(solverCfg, solverFromEnv);

  return (
    <>
      <ServiceBlock
        name="云端过盾与人机验证服务"
        pills={cloudSolverPills({
          turnstileEnabled: solverView.turnstileEnabled,
          turnstileConfigured: Boolean(
            solverView.turnstileEndpoint ||
              solverView.manualTurnstileTokenSet ||
              solverView.turnstileMode === "capsolver" ||
              solverView.turnstileMode === "yescaptcha" ||
              solverView.turnstileMode === "twocaptcha",
          ),
          pageSolverEnabled: solverView.pageSolverEnabled,
          pageSolverConfigured: Boolean(solverView.pageSolverEndpoint),
          fromEnv: solverView.fromEnv,
        })}
        summary="纯 HTTP 调用外部 Turnstile 求解服务、Cloudflare 令牌或云浏览器（FlareSolverr / Byparr / Browserless），容器内零无头浏览器。"
        details={
          <p>
            开启下方 SeedHub、HDHaven、Dian115、片库（Pianku）或蜗牛（Woniu）时，所有验证令牌和质询页均会按配置转发至这里的外部云端服务。
          </p>
        }
      >
        <CloudSolverConfigForm initialView={solverView} />
      </ServiceBlock>
      <ServiceBlock
        name="SeedHub"
        pills={protectedSitePills({
          enabled: sites.seedhub.enabled,
          configured: Boolean(sites.seedhub.baseUrl),
          tag: "磁力 / 网盘",
        })}
        summary="直连优先、遇 Cloudflare 质询自动转发云浏览器 / FlareSolverr 过盾，解析磁力与网盘直链。"
      >
        <ProtectedSiteConfigForm
          site="seedhub"
          label="SeedHub"
          initialEnabled={sites.seedhub.enabled}
          initialBaseUrl={sites.seedhub.baseUrl}
          defaultBaseUrl="https://www.seedhub.cc"
          initialResultLimit={sites.seedhub.resultLimit}
          initialTimeoutSeconds={sites.seedhub.timeoutSeconds}
        />
      </ServiceBlock>
      <ServiceBlock
        name="HDHaven"
        pills={protectedSitePills({
          enabled: sites.hdhaven.enabled,
          configured: Boolean(sites.hdhaven.username && sites.hdhaven.passwordSet),
          tag: "Turnstile / 积分解锁",
        })}
        summary="通过外部 Turnstile 服务完成登录鉴权，按 TMDB 编号检索网盘分享与原生磁力，复用统一积分解锁预算账本。"
      >
        <ProtectedSiteConfigForm
          site="hdhaven"
          label="HDHaven"
          initialEnabled={sites.hdhaven.enabled}
          initialBaseUrl={sites.hdhaven.baseUrl}
          defaultBaseUrl="https://hdhaven.com"
          initialUsername={sites.hdhaven.username}
          passwordSet={sites.hdhaven.passwordSet}
          initialMagnetEnabled={sites.hdhaven.magnetEnabled}
          initialResultLimit={sites.hdhaven.resultLimit}
          initialTimeoutSeconds={sites.hdhaven.timeoutSeconds}
        />
      </ServiceBlock>
      <ServiceBlock
        name="Dian115"
        pills={protectedSitePills({
          enabled: sites.dian115.enabled,
          configured: Boolean(sites.dian115.email && sites.dian115.passwordSet),
          tag: "115 / Turnstile",
        })}
        summary="使用纯 Node.js P-256 ECDSA 浏览器证明签名 + 外部 Turnstile 令牌登录与解锁 115 资源。"
      >
        <ProtectedSiteConfigForm
          site="dian115"
          label="Dian115"
          initialEnabled={sites.dian115.enabled}
          initialBaseUrl={sites.dian115.baseUrl}
          defaultBaseUrl="https://m.dian115.com"
          initialEmail={sites.dian115.email}
          passwordSet={sites.dian115.passwordSet}
          initialResultLimit={sites.dian115.resultLimit}
          initialTimeoutSeconds={sites.dian115.timeoutSeconds}
        />
      </ServiceBlock>
      <ServiceBlock
        name="片库（Pianku）"
        pills={protectedSitePills({
          enabled: sites.pianku.enabled,
          configured: Boolean(sites.pianku.baseUrl),
          tag: "SSE / Turnstile",
        })}
        summary="检索影片后通过外部 Turnstile 门控获取 SSE 资源流，并自动解析跳转直链。"
      >
        <ProtectedSiteConfigForm
          site="pianku"
          label="片库（Pianku）"
          initialEnabled={sites.pianku.enabled}
          initialBaseUrl={sites.pianku.baseUrl}
          defaultBaseUrl="https://4k.pianku.online"
          initialResultLimit={sites.pianku.resultLimit}
          initialTimeoutSeconds={sites.pianku.timeoutSeconds}
        />
      </ServiceBlock>
      <ServiceBlock
        name="蜗牛（Woniu）"
        pills={protectedSitePills({
          enabled: sites.woniu.enabled,
          configured: Boolean(sites.woniu.username && sites.woniu.passwordSet),
          tag: "账号登录 / 多盘",
        })}
        summary="使用蜗牛账号维护登录态并内置频控中间页重试保护，检索高清与原盘网盘分享直链。"
      >
        <ProtectedSiteConfigForm
          site="woniu"
          label="蜗牛（Woniu）"
          initialEnabled={sites.woniu.enabled}
          initialBaseUrl={sites.woniu.baseUrl}
          defaultBaseUrl="https://www.wn4k.com"
          initialUsername={sites.woniu.username}
          passwordSet={sites.woniu.passwordSet}
          initialResultLimit={sites.woniu.resultLimit}
          initialTimeoutSeconds={sites.woniu.timeoutSeconds}
        />
      </ServiceBlock>
    </>
  );
}

async function SubtitleSourceSection() {
  await connection();
  const repository = getAccountScopedSettings(await getCurrentAccountId());
  const tokenSet = Boolean((await repository.getSetting(ASSRT_TOKEN_SETTING_KEY))?.trim());

  return (
    <section className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Subtitles size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            字幕来源
          </h2>
          <p className="panel-note">外挂中文字幕自动补全</p>
        </div>
      </div>
      <ServiceBlock
        name="assrt.net 字幕"
        pills={assrtPills({ tokenSet })}
        summary="非国产内容自动补外挂中文字幕；需网盘支持外链离线（115 / 光鸭 / 123）。"
        details={
          <>
            <p>
              外挂中文字幕来源：assrt.net（伪射手）有免费官方 API，agent 获取非国产剧集/电影时会自动搜字幕候选并挑合适的落盘到视频旁。需网盘支持外链离线落盘（115 / 光鸭 / 123 支持，123 会占用该账号的离线下载额度；夸克、UC、天翼没有可用的离线接口，不触发）。免费申请 Token，留空则该功能完全不启用。国产内容原生中文对白，不需要此功能。
            </p>
            <p>
              了解 assrt.net{" "}
              <a href="https://assrt.net" target="_blank" rel="noopener noreferrer">
                官网 <ExternalLink size={12} style={{ verticalAlign: "-1px" }} />
              </a>
              {" · 免费申请 Token "}
              <a href="https://secure.assrt.net/user/register.xml" target="_blank" rel="noopener noreferrer">
                注册页面 <ExternalLink size={12} style={{ verticalAlign: "-1px" }} />
              </a>
            </p>
          </>
        }
      >
        <AssrtTokenForm tokenSet={tokenSet} />
      </ServiceBlock>
    </section>
  );
}

/** 品牌显示名直读 workflow 注册表(单一事实源,与 workspace-switcher 一致),
 *  未注册品牌兜底显示原始 provider 串。盘卡与解绑确认共用。 */
function providerLabel(provider: string): string {
  return isRegisteredStorageProvider(provider) ? getStorageBrand(provider).label : provider;
}

async function Pan115Section() {
  await connection();
  const status = await getPan115ConnectionStatus();
  const drives = await getAccountConnectedStorages({ includeSpace: true });

  return (
    <section className="panel" style={{ maxWidth: 720 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Cable size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            网盘连接
          </h2>
          <p className="panel-note">多块网盘统一协作：根据资源画质与剩余空间自动入库，单盘能收齐绝不拆盘</p>
        </div>
        {(() => {
          // #93: derive the header badge from ALL drives — 115-only status made
          // a 光鸭/夸克-only user read a permanent misleading 未连接.
          const badge = driveConnectionBadge({ envConnected: status.connected && status.source === "env", drives });
          return (
            <span className={`hub-badge tone-${badge.tone}`}>
              {badge.tone === "green" ? (
                <ShieldCheck size={12} aria-hidden />
              ) : (
                <TriangleAlert size={12} aria-hidden />
              )}
              {badge.label}
            </span>
          );
        })()}
      </div>

      {drives.length === 0 ? (
        <p className="qr-hint">还没有连接任何网盘，选择下方品牌完成连接后即可开始获取资源。</p>
      ) : null}

      {drives.length > 0 ? (
        <div className="drive-grid">
          {drives.map((drive) => {
            const frozen = drive.status === "frozen";
            const ready = !frozen && drive.provisioned;
            const spaceSummary = formatDriveSpaceSummary(drive.space);
            let dotTitle = "目录待建";
            let dotAriaLabel = "目录待建";
            if (frozen) {
              dotTitle = "凭证已失效，重新绑定同一账号即可恢复";
              dotAriaLabel = "掉线";
            } else if (ready) {
              dotTitle = "目录已就绪";
              dotAriaLabel = "就绪";
            }
            let statusMetaNode = <span>就绪</span>;
            if (frozen) {
              statusMetaNode = <span className="tone-amber-text">掉线 · 重新绑定即恢复</span>;
            } else if (!drive.provisioned) {
              statusMetaNode = <span className="tone-amber-text">目录待建</span>;
            } else if (drive.connectedAt) {
              statusMetaNode = <span>{drive.connectedAt.slice(0, 10)} 连接</span>;
            }
            return (
              <div key={drive.id} className={`drive-card${frozen ? " is-frozen" : ""}`}>
                <div className="drive-card-head">
                  {isRegisteredStorageProvider(drive.provider) ? (
                    // 已注册品牌必有 svg(workspace-switcher 同款资产)
                    // eslint-disable-next-line @next/next/no-img-element
                    <img className="drive-card-icon" src={`/brands/${drive.provider}.svg`} alt="" width={26} height={26} />
                  ) : (
                    // 未注册品牌:中性方形占位(与右侧状态圆点区分形状,避免双点误读)
                    <span className="drive-card-icon-fallback" aria-hidden />
                  )}
                  <span className="drive-card-name">{providerLabel(drive.provider)}</span>
                  <span
                    className={`drive-dot ${ready ? "green" : "amber"}`}
                    role="img"
                    title={dotTitle}
                    aria-label={dotAriaLabel}
                  />
                </div>
                <div className="drive-card-uid" title={drive.providerUid}>
                  {maskProviderUid(drive.providerUid)}
                </div>
                <div className="drive-card-meta">
                  {statusMetaNode}
                  <span> · </span>
                  <span className={spaceSummary.overQuota ? "tone-amber-text" : undefined}>
                    {spaceSummary.badgeText}
                  </span>
                </div>
                <div className="drive-card-actions">
                  <TestConnectionButton storageId={drive.id} />
                  <UnbindStorageButton storageId={drive.id} label={providerLabel(drive.provider)} />
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      <p className="panel-note drive-add-heading">
        {drives.length > 0 ? "添加网盘 · 选择品牌开始连接" : "添加你的第一块网盘"}
        {drives.length > 0 ? (
          <span className="drive-add-hint">不同账号即新增一块可用网盘；绑已连的同一账号会自动刷新登录</span>
        ) : null}
      </p>
      <AddDriveBrandTabs defaultBrand={drives.length > 0 ? null : "pan115"} />

      <p className="panel-note drive-risk-note">
        <TriangleAlert size={12} aria-hidden style={{ verticalAlign: "-2px", marginRight: 4 }} />
        同一网盘账号勿在多个账号或多个实例绑定，易触发风控；每个网盘账号在本实例内只能归属一个用户。
      </p>
    </section>
  );
}

async function DailySweepSection() {
  await connection();
  const repository = getWorkflowRepository();
  const times = await getDailySweepTimes(repository);
  const concurrency = await getPatrolConcurrency(repository);
  const lastSweepAt = await repository.getSetting(LAST_SWEEP_COMPLETED_AT_SETTING_KEY);
  const { hhmm } = beijingDateTime();

  const nextSlot = times.find((slot) => slot > hhmm) ?? times[0]!;
  // 坏 ISO 串（手改/旧版遗留）会让 format() 抛 RangeError 炸掉整页 SSR——先验有效性。
  const lastSweepDate = lastSweepAt ? new Date(lastSweepAt) : null;
  const lastLabel =
    lastSweepDate && Number.isFinite(lastSweepDate.getTime())
      ? new Intl.DateTimeFormat("zh-CN", {
          timeZone: "Asia/Shanghai",
          month: "numeric",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        }).format(lastSweepDate)
      : "尚未巡检";

  return (
    <section className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <CalendarClock size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            每日定时巡检
          </h2>
          <p className="panel-note">在这些时间点自动追更：检查已追踪剧集，获取新播出或仍缺失的集数</p>
        </div>
      </div>
      <DailySweepForm initial={times} max={MAX_DAILY_SWEEP_TIMES} />
      <PatrolConcurrencyForm initial={concurrency} max={MAX_PATROL_CONCURRENCY} />
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 16,
          marginTop: 16,
          paddingTop: 14,
          borderTop: "1px solid #2a2a2a",
          flexWrap: "wrap",
        }}
      >
        <PatrolNowButton />
        <span className="push-help" style={{ marginLeft: "auto" }}>
          上次巡检 {lastLabel} · 下次巡检 {nextSlot}
        </span>
      </div>
    </section>
  );
}

async function PushNotificationSection() {
  await connection();
  const repository = getAccountScopedSettings(await getCurrentAccountId());

  // Only whether each channel is configured — the plaintext key is never sent
  // to the client.
  const configured: Record<string, boolean> = {};
  for (const key of ["bark", "serverchan", "wecom", "webhook"]) {
    const value = await repository.getSetting(`push_${key}`);
    configured[key] = Boolean(value && value.trim());
  }

  return (
    <section className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Bell size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            推送通知
          </h2>
          <p className="panel-note">配置推送渠道后，每日定时巡检完成时会自动推送更新播报</p>
        </div>
      </div>

      <PushNotificationForm configured={configured} />
    </section>
  );
}

async function MediaServerRefreshSection() {
  await connection();
  if (!(await resolveCurrentIsOwner())) return null;
  const repository = getAccountScopedSettings(await getCurrentAccountId());
  const [embyUrl, embyKey, jellyfinUrl, jellyfinKey, plexUrl, plexToken, webhookUrl, delayRaw] =
    await Promise.all([
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.embyUrl),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.embyApiKey),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.jellyfinUrl),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.jellyfinApiKey),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.plexUrl),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.plexToken),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.webhookUrl),
      repository.getSetting(MEDIA_SERVER_SETTING_KEYS.delaySeconds),
    ]);

  return (
    <section className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <RefreshCw size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            影视服务器入库刷新
          </h2>
          <p className="panel-note">
            新视频落盘后自动触发媒体库扫描（通过 CloudDrive2 / OpenList / rclone 挂载网盘时无需手动扫库）
          </p>
        </div>
      </div>
      <MediaServerRefreshForm
        initial={{
          embyUrl: embyUrl ?? "",
          embyKeySet: Boolean(embyKey?.trim()),
          jellyfinUrl: jellyfinUrl ?? "",
          jellyfinKeySet: Boolean(jellyfinKey?.trim()),
          plexUrl: plexUrl ?? "",
          plexTokenSet: Boolean(plexToken?.trim()),
          webhookSet: Boolean(webhookUrl?.trim()),
          delaySeconds: parseMediaServerDelaySeconds(delayRaw),
        }}
      />
    </section>
  );
}

async function MessagingSection() {
  await connection();
  const accountId = await getCurrentAccountId();
  const repository = getWorkflowRepository();
  const [connections, storages] = await Promise.all([
    readMessagingConnections(accountId, repository), repository.listConnectedStorages(accountId),
  ]);
  const health = getMessagingConnectionHealthList(accountId);
  return (
    <section className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header"><div>
        <h2 className="panel-title">消息机器人</h2>
        <p className="panel-note">通过本人私聊搜片、转存、查询和停止任务。开启前填写平台凭证与本人标识。</p>
      </div></div>
      <MessagingSettingsForm
        initial={messagingConnectionViews(connections)}
        storages={storages.filter((s) => s.status === "active").map((s) => ({ id: s.id, label: s.label ?? s.provider }))}
        health={health}
      />
    </section>
  );
}

async function DoubanWishSection() {
  await connection();
  const accountId = await getCurrentAccountId();
  if (accountId === UNAUTHENTICATED_ACCOUNT_ID) return null;
  const repository = getWorkflowRepository();
  const [config, storages, items] = await Promise.all([
    getDoubanWishConfigView(accountId),
    repository.listConnectedStorages(accountId),
    listDoubanSyncItemsForAccount(accountId, { limit: 100 }),
  ]);

  return (
    <section id="douban-wish" className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Bookmark size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            豆瓣「想看」自动同步
          </h2>
          <p className="panel-note">
            定时抓取豆瓣想看片单，经三级 TMDB 匹配与全盘查重后自动入队或预定未上映影视
          </p>
        </div>
        <span
          className={`hub-badge ${
            config.authExpired
              ? "tone-amber"
              : config.lastStatus === "blocked" || config.lastStatus === "error"
                ? "tone-red"
                : config.enabled
                  ? "tone-green"
                  : "tone-muted"
          }`}
        >
          {config.authExpired
            ? "登录已失效"
            : config.lastStatus === "blocked"
              ? "风控冷却中"
              : config.lastStatus === "error"
                ? "上次同步出错"
                : config.enabled
                  ? "已开启自动同步"
                  : "未开启"}
        </span>
      </div>
      <DoubanWishSettings
        initialConfig={config}
        initialItems={items}
        storages={storages
          .filter((s) => s.status === "active")
          .map((s) => ({ id: s.id, label: s.label ?? providerLabel(s.provider) }))}
      />
    </section>
  );
}

async function CheckinCenterSection() {
  await connection();
  const accountId = await getCurrentAccountId();
  if (accountId === UNAUTHENTICATED_ACCOUNT_ID || isDemoMode()) return null;
  const overview = await getCheckinOverviewForAccount(accountId, { days: 14 });
  return <CheckinCenterPanel initialOverview={overview} />;
}

async function Pan115LifeSection() {
  await connection();
  const accountId = await getCurrentAccountId();
  if (accountId === UNAUTHENTICATED_ACCOUNT_ID || isDemoMode()) return null;
  const overview = await getPan115LifeOverviewForAccount(accountId);
  return <Pan115LifePanel initialOverview={overview} />;
}

async function MediaServerAuditSection() {
  await connection();
  if (!(await resolveCurrentIsOwner()) || isDemoMode()) return null;
  const accountId = await getCurrentAccountId();
  if (accountId === UNAUTHENTICATED_ACCOUNT_ID) return null;
  const overview = await getMediaServerAuditOverview(accountId);
  return <MediaServerAuditPanel initialOverview={overview} />;
}
