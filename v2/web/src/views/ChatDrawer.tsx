import { useEffect, useRef, useState } from "preact/hooks";
import { apiFetch, formatTime } from "../api";
import type { ChatMessage } from "../types";
import { Icon } from "../components/Icons";

export function ChatDrawer() {
  const [mode, setMode] = useState<"normal" | "setup">("normal");
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: "welcome",
      role: "assistant",
      mode: "normal",
      content: "你好，我是巡影内置助手。你可以切换上方「常规 / 帮我配置」双模式，直接用自然语言搜片入队、排查问题或生成配置建议。",
      createdAt: new Date().toISOString(),
    },
  ]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archived, setArchived] = useState<ChatMessage[]>([]);
  const [archiveHint, setArchiveHint] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length]);

  const loadArchive = async () => {
    setArchiveOpen(true);
    setArchiveHint(null);
    const res = await apiFetch<ChatMessage[] | { items?: ChatMessage[] }>("/api/assistant/archive");
    if (!res.ok) {
      setArchived([]);
      setArchiveHint(res.notReady ? "永久软归档查询接口将在后续阶段接入，当前展示本地演示空态。" : res.error);
      return;
    }
    const list = Array.isArray(res.data) ? res.data : res.data?.items || [];
    setArchived(list);
  };

  const sendMessage = async (e?: Event) => {
    e?.preventDefault();
    const text = input.trim();
    if (!text || sending) return;
    setInput("");
    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: "user",
      mode,
      content: text,
      createdAt: new Date().toISOString(),
    };
    const replyId = `a_${Date.now()}`;
    const placeholder: ChatMessage = {
      id: replyId,
      role: "assistant",
      mode,
      content: "正在思考...",
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, userMsg, placeholder]);
    setSending(true);

    const res = await apiFetch<{ reply?: string; content?: string }>("/api/assistant/chat", {
      method: "POST",
      json: { mode, message: text },
    });
    setSending(false);

    const finalText = res.ok
      ? res.data?.reply || res.data?.content || "已完成处理。"
      : res.notReady
        ? "AI 助手对话后端将在后续阶段接入（已预留流式输出与双模式工具调用协议）。"
        : `请求未完成：${res.error || "未知错误"}`;

    setMessages((prev) =>
      prev.map((m) => (m.id === replyId ? { ...m, content: finalText } : m)),
    );
  };

  const archiveCurrent = () => {
    const active = messages.filter((m) => m.id !== "welcome");
    if (active.length === 0) return;
    setArchived((prev) => [...active.map((m) => ({ ...m, archived: true })), ...prev]);
    setMessages([
      {
        id: "welcome",
        role: "assistant",
        mode,
        content: "已将当前对话软归档至归档抽屉。你可以随时在右上角「归档记录」中回顾，或继续开始新对话。",
        createdAt: new Date().toISOString(),
      },
    ]);
  };

  return (
    <div class="chat-layout">
      <div class="panel-head" style={{ marginBottom: 0 }}>
        <div class="row">
          <h1 class="h1">AI 助手</h1>
          <div class="tabs">
            <button type="button" class={`tab ${mode === "normal" ? "active" : ""}`} onClick={() => setMode("normal")}>
              常规模式
            </button>
            <button type="button" class={`tab ${mode === "setup" ? "active" : ""}`} onClick={() => setMode("setup")}>
              帮我配置
            </button>
          </div>
        </div>
        <div class="row">
          <button type="button" class="btn btn-sm" onClick={archiveCurrent}>
            软归档当前对话
          </button>
          <button type="button" class="btn btn-sm" onClick={() => void loadArchive()}>
            <Icon name="archive" size={14} /> 归档记录
          </button>
        </div>
      </div>

      <section class="chat-box">
        <div class="chat-messages">
          {messages.map((m) => (
            <div key={m.id} class={`bubble ${m.role === "user" ? "bubble-user" : "bubble-assistant"}`}>
              <div class="dim" style={{ fontSize: "11px", marginBottom: "4px" }}>
                {m.role === "user" ? "我" : "巡影助手"} · {m.mode === "setup" ? "帮我配置" : "常规"}
              </div>
              {m.content}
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
            {sending ? "发送中..." : "发送"}
          </button>
        </form>
      </section>

      {archiveOpen && (
        <div class="drawer-backdrop" onClick={() => setArchiveOpen(false)}>
          <aside class="drawer-panel" onClick={(e) => e.stopPropagation()}>
            <div class="row" style={{ justifyContent: "space-between" }}>
              <h2 class="h2">永久软归档记录</h2>
              <button type="button" class="btn btn-ghost btn-icon btn-sm" onClick={() => setArchiveOpen(false)}>
                <Icon name="close" size={16} />
              </button>
            </div>
            {archiveHint && <div class="alert alert-warn" style={{ fontSize: "12.5px" }}>{archiveHint}</div>}
            {archived.length === 0 ? (
              <div class="empty" style={{ padding: "28px 16px" }}>
                <div class="empty-title">暂无归档对话</div>
                <div class="empty-desc">所有软归档的历史对话均永久保留，方便随时回溯。</div>
              </div>
            ) : (
              archived.map((m) => (
                <div key={m.id} class="card" style={{ padding: "12px" }}>
                  <div class="row" style={{ justifyContent: "space-between", fontSize: "11.5px" }}>
                    <span class="tag">{m.mode === "setup" ? "帮我配置" : "常规"}</span>
                    <span class="dim mono">{formatTime(m.createdAt)}</span>
                  </div>
                  <div style={{ fontSize: "13px", marginTop: "6px", whiteSpace: "pre-wrap" }}>{m.content}</div>
                </div>
              ))
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
