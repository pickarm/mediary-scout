import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TRANSFER_FILE_FILTER_CONFIG,
  parseTransferFileFilterSetting,
  SELECTION_PREFERENCE_1080P,
  SELECTION_PREFERENCE_4K,
  type OnlineDocSourceItem,
} from "@media-track/workflow";
import { DEFAULT_COMMUNITY_UNLOCK_BUDGET } from "@media-track/workflow/community";
import { DEFAULT_CHECKIN_SCHEDULE_CONFIG } from "@media-track/workflow/checkin-config";

const state = vi.hoisted(() => ({
  ownSettings: new Map<string, string>(),
  globalSettings: new Map<string, string>(),
  writes: [] as Array<{ key: string; value: string }>,
  canManageXiaoya: true,
  storages: [] as Array<{ id: string; accountId: string; provider: string; label: string | null }>,
  pan115LifeItems: [] as Array<{
    connectedStorageId: string;
    storageLabel: string;
    storageStatus: string;
    cursor: {
      connectedStorageId: string;
      enabled: boolean;
      pollIntervalSeconds: number;
      debounceSeconds: number;
      lastEventId: string | null;
      lastEventTime: number;
      consecutive405Count: number;
      cooldownUntil: string | null;
      circuitState: "closed" | "cooldown" | "paused" | "auth_failed";
      lastError: string | null;
      lastErrorCode: string | null;
      lastPolledAt: string | null;
      lastSuccessAt: string | null;
      lastEventCount: number;
      updatedAt: string;
      statusLabel: string;
    };
    watchedSummary: {
      strmMappingCount: number;
      scanRootCount: number;
      acquisitionTargetCount: number;
    };
  }>,
  pan115LifeSaves: [] as Array<{
    accountId: string;
    connectedStorageId: string;
    enabled?: boolean;
    pollIntervalSeconds?: number;
    debounceSeconds?: number;
  }>,
}));

vi.mock("../workflow-runtime", () => ({
  LLM_BASE_URL_SETTING_KEY: "llm_base_url",
  LLM_API_KEY_SETTING_KEY: "llm_api_key",
  LLM_MODEL_ID_SETTING_KEY: "llm_model_id",
  QUALITY_PREFERENCE_SETTING_KEY: "quality_preference",
  SELECTION_PREFERENCE_SETTING_KEY: "selection_preference",
  PREFERRED_LANGUAGE_SETTING_KEY: "preferred_language",
  DAILY_SWEEP_TIME_SETTING_KEY: "daily_sweep_time",
  PANSOU_BASE_URL_SETTING_KEY: "pansou_base_url",
  PANSOU_HEALTH_SETTING_KEY: "pansou_health",
  PROWLARR_BASE_URL_SETTING_KEY: "prowlarr_base_url",
  PROWLARR_API_KEY_SETTING_KEY: "prowlarr_api_key",
  TMDB_API_KEY_SETTING_KEY: "tmdb_api_key",
  NULLBR_APP_ID_SETTING_KEY: "nullbr_app_id",
  NULLBR_API_KEY_SETTING_KEY: "nullbr_api_key",
  NULLBR_BASE_URL_SETTING_KEY: "nullbr_base_url",
  ONLINE_DOCS_SOURCES_SETTING_KEY: "online_docs_sources",
  ANIME_SOURCES_ENABLED_SETTING_KEY: "anime_sources_enabled",
  ANIME_GARDEN_BASE_URL_SETTING_KEY: "anime_garden_base_url",
  MIKAN_BASE_URL_SETTING_KEY: "mikan_base_url",
  TRANSFER_FILE_FILTER_SETTING_KEY: "transfer_file_filter_config",
  getWorkflowRepository: () => ({
    setAccountSetting: async (_accountId: string, key: string, value: string) => {
      state.writes.push({ key, value });
      state.ownSettings.set(key, value);
    },
    setSetting: async (key: string, value: string) => {
      state.writes.push({ key, value });
      state.globalSettings.set(key, value);
    },
    listConnectedStorages: async (accountId: string) =>
      state.storages.filter((s) => s.accountId === accountId),
  }),
  getAccountScopedSettings: () => ({
    getSetting: async (key: string) => state.ownSettings.get(key) ?? state.globalSettings.get(key) ?? null,
    getOwnSetting: async (key: string) => state.ownSettings.get(key) ?? null,
  }),
  readRawSelectionPreference: async (repository: {
    getSetting(key: string): Promise<string | null>;
    getOwnSetting?: (key: string) => Promise<string | null>;
  }) => {
    const own = repository.getOwnSetting
      ? await repository.getOwnSetting("selection_preference")
      : null;
    return own !== null ? own : repository.getSetting("selection_preference");
  },
  getLlmConfig: async () => ({
    baseURL: undefined,
    apiKey: undefined,
    modelId: undefined,
  }),
  getQualityPreference: async (repository: { getSetting(key: string): Promise<string | null> }) => {
    const value = (await repository.getSetting("quality_preference"))?.trim();
    return value === "high" || value === "medium" ? value : undefined;
  },
  getSelectionPreference: async () => undefined,
  getPreferredLanguage: async () => "中文",
  getDailySweepTime: async () => "03:00",
  getProwlarrConfig: async () => ({ baseURL: "", apiKey: undefined }),
  getNullbrConfig: async (repository: { getSetting(key: string): Promise<string | null> }) => ({
    appId: (await repository.getSetting("nullbr_app_id"))?.trim() || undefined,
    apiKey: (await repository.getSetting("nullbr_api_key"))?.trim() || undefined,
    baseUrl: (await repository.getSetting("nullbr_base_url"))?.trim() || "https://api.nullbr.eu.org",
  }),
  getOnlineDocsSources: async (repository: { getSetting(key: string): Promise<string | null> }): Promise<OnlineDocSourceItem[]> => {
    const raw = await repository.getSetting("online_docs_sources");
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as OnlineDocSourceItem[]) : [];
    } catch {
      return [];
    }
  },
  getAnimeSourcesConfig: async (repository: { getSetting(key: string): Promise<string | null> }) => ({
    enabled: (await repository.getSetting("anime_sources_enabled"))?.trim() === "1",
    animeGardenBaseUrl:
      (await repository.getSetting("anime_garden_base_url"))?.trim() ||
      "https://api.animes.garden/resources",
    mikanBaseUrl: (await repository.getSetting("mikan_base_url"))?.trim() || "https://mikanani.me",
    dbAnimeGardenBaseUrl: (await repository.getSetting("anime_garden_base_url"))?.trim() ?? "",
    dbMikanBaseUrl: (await repository.getSetting("mikan_base_url"))?.trim() ?? "",
    fromEnv: false,
  }),
  getTransferFileFilterConfig: async (repository: { getSetting(key: string): Promise<string | null> }) =>
    parseTransferFileFilterSetting(await repository.getSetting("transfer_file_filter_config")),
}));

