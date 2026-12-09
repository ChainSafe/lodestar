import {routes} from "@lodestar/api";
import {ChainForkConfig} from "@lodestar/config";
import {
  ExecutionStatus,
  ForkChoice,
  ForkChoiceStateGetter,
  ForkChoiceStore,
  IForkChoice,
  JustifiedBalancesGetter,
  NativeForkChoice,
  PayloadStatus,
  ProtoArray,
  ProtoBlock,
  ForkChoiceOpts as RawForkChoiceOpts,
} from "@lodestar/fork-choice";
import {ForkSeq, SLOTS_PER_HISTORICAL_ROOT, ZERO_HASH_HEX, isForkPostGloas} from "@lodestar/params";
import {
  DataAvailabilityStatus,
  IBeaconStateView,
  ZERO_HASH,
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  isStatePostBellatrix,
  isStatePostGloas,
} from "@lodestar/state-transition";
import {Slot, phase0, ssz} from "@lodestar/types";
import {Logger, fromHex, toRootHex} from "@lodestar/utils";
import {GENESIS_SLOT} from "../../constants/index.js";
import {Metrics} from "../../metrics/index.js";
import {ChainEvent, ChainEventEmitter} from "../emitter.js";
import {RestoredForkChoice, advanceRestoredForkChoice} from "./loadPersistedForkChoice.js";

export type ForkChoiceOpts = RawForkChoiceOpts & {
  /** Use the native (Zig) fork choice store instead of the proto-array */
  nativeForkChoice?: boolean;
  // for testing only
  forkchoiceConstructor?: typeof ForkChoice;
};

export enum ForkchoiceCaller {
  prepareNextSlot = "prepare_next_slot",
  importBlock = "import_block",
  executionInvalid = "execution_invalid",
}

/** Where an execution engine INVALID verdict comes from, a label for logs and metrics */
export enum ExecutionInvalidSource {
  forkchoiceUpdated = "forkchoice_updated",
  newPayload = "new_payload",
  blockSegment = "block_segment",
}

/**
 * Fork Choice extended with a ChainEventEmitter
 */
export function initializeForkChoice(
  config: ChainForkConfig,
  emitter: ChainEventEmitter,
  currentSlot: Slot,
  state: IBeaconStateView,
  isFinalizedState: boolean,
  opts: ForkChoiceOpts,
  justifiedBalancesGetter: JustifiedBalancesGetter,
  stateGetter: ForkChoiceStateGetter,
  metrics: Metrics | null,
  logger?: Logger
): IForkChoice {
  if (opts.nativeForkChoice) {
    return initializeNativeForkChoice(
      config,
      emitter,
      currentSlot,
      state,
      isFinalizedState,
      opts,
      justifiedBalancesGetter,
      stateGetter,
      metrics,
      logger
    );
  }

  return isFinalizedState
    ? initializeForkChoiceFromFinalizedState(
        config,
        emitter,
        currentSlot,
        state,
        opts,
        justifiedBalancesGetter,
        stateGetter,
        metrics,
        logger
      )
    : initializeForkChoiceFromUnfinalizedState(
        config,
        emitter,
        currentSlot,
        state,
        opts,
        justifiedBalancesGetter,
        stateGetter,
        metrics,
        logger
      );
}

/**
 * Initialize fork choice from a validated persisted snapshot, advanced to the slot the head state was rebuilt for.
 * Checkpoint events of that advance are emitted before most listeners are attached, the chain emits the finalized
 * checkpoint again once started. Throws if the rebuilt head differs from the replayed head.
 */
