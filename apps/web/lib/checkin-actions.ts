"use server";

import { revalidatePath } from "next/cache";
import {
  CHECKIN_CHANNEL_IDS,
  PAN115_CHECKIN_RISK_REASON,
  containsMaskedPlaceholder,
  normalizeCheckinScheduleConfig,
  normalizeCheckinTimeZone,
  parseQuarkCheckinInput,
  truncateCheckinError,
  type CheckinChannelId,
  type CheckinScheduleConfig,
} from "@media-track/workflow/checkin-config";
import {
  getCheckinOverviewForAccount,
  runManualCheckinForAccount,
  saveCheckinSettingsForAccount,
  type CheckinOverviewData,
  type QuarkCredentialStatus,
  type RunCheckinOverviewResult,
  type SaveCheckinSettingsInput,
} from "./checkin-runtime";
import { assertNotDemo } from "./demo-mode";
import { requireAuthenticatedAccountId } from "./workflow-runtime";

// 禁止在 "use server" 模块中再导出任何类型或接口（防止 Next.js 16 Turbopack
// ensureServerEntryExports 运行时报错）；共享类型请从 @media-track/workflow/checkin-config 导入。

const VALID_CHANNEL_SET = new Set<string>(CHECKIN_CHANNEL_IDS);

function clampCalendarDays(rawDays: unknown): number {
  if (typeof rawDays !== "number" || !Number.isFinite(rawDays)) {
    return 14;
  }
  const intDays = Math.trunc(rawDays);
  return Math.max(1, Math.min(31, intDays));
}

function safeRevalidateSettings(): void {
  try {
    revalidatePath("/settings");
  } catch {
    // 单元测试或非 Next 请求上下文忽略缓存刷新异常
  }
}

function sanitizeActionError(
  error: unknown,
  extraSecrets: readonly (string | undefined | null)[] = [],
): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : String(error);
  return truncateCheckinError(raw, extraSecrets) || "操作失败，请稍后重试。";
}

function isNonArrayObject(value: unknown): value is object {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 读取当前账号的自动签到总览（配置、夸克脱敏状态与 7~14 天打卡日历）。
 */
export async function loadCheckinOverviewAction(input?: {
  days?: number;
}): Promise<{
  success: boolean;
  message: string;
  overview?: CheckinOverviewData;
}> {
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();
    const days = clampCalendarDays(input?.days);
    const overview = await getCheckinOverviewForAccount(accountId, { days });
    return {
      success: true,
      message: "已加载自动签到状态与打卡日历。",
      overview,
    };
  } catch (error) {
    return {
      success: false,
      message: sanitizeActionError(error),
    };
  }
}

/**
 * 保存当前账号的自动签到配置与夸克抓包参数。
 * 拒绝任何含 `***` 的脱敏占位符回写，并强制关闭高风险的 `pan115` 自动调度开关。
 */