vi.mock("../xiaoya-runtime", () => ({
  MIN_XIAOYA_SYNC_INTERVAL_HOURS: 1,
  MAX_XIAOYA_SYNC_INTERVAL_HOURS: 168,
  XIAOYA_BASE_URL_SETTING_KEY: "xiaoya_base_url",
  XIAOYA_ENABLED_SETTING_KEY: "xiaoya_enabled",
  XIAOYA_SYNC_INTERVAL_HOURS_SETTING_KEY: "xiaoya_sync_interval_hours",
  canAccountManageGlobalXiaoya: async () => state.canManageXiaoya,
  getXiaoyaConfigView: async () => ({
    enabled: state.globalSettings.get("xiaoya_enabled") === "1",
    baseUrl: state.globalSettings.get("xiaoya_base_url") || "https://ailg.ggbond.org",
    dbBaseUrl: state.globalSettings.get("xiaoya_base_url") || "",
    syncIntervalHours: Number(state.globalSettings.get("xiaoya_sync_interval_hours") || 24),
    fromEnv: false,
    status: {
      lastSyncedAt: null,
      lastResult: "idle",
      lastError: null,
      mountCount: 0,
      entryCount: 0,
      files: {},
    },
  }),
}));

vi.mock("../pan115-life-runtime", () => ({
  getPan115LifeOverviewForAccount: async () => ({
    items: state.pan115LifeItems,
    rehearsalMode: false,
    autoPollDisabled: false,
  }),
  savePan115LifeSettingsForAccount: async (
    accountId: string,
    input: {
      connectedStorageId: string;
      enabled?: boolean;
      pollIntervalSeconds?: number;
      debounceSeconds?: number;
    },
  ) => {
    state.pan115LifeSaves.push({ accountId, ...input });
    const found = state.pan115LifeItems.find(
      (item) => item.connectedStorageId === input.connectedStorageId,
    );
    if (found) {
      if (input.enabled !== undefined) found.cursor.enabled = input.enabled;
      if (input.pollIntervalSeconds !== undefined) {
        found.cursor.pollIntervalSeconds = input.pollIntervalSeconds;
      }
      if (input.debounceSeconds !== undefined) {
        found.cursor.debounceSeconds = input.debounceSeconds;
      }
    }
    return found ?? state.pan115LifeItems[0]!;
  },
}));

