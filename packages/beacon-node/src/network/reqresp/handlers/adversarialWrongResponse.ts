import {BASIS_POINTS, ForkName, ForkPostGloas, GENESIS_SLOT, isForkPostIzar} from "@lodestar/params";
import {ProtocolHandler, ResponseOutgoing} from "@lodestar/reqresp";
import {BLSSignature, Slot, sszTypesFor} from "@lodestar/types";
import {isAdversarialSlot, prettyPrintIndices} from "@lodestar/utils";
import {IBeaconChain} from "../../../chain/index.js";
import {IChainOptions} from "../../../chain/options.js";
import {
  getSlotFromDataColumnSidecarSerialized,
  getSlotFromExecutionPayloadEnvelopeSerialized,
  getSlotFromSignedBeaconBlockSerialized,
} from "../../../util/sszBytes.js";
import {ReqRespMethod} from "../types.js";

type WrongResponseMode = NonNullable<IChainOptions["adversarialReqrespWrongResponse"]>;

/** Called with the slot of a chunk that can be made wrong, returns false if the slot is not active */
type OnWrongChunk = (slot: Slot | null) => boolean;

/** The requests of each mode. An honest answer by root can miss an envelope, so `missingEnvelope` is only for ranges */
const methodsByMode: Record<WrongResponseMode, ReqRespMethod[]> = {
  envelopeSignature: [ReqRespMethod.ExecutionPayloadEnvelopesByRange, ReqRespMethod.ExecutionPayloadEnvelopesByRoot],
  envelopeGasLimit: [ReqRespMethod.ExecutionPayloadEnvelopesByRange, ReqRespMethod.ExecutionPayloadEnvelopesByRoot],
  missingEnvelope: [ReqRespMethod.ExecutionPayloadEnvelopesByRange],
  blockSignature: [
    ReqRespMethod.BeaconBlocksByRange,
    ReqRespMethod.BeaconBlocksByRoot,
    ReqRespMethod.BeaconBlocksByHead,
  ],
  missingColumns: [ReqRespMethod.DataColumnSidecarsByRange, ReqRespMethod.DataColumnSidecarsByRoot],
};

/**
 * ADVERSARIAL (devnet test only): answer a share of the requests wrongly. The chunks of the honest answer are changed or
 * left out right before they are sent, so nothing else of the node is affected.
 */
export function withAdversarialWrongResponse(
  chain: IBeaconChain,
  method: ReqRespMethod,
  handler: ProtocolHandler
): ProtocolHandler {
  const mode = chain.opts?.adversarialReqrespWrongResponse;
  if (mode === undefined || !methodsByMode[mode].includes(method)) {
    return handler;
  }

  return (req, peerId, peerClient) => {
    const response = handler(req, peerId, peerClient);
    const shareBps = chain.opts.adversarialReqrespWrongResponseBps ?? BASIS_POINTS;
    if (Math.random() * BASIS_POINTS >= shareBps) {
      return response;
    }
    return logWrongResponse(chain, mode, response, {method, peer: peerId.toString(), client: peerClient});
  };
}

async function* logWrongResponse(
  chain: IBeaconChain,
  mode: WrongResponseMode,
  response: AsyncIterable<ResponseOutgoing>,
  logCtx: {method: ReqRespMethod; peer: string; client: string}
): AsyncIterable<ResponseOutgoing> {
  const slots: Slot[] = [];
  const onWrongChunk: OnWrongChunk = (slot) => {
    if (slot === null || !isAdversarialSlot(chain.opts.adversarialActiveSlots, slot)) return false;
    slots.push(slot);
    return true;
  };

  try {
    yield* makeWrongResponse(mode, response, onWrongChunk);
  } finally {
    // Also if the peer closes the stream before the end of the answer
    if (slots.length > 0) {
      chain.logger.warn("ADVERSARIAL: reqresp.wrongResponse", {mode, ...logCtx, slots: prettyPrintIndices(slots)});
    }
  }
}

