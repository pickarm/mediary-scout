import { StringDecoder } from "node:string_decoder";
import { createInflateRaw } from "node:zlib";

export const DEFAULT_ZIP_MAX_ENTRY_BYTES = 512 * 1024 * 1024;
export const DEFAULT_ZIP_MAX_LINE_BYTES = 1024 * 1024;
const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const DATA_DESCRIPTOR_SIG = 0x08074b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;

export class ZipStreamError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ZipStreamError";
    this.code = code;
  }
}

export interface ZipEntryInfo {
  fileName: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  isDirectory: boolean;
}

export interface ZipTextLine {
  entryName: string;
  line: string;
  lineNumber: number;
}

export interface StreamZipLinesOptions {
  maxEntryBytes?: number;
  maxLineBytes?: number;
  signal?: AbortSignal;
  shouldReadEntry?: (entry: ZipEntryInfo) => boolean;
}

export type ZipStreamSource =
  | AsyncIterable<Uint8Array>
  | ReadableStream<Uint8Array>
  | Uint8Array;

class ByteChunkReader {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private buffer: Buffer = Buffer.alloc(0);
  private offset = 0;
  private eof = false;

  constructor(source: ZipStreamSource) {
    this.iterator = toAsyncIterable(source)[Symbol.asyncIterator]();
  }

  get available(): number {
    return this.buffer.length - this.offset;
  }

  async ensure(bytes: number, signal?: AbortSignal): Promise<boolean> {
    while (this.available < bytes) {
      if (signal?.aborted) {
        throw new ZipStreamError("XIAOYA_ZIP_ABORTED", "ZIP 流式解析已取消");
      }
      if (this.eof) {
        return false;
      }
      const next = await this.iterator.next();
      if (next.done) {
        this.eof = true;
        return this.available >= bytes;
      }
      const chunk = Buffer.from(
        next.value.buffer,
        next.value.byteOffset,
        next.value.byteLength,
      );
      if (chunk.length === 0) {
        continue;
      }
      if (this.offset === 0 && this.buffer.length === 0) {
        this.buffer = chunk;
      } else {
        const remaining = this.buffer.subarray(this.offset);
        this.buffer = Buffer.concat([remaining, chunk]);
        this.offset = 0;
      }
    }
    return true;
  }

  async readExact(bytes: number, signal?: AbortSignal): Promise<Buffer> {
    const ok = await this.ensure(bytes, signal);
    if (!ok) {
      throw new ZipStreamError(
        "XIAOYA_ZIP_TRUNCATED",
        `ZIP 流意外结束：需要 ${bytes} 字节，实际仅余 ${this.available} 字节`,
      );
    }
    const out = this.buffer.subarray(this.offset, this.offset + bytes);
    this.offset += bytes;
    this.compactIfNeeded();
    return out;
  }

  async peekUint32LE(signal?: AbortSignal): Promise<number | null> {
    const ok = await this.ensure(4, signal);
    if (!ok) {
      return null;
    }
    return this.buffer.readUInt32LE(this.offset);
  }

  async nextChunk(maxBytes?: number, signal?: AbortSignal): Promise<Buffer | null> {
    if (this.available === 0) {
      const ok = await this.ensure(1, signal);
      if (!ok) {
        return null;
      }
    }
    const take =
      maxBytes !== undefined ? Math.min(maxBytes, this.available) : this.available;
    const slice = this.buffer.subarray(this.offset, this.offset + take);
    this.offset += take;
    this.compactIfNeeded();
    return slice;
  }

  pushBack(chunk: Buffer): void {
    if (chunk.length === 0) {
      return;
    }
    const remaining = this.buffer.subarray(this.offset);
    this.buffer = Buffer.concat([chunk, remaining]);
    this.offset = 0;
  }

  async skipExact(bytes: number, signal?: AbortSignal): Promise<void> {
    let remaining = bytes;
    while (remaining > 0) {
      const chunk = await this.nextChunk(remaining, signal);
      if (!chunk) {
        throw new ZipStreamError(
          "XIAOYA_ZIP_TRUNCATED",
          `ZIP 跳过条目数据时意外结束：尚缺 ${remaining} 字节`,
        );
      }
      remaining -= chunk.length;
    }
  }

