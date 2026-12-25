import { connection, NextResponse, type NextRequest } from "next/server";
import { exchangeHdhiveOAuthCode } from "@media-track/workflow/community";
import {
  HDHIVE_OAUTH_STATE_COOKIE_NAME,
  HDHIVE_OAUTH_STATE_COOKIE_PATH,
  isRehearsalMode,
  resolveHdhiveConfig,
  saveHdhiveTokensForAccount,
  timingSafeStringEqual,
  verifyHdhiveOAuthStateCookie,
} from "../../../../../../lib/community-runtime";
import { isDemoMode } from "../../../../../../lib/demo-mode";
import {
  getAccountScopedSettings,
  getSessionSecret,
  isCookieSecure,
  requireAuthenticatedAccountId,
} from "../../../../../../lib/workflow-runtime";

/**
 * HDHive OAuth 回调处理：
 * - 必须已登录（由 proxy.ts 与 requireAuthenticatedAccountId 双重守卫）；
 * - Fail-Closed 校验 HttpOnly state Cookie 签名、未过期、query state 一致及 accountId 匹配；
 * - 未完成 state 验签与账号校验前仅使用站内相对路径跳转，绝不信任未验签请求头中的 Host；
 * - 验签通过后仅从已签名 statePayload.redirectUri 提取受信任 origin（失败时回退站内相对路径）；
 * - 一次性消费并清除 state Cookie，仅通过授权码 code 在服务端 POST 换密落库，
 *   绝不信任任何未验签 query 参数直接写入 Token。
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  await connection();

  const buildRelativeSettingsPath = (status: "ok" | "error", reason?: string): string => {
    const params = new URLSearchParams({
      tab: "services",
      hdhive_oauth: status,
    });
    if (status === "error" && reason) {
      params.set("reason", reason);
    }
    return `/settings?${params.toString()}`;
  };

  const buildRedirect = (
    status: "ok" | "error",
    reason?: string,
    trustedOrigin?: string | null,
  ): NextResponse => {
    const relativePath = buildRelativeSettingsPath(status, reason);
    const location = trustedOrigin
      ? new URL(relativePath, trustedOrigin).toString()
      : relativePath;
    const response = new NextResponse(null, {
      status: 302,
      headers: {
        Location: location,
      },
    });
    response.cookies.set(HDHIVE_OAUTH_STATE_COOKIE_NAME, "", {
      httpOnly: true,
      sameSite: "lax",
      secure: isCookieSecure(request),
      path: HDHIVE_OAUTH_STATE_COOKIE_PATH,
      maxAge: 0,
    });
    return response;
  };

  if (isDemoMode()) {
    return buildRedirect("error", "demo_mode");
  }
  if (isRehearsalMode()) {
    return buildRedirect("error", "rehearsal_blocked");
  }

  let currentAccountId: string;
  try {
    currentAccountId = await requireAuthenticatedAccountId();
  } catch {
    return buildRedirect("error", "unauthenticated");
  }

  const rawCookie = request.cookies.get(HDHIVE_OAUTH_STATE_COOKIE_NAME)?.value;
  if (!rawCookie) {
    return buildRedirect("error", "missing_state_cookie");
  }

  const secret = await getSessionSecret();
  const statePayload = verifyHdhiveOAuthStateCookie(rawCookie, secret);
  if (!statePayload) {
    return buildRedirect("error", "invalid_state_cookie");
  }

  if (statePayload.expiresAt <= Date.now()) {
    return buildRedirect("error", "state_expired");
  }

  const queryState = request.nextUrl.searchParams.get("state")?.trim() ?? "";
  if (!queryState || !timingSafeStringEqual(queryState, statePayload.state)) {
    return buildRedirect("error", "state_mismatch");
  }

  if (statePayload.accountId !== currentAccountId) {
    return buildRedirect("error", "account_mismatch");
  }

  let trustedOrigin: string | null = null;
  try {
    const parsedRedirect = new URL(statePayload.redirectUri);
    if (parsedRedirect.protocol === "http:" || parsedRedirect.protocol === "https:") {
      trustedOrigin = parsedRedirect.origin;
    }
  } catch {
    trustedOrigin = null;
  }

  const oauthError = request.nextUrl.searchParams.get("error")?.trim() ?? "";
  if (oauthError) {
    return buildRedirect("error", "provider_denied", trustedOrigin);
  }

  const code = request.nextUrl.searchParams.get("code")?.trim() ?? "";
  if (!code) {
    return buildRedirect("error", "missing_code", trustedOrigin);
  }

  try {
    const cfg = await resolveHdhiveConfig(getAccountScopedSettings(currentAccountId));
    const tokens = await exchangeHdhiveOAuthCode({
      authMode: statePayload.authMode,
      code,
      redirectUri: statePayload.redirectUri,
      baseUrl: cfg.baseUrl,
      clientId: cfg.clientId,
      clientSecret: cfg.clientSecret,
      apiKey: cfg.apiKey,
      oauthBrokerUrl: cfg.oauthBrokerUrl,
      oauthBrokerSecret: cfg.oauthBrokerSecret,
    });
    await saveHdhiveTokensForAccount(currentAccountId, tokens);
    return buildRedirect("ok", undefined, trustedOrigin);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[hdhive-oauth] callback exchange failed: ${message}`);
    return buildRedirect("error", "token_exchange_failed", trustedOrigin);
  }
}
