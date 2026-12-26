import {
  normalizeTransferFileFilterConfig,
  planSelectionPreferenceWrite,
  resolveSelectionPreferenceReadState,
  validateOnlineDocUrl,
  type OnlineDocProviderType,
  type OnlineDocSourceItem,
  type StorageProvider,
  type TransferFileFilterConfig,
} from "@media-track/workflow";
import {
  HdhiveAuthError,
  normalizeCommunityUnlockBudget,
  parseManualHdhiveTokenInput,
  validateHdhiveBaseUrl,
  validateHdhiveOAuthBrokerUrl,
  validateJuyingBaseUrl,
  type CommunityUnlockBudgetConfig,
  type HdhiveAuthMode,
} from "@media-track/workflow/community";
import {
  parseCheckinScheduleSetting,
  type CheckinScheduleConfig,
} from "@media-track/workflow/checkin-config";
import {
  MAX_PAN115_LIFE_DEBOUNCE_SECONDS,
  MAX_PAN115_LIFE_POLL_SECONDS,
  MIN_PAN115_LIFE_DEBOUNCE_SECONDS,
  MIN_PAN115_LIFE_POLL_SECONDS,
  type Pan115LifeCircuitState,
} from "@media-track/workflow/pan115-life-config";
import { normalizeXiaoyaBaseUrl, type XiaoyaSyncStatus } from "@media-track/workflow/xiaoya";
import {
  CHECKIN_CONFIG_JSON_SETTING_KEY,
  getQuarkCredentialStatusForAccount,
  saveCheckinSettingsForAccount,
  type QuarkCredentialStatus,
} from "../checkin-runtime";
import {
  COMMUNITY_UNLOCK_BUDGET_SETTING_KEY,
  HDHIVE_API_KEY_SETTING_KEY,
  HDHIVE_AUTH_MODE_SETTING_KEY,
  HDHIVE_BASE_URL_SETTING_KEY,
  HDHIVE_CLIENT_ID_SETTING_KEY,
  HDHIVE_CLIENT_SECRET_SETTING_KEY,
  HDHIVE_ENABLED_SETTING_KEY,
  HDHIVE_OAUTH_BROKER_SECRET_SETTING_KEY,
  HDHIVE_OAUTH_BROKER_URL_SETTING_KEY,
  HDHIVE_TOKENS_JSON_SETTING_KEY,
  JUYING_BASE_URL_SETTING_KEY,
  JUYING_ENABLED_SETTING_KEY,
  JUYING_PASSWORD_SETTING_KEY,
  JUYING_USERNAME_SETTING_KEY,
  parseHdhiveTokensJson,
  resolveCommunityUnlockBudget,
  resolveHdhiveConfig,
  resolveJuyingConfig,
} from "../community-runtime";
import {
  getWorkflowRepository,
  getAccountScopedSettings,
  getLlmConfig,
  readRawSelectionPreference,
  getPreferredLanguage,
  getDailySweepTime,
  getProwlarrConfig,
  getNullbrConfig,
  getOnlineDocsSources,
  getAnimeSourcesConfig,
  getTransferFileFilterConfig,
  LLM_BASE_URL_SETTING_KEY,
  LLM_API_KEY_SETTING_KEY,
  LLM_MODEL_ID_SETTING_KEY,
  QUALITY_PREFERENCE_SETTING_KEY,
  SELECTION_PREFERENCE_SETTING_KEY,
  PREFERRED_LANGUAGE_SETTING_KEY,
  DAILY_SWEEP_TIME_SETTING_KEY,
  PANSOU_BASE_URL_SETTING_KEY,
  PANSOU_HEALTH_SETTING_KEY,
  PROWLARR_BASE_URL_SETTING_KEY,
  PROWLARR_API_KEY_SETTING_KEY,
  TMDB_API_KEY_SETTING_KEY,
  NULLBR_APP_ID_SETTING_KEY,
  NULLBR_API_KEY_SETTING_KEY,
  NULLBR_BASE_URL_SETTING_KEY,
  ONLINE_DOCS_SOURCES_SETTING_KEY,
  ANIME_SOURCES_ENABLED_SETTING_KEY,
  ANIME_GARDEN_BASE_URL_SETTING_KEY,
  MIKAN_BASE_URL_SETTING_KEY,
  TRANSFER_FILE_FILTER_SETTING_KEY,
} from "../workflow-runtime";
import {
  MAX_XIAOYA_SYNC_INTERVAL_HOURS,
  MIN_XIAOYA_SYNC_INTERVAL_HOURS,
  XIAOYA_BASE_URL_SETTING_KEY,
  XIAOYA_ENABLED_SETTING_KEY,
  XIAOYA_SYNC_INTERVAL_HOURS_SETTING_KEY,
  canAccountManageGlobalXiaoya,
  getXiaoyaConfigView,
} from "../xiaoya-runtime";

const PUSH_CHANNEL_KEYS = ["bark", "serverchan", "wecom", "webhook"] as const;
type PushChannelKey = (typeof PUSH_CHANNEL_KEYS)[number];