import {
  isMaskedPlaceholder,
  maskSecret,
  readAgentConfig,
  writeAgentConfig,
} from "./config-io";

beforeEach(() => {
  state.ownSettings.clear();
  state.globalSettings.clear();
  state.writes.length = 0;
  state.canManageXiaoya = true;
  state.storages = [];
  state.pan115LifeItems = [];
  state.pan115LifeSaves = [];
});

describe("maskSecret", () => {
  it("masks a long secret keeping the last 4 chars", () => {
    expect(maskSecret("sk-abcdefghijklmnop")).toBe("***mnop");
  });

  it("fully masks a short secret", () => {
    expect(maskSecret("abc123")).toBe("***");
  });

  it("returns null for empty / whitespace / nullish", () => {
    expect(maskSecret(null)).toBeNull();
    expect(maskSecret(undefined)).toBeNull();
    expect(maskSecret("")).toBeNull();
    expect(maskSecret("   ")).toBeNull();
  });
});

describe("isMaskedPlaceholder", () => {
  it("detects a masked value being echoed back", () => {
    expect(isMaskedPlaceholder("***mnop")).toBe(true);
    expect(isMaskedPlaceholder("sk-***7f2a")).toBe(true);
    expect(isMaskedPlaceholder("***")).toBe(true);
  });

  it("passes a genuine new secret", () => {
    expect(isMaskedPlaceholder("sk-realkey123456")).toBe(false);
    expect(isMaskedPlaceholder("https://api.example.com")).toBe(false);
  });
});

describe("writeAgentConfig selection preference compatibility", () => {
  it("normalizes selectionPreference and writes only the canonical setting", async () => {
    const result = await writeAgentConfig("acct_alice", {
      selectionPreference: "  优先 HDR10\r\n避开杜比视界  ",
    });

    expect(result).toEqual({ ok: true, updated: ["selectionPreference"] });
    expect(state.writes).toEqual([
      { key: "selection_preference", value: "优先 HDR10\n避开杜比视界" },
    ]);
  });

  it("maps legacy high and medium values onto the canonical presets", async () => {
    const high = await writeAgentConfig("acct_alice", { qualityPreference: "high" });
    expect(high).toEqual({ ok: true, updated: ["qualityPreference"] });
    expect(state.writes).toEqual([
      { key: "selection_preference", value: SELECTION_PREFERENCE_4K },
    ]);

    state.writes.length = 0;
    const medium = await writeAgentConfig("acct_alice", { qualityPreference: "medium" });
    expect(medium).toEqual({ ok: true, updated: ["qualityPreference"] });
    expect(state.writes).toEqual([
      { key: "selection_preference", value: SELECTION_PREFERENCE_1080P },
    ]);
  });

  it("clears the canonical setting for legacy any and empty values", async () => {
    expect(await writeAgentConfig("acct_alice", { qualityPreference: "any" })).toEqual({
      ok: true,
      updated: ["qualityPreference"],
    });
    expect(state.writes).toEqual([{ key: "selection_preference", value: "" }]);

    state.writes.length = 0;
    expect(await writeAgentConfig("acct_alice", { qualityPreference: "" })).toEqual({
      ok: true,
      updated: ["qualityPreference"],
    });
    expect(state.writes).toEqual([{ key: "selection_preference", value: "" }]);
  });

  it("lets a valid new value win over a valid legacy value", async () => {
    const result = await writeAgentConfig("acct_alice", {
      selectionPreference: "优先 HDR10",
      qualityPreference: "medium",
    });

    expect(result).toEqual({ ok: true, updated: ["selectionPreference"] });
    expect(state.writes).toEqual([
      { key: "selection_preference", value: "优先 HDR10" },
    ]);
  });

  it.each([
    ["selectionPreference", null],
    ["selectionPreference", "优".repeat(501)],
    ["qualityPreference", null],
    ["qualityPreference", "4K"],
    ["qualityPreference", "ultra"],
  ] as const)("rejects invalid %s value %j before writing", async (field, value) => {
    const input =
      field === "selectionPreference"
        ? { selectionPreference: value, qualityPreference: "high" }
        : { selectionPreference: "优先 HDR10", qualityPreference: value };

    const result = await writeAgentConfig("acct_alice", input);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.field).toBe(field);
    }
    expect(state.writes).toEqual([]);
  });

  it("leaves the preference unchanged when neither field is supplied", async () => {
    expect(await writeAgentConfig("acct_alice", {})).toEqual({
      ok: true,
      updated: [],
    });
    expect(state.writes).toEqual([]);
  });
});

