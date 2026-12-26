import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { apiFetch, formatTime, streamAssistantChat } from "../api";
import type { ChatMessage } from "../types";
import { Icon } from "../components/Icons";

interface SessionSummary {
  conversationId: string;
  mode: "normal" | "setup";
  messages: ChatMessage[];
}

function makeWelcomeMessage(mode: "normal" | "setup", text?: string): ChatMessage {
  return {
    id: `welcome_${mode}`,
    role: "assistant",
    mode,
    content:
      text ||
      (mode === "setup"
        ? "你好，已切换到「帮我配置」模式。请告诉我你想绑定的网盘、通知机器人或刮削/追更偏好，我会按当前配置为你生成并协助写入。"
        : "你好，我是巡影内置助手。你可以切换上方「常规 / 帮我配置」双模式，直接用自然语言搜片入队、排查问题或生成配置建议。"),
    createdAt: new Date().toISOString(),
  };
}

function normalizeMode(raw: unknown, fallback: "normal" | "setup" = "normal"): "normal" | "setup" {
  return raw === "setup" ? "setup" : raw === "normal" ? "normal" : fallback;
}

function normalizeRole(raw: unknown): "user" | "assistant" | "system" {
  if (raw === "user" || raw === "assistant" || raw === "system") return raw;
  return "assistant";
}

function normalizeChatMessage(raw: unknown, idx: number, fallbackMode: "normal" | "setup" = "normal"): ChatMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const content =
    typeof obj.content === "string"
      ? obj.content
      : typeof obj.text === "string"
        ? obj.text
        : typeof obj.message === "string"
          ? obj.message
          : "";
  if (!content.trim()) return null;
  const meta = obj.meta && typeof obj.meta === "object" ? (obj.meta as Record<string, unknown>) : null;
  const mode = normalizeMode(obj.mode ?? meta?.mode, fallbackMode);
  const id = typeof obj.id === "string" && obj.id ? obj.id : `msg_${idx}_${Date.now()}`;
  const createdAt = typeof obj.createdAt === "string" && obj.createdAt ? obj.createdAt : new Date().toISOString();
  const conversationId =
    typeof obj.conversationId === "string" && obj.conversationId
      ? obj.conversationId
      : typeof obj.conversation_id === "string" && obj.conversation_id
        ? obj.conversation_id
        : undefined;
  return {
    id,
    role: normalizeRole(obj.role),
    mode,
    content,
    createdAt,
    archived: Boolean(obj.archived),
    conversationId,
  };
}

function extractSessions(data: unknown): SessionSummary[] {
  const out: SessionSummary[] = [];
  if (!data) return out;

  const pushSession = (raw: unknown, idx: number) => {
    if (!raw || typeof raw !== "object") return;
    const obj = raw as Record<string, unknown>;
    const convId = String(obj.conversationId ?? obj.conversation_id ?? obj.id ?? "").trim();
    const mode = normalizeMode(obj.mode, "normal");
    const rawMsgs = Array.isArray(obj.messages)
      ? obj.messages
      : Array.isArray(obj.items)
        ? obj.items
        : [];
    const msgs = rawMsgs
      .map((m, i) => normalizeChatMessage(m, i, mode))
      .filter((m): m is ChatMessage => m !== null);
    if (convId || msgs.length > 0) {
      out.push({
        conversationId: convId || msgs[0]?.conversationId || `session_${idx}`,
        mode,
        messages: msgs,
      });
    }
  };

  if (Array.isArray(data)) {
    // 区分“会话数组”与“消息数组”
    const first = data[0] as Record<string, unknown> | undefined;
    if (first && ("messages" in first || "conversationId" in first) && !("content" in first && "role" in first)) {
      data.forEach(pushSession);
    } else {
      const grouped = new Map<string, SessionSummary>();
      data.forEach((raw, idx) => {
        const msg = normalizeChatMessage(raw, idx);
        if (!msg) return;
        const cid = msg.conversationId || `default_${msg.mode}`;
        const existing = grouped.get(cid);
        if (existing) {
          existing.messages.push(msg);
        } else {
          grouped.set(cid, { conversationId: cid, mode: msg.mode, messages: [msg] });
        }
      });
      out.push(...grouped.values());
    }
    return out;
  }

  if (typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj.sessions)) {
      obj.sessions.forEach(pushSession);
    } else if (Array.isArray(obj.messages)) {
      const cid = String(obj.conversationId ?? obj.conversation_id ?? "").trim();
      const mode = normalizeMode(obj.mode, "normal");
      const msgs = obj.messages
        .map((m, i) => normalizeChatMessage(m, i, mode))
        .filter((m): m is ChatMessage => m !== null);
      if (cid || msgs.length > 0) {
        out.push({ conversationId: cid || msgs[0]?.conversationId || "", mode, messages: msgs });
      }
    } else if (Array.isArray(obj.items)) {
      return extractSessions(obj.items);
    }
  }
  return out;
}

