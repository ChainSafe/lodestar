import {ChainForkConfig} from "@lodestar/config";
import {ExecutionStatus} from "@lodestar/fork-choice";
import {
  ForkAll,
  ForkName,
  ForkPostIzar,
  MAX_ATTESTATION_SIGNATURES_PER_BLOCK,
  MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK,
  MIN_SEED_LOOKAHEAD,
  isForkPostBellatrix,
  isForkPostDeneb,
  isForkPostGloas,
  isForkPostIzar,
} from "@lodestar/params";
import {
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  computeTimeAtSlot,
  getBlockProposerSignatureSet,
  isExecutionBlockBodyType,
  isIzarUpgradeEpoch,
  isStatePostBellatrix,
  isStatePostGloas,
  signedBlockToSignedHeader,
} from "@lodestar/state-transition";
import {
  BeaconBlock,
  BeaconBlockBody,
  RootHex,
  SignedBeaconBlock,
  deneb,
  gloas,
  isGloasBeaconBlock,
  ssz,
} from "@lodestar/types";
import {byteArrayEquals, sleep, toRootHex} from "@lodestar/utils";
import {BlockErrorCode, BlockGossipError, GossipAction} from "../errors/index.js";
import {IBeaconChain} from "../interface.js";
import {attesterSlashingsDisabledAtSlot} from "../opPools/utils.js";
import {RegenCaller} from "../regen/index.js";
import {hasValidatorPubkey, isXmssPubkeyNotLoaded, needsNonHeadIzarUpgrade, verifyXmssSignatureSet} from "../xmss.js";

export type GossipBlockValidationResult = {
  /** Number of skipped slots between the block and its parent (blockSlot - parentSlot - 1) */
  skippedSlots: number;
};