export interface AgentConfigView {
  llm: { baseURL: string | null; modelId: string | null; apiKey: string | null };
  qualityPreference: string | undefined;
  selectionPreference: string | undefined;
  preferredLanguage: string | undefined;
  dailySweepTime: string;
  pansouBaseUrl: string | null;
  prowlarr: { baseURL: string; apiKey: string | null } | null;
  tmdbApiKey: string | null;
  nullbr: { baseUrl: string; appId: string | null; apiKey: string | null };
  xiaoya: {
    enabled: boolean;
    baseUrl: string;
    syncIntervalHours: number;
    status: XiaoyaSyncStatus;
  };
  onlineDocs: OnlineDocSourceItem[];
  animeSources: {
    enabled: boolean;
    animeGardenBaseUrl: string;
    mikanBaseUrl: string;
  };
  transferFileFilter: TransferFileFilterConfig;
  hdhive: {
    enabled: boolean;
    authMode: HdhiveAuthMode;
    baseUrl: string;
    clientId: string | null;
    clientSecret: string | null;
    apiKey: string | null;
    oauthBrokerUrl: string | null;
    oauthBrokerSecret: string | null;
    accessToken: string | null;
    refreshToken: string | null;
    expiresAt: string | null;
  };
  juying: {
    enabled: boolean;
    baseUrl: string;
    username: string | null;
    password: string | null;
  };
  communityUnlockBudget: CommunityUnlockBudgetConfig;
  checkin: {
    schedule: CheckinScheduleConfig;
    quarkParams: QuarkCredentialStatus;
  };
  pan115Life: Array<{
    connectedStorageId: string;
    storageLabel: string;
    enabled: boolean;
    pollIntervalSeconds: number;
    debounceSeconds: number;
    circuitState: Pan115LifeCircuitState;
    cooldownUntil: string | null;
    lastEventId: string | null;
    lastEventTime: number;
    lastPolledAt: string | null;
    lastError: string | null;
  }>;
  push: Partial<Record<PushChannelKey, string>>;
  storages: Array<{ id: string; brand: string; name: string | null }>;
}

/** Mask a secret: keep last 4 chars if long enough, else full mask. */
export function maskSecret(value: string | null | undefined): string | null {
  const v = value?.trim();
  if (!v) {
    return null;
  }
  return v.length > 8 ? `***${v.slice(-4)}` : "***";
}

/** True when a write value looks like a masked placeholder being echoed back. */
export function isMaskedPlaceholder(value: string): boolean {
  return value.includes("***");
}

export async function readAgentConfig(accountId: string): Promise<AgentConfigView> {
  const settings = getAccountScopedSettings(accountId);
  const repository = getWorkflowRepository();
  const { getPan115LifeOverviewForAccount } = await import("../pan115-life-runtime");
  const [
    llm,
    savedSelection,
    legacyQuality,
    language,
    sweepTime,
    prowlarr,
    nullbr,
    xiaoya,
    onlineDocs,
    animeSources,
    transferFileFilter,
    hdhive,
    juying,
    communityUnlockBudget,
    checkinScheduleRaw,
    quarkCredentialStatus,
    storageRows,
    pan115LifeOverview,
  ] = await Promise.all([
    getLlmConfig(settings),
    readRawSelectionPreference(settings),
    settings.getSetting(QUALITY_PREFERENCE_SETTING_KEY),
    getPreferredLanguage(settings),
    getDailySweepTime(repository),
    getProwlarrConfig(settings),
    getNullbrConfig(settings),
    getXiaoyaConfigView(repository),
    getOnlineDocsSources(settings),
    getAnimeSourcesConfig(settings),
    getTransferFileFilterConfig(settings),
    resolveHdhiveConfig(settings),
    resolveJuyingConfig(settings),
    resolveCommunityUnlockBudget(settings),
    settings.getSetting(CHECKIN_CONFIG_JSON_SETTING_KEY),
    getQuarkCredentialStatusForAccount(settings),
    repository.listConnectedStorages(accountId),
    getPan115LifeOverviewForAccount(accountId),
  ]);
  const pansou = (await settings.getSetting(PANSOU_BASE_URL_SETTING_KEY))?.trim() || null;
  const tmdbKey = (await settings.getSetting(TMDB_API_KEY_SETTING_KEY))?.trim() || null;
  const preference = resolveSelectionPreferenceReadState({
    savedSelection,
    legacyQuality,
  });

  const push: Partial<Record<PushChannelKey, string>> = {};
  for (const key of PUSH_CHANNEL_KEYS) {
    const value = (await settings.getSetting(`push_${key}`))?.trim();
    if (value) {
      const masked = maskSecret(value);
      if (masked) {
        push[key] = masked;
      }
    }
  }

  return {
    llm: {
      baseURL: llm.baseURL ?? null,
      modelId: llm.modelId ?? null,
      apiKey: maskSecret(llm.apiKey),
    },
    qualityPreference: preference.qualityPreference,
    selectionPreference: preference.selectionPreference,
    preferredLanguage: language,
    dailySweepTime: sweepTime,
    pansouBaseUrl: pansou,
    prowlarr: prowlarr.baseURL
      ? { baseURL: prowlarr.baseURL, apiKey: maskSecret(prowlarr.apiKey) }
      : null,
    tmdbApiKey: maskSecret(tmdbKey),
    nullbr: {
      baseUrl: nullbr.baseUrl,
      appId: maskSecret(nullbr.appId),
      apiKey: maskSecret(nullbr.apiKey),
    },
    xiaoya: {
      enabled: xiaoya.enabled,
      baseUrl: xiaoya.baseUrl,
      syncIntervalHours: xiaoya.syncIntervalHours,
      status: xiaoya.status,
    },
    onlineDocs,
    animeSources: {
      enabled: animeSources.enabled,
      animeGardenBaseUrl: animeSources.animeGardenBaseUrl,
      mikanBaseUrl: animeSources.mikanBaseUrl,
    },
    transferFileFilter,
    hdhive: {
      enabled: hdhive.enabled,
      authMode: hdhive.authMode,
      baseUrl: hdhive.baseUrl,
      clientId: hdhive.clientId || null,
      clientSecret: maskSecret(hdhive.clientSecret),
      apiKey: maskSecret(hdhive.apiKey),
      oauthBrokerUrl: hdhive.oauthBrokerUrl || null,
      oauthBrokerSecret: maskSecret(hdhive.oauthBrokerSecret),
      accessToken: maskSecret(hdhive.accessToken),
      refreshToken: maskSecret(hdhive.refreshToken),
      expiresAt: hdhive.expiresAt,
    },
    juying: {
      enabled: juying.enabled,
      baseUrl: juying.baseUrl,
      username: juying.username || null,
      password: maskSecret(juying.password),
    },
    communityUnlockBudget,
    checkin: {
      schedule: parseCheckinScheduleSetting(checkinScheduleRaw),
      quarkParams: quarkCredentialStatus,
    },
    pan115Life: pan115LifeOverview.items.map((item) => ({
      connectedStorageId: item.connectedStorageId,
      storageLabel: item.storageLabel,
      enabled: item.cursor.enabled,
      pollIntervalSeconds: item.cursor.pollIntervalSeconds,
      debounceSeconds: item.cursor.debounceSeconds,
      circuitState: item.cursor.circuitState,
      cooldownUntil: item.cursor.cooldownUntil,
      lastEventId: item.cursor.lastEventId,
      lastEventTime: item.cursor.lastEventTime,
      lastPolledAt: item.cursor.lastPolledAt,
      lastError: item.cursor.lastError,
    })),
    push,
    storages: storageRows.map((row) => ({
      id: row.id,
      brand: row.provider,
      name: row.label,
    })),
  };
}

