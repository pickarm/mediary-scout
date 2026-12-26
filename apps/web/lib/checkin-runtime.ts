import {
  InMemoryCheckinStore,
  PostgresCheckinStore,
  confirmManualChannelCheckin,
  executeChannelCheckin,
  type CheckinFetchFn,
  type CheckinStore,
  type ExecuteChannelCheckinResult,
} from "@media-track/workflow/checkin";
import {
  PAN115_CHECKIN_RISK_REASON,
  SAFE_AUTO_CHECKIN_CHANNEL_IDS,
  computeStaggeredMinuteOfDay,
  containsMaskedPlaceholder,
  formatDateKeyInTimeZone,
  getMinuteOfDayInTimeZone,
  isCheckinSuccessStatus,
  maskCheckinSecret,
  normalizeCheckinScheduleConfig,
  normalizeCheckinTimeZone,
  parseCheckinScheduleSetting,
  parseQuarkCheckinInput,
  redactCheckinText,
  type CheckinCalendarView,
  type CheckinChannelId,
  type CheckinScheduleConfig,
  type QuarkCheckinParams,
  type SafeAutoCheckinChannelId,
} from "@media-track/workflow/checkin-config";
import type { HdhiveFetchFn, JuyingFetchFn } from "@media-track/workflow/community";
import { getLibraryDatabasePool } from "./library-database";
import { isUpdateHoldActive } from "./update-hold";

export const CHECKIN_CONFIG_JSON_SETTING_KEY = "checkin_config_json";
export const QUARK_CHECKIN_KPS_SETTING_KEY = "quark_checkin_kps";
export const QUARK_CHECKIN_SIGN_SETTING_KEY = "quark_checkin_sign";
export const QUARK_CHECKIN_VCODE_SETTING_KEY = "quark_checkin_vcode";
export const QUARK_CHECKIN_FR_SETTING_KEY = "quark_checkin_fr";

const DEFAULT_FALLBACK_ACCOUNT_ID = "acct_default";
const DEFAULT_INTER_CHANNEL_DELAY_MS = 1_500;
const VALID_QUARK_FR_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const FORBIDDEN_QUARK_PARAM_CHAR_RE = /[\s\x00-\x1f\x7f]/;

export interface SettingsReader {
  getSetting(key: string): Promise<string | null>;
  getOwnSetting?: (key: string) => Promise<string | null>;
}

export interface QuarkCredentialStatus {
  configured: boolean;
  fr: string;
  kps: string | null;
  sign: string | null;
  vcode: string | null;
}

export interface CheckinOverviewData {
  config: CheckinScheduleConfig;
  quarkCredentialStatus: QuarkCredentialStatus;
  calendar: CheckinCalendarView;
  rehearsalMode: boolean;
}

export interface SaveCheckinSettingsInput {
  config?: Partial<CheckinScheduleConfig>;
  quarkPasteUrl?: string;
  quarkKps?: string;
  quarkSign?: string;
  quarkVcode?: string;
  quarkFr?: string;
  clearQuarkParams?: boolean;
}

export interface RunCheckinOverviewResult {
  ok: boolean;
  blockedByRiskPolicy?: boolean;
  message: string;
  results: ExecuteChannelCheckinResult[];
  overview: CheckinOverviewData;
}

interface RawQuarkParams {
  kps: string;
  sign: string;
  vcode: string;
  fr: string;
}

let sharedPostgresCheckinStore: PostgresCheckinStore | null = null;
let sharedInMemoryCheckinStore: InMemoryCheckinStore | null = null;

function isRehearsalEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEDIA_TRACK_REHEARSAL === "1";
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function getScopedReaderForAccount(accountId: string): Promise<SettingsReader> {
  const { getAccountScopedSettings } = await import("./workflow-runtime");
  return getAccountScopedSettings(accountId);
}

function createDefaultAccountSettingWriter(): (
  accountId: string,
  key: string,
  value: string,
) => Promise<void> {
  let repoPromise: Promise<{
    setAccountSetting(accountId: string, key: string, value: string): Promise<void>;
  }> | null = null;
  return async (accountId, key, value) => {
    if (!repoPromise) {
      repoPromise = import("./workflow-runtime").then((mod) => mod.getWorkflowRepository());
    }
    const repo = await repoPromise;
    await repo.setAccountSetting(accountId, key, value);
  };
}

