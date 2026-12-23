import {ProtoBlock} from "@lodestar/fork-choice";
import {PAYLOAD_BUILDER_VERSION, XMSS_DEPOSIT_PREFIX_LENGTH, isForkPostIzar} from "@lodestar/params";
import {
  computeEpochAtSlot,
  createSingleSignatureSetFromComponents,
  getExecutionPayloadBidSigningRoot,
  isActiveBuilder,
  isGasLimitTargetCompatible,
  isStartSlotOfEpoch,
  isStatePostGloas,
} from "@lodestar/state-transition";
import {RootHex, Slot, ValidatorIndex, gloas} from "@lodestar/types";
import {byteArrayEquals, toHex, toRootHex} from "@lodestar/utils";
import {getShufflingDependentRoot} from "../../util/dependentRoot.js";
import {ExecutionPayloadBidError, ExecutionPayloadBidErrorCode, GossipAction} from "../errors/index.js";
import {IBeaconChain} from "../index.js";
import {RegenCaller} from "../regen/index.js";
import {verifyXmssSignatureSet} from "../xmss.js";

/**
 * Check whether a bid builds on one of the paths compatible with the local head branch.
 *
 * Building directly on the parent is allowed for the slot after the head if the head was late or
 * its proposer equivocated, the conditions under which a proposer may re-org the head. At epoch
 * boundaries the parent must also be the predicted proposer head.
 * Otherwise the bid must build on the local head's full or empty payload variant, as selected for its slot.
 */
function isBidCompatibleWithHead(
  chain: IBeaconChain,
  head: ProtoBlock,
  bidSlot: Slot,
  bidParentBlockRoot: RootHex,
  bidParentBlockHash: RootHex
): boolean {
  const buildsOnParentBlock = bidParentBlockRoot === head.parentRoot;
  const buildsOnParentPayload = bidParentBlockHash === head.parentBlockHash;

  if (buildsOnParentBlock && buildsOnParentPayload) {
    const bidSlotOk = head.slot + 1 === bidSlot;
    const headLate = !head.timeliness;
    if (!bidSlotOk || !(headLate || chain.forkChoice.isProposerEquivocation(head))) {
      return false;
    }
    if (!isStartSlotOfEpoch(bidSlot)) {
      return true;
    }
    // Epoch-boundary reorgs are allowed, but only propagate the bid if its parent matches the block
    // we predict a proposer would reorg onto — predictProposerHead returns the strong parent only
    // when the head is weak.
    return chain.predictProposerHead().blockRoot === bidParentBlockRoot;
  }

  if (bidParentBlockRoot !== head.blockRoot) {
    return false;
  }

  const buildsOnHeadPayload = bidParentBlockHash === head.executionPayloadBlockHash;

  if (chain.forkChoice.shouldBuildOnFull(head, bidSlot)) {
    return buildsOnHeadPayload;
  }

  return buildsOnParentPayload;
}

export async function validateGossipExecutionPayloadBid(
  chain: IBeaconChain,
  signedExecutionPayloadBid: gloas.SignedExecutionPayloadBid
): Promise<{proposerIndex: ValidatorIndex}> {
  return validateExecutionPayloadBid(chain, signedExecutionPayloadBid);
}

