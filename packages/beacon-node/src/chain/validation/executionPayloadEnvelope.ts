import {PayloadStatus, ProtoBlock} from "@lodestar/fork-choice";
import {
  computeStartSlotAtEpoch,
  computeTimeAtSlot,
  getExecutionPayloadEnvelopeSignatureSet,
  isStatePostGloas,
} from "@lodestar/state-transition";
import {SignedExecutionPayloadEnvelope, Slot, ssz} from "@lodestar/types";
import {byteArrayEquals, toRootHex} from "@lodestar/utils";
import {computeExecutionBlockHash} from "../../execution/engine/blockHash.js";
import {
  getBeaconBlockRootFromExecutionPayloadEnvelopeSerialized,
  getSlotFromExecutionPayloadEnvelopeSerialized,
  getTransactionCountFromExecutionPayloadEnvelopeSerialized,
} from "../../util/sszBytes.js";
import {ExecutionPayloadEnvelopeError, ExecutionPayloadEnvelopeErrorCode, GossipAction} from "../errors/index.js";
import {IBeaconChain} from "../index.js";
import {RegenCaller} from "../regen/index.js";
import {PayloadEnvelopeInput} from "../seenCache/seenPayloadEnvelopeInput.js";

export async function validateApiExecutionPayloadEnvelope(
  chain: IBeaconChain,
  executionPayloadEnvelope: SignedExecutionPayloadEnvelope
): Promise<void> {
  return validateExecutionPayloadEnvelope(chain, executionPayloadEnvelope, getFinalizedEpochStartSlot(chain));
}

export async function validateGossipExecutionPayloadEnvelope(
  chain: IBeaconChain,
  executionPayloadEnvelope: SignedExecutionPayloadEnvelope
): Promise<void> {
  return validateExecutionPayloadEnvelope(chain, executionPayloadEnvelope, getFinalizedEpochStartSlot(chain));
}

/**
 * Validate an envelope that was requested by root. Unlike on gossip, the one of the finalized block is accepted even if
 * the finalized epoch started with empty slots: its payload is not finalized yet, and the blocks after it may build on
 * it, such as after a checkpoint sync.
 */
export async function validateSyncExecutionPayloadEnvelope(
  chain: IBeaconChain,
  executionPayloadEnvelope: SignedExecutionPayloadEnvelope
): Promise<void> {
  return validateExecutionPayloadEnvelope(chain, executionPayloadEnvelope, chain.forkChoice.getFinalizedBlock().slot);
}

function getFinalizedEpochStartSlot(chain: IBeaconChain): Slot {
  return computeStartSlotAtEpoch(chain.forkChoice.getFinalizedCheckpoint().epoch);
}

/**
 * Applies the transaction count check to the serialized envelope so that an oversized envelope is dropped
 * before it is deserialized. Ignores the envelope if the payload input of its block is no longer cached,
 * as validateGossipExecutionPayloadEnvelope would after deserializing it. Defers to
 * validateGossipExecutionPayloadEnvelope if the data is malformed or the block is not known.
 */
export function validateGossipExecutionPayloadEnvelopeSerialized(
  chain: IBeaconChain,
  serializedData: Uint8Array
): void {
  const blockRootHex = getBeaconBlockRootFromExecutionPayloadEnvelopeSerialized(serializedData);
  const slot = getSlotFromExecutionPayloadEnvelopeSerialized(serializedData);
  const transactionCount = getTransactionCountFromExecutionPayloadEnvelopeSerialized(serializedData);
  if (blockRootHex === null || slot === null || transactionCount === null) {
    return;
  }

  const block = chain.forkChoice.getBlockHexDefaultStatus(blockRootHex);
  if (!block) {
    return;
  }

  const payloadInput = chain.seenPayloadEnvelopeInputCache.get(blockRootHex);
  if (!payloadInput) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.IGNORE, {
      code: ExecutionPayloadEnvelopeErrorCode.PAYLOAD_ENVELOPE_INPUT_MISSING,
      blockRoot: blockRootHex,
    });
  }

  const maxTransactionCount = getMaxTransactionCount(chain, block, payloadInput);
  if (BigInt(transactionCount) > maxTransactionCount) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
      code: ExecutionPayloadEnvelopeErrorCode.TOO_MANY_TRANSACTIONS,
      slot,
      root: blockRootHex,
      transactionCount,
      maxTransactionCount: Number(maxTransactionCount),
    });
  }
}

