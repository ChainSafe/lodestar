import type {Stream} from "@libp2p/interface";
import {type ByteStream, byteStream} from "@libp2p/utils";
import {readEncodedPayload} from "../encodingStrategies/index.js";
import {SszSnappyError, SszSnappyErrorCode} from "../encodingStrategies/sszSnappy/errors.js";
import {MixedProtocol} from "../types.js";
import {drainByteStream} from "../utils/stream.js";

const EMPTY_DATA = new Uint8Array();

/**
 * Consumes a stream source to read a `<request>`
 * ```bnf
 * request  ::= <encoding-dependent-header> | <encoded-payload>
 * ```
 */
export async function requestDecode(
  protocol: MixedProtocol,
  stream: Stream,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const type = protocol.requestSizes;

  // Request has a single payload, so reject any trailing bytes after reading it
  const bytes = byteStream(stream);
  let requestReadDone = false;
  try {
    const requestBody = type === null ? EMPTY_DATA : await readEncodedPayload(bytes, protocol.encoding, type, signal);
    await assertNoTrailingBytes(bytes, signal, requestBody.length);
    requestReadDone = true;
    return requestBody;
  } finally {
    try {
      if (!requestReadDone) {
        // Do not push partial bytes back into the stream on decode failure/abort.
        // This stream is consumed by req/resp only once.
        drainByteStream(bytes);
      }
      bytes.unwrap();
    } catch {
      // Ignore unwrap errors - stream may already be closed
    }
  }
}

async function assertNoTrailingBytes(
  bytes: ByteStream<Stream>,
  signal: AbortSignal | undefined,
  sszDataLength: number
): Promise<void> {
  let trailingLength = 0;
  try {
    const trailing = await bytes.read({bytes: 1, signal});
    trailingLength = trailing.length;
  } catch (e) {
    if ((e as Error).name === "UnexpectedEOFError") {
      return;
    }
    throw e;
  }

  if (trailingLength > 0) {
    throw new SszSnappyError({code: SszSnappyErrorCode.TOO_MANY_BYTES, sszDataLength});
  }
}