  private compactIfNeeded(): void {
    if (this.offset === this.buffer.length) {
      this.buffer = Buffer.alloc(0);
      this.offset = 0;
    } else if (this.offset > 64 * 1024) {
      this.buffer = this.buffer.subarray(this.offset);
      this.offset = 0;
    }
  }
}

async function* toAsyncIterable(source: ZipStreamSource): AsyncIterable<Uint8Array> {
  if (source instanceof Uint8Array) {
    const chunkSize = 64 * 1024;
    for (let offset = 0; offset < source.byteLength; offset += chunkSize) {
      yield source.subarray(offset, Math.min(offset + chunkSize, source.byteLength));
    }
    return;
  }
  if (typeof (source as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (source as ReadableStream<Uint8Array>).getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          yield value;
        }
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }
  for await (const chunk of source as AsyncIterable<Uint8Array>) {
    yield chunk;
  }
}

/**
 * 解析 ZIP64 扩展字段（tag 0x0001）中的 64 位尺寸。
 */
function parseZip64ExtraField(
  extra: Buffer,
  uncompressed32: number,
  compressed32: number,
): { uncompressedSize: number; compressedSize: number } {
  let uncompressedSize = uncompressed32;
  let compressedSize = compressed32;
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(pos);
    const dataSize = extra.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + dataSize > extra.length) {
      break;
    }
    if (headerId === 0x0001) {
      let inner = pos;
      if (uncompressed32 === 0xffffffff && inner + 8 <= pos + dataSize) {
        uncompressedSize = Number(extra.readBigUInt64LE(inner));
        inner += 8;
      }
      if (compressed32 === 0xffffffff && inner + 8 <= pos + dataSize) {
        compressedSize = Number(extra.readBigUInt64LE(inner));
      }
      break;
    }
    pos += dataSize;
  }
  return { uncompressedSize, compressedSize };
}

class Utf8LineSplitter {
  private readonly decoder = new StringDecoder("utf8");
  private readonly maxLineBytes: number;
  private pendingChunks: string[] = [];
  private pendingBytes = 0;
  private lineNumber = 0;

  constructor(maxLineBytes: number = DEFAULT_ZIP_MAX_LINE_BYTES) {
    this.maxLineBytes = maxLineBytes;
  }

  push(chunk: Buffer, entryName: string): ZipTextLine[] {
    const text = this.decoder.write(chunk);
    return this.extractLines(text, entryName);
  }

  flush(entryName: string): ZipTextLine[] {
    const tail = this.decoder.end();
    const lines = this.extractLines(tail, entryName);
    if (this.pendingChunks.length > 0) {
      const joined = this.pendingChunks.join("");
      this.pendingChunks = [];
      this.pendingBytes = 0;
      const clean = joined.endsWith("\r") ? joined.slice(0, -1) : joined;
      this.lineNumber += 1;
      lines.push({ entryName, line: clean, lineNumber: this.lineNumber });
    }
    return lines;
  }

  private assertLineWithinLimit(bytes: number, entryName: string): void {
    if (bytes > this.maxLineBytes) {
      throw new ZipStreamError(
        "XIAOYA_ZIP_LINE_TOO_LONG",
        `ZIP 条目 ${entryName} 单行长度超过限制 (${this.maxLineBytes} 字节)`,
      );
    }
  }

  private byteLen(segment: string): number {
    // 快速上界：UTF-8 单字符至多 3 字节（补充平面字符在 JS 中占 2 个 UTF-16 码元对应 4 字节，仍 < 3*length）
    if (segment.length * 3 <= this.maxLineBytes) {
      return segment.length * 3;
    }
    return Buffer.byteLength(segment, "utf8");
  }