export function initializeForkChoiceFromSnapshot(
  config: ChainForkConfig,
  emitter: ChainEventEmitter,
  restored: RestoredForkChoice,
  opts: ForkChoiceOpts,
  justifiedBalancesGetter: JustifiedBalancesGetter,
  stateGetter: ForkChoiceStateGetter,
  metrics: Metrics | null,
  logger?: Logger
): ForkChoice {
  const store = ForkChoiceStore.fromSnapshot(restored.snapshot, justifiedBalancesGetter, stateGetter, {
    onJustified: (cp) => emitter.emit(ChainEvent.forkChoiceJustified, cp),
    onFinalized: (cp) => emitter.emit(ChainEvent.forkChoiceFinalized, cp),
    onFastConfirmation: ({block, slot, currentSlot}) =>
      emitter.emit(routes.events.EventType.fastConfirmation, {block, slot, currentSlot}),
    onPtcQuorum: (data) => emitter.emit(ChainEvent.forkChoicePtcQuorum, data),
  });
  const forkChoice = ForkChoice.fromSnapshot(config, store, restored.snapshot, metrics, opts, logger);
  advanceRestoredForkChoice(forkChoice, restored.slot);
  // Same inputs as the restore that rebuilt the head state, so the same head
  const head = forkChoice.getHead();
  if (head.blockRoot !== restored.head.blockRoot || head.stateRoot !== restored.head.stateRoot) {
    throw Error(
      `Restored fork choice head ${head.blockRoot} state ${head.stateRoot} differs from the replayed head ` +
        `${restored.head.blockRoot} state ${restored.head.stateRoot}`
    );
  }
  return forkChoice;
}

/**
 * Initialize forkchoice from a finalized state.
 */
export function initializeForkChoiceFromFinalizedState(
  config: ChainForkConfig,
  emitter: ChainEventEmitter,
  currentSlot: Slot,
  state: IBeaconStateView,
  opts: ForkChoiceOpts,
  justifiedBalancesGetter: JustifiedBalancesGetter,
  stateGetter: ForkChoiceStateGetter,
  metrics: Metrics | null,
  logger?: Logger
): ForkChoice {
  const {blockHeader, checkpoint} = state.computeAnchorCheckpoint();
  const finalizedCheckpoint = {...checkpoint};
  const justifiedCheckpoint = {
    ...checkpoint,
    // If not genesis epoch, justified checkpoint epoch must be set to finalized checkpoint epoch + 1
    // So that we don't allow the chain to initially justify with a block that isn't also finalizing the anchor state.
    // If that happens, we will create an invalid head state,
    // with the head not matching the fork choice justified and finalized epochs.
    epoch: checkpoint.epoch === 0 ? checkpoint.epoch : checkpoint.epoch + 1,
  };

  const justifiedBalances = state.getEffectiveBalanceIncrementsZeroInactive();

  // forkchoiceConstructor is only used for some test cases
  // production code use ForkChoice constructor directly
  const forkchoiceConstructor = opts.forkchoiceConstructor ?? ForkChoice;

  const isPostGloasAnchor = isStatePostGloas(state) && isForkPostGloas(config.getForkName(blockHeader.slot));

  return new forkchoiceConstructor(
    config,

    new ForkChoiceStore(
      currentSlot,
      justifiedCheckpoint,
      finalizedCheckpoint,
      justifiedBalances,
      justifiedBalancesGetter,
      stateGetter,
      {
        onJustified: (cp) => emitter.emit(ChainEvent.forkChoiceJustified, cp),
        onFinalized: (cp) => emitter.emit(ChainEvent.forkChoiceFinalized, cp),
        onFastConfirmation: ({block, slot, currentSlot}) =>
          emitter.emit(routes.events.EventType.fastConfirmation, {block, slot, currentSlot}),
        onPtcQuorum: (data) => emitter.emit(ChainEvent.forkChoicePtcQuorum, data),
      }
    ),

    ProtoArray.initialize(
      {
        slot: blockHeader.slot,
        parentRoot: toRootHex(blockHeader.parentRoot),
        stateRoot: toRootHex(blockHeader.stateRoot),
        blockRoot: toRootHex(checkpoint.root),
        timeliness: true, // Optimistically assume is timely
        ptcTimeliness: true, // Spec: block_timeliness for anchor = [True, True]
        importedTimely: true, // Optimistically assume is timely
        proposerIndex: blockHeader.proposerIndex,

        justifiedEpoch: justifiedCheckpoint.epoch,
        justifiedRoot: toRootHex(justifiedCheckpoint.root),
        finalizedEpoch: finalizedCheckpoint.epoch,
        finalizedRoot: toRootHex(finalizedCheckpoint.root),
        unrealizedJustifiedEpoch: justifiedCheckpoint.epoch,
        unrealizedJustifiedRoot: toRootHex(justifiedCheckpoint.root),
        unrealizedFinalizedEpoch: finalizedCheckpoint.epoch,
        unrealizedFinalizedRoot: toRootHex(finalizedCheckpoint.root),

        ...(isStatePostBellatrix(state) && state.isExecutionStateType && state.isMergeTransitionComplete
          ? {
              executionPayloadBlockHash: isStatePostGloas(state)
                ? toRootHex(state.latestBlockHash)
                : toRootHex(state.latestExecutionPayloadHeader.blockHash),
              // TODO GLOAS: executionPayloadNumber/GasLimit are not tracked in BeaconState post-gloas
              // (EIP-7732 removed latestExecutionPayloadHeader). Using 0 as unavailable fallback —
              // see initializeForkChoiceFromUnfinalizedState for the same caveat on validation.
              // A pre-Gloas anchor's gas limit is kept in the state's bid by the upgrade.
              executionPayloadNumber: isStatePostGloas(state) ? 0 : state.payloadBlockNumber,
              executionPayloadGasLimit: isPostGloasAnchor
                ? 0
                : isStatePostGloas(state)
                  ? Number(state.latestExecutionPayloadBid.gasLimit)
                  : state.latestExecutionPayloadHeader.gasLimit,
              executionStatus: blockHeader.slot === GENESIS_SLOT ? ExecutionStatus.Valid : ExecutionStatus.Syncing,
            }
          : {executionPayloadBlockHash: null, executionStatus: ExecutionStatus.PreMerge}),

        dataAvailabilityStatus: DataAvailabilityStatus.PreData,
        payloadStatus: isPostGloasAnchor ? PayloadStatus.PENDING : PayloadStatus.FULL,
        parentBlockHash: isPostGloasAnchor ? toRootHex(state.latestBlockHash) : null,
      },
      currentSlot
    ),
    state.validatorCount,
    metrics,
    opts,
    logger
  );
}

