"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  AlertTriangle,
  Archive,
  Bot,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  User,
  Wrench,
  X,
} from "lucide-react";

type AssistantChannel = "web" | "weixin" | "feishu" | "telegram";
type AssistantChannelFilter = AssistantChannel | "all";
type AssistantViewMode = "chat" | "setup" | "archive";
type AssistantChatMode = "general" | "setup";

const DEFAULT_WEB_CONVERSATION_ID = "web-default";
const SETUP_WEB_CONVERSATION_ID = "web-setup";

interface ChatToolReceipt {
  toolName: string;
  summary: string;
  isWrite: boolean;
  ok: boolean;
}

interface ChatMessageItem {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolCalls?: ChatToolReceipt[];
  usedFallback?: boolean;
  createdAt: string;
}

interface ArchiveSessionItem {
  id: string;
  channel: AssistantChannel;
  conversationId: string;
  summary: string | null;
  messageCount: number;
  activeMessageCount: number;
  lastMessagePreview: string | null;
  lastRole: "user" | "assistant" | null;
  createdAt: string;
  updatedAt: string;
}

interface ArchiveMessageItem extends ChatMessageItem {
  sessionId: string;
  channel: AssistantChannel;
  conversationId: string;
  archived: boolean;
}

interface GetHistoryResponse {
  sessionId?: string | null;
  summary?: string | null;
  messages?: ChatMessageItem[];
  isDemo?: boolean;
  error?: string;
}

interface PostChatResponse {
  reply?: string;
  usedFallback?: boolean;
  sessionId?: string;
  toolCallsCount?: number;
  toolReceipts?: ChatToolReceipt[];
  error?: string;
}

interface GetSessionsResponse {
  sessions?: ArchiveSessionItem[];
  total?: number;
  isDemo?: boolean;
  error?: string;
}

interface GetArchiveResponse {
  items?: ArchiveMessageItem[];
  total?: number;
  page?: number;
  pageSize?: number;
  hasMore?: boolean;
  isDemo?: boolean;
  error?: string;
}

const ARCHIVE_PAGE_SIZE = 30;

const QUICK_PROMPTS: readonly { label: string; prompt: string }[] = [
  { label: "查当前在追剧集缺集", prompt: "查当前在追剧集缺集" },
  { label: "查看运行中任务与失败原因", prompt: "查看运行中任务与失败原因" },
  { label: "同步豆瓣想看", prompt: "同步豆瓣想看" },
  { label: "查网盘与系统健康状态", prompt: "查网盘与系统健康状态" },
  { label: "核验库里某部片为何爆米花看不到", prompt: "帮我核验库里某部片为何爆米花看不到" },
  { label: "帮某部电影洗版换中文字幕", prompt: "帮某部电影洗版换中文字幕" },
];

const SETUP_QUICK_PROMPTS: readonly { label: string; prompt: string }[] = [
  {
    label: "一键全盘体检所有配置",
    prompt: "请先帮我全面体检当前系统的所有配置，告诉我哪些已经配好、哪些有异常、哪些还没配，以及下一步该怎么做。",
  },
  {
    label: "一条龙配好 OpenList + STRM + Emby",
    prompt: "帮我一条龙配好 OpenList、本地 STRM 目录、网盘目录对齐和 Emby 媒体库刷新，告诉我需要给你提供什么信息。",
  },
  {
    label: "贴容器配置帮我算路径",
    prompt: "我想把巡影、OpenList 和 Emby 的容器挂载配置贴给你，请告诉我你需要看哪些信息，帮我算出并填好所有路径。",
  },
  {
    label: "检查资源检索与偏好设置",
    prompt: "请帮我检查 TMDB、PanSou、Prowlarr、选源偏好和豆瓣想看配置是否完整可用。",
  },
];

const TOOL_LABELS: Readonly<Record<string, string>> = {
  search_media: "影视搜索",
  query_library: "媒体库查询",
  acquire_media: "发起获取",
  query_tasks: "任务查询",
  cancel_task: "取消任务",
  trigger_patrol: "触发巡检",
  query_library_org: "整理状态查询",
  trigger_library_org: "执行库整理",
  sync_douban_wish: "豆瓣想看同步",
  import_direct_link: "链接直转",
  manage_memory: "长期记忆管理",
  system_overview: "系统与网盘概览",
  verify_media_presence: "实盘与 Emby 四层核验",
  replace_media: "洗版换源",
  delete_media_files: "清理文件与假记录",
  manage_strm_and_emby: "STRM 与 Emby 操控",
  manage_library_files: "网盘文件与去重管理",
  inspect_system_logs: "排查系统日志",
  audit_system_setup: "全盘配置体检",
  configure_strm_root: "配置本地 STRM 目录",
  configure_openlist: "配置并测试 OpenList",
  align_and_manage_strm_mappings: "对齐与管理目录映射",
  configure_strm_rules: "配置刮削与防误删规则",
  configure_media_server: "配置并测试媒体服务器",
  configure_core_services: "配置核心服务与偏好",
};

const CHANNEL_FILTERS: readonly { value: AssistantChannelFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "web", label: "网页" },
  { value: "weixin", label: "微信" },
  { value: "feishu", label: "飞书" },
  { value: "telegram", label: "Telegram" },
];

const CHANNEL_META: Readonly<
  Record<AssistantChannel, { label: string; color: string; bg: string; border: string }>
