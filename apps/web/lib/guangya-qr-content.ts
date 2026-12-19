/** 构造光鸭扫码登录二维码内容：
 *  1. 优先原样返回服务端下发的 `verificationUriComplete`，避免二次改写查询参数编码；
 *  2. 若缺失则手动保留原有参数的原始百分号编码（绝不使用 URLSearchParams 重编码，
 *     否则 `scope=user%20profile%20sso%20offline` 会被改成 `+`，导致光鸭 App 点「确认登录」报「无权限访问」）。
 */
export function buildGuangYaQrContent(input: {
  verificationUrl: string;
  userCode: string;
  verificationUriComplete?: string;
}): string {
  const complete = input.verificationUriComplete?.trim();
  if (complete) return complete;
  const { verificationUrl, userCode } = input;
  if (!userCode) return verificationUrl;

  const hashIdx = verificationUrl.indexOf("#");
  const hash = hashIdx === -1 ? "" : verificationUrl.slice(hashIdx);
  const withoutHash = hashIdx === -1 ? verificationUrl : verificationUrl.slice(0, hashIdx);
  const queryIdx = withoutHash.indexOf("?");
  const base = queryIdx === -1 ? withoutHash : withoutHash.slice(0, queryIdx);
  const rawQuery = queryIdx === -1 ? "" : withoutHash.slice(queryIdx + 1);

  const keptPairs = rawQuery
    ? rawQuery.split("&").filter((pair) => {
        if (!pair) return false;
        const eqIdx = pair.indexOf("=");
        const rawKey = eqIdx === -1 ? pair : pair.slice(0, eqIdx);
        try {
          return decodeURIComponent(rawKey) !== "user_code";
        } catch {
          return rawKey !== "user_code";
        }
      })
    : [];
  keptPairs.push(`user_code=${encodeURIComponent(userCode)}`);
  return `${base}?${keptPairs.join("&")}${hash}`;
}