export interface AgentConfigWriteInput {
  llm?: { baseURL?: string; modelId?: string; apiKey?: string };
  qualityPreference?: string | null;
  selectionPreference?: string | null;
  preferredLanguage?: string;
  dailySweepTime?: string;
  pansouBaseUrl?: string;
  prowlarr?: { baseURL?: string; apiKey?: string };
  tmdbApiKey?: string;
  nullbr?: { appId?: string; apiKey?: string; baseUrl?: string };
  xiaoya?: { enabled?: boolean; baseUrl?: string; syncIntervalHours?: number };
  onlineDocs?: Array<{
    id: string;
    label: string;
    providerType: OnlineDocProviderType;
    url: string;
    enabled: boolean;
    driveProviders: StorageProvider[];
  }>;
  animeSources?: {
    enabled?: boolean;
    animeGardenBaseUrl?: string;
    mikanBaseUrl?: string;
  };
  transferFileFilter?: Partial<TransferFileFilterConfig>;
  hdhive?: {
    enabled?: boolean;
    authMode?: HdhiveAuthMode;
    baseUrl?: string;
    clientId?: string;
    clientSecret?: string;
    apiKey?: string;
    oauthBrokerUrl?: string;
    oauthBrokerSecret?: string;
    accessToken?: string;
    refreshToken?: string;
    manualTokenInput?: string;
  };
  juying?: {
    enabled?: boolean;
    baseUrl?: string;
    username?: string;
    password?: string;
  };
  communityUnlockBudget?: Partial<CommunityUnlockBudgetConfig>;
  checkin?: {
    enabled?: boolean;
    timeZone?: string;
    windowStartHour?: number;
    windowEndHour?: number;
    channels?: Partial<CheckinScheduleConfig["channels"]>;
    juyingLuckyEnabled?: boolean;
    quarkPasteUrl?: string;
    kps?: string;
    sign?: string;
    vcode?: string;
    fr?: string;
    clearQuarkParams?: boolean;
  };
  pan115Life?: Array<{
    connectedStorageId: string;
    enabled?: boolean;
    pollIntervalSeconds?: number;
    debounceSeconds?: number;
  }>;
  push?: Partial<Record<PushChannelKey, string>>;
}

export type AgentConfigWriteResult =
  | { ok: true; updated: string[] }
  | { ok: false; field: string; message: string };

/**
 * Partial update: only provided fields are written. Secret fields reject
 * masked placeholders ("***…") so an agent echoing back a read value can
 * never destroy the real secret.
 */
