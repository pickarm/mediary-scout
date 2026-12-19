import { requestJson } from "./library-scan-client";

export type LibraryTaskStage = "scan" | "identify" | "organize" | "system";
export type LibraryTaskLogLevel = "info" | "success" | "warn" | "error";
export type LibraryPhaseStatus =
  | "idle"
  | "running"
  | "completed"
  | "partial"
  | "failed"
  | "paused"
  | "cancelled";

export interface LibraryTaskLogEntry {
  seq: number;
  timestamp: string;
  accountId: string;
  connectedStorageId: string;
  stage: LibraryTaskStage;
  level: LibraryTaskLogLevel;
  taskId?: string;
  fileName?: string;
  detail?: string;
  message: string;
  progress?: { done: number; total: number };
}

export interface LibraryLiveActivity {
  stage: LibraryTaskStage | "idle";
  activeFile: string | null;
  actionText: string | null;
  done: number | null;
  total: number | null;
  updatedAt: string;
}

export interface LibraryExecutionPhaseProgress {
  status: LibraryPhaseStatus;
  done: number;
  total: number;
  percent: number;
  summary: string;
}

export interface LibraryExecutionSnapshot {
  storageId: string;
  observedAt: string;
  hasActiveWork: boolean;
  stage: "scanning" | "identifying" | "organizing" | "idle";
  overallPercent: number;
  headline: string;
  activeFile: string | null;
  actionText: string | null;
  phases: {
    scan: LibraryExecutionPhaseProgress;
    identify: LibraryExecutionPhaseProgress;
    organize: LibraryExecutionPhaseProgress;
  };
  logs: LibraryTaskLogEntry[];
  lastSeq: number;
}

export function buildExecutionStreamUrl(storageId: string, sinceSeq?: number): string {
  const params = new URLSearchParams({ storageId });
  if (sinceSeq !== undefined && sinceSeq > 0) {
    params.set("sinceSeq", String(sinceSeq));
  }
  return `/api/library/execution-stream?${params.toString()}`;
}

export async function loadLibraryExecutionSnapshot(
  storageId: string,
  sinceSeq?: number,
  signal?: AbortSignal,
): Promise<LibraryExecutionSnapshot> {
  const params = new URLSearchParams({ storageId, mode: "snapshot" });
  if (sinceSeq !== undefined && sinceSeq > 0) {
    params.set("sinceSeq", String(sinceSeq));
  }
  return requestJson<LibraryExecutionSnapshot>(
    `/api/library/execution-stream?${params.toString()}`,
    signal ? { signal } : {},
  );
}