async function validateExecutionPayloadEnvelope(
  chain: IBeaconChain,
  executionPayloadEnvelope: SignedExecutionPayloadEnvelope,
  finalizedSlot: Slot
): Promise<void> {
  const envelope = executionPayloadEnvelope.message;
  const {payload} = envelope;
  const blockRootHex = toRootHex(envelope.beaconBlockRoot);

  // [IGNORE] The envelope's block root `envelope.beacon_block_root` has been seen (via
  // gossip or non-gossip sources) (a client MAY queue payload for processing once
  // the block is retrieved).
  const block = chain.forkChoice.getBlockDefaultStatus(envelope.beaconBlockRoot);
  if (block === null) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.IGNORE, {
      code: ExecutionPayloadEnvelopeErrorCode.BLOCK_ROOT_UNKNOWN,
      blockRoot: blockRootHex,
    });
  }

  // [IGNORE] The node has not seen another valid
  // `SignedExecutionPayloadEnvelope` for this block root from this builder.
  const envelopeBlock = chain.forkChoice.getBlockHex(blockRootHex, PayloadStatus.FULL);
  const payloadInput = chain.seenPayloadEnvelopeInputCache.get(blockRootHex);
  if (envelopeBlock || payloadInput?.hasPayloadEnvelope()) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.IGNORE, {
      code: ExecutionPayloadEnvelopeErrorCode.ENVELOPE_ALREADY_KNOWN,
      blockRoot: blockRootHex,
      slot: payload.slotNumber,
    });
  }

  if (!payloadInput) {
    // PayloadEnvelopeInput should have been created during block import
    throw new ExecutionPayloadEnvelopeError(GossipAction.IGNORE, {
      code: ExecutionPayloadEnvelopeErrorCode.PAYLOAD_ENVELOPE_INPUT_MISSING,
      blockRoot: blockRootHex,
    });
  }

  // [IGNORE] The envelope is from a slot greater than or equal to the latest finalized slot -- i.e. on gossip validate that `payload.slotNumber >= compute_start_slot_at_epoch(store.finalized_checkpoint.epoch)`
  if (payload.slotNumber < finalizedSlot) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.IGNORE, {
      code: ExecutionPayloadEnvelopeErrorCode.BELONG_TO_FINALIZED_BLOCK,
      envelopeSlot: payload.slotNumber,
      finalizedSlot,
    });
  }

  // [REJECT] `block` passes validation.
  // TODO GLOAS: implement this. Technically if we cannot get proto block from fork choice,
  // it is possible that the block didn't pass the validation

  // [REJECT] `block.slot` equals `payload.slotNumber`.
  if (block.slot !== payload.slotNumber) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
      code: ExecutionPayloadEnvelopeErrorCode.SLOT_MISMATCH,
      slot: payload.slotNumber,
      root: blockRootHex,
      envelopeSlot: payload.slotNumber,
      blockSlot: block.slot,
    });
  }

  // [REJECT] `envelope.parent_beacon_block_root == block.parent_root`
  if (toRootHex(envelope.parentBeaconBlockRoot) !== block.parentRoot) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
      code: ExecutionPayloadEnvelopeErrorCode.PARENT_BEACON_BLOCK_ROOT_MISMATCH,
      slot: payload.slotNumber,
      root: blockRootHex,
      envelopeParentBeaconBlockRoot: toRootHex(envelope.parentBeaconBlockRoot),
      blockParentRoot: block.parentRoot,
    });
  }

  // [REJECT] `envelope.builder_index == bid.builder_index`
  if (envelope.builderIndex !== payloadInput.getBuilderIndex()) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
      code: ExecutionPayloadEnvelopeErrorCode.BUILDER_INDEX_MISMATCH,
      slot: payload.slotNumber,
      root: blockRootHex,
      envelopeBuilderIndex: envelope.builderIndex,
      bidBuilderIndex: payloadInput.getBuilderIndex(),
    });
  }

  const bid = payloadInput.getBid();

  // [REJECT] `payload.prev_randao == bid.prev_randao`
  if (!byteArrayEquals(payload.prevRandao, bid.prevRandao)) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
      code: ExecutionPayloadEnvelopeErrorCode.PREV_RANDAO_MISMATCH,
      slot: payload.slotNumber,
      root: blockRootHex,
      envelopePrevRandao: toRootHex(payload.prevRandao),
      bidPrevRandao: toRootHex(bid.prevRandao),
    });
  }

  // [REJECT] `payload.gas_limit == bid.gas_limit`
  if (BigInt(payload.gasLimit) !== bid.gasLimit) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
      code: ExecutionPayloadEnvelopeErrorCode.GAS_LIMIT_MISMATCH,
      slot: payload.slotNumber,
      root: blockRootHex,
      envelopeGasLimit: payload.gasLimit,
      bidGasLimit: bid.gasLimit,
    });
  }

  // [REJECT] `payload.block_hash == bid.block_hash`
  if (toRootHex(payload.blockHash) !== payloadInput.getBlockHashHex()) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
      code: ExecutionPayloadEnvelopeErrorCode.BLOCK_HASH_MISMATCH,
      slot: payload.slotNumber,
      root: blockRootHex,
      envelopeBlockHash: toRootHex(payload.blockHash),
      bidBlockHash: payloadInput.getBlockHashHex(),
    });
  }

  // [REJECT] `hash_tree_root(envelope.execution_requests) == bid.execution_requests_root`
  const requestsType = chain.config.getPostGloasForkTypes(payload.slotNumber).ExecutionRequests;
  const requestsRoot = requestsType.hashTreeRoot(envelope.executionRequests);
  if (!byteArrayEquals(requestsRoot, bid.executionRequestsRoot)) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
      code: ExecutionPayloadEnvelopeErrorCode.EXECUTION_REQUESTS_ROOT_MISMATCH,
      slot: payload.slotNumber,
      root: blockRootHex,
      envelopeRequestsRoot: toRootHex(requestsRoot),
      bidRequestsRoot: toRootHex(bid.executionRequestsRoot),
    });
  }

  // Execution request and withdrawal count limits are enforced by the SSZ list limits on decode

  // [REJECT] The number of transactions is within the limit implied by the parent payload's gas limit,
  // also checked before deserialization in validateGossipExecutionPayloadEnvelopeSerialized
  const maxTransactionCount = getMaxTransactionCount(chain, block, payloadInput);
  if (BigInt(payload.transactions.length) > maxTransactionCount) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
      code: ExecutionPayloadEnvelopeErrorCode.TOO_MANY_TRANSACTIONS,
      slot: payload.slotNumber,
      root: blockRootHex,
      transactionCount: payload.transactions.length,
      maxTransactionCount: Number(maxTransactionCount),
    });
  }

  // Get the block state to verify the payload against it and the builder's signature.
  const blockState = await chain.regen
    .getState(block.stateRoot, RegenCaller.validateGossipPayloadEnvelope)
    // The anchor state is ahead of its block if the checkpoint epoch started with empty slots
    .catch(() => chain.regen.getClosestHeadState(block));
  if (blockState === null) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.IGNORE, {
      code: ExecutionPayloadEnvelopeErrorCode.UNKNOWN_BLOCK_STATE,
      blockRoot: blockRootHex,
      slot: payload.slotNumber,
    });
  }
  if (!isStatePostGloas(blockState)) {
    throw new Error(`Expected gloas+ state for execution payload envelope validation, got fork=${blockState.forkName}`);
  }

  // [REJECT] `payload.parent_hash == state.latest_block_hash`
  if (!byteArrayEquals(payload.parentHash, blockState.latestBlockHash)) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
      code: ExecutionPayloadEnvelopeErrorCode.PARENT_HASH_MISMATCH,
      slot: payload.slotNumber,
      root: blockRootHex,
      envelopeParentHash: toRootHex(payload.parentHash),
      latestBlockHash: toRootHex(blockState.latestBlockHash),
    });
  }

  // [REJECT] `payload.timestamp == compute_time_at_slot(state.genesis_time, block.slot)`
  const expectedTimestamp = computeTimeAtSlot(chain.config, block.slot, blockState.genesisTime);
  if (payload.timestamp !== expectedTimestamp) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
      code: ExecutionPayloadEnvelopeErrorCode.INCORRECT_TIMESTAMP,
      slot: payload.slotNumber,
      root: blockRootHex,
      envelopeTimestamp: payload.timestamp,
      expectedTimestamp,
    });
  }

  // [REJECT] The payload contains no empty transactions
  // An empty transaction is a deletion in the transactions trie, so trailing empty transactions would not change
  // the block hash. The EL rejects such a payload, as `verify_and_notify_new_payload` does before hashing.
  for (let i = 0; i < payload.transactions.length; i++) {
    if (payload.transactions.getSize(i) === 0) {
      throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
        code: ExecutionPayloadEnvelopeErrorCode.EMPTY_TRANSACTION,
        slot: payload.slotNumber,
        root: blockRootHex,
        transactionIndex: i,
      });
    }
  }

  // [REJECT] `hash_tree_root(payload.withdrawals) == hash_tree_root(state.payload_expected_withdrawals)`
  const withdrawalsRoot = ssz.gloas.Withdrawals.hashTreeRoot(payload.withdrawals);
  const expectedWithdrawalsRoot = ssz.gloas.Withdrawals.hashTreeRoot(blockState.payloadExpectedWithdrawals);
  if (!byteArrayEquals(withdrawalsRoot, expectedWithdrawalsRoot)) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
      code: ExecutionPayloadEnvelopeErrorCode.WITHDRAWALS_MISMATCH,
      slot: payload.slotNumber,
      root: blockRootHex,
      envelopeWithdrawalsRoot: toRootHex(withdrawalsRoot),
      expectedWithdrawalsRoot: toRootHex(expectedWithdrawalsRoot),
    });
  }

  // [REJECT] The payload's block hash is computed correctly
  const timer = chain.metrics?.gossipExecutionPayloadEnvelope.blockHashTime.startTimer();
  const computedBlockHash = computeExecutionBlockHash(
    // Not the fork of the state, which can be ahead of the block
    payloadInput.forkName,
    payload,
    envelope.parentBeaconBlockRoot,
    envelope.executionRequests
  );
  timer?.();
  if (!byteArrayEquals(computedBlockHash, payload.blockHash)) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
      code: ExecutionPayloadEnvelopeErrorCode.INVALID_BLOCK_HASH,
      slot: payload.slotNumber,
      root: blockRootHex,
      blockHash: toRootHex(payload.blockHash),
      computedBlockHash: toRootHex(computedBlockHash),
    });
  }

  // [REJECT] `signed_execution_payload_envelope.signature` is valid as verified
  // by `verify_execution_payload_envelope_signature`.
  const signatureSet = getExecutionPayloadEnvelopeSignatureSet(
    chain.config,
    blockState,
    executionPayloadEnvelope,
    payloadInput.proposerIndex
  );

  if (!(await chain.bls.verifySignatureSets([signatureSet], {verifyOnMainThread: true}))) {
    throw new ExecutionPayloadEnvelopeError(GossipAction.REJECT, {
      code: ExecutionPayloadEnvelopeErrorCode.INVALID_SIGNATURE,
      slot: payload.slotNumber,
      root: blockRootHex,
    });
  }
}

/**
 * The bid's gas limit is only tied to the parent payload by bid gossip, so the bound is the gas limit the
 * EIP-1559 rule allows on top of the parent payload's. The bid is the only bound if that gas limit is unknown.
 */
function getMaxTransactionCount(chain: IBeaconChain, block: ProtoBlock, payloadInput: PayloadEnvelopeInput): bigint {
  const parentGasLimit = block.executionPayloadBlockHash === null ? 0n : BigInt(block.executionPayloadGasLimit);
  const maxGasLimit =
    parentGasLimit === 0n
      ? payloadInput.getBid().gasLimit
      : parentGasLimit + (parentGasLimit / 1024n > 1n ? parentGasLimit / 1024n : 1n) - 1n;
  return maxGasLimit / BigInt(chain.config.MIN_TRANSACTION_GAS);
}
