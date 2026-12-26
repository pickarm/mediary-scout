import { useEffect, useRef, useState } from "preact/hooks";
import { apiFetch, extractSearchItems, mediaTypeLabel } from "../api";
import { navigate } from "../router";
import type { NavItem, WallResult } from "../types";
import { Icon } from "./Icons";

interface CommandPaletteProps {
  open: boolean;
  navItems: NavItem[];
  onClose: () => void;
}

export function CommandPalette({ open, navItems, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<Array<{ id: string; title: string; sub: string; path: string; badge?: string }>>([]);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setItems([]);
    const t = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(t);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setItems([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      const [searchRes, libRes] = await Promise.all([
        apiFetch<unknown>(`/api/search?q=${encodeURIComponent(q)}`),
        apiFetch<WallResult>(`/api/library/media?search=${encodeURIComponent(q)}&pageSize=8`),
      ]);
      if (cancelled) return;
      const merged: Array<{ id: string; title: string; sub: string; path: string; badge?: string }> = [];
      const seenKeys = new Set<string>();
      if (libRes.ok && libRes.data?.items) {
        for (const w of libRes.data.items) {
          seenKeys.add(`${w.mediaType}_${w.tmdbId}`);
          seenKeys.add(`id_${w.tmdbId}`);
          merged.push({
            id: `lib_${w.id}`,
            title: w.title,
            sub: `${mediaTypeLabel(w.mediaType)} · ${w.year || "未知年份"} · TMDB ${w.tmdbId}`,
            path: `/show/${w.tmdbId}?type=${encodeURIComponent(w.mediaType)}`,
            badge: "已在库",
          });
        }
      }
      if (searchRes.ok && searchRes.data) {
        const list = extractSearchItems(searchRes.data);
        for (const s of list.slice(0, 10)) {
          if (seenKeys.has(`${s.mediaType}_${s.tmdbId}`) || seenKeys.has(`id_${s.tmdbId}`)) continue;
          seenKeys.add(`${s.mediaType}_${s.tmdbId}`);
          merged.push({
            id: `tmdb_${s.mediaType}_${s.tmdbId}`,
            title: s.title,
            sub: `${mediaTypeLabel(s.mediaType)} · ${s.year || "未知年份"}${s.voteAverage ? ` · ★ ${s.voteAverage.toFixed(1)}` : ""}`,
            path: `/show/${s.tmdbId}?type=${encodeURIComponent(s.mediaType)}`,
            badge: s.inLibrary ? "已在库" : "全网",
          });
        }
      }
      setItems(merged);
      setLoading(false);
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query]);

  if (!open) return null;

  const q = query.trim().toLowerCase();
  const routeHits = navItems.filter(
    (n) => !q || n.label.toLowerCase().includes(q) || n.path.toLowerCase().includes(q),
  );

  const jump = (path: string) => {
    onClose();
    navigate(path);
  };

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div class="modal-box" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", alignItems: "center", gap: "10px", padding: "12px 14px", borderBottom: "1px solid var(--border)" }}>
          <Icon name="search" size={16} />
          <input
            ref={inputRef}
            class="input"
            style={{ flex: 1, border: "none", background: "transparent", boxShadow: "none", height: "30px", padding: 0 }}
            placeholder="输入影片名、TMDB 编号或页面名称..."
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              if (e.key === "Enter" && items[0]) jump(items[0].path);
              else if (e.key === "Enter" && routeHits[0]) jump(routeHits[0].path);
            }}
          />
          <button type="button" class="btn btn-ghost btn-sm" onClick={onClose}>
            Esc
          </button>
        </div>

        <div style={{ maxHeight: "60vh", overflowY: "auto" }}>
          {loading && <div class="muted" style={{ padding: "12px 14px", fontSize: "12.5px" }}>正在检索...</div>}

          {items.length > 0 && (
            <div>
              <div class="nav-group-label" style={{ padding: "10px 14px 4px" }}>作品结果</div>
              {items.map((it) => (
                <button key={it.id} type="button" class="modal-item" onClick={() => jump(it.path)}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>{it.title}</div>
                    <div class="dim" style={{ fontSize: "12px" }}>{it.sub}</div>
                  </div>
                  {it.badge && <span class={`tag ${it.badge === "已在库" ? "tag-ok" : "tag-cyan"}`}>{it.badge}</span>}
                </button>
              ))}
            </div>
          )}

          {routeHits.length > 0 && (
            <div>
              <div class="nav-group-label" style={{ padding: "10px 14px 4px" }}>快捷页面</div>
              {routeHits.map((n) => (
                <button key={n.id} type="button" class="modal-item" onClick={() => jump(n.path)}>
                  <span class="row" style={{ gap: "8px" }}>
                    <Icon name={n.icon} size={15} />
                    <span>{n.label}</span>
                  </span>
                  <span class="dim mono" style={{ fontSize: "11.5px" }}>{n.path}</span>
                </button>
              ))}
            </div>
          )}

          {!loading && q && items.length === 0 && routeHits.length === 0 && (
            <div class="muted" style={{ padding: "24px", textAlign: "center", fontSize: "13px" }}>
              未找到匹配的作品或页面
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