/**
 * Initialize the native fork choice. A finalized anchor is both the justified and the finalized
 * checkpoint, as in the spec's `get_forkchoice_store`. An unfinalized one keeps its state's
 * checkpoints, with stand-ins for the ancestors that connect it to them: nothing is reported as
 * finalized that the chain has not finalized.
 */
export function initializeNativeForkChoice(
  config: ChainForkConfig,
  emitter: ChainEventEmitter,
  currentSlot: Slot,
  state: IBeaconStateView,
  isFinalizedState: boolean,
  opts: ForkChoiceOpts,
  justifiedBalancesGetter: JustifiedBalancesGetter,
  stateGetter: ForkChoiceStateGetter,
  metrics: Metrics | null,
  logger?: Logger
): NativeForkChoice {
  const {blockHeader, checkpoint} = state.computeAnchorCheckpoint();
  const anchorRoot = toRootHex(checkpoint.root);
  const isPostGloas = isStatePostGloas(state);
  // A state upgraded to Gloas through skipped slots still holds a pre-Gloas block, which carried its own payload
  const isPostGloasAnchor = isPostGloas && config.getForkSeq(blockHeader.slot) >= ForkSeq.gloas;
  const bid = isPostGloasAnchor ? state.latestExecutionPayloadBid : null;
  const hasPayload = isStatePostBellatrix(state) && state.isExecutionStateType && state.isMergeTransitionComplete;
  // The state caches the bid of its latest block, except at genesis: the genesis block carries no bid
  const anchorBid = blockHeader.slot === GENESIS_SLOT ? null : bid;

  // The store aliases no root to genesis, so a checkpoint the chain never moved off genesis is
  // given the genesis block root. Only possible while that root is still in the state's history.
  const withGenesisRoot = (cp: phase0.Checkpoint): phase0.Checkpoint => {
    if (!ssz.Root.equals(cp.root, ZERO_HASH)) return cp;
    if (state.slot > GENESIS_SLOT + SLOTS_PER_HISTORICAL_ROOT) {
      throw Error(
        `The native fork choice cannot start from an unfinalized state at slot ${state.slot} of a chain that never justified a checkpoint: the genesis block root has left the state's block roots. Start without --chain.nativeForkChoice`
      );
    }
    return {epoch: cp.epoch, root: state.getBlockRootAtSlot(GENESIS_SLOT)};
  };
  const justifiedCheckpoint = isFinalizedState ? checkpoint : withGenesisRoot(state.currentJustifiedCheckpoint);
  const finalizedCheckpoint = isFinalizedState ? checkpoint : withGenesisRoot(state.finalizedCheckpoint);
  const justifiedRoot = toRootHex(justifiedCheckpoint.root);
  const finalizedRoot = toRootHex(finalizedCheckpoint.root);

  if (!isFinalizedState) {
    logger?.warn("Initializing fork choice from unfinalized state", {
      currentSlot,
      stateSlot: state.slot,
      headSlot: blockHeader.slot,
      headRoot: anchorRoot,
      finalizedEpoch: finalizedCheckpoint.epoch,
      finalizedRoot,
      justifiedEpoch: justifiedCheckpoint.epoch,
      justifiedRoot,
    });
  }

  const store = new ForkChoiceStore(
    currentSlot,
    justifiedCheckpoint,
    finalizedCheckpoint,
    // For an unfinalized anchor this is not the justified state, but no other state is at hand
    state.getEffectiveBalanceIncrementsZeroInactive(),
    justifiedBalancesGetter,
    stateGetter,
    {
      onJustified: (cp) => emitter.emit(ChainEvent.forkChoiceJustified, cp),
      onFinalized: (cp) => emitter.emit(ChainEvent.forkChoiceFinalized, cp),
      onFastConfirmation: ({block, slot, currentSlot}) =>
        emitter.emit(routes.events.EventType.fastConfirmation, {block, slot, currentSlot}),
      onPtcQuorum: (data) => emitter.emit(ChainEvent.forkChoicePtcQuorum, data),
    }
  );

  const checkpoints = {
    justifiedEpoch: justifiedCheckpoint.epoch,
    justifiedRoot,
    finalizedEpoch: finalizedCheckpoint.epoch,
    finalizedRoot,
    unrealizedJustifiedEpoch: justifiedCheckpoint.epoch,
    unrealizedJustifiedRoot: justifiedRoot,
    unrealizedFinalizedEpoch: finalizedCheckpoint.epoch,
    unrealizedFinalizedRoot: finalizedRoot,
  };

  const block: ProtoBlock = {
    slot: blockHeader.slot,
    parentRoot: toRootHex(blockHeader.parentRoot),
    stateRoot: toRootHex(blockHeader.stateRoot),
    blockRoot: anchorRoot,
    targetRoot: anchorRoot,
    timeliness: true,
    ptcTimeliness: true,
    importedTimely: true,
    proposerIndex: blockHeader.proposerIndex,
    ...checkpoints,

    ...(hasPayload
      ? {
          executionPayloadBlockHash: isPostGloas
            ? toRootHex(state.latestBlockHash)
            : toRootHex(state.latestExecutionPayloadHeader.blockHash),
          // TODO GLOAS: not tracked in BeaconState post-gloas, see initializeForkChoiceFromFinalizedState
          executionPayloadNumber: isPostGloas ? 0 : state.payloadBlockNumber,
          // The upgrade to Gloas keeps a pre-Gloas block's payload gas limit in the state's bid
          executionPayloadGasLimit: isPostGloasAnchor
            ? 0
            : isPostGloas
              ? Number(state.latestExecutionPayloadBid.gasLimit)
              : state.latestExecutionPayloadHeader.gasLimit,
          executionStatus: blockHeader.slot === GENESIS_SLOT ? ExecutionStatus.Valid : ExecutionStatus.Syncing,
        }
      : {executionPayloadBlockHash: null, executionStatus: ExecutionStatus.PreMerge}),

    dataAvailabilityStatus: DataAvailabilityStatus.PreData,
    payloadStatus: isPostGloasAnchor ? PayloadStatus.PENDING : PayloadStatus.FULL,
    parentBlockHash: bid === null ? null : toRootHex(bid.parentBlockHash),
  };

  // Ancestors of the anchor known by root only: the finalized block, the justified block, the
  // anchor's parent, and for the anchor's epoch and the one before the checkpoint block, which the
  // chain can still justify and which current votes target, and the block before it, the
  // dependent root of the next epoch's duties. Their slots are upper bounds and their payloads
  // unknown, so they carry none.
  const unfinalizedAncestors: ProtoBlock[] = [];
  if (!isFinalizedState) {
    const finalizedSlot = computeStartSlotAtEpoch(finalizedCheckpoint.epoch);
    const candidates: [string, Slot][] = [
      [finalizedRoot, finalizedSlot],
      [justifiedRoot, computeStartSlotAtEpoch(justifiedCheckpoint.epoch)],
      [block.parentRoot, blockHeader.slot - 1],
    ];
    const anchorEpoch = computeEpochAtSlot(state.slot);
    for (const epoch of [anchorEpoch - 1, anchorEpoch]) {
      const checkpointSlot = computeStartSlotAtEpoch(epoch);
      for (const slot of [checkpointSlot - 1, checkpointSlot]) {
        if (slot > finalizedSlot && slot < blockHeader.slot) {
          candidates.push([toRootHex(state.getBlockRootAtSlot(slot)), slot]);
        }
      }
    }
    // Roots repeat over skipped slots: a block keeps the lowest slot it is known at
    candidates.sort((a, b) => a[1] - b[1]);
    for (const [blockRoot, slot] of candidates) {
      const isKnown = blockRoot === anchorRoot || unfinalizedAncestors.some((b) => b.blockRoot === blockRoot);
      if (isKnown || blockRoot === ZERO_HASH_HEX) continue;
      const isGloas = config.getForkSeq(slot) >= ForkSeq.gloas;
      const targetSlot = computeStartSlotAtEpoch(computeEpochAtSlot(slot));
      unfinalizedAncestors.push({
        slot,
        blockRoot,
        parentRoot: unfinalizedAncestors.at(-1)?.blockRoot ?? ZERO_HASH_HEX,
        stateRoot: ZERO_HASH_HEX,
        targetRoot: targetSlot === slot ? blockRoot : toRootHex(state.getBlockRootAtSlot(targetSlot)),
        timeliness: false,
        ptcTimeliness: false,
        importedTimely: false,
        proposerIndex: 0,
        ...checkpoints,
        executionPayloadBlockHash: null,
        executionStatus: ExecutionStatus.PreMerge,
        dataAvailabilityStatus: DataAvailabilityStatus.PreData,
        payloadStatus: isGloas ? PayloadStatus.PENDING : PayloadStatus.FULL,
        parentBlockHash: isGloas ? ZERO_HASH_HEX : null,
      });
    }
  }

  return new NativeForkChoice(
    config,
    store,
    {
      block,
      stateSlot: state.slot,
      genesisTime: state.genesisTime,
      genesisValidatorsRoot: state.genesisValidatorsRoot,
      justifiedCheckpoint: isFinalizedState ? state.currentJustifiedCheckpoint : justifiedCheckpoint,
      finalizedCheckpoint: isFinalizedState ? state.finalizedCheckpoint : finalizedCheckpoint,
      unfinalizedAncestors: isFinalizedState ? undefined : unfinalizedAncestors,
      payloadBlockHash: isPostGloasAnchor
        ? (anchorBid?.blockHash ?? null)
        : block.executionPayloadBlockHash === null
          ? null
          : fromHex(block.executionPayloadBlockHash),
      bidParentBlockHash: anchorBid?.parentBlockHash ?? null,
    },
    metrics,
    opts,
    logger
  );
}