export async function validateGossipBlock(
  config: ChainForkConfig,
  chain: IBeaconChain,
  signedBlock: SignedBeaconBlock<ForkAll>,
  fork: ForkName
): Promise<GossipBlockValidationResult> {
  const block = signedBlock.message;
  const blockSlot = block.slot;
  const blockEpoch = computeEpochAtSlot(blockSlot);

  // [REJECT] The block contains no attester slashings
  if (
    chain.opts.rejectAttesterSlashings !== false &&
    block.body.attesterSlashings.length > 0 &&
    attesterSlashingsDisabledAtSlot(chain.config, blockSlot)
  ) {
    throw new BlockGossipError(GossipAction.REJECT, {code: BlockErrorCode.ATTESTER_SLASHINGS_DISABLED});
  }

  // [IGNORE] The block is not from a future slot (with a MAXIMUM_GOSSIP_CLOCK_DISPARITY allowance) -- i.e.validate
  // that signed_beacon_block.message.slot <= current_slot (a client MAY queue future blocks for processing at the
  // appropriate slot).
  const currentSlotWithGossipDisparity = chain.clock.currentSlotWithGossipDisparity;
  if (currentSlotWithGossipDisparity < blockSlot) {
    throw new BlockGossipError(GossipAction.IGNORE, {
      code: BlockErrorCode.FUTURE_SLOT,
      currentSlot: currentSlotWithGossipDisparity,
      blockSlot,
    });
  }

  // [IGNORE] The block is from a slot greater than the latest finalized slot -- i.e. validate that
  // signed_beacon_block.message.slot > compute_start_slot_at_epoch(state.finalized_checkpoint.epoch)
  const finalizedCheckpoint = chain.forkChoice.getFinalizedCheckpoint();
  const finalizedSlot = computeStartSlotAtEpoch(finalizedCheckpoint.epoch);
  if (blockSlot <= finalizedSlot) {
    throw new BlockGossipError(GossipAction.IGNORE, {
      code: BlockErrorCode.WOULD_REVERT_FINALIZED_SLOT,
      blockSlot,
      finalizedSlot,
    });
  }

  // Check if the block is already known. We know it is post-finalization, so it is sufficient to check the fork choice.
  //
  // In normal operation this isn't necessary, however it is useful immediately after a
  // reboot if the `observed_block_producers` cache is empty. In that case, without this
  // check, we will load the parent and state from disk only to find out later that we
  // already know this block.
  // A block's hash tree root is identical to its header's, so the root is derived from the header
  // which is also used as potential equivocation evidence
  const signedBlockHeader = signedBlockToSignedHeader(config, signedBlock);
  const blockRoot = toRootHex(ssz.phase0.BeaconBlockHeader.hashTreeRoot(signedBlockHeader.message));
  if (chain.forkChoice.getBlockHexDefaultStatus(blockRoot) !== null) {
    throw new BlockGossipError(GossipAction.IGNORE, {code: BlockErrorCode.ALREADY_KNOWN, root: blockRoot});
  }

  // No need to check for badBlock
  // Gossip de-duplicates messages so we shouldn't be able to receive a bad block twice

  // [IGNORE] The block is the first block with valid signature received for the proposer for the slot, signed_beacon_block.message.slot.
  const proposerIndex = block.proposerIndex;
  if (chain.seenBlockProposers.isKnown(blockSlot, proposerIndex)) {
    if (chain.seenBlockProposers.isRepeatProposal(blockSlot, proposerIndex, blockRoot)) {
      if (chain.seenBlockProposers.hasBlockRoot(blockSlot, proposerIndex, blockRoot)) {
        // The root is known with a verified signature, e.g. from the header of a data column sidecar, and a valid
        // BLS signature of the same message by the same proposer is unique. An XMSS signature is not, each leaf of the
        // key gives another one
        if (
          !isForkPostIzar(fork) &&
          !chain.seenBlockProposers.hasBlockSignature(blockSlot, proposerIndex, blockRoot, signedBlock.signature)
        ) {
          throw new BlockGossipError(GossipAction.REJECT, {
            code: BlockErrorCode.PROPOSAL_SIGNATURE_INVALID,
            slot: blockSlot,
            root: blockRoot,
          });
        }
      } else if (!chain.seenBlockProposers.isEquivocating(blockSlot, proposerIndex)) {
        await verifyBlockProposerSignature(chain, signedBlock, blockRoot, {verifyOnMainThread: false});
        chain.seenBlockProposers.observeBlockRoot(blockSlot, proposerIndex, blockRoot, signedBlockHeader);
      }
      throw new BlockGossipError(GossipAction.IGNORE, {
        code: BlockErrorCode.REPEAT_PROPOSAL,
        proposerIndex,
        root: blockRoot,
      });
    }
    throw new BlockGossipError(GossipAction.IGNORE, {code: BlockErrorCode.ALREADY_KNOWN, root: blockRoot});
  }

  // [REJECT] The block's signature counts are within the limits
  if (isForkPostIzar(fork) && !hasValidSignatureCounts((block as BeaconBlock<ForkPostIzar>).body)) {
    throw new BlockGossipError(GossipAction.REJECT, {
      code: BlockErrorCode.TOO_MANY_SIGNATURES,
      slot: blockSlot,
      root: blockRoot,
    });
  }

  // [REJECT] Each attestation has one signature for each set aggregation bit, and each attester slashing has one
  // signature for each attesting index
  if (isForkPostIzar(fork) && !hasOneSignaturePerAttester((block as BeaconBlock<ForkPostIzar>).body)) {
    throw new BlockGossipError(GossipAction.REJECT, {
      code: BlockErrorCode.WRONG_SIGNATURE_COUNT,
      slot: blockSlot,
      root: blockRoot,
    });
  }

  // [REJECT] The current finalized_checkpoint is an ancestor of block -- i.e.
  // get_ancestor(store, block.parent_root, compute_start_slot_at_epoch(store.finalized_checkpoint.epoch)) == store.finalized_checkpoint.root
  const parentRoot = toRootHex(block.parentRoot);
  const parentBlock = chain.forkChoice.getBlockHexDefaultStatus(parentRoot);
  if (parentBlock === null) {
    // If fork choice does *not* consider the parent to be a descendant of the finalized block,
    // then there are two more cases:
    //
    // 1. Fork choice still holds the parent. Because it is *not* in our post-finalization DAG,
    //    the parent is either pre-finalization or conflicting with finalization, so the
    //    finalized checkpoint is not an ancestor of the block: REJECT.
    // 2. The parent is unknown to us, we probably want to download it since it might actually
    //    descend from the finalized root.
    // Blocks that fork choice has already pruned fall into case (2), as the `db.block` database
    // does not keep non-descendants of the finalized block either.
    if (chain.forkChoice.hasBlockHexUnsafe(parentRoot)) {
      throw new BlockGossipError(GossipAction.REJECT, {code: BlockErrorCode.NOT_FINALIZED_DESCENDANT, parentRoot});
    }
    throw new BlockGossipError(GossipAction.IGNORE, {code: BlockErrorCode.PARENT_BLOCK_UNKNOWN, parentRoot});
  }

  // [IGNORE] The block's parent (defined by `block.parent_root`) passes all validation
  // (including execution node verification of the `block.body.execution_payload`)
  if (isForkPostBellatrix(fork) && parentBlock.executionStatus === ExecutionStatus.Invalid) {
    throw new BlockGossipError(GossipAction.IGNORE, {
      code: BlockErrorCode.PARENT_EXECUTION_INVALID,
      parentRoot,
    });
  }

  // [IGNORE] The block's parent execution payload (defined by bid.parent_block_hash) has been seen
  // (via gossip or non-gossip sources) (a client MAY queue blocks for processing once the parent payload is retrieved).
  if (isGloasBeaconBlock(block)) {
    const {parentBlockHash} = block.body.signedExecutionPayloadBid.message;
    const parentBlockHashHex = toRootHex(parentBlockHash);
    const parentPayloadBlock = chain.forkChoice.getBlockHexAndBlockHash(parentRoot, parentBlockHashHex);
    if (parentPayloadBlock === null) {
      // [REJECT] If the parent is not full, the bid builds on the parent's execution head.
      // Only the payload of the parent's own bid can still arrive, and a pre-Gloas parent already carries its payload.
      // The signature is not verified yet, only use a cached state and never replay blocks for this check
      const parentState = chain.regen.getStateSync(parentBlock.stateRoot);
      const isParentPayloadPending =
        parentState === null ||
        (isStatePostGloas(parentState) &&
          byteArrayEquals(parentState.latestExecutionPayloadBid.blockHash, parentBlockHash));
      if (!isParentPayloadPending) {
        throw new BlockGossipError(GossipAction.REJECT, {
          code: BlockErrorCode.BID_PARENT_BLOCK_HASH_MISMATCH,
          parentRoot,
          parentBlockHash: parentBlockHashHex,
        });
      }
      throw new BlockGossipError(GossipAction.IGNORE, {
        code: BlockErrorCode.PARENT_PAYLOAD_UNKNOWN,
        parentRoot,
        parentBlockHash: parentBlockHashHex,
      });
    }
    // [IGNORE] The block's parent passed validation but the payload it builds on is invalid
    if (parentPayloadBlock.executionStatus === ExecutionStatus.Invalid) {
      throw new BlockGossipError(GossipAction.IGNORE, {
        code: BlockErrorCode.PARENT_EXECUTION_INVALID,
        parentRoot,
      });
    }
  }

  // [REJECT] The block is from a higher slot than its parent.
  if (parentBlock.slot >= blockSlot) {
    throw new BlockGossipError(GossipAction.REJECT, {
      code: BlockErrorCode.NOT_LATER_THAN_PARENT,
      slot: blockSlot,
      root: blockRoot,
      parentSlot: parentBlock.slot,
    });
  }

  // Number of skipped slots between block and parent (non-spec). Previously this gated blocks via
  // maxSkipSlots; now the caller only observes it so legitimate post-skip blocks are no longer ignored.
  const skippedSlots = blockSlot - parentBlock.slot - 1;

  // [REJECT] The length of KZG commitments is less than or equal to the limitation defined in Consensus Layer -- i.e. validate that len(body.signed_beacon_block.message.blob_kzg_commitments) <= MAX_BLOBS_PER_BLOCK
  if (isForkPostDeneb(fork) && !isForkPostGloas(fork)) {
    const blobKzgCommitmentsLen = (block as deneb.BeaconBlock).body.blobKzgCommitments.length;
    const maxBlobsPerBlock = config.getMaxBlobsPerBlock(blockEpoch);
    if (blobKzgCommitmentsLen > maxBlobsPerBlock) {
      throw new BlockGossipError(GossipAction.REJECT, {
        code: BlockErrorCode.TOO_MANY_KZG_COMMITMENTS,
        slot: blockSlot,
        root: blockRoot,
        blobKzgCommitmentsLen,
        commitmentLimit: maxBlobsPerBlock,
      });
    }
  }

  if (isForkPostGloas(fork)) {
    const body = (block as gloas.BeaconBlock).body;
    const bid = body.signedExecutionPayloadBid.message;

    // [REJECT] The length of KZG commitments is less than or equal to the limitation defined in Consensus Layer
    // -- i.e. validate that len(bid.blob_kzg_commitments) <= max_blobs_per_block
    const blobKzgCommitmentsLen = bid.blobKzgCommitments.length;
    const maxBlobsPerBlock = config.getMaxBlobsPerBlock(blockEpoch);
    if (blobKzgCommitmentsLen > maxBlobsPerBlock) {
      throw new BlockGossipError(GossipAction.REJECT, {
        code: BlockErrorCode.TOO_MANY_KZG_COMMITMENTS,
        slot: blockSlot,
        root: blockRoot,
        blobKzgCommitmentsLen,
        commitmentLimit: maxBlobsPerBlock,
      });
    }

    // [REJECT] The bid's parent (defined by bid.parent_block_root) equals the block's parent (defined by block.parent_root)
    if (!byteArrayEquals(bid.parentBlockRoot, block.parentRoot)) {
      throw new BlockGossipError(GossipAction.REJECT, {
        code: BlockErrorCode.BID_PARENT_ROOT_MISMATCH,
        slot: blockSlot,
        root: blockRoot,
        bidParentRoot: toRootHex(bid.parentBlockRoot),
        blockParentRoot: parentRoot,
      });
    }

    // TODO GLOAS: [REJECT] The block's execution payload parent (defined by bid.parent_block_hash) passes all validation
    // This requires execution engine integration to verify the parent block hash
  }

  // For gossip forwarding we only need the state to check the block's proposer index.
  // If the state cannot be regenerated we throw an IGNORE (whereas the spec says we should REJECT for the
  // finalized-ancestor scenario, which is already guarded by the parentBlock lookup above).
  // this is something we should change this in the future to make the code airtight to the spec.
  // [IGNORE] The block's parent (defined by block.parent_root) has been seen (via both gossip and non-gossip sources) (a client MAY queue blocks for processing once the parent block is retrieved).
  // [REJECT] The block's parent (defined by block.parent_root) passes validation.
  const parentEpoch = computeEpochAtSlot(parentBlock.slot);
  // The Izar upgrade redraws the proposers of its epoch, only a state of that epoch knows them
  const canUseParentState =
    blockEpoch - parentEpoch <= MIN_SEED_LOOKAHEAD &&
    !(isIzarUpgradeEpoch(config, blockEpoch) && parentEpoch < blockEpoch);

  // Do not regenerate the validation state for a block without a valid signature, except for the Izar upgrade of the head
  const needsIzarUpgrade = blockEpoch >= config.IZAR_FORK_EPOCH && parentEpoch < config.IZAR_FORK_EPOCH;
  if (
    needsIzarUpgrade
      ? needsNonHeadIzarUpgrade(chain, blockEpoch, parentBlock)
      : !canUseParentState || chain.regen.getStateSync(parentBlock.stateRoot) === null
  ) {
    if (!hasValidatorPubkey(chain.pubkeyCache, proposerIndex)) {
      throw new BlockGossipError(GossipAction.REJECT, {
        code: BlockErrorCode.UNKNOWN_PROPOSER,
        slot: blockSlot,
        root: blockRoot,
        proposerIndex,
      });
    }
    if (isXmssPubkeyNotLoaded(chain.pubkeyCache, fork, proposerIndex)) {
      throw new BlockGossipError(GossipAction.IGNORE, {
        code: BlockErrorCode.PROPOSER_PUBKEY_NOT_LOADED,
        slot: blockSlot,
        root: blockRoot,
        proposerIndex,
      });
    }
    await verifyBlockProposerSignature(chain, signedBlock, blockRoot);
  }

  const getValidationState = async () => {
    const getPreState = () =>
      chain.regen.getPreState(block, {dontTransferCache: true}, RegenCaller.validateGossipBlock);
    if (canUseParentState) {
      try {
        const parentState = await chain.regen.getState(parentBlock.stateRoot, RegenCaller.validateGossipBlock);
        chain.metrics?.gossipBlock.preStateSource.inc({source: "parentState"});
        return parentState;
      } catch {
        // if parent state is not in memory, we fall back to disk reload / dial-forward
        chain.metrics?.gossipBlock.preStateSource.inc({source: "fallbackPreState"});
        chain.logger.debug("Parent state not in memory, falling back to getPreState for gossip block validation", {
          slot: blockSlot,
          root: blockRoot,
          parentSlot: parentBlock.slot,
          parentRoot,
        });
        return getPreState();
      }
    }
    // parent is >1 epoch behind (deep skip) → beyond proposer-lookahead range, must dial forward
    chain.metrics?.gossipBlock.preStateSource.inc({source: "preState"});
    chain.logger.debug("Cannot use parent state for gossip block validation, dialing forward via getPreState", {
      slot: blockSlot,
      root: blockRoot,
      parentSlot: parentBlock.slot,
      parentRoot,
    });
    return getPreState();
  };

  const state = await getValidationState().catch(() => {
    throw new BlockGossipError(GossipAction.IGNORE, {code: BlockErrorCode.PARENT_BLOCK_UNKNOWN, parentRoot});
  });

  // in forky condition, make sure to populate ShufflingCache with regened state
  chain.shufflingCache.processState(state);

  // [REJECT] The block's execution payload timestamp is correct with respect to the slot
  // -- i.e. execution_payload.timestamp == compute_timestamp_at_slot(state, block.slot).
  if (isForkPostBellatrix(fork) && !isForkPostGloas(fork)) {
    if (!isExecutionBlockBodyType(block.body)) throw Error("Not execution block body type");
    const executionPayload = block.body.executionPayload;
    if (isStatePostBellatrix(state) && state.isExecutionStateType && state.isExecutionEnabled(block as BeaconBlock)) {
      const expectedTimestamp = computeTimeAtSlot(config, blockSlot, chain.genesisTime);
      if (executionPayload.timestamp !== computeTimeAtSlot(config, blockSlot, chain.genesisTime)) {
        throw new BlockGossipError(GossipAction.REJECT, {
          code: BlockErrorCode.INCORRECT_TIMESTAMP,
          slot: blockSlot,
          root: blockRoot,
          timestamp: executionPayload.timestamp,
          expectedTimestamp,
        });
      }
    }
  }

  // [REJECT] The proposer index is a valid validator index
  if (proposerIndex >= state.validatorCount) {
    throw new BlockGossipError(GossipAction.REJECT, {
      code: BlockErrorCode.UNKNOWN_PROPOSER,
      slot: blockSlot,
      root: blockRoot,
      proposerIndex,
    });
  }

  // [REJECT] The proposer signature, signed_beacon_block.signature, is valid with respect to the proposer_index pubkey.
  await verifyBlockProposerSignature(chain, signedBlock, blockRoot);
  chain.seenBlockProposers.observeBlockRoot(blockSlot, proposerIndex, blockRoot, signedBlockHeader);

  // [REJECT] The block is proposed by the expected proposer_index for the block's slot in the context of the current
  // shuffling (defined by parent_root/slot). If the proposer_index cannot immediately be verified against the expected
  // shuffling, the block MAY be queued for later processing while proposers for the block's branch are calculated --
  // in such a case do not REJECT, instead IGNORE this message.
  if (state.getBeaconProposer(blockSlot) !== proposerIndex) {
    throw new BlockGossipError(GossipAction.REJECT, {
      code: BlockErrorCode.INCORRECT_PROPOSER,
      slot: blockSlot,
      root: blockRoot,
      proposerIndex,
    });
  }

  // Simple implementation of a pending block queue. Keeping the block here recycles the queue logic, and keeps the
  // gossip validation promise without any extra infrastructure.
  // Do the sleep at the end, since regen and signature validation can already take longer than `msToBlockSlot`.
  const msToBlockSlot = computeTimeAtSlot(config, blockSlot, chain.genesisTime) * 1000 - Date.now();
  if (msToBlockSlot <= config.MAXIMUM_GOSSIP_CLOCK_DISPARITY && msToBlockSlot > 0) {
    // If block is between 0 and 500 ms early, hold it in a promise. Equivalent to a pending queue.
    await sleep(msToBlockSlot);
  }

  // Check again after all async validation and the early-block delay so concurrent proposals cannot both pass
  if (chain.seenBlockProposers.isKnown(blockSlot, proposerIndex)) {
    if (chain.seenBlockProposers.isRepeatProposal(blockSlot, proposerIndex, blockRoot)) {
      throw new BlockGossipError(GossipAction.IGNORE, {
        code: BlockErrorCode.REPEAT_PROPOSAL,
        proposerIndex,
        root: blockRoot,
      });
    }
    throw new BlockGossipError(GossipAction.IGNORE, {code: BlockErrorCode.ALREADY_KNOWN, root: blockRoot});
  }

  chain.seenBlockProposers.add(blockSlot, proposerIndex, blockRoot);

  return {skippedSlots};
}