function extractArchiveList(data: unknown): ChatMessage[] {
  let rawList: unknown[] = [];
  if (Array.isArray(data)) {
    rawList = data;
  } else if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj.items)) rawList = obj.items;
    else if (Array.isArray(obj.messages)) rawList = obj.messages;
  }
  return rawList
    .map((m, idx) => normalizeChatMessage(m, idx))
    .filter((m): m is ChatMessage => m !== null);
}

export function ChatDrawer() {
  const [mode, setMode] = useState<"normal" | "setup">("normal");
  const [conversationId, setConversationId] = useState<string | undefined>(undefined);
  const [sessionsCache, setSessionsCache] = useState<SessionSummary[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([makeWelcomeMessage("normal")]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [archived, setArchived] = useState<ChatMessage[]>([]);
  const [archiveHint, setArchiveHint] = useState<string | null>(null);
  const [memoryCount, setMemoryCount] = useState<number>(0);
  const [llmModel, setLlmModel] = useState<string>("");

  const bottomRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const scrollToBottom = useCallback(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [messages, scrollToBottom]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  // 挂载时从后端恢复最近会话历史与记忆/模型元信息
  useEffect(() => {
    let cancelled = false;
    const restore = async () => {
      const res = await apiFetch<Record<string, unknown>>("/api/assistant/sessions");
      if (cancelled || !res.ok || !res.data) return;
      if (typeof res.data.memoryCount === "number") {
        setMemoryCount(res.data.memoryCount);
      }
      if (typeof res.data.llmModel === "string") {
        setLlmModel(res.data.llmModel);
      }
      const list = extractSessions(res.data);
      setSessionsCache(list);
      if (list.length === 0) return;

      const preferred =
        list.find((s) => s.mode === "normal" && s.messages.length > 0) ||
        list.find((s) => s.messages.length > 0) ||
        list[0];
      if (!preferred) return;

      setMode(preferred.mode);
      if (preferred.conversationId) setConversationId(preferred.conversationId);
      if (preferred.messages.length > 0) {
        setMessages(preferred.messages);
      } else {
        setMessages([makeWelcomeMessage(preferred.mode)]);
      }
    };
    void restore();
    return () => {
      cancelled = true;
    };
  }, []);

  const switchMode = (nextMode: "normal" | "setup") => {
    if (nextMode === mode || sending) return;
    setMode(nextMode);
    setNotice(null);
    const hit = sessionsCache.find((s) => s.mode === nextMode && s.messages.length > 0);
    if (hit) {
      setConversationId(hit.conversationId || undefined);
      setMessages(hit.messages);
    } else {
      setConversationId(undefined);
      setMessages([makeWelcomeMessage(nextMode)]);
    }
  };

  const fetchArchiveList = useCallback(async () => {
    setArchiveLoading(true);
    setArchiveHint(null);
    const res = await apiFetch<unknown>("/api/assistant/archive");
    setArchiveLoading(false);
    if (!res.ok) {
      setArchived([]);
      setArchiveHint(res.error || "加载归档记录失败");
      return;
    }
    setArchived(extractArchiveList(res.data));
  }, []);

  const openArchive = () => {
    setArchiveOpen(true);
    void fetchArchiveList();
  };

  const sendMessage = async (e?: Event) => {
    e?.preventDefault();
    const text = input.trim();
    if (!text || sending) return;

    setInput("");
    setNotice(null);
    const nowIso = new Date().toISOString();
    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: "user",
      mode,
      content: text,
      createdAt: nowIso,
      conversationId,
    };
    const replyId = `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const placeholder: ChatMessage = {
      id: replyId,
      role: "assistant",
      mode,
      content: "",
      createdAt: nowIso,
      conversationId,
    };

    setMessages((prev) => {
      const cleaned = prev.filter((m) => !m.id.startsWith("welcome_"));
      return [...cleaned, userMsg, placeholder];
    });
    setSending(true);

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    let streamedText = "";
    let usedTools: string[] = [];
    let resolvedConvId = conversationId;

    const result = await streamAssistantChat({
      mode,
      conversationId,
      message: text,
      signal: controller.signal,
      onConversationId: (cid) => {
        resolvedConvId = cid;
        setConversationId(cid);
      },
      onTool: (toolName, detail) => {
        if (!usedTools.includes(toolName)) {
          usedTools = [...usedTools, toolName];
        }
        const hintText = `正在调用工具：${toolName}${detail ? `（${detail}）` : ""}`;
        setMessages((prev) =>
          prev.map((m) => (m.id === replyId ? { ...m, toolHint: hintText } : m)),
        );
      },
      onDelta: (delta) => {
        streamedText += delta;
        const snapshot = streamedText;
        setMessages((prev) =>
          prev.map((m) => (m.id === replyId ? { ...m, content: snapshot } : m)),
        );
      },
    });

    setSending(false);
    if (result.conversationId) {
      resolvedConvId = result.conversationId;
      setConversationId(result.conversationId);
    }

    const finalContent = result.ok
      ? streamedText || result.reply || "已完成处理。"
      : streamedText || `请求未完成：${result.error || "未知错误"}`;
    const finalToolHint =
      usedTools.length > 0 ? `已调用工具：${usedTools.join("、")}` : undefined;

    setMessages((prev) => {
      const updated = prev.map((m) =>
        m.id === replyId
          ? { ...m, content: finalContent, conversationId: resolvedConvId, toolHint: finalToolHint }
          : m,
      );
      if (resolvedConvId) {
        setSessionsCache((cache) => {
          const rest = cache.filter((s) => s.conversationId !== resolvedConvId && s.mode !== mode);
          return [{ conversationId: resolvedConvId!, mode, messages: updated }, ...rest];
        });
      }
      return updated;
    });
  };

  const archiveCurrent = async () => {
    const active = messages.filter((m) => !m.id.startsWith("welcome_"));
    if (active.length === 0 && !conversationId) {
      setNotice({ kind: "err", text: "当前还没有可归档的对话内容" });
      return;
    }
    setArchiving(true);
    setNotice(null);
    const res = await apiFetch<{ ok?: boolean; archived?: number; message?: string }>("/api/assistant/archive", {
      method: "POST",
      json: {
        conversationId: conversationId || undefined,
        mode,
      },
    });
    setArchiving(false);
    if (!res.ok) {
      setNotice({ kind: "err", text: res.error || "软归档失败，请稍后重试" });
      return;
    }

    const archivedId = conversationId;
    setConversationId(undefined);
    setSessionsCache((cache) => cache.filter((s) => s.conversationId !== archivedId && s.mode !== mode));
    setMessages([
      makeWelcomeMessage(
        mode,
        res.data?.message ||
          "已将当前对话软归档至归档抽屉。你可以随时在右上角「归档记录」中回顾，或继续开始新对话。",
      ),
    ]);
    setNotice({ kind: "ok", text: res.data?.message || "当前对话已软归档" });
    void fetchArchiveList();
  };

  return (
    <div class="chat-layout">
      <div class="panel-head" style={{ marginBottom: 0 }}>
        <div class="row">
          <h1 class="h1">AI 助手</h1>
          <div class="tabs">
            <button type="button" class={`tab ${mode === "normal" ? "active" : ""}`} disabled={sending} onClick={() => switchMode("normal")}>
              常规模式
            </button>
            <button type="button" class={`tab ${mode === "setup" ? "active" : ""}`} disabled={sending} onClick={() => switchMode("setup")}>
              帮我配置
            </button>
          </div>
          {conversationId && (
            <span class="tag mono" title={conversationId}>
              会话 {conversationId.slice(-8)}
            </span>
          )}
          {memoryCount > 0 && <span class="tag tag-cyan">长期记忆 {memoryCount} 条</span>}
          {llmModel && <span class="tag tag-ok mono">{llmModel}</span>}
        </div>
        <div class="row">
          <button type="button" class="btn btn-sm" disabled={archiving || sending} onClick={() => void archiveCurrent()}>
            {archiving ? "归档中..." : "软归档当前对话"}
          </button>
          <button type="button" class="btn btn-sm" onClick={openArchive}>
            <Icon name="archive" size={14} /> 归档记录
          </button>
        </div>
      </div>

      {notice && (
        <div class={`alert ${notice.kind === "ok" ? "alert-ok" : "alert-err"}`}>{notice.text}</div>
      )}

      <section class="chat-box">
        <div class="chat-messages">
          {messages.map((m) => (
            <div key={m.id} class={`bubble ${m.role === "user" ? "bubble-user" : "bubble-assistant"}`}>
              <div class="dim" style={{ fontSize: "11px", marginBottom: "4px" }}>
                {m.role === "user" ? "我" : "巡影助手"} · {m.mode === "setup" ? "帮我配置" : "常规"}
              </div>
              {m.toolHint && (
                <div class="tag tag-cyan" style={{ marginBottom: "6px", fontSize: "11px" }}>
                  {m.toolHint}
                </div>
              )}
              <div>{m.content || (sending && m.role === "assistant" ? "正在思考..." : "")}</div>
            </div>
          ))}
          <div ref={bottomRef} />
        </div>

        <form class="chat-composer" onSubmit={sendMessage}>
          <input
            class="input"
            style={{ flex: 1 }}
            placeholder={
              mode === "setup"
                ? "描述你想连接的网盘、通知渠道或追更策略..."
                : "输入片名、进度查询或任意片库指令..."
            }
            value={input}
            onInput={(e) => setInput((e.target as HTMLInputElement).value)}
          />
          <button type="submit" class="btn btn-primary" disabled={sending || !input.trim()}>
            {sending ? "生成中..." : "发送"}
          </button>
        </form>
      </section>

      {archiveOpen && (
        <div class="drawer-backdrop" onClick={() => setArchiveOpen(false)}>
          <aside class="drawer-panel" onClick={(e) => e.stopPropagation()}>
            <div class="row" style={{ justifyContent: "space-between" }}>
              <h2 class="h2">永久软归档记录</h2>
              <div class="row" style={{ gap: "6px" }}>
                <button type="button" class="btn btn-ghost btn-icon btn-sm" onClick={() => void fetchArchiveList()} title="刷新归档">
                  <Icon name="refresh" size={14} />
                </button>
                <button type="button" class="btn btn-ghost btn-icon btn-sm" onClick={() => setArchiveOpen(false)}>
                  <Icon name="close" size={16} />
                </button>
              </div>
            </div>
            {archiveHint && <div class="alert alert-err" style={{ fontSize: "12.5px" }}>{archiveHint}</div>}
            {archiveLoading ? (
              <div class="muted" style={{ padding: "20px 0", textAlign: "center" }}>正在读取归档记录...</div>
            ) : archived.length === 0 ? (
              <div class="empty" style={{ padding: "28px 16px" }}>
                <div class="empty-title">暂无归档对话</div>
                <div class="empty-desc">所有软归档的历史对话均永久保留，方便随时回溯。</div>
              </div>
            ) : (
              archived.map((m) => (
                <div key={m.id} class="card" style={{ padding: "12px" }}>
                  <div class="row" style={{ justifyContent: "space-between", fontSize: "11.5px" }}>
                    <div class="row" style={{ gap: "6px" }}>
                      <span class={`tag ${m.role === "user" ? "tag-accent" : "tag-cyan"}`}>
                        {m.role === "user" ? "我" : "助手"}
                      </span>
                      <span class="tag">{m.mode === "setup" ? "帮我配置" : "常规"}</span>
                    </div>
                    <span class="dim mono">{formatTime(m.createdAt)}</span>
                  </div>
                  <div style={{ fontSize: "13px", marginTop: "6px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                    {m.content}
                  </div>
                </div>
              ))
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
