import { type NextRequest } from "next/server";
import QRCode from "qrcode";

/** Byte cap for the content we encode. QR payload limits are BYTES, not
 *  characters — a char-count cap lets multi-byte input through only to throw
 *  inside the encoder (the 夸克/UC image route learned this the hard way).
 *  2048 bytes is far above the real 光鸭 verification_url (~130 chars). */
const MAX_URL_CONTENT_LENGTH_BYTES = 2048;

/** 光鸭官方授权链接曾使用 account.guangyapan.com，近期已切换至 www.guangyapan.com。
 *  校验 HTTPS 根域名或子域名并拒绝凭据欺骗，防止沦为任意钓鱼二维码渲染器。 */
const ALLOWED_DOMAIN = "guangyapan.com";

function isAllowedGuangYaQrUrl(content: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(content);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const hostname = parsed.hostname.toLowerCase();
  return hostname === ALLOWED_DOMAIN || hostname.endsWith(`.${ALLOWED_DOMAIN}`);
}

/** GET ?content= — render the verification_url as a PNG, server-side, so the
 *  login URL never passes through a third-party QR service. */
export async function GET(request: NextRequest): Promise<Response> {
  const content = request.nextUrl.searchParams.get("content") ?? "";
  const tooLong = Buffer.byteLength(content, "utf8") > MAX_URL_CONTENT_LENGTH_BYTES;
  if (!isAllowedGuangYaQrUrl(content) || tooLong) {
    return new Response("missing/invalid content", { status: 400 });
  }
  let png: Buffer;
  try {
    png = await QRCode.toBuffer(content, { width: 220, margin: 1 });
  } catch {
    // The caps above should make this unreachable; if the encoder still refuses
    // the input it is a bad request, not an infrastructure failure.
    return new Response("failed to render qr code", { status: 400 });
  }
  return new Response(new Uint8Array(png), {
    headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
  });
}