export async function saveCheckinConfigAction(
  input: SaveCheckinSettingsInput & { days?: number },
): Promise<{
  success: boolean;
  message: string;
  config?: CheckinScheduleConfig;
  quarkCredentialStatus?: QuarkCredentialStatus;
  overview?: CheckinOverviewData;
}> {
  const secretHints: (string | undefined)[] = [
    input?.quarkPasteUrl,
    input?.quarkKps,
    input?.quarkSign,
    input?.quarkVcode,
  ];

  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();

    if (!isNonArrayObject(input)) {
      return { success: false, message: "签到配置参数格式无效。" };
    }

    for (const [candidate, label] of [
      [input.quarkPasteUrl, "夸克抓包链接"],
      [input.quarkKps, "kps"],
      [input.quarkSign, "sign"],
      [input.quarkVcode, "vcode"],
      [input.quarkFr, "fr"],
    ] as const) {
      if (candidate !== undefined && containsMaskedPlaceholder(candidate)) {
        return {
          success: false,
          message: `检测到 ${label} 包含脱敏占位符（***），已取消保存；如需更换参数请粘贴完整原始值，留空则保留原凭证。`,
        };
      }
    }

    if (
      !input.clearQuarkParams &&
      input.quarkPasteUrl !== undefined &&
      input.quarkPasteUrl.trim() !== ""
    ) {
      const parsed = parseQuarkCheckinInput(input.quarkPasteUrl);
      if (!parsed.ok) {
        return { success: false, message: parsed.reason };
      }
    }

    let normalizedConfig: Partial<CheckinScheduleConfig> | undefined;
    if (input.config !== undefined) {
      if (!isNonArrayObject(input.config)) {
        return { success: false, message: "调度配置格式无效。" };
      }

      if (input.config.windowStartHour !== undefined) {
        if (
          typeof input.config.windowStartHour !== "number" ||
          !Number.isInteger(input.config.windowStartHour) ||
          input.config.windowStartHour < 0 ||
          input.config.windowStartHour > 23
        ) {
          return {
            success: false,
            message: "错峰开始小时必须为 0～23 之间的整数。",
          };
        }
      }

      if (input.config.windowEndHour !== undefined) {
        if (
          typeof input.config.windowEndHour !== "number" ||
          !Number.isInteger(input.config.windowEndHour) ||
          input.config.windowEndHour < 1 ||
          input.config.windowEndHour > 24
        ) {
          return {
            success: false,
            message: "错峰结束小时必须为 1～24 之间的整数。",
          };
        }
      }

      if (
        input.config.windowStartHour !== undefined &&
        input.config.windowEndHour !== undefined &&
        input.config.windowEndHour <= input.config.windowStartHour
      ) {
        return {
          success: false,
          message: "错峰结束小时必须大于开始小时。",
        };
      }

      const rawChannels = isNonArrayObject(input.config.channels)
        ? input.config.channels
        : undefined;

      const sanitizedFull = normalizeCheckinScheduleConfig({
        ...(typeof input.config.enabled === "boolean"
          ? { enabled: input.config.enabled }
          : {}),
        ...(input.config.timeZone !== undefined
          ? { timeZone: normalizeCheckinTimeZone(input.config.timeZone) }
          : {}),
        ...(input.config.windowStartHour !== undefined
          ? { windowStartHour: input.config.windowStartHour }
          : {}),
        ...(input.config.windowEndHour !== undefined
          ? { windowEndHour: input.config.windowEndHour }
          : {}),
        ...(typeof input.config.juyingLuckyEnabled === "boolean"
          ? { juyingLuckyEnabled: input.config.juyingLuckyEnabled }
          : {}),
        ...(rawChannels
          ? {
              channels: {
                hdhive: Boolean(rawChannels.hdhive),
                juying: Boolean(rawChannels.juying),
                quark: Boolean(rawChannels.quark),
                hdhaven: Boolean(rawChannels.hdhaven),
                dian115: Boolean(rawChannels.dian115),
                woniu: Boolean(rawChannels.woniu),
                pan115: false,
              },
            }
          : {}),
      });

      normalizedConfig = {
        ...(input.config.enabled !== undefined ? { enabled: sanitizedFull.enabled } : {}),
        ...(input.config.timeZone !== undefined ? { timeZone: sanitizedFull.timeZone } : {}),
        ...(input.config.windowStartHour !== undefined
          ? { windowStartHour: sanitizedFull.windowStartHour }
          : {}),
        ...(input.config.windowEndHour !== undefined
          ? { windowEndHour: sanitizedFull.windowEndHour }
          : {}),
        ...(input.config.juyingLuckyEnabled !== undefined
          ? { juyingLuckyEnabled: sanitizedFull.juyingLuckyEnabled }
          : {}),
        ...(rawChannels !== undefined ? { channels: sanitizedFull.channels } : {}),
      };
    }

    const days = clampCalendarDays(input.days);
    const saved = await saveCheckinSettingsForAccount(accountId, {
      ...(normalizedConfig !== undefined ? { config: normalizedConfig } : {}),
      ...(input.quarkPasteUrl !== undefined && input.quarkPasteUrl.trim() !== ""
        ? { quarkPasteUrl: input.quarkPasteUrl.trim() }
        : {}),
      ...(input.quarkKps !== undefined && input.quarkKps.trim() !== ""
        ? { quarkKps: input.quarkKps.trim() }
        : {}),
      ...(input.quarkSign !== undefined && input.quarkSign.trim() !== ""
        ? { quarkSign: input.quarkSign.trim() }
        : {}),
      ...(input.quarkVcode !== undefined && input.quarkVcode.trim() !== ""
        ? { quarkVcode: input.quarkVcode.trim() }
        : {}),
      ...(input.quarkFr !== undefined && input.quarkFr.trim() !== ""
        ? { quarkFr: input.quarkFr.trim() }
        : {}),
      ...(input.clearQuarkParams ? { clearQuarkParams: true } : {}),
    });

    const overview = await getCheckinOverviewForAccount(accountId, { days });
    safeRevalidateSettings();

    return {
      success: true,
      message: input.clearQuarkParams
        ? "已清除夸克签到参数并更新配置。"
        : "自动签到配置已保存。",
      config: saved.config,
      quarkCredentialStatus: saved.quarkCredentialStatus,
      overview,
    };
  } catch (error) {
    return {
      success: false,
      message: sanitizeActionError(error, secretHints),
    };
  }
}