> = {
  web: {
    label: "网页",
    color: "var(--accent)",
    bg: "rgba(30, 215, 96, 0.14)",
    border: "rgba(30, 215, 96, 0.32)",
  },
  weixin: {
    label: "微信",
    color: "#4ade80",
    bg: "rgba(74, 222, 128, 0.14)",
    border: "rgba(74, 222, 128, 0.34)",
  },
  feishu: {
    label: "飞书",
    color: "var(--info)",
    bg: "rgba(83, 157, 245, 0.15)",
    border: "rgba(83, 157, 245, 0.35)",
  },
  telegram: {
    label: "Telegram",
    color: "#38bdf8",
    bg: "rgba(56, 189, 248, 0.15)",
    border: "rgba(56, 189, 248, 0.35)",
  },
};

function toolDisplayName(toolName: string): string {
  return TOOL_LABELS[toolName] ?? "领域工具";
}

function formatMessageTime(iso: string, includeYear = false): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      ...(includeYear ? { year: "numeric" } : {}),
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(ts));
  } catch {
    return "";
  }
}

function formatConversationLabel(channel: AssistantChannel, conversationId: string): string {
  if (channel === "web" && conversationId === DEFAULT_WEB_CONVERSATION_ID) {
    return "网页默认会话";
  }
  if (channel === "web" && conversationId === SETUP_WEB_CONVERSATION_ID) {
    return "帮我配置（配置管家）";
  }
  if (conversationId.length <= 20) {
    return conversationId;
  }
  return `${conversationId.slice(0, 10)}…${conversationId.slice(-6)}`;
}

function StatusBanner({
  tone,
  message,
}: {
  tone: "warning" | "error" | "success";
  message: string;
}) {
  const palette =
    tone === "error"
      ? {
          bg: "rgba(243, 114, 127, 0.12)",
          border: "rgba(243, 114, 127, 0.35)",
          color: "var(--negative)",
          role: "alert" as const,
        }
      : tone === "warning"
        ? {
            bg: "rgba(255, 164, 43, 0.1)",
            border: "rgba(255, 164, 43, 0.35)",
            color: "var(--warning)",
            role: "status" as const,
          }
        : {
            bg: "rgba(30, 215, 96, 0.1)",
            border: "rgba(30, 215, 96, 0.3)",
            color: "var(--accent)",
            role: "status" as const,
          };

  return (
    <div
      role={palette.role}
      style={{
        padding: tone === "success" ? "8px 14px" : "10px 14px",
        borderRadius: "var(--radius-card)",
        background: palette.bg,
        border: `1px solid ${palette.border}`,
        color: palette.color,
        fontSize: 13,
        display: "flex",
        alignItems: "center",
        gap: 8,
      }}
    >
      {tone !== "success" ? <AlertTriangle size={15} aria-hidden /> : null}
      <span>{message}</span>
    </div>
  );
}

function ChannelBadge({ channel }: { channel: AssistantChannel }) {
  const meta = CHANNEL_META[channel];
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: "1px 8px",
        borderRadius: "var(--radius-pill)",
        fontSize: 11,
        fontWeight: 700,
        color: meta.color,
        background: meta.bg,
        border: `1px solid ${meta.border}`,
        lineHeight: 1.5,
      }}
    >
      {meta.label}
    </span>
  );
}

