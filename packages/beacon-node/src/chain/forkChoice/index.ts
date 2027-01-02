import {routes} from "@lodestar/api";
import {ChainForkConfig} from "@lodestar/config";
import {
  EpochDifference,
  ExecutionStatus,
  FinalizedBlockDependentRoots,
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
  UpdateHeadOpt,
} from "@lodestar/fork-choice";
import {ForkSeq, SLOTS_PER_EPOCH, SLOTS_PER_HISTORICAL_ROOT, ZERO_HASH_HEX, isForkPostGloas} from "@lodestar/params";
import {
  DataAvailabilityStatus,
  IBeaconStateView,
  ZERO_HASH,
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  isStatePostBellatrix,
  isStatePostGloas,
} from "@lodestar/state-transition";
import {RootHex, Slot, phase0, ssz} from "@lodestar/types";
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
 * Initialize fork choice from a validated persisted snapshot, advanced to `currentSlot`. Checkpoint events of that
 * advance are emitted before most listeners are attached, the chain emits the finalized checkpoint again once started.
 * Throws if the head differs from the replayed one, e.g. after an epoch passed during the replay, since only the states
 * of the replayed head chain are known to be available.
 */
export function initializeForkChoiceFromSnapshot(
  config: ChainForkConfig,
  emitter: ChainEventEmitter,
  currentSlot: Slot,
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
  advanceRestoredForkChoice(forkChoice, currentSlot);
  const {head} = forkChoice.updateAndGetHead({mode: UpdateHeadOpt.GetCanonicalHead});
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
  const justifiedCheckpoint = {...checkpoint};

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
      getAnchorDependentRoots(state, blockHeader.slot, toRootHex(checkpoint.root)),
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

  const justifiedCheckpoint = isFinalizedState ? checkpoint : withGenesisRoot(state, state.currentJustifiedCheckpoint);
  const finalizedCheckpoint = isFinalizedState ? checkpoint : withGenesisRoot(state, state.finalizedCheckpoint);
  // The store aliases no root to genesis. The finalized root is zero whenever the justified one is.
  if (ssz.Root.equals(finalizedCheckpoint.root, ZERO_HASH)) {
    throw Error(
      `The native fork choice cannot start from an unfinalized state at slot ${state.slot} of a chain that never justified a checkpoint: the genesis block root has left the state's block roots. Start without --chain.nativeForkChoice`
    );
  }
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

  // A finalized anchor's checkpoint is at or after the state slot, outside its block roots
  const anchorFinalizedBlock = isFinalizedState ? null : getFinalizedBlock(state, finalizedCheckpoint);
  const store = new ForkChoiceStore(
    currentSlot,
    justifiedCheckpoint,
    finalizedCheckpoint,
    anchorFinalizedBlock === null
      ? getAnchorDependentRoots(state, blockHeader.slot, anchorRoot)
      : anchorFinalizedBlock.dependentRoots,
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

  // Ancestors of the anchor known by root only: the finalized block, the justified block, and every
  // block from getLowestAnchorAncestorSlot to the anchor's parent. A slot is the block's real slot,
  // or an upper bound where the state's block roots do not reach back to it. Their payloads are
  // unknown, so they carry none.
  const unfinalizedAncestors: ProtoBlock[] = [];
  if (anchorFinalizedBlock !== null) {
    const candidates: [string, Slot][] = [
      [finalizedRoot, anchorFinalizedBlock.slot],
      [justifiedRoot, getLatestBlockSlotAtOrBefore(state, computeStartSlotAtEpoch(justifiedCheckpoint.epoch))],
      [block.parentRoot, blockHeader.slot - 1],
    ];
    for (let slot = getLowestAnchorAncestorSlot(state, anchorFinalizedBlock.slot); slot < blockHeader.slot; slot++) {
      candidates.push([toRootHex(state.getBlockRootAtSlot(slot)), slot]);
    }
    // Roots repeat over skipped slots: a block keeps the lowest slot it is known at
    candidates.sort((a, b) => a[1] - b[1]);
    for (const [blockRoot, slot] of candidates) {
      const isKnown = blockRoot === anchorRoot || unfinalizedAncestors.some((b) => b.blockRoot === blockRoot);
      if (isKnown || blockRoot === ZERO_HASH_HEX) continue;
      const isGloas = config.getForkSeq(slot) >= ForkSeq.gloas;
      const parentRoot = unfinalizedAncestors.at(-1)?.blockRoot ?? anchorFinalizedBlock.parentRoot;
      unfinalizedAncestors.push({
        slot,
        blockRoot,
        parentRoot,
        stateRoot: ZERO_HASH_HEX,
        targetRoot: getAncestorTargetRoot(state, slot, blockRoot),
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
  const finalizedCheckpoint = withGenesisRoot(unfinalizedState, unfinalizedState.finalizedCheckpoint);
  const justifiedCheckpoint = withGenesisRoot(unfinalizedState, unfinalizedState.currentJustifiedCheckpoint);
  const headRoot = toRootHex(ssz.phase0.BeaconBlockHeader.hashTreeRoot(blockHeader));
  const anchorFinalizedBlock = getFinalizedBlock(unfinalizedState, finalizedCheckpoint);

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
    anchorFinalizedBlock.dependentRoots,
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

  const finalizedBlock: ProtoBlock = {
    ...headBlock,
    slot: anchorFinalizedBlock.slot,
    parentRoot: anchorFinalizedBlock.parentRoot,
    // dummy data, we're not able to regen state before headBlock
    stateRoot: ZERO_HASH_HEX,
    blockRoot: toRootHex(finalizedCheckpoint.root),
    // same to blockRoot
    targetRoot: toRootHex(finalizedCheckpoint.root),
  };
  const protoArray = ProtoArray.initialize(finalizedBlock, currentSlot);

  // the justified block, and every block from getLowestAnchorAncestorSlot to the head's parent
  const candidates: [RootHex, Slot][] = [
    [
      toRootHex(justifiedCheckpoint.root),
      getLatestBlockSlotAtOrBefore(unfinalizedState, computeStartSlotAtEpoch(justifiedCheckpoint.epoch)),
    ],
    [headBlock.parentRoot, blockHeader.slot - 1],
  ];
  for (
    let slot = getLowestAnchorAncestorSlot(unfinalizedState, anchorFinalizedBlock.slot);
    slot < blockHeader.slot;
    slot++
  ) {
    candidates.push([toRootHex(unfinalizedState.getBlockRootAtSlot(slot)), slot]);
  }
  // roots repeat over skipped slots: a block keeps the lowest slot it is known at
  candidates.sort((a, b) => a[1] - b[1]);
  let parentRoot = finalizedBlock.blockRoot;
  for (const [blockRoot, slot] of candidates) {
    if (blockRoot === headRoot || blockRoot === ZERO_HASH_HEX || protoArray.hasBlock(blockRoot)) continue;
    protoArray.onBlock(
      {
        ...headBlock,
        slot,
        parentRoot,
        // dummy data, we're not able to regen state before headBlock
        stateRoot: ZERO_HASH_HEX,
        blockRoot,
        targetRoot: getAncestorTargetRoot(unfinalizedState, slot, blockRoot),
      },
      currentSlot,
      null
    );
    parentRoot = blockRoot;
  }
  protoArray.onBlock(headBlock, currentSlot, null);

  logger?.verbose("Initialized protoArray successfully", {...logCtx, length: protoArray.length()});

  // forkchoiceConstructor is only used for some test cases
  // production code use ForkChoice constructor directly
  const forkchoiceConstructor = opts.forkchoiceConstructor ?? ForkChoice;

  return new forkchoiceConstructor(config, store, protoArray, unfinalizedState.validatorCount, metrics, opts, logger);
}

/**
 * A checkpoint the chain never moved off genesis has a zero root. Give it the genesis block root, as a start from
 * genesis does, so getDependentRoot returns that root for the first two epochs. The zero root is kept once the genesis
 * block root has left the state's block roots.
 */
function withGenesisRoot(state: IBeaconStateView, checkpoint: phase0.Checkpoint): phase0.Checkpoint {
  return ssz.Root.equals(checkpoint.root, ZERO_HASH) && isInBlockRoots(state, GENESIS_SLOT)
    ? {epoch: checkpoint.epoch, root: state.getBlockRootAtSlot(GENESIS_SLOT)}
    : checkpoint;
}

/** Spec get_block_root_at_slot: `slot < state.slot <= slot + SLOTS_PER_HISTORICAL_ROOT` */
function isInBlockRoots(state: IBeaconStateView, slot: Slot): boolean {
  return slot >= 0 && slot < state.slot && state.slot <= slot + SLOTS_PER_HISTORICAL_ROOT;
}

/**
 * A skipped slot repeats the root of the block before it in the state's block roots. Return the slot unchanged
 * where the block roots do not hold it: an upper bound on the block's slot.
 */
function getLatestBlockSlotAtOrBefore(state: IBeaconStateView, slot: Slot): Slot {
  if (!isInBlockRoots(state, slot)) return slot;
  const blockRoot = toRootHex(state.getBlockRootAtSlot(slot));
  while (isInBlockRoots(state, slot - 1) && toRootHex(state.getBlockRootAtSlot(slot - 1)) === blockRoot) slot--;
  return slot;
}

/**
 * Read an unfinalized anchor state's finalized block from its block roots. Where they do not reach back to the
 * block, the slot is the lowest one it is known at, an upper bound, and its parent and dependent roots are unknown.
 */
function getFinalizedBlock(
  state: IBeaconStateView,
  finalizedCheckpoint: phase0.Checkpoint
): {slot: Slot; parentRoot: RootHex; dependentRoots: FinalizedBlockDependentRoots | null} {
  const slot = getLatestBlockSlotAtOrBefore(state, computeStartSlotAtEpoch(finalizedCheckpoint.epoch));
  if (!isInBlockRoots(state, slot - 1)) return {slot, parentRoot: ZERO_HASH_HEX, dependentRoots: null};
  return {
    slot,
    // getDependentRoot returns the parent root of a block at the first slot of the epoch it looks before
    parentRoot: toRootHex(state.getBlockRootAtSlot(slot - 1)),
    dependentRoots: getAnchorDependentRoots(state, slot, toRootHex(finalizedCheckpoint.root)),
  };
}

/** A target slot outside the state's block roots falls back to the block itself */
function getAncestorTargetRoot(state: IBeaconStateView, slot: Slot, blockRoot: RootHex): RootHex {
  const targetSlot = computeStartSlotAtEpoch(computeEpochAtSlot(slot));
  return targetSlot === slot || !isInBlockRoots(state, targetSlot)
    ? blockRoot
    : toRootHex(state.getBlockRootAtSlot(targetSlot));
}

/**
 * Return the lowest slot whose block an unfinalized anchor's fork choice needs: the previous dependent root of the
 * earliest checkpoint the chain can finalize next. Every later caller of getDependentRoot needs a higher one.
 */
function getLowestAnchorAncestorSlot(state: IBeaconStateView, finalizedSlot: Slot): Slot {
  // Spec weigh_justification_and_finalization finalizes a checkpoint at most 3 epochs before the epoch it processes,
  // and the state's next epoch transition processes its own epoch
  const earliestFinalizableSlot = computeStartSlotAtEpoch(computeEpochAtSlot(state.slot) - 3);
  // The next finalized checkpoint is newer than the finalized block, whose dependent roots getFinalizedBlock reads
  if (earliestFinalizableSlot <= finalizedSlot) return finalizedSlot + 1;
  const checkpointBlockEpoch = computeEpochAtSlot(getLatestBlockSlotAtOrBefore(state, earliestFinalizableSlot));
  const previousDependentRootSlot = computeStartSlotAtEpoch(checkpointBlockEpoch - 1) - 1;
  // A skipped slot holds the root of an earlier block, which the scan would otherwise give this slot
  return getLatestBlockSlotAtOrBefore(
    state,
    Math.max(previousDependentRootSlot, finalizedSlot + 1, state.slot - SLOTS_PER_HISTORICAL_ROOT)
  );
}

/**
 * Return the dependent roots of a finalized anchor block, read from the anchor state
 */
function getAnchorDependentRoots(
  state: IBeaconStateView,
  anchorSlot: Slot,
  anchorRoot: RootHex
): FinalizedBlockDependentRoots | null {
  if (anchorSlot === GENESIS_SLOT) return null;
  const dependentRootSlot = (epochDifference: EpochDifference): Slot => {
    const beforeSlot = anchorSlot - (anchorSlot % SLOTS_PER_EPOCH) - epochDifference * SLOTS_PER_EPOCH;
    return Math.max(beforeSlot - 1, 0);
  };
  const previousRootSlot = dependentRootSlot(EpochDifference.previous);
  // Spec get_block_root_at_slot: `slot < state.slot <= slot + SLOTS_PER_HISTORICAL_ROOT`
  if (state.slot > previousRootSlot + SLOTS_PER_HISTORICAL_ROOT) return null;
  return {
    blockRoot: anchorRoot,
    previous: toRootHex(state.getBlockRootAtSlot(previousRootSlot)),
    current: toRootHex(state.getBlockRootAtSlot(dependentRootSlot(EpochDifference.current))),
  };
}
