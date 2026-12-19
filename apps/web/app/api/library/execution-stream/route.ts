import type { NextRequest } from "next/server";
import { subscribeLibraryTaskEvents, type LibraryLiveActivity } from "@media-track/workflow/library";
import { isDemoMode } from "../../../../lib/demo-mode";
import { apiErrorResponse, libraryAccount, LibraryApiError, requireString } from "../../../../lib/library-api";
import { createIdleExecutionSnapshot, getLibraryExecutionSnapshot } from "../../../../lib/library-execution-status";
import { getLibraryReadServices } from "../../../../lib/library-runtime";

const ACTIVITY_THROTTLE_MS = 200;
const ACTIVE_REFRESH_MS = 2_500;
const IDLE_REFRESH_MS = 10_000;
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
    const accountId = await libraryAccount(request);
    const params = request.nextUrl.searchParams;
    const storageId = requireString(params.get("storageId"), "网盘");
    const mode = (params.get("mode") ?? "stream").trim();
    if (mode !== "stream" && mode !== "snapshot") {
      throw new LibraryApiError(400, "mode 参数仅支持 stream 或 snapshot。");
    }
    const sinceSeq = parseSinceSeq(params.get("sinceSeq"));

    if (isDemoMode()) {
      const demoSnapshot = createIdleExecutionSnapshot(storageId);
      if (mode === "snapshot") {
        return Response.json(demoSnapshot);
      }
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sseFrame("snapshot", demoSnapshot)));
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

    const scope = { accountId, connectedStorageId: storageId };
    const { pool } = await getLibraryReadServices(scope);

    if (mode === "snapshot") {
      const snapshot = await getLibraryExecutionSnapshot(pool, scope, {
        ...(sinceSeq !== undefined ? { sinceSeq } : {}),
        includeColdLogs: sinceSeq === undefined,
      });
      return Response.json(snapshot);
    }

    const initialSnapshot = await getLibraryExecutionSnapshot(pool, scope, {
      ...(sinceSeq !== undefined ? { sinceSeq } : {}),
      includeColdLogs: sinceSeq === undefined,
    });

    const encoder = new TextEncoder();
    let closed = false;
    let unsubscribe: (() => void) | null = null;
    let activeNow = initialSnapshot.hasActiveWork;
    let pendingActivity: LibraryLiveActivity | null = null;
    let activityTimer: ReturnType<typeof setTimeout> | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
    let lifetimeTimer: ReturnType<typeof setTimeout> | null = null;
    let refreshInFlight = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (activityTimer !== null) { clearTimeout(activityTimer); activityTimer = null; }
      if (refreshTimer !== null) { clearTimeout(refreshTimer); refreshTimer = null; }
      if (heartbeatTimer !== null) { clearTimeout(heartbeatTimer); heartbeatTimer = null; }
      if (lifetimeTimer !== null) { clearTimeout(lifetimeTimer); lifetimeTimer = null; }
      request.signal.removeEventListener("abort", cleanup);
      const stop = unsubscribe;
      unsubscribe = null;
      if (stop) stop();
      const ctrl = streamController;
      streamController = null;
      if (ctrl) {
        try { ctrl.close(); } catch { /* already closed */ }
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

    const scheduleNextRefresh = () => {
      if (closed) return;
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (closed || refreshInFlight) return;
        refreshInFlight = true;
        void getLibraryExecutionSnapshot(pool, scope, { includeColdLogs: false, logLimit: 0 })
          .then((snapshot) => {
            if (closed) return;
            activeNow = snapshot.hasActiveWork;
            enqueue(sseFrame("snapshot", { ...snapshot, logs: [] }));
          })
          .catch(() => {
            cleanup();
          })
          .finally(() => {
            refreshInFlight = false;
            if (!closed) scheduleNextRefresh();
          });
      }, activeNow ? ACTIVE_REFRESH_MS : IDLE_REFRESH_MS);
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
          unsubscribe = subscribeLibraryTaskEvents(scope, (event) => {
            if (closed) return;
            if (event.type === "log") {
              enqueue(sseFrame("log", event.entry));
            } else {
              pendingActivity = event.activity;
              scheduleActivityFlush();
            }
          });
          enqueue(sseFrame("snapshot", initialSnapshot));
          scheduleNextRefresh();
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
    return apiErrorResponse(error);
  }
}