  private extractLines(text: string, entryName: string): ZipTextLine[] {
    if (!text) {
      return [];
    }
    const out: ZipTextLine[] = [];
    let start = 0;
    let nl = text.indexOf("\n", start);

    if (nl === -1) {
      const addedBytes = Buffer.byteLength(text, "utf8");
      this.pendingBytes += addedBytes;
      this.assertLineWithinLimit(this.pendingBytes, entryName);
      this.pendingChunks.push(text);
      return out;
    }

    // 第一个换行符完成此前缓冲的分片，只拼接一次
    const head = text.slice(0, nl);
    const headBytes = Buffer.byteLength(head, "utf8");
    this.assertLineWithinLimit(this.pendingBytes + headBytes, entryName);
    let firstLine: string;
    if (this.pendingChunks.length === 0) {
      firstLine = head;
    } else {
      this.pendingChunks.push(head);
      firstLine = this.pendingChunks.join("");
      this.pendingChunks = [];
    }
    this.pendingBytes = 0;
    this.lineNumber += 1;
    out.push({
      entryName,
      line: firstLine.endsWith("\r") ? firstLine.slice(0, -1) : firstLine,
      lineNumber: this.lineNumber,
    });

    start = nl + 1;
    while ((nl = text.indexOf("\n", start)) !== -1) {
      const segment = text.slice(start, nl);
      if (this.byteLen(segment) > this.maxLineBytes) {
        this.assertLineWithinLimit(Buffer.byteLength(segment, "utf8"), entryName);
      }
      this.lineNumber += 1;
      out.push({
        entryName,
        line: segment.endsWith("\r") ? segment.slice(0, -1) : segment,
        lineNumber: this.lineNumber,
      });
      start = nl + 1;
    }

    if (start < text.length) {
      const tail = text.slice(start);
      const tailBytes = Buffer.byteLength(tail, "utf8");
      this.assertLineWithinLimit(tailBytes, entryName);
      this.pendingChunks = [tail];
      this.pendingBytes = tailBytes;
    }
    return out;
  }
}

async function* streamStoredLines(
  reader: ByteChunkReader,
  entryName: string,
  compressedSize: number,
  hasDataDescriptor: boolean,
  maxEntryBytes: number,
  maxLineBytes: number,
  signal?: AbortSignal,
): AsyncGenerator<ZipTextLine> {
  const splitter = new Utf8LineSplitter(maxLineBytes);
  let totalRead = 0;

  if (!hasDataDescriptor) {
    let remaining = compressedSize;
    while (remaining > 0) {
      const chunk = await reader.nextChunk(Math.min(remaining, 64 * 1024), signal);
      if (!chunk) {
        throw new ZipStreamError(
          "XIAOYA_ZIP_TRUNCATED",
          `Stored 条目 ${entryName} 提前结束`,
        );
      }
      remaining -= chunk.length;
      totalRead += chunk.length;
      if (totalRead > maxEntryBytes) {
        throw new ZipStreamError(
          "XIAOYA_ZIP_ENTRY_TOO_LARGE",
          `ZIP 条目 ${entryName} 解压大小超过限制 (${maxEntryBytes} 字节)`,
        );
      }
      for (const line of splitter.push(chunk, entryName)) {
        yield line;
      }
    }
  } else {
    // Bit 3 Data Descriptor 模式下 Stored 条目无前置长度，按 0x08074b50 签名边界识别结束
    const sigBuf = Buffer.from([0x50, 0x4b, 0x07, 0x08]);
    let carry = Buffer.alloc(0);
    while (true) {
      const next = await reader.nextChunk(64 * 1024, signal);
      if (!next) {
        throw new ZipStreamError(
          "XIAOYA_ZIP_TRUNCATED",
          `Stored 条目 ${entryName} 缺少 Data Descriptor`,
        );
      }
      const combined = carry.length > 0 ? Buffer.concat([carry, next]) : next;
      const sigIndex = combined.indexOf(sigBuf);
      if (sigIndex >= 0) {
        const payload = combined.subarray(0, sigIndex);
        totalRead += payload.length;
        if (totalRead > maxEntryBytes) {
          throw new ZipStreamError(
            "XIAOYA_ZIP_ENTRY_TOO_LARGE",
            `ZIP 条目 ${entryName} 解压大小超过限制 (${maxEntryBytes} 字节)`,
          );
        }
        if (payload.length > 0) {
          for (const line of splitter.push(payload, entryName)) {
            yield line;
          }
        }
        // 退回 Data Descriptor 及其后续字节，交由外层消费 Data Descriptor
        reader.pushBack(combined.subarray(sigIndex));
        break;
      }
      const safeEmitLen = Math.max(0, combined.length - 3);
      if (safeEmitLen > 0) {
        const safeSlice = combined.subarray(0, safeEmitLen);
        totalRead += safeSlice.length;
        if (totalRead > maxEntryBytes) {
          throw new ZipStreamError(
            "XIAOYA_ZIP_ENTRY_TOO_LARGE",
            `ZIP 条目 ${entryName} 解压大小超过限制 (${maxEntryBytes} 字节)`,
          );
        }
        for (const line of splitter.push(safeSlice, entryName)) {
          yield line;
        }
        carry = Buffer.from(combined.subarray(safeEmitLen));
      } else {
        carry = Buffer.from(combined);
      }
    }
  }

  for (const line of splitter.flush(entryName)) {
    yield line;
  }
}

