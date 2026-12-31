import {ForkPostGloas} from "@lodestar/params";
import {
  ExecutionPayloadEnvelope,
  ExecutionPayloadHeaderEnvelope,
  SignedExecutionPayloadEnvelope,
  SignedExecutionPayloadHeaderEnvelope,
  ssz,
} from "@lodestar/types";
import {BlockAccessList, Transactions, Withdrawals} from "@lodestar/types/gloas";
import {toRootHex} from "@lodestar/utils";
import {
  EnvelopeReconstructionError,
  EnvelopeReconstructionErrorCode,
} from "../chain/errors/envelopeReconstructionError.js";

/** The parts of an execution payload the EL serves back via engine_getPayloadBodiesByHashV2 */
export type ExecutionPayloadBodies = {
  transactions: Transactions;
  withdrawals: Withdrawals;
  blockAccessList: BlockAccessList;
};

export type ExecutionPayloadBodyField = keyof ExecutionPayloadBodies;

const {transactions, withdrawals, blockAccessList} = ssz.gloas.ExecutionPayload.fields;

/** Replace the three body lists by their roots; hashes to the same root as the full envelope */
export function toHeaderEnvelope<F extends ForkPostGloas = ForkPostGloas>(
  envelope: ExecutionPayloadEnvelope<F>
): ExecutionPayloadHeaderEnvelope<F> {
  const {payload, ...envelopeFields} = envelope;
  const {transactions: txs, withdrawals: wds, blockAccessList: bal, ...scalars} = payload;
  return {
    ...envelopeFields,
    payloadHeader: {
      ...scalars,
      transactionsRoot: transactions.hashTreeRoot(txs),
      withdrawalsRoot: withdrawals.hashTreeRoot(wds),
      blockAccessListRoot: blockAccessList.hashTreeRoot(bal),
    },
  } as ExecutionPayloadHeaderEnvelope<F>;
}

export function toSignedHeaderEnvelope<F extends ForkPostGloas = ForkPostGloas>(
  envelope: SignedExecutionPayloadEnvelope<F>
): SignedExecutionPayloadHeaderEnvelope<F> {
  return {
    message: toHeaderEnvelope(envelope.message),
    signature: envelope.signature,
  } as SignedExecutionPayloadHeaderEnvelope<F>;
}

/**
 * Rebuild the full signed envelope from header envelope + EL bodies, each body verified against its stored
 * root. Throws {@link EnvelopeReconstructionError} BODY_ROOT_MISMATCH naming the first body that differs.
 */
export function signedHeaderEnvelopeToFull<F extends ForkPostGloas = ForkPostGloas>(
  headerEnvelope: SignedExecutionPayloadHeaderEnvelope<F>,
  bodies: ExecutionPayloadBodies
): SignedExecutionPayloadEnvelope<F> {
  const {payloadHeader, ...envelopeFields} = headerEnvelope.message;
  const {transactionsRoot, withdrawalsRoot, blockAccessListRoot, ...scalars} = payloadHeader;
  const slot = scalars.slotNumber;

  assertBodyRoot("transactions", slot, transactionsRoot, transactions.hashTreeRoot(bodies.transactions));
  assertBodyRoot("withdrawals", slot, withdrawalsRoot, withdrawals.hashTreeRoot(bodies.withdrawals));
  assertBodyRoot("blockAccessList", slot, blockAccessListRoot, blockAccessList.hashTreeRoot(bodies.blockAccessList));

  return {
    message: {...envelopeFields, payload: {...scalars, ...bodies}},
    signature: headerEnvelope.signature,
  } as SignedExecutionPayloadEnvelope<F>;
}

function assertBodyRoot(field: ExecutionPayloadBodyField, slot: number, stored: Uint8Array, rebuilt: Uint8Array): void {
  if (!ssz.Root.equals(stored, rebuilt)) {
    throw new EnvelopeReconstructionError(
      {code: EnvelopeReconstructionErrorCode.BODY_ROOT_MISMATCH, slot, field},
      `reconstructed ${field} root mismatch slot=${slot} stored=${toRootHex(stored)} rebuilt=${toRootHex(rebuilt)}`
    );
  }
}