describe("readAgentConfig selection preference compatibility", () => {
  it("exposes the legacy tier only while no new value has been saved", async () => {
    state.globalSettings.set("quality_preference", "high");

    const config = await readAgentConfig("acct_alice");

    expect(config.qualityPreference).toBe("high");
    expect(config.selectionPreference).toBeUndefined();
  });

  it("keeps an account-owned empty value from falling back to global", async () => {
    state.ownSettings.set("selection_preference", "");
    state.globalSettings.set("selection_preference", "优先 HDR10");
    state.globalSettings.set("quality_preference", "medium");

    const config = await readAgentConfig("acct_alice");

    expect(config.selectionPreference).toBeUndefined();
    expect(config.qualityPreference).toBeUndefined();
  });

  it("uses the global new value when the account owns no value", async () => {
    state.globalSettings.set("selection_preference", "优先 HDR10");
    state.globalSettings.set("quality_preference", "medium");

    const config = await readAgentConfig("acct_alice");

    expect(config.selectionPreference).toBe("优先 HDR10");
    expect(config.qualityPreference).toBeUndefined();
  });

  it("reports the legacy tier only when the effective canonical preset matches it", async () => {
    state.ownSettings.set("selection_preference", SELECTION_PREFERENCE_4K);
    state.globalSettings.set("quality_preference", "medium");

    const config = await readAgentConfig("acct_alice");

    expect(config.selectionPreference).toBe(SELECTION_PREFERENCE_4K);
    expect(config.qualityPreference).toBe("high");
  });
});

describe("波次 1 新增配置读写与安全校验", () => {
  it("readAgentConfig 对 nullbr.appId 与 nullbr.apiKey 脱敏返回且返回默认硬过滤", async () => {
    state.ownSettings.set("nullbr_app_id", "app_1234567890");
    state.ownSettings.set("nullbr_api_key", "key_secret_abcd");

    const config = await readAgentConfig("acct_alice");

    expect(config.nullbr).toEqual({
      baseUrl: "https://api.nullbr.eu.org",
      appId: "***7890",
      apiKey: "***abcd",
    });
    expect(config.transferFileFilter).toEqual(DEFAULT_TRANSFER_FILE_FILTER_CONFIG);
  });

  it("writeAgentConfig 拒绝写入 nullbr.appId 与 nullbr.apiKey 含 *** 占位符", async () => {
    const badAppId = await writeAgentConfig("acct_alice", {
      nullbr: { appId: "***7890" },
    });
    expect(badAppId.ok).toBe(false);
    if (!badAppId.ok) {
      expect(badAppId.field).toBe("nullbr.appId");
    }

    const badApiKey = await writeAgentConfig("acct_alice", {
      nullbr: { apiKey: "***abcd" },
    });
    expect(badApiKey.ok).toBe(false);
    if (!badApiKey.ok) {
      expect(badApiKey.field).toBe("nullbr.apiKey");
    }
    expect(state.writes).toEqual([]);
  });

  it("writeAgentConfig 强校验 onlineDocs 的 providerType 与 SSRF 域名白名单", async () => {
    const badType = await writeAgentConfig("acct_alice", {
      onlineDocs: [
        {
          id: "d1",
          label: "非法类型",
          providerType: "evil_doc" as unknown as "qq_doc",
          url: "https://docs.qq.com/sheet/test",
          enabled: true,
          driveProviders: ["pan115"],
        },
      ],
    });
    expect(badType.ok).toBe(false);
    if (!badType.ok) {
      expect(badType.field).toBe("onlineDocs[0].providerType");
    }

    const badUrl = await writeAgentConfig("acct_alice", {
      onlineDocs: [
        {
          id: "d2",
          label: "内网探测",
          providerType: "qq_doc",
          url: "http://127.0.0.1:8080/sheet",
          enabled: true,
          driveProviders: ["pan115"],
        },
      ],
    });
    expect(badUrl.ok).toBe(false);
    if (!badUrl.ok) {
      expect(badUrl.field).toBe("onlineDocs[0].url");
    }
    expect(state.writes).toEqual([]);

    const good = await writeAgentConfig("acct_alice", {
      onlineDocs: [
        {
          id: "d3",
          label: "公开腾讯表",
          providerType: "qq_doc",
          url: "https://docs.qq.com/sheet/DQ123",
          enabled: true,
          driveProviders: ["pan115", "quark"],
        },
      ],
    });
    expect(good).toEqual({ ok: true, updated: ["onlineDocs"] });
  });

  it("writeAgentConfig 校验 transferFileFilter 负数与单集最大小于最小体积错误", async () => {
    const negative = await writeAgentConfig("acct_alice", {
      transferFileFilter: { movieMinSizeMb: -10 },
    });
    expect(negative.ok).toBe(false);
    if (!negative.ok) {
      expect(negative.field).toBe("transferFileFilter.movieMinSizeMb");
    }

    const inverted = await writeAgentConfig("acct_alice", {
      transferFileFilter: { episodeMinSizeMb: 800, episodeMaxSizeMb: 300 },
    });
    expect(inverted.ok).toBe(false);
    if (!inverted.ok) {
      expect(inverted.field).toBe("transferFileFilter");
      expect(inverted.message).toContain("不能小于");
    }
    expect(state.writes).toEqual([]);

    const valid = await writeAgentConfig("acct_alice", {
      transferFileFilter: { movieMinSizeMb: 1024, excludeKeywords: ["预告", "Sample"] },
    });
    expect(valid).toEqual({ ok: true, updated: ["transferFileFilter"] });
    const config = await readAgentConfig("acct_alice");
    expect(config.transferFileFilter.movieMinSizeMb).toBe(1024);
    expect(config.transferFileFilter.excludeKeywords).toEqual(["预告", "Sample"]);
  });

  it("writeAgentConfig 拒绝非站主修改小雅全局配置", async () => {
    state.canManageXiaoya = false;
    const denied = await writeAgentConfig("acct_member", {
      xiaoya: { enabled: true },
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.field).toBe("xiaoya");
    }
    expect(state.writes).toEqual([]);
  });
});

