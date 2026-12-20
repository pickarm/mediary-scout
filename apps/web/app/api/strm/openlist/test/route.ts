import type { NextRequest } from "next/server";
import { libraryAccount, LibraryApiError } from "../../../../../lib/library-api";
import {
  strmApiErrorResponse,
  testOpenListConnection,
  type StrmOpenListTestOverride,
} from "../../../../../lib/strm-runtime";

const MAX_TEST_BODY_BYTES = 32_000;

async function readOptionalBoundedJson(request: NextRequest): Promise<StrmOpenListTestOverride> {
  const rawLength = request.headers.get("content-length");
  if (
    rawLength !== null &&
    (!/^\d+$/u.test(rawLength) ||
      !Number.isSafeInteger(Number(rawLength)) ||
      Number(rawLength) > MAX_TEST_BODY_BYTES)
  ) {
    void request.body?.cancel().catch(() => undefined);
    throw new LibraryApiError(400, "请求内容过大。");
  }
  if (!request.body || rawLength === "0") {
    return {};
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_TEST_BODY_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw new LibraryApiError(400, "请求内容过大。");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0) return {};
  const text = new TextDecoder("utf-8", { fatal: true }).decode(
    Buffer.concat(chunks.map((c) => Buffer.from(c)), totalBytes),
  );
  if (!text.trim()) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LibraryApiError(400, "请求 JSON 格式无效。");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LibraryApiError(400, "请求体必须为 JSON 对象。");
  }
  return parsed as StrmOpenListTestOverride;
}

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const accountId = await libraryAccount(request, true);
    const override = await readOptionalBoundedJson(request);
    const result = await testOpenListConnection(accountId, override);
    return Response.json(result);
  } catch (error) {
    return strmApiErrorResponse(error);
  }
}