async function* streamDeflateLines(
  reader: ByteChunkReader,
  entryName: string,
  compressedSize: number,
  hasDataDescriptor: boolean,
  maxEntryBytes: number,
  maxLineBytes: number,
  signal?: AbortSignal,
): AsyncGenerator<ZipTextLine> {
  const inflate = createInflateRaw();
  const splitter = new Utf8LineSplitter(maxLineBytes);
  let totalDecompressed = 0;
  let bytesSinceNewline = 0;
  let totalFed = 0;
  let ended = false;
  let closed = false;
  let streamError: Error | null = null;
  let pendingChunks: Buffer[] = [];

  // 解耦 write 回调等待与流结束等待，绝不让 on("data") 提前唤醒 write
  let writeWaiter: (() => void) | null = null;
  let endWaiter: (() => void) | null = null;

  const wakeWrite = () => {
    const fn = writeWaiter;
    writeWaiter = null;
    if (fn) {
      fn();
    }
  };

  const wakeEnd = () => {
    const fn = endWaiter;
    endWaiter = null;
    if (fn) {
      fn();
    }
  };

  inflate.on("data", (chunk: Buffer) => {
    if (streamError) {
      return;
    }
    totalDecompressed += chunk.length;
    if (totalDecompressed > maxEntryBytes) {
      const err = new ZipStreamError(
        "XIAOYA_ZIP_ENTRY_TOO_LARGE",
        `ZIP 条目 ${entryName} 解压大小超过限制 (${maxEntryBytes} 字节)`,
      );
      streamError = err;
      inflate.destroy(err);
      wakeWrite();
      wakeEnd();
      return;
    }

    // 原始字节级预检无换行超长单行（UTF-8 中 0x0a 永不出现在多字节序列内部），提前熔断 Deflate Bomb
    const lastNl = chunk.lastIndexOf(0x0a);
    if (lastNl === -1) {
      bytesSinceNewline += chunk.length;
      if (bytesSinceNewline > maxLineBytes) {
        const err = new ZipStreamError(
          "XIAOYA_ZIP_LINE_TOO_LONG",
          `ZIP 条目 ${entryName} 单行长度超过限制 (${maxLineBytes} 字节)`,
        );
        streamError = err;
        inflate.destroy(err);
        wakeWrite();
        wakeEnd();
        return;
      }
    } else {
      const firstNl = chunk.indexOf(0x0a);
      if (bytesSinceNewline + firstNl > maxLineBytes) {
        const err = new ZipStreamError(
          "XIAOYA_ZIP_LINE_TOO_LONG",
          `ZIP 条目 ${entryName} 单行长度超过限制 (${maxLineBytes} 字节)`,
        );
        streamError = err;
        inflate.destroy(err);
        wakeWrite();
        wakeEnd();
        return;
      }
      bytesSinceNewline = chunk.length - lastNl - 1;
    }

    pendingChunks.push(chunk);
  });

  inflate.on("end", () => {
    ended = true;
    wakeEnd();
  });

  inflate.on("error", (err: Error) => {
    if (!streamError) {
      streamError = err;
    }
    wakeWrite();
    wakeEnd();
  });

  inflate.on("close", () => {
    closed = true;
    wakeWrite();
    wakeEnd();
  });

  try {
    let remaining = hasDataDescriptor ? Number.POSITIVE_INFINITY : compressedSize;
    while (!ended && !streamError) {
      if (signal?.aborted) {
        throw new ZipStreamError("XIAOYA_ZIP_ABORTED", "ZIP 流式解析已取消");
      }

      if (remaining === 0) {
        await new Promise<void>((resolve) => {
          if (ended || closed || streamError) {
            resolve();
            return;
          }
          endWaiter = resolve;
          inflate.end();
        });
      } else {
        const readMax = Number.isFinite(remaining)
          ? Math.min(remaining, 64 * 1024)
          : 64 * 1024;
        const chunk = await reader.nextChunk(readMax, signal);
        if (!chunk) {
          if (Number.isFinite(remaining)) {
            throw new ZipStreamError(
              "XIAOYA_ZIP_TRUNCATED",
              `Deflate 条目 ${entryName} 提前结束`,
            );
          }
          await new Promise<void>((resolve) => {
            if (ended || closed || streamError) {
              resolve();
              return;
            }
            endWaiter = resolve;
            inflate.end();
          });
        } else {
          const prevFed = totalFed;
          totalFed += chunk.length;
          if (Number.isFinite(remaining)) {
            remaining -= chunk.length;
          }
          await new Promise<void>((resolve) => {
            if (closed || streamError) {
              resolve();
              return;
            }
            let settled = false;
            const done = () => {
              if (!settled) {
                settled = true;
                if (writeWaiter === done) {
                  writeWaiter = null;
                }
                resolve();
              }
            };
            writeWaiter = done;
            inflate.write(chunk, () => {
              done();
            });
          });
          if (ended && hasDataDescriptor && !streamError) {
            const consumedInLast = inflate.bytesWritten - prevFed;
            if (consumedInLast >= 0 && consumedInLast < chunk.length) {
              reader.pushBack(chunk.subarray(consumedInLast));
            }
          }
        }
      }

      if (streamError) {
        throw streamError;
      }

      if (pendingChunks.length > 0) {
        const batch = pendingChunks;
        pendingChunks = [];
        for (const outChunk of batch) {
          for (const line of splitter.push(outChunk, entryName)) {
            yield line;
          }
        }
      }
    }

    if (streamError) {
      throw streamError;
    }

    if (pendingChunks.length > 0) {
      const batch = pendingChunks;
      pendingChunks = [];
      for (const outChunk of batch) {
        for (const line of splitter.push(outChunk, entryName)) {
          yield line;
        }
      }
    }

    for (const line of splitter.flush(entryName)) {
      yield line;
    }
  } finally {
    inflate.removeAllListeners();
    if (!inflate.destroyed) {
      inflate.destroy();
    }
  }
}