/**
 * 手动执行全部安全渠道或指定单渠道补签。
 * 演练模式（MEDIA_TRACK_REHEARSAL=1）及高风险 `pan115` 自动触发均 Fail-Closed 拦截。
 */
export async function runCheckinAction(input?: {
  channel?: CheckinChannelId | "all";
  days?: number;
}): Promise<{
  success: boolean;
  message: string;
  blockedByRiskPolicy?: boolean;
  rehearsalBlocked?: boolean;
  result?: RunCheckinOverviewResult;
  overview?: CheckinOverviewData;
}> {
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();

    const channel = input?.channel ?? "all";
    if (channel !== "all" && !VALID_CHANNEL_SET.has(channel)) {
      return {
        success: false,
        message: "无效的签到渠道参数。",
      };
    }

    if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
      return {
        success: false,
        rehearsalBlocked: true,
        message: "演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用外网签到请求。",
      };
    }

    if (channel === "pan115") {
      return {
        success: false,
        blockedByRiskPolicy: true,
        message: PAN115_CHECKIN_RISK_REASON,
      };
    }

    const days = clampCalendarDays(input?.days);
    const runResult = await runManualCheckinForAccount(accountId, {
      channel,
      action: "run",
      days,
    });

    safeRevalidateSettings();

    return {
      success: runResult.ok,
      message: truncateCheckinError(runResult.message) || (runResult.ok ? "签到已完成。" : "签到未完成。"),
      ...(runResult.blockedByRiskPolicy !== undefined
        ? { blockedByRiskPolicy: runResult.blockedByRiskPolicy }
        : {}),
      result: runResult,
      overview: runResult.overview,
    };
  } catch (error) {
    return {
      success: false,
      message: sanitizeActionError(error),
    };
  }
}

/**
 * 115 枫叶外链手动签到后的本地打卡标记（写入 `manual_confirmed`，绝不触发外网请求）。
 */
export async function confirmPan115ManualCheckinAction(input?: {
  days?: number;
}): Promise<{
  success: boolean;
  message: string;
  result?: RunCheckinOverviewResult;
  overview?: CheckinOverviewData;
}> {
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();
    const days = clampCalendarDays(input?.days);

    const confirmResult = await runManualCheckinForAccount(accountId, {
      channel: "pan115",
      action: "confirm_manual",
      days,
    });

    safeRevalidateSettings();

    return {
      success: confirmResult.ok,
      message:
        truncateCheckinError(confirmResult.message) ||
        "已记录今日 115 枫叶手动签到打卡。",
      result: confirmResult,
      overview: confirmResult.overview,
    };
  } catch (error) {
    return {
      success: false,
      message: sanitizeActionError(error),
    };
  }
}
