import { randomBytes } from "node:crypto";
import { connection, NextResponse, type NextRequest } from "next/server";
import {
  buildHdhiveOAuthAuthorizeUrl,
  validateHdhiveBaseUrl,
  validateHdhiveOAuthBrokerUrl,
} from "@media-track/workflow/community";
import {
  HDHIVE_OAUTH_STATE_COOKIE_NAME,
  HDHIVE_OAUTH_STATE_COOKIE_PATH,
  HDHIVE_OAUTH_STATE_TTL_MS,
  isRehearsalMode,
  resolveHdhiveConfig,
  signHdhiveOAuthStateCookie,
} from "../../../../../../lib/community-runtime";
import { isDemoMode } from "../../../../../../lib/demo-mode";
import { resolveRequestOriginOrNull } from "../../../../../../lib/request-origin";
import {
  UnauthenticatedAccountError,
  getAccountScopedSettings,
  getSessionSecret,
  isCookieSecure,
  requireAuthenticatedAccountId,
} from "../../../../../../lib/workflow-runtime";

/**
 * 发起 HDHive（影巢）OAuth 授权：
 * - 严格依赖 proxy.ts 会话门禁 + 路由内 requireAuthenticatedAccountId()；
 * - 使用 resolveRequestOriginOrNull(request.headers) 构造外部可达的 redirect_uri；
 * - 生成高熵随机 state 并签名写入 HttpOnly SameSite=Lax Cookie；
 * - 演练模式（MEDIA_TRACK_REHEARSAL=1）直接拒绝并返回 403。
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  await connection();

  if (isDemoMode()) {
    return NextResponse.json({ error: "演示模式禁用 OAuth 授权" }, { status: 403 });
  }
  if (isRehearsalMode()) {
    return NextResponse.json(
      { error: "演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用 HDHive OAuth 外网授权" },
      { status: 403 },
    );
  }

  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId();
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) {
      return NextResponse.json({ error: error.message }, { status: 401 });
    }
    throw error;
  }

  const origin = resolveRequestOriginOrNull(request.headers);
  if (!origin) {
    return NextResponse.json(
      { error: "无法解析合法的外部访问地址，请检查 Host 或反向代理请求头配置。" },
      { status: 400 },
    );
  }

  const redirectUri = `${origin}/api/community/hdhive/oauth/callback`;
  const cfg = await resolveHdhiveConfig(getAccountScopedSettings(accountId));

  if (cfg.authMode === "manual_token") {
    return NextResponse.json(
      { error: "当前接入模式为手动导入 Token，无需发起 OAuth 授权。" },
      { status: 400 },
    );
  }

  let baseUrl: string;
  let oauthBrokerUrl = "";
  try {
    baseUrl = validateHdhiveBaseUrl(cfg.baseUrl);
    if (cfg.authMode === "oauth_broker") {
      oauthBrokerUrl = validateHdhiveOAuthBrokerUrl(cfg.oauthBrokerUrl);
    }
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "HDHive 地址配置无效" },
      { status: 400 },
    );
  }

  if (cfg.authMode === "own_openapi") {
    if (!cfg.clientId.trim()) {
      return NextResponse.json(
        { error: "请先保存 HDHive Client ID 后再发起 OAuth 授权。" },
        { status: 400 },
      );
    }
    if (!cfg.apiKey.trim()) {
      return NextResponse.json(
        { error: "请先保存 HDHive API Key（X-API-Key）后再发起 OAuth 授权。" },
        { status: 400 },
      );
    }
  }

  const state = randomBytes(24).toString("hex");
  let authorizeUrl: string;
  try {
    authorizeUrl = buildHdhiveOAuthAuthorizeUrl({
      authMode: cfg.authMode,
      baseUrl,
      clientId: cfg.clientId,
      oauthBrokerUrl,
      redirectUri,
      state,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "构造 HDHive OAuth 授权地址失败" },
      { status: 400 },
    );
  }

  const secret = await getSessionSecret();
  const signedStateCookie = signHdhiveOAuthStateCookie(
    {
      state,
      accountId,
      authMode: cfg.authMode,
      redirectUri,
      expiresAt: Date.now() + HDHIVE_OAUTH_STATE_TTL_MS,
    },
    secret,
  );

  const response = NextResponse.redirect(authorizeUrl, 302);
  response.cookies.set(HDHIVE_OAUTH_STATE_COOKIE_NAME, signedStateCookie, {
    httpOnly: true,
    sameSite: "lax",
    secure: isCookieSecure(request),
    path: HDHIVE_OAUTH_STATE_COOKIE_PATH,
    maxAge: Math.floor(HDHIVE_OAUTH_STATE_TTL_MS / 1000),
  });
  return response;
}