async function readQuarkParamsRaw(
  settings: SettingsReader,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RawQuarkParams> {
  const [dbKps, dbSign, dbVcode, dbFr] = await Promise.all([
    settings.getSetting(QUARK_CHECKIN_KPS_SETTING_KEY),
    settings.getSetting(QUARK_CHECKIN_SIGN_SETTING_KEY),
    settings.getSetting(QUARK_CHECKIN_VCODE_SETTING_KEY),
    settings.getSetting(QUARK_CHECKIN_FR_SETTING_KEY),
  ]);

  const rehearsal = isRehearsalEnv(env);
  const kps = (dbKps?.trim() ?? "") || (rehearsal ? "" : (env.QUARK_CHECKIN_KPS?.trim() ?? ""));
  const sign =
    (dbSign?.trim() ?? "") || (rehearsal ? "" : (env.QUARK_CHECKIN_SIGN?.trim() ?? ""));
  const vcode =
    (dbVcode?.trim() ?? "") || (rehearsal ? "" : (env.QUARK_CHECKIN_VCODE?.trim() ?? ""));
  const rawFr = (dbFr?.trim() ?? "") || (rehearsal ? "" : (env.QUARK_CHECKIN_FR?.trim() ?? ""));
  const fr = VALID_QUARK_FR_RE.test(rawFr) ? rawFr : "pc";

  return { kps, sign, vcode, fr };
}

function toQuarkCredentialStatus(raw: RawQuarkParams): QuarkCredentialStatus {
  const configured = Boolean(raw.kps && raw.sign && raw.vcode);
  return {
    configured,
    fr: raw.fr || "pc",
    kps: maskCheckinSecret(raw.kps),
    sign: maskCheckinSecret(raw.sign),
    vcode: maskCheckinSecret(raw.vcode),
  };
}

/**
 * 获取签到日志仓储。
 * 优先复用 `getLibraryDatabasePool()` 构造 `PostgresCheckinStore`；
 * 未配置 PostgreSQL 时回退进程内单例 `InMemoryCheckinStore`。
 */
export function getCheckinStore(): CheckinStore {
  try {
    const pool = getLibraryDatabasePool();
    if (!sharedPostgresCheckinStore) {
      sharedPostgresCheckinStore = new PostgresCheckinStore(pool);
    }
    return sharedPostgresCheckinStore;
  } catch {
    if (!sharedInMemoryCheckinStore) {
      sharedInMemoryCheckinStore = new InMemoryCheckinStore();
    }
    return sharedInMemoryCheckinStore;
  }
}

/** 仅供单元测试重置存储单例。 */
export function __resetCheckinStoreForTests(): void {
  sharedPostgresCheckinStore = null;
  sharedInMemoryCheckinStore = null;
}

/**
 * 读取指定账号（或环境变量回退）的夸克签到参数脱敏状态，绝不回传明文。
 * 演练模式（MEDIA_TRACK_REHEARSAL=1）下自动阻断环境变量回退。
 */
export async function getQuarkCredentialStatusForAccount(
  settings?: SettingsReader,
): Promise<QuarkCredentialStatus> {
  const reader = settings ?? (await getScopedReaderForAccount(DEFAULT_FALLBACK_ACCOUNT_ID));
  const raw = await readQuarkParamsRaw(reader);
  return toQuarkCredentialStatus(raw);
}

/**
 * 读取账号级自动签到总览（配置 + 夸克脱敏凭证状态 + 7~14 天打卡日历）。
 */
export async function getCheckinOverviewForAccount(
  accountId: string,
  options?: {
    days?: number;
    settings?: SettingsReader;
    store?: CheckinStore;
  },
): Promise<CheckinOverviewData> {
  const settings = options?.settings ?? (await getScopedReaderForAccount(accountId));
  const store = options?.store ?? getCheckinStore();

  const { resolveHdhiveConfig, resolveJuyingConfig } = await import("./community-runtime");
  const {
    resolveDian115Config,
    resolveHdhavenConfig,
    resolveWoniuConfig,
  } = await import("./cloud-solver-runtime");

  const [rawSchedule, rawQuark, hdhiveCfg, juyingCfg, hdhavenCfg, dian115Cfg, woniuCfg] =
    await Promise.all([
      settings.getSetting(CHECKIN_CONFIG_JSON_SETTING_KEY),
      readQuarkParamsRaw(settings),
      resolveHdhiveConfig(settings),
      resolveJuyingConfig(settings),
      resolveHdhavenConfig(settings),
      resolveDian115Config(settings),
      resolveWoniuConfig(settings),
    ]);

  const config = parseCheckinScheduleSetting(rawSchedule);
  const quarkCredentialStatus = toQuarkCredentialStatus(rawQuark);

  const configuredChannels: Record<CheckinChannelId, boolean> = {
    hdhive:
      hdhiveCfg.enabled &&
      Boolean(hdhiveCfg.accessToken.trim() || hdhiveCfg.refreshToken.trim()),
    juying:
      juyingCfg.enabled &&
      Boolean(juyingCfg.baseUrl.trim() && juyingCfg.username.trim() && juyingCfg.password),
    quark: quarkCredentialStatus.configured,
    hdhaven:
      hdhavenCfg.enabled && Boolean(hdhavenCfg.username.trim() && hdhavenCfg.password),
    dian115:
      dian115Cfg.enabled && Boolean(dian115Cfg.email.trim() && dian115Cfg.password),
    woniu: woniuCfg.enabled && Boolean(woniuCfg.username.trim() && woniuCfg.password),
    pan115: false,
  };

  await store.ensureSchema();
  const calendar = await store.getCheckinCalendar(accountId, {
    ...(options?.days !== undefined ? { days: options.days } : {}),
    timeZone: config.timeZone,
    schedule: config,
    configuredChannels,
  });

  return {
    config,
    quarkCredentialStatus,
    calendar,
    rehearsalMode: isRehearsalEnv(),
  };
}

function validateIndividualQuarkParam(
  value: string,
  fieldLabel: string,
  isFr = false,
): string {
  if (containsMaskedPlaceholder(value)) {
    throw new Error(`不允许使用脱敏占位符（***）覆盖夸克参数 ${fieldLabel}`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }
  if (FORBIDDEN_QUARK_PARAM_CHAR_RE.test(trimmed)) {
    throw new Error(`夸克参数 ${fieldLabel} 包含空白或控制字符，请检查输入`);
  }
  if (isFr && !VALID_QUARK_FR_RE.test(trimmed)) {
    throw new Error("夸克参数 fr 格式无效（仅允许 1~32 位字母、数字、下划线或连字符）");
  }
  return trimmed;
}

/**
 * 保存账号级签到配置与夸克参数。
 * 拒绝任何含 `***` 的脱敏占位符覆盖真实参数，支持 `quarkPasteUrl` 自动解析，并强制 `channels.pan115 = false`。
 */
export async function saveCheckinSettingsForAccount(
  accountId: string,
  input: SaveCheckinSettingsInput,
  options?: {
    settings?: SettingsReader;
    writeSetting?: (accountId: string, key: string, value: string) => Promise<void>;
  },
): Promise<{
  config: CheckinScheduleConfig;
  quarkCredentialStatus: QuarkCredentialStatus;
}> {
  const settings = options?.settings ?? (await getScopedReaderForAccount(accountId));
  const writeSetting = options?.writeSetting ?? createDefaultAccountSettingWriter();

  // 1. 前置拒绝所有含脱敏占位符的输入
  for (const [candidate, label] of [
    [input.quarkPasteUrl, "quarkPasteUrl"],
    [input.quarkKps, "quarkKps"],
    [input.quarkSign, "quarkSign"],
    [input.quarkVcode, "quarkVcode"],
    [input.quarkFr, "quarkFr"],
  ] as const) {
    if (candidate !== undefined && containsMaskedPlaceholder(candidate)) {
      throw new Error(`拒绝提交脱敏占位符（***）至字段 ${label}，请提供完整参数或留空保持不变`);
    }
  }

  // 2. 先校验夸克输入（如有）避免配置写入一半失败
  let parsedFromUrl: { kps: string; sign: string; vcode: string; fr?: string } | null = null;
  if (!input.clearQuarkParams && input.quarkPasteUrl !== undefined) {
    const trimmedUrl = input.quarkPasteUrl.trim();
    if (trimmedUrl) {
      const parsed = parseQuarkCheckinInput(trimmedUrl);
      if (!parsed.ok) {
        throw new Error(parsed.reason);
      }
      parsedFromUrl = parsed;
    }
  }

  const nextKps =
    input.quarkKps !== undefined
      ? validateIndividualQuarkParam(input.quarkKps, "kps")
      : undefined;
  const nextSign =
    input.quarkSign !== undefined
      ? validateIndividualQuarkParam(input.quarkSign, "sign")
      : undefined;
  const nextVcode =
    input.quarkVcode !== undefined
      ? validateIndividualQuarkParam(input.quarkVcode, "vcode")
      : undefined;
  const nextFr =
    input.quarkFr !== undefined
      ? validateIndividualQuarkParam(input.quarkFr, "fr", true)
      : undefined;

  // 3. 合并调度配置（强制 pan115 = false）
  const existingConfig = parseCheckinScheduleSetting(
    await settings.getSetting(CHECKIN_CONFIG_JSON_SETTING_KEY),
  );
  let nextConfig = existingConfig;
  if (input.config !== undefined) {
    const mergedChannels = {
      ...existingConfig.channels,
      ...(input.config.channels ?? {}),
      pan115: false,
    };
    nextConfig = normalizeCheckinScheduleConfig({
      ...existingConfig,
      ...input.config,
      channels: mergedChannels,
    });
    await writeSetting(
      accountId,
      CHECKIN_CONFIG_JSON_SETTING_KEY,
      JSON.stringify(nextConfig),
    );
  }

  // 4. 持久化夸克参数
  if (input.clearQuarkParams) {
    await Promise.all([
      writeSetting(accountId, QUARK_CHECKIN_KPS_SETTING_KEY, ""),
      writeSetting(accountId, QUARK_CHECKIN_SIGN_SETTING_KEY, ""),
      writeSetting(accountId, QUARK_CHECKIN_VCODE_SETTING_KEY, ""),
      writeSetting(accountId, QUARK_CHECKIN_FR_SETTING_KEY, ""),
    ]);
  } else {
    if (parsedFromUrl) {
      await Promise.all([
        writeSetting(accountId, QUARK_CHECKIN_KPS_SETTING_KEY, parsedFromUrl.kps),
        writeSetting(accountId, QUARK_CHECKIN_SIGN_SETTING_KEY, parsedFromUrl.sign),
        writeSetting(accountId, QUARK_CHECKIN_VCODE_SETTING_KEY, parsedFromUrl.vcode),
        ...(parsedFromUrl.fr
          ? [writeSetting(accountId, QUARK_CHECKIN_FR_SETTING_KEY, parsedFromUrl.fr)]
          : []),
      ]);
    }
    if (nextKps !== undefined) {
      await writeSetting(accountId, QUARK_CHECKIN_KPS_SETTING_KEY, nextKps);
    }
    if (nextSign !== undefined) {
      await writeSetting(accountId, QUARK_CHECKIN_SIGN_SETTING_KEY, nextSign);
    }
    if (nextVcode !== undefined) {
      await writeSetting(accountId, QUARK_CHECKIN_VCODE_SETTING_KEY, nextVcode);
    }
    if (nextFr !== undefined) {
      await writeSetting(accountId, QUARK_CHECKIN_FR_SETTING_KEY, nextFr || "pc");
    }
  }

  const quarkCredentialStatus = await getQuarkCredentialStatusForAccount(settings);
  return {
    config: nextConfig,
    quarkCredentialStatus,
  };
}

function buildManualSummaryMessage(
  results: readonly ExecuteChannelCheckinResult[],
  skippedPan115: boolean,
): string {
  if (results.length === 0) {
    return skippedPan115
      ? "尚未启用任何可自动签到的安全渠道（115 枫叶受风控保护已跳过），请先开启至少一个渠道"
      : "未执行任何渠道签到";
  }

  const doneCount = results.filter((r) => isCheckinSuccessStatus(r.status)).length;
  const failedCount = results.filter((r) => r.status === "failed").length;
  const skippedCount = results.filter((r) => r.status === "skipped").length;

  const parts = [`已完成 ${results.length} 个安全渠道检查`];
  if (doneCount > 0) parts.push(`成功/已签 ${doneCount} 个`);
  if (failedCount > 0) parts.push(`失败 ${failedCount} 个`);
  if (skippedCount > 0) parts.push(`跳过 ${skippedCount} 个`);
  if (skippedPan115) parts.push("115 枫叶受风控保护已跳过");
  return parts.join("，");
}

async function runChannelWithAccountSettings(input: {
  accountId: string;
  channel: SafeAutoCheckinChannelId;
  triggerSource: "manual" | "scheduler";
  config: CheckinScheduleConfig;
  store: CheckinStore;
  settings: SettingsReader;
  quarkRaw: RawQuarkParams;
  forceEnableQuark?: boolean;
  now?: string;
  hdhiveFetchFn?: HdhiveFetchFn;
  juyingFetchFn?: JuyingFetchFn;
  quarkFetchFn?: CheckinFetchFn;
}): Promise<ExecuteChannelCheckinResult> {
  const {
    createAccountHdhiveTokenStore,
    resolveHdhiveConfig,
    resolveJuyingConfig,
  } = await import("./community-runtime");

  if (input.channel === "hdhive") {
    const hdhiveCfg = await resolveHdhiveConfig(input.settings);
    const tokenStore = createAccountHdhiveTokenStore(
      input.accountId,
      process.env,
      input.settings,
    );
    return executeChannelCheckin({
      store: input.store,
      accountId: input.accountId,
      channel: "hdhive",
      triggerSource: input.triggerSource,
      timeZone: input.config.timeZone,
      ...(input.now !== undefined ? { now: input.now } : {}),
      hdhiveConfig: hdhiveCfg,
      hdhiveTokenStore: tokenStore,
      ...(input.hdhiveFetchFn ? { hdhiveFetchFn: input.hdhiveFetchFn } : {}),
    });
  }

  if (input.channel === "juying") {
    const juyingCfg = await resolveJuyingConfig(input.settings);
    return executeChannelCheckin({
      store: input.store,
      accountId: input.accountId,
      channel: "juying",
      triggerSource: input.triggerSource,
      timeZone: input.config.timeZone,
      ...(input.now !== undefined ? { now: input.now } : {}),
      juyingConfig: juyingCfg,
      juyingLuckyEnabled: input.config.juyingLuckyEnabled,
      ...(input.juyingFetchFn ? { juyingFetchFn: input.juyingFetchFn } : {}),
    });
  }

  if (input.channel === "hdhaven" || input.channel === "dian115" || input.channel === "woniu") {
    const channel = input.channel;
    return executeChannelCheckin({
      store: input.store,
      accountId: input.accountId,
      channel,
      triggerSource: input.triggerSource,
      timeZone: input.config.timeZone,
      ...(input.now !== undefined ? { now: input.now } : {}),
      customRunner: async () => {
        const {
          buildCloudChallengeGateway,
          createAccountDian115SessionStore,
          createAccountHdhavenSessionStore,
          createAccountWoniuSessionStore,
          resolveDian115Config,
          resolveHdhavenConfig,
          resolveWoniuConfig,
        } = await import("./cloud-solver-runtime");
        const { Dian115Client, HdhavenClient, WoniuClient } = await import(
          "@media-track/workflow/community"
        );
        const cloudGateway = await buildCloudChallengeGateway(input.settings);
        if (channel === "hdhaven") {
          const cfg = await resolveHdhavenConfig(input.settings);
          if (!cfg.enabled || !cfg.username || !cfg.password) {
            return { status: "skipped", rewardSummary: "", errorMessage: "HDHaven 尚未启用或未配置账号密码", details: { channel } };
          }
          const client = new HdhavenClient({
            baseUrl: cfg.baseUrl,
            username: cfg.username,
            password: cfg.password,
            timeoutSeconds: cfg.timeoutSeconds,
            cloudGateway,
            sessionStore: createAccountHdhavenSessionStore(input.accountId),
          });
          const res = await client.checkin("normal");
          return {
            status: res.success ? (res.alreadyCheckedIn ? "already_checked_in" : "success") : "failed",
            rewardSummary: res.success ? res.message : "",
            ...(res.success ? {} : { errorMessage: res.message }),
            details: { channel, ...(res.pointsDelta !== null ? { pointsDelta: res.pointsDelta } : {}) },
            secretsToRedact: [cfg.password],
          };
        }
        if (channel === "dian115") {
          const cfg = await resolveDian115Config(input.settings);
          if (!cfg.enabled || !cfg.email || !cfg.password) {
            return { status: "skipped", rewardSummary: "", errorMessage: "Dian115 尚未启用或未配置邮箱密码", details: { channel } };
          }
          const client = new Dian115Client({
            baseUrl: cfg.baseUrl,
            email: cfg.email,
            password: cfg.password,
            timeoutSeconds: cfg.timeoutSeconds,
            cloudGateway,
            sessionStore: createAccountDian115SessionStore(input.accountId),
          });
          const res = await client.checkin("normal");
          return {
            status: res.success ? (res.alreadyCheckedIn ? "already_checked_in" : "success") : "failed",
            rewardSummary: res.success ? res.message : "",
            ...(res.success ? {} : { errorMessage: res.message }),
            details: { channel, ...(res.pointsDelta !== null ? { pointsDelta: res.pointsDelta } : {}) },
            secretsToRedact: [cfg.password],
          };
        }
        const cfg = await resolveWoniuConfig(input.settings);
        if (!cfg.enabled || !cfg.username || !cfg.password) {
          return { status: "skipped", rewardSummary: "", errorMessage: "蜗牛尚未启用或未配置账号密码", details: { channel } };
        }
        const client = new WoniuClient({
          baseUrl: cfg.baseUrl,
          username: cfg.username,
          password: cfg.password,
          timeoutSeconds: cfg.timeoutSeconds,
          cloudGateway,
          sessionStore: createAccountWoniuSessionStore(input.accountId),
        });
        const res = await client.checkin();
        return {
          status: res.success ? (res.alreadyCheckedIn ? "already_checked_in" : "success") : "failed",
          rewardSummary: res.success ? res.message : "",
          ...(res.success ? {} : { errorMessage: res.message }),
          details: { channel, ...(res.pointsDelta !== null ? { pointsDelta: res.pointsDelta } : {}) },
          secretsToRedact: [cfg.password],
        };
      },
    });
  }

  const quarkParams: Partial<QuarkCheckinParams> = {
    kps: input.quarkRaw.kps,
    sign: input.quarkRaw.sign,
    vcode: input.quarkRaw.vcode,
    fr: input.quarkRaw.fr,
  };
  return executeChannelCheckin({
    store: input.store,
    accountId: input.accountId,
    channel: "quark",
    triggerSource: input.triggerSource,
    timeZone: input.config.timeZone,
    ...(input.now !== undefined ? { now: input.now } : {}),
    quarkEnabled: input.forceEnableQuark ? true : input.config.channels.quark,
    quarkParams,
    ...(input.quarkFetchFn ? { quarkFetchFn: input.quarkFetchFn } : {}),
  });
}

/**
 * 手动补签或 115 本地手动打卡确认。
 * 演练模式（MEDIA_TRACK_REHEARSAL=1）与 115 高危自动调用均 Fail-Closed 拦截。
 */
export async function runManualCheckinForAccount(
  accountId: string,
  input: {
    channel?: CheckinChannelId | "all";
    action?: "run" | "confirm_manual";
    days?: number;
  },
  options?: {
    store?: CheckinStore;
    settings?: SettingsReader;
    hdhiveFetchFn?: HdhiveFetchFn;
    juyingFetchFn?: JuyingFetchFn;
    quarkFetchFn?: CheckinFetchFn;
  },
): Promise<RunCheckinOverviewResult> {
  const settings = options?.settings ?? (await getScopedReaderForAccount(accountId));
  const store = options?.store ?? getCheckinStore();
  const targetChannel = input.channel ?? "all";
  const action = input.action ?? "run";

  const overviewOptions = {
    ...(input.days !== undefined ? { days: input.days } : {}),
    settings,
    store,
  };

  if (isRehearsalEnv()) {
    const overview = await getCheckinOverviewForAccount(accountId, overviewOptions);
    return {
      ok: false,
      message: "演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用外网签到请求",
      results: [],
      overview,
    };
  }

  await store.ensureSchema();
  const config = parseCheckinScheduleSetting(
    await settings.getSetting(CHECKIN_CONFIG_JSON_SETTING_KEY),
  );

  if (action === "confirm_manual") {
    if (targetChannel !== "pan115") {
      const overview = await getCheckinOverviewForAccount(accountId, overviewOptions);
      return {
        ok: false,
        message: "仅 115 枫叶渠道支持本地手动打卡确认",
        results: [],
        overview,
      };
    }

    const confirmRes = await confirmManualChannelCheckin({
      store,
      accountId,
      channel: "pan115",
      timeZone: config.timeZone,
      rewardSummary: "已手动打卡确认",
      details: { automationPolicy: "paused_high_risk", confirmedBy: "user" },
    });
    const overview = await getCheckinOverviewForAccount(accountId, overviewOptions);
    return {
      ok: true,
      message:
        confirmRes.kind === "already_done"
          ? "115 枫叶今日已完成打卡记录"
          : confirmRes.kind === "in_progress"
            ? "115 枫叶记录正在更新中，请稍后再试"
            : "已记录今日 115 枫叶手动签到打卡",
      results: [],
      overview,
    };
  }

  if (targetChannel === "pan115") {
    const pan115Res = await executeChannelCheckin({
      store,
      accountId,
      channel: "pan115",
      triggerSource: "manual",
      timeZone: config.timeZone,
    });
    const overview = await getCheckinOverviewForAccount(accountId, overviewOptions);
    return {
      ok: false,
      blockedByRiskPolicy: true,
      message: PAN115_CHECKIN_RISK_REASON,
      results: [pan115Res],
      overview,
    };
  }

  const quarkRaw = await readQuarkParamsRaw(settings);

  if (targetChannel === "all") {
    const enabledSafeChannels = SAFE_AUTO_CHECKIN_CHANNEL_IDS.filter(
      (ch) => config.channels[ch],
    );
    const results: ExecuteChannelCheckinResult[] = [];
    for (const ch of enabledSafeChannels) {
      const res = await runChannelWithAccountSettings({
        accountId,
        channel: ch,
        triggerSource: "manual",
        config,
        store,
        settings,
        quarkRaw,
        ...(options?.hdhiveFetchFn ? { hdhiveFetchFn: options.hdhiveFetchFn } : {}),
        ...(options?.juyingFetchFn ? { juyingFetchFn: options.juyingFetchFn } : {}),
        ...(options?.quarkFetchFn ? { quarkFetchFn: options.quarkFetchFn } : {}),
      });
      results.push(res);
    }

    const overview = await getCheckinOverviewForAccount(accountId, overviewOptions);
    const hasFailures = results.some((r) => r.status === "failed");
    const hasAnyEnabled = enabledSafeChannels.length > 0;
    return {
      ok: hasAnyEnabled && !hasFailures,
      message: buildManualSummaryMessage(results, true),
      results,
      overview,
    };
  }

  // 单渠道补签（仅允许安全渠道）
  const safeChannel: SafeAutoCheckinChannelId = targetChannel;
  const singleRes = await runChannelWithAccountSettings({
    accountId,
    channel: safeChannel,
    triggerSource: "manual",
    config,
    store,
    settings,
    quarkRaw,
    forceEnableQuark: safeChannel === "quark",
    ...(options?.hdhiveFetchFn ? { hdhiveFetchFn: options.hdhiveFetchFn } : {}),
    ...(options?.juyingFetchFn ? { juyingFetchFn: options.juyingFetchFn } : {}),
    ...(options?.quarkFetchFn ? { quarkFetchFn: options.quarkFetchFn } : {}),
  });

  const overview = await getCheckinOverviewForAccount(accountId, overviewOptions);
  const ok =
    isCheckinSuccessStatus(singleRes.status) || singleRes.outcome === "already_done";
  const message =
    singleRes.rewardSummary ||
    singleRes.errorMessage ||
    (ok ? "签到已完成" : "签到未完成");

  return {
    ok,
    message,
    results: [singleRes],
    overview,
  };
}

async function listCandidateAccountIds(): Promise<string[]> {
  const { getWorkflowRepository } = await import("./workflow-runtime");
  const repository = getWorkflowRepository();
  const accounts = await repository.listAccounts();
  const candidateIds = new Set<string>([
    DEFAULT_FALLBACK_ACCOUNT_ID,
    ...accounts.map((account) => account.id),
  ]);
  return [...candidateIds];
}

async function isChannelPrecheckReady(input: {
  channel: SafeAutoCheckinChannelId;
  settings: SettingsReader;
  quarkRaw: RawQuarkParams;
}): Promise<boolean> {
  if (input.channel === "quark") {
    return Boolean(input.quarkRaw.kps && input.quarkRaw.sign && input.quarkRaw.vcode);
  }
  const { resolveHdhiveConfig, resolveJuyingConfig } = await import("./community-runtime");
  if (input.channel === "hdhive") {
    const cfg = await resolveHdhiveConfig(input.settings);
    return cfg.enabled && Boolean(cfg.accessToken.trim() || cfg.refreshToken.trim());
  }
  const cfg = await resolveJuyingConfig(input.settings);
  return cfg.enabled && Boolean(cfg.baseUrl.trim() && cfg.username.trim() && cfg.password);
}

/**
 * 错峰自动签到调度单轮检查（由 community-maintenance-worker 周期性调用）：
 * - 遍历所有注册账号（兜底 `acct_default`）；
 * - 预检未开启或凭证不完整时直接跳过不刷库；
 * - 按账号×渠道×日期确定性错峰分钟数到点串行触发；
 * - 支持 `isUpdateHoldActive` 立即提前退出。
 */
export async function runScheduledCheckinsTick(options?: {
  now?: Date;
  interChannelDelayMs?: number;
  store?: CheckinStore;
  listAccountIds?: () => Promise<string[]>;
  getSettingsForAccount?: (accountId: string) => Promise<SettingsReader>;
  hdhiveFetchFn?: HdhiveFetchFn;
  juyingFetchFn?: JuyingFetchFn;
  quarkFetchFn?: CheckinFetchFn;
}): Promise<{
  accountsChecked: number;
  attempts: ExecuteChannelCheckinResult[];
}> {
  if (isRehearsalEnv()) {
    return { accountsChecked: 0, attempts: [] };
  }

  const now = options?.now ?? new Date();
  if (isUpdateHoldActive(Date.now())) {
    return { accountsChecked: 0, attempts: [] };
  }

  const delayMs =
    typeof options?.interChannelDelayMs === "number" &&
    Number.isFinite(options.interChannelDelayMs) &&
    options.interChannelDelayMs >= 0
      ? Math.trunc(options.interChannelDelayMs)
      : DEFAULT_INTER_CHANNEL_DELAY_MS;

  const accountIds = options?.listAccountIds
    ? await options.listAccountIds()
    : await listCandidateAccountIds();

  const store = options?.store ?? getCheckinStore();
  let schemaEnsured = false;
  let accountsChecked = 0;
  const attempts: ExecuteChannelCheckinResult[] = [];
  const nowIso = now.toISOString();

  for (const accountId of accountIds) {
    if (isUpdateHoldActive(Date.now())) {
      break;
    }

    accountsChecked += 1;

    try {
      const settings = options?.getSettingsForAccount
        ? await options.getSettingsForAccount(accountId)
        : await getScopedReaderForAccount(accountId);

      const rawSchedule = await settings.getSetting(CHECKIN_CONFIG_JSON_SETTING_KEY);
      const config = parseCheckinScheduleSetting(rawSchedule);
      if (!config.enabled) {
        continue;
      }

      const enabledSafeChannels = SAFE_AUTO_CHECKIN_CHANNEL_IDS.filter(
        (ch) => config.channels[ch],
      );
      if (enabledSafeChannels.length === 0) {
        continue;
      }

      const timeZone = normalizeCheckinTimeZone(config.timeZone);
      const checkinDate = formatDateKeyInTimeZone(now, timeZone);
      const currentMinute = getMinuteOfDayInTimeZone(now, timeZone);
      const quarkRaw = await readQuarkParamsRaw(settings);

      let executedInAccount = 0;
      for (const channel of enabledSafeChannels) {
        if (isUpdateHoldActive(Date.now())) {
          break;
        }

        const ready = await isChannelPrecheckReady({ channel, settings, quarkRaw });
        if (!ready) {
          continue;
        }

        const targetMinute = computeStaggeredMinuteOfDay({
          accountId,
          channel,
          checkinDate,
          windowStartHour: config.windowStartHour,
          windowEndHour: config.windowEndHour,
        });
        if (currentMinute < targetMinute) {
          continue;
        }

        if (!schemaEnsured) {
          await store.ensureSchema();
          schemaEnsured = true;
        }

        if (executedInAccount > 0 && delayMs > 0) {
          await sleepMs(delayMs);
          if (isUpdateHoldActive(Date.now())) {
            break;
          }
        }

        const result = await runChannelWithAccountSettings({
          accountId,
          channel,
          triggerSource: "scheduler",
          config,
          store,
          settings,
          quarkRaw,
          now: nowIso,
          ...(options?.hdhiveFetchFn ? { hdhiveFetchFn: options.hdhiveFetchFn } : {}),
          ...(options?.juyingFetchFn ? { juyingFetchFn: options.juyingFetchFn } : {}),
          ...(options?.quarkFetchFn ? { quarkFetchFn: options.quarkFetchFn } : {}),
        });
        attempts.push(result);
        executedInAccount += 1;
      }
    } catch (error) {
      const msg = redactCheckinText(error instanceof Error ? error.message : String(error)).slice(
        0,
        300,
      );
      console.error(`[checkin-runtime] 账号 ${accountId} 自动签到调度异常：${msg}`);
    }
  }

  return { accountsChecked, attempts };
}