/**
 * `has_valid_signature_counts`: no SSZ type bounds the signatures of a block, so a block carries
 * no more attestation signatures, and no more attester slashing signatures, than a block can.
 */
export function hasValidSignatureCounts(body: BeaconBlockBody<ForkPostIzar>): boolean {
  let attesterSlashingSignatureCount = 0;
  for (const {attestation1, attestation2} of body.attesterSlashings) {
    attesterSlashingSignatureCount += attestation1.attestingIndices.length + attestation2.attestingIndices.length;
  }
  let attestationSignatureCount = attesterSlashingSignatureCount;
  for (const attestation of body.attestations) {
    attestationSignatureCount += attestation.aggregationBits.getTrueBitIndexes().length;
  }
  return (
    attestationSignatureCount <= MAX_ATTESTATION_SIGNATURES_PER_BLOCK &&
    attesterSlashingSignatureCount <= MAX_ATTESTER_SLASHING_SIGNATURES_PER_BLOCK
  );
}

/**
 * `hasValidSignatureCounts` counts attesters, not signatures, so a block could still carry any
 * number of signatures without this check.
 */
export function hasOneSignaturePerAttester(body: BeaconBlockBody<ForkPostIzar>): boolean {
  return (
    body.attestations.every(
      ({aggregationBits, signature}) => signature.length === aggregationBits.getTrueBitIndexes().length
    ) &&
    body.attesterSlashings.every(
      ({attestation1, attestation2}) =>
        attestation1.signature.length === attestation1.attestingIndices.length &&
        attestation2.signature.length === attestation2.attestingIndices.length
    )
  );
}

export async function verifyBlockProposerSignature(
  chain: IBeaconChain,
  signedBlock: SignedBeaconBlock<ForkAll>,
  blockRoot: RootHex,
  opts: {verifyOnMainThread?: boolean} = {}
): Promise<void> {
  const blockSlot = signedBlock.message.slot;
  if (chain.seenBlockInputCache.isVerifiedProposerSignature(blockSlot, blockRoot, signedBlock.signature)) {
    return;
  }

  const signatureSet = getBlockProposerSignatureSet(chain.config, signedBlock);
  const isValid = isForkPostIzar(chain.config.getForkName(blockSlot))
    ? verifyXmssSignatureSet(chain.pubkeyCache, signatureSet)
    : // Don't batch so verification is not delayed
      await chain.bls.verifySignatureSets([signatureSet], {verifyOnMainThread: opts.verifyOnMainThread ?? true});
  if (!isValid) {
    throw new BlockGossipError(GossipAction.REJECT, {
      code: BlockErrorCode.PROPOSAL_SIGNATURE_INVALID,
      slot: blockSlot,
      root: blockRoot,
    });
  }

  chain.seenBlockInputCache.markVerifiedProposerSignature(blockSlot, blockRoot, signedBlock.signature);
}
