import {ChainForkConfig} from "@lodestar/config";
import {RequestError, RequestErrorCode, ResponseIncoming} from "@lodestar/reqresp";
import {SignedExecutionPayloadEnvelope} from "@lodestar/types";
import {SerializedCache} from "../../../util/serializedCache.js";
import {ReqRespMethod, responseSszTypeByMethod} from "../types.js";
import {sszDeserializeResponse} from "./collect.js";

/**
 * Collects a bounded list of payload envelopes up to `maxResponses`.
 *
 * Rejects an envelope whose context bytes are of another fork than its slot. The context bytes decide how it is decoded,
 * but it is verified and stored with the type of its slot, which ignores fields that only exist in the other type.
 */
export async function collectExecutionPayloadEnvelopes(
  config: ChainForkConfig,
  source: AsyncIterable<ResponseIncoming>,
  maxResponses: number,
  serializedCache?: SerializedCache,
  onInvalidResponse?: (chunk: ResponseIncoming) => void
): Promise<SignedExecutionPayloadEnvelope[]> {
  const envelopes: SignedExecutionPayloadEnvelope[] = [];

  for await (const chunk of source) {
    const type = responseSszTypeByMethod[ReqRespMethod.ExecutionPayloadEnvelopesByRoot](
      chunk.fork,
      chunk.protocolVersion
    );
    const envelope = sszDeserializeResponse(type, chunk, onInvalidResponse);

    const slot = envelope.message.payload.slotNumber;
    const slotFork = config.getForkName(slot);
    if (chunk.fork !== slotFork) {
      onInvalidResponse?.(chunk);
      throw new RequestError({
        code: RequestErrorCode.INVALID_RESPONSE_SSZ,
        errorMessage: `${chunk.fork} envelope for ${slotFork} slot ${slot}`,
      });
    }

    envelopes.push(envelope);
    // optionally cache the serialized response if the cache is available
    serializedCache?.set(envelope, chunk.data);
    if (envelopes.length >= maxResponses) {
      break;
    }
  }

  return envelopes;
}