function ToolReceiptsDetails({
  messageId,
  toolCalls,
  defaultOpen = false,
}: {
  messageId: string;
  toolCalls: readonly ChatToolReceipt[];
  defaultOpen?: boolean;
}) {
  return (
    <details
      open={defaultOpen}
      style={{
        marginTop: 12,
        paddingTop: 10,
        borderTop: "1px solid var(--divider)",
      }}
    >
      <summary
        style={{
          cursor: "pointer",
          fontSize: 12,
          color: "var(--text-muted)",
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
        }}
      >
        <Wrench size={12} aria-hidden />
        <span>已调用 {toolCalls.length} 项能力回执（点击展开详情）</span>
      </summary>
      <ul
        style={{
          listStyle: "none",
          margin: "8px 0 0",
          padding: 0,
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        {toolCalls.map((receipt, index) => (
          <li
            key={`${messageId}_tool_${index}`}
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 8,
              padding: "6px 10px",
              borderRadius: 6,
              background: receipt.isWrite
                ? "rgba(30, 215, 96, 0.08)"
                : "rgba(255, 255, 255, 0.04)",
              border: receipt.isWrite
                ? "1px solid rgba(30, 215, 96, 0.25)"
                : "1px solid var(--divider)",
              fontSize: 12,
            }}
          >
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontWeight: 700,
                color: receipt.ok ? "var(--accent)" : "var(--warning)",
              }}
            >
              {receipt.ok ? (
                <CheckCircle2 size={12} aria-hidden />
              ) : (
                <AlertTriangle size={12} aria-hidden />
              )}
              {toolDisplayName(receipt.toolName)}
            </span>
            {receipt.isWrite ? (
              <span
                style={{
                  fontSize: 11,
                  padding: "1px 7px",
                  borderRadius: "var(--radius-pill)",
                  background: receipt.ok
                    ? "rgba(30, 215, 96, 0.16)"
                    : "rgba(255, 164, 43, 0.16)",
                  color: receipt.ok ? "var(--accent)" : "var(--warning)",
                  fontWeight: 700,
                }}
              >
                {receipt.ok ? "写操作已执行" : "写操作未完成"}
              </span>
            ) : null}
            <span style={{ color: "var(--text-soft)" }}>{receipt.summary}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function AssistantChat() {
  const [viewMode, setViewMode] = useState<AssistantViewMode>("chat");
  const activeChatMode: AssistantChatMode = viewMode === "setup" ? "setup" : "general";
  const activeConversationId =
    activeChatMode === "setup" ? SETUP_WEB_CONVERSATION_ID : DEFAULT_WEB_CONVERSATION_ID;
  const activeConversationIdRef = useRef<string>(activeConversationId);
  activeConversationIdRef.current = activeConversationId;

  // 当前对话 / 配置管家状态（按 activeConversationId 自动隔离切换）
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [summary, setSummary] = useState<string | null>(null);
  const [isDemo, setIsDemo] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [sending, setSending] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [inputText, setInputText] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);

  // 全渠道对话存档状态
  const [archiveChannel, setArchiveChannel] = useState<AssistantChannelFilter>("all");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [searchDraft, setSearchDraft] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [archivePage, setArchivePage] = useState(1);
  const [archiveReloadNonce, setArchiveReloadNonce] = useState(0);
  const [sessions, setSessions] = useState<ArchiveSessionItem[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [archiveItems, setArchiveItems] = useState<ArchiveMessageItem[]>([]);
  const [archiveTotal, setArchiveTotal] = useState(0);
  const [archiveHasMore, setArchiveHasMore] = useState(false);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const archiveListRef = useRef<HTMLDivElement | null>(null);
  const selectedSessionIdRef = useRef<string | null>(null);

  useEffect(() => {
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedSessionId]);

  useEffect(() => {
    if (viewMode === "archive") return;
    const controller = new AbortController();
    const targetConvId = activeConversationId;
    const loadHistory = async () => {
      setLoadingHistory(true);
      setErrorMessage(null);
      setStatusNote(null);
      setMessages([]);
      setSummary(null);
      setInputText("");
      try {
        const res = await fetch(
          `/api/assistant/chat?conversationId=${encodeURIComponent(targetConvId)}`,
          { cache: "no-store", signal: controller.signal },
        );
        const data = (await res.json().catch(() => ({}))) as GetHistoryResponse;
        if (controller.signal.aborted || activeConversationIdRef.current !== targetConvId) return;
        if (!res.ok) {
          throw new Error(data.error ?? `加载对话历史失败（状态码 ${res.status}）`);
        }
        setMessages(Array.isArray(data.messages) ? data.messages : []);
        setSummary(typeof data.summary === "string" && data.summary.trim() ? data.summary : null);
        setIsDemo(Boolean(data.isDemo));
      } catch (error) {
        if (controller.signal.aborted) return;
        setErrorMessage(error instanceof Error ? error.message : "加载对话历史失败，请稍后重试。");
      } finally {
        if (!controller.signal.aborted) setLoadingHistory(false);
      }
    };
    void loadHistory();
    return () => {
      controller.abort();
    };
  }, [activeConversationId, viewMode]);

  useEffect(() => {
    if (viewMode === "chat" || viewMode === "setup") {
      listEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [messages.length, sending, viewMode]);

  // 加载全渠道会话清单
  useEffect(() => {
    if (viewMode !== "archive") return;
    const controller = new AbortController();
    const loadSessions = async () => {
      setSessionsLoading(true);
      setSessionsError(null);
      try {
        const query = new URLSearchParams({ channel: archiveChannel, limit: "50" });
        const res = await fetch(`/api/assistant/sessions?${query.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const data = (await res.json().catch(() => ({}))) as GetSessionsResponse;
        if (controller.signal.aborted) return;
        if (!res.ok) {
          throw new Error(data.error ?? `加载会话清单失败（状态码 ${res.status}）`);
        }
        const nextSessions = Array.isArray(data.sessions) ? data.sessions : [];
        setSessions(nextSessions);
        const currentSelected = selectedSessionIdRef.current;
        if (currentSelected && !nextSessions.some((item) => item.id === currentSelected)) {
          setSelectedSessionId(null);
          setArchivePage(1);
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        setSessions([]);
        setSessionsError(
          error instanceof Error ? error.message : "加载会话清单失败，请稍后重试。",
        );
      } finally {
        if (!controller.signal.aborted) setSessionsLoading(false);
      }
    };
    void loadSessions();
    return () => {
      controller.abort();
    };
  }, [viewMode, archiveChannel, archiveReloadNonce]);

  // 加载分页全渠道对话存档
  useEffect(() => {
    if (viewMode !== "archive") return;
    const controller = new AbortController();
    const loadArchive = async () => {
      setArchiveLoading(true);
      setArchiveError(null);
      try {
        const query = new URLSearchParams({
          channel: archiveChannel,
          page: String(archivePage),
          pageSize: String(ARCHIVE_PAGE_SIZE),
        });
        if (selectedSessionId) {
          query.set("sessionId", selectedSessionId);
        }
        if (appliedSearch) {
          query.set("search", appliedSearch);
        }
        const res = await fetch(`/api/assistant/archive?${query.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const data = (await res.json().catch(() => ({}))) as GetArchiveResponse;
        if (controller.signal.aborted) return;
        if (!res.ok) {
          throw new Error(data.error ?? `加载对话存档失败（状态码 ${res.status}）`);
        }
        const nextItems = Array.isArray(data.items) ? data.items : [];
        const nextTotal = typeof data.total === "number" ? data.total : 0;
        const nextTotalPages = Math.max(1, Math.ceil(nextTotal / ARCHIVE_PAGE_SIZE));
        setArchiveItems(nextItems);
        setArchiveTotal(nextTotal);
        setArchiveHasMore(Boolean(data.hasMore));
        if (archivePage > nextTotalPages) {
          setArchivePage(nextTotalPages);
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        setArchiveItems([]);
        setArchiveTotal(0);
        setArchiveHasMore(false);
        setArchiveError(
          error instanceof Error ? error.message : "加载对话存档失败，请稍后重试。",
        );
      } finally {
        if (!controller.signal.aborted) setArchiveLoading(false);
      }
    };
    void loadArchive();
    return () => {
      controller.abort();
    };
  }, [viewMode, archiveChannel, selectedSessionId, appliedSearch, archivePage, archiveReloadNonce]);

  const sendMessage = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed || sending || clearing || isDemo) return;
    const targetConvId = activeConversationId;
    const targetMode = activeChatMode;

    setSending(true);
    setErrorMessage(null);
    setStatusNote(null);

    const optimisticUser: ChatMessageItem = {
      id: `local_user_${Date.now()}`,
      role: "user",
      content: trimmed,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticUser]);
    setInputText("");

    try {
      const res = await fetch("/api/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: targetConvId,
          mode: targetMode,
          message: trimmed,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as PostChatResponse;
      if (!res.ok) {
        throw new Error(data.error ?? `发送失败（状态码 ${res.status}）`);
      }

      if (activeConversationIdRef.current !== targetConvId) {
        setArchiveReloadNonce((n) => n + 1);
        return;
      }

      const assistantReply: ChatMessageItem = {
        id: `local_assistant_${Date.now()}`,
        role: "assistant",
        content: typeof data.reply === "string" && data.reply.trim() ? data.reply : "已完成处理。",
        ...(Array.isArray(data.toolReceipts) && data.toolReceipts.length > 0
          ? { toolCalls: data.toolReceipts }
          : {}),
        ...(data.usedFallback ? { usedFallback: true } : {}),
        createdAt: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, assistantReply]);
      setArchiveReloadNonce((n) => n + 1);
    } catch (error) {
      if (activeConversationIdRef.current === targetConvId) {
        setMessages((prev) => prev.filter((item) => item.id !== optimisticUser.id));
        setInputText(trimmed);
        setErrorMessage(error instanceof Error ? error.message : "发送指令失败，请稍后重试。");
      }
    } finally {
      setSending(false);
    }
  };

  const clearConversation = async () => {
    if (sending || clearing || isDemo) return;
    const targetConvId = activeConversationId;
    setClearing(true);
    setErrorMessage(null);
    setStatusNote(null);
    try {
      const res = await fetch(
        `/api/assistant/chat?conversationId=${encodeURIComponent(targetConvId)}`,
        { method: "DELETE" },
      );
      const data = (await res.json().catch(() => ({}))) as { cleared?: boolean; error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? `清空对话失败（状态码 ${res.status}）`);
      }
      if (activeConversationIdRef.current === targetConvId) {
        setMessages([]);
        setSummary(null);
        setStatusNote("已开启新对话，旧记录已归档至「全渠道对话存档」，随时可回看。");
      }
      setArchiveReloadNonce((n) => n + 1);
    } catch (error) {
      if (activeConversationIdRef.current === targetConvId) {
        setErrorMessage(error instanceof Error ? error.message : "清空对话失败，请稍后重试。");
      }
    } finally {
      setClearing(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendMessage(inputText);
    }
  };

  const handleChannelChange = useCallback((next: AssistantChannelFilter) => {
    setArchiveChannel(next);
    setSelectedSessionId(null);
    setArchivePage(1);
    setSessions([]);
    setArchiveItems([]);
    setArchiveTotal(0);
    setArchiveHasMore(false);
    setSessionsError(null);
    setArchiveError(null);
  }, []);

  const handleSelectSession = useCallback((nextSessionId: string | null) => {
    setSelectedSessionId(nextSessionId);
    setArchivePage(1);
  }, []);

  const handleArchiveSearchSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setAppliedSearch(searchDraft.trim());
    setArchivePage(1);
  };

  const handleClearSearch = () => {
    setSearchDraft("");
    setAppliedSearch("");
    setArchivePage(1);
  };

  const handleRefreshArchive = () => {
    setArchiveReloadNonce((n) => n + 1);
  };

  const handlePageChange = (nextPage: number) => {
    setArchivePage(nextPage);
    archiveListRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  };

  const controlsDisabled = sending || clearing || isDemo;
  const activePrompts = viewMode === "setup" ? SETUP_QUICK_PROMPTS : QUICK_PROMPTS;
  const isChatLikeView = viewMode === "chat" || viewMode === "setup";
  const totalPages = Math.max(1, Math.ceil(archiveTotal / ARCHIVE_PAGE_SIZE));
  const activeSessionDetail = selectedSessionId
    ? (sessions.find((item) => item.id === selectedSessionId) ?? null)
    : null;
  const lowerSearch = appliedSearch.toLowerCase();

  return (
    <section
      className="panel"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 16,
        maxWidth: viewMode === "archive" ? 1120 : 960,
        minHeight: "calc(100vh - 170px)",
      }}
      aria-label="智能体对话工作台"
    >
      <div className="panel-header" style={{ flexWrap: "wrap", gap: 12 }}>
        <div>
          <h2 className="panel-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Bot size={18} style={{ color: "var(--accent)" }} aria-hidden />
            巡影智能体
          </h2>
          <p className="panel-note">
            支持查库补缺、实盘与 Emby 核验、洗版换源、任务与库整理排障、豆瓣想看同步、链接直转及全渠道对话永久存档
          </p>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <div
            role="tablist"
            aria-label="视图切换"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: 3,
              borderRadius: "var(--radius-pill)",
              background: "var(--bg-raised)",
              border: "1px solid var(--divider)",
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "chat"}
              className={`filter-pill${viewMode === "chat" ? " is-active" : ""}`}
              onClick={() => setViewMode("chat")}
              disabled={sending || clearing}
              style={{
                border: "none",
                cursor: sending || clearing ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              <MessageSquare size={13} aria-hidden />
              当前对话
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "setup"}
              className={`filter-pill${viewMode === "setup" ? " is-active" : ""}`}
              onClick={() => setViewMode("setup")}
              disabled={sending || clearing}
              style={{
                border: "none",
                cursor: sending || clearing ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              <Wrench size={13} aria-hidden />
              帮我配置
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "archive"}
              className={`filter-pill${viewMode === "archive" ? " is-active" : ""}`}
              onClick={() => setViewMode("archive")}
              disabled={sending || clearing}
              style={{
                border: "none",
                cursor: sending || clearing ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              <Archive size={13} aria-hidden />
              全渠道对话存档
            </button>
          </div>

          {isChatLikeView ? (
            <button
              type="button"
              className="ghost-button danger"
              onClick={() => {
                void clearConversation();
              }}
              disabled={controlsDisabled || (messages.length === 0 && !summary)}
              style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
            >
              {clearing ? (
                <LoaderCircle size={14} className="spin" aria-hidden />
              ) : (
                <RotateCcw size={14} aria-hidden />
              )}
              {clearing ? "归档中…" : "新对话 / 清空对话"}
            </button>
          ) : null}
        </div>
      </div>

      {isDemo ? (
        <StatusBanner
          tone="warning"
          message="当前处于演示模式（只读），仅可浏览既有对话记录，无法发送新指令或清空会话。"
        />
      ) : null}

      {isChatLikeView ? (
        <>
          {viewMode === "setup" ? (
            <div
              style={{
                padding: "10px 14px",
                borderRadius: "var(--radius-card)",
                background: "rgba(30, 215, 96, 0.08)",
                border: "1px solid rgba(30, 215, 96, 0.28)",
                fontSize: 13,
                color: "var(--text-soft)",
                lineHeight: 1.55,
              }}
            >
              <strong style={{ color: "var(--accent)" }}>专职配置管家模式：</strong>
              只负责全盘体检、路径换算、教您获取令牌并直接代您写入配置与实测验收。您可直接粘贴
              docker-compose.yml / 容器挂载信息、OpenList 令牌或 Emby API 密钥，敏感凭证写入存档前会自动脱敏。
            </div>
          ) : null}
          {errorMessage ? <StatusBanner tone="error" message={errorMessage} /> : null}
          {statusNote ? <StatusBanner tone="success" message={statusNote} /> : null}

          {summary ? (
            <details
              style={{
                background: "var(--bg-raised)",
                border: "1px solid var(--divider)",
                borderRadius: "var(--radius-card)",
                padding: "10px 14px",
              }}
            >
              <summary
                style={{
                  cursor: "pointer",
                  fontSize: 13,
                  fontWeight: 600,
                  color: "var(--text-soft)",
                }}
              >
                更早对话上下文摘要（已自动压缩归档）
              </summary>
              <p
                style={{
                  marginTop: 8,
                  fontSize: 12.5,
                  whiteSpace: "pre-wrap",
                  color: "var(--text-muted)",
                }}
              >
                {summary}
              </p>
            </details>
          ) : null}

          <div
            style={{
              flex: 1,
              minHeight: 320,
              maxHeight: "62vh",
              overflowY: "auto",
              display: "flex",
              flexDirection: "column",
              gap: 14,
              padding: "12px 4px",
            }}
            aria-live="polite"
          >
            {loadingHistory ? (
              <div className="quiet-state compact">
                <LoaderCircle size={20} className="spin" aria-hidden />
                <strong>正在恢复历史对话…</strong>
              </div>
            ) : messages.length === 0 ? (
              <div className="quiet-state compact" style={{ gap: 14 }}>
                {viewMode === "setup" ? (
                  <Wrench size={24} style={{ color: "var(--accent)" }} aria-hidden />
                ) : (
                  <Sparkles size={24} style={{ color: "var(--accent)" }} aria-hidden />
                )}
                <strong>
                  {viewMode === "setup" ? "开始让配置管家帮你体检与代配" : "开始与巡影智能体对话"}
                </strong>
                <p style={{ maxWidth: 520 }}>
                  {viewMode === "setup"
                    ? "点击下方「一键全盘体检所有配置」，我会自动检查网盘、OpenList、STRM、Emby、TMDB 与 PanSou 状态，并一步一步教您拿令牌、直接帮您填好测通："
                    : "你可以直接输入自然语言指令、粘贴 115 / 夸克 / 光鸭 / 天翼 / UC / 123 分享链接或磁力链接，或点击下方常用指令快速开始："}
                </p>
                <div
                  style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "center" }}
                >
                  {activePrompts.map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      className="secondary-button"
                      disabled={controlsDisabled}
                      onClick={() => {
                        void sendMessage(item.prompt);
                      }}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg) => {
                const isUser = msg.role === "user";
                const timeLabel = formatMessageTime(msg.createdAt);
                return (
                  <article
                    key={msg.id}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: isUser ? "flex-end" : "flex-start",
                      gap: 6,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        fontSize: 12,
                        color: "var(--text-muted)",
                      }}
                    >
                      {isUser ? (
                        <User size={13} aria-hidden />
                      ) : (
                        <Bot size={13} style={{ color: "var(--accent)" }} aria-hidden />
                      )}
                      <span>{isUser ? "我" : viewMode === "setup" ? "配置管家" : "AI 助手"}</span>
                      {timeLabel ? <span>· {timeLabel}</span> : null}
                    </div>

                    <div
                      style={{
                        maxWidth: "88%",
                        padding: "12px 16px",
                        borderRadius: "var(--radius-card)",
                        background: isUser ? "var(--bg-card)" : "var(--bg-raised)",
                        border: isUser
                          ? "1px solid rgba(30, 215, 96, 0.35)"
                          : "1px solid var(--divider)",
                        color: "var(--text)",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                        lineHeight: 1.6,
                        fontSize: 14,
                      }}
                    >
                      {msg.content}

                      {!isUser && msg.toolCalls && msg.toolCalls.length > 0 ? (
                        <ToolReceiptsDetails messageId={msg.id} toolCalls={msg.toolCalls} />
                      ) : null}

                      {!isUser && msg.usedFallback ? (
                        <p
                          style={{
                            marginTop: 8,
                            paddingTop: 8,
                            borderTop: "1px dashed var(--divider)",
                            fontSize: 12,
                            color: "var(--warning)",
                          }}
                        >
                          说明：本次响应通过内置规则兜底引擎生成（未启用外部 AI 模型或当前模型不可用）。
                        </p>
                      ) : null}
                    </div>
                  </article>
                );
              })
            )}

            {sending ? (
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                  padding: "10px 14px",
                  borderRadius: "var(--radius-card)",
                  background: "var(--bg-raised)",
                  border: "1px solid var(--divider)",
                  color: "var(--text-muted)",
                  fontSize: 13,
                  alignSelf: "flex-start",
                }}
              >
                <LoaderCircle size={14} className="spin" aria-hidden />
                <span>
                  {viewMode === "setup"
                    ? "配置管家正在体检与写入配置…"
                    : "智能体正在思考并调用工具处理中…"}
                </span>
              </div>
            ) : null}

            <div ref={listEndRef} />
          </div>

          {messages.length > 0 ? (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {activePrompts.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  className="ghost-button"
                  disabled={controlsDisabled}
                  style={{ fontSize: 12, padding: "4px 10px" }}
                  onClick={() => {
                    void sendMessage(item.prompt);
                  }}
                >
                  {item.label}
                </button>
              ))}
            </div>
          ) : null}

          <form
            onSubmit={(event) => {
              event.preventDefault();
              void sendMessage(inputText);
            }}
            style={{
              display: "flex",
              gap: 10,
              alignItems: "flex-end",
              borderTop: "1px solid var(--divider)",
              paddingTop: 12,
            }}
          >
            <textarea
              value={inputText}
              onChange={(event) => setInputText(event.target.value)}
              onKeyDown={handleKeyDown}
              disabled={controlsDisabled}
              rows={2}
              maxLength={12000}
              placeholder={
                isDemo
                  ? "演示模式下不可发送消息"
                  : viewMode === "setup"
                    ? "输入配置需求，或直接粘贴 OpenList 令牌、Emby 密钥、docker-compose.yml 容器配置（敏感凭证落库存档时自动脱敏）"
                    : "输入指令或粘贴分享链接 / 磁力链接（回车发送，Shift+回车换行）"
              }
              aria-label={viewMode === "setup" ? "向配置管家发送消息" : "向 AI 助手发送消息"}
              style={{
                flex: 1,
                minHeight: 44,
                maxHeight: 160,
                resize: "vertical",
                padding: "10px 14px",
                borderRadius: "var(--radius-card)",
                background: "var(--bg-raised)",
                border: "1px solid var(--border)",
                color: "var(--text)",
                fontFamily: "inherit",
                fontSize: 14,
                lineHeight: 1.5,
              }}
            />
            <button
              type="submit"
              className="primary-button"
              disabled={controlsDisabled || !inputText.trim()}
            >
              {sending ? (
                <LoaderCircle size={15} className="spin" aria-hidden />
              ) : (
                <Send size={15} aria-hidden />
              )}
              {sending ? "处理中" : "发送"}
            </button>
          </form>
        </>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 14, flex: 1 }}>
          {/* 渠道筛选 + 关键词搜索 + 刷新工具栏 */}
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              paddingBottom: 12,
              borderBottom: "1px solid var(--divider)",
            }}
          >
            <div
              role="group"
              aria-label="按渠道筛选存档"
              style={{ display: "flex", flexWrap: "wrap", gap: 6 }}
            >
              {CHANNEL_FILTERS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  className={`filter-pill${archiveChannel === item.value ? " is-active" : ""}`}
                  onClick={() => handleChannelChange(item.value)}
                  style={{ border: "none", cursor: "pointer" }}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <form
                onSubmit={handleArchiveSearchSubmit}
                style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
              >
                <label className="search-box search-box-compact" style={{ width: 250 }}>
                  <Search size={14} aria-hidden />
                  <input
                    type="text"
                    value={searchDraft}
                    onChange={(event) => setSearchDraft(event.target.value)}
                    maxLength={100}
                    placeholder="检索对话内容或工具回执…"
                    aria-label="搜索对话存档关键词"
                  />
                  {searchDraft ? (
                    <button
                      type="button"
                      className="search-box-compact-clear"
                      onClick={handleClearSearch}
                      aria-label="清空搜索词"
                    >
                      <X size={13} aria-hidden />
                    </button>
                  ) : null}
                </label>
                <button type="submit" className="secondary-button" style={{ height: 36 }}>
                  检索
                </button>
              </form>

              <button
                type="button"
                className="ghost-button"
                onClick={handleRefreshArchive}
                disabled={archiveLoading || sessionsLoading}
                style={{ display: "inline-flex", alignItems: "center", gap: 6, height: 36 }}
              >
                <RefreshCw
                  size={13}
                  className={archiveLoading || sessionsLoading ? "spin" : undefined}
                  aria-hidden
                />
                刷新
              </button>
            </div>
          </div>

          {sessionsError ? <StatusBanner tone="error" message={sessionsError} /> : null}
          {archiveError ? <StatusBanner tone="error" message={archiveError} /> : null}

          {/* 会话列表 + 完整消息时间线主体 */}
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 14,
              flex: 1,
              alignItems: "stretch",
            }}
          >
            {/* 会话清单侧栏（窄屏自动堆叠在顶部） */}
            <aside
              aria-label="全渠道会话列表"
              style={{
                flex: "1 1 250px",
                maxWidth: 300,
                minWidth: 230,
                display: "flex",
                flexDirection: "column",
                gap: 8,
                padding: 10,
                borderRadius: "var(--radius-card)",
                background: "var(--bg-raised)",
                border: "1px solid var(--divider)",
                maxHeight: "62vh",
                overflowY: "auto",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  fontSize: 12,
                  color: "var(--text-muted)",
                  padding: "2px 4px",
                }}
              >
                <strong style={{ color: "var(--text-soft)" }}>会话列表（{sessions.length}）</strong>
                {sessionsLoading ? <LoaderCircle size={13} className="spin" aria-hidden /> : null}
              </div>

              <button
                type="button"
                onClick={() => handleSelectSession(null)}
                style={{
                  textAlign: "left",
                  padding: "9px 10px",
                  borderRadius: "var(--radius-card)",
                  border:
                    selectedSessionId === null
                      ? "1px solid rgba(30, 215, 96, 0.45)"
                      : "1px solid transparent",
                  background:
                    selectedSessionId === null ? "rgba(30, 215, 96, 0.1)" : "var(--bg-card)",
                  color: "var(--text)",
                  cursor: "pointer",
                  fontFamily: "inherit",
                  display: "flex",
                  flexDirection: "column",
                  gap: 2,
                }}
              >
                <span style={{ fontSize: 13, fontWeight: 700 }}>全部会话时间线</span>
                <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  按时间倒序汇总当前筛选渠道下的全部原话
                </span>
              </button>

              {sessions.length === 0 && !sessionsLoading ? (
                <p style={{ fontSize: 12, color: "var(--text-muted)", padding: "8px 4px" }}>
                  当前渠道暂无已存档会话。
                </p>
              ) : (
                sessions.map((session) => {
                  const selected = selectedSessionId === session.id;
                  const updatedLabel = formatMessageTime(session.updatedAt);
                  return (
                    <button
                      key={session.id}
                      type="button"
                      onClick={() => handleSelectSession(session.id)}
                      style={{
                        textAlign: "left",
                        padding: "9px 10px",
                        borderRadius: "var(--radius-card)",
                        border: selected
                          ? "1px solid rgba(30, 215, 96, 0.45)"
                          : "1px solid var(--divider)",
                        background: selected ? "rgba(30, 215, 96, 0.1)" : "var(--bg-surface)",
                        color: "var(--text)",
                        cursor: "pointer",
                        fontFamily: "inherit",
                        display: "flex",
                        flexDirection: "column",
                        gap: 5,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                        }}
                      >
                        <ChannelBadge channel={session.channel} />
                        <span style={{ fontSize: 11, color: "var(--text-faint)" }}>
                          {updatedLabel}
                        </span>
                      </div>
                      <div
                        style={{
                          fontSize: 12.5,
                          fontWeight: 600,
                          color: "var(--text)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={session.conversationId}
                      >
                        {formatConversationLabel(session.channel, session.conversationId)}
                      </div>
                      {session.lastMessagePreview ? (
                        <div
                          style={{
                            fontSize: 11.5,
                            color: "var(--text-muted)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {session.lastRole === "user" ? "我：" : "助手："}
                          {session.lastMessagePreview}
                        </div>
                      ) : null}
                      <div style={{ fontSize: 11, color: "var(--text-faint)" }}>
                        共 {session.messageCount} 条 · 活跃上下文 {session.activeMessageCount} 条
                      </div>
                    </button>
                  );
                })
              )}
            </aside>

            {/* 右侧完整存档时间线与分页 */}
            <div
              style={{
                flex: "3 1 460px",
                minWidth: 0,
                display: "flex",
                flexDirection: "column",
                gap: 10,
              }}
            >
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  fontSize: 12.5,
                  color: "var(--text-muted)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span>
                    共 <strong style={{ color: "var(--text)" }}>{archiveTotal}</strong> 条存档消息
                  </span>
                  {activeSessionDetail ? (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      · 仅看：
                      <ChannelBadge channel={activeSessionDetail.channel} />
                      <span>
                        {formatConversationLabel(
                          activeSessionDetail.channel,
                          activeSessionDetail.conversationId,
                        )}
                      </span>
                    </span>
                  ) : null}
                  {appliedSearch ? (
                    <span>
                      · 关键词：<strong style={{ color: "var(--accent)" }}>{appliedSearch}</strong>
                    </span>
                  ) : null}
                </div>
                <span>
                  第 {archivePage} / {totalPages} 页
                </span>
              </div>

              {activeSessionDetail?.summary ? (
                <details
                  style={{
                    background: "var(--bg-raised)",
                    border: "1px solid var(--divider)",
                    borderRadius: "var(--radius-card)",
                    padding: "9px 12px",
                  }}
                >
                  <summary
                    style={{
                      cursor: "pointer",
                      fontSize: 12.5,
                      fontWeight: 600,
                      color: "var(--text-soft)",
                    }}
                  >
                    该会话压缩上下文摘要
                  </summary>
                  <p
                    style={{
                      marginTop: 6,
                      fontSize: 12,
                      whiteSpace: "pre-wrap",
                      color: "var(--text-muted)",
                    }}
                  >
                    {activeSessionDetail.summary}
                  </p>
                </details>
              ) : null}

              <div
                ref={archiveListRef}
                style={{
                  flex: 1,
                  minHeight: 320,
                  maxHeight: "56vh",
                  overflowY: "auto",
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                  paddingRight: 4,
                }}
              >
                {archiveLoading ? (
                  <div className="quiet-state compact">
                    <LoaderCircle size={20} className="spin" aria-hidden />
                    <strong>正在加载全渠道对话存档…</strong>
                  </div>
                ) : archiveItems.length === 0 ? (
                  <div className="quiet-state compact">
                    <Archive size={22} style={{ color: "var(--text-muted)" }} aria-hidden />
                    <strong>暂无匹配的对话存档</strong>
                    <p>
                      {appliedSearch
                        ? "请尝试更换或清空搜索关键词，或切换到「全部」渠道查看。"
                        : "网页、微信、飞书与 Telegram 的全部 AI 助手对话都会永久保存在此处。"}
                    </p>
                  </div>
                ) : (
                  archiveItems.map((item) => {
                    const isUser = item.role === "user";
                    const timeLabel = formatMessageTime(item.createdAt, true);
                    const expandTools =
                      Boolean(lowerSearch) &&
                      Boolean(
                        item.toolCalls?.some(
                          (tc) =>
                            tc.summary.toLowerCase().includes(lowerSearch) ||
                            tc.toolName.toLowerCase().includes(lowerSearch),
                        ),
                      );
                    return (
                      <article
                        key={item.id}
                        style={{
                          padding: "12px 14px",
                          borderRadius: "var(--radius-card)",
                          background: isUser ? "var(--bg-card)" : "var(--bg-raised)",
                          border: isUser
                            ? "1px solid rgba(30, 215, 96, 0.25)"
                            : "1px solid var(--divider)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 8,
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            flexWrap: "wrap",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                            fontSize: 12,
                            color: "var(--text-muted)",
                          }}
                        >
                          <div
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                              flexWrap: "wrap",
                            }}
                          >
                            {isUser ? (
                              <User size={13} aria-hidden />
                            ) : (
                              <Bot size={13} style={{ color: "var(--accent)" }} aria-hidden />
                            )}
                            <strong style={{ color: "var(--text-soft)" }}>
                              {isUser ? "我" : "AI 助手"}
                            </strong>
                            <ChannelBadge channel={item.channel} />
                            <span style={{ color: "var(--text-faint)" }}>
                              {formatConversationLabel(item.channel, item.conversationId)}
                            </span>
                            <span
                              style={{
                                fontSize: 11,
                                padding: "1px 7px",
                                borderRadius: "var(--radius-pill)",
                                fontWeight: 600,
                                background: item.archived
                                  ? "rgba(255, 255, 255, 0.06)"
                                  : "rgba(30, 215, 96, 0.14)",
                                color: item.archived ? "var(--text-muted)" : "var(--accent)",
                                border: item.archived
                                  ? "1px solid var(--divider)"
                                  : "1px solid rgba(30, 215, 96, 0.3)",
                              }}
                            >
                              {item.archived ? "历史归档" : "当前上下文"}
                            </span>
                          </div>
                          {timeLabel ? <span>{timeLabel}</span> : null}
                        </div>

                        <div
                          style={{
                            color: "var(--text)",
                            whiteSpace: "pre-wrap",
                            wordBreak: "break-word",
                            lineHeight: 1.6,
                            fontSize: 13.5,
                          }}
                        >
                          {item.content}
                        </div>

                        {item.toolCalls && item.toolCalls.length > 0 ? (
                          <ToolReceiptsDetails
                            messageId={`archive_${item.id}`}
                            toolCalls={item.toolCalls}
                            defaultOpen={expandTools}
                          />
                        ) : null}
                      </article>
                    );
                  })
                )}
              </div>

              {archiveTotal > ARCHIVE_PAGE_SIZE || archivePage > 1 ? (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    paddingTop: 10,
                    borderTop: "1px solid var(--divider)",
                  }}
                >
                  <button
                    type="button"
                    className="ghost-button"
                    disabled={archiveLoading || archivePage <= 1}
                    onClick={() => handlePageChange(archivePage - 1)}
                    style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                  >
                    <ChevronLeft size={14} aria-hidden />
                    上一页
                  </button>
                  <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                    第 {archivePage} / {totalPages} 页（每页 {ARCHIVE_PAGE_SIZE} 条）
                  </span>
                  <button
                    type="button"
                    className="ghost-button"
                    disabled={archiveLoading || !archiveHasMore}
                    onClick={() => handlePageChange(archivePage + 1)}
                    style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                  >
                    下一页
                    <ChevronRight size={14} aria-hidden />
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