function makeWrongResponse(
  mode: WrongResponseMode,
  response: AsyncIterable<ResponseOutgoing>,
  onWrongChunk: OnWrongChunk
): AsyncIterable<ResponseOutgoing> {
  switch (mode) {
    case "envelopeSignature":
    case "envelopeGasLimit":
      return changeEnvelopes(mode, response, onWrongChunk);
    case "missingEnvelope":
      return leaveOutEnvelope(response, onWrongChunk);
    case "blockSignature":
      return changeBlocks(response, onWrongChunk);
    case "missingColumns":
      return leaveOutColumns(response, onWrongChunk);
  }
}

async function* changeEnvelopes(
  mode: "envelopeSignature" | "envelopeGasLimit",
  response: AsyncIterable<ResponseOutgoing>,
  onWrongChunk: OnWrongChunk
): AsyncIterable<ResponseOutgoing> {
  for await (const {data, boundary} of response) {
    if (!onWrongChunk(getSlotFromExecutionPayloadEnvelopeSerialized(data))) {
      yield {data, boundary};
      continue;
    }

    const type = sszTypesFor(boundary.fork as ForkPostGloas).SignedExecutionPayloadEnvelope;
    const envelope = type.deserialize(data);
    if (mode === "envelopeSignature") {
      envelope.signature = toWrongSignature(boundary.fork, envelope.signature);
    } else {
      // The block hash stays the one of the bid, so the envelope still seems to belong to its block
      envelope.message.payload.gasLimit += 1;
    }
    yield {data: type.serialize(envelope), boundary};
  }
}

async function* changeBlocks(
  response: AsyncIterable<ResponseOutgoing>,
  onWrongChunk: OnWrongChunk
): AsyncIterable<ResponseOutgoing> {
  for await (const {data, boundary} of response) {
    const slot = getSlotFromSignedBeaconBlockSerialized(data);
    // The genesis block has no signature. Changed zero bytes are not a point, clients would fail to decode the block
    if (slot === GENESIS_SLOT || !onWrongChunk(slot)) {
      yield {data, boundary};
      continue;
    }

    const type = sszTypesFor(boundary.fork).SignedBeaconBlock;
    const block = type.deserialize(data);
    block.signature = toWrongSignature(boundary.fork, block.signature);
    yield {data: type.serialize(block), boundary};
  }
}

/** Leaves out one envelope in the middle. An answer may end early, so a missing last one would not be wrong */
async function* leaveOutEnvelope(
  response: AsyncIterable<ResponseOutgoing>,
  onWrongChunk: OnWrongChunk
): AsyncIterable<ResponseOutgoing> {
  let previous: ResponseOutgoing | null = null;
  let isPreviousFirst = true;
  let isLeftOut = false;
  try {
    for await (const chunk of response) {
      if (previous !== null) {
        if (
          !isPreviousFirst &&
          !isLeftOut &&
          onWrongChunk(getSlotFromExecutionPayloadEnvelopeSerialized(previous.data))
        ) {
          isLeftOut = true;
        } else {
          yield previous;
        }
        isPreviousFirst = false;
      }
      previous = chunk;
    }
  } catch (e) {
    // The honest answer ends with this error, after its last envelope
    if (previous !== null) {
      yield previous;
    }
    throw e;
  }
  if (previous !== null) {
    yield previous;
  }
}

/** Leaves out the first requested column of every block */
async function* leaveOutColumns(
  response: AsyncIterable<ResponseOutgoing>,
  onWrongChunk: OnWrongChunk
): AsyncIterable<ResponseOutgoing> {
  let previousSlot: Slot | null = null;
  for await (const chunk of response) {
    const slot = getSlotFromDataColumnSidecarSerialized(chunk.data, chunk.boundary.fork);
    const isFirst = slot !== previousSlot;
    previousSlot = slot;
    if (!isFirst || !onWrongChunk(slot)) {
      yield chunk;
    }
  }
}

/**
 * A signature that every client can decode, so that only its verification fails: the negated point of a BLS signature,
 * from Izar on another last node of the Merkle path
 */
function toWrongSignature(fork: ForkName, signature: BLSSignature): BLSSignature {
  const wrongSignature = Uint8Array.from(signature);
  if (isForkPostIzar(fork)) {
    wrongSignature[wrongSignature.length - 1] ^= 1;
  } else {
    wrongSignature[0] ^= 0x20;
  }
  return wrongSignature;
}
