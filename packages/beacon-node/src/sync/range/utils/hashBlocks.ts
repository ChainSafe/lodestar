import {digest} from "@chainsafe/as-sha256";
import {RootHex, Slot, sszTypesFor} from "@lodestar/types";
import {fromHex, toRootHex} from "@lodestar/utils";
import {IBlockInput} from "../../../chain/blocks/blockInput/types.js";
import {PayloadEnvelopeInput} from "../../../chain/blocks/payloadEnvelopeInput/payloadEnvelopeInput.js";

const ROOT_SIZE = 32;
/** uint32 LE counts of block and envelope entries, so the variable-length sections are self-describing */
const COUNT_SIZE = 4;
const HEADER_SIZE = COUNT_SIZE * 2;

/**
 * Root uniquely identifying a batch attempt (its blocks AND payloads). Used for peer scoring and to
 * compare if two attempts are equivalent.
 *
 * Signatures are part of the id for BOTH blocks and payload envelopes, not just their message roots:
 * a peer serving a correct message with a garbage signature would otherwise produce the same id as
 * the honest attempt and escape scoring in `SyncChain.advanceChain`. Signatures are not verified at
 * download time, only during processChainSegment (block signatures in verifyBlocksSignatures,
 * envelope signatures in importExecutionPayload).
 *
 * Entries are written as raw bytes into a single exactly-sized buffer and digested once, so an
 * `Attempt` retains 32 bytes rather than the ~16 KB a full 32-slot gloas batch would need if the
 * roots and signatures were concatenated as hex. sha256 (not a 64-bit hash) because a peer that
 * could force a collision with the winning attempt would escape peer scoring.
 */
export function hashBlocks(blocks: IBlockInput[], payloadEnvelopes: Map<Slot, PayloadEnvelopeInput> | null): RootHex {
  // Envelopes without a payload carry no attributable data, so they are skipped entirely. A `null`
  // map and a map whose entries all lack a payload are therefore equivalent, which is intended.
  const envelopes =
    payloadEnvelopes && payloadEnvelopes.size > 0
      ? Array.from(payloadEnvelopes.entries())
          .filter(([, envelope]) => envelope.hasPayloadEnvelope())
          .sort(([slotA], [slotB]) => slotA - slotB)
      : [];

  // An entry is a root and a signature, whose size is fixed for each fork: 96 bytes for BLS, 2264 from Izar
  let size = HEADER_SIZE + (blocks.length + envelopes.length) * ROOT_SIZE;
  for (const block of blocks) {
    size += block.getBlock().signature.length;
  }
  for (const [, envelope] of envelopes) {
    size += envelope.getPayloadEnvelope().signature.length;
  }

  const buf = Buffer.allocUnsafe(size);
  buf.writeUInt32LE(blocks.length, 0);
  buf.writeUInt32LE(envelopes.length, COUNT_SIZE);
  let offset = HEADER_SIZE;

  for (const block of blocks) {
    buf.set(fromHex(block.blockRootHex), offset);
    offset += ROOT_SIZE;
    const {signature} = block.getBlock();
    buf.set(signature, offset);
    offset += signature.length;
  }

  for (const [, envelope] of envelopes) {
    const signedEnvelope = envelope.getPayloadEnvelope();
    // envelope's root is cached thanks to cachePermanentRootStruct, so this avoids re-hashing
    buf.set(sszTypesFor(envelope.forkName).ExecutionPayloadEnvelope.hashTreeRoot(signedEnvelope.message), offset);
    offset += ROOT_SIZE;
    buf.set(signedEnvelope.signature, offset);
    offset += signedEnvelope.signature.length;
  }

  return toRootHex(digest(buf));
}
