import { format } from "node:util";
import { registerLibraryTaskLogSink, type LibraryTaskLogEntry } from "@media-track/workflow/library";
import {
  redactSensitiveString,
  redactSensitiveValue,
  type SystemLogCategory,
  type SystemLogLevel,
} from "./system-log-redact";
import { recordSystemLog } from "./system-log-store";

const GLOBAL_CAPTURE_KEY = "__mediarySystemLogCapture_v1" as const;

interface CaptureState {
  installed: boolean;
  inHook: boolean;
  originalLog: typeof console.log;
  originalWarn: typeof console.warn;
  originalError: typeof console.error;
  unregisterLibrarySink?: () => void;
}

function getCaptureState(): CaptureState | null {
  const host = globalThis as typeof globalThis & { [GLOBAL_CAPTURE_KEY]?: CaptureState };
  return host[GLOBAL_CAPTURE_KEY] ?? null;
}

function inferFromTag(message: string): { category: SystemLogCategory; action: string; hasTag: boolean } {
  const match = /^\[([^\]]{1,48})\]/.exec(message.trim());
  if (!match) {
    return { category: "system", action: "系统运行日志", hasTag: false };
  }
  const tag = match[1]!.toLowerCase();
  if (tag.startsWith("library-")) {
    return { category: "library", action: `库管理后台（${match[1]}）`, hasTag: true };
  }
  if (tag.includes("workflow") || tag.includes("background-worker") || tag.includes("jev") || tag.includes("dead-link")) {
    return { category: "acquire", action: `获取与巡检（${match[1]}）`, hasTag: true };
  }
  if (tag.includes("messaging") || tag.includes("wechat") || tag.includes("feishu") || tag.includes("telegram")) {
    return { category: "messaging", action: `消息机器人（${match[1]}）`, hasTag: true };
  }
  if (tag.includes("guangya") || tag.includes("quark") || tag.includes("pan115") || tag.includes("pan123") || tag.includes("tianyi") || tag === "media-track") {
    return { category: "drive", action: `网盘与媒体（${match[1]}）`, hasTag: true };
  }
  if (tag.includes("auto-update") || tag.includes("update") || tag.includes("instrumentation") || tag.includes("douban")) {
    return { category: "system", action: `系统服务（${match[1]}）`, hasTag: true };
  }
  return { category: "system", action: `后台模块（${match[1]}）`, hasTag: true };
}

function extractFirstError(args: readonly unknown[]): Error | null {
  for (const item of args) {
    if (item instanceof Error) return item;
  }
  return null;
}

function formatConsoleArgs(args: readonly unknown[]): string {
  try {
    if (args.length === 1 && typeof args[0] === "string") return args[0];
    return format(...args);
  } catch {
    return args
      .map((item) => {
        if (item instanceof Error) return `${item.name}: ${item.message}`;
        if (typeof item === "string") return item;
        try {
          return JSON.stringify(redactSensitiveValue(item));
        } catch {
          return String(item);
        }
      })
      .join(" ");
  }
}

function mapLibraryLevel(level: LibraryTaskLogEntry["level"]): SystemLogLevel {
  if (level === "error") return "error";
  if (level === "warn") return "warn";
  return "info";
}

function stageLabel(stage: LibraryTaskLogEntry["stage"]): string {
  switch (stage) {
    case "scan":
      return "库扫描";
    case "identify":
      return "文件识别";
    case "organize":
      return "库整理";
    case "system":
      return "库管理状态";
    case "strm":
      return "STRM 生成";
    case "scrape":
      return "TMM 刮削";
    case "sync":
      return "STRM 同步";
    case "delete":
      return "反向删片";
  }
}

function shouldSkipNoisyInfo(message: string): boolean {
  if (message.includes("[system-log]")) return true;
  if (/^\s*GET\s+\/api\/(health|activity\/meta|notifications\/meta)/.test(message)) return true;
  return false;
}

export function installSystemLogCapture(): void {
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") {
    return;
  }
  if (getCaptureState()?.installed) {
    return;
  }
  const host = globalThis as typeof globalThis & { [GLOBAL_CAPTURE_KEY]?: CaptureState };
  const state: CaptureState = {
    installed: true,
    inHook: false,
    originalLog: console.log.bind(console),
    originalWarn: console.warn.bind(console),
    originalError: console.error.bind(console),
  };
  host[GLOBAL_CAPTURE_KEY] = state;

  const captureConsole = (level: SystemLogLevel, args: unknown[]) => {
    if (state.inHook) return;
    state.inHook = true;
    try {
      const rawMessage = formatConsoleArgs(args);
      if (level === "info" && shouldSkipNoisyInfo(rawMessage)) return;
      const inferred = inferFromTag(rawMessage);
      if (level === "info" && !inferred.hasTag) return;
      const errorObj = extractFirstError(args);
      recordSystemLog({
        level,
        category: inferred.category,
        source: inferred.category === "acquire" || inferred.category === "library" || inferred.category === "messaging"
          ? "worker"
          : "server",
        action: level === "error" ? `${inferred.action}异常` : inferred.action,
        message: rawMessage,
        ...(errorObj?.name ? { errorName: errorObj.name } : {}),
        ...(errorObj?.stack ? { stack: errorObj.stack } : {}),
      });
    } catch {
      // 日志采集本身绝对不能拖垮业务输出
    } finally {
      state.inHook = false;
    }
  };

  console.log = (...args: unknown[]) => {
    state.originalLog(...args);
    captureConsole("info", args);
  };
  console.warn = (...args: unknown[]) => {
    state.originalWarn(...args);
    captureConsole("warn", args);
  };
  console.error = (...args: unknown[]) => {
    state.originalError(...args);
    captureConsole("error", args);
  };

  process.on("unhandledRejection", (reason: unknown) => {
    try {
      const err = reason instanceof Error ? reason : null;
      const message = err ? err.message : redactSensitiveString(String(reason ?? "未处理的异步异常"));
      recordSystemLog({
        level: "error",
        category: "system",
        source: "server",
        action: "未处理的异步异常",
        message,
        ...(err?.name ? { errorName: err.name } : {}),
        ...(err?.stack ? { stack: err.stack } : {}),
      });
    } catch {
      // 忽略二次错误
    }
  });

  process.on("uncaughtExceptionMonitor", (error: Error, origin: string) => {
    try {
      recordSystemLog({
        level: "error",
        category: "system",
        source: "server",
        action: "未捕获的进程异常",
        message: error.message || error.name || "未捕获异常",
        errorName: error.name || "Error",
        ...(error.stack ? { stack: error.stack } : {}),
        context: { origin },
      });
    } catch {
      // 忽略二次错误
    }
  });

  state.unregisterLibrarySink = registerLibraryTaskLogSink((entry) => {
    try {
      recordSystemLog({
        level: mapLibraryLevel(entry.level),
        category: "library",
        source: "library",
        action: stageLabel(entry.stage),
        message: entry.fileName ? `${entry.message}（${entry.fileName}）` : entry.message,
        timestamp: entry.timestamp,
        accountId: entry.accountId,
        context: {
          connectedStorageId: entry.connectedStorageId,
          ...(entry.taskId ? { taskId: entry.taskId } : {}),
          ...(entry.fileName ? { fileName: entry.fileName } : {}),
          ...(entry.detail ? { detail: entry.detail } : {}),
          ...(entry.progress ? { progress: entry.progress } : {}),
        },
      });
    } catch {
      // 忽略汇入异常
    }
  });
}