async function validateExecutionPayloadBid(
  chain: IBeaconChain,
  signedExecutionPayloadBid: gloas.SignedExecutionPayloadBid
): Promise<{proposerIndex: ValidatorIndex}> {
  const bid = signedExecutionPayloadBid.message;
  const bidParentBlockRoot = toRootHex(bid.parentBlockRoot);
  const bidParentBlockHash = toRootHex(bid.parentBlockHash);

  // [REJECT] `bid.execution_payment` is zero.
  if (bid.executionPayment !== 0n) {
    throw new ExecutionPayloadBidError(GossipAction.REJECT, {
      code: ExecutionPayloadBidErrorCode.NON_ZERO_EXECUTION_PAYMENT,
      builderIndex: bid.builderIndex,
      executionPayment: bid.executionPayment,
    });
  }

  // [REJECT] The bid's block hash is not equal to its parent block hash -- i.e.
  // `bid.block_hash != bid.parent_block_hash`.
  if (byteArrayEquals(bid.blockHash, bid.parentBlockHash)) {
    throw new ExecutionPayloadBidError(GossipAction.REJECT, {
      code: ExecutionPayloadBidErrorCode.BLOCK_HASH_EQUALS_PARENT_BLOCK_HASH,
      blockHash: toRootHex(bid.blockHash),
    });
  }

  // [REJECT] The length of KZG commitments is less than or equal to the limitation defined in the
  // consensus layer -- i.e. validate that
  // `len(bid.blob_kzg_commitments) <= get_blob_parameters(compute_epoch_at_slot(bid.slot)).max_blobs_per_block`.
  const blobKzgCommitmentsLen = bid.blobKzgCommitments.length;
  const maxBlobsPerBlock = chain.config.getMaxBlobsPerBlock(computeEpochAtSlot(bid.slot));
  if (blobKzgCommitmentsLen > maxBlobsPerBlock) {
    throw new ExecutionPayloadBidError(GossipAction.REJECT, {
      code: ExecutionPayloadBidErrorCode.TOO_MANY_KZG_COMMITMENTS,
      blobKzgCommitmentsLen,
      commitmentLimit: maxBlobsPerBlock,
    });
  }

  // [IGNORE] `bid.slot` is the current slot, or the next slot (`bid.slot - 1` is current), allowing for `MAXIMUM_GOSSIP_CLOCK_DISPARITY`.
  if (
    !chain.clock.isCurrentSlotGivenGossipDisparity(bid.slot) &&
    !chain.clock.isCurrentSlotGivenGossipDisparity(bid.slot - 1)
  ) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.INVALID_SLOT,
      builderIndex: bid.builderIndex,
      slot: bid.slot,
    });
  }

  // [IGNORE] The bid is received after the payload attestation deadline of `bid.slot - 1`
  if (
    chain.clock.msFromSlot(bid.slot - 1) <
    chain.config.getPayloadAttestationDueMs(chain.config.getForkName(bid.slot - 1))
  ) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.BEFORE_PAYLOAD_ATTESTATION_DEADLINE,
      builderIndex: bid.builderIndex,
      slot: bid.slot,
    });
  }

  // [IGNORE] The bid is compatible with the current head branch.
  const head = chain.forkChoice.getHead();
  if (!isBidCompatibleWithHead(chain, head, bid.slot, bidParentBlockRoot, bidParentBlockHash)) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.INCOMPATIBLE_WITH_HEAD,
      slot: bid.slot,
      parentBlockRoot: bidParentBlockRoot,
      parentBlockHash: bidParentBlockHash,
      headBlockRoot: head.blockRoot,
    });
  }

  // [IGNORE] The builder has not reached its bid limit, checked against the limit of its last valid bid.
  // Bids for the same slot and parent root are validated against the same state, so bids past the
  // limit can be dropped before state regeneration and the other expensive validation steps.
  const seenBids = chain.seenExecutionPayloadBids.get(
    bid.slot,
    bid.builderIndex,
    bidParentBlockHash,
    bidParentBlockRoot
  );
  if (seenBids !== undefined && seenBids.count >= seenBids.limit) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.BID_LIMIT_REACHED,
      builderIndex: bid.builderIndex,
      slot: bid.slot,
      parentBlockRoot: bidParentBlockRoot,
      parentBlockHash: bidParentBlockHash,
      bidLimit: seenBids.limit,
    });
  }

  // [IGNORE] Non-spec: the builder is not banned by the builder circuit breaker.
  if (chain.builderCircuitBreaker.isBuilderBanned(bid.builderIndex, bid.slot)) {
    // Also counts a bid a builder publishes through the beacon API of this node, which runs this validation
    chain.metrics?.builderCircuitBreaker.filteredBids.inc({source: "gossip"});
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.BUILDER_BANNED,
      builderIndex: bid.builderIndex,
      slot: bid.slot,
    });
  }

  // [IGNORE] this bid is the highest value bid seen for the tuple
  // `(bid.slot, bid.parent_block_hash, bid.parent_block_root)`.
  const highestValue = chain.seenExecutionPayloadBids.getHighestValue(bid.slot, bidParentBlockHash, bidParentBlockRoot);
  if (highestValue !== undefined && bid.value <= highestValue) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.BID_TOO_LOW,
      bidValue: bid.value,
      currentHighestBid: highestValue,
    });
  }

  // [IGNORE] `bid.parent_block_root` is the hash tree root of a known beacon block in fork choice.
  // Moved earlier than the spec ordering so we can derive the proposer dependent root for the
  // proposer-preferences lookup below from a known fork-choice block.
  const parentBlock = chain.forkChoice.getBlockHexDefaultStatus(bidParentBlockRoot);
  if (parentBlock === null) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.UNKNOWN_BLOCK_ROOT,
      parentBlockRoot: bidParentBlockRoot,
    });
  }

  // [REJECT] The bid is for a higher slot than its parent block -- i.e.
  // validate that `bid.slot` is greater than the slot of the block with root
  // `bid.parent_block_root`.
  if (bid.slot <= parentBlock.slot) {
    throw new ExecutionPayloadBidError(GossipAction.REJECT, {
      code: ExecutionPayloadBidErrorCode.NOT_LATER_THAN_PARENT,
      parentSlot: parentBlock.slot,
      slot: bid.slot,
    });
  }

  // [IGNORE] A `SignedProposerPreferences` matching `bid.slot` and the bid's branch has been
  // seen — i.e. `proposal_slot == bid.slot` AND `dependent_root ==
  // get_proposer_dependent_root(parent_state, compute_epoch_at_slot(bid.slot))`.
  const bidEpoch = computeEpochAtSlot(bid.slot);
  // gloas is always post-Fulu, so `get_proposer_dependent_root` is the post-Fulu (deterministic
  // proposer lookahead) form `block_root_at(start_slot(epoch - MIN_SEED_LOOKAHEAD) - 1)` with
  // `MIN_SEED_LOOKAHEAD == 1` — identical to the attester-shuffling dependent root for the same
  // epoch (both 1-epoch lookahead), hence `getShufflingDependentRoot`. `null` on a
  // unknown/finalized-pruned ancestor or genesis edge → degrade to IGNORE below instead of
  // letting a raw `ForkChoiceError` escape the `GossipActionError` contract.
  const dependentRootHex = (() => {
    try {
      return getShufflingDependentRoot(
        chain.config,
        chain.forkChoice,
        bidEpoch,
        computeEpochAtSlot(parentBlock.slot),
        parentBlock
      );
    } catch {
      return null;
    }
  })();

  if (dependentRootHex === null) {
    // Could not derive the dependent root for this branch (unknown/finalized-pruned ancestor,
    // genesis edge, etc.) → definitionally no matching `SignedProposerPreferences`.
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.NO_MATCHING_PROPOSER_PREFERENCES,
      slot: bid.slot,
      parentBlockRoot: bidParentBlockRoot,
      dependentRoot: "unknown",
    });
  }

  const proposerPreferences = chain.proposerPreferencesPool.get(bid.slot, dependentRootHex);
  if (proposerPreferences === null) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.NO_MATCHING_PROPOSER_PREFERENCES,
      slot: bid.slot,
      parentBlockRoot: bidParentBlockRoot,
      dependentRoot: dependentRootHex,
    });
  }

  // Use the bid's parent branch state for builder checks
  const state = await chain.regen
    .getBlockSlotState(parentBlock, bid.slot, {dontTransferCache: true}, RegenCaller.validateGossipExecutionPayloadBid)
    .catch(() => {
      throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
        code: ExecutionPayloadBidErrorCode.UNKNOWN_BLOCK_ROOT,
        parentBlockRoot: bidParentBlockRoot,
      });
    });

  if (!isStatePostGloas(state)) {
    throw new Error(`Expected gloas+ state for execution payload bid validation, got fork=${state.forkName}`);
  }

  // [REJECT] `bid.builder_index` is within bounds -- i.e. `bid.builder_index < len(state.builders)`.
  // `state.getBuilder` returns a lazy SSZ `getReadonly` view that is not bounds-checked eagerly; an
  // out-of-range index only throws (`LeafNode has no right node`) on deferred field access (e.g. inside
  // `isActiveBuilder`), escaping a try/catch around `getBuilder`. Check the length explicitly instead.
  if (bid.builderIndex >= state.getBuildersLength()) {
    throw new ExecutionPayloadBidError(GossipAction.REJECT, {
      code: ExecutionPayloadBidErrorCode.BUILDER_NOT_ELIGIBLE,
      builderIndex: bid.builderIndex,
    });
  }

  // [REJECT] `bid.builder_index` is a valid/active builder index -- i.e.
  // `is_active_builder(state, bid.builder_index)` returns `True`.
  const builder = state.getBuilder(bid.builderIndex);
  if (!isActiveBuilder(builder, state.finalizedCheckpoint.epoch)) {
    throw new ExecutionPayloadBidError(GossipAction.REJECT, {
      code: ExecutionPayloadBidErrorCode.BUILDER_NOT_ELIGIBLE,
      builderIndex: bid.builderIndex,
    });
  }

  // [REJECT] The builder version is `PAYLOAD_BUILDER_VERSION` -- i.e.
  // `state.builders[bid.builder_index].version == PAYLOAD_BUILDER_VERSION`.
  if (builder.version !== PAYLOAD_BUILDER_VERSION) {
    throw new ExecutionPayloadBidError(GossipAction.REJECT, {
      code: ExecutionPayloadBidErrorCode.INVALID_BUILDER_VERSION,
      builderIndex: bid.builderIndex,
      version: builder.version,
      expectedVersion: PAYLOAD_BUILDER_VERSION,
    });
  }

  // [IGNORE] `bid.fee_recipient == proposer_preferences.fee_recipient`.
  if (!byteArrayEquals(bid.feeRecipient, proposerPreferences.message.feeRecipient)) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.PROPOSER_PREFERENCES_FEE_RECIPIENT_MISMATCH,
      builderIndex: bid.builderIndex,
      bidFeeRecipient: toHex(bid.feeRecipient),
      expectedFeeRecipient: toHex(proposerPreferences.message.feeRecipient),
    });
  }

  // [IGNORE] `bid.parent_block_hash` is the block hash of a known execution payload in fork
  // choice. Looks up the variant of `bid.parent_block_root` whose payload hash matches
  // `bid.parent_block_hash` — works for both FULL parents (FULL variant carries the delivered
  // payload's hash) and EMPTY parents (EMPTY/PENDING variants carry the inherited parent
  // payload's hash, since the new block doesn't have its own payload). Variant carries the
  // executed payload's gas_limit, which we use as `parent_gas_limit` below.
  const parentPayloadVariant = chain.forkChoice.getBlockHexAndBlockHash(bidParentBlockRoot, bidParentBlockHash);
  if (parentPayloadVariant === null || parentPayloadVariant.executionPayloadBlockHash === null) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.UNKNOWN_PARENT_BLOCK_HASH,
      parentBlockHash: bidParentBlockHash,
    });
  }

  // [IGNORE] `is_gas_limit_target_compatible(parent_gas_limit, bid.gas_limit, target_gas_limit)`,
  // where `parent_gas_limit` is the `gas_limit` of the parent execution payload and
  // `target_gas_limit` is `proposer_preferences.target_gas_limit`.
  const bidGasLimit = bid.gasLimit;
  const parentGasLimit = BigInt(parentPayloadVariant.executionPayloadGasLimit);
  const targetGasLimit = proposerPreferences.message.targetGasLimit;
  if (!isGasLimitTargetCompatible(parentGasLimit, bidGasLimit, targetGasLimit)) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.PROPOSER_PREFERENCES_GAS_LIMIT_MISMATCH,
      builderIndex: bid.builderIndex,
      bidGasLimit,
      parentGasLimit,
      targetGasLimit,
    });
  }

  // [IGNORE] The builder has not reached its bid limit for the tuple
  // `(bid.slot, bid.parent_block_hash, bid.parent_block_root)` -- i.e. one bid per ETH of builder balance
  // not owed in pending withdrawals, `get_builder_bid_limit(state, bid.builder_index)`.
  const bidLimit = state.getBuilderBidLimit(bid.builderIndex);
  if (
    (chain.seenExecutionPayloadBids.get(bid.slot, bid.builderIndex, bidParentBlockHash, bidParentBlockRoot)?.count ??
      0) >= bidLimit
  ) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.BID_LIMIT_REACHED,
      builderIndex: bid.builderIndex,
      slot: bid.slot,
      parentBlockRoot: bidParentBlockRoot,
      parentBlockHash: bidParentBlockHash,
      bidLimit,
    });
  }

  // [IGNORE] `bid.value` is less or equal than the builder's excess balance --
  // i.e. `can_builder_cover_bid(state, builder_index, amount)` returns `True`.
  if (!state.canBuilderCoverBid(bid.builderIndex, bid.value)) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.BID_TOO_HIGH,
      bidValue: bid.value,
      builderBalance: builder.balance,
    });
  }

  // [IGNORE] The builder can also cover the payment of a full parent older than the previous epoch.
  // Its payment entry was evicted, so the state does not count it until the parent payload is applied.
  const parentBid = state.latestExecutionPayloadBid;
  if (
    byteArrayEquals(bid.parentBlockHash, parentBid.blockHash) &&
    bid.builderIndex === parentBid.builderIndex &&
    computeEpochAtSlot(parentBlock.slot) < bidEpoch - 1 &&
    !state.canBuilderCoverBid(bid.builderIndex, bid.value + parentBid.value)
  ) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.BID_TOO_HIGH_WITH_PARENT_PAYMENT,
      bidValue: bid.value,
      parentBidValue: parentBid.value,
      builderBalance: builder.balance,
    });
  }

  // [REJECT] `bid.prev_randao` is the correct RANDAO mix -- i.e. validate that
  // `bid.prev_randao == get_randao_mix(parent_state, get_current_epoch(parent_state))`.
  const randaoMix = state.getRandaoMix(computeEpochAtSlot(state.slot));
  if (!byteArrayEquals(bid.prevRandao, randaoMix)) {
    throw new ExecutionPayloadBidError(GossipAction.REJECT, {
      code: ExecutionPayloadBidErrorCode.INVALID_PREV_RANDAO,
      builderIndex: bid.builderIndex,
      bidPrevRandao: toHex(bid.prevRandao),
      expectedPrevRandao: toHex(randaoMix),
    });
  }

  const isIzarBid = isForkPostIzar(state.forkName);

  // [IGNORE] The parent's payload does not try to exit the builder
  if (byteArrayEquals(bid.parentBlockHash, state.latestExecutionPayloadBid.blockHash)) {
    const requests = await chain
      .getParentExecutionRequests(parentBlock.slot, parentBlock.blockRoot, bid.slot)
      .catch(() => {
        throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
          code: ExecutionPayloadBidErrorCode.UNKNOWN_PARENT_BLOCK_HASH,
          parentBlockHash: bidParentBlockHash,
        });
      });
    if (
      requests.builderExits.some(
        (request) =>
          // [Modified in PQ:EIP8530] a request names the leanXMSS key of a builder behind a zero prefix
          byteArrayEquals(
            isIzarBid ? request.pubkey.subarray(XMSS_DEPOSIT_PREFIX_LENGTH) : request.pubkey,
            builder.pubkey
          ) && byteArrayEquals(request.sourceAddress, builder.executionAddress)
      )
    ) {
      throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
        code: ExecutionPayloadBidErrorCode.BUILDER_MAY_EXIT,
        builderIndex: bid.builderIndex,
        parentBlockRoot: bidParentBlockRoot,
      });
    }
  }

  // [REJECT] `signed_execution_payload_bid.signature` is valid with respect to the `bid.builder_index`.
  const signatureSet = createSingleSignatureSetFromComponents(
    builder.pubkey,
    getExecutionPayloadBidSigningRoot(chain.config, bid),
    signedExecutionPayloadBid.signature
  );

  // [Modified in PQ:EIP8530] Izar builders sign with leanXMSS keys
  const isValid = isIzarBid
    ? verifyXmssSignatureSet(chain.pubkeyCache, signatureSet)
    : await chain.bls.verifySignatureSets([signatureSet]);
  if (!isValid) {
    throw new ExecutionPayloadBidError(GossipAction.REJECT, {
      code: ExecutionPayloadBidErrorCode.INVALID_SIGNATURE,
      builderIndex: bid.builderIndex,
      slot: bid.slot,
    });
  }

  // Repeat the bid limit check after the awaited signature verification to prevent concurrent bids
  // for the same builder and tuple from all passing validation.
  if (
    (chain.seenExecutionPayloadBids.get(bid.slot, bid.builderIndex, bidParentBlockHash, bidParentBlockRoot)?.count ??
      0) >= bidLimit
  ) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.BID_LIMIT_REACHED,
      builderIndex: bid.builderIndex,
      slot: bid.slot,
      parentBlockRoot: bidParentBlockRoot,
      parentBlockHash: bidParentBlockHash,
      bidLimit,
    });
  }

  // Repeat the ban check, the builder may have been banned during the awaited signature verification.
  if (chain.builderCircuitBreaker.isBuilderBanned(bid.builderIndex, bid.slot)) {
    chain.metrics?.builderCircuitBreaker.filteredBids.inc({source: "gossip"});
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.BUILDER_BANNED,
      builderIndex: bid.builderIndex,
      slot: bid.slot,
    });
  }

  // Repeat the highest value check, a concurrent bid for the same tuple may have raised it during the awaited
  // signature verification. Checking and recording it without an await in between keeps the two atomic.
  const latestHighestValue = chain.seenExecutionPayloadBids.getHighestValue(
    bid.slot,
    bidParentBlockHash,
    bidParentBlockRoot
  );
  if (latestHighestValue !== undefined && bid.value <= latestHighestValue) {
    throw new ExecutionPayloadBidError(GossipAction.IGNORE, {
      code: ExecutionPayloadBidErrorCode.BID_TOO_LOW,
      bidValue: bid.value,
      currentHighestBid: latestHighestValue,
    });
  }

  // Valid
  chain.seenExecutionPayloadBids.add(
    bid.slot,
    bid.builderIndex,
    bidParentBlockHash,
    bidParentBlockRoot,
    bidLimit,
    bid.value
  );

  return {proposerIndex: proposerPreferences.message.validatorIndex};
}
