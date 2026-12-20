import type { NextRequest } from "next/server";
import type { LibraryLiveActivity } from "@media-track/workflow/library";
import { isDemoMode } from "../../../../../lib/demo-mode";
import { libraryAccount, LibraryApiError } from "../../../../../lib/library-api";
import {
  getStrmStreamSnapshot,
  strmApiErrorResponse,
  subscribeStrmStreamEvents,
} from "../../../../../lib/strm-runtime";

const ACTIVITY_THROTTLE_MS = 200;
const SNAPSHOT_REFRESH_MS = 4_000;
const HEARTBEAT_MS = 15_000;
const MAX_STREAM_LIFETIME_MS = 5 * 60_000;

function parseSinceSeq(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  if (!/^\d+$/u.test(raw.trim())) {
    throw new LibraryApiError(400, "日志游标 sinceSeq 无效。");
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new LibraryApiError(400, "日志游标 sinceSeq 无效。");
  }
  return value;
}

function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function GET(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, false);
    const sinceSeq = parseSinceSeq(request.nextUrl.searchParams.get("sinceSeq"));

    if (isDemoMode()) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              sseFrame("snapshot", {
                active: false,
                mode: null,
                runningJob: null,
                activity: null,
                logs: [],
                lastSeq: sinceSeq ?? 0,
              }),
            ),
          );
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store, no-transform",
          "X-Accel-Buffering": "no",
        },
      });
    }

    const initialSnapshot = getStrmStreamSnapshot(accountId, {
      ...(sinceSeq !== undefined ? { sinceSeq } : {}),
    });

    const encoder = new TextEncoder();
    let closed = false;
    let unsubscribe: (() => void) | null = null;
    let pendingActivity: LibraryLiveActivity | null = null;
    let activityTimer: ReturnType<typeof setTimeout> | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
    let lifetimeTimer: ReturnType<typeof setTimeout> | null = null;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (activityTimer !== null) {
        clearTimeout(activityTimer);
        activityTimer = null;
      }
      if (refreshTimer !== null) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      if (heartbeatTimer !== null) {
        clearTimeout(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (lifetimeTimer !== null) {
        clearTimeout(lifetimeTimer);
        lifetimeTimer = null;
      }
      request.signal.removeEventListener("abort", cleanup);
      const stop = unsubscribe;
      unsubscribe = null;
      if (stop) stop();
      const ctrl = streamController;
      streamController = null;
      if (ctrl) {
        try {
          ctrl.close();
        } catch {
          // 流已关闭
        }
      }
    };

    const enqueue = (chunk: string) => {
      if (closed || !streamController) return;
      try {
        streamController.enqueue(encoder.encode(chunk));
      } catch {
        cleanup();
      }
    };

    const scheduleActivityFlush = () => {
      if (closed || activityTimer !== null) return;
      activityTimer = setTimeout(() => {
        activityTimer = null;
        if (closed || !pendingActivity) return;
        const payload = pendingActivity;
        pendingActivity = null;
        enqueue(sseFrame("activity", payload));
      }, ACTIVITY_THROTTLE_MS);
    };

    const scheduleSnapshotRefresh = () => {
      if (closed) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (closed) return;
        const snap = getStrmStreamSnapshot(accountId, { logLimit: 0 });
        enqueue(sseFrame("snapshot", snap));
        scheduleSnapshotRefresh();
      }, SNAPSHOT_REFRESH_MS);
    };

    const scheduleHeartbeat = () => {
      if (closed) return;
      heartbeatTimer = setTimeout(() => {
        heartbeatTimer = null;
        if (closed) return;
        enqueue(`: heartbeat ${Date.now()}\n\n`);
        scheduleHeartbeat();
      }, HEARTBEAT_MS);
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        if (request.signal.aborted) {
          cleanup();
          return;
        }
        request.signal.addEventListener("abort", cleanup, { once: true });
        try {
          unsubscribe = subscribeStrmStreamEvents(accountId, (event) => {
            if (closed) return;
            if (event.type === "log") {
              enqueue(
                sseFrame("log", {
                  seq: event.entry.seq,
                  timestamp: event.entry.timestamp,
                  stage: event.entry.stage,
                  level: event.entry.level,
                  ...(event.entry.fileName !== undefined ? { fileName: event.entry.fileName } : {}),
                  message: event.entry.message,
                  ...(event.entry.progress !== undefined ? { progress: event.entry.progress } : {}),
                }),
              );
            } else {
              pendingActivity = event.activity;
              scheduleActivityFlush();
            }
          });
          enqueue(sseFrame("snapshot", initialSnapshot));
          scheduleSnapshotRefresh();
          scheduleHeartbeat();
          lifetimeTimer = setTimeout(cleanup, MAX_STREAM_LIFETIME_MS);
        } catch {
          cleanup();
        }
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