describe("波次 2 社区源与积分预算配置读写及安全校验", () => {
  it("readAgentConfig 对 HDHive 与聚影全部 6 项敏感字段脱敏并返回默认预算", async () => {
    state.ownSettings.set("hdhive_enabled", "1");
    state.ownSettings.set("hdhive_auth_mode", "oauth_broker");
    state.ownSettings.set("hdhive_base_url", "https://re0.me");
    state.ownSettings.set("hdhive_client_id", "cid_1");
    state.ownSettings.set("hdhive_client_secret", "hd_client_sec_1111");
    state.ownSettings.set("hdhive_api_key", "hd_api_key_2222");
    state.ownSettings.set("hdhive_oauth_broker_url", "https://broker.example.com/oauth");
    state.ownSettings.set("hdhive_oauth_broker_secret", "hd_broker_sec_3333");
    state.ownSettings.set(
      "hdhive_tokens_json",
      JSON.stringify({
        accessToken: "hd_access_tok_4444",
        refreshToken: "hd_refresh_tok_5555",
        expiresAt: "2026-12-30T00:00:00.000Z",
        updatedAt: "2026-12-25T00:00:00.000Z",
      }),
    );
    state.ownSettings.set("juying_enabled", "1");
    state.ownSettings.set("juying_base_url", "https://jy.example.com");
    state.ownSettings.set("juying_username", "alice");
    state.ownSettings.set("juying_password", "jy_pass_6666");

    const config = await readAgentConfig("acct_alice");
    expect(config.hdhive).toEqual({
      enabled: true,
      authMode: "oauth_broker",
      baseUrl: "https://re0.me",
      clientId: "cid_1",
      clientSecret: "***1111",
      apiKey: "***2222",
      oauthBrokerUrl: "https://broker.example.com/oauth",
      oauthBrokerSecret: "***3333",
      accessToken: "***4444",
      refreshToken: "***5555",
      expiresAt: "2026-12-30T00:00:00.000Z",
    });
    expect(config.juying).toEqual({
      enabled: true,
      baseUrl: "https://jy.example.com",
      username: "alice",
      password: "***6666",
    });
    expect(config.communityUnlockBudget).toEqual(DEFAULT_COMMUNITY_UNLOCK_BUDGET);

    const rawJson = JSON.stringify(config);
    expect(rawJson).not.toContain("hd_client_sec_1111");
    expect(rawJson).not.toContain("hd_api_key_2222");
    expect(rawJson).not.toContain("hd_broker_sec_3333");
    expect(rawJson).not.toContain("hd_access_tok_4444");
    expect(rawJson).not.toContain("hd_refresh_tok_5555");
    expect(rawJson).not.toContain("jy_pass_6666");
  });

  it("writeAgentConfig 拒绝回写全部 6 项敏感字段的脱敏占位符（***）", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["hdhive.apiKey", { hdhive: { apiKey: "***2222" } }],
      ["hdhive.clientSecret", { hdhive: { clientSecret: "***1111" } }],
      ["hdhive.accessToken", { hdhive: { accessToken: "***4444" } }],
      ["hdhive.refreshToken", { hdhive: { refreshToken: "***5555" } }],
      ["hdhive.oauthBrokerSecret", { hdhive: { oauthBrokerSecret: "***3333" } }],
      ["juying.password", { juying: { password: "***6666" } }],
    ];

    for (const [field, payload] of cases) {
      const res = await writeAgentConfig("acct_alice", payload);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.field).toBe(field);
      }
    }
    expect(state.writes).toEqual([]);
  });

  it("writeAgentConfig 对 HDHive / OAuth Broker / 聚影地址执行 SSRF 校验并正常写入积分预算", async () => {
    const badHdhiveUrl = await writeAgentConfig("acct_alice", {
      hdhive: { baseUrl: "http://169.254.169.254" },
    });
    expect(badHdhiveUrl.ok).toBe(false);
    if (!badHdhiveUrl.ok) {
      expect(badHdhiveUrl.field).toBe("hdhive.baseUrl");
    }

    const badBrokerUrl = await writeAgentConfig("acct_alice", {
      hdhive: { oauthBrokerUrl: "http://broker.evil.com/oauth" },
    });
    expect(badBrokerUrl.ok).toBe(false);
    if (!badBrokerUrl.ok) {
      expect(badBrokerUrl.field).toBe("hdhive.oauthBrokerUrl");
    }

    const badJuyingUrl = await writeAgentConfig("acct_alice", {
      juying: { baseUrl: "http://[fe80::1]/api" },
    });
    expect(badJuyingUrl.ok).toBe(false);
    if (!badJuyingUrl.ok) {
      expect(badJuyingUrl.field).toBe("juying.baseUrl");
    }

    const badBudget = await writeAgentConfig("acct_alice", {
      communityUnlockBudget: { maxCostPerItem: -1 },
    });
    expect(badBudget.ok).toBe(false);
    if (!badBudget.ok) {
      expect(badBudget.field).toBe("communityUnlockBudget.maxCostPerItem");
    }
    expect(state.writes).toEqual([]);

    const valid = await writeAgentConfig("acct_alice", {
      hdhive: {
        enabled: true,
        authMode: "manual_token",
        manualTokenInput: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig",
      },
      juying: {
        enabled: true,
        baseUrl: "https://jy.example.com/",
        username: "bob",
        password: "jy_real_password",
      },
      communityUnlockBudget: {
        autoUnlockEnabled: true,
        maxCostPerItem: 8,
        maxCostPerTitle: 30,
      },
    });
    expect(valid.ok).toBe(true);
    const view = await readAgentConfig("acct_alice");
    expect(view.hdhive.accessToken).toBe("***.sig");
    expect(view.juying.baseUrl).toBe("https://jy.example.com");
    expect(view.juying.password).toBe("***word");
    expect(view.communityUnlockBudget).toEqual({
      autoUnlockEnabled: true,
      maxCostPerItem: 8,
      maxCostPerTitle: 30,
    });
  });
});