async function consumeDataDescriptor(
  reader: ByteChunkReader,
  isZip64: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const sig = await reader.peekUint32LE(signal);
  if (sig === DATA_DESCRIPTOR_SIG) {
    await reader.readExact(4, signal);
  }
  // CRC-32 (4 bytes) + compressed size (4 or 8) + uncompressed size (4 or 8)
  await reader.readExact(isZip64 ? 20 : 12, signal);
}

/**
 * 基于 Node.js 原生 `node:zlib`（`createInflateRaw`）的纯流式 ZIP 文本行解析器。
 * - 严禁同步整包解压读入内存
 * - 支持 Stored (0) 与 Deflate (8) 压缩方式
 * - 支持单条目解压大小上限防护（默认 512MB）
 */
export async function* streamZipTextLines(
  source: ZipStreamSource,
  options: StreamZipLinesOptions = {},
): AsyncGenerator<ZipTextLine> {
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_ZIP_MAX_ENTRY_BYTES;
  if (!Number.isFinite(maxEntryBytes) || maxEntryBytes <= 0) {
    throw new ZipStreamError(
      "XIAOYA_ZIP_INVALID_LIMIT",
      `非法解压上限 maxEntryBytes: ${String(maxEntryBytes)}`,
    );
  }
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_ZIP_MAX_LINE_BYTES;
  if (!Number.isFinite(maxLineBytes) || maxLineBytes <= 0) {
    throw new ZipStreamError(
      "XIAOYA_ZIP_INVALID_LIMIT",
      `非法单行上限 maxLineBytes: ${String(maxLineBytes)}`,
    );
  }

  const reader = new ByteChunkReader(source);

  while (true) {
    const signature = await reader.peekUint32LE(options.signal);
    if (signature === null) {
      break;
    }
    if (
      signature === CENTRAL_DIR_HEADER_SIG ||
      signature === EOCD_SIG ||
      signature === ZIP64_EOCD_SIG ||
      signature === ZIP64_EOCD_LOCATOR_SIG
    ) {
      // 到达中央目录区域，说明全部 Local File Header 条目已顺序读完
      break;
    }
    if (signature !== LOCAL_FILE_HEADER_SIG) {
      throw new ZipStreamError(
        "XIAOYA_ZIP_BAD_HEADER",
        `无效 ZIP Local File Header 签名: 0x${signature.toString(16)}`,
      );
    }

    const header = await reader.readExact(30, options.signal);
    const flags = header.readUInt16LE(6);
    const compressionMethod = header.readUInt16LE(8);
    const compressed32 = header.readUInt32LE(18);
    const uncompressed32 = header.readUInt32LE(22);
    const fileNameLen = header.readUInt16LE(26);
    const extraLen = header.readUInt16LE(28);

    const fileNameBuf = await reader.readExact(fileNameLen, options.signal);
    const extraBuf = extraLen > 0 ? await reader.readExact(extraLen, options.signal) : Buffer.alloc(0);

    if ((flags & 0x0001) !== 0) {
      throw new ZipStreamError(
        "XIAOYA_ZIP_ENCRYPTED_UNSUPPORTED",
        "不支持加密的 ZIP 条目",
      );
    }

    const fileName = fileNameBuf.toString("utf8");
    const isDirectory = fileName.endsWith("/");
    const hasDataDescriptor = (flags & 0x0008) !== 0;
    const isZip64 = compressed32 === 0xffffffff || uncompressed32 === 0xffffffff;
    const sizes = isZip64
      ? parseZip64ExtraField(extraBuf, uncompressed32, compressed32)
      : { uncompressedSize: uncompressed32, compressedSize: compressed32 };

    const entryInfo: ZipEntryInfo = {
      fileName,
      compressionMethod,
      compressedSize: sizes.compressedSize,
      uncompressedSize: sizes.uncompressedSize,
      isDirectory,
    };

    if (!hasDataDescriptor && sizes.uncompressedSize > maxEntryBytes) {
      throw new ZipStreamError(
        "XIAOYA_ZIP_ENTRY_TOO_LARGE",
        `ZIP 条目 ${fileName} 声明解压大小 (${sizes.uncompressedSize}) 超过限制 (${maxEntryBytes} 字节)`,
      );
    }

    const wantRead =
      !isDirectory &&
      (options.shouldReadEntry ? options.shouldReadEntry(entryInfo) : true);

    if (!wantRead) {
      if (hasDataDescriptor) {
        // 即使跳过，若未带前置长度也需安全跳过；若带了压缩长度可直接跳过
        if (compressionMethod === 0) {
          for await (const _ of streamStoredLines(
            reader,
            fileName,
            sizes.compressedSize,
            true,
            maxEntryBytes,
            maxLineBytes,
            options.signal,
          )) {
            // 仅消耗字节流
          }
          await consumeDataDescriptor(reader, isZip64, options.signal);
        } else if (compressionMethod === 8) {
          for await (const _ of streamDeflateLines(
            reader,
            fileName,
            sizes.compressedSize,
            true,
            maxEntryBytes,
            maxLineBytes,
            options.signal,
          )) {
            // 仅消耗字节流
          }
          await consumeDataDescriptor(reader, isZip64, options.signal);
        } else {
          throw new ZipStreamError(
            "XIAOYA_ZIP_UNSUPPORTED_METHOD",
            `不支持跳过带 Data Descriptor 的压缩方式 ${compressionMethod} (${fileName})`,
          );
        }
      } else {
        await reader.skipExact(sizes.compressedSize, options.signal);
      }
      continue;
    }

    if (compressionMethod === 0) {
      yield* streamStoredLines(
        reader,
        fileName,
        sizes.compressedSize,
        hasDataDescriptor,
        maxEntryBytes,
        maxLineBytes,
        options.signal,
      );
    } else if (compressionMethod === 8) {
      yield* streamDeflateLines(
        reader,
        fileName,
        sizes.compressedSize,
        hasDataDescriptor,
        maxEntryBytes,
        maxLineBytes,
        options.signal,
      );
    } else {
      throw new ZipStreamError(
        "XIAOYA_ZIP_UNSUPPORTED_METHOD",
        `不支持的 ZIP 压缩方式 ${compressionMethod} (${fileName})，仅支持 Stored (0) 与 Deflate (8)`,
      );
    }

    if (hasDataDescriptor) {
      await consumeDataDescriptor(reader, isZip64, options.signal);
    }
  }
}
