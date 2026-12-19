import type {
  DoubanAuthMode,
  DoubanConnectionTestResult,
  DoubanQrLoginStatus,
  DoubanSyncRunReport,
  DoubanWishConfigPatch,
  DoubanWishConfigView,
  DoubanWishSyncItemRecord,
  DoubanWishSyncStatus,
} from "@media-track/workflow/douban";

export type {
  DoubanAuthMode,
  DoubanConnectionTestResult,
  DoubanQrLoginStatus,
  DoubanSyncRunReport,
  DoubanWishConfigPatch,
  DoubanWishConfigView,
  DoubanWishSyncItemRecord,
  DoubanWishSyncStatus,
};

export interface DoubanWishConfigRuntimeView extends DoubanWishConfigView {
  cookieMasked: string | null;
  authExpired: boolean;
}

export interface DoubanQrLoginBeginResult {
  token: string;
  qrUrl: string;
  qrcodeUrl: string;
  qrImageUrl?: string;
  expiresAt: string;
}

export interface DoubanQrLoginPollViewResult {
  status: DoubanQrLoginStatus;
  message: string;
  config?: DoubanWishConfigRuntimeView;
}

export interface DoubanBindUnmatchedResult {
  status: "queued" | "reserved" | "already_in_library";
  item: DoubanWishSyncItemRecord;
  workflowRunId: string | null;
  message: string;
}