describe("波次 3 自动签到配置与夸克参数脱敏读写校验", () => {
  it("readAgentConfig 返回默认签到调度与夸克脱敏参数且绝不泄露明文", async () => {
    state.ownSettings.set(
      "checkin_config_json",
      JSON.stringify({
        enabled: true,
        timeZone: "Asia/Shanghai",
        windowStartHour: 8,
        windowEndHour: 11,
        channels: { hdhive: true, juying: false, quark: true, pan115: true },
        juyingLuckyEnabled: false,
      }),
    );
    state.ownSettings.set("quark_checkin_kps", "qk_kps_secret_1111");
    state.ownSettings.set("quark_checkin_sign", "qk_sign_secret_2222");
    state.ownSettings.set("quark_checkin_vcode", "qk_vcode_secret_3333");
    state.ownSettings.set("quark_checkin_fr", "pc");

    const config = await readAgentConfig("acct_alice");
    expect(config.checkin.schedule).toEqual({
      enabled: true,
      timeZone: "Asia/Shanghai",
      windowStartHour: 8,
      windowEndHour: 11,
      channels: {
        hdhive: true,
        juying: false,
        quark: true,
        hdhaven: false,
        dian115: false,
        woniu: false,
        pan115: false,
      },
      juyingLuckyEnabled: false,
    });
    expect(config.checkin.quarkParams).toEqual({
      configured: true,
      fr: "pc",
      kps: "qk_***1111",
      sign: "qk_***2222",
      vcode: "qk_***3333",
    });

    const serialized = JSON.stringify(config);
    expect(serialized).not.toContain("qk_kps_secret_1111");
    expect(serialized).not.toContain("qk_sign_secret_2222");
    expect(serialized).not.toContain("qk_vcode_secret_3333");
  });

  it("writeAgentConfig 拒绝写入含 *** 的签到敏感占位符", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["checkin.quarkPasteUrl", { checkin: { quarkPasteUrl: "https://drive-m.quark.cn/?kps=***" } }],
      ["checkin.kps", { checkin: { kps: "***1111" } }],
      ["checkin.sign", { checkin: { sign: "***2222" } }],
      ["checkin.vcode", { checkin: { vcode: "***3333" } }],
    ];

    for (const [field, payload] of cases) {
      const res = await writeAgentConfig("acct_alice", payload);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.field).toBe(field);
      }
    }
    expect(state.writes).toEqual([]);
  });

  it("writeAgentConfig 解析夸克抓包链接、强制 pan115=false 并校验错峰小时范围", async () => {
    const badHour = await writeAgentConfig("acct_alice", {
      checkin: { windowStartHour: 25 },
    });
    expect(badHour.ok).toBe(false);
    if (!badHour.ok) {
      expect(badHour.field).toBe("checkin.windowStartHour");
    }

    const badUrl = await writeAgentConfig("acct_alice", {
      checkin: { quarkPasteUrl: "https://drive-m.quark.cn/growth?kps=only_kps" },
    });
    expect(badUrl.ok).toBe(false);
    if (!badUrl.ok) {
      expect(badUrl.field).toBe("checkin.quarkPasteUrl");
    }
    expect(state.writes).toEqual([]);

    const saved = await writeAgentConfig("acct_alice", {
      checkin: {
        enabled: true,
        windowStartHour: 9,
        windowEndHour: 12,
        channels: { hdhive: true, quark: true, pan115: true },
        quarkPasteUrl:
          "https://drive-m.quark.cn/1/clouddrive/capacity/growth/sign?pr=ucpro&fr=android&kps=kps_val_A%2B1&sign=sign_val_B%2F2&vcode=vcode_val_C",
      },
    });
    expect(saved).toEqual({
      ok: true,
      updated: ["checkin.schedule", "checkin.quarkParams"],
    });

    const view = await readAgentConfig("acct_alice");
    expect(view.checkin.schedule).toEqual({
      ...DEFAULT_CHECKIN_SCHEDULE_CONFIG,
      enabled: true,
      windowStartHour: 9,
      windowEndHour: 12,
      channels: {
        hdhive: true,
        juying: false,
        quark: true,
        hdhaven: false,
        dian115: false,
        woniu: false,
        pan115: false,
      },
    });
    expect(view.checkin.quarkParams).toEqual({
      configured: true,
      fr: "android",
      kps: "kps***_A+1",
      sign: "sig***_B/2",
      vcode: "vco***al_C",
    });
  });
});

