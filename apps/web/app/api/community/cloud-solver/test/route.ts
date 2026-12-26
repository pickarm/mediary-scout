import { connection, NextResponse, type NextRequest } from "next/server";
import { DemoReadOnlyError, assertNotDemo } from "../../../../../lib/demo-mode";
import { buildCloudChallengeGateway } from "../../../../../lib/cloud-solver-runtime";
import {
  UnauthenticatedAccountError,
  getAccountScopedSettings,
  requireAuthenticatedAccountId,
} from "../../../../../lib/workflow-runtime";

/**
 * 一键测试当前账号已保存的云端过盾 / 人机验证服务连通性。
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  await connection();
  try {
    assertNotDemo();
    const accountId = await requireAuthenticatedAccountId();
    if (process.env.MEDIA_TRACK_REHEARSAL === "1") {
      return NextResponse.json(
        { ok: false, message: "演练模式（MEDIA_TRACK_REHEARSAL=1）已禁用云端过盾连通测试。" },
        { status: 403 },
      );
    }
    const body = (await request.json().catch(() => null)) as { target?: unknown } | null;
    const target = body?.target === "page" ? "page" : "turnstile";
    const gateway = await buildCloudChallengeGateway(getAccountScopedSettings(accountId));
    const result =
      target === "page"
        ? await gateway.testPageSolverConnectivity()
        : await gateway.testTurnstileConnectivity();
    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    if (error instanceof DemoReadOnlyError) {
      return NextResponse.json({ ok: false, message: error.message }, { status: 403 });
    }
    if (error instanceof UnauthenticatedAccountError) {
      return NextResponse.json({ ok: false, message: error.message }, { status: 401 });
    }
    return NextResponse.json(
      { ok: false, message: "云端服务连通测试失败，请检查地址与密钥配置。" },
      { status: 500 },
    );
  }
}