/**
 * Initialize forkchoice from an unfinalized state.
 */
export function initializeForkChoiceFromUnfinalizedState(
  config: ChainForkConfig,
  emitter: ChainEventEmitter,
  currentSlot: Slot,
  unfinalizedState: IBeaconStateView,
  opts: ForkChoiceOpts,
  justifiedBalancesGetter: JustifiedBalancesGetter,
  stateGetter: ForkChoiceStateGetter,
  metrics: Metrics | null,
  logger?: Logger
): ForkChoice {
  const {blockHeader} = unfinalizedState.computeAnchorCheckpoint();
  const finalizedCheckpoint = unfinalizedState.finalizedCheckpoint;
  const justifiedCheckpoint = unfinalizedState.currentJustifiedCheckpoint;
  const headRoot = toRootHex(ssz.phase0.BeaconBlockHeader.hashTreeRoot(blockHeader));

  const logCtx = {
    currentSlot: currentSlot,
    stateSlot: unfinalizedState.slot,
    headSlot: blockHeader.slot,
    headRoot: headRoot,
    finalizedEpoch: finalizedCheckpoint.epoch,
    finalizedRoot: toRootHex(finalizedCheckpoint.root),
    justifiedEpoch: justifiedCheckpoint.epoch,
    justifiedRoot: toRootHex(justifiedCheckpoint.root),
  };
  logger?.warn("Initializing fork choice from unfinalized state", logCtx);

  // this is not the justified state, but there is no other ways to get justified balances
  const justifiedBalances = unfinalizedState.getEffectiveBalanceIncrementsZeroInactive();

  const isPostGloasAnchor = isStatePostGloas(unfinalizedState) && isForkPostGloas(config.getForkName(blockHeader.slot));

  const store = new ForkChoiceStore(
    currentSlot,
    justifiedCheckpoint,
    finalizedCheckpoint,
    justifiedBalances,
    justifiedBalancesGetter,
    stateGetter,
    {
      onJustified: (cp) => emitter.emit(ChainEvent.forkChoiceJustified, cp),
      onFinalized: (cp) => emitter.emit(ChainEvent.forkChoiceFinalized, cp),
      onFastConfirmation: ({block, slot, currentSlot}) =>
        emitter.emit(routes.events.EventType.fastConfirmation, {block, slot, currentSlot}),
      onPtcQuorum: (data) => emitter.emit(ChainEvent.forkChoicePtcQuorum, data),
    }
  );

  // this is the same to the finalized state
  const headBlock: ProtoBlock = {
    slot: blockHeader.slot,
    parentRoot: toRootHex(blockHeader.parentRoot),
    stateRoot: toRootHex(blockHeader.stateRoot),
    blockRoot: headRoot,
    targetRoot: headRoot,
    timeliness: true, // Optimistically assume is timely
    ptcTimeliness: true, // Spec: block_timeliness for anchor = [True, True]
    importedTimely: true, // Optimistically assume is timely
    proposerIndex: blockHeader.proposerIndex,

    justifiedEpoch: justifiedCheckpoint.epoch,
    justifiedRoot: toRootHex(justifiedCheckpoint.root),
    finalizedEpoch: finalizedCheckpoint.epoch,
    finalizedRoot: toRootHex(finalizedCheckpoint.root),
    unrealizedJustifiedEpoch: justifiedCheckpoint.epoch,
    unrealizedJustifiedRoot: toRootHex(justifiedCheckpoint.root),
    unrealizedFinalizedEpoch: finalizedCheckpoint.epoch,
    unrealizedFinalizedRoot: toRootHex(finalizedCheckpoint.root),

    ...(isStatePostBellatrix(unfinalizedState) &&
    unfinalizedState.isExecutionStateType &&
    unfinalizedState.isMergeTransitionComplete
      ? {
          executionPayloadBlockHash: isStatePostGloas(unfinalizedState)
            ? toRootHex(unfinalizedState.latestBlockHash)
            : toRootHex(unfinalizedState.latestExecutionPayloadHeader.blockHash),
          // TODO GLOAS: executionPayloadNumber/GasLimit are not tracked in BeaconState post-gloas
          // (EIP-7732 removed latestExecutionPayloadHeader). Using 0 as unavailable fallback until
          // a solution is found. The 0 doesn't gate validation in practice: at boot the head's
          // PENDING variant's `executionPayloadBlockHash` is the *parent's* payload hash (per the
          // PENDING/EMPTY convention), so gossip bids that reference the head's *own* payload
          // hash won't match this variant anyway and will IGNORE until `onExecutionPayload`
          // upgrades the head to FULL with real values.
          // A pre-Gloas anchor's gas limit is kept in the state's bid by the upgrade.
          executionPayloadNumber: isStatePostGloas(unfinalizedState) ? 0 : unfinalizedState.payloadBlockNumber,
          executionPayloadGasLimit: isPostGloasAnchor
            ? 0
            : isStatePostGloas(unfinalizedState)
              ? Number(unfinalizedState.latestExecutionPayloadBid.gasLimit)
              : unfinalizedState.latestExecutionPayloadHeader.gasLimit,
          executionStatus: blockHeader.slot === GENESIS_SLOT ? ExecutionStatus.Valid : ExecutionStatus.Syncing,
        }
      : {executionPayloadBlockHash: null, executionStatus: ExecutionStatus.PreMerge}),

    dataAvailabilityStatus: DataAvailabilityStatus.PreData,
    payloadStatus: isPostGloasAnchor ? PayloadStatus.PENDING : PayloadStatus.FULL,
    parentBlockHash: isPostGloasAnchor ? toRootHex(unfinalizedState.latestBlockHash) : null,
  };

  const parentSlot = blockHeader.slot - 1;
  const parentEpoch = computeEpochAtSlot(parentSlot);
  // parent of head block
  const parentBlock: ProtoBlock = {
    ...headBlock,
    slot: parentSlot,
    // link this to the dummy justified block
    parentRoot: toRootHex(justifiedCheckpoint.root),
    // dummy data, we're not able to regen state before headBlock
    stateRoot: ZERO_HASH_HEX,
    blockRoot: headBlock.parentRoot,
    targetRoot: toRootHex(unfinalizedState.getBlockRootAtSlot(computeStartSlotAtEpoch(parentEpoch))),
  };

  const justifiedBlock: ProtoBlock = {
    ...headBlock,
    slot: computeStartSlotAtEpoch(justifiedCheckpoint.epoch),
    // link this to the finalized root so that getAncestors can find the finalized block
    parentRoot: toRootHex(finalizedCheckpoint.root),
    // dummy data, we're not able to regen state before headBlock
    stateRoot: ZERO_HASH_HEX,
    blockRoot: toRootHex(justifiedCheckpoint.root),
    // same to blockRoot
    targetRoot: toRootHex(justifiedCheckpoint.root),
  };

  const finalizedBlock: ProtoBlock = {
    ...headBlock,
    slot: computeStartSlotAtEpoch(finalizedCheckpoint.epoch),
    // we don't care parent of finalized block
    parentRoot: ZERO_HASH_HEX,
    // dummy data, we're not able to regen state before headBlock
    stateRoot: ZERO_HASH_HEX,
    blockRoot: toRootHex(finalizedCheckpoint.root),
    // same to blockRoot
    targetRoot: toRootHex(finalizedCheckpoint.root),
  };

  const protoArray = ProtoArray.initialize(finalizedBlock, currentSlot);
  protoArray.onBlock(justifiedBlock, currentSlot, null);
  protoArray.onBlock(parentBlock, currentSlot, null);
  protoArray.onBlock(headBlock, currentSlot, null);

  logger?.verbose("Initialized protoArray successfully", {...logCtx, length: protoArray.length()});

  // forkchoiceConstructor is only used for some test cases
  // production code use ForkChoice constructor directly
  const forkchoiceConstructor = opts.forkchoiceConstructor ?? ForkChoice;

  return new forkchoiceConstructor(config, store, protoArray, unfinalizedState.validatorCount, metrics, opts, logger);
}
