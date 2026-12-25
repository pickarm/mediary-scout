"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Check, LoaderCircle, RotateCcw, TriangleAlert } from "lucide-react";
import {
  DEFAULT_COMMUNITY_UNLOCK_BUDGET,
  type CommunityUnlockBudgetConfig,
} from "@media-track/workflow/community-config";
import { saveCommunityUnlockBudgetAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";

export interface CommunityUnlockBudgetFormProps {
  initialConfig: CommunityUnlockBudgetConfig;
}

function parseNonNegativeIntInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}

/**
 * 社区资源按需积分解锁与预算限额表单：
 * 默认关闭自动扣分，开启后严格受单次解锁积分上限与单作品累计积分上限约束。
 */
export function CommunityUnlockBudgetForm({ initialConfig }: CommunityUnlockBudgetFormProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [autoUnlockEnabled, setAutoUnlockEnabled] = useState(initialConfig.autoUnlockEnabled);
  const [maxCostPerItem, setMaxCostPerItem] = useState(String(initialConfig.maxCostPerItem));
  const [maxCostPerTitle, setMaxCostPerTitle] = useState(String(initialConfig.maxCostPerTitle));
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    setAutoUnlockEnabled(initialConfig.autoUnlockEnabled);
    setMaxCostPerItem(String(initialConfig.maxCostPerItem));
    setMaxCostPerTitle(String(initialConfig.maxCostPerTitle));
  }, [initialConfig]);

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

  const handleRestoreDefaults = () => {
    setAutoUnlockEnabled(DEFAULT_COMMUNITY_UNLOCK_BUDGET.autoUnlockEnabled);
    setMaxCostPerItem(String(DEFAULT_COMMUNITY_UNLOCK_BUDGET.maxCostPerItem));
    setMaxCostPerTitle(String(DEFAULT_COMMUNITY_UNLOCK_BUDGET.maxCostPerTitle));
    setResult(null);
  };

  const handleSave = () => {
    const parsedItem = parseNonNegativeIntInput(maxCostPerItem);
    if (parsedItem === null) {
      showResult("❌ 单次解锁积分上限必须为大于或等于 0 的整数");
      return;
    }
    const parsedTitle = parseNonNegativeIntInput(maxCostPerTitle);
    if (parsedTitle === null) {
      showResult("❌ 单作品累计积分上限必须为大于或等于 0 的整数");
      return;
    }

    const nextConfig: CommunityUnlockBudgetConfig = {
      autoUnlockEnabled,
      maxCostPerItem: parsedItem,
      maxCostPerTitle: parsedTitle,
    };

    startTransition(async () => {
      const r = await runAction(
        () => saveCommunityUnlockBudgetAction(nextConfig),
        (msg) => showResult(`❌ ${msg}`),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.success) {
        setMaxCostPerItem(String(parsedItem));
        setMaxCostPerTitle(String(parsedTitle));
        showResult(`✅ ${res.message ?? "社区积分预算已保存"}`);
        router.refresh();
      } else {
        showResult(`❌ ${res.message ?? "保存失败"}`);
      }
    });
  };

  return (
    <div className="push-form">
      <label className="service-toggle">
        <input
          type="checkbox"
          checked={autoUnlockEnabled}
          onChange={(event) => setAutoUnlockEnabled(event.target.checked)}
          disabled={isPending}
          aria-label="启用自动积分解锁"
        />
        启用自动积分解锁（默认关闭）
      </label>

      <div className="selection-pref-caution" role="note">
        <TriangleAlert size={14} aria-hidden className="selection-pref-caution-icon" />
        <span>
          安全说明：关闭时仍可免费延迟取链，但绝不自动扣除社区积分。开启后仅在同时满足单次与单作品预算上限时才会自动付费解锁。
        </span>
      </div>

      <div className="push-field">
        <label className="push-label" htmlFor="community-max-cost-per-item">
          单次解锁积分上限（整数 ≥ 0，默认 {DEFAULT_COMMUNITY_UNLOCK_BUDGET.maxCostPerItem}；设为 0 时仅免费取链）
        </label>
        <input
          id="community-max-cost-per-item"
          type="number"
          min={0}
          step={1}
          className="setting-control"
          value={maxCostPerItem}
          onChange={(event) => setMaxCostPerItem(event.target.value)}
          aria-label="单次解锁积分上限"
          disabled={isPending}
        />
      </div>

      <div className="push-field">
        <label className="push-label" htmlFor="community-max-cost-per-title">
          单作品累计积分上限（整数 ≥ 0，默认 {DEFAULT_COMMUNITY_UNLOCK_BUDGET.maxCostPerTitle}）
        </label>
        <input
          id="community-max-cost-per-title"
          type="number"
          min={0}
          step={1}
          className="setting-control"
          value={maxCostPerTitle}
          onChange={(event) => setMaxCostPerTitle(event.target.value)}
          aria-label="单作品累计积分上限"
          disabled={isPending}
        />
      </div>

      <div className="service-actions">
        <button type="button" className="primary-button" onClick={handleSave} disabled={isPending}>
          {isPending ? <LoaderCircle size={14} className="spin" aria-hidden /> : <Check size={14} aria-hidden />}
          保存
        </button>
        <button
          type="button"
          className="secondary-button"
          onClick={handleRestoreDefaults}
          disabled={isPending}
        >
          <RotateCcw size={14} aria-hidden />
          恢复默认预算
        </button>
        {result ? <span className="panel-note">{result}</span> : null}
      </div>
    </div>
  );
}
