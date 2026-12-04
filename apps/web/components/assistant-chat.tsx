"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  LoaderCircle,
  RotateCcw,
  Send,
  Sparkles,
  User,
  Wrench,
} from "lucide-react";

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

const QUICK_PROMPTS: readonly { label: string; prompt: string }[] = [
  { label: "查当前在追剧集缺集", prompt: "查当前在追剧集缺集" },
  { label: "查看运行中任务与失败原因", prompt: "查看运行中任务与失败原因" },
  { label: "同步豆瓣想看", prompt: "同步豆瓣想看" },
  { label: "查网盘与系统健康状态", prompt: "查网盘与系统健康状态" },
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
};

function toolDisplayName(toolName: string): string {
  return TOOL_LABELS[toolName] ?? "领域工具";
}

function formatMessageTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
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

export function AssistantChat() {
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

  useEffect(() => {
    let active = true;
    const loadHistory = async () => {
      setLoadingHistory(true);
      setErrorMessage(null);
      try {
        const res = await fetch("/api/assistant/chat", { cache: "no-store" });
        const data = (await res.json().catch(() => ({}))) as GetHistoryResponse;
        if (!active) return;
        if (!res.ok) {
          throw new Error(data.error ?? `加载对话历史失败（状态码 ${res.status}）`);
        }
        setMessages(Array.isArray(data.messages) ? data.messages : []);
        setSummary(typeof data.summary === "string" && data.summary.trim() ? data.summary : null);
        setIsDemo(Boolean(data.isDemo));
      } catch (error) {
        if (!active) return;
        setErrorMessage(error instanceof Error ? error.message : "加载对话历史失败，请稍后重试。");
      } finally {
        if (active) setLoadingHistory(false);
      }
    };
    void loadHistory();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    listEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, sending]);

  const sendMessage = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed || sending || clearing || isDemo) return;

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
        body: JSON.stringify({ message: trimmed }),
      });
      const data = (await res.json().catch(() => ({}))) as PostChatResponse;
      if (!res.ok) {
        throw new Error(data.error ?? `发送失败（状态码 ${res.status}）`);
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
    } catch (error) {
      setMessages((prev) => prev.filter((item) => item.id !== optimisticUser.id));
      setInputText(trimmed);
      setErrorMessage(error instanceof Error ? error.message : "发送指令失败，请稍后重试。");
    } finally {
      setSending(false);
    }
  };

  const clearConversation = async () => {
    if (sending || clearing || isDemo) return;
    setClearing(true);
    setErrorMessage(null);
    setStatusNote(null);
    try {
      const res = await fetch("/api/assistant/chat", { method: "DELETE" });
      const data = (await res.json().catch(() => ({}))) as { cleared?: boolean; error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? `清空对话失败（状态码 ${res.status}）`);
      }
      setMessages([]);
      setSummary(null);
      setStatusNote("已开启新对话，旧会话记录已清空。");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "清空对话失败，请稍后重试。");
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

  const controlsDisabled = sending || clearing || isDemo;

  return (
    <section
      className="panel"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 16,
        maxWidth: 960,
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
            支持查库补缺、追更搜片、任务与库整理排障、豆瓣想看同步、分享链与磁力直转，以及长期偏好记忆
          </p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="ghost-button danger"
            onClick={() => {
              void clearConversation();
            }}
            disabled={controlsDisabled || (messages.length === 0 && !summary)}
            style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            {clearing ? <LoaderCircle size={14} className="spin" aria-hidden /> : <RotateCcw size={14} aria-hidden />}
            {clearing ? "清空中…" : "新对话 / 清空对话"}
          </button>
        </div>
      </div>

      {isDemo ? (
        <div
          role="status"
          style={{
            padding: "10px 14px",
            borderRadius: "var(--radius-card)",
            background: "rgba(255, 164, 43, 0.1)",
            border: "1px solid rgba(255, 164, 43, 0.35)",
            color: "var(--warning)",
            fontSize: 13,
            display: "flex",
            alignItems: "center",
            gap: 8,
          }}
        >
          <AlertTriangle size={15} aria-hidden />
          <span>当前处于演示模式（只读），仅可浏览既有对话记录，无法发送新指令或清空会话。</span>
        </div>
      ) : null}

      {errorMessage ? (
        <div
          role="alert"
          style={{
            padding: "10px 14px",
            borderRadius: "var(--radius-card)",
            background: "rgba(243, 114, 127, 0.12)",
            border: "1px solid rgba(243, 114, 127, 0.35)",
            color: "var(--negative)",
            fontSize: 13,
            display: "flex",
            alignItems: "center",
            gap: 8,
          }}
        >
          <AlertTriangle size={15} aria-hidden />
          <span>{errorMessage}</span>
        </div>
      ) : null}

      {statusNote ? (
        <div
          role="status"
          style={{
            padding: "8px 14px",
            borderRadius: "var(--radius-card)",
            background: "rgba(30, 215, 96, 0.1)",
            border: "1px solid rgba(30, 215, 96, 0.3)",
            color: "var(--accent)",
            fontSize: 13,
          }}
        >
          {statusNote}
        </div>
      ) : null}

      {summary ? (
        <details
          style={{
            background: "var(--bg-raised)",
            border: "1px solid var(--divider)",
            borderRadius: "var(--radius-card)",
            padding: "10px 14px",
          }}
        >
          <summary style={{ cursor: "pointer", fontSize: 13, fontWeight: 600, color: "var(--text-soft)" }}>
            更早对话上下文摘要（已自动压缩归档）
          </summary>
          <p style={{ marginTop: 8, fontSize: 12.5, whiteSpace: "pre-wrap", color: "var(--text-muted)" }}>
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
            <Sparkles size={24} style={{ color: "var(--accent)" }} aria-hidden />
            <strong>开始与巡影智能体对话</strong>
            <p style={{ maxWidth: 460 }}>
              你可以直接输入自然语言指令、粘贴 115 / 夸克 / 光鸭 / 天翼 / UC / 123 分享链接或磁力链接，或点击下方常用指令快速开始：
            </p>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "center" }}>
              {QUICK_PROMPTS.map((item) => (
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
                  {isUser ? <User size={13} aria-hidden /> : <Bot size={13} style={{ color: "var(--accent)" }} aria-hidden />}
                  <span>{isUser ? "我" : "AI 助手"}</span>
                  {timeLabel ? <span>· {timeLabel}</span> : null}
                </div>

                <div
                  style={{
                    maxWidth: "88%",
                    padding: "12px 16px",
                    borderRadius: "var(--radius-card)",
                    background: isUser ? "var(--bg-card)" : "var(--bg-raised)",
                    border: isUser ? "1px solid rgba(30, 215, 96, 0.35)" : "1px solid var(--divider)",
                    color: "var(--text)",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    lineHeight: 1.6,
                    fontSize: 14,
                  }}
                >
                  {msg.content}

                  {!isUser && msg.toolCalls && msg.toolCalls.length > 0 ? (
                    <details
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
                        <span>已调用 {msg.toolCalls.length} 项能力回执（点击展开详情）</span>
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
                        {msg.toolCalls.map((receipt, index) => (
                          <li
                            key={`${msg.id}_tool_${index}`}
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
            <span>智能体正在思考并调用工具处理中…</span>
          </div>
        ) : null}

        <div ref={listEndRef} />
      </div>

      {messages.length > 0 ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {QUICK_PROMPTS.map((item) => (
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
          maxLength={4000}
          placeholder={
            isDemo
              ? "演示模式下不可发送消息"
              : "输入指令或粘贴分享链接 / 磁力链接（回车发送，Shift+回车换行）"
          }
          aria-label="向 AI 助手发送消息"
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
          {sending ? <LoaderCircle size={15} className="spin" aria-hidden /> : <Send size={15} aria-hidden />}
          {sending ? "处理中" : "发送"}
        </button>
      </form>
    </section>
  );
}
