"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export interface UseSmartLogScrollOptions {
  /** 最新一条日志的稳定标识（如 `seq` 或指纹），用于满条数滚动裁剪场景下仍准确感知新日志到达 */
  latestKey: string | number;
  /** 当前可见日志总条数 */
  totalCount: number;
  /** 是否允许自动跟随吸底（例如折叠或关闭自动刷新时传 false） */
  enabled?: boolean;
  /** 初始是否默认吸底跟随（默认 true） */
  defaultFollowing?: boolean;
  /** 切换数据源或筛选条件时的重置键 */
  resetKey?: string | number;
}

export interface UseSmartLogScrollResult<T extends HTMLElement = HTMLDivElement> {
  containerRef: React.RefObject<T | null>;
  isFollowing: boolean;
  unreadCount: number;
  setFollowing: (next: boolean) => void;
  handleScroll: () => void;
  jumpToBottom: () => void;
}

const PROGRAMMATIC_GUARD_MS = 260;
const UPWARD_DRAG_PX = 2;
const PAUSE_DISTANCE_PX = 24;
const RESUME_DISTANCE_PX = 12;

/**
 * 全站滚动日志通用智能吸底跟随 Hook：
 * - 默认滚到最底部并持续跟随新日志；
 * - 只有用户真实向上滚动且离开底部超过阈值时，才暂停跟随，避免新日志撑高误触发暂停；
 * - 暂停期间新日志到达只累加未读计数，绝不强行拽动滚动条；
 * - 点击「回到底部」或手动滚回底部后立即恢复跟随并清零未读数。
 */
export function useSmartLogScroll<T extends HTMLElement = HTMLDivElement>({
  latestKey,
  totalCount,
  enabled = true,
  defaultFollowing = true,
  resetKey,
}: UseSmartLogScrollOptions): UseSmartLogScrollResult<T> {
  const containerRef = useRef<T | null>(null);
  const [isFollowing, setIsFollowing] = useState(defaultFollowing);
  const [unreadCount, setUnreadCount] = useState(0);

  const isFollowingRef = useRef(isFollowing);
  isFollowingRef.current = isFollowing;

  const lastScrollTopRef = useRef(0);
  const programmaticUntilRef = useRef(0);
  const prevKeyRef = useRef<string | number>(latestKey);
  const prevCountRef = useRef<number>(totalCount);
  const prevResetKeyRef = useRef<string | number | undefined>(resetKey);
  const rafRef = useRef<number | null>(null);

  const cancelPendingRaf = useCallback(() => {
    if (rafRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const snapToBottom = useCallback(() => {
    const node = containerRef.current;
    if (!node) return;
    programmaticUntilRef.current = Date.now() + PROGRAMMATIC_GUARD_MS;
    node.scrollTop = node.scrollHeight;
    lastScrollTopRef.current = node.scrollTop;
    cancelPendingRaf();
    if (typeof window !== "undefined") {
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        const current = containerRef.current;
        if (!current || !isFollowingRef.current) return;
        programmaticUntilRef.current = Date.now() + PROGRAMMATIC_GUARD_MS;
        current.scrollTop = current.scrollHeight;
        lastScrollTopRef.current = current.scrollTop;
      });
    }
  }, [cancelPendingRaf]);

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const clearGuard = () => {
      programmaticUntilRef.current = 0;
    };
    node.addEventListener("wheel", clearGuard, { passive: true });
    node.addEventListener("touchmove", clearGuard, { passive: true });
    node.addEventListener("pointerdown", clearGuard, { passive: true });
    return () => {
      node.removeEventListener("wheel", clearGuard);
      node.removeEventListener("touchmove", clearGuard);
      node.removeEventListener("pointerdown", clearGuard);
    };
  }, [enabled]);

  useEffect(() => {
    return () => {
      cancelPendingRaf();
    };
  }, [cancelPendingRaf]);

  // 切换数据源或筛选条件时重置跟随状态、未读计数与上次滚动位置
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    prevKeyRef.current = latestKey;
    prevCountRef.current = totalCount;
    lastScrollTopRef.current = 0;
    isFollowingRef.current = defaultFollowing;
    setIsFollowing(defaultFollowing);
    setUnreadCount(0);
    if (enabled && defaultFollowing) {
      snapToBottom();
    }
  }, [resetKey, latestKey, totalCount, enabled, defaultFollowing, snapToBottom]);

  // 新日志到达或可见条数变化时：跟随时吸底，暂停时只累加未读条数
  useEffect(() => {
    const keyChanged = latestKey !== prevKeyRef.current;
    const countChanged = totalCount !== prevCountRef.current;
    const prevCount = prevCountRef.current;
    prevKeyRef.current = latestKey;
    prevCountRef.current = totalCount;

    if (!enabled) return;

    if (isFollowing) {
      setUnreadCount(0);
      if (keyChanged || countChanged || totalCount > 0) {
        snapToBottom();
      }
      return;
    }

    if (keyChanged) {
      const delta = Math.max(1, totalCount - prevCount);
      setUnreadCount((prev) => Math.min(999, prev + delta));
    }
  }, [latestKey, totalCount, enabled, isFollowing, snapToBottom]);

  const handleScroll = useCallback(() => {
    const node = containerRef.current;
    if (!node) return;
    const currentTop = node.scrollTop;
    const distance = node.scrollHeight - currentTop - node.clientHeight;

    if (Date.now() < programmaticUntilRef.current) {
      lastScrollTopRef.current = currentTop;
      return;
    }

    const movedUp = currentTop < lastScrollTopRef.current - UPWARD_DRAG_PX;
    if (movedUp && distance > PAUSE_DISTANCE_PX && isFollowingRef.current) {
      isFollowingRef.current = false;
      setIsFollowing(false);
    } else if (distance <= RESUME_DISTANCE_PX && !isFollowingRef.current) {
      isFollowingRef.current = true;
      setIsFollowing(true);
      setUnreadCount(0);
    }

    lastScrollTopRef.current = currentTop;
  }, []);

  const setFollowing = useCallback(
    (next: boolean) => {
      isFollowingRef.current = next;
      setIsFollowing(next);
      if (next) {
        setUnreadCount(0);
        snapToBottom();
      } else {
        cancelPendingRaf();
      }
    },
    [cancelPendingRaf, snapToBottom],
  );

  const jumpToBottom = useCallback(() => {
    isFollowingRef.current = true;
    setIsFollowing(true);
    setUnreadCount(0);
    snapToBottom();
  }, [snapToBottom]);

  return {
    containerRef,
    isFollowing,
    unreadCount,
    setFollowing,
    handleScroll,
    jumpToBottom,
  };
}