export async function writeAgentConfig(
  accountId: string,
  input: AgentConfigWriteInput,
): Promise<AgentConfigWriteResult> {
  const repository = getWorkflowRepository();
  const updated: string[] = [];
  const preferenceWrite = planSelectionPreferenceWrite({
    selectionPreference: input.selectionPreference,
    qualityPreference: input.qualityPreference,
  });
  if (preferenceWrite.kind === "invalid") {
    return {
      ok: false,
      field: preferenceWrite.field,
      message: preferenceWrite.message,
    };
  }

  const setAccount = (key: string, value: string) =>
    repository.setAccountSetting(accountId, key, value);

  const secretFields: Array<[string | undefined, string]> = [
    [input.llm?.apiKey, "llm.apiKey"],
    [input.prowlarr?.apiKey, "prowlarr.apiKey"],
    [input.tmdbApiKey, "tmdbApiKey"],
    [input.nullbr?.appId, "nullbr.appId"],
    [input.nullbr?.apiKey, "nullbr.apiKey"],
    [input.hdhive?.apiKey, "hdhive.apiKey"],
    [input.hdhive?.clientSecret, "hdhive.clientSecret"],
    [input.hdhive?.accessToken, "hdhive.accessToken"],
    [input.hdhive?.refreshToken, "hdhive.refreshToken"],
    [input.hdhive?.oauthBrokerSecret, "hdhive.oauthBrokerSecret"],
    [input.hdhive?.manualTokenInput, "hdhive.manualTokenInput"],
    [input.juying?.password, "juying.password"],
    [input.checkin?.quarkPasteUrl, "checkin.quarkPasteUrl"],
    [input.checkin?.kps, "checkin.kps"],
    [input.checkin?.sign, "checkin.sign"],
    [input.checkin?.vcode, "checkin.vcode"],
    [input.checkin?.fr, "checkin.fr"],
    ...Object.entries(input.push ?? {}).map(
      ([key, value]) => [value, `push.${key}`] as [string | undefined, string],
    ),
  ];
  for (const [value, field] of secretFields) {
    if (value !== undefined && isMaskedPlaceholder(value)) {
      return {
        ok: false,
        field,
        message: `拒绝写入脱敏占位值（含 ***）。请提供完整的新值，或不传该字段保持不变。`,
      };
    }
  }

  if (preferenceWrite.kind === "set") {
    await setAccount(SELECTION_PREFERENCE_SETTING_KEY, preferenceWrite.value);
    updated.push(preferenceWrite.updatedField);
  }

  if (input.preferredLanguage !== undefined) {
    await setAccount(PREFERRED_LANGUAGE_SETTING_KEY, input.preferredLanguage.trim());
    updated.push("preferredLanguage");
  }

  if (input.dailySweepTime !== undefined) {
    if (!/^\d{2}:\d{2}$/.test(input.dailySweepTime)) {
      return { ok: false, field: "dailySweepTime", message: "时间格式应为 HH:MM" };
    }
    const [hours, minutes] = input.dailySweepTime.split(":").map(Number);
    if (hours! > 23 || minutes! > 59) {
      return { ok: false, field: "dailySweepTime", message: "时间超出范围" };
    }
    await repository.setSetting(DAILY_SWEEP_TIME_SETTING_KEY, input.dailySweepTime);
    updated.push("dailySweepTime");
  }

  if (input.llm) {
    if (input.llm.baseURL !== undefined) {
      const trimmed = input.llm.baseURL.trim();
      if (trimmed && !/^https?:\/\//.test(trimmed)) {
        return { ok: false, field: "llm.baseURL", message: "baseURL 需以 http(s):// 开头" };
      }
      await setAccount(LLM_BASE_URL_SETTING_KEY, trimmed);
      updated.push("llm.baseURL");
    }
    if (input.llm.modelId !== undefined) {
      await setAccount(LLM_MODEL_ID_SETTING_KEY, input.llm.modelId.trim());
      updated.push("llm.modelId");
    }
    if (input.llm.apiKey !== undefined) {
      await setAccount(LLM_API_KEY_SETTING_KEY, input.llm.apiKey.trim());
      updated.push("llm.apiKey");
    }
  }

  if (input.pansouBaseUrl !== undefined) {
    const trimmed = input.pansouBaseUrl.trim();
    if (trimmed) {
      // 格式校验与设置页共用同一 helper(validatePanSouBaseUrlFormat),免得两条
      // 入口的校验与文案再次漂移(Copilot 评审)。
      const { probePanSou, validatePanSouBaseUrlFormat } = await import("../pansou-probe");
      const format = validatePanSouBaseUrlFormat(trimmed);
      if (!format.ok) {
        return { ok: false, field: "pansouBaseUrl", message: format.message };
      }
      // 与设置页同一条规矩:存之前真打一次,打不通/不是 PanSou 就不存。
      // agent 走这条路径改配置时同样不能把一个坏地址写进去。
      const probe = await probePanSou(trimmed);
      if (!probe.ok) {
        return { ok: false, field: "pansouBaseUrl", message: probe.message };
      }
    }
    await setAccount(PANSOU_BASE_URL_SETTING_KEY, trimmed);
    // 清空时一并清掉探活结论,免得设置页对着不存在的自建源继续告警。
    await setAccount(PANSOU_HEALTH_SETTING_KEY, trimmed ? "ok" : "");
    updated.push("pansouBaseUrl");
  }

  if (input.prowlarr) {
    if (input.prowlarr.baseURL !== undefined) {
      const trimmed = input.prowlarr.baseURL.trim();
      if (trimmed && !/^https?:\/\//.test(trimmed)) {
        return { ok: false, field: "prowlarr.baseURL", message: "baseURL 需以 http(s):// 开头" };
      }
      await setAccount(PROWLARR_BASE_URL_SETTING_KEY, trimmed);
      updated.push("prowlarr.baseURL");
    }
    if (input.prowlarr.apiKey !== undefined) {
      await setAccount(PROWLARR_API_KEY_SETTING_KEY, input.prowlarr.apiKey.trim());
      updated.push("prowlarr.apiKey");
    }
  }

  if (input.tmdbApiKey !== undefined) {
    await setAccount(TMDB_API_KEY_SETTING_KEY, input.tmdbApiKey.trim());
    updated.push("tmdbApiKey");
  }

  if (input.nullbr) {
    if (input.nullbr.baseUrl !== undefined) {
      const trimmed = input.nullbr.baseUrl.trim();
      if (trimmed) {
        try {
          const parsed = new URL(trimmed);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return { ok: false, field: "nullbr.baseUrl", message: "Nullbr baseUrl 需以 http(s):// 开头" };
          }
        } catch {
          return { ok: false, field: "nullbr.baseUrl", message: "Nullbr baseUrl 格式无效" };
        }
      }
      await setAccount(NULLBR_BASE_URL_SETTING_KEY, trimmed.replace(/\/+$/, ""));
      updated.push("nullbr.baseUrl");
    }
    if (input.nullbr.appId !== undefined) {
      await setAccount(NULLBR_APP_ID_SETTING_KEY, input.nullbr.appId.trim());
      updated.push("nullbr.appId");
    }
    if (input.nullbr.apiKey !== undefined) {
      await setAccount(NULLBR_API_KEY_SETTING_KEY, input.nullbr.apiKey.trim());
      updated.push("nullbr.apiKey");
    }
  }

  if (input.xiaoya) {
    if (!(await canAccountManageGlobalXiaoya(accountId))) {
      return {
        ok: false,
        field: "xiaoya",
        message: "只有站主可以修改小雅离线索引库全局配置。",
      };
    }
    if (input.xiaoya.baseUrl !== undefined) {
      const trimmed = input.xiaoya.baseUrl.trim();
      let normalized = "";
      if (trimmed) {
        try {
          normalized = normalizeXiaoyaBaseUrl(trimmed);
        } catch (error) {
          return {
            ok: false,
            field: "xiaoya.baseUrl",
            message: error instanceof Error ? error.message : "小雅索引地址无效",
          };
        }
      }
      await repository.setSetting(XIAOYA_BASE_URL_SETTING_KEY, normalized);
      updated.push("xiaoya.baseUrl");
    }
    if (input.xiaoya.syncIntervalHours !== undefined) {
      if (
        !Number.isInteger(input.xiaoya.syncIntervalHours) ||
        input.xiaoya.syncIntervalHours < MIN_XIAOYA_SYNC_INTERVAL_HOURS ||
        input.xiaoya.syncIntervalHours > MAX_XIAOYA_SYNC_INTERVAL_HOURS
      ) {
        return {
          ok: false,
          field: "xiaoya.syncIntervalHours",
          message: `同步间隔需为 ${MIN_XIAOYA_SYNC_INTERVAL_HOURS}~${MAX_XIAOYA_SYNC_INTERVAL_HOURS} 之间的整数`,
        };
      }
      await repository.setSetting(
        XIAOYA_SYNC_INTERVAL_HOURS_SETTING_KEY,
        String(input.xiaoya.syncIntervalHours),
      );
      updated.push("xiaoya.syncIntervalHours");
    }
    if (input.xiaoya.enabled !== undefined) {
      await repository.setSetting(XIAOYA_ENABLED_SETTING_KEY, input.xiaoya.enabled ? "1" : "0");
      updated.push("xiaoya.enabled");
    }
  }

  if (input.onlineDocs !== undefined) {
    if (!Array.isArray(input.onlineDocs)) {
      return { ok: false, field: "onlineDocs", message: "onlineDocs 必须为数组" };
    }
    const validProviders = new Set<StorageProvider>([
      "pan115",
      "quark",
      "uc",
      "guangya",
      "tianyi",
      "pan123",
    ]);
    const sanitized: OnlineDocSourceItem[] = [];
    for (let i = 0; i < input.onlineDocs.length; i += 1) {
      const item = input.onlineDocs[i];
      if (!item || typeof item !== "object") {
        return { ok: false, field: `onlineDocs[${i}]`, message: "在线文档配置项格式无效" };
      }
      if (item.providerType !== "qq_doc" && item.providerType !== "kdocs") {
        return {
          ok: false,
          field: `onlineDocs[${i}].providerType`,
          message: "在线文档类型仅支持 qq_doc 或 kdocs",
        };
      }
      const checked = validateOnlineDocUrl(item.url, item.providerType);
      if (!checked.ok || !checked.normalizedUrl) {
        return {
          ok: false,
          field: `onlineDocs[${i}].url`,
          message: checked.reason ?? "在线文档链接校验未通过",
        };
      }
      const driveProviders = Array.isArray(item.driveProviders)
        ? [...new Set(item.driveProviders.filter((p): p is StorageProvider => validProviders.has(p)))]
        : [];
      sanitized.push({
        id: item.id?.trim() || `doc_${i + 1}`,
        label: item.label?.trim() || checked.normalizedUrl,
        providerType: item.providerType,
        url: checked.normalizedUrl,
        enabled: Boolean(item.enabled),
        driveProviders,
      });
    }
    await setAccount(ONLINE_DOCS_SOURCES_SETTING_KEY, JSON.stringify(sanitized));
    updated.push("onlineDocs");
  }

  if (input.animeSources) {
    if (input.animeSources.animeGardenBaseUrl !== undefined) {
      const trimmed = input.animeSources.animeGardenBaseUrl.trim();
      if (trimmed) {
        try {
          const parsed = new URL(trimmed);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return {
              ok: false,
              field: "animeSources.animeGardenBaseUrl",
              message: "AnimeGarden 地址需以 http(s):// 开头",
            };
          }
        } catch {
          return {
            ok: false,
            field: "animeSources.animeGardenBaseUrl",
            message: "AnimeGarden 地址格式无效",
          };
        }
      }
      await setAccount(ANIME_GARDEN_BASE_URL_SETTING_KEY, trimmed.replace(/\/+$/, ""));
      updated.push("animeSources.animeGardenBaseUrl");
    }
    if (input.animeSources.mikanBaseUrl !== undefined) {
      const trimmed = input.animeSources.mikanBaseUrl.trim();
      if (trimmed) {
        try {
          const parsed = new URL(trimmed);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return {
              ok: false,
              field: "animeSources.mikanBaseUrl",
              message: "Mikan 地址需以 http(s):// 开头",
            };
          }
        } catch {
          return {
            ok: false,
            field: "animeSources.mikanBaseUrl",
            message: "Mikan 地址格式无效",
          };
        }
      }
      await setAccount(MIKAN_BASE_URL_SETTING_KEY, trimmed.replace(/\/+$/, ""));
      updated.push("animeSources.mikanBaseUrl");
    }
    if (input.animeSources.enabled !== undefined) {
      await setAccount(ANIME_SOURCES_ENABLED_SETTING_KEY, input.animeSources.enabled ? "1" : "0");
      updated.push("animeSources.enabled");
    }
  }

  if (input.transferFileFilter !== undefined) {
    if (!input.transferFileFilter || typeof input.transferFileFilter !== "object" || Array.isArray(input.transferFileFilter)) {
      return { ok: false, field: "transferFileFilter", message: "转存过滤配置格式无效" };
    }
    for (const key of ["movieMinSizeMb", "episodeMinSizeMb", "episodeMaxSizeMb"] as const) {
      const value = input.transferFileFilter[key];
      if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
        return { ok: false, field: `transferFileFilter.${key}`, message: "体积限制不能为负数，0 表示不限制" };
      }
    }
    const current = await getTransferFileFilterConfig(getAccountScopedSettings(accountId, repository));
    const merged = normalizeTransferFileFilterConfig({
      ...current,
      ...input.transferFileFilter,
    });
    if (merged.episodeMaxSizeMb > 0 && merged.episodeMinSizeMb > merged.episodeMaxSizeMb) {
      return {
        ok: false,
        field: "transferFileFilter",
        message: "剧集单集最大体积不能小于最小体积",
      };
    }
    await setAccount(TRANSFER_FILE_FILTER_SETTING_KEY, JSON.stringify(merged));
    updated.push("transferFileFilter");
  }

  if (input.hdhive !== undefined) {
    if (!input.hdhive || typeof input.hdhive !== "object" || Array.isArray(input.hdhive)) {
      return { ok: false, field: "hdhive", message: "HDHive 配置格式无效" };
    }
    let normalizedBaseUrl: string | undefined;
    if (input.hdhive.baseUrl !== undefined) {
      const trimmed = input.hdhive.baseUrl.trim();
      if (trimmed) {
        try {
          normalizedBaseUrl = validateHdhiveBaseUrl(trimmed);
        } catch (error) {
          return {
            ok: false,
            field: "hdhive.baseUrl",
            message: error instanceof Error ? error.message : "HDHive 服务地址无效",
          };
        }
      } else {
        normalizedBaseUrl = "";
      }
    }
    let normalizedBrokerUrl: string | undefined;
    if (input.hdhive.oauthBrokerUrl !== undefined) {
      const trimmed = input.hdhive.oauthBrokerUrl.trim();
      if (trimmed) {
        try {
          normalizedBrokerUrl = validateHdhiveOAuthBrokerUrl(trimmed);
        } catch (error) {
          return {
            ok: false,
            field: "hdhive.oauthBrokerUrl",
            message: error instanceof Error ? error.message : "HDHive OAuth Broker 地址无效",
          };
        }
      } else {
        normalizedBrokerUrl = "";
      }
    }
    if (
      input.hdhive.authMode !== undefined &&
      input.hdhive.authMode !== "own_openapi" &&
      input.hdhive.authMode !== "oauth_broker" &&
      input.hdhive.authMode !== "manual_token"
    ) {
      return {
        ok: false,
        field: "hdhive.authMode",
        message: "HDHive 接入模式仅支持 own_openapi、oauth_broker 或 manual_token",
      };
    }

    let nextTokensJson: string | undefined;
    if (input.hdhive.manualTokenInput !== undefined) {
      const trimmedManual = input.hdhive.manualTokenInput.trim();
      if (trimmedManual) {
        try {
          const parsedBundle = parseManualHdhiveTokenInput(trimmedManual);
          nextTokensJson = JSON.stringify(parsedBundle);
        } catch (error) {
          return {
            ok: false,
            field: "hdhive.manualTokenInput",
            message:
              error instanceof HdhiveAuthError
                ? error.message
                : "HDHive Token 格式无效",
          };
        }
      } else if (
        input.hdhive.accessToken === undefined &&
        input.hdhive.refreshToken === undefined
      ) {
        nextTokensJson = "";
      }
    } else if (
      input.hdhive.accessToken !== undefined ||
      input.hdhive.refreshToken !== undefined
    ) {
      const existingRaw = await getAccountScopedSettings(accountId, repository).getSetting(
        HDHIVE_TOKENS_JSON_SETTING_KEY,
      );
      const existing = parseHdhiveTokensJson(existingRaw);
      const nextAccess =
        input.hdhive.accessToken !== undefined
          ? input.hdhive.accessToken.trim()
          : (existing?.accessToken ?? "");
      const nextRefresh =
        input.hdhive.refreshToken !== undefined
          ? input.hdhive.refreshToken.trim()
          : (existing?.refreshToken ?? "");
      if (!nextAccess && !nextRefresh) {
        nextTokensJson = "";
      } else {
        nextTokensJson = JSON.stringify({
          accessToken: nextAccess,
          ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
          ...(existing?.expiresAt ? { expiresAt: existing.expiresAt } : {}),
          ...(existing?.tokenType ? { tokenType: existing.tokenType } : {}),
          updatedAt: new Date().toISOString(),
        });
      }
    }

    if (input.hdhive.enabled !== undefined) {
      await setAccount(HDHIVE_ENABLED_SETTING_KEY, input.hdhive.enabled ? "1" : "0");
      updated.push("hdhive.enabled");
    }
    if (input.hdhive.authMode !== undefined) {
      await setAccount(HDHIVE_AUTH_MODE_SETTING_KEY, input.hdhive.authMode);
      updated.push("hdhive.authMode");
    }
    if (normalizedBaseUrl !== undefined) {
      await setAccount(HDHIVE_BASE_URL_SETTING_KEY, normalizedBaseUrl);
      updated.push("hdhive.baseUrl");
    }
    if (input.hdhive.clientId !== undefined) {
      await setAccount(HDHIVE_CLIENT_ID_SETTING_KEY, input.hdhive.clientId.trim());
      updated.push("hdhive.clientId");
    }
    if (input.hdhive.clientSecret !== undefined) {
      await setAccount(HDHIVE_CLIENT_SECRET_SETTING_KEY, input.hdhive.clientSecret.trim());
      updated.push("hdhive.clientSecret");
    }
    if (input.hdhive.apiKey !== undefined) {
      await setAccount(HDHIVE_API_KEY_SETTING_KEY, input.hdhive.apiKey.trim());
      updated.push("hdhive.apiKey");
    }
    if (normalizedBrokerUrl !== undefined) {
      await setAccount(HDHIVE_OAUTH_BROKER_URL_SETTING_KEY, normalizedBrokerUrl);
      updated.push("hdhive.oauthBrokerUrl");
    }
    if (input.hdhive.oauthBrokerSecret !== undefined) {
      await setAccount(
        HDHIVE_OAUTH_BROKER_SECRET_SETTING_KEY,
        input.hdhive.oauthBrokerSecret.trim(),
      );
      updated.push("hdhive.oauthBrokerSecret");
    }
    if (nextTokensJson !== undefined) {
      await setAccount(HDHIVE_TOKENS_JSON_SETTING_KEY, nextTokensJson);
      updated.push("hdhive.tokens");
    }
  }

  if (input.juying !== undefined) {
    if (!input.juying || typeof input.juying !== "object" || Array.isArray(input.juying)) {
      return { ok: false, field: "juying", message: "聚影配置格式无效" };
    }
    let normalizedBaseUrl: string | undefined;
    if (input.juying.baseUrl !== undefined) {
      const trimmed = input.juying.baseUrl.trim();
      if (trimmed) {
        try {
          normalizedBaseUrl = validateJuyingBaseUrl(trimmed);
        } catch (error) {
          return {
            ok: false,
            field: "juying.baseUrl",
            message: error instanceof Error ? error.message : "聚影服务地址无效",
          };
        }
      } else {
        normalizedBaseUrl = "";
      }
    }
    if (input.juying.enabled !== undefined) {
      await setAccount(JUYING_ENABLED_SETTING_KEY, input.juying.enabled ? "1" : "0");
      updated.push("juying.enabled");
    }
    if (normalizedBaseUrl !== undefined) {
      await setAccount(JUYING_BASE_URL_SETTING_KEY, normalizedBaseUrl);
      updated.push("juying.baseUrl");
    }
    if (input.juying.username !== undefined) {
      await setAccount(JUYING_USERNAME_SETTING_KEY, input.juying.username.trim());
      updated.push("juying.username");
    }
    if (input.juying.password !== undefined) {
      await setAccount(JUYING_PASSWORD_SETTING_KEY, input.juying.password.trim());
      updated.push("juying.password");
    }
  }

  if (input.communityUnlockBudget !== undefined) {
    if (
      !input.communityUnlockBudget ||
      typeof input.communityUnlockBudget !== "object" ||
      Array.isArray(input.communityUnlockBudget)
    ) {
      return {
        ok: false,
        field: "communityUnlockBudget",
        message: "社区积分预算配置格式无效",
      };
    }
    for (const key of ["maxCostPerItem", "maxCostPerTitle"] as const) {
      const val = input.communityUnlockBudget[key];
      if (
        val !== undefined &&
        (typeof val !== "number" || !Number.isInteger(val) || val < 0)
      ) {
        return {
          ok: false,
          field: `communityUnlockBudget.${key}`,
          message: "积分上限必须为非负整数",
        };
      }
    }
    const current = await resolveCommunityUnlockBudget(
      getAccountScopedSettings(accountId, repository),
    );
    const merged = normalizeCommunityUnlockBudget({
      ...current,
      ...input.communityUnlockBudget,
    });
    await setAccount(COMMUNITY_UNLOCK_BUDGET_SETTING_KEY, JSON.stringify(merged));
    updated.push("communityUnlockBudget");
  }

  if (input.checkin !== undefined) {
    if (!input.checkin || typeof input.checkin !== "object" || Array.isArray(input.checkin)) {
      return { ok: false, field: "checkin", message: "自动签到配置格式无效" };
    }
    if (
      input.checkin.windowStartHour !== undefined &&
      (!Number.isInteger(input.checkin.windowStartHour) ||
        input.checkin.windowStartHour < 0 ||
        input.checkin.windowStartHour > 23)
    ) {
      return {
        ok: false,
        field: "checkin.windowStartHour",
        message: "错峰起始小时必须为 0~23 之间的整数",
      };
    }
    if (
      input.checkin.windowEndHour !== undefined &&
      (!Number.isInteger(input.checkin.windowEndHour) ||
        input.checkin.windowEndHour < 1 ||
        input.checkin.windowEndHour > 24)
    ) {
      return {
        ok: false,
        field: "checkin.windowEndHour",
        message: "错峰结束小时必须为 1~24 之间的整数",
      };
    }

    const hasSchedulePatch =
      input.checkin.enabled !== undefined ||
      input.checkin.timeZone !== undefined ||
      input.checkin.windowStartHour !== undefined ||
      input.checkin.windowEndHour !== undefined ||
      input.checkin.channels !== undefined ||
      input.checkin.juyingLuckyEnabled !== undefined;

    const hasQuarkPatch =
      input.checkin.quarkPasteUrl !== undefined ||
      input.checkin.kps !== undefined ||
      input.checkin.sign !== undefined ||
      input.checkin.vcode !== undefined ||
      input.checkin.fr !== undefined ||
      input.checkin.clearQuarkParams !== undefined;

    const schedulePatch: Partial<CheckinScheduleConfig> | undefined = hasSchedulePatch
      ? {
          ...(input.checkin.enabled !== undefined ? { enabled: Boolean(input.checkin.enabled) } : {}),
          ...(input.checkin.timeZone !== undefined ? { timeZone: input.checkin.timeZone } : {}),
          ...(input.checkin.windowStartHour !== undefined
            ? { windowStartHour: input.checkin.windowStartHour }
            : {}),
          ...(input.checkin.windowEndHour !== undefined
            ? { windowEndHour: input.checkin.windowEndHour }
            : {}),
          ...(input.checkin.channels !== undefined
            ? {
                channels: {
                  hdhive: Boolean(input.checkin.channels.hdhive),
                  juying: Boolean(input.checkin.channels.juying),
                  quark: Boolean(input.checkin.channels.quark),
                  hdhaven: Boolean(input.checkin.channels.hdhaven),
                  dian115: Boolean(input.checkin.channels.dian115),
                  woniu: Boolean(input.checkin.channels.woniu),
                  // 115 枫叶高危风控红线：服务端强制关闭自动签到
                  pan115: false,
                },
              }
            : {}),
          ...(input.checkin.juyingLuckyEnabled !== undefined
            ? { juyingLuckyEnabled: Boolean(input.checkin.juyingLuckyEnabled) }
            : {}),
        }
      : undefined;

    try {
      await saveCheckinSettingsForAccount(
        accountId,
        {
          ...(schedulePatch ? { config: schedulePatch } : {}),
          ...(input.checkin.quarkPasteUrl !== undefined
            ? { quarkPasteUrl: input.checkin.quarkPasteUrl }
            : {}),
          ...(input.checkin.kps !== undefined ? { quarkKps: input.checkin.kps } : {}),
          ...(input.checkin.sign !== undefined ? { quarkSign: input.checkin.sign } : {}),
          ...(input.checkin.vcode !== undefined ? { quarkVcode: input.checkin.vcode } : {}),
          ...(input.checkin.fr !== undefined ? { quarkFr: input.checkin.fr } : {}),
          ...(input.checkin.clearQuarkParams !== undefined
            ? { clearQuarkParams: input.checkin.clearQuarkParams }
            : {}),
        },
        {
          settings: getAccountScopedSettings(accountId, repository),
          writeSetting: (_acct, key, value) => setAccount(key, value),
        },
      );
    } catch (error) {
      return {
        ok: false,
        field: input.checkin.quarkPasteUrl !== undefined ? "checkin.quarkPasteUrl" : "checkin",
        message: error instanceof Error ? error.message : "自动签到配置校验失败",
      };
    }

    if (hasSchedulePatch) {
      updated.push("checkin.schedule");
    }
    if (hasQuarkPatch) {
      updated.push("checkin.quarkParams");
    }
  }

  if (input.pan115Life !== undefined) {
    if (!Array.isArray(input.pan115Life)) {
      return { ok: false, field: "pan115Life", message: "pan115Life 必须为数组" };
    }
    const ownedStorages = await repository.listConnectedStorages(accountId);
    const ownedPan115Ids = new Set(
      ownedStorages
        .filter((s) => s.accountId === accountId && s.provider === "pan115")
        .map((s) => s.id),
    );
    for (let i = 0; i < input.pan115Life.length; i += 1) {
      const entry = input.pan115Life[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return { ok: false, field: `pan115Life[${i}]`, message: "115 生活事件配置项格式无效" };
      }
      if (typeof entry.connectedStorageId !== "string" || !entry.connectedStorageId.trim()) {
        return {
          ok: false,
          field: `pan115Life[${i}].connectedStorageId`,
          message: "缺少有效的 connectedStorageId",
        };
      }
      if (!ownedPan115Ids.has(entry.connectedStorageId.trim())) {
        return {
          ok: false,
          field: `pan115Life[${i}].connectedStorageId`,
          message: "指定的网盘不存在、不属于当前账号或不是 115 网盘",
        };
      }
      if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
        return {
          ok: false,
          field: `pan115Life[${i}].enabled`,
          message: "enabled 必须为布尔值",
        };
      }
      if (
        entry.pollIntervalSeconds !== undefined &&
        (typeof entry.pollIntervalSeconds !== "number" ||
          !Number.isInteger(entry.pollIntervalSeconds) ||
          entry.pollIntervalSeconds < MIN_PAN115_LIFE_POLL_SECONDS ||
          entry.pollIntervalSeconds > MAX_PAN115_LIFE_POLL_SECONDS)
      ) {
        return {
          ok: false,
          field: `pan115Life[${i}].pollIntervalSeconds`,
          message: `轮询间隔必须为 ${MIN_PAN115_LIFE_POLL_SECONDS}~${MAX_PAN115_LIFE_POLL_SECONDS} 秒之间的整数`,
        };
      }
      if (
        entry.debounceSeconds !== undefined &&
        (typeof entry.debounceSeconds !== "number" ||
          !Number.isInteger(entry.debounceSeconds) ||
          entry.debounceSeconds < MIN_PAN115_LIFE_DEBOUNCE_SECONDS ||
          entry.debounceSeconds > MAX_PAN115_LIFE_DEBOUNCE_SECONDS)
      ) {
        return {
          ok: false,
          field: `pan115Life[${i}].debounceSeconds`,
          message: `防抖窗口必须为 ${MIN_PAN115_LIFE_DEBOUNCE_SECONDS}~${MAX_PAN115_LIFE_DEBOUNCE_SECONDS} 秒之间的整数`,
        };
      }
    }

    const { savePan115LifeSettingsForAccount } = await import("../pan115-life-runtime");
    for (let i = 0; i < input.pan115Life.length; i += 1) {
      const entry = input.pan115Life[i]!;
      try {
        await savePan115LifeSettingsForAccount(accountId, {
          connectedStorageId: entry.connectedStorageId.trim(),
          ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
          ...(entry.pollIntervalSeconds !== undefined
            ? { pollIntervalSeconds: entry.pollIntervalSeconds }
            : {}),
          ...(entry.debounceSeconds !== undefined
            ? { debounceSeconds: entry.debounceSeconds }
            : {}),
        });
      } catch (error) {
        return {
          ok: false,
          field: `pan115Life[${i}]`,
          message: error instanceof Error ? error.message : "保存 115 生活事件配置失败",
        };
      }
    }
    if (input.pan115Life.length > 0) {
      updated.push("pan115Life");
    }
  }

  if (input.push) {
    for (const key of PUSH_CHANNEL_KEYS) {
      const value = input.push[key];
      if (value !== undefined) {
        await setAccount(`push_${key}`, value.trim());
        updated.push(`push.${key}`);
      }
    }
  }

  return { ok: true, updated };
}