describe("波次 4 115 生活事件同步配置读写与边界校验", () => {
  it("readAgentConfig 返回当前账号 115 生活事件同步脱敏视图", async () => {
    state.pan115LifeItems = [
      {
        connectedStorageId: "cs_115_1",
        storageLabel: "我的 115",
        storageStatus: "active",
        cursor: {
          connectedStorageId: "cs_115_1",
          enabled: true,
          pollIntervalSeconds: 45,
          debounceSeconds: 12,
          lastEventId: "9000000000000001234",
          lastEventTime: 1735000000,
          consecutive405Count: 0,
          cooldownUntil: null,
          circuitState: "closed",
          lastError: null,
          lastErrorCode: null,
          lastPolledAt: "2026-12-25T10:00:00.000Z",
          lastSuccessAt: "2026-12-25T10:00:00.000Z",
          lastEventCount: 3,
          updatedAt: "2026-12-25T10:00:00.000Z",
          statusLabel: "运行正常，增量监听中",
        },
        watchedSummary: {
          strmMappingCount: 2,
          scanRootCount: 1,
          acquisitionTargetCount: 3,
        },
      },
    ];

    const config = await readAgentConfig("acct_alice");
    expect(config.pan115Life).toEqual([
      {
        connectedStorageId: "cs_115_1",
        storageLabel: "我的 115",
        enabled: true,
        pollIntervalSeconds: 45,
        debounceSeconds: 12,
        circuitState: "closed",
        cooldownUntil: null,
        lastEventId: "9000000000000001234",
        lastEventTime: 1735000000,
        lastPolledAt: "2026-12-25T10:00:00.000Z",
        lastError: null,
      },
    ]);
  });

  it("writeAgentConfig 拒绝越权网盘、非 115 网盘与越界数值，正常写入后同步更新", async () => {
    state.storages = [
      { id: "cs_115_1", accountId: "acct_alice", provider: "pan115", label: "我的 115" },
      { id: "cs_quark_1", accountId: "acct_alice", provider: "quark", label: "我的夸克" },
      { id: "cs_bob_115", accountId: "acct_bob", provider: "pan115", label: "Bob 115" },
    ];
    state.pan115LifeItems = [
      {
        connectedStorageId: "cs_115_1",
        storageLabel: "我的 115",
        storageStatus: "active",
        cursor: {
          connectedStorageId: "cs_115_1",
          enabled: false,
          pollIntervalSeconds: 30,
          debounceSeconds: 10,
          lastEventId: null,
          lastEventTime: 0,
          consecutive405Count: 0,
          cooldownUntil: null,
          circuitState: "closed",
          lastError: null,
          lastErrorCode: null,
          lastPolledAt: null,
          lastSuccessAt: null,
          lastEventCount: 0,
          updatedAt: "2026-12-25T10:00:00.000Z",
          statusLabel: "已关闭（默认不轮询）",
        },
        watchedSummary: { strmMappingCount: 0, scanRootCount: 0, acquisitionTargetCount: 0 },
      },
    ];

    const foreignRes = await writeAgentConfig("acct_alice", {
      pan115Life: [{ connectedStorageId: "cs_bob_115", enabled: true }],
    });
    expect(foreignRes.ok).toBe(false);
    if (!foreignRes.ok) {
      expect(foreignRes.field).toBe("pan115Life[0].connectedStorageId");
    }

    const quarkRes = await writeAgentConfig("acct_alice", {
      pan115Life: [{ connectedStorageId: "cs_quark_1", enabled: true }],
    });
    expect(quarkRes.ok).toBe(false);
    if (!quarkRes.ok) {
      expect(quarkRes.field).toBe("pan115Life[0].connectedStorageId");
    }

    const badPollRes = await writeAgentConfig("acct_alice", {
      pan115Life: [{ connectedStorageId: "cs_115_1", pollIntervalSeconds: 15 }],
    });
    expect(badPollRes.ok).toBe(false);
    if (!badPollRes.ok) {
      expect(badPollRes.field).toBe("pan115Life[0].pollIntervalSeconds");
    }

    const badDebounceRes = await writeAgentConfig("acct_alice", {
      pan115Life: [{ connectedStorageId: "cs_115_1", debounceSeconds: 180 }],
    });
    expect(badDebounceRes.ok).toBe(false);
    if (!badDebounceRes.ok) {
      expect(badDebounceRes.field).toBe("pan115Life[0].debounceSeconds");
    }
    expect(state.pan115LifeSaves).toHaveLength(0);

    const okRes = await writeAgentConfig("acct_alice", {
      pan115Life: [
        {
          connectedStorageId: "cs_115_1",
          enabled: true,
          pollIntervalSeconds: 120,
          debounceSeconds: 20,
        },
      ],
    });
    expect(okRes).toEqual({ ok: true, updated: ["pan115Life"] });
    expect(state.pan115LifeSaves).toEqual([
      {
        accountId: "acct_alice",
        connectedStorageId: "cs_115_1",
        enabled: true,
        pollIntervalSeconds: 120,
        debounceSeconds: 20,
      },
    ]);
  });
});
