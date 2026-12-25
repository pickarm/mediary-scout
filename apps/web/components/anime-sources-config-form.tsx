"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Check, LoaderCircle } from "lucide-react";
import { saveAnimeSourcesConfigAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";

export interface AnimeSourcesConfigFormProps {
  initialEnabled: boolean;
  initialAnimeGardenBaseUrl: string;
  initialMikanBaseUrl: string;
}

/**
 * 动漫专用磁力检索源配置表单（AnimeGarden / 蜜柑计划 Mikan）。
 */
export function AnimeSourcesConfigForm({
  initialEnabled,
  initialAnimeGardenBaseUrl,
  initialMikanBaseUrl,
}: AnimeSourcesConfigFormProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [animeGardenBaseUrl, setAnimeGardenBaseUrl] = useState(initialAnimeGardenBaseUrl);
  const [mikanBaseUrl, setMikanBaseUrl] = useState(initialMikanBaseUrl);
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    setEnabled(initialEnabled);
  }, [initialEnabled]);

  useEffect(() => {
    setAnimeGardenBaseUrl(initialAnimeGardenBaseUrl);
  }, [initialAnimeGardenBaseUrl]);

  useEffect(() => {
    setMikanBaseUrl(initialMikanBaseUrl);
  }, [initialMikanBaseUrl]);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);
  const showResult = useCallback(
    (message: string, durationMs = 4000) => {
      clearTimer();
      setResult(message);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setResult(null);
      }, durationMs);
    },
    [clearTimer],
  );
  useEffect(() => clearTimer, [clearTimer]);

  const handleSave = () => {
    const nextAnimeGarden = animeGardenBaseUrl.trim();
    const nextMikan = mikanBaseUrl.trim();
    startTransition(async () => {
      const r = await runAction(
        () =>
          saveAnimeSourcesConfigAction({
            enabled,
            animeGardenBaseUrl: nextAnimeGarden,
            mikanBaseUrl: nextMikan,
          }),
        (msg) => showResult(`❌ ${msg}`),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.success) {
        setAnimeGardenBaseUrl(nextAnimeGarden);
        setMikanBaseUrl(nextMikan);
        showResult(`✅ ${res.message ?? "动漫源配置已保存"}`);
        router.refresh();
      } else {
        showResult(`❌ ${res.message ?? "保存失败"}`);
      }
    });
  };

  return (
    <div className="push-form">
      <p className="panel-note">
        仅在获取动漫（anime）且已连接支持磁力的网盘（115 / 123 / 光鸭）时生效
      </p>

      <label className="service-toggle">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
          disabled={isPending}
          aria-label="启用动漫专用检索源"
        />
        启用动漫专用磁力源（AnimeGarden / Mikan）
      </label>

      <div className="push-field">
        <label className="push-label" htmlFor="anime-garden-base-url">
          AnimeGarden 服务地址（留空使用默认地址）
        </label>
        <input
          id="anime-garden-base-url"
          type="text"
          className="setting-control"
          value={animeGardenBaseUrl}
          onChange={(event) => setAnimeGardenBaseUrl(event.target.value)}
          placeholder="https://api.animes.garden/resources"
          aria-label="AnimeGarden 服务地址"
          disabled={isPending}
        />
      </div>

      <div className="push-field">
        <label className="push-label" htmlFor="mikan-base-url">
          Mikan（蜜柑计划）服务地址（留空使用默认地址）
        </label>
        <input
          id="mikan-base-url"
          type="text"
          className="setting-control"
          value={mikanBaseUrl}
          onChange={(event) => setMikanBaseUrl(event.target.value)}
          placeholder="https://mikanani.me"
          aria-label="Mikan 服务地址"
          disabled={isPending}
        />
      </div>

      <div className="service-actions">
        <button type="button" className="primary-button" onClick={handleSave} disabled={isPending}>
          {isPending ? <LoaderCircle size={14} className="spin" aria-hidden /> : <Check size={14} aria-hidden />}
          保存
        </button>
        {result ? <span className="panel-note">{result}</span> : null}
      </div>
    </div>
  );
}
